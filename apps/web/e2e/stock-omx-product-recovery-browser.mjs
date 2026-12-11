// qualify a real controller restart against one independently retained native holder
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { link, lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { activateStockOmxProductBrowser, blockedStockQualificationHousekeeping } from './stock-omx-product-activation-browser.mjs';
import { parkProductBrowser, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';

const root = '/tmp/s-000000000001';
const evidence = `${root}/evidence`;
const device = 'Disposable stock OMX qualification';
let phase = 'arguments';

// require both genuine installed workflow commands to retain typed prompt authority
export function verifyRecoveryWorkflowCommands(catalog) {
  assert(catalog !== null && typeof catalog === 'object' && Array.isArray(catalog.commands) && catalog.commands.length <= 512);
  // a duplicate or unavailable row cannot prove recovered native typed skill support
  for (const skill of ['$oh-my-codex:deep-interview', '$oh-my-codex:ralplan']) {
    const rows = catalog.commands.filter(row => row?.value === skill);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.unavailable, undefined);
    assert.deepEqual(row.descriptor, { rowId: `skill:${skill}`, actionId: `native:skill:${skill}`,
      actionKind: 'prompt', effectScope: 'conversation', authority: 'operator', precondition: 'idle', confirmation: 'none' });
  }
  return true;
}

// load only private bounded machine receipts from the fixed scope
async function privateJson(path) {
  const meta = await lstat(path);
  assert(meta.isFile() && !meta.isSymbolicLink() && meta.uid === process.getuid() && (meta.mode & 0o177) === 0 && meta.size <= 16 * 1024);
  assert.equal(await realpath(path), path);
  return JSON.parse(await readFile(path, 'utf8'));
}

// verify the same native owner before either controller transition
async function checkpoint(page, name, candidate) {
  await parkProductBrowser(page);
  const path = `${evidence}/product-recovery-${name}-candidate.json`;
  const temp = `${path}.tmp`;
  const raw = JSON.stringify(candidate);
  assert(Buffer.byteLength(raw) <= 16 * 1024);
  await writeFile(temp, raw, { flag: 'wx', mode: 0o600 });
  try { await link(temp, path); } finally { await unlink(temp); }
  const deadline = Date.now() + 45_000;
  // wait only for the independent supervisor's bounded machine proof
  while (Date.now() < deadline) {
    try {
      const proof = await privateJson(`${evidence}/product-recovery-${name}-proof.json`);
      assert.equal(proof.schema, 'rac-stock-omx-product-recovery-proof/v1');
      assert.equal(proof.step, name);
      assert.equal(proof.verified, true);
      return;
    } catch (error) {
      // invalid evidence cannot be retried as missing
      if (error?.code !== 'ENOENT') throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('private controller recovery proof unavailable');
}

// use the exact real product session, never direct native or synthetic state
async function request(page, path, method = 'GET', csrf, body) {
  return await page.evaluate(async ({ path, method, csrf, body }) => {
    const response = await fetch(path, { method, credentials: 'same-origin', signal: AbortSignal.timeout(120_000),
      headers: method === 'GET' ? {} : { 'x-csrf-token': csrf, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  }, { path, method, csrf, body });
}

// decode bounded JSON only within the private browser
async function read(page, path) {
  const response = await request(page, path);
  assert.equal(response.status, 200);
  assert(Buffer.byteLength(response.text) <= 256 * 1024);
  return JSON.parse(response.text);
}

// retain the initial real owner, never skip its independent checkpoint
async function initial(parsed) {
  phase = 'initial-owner';
  return await activateStockOmxProductBrowser(parsed, {
    retainOwnerForControllerRecovery: true,
    permitMutation: () => false,
    async afterOwner({ page, session, agent, report }) {
      const panel = await verifyProductAgentPanel({ page, baseUrl: parsed.baseUrl, csrfToken: session.csrfToken, agentId: agent.id, threadId: agent.conversationId });
      phase = 'initial-typed-workflow-commands';
      const typedWorkflowCommands = verifyRecoveryWorkflowCommands(await read(page, `/api/agents/${agent.id}/commands`));
      await checkpoint(page, 'initial', { ...report, ...panel, browserParked: true, typedWorkflowCommands });
    },
  });
}

// re-open the identical browser device against only the supervisor-proved private new origin
async function recovered(parsed) {
  const target = await privateJson(`${evidence}/product-recovery-target.json`);
  assert.deepEqual(Object.keys(target).sort(), ['agentId', 'baseUrl', 'conversationId', 'schema']);
  assert.equal(target.schema, 'rac-stock-omx-product-recovery-target/v1');
  assert.equal(target.baseUrl, parsed.baseUrl);
  assert.match(target.agentId, /^[0-9a-f-]{36}$/u);
  assert.match(target.conversationId, /^[0-9a-f-]{36}$/u);
  const origin = new URL(parsed.baseUrl);
  const prefix = `/api/agents/${target.agentId}`;
  let reconnectKey;
  let takeControlWrites = 0;
  let reconnectWrites = 0;
  let closeWrites = 0;
  const violations = [];
  const context = await chromium.launchPersistentContext(parsed.profilePath, { headless: true, serviceWorkers: 'block', viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1, reducedMotion: 'reduce', args: ['--disable-gpu'] });
  try {
    context.setDefaultTimeout(30_000);
    context.setDefaultNavigationTimeout(30_000);
    await context.route('**/*', route => {
      const r = route.request();
      const url = new URL(r.url());
      const method = r.method();
      // no other product origin, model endpoint or native transport is reachable
      if (url.origin !== origin.origin && url.protocol !== 'data:' && url.protocol !== 'about:') { violations.push('off-origin'); return route.abort('blockedbyclient'); }
      const refuse = () => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Excluded disposable qualification action' }) });
      // exclude unrelated update probes and browser bookkeeping without faking network outages
      if (url.origin === origin.origin && method === 'GET' && ['/api/agents/updates', '/api/server/update-available'].includes(url.pathname)) return refuse();
      if (url.origin === origin.origin && url.pathname.startsWith('/api/') && method !== 'GET' && method !== 'HEAD') {
        let body;
        try { if (r.postData() !== null && Buffer.byteLength(r.postData()) <= 65_536) body = r.postDataJSON(); } catch { body = undefined; }
        if (blockedStockQualificationHousekeeping(method, url.pathname, body, target.agentId) !== undefined) return refuse();
        if (method === 'POST' && url.pathname === '/api/dashboard/ticket') return route.continue();
        // the one previously named browser explicitly reclaims its private controller
        if (phase === 'restore-control' && method === 'POST' && url.pathname === '/api/auth/take-control' && takeControlWrites === 0 && body !== null && typeof body === 'object' && Object.keys(body).length === 0) { takeControlWrites += 1; return route.continue(); }
        // an actual disconnected row alone can authorize its exact server-minted recovery key
        if (phase === 'reconnect' && method === 'POST' && url.pathname === `${prefix}/reconnect-holder` && reconnectWrites === 0 && reconnectKey !== undefined && body !== null && typeof body === 'object' && Object.keys(body).join(',') === 'recoveryProcessKey' && body.recoveryProcessKey === reconnectKey) { reconnectWrites += 1; return route.continue(); }
        // exact final close only after the independent same-holder supervisor proof
        if (phase === 'close' && method === 'DELETE' && url.pathname === prefix && closeWrites === 0) { closeWrites += 1; return route.continue(); }
        violations.push('forbidden-mutation');
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    await context.routeWebSocket(url => url.protocol !== 'ws:' || url.host !== origin.host, socket => {
      violations.push('off-origin-websocket');
      void socket.close({ code: 1008, reason: 'off-origin blocked' });
    });
    const page = context.pages()[0] ?? await context.newPage();
    phase = 'restore-session';
    await page.goto(parsed.baseUrl, { waitUntil: 'domcontentloaded' });
    let session = await read(page, '/api/auth/session');
    assert.equal(session.deviceName, device);
    assert.match(session.csrfToken, /^[A-Za-z0-9_-]{16,256}$/u);
    // the helper's new control service can require explicit takeover by that same named session
    if (!session.active) {
      phase = 'restore-control';
      const taken = await request(page, '/api/auth/take-control', 'POST', session.csrfToken, {});
      assert.equal(taken.status, 200);
      session = JSON.parse(taken.text);
      assert.equal(session.active, true);
      assert.equal(session.deviceName, device);
      await page.goto(parsed.baseUrl, { waitUntil: 'domcontentloaded' });
    }
    // one recovered product row, never a new launch or a selected sibling
    const readAgent = async () => {
      const dashboard = await read(page, '/api/dashboard');
      assert(Array.isArray(dashboard.agents) && dashboard.agents.length === 1);
      const [agent] = dashboard.agents;
      assert.equal(agent.id, target.agentId);
      assert.equal(agent.conversationId, target.conversationId);
      assert.equal(agent.kind, 'omx');
      assert.equal(agent.transport, 'structured');
      return agent;
    };
    phase = 'read-recovery';
    let agent = await readAgent();
    // ordinary startup reattach may succeed without creating an operator reconnect action
    if (agent.structured?.nativeHolderReconnect === true) {
      phase = 'reconnect';
      reconnectKey = agent.recoveryProcessKey;
      assert.match(reconnectKey, /^[A-Za-z0-9_-]{43}$/u);
      const resumed = await request(page, `${prefix}/reconnect-holder`, 'POST', session.csrfToken, { recoveryProcessKey: reconnectKey });
      assert.equal(resumed.status, 204);
      agent = await readAgent();
    }
    phase = 'same-holder-proof';
    assert.equal(agent.structured?.lifecycle, 'live');
    assert.equal(agent.attention, 'finished');
    await verifyProductAgentPanel({ page, baseUrl: parsed.baseUrl, csrfToken: session.csrfToken, agentId: target.agentId, threadId: target.conversationId });
    const transcript = await read(page, `${prefix}/transcript?limit=200`);
    assert(Array.isArray(transcript.items) && transcript.items.length === 1);
    assert.equal(transcript.items[0].kind, 'settled');
    assert.equal(transcript.items[0].outcome, 'done');
    assert.deepEqual(await read(page, `${prefix}/prompt-history`), { prompts: [] });
    assert.deepEqual(await read(page, `${prefix}/queued-prompts`), { prompts: [] });
    phase = 'recovered-typed-workflow-commands';
    const typedWorkflowCommands = verifyRecoveryWorkflowCommands(await read(page, `${prefix}/commands`));
    await checkpoint(page, 'reattached', { typedWorkflowCommands, agentId: target.agentId, conversationId: target.conversationId, settledTurnId: transcript.items[0].id.slice(0, -8), reconnectWrites });
    await page.goto(parsed.baseUrl, { waitUntil: 'domcontentloaded' });
    phase = 'close';
    const closed = await request(page, prefix, 'DELETE', session.csrfToken);
    assert.equal(closed.status, 204);
    assert.equal(closed.text, '');
    const final = await read(page, '/api/dashboard');
    assert.deepEqual(final.agents, []);
    assert.equal(closeWrites, 1);
    assert.deepEqual(violations, []);
    return { schema: 'rac-stock-omx-product-recovery-browser/v1', sameDevice: true, sameAgent: true, sameConversation: true, renderedAgentPanel: true, typedWorkflowCommands, takeControlWrites, reconnectWrites, finalAgentCount: 0, closeStatus: 204 };
  } finally {
    await context.close();
  }
}

// the two fixed browser invocations cannot accept another origin or profile coordinate
async function main() {
  const argv = process.argv.slice(2);
  assert.equal(argv.length, 10);
  assert.deepEqual([argv[0], argv[2], argv[4], argv[6], argv[8]], ['--base-url', '--password-file', '--profile-path', '--expected-hooks-file', '--phase']);
  const parsed = { baseUrl: argv[1], passwordFile: argv[3], profilePath: argv[5], expectedHooksFile: argv[7] };
  assert.match(parsed.baseUrl, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
  assert.equal(parsed.passwordFile, `${root}/auth/product-password`);
  assert.equal(parsed.profilePath, `${root}/browser`);
  assert.equal(parsed.expectedHooksFile, `${evidence}/product-activation-expected-hooks.json`);
  assert(['initial', 'recover'].includes(argv[9]));
  const result = argv[9] === 'initial' ? await initial(parsed) : await recovered(parsed);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

// contain any actual browser failure to a content-free stage
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main().catch(() => { process.stderr.write(`stock product recovery browser failed: ${phase}\n`); process.exitCode = 1; });
}
