import type { NotificationAcknowledgementFrontier, NotificationCursor, NotificationEvent, NotificationState } from '../../server/src/notification-events.js';
import { recordNotificationJournal } from './notification-journal.js';

type NotificationWorkerOutcome = 'displayed' | 'duplicate' | 'stale' | 'muted' | 'not-found' | 'closed' | 'retained' | 'listed' | 'unavailable' | 'invalid' | 'capable';
type NotificationWorkerAck = {
  protocolVersion: 1;
  requestId: string;
  outcome: NotificationWorkerOutcome;
  audibleClaim: boolean;
  eventId?: string;
  eventEpoch?: string;
  eventSequence?: number;
  displayTag?: string;
  snapshotToken?: string;
  entries?: NotificationInventoryEntry[];
  nextCursor?: string;
  systemUpdateProtocol?: number;
  agentNotificationProtocol?: number;
  agentReconciliationProtocol?: number;
};
type ExactNotificationEntry = Pick<NotificationEvent, 'displayTag' | 'eventId' | 'eventEpoch' | 'eventSequence'>;
type NotificationIdentity = Pick<NotificationEvent, 'entityId' | 'eventId' | 'eventEpoch' | 'eventSequence'>;
type NotificationInventoryEntry = ExactNotificationEntry & Pick<NotificationEvent, 'entityId' | 'kind' | 'cursor'>;
export type CapturedNotificationInventory = { entries: readonly NotificationInventoryEntry[]; after?: string; through?: string };
type NotificationWorkerTarget = { worker: ServiceWorker; mode: 'legacy' | 'cursor' | 'frontier' };
type SnapshotAgent = {
  id: string;
  attention?: 'working' | 'finished' | 'question';
  structured?: { resyncing?: true };
  hasMessageQuestion?: true;
  unread?: boolean;
  completionId?: string;
  notificationEvent?: NotificationEvent;
  notificationState?: NotificationState;
};
type SnapshotAgentState = SnapshotAgent & { event?: NotificationEvent; observedWorking?: NotificationState };
type WorkerDisplayedMessage = {
  type: 'rac-notification-displayed';
  protocolVersion: 1;
  eventId: string;
  eventEpoch: string;
  eventSequence: number;
  entityId: string;
  displayTag: string;
};

const protocolVersion = 1;
const acknowledgementTimeoutMs = 1_500;
const maximumBatchBytes = 65_536;
const noControls = /^[^\p{Cc}]+$/u;
const safeIdentifier = /^[A-Za-z0-9._:-]{1,128}$/u;
const cursorIdentifier = /^[A-Za-z0-9_-]{1,128}$/u;
const cursorProof = /^[A-Za-z0-9_-]{43}$/u;
const ownedKinds = new Set<NotificationEvent['kind']>(['question', 'finished', 'disconnected', 'schedule']);
const outcomes = new Set<NotificationWorkerOutcome>(['displayed', 'duplicate', 'stale', 'muted', 'not-found', 'closed', 'retained', 'listed', 'unavailable', 'invalid', 'capable']);
const previousAgents = new Map<string, SnapshotAgentState>();
const maximumLegacyEntries = 2_000;
const legacyCandidateLifetimeMs = 2 * 60 * 60 * 1000;
const obsoleteEvents = new Map<string, { entry: ExactNotificationEntry; expiresAt: number }>();
const inventoriedEvents = new Map<string, { event: NotificationInventoryEntry; provenLegacy: boolean; observedWorking?: NotificationState }>();
const pendingRequests = new Set<() => void>();
const knownWorkers = new WeakMap<ServiceWorker, NotificationWorkerTarget>();
let requestCounter = 0;
let latestSnapshotToken = '';
let inventorySequence = 0;
let inventoryCursor: string | undefined;

// keep opaque server frontier metadata intact across page and worker
const isNotificationCursor = (value: unknown): value is NotificationCursor => {
  // reject extra, incomplete, or oversized cursor fields
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 5) return false;
  const cursor = value as Partial<NotificationCursor>;
  return typeof cursor.installationId === 'string' && cursorIdentifier.test(cursor.installationId)
    && typeof cursor.scopeId === 'string' && cursorIdentifier.test(cursor.scopeId)
    && Number.isSafeInteger(cursor.ordinal) && (cursor.ordinal ?? 0) > 0
    && typeof cursor.eventHash === 'string' && cursorProof.test(cursor.eventHash)
    && typeof cursor.proof === 'string' && cursorProof.test(cursor.proof);
};

// accept only committed scope frontiers without presentation or device data
const isNotificationFrontier = (value: unknown): value is NotificationAcknowledgementFrontier => {
  // reject extra or malformed receipt fields
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const frontier = value as Partial<NotificationAcknowledgementFrontier>;
  return typeof frontier.installationId === 'string' && cursorIdentifier.test(frontier.installationId)
    && typeof frontier.scopeId === 'string' && cursorIdentifier.test(frontier.scopeId)
    && Number.isSafeInteger(frontier.acknowledgedThrough) && (frontier.acknowledgedThrough ?? 0) > 0;
};

