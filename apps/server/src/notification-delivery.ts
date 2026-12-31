import type { NotificationConfig } from './config/schema.js';
import type { DavoNotification, PushMessage } from './notifications.js';
import type { DavoPushDeliveryCounts, PushDeliveryOutcome, PushService } from './push-service.js';

type Outcome = PushDeliveryOutcome['outcome'];
type AppriseOutcome = Outcome | 'expired';
export type GuardedNotificationStart = (start: () => Promise<PushDeliveryOutcome>) => Promise<{ result: Promise<PushDeliveryOutcome> } | undefined>;
type BrowserDelivery = Pick<PushService, 'notify' | 'notifyDavo'> & Partial<Pick<PushService, 'notifyWithOutcome' | 'close' | 'initialize' | 'enabled'>>;
type PendingDelivery = { message: PushMessage; expiresAt: number; guard: GuardedNotificationStart | undefined; settle: (result: PushDeliveryOutcome) => void };
export type DavoDeliveryResult = { channel: 'browser'; counts: DavoPushDeliveryCounts } | { channel: 'apprise'; outcome: AppriseOutcome; attempted: boolean };

// route each event through one boot-effective delivery channel
export class NotificationDelivery {
  readonly channel: 'browser' | 'apprise';
  private ready = false;
  private closed = false;
  private active = 0;
  private readonly pending: PendingDelivery[] = [];
  private readonly requests = new Set<AbortController>();
  private readonly config: NotificationConfig;

  // retain private connection details exclusively on the server
  constructor(config: NotificationConfig | undefined, private readonly origin: URL, private readonly browser: BrowserDelivery, private readonly fetcher: typeof fetch = fetch) {
    this.config = config ?? { channel: 'browser' };
    this.channel = this.config.channel;
    this.ready = this.channel === 'browser';
  }

  // report usable signing material after boot or enrollment recovery
  get available(): boolean { return this.ready && !this.closed && (this.channel === 'apprise' || this.browser.enabled !== false); }

  // reconcile retained route claims before admitting any new sends
  async initialize(reconcile: (channel: 'browser' | 'apprise') => Promise<void>): Promise<void> {
    try {
      await reconcile(this.channel);
      this.ready = true;
    } catch {
      this.ready = false;
      console.warn('[notifications] route activation unavailable');
    }
  }

  // load only the selected browser transport's signing identity at startup
  async initializeBrowser(): Promise<void> {
    // apprise has no dependency on browser keys
    if (this.channel !== 'browser') return;
    try { await this.browser.initialize?.(); }
    catch {
      // enrollment can recover after the operator repairs signing storage
      console.warn('[push] VAPID storage unavailable; push alerts disabled until storage is writable and valid.');
    }
  }

  // preserve browser certainty while bounding ordinary external work
  async notify(message: PushMessage, appriseGuard?: GuardedNotificationStart): Promise<PushDeliveryOutcome> {
    // failed activation never falls back to a different channel
    if (!this.available) return { outcome: 'not-sent', attempted: false };
    // davo requires its durable outbox entry point
    if (message.kind === 'davo') return { outcome: 'not-sent', attempted: false };
    // browser adapters keep their existing endpoint and retry behavior
    if (this.channel === 'browser') {
      try {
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
      console.warn('[notifications] apprise delivery', { kind: message.kind, outcome: 'not-sent', reason: 'capacity' });
      return { outcome: 'not-sent', attempted: false };
    }
    return await new Promise<PushDeliveryOutcome>(settle => {
      this.pending.push({ message, expiresAt: Date.now() + 10_000, guard: appriseGuard, settle });
      this.drain();
    });
  }

  // keep davo off ordinary queues and browser-only retry outcomes
  async notifyDavo(eventId: string, message: DavoNotification, expiresAt: string, guard: GuardedNotificationStart): Promise<DavoDeliveryResult> {
    // browser retains the existing durable subscription protocol
    if (this.channel === 'browser') {
      // unavailable activation cannot claim browser endpoints
      if (!this.available) return { channel: 'browser', counts: { definitelyNotSent: 0, acceptedAtLeastOnce: 0, ambiguous: 1 } };
      return { channel: 'browser', counts: await this.browser.notifyDavo(eventId, message, expiresAt) };
    }
    // distinguish stale authority from shutdown admission
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry) || Date.now() >= expiry) return { channel: 'apprise', outcome: 'expired', attempted: false };
    // a closed route can restore an otherwise current unsent claim
    if (!this.available) return { channel: 'apprise', outcome: 'not-sent', attempted: false };
    // the serialized outbox admits at most one independent direct request
    const admitted = await guard(() => this.send(message, Math.min(expiry, Date.now() + 10_000)));
    // lost authority is terminal rather than a retryable no-send
    if (admitted === undefined) return { channel: 'apprise', outcome: 'expired', attempted: false };
    const result = await admitted.result;
    return { channel: 'apprise', outcome: result.outcome, attempted: result.attempted !== false };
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
    // start the request synchronously inside the owner's admission check
    const start = () => this.send(job.message, job.expiresAt);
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

  // start one fixed-endpoint request without redirects or retries
  private async send(message: PushMessage, deadline: number): Promise<PushDeliveryOutcome> {
    const connection = this.config.apprise;
    // queued expiration is a definite local no-send
    if (this.closed || connection === undefined || deadline <= Date.now()) {
      console.warn('[notifications] apprise delivery', { kind: message.kind, outcome: 'not-sent', reason: 'admission' });
      return { outcome: 'not-sent', attempted: false };
    }
    let endpoint: URL;
    let body: string;
    try {
      endpoint = new URL(connection.url);
      // keep direct construction as strict as saved configuration
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !/^[A-Za-z0-9_-]{1,128}$/u.test(connection.configKey)) return { outcome: 'not-sent', attempted: false };
      endpoint.pathname = `${endpoint.pathname.replace(/\/+$/u, '')}/notify/${encodeURIComponent(connection.configKey)}`;
      const route = message.url.startsWith('/') && !message.url.startsWith('//') ? new URL(message.url, this.origin) : this.origin;
      const link = route.origin === this.origin.origin ? route.href : this.origin.href;
      // supply raster artwork and the click destination separately from message text
      const template = { icon_url: new URL('/notification-badge.png', this.origin).href, large_icon_url: new URL('/favicon.png', this.origin).href, target_url: link };
      body = JSON.stringify({ title: message.title.slice(0, 256), body: message.body.slice(0, 8_192), format: 'text', template, ...(connection.tag === undefined ? {} : { tag: connection.tag }) });
    } catch { return { outcome: 'not-sent', attempted: false }; }
    const controller = new AbortController();
    this.requests.add(controller);
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
    timer.unref?.();
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      // credentials are never placed in an url or diagnostic record
      if (connection.username !== undefined && connection.password !== undefined) headers.authorization = `Basic ${Buffer.from(`${connection.username}:${connection.password}`).toString('base64')}`;
      const response = await this.fetcher(endpoint, { method: 'POST', headers, body, redirect: 'manual', signal: controller.signal });
      void response.body?.cancel().catch(() => undefined);
      // gateway errors and unknown responses cannot prove no destination received it
      const outcome = response.status === 200 ? 'accepted' : [400, 401, 403, 404, 405, 413, 415, 422].includes(response.status) ? 'not-sent' : 'ambiguous';
      // log no external endpoint, content or provider response
      if (outcome !== 'accepted') console.warn('[notifications] apprise delivery', { kind: message.kind, outcome, status: response.status });
      return { outcome, attempted: true };
    } catch {
      console.warn('[notifications] apprise delivery', { kind: message.kind, outcome: 'ambiguous' });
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
