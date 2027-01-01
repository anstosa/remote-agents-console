const PROTOCOL_VERSION = 1;
const MAX_RPC_BYTES = 8 * 1024;
const MAX_RECONCILE_BYTES = 64 * 1024;
const MAX_RECONCILE_ENTRIES = 100;
const MAX_INVENTORY_ACK_BYTES = 64 * 1024;
const MAX_INVENTORY_ENTRIES = 100;
const DIAGNOSTIC_DATABASE = 'rac-notification-diagnostics';
const DIAGNOSTIC_STORE = 'events';
const DIAGNOSTIC_LIMIT = 200;
const DIAGNOSTIC_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DIAGNOSTIC_LIFETIME_MS = 250;
const SAFE_IDENTIFIER = /^[A-Za-z0-9._~:@/-]+$/;
const SAFE_EVENT_ID = /^[A-Za-z0-9._:-]+$/;
const CONTROL_CHARACTER = /\p{Cc}/u;
const UNSAFE_PRESENTATION_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const UNSAFE_AGENT_PRESENTATION_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/gu;
const STRICT_TAG_PREFIX = 'rac-v1-';
const COMPAT_TAG_PREFIX = 'rac-v1-compat-';
const VALID_KINDS = new Set(['question', 'finished', 'disconnected', 'schedule']);
const VALID_OPERATIONS = new Set(['display', 'close', 'reconcile', 'acknowledge', 'inventory', 'sound-fallback', 'reconcile-updates', 'capabilities']);
const AGENT_RECEIPT_CACHE = 'rac-agent-notification-receipts';
const AGENT_RECEIPT_STATE_PATH = '/__rac/agent-notification-receipts';
const AGENT_RECEIPT_LIFETIME_MS = 2 * 60 * 60 * 1000;
const AGENT_RECEIPT_LIMIT = 4096;
const CURSOR_TOKEN = /^[A-Za-z0-9_-]{1,128}$/u;
const CURSOR_PROOF = /^[A-Za-z0-9_-]{43}$/u;
const SESSION_CONFIRM_TIMEOUT_MS = 1000;
const UPDATE_SLOTS = new Set(['rac', 'agent:codex', 'agent:omx', 'agent:claude', 'agent:pi', 'agent:opencode']);
const UPDATE_TAG_PREFIX = 'rac-update-v1-';
const UPDATE_CACHE = 'rac-update-notifications';
const UPDATE_STATE_PATH = '/__rac/update-notification-state';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

let operationTail = Promise.resolve();
const pendingDiagnostics = new Set();

// publish an always-fulfilled tail while preserving this operation's result
function enqueueOperation(operation) {
  const result = operationTail.then(operation);
  operationTail = result.then(() => undefined, () => undefined);
  return result;
}

// accept plain records only
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// validate bounded content-free identifiers
function isIdentifier(value, maximum) {
  return typeof value === 'string' && value.length >= 1 && value.length <= maximum && SAFE_IDENTIFIER.test(value);
}

// validate bounded display metadata strings
function isBoundedText(value, maximum, allowEmpty = false) {
  return typeof value === 'string' && (allowEmpty || value.length >= 1) && value.length <= maximum && !CONTROL_CHARACTER.test(value);
}

// validate bounded presentation text while allowing normal multiline content
function isPresentationText(value, maximum, allowEmpty = false) {
  return typeof value === 'string' && (allowEmpty || value.length >= 1) && value.length <= maximum && !UNSAFE_PRESENTATION_CHARACTER.test(value);
}

// validate positive safe integers
function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

// retain same-origin relative routes only
function safeRoute(value) {
  // reject missing and protocol-relative destinations
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || !value.startsWith('/') || value.startsWith('//') || CONTROL_CHARACTER.test(value)) return '/';
  try {
    const parsed = new URL(value, self.location.origin);
    // reject any parsed cross-origin route
    if (parsed.origin !== self.location.origin) return '/';
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

// prefer durable worktree routing
function notificationRoute(value) {
  // preserve valid worktree destinations
  if (isBoundedText(value.worktreeId, 512)) return `/#worktree=${encodeURIComponent(value.worktreeId)}`;
  return safeRoute(value.url);
}

// derive the update tag from a known slot
function updateTag(slot) { return UPDATE_TAG_PREFIX + slot.replace(':', '-'); }

// reject non-string values before testing a uuid
function isUpdateUuid(value) { return typeof value === 'string' && UUID_V4.test(value); }

// route updates to their existing console screens
function updateRoute(slot) { return slot === 'rac' ? '/#server-update' : '/#launch'; }

// accept a bounded server update identity
function updateIdentity(value) {
  // reject unknown slots and malformed metadata
  if (!isRecord(value) || value.kind !== 'update' || value.schemaVersion !== PROTOCOL_VERSION
    || !UPDATE_SLOTS.has(value.updateSlot) || !isUpdateUuid(value.updateEpoch)
    || !isPositiveSafeInteger(value.updateRevision) || !isUpdateUuid(value.updateTarget)
    || value.tag !== updateTag(value.updateSlot) || value.url !== updateRoute(value.updateSlot)) return undefined;
  const { kind, schemaVersion, updateSlot, updateEpoch, updateRevision, updateTarget, tag, url } = value;
  return { kind, schemaVersion, updateSlot, updateEpoch, updateRevision, updateTarget, tag, url };
}

// validate a server snapshot without accepting presentation content
function updateSnapshot(value) {
  // require one bounded record for each reported slot
  if (!isRecord(value) || value.schemaVersion !== PROTOCOL_VERSION || !isUpdateUuid(value.epoch)
    || !Array.isArray(value.slots) || value.slots.length > UPDATE_SLOTS.size) return undefined;
  const slots = new Map();
  // keep one monotonic comparison per known slot
  for (const entry of value.slots) {
    // reject duplicate, malformed and unknown identities
    if (!isRecord(entry) || !UPDATE_SLOTS.has(entry.slot) || slots.has(entry.slot) || !isPositiveSafeInteger(entry.revision)
      || entry.targetId !== undefined && !isUpdateUuid(entry.targetId)) return undefined;
    slots.set(entry.slot, { revision: entry.revision, targetId: entry.targetId });
  }
  return { epoch: value.epoch, slots };
}

// read the persisted watermark within the serialized worker operation
async function storedUpdateState() {
  const cache = await caches.open(UPDATE_CACHE);
  const response = await cache.match(UPDATE_STATE_PATH);
  // start with no observed epoch on an empty registration
  if (response === undefined) return { cache, epoch: undefined, slots: new Map() };
  const value = await response.json();
  const snapshot = updateSnapshot(value);
  // refuse old or corrupt cached metadata rather than reviving a stale notification
  if (snapshot === undefined) throw new Error('invalid update notification state');
  // restore settings and attempt state without retaining payload content
  for (const entry of value.slots) snapshot.slots.get(entry.slot).presented = entry.presented === true;
  return { cache, ...snapshot };
}

// persist one bounded watermark before attempting display
async function storeUpdateState(state) {
  const slots = Array.from(state.slots, ([slot, entry]) => ({ slot, ...entry }));
  await state.cache.put(UPDATE_STATE_PATH, new Response(JSON.stringify({ schemaVersion: PROTOCOL_VERSION, epoch: state.epoch, slots })));
}

// dispatch only the exact current server update once
async function displaySystemUpdate(payload) {
  const event = updateIdentity(payload);
  // malformed versioned notices never enter the loose display path
  if (event === undefined || !isPresentationText(payload.title, 120) || !isPresentationText(payload.body, 400)) return;
  const state = await storedUpdateState();
  const changedEpoch = state.epoch !== undefined && state.epoch !== event.updateEpoch;
  // prove the exact replacement from the server even when no page is open
  if (changedEpoch) {
    const snapshot = await confirmUpdateEpoch(event.updateEpoch);
    // keep the prior epoch when the authenticated source cannot prove a replacement
    if (snapshot === undefined) return;
    applyUpdateSnapshot(state, snapshot);
    const candidate = snapshot.slots.get(event.updateSlot);
    // a proved new epoch still fences older pushes when this payload is already stale
    if (candidate?.revision !== event.updateRevision || candidate.targetId !== event.updateTarget) {
      await storeUpdateState(state);
      await retireReplacedUpdateNotices(state);
      return;
    }
  }
  const current = state.slots.get(event.updateSlot);
  // retain the latest revision including exact duplicates and tombstones
  if (current !== undefined && (current.revision > event.updateRevision
    || current.revision === event.updateRevision && (current.targetId !== event.updateTarget || current.presented))) return;
  state.epoch = event.updateEpoch;
  const identity = { revision: event.updateRevision, targetId: event.updateTarget, presented: false };
  state.slots.set(event.updateSlot, identity);
  await storeUpdateState(state);
  const notifications = changedEpoch ? await retireReplacedUpdateNotices(state)
    : current?.revision === event.updateRevision ? await self.registration.getNotifications().catch(() => [])
      : [];
  // recover exact display evidence if the worker stopped before recording success
  const alreadyDisplayed = notifications.some(notification => {
    const existing = updateIdentity(notification.data);
    return notification.tag === event.tag && existing?.updateSlot === event.updateSlot && existing.updateEpoch === event.updateEpoch
      && existing.updateRevision === event.updateRevision && existing.updateTarget === event.updateTarget;
  });
  // failed primary and minimal displays leave this exact identity eligible
  if (!alreadyDisplayed) {
    const preference = await soundPreference();
    await showWithMinimalRetry(payload.title, {
      body: payload.body,
      tag: event.tag,
      icon: '/favicon.svg',
      badge: '/notification-badge.png',
      silent: preference.muted,
      renotify: current?.presented === true && !preference.muted,
      data: event
    }, undefined, true);
  }
  identity.presented = true;
  await storeUpdateState(state);
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: false }).catch(() => []);
  // tell authenticated pages to check current relevance without sharing content
  for (const client of windows) {
    try { client.postMessage({ type: 'rac-system-update-displayed' }); }
    catch { /* window closed after enumeration */ }
  }
}

