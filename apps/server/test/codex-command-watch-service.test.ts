import { isDeepStrictEqual } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexConductorPermissionProfile, type CodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { ConsoleEvents } from '../src/events.js';
import { MaintenanceGate } from '../src/maintenance/gate.js';
import { commandWindows } from '../src/watches/commands.js';
import { codexCommandWatchRuntime, type CodexCommandWatchAttempt, type CodexCommandWatchOpened,
  type CodexCommandWatchProvider, type CodexCommandWatchRetirement, type CodexCommandWatchStatus } from '../src/watches/codex-command.js';
import { Watches, type CommandWindows } from '../src/watches/service.js';

const directories: string[] = [];
const readers: Watches[] = [];
const ownerAgentId = 'agent-native-conductor';
const place = { id: 'project:/workspace fixture', kind: 'directory' as const, projectId: 'project', label: 'Native fixture',
  home: '/console/workspace fixture', hostPath: '/host/workspace fixture' };
const policy: CodexConductorPolicy = { name: codexConductorPermissionProfile, rootToml: '', profileToml: '', networkProxy: false,
  readOnlyPaths: [], denyReadPaths: [], sourceMasks: [], allowedDomains: [], writeRoots: [], commandEnvironment: {} };
type Row = { id: string; owner: { kind: 'agent'; agentId: string }; ended?: true; read: number; holder?: unknown;
  protectedCommand: { runtime: typeof codexCommandWatchRuntime; attempt?: CodexCommandWatchAttempt; retirements: CodexCommandWatchRetirement[] } };

// clean up only isolated watch fixtures
afterEach(async () => {
  await Promise.all(readers.splice(0).map(reader => reader.close()));
  await Promise.all(directories.splice(0).map(async directory => await rm(directory, { recursive: true, force: true })));
});

// a synthetic host fixture tracks physical births while the real watch store and routing enforce their boundary
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'rac-codex-watch-service-'));
  directories.push(directory);
  const file = join(directory, 'watches.json');
  const flags = { owned: true, drift: false, failOpen: false, ownerBirth: 'owner-one', policyGeneration: 'policy-one' };
  const opened: CodexCommandWatchOpened[] = [];
  const statusByBirth = new Map<string, CodexCommandWatchStatus>();
  const read = new Map<string, { line: (line: string) => void; end: () => void }>();
  // store inspection is test only and never supplies runtime authority
  const stored = async (): Promise<Row[]> => JSON.parse(await readFile(file, 'utf8')) as Row[];
  const provider = {
    // resolve the exact selected owner and bridged place, not a same-place peer
    prepare: vi.fn<CodexCommandWatchProvider['prepare']>(async request => {
      expect(request.ownerAgentId).toBe(ownerAgentId);
      expect(request.place).toEqual(place);
      return { ownerAgentId: flags.drift ? 'same-place-foreign-agent' : ownerAgentId,
        ownerBirth: flags.ownerBirth, placeId: place.id, cwd: place.hostPath, policyGeneration: flags.policyGeneration, policy };
    }),
    // require the on-disk attempt before simulating any isolated native launch
    open: vi.fn<CodexCommandWatchProvider['open']>(async launch => {
      const watch = (await stored()).find(row => row.id === launch.binding.watchId);
      expect(watch?.protectedCommand.attempt).toEqual({ binding: launch.binding });
      const source = { binding: launch.binding, origin: { holderGeneration: `fixture-holder-${opened.length}`, stdoutOrigin: `fixture-stdout-${opened.length}` } };
      opened.push(source);
      statusByBirth.set(launch.binding.watchBirth, { kind: 'active', opened: source });
      // model a lost launch acknowledgement after the reserved native attempt might be live
      if (flags.failOpen) throw new Error('synthetic uncertain launch');
      return source;
    }),
    // return only a fixture-proven status for the retained physical attempt
    status: vi.fn<CodexCommandWatchProvider['status']>(async attempt => statusByBirth.get(attempt.binding.watchBirth) ?? { kind: 'unknown' }),
    // provide a read-only stream with no controller channel or write operation
    connect: vi.fn<CodexCommandWatchProvider['connect']>(async (source, from) => {
      const exact = statusByBirth.get(source.binding.watchBirth);
      if (exact?.kind !== 'active' || !isDeepStrictEqual(exact.opened, source)) return undefined;
      const stream = { line: (_line: string) => {}, end: () => {} };
      read.set(source.binding.watchBirth, stream);
      return { from, origin: source.origin, channel: {
        // store only stdout and EOF listeners
        onLine(listener) { stream.line = listener; },
        onClose(listener) { stream.end = listener; },
        close() { stream.end(); }
      } };
    }),
    // unknown is deliberately not a vaguely successful retirement boolean
    retire: vi.fn<CodexCommandWatchProvider['retire']>(async attempt => {
      const status = statusByBirth.get(attempt.binding.watchBirth);
      return status?.kind === 'retired' ? status : undefined;
    }),
  } satisfies CodexCommandWatchProvider;
  const legacy = { openHolderWindow: vi.fn(), closeHolder: vi.fn(), holderStatus: vi.fn() };
  const files = vi.fn(async () => undefined);
  const submit = vi.fn(async (_owner: string, _line: string) => 'fixture-prompt');
  // construct against the real command router and durable watch store
  const create = (supported = true, commands?: CommandWindows, maintenance?: MaintenanceGate) => {
    const watches = new Watches({ file, events: new ConsoleEvents(),
      github: { pullRequest: async () => { throw new Error('unused'); }, reviewRequests: async () => [] },
      commands: commands ?? commandWindows(legacy as never, {}, files, supported ? provider : undefined),
      submit, sent: async () => [],
      sandboxOf: async agentId => flags.owned && agentId === ownerAgentId ? { place, kind: 'codex', commandWatchRuntime: codexCommandWatchRuntime } : undefined,
      logPath: async () => undefined, batchMs: 0, maintenance });
    readers.push(watches);
    return watches;
  };
  // rotate only after the synthetic host can prove its exact prior retirement
  const retired = (source: CodexCommandWatchOpened, drift: Partial<CodexCommandWatchRetirement> = {}): CodexCommandWatchRetirement => {
    const proof = { kind: 'retired' as const, ...source, receiptId: `fixture-retired-${source.binding.watchBirth}`, ...drift };
    statusByBirth.set(source.binding.watchBirth, proof);
    return proof;
  };
  return { create, flags, file, opened, statusByBirth, retired, provider, legacy, files, read, stored, submit };
}

