import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { notificationOwner, type Agent } from './domain/models.js';
import { notificationEventIdPattern, notificationTextPattern, type NotificationAcknowledgementFrontier, type NotificationCursor, type NotificationEvent } from './notification-events.js';
import type { PushMessage } from './notifications.js';
import type { JoinNotificationRoute, JoinNotificationTarget } from './notification-delivery.js';
import type { PushDeliveryOutcome } from './push-service.js';

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const safeCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const eventKind = z.enum(['question', 'finished', 'disconnected', 'schedule']);
const eventContext = { issuedAt: safeCount.optional(), eventKind: eventKind.optional() };
const cursorSchema = z.object({ installationId: identifier, scopeId: identifier, ordinal: positive, eventHash: hash, proof: hash }).strict();
const scopeSchema = z.object({ id: identifier, owner: identifier, ownerVersion: z.literal(2).optional(), hostBoot: identifier.optional(), agentId: z.string().min(1).max(256), transport: z.enum(['tmux', 'structured']), paneKey: z.string().max(512).optional(), socketFingerprint: z.string().max(256).optional(), birthProven: z.boolean(), latest: positive, latestEvent: hash, acknowledgedThrough: safeCount, retired: z.boolean(), retirement: z.enum(['pane-absent', 'socket-ended', 'boot-ended', 'owner-ended', 'replaced']).optional(), ...eventContext }).strict();
const retainedIdentity = z.object({ displayTag: z.string().max(256).regex(/^rac-v1-[^\p{Cc}]+$/u), eventId: z.string().min(1).max(128), eventEpoch: z.string().min(16).max(64), eventSequence: positive, entityId: z.string().min(1).max(256), kind: eventKind }).strict();
// accept the previous disk format without granting its tuples new wire authority
const legacySchema = z.object({ id: identifier, scopeId: identifier, ordinal: positive, identity: retainedIdentity, issuedAt: safeCount.optional() }).strict();
const emittedIdentity = retainedIdentity.extend({
  eventId: z.string().regex(notificationEventIdPattern),
  eventEpoch: z.string().min(16).max(64).regex(notificationTextPattern),
  entityId: z.string().max(256).regex(notificationTextPattern)
});
// extended inventory events require a valid issued cursor
const exactSchema = emittedIdentity.extend({ cursor: cursorSchema.optional() }).refine(entry => entry.cursor !== undefined
  || !Object.hasOwn(entry, 'cursor') && (entry.kind === 'question' || entry.kind === 'finished'));
const issuableEvent = emittedIdentity.extend({ schemaVersion: z.literal(1), generatedAt: positive,
  agentId: z.string().max(256).regex(notificationTextPattern), tag: z.string().max(256).regex(notificationTextPattern),
  url: z.string().max(2048).regex(/^\/(?!\/)[^\p{Cc}]*$/u), worktreeId: z.string().max(512).regex(/^[^\p{Cc}]*$/u).optional()
});
const jobSchema = z.object({ notificationId: identifier, scopeId: identifier, ordinal: positive, generation: identifier, deviceIds: z.array(z.string().min(1).max(256)).min(1).max(100), group: z.string().min(1).max(128), outcome: z.enum(['accepted', 'ambiguous']), createdAt: positive, settledAt: positive.optional(), acknowledgedAt: positive.optional(), attempts: safeCount, nextAttemptAt: safeCount, dismissedAt: positive.optional(), routeUnavailable: z.boolean().optional(), latestRecovery: z.enum(['accepted', 'ambiguous', 'route-unavailable']).optional(), lateAttemptedAt: positive.optional(), lateCompletedAt: positive.optional(), retryRequestedAt: positive.optional(), ...eventContext }).strict();
const storeSchema = z.object({ schemaVersion: z.literal(1), installationId: identifier, proofKey: z.string().regex(/^[a-f0-9]{64}$/u), nextOrdinal: positive, scopes: z.array(scopeSchema).max(4096), legacy: z.array(legacySchema).max(4096), jobs: z.array(jobSchema).max(4096), forgotten: safeCount }).strict();
type Stored = z.infer<typeof storeSchema>;
type Scope = Stored['scopes'][number];
type Job = Stored['jobs'][number];
type NotificationInventoryIdentity = z.infer<typeof exactSchema>;
type LifecycleAgent = Pick<Agent, 'id'> & Partial<Agent>;
type LifecycleOptions = { now?: () => number; scopeLimit?: number; jobLimit?: number; legacyLimit?: number; byteLimit?: number; hostBoot?: string };
type NotificationPaneCensus = { panes: ReadonlySet<string>; sockets: ReadonlySet<string>; endedSockets?: ReadonlySet<string>; observation?: number };
type RecoveryRow = { id: string; kind: 'join' | 'scope' | 'legacy'; state: string; retired: boolean; reference: string; issuedAt?: number; eventKind?: NotificationEvent['kind'] };
const lateDeliveryMs = 2 * 60 * 60 * 1000;
const retryLifetimeMs = 24 * 60 * 60 * 1000;
const maximumStoreBytes = 4 * 1024 * 1024;

// identify exact content-free values without retaining source paths
const digest = (value: string): string => createHash('sha256').update(value).digest('base64url');

// bind an ordinal proof to the immutable event rather than its replaceable display tag
const eventDigest = (event: Pick<NotificationEvent, 'entityId' | 'eventId' | 'eventEpoch' | 'eventSequence' | 'kind'>): string => digest(JSON.stringify([event.entityId, event.eventId, event.eventEpoch, event.eventSequence, event.kind]));

// address a join request by the exact issued scope and ordinal
const joinId = (installationId: string, scopeId: string, ordinal: number): string => `rac-${digest(`${installationId}:${scopeId}:${ordinal}`).slice(0, 40)}`;

