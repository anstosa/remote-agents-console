import { createHmac, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { ConsoleEvents } from '../src/events.js';
import { openCodexConductorActorSchedule } from '../src/transports/codex-conductor-actor-schedule.js';
import { createCodexConductorWatchProvider, type CodexConductorWatchOwner } from '../src/transports/codex-conductor-watch-provider.js';
import type { CodexConductorRoleSidecarPort } from '../src/transports/codex-conductor-agent.js';
import type { CodexConductorHostSidecarReceipt, CodexConductorHostSidecarRequestBody } from '../src/transports/codex-conductor-host-sidecars.js';
import type { CodexConductorSidecarResult } from '../src/transports/codex-conductor-sidecar-control.js';
import { codexCommandWatchRuntime, openCodexCommandWatch, type CodexCommandWatchOpened, type CodexCommandWatchReader } from '../src/watches/codex-command.js';
import { commandWindows } from '../src/watches/commands.js';
import { Watches } from '../src/watches/service.js';

const dirs: string[] = [];
const readers: CodexCommandWatchReader[] = [];
const services: Watches[] = [];
const hash = '5'.repeat(64);
const unknown = { kind: 'unknown' as const };
const accepted = { kind: 'accepted' as const };

// close only isolated fixture readers and directories
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()));
  // a local reader has no command stop authority
  for (const reader of readers.splice(0)) reader.channel.close();
  await Promise.all(dirs.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

// retain a real mode-restricted artifact store with a synthetic fixed wire peer
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'rac-watch-parent-'));
  dirs.push(root);
  const cwd = join(root, 'work');
  const operatorHome = join(root, 'operator');
  const allocation = join(root, 'allocation');
  const sidecars = join(allocation, 'sidecars');
  const roleHomeSource = join(allocation, 'home');
  const tempDirectorySource = join(allocation, 'tmp');
  // policy compilation checks actual storage coordinates even with a synthetic wire
  await mkdir(allocation, { mode: 0o700 });
  await Promise.all([cwd, operatorHome, sidecars, roleHomeSource, tempDirectorySource].map(path => mkdir(path, { mode: 0o700 })));
  const policy = compileCodexConductorPolicy({ allowWrite: [], denyWrite: [], denyRead: [], allowedDomains: [], deniedDomains: ['*'], env: [] }, {
    cwd, operatorHome, roleHome: '/role/home', tempDirectory: '/role/tmp', privatePaths: [allocation], namespaceStorage: { roleHomeSource, tempDirectorySource },
    protectedRoots: [], readOnlyPaths: [], commandEnvironment: {},
  });
  const place = { kind: 'directory' as const, id: 'test:/watch place', label: 'watch fixture', home: '/unmapped', hostPath: cwd, projectId: 'test' };
  const scope = { instanceId: 'test', ownerAgentId: 'fixture-agent', placeId: place.id, projectId: place.projectId, holderId: 'fixture-holder',
    generation: randomUUID(), descriptorSha256: hash, evidenceSha256: hash, policySha256: hash, accountDigest: hash, catalogSha256: hash, selectionSha256: hash,
    selection: { method: 'thread/start' as const } };
  const stat = await lstat(sidecars, { bigint: true });
  const directory = { path: sidecars, device: String(stat.dev), inode: String(stat.ino), uid: Number(stat.uid) };
  let store = { directory, key: randomBytes(32), scope };
  const binding = { ownerAgentId: scope.ownerAgentId, ownerBirth: scope.generation, placeId: scope.placeId, cwd,
    policyGeneration: scope.policySha256, watchId: 'watch-id', watchBirth: randomUUID() };
  let origin = { holderGeneration: 'fixture-watch-holder', stdoutOrigin: 'fixture-stdout' };
  const opened = { binding, origin };
  const request = { ownerAgentId: binding.ownerAgentId, place, watchId: binding.watchId, command: 'printf fixture' };
  const launch = { binding, policy, command: request.command };
  type Refusal = Extract<CodexConductorHostSidecarReceipt, { kind: 'refused' }>;
  const flags = { live: true, grant: true, continuity: true, dropStartAck: false, corruptStage: false, retireArtifact: true,
    refusal: undefined as 'watch.stage' | 'watch.start' | undefined, refusalPatch: undefined as Partial<Refusal> | undefined };
  const order: string[] = [];
  const statuses = new Map<string, CodexConductorSidecarResult>();
  let sequence = 0;
  let readPage: ((from: number) => CodexConductorSidecarResult) | undefined;

  // exercise the real reader against private host-shaped bytes without inventing production admission
  const receipt = async (row: CodexConductorHostSidecarReceipt, invalid = false): Promise<string> => {
    const { directory: d, scope: s } = store;
    const sha = createHash('sha256').update(JSON.stringify(row)).digest('hex');
    const mac = createHmac('sha256', store.key).update('rac-conductor/private-host-sidecar/receipt/v1\0')
      .update(JSON.stringify([[d.path, d.device, d.inode, d.uid], [s.instanceId, s.ownerAgentId, s.placeId, s.projectId, s.holderId, s.generation,
        s.descriptorSha256, s.evidenceSha256, s.policySha256, s.accountDigest, s.catalogSha256, s.selectionSha256, s.selection.method, null], row])).digest('hex');
    await writeFile(join(sidecars, `receipt-${sha}.json`), JSON.stringify({ row, mac: invalid ? hash : mac }) + '\n', { mode: 0o600 });
    return sha;
  };

  const port: CodexConductorRoleSidecarPort = {
    // only the controller epoch is used to bound an earlier stage refusal
    position: () => ({ threadId: 'fixture-thread', cut: 0, epoch: 1 }),
    // issue synthetic exact transport IDs while the real provider controls selection and ordering
    reserve: vi.fn((op, operationId, requestSha256) => ({ frame: { op, operationId, requestSha256, sequence: ++sequence }, epoch: 1 })),
    cancel: vi.fn(),
    // the fixture emits only responses to a verifiable canonical private request
    send: vi.fn(async ({ frame, epoch }) => {
      order.push(frame.op);
      const privateRequest = JSON.parse(await readFile(join(sidecars, `request-${frame.requestSha256}.json`), 'utf8')).row as CodexConductorHostSidecarRequestBody;
      expect(privateRequest.op).toBe(frame.op);
      expect(privateRequest.nonce).toBe(frame.operationId);
      expect(privateRequest.binding.watchBirth).toBe(frame.operationId);
      const actual = { binding: privateRequest.binding, origin };
      // prove an exact synthetic pre-enqueue refusal without changing a paused start's status
      if ((frame.op === 'watch.stage' || frame.op === 'watch.start') && flags.refusal === frame.op) {
        const noEffect: Refusal = { kind: 'refused', op: frame.op, binding: privateRequest.binding,
          ...(frame.op === 'watch.start' ? { origin } : {}), epoch, sequence: frame.sequence, requestSha256: frame.requestSha256,
          ...flags.refusalPatch };
        const receiptSha256 = await receipt(noEffect);
        if (frame.op === 'watch.stage') statuses.set(frame.operationId, { kind: 'retired', receiptSha256 });
        return { kind: 'refused', receiptSha256 };
      }
      switch (frame.op) {
        case 'watch.stage': {
          statuses.set(frame.operationId, { kind: 'staged', origin, receiptSha256: await receipt({ kind: 'staged', opened: actual,
            preparedSha256: hash, requestSha256: frame.requestSha256 }, flags.corruptStage) });
          break;
        }
        case 'watch.start': {
          statuses.set(frame.operationId, { kind: 'enqueued', origin });
          // the native outcome can outlive a lost local enqueue response
          if (flags.dropStartAck) throw new Error('fixture lost start acknowledgement');
          break;
        }
        case 'watch.retire': {
          const retirement = { kind: 'retired' as const, ...actual, receiptId: 'fixture-retired' };
          statuses.set(frame.operationId, flags.retireArtifact ? { kind: 'retired', origin, receiptSha256: await receipt({ kind: 'retired', retirement,
            requestSha256: frame.requestSha256 }) } : { kind: 'retired', origin });
          break;
        }
        default: throw new Error('non-watch effect in watch fixture');
      }
      return accepted;
    }),
    // fixed metadata and stdout responses never pass through the grant lane
    read: vi.fn(async (op, id, requestSha256, page) => {
      const published = await readFile(join(sidecars, `request-${requestSha256}.json`), 'utf8');
      expect(JSON.parse(published).row.op).toBe(op);
      return op === 'watch.read' && page !== undefined ? readPage?.(page.from) ?? unknown : statuses.get(id) ?? unknown;
    }),
  };
  const owner: CodexConductorWatchOwner = {
    store, port, policy, cwd, schedule: openCodexConductorActorSchedule({ current: () => flags.live }),
    // fixture-local authority cannot reach any production session
    current: () => flags.live,
    revalidateContinuity: vi.fn(async () => flags.continuity),
    continuityCurrent: () => flags.continuity,
    grant: vi.fn(frame => {
      order.push(`grant:${frame.op}`);
      return flags.grant;
    }),
  };
  let activeOwner = owner;
  const provider = createCodexConductorWatchProvider(id => id === scope.ownerAgentId ? activeOwner : undefined);
  return { flags, port, owner, provider, order, opened, launch, request, sidecars, root,
    // replace only the selected fixture controller, not its confined output or durable Watch journal
    coldReplace(cold: NonNullable<CodexConductorWatchOwner['cold']>) {
      store = { directory, key: randomBytes(32), scope: { ...scope, generation: randomUUID() } };
      origin = { holderGeneration: randomUUID(), stdoutOrigin: randomUUID() };
      activeOwner = { ...owner, store, cold };
      return activeOwner;
    },
    // permits explicit data-only status and pager controls for negative wire scenarios
    setStatus(value: CodexConductorSidecarResult) { statuses.set(binding.watchBirth, value); },
    setPages(value: typeof readPage) { readPage = value; } };
}

