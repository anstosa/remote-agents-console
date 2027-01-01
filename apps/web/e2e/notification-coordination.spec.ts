import { expect, test, type CDPSession, type Page, type Route } from '@playwright/test';
import { dashboardSocketReady, emitDashboard, installDashboardSocket } from './dashboard-socket-fixture.js';
import { deliverPush, registerPushWorker } from './push-worker-fixture.js';

const origin = 'http://127.0.0.1:4173';
const harness = { origin, path: '/notification-coordination-harness', title: 'Notification coordination' };
const epoch = '00000000-0000-4000-8000-000000000001';

type Cursor = { installationId: string; scopeId: string; ordinal: number; eventHash: string; proof: string };
type Event = {
  schemaVersion: 1;
  eventId: string;
  eventEpoch: string;
  eventSequence: number;
  entityId: string;
  agentId: string;
  kind: 'finished' | 'question';
  generatedAt: number;
  tag: string;
  displayTag: string;
  worktreeId: string;
  url: string;
  title: string;
  body: string;
  cursor?: Cursor;
};
type Ack = { protocolVersion: number; outcome: string; audibleClaim: boolean; eventId?: string };
type Notice = { tag: string; data: Record<string, unknown> };
type NoticePresentation = { title: string; body: string; tag: string };

// use chromium's actual notification and service-worker implementation
test.use({ channel: 'chromium' });

// retain exact logical identity while varying agent and turn
function event(sequence = 1, agentId = 'agent-1'): Event {
  const tag = `agent-status-${agentId}`;
  return { schemaVersion: 1, eventId: `completion-${agentId}-${sequence}`, eventEpoch: epoch, eventSequence: sequence, entityId: `agent:${agentId}`, agentId, kind: 'finished', generatedAt: Date.now(), tag, displayTag: `rac-v1-${tag}`, worktreeId: 'shared-worktree', url: `/#agent=${agentId}`, title: `Done ${agentId}`, body: 'A completed turn is ready.' };
}

// give a fixture alert the opaque identity issued by its simulated server
function ownedEvent(sequence: number, agentId = 'agent-1'): Event & { cursor: Cursor } {
  return { ...event(sequence, agentId), cursor: { installationId: 'fixture', scopeId: agentId, ordinal: sequence, eventHash: 'h'.repeat(43), proof: 'a'.repeat(43) } };
}

// register the worker at the coordination suite's fixed origin
const register = (page: Page, session: CDPSession) => registerPushWorker(page, session, harness);

// keep each request correlated through its own message channel
async function rpc(page: Page, operation: string, values: Record<string, unknown>): Promise<Ack> {
  return page.evaluate(async ({ operation, values }) => {
    const registration = await navigator.serviceWorker.ready;
    // fail explicitly instead of silently using a mocked worker
    if (registration.active === null) throw new Error('active worker unavailable');
    const channel = new MessageChannel();
    const requestId = crypto.randomUUID();
    return new Promise<Ack>((resolve, reject) => {
      const timer = window.setTimeout(() => { channel.port1.close(); reject(new Error(`worker ${operation} acknowledgement missing`)); }, 5_000);
      // only the matching versioned response may settle this request
      channel.port1.onmessage = message => {
        const ack = message.data;
        // participate only when the test is acting as a current page
        if (values.sessionGuard === true && ack?.type === 'confirm-session' && ack.requestId === requestId) {
          channel.port1.postMessage({ requestId, type: 'session-current', challenge: ack.challenge });
          return;
        }
        // unrelated or malformed messages must not count as protocol evidence
        if (ack?.protocolVersion !== 1 || ack.requestId !== requestId) return;
        window.clearTimeout(timer);
        channel.port1.close();
        resolve(ack as Ack);
      };
      registration.active!.postMessage({ protocolVersion: 1, requestId, operation, ...values }, [channel.port2]);
    });
  }, { operation, values });
}

// dispatch without a queue fence so concurrent messages can race
const push = (session: CDPSession, registrationId: string, value: Event) => deliverPush(session, registrationId, value, undefined, origin);

// inspect the notifications actually retained by the browser
const notices = (page: Page): Promise<Notice[]> => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(notification => ({ tag: notification.tag, data: notification.data as Record<string, unknown> })));

// inspect user-visible copy without coupling existing identity assertions to presentation fields
const noticePresentations = (page: Page): Promise<NoticePresentation[]> => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(notification => ({ title: notification.title, body: notification.body, tag: notification.tag })));

// deliver one server-shaped generic davo alert through the real worker
const pushDavo = (session: CDPSession, registrationId: string, eventId: string, body: 'Your request is complete' | 'Your input is needed') => deliverPush(session, registrationId, {
  kind: 'davo', title: 'Davo update', body, tag: `davo-${eventId}`, url: '/#davo', sentAt: Date.now()
}, undefined, origin);

// all delivery orderings must converge without collapsing distinct turns
for (const order of ['page-first', 'push-first', 'concurrent'] as const) {
  test(`real page RPC and push coordinate the same event ${order}`, async ({ context, page }) => {
    await context.grantPermissions(['notifications'], { origin });
    const session = await context.newCDPSession(page);
    const registrationId = await register(page, session);
    const first = event();
    let ack: Ack;
    // cover each independently asynchronous channel order
    if (order === 'page-first') {
      ack = await rpc(page, 'display', { event: first, soundRequested: true });
      expect(ack.audibleClaim).toBe(true);
      await push(session, registrationId, first);
    } else if (order === 'push-first') {
      await push(session, registrationId, first);
      await expect.poll(() => notices(page)).toContainEqual(expect.objectContaining({ tag: first.displayTag }));
      ack = await rpc(page, 'display', { event: first, soundRequested: true });
      expect(ack.audibleClaim).toBe(false);
    } else {
      [ack] = await Promise.all([rpc(page, 'display', { event: first, soundRequested: true }), push(session, registrationId, first)]);
    }
    expect(ack.outcome).not.toBe('invalid');
    await expect.poll(() => notices(page)).toEqual([{ tag: first.displayTag, data: expect.objectContaining({ eventId: first.eventId, eventEpoch: epoch, eventSequence: 1 }) }]);
    const duplicate = await rpc(page, 'display', { event: first, soundRequested: true });
    expect(duplicate.audibleClaim).toBe(false);
    const next = event(2);
    const nextAck = await rpc(page, 'display', { event: next, soundRequested: true });
    expect(nextAck.audibleClaim).toBe(true);
    await expect.poll(() => notices(page)).toEqual([{ tag: next.displayTag, data: expect.objectContaining({ eventId: next.eventId, eventSequence: 2 }) }]);
    await session.detach();
  });
}

// an exact old close cannot delete the newer display occupying the same logical slot
test('delayed push and stale close preserve the newer exact event', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await register(page, session);
  const first = event();
  const next = event(2);
  await rpc(page, 'display', { event: first, soundRequested: false });
  await rpc(page, 'display', { event: next, soundRequested: false });
  await push(session, registrationId, first);
  await expect.poll(async () => (await notices(page)).find(notice => notice.tag === next.displayTag)?.data.eventId).toBe(next.eventId);
  await expect.poll(async () => (await notices(page)).some(notice => notice.tag.startsWith('rac-v1-compat-'))).toBe(true);
  await rpc(page, 'close', { event: first, sessionGuard: true });
  await expect.poll(async () => (await notices(page)).find(notice => notice.tag === next.displayTag)?.data.eventId).toBe(next.eventId);
  await session.detach();
});

// legacy writers and independent agents cannot mutate the strict current resource
test('legacy page tags and sibling agents do not replace strict current notifications', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  await register(page, session);
  const first = event();
  const sibling = event(1, 'agent-2');
  await rpc(page, 'display', { event: first, soundRequested: false });
  await rpc(page, 'display', { event: sibling, soundRequested: false });
  await page.evaluate(async tag => {
    const registration = await navigator.serviceWorker.ready;
    await registration.showNotification('Old page', { tag, silent: true });
    const legacy = await registration.getNotifications({ tag });
    // simulate the exact legacy tag-only dismissal without touching new namespaces
    for (const notification of legacy) notification.close();
  }, first.tag);
  await expect.poll(async () => (await notices(page)).map(notice => notice.tag).sort()).toEqual([first.displayTag, sibling.displayTag].sort());
  await session.detach();
});

