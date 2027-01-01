import { expect, test, type Page } from '@playwright/test';
import { dashboardSocketReady, emitDashboard, installDashboardSocket } from './dashboard-socket-fixture.js';

// keep acknowledged completions read across navigation and dashboard updates
test('acknowledges completions only after deliberate prompt focus', async ({ page }) => {
  // allow the complete multi-tab interaction sequence on cold production assets
  test.setTimeout(60_000);
  const remoteDismissals: Array<{ path: string; completionId?: string; protocolVersion: number; cursor: unknown }> = [];
  // mint opaque test cursors that differ by agent and issuance
  const cursorFor = (scopeId: string, ordinal: number) => ({ installationId: 'fixture', scopeId, ordinal, eventHash: 'h'.repeat(43), proof: 'a'.repeat(43) });
  const dashboard = { generation: 1, agents: [
    { id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', worktreeOrder: 0, title: 'Ready', attention: 'finished', unread: true, completionId: 'first-completion', notificationCursor: cursorFor('cora', 1) },
    { id: 'agent-2', sessionId: 'socket:$2', home: '/worktrees/owen', worktreeId: 'owen', worktreeLabel: 'Owen', worktreeOrder: 1, title: 'Ready', attention: 'finished', unread: true, completionId: 'first-completion', notificationCursor: cursorFor('owen', 2) }
  ], projects: [] };
  const unreadSnapshot = structuredClone(dashboard);
  await installDashboardSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // serve the server-owned dismissal state on every refresh
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: dashboard });
    // authorize the controllable dashboard stream
    if (url.pathname === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    if (url.pathname === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    if (/^\/api\/agents\/agent-[12]\/saved-prompts$/u.test(url.pathname)) return route.fulfill({ json: { prompts: [] } });
    // persist each dismissal instead of replaying an unchanged unread fixture
    if (/^\/api\/agents\/agent-[12]\/notifications\/dismiss$/u.test(url.pathname) && request.method() === 'POST') {
      const { completionId, protocolVersion, cursor } = request.postDataJSON() as { completionId?: string; protocolVersion: number; cursor: unknown };
      remoteDismissals.push({ path: url.pathname, completionId, protocolVersion, cursor });
      // the server clears only the observed completion, not a newer turn
      dashboard.agents = dashboard.agents.map(agent => url.pathname.includes(`/${agent.id}/`) && agent.completionId === completionId ? { ...agent, unread: false } : agent);
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  await page.bringToFront();
  await expect.poll(() => dashboardSocketReady(page), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => remoteDismissals).toEqual([]);
  const activeUnread = page.getByRole('tab', { name: 'Cora — Prompt done — Unread' });
  await expect(activeUnread).toHaveClass(/unread/u);
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.focus();
  expect(remoteDismissals).toEqual([]);
  await page.getByRole('tabpanel').focus();
  await prompt.click();
  await expect(page.getByRole('tab', { name: 'Cora — Prompt done' })).not.toHaveClass(/unread/u);
  await expect.poll(() => remoteDismissals).toContainEqual({ path: '/api/agents/agent-1/notifications/dismiss', completionId: 'first-completion', protocolVersion: 2, cursor: cursorFor('cora', 1) });
  const unread = page.getByRole('tab', { name: 'Owen — Prompt done — Unread' });
  await expect(unread).toHaveClass(/unread/u);
  await unread.click();
  await expect(unread).toHaveClass(/unread/u);
  expect(remoteDismissals).toHaveLength(1);
  await prompt.click();
  await expect(page.getByRole('tab', { name: 'Owen — Prompt done' })).not.toHaveClass(/unread/u);
  await expect.poll(() => remoteDismissals).toContainEqual({ path: '/api/agents/agent-2/notifications/dismiss', completionId: 'first-completion', protocolVersion: 2, cursor: cursorFor('owen', 2) });
  // leaving a read worktree must not re-arm its completed highlight
  await page.getByRole('tab', { name: 'Cora — Prompt done' }).click();
  // replay an already-emitted completion alongside unrelated metadata changes
  await emitDashboard(page, { ...unreadSnapshot, generation: 2, notesRevision: 1 });
  await expect(page.getByRole('tab', { name: 'Owen — Prompt done' })).not.toHaveClass(/unread/u);
  // a reload also reads the server's persisted dismissal
  await page.reload();
  await expect.poll(() => dashboardSocketReady(page), { timeout: 15_000 }).toBe(true);
  await expect(page.getByRole('tab', { name: 'Owen — Prompt done' })).not.toHaveClass(/unread/u);
  // only a new completed turn makes the other worktree unread again
  dashboard.agents[1] = { ...dashboard.agents[1]!, title: '⠋ Working', attention: 'working' };
  await emitDashboard(page, { ...dashboard, generation: 3 });
  await expect(page.getByRole('tab', { name: 'Owen — Working' })).toBeVisible();
  dashboard.agents[1] = { ...dashboard.agents[1]!, title: 'Ready', attention: 'finished', unread: true, completionId: 'second-completion', notificationCursor: cursorFor('owen', 3) };
  await emitDashboard(page, { ...dashboard, generation: 4 });
  await expect(page.getByRole('tab', { name: 'Owen — Prompt done — Unread' })).toHaveClass(/unread/u);
  // a completion remains new even if the browser missed the intervening work
  await page.getByRole('tab', { name: 'Owen — Prompt done — Unread' }).click();
  await prompt.click();
  await expect.poll(() => remoteDismissals.filter(dismissal => dismissal.path.includes('/agent-2/')).map(dismissal => dismissal.completionId)).toEqual(['first-completion', 'second-completion']);
  await page.getByRole('tab', { name: 'Cora — Prompt done' }).click();
  dashboard.agents[1] = { ...dashboard.agents[1]!, unread: true, completionId: 'third-completion', notificationCursor: cursorFor('owen', 4) };
  await emitDashboard(page, { ...dashboard, generation: 5 });
  await expect(page.getByRole('tab', { name: 'Owen — Prompt done — Unread' })).toHaveClass(/unread/u);
  // a turn viewed during grace stays read when its unread publication arrives
  dashboard.agents[1] = { ...dashboard.agents[1]!, unread: false, completionId: 'pending-completion', notificationCursor: cursorFor('owen', 5) };
  await emitDashboard(page, { ...dashboard, generation: 6 });
  const pending = page.getByRole('tab', { name: 'Owen — Prompt done' });
  await expect(pending).not.toHaveClass(/unread/u);
  await pending.click();
  await prompt.click();
  await expect.poll(() => remoteDismissals).toContainEqual({ path: '/api/agents/agent-2/notifications/dismiss', completionId: 'pending-completion', protocolVersion: 2, cursor: cursorFor('owen', 5) });
  await page.getByRole('tab', { name: 'Cora — Prompt done' }).click();
  dashboard.agents[1] = { ...dashboard.agents[1]!, unread: true };
  await emitDashboard(page, { ...dashboard, generation: 7 });
  await expect(pending).not.toHaveClass(/unread/u);
});

type ExactEntry = { displayTag: string; eventId: string; eventEpoch: string; eventSequence: number };

// record full exact reconciliation tuples while returning an empty inventory
async function recordWorkerReconciliations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const reconciliations: ExactEntry[][] = [];
    Object.defineProperty(window, '__reconciliations', { configurable: true, value: reconciliations });
    const active = {
      // acknowledge only serialized reconciliation
      postMessage: (message: { requestId: string; operation: string; soundRequested?: boolean; event?: { displayTag?: string; eventId?: string; eventEpoch?: string; eventSequence?: number }; entries?: ExactEntry[]; snapshotToken?: string }, ports: MessagePort[]) => {
        if (message.operation === 'reconcile') reconciliations.push(message.entries ?? []);
        const exact = message.event === undefined ? {} : {
          displayTag: message.event.displayTag,
          eventId: message.event.eventId,
          eventEpoch: message.event.eventEpoch,
          eventSequence: message.event.eventSequence
        };
        // return one empty worker inventory
        if (message.operation === 'inventory') {
          ports[0]!.postMessage({ protocolVersion: 1, requestId: message.requestId, outcome: 'listed', audibleClaim: false, entries: [] });
          return;
        }
        // preserve reconciliation correlation
        if (message.operation === 'reconcile') {
          ports[0]!.postMessage({ protocolVersion: 1, requestId: message.requestId, outcome: 'closed', audibleClaim: false, snapshotToken: message.snapshotToken });
          return;
        }
        const outcome = message.operation === 'close' ? 'closed' : 'displayed';
        ports[0]!.postMessage({ protocolVersion: 1, requestId: message.requestId, outcome, audibleClaim: message.operation === 'display' && message.soundRequested === true, ...exact });
      }
    };
    const registration = { active, getNotifications: async () => [], showNotification: async () => undefined };
    const serviceWorkers = new EventTarget() as EventTarget & { ready: Promise<typeof registration>; register: () => Promise<typeof registration> };
    serviceWorkers.ready = Promise.resolve(registration);
    serviceWorkers.register = async () => registration;
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorkers });
    Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: 'granted' } });
  });
}