// compose the real Watch journal, router, cold reader and fresh grant lane across a controller reload
it('drains persisted old stdout exactly once before reserving a fresh cold Watch origin', async () => {
  const f = await fixture();
  const file = join(f.root, 'watches.json');
  const submit = vi.fn(async (_owner: string, _line: string) => randomUUID());
  const legacy = { openHolderWindow: vi.fn(), closeHolder: vi.fn(), holderStatus: vi.fn() };
  // use a fresh Watch service against the same on-disk application journal
  const service = (): Watches => {
    const watches = new Watches({ file, events: new ConsoleEvents(),
      github: { pullRequest: async () => { throw new Error('unused'); }, reviewRequests: async () => [] },
      commands: commandWindows(legacy as never, {}, async () => undefined, f.provider), submit, sent: async () => [],
      sandboxOf: async () => ({ kind: 'codex', place: f.request.place, commandWatchRuntime: codexCommandWatchRuntime }),
      logPath: async () => undefined, batchMs: 0 });
    services.push(watches);
    return watches;
  };
  // inspect the actual durable attempt and cursor rather than an in-memory mock record
  const row = async (): Promise<{ read: number; protectedCommand: { attempt: CodexCommandWatchOpened; retirements: unknown[] } }> =>
    JSON.parse(await readFile(file, 'utf8'))[0];
  f.setPages(from => ({ kind: 'page', origin: f.opened.origin, from, first: 0, next: 1, end: 1,
    terminal: false, gap: false, lines: from === 0 ? [{ index: 0, line: 'already reported' }] : [] }));
  const first = service();
  expect(await first.watchCommand(f.request.ownerAgentId, f.request.command, 'protected fixture')).toHaveProperty('watch_id');
  await vi.waitFor(async () => expect((await row()).read).toBe(1));
  const previous = (await row()).protectedCommand.attempt;
  await first.close();
  const retirement = { kind: 'retired' as const, ...previous, receiptId: randomUUID() };
  const readOld = vi.fn<NonNullable<CodexConductorWatchOwner['cold']>['read']>((attempt, command) => {
    expect(attempt).toEqual(previous);
    if (command !== undefined) expect(command).toBe(f.request.command);
    return { status: { ...retirement, outputEnd: 3 }, retirement,
      // the prior verified host receipt exposes only the origin's bounded final stdout
      page(from) {
        expect(from).toBe(1);
        return { origin: previous.origin, from, first: 0, next: 3, end: 3, terminal: true, gap: false,
          lines: [{ index: 1, line: 'pending old line one' }, { index: 2, line: 'pending old line two' }] };
      } };
  });
  const next = f.coldReplace({ anchor: previous.binding.ownerBirth, read: readOld });
  f.setPages(undefined);
  const replacement = service();
  await replacement.start();
  await vi.waitFor(async () => expect((await row()).read).toBe(3));
  expect((await row()).protectedCommand.attempt).toEqual(previous);
  expect(f.order.filter(op => op === 'watch.start')).toHaveLength(1);
  // normal polls observe the successor only after durable eof delivery settles
  await vi.waitFor(async () => {
    await replacement.check();
    expect((await row()).protectedCommand.attempt.binding.ownerBirth).toBe(next.store.scope.generation);
  });
  expect(submit.mock.calls.filter(([, line]) => line.includes('pending old line one'))).toHaveLength(1);
  expect(submit.mock.calls.filter(([, line]) => line.includes('already reported'))).toHaveLength(1);
  const saved = await row();
  expect(saved.read).toBe(0);
  expect(saved.protectedCommand.attempt.binding.ownerBirth).toBe(next.store.scope.generation);
  expect(saved.protectedCommand.attempt.origin).not.toEqual(previous.origin);
  expect(saved.protectedCommand.retirements).toEqual([retirement]);
  expect(f.order.filter(op => op === 'watch.start')).toHaveLength(2);
  const requests = await Promise.all((await readdir(f.sidecars)).filter(name => name.startsWith('request-'))
    .map(async name => JSON.parse(await readFile(join(f.sidecars, name), 'utf8')).row));
  expect(requests).toContainEqual(expect.objectContaining({ op: 'watch.stage', binding: saved.protectedCommand.attempt.binding,
    coldAnchor: previous.binding.ownerBirth, predecessor: retirement }));
  expect(legacy.openHolderWindow).not.toHaveBeenCalled();
});