// keep backend fixtures isolated while allowing the actual page notification helper to run
async function mountConsole(page: Page, receipts?: (route: Route) => Promise<unknown>, initialAgents?: Array<Record<string, unknown>>, notifications?: {
  dismiss?: (route: Route) => Promise<void>;
  reconcile?: (route: Route) => Promise<void>;
}) {
  await installDashboardSocket(page);
  await page.addInitScript(() => {
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true });
    const sounds: string[] = [];
    const operations: unknown[] = [];
    Object.defineProperty(window, '__coordinationOperations', { value: operations });
    const dashboardReads: number[] = [];
    Object.defineProperty(window, '__coordinationDashboardReads', { value: dashboardReads });
    const nativeFetch = window.fetch;
    // retain the ordering of inventory replies and authoritative HTTP reads
    window.fetch = (...args: Parameters<typeof fetch>): Promise<Response> => {
      const input = args[0];
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // record only the isolated dashboard request boundary
      if (new URL(url, location.origin).pathname === '/api/dashboard') dashboardReads.push(performance.now());
      return Reflect.apply(nativeFetch, window, args);
    };
    const NativeChannel = MessageChannel;
    // retain real worker acknowledgements for ordering evidence
    class CapturedChannel extends NativeChannel {
      constructor() {
        super();
        this.port1.addEventListener('message', event => {
          // ignore unrelated scheduler traffic on other native channels
          if (event.data?.protocolVersion === 1) operations.push({ direction: 'ack', at: performance.now(), value: event.data });
        });
      }
    }
    Object.defineProperty(window, 'MessageChannel', { configurable: true, value: CapturedChannel });
    const send = ServiceWorker.prototype.postMessage;
    // trace actual application RPCs without replacing worker behavior
    ServiceWorker.prototype.postMessage = function(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
      operations.push({ direction: 'request', at: performance.now(), value: message });
      return Reflect.apply(send, this, [message, transfer]);
    };
    // detect obsolete custom playback while native sound stays with the worker
    class AudioFixture {
      volume = 1;
      // preserve the asset requested by the production helper
      constructor(readonly src: string) {}
      // retain the real helper's successful playback request
      async play() {
        sounds.push(this.src);
      }
    }
    Object.defineProperty(window, 'Audio', { configurable: true, value: AudioFixture });
    Object.defineProperty(window, '__coordinationSounds', { value: sounds });
  });
  const baseAgent = { id: 'agent-1', sessionId: 'socket:$1', panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title: 'Working', attention: 'working', worktreeId: 'shared-worktree', queuedPromptCount: 0, notificationState: { eventEpoch: epoch, eventSequence: 1 } };
  let dashboard: object = { generation: 1, serverStartedAt: 100, agents: initialAgents ?? [baseAgent], projects: [] };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // authenticate the isolated console without requesting a real subscription
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'fixture-csrf', active: true, deviceName: 'Coordination fixture' } });
    if (path === '/api/dashboard') return route.fulfill({ json: dashboard });
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    if (path === '/api/push/receipts') return receipts === undefined ? route.fulfill({ status: 204 }) : receipts(route);
    if (path === '/api/dashboard/ticket' || path.endsWith('/tickets')) return route.fulfill({ json: { ticket: 'fixture-ticket' } });
    if (/\/(?:queued-prompts|prompt-history|saved-prompts)$/u.test(path)) return route.fulfill({ json: { prompts: [] } });
    if (path.endsWith('/notifications/dismiss')) return notifications?.dismiss === undefined ? route.fulfill({ status: 204 }) : notifications.dismiss(route);
    if (path === '/api/notifications/reconcile') return notifications?.reconcile === undefined ? route.fulfill({ json: { entries: [] } }) : notifications.reconcile(route);
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  // allow cold production assets and worker startup to settle
  await expect.poll(() => dashboardSocketReady(page), { timeout: 15_000 }).toBe(true);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  // observe the working baseline before publishing a completion transition
  if (initialAgents === undefined) {
    await expect(page.getByRole('tab', { name: / — Working$/u })).toBeVisible({ timeout: 15_000 });
    // flush the baseline render's passive effects before synthetic transitions
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  }
  // publish one authoritative completed turn through both HTTP and socket paths
  return async (value: Event) => {
    dashboard = { generation: 2, serverStartedAt: 100, agents: [{ ...baseAgent, title: 'Ready', attention: 'finished', unread: true, completionId: value.eventId, notificationEvent: value, notificationCursor: value.cursor, notificationState: { eventEpoch: epoch, eventSequence: value.eventSequence } }], projects: [] };
    await emitDashboard(page, dashboard);
  };
}

// viewing a completion during grace must cancel the browser's delayed display attempt
test('focusing during completion grace cancels the delayed notification', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const finish = await mountConsole(page);
  const completed = ownedEvent(2);
  await finish(completed);
  await expect(page.getByRole('tab', { name: /Prompt done — Unread/u })).toBeVisible();
  await page.getByRole('textbox', { name: 'Prompt' }).click();
  await expect(page.getByRole('tab', { name: /Prompt done$/u })).toBeVisible();
  // replay the same completion after the canceled two-second grace period
  await page.waitForTimeout(2_100);
  await finish(completed);
  await rpc(page, 'inventory', {});
  const displays = await page.evaluate(eventId => {
    const records = (window as typeof window & { __coordinationOperations: Array<{ direction: string; value: { operation?: string; event?: { eventId?: string } } }> }).__coordinationOperations;
    return records.filter(record => record.direction === 'request' && record.value.operation === 'display' && record.value.event?.eventId === eventId);
  }, completed.eventId);
  expect(displays).toEqual([]);
  expect(await notices(page)).toEqual([]);
});

// ongoing prompt focus and window refocus leave a new alert outstanding
test('prompts must regain deliberate focus before exact question alerts close', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await register(page, session);
  const question = { ...ownedEvent(2), kind: 'question' as const, body: `First\u0000 line\n${'q'.repeat(2200)}` };
  const sibling = { ...ownedEvent(3, 'agent-2'), kind: 'question' as const };
  const requests: Cursor[] = [];
  const agents = [question, sibling].map(value => ({
    id: value.agentId, panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title: 'Ready', attention: 'finished', hasMessageQuestion: true,
    worktreeId: value.worktreeId, queuedPromptCount: 0, notificationEvent: value, notificationState: { eventEpoch: epoch, eventSequence: value.eventSequence }
  }));
  await mountConsole(page, undefined, agents, {
    // confirm the exact agent frontier before releasing receiver records
    dismiss: async route => {
      const { protocolVersion, cursor } = route.request().postDataJSON() as { protocolVersion: number; cursor: Cursor };
      expect(protocolVersion).toBe(2);
      requests.push(cursor);
      await route.fulfill({ json: { frontier: { installationId: cursor.installationId, scopeId: cursor.scopeId, acknowledgedThrough: cursor.ordinal } } });
    },
    // release only identities covered by the simulated committed receipt
    reconcile: async route => {
      const { entries } = route.request().postDataJSON() as { entries: Array<{ cursor?: Cursor }> };
      await route.fulfill({ json: { entries: entries.filter(entry => requests.some(cursor => entry.cursor?.scopeId === cursor.scopeId && entry.cursor.ordinal <= cursor.ordinal)) } });
    }
  });
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.click();
  await expect(prompt).toBeFocused();
  await emitDashboard(page, { generation: 2, serverStartedAt: 100, agents: agents.map((agent, index) => ({ ...agent, notificationCursor: (index === 0 ? question : sibling).cursor })), projects: [] });
  await push(session, registrationId, question);
  await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId)).toEqual([question.eventId]);
  await push(session, registrationId, sibling);
  await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId).sort()).toEqual([question.eventId, sibling.eventId].sort());
  const displayedQuestion = (await noticePresentations(page)).find(notice => notice.tag === question.displayTag);
  expect(displayedQuestion?.body).toBe(`First  line\n${'q'.repeat(2036)}`);
  // ordinary window refocus and a second click on an already focused prompt do not acknowledge
  await page.evaluate(() => {
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    window.dispatchEvent(new Event('blur'));
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true });
    window.dispatchEvent(new Event('focus'));
  });
  await prompt.click();
  expect(requests).toEqual([]);
  await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId).sort()).toEqual([question.eventId, sibling.eventId].sort());
  await prompt.blur();
  await prompt.click();
  await expect.poll(() => requests).toEqual([question.cursor]);
  await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId)).toEqual([sibling.eventId]);
  await expect.poll(() => page.evaluate(async () => (await caches.match('/__rac/agent-notification-receipts'))?.json())).toEqual([
    { frontier: { installationId: question.cursor.installationId, scopeId: question.cursor.scopeId, acknowledgedThrough: question.cursor.ordinal }, expiresAt: expect.any(Number) }
  ]);
  await push(session, registrationId, question);
  await rpc(page, 'inventory', {});
  // durable local acknowledgement prevents reviving the old alert
  await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId)).toEqual([sibling.eventId]);
  const later = { ...ownedEvent(4), kind: 'question' as const };
  await push(session, registrationId, later);
  await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId).sort()).toEqual([later.eventId, sibling.eventId].sort());
  await session.detach();
});

