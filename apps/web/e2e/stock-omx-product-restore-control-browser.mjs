// Restore only the original disposable signed device's control after controller recovery.
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { parseRetainedPhaseArgs, validateRetainedTarget, projectRetainedState } from './stock-omx-product-session-browser.mjs';
import { parkProductBrowser } from './stock-omx-product-question-browser.mjs';

const root = '/tmp/s-000000000001';
const device = 'Disposable stock OMX qualification';
const nativeUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const stableReadyKeys = ['schema', 'nonce', 'bindHost', 'provider', 'providerSelected', 'compiledCheckout', 'tmuxSocket', 'workspace', 'home', 'codexHome', 'credentialFile', 'trustCommittedByHarness', 'modelRequestIssuedByHarness', 'operatorRoutes', 'qualification', 'namespaces'];

// accept only the fixed recovered loopback and original browser profile
export function parseRestoreControlArgs(argv) {
  assert.equal(argv.length, 4);
  const { baseUrl, profilePath } = parseRetainedPhaseArgs([...argv, '--phase', 'inspect']);
  return { baseUrl, profilePath };
}

// validate the exact controller-only recovery coordinates without reading credentials
export function validateRestoreRecords(parsed, scope, initial, closed, ready, former, target, recovery, namespaces, uid) {
  assert(scope.schema === 'rac-stock-omx-probe-scope/v1' && scope.fixtureRoot === root && scope.uid === uid && /^[a-f0-9]{32}$/u.test(scope.nonce));
  assert.deepEqual(scope.namespaces, namespaces);
  assert(initial.schema === 'rac-disposable-stock-omx-product-ready/v1' && initial.nonce === scope.nonce && initial.bootMode === 'initial' && initial.provider === 'stock-omx' && initial.providerSelected === true && initial.persistedAgentCount === 0);
  assert.deepEqual(initial.namespaces, namespaces);
  assert(initial.bindHost === '127.0.0.1' && initial.compiledCheckout === `${root}/rac` && initial.home === `${root}/home` && initial.codexHome === `${root}/codex` && initial.workspace === `${root}/work` && initial.tmuxSocket === `${root}/tmux/default`);
  assert(initial.baseUrl === `http://127.0.0.1:${initial.port}` && Number.isInteger(initial.port) && initial.port > 0 && initial.port <= 65535 && initial.baseUrl !== parsed.baseUrl);
  assert(closed.schema === 'rac-disposable-stock-omx-product-closed/v1' && closed.closed === true && closed.remainingAgentRecords === 1 && closed.qualificationCleanupComplete === false);
  assert(['instanceId', 'bootId', 'nonce'].every(key => closed[key] === initial[key]));
  assert(ready.bootMode === 'recover' && ready.persistedAgentCount === 1 && ready.baseUrl === parsed.baseUrl && ready.baseUrl === `http://127.0.0.1:${ready.port}`);
  // verify the new controller retains the original fixture and changes only its boot identity
  for (const key of stableReadyKeys) assert.deepEqual(ready[key], initial[key]);
  assert(nativeUuid.test(initial.instanceId) && nativeUuid.test(ready.instanceId) && ready.instanceId !== initial.instanceId);
  assert(/^[a-f0-9]{32}$/u.test(initial.bootId) && /^[a-f0-9]{32}$/u.test(ready.bootId) && ready.bootId !== initial.bootId);
  validateRetainedTarget(former, initial.baseUrl);
  validateRetainedTarget(target, parsed.baseUrl);
  assert(target.agentId === former.agentId && target.conversationId === former.conversationId);
  assert(recovery.schema === 'rac-stock-omx-product-retained-controller-recovery/v1' && recovery.sameNativeOwner === true && recovery.sameLoginInPlace === true && recovery.credentialsCopied === false && recovery.originalFailureNotReclassified === true);
  const cancelled = recovery.cancelled;
  assert(cancelled?.agentId === target.agentId && cancelled.conversationId === target.conversationId && nativeUuid.test(cancelled.turnId) && cancelled.verified === true && cancelled.settled === true && cancelled.outcome === 'cancelled');
  return { target, turnId: cancelled.turnId };
}

// require the original signed named device and an unowned controller before takeover
export function projectRestoreSession(row, active) {
  assert(row !== null && typeof row === 'object' && row.deviceName === device && row.active === active);
  assert(typeof row.csrfToken === 'string' && /^[A-Za-z0-9_-]{16,256}$/u.test(row.csrfToken));
  assert.equal(row.controllingDeviceName, active ? device : undefined);
  return { csrfToken: row.csrfToken, deviceName: device, active };
}