// validate exact browser-side event metadata without importing node runtime code
const isBrowserNotificationEvent = (value: unknown): value is NotificationEvent => {
  // require one bounded event object
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Partial<NotificationEvent>;
  return event.schemaVersion === 1
    && typeof event.eventId === 'string' && safeIdentifier.test(event.eventId)
    && typeof event.eventEpoch === 'string' && event.eventEpoch.length >= 16 && event.eventEpoch.length <= 64 && noControls.test(event.eventEpoch)
    && Number.isSafeInteger(event.eventSequence) && (event.eventSequence ?? 0) > 0
    && typeof event.entityId === 'string' && event.entityId.length <= 256 && noControls.test(event.entityId)
    && Number.isSafeInteger(event.generatedAt) && (event.generatedAt ?? 0) > 0
    && event.kind !== undefined && ownedKinds.has(event.kind)
    && (Object.hasOwn(event, 'cursor') ? isNotificationCursor(event.cursor) : event.kind === 'question' || event.kind === 'finished')
    && typeof event.agentId === 'string' && event.agentId.length <= 256 && noControls.test(event.agentId)
    && typeof event.tag === 'string' && event.tag.length <= 256 && noControls.test(event.tag)
    && typeof event.displayTag === 'string' && event.displayTag.length <= 256 && noControls.test(event.displayTag)
    && typeof event.url === 'string' && event.url.startsWith('/') && !event.url.startsWith('//') && event.url.length <= 2_048 && noControls.test(event.url)
    && (event.worktreeId === undefined || typeof event.worktreeId === 'string' && event.worktreeId.length <= 512 && noControls.test(event.worktreeId));
};

// compare one exact event identity
const sameEvent = (left: NotificationIdentity | undefined, right: NotificationIdentity | undefined): boolean => left !== undefined && right !== undefined
  && left.entityId === right.entityId
  && left.eventId === right.eventId
  && left.eventEpoch === right.eventEpoch
  && left.eventSequence === right.eventSequence;

// derive one exact entry map key
const eventKey = (event: ExactNotificationEntry): string => `${event.displayTag}\n${event.eventId}\n${event.eventEpoch}\n${event.eventSequence}`;

// create one bounded request id
const nextRequestId = (): string => {
  requestCounter += 1;
  return `page-${Date.now().toString(36)}-${requestCounter.toString(36)}`;
};

// resolve one registration inside a bounded display budget
const boundedRegistration = async (timeoutMs: number): Promise<ServiceWorkerRegistration | undefined> => {
  // reject legacy surfaces without a registration container
  if (!('serviceWorker' in navigator)) return undefined;
  const lookup = typeof navigator.serviceWorker.getRegistration === 'function'
    ? navigator.serviceWorker.getRegistration()
    : navigator.serviceWorker.ready;
  return await new Promise(resolve => {
    let settled = false;
    const finish = (registration?: ServiceWorkerRegistration) => {
      // settle only the first lookup or timeout
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(registration);
    };
    const timer = window.setTimeout(() => finish(undefined), timeoutMs);
    void lookup.then(registration => finish(registration), () => finish(undefined));
  });
};

// accept only bounded protocol acknowledgements
const workerAck = (value: unknown, requestId: string, operation: unknown): NotificationWorkerAck | undefined => {
  // reject unknown or mismatched replies
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const ack = value as Partial<NotificationWorkerAck>;
  const allowed = new Set(['protocolVersion', 'requestId', 'outcome', 'audibleClaim', 'eventId', 'eventEpoch', 'eventSequence', 'displayTag', 'snapshotToken',
    ...(operation === 'inventory' ? ['entries', 'nextCursor'] : []),
    ...(operation === 'capabilities' ? ['systemUpdateProtocol', 'agentNotificationProtocol', 'agentReconciliationProtocol'] : [])
  ]);
  // reject content-bearing acknowledgement fields
  if (Object.keys(value).some(key => !allowed.has(key))) return undefined;
  // require the exact request boundary
  if (ack.protocolVersion !== protocolVersion || ack.requestId !== requestId || typeof ack.outcome !== 'string' || !outcomes.has(ack.outcome as NotificationWorkerOutcome) || typeof ack.audibleClaim !== 'boolean') return undefined;
  // validate optional exact identity fields
  if (ack.eventId !== undefined && (typeof ack.eventId !== 'string' || !safeIdentifier.test(ack.eventId))) return undefined;
  if (ack.eventEpoch !== undefined && (typeof ack.eventEpoch !== 'string' || ack.eventEpoch.length < 16 || ack.eventEpoch.length > 64 || !noControls.test(ack.eventEpoch))) return undefined;
  if (ack.eventSequence !== undefined && (!Number.isSafeInteger(ack.eventSequence) || ack.eventSequence <= 0)) return undefined;
  if (ack.displayTag !== undefined && (typeof ack.displayTag !== 'string' || ack.displayTag.length > 256 || !noControls.test(ack.displayTag))) return undefined;
  if (ack.snapshotToken !== undefined && (typeof ack.snapshotToken !== 'string' || ack.snapshotToken.length > 256 || !noControls.test(ack.snapshotToken))) return undefined;
  // bound inventory replies before accepting any nested identity
  if (operation === 'inventory') {
    try {
      // cyclic or oversized messages never acquire reconciliation authority
      if (new TextEncoder().encode(JSON.stringify(value)).byteLength > maximumBatchBytes) return undefined;
    } catch { return undefined; }
    if (ack.outcome === 'listed' && (ack.audibleClaim || !Array.isArray(ack.entries) || ack.entries.length > 100)) return undefined;
    // only an independently valid continuation may cross a quarantined entry
    if (ack.nextCursor !== undefined && !isInventoryContinuation(ack.nextCursor)) return undefined;
    if (ack.outcome !== 'listed' && (ack.entries !== undefined || ack.nextCursor !== undefined)) return undefined;
  }
  return ack as NotificationWorkerAck;
};

// keep inventory cursors inside the owned versioned namespace
const isInventoryTag = (value: unknown): value is string => typeof value === 'string' && value.length > 7 && value.length <= 256 && value.startsWith('rac-v1-') && noControls.test(value);