// only an authenticated no-stage artifact can permit the exact birth to be replaced without an origin
it('verifies originless retirement and stages only a different birth with the same proved predecessor', async () => {
  const f = await fixture();
  f.flags.refusal = 'watch.stage';
  expect(await f.provider.stage!(f.launch)).toBeUndefined();
  const pending = { binding: f.opened.binding };
  const retired = await f.provider.status(pending);
  expect(retired).toEqual({ kind: 'retired', binding: pending.binding, receiptId: expect.stringMatching(/^[0-9a-f]{64}$/u) });
  if (retired.kind !== 'retired') throw new Error('fixture did not return exact retirement');
  expect(await f.provider.status(f.opened)).toEqual(unknown);
  expect(await f.provider.retire(pending)).toEqual(retired);
  f.flags.refusal = undefined;
  expect(await f.provider.stage!(f.launch)).toBeUndefined();
  expect(f.order).toEqual(['grant:watch.stage', 'watch.stage']);
  const binding = { ...pending.binding, watchBirth: randomUUID() };
  expect(await f.provider.stage!({ ...f.launch, binding, predecessor: retired })).toEqual({ ...f.opened, binding });
  f.setStatus({ kind: 'retired' });
  expect(await f.provider.status(pending)).toEqual(unknown);
});

