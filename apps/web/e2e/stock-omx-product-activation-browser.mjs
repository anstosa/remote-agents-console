// exercise the approved stock OMX trust and no-model activation through the real product API
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const fixedRoot = '/tmp/s-000000000001';
const expectedReviewDigest = 'sha256:af5135649d9abd5567204b8e58d64df370ceec815578bac8939d80fde95a1a5f';
const fixtureDeviceName = 'Disposable stock OMX qualification';
const fixedMutations = new Set([
  '/api/auth/login', '/api/dashboard/ticket', '/api/launch/hooks/review',
  '/api/launch/hooks/trust', '/api/agents/launch',
]);
const agentClosePath = /^\/api\/agents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

// recognize only known UI housekeeping attempts which must remain blocked in qualification
export function blockedStockQualificationHousekeeping(method, path, body, selectedAgentId) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const keys = Object.keys(body);
  // theme writes are unrelated to the selected native conversation
  if (method === 'PUT' && path === '/api/console/theme' && keys.length === 1 && keys[0] === 'theme' && ['mocha', 'latte'].includes(body.theme)) return 'theme';
  // push receipt storage is outside the disposable qualification mutation contract
  if (method === 'POST' && path === '/api/push/receipts' && keys.length === 1 && keys[0] === 'records' && Array.isArray(body.records) && body.records.length <= 100) return 'push-receipts';
  // focusing a selected agent can attempt to dismiss a completion notification locally
  if (method === 'POST' && selectedAgentId !== undefined && path === `/api/agents/${selectedAgentId}/notifications/dismiss`
      && (keys.length === 0 || keys.length === 1 && keys[0] === 'completionId' && typeof body.completionId === 'string' && body.completionId.length <= 4096)) return 'notification-dismiss';
  return undefined;
}

// require one owner-only regular fixture file before reading it
async function privateFile(path) {
  const metadata = await lstat(path);
  // links, foreign ownership and permissive modes cannot carry fixture evidence
  assert(metadata.isFile() && !metadata.isSymbolicLink());
  assert.equal(metadata.uid, process.getuid());
  assert.equal(metadata.mode & 0o177, 0);
  assert.equal(await realpath(path), path);
}

// retain the exact product-visible review fields in their fixed order
function publicHook(row, trustStatus) {
  const expanded = value => typeof value === 'string' ? value.replaceAll('<private>', fixedRoot) : value;
  return {
    event: row.eventName,
    source: row.source,
    sourcePath: expanded(row.sourcePath),
    handler: row.handlerType,
    trustStatus,
    selectable: trustStatus === 'untrusted',
    ...(row.matcher === null ? {} : { matcher: row.matcher }),
    ...(row.pluginId === null ? {} : { pluginId: row.pluginId }),
    ...(row.command === null ? {} : { command: expanded(row.command) }),
  };
}

// compare one live product preview with all ten approved normalized rows
function exactPreview(review, expected, trustStatus) {
  assert.match(review.reviewId, /^review_[0-9a-f-]{36}$/u);
  assert.equal(review.profile, `${fixedRoot}/codex`);
  assert(Array.isArray(review.hooks));
  assert.equal(review.hooks.length, 10);
  assert.deepEqual(review.hooks.map(({ id: _id, ...row }) => row), expected.map(row => publicHook(row, trustStatus)));
  const ids = new Set();
  // every opaque id must uniquely select one reviewed row
  for (const hook of review.hooks) {
    assert.match(hook.id, /^hook_[a-f0-9]{24}$/u);
    assert(!ids.has(hook.id));
    ids.add(hook.id);
  }
  return [...ids];
}

// hash only approved normalized rows, never private credentials or native output
function hookDigest(rows) {
  return `sha256:${createHash('sha256').update(JSON.stringify(rows)).digest('hex')}`;
}

// issue one same-origin JSON request from the authenticated product page
async function productRequest(page, csrf, path, method = 'GET', body) {
  return await page.evaluate(async ({ csrf, path, method, body }) => {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      // only machine HTTP readiness is bounded; no human question is involved here
      signal: AbortSignal.timeout(path === '/api/agents/launch' ? 120_000 : 30_000),
      headers: method === 'GET' ? {} : {
        'x-csrf-token': csrf,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, cacheControl: response.headers.get('cache-control'), text: await response.text() };
  }, { csrf, path, method, body });
}

// decode one bounded product response without leaking it to diagnostics
function responseJson(response, maximum = 256 * 1024) {
  assert(Buffer.byteLength(response.text) <= maximum);
  return JSON.parse(response.text);
}