// accept the old worker's pagination token without treating it as an identity
const isInventoryContinuation = (value: unknown): value is string => typeof value === 'string' && value.length <= 256
  && value.startsWith('rac-v1-') && /^[^\u0000-\u001f\u007f]+$/u.test(value);

// accept only content-free exact worker inventory identities
const isInventoryEntry = (value: unknown): value is NotificationInventoryEntry => {
  // reject non-record and content-bearing entries
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Partial<NotificationInventoryEntry>;
  const keys = new Set(['displayTag', 'entityId', 'eventId', 'eventEpoch', 'eventSequence', 'kind', 'cursor']);
  return Object.keys(value).every(key => keys.has(key))
    && isInventoryTag(entry.displayTag)
    && typeof entry.entityId === 'string' && entry.entityId.length <= 256 && noControls.test(entry.entityId)
    && typeof entry.eventId === 'string' && safeIdentifier.test(entry.eventId)
    && typeof entry.eventEpoch === 'string' && entry.eventEpoch.length >= 16 && entry.eventEpoch.length <= 64 && noControls.test(entry.eventEpoch)
    && Number.isSafeInteger(entry.eventSequence) && (entry.eventSequence ?? 0) > 0
    && entry.kind !== undefined && ownedKinds.has(entry.kind)
    && (Object.hasOwn(entry, 'cursor') ? isNotificationCursor(entry.cursor) : entry.kind === 'question' || entry.kind === 'finished');
};

// quarantine malformed inventory without forwarding its identity
const inventoryPage = (ack: NotificationWorkerAck | undefined, cursor: string | undefined): NotificationInventoryEntry[] | undefined => {
  // require an envelope with independently valid continuation
  if (ack?.outcome !== 'listed' || ack.entries === undefined || ack.nextCursor !== undefined && cursor !== undefined && ack.nextCursor <= cursor) return undefined;
  const entries: NotificationInventoryEntry[] = [];
  let previous = cursor;
  // keep well-ordered exact identities from this bounded response
  for (const entry of ack.entries) {
    // invalid or out-of-order entries convey no closure authority
    if (!isInventoryEntry(entry) || previous !== undefined && entry.displayTag <= previous || ack.nextCursor !== undefined && entry.displayTag > ack.nextCursor) continue;
    entries.push(entry);
    previous = entry.displayTag;
  }
  return entries;
};

// send one bounded operation through the active worker
const requestNotificationWorker = async (message: Record<string, unknown>, options: { isCurrent?: () => boolean; timeoutMs?: number; expectedWorker?: ServiceWorker; signal?: AbortSignal } = {}): Promise<NotificationWorkerAck | undefined> => {
  const requestId = nextRequestId();
  const payload = { protocolVersion, requestId, ...message };
  const current = () => !options.signal?.aborted && options.isCurrent?.() !== false;
  // reject oversized page operations before posting
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > (message.operation === 'reconcile' || message.operation === 'acknowledge' ? maximumBatchBytes : 8_192)) return undefined;
  try {
    // require the active registration arbiter
    if (!('serviceWorker' in navigator) || typeof MessageChannel === 'undefined') return undefined;
    const timeoutMs = options.timeoutMs ?? acknowledgementTimeoutMs;
    const startedAt = performance.now();
    const registration = await boundedRegistration(timeoutMs);
    // fail open after bounded registration lookup
    if (registration === undefined || !current()) return undefined;
    const worker = registration.active;
    // fail open only when no active worker owns the registration
    if (worker === null || options.expectedWorker !== undefined && worker !== options.expectedWorker) return undefined;
    const remainingMs = Math.max(0, timeoutMs - (performance.now() - startedAt));
    // keep readiness inside the same overall acknowledgement budget
    if (remainingMs === 0) return undefined;
    return await new Promise(resolve => {
      const channel = new MessageChannel();
      let settled = false;
      let timer = 0;
      const finish = (ack?: NotificationWorkerAck) => {
        // discard late acknowledgements and cancellations
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        channel.port1.onmessage = null;
        channel.port1.close();
        pendingRequests.delete(cancel);
        options.signal?.removeEventListener('abort', cancel);
        resolve(current() ? ack : undefined);
      };
      // send cancellation even when the original mutation is still queued
      const cancel = () => {
        channel.port1.postMessage({ requestId, type: 'cancel' });
        finish(undefined);
      };
      // the passive receiver has its own independent auth lifetime
      if (options.signal === undefined) pendingRequests.add(cancel);
      options.signal?.addEventListener('abort', cancel, { once: true });
      channel.port1.onmessage = event => {
        // authorize only a fresh challenge from the request's actual worker
        if (event.data?.type === 'confirm-session' && event.data.requestId === requestId && Number.isSafeInteger(event.data.challenge)) {
          channel.port1.postMessage({ requestId, type: current() && registration.active === worker ? 'session-current' : 'cancel', challenge: event.data.challenge });
          return;
        }
        const ack = workerAck(event.data, requestId, message.operation);
        // ignore malformed replies until the bounded timeout
        if (ack !== undefined) finish(ack);
      };
      timer = window.setTimeout(cancel, remainingMs);
      try { worker.postMessage(payload, [channel.port2]); }
      catch { finish(undefined); }
    });
  } catch { return undefined; }
};

// forward current server metadata for worker closure only
export const reconcileSystemUpdateSnapshot = async (snapshot: unknown, isCurrent: () => boolean): Promise<void> => {
  await requestNotificationWorker({ operation: 'reconcile-updates', snapshot }, { isCurrent });
};