// test the signed-in receiving page even when it cannot take action on an agent
test('reconciles a closed browser when it next opens signed in on the takeover screen', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await register(page, session);
  const acknowledged = ownedEvent(2);
  const sibling = ownedEvent(3, 'agent-2');
  const late = ownedEvent(4, 'agent-3');
  const blockedRead = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let signedIn = false;
  const lookups: Cursor[][] = [];
  await context.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // only a signed-in visit may inspect its worker inventory on the server
    if (path === '/api/auth/session') return signedIn
      ? route.fulfill({ json: { csrfToken: 'fixture-csrf', active: false, deviceName: 'Receiver', controllingDeviceName: 'Controller' } })
      : route.fulfill({ status: 401, json: {} });
    if (path === '/api/auth/bootstrap') return route.fulfill({ json: { csrfToken: 'public-csrf' } });
    if (path === '/api/notifications/reconcile') {
      const { entries } = route.request().postDataJSON() as { entries: Array<{ cursor: Cursor }> };
      lookups.push(entries.map(entry => entry.cursor));
      expect(route.request().headers()['x-csrf-token']).toBe('fixture-csrf');
      // hold one acknowledged response across session loss
      if (entries.some(entry => entry.cursor.scopeId === late.cursor.scopeId)) {
        blockedRead.resolve();
        await releaseRead.promise;
        return route.fulfill({ json: { entries: entries.filter(entry => entry.cursor.scopeId === late.cursor.scopeId) } }).catch(() => {});
      }
      return route.fulfill({ json: { entries: entries.filter(entry => entry.cursor.proof === acknowledged.cursor.proof && entry.cursor.scopeId === acknowledged.cursor.scopeId) } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  // the harness keeps the Chromium registration accessible without an open RAC console
  await push(session, registrationId, acknowledged);
  await push(session, registrationId, sibling);
  await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId).sort()).toEqual([acknowledged.eventId, sibling.eventId].sort());
  expect(lookups).toEqual([]);

  await page.goto('/#login');
  await expect(page.getByLabel('Password')).toBeVisible();
  await expect.poll(async () => (await notices(page)).length).toBe(2);
  expect(lookups).toEqual([]);

  signedIn = true;
  await page.reload();
  await expect(page.getByRole('button', { name: 'Take control' })).toBeVisible();
  await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId)).toEqual([sibling.eventId]);
  expect(lookups).toContainEqual([acknowledged.cursor, sibling.cursor]);

  await push(session, registrationId, late);
  await blockedRead.promise;
  signedIn = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByLabel('Password')).toBeVisible();
  releaseRead.resolve();
  await rpc(page, 'inventory', {});
  await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId).sort()).toEqual([sibling.eventId, late.eventId].sort());
  await session.detach();
});

// keep a deliberate prompt target available throughout actual question modes
for (const mode of ['native fields', 'choice only', 'permission', 'blocked turn'] as const) {
  test(`acknowledges a ${mode} alert without answering or editing`, async ({ context, page }) => {
    await context.grantPermissions(['notifications'], { origin });
    const session = await context.newCDPSession(page);
    const registrationId = await register(page, session);
    const first = { ...ownedEvent(2), kind: 'question' as const };
    const sibling = { ...ownedEvent(3, 'agent-2'), kind: 'question' as const };
    const question = {
      id: 'actual-question',
      text: 'Choose how to continue',
      source: mode === 'permission' ? 'parsed' : 'structured',
      field: { kind: 'choice', choices: ['Allow', 'Deny'] },
      ...(mode === 'permission' ? { permission: true } : {}),
      ...(mode === 'native fields' ? { nativeFields: [{ id: 'reason', header: 'Reason', question: 'Explain your choice', options: [], isOther: true, isSecret: false }] } : {})
    };
    const requests: Cursor[] = [];
    const mutations: string[] = [];
    // capture attempts to submit or answer from the readonly focus target
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      // count only outgoing input mutations for this agent
      if (request.method() === 'POST' && /^\/api\/agents\/agent-1\/(?:question|prompt|steer|queued-prompts)$/u.test(path)) mutations.push(path);
    });
    await mountConsole(page, undefined, [first, sibling].map(value => ({
      id: value.agentId, panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title: 'Ready',
      attention: value === first && mode !== 'choice only' ? 'question' : 'finished', worktreeId: value.worktreeId, queuedPromptCount: 0,
      ...(value === first ? { question } : {}),
      notificationEvent: value, notificationCursor: value.cursor, notificationState: { eventEpoch: epoch, eventSequence: value.eventSequence }
    })), {
      // model the accepted focus receipt independently of the unanswered question
      dismiss: async route => {
        requests.push((route.request().postDataJSON() as { cursor: Cursor }).cursor);
        await route.fulfill({ status: 204 });
      },
      // mirror the server's exact per-agent receipt filtering
      reconcile: async route => {
        const { entries } = route.request().postDataJSON() as { entries: Array<{ cursor?: Cursor }> };
        await route.fulfill({ json: { entries: requests.length === 0 ? [] : entries.filter(entry => entry.cursor?.scopeId === first.cursor.scopeId) } });
      }
    });
    const questionRegion = page.getByRole('region', { name: 'Agent question' });
    const prompt = questionRegion.getByRole('textbox', { name: 'Prompt' });
    await expect(prompt).not.toBeEditable();
    await expect(prompt).toHaveAccessibleDescription(mode === 'choice only'
      ? 'Switch to normal prompt mode to edit this draft.' : 'Answer the question before sending a new prompt.');
    await push(session, registrationId, first);
    await push(session, registrationId, sibling);
    await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId).sort()).toEqual([first.eventId, sibling.eventId].sort());
    // touching a native answer input must not acknowledge its alert
    if (mode === 'native fields') {
      const answer = questionRegion.getByRole('textbox', { name: 'Reason answer' });
      await answer.fill('unsent native answer');
      await questionRegion.getByRole('button', { name: 'Submit answer' }).focus();
    } else {
      await questionRegion.getByRole('button', { name: 'Deny', exact: true }).focus();
    }
    expect(requests).toEqual([]);
    // cover both keyboard directions and touch with native browser input
    if (mode === 'native fields') await page.keyboard.press('Tab');
    else if (mode === 'choice only') {
      await prompt.focus();
      await page.keyboard.press('Tab');
      await expect(prompt).not.toBeFocused();
      expect(requests).toEqual([]);
      await page.keyboard.press('Shift+Tab');
    } else if (mode === 'permission') {
      await prompt.scrollIntoViewIfNeeded();
      const bounds = await prompt.boundingBox();
      expect(bounds).not.toBeNull();
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bounds!.x + 8, y: bounds!.y + 8 }] });
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else await prompt.click();
    await expect(prompt).toBeFocused();
    await expect.poll(() => requests).toEqual([first.cursor]);
    await expect.poll(async () => (await notices(page)).map(notice => notice.data.eventId)).toEqual([sibling.eventId]);
    await prompt.press('Enter');
    await prompt.press('ArrowUp');
    await prompt.press('a');
    await expect(prompt).toHaveValue('');
    await expect(questionRegion).toBeVisible();
    // preserve the separate native form draft
    if (mode === 'native fields') await expect(questionRegion.getByRole('textbox', { name: 'Reason answer' })).toHaveValue('unsent native answer');
    expect(mutations).toEqual([]);
    await session.detach();
  });
}