// exact non-enqueue permits a different sequence for the committed origin but ordinary observation remains read-only
it('restarts only a still-authorized paused origin after the matching start refusal', async () => {
  const f = await fixture();
  expect(await f.provider.stage!(f.launch)).toEqual(f.opened);
  f.flags.refusal = 'watch.start';
  expect(await f.provider.start!(f.opened)).toBe(false);
  f.flags.refusal = undefined;
  expect(await f.provider.status(f.opened)).toEqual(unknown);
  expect(await f.provider.status({ binding: f.opened.binding }, () => true)).toEqual(unknown);
  expect(await f.provider.status(f.opened, () => false)).toEqual(unknown);
  expect(f.order.filter(value => value === 'watch.start')).toHaveLength(1);
  expect(await f.provider.status(f.opened, () => true)).toEqual({ kind: 'active', opened: f.opened });
  const starts = vi.mocked(f.port.send).mock.calls.map(([call]) => call.frame).filter(frame => frame.op === 'watch.start');
  expect(starts).toHaveLength(2);
  expect(starts[0]!.operationId).toBe(starts[1]!.operationId);
  expect(starts[0]!.sequence).toBeLessThan(starts[1]!.sequence);
  expect(starts[0]!.requestSha256).toBe(starts[1]!.requestSha256);
});

