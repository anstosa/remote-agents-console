import { describe, expect, it, vi } from 'vitest';
import { codexConductorPermissionProfile, type CodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import type { LineChannel } from '../src/transports/structured.js';
import { openCodexCommandWatch, runCodexCommandWatch, type CodexCommandWatchBinding, type CodexCommandWatchLaunch, type CodexCommandWatchNative } from '../src/watches/codex-command.js';

const binding = {
  ownerAgentId: 'agent-1', ownerBirth: 'owner-native-generation', placeId: 'p:/fixture place', cwd: '/bridge/fixture place',
  policyGeneration: 'policy-generation-a', watchId: 'watch-1', watchBirth: 'watch-birth-a'
};
const policy: CodexConductorPolicy = {
  name: codexConductorPermissionProfile, rootToml: '', profileToml: '', networkProxy: false,
  readOnlyPaths: [], denyReadPaths: [], sourceMasks: [], allowedDomains: [], writeRoots: [], commandEnvironment: {}
};
const launch: CodexCommandWatchLaunch = { binding, policy, command: `printf '%s\\n' "$(printf 'fixture')"` };
const exited = { exitCode: 7, stdout: '', stderr: '' };

type Message = { id?: string; method: string; params: Record<string, unknown> };

// provide a dedicated fake native stdio with no holder replay or operator transport
function fixture(options: Readonly<{
  bind?: Partial<CodexCommandWatchBinding>; init?: unknown;
  admit?: CodexCommandWatchNative['admit']; exec?: (message: Message, wire: ReturnType<typeof wireFixture>) => void;
}> = {}) {
  const signal = new AbortController();
  const wire = wireFixture(message => {
    // deliver native responses after the request write returns
    if (message.method === 'initialize') wire.respond(message, options.init ?? { userAgent: 'fixture', codexHome: '/role/home', platformFamily: 'unix', platformOs: 'linux' });
    if (message.method === 'command/exec') options.exec?.(message, wire);
  });
  const native: CodexCommandWatchNative = {
    binding: { ...binding, ...options.bind }, codexHome: '/role/home', channel: wire.channel, revoked: signal.signal,
    // the test fixture admits only its exact server-owned identity
    admit: options.admit ?? ((candidate, start) => { expect(candidate).toEqual(binding); start(); })
  };
  const emit = vi.fn<(line: string) => void>();
  return { ...wire, signal, emit, start: () => runCodexCommandWatch(launch, native, emit) };
}

// collect private RPC messages and drive one-way native notifications
function wireFixture(sent: (message: Message) => void) {
  const messages: Message[] = [];
  let onLine: ((line: string) => void) | undefined;
  let onClose: (() => void) | undefined;
  // stop a closed origin from delivering any further pending output
  const feed = (message: unknown) => onLine?.(JSON.stringify(message));
  const channel: LineChannel = {
    // queue peer work just like a real stdio process
    send(line) { const value = JSON.parse(line) as Message; messages.push(value); queueMicrotask(() => sent(value)); },
    // retain the runner's exact read callback
    onLine(handler) { onLine = handler; },
    // retain the connection closure callback
    onClose(handler) { onClose = handler; },
    // discard further frames when the originating stream closes
    close: vi.fn(() => { onLine = undefined; onClose?.(); })
  };
  return {
    channel, messages, feed,
    // reply only to the observed client request id
    respond: (message: Message, result: unknown) => feed({ id: message.id, result }),
    // produce one native output delta without mixing stdout and stderr
    delta: (message: Message, bytes: Buffer | string, fields: Record<string, unknown> = {}) => feed({ method: 'command/exec/outputDelta', params: {
      processId: message.params.processId, stream: 'stdout', capReached: false, deltaBase64: Buffer.from(bytes).toString('base64'), ...fields
    } })
  };
}

describe('codex command Watch launcher seam', () => {
  const request = { ownerAgentId: binding.ownerAgentId, watchId: binding.watchId, command: launch.command,
    place: { id: binding.placeId, kind: 'directory' as const, projectId: 'p', label: 'fixture', home: '/console/path', hostPath: binding.cwd } };
  const proved = { ...binding, policy };
  const origin = { holderGeneration: 'fixture-holder-generation', stdoutOrigin: 'fixture-stdout-origin' };
  // allow an isolated reservation when testing only the typed launcher seam
  const reserve = async () => true;
  const current = () => true;

  // the staged birth cannot execute before its exact stdout origin is durably owned
  it('commits the staged origin before starting and never uses the one-phase fallback', async () => {
    const order: string[] = [];
    const stage = vi.fn(async (selected: CodexCommandWatchLaunch) => {
      order.push('stage');
      return { binding: selected.binding, origin };
    });
    const open = vi.fn();
    const start = vi.fn(async opened => {
      order.push('start');
      expect(opened.origin).toEqual(origin);
      return true;
    });
    const commit = vi.fn(async opened => {
      order.push('commit');
      expect(opened.origin).toEqual(origin);
      return true;
    });
    expect(await openCodexCommandWatch({ prepare: async () => proved, open, stage, start }, request, reserve, current, commit))
      .toMatchObject({ origin });
    expect(order).toEqual(['stage', 'commit', 'start']);
    expect(open).not.toHaveBeenCalled();
  });

  // uncertainty leaves the reserved origin rather than re-running a command or allocating a new birth
  it('does not start after failed origin commit and retains a lost start acknowledgement', async () => {
    const stage = vi.fn(async (selected: CodexCommandWatchLaunch) => ({ binding: selected.binding, origin }));
    const start = vi.fn(async () => { throw new Error('synthetic start acknowledgement lost'); });
    const open = vi.fn();
    const launcher = { prepare: async () => proved, open, stage, start };
    expect(await openCodexCommandWatch(launcher, request, reserve, current, async () => false)).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    const committed: unknown[] = [];
    await expect(openCodexCommandWatch(launcher, request, reserve, current, async value => {
      committed.push(value);
      return true;
    })).rejects.toThrow('synthetic start acknowledgement lost');
    expect(committed).toHaveLength(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
  });

  // an incomplete transport upgrade must stay closed before allocating native work
  it('refuses an incomplete staged lifecycle or a missing origin writer', async () => {
    const stage = vi.fn();
    const open = vi.fn();
    expect(await openCodexCommandWatch({ prepare: async () => proved, open, stage }, request, reserve, current)).toBeUndefined();
    expect(await openCodexCommandWatch({ prepare: async () => proved, open, stage, start: async () => true }, request, reserve, current)).toBeUndefined();
    expect(stage).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  // reserve a distinct private birth using the exact canonical host Place and selected owner
  it('passes the current owner, Place and compiled policy to the dedicated launcher', async () => {
    const prepare = vi.fn(async () => proved);
    const open = vi.fn(async (selected: CodexCommandWatchLaunch) => ({ binding: selected.binding, origin }));
    const persist = vi.fn(reserve);
    const opened = await openCodexCommandWatch({ prepare, open }, request, persist, current);
    expect(prepare).toHaveBeenCalledWith(request);
    const supplied = open.mock.calls[0]?.[0];
    expect(supplied).toEqual({ ...launch, binding: { ...binding, watchBirth: expect.stringMatching(/^[a-f0-9-]{36}$/u) } });
    expect(Object.isFrozen(supplied?.binding)).toBe(true);
    expect(persist).toHaveBeenCalledWith(supplied?.binding);
    expect(persist.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0]!);
    expect(opened).toEqual({ binding: supplied?.binding, origin });
  });

  // a failed local reservation cannot create or contact a native sidecar
  it('never opens after its pre-launch attempt cannot be stored', async () => {
    const open = vi.fn();
    expect(await openCodexCommandWatch({ prepare: async () => proved, open }, request, async () => false, current)).toBeUndefined();
    expect(await openCodexCommandWatch({ prepare: async () => proved, open }, request, reserve, () => false)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  // do not stage against another owner, Place or console-side worktree path
  it.each([{ ownerAgentId: 'agent-2' }, { ownerBirth: '' }, { placeId: 'p:other' }, { cwd: request.place.home }, { policyGeneration: '' }])('refuses mismatched preparation %j', async drift => {
    const open = vi.fn();
    expect(await openCodexCommandWatch({ prepare: async () => ({ ...proved, ...drift }), open }, request, reserve, current)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  // uncertain launch errors must not be converted to safe retry or a fallback request
  it('does not swallow an ambiguous launcher outcome', async () => {
    const open = vi.fn(async () => { throw new Error('watch birth unresolved'); });
    await expect(openCodexCommandWatch({ prepare: async () => proved, open }, request, reserve, current)).rejects.toThrow('watch birth unresolved');
    expect(open).toHaveBeenCalledTimes(1);
  });

  // a mismatched post-open receipt might still conceal a live native command
  it('holds a mismatched launcher receipt as uncertain', async () => {
    const open = vi.fn(async (selected: CodexCommandWatchLaunch) => ({ binding: { ...selected.binding, policyGeneration: 'wrong' }, origin }));
    await expect(openCodexCommandWatch({ prepare: async () => proved, open }, request, reserve, current)).rejects.toThrow('holder identity unavailable');
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('codex command Watch native worker', () => {
  // pass only a fixed request and preserve normal streamed stdout and terminal exit
  it('runs with the named profile and drains bounded data lines before exit', async () => {
    const sample = fixture({ exec(message, wire) {
      const first = Buffer.from('α\r\n\nβ');
      wire.delta(message, first.subarray(0, 1));
      wire.delta(message, first.subarray(1));
      wire.delta(message, 'private stderr', { stream: 'stderr' });
      wire.delta(message, ' rest\nlast');
      wire.respond(message, exited);
    } });
    expect(await sample.start()).toEqual({ kind: 'exited', status: 7 });
    expect(sample.emit.mock.calls.flat()).toEqual(['α', '', 'β rest', 'last']);
    expect(sample.messages.map(message => message.method)).toEqual(['initialize', 'initialized', 'command/exec']);
    expect(sample.messages[2]?.params).toEqual({ command: ['/bin/bash', '--noprofile', '--norc', '-c', launch.command], cwd: binding.cwd,
      permissionProfile: policy.name, processId: `rac-watch-${binding.watchBirth}`, disableOutputCap: true, disableTimeout: true, streamStdoutStderr: true });
    expect(sample.channel.close).toHaveBeenCalledTimes(1);
  });

  // a named policy cannot stand in for the exact live birth or generation
  it.each([{ ownerBirth: 'owner-replaced' }, { watchBirth: 'watch-replaced' }, { policyGeneration: 'policy-replaced' }, { cwd: '/other' }])('does not contact native with a stale binding %j', async bind => {
    const sample = fixture({ bind });
    expect(await sample.start()).toEqual({ kind: 'unavailable' });
    expect(sample.messages).toEqual([]);
    expect(sample.channel.close).toHaveBeenCalledTimes(1);
  });

  // a standalone app-server cannot adopt an ordinary Codex home
  it('sends no shell source if initialize reports a different private configuration mount', async () => {
    const sample = fixture({ init: { userAgent: 'fixture', codexHome: '/other', platformFamily: 'unix', platformOs: 'linux' } });
    expect(await sample.start()).toEqual({ kind: 'unavailable' });
    expect(sample.messages.map(message => message.method)).toEqual(['initialize']);
  });

  // a deferred callback cannot escape the atomic admission boundary
  it('cannot dispatch after admission returns', async () => {
    let late: (() => void) | undefined;
    const sample = fixture({ admit(_binding, dispatch) { late = dispatch; } });
    expect(await sample.start()).toEqual({ kind: 'unavailable' });
    late?.();
    expect(sample.messages.map(message => message.method)).toEqual(['initialize', 'initialized']);
  });

  // retire the pending native connection without dispatch if revocation crosses initialize
  it('cannot dispatch with a revoked owner', async () => {
    const sample = fixture();
    const pending = sample.start();
    sample.signal.abort();
    expect(await pending).toEqual({ kind: 'revoked' });
    expect(sample.messages.map(message => message.method)).toEqual(['initialize']);
  });

  // repeat admissions cannot launch the same sidecar command twice
  it('writes one request and closes only its own origin on revocation', async () => {
    const sample = fixture({ admit(_binding, dispatch) { dispatch(); dispatch(); } });
    const pending = sample.start();
    await vi.waitFor(() => expect(sample.messages[2]?.method).toBe('command/exec'));
    sample.signal.abort();
    expect(await pending).toEqual({ kind: 'revoked' });
    expect(sample.messages.filter(message => message.method === 'command/exec')).toHaveLength(1);
    expect(sample.channel.close).toHaveBeenCalledTimes(1);
  });

  // malformed or foreign output cannot acquire an origin cursor
  it.each([{ processId: 'another-watch' }, { capReached: true }, { deltaBase64: 'not-base64' }, { stream: 'other' }])('closes a corrupted stdio origin without relaying bytes %j', async fields => {
    const sample = fixture({ exec(message, wire) { wire.delta(message, 'not a Watch line\n', fields); wire.respond(message, exited); } });
    expect(await sample.start()).toEqual({ kind: 'unavailable' });
    expect(sample.emit).not.toHaveBeenCalled();
  });

  // oversized logical lines consume one replay position without retaining the bytes
  it('bounds stdout memory across long lines but retains subsequent output', async () => {
    const sample = fixture({ exec(message, wire) {
      wire.delta(message, 'a'.repeat(16 * 1024));
      wire.delta(message, 'b'.repeat(16 * 1024));
      wire.delta(message, '\nnext\n');
      wire.respond(message, exited);
    } });
    expect(await sample.start()).toEqual({ kind: 'exited', status: 7 });
    expect(sample.emit.mock.calls.flat()).toEqual(['[watch stdout line exceeded 16 KiB]', 'next']);
  });

  // streamed results cannot append response-injected output or hide execution refusal
  it.each([{ exitCode: 0, stdout: 'untrusted\n', stderr: '' }, { exitCode: 2 ** 32, stdout: '', stderr: '' }])('refuses a noncanonical terminal result %j', async result => {
    const sample = fixture({ exec(message, wire) { wire.delta(message, 'partial'); wire.respond(message, result); } });
    expect(await sample.start()).toEqual({ kind: 'unavailable' });
    expect(sample.emit).not.toHaveBeenCalled();
  });

  // no arbitrary callback, tool, or approval escapes into a controller channel
  it('never answers an unexpected native server request', async () => {
    const sample = fixture({ exec(_message, wire) { wire.feed({ id: 'server-request', method: 'item/tool/call', params: {} }); } });
    expect(await sample.start()).toEqual({ kind: 'unavailable' });
    expect(sample.messages).toHaveLength(3);
  });
});
