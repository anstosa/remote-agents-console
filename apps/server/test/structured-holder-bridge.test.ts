import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StructuredAgents, holderProcesses, type HolderRef, type HolderWindows, type StructuredProcesses } from '../src/transports/structured-agents.js';
import { NativeQuestionAdmissionError } from '../src/agent-compatibility/service.js';
import { launchTmuxAgent } from '../src/transports/tmux.js';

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
    expect(await holderProcesses(windows, { codex: configured, omx: configured }).start({ id: 'unproved', kind, place, sandboxed: false, nonce: 'nonce' }, () => {})).toBeUndefined();
    expect(openHolderWindow).not.toHaveBeenCalled();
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