// identify exact persistent notices from the retired page generator
function legacyUpdateOwner(notification) {
  const { data, tag } = notification;
  // leave versioned and Preview app notices alone
  if (!isRecord(data) || data.kind !== 'system' || data.schemaVersion !== undefined || data.updateSlot !== undefined
    || Object.keys(data).some(key => key.startsWith('preview'))) return undefined;
  const slot = tag === 'rac-update' ? 'rac' : typeof tag === 'string' && tag.startsWith('agent-update-') ? `agent:${tag.slice('agent-update-'.length)}` : undefined;
  // require recognized tags, their exact click route and a page generation identity
  if (!UPDATE_SLOTS.has(slot) || data.url !== updateRoute(slot) || typeof data.ownerId !== 'string'
    || !data.ownerId.startsWith(`${tag}:`) || !UUID_V4.test(data.ownerId.slice(tag.length + 1))) return undefined;
  return data.ownerId;
}

// recheck an incomparable epoch against the current authenticated server
async function confirmUpdateEpoch(epoch) {
  try {
    const response = await fetch('/api/notifications/updates', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(4_000) });
    // a missing session cannot replace an existing epoch
    if (!response.ok) return undefined;
    const snapshot = updateSnapshot(await response.json());
    return snapshot?.epoch === epoch ? snapshot : undefined;
  } catch { return undefined; }
}

// advance identities from the same epoch or a proved replacement
function applyUpdateSnapshot(state, snapshot) {
  let changed = state.epoch !== snapshot.epoch;
  // a replacement epoch supplies an independent set of watermarks
  if (changed) state.slots.clear();
  state.epoch = snapshot.epoch;
  // advance comparable slot revisions without granting display authority
  for (const [slot, entry] of snapshot.slots) {
    const previous = state.slots.get(slot);
    // preserve a newer push or an equal revision's established identity
    if (previous !== undefined && previous.revision >= entry.revision) continue;
    state.slots.set(slot, { ...entry, presented: false });
    changed = true;
  }
  return changed;
}

// close only owned notices whose update identity is obsolete
function obsoleteSystemUpdate(notification, state) {
  const event = updateIdentity(notification.data);
  // leave unrelated or unowned notices untouched
  if (event === undefined || notification.tag !== event.tag) return false;
  const current = state.slots.get(event.updateSlot);
  return event.updateEpoch !== state.epoch || current !== undefined
    && (current.revision > event.updateRevision || current.revision === event.updateRevision && current.targetId === undefined);
}

// retire leftover versioned notices after an authenticated epoch replacement
async function retireReplacedUpdateNotices(state) {
  const notifications = await self.registration.getNotifications().catch(() => []);
  // close only obsolete notices from the worker protocol
  for (const notification of notifications) {
    // retain unrelated notifications and current update identities
    if (obsoleteSystemUpdate(notification, state)) notification.close();
  }
  return notifications;
}

// reconcile only exact obsolete updates within the worker queue
async function reconcileSystemUpdates(snapshot) {
  const state = await storedUpdateState();
  // reject page snapshots from an older epoch even when other tabs are still open
  if (state.epoch !== undefined && state.epoch !== snapshot.epoch) {
    const current = await confirmUpdateEpoch(snapshot.epoch);
    // retain every prior identity until a different current epoch is proved
    if (current === undefined) return { outcome: 'stale' };
    snapshot = current;
  }
  // retain a resolution after closing a notification and restarting the worker
  if (applyUpdateSnapshot(state, snapshot)) await storeUpdateState(state);
  const notifications = await self.registration.getNotifications();
  // consider only versioned or recognized legacy update notices
  for (const notification of notifications) {
    // close exact versioned notices before checking legacy page ownership
    if (obsoleteSystemUpdate(notification, state)) {
      notification.close();
      continue;
    }
    const owner = legacyUpdateOwner(notification);
    // recheck the exact enumerated legacy owner under the serialized operation
    if (owner !== undefined && legacyUpdateOwner(notification) === owner) notification.close();
  }
  return { outcome: 'closed' };
}