// retain only one stable public product error code when an expected request is refused
function refineFailurePhase(current, response) {
  try {
    const code = responseJson(response, 64 * 1024).error;
    const fixed = new Map([
      ['Could not start a new agent session.', 'launch_refused'],
      ['The replacement Agent could not start safely. Open its log for details.', 'launch_failed_after_start'],
    ]).get(code);
    return fixed !== undefined ? `${current}-${fixed}`
      : typeof code === 'string' && /^[a-z0-9_]{1,64}$/u.test(code) ? `${current}-${code}` : current;
  } catch {
    return current;
  }
}

// map one product-owned failed lifecycle reason to a fixed no-content diagnostic
async function refineFailedAgentPhase(page, csrf, current) {
  const response = await productRequest(page, csrf, '/api/dashboard');
  if (response.status !== 200) return current;
  const dashboard = responseJson(response);
  const agent = Array.isArray(dashboard.agents) && dashboard.agents.length === 1 ? dashboard.agents[0] : undefined;
  if (agent?.structured?.lifecycle !== 'failed') return current;
  const category = new Map([
    ['Its native holder proof could not be persisted.', 'holder_proof_persist'],
    ['Its genuine OMX owner control was not established.', 'owner_control_missing'],
    ['Its stock OMX owner control was invalid.', 'stock_owner_control'],
    ['Its stock OMX native owner could not be proved.', 'stock_owner_unproved'],
    ['Its stock OMX owner proof could not be persisted.', 'stock_owner_persist'],
    ['Its process did not report in after starting.', 'process_report_timeout'],
  ]).get(agent.structured.reason);
  return category === undefined ? current : `${current}-${category}`;
}