// prove capability for the exact worker that will apply a receipt
async function notificationWorkerTarget(current: () => boolean, signal?: AbortSignal): Promise<NotificationWorkerTarget | undefined> {
  const registration = await boundedRegistration(acknowledgementTimeoutMs);
  const worker = registration?.active;
  // never apply an old worker's capability to its replacement
  if (worker === undefined || worker === null || !current() || signal?.aborted) return undefined;
  const known = knownWorkers.get(worker);
  // reuse only a positively identified worker protocol
  if (known !== undefined) return known;
  const ack = await requestNotificationWorker({ operation: 'capabilities' }, { isCurrent: current, expectedWorker: worker, signal });
  // the frozen v1 worker advertises system update support without a receipt operation
  if (ack?.outcome !== 'capable' || ack.systemUpdateProtocol !== 1 || registration?.active !== worker) return undefined;
  const { agentReconciliationProtocol, agentNotificationProtocol } = ack;
  // an unknown capability cannot authorize a downgrade to an unguarded worker operation
  if (agentReconciliationProtocol !== undefined && agentReconciliationProtocol !== 2
    || agentNotificationProtocol !== undefined && agentNotificationProtocol !== 2) return undefined;
  const mode = agentReconciliationProtocol === 2 ? 'frontier' : agentNotificationProtocol === 2 ? 'cursor' : 'legacy';
  const target: NotificationWorkerTarget = { worker, mode };
  knownWorkers.set(worker, target);
  return target;
}

// project the exact v1 tuple understood by an installed legacy worker
const exactInventoryReference = ({ displayTag, eventId, eventEpoch, eventSequence }: ExactNotificationEntry): ExactNotificationEntry =>
  ({ displayTag, eventId, eventEpoch, eventSequence });

// apply verified closure and frontier evidence using one worker generation
async function applyNotificationReceipts(target: NotificationWorkerTarget, entries: NotificationInventoryEntry[], frontiers: NotificationAcknowledgementFrontier[], current: () => boolean, signal?: AbortSignal): Promise<boolean> {
  const guarded = target.mode === 'frontier';
  // older workers can close inspected entries but cannot learn a committed frontier
  if (entries.length === 0 && (!guarded || frontiers.length === 0)) return true;
  const snapshotToken = crypto.randomUUID();
  const options = { isCurrent: current, expectedWorker: target.worker, signal };
  const candidates = target.mode === 'legacy' ? entries.filter(entry => entry.cursor === undefined) : entries;
  const reconciliation = { operation: 'reconcile', entries: candidates.map(entry => ({
    ...exactInventoryReference(entry),
    ...(entry.cursor === undefined ? {} : { cursor: entry.cursor })
  })), snapshotToken };
  // frozen-base workers only understand cursorless tuples
  if (!guarded && reconciliation.entries.length === 0) return true;
  const acknowledgement = { operation: 'acknowledge', entries, frontiers, snapshotToken, sessionGuard: true };
  // separate an oversized combined receipt without dropping exact entries
  if (guarded && new TextEncoder().encode(JSON.stringify(acknowledgement)).byteLength > maximumBatchBytes - 256) {
    const split = frontiers.length === 0 ? Math.ceil(entries.length / 2) : 0;
    // preserve persistence before sending any remaining close portion
    if (!await applyNotificationReceipts(target, entries.slice(0, split), frontiers, current, signal)) return false;
    return await applyNotificationReceipts(target, entries.slice(split), [], current, signal);
  }
  const ack = await requestNotificationWorker(guarded ? acknowledgement : reconciliation, options);
  return ack?.snapshotToken === snapshotToken && ['closed', 'not-found', 'retained'].includes(ack.outcome);
}

// collect bounded worker identities before requesting their authoritative snapshot
export const captureNotificationInventory = async (): Promise<CapturedNotificationInventory | undefined> => {
  const owner = ++inventorySequence;
  const startedAt = performance.now();
  const entries: NotificationInventoryEntry[] = [];
  const after = inventoryCursor;
  let cursor = inventoryCursor;
  // cap both work and wall time while retaining continuation for later refreshes
  for (let page = 0; page < 20; page += 1) {
    const remaining = acknowledgementTimeoutMs - (performance.now() - startedAt);
    // defer the remaining inventory instead of delaying dashboard recovery
    if (remaining <= 0) break;
    const ack = await requestNotificationWorker({ operation: 'inventory', ...(cursor === undefined ? {} : { cursor }) }, { timeoutMs: remaining, isCurrent: () => inventorySequence === owner });
    const valid = inventoryPage(ack, cursor);
    // no partial invalid response may acquire destructive authority
    if (inventorySequence !== owner || valid === undefined) return undefined;
    // owned cursor-bearing entries are inspected by the authenticated receiver
    entries.push(...valid.filter(entry => entry.cursor === undefined));
    cursor = ack?.nextCursor;
    // a complete inventory restarts from the beginning on the next refresh
    if (cursor === undefined) { inventoryCursor = undefined; return { entries, after }; }
  }
  // continue a valid bounded prefix without starving identities later in the tray
  inventoryCursor = cursor;
  return cursor === after ? undefined : { entries, after, through: cursor };
};

// verify that an acknowledgement refers to exactly the inspected display and proof
const sameInventoryEntry = (left: NotificationInventoryEntry, right: NotificationInventoryEntry): boolean =>
  left.kind === right.kind && left.displayTag === right.displayTag && sameEvent(left, right)
  && left.cursor?.installationId === right.cursor?.installationId && left.cursor?.scopeId === right.cursor?.scopeId
  && left.cursor?.ordinal === right.cursor?.ordinal && left.cursor?.eventHash === right.cursor?.eventHash
  && left.cursor?.proof === right.cursor?.proof;

