import { afterEach, describe, expect, it, vi } from 'vitest';
import argon2 from 'argon2';
import Fastify, { type FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { AuthService } from '../src/auth/service.js';
import type { ValidatedConfig } from '../src/config/schema.js';
import { registerSettingsRoutes } from '../src/settings/routes.js';

const config: ValidatedConfig = { name: 'Remote Agents', remoteServers: [], listen: { host: '127.0.0.1', port: 8787 }, publicOrigin: new URL('https://agents.example.com'), trustedProxyIps: new Set(['127.0.0.1']), pollIntervalMs: 500, adapters: {}, projects: [] };
const apps: FastifyInstance[] = [];

// close each isolated settings API fixture
afterEach(async () => {
  // release every server created by the current test
  for (const app of apps.splice(0)) await app.close();
});

// create a complete redacted service double
function settingsDouble() {
  const snapshot = vi.fn(async (controller = true, _sessionId?: string) => ({ version: 1 as const, revisionId: 'opaque-snapshot', sources: [{ id: 'app', label: 'Application configuration', format: 'json' as const, exists: true, writable: controller, protected: false, tracked: false, revisionId: 'opaque-app', apply: 'rac-restart' as const, ...(controller ? { content: '{\n  "name": "Remote Agents"\n}\n', value: { editor: '/usr/bin/nvim' } } : {}), hasProtectedContent: false }], status: { pending: true, targets: ['rac' as const], effective: 'unknown' as const, restartAvailable: true } }));
  return {
    snapshot,
    status: vi.fn(async () => ({ pending: true, targets: ['rac' as const], effective: 'unknown' as const, restartAvailable: true })),
    validate: vi.fn(async () => ({ valid: true, issues: [] })),
    save: vi.fn(async () => await snapshot(true)),
    reveal: vi.fn(async () => ({ value: 'selected secret', revisionId: 'opaque-app', leaseId: 'opaque-disclosure-lease', expiresAt: '2026-10-10T20:00:00.000Z' })),
    remask: vi.fn(async () => ({ ok: true as const })),
    powerStatus: vi.fn(async () => ({ restartAvailable: true, rebuildAvailable: true })),
    power: vi.fn(async (action: 'restart' | 'rebuild') => ({ id: 'server_power_operation', action, state: 'queued' as const })),
    restart: vi.fn(async () => ({ id: 'settings_restart_operation', state: 'queued' as const })),
    cloudflareStatus: vi.fn(async () => ({ supported: true, mode: 'unconfigured' as const, enabled: false, tokenPresent: false, serviceUrl: 'http://remote-agent-console:8787' })),
    configureCloudflare: vi.fn(async () => ({ operation: { id: 'cloudflare_setup_operation', state: 'queued' as const, kind: 'cloudflare' as const } })),
    tunnelHealth: vi.fn(async () => ({ state: 'degraded' as const, checkedAt: '2026-10-28T20:00:00.000Z', failures: 2, reconnecting: false, canReconnect: true, error: 'tunnel_unreachable' as const })),
    reconnectCloudflare: vi.fn(async () => ({ operation: { id: 'cloudflare_reconnect_operation', state: 'queued' as const, kind: 'cloudflare' as const } })),
    operation: vi.fn(async () => undefined),
    updateApplication: vi.fn(async () => undefined)
  };
}

// provide a network-free model catalog to isolated route fixtures
function conductorModelsDouble() {
  return { list: vi.fn(async () => [{ id: 'openai/gpt-test', name: 'GPT Test', provider: 'openai' }]) };
}

// log in one independent browser session
async function login(app: FastifyInstance) {
  const bootstrap = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': bootstrap.json().csrfToken }, payload: { password: 'synthetic-password' } });
  return { cookie: String(response.headers['set-cookie']).split(';')[0], csrf: response.json().csrfToken as string };
}

describe('settings browser API authorization', () => {
  // authorize only the controlling browser and exact fixed action
  it('guards server power mutations and exposes authenticated status', async () => {
    const service = settingsDouble();
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const app = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 40).toString('base64url')), settings: service as never });
    apps.push(app);
    const browser = await login(app);
    const observer = await login(app);
    const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: browser.cookie, 'x-csrf-token': browser.csrf };
    expect((await app.inject({ method: 'GET', url: '/api/server/power', headers })).json()).toEqual({ restartAvailable: true, rebuildAvailable: true });
    expect((await app.inject({ method: 'GET', url: '/api/server/power', headers: { host: 'agents.example.com' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/server/power', headers, payload: { action: 'rebuild', command: 'other' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/server/power', headers: { ...headers, 'x-csrf-token': 'invalid' }, payload: { action: 'restart' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/server/power', headers: { ...headers, cookie: observer.cookie, 'x-csrf-token': observer.csrf }, payload: { action: 'restart' } })).statusCode).toBe(423);
    // parser failures precede the endpoint wrapper and must be bounded too
    const malformed = await app.inject({ method: 'POST', url: '/api/server/power?source=flyout', headers: { ...headers, 'content-type': 'application/json' }, payload: '{"action":"private-parser-sentinel"' });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({ error: 'invalid_settings_request' });
    const oversized = await app.inject({ method: 'POST', url: '/api/server/power', headers, payload: { action: 'restart', extra: 'x'.repeat(2_097_152) } });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json()).toEqual({ error: 'invalid_settings_request' });
    expect(service.power).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: '/api/server/power', headers, payload: { action: 'rebuild' } })).statusCode).toBe(202);
    expect(service.power).toHaveBeenCalledExactlyOnceWith('rebuild');
  });

  // bind established live preference routes to the controlling browser session
  it('passes controller identity through legacy name, default, and voice writes', async () => {
    const service = settingsDouble();
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const routeConfig = { ...config, adapters: { codex: { program: '/bin/codex', args: [], env: {}, launchable: true } } };
    const app = await buildApp(routeConfig, { auth: new AuthService(hash, Buffer.alloc(32, 40).toString('base64url')), settings: service as never });
    apps.push(app);
    const browser = await login(app);
    const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: browser.cookie, 'x-csrf-token': browser.csrf };

    const name = await app.inject({ method: 'PATCH', url: '/api/server/name', headers, payload: { name: 'Garage Server' } });
    const defaultAgent = await app.inject({ method: 'PATCH', url: '/api/server/default-agent', headers, payload: { kind: 'codex' } });
    const davo = await app.inject({ method: 'PATCH', url: '/api/server/davo', headers, payload: { enabled: false, name: 'Riley', context: 'Direct and dry.' } });

    expect([name.statusCode, defaultAgent.statusCode, davo.statusCode]).toEqual([200, 200, 200]);
    expect(service.updateApplication).toHaveBeenCalledTimes(3);
    const sessionIds = service.updateApplication.mock.calls.map(([, sessionId]) => sessionId);
    expect(sessionIds.every(sessionId => typeof sessionId === 'string' && sessionId === sessionIds[0])).toBe(true);
  }, 15_000);

  // require a canonical browser session while preserving redacted observer reads
  it('rejects wrong-host, anonymous, and bearer-only reads', async () => {
    const service = settingsDouble();
    const conductorModels = conductorModelsDouble();
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const app = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 41).toString('base64url')), settings: service as never, conductorModels });
    apps.push(app);
    const browser = await login(app);
    const readOnly = await login(app);

    const wrongHost = await app.inject({ method: 'GET', url: '/api/settings', headers: { host: 'evil.example', cookie: browser.cookie } });
    const anonymous = await app.inject({ method: 'GET', url: '/api/settings', headers: { host: 'agents.example.com' } });
    const bearerOnly = await app.inject({ method: 'GET', url: '/api/settings', headers: { host: 'agents.example.com', authorization: 'Bearer integration-token' } });
    const observer = await app.inject({ method: 'GET', url: '/api/settings', headers: { host: 'agents.example.com', cookie: readOnly.cookie } });
    const wrongHostModels = await app.inject({ method: 'GET', url: '/api/settings/conductor/models', headers: { host: 'evil.example', cookie: browser.cookie } });
    const anonymousModels = await app.inject({ method: 'GET', url: '/api/settings/conductor/models', headers: { host: 'agents.example.com' } });
    const bearerOnlyModels = await app.inject({ method: 'GET', url: '/api/settings/conductor/models', headers: { host: 'agents.example.com', authorization: 'Bearer integration-token' } });
    const observerModels = await app.inject({ method: 'GET', url: '/api/settings/conductor/models', headers: { host: 'agents.example.com', cookie: readOnly.cookie } });

    expect(wrongHost).toMatchObject({ statusCode: 403 });
    expect(wrongHost.json()).toEqual({ error: 'forbidden' });
    expect(anonymous).toMatchObject({ statusCode: 401 });
    expect(bearerOnly).toMatchObject({ statusCode: 401 });
    expect(observer).toMatchObject({ statusCode: 200, headers: { 'cache-control': 'no-store' } });
    expect([wrongHostModels.statusCode, anonymousModels.statusCode, bearerOnlyModels.statusCode]).toEqual([403, 401, 401]);
    expect(observerModels).toMatchObject({ statusCode: 200, headers: { 'cache-control': 'no-store' } });
    expect(observerModels.json()).toEqual({ models: [{ id: 'openai/gpt-test', name: 'GPT Test', provider: 'openai' }] });
    expect(observer.body).not.toContain('selected secret');
    expect(observer.json().sources[0]).not.toHaveProperty('content');
    expect(observer.json().sources[0]).not.toHaveProperty('value');
    expect(service.snapshot).toHaveBeenLastCalledWith(false, undefined);
    expect(conductorModels.list).toHaveBeenCalledTimes(1);
  }, 15_000);

  // require Host, Origin, CSRF, and active controller authority for every mutation
  it('blocks hostile mutations before invoking the settings service', async () => {
    const service = settingsDouble();
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const app = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 42).toString('base64url')), settings: service as never });
    apps.push(app);
    const first = await login(app);
    const second = await login(app);
    const payload = { changes: [{ sourceId: 'app', revisionId: 'opaque-app', patches: [{ op: 'set', path: ['name'], value: 'Changed' }] }] };

    const anonymous = await app.inject({ method: 'PATCH', url: '/api/settings', headers: { host: 'agents.example.com', origin: 'https://agents.example.com' }, payload });
    const missingOrigin = await app.inject({ method: 'PATCH', url: '/api/settings', headers: { host: 'agents.example.com', cookie: first.cookie, 'x-csrf-token': first.csrf }, payload });
    const missingCsrf = await app.inject({ method: 'PATCH', url: '/api/settings', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: first.cookie }, payload });
    const accepted = await app.inject({ method: 'PATCH', url: '/api/settings', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: first.cookie, 'x-csrf-token': first.csrf }, payload });
    const inactive = await app.inject({ method: 'POST', url: '/api/settings/restart', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: second.cookie, 'x-csrf-token': second.csrf }, payload: {} });

    expect(anonymous.statusCode).toBe(401);
    expect(missingOrigin.statusCode).toBe(403);
    expect(missingCsrf.statusCode).toBe(403);
    expect(accepted.statusCode).toBe(200);
    expect(inactive.statusCode).toBe(423);
    expect(inactive.json()).toEqual({ error: 'another client is active' });
    expect(service.save).toHaveBeenCalledTimes(1);
    expect(service.save).toHaveBeenCalledWith(payload, expect.any(String));
    expect(service.restart).not.toHaveBeenCalled();

    const controller = await app.inject({ method: 'GET', url: '/api/settings', headers: { host: 'agents.example.com', cookie: first.cookie } });
    const observer = await app.inject({ method: 'GET', url: '/api/settings', headers: { host: 'agents.example.com', cookie: second.cookie } });
    expect(controller.json().sources[0].writable).toBe(true);
    expect(observer.json().sources[0].writable).toBe(false);
    expect(service.snapshot.mock.calls.some(([writable, sessionId]) => writable === true && typeof sessionId === 'string')).toBe(true);
  }, 15_000);

  // reject unknown request controls without forwarding attacker-selected fields
  it('accepts only the fixed settings request vocabulary', async () => {
    const service = settingsDouble();
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const app = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 43).toString('base64url')), settings: service as never });
    apps.push(app);
    const browser = await login(app);
    const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: browser.cookie, 'x-csrf-token': browser.csrf };

    const restart = await app.inject({ method: 'POST', url: '/api/settings/restart', headers, payload: { command: 'docker compose down' } });
    const reveal = await app.inject({ method: 'POST', url: '/api/settings/reveal', headers, payload: { sourceId: 'app', revisionId: 'opaque-app', path: ['editor'], hostPath: '/etc/shadow' } });
    const malformed = await app.inject({ method: 'PATCH', url: '/api/settings', headers: { ...headers, 'content-type': 'application/json' }, payload: '{"changes":[{"value":"sensitive parser body"}' });

    expect(restart).toMatchObject({ statusCode: 400, headers: { 'cache-control': 'no-store' } });
    expect(restart.json()).toEqual({ error: 'invalid_settings_request' });
    expect(reveal.statusCode).toBe(400);
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body).not.toContain('sensitive parser body');
    expect(service.restart).not.toHaveBeenCalled();
    expect(service.reveal).not.toHaveBeenCalled();
  }, 15_000);

  // require controller and csrf authority for connector setup without returning credentials
  it('protects the Cloudflare setup API and never echoes connector tokens', async () => {
    const service = settingsDouble();
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const app = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 44).toString('base64url')), settings: service as never });
    apps.push(app);
    const first = await login(app);
    const observer = await login(app);
    const token = 'private-cloudflare-connector-token';

    const read = await app.inject({ method: 'GET', url: '/api/settings/cloudflare', headers: { host: 'agents.example.com', cookie: observer.cookie } });
    const health = await app.inject({ method: 'GET', url: '/api/settings/cloudflare/health', headers: { host: 'agents.example.com', cookie: observer.cookie } });
    const anonymous = await app.inject({ method: 'POST', url: '/api/settings/cloudflare', headers: { host: 'agents.example.com', origin: 'https://agents.example.com' }, payload: { action: 'connect', token } });
    const inactive = await app.inject({ method: 'POST', url: '/api/settings/cloudflare', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: observer.cookie, 'x-csrf-token': observer.csrf }, payload: { action: 'connect', token } });
    const accepted = await app.inject({ method: 'POST', url: '/api/settings/cloudflare', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: first.cookie, 'x-csrf-token': first.csrf }, payload: { action: 'connect', token } });
    const unknown = await app.inject({ method: 'POST', url: '/api/settings/cloudflare', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: first.cookie, 'x-csrf-token': first.csrf }, payload: { action: 'connect', token, command: 'docker compose down' } });
    const reconnectInactive = await app.inject({ method: 'POST', url: '/api/settings/cloudflare/reconnect', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: observer.cookie, 'x-csrf-token': observer.csrf }, payload: {} });
    const reconnect = await app.inject({ method: 'POST', url: '/api/settings/cloudflare/reconnect', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: first.cookie, 'x-csrf-token': first.csrf }, payload: {} });

    expect(read).toMatchObject({ statusCode: 200, headers: { 'cache-control': 'no-store' } });
    expect(health).toMatchObject({ statusCode: 200, headers: { 'cache-control': 'no-store' } });
    expect(health.json()).toMatchObject({ state: 'degraded', canReconnect: true });
    expect(anonymous.statusCode).toBe(401);
    expect(inactive).toMatchObject({ statusCode: 423 });
    expect(accepted).toMatchObject({ statusCode: 202, headers: { 'cache-control': 'no-store' } });
    expect(accepted.body).not.toContain(token);
    expect(unknown.statusCode).toBe(400);
    expect(reconnectInactive.statusCode).toBe(423);
    expect(reconnect).toMatchObject({ statusCode: 202, headers: { 'cache-control': 'no-store' } });
    expect(service.configureCloudflare).toHaveBeenCalledExactlyOnceWith({ action: 'connect', token });
    expect(service.reconnectCloudflare).toHaveBeenCalledTimes(1);
  }, 15_000);
});

