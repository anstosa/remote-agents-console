import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationLifecycle, notificationCursor, notificationInventory } from '../src/notification-lifecycle.js';
import { createAgentNotificationEvent } from '../src/notification-events.js';
import { notificationOwner, type Agent } from '../src/domain/models.js';
import type { AgentNotification } from '../src/notifications.js';
import type { PushDeliveryOutcome } from '../src/push-service.js';

const roots: string[] = [];
const lifetimes: NotificationLifecycle[] = [];
const observations = new WeakMap<NotificationLifecycle, Map<string, Agent>>();
let sequence = 0;
const route = { generation: 'test-generation', deviceIds: ['original-a', 'original-b'], group: 'RAC' };
const boot = 'fixture-host-boot';
const forget = 'forget-selected-notifications';
const late = 2 * 60 * 60 * 1000;
const changingFile = vi.hoisted(() => ({ grow: undefined as { file: string; bytes: string } | undefined }));

// grow one file after its descriptor has passed the metadata check
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readSync: (descriptor: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    // leave all other descriptor reads backed by the real filesystem
    if (changingFile.grow !== undefined) {
      const { file, bytes } = changingFile.grow;
      changingFile.grow = undefined;
      fs.appendFileSync(file, bytes);
    }
    return fs.readSync(descriptor, buffer, offset, length, position);
  } };
});

// use a proven process birth independent of worktree and pane counters
const agent = (id: string, birth = 'original'): Agent => ({ id, transport: 'tmux', kind: 'codex', panel: 'terminal', home: '/test', title: 'Agent', attention: 'question', recoveryProcessKey: `${id}-${birth}`, [notificationOwner]: { key: `${id}-${birth}` }, pane: { paneId: id === 'a' ? '%1' : `%${id}`, sessionId: 'socket:session', socketFingerprint: 'socket' }, worktreeId: 'shared' }) as Agent;

// keep protected holder identity independent of reattach and native conversation state
const structured = (birth: string, recovery: string, conversation: string, ended?: true): Agent => ({ ...agent('structured'), transport: 'structured', pane: undefined, recoveryProcessKey: recovery, conversationId: conversation, [notificationOwner]: { key: birth, ended } });

// isolate each durable store without creating installation state
const store = (options: ConstructorParameters<typeof NotificationLifecycle>[1] = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'rac-notification-lifecycle-'));
  roots.push(root);
  const file = join(root, 'state.json');
  const lifecycle = new NotificationLifecycle(file, options);
  lifetimes.push(lifecycle);
  return { lifecycle, file };
};

// construct one event independently of proof or publication order
const sourceEvent = (owner: Agent, kind: 'question' | 'finished' = 'question') => {
  sequence += 1;
  return createAgentNotificationEvent({ agentId: owner.id, kind, eventId: `event-${sequence}`, eventEpoch: 'test-notification-epoch', eventSequence: sequence, generatedAt: 100 + sequence, url: `/#agent=${owner.id}` });
};

// reserve one current owned event without retaining its presentation content
const notice = (lifecycle: NotificationLifecycle, owner: Agent, kind?: 'question' | 'finished'): AgentNotification => {
  const agents = observations.get(lifecycle) ?? new Map<string, Agent>();
  agents.set(owner.id, owner);
  observations.set(lifecycle, agents);
  lifecycle.observe([...agents.values()]);
  const event = lifecycle.reserve(owner, sourceEvent(owner, kind));
  if (event === undefined) throw new Error('fixture reservation failed');
  return { ...event, title: 'private test title', body: 'private test message' };
};

// restore the same retained fixture with an independent lifecycle instance
const reopen = (file: string, options: ConstructorParameters<typeof NotificationLifecycle>[1] = {}): NotificationLifecycle => {
  const restored = new NotificationLifecycle(file, options);
  lifetimes.push(restored);
  return restored;
};

// encode an earlier v1 digest for the exact inputs then held by discovery
const originalOwner = (owner: Agent): string => createHash('sha256').update(JSON.stringify([owner.id, owner.kind, owner.transport, owner.pane?.sessionId, owner.pane?.socketFingerprint, owner.pane?.paneId, owner.transport === 'structured' ? `structured:${owner.id}` : `${boot}:${owner.recoveryProcessKey}`])).digest('base64url');

// remove fields introduced after the original v1 ledger implementation
const v1State = (file: string, owner: Agent) => {
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  const scope = stored.scopes[0];
  scope.owner = originalOwner(owner);
  delete scope.ownerVersion;
  delete scope.hostBoot;
  delete scope.issuedAt;
  delete scope.eventKind;
  // preserve the v1 delivery records as they were originally persisted
  for (const row of [...stored.jobs, ...stored.legacy]) {
    delete row.issuedAt;
    delete row.eventKind;
    delete row.settledAt;
  }
  return stored;
};

// compare exact content-free identities returned by browser inventory
const inventory = (message: AgentNotification) => ({ displayTag: message.displayTag, eventId: message.eventId, eventEpoch: message.eventEpoch, eventSequence: message.eventSequence, entityId: message.entityId, kind: message.kind, cursor: message.cursor });

