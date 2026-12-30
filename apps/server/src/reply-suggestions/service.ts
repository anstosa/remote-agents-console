import { createHash, randomUUID } from 'node:crypto';
import type { ReplySuggestion, ReplySuggestionSnapshot } from '../domain/models.js';
import type { ReplySuggestionSource } from './types.js';
import { replySuggestionDiagnostics } from './diagnostics.js';

type Options = {
  admit?(): { release(): unknown } | undefined;
  source(id: string): Promise<ReplySuggestionSource | undefined>;
  validate?(source: ReplySuggestionSource, signal: AbortSignal): Promise<boolean>;
  routeFingerprint(source: ReplySuggestionSource): Promise<string | undefined>;
  generate(source: ReplySuggestionSource, signal: AbortSignal, routeFingerprint: string): Promise<ReplySuggestion[]>;
};
type Entry = {
  key: string;
  source: ReplySuggestionSource;
  route: string;
  result?: ReplySuggestion[];
  timedOut?: true;
  task?: Promise<ReplySuggestion[]>;
  controller?: AbortController;
  timer?: NodeJS.Timeout;
  settle?: (result: ReplySuggestion[]) => void;
};
export type ReplySuggestionResult = { status: 'ready'; sourceKey: string; suggestions: ReplySuggestion[]; timedOut?: true } | { status: 'stale' } | { status: 'denied' };
const maximumAttemptReservations = 1_024;
const maximumQueuedPreparations = 16;
const maximumConcurrentAttempts = 2;
const maximumQueuedReadMs = 25_000;

// retain no conversation content in the semantic spend ledger
function attemptKey(id: string, entry: Entry): string {
  return createHash('sha256').update(JSON.stringify([id, entry.source.identity, entry.route])).digest('base64url');
}

// prepare one bounded result per current conversation and account route
export class ReplySuggestionService {
  private readonly entries = new Map<string, Entry>();
  private readonly epochs = new Map<string, symbol>();
  private readonly reads = new Map<string, Promise<string | undefined>>();
  private readonly attempts = new Map<string, { active: boolean }>();
  private readonly queued = new Map<string, () => void>();
  private running = 0;
  private stopped = false;

  // keep runtime and transport boundaries independently injectable
  constructor(private readonly options: Options) {}

  // observe source and account identity without starting inference
  observe(id: string): Promise<string | undefined> {
    // coalesce dashboard and request observations without retaining old reads
    if (this.stopped) return Promise.resolve(undefined);
    const pending = this.reads.get(id);
    // one source read serves simultaneous callers
    if (pending !== undefined) return pending;
    const epoch = this.epochs.get(id) ?? Symbol();
    this.epochs.set(id, epoch);
    const read = this.read(id, epoch).catch(() => {
      // a failed old read cannot clear a newer observation
      if (this.epochs.get(id) === epoch) this.invalidate(id);
      return undefined;
    }).finally(() => {
      // invalidation may already have installed a different read
      if (this.reads.get(id) === read) this.reads.delete(id);
    });
    this.reads.set(id, read);
    return read;
  }

  // schedule isolated work without waiting for a client or blocking discovery
  async prepare(id: string): Promise<string | undefined> {
    const key = await this.observe(id);
    const entry = this.entries.get(id);
    // an invalidated observation cannot schedule work for a different response
    if (entry === undefined || entry.key !== key) return undefined;
    // server preparation survives controller changes while its source remains current
    void this.start(id, entry, () => /* stop retires all in-flight preparations */ !this.stopped, true);
    // clients cannot wait on a preparation that had no queue slot
    return entry.task === undefined && entry.result === undefined ? undefined : key;
  }

  // expose only keys whose source and route checks have finished
  current(id: string, key: string): boolean {
    return !this.stopped && !this.reads.has(id) && this.entries.get(id)?.key === key;
  }

  // read a settled result for a key already checked by the caller
  completed(id: string, key: string): ReplySuggestionSnapshot | undefined {
    const entry = this.entries.get(id);
    // pending or replaced sources have no publishable result
    if (!this.current(id, key) || entry?.result === undefined) return undefined;
    return {
      sourceKey: key,
      // detach each editable draft from the cache
      suggestions: entry.result.map(suggestion => ({ ...suggestion })),
      ...(entry.timedOut === true ? { timedOut: true } : {})
    };
  }

  // reject snapshots that changed while the credential route was inspected
  private async read(id: string, epoch: symbol): Promise<string | undefined> {
    const source = await this.options.source(id);
    const latest = source?.messages.at(-1);
    const route = source?.agentId === id && latest?.role === 'assistant' && latest.text.trim() !== ''
      ? await this.options.routeFingerprint(source)
      : undefined;
    const current = route === undefined ? undefined : await this.options.source(id);
    // retired reads and unready sources cannot resurrect a cached key
    if (this.stopped || this.epochs.get(id) !== epoch) return undefined;
    // empty or changed snapshots never expose a generation affordance
    if (source === undefined || !route || current?.identity !== source.identity) {
      replySuggestionDiagnostics.record(source === undefined ? 'source_unavailable' : route === undefined ? 'selection_unavailable' : 'stale', source);
      this.invalidate(id);
      return undefined;
    }
    const previous = this.entries.get(id);
    // polling the same exact source and login preserves its single attempt
    if (previous?.source.identity === source.identity && previous.route === route) return previous.key;
    this.retire(id);
    const key = randomUUID();
    this.entries.set(id, { key, source, route });
    return key;
  }