// authenticate, commit the exact review, launch New and close it through the product
export async function activateStockOmxProductBrowser({ baseUrl, passwordFile, profilePath, expectedHooksFile }, options = {}) {
  const origin = new URL(baseUrl);
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
  assert.equal(passwordFile, `${fixedRoot}/auth/product-password`);
  assert.equal(profilePath, `${fixedRoot}/browser`);
  assert.equal(expectedHooksFile, `${fixedRoot}/evidence/product-activation-expected-hooks.json`);
  await Promise.all([privateFile(passwordFile), privateFile(expectedHooksFile)]);
  assert.equal(await realpath(profilePath), profilePath);
  const profile = await lstat(profilePath);
  assert(profile.isDirectory() && !profile.isSymbolicLink());
  assert.equal(profile.uid, process.getuid());
  assert.equal(profile.mode & 0o077, 0);
  const password = await readFile(passwordFile, 'utf8');
  assert.match(password, /^[A-Za-z0-9_-]{32,128}$/u);
  const expectedDocument = JSON.parse(await readFile(expectedHooksFile, 'utf8'));
  assert.deepEqual(Object.keys(expectedDocument).sort(), ['approvedReviewDigest', 'hooks', 'schema']);
  assert.equal(expectedDocument.schema, 'rac-stock-omx-product-activation-hooks/v1');
  assert.equal(expectedDocument.approvedReviewDigest, expectedReviewDigest);
  assert(Array.isArray(expectedDocument.hooks) && expectedDocument.hooks.length === 10);
  const violations = [];
  const mutations = [];
  const extraMutations = [];
  const blockedHousekeeping = { theme: 0, 'push-receipts': 0, 'notification-dismiss': 0 };
  let selectedAgentId;
  let deviceNamingWrites = 0;
  let ordinaryPromptWrites = 0;
  let phase = 'browser-launch';
  // record only fixed machine milestones for an interrupted private browser
  const markPhase = value => { phase = value; process.stderr.write(`[stock product activation stage] ${value}\n`); };
  markPhase(phase);
  let httpStatus;
  // keep the real rendered UI on a bounded software-rendering surface in the private tmpfs
  const context = await chromium.launchPersistentContext(profilePath, { headless: true, serviceWorkers: 'block', viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1, reducedMotion: 'reduce', args: ['--disable-gpu'] });
  try {
    context.setDefaultTimeout(30_000);
    context.setDefaultNavigationTimeout(30_000);
    // discard every cookie from the earlier profile-review process
    await context.clearCookies();
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      // the browser may reach only this private product origin
      if (url.origin !== origin.origin && url.protocol !== 'data:' && url.protocol !== 'about:') {
        violations.push('off-origin-http');
        return route.abort('blockedbyclient');
      }
      // an explicit refusal must not masquerade as a transport outage in the real console
      const denyExcluded = () => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Excluded disposable qualification action' }) });
      // update discovery is excluded from this disposable profile; do not start background host probes
      if (url.origin === origin.origin && method === 'GET' && ['/api/agents/updates', '/api/server/update-available'].includes(url.pathname)) return denyExcluded();
      // admit only the reviewed product mutations and the exact returned-agent close
      // hook status is an exact read-only POST and carries no trust authority
      if (url.origin === origin.origin && method === 'POST' && url.pathname === '/api/launch/hooks/status') return route.continue();
      if (url.origin === origin.origin && url.pathname.startsWith('/api/') && method !== 'GET' && method !== 'HEAD') {
        // rendered real-question navigation may issue these local bookkeeping attempts; none reaches the server
        {
          const raw = request.postData();
          let body;
          if (raw !== null && Buffer.byteLength(raw) <= 65_536) {
            try { body = request.postDataJSON(); } catch { body = undefined; }
          }
          const category = blockedStockQualificationHousekeeping(method, url.pathname, body, selectedAgentId);
          if (category !== undefined) {
            blockedHousekeeping[category] += 1;
            return denyExcluded();
          }
        }
        mutations.push(`${method} ${url.pathname}`);
        let allowed = fixedMutations.has(url.pathname) || method === 'DELETE' && agentClosePath.test(url.pathname) && url.pathname === `/api/agents/${selectedAgentId}`;
        // the fresh, already-active disposable login needs one local device-name acknowledgement
        if (!allowed && method === 'POST' && url.pathname === '/api/auth/take-control' && selectedAgentId === undefined && deviceNamingWrites === 0) {
          let naming;
          try { naming = request.postDataJSON(); } catch { naming = undefined; }
          if (naming !== null && typeof naming === 'object' && Object.keys(naming).join(',') === 'deviceName' && naming.deviceName === fixtureDeviceName) {
            deviceNamingWrites += 1;
            allowed = true;
          }
        }
        // only the fixed qualification callback may permit a selected-agent mutation after owner proof
        if (!allowed && selectedAgentId !== undefined && typeof options.permitMutation === 'function' && method === 'POST' && url.pathname.startsWith(`/api/agents/${selectedAgentId}/`)) {
          let body;
          try { body = request.postDataJSON(); } catch { body = undefined; }
          allowed = options.permitMutation({ method, path: url.pathname, body }) === true;
          if (allowed) {
            extraMutations.push(`${method} ${url.pathname}`);
            if (url.pathname.endsWith('/prompt') && typeof body?.prompt === 'string' && !body.prompt.startsWith('/')) ordinaryPromptWrites += 1;
          }
        }
        // only the lineage runner may close its independently discovered fork child
        if (!allowed && selectedAgentId !== undefined && method === 'DELETE' && agentClosePath.test(url.pathname) && typeof options.permitAdditionalAgentClose === 'function' && options.permitAdditionalAgentClose(url.pathname) === true) {
          allowed = true;
          extraMutations.push(`${method} ${url.pathname}`);
        }
        // prompt, control, account and all other mutations remain impossible
        if (!allowed) {
          violations.push('forbidden-mutation');
          return route.abort('blockedbyclient');
        }
      }
      return route.continue();
    });
    // keep the actual same-origin dashboard socket direct; intercept and block only off-origin sockets
    await context.routeWebSocket(url => url.protocol !== 'ws:' || url.host !== origin.host, socket => {
      violations.push('off-origin-websocket');
      void socket.close({ code: 1008, reason: 'off-origin blocked' });
    });
    const page = context.pages()[0] ?? await context.newPage();
    markPhase('login-ui');
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /^Log in/u }).click();
    await page.getByLabel('Password').fill(password);
    const login = page.waitForResponse(response => response.url() === `${baseUrl}/api/auth/login` && response.request().method() === 'POST');
    await page.getByRole('button', { name: /^Authenticate/u }).click();
    const loginResponse = await login;
    httpStatus = loginResponse.status();
    assert.equal(loginResponse.status(), 200);
    let session = await loginResponse.json();
    assert.equal(session.active, true);
    assert.match(session.csrfToken, /^[A-Za-z0-9_-]{16,256}$/u);
    // an authenticated unnamed browser remains in the naming screen, not the dashboard
    markPhase('device-name-ui');
    assert.equal(session.deviceName, undefined);
    await page.getByLabel('Device name').fill(fixtureDeviceName);
    const named = page.waitForResponse(response => response.url() === `${baseUrl}/api/auth/take-control` && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save device name', exact: true }).click();
    const namedResponse = await named;
    httpStatus = namedResponse.status();
    assert.equal(httpStatus, 200);
    session = await namedResponse.json();
    assert.equal(session.active, true);
    assert.equal(session.deviceName, fixtureDeviceName);
    assert.match(session.csrfToken, /^[A-Za-z0-9_-]{16,256}$/u);
    markPhase('empty-dashboard');
    const initialDashboard = await productRequest(page, session.csrfToken, '/api/dashboard');
    httpStatus = initialDashboard.status;
    assert.equal(initialDashboard.status, 200);
    const initial = responseJson(initialDashboard);
    assert(Array.isArray(initial.agents));
    assert.equal(initial.agents.length, 0);
    markPhase('approved-hook-preview');
    const target = { target: { type: 'scratch' }, kind: 'omx' };
    const preview = await productRequest(page, session.csrfToken, '/api/launch/hooks/review', 'POST', target);
    httpStatus = preview.status;
    assert.equal(preview.status, 200);
    assert.equal(preview.cacheControl, 'no-store');
    const review = responseJson(preview);
    const selectedIds = exactPreview(review, expectedDocument.hooks, 'untrusted');
    markPhase('approved-hook-commit');
    const commit = await productRequest(page, session.csrfToken, '/api/launch/hooks/trust', 'POST', {
      ...target, reviewId: review.reviewId, selectedIds, confirmed: true,
    });
    httpStatus = commit.status;
    // expose only the product's stable trust refusal code through the bounded phase diagnostic
    if (commit.status !== 200) phase = refineFailurePhase(phase, commit);
    assert.equal(commit.status, 200);
    assert.equal(commit.cacheControl, 'no-store');
    assert.deepEqual(responseJson(commit), { trusted: 10 });
    markPhase('trusted-hook-readback');
    const readback = await productRequest(page, session.csrfToken, '/api/launch/hooks/review', 'POST', target);
    httpStatus = readback.status;
    assert.equal(readback.status, 200);
    assert.equal(readback.cacheControl, 'no-store');
    exactPreview(responseJson(readback), expectedDocument.hooks, 'trusted');
    markPhase('new-omx-launch');
    const launched = await productRequest(page, session.csrfToken, '/api/agents/launch', 'POST', { kind: 'omx' });
    httpStatus = launched.status;
    // retain only a fixed native launch refusal code, never a private launch body
    if (launched.status !== 201) {
      phase = refineFailurePhase(phase, launched);
      if (phase.endsWith('-launch_failed_after_start')) phase = await refineFailedAgentPhase(page, session.csrfToken, phase);
    }
    assert.equal(launched.status, 201);
    const launchReceipt = responseJson(launched, 64 * 1024);
    assert.deepEqual(Object.keys(launchReceipt), ['agentId']);
    assert.match(launchReceipt.agentId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    selectedAgentId = launchReceipt.agentId;
    markPhase('live-product-agent');
    const liveDashboard = await productRequest(page, session.csrfToken, '/api/dashboard');
    httpStatus = liveDashboard.status;
    assert.equal(liveDashboard.status, 200);
    const live = responseJson(liveDashboard);
    assert(Array.isArray(live.agents));
    assert.equal(live.agents.length, 1);
    const [agent] = live.agents;
    assert.equal(agent.id, launchReceipt.agentId);
    assert.equal(agent.kind, 'omx');
    assert.equal(agent.transport, 'structured');
    assert.equal(agent.home, `${fixedRoot}/work`);
    assert.equal(agent.structured?.lifecycle, 'live');
    assert.match(agent.conversationId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu);
    markPhase('no-ordinary-prompt');
    const transcriptResponse = await productRequest(page, session.csrfToken, `/api/agents/${launchReceipt.agentId}/transcript?limit=200`);
    httpStatus = transcriptResponse.status;
    assert.equal(transcriptResponse.status, 200);
    const transcript = responseJson(transcriptResponse);
    assert(Array.isArray(transcript.items) && transcript.items.length === 1);
    const bootstrapItem = transcript.items[0];
    assert.equal(typeof bootstrapItem?.id, 'string');
    assert(bootstrapItem.id.endsWith(':settled'));
    const bootstrapTurnId = bootstrapItem.id.slice(0, -':settled'.length);
    assert.match(bootstrapTurnId, /^[A-Za-z0-9._:-]{1,160}$/u);
    assert.deepEqual(bootstrapItem, { id: `${bootstrapTurnId}:settled`, kind: 'settled', outcome: 'done' });
    assert.equal(transcript.earlier, 0);
    assert.equal(transcript.latestAnswer, undefined);
    const promptHistoryResponse = await productRequest(page, session.csrfToken, `/api/agents/${launchReceipt.agentId}/prompt-history`);
    httpStatus = promptHistoryResponse.status;
    assert.equal(promptHistoryResponse.status, 200);
    assert.deepEqual(responseJson(promptHistoryResponse), { prompts: [] });
    const queuedResponse = await productRequest(page, session.csrfToken, `/api/agents/${launchReceipt.agentId}/queued-prompts`);
    httpStatus = queuedResponse.status;
    assert.equal(queuedResponse.status, 200);
    assert.deepEqual(responseJson(queuedResponse), { prompts: [] });
    const ownerReport = {
      schema: 'rac-stock-omx-product-activation-browser/v1',
      authenticated: true,
      deviceNamed: deviceNamingWrites === 1,
      approvedReviewDigest: expectedDocument.approvedReviewDigest,
      hookInventory: { count: 10, digest: hookDigest(expectedDocument.hooks), trustedReadback: true },
      trustWrites: 10,
      agentId: launchReceipt.agentId,
      conversationId: agent.conversationId,
      liveAgent: { kind: agent.kind, transport: agent.transport, lifecycle: agent.structured.lifecycle },
      bootstrapTranscriptItems: transcript.items.length,
      bootstrapTurnId,
      ordinaryPromptWrites: 0,
      explicitModelSelections: 0,
    };
    // default activation performs no ordinary prompt; the real runner separately proves and opens its gate
    if (options.afterOwner !== undefined) {
      assert.equal(typeof options.afterOwner, 'function');
      markPhase('qualification-after-owner');
      await options.afterOwner({ page, session, agent, launchReceipt, report: ownerReport });
    }
    // a controller recovery runner retains only this independently proved stopped owner
    if (options.retainOwnerForControllerRecovery === true) {
      assert.equal(typeof options.afterOwner, 'function');
      assert.equal(page.url(), 'about:blank');
      assert.equal(ordinaryPromptWrites, 0);
      assert.deepEqual(mutations.filter(value => value !== 'POST /api/dashboard/ticket'), [
        'POST /api/auth/login', 'POST /api/auth/take-control', 'POST /api/launch/hooks/review', 'POST /api/launch/hooks/trust',
        'POST /api/launch/hooks/review', 'POST /api/agents/launch',
      ]);
      assert.deepEqual(violations, []);
      return { ...ownerReport, blockedHousekeeping, retainedForControllerRecovery: true };
    }
    markPhase('product-close');
    const closed = await productRequest(page, session.csrfToken, `/api/agents/${launchReceipt.agentId}`, 'DELETE');
    httpStatus = closed.status;
    assert.equal(closed.status, 204);
    assert.equal(closed.text, '');
    const finalDashboard = await productRequest(page, session.csrfToken, '/api/dashboard');
    httpStatus = finalDashboard.status;
    assert.equal(finalDashboard.status, 200);
    const final = responseJson(finalDashboard);
    assert(Array.isArray(final.agents));
    assert.equal(final.agents.length, 0);
    markPhase('mutation-fence');
    const consequential = mutations.filter(value => value !== 'POST /api/dashboard/ticket');
    assert.deepEqual(consequential, [
      'POST /api/auth/login', 'POST /api/auth/take-control', 'POST /api/launch/hooks/review', 'POST /api/launch/hooks/trust',
      'POST /api/launch/hooks/review', 'POST /api/agents/launch', ...extraMutations, `DELETE /api/agents/${launchReceipt.agentId}`,
    ]);
    assert.deepEqual(violations, []);
    return {
      ...ownerReport,
      ordinaryPromptWrites,
      ...(extraMutations.length === 0 ? {} : { extraMutationCount: extraMutations.length }),
      blockedHousekeeping,
      finalAgentCount: final.agents.length,
      closeStatus: closed.status,
    };
  } catch (error) {
    // expose only a fixed phase and status, never native output, commands or credentials
    process.stderr.write(`stock product activation browser failed: ${phase}${Number.isInteger(httpStatus) ? `:${httpStatus}` : ''}\n`);
    throw error;
  } finally {
    await context.close();
  }
}

// accept only the fixed runner's four coordinate arguments
function parseArgs(argv) {
  assert.equal(argv.length, 8);
  assert.deepEqual([argv[0], argv[2], argv[4], argv[6]], ['--base-url', '--password-file', '--profile-path', '--expected-hooks-file']);
  return { baseUrl: argv[1], passwordFile: argv[3], profilePath: argv[5], expectedHooksFile: argv[7] };
}

// run only when this source file is the selected browser entrypoint
if (process.argv[1] !== undefined && await realpath(process.argv[1]).catch(() => undefined) === await realpath(fileURLToPath(import.meta.url))) {
  const report = await activateStockOmxProductBrowser(parseArgs(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(report)}\n`);
}
