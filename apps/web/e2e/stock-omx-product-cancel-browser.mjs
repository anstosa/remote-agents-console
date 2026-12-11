// Cancel only the proved pending disposable interview turn using the same signed browser session.
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { blockedStockQualificationHousekeeping } from './stock-omx-product-activation-browser.mjs';
import { parseRetainedPhaseArgs, validateRetainedTarget, projectRetainedState, pendingApprovalState } from './stock-omx-product-session-browser.mjs';
import { exactWorkflowQuestion } from './stock-omx-product-workflow-browser.mjs';
import { parkProductBrowser } from './stock-omx-product-question-browser.mjs';
import { validateRestoreRecords } from './stock-omx-product-restore-control-browser.mjs';

const root = '/tmp/s-000000000001';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const questionIdPattern = /^codex-question-[a-f0-9]{32}$/u;
const tracePath = `${root}/evidence/product-lifecycle-initial.jsonl`;
const recoveredTracePath = `${root}/evidence/product-lifecycle-recover.jsonl`;

// accept only the fixed private browser and an explicit recovered-turn selection
export function parseCancellationArgs(argv) {
  assert(argv.length === 4 || argv.length === 8);
  const { baseUrl, profilePath } = parseRetainedPhaseArgs([...argv.slice(0, 4), '--phase', 'inspect']);
  // preserve the original four-argument initial-controller contract
  if (argv.length === 4) return { baseUrl, profilePath };
  assert.deepEqual(argv.slice(4, 7), ['--mode', 'recovered', '--expected-turn-id']);
  assert(uuid.test(argv[7]));
  return { baseUrl, profilePath, mode: 'recovered', expectedTurnId: argv[7] };
}

// bind only the same verified recovered controller and a distinct newly authorized turn
export function validateRecoveredCancellationRecords(parsed, scope, initial, closed, ready, former, target, recovery, namespaces, uid) {
  assert(parsed.mode === 'recovered' && uuid.test(parsed.expectedTurnId));
  const result = validateRestoreRecords(parsed, scope, initial, closed, ready, former, target, recovery, namespaces, uid);
  assert(result.turnId !== parsed.expectedTurnId);
  return { target: result.target, priorTurnId: result.turnId };
}

// admit no model, approval, question-answer or agent management requests
export function cancellationFence(target) {
  validateRetainedTarget(target, target.baseUrl);
  let armed = false;
  let sent = false;
  return {
    // arm only after the browser has revalidated the pending exact target
    arm() { assert(!armed && !sent); armed = true; },
    // disarm if machine verification fails or the browser closes
    disarm() { armed = false; },
    // one empty cancellation request can cross this boundary once
    permit(method, path, raw, search = '') {
      if (!armed || sent || method !== 'POST' || path !== `/api/agents/${target.agentId}/cancel` || raw !== null || search !== '') return false;
      armed = false;
      sent = true;
      return true;
    },
    count() { return sent ? 1 : 0; },
  };
}

// require the same native question and an otherwise quiescent exact retained agent
export function projectCancellationPending(target, dashboard, queue, transcript) {
  const state = projectRetainedState(target, dashboard, queue, transcript);
  assert(pendingApprovalState(state) && !state.settled && state.latestSettledId !== null);
  const [agent] = dashboard.agents;
  assert(agent.structured.compacting !== true && (agent.structured.steers?.length ?? 0) === 0);
  const question = exactWorkflowQuestion(agent, 0);
  assert(question !== undefined && questionIdPattern.test(question.id));
  return { questionId: question.id, state };
}

