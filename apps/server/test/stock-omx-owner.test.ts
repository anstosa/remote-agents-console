import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { expect, test } from 'vitest';
import type { NativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import { prepareStockOmxContainment } from '../src/transports/stock-omx-containment.js';
import { persistStockOmxContainedHolderRoute, reserveStockOmxLaunchAttempt } from '../src/transports/stock-omx-launch-attempt.js';
import {
  captureStockOmxExitedOwnerObservation,
  captureStockOmxOwnerBaseline,
  captureStockOmxOwnerObservation,
  captureStockOmxRetainedOwnerObservation,
  decodeStockOmxOwnerReceipt,
  decodeStockOmxVerifiedProcessExitReceipt,
  isStockOmxOwnerReceipt,
  observeStockOmxTerminalLaunchAttempt,
  retireStockOmxStartedLaunchAttempt,
  stockOmxActiveContainmentDigest,
  stockOmxHistoryBaseline,
  verifyStockOmxExitedOwnerEvidence,
  verifyStockOmxOwnerEvidence,
  verifyStockOmxRetainedOwnerEvidence,
  type StockOmxActivationReceipt,
  type StockOmxExitedOwnerExpectation,
  type StockOmxExitedOwnerObservation,
  type StockOmxOwnerExpectation,
  type StockOmxOwnerObservation,
  type StockOmxOwnerReceipt,
  type StockOmxSessionState,
} from '../src/transports/stock-omx-owner.js';

// read one linux process birth for public state fixtures
async function processBirth(pid: number): Promise<string> {
  const raw = await readFile(`/proc/${pid}/stat`, 'ascii');
  return raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/u)[19]!;
}

// launch the same isolated wrapper-session and direct native-child shape used by the holder
async function isolatedProcessPair(workspace: string): Promise<Readonly<{
  wrapper: ReturnType<typeof spawn>;
  childPid: number;
}>> {
  const program = [
    "const {spawn}=require('node:child_process')",
    "const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})",
    "child.once('spawn',()=>process.stdout.write(String(child.pid)+'\\n'))",
    "process.on('SIGTERM',()=>{child.once('close',()=>process.exit(0));child.kill('SIGTERM')})",
    'setInterval(()=>{},1000)',
  ].join(';');
  const wrapper = spawn(process.execPath, ['-e', program], {
    cwd: workspace, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  await once(wrapper, 'spawn');
  const [output] = await once(wrapper.stdout!, 'data') as [Buffer];
  const childPid = Number(output.toString('ascii').trim());
  // the fixture must expose one real direct child before evidence capture
  if (!Number.isSafeInteger(childPid) || childPid <= 1) throw new Error('isolated fixture child is invalid');
  return { wrapper, childPid };
}

// write one exact private json file
async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value) + '\n', { mode: 0o600 });
  await chmod(path, 0o600);
}

// build one public OMX session state
function state(input: Readonly<{
  sessionId: string;
  nativeId: string | null;
  lineage: string | null;
  cwd: string;
  root: string;
  startedAt: string;
  pid: number;
  birth: string;
}>): StockOmxSessionState {
  return {
    session_id: input.sessionId,
    ...(input.nativeId === null ? {} : { native_session_id: input.nativeId }),
    ...(input.lineage === null ? {} : { launch_lineage_token: input.lineage }),
    cwd: input.cwd, state_root: input.root,
    started_at: input.startedAt, pid: input.pid, platform: 'linux', identity_schema_version: 2,
    process_identity: { platform: 'linux', birth: input.birth },
  };
}

// build the independent native wire receipt
function activation(threadId: string, restored = false): StockOmxActivationReceipt {
  return {
    schema: 'rac-stock-omx-activation/v1', threadId, turnId: 'turn-1', restored,
    sessionStartCompleted: true, stopperStopped: true, terminalTurn: 'completed-empty',
    compactionItemIds: [], ordinaryPromptAdmissions: 0, operatorCallbacks: 0,
  };
}

// allocate one harmless stock-shaped containment spec under an exact disposable root
async function containmentFixture(root: string): Promise<Readonly<{
  work: string;
  stateRoot: string;
  logs: string;
  attempt: Awaited<ReturnType<typeof reserveStockOmxLaunchAttempt>>;
  spec: NativeStockOmxProcessSpec;
}>> {
  const work = join(root, 'work');
  const home = join(root, 'home');
  const codex = join(home, '.codex');
  const temporary = join(root, 'tmp');
  const attempts = join(root, 'attempts');
  const holders = join(root, 'holders');
  const stateRoot = join(root, '.omx', 'state');
  const logs = join(root, '.omx', 'logs');
  // every fixture path is private and test-owned
  for (const path of [work, home, codex, temporary, attempts, holders, stateRoot, logs]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o700);
  }
  await chmod(join(root, '.omx'), 0o700);
  const attempt = await reserveStockOmxLaunchAttempt(attempts, {
    agentId: 'owner-containment-test', holderDirectory: holders, stateRoot,
  });
  await persistStockOmxContainedHolderRoute(attempt, {
    schema: 'rac-stock-omx-contained-holder-route/v1', attemptId: attempt.attemptId,
    claimId: attempt.claimId, agentId: attempt.agentId, dataSocket: join(holders, `${attempt.agentId}.sock`),
    controlSocket: attempt.endpoint.socket, pane: '%1', tmuxSocket: join(root, 'tmux.sock'),
    generationTag: attempt.gateGeneration,
  });
  return {
    work, stateRoot, logs, attempt,
    spec: {
      program: '/usr/bin/env', args: ['/usr/bin/python3'],
      env: { HOME: home, CODEX_HOME: codex, TMPDIR: temporary },
      stockOmx: {
        omxRoot: root, stateRoot, wrapperProgram: '/usr/bin/python3', codexProgram: '/usr/bin/false',
        bootstrapStopper: {
          eventName: 'sessionStart', source: 'sessionFlags', sessionFlagGroupOrder: 0,
          matcher: 'startup|resume|clear', command: 'fixed', async: false, onFailure: 'block', timeoutSec: 10,
        },
      },
    },
  };
}

