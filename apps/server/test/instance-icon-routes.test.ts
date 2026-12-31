import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { instanceIconSvg } from '../src/instance-icon.js';
import { testConfig } from './helpers/config.js';
import { authenticatedHeaders, testAuthService, testHost, testOrigin } from './helpers/auth.js';

const firstFixture = '<svg data-fixture="first"></svg>\n';
const secondFixture = '<svg data-fixture="second"></svg>\n';
const firstFixtureHash = 'UHjj4_P0alhL5LClf1RYKMVFO6-7jyXV7YSxpIM6cBc';
const peerSecret = 'shared-status-secret-with-thirty-two-bytes';
const pinkArtwork = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#ff0066"/></svg>';
const require = createRequire(import.meta.url);
// the native package uses a diagnostic report to choose among linux libc builds
const rendererProbesLibc = process.platform === 'linux' && ['x64', 'arm64', 'riscv64'].includes(process.arch);
const reportSupportsNetworkExclusion = typeof (process.report as typeof process.report & { excludeNetwork?: boolean }).excludeNetwork === 'boolean';

// isolate native initialization and process-wide report state per case
function runRendererProbe(program: string, { cwd = new URL('..', import.meta.url), flags = [] }: { cwd?: string | URL; flags?: string[] } = {}): Buffer {
  return execFileSync(process.execPath, [...flags, '--import', require.resolve('tsx'), '--input-type=module', '-e', program], {
    cwd, timeout: 10_000
  });
}

// read the first rgba pixel, whose filter neighbors are all zero
function firstPngPixel(png: Buffer): Buffer {
  const imageData: Buffer[] = [];
  // collect png image data across chunk boundaries
  for (let offset = 8; offset < png.length;) {
    const size = png.readUInt32BE(offset);
    // skip metadata chunks around the pixel data
    if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') imageData.push(png.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  return inflateSync(Buffer.concat(imageData)).subarray(1, 5);
}

// sign one peer request as another server would for the named surface
const peerHeaders = (label: string) => {
  const timestamp = String(Date.now());
  return { host: testHost, 'x-rac-status-timestamp': timestamp, 'x-rac-status-signature': createHmac('sha256', peerSecret).update(`${label}\n${testOrigin}\n${timestamp}`).digest('base64url') };
};
// bypass auth for public icon routes
const auth = { unsign: () => undefined, get: () => undefined } as never;
let app: FastifyInstance;
let root: string | undefined;
let iconDirectory: string;

// build against one isolated private icon directory
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'rac-instance-icon-routes-'));
  const configPath = join(root, 'config', 'server.yaml');
  iconDirectory = join(root, 'config', 'instance-icons');
  await mkdir(iconDirectory, { recursive: true });
  await writeFile(configPath, 'name: synthetic\n');
  await writeFile(join(iconDirectory, 'heart.svg'), firstFixture);
  await writeFile(join(iconDirectory, 'potato.svg'), secondFixture);
  vi.stubEnv('RAC_CONFIG', configPath);
  app = await buildApp(testConfig({ icon: 'heart' }), { auth });
});

