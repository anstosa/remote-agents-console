import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { davoNotificationMatchesRequest, davoNotificationOutboxSchema, type DavoNotificationOutboxV1, type DavoStateV1 } from '../src/davo/contracts.js';
import { DavoStore } from '../src/davo/store.js';
import { NotificationDelivery } from '../src/notification-delivery.js';
import { davoNotification } from '../src/notifications.js';

const folders: string[] = [];
const origin = new URL('https://rac.example.test');

// isolate a real davo store and its retention window
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'rac-davo-notify-'));
  folders.push(directory);
  const file = join(directory, 'state.json');
  const clock = new Date();
  const expiresAt = new Date(clock.getTime() + 60_000).toISOString();
  // reopen with an unchanged retention clock during cutover
  const reopen = () => new DavoStore({ file, now: () => clock });
  return { file, reopen, store: reopen(), now: clock.toISOString(), expiresAt };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

// seed one genuine pending choice with its retained prompt publication
async function addChoice(current: Fixture, id: string, delivery: Pick<DavoNotificationOutboxV1, 'state' | 'attempts' | 'deliveryChannel' | 'certaintyCounts'>): Promise<DavoNotificationOutboxV1> {
  const user = await current.store.appendUserTranscript({ voiceSessionId: 'voice-1', providerSessionId: 'provider-1', providerItemId: 'item-' + id, text: 'Choose a fixture option' });
  const target = { projectId: 'project-1', placeId: 'place-1', worktreeId: 'worktree-1', agentId: 'agent-' + id, processGeneration: 1, targetActivityEpoch: 'epoch-' + id, expectedPromptChainHead: 'prompt-' + id };
  const event = { id: 'outbox-' + id, requestId: id, kind: 'choice', eventId: 'choice-' + id, tag: 'davo-choice-' + id, createdAt: current.now, ...delivery } satisfies DavoNotificationOutboxV1;
  // write schema-validated request, operation and notification together
  await current.store.transact(state => {
    const generation = state.retention.generation;
    state.requests.push({
      id, originalMessageId: user.id, originalRequestedAt: current.now, originalLocalDate: user.localDate,
      state: 'awaiting-choice', revision: 1, admittedGeneration: generation,
      instanceQualifiedTarget: { ...target, instanceId: 'destination' }, targetActivityEpoch: target.targetActivityEpoch, expectedPromptChainHead: target.expectedPromptChainHead,
      principal: { principalKind: 'davo-continuation', principalOwnerHash: 'a'.repeat(64), originInstanceId: 'origin', destinationInstanceId: 'destination', admittedAt: current.now, expiresAt: current.expiresAt, sourceScopeSnapshot: ['status:read', 'prompts:write'], target, rights: ['correlated-prompt:observe', 'same-chain-followup:enqueue', 'davo-chat:append', 'davo-notification:enqueue'] },
      dispatch: { state: 'published', operationId: 'operation-' + id, payloadDigest: 'b'.repeat(64), promptId: target.expectedPromptChainHead },
      criteria: [{ id: 'criterion-1', statement: 'Choose a fixture option' }], requiredChecks: ['checks'],
      coordination: { followupCycles: 0, evaluationTimestamps: [], cumulativeFollowupBytes: 0, extraAuthorizedBatches: 0 },
      attention: { kind: 'davo_continuation_choice', choiceId: event.eventId, reason: 'followup-budget', options: ['authorize-one-more-batch', 'stop-followup'] },
      notification: { eventId: event.eventId, outcome: event.kind, revision: 1 }
    });
    state.operations.push({ operationId: 'operation-' + id, requestId: id, destinationInstanceId: 'destination', kind: 'original-delegation', generation, targetActivityEpoch: target.targetActivityEpoch, payloadDigest: 'b'.repeat(64), state: 'published', promptId: target.expectedPromptChainHead, createdAt: current.now, expiresAt: current.expiresAt });
    state.notificationOutbox.push(event);
  });
  return event;
}

// prepare a join route without a live provider or browser authority
function joinRouter(fetcher: typeof fetch) {
  return new NotificationDelivery({ channel: 'join', join: { apiKey: 'fixture-key', deviceIds: ['fixture-device'], group: 'RAC' } }, origin, { notify: vi.fn(), notifyDavo: vi.fn() }, fetcher);
}