// wait for one exact test-owned file through a bounded deadline
async function waitForFixtureFile(path: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  // poll only the exact disposable path
  while (Date.now() < deadline) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  throw new Error('contained owner fixture output was not observed');
}

// build one fully frozen committed-owner crash observation for pure refusal tests
function exitedOwnerFixture(): Readonly<{
  expected: StockOmxExitedOwnerExpectation;
  observed: StockOmxExitedOwnerObservation;
}> {
  const uid = 1000;
  const bootId = '11111111-1111-1111-1111-111111111111';
  const currentBootId = '22222222-2222-2222-2222-222222222222';
  const wrapper = { pid: 41, startTime: '100', bootId, uid };
  const child = { pid: 42, startTime: '200', bootId, uid };
  const threadId = '019b0053-f4c5-7e19-8000-000000000001';
  const rootPath = '/private/stock-omx-roots/root-019b0053-f4c5-4e19-8000-000000000001';
  const stateRoot = join(rootPath, '.omx', 'state');
  const workspace = '/workspace';
  const startedAt = '2026-12-08T20:00:00.000Z';
  const nativeStartedAt = '2026-12-08T20:00:01.000Z';
  const receipt: StockOmxOwnerReceipt = {
    schema: 'rac-stock-omx-owner-evidence/v1', ownerId: 'omx-owner', threadId, turnId: 'turn-1',
    nativeStartedAt, wrapper, child, lineageToken: 'lineage', history: { startIndex: 0, reconciledIndex: 1 },
  };
  const directory = (inode: string) => ({ device: '1', inode, uid, mode: 0o40700, kind: 'directory' as const });
  const fileIdentity = (inode: string) => ({ device: '1', inode, uid, mode: 0o100600, kind: 'file' as const });
  const root = directory('10');
  const stateRootIdentity = directory('11');
  const workspaceIdentity = directory('12');
  const pointerIdentity = fileIdentity('20');
  const sidecarIdentity = fileIdentity('21');
  const pointer = state({ sessionId: receipt.ownerId, nativeId: threadId, lineage: receipt.lineageToken,
    cwd: workspace, root: stateRoot, startedAt, pid: child.pid, birth: child.startTime });
  const sidecarRoot = join(stateRoot, 'sessions', threadId);
  const sidecar = state({ sessionId: threadId, nativeId: threadId, lineage: null,
    cwd: workspace, root: sidecarRoot, startedAt: nativeStartedAt, pid: child.pid, birth: child.startTime });
  const evidence = <T>(path: string, identity: typeof pointerIdentity, parent: ReturnType<typeof directory>, value: T) => ({
    path, canonicalPath: path, frozen: identity, opened: identity, final: identity, parent, value,
  });
  const pointerEvidence = evidence(join(stateRoot, 'session.json'), pointerIdentity, stateRootIdentity, pointer);
  const sidecarEvidence = evidence(join(sidecarRoot, 'session-owner.json'), sidecarIdentity, directory('13'), sidecar);
  const history = [
    { event: 'session_start', session_id: receipt.ownerId, pid: wrapper.pid, timestamp: startedAt },
    { event: 'session_start_reconciled', session_id: receipt.ownerId, native_session_id: threadId, pid: child.pid, timestamp: nativeStartedAt }
  ];
  return {
    expected: { receipt, rootPath, rootIdentity: { device: root.device, inode: root.inode, uid }, stateRoot, workspace, uid },
    observed: {
      rootBefore: root, rootAfter: root, stateRootBefore: stateRootIdentity, stateRootAfter: stateRootIdentity,
      workspaceBefore: workspaceIdentity, workspaceAfter: workspaceIdentity,
      pointerBefore: pointerEvidence, pointerAfter: pointerEvidence,
      sidecarBefore: sidecarEvidence, sidecarAfter: sidecarEvidence,
      historyBefore: history, historyAfter: history,
      wrapper: { expected: wrapper, state: 'absent' }, child: { expected: child, state: 'absent' },
      census: {
        state: 'boot-changed', expectedBootId: bootId, currentBootId,
        sessionId: wrapper.pid, processGroupId: wrapper.pid,
      },
    },
  };
}