// read worker requests through the shared fixture
const reconciliations = (page: Page): Promise<ExactEntry[][]> => page.evaluate(() => (window as typeof window & { __reconciliations: ExactEntry[][] }).__reconciliations);

test('retains a cross-epoch unknown completion until a later identified turn follows working', async ({ page }) => {
  await installDashboardSocket(page);
  const firstEpoch = '00000000-0000-4000-8000-000000000001';
  const secondEpoch = '00000000-0000-4000-8000-000000000002';
  const event = { schemaVersion: 1 as const, eventId: 'completion-a', eventEpoch: firstEpoch, eventSequence: 1, entityId: 'agent:agent-1', generatedAt: Date.now(), kind: 'finished' as const, agentId: 'agent-1', tag: 'agent-status-agent-1', displayTag: 'rac-v1-agent-status-agent-1', url: '/#agent=agent-1' };
  await recordWorkerReconciliations(page);
  const initial = { generation: 1, serverStartedAt: 100, agents: [{ id: 'agent-1', panel: 'terminal', home: '/worktrees/cora', title: 'Ready', attention: 'finished', unread: true, completionId: event.eventId, notificationEvent: event, notificationState: { eventEpoch: firstEpoch, eventSequence: 1 }, queuedPromptCount: 0 }], projects: [] };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // serve the authoritative baseline and dashboard stream
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (path === '/api/dashboard') return route.fulfill({ json: initial });
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    if (path === '/api/push/receipts') return route.fulfill({ status: 204 });
    if (path === '/api/agents/updates') return route.fulfill({ json: { agents: [] } });
    if (path === '/api/server/update-available') return route.fulfill({ json: { available: false, commitCount: 0 } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await expect.poll(() => dashboardSocketReady(page), { timeout: 15_000 }).toBe(true);
  await emitDashboard(page, { generation: 1, serverStartedAt: 200, agents: [{ id: 'agent-1', panel: 'terminal', home: '/worktrees/cora', title: 'Ready', attention: 'finished', notificationState: { eventEpoch: secondEpoch, eventSequence: 1 }, queuedPromptCount: 0 }], projects: [] });
  await page.waitForTimeout(100);
  expect(await reconciliations(page)).toEqual([]);
  await emitDashboard(page, { generation: 2, serverStartedAt: 200, agents: [{ id: 'agent-1', panel: 'terminal', home: '/worktrees/cora', title: 'Working', attention: 'working', notificationState: { eventEpoch: secondEpoch, eventSequence: 2 }, queuedPromptCount: 0 }], projects: [] });
  await page.waitForTimeout(100);
  expect(await reconciliations(page)).toEqual([]);
  const later = { ...event, eventId: 'completion-b', eventEpoch: secondEpoch, eventSequence: 3, generatedAt: Date.now() + 1 };
  await emitDashboard(page, { generation: 3, serverStartedAt: 200, agents: [{ id: 'agent-1', panel: 'terminal', home: '/worktrees/cora', title: 'Ready', attention: 'finished', unread: true, completionId: later.eventId, notificationEvent: later, notificationState: { eventEpoch: secondEpoch, eventSequence: 3 }, queuedPromptCount: 0 }], projects: [] });
  await expect.poll(() => reconciliations(page)).toEqual([[{ displayTag: event.displayTag, eventId: event.eventId, eventEpoch: event.eventEpoch, eventSequence: event.eventSequence }]]);
});

test('retains an active message question and reconciles it only after resolution', async ({ page }) => {
  await installDashboardSocket(page);
  const epoch = '00000000-0000-4000-8000-000000000001';
  const event = { schemaVersion: 1 as const, eventId: 'message-question-1', eventEpoch: epoch, eventSequence: 1, entityId: 'agent:agent-1', generatedAt: Date.now(), kind: 'question' as const, agentId: 'agent-1', tag: 'agent-status-agent-1', displayTag: 'rac-v1-agent-status-agent-1', url: '/#agent=agent-1' };
  await recordWorkerReconciliations(page);
  const activeQuestion = { id: 'agent-1', panel: 'terminal', home: '/worktrees/cora', title: 'Ready', attention: 'finished', hasMessageQuestion: true, notificationEvent: event, notificationState: { eventEpoch: epoch, eventSequence: 1 }, queuedPromptCount: 0 };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // establish one active prose question
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, serverStartedAt: 100, agents: [activeQuestion], projects: [] } });
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    if (path === '/api/push/receipts') return route.fulfill({ status: 204 });
    if (path === '/api/agents/updates') return route.fulfill({ json: { agents: [] } });
    if (path === '/api/server/update-available') return route.fulfill({ json: { available: false, commitCount: 0 } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await expect.poll(() => dashboardSocketReady(page), { timeout: 15_000 }).toBe(true);
  await emitDashboard(page, { generation: 2, serverStartedAt: 100, agents: [activeQuestion], projects: [] });
  await page.waitForTimeout(100);
  expect(await reconciliations(page)).toEqual([]);
  await emitDashboard(page, { generation: 3, serverStartedAt: 100, agents: [{ ...activeQuestion, hasMessageQuestion: undefined, notificationEvent: undefined, notificationState: { eventEpoch: epoch, eventSequence: 2 } }], projects: [] });
  await expect.poll(() => reconciliations(page)).toEqual([[{ displayTag: event.displayTag, eventId: event.eventId, eventEpoch: event.eventEpoch, eventSequence: event.eventSequence }]]);
});

type Cursor = { installationId: string; scopeId: string; ordinal: number; eventHash: string; proof: string };
type LegacyReference = ExactEntry & { cursor?: Cursor };
type LegacyEntry = LegacyReference & { entityId: string; kind: 'question' | 'finished' };

// emulate the frozen base and installed WIP workers' exact reconcile wire contracts
async function installLegacyReceiptWorker(page: Page, initialEntries: LegacyEntry[], replacement: LegacyEntry, wip: boolean) {
  await page.addInitScript(({ initialEntries, replacement, wip }) => {
    const tray = new Map(initialEntries.map(entry => [entry.displayTag, entry]));
    const operations: Array<{ operation: string; entries?: LegacyReference[]; frontiers?: unknown; sessionGuard?: boolean }> = [];
    Object.defineProperty(window, '__legacyWorker', { value: { operations, entries: () => [...tray.values()] } });
    const active = {
      // accept only the exact reconciliation operations used by both older workers
      postMessage: (message: { protocolVersion: number; requestId: string; operation: string; entries?: LegacyReference[]; snapshotToken?: string }, ports: MessagePort[]) => {
        operations.push(structuredClone(message));
        const reply = (outcome: string, fields: object = {}) => ports[0]!.postMessage({ protocolVersion: 1, requestId: message.requestId, audibleClaim: false, outcome, ...fields });
        if (message.protocolVersion !== 1) return reply('invalid');
        if (message.operation === 'capabilities') return reply('capable', { systemUpdateProtocol: 1, ...(wip ? { agentNotificationProtocol: 2 } : {}) });
        if (message.operation === 'inventory') return reply('listed', { entries: [...tray.values()].sort((left, right) => left.displayTag < right.displayTag ? -1 : 1) });
        // the installed WIP worker understands a cursor in the exact tuple
        if (message.operation !== 'reconcile' || !Array.isArray(message.entries) || message.snapshotToken === undefined
          || message.entries.some(entry => Object.keys(entry).sort().join(',') !== (wip && entry.cursor !== undefined ? 'cursor,displayTag,eventEpoch,eventId,eventSequence' : 'displayTag,eventEpoch,eventId,eventSequence'))) return reply('invalid');
        let closed = false;
        // simulate a newer notice taking the exact slot while the server reply was pending
        if (message.entries.some(entry => entry.displayTag === replacement.displayTag)) tray.set(replacement.displayTag, replacement);
        // old workers retain a newer same-tag occupant
        for (const entry of message.entries) {
          const existing = tray.get(entry.displayTag);
          // only the complete unchanged tuple is eligible to close
          if (existing?.eventId !== entry.eventId || existing.eventEpoch !== entry.eventEpoch || existing.eventSequence !== entry.eventSequence
            || entry.cursor !== undefined && JSON.stringify(existing.cursor) !== JSON.stringify(entry.cursor)) continue;
          tray.delete(entry.displayTag);
          closed = true;
        }
        return reply(closed ? 'closed' : 'retained', { snapshotToken: message.snapshotToken });
      }
    };
    const registration = { active, getNotifications: async () => [] };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: Object.assign(new EventTarget(), {
      ready: Promise.resolve(registration), getRegistration: async () => registration, register: async () => registration
    }) });
  }, { initialEntries, replacement, wip });
}

