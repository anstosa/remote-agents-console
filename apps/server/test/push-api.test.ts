import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import argon2 from 'argon2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { buildApp, type Dependencies } from '../src/app.js';
import { ControlService } from '../src/auth/control.js';
import { AuthService } from '../src/auth/service.js';
import type { ValidatedConfig } from '../src/config/schema.js';
import { PushService } from '../src/push-service.js';
import { NotificationDelivery } from '../src/notification-delivery.js';
import { NotificationLifecycle } from '../src/notification-lifecycle.js';
import { createAgentNotificationEvent } from '../src/notification-events.js';
import type { Agent } from '../src/domain/models.js';

const config: ValidatedConfig = { name: 'Push fixture', remoteServers: [], listen: { host: '127.0.0.1', port: 8787 }, publicOrigin: new URL('https://agents.example.com'), trustedProxyIps: new Set(['127.0.0.1']), pollIntervalMs: 500, adapters: {}, projects: [] };
const joinConfiguration = { channel: 'join', join: { apiKey: 'fixture-private-key', deviceIds: ['device-one', 'device-two'], group: 'RAC' } } as const satisfies ValidatedConfig['notifications'];
const retiredConfiguration = { channel: 'apprise', apprise: { url: 'http://127.0.0.1:9', configKey: 'fixture-private-key' } } as const satisfies ValidatedConfig['notifications'];
const joinEndpoint = 'https://joinjoaomgcd.appspot.com/_ah/api/messaging/v1/sendPush';
const directories: string[] = [];
const endpoints: Server[] = [];
const apps: Awaited<ReturnType<typeof buildApp>>[] = [];

// sign in a fresh client without taking control from another session
const loginClient = async (app: Awaited<ReturnType<typeof buildApp>>) => {
  const bootstrap = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': bootstrap.json().csrfToken }, payload: { password: 'synthetic-password' } });
  expect(login.statusCode).toBe(200);
  const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': login.json().csrfToken as string, 'x-rac-notification-source': 'server-v1' };
  return { headers, active: login.json().active as boolean };
};

// carry agent identity through the same discovery and focus routes as a live pane
const agentFixture = (id: string, processBirth = 'original'): Agent => ({
  id, kind: 'codex', transport: 'tmux', panel: 'terminal', home: '/fixture', title: 'Question', attention: 'question',
  worktreeId: 'shared', recoveryProcessKey: `${id}:${processBirth}`,
  pane: { paneId: id, sessionId: 'socket:$1', socketFingerprint: 'socket' }
});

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
const fixture = async (notifications?: ValidatedConfig['notifications'], dependencies: Partial<Dependencies> = {}, davoState?: string) => {
  const directory = await mkdtemp(join(tmpdir(), 'rac-push-api-'));
  directories.push(directory);
  vi.stubEnv('RAC_PUSH_SUBSCRIPTIONS_FILE', join(directory, 'push-subscriptions.json'));
  const davoFile = join(directory, 'davo-state.json');
  vi.stubEnv('RAC_DAVO_STATE_FILE', davoFile);
  // seed a retained outbox before app initialization
  if (davoState !== undefined) await writeFile(davoFile, davoState);
  vi.stubEnv('RAC_VAPID_PUBLIC_KEY', undefined);
  vi.stubEnv('RAC_VAPID_PRIVATE_KEY', undefined);
  const push = new PushService();
  const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
  const app = await buildApp({ ...config, ...(notifications === undefined ? {} : { notifications }) }, { auth: new AuthService(hash, Buffer.alloc(32, 44).toString('base64url')), push, updateNotificationsFile: join(directory, 'update-notifications.json'), ...dependencies });
  apps.push(app);
  const { headers } = await loginClient(app);
  return { app, directory, headers, push };
};