// a mismatched yet authenticated artifact does not free any uncertain offer latch
it.each(['epoch', 'sequence', 'origin', 'binding', 'request'] as const)('does not re-offer start with a changed refusal %s', async drift => {
  const f = await fixture();
  const patches = { epoch: { epoch: 2 }, sequence: { sequence: 90 }, origin: { origin: { ...f.opened.origin, stdoutOrigin: 'wrong' } },
    binding: { binding: { ...f.opened.binding, watchId: 'different-watch' } }, request: { requestSha256: hash } };
  expect(await f.provider.stage!(f.launch)).toEqual(f.opened);
  f.flags.refusal = 'watch.start';
  f.flags.refusalPatch = patches[drift];
  expect(await f.provider.start!(f.opened)).toBe(false);
  f.flags.refusal = undefined;
  expect(await f.provider.status(f.opened, () => true)).toEqual(unknown);
  expect(f.order.filter(value => value === 'grant:watch.start')).toHaveLength(1);
});

// a queued recovery cannot spend after its exact product watch was removed during revalidation
it('rechecks the arming fence after asynchronous credential recovery and before reserve', async () => {
  const f = await fixture();
  expect(await f.provider.stage!(f.launch)).toEqual(f.opened);
  let allowed = true;
  let proceed!: () => void;
  const entered = vi.fn();
  vi.mocked(f.owner.revalidateContinuity).mockImplementationOnce(async () => {
    entered();
    await new Promise<void>(resolve => { proceed = resolve; });
    return true;
  });
  const recovery = f.provider.status(f.opened, () => allowed);
  await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
  allowed = false;
  proceed();
  expect(await recovery).toEqual(unknown);
  expect(f.order).toEqual(['grant:watch.stage', 'watch.stage']);
  expect(f.port.reserve).toHaveBeenCalledOnce();
});

// credential drift while waiting for another actor cannot acquire a stale effect grant
it('refreshes only from its shared queue slot and refuses drift during reserve', async () => {
  const queued = await fixture();
  const busy = await queued.owner.schedule.acquire();
  const stage = queued.provider.stage!(queued.launch);
  expect(queued.owner.revalidateContinuity).not.toHaveBeenCalled();
  queued.flags.continuity = false;
  busy?.release();
  expect(await stage).toBeUndefined();
  expect(queued.owner.revalidateContinuity).toHaveBeenCalledOnce();
  expect(queued.port.reserve).not.toHaveBeenCalled();
  expect(queued.owner.grant).not.toHaveBeenCalled();

  const changed = await fixture();
  expect(await changed.provider.stage!(changed.launch)).toEqual(changed.opened);
  const original = vi.mocked(changed.port.reserve).getMockImplementation()!;
  // even a positive preflight cannot authorize a later stale start
  vi.mocked(changed.port.reserve).mockImplementationOnce((...args) => {
    changed.flags.continuity = false;
    return original(...args);
  });
  expect(await changed.provider.start!(changed.opened)).toBe(false);
  expect(changed.order).not.toContain('grant:watch.start');
  // retiring is not a new model or command effect and requires no fresh bearer proof
  expect(await changed.provider.retire(changed.opened)).toMatchObject({ kind: 'retired' });
});