// normalize a server-issued agent cursor without accepting extra fields
function agentCursor(value) {
  // validate the same content-free tuple the signed-in page obtained
  if (!isRecord(value) || Object.keys(value).length !== 5
    || typeof value.installationId !== 'string' || !CURSOR_TOKEN.test(value.installationId)
    || typeof value.scopeId !== 'string' || !CURSOR_TOKEN.test(value.scopeId)
    || !isPositiveSafeInteger(value.ordinal)
    || typeof value.eventHash !== 'string' || !CURSOR_PROOF.test(value.eventHash)
    || typeof value.proof !== 'string' || !CURSOR_PROOF.test(value.proof)) return undefined;
  return { installationId: value.installationId, scopeId: value.scopeId, ordinal: value.ordinal, eventHash: value.eventHash, proof: value.proof };
}

// normalize exact event metadata independently of presentation
function strictEvent(value) {
  // reject non-record payloads
  if (!isRecord(value)) return undefined;
  // require the frozen v1 identity contract
  if (value.schemaVersion !== PROTOCOL_VERSION
    || typeof value.eventId !== 'string' || value.eventId.length > 128 || !SAFE_EVENT_ID.test(value.eventId)
    || !isBoundedText(value.eventEpoch, 64) || value.eventEpoch.length < 16
    || !isPositiveSafeInteger(value.eventSequence)
    || !isBoundedText(value.entityId, 256)
    || !VALID_KINDS.has(value.kind)
    || !isPositiveSafeInteger(value.generatedAt)
    || !isBoundedText(value.tag, 256)
    || !isAgentDisplayTag(value.displayTag)
    || !isBoundedText(value.agentId, 256)
    || safeRoute(value.url) !== value.url
    || (value.worktreeId !== undefined && !isBoundedText(value.worktreeId, 512, true))) return undefined;
  const cursor = agentCursor(value.cursor);
  // require proven ownership for the two newly supported kinds
  if (cursor === undefined && (Object.hasOwn(value, 'cursor') || value.kind === 'disconnected' || value.kind === 'schedule')) return undefined;
  return {
    schemaVersion: PROTOCOL_VERSION,
    eventId: value.eventId,
    eventEpoch: value.eventEpoch,
    eventSequence: value.eventSequence,
    entityId: value.entityId,
    kind: value.kind,
    generatedAt: value.generatedAt,
    tag: value.tag,
    displayTag: value.displayTag,
    agentId: value.agentId,
    url: value.url,
    ...(cursor === undefined ? {} : { cursor }),
    ...(value.worktreeId === undefined ? {} : { worktreeId: value.worktreeId })
  };
}

// bound visible copy by utf8 bytes without splitting a unicode character
function agentPresentationText(value, bytes, fallback) {
  // keep missing copy separate from valid empty bodies
  if (typeof value !== 'string') return fallback;
  const prefix = value.slice(0, bytes + 1).replace(UNSAFE_AGENT_PRESENTATION_CHARACTERS, ' ');
  const { read } = new TextEncoder().encodeInto(prefix, new Uint8Array(bytes));
  return prefix.slice(0, read);
}

// prepare native copy only after verifying the exact event identity
function strictDisplayEvent(value) {
  const event = strictEvent(value);
  // safe presentation alone never creates an inventory identity
  if (event === undefined) return undefined;
  return {
    ...event,
    title: agentPresentationText(value.title, 256, 'Remote Agent Console').trim() || 'Remote Agent Console',
    body: agentPresentationText(value.body, 2048, 'An agent is ready.')
  };
}

// normalize the exact closable tuple
function exactReference(value) {
  // reject non-record or incomplete identity
  if (!isRecord(value)
    || !isAgentDisplayTag(value.displayTag)
    || typeof value.eventId !== 'string' || value.eventId.length > 128 || !SAFE_EVENT_ID.test(value.eventId)
    || !isBoundedText(value.eventEpoch, 64) || value.eventEpoch.length < 16
    || !isPositiveSafeInteger(value.eventSequence)) return undefined;
  const cursor = agentCursor(value.cursor);
  // reject malformed extended identities
  if (Object.hasOwn(value, 'cursor') && cursor === undefined) return undefined;
  return {
    displayTag: value.displayTag,
    eventId: value.eventId,
    eventEpoch: value.eventEpoch,
    eventSequence: value.eventSequence,
    ...(cursor === undefined ? {} : { cursor })
  };
}

// compare exact notification identities
function exactMatch(left, right) {
  return left.displayTag === right.displayTag
    && left.eventId === right.eventId
    && left.eventEpoch === right.eventEpoch
    && left.eventSequence === right.eventSequence
    && (right.cursor === undefined ? left.cursor === undefined : left.cursor?.proof === right.cursor.proof
      && left.cursor.installationId === right.cursor.installationId && left.cursor.scopeId === right.cursor.scopeId
      && left.cursor.ordinal === right.cursor.ordinal && left.cursor.eventHash === right.cursor.eventHash);
}

// restrict exact display authority to nonempty owned tags
function isAgentDisplayTag(value) {
  return isBoundedText(value, 256) && value.length > STRICT_TAG_PREFIX.length && value.startsWith(STRICT_TAG_PREFIX);
}

// validate a committed watermark independently from any displayed issuance
function agentFrontier(value) {
  // enforce the bounded installation and lifetime namespace
  if (!isRecord(value) || Object.keys(value).length !== 3
    || typeof value.installationId !== 'string' || !CURSOR_TOKEN.test(value.installationId)
    || typeof value.scopeId !== 'string' || !CURSOR_TOKEN.test(value.scopeId)
    || !isPositiveSafeInteger(value.acknowledgedThrough)) return undefined;
  return { installationId: value.installationId, scopeId: value.scopeId, acknowledgedThrough: value.acknowledgedThrough };
}

// classify freshness without ordering opaque epochs or ids
function eventOrder(incoming, current) {
  // reject a mismatched entity as unknown
  if (incoming.entityId !== current.entityId) return 'unknown';
  // preserve exact identity
  if (incoming.eventId === current.eventId && incoming.eventEpoch === current.eventEpoch && incoming.eventSequence === current.eventSequence) return 'exact';
  // refuse to order different process epochs
  if (incoming.eventEpoch !== current.eventEpoch) return 'unknown';
  // compare only sequences within one epoch and entity
  if (incoming.eventSequence > current.eventSequence) return 'newer';
  // retain a known newer event
  if (incoming.eventSequence < current.eventSequence) return 'older';
  return 'conflict';
}

