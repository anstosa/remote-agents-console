import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, test, vi } from 'vitest';
import type { StockOmxActiveContainment, StockOmxContainmentProcess, StockOmxPreparedContainment } from '../src/transports/stock-omx-containment.js';
import type { StockOmxConversationRecord } from '../src/transports/stock-omx-conversation-store.js';
import { acquireStockOmxAttemptController, readStockOmxLaunchAttemptEvidence, reserveStockOmxLaunchAttempt, type StockOmxLaunchAttempt } from '../src/transports/stock-omx-launch-attempt.js';
import { captureStockOmxVerifiedProcessExitReceipt, observeStockOmxTerminalLaunchAttempt, stockOmxActiveContainmentDigest, type StockOmxOwnerReceipt, type StockOmxVerifiedProcessExitReceipt } from '../src/transports/stock-omx-owner.js';
import { prepareStockOmxPointerForLaunch, stockOmxPreparedPointerSelection, StockOmxPreparedPointerRecoveryRequired } from '../src/transports/stock-omx-prepared-pointer.js';

// synthesize terminal host observations and retain real store decoders
vi.mock('../src/transports/stock-omx-owner.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/transports/stock-omx-owner.js')>(),
  observeStockOmxTerminalLaunchAttempt: vi.fn(), captureStockOmxVerifiedProcessExitReceipt: vi.fn()
}));

// substitute durable evidence only for the selected old-boot attempt fixtures
vi.mock('../src/transports/stock-omx-launch-attempt.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/transports/stock-omx-launch-attempt.js')>();
  return { ...actual, readStockOmxLaunchAttemptEvidence: vi.fn(actual.readStockOmxLaunchAttemptEvidence) };
});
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
const captureExit = vi.mocked(captureStockOmxVerifiedProcessExitReceipt);
const readAttempt = vi.mocked(readStockOmxLaunchAttemptEvidence);
const readRealAttempt = readAttempt.getMockImplementation()!;
const cleanup: Array<() => Promise<void>> = [];
const installedWrapper = process.env.RAC_TEST_STOCK_OMX_WRAPPER;

// model the store coordinates published with an exact contained claim
function claimRecord(row: StockOmxConversationRecord, attempt: StockOmxLaunchAttempt, generation: number): StockOmxConversationRecord {
  return { ...row, generation, claimedBy: attempt.claimId, launchAttempt: attempt,
    launchClaim: { reservationId: row.reservationId, generation } };
}

