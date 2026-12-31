import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import webpush, { type RequestOptions, type PushSubscription } from 'web-push';
import { NotificationDelivery, type GuardedNotificationStart } from '../src/notification-delivery.js';
import { AgentNotificationCoordinator, pushNotifications, type PushMessage } from '../src/notifications.js';
import { ConsoleEvents } from '../src/events.js';
import { PushService } from '../src/push-service.js';
import { systemUpdateTag, type SystemUpdateNotification } from '../src/system-update-events.js';
import { UpdateNotificationObserver } from '../src/update-notifications.js';

// preserve real vapid generation and intercept only provider submission
const sendNotification = vi.hoisted(() => vi.fn());
vi.mock('web-push', async importOriginal => {
  const original = await importOriginal<{ default: typeof import('web-push') }>();
  return { default: { ...original.default, sendNotification } };
});

const origin = new URL('https://rac.example.test');
const message = { kind: 'schedule', title: 'Scheduled run failed', body: 'Job <b>fixture</b>', url: '/#agent=fixture-agent', tag: 'schedule-fixture' } satisfies PushMessage;
const testMessage = { ...message, kind: 'test' } satisfies PushMessage;
const servers: Server[] = [];
const directories: string[] = [];

type Post = { method?: string; path?: string; authorization?: string; contentType?: string; payload: unknown };