// identify the physical pane across session moves and checkout changes
const physicalPane = (agent: LifecycleAgent): string | undefined => agent.pane === undefined ? undefined : JSON.stringify([agent.pane.socketFingerprint, agent.pane.paneId]);

// wait out possible late original delivery before the final replacement request
const lateAfter = (job: Job): number => Math.max(job.settledAt ?? job.createdAt, job.acknowledgedAt ?? 0, job.dismissedAt ?? 0) + lateDeliveryMs;

// report an expired automatic policy while retaining the exact target for manual retry
const retryExpired = (job: Job, now: number): boolean => job.acknowledgedAt !== undefined && now - (job.retryRequestedAt ?? job.acknowledgedAt) > retryLifetimeMs;

// only recent acknowledged work with a pending phase can issue automatic requests
function nextRecovery(job: Job, now: number): number | undefined {
  // unviewed, exhausted and expired records stay available for manual recovery
  if (job.acknowledgedAt === undefined || job.lateAttemptedAt !== undefined || retryExpired(job, now)) return undefined;
  // at most two early attempts, with early retries only after an uncertain result
  const waitsForLate = job.retryRequestedAt === undefined && (job.dismissedAt !== undefined || job.attempts >= 2);
  return waitsForLate ? Math.max(job.nextAttemptAt, lateAfter(job)) : job.nextAttemptAt;
}

// describe the latest recovery outcome independently of any earlier request acceptance
function joinRecoveryState(job: Job, now: number): string {
  // show original route failure even after a previous accepted replacement
  if (job.latestRecovery === 'route-unavailable' || job.latestRecovery === undefined && job.routeUnavailable === true) return 'original route unavailable';
  // a completed explicit dismissal can still guard an original without a broad focus receipt
  if (job.lateCompletedAt !== undefined) return 'dismissal accepted';
  // expired or unconfirmed late work requires an exact retry
  if (job.lateAttemptedAt !== undefined || retryExpired(job, now)) return 'dismissal retry required';
  // keep v1 request acceptance distinct from completion of the late policy
  if (job.latestRecovery === 'accepted' || job.latestRecovery === undefined && job.dismissedAt !== undefined) return 'dismissal accepted';
  return job.acknowledgedAt !== undefined ? 'dismissal pending' : job.outcome;
}

// project a small selectable label without source agent, recipient or provider details
function recoveryRow(id: string, kind: RecoveryRow['kind'], state: string, retired: boolean, context: Pick<RecoveryRow, 'issuedAt' | 'eventKind'>): RecoveryRow {
  return { id, kind, state, retired, reference: digest(id).slice(0, 12), issuedAt: context.issuedAt, eventKind: context.eventKind };
}

// an unattributed structured record cannot carry physical retirement authority
const provenRetirement = (scope: Scope | undefined): Scope['retirement'] => scope?.transport === 'structured' && scope.ownerVersion === undefined ? undefined : scope?.retirement;