// release the controller and remove only isolated fixture paths
afterEach(async () => {
  observe.mockReset();
  captureExit.mockReset();
  readAttempt.mockReset().mockImplementation(readRealAttempt);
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
  const reservationId = `reservation-${randomUUID()}`;
  const row: StockOmxConversationRecord = {
    schema: 'rac-stock-omx-conversation/v1', reservationId, rootId, rootPath,
    rootIdentity: { device: String(identity.dev), inode: String(identity.ino), uid: Number(identity.uid) },
    generation: 4, phase: 'prepared', operation: 'cold-resume', owner: null,
    threadId: '019b0053-f4c5-7e19-8000-000000000004', retirement: null, forkSource: null, archivedOwners: [],
    claimedBy: successor.claimId, launchAttempt: successor, launchClaim: { reservationId, generation: 4 },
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
  const terminal = (attempt: StockOmxLaunchAttempt, match: boolean, processBootId = bootId) => {
    // fixture host pids are outside linux's process id allocation range
    const process = (pid: number, namespacePid: number, birth: string, parentPid: number, namespace: string): StockOmxContainmentProcess => ({
      pid, namespacePid, startTime: birth, bootId: processBootId, uid, parentPid, processGroupId: pid, sessionId: pid,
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
  return { row, workspace, state, pointerFile, historyFile, pointer, prior, later, successor, terminal, seed, persist, prepare, wrapper };
}

// seed a reconciled pointer owned by a crashed committed namespace
async function committedFixture(processBootId?: string) {
  const f = await fixture();
  const { snapshot } = f.terminal(f.prior, true, processBootId);
  const active = { ...snapshot.active, wrapper: { ...snapshot.active.wrapper, namespacePid: 2 } };
  const wrapper = { pid: active.wrapper.pid, startTime: active.wrapper.startTime, bootId: active.wrapper.bootId, uid: active.wrapper.uid };
  const child = { ...wrapper, pid: wrapper.pid + 1, startTime: '10004' };
  const threadId = f.row.threadId!;
  // record the distinct host and namespace coordinates
  const mapping = (process: typeof wrapper, innerPid: number) => ({
    hostPid: process.pid, startTime: process.startTime, bootId: process.bootId, uid: process.uid,
    namespacePids: [process.pid, innerPid], namespacePid: innerPid, pidNamespace: active.prepared.pidNamespace
  });
  const owner: StockOmxOwnerReceipt = {
    schema: 'rac-stock-omx-owner-evidence/v1', ownerId: f.pointer.session_id, threadId, turnId: 'activation-turn',
    wrapper, child, lineageToken: f.pointer.launch_lineage_token, history: { startIndex: 0, reconciledIndex: 1 },
    containment: { schema: 'rac-stock-omx-owner-containment/v1', attempt: f.prior, active,
      wrapper: mapping(wrapper, active.wrapper.namespacePid), child: mapping(child, 4) }
  };
  const recordGeneration = f.row.generation - 1;
  const row: StockOmxConversationRecord = { ...f.row, retiredPreparations: undefined, archivedOwners: [{
    recordGeneration, owner, launchAttempt: f.prior, containmentDigest: stockOmxActiveContainmentDigest(active),
    retirement: { schema: 'rac-stock-omx-retirement-proof/v1', proofId: `retirement-${randomUUID()}`,
      rootId: f.row.rootId, threadId, recordGeneration, ownerId: owner.ownerId, wrapper, child,
      basis: 'verified-process-exit', retiredAt: '2026-12-22T06:00:00.000Z' }
  }] };
  const reconciled = { native_session_id: threadId, pid: 4, process_identity: { platform: 'linux', birth: child.startTime } };
  await f.persist(row);
  await f.seed(reconciled);
  const lifecycle = [
    { event: 'session_start', session_id: owner.ownerId, pid: active.wrapper.namespacePid, timestamp: f.pointer.started_at },
    { event: 'session_start_reconciled', session_id: owner.ownerId, native_session_id: threadId, pid: 4, timestamp: '2026-12-22T05:00:01.000Z' }
  ];
  await writeFile(f.historyFile, `${lifecycle.map(event => JSON.stringify(event)).join('\n')}\n`);
  const sidecarRoot = join(f.state, 'sessions', threadId);
  await mkdir(sidecarRoot, { mode: 0o700, recursive: true });
  const sidecar = join(sidecarRoot, 'session-owner.json');
  await writeFile(sidecar, JSON.stringify({ ...f.pointer, ...reconciled, session_id: threadId,
    launch_lineage_token: null, state_root: sidecarRoot }), { mode: 0o600 });
  // return the same file identities that the native exit verifier freezes
  const identify = async (path: string) => {
    const { dev, ino, uid, mode } = await lstat(path, { bigint: true });
    return { device: String(dev), inode: String(ino), uid: Number(uid), mode: Number(mode), kind: 'file' as const };
  };
  const exit: StockOmxVerifiedProcessExitReceipt = {
    schema: 'rac-stock-omx-verified-process-exit/v1', ownerId: owner.ownerId, threadId,
    rootPath: row.rootPath, rootIdentity: row.rootIdentity, history: owner.history,
    pointer: await identify(f.pointerFile), sidecar: await identify(sidecar),
    wrapper: { expected: wrapper, state: 'absent' }, child: { expected: child, state: 'absent' },
    census: { state: 'ambiguous', expectedBootId: wrapper.bootId, sessionId: wrapper.pid, processGroupId: wrapper.pid },
    containment: { attempt: f.prior, gate: 'started', active, monitorState: 'absent', namespaceInitState: 'absent', terminal: snapshot.terminal }
  };
  captureExit.mockResolvedValue(exit);
  return { ...f, row, owner, sidecar, exit, snapshot: { ...snapshot, active } };
}

// retry a successor after a committed contained writer crashes
test('quarantines the verified archived committed pointer and preserves native history', async () => {
  const f = await committedFixture();
  const [pointer, sidecar, history] = await Promise.all([f.pointerFile, f.sidecar, f.historyFile].map(file => readFile(file, 'utf8')));
  const { ino } = await lstat(f.pointerFile);
  await expect(f.prepare(f.row)).resolves.toBe(true);
  expect(captureExit).toHaveBeenCalledWith({ receipt: f.owner, rootPath: f.row.rootPath,
    rootIdentity: f.row.rootIdentity, stateRoot: f.state, workspace: f.workspace, uid: f.row.rootIdentity.uid });
  const [archive] = (await readdir(f.state)).filter(name => name.startsWith('.rac-prepared-pointer-quarantine-'));
  expect(await readFile(join(f.state, archive!, 'session.json'), 'utf8')).toBe(pointer);
  expect((await lstat(join(f.state, archive!, 'session.json'))).ino).toBe(ino);
  await expect(lstat(f.pointerFile)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(f.sidecar, 'utf8')).toBe(sidecar);
  expect(await readFile(f.historyFile, 'utf8')).toBe(history);
});

// boot recovery must preserve the original padded log bytes through quarantine
test.each(['zero-filled tail', 'native append after padding'] as const)('recovers the exact previous-boot pointer with %s', async layout => {
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const oldBootId = randomUUID();
  const f = await committedFixture(oldBootId);
  // retain a separate archive from the same old boot
  const { snapshot: older } = f.terminal(f.later, false, oldBootId);
  const row = { ...f.row, retiredPreparations: [{ attempt: f.later, basis: 'contained-exit' as const }] };
  await f.persist(row);
  await appendFile(f.historyFile, Buffer.alloc(235));
  // a complete successor row remains visible after the filesystem padding
  if (layout === 'native append after padding') await appendFile(f.historyFile, '{"event":"unrelated"}\n');
  const history = await readFile(f.historyFile);
  readAttempt.mockImplementation(async attempt => {
    // simulate old active receipts without an orderly process exit record
    if (attempt.attemptId === f.prior.attemptId) return { ...f.snapshot, terminal: undefined };
    if (attempt.attemptId === f.later.attemptId) return { ...older, terminal: undefined };
    return await readRealAttempt(attempt);
  });
  captureExit.mockResolvedValue({ ...f.exit, containment: undefined, census: { ...f.exit.census, state: 'boot-changed', currentBootId: bootId } });
  await expect(f.prepare(row)).resolves.toBe(true);
  await expect(lstat(f.pointerFile)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(f.historyFile)).toEqual(history);
  expect(observe).not.toHaveBeenCalled();
});

// a boot change does not authorize a mismatched active receipt or malformed row
test.each(['mixed boots', 'changed active receipt', 'malformed padded row'] as const)('refuses previous-boot pointer recovery with %s', async damage => {
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const f = await committedFixture(randomUUID());
  const active = f.snapshot.active;
  // same-boot observation cannot substitute for altered old-boot evidence
  observe.mockRejectedValue(new Error('unresolved namespace'));
  captureExit.mockResolvedValue({ ...f.exit, containment: undefined, census: { ...f.exit.census, state: 'boot-changed', currentBootId: bootId } });
  readAttempt.mockImplementation(async attempt => {
    // swap only the retained predecessor evidence
    if (attempt.attemptId !== f.prior.attemptId) return await readRealAttempt(attempt);
    const prepared = damage === 'mixed boots' ? { ...active.prepared, monitor: { ...active.prepared.monitor, bootId } } : active.prepared;
    const wrapper = damage === 'changed active receipt' ? { ...active.wrapper, startTime: '99999' } : active.wrapper;
    return { ...f.snapshot, terminal: undefined, prepared, active: { ...active, prepared, wrapper } };
  });
  // leave nonzero corruption in place and retain the original pointer
  if (damage === 'malformed padded row') await appendFile(f.historyFile, '\0{bad}\n');
  const pointer = await readFile(f.pointerFile);
  await expect(f.prepare(f.row)).resolves.toBe(false);
  expect(await readFile(f.pointerFile)).toEqual(pointer);
});

// retirement metadata alone cannot authorize a committed pointer move
test.each(['unverified exit', 'foreign inode', 'missing containment', 'sidecar race', 'history race'] as const)('refuses committed pointer recovery with %s', async scenario => {
  const f = await committedFixture();
  const archived = await readFile(f.pointerFile, 'utf8');
  // vary the fresh observation or one file frozen before that observation
  captureExit.mockImplementation(async () => {
    // refuse an unresolved exact host exit
    if (scenario === 'unverified exit') throw new Error('exit not proved');
    // the receipt must identify the pointer inode before capture
    if (scenario === 'foreign inode') return { ...f.exit, pointer: { ...f.exit.pointer!, inode: '0' } };
    // a generic process census does not bind the contained namespace
    if (scenario === 'missing containment') return { ...f.exit, containment: undefined };
    // keep the file inode while changing its bytes during recapture
    if (scenario === 'sidecar race') await appendFile(f.sidecar, '\n');
    else await appendFile(f.historyFile, '{"event":"late-write"}\n');
    return f.exit;
  });
  await expect(f.prepare(f.row)).resolves.toBe(false);
  expect(captureExit).toHaveBeenCalledOnce();
  expect(await readFile(f.pointerFile, 'utf8')).toBe(archived);
  expect(await readdir(f.state)).toEqual(['session.json', 'sessions']);
});

// seed an abandoned reconciliation after its attempt's prior pointer quarantine
async function preparedReconciliationFixture() {
  const f = await fixture();
  const origin = await reserveStockOmxLaunchAttempt(f.prior.baseDirectory, {
    agentId: 'root-wrapper', holderDirectory: dirname(f.prior.endpoint.socket), stateRoot: f.state
  });
  // use the real first-claim helper to record an initially empty slot
  const initial = claimRecord({ ...f.row, retiredPreparations: undefined }, origin, 2);
  await f.persist(initial);
  await expect(prepareStockOmxPointerForLaunch(stockOmxPreparedPointerSelection(initial), f.workspace, origin, f.wrapper)).resolves.toBe(true);
  const row: StockOmxConversationRecord = { ...f.row, retiredPreparations: [
    { attempt: origin, basis: 'contained-exit', launchClaim: initial.launchClaim },
    { attempt: f.prior, basis: 'contained-exit', launchClaim: { reservationId: f.row.reservationId, generation: f.row.generation - 1 } }
  ] };
  await f.persist(row);
  const threadId = row.threadId!;
  const child = { native_session_id: threadId, pid: 27, process_identity: { platform: 'linux', birth: '10004' } };
  const reconciliation = { event: 'session_start_reconciled', session_id: f.pointer.session_id,
    native_session_id: threadId, pid: child.pid, timestamp: '2026-12-22T05:00:01.000Z', effective_cwd: f.workspace };
  await f.seed(child, reconciliation);
  const namespace = join(f.state, 'sessions', threadId);
  await mkdir(namespace, { recursive: true, mode: 0o700 });
  const sidecar = join(namespace, 'session-owner.json');
  const nativeOwner = { ...f.pointer, ...child, session_id: threadId, state_root: namespace, launch_lineage_token: null,
    started_at: reconciliation.timestamp };
  await writeFile(sidecar, JSON.stringify(nativeOwner), { mode: 0o600 });
  const key = randomUUID();
  const archive = `.rac-prepared-pointer-quarantine-${key}`;
  const directory = join(f.state, archive);
  await mkdir(directory, { mode: 0o700 });
  // retain an original pointer and the exact attempt that cleared its slot
  const priorPointer = JSON.stringify({ ...f.pointer, session_id: 'prior-wrapper' });
  const archivedPointer = join(directory, 'session.json');
  await writeFile(archivedPointer, priorPointer, { mode: 0o600 });
  const identity = async (path: string) => {
    const st = await lstat(path, { bigint: true });
    return { device: String(st.dev), inode: String(st.ino), uid: Number(st.uid) };
  };
  const pointerStat = await lstat(archivedPointer, { bigint: true });
  const receipt = join(directory, 'receipt.json');
  await writeFile(receipt, JSON.stringify({ schema: 'rac-stock-omx-prepared-pointer-recovery/v1', root: row.rootIdentity,
    state: await identity(f.state), omx: await identity(dirname(f.state)), rootId: row.rootId, reservationId: row.reservationId,
    generation: row.generation - 1, claimId: f.prior.claimId, attemptId: f.prior.attemptId, priorAttemptId: origin.attemptId,
    staged: `.rac-prepared-pointer-stage-${key}`, archive, stagingIdentity: await identity(directory),
    pointer: { file: { ...await identity(archivedPointer), links: 1, mode: 0o600, size: Number(pointerStat.size), modified: String(pointerStat.mtimeNs) },
      bytes: createHash('sha256').update(priorPointer).digest('hex'), wrapperPid: f.pointer.pid, birth: f.pointer.process_identity.birth }
  }), { mode: 0o600 });
  // model a namespace observed terminal after a controller crash left no terminal file
  observe.mockImplementation(async attempt => {
    const evidence = f.terminal(attempt, true);
    return { ...evidence, snapshot: { ...evidence.snapshot, terminal: undefined } };
  });
  return { ...f, row, child, reconciliation, sidecar, nativeOwner, receipt, archive };
}

// quarantine only the retired preparation named by the previous completed move
test('quarantines a reconciled pointer after its uncommitted namespace exits', async () => {
  const f = await preparedReconciliationFixture();
  const pointer = await readFile(f.pointerFile, 'utf8');
  await expect(f.prepare(f.row)).resolves.toBe(true);
  expect(captureExit).not.toHaveBeenCalled();
  const next = (await readdir(f.state)).find(name => name.startsWith('.rac-prepared-pointer-quarantine-') && name !== f.archive);
  expect(await readFile(join(f.state, next!, 'session.json'), 'utf8')).toBe(pointer);
  expect(await readFile(f.sidecar, 'utf8')).toBe(JSON.stringify(f.nativeOwner));
});

// keep both completed clears while retrying the latest interrupted resume
test.each(['linked', 'wrapper first', 'wrapper missing ancestor', 'competing', 'same generation', 'revoked latest', 'missing ancestor', 'changed prefix', 'ancestor race'] as const)('recovers successive failed resumes only with exact predecessor evidence (%s)', async scenario => {
  const f = await preparedReconciliationFixture();
  const firstSuccessor = claimRecord(f.row, f.successor, f.row.generation + 1);
  await f.persist(firstSuccessor);
  // a failed wrapper may leave its original unreconciled pointer
  if (scenario === 'wrapper first' || scenario === 'wrapper missing ancestor') {
    await f.seed();
    observe.mockImplementation(async attempt => f.terminal(attempt, attempt.attemptId === f.prior.attemptId));
  }
  await expect(f.prepare(firstSuccessor)).resolves.toBe(true);
  const archives = (await readdir(f.state)).filter(name => name.startsWith('.rac-prepared-pointer-quarantine-'));
  expect(archives).toHaveLength(2);
  const nextReceipt = join(f.state, archives.find(name => name !== f.archive)!, 'receipt.json');

  // model the next contained writer reconciling and exiting before owner publication
  const row = claimRecord({ ...firstSuccessor, retiredPreparations: [...firstSuccessor.retiredPreparations!,
    { attempt: f.successor, basis: scenario === 'revoked latest' ? 'revoked-before-start' : 'contained-exit',
      launchClaim: firstSuccessor.launchClaim }] }, f.later, firstSuccessor.generation + 2);
  await f.persist(row);
  const child = { ...f.child, process_identity: { platform: 'linux', birth: '11104' } };
  const current = { ...f.pointer, ...child, session_id: 'second-wrapper-session', launch_lineage_token: randomUUID(), started_at: '2026-12-22T05:00:02.000Z' };
  const reconciled = { ...f.reconciliation, session_id: current.session_id, timestamp: '2026-12-22T05:00:03.000Z' };
  await writeFile(f.pointerFile, JSON.stringify(current), { mode: 0o600 });
  await writeFile(f.sidecar, JSON.stringify({ ...f.nativeOwner, ...child, started_at: reconciled.timestamp }));
  await appendFile(f.historyFile, `${JSON.stringify({ event: 'session_start', session_id: current.session_id, timestamp: current.started_at, pid: f.pointer.pid })}\n${JSON.stringify(reconciled)}\n`);
  observe.mockImplementation(async attempt => f.terminal(attempt, attempt.attemptId === f.prior.attemptId));

  // a complete-looking receipt from a competing claim cannot select the slot
  if (scenario === 'competing') {
    const competing = JSON.parse(await readFile(nextReceipt, 'utf8'));
    delete competing.pointer.predecessor;
    await writeFile(nextReceipt, JSON.stringify(competing));
  }
  // tied durable generations cannot disambiguate completed moves
  if (scenario === 'same generation') {
    const competing = JSON.parse(await readFile(f.receipt, 'utf8'));
    await writeFile(f.receipt, JSON.stringify({ ...competing, generation: firstSuccessor.generation }));
  }
  // a stored prefix digest must account for every preceding receipt
  if (scenario === 'changed prefix') {
    const changed = JSON.parse(await readFile(nextReceipt, 'utf8'));
    await writeFile(nextReceipt, JSON.stringify({ ...changed, pointer: { ...changed.pointer, predecessorChain: '0'.repeat(64) } }));
  }
  const retainedFiles = archives.flatMap(archive => ['session.json', 'receipt.json'].map(name => join(f.state, archive, name)));
  const retained = await Promise.all(retainedFiles.map(path => readFile(path, 'utf8')));
  const detached = join(f.state, 'detached-archive');
  // retain the removed archive while simulating its absence before any inspection
  if (scenario === 'missing ancestor' || scenario === 'wrapper missing ancestor') await rename(join(f.state, f.archive), detached);
  // reject a changed chain even when the final receipt still matches
  if (scenario === 'ancestor race') observe.mockImplementationOnce(async attempt => {
    await rename(join(f.state, f.archive), detached);
    return f.terminal(attempt, true);
  });
  const result = await prepareStockOmxPointerForLaunch(stockOmxPreparedPointerSelection(row), f.workspace, f.later, f.wrapper);
  const finalArchives = (await readdir(f.state)).filter(name => name.startsWith('.rac-prepared-pointer-quarantine-'));
  const missingAncestor = scenario === 'missing ancestor' || scenario === 'wrapper missing ancestor' || scenario === 'ancestor race';
  // failed proof leaves the current slot and all prior receipts untouched
  if (scenario !== 'linked' && scenario !== 'wrapper first') {
    expect(result).toBe(false);
    expect(finalArchives).toEqual(missingAncestor ? archives.filter(name => name !== f.archive) : archives);
    expect(await readFile(f.pointerFile, 'utf8')).toBe(JSON.stringify(current));
  } else {
    expect(result).toBe(true);
    await expect(lstat(f.pointerFile)).rejects.toMatchObject({ code: 'ENOENT' });
    const finalArchive = join(f.state, finalArchives.find(name => !archives.includes(name))!);
    expect(finalArchives).toHaveLength(3);
    expect(await readFile(join(finalArchive, 'session.json'), 'utf8')).toBe(JSON.stringify(current));
    const receipt = JSON.parse(await readFile(join(finalArchive, 'receipt.json'), 'utf8'));
    expect(receipt).toMatchObject({ attemptId: f.later.attemptId, priorAttemptId: f.successor.attemptId });
  }
  const finalFiles = missingAncestor ? retainedFiles.map(path => dirname(path) === join(f.state, f.archive)
    ? join(detached, basename(path)) : path) : retainedFiles;
  expect(await Promise.all(finalFiles.map(path => readFile(path, 'utf8')))).toEqual(retained);
});

// exercise two reservations that reuse one state root and retain every prior clear
test.each(['complete', 'missing', 'mislabelled', 'changed generation', 'missing claim coordinates', 'initially empty',
  'historical generation changed', 'historical reservation changed'] as const)('scopes a wrapper retry to its reservation (%s)', async scenario => {
  const f = await committedFixture();
  const origin = await reserveStockOmxLaunchAttempt(f.prior.baseDirectory, {
    agentId: 'earlier-wrapper', holderDirectory: dirname(f.prior.endpoint.socket), stateRoot: f.state
  });
  const retry = await reserveStockOmxLaunchAttempt(f.prior.baseDirectory, {
    agentId: 'current-retry', holderDirectory: dirname(f.prior.endpoint.socket), stateRoot: f.state
  });
  const parked = join(f.row.rootPath, 'committed-pointer-fixture');
  const committedHistory = await readFile(f.historyFile, 'utf8');
  await rename(f.pointerFile, parked);
  const first = claimRecord({ ...f.row, reservationId: `reservation-${randomUUID()}`, archivedOwners: [] }, origin, 2);
  // select and persist the same claim the helper must verify
  const prepare = async (row: StockOmxConversationRecord, attempt: StockOmxLaunchAttempt) => {
    await f.persist(row);
    return prepareStockOmxPointerForLaunch(stockOmxPreparedPointerSelection(row), f.workspace, attempt, f.wrapper);
  };
  // only the selected retired wrapper matches this provisional pointer
  const seedWrapper = async (sessionId: string, attempt: StockOmxLaunchAttempt) => {
    const point = { ...f.pointer, session_id: sessionId };
    await writeFile(f.pointerFile, JSON.stringify(point), { mode: 0o600 });
    await appendFile(f.historyFile, `${JSON.stringify({ event: 'session_start', session_id: sessionId, pid: point.pid, timestamp: point.started_at })}\n`);
    observe.mockImplementation(async candidate => f.terminal(candidate, candidate.attemptId === attempt.attemptId));
    return JSON.stringify(point);
  };
  // list only completed quarantines in the fixture state root
  const archives = async () => (await readdir(f.state)).filter(name => name.startsWith('.rac-prepared-pointer-quarantine-'));
  // capture both files from a completed archive or a detached fixture
  const archiveBytes = async (directory: string) => Promise.all(['session.json', 'receipt.json'].map(name => readFile(join(directory, name), 'utf8')));

  await expect(prepare(first, origin)).resolves.toBe(true);
  await seedWrapper('earlier-unreconciled', origin);
  const failed = claimRecord({ ...first, retiredPreparations: [{ attempt: origin, basis: 'contained-exit',
    launchClaim: first.launchClaim }] }, f.later, 4);
  await expect(prepare(failed, f.later)).resolves.toBe(true);
  const [retiredArchive] = await archives();
  // the eventual committed owner also clears a distinct earlier wrapper
  await seedWrapper('earlier-retry-unreconciled', f.later);
  const eventual = claimRecord({ ...failed, retiredPreparations: [...failed.retiredPreparations!,
    { attempt: f.later, basis: 'contained-exit', launchClaim: failed.launchClaim }] }, f.prior, 6);
  await expect(prepare(eventual, f.prior)).resolves.toBe(true);
  const earlierArchives = await archives();
  expect(earlierArchives).toHaveLength(2);
  const committedArchive = earlierArchives.find(name => name !== retiredArchive)!;
  // keep both historical archives in the selected root for the later reservation
  const readEarlier = async () => Promise.all(earlierArchives.map(name => archiveBytes(join(f.state, name))));
  const earlierBytes = await readEarlier();

  const historicalEdit = scenario === 'historical generation changed' ? { generation: 5 }
    : scenario === 'historical reservation changed' ? { reservationId: `reservation-${randomUUID()}` } : undefined;
  const initiallyEmpty = scenario === 'initially empty' || historicalEdit !== undefined;
  // the cleanly closed owner can leave no pointer for its successor
  if (!initiallyEmpty) await rename(parked, f.pointerFile);
  await writeFile(f.historyFile, committedHistory);
  const owner = f.row.archivedOwners[0]!;
  const current = claimRecord({ ...f.row,
    archivedOwners: [{ ...owner, recordGeneration: 7, retirement: { ...owner.retirement, recordGeneration: 7 },
      launchClaim: eventual.launchClaim }], retiredPreparations: eventual.retiredPreparations }, f.successor, 9);
  await expect(prepare(current, f.successor)).resolves.toBe(true);
  const next = claimRecord({ ...current, retiredPreparations: [...current.retiredPreparations!,
    { attempt: f.successor, basis: 'contained-exit',
      ...(scenario === 'missing claim coordinates' ? {} : { launchClaim: current.launchClaim }) }] }, retry, 11);
  // a historical archive cannot prevent recording a genuinely empty current slot
  if (initiallyEmpty) {
    const originFile = join(current.rootPath, `.rac-prepared-pointer-origin-${current.reservationId}.json`);
    const originBytes = await readFile(originFile, 'utf8');
    expect(JSON.parse(originBytes)).toMatchObject({ attemptId: f.successor.attemptId, generation: 9, empty: true });
    // change historical evidence only after the exact current empty origin is durable
    if (historicalEdit !== undefined) {
      const receiptFile = join(f.state, committedArchive, 'receipt.json');
      const original = JSON.parse(await readFile(receiptFile, 'utf8'));
      expect(original).toMatchObject({ attemptId: f.prior.attemptId, generation: 6, reservationId: first.reservationId });
      await writeFile(receiptFile, JSON.stringify({ ...original, ...historicalEdit }));
    }
    const retained = await readEarlier();
    const pending = await seedWrapper('current-unreconciled', f.successor);
    await expect(prepare(next, retry)).resolves.toBe(historicalEdit === undefined);
    // refuse the altered historical archive without rewriting the slot or evidence
    if (historicalEdit !== undefined) {
      expect(await readFile(f.pointerFile, 'utf8')).toBe(pending);
      expect((await archives()).sort()).toEqual([...earlierArchives].sort());
    } else {
      const completed = await archives();
      expect(completed).toHaveLength(3);
      const added = completed.find(name => !earlierArchives.includes(name))!;
      const [archivedPointer, archivedReceipt] = await archiveBytes(join(f.state, added));
      expect(archivedPointer).toBe(pending);
      const record = JSON.parse(archivedReceipt!);
      expect(record).toMatchObject({ reservationId: current.reservationId, priorAttemptId: f.successor.attemptId });
      expect(record.pointer).not.toHaveProperty('predecessor');
      await expect(lstat(f.pointerFile)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(await readEarlier()).toEqual(retained);
    expect(await readFile(originFile, 'utf8')).toBe(originBytes);
    return;
  }
  const currentArchive = (await archives()).find(name => !earlierArchives.includes(name))!;
  const currentDirectory = join(f.state, currentArchive);
  const detached = join(f.state, 'detached-current-archive');
  const [settledPointer, receipt] = await archiveBytes(currentDirectory);
  // refuse both a plausible current generation and a plausible historical label
  const edited = scenario === 'changed generation' ? { generation: 10 }
    : scenario === 'mislabelled' ? { reservationId: first.reservationId, generation: failed.generation } : undefined;
  const expectedReceipt = edited === undefined ? receipt : JSON.stringify({ ...JSON.parse(receipt!), ...edited });
  // retain the edited fixture bytes through the refusal
  if (edited !== undefined) await writeFile(join(currentDirectory, 'receipt.json'), expectedReceipt!);
  // retain the evidence while simulating loss before the first snapshot
  if (scenario === 'missing') await rename(currentDirectory, detached);

  const pending = await seedWrapper('current-unreconciled', f.successor);
  await expect(prepare(next, retry)).resolves.toBe(scenario === 'complete');
  // recovery extends the current prefix or preserves its live slot on refusal
  if (scenario === 'complete') {
    const completed = await archives();
    expect(completed).toHaveLength(4);
    const added = completed.find(name => !earlierArchives.includes(name) && name !== currentArchive)!;
    const [archivedPointer, archivedReceipt] = await archiveBytes(join(f.state, added));
    expect(archivedPointer).toBe(pending);
    expect(JSON.parse(archivedReceipt!)).toMatchObject({ reservationId: current.reservationId, priorAttemptId: f.successor.attemptId,
      pointer: { predecessor: { directory: currentArchive } } });
    await expect(lstat(f.pointerFile)).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    expect(await readFile(f.pointerFile, 'utf8')).toBe(pending);
    expect((await archives()).sort()).toEqual((scenario === 'missing' ? [...earlierArchives] : [...earlierArchives, currentArchive]).sort());
  }
  expect(await readEarlier()).toEqual(earlierBytes);
  expect(await archiveBytes(scenario === 'missing' ? detached : currentDirectory)).toEqual([settledPointer, expectedReceipt]);
});

// refuse any missing binding or changed evidence for a reconciled preparation
test.each(['foreign thread', 'older child birth', 'foreign reconciliation', 'changed sidecar', 'missing receipt', 'missing origin',
  'live namespace', 'history race', 'receipt race'] as const)('refuses a reconciled preparation with %s', async scenario => {
  const f = await preparedReconciliationFixture();
  // change the pointer's thread without changing the authoritative root
  if (scenario === 'foreign thread') await f.seed({ ...f.child, native_session_id: '019b0053-f4c5-7e19-8000-000000000005' }, f.reconciliation);
  // give both files a consistent birth that predates the wrapper
  if (scenario === 'older child birth') {
    const process_identity = { platform: 'linux', birth: '10002' };
    await f.seed({ ...f.child, process_identity }, f.reconciliation);
    await writeFile(f.sidecar, JSON.stringify({ ...f.nativeOwner, process_identity }));
  }
  // reject a different child in either part of the native lifecycle
  if (scenario === 'foreign reconciliation') await f.seed(f.child, { ...f.reconciliation, pid: 28 });
  if (scenario === 'changed sidecar') await writeFile(f.sidecar, JSON.stringify({ ...f.nativeOwner, pid: 28 }));
  // no archived journal means the attempt's pointer provenance is unknown
  if (scenario === 'missing receipt') await rm(f.receipt);
  // a wrapper archive cannot claim to be the first clear without an empty observation
  if (scenario === 'missing origin') await rm(join(f.row.rootPath, `.rac-prepared-pointer-origin-${f.row.reservationId}.json`));
  // an unresolved live namespace cannot provide retirement authority
  if (scenario === 'live namespace') observe.mockRejectedValue(new Error('namespace remains alive'));
  // mutate frozen evidence during host retirement observation
  if (scenario === 'history race' || scenario === 'receipt race') observe.mockImplementationOnce(async attempt => {
    await appendFile(scenario === 'history race' ? f.historyFile : f.receipt,
      scenario === 'history race' ? '{"event":"late-write"}\n' : '\n');
    return f.terminal(attempt, true);
  });
  const pointer = await readFile(f.pointerFile, 'utf8');
  await expect(f.prepare(f.row)).resolves.toBe(false);
  expect(await readFile(f.pointerFile, 'utf8')).toBe(pointer);
  expect(await readdir(f.state)).toEqual([f.archive, 'session.json', 'sessions']);
});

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
