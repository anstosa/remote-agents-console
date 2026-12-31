import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import argon2 from 'argon2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { buildApp, type Dependencies } from '../src/app.js';
import { AuthService } from '../src/auth/service.js';
import type { ValidatedConfig } from '../src/config/schema.js';
import { PushService } from '../src/push-service.js';

const config: ValidatedConfig = { name: 'Push fixture', remoteServers: [], listen: { host: '127.0.0.1', port: 8787 }, publicOrigin: new URL('https://agents.example.com'), trustedProxyIps: new Set(['127.0.0.1']), pollIntervalMs: 500, adapters: {}, projects: [] };
const directories: string[] = [];
const endpoints: Server[] = [];
const apps: Awaited<ReturnType<typeof buildApp>>[] = [];

// release application resources before deleting their isolated stores
afterEach(async () => {
  // close every fixture server
  for (const app of apps.splice(0)) await app.close();
  // remove only private fixture directories
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
  // close only synthetic external endpoints owned by these tests
  for (const endpoint of endpoints.splice(0)) { endpoint.closeAllConnections(); await new Promise<void>(resolve => endpoint.close(() => resolve())); }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// isolate managed identity creation from the running console
const fixture = async (notifications?: ValidatedConfig['notifications'], dependencies: Partial<Dependencies> = {}) => {
  const directory = await mkdtemp(join(tmpdir(), 'rac-push-api-'));
  directories.push(directory);
  vi.stubEnv('RAC_PUSH_SUBSCRIPTIONS_FILE', join(directory, 'push-subscriptions.json'));
  vi.stubEnv('RAC_DAVO_STATE_FILE', join(directory, 'davo-state.json'));
  vi.stubEnv('RAC_VAPID_PUBLIC_KEY', undefined);
  vi.stubEnv('RAC_VAPID_PRIVATE_KEY', undefined);
  const push = new PushService();
  const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
  const app = await buildApp({ ...config, ...(notifications === undefined ? {} : { notifications }) }, { auth: new AuthService(hash, Buffer.alloc(32, 44).toString('base64url')), push, updateNotificationsFile: join(directory, 'update-notifications.json'), ...dependencies });
  apps.push(app);
  const bootstrap = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': bootstrap.json().csrfToken }, payload: { password: 'synthetic-password' } });
  expect(login.statusCode).toBe(200);
  const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': login.json().csrfToken as string, 'x-rac-notification-source': 'server-v1' };
  return { app, directory, headers, push };
};

describe('managed push identity API', () => {
  // old pages retain their workspace but cannot trigger duplicate local alerts
  it('fences legacy update and review producers when Apprise is active', async () => {
    // no installer or review work may start for an incapable page
    const statuses = vi.fn(async () => []);
    const { app, headers } = await fixture({ channel: 'apprise', apprise: { url: 'http://127.0.0.1:9', configKey: 'legacy-fixture' } }, { agentUpdates: { statuses } as never });
    const legacy: Record<string, string> = { ...headers };
    delete legacy['x-rac-notification-source'];
    // fence only the legacy alert-producing reads and review job entry points
    for (const url of ['/api/agents/updates', '/api/server/update-available', '/api/server/update-preview', '/api/review-tour/jobs/fixture']) {
      const response = await app.inject({ method: 'GET', url, headers: legacy });
      expect(response.statusCode).toBe(426);
      expect(response.json()).toHaveProperty('code', 'notification_client_upgrade_required');
    }
    expect((await app.inject({ method: 'POST', url: '/api/worktrees/fixture/review-tour/jobs', headers: legacy, payload: {} })).statusCode).toBe(426);
    expect(statuses).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'GET', url: '/api/auth/session', headers: legacy })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/worktrees/fixture/review-tour', headers: legacy })).statusCode).not.toBe(426);
    expect((await app.inject({ method: 'GET', url: '/api/agents/updates', headers })).statusCode).toBe(200);
  });

  // old worker subscriptions cannot receive envelopes they would display loosely
  it('enables versioned update delivery only after exact worker proof enrollment', async () => {
    const { app, headers, push } = await fixture();
    await app.inject({ method: 'GET', url: '/api/push/public-key', headers });
    const subscription = { endpoint: 'https://push.example.test/update-capability', keys: { auth: 'fixture-auth', p256dh: 'fixture-client-key' } };
    expect((await app.inject({ method: 'POST', url: '/api/push/subscriptions', headers, payload: subscription })).statusCode).toBe(204);
    const message = { kind: 'update', schemaVersion: 1, updateSlot: 'agent:codex', updateEpoch: '00000000-0000-4000-8000-000000000001', updateRevision: 1, updateTarget: '00000000-0000-4000-8000-000000000002', tag: 'rac-update-v1-agent-codex', title: 'Codex update', body: 'A newer version is available.', url: '/#launch' } as const;
    const provider = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201, headers: {}, body: '' });
    expect((await push.notifyWithOutcome(message)).outcome).toBe('not-sent');
    expect(provider).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: '/api/push/subscriptions', headers: { ...headers, 'x-rac-system-update-protocol': '1' }, payload: subscription })).statusCode).toBe(204);
    expect((await push.notifyWithOutcome(message)).outcome).toBe('accepted');
    expect(provider).toHaveBeenCalledOnce();
    expect(provider.mock.calls[0]?.[0]).toMatchObject(subscription);
  });

  // keep an external channel independent of browser keys and subscriptions
  it('reports the server-wide apprise mode without touching damaged browser storage', async () => {
    const { app, directory, headers, push } = await fixture({ channel: 'apprise', apprise: { url: 'http://127.0.0.1:9', configKey: 'fixture-private-key' } });
    await writeFile(join(directory, 'push-vapid.json'), 'damaged-private-material', { mode: 0o600 });
    const response = await app.inject({ method: 'GET', url: '/api/push/public-key', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ notificationChannel: 'apprise', notificationAvailable: true });
    expect(response.body).not.toContain('fixture-private-key');
    expect(push.enabled).toBe(false);
    expect(await readFile(join(directory, 'push-vapid.json'), 'utf8')).toBe('damaged-private-material');
    const session = await app.inject({ method: 'GET', url: '/api/auth/session', headers });
    expect(session.json()).toMatchObject({ notificationChannel: 'apprise', notificationAvailable: true });
    const registration = await app.inject({ method: 'POST', url: '/api/push/subscriptions', headers, payload: { endpoint: 'https://push.example.test/browser', keys: { auth: 'fixture-auth', p256dh: 'fixture-client-key' } } });
    expect(registration.statusCode).toBe(409);
    await expect(readFile(join(directory, 'push-subscriptions.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // exercise production composition without an authenticated page or browser push
  it('delivers server-observed updates through the external api with no open browser', async () => {
    const received: { path: string; body: string }[] = [];
    const endpoint = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => { received.push({ path: request.url!, body }); response.writeHead(200).end('ok'); });
    });
    endpoints.push(endpoint);
    await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
    const address = endpoint.address();
    expect(address).not.toBeNull();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const provider = vi.spyOn(webpush, 'sendNotification').mockRejectedValue(new Error('inactive transport used'));
    const { app, directory, headers } = await fixture({ channel: 'apprise', apprise: { url: `http://127.0.0.1:${port}/external`, configKey: 'saved-fixture' } }, {
      agentUpdates: { statuses: async () => [{ kind: 'codex', currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true }] } as never,
      serverAdmin: { revision: () => undefined, updatePreview: async () => undefined } as never
    });
    await app.updateNotifications.tick();
    await app.updateNotifications.tick();
    expect(received).toHaveLength(1);
    expect(received[0]!.path).toBe('/external/notify/saved-fixture');
    expect(JSON.parse(received[0]!.body)).toMatchObject({ title: 'Codex update available', format: 'text' });
    expect(received[0]!.body).toContain('https://agents.example.com/#launch');
    const testResponse = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: {} });
    expect(testResponse.statusCode).toBe(200);
    expect(testResponse.json()).toEqual({ channel: 'apprise', outcome: 'accepted' });
    expect(received).toHaveLength(2);
    expect(JSON.parse(received[1]!.body)).toMatchObject({ title: 'Remote Agent Console test notification', format: 'text' });
    expect(received[1]!.body).toContain('https://agents.example.com/#settings');
    expect(provider).not.toHaveBeenCalled();
    await expect(readFile(join(directory, 'push-vapid.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const anonymous = await app.inject({ method: 'GET', url: '/api/notifications/updates', headers: { host: 'agents.example.com' } });
    expect(anonymous.statusCode).toBe(401);
    const snapshot = await app.inject({ method: 'GET', url: '/api/notifications/updates', headers });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json()).toMatchObject({ schemaVersion: 1, slots: [{ slot: 'agent:codex', revision: 1, targetId: expect.any(String) }] });
    expect(snapshot.body).not.toContain('Codex update available');
  });

  // create credentials only behind authentication and disclose only the public half
  it('automatically registers browsers with one stable persisted public key', async () => {
    const { app, directory, headers, push } = await fixture();
    const anonymous = await app.inject({ method: 'GET', url: '/api/push/public-key', headers: { host: 'agents.example.com' } });
    expect(anonymous.statusCode).toBe(401);
    expect(push.enabled).toBe(false);
    await expect(readFile(join(directory, 'push-vapid.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    const first = await app.inject({ method: 'GET', url: '/api/push/public-key', headers });
    const second = await app.inject({ method: 'GET', url: '/api/push/public-key', headers });
    const stored = JSON.parse(await readFile(join(directory, 'push-vapid.json'), 'utf8')) as { publicKey: string; privateKey: string };
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ publicKey: stored.publicKey, notificationChannel: 'browser' });
    expect(second.json()).toEqual(first.json());
    expect(first.body).not.toContain(stored.privateKey);
    expect(push.enabled).toBe(true);

    const subscription = { endpoint: 'https://push.example.test/browser', keys: { auth: 'fixture-auth', p256dh: 'fixture-client-key' } };
    const registration = await app.inject({ method: 'POST', url: '/api/push/subscriptions', headers, payload: subscription });
    expect(registration.statusCode).toBe(204);
    expect(JSON.parse(await readFile(join(directory, 'push-subscriptions.json'), 'utf8'))).toEqual({ [subscription.endpoint]: subscription });
  }, 15_000);

  // preserve damaged credentials and keep storage failures outside the browser response
  it('preserves a damaged identity, returns a safe error, and recovers after repair', async () => {
    const { app, directory, headers } = await fixture();
    const file = join(directory, 'push-vapid.json');
    const corrupt = 'private-material-sentinel';
    await writeFile(file, corrupt, { mode: 0o600 });
    const response = await app.inject({ method: 'GET', url: '/api/push/public-key', headers });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'push_unavailable' });
    expect(response.body).not.toContain(corrupt);
    expect(response.body).not.toContain(directory);
    expect(await readFile(file, 'utf8')).toBe(corrupt);
    const unavailable = await app.inject({ method: 'GET', url: '/api/auth/session', headers });
    expect(unavailable.json()).toMatchObject({ notificationChannel: 'browser', notificationAvailable: false });

    const restored = webpush.generateVAPIDKeys();
    await writeFile(file, JSON.stringify(restored), { mode: 0o600 });
    const recovered = await app.inject({ method: 'GET', url: '/api/push/public-key', headers });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toEqual({ publicKey: restored.publicKey, notificationChannel: 'browser' });
    expect(recovered.body).not.toContain(restored.privateKey);
    const ready = await app.inject({ method: 'GET', url: '/api/auth/session', headers });
    expect(ready.json()).toMatchObject({ notificationChannel: 'browser', notificationAvailable: true });
  }, 15_000);

  // return exact content-free repair advice for provider-settled credential failures
  it.each([
    [410, 'push_subscription_expired'],
    [403, 'push_provider_auth_rejected']
  ] as const)('returns typed advice after provider status %i', async (statusCode, error) => {
    const { app, directory, headers, push } = await fixture();
    const registration = { endpoint: `https://push.example.test/provider-${statusCode}`, expirationTime: 1_800_000_000_000, keys: { auth: `auth-${statusCode}`, p256dh: `key-${statusCode}` } };
    expect((await app.inject({ method: 'POST', url: '/api/push/subscriptions', headers, payload: registration })).statusCode).toBe(204);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(webpush, 'sendNotification').mockRejectedValueOnce(Object.assign(new Error('provider body sentinel'), { statusCode }));

    await push.notify({ kind: 'finished', title: 'Done', body: 'Ready', tag: 'agent-status-provider', url: '/' });
    const advice = await app.inject({ method: 'POST', url: '/api/push/subscriptions', headers, payload: registration });

    expect(advice.statusCode).toBe(409);
    expect(advice.json()).toEqual({ error });
    expect(advice.body).not.toContain(registration.endpoint);
    expect(advice.body).not.toContain(registration.keys.auth);
    const stored = JSON.parse(await readFile(join(directory, 'push-subscriptions.json'), 'utf8')) as Record<string, unknown>;
    expect(statusCode === 410 ? stored : stored[registration.endpoint]).toEqual(statusCode === 410 ? {} : registration);
    expect(JSON.stringify(warning.mock.calls)).not.toContain('provider body sentinel');
  }, 15_000);

  // accept inactive authenticated receipts while enforcing Origin, CSRF, size, and schema
  it('ingests bounded receipts for an inactive signed session', async () => {
    const { app, headers, push } = await fixture();
    const bootstrap = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
    const inactiveLogin = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': bootstrap.json().csrfToken }, payload: { password: 'synthetic-password' } });
    expect(inactiveLogin.json().active).toBe(false);
    const inactiveHeaders = { ...headers, cookie: String(inactiveLogin.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': inactiveLogin.json().csrfToken as string };
    const receipt = {
      id: 'worker-stage-1',
      stage: 'show_succeeded',
      at: Date.now(),
      eventId: 'question-1',
      eventEpoch: '11111111-1111-4111-8111-111111111111',
      eventSequence: 1,
      kind: 'question'
    };

    expect((await app.inject({ method: 'POST', url: '/api/push/receipts', headers: inactiveHeaders, payload: { records: [receipt] } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/api/push/receipts', headers: { ...inactiveHeaders, origin: 'https://evil.example' }, payload: { records: [receipt] } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/push/receipts', headers: { ...inactiveHeaders, 'x-csrf-token': 'wrong' }, payload: { records: [receipt] } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/push/receipts', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': inactiveHeaders['x-csrf-token'] }, payload: { records: [receipt] } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/push/receipts', headers: inactiveHeaders, payload: { records: [{ ...receipt, title: 'secret prompt' }] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/push/receipts', headers: inactiveHeaders, payload: { records: Array.from({ length: 101 }, (_, index) => ({ ...receipt, id: `receipt-${index}` })) } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/push/receipts', headers: inactiveHeaders, payload: { records: [{ ...receipt, status: 'x'.repeat(70_000) }] } })).statusCode).toBe(413);

    expect(await push.diagnostics.snapshot()).toEqual([
      receipt,
      expect.objectContaining({ stage: 'receipt_reported', eventId: receipt.eventId, status: 'accepted' })
    ]);
  }, 15_000);
});


describe('test notification API', () => {
  // preserve controller, origin and csrf checks before any provider effect
  it('rejects anonymous, cross-origin and csrf-invalid requests without sending', async () => {
    const { app, headers, push } = await fixture();
    const deliver = vi.spyOn(push, 'notifyWithOutcome');
    const anonymous = await app.inject({ method: 'POST', url: '/api/notifications/test', headers: { host: 'agents.example.com', origin: 'https://agents.example.com' }, payload: {} });
    expect(anonymous.statusCode).toBe(401);
    const hostile = await app.inject({ method: 'POST', url: '/api/notifications/test', headers: { ...headers, origin: 'https://elsewhere.example.test' }, payload: {} });
    expect(hostile.statusCode).toBe(403);
    const csrf = await app.inject({ method: 'POST', url: '/api/notifications/test', headers: { ...headers, 'x-csrf-token': 'invalid' }, payload: {} });
    expect(csrf.statusCode).toBe(403);
    expect(deliver).not.toHaveBeenCalled();
  });

  // an authenticated observer cannot send until it explicitly takes control
  it('rejects a test notification from an inactive browser', async () => {
    const { app, headers, push } = await fixture();
    const deliver = vi.spyOn(push, 'notifyWithOutcome');
    const bootstrap = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': bootstrap.json().csrfToken }, payload: { password: 'synthetic-password' } });
    expect(login.json().active).toBe(false);
    const observerHeaders = { ...headers, cookie: String(login.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': login.json().csrfToken as string };
    const result = await app.inject({ method: 'POST', url: '/api/notifications/test', headers: observerHeaders, payload: {} });
    expect(result.statusCode).toBe(423);
    expect(deliver).not.toHaveBeenCalled();
  });

  // test real browser dispatch certainty and bound repeated explicit sends
  it('reports no subscriptions, provider acceptance and rate limiting', async () => {
    const { app, headers, push } = await fixture();
    // production boot and enrollment establish signing readiness before delivery
    expect((await app.inject({ method: 'GET', url: '/api/push/public-key', headers })).statusCode).toBe(200);
    const provider = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    const absent = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: {} });
    expect(absent.statusCode).toBe(409);
    expect(absent.json()).toEqual({ channel: 'browser', outcome: 'not-sent' });
    await push.subscribe({ endpoint: 'https://push.example.test/test-button', keys: { auth: 'fixture-auth', p256dh: 'fixture-key' } });
    // only the three permitted attempts may reach delivery
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const accepted = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: {} });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toEqual({ channel: 'browser', outcome: 'accepted' });
    }
    const limited = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: {} });
    expect(limited.statusCode).toBe(429);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(JSON.parse(provider.mock.calls[0]![1]!)).toMatchObject({ kind: 'test', tag: 'rac-notification-test', url: '/#settings' });
  });

  // reject draft destinations and expose only sanitized certainty
  it('keeps unavailable and ambiguous outcomes distinct without forwarding overrides', async () => {
    const notify = vi.fn(async () => ({ outcome: 'ambiguous' as const }));
    const delivery = { channel: 'apprise', available: false, initialize: async () => {}, close: () => {}, notify };
    const { app, headers } = await fixture(undefined, { notificationDelivery: delivery as never });
    const unavailable = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: {} });
    expect(unavailable.statusCode).toBe(503);
    expect(notify).not.toHaveBeenCalled();
    delivery.available = true;
    const invalid = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: { url: 'https://arbitrary.example.test', password: 'private-sentinel' } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain('private-sentinel');
    expect(notify).not.toHaveBeenCalled();
    const uncertain = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: {} });
    expect(uncertain.statusCode).toBe(502);
    expect(uncertain.json()).toEqual({ channel: 'apprise', outcome: 'ambiguous' });
    expect(notify).toHaveBeenCalledOnce();
  });
});
