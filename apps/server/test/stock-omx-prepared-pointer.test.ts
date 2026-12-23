import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, test, vi } from 'vitest';
import type { StockOmxActiveContainment, StockOmxContainmentProcess, StockOmxPreparedContainment } from '../src/transports/stock-omx-containment.js';
import type { StockOmxConversationRecord } from '../src/transports/stock-omx-conversation-store.js';
import { acquireStockOmxAttemptController, reserveStockOmxLaunchAttempt, type StockOmxLaunchAttempt } from '../src/transports/stock-omx-launch-attempt.js';
import { observeStockOmxTerminalLaunchAttempt } from '../src/transports/stock-omx-owner.js';
import { prepareStockOmxPointerForLaunch, stockOmxPreparedPointerSelection, StockOmxPreparedPointerRecoveryRequired } from '../src/transports/stock-omx-prepared-pointer.js';

// synthesize host observations without starting or signalling any processes
vi.mock('../src/transports/stock-omx-owner.js', () => ({ observeStockOmxTerminalLaunchAttempt: vi.fn() }));
const fault = vi.hoisted(() => ({ after: '' }));

// fault only the disposable fixture subprocess at an exact mutation boundary
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  // unrelated subprocess features use their unchanged native implementation
  const spawn = (command: string, args?: readonly string[], options?: Parameters<typeof actual.spawn>[2]) => {
    if (fault.after !== '' && command === '/usr/bin/python3' && args?.[3]?.includes('"expected"')) {
      const prior = args[2]!;
      const changed = prior.replace(fault.after, `${fault.after}\n    sys.exit(78)`);
      expect(changed).not.toBe(prior);
      return actual.spawn(command, [args[0]!, args[1]!, changed, args[3]!], options);
    }
    return actual.spawn(command, args, options);
  };
  return { ...actual, spawn };
});

// allow a deterministic quarantine collision only after fixture allocation
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) };
});
const observe = vi.mocked(observeStockOmxTerminalLaunchAttempt);
const cleanup: Array<() => Promise<void>> = [];
const installedWrapper = process.env.RAC_TEST_STOCK_OMX_WRAPPER;

// release the controller and remove only isolated fixture paths
afterEach(async () => {
  observe.mockReset();
  fault.after = '';
  vi.mocked(randomUUID).mockReset();
  // retire resources in reverse allocation order
  for (const retire of cleanup.splice(0).reverse()) await retire();
});

