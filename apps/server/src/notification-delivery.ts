import { createHash, randomUUID } from 'node:crypto';
import type { NotificationConfig } from './config/schema.js';
import type { DavoNotification, PushMessage } from './notifications.js';
import type { DavoPushDeliveryCounts, PushDeliveryOutcome, PushService } from './push-service.js';

type Outcome = PushDeliveryOutcome['outcome'];
type JoinOutcome = Outcome | 'expired';
export type NotificationChannel = 'browser' | 'join' | 'disabled';
export type JoinNotificationRoute = { generation: string; deviceIds: string[]; group: string };
export type JoinNotificationTarget = JoinNotificationRoute & { notificationId: string };
export type GuardedNotificationStart = (start: () => Promise<PushDeliveryOutcome>) => Promise<{ result: Promise<PushDeliveryOutcome> } | undefined>;
type BrowserDelivery = Pick<PushService, 'notify' | 'notifyDavo'> & Partial<Pick<PushService, 'notifyWithOutcome' | 'close' | 'initialize' | 'enabled'>>;
type PendingDelivery = { message: PushMessage; expiresAt: number; guard: GuardedNotificationStart | undefined; testAdmission?: () => boolean; settle: (result: PushDeliveryOutcome) => void };
type LifecycleHooks = {
  deliverJoin(message: PushMessage, route: JoinNotificationRoute, send: (notificationId: string) => Promise<PushDeliveryOutcome>): Promise<PushDeliveryOutcome>;
  beforeBrowser(message: PushMessage): Promise<boolean>;
};
export type DavoDeliveryResult = { channel: 'browser'; counts: DavoPushDeliveryCounts } | { channel: 'join'; outcome: JoinOutcome; attempted: boolean };

const joinEndpoint = 'https://joinjoaomgcd.appspot.com/_ah/api/messaging/v1/sendPush';
const joinDeadlineMs = 10_000;
const maximumResponseBytes = 16_384;

