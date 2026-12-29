import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dispatches } from '../src/conductor/dispatches.js';
import { GoogleCalendarLifecycle } from '../src/google-calendar/lifecycle.js';
import type { CalendarSignal } from '../src/google-calendar/contracts.js';
import { IntegrationPolicyService } from '../src/integrations/policy/service.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { PromptOperationLedger } from '../src/prompts/operations.js';
import { QueuedPromptService, promptScope } from '../src/prompts/queue.js';
import { PromptService } from '../src/prompts/service.js';
import { StructuredAgents, holderProcesses, type HolderRef, type HolderWindows, type StructuredProcesses, type StructuredRecord } from '../src/transports/structured-agents.js';
import { NativeQuestionAdmissionError } from '../src/agent-compatibility/service.js';
import { launchTmuxAgent } from '../src/transports/tmux.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';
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
        expect(await agents.turns.recoverAnswer('native', entries, true)).toEqual({ entryId: 'queue-a', text: 'Earlier answer', correlation: 'heuristic' });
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

  // attach one retained OMX thread with an unclassified earlier turn
  async function retainedIdleFixture(lifecycle: 'live' | 'failed' = 'failed', ownsCalendar = false, lifecycleCommand?: StructuredRecord['lifecycleCommand'], identified = true, state: StructuredRecord['turnState'] = 'working', stageAttachments = false) {
    const root = await mkdtemp(join(tmpdir(), 'rac-omx-empty-idle-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', read: 20, nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    // keep real attachment staging inside the fixture workspace
    const record = { id: 'native', kind: 'omx', placeId: 'proj:/host', home: stageAttachments ? root : '/host', sandboxed: false, holder, lifecycle, origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnState: state, turnUncertain: true, turnRevision: 3, turnEventRevision: 4,
      ...(identified ? { turnNativeId: 'old-prompt', turnNativeRevision: 3, turnConversationId: 'thread' } : {}) };
    // optionally retain application activity bound to the uncertain turn
    const calendarActivity = ownsCalendar ? { activityId: 'calendar-a', clientUserMessageId: 'client-a', conversationId: 'thread', processGeneration: 2, turnId: 'A' } : undefined;
    await writeFile(file, JSON.stringify([{ ...record, calendarActivity, lifecycleCommand }]), { mode: 0o600 });
    const confirmIdle = vi.fn<NonNullable<StructuredConnection['confirmIdle']>>(async () => () => true);
    const recoverOwnedTerminal = vi.fn<NonNullable<StructuredConnection['recoverOwnedTerminal']>>(async () => undefined);
    const deliver = vi.fn<StructuredConnection['deliver']>(async (_prompt, correlation) => {
      // model the native client's retained guard and write boundary
      if (correlation?.retainedIdle?.current() === false) return 'busy';
      correlation?.retainedIdle?.attempted();
      return 'started';
    });
    const commands = vi.fn<NonNullable<StructuredConnection['commands']>>(async () => []);
    const invokeSkill = vi.fn<NonNullable<StructuredConnection['invokeSkill']>>(async () => 'started');
    const cursor = vi.fn(() => 91);
    const close = vi.fn();
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const connection = { close, deliver, commands, invokeSkill, reconcileNative: async () => true, confirmIdle, recoverOwnedTerminal };
    let notify!: (event: StructuredEvent) => void;
    // restore display history without manufacturing a terminal receipt
    const attach = vi.fn(async (_holder: HolderRef, _kind: string, emit: (event: StructuredEvent) => void) => {
      notify = emit;
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'history', conversationId: 'thread', nativeDisplayOnly: true, previewAnswer: 'Earlier answer', items: [
        { id: 'old-prompt', kind: 'message', role: 'user', text: 'Earlier prompt' },
        { id: 'old-answer', kind: 'message', role: 'assistant', text: 'Earlier answer' }
      ] });
      return { holder, cursor, connection: connection as never };
    });
    const processes = { start, stop, attach, holderRunning: async () => true, stderr: async () => undefined };
    const agents = new StructuredAgents(processes, { file });
    await agents.reattach();
    // exercise either ordinary startup adoption or explicit retained recovery
    if (lifecycle === 'failed') await expect(agents.reconnectHolder('native', (await agents.agent('native'))!.recoveryProcessKey!)).resolves.toBe(true);
    await agents.saved();
    return { agents, attach, confirmIdle, close, commands, cursor, deliver, file, invokeSkill, notify,
      notifyAttached: (event: StructuredEvent) => notify(event), processes, recoverOwnedTerminal, record: { ...record, lifecycle: 'live', calendarActivity, lifecycleCommand }, start, stop };
  }

  // echo the exact correlated native start in wire order
  function echoRetainedStart(notify: (event: StructuredEvent) => void, clientUserMessageId: string, text: string): void {
    notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'started' } });
    notify({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: 'thread', turnId: 'B', clientUserMessageId, at: 1 } });
    notify({ type: 'transcript', nativeTurnId: 'B', item: { id: 'prompt-b', kind: 'message', role: 'user', text } });
  }

  // leave the new bytes visible without acknowledging their parent sync
  async function publishWithoutSync(path: string, value: string): Promise<never> {
    const temporary = `${path}.test-next`;
    await writeFile(temporary, value, { mode: 0o600 });
    await rename(temporary, path);
    throw new Error('fixture parent sync failed after rename');
  }

  // rejoin the exact echo with the original staged input before exposing acceptance
  it('recovers durable guarded acceptance with the staged prompt text and no resend', async () => {
    const { agents, deliver, file, notify, processes } = await retainedIdleFixture('live', false, undefined, true, 'working', true);
    const prompt = 'Next prompt';
    const promptId = 'queued-with-attachment';
    const reserve = vi.fn(async (_text: string) => true);
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const sent = await agents.turns.deliver('native', prompt, [{ name: 'context.txt', data: 'Y29udGV4dA==' }], { queuedPromptId: promptId, reserveGuardedHistory: reserve });
    expect(sent).toMatchObject({ status: 'submitted' });
    const [submittedText, correlation] = deliver.mock.calls[0]!;
    expect(submittedText).toMatch(/^Next prompt\n\nAttached files:\n@node_modules\/\.remote-agent-console\/attachments\/[^/]+\/context\.txt$/u);
    const stagedPath = submittedText.split('\n').at(-1)!.slice(1);
    expect(await readFile(join(dirname(file), stagedPath), 'utf8')).toBe('context');
    expect(reserve).toHaveBeenCalledExactlyOnceWith(submittedText);
    await expect(agents.turns.acceptedGuardedPrompt!('native')).resolves.toBeUndefined();

    const writes = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(publishWithoutSync);
    try {
      echoRetainedStart(notify, correlation!.clientUserMessageId, prompt);
      await agents.saved();
      await expect(agents.turns.acceptedGuardedPrompt!('native')).resolves.toBeUndefined();
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ retainedIdleAttempt: { activityId: promptId, submittedText, adoptedTurnId: 'B' } });
    } finally { writes.mockRestore(); }
    await expect(agents.turns.acceptedGuardedPrompt!('native')).resolves.toEqual({ promptId, text: submittedText });
    const reopened = new StructuredAgents(processes, { file });
    await reopened.reattach();
    await expect(reopened.turns.acceptedGuardedPrompt!('native')).resolves.toEqual({ promptId, text: submittedText });
    expect(deliver).toHaveBeenCalledOnce();
  });

  // roll back only reservations whose native write never became possible
  it('restores a guarded unsent reservation only after durable no-wire confirmation', async () => {
    const { agents, deliver, file, processes } = await retainedIdleFixture('live');
    const prompt = 'Never sent';
    const promptId = 'queued-no-wire';
    const reserve = vi.fn(async (_text: string) => false);
    const release = vi.fn(async () => false);
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    await expect(agents.deliver('native', prompt, { activityId: promptId, reserveGuardedHistory: reserve, releaseUnsentGuardedHistory: release })).resolves.toBe('busy');
    expect(reserve).toHaveBeenCalledExactlyOnceWith(prompt);
    expect(release).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
    const marker = { activityId: promptId, submittedText: prompt, noWire: true };
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ retainedIdleAttempt: marker });

    const reopened = new StructuredAgents(processes, { file });
    await reopened.reattach();
    const restore = vi.fn(async (_id: string) => true);
    const writes = vi.spyOn(privateFiles, 'writePrivate').mockImplementationOnce(publishWithoutSync);
    try { await expect(reopened.turns.restoreUnsentGuardedPrompt!('native', restore)).resolves.toBe(false); }
    finally { writes.mockRestore(); }
    expect(restore).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ retainedIdleAttempt: marker });
    await expect(reopened.turns.restoreUnsentGuardedPrompt!('native', restore)).resolves.toBe(true);
    expect(restore).toHaveBeenCalledExactlyOnceWith(promptId);
    expect(JSON.parse(await readFile(file, 'utf8'))[0].retainedIdleAttempt).toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
  });

  // the first calendar save must already contain exact no-wire recovery authority
  it('reopens after Calendar staging before skill lookup completes', async () => {
    const { agents, commands, deliver, file, invokeSkill, notify, processes } = await retainedIdleFixture('live');
    const observer = vi.fn(async () => true);
    const invalidate = vi.fn(async () => {});
    agents.useCalendarLifecycle(observer, invalidate, undefined, async () => true);
    notify({ type: 'capabilities', capabilities: { skillsTypedInput: true } as never });
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    // simulate a controller interruption at the first asynchronous preflight
    commands.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return [];
    });
    const pending = agents.deliver('native', '$example', { activityId: 'calendar-stage' });
    try {
      await entered.promise;
      const snapshot = await readFile(file, 'utf8');
      const staged = JSON.parse(snapshot)[0];
      expect(staged).toMatchObject({ calendarActivity: { activityId: 'calendar-stage', retainedRecovery: true },
        retainedIdleAttempt: { activityId: 'calendar-stage', submittedText: '$example', noWire: true } });
      expect(staged.retainedIdleAttempt.clientUserMessageId).toBe(staged.calendarActivity.clientUserMessageId);
      expect(staged.retainedIdleAttempt.conversationId).toBe(staged.calendarActivity.conversationId);
      expect(staged.retainedIdleAttempt.processGeneration).toBe(staged.calendarActivity.processGeneration);
      const reopenedFile = join(dirname(file), 'reopened-agents.json');
      await writeFile(reopenedFile, snapshot, { mode: 0o600 });
      const reopened = new StructuredAgents(processes, { file: reopenedFile });
      reopened.useCalendarLifecycle(observer, invalidate, undefined, async () => true);
      await reopened.reattach();
      const restore = vi.fn(async (_id: string) => true);
      await expect(reopened.turns.restoreUnsentGuardedPrompt!('native', restore)).resolves.toBe(true);
      expect(restore).toHaveBeenCalledExactlyOnceWith('calendar-stage');
      const restored = JSON.parse(await readFile(reopenedFile, 'utf8'))[0];
      expect(restored.calendarActivity).toBeUndefined();
      expect(restored.retainedIdleAttempt).toBeUndefined();
      expect(deliver).not.toHaveBeenCalled();
      expect(invokeSkill).not.toHaveBeenCalled();
      expect(observer).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      await expect(reopened.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
      await expect(reopened.deliver('native', '$example', { activityId: 'calendar-stage' })).resolves.toBe('started');
      expect(deliver).toHaveBeenCalledOnce();
    } finally {
      // the abandoned controller must not write after its idle proof is revoked
      notify({ type: 'native-idle-invalidated', conversationId: 'thread' });
      resume.resolve();
      await expect(pending).resolves.toBe('busy');
    }
  });

  // clear an exact pre-start calendar guard before spending its no-wire receipt
  it('retries the pre-start Calendar clear before restoring an unsent reservation', async () => {
    const { agents, deliver, file, processes } = await retainedIdleFixture('live');
    const observer = vi.fn(async () => true);
    agents.useCalendarLifecycle(observer, undefined, undefined, async () => true);
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const release = vi.fn(async () => false);
    const persist = privateFiles.writePrivate;
    const writes = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      const row = path === file ? JSON.parse(value)[0] : undefined;
      // retain both markers when the calendar clear cannot be published
      if (row?.retainedIdleAttempt?.noWire === true && row.calendarActivity === undefined) throw new Error('fixture Calendar clear unavailable');
      await persist(path, value);
    });
    try {
      await expect(agents.deliver('native', 'Never sent with Calendar', { activityId: 'calendar-no-wire',
        reserveGuardedHistory: async () => false, releaseUnsentGuardedHistory: release })).resolves.toBe('busy');
      await agents.saved();
    } finally { writes.mockRestore(); }
    const before = JSON.parse(await readFile(file, 'utf8'))[0];
    expect(before).toMatchObject({ retainedIdleAttempt: { activityId: 'calendar-no-wire', noWire: true },
      calendarActivity: { activityId: 'calendar-no-wire', retainedRecovery: true } });
    expect(before.calendarActivity.clientUserMessageId).toBe(before.retainedIdleAttempt.clientUserMessageId);
    expect(release).not.toHaveBeenCalled();
    const reopened = new StructuredAgents(processes, { file });
    reopened.useCalendarLifecycle(observer, undefined, undefined, async () => true);
    await reopened.reattach();
    const restore = vi.fn(async (_id: string) => true);
    let failed = false;
    const clear = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      const row = path === file ? JSON.parse(value)[0] : undefined;
      // a recovered clear must survive its own durable publication
      if (!failed && row?.retainedIdleAttempt?.noWire === true && row.calendarActivity === undefined) {
        failed = true;
        throw new Error('fixture recovered Calendar clear unavailable');
      }
      await persist(path, value);
    });
    try { await expect(reopened.turns.restoreUnsentGuardedPrompt!('native', restore)).resolves.toBe(false); }
    finally { clear.mockRestore(); }
    expect(restore).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ retainedIdleAttempt: { noWire: true }, calendarActivity: before.calendarActivity });
    await expect(reopened.turns.restoreUnsentGuardedPrompt!('native', restore)).resolves.toBe(true);
    expect(restore).toHaveBeenCalledExactlyOnceWith('calendar-no-wire');
    const after = JSON.parse(await readFile(file, 'utf8'))[0];
    expect(after.calendarActivity).toBeUndefined();
    expect(after.retainedIdleAttempt).toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
  });

  // owner attestation follows an exact retained holder instead of the dashboard reconnect key
  it('witnesses an original exit only after exact holder absence', async () => {
    const { agents, notify, notifyAttached, processes } = await retainedIdleFixture('live');
    const owner = (await agents.turns.originalDeliveryOwner!('native'))!;
    const initialKey = (await agents.agent('native'))!.recoveryProcessKey!;
    expect(owner).toBeDefined();
    notify({ type: 'exited' });
    await vi.waitFor(async () => expect((await agents.agent('native'))?.structured?.nativeHolderReconnect).toBe(true));
    await expect(agents.turns.attestTerminalOwner!('native', owner, 'exited')).resolves.toBe(false);
    const reconnectKey = (await agents.agent('native'))!.recoveryProcessKey!;
    expect(reconnectKey).not.toBe(initialKey);
    await expect(agents.reconnectHolder('native', reconnectKey)).resolves.toBe(true);
    await expect(agents.turns.originalDeliveryOwner!('native')).resolves.toBe(owner);
    notify({ type: 'exited' });
    expect((await agents.agent('native'))?.structured?.lifecycle).toBe('live');
    const currentKey = (await agents.agent('native'))!.recoveryProcessKey!;
    processes.holderRunning = async () => false;
    notifyAttached({ type: 'exited' });
    await vi.waitFor(async () => expect((await agents.agent('native'))?.structured?.lifecycle).toBe('exited'));
    expect(await agents.turns.observe((await agents.agent('native'))!, {})).toEqual({ type: 'exited' });
    await expect(agents.turns.attestTerminalOwner!('native', owner, 'exited')).resolves.toBe(true);
    await expect(agents.turns.attestTerminalOwner!('native', currentKey, 'exited')).resolves.toBe(true);
    await expect(agents.turns.attestTerminalOwner!('native', initialKey, 'exited')).resolves.toBe(false);
    await expect(agents.turns.attestTerminalOwner!('native', owner, 'closed')).resolves.toBe(false);
    await agents.saved();
  });

  // returning to the original conversation cannot resurrect an old dispatch after reopen
  it('keeps a later conversation selection distinct even when both writes fail before reopen', async () => {
    const { agents, file, notify, processes } = await retainedIdleFixture('live');
    const original = await agents.turns.originalDeliveryOwner!('native');
    const persist = privateFiles.writePrivate;
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      if (path === file && JSON.parse(value)[0]?.deliverySelectionRevision !== undefined) throw new Error('selection history write failed');
      await persist(path, value);
    });
    try {
      notify({ type: 'conversation', id: 'different-thread' });
      await agents.saved();
      notify({ type: 'conversation', id: 'thread' });
      await agents.saved();
      const persisted = JSON.parse(await readFile(file, 'utf8'))[0];
      expect(persisted.conversationId).toBe('thread');
      expect(persisted.deliverySelectionRevision).toBeUndefined();
    } finally { write.mockRestore(); }
    const reopened = new StructuredAgents(processes, { file });
    await reopened.reattach();
    const current = await reopened.turns.originalDeliveryOwner!('native');
    expect(current).toBeDefined();
    expect(current).not.toBe(original);
    processes.holderRunning = async () => false;
    const attached = vi.mocked(processes.attach).mock.calls.at(-1)![2];
    attached({ type: 'exited' });
    await vi.waitFor(async () => expect((await reopened.agent('native'))?.structured?.lifecycle).toBe('exited'));
    await expect(reopened.turns.attestTerminalOwner!('native', original!, 'exited')).resolves.toBe(false);
    await expect(reopened.turns.attestTerminalOwner!('native', current!, 'exited')).resolves.toBe(true);
    await reopened.saved();
  });

  // a failed selection write cannot expose either epoch as authorized delivery evidence
  it('holds later conversation ownership until its revision persists', async () => {
    const { agents, file, notify } = await retainedIdleFixture('live');
    const original = await agents.turns.originalDeliveryOwner!('native');
    const persist = privateFiles.writePrivate;
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      if (path === file && JSON.parse(value)[0]?.deliverySelectionRevision === 1) throw new Error('selection write failed');
      await persist(path, value);
    });
    try {
      notify({ type: 'conversation', id: 'other-thread' });
      await expect(agents.turns.deliverySelectionStamp!('native')).resolves.toBeUndefined();
      await expect(agents.turns.originalDeliveryOwner!('native')).resolves.toBeUndefined();
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ conversationId: 'thread' });
    } finally { write.mockRestore(); }
    const current = await agents.turns.originalDeliveryOwner!('native');
    expect(current).toBeDefined();
    expect(current).not.toBe(original);
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ conversationId: 'other-thread', deliverySelectionRevision: 1 });
  });

  // malformed and exhausted saved revisions cannot alias an unselected delivery owner
  it.each(['bad', Number.MAX_SAFE_INTEGER])('holds delivery attribution for an invalid selection revision %s', async revision => {
    const { agents, file, record, processes } = await retainedIdleFixture('live');
    await agents.saved();
    await writeFile(file, JSON.stringify([{ ...record, deliverySelectionRevision: revision }]));
    const reopened = new StructuredAgents(processes, { file });
    await reopened.reattach();
    expect((await reopened.agent('native'))?.structured?.lifecycle).toBe('live');
    await expect(reopened.turns.deliverySelectionStamp!('native')).resolves.toBeUndefined();
    await expect(reopened.turns.originalDeliveryOwner!('native')).resolves.toBeUndefined();
    await reopened.saved();
  });

  // the display exit produced by an operator stop carries no native outcome proof
  it('does not attest an operator stop as a witnessed original exit', async () => {
    const { agents, notify } = await retainedIdleFixture('live');
    const owner = (await agents.turns.originalDeliveryOwner!('native'))!;
    await expect(agents.stop('native', 'Stopped by test')).resolves.toBe(true);
    notify({ type: 'exited' });
    expect(await agents.turns.observe((await agents.agent('native'))!, {})).toEqual({ type: 'exited' });
    await expect(agents.turns.attestTerminalOwner!('native', owner, 'exited')).resolves.toBe(false);
  });

  // replacement and guard publication exclude each other before either native send can start
  it('reserves replacement against retained send admission in both orders', async () => {
    const { agents, deliver, file } = await retainedIdleFixture('live');
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const releaseReplacement = await agents.turns.reserveOwnerReplacement!('native');
    expect(releaseReplacement).toBeDefined();
    await expect(agents.deliver('native', 'Wait for replacement')).resolves.toBe('busy');
    expect(deliver).not.toHaveBeenCalled();
    releaseReplacement!();
    let releaseSend!: () => void;
    const wait = new Promise<void>(resolve => { releaseSend = resolve; });
    const admitted = vi.fn(async () => { await wait; return true; });
    agents.useCalendarLifecycle(async () => {}, undefined, undefined, admitted);
    const send = agents.deliver('native', 'Own the current holder', { activityId: 'queued-prompt' });
    try {
      await vi.waitFor(() => expect(admitted).toHaveBeenCalledOnce());
      expect(JSON.parse(await readFile(file, 'utf8'))[0].retainedIdleAttempt).toBeUndefined();
      await expect(agents.turns.reserveOwnerReplacement!('native')).resolves.toBeUndefined();
      expect(deliver).not.toHaveBeenCalled();
    } finally { releaseSend(); await send; await agents.saved(); }
    expect(deliver).toHaveBeenCalledOnce();
  });

  // a subsequent prompt on a recovered holder needs its own dispatch outcome after controller restart
  it('keeps a failed successor dispatch recoverable when storing prompt history fails', async () => {
    const { agents, deliver, file, notify, processes } = await retainedIdleFixture();
    const directory = dirname(file);
    const dispatchFile = join(directory, 'dispatches.json');
    const history = new PromptHistoryService(join(directory, 'history.json'));
    const queue = new QueuedPromptService(join(directory, 'queue.json'));
    const operations = new PromptOperationLedger(join(directory, 'operations.json'));
    const policy = new IntegrationPolicyService(join(directory, 'policy.json'));
    const promptService = new PromptService({} as never, {} as never, history, queue, undefined, undefined, undefined, undefined,
      undefined, undefined, agents.turns, undefined, { operations, policy });
    let time = 1_000_000;
    const report = vi.fn(async () => 'report');
    // reopen the dispatch owner over the same files without the old process's in-flight prompt
    const dispatchStore = () => new Dispatches({ file: dispatchFile, submit: report, queued: id => queue.list(promptScope(id)),
      history: (id, entryId, promptId) => history.findDispatchEntry(promptScope(id), entryId, promptId), inFlight: () => undefined, notify: () => undefined, now: () => time });
    promptService.useDispatches(dispatchStore());
    await promptService.observe((await agents.agent('native'))!);
    expect((await agents.agent('native'))?.attention).toBe('finished');
    // complete the guarded first send so the later delivery uses ordinary structured bookkeeping
    deliver.mockImplementationOnce(async (_prompt, correlation) => {
      expect(correlation?.retainedIdle?.current()).toBe(true);
      correlation!.retainedIdle!.attempted();
      notify({ type: 'turn', nativeTurnId: 'first-after-recovery', turn: { type: 'started' } });
      notify({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: 'thread', turnId: 'first-after-recovery', clientUserMessageId: correlation!.clientUserMessageId, at: 1 } });
      notify({ type: 'transcript', nativeTurnId: 'first-after-recovery', item: { id: 'recovery-prompt', kind: 'message', role: 'user', text: 'Confirm recovery' } });
      notify({ type: 'turn', nativeTurnId: 'first-after-recovery', turn: { type: 'settled', message: 'Recovered' } });
      return 'started';
    });
    await expect(promptService.submit('native', 'Confirm recovery')).resolves.toBe(true);
    await promptService.observe((await agents.agent('native'))!);
    await expect(agents.turns.guardedAttempt!('native')).resolves.toBe(false);

    vi.spyOn(history, 'record').mockRejectedValueOnce(new Error('history write failed'));
    const promptId = await promptService.submitFrom('native', 'Run the Conductor task', { from: 'conductor' });
    expect(promptId).toBeDefined();
    expect(deliver).toHaveBeenCalledTimes(2);
    // receive the exact failure after delivery but before prompt observation settles the dispatch
    notify({ type: 'turn', nativeTurnId: 'successor', turn: { type: 'started' } });
    notify({ type: 'transcript', nativeTurnId: 'successor', item: { id: 'successor-prompt', kind: 'message', role: 'user', text: 'Run the Conductor task' } });
    notify({ type: 'turn', nativeTurnId: 'successor', turn: { type: 'failed' } });
    await agents.saved();
    await expect(agents.turns.observe((await agents.agent('native'))!, {})).resolves.toEqual({ type: 'failed' });
    await expect(queue.list(promptScope('native'))).resolves.toEqual([]);
    await expect(history.list(promptScope('native'))).resolves.toMatchObject([{ text: 'Confirm recovery', answer: 'Recovered' }]);
    expect(JSON.parse(await readFile(dispatchFile, 'utf8'))).toEqual([{
      promptId, from: 'conductor', to: 'native', delivered: true, deliveredTo: 'native'
    }]);

    const reopened = new StructuredAgents(processes, { file });
    await reopened.reattach();
    const target = (await reopened.agent('native'))!;
    expect(target.attention).toBe('finished');
    const sender = { ...target, id: 'conductor' };
    const replacement = { ...target, id: 'replacement', transport: 'tmux', panel: 'terminal', structured: undefined } as const;
    const dispatches = dispatchStore();
    await dispatches.sweep([sender, target]);
    time += 61_000;
    await dispatches.sweep([sender, target]);
    expect(report).not.toHaveBeenCalled();
    await expect(dispatches.open(sender.id)).resolves.toEqual([{ promptId, to: target.id, delivered: true }]);

    await dispatches.handedOver(target.id, replacement.id);
    // handover activates the stricter outcome check while retaining the original delivery source
    expect(JSON.parse(await readFile(dispatchFile, 'utf8'))).toEqual([{
      promptId, from: 'conductor', to: replacement.id, delivered: true, deliveredTo: target.id, moved: true, requireOutcome: true
    }]);
    const afterHandover = dispatchStore();
    afterHandover.ended(promptId!, 'failed', undefined, replacement.id);
    await afterHandover.sweep([sender, replacement]);
    time += 61_000;
    await afterHandover.sweep([sender, replacement]);
    await expect(afterHandover.open(sender.id)).resolves.toEqual([{ promptId, to: replacement.id, delivered: true }]);
    expect(report).not.toHaveBeenCalled();

    afterHandover.ended(promptId!, 'failed', undefined, target.id);
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(sender.id, expect.stringContaining(`${promptId} you queued to Agent ${replacement.id} failed.`), { label: 'report' }));
    await afterHandover.sweep([sender, replacement]);
    expect(report).toHaveBeenCalledOnce();
    await expect(afterHandover.open(sender.id)).resolves.toEqual([]);
    await reopened.saved();
  });

  // both adoption paths can admit the next prompt on the original process
  it.each(['live', 'failed'] as const)('releases an empty retained idle scope adopted from %s', async lifecycle => {
    const { agents, attach, confirmIdle, close, cursor, deliver, file, record, start, stop } = await retainedIdleFixture(lifecycle);
    const originalHistory = (await agents.transcript('native', 10))?.items;
    const before = await agents.agent('native');
    expect(before).toMatchObject({ attention: 'working', structured: { resyncing: true } });
    await expect(agents.deliver('native', 'Next prompt')).resolves.toBe('busy');
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    expect(confirmIdle).toHaveBeenCalledExactlyOnceWith('thread');
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual(record);
    expect(await agents.agent('native')).toMatchObject({ attention: 'finished', conversationId: 'thread', recoveryProcessKey: before?.recoveryProcessKey });
    expect((await agents.agent('native'))?.structured?.resyncing).toBeUndefined();
    expect((await agents.transcript('native', 10))?.items).toEqual(originalHistory);
    expect(await agents.turns.observe((await agents.agent('native'))!, {})).toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
    await expect(agents.deliver('native', 'Next prompt')).resolves.toBe('started');
    expect(deliver).toHaveBeenCalledExactlyOnceWith('Next prompt', expect.objectContaining({ clientUserMessageId: expect.any(String), retainedIdle: expect.any(Object) }));
    expect(attach).toHaveBeenCalledOnce();
    expect(cursor).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await agents.saved();
  });

  // completed native work during dispatch preflight takes precedence over the idle receipt
  it.each(['short native turn', 'active goal'] as const)('releases a queued Calendar reservation when %s supersedes idle during skill lookup', async interruption => {
    const { agents, commands, deliver, file, invokeSkill, notify, record } = await retainedIdleFixture();
    notify({ type: 'capabilities', capabilities: { skillsTypedInput: true } as never });
    const calendar = vi.fn(async () => {});
    const invalidate = vi.fn(async () => {});
    agents.useCalendarLifecycle(calendar, invalidate);
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const lookup = Promise.withResolvers<void>();
    const finishLookup = Promise.withResolvers<void>();
    // reserve the activity before holding the typed skill lookup
    commands.mockImplementationOnce(async () => {
      lookup.resolve();
      await finishLookup.promise;
      return [{ name: '$example' }];
    });
    const pending = agents.deliver('native', '$example', { queued: true, activityId: 'queued-next' });
    try {
      await lookup.promise;
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ calendarActivity: { activityId: 'queued-next' } });
      // an active goal can be authoritative before any working notification
      if (interruption === 'active goal') {
        notify({ type: 'goal', goal: { threadId: 'thread', status: 'active', objective: 'Continue native work', createdAt: 1, updatedAt: 2, tokensUsed: 0, timeUsedSeconds: 0 } });
        expect((await agents.agent('native'))?.structured?.resyncing).toBe(true);
      } else {
        notify({ type: 'turn', nativeTurnId: 'ambient', turn: { type: 'started' } });
        notify({ type: 'turn', nativeTurnId: 'ambient', turn: { type: 'settled', message: '' } });
      }
      finishLookup.resolve();
      await expect(pending).resolves.toBe('busy');
      expect(deliver).not.toHaveBeenCalled();
      expect(invokeSkill).not.toHaveBeenCalled();
      expect(calendar).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual(record);
    } finally {
      finishLookup.resolve();
      await pending;
    }
  });

  // selected native evidence can revoke readiness without a turn notification
  it.each(['active goal', 'stale native proof', 'selected invalidation'] as const)('rejects the first send when %s invalidates published readiness', async reason => {
    const { agents, confirmIdle, deliver, notify } = await retainedIdleFixture();
    let idle = true;
    confirmIdle.mockResolvedValueOnce(() => idle);
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    // the Goal event alone updates the provider's ready projection
    if (reason === 'active goal') {
      notify({ type: 'goal', goal: { threadId: 'thread', status: 'active', objective: 'Continue native work', createdAt: 1, updatedAt: 2, tokensUsed: 0, timeUsedSeconds: 0 } });
      expect((await agents.agent('native'))?.structured?.resyncing).toBe(true);
    } else if (reason === 'selected invalidation') {
      notify({ type: 'native-idle-invalidated', conversationId: 'foreign-thread' });
      expect((await agents.agent('native'))?.attention).toBe('finished');
      notify({ type: 'native-idle-invalidated', conversationId: 'thread' });
      expect((await agents.agent('native'))?.structured?.resyncing).toBe(true);
    } else idle = false;
    await expect(agents.deliver('native', 'Next prompt')).resolves.toBe('busy');
    expect((await agents.agent('native'))?.structured?.resyncing).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
  });

  // a start reply alone cannot replace the uncertain native frontier
  it('preserves an unknown predecessor until the exact successor echo is confirmed', async () => {
    const { agents, deliver, file, notify, record } = await retainedIdleFixture('failed', false, undefined, true, 'unknown');
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    await expect(agents.deliver('native', 'Next prompt')).resolves.toBe('started');
    await agents.saved();
    const correlation = deliver.mock.calls[0]?.[1];
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual({
      ...record, retainedIdleAttempt: { clientUserMessageId: correlation!.clientUserMessageId, conversationId: 'thread', processGeneration: 2 }
    });
    await expect(agents.deliver('native', 'Too soon')).resolves.toBe('busy');
    echoRetainedStart(notify, correlation!.clientUserMessageId, 'Next prompt');
    await agents.saved();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual({
      ...record, turnState: 'working', turnUncertain: false, turnRevision: 4, turnEventRevision: 5, turnNativeId: 'prompt-b', turnNativeRevision: 4
    });
  });

  // guard an ambiguous native write even when more wire events eventually arrive
  it.each([false, true])('keeps an ambiguous first send fenced for owner recovery (Calendar: %s)', async usesCalendar => {
    const { agents, deliver, file, notify, processes, record } = await retainedIdleFixture('live');
    const calendar = vi.fn(async () => {});
    const invalid = vi.fn(async () => {});
    const preserveStaging = vi.fn();
    const queue = new QueuedPromptService(join(dirname(file), 'pending-queue.json'));
    const history = new PromptHistoryService(join(dirname(file), 'pending-history.json'));
    const scope = promptScope('native');
    // exercise both Calendar ownership and a stand-alone queued request
    if (usesCalendar) agents.useCalendarLifecycle(calendar, invalid);
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const queued = (await queue.enqueue(scope, 'Queued prompt'))!;
    // a malformed reply can follow a successfully issued native write
    deliver.mockImplementationOnce(async (_prompt, correlation) => {
      expect(correlation?.retainedIdle?.current()).toBe(true);
      correlation?.retainedIdle?.attempted();
      return 'refused';
    });
    await expect(agents.deliver('native', 'Queued prompt', { queued: true, activityId: queued.id, preserveStaging })).resolves.toBe('busy');
    expect(preserveStaging).toHaveBeenCalledOnce();
    const first = deliver.mock.calls[0]?.[1];
    notify({ type: 'turn', nativeTurnId: 'A', turn: { type: 'started' } });
    notify({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: 'thread', turnId: 'A', clientUserMessageId: first!.clientUserMessageId, at: 1 } });
    notify({ type: 'transcript', nativeTurnId: 'A', item: { id: 'prompt-a', kind: 'message', role: 'user', text: 'Queued prompt' } });
    notify({ type: 'turn', nativeTurnId: 'A', turn: { type: 'settled', message: 'Uncredited result' } });
    notify({ type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: 'thread', turnId: 'A', outcome: 'done', at: 2 } });
    await expect(agents.deliver('native', 'Another prompt')).resolves.toBe('busy');
    const proveEmpty = vi.fn(async () => () => true);
    await expect(agents.turns.reconcileUnownedIdle!('native', proveEmpty)).resolves.toBe(false);
    expect(proveEmpty).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledOnce();
    expect(await agents.turns.observe((await agents.agent('native'))!, {})).toBeUndefined();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual({
      ...record, retainedIdleAttempt: { activityId: queued.id, submittedText: queued.text, clientUserMessageId: first!.clientUserMessageId, conversationId: 'thread', processGeneration: 2 },
      ...(usesCalendar ? { calendarActivity: { activityId: queued.id, clientUserMessageId: first!.clientUserMessageId, conversationId: 'thread', processGeneration: 2, retainedRecovery: true } } : {})
    });
    expect(calendar).not.toHaveBeenCalled();
    expect(invalid).not.toHaveBeenCalled();
    await queue.remove(scope, queued.id);
    expect(await queue.list(scope)).toEqual([]);
    expect(await history.list(scope)).toEqual([]);
    const restarted = new StructuredAgents(processes, { file });
    await restarted.reattach();
    expect((await restarted.agent('native'))?.structured?.resyncing).toBe(true);
    await expect(restarted.turns.reconcileUnownedIdle!('native', proveEmpty)).resolves.toBe(false);
    expect(proveEmpty).not.toHaveBeenCalled();
    await expect(restarted.deliver('native', 'Queued prompt')).resolves.toBe('busy');
    expect(deliver).toHaveBeenCalledOnce();
  });

  // preflight refusal is definitive and does not consume the live observation
  it('leaves the retained holder usable after a refusal before native send', async () => {
    const { agents, deliver, file, record } = await retainedIdleFixture();
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    deliver.mockResolvedValueOnce('refused');
    await expect(agents.deliver('native', 'Refused before send')).resolves.toBe('refused');
    expect((await agents.agent('native'))?.attention).toBe('finished');
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual(record);
    await expect(agents.deliver('native', 'Next prompt')).resolves.toBe('started');
  });

  // a failed removal keeps even a definitively unsent marker fenced
  it('holds a retained prepared attempt when no-wire cleanup cannot be recorded', async () => {
    const { agents, deliver, file, processes, record } = await retainedIdleFixture('live');
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const write = privateFiles.writePrivate;
    const writes = vi.spyOn(privateFiles, 'writePrivate').mockImplementationOnce(write).mockRejectedValueOnce(new Error('fixture marker removal failed'));
    deliver.mockResolvedValueOnce('refused');
    try {
      await expect(agents.deliver('native', 'Refused before send')).resolves.toBe('busy');
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual({
        ...record, retainedIdleAttempt: { clientUserMessageId: deliver.mock.calls[0]?.[1]?.clientUserMessageId, conversationId: 'thread', processGeneration: 2 }
      });
      const reopened = new StructuredAgents(processes, { file });
      await reopened.reattach();
      const tryEmpty = vi.fn(async () => () => true);
      await expect(reopened.turns.reconcileUnownedIdle!('native', tryEmpty)).resolves.toBe(false);
      expect(tryEmpty).not.toHaveBeenCalled();
      await expect(reopened.deliver('native', 'Next prompt')).resolves.toBe('busy');
      expect(deliver).toHaveBeenCalledOnce();
    } finally {
      writes.mockRestore();
    }
  });

  // keep malformed attempt evidence without losing the retained holder
  it.each([null, { conversationId: 'thread', processGeneration: -1 }, { clientUserMessageId: 'valid-shape', conversationId: 'other-thread', processGeneration: 2 }])('holds a malformed or mismatched retained attempt on reload (%j)', async retainedIdleAttempt => {
    const { deliver, file, processes, record } = await retainedIdleFixture('live');
    const guarded = { ...record, retainedIdleAttempt, turnUncertain: false };
    await writeFile(file, JSON.stringify([guarded]), { mode: 0o600 });
    const reopened = new StructuredAgents(processes, { file });
    await reopened.reattach();
    expect(await reopened.agent('native')).toMatchObject({ conversationId: 'thread', structured: { lifecycle: 'live', resyncing: true } });
    const tryEmpty = vi.fn(async () => () => true);
    await expect(reopened.turns.reconcileUnownedIdle!('native', tryEmpty)).resolves.toBe(false);
    expect(tryEmpty).not.toHaveBeenCalled();
    await expect(reopened.deliver('native', 'Next prompt')).resolves.toBe('busy');
    expect(deliver).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual(guarded);
  });

  // the exact terminal can be retried after either durable receipt write fails
  it.each(['Calendar start', 'Calendar receipt', 'holder retirement'] as const)('reopens a guarded Calendar terminal after failed %s', async failure => {
    const { agents, deliver, file, notify, processes } = await retainedIdleFixture('live');
    const calendarFile = join(dirname(file), 'calendar-terminal.json');
    const calendarStartFile = join(dirname(file), 'calendar-start.json');
    const questionFile = join(dirname(file), 'calendar-question.json');
    const resolutionFile = join(dirname(file), 'calendar-resolution.json');
    const invalid = vi.fn(async () => {});
    const retired = vi.fn(async () => {});
    // confirm the fixture Calendar sink only after durable publication
    const observer: Parameters<StructuredAgents['useCalendarLifecycle']>[0] = async (event, confirm) => {
      if (event.type !== 'settled') return;
      expect(confirm).toBe(true);
      try { await privateFiles.writePrivate(calendarFile, JSON.stringify(event)); return true; } catch { return false; }
    };
    const confirmStart: NonNullable<Parameters<StructuredAgents['useCalendarLifecycle']>[5]> = async event => {
      try { await privateFiles.writePrivate(calendarStartFile, JSON.stringify(event)); return true; } catch { return false; }
    };
    const confirmQuestion: NonNullable<Parameters<StructuredAgents['useCalendarLifecycle']>[6]> = async event => {
      await privateFiles.writePrivate(event.type === 'question-opened' ? questionFile : resolutionFile, JSON.stringify(event));
      return true;
    };
    agents.useCalendarLifecycle(observer, invalid, retired, async () => true, undefined, confirmStart, confirmQuestion);
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    await expect(agents.deliver('native', 'Queued prompt', { activityId: 'calendar-q' })).resolves.toBe('started');
    const correlation = deliver.mock.calls[0]?.[1];
    const failedWrite = vi.fn();
    const write = privateFiles.writePrivate;
    const writes = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (target, text) => {
      // fail once before rename without affecting the other store or rollback
      if (failure === 'Calendar start' && target === calendarStartFile || failedWrite.mock.calls.length === 0 && (failure === 'Calendar receipt' ? target === calendarFile
        : failure === 'holder retirement' && target === file && JSON.parse(text)[0]?.calendarActivity === undefined)) {
        failedWrite();
        throw new Error('fixture Calendar publication failed');
      }
      await write(target, text);
    });
    try {
      notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'started' } });
      notify({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: 'thread', turnId: 'B', clientUserMessageId: correlation!.clientUserMessageId, at: 100 } });
      notify({ type: 'transcript', nativeTurnId: 'B', item: { id: 'prompt-b', kind: 'message', role: 'user', text: 'Queued prompt' } });
      // retain the ordered first question while its start receipt remains unreadable
      if (failure === 'Calendar start') {
        notify({ type: 'native-lifecycle', lifecycle: { type: 'question-opened', conversationId: 'thread', turnId: 'B', requestId: 1, itemId: 'review', at: 120 } });
        notify({ type: 'native-lifecycle', lifecycle: { type: 'question-resolved', conversationId: 'thread', turnId: 'B', requestId: '1', itemId: 'review', at: 122 } });
        notify({ type: 'native-lifecycle', lifecycle: { type: 'question-resolved', conversationId: 'thread', turnId: 'B', requestId: 1, itemId: 'review', at: 132 } });
      }
      notify({ type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: 'thread', turnId: 'B', outcome: 'done', at: 200 } });
      notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'settled', message: 'Answer' } });
      await vi.waitFor(() => expect(failedWrite.mock.calls.length).toBe(failure === 'Calendar start' ? 4 : 1));
      await agents.saved();
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({
        retainedIdleAttempt: { activityId: 'calendar-q', adoptedTurnId: 'B' },
        calendarActivity: { activityId: 'calendar-q', turnId: 'B', retainedRecovery: true, startedAt: 100, terminal: { at: 200, outcome: 'done' } }
      });
      if (failure === 'Calendar start') {
        expect(JSON.parse(await readFile(file, 'utf8'))[0].calendarActivity.question).toEqual({ requestId: 1, itemId: 'review', openedAt: 120, resolvedAt: 132 });
        await expect(readFile(questionFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      }
      expect(retired).not.toHaveBeenCalled();
    } finally { writes.mockRestore(); }
    const reopened = new StructuredAgents(processes, { file });
    reopened.useCalendarLifecycle(observer, invalid, retired, async () => true, undefined, confirmStart, confirmQuestion);
    await reopened.reattach();
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(file, 'utf8'))[0]?.calendarActivity).toBeUndefined();
      expect(retired).toHaveBeenCalledOnce();
    });
    expect(JSON.parse(await readFile(calendarStartFile, 'utf8'))).toMatchObject({ activityId: 'calendar-q', turnId: 'B', at: new Date(100).toISOString() });
    // recovery delivers the original occurrences from the retained owner record
    if (failure === 'Calendar start') {
      expect(JSON.parse(await readFile(questionFile, 'utf8'))).toMatchObject({ activityId: 'calendar-q', turnId: 'B', requestId: 1, at: new Date(120).toISOString() });
      expect(JSON.parse(await readFile(resolutionFile, 'utf8'))).toMatchObject({ activityId: 'calendar-q', turnId: 'B', requestId: 1, at: new Date(132).toISOString() });
    }
    expect(JSON.parse(await readFile(calendarFile, 'utf8'))).toMatchObject({ activityId: 'calendar-q', turnId: 'B', outcome: 'done', at: new Date(200).toISOString() });
    expect(invalid).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledOnce();
  });

  // the saved unavailable transition resumes after a failed Calendar or holder write
  it.each(['sink acknowledgement', 'holder retirement'] as const)('reopens exact unavailable question capture after failed %s', async failure => {
    const { agents, deliver, file, notify, processes, recoverOwnedTerminal } = await retainedIdleFixture('live');
    const calendarFile = join(dirname(file), 'calendar-lifecycle.json');
    const signals: CalendarSignal[] = [];
    let acceptUnavailable = failure !== 'sink acknowledgement';
    const options = { file: calendarFile, sink: { admit: async () => true,
      signal: async (event: CalendarSignal) => { signals.push(event); }, confirmUnavailable: async () => acceptUnavailable },
      labels: async () => ({ worktree: 'Fixture', agent: 'OMX' }) };
    // use the real lifecycle store on each controller instance
    const bindCalendar = (controller: StructuredAgents) => {
      const lifecycle = new GoogleCalendarLifecycle(options);
      controller.useCalendarLifecycle((event, strict) => strict === true && event.type === 'settled' ? lifecycle.confirmStructuredTerminal(event) : lifecycle.observeStructured(event),
        undefined, event => lifecycle.releaseStructuredTerminal(event), (id, agentId) => lifecycle.ownsStructuredActivity(id, agentId),
        (event, released, retryOnly) => lifecycle.confirmStructuredUnavailable(event, released, retryOnly),
        event => lifecycle.confirmStructuredStart(event), event => lifecycle.confirmStructuredQuestion(event));
      return lifecycle;
    };
    const lifecycle = bindCalendar(agents);
    await lifecycle.admit({ id: 'known-work', agentId: 'native', kind: 'omx', submittedAt: new Date(90).toISOString(), transport: 'structured' });
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    await expect(agents.deliver('native', 'Work needing a question', { activityId: 'known-work' })).resolves.toBe('started');
    const clientId = deliver.mock.calls[0]?.[1]?.clientUserMessageId;
    expect(clientId).toBeDefined();
    const selected = { conversationId: 'thread', turnId: 'given-turn' };
    const question = { ...selected, requestId: 4, itemId: 'q' };
    notify({ type: 'turn', nativeTurnId: selected.turnId, turn: { type: 'started' } });
    notify({ type: 'native-lifecycle', lifecycle: { ...selected, type: 'started', clientUserMessageId: clientId!, at: 100 } });
    notify({ type: 'transcript', nativeTurnId: selected.turnId, item: { id: 'user-bound', kind: 'message', role: 'user', text: 'Work needing a question' } });
    notify({ type: 'native-lifecycle', lifecycle: { ...question, type: 'question-opened', at: 120 } });
    notify({ type: 'native-lifecycle', lifecycle: { ...question, type: 'question-resolved', at: 140 } });
    notify({ type: 'native-lifecycle-unavailable', ...selected, reason: 'reattach-terminal-without-timestamp' });
    notify({ type: 'native-thread-status', conversationId: 'thread', working: false });
    await expect(agents.turns.acknowledgeConsumed!('native', 'known-work')).resolves.toBe(true);
    recoverOwnedTerminal.mockResolvedValueOnce({ outcome: 'completed', answer: 'Saved answer' });
    await expect(agents.turns.ownedTerminal!('native', 'known-work')).resolves.toEqual({ type: 'settled', message: 'Saved answer' });
    const persist = privateFiles.writePrivate;
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      if (failure === 'holder retirement' && path === file && JSON.parse(value)[0]?.calendarActivity === undefined) throw new Error('holder capture retirement failed');
      await persist(path, value);
    });
    try { await expect(agents.turns.acknowledgeOwnedTerminal!('native', 'known-work')).resolves.toBe(false); }
    finally { write.mockRestore(); }
    const stored = JSON.parse(await readFile(calendarFile, 'utf8')).records[0];
    expect(stored).toMatchObject({ startedAt: new Date(100).toISOString(), questionAt: new Date(120).toISOString(),
      questionResolvedAt: new Date(140).toISOString(), captureUnavailable: { activityId: 'known-work', turnId: selected.turnId } });
    expect(stored.finishedAt).toBeUndefined();
    expect(stored.terminal === true).toBe(failure === 'holder retirement');
    const reopened = new StructuredAgents(processes, { file });
    bindCalendar(reopened);
    await reopened.reattach();
    acceptUnavailable = true;
    await expect(reopened.turns.acknowledgeOwnedTerminal!('native', 'known-work')).resolves.toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))[0].calendarActivity).toBeUndefined();
    expect(JSON.parse(await readFile(calendarFile, 'utf8')).records).toEqual([]);
    expect(signals.map(event => event.type)).toEqual(['sent', 'started', 'question']);
    expect(deliver).toHaveBeenCalledOnce();
    await reopened.saved();
  });

  // a restarted controller must establish its own live proof
  it('requires fresh idle proof after controller restart', async () => {
    const { agents, confirmIdle, deliver, file, processes, record } = await retainedIdleFixture('live');
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual(record);
    const restarted = new StructuredAgents(processes, { file });
    await restarted.reattach();
    expect(await restarted.agent('native')).toMatchObject({ attention: 'working', structured: { resyncing: true } });
    await expect(restarted.deliver('native', 'Next prompt')).resolves.toBe('busy');
    await expect(restarted.turns.reconcileUnownedIdle!('native', async generation => generation === 2 ? () => true : undefined)).resolves.toBe(true);
    expect(confirmIdle).toHaveBeenCalledTimes(2);
    expect(deliver).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual(record);
  });

  // native adoption and durable dequeue independently release their half of the guard
  it.each(['adopt first', 'consume first', 'restart before dequeue', 'failed dequeue', 'post-rename failure'] as const)('keeps the exact adopted queue claim through %s', async order => {
    const { agents, deliver, file, notify, processes } = await retainedIdleFixture('live');
    const queueFile = join(dirname(file), 'adopted-queue.json');
    const queue = new QueuedPromptService(queueFile);
    const scope = promptScope('native');
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const attachments = order === 'post-rename failure' ? [{ name: 'context.txt', data: 'Y29udGV4dA==' }] : [];
    const queued = (await queue.enqueue(scope, 'Next prompt', attachments))!;
    await expect(agents.deliver('native', queued.text, { queued: true, activityId: queued.id })).resolves.toBe('started');
    const correlation = deliver.mock.calls[0]?.[1];
    // the queue can durably consume an acknowledged start before its exact echo arrives
    if (order === 'consume first') {
      expect(await queue.remove(scope, queued.id)).toMatchObject({ id: queued.id });
      await agents.turns.acknowledgeConsumed!('native', queued.id);
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ retainedIdleAttempt: { activityId: queued.id, consumed: true } });
    }
    const terminal = { type: 'settled', message: 'Next answer' } as const;
    echoRetainedStart(notify, correlation!.clientUserMessageId, queued.text);
    notify({ type: 'turn', nativeTurnId: 'B', turn: terminal });
    await agents.saved();
    expect(await agents.turns.observe((await agents.agent('native'))!, {})).toEqual(terminal);
    // recording the exact outcome never erases the unconsumed queue claim
    if (order !== 'consume first') expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({
      turnState: 'idle', turnUncertain: false, retainedIdleAttempt: { activityId: queued.id, adoptedTurnId: 'B' }
    });
    // simulate a failed atomic write to the real queue store
    if (order === 'failed dequeue') {
      const write = vi.spyOn(privateFiles, 'writePrivate').mockRejectedValueOnce(new Error('fixture queue write failed'));
      try { await expect(queue.remove(scope, queued.id)).rejects.toThrow('fixture queue write failed'); }
      finally { write.mockRestore(); }
    }
    // replace the queue for real, then model the error opening its parent for the final sync
    if (order === 'post-rename failure') {
      const persist = privateFiles.writePrivate;
      const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
        // write the pending receipt through the real durable helper
        if (path !== queueFile) return await persist(path, value);
        const temporary = `${path}.test-next`;
        await writeFile(temporary, value, { mode: 0o600 });
        await rename(temporary, path);
        throw new Error('fixture parent open failed after rename');
      });
      try { await expect(queue.remove(scope, queued.id, true)).rejects.toThrow('fixture parent open failed after rename'); }
      finally { write.mockRestore(); }
      expect(JSON.parse(await readFile(queueFile, 'utf8'))[scope]).toBeUndefined();
    }
    // a reopened holder must refuse to resend even after the adopted turn settled
    if (order === 'restart before dequeue' || order === 'failed dequeue' || order === 'post-rename failure') {
      const reopened = new StructuredAgents(processes, { file });
      await reopened.reattach();
      const pinned = await new QueuedPromptService(queueFile).next(scope);
      expect(pinned?.id).toBe(queued.id);
      expect(pinned?.text).toBe(queued.text);
      expect(pinned?.attachments ?? []).toEqual(attachments);
      await expect(reopened.turns.guardedAttempt!('native', queued.id)).resolves.toBe(true);
      await expect(reopened.turns.guardedAttempt!('native', 'another-row')).resolves.toBe(false);
      await expect(reopened.turns.guardedAttempt!('native')).resolves.toBe(true);
      await expect(reopened.deliver('native', pinned!.text, { queued: true, activityId: pinned!.id })).resolves.toBe('busy');
      await expect(reopened.close('native')).resolves.toBe(false);
      expect(deliver).toHaveBeenCalledOnce();
      return;
    }
    // only the successful dequeue acknowledges an already adopted result
    if (order === 'adopt first') {
      await expect(agents.turns.guardedAttempt!('native', queued.id)).resolves.toBe(true);
      expect(await queue.remove(scope, queued.id)).toMatchObject({ id: queued.id });
      await agents.turns.acknowledgeConsumed!('native', queued.id);
    }
    expect(JSON.parse(await readFile(file, 'utf8'))[0].retainedIdleAttempt).toBeUndefined();
    await expect(agents.turns.guardedAttempt!('native', queued.id)).resolves.toBe(true);
    await expect(agents.turns.acknowledgeOwnedTerminal!('native', queued.id)).resolves.toBe(true);
    await expect(agents.turns.guardedAttempt!('native', queued.id)).resolves.toBe(false);
  });

  // consumed queue ownership remains retryable when marker deletion fails
  it('retires a consumed and adopted marker after reopening a failed owner write', async () => {
    const { agents, deliver, file, notify, processes } = await retainedIdleFixture('live');
    const queue = new QueuedPromptService(join(dirname(file), 'retirement-queue.json'));
    const scope = promptScope('native');
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const queued = (await queue.enqueue(scope, 'Next prompt'))!;
    await expect(agents.deliver('native', queued.text, { activityId: queued.id })).resolves.toBe('started');
    const correlation = deliver.mock.calls[0]?.[1];
    echoRetainedStart(notify, correlation!.clientUserMessageId, queued.text);
    notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'settled', message: 'Exact answer' } });
    await agents.saved();
    await expect(queue.remove(scope, queued.id)).resolves.toMatchObject({ id: queued.id });
    const writes = vi.spyOn(privateFiles, 'writePrivate').mockRejectedValueOnce(new Error('retirement failed before rename'));
    try { await expect(agents.turns.acknowledgeConsumed!('native', queued.id)).resolves.toBe(false); }
    finally { writes.mockRestore(); }
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ retainedIdleAttempt: { activityId: queued.id, adoptedTurnId: 'B', consumed: true } });
    const reopened = new StructuredAgents(processes, { file });
    await reopened.reattach();
    await expect(reopened.turns.guardedAttempt!('native', queued.id)).resolves.toBe(true);
    await expect(reopened.turns.acknowledgeConsumed!('native', queued.id)).resolves.toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))[0].retainedIdleAttempt).toBeUndefined();
    await expect(reopened.turns.acknowledgeOwnedTerminal!('native', queued.id)).resolves.toBe(true);
    await expect(reopened.turns.guardedAttempt!('native', queued.id)).resolves.toBe(false);
    await expect(queue.next(scope)).resolves.toBeUndefined();
    expect(deliver).toHaveBeenCalledOnce();
  });

  // a reopened holder can settle the original durable history without another send
  it.each(['persisted receipt', 'exact native reread', 'mismatched holder proof', 'active goal', 'newer frontier'] as const)('checks unfinished managed history through %s', async path => {
    const { agents, confirmIdle, deliver, file, notify, notifyAttached, processes, recoverOwnedTerminal } = await retainedIdleFixture('live');
    const scope = promptScope('native');
    const queueFile = join(dirname(file), 'owned-outcome-queue.json');
    const historyFile = join(dirname(file), 'owned-outcome-history.json');
    const queue = new QueuedPromptService(queueFile);
    const history = new PromptHistoryService(historyFile);
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const queued = (await queue.enqueue(scope, 'Repeated text'))!;
    const pending = (await history.record(scope, queued.text, {}, undefined, queued.id, true))!;
    await expect(agents.deliver('native', queued.text, { activityId: queued.id })).resolves.toBe('started');
    const correlation = deliver.mock.calls[0]?.[1];
    echoRetainedStart(notify, correlation!.clientUserMessageId, queued.text);
    // crash can happen before or after the exact live terminal reaches the native owner store
    if (path === 'persisted receipt') notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'settled', message: 'Exact saved result' } });
    await expect(queue.remove(scope, queued.id)).resolves.toMatchObject({ id: queued.id });
    await expect(agents.turns.acknowledgeConsumed!('native', queued.id)).resolves.toBe(true);
    await agents.saved();
    // transport loss keeps durable uncertainty until a fresh idle proof
    if (path === 'exact native reread') {
      notify({ type: 'exited' });
      await vi.waitFor(async () => expect((await agents.agent('native'))?.structured?.nativeHolderReconnect).toBe(true));
      await agents.saved();
    }
    // persisted prompt metadata cannot lend ownership to a mismatched holder incarnation
    if (path === 'mismatched holder proof') {
      const stored = JSON.parse(await readFile(file, 'utf8'))[0];
      await writeFile(file, JSON.stringify([{ ...stored, ownedNativeTurn: { ...stored.ownedNativeTurn, ownerProof: '0'.repeat(64) } }]), { mode: 0o600 });
    }
    // leave the owned history available while protecting a distinct newer frontier
    if (path === 'newer frontier') {
      const stored = JSON.parse(await readFile(file, 'utf8'))[0];
      await writeFile(file, JSON.stringify([{ ...stored, turnNativeId: 'newer-native-item', turnRevision: 5, turnNativeRevision: 5, turnUncertain: true }]), { mode: 0o600 });
    }
    const reopened = new StructuredAgents(processes, { file });
    await reopened.reattach();
    // reconnect still uses the original holder while preserving the uncertain frontier
    if (path === 'exact native reread') {
      const key = (await reopened.agent('native'))?.recoveryProcessKey;
      await expect(reopened.reconnectHolder('native', key!)).resolves.toBe(true);
    }
    const reopenedHistory = new PromptHistoryService(historyFile);
    const reopenedQueue = new QueuedPromptService(queueFile);
    const prompts = new PromptService({} as never, {} as never, reopenedHistory, reopenedQueue, undefined, undefined,
      undefined, undefined, undefined, undefined, reopened.turns);
    await expect(reopenedHistory.findOwnedEntry(scope, queued.id)).resolves.toEqual(pending);
    await expect(reopened.turns.pendingOwnedTerminal!('native')).resolves.toBe(path === 'mismatched holder proof' ? undefined : queued.id);
    await expect(reopened.turns.ownedTerminal!('native', 'same-text-other-request')).resolves.toBeUndefined();
    expect(recoverOwnedTerminal).not.toHaveBeenCalled();
    // require exact raw outcome evidence rather than the repeated prompt's displayed history
    if (path === 'exact native reread') {
      await expect(reopened.turns.ownedTerminal!('native', queued.id)).resolves.toBeUndefined();
      expect(recoverOwnedTerminal).toHaveBeenCalledExactlyOnceWith('thread', 'B', 'prompt-b');
      await expect(reopened.turns.acknowledgeOwnedTerminal!('native', queued.id)).resolves.toBe(false);
    }
    if (path === 'exact native reread' || path === 'active goal' || path === 'newer frontier') recoverOwnedTerminal.mockResolvedValueOnce({ outcome: 'completed', answer: 'Exact saved result' });
    const goal = { threadId: 'thread', status: 'active', objective: 'Continue native work', createdAt: 1, updatedAt: 2, tokensUsed: 0, timeUsedSeconds: 0 } as const;
    // a still-running Goal blocks readiness without blocking an exact historical outcome
    if (path === 'active goal') notifyAttached({ type: 'goal', goal });
    await prompts.observe((await reopened.agent('native'))!);
    // a foreign persisted binding remains fenced even when the history row still exists
    if (path === 'mismatched holder proof') {
      await expect(reopened.turns.guardedAttempt!('native', queued.id)).resolves.toBe(true);
      await expect(reopenedHistory.findOwnedEntry(scope, queued.id)).resolves.toEqual(pending);
      expect(recoverOwnedTerminal).not.toHaveBeenCalled();
      expect(deliver).toHaveBeenCalledOnce();
      return;
    }
    expect(recoverOwnedTerminal).toHaveBeenCalledTimes(path === 'exact native reread' ? 2 : path === 'persisted receipt' ? 0 : 1);
    expect(reopened.hasMessageResponse('native', 'thread')).toBe(false);
    expect(await reopened.turns.observe((await reopened.agent('native'))!, {})).toBeUndefined();
    await expect(reopenedHistory.findOwnedEntry(scope, queued.id)).resolves.toMatchObject({ nativeOutcome: 'completed', answer: 'Exact saved result' });
    // no fresh idle proof may be used against an active Goal or a different stored frontier
    if (path === 'active goal' || path === 'newer frontier') {
      await expect(reopened.turns.pendingOwnedTerminal!('native')).resolves.toBe(queued.id);
      expect(confirmIdle).toHaveBeenCalledTimes(1);
      await expect(reopened.deliver('native', 'Blocked future prompt')).resolves.toBe('busy');
      // an unrelated frontier stays fenced even though its predecessor's outcome is available
      if (path === 'newer frontier') { expect(deliver).toHaveBeenCalledOnce(); return; }
      notifyAttached({ type: 'goal', goal: { ...goal, status: 'complete', updatedAt: 3 } });
      await prompts.observe((await reopened.agent('native'))!);
    }
    expect(confirmIdle).toHaveBeenCalledTimes(2);
    await expect(reopened.turns.pendingOwnedTerminal!('native')).resolves.toBeUndefined();
    await expect(reopened.turns.ownedTerminal!('native', queued.id)).resolves.toBeUndefined();
    await prompts.observe((await reopened.agent('native'))!);
    expect(await reopenedHistory.list(scope)).toHaveLength(1);
    expect(deliver).toHaveBeenCalledOnce();
    // the nonempty real history does not prevent acknowledged ownership from progressing
    await expect(prompts.submit('native', 'Future queued prompt')).resolves.toBe(true);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  // a live native echo stays independently verified until its own terminal
  it.each(['exact repeat', 'display refresh', 'foreign replacement', 'competing turn'] as const)('checks a late native terminal after dequeue and %s', async replay => {
    const { agents, deliver, file, notify } = await retainedIdleFixture('live');
    const queue = new QueuedPromptService(join(dirname(file), 'late-echo-queue.json'));
    const scope = promptScope('native');
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const queued = (await queue.enqueue(scope, 'Next prompt'))!;
    await expect(agents.deliver('native', queued.text, { queued: true, activityId: queued.id })).resolves.toBe('started');
    const correlation = deliver.mock.calls[0]?.[1];
    const echo = { type: 'transcript', nativeTurnId: 'B', item: { id: 'prompt-b', kind: 'message', role: 'user', text: queued.text } } as const;
    notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'started' } });
    notify({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: 'thread', turnId: 'B', clientUserMessageId: correlation!.clientUserMessageId, at: 1 } });
    notify(echo);
    await expect(queue.remove(scope, queued.id)).resolves.toMatchObject({ id: queued.id });
    await agents.turns.acknowledgeConsumed!('native', queued.id);
    const before = JSON.parse(await readFile(file, 'utf8'))[0];
    expect(before.retainedIdleAttempt).toBeUndefined();
    notify({ type: 'native-thread-status', conversationId: 'thread', working: false });
    // occupancy does not release the exact managed turn before its terminal
    await expect(agents.turns.guardedAttempt!('native', queued.id)).resolves.toBe(true);
    await expect(agents.newConversation('native')).resolves.toBe('busy');
    await expect(agents.restartAtGeneration('native', 2, 'while-waiting-terminal')).resolves.toBe('invalid_state');
    await expect(agents.deliver('native', 'Another prompt')).resolves.toBe('busy');
    // a bounded display replacement cannot mint or erase live ownership
    if (replay === 'display refresh') notify({ type: 'history', conversationId: 'thread', nativeDisplayOnly: true, items: [] });
    // a foreign replacement cannot regain ownership through a later original replay
    if (replay === 'foreign replacement') notify({ ...echo, nativeTurnId: 'foreign' });
    // displace the original binding even if the competing turn has already ended
    if (replay === 'competing turn') {
      notify({ type: 'turn', nativeTurnId: 'C', turn: { type: 'started' } });
      notify({ type: 'turn', nativeTurnId: 'C', turn: { type: 'settled', message: 'Unrelated answer' } });
    }
    notify(echo);
    const terminal = { type: 'settled', message: 'Next answer' } as const;
    notify({ type: 'turn', nativeTurnId: 'B', turn: terminal });
    await agents.saved();
    // changed or displaced echoes cannot settle the original prompt
    if (replay === 'foreign replacement' || replay === 'competing turn') {
      expect(await agents.turns.observe((await agents.agent('native'))!, {})).toBeUndefined();
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual(before);
      return;
    }
    expect(await agents.turns.observe((await agents.agent('native'))!, {})).toEqual(terminal);
    await expect(agents.turns.ownedTerminal!('native', queued.id)).resolves.toEqual(terminal);
    await expect(agents.turns.ownedTerminal!('native', 'other-row')).resolves.toBeUndefined();
    notify({ type: 'turn', nativeTurnId: 'B', turn: terminal });
    await agents.saved();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual({
      ...before, turnState: 'idle', turnEventRevision: before.turnEventRevision + 1, ownedNativeTurn: { ...before.ownedNativeTurn, terminal }
    });
    await expect(agents.turns.acknowledgeOwnedTerminal!('native', queued.id)).resolves.toBe(true);
    await expect(agents.deliver('native', 'Another prompt')).resolves.toBe('started');
    expect(deliver).toHaveBeenCalledTimes(2);
    await agents.saved();
  });

  // correlate the real successor even when its terminal precedes the response
  it.each(['confirmation first', 'terminal first', 'unrelated start', 'unidentified predecessor', 'idle before terminal', 'idle before foreign terminal', 'idle with repeated echo', 'idle with foreign replacement', 'idle with competing start', 'refusal after exact adoption'] as const)('settles a new managed prompt from its own echo with %s', async order => {
    const { agents, deliver, file, notify, record } = await retainedIdleFixture('failed', false, undefined, order !== 'unidentified predecessor');
    await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(true);
    const terminal = { type: 'settled', message: 'Next answer' } as const;
    // model the native notifications and the independently correlated start receipt
    deliver.mockImplementationOnce(async (_prompt, correlation) => {
      expect(correlation?.retainedIdle?.current()).toBe(true);
      correlation?.retainedIdle?.attempted();
      const receipt = { type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: 'thread', turnId: 'B', clientUserMessageId: order === 'unrelated start' ? 'different-request' : correlation!.clientUserMessageId, at: 1 } } as const;
      notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'started' } });
      // a response can arrive before or after the echo
      if (order === 'confirmation first') notify(receipt);
      const echo = { type: 'transcript', nativeTurnId: 'B', item: { id: 'prompt-b', kind: 'message', role: 'user', text: 'Next prompt' } } as const;
      notify(echo);
      // an idle status can remove display occupancy before the exact terminal
      if (order.startsWith('idle ')) notify({ type: 'native-thread-status', conversationId: 'thread', working: false });
      // a same-wire repeat preserves the binding while an incompatible replacement revokes it
      if (order === 'idle with repeated echo' || order === 'idle with competing start') notify(echo);
      if (order === 'idle with foreign replacement') notify({ ...echo, nativeTurnId: 'foreign' });
      if (order === 'idle with competing start') notify({ type: 'turn', nativeTurnId: 'C', turn: { type: 'started' } });
      notify({ type: 'turn', nativeTurnId: order === 'idle before foreign terminal' ? 'foreign' : 'B', turn: terminal });
      // terminal-first ordering still needs the exact managed correlation
      if (order !== 'confirmation first') notify(receipt);
      return order === 'refusal after exact adoption' ? 'refused' : 'started';
    });
    await expect(agents.deliver('native', 'Next prompt', { queued: true })).resolves.toBe('started');
    await agents.saved();
    // a notification without the exact managed request cannot settle its echo
    if (order === 'unrelated start' || order === 'idle before foreign terminal' || order === 'idle with foreign replacement' || order === 'idle with competing start') {
      expect(await agents.turns.observe((await agents.agent('native'))!, {})).toBeUndefined();
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual({
        ...record, retainedIdleAttempt: { clientUserMessageId: deliver.mock.calls[0]?.[1]?.clientUserMessageId, conversationId: 'thread', processGeneration: 2 }
      });
      return;
    }
    expect(await agents.turns.observe((await agents.agent('native'))!, {})).toEqual(terminal);
    expect(await agents.transcriptItem('native', 'prompt-b')).toMatchObject({ queued: true });
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual({
      ...record, turnState: 'idle', turnUncertain: false, turnRevision: 4, turnEventRevision: 6, turnNativeId: 'prompt-b', turnNativeRevision: 4, turnConversationId: 'thread'
    });
  });

  // failed or inapplicable proofs leave the original turn frontier guarded
  it.each(['owned prompt', 'unreadable store', 'calendar activity', 'answer warning', 'open question', 'no native idle', 'claimed command', 'effect receipt'] as const)('keeps the retained turn guarded with %s', async reason => {
    const command = reason === 'claimed command' || reason === 'effect receipt'
      ? { commandId: 'restart-1', expectedGeneration: 2, ...(reason === 'effect receipt' ? { effectGeneration: 3 } : {}) } : undefined;
    const { agents, confirmIdle, deliver, file, notify, record } = await retainedIdleFixture('failed', reason === 'calendar activity', command);
    // retain recovery warnings and unanswered input
    if (reason === 'answer warning') notify({ type: 'status', key: 'native-answer-recovery', text: 'Answer outcome unknown' });
    if (reason === 'open question') notify({ type: 'question', question: { id: 'q1', text: 'Which input?', field: { kind: 'text', multiline: false } } });
    // simulate an exact read without positive idle
    if (reason === 'no native idle') confirmIdle.mockResolvedValueOnce(undefined);
    // both a positive ownership result and an unreadable store refuse empty proof
    const proveEmpty = vi.fn(async () => {
      if (reason === 'unreadable store') throw new Error('fixture store error');
      return reason === 'owned prompt' ? undefined : () => true;
    });
    await expect(agents.turns.reconcileUnownedIdle!('native', proveEmpty)).resolves.toBe(false);
    expect(confirmIdle).toHaveBeenCalledTimes(reason === 'no native idle' ? 1 : 0);
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual(record);
    await expect(agents.deliver('native', 'Next prompt')).resolves.toBe('busy');
    expect(deliver).not.toHaveBeenCalled();
  });

  // keep both durable and live guards through an uncertain or superseded read
  it.each(['new queue entry', 'new native turn', 'native proof changed', 'exact prior terminal'] as const)('preserves the current frontier when proving idle encounters %s', async reason => {
    const { agents, confirmIdle, deliver, file, notify, record } = await retainedIdleFixture();
    let empty = true;
    let idle = true;
    const reading = Promise.withResolvers<void>();
    const resumeRead = Promise.withResolvers<void>();
    // pause the native read while allowing real owners to change
    confirmIdle.mockImplementationOnce(async () => {
      reading.resolve();
      await resumeRead.promise;
      return () => idle;
    });
    const pending = agents.turns.reconcileUnownedIdle!('native', async () => () => empty);
    try {
      await reading.promise;
      expect((await agents.holderProofSnapshot()).holders[0]).toMatchObject({ turnState: 'working', turnUncertain: true, observed: { busy: false, resyncing: true } });
      await expect(agents.deliver('native', 'During recovery')).resolves.toBe('busy');
      await expect(agents.turns.reconcileUnownedIdle!('native', async () => () => true)).resolves.toBe(false);
      expect(confirmIdle).toHaveBeenCalledOnce();
      // ownership can change independently of the native thread
      if (reason === 'new queue entry') empty = false;
      if (reason === 'native proof changed') idle = false;
      // native events keep their original frontier rules throughout the proof
      if (reason === 'new native turn') notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'started' } });
      const terminal = { type: 'settled', message: 'Earlier answer' } as const;
      // let a terminal's true native receipt settle the prior turn instead
      if (reason === 'exact prior terminal') {
        notify({ type: 'turn', nativeTurnId: 'A', turn: { type: 'started' } });
        notify({ type: 'transcript', nativeTurnId: 'A', item: { id: 'old-prompt', kind: 'message', role: 'user', text: 'Earlier prompt' } });
        notify({ type: 'turn', nativeTurnId: 'A', turn: terminal });
      }
      resumeRead.resolve();
      await expect(pending).resolves.toBe(false);
      await agents.saved();
      // an exact receipt wins over the earlier empty scope
      if (reason === 'exact prior terminal') {
        expect(await agents.turns.observe((await agents.agent('native'))!, {})).toEqual(terminal);
        expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual({ ...record, turnState: 'idle', turnUncertain: false, turnEventRevision: record.turnEventRevision + 1 });
        return;
      }
      expect((await agents.holderProofSnapshot()).holders[0]).toMatchObject({ turnState: 'working', turnUncertain: true, observed: { busy: false, resyncing: true, working: reason === 'new native turn' } });
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toEqual(record);
      await expect(agents.deliver('native', 'After recovery')).resolves.toBe('busy');
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      resumeRead.resolve();
      await pending;
    }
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
    expect(await agents.turns.recoverAnswer('native', entries, true)).toEqual({ entryId: 'queued-a', text: 'Answer A', correlation: 'heuristic' });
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