const notificationAcknowledgedEvent = 'rac-agent-notifications-acknowledged';
let receivingSession: AbortController | undefined;

// wake the local signed-in receiver after a committed focus receipt
export function refreshNotificationAcknowledgements(value: unknown, captured: NotificationCursor, isCurrent: () => boolean): void {
  // accept a committed result only for the exact focused lifetime
  if (isCurrent() && isNotificationFrontier(value) && value.installationId === captured.installationId
    && value.scopeId === captured.scopeId && value.acknowledgedThrough >= captured.ordinal) {
    const signal = receivingSession?.signal;
    const current = () => isCurrent() && signal !== undefined && !signal.aborted;
    // seed the active registration even when there are no tray entries
    void notificationWorkerTarget(current, signal).then(target => {
      // a worker change or logout invalidates the old capability lookup
      if (target !== undefined && current()) return applyNotificationReceipts(target, [], [value], current, signal);
    });
  }
  window.dispatchEvent(new Event(notificationAcknowledgedEvent));
}

// revoke pending worker mutation before the old screen unmounts
export function revokeNotificationSession(): void { receivingSession?.abort(); }

// reconcile a registration from an authenticated page independently of control
export function startNotificationReconciliation(request: (url: string, init: RequestInit) => Promise<Response>): () => void {
  const lifetime = new AbortController();
  receivingSession = lifetime;
  let timer: number | undefined;
  let running = false;
  let rerun = false;
  let authRejected = false;
  let cursor: string | undefined;
  const current = () => !lifetime.signal.aborted;

  // poll one bounded inventory page per pass
  const reconcile = async () => {
    // pause unauthenticated and offline readers until their next usable session
    if (!current() || authRejected || navigator.onLine === false) return;
    // coalesce hints received while an exact inventory is being checked
    if (running) { rerun = true; return; }
    running = true;
    window.clearTimeout(timer);
    let delay = 3000;
    try {
      const target = await notificationWorkerTarget(current, lifetime.signal);
      // inventory and its receipt must use the same worker generation
      if (target === undefined) return;
      const inventory = await requestNotificationWorker({ operation: 'inventory', ...(cursor === undefined ? {} : { cursor }) }, { isCurrent: current, expectedWorker: target.worker, signal: lifetime.signal });
      const inspected = inventoryPage(inventory, cursor);
      // ignore stopped or incompatible worker requests
      if (!current() || inspected === undefined) return;
      // skip a server request when there are no owned displays to reconcile
      if (inspected.length === 0) {
        cursor = inventory?.nextCursor;
        // advance past a wholly quarantined page
        if (cursor !== undefined) delay = 150;
        return;
      }
      const response = await request('/api/notifications/reconcile', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entries: inspected }),
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(4000)])
      });
      // stop work tied to an expired or revoked session
      if (response.status === 401 || response.status === 403) { authRejected = true; lifetime.abort(); return; }
      // let a later bounded pass retry failed or unavailable reads
      if (!current() || !response.ok) { delay = 12_000; return; }
      const result = await response.json() as { entries?: unknown; frontiers?: unknown; trackedLegacy?: unknown } | null;
      // require an exact subset of the captured inventory
      if (!current() || !Array.isArray(result?.entries) || result.entries.length > inspected.length) return;
      const entries: NotificationInventoryEntry[] = [];
      const seen = new Set<string>();
      const trackedLegacy = result.trackedLegacy;
      // positive legacy classification must itself refer to the inspected inventory
      if (trackedLegacy !== undefined && (!Array.isArray(trackedLegacy) || trackedLegacy.length > inspected.length
        || !trackedLegacy.every(entry => isInventoryEntry(entry) && entry.cursor === undefined && inspected.some(candidate => sameInventoryEntry(entry, candidate))))) return;
      // verify every returned candidate before giving the worker authority
      for (const entry of result.entries) {
        // reject duplicate, malformed, or substituted event identities
        if (!isInventoryEntry(entry) || seen.has(eventKey(entry)) || !inspected.some(candidate => sameInventoryEntry(entry, candidate))
          || entry.cursor === undefined && trackedLegacy !== undefined && !trackedLegacy.some(candidate => sameInventoryEntry(entry, candidate))) return;
        entries.push(entry);
        seen.add(eventKey(entry));
      }
      const frontiers = result.frontiers ?? [];
      // reject malformed or oversized frontier responses
      if (!Array.isArray(frontiers) || frontiers.length > inspected.length || !frontiers.every(isNotificationFrontier)) return;
      // advance only after the exact worker reports its reconciliation outcome
      if (!await applyNotificationReceipts(target, entries, frontiers, current, lifetime.signal)) return;
      // resume a bounded inventory without starving later display tags
      if (current()) cursor = inventory?.nextCursor;
      // read another inventory page promptly when this response was partial
      if (cursor !== undefined) delay = 150;
    } catch {
      delay = 12_000;
    } finally {
      running = false;
      // a new display can precede the last inventory cursor
      if (rerun) { rerun = false; cursor = undefined; delay = 0; }
      // stop after logout or cancellation
      if (current() && !authRejected) timer = window.setTimeout(() => { void reconcile(); }, delay);
    }
  };

  // restart inventory when a worker reports a new exact display
  const wake = () => { cursor = undefined; void reconcile(); };
  // leave dashboard legacy inventory bookkeeping with its own listener
  const displayHint = (event: MessageEvent) => {
    // ignore unrelated worker messages
    if (displayedMessage(event.data)) wake();
  };
  navigator.serviceWorker?.addEventListener?.('message', displayHint);
  navigator.serviceWorker?.addEventListener?.('controllerchange', wake);
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', wake);
  window.addEventListener(notificationAcknowledgedEvent, wake);
  document.addEventListener('visibilitychange', wake);
  wake();
  return () => {
    lifetime.abort();
    // clear only the session that this listener owns
    if (receivingSession === lifetime) receivingSession = undefined;
    window.clearTimeout(timer);
    navigator.serviceWorker?.removeEventListener?.('message', displayHint);
    navigator.serviceWorker?.removeEventListener?.('controllerchange', wake);
    window.removeEventListener('online', wake);
    window.removeEventListener('pageshow', wake);
    window.removeEventListener(notificationAcknowledgedEvent, wake);
    document.removeEventListener('visibilitychange', wake);
  };
}