// commit the exact independently authenticated origin before the separate start grant
it('stages, commits then starts without exposing a one-phase or foreign-place writer', async () => {
  const f = await fixture();
  expect(await f.provider.prepare({ ...f.request, place: { ...f.request.place, id: 'different place' } })).toBeUndefined();
  expect(await f.provider.open(f.launch)).toBeUndefined();
  const run = await openCodexCommandWatch(f.provider, f.request, async () => {
    f.order.push('reserve-root');
    return true;
  }, f.owner.current, async item => {
    expect(item.origin).toEqual(f.opened.origin);
    expect(await f.provider.status(item)).toEqual(unknown);
    f.order.push('commit-root-origin');
    return true;
  });
  expect(run?.origin).toEqual(f.opened.origin);
  expect(f.order).toEqual(['reserve-root', 'grant:watch.stage', 'watch.stage', 'commit-root-origin', 'grant:watch.start', 'watch.start']);
  expect(await f.provider.status(run!)).toEqual({ kind: 'active', opened: run });
});

// a missing grant or malicious receipt halts at staging without releasing the command
it('refuses unverifiable stage and origin commits before requesting start', async () => {
  const f = await fixture();
  f.flags.grant = false;
  expect(await f.provider.stage!(f.launch)).toBeUndefined();
  expect(f.port.send).not.toHaveBeenCalled();
  f.flags.grant = true;
  f.flags.corruptStage = true;
  expect(await f.provider.stage!(f.launch)).toBeUndefined();
  expect(await f.provider.start!(f.opened)).toBe(false);
  expect(f.order).not.toContain('grant:watch.start');
  const copied = createCodexConductorWatchProvider(() => ({ ...f.owner, policy: { ...f.owner.policy } }));
  expect(await copied.prepare(f.request)).toBeUndefined();

  const next = await fixture();
  expect(await openCodexCommandWatch(next.provider, next.request, async () => true, next.owner.current, async () => false)).toBeUndefined();
  expect(next.order).toEqual(['grant:watch.stage', 'watch.stage']);
});

// acknowledge command activity independently and never replay a start with uncertain transport
it('recovers the actual origin from status after a lost start ACK without reissuing the command', async () => {
  const f = await fixture();
  expect(await f.provider.stage!(f.launch)).toEqual(f.opened);
  const staleStage = f.port.read('watch.status', f.opened.binding.watchBirth,
    vi.mocked(f.port.read).mock.lastCall?.[2] ?? hash);
  f.flags.dropStartAck = true;
  const paused = await staleStage;
  expect(await f.provider.start!(f.opened)).toBe(false);
  expect(await f.provider.status(f.opened)).toEqual({ kind: 'active', opened: f.opened });
  expect(await f.provider.start!(f.opened)).toBe(false);
  expect(f.order.filter(value => value === 'watch.start')).toHaveLength(1);
  // a stale paused response after loss cannot reopen this port's spent attempt
  f.setStatus(paused);
  expect(await f.provider.start!(f.opened)).toBe(false);
  expect(f.order.filter(value => value === 'grant:watch.start')).toHaveLength(1);
  expect(await f.provider.status({ ...f.opened, origin: { ...f.opened.origin, stdoutOrigin: 'foreign' } })).toEqual(unknown);
  f.setStatus({ kind: 'exited', origin: f.opened.origin, exitStatus: 19 });
  expect(await f.provider.status(f.opened)).toEqual({ kind: 'exited', opened: f.opened, status: 19 });
});