// davo-owned questions retain strict reconciliation identity but display only generic davo copy
test('suppresses ordinary question alerts for Davo-owned work while retaining the generic push', async ({ context, page }) => {
  test.setTimeout(45_000);
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  let registrationId: string | undefined;
  // capture the application worker used by the generic push
  session.on('ServiceWorker.workerRegistrationUpdated', update => {
    registrationId = update.registrations.find(entry => entry.scopeURL === `${origin}/` && !entry.isDeleted)?.registrationId ?? registrationId;
  });
  await session.send('ServiceWorker.enable');
  await mountConsole(page);
  await expect.poll(() => registrationId).toBeTruthy();
  // keep the active Agent from suppressing the ordinary path for an unrelated focus reason
  await page.evaluate(() => { Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }); });
  const privateQuestion = 'Deploy the private customer database now?';
  const questionEvent = { ...event(2), kind: 'question' as const, eventId: 'davo-choice-2', title: 'Question in Remote Agents', body: privateQuestion };
  const questionAgent = {
    id: 'agent-1', sessionId: 'socket:$1', panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title: 'Ready', attention: 'question', worktreeId: 'shared-worktree', queuedPromptCount: 0,
    question: { id: questionEvent.eventId, text: privateQuestion, field: { kind: 'text', multiline: false }, source: 'structured' }, unread: true,
    notificationEvent: questionEvent, notificationState: { eventEpoch: epoch, eventSequence: questionEvent.eventSequence }, notificationSuppressed: true
  };
  await emitDashboard(page, { generation: 2, serverStartedAt: 100, agents: [questionAgent], projects: [] });
  await expect(page.getByRole('tab', { name: / — Action required$/u })).toBeVisible();
  // fence page effects ahead of the later generic worker push
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await rpc(page, 'inventory', {});
  await pushDavo(session, registrationId!, questionEvent.eventId, 'Your input is needed');
  await expect.poll(() => noticePresentations(page)).toEqual([{ title: 'Davo update', body: 'Your input is needed', tag: `davo-${questionEvent.eventId}` }]);
  // retain only page-display attempts for this exact question
  const pageDisplays = await page.evaluate(eventId => {
    const records = (window as typeof window & { __coordinationOperations: Array<{ direction: string; value: { operation?: string; event?: { eventId?: string } } }> }).__coordinationOperations;
    return records.filter(record => record.direction === 'request' && record.value.operation === 'display' && record.value.event?.eventId === eventId);
  }, questionEvent.eventId);
  expect(pageDisplays).toEqual([]);
  expect((await noticePresentations(page)).some(notice => notice.body.includes(privateQuestion))).toBe(false);
  expect(await page.evaluate(() => (window as typeof window & { __coordinationSounds: string[] }).__coordinationSounds)).toEqual([]);
  await session.detach();
});

// davo-owned completions retain the generic server push without a second alert
test('suppresses ordinary completion alerts for Davo-owned work while retaining the generic push', async ({ context, page }) => {
  test.setTimeout(45_000);
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  let registrationId: string | undefined;
  // capture the application worker used by the generic push
  session.on('ServiceWorker.workerRegistrationUpdated', update => {
    registrationId = update.registrations.find(entry => entry.scopeURL === `${origin}/` && !entry.isDeleted)?.registrationId ?? registrationId;
  });
  await session.send('ServiceWorker.enable');
  await mountConsole(page);
  await expect.poll(() => registrationId).toBeTruthy();
  await page.evaluate(() => { Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }); });
  const completed = { ...event(2), eventId: 'davo-done-2' };
  const completedAgent = {
    id: 'agent-1', sessionId: 'socket:$1', panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title: 'Ready', attention: 'finished', worktreeId: 'shared-worktree', queuedPromptCount: 0, unread: true,
    completionId: completed.eventId, notificationEvent: completed, notificationState: { eventEpoch: epoch, eventSequence: completed.eventSequence }, notificationSuppressed: true
  };
  let dashboard = { generation: 2, serverStartedAt: 100, agents: [completedAgent], projects: [] };
  // serve the same suppressed state to ordinary inventory refreshes
  await page.route('**/api/dashboard', route => route.fulfill({ json: dashboard }));
  await emitDashboard(page, dashboard);
  await expect(page.getByRole('tab', { name: / — Prompt done — Unread$/u })).toBeVisible();
  await rpc(page, 'inventory', {});
  await pushDavo(session, registrationId!, completed.eventId, 'Your request is complete');
  await expect.poll(() => noticePresentations(page)).toEqual([{ title: 'Davo update', body: 'Your request is complete', tag: `davo-${completed.eventId}` }]);
  // repeat the exact current snapshot without multiplying either notification path
  dashboard = { ...dashboard, generation: 3 };
  await emitDashboard(page, dashboard);
  await rpc(page, 'inventory', {});
  await expect.poll(() => noticePresentations(page)).toEqual([{ title: 'Davo update', body: 'Your request is complete', tag: `davo-${completed.eventId}` }]);
  // retain only page-display attempts for this exact completion
  const pageDisplays = await page.evaluate(eventId => {
    const records = (window as typeof window & { __coordinationOperations: Array<{ direction: string; value: { operation?: string; event?: { eventId?: string } } }> }).__coordinationOperations;
    return records.filter(record => record.direction === 'request' && record.value.operation === 'display' && record.value.event?.eventId === eventId);
  }, completed.eventId);
  expect(pageDisplays).toEqual([]);
  expect(await page.evaluate(() => (window as typeof window & { __coordinationSounds: string[] }).__coordinationSounds)).toEqual([]);
  await session.detach();
});

// the application must discover notifications displayed before any application module existed
for (const mode of ['read', 'resolved-question', 'unread', 'pending', 'cross-epoch', 'future', 'removed', 'unknown-entity'] as const) {
  test(`cold application reconciles worker-only ${mode} notification`, async ({ context, page }) => {
    test.setTimeout(45_000);
    await context.grantPermissions(['notifications'], { origin });
    const session = await context.newCDPSession(page);
    const registrationId = await register(page, session);
    const stored = { ...event(2), ...(mode === 'resolved-question' ? { kind: 'question' as const } : {}), ...(mode === 'unknown-entity' ? { entityId: 'future:unknown' } : {}) };
    await page.goto('about:blank');
    expect(context.pages().filter(candidate => candidate.url().startsWith(origin))).toHaveLength(0);
    await push(session, registrationId, stored);
    // a non-application probe verifies tray display without loading page notification memory
    await page.goto(harness.path);
    await expect.poll(async () => (await notices(page)).some(notice => notice.data.eventId === stored.eventId)).toBe(true);
    const base = { id: 'agent-1', sessionId: 'socket:$1', panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title: 'Ready', attention: 'finished', worktreeId: 'shared-worktree', queuedPromptCount: 0, unread: false, notificationState: { eventEpoch: epoch, eventSequence: 3 } };
    const current = mode === 'unread' || mode === 'pending'
      ? { ...base, unread: mode === 'unread', completionId: stored.eventId, notificationEvent: stored, notificationState: { eventEpoch: epoch, eventSequence: 2 } }
      : mode === 'cross-epoch' ? { ...base, notificationState: { eventEpoch: '00000000-0000-4000-8000-000000000002', eventSequence: 1 } }
        : mode === 'future' ? { ...base, attention: 'working', notificationState: { eventEpoch: epoch, eventSequence: 1 } } : base;
    await mountConsole(page, route => route.fulfill({ status: 503 }), mode === 'removed' || mode === 'unknown-entity' ? [] : [current]);
    // retained diagnostics prove the post-inventory reconciliation finished before assertions
    await expect.poll(async () => (await journalRecords(page)).some(record => record.stage === 'reconciled'), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => (await notices(page)).some(notice => notice.data.eventId === stored.eventId), { timeout: 15_000 }).toBe(true);
    // a cold cursorless display could be a downgrade until its exact legacy source is seen
    if (mode === 'read' || mode === 'resolved-question' || mode === 'removed') {
      const exactSource = { ...base, attention: stored.kind, unread: true, completionId: stored.eventId, notificationEvent: stored,
        notificationState: { eventEpoch: stored.eventEpoch, eventSequence: stored.eventSequence }
      };
      await emitDashboard(page, { generation: 2, serverStartedAt: 100, agents: [exactSource], projects: [] });
      await emitDashboard(page, { generation: 3, serverStartedAt: 100, agents: mode === 'removed' ? [] : [current], projects: [] });
      await expect.poll(async () => (await notices(page)).some(notice => notice.data.eventId === stored.eventId)).toBe(false);
    }
    const ordering = await page.evaluate(() => {
      const fixture = window as typeof window & { __coordinationOperations: Array<{ direction: string; at: number; value: { outcome?: string } }>; __coordinationDashboardReads: number[] };
      return { inventoryAt: fixture.__coordinationOperations.find(record => record.direction === 'ack' && record.value.outcome === 'listed')?.at, dashboardAt: fixture.__coordinationDashboardReads[0] };
    });
    expect(ordering.inventoryAt).toBeDefined();
    expect(ordering.dashboardAt).toBeGreaterThanOrEqual(ordering.inventoryAt!);
    await session.detach();
  });
}