// give the host transaction real private files and a disposable probe API fixture
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'rac-pp-'));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  const rootId = `root-${randomUUID()}`;
  const store = join(base, 'stock-omx-conversations');
  const rootPath = join(store, 'stock-omx-roots', rootId);
  const workspace = join(base, 'work');
  const holders = join(base, 'holders');
  const attempts = join(base, 'stock-omx-launch-attempts');
  const state = join(rootPath, '.omx', 'state');
  const logs = join(rootPath, '.omx', 'logs');
  const dist = join(base, 'dist');
  // keep fixture roots canonical and private like generated host roots
  for (const directory of [rootPath, workspace, holders, attempts, state, logs, join(dist, 'cli'), join(dist, 'hooks')]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  const wrapper = join(dist, 'cli', 'omx.js');
  await writeFile(wrapper, '#!/usr/bin/env node\n', { mode: 0o700 });
  // probe only the public native contract in a separate process with disposable state
  await writeFile(join(dist, 'hooks', 'session.js'), `
import { lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export const resolveSessionPointerContext = cwd => ({ cwd, sessionPath: join(process.env.OMX_ROOT, '.omx/state/session.json'), lockPath: join(process.env.OMX_ROOT, '.omx/state/session.json.lock') });
export async function inspectSessionPointerLock(cwd) {
  const {lockPath} = resolveSessionPointerContext(cwd);
  const locked = await lstat(lockPath).then(() => true, () => false);
  return { status: locked ? 'missing-owner' : 'absent', lockPath, safeToRecover: false };
}
export async function recoverSessionPointerLock(cwd) { return {...await inspectSessionPointerLock(cwd), action:'none', recovered:false}; }
export async function writeSessionStart(cwd) {
  if ((await inspectSessionPointerLock(cwd)).status !== 'absent') throw Object.assign(new Error('lock'), {code:'session_pointer_lock_recovery_required'});
  await writeFile(resolveSessionPointerContext(cwd).sessionPath, '{}', {mode:0o600});
  return {};
}
`, { mode: 0o600 });
  const reservations = await Promise.all(['prior-writer', 'later-retry', 'successor'].map(agentId => reserveStockOmxLaunchAttempt(attempts, { agentId, holderDirectory: holders, stateRoot: state })));
  const [prior, later, successor] = reservations as [StockOmxLaunchAttempt, StockOmxLaunchAttempt, StockOmxLaunchAttempt];
  const identity = await lstat(rootPath, { bigint: true });
  const row: StockOmxConversationRecord = {
    schema: 'rac-stock-omx-conversation/v1', reservationId: `reservation-${randomUUID()}`, rootId, rootPath,
    rootIdentity: { device: String(identity.dev), inode: String(identity.ino), uid: Number(identity.uid) },
    generation: 4, phase: 'prepared', operation: 'cold-resume', owner: null,
    threadId: '019b0053-f4c5-7e19-8000-000000000004', retirement: null, forkSource: null, archivedOwners: [],
    claimedBy: successor.claimId, launchAttempt: successor,
    retiredPreparations: [{ attempt: prior, basis: 'contained-exit' }, { attempt: later, basis: 'contained-exit' }],
  };
  // persist fixture metadata in the real store format, checked by the host's normal reader
  const persist = async (record = row) => await writeFile(join(store, 'stock-omx-conversations.json'),
    JSON.stringify({ schema: 'rac-stock-omx-conversation-store/v1', revision: 1, maxRecords: 8, records: [record] }), { mode: 0o600 });
  await persist();
  const uid = row.rootIdentity.uid;
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const pointer = {
    session_id: 'wrapper-session', started_at: '2026-12-22T05:00:00.000Z', launch_lineage_token: randomUUID(),
    cwd: workspace, state_root: state, pid: 3, platform: 'linux', identity_schema_version: 2, process_identity: { platform: 'linux', birth: '10003' },
  };
  const historyFile = join(logs, 'omx-2026-12-22.jsonl');
  const pointerFile = join(state, 'session.json');

  // bind one old contained attempt to complete same-boot terminal evidence
  const terminal = (attempt: StockOmxLaunchAttempt, match: boolean) => {
    // fixture host pids are outside linux's process id allocation range
    const process = (pid: number, namespacePid: number, birth: string, parentPid: number, namespace: string): StockOmxContainmentProcess => ({
      pid, namespacePid, startTime: birth, bootId, uid, parentPid, processGroupId: pid, sessionId: pid,
      pidNamespace: namespace, executable: '/usr/bin/node', argvSha256: 'c'.repeat(64),
    });
    const prepared: StockOmxPreparedContainment = {
      schema: 'rac-stock-omx-prepared-containment/v1', invocationSha256: 'a'.repeat(64), environmentSha256: 'b'.repeat(64),
      monitor: process(4_194_305, 4_194_305, '10001', 100, 'pid:[12344]'),
      namespaceInit: process(4_194_306, 1, '10002', 4_194_305, 'pid:[12345]'), pidNamespace: 'pid:[12345]',
      gate: { generation: attempt.gateGeneration, claimId: attempt.claimId, agentId: attempt.agentId,
        holderGeneration: attempt.holderGeneration, controlSocket: attempt.endpoint.socket, stateRoot: state,
        attemptDirectory: attempt.attemptDirectory, attemptDevice: attempt.attemptIdentity.device, attemptInode: attempt.attemptIdentity.inode,
        armedDevice: attempt.armedIdentity.device, armedInode: attempt.armedIdentity.inode },
    };
    const active: StockOmxActiveContainment = { schema: 'rac-stock-omx-active-containment/v1', prepared,
      wrapper: process(4_194_307, 3, match ? '10003' : '11103', 4_194_306, 'pid:[12345]') };
    return {
      schema: 'rac-stock-omx-host-attempt-retirement/v1', monitor: prepared.monitor, namespaceInit: prepared.namespaceInit,
      monitorState: 'absent', namespaceInitState: 'absent', monitorStop: 'already-terminal', namespaceInitTerminal: true,
      snapshot: { attempt, gate: 'started', prepared, active, monitorState: 'absent', namespaceInitState: 'absent',
        terminal: { schema: 'rac-stock-omx-containment-exit/v1', monitor: prepared.monitor, namespaceInit: prepared.namespaceInit,
          monitorExit: { signal: null, code: 0 }, monitorExited: true, namespaceInitExited: true, remainingNamespaceProcesses: 0 } },
    } as const;
  };
  // the pointer belongs to the older of two terminal archives
  observe.mockImplementation(async attempt => terminal(attempt, attempt.attemptId === prior.attemptId));

  // write only owned private pointer bytes and their exact native start evidence
  const seed = async (overrides: Record<string, unknown> = {}, extra?: object) => {
    await writeFile(pointerFile, JSON.stringify({ ...pointer, ...overrides }), { mode: 0o600 });
    const start = { event: 'session_start', session_id: pointer.session_id, timestamp: pointer.started_at, pid: pointer.pid };
    const events = extra === undefined ? [start] : [start, extra];
    await writeFile(historyFile, `${events.map(event => JSON.stringify(event)).join('\n')}\n`, { mode: 0o600 });
  };
  // invoke only the exact prepared launch helper
  const prepare = (record = row, program = wrapper) => prepareStockOmxPointerForLaunch(stockOmxPreparedPointerSelection(record), workspace, successor, program);
  return { row, workspace, state, pointerFile, historyFile, pointer, prior, later, successor, terminal, seed, persist, prepare };
}