// cleanup after a failed root commit may recover a paused origin for retirement only
it('retires an uncommitted attempt only from a verified paused artifact', async () => {
  const f = await fixture();
  expect(await f.provider.stage!(f.launch)).toEqual(f.opened);
  const attempt = { binding: f.opened.binding };
  expect(await f.provider.status(attempt)).toEqual(unknown);
  const found = await f.provider.retire(attempt);
  expect(found).toEqual({ kind: 'retired', ...f.opened, receiptId: 'fixture-retired' });
  expect(f.order).not.toContain('watch.start');

  const uncertain = await fixture();
  uncertain.setStatus({ kind: 'enqueued', origin: uncertain.opened.origin });
  expect(await uncertain.provider.retire({ binding: uncertain.opened.binding })).toBeUndefined();
  expect(uncertain.port.send).not.toHaveBeenCalled();
});

// neither a terminal label nor an enqueue receipt can release the durable attempt
it('requires exact authenticated retirement before reporting known termination', async () => {
  const f = await fixture();
  expect(await f.provider.stage!(f.launch)).toEqual(f.opened);
  f.flags.retireArtifact = false;
  expect(await f.provider.retire(f.opened)).toBeUndefined();
  expect(await f.provider.status(f.opened)).toEqual(unknown);
  expect(await f.provider.retire(f.opened)).toBeUndefined();
  expect(f.order.filter(value => value === 'watch.retire')).toHaveLength(1);

  const exact = await fixture();
  expect(await exact.provider.stage!(exact.launch)).toEqual(exact.opened);
  const terminal = { kind: 'retired', ...exact.opened, receiptId: 'fixture-retired' };
  expect(await exact.provider.retire(exact.opened)).toEqual(terminal);
  expect(await exact.provider.status(exact.opened)).toEqual(terminal);
  expect(await exact.provider.retire(exact.opened)).toEqual(terminal);
  expect(exact.order.filter(value => value === 'watch.retire')).toHaveLength(1);
});

// a reattach advances across an initial retention gap but a later gap returns control to the watch service
it('reuses bounded stdout requests, follows the initial origin and closes locally on a later gap', async () => {
  const f = await fixture();
  const { origin } = f.opened;
  f.setPages(from => from === 0
    ? { kind: 'page', origin, from, first: 2, next: 4, end: 4, terminal: false, gap: true, lines: [{ index: 2, line: 'two' }, { index: 3, line: 'three' }] }
    : { kind: 'page', origin, from, first: 7, next: 8, end: 8, terminal: false, gap: true, lines: [{ index: 7, line: 'seven' }] });
  const reader = await f.provider.connect(f.opened, 0);
  expect(reader?.from).toBe(2);
  readers.push(reader!);
  const line = vi.fn();
  const closed = vi.fn();
  reader?.channel.onLine(line);
  reader?.channel.onClose(closed);
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(line.mock.calls).toEqual([['two'], ['three']]);
  const calls = vi.mocked(f.port.read).mock.calls;
  expect(calls.map(call => [call[0], call[3]])).toEqual([['watch.read', { from: 0, limit: 64 }], ['watch.read', { from: 4, limit: 64 }]]);
  expect(calls[0]?.[2]).toEqual(calls[1]?.[2]);
  expect((await readdir(f.sidecars)).filter(file => file.startsWith('request-'))).toHaveLength(1);
  expect(f.port.send).not.toHaveBeenCalled();
  expect(f.owner.grant).not.toHaveBeenCalled();
});

// transport rebinding cannot disclose bytes from an origin that changed after the first page
it('closes the old read stream without emitting from another origin or retiring the command', async () => {
  const f = await fixture();
  f.setPages(from => ({ kind: 'page', origin: from === 0 ? f.opened.origin : { ...f.opened.origin, stdoutOrigin: 'foreign' },
    from, first: 0, next: from + 1, end: from + 1, terminal: false, gap: false, lines: [{ index: from, line: from === 0 ? 'original' : 'foreign' }] }));
  const reader = await f.provider.connect(f.opened, 0);
  readers.push(reader!);
  const line = vi.fn();
  const closed = vi.fn();
  reader?.channel.onLine(line);
  reader?.channel.onClose(closed);
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(line.mock.calls).toEqual([['original']]);
  expect(f.port.send).not.toHaveBeenCalled();
});
