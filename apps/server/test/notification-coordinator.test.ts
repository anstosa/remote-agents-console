import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureNotificationInventory, disposeNotificationCoordinator, listenForWorkerNotificationDisplays, reconcileNotificationSnapshot, startNotificationReconciliation } from '../../web/src/notification-coordinator.js';

const epoch = '11111111-1111-4111-8111-111111111111';
const otherEpoch = '22222222-2222-4222-8222-222222222222';

// keep a complete server event while varying its exact identity
const event = (overrides: Record<string, unknown> = {}) => ({ schemaVersion: 1 as const, entityId: 'agent:one', agentId: 'one', eventId: 'turn-one', eventEpoch: epoch, eventSequence: 2, generatedAt: 1_800_000_000_000, kind: 'finished' as const, tag: 'agent-status-one', displayTag: 'rac-v1-agent-status-one', url: '/#agent=one', ...overrides });

// expose only the worker inventory's content-free fields
const entry = (overrides: Record<string, unknown> = {}) => ({ displayTag: 'rac-v1-agent-status-one', entityId: 'agent:one', eventId: 'turn-one', eventEpoch: epoch, eventSequence: 2, kind: 'finished' as const, ...overrides });

type Message = { operation: string; requestId: string; snapshotToken?: string; cursor?: string; event?: ReturnType<typeof event>; entries?: ReturnType<typeof entry>[] };
type Reply = Record<string, unknown>;

// exercise the page protocol without replacing its ownership or relevance logic
const browser = (respond: (message: Message) => Reply | Promise<Reply>) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  const messages: Message[] = [];
  class Channel {
    port1 = { onmessage: null as ((message: { data: unknown }) => void) | null, close: vi.fn(), postMessage: vi.fn() };
    port2 = { postMessage: (data: unknown) => { queueMicrotask(() => this.port1.onmessage?.({ data })); } };
  }
  const registration = {
    active: { postMessage: (message: Message, ports: Channel['port2'][]) => {
      messages.push(structuredClone(message));
      const response = message.operation === 'capabilities' ? { outcome: 'capable', audibleClaim: false, systemUpdateProtocol: 1, agentNotificationProtocol: 2, agentReconciliationProtocol: 2 } : respond(message);
      void Promise.resolve(response).then(reply => ports[0]!.postMessage({ protocolVersion: 1, requestId: message.requestId, ...reply }));
    } },
    getNotifications: vi.fn(async () => []),
    showNotification: vi.fn(async () => undefined)
  };
  class NotificationFixture { static permission = 'granted'; }
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('MessageChannel', Channel);
  vi.stubGlobal('Notification', NotificationFixture);
  const serviceWorkers = Object.assign(new EventTarget(), { getRegistration: async () => registration, ready: Promise.resolve(registration) });
  vi.stubGlobal('navigator', { serviceWorker: serviceWorkers });
  return { messages, registration, serviceWorkers };
};

// acknowledge exact closure with the caller's snapshot boundary
const reconciled = (message: Message): Reply => ({ outcome: 'closed', audibleClaim: false, snapshotToken: message.snapshotToken });

// project exact unowned identities from an authoritative legacy dashboard
const legacyAgents = (entries: ReturnType<typeof entry>[]) => entries.map(value => ({
  id: value.entityId.slice('agent:'.length), attention: value.kind, unread: true, completionId: value.eventId,
  notificationEvent: event({ ...value, agentId: value.entityId.slice('agent:'.length) }), notificationState: value
}));

