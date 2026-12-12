// authenticate to one private product fixture and preview hooks without authorizing them
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const fixedRoot = '/tmp/s-000000000001';
const allowedMutations = new Set(['/api/auth/login', '/api/dashboard/ticket', '/api/launch/hooks/review']);
const expectedPluginEvents = new Set(['preToolUse', 'postToolUse', 'preCompact', 'postCompact', 'sessionStart', 'userPromptSubmit', 'subagentStart', 'subagentStop', 'stop']);

// require one owner-only file before reading the fixture password
async function privateFile(path) {
  const metadata = await lstat(path);
  // links, foreign ownership and permissive modes cannot carry the fixture credential
  assert(metadata.isFile() && !metadata.isSymbolicLink());
  assert.equal(metadata.uid, process.getuid());
  assert.equal(metadata.mode & 0o177, 0);
  assert.equal(await realpath(path), path);
}

// produce a stable evidence digest without returning commands or private source paths
function hookDigest(hooks) {
  const rows = hooks.map(hook => ({
    event: hook.event,
    source: hook.source,
    sourcePath: hook.sourcePath,
    handler: hook.handler,
    trustStatus: hook.trustStatus,
    selectable: hook.selectable,
    matcher: hook.matcher,
    pluginId: hook.pluginId,
    command: hook.command,
    server: hook.server,
    tool: hook.tool,
  }));
  return `sha256:${createHash('sha256').update(JSON.stringify(rows)).digest('hex')}`;
}