// limit the provider response before inspecting its acceptance fields
async function joinResult(response: Response): Promise<Outcome> {
  // a dispatched request may have had effects before an error response
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return 'ambiguous';
  }
  const reader = response.body?.getReader();
  // an empty success response does not establish acceptance
  if (reader === undefined) return 'ambiguous';
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    // stream at most the bounded json envelope
    while (true) {
      const chunk = await reader.read();
      // parse only after the response has ended
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      // do not retain or log an oversized response
      if (bytes > maximumResponseBytes) return 'ambiguous';
      chunks.push(chunk.value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    // only the expected response shape communicates provider acceptance
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'ambiguous';
    const result = value as Record<string, unknown>;
    return result.success === true && (result.userAuthError === undefined || result.userAuthError === false) ? 'accepted' : 'ambiguous';
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

// route each event through one boot-effective delivery channel
export class NotificationDelivery {
  readonly channel: NotificationChannel;
  private davoReady = false;
  private closed = false;
  private active = 0;
  private readonly pending: PendingDelivery[] = [];
  private readonly requests = new Set<AbortController>();
  private readonly config: NotificationConfig;
  private readonly credentialGeneration: string | undefined;
  private lifecycle: LifecycleHooks | undefined;

  // retain private connection details exclusively on the server
  constructor(config: NotificationConfig | undefined, private readonly origin: URL, private readonly browser: BrowserDelivery, private readonly fetcher: typeof fetch = fetch) {
    this.config = config ?? { channel: 'browser' };
    this.channel = this.config.channel === 'apprise' ? 'disabled' : this.config.channel;
    this.credentialGeneration = this.config.join === undefined ? undefined : createHash('sha256').update('rac-join-key\0').update(this.config.join.apiKey).digest('base64url');
  }

  // report usable signing material after boot or enrollment recovery
  get available(): boolean {
    return !this.closed && (this.channel === 'join' ? this.credentialGeneration !== undefined : this.channel === 'browser' && this.browser.enabled !== false);
  }

  // require outbox cutover before admitting davo claims
  get davoAvailable(): boolean { return this.davoReady && this.available; }

  // distinguish a retired source from a temporary delivery failure
  get upgradeRequired(): boolean { return this.channel === 'disabled'; }

  // attach the application's agent acknowledgement lifecycle
  useLifecycle(hooks: LifecycleHooks): void { this.lifecycle = hooks; }

  // retain original destinations without exposing the api key
  joinRoute(): JoinNotificationRoute | undefined {
    const connection = this.config.join;
    // a saved connection may dismiss old alerts while browser push is active
    if (connection === undefined || this.credentialGeneration === undefined) return undefined;
    return { generation: this.credentialGeneration, deviceIds: [...connection.deviceIds], group: connection.group };
  }

  // replace the exact historical notification with the shortest expiry
  async dismissJoin(target: JoinNotificationTarget): Promise<PushDeliveryOutcome> {
    return await this.requestJoin(target, { title: 'Remote Agent Console', timeout: 1 }, Date.now() + joinDeadlineMs, 'dismiss');
  }

  // reconcile retained route claims before admitting davo sends
  async initialize(reconcile: (channel: NotificationChannel) => Promise<void>): Promise<void> {
    this.davoReady = false;
    try {
      await reconcile(this.channel);
      this.davoReady = true;
    } catch {
      console.warn('[notifications] davo outbox activation unavailable');
    }
  }

  // load only the selected browser transport's signing identity at startup
  async initializeBrowser(): Promise<void> {
    // join does not use browser keys
    if (this.channel !== 'browser') return;
    try { await this.browser.initialize?.(); }
    catch {
      // enrollment can recover after the operator repairs signing storage
      console.warn('[push] VAPID storage unavailable; push alerts disabled until storage is writable and valid.');
    }
  }

  // preserve browser certainty while bounding ordinary external work
  async notify(message: PushMessage, joinGuard?: GuardedNotificationStart, testAdmission?: () => boolean): Promise<PushDeliveryOutcome> {
    // failed activation never falls back to a different channel
    if (!this.available) return { outcome: 'not-sent', attempted: false };
    // davo requires its durable outbox entry point
    if (message.kind === 'davo') return { outcome: 'not-sent', attempted: false };
    // browser adapters keep their existing endpoint and retry behavior
    if (this.channel === 'browser') {
      try {
        // reserve owned browser work before reaching the push queue
        if (this.lifecycle !== undefined && !await this.lifecycle.beforeBrowser(message)) return { outcome: 'not-sent', attempted: false };
        // shutdown may have started during lifecycle admission
        if (!this.available) return { outcome: 'not-sent', attempted: false };
        // adapters without guarded queuing cannot send a controlling browser test
        if (testAdmission !== undefined) return await this.browser.notifyWithOutcome?.(message, testAdmission) ?? { outcome: 'not-sent', attempted: false };
        // narrow test adapters may not expose certainty
        if (this.browser.notifyWithOutcome !== undefined) return await this.browser.notifyWithOutcome(message);
        await this.browser.notify(message);
        return { outcome: 'ambiguous' };
      } catch { return { outcome: 'ambiguous' }; }
    }
    // replace only unsent state alerts that already share a logical tag
    if (message.kind === 'question' || message.kind === 'finished' || message.kind === 'update') {
      const index = this.pending.findIndex(job => job.message.tag === message.tag && ['question', 'finished', 'update'].includes(job.message.kind));
      // an older update cannot evict a newer pending comparison
      if (index >= 0) {
        const previous = this.pending[index]!.message;
        // same-epoch update revisions provide authoritative ordering
        if (message.kind === 'update' && previous.kind === 'update' && message.updateEpoch === previous.updateEpoch && message.updateRevision <= previous.updateRevision) return { outcome: 'not-sent', attempted: false };
        this.pending.splice(index, 1)[0]!.settle({ outcome: 'not-sent', attempted: false });
      }
    }
    // cap pending memory independently of network latency
    if (this.pending.length >= 64) {
      console.warn('[notifications] join delivery', { kind: message.kind, outcome: 'not-sent', reason: 'capacity' });
      return { outcome: 'not-sent', attempted: false };
    }
    return await new Promise<PushDeliveryOutcome>(settle => {
      this.pending.push({ message, expiresAt: Date.now() + joinDeadlineMs, guard: joinGuard, testAdmission, settle });
      this.drain();
    });
  }

  // keep davo off ordinary queues and browser-only retry outcomes
  async notifyDavo(eventId: string, message: DavoNotification, expiresAt: string, guard: GuardedNotificationStart): Promise<DavoDeliveryResult> {
    // browser retains the existing durable subscription protocol
    if (this.channel === 'browser') {
      // unavailable activation cannot claim browser endpoints
      if (!this.davoAvailable) return { channel: 'browser', counts: { definitelyNotSent: 0, acceptedAtLeastOnce: 0, ambiguous: 1 } };
      return { channel: 'browser', counts: await this.browser.notifyDavo(eventId, message, expiresAt) };
    }
    const route = this.joinRoute();
    // a closed or retired route cannot make a provider attempt
    if (!this.davoAvailable || route === undefined) return { channel: 'join', outcome: 'not-sent', attempted: false };
    // distinguish stale authority from an unavailable connection
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry) || Date.now() >= expiry) return { channel: 'join', outcome: 'expired', attempted: false };
    const notificationId = `rac-davo-${createHash('sha256').update(this.origin.origin).update('\0').update(eventId).digest('base64url')}`;
    // the serialized outbox admits at most one independent direct request
    const admitted = await guard(() => this.send(message, { ...route, notificationId }, Math.min(expiry, Date.now() + joinDeadlineMs)));
    // lost authority is terminal rather than a retryable no-send
    if (admitted === undefined) return { channel: 'join', outcome: 'expired', attempted: false };
    const result = await admitted.result;
    return { channel: 'join', outcome: result.outcome, attempted: result.attempted !== false };
  }

  // run a small number of bounded ordinary requests at once
  private drain(): void {
    // shutdown settles only work that never reached the provider
    while (!this.closed && this.active < 2 && this.pending.length > 0) {
      const next = this.pending.shift()!;
      this.active += 1;
      void this.deliverPending(next).then(next.settle).finally(() => {
        this.active -= 1;
        this.drain();
      });
    }
  }

  // recheck live authority after the queue grants a provider slot
  private async deliverPending(job: PendingDelivery): Promise<PushDeliveryOutcome> {
    const route = this.joinRoute();
    // a queued job cannot send once its route or deadline has expired
    if (!this.available || route === undefined || job.expiresAt <= Date.now()) return { outcome: 'not-sent', attempted: false };
    // preserve the provider id chosen by lifecycle admission
    const send = (notificationId: string): Promise<PushDeliveryOutcome> => {
      // the controlling session may have changed while the test waited for a slot
      if (job.testAdmission?.() === false) return Promise.resolve({ outcome: 'not-sent', attempted: false });
      return this.send(job.message, { ...route, notificationId }, job.expiresAt);
    };
    // reserve owned join events before making their external request
    const start = () => this.lifecycle?.deliverJoin(job.message, route, send) ?? send(`rac-${randomUUID()}`);
    try {
      // ordinary messages have no durable authority to recheck
      if (job.guard === undefined) return await start();
      const admitted = await job.guard(start);
      // a retired target never contacts the provider
      if (admitted === undefined) return { outcome: 'not-sent', attempted: false };
      return await admitted.result;
    } catch {
      // a failed admission callback alone cannot prove the request never started
      return { outcome: 'ambiguous' };
    }
  }

  // preserve presentation and keep clicks within the configured console
  private async send(message: PushMessage, target: JoinNotificationTarget, deadline: number): Promise<PushDeliveryOutcome> {
    const route = message.url.startsWith('/') && !message.url.startsWith('//') ? new URL(message.url, this.origin) : this.origin;
    return await this.requestJoin(target, {
      title: message.title.slice(0, 256), text: message.body.slice(0, 8_192),
      url: route.origin === this.origin.origin ? route.href : this.origin.href,
      icon: new URL('/favicon.png', this.origin).href,
      smallicon: new URL('/notification-badge.png', this.origin).href
    }, deadline, message.kind);
  }

  // use one fixed endpoint and never follow a redirect with credentials
  private async requestJoin(target: JoinNotificationTarget, content: { title: string; text?: string; url?: string; icon?: string; smallicon?: string; timeout?: number }, deadline: number, kind: PushMessage['kind'] | 'dismiss'): Promise<PushDeliveryOutcome> {
    const connection = this.config.join;
    // a changed key cannot authorize dismissal of a historical route
    if (this.closed || this.upgradeRequired || connection === undefined || target.generation !== this.credentialGeneration || deadline <= Date.now()) return { outcome: 'not-sent', attempted: false };
    const body = JSON.stringify({ apikey: connection.apiKey, deviceIds: target.deviceIds.join(','), group: target.group, notificationId: target.notificationId, ...content });
    const controller = new AbortController();
    this.requests.add(controller);
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
    timer.unref?.();
    try {
      const response = await this.fetcher(joinEndpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'manual', signal: controller.signal });
      const outcome = await joinResult(response);
      // keep diagnostics free of credentials and provider content
      if (outcome !== 'accepted') console.warn('[notifications] join delivery', { kind, outcome, status: response.status });
      return { outcome, attempted: true };
    } catch {
      console.warn('[notifications] join delivery', { kind, outcome: 'ambiguous' });
      return { outcome: 'ambiguous', attempted: true };
    } finally {
      clearTimeout(timer);
      this.requests.delete(controller);
    }
  }

  // stop admission and release all owned network deadlines
  close(): void {
    // allow eager signal fencing and fastify close hooks to share this path
    if (this.closed) return;
    this.closed = true;
    // browser backoffs must not admit requests after cutover begins
    if (this.channel === 'browser') this.browser.close?.();
    // settle queued events without starting a new provider attempt
    for (const job of this.pending.splice(0)) job.settle({ outcome: 'not-sent', attempted: false });
    // accepted or interrupted requests remain conservatively ambiguous
    for (const request of this.requests) request.abort();
  }
}