// a stale http snapshot must not strand its pre-request worker inventory
test('recaptures worker inventory after a newer dashboard frame rejects stale http', async ({ context, page }) => {
  test.setTimeout(45_000);
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await register(page, session);
  const stored = event(2);
  await push(session, registrationId, stored);
  await expect.poll(async () => (await notices(page)).some(notice => notice.data.eventId === stored.eventId)).toBe(true);
  await installDashboardSocket(page);
  await page.addInitScript(() => {
    const operations: unknown[] = [];
    Object.defineProperty(window, '__inventoryRaceOperations', { configurable: true, value: operations });
    const send = ServiceWorker.prototype.postMessage;
    // trace exact worker requests without replacing worker behavior
    ServiceWorker.prototype.postMessage = function(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
      operations.push(message);
      return Reflect.apply(send, this, [message, transfer]);
    };
  });
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  let markFirstStarted!: () => void;
  let markSecondStarted!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
  const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve; });
  const secondStarted = new Promise<void>(resolve => { markSecondStarted = resolve; });
  let dashboardReads = 0;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // authenticate the controlled console
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'fixture-csrf', active: true, deviceName: 'Inventory race fixture' } });
    // hold each authoritative snapshot at its race boundary
    if (path === '/api/dashboard') {
      dashboardReads += 1;
      // release generation one only after the websocket accepts generation two
      if (dashboardReads === 1) {
        markFirstStarted();
        await firstGate;
        return route.fulfill({ json: { generation: 1, serverStartedAt: 100, agents: [], projects: [] } });
      }
      markSecondStarted();
      await secondGate;
      return route.fulfill({ json: { generation: 3, serverStartedAt: 100, agents: [], projects: [] } });
    }
    if (path === '/api/dashboard/ticket' || path.endsWith('/tickets')) return route.fulfill({ json: { ticket: 'fixture-ticket' } });
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    if (path === '/api/push/receipts') return route.fulfill({ status: 503 });
    if (path === '/api/agents/updates') return route.fulfill({ json: { agents: [] } });
    if (path === '/api/server/update-available') return route.fulfill({ json: { available: false, commitCount: 0 } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await firstStarted;
  // allow cold production assets and worker startup to settle
  await expect.poll(() => dashboardSocketReady(page), { timeout: 15_000 }).toBe(true);
  const exact = { id: stored.agentId, sessionId: 'socket:$1', panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title: 'Ready',
    attention: 'finished', worktreeId: stored.worktreeId, unread: true, completionId: stored.eventId, notificationEvent: stored,
    notificationState: { eventEpoch: stored.eventEpoch, eventSequence: stored.eventSequence }, queuedPromptCount: 0
  };
  await emitDashboard(page, { generation: 2, serverStartedAt: 100, agents: [exact], projects: [] });
  releaseFirst();
  await secondStarted;
  // the rejected generation cannot classify its captured worker identity
  expect((await notices(page)).some(notice => notice.data.eventId === stored.eventId)).toBe(true);
  const beforeAccepted = await page.evaluate(eventId => {
    const operations = (window as typeof window & { __inventoryRaceOperations: Array<{ operation?: string; entries?: Array<{ eventId?: string }> }> }).__inventoryRaceOperations;
    return {
      inventory: operations.filter(operation => operation.operation === 'inventory').length,
      exactReconciles: operations.filter(operation => operation.operation === 'reconcile' && operation.entries?.some(entry => entry.eventId === eventId)).length
    };
  }, stored.eventId);
  // the signed-in receiver can independently inspect the same registration
  expect(beforeAccepted.inventory).toBeGreaterThanOrEqual(2);
  expect(beforeAccepted.exactReconciles).toBe(0);
  releaseSecond();
  await expect.poll(async () => (await notices(page)).some(notice => notice.data.eventId === stored.eventId), { timeout: 15_000 }).toBe(false);
  const afterAccepted = await page.evaluate(eventId => {
    const operations = (window as typeof window & { __inventoryRaceOperations: Array<{ operation?: string; entries?: Array<{ eventId?: string }> }> }).__inventoryRaceOperations;
    return operations.filter(operation => operation.operation === 'reconcile' && operation.entries?.some(entry => entry.eventId === eventId)).length;
  }, stored.eventId);
  expect(afterAccepted).toBe(1);
  expect(dashboardReads).toBe(2);
  await session.detach();
});

// ensure dashboard metadata cannot create or sound a second notification
for (const order of ['dashboard-first', 'push-first'] as const) {
  test(`server push alone displays the completion with ${order} ordering`, async ({ context, page }) => {
    test.setTimeout(45_000);
    await context.grantPermissions(['notifications'], { origin });
    const session = await context.newCDPSession(page);
    const registrationId = await register(page, session);
    const finish = await mountConsole(page);
    const completed = event(2);
    // test both asynchronous orderings without granting display authority to the page
    if (order === 'dashboard-first') {
      await finish(completed);
      await expect(page.getByRole('tab', { name: /Prompt done — Unread/u })).toBeVisible();
      await rpc(page, 'inventory', {});
      expect(await notices(page)).toEqual([]);
      await push(session, registrationId, completed);
    } else {
      await push(session, registrationId, completed);
      await expect.poll(() => notices(page)).toContainEqual(expect.objectContaining({ tag: completed.displayTag }));
      await finish(completed);
    }
    await expect.poll(() => notices(page)).toEqual([{ tag: completed.displayTag, data: expect.objectContaining({ eventId: completed.eventId }) }]);
    const activity = await page.evaluate(() => {
      const fixture = window as typeof window & { __coordinationOperations: Array<{ direction: string; value: { operation?: string } }>; __coordinationSounds: string[] };
      return { sounds: fixture.__coordinationSounds, displays: fixture.__coordinationOperations.filter(record => record.direction === 'request' && ['display', 'sound-fallback'].includes(record.value.operation ?? '')) };
    });
    expect(activity).toEqual({ sounds: [], displays: [] });
    await session.detach();
  });
}

type JournalRecord = { id: string; stage: string; at: number };

// seed the real browser store before the authenticated page mounts
async function seedJournal(page: Page, records: JournalRecord[]) {
  await page.route('**/notification-journal-harness', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Journal fixture</title>' }));
  await page.goto('/notification-journal-harness');
  await page.evaluate(async records => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('rac-notification-diagnostics', 1);
      // create the shared page and worker store only when absent
      request.onupgradeneeded = () => request.result.createObjectStore('events', { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('events', 'readwrite');
      // insert deterministic content-free diagnostic fixtures
      for (const record of records) transaction.objectStore('events').put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
  }, records);
}

// read exact persisted ids rather than inferring upload success from request counts
async function journalRecords(page: Page): Promise<JournalRecord[]> {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('rac-notification-diagnostics', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const result = await new Promise<JournalRecord[]>((resolve, reject) => {
      const request = database.transaction('events', 'readonly').objectStore('events').getAll();
      request.onsuccess = () => resolve(request.result as JournalRecord[]);
      request.onerror = () => reject(request.error);
    });
    database.close();
    return result;
  });
}

// bounded storage and rejected uploads must not gate a real notification display
test('browser journal prunes age and cap while rejected receipts leave alerts independent', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const now = Date.now();
  const records = Array.from({ length: 215 }, (_, index) => ({ id: `seed-${index}`, stage: 'reconciled', at: now - (index < 10 ? 8 * 86_400_000 : index) }));
  const session = await context.newCDPSession(page);
  const registrationId = await register(page, session);
  await seedJournal(page, records);
  const uploads: JournalRecord[][] = [];
  const finish = await mountConsole(page, async route => {
    uploads.push((route.request().postDataJSON() as { records: JournalRecord[] }).records);
    await route.fulfill({ status: 503 });
  });
  await expect.poll(() => uploads.length).toBeGreaterThan(0);
  await expect.poll(async () => (await journalRecords(page)).length).toBeLessThanOrEqual(200);
  const retained = await journalRecords(page);
  expect(retained.some(record => record.id === 'seed-10')).toBe(true);
  expect(retained.some(record => record.at < now - 7 * 86_400_000)).toBe(false);
  expect(uploads.every(batch => batch.length <= 100 && batch.every(record => record.at >= now - 7 * 86_400_000))).toBe(true);
  const completed = event(2);
  await finish(completed);
  await push(session, registrationId, completed);
  await expect.poll(async () => (await notices(page)).some(notice => notice.data.eventId === completed.eventId), { timeout: 15_000 }).toBe(true);
  expect((await journalRecords(page)).some(record => record.id === 'seed-10')).toBe(true);
  await session.detach();
});