// verify proved dismissals on both eligible page roles for each older wire protocol
for (const [wip, controlling] of [[false, true], [false, false], [true, true], [true, false]]) {
  test(`applies an older ${wip ? 'WIP' : 'base'} worker's exact committed receipt from a ${controlling ? 'controller' : 'spectator'}`, async ({ page }) => {
    await installDashboardSocket(page);
    const eventEpoch = '00000000-0000-4000-8000-000000000001';
    const cursor = { installationId: 'fixture', scopeId: 'agent-1', ordinal: 2, eventHash: 'h'.repeat(43), proof: 'a'.repeat(43) };
    const tracked: LegacyEntry = { displayTag: 'rac-v1-agent-status-agent-1', eventId: 'held-question', eventEpoch, eventSequence: 1, entityId: 'agent:agent-1', kind: 'question',
      ...(wip ? { cursor } : {})
    };
    const sibling: LegacyEntry = { ...tracked, displayTag: 'rac-v1-agent-status-other', eventId: 'sibling-question', entityId: 'agent:other',
      ...(wip ? { cursor: { ...cursor, scopeId: 'other' } } : {})
    };
    const oldSlot: LegacyEntry = { ...tracked, displayTag: 'rac-v1-compat-old-slot', eventId: 'acknowledged-compat' };
    const { cursor: _cursor, ...cursorless } = tracked;
    const unknown: LegacyEntry = { ...cursorless, displayTag: 'rac-v1-compat-unclassified', eventId: 'unresolved-older-alert' };
    // the WIP survivor differs only in its proof, so dropping the cursor would close it
    const successor: LegacyEntry = wip ? { ...oldSlot, cursor: { ...cursor, ordinal: 4, proof: 'b'.repeat(43) } }
      : { ...oldSlot, eventId: 'successor-question', eventSequence: 4 };
    await installLegacyReceiptWorker(page, [tracked, sibling, oldSlot, unknown], successor, wip);
    const event = { ...tracked, schemaVersion: 1, agentId: 'agent-1', tag: 'agent-status-agent-1', generatedAt: Date.now(), url: '/#agent=agent-1', cursor };
    const agent = { id: 'agent-1', panel: 'terminal', home: '/worktrees/fixtures', title: 'Waiting', attention: 'finished', hasMessageQuestion: true,
      worktreeLabel: 'Fixture', notificationEvent: event, notificationCursor: cursor, notificationState: { eventEpoch, eventSequence: 1 }, queuedPromptCount: 0
    };
    let committed = false;
    let reads = 0;
    let focusRequests = 0;
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      // use the same receipt endpoint for a controller and recipient
      if (path === '/api/auth/session') return route.fulfill({ json: { active: controlling, csrfToken: 'legacy-fixture', deviceName: 'Legacy worker fixture' } });
      if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, serverStartedAt: 100, agents: [agent], projects: [] } });
      if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-fixture' } });
      if (path.endsWith('/notifications/dismiss')) {
        focusRequests += 1;
        expect(route.request().postDataJSON()).toMatchObject({ cursor, includeFrontier: true });
        committed = true;
        return route.fulfill({ json: { frontier: { installationId: 'fixture', scopeId: 'agent-1', acknowledgedThrough: cursor.ordinal } } });
      }
      if (path === '/api/notifications/reconcile') {
        reads += 1;
        const { entries } = route.request().postDataJSON() as { entries: LegacyEntry[] };
        const approved = entries.filter(entry => (entry.eventId === tracked.eventId || entry.eventId === oldSlot.eventId)
          && (wip ? entry.cursor?.proof === cursor.proof : entry.cursor === undefined));
        const frontiers = committed && approved.length > 0 ? [{ installationId: cursor.installationId, scopeId: cursor.scopeId, acknowledgedThrough: 2 }] : [];
        return route.fulfill({ json: { entries: committed ? approved : [], trackedLegacy: approved.filter(entry => entry.cursor === undefined), frontiers } });
      }
      return route.fulfill({ status: 404, json: {} });
    });
    await page.goto('/');
    await page.bringToFront();
    const tray = () => page.evaluate(() => (window as typeof window & { __legacyWorker: { entries: () => LegacyEntry[] } }).__legacyWorker.entries());
    await expect.poll(() => reads).toBeGreaterThan(0);
    // ordinary dashboard progression does not decide durable downgrade authority
    if (controlling) {
      await expect.poll(() => dashboardSocketReady(page)).toBe(true);
      await emitDashboard(page, { generation: 2, serverStartedAt: 100, agents: [{ ...agent, attention: 'working', hasMessageQuestion: undefined,
        notificationEvent: undefined, notificationState: { eventEpoch, eventSequence: 2 }
      }], projects: [] });
      await expect(page.getByRole('tab', { name: /Working/u })).toBeVisible();
    } else await expect(page.getByRole('button', { name: 'Take control' })).toBeVisible();
    expect(await tray()).toEqual([tracked, sibling, oldSlot, unknown]);
    if (controlling) await page.getByRole('textbox', { name: 'Prompt' }).click();
    else {
      // a remote controller commits the same receipt for this spectator
      committed = true;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
    }
    await expect.poll(tray).toEqual([sibling, successor, unknown]);
    expect(focusRequests).toBe(controlling ? 1 : 0);
    const calls = await page.evaluate(() => (window as typeof window & { __legacyWorker: { operations: Array<{ operation: string; entries?: LegacyReference[]; frontiers?: unknown; sessionGuard?: boolean }> } }).__legacyWorker.operations);
    expect(calls.filter(call => call.operation === 'acknowledge')).toEqual([]);
    const exact = calls.filter(call => call.operation === 'reconcile');
    expect(exact.flatMap(call => call.entries ?? [])).toEqual([tracked, oldSlot].map(({ entityId: _entityId, kind: _kind, ...tuple }) => tuple));
    expect(exact.every(call => call.frontiers === undefined && call.sessionGuard === undefined)).toBe(true);
  });
}