// retain at most one pending exact candidate per actual tag for a bounded time
const rememberObsolete = (source: ExactNotificationEntry): void => {
  const entry = exactInventoryReference(source);
  const previous = obsoleteEvents.get(entry.displayTag);
  // avoid extending the retry window of the same candidate
  if (previous !== undefined && eventKey(previous.entry) === eventKey(entry)) return;
  obsoleteEvents.delete(entry.displayTag);
  obsoleteEvents.set(entry.displayTag, { entry, expiresAt: Date.now() + legacyCandidateLifetimeMs });
  // evict old pending candidates when a page receives sustained replacements
  while (obsoleteEvents.size > maximumLegacyEntries) obsoleteEvents.delete(obsoleteEvents.keys().next().value!);
};

// only an exact pre-ledger dashboard event can supply local relevance authority
const knownLegacyEvent = (entry: NotificationInventoryEntry, event: NotificationEvent | undefined): boolean =>
  event !== undefined && event.cursor === undefined && event.kind === entry.kind && sameEvent(entry, event);

// compare legacy identities across distinct actual tags for the same event
const legacyEventKey = (event: NotificationInventoryEntry): string => `${event.entityId}\n${event.eventId}\n${event.eventEpoch}\n${event.eventSequence}\n${event.kind}`;

// compare a current state to one prior event
const newerComparableState = (state: NotificationState | undefined, event: NotificationState): boolean => state !== undefined
  && state.eventEpoch === event.eventEpoch
  && state.eventSequence > event.eventSequence;

// normalize prose questions to the same relevance state as structured questions
const snapshotAttention = (agent: SnapshotAgent): SnapshotAgent['attention'] => agent.attention === 'finished' && agent.hasMessageQuestion === true ? 'question' : agent.attention;

// distinguish reconnect uncertainty from confirmed working evidence
const snapshotResyncing = (agent: SnapshotAgent): boolean => agent.attention === 'working' && agent.structured?.resyncing === true;

// prove one previous event obsolete from authoritative current state
const previousEventObsolete = (previous: NotificationEvent, current: SnapshotAgent): boolean => {
  const event = current.notificationEvent;
  const attention = snapshotAttention(current);
  const resyncing = snapshotResyncing(current);
  // current metadata also identifies pending grace, whose unread=false is not a read receipt
  if (sameEvent(previous, event)) return false;
  // comparable equal or older events cannot supersede a prior identity
  if (event?.eventEpoch === previous.eventEpoch && event.eventSequence <= previous.eventSequence) return false;
  // a stale revision cannot resolve a previously observed alert
  if (current.notificationState?.eventEpoch === previous.eventEpoch && current.notificationState.eventSequence < previous.eventSequence) return false;
  // server cancellation and remote reads remain authoritative during reconnects
  if (previous.kind === 'finished' && event === undefined && current.unread === false && newerComparableState(current.notificationState, previous)) return true;
  // only confirmed work can resolve either prior alert by attention alone
  if (!resyncing && attention === 'working' && newerComparableState(current.notificationState, previous)) return true;
  // an identified different question resolves only the old question
  if (previous.kind === 'question' && event?.kind === 'question' && event.eventId !== previous.eventId) return true;
  // a current non-question state resolves an old question across epochs
  if (!resyncing && previous.kind === 'question' && attention !== 'question') return true;
  // a comparable newer revision proves supersession
  if (newerComparableState(current.notificationState, previous)) return event !== undefined || !resyncing && (attention !== 'finished' || current.unread === false);
  // exact read evidence closes one completion across snapshots
  if (previous.kind === 'finished' && current.completionId === previous.eventId && current.unread !== true) return true;
  return false;
};

// classify captured tray identities using only post-inventory authoritative evidence
const inventoryEventObsolete = (event: NotificationInventoryEntry, current: SnapshotAgent | undefined, observedWorking: NotificationState | undefined): boolean => {
  // only the known Agent namespace has authoritative removal semantics
  if (current === undefined) return event.entityId.startsWith('agent:');
  const state = current.notificationState;
  const currentEvent = isBrowserNotificationEvent(current.notificationEvent) ? current.notificationEvent : undefined;
  const attention = snapshotAttention(current);
  // a still-current event includes a completion pending its server grace period
  if (sameEvent(event, currentEvent)) return false;
  // an older comparable snapshot cannot classify a future delivery
  if (state?.eventEpoch === event.eventEpoch && state.eventSequence < event.eventSequence) return false;
  // an exact completed-turn read is useful even across process restarts
  if (event.kind === 'finished' && current.completionId === event.eventId && current.unread === false) return true;
  // a newer settled revision retires a cleared completion without relying on attention
  if (event.kind === 'finished' && currentEvent === undefined && current.unread === false && newerComparableState(state, event)) return true;
  // identified comparable progression supersedes only an older event
  if (currentEvent?.eventEpoch === event.eventEpoch && currentEvent.eventSequence > event.eventSequence) return true;
  // bridge only opaque epochs; comparable identities require a strictly newer revision
  if (observedWorking !== undefined && event.eventEpoch !== observedWorking.eventEpoch && currentEvent !== undefined && !sameEvent(event, currentEvent) && currentEvent.eventEpoch === observedWorking.eventEpoch && currentEvent.eventSequence > observedWorking.eventSequence) return true;
  // synthetic working supplies no attention-derived inventory authority
  if (snapshotResyncing(current)) return false;
  // opaque epochs and missing revisions retain their still-ambiguous alerts
  if (state?.eventEpoch !== event.eventEpoch || state.eventSequence <= event.eventSequence) return false;
  // a same-process newer non-question revision resolves the old question
  if (event.kind === 'question') return attention !== 'question';
  // working progression or an explicit settled read resolves the old completed turn
  return attention === 'working' || attention === 'finished' && current.unread === false && currentEvent === undefined;
};