// release app and filesystem state
afterEach(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  // remove only the test-owned directory
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

// preserve icon serving and host boundaries
describe('instance icon routes', () => {
  // serve configured and aliased private files unchanged
  it('serves the favicon and custom aliases byte-for-byte on the canonical host', async () => {
    const favicon = await app.inject({ method: 'GET', url: '/favicon.svg', headers: { host: testHost } });
    const firstAlias = await app.inject({ method: 'GET', url: '/instance-icons/heart.svg', headers: { host: testHost } });
    const secondAlias = await app.inject({ method: 'GET', url: '/instance-icons/potato.svg', headers: { host: testHost } });

    expect(favicon.statusCode).toBe(200);
    expect(favicon.headers['content-type']).toContain('image/svg+xml');
    expect(favicon.body).toBe(firstFixture);
    expect(firstAlias.statusCode).toBe(200);
    expect(firstAlias.body).toBe(firstFixture);
    expect(secondAlias.statusCode).toBe(200);
    expect(secondAlias.body).toBe(secondFixture);
  });

  // follow custom artwork edits and preserve the built-in fallback
  it('rasterizes the selected server artwork and refreshes it when the svg changes', async () => {
    const icon = join(iconDirectory, 'heart.svg');
    await writeFile(icon, pinkArtwork);
    const first = await app.inject({ method: 'GET', url: '/favicon.png', headers: { host: testHost } });

    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toContain('image/png');
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.rawPayload.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
    expect([first.rawPayload.readUInt32BE(16), first.rawPayload.readUInt32BE(20)]).toEqual([256, 256]);
    expect(firstPngPixel(first.rawPayload)).toEqual(Buffer.from([255, 0, 102, 255]));

    await writeFile(icon, pinkArtwork.replace('#ff0066', '#0066ff'));
    const edited = await app.inject({ method: 'GET', url: '/favicon.png', headers: { host: testHost } });
    expect(edited.statusCode).toBe(200);
    expect(firstPngPixel(edited.rawPayload)).toEqual(Buffer.from([0, 102, 255, 255]));

    await rm(icon);
    const missing = await app.inject({ method: 'GET', url: '/favicon.png', headers: { host: testHost } });
    const terminal = await buildApp(testConfig({ icon: 'terminal' }), { auth });
    try {
      const builtIn = await terminal.inject({ method: 'GET', url: '/favicon.png', headers: { host: testHost } });
      expect(missing.statusCode).toBe(200);
      expect(missing.rawPayload).toEqual(builtIn.rawPayload);
      expect(missing.rawPayload).not.toEqual(edited.rawPayload);
    } finally {
      await terminal.close();
    }
  });

  // exercise node's native interoperability without reusing the test worker's module cache
  it('rasterizes artwork when the CommonJS renderer has no inferred named export', async () => {
    await writeFile(join(iconDirectory, 'heart.svg'), pinkArtwork);
    const fixture = join(iconDirectory, 'renderer.cjs');
    // forward the real renderer without a statically detectable property export
    await writeFile(fixture, `const renderer = require(${JSON.stringify(require.resolve('@resvg/resvg-js'))});\nmodule.exports = renderer;\n`);
    const loader = `export function resolve(specifier, context, nextResolve) {
      return nextResolve(specifier === '@resvg/resvg-js' ? ${JSON.stringify(pathToFileURL(fixture).href)} : specifier, context);
    }`;
    const program = `import assert from 'node:assert/strict';
      import { register } from 'node:module';
      register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(loader)}`)}, import.meta.url);
      const renderer = await import('@resvg/resvg-js');
      assert.equal(renderer.Resvg, undefined);
      assert.equal(typeof renderer.default.Resvg, 'function');
      const { loadInstanceIconPng } = await import('./src/instance-icon-png.ts');
      process.stdout.write(await loadInstanceIconPng('heart'));`;
    const png = runRendererProbe(program);

    expect(png.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([256, 256]);
    expect(firstPngPixel(png)).toEqual(Buffer.from([255, 0, 102, 255]));
  });

  // isolate the renderer like a production install without hoisted workspace packages
  it('rasterizes artwork when node preserves the renderer package symlink', async () => {
    await writeFile(join(iconDirectory, 'heart.svg'), pinkArtwork);
    const fixture = join(root!, 'renderer-probe');
    const packages = join(fixture, 'node_modules', '@resvg');
    await mkdir(packages, { recursive: true });
    await mkdir(join(fixture, 'src', 'settings'), { recursive: true });
    await writeFile(join(fixture, 'package.json'), '{"type":"module"}');
    await symlink(dirname(require.resolve('@resvg/resvg-js')), join(packages, 'resvg-js'), 'junction');
    // load the same renderer source and its local imports in the isolated install
    for (const name of ['instance-icon-png.ts', 'instance-icon-svg.ts', 'instance-icon.ts', 'instance-icon-name.ts', 'settings/contracts.ts']) {
      await copyFile(new URL(`../src/${name}`, import.meta.url), join(fixture, 'src', name));
    }
    const png = runRendererProbe(`import { loadInstanceIconPng } from './src/instance-icon-png.ts';
      process.stdout.write(await loadInstanceIconPng('heart'));`, { cwd: fixture, flags: ['--preserve-symlinks'] });

    expect(png.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([256, 256]);
    expect(firstPngPixel(png)).toEqual(Buffer.from([255, 0, 102, 255]));
  });

  // verify the native libc probe never starts a network report and leaves report settings intact
  it.skipIf(!rendererProbesLibc || !reportSupportsNetworkExclusion).each(['returns', 'throws'] as const)('restores network reporting when the renderer diagnostic report %s', async outcome => {
    await writeFile(join(iconDirectory, 'heart.svg'), pinkArtwork);
    const png = runRendererProbe(`import assert from 'node:assert/strict';
      import { loadInstanceIconPng } from './src/instance-icon-png.ts';
      const report = process.report;
      const getReport = report.getReport.bind(report);
      const failure = new Error('synthetic diagnostic failure');
      let reports = 0;
      report.excludeNetwork = false;
      // reject any attempt to enumerate sockets before it can perform a lookup
      report.getReport = (...args) => {
        assert.equal(report.excludeNetwork, true);
        reports += 1;
        if (${JSON.stringify(outcome)} === 'throws') throw failure;
        return getReport(...args);
      };
      if (${JSON.stringify(outcome)} === 'throws') {
        await assert.rejects(loadInstanceIconPng('heart'), error => error.message === 'icon unavailable' && error.cause === failure);
      } else {
        process.stdout.write(await loadInstanceIconPng('heart'));
      }
      assert.equal(reports, 1);
      assert.equal(report.excludeNetwork, false);`);

    // successful initialization still renders the selected artwork
    if (outcome === 'returns') {
      expect(png.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([256, 256]);
      expect(firstPngPixel(png)).toEqual(Buffer.from([255, 0, 102, 255]));
    } else {
      expect(png).toHaveLength(0);
    }
  });

  // retain the standalone viewport when fitting the artwork into a square
  it.each([
    ['root offsets', 'width="64" height="64" x="128" y="128"', 'width="64" height="64"'],
    ['percentage dimensions', 'width="50%" height="75%"', 'width="32" height="48"'],
    ['fractional dimensions', 'width="0.25" height="0.5"', 'width="32" height="64"']
  ])('preserves the appearance of svg artwork with %s', async (_feature, supplied, equivalent) => {
    const icon = join(iconDirectory, 'heart.svg');
    // fill the source viewport with a visible shape
    const artwork = (dimensions: string) => `<svg xmlns="http://www.w3.org/2000/svg" ${dimensions} viewBox="0 0 64 64"><rect width="64" height="64" fill="#ff0066"/></svg>`;
    await writeFile(icon, artwork(equivalent));
    const baseline = await app.inject({ method: 'GET', url: '/favicon.png', headers: { host: testHost } });
    await writeFile(icon, artwork(supplied));
    const response = await app.inject({ method: 'GET', url: '/favicon.png', headers: { host: testHost } });

    expect(baseline.statusCode).toBe(200);
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.equals(baseline.rawPayload)).toBe(true);
  });

  // fit atypical dimensions without allocating a proportional raster
  it('keeps the raster square for unusually tall svg artwork', async () => {
    await writeFile(join(iconDirectory, 'heart.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1000000"><rect width="1" height="1000000" fill="red"/></svg>');
    const response = await app.inject({ method: 'GET', url: '/favicon.png', headers: { host: testHost } });
    expect(response.statusCode).toBe(200);
    expect([response.rawPayload.readUInt32BE(16), response.rawPayload.readUInt32BE(20)]).toEqual([256, 256]);
  });

  // fail closed before sending malformed or referenced artwork to the renderer
  it.each([
    '<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.test/icon.png"/></svg>'
  ])('rejects svg that is unsuitable for rasterizing', async svg => {
    await writeFile(join(iconDirectory, 'heart.svg'), svg);
    const response = await app.inject({ method: 'GET', url: '/favicon.png', headers: { host: testHost } });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'icon unavailable' });
  });

  // the artwork sandbox follows the matched route, not the raw request text
  it('sandboxes artwork however its path is spelled', async () => {
    for (const url of ['/%69nstance-icons/heart.svg', '/favicon.svg?x', '/instance-icons/heart.svg?revision=1']) {
      const response = await app.inject({ method: 'GET', url, headers: { host: testHost } });
      expect(response.body).toBe(firstFixture);
      expect(response.headers['content-security-policy']).toContain('sandbox');
    }
  });

  // fall back for unavailable private files on both routes
  it('serves the generic icon when custom assets are missing', async () => {
    await rm(join(iconDirectory, 'heart.svg'));
    await rm(join(iconDirectory, 'potato.svg'));

    const favicon = await app.inject({ method: 'GET', url: '/favicon.svg', headers: { host: testHost } });
    const alias = await app.inject({ method: 'GET', url: '/instance-icons/potato.svg', headers: { host: testHost } });

    expect(favicon.statusCode).toBe(200);
    expect(favicon.body).toBe(instanceIconSvg());
    expect(alias.statusCode).toBe(200);
    expect(alias.body).toBe(instanceIconSvg());
  });

  // hide local paths while surfacing unreadable artwork
  it('returns a stable error when a custom asset cannot be read', async () => {
    await rm(join(iconDirectory, 'heart.svg'));
    await mkdir(join(iconDirectory, 'heart.svg'));

    const favicon = await app.inject({ method: 'GET', url: '/favicon.svg', headers: { host: testHost } });
    const alias = await app.inject({ method: 'GET', url: '/instance-icons/heart.svg', headers: { host: testHost } });

    expect(favicon.statusCode).toBe(500);
    expect(favicon.json()).toEqual({ error: 'icon unavailable' });
    expect(alias.statusCode).toBe(500);
    expect(alias.json()).toEqual({ error: 'icon unavailable' });
  });

  // serve any library file by name and the portable fallback for an absent one
  it('serves any named library icon and falls back for an absent name', async () => {
    const thirdFixture = '<svg data-fixture="third"></svg>\n';
    await writeFile(join(iconDirectory, 'rocket-2.svg'), thirdFixture);

    const added = await app.inject({ method: 'GET', url: '/instance-icons/rocket-2.svg', headers: { host: testHost } });
    const absent = await app.inject({ method: 'GET', url: '/instance-icons/absent.svg', headers: { host: testHost } });

    expect(added.statusCode).toBe(200);
    expect(added.body).toBe(thirdFixture);
    expect(absent.statusCode).toBe(200);
    expect(absent.body).toBe(instanceIconSvg());
  });

  // keep requests inside the library directory
  it('returns not found for a name outside the library pattern', async () => {
    await writeFile(join(iconDirectory, '..', 'x.svg'), firstFixture);

    for (const url of ['/instance-icons/..%2Fx.svg', '/instance-icons/Upper.svg', '/instance-icons/under_score.svg']) {
      const response = await app.inject({ method: 'GET', url, headers: { host: testHost } });
      expect(response.statusCode, url).toBe(404);
      expect(response.json()).toEqual({ error: 'icon unavailable' });
    }
  });

  // publish the library only to signed-in browsers
  it('lists the icon library for an authenticated browser', async () => {
    await writeFile(join(iconDirectory, 'rocket.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10"/></svg>\n');
    const authenticated = await buildApp(testConfig({ icon: 'heart' }), { auth: await testAuthService() });
    try {
      const anonymous = await authenticated.inject({ method: 'GET', url: '/api/instance-icons', headers: { host: testHost } });
      const { host, cookie } = await authenticatedHeaders(authenticated);
      const listed = await authenticated.inject({ method: 'GET', url: '/api/instance-icons', headers: { host, cookie } });

      expect(anonymous.statusCode).toBe(401);
      expect(listed.statusCode).toBe(200);
      // the fixtures carry a data attribute peers refuse, so they would show the terminal there
      expect(listed.json()).toEqual({ icons: [{ name: 'terminal', valid: true }, { name: 'heart', valid: false }, { name: 'potato', valid: false }, { name: 'rocket', valid: true }] });
    } finally {
      await authenticated.close();
    }
  });

  // publish the chosen artwork to signed peers only
  it('announces the chosen artwork hash in status and serves the artwork to a peer signed for it', async () => {
    vi.stubEnv('RAC_INSTANCE_STATUS_SECRET', peerSecret);
    const publisher = await buildApp(testConfig({ icon: 'heart' }), { auth, discovery: { worktreesNow: () => [], dashboard: async () => ({ generation: 1, places: [], agents: [], projects: [] }) } as never });
    try {
      const status = await publisher.inject({ method: 'GET', url: '/api/instance-status', headers: peerHeaders('rac-instance-status-v1') });
      const artwork = await publisher.inject({ method: 'GET', url: '/api/instance-icon', headers: peerHeaders('rac-instance-icon-v1') });
      const statusSigned = await publisher.inject({ method: 'GET', url: '/api/instance-icon', headers: peerHeaders('rac-instance-status-v1') });
      const unsigned = await publisher.inject({ method: 'GET', url: '/api/instance-icon', headers: { host: testHost } });

      expect(status.json()).toEqual({ name: 'Remote Agents', icon: 'heart', iconHash: firstFixtureHash, attention: 'idle' });
      expect(artwork.statusCode).toBe(200);
      expect(artwork.headers['content-type']).toContain('image/svg+xml');
      expect(artwork.body).toBe(firstFixture);
      expect(statusSigned.statusCode).toBe(401);
      expect(unsigned.statusCode).toBe(401);
    } finally {
      await publisher.close();
    }
  });

  // viewers built before the icon library reject a whole identity whose icon is not one of their three names
  it('names the chosen icon in status only when older viewers know that name', async () => {
    vi.stubEnv('RAC_INSTANCE_STATUS_SECRET', peerSecret);
    await writeFile(join(iconDirectory, 'rocket-2.svg'), firstFixture);
    const publisher = await buildApp(testConfig({ icon: 'rocket-2' }), { auth, discovery: { worktreesNow: () => [], dashboard: async () => ({ generation: 1, places: [], agents: [], projects: [] }) } as never });
    try {
      const status = await publisher.inject({ method: 'GET', url: '/api/instance-status', headers: peerHeaders('rac-instance-status-v1') });

      expect(status.json()).toEqual({ name: 'Remote Agents', iconHash: firstFixtureHash, attention: 'idle' });
    } finally {
      await publisher.close();
    }
  });

  // an unreadable icon file must not take the status channel down with it
  it('keeps answering status without a hash when the chosen artwork cannot be read', async () => {
    vi.stubEnv('RAC_INSTANCE_STATUS_SECRET', peerSecret);
    await rm(join(iconDirectory, 'heart.svg'));
    await mkdir(join(iconDirectory, 'heart.svg'));
    const publisher = await buildApp(testConfig({ icon: 'heart' }), { auth, discovery: { worktreesNow: () => [], dashboard: async () => ({ generation: 1, places: [], agents: [], projects: [] }) } as never });
    try {
      const status = await publisher.inject({ method: 'GET', url: '/api/instance-status', headers: peerHeaders('rac-instance-status-v1') });

      expect(status.statusCode).toBe(200);
      expect(status.json()).toEqual({ name: 'Remote Agents', icon: 'heart', attention: 'idle' });
    } finally {
      await publisher.close();
    }
  });

  // serve verified peer artwork under this origin's isolated icon policy
  it('serves cached peer artwork by hash and the terminal icon for an unknown one', async () => {
    const peerArtwork = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>';
    const viewer = await buildApp(testConfig(), { auth, instanceStatusPoller: { statuses: async () => [], artwork: hash => hash === firstFixtureHash ? peerArtwork : undefined } });
    try {
      const cached = await viewer.inject({ method: 'GET', url: `/instance-icons/remote/${firstFixtureHash}.svg`, headers: { host: testHost } });
      const unknown = await viewer.inject({ method: 'GET', url: `/instance-icons/remote/${'A'.repeat(43)}.svg`, headers: { host: testHost } });
      const malformed = await viewer.inject({ method: 'GET', url: '/instance-icons/remote/..%2Fheart.svg', headers: { host: testHost } });

      expect(cached.statusCode).toBe(200);
      expect(cached.headers['content-type']).toContain('image/svg+xml');
      expect(cached.headers['content-security-policy']).toContain('sandbox');
      expect(cached.body).toBe(peerArtwork);
      expect(unknown.statusCode).toBe(200);
      expect(unknown.body).toBe(instanceIconSvg());
      expect(malformed.statusCode).toBe(404);
    } finally {
      await viewer.close();
    }
  });

  // preserve the canonical host boundary
  it('forbids favicon and alias requests from another host', async () => {
    const favicon = await app.inject({ method: 'GET', url: '/favicon.svg', headers: { host: 'other.example.com' } });
    const png = await app.inject({ method: 'GET', url: '/favicon.png', headers: { host: 'other.example.com' } });
    const alias = await app.inject({ method: 'GET', url: '/instance-icons/heart.svg', headers: { host: 'other.example.com' } });

    expect(favicon.statusCode).toBe(403);
    expect(png.statusCode).toBe(403);
    expect(alias.statusCode).toBe(403);
  });
});