// use the real product login while blocking every unrelated mutation and origin
export async function verifyStockOmxProductBrowser({ baseUrl, passwordFile, profilePath }) {
  const origin = new URL(baseUrl);
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
  assert.equal(passwordFile, `${fixedRoot}/auth/product-password`);
  assert.equal(profilePath, `${fixedRoot}/browser`);
  await privateFile(passwordFile);
  assert.equal(await realpath(profilePath), profilePath);
  const profile = await lstat(profilePath);
  assert(profile.isDirectory() && !profile.isSymbolicLink());
  assert.equal(profile.uid, process.getuid());
  assert.equal(profile.mode & 0o077, 0);
  const password = await readFile(passwordFile, 'utf8');
  assert.match(password, /^[A-Za-z0-9_-]{32,128}$/u);
  const violations = [];
  const mutations = [];
  let phase = 'browser-launch';
  let httpStatus;
  const context = await chromium.launchPersistentContext(profilePath, { headless: true, serviceWorkers: 'block' });
  try {
    context.setDefaultTimeout(20_000);
    context.setDefaultNavigationTimeout(20_000);
    // discard the earlier preflight server cookie before entering the product listener
    await context.clearCookies();
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      // prevent both remote access and mutations beyond the two reviewed product operations
      if (url.origin !== origin.origin && url.protocol !== 'data:' && url.protocol !== 'about:') {
        violations.push('off-origin-http');
        return route.abort('blockedbyclient');
      }
      // hook status is an exact read-only POST and carries no trust authority
      if (url.origin === origin.origin && method === 'POST' && url.pathname === '/api/launch/hooks/status') return route.continue();
      if (url.origin === origin.origin && url.pathname.startsWith('/api/') && method !== 'GET' && method !== 'HEAD') {
        mutations.push(`${method} ${url.pathname}`);
        // trust, launch, prompt and control mutations are never part of H1
        if (!allowedMutations.has(url.pathname)) {
          violations.push('forbidden-mutation');
          return route.abort('blockedbyclient');
        }
      }
      return route.continue();
    });
    await context.routeWebSocket('**/*', socket => {
      const url = new URL(socket.url());
      // permit only the product fixture's own websocket
      if (url.protocol === 'ws:' && url.host === origin.host) socket.connectToServer();
      else {
        violations.push('off-origin-websocket');
        void socket.close({ code: 1008, reason: 'off-origin blocked' });
      }
    });
    const page = context.pages()[0] ?? await context.newPage();
    phase = 'login-ui';
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /^Log in/u }).click();
    await page.getByLabel('Password').fill(password);
    const login = page.waitForResponse(response => response.url() === `${baseUrl}/api/auth/login` && response.request().method() === 'POST');
    await page.getByRole('button', { name: /^Authenticate/u }).click();
    const loginResponse = await login;
    httpStatus = loginResponse.status();
    assert.equal(loginResponse.status(), 200);
    const session = await loginResponse.json();
    assert.equal(session.active, true);
    assert.match(session.csrfToken, /^[A-Za-z0-9_-]{16,256}$/u);
    phase = 'dashboard';
    const dashboard = await page.evaluate(async () => {
      const response = await fetch('/api/dashboard', { credentials: 'same-origin' });
      return { status: response.status, body: await response.json() };
    });
    httpStatus = dashboard.status;
    assert.equal(dashboard.status, 200);
    assert(Array.isArray(dashboard.body.agents));
    assert.equal(dashboard.body.agents.length, 0);
    phase = 'hook-preview';
    const preview = await page.evaluate(async csrf => {
      const response = await fetch('/api/launch/hooks/review', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ target: { type: 'scratch' }, kind: 'omx' }),
      });
      return { status: response.status, cacheControl: response.headers.get('cache-control'), body: await response.text() };
    }, session.csrfToken);
    httpStatus = preview.status;
    // retain only a stable public error code from a refused review
    if (preview.status !== 200) {
      let code;
      try { code = JSON.parse(preview.body).error; } catch { /* no raw body */ }
      if (typeof code === 'string' && /^[a-z0-9_]{1,64}$/u.test(code)) phase += `-${code}`;
    }
    assert.equal(preview.status, 200);
    assert.equal(preview.cacheControl, 'no-store');
    assert(Buffer.byteLength(preview.body) <= 256 * 1024);
    const review = JSON.parse(preview.body);
    assert.match(review.reviewId, /^review_[0-9a-f-]{36}$/u);
    assert.equal(review.profile, `${fixedRoot}/codex`);
    assert(Array.isArray(review.hooks));
    assert.equal(review.hooks.length, 10);
    phase = 'hook-inventory';
    const ids = new Set();
    const pluginEvents = new Set();
    let pluginSourcePath;
    let pluginCount = 0;
    let sessionFlagCount = 0;
    // every row must remain explicitly selectable but untrusted
    for (const hook of review.hooks) {
      assert.match(hook.id, /^hook_[a-f0-9]{24}$/u);
      assert(!ids.has(hook.id));
      ids.add(hook.id);
      assert.equal(hook.trustStatus, 'untrusted');
      assert.equal(hook.selectable, true);
      assert.equal(hook.handler, 'command');
      assert.equal(typeof hook.command, 'string');
      // bind the exact plugin and one product-owned stopper source
      if (hook.source === 'plugin') {
        pluginCount += 1;
        pluginEvents.add(hook.event);
        assert.equal(hook.pluginId, 'oh-my-codex@oh-my-codex-local');
        assert(hook.sourcePath.startsWith(`${fixedRoot}/codex/plugins/cache/oh-my-codex-local/oh-my-codex/`));
        assert(hook.sourcePath.endsWith('/hooks/hooks.json'));
        // every plugin row must resolve through the same materialized cache generation
        pluginSourcePath ??= hook.sourcePath;
        assert.equal(hook.sourcePath, pluginSourcePath);
        assert.equal(hook.command, `node "${hook.sourcePath.slice(0, -'hooks.json'.length)}codex-native-hook.mjs"`);
      } else {
        assert.equal(hook.source, 'sessionFlags');
        sessionFlagCount += 1;
        assert.equal(hook.sourcePath, '/<session-flags>/config.toml');
        assert.equal(hook.event, 'sessionStart');
        assert.equal(hook.matcher, 'startup|resume|clear');
        assert.equal(hook.command, `"/usr/bin/python3" "${fixedRoot}/rac/scripts/stock-omx-bootstrap-stop.py"`);
      }
    }
    assert.equal(pluginCount, 9);
    assert.equal(sessionFlagCount, 1);
    assert.deepEqual(pluginEvents, expectedPluginEvents);
    // dashboard tickets mint only the read-side connection, not agent or trust authority
    phase = 'mutation-fence';
    assert.deepEqual(mutations.filter(value => value !== 'POST /api/dashboard/ticket'), ['POST /api/auth/login', 'POST /api/launch/hooks/review']);
    assert.deepEqual(violations, []);
    return {
      schema: 'rac-stock-omx-product-browser/v1', authenticated: true, visibleAgentCount: 0,
      hookPreview: { count: 10, pluginCount, sessionFlagCount, allUntrusted: true, digest: hookDigest(review.hooks) },
      trustWrites: 0, threadStartRequests: 0, turnStartRequests: 0, modelRequests: 0,
    };
  } catch (error) {
    // report only a fixed diagnostic phase and status, never private response bodies or credentials
    process.stderr.write(`stock product browser failed: ${phase}${Number.isInteger(httpStatus) ? `:${httpStatus}` : ''}\n`);
    throw error;
  } finally {
    await context.close();
  }
}

// accept only the fixed runner's three arguments and keep the password out of argv
function parseArgs(argv) {
  assert.equal(argv.length, 6);
  assert.deepEqual([argv[0], argv[2], argv[4]], ['--base-url', '--password-file', '--profile-path']);
  return { baseUrl: argv[1], passwordFile: argv[3], profilePath: argv[5] };
}

// run only when this source file is the selected browser entrypoint
if (process.argv[1] !== undefined && await realpath(process.argv[1]).catch(() => undefined) === await realpath(fileURLToPath(import.meta.url))) {
  const report = await verifyStockOmxProductBrowser(parseArgs(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(report)}\n`);
}