// encode the frozen length-prefixed digest tuple
function digestInput(value) {
  const parts = [value.schemaVersion, value.entityId, value.eventId, value.eventEpoch, value.eventSequence].map(part => String(part ?? ''));
  return parts.map(part => `${new TextEncoder().encode(part).byteLength}:${part}`).join('');
}

// require one canonical compatibility identity
function hasCompatibilityIdentity(value) {
  // reject incomplete or unbounded future identities
  if (!isRecord(value)
    || !isPositiveSafeInteger(value.schemaVersion)
    || !isBoundedText(value.entityId, 256)
    || typeof value.eventId !== 'string' || value.eventId.length > 128 || !SAFE_EVENT_ID.test(value.eventId)
    || !isBoundedText(value.eventEpoch, 64) || value.eventEpoch.length < 16
    || !isPositiveSafeInteger(value.eventSequence)) return false;
  return true;
}

// derive a deterministic content-free event tag
async function compatibilityTag(value) {
  const bytes = new TextEncoder().encode(digestInput(value));
  const digest = new Uint8Array(await self.crypto.subtle.digest('SHA-256', bytes)).slice(0, 16);
  let binary = '';
  // encode each digest byte without exposing event content
  for (const byte of digest) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `${COMPAT_TAG_PREFIX}${encoded}`;
}

// normalize displayed strict data after worker restarts
function displayedEvent(notification) {
  const parsed = strictEvent(notification?.data);
  // require the stored actual tag to equal the tray resource
  if (parsed === undefined || parsed.displayTag !== notification.tag) return undefined;
  return { ...parsed, nativeFallbackAttempted: notification.data.nativeFallbackAttempted === true };
}

// construct bounded notification data without presentation content
function strictNotificationData(event, actualDisplayTag, nativeFallbackAttempted) {
  return {
    schemaVersion: PROTOCOL_VERSION,
    eventId: event.eventId,
    eventEpoch: event.eventEpoch,
    eventSequence: event.eventSequence,
    entityId: event.entityId,
    kind: event.kind,
    generatedAt: event.generatedAt,
    tag: event.tag,
    logicalTag: event.tag,
    displayTag: actualDisplayTag,
    agentId: event.agentId,
    url: notificationRoute(event),
    ...(event.cursor === undefined ? {} : { cursor: event.cursor }),
    ...(event.worktreeId === undefined ? {} : { worktreeId: event.worktreeId }),
    nativeFallbackAttempted
  };
}

// read the mirrored sound preference without gating visibility
async function soundPreference() {
  try {
    return { known: true, muted: Boolean(await caches.match('/__rac/notification-sounds-muted', { cacheName: 'rac-preferences' })) };
  } catch {
    return { known: false, muted: false };
  }
}

// create an opaque local journal id
function diagnosticId() {
  const random = typeof self.crypto.randomUUID === 'function' ? self.crypto.randomUUID() : Math.random().toString(36).slice(2);
  return `w-${Date.now().toString(36)}-${random}`.slice(0, 128);
}

// open the bounded diagnostic database
function openDiagnosticDatabase() {
  return new Promise((resolve, reject) => {
    // reject unavailable local storage
    if (typeof indexedDB === 'undefined') {
      reject(new Error('indexeddb unavailable'));
      return;
    }
    const request = indexedDB.open(DIAGNOSTIC_DATABASE, 1);
    // create the frozen v1 store
    request.onupgradeneeded = () => {
      const database = request.result;
      // create the store once
      if (!database.objectStoreNames.contains(DIAGNOSTIC_STORE)) database.createObjectStore(DIAGNOSTIC_STORE, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('indexeddb open failed'));
  });
}

// append one allowlisted diagnostic record and enforce retention
async function writeDiagnostic(fields) {
  const database = await openDiagnosticDatabase();
  const record = { id: diagnosticId(), stage: fields.stage, at: Date.now() };
  // copy only bounded event identity
  if (isIdentifier(fields.eventId, 128)) record.eventId = fields.eventId;
  // copy only bounded event epoch
  if (isIdentifier(fields.eventEpoch, 64)) record.eventEpoch = fields.eventEpoch;
  // copy only a valid sequence
  if (isPositiveSafeInteger(fields.eventSequence)) record.eventSequence = fields.eventSequence;
  // copy only a known kind
  if (VALID_KINDS.has(fields.kind)) record.kind = fields.kind;
  // copy only bounded status classes
  if (isIdentifier(fields.status, 128)) record.status = fields.status;
  // copy only bounded attempt counts
  if (Number.isSafeInteger(fields.attempt) && fields.attempt > 0 && fields.attempt <= 2) record.attempt = fields.attempt;
  try {
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(DIAGNOSTIC_STORE, 'readwrite');
      const store = transaction.objectStore(DIAGNOSTIC_STORE);
      const request = store.getAll();
      // prune expired and excess records before insertion
      request.onsuccess = () => {
        const cutoff = Date.now() - DIAGNOSTIC_MAX_AGE_MS;
        const existing = Array.isArray(request.result) ? request.result : [];
        const retained = [];
        // remove expired records
        for (const candidate of existing) {
          // delete malformed or expired records
          if (!isRecord(candidate) || !isPositiveSafeInteger(candidate.at) || candidate.at < cutoff) store.delete(candidate?.id);
          else retained.push(candidate);
        }
        retained.sort((left, right) => left.at - right.at);
        const overflow = Math.max(0, retained.length + 1 - DIAGNOSTIC_LIMIT);
        // remove the oldest records over the cap
        for (let index = 0; index < overflow; index += 1) store.delete(retained[index].id);
        store.put(record);
      };
      request.onerror = () => reject(request.error ?? new Error('indexeddb read failed'));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('indexeddb write failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('indexeddb write aborted'));
    });
  } finally {
    database.close();
  }
}

// isolate journal failures from notification delivery
async function journal(fields) {
  try {
    await writeDiagnostic(fields);
  } catch {
    // ignore diagnostic failures
  }
}

// track best-effort persistence outside the operation queue
function startJournal(fields) {
  const operation = journal(fields);
  pendingDiagnostics.add(operation);
  void operation.finally(() => pendingDiagnostics.delete(operation));
  return operation;
}

// bound event lifetime without blocking later queue positions
function diagnosticLifetime() {
  const operations = [...pendingDiagnostics];
  // skip the timer when no persistence remains
  if (operations.length === 0) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, DIAGNOSTIC_LIFETIME_MS);
    void Promise.allSettled(operations).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// keep diagnostic metadata content-free
function diagnosticFields(event) {
  // omit identity for legacy or malformed events
  if (event === undefined) return {};
  return {
    eventId: event.eventId,
    eventEpoch: event.eventEpoch,
    eventSequence: event.eventSequence,
    kind: event.kind
  };
}