// reconcile only exact events proved obsolete by an accepted snapshot
export const reconcileNotificationSnapshot = async (agents: readonly SnapshotAgent[], snapshotToken: string, inventory?: CapturedNotificationInventory): Promise<void> => {
  latestSnapshotToken = snapshotToken;
  // replace only the actual tag range searched before this accepted snapshot
  if (inventory !== undefined) {
    const captured = new Map(inventory.entries.map(event => [event.displayTag, event]));
    const witnessed = new Map([...previousAgents.values()].flatMap(agent => agent.event?.cursor === undefined && agent.event !== undefined ? [[agent.event.entityId, agent.event] as const] : []));
    // release occupants gone from this range or replaced since the prior capture
    for (const [tag, previous] of inventoriedEvents) {
      // leave omitted pages and unchanged working witnesses intact
      if ((inventory.after !== undefined && tag <= inventory.after) || (inventory.through !== undefined && tag > inventory.through)) continue;
      const next = captured.get(tag);
      // owned and unmatched tags cannot inherit this legacy view's evidence
      if (next === undefined || !sameInventoryEntry(previous.event, next)) inventoriedEvents.delete(tag);
    }
    // activate identities only alongside the snapshot obtained after capture
    for (const event of captured.values()) {
      // cursor-bearing displays belong exclusively to the authenticated receiver
      if (event.cursor !== undefined || inventoriedEvents.has(event.displayTag)) continue;
      inventoriedEvents.set(event.displayTag, { event, provenLegacy: knownLegacyEvent(event, witnessed.get(event.entityId)) });
    }
    // bound the full working set even when the tray exceeds one complete scan
    while (inventoriedEvents.size > maximumLegacyEntries) inventoriedEvents.delete(inventoriedEvents.keys().next().value!);
  }
  const currentIds = new Set(agents.map(agent => agent.id));
  const agentsByEntity = new Map<string, SnapshotAgent>();
  const obsoleteLegacy = new Set<string>();
  // retain only exact legacy witnesses from this dashboard revision
  const markNotificationEventObsolete = (event: NotificationEvent): void => {
    // owned events are closed only using the server acknowledgement path
    if (event.cursor !== undefined) return;
    rememberObsolete(event);
    obsoleteLegacy.add(legacyEventKey(event));
  };
  // close events for authoritatively removed agents
  for (const [agentId, previous] of previousAgents) {
    // retain agents still represented by this snapshot
    if (currentIds.has(agentId)) continue;
    // remove only an exact schema-owned prior event
    if (previous.event !== undefined) { markNotificationEventObsolete(previous.event); }
    previousAgents.delete(agentId);
  }
  // compare every current agent to its prior exact event
  for (const agent of agents) {
    const event = isBrowserNotificationEvent(agent.notificationEvent) ? agent.notificationEvent : undefined;
    const previous = previousAgents.get(agent.id);
    const eventObsolete = event !== undefined && previousEventObsolete(event, { ...agent, notificationEvent: event });
    // a working bridge supersedes only a different event, never its repeated current snapshot
    const workingBridgeSupersedes = previous?.event !== undefined
      && previous.observedWorking !== undefined
      && previous.event.eventEpoch !== previous.observedWorking.eventEpoch
      && event !== undefined
      && !sameEvent(previous.event, event)
      && event.eventEpoch === previous.observedWorking.eventEpoch
      && event.eventSequence > previous.observedWorking.eventSequence;
    // prove prior relevance before replacing snapshot memory
    if (previous?.event !== undefined && (previousEventObsolete(previous.event, { ...agent, notificationEvent: event }) || workingBridgeSupersedes)) { markNotificationEventObsolete(previous.event); }
    // close a current exact completion already read or resolved question
    if (event !== undefined && eventObsolete) { markNotificationEventObsolete(event); }
    const observedWorking = !snapshotResyncing(agent) && snapshotAttention(agent) === 'working' && agent.notificationState !== undefined ? agent.notificationState : previous?.observedWorking;
    // publish the latest exact snapshot before consulting view receipt expiry
    previousAgents.set(agent.id, { ...agent, event: event ?? previous?.event, ...(observedWorking === undefined ? {} : { observedWorking }) });
    const entityId = event?.entityId ?? previous?.event?.entityId ?? `agent:${agent.id}`;
    // index only bounded derived entity identities
    if (entityId.length <= 256 && noControls.test(entityId)) agentsByEntity.set(entityId, { ...agent, notificationEvent: event });
  }
  // never classify a newly reported worker identity against a pre-inventory snapshot
  for (const remembered of inventoriedEvents.values()) {
    const agent = agentsByEntity.get(remembered.event.entityId);
    // an exact obsolete dashboard witness applies to all its captured actual tags
    if (obsoleteLegacy.has(legacyEventKey(remembered.event))) {
      rememberObsolete(remembered.event);
      continue;
    }
    const obsolete = inventoryEventObsolete(remembered.event, agent, remembered.observedWorking);
    // a cursorless tray entry alone is ambiguous with a ledger downgrade
    if (!remembered.provenLegacy && knownLegacyEvent(remembered.event, agent?.notificationEvent)) remembered.provenLegacy = true;
    // retain working evidence for a later identified progression across epochs
    if (agent !== undefined && !snapshotResyncing(agent) && snapshotAttention(agent) === 'working' && agent.notificationState !== undefined) remembered.observedWorking = agent.notificationState;
    // leave unknown, unread, current, and future resources untouched
    if (!obsolete || !remembered.provenLegacy) continue;
    rememberObsolete(remembered.event);
  }
  const entries: ExactNotificationEntry[] = [];
  const now = Date.now();
  // expire retry authority when a worker could not take the original candidate
  for (const [tag, candidate] of obsoleteEvents) {
    // retain only retryable exact work
    if (candidate.expiresAt <= now) obsoleteEvents.delete(tag);
    else entries.push(candidate.entry);
  }
  // avoid worker enumeration without exact candidates
  if (entries.length === 0) { void recordNotificationJournal('reconciled', { status: 'no-op' }); return; }
  const encoder = new TextEncoder();
  const envelopeBytes = encoder.encode(JSON.stringify({ protocolVersion, requestId: 'x'.repeat(128), operation: 'reconcile', entries: [], snapshotToken })).byteLength;
  let offset = 0;
  // serialize count- and byte-bounded chunks while the snapshot remains current
  while (offset < entries.length) {
    // cancel remaining old-snapshot chunks after supersession
    if (latestSnapshotToken !== snapshotToken) return;
    const chunk: ExactNotificationEntry[] = [];
    let bytes = envelopeBytes;
    // inventory pages may combine into more than one valid close request
    while (offset < entries.length && chunk.length < 100) {
      const entry = entries[offset]!;
      const entryBytes = encoder.encode(JSON.stringify(entry)).byteLength + (chunk.length === 0 ? 0 : 1);
      // leave overflow for the next bounded request
      if (bytes + entryBytes > maximumBatchBytes) break;
      chunk.push(entry);
      bytes += entryBytes;
      offset += 1;
    }
    // never spin or widen closure after an impossible oversized identity
    if (chunk.length === 0) return;
    const ack = await requestNotificationWorker({ operation: 'reconcile', entries: chunk, snapshotToken, sessionGuard: true }, { isCurrent: () => latestSnapshotToken === snapshotToken });
    // retain candidates after unavailable or stale acknowledgement
    if (ack === undefined || ack.snapshotToken !== snapshotToken || latestSnapshotToken !== snapshotToken) return;
    // retire only acknowledged exact candidates
    if (ack.outcome === 'closed' || ack.outcome === 'not-found' || ack.outcome === 'retained') {
      // retire terminal candidates while preserving superseding memory
      for (const entry of chunk) {
        const pending = obsoleteEvents.get(entry.displayTag);
        const inventoried = inventoriedEvents.get(entry.displayTag);
        // release only the exact completed generation for this actual tag
        if (pending !== undefined && eventKey(pending.entry) === eventKey(entry)) obsoleteEvents.delete(entry.displayTag);
        if (inventoried !== undefined && eventKey(inventoried.event) === eventKey(entry)) inventoriedEvents.delete(entry.displayTag);
      }
    }
  }
  void recordNotificationJournal('reconciled', { status: 'accepted' });
};