// bind the pending browser state to a unique active native lifecycle turn
export function pendingCancellationTurn(rows, target, pending, expectedTurnId) {
  assert(Array.isArray(rows) && rows.length <= 256);
  assert(rows.every(row => row !== null && typeof row === 'object' && row.threadId === target.conversationId && uuid.test(row.turnId)));
  const terminals = rows.filter(row => row.kind === 'turn');
  assert(new Set(terminals.map(row => row.turnId)).size === terminals.length);
  const latest = terminals.at(-1);
  assert(latest !== undefined && `${latest.turnId}:settled` === pending.state.latestSettledId);
  const active = rows.slice(rows.indexOf(latest) + 1);
  assert(active.length === 2 && active.every(row => row.kind === 'hook' && row.event === 'userPromptSubmit'));
  const [start, end] = active;
  assert(start.phase === 'started' && start.status === 'running' && end.phase === 'completed' && end.status === 'completed');
  assert(start.turnId === end.turnId && !terminals.some(row => row.turnId === end.turnId));
  assert(typeof start.runId === 'string' && start.runId.length > 0 && start.runId.length <= 256 && start.runId === end.runId);
  assert(/^[a-f0-9]{64}$/u.test(start.sourcePathDigest) && start.sourcePathDigest === end.sourcePathDigest);
  assert(Number.isSafeInteger(start.displayOrder) && start.displayOrder >= 0 && start.displayOrder === end.displayOrder);
  // a recovered cancellation must match the exact explicitly selected pending turn
  if (expectedTurnId !== undefined) assert(uuid.test(expectedTurnId) && end.turnId === expectedTurnId);
  return end.turnId;
}

// require exactly one interrupted terminal after the frozen trace, not just an HTTP acknowledgement
export function verifyCancellationTerminal(before, after, target, turnId, state, oldUserIds, newUserIds) {
  assert(Array.isArray(after) && after.length > before.length && after.length <= 256);
  assert.deepEqual(after.slice(0, before.length), before);
  const added = after.slice(before.length);
  assert(added.every(row => row.threadId === target.conversationId && row.turnId === turnId && ['turn', 'hook'].includes(row.kind)));
  const terminal = added.filter(row => row.kind === 'turn');
  assert(terminal.length === 1 && terminal[0].status === 'interrupted');
  assert(state.agentId === target.agentId && state.conversationId === target.conversationId && state.settled);
  assert(state.latestSettledId === `${turnId}:settled` && state.latestSettledOutcome === 'cancelled');
  assert.deepEqual(newUserIds, oldUserIds);
}