// attempt one visible display and one minimal retry
async function showWithMinimalRetry(title, options, event, recordReceipt) {
  const fields = diagnosticFields(event);
  let first;
  try {
    first = Promise.resolve(self.registration.showNotification(title, options));
  } catch (error) {
    first = Promise.reject(error);
  }
  const started = Promise.all([
    ...(recordReceipt ? [startJournal({ stage: 'worker_received', ...fields })] : []),
    startJournal({ stage: 'show_started', attempt: 1, ...fields })
  ]);
  void started;
  try {
    await first;
    void startJournal({ stage: 'show_succeeded', attempt: 1, status: 'shown', ...fields });
    return;
  } catch {
    void startJournal({ stage: 'show_failed', attempt: 1, status: 'show-rejected', ...fields });
  }
  const minimalOptions = {
    body: typeof options.body === 'string' ? options.body : 'An agent is ready.',
    ...(options.tag === undefined ? {} : { tag: options.tag }),
    silent: options.silent === true,
    renotify: false,
    // retain exact ownership even when optional presentation settings fail
    data: event === undefined ? updateIdentity(options.data) ?? { url: safeRoute(options.data?.url) } : strictNotificationData(event, options.tag, options.data?.nativeFallbackAttempted === true)
  };
  let second;
  try {
    second = Promise.resolve(self.registration.showNotification(title, minimalOptions));
  } catch (error) {
    second = Promise.reject(error);
  }
  void startJournal({ stage: 'show_started', attempt: 2, ...fields });
  try {
    await second;
    void startJournal({ stage: 'show_succeeded', attempt: 2, status: 'shown-minimal', ...fields });
  } catch (error) {
    void startJournal({ stage: 'show_failed', attempt: 2, status: 'show-rejected', ...fields });
    throw error;
  }
}

// enumerate notifications inside the serialized critical section
async function currentNotifications() {
  return await self.registration.getNotifications();
}

// index cached proof by installation and agent lifetime
function agentReceiptKey(cursor) { return `${cursor.installationId}:${cursor.scopeId}`; }

// read bounded local acknowledgement proof without waking the server
async function storedAgentReceipts() {
  const response = await caches.match(AGENT_RECEIPT_STATE_PATH, { cacheName: AGENT_RECEIPT_CACHE });
  const value = response === undefined ? [] : await response.json();
  const entries = new Map();
  // ignore damaged or oversized cache data
  if (!Array.isArray(value) || value.length > AGENT_RECEIPT_LIMIT) return entries;
  const now = Date.now();
  // accept only still-relevant proof cached by a signed-in visit
  for (const entry of value) {
    const cursor = agentCursor(entry?.cursor);
    // continue honoring exact receipts persisted by the previous worker
    const frontier = agentFrontier(entry?.frontier) ?? (cursor === undefined ? undefined : {
      installationId: cursor.installationId, scopeId: cursor.scopeId, acknowledgedThrough: cursor.ordinal
    });
    // discard proofs beyond the original push delivery window
    if (frontier !== undefined && isPositiveSafeInteger(entry.expiresAt) && entry.expiresAt > now && entry.expiresAt <= now + AGENT_RECEIPT_LIFETIME_MS) {
      entries.set(agentReceiptKey(frontier), { frontier, expiresAt: entry.expiresAt });
    }
  }
  return entries;
}

// test a delayed alert against locally persisted proof for its exact scope
async function agentEventAcknowledged(cursor) {
  // older event envelopes lack durable lifetime authority
  if (cursor === undefined) return false;
  try {
    const entries = await storedAgentReceipts();
    return (entries.get(agentReceiptKey(cursor))?.frontier.acknowledgedThrough ?? 0) >= cursor.ordinal;
  } catch {
    return false;
  }
}

// retain server-proved acknowledgement before closing the local display
async function rememberAgentReceipts(frontiers, current) {
  // exact closure alone does not grant persistent watermark authority
  if (frontiers.length === 0) return true;
  try {
    const entries = await storedAgentReceipts();
    const expiresAt = Date.now() + AGENT_RECEIPT_LIFETIME_MS;
    // merge monotonically per scope across signed-in page visits
    for (const frontier of frontiers) {
      const key = agentReceiptKey(frontier);
      const existing = entries.get(key);
      // neither lower nor repeated frontiers extend the original push window
      if (existing !== undefined && existing.frontier.acknowledgedThrough >= frontier.acknowledgedThrough) continue;
      entries.delete(key);
      entries.set(key, { frontier, expiresAt });
    }
    // evict only the oldest local cache proofs beyond the bounded budget
    while (entries.size > AGENT_RECEIPT_LIMIT) entries.delete(entries.keys().next().value);
    // enumeration and cache reads may outlive the requesting session
    if (!await current()) return false;
    const cache = await caches.open(AGENT_RECEIPT_CACHE);
    // check again after acquiring the cache before initiating a write
    if (!await current()) return false;
    await cache.put(AGENT_RECEIPT_STATE_PATH, new Response(JSON.stringify([...entries.values()])));
  } catch {
    // current exact closure still works if local persistence is unavailable
  }
  return true;
}

// show one validated event under strict or compatibility identity
async function displayStrictEvent(event, source) {
  // suppress a matching delayed push without making a network request
  if (await agentEventAcknowledged(event.cursor)) return { outcome: 'stale', audibleClaim: false, displayTag: event.displayTag, event };
  let notifications;
  let enumerationAvailable = true;
  try {
    notifications = await currentNotifications();
  } catch (error) {
    // page callers must fail open outside the strict namespace
    if (source === 'page') throw error;
    notifications = [];
    enumerationAvailable = false;
  }
  const occupied = notifications.find(notification => notification.tag === event.displayTag);
  const current = displayedEvent(occupied);
  const order = occupied === undefined ? 'new' : current === undefined ? 'unknown' : eventOrder(event, current);
  // avoid re-showing an exact page duplicate
  if (source === 'page' && order === 'exact') return { outcome: 'duplicate', audibleClaim: false, displayTag: event.displayTag, event };
  // reject a provably older page request
  if (source === 'page' && order === 'older') return { outcome: 'stale', audibleClaim: false, displayTag: event.displayTag, event };
  const compatible = !enumerationAvailable || order === 'older' || order === 'conflict' || order === 'unknown';
  const actualDisplayTag = compatible ? await compatibilityTag(event) : event.displayTag;
  const preference = await soundPreference();
  const pageDisplay = source === 'page';
  const exactDuplicate = order === 'exact';
  const preserveFallback = exactDuplicate && current?.nativeFallbackAttempted === true;
  const silent = pageDisplay || compatible || exactDuplicate || preference.muted;
  const renotify = !pageDisplay && order === 'newer' && !preference.muted;
  const data = strictNotificationData(event, actualDisplayTag, preserveFallback);
  await showWithMinimalRetry(event.title, {
    body: event.body,
    tag: actualDisplayTag,
    icon: '/favicon.svg',
    badge: '/notification-badge.png',
    timestamp: event.generatedAt,
    silent,
    renotify,
    requireInteraction: event.kind === 'question',
    data
  }, event, source === 'push');
  return {
    outcome: 'displayed',
    // the page still gates its claim on the current local sound preference
    audibleClaim: pageDisplay && !preference.muted,
    displayTag: actualDisplayTag,
    event
  };
}