// close every fixture timer before removing private files
afterEach(() => {
  for (const lifecycle of lifetimes.splice(0)) lifecycle.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('durable notification lifecycle', () => {
  // preserve sibling lifetimes and later alerts through a delayed focus receipt
  it('acknowledges only the known frontier of one agent', async () => {
    const { lifecycle } = store();
    const a = agent('a');
    const old = notice(lifecycle, a);
    const sibling = notice(lifecycle, agent('b'));
    const newer = notice(lifecycle, a);
    expect(lifecycle.acknowledge(a, old.cursor!)).toBe(true);
    expect(lifecycle.reconcile([old, sibling, newer].map(inventory))).toEqual([inventory(old)]);
    expect(await lifecycle.beforeBrowser(old)).toBe(false);
    expect(await lifecycle.beforeBrowser(newer)).toBe(true);
    expect(lifecycle.acknowledge(agent('b'), old.cursor!)).toBe(false);
  });

  // keep acknowledgement evidence beyond push ttl and process restart
  it('restores watermarks for the same proven lifetime days later', () => {
    let now = 1000;
    const { lifecycle, file } = store({ now: () => now });
    const owner = agent('a');
    const event = notice(lifecycle, owner);
    lifecycle.acknowledge(owner, event.cursor!);
    lifecycle.close();
    now += 7 * 24 * 60 * 60 * 1000;
    const restored = new NotificationLifecycle(file, { now: () => now });
    lifetimes.push(restored);
    restored.observe([owner]);
    expect(restored.frontier(owner)).toEqual(event.cursor);
    expect(restored.reconcile([inventory(event)])).toHaveLength(1);
    expect(restored.frontier(agent('a', 'replacement'))).toBeUndefined();
    expect(restored.acknowledge(agent('a', 'replacement'), event.cursor!)).toBe(false);
    expect(readFileSync(file, 'utf8')).not.toContain('private test');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  // server proofs reject fabricated ordinals and foreign installations
  it('rejects forged frontiers without mutating committed state', () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const first = notice(lifecycle, owner);
    notice(lifecycle, owner);
    expect(lifecycle.acknowledge(owner, { ...first.cursor!, ordinal: first.cursor!.ordinal + 1 })).toBe(false);
    expect(lifecycle.acknowledge(owner, { ...first.cursor!, proof: 'x'.repeat(43) })).toBe(false);
    expect(lifecycle.acknowledge(owner, { ...first.cursor!, installationId: 'another' })).toBe(false);
    expect(lifecycle.reconcile([inventory(first)])).toEqual([]);
    expect(notificationCursor({ ...first.cursor, extra: true })).toBeUndefined();
    expect(notificationInventory([{ ...inventory(first), title: 'forbidden content' }])).toBeUndefined();
    expect(notificationInventory(Array(101).fill(inventory(first)))).toBeUndefined();
  });

  // preserve original recipient identity through in-flight sends and focus
  it('waits for an admitted send before dismissing the same provider id', async () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const event = notice(lifecycle, owner);
    let finish!: (outcome: PushDeliveryOutcome) => void;
    const send = vi.fn(() => new Promise<PushDeliveryOutcome>(resolve => { finish = resolve; }));
    const dismiss = vi.fn(async () => ({ outcome: 'accepted' as const, attempted: true }));
    lifecycle.useJoinDismissal(dismiss);
    const pending = lifecycle.deliverJoin(event, route, send);
    expect(send).toHaveBeenCalledOnce();
    lifecycle.acknowledge(owner, event.cursor!);
    await lifecycle.drain();
    expect(dismiss).not.toHaveBeenCalled();
    finish({ outcome: 'accepted', attempted: true });
    await pending;
    await lifecycle.drain();
    expect(dismiss).toHaveBeenCalledWith({ ...route, notificationId: send.mock.calls[0]![0] });
    expect(lifecycle.health().entries[0]?.state).toBe('dismissal accepted');
  });

  // acknowledgement before admission must suppress an original alert entirely
  it('drops acknowledged queued work and preserves the next event', async () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const first = notice(lifecycle, owner);
    lifecycle.acknowledge(owner, first.cursor!);
    const next = notice(lifecycle, owner);
    const send = vi.fn(async () => ({ outcome: 'accepted' as const, attempted: true }));
    expect(await lifecycle.deliverJoin(first, route, send)).toEqual({ outcome: 'not-sent', attempted: false });
    await lifecycle.deliverJoin(next, route, send);
    expect(send).toHaveBeenCalledOnce();
    expect(lifecycle.health().counts.join).toBe(1);
  });

  // original provider attempts are never replayed on duplicate observations
  it('retains ambiguous ids and recovers only dismissal after restart', async () => {
    const { lifecycle, file } = store();
    const owner = agent('a');
    const event = notice(lifecycle, owner);
    const send = vi.fn(async () => ({ outcome: 'ambiguous' as const, attempted: true }));
    await lifecycle.deliverJoin(event, route, send);
    await lifecycle.deliverJoin(event, route, send);
    expect(send).toHaveBeenCalledOnce();
    lifecycle.acknowledge(owner, event.cursor!);
    lifecycle.close();
    const restored = new NotificationLifecycle(file);
    lifetimes.push(restored);
    const dismiss = vi.fn(async () => ({ outcome: 'accepted' as const, attempted: true }));
    restored.useJoinDismissal(dismiss);
    await restored.drain();
    expect(dismiss).toHaveBeenCalledOnce();
    expect(dismiss.mock.calls[0]![0]).toMatchObject(route);
  });

  // ordinary acknowledgements remain writable when new lifetimes reach capacity
  it('recovers browser-only scope capacity through explicit retired selections', () => {
    const { lifecycle } = store({ scopeLimit: 1 });
    const owner = agent('a');
    const event = notice(lifecycle, owner);
    const source = createAgentNotificationEvent({ agentId: 'b', kind: 'finished', eventId: 'other', eventEpoch: 'test-notification-epoch', eventSequence: 10, generatedAt: 100, url: '/#agent=b' });
    const other = agent('b');
    lifecycle.observe([owner, other]);
    expect(lifecycle.reserve(other, source)).toBeUndefined();
    expect(lifecycle.health().error).toBe('notification_lifecycle_capacity');
    expect(lifecycle.acknowledge(owner, event.cursor!)).toBe(true);
    expect(() => lifecycle.recover('forget', [`scope:${event.cursor!.scopeId}`], 'forget-selected-notifications')).toThrow();
    lifecycle.retireAbsent([], false);
    expect(lifecycle.health().entries).toEqual([]);
    lifecycle.retireAbsent([], true, { panes: new Set(), sockets: new Set(['socket']) });
    expect(() => lifecycle.recover('forget', [`scope:${event.cursor!.scopeId}`])).toThrow();
    lifecycle.recover('forget', [`scope:${event.cursor!.scopeId}`], 'forget-selected-notifications');
    expect(lifecycle.health().counts.scopes).toBe(0);
    expect(lifecycle.health().counts.forgotten).toBe(1);
    lifecycle.observe([other]);
    expect(lifecycle.reserve(other, source)?.cursor).toBeDefined();
  });

  // turn volume and sibling gaps do not grow browser history per event
  it('stores one watermark per lifetime under interleaved traffic', () => {
    const { lifecycle } = store();
    const a = agent('a');
    const b = agent('b');
    for (let index = 0; index < 100; index += 1) {
      const event = notice(lifecycle, a);
      notice(lifecycle, b);
      lifecycle.acknowledge(a, event.cursor!);
    }
    expect(lifecycle.health().counts).toMatchObject({ scopes: 2, legacy: 0, join: 0 });
    expect(lifecycle.health().counts.bytes).toBeLessThan(2000);
  });

  // exact legacy identities remain closable without trusting display tags alone
  it('maps only actually delivered legacy events and preserves same-tag successors', () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const old = notice(lifecycle, owner);
    const next = notice(lifecycle, owner);
    expect(lifecycle.trackLegacy(old)).toBe(true);
    lifecycle.acknowledge(owner, old.cursor!);
    const { cursor: _oldCursor, ...oldInventory } = inventory(old);
    const { cursor: _nextCursor, ...nextInventory } = inventory(next);
    expect(lifecycle.reconcile([oldInventory, nextInventory])).toEqual([oldInventory]);
    expect(lifecycle.reconcile([{ ...oldInventory, displayTag: 'rac-v1-compat-actual' }, { ...oldInventory, displayTag: 'rac-v1-failopen-actual' }, nextInventory])).toHaveLength(2);
  });

  // a valid old proof cannot be paired with another event's exact close tuple
  it('rejects mixed event identities even with a genuine earlier cursor', () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const first = notice(lifecycle, owner);
    const next = notice(lifecycle, owner);
    const sibling = notice(lifecycle, agent('b'));
    lifecycle.acknowledge(owner, first.cursor!);
    expect(lifecycle.reconcile([{ ...inventory(next), cursor: first.cursor }, { ...inventory(sibling), cursor: first.cursor }])).toEqual([]);
  });

  // only local evidence that no provider call started permits dropping the original target
  it('retains attempted provider refusals and removes definite local nonattempts', async () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const event = notice(lifecycle, owner);
    await lifecycle.deliverJoin(event, route, async () => ({ outcome: 'not-sent', attempted: true }));
    const next = notice(lifecycle, owner);
    await lifecycle.deliverJoin(next, route, async () => ({ outcome: 'not-sent', attempted: false }));
    expect(lifecycle.health().counts.join).toBe(1);
    expect(lifecycle.health().entries[0]?.state).toBe('ambiguous');
    lifecycle.acknowledge(owner, next.cursor!);
    const dismiss = vi.fn(async () => ({ outcome: 'accepted' as const }));
    lifecycle.useJoinDismissal(dismiss);
    await lifecycle.drain();
    expect(dismiss).toHaveBeenCalledOnce();
  });

  // changed credentials preserve the original target and expose recovery rather than success
  it('reports an unavailable original route without forgetting its provider id', async () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const event = notice(lifecycle, owner);
    await lifecycle.deliverJoin(event, route, async () => ({ outcome: 'accepted', attempted: true }));
    lifecycle.acknowledge(owner, event.cursor!);
    lifecycle.useJoinDismissal(async () => ({ outcome: 'not-sent', attempted: false }));
    await lifecycle.drain();
    expect(lifecycle.health().counts.join).toBe(1);
    expect(lifecycle.health().entries[0]?.state).toBe('original route unavailable');
  });

  // a vanished later selection must not be sent after an earlier awaited dismissal
  it('rechecks due recovery records immediately before every provider call', async () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const first = notice(lifecycle, owner);
    const next = notice(lifecycle, owner);
    const ids: string[] = [];
    const send = async (id: string) => { ids.push(id); return { outcome: 'accepted' as const, attempted: true }; };
    await lifecycle.deliverJoin(first, route, send);
    await lifecycle.deliverJoin(next, route, send);
    lifecycle.acknowledge(owner, next.cursor!);
    let release!: () => void;
    const dismiss = vi.fn(async () => { await new Promise<void>(resolve => { release = resolve; }); return { outcome: 'accepted' as const }; });
    lifecycle.useJoinDismissal(dismiss);
    const pending = lifecycle.drain();
    await Promise.resolve();
    lifecycle.recover('forget', [`join:${ids[1]}`], 'forget-selected-notifications');
    release();
    await pending;
    expect(dismiss).toHaveBeenCalledOnce();
  });

  // current lifetime proof cancels stale retirement before deletion or acknowledgement
  it('reactivates returned lifetimes and pages all browser-only recovery records', () => {
    const { lifecycle } = store();
    const original = agent('a');
    const event = notice(lifecycle, original);
    lifecycle.retireAbsent([], true, { panes: new Set(), sockets: new Set(['socket']) });
    lifecycle.retireAbsent([original], true, { panes: new Set(), sockets: new Set(['socket']) });
    expect(() => lifecycle.recover('forget', [`scope:${event.cursor!.scopeId}`], 'forget-selected-notifications')).toThrow();
    expect(lifecycle.acknowledge(original, event.cursor!)).toBe(true);
    for (let index = 0; index < 110; index += 1) notice(lifecycle, agent(`retired-${index}`));
    lifecycle.retireAbsent([original], true, { panes: new Set(), sockets: new Set(['socket']) });
    const first = lifecycle.health();
    expect(first.entries).toHaveLength(100);
    expect(first.nextCursor).toBe(100);
    const last = lifecycle.health(first.nextCursor);
    expect(last.entries).toHaveLength(10);
    expect(last.nextCursor).toBeUndefined();
  });

  // loose old-worker payloads have no exact inventory identity to retain
  it('does not consume legacy capacity for downgraded extended agent kinds', () => {
    const { lifecycle } = store();
    const event = notice(lifecycle, agent('a'));
    expect(lifecycle.trackLegacy({ ...event, kind: 'disconnected' })).toBe(true);
    expect(lifecycle.health().counts.legacy).toBe(0);
  });

  // process recognition and socket discovery failures cannot authorize active-history deletion
  it('requires positive same-socket physical absence before retiring tmux history', () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const event = notice(lifecycle, owner);
    const id = `scope:${event.cursor!.scopeId}`;
    lifecycle.retireAbsent([], true, { panes: new Set(['["socket","%1"]']), sockets: new Set(['socket']) });
    expect(lifecycle.health().entries).toEqual([expect.objectContaining({ id, state: 'owner retirement unverified', retired: false })]);
    lifecycle.retireAbsent([], true, { panes: new Set(), sockets: new Set(['different-socket']) });
    expect(() => lifecycle.recover('forget', [id], 'forget-selected-notifications')).toThrow();
    lifecycle.retireAbsent([{ ...owner, recoveryProcessKey: undefined, [notificationOwner]: undefined }], true, { panes: new Set(['["socket","%1"]']), sockets: new Set(['socket']) });
    expect(() => lifecycle.recover('forget', [id], 'forget-selected-notifications')).toThrow();
    lifecycle.retireAbsent([], true, { panes: new Set(), sockets: new Set(['socket']) });
    expect(lifecycle.health().entries[0]?.id).toBe(id);
    lifecycle.retireAbsent([owner], true, { panes: new Set(['["socket","%1"]']), sockets: new Set(['socket']) });
    expect(() => lifecycle.recover('forget', [id], 'forget-selected-notifications')).toThrow();
  });

  // a superseded producer cannot reanimate history or fence a proven physical successor
  it('rejects delayed tmux work across physical replacement and old observation orders', async () => {
    const { lifecycle, file } = store({ hostBoot: boot });
    const original = agent('a');
    const old = notice(lifecycle, original);
    const captured = sourceEvent(original);
    const sibling = notice(lifecycle, agent('sibling'));
    const samePane = new Set(['["socket","%1"]', '["socket","%sibling"]']);
    const physical = { panes: samePane, sockets: new Set(['socket']), observation: 2 };
    const replacement = { ...agent('new-id', 'replacement'), pane: original.pane };
    lifecycle.observe([replacement, agent('sibling')], physical);
    const fresh = lifecycle.reserve(replacement, sourceEvent(replacement))!;
    lifecycle.observe([original], { ...physical, observation: 1 });
    expect(lifecycle.reserve(original, captured)).toBeUndefined();
    expect(lifecycle.currentOwner(replacement)).toBeDefined();
    expect(lifecycle.acknowledge(original, old.cursor!)).toBe(false);
    expect(lifecycle.acknowledge(replacement, old.cursor!)).toBe(false);
    const queued = vi.fn(async () => ({ outcome: 'accepted' as const, attempted: true }));
    expect(await lifecycle.beforeBrowser(old)).toBe(false);
    expect(await lifecycle.beforeBrowser(sibling)).toBe(true);
    expect(await lifecycle.deliverJoin(old, route, queued)).toEqual({ outcome: 'not-sent', attempted: false });
    expect(queued).not.toHaveBeenCalled();
    expect(lifecycle.allows(fresh as AgentNotification)).toBe(true);
    lifecycle.close();
    const restored = reopen(file, { hostBoot: boot });
    restored.observe([replacement]);
    expect(restored.frontier(replacement)).toEqual(fresh.cursor);
    expect(restored.health().entries).toContainEqual(expect.objectContaining({ id: `scope:${old.cursor!.scopeId}`, retired: true }));
  });

  // a restarted server cannot recover the older process-salted owner or the pane's original session
  it('preserves unknown v1 tmux history when the same pane moved before the first upgraded scan', async () => {
    // model independent console processes hashing the same recognized pid and start time
    const processKey = (salt: string) => createHmac('sha256', salt).update('codex\0' + '1132\0' + '240312').digest('base64url').slice(0, 22);
    const writerKey = processKey('fixture-v1-writer');
    const upgradeKey = processKey('fixture-upgraded-server');
    expect(upgradeKey).not.toBe(writerKey);
    const owner = { ...agent('a'), recoveryProcessKey: writerKey };
    const { lifecycle, file } = store({ hostBoot: boot });
    const acknowledged = notice(lifecycle, owner);
    const pending = notice(lifecycle, owner);
    expect(lifecycle.trackLegacy(acknowledged)).toBe(true);
    expect(lifecycle.trackLegacy(pending)).toBe(true);
    await lifecycle.deliverJoin(pending, route, async () => ({ outcome: 'accepted', attempted: true }));
    expect(lifecycle.acknowledge(owner, acknowledged.cursor!)).toBe(true);
    lifecycle.close();
    const oldState = v1State(file, owner);
    const oldBytes = JSON.stringify(oldState);
    writeFileSync(file, oldBytes);
    const restored = reopen(file, { hostBoot: boot });
    expect(readFileSync(file, 'utf8')).toBe(oldBytes);
    const moved = { ...owner, worktreeId: 'moved-worktree', recoveryProcessKey: upgradeKey, pane: { ...owner.pane!, sessionId: 'other-session' } };
    restored.observe([moved]);
    expect(restored.frontier(moved)).toBeUndefined();
    expect(restored.acknowledge(moved, pending.cursor!)).toBe(false);
    expect(restored.reconcile([inventory(acknowledged), inventory(pending)])).toEqual([inventory(acknowledged)]);
    expect(readFileSync(file, 'utf8')).toBe(oldBytes);
    const current = restored.reserve(moved, sourceEvent(moved))!;
    expect(current.cursor).toMatchObject({ installationId: oldState.installationId, ordinal: oldState.nextOrdinal });
    expect(current.cursor!.scopeId).not.toBe(pending.cursor!.scopeId);
    const movedAgain = { ...moved, worktreeId: 'next-worktree', pane: { ...moved.pane, sessionId: 'next-session' } };
    restored.observe([movedAgain]);
    expect(restored.frontier(movedAgain)).toEqual(current.cursor);
    expect(restored.acknowledge(movedAgain, current.cursor!)).toBe(true);
    expect(restored.reconcile([inventory(acknowledged), inventory(pending)])).toEqual([inventory(acknowledged)]);
    const successor = { ...agent('a', 'different-birth'), pane: moved.pane };
    restored.observe([successor]);
    expect(restored.acknowledge(successor, current.cursor!)).toBe(false);
    expect(restored.reserve(successor, sourceEvent(successor))!.cursor!.scopeId).not.toBe(current.cursor!.scopeId);
    expect(restored.health().entries).toContainEqual(expect.objectContaining({ id: `scope:${current.cursor!.scopeId}`, retired: true }));
    expect(restored.health().entries).toContainEqual(expect.objectContaining({ id: `scope:${pending.cursor!.scopeId}`, state: 'owner retirement unverified', retired: false }));
    const preserved = JSON.parse(readFileSync(file, 'utf8'));
    expect(preserved).toMatchObject({ proofKey: oldState.proofKey, installationId: oldState.installationId });
    expect(preserved.scopes[0]).toEqual(oldState.scopes[0]);
    expect(preserved.legacy).toEqual(oldState.legacy);
    expect(preserved.jobs[0]).toEqual(oldState.jobs[0]);
    const dismiss = vi.fn(async () => ({ outcome: 'accepted' as const, attempted: true }));
    restored.useJoinDismissal(dismiss);
    restored.recover('retire', [`join:${oldState.jobs[0].notificationId}`]);
    await restored.drain();
    expect(dismiss).toHaveBeenCalledExactlyOnceWith({ notificationId: oldState.jobs[0].notificationId, ...route });
  });

  // a changed controller selection preserves the same physical owner until a proved replacement
  it('fences same-id structured successors while preserving in-process resets and reattach', () => {
    const { lifecycle } = store();
    const original = structured('native-holder-a', 'connection-1', 'conversation-a');
    const old = notice(lifecycle, original);
    const reattach = structured('native-holder-a', 'connection-2', 'conversation-a');
    lifecycle.observe([reattach]);
    expect(lifecycle.frontier(reattach)).toEqual(old.cursor);
    const reset = structured('native-holder-a', 'connection-with-close-selection', 'conversation-b');
    lifecycle.observe([reset]);
    expect(lifecycle.acknowledge(reset, old.cursor!)).toBe(true);
    const successor = structured('native-holder-b', 'connection-3', 'conversation-c');
    lifecycle.observe([successor]);
    const next = lifecycle.reserve(successor, sourceEvent(successor))!;
    expect(next.cursor!.scopeId).not.toBe(old.cursor!.scopeId);
    expect(lifecycle.acknowledge(successor, old.cursor!)).toBe(false);
    expect(lifecycle.reserve(reset, sourceEvent(reset))).toBeUndefined();
    expect(lifecycle.allows(next as AgentNotification)).toBe(true);
  });

  // a bare historical structured id cannot establish whether its original holder still owns it
  it('keeps structured v1 proofs isolated when a same-id successor exits', () => {
    const { lifecycle, file } = store();
    const original = structured('historical-holder', 'recover-a', 'thread-a');
    const old = notice(lifecycle, original);
    expect(lifecycle.trackLegacy(old)).toBe(true);
    expect(lifecycle.acknowledge(original, old.cursor!)).toBe(true);
    lifecycle.close();
    const oldState = v1State(file, original);
    oldState.scopes[0].retired = true;
    writeFileSync(file, JSON.stringify(oldState));
    const restored = reopen(file);
    const current = structured('current-holder', 'recover-b', 'thread-b');
    const fresh = notice(restored, current);
    expect(restored.acknowledge(current, old.cursor!)).toBe(false);
    expect(restored.reconcile([inventory(old)])).toEqual([inventory(old)]);
    expect(restored.health().entries).toContainEqual(expect.objectContaining({ id: `scope:${old.cursor!.scopeId}`, retired: false }));
    expect(() => restored.recover('forget', [`scope:${old.cursor!.scopeId}`], forget)).toThrow();
    restored.observe([structured('current-holder', 'old-close-selection', 'thread-b', true)]);
    expect(restored.allows(fresh)).toBe(false);
    expect(restored.health().entries).toContainEqual(expect.objectContaining({ id: `scope:${fresh.cursor!.scopeId}`, retired: true }));
    const formerScope = `scope:${old.cursor!.scopeId}`;
    const formerDisplay = `legacy:${oldState.legacy[0].id}`;
    expect(restored.health().entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: formerScope, retired: false, state: 'owner retirement unverified' }),
      expect.objectContaining({ id: formerDisplay, retired: false, state: 'legacy owner retirement unverified' })
    ]));
    expect(() => restored.recover('forget', [formerDisplay], forget)).toThrow();
    expect(() => restored.recover('forget', [formerScope], forget)).toThrow();
    restored.recover('forget', [`scope:${fresh.cursor!.scopeId}`], forget);
    expect(restored.reconcile([inventory(old)])).toEqual([inventory(old)]);
    expect(JSON.parse(readFileSync(file, 'utf8')).scopes[0]).toEqual(oldState.scopes[0]);
  });

  // inventory entries prove which committed frontiers may be learned, even above the displayed ordinal
  it('returns an honest committed frontier independently of exact close entries', () => {
    const { lifecycle } = store();
    const owner = agent('a');
    const displayed = notice(lifecycle, owner);
    expect(lifecycle.trackLegacy(displayed)).toBe(true);
    const sibling = notice(lifecycle, agent('b'));
    const through = notice(lifecycle, owner);
    expect(lifecycle.acknowledge(owner, through.cursor!)).toBe(true);
    const receipt = { installationId: through.cursor!.installationId, scopeId: through.cursor!.scopeId, acknowledgedThrough: through.cursor!.ordinal };
    const legacy = { ...inventory(displayed), cursor: undefined };
    expect(lifecycle.committedFrontier(through.cursor!)).toEqual(receipt);
    expect(lifecycle.committedFrontiers([])).toEqual([]);
    expect(lifecycle.committedFrontiers([{ ...inventory(sibling), cursor: displayed.cursor }])).toEqual([]);
    expect(lifecycle.trackedLegacy([legacy, inventory(sibling)])).toEqual([legacy]);
    expect(lifecycle.committedFrontiers([inventory(displayed), legacy, inventory(sibling)])).toEqual([receipt]);
    expect(lifecycle.reconcile([inventory(displayed), inventory(sibling)])).toEqual([inventory(displayed)]);
  });

  // exercise the browser's exact identity grammar at issuance, inventory and downgrade admission
  it('rejects malformed tuples before they can grant authority or poison a reopen', () => {
    const { lifecycle, file } = store();
    const owner = agent('a');
    const issued = notice(lifecycle, owner);
    const source = sourceEvent(owner);
    const malformed = [
      { displayTag: 'rac-v1-' }, { displayTag: 'rac-v1-tag\u0007' }, { displayTag: 'rac-v1-tag\u0085' },
      { eventId: 'has a space' }, { eventId: 'event\u000a' }, { eventId: 'event\u0085' },
      { eventEpoch: 'test-notification\u0085epoch' }, { eventEpoch: 'test-notification\u0007epoch' },
      { entityId: '' }, { entityId: 'agent:\u0085' }, { entityId: 'agent:\u0007' }
    ];
    const before = readFileSync(file, 'utf8');
    // reject every malformed wire shape before committing an event or downgrade mapping
    for (const changed of malformed) {
      expect(lifecycle.reserve(owner, { ...source, ...changed })).toBeUndefined();
      expect(notificationInventory([{ ...inventory(issued), ...changed }])).toBeUndefined();
      expect(lifecycle.trackLegacy({ ...issued, ...changed })).toBe(false);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
    const { cursor: _cursor, ...legacy } = inventory(issued);
    expect(notificationInventory([{ ...legacy, kind: 'disconnected' }])).toBeUndefined();
    expect(notificationInventory([{ ...legacy, kind: 'schedule' }])).toBeUndefined();
    // an explicitly malformed cursor must never use the cursorless legacy path
    for (const cursor of [undefined, null, {}, { ...issued.cursor, ordinal: 0 }]) {
      expect(notificationInventory([{ ...legacy, cursor }])).toBeUndefined();
    }
    expect(lifecycle.trackLegacy(issued)).toBe(true);
    expect(lifecycle.acknowledge(owner, issued.cursor!)).toBe(true);
    const sanitized = createAgentNotificationEvent({ ...source, tag: 'unsafe\u0085tag', eventId: 'invalid id' });
    expect(sanitized.tag).toBe('agent-status-a');
    expect(sanitized.eventId).toMatch(/^[A-Za-z0-9._:-]+$/u);
    expect(createAgentNotificationEvent({ ...source, tag: '' }).displayTag).toBe('rac-v1-agent-status-a');
    expect(lifecycle.reserve(owner, sanitized)).toBeDefined();
    lifecycle.close();
    const restored = reopen(file);
    expect(restored.available).toBe(true);
    const parsed = notificationInventory([legacy, inventory(issued)])!;
    expect(restored.reconcile(parsed)).toEqual(parsed);
    expect(restored.committedFrontiers(parsed)).toEqual([expect.objectContaining({ acknowledgedThrough: issued.cursor!.ordinal })]);
  });

  // a previously accepted disk tuple is retained without gaining current wire authority
  it('reopens historical v1 rows that predate the stricter inventory grammar', () => {
    const { lifecycle, file } = store();
    const owner = agent('a');
    const historical = notice(lifecycle, owner);
    expect(lifecycle.trackLegacy(historical)).toBe(true);
    lifecycle.close();
    const oldState = v1State(file, owner);
    const row = oldState.legacy[0];
    const identity = { ...row.identity, eventId: 'older producer id', eventEpoch: 'v1-older-producer\u0085' };
    row.id = createHash('sha256').update(JSON.stringify([identity.entityId, identity.eventId, identity.eventEpoch, identity.eventSequence, identity.kind])).digest('base64url');
    row.identity = identity;
    oldState.scopes[0].latestEvent = row.id;
    const bytes = JSON.stringify(oldState);
    writeFileSync(file, bytes);
    const restored = reopen(file);
    expect(restored.available).toBe(true);
    expect(restored.health().counts.legacy).toBe(1);
    expect(notificationInventory([identity])).toBeUndefined();
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  // incomplete socket discovery cannot free capacity that may cover a live physical owner
  it('retains uncertain histories and frees only positively ended socket lifetimes', () => {
    const { lifecycle, file } = store({ hostBoot: boot, scopeLimit: 2 });
    const original = agent('a');
    const event = notice(lifecycle, original);
    const sibling = { ...agent('sibling'), pane: { ...agent('sibling').pane!, socketFingerprint: 'live-socket' } };
    const siblingEvent = notice(lifecycle, sibling);
    expect(lifecycle.acknowledge(original, event.cursor!)).toBe(true);
    const successor = { ...agent('new-socket'), pane: { ...original.pane!, socketFingerprint: 'new-inode' } };
    const reacquired = { ...original, recoveryProcessKey: undefined, [notificationOwner]: undefined };
    const newSocket = { panes: new Set(['["new-inode","%1"]', '["live-socket","%sibling"]']), sockets: new Set(['new-inode', 'live-socket']) };
    lifecycle.observe([successor, sibling], newSocket);
    expect(lifecycle.reserve(successor, sourceEvent(successor))).toBeUndefined();
    const id = `scope:${event.cursor!.scopeId}`;
    expect(lifecycle.health().entries).toContainEqual(expect.objectContaining({ id, state: 'owner retirement unverified', retired: false }));
    expect(() => lifecycle.recover('forget', [id], forget)).toThrow();
    lifecycle.observe([reacquired, successor, sibling], { panes: new Set([...newSocket.panes, '["socket","%1"]']), sockets: new Set(['socket', ...newSocket.sockets]) });
    expect(() => lifecycle.recover('forget', [id], forget)).toThrow();
    lifecycle.close();
    const restored = reopen(file, { hostBoot: boot, scopeLimit: 2 });
    expect(restored.reconcile([inventory(event)])).toEqual([inventory(event)]);
    const endedSockets = new Set(['socket']);
    restored.observe([successor, sibling], { ...newSocket, endedSockets });
    expect(restored.health().entries).toContainEqual(expect.objectContaining({ id, retired: true }));
    expect(() => restored.recover('forget', [id], forget, new Set(['new-inode']))).toThrow();
    expect(() => restored.recover('forget', [id, `scope:${siblingEvent.cursor!.scopeId}`], forget, endedSockets)).toThrow();
    expect(restored.health().counts.scopes).toBe(2);
    restored.recover('forget', [id], forget, endedSockets);
    expect(restored.allows(siblingEvent)).toBe(true);
    expect(restored.reserve(successor, sourceEvent(successor))?.cursor).toBeDefined();
  });

  // a later exact socket refusal can release history already retired by replacement
  it('frees previously replaced default socket history during exact degraded recovery', () => {
    const { lifecycle, file } = store({ scopeLimit: 2 });
    const formerDefault = agent('a');
    const formerOther = agent('other');
    const defaultOwner = { ...formerDefault, pane: { ...formerDefault.pane!, socketFingerprint: 'default-fingerprint' } };
    const otherOwner = { ...formerOther, pane: { ...formerOther.pane!, socketFingerprint: 'other-fingerprint' } };
    const original = notice(lifecycle, defaultOwner);
    const sibling = notice(lifecycle, otherOwner);
    expect(lifecycle.trackLegacy(original)).toBe(true);
    expect(lifecycle.trackLegacy(sibling)).toBe(true);
    const nextDefault = { ...agent(defaultOwner.id, 'replacement'), pane: defaultOwner.pane };
    const nextOther = { ...agent(otherOwner.id, 'replacement'), pane: otherOwner.pane };
    lifecycle.observe([nextDefault, nextOther]);

    const endedSockets = new Set(['default-fingerprint']);
    lifecycle.observe([nextOther], { panes: new Set(['["other-fingerprint","%other"]']), sockets: new Set(['other-fingerprint']), endedSockets });
    expect(lifecycle.reserve(nextOther, sourceEvent(nextOther))).toBeUndefined();
    const before = readFileSync(file, 'utf8');
    const retained = JSON.parse(before);
    const defaultScope = retained.scopes[0];
    const defaultLegacy = `legacy:${retained.legacy[0].id}`;
    const siblingLegacy = `legacy:${retained.legacy[1].id}`;
    expect(defaultScope).toMatchObject({ id: original.cursor!.scopeId, retirement: 'replaced' });
    expect(retained.scopes[1]).toMatchObject({ id: sibling.cursor!.scopeId, retirement: 'replaced' });

    const scope = `scope:${defaultScope.id}`;
    expect(() => lifecycle.recover('forget', [scope], forget, endedSockets)).toThrow();
    expect(() => lifecycle.recover('forget', [defaultLegacy, siblingLegacy], forget, endedSockets)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(before);
    lifecycle.recover('forget', [defaultLegacy], forget, endedSockets);
    expect(JSON.parse(readFileSync(file, 'utf8')).scopes[0]).toEqual(defaultScope);
    lifecycle.recover('forget', [scope], forget, endedSockets);
    expect(lifecycle.health().counts).toMatchObject({ scopes: 1, legacy: 1, forgotten: 2 });
    expect(lifecycle.health().entries).toContainEqual(expect.objectContaining({ id: siblingLegacy, retired: true }));
    expect(lifecycle.reserve(nextOther, sourceEvent(nextOther))?.cursor).toBeDefined();
  });

  // a different verified host boot can retire stored physical scopes with exact boot metadata
  it('uses positive boot evidence and retains uncertain v1 boot histories', () => {
    const owner = agent('a');
    const fresh = store({ hostBoot: boot });
    const event = notice(fresh.lifecycle, owner);
    fresh.lifecycle.close();
    const rebooted = reopen(fresh.file, { hostBoot: 'next-host-boot' });
    rebooted.observe([], { panes: new Set(), sockets: new Set() });
    expect(rebooted.health().entries).toContainEqual(expect.objectContaining({ id: `scope:${event.cursor!.scopeId}`, retired: true }));

    const legacy = store({ hostBoot: boot });
    const old = notice(legacy.lifecycle, owner);
    expect(legacy.lifecycle.acknowledge(owner, old.cursor!)).toBe(true);
    legacy.lifecycle.close();
    writeFileSync(legacy.file, JSON.stringify(v1State(legacy.file, owner)));
    const oldRebooted = reopen(legacy.file, { hostBoot: 'next-host-boot' });
    oldRebooted.observe([], { panes: new Set(), sockets: new Set() });
    expect(oldRebooted.reconcile([inventory(old)])).toEqual([inventory(old)]);
    expect(oldRebooted.health().entries).toContainEqual(expect.objectContaining({ id: `scope:${old.cursor!.scopeId}`, retired: false }));
    expect(() => oldRebooted.recover('forget', [`scope:${old.cursor!.scopeId}`], forget)).toThrow();
  });

  // a scope selection cannot silently erase independently selectable legacy mappings
  it('requires explicit legacy removals before forgetting their retired scope', () => {
    const { lifecycle, file } = store();
    const owner = agent('a');
    const sibling = agent('sibling');
    const first = notice(lifecycle, owner);
    const second = notice(lifecycle, owner);
    const active = notice(lifecycle, sibling);
    const displays = [first, second, active].map(message => ({ ...inventory(message), cursor: undefined }));
    // preserve all three exact displays so we can verify what survives the selected deletion
    for (const message of [first, second, active]) expect(lifecycle.trackLegacy(message)).toBe(true);
    expect(lifecycle.acknowledge(owner, second.cursor!)).toBe(true);
    expect(lifecycle.acknowledge(sibling, active.cursor!)).toBe(true);
    lifecycle.observe([sibling], { panes: new Set(['["socket","%sibling"]']), sockets: new Set(['socket']) });
    const scope = `scope:${first.cursor!.scopeId}`;
    const entries = lifecycle.health().entries;
    const legacy = entries.filter(row => row.kind === 'legacy').map(row => row.id);
    expect(legacy).toHaveLength(2);
    const before = readFileSync(file, 'utf8');
    expect(() => lifecycle.recover('forget', [scope], forget)).toThrow();
    expect(() => lifecycle.recover('forget', [...legacy, scope], forget)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(lifecycle.reconcile(displays)).toEqual(displays);
    lifecycle.recover('forget', legacy, forget);
    lifecycle.recover('forget', [scope], forget);
    expect(lifecycle.health().counts).toMatchObject({ scopes: 1, legacy: 1, forgotten: 3 });
    expect(lifecycle.reconcile(displays)).toEqual([displays[2]]);
  });

  // final join recovery uses exact original targets and compacts only a confirmed final request
  it('keeps deferred, unavailable and ambiguous late requests across restart', async () => {
    let now = 1000;
    const { lifecycle, file } = store({ now: () => now });
    const owner = agent('a');
    const events = [notice(lifecycle, owner), notice(lifecycle, owner, 'finished'), notice(lifecycle, owner)];
    const targets: (typeof route & { notificationId: string })[] = [];
    // original admissions each retain distinct recipients and ids
    for (const [index, event] of events.entries()) {
      const exact = { ...route, deviceIds: [`private-target-${index}`] };
      await lifecycle.deliverJoin(event, exact, async notificationId => {
        targets.push({ ...exact, notificationId });
        return { outcome: 'accepted', attempted: true };
      });
    }
    const labels = lifecycle.health().entries;
    expect(labels.map(row => row.eventKind)).toEqual(['question', 'finished', 'question']);
    expect(labels.map(row => row.issuedAt)).toEqual(events.map(event => event.generatedAt));
    expect(new Set(labels.map(row => row.reference)).size).toBe(3);
    expect(JSON.stringify(labels)).not.toMatch(/private-target|test-generation|private test/u);
    lifecycle.acknowledge(owner, events[2]!.cursor!);
    const initial = vi.fn(async () => ({ outcome: 'accepted' as const, attempted: true }));
    lifecycle.useJoinDismissal(initial);
    await lifecycle.drain();
    await lifecycle.drain();
    expect(initial.mock.calls).toEqual(targets.map(target => [target]));
    now += late;
    const final = vi.fn(async (target: { notificationId: string }): Promise<PushDeliveryOutcome> => target.notificationId === targets[0]!.notificationId
      ? { outcome: 'not-sent', attempted: false } : { outcome: 'ambiguous', attempted: true });
    lifecycle.useJoinDismissal(final);
    await lifecycle.drain();
    expect(final.mock.calls).toEqual(targets.slice(0, 2).map(target => [target]));
    expect(lifecycle.health().entries.map(entry => entry.state)).toEqual(['original route unavailable', 'dismissal retry required', 'dismissal accepted']);
    lifecycle.close();
    const restored = reopen(file, { now: () => now });
    const resumed = vi.fn(async () => ({ outcome: 'accepted' as const, attempted: true }));
    restored.useJoinDismissal(resumed);
    await restored.drain();
    expect(resumed.mock.calls).toEqual([[targets[2]]]);
    expect(restored.health().entries.filter(row => row.kind === 'join').map(row => row.id)).toEqual(targets.slice(0, 2).map(target => `join:${target.notificationId}`));
    now += 25 * 60 * 60 * 1000;
    await restored.drain();
    expect(resumed).toHaveBeenCalledOnce();
    restored.recover('retry', [`join:${targets[0]!.notificationId}`]);
    await restored.drain();
    expect(resumed.mock.calls).toEqual([[targets[2]], [targets[0]]]);
    expect(restored.health().entries.filter(row => row.kind === 'join')).toEqual([expect.objectContaining({ id: `join:${targets[1]!.notificationId}`, state: 'dismissal retry required' })]);
  });

  // uncertain early replacement attempts are bounded and leave a manual recovery target
  it('limits early retries of a possibly displayed join replacement', async () => {
    let now = 1000;
    const { lifecycle } = store({ now: () => now });
    const owner = agent('a');
    const event = notice(lifecycle, owner);
    await lifecycle.deliverJoin(event, route, async () => ({ outcome: 'ambiguous', attempted: true }));
    lifecycle.acknowledge(owner, event.cursor!);
    const dismiss = vi.fn(async () => ({ outcome: 'ambiguous' as const, attempted: true }));
    lifecycle.useJoinDismissal(dismiss);
    await lifecycle.drain();
    now += 30_000;
    await lifecycle.drain();
    now += 30_000;
    await lifecycle.drain();
    expect(dismiss).toHaveBeenCalledTimes(2);
    now = 1000 + late;
    await lifecycle.drain();
    now += late;
    await lifecycle.drain();
    expect(dismiss).toHaveBeenCalledTimes(3);
    expect(lifecycle.health().entries[0]?.state).toBe('dismissal retry required');
  });

  // fail closed before reading oversized or nonregular files and cap concurrent growth
  it('rejects oversized, growing and nonregular retained storage without overwriting it', () => {
    const { lifecycle, file } = store();
    lifecycle.close();
    const valid = readFileSync(file, 'utf8');
    const oversized = valid + ' '.repeat(4096);
    writeFileSync(file, oversized);
    expect(reopen(file, { byteLimit: 4096 }).available).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(oversized);
    writeFileSync(file, valid);
    changingFile.grow = { file, bytes: ' '.repeat(4096) };
    expect(reopen(file, { byteLimit: 4096 }).available).toBe(false);
    expect(changingFile.grow).toBeUndefined();
    expect(readFileSync(file, 'utf8')).toBe(oversized);

    const directory = `${file}.directory`;
    mkdirSync(directory);
    expect(reopen(directory).available).toBe(false);
    expect(statSync(directory).isDirectory()).toBe(true);
  });

  // an ambiguous on-disk selection must never grant provider or acknowledgement authority
  it('rejects duplicate and dangling recovery identities while preserving their exact bytes', async () => {
    const { lifecycle, file } = store();
    const owner = agent('a');
    const event = notice(lifecycle, owner);
    expect(lifecycle.trackLegacy(event)).toBe(true);
    await lifecycle.deliverJoin(event, route, async () => ({ outcome: 'accepted', attempted: true }));
    expect(lifecycle.acknowledge(owner, event.cursor!)).toBe(true);
    lifecycle.close();
    const valid = readFileSync(file, 'utf8');
    const failures = [
      // a selectable join id cannot point to competing provider recipients
      (state: { jobs: Array<Record<string, unknown>> }) => { state.jobs.push({ ...state.jobs[0], deviceIds: ['different-target'] }); },
      // a legacy id cannot resolve to competing issuance proofs
      (state: { legacy: Array<Record<string, unknown>> }) => { state.legacy.push({ ...state.legacy[0], ordinal: 2 }); },
      // a retained display cannot reference a missing scope
      (state: { legacy: Array<Record<string, unknown>> }) => { state.legacy[0]!.scopeId = 'missing-scope'; },
      // provider ids bind their original ordinal and referenced scope
      (state: { jobs: Array<Record<string, unknown>> }) => { state.jobs[0]!.notificationId = 'unknown-original'; },
      // a retained mapping cannot use an invented issuance ordinal
      (state: { legacy: Array<Record<string, unknown>> }) => { state.legacy[0]!.ordinal = 200; }
    ];
    const provider = vi.fn(async () => ({ outcome: 'accepted' as const, attempted: true }));
    // reopen every invalid snapshot independently and check that it can grant no effects
    for (const invalidate of failures) {
      const invalid = JSON.parse(valid);
      invalidate(invalid);
      const bytes = JSON.stringify(invalid);
      writeFileSync(file, bytes);
      const restored = reopen(file);
      restored.useJoinDismissal(provider);
      expect(restored.available).toBe(false);
      expect(restored.reserve(owner, sourceEvent(owner))).toBeUndefined();
      expect(restored.acknowledge(owner, event.cursor!)).toBe(false);
      expect(() => restored.reconcile([inventory(event)])).toThrow();
      expect(await restored.deliverJoin(event, route, provider)).toEqual({ outcome: 'not-sent', attempted: false });
      await restored.drain();
      expect(readFileSync(file, 'utf8')).toBe(bytes);
    }
    expect(provider).not.toHaveBeenCalled();
    writeFileSync(file, valid);
    const restored = reopen(file);
    restored.observe([owner]);
    expect(restored.frontier(owner)).toEqual(event.cursor);
    expect(restored.reconcile([inventory(event)])).toEqual([inventory(event)]);
    expect(readFileSync(file, 'utf8')).toBe(valid);
  });

  // corrupt private state must not mint a fresh installation identity
  it('disables lifecycle admission when retained storage is corrupt', () => {
    const { lifecycle, file } = store();
    lifecycle.close();
    writeFileSync(file, '{invalid');
    const broken = new NotificationLifecycle(file);
    lifetimes.push(broken);
    expect(broken.available).toBe(false);
    expect(broken.health().error).toBe('notification_lifecycle_unavailable');
    expect(() => broken.reconcile([])).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{invalid');
  });
});