// validate one event-only worker display message
const displayedMessage = (value: unknown): value is WorkerDisplayedMessage => {
  // reject content-bearing or malformed messages
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as Partial<WorkerDisplayedMessage>;
  return message.type === 'rac-notification-displayed'
    && message.protocolVersion === protocolVersion
    && typeof message.eventId === 'string' && safeIdentifier.test(message.eventId)
    && typeof message.eventEpoch === 'string' && message.eventEpoch.length >= 16 && message.eventEpoch.length <= 64 && noControls.test(message.eventEpoch)
    && Number.isSafeInteger(message.eventSequence) && (message.eventSequence ?? 0) > 0
    && typeof message.entityId === 'string' && message.entityId.length <= 256 && noControls.test(message.entityId)
    && typeof message.displayTag === 'string' && message.displayTag.length <= 256 && noControls.test(message.displayTag);
};

// refresh authoritative state after a worker display
export const listenForWorkerNotificationDisplays = (refresh: () => void | Promise<void>): (() => void) => {
  // skip legacy service-worker surfaces
  if (!('serviceWorker' in navigator) || typeof navigator.serviceWorker.addEventListener !== 'function') return () => {};
  const listener = (event: MessageEvent) => {
    // never reconcile from the stale cached snapshot
    if (displayedMessage(event.data)) {
      // invalidate pagination that may have passed this newly inserted tag
      inventorySequence += 1;
      inventoryCursor = undefined;
      void refresh();
    }
  };
  navigator.serviceWorker.addEventListener('message', listener);
  return () => navigator.serviceWorker.removeEventListener('message', listener);
};

// cancel every pending timer and late acknowledgement on disposal
export const disposeNotificationCoordinator = (): void => {
  // release every request-owned timer and port
  for (const cancel of [...pendingRequests]) cancel();
  pendingRequests.clear();
  previousAgents.clear();
  obsoleteEvents.clear();
  inventoriedEvents.clear();
  inventorySequence += 1;
  inventoryCursor = undefined;
  latestSnapshotToken = '';
};