// make malformed and legacy pushes visibly conservative
async function displayLoosePush(value) {
  const payload = isRecord(value) ? value : {};
  const isVersioned = payload.schemaVersion !== undefined || (typeof payload.tag === 'string' && payload.tag.startsWith(STRICT_TAG_PREFIX));
  const actualTag = isVersioned
    ? hasCompatibilityIdentity(payload) ? await compatibilityTag(payload) : undefined
    : isBoundedText(payload.tag, 256) ? payload.tag : undefined;
  const title = isPresentationText(payload.title, 256) ? payload.title : 'Remote Agent Console';
  const body = isPresentationText(payload.body, 2048, true) ? payload.body : 'An agent is ready.';
  const worktreeId = isBoundedText(payload.worktreeId, 512) ? payload.worktreeId : undefined;
  const route = worktreeId === undefined ? safeRoute(payload.url) : `/#worktree=${encodeURIComponent(worktreeId)}`;
  const timestamp = isPositiveSafeInteger(payload.sentAt) ? payload.sentAt : undefined;
  const preference = await soundPreference();
  await showWithMinimalRetry(title, {
    body,
    ...(actualTag === undefined ? {} : { tag: actualTag }),
    icon: '/favicon.svg',
    badge: '/notification-badge.png',
    timestamp,
    silent: isVersioned || preference.muted,
    renotify: false,
    requireInteraction: payload.kind === 'question',
    data: { url: route, kind: typeof payload.kind === 'string' ? payload.kind : undefined, worktreeId }
  }, undefined, true);
}

// parse push data without allowing malformed JSON to consume delivery
function pushPayload(event) {
  try {
    const parsed = event.data?.json();
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// notify controlled pages using event identity only
async function postDisplayedEvent(result) {
  const event = result.event;
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: false }).catch(() => []);
  // notify every controlled window without presentation content
  for (const client of windows) {
    try {
      client.postMessage({
        type: 'rac-notification-displayed',
        protocolVersion: PROTOCOL_VERSION,
        eventId: event.eventId,
        eventEpoch: event.eventEpoch,
        eventSequence: event.eventSequence,
        entityId: event.entityId,
        displayTag: result.displayTag
      });
    } catch {
      // ignore a page that disappeared after enumeration
    }
  }
}

// handle one received push inside its own queue position
async function handlePush(event) {
  const payload = pushPayload(event);
  // reserve the update kind and tag namespace for the system update protocol
  if (payload.kind === 'update' || typeof payload.tag === 'string' && payload.tag.startsWith(UPDATE_TAG_PREFIX)) {
    await displaySystemUpdate(payload);
    return;
  }
  const parsed = strictDisplayEvent(payload);
  // retain legacy and malformed visibility
  if (parsed === undefined) {
    await displayLoosePush(payload);
    return;
  }
  const result = await displayStrictEvent(parsed, 'push');
  // a fenced push did not create a display worth reconciling
  if (result.outcome === 'displayed') await postDisplayedEvent(result);
}

// measure serialized request bytes
function requestBytes(value) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

// validate one page-to-worker request
function workerRequest(value) {
  // reject malformed common fields
  if (!isRecord(value)
    || value.protocolVersion !== PROTOCOL_VERSION
    || !isIdentifier(value.requestId, 128)
    || !VALID_OPERATIONS.has(value.operation)
    || (value.soundRequested !== undefined && typeof value.soundRequested !== 'boolean')) return undefined;
  const byteLimit = value.operation === 'reconcile' || value.operation === 'acknowledge' ? MAX_RECONCILE_BYTES : MAX_RPC_BYTES;
  // reject oversized serialized requests
  if (requestBytes(value) > byteLimit) return undefined;
  // accept a content-free capability query
  if (value.operation === 'capabilities') return { requestId: value.requestId, operation: value.operation };
  // accept only validated content free update snapshots
  if (value.operation === 'reconcile-updates') {
    const snapshot = updateSnapshot(value.snapshot);
    return snapshot === undefined ? undefined : { requestId: value.requestId, operation: value.operation, snapshot };
  }
  // validate a display event
  if (value.operation === 'display') {
    const event = strictDisplayEvent(value.event);
    // reject invalid display metadata
    if (event === undefined) return undefined;
    return { protocolVersion: PROTOCOL_VERSION, requestId: value.requestId, operation: value.operation, event, soundRequested: value.soundRequested === true };
  }
  // validate an exact close or sound request
  if (value.operation === 'close' || value.operation === 'sound-fallback') {
    const event = exactReference(value.event);
    // exact close requires the same confirmation as batched reconciliation
    if (event === undefined || value.operation === 'close' && value.sessionGuard !== true) return undefined;
    return { protocolVersion: PROTOCOL_VERSION, requestId: value.requestId, operation: value.operation, event,
      soundRequested: value.soundRequested === true, sessionGuard: value.operation === 'close'
    };
  }
  // validate an optional actual-tag inventory cursor
  if (value.operation === 'inventory') {
    // reject unbounded or foreign cursors
    if (value.cursor !== undefined && !isAgentDisplayTag(value.cursor)) return undefined;
    return { protocolVersion: PROTOCOL_VERSION, requestId: value.requestId, operation: value.operation, ...(value.cursor === undefined ? {} : { cursor: value.cursor }) };
  }
  // reject unguarded or malformed reconciliation before it enters the queue
  if (value.sessionGuard !== true || !Array.isArray(value.entries) || value.entries.length > MAX_RECONCILE_ENTRIES || !isIdentifier(value.snapshotToken, 128)) return undefined;
  const entries = value.entries.map(exactReference);
  // reject any invalid candidate
  if (entries.some(entry => entry === undefined)) return undefined;
  // require the new committed frontier and session protocol together
  if (value.operation === 'acknowledge') {
    // reject unsigned, oversized, or malformed frontier envelopes
    if (!Array.isArray(value.frontiers) || value.frontiers.length > MAX_RECONCILE_ENTRIES) return undefined;
    const frontiers = value.frontiers.map(agentFrontier);
    // bind each candidate to the complete server-proved inventory tuple
    if (frontiers.some(frontier => frontier === undefined) || value.entries.some(entry => !isBoundedText(entry.entityId, 256)
      || !VALID_KINDS.has(entry.kind) || entry.cursor === undefined && entry.kind !== 'question' && entry.kind !== 'finished')) return undefined;
    return { protocolVersion: PROTOCOL_VERSION, requestId: value.requestId, operation: value.operation,
      entries: entries.map((entry, index) => ({ ...entry, entityId: value.entries[index].entityId, kind: value.entries[index].kind })),
      frontiers, snapshotToken: value.snapshotToken, sessionGuard: true
    };
  }
  return { protocolVersion: PROTOCOL_VERSION, requestId: value.requestId, operation: value.operation, entries, snapshotToken: value.snapshotToken, sessionGuard: true };
}