// acknowledgements delete only their submitted ids and preserve a concurrent new record
test('successful receipt flush preserves records added after its exact batch was read', async ({ page }) => {
  const seed = { id: 'accepted-seed', stage: 'reconciled', at: Date.now() };
  await seedJournal(page, [seed]);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const uploads: JournalRecord[][] = [];
  await mountConsole(page, async route => {
    uploads.push((route.request().postDataJSON() as { records: JournalRecord[] }).records);
    await pending;
    await route.fulfill({ status: 204 });
  });
  await expect.poll(() => uploads.length).toBeGreaterThan(0);
  expect(uploads[0]!.some(record => record.id === seed.id)).toBe(true);
  const concurrent = { id: 'concurrent-new', stage: 'reconciled', at: Date.now() };
  // use the same origin store without remounting or triggering another flush
  await page.evaluate(async record => {
    const database = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('rac-notification-diagnostics', 1);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise<void>(resolve => {
      const transaction = database.transaction('events', 'readwrite');
      transaction.objectStore('events').put(record);
      transaction.oncomplete = () => resolve();
    });
    database.close();
  }, concurrent);
  release();
  await expect.poll(async () => (await journalRecords(page)).some(record => record.id === seed.id)).toBe(false);
  expect((await journalRecords(page)).some(record => record.id === concurrent.id)).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await expect.poll(() => uploads.some(batch => batch.some(record => record.id === concurrent.id))).toBe(true);
  await expect.poll(async () => (await journalRecords(page)).some(record => record.id === concurrent.id)).toBe(false);
});

// an incomplete reconnect cannot resolve an exact unanswered question across server epochs
test('retains the Conductor question notification through resync across a console restart', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await register(page, session);
  const question = { ...event(2), eventId: 'conductor-unanswered-question', kind: 'question' as const };
  const structured: { role: string; lifecycle: string; revision: number; resyncing?: true } = { role: 'conductor', lifecycle: 'live', revision: 1 };
  const base = { id: question.agentId, kind: 'pi', panel: 'transcript', transport: 'structured', home: '/fixtures/worktree', title: '', worktreeId: question.worktreeId, queuedPromptCount: 0, structured };
  const prompt = { id: question.eventId, text: 'Continue with the smaller change?', source: 'structured', field: { kind: 'text', multiline: false }, choices: [] };
  const original = { ...base, attention: 'question', question: prompt, notificationEvent: question, notificationState: { eventEpoch: epoch, eventSequence: question.eventSequence } };
  await mountConsole(page, undefined, [original]);
  // leave the question unread so only reconciliation can close its push
  await page.evaluate(() => { Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }); });
  const questionTab = page.getByRole('tab', { name: / — Action required$/u });
  await expect(questionTab).toBeVisible();
  await push(session, registrationId, question);
  const retained = [{ tag: question.displayTag, data: expect.objectContaining({ eventId: question.eventId }) }];
  await expect.poll(() => notices(page)).toEqual(retained);

  const scope = { serverStartedAt: 101, projects: [] };
  await emitDashboard(page, { ...scope, generation: 1, agents: [{ ...base, attention: 'working', structured: { ...structured, resyncing: true } }] });
  await expect(page.getByRole('tab', { name: / — Working$/u })).toBeVisible();
  await rpc(page, 'inventory', {});
  await emitDashboard(page, { ...scope, generation: 2, agents: [{ ...base, attention: 'question', question: prompt }] });
  await expect(questionTab).toBeVisible();
  await rpc(page, 'inventory', {});
  // check the history as well as the tray, so a close and redisplay cannot pass
  const closeAttempts = await page.evaluate(eventId => {
    const records = (window as typeof window & { __coordinationOperations: Array<{ direction: string; value: { operation?: string; event?: { eventId?: string }; entries?: Array<{ eventId?: string }> } }> }).__coordinationOperations;
    return records.filter(({ direction, value }) => direction === 'request' && (value.operation === 'close' && value.event?.eventId === eventId || value.operation === 'reconcile' && value.entries?.some(entry => entry.eventId === eventId)));
  }, question.eventId);
  expect(closeAttempts).toEqual([]);
  await expect.poll(() => notices(page)).toEqual(retained);
  // confirm an authoritative resolution still closes the preserved identity
  await emitDashboard(page, { ...scope, generation: 3, agents: [{ ...base, attention: 'finished' }] });
  await expect.poll(() => notices(page)).toEqual([]);
  await session.detach();
});

// a queued prompt can invalidate an already pending completion even while attention is synthetic
test('cancels a pending Conductor completion when a prompt queues during resync', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const completed = event(2);
  const structured: { role: string; lifecycle: string; revision: number; resyncing?: true } = { role: 'conductor', lifecycle: 'live', revision: 1 };
  const base = { id: completed.agentId, kind: 'pi', panel: 'transcript', transport: 'structured', home: '/fixtures/worktree', title: '', worktreeId: completed.worktreeId, queuedPromptCount: 0, structured, unread: false };
  const working = { ...base, attention: 'working', notificationState: { eventEpoch: epoch, eventSequence: 1 } };
  await mountConsole(page, undefined, [working]);
  const workingTab = page.getByRole('tab', { name: / — Working$/u });
  const doneTab = page.getByRole('tab', { name: / — Prompt done$/u });
  await expect(workingTab).toBeVisible();
  // wait for the working snapshot's notification effect before the real completion
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const idle = { ...base, attention: 'finished', completionId: completed.eventId, notificationEvent: completed, notificationState: { eventEpoch: epoch, eventSequence: completed.eventSequence } };
  const scope = { serverStartedAt: 100, projects: [] };
  let dashboard = { ...scope, generation: 2, agents: [idle] };
  // keep the grace timer's refresh on the exact fixture snapshot
  await page.route('**/api/dashboard', route => route.fulfill({ json: dashboard }));
  await emitDashboard(page, dashboard);
  await expect(doneTab).toBeVisible();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  dashboard = { ...scope, generation: 3, agents: [{ ...idle, attention: 'working', queuedPromptCount: 1, structured: { ...structured, resyncing: true } }] };
  await emitDashboard(page, dashboard);
  await expect(workingTab).toBeVisible();
  await page.waitForTimeout(2_200);
  // replay the same completion after the queue drains, with no new work evidence
  dashboard = { ...scope, generation: 4, agents: [idle] };
  await emitDashboard(page, dashboard);
  await expect(doneTab).toBeVisible();
  await page.waitForTimeout(300);
  await rpc(page, 'inventory', {});
  expect(await notices(page)).toEqual([]);
  expect(await page.evaluate(() => (window as typeof window & { __coordinationSounds: string[] }).__coordinationSounds)).toEqual([]);
});