// release page-owned requests before restoring the browser globals
afterEach(() => {
  disposeNotificationCoordinator();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('cold notification inventory', () => {
  // authoritative cancellation and remote reads survive uncertainty without resolving questions
  it.each([['finished', false], ['finished', true], ['question', false], ['question', true]] as const)('reconciles a settled %s during resync with prior state: %s', async (kind, known) => {
    const current = event({ kind });
    const harness = browser(message => message.operation === 'inventory' ? { outcome: 'listed', audibleClaim: false, entries: [entry({ kind })] } : reconciled(message));
    const inventory = await captureNotificationInventory();
    // exercise both warm snapshot memory and inventory-only ownership
    if (known) await reconcileNotificationSnapshot([{ id: 'one', attention: kind, unread: true, notificationEvent: current, notificationState: current }], 'known');
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'working', structured: { resyncing: true }, unread: false, notificationState: { eventEpoch: epoch, eventSequence: 3 } }], 'cancelled-or-read', inventory);
    const closed = harness.messages.filter(message => message.operation === 'reconcile').flatMap(message => message.entries ?? []);
    expect(closed.map(value => value.eventId)).toEqual(kind === 'finished' && known ? ['turn-one'] : []);
  });

  // reconnect uncertainty cannot retire an unanswered question or its inventory identity
  it('retains a question through resync until authoritative resolution', async () => {
    const question = event({ kind: 'question' });
    const stored = entry({ kind: 'question' });
    const harness = browser(message => message.operation === 'inventory' ? { outcome: 'listed', audibleClaim: false, entries: [stored] } : reconciled(message));
    const inventory = await captureNotificationInventory();
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'question', notificationEvent: question, notificationState: question }], 'question', inventory);
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'working', structured: { resyncing: true }, notificationState: { eventEpoch: otherEpoch, eventSequence: 1 } }], 'resync');
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'question' }], 'replayed');
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'finished' }], 'resolved');
    expect(harness.messages.filter(message => message.operation === 'reconcile').flatMap(message => message.entries ?? [])).toContainEqual(expect.objectContaining({ eventId: question.eventId }));
  });

  // synthetic work cannot establish a cross-epoch supersession bridge
  it.each([false, true])('does not bridge an inventoried completion through resync with prior state: %s', async known => {
    const harness = browser(message => message.operation === 'inventory' ? { outcome: 'listed', audibleClaim: false, entries: [entry()] } : reconciled(message));
    const inventory = await captureNotificationInventory();
    // exercise inventory-only and previously observed event ownership
    if (known) await reconcileNotificationSnapshot([{ id: 'one', attention: 'finished', unread: true, completionId: 'turn-one', notificationEvent: event(), notificationState: event() }], 'known-completion');
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'working', structured: { resyncing: true }, notificationState: { eventEpoch: otherEpoch, eventSequence: 1 } }], 'resync', inventory);
    const next = event({ eventEpoch: otherEpoch, eventId: 'next-turn' });
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'finished', unread: true, notificationEvent: next, notificationState: next }], 'unproven-turn');
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'working', notificationState: { eventEpoch: otherEpoch, eventSequence: 3 } }], 'real-work');
    const finished = { ...next, eventId: 'real-turn', eventSequence: 4 };
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'finished', unread: true, notificationEvent: finished, notificationState: finished }], 'real-completion');
    expect(harness.messages.filter(message => message.operation === 'reconcile').flatMap(message => message.entries ?? []).some(value => value.eventId === 'turn-one')).toBe(known);
  });

  // a remotely read turn loses its completion id but advances its same-process revision
  it('requires an exact legacy witness before a cold read can close without page enumeration', async () => {
    const harness = browser(message => message.operation === 'inventory' ? { outcome: 'listed', audibleClaim: false, entries: [entry()] } : reconciled(message));
    const inventory = await captureNotificationInventory();
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'finished', unread: false, notificationState: { eventEpoch: epoch, eventSequence: 3 } }], 'fresh-after-inventory', inventory);
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
    await reconcileNotificationSnapshot(legacyAgents([entry()]), 'exact-origin', inventory);
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'finished', unread: false, notificationState: { eventEpoch: epoch, eventSequence: 3 } }], 'read-after-origin');
    expect(harness.messages.filter(message => message.operation === 'reconcile').map(message => message.entries)).toEqual([[entry()]].map(entries => entries.map(({ entityId: _entity, kind: _kind, ...exact }) => exact)));
    expect(harness.registration.getNotifications).not.toHaveBeenCalled();
  });

  // fresh comparable progression proves a question resolved while no window existed
  it('closes a resolved cold question and a removed Agent', async () => {
    const harness = browser(message => message.operation === 'inventory' ? { outcome: 'listed', audibleClaim: false, entries: [entry({ kind: 'question' }), entry({ displayTag: 'rac-v1-agent-status-removed', entityId: 'agent:removed', eventId: 'removed-question', kind: 'question' })] } : reconciled(message));
    const inventory = await captureNotificationInventory();
    await reconcileNotificationSnapshot(legacyAgents([entry({ kind: 'question' }), entry({ displayTag: 'rac-v1-agent-status-removed', entityId: 'agent:removed', eventId: 'removed-question', kind: 'question' })]), 'known-exact', inventory);
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'working', notificationState: { eventEpoch: epoch, eventSequence: 3 } }], 'resolved');
    expect(harness.messages.filter(message => message.operation === 'reconcile').flatMap(message => message.entries ?? [])).toHaveLength(2);
  });

  // unknown epochs and future revisions are not evidence of resolution
  it.each(['unread', 'pending', 'cross-epoch', 'future', 'unknown-entity'] as const)('retains a cold %s alert', async mode => {
    const stored = entry(mode === 'unknown-entity' ? { entityId: 'future:one' } : {});
    const harness = browser(message => message.operation === 'inventory' ? { outcome: 'listed', audibleClaim: false, entries: [stored] } : reconciled(message));
    const inventory = await captureNotificationInventory();
    const current = mode === 'unread' || mode === 'pending'
      ? { id: 'one', attention: 'finished' as const, unread: mode === 'unread', completionId: 'turn-one', notificationEvent: event(), notificationState: { eventEpoch: epoch, eventSequence: 2 } }
      : { id: 'one', attention: 'working' as const, unread: false, notificationState: { eventEpoch: mode === 'cross-epoch' ? otherEpoch : epoch, eventSequence: mode === 'future' ? 1 : 3 } };
    await reconcileNotificationSnapshot([current], mode, inventory);
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
  });

  // capture every bounded page before the authoritative read used for classification
  it('paginates more than one hundred identities before closing exact entries', async () => {
    const entries = Array.from({ length: 205 }, (_, index) => entry({ displayTag: `rac-v1-agent-${String(index).padStart(3, '0')}`, entityId: `agent:removed-${index}`, eventId: `turn-${index}` }));
    const harness = browser(message => {
      // serve successive stable actual-tag pages
      if (message.operation === 'inventory') {
        const remaining = entries.filter(value => message.cursor === undefined || value.displayTag > message.cursor);
        const page = remaining.slice(0, 100);
        return { outcome: 'listed', audibleClaim: false, entries: page, ...(remaining.length > page.length ? { nextCursor: page.at(-1)!.displayTag } : {}) };
      }
      return reconciled(message);
    });
    const inventory = await captureNotificationInventory();
    expect(harness.messages.map(message => message.operation)).toEqual(['inventory', 'inventory', 'inventory']);
    await reconcileNotificationSnapshot(legacyAgents(entries), 'known-pages', inventory);
    await reconcileNotificationSnapshot([], 'after-all-pages');
    expect(harness.messages.filter(message => message.operation === 'reconcile').map(message => message.entries?.length)).toEqual([100, 100, 5]);
  });

  // a newly displayed lower tag must invalidate an in-flight continuation
  it.each(['removed', 'resolved'] as const)('restarts partial inventory before a lower tag is %s', async mode => {
    const entries = Array.from({ length: 22 }, (_, index) => entry({ displayTag: `rac-v1-z-${String(index).padStart(3, '0')}`, entityId: `future:${index}` }));
    let deferContinuation = false;
    let release!: (reply: Reply) => void;
    const waiting = new Promise<Reply>(resolve => { release = resolve; });
    const harness = browser(message => {
      // hold one continuation while the worker publishes a lower tag
      if (message.operation === 'inventory') {
        if (deferContinuation) { deferContinuation = false; return waiting; }
        const remaining = entries.filter(value => message.cursor === undefined || value.displayTag > message.cursor);
        const page = remaining.slice(0, 1);
        return { outcome: 'listed', audibleClaim: false, entries: page, ...(remaining.length > page.length ? { nextCursor: page.at(-1)!.displayTag } : {}) };
      }
      return reconciled(message);
    });
    const partial = await captureNotificationInventory();
    expect(partial?.entries).toHaveLength(20);
    deferContinuation = true;
    const inFlight = captureNotificationInventory();
    await vi.waitFor(() => expect(harness.messages.filter(message => message.operation === 'inventory')).toHaveLength(21));
    const refresh = vi.fn();
    const stop = listenForWorkerNotificationDisplays(refresh);
    const lower = entry({ displayTag: 'rac-v1-a-lower' });
    entries.unshift(lower);
    const { kind: _kind, ...identity } = lower;
    harness.serviceWorkers.dispatchEvent(new MessageEvent('message', { data: { type: 'rac-notification-displayed', protocolVersion: 1, ...identity } }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
    release({ outcome: 'listed', audibleClaim: false, entries: [entries.at(-1)!] });
    expect(await inFlight).toBeUndefined();
    const restartedAt = harness.messages.length;
    const inventory = await captureNotificationInventory();
    expect(harness.messages[restartedAt]?.cursor).toBeUndefined();
    expect(inventory?.entries[0]).toEqual(lower);
    const agents = mode === 'removed' ? [] : [{ id: 'one', attention: 'working' as const, notificationState: { eventEpoch: epoch, eventSequence: 3 } }];
    await reconcileNotificationSnapshot(legacyAgents([lower]), 'known-lower', inventory);
    await reconcileNotificationSnapshot(agents, `after-lower-${mode}`);
    expect(harness.messages.filter(message => message.operation === 'reconcile').flatMap(message => message.entries ?? []).map(value => value.displayTag)).toEqual([lower.displayTag]);
    stop();
  });

  // valid inventory pages can still exceed one close request when combined
  it('keeps combined Unicode reconciliation chunks inside the byte bound', async () => {
    const entries = Array.from({ length: 100 }, (_, index) => entry({ displayTag: `rac-v1-${'😀'.repeat(120)}-${String(index).padStart(3, '0')}`, entityId: `agent:removed-${index}`, eventId: 'x'.repeat(120) + index, eventEpoch: 'e'.repeat(64) }));
    const harness = browser(message => {
      // keep each inventory reply below its independent response bound
      if (message.operation === 'inventory') {
        const remaining = entries.filter(value => message.cursor === undefined || value.displayTag > message.cursor);
        const page = remaining.slice(0, 25);
        return { outcome: 'listed', audibleClaim: false, entries: page, ...(remaining.length > page.length ? { nextCursor: page.at(-1)!.displayTag } : {}) };
      }
      return reconciled(message);
    });
    const inventory = await captureNotificationInventory();
    await reconcileNotificationSnapshot(legacyAgents(entries), 'known-unicode', inventory);
    await reconcileNotificationSnapshot([], 'unicode');
    const closes = harness.messages.filter(message => message.operation === 'reconcile');
    expect(closes.flatMap(message => message.entries ?? [])).toHaveLength(100);
    expect(closes.every(message => Buffer.byteLength(JSON.stringify(message)) <= 65_536)).toBe(true);
    expect(closes.length).toBeGreaterThan(1);
  });

  // an invalid worker response must never become destructive authority
  it.each(['extra-field', 'oversized', 'byte-oversized', 'wrong-kind', 'looping-cursor', 'enumeration-failed'] as const)('rejects %s inventory without closing', async mode => {
    const harness = browser(() => ({ outcome: mode === 'enumeration-failed' ? 'unavailable' : 'listed', audibleClaim: false, entries: mode === 'oversized' ? Array.from({ length: 101 }, () => entry()) : mode === 'byte-oversized' ? Array.from({ length: 100 }, (_, index) => entry({ entityId: `agent:${'😀'.repeat(120)}`, displayTag: `rac-v1-${'😀'.repeat(120)}${index}`, eventId: 'x'.repeat(128), eventEpoch: 'e'.repeat(64) })) : [entry(mode === 'extra-field' ? { body: 'private question' } : mode === 'wrong-kind' ? { kind: 'future' } : {})], ...(mode === 'looping-cursor' ? { nextCursor: '' } : {}) }));
    const pending = captureNotificationInventory();
    await vi.advanceTimersByTimeAsync(1_501);
    const inventory = await pending;
    await reconcileNotificationSnapshot([], 'invalid-inventory', inventory);
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
  });

  // a working bridge orders an exact legacy identity across process epochs
  it('retains an unknown epoch until both its legacy source and working bridge are observed', async () => {
    const harness = browser(message => message.operation === 'inventory' ? { outcome: 'listed', audibleClaim: false, entries: [entry()] } : reconciled(message));
    const inventory = await captureNotificationInventory();
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'working', notificationState: { eventEpoch: otherEpoch, eventSequence: 1 } }], 'cold-working', inventory);
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'finished', unread: true, completionId: 'new-turn', notificationEvent: event({ eventId: 'new-turn', eventEpoch: otherEpoch }), notificationState: { eventEpoch: otherEpoch, eventSequence: 2 } }], 'new-turn');
    expect(harness.messages.filter(message => message.operation === 'reconcile').flatMap(message => message.entries ?? []).some(value => value.eventId === 'turn-one')).toBe(false);
    await reconcileNotificationSnapshot(legacyAgents([entry()]), 'witness-on-old-process', inventory);
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'working', notificationState: { eventEpoch: otherEpoch, eventSequence: 3 } }], 'working-after-restart');
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'finished', unread: true, completionId: 'later-turn', notificationEvent: event({ eventId: 'later-turn', eventEpoch: otherEpoch, eventSequence: 4 }), notificationState: { eventEpoch: otherEpoch, eventSequence: 4 } }], 'later-turn');
    expect(harness.messages.filter(message => message.operation === 'reconcile').flatMap(message => message.entries ?? []).some(value => value.eventId === 'turn-one')).toBe(true);
  });

  // comparable equal-sequence conflicts cannot borrow cross-epoch bridge authority
  it.each(['finished', 'question'] as const)('retains an inventoried %s conflict until strictly newer progression', async kind => {
    const stored = entry({ kind, displayTag: 'rac-v1-compat-exact-conflict' });
    const harness = browser(message => message.operation === 'inventory' ? { outcome: 'listed', audibleClaim: false, entries: [stored] } : reconciled(message));
    const inventory = await captureNotificationInventory();
    await reconcileNotificationSnapshot(legacyAgents([entry({ kind })]), 'known-conflict', inventory);
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'working', notificationState: { eventEpoch: epoch, eventSequence: 1 } }], 'older-working');
    const conflicting = event({ kind, eventId: 'equal-conflicting-turn' });
    await reconcileNotificationSnapshot([{ id: 'one', attention: kind, unread: true, completionId: conflicting.eventId, notificationEvent: conflicting, notificationState: { eventEpoch: epoch, eventSequence: 2 } }], 'equal-conflict');
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
    const newer = { ...conflicting, eventId: 'strictly-newer-turn', eventSequence: 3 };
    await reconcileNotificationSnapshot([{ id: 'one', attention: kind, unread: true, completionId: newer.eventId, notificationEvent: newer, notificationState: { eventEpoch: epoch, eventSequence: 3 } }], 'strictly-newer');
    // both previously observed identities are now strictly older
    expect(harness.messages.filter(message => message.operation === 'reconcile').flatMap(message => message.entries ?? []).map(value => value.eventId)).toEqual(['equal-conflicting-turn', 'turn-one']);
  });

  // the newer snapshot owns all remaining chunks after a delayed old acknowledgement
  it('does not dispatch remaining reconcile chunks after snapshot supersession', async () => {
    const entries = Array.from({ length: 205 }, (_, index) => entry({ displayTag: `rac-v1-agent-${String(index).padStart(3, '0')}`, entityId: `agent:removed-${index}`, eventId: `turn-${index}` }));
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const harness = browser(message => {
      // preserve bounded inventory pages while delaying only the old close
      if (message.operation === 'inventory') {
        const remaining = entries.filter(value => message.cursor === undefined || value.displayTag > message.cursor);
        const page = remaining.slice(0, 100);
        return { outcome: 'listed', audibleClaim: false, entries: page, ...(remaining.length > page.length ? { nextCursor: page.at(-1)!.displayTag } : {}) };
      }
      // keep the old request in flight until a newer snapshot takes over
      if (message.snapshotToken === 'old') return barrier.then(() => reconciled(message));
      return reconciled(message);
    });
    const inventory = await captureNotificationInventory();
    await reconcileNotificationSnapshot(legacyAgents(entries), 'known-before-old', inventory);
    const old = reconcileNotificationSnapshot([], 'old');
    await vi.waitFor(() => expect(harness.messages.some(message => message.snapshotToken === 'old')).toBe(true));
    await reconcileNotificationSnapshot([], 'new');
    release();
    await old;
    expect(harness.messages.filter(message => message.snapshotToken === 'old')).toHaveLength(1);
  });

  // a worker-reported future Agent is not removed merely because an older snapshot omitted it
  it('does not classify newly inventoried B against a previously accepted snapshot', async () => {
    const harness = browser(message => message.operation === 'inventory' ? { outcome: 'listed', audibleClaim: false, entries: [entry()] } : reconciled(message));
    await reconcileNotificationSnapshot([], 'old-before-B');
    const inventory = await captureNotificationInventory();
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
    await reconcileNotificationSnapshot([{ id: 'one', attention: 'finished', unread: true, completionId: 'turn-one', notificationEvent: event(), notificationState: { eventEpoch: epoch, eventSequence: 2 } }], 'new-after-B', inventory);
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
  });
});