describe('settings reveal takeover boundary', () => {
  // discard a controller snapshot when ownership changes during host reads
  it('does not return controller-only snapshot values after a mid-request takeover', async () => {
    const app = Fastify();
    apps.push(app);
    let finishSnapshot: (() => void) | undefined;
    const base = settingsDouble();
    const snapshot = vi.fn(async () => await new Promise<Awaited<ReturnType<typeof base.snapshot>>>(resolve => {
      finishSnapshot = () => resolve({ version: 1, revisionId: 'opaque-snapshot', sources: [{ id: 'app', label: 'Application configuration', format: 'json', exists: true, writable: true, protected: false, tracked: false, revisionId: 'opaque-app', apply: 'rac-restart', content: 'private controller value', hasProtectedContent: false }], status: { pending: false, targets: [], effective: 'known', restartAvailable: true } });
    }));
    let controllerChecks = 0;
    await registerSettingsRoutes(app, {
      service: { ...base, snapshot } as never,
      conductorModels: conductorModelsDouble(),
      session: () => ({ id: 'session-one' }) as never,
      controlled: () => ({ id: 'session-one' }) as never,
      isController: () => { controllerChecks += 1; return controllerChecks === 1; }
    });

    const pending = app.inject({ method: 'GET', url: '/api/settings' });
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalled());
    finishSnapshot!();
    const response = await pending;

    expect(response.statusCode).toBe(423);
    expect(response.json()).toEqual({ error: 'another client is active' });
    expect(response.body).not.toContain('private controller value');
  });

  // discard disclosed bytes when controller ownership changes during host retrieval
  it('remasks and returns only a bounded error after a mid-request takeover', async () => {
    const app = Fastify();
    apps.push(app);
    const remask = vi.fn(async () => ({ ok: true as const }));
    const service = {
      ...settingsDouble(),
      reveal: vi.fn(async () => ({ value: 'must not escape', revisionId: 'opaque-app', leaseId: 'takeover-lease', expiresAt: '2026-10-10T20:00:00.000Z' })),
      remask
    };
    await registerSettingsRoutes(app, {
      service: service as never,
      conductorModels: conductorModelsDouble(),
      session: () => ({ id: 'session-one' }) as never,
      controlled: () => ({ id: 'session-one' }) as never,
      isController: () => false
    });

    const response = await app.inject({ method: 'POST', url: '/api/settings/reveal', payload: { sourceId: 'app', revisionId: 'opaque-app', path: ['editor'] } });

    expect(response).toMatchObject({ statusCode: 423, headers: { 'cache-control': 'no-store' } });
    expect(response.json()).toEqual({ error: 'another client is active' });
    expect(response.body).not.toContain('must not escape');
    expect(remask).toHaveBeenCalledExactlyOnceWith('takeover-lease', 'session-one');
  });

  // suppress setup operation details when controller ownership changes mid-request
  it('returns only a bounded error after a Cloudflare setup takeover', async () => {
    const app = Fastify();
    apps.push(app);
    const token = 'A'.repeat(100);
    const service = settingsDouble();
    await registerSettingsRoutes(app, {
      service: service as never,
      conductorModels: conductorModelsDouble(),
      session: () => ({ id: 'session-one' }) as never,
      controlled: () => ({ id: 'session-one' }) as never,
      isController: () => false
    });

    const response = await app.inject({ method: 'POST', url: '/api/settings/cloudflare', payload: { action: 'connect', token } });

    expect(response).toMatchObject({ statusCode: 423, headers: { 'cache-control': 'no-store' } });
    expect(response.json()).toEqual({ error: 'another client is active' });
    expect(response.body).not.toContain(token);
    expect(service.configureCloudflare).toHaveBeenCalledExactlyOnceWith({ action: 'connect', token });
  });

  // map unexpected service failures to one secret-free availability error
  it('does not serialize thrown messages, stacks, or source values', async () => {
    const app = Fastify();
    apps.push(app);
    const service = { ...settingsDouble(), status: vi.fn(async () => { throw new Error('private path /host/config with secret sentinel'); }) };
    await registerSettingsRoutes(app, {
      service: service as never,
      conductorModels: conductorModelsDouble(),
      session: () => ({ id: 'session-one' }) as never,
      controlled: () => ({ id: 'session-one' }) as never,
      isController: () => true
    });

    const response = await app.inject({ method: 'GET', url: '/api/settings/status' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'settings_unavailable' });
    expect(response.body).not.toMatch(/private path|secret sentinel/u);
  });
});