// independently prove closure from a newer read revision, with and without an already observed event
for (const mode of ['warm', 'cold'] as const) {
  // an authoritative completion read is not synthetic working evidence
  test(`clears a ${mode} Conductor completion when a newer read arrives during resync`, async ({ context, page }) => {
    await context.grantPermissions(['notifications'], { origin });
    const pageErrors: string[] = [];
    // capture unhandled browser failures while exercising the real worker
    page.on('pageerror', error => { pageErrors.push(error.message); });
    const session = await context.newCDPSession(page);
    const registrationId = await register(page, session);
    const completed = mode === 'cold' ? ownedEvent(2) : event(2);
    const structured = { role: 'conductor', lifecycle: 'live', revision: 1 };
    const base = { id: completed.agentId, kind: 'pi', panel: 'transcript', transport: 'structured', home: '/fixtures/worktree', title: '', worktreeId: completed.worktreeId, queuedPromptCount: 0, structured };
    const unread = { ...base, attention: 'finished', unread: true, completionId: completed.eventId, notificationEvent: completed, notificationState: { eventEpoch: epoch, eventSequence: completed.eventSequence } };
    const readDuringResync = { ...base, attention: 'working', unread: false, queuedPromptCount: 1, structured: { ...structured, resyncing: true }, notificationState: { eventEpoch: epoch, eventSequence: completed.eventSequence + 1 } };
    // warm coverage seeds the page's prior exact event before the device receives the push
    if (mode === 'warm') {
      await mountConsole(page, undefined, [unread]);
      await expect(page.getByRole('tab', { name: / — Prompt done — Unread$/u })).toBeVisible();
    }
    await push(session, registrationId, completed);
    await expect.poll(() => notices(page)).toEqual([{ tag: completed.displayTag, data: expect.objectContaining({ eventId: completed.eventId }) }]);
    // the cold console uses a committed receipt without an exact dashboard witness
    if (mode === 'cold') {
      await mountConsole(page, undefined, [readDuringResync], { reconcile: async route => {
        const { entries } = route.request().postDataJSON() as { entries: Array<{ cursor?: Cursor }> };
        await route.fulfill({ json: { entries: entries.filter(entry => entry.cursor?.scopeId === completed.cursor?.scopeId && entry.cursor?.proof === completed.cursor?.proof) } });
      } });
    } else {
      // this same-process update drops the current completion metadata but preserves freshness
      await emitDashboard(page, { generation: 2, serverStartedAt: 100, agents: [readDuringResync], projects: [] });
    }
    await expect(page.getByRole('tab', { name: / — Working$/u })).toBeVisible();
    await expect.poll(() => notices(page)).toEqual([]);
    const operations = await page.evaluate(({ eventId, operation }) => {
      const records = (window as typeof window & { __coordinationOperations: Array<{ direction: string; value: { operation?: string; event?: { eventId?: string }; entries?: Array<{ eventId?: string }> } }> }).__coordinationOperations;
      const requests = records.filter(record => record.direction === 'request').map(record => record.value);
      return { reconciled: requests.some(request => request.operation === operation && request.entries?.some(entry => entry.eventId === eventId)), redisplayed: requests.some(request => request.operation === 'display' && request.event?.eventId === eventId) };
    }, { eventId: completed.eventId, operation: mode === 'cold' ? 'acknowledge' : 'reconcile' });
    expect(operations).toEqual({ reconciled: true, redisplayed: false });
    expect(await page.evaluate(() => (window as typeof window & { __coordinationSounds: string[] }).__coordinationSounds)).toEqual([]);
    expect(pageErrors).toEqual([]);
    await session.detach();
  });
}

// deliver a dashboard frame inside the same native focus task before React can paint
async function raceRenderedPointerFocus(page: Page, dashboard: object) {
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.evaluate((element, next) => {
    element.addEventListener('mousedown', event => {
      // pointer intent already belongs to this rendered textarea
      event.preventDefault();
      (window as typeof window & { __emitDashboard: (payload: unknown) => void }).__emitDashboard(next);
      (element as HTMLTextAreaElement).focus();
    }, { once: true });
  }, dashboard);
  const box = await prompt.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + 10, box!.y + 10);
}

// focus can only acknowledge the literal frontier presented by its composer
test('focus commits the rendered frontier across a newer frame and owner replacement', async ({ page }) => {
  const first = ownedEvent(2);
  const next = ownedEvent(3);
  const replacement = ownedEvent(4);
  replacement.cursor.scopeId = 'replacement';
  const agent = (value: typeof first, title: string) => ({ id: value.agentId, panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title,
    attention: 'finished', completionId: value.eventId, unread: true, notificationEvent: value, notificationCursor: value.cursor,
    notificationState: { eventEpoch: epoch, eventSequence: value.eventSequence }, queuedPromptCount: 0
  });
  const frames = [first, next, replacement].map((value, index) => ({ generation: index + 1, serverStartedAt: 100, agents: [agent(value, `Rendered ${index + 1}`)], projects: [] }));
  const requests: Array<{ cursor: Cursor; completionId: string; includeFrontier: boolean }> = [];
  await mountConsole(page, undefined, frames[0]!.agents, {
    // record both focus values before returning a committed receipt
    dismiss: async route => {
      const payload = route.request().postDataJSON() as typeof requests[number];
      requests.push(payload);
      await route.fulfill({ json: { frontier: { installationId: payload.cursor.installationId, scopeId: payload.cursor.scopeId, acknowledgedThrough: payload.cursor.ordinal } } });
    }
  });
  await page.bringToFront();
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await expect(prompt).toBeVisible();
  await raceRenderedPointerFocus(page, frames[1]!);
  await expect.poll(() => requests.map(({ cursor, completionId, includeFrontier }) => ({ cursor, completionId, includeFrontier }))).toEqual([
    { cursor: first.cursor, completionId: first.eventId, includeFrontier: true }
  ]);
  await expect(page.getByRole('tab', { name: /Prompt done — Unread/u })).toBeVisible();
  await prompt.blur();
  await prompt.click();
  await expect.poll(() => requests.map(request => request.cursor)).toEqual([first.cursor, next.cursor]);
  await expect(page.getByRole('tab', { name: /Prompt done$/u })).toBeVisible();
  await prompt.blur();
  await raceRenderedPointerFocus(page, frames[2]!);
  await expect(page.getByRole('tab', { name: /Prompt done — Unread/u })).toBeVisible();
  expect(requests.map(request => request.cursor)).toEqual([first.cursor, next.cursor]);
  await prompt.blur();
  await prompt.click();
  await expect.poll(() => requests.map(request => request.cursor)).toEqual([first.cursor, next.cursor, replacement.cursor]);
  expect(requests.every(request => request.includeFrontier)).toBe(true);
  await expect(prompt).toHaveValue('');
});

// hold one tray lookup in the real worker operation queue
async function holdWorkerEnumeration(page: Page) {
  const worker = page.context().serviceWorkers().find(candidate => candidate.url() === `${origin}/sw.js`);
  expect(worker).toBeDefined();
  await worker!.evaluate(() => {
    type WorkerProbe = { entered: boolean; release: () => void };
    const scope = globalThis as unknown as { registration: ServiceWorkerRegistration; __enumProbe?: WorkerProbe };
    const original = scope.registration.getNotifications;
    const gate = Promise.withResolvers<void>();
    const probe = { entered: false, release: gate.resolve };
    scope.__enumProbe = probe;
    scope.registration.getNotifications = async function() {
      // leave subsequent reads on the native path
      scope.registration.getNotifications = original;
      probe.entered = true;
      await gate.promise;
      return await original.call(this);
    };
  });
  return {
    entered: () => worker!.evaluate(() => (globalThis as unknown as { __enumProbe: { entered: boolean } }).__enumProbe.entered),
    release: () => worker!.evaluate(() => (globalThis as unknown as { __enumProbe: { release: () => void } }).__enumProbe.release())
  };
}