describe('Codex Conductor command Watch routing and durable source', () => {
  // active arming alone may resume the stored origin and must recheck removal and maintenance after queue wait
  it.each(['current', 'removed', 'maintenance'] as const)('only resumes an explicitly armed, still-current watch (%s)', async change => {
    const f = await fixture();
    const first = f.create();
    const active = await first.watchCommand(ownerAgentId, 'printf fixture', 'protected watch');
    expect(active).toHaveProperty('watch_id');
    await first.close();
    const opened = f.opened[0]!;
    const gate = await MaintenanceGate.load(`${f.file}.maintenance`);
    const replacement = f.create(true, undefined, gate);
    const started = vi.fn();
    let continueArming!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const queued = new Promise<void>(resolve => { continueArming = resolve; });
    f.provider.status.mockImplementation(async (attempt, resume) => {
      if (resume === undefined) return { kind: 'unknown' };
      // only the exact committed origin receives the arming callback
      expect(attempt).toEqual(opened);
      entered();
      await queued;
      if (resume() !== true) return { kind: 'unknown' };
      started();
      return { kind: 'active', opened };
    });
    const checking = replacement.check();
    await waiting;
    if (change === 'removed') expect(await replacement.remove(ownerAgentId, opened.binding.watchId)).toBe(true);
    if (change === 'maintenance') expect((await gate.beginDrain('fixture-maintenance-controller')).ok).toBe(true);
    continueArming();
    await checking;
    expect(started).toHaveBeenCalledTimes(change === 'current' ? 1 : 0);
    expect(f.provider.open).toHaveBeenCalledOnce();
    if (change === 'removed') {
      f.provider.status.mockClear();
      // retirement observation for an ended record never receives an arming callback
      await replacement.check();
      expect(f.provider.status).toHaveBeenCalledWith(opened);
      expect(f.provider.status.mock.calls.every(call => call.length === 1)).toBe(true);
    }
  });

  // selecting the protected role does not authorize any fallback transport
  it('refuses the protected role without a provider and refuses a same-place foreign owner', async () => {
    const f = await fixture();
    const noProvider = f.create(false);
    expect(await noProvider.watchCommand(ownerAgentId, 'printf fixture', 'protected watch')).toMatchObject({ refused: expect.stringContaining('unavailable') });
    expect(f.provider.prepare).not.toHaveBeenCalled();
    f.flags.drift = true;
    const wrongOwner = f.create();
    expect(await wrongOwner.watchCommand(ownerAgentId, 'printf fixture', 'protected watch')).toMatchObject({ refused: expect.any(String) });
    expect(f.provider.prepare).toHaveBeenCalledTimes(1);
    expect(f.provider.open).not.toHaveBeenCalled();
    expect(f.legacy.openHolderWindow).not.toHaveBeenCalled();
    expect(f.files).not.toHaveBeenCalled();
  });

  // publish an exact diagnostic with no inherited controller transport and reconnect only the same stdout origin
  it('reserves the real Watch owner and resumes the same origin at its durable cursor', async () => {
    const f = await fixture();
    const first = f.create();
    const result = await first.watchCommand(ownerAgentId, 'printf fixture', 'protected watch');
    expect(result).toHaveProperty('watch_id');
    const [source] = f.opened;
    const [row] = await f.stored();
    expect(row?.protectedCommand).toEqual({ runtime: codexCommandWatchRuntime, attempt: source, retirements: [] });
    expect(row).not.toHaveProperty('holder');
    const disk = await readFile(f.file, 'utf8');
    expect(disk).not.toMatch(/"(?:socket|fd|key|credentials|policy|channel)"/u);
    f.read.get(source!.binding.watchBirth)!.line('fixture stdout');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledWith(ownerAgentId, expect.stringContaining('fixture stdout')));
    await first.close();

    const restarted = f.create();
    await restarted.start();
    expect(f.provider.connect).toHaveBeenLastCalledWith(source, 1);
    expect(f.provider.open).toHaveBeenCalledTimes(1);
    expect(f.legacy.openHolderWindow).not.toHaveBeenCalled();
  });

  // eof, restart and an old host projection do not certify physical retirement
  it('retains an unknown or foreign source without allocating a replacement', async () => {
    const f = await fixture();
    const first = f.create();
    await expect(first.watchCommand(ownerAgentId, 'printf fixture', 'protected watch')).resolves.toHaveProperty('watch_id');
    const [source] = f.opened;
    f.statusByBirth.set(source!.binding.watchBirth, { kind: 'unknown' });
    f.read.get(source!.binding.watchBirth)!.end();
    await vi.waitFor(() => expect(f.provider.status).toHaveBeenCalledTimes(1));
    await first.check();
    await first.close();
    const restarted = f.create();
    await restarted.start();
    expect(f.provider.open).toHaveBeenCalledTimes(1);
    expect(f.provider.connect).toHaveBeenCalledTimes(1);

    f.statusByBirth.set(source!.binding.watchBirth, { kind: 'active',
      opened: { ...source!, origin: { ...source!.origin, stdoutOrigin: 'foreign-old-origin' } } });
    await restarted.check();
    expect(f.provider.connect).toHaveBeenCalledTimes(1);
    expect(f.provider.open).toHaveBeenCalledTimes(1);
    expect((await f.stored())[0]?.protectedCommand.attempt).toEqual(source);
    expect(f.legacy.openHolderWindow).not.toHaveBeenCalled();
    expect(f.legacy.holderStatus).not.toHaveBeenCalled();
  });

  // a same-place retirement from another birth cannot advance the durable watch cursor
  it('replaces only an exactly retired birth using a freshly selected owner profile', async () => {
    const f = await fixture();
    const watches = f.create();
    await expect(watches.watchCommand(ownerAgentId, 'printf fixture', 'protected watch')).resolves.toHaveProperty('watch_id');
    const [source] = f.opened;
    f.retired(source!, { binding: { ...source!.binding, ownerBirth: 'foreign-native-owner' } });
    f.read.get(source!.binding.watchBirth)!.end();
    await vi.waitFor(() => expect(f.provider.status).toHaveBeenCalledTimes(1));
    await watches.check();
    expect(f.provider.prepare).toHaveBeenCalledTimes(1);
    expect(f.provider.open).toHaveBeenCalledTimes(1);

    f.flags.owned = false;
    const proof = f.retired(source!);
    await watches.check();
    expect(f.provider.prepare).toHaveBeenCalledTimes(1);
    expect((await f.stored())[0]?.protectedCommand.attempt).toEqual(source);
    f.flags.owned = true;
    f.flags.ownerBirth = 'owner-two';
    f.flags.policyGeneration = 'policy-two';
    await watches.check();
    expect(f.provider.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ ownerAgentId, predecessor: proof }));
    expect(f.provider.open).toHaveBeenLastCalledWith(expect.objectContaining({ predecessor: proof,
      binding: expect.objectContaining({ ownerAgentId, ownerBirth: 'owner-two', policyGeneration: 'policy-two' }) }));
    const next = f.opened[1]!;
    expect(next.binding.watchBirth).not.toBe(source!.binding.watchBirth);
    expect(next.origin).not.toEqual(source!.origin);
    expect((await f.stored())[0]?.protectedCommand).toEqual({ runtime: codexCommandWatchRuntime, attempt: next, retirements: [proof] });
    expect(f.provider.connect).toHaveBeenLastCalledWith(next, 0);
  });

  // uncertain launches do not disappear on unwatch or allow unbounded new reservations
  it('retains unconfirmed launch attempts through unwatch, quota admission and restart', async () => {
    const f = await fixture();
    f.flags.failOpen = true;
    const first = f.create();
    // exhaust only this owner's bounded protected watch attempts
    for (let index = 0; index < 5; index++) {
      const result = await first.watchCommand(ownerAgentId, 'printf fixture', 'protected watch');
      expect(result).toMatchObject({ refused: expect.stringContaining('held pending native proof') });
      const rows = await f.stored();
      const appended = rows.at(-1)!;
      expect(appended.protectedCommand.attempt).toEqual({ binding: f.opened[index]!.binding });
      expect(await first.remove(ownerAgentId, appended.id)).toBe(true);
    }
    expect(await first.list(ownerAgentId)).toEqual([]);
    await expect(first.watchCommand(ownerAgentId, 'printf fixture', 'protected watch')).resolves.toMatchObject({ refused: expect.stringContaining('at most 5') });
    expect(await f.stored()).toHaveLength(5);
    await first.close();
    const restarted = f.create();
    await restarted.start();
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.open).toHaveBeenCalledTimes(5);
    expect(await f.stored()).toHaveLength(5);
    // a fresh exact retirement permits cleanup of one stopped record but never re-arms it
    f.retired(f.opened[0]!);
    await restarted.check();
    expect(await f.stored()).toHaveLength(4);
    expect(f.provider.open).toHaveBeenCalledTimes(5);
  });

  // known native exit produces the existing command report without implying a replacement launch
  it('reports an exact native exit while keeping its source until retirement is proved', async () => {
    const f = await fixture();
    const watches = f.create();
    await expect(watches.watchCommand(ownerAgentId, 'printf fixture', 'protected watch')).resolves.toHaveProperty('watch_id');
    const [source] = f.opened;
    f.statusByBirth.set(source!.binding.watchBirth, { kind: 'exited', opened: source!, status: 7 });
    f.read.get(source!.binding.watchBirth)!.end();
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledWith(ownerAgentId, expect.stringContaining('command exited with status 7')));
    expect((await f.stored())[0]).toMatchObject({ ended: true, protectedCommand: { attempt: source } });
    f.retired(source!);
    await watches.check();
    expect(await f.stored()).toEqual([]);
    expect(f.provider.open).toHaveBeenCalledTimes(1);
  });

  // physical cleanup of an uncertain old dispatch is not permission to rerun it
  it('clears positively cleaned cold evidence only after the Watch is explicitly ended', async () => {
    const f = await fixture();
    const first = f.create();
    await expect(first.watchCommand(ownerAgentId, 'printf fixture', 'protected watch')).resolves.toHaveProperty('watch_id');
    const previous = f.opened[0]!;
    await first.close();
    const cleanup = { kind: 'retired' as const, ...previous, receiptId: 'exact-cleanup' };
    f.statusByBirth.set(previous.binding.watchBirth, { kind: 'unknown', cleanup });
    const restarted = f.create();
    await restarted.start();
    expect((await f.stored())[0]?.protectedCommand.attempt).toEqual(previous);
    expect(f.provider.open).toHaveBeenCalledOnce();
    expect(await restarted.remove(ownerAgentId, previous.binding.watchId)).toBe(true);
    await restarted.check();
    expect(await f.stored()).toEqual([]);
    expect(f.provider.open).toHaveBeenCalledOnce();
  });

  // ordinary command owners still use their existing window protocol and reboot behavior
  it.each(['pi', 'claude'] as const)('preserves the actual owner across legacy %s open and rearm', async kind => {
    const f = await fixture();
    let gone = false;
    let eof: () => void = () => {};
    const open = vi.fn<CommandWindows['open']>(async (_place, watchId) => ({ agentId: watchId, pane: '%1', socket: '/fixture/legacy' }));
    const service = new Watches({
      file: f.file, events: new ConsoleEvents(),
      github: { pullRequest: async () => { throw new Error('unused'); }, reviewRequests: async () => [] },
      commands: { open, status: async () => gone ? undefined : { dead: false }, close: async () => {},
        // expose eof in the same way as the existing private holder
        async connect(_holder, from) { return { from, channel: { send() {}, onLine() {}, onClose(listener) { eof = listener; }, close() {} } }; } },
      submit: async () => undefined, sent: async () => [], sandboxOf: async () => ({ place, kind }), logPath: async () => undefined,
    });
    readers.push(service);
    const watched = await service.watchCommand(ownerAgentId, 'printf fixture', 'legacy watch');
    expect(watched).toHaveProperty('watch_id');
    const id = 'watch_id' in watched ? watched.watch_id : undefined;
    expect(open).toHaveBeenNthCalledWith(1, place, id, 'printf fixture', kind, ownerAgentId);
    gone = true;
    eof();
    await vi.waitFor(() => expect(open).toHaveBeenNthCalledWith(2, place, id, 'printf fixture', kind, ownerAgentId));
  });
});