// verify that a message source belongs to this origin
function validMessageSource(source) {
  try {
    return typeof source?.url === 'string' && new URL(source.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

// require a live reply from the originating page directly before mutation
function workerSession(port, requestId) {
  let cancelled = false;
  let challenge = 0;
  let finish;
  // accept only responses correlated on this request's private port
  port.onmessage = event => {
    const value = event.data;
    // ignore responses from an unrelated message exchange
    if (value?.requestId !== requestId) return;
    // cancellation is observable while the request waits in the worker queue
    if (value.type === 'cancel') {
      cancelled = true;
      finish?.(false);
    } else if (!cancelled && value.type === 'session-current' && value.challenge === challenge) finish?.(true);
  };
  return {
    // send a new challenge after any read that can outlive the page
    current: () => {
      // a cancelled request cannot regain authority in this queue position
      if (cancelled) return Promise.resolve(false);
      return new Promise(resolve => {
        challenge += 1;
        const timer = setTimeout(() => finish?.(false), SESSION_CONFIRM_TIMEOUT_MS);
        finish = allowed => {
          clearTimeout(timer);
          finish = undefined;
          resolve(allowed);
        };
        try { port.postMessage({ type: 'confirm-session', requestId, challenge }); }
        catch { finish(false); }
      });
    },
    // release this operation's private receiver after its last mutation
    release: () => { port.onmessage = null; }
  };
}

// return bounded acknowledgement identity
function eventResult(outcome, event, audibleClaim = false, displayTag = event.displayTag) {
  return {
    outcome,
    audibleClaim,
    eventId: event.eventId,
    eventEpoch: event.eventEpoch,
    eventSequence: event.eventSequence,
    displayTag
  };
}

// close one exact displayed notification
async function closeExact(event, current) {
  const notifications = await currentNotifications();
  const candidate = notifications.find(notification => notification.tag === event.displayTag);
  // report an absent tray resource
  if (candidate === undefined) return eventResult('not-found', event);
  const displayed = exactReference(candidate.data);
  // retain a mismatched or malformed occupant
  if (displayed === undefined || !exactMatch(displayed, event) || candidate.tag !== displayed.displayTag) return eventResult('retained', event);
  // confirmation follows the awaited tray lookup
  if (!await current?.()) return eventResult('unavailable', event);
  candidate.close();
  return eventResult('closed', event);
}

// reconcile only exact obsolete candidates
async function reconcileExact(request, current) {
  const notifications = request.entries.length === 0 ? [] : await currentNotifications();
  const unavailable = { outcome: 'unavailable', audibleClaim: false, snapshotToken: request.snapshotToken };
  // never mutate when the originating page lacks a confirmation channel
  if (current === undefined) return unavailable;
  // persist only explicitly committed frontiers from the authenticated page
  if (request.frontiers !== undefined && !await rememberAgentReceipts(request.frontiers, current)) return unavailable;
  // an awaited queue position, tray lookup, or receipt write can outlive the session
  if (!await current()) return unavailable;
  let closed = 0;
  let retained = 0;
  // inspect each page-proved obsolete identity
  for (const event of request.entries) {
    const candidate = notifications.find(notification => notification.tag === event.displayTag);
    // skip absent notifications
    if (candidate === undefined) continue;
    const displayed = request.operation === 'acknowledge' ? displayedEvent(candidate) : exactReference(candidate.data);
    // retain mismatched occupants
    if (displayed === undefined || !exactMatch(displayed, event) || candidate.tag !== displayed.displayTag
      || request.operation === 'acknowledge' && (displayed.entityId !== event.entityId || displayed.kind !== event.kind)) {
      retained += 1;
      continue;
    }
    candidate.close();
    closed += 1;
  }
  return { outcome: closed > 0 ? 'closed' : retained > 0 ? 'retained' : 'not-found', audibleClaim: false, snapshotToken: request.snapshotToken };
}

// expose one content-free strict inventory identity
function inventoryEntry(notification) {
  const event = displayedEvent(notification);
  // omit legacy, future, and ambiguous stored data
  if (event === undefined) return undefined;
  return {
    displayTag: event.displayTag,
    entityId: event.entityId,
    eventId: event.eventId,
    eventEpoch: event.eventEpoch,
    eventSequence: event.eventSequence,
    kind: event.kind,
    ...(event.cursor === undefined ? {} : { cursor: event.cursor })
  };
}

// list one bounded page of worker-owned identities
async function listInventory(request) {
  const notifications = await currentNotifications();
  const available = notifications
    .map(inventoryEntry)
    .filter(entry => entry !== undefined && (request.cursor === undefined || entry.displayTag > request.cursor))
    .sort((left, right) => left.displayTag < right.displayTag ? -1 : left.displayTag > right.displayTag ? 1 : 0);
  const entries = [];
  // stop before either response bound
  for (const entry of available) {
    // reserve the cursor when another entry would remain
    const wouldHaveMore = entries.length + 1 < available.length || entries.length + 1 >= MAX_INVENTORY_ENTRIES;
    const nextEntries = [...entries, entry];
    const candidate = acknowledgement(request.requestId, {
      outcome: 'listed',
      audibleClaim: false,
      entries: nextEntries,
      ...(wouldHaveMore ? { nextCursor: entry.displayTag } : {})
    });
    // retain the last response below the byte ceiling
    if (requestBytes(candidate) > MAX_INVENTORY_ACK_BYTES) break;
    entries.push(entry);
    // enforce the count ceiling
    if (entries.length >= MAX_INVENTORY_ENTRIES) break;
  }
  const hasMore = entries.length < available.length;
  return {
    outcome: 'listed',
    audibleClaim: false,
    entries,
    ...(hasMore && entries.length > 0 ? { nextCursor: entries[entries.length - 1].displayTag } : {})
  };
}

// attempt native sound once for an exact current display
async function soundFallback(event) {
  const notifications = await currentNotifications();
  const candidate = notifications.find(notification => notification.tag === event.displayTag);
  // report an absent tray resource
  if (candidate === undefined) return eventResult('not-found', event);
  const displayed = strictEvent(candidate.data);
  // refuse to mutate a newer or malformed occupant
  if (displayed === undefined || !exactMatch(displayed, event) || candidate.tag !== displayed.displayTag) return eventResult('stale', event);
  // fence a compatibility alert behind strict same-epoch progress
  const newerDisplayed = notifications.some(notification => {
    const current = displayedEvent(notification);
    return current !== undefined
      && current.entityId === displayed.entityId
      && current.eventEpoch === displayed.eventEpoch
      && current.eventSequence > displayed.eventSequence;
  });
  // refuse stale sound without ordering equal or cross-epoch alerts
  if (newerDisplayed) return eventResult('stale', event);
  const preference = await soundPreference();
  // refuse fallback when mute cannot be authoritatively rechecked
  if (!preference.known) return eventResult('unavailable', event);
  // honor the current muted preference
  if (preference.muted) return eventResult('muted', event);
  // refuse a repeated native attempt after restart or retry
  if (candidate.data.nativeFallbackAttempted === true) return eventResult('duplicate', event);
  const data = { ...candidate.data, nativeFallbackAttempted: true };
  let show;
  try {
    show = Promise.resolve(self.registration.showNotification(candidate.title, {
      body: candidate.body,
      tag: candidate.tag,
      icon: candidate.icon || '/favicon.svg',
      badge: candidate.badge || '/notification-badge.png',
      timestamp: candidate.timestamp,
      silent: false,
      renotify: true,
      requireInteraction: candidate.requireInteraction,
      data
    }));
  } catch (error) {
    show = Promise.reject(error);
  }
  const fields = diagnosticFields(displayed);
  void startJournal({ stage: 'show_started', attempt: 1, ...fields });
  try {
    await show;
    void startJournal({ stage: 'show_succeeded', attempt: 1, status: 'native-fallback', ...fields });
  } catch (error) {
    void startJournal({ stage: 'show_failed', attempt: 1, status: 'show-rejected', ...fields });
    throw error;
  }
  return eventResult('displayed', event, false);
}

// execute one validated page operation
async function handleWorkerRequest(request, current) {
  // verify support before the page enrolls this subscription for update pushes
  if (request.operation === 'capabilities') return { outcome: 'capable', systemUpdateProtocol: PROTOCOL_VERSION, agentNotificationProtocol: 2, agentReconciliationProtocol: 2 };
  // update snapshots can retire notifications without creating a display
  if (request.operation === 'reconcile-updates') return await reconcileSystemUpdates(request.snapshot);
  // display through the same serialized arbiter
  if (request.operation === 'display') {
    const result = await displayStrictEvent(request.event, 'page');
    return eventResult(result.outcome, request.event, result.audibleClaim && request.soundRequested, result.displayTag);
  }
  // close only exact identity
  if (request.operation === 'close') return await closeExact(request.event, current);
  // keep server-proved dismissal separate from ordinary local relevance
  if (request.operation === 'reconcile' || request.operation === 'acknowledge') return await reconcileExact(request, current);
  // list worker-owned identities without mutation
  if (request.operation === 'inventory') return await listInventory(request);
  return await soundFallback(request.event);
}

// build an allowlisted worker acknowledgement
function acknowledgement(requestId, result) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    requestId,
    outcome: result.outcome,
    audibleClaim: result.audibleClaim === true,
    ...(result.systemUpdateProtocol === undefined ? {} : { systemUpdateProtocol: result.systemUpdateProtocol }),
    ...(result.agentNotificationProtocol === undefined ? {} : { agentNotificationProtocol: result.agentNotificationProtocol }),
    ...(result.agentReconciliationProtocol === undefined ? {} : { agentReconciliationProtocol: result.agentReconciliationProtocol }),
    ...(result.eventId === undefined ? {} : { eventId: result.eventId }),
    ...(result.eventEpoch === undefined ? {} : { eventEpoch: result.eventEpoch }),
    ...(result.eventSequence === undefined ? {} : { eventSequence: result.eventSequence }),
    ...(result.displayTag === undefined ? {} : { displayTag: result.displayTag }),
    ...(result.snapshotToken === undefined ? {} : { snapshotToken: result.snapshotToken }),
    ...(result.entries === undefined ? {} : { entries: result.entries }),
    ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor })
  };
}