// revoke a posted receiving-page acknowledgement before its actual mutation
test('cancels a worker receipt held in enumeration after spectator logout', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await register(page, session);
  const stored = ownedEvent(2);
  await push(session, registrationId, stored);
  await expect.poll(() => notices(page)).toHaveLength(1);
  let signedIn = true;
  const inspected = Promise.withResolvers<void>();
  const releaseReceipt = Promise.withResolvers<void>();
  let first = true;
  await page.addInitScript(() => {
    const sent: Array<{ operation?: string }> = [];
    const original = ServiceWorker.prototype.postMessage;
    Object.defineProperty(window, '__sessionWorkerRequests', { value: sent });
    // observe only requests without intercepting worker application
    ServiceWorker.prototype.postMessage = function(message: { operation?: string }, transfer?: Transferable[] | StructuredSerializeOptions) {
      sent.push(message);
      return Reflect.apply(original, this, [message, transfer]);
    };
  });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // the receiver never takes control
    if (path === '/api/auth/session') return signedIn
      ? route.fulfill({ json: { active: false, csrfToken: 'receiver-session', deviceName: 'Receiver' } })
      : route.fulfill({ status: 401, json: {} });
    if (path === '/api/auth/bootstrap') return route.fulfill({ json: { csrfToken: 'public' } });
    if (path === '/api/notifications/reconcile') {
      const { entries } = route.request().postDataJSON();
      // block the first receipt so the next lookup belongs to acknowledgement
      if (first) {
        first = false;
        inspected.resolve();
        await releaseReceipt.promise;
      }
      return route.fulfill({ json: { entries, frontiers: [{ installationId: 'fixture', scopeId: 'agent-1', acknowledgedThrough: 5 }] } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Take control' })).toBeVisible();
  await inspected.promise;
  const barrier = await holdWorkerEnumeration(page);
  releaseReceipt.resolve();
  await expect.poll(() => barrier.entered()).toBe(true);
  expect(await page.evaluate(() => (window as typeof window & { __sessionWorkerRequests: Array<{ operation?: string }> }).__sessionWorkerRequests.some(request => request.operation === 'acknowledge'))).toBe(true);
  signedIn = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('button', { name: 'Log in', exact: true }).first()).toBeVisible();
  await barrier.release();
  await rpc(page, 'inventory', {});
  expect((await notices(page)).map(notice => notice.data.eventId)).toEqual([stored.eventId]);
  const cachePath = '/__rac/agent-notification-receipts';
  expect(await page.evaluate(path => caches.match(path).then(result => result !== undefined), cachePath)).toBe(false);
  signedIn = true;
  await page.reload();
  await expect(page.getByRole('button', { name: 'Take control' })).toBeVisible();
  await expect.poll(() => notices(page)).toEqual([]);
  expect(await page.evaluate(path => caches.match(path).then(result => result?.json()), cachePath)).toEqual([
    { frontier: { installationId: 'fixture', scopeId: 'agent-1', acknowledgedThrough: 5 }, expiresAt: expect.any(Number) }
  ]);
  await session.detach();
});

// prove closed-page delivery ordering with persistent Chromium worker storage
for (const filled of [false, true]) {
  test(`retains the committed browser frontier after restart with ${filled ? 'an older notice' : 'an empty tray'}`, async ({ context, page }, testInfo) => {
    await context.grantPermissions(['notifications'], { origin });
    const session = await context.newCDPSession(page);
    const registrationId = await register(page, session);
    const nativeEvents: Array<{ eventName: string; eventMetadata: unknown }> = [];
    // record Chromium's notification events as well as the retained tray
    session.on('BackgroundService.backgroundServiceEventReceived', ({ backgroundServiceEvent: record }) => {
      // exclude unrelated registrations
      if (record.service === 'notifications' && record.serviceWorkerRegistrationId === registrationId) nativeEvents.push({ eventName: record.eventName, eventMetadata: record.eventMetadata });
    });
    await session.send('BackgroundService.startObserving', { service: 'notifications' });
    await session.send('BackgroundService.setRecording', { service: 'notifications', shouldRecord: true });
    const older = ownedEvent(2);
    const focused = ownedEvent(5);
    const late = ownedEvent(3);
    const newer = ownedEvent(6);
    const sibling = ownedEvent(3, 'agent-2');
    const frontier = { installationId: 'fixture', scopeId: 'agent-1', acknowledgedThrough: 5 };
    let committed = false;
    // one run acknowledges over a native display below the committed ordinal
    if (filled) {
      await push(session, registrationId, older);
      await expect.poll(() => notices(page)).toHaveLength(1);
    }
    const receive = async (route: Route) => {
      const { entries } = route.request().postDataJSON() as { entries: Array<{ cursor?: Cursor }> };
      await route.fulfill({ json: {
        entries: committed ? entries.filter(entry => entry.cursor?.scopeId === frontier.scopeId && entry.cursor.ordinal <= frontier.acknowledgedThrough) : [],
        frontiers: committed && entries.some(entry => entry.cursor?.scopeId === frontier.scopeId) ? [frontier] : []
      } });
    };
    await mountConsole(page, undefined, [{ id: focused.agentId, panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title: 'Ready',
      attention: 'finished', unread: true, completionId: focused.eventId, notificationEvent: focused, notificationCursor: focused.cursor,
      notificationState: { eventEpoch: epoch, eventSequence: focused.eventSequence }, queuedPromptCount: 0
    }], {
      // the focusing page learns the committed ordinal independently of inventory
      dismiss: async route => {
        expect(route.request().postDataJSON()).toMatchObject({ cursor: focused.cursor, includeFrontier: true });
        committed = true;
        await route.fulfill({ json: { frontier } });
      },
      reconcile: receive
    });
    await page.getByRole('textbox', { name: 'Prompt' }).click();
    await expect.poll(() => page.evaluate(() => caches.match('/__rac/agent-notification-receipts').then(result => result?.json()))).toEqual([
      { frontier, expiresAt: expect.any(Number) }
    ]);
    await expect.poll(() => notices(page)).toEqual([]);

    const statuses: string[] = [];
    // verify the worker execution stops and starts with no open RAC page
    session.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      statuses.push(...versions.filter(version => version.registrationId === registrationId).map(version => version.runningStatus));
    });
    await page.goto('about:blank');
    expect(context.pages().filter(candidate => candidate.url().startsWith(origin))).toHaveLength(0);
    await session.send('ServiceWorker.stopAllWorkers');
    await expect.poll(() => statuses.includes('stopped')).toBe(true);
    statuses.length = 0;
    await session.send('ServiceWorker.startWorker', { scopeURL: `${origin}/` });
    await expect.poll(() => statuses.includes('running')).toBe(true);
    const startOfLatePush = nativeEvents.length;
    await push(session, registrationId, late);
    // inspect the real registration before another event can replace a fallback notice
    await page.goto(harness.path);
    await rpc(page, 'inventory', {});
    const lateDisplays = await noticePresentations(page);
    const lateNativeEvents = nativeEvents.slice(startOfLatePush);
    await testInfo.attach('late-native-notifications', { contentType: 'application/json', body: JSON.stringify({ tray: lateDisplays, nativeEvents: lateNativeEvents }) });
    expect(lateDisplays).toEqual([]);
    expect(lateNativeEvents).toEqual([]);
    await push(session, registrationId, newer);
    await push(session, registrationId, sibling);
    await expect.poll(async () => (await notices(page)).flatMap(notice => notice.data?.eventId ?? []).sort()).toEqual([newer.eventId, sibling.eventId].sort());
    await expect.poll(() => nativeEvents.length).toBeGreaterThan(startOfLatePush);
    await session.detach();
  });
}

// cancel legacy reconciliation already enqueued by a displaced controller
test('leaves the worker tray unchanged when control changes ahead of queued reconciliation', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await register(page, session);
  const stored = event(2);
  await push(session, registrationId, stored);
  await expect.poll(() => notices(page)).toHaveLength(1);
  const prior = { id: stored.agentId, panel: 'terminal', kind: 'codex', home: '/fixtures/worktree', title: 'Ready', attention: 'finished',
    completionId: stored.eventId, unread: true, notificationEvent: stored, notificationState: { eventEpoch: epoch, eventSequence: 2 }, queuedPromptCount: 0
  };
  const progressed = { generation: 2, serverStartedAt: 100, agents: [{ ...prior, notificationEvent: undefined,
    attention: 'working', unread: false, notificationState: { eventEpoch: epoch, eventSequence: 3 }
  }], projects: [] };
  await mountConsole(page, undefined, [prior]);
  await expect(page.getByRole('tab', { name: /Prompt done — Unread/u })).toBeVisible();
  const barrier = await holdWorkerEnumeration(page);
  const queuedInventory = rpc(page, 'inventory', {});
  await expect.poll(() => barrier.entered()).toBe(true);
  // an older open page posts the exact previous tuple without session support
  const oldPage = rpc(page, 'reconcile', { snapshotToken: 'old-page',
    entries: [{ displayTag: stored.displayTag, eventId: stored.eventId, eventEpoch: stored.eventEpoch, eventSequence: stored.eventSequence }]
  });
  await emitDashboard(page, progressed);
  await expect.poll(() => page.evaluate(() => {
    const operations = (window as typeof window & { __coordinationOperations: Array<{ direction: string; value: { operation?: string; sessionGuard?: boolean } }> }).__coordinationOperations;
    return operations.some(record => record.direction === 'request' && record.value.operation === 'reconcile' && record.value.sessionGuard);
  })).toBe(true);
  await page.route('**/api/auth/session', route => route.fulfill({ json: { active: false, csrfToken: 'fixture-csrf', deviceName: 'Displaced fixture' } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('button', { name: 'Take control' })).toBeVisible();
  await barrier.release();
  await queuedInventory;
  expect(await oldPage).toMatchObject({ outcome: 'invalid' });
  await rpc(page, 'inventory', {});
  expect((await notices(page)).map(notice => notice.data.eventId)).toEqual([stored.eventId]);
  // a freshly authorized page can resolve the same exact legacy notice
  await page.unroute('**/api/auth/session');
  await page.reload();
  await expect(page.getByRole('tab', { name: /Prompt done — Unread/u })).toBeVisible();
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  await emitDashboard(page, progressed);
  await expect.poll(() => notices(page)).toEqual([]);
  await session.detach();
});
