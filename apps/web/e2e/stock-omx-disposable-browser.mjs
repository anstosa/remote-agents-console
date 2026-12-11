// authenticate only to the isolated probe server, never a configured remote
import assert from 'node:assert/strict';
import { lstat, realpath } from 'node:fs/promises';
import { chromium } from '@playwright/test';

// use the actual web login and dashboard, rejecting every other origin
export async function verifyDisposableBrowser({ baseUrl, password, profilePath }) {
  const origin = new URL(baseUrl);
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
  assert.match(profilePath, /^\/tmp\/s-[a-f0-9]{12}\/browser$/u);
  assert.equal(await realpath(profilePath), profilePath);
  const profile = await lstat(profilePath);
  assert(profile.isDirectory() && profile.uid === process.getuid() && (profile.mode & 0o077) === 0);
  const violations = [];
  const context = await chromium.launchPersistentContext(profilePath, {
    headless: true, serviceWorkers: 'block',
  });
  try {
    context.setDefaultTimeout(10_000);
    context.setDefaultNavigationTimeout(10_000);
    // the browser may speak only to its own fixture
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      // block accidental remote navigation as well as API access
      if (url.origin !== origin.origin && url.protocol !== 'data:' && url.protocol !== 'about:') {
        violations.push('off-origin-http');
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    await context.routeWebSocket('**/*', socket => {
      const url = new URL(socket.url());
      // reject unrelated endpoints without forwarding
      if (url.protocol === 'ws:' && url.host === origin.host) socket.connectToServer();
      else {
        violations.push('off-origin-websocket');
        void socket.close({ code: 1008, reason: 'off-origin blocked' });
      }
    });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /^Log in/u }).click();
    await page.getByLabel('Password').fill(password);
    const login = page.waitForResponse(response => response.url() === `${baseUrl}/api/auth/login` && response.request().method() === 'POST');
    await page.getByRole('button', { name: /^Authenticate/u }).click();
    assert.equal((await login).status(), 200);
    const dashboard = await page.evaluate(async () => {
      const response = await fetch('/api/dashboard');
      return { status: response.status, body: await response.json() };
    });
    assert.equal(dashboard.status, 200);
    assert(Array.isArray(dashboard.body.agents));
    assert.equal(dashboard.body.agents.length, 0);
    assert.equal(violations.length, 0);
    return { authenticated: true, visibleAgentCount: 0 };
  } finally {
    await context.close();
  }
}