// capture a real http request before returning the fixture response
async function receiver(respond: (reply: ServerResponse) => void) {
  const posts: Post[] = [];
  // read the full fixture body before counting the request as started
  const server = createServer(async (request: IncomingMessage, reply) => {
    let raw = '';
    // capture the synthetic message only
    for await (const chunk of request) raw += chunk.toString();
    posts.push({ method: request.method, path: request.url, authorization: request.headers.authorization, contentType: request.headers['content-type'], payload: raw === '' ? undefined : JSON.parse(raw) });
    respond(reply);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, posts };
}

// isolate browser calls so a configured apprise fixture detects any fallback
function browserSpy() { return { notify: vi.fn(), notifyWithOutcome: vi.fn(), notifyDavo: vi.fn() }; }

// use a real subscription and vapid store with the fixture provider
async function browserFixture() {
  const path = await mkdtemp(join(tmpdir(), 'rac-notification-route-'));
  directories.push(path);
  return new PushService({ file: join(path, 'subscriptions.json') });
}

// publish only synthetic subscriptions into the isolated store
async function enroll(service: PushService, name: string) {
  await expect(service.subscribe({ endpoint: `https://push.example.test/${name}`, keys: { auth: `auth-${name}`, p256dh: `key-${name}` } })).resolves.toBe(true);
}

// preserve the real slot tag and comparison ordering
function update(revision: number): SystemUpdateNotification {
  return { kind: 'update', schemaVersion: 1, updateSlot: 'rac', updateEpoch: 'fixture-epoch', updateRevision: revision, updateTarget: `fixture-target-${revision}`, tag: systemUpdateTag('rac'), title: 'RAC update', body: `Update ${revision}`, url: '/#server-update' };
}

// keep environment and external providers isolated per case
beforeEach(() => {
  sendNotification.mockReset();
  vi.stubEnv('RAC_VAPID_PUBLIC_KEY', undefined);
  vi.stubEnv('RAC_VAPID_PRIVATE_KEY', undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

// release live fixture sockets and private stores
afterEach(async () => {
  vi.useRealTimers();
  // close fixture servers even if the test leaves requests pending
  for (const server of servers.splice(0)) {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
  // remove only test-owned directories
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// prove exclusive dispatch at the transport boundary
describe('notification channel routing', () => {
  // completed reviews notify through the server even when no page is mounted
  it('routes review-ready events through Apprise without browser delivery', async () => {
    // acknowledge only the synthetic review event
    const http = await receiver(reply => { reply.writeHead(200).end(); });
    const browser = browserSpy();
    const router = new NotificationDelivery({ channel: 'apprise', apprise: { url: http.url, configKey: 'review-fixture' } }, origin, browser);
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    const events = new ConsoleEvents();
    const coordinator = new AgentNotificationCoordinator(() => {}, 0);
    let delivered: ReturnType<NotificationDelivery['notify']> | undefined;
    // retain the actual provider promise for the event's only delivery
    const stop = pushNotifications(events, coordinator, message => { delivered = router.notify(message); return delivered.then(() => undefined); });
    try {
      events.emit({ type: 'review-ready', worktreeId: 'review worktree', projectName: 'Fixture', worktreeName: 'Review' });
      await expect(delivered).resolves.toEqual({ outcome: 'accepted', attempted: true });
      expect(http.posts).toHaveLength(1);
      expect(http.posts[0]?.payload).toMatchObject({ body: expect.any(String), template: { target_url: 'https://rac.example.test/#worktree=review%20worktree' } });
      expect(http.posts[0]?.payload).not.toMatchObject({ body: expect.stringContaining(origin.href) });
      expect(browser.notify).not.toHaveBeenCalled();
      expect(browser.notifyWithOutcome).not.toHaveBeenCalled();
    } finally { stop(); coordinator.stop(); router.close(); }
  });

  // keep the mount prefix and the exact agent route in the rendered payload
  it.each(['', '/'])('posts once to the saved Apprise key with mount suffix %j', async suffix => {
    // acknowledge the synthetic event after collecting the request
    const http = await receiver(reply => { reply.writeHead(200).end('fixture accepted'); });
    const browser = browserSpy();
    const router = new NotificationDelivery({ channel: 'apprise', apprise: { url: `${http.url}/mount/api${suffix}`, configKey: 'Team_42-RAC', tag: 'team,ops', username: 'fixture-user', password: 'fixture-pass' } }, origin, browser);
    const reconcile = vi.fn().mockResolvedValue(undefined);
    await expect(router.notify(message)).resolves.toEqual({ outcome: 'not-sent', attempted: false });
    expect(http.posts).toEqual([]);
    await router.initialize(reconcile);
    await expect(router.notify(message)).resolves.toEqual({ outcome: 'accepted', attempted: true });

    expect(reconcile).toHaveBeenCalledExactlyOnceWith('apprise');
    expect(http.posts).toEqual([{
      method: 'POST', path: '/mount/api/notify/Team_42-RAC', contentType: 'application/json',
      authorization: `Basic ${Buffer.from('fixture-user:fixture-pass').toString('base64')}`,
      payload: { title: message.title, body: message.body, format: 'text', tag: 'team,ops', template: { icon_url: 'https://rac.example.test/notification-badge.png', large_icon_url: 'https://rac.example.test/favicon.png', target_url: 'https://rac.example.test/#agent=fixture-agent' } }
    }]);
    expect(browser.notify).not.toHaveBeenCalled();
    expect(browser.notifyWithOutcome).not.toHaveBeenCalled();
  });

  // test notifications keep artwork and click targets on this server
  it.each(['https://untrusted.example.test/favicon.svg', '//untrusted.example.test', '/\\untrusted.example.test'])('keeps a test notification on the server for link %j', async url => {
    // accept the fixture without contacting a real destination
    const http = await receiver(reply => { reply.writeHead(200).end(); });
    const router = new NotificationDelivery({ channel: 'apprise', apprise: { url: http.url, configKey: 'icons-fixture' } }, origin, browserSpy());
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    await expect(router.notify({ ...message, kind: 'test', url })).resolves.toEqual({ outcome: 'accepted', attempted: true });
    expect(http.posts[0]?.payload).toMatchObject({ body: message.body, template: { icon_url: 'https://rac.example.test/notification-badge.png', large_icon_url: 'https://rac.example.test/favicon.png', target_url: origin.href } });
    expect(http.posts[0]?.payload).not.toHaveProperty('tag');
  });

  // partial success and explicit rejection both stop at the selected provider
  it.each([[424, 'ambiguous'], [429, 'ambiguous'], [503, 'ambiguous'], [401, 'not-sent'], [404, 'not-sent']] as const)('does not retry or fall back after Apprise responds %d', async (status, outcome) => {
    // use body text that must stay out of diagnostics
    const http = await receiver(reply => { reply.writeHead(status).end('provider-private-fixture'); });
    const browser = browserSpy();
    const router = new NotificationDelivery({ channel: 'apprise', apprise: { url: http.url, configKey: 'Private_FixtureKey' } }, origin, browser);
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    await expect(router.notify(message)).resolves.toEqual({ outcome, attempted: true });

    expect(http.posts).toHaveLength(1);
    expect(http.posts[0]?.authorization).toBeUndefined();
    expect(http.posts[0]?.payload).not.toHaveProperty('tag');
    expect(browser.notify).not.toHaveBeenCalled();
    expect(browser.notifyWithOutcome).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[notifications] apprise delivery', { kind: 'schedule', outcome, status });
  });

  // a redirect never forwards content or credentials to another recipient
  it('refuses redirects without issuing a second HTTP request', async () => {
    // record all requests that could reach the redirect destination
    const destination = await receiver(reply => { reply.writeHead(200).end(); });
    // respond with a post-preserving redirect to the second fixture
    const source = await receiver(reply => { reply.writeHead(307, { location: `${destination.url}/new-location` }).end(); });
    const browser = browserSpy();
    const router = new NotificationDelivery({ channel: 'apprise', apprise: { url: source.url, configKey: 'redirect', username: 'fixture-user', password: 'fixture-pass' } }, origin, browser);
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    await expect(router.notify(message)).resolves.toEqual({ outcome: 'ambiguous', attempted: true });
    expect(source.posts).toHaveLength(1);
    expect(destination.posts).toEqual([]);
    expect(browser.notifyWithOutcome).not.toHaveBeenCalled();
  });

  // shut down unresolved HTTP attempts without admitting queued work
  it('bounds requests and drops pending work when the router closes', async () => {
    // hold both admitted requests open until shutdown
    const http = await receiver(() => undefined);
    const router = new NotificationDelivery({ channel: 'apprise', apprise: { url: http.url, configKey: 'pending-fixture' } }, origin, browserSpy());
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    // fill the two active slots and the bounded waiting queue
    const started = [router.notify(message), router.notify(message)];
    const queued = Array.from({ length: 64 }, () => router.notify(message));
    await expect(router.notify(message)).resolves.toEqual({ outcome: 'not-sent', attempted: false });
    await vi.waitFor(() => expect(http.posts).toHaveLength(2), { timeout: 3000 });
    router.close();

    expect(await Promise.all(started)).toEqual([{ outcome: 'ambiguous', attempted: true }, { outcome: 'ambiguous', attempted: true }]);
    // verify every queued event settled before it reached the receiver
    expect(await Promise.all(queued)).toEqual(Array.from({ length: 64 }, () => ({ outcome: 'not-sent', attempted: false })));
    await expect(router.notify(message)).resolves.toEqual({ outcome: 'not-sent', attempted: false });
    expect(http.posts).toHaveLength(2);
  });

  // replace an unsent update only with a newer comparison in the same slot
  it('coalesces queued updates and refuses a delayed older revision', async () => {
    const replies: ServerResponse[] = [];
    // hold both dispatch slots until update coalescing settles
    const http = await receiver(reply => { replies.push(reply); });
    const router = new NotificationDelivery({ channel: 'apprise', apprise: { url: http.url, configKey: 'coalescing-fixture' } }, origin, browserSpy());
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    const blockers = [router.notify(message), router.notify(message)];
    const older = router.notify(update(1));
    const newer = router.notify(update(2));
    await expect(older).resolves.toEqual({ outcome: 'not-sent', attempted: false });
    await expect(router.notify(update(1))).resolves.toEqual({ outcome: 'not-sent', attempted: false });

    await vi.waitFor(() => expect(replies).toHaveLength(2), { timeout: 3000 });
    replies[0]!.writeHead(200).end();
    await vi.waitFor(() => expect(replies).toHaveLength(3), { timeout: 3000 });
    expect(http.posts[2]?.payload).toMatchObject({ body: 'Update 2', template: { target_url: 'https://rac.example.test/#server-update' } });
    replies[1]!.writeHead(200).end();
    replies[2]!.writeHead(200).end();
    await Promise.all(blockers);
    await expect(newer).resolves.toEqual({ outcome: 'accepted', attempted: true });
    expect(http.posts).toHaveLength(3);
  });

  // fence a durable update that loses authority while it waits for an apprise slot
  it('drops a queued update after verified installer completion retires its target', async () => {
    const replies: ServerResponse[] = [];
    // expose an unexpected third request immediately instead of waiting for its timeout
    const http = await receiver(reply => {
      replies.push(reply);
      // only the two blockers stay open until the test releases them
      if (replies.length > 2) reply.writeHead(200).end();
    });
    const router = new NotificationDelivery({ channel: 'apprise', apprise: { url: http.url, configKey: 'installer-fixture' } }, origin, browserSpy());
    await router.initialize(async () => {});
    const blockers = [router.notify(message), router.notify(message)];
    const directory = await mkdtemp(join(tmpdir(), 'rac-notification-install-'));
    directories.push(directory);
    // record the handoff so the test proves the update already entered the queue
    const deliver = vi.fn((event: SystemUpdateNotification, guard: GuardedNotificationStart) => router.notify(event, guard));
    const observer = new UpdateNotificationObserver({
      file: join(directory, 'update-notifications.json'), channel: 'apprise', autoUpdate: false,
      statuses: async () => [{ kind: 'codex', currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true }],
      updatePreview: async () => undefined,
      deliver
    });

    try {
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      const observation = observer.tick();
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
      expect(http.posts).toHaveLength(2);
      await observer.observeInstalled({ kind: 'codex', currentVersion: '2.0.0', updateAvailable: false });
      expect(observer.snapshot()?.slots).toEqual([{ slot: 'agent:codex', revision: 2 }]);

      replies[0]!.writeHead(200).end();
      await expect(deliver.mock.results[0]!.value).resolves.toEqual({ outcome: 'not-sent', attempted: false });
      await observation;
      expect(http.posts).toHaveLength(2);
      expect(observer.snapshot()?.slots).toEqual([{ slot: 'agent:codex', revision: 2 }]);
      replies[1]!.writeHead(200).end();
      await expect(Promise.all(blockers)).resolves.toEqual([{ outcome: 'accepted', attempted: true }, { outcome: 'accepted', attempted: true }]);
    } finally {
      router.close();
      await observer.close();
    }
  });

  // browser eligibility survives no enrollment and settles after an accepted attempt
  it('routes browser sends through the subscription store and leaves Apprise dormant', async () => {
    const browser = await browserFixture();
    const fetcher = vi.fn<typeof fetch>();
    const router = new NotificationDelivery({ channel: 'browser', apprise: { url: 'https://unused.example.test', configKey: 'unused' } }, origin, browser, fetcher);
    await router.initializeBrowser();
    await expect(router.notify(message)).resolves.toEqual({ outcome: 'not-sent' });
    expect(sendNotification).not.toHaveBeenCalled();
    await enroll(browser, 'accepted');
    sendNotification.mockResolvedValueOnce({ statusCode: 201 });
    await expect(router.notify(message)).resolves.toEqual({ outcome: 'accepted' });
    expect(sendNotification).toHaveBeenCalledOnce();
    expect(JSON.parse(sendNotification.mock.calls[0]![1])).toMatchObject(message);
    expect(fetcher).not.toHaveBeenCalled();
  });

  // a browser signing preflight failure cannot count as a provider attempt
  it('reports missing VAPID preflight as a definite no-send', async () => {
    vi.stubEnv('RAC_VAPID_PUBLIC_KEY', 'fixture-incomplete-legacy-keypair');
    const browser = await browserFixture();
    await expect(browser.notifyWithOutcome(message)).resolves.toEqual({ outcome: 'not-sent' });
    expect(sendNotification).not.toHaveBeenCalled();
  });

  // exercise the same signing bootstrap that the production entry point uses
  it.each([false, true])('leaves browser signing state untouched during Apprise boot (damaged=%j)', async damaged => {
    const browser = await browserFixture();
    const file = join(directories.at(-1)!, 'push-vapid.json');
    // existing unusable keys cannot block the active apprise route
    if (damaged) await writeFile(file, 'damaged fixture keys');
    const router = new NotificationDelivery({ channel: 'apprise', apprise: { url: 'https://apprise.example.test', configKey: 'fixture' } }, origin, browser);
    await router.initializeBrowser();
    await router.initialize(async () => {});
    expect(router.available).toBe(true);
    expect(browser.enabled).toBe(false);
    // compare the exact stored state before and after apprise bootstrap
    if (damaged) await expect(readFile(file, 'utf8')).resolves.toBe('damaged fixture keys');
    else await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // report a failed signing bootstrap and allow later enrollment to recover
  it('recovers browser availability after the damaged signing store is repaired', async () => {
    const browser = await browserFixture();
    const file = join(directories.at(-1)!, 'push-vapid.json');
    await writeFile(file, 'damaged fixture keys');
    const router = new NotificationDelivery({ channel: 'browser' }, origin, browser);
    await router.initializeBrowser();
    await router.initialize(async () => {});
    expect(router.available).toBe(false);
    await expect(router.notify(testMessage)).resolves.toEqual({ outcome: 'not-sent', attempted: false });
    expect(sendNotification).not.toHaveBeenCalled();
    await expect(readFile(file, 'utf8')).resolves.toBe('damaged fixture keys');

    await writeFile(file, JSON.stringify(webpush.generateVAPIDKeys()));
    await enroll(browser, 'recovered');
    expect(router.available).toBe(true);
    sendNotification.mockResolvedValueOnce({ statusCode: 201 });
    await expect(router.notify(testMessage)).resolves.toEqual({ outcome: 'accepted' });
    expect(sendNotification).toHaveBeenCalledOnce();
  });

  // only exact modern worker credentials may receive versioned update pushes
  it('persists worker proof and invalidates it on credential replacement', async () => {
    const browser = await browserFixture();
    const registration = { endpoint: 'https://push.example.test/update', keys: { auth: 'fixture-auth', p256dh: 'fixture-key' } };
    const injected = { ...registration, systemUpdateProtocol: 1 };
    sendNotification.mockResolvedValue({ statusCode: 201 });
    await expect(browser.subscribe(injected)).resolves.toBe(true);
    await expect(browser.notifyWithOutcome(update(1))).resolves.toEqual({ outcome: 'not-sent' });
    expect(sendNotification).not.toHaveBeenCalled();
    await expect(browser.notifyWithOutcome(message)).resolves.toEqual({ outcome: 'accepted' });
    expect(sendNotification).toHaveBeenCalledOnce();
    await expect(browser.confirmSystemUpdateProtocol(registration)).resolves.toBe(true);
    await expect(browser.subscribe(registration)).resolves.toBe(true);

    const reopened = new PushService({ file: join(directories.at(-1)!, 'subscriptions.json') });
    await expect(reopened.notifyWithOutcome(update(1))).resolves.toEqual({ outcome: 'accepted' });
    const replacement = { ...registration, keys: { ...registration.keys, auth: 'new-fixture-auth' } };
    await expect(reopened.subscribe(replacement)).resolves.toBe(true);
    await expect(reopened.confirmSystemUpdateProtocol(registration)).resolves.toBe(false);
    await expect(reopened.notifyWithOutcome(update(2))).resolves.toEqual({ outcome: 'not-sent' });
    expect(sendNotification).toHaveBeenCalledTimes(2);
    await expect(reopened.confirmSystemUpdateProtocol(replacement)).resolves.toBe(true);
    await expect(reopened.notifyWithOutcome(update(2))).resolves.toEqual({ outcome: 'accepted' });
    expect(sendNotification.mock.calls[2]?.[0]?.keys?.auth).toBe('new-fixture-auth');
  });

  // an elapsed test cannot start after an older request releases its topic queue
  it('times out a queued browser test without sending it later', async () => {
    const browser = await browserFixture();
    await enroll(browser, 'queued-test');
    let finish!: () => void;
    sendNotification.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const blocking = browser.notifyWithOutcome(message);
    await vi.waitFor(() => expect(sendNotification).toHaveBeenCalledOnce());

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const pending = browser.notifyWithOutcome(testMessage);
    // establish that the test reached dispatch while the topic is still occupied
    await vi.waitFor(async () => expect(await browser.diagnostics.snapshot()).toEqual(expect.arrayContaining([expect.objectContaining({ stage: 'generated', kind: 'test' })])));
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({ outcome: 'not-sent', attempted: false });
    finish();
    await expect(blocking).resolves.toEqual({ outcome: 'accepted' });
    expect(sendNotification).toHaveBeenCalledOnce();
  });

  // a provider delay cannot renew an explicit test beyond its original deadline
  it('cancels browser test retry waits at the end-to-end deadline', async () => {
    const browser = await browserFixture();
    await enroll(browser, 'test-backoff');
    sendNotification.mockRejectedValueOnce({ statusCode: 503, headers: { 'retry-after': '30' } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const pending = browser.notifyWithOutcome(testMessage);
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith('[push] provider request failed', expect.objectContaining({ status: 503, retry: true })));
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({ outcome: 'ambiguous', attempted: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sendNotification).toHaveBeenCalledOnce();
  });

  // interrupt both an unanswered provider and an incomplete response body
  it('bounds real stalled and streaming browser test requests and closes their sockets', async () => {
    const browser = await browserFixture();
    const directory = directories.at(-1)!;
    const keyFile = join(directory, 'fixture-key.pem');
    const certFile = join(directory, 'fixture-cert.pem');
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore', timeout: 5000 });
    const certificate = await readFile(certFile);
    const closedRequests: Promise<unknown>[] = [];
    const connected: string[] = [];
    // retain both connections until the production test deadline destroys them
    const tls = createTlsServer({ cert: certificate, key: await readFile(keyFile) }, (request, reply) => {
      connected.push(request.url!);
      closedRequests.push(once(reply, 'close'));
      request.resume();
      // the streaming provider starts a response without ending the body
      if (request.url === '/streaming') reply.writeHead(201).write('fixture response chunk');
    });
    tls.listen(0, '127.0.0.1');
    await once(tls, 'listening');
    try {
      const url = `https://127.0.0.1:${(tls.address() as AddressInfo).port}`;
      const keys = { auth: Buffer.alloc(16, 7).toString('base64url'), p256dh: webpush.generateVAPIDKeys().publicKey };
      await browser.subscribe({ endpoint: `${url}/stalled`, keys });
      await browser.subscribe({ endpoint: `${url}/streaming`, keys });
      const provider = await vi.importActual<typeof import('web-push')>('web-push');
      // trust only this fixture certificate using the request's isolated agent
      sendNotification.mockImplementation((subscription: PushSubscription, payload: string, options: RequestOptions) => {
        options.agent!.options.ca = certificate;
        return provider.default.sendNotification(subscription, payload, options);
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const pending = browser.notifyWithOutcome(testMessage);
      await vi.waitFor(() => expect(connected.sort()).toEqual(['/stalled', '/streaming']));
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(pending).resolves.toEqual({ outcome: 'ambiguous', attempted: true });
      await Promise.all(closedRequests);
      expect(sendNotification).toHaveBeenCalledTimes(2);
    } finally {
      const closed = once(tls, 'close');
      tls.close();
      tls.closeAllConnections();
      await closed;
    }
  }, 15_000);

  // exercise the signal hook against durable claims and the real loopback transport
  it('settles interrupted updates and resumes only unsent targets after SIGTERM', async () => {
    let accept = false;
    // hold the first process's sends until the shutdown signal arrives
    const http = await receiver(reply => {
      if (accept) reply.writeHead(200).end('fixture accepted');
    });
    const directory = await mkdtemp(join(tmpdir(), 'rac-notification-shutdown-'));
    directories.push(directory);
    const file = join(directory, 'update-notifications.json');
    const fixture = `
      import Fastify from 'fastify';
      import { closeOnTermination } from ${JSON.stringify(new URL('../src/shutdown.ts', import.meta.url).href)};
      import { NotificationDelivery } from ${JSON.stringify(new URL('../src/notification-delivery.ts', import.meta.url).href)};
      import { UpdateNotificationObserver } from ${JSON.stringify(new URL('../src/update-notifications.ts', import.meta.url).href)};
      const [mode, url, file] = process.argv.slice(1);
      const router = new NotificationDelivery({ channel: 'apprise', apprise: { url, configKey: 'shutdown' } }, new URL('https://rac.example.test'), {});
      await router.initialize(async () => {});
      const observer = new UpdateNotificationObserver({
        file, channel: 'apprise', autoUpdate: false,
        statuses: async () => ['codex', 'claude', 'omx'].map(kind => ({ kind, currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true })),
        updatePreview: async () => undefined,
        deliver: (message, guard) => router.notify(message, guard)
      });
      const app = Fastify();
      app.addHook('onClose', async () => { await observer.close(); });
      closeOnTermination(async () => { router.close(); await Promise.all([observer.close(), app.close()]); });
      if (mode === 'drain') {
        await observer.tick();
        await app.close();
      } else {
        await app.listen({ host: '127.0.0.1', port: 0 });
        observer.start();
      }
    `;
    const children = [];
    // run both process lifetimes against the same private journal
    const run = (mode: string) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', fixture, mode, http.url, file], { stdio: 'ignore' });
      const exit = once(child, 'exit');
      const instance = { child, exit };
      children.push(instance);
      return instance;
    };

    try {
      const first = run('stall');
      await vi.waitFor(() => expect(http.posts).toHaveLength(2), { timeout: 5000 });
      // the rest of the batch has a durable identity before the signal arrives
      await vi.waitFor(async () => expect(JSON.parse(await readFile(file, 'utf8')).slots).toHaveLength(3));
      expect(first.child.kill('SIGTERM')).toBe(true);
      await expect(first.exit).resolves.toEqual([0, null]);
      const state = JSON.parse(await readFile(file, 'utf8'));
      expect(state.slots.map((slot: { target: { delivery: string } }) => slot.target.delivery).sort()).toEqual(['pending', 'settled', 'settled']);

      accept = true;
      await expect(run('drain').exit).resolves.toEqual([0, null]);
      expect(http.posts.map(post => (post.payload as { title: string }).title).sort()).toEqual(['Claude update available', 'Codex update available', 'OMX update available']);
    } finally {
      // stop only child processes created by this fixture
      for (const { child, exit } of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exit.catch(() => undefined);
      }
    }
  }, 15_000);

  // a possibly delivered endpoint must prevent an update replay
  it('reports mixed Browser failures as ambiguous and all definite rejections as no-send', async () => {
    const browser = await browserFixture();
    await enroll(browser, 'auth');
    await enroll(browser, 'uncertain');
    // avoid real retry time while preserving a provider-shaped transient failure
    sendNotification.mockImplementation(async ({ endpoint }: { endpoint: string }) => {
      // permit repair for the definite authentication rejection
      if (endpoint.endsWith('/auth')) throw { statusCode: 401 };
      throw { statusCode: 503, headers: { 'retry-after': '31' } };
    });
    await expect(browser.notifyWithOutcome(message)).resolves.toEqual({ outcome: 'ambiguous' });
    expect(sendNotification).toHaveBeenCalledTimes(2);

    sendNotification.mockRejectedValue({ statusCode: 401 });
    await expect(browser.notifyWithOutcome(message)).resolves.toEqual({ outcome: 'not-sent' });
    expect(sendNotification).toHaveBeenCalledTimes(4);
  });

  // preserve the whole attempt history when a retry ends with a definite rejection
  it.each([[undefined, 410], [503, 401]] as const)('keeps Browser delivery ambiguous after %s then %s', async (firstStatus, finalStatus) => {
    const browser = await browserFixture();
    await enroll(browser, 'repeated-attempt');
    sendNotification.mockRejectedValueOnce({ statusCode: firstStatus, headers: { 'retry-after': '0' } });
    sendNotification.mockRejectedValueOnce({ statusCode: finalStatus });

    await expect(browser.notifyWithOutcome(message)).resolves.toEqual({ outcome: 'ambiguous' });
    expect(sendNotification).toHaveBeenCalledTimes(2);
  });

  // closing the browser route interrupts retry backoff without erasing possible delivery
  it('fences pending Browser retries before channel cutover', async () => {
    const browser = await browserFixture();
    await enroll(browser, 'retry-fixture');
    const router = new NotificationDelivery({ channel: 'browser' }, origin, browser);
    sendNotification.mockRejectedValueOnce({ statusCode: 503, headers: { 'retry-after': '5' } });
    const sending = router.notify(message);
    // wait for provider failure so shutdown takes place during the retry window
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith('[push] provider request failed', expect.objectContaining({ retry: true, status: 503 })));
    router.close();

    await expect(sending).resolves.toMatchObject({ outcome: 'ambiguous' });
    await expect(router.notify(message)).resolves.toEqual({ outcome: 'not-sent', attempted: false });
    expect(sendNotification).toHaveBeenCalledOnce();
  });

  // let a queued browser update settle while its previous provider request is still open
  it('reports a queued browser send as unsent as soon as shutdown fences admission', async () => {
    const browser = await browserFixture();
    await enroll(browser, 'shutdown-queued');
    let finish!: () => void;
    sendNotification.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const router = new NotificationDelivery({ channel: 'browser' }, origin, browser);
    const started = router.notify(message);
    await vi.waitFor(() => expect(sendNotification).toHaveBeenCalledOnce());
    const queued = router.notify(message);
    await vi.waitFor(async () => expect((await browser.diagnostics.snapshot()).filter(entry => entry.stage === 'generated')).toHaveLength(2));

    router.close();
    try {
      await expect(queued).resolves.toEqual({ outcome: 'not-sent' });
    } finally { finish(); }
    await expect(started).resolves.toEqual({ outcome: 'accepted' });
    expect(sendNotification).toHaveBeenCalledOnce();
  });
});