// a new root never needs an installed lock probe or an archive read
test('leaves an absent prepared pointer alone', async () => {
  const f = await fixture();
  await expect(f.prepare()).resolves.toBe(true);
  expect(await readdir(f.state)).toEqual([]);
  expect(observe).not.toHaveBeenCalled();
});

// recover the pointer selected by evidence, not the most recent retired array entry
test('quarantines only the uniquely bound non-last archived wrapper pointer', async () => {
  const f = await fixture();
  await f.seed();
  const before = await lstat(f.pointerFile);
  const history = await readFile(f.historyFile, 'utf8');
  await expect(f.prepare()).resolves.toBe(true);
  await expect(lstat(f.pointerFile)).rejects.toMatchObject({ code: 'ENOENT' });
  const [quarantine] = await readdir(f.state);
  expect(quarantine).toMatch(/^\.rac-prepared-pointer-quarantine-/u);
  const archived = join(f.state, quarantine!, 'session.json');
  expect(await readFile(archived, 'utf8')).toBe(JSON.stringify(f.pointer));
  expect((await lstat(archived)).ino).toBe(before.ino);
  expect(await readFile(f.historyFile, 'utf8')).toBe(history);
  await expect(f.prepare()).resolves.toBe(true);
});

// exercise installed public launch binding without a model, host launcher or live state
test.skipIf(installedWrapper === undefined)('allows installed native binding after exact disposable quarantine', async () => {
  const f = await fixture();
  await f.seed();
  const wrapper = await realpath(installedWrapper!);
  const native = pathToFileURL(join(dirname(dirname(wrapper)), 'hooks', 'session.js')).href;
  const invoke = promisify(execFile);
  // confine the native operation to this fixture's home and generated root
  const bind = async () => {
    const program = `
      const native=await import(process.argv[1]);
      const result=await native.establishLaunchSessionBinding(process.cwd(),'successor-fixture');
      if(result.binding) await native.closeLaunchSessionBindingOnce(result.binding);
      process.stdout.write(JSON.stringify({kind:result.kind,id:result.binding?.canonicalSessionId,abort:result.abort?.code}));
    `;
    const { stdout } = await invoke(process.execPath, ['--input-type=module', '-e', program, native], {
      cwd: f.workspace, timeout: 5_000, maxBuffer: 8_192,
      env: { PATH: '/usr/bin:/bin', HOME: f.workspace, OMX_ROOT: f.row.rootPath, OMX_STATE_ROOT: f.row.rootPath },
    });
    return JSON.parse(stdout) as unknown;
  };
  await expect(bind()).resolves.toMatchObject({ kind: 'precommit-aborted', abort: expect.stringMatching(/^session_pointer_/u) });
  await expect(f.prepare(f.row, wrapper)).resolves.toBe(true);
  await expect(bind()).resolves.toMatchObject({ kind: 'committed-released', id: 'successor-fixture' });
});