// prove actual bounded host capture and pure owner verification
test('stock OMX owner evidence binds wrapper child pointer sidecar history and activation', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-owner-')));
  const stateRoot = join(root, '.omx', 'state');
  const logs = join(root, '.omx', 'logs');
  const workspace = await realpath(process.cwd());
  const pair = await isolatedProcessPair(workspace);
  try {
    const wrapperPid = pair.wrapper.pid!;
    const childPid = pair.childPid;
    const wrapperBirth = await processBirth(wrapperPid);
    const childBirth = await processBirth(childPid);
    const ownerId = 'omx-owner-1';
    const threadId = '019b0053-f4c5-7e19-8000-000000000001';
    const startedAt = '2026-12-08T20:00:00.000Z';
    const nativeStartedAt = '2026-12-08T20:00:01.000Z';
    const lineage = 'lineage-token-123456';
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    await mkdir(logs, { recursive: true, mode: 0o700 });
    await chmod(join(root, '.omx'), 0o700);
    await chmod(stateRoot, 0o700);
    await chmod(logs, 0o700);
    const before = state({ sessionId: ownerId, nativeId: null, lineage, cwd: workspace,
      root: stateRoot, startedAt, pid: wrapperPid, birth: wrapperBirth });
    await writePrivateJson(join(stateRoot, 'session.json'), before);
    const history = join(logs, 'omx-2026-12-08.jsonl');
    const startEvent = { event: 'session_start', session_id: ownerId, pid: wrapperPid, timestamp: startedAt };
    const startRow = JSON.stringify(startEvent) + '\n';
    const padding = '\0'.repeat(4096);
    // a crash may leave only zeros after a complete row
    await writeFile(history, startRow + padding, { mode: 0o600 });
    const baseline = await captureStockOmxOwnerBaseline({ stateRoot, workspace, wrapperPid, childPid });
    expect(baseline.history).toEqual([startEvent]);
    const historyBaseline = stockOmxHistoryBaseline(baseline);
    const after = state({ sessionId: ownerId, nativeId: threadId, lineage, cwd: workspace,
      root: stateRoot, startedAt, pid: childPid, birth: childBirth });
    const sidecarRoot = join(stateRoot, 'sessions', threadId);
    await mkdir(sidecarRoot, { recursive: true, mode: 0o700 });
    await chmod(join(stateRoot, 'sessions'), 0o700);
    await chmod(sidecarRoot, 0o700);
    await writePrivateJson(join(stateRoot, 'session.json'), after);
    await writePrivateJson(join(sidecarRoot, 'session-owner.json'), state({
      sessionId: threadId, nativeId: threadId, lineage: null, cwd: workspace,
      root: sidecarRoot, startedAt: nativeStartedAt, pid: childPid, birth: childBirth,
    }));
    const reconciledEvent = {
      event: 'session_start_reconciled', session_id: ownerId, native_session_id: threadId,
      pid: childPid, timestamp: nativeStartedAt
    };
    const reconciledRow = JSON.stringify(reconciledEvent) + '\n';
    // a later append resumes immediately after the zero bytes
    await writeFile(history, reconciledRow, { flag: 'a' });
    const host = await captureStockOmxOwnerObservation(baseline, threadId);
    expect(host.history).toEqual([startEvent, reconciledEvent]);
    const expected: StockOmxOwnerExpectation = {
      ownerId, threadId, turnId: 'turn-1', workspace, stateRoot, uid: process.getuid!(),
      wrapper: baseline.wrapper, child: baseline.child, historyBaseline,
    };
    const observed: StockOmxOwnerObservation = { ...host, activation: activation(threadId) };
    const result = verifyStockOmxOwnerEvidence(expected, observed);
    expect(result.ok).toBe(true);
    // exact indexes prove archived-prefix accounting
    if (result.ok) {
      expect(result.receipt.history).toEqual({ startIndex: 0, reconciledIndex: 1 });
      expect(result.receipt.nativeStartedAt).toBe(nativeStartedAt);
      expect(isStockOmxOwnerReceipt(result.receipt)).toBe(true);
      expect(decodeStockOmxOwnerReceipt(result.receipt)).toEqual(result.receipt);
      expect(isStockOmxOwnerReceipt({ ...result.receipt, threadId: 'foreign' })).toBe(false);
      expect(() => decodeStockOmxOwnerReceipt({
        ...result.receipt, history: { startIndex: 1, reconciledIndex: 1 },
      })).toThrow('receipt is invalid');
      expect(() => decodeStockOmxOwnerReceipt({
        ...result.receipt, nativeStartedAt: '2026-12-08T20:00:01Z',
      })).toThrow('receipt is invalid');
      expect(() => decodeStockOmxOwnerReceipt({
        ...result.receipt, nativeStartedAt: '2026-02-30T20:00:01.000Z',
      })).toThrow('receipt is invalid');
      const retainedExpected = {
        receipt: result.receipt, stateRoot, workspace, uid: process.getuid!(),
      };
      const retained = await captureStockOmxRetainedOwnerObservation(retainedExpected);
      expect(verifyStockOmxRetainedOwnerEvidence(retainedExpected, retained)).toEqual({
        ok: true, receipt: result.receipt,
      });
      expect(verifyStockOmxRetainedOwnerEvidence(retainedExpected, {
        ...retained,
        pointer: { ...retained.pointer, value: { ...retained.pointer.value, launch_lineage_token: 'foreign' } },
      })).toEqual({ ok: false, code: 'retained_wrapper_lineage_mismatch' });
      expect(verifyStockOmxRetainedOwnerEvidence(retainedExpected, {
        ...retained,
        wrapper: { ...retained.wrapper, startTime: '1' },
      })).toEqual({ ok: false, code: 'retained_process_identity_mismatch' });
      expect(verifyStockOmxRetainedOwnerEvidence(retainedExpected, {
        ...retained,
        sidecar: { ...retained.sidecar, value: { ...retained.sidecar.value,
          started_at: '2026-12-08T20:00:02.000Z' } },
      })).toEqual({ ok: false, code: 'retained_native_sidecar_mask_40' });
      expect(verifyStockOmxRetainedOwnerEvidence(retainedExpected, {
        ...retained,
        history: [...retained.history, retained.history[result.receipt.history.reconciledIndex]!],
      })).toEqual({ ok: false, code: 'retained_history_mismatch' });
      // a later native session start can reconcile the same owner again
      const reconciliation = retained.history[result.receipt.history.reconciledIndex]!;
      expect(verifyStockOmxRetainedOwnerEvidence(retainedExpected, {
        ...retained,
        history: [...retained.history, { ...reconciliation, timestamp: '2026-12-08T20:05:00.000Z' }]
      })).toEqual({ ok: true, receipt: result.receipt });
      const { nativeStartedAt: _nativeStartedAt, ...legacyReceipt } = result.receipt;
      const legacyExpected = { ...retainedExpected, receipt: legacyReceipt };
      expect(verifyStockOmxRetainedOwnerEvidence(legacyExpected, retained)).toEqual({
        ok: false, code: 'retained_native_sidecar_mask_40',
      });
      const legacySidecar = { ...retained.sidecar, value: { ...retained.sidecar.value,
        started_at: retained.pointer.value.started_at } };
      expect(verifyStockOmxRetainedOwnerEvidence(legacyExpected, {
        ...retained, sidecar: legacySidecar,
      })).toEqual({ ok: true, receipt: legacyReceipt });
    }
    expect(verifyStockOmxOwnerEvidence(expected, {
      ...observed, activation: { ...activation(threadId), threadId: 'foreign' },
    })).toEqual({ ok: false, code: 'activation_receipt_mismatch' });
    expect(verifyStockOmxOwnerEvidence(expected, {
      ...observed, after: { ...observed.after, value: { ...observed.after.value, launch_lineage_token: 'foreign' } },
    })).toEqual({ ok: false, code: 'wrapper_lineage_mismatch' });
    expect(verifyStockOmxOwnerEvidence(expected, {
      ...observed, sidecar: { ...observed.sidecar, value: { ...observed.sidecar.value, pid: process.pid } },
    })).toEqual({ ok: false, code: 'native_sidecar_mismatch' });
    // reject malformed padding and invalid records
    for (const [reason, rows] of [
      ['leading padding', padding + startRow + reconciledRow],
      ['interior NUL', startRow.replace('session_start', 'session_\0start') + reconciledRow],
      ['junk after padding', startRow + padding + 'junk\n' + reconciledRow],
      ['unterminated append', startRow + padding + reconciledRow.slice(0, -1)],
      ['invalid UTF-8 in owner identity', Buffer.from(startRow.replace(ownerId, `${ownerId}\xff`) + reconciledRow, 'latin1')],
      ['invalid UTF-8 in ignored field after padding', Buffer.from(startRow + padding + JSON.stringify({ ...reconciledEvent, ignored: '\xff' }) + '\n', 'latin1')]
    ] as const) {
      await writeFile(history, rows);
      await expect(captureStockOmxOwnerObservation(baseline, threadId), reason).rejects.toThrow('stock OMX lifecycle evidence is not JSONL');
    }
  } finally {
    pair.wrapper.kill('SIGTERM');
    await once(pair.wrapper, 'close');
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

// prove actual host-to-inner pid mapping and same-boot contained retirement
test('stock OMX contained owner evidence maps inner pids and requires exact terminal attempt proof', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-contained-owner-')));
  await chmod(root, 0o700);
  const fixture = await containmentFixture(root);
  const output = join(fixture.work, 'inner-pids.json');
  const script = [
    'import json,os,subprocess,sys,time',
    'child=subprocess.Popen(["/usr/bin/python3","-c","import time;time.sleep(60)"])',
    'open(sys.argv[1],"x").write(json.dumps({"wrapper":os.getpid(),"child":child.pid}))',
    'time.sleep(60)',
  ].join(';');
  const containment = await prepareStockOmxContainment(
    fixture.spec,
    async prepared => expect(prepared.namespaceInit.namespacePid).toBe(1),
    { workingDirectory: fixture.work, attempt: fixture.attempt,
      testCommand: ['/usr/bin/python3', '-c', script, output] },
  );
  let settled = false;
  try {
    const active = await containment.release();
    const inner = JSON.parse(await waitForFixtureFile(output)) as { wrapper: number; child: number };
    const children = (await readFile(`/proc/${active.wrapper.pid}/task/${active.wrapper.pid}/children`, 'ascii'))
      .trim().split(/\s+/u).filter(Boolean).map(Number);
    expect(children).toHaveLength(1);
    const childPid = children[0]!;
    const childBirth = await processBirth(childPid);
    const ownerId = 'contained-owner';
    const threadId = '019b0053-f4c5-7e19-8000-000000000002';
    const startedAt = '2026-12-08T21:00:00.000Z';
    const lineage = 'contained-lineage';
    const before = state({ sessionId: ownerId, nativeId: null, lineage, cwd: fixture.work,
      root: fixture.stateRoot, startedAt, pid: inner.wrapper, birth: active.wrapper.startTime });
    await writePrivateJson(join(fixture.stateRoot, 'session.json'), before);
    await writeFile(join(fixture.logs, 'omx-2026-12-08.jsonl'), JSON.stringify({
      event: 'session_start', session_id: ownerId, pid: inner.wrapper, timestamp: startedAt,
    }) + '\n', { mode: 0o600 });
    const baseline = await captureStockOmxOwnerBaseline({
      stateRoot: fixture.stateRoot, workspace: fixture.work,
      wrapperPid: active.wrapper.pid, childPid,
      containment: {
        launchAttempt: fixture.attempt,
        activeReceiptSha256: stockOmxActiveContainmentDigest(active),
      },
    });
    expect(baseline.containment).toMatchObject({
      wrapper: { hostPid: active.wrapper.pid, namespacePid: inner.wrapper },
      child: { hostPid: childPid, namespacePid: inner.child },
    });
    expect(baseline.containment!.wrapper.pidNamespace).toBe(baseline.containment!.child.pidNamespace);
    const historyBaseline = stockOmxHistoryBaseline(baseline);
    const sidecarRoot = join(fixture.stateRoot, 'sessions', threadId);
    await mkdir(sidecarRoot, { recursive: true, mode: 0o700 });
    await chmod(join(fixture.stateRoot, 'sessions'), 0o700);
    await chmod(sidecarRoot, 0o700);
    await writePrivateJson(join(fixture.stateRoot, 'session.json'), state({
      sessionId: ownerId, nativeId: threadId, lineage, cwd: fixture.work,
      root: fixture.stateRoot, startedAt, pid: inner.child, birth: childBirth,
    }));
    await writePrivateJson(join(sidecarRoot, 'session-owner.json'), state({
      sessionId: threadId, nativeId: threadId, lineage: null, cwd: fixture.work,
      root: sidecarRoot, startedAt, pid: inner.child, birth: childBirth,
    }));
    await writeFile(join(fixture.logs, 'omx-2026-12-08.jsonl'), JSON.stringify({
      event: 'session_start_reconciled', session_id: ownerId, native_session_id: threadId, pid: inner.child,
      timestamp: '2026-12-08T21:00:01.000Z'
    }) + '\n', { flag: 'a' });
    const host = await captureStockOmxOwnerObservation(baseline, threadId);
    const expected: StockOmxOwnerExpectation = {
      ownerId, threadId, turnId: 'turn-1', workspace: fixture.work, stateRoot: fixture.stateRoot,
      uid: process.getuid!(), wrapper: baseline.wrapper, child: baseline.child,
      containment: baseline.containment, historyBaseline,
    };
    const observed: StockOmxOwnerObservation = { ...host, activation: activation(threadId) };
    const verified = verifyStockOmxOwnerEvidence(expected, observed);
    expect(verified.ok).toBe(true);
    // the persisted contained receipt retains the same exact attempt and mapping
    if (verified.ok) expect(decodeStockOmxOwnerReceipt(verified.receipt)).toEqual(verified.receipt);
    // inner pid values without a mapping cannot be mistaken for host process selectors
    expect(verifyStockOmxOwnerEvidence({ ...expected, containment: undefined }, {
      ...observed, containment: undefined,
    })).toEqual({ ok: false, code: 'wrapper_lineage_mismatch' });
    expect(verifyStockOmxOwnerEvidence(expected, {
      ...observed,
      containment: { ...observed.containment!, child: {
        ...observed.containment!.child, pidNamespace: 'pid:[999999999]',
      } },
    })).toEqual({ ok: false, code: 'containment_identity_mismatch' });
    // reusing the same inner number with a different host birth is never the retained child
    expect(verifyStockOmxOwnerEvidence(expected, {
      ...observed,
      containment: { ...observed.containment!, child: {
        ...observed.containment!.child, startTime: `${Number(observed.containment!.child.startTime) + 1}`,
      } },
    })).toEqual({ ok: false, code: 'containment_identity_mismatch' });
    // later exit proof requires the successful committed owner receipt
    if (!verified.ok) throw new Error('contained owner fixture was not verified');
    const hostRetirement = await retireStockOmxStartedLaunchAttempt(fixture.attempt);
    settled = true;
    const metadata = await stat(root);
    const exitedExpected: StockOmxExitedOwnerExpectation = {
      receipt: verified.receipt, rootPath: root,
      rootIdentity: { device: String(metadata.dev), inode: String(metadata.ino), uid: metadata.uid },
      stateRoot: fixture.stateRoot, workspace: fixture.work, uid: process.getuid!(),
      hostRetirement,
    };
    const exitedObserved = await captureStockOmxExitedOwnerObservation(exitedExpected);
    const exited = verifyStockOmxExitedOwnerEvidence(exitedExpected, exitedObserved);
    expect(exited).toMatchObject({
      ok: true,
      receipt: {
        census: { state: expect.stringMatching(/^(?:clear|remaining|ambiguous)$/u) },
        containment: {
          gate: 'started', monitorState: expect.stringMatching(/^(?:absent|reused)$/u),
          namespaceInitState: expect.stringMatching(/^(?:absent|reused)$/u),
          hostRetirement: {
            schema: 'rac-stock-omx-host-attempt-retirement/v1', namespaceInitTerminal: true,
          },
        },
      },
    });
    // after a controller hard crash, a committed owner needs no new stop or fabricated terminal receipt
    const { hostRetirement: _retirement, ...freshExpectation } = exitedExpected;
    const freshObservation = await captureStockOmxExitedOwnerObservation(freshExpectation);
    expect(verifyStockOmxExitedOwnerEvidence(freshExpectation, freshObservation)).toMatchObject({
      ok: true, receipt: { containment: { hostRetirement: { monitorStop: 'already-terminal' } } },
    });
    expect(verifyStockOmxExitedOwnerEvidence(exitedExpected, {
      ...exitedObserved,
      containment: { ...exitedObserved.containment!, hostRetirement: {
        ...exitedObserved.containment!.hostRetirement!,
        namespaceInit: { ...exitedObserved.containment!.hostRetirement!.namespaceInit, startTime: '1' },
      } },
    })).toEqual({ ok: false, code: 'exit_containment_terminal_mismatch' });
    // mirror a clean wrapper exit after its control response was lost
    const endedAt = '2026-12-08T21:05:00.000Z';
    const laterReconciliation = {
      event: 'session_start_reconciled', session_id: ownerId, native_session_id: threadId, pid: inner.child,
      timestamp: '2026-12-08T21:04:00.000Z'
    };
    const end = { event: 'session_end', session_id: ownerId, native_session_id: threadId, timestamp: endedAt };
    await writeFile(join(fixture.logs, 'omx-2026-12-08.jsonl'),
      [laterReconciliation, end].map(event => JSON.stringify(event)).join('\n') + '\n', { flag: 'a' });
    await writeFile(join(fixture.logs, 'session-history.jsonl'), JSON.stringify({
      session_id: ownerId, native_session_id: threadId, pid: inner.child, cwd: fixture.work,
      started_at: startedAt, ended_at: endedAt
    }) + '\n', { mode: 0o600 });
    await rm(join(fixture.stateRoot, 'session.json'));
    const finalized = await captureStockOmxExitedOwnerObservation(freshExpectation);
    const recovered = verifyStockOmxExitedOwnerEvidence(freshExpectation, finalized);
    expect(recovered).toMatchObject({ ok: true, receipt: { pointer: null, finalizedHistory: { kind: 'file' } } });
    // the host receipt must carry the finalization evidence
    if (recovered.ok) {
      expect(decodeStockOmxVerifiedProcessExitReceipt(recovered.receipt, freshExpectation)).toEqual(recovered.receipt);
      expect(() => decodeStockOmxVerifiedProcessExitReceipt({
        ...recovered.receipt, finalizedHistory: undefined
      }, freshExpectation)).toThrow('finalization is invalid');
    }
    const noEnd = finalized.historyBefore.slice(0, -1);
    expect(verifyStockOmxExitedOwnerEvidence(freshExpectation, {
      ...finalized, historyBefore: noEnd, historyAfter: noEnd
    })).toEqual({ ok: false, code: 'exit_finalization_unproved' });
    // the same owner cannot reconcile after its finalization
    const postEnd = [...noEnd.slice(0, -1), end, laterReconciliation];
    expect(verifyStockOmxExitedOwnerEvidence(freshExpectation, {
      ...finalized, historyBefore: postEnd, historyAfter: postEnd
    })).toEqual({ ok: false, code: 'exit_finalization_unproved' });
    const foreignHistory = {
      ...finalized.finalizationBefore!,
      value: finalized.finalizationBefore!.value.replace(threadId, 'foreign-thread')
    };
    expect(verifyStockOmxExitedOwnerEvidence(freshExpectation, {
      ...finalized, finalizationBefore: foreignHistory, finalizationAfter: foreignHistory
    })).toEqual({ ok: false, code: 'exit_finalization_unproved' });
    expect(verifyStockOmxExitedOwnerEvidence(freshExpectation, {
      ...finalized, containment: undefined
    })).toEqual({ ok: false, code: 'exit_finalization_unproved' });
    expect(verifyStockOmxExitedOwnerEvidence(freshExpectation, {
      ...finalized, pointerAfter: exitedObserved.pointerAfter
    })).toEqual({ ok: false, code: 'exit_owner_files_changed' });
    const finalization = finalized.finalizationAfter!;
    const replacement = { ...finalization.final, inode: `${finalization.final.inode}0` };
    const writable = { ...finalization.final, mode: finalization.final.mode | 0o022 };
    const writableHistory = { ...finalization, frozen: writable, opened: writable, final: writable };
    const changedFinalizations = {
      content: { ...finalization, value: `${finalization.value}\n` },
      inode: { ...finalization, frozen: replacement, opened: replacement, final: replacement },
      parent: { ...finalization, parent: { ...finalization.parent, inode: `${finalization.parent.inode}0` } }
    };
    // each otherwise valid replacement must fail the cross-observation fence
    for (const [change, finalizationAfter] of Object.entries(changedFinalizations)) {
      expect(verifyStockOmxExitedOwnerEvidence(freshExpectation, {
        ...finalized, finalizationAfter
      }), change).toEqual({ ok: false, code: 'exit_finalization_unproved' });
    }
    // a stable writable file must fail independently of the race fences
    expect(verifyStockOmxExitedOwnerEvidence(freshExpectation, {
      ...finalized, finalizationBefore: writableHistory, finalizationAfter: writableHistory
    })).toEqual({ ok: false, code: 'exit_finalization_unproved' });
  } finally {
    // settle only the exact disposable containment if the assertion path failed early
    if (!settled) await containment.abort().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// prove ownerless started recovery signals only the exact retained bwrap monitor through pidfd
test('stock OMX started attempt retirement preserves its gate and returns independent host terminal proof', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-prepared-retire-')));
  await chmod(root, 0o700);
  const fixture = await containmentFixture(root);
  const output = join(fixture.work, 'must-not-run');
  try {
    const containment = await prepareStockOmxContainment(
      fixture.spec,
      async prepared => expect(prepared.namespaceInit.namespacePid).toBe(1),
      { workingDirectory: fixture.work, attempt: fixture.attempt,
        testCommand: ['/usr/bin/python3', '-c', 'open(__import__("sys").argv[1],"x").write("ran");__import__("time").sleep(60)', output] },
    );
    const active = await containment.release();
    expect(await waitForFixtureFile(output)).toBe('ran');
    // committed recovery never signals a still-live namespace
    await expect(observeStockOmxTerminalLaunchAttempt(fixture.attempt)).rejects.toThrow('remains unresolved');
    const retired = await retireStockOmxStartedLaunchAttempt(fixture.attempt);
    expect(retired).toMatchObject({
      schema: 'rac-stock-omx-host-attempt-retirement/v1', monitorStop: 'pidfd-sigkill',
      monitorState: expect.stringMatching(/^(?:absent|reused)$/u),
      namespaceInitState: expect.stringMatching(/^(?:absent|reused)$/u),
      namespaceInitTerminal: true,
      snapshot: {
        gate: 'started', active,
      },
    });
    expect(retired.snapshot.terminal).toBeUndefined();
    expect((await retireStockOmxStartedLaunchAttempt(fixture.attempt)).monitorStop).toBe('already-terminal');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// accept native compaction only for a restored thread
test('stock OMX owner evidence accepts compaction only on restored activation', async () => {
  const identity = { device: '1', inode: '1', uid: 1000, mode: 0o100600, kind: 'file' as const };
  const directory = { device: '1', inode: '2', uid: 1000, mode: 0o40700, kind: 'directory' as const };
  const cwd = { ...directory, inode: '3' };
  const executable = { ...identity, inode: '4', mode: 0o100755 };
  const wrapper = { pid: 41, parentPid: 1, processGroup: 41, session: 41, startTime: '100',
    bootId: '11111111-1111-1111-1111-111111111111', uid: 1000, cwd, executable };
  const child = { pid: 42, parentPid: 41, processGroup: 41, session: 41, startTime: '200',
    bootId: '11111111-1111-1111-1111-111111111111', uid: 1000, cwd, executable };
  const workspace = '/tmp/work';
  const stateRoot = '/tmp/root/.omx/state';
  const ownerId = 'owner';
  const threadId = '019b0053-f4c5-7e19-8000-000000000001';
  const startedAt = '2026-12-08T20:00:00.000Z';
  // shape one race-fenced fixture file
  const file = <T>(path: string, value: T) => ({ path, canonicalPath: path, frozen: identity,
    opened: identity, final: identity, parent: directory, value });
  const before = state({ sessionId: ownerId, nativeId: null, lineage: 'lineage', cwd: workspace,
    root: stateRoot, startedAt, pid: wrapper.pid, birth: wrapper.startTime });
  const after = state({ sessionId: ownerId, nativeId: threadId, lineage: 'lineage', cwd: workspace,
    root: stateRoot, startedAt, pid: child.pid, birth: child.startTime });
  const sidecarRoot = join(stateRoot, 'sessions', threadId);
  const observed: StockOmxOwnerObservation = {
    before: file(join(stateRoot, 'session.json'), before), after: file(join(stateRoot, 'session.json'), after),
    sidecar: file(join(sidecarRoot, 'session-owner.json'), state({ sessionId: threadId,
      nativeId: threadId, lineage: null, cwd: workspace, root: sidecarRoot, startedAt,
      pid: child.pid, birth: child.startTime })), wrapper, child,
    history: [
      { event: 'session_end', session_id: 'archived' },
      { event: 'session_start', session_id: ownerId, pid: wrapper.pid, timestamp: startedAt },
      { event: 'session_start_reconciled', session_id: ownerId, native_session_id: threadId, pid: child.pid },
    ],
    activation: { ...activation(threadId, true), terminalTurn: 'completed-native-compaction-only',
      compactionItemIds: ['compact-1'] },
  };
  const archived = [{ event: 'session_end', session_id: 'archived' }];
  const expected: StockOmxOwnerExpectation = { ownerId, threadId, turnId: 'turn-1', workspace,
    stateRoot, uid: 1000, wrapper, child,
    historyBaseline: { length: 1, sessionStartCount: 0, reconciledCount: 0,
      digest: createHash('sha256').update(JSON.stringify(archived)).digest('hex') } };
  expect(verifyStockOmxOwnerEvidence(expected, observed).ok).toBe(true);
  expect(verifyStockOmxOwnerEvidence(expected, {
    ...observed, activation: { ...observed.activation, restored: false },
  })).toEqual({ ok: false, code: 'activation_compaction_mismatch' });
  expect(verifyStockOmxOwnerEvidence(expected, {
    ...observed, history: [...observed.history, observed.history[2]!],
  })).toEqual({ ok: false, code: 'history_transition_ambiguous' });
  expect(verifyStockOmxOwnerEvidence(expected, {
    ...observed, history: [{ event: 'session_end', session_id: 'changed' }, ...observed.history.slice(1)],
  })).toEqual({ ok: false, code: 'history_baseline_changed' });
});

// retain the original indexed reconciliation through later exact native session starts
test('stock OMX exited owner evidence accepts only later exact reconciliations', () => {
  const { expected, observed } = exitedOwnerFixture();
  const [start, original] = observed.historyBefore;
  const later = { ...original!, timestamp: '2026-12-08T20:30:00.000Z' };
  // every candidate is observed unchanged across the exit capture
  const withHistory = (history: typeof observed.historyBefore) => ({
    ...observed, historyBefore: history, historyAfter: history
  });
  expect(verifyStockOmxExitedOwnerEvidence(expected, withHistory([start!, original!, later]))).toMatchObject({
    ok: true, receipt: { history: expected.receipt.history }
  });
  // a later index cannot replace the original reconciliation
  const shifted = { ...expected, receipt: { ...expected.receipt, history: { startIndex: 0, reconciledIndex: 2 } } };
  expect(verifyStockOmxExitedOwnerEvidence(shifted, withHistory([start!, original!, later]))).toEqual({
    ok: false, code: 'exit_history_mismatch'
  });
  const conflicts = [
    original!,
    { ...later, timestamp: '2026-12-08T20:00:00.000Z' },
    { ...later, native_session_id: 'other-thread' },
    { ...later, pid: expected.receipt.child.pid + 1 }
  ];
  // replayed or conflicting evidence cannot retire the owner
  for (const conflict of conflicts) {
    expect(verifyStockOmxExitedOwnerEvidence(expected, withHistory([start!, original!, conflict]))).toEqual({
      ok: false, code: 'exit_history_mismatch'
    });
  }
});

// distinguish boot-fenced exit from live, changed, reused, and ambiguous host evidence
test('stock OMX exited owner evidence requires absent or reused births after a verified boot change', () => {
  const fixture = exitedOwnerFixture();
  const absent = verifyStockOmxExitedOwnerEvidence(fixture.expected, fixture.observed);
  expect(absent).toMatchObject({
    ok: true,
    receipt: {
      schema: 'rac-stock-omx-verified-process-exit/v1', ownerId: fixture.expected.receipt.ownerId,
      rootIdentity: fixture.expected.rootIdentity,
      wrapper: { state: 'absent' }, child: { state: 'absent' },
    },
  });
  // the transport decoder retains the same structured receipt and exact selectors
  if (absent.ok) {
    expect(decodeStockOmxVerifiedProcessExitReceipt(absent.receipt, fixture.expected)).toEqual(absent.receipt);
    expect(() => decodeStockOmxVerifiedProcessExitReceipt({
      ...absent.receipt, rootIdentity: { ...absent.receipt.rootIdentity, inode: '99' },
    }, fixture.expected)).toThrow('receipt is invalid');
  }
  expect(verifyStockOmxExitedOwnerEvidence(fixture.expected, {
    ...fixture.observed,
    wrapper: { expected: fixture.expected.receipt.wrapper, state: 'alive', observed: fixture.expected.receipt.wrapper },
  })).toEqual({ ok: false, code: 'wrapper_exit_process_alive' });
  expect(verifyStockOmxExitedOwnerEvidence(fixture.expected, {
    ...fixture.observed,
    pointerAfter: {
      ...fixture.observed.pointerAfter!,
      value: { ...fixture.observed.pointerAfter!.value, launch_lineage_token: 'changed' },
    },
  })).toEqual({ ok: false, code: 'exit_owner_files_changed' });
  const changedSidecar = {
    ...fixture.observed.sidecarBefore,
    value: { ...fixture.observed.sidecarBefore.value, started_at: '2026-12-08T20:00:02.000Z' },
  };
  expect(verifyStockOmxExitedOwnerEvidence(fixture.expected, {
    ...fixture.observed, sidecarBefore: changedSidecar, sidecarAfter: changedSidecar,
  })).toEqual({ ok: false, code: 'exit_native_sidecar_mismatch' });
  const { nativeStartedAt: _nativeStartedAt, ...legacyReceipt } = fixture.expected.receipt;
  const legacyExpected = { ...fixture.expected, receipt: legacyReceipt };
  expect(verifyStockOmxExitedOwnerEvidence(legacyExpected, fixture.observed)).toEqual({
    ok: false, code: 'exit_native_sidecar_mismatch',
  });
  const legacySidecar = {
    ...fixture.observed.sidecarBefore,
    value: { ...fixture.observed.sidecarBefore.value,
      started_at: fixture.observed.pointerBefore!.value.started_at },
  };
  expect(verifyStockOmxExitedOwnerEvidence(legacyExpected, {
    ...fixture.observed, sidecarBefore: legacySidecar, sidecarAfter: legacySidecar,
  }).ok).toBe(true);
  const reused = { ...fixture.expected.receipt.wrapper, startTime: '999',
    bootId: fixture.observed.census.currentBootId! };
  expect(verifyStockOmxExitedOwnerEvidence(fixture.expected, {
    ...fixture.observed,
    wrapper: { expected: fixture.expected.receipt.wrapper, state: 'reused', observed: reused },
  })).toMatchObject({ ok: true, receipt: { wrapper: { state: 'reused', observed: reused } } });
  expect(verifyStockOmxExitedOwnerEvidence(fixture.expected, {
    ...fixture.observed,
    child: { expected: fixture.expected.receipt.child, state: 'ambiguous' },
  })).toEqual({ ok: false, code: 'child_exit_process_ambiguous' });
  expect(verifyStockOmxExitedOwnerEvidence(fixture.expected, {
    ...fixture.observed,
    census: {
      state: 'remaining', expectedBootId: fixture.expected.receipt.wrapper.bootId,
      currentBootId: fixture.expected.receipt.wrapper.bootId,
      sessionId: fixture.expected.receipt.wrapper.pid, processGroupId: fixture.expected.receipt.wrapper.pid,
      remaining: [{ ...fixture.expected.receipt.child, processGroup: fixture.expected.receipt.wrapper.pid,
        session: fixture.expected.receipt.wrapper.pid }],
    },
  })).toEqual({ ok: false, code: 'exit_writer_census_remaining' });
  expect(verifyStockOmxExitedOwnerEvidence(fixture.expected, {
    ...fixture.observed,
    census: {
      state: 'ambiguous', expectedBootId: fixture.expected.receipt.wrapper.bootId,
      currentBootId: fixture.expected.receipt.wrapper.bootId,
      sessionId: fixture.expected.receipt.wrapper.pid, processGroupId: fixture.expected.receipt.wrapper.pid,
    },
  })).toEqual({ ok: false, code: 'exit_writer_census_ambiguous' });
  expect(verifyStockOmxExitedOwnerEvidence(fixture.expected, {
    ...fixture.observed,
    census: {
      state: 'clear', expectedBootId: fixture.expected.receipt.wrapper.bootId,
      currentBootId: fixture.expected.receipt.wrapper.bootId,
      sessionId: fixture.expected.receipt.wrapper.pid, processGroupId: fixture.expected.receipt.wrapper.pid,
    },
  })).toEqual({ ok: false, code: 'exit_same_boot_writer_exclusion_unavailable' });
  expect(verifyStockOmxExitedOwnerEvidence(fixture.expected, {
    ...fixture.observed,
    rootAfter: { ...fixture.observed.rootAfter, inode: '99' },
  })).toEqual({ ok: false, code: 'exit_directory_identity_mismatch' });
});