// permit only a one-shot empty takeover for the freshly proved ownerless signed session
export function restoreControlFence() {
  let csrf;
  let sent = false;
  return {
    // arm with the exact existing session, never a new login or replacement identity
    arm(session) { assert(csrf === undefined && !sent); csrf = projectRestoreSession(session, false).csrfToken; },
    // close the write gate on failure and after the operation
    disarm() { csrf = undefined; },
    // route only the one exact method path body and original csrf token
    permit(method, path, raw, search, token) {
      if (csrf === undefined || sent || method !== 'POST' || path !== '/api/auth/take-control' || raw !== '{}' || search !== '' || token !== csrf) return false;
      sent = true;
      csrf = undefined;
      return true;
    },
    // expose only an effect count, never session material
    count() { return sent ? 1 : 0; },
  };
}

// read only the fixed canonical owner-only evidence files below the verified root
async function privateJson(path) {
  const meta = await lstat(path, { bigint: true });
  assert(meta.isFile() && !meta.isSymbolicLink() && meta.uid === BigInt(process.getuid()) && meta.nlink === 1n && (meta.mode & 0o177n) === 0n && meta.size <= 65536n && await realpath(path) === path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // verify inode and content metadata before and after the bounded read
    const same = value => value.dev === meta.dev && value.ino === meta.ino && value.size === meta.size && value.mtimeNs === meta.mtimeNs && value.ctimeNs === meta.ctimeNs;
    assert(same(await handle.stat({ bigint: true })));
    const buffer = Buffer.alloc(Number(meta.size) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    assert(bytesRead === Number(meta.size) && same(await handle.stat({ bigint: true })) && same(await lstat(path, { bigint: true })) && await realpath(path) === path);
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally { await handle.close(); }
}

// bind the helper to the original isolated scope and verified controller recovery
async function loadRecords(parsed) {
  // reject aliased directories or shared writable evidence
  for (const path of [root, `${root}/evidence`, parsed.profilePath]) {
    const meta = await lstat(path);
    assert(meta.isDirectory() && !meta.isSymbolicLink() && meta.uid === process.getuid() && (meta.mode & 0o077) === 0 && await realpath(path) === path);
  }
  const namespaces = {};
  // read only the exact current kernel namespace identities
  for (const name of ['pid', 'net', 'mnt', 'ipc']) namespaces[name] = await readlink(`/proc/self/ns/${name}`);
  const evidence = `${root}/evidence`;
  const files = ['scope.json', 'product-ready-initial.json', 'product-closed-initial.json', 'product-ready-recover.json', 'product-session-target-initial.json', 'product-session-target.json', 'product-retained-recovery.json'];
  const records = [];
  // each record belongs to the exact recovery, not a new owner admission
  for (const file of files) records.push(await privateJson(`${evidence}/${file}`));
  // a terminal recovered controller cannot be restored
  try { await lstat(`${evidence}/product-closed-recover.json`); assert.fail('closed'); }
  catch (error) { assert.equal(error.code, 'ENOENT'); }
  return validateRestoreRecords(parsed, ...records, namespaces, process.getuid());
}

// read and mutate only same-origin product API; never expose raw returned session data
async function request(page, path, method = 'GET', csrf) {
  const result = await page.evaluate(async ({ path, method, csrf }) => {
    const response = await fetch(path, { method, credentials: 'same-origin', signal: AbortSignal.timeout(30_000),
      ...(method === 'POST' ? { body: '{}', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } } : {}) });
    return { status: response.status, text: await response.text() };
  }, { path, method, csrf });
  assert.equal(result.status, 200);
  assert(Buffer.byteLength(result.text) <= 4 * 1024 * 1024);
  return JSON.parse(result.text);
}

// the recovered owner is unchanged, settled and free of unresolved work
export function validateRestoredInventory(target, turnId, dashboard, queue, transcript) {
  const state = projectRetainedState(target, dashboard, queue, transcript);
  assert(state.settled && state.latestSettledId === `${turnId}:settled` && state.latestSettledOutcome === 'cancelled');
  return state;
}

// execute exactly one explicit own-control operation without prompting or reconnecting the agent
async function run(parsed) {
  let browser, page, fence, receipt;
  let violation = false;
  let failed = false;
  let gate = 'restore-target';
  try {
    const { target, turnId } = await loadRecords(parsed);
    const origin = new URL(parsed.baseUrl);
    const prefix = `/api/agents/${target.agentId}`;
    fence = restoreControlFence();
    gate = 'restore-browser';
    browser = await chromium.launchPersistentContext(parsed.profilePath, { headless: true, serviceWorkers: 'block', args: ['--disable-gpu'] });
    browser.setDefaultTimeout(30_000);
    browser.setDefaultNavigationTimeout(30_000);
    const reads = new Set(['/healthz', '/favicon.ico', '/api/auth/session', '/api/dashboard', `${prefix}/queued-prompts`, `${prefix}/transcript?limit=200`]);
    // exclude every other origin, read endpoint and mutation
    await browser.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      // allow harmless internal browser pages only
      if (['about:', 'data:'].includes(url.protocol) && ['GET', 'HEAD'].includes(method)) return route.continue();
      // restrict the exact origin and direct reads used by this helper
      if (url.origin === origin.origin && ['GET', 'HEAD'].includes(method) && reads.has(url.pathname + url.search)) return route.continue();
      // the only effect is the exact signed ownerless control claim
      if (url.origin === origin.origin && fence.permit(method, url.pathname, req.postData(), url.search, req.headers()['x-csrf-token'])) return route.continue();
      violation = true;
      return route.abort('blockedbyclient');
    });
    // no live dashboard socket or model traffic is necessary for this operation
    await browser.routeWebSocket('**/*', socket => { violation = true; void socket.close({ code: 1008, reason: 'excluded' }); });
    assert(browser.pages().length <= 1);
    page = browser.pages()[0] ?? await browser.newPage();
    await page.goto(`${parsed.baseUrl}/healthz`, { waitUntil: 'domcontentloaded' });
    gate = 'restore-ownerless-session';
    const initial = projectRestoreSession(await request(page, '/api/auth/session'), false);
    const latest = await request(page, '/api/auth/session');
    assert.deepEqual(projectRestoreSession(latest, false), initial);
    assert(!violation);
    gate = 'restore-control';
    fence.arm(latest);
    const taken = projectRestoreSession(await request(page, '/api/auth/take-control', 'POST', initial.csrfToken), true);
    assert.equal(taken.csrfToken, initial.csrfToken);
    assert(fence.count() === 1 && !violation);
    gate = 'restore-readback';
    assert.deepEqual(projectRestoreSession(await request(page, '/api/auth/session'), true), taken);
    const first = await request(page, '/api/dashboard');
    const queue = await request(page, `${prefix}/queued-prompts`);
    const transcript = await request(page, `${prefix}/transcript?limit=200`);
    const state = validateRestoredInventory(target, turnId, first, queue, transcript);
    assert.deepEqual(validateRestoredInventory(target, turnId, await request(page, '/api/dashboard'), queue, transcript), state);
    assert.deepEqual(projectRestoreSession(await request(page, '/api/auth/session'), true), taken);
    assert(!violation);
    receipt = { schema: 'rac-stock-omx-product-restore-control-browser/v1', agentId: target.agentId, conversationId: target.conversationId,
      turnId, takeControlWrites: 1, sameBrowserDevice: true, sameSignedSession: true, previouslyOwnerless: true, activeAfter: true,
      sameAgent: true, sameConversation: true, settled: true, cancelledTurnRetained: true, questionWrites: 0, promptWrites: 0, reconnectWrites: 0, closeWrites: 0 };
  } catch { failed = true; }
  finally {
    fence?.disarm();
    // stop only the browser process and keep the native owner untouched
    try { if (page !== undefined) await parkProductBrowser(page); } catch { failed = true; }
    try { if (browser !== undefined) await browser.close(); } catch { failed = true; }
  }
  // emit only fixed receipt fields; failure cannot authorize an automatic retry
  if (failed || violation || receipt === undefined) {
    process.stdout.write(`${JSON.stringify({ schema: 'rac-stock-omx-product-restore-control-browser/v1', status: 'refused', gate: violation ? 'restore-fence' : gate, takeControlWrites: fence?.count() ?? 0 })}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  return 0;
}

// imports remain side-effect free for offline qualification tests
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { process.exitCode = await run(parseRestoreControlArgs(process.argv.slice(2))); }
  catch { process.stdout.write('{"schema":"rac-stock-omx-product-restore-control-browser/v1","status":"refused","gate":"restore-arguments","takeControlWrites":0}\n'); process.exitCode = 1; }
}