// invalid ownership or a later lifecycle effect never grants quarantine authority
test.each(['birth', 'workspace', 'reconciled', 'ended', 'live', 'ambiguous'] as const)('refuses %s evidence without changing the pointer', async violation => {
  const f = await fixture();
  await f.seed(violation === 'birth' ? { process_identity: { platform: 'linux', birth: '666' } }
    : violation === 'workspace' ? { cwd: '/elsewhere' } : {},
  violation === 'reconciled' || violation === 'ended' ? { event: violation === 'reconciled' ? 'session_start_reconciled' : 'session_end', session_id: f.pointer.session_id } : undefined);
  // a nonterminal namespace or duplicate pointer birth must not select an owner
  if (violation === 'live' || violation === 'ambiguous') observe.mockImplementation(async attempt => {
    // this active matching archive has no terminal host observation
    if (violation === 'live' && attempt.attemptId === f.prior.attemptId) throw new Error('unresolved namespace');
    return f.terminal(attempt, violation === 'ambiguous');
  });
  const bytes = await readFile(f.pointerFile, 'utf8');
  await expect(f.prepare()).resolves.toBe(false);
  expect(await readFile(f.pointerFile, 'utf8')).toBe(bytes);
  expect(await readdir(f.state)).toEqual(['session.json']);
});

// a foreign canonical lock or native recovery checkpoint must not be taken over
test.each(['session.json.lock', 'session.json.lock.recovery.foreign.json'] as const)('leaves foreign barrier evidence %s intact', async name => {
  const f = await fixture();
  await f.seed();
  const foreign = join(f.state, name);
  await mkdir(foreign, { mode: 0o700 });
  await expect(f.prepare()).resolves.toBe(false);
  expect(await readdir(f.state)).toHaveLength(2);
  expect(await readdir(foreign)).toEqual([]);
});

// no named pointer may borrow the authority of another inode
test.each(['hardlink', 'symlink'] as const)('refuses a %s pointer', async alias => {
  const f = await fixture();
  await f.seed();
  const other = join(dirname(f.state), 'other');
  // create only fixture aliases and confirm both names survive
  if (alias === 'hardlink') await link(f.pointerFile, other);
  else {
    await writeFile(other, await readFile(f.pointerFile), { mode: 0o600 });
    await rm(f.pointerFile);
    await symlink(other, f.pointerFile);
  }
  await expect(f.prepare()).resolves.toBe(false);
  expect(await readFile(other, 'utf8')).toBe(JSON.stringify(f.pointer));
  expect(await readdir(f.state)).toEqual(['session.json']);
});

// an intervening writer cannot be mistaken for the pinned pointer snapshot
test('does not move a pointer changed during host retirement observation', async () => {
  const f = await fixture();
  await f.seed();
  let replaced = false;
  observe.mockImplementation(async attempt => {
    // replace the observed inode but keep the same payload so digest alone would pass
    if (!replaced) {
      replaced = true;
      const original = await readFile(f.pointerFile);
      await rm(f.pointerFile);
      await writeFile(f.pointerFile, original, { mode: 0o600 });
    }
    return f.terminal(attempt, attempt.attemptId === f.prior.attemptId);
  });
  await expect(f.prepare()).resolves.toBe(false);
  expect(await readdir(f.state)).toEqual(['session.json']);
});

// a new occupant must never be overwritten during a deterministic collision
test('refuses an occupied quarantine coordinate without touching either file', async () => {
  const f = await fixture();
  await f.seed();
  const key = '2c768807-aca7-4c3e-976c-0134447ba523';
  vi.mocked(randomUUID).mockReturnValueOnce(key);
  const quarantine = join(f.state, `.rac-prepared-pointer-quarantine-${key}`);
  await mkdir(quarantine, { mode: 0o700 });
  await writeFile(join(quarantine, 'session.json'), 'unrelated', { mode: 0o600 });
  await expect(f.prepare()).resolves.toBe(false);
  expect(await readFile(join(quarantine, 'session.json'), 'utf8')).toBe('unrelated');
  expect(await readFile(f.pointerFile, 'utf8')).toBe(JSON.stringify(f.pointer));
});