// read a regular descriptor with at most one byte past the configured length
function readRetainedStore(file: string, limit: number): Buffer | undefined {
  let descriptor: number;
  try { descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
  catch (error) {
    // only an absent path permits a fresh installation
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(descriptor);
    // reject nonregular input and avoid reading files already over the bound
    if (!stat.isFile() || stat.size > limit) throw new NotificationLifecycleError('unavailable');
    const bytes = Buffer.allocUnsafe(limit + 1);
    let offset = 0;
    // continue after short reads and cap growth after the descriptor check
    while (offset < bytes.length) {
      const received = readSync(descriptor, bytes, offset, bytes.length - offset, null);
      // an actual end of file completes this bounded snapshot
      if (received === 0) return bytes.subarray(0, offset);
      offset += received;
    }
    throw new NotificationLifecycleError('unavailable');
  } finally { closeSync(descriptor); }
}

// validate every selectable key and any ordinal shared by retained records
function readState(bytes: Buffer): Stored {
  const state = storeSchema.parse(JSON.parse(bytes.toString('utf8')));
  const scopes = new Map(state.scopes.map(scope => [scope.id, scope]));
  const ordinals = new Map<number, { scopeId: string; eventHash?: string }>();
  // block competing owners or recovery selectors before using any row
  if (scopes.size !== state.scopes.length || new Set(state.scopes.map(scope => scope.owner)).size !== scopes.size
      || new Set(state.jobs.map(job => job.notificationId)).size !== state.jobs.length
      || new Set(state.legacy.map(row => row.id)).size !== state.legacy.length) throw new NotificationLifecycleError('unavailable');
  // keep exact references consistent across watermark, legacy and provider records
  const add = (scopeId: string, ordinal: number, eventHash?: string): void => {
    const scope = scopes.get(scopeId);
    const earlier = ordinals.get(ordinal);
    // an ordinal cannot refer to different scopes or different retained event tuples
    if (scope === undefined || ordinal > scope.latest || ordinal >= state.nextOrdinal || earlier !== undefined
        && (earlier.scopeId !== scopeId || eventHash !== undefined && earlier.eventHash !== undefined && eventHash !== earlier.eventHash)) throw new NotificationLifecycleError('unavailable');
    ordinals.set(ordinal, { scopeId, eventHash: eventHash ?? earlier?.eventHash });
  };
  // a restored frontier must come from an actually reserved ordinal
  for (const scope of state.scopes) {
    // reject conflicting watermark and retirement fields
    if (scope.acknowledgedThrough > scope.latest || scope.retirement !== undefined && !scope.retired) throw new NotificationLifecycleError('unavailable');
    add(scope.id, scope.latest, scope.latestEvent);
    // reserve the same scope's historical acknowledgement even without an exact event
    if (scope.acknowledgedThrough > 0) add(scope.id, scope.acknowledgedThrough);
  }
  // a provider selector must map to one exact issued identity
  for (const job of state.jobs) {
    // validate provider identity and its checkpoint ordering
    if (job.notificationId !== joinId(state.installationId, job.scopeId, job.ordinal)
        || job.lateAttemptedAt !== undefined && job.acknowledgedAt === undefined
        || job.lateCompletedAt !== undefined && (job.lateAttemptedAt === undefined || job.latestRecovery !== 'accepted')) throw new NotificationLifecycleError('unavailable');
    add(job.scopeId, job.ordinal);
  }
  // a legacy selector must match its own immutable event tuple
  for (const row of state.legacy) {
    // never publish a competing display mapping
    if (row.id !== eventDigest(row.identity)) throw new NotificationLifecycleError('unavailable');
    add(row.scopeId, row.ordinal, row.id);
  }
  return state;
}

// validate the full server-issued focus cursor without coercion
export const notificationCursor = (value: unknown): NotificationCursor | undefined => cursorSchema.safeParse(value).data;

// validate one bounded content-free browser inventory batch
export const notificationInventory = (value: unknown): NotificationInventoryIdentity[] | undefined => z.array(exactSchema).max(100).safeParse(value).data;

// keep lifecycle failures independent of agent execution and provider errors
export class NotificationLifecycleError extends Error {
  // expose fixed codes only
  constructor(readonly code: 'unavailable' | 'capacity' | 'invalid' | 'conflict') { super(`notification_lifecycle_${code}`); }
}

// own durable agent receipts and original join dismissal identities
export class NotificationLifecycle {
  private state: Stored;
  private fault: 'unavailable' | 'capacity' | undefined;
  private closed = false;
  private readonly boot = randomUUID();
  private readonly hostBoot?: string;
  private readonly now: () => number;
  private readonly scopeLimit: number;
  private readonly jobLimit: number;
  private readonly legacyLimit: number;
  private readonly byteLimit: number;
  private readonly inFlight = new Map<string, Promise<PushDeliveryOutcome>>();
  private fallbackLifetimes = new Map<string, { location: string; owner: string }>();
  private readonly fallbackObservations = new WeakMap<LifecycleAgent, string>();
  private observedOwners = new Map<string, { owner: string; stale: boolean }>();
  private observation = -1;
  private dismiss?: (target: JoinNotificationTarget) => Promise<PushDeliveryOutcome>;
  private timer?: ReturnType<typeof setTimeout>;
  private draining = false;

  // restore bounded private state before any producer can publish a frontier
  constructor(private readonly file: string | null = process.env.RAC_NOTIFICATION_LIFECYCLE_FILE ?? join(dirname(process.env.RAC_PUSH_SUBSCRIPTIONS_FILE ?? '.data/push-subscriptions.json'), 'notification-lifecycle.json'), options: LifecycleOptions = {}) {
    this.now = options.now ?? Date.now;
    this.scopeLimit = Math.min(options.scopeLimit ?? 4096, 4096);
    this.jobLimit = Math.min(options.jobLimit ?? 4096, 4096);
    this.legacyLimit = Math.min(options.legacyLimit ?? 4096, 4096);
    this.byteLimit = Math.min(options.byteLimit ?? maximumStoreBytes, maximumStoreBytes);
    this.state = { schemaVersion: 1, installationId: randomUUID(), proofKey: randomBytes(32).toString('hex'), nextOrdinal: 1, scopes: [], legacy: [], jobs: [], forgotten: 0 };
    let hostBoot = options.hostBoot;
    // retain boot authority only when linux supplies an exact boot id
    if (hostBoot === undefined) {
      try {
        const bootId = readFileSync(join(process.env.RAC_HOST_PROC ?? '/proc', 'sys/kernel/random/boot_id'), 'utf8').trim();
        // use only an exact kernel boot identifier
        if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(bootId)) hostBoot = bootId;
      } catch { /* missing host proof stays process-local */ }
    }
    this.hostBoot = hostBoot;
    try {
      const bytes = file === null ? undefined : readRetainedStore(file, this.byteLimit);
      // corrupt retained bytes never silently become a new installation
      if (bytes === undefined) this.persist(this.state);
      else this.state = readState(bytes);
    } catch {
      this.fault = 'unavailable';
      console.warn('[notifications] lifecycle storage unavailable');
    }
  }

  // report readiness without exposing private signing material
  get available(): boolean { return !this.closed && this.fault !== 'unavailable'; }

  // bind recovery to the existing fixed join adapter
  useJoinDismissal(dismiss: (target: JoinNotificationTarget) => Promise<PushDeliveryOutcome>): void {
    this.dismiss = dismiss;
    this.wake();
  }

  // ordinary snapshots may prove physical birth independently of producer ordering
  private provenOwner(agent: LifecycleAgent): string | undefined {
    const evidence = agent[notificationOwner]?.local === true ? undefined : agent[notificationOwner]?.key;
    // structured recovery selections also change on controller reattach and thread resets
    if (agent.transport === 'structured') return evidence === undefined ? undefined : digest(JSON.stringify(['structured', agent.id, evidence]));
    const process = evidence ?? agent.recoveryProcessKey;
    return process === undefined ? undefined : digest(JSON.stringify(['tmux', this.hostBoot ?? this.boot, physicalPane(agent) ?? agent.id, agent.kind, process]));
  }

  // unknown process births remain scoped to one console and one exact holder selection
  private localOwner(agent: LifecycleAgent): string | undefined {
    const ownership = agent[notificationOwner];
    return ownership?.local === true ? digest(JSON.stringify([this.boot, agent.id, ownership.key])) : undefined;
  }

  // compare a captured physical owner without granting it fresh producer authority
  ownerIdentity(agent: LifecycleAgent): string | undefined {
    return this.provenOwner(agent) ?? this.localOwner(agent) ?? this.fallbackObservations.get(agent);
  }

  // require a matching latest observation and a scope that is still eligible
  currentOwner(agent: LifecycleAgent): string | undefined {
    const owner = this.ownerIdentity(agent);
    const observation = this.observedOwners.get(agent.id);
    return owner !== undefined && observation?.owner === owner && observation.stale === (agent.stale === true)
      && !this.state.scopes.some(scope => scope.owner === owner && scope.retired) ? owner : undefined;
  }

  // update producer authority from current discovery before any producer can reserve
  observe(agents: readonly Agent[], physical?: NotificationPaneCensus): void {
    const order = physical?.observation;
    // a superseded discovery scan cannot restore its producers or absence evidence
    if (this.closed || order !== undefined && order <= this.observation) return;
    // injected snapshots can omit the production discovery sequence
    if (order !== undefined) this.observation = order;
    const owners = new Map<string, { owner: string; stale: boolean }>();
    const fallback = new Map<string, { location: string; owner: string }>();
    const strong = new Map<string, Agent>();
    const replacements = new Map<string, string>();
    // stage the observed owner and its physical address
    for (const agent of agents) {
      // the current dashboard lists healthy rows ahead of last-known outage rows
      if (owners.has(agent.id)) continue;
      const stale = agent.stale === true;
      const pane = physicalPane(agent);
      const socket = agent.pane?.socketFingerprint;
      const proof = this.provenOwner(agent);
      // scope absence is usable even when another socket's inventory failed
      if (stale && socket !== undefined && (physical?.endedSockets?.has(socket) === true
          || physical?.sockets.has(socket) === true && pane !== undefined && !physical.panes.has(pane))) continue;
      // unproved snapshots can stay current only within one uninterrupted observed lifetime
      if (proof === undefined) {
        const local = this.localOwner(agent);
        // a durable holder selection without pid evidence can match fresh local projections
        if (local !== undefined) { owners.set(agent.id, { owner: local, stale }); continue; }
        const location = JSON.stringify([agent.transport, agent.kind, pane]);
        const previous = this.fallbackLifetimes.get(agent.id);
        const owner = previous?.location === location ? previous.owner : digest(`${this.boot}:${randomUUID()}`);
        fallback.set(agent.id, { location, owner });
        // a previously captured weak observation must never be rebound to a successor
        if (!this.fallbackObservations.has(agent)) this.fallbackObservations.set(agent, owner);
        owners.set(agent.id, { owner, stale });
        continue;
      }
      // a retained disconnect row has no power to replace or reactivate an owner
      if (stale) { owners.set(agent.id, { owner: proof, stale }); continue; }
      strong.set(proof, agent);
      // an exact ended holder cannot reserve new alerts
      if (agent[notificationOwner]?.ended !== true) owners.set(agent.id, { owner: proof, stale });
      const address = agent.transport === 'structured' ? `structured:${agent.id}` : pane;
      // only a recognized physical address can prove replacement
      if (address !== undefined) replacements.set(address, proof);
    }
    this.observedOwners = owners;
    this.fallbackLifetimes = fallback;
    // invalid storage stays untouched even when discovery has positive observations
    if (!this.available) return;
    const updates = new Map<string, Partial<Scope>>();
    // resolve each retained scope with evidence from this exact observation
    for (const scope of this.state.scopes) {
      // v1 records lack a durable witness for their original process or holder
      const live = scope.ownerVersion === 2 ? strong.get(scope.owner) : undefined;
      const address = scope.transport === 'structured' ? `structured:${scope.agentId}` : scope.paneKey;
      const successor = address === undefined ? undefined : replacements.get(address);
      const update: Partial<Scope> = {};
      let retirement = scope.retirement;
      // physical replacement, witnessed owner exit, socket exit and host boot are terminal
      if (retirement === undefined || retirement === 'pane-absent') {
        // a witnessed exit applies only to the matching physical owner
        if (live?.[notificationOwner]?.ended === true) retirement = 'owner-ended';
        else if (live !== undefined) retirement = undefined;
        else if (scope.hostBoot !== undefined && this.hostBoot !== undefined && scope.hostBoot !== this.hostBoot) retirement = 'boot-ended';
        else if (scope.socketFingerprint !== undefined && physical?.endedSockets?.has(scope.socketFingerprint) === true) retirement = 'socket-ended';
        else if (scope.ownerVersion === 2 && scope.birthProven && successor !== undefined) retirement = 'replaced';
        else if (scope.paneKey !== undefined && scope.socketFingerprint !== undefined && physical?.sockets.has(scope.socketFingerprint) === true && !physical.panes.has(scope.paneKey)) retirement = 'pane-absent';
      }
      // retain unverified v1 flags until a fresh observation proves their meaning
      const retired = retirement !== undefined || scope.retirement === undefined && scope.retired && live === undefined;
      // do not overwrite retained state without a changed conclusion
      if (scope.retirement !== retirement || scope.retired !== retired) {
        update.retirement = retirement;
        update.retired = retired;
      }
      // avoid repeated durable writes when this observation supplied no new evidence
      if (Object.keys(update).length !== 0) updates.set(scope.id, update);
    }
    // publish retirement before delivering through this observation
    if (updates.size !== 0) this.change(state => {
      // apply the decisions from a single consistent discovery inventory
      for (const scope of state.scopes) { Object.assign(scope, updates.get(scope.id)); }
    });
  }

  // sign an actually reserved frontier without retaining every historical turn
  private cursor(scope: Scope, ordinal = scope.latest, eventHash = scope.latestEvent): NotificationCursor {
    const identity = `${this.state.installationId}:${scope.id}:${ordinal}:${eventHash}`;
    return { installationId: this.state.installationId, scopeId: scope.id, ordinal, eventHash, proof: createHmac('sha256', this.state.proofKey).update(identity).digest('base64url') };
  }

  // reject forged ordinals and receipts from another installation or lifetime
  private valid(cursor: NotificationCursor): Scope | undefined {
    // parse before constructing signing input
    if (!notificationCursor(cursor) || cursor.installationId !== this.state.installationId) return undefined;
    const scope = this.state.scopes.find(row => row.id === cursor.scopeId);
    // unknown and future frontiers have no authority
    if (scope === undefined || cursor.ordinal > scope.latest) return undefined;
    const expected = this.cursor(scope, cursor.ordinal, cursor.eventHash).proof;
    return timingSafeEqual(Buffer.from(expected), Buffer.from(cursor.proof)) ? scope : undefined;
  }

  // expose only a committed frontier for this proven lifetime
  frontier(agent: LifecycleAgent): NotificationCursor | undefined {
    const owner = this.currentOwner(agent);
    const scope = this.state.scopes.find(row => row.owner === owner);
    return this.available && scope !== undefined ? this.cursor(scope) : undefined;
  }

  // commit identity before publishing a dashboard event or admitting delivery
  reserve(agent: LifecycleAgent, event: NotificationEvent): NotificationEvent | undefined {
    const owner = this.currentOwner(agent);
    // reject stale producers and tuples that cannot be displayed or reconciled
    if (owner === undefined || agent.id !== event.agentId || !issuableEvent.safeParse(event).success) return undefined;
    try {
      const scopeId = this.change(state => {
        let scope = state.scopes.find(row => row.owner === owner);
        // allocate one bounded lifetime rather than one permanent browser row per event
        if (scope === undefined) {
          // preserve headroom for acknowledgement and explicit recovery
          if (state.scopes.length >= this.scopeLimit) throw new NotificationLifecycleError('capacity');
          scope = { id: randomUUID(), owner, ownerVersion: 2, agentId: agent.id, transport: agent.transport ?? 'tmux',
            paneKey: physicalPane(agent), socketFingerprint: agent.pane?.socketFingerprint, hostBoot: agent.transport === 'structured' ? undefined : this.hostBoot,
            birthProven: this.provenOwner(agent) !== undefined, latest: 0, latestEvent: eventDigest(event), acknowledgedThrough: 0, retired: false };
          state.scopes.push(scope);
        }
        // prevent ordinal overflow rather than reusing an old identity
        if (!Number.isSafeInteger(state.nextOrdinal + 1)) throw new NotificationLifecycleError('capacity');
        scope.latest = state.nextOrdinal++;
        scope.latestEvent = eventDigest(event);
        scope.issuedAt = event.generatedAt;
        scope.eventKind = event.kind;
        return scope.id;
      }, true);
      return { ...event, cursor: this.cursor(this.state.scopes.find(row => row.id === scopeId)!) };
    } catch { return undefined; }
  }

  // persist agent acknowledgement without resolving its outstanding question
  acknowledge(agent: LifecycleAgent, cursor: NotificationCursor): boolean {
    const scope = this.valid(cursor);
    // a removed or replaced target never grants broad dismissal authority
    if (!this.available || scope === undefined || scope.owner !== this.currentOwner(agent)) return false;
    this.change(state => {
      const current = state.scopes.find(row => row.id === scope.id)!;
      current.acknowledgedThrough = Math.max(current.acknowledgedThrough, cursor.ordinal);
      // retain exact join intents before starting any external dismissal
      for (const job of state.jobs) {
        if (job.scopeId === scope.id && job.ordinal <= cursor.ordinal && job.acknowledgedAt === undefined) { job.acknowledgedAt = this.now(); job.nextAttemptAt = 0; }
      }
    });
    this.wake();
    return true;
  }

  // check committed authority at every provider attempt rather than only router entry
  async beforeBrowser(message: PushMessage): Promise<boolean> {
    return this.allows(message);
  }

  // check admission synchronously at the actual provider call boundary
  allows(message: PushMessage): boolean {
    const cursor = 'cursor' in message ? message.cursor : undefined;
    // unowned global notices retain their existing lifecycle
    if (cursor === undefined) return !('agentId' in message || ['question', 'finished'].includes(message.kind));
    const scope = this.valid(cursor);
    return this.available && scope !== undefined && !scope.retired && 'eventId' in message && cursor.eventHash === eventDigest(message as NotificationEvent) && cursor.ordinal > scope.acknowledgedThrough;
  }

  // retain exact identities only when an older browser actually receives them
  trackLegacy(message: PushMessage): boolean {
    const cursor = 'cursor' in message ? message.cursor : undefined;
    // global and unversioned messages have no exact agent inventory contract
    if (cursor === undefined) return true;
    // older workers receive extended kinds as loose alerts with no reconcilable tuple
    if (message.kind !== 'question' && message.kind !== 'finished') return true;
    const scope = this.valid(cursor);
    // an invalid cursor must not acquire a legacy receipt mapping
    if (scope === undefined || !('eventId' in message) || !this.allows(message)) return false;
    const projected = this.exact(message);
    const validated = emittedIdentity.safeParse(projected);
    // the retained cursorless projection must pass the current wire grammar before a write
    if (!validated.success || !positive.safeParse(message.generatedAt).success) return false;
    const identity = validated.data;
    const id = eventDigest(identity);
    // repeated fanout attempts share only the same exact issuance mapping
    const previous = this.state.legacy.find(row => row.id === id);
    if (previous !== undefined) return previous.scopeId === scope.id && previous.ordinal === cursor.ordinal;
    try {
      this.change(state => {
        // preserve existing opportunities to reconcile when admission reaches capacity
        if (state.legacy.length >= this.legacyLimit) throw new NotificationLifecycleError('capacity');
        state.legacy.push({ id, scopeId: scope.id, ordinal: cursor.ordinal, identity, issuedAt: message.generatedAt });
      }, true);
      return true;
    } catch { return false; }
  }

  // preserve the exact worker tuple while dropping presentation fields
  private exact(value: NotificationInventoryIdentity): Stored['legacy'][number]['identity'] {
    return { displayTag: value.displayTag, eventId: value.eventId, eventEpoch: value.eventEpoch, eventSequence: value.eventSequence, entityId: value.entityId, kind: value.kind };
  }

  // look up a single exact legacy event across its compatible worker display tags
  private legacyEntry(entry: NotificationInventoryIdentity): Stored['legacy'][number] | undefined {
    // a cursor-bearing display must use its issuance proof
    if (entry.cursor !== undefined) return undefined;
    const id = eventDigest(entry);
    return this.state.legacy.find(row => row.id === id);
  }

  // require exact event evidence before returning closure or a committed frontier
  private inventoryScope(entry: NotificationInventoryIdentity): { scope: Scope; ordinal: number } | undefined {
    // a new worker proves the precise issued event attached to its display
    if (entry.cursor !== undefined) {
      const scope = entry.cursor.eventHash === eventDigest(entry) ? this.valid(entry.cursor) : undefined;
      return scope === undefined ? undefined : { scope, ordinal: entry.cursor.ordinal };
    }
    const legacy = this.legacyEntry(entry);
    const scope = legacy === undefined ? undefined : this.state.scopes.find(row => row.id === legacy.scopeId);
    return scope === undefined || legacy === undefined ? undefined : { scope, ordinal: legacy.ordinal };
  }

  // answer only the caller's bounded content-free local inventory
  reconcile(entries: readonly NotificationInventoryIdentity[]): NotificationInventoryIdentity[] {
    // unavailable state never fabricates acknowledgement proof
    if (!this.available) throw new NotificationLifecycleError('unavailable');
    return entries.filter(entry => {
      const proof = this.inventoryScope(entry);
      return proof !== undefined && proof.ordinal <= proof.scope.acknowledgedThrough;
    });
  }

  // distinguish known ledger events from untracked legacy-worker displays
  trackedLegacy(entries: readonly NotificationInventoryIdentity[]): NotificationInventoryIdentity[] {
    // unavailable state cannot classify worker displays
    if (!this.available) throw new NotificationLifecycleError('unavailable');
    return entries.filter(entry => this.legacyEntry(entry) !== undefined);
  }

  // separate the committed acknowledgement ordinal from the proof of event issuance
  private receipt(scope: Scope): NotificationAcknowledgementFrontier {
    return { installationId: this.state.installationId, scopeId: scope.id, acknowledgedThrough: scope.acknowledgedThrough };
  }

  // return the actual committed frontier even when the focusing worker's tray is empty
  committedFrontier(cursor: NotificationCursor): NotificationAcknowledgementFrontier | undefined {
    const scope = this.valid(cursor);
    return this.available && scope !== undefined && cursor.ordinal <= scope.acknowledgedThrough ? this.receipt(scope) : undefined;
  }

  // disclose only frontiers proved by exact entries in this inventory
  committedFrontiers(entries: readonly NotificationInventoryIdentity[]): NotificationAcknowledgementFrontier[] {
    // committed receipts require restored, validated storage
    if (!this.available) throw new NotificationLifecycleError('unavailable');
    const frontiers = new Map<string, NotificationAcknowledgementFrontier>();
    // several displayed ordinals can attest to the same scope
    for (const entry of entries) {
      const scope = this.inventoryScope(entry)?.scope;
      // a valid display never implies that any focus has committed
      if (scope !== undefined && scope.acknowledgedThrough > 0) frontiers.set(scope.id, this.receipt(scope));
    }
    return [...frontiers.values()];
  }

  // retain original join recipients and serialize local send-before-dismiss ordering
  async deliverJoin(message: PushMessage, route: JoinNotificationRoute, send: (notificationId: string) => Promise<PushDeliveryOutcome>): Promise<PushDeliveryOutcome> {
    const cursor = 'cursor' in message ? message.cursor : undefined;
    // unrelated global producers do not create permanent cancellation records
    if (cursor === undefined) {
      if ('agentId' in message || ['question', 'finished'].includes(message.kind)) return { outcome: 'not-sent', attempted: false };
      return await send(`rac-${randomUUID()}`);
    }
    // prior focus can retire work still waiting for a provider slot
    if (!this.allows(message)) return { outcome: 'not-sent', attempted: false };
    const notificationId = joinId(cursor.installationId, cursor.scopeId, cursor.ordinal);
    try {
      this.change(state => {
        // a duplicate observer must never replay an original provider attempt
        if (state.jobs.some(job => job.notificationId === notificationId)) throw new NotificationLifecycleError('conflict');
        // preserve capacity for dismissal of existing records
        if (state.jobs.length >= this.jobLimit) throw new NotificationLifecycleError('capacity');
        const context = 'generatedAt' in message ? { issuedAt: message.generatedAt, eventKind: message.kind as NotificationEvent['kind'] } : {};
        state.jobs.push({ notificationId, scopeId: cursor.scopeId, ordinal: cursor.ordinal, ...route, ...context, deviceIds: [...route.deviceIds], outcome: 'ambiguous', createdAt: this.now(), attempts: 0, nextAttemptAt: 0 });
      }, true);
    } catch { return { outcome: 'not-sent', attempted: false }; }
    // start synchronously after admission before allowing a later focus to dispatch dismissal
    let work: Promise<PushDeliveryOutcome>;
    try { work = send(notificationId); } catch { work = Promise.resolve({ outcome: 'ambiguous', attempted: true }); }
    this.inFlight.set(notificationId, work);
    let result: PushDeliveryOutcome;
    try { result = await work; } catch { result = { outcome: 'ambiguous', attempted: true }; }
    try {
      this.change(state => {
        const job = state.jobs.find(row => row.notificationId === notificationId);
        // explicit recovery cannot erase an actively admitted job
        if (job === undefined) return;
        // remove only an original that was definitely never attempted
        if (result.outcome === 'not-sent' && result.attempted === false) state.jobs = state.jobs.filter(row => row !== job);
        else {
          job.outcome = result.outcome === 'accepted' ? 'accepted' : 'ambiguous';
          job.settledAt = this.now();
        }
      });
    } catch { /* interrupted settlement remains durably ambiguous */ }
    this.inFlight.delete(notificationId);
    this.wake();
    return result;
  }

  // expose redacted recovery state without credentials or notification content
  health(offset = 0): { available: boolean; error?: string; nextCursor?: number; counts: { scopes: number; legacy: number; join: number; bytes: number; forgotten: number }; entries: RecoveryRow[] } {
    const current = new Set([...this.observedOwners.values()].filter(owner => !owner.stale).map(owner => owner.owner));
    const inactive = new Map(this.state.scopes.filter(scope => scope.retired || !current.has(scope.owner)).map(scope => [scope.id, scope]));
    const now = this.now();
    const entries = [
      ...[...inactive.values()].map(scope => {
        const retired = provenRetirement(scope) !== undefined;
        return recoveryRow(`scope:${scope.id}`, 'scope', retired ? 'retired acknowledgement history' : 'owner retirement unverified', retired, scope);
      }),
      ...this.state.legacy.flatMap(entry => {
        const scope = inactive.get(entry.scopeId);
        const retired = provenRetirement(scope) !== undefined;
        return scope === undefined ? [] : [recoveryRow(`legacy:${entry.id}`, 'legacy', retired ? 'retired legacy history' : 'legacy owner retirement unverified', retired, { issuedAt: entry.issuedAt, eventKind: entry.identity.kind })];
      }),
      ...this.state.jobs.map(job => recoveryRow(`join:${job.notificationId}`, 'join', joinRecoveryState(job, now), provenRetirement(inactive.get(job.scopeId)) !== undefined, job))
    ];
    return {
      available: this.available,
      ...(this.fault === undefined ? {} : { error: `notification_lifecycle_${this.fault}` }),
      counts: { scopes: this.state.scopes.length, legacy: this.state.legacy.length, join: this.state.jobs.length, bytes: Buffer.byteLength(JSON.stringify(this.state)), forgotten: this.state.forgotten },
      entries: entries.slice(offset, offset + 100),
      ...(offset + 100 < entries.length ? { nextCursor: offset + 100 } : {})
    };
  }

  // a settings refresh may submit the same complete observation as ordinary producers
  retireAbsent(agents: readonly Agent[], complete: boolean, physical?: NotificationPaneCensus): void {
    // absence from a failed scan cannot retire an owner
    if (complete) this.observe(agents, physical);
  }

  // apply only frozen exact recovery targets after caller authorization and retirement checks
  recover(action: 'retry' | 'retire' | 'forget', ids: readonly string[], confirmation?: string, degradedEndedSockets?: ReadonlySet<string>): void {
    // forgetting state cannot be mistaken for proving native notification closure
    if (action === 'forget' && confirmation !== 'forget-selected-notifications') throw new NotificationLifecycleError('invalid');
    this.change(state => {
      const dependentScopes = new Set([...state.jobs, ...state.legacy].map(row => row.scopeId));
      // a degraded census grants deletion only for this scope's independently ended socket
      const canForget = (scope: Scope | undefined): boolean => scope !== undefined && provenRetirement(scope) !== undefined && (degradedEndedSockets === undefined
        || scope.socketFingerprint !== undefined && degradedEndedSockets.has(scope.socketFingerprint));
      // apply the frozen selection atomically without implicit dependent deletion
      for (const id of ids) {
        const job = state.jobs.find(row => `join:${row.notificationId}` === id);
        const scope = state.scopes.find(row => `scope:${row.id}` === id);
        const legacy = state.legacy.find(row => `legacy:${row.id}` === id);
        // stale or unknown selections never widen into bulk mutation
        if (job === undefined && scope === undefined && legacy === undefined) throw new NotificationLifecycleError('conflict');
        // join recovery has its own stable provider target
        if (job !== undefined) {
          // the target must settle before an operator can replace its local request state
          if (this.inFlight.has(job.notificationId)) throw new NotificationLifecycleError('conflict');
          // forget only this provider record
          if (action === 'forget') { state.jobs = state.jobs.filter(row => row !== job); state.forgotten += 1; }
          else {
            // only previously requested dismissal can be retried
            if (action === 'retry' && job.acknowledgedAt === undefined) throw new NotificationLifecycleError('conflict');
            job.acknowledgedAt ??= this.now();
            job.retryRequestedAt = this.now();
            job.nextAttemptAt = 0;
            job.attempts = 0;
            delete job.lateAttemptedAt;
            delete job.lateCompletedAt;
            delete job.latestRecovery;
            delete job.routeUnavailable;
          }
        // a scope can be removed only after its independently selectable rows are gone
        } else if (scope !== undefined) {
          // require exact positive retirement and no dependent records
          if (action !== 'forget' || !canForget(scope) || dependentScopes.has(scope.id)) throw new NotificationLifecycleError('conflict');
          state.scopes = state.scopes.filter(row => row !== scope); state.forgotten += 1;
        // an exact legacy row remains independently forgettable after its owner retires
        } else if (legacy !== undefined) {
          // preserve mappings whose original owner may still be live
          if (action !== 'forget' || !canForget(state.scopes.find(row => row.id === legacy.scopeId))) throw new NotificationLifecycleError('conflict');
          state.legacy = state.legacy.filter(row => row !== legacy); state.forgotten += 1;
        }
      }
    });
    this.wake();
  }

  // schedule bounded idempotent cancellation recovery without replaying original alerts
  private wake(): void {
    // only schedule work with both durable state and an available adapter
    if (this.closed || this.dismiss === undefined || this.draining || !this.available) return;
    // recompute the deadline when focus, provider settlement or manual retry changes eligibility
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const now = this.now();
    let next = Infinity;
    // count only work eligible for an automatic attempt or safe local compaction
    for (const job of this.state.jobs) {
      // provider settlement will wake the scheduler for in-flight originals
      if (!this.inFlight.has(job.notificationId)) next = Math.min(next, this.compactable(job) ? now : nextRecovery(job, now) ?? Infinity);
    }
    // a retained uncertain result requires explicit action after its bounded policy ends
    if (next === Infinity) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.drain(); }, Math.min(retryLifetimeMs, Math.max(25, next - now)));
    this.timer.unref?.();
  }

  // keep explicit single-record dismissals until a focus receipt also fences their originals
  private compactable(job: Job): boolean {
    return job.lateCompletedAt !== undefined && this.state.scopes.some(scope => scope.id === job.scopeId && job.ordinal <= scope.acknowledgedThrough);
  }

  // settle one original provider id at a time with finite automatic retry
  async drain(): Promise<void> {
    // serialize recovery even when a manual drain overlaps the owned timer
    if (this.draining || this.closed || !this.available || this.dismiss === undefined) return;
    // an explicit drain takes ownership of the scheduled pass
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.draining = true;
    let reschedule = true;
    try {
      const now = this.now();
      const due = this.state.jobs.filter(job => !this.inFlight.has(job.notificationId) && (nextRecovery(job, now) ?? Infinity) <= now).slice(0, 2);
      // the accepted final requests are the only records this policy can compact
      for (const selected of due) {
        const current = this.state.jobs.find(job => job.notificationId === selected.notificationId);
        // a prior awaited request may have allowed exact recovery to remove this selection
        const attemptAt = this.now();
        if (current === undefined || current.acknowledgedAt !== selected.acknowledgedAt || current.retryRequestedAt !== selected.retryRequestedAt
            || current.attempts !== selected.attempts || (nextRecovery(current, attemptAt) ?? Infinity) > attemptAt || this.inFlight.has(current.notificationId)) continue;
        const final = attemptAt >= lateAfter(current);
        const target = { notificationId: current.notificationId, generation: current.generation, group: current.group, deviceIds: [...current.deviceIds] };
        // retain a bounded uncertain attempt before granting any provider side effect
        this.change(state => {
          const job = state.jobs.find(row => row.notificationId === current.notificationId)!;
          job.attempts += 1;
          job.latestRecovery = 'ambiguous';
          delete job.routeUnavailable;
          job.nextAttemptAt = job.attempts >= 2 ? lateAfter(job) : Math.min(attemptAt + 30_000, lateAfter(job));
          // a crash at the final call requires exact manual recovery
          if (final) job.lateAttemptedAt = attemptAt;
        });
        let result: PushDeliveryOutcome;
        // exact recovery selections cannot forget a provider effect still in flight
        const request = Promise.resolve().then(async () => await this.dismiss!(target));
        this.inFlight.set(selected.notificationId, request);
        try { result = await request; } catch { result = { outcome: 'ambiguous', attempted: true }; }
        finally { this.inFlight.delete(selected.notificationId); }
        // close stops new recovery work but preserves conservative unsettled identities
        if (this.closed) break;
        this.change(state => {
          const job = state.jobs.find(row => row.notificationId === selected.notificationId)!;
          job.latestRecovery = result.outcome === 'accepted' ? 'accepted' : result.outcome === 'not-sent' && result.attempted === false ? 'route-unavailable' : 'ambiguous';
          // remember what join accepted without treating an earlier acceptance as policy completion
          if (result.outcome === 'accepted') {
            job.dismissedAt ??= this.now();
            job.nextAttemptAt = lateAfter(job);
            // only an accepted final request completes the bounded policy
            if (final) job.lateCompletedAt = this.now();
          }
        });
      }
      // compact only the final acceptances persisted independently of the latest batch
      if (this.state.jobs.some(job => this.compactable(job))) this.change(state => { state.jobs = state.jobs.filter(job => !this.compactable(job)); });
    } catch { /* wait for storage or operator progress instead of retrying writes in a loop */ reschedule = false; }
    finally {
      this.draining = false;
      // a failed write must not spin on the same already-due record
      if (reschedule) this.wake();
    }
  }

  // apply one atomic snapshot with reserved acknowledgement and recovery headroom
  private change<T>(mutate: (state: Stored) => T, admission = false): T {
    if (!this.available) throw new NotificationLifecycleError('unavailable');
    const next = structuredClone(this.state);
    let result: T;
    try { result = mutate(next); }
    catch (error) {
      // bounded admission faults remain recoverable by existing acknowledgements
      if (error instanceof NotificationLifecycleError && error.code === 'capacity') this.fault = 'capacity';
      throw error;
    }
    const bytes = Buffer.byteLength(JSON.stringify(next));
    const headroom = Math.min(512 * 1024, Math.floor(this.byteLimit / 4));
    if (bytes > this.byteLimit - (admission ? headroom : 0)) { this.fault = 'capacity'; throw new NotificationLifecycleError('capacity'); }
    try { this.persist(next); } catch { this.fault = 'unavailable'; throw new NotificationLifecycleError('unavailable'); }
    this.state = next;
    this.fault = next.scopes.length >= this.scopeLimit || next.jobs.length >= this.jobLimit || next.legacy.length >= this.legacyLimit || bytes > this.byteLimit - headroom ? 'capacity' : undefined;
    return result;
  }

  // atomically publish only owner-readable state before granting external effects
  private persist(state: Stored): void {
    if (this.file === null) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, 'wx', 0o600);
      writeFileSync(descriptor, JSON.stringify(state)); fsyncSync(descriptor);
      closeSync(descriptor); descriptor = undefined;
      renameSync(temporary, this.file);
      // persist the renamed directory entry as well as the private file contents
      const directory = openSync(dirname(this.file), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      try { unlinkSync(temporary); } catch { /* preserve the original publication error */ }
      throw error;
    }
  }

  // stop owned deadlines without discarding durable cancellation intents
  close(): void {
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