// read an owner-only fixed file without following links or exceeding its hard bound
async function privateText(path, limit) {
  const meta = await lstat(path, { bigint: true });
  assert(meta.isFile() && !meta.isSymbolicLink() && meta.uid === BigInt(process.getuid()) && meta.nlink === 1n && (meta.mode & 0o177n) === 0n && meta.size <= BigInt(limit));
  assert.equal(await realpath(path), path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // compare the opened inode and final metadata to the frozen observation
    const same = value => value.dev === meta.dev && value.ino === meta.ino && value.size === meta.size && value.mtimeNs === meta.mtimeNs && value.ctimeNs === meta.ctimeNs;
    assert(same(await handle.stat({ bigint: true })));
    const bytes = Buffer.alloc(Number(meta.size) + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    assert(bytesRead === Number(meta.size) && same(await handle.stat({ bigint: true })) && same(await lstat(path, { bigint: true })) && await realpath(path) === path);
    return bytes.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
}

// bind the fixed browser to the original private fixture and exact controller receipt
async function retainTarget(parsed) {
  // each private directory must be canonical and owner-only
  for (const path of [root, `${root}/evidence`, parsed.profilePath]) {
    const meta = await lstat(path);
    assert(meta.isDirectory() && !meta.isSymbolicLink() && meta.uid === process.getuid() && (meta.mode & 0o077) === 0 && await realpath(path) === path);
  }
  const scope = JSON.parse(await privateText(`${root}/evidence/scope.json`, 64 * 1024));
  assert(scope.schema === 'rac-stock-omx-probe-scope/v1' && scope.fixtureRoot === root && scope.uid === process.getuid());
  // a copied fixture receipt cannot authorize a browser in another network or mount namespace
  const namespaces = {};
  for (const name of ['pid', 'net', 'mnt', 'ipc']) {
    // prove each current kernel namespace before accepting any controller receipt
    namespaces[name] = await readlink(`/proc/self/ns/${name}`);
    assert.equal(namespaces[name], scope.namespaces[name]);
  }
  const initial = JSON.parse(await privateText(`${root}/evidence/product-ready-initial.json`, 16 * 1024));
  const target = JSON.parse(await privateText(`${root}/evidence/product-session-target.json`, 16 * 1024));
  // recovered mode has its own fixed receipts and never adopts another native owner
  if (parsed.mode === 'recovered') {
    const closed = JSON.parse(await privateText(`${root}/evidence/product-closed-initial.json`, 16 * 1024));
    const ready = JSON.parse(await privateText(`${root}/evidence/product-ready-recover.json`, 16 * 1024));
    const former = JSON.parse(await privateText(`${root}/evidence/product-session-target-initial.json`, 16 * 1024));
    const recovery = JSON.parse(await privateText(`${root}/evidence/product-retained-recovery.json`, 64 * 1024));
    // a closed recovered controller has no cancellation authority
    try { await lstat(`${root}/evidence/product-closed-recover.json`); assert.fail('closed'); }
    catch (error) { assert.equal(error.code, 'ENOENT'); }
    return validateRecoveredCancellationRecords(parsed, scope, initial, closed, ready, former, target, recovery, namespaces, process.getuid());
  }
  assert.equal(parsed.mode, undefined);
  assert(initial.schema === 'rac-disposable-stock-omx-product-ready/v1' && initial.nonce === scope.nonce && initial.baseUrl === parsed.baseUrl && initial.provider === 'stock-omx' && initial.bootMode === 'initial');
  return { target: validateRetainedTarget(target, parsed.baseUrl) };
}

// select only the original trace or the two physically separate recovered-controller traces
export function cancellationTracePaths(parsed) {
  // only the explicit recovered mode can admit the recovered trace
  if (parsed.mode === 'recovered') {
    assert(uuid.test(parsed.expectedTurnId));
    return [tracePath, recoveredTracePath];
  }
  assert(parsed.mode === undefined && parsed.expectedTurnId === undefined);
  return [tracePath];
}

// require the original verified interruption and current turn in their own controller traces
export function combineRecoveredCancellationTrace(initial, recovered, target, priorTurnId, expectedTurnId) {
  assert(uuid.test(priorTurnId) && uuid.test(expectedTurnId) && priorTurnId !== expectedTurnId);
  assert(Array.isArray(initial) && Array.isArray(recovered) && initial.length > 0 && recovered.length >= 2 && initial.length + recovered.length <= 256);
  const last = initial.at(-1);
  assert(last?.kind === 'turn' && last.turnId === priorTurnId && last.threadId === target.conversationId && last.status === 'interrupted');
  assert(initial.every(row => row?.threadId === target.conversationId && uuid.test(row.turnId) && row.turnId !== expectedTurnId));
  assert(recovered.every(row => row?.threadId === target.conversationId && uuid.test(row.turnId)));
  const currentStart = recovered.findIndex(row => row.turnId === expectedTurnId);
  assert(currentStart >= 0);
  const previous = recovered.slice(0, currentStart);
  const terminals = previous.filter(row => row.kind === 'turn');
  const sealed = new Set(terminals.map(row => row.turnId));
  // earlier failed attempts remain immutable history and must all have native terminal receipts
  assert(sealed.size === terminals.length && terminals.every(row => ['completed', 'interrupted', 'failed'].includes(row.status)));
  assert(previous.every(row => sealed.has(row.turnId)) && (previous.length === 0 || previous.at(-1).kind === 'turn'));
  let openTurn;
  const closed = new Set();
  // historical attempts cannot interleave or append more events after their own terminal
  for (const row of previous) {
    assert(!closed.has(row.turnId) && (openTurn === undefined || row.turnId === openTurn));
    openTurn = row.turnId;
    if (row.kind === 'turn') { closed.add(row.turnId); openTurn = undefined; }
  }
  assert(openTurn === undefined);
  // the selected attempt is contiguous and no later or simultaneous turn may be cancelled
  assert(recovered.slice(currentStart).every(row => row.turnId === expectedTurnId));
  return [...initial, ...recovered];
}

// read actual lifecycle rows with bounded size and no relabeling
function parseTrace(raw) {
  const lines = raw.trimEnd().split('\n');
  assert(lines.length <= 256);
  return lines.map(line => JSON.parse(line));
}

// freeze each physical trace independently so moving evidence between them cannot pass
async function nativeTrace(parsed, target, priorTurnId) {
  const paths = cancellationTracePaths(parsed);
  const initial = parseTrace(await privateText(paths[0], 64 * 1024));
  // retain the original trace shape for the original controller
  if (paths.length === 1) return { initial, rows: initial };
  const recovered = parseTrace(await privateText(paths[1], 64 * 1024));
  return { initial, recovered, rows: combineRecoveredCancellationTrace(initial, recovered, target, priorTurnId, parsed.expectedTurnId) };
}

// perform same-origin authenticated browser requests only; machine waits are bounded
async function request(page, path, method = 'GET', csrf) {
  const row = await page.evaluate(async ({ path, method, csrf }) => {
    const response = await fetch(path, { method, credentials: 'same-origin', headers: method === 'GET' ? {} : { 'x-csrf-token': csrf }, signal: AbortSignal.timeout(method === 'GET' ? 30_000 : 120_000) });
    return { status: response.status, text: await response.text() };
  }, { path, method, csrf });
  assert(Buffer.byteLength(row.text) <= 4 * 1024 * 1024);
  return row;
}

// parse bounded native product state without returning raw content to the caller
async function read(page, path) {
  const row = await request(page, path);
  assert.equal(row.status, 200);
  return JSON.parse(row.text);
}

// never log in or take control; the preserved signed device must already be active
async function signedSession(page) {
  const row = await read(page, '/api/auth/session');
  assert(row.active === true && row.deviceName === 'Disposable stock OMX qualification' && /^[A-Za-z0-9_-]{16,256}$/u.test(row.csrfToken));
  return row.csrfToken;
}

// return stable readback before cancellation and after native terminal closure
async function snapshot(page, target, csrf, pending = false) {
  const project = pending ? projectCancellationPending : projectRetainedState;
  assert.equal(await signedSession(page), csrf);
  const first = await read(page, '/api/dashboard');
  const prefix = `/api/agents/${target.agentId}`;
  const queue = await read(page, `${prefix}/queued-prompts`);
  const transcript = await read(page, `${prefix}/transcript?limit=200`);
  const last = await read(page, '/api/dashboard');
  const left = project(target, first, queue, transcript);
  assert.deepEqual(left, project(target, last, queue, transcript));
  assert.equal(await signedSession(page), csrf);
  return { state: left, userIds: transcript.items.filter(item => item.kind === 'message' && item.role === 'user').map(item => item.id) };
}

// accept only the actual successful interrupt response, with no returned steering work
export function cancelResponseOk(row) {
  if (row.status === 204) return row.text === '';
  if (row.status !== 200) return false;
  try { assert.deepEqual(JSON.parse(row.text), { steers: [] }); return true; }
  catch { return false; }
}

// perform the single authorized cancellation and preserve the native owner and profile
async function run(parsed) {
  let gate = 'cancel-target';
  let browser;
  let page;
  let fence;
  let receipt;
  let failed = false;
  let violation = false;
  try {
    const binding = await retainTarget(parsed);
    const { target, priorTurnId } = binding;
    fence = cancellationFence(target);
    const origin = new URL(parsed.baseUrl);
    gate = 'cancel-browser';
    browser = await chromium.launchPersistentContext(parsed.profilePath, { headless: true, serviceWorkers: 'block', args: ['--disable-gpu'] });
    browser.setDefaultTimeout(30_000);
    browser.setDefaultNavigationTimeout(30_000);
    // no ordinary UI writes are needed for the signed operator cancellation
    await browser.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      // restrict every HTTP and mutation to this original private product origin
      if (url.origin !== origin.origin) {
        if (['about:', 'data:'].includes(url.protocol) && ['GET', 'HEAD'].includes(method)) return route.continue();
        violation = true; return route.abort('blockedbyclient');
      }
      const refuse = () => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"Excluded cancellation action"}' });
      if (['/api/agents/updates', '/api/server/update-available'].includes(url.pathname)) return refuse();
      if (method === 'GET' || method === 'HEAD') return route.continue();
      const raw = req.postData();
      let body;
      try { if (raw !== null && Buffer.byteLength(raw) <= 65_536) body = JSON.parse(raw); }
      catch { violation = true; return route.abort('blockedbyclient'); }
      if (blockedStockQualificationHousekeeping(method, url.pathname, body, target.agentId) !== undefined) return refuse();
      if (fence.permit(method, url.pathname, raw, url.search)) return route.continue();
      violation = true; return route.abort('blockedbyclient');
    });
    // no websocket or background app connection is necessary for this operation
    await browser.routeWebSocket('**/*', socket => { violation = true; void socket.close({ code: 1008, reason: 'excluded' }); });
    assert(browser.pages().length <= 1);
    page = browser.pages()[0] ?? await browser.newPage();
    await page.goto(`${parsed.baseUrl}/healthz`, { waitUntil: 'domcontentloaded' });
    gate = 'cancel-pending';
    const csrf = await signedSession(page);
    const before = await snapshot(page, target, csrf, true);
    const trace = await nativeTrace(parsed, target, priorTurnId);
    const turnId = pendingCancellationTurn(trace.rows, target, before.state, parsed.expectedTurnId);
    assert.deepEqual(await snapshot(page, target, csrf, true), before);
    assert.deepEqual(await nativeTrace(parsed, target, priorTurnId), trace);
    // recheck the recovered receipt and target before crossing the one-shot write fence
    if (parsed.mode === 'recovered') assert.deepEqual(await retainTarget(parsed), binding);
    assert(!violation);
    gate = 'cancel-request';
    fence.arm();
    const response = await request(page, `/api/agents/${target.agentId}/cancel`, 'POST', csrf);
    assert(cancelResponseOk(response) && fence.count() === 1 && !violation);
    gate = 'cancel-terminal';
    // native acknowledgement must be followed by an exact terminal and closed question readback
    const deadline = Date.now() + 30_000;
    let after;
    while (Date.now() < deadline) {
      after = await snapshot(page, target, csrf);
      if (after.state.settled) break;
      await page.waitForTimeout(250);
    }
    assert(after !== undefined);
    const afterTrace = await nativeTrace(parsed, target, priorTurnId);
    // a recovered controller may append only to its own trace, never the historical trace
    if (parsed.mode === 'recovered') assert.deepEqual(afterTrace.initial, trace.initial);
    verifyCancellationTerminal(trace.rows, afterTrace.rows, target, turnId, after.state, before.userIds, after.userIds);
    assert(!violation);
    receipt = { schema: 'rac-stock-omx-product-cancel-browser/v1', agentId: target.agentId, conversationId: target.conversationId, turnId,
      questionId: before.state.questionId, beforeSettledId: before.state.state.latestSettledId, settledId: after.state.latestSettledId,
      outcome: 'cancelled', cancelStatus: response.status, cancelWrites: 1, questionWrites: 0, promptWrites: 0, sameBrowserDevice: true,
      pendingQuestionsCleared: true, queueEmpty: true, nativeInterrupted: true };
  } catch { failed = true; }
  finally {
    fence?.disarm();
    // a browser close never retires the native owner or answers pending input
    try { if (page !== undefined) await parkProductBrowser(page); } catch { failed = true; }
    try { if (browser !== undefined) await browser.close(); } catch { failed = true; }
  }
  // report only fixed diagnostics and opaque identifiers, never returned question or account contents
  if (failed || violation || receipt === undefined) {
    process.stdout.write(`${JSON.stringify({ schema: 'rac-stock-omx-product-cancel-browser/v1', status: 'refused', gate: violation ? 'cancel-fence' : gate, cancelWrites: fence?.count() ?? 0 })}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  return 0;
}

// do not launch a browser when importing this source for offline tests
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { process.exitCode = await run(parseCancellationArgs(process.argv.slice(2))); }
  catch { process.stdout.write('{"schema":"rac-stock-omx-product-cancel-browser/v1","status":"refused","gate":"cancel-arguments","cancelWrites":0}\n'); process.exitCode = 1; }
}