// an interruption preserves proof and never turns a retry into another mutation
test.each([
  { phase: 'journal publication', after: 'os.fsync(j)\n    os.fsync(state)', locked: false, moved: false },
  { phase: 'barrier publication', after: "move_absent(staging,'barrier',state,lock)", locked: true, moved: false },
  { phase: 'pointer move', after: 'move_absent(state,pointer,staging,pointer)', locked: true, moved: true },
])('retains safe crash residue after $phase', async ({ after, locked, moved }) => {
  const f = await fixture();
  await f.seed();
  const pointer = await lstat(f.pointerFile);
  fault.after = after;
  await expect(f.prepare()).rejects.toBeInstanceOf(StockOmxPreparedPointerRecoveryRequired);
  fault.after = '';
  const names = await readdir(f.state);
  expect(names).toContain('.rac-prepared-pointer-recovery.json');
  expect(names.includes('session.json.lock')).toBe(locked);
  expect(names.includes('session.json')).toBe(!moved);
  const stage = names.find(name => name.startsWith('.rac-prepared-pointer-stage-'));
  expect(stage).toBeDefined();
  const location = moved ? join(f.state, stage!, 'session.json') : f.pointerFile;
  expect((await lstat(location)).ino).toBe(pointer.ino);
  expect(await readFile(location, 'utf8')).toBe(JSON.stringify(f.pointer));
  await expect(f.prepare()).rejects.toBeInstanceOf(StockOmxPreparedPointerRecoveryRequired);
  expect(await readdir(f.state)).toEqual(names);
});

// stale launch authority and crash residue refuse without modifying user files
test('rejects a changed claim and retains divergent journal residue', async () => {
  const f = await fixture();
  await f.seed();
  await expect(f.prepare({ ...f.row, claimedBy: 'another-claim' })).resolves.toBe(false);
  const journal = join(f.state, '.rac-prepared-pointer-recovery.json');
  await writeFile(journal, '{}', { mode: 0o600 });
  await expect(f.prepare()).rejects.toBeInstanceOf(StockOmxPreparedPointerRecoveryRequired);
  expect(await readFile(journal, 'utf8')).toBe('{}');
  expect(await readFile(f.pointerFile, 'utf8')).toBe(JSON.stringify(f.pointer));
});

// unlike a pathname, the child descriptor retains the exact kernel lease beyond parent close
test('keeps the controller locked while a child holds the inherited descriptor', async () => {
  const f = await fixture();
  const release = await acquireStockOmxAttemptController(f.successor);
  expect(release).toBeDefined();
  cleanup.push(release!);
  // this disposable child pauses while holding the real inherited open file description
  const child = spawn('/usr/bin/python3', ['-I', '-c', "import fcntl,sys;fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB);print('ready',flush=True);sys.stdin.buffer.read()"], {
    stdio: ['pipe', 'pipe', 'ignore', release!.descriptor],
  });
  const closed = once(child, 'close');
  try {
    expect(String((await once(child.stdout!, 'data'))[0]).trim()).toBe('ready');
    await expect(f.prepare()).resolves.toBe(false);
    await release!();
    await expect(acquireStockOmxAttemptController(f.successor)).resolves.toBeUndefined();
    await expect(f.prepare()).resolves.toBe(false);
  } finally {
    child.stdin!.end();
    await closed;
  }
  await expect(f.prepare()).resolves.toBe(true);
});

// the host cannot consume a selection whose exact persisted generation has changed
test('refuses a durable claim changed during archived owner observation', async () => {
  const f = await fixture();
  await f.seed();
  observe.mockImplementation(async attempt => {
    // a stale selection cannot use an earlier generation to move a pointer
    await f.persist({ ...f.row, generation: f.row.generation + 1 });
    return f.terminal(attempt, attempt.attemptId === f.prior.attemptId);
  });
  await expect(f.prepare()).resolves.toBe(false);
  expect(await readdir(f.state)).toEqual(['session.json']);
});