  // request results only after the caller proves current controller authority
  request(id: string, key: string, authorized: () => boolean): Promise<ReplySuggestionResult> {
    return replySuggestionDiagnostics.request(async () => {
      replySuggestionDiagnostics.record('admitted', this.entries.get(id)?.source);
      return await this.requestCurrent(id, key, authorized);
    });
  }

  // retain one request's safe correlation through dispatch and publication
  private async requestCurrent(id: string, key: string, authorized: () => boolean): Promise<ReplySuggestionResult> {
    // admission and cached reads require independent live authority checks
    if (!authorized()) { replySuggestionDiagnostics.record('denied', this.entries.get(id)?.source); return { status: 'denied' }; }
    const currentKey = await this.observe(id);
    // account and source resolution cannot extend a departed session
    if (!authorized()) { replySuggestionDiagnostics.record('denied', this.entries.get(id)?.source); return { status: 'denied' }; }
    const entry = this.entries.get(id);
    // opaque keys are locators rather than a right to run work
    if (currentKey !== key || entry?.key !== key) { replySuggestionDiagnostics.record('stale', entry?.source); return { status: 'stale' }; }
    const task = this.start(id, entry, authorized);
    // bounded readers do not shorten background queue lifetime
    const suggestions = await (this.queued.has(id) ? this.waitForPreparation(task) : task);
    // a completed provider request never renews or reacquires authority
    if (!authorized()) { replySuggestionDiagnostics.record('denied', entry.source); return { status: 'denied' }; }
    const publishedKey = await this.observe(id);
    // publication checks the session again after asynchronous source inspection
    if (!authorized()) { replySuggestionDiagnostics.record('denied', entry.source); return { status: 'denied' }; }
    // ignore late output from a model, conversation, process or account change
    if (publishedKey !== key || this.entries.get(id) !== entry) { replySuggestionDiagnostics.record('stale', entry.source); return { status: 'stale' }; }
    return { status: 'ready', sourceKey: key, suggestions: suggestions ?? [], ...(suggestions === undefined || entry.timedOut === true ? { timedOut: true } : {}) };
  }

  // a provider ignoring abort cannot keep an HTTP reader waiting for capacity
  private async waitForPreparation(task: Promise<ReplySuggestion[]>): Promise<ReplySuggestion[] | undefined> {
    let timer: NodeJS.Timeout | undefined;
    // expire only this reader without changing the shared task or its result
    const deadline = new Promise<undefined>(resolve => {
      timer = setTimeout(() => /* signal a reader-only timeout */ resolve(undefined), maximumQueuedReadMs);
    });
    return await Promise.race([task, deadline]).finally(() => { /* release the reader clock on either outcome */ clearTimeout(timer); });
  }

  // coalesce one bounded inference attempt and memoize even empty failures
  private start(id: string, entry: Entry, authorized: () => boolean, background = false): Promise<ReplySuggestion[]> {
    // completed and pending requests never trigger another paid attempt
    if (entry.result !== undefined) return Promise.resolve(entry.result);
    if (entry.task !== undefined) return entry.task;
    const identity = attemptKey(id, entry);
    const prior = this.attempts.get(identity);
    // source-read recovery never revives old pills or starts a hidden paid retry
    if (prior !== undefined) {
      this.attempts.delete(identity);
      this.attempts.set(identity, prior);
      entry.result = [];
      return Promise.resolve([]);
    }
    const atCapacity = this.running >= maximumConcurrentAttempts;
    const canQueue = background && this.queued.size < maximumQueuedPreparations;
    // a future server observation may admit a source that never got a slot
    if (background && atCapacity && !canQueue) return Promise.resolve([]);
    const reservation = { active: !atCapacity || canQueue };
    // reserve before capacity or any asynchronous selection/provider work
    this.attempts.set(identity, reservation);
    this.pruneAttempts();
    // only server preparation can queue for capacity, up to a fixed bound
    if (!reservation.active) { replySuggestionDiagnostics.record('capacity', entry.source); entry.result = []; return Promise.resolve([]); }
    // queued and running readers share the same completion
    entry.task = new Promise(resolve => {
      // one terminal result covers provider failure and invalidation
      entry.settle = result => {
        // late provider completion cannot replace a timeout or retired result
        if (entry.result !== undefined) return;
        clearTimeout(entry.timer);
        entry.timer = undefined;
        // queued work can be discarded before it consumes a running slot
        if (this.queued.delete(id)) {
          reservation.active = false;
          this.pruneAttempts();
        }
        entry.result = result;
        entry.settle = undefined;
        resolve(result);
      };
    });
    // only the dispatcher holds capacity until the underlying work actually settles
    const dispatch = () => this.run(id, entry, authorized, reservation, atCapacity ? 'queued' : background ? 'background' : 'demand');
    // wait for a slot without releasing client readers from the shared task
    if (atCapacity) this.queued.set(id, dispatch);
    else dispatch();
    return entry.task;
  }