// send one acknowledgement without extending queue ownership
function reply(port, message) {
  // ignore missing reply channels
  if (typeof port?.postMessage !== 'function') return;
  port.postMessage(message);
}

// install immediately under the existing update policy
self.addEventListener('install', () => self.skipWaiting());

// claim same-origin pages after activation
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

// retain a fetch handler for worker registration behavior
self.addEventListener('fetch', () => {});

// display every received push inside its own operation promise
self.addEventListener('push', event => {
  const operation = enqueueOperation(async () => await handlePush(event));
  const lifetime = operation.then(
    result => diagnosticLifetime().then(() => result),
    error => diagnosticLifetime().then(() => { throw error; })
  );
  event.waitUntil(lifetime);
});

// arbitrate healthy page display, close, reconciliation, and sound fallback
self.addEventListener('message', event => {
  const port = event.ports?.[0];
  const requestId = isIdentifier(event.data?.requestId, 128) ? event.data.requestId : 'invalid';
  const request = validMessageSource(event.source) ? workerRequest(event.data) : undefined;
  // reject invalid requests before queue entry
  if (request === undefined || request.sessionGuard && typeof port?.postMessage !== 'function') {
    const response = Promise.resolve().then(() => reply(port, acknowledgement(requestId, { outcome: 'invalid', audibleClaim: false })));
    event.waitUntil?.(response);
    return;
  }
  const session = request.sessionGuard ? workerSession(port, request.requestId) : undefined;
  const current = session?.current;
  // a capability read has no tray or cache ownership
  const operation = request.operation === 'capabilities' ? handleWorkerRequest(request, current) : enqueueOperation(async () => await handleWorkerRequest(request, current));
  const response = operation.then(
    result => acknowledgement(request.requestId, result),
    () => acknowledgement(request.requestId, { outcome: 'unavailable', audibleClaim: false, ...(request.event ?? {}), ...(request.snapshotToken === undefined ? {} : { snapshotToken: request.snapshotToken }) })
  );
  const lifetime = response.then(message => reply(port, message)).finally(() => session?.release()).then(async () => await diagnosticLifetime());
  event.waitUntil?.(lifetime);
});

// request authenticated resynchronization without mutating subscriptions
self.addEventListener('pushsubscriptionchange', event => {
  const operation = self.clients.matchAll({ type: 'window', includeUncontrolled: false }).then(windows => {
    // notify each controlled page with a content-free hint
    for (const client of windows) client.postMessage({ type: 'rac-push-subscription-change', protocolVersion: PROTOCOL_VERSION });
  });
  event.waitUntil(operation);
});

// route clicks to a safe same-origin destination
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const data = isRecord(event.notification.data) ? event.notification.data : {};
    const destination = notificationRoute(data);
    const url = new URL(destination, self.location.origin).href;
    const existing = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = existing.find(candidate => {
      try {
        return new URL(candidate.url).origin === self.location.origin;
      } catch {
        return false;
      }
    });
    // focus an existing same-origin window when possible
    if (client !== undefined) {
      const target = await client.navigate(url).catch(() => client);
      return (target?.focus() ?? Promise.resolve()).catch(() => self.clients.openWindow(url));
    }
    return self.clients.openWindow(url);
  })());
});