// use a real retained choice predicate at the serialized boundary
function choiceCanSend(state: Readonly<DavoStateV1>, eventId: string, now: number): boolean {
  const event = state.notificationOutbox.find(row => row.eventId === eventId);
  const request = state.requests.find(row => row.id === event?.requestId);
  return event?.state === 'dispatching' && request !== undefined && davoNotificationMatchesRequest(event, request) && now < Date.parse(request.principal.expiresAt);
}

// dispatch one retained choice through the real store frontier
function notifyChoice(store: DavoStore, router: NotificationDelivery, eventId: string, expiresAt: string) {
  return router.notifyDavo(eventId, davoNotification(eventId, 'choice'), expiresAt, start => store.guardedEffect(state => choiceCanSend(state, eventId, Date.now()), start));
}

// clear files owned by each test
afterEach(async () => {
  // remove each private store and its staging artifacts
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// exercise reboot and final delivery boundaries with real persisted state
describe('Davo notification channel', () => {
  // delayed startup cannot acquire claims before the termination fence is armed
  it('retains unstarted Davo work through startup SIGTERM and delivers after ready', async () => {
    const current = await fixture();
    await addChoice(current, 'startup', { state: 'ready', attempts: 0 });
    // inspect the committed file without opening a second store that could recover the live writer's staging files
    const outboxRow = async () => (JSON.parse(await readFile(current.file, 'utf8')) as DavoStateV1).notificationOutbox[0];
    const posts: Array<{ body: unknown; reply: ServerResponse }> = [];
    // accept only synthetic notifications from the isolated application
    const receiver = createServer(async (request, reply) => {
      let raw = '';
      // read the full post before proving that delivery started
      for await (const chunk of request) raw += chunk.toString();
      // hold the response while the test verifies the in-flight durable claim
      posts.push({ body: JSON.parse(raw), reply });
    });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
    const directory = join(current.file, '..');
    const program = `
      import { buildApp } from ${JSON.stringify(new URL('../src/app.ts', import.meta.url).href)};
      import { AuthService } from ${JSON.stringify(new URL('../src/auth/service.ts', import.meta.url).href)};
      import { closeOnTermination } from ${JSON.stringify(new URL('../src/shutdown.ts', import.meta.url).href)};
      import { NotificationDelivery } from ${JSON.stringify(new URL('../src/notification-delivery.ts', import.meta.url).href)};
      const [mode, url] = process.argv.slice(1);
      const origin = new URL('https://rac.example.test');
      const notifications = { channel: 'join', join: { apiKey: 'startup-key', deviceIds: ['startup-device'], group: 'RAC' } };
      // redirect only the injected transport to this isolated receiver
      const fixtureFetch = (endpoint, options) => {
        if (String(endpoint) !== 'https://joinjoaomgcd.appspot.com/_ah/api/messaging/v1/sendPush') throw new Error('unexpected join destination');
        return fetch(new URL(new URL(endpoint).pathname, url), options);
      };
      const delivery = new NotificationDelivery(notifications, origin, {}, fixtureFetch);
      const app = await buildApp({
        name: 'Startup fixture', publicOrigin: origin, listen: { host: '127.0.0.1', port: 0 },
        remoteServers: [], trustedProxyIps: new Set(), pollIntervalMs: 500, adapters: {}, projects: [],
        integrations: { enabled: true, realtime: { enabled: true, name: 'Davo', context: '' }, multiInstance: { enabled: false } },
        mcpTools: {}, notifications
      }, { auth: new AuthService('$argon2id$unused', Buffer.alloc(32, 5).toString('base64url')), notificationDelivery: delivery });
      const stopping = closeOnTermination(async () => {
        delivery.close();
        await Promise.all([app.updateNotifications.close(), app.close()]);
      });
      if (mode === 'startup') {
        process.stdout.write('startup-held');
        await new Promise(resolve => setTimeout(resolve, 20000));
      }
      if (!stopping()) await app.listen({ host: '127.0.0.1', port: 0 });
    `;
    const children: Array<{ child: ReturnType<typeof spawn>; exit: Promise<unknown[]> }> = [];
    // run both lifetimes with the same retained outbox and no installation credentials
    const run = (mode: string) => {
      const child = spawn(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), '--input-type=module', '-e', program, mode, url], {
        cwd: directory,
        env: { PATH: process.env.PATH, RAC_DAVO_STATE_FILE: current.file, RAC_SERVER_CHECKOUT: directory, RAC_OPENAI_API_KEY: 'synthetic-provider-key', RAC_SESSION_SECRET: Buffer.alloc(32, 5).toString('base64url') },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const exit = once(child, 'exit');
      children.push({ child, exit });
      let output = '';
      child.stdout!.on('data', chunk => { output += chunk.toString(); });
      return { child, exit, output: () => output };
    };
    try {
      const first = run('startup');
      await vi.waitFor(() => expect(first.output()).toContain('startup-held'), { timeout: 10_000 });
      // cross a complete dispatch interval while production startup is still awaiting recovery
      await new Promise(resolve => setTimeout(resolve, 2200));
      expect(posts).toHaveLength(0);
      expect(await outboxRow()).toMatchObject({ state: 'ready', attempts: 0 });
      expect(first.child.kill('SIGTERM')).toBe(true);
      await expect(first.exit).resolves.toEqual([0, null]);
      expect(await outboxRow()).toMatchObject({ state: 'ready', attempts: 0 });

      const restarted = run('ready');
      await vi.waitFor(() => expect(posts).toHaveLength(1), { timeout: 10_000 });
      expect(await outboxRow()).toMatchObject({ state: 'dispatching', attempts: 1, deliveryChannel: 'join' });
      expect(posts[0]!.body).toMatchObject({ apikey: 'startup-key', deviceIds: 'startup-device', group: 'RAC', notificationId: expect.any(String) });
      posts[0]!.reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ success: true }));
      // a received post is not settlement, so allow the transport deadline for durable acknowledgement
      await vi.waitFor(async () => expect(await outboxRow()).toMatchObject({
        state: 'attempted', attempts: 1, deliveryChannel: 'join',
        certaintyCounts: { acceptedAtLeastOnce: 1, definitelyNotSent: 0, ambiguous: 0 }
      }), { timeout: 10_000 });
      expect(restarted.child.kill('SIGTERM')).toBe(true);
      await expect(restarted.exit).resolves.toEqual([0, null]);
      expect(posts).toHaveLength(1);
    } finally {
      // retire only child processes and sockets created by this fixture
      for (const { child, exit } of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exit.catch(() => undefined);
      }
      receiver.closeAllConnections();
      await new Promise<void>(resolve => receiver.close(() => resolve()));
    }
  }, 30_000);

  // carry only proved unsent work into a new transport
  it('transfers wholly unsent browser work and fences uncertain retries at cutover', async () => {
    const current = await fixture();
    const certaintyCounts = { definitelyNotSent: 1, acceptedAtLeastOnce: 1, ambiguous: 0 };
    const unsentCounts = { definitelyNotSent: 2, acceptedAtLeastOnce: 0, ambiguous: 0 };
    const ambiguousCounts = { definitelyNotSent: 1, acceptedAtLeastOnce: 0, ambiguous: 1 };
    await addChoice(current, 'legacy-retry', { state: 'ready', attempts: 1, certaintyCounts });
    await addChoice(current, 'legacy-in-flight', { state: 'dispatching', attempts: 1 });
    await addChoice(current, 'all-unsent', { state: 'ready', attempts: 1, deliveryChannel: 'browser', certaintyCounts: unsentCounts });
    await addChoice(current, 'ambiguous-retry', { state: 'ready', attempts: 1, deliveryChannel: 'browser', certaintyCounts: ambiguousCounts });
    await addChoice(current, 'unproved-retry', { state: 'ready', attempts: 1, deliveryChannel: 'browser' });
    await addChoice(current, 'retired-provider-accepted', { state: 'attempted', attempts: 1, deliveryChannel: 'apprise', certaintyCounts });
    await addChoice(current, 'retired-provider-in-flight', { state: 'dispatching', attempts: 1, deliveryChannel: 'apprise' });
    const untouched = await addChoice(current, 'untouched', { state: 'ready', attempts: 0 });
    const newBoot = current.reopen();
    const router = joinRouter(vi.fn<typeof fetch>());
    expect(router.davoAvailable).toBe(false);
    // activate only after the real store has persisted the channel transition
    await router.initialize(channel => newBoot.reconcileNotificationChannel(channel));
    expect(router.davoAvailable).toBe(true);
    expect((await newBoot.read()).notificationOutbox).toContainEqual(expect.objectContaining({ requestId: 'all-unsent', state: 'ready', deliveryChannel: 'join', certaintyCounts: unsentCounts }));

    const browserBoot = current.reopen();
    await browserBoot.reconcileNotificationChannel('browser');
    expect((await browserBoot.read()).notificationOutbox).toEqual([
      expect.objectContaining({ requestId: 'legacy-retry', state: 'attempted', deliveryChannel: 'browser', certaintyCounts }),
      expect.objectContaining({ requestId: 'legacy-in-flight', state: 'ambiguous', deliveryChannel: 'browser' }),
      expect.objectContaining({ requestId: 'all-unsent', state: 'ready', deliveryChannel: 'browser', certaintyCounts: unsentCounts }),
      expect.objectContaining({ requestId: 'ambiguous-retry', state: 'ambiguous', deliveryChannel: 'browser', certaintyCounts: ambiguousCounts }),
      expect.objectContaining({ requestId: 'unproved-retry', state: 'attempted', deliveryChannel: 'browser' }),
      expect.objectContaining({ requestId: 'retired-provider-accepted', state: 'attempted', deliveryChannel: 'apprise', certaintyCounts }),
      expect.objectContaining({ requestId: 'retired-provider-in-flight', state: 'ambiguous', deliveryChannel: 'apprise' }),
      untouched
    ]);
    const bytes = await readFile(current.file, 'utf8');
    await browserBoot.reconcileNotificationChannel('browser');
    expect(await readFile(current.file, 'utf8')).toBe(bytes);
  });

  // keep legacy schema support and reject simultaneous routing
  it('accepts a legacy claim or one known channel and rejects other channel values', () => {
    const legacy = { id: 'outbox', requestId: 'request', kind: 'choice', tag: 'davo-choice', state: 'dispatching', eventId: 'choice', attempts: 1, createdAt: new Date().toISOString() };
    expect(davoNotificationOutboxSchema.parse(legacy)).toEqual(legacy);
    expect(davoNotificationOutboxSchema.parse({ ...legacy, deliveryChannel: 'browser' })).toHaveProperty('deliveryChannel', 'browser');
    expect(davoNotificationOutboxSchema.parse({ ...legacy, deliveryChannel: 'join' })).toHaveProperty('deliveryChannel', 'join');
    expect(davoNotificationOutboxSchema.parse({ ...legacy, deliveryChannel: 'apprise' })).toHaveProperty('deliveryChannel', 'apprise');
    expect(davoNotificationOutboxSchema.safeParse({ ...legacy, deliveryChannel: 'both' }).success).toBe(false);
  });

  // isolate ordinary transport admission from retained davo cutover
  it('keeps ordinary Join and Browser delivery available with an unreadable Davo outbox', async () => {
    const current = await fixture();
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ success: true }));
    const pristine = joinRouter(fetcher);
    // a missing outbox does not delay ordinary join activation
    await pristine.initialize(channel => current.store.reconcileNotificationChannel(channel));
    expect(pristine.available).toBe(true);
    await expect(stat(current.file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(current.store.currentGeneration).toBeUndefined();

    await writeFile(current.file, 'not a durable outbox');
    const damaged = joinRouter(fetcher);
    const reopened = current.reopen();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // an activation failure cannot issue davo sends
    await damaged.initialize(channel => reopened.reconcileNotificationChannel(channel));
    expect(damaged.available).toBe(true);
    expect(damaged.davoAvailable).toBe(false);
    const guard = vi.fn();
    await expect(damaged.notifyDavo('choice', davoNotification('choice', 'choice'), current.expiresAt, guard)).resolves.toEqual({ channel: 'join', outcome: 'not-sent', attempted: false });
    expect(guard).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();

    const ordinary = { kind: 'test' as const, title: 'Test', body: 'Ordinary notification', tag: 'fixture', url: '/#settings' as const };
    await expect(damaged.notify(ordinary)).resolves.toEqual({ outcome: 'accepted', attempted: true });
    expect(fetcher).toHaveBeenCalledOnce();
    const browser = { notify: vi.fn(), notifyWithOutcome: vi.fn().mockResolvedValue({ outcome: 'accepted' }), notifyDavo: vi.fn() };
    const browserRouter = new NotificationDelivery({ channel: 'browser' }, origin, browser, fetcher);
    await browserRouter.initialize(channel => reopened.reconcileNotificationChannel(channel));
    expect(browserRouter.davoAvailable).toBe(false);
    await expect(browserRouter.notifyDavo('choice', davoNotification('choice', 'choice'), current.expiresAt, guard)).resolves.toMatchObject({ channel: 'browser' });
    expect(browser.notifyDavo).not.toHaveBeenCalled();
    await expect(browserRouter.notify(ordinary)).resolves.toEqual({ outcome: 'accepted' });
    expect(browser.notifyWithOutcome).toHaveBeenCalledExactlyOnceWith(ordinary);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await readFile(current.file, 'utf8')).toBe('not a durable outbox');
  });

  // simulate revocation while a caller waits to enter the final send boundary
  it.each(['consumed', 'expired'] as const)('does not start the POST after choice authority is %s', async reason => {
    const current = await fixture();
    const event = await addChoice(current, 'held', { state: 'dispatching', attempts: 1, deliveryChannel: 'join' });
    const fetcher = vi.fn<typeof fetch>();
    const router = joinRouter(fetcher);
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    let guardTime = Date.parse(current.now);
    // queue the revocation before the guard after the caller has captured its claim
    const revocation = current.store.transact(state => {
      // cross the original expiry at the frontier without expiring the router precheck
      if (reason === 'expired') { guardTime = Date.parse(current.expiresAt); return; }
      const request = state.requests[0]!;
      request.state = 'awaiting-agent';
      delete request.attention;
      delete request.notification;
      state.notificationOutbox[0]!.state = 'expired';
    });
    // try to start the post only while the retained outbox still owns it
    const result = router.notifyDavo(event.eventId, davoNotification(event.eventId, 'choice'), current.expiresAt, start => current.store.guardedEffect(state => choiceCanSend(state, event.eventId, guardTime), start));
    await revocation;
    const delivery = await result;
    expect(delivery).toEqual({ channel: 'join', outcome: 'expired', attempted: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await current.store.settleNotificationAttempt(event, delivery)).toMatchObject({ retry: false });
    expect((await current.reopen().read()).notificationOutbox[0]).toMatchObject({ state: 'expired', attempts: 1 });
  });

  // reopen only a claim whose provider request never started
  it('sends a claim once after shutdown before post admission', async () => {
    const current = await fixture();
    const event = await addChoice(current, 'shutdown', { state: 'dispatching', attempts: 1, deliveryChannel: 'join' });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ success: true }));
    const closing = joinRouter(fetcher);
    await closing.initialize(vi.fn().mockResolvedValue(undefined));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // fence the router after it enters the guard and before the durable frontier starts the request
    const unsent = await closing.notifyDavo(event.eventId, davoNotification(event.eventId, 'choice'), current.expiresAt, start => {
      closing.close();
      return current.store.guardedEffect(state => choiceCanSend(state, event.eventId, Date.now()), start);
    });
    expect(unsent).toEqual({ channel: 'join', outcome: 'not-sent', attempted: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await current.store.settleNotificationAttempt(event, unsent)).toEqual({
      retry: true,
      counts: { definitelyNotSent: 1, acceptedAtLeastOnce: 0, ambiguous: 0 }
    });

    const restarted = current.reopen();
    const nextRouter = joinRouter(fetcher);
    await nextRouter.initialize(channel => restarted.reconcileNotificationChannel(channel));
    const ready = (await restarted.read()).notificationOutbox[0]!;
    expect(ready).toMatchObject({ eventId: event.eventId, state: 'ready', attempts: 0 });
    expect(ready).not.toHaveProperty('deliveryChannel');
    // take the ordinary ready claim on the restarted store
    const claim = await restarted.transact(state => {
      const exact = state.notificationOutbox[0]!;
      exact.state = 'dispatching';
      exact.deliveryChannel = 'join';
      exact.attempts += 1;
      return exact;
    });
    const accepted = await notifyChoice(restarted, nextRouter, claim.eventId, current.expiresAt);
    expect(accepted).toEqual({ channel: 'join', outcome: 'accepted', attempted: true });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://joinjoaomgcd.appspot.com/_ah/api/messaging/v1/sendPush', expect.objectContaining({ method: 'POST' }));
    expect(await restarted.settleNotificationAttempt(claim, accepted)).toEqual({
      retry: false,
      counts: { definitelyNotSent: 0, acceptedAtLeastOnce: 1, ambiguous: 0 }
    });
    expect((await current.reopen().read()).notificationOutbox[0]).toMatchObject({ state: 'attempted', attempts: 1, deliveryChannel: 'join' });
  });

  // retain dispatched uncertainty across rejected and unreadable responses
  it.each([
    ['HTTP refusal', () => new Response(null, { status: 401 })],
    ['auth-shaped JSON', () => Response.json({ success: false, userAuthError: true })],
    ['malformed JSON', () => new Response('invalid JSON')]
  ] as const)('persists Join ambiguity for %s without reopening the claim', async (_description, response) => {
    const current = await fixture();
    const event = await addChoice(current, 'refused', { state: 'dispatching', attempts: 1, deliveryChannel: 'join' });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response());
    const router = joinRouter(fetcher);
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const refused = await notifyChoice(current.store, router, event.eventId, current.expiresAt);
    expect(refused).toEqual({ channel: 'join', outcome: 'ambiguous', attempted: true });
    expect(fetcher).toHaveBeenCalledOnce();
    const counts = { definitelyNotSent: 0, acceptedAtLeastOnce: 0, ambiguous: 1 };
    expect(await current.store.settleNotificationAttempt(event, refused)).toEqual({ retry: false, counts });
    const browserBoot = current.reopen();
    await browserBoot.reconcileNotificationChannel('browser');
    expect((await browserBoot.read()).notificationOutbox[0]).toMatchObject({ state: 'ambiguous', attempts: 1, deliveryChannel: 'join', certaintyCounts: counts });
  });

  // keep an interrupted provider request fenced after restarting
  it('preserves delivery ambiguity when shutdown interrupts an active post', async () => {
    const current = await fixture();
    const event = await addChoice(current, 'interrupted', { state: 'dispatching', attempts: 1, deliveryChannel: 'join' });
    // hold the provider response until the router cancels its own request
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => await new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    }));
    const router = joinRouter(fetcher);
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const pending = notifyChoice(current.store, router, event.eventId, current.expiresAt);
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    } finally { router.close(); }
    const interrupted = await pending;
    expect(interrupted).toEqual({ channel: 'join', outcome: 'ambiguous', attempted: true });
    const counts = { definitelyNotSent: 0, acceptedAtLeastOnce: 0, ambiguous: 1 };
    expect(await current.store.settleNotificationAttempt(event, interrupted)).toEqual({ retry: false, counts });
    const browserBoot = current.reopen();
    await browserBoot.reconcileNotificationChannel('browser');
    expect((await browserBoot.read()).notificationOutbox[0]).toMatchObject({ state: 'ambiguous', attempts: 1, deliveryChannel: 'join', certaintyCounts: counts });
  });

  // request initiation holds the frontier only until the network promise is obtained
  it('allows another durable transaction while the authorized POST response is pending', async () => {
    const current = await fixture();
    const event = await addChoice(current, 'current', { state: 'dispatching', attempts: 1, deliveryChannel: 'join' });
    let finish!: (response: Response) => void;
    // defer the network response independently of the store frontier
    const response = new Promise<Response>(resolve => { finish = resolve; });
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(response);
    const router = joinRouter(fetcher);
    await router.initialize(vi.fn().mockResolvedValue(undefined));
    // the effect begins at the frontier before its pending result is awaited
    const delivery = notifyChoice(current.store, router, event.eventId, current.expiresAt);
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce(), { timeout: 3000 });
      const message = davoNotification(event.eventId, 'choice');
      expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toMatchObject({ text: message.body, smallicon: new URL('/notification-badge.png', origin).href, icon: new URL('/favicon.png', origin).href, url: new URL(message.url, origin).href, group: 'RAC', deviceIds: 'fixture-device', notificationId: expect.any(String) });
      // publish a later exact change while the network operation is still pending
      await current.store.transact(state => { state.notificationOutbox[0]!.state = 'expired'; });
      expect((await current.store.read()).notificationOutbox[0]?.state).toBe('expired');
    } finally { finish(Response.json({ success: true })); }
    const accepted = await delivery;
    expect(accepted).toEqual({ channel: 'join', outcome: 'accepted', attempted: true });
    expect(await current.store.settleNotificationAttempt(event, accepted)).toMatchObject({ retry: false });
    expect((await current.reopen().read()).notificationOutbox[0]).toMatchObject({ state: 'expired' });
  });
});