describe('managed push identity API', () => {
  // exercise deliberate focus and content-free reconciliation under distinct sessions
  it('acknowledges one proven agent frontier and dismisses its original Join recipients', async () => {
    const a = agentFixture('%1');
    const b = agentFixture('%2');
    const agents = [a, b];
    const lifecycle = new NotificationLifecycle(null);
    lifecycle.observe(agents);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ success: true }));
    const browser = { notify: vi.fn(), notifyDavo: vi.fn() };
    const delivery = new NotificationDelivery(joinConfiguration, config.publicOrigin, browser, fetcher);
    const discovery = {
      worktreesNow: () => [],
      target: async (id: string) => ({ agent: agents.find(agent => agent.id === id) }),
      dashboard: async () => ({ generation: 1, places: [], agents, projects: [] })
    };
    const { app, headers } = await fixture(joinConfiguration, { notificationDelivery: delivery, notificationLifecycle: lifecycle, discovery: discovery as never });
    const receiving = await loginClient(app);
    expect(receiving.active).toBe(false);

    // reserve and deliver separate issued events for both agents
    const issue = async (agent: Agent, eventSequence: number) => {
      const event = lifecycle.reserve(agent, createAgentNotificationEvent({
        agentId: agent.id, eventId: `question-${eventSequence}`, eventEpoch: 'fixture-event-epoch', eventSequence,
        generatedAt: Date.now(), kind: 'question', url: `/#agent=${encodeURIComponent(agent.id)}`
      }))!;
      expect(await delivery.notify({ ...event, title: 'Question', body: 'fixture private question' })).toMatchObject({ outcome: 'accepted' });
      const { displayTag, eventId, eventEpoch, entityId, kind, cursor } = event;
      return { displayTag, eventId, eventEpoch, eventSequence, entityId, kind, cursor: cursor! };
    };
    const first = await issue(a, 1);
    const through = await issue(a, 2);
    const sibling = await issue(b, 3);
    const later = await issue(a, 4);
    const entries = [first, through, sibling, later];
    const dismissUrl = `/api/agents/${encodeURIComponent(a.id)}/notifications/dismiss`;
    const reconcileUrl = '/api/notifications/reconcile';
    const acceptedFocus = { protocolVersion: 2, cursor: through.cursor };

    expect((await app.inject({ method: 'POST', url: dismissUrl, headers, payload: { completionId: first.eventId } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: dismissUrl, headers, payload: { ...acceptedFocus, cursor: { ...through.cursor, ordinal: later.cursor.ordinal } } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: dismissUrl, headers, payload: { ...acceptedFocus, cursor: sibling.cursor } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: dismissUrl, headers: receiving.headers, payload: acceptedFocus })).statusCode).toBe(423);
    expect((await app.inject({ method: 'POST', url: reconcileUrl, headers: receiving.headers, payload: { entries } })).json()).toEqual({ entries: [], frontiers: [], trackedLegacy: [] });
    expect(fetcher).toHaveBeenCalledTimes(4);

    const focusReceipt = await app.inject({ method: 'POST', url: dismissUrl, headers, payload: { ...acceptedFocus, includeFrontier: true } });
    const frontier = { installationId: through.cursor.installationId, scopeId: through.cursor.scopeId, acknowledgedThrough: through.cursor.ordinal };
    expect(focusReceipt.statusCode).toBe(200);
    expect(focusReceipt.json()).toEqual({ frontier });
    expect((await app.inject({ method: 'POST', url: dismissUrl, headers, payload: acceptedFocus })).statusCode).toBe(204);
    const reconciled = await app.inject({ method: 'POST', url: reconcileUrl, headers: receiving.headers, payload: { entries: [first, sibling, later] } });
    expect(reconciled.statusCode).toBe(200);
    expect(reconciled.json()).toEqual({ entries: [first], frontiers: [frontier], trackedLegacy: [] });
    expect(reconciled.body).not.toContain('fixture private question');
    expect((await app.inject({ method: 'POST', url: reconcileUrl, headers: receiving.headers, payload: { entries: [{ ...sibling, cursor: through.cursor }] } })).json()).toEqual({ entries: [], frontiers: [], trackedLegacy: [] });
    expect((await app.inject({ method: 'POST', url: reconcileUrl, headers: receiving.headers, payload: { entries: [] } })).json()).toEqual({ entries: [], frontiers: [], trackedLegacy: [] });
    expect((await app.inject({ method: 'GET', url: '/api/dashboard', headers: receiving.headers })).statusCode).toBe(423);
    expect((await app.inject({ method: 'POST', url: reconcileUrl, headers: { host: headers.host, origin: headers.origin }, payload: { entries } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: reconcileUrl, headers: { ...receiving.headers, origin: 'https://other.example.test' }, payload: { entries } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: reconcileUrl, headers: { ...receiving.headers, 'x-csrf-token': 'wrong' }, payload: { entries } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: reconcileUrl, headers: receiving.headers, payload: { entries: [{ ...first, title: 'unexpected' }] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: reconcileUrl, headers: receiving.headers, payload: { entries: Array(101).fill(first) } })).statusCode).toBe(400);

    // every expiry update targets its own earlier id and the original receivers
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(6));
    const payloads = fetcher.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(payloads.slice(4)).toEqual(payloads.slice(0, 2).map(({ notificationId }) => ({
      apikey: 'fixture-private-key', deviceIds: 'device-one,device-two', group: 'RAC', notificationId,
      title: 'Remote Agent Console', timeout: 1
    })));
    expect(browser.notify).not.toHaveBeenCalled();

    // replacing the pane process cannot transfer old focus authority
    agents[0] = agentFixture(a.id, 'replacement');
    expect((await app.inject({ method: 'POST', url: dismissUrl, headers, payload: acceptedFocus })).statusCode).toBe(409);
  });

  // recertify control after slow discovery before committing a receipt
  it('rejects a focus receipt from a controller displaced during target resolution', async () => {
    const owner = agentFixture('%1');
    const lifecycle = new NotificationLifecycle(null);
    lifecycle.observe([owner]);
    const source = createAgentNotificationEvent({
      agentId: owner.id, eventId: 'question', eventEpoch: 'fixture-target-epoch', eventSequence: 1,
      generatedAt: Date.now(), kind: 'question', url: '/#agent=%251'
    });
    const { cursor } = lifecycle.reserve(owner, source)!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let enter!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const discovery = {
      worktreesNow: () => [],
      // hold native target resolution until another authenticated client takes control
      target: async () => { enter(); await held; return { agent: owner }; },
      dashboard: async () => ({ generation: 1, places: [], agents: [owner], projects: [] })
    };
    const { app, headers } = await fixture(undefined, { notificationLifecycle: lifecycle, discovery: discovery as never });
    const receiving = await loginClient(app);
    const url = '/api/agents/%251/notifications/dismiss';
    const payload = { protocolVersion: 2, cursor };
    const pending = app.inject({ method: 'POST', url, headers, payload });
    try {
      await entered;
      const takeover = await app.inject({ method: 'POST', url: '/api/auth/take-control', headers: receiving.headers, payload: { deviceName: 'Receiving device' } });
      expect(takeover.json()).toMatchObject({ active: true });
    } finally { release(); }
    expect((await pending).statusCode).toBe(423);
    expect(lifecycle.allows({ ...source, cursor, title: 'Question', body: 'Fixture' })).toBe(true);
    expect((await app.inject({ method: 'POST', url, headers: receiving.headers, payload })).statusCode).toBe(204);
    expect(lifecycle.allows({ ...source, cursor, title: 'Question', body: 'Fixture' })).toBe(false);
  });

  // fence pending notification mutations even if durable control release fails
  it('rejects retired notification authority during delayed logout and preserves a signed-in spectator', async () => {
    const agent = agentFixture('%1');
    const lifecycle = new NotificationLifecycle(null);
    lifecycle.observe([agent]);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ success: true }));
    const delivery = new NotificationDelivery(joinConfiguration, config.publicOrigin, { notify: vi.fn(), notifyDavo: vi.fn() }, fetcher);
    const control = new ControlService();
    const discoveryGate = Promise.withResolvers<void>();
    const logoutGate = Promise.withResolvers<void>();
    const release = vi.spyOn(control, 'release').mockReturnValue(logoutGate.promise);
    // hold focus and census independently from the control release promise
    const paused = vi.fn(async () => { await discoveryGate.promise; });
    const discovery = {
      worktreesNow: () => [],
      target: async () => { await paused(); return { agent }; },
      dashboard: async () => { await paused(); return { generation: 1, places: [], agents: [], projects: [] }; },
      notificationPhysicalPaneCensus: () => ({ panes: new Set<string>(), sockets: new Set(['socket']) })
    };
    const { app, headers } = await fixture(joinConfiguration, { control, notificationDelivery: delivery, notificationLifecycle: lifecycle, discovery: discovery as never });
    const spectator = await loginClient(app);
    const issued = lifecycle.reserve(agent, createAgentNotificationEvent({
      agentId: agent.id, eventId: 'pending-question', eventEpoch: 'fixture-event-epoch', eventSequence: 1,
      generatedAt: Date.now(), kind: 'question', url: '/#agent=%251'
    }))!;
    const message = { ...issued, title: 'Question', body: 'Fixture' };
    expect((await delivery.notify(message)).outcome).toBe('accepted');
    const before = lifecycle.health();
    const focus = { protocolVersion: 2, cursor: issued.cursor };
    const pending = [
      app.inject({ method: 'POST', url: '/api/agents/%251/notifications/dismiss', headers, payload: focus }),
      app.inject({ method: 'GET', url: '/api/notifications/health', headers }),
      app.inject({ method: 'POST', url: '/api/notifications/recovery', headers, payload: {
        action: 'forget', ids: [...before.entries.map(row => row.id), `scope:${issued.cursor!.scopeId}`], confirmation: 'forget-selected-notifications'
      } })
    ];
    let logout: PromiseLike<{ statusCode: number }> | undefined;
    try {
      await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(3));
      logout = app.inject({ method: 'POST', url: '/api/auth/logout', headers });
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
      expect((await app.inject({ method: 'POST', url: '/api/notifications/reconcile', headers, payload: { entries: [] } })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url: '/api/notifications/reconcile', headers: spectator.headers, payload: { entries: [] } })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/api/agents/%251/notifications/dismiss', headers, payload: focus })).statusCode).toBe(401);
    } finally {
      discoveryGate.resolve();
      // simulate control storage failure while the old generation still exists
      if (logout !== undefined) logoutGate.reject(new Error('test control release failed'));
    }
    expect((await Promise.all(pending)).map(response => response.statusCode)).toEqual([423, 423, 423]);
    expect((await logout)?.statusCode).toBe(500);
    expect(lifecycle.health()).toEqual(before);
    expect(lifecycle.allows(message)).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  // recover exact provider rows without ceding authority over scope selections
  it.each(['degraded', 'rejected'] as const)('keeps exact Join recovery available during %s discovery', async outage => {
    const agent = agentFixture('%1');
    const lifecycle = new NotificationLifecycle(null);
    lifecycle.observe([agent]);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ success: true }));
    const delivery = new NotificationDelivery(joinConfiguration, config.publicOrigin, { notify: vi.fn(), notifyDavo: vi.fn() }, fetcher);
    // force both routes by making discovery fail before returning any fresh pane proof
    const dashboard = vi.fn(async () => {
      // a discovery exception provides no more authority than a degraded snapshot
      if (outage === 'rejected') throw new Error('unavailable fixture');
      return { generation: 1, places: [], agents: [], projects: [], tmuxOutage: { unavailableSockets: 1 } };
    });
    const { app, headers } = await fixture(joinConfiguration, { notificationDelivery: delivery, notificationLifecycle: lifecycle, discovery: { dashboard, worktreesNow: () => [] } as never });
    const issued = lifecycle.reserve(agent, createAgentNotificationEvent({
      agentId: agent.id, eventId: 'recover-question', eventEpoch: 'fixture-event-epoch', eventSequence: 1,
      generatedAt: Date.now(), kind: 'question', url: '/#agent=%251'
    }))!;
    expect(lifecycle.trackLegacy({ ...issued, title: 'Question', body: 'Fixture' })).toBe(true);
    expect((await delivery.notify({ ...issued, title: 'Question', body: 'Fixture' })).outcome).toBe('accepted');
    const { entries } = lifecycle.health();
    const joinId = entries.find(row => row.kind === 'join')!.id;
    const scopeId = `scope:${issued.cursor!.scopeId}`;
    const legacyId = `legacy:${issued.cursor!.eventHash}`;
    // run one recovery through the same authenticated HTTP route
    const recover = (action: 'retry' | 'forget' | 'retire', ids: string[], confirmation?: string) =>
      app.inject({ method: 'POST', url: '/api/notifications/recovery', headers, payload: { action, ids, confirmation } });
    expect((await recover('forget', [joinId, scopeId], 'forget-selected-notifications')).statusCode).toBe(409);
    expect((await recover('forget', [legacyId], 'forget-selected-notifications')).statusCode).toBe(409);
    expect(lifecycle.health().entries).toEqual(entries);
    expect(dashboard).toHaveBeenCalledTimes(2);

    expect((await recover('retire', [joinId])).statusCode).toBe(200);
    await lifecycle.drain();
    expect((await recover('retry', [joinId])).statusCode).toBe(200);
    await lifecycle.drain();
    expect(fetcher).toHaveBeenCalledTimes(3);
    const sent = fetcher.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(sent.slice(1)).toEqual(sent.slice(1).map(() => ({
      apikey: 'fixture-private-key', deviceIds: 'device-one,device-two', group: 'RAC', notificationId: sent[0].notificationId,
      title: 'Remote Agent Console', timeout: 1
    })));
    expect((await recover('forget', [joinId])).statusCode).toBe(400);
    expect((await recover('forget', [joinId], 'forget-selected-notifications')).statusCode).toBe(200);
    expect(lifecycle.health().counts).toMatchObject({ join: 0, scopes: 1, legacy: 1 });
    expect(dashboard).toHaveBeenCalledTimes(2);
    const health = await app.inject({ method: 'GET', url: '/api/notifications/health', headers });
    expect(health.statusCode).toBe(200);
    expect(health.json().counts).toMatchObject({ join: 0, scopes: 1, legacy: 1 });
  });

  // a degraded census can recover only rows on the exact ended socket it proves
  it('recovers exact default socket history and rejects mixed degraded selections atomically', async () => {
    const defaultAgent = agentFixture('%1');
    const other = agentFixture('%2');
    other.pane = { ...other.pane!, socketFingerprint: 'other-socket', sessionId: 'other-socket:$1' };
    const lifecycle = new NotificationLifecycle(null);
    lifecycle.observe([defaultAgent, other]);
    // retain one exact downgrade mapping and scope for each physical socket
    const issue = (agent: Agent) => {
      const event = lifecycle.reserve(agent, createAgentNotificationEvent({
        agentId: agent.id, eventId: `question-${agent.id.slice(1)}`, eventEpoch: 'fixture-event-epoch', eventSequence: 1,
        generatedAt: Date.now(), kind: 'question', url: `/#agent=${encodeURIComponent(agent.id)}`
      }))!;
      expect(lifecycle.trackLegacy({ ...event, title: 'Question', body: 'Fixture' })).toBe(true);
      return { scope: `scope:${event.cursor!.scopeId}`, legacy: `legacy:${event.cursor!.eventHash}` };
    };
    const ended = issue(defaultAgent);
    const unrelated = issue(other);
    // even terminal evidence from an earlier, different socket is insufficient here
    lifecycle.observe([defaultAgent], {
      observation: 1, panes: new Set([JSON.stringify(['socket', '%1'])]), sockets: new Set(['socket']),
      endedSockets: new Set(['other-socket'])
    });
    let generation = 1;
    const discovery = {
      worktreesNow: () => [],
      dashboard: async () => ({
        generation: ++generation, places: [], agents: [], projects: [],
        tmuxOutage: { unavailableSockets: 1 }, tmuxLastKnownAgents: [{ ...defaultAgent, stale: true }]
      }),
      // emulate the default socket's current exact refused-inode proof
      notificationPhysicalPaneCensus: (snapshot: { generation: number }) => ({
        observation: snapshot.generation, panes: new Set<string>(), sockets: new Set<string>(), endedSockets: new Set(['socket'])
      })
    };
    const { app, headers } = await fixture(undefined, { notificationLifecycle: lifecycle, discovery: discovery as never });
    // submit one frozen selection with the explicit forgetting confirmation
    const forget = (ids: string[]) => app.inject({
      method: 'POST', url: '/api/notifications/recovery', headers,
      payload: { action: 'forget', ids, confirmation: 'forget-selected-notifications' }
    });
    expect((await forget([ended.legacy, unrelated.legacy])).statusCode).toBe(409);
    expect(lifecycle.health().counts).toMatchObject({ scopes: 2, legacy: 2, forgotten: 0 });
    expect((await forget([unrelated.scope])).statusCode).toBe(409);
    expect((await forget([ended.legacy])).statusCode).toBe(200);
    expect((await forget([ended.scope])).statusCode).toBe(200);
    expect(lifecycle.health().counts).toMatchObject({ scopes: 1, legacy: 1, forgotten: 2 });
    expect(lifecycle.health().entries.map(row => row.id)).toEqual(expect.arrayContaining([unrelated.scope, unrelated.legacy]));
  });

  // normal discovery must fence provider work without visiting notification settings
  it.each(['browser', 'join'] as const)('fences %s provider work after a confirmed pane departure', async channel => {
    const owner = agentFixture('%1');
    const unrelated = agentFixture('%2');
    const lifecycle = new NotificationLifecycle(null);
    let scan: 'present' | 'uncertain' | 'absent' = 'present';
    let observation = 0;
    const discovery = {
      worktreesNow: () => [],
      // retain healthy observations even as another pane becomes unknown
      dashboard: async () => ({
        generation: ++observation, places: [], agents: scan === 'present' ? [owner, unrelated] : [unrelated], projects: [],
        ...(scan === 'uncertain' ? { tmuxOutage: { unavailableSockets: 1, since: 'fixture' }, tmuxLastKnownAgents: [{ ...owner, stale: true }] } : {})
      }),
      // distinguish a successful empty census from a failed socket read
      notificationPhysicalPaneCensus: (snapshot: { generation: number }) => ({
        observation: snapshot.generation,
        panes: new Set((scan === 'present' ? [owner, unrelated] : [unrelated]).map(agent => JSON.stringify([agent.pane!.socketFingerprint, agent.pane!.paneId]))),
        sockets: new Set(scan === 'uncertain' ? [] : ['socket'])
      })
    };
    const heldJoin = Promise.withResolvers<void>();
    const heldBrowser = Promise.withResolvers<never>();
    const provider = vi.spyOn(webpush, 'sendNotification').mockImplementationOnce(() => heldBrowser.promise)
      .mockResolvedValue({ statusCode: 201, headers: {}, body: '' });
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => { await heldJoin.promise; return Response.json({ success: true }); });
    const delivery = new NotificationDelivery(joinConfiguration, config.publicOrigin, { notify: vi.fn(), notifyDavo: vi.fn() }, fetcher);
    const targetJoin = channel === 'join';
    const { app, headers, push } = await fixture(targetJoin ? joinConfiguration : undefined, {
      notificationLifecycle: lifecycle, discovery: discovery as never,
      ...(targetJoin ? { notificationDelivery: delivery } : {})
    });
    // observe the dashboard through the app's regular agent producer path
    const refresh = async () => expect((await app.inject({ method: 'GET', url: '/api/dashboard', headers })).statusCode).toBe(200);
    await refresh();
    const issue = (agent: Agent) => ({
      ...lifecycle.reserve(agent, createAgentNotificationEvent({
        agentId: agent.id, eventId: `question-${agent.id.slice(1)}`, eventEpoch: 'fixture-event-epoch', eventSequence: 1,
        generatedAt: Date.now(), kind: 'question', url: `/#agent=${encodeURIComponent(agent.id)}`
      }))!,
      title: `Question ${agent.id}`, body: 'Fixture'
    });
    const departed = issue(owner);
    const healthy = issue(unrelated);
    const blockers: Array<ReturnType<NotificationDelivery['notify']>> = [];
    // occupy both Join slots so the original owned event is still local
    if (targetJoin) {
      const blocker = { kind: 'test' as const, title: 'Blocker', body: 'Fixture', tag: 'blocker', url: '/#settings' as const };
      blockers.push(delivery.notify(blocker), delivery.notify(blocker));
    } else {
      await push.subscribe({ endpoint: 'https://push.example.test/retirement', keys: { auth: 'fixture-auth', p256dh: 'fixture-key' } });
    }
    // exercise the selected provider's real queue and retry logic
    const send = (message: ReturnType<typeof issue>) => targetJoin ? delivery.notify(message) : push.notifyWithOutcome(message);
    const pending = send(departed);
    try {
      await vi.waitFor(() => expect(targetJoin ? fetcher : provider).toHaveBeenCalledTimes(targetJoin ? 2 : 1));
      scan = 'uncertain';
      await refresh();
      expect(lifecycle.allows(departed)).toBe(true);
      scan = 'absent';
      await refresh();
      expect(lifecycle.allows(departed)).toBe(false);
      expect(lifecycle.allows(healthy)).toBe(true);
    } finally {
      heldJoin.resolve();
      // release an uncertain Browser request into its normal retry check
      if (!targetJoin) heldBrowser.reject(Object.assign(new Error('temporary provider error'), { statusCode: 503, headers: { 'Retry-After': '0' } }));
    }
    await Promise.all(blockers);
    expect((await pending).outcome).toBe(targetJoin ? 'not-sent' : 'ambiguous');
    expect((await send(healthy)).outcome).toBe('accepted');
    expect(fetcher).toHaveBeenCalledTimes(targetJoin ? 3 : 0);
    expect(provider).toHaveBeenCalledTimes(targetJoin ? 0 : 2);
  });

  // old pages retain their workspace but cannot trigger duplicate local alerts
  it('fences legacy update and review producers when Join is active', async () => {
    // no installer or review work may start for an incapable page
    const statuses = vi.fn(async () => []);
    const { app, headers } = await fixture(joinConfiguration, { agentUpdates: { statuses } as never });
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

  // a subscription key rotation cannot inherit a previous worker capability
  it('delivers extended agent identity only to the confirmed worker generation', async () => {
    const lifecycle = new NotificationLifecycle(null);
    const { app, headers, push } = await fixture(undefined, { notificationLifecycle: lifecycle });
    const register = '/api/push/subscriptions';
    const subscription = { endpoint: 'https://push.example.test/agent-capability', keys: { auth: 'fixture-auth', p256dh: 'fixture-client-key' } };
    const capabilityHeaders = { ...headers, 'x-rac-agent-notification-protocol': '2' };
    const owner = agentFixture('%1');
    lifecycle.observe([owner]);
    const provider = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201, headers: {}, body: '' });

    // use real lifecycle reservations so each payload has authentic identity
    const delivered = async (eventSequence: number) => {
      const source = createAgentNotificationEvent({
        agentId: owner.id, eventId: `disconnect-${eventSequence}`, eventEpoch: 'fixture-agent-epoch', eventSequence,
        generatedAt: Date.now(), kind: 'disconnected', tag: 'agent-disconnected-fixture', url: '/#agent=%251'
      });
      const event = lifecycle.reserve(owner, source)!;
      expect((await push.notifyWithOutcome({ ...event, title: 'Agent disconnected', body: 'Fixture' })).outcome).toBe('accepted');
      const wire = JSON.parse(provider.mock.lastCall![1]!);
      return { cursor: event.cursor, wire };
    };

    // system update proof is independent of the owned agent envelope
    const oldHeaders = { ...headers, 'x-rac-system-update-protocol': '1' };
    expect((await app.inject({ method: 'POST', url: register, headers: oldHeaders, payload: subscription })).statusCode).toBe(204);
    const legacy = await delivered(1);
    expect(legacy.wire).toMatchObject({ kind: 'disconnected', title: 'Agent disconnected', tag: 'agent-disconnected-fixture' });
    expect(legacy.wire).not.toHaveProperty('cursor');
    expect((await app.inject({ method: 'POST', url: register, headers: capabilityHeaders, payload: subscription })).statusCode).toBe(204);
    const confirmed = await delivered(2);
    expect(confirmed.wire).toMatchObject({ cursor: confirmed.cursor, eventId: 'disconnect-2' });

    const replacement = { ...subscription, keys: { ...subscription.keys, p256dh: 'replacement-key' } };
    expect((await app.inject({ method: 'POST', url: register, headers, payload: replacement })).statusCode).toBe(204);
    expect(await push.confirmAgentNotificationProtocol(subscription)).toBe(false);
    expect((await delivered(3)).wire).not.toHaveProperty('cursor');
    expect(provider).toHaveBeenCalledTimes(3);
  });

  // keep both active join and retired configuration independent of browser keys
  it.each([
    { configured: joinConfiguration, channel: 'join', available: true, upgradeRequired: false },
    { configured: retiredConfiguration, channel: 'disabled', available: false, upgradeRequired: true }
  ])('reports the $channel route without touching damaged browser storage', async ({ configured, channel, available, upgradeRequired }) => {
    const { app, directory, headers, push } = await fixture(configured);
    await writeFile(join(directory, 'push-vapid.json'), 'damaged-private-material', { mode: 0o600 });
    const response = await app.inject({ method: 'GET', url: '/api/push/public-key', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ notificationChannel: channel, notificationAvailable: available, notificationUpgradeRequired: upgradeRequired });
    expect(response.body).not.toContain('fixture-private-key');
    expect(push.enabled).toBe(false);
    expect(await readFile(join(directory, 'push-vapid.json'), 'utf8')).toBe('damaged-private-material');
    const session = await app.inject({ method: 'GET', url: '/api/auth/session', headers });
    expect(session.json()).toMatchObject({ notificationChannel: channel, notificationAvailable: available, notificationUpgradeRequired: upgradeRequired });
    const registration = await app.inject({ method: 'POST', url: '/api/push/subscriptions', headers, payload: { endpoint: 'https://push.example.test/browser', keys: { auth: 'fixture-auth', p256dh: 'fixture-client-key' } } });
    expect(registration.statusCode).toBe(409);
    await expect(readFile(join(directory, 'push-subscriptions.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    // a retired source cannot issue a test through either provider
    if (upgradeRequired) {
      const delivery = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: {} });
      expect(delivery.statusCode).toBe(503);
      expect(delivery.json()).toMatchObject({ channel: 'disabled', error: 'notification_channel_unavailable' });
    }
  });

  // exercise production composition without an authenticated page or browser push
  it('delivers server-observed updates through direct Join with no open browser', async () => {
    const received: { path: string; body: string }[] = [];
    const endpoint = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => { received.push({ path: request.url!, body }); response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ success: true })); });
    });
    endpoints.push(endpoint);
    await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
    const address = endpoint.address();
    expect(address).not.toBeNull();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const provider = vi.spyOn(webpush, 'sendNotification').mockRejectedValue(new Error('inactive transport used'));
    // observe the fixed provider request over synthetic local http
    const fixtureFetch: typeof fetch = (url, init) => {
      expect(String(url)).toBe(joinEndpoint);
      return fetch(new URL(new URL(String(url)).pathname, `http://127.0.0.1:${port}`), init);
    };
    const notificationDelivery = new NotificationDelivery(joinConfiguration, config.publicOrigin, { notify: vi.fn(), notifyDavo: vi.fn() }, fixtureFetch);
    const { app, directory, headers } = await fixture(joinConfiguration, {
      notificationDelivery,
      agentUpdates: { statuses: async () => [{ kind: 'codex', currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true }] } as never,
      serverAdmin: { revision: () => undefined, updatePreview: async () => undefined } as never
    });
    await app.updateNotifications.tick();
    await app.updateNotifications.tick();
    expect(received).toHaveLength(1);
    expect(received[0]!.path).toBe('/_ah/api/messaging/v1/sendPush');
    expect(JSON.parse(received[0]!.body)).toMatchObject({ title: 'Codex update available', apikey: 'fixture-private-key', deviceIds: 'device-one,device-two', group: 'RAC', notificationId: expect.any(String) });
    expect(received[0]!.body).toContain('https://agents.example.com/#launch');
    const testResponse = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: {} });
    expect(testResponse.statusCode).toBe(200);
    expect(testResponse.json()).toEqual({ channel: 'join', outcome: 'accepted' });
    expect(received).toHaveLength(2);
    expect(JSON.parse(received[1]!.body)).toMatchObject({ title: 'Remote Agent Console test notification', url: 'https://agents.example.com/#settings', group: 'RAC' });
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
  // hold the actual provider queues across controller loss
  it.each([
    ['join', 'logout'],
    ['join', 'takeover'],
    ['browser', 'logout'],
    ['browser', 'takeover']
  ] as const)('fences a queued %s test after %s and allows the new controller', async (channel, loss) => {
    const held = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const control = new ControlService();
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => { await held.promise; return Response.json({ success: true }); });
    const delivery = new NotificationDelivery(joinConfiguration, config.publicOrigin, { notify: vi.fn(), notifyDavo: vi.fn() }, fetcher);
    const routed = vi.spyOn(delivery, 'notify');
    const provider = vi.spyOn(webpush, 'sendNotification').mockImplementation(async () => {
      await held.promise;
      return { statusCode: 201, headers: {}, body: '' };
    });
    const targetJoin = channel === 'join';
    const { app, headers, push } = await fixture(targetJoin ? joinConfiguration : undefined, {
      control, ...(targetJoin ? { notificationDelivery: delivery } : {})
    });
    const next = await loginClient(app);
    expect(next.active).toBe(false);
    // submit exactly one controlling request to the settings endpoint
    const test = (owner: typeof headers) => app.inject({ method: 'POST', url: '/api/notifications/test', headers: owner, payload: {} });
    // transfer the reservation using ordinary explicit takeover
    const takeControl = async () => {
      const result = await app.inject({ method: 'POST', url: '/api/auth/take-control', headers: next.headers, payload: { deviceName: 'Next controller' } });
      expect(result.json()).toMatchObject({ active: true });
    };
    const block = { kind: 'review' as const, title: 'Held review', body: 'Fixture', tag: 'rac-notification-test', url: '/', worktreeId: 'fixture' };
    const callsBefore = targetJoin ? 2 : 1;
    let blocking: Array<Promise<unknown>>;
    // occupy both join slots or the browser endpoint's matching topic queue
    if (targetJoin) blocking = [delivery.notify(block), delivery.notify(block)];
    else {
      await push.subscribe({ endpoint: 'https://push.example.test/controller-fence', keys: { auth: 'fixture-auth', p256dh: 'fixture-key' } });
      blocking = [push.notifyWithOutcome(block)];
    }
    let logout: PromiseLike<{ statusCode: number }> | undefined;
    try {
      await vi.waitFor(() => expect(targetJoin ? fetcher : provider).toHaveBeenCalledTimes(callsBefore));
      const pending = test(headers);
      // see the test queue admission before changing control
      if (targetJoin) await vi.waitFor(() => expect(routed).toHaveBeenCalledTimes(callsBefore + 1));
      else await vi.waitFor(async () => expect(await push.diagnostics.snapshot()).toContainEqual(expect.objectContaining({ kind: 'test', stage: 'generated' })));
      // leave the old reservation present while logout waits for its durable release
      if (loss === 'logout') {
        const release = vi.spyOn(control, 'release').mockReturnValue(released.promise);
        logout = app.inject({ method: 'POST', url: '/api/auth/logout', headers });
        await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
      } else await takeControl();
      held.resolve();
      await Promise.all(blocking);
      const response = await pending;
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ channel, outcome: 'not-sent' });
      expect(targetJoin ? fetcher : provider).toHaveBeenCalledTimes(callsBefore);
      // fresh explicit control still has the normal provider path
      if (loss === 'logout') {
        released.resolve();
        expect((await logout)?.statusCode).toBe(204);
        await takeControl();
      }
      const fresh = await test(next.headers);
      expect(fresh.statusCode).toBe(200);
      expect(fresh.json()).toEqual({ channel, outcome: 'accepted' });
      expect(targetJoin ? fetcher : provider).toHaveBeenCalledTimes(callsBefore + 1);
    } finally {
      held.resolve();
      released.resolve();
    }
  }, 15_000);

  // boot with damaged davo storage while exercising the selected ordinary route
  it.each(['browser', 'join'] as const)('delivers a %s test with an unreadable Davo outbox', async channel => {
    const retained = 'retained outbox fixture with invalid JSON';
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ success: true }));
    const browser = { notify: vi.fn(), notifyDavo: vi.fn() };
    const delivery = new NotificationDelivery(joinConfiguration, config.publicOrigin, browser, fetcher);
    const provider = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201, headers: {}, body: '' });
    const targetJoin = channel === 'join';
    const { app, directory, headers, push } = await fixture(targetJoin ? joinConfiguration : undefined, targetJoin ? { notificationDelivery: delivery } : {}, retained);
    // keep the Browser route usable with its normal persisted signing and enrollment
    if (!targetJoin) await push.subscribe({ endpoint: 'https://push.example.test/damaged-davo', keys: { auth: 'fixture-auth', p256dh: 'fixture-key' } });
    const response = await app.inject({ method: 'POST', url: '/api/notifications/test', headers, payload: {} });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ channel, outcome: 'accepted' });
    expect(fetcher).toHaveBeenCalledTimes(targetJoin ? 1 : 0);
    expect(provider).toHaveBeenCalledTimes(targetJoin ? 0 : 1);
    expect(browser.notify).not.toHaveBeenCalled();
    expect(await readFile(join(directory, 'davo-state.json'), 'utf8')).toBe(retained);
  });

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
    const delivery = { channel: 'join', available: false, initialize: async () => {}, close: () => {}, notify };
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
    expect(uncertain.json()).toEqual({ channel: 'join', outcome: 'ambiguous' });
    expect(notify).toHaveBeenCalledOnce();
  });
});