  // run a reserved attempt and drain the next preparation when capacity returns
  private run(id: string, entry: Entry, authorized: () => boolean, reservation: { active: boolean }, mode: 'queued' | 'background' | 'demand'): void {
    this.running += 1;
    const controller = new AbortController();
    entry.controller = controller;
    // capacity waiting cannot consume the inference deadline
    entry.timer = setTimeout(() => {
      const settle = entry.settle;
      // an already settled or retired entry no longer owns this deadline
      if (settle === undefined || this.entries.get(id) !== entry) return;
      entry.timedOut = true;
      replySuggestionDiagnostics.record('timeout', entry.source);
      controller.abort();
      settle([]);
    }, 20_000);
    // neither a stopped source nor a cancelled reader can authorize publication
    const current = () => !controller.signal.aborted && this.entries.get(id) === entry && authorized();
    let admission: { release(): unknown } | undefined;
    // defer dispatch to let synchronous source retirement take effect first
    const work = Promise.resolve().then(async () => {
      // source retirement before dispatch must not spend another request
      if (!current()) return [];
      // queue delay may have invalidated the original source or route
      if (mode === 'queued' && (await this.observe(id) !== entry.key || !current())) return [];
      // each inference acquires independent admission rather than a caller's context
      if (this.options.admit !== undefined) {
        admission = this.options.admit();
        // temporary refusal cannot consume an attempt that never reached the provider
        if (admission === undefined) {
          this.attempts.delete(attemptKey(id, entry));
          this.invalidate(id);
          return [];
        }
      }
      // native selection barriers run again before dispatch
      if (this.options.validate !== undefined && !await this.options.validate(entry.source, controller.signal)) { replySuggestionDiagnostics.record('stale', entry.source); return []; }
      // asynchronous observation cannot extend a departed source or controller
      if (!current()) return [];
      const result = await this.options.generate(entry.source, controller.signal, entry.route);
      // cancellation never starts a second observation or releases quarantined work early
      if (!current()) return [];
      // publication requires a fresh stable native model and input generation
      if (this.options.validate !== undefined && !await this.options.validate(entry.source, controller.signal)) { replySuggestionDiagnostics.record('stale', entry.source); return []; }
      // background results must still match the source and account without a client read
      if (mode !== 'demand' && (!current() || await this.observe(id) !== entry.key || !current())) return [];
      replySuggestionDiagnostics.record(result.length === 0 ? 'invalid_output' : 'success', entry.source);
      return result;
    }).catch(() => { replySuggestionDiagnostics.record('generation_failed', entry.source); return [] as ReplySuggestion[]; });
    // settle before reclaiming the provider slot
    void work.then(result => {
      entry.settle?.(current() ? result : []);
    }).finally(() => {
      // deadlines cannot release maintenance ownership before the provider actually settles
      admission?.release();
      // keep an ignored-abort operation quarantined until it actually settles
      this.running -= 1;
      reservation.active = false;
      this.pruneAttempts();
      entry.controller = undefined;
      this.drain();
    });
  }

  // transfer released capacity to the oldest live queued preparation
  private drain(): void {
    // each dispatch takes one slot synchronously
    for (const [id, dispatch] of this.queued) {
      // stop or wait until another underlying operation settles
      if (this.stopped || this.running >= maximumConcurrentAttempts) break;
      this.queued.delete(id);
      dispatch();
    }
  }

  // bound settled reservations while retaining every unsettled operation
  private pruneAttempts(): void {
    let settled = 0;
    // active reservations remain pinned through ignored cancellation
    for (const reservation of this.attempts.values()) if (!reservation.active) settled += 1;
    // retire only the oldest settled keys beyond the bounded ledger
    for (const [key, reservation] of this.attempts) {
      if (settled <= maximumAttemptReservations) break;
      if (!reservation.active) { this.attempts.delete(key); settled -= 1; }
    }
  }

  // retire cached and pending work without interrupting the active Agent
  invalidate(id: string): void {
    this.epochs.delete(id);
    this.reads.delete(id);
    this.retire(id);
  }

  // abort only the isolated inference and release its waiting HTTP callers
  private retire(id: string): void {
    const previous = this.entries.get(id);
    this.entries.delete(id);
    previous?.controller?.abort();
    previous?.settle?.([]);
  }

  // structured events recheck cached sources without starting provider work
  refresh(): void {
    // each observation coalesces with any dashboard request already in flight
    for (const id of this.entries.keys()) void this.observe(id);
  }

  // application shutdown retires all retained source payloads
  stop(): void {
    this.stopped = true;
    // pending observations and jobs cannot publish after shutdown
    for (const id of this.epochs.keys()) this.invalidate(id);
    this.attempts.clear();
  }
}