describe('server notification acknowledgement', () => {
  const cursor = { installationId: 'installation', scopeId: 'agent-one', ordinal: 2, eventHash: 'h'.repeat(43), proof: 'a'.repeat(43) };
  const stored = entry({ kind: 'question', cursor });
  const sibling = entry({ displayTag: 'rac-v1-agent-status-two', entityId: 'agent:two', eventId: 'turn-two', cursor: { ...cursor, scopeId: 'agent-two', proof: 'b'.repeat(43) } });

  // a signed-in page forwards only the exact server-proved subset to its worker
  it('applies acknowledged entries and preserves sibling displays', async () => {
    const harness = browser(message => message.operation === 'inventory'
      ? { outcome: 'listed', audibleClaim: false, entries: [stored, sibling] }
      : reconciled(message));
    const frontier = { installationId: cursor.installationId, scopeId: cursor.scopeId, acknowledgedThrough: 5 };
    const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ entries: [stored], frontiers: [frontier] }));
    const stop = startNotificationReconciliation(request);
    await vi.waitFor(() => expect(harness.messages.find(message => message.operation === 'acknowledge')?.entries).toEqual([stored]));
    expect(harness.messages.find(message => message.operation === 'acknowledge')).toMatchObject({ frontiers: [frontier], sessionGuard: true });
    expect(JSON.parse(String(request.mock.calls[0]![1].body))).toEqual({ entries: [stored, sibling] });
    stop();
  });

  // substituted identities and mixed proof must not mutate the worker
  it('rejects a response with a cursor outside the inspected inventory', async () => {
    const harness = browser(message => message.operation === 'inventory'
      ? { outcome: 'listed', audibleClaim: false, entries: [stored] }
      : reconciled(message));
    const request = vi.fn(async () => Response.json({ entries: [{ ...stored, cursor: { ...cursor, ordinal: 3 } }] }));
    const stop = startNotificationReconciliation(request);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(50);
    expect(harness.messages.map(message => message.operation)).toEqual(['capabilities', 'inventory']);
    stop();
  });

  // invalidate an authenticated response that completes after session disposal
  it('discards a pending receipt when the signed-in page loses its session', async () => {
    const harness = browser(message => message.operation === 'inventory'
      ? { outcome: 'listed', audibleClaim: false, entries: [stored] }
      : reconciled(message));
    const pending = Promise.withResolvers<Response>();
    const request = vi.fn(() => pending.promise);
    const stop = startNotificationReconciliation(request);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    stop();
    pending.resolve(Response.json({ entries: [stored] }));
    await vi.advanceTimersByTimeAsync(50);
    expect(harness.messages.map(message => message.operation)).toEqual(['capabilities', 'inventory']);
  });

  // ordinary attention snapshots cannot acknowledge a lifetime-bound display
  it('retains owned alerts without a committed focus receipt', async () => {
    const harness = browser(message => message.operation === 'inventory'
      ? { outcome: 'listed', audibleClaim: false, entries: [stored] }
      : reconciled(message));
    const inventory = await captureNotificationInventory();
    await reconcileNotificationSnapshot([], 'removed-before-focus', inventory);
    expect(harness.messages.map(message => message.operation)).toEqual(['inventory']);
  });

  // a frozen worker's invalid retained tag cannot strand the next valid page
  it('quarantines a C1 title-independent tuple while authenticating later inventory', async () => {
    const poison = { ...stored, displayTag: 'rac-v1-poison-\u0085' };
    const undefinedCursor = { ...stored, displayTag: 'rac-v1-undefined-cursor', cursor: undefined };
    const later = { ...stored, displayTag: 'rac-v1-z-valid', eventId: 'later-valid', cursor: { ...cursor, ordinal: 3 } };
    const harness = browser(message => {
      // advance over a preexisting legacy worker cursor without forwarding it as an identity
      if (message.operation === 'inventory') return message.cursor === undefined
        ? { outcome: 'listed', audibleClaim: false, entries: [stored, sibling, poison], nextCursor: poison.displayTag }
        : { outcome: 'listed', audibleClaim: false, entries: [undefinedCursor, later] };
      return reconciled(message);
    });
    const sent: unknown[] = [];
    const request = async (_url: string, init: RequestInit) => {
      const { entries } = JSON.parse(String(init.body)) as { entries: Array<{ displayTag: string }> };
      sent.push(...entries);
      return Response.json({ entries: entries.filter(value => value.displayTag !== sibling.displayTag),
        frontiers: [{ installationId: cursor.installationId, scopeId: cursor.scopeId, acknowledgedThrough: 5 }]
      });
    };
    const stop = startNotificationReconciliation(request);
    await vi.waitFor(() => expect(harness.messages.filter(message => message.operation === 'acknowledge')).toHaveLength(2));
    expect(sent).toEqual([stored, sibling, later]);
    expect(harness.messages.filter(message => message.operation === 'acknowledge').flatMap(message => message.entries ?? [])).toEqual([stored, later]);
    stop();
  });

  // repeated reuse of one owned display slot never accumulates local legacy candidates
  it('keeps successive owned displays separate from one legacy relevance slot', async () => {
    let current = stored;
    const harness = browser(message => message.operation === 'inventory'
      ? { outcome: 'listed', audibleClaim: false, entries: [current] }
      : reconciled(message));
    // repeatedly replace the same slot in one mounted coordinator
    for (let index = 1; index <= 150; index += 1) {
      current = { ...stored, eventId: `turn-${index}`, eventSequence: index,
        cursor: { ...cursor, ordinal: index }
      };
      const inventory = await captureNotificationInventory();
      expect(inventory?.entries).toEqual([]);
      await reconcileNotificationSnapshot(legacyAgents([current]), `owned-${index}`, inventory);
    }
    expect(harness.messages.filter(message => message.operation === 'reconcile')).toEqual([]);
    const legacy = entry();
    Object.assign(current, legacy);
    Reflect.deleteProperty(current, 'cursor');
    const inventory = await captureNotificationInventory();
    await reconcileNotificationSnapshot(legacyAgents([legacy]), 'legacy-replacement', inventory);
    await reconcileNotificationSnapshot([], 'legacy-removed');
    expect(harness.messages.filter(message => message.operation === 'reconcile').flatMap(message => message.entries ?? []).map(value => value.eventId)).toEqual([legacy.eventId]);
  });
});
