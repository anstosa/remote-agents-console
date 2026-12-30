import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { GoogleCalendarLifecycle } from '../src/google-calendar/lifecycle.js';
import type { CalendarSignal } from '../src/google-calendar/contracts.js';
import { adhocScratchPlace } from '../src/places/places.js';
import { QueuedPromptService, promptScope } from '../src/prompts/queue.js';
import { PromptService } from '../src/prompts/service.js';
import { NativeStructuredLaunchError } from '../src/transports/native-launch-error.js';
import { NativeQuestionAdmissionError } from '../src/agent-compatibility/service.js';
import { StockOmxHolderRetirementError } from '../src/transports/stock-omx-holder-control.js';
import { StructuredAgents, holderProcesses, type HolderWindows, type NativeCodexRuntime, type StructuredLaunch, type StructuredRecord, type StructuredProcesses } from '../src/transports/structured-agents.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';
import type { StockOmxHolderControl, StockOmxLaunchAttempt } from '../src/transports/stock-omx-provider-contract.js';
import * as privateFiles from '../src/settings/files.js';

// inject only directory-sync and rollback-publication faults after a real JSON rename
const faults = vi.hoisted(() => ({ directory: '', failSync: false, failRollback: false, onSync: undefined as (() => void) | undefined, waitSync: undefined as (() => Promise<void>) | undefined, onRename: undefined as ((marked: boolean) => Promise<void>) | undefined, onRead: undefined as (() => void) | undefined }));
// retain real filesystem persistence while controlling its exact publication boundary
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual,
    // observe reconciliation reads without changing their actual filesystem result
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      // only the selected private record can signal the readback barrier
      if (args[0] === join(faults.directory, 'agents.json')) faults.onRead?.();
      return await actual.readFile(...args);
    },
    // replace only the matching directory handle's durability operation
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      // regular file writes and unrelated directories remain untouched
      if (args[0] === faults.directory && args[1] === 0) {
        const sync = handle.sync.bind(handle);
        // notify after rename and optionally reject before directory sync
        handle.sync = async () => {
          const notify = faults.onSync;
          faults.onSync = undefined;
          notify?.();
          const wait = faults.waitSync;
          faults.waitSync = undefined;
          await wait?.();
          // one failure leaves the published marker present on disk
          if (faults.failSync) { faults.failSync = false; throw new Error('directory sync failed after rename'); }
          await sync();
        };
      }
      return handle;
    },
    // reject only the compensating marker removal before its rename can publish
    rename: async (...args: Parameters<typeof actual.rename>) => {
      // hold only a queued publication of the selected private record
      if (faults.onRename !== undefined && args[1] === join(faults.directory, 'agents.json')) {
        await faults.onRename(JSON.parse(await actual.readFile(args[0], 'utf8'))[0]?.stockOmxClear !== undefined);
      }
      // the already-published marker must remain visible when rollback fails
      if (faults.failRollback && typeof args[1] === 'string' && args[1] === join(faults.directory, 'agents.json')
          && JSON.parse(await actual.readFile(args[0], 'utf8'))[0]?.stockOmxClear === undefined) throw new Error('rollback rename failed');
      await actual.rename(...args);
    }
  };
});

const original = '019b0053-f4c5-7e19-8000-000000000003';
const replacement = '019b0053-f4c5-7e19-8000-000000000004';
const external = '019b0053-f4c5-7e19-8000-000000000005';
const model = { model: 'gpt-test', effort: 'high' };
const security = { filesystem: 'danger-full-access', approvals: 'on-request' };
const proof = { kind: 'omx' as const, processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64), processProofId: 'proof_123456789012345678901234', admittedAt: new Date(0).toISOString() };

// model one stock owner per launch without starting native processes
async function fixture({ resumePreflight = true, retainedAttach = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-clear-')));
  const file = join(root, 'agents.json');
  const launches: StructuredLaunch[] = [];
  const persisted: StructuredRecord[] = [];
  const connection: StructuredConnection = {
    // detect accidental model input
    deliver: vi.fn(async () => 'refused' as const),
    // allow the exact retained proof in the recovery fixture only
    ...(retainedAttach ? { confirmIdle: async () => () => true, reconcileNative: async () => true,
      recoverOwnedTerminal: vi.fn<NonNullable<StructuredConnection['recoverOwnedTerminal']>>(async () => undefined) } : {}),
    // forbid in-place stock owner resets
    newConversation: vi.fn(async () => false),
    // leave unrelated naming unavailable
    renameConversation: async () => false,
    // leave unrelated compaction unavailable
    compact: async () => 'unavailable',
    // avoid catalog discovery in the lifecycle fixture
    models: async () => [],
    // preserve only the model emitted by startup
    setModel: async () => false,
    // leave unrelated steering unavailable
    steer: async () => false,
    // provide an inert cancellation boundary
    cancel: async () => undefined,
    // leave unrelated questions unavailable
    answer: async () => false,
    close: vi.fn()
  };
  let emit!: (event: StructuredEvent) => void;
  // admit the replacement unless the scenario revokes proof
  const admitNative = vi.fn(async () => proof as typeof proof | undefined);
  const releaseNative = vi.fn();
  // a legacy Codex rollout is readable but cannot select a stock owner
  const preflightStockOmxResume = vi.fn(async (threadId: string) => {
    if (threadId === external) throw new NativeStructuredLaunchError('omx_stock_resume_unowned');
  });
  // retire successfully unless the scenario injects uncertainty
  const stop = vi.fn<StructuredProcesses['stop']>(async () => {});
  let fail = false;
  let hookTrustDrift = false;
  let firstRetired = false;
  const startupReplay: StructuredEvent[] = [];
  const attachedRecovery: Array<true | undefined> = [];
  const recoverStockOmx = vi.fn<NonNullable<StructuredProcesses['recoverStockOmx']>>(async holder => firstRetired && holder.pid === 101
    ? { state: 'retired-owner', conversation: original } : undefined);
  const recoverStockOmxIntent = vi.fn<NonNullable<StructuredProcesses['recoverStockOmxIntent']>>(async () => undefined);
  const processes: StructuredProcesses = {
    stockOmxStartup: true, admitNative, releaseNative, stop,
    ...(resumePreflight ? { preflightStockOmxResume } : {}),
    // use only the trimmed fixture history for resume
    conversationEnvironment: () => ({ CODEX_HOME: root }),
    // retain each startup intent before emitting the new owner's selected thread
    start: async (launch, receive) => {
      launches.push(launch);
      persisted.push(JSON.parse(await readFile(file, 'utf8'))[0]);
      // fail the second admission after retirement
      if (hookTrustDrift) throw new NativeQuestionAdmissionError('omx_hook_trust_required');
      // failed preparation must leave the fresh intent retryable
      if (fail) return undefined;
      emit = receive;
      // preserve exact selected thread on an owned resume
      const threadId = launch.resume ?? (launches.length === 1 ? original : replacement);
      const wrapper = { pid: 100 + launches.length, startTime: '10', bootId: '00000000-0000-0000-0000-000000000000', uid: 1000 };
      const stockOmx: StockOmxHolderControl = {
        schema: 'rac-stock-omx-holder/v1', rootId: `root-019b0053-f4c5-4e19-8000-00000000000${launches.length}`,
        rootPath: join(root, 'stock-omx-roots', `root-019b0053-f4c5-4e19-8000-00000000000${launches.length}`),
        reservationId: `reservation-019b0053-f4c5-4e19-8000-00000000000${launches.length}`, generation: 1
      };
      // replay the initial native selection before publishing its owner
      queueMicrotask(() => {
        receive({ type: 'conversation', id: threadId });
        receive({ type: 'model', current: model });
        receive({ type: 'history', conversationId: threadId, items: [] });
        // report selected cold bootstrap events before membership is published
        for (const event of startupReplay) receive(event);
        receive({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: '0.174.0', nonce: launch.nonce } });
      });
      return { connection, holder: { agentId: launch.id, socket: join(root, 'holder.sock'), pane: '%fixture', tmuxSocket: join(root, 'tmux'), host: true, pid: wrapper.pid, startTime: wrapper.startTime, nativeProof: proof, stockOmx, stockOmxHolder: { schema: 'rac-stock-omx-holder-control/v1', socket: join(root, 'control.sock'), stateRoot: join(stockOmx.rootPath, '.omx', 'state'), generation: `fixture-${launches.length}` } } };
    },
    // commit only the owner for the reported thread and exact provisional root
    stockOmxReady: async (holder, threadId) => ({ ...holder.stockOmx!, generation: 2, owner: {
      schema: 'rac-stock-omx-owner-evidence/v1', ownerId: `owner-${threadId}`, threadId, turnId: 'activation',
      wrapper: { pid: holder.pid!, startTime: holder.startTime!, bootId: '00000000-0000-0000-0000-000000000000', uid: 1000 },
      child: { pid: holder.pid! + 10, startTime: '11', bootId: '00000000-0000-0000-0000-000000000000', uid: 1000 },
      lineageToken: 'lineage-token', history: { startIndex: 0, reconciledIndex: 1 }
    } }),
    // restore the exact retained owner without a new process
    attach: async (holder, _kind, receive, options) => {
      if (!retainedAttach) return undefined;
      attachedRecovery.push(options.guardedColdResume);
      emit = receive;
      receive({ type: 'conversation', id: original });
      receive({ type: 'model', current: model });
      receive({ type: 'history', conversationId: original, nativeDisplayOnly: true, items: [] });
      return { holder, connection };
    },
    ...(retainedAttach ? { holderRunning: async (holder: { pid?: number }) => !firstRetired || holder.pid !== 101, recoverStockOmx, recoverStockOmxIntent } : {}),
    // omit terminal diagnostics from the fixture
    stderr: async () => undefined
  };
  // rebuild the controller over the same durable record after a simulated crash
  const create = () => new StructuredAgents(processes, { file, allowedModels: () => [model] });
  const agents = create();
  const place = adhocScratchPlace(root);
  // resolve the same selected place during owner replacement
  agents.usePlaces(async id => id === place.id ? place : undefined);
  const id = (await agents.launch(place, 'omx', { model, security }))!;
  expect(id).toBeDefined();
  expect((await agents.agent(id))?.structured?.lifecycle).toBe('live');
  return { agents, id, launches, persisted, connection, admitNative, releaseNative, preflightStockOmxResume, recoverStockOmx, recoverStockOmxIntent, stop, root, startupReplay, attachedRecovery,
    // independently retire only the first tagged owner
    retireFirst: () => { firstRetired = true; },
    // write a rollout that the configured native reader can actually locate
    writeRollout: async (threadId: string) => {
      const directory = join(root, 'sessions', '2026', '12', '21');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `rollout-2026-12-21T00-00-00-${threadId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: root, originator: 'codex-tui' } }));
    },
    // discard controller memory while retaining the same provider boundary
    recreate: () => { const next = create(); next.usePlaces(async id => id === place.id ? place : undefined); return next; },
    // simulate unavailable durable storage without mocking lifecycle persistence
    writable: async (value: boolean) => await chmod(root, value ? 0o700 : 0o500),
    // force a replacement preparation failure
    failStart: () => { fail = true; },
    // make only the replacement's admission fail
    failHookTrust: () => { hookTrustDrift = true; },
    // publish native activity while replacement admission is pending
    emit: (event: StructuredEvent) => emit(event),
    // inspect the durable selected owner
    read: async () => JSON.parse(await readFile(file, 'utf8'))[0] as StructuredRecord,
    // remove the fixture only after its pending writes settle
    cleanup: async () => { await agents.saved(); await rm(root, { recursive: true, force: true }); }
  };
}

// reject an unowned target or a missing provider check without disturbing the current writer
test.each([true, false])('stock OMX preserves its current owner when resume preflight cannot proceed (checker=%s)', async resumePreflight => {
  const f = await fixture({ resumePreflight });
  try {
    await f.writeRollout(external);
    const before = await f.read();
    const sourceProcessKey = (await f.agents.agent(f.id))?.recoveryProcessKey;
    await expect(f.agents.switchConversation(f.id, external)).rejects.toMatchObject({
      reason: resumePreflight ? 'omx_stock_resume_unowned' : 'omx_workflow_launch_unproved'
    });
    expect(f.connection.close).not.toHaveBeenCalled();
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.launches).toHaveLength(1);
    expect((await f.agents.agent(f.id))?.structured?.lifecycle).toBe('live');
    expect((await f.agents.agent(f.id))?.recoveryProcessKey).toBe(sourceProcessKey);
    await f.agents.saved();
    expect(await f.read()).toEqual(before);
  } finally { await f.cleanup(); }
});

// preflight must allow the current owner before ordinary retirement physically stops it
test('stock OMX checks ownership before retiring an exact current owner for restart', async () => {
  const f = await fixture();
  try {
    await f.writeRollout(original);
    expect(await f.agents.restart(f.id, { requireConversation: true })).toBe(true);
    expect(f.preflightStockOmxResume).toHaveBeenCalledExactlyOnceWith(original, expect.objectContaining({ stockOmx: expect.objectContaining({ owner: expect.objectContaining({ threadId: original }) }) }));
    expect(f.preflightStockOmxResume).toHaveBeenCalledBefore(f.stop);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.launches[1]?.resume).toBe(original);
  } finally { await f.cleanup(); }
});

// every kind of reset preserves the original stock writer while it owns a guarded send
test.each(['ambiguous start', 'adopted with failed dequeue'] as const)('stock OMX refuses owner replacement with %s', async guard => {
  const f = await fixture({ retainedAttach: true });
  try {
    await f.agents.saved();
    const selected = await f.read();
    await writeFile(join(f.root, 'agents.json'), JSON.stringify([{ ...selected, turnState: 'unknown', turnUncertain: true }]));
    const recovered = f.recreate();
    await recovered.reattach();
    const calendar = vi.fn<Parameters<StructuredAgents['useCalendarLifecycle']>[0]>(async (_event, confirm) => confirm === true ? true : undefined);
    const invalid = vi.fn(async () => {});
    recovered.useCalendarLifecycle(calendar, invalid);
    await expect(recovered.turns.reconcileUnownedIdle!(f.id, async () => () => true)).resolves.toBe(true);
    const scope = promptScope(f.id);
    const queue = new QueuedPromptService(join(f.root, 'guarded-queue.json'));
    const queued = (await queue.enqueue(scope, 'Queued native input'))!;
    const terminal = { type: 'settled', message: 'Completed input' } as const;
    // distinguish a wire attempt with no outcome from an exactly adopted finished turn
    vi.mocked(f.connection.deliver).mockImplementationOnce(async (_prompt, correlation) => {
      expect(correlation?.retainedIdle?.current()).toBe(true);
      correlation!.retainedIdle!.attempted();
      if (guard === 'ambiguous start') return 'refused';
      f.emit({ type: 'turn', nativeTurnId: 'managed-turn', turn: { type: 'started' } });
      f.emit({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: original, turnId: 'managed-turn', clientUserMessageId: correlation!.clientUserMessageId, at: 1 } });
      f.emit({ type: 'transcript', nativeTurnId: 'managed-turn', item: { id: 'managed-echo', kind: 'message', role: 'user', text: queued.text } });
      f.emit({ type: 'turn', nativeTurnId: 'managed-turn', turn: terminal });
      return 'started';
    });
    await expect(recovered.deliver(f.id, queued.text, { queued: true, activityId: queued.id })).resolves.toBe(guard === 'ambiguous start' ? 'busy' : 'started');
    // remove nothing if durable dequeue fails after a proved native result
    if (guard === 'adopted with failed dequeue') {
      const write = vi.spyOn(privateFiles, 'writePrivate').mockRejectedValueOnce(new Error('fixture dequeue failed'));
      try { await expect(queue.remove(scope, queued.id)).rejects.toThrow('fixture dequeue failed'); }
      finally { write.mockRestore(); }
      expect(await recovered.turns.observe((await recovered.agent(f.id))!, {})).toEqual(terminal);
    }
    await recovered.saved();
    const before = await f.read();
    const beforeCalendar = calendar.mock.calls.length;
    const onReset = vi.fn();
    expect(before.retainedIdleAttempt).toMatchObject({ activityId: queued.id, conversationId: original });
    expect(before.calendarActivity).toMatchObject({ activityId: queued.id, conversationId: original });
    await expect(recovered.automationIdentity(f.id, 'omx')).resolves.toMatchObject({ unsettled: true });
    await expect(recovered.nativeCommandRevision(f.id)).resolves.toBeUndefined();
    await expect(recovered.newConversation(f.id, undefined, onReset)).resolves.toBe('busy');
    await expect(recovered.turns.deliver(f.id, '/clear', [], { operatorAction: 'clear' })).resolves.toEqual({ status: 'busy' });
    await expect(recovered.restartAtGeneration(f.id, before.processGeneration!, 'guarded-restart')).resolves.toBe('invalid_state');
    await expect(recovered.restart(f.id, { requireConversation: true })).resolves.toBe(false);
    await expect(recovered.stop(f.id, 'guarded stop')).resolves.toBe(false);
    expect(onReset).not.toHaveBeenCalled();
    expect(invalid).not.toHaveBeenCalled();
    expect(calendar).toHaveBeenCalledTimes(beforeCalendar);
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.connection.close).not.toHaveBeenCalled();
    expect(f.launches).toHaveLength(1);
    expect(f.admitNative).not.toHaveBeenCalled();
    expect(await f.read()).toEqual(before);
    expect(await queue.next(scope)).toMatchObject({ id: queued.id });
    // a later transport loss can still reconnect the same physical owner
    f.emit({ type: 'exited' });
    await vi.waitFor(async () => expect((await recovered.agent(f.id))?.structured).toMatchObject({ lifecycle: 'failed', nativeHolderReconnect: true }));
    const key = (await recovered.agent(f.id))?.recoveryProcessKey;
    await expect(recovered.reconnectHolder(f.id, key!)).resolves.toBe(true);
    expect(await f.read()).toMatchObject({
      holder: before.holder, processGeneration: before.processGeneration, conversationId: before.conversationId, retainedIdleAttempt: before.retainedIdleAttempt
    });
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.launches).toHaveLength(1);
    await recovered.saved();
    // a retirement's marker-free rename cannot grant authority while its sync is pending
    if (guard === 'adopted with failed dequeue') {
      // remove Calendar's independent guard before racing owner-marker retirement
      f.emit({ type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: original, turnId: 'managed-turn', outcome: 'done', at: 2 } });
      await vi.waitFor(async () => expect((await f.read()).calendarActivity).toBeUndefined());
      await expect(queue.remove(scope, queued.id)).resolves.toMatchObject({ id: queued.id });
      const syncing = Promise.withResolvers<void>();
      const finishSync = Promise.withResolvers<void>();
      faults.directory = f.root;
      faults.failSync = true;
      faults.waitSync = async () => { syncing.resolve(); await finishSync.promise; };
      const retiring = recovered.turns.acknowledgeConsumed!(f.id, queued.id);
      try {
        await syncing.promise;
        await expect(recovered.turns.guardedAttempt!(f.id, queued.id)).resolves.toBe(true);
        await expect(recovered.newConversation(f.id, undefined, onReset)).resolves.toBe('busy');
        await expect(recovered.restartAtGeneration(f.id, before.processGeneration!, 'guarded-sync')).resolves.toBe('invalid_state');
        expect(f.stop).not.toHaveBeenCalled();
        expect(onReset).not.toHaveBeenCalled();
      } finally {
        finishSync.resolve();
        await expect(retiring).resolves.toBe(false);
        faults.directory = '';
        faults.failSync = false;
        faults.waitSync = undefined;
      }
      expect(await f.read()).toMatchObject({ retainedIdleAttempt: { activityId: queued.id, consumed: true, adoptedTurnId: 'managed-turn' } });
      await expect(recovered.turns.acknowledgeConsumed!(f.id, queued.id)).resolves.toBe(true);
      expect((await f.read()).retainedIdleAttempt).toBeUndefined();
      await expect(queue.next(scope)).resolves.toBeUndefined();
      expect(f.connection.deliver).toHaveBeenCalledOnce();
    }
  } finally { await f.cleanup(); }
});

// a verified absent holder permits a fresh same-thread view without resending its original queue
test.each(['completed', 'committed before publication', 'retired committed successor', 'foreign retired successor', 'no effect before startup', 'exact Calendar receipt', 'Calendar timestamp unavailable', 'unavailable Calendar sink retry', 'unavailable Calendar holder retry'] as const)('stock OMX cold resume preserves unresolved ownership after exact old-holder retirement (%s)', async state => {
  const f = await fixture({ retainedAttach: true });
  try {
    await f.writeRollout(original);
    await f.agents.saved();
    const prior = await f.read();
    await writeFile(join(f.root, 'agents.json'), JSON.stringify([{ ...prior, turnUncertain: true, turnState: 'unknown' }]));
    let recovered = f.recreate();
    let acceptCalendar = false;
    let acceptCalendarStart = false;
    const realUnavailable = state === 'unavailable Calendar sink retry' || state === 'unavailable Calendar holder retry';
    const calendarFile = join(f.root, 'calendar-lifecycle.json');
    const signals: CalendarSignal[] = [];
    const calendar = vi.fn<Parameters<StructuredAgents['useCalendarLifecycle']>[0]>(async (event, strict) => {
      if (event.type !== 'settled') return;
      expect(strict).toBe(true);
      return acceptCalendar;
    });
    const unavailable = vi.fn<NonNullable<Parameters<StructuredAgents['useCalendarLifecycle']>[4]>>(async () => acceptCalendar);
    const confirmStart = vi.fn<NonNullable<Parameters<StructuredAgents['useCalendarLifecycle']>[5]>>(async () => acceptCalendarStart);
    const confirmQuestion = vi.fn<NonNullable<Parameters<StructuredAgents['useCalendarLifecycle']>[6]>>(async () => true);
    const retired = vi.fn(async () => {});
    // preserve actual lifecycle persistence and exact native coordinates in cold retry cases
    const bindRealCalendar = (controller: StructuredAgents) => {
      const lifecycle = new GoogleCalendarLifecycle({ file: calendarFile, sink: { admit: async () => true,
        signal: async (event: CalendarSignal) => { signals.push(event); }, confirmUnavailable: async () => acceptCalendar },
        labels: async () => ({ worktree: 'Fixture', agent: 'OMX' }) });
      controller.useCalendarLifecycle((event, strict) => strict === true && event.type === 'settled' ? lifecycle.confirmStructuredTerminal(event) : lifecycle.observeStructured(event),
        undefined, event => lifecycle.releaseStructuredTerminal(event), (id, agentId) => lifecycle.ownsStructuredActivity(id, agentId),
        (event, released, retryOnly) => lifecycle.confirmStructuredUnavailable(event, released, retryOnly),
        event => lifecycle.confirmStructuredStart(event), event => lifecycle.confirmStructuredQuestion(event));
      return lifecycle;
    };
    const realCalendar = realUnavailable ? bindRealCalendar(recovered) : undefined;
    // reserve capture only for the fixture cases with Calendar enabled
    if (state === 'exact Calendar receipt' || state === 'Calendar timestamp unavailable') {
      recovered.useCalendarLifecycle(calendar, undefined, retired, async () => true, unavailable, state === 'exact Calendar receipt' ? confirmStart : undefined, confirmQuestion);
    }
    await recovered.reattach();
    await expect(recovered.turns.reconcileUnownedIdle!(f.id, async () => () => true)).resolves.toBe(true);
    const queue = new QueuedPromptService(join(f.root, 'cold-resume-queue.json'));
    const scope = promptScope(f.id);
    const queued = (await queue.enqueue(scope, 'An original queued prompt'))!;
    await realCalendar?.admit({ id: queued.id, agentId: f.id, kind: 'omx', submittedAt: new Date(1).toISOString(), transport: 'structured' });
    // deliver exactly one managed turn before the old holder goes away
    vi.mocked(f.connection.deliver).mockImplementationOnce(async (_prompt, correlation) => {
      expect(correlation?.retainedIdle?.current()).toBe(true);
      correlation!.retainedIdle!.attempted();
      f.emit({ type: 'turn', nativeTurnId: 'old-managed-turn', turn: { type: 'started' } });
      f.emit({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: original, turnId: 'old-managed-turn', clientUserMessageId: correlation!.clientUserMessageId, at: 1 } });
      f.emit({ type: 'transcript', nativeTurnId: 'old-managed-turn', item: { id: 'old-managed-user', kind: 'message', role: 'user', text: queued.text } });
      return 'started';
    });
    await expect(recovered.deliver(f.id, queued.text, { activityId: queued.id })).resolves.toBe('started');
    // retain the actual question while the old owner ends without a finish timestamp
    if (realUnavailable) {
      const question = { conversationId: original, turnId: 'old-managed-turn', requestId: 'known', itemId: 'old-question' };
      f.emit({ type: 'native-lifecycle', lifecycle: { ...question, type: 'question-opened', at: 22 } });
      f.emit({ type: 'native-lifecycle', lifecycle: { ...question, type: 'question-resolved', at: 43 } });
      await vi.waitFor(async () => expect((await f.read()).calendarActivity?.question).toMatchObject({ openedAt: 22, resolvedAt: 43 }));
    }
    // retain the actual source timestamp while the Calendar sink refuses the receipt
    if (state === 'exact Calendar receipt') {
      f.emit({ type: 'native-lifecycle', lifecycle: { type: 'question-opened', conversationId: original, turnId: 'old-managed-turn', requestId: 'known', itemId: 'old-question', at: 22 } });
      f.emit({ type: 'native-lifecycle', lifecycle: { type: 'question-resolved', conversationId: original, turnId: 'old-managed-turn', requestId: 'known', itemId: 'old-question', at: 43 } });
      f.emit({ type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: original, turnId: 'old-managed-turn', at: 123, outcome: 'done' } });
      await vi.waitFor(async () => expect((await f.read()).calendarActivity).toMatchObject({ startedAt: 1, question: { openedAt: 22, resolvedAt: 43 }, terminal: { at: 123, outcome: 'done' } }));
      expect(calendar).not.toHaveBeenCalled();
      expect(confirmQuestion).not.toHaveBeenCalled();
    }
    await recovered.saved();
    const originalOwner = await f.read();
    await expect(recovered.resume(f.id, original)).resolves.toBe(false);
    expect(f.recoverStockOmx).not.toHaveBeenCalled();
    f.retireFirst();
    f.emit({ type: 'exited' });
    await vi.waitFor(async () => expect((await recovered.agent(f.id))?.structured?.lifecycle).toBe('exited'));
    await recovered.saved();
    const exited = await f.read();
    await expect(recovered.resume(f.id, undefined, { automatic: true })).resolves.toBe(false);
    await expect(recovered.resume(f.id, external)).resolves.toBe(false);
    // cold bootstrap replay cannot turn a historical result into a live receipt
    f.startupReplay.push({ type: 'turn', nativeTurnId: 'old-managed-turn', turn: { type: 'settled', message: 'Unqualified bootstrap result' } });
    await expect(recovered.resume(f.id, original)).resolves.toBe(true);
    expect(f.recoverStockOmx).toHaveBeenCalledExactlyOnceWith(originalOwner.holder, originalOwner.home);
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.launches.map(launch => launch.resume)).toEqual([undefined, original]);
    expect(f.launches[1].guardedColdResume).toBe(true);
    expect(f.attachedRecovery).toEqual([undefined, true]);
    let successorGeneration = originalOwner.processGeneration! + 1;
    // reopen the exact pending controller snapshot after the host commits a successor
    if (state === 'committed before publication' || state === 'retired committed successor' || state === 'foreign retired successor') {
      const current = await f.read();
      const ready = current.holder;
      if (ready === undefined || 'schema' in ready || ready.stockOmx === undefined || ready.stockOmxHolder === undefined) throw new Error('missing stock fixture owner');
      const { owner, ...routing } = ready.stockOmx;
      const attemptId = 'attempt-019b0053-f4c5-4e19-8000-000000000013';
      const baseDirectory = join(f.root, 'attempts');
      const identity = { device: '1', inode: '2', uid: 1000 };
      const attempt: StockOmxLaunchAttempt = { schema: 'rac-stock-omx-launch-attempt/v1', attemptId, agentId: f.id,
        claimId: 'claim-019b0053-f4c5-4e19-8000-000000000011', gateGeneration: 'gate-019b0053-f4c5-4e19-8000-000000000012',
        holderGeneration: ready.stockOmxHolder.generation, endpoint: ready.stockOmxHolder, baseDirectory,
        attemptDirectory: join(baseDirectory, attemptId), baseIdentity: identity, holderDirectoryIdentity: identity,
        attemptIdentity: identity, armedIdentity: identity, controllerLockIdentity: identity };
      const staged = { ...ready, stockOmx: { ...routing, generation: routing.generation - 1 }, stockOmxAttempt: attempt };
      const committed = { ...staged, stockOmx: { ...routing, owner } };
      const beforePublication = state === 'committed before publication' ? { ...f.persisted[1], holder: staged }
        : { ...current, lifecycle: 'starting', stockOmxIntent: f.persisted[1].stockOmxIntent, holder: committed };
      await writeFile(join(f.root, 'agents.json'), JSON.stringify([beforePublication]));
      f.recoverStockOmx.mockResolvedValueOnce(state === 'committed before publication' ? { state: 'committed', holder: committed, conversation: original }
        : { state: 'retired-owner', conversation: state === 'retired committed successor' ? original : external });
      recovered = f.recreate();
      await recovered.reattach();
      expect(f.launches).toHaveLength(2);
      // a mismatched retirement never spends the exact committed successor proof
      if (state === 'foreign retired successor') {
        expect(await f.read()).toMatchObject({ lifecycle: 'failed', holder: committed, guardedColdResume: current.guardedColdResume });
        await expect(recovered.resume(f.id, original)).resolves.toBe(false);
        expect(f.connection.deliver).toHaveBeenCalledOnce();
        return;
      }
      // the exact dead successor can release only its own launch generation
      if (state === 'retired committed successor') {
        expect(await f.read()).toMatchObject({ lifecycle: 'exited', conversationId: original });
        expect((await f.read()).holder).toBeUndefined();
        await expect(recovered.resume(f.id, original)).resolves.toBe(true);
        expect(f.launches.map(launch => launch.resume)).toEqual([undefined, original, original]);
        successorGeneration += 1;
      }
    }
    // a witnessed ownerless preparation can retry only the original selected thread
    if (state === 'no effect before startup') {
      await writeFile(join(f.root, 'agents.json'), JSON.stringify([f.persisted[1]]));
      f.recoverStockOmxIntent.mockResolvedValueOnce({ state: 'no-effect' });
      recovered = f.recreate();
      await recovered.reattach();
      expect((await f.read()).lifecycle).toBe('exited');
      await expect(recovered.resume(f.id, external)).resolves.toBe(false);
      await expect(recovered.resume(f.id, original)).resolves.toBe(true);
      expect(f.launches.map(launch => launch.resume)).toEqual([undefined, original, original]);
    }
    expect(await f.read()).toMatchObject({
      lifecycle: 'live', conversationId: original, processGeneration: successorGeneration,
      retainedIdleAttempt: originalOwner.retainedIdleAttempt, ownedNativeTurn: originalOwner.ownedNativeTurn,
      turnRevision: exited.turnRevision, turnEventRevision: exited.turnEventRevision, turnNativeId: exited.turnNativeId
    });
    await expect(recovered.deliver(f.id, queued.text, { activityId: queued.id })).resolves.toBe('busy');
    await expect(queue.next(scope)).resolves.toMatchObject({ id: queued.id });
    await expect(recovered.turns.pendingOwnedTerminal!(f.id)).resolves.toBe(queued.id);
    await expect(recovered.turns.ownedTerminal!(f.id, queued.id)).resolves.toBeUndefined();
    vi.mocked(f.connection.recoverOwnedTerminal!).mockResolvedValueOnce({ outcome: 'completed', answer: 'Saved old outcome' });
    await expect(recovered.turns.ownedTerminal!(f.id, queued.id)).resolves.toEqual({ type: 'settled', message: 'Saved old outcome' });
    expect(f.connection.recoverOwnedTerminal).toHaveBeenCalledWith(original, 'old-managed-turn', 'old-managed-user');
    expect(await recovered.turns.observe((await recovered.agent(f.id))!, {})).toBeUndefined();
    expect(f.connection.deliver).toHaveBeenCalledOnce();
    expect(f.stop).not.toHaveBeenCalled();
    // retire the resolved lineage only after the next exact send belongs to this holder
    expect(await queue.remove(scope, queued.id)).toMatchObject({ id: queued.id });
    await expect(recovered.turns.acknowledgeConsumed!(f.id, queued.id)).resolves.toBe(true);
    // repeat the saved unavailable sink stage after a fresh controller replaces its first attempt
    if (realUnavailable) {
      acceptCalendar = state === 'unavailable Calendar holder retry';
      const persist = privateFiles.writePrivate;
      const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
        if (acceptCalendar && path === join(f.root, 'agents.json') && JSON.parse(value)[0]?.calendarActivity === undefined) throw new Error('cold Calendar receipt retirement failed');
        await persist(path, value);
      });
      try { await expect(recovered.turns.acknowledgeOwnedTerminal!(f.id, queued.id)).resolves.toBe(false); }
      finally { write.mockRestore(); }
      const receipt = JSON.parse(await readFile(calendarFile, 'utf8')).records[0];
      expect(receipt).toMatchObject({ startedAt: new Date(1).toISOString(), questionAt: new Date(22).toISOString(), questionResolvedAt: new Date(43).toISOString(),
        captureUnavailable: { activityId: queued.id, holderPid: 101, turnId: 'old-managed-turn' } });
      expect(receipt.finishedAt).toBeUndefined();
      expect(receipt.terminal === true).toBe(state === 'unavailable Calendar holder retry');
      await recovered.saved();
      recovered = f.recreate();
      bindRealCalendar(recovered);
      await recovered.reattach();
      acceptCalendar = true;
    }
    // failed Calendar confirmation keeps the original correlation and the new queue fenced
    if (state === 'exact Calendar receipt' || state === 'Calendar timestamp unavailable') {
      acceptCalendarStart = true;
      await expect(recovered.turns.acknowledgeOwnedTerminal!(f.id, queued.id)).resolves.toBe(false);
      expect((await f.read()).calendarActivity).toEqual(originalOwner.calendarActivity);
      await expect(recovered.deliver(f.id, 'Wait for Calendar evidence')).resolves.toBe('busy');
      // restart the controller with the old timestamp or missing-capture owner still retained
      await recovered.saved();
      recovered = f.recreate();
      recovered.useCalendarLifecycle(calendar, undefined, retired, async () => true, unavailable, state === 'exact Calendar receipt' ? confirmStart : undefined, confirmQuestion);
      await recovered.reattach();
      await expect(recovered.turns.pendingOwnedTerminal!(f.id)).resolves.toBe(queued.id);
      expect((await f.read()).ownedNativeTurn).toMatchObject({ acknowledged: true, terminal: { type: 'settled', message: 'Saved old outcome' } });
      acceptCalendar = true;
    }
    await expect(recovered.turns.acknowledgeOwnedTerminal!(f.id, queued.id)).resolves.toBe(true);
    expect((await f.read()).calendarActivity).toBeUndefined();
    if (realUnavailable) {
      expect(JSON.parse(await readFile(calendarFile, 'utf8')).records).toEqual([]);
      expect(signals.map(event => event.type)).toEqual(['sent', 'started', 'question']);
    }
    const oldCalendar = { activityId: queued.id, agentId: f.id, kind: 'omx', processProofId: proof.processProofId,
      holderPid: 101, holderStartTime: '10', processGeneration: originalOwner.processGeneration, conversationId: original, turnId: 'old-managed-turn' };
    // verify exact retry data or honest absence without a fabricated terminal event
    if (state === 'exact Calendar receipt') {
      const exact = { ...oldCalendar, type: 'settled', at: new Date(123).toISOString(), outcome: 'done' };
      const terminals = calendar.mock.calls.filter(([event]) => event.type === 'settled');
      expect(terminals.length).toBeGreaterThan(1);
      expect(terminals).toEqual(terminals.map(() => [exact, true]));
      expect(retired).toHaveBeenCalledExactlyOnceWith(exact);
      expect(confirmStart.mock.calls).toEqual(confirmStart.mock.calls.map(() => [{ ...oldCalendar, type: 'started', at: new Date(1).toISOString() }]));
      expect(confirmStart.mock.calls.length).toBeGreaterThan(1);
      const question = { ...oldCalendar, requestId: 'known', itemId: 'old-question' };
      expect(confirmQuestion.mock.calls.length).toBe(terminals.length * 2);
      expect(confirmQuestion.mock.calls).toEqual(terminals.flatMap(() => [[{ ...question, type: 'question-opened', at: new Date(22).toISOString() }],
        [{ ...question, type: 'question-resolved', at: new Date(43).toISOString() }]]));
      expect(unavailable).not.toHaveBeenCalled();
    }
    if (state === 'Calendar timestamp unavailable') {
      expect(unavailable.mock.calls).toEqual([[oldCalendar], [oldCalendar], [oldCalendar, true]]);
      expect(calendar.mock.calls.map(([event]) => event.type)).toEqual(['started']);
      expect(retired).not.toHaveBeenCalled();
    }
    const next = (await queue.enqueue(scope, 'A new prompt after recovery'))!;
    vi.mocked(f.connection.deliver).mockImplementationOnce(async (_prompt, correlation) => {
      expect(correlation?.retainedIdle?.current()).toBe(true);
      correlation!.retainedIdle!.attempted();
      f.emit({ type: 'turn', nativeTurnId: 'new-managed-turn', turn: { type: 'started' } });
      f.emit({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: original, turnId: 'new-managed-turn', clientUserMessageId: correlation!.clientUserMessageId, at: 2 } });
      f.emit({ type: 'transcript', nativeTurnId: 'new-managed-turn', item: { id: 'new-managed-user', kind: 'message', role: 'user', text: next.text } });
      return 'started';
    });
    await expect(recovered.deliver(f.id, next.text, { activityId: next.id })).resolves.toBe('started');
    await recovered.saved();
    expect(await f.read()).toMatchObject({ ownedNativeTurn: { promptId: next.id, turnId: 'new-managed-turn', processGeneration: successorGeneration } });
    expect((await f.read()).guardedColdResume).toBeUndefined();
  } finally { await f.cleanup(); }
});

// the production holder adapter forwards quiet recovery only for the admitted guarded launch
test('stock OMX forwards guarded and ordinary resume options to its production provider boundary', async () => {
  const f = await fixture();
  try {
    await f.writeRollout(original);
    const start = vi.fn(async () => undefined);
    const native = { stockOmx: { start } } as unknown as NativeCodexRuntime;
    const processes = holderProcesses({} as HolderWindows, {
      omx: { program: '/fixture/omx', args: [], env: { CODEX_HOME: f.root }, launchable: true }
    }, undefined, undefined, undefined, native);
    const bindStockOmxIntent = vi.fn(async () => true);
    const launch = { ...f.launches[0], resume: original, bindStockOmxIntent };
    const receive = vi.fn();
    await processes.start({ ...launch, guardedColdResume: true }, receive);
    await processes.start(launch, receive);
    expect(bindStockOmxIntent.mock.calls).toEqual(Array.from({ length: 2 }, () => [{ schema: 'rac-stock-omx-startup-intent/v1', operation: 'resume', conversation: original }]));
    expect(start).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenNthCalledWith(1, expect.objectContaining({ resume: original, guardedColdResume: true }), receive);
    expect(start).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ guardedColdResume: true }), receive);
  } finally { await f.cleanup(); }
});

// ownerless retry preserves its exact unresolved intent rather than starting a fresh owner
test('stock OMX refuses an unowned retained resume intent without replacing it', async () => {
  const f = await fixture();
  try {
    await f.writeRollout(external);
    expect(await f.agents.stop(f.id, 'Fixture process exited')).toBe(true);
    await f.agents.saved();
    const exited = await f.read();
    delete exited.conversationId;
    exited.stockOmxIntent = { schema: 'rac-stock-omx-startup-intent/v1', operation: 'resume', conversation: external };
    await writeFile(join(f.root, 'agents.json'), JSON.stringify([exited]));
    const recovered = f.recreate();
    await expect(recovered.resume(f.id)).rejects.toMatchObject({ reason: 'omx_stock_resume_unowned' });
    expect(f.preflightStockOmxResume).toHaveBeenCalledExactlyOnceWith(external, undefined);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.launches).toHaveLength(1);
    await recovered.saved();
    expect(await f.read()).toEqual(exited);
  } finally { await f.cleanup(); }
});

// intentional clear replaces the owner without sending a model prompt or inheriting history
test('stock OMX clear starts a distinct owner and preserves model and security', async () => {
  const f = await fixture();
  try {
    const before = await f.read();
    const revision = await f.agents.nativeCommandRevision(f.id);
    await f.agents.commandNotice(f.id, 'old conversation notice', revision);
    const beforeProcess = (await f.agents.agent(f.id))!.recoveryProcessKey;
    const settled = vi.fn();
    expect(await f.agents.newConversation(f.id, revision, settled)).toBe('ok');
    expect(f.launches).toHaveLength(2);
    expect(f.launches[1]).toMatchObject({ id: f.id, model, security, nativeAdmission: proof });
    expect(f.launches[1].resume).toBeUndefined();
    expect(f.launches[1].continue).toBeUndefined();
    expect(f.persisted[1]).toMatchObject({ lifecycle: 'exited', stockOmxIntent: { operation: 'new' } });
    expect(f.persisted[1].conversationId).toBeUndefined();
    expect(f.stop).toHaveBeenCalledWith(before.holder, expect.anything());
    expect(f.connection.newConversation).not.toHaveBeenCalled();
    expect(f.connection.deliver).not.toHaveBeenCalled();
    expect(f.releaseNative).toHaveBeenCalledWith(proof);
    expect(await f.read()).toMatchObject({ id: f.id, conversationId: replacement, lifecycle: 'live', processGeneration: 2 });
    expect((await f.read()).holder?.stockOmx?.rootId).not.toBe(before.holder?.stockOmx?.rootId);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ agentId: f.id, mode: 'stock-owner-replacement',
      before: { conversationId: original, processKey: beforeProcess },
      after: { conversationId: replacement, processKey: (await f.agents.agent(f.id))!.recoveryProcessKey } });
    expect((await f.agents.transcript(f.id, 100))?.items).toEqual([]);
    expect(await f.agents.newConversation(f.id, revision)).toBe('refused');
    expect(f.launches).toHaveLength(2);
  } finally { await f.cleanup(); }
});

// refusal to record clear must not touch the selected native owner
test('stock OMX clear preserves the old owner when its pre-retirement marker cannot be persisted', async () => {
  const f = await fixture();
  // suppress the expected permission error from the persistence fault
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    f.emit({ type: 'usage', usage: { cost: 1, contextTokens: 80_000, contextPercent: 80 } });
    await f.writable(false);
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    expect(f.agents.contextTokens(f.id)).toBe(80_000);
    expect((await f.agents.transcript(f.id, 100))?.status).toMatchObject({ contextTokens: 80_000, contextPercent: 80 });
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.connection.close).not.toHaveBeenCalled();
    expect(f.launches).toHaveLength(1);
    expect((await f.agents.agent(f.id))?.structured?.lifecycle).toBe('live');
    expect(await f.read()).toMatchObject({ conversationId: original, lifecycle: 'live' });
    await f.writable(true);
    expect(await f.agents.newConversation(f.id)).toBe('ok');
  } finally { log.mockRestore(); await f.writable(true); await f.cleanup(); }
});

// durable clear intent survives losing every in-memory mutation after owner retirement
test('stock OMX clear never resumes its old conversation after a post-retirement write failure and controller crash', async () => {
  const f = await fixture();
  f.emit({ type: 'usage', usage: { cost: 1, contextTokens: 80_000, contextPercent: 80 } });
  // fail only the second phase after the exact owner was successfully retired
  f.stop.mockImplementationOnce(async () => {
    expect(await f.read()).toMatchObject({ conversationId: original, stockOmxClear: { conversationId: original, processGeneration: 1 } });
    await f.writable(false);
  });
  // suppress expected storage errors without replacing persistence behavior
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    expect(f.launches).toHaveLength(1);
    expect(f.agents.contextTokens(f.id)).toBeUndefined();
    expect((await f.agents.transcript(f.id, 100))?.status).toEqual({ extension: [] });
    expect(await f.read()).toMatchObject({ conversationId: original, stockOmxClear: { conversationId: original, processGeneration: 1 } });
    await f.agents.saved();
    await f.writable(true);
    const recovered = f.recreate();
    await recovered.reattach();
    expect(await f.read()).toMatchObject({ lifecycle: 'exited', stockOmxIntent: { operation: 'new' } });
    expect((await f.read()).conversationId).toBeUndefined();
    expect((await f.read()).stockOmxClear).toBeUndefined();
    expect(await recovered.restart(f.id, { requireConversation: true })).toBe(false);
    expect(await recovered.restart(f.id)).toBe(true);
    expect(f.launches).toHaveLength(2);
    expect(f.launches[1].resume).toBeUndefined();
    expect(await f.read()).toMatchObject({ conversationId: replacement, lifecycle: 'live' });
    await recovered.saved();
  } finally { log.mockRestore(); await f.writable(true); await f.cleanup(); }
});

// a published marker cannot disappear from memory merely because directory sync rejected
test.each(['after-rename', 'rollback'] as const)('stock OMX clear fences its source when %s persistence is ambiguous', async scenario => {
  const f = await fixture();
  faults.directory = f.root;
  faults.failSync = scenario === 'after-rename';
  faults.failRollback = scenario === 'rollback';
  // invalidate idle selection only after the clear marker has been renamed into place
  faults.onSync = scenario === 'rollback' ? () => f.emit({ type: 'turn', turn: { type: 'started' } }) : undefined;
  // suppress only the expected injected write failures
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.launches).toHaveLength(1);
    expect(await f.read()).toMatchObject({ conversationId: original, stockOmxClear: { conversationId: original } });
    expect((await f.agents.agent(f.id))?.structured).toMatchObject({ lifecycle: 'failed' });
    expect(await f.agents.resume(f.id)).toBe(false);
    expect(await f.agents.restart(f.id, { requireConversation: true })).toBe(false);
    expect(await f.agents.newConversation(f.id)).not.toBe('ok');
    expect(f.connection.deliver).not.toHaveBeenCalled();
    await f.agents.saved();
    faults.failRollback = false;
    const refused = f.recreate();
    faults.failSync = true;
    await refused.reattach();
    expect(f.stop).not.toHaveBeenCalled();
    expect((await refused.agent(f.id))?.structured?.lifecycle).toBe('failed');
    expect(await refused.restart(f.id, { requireConversation: true })).toBe(false);
    await refused.saved();
    const recovered = f.recreate();
    await recovered.reattach();
    expect(await f.read()).toMatchObject({ lifecycle: 'exited', stockOmxIntent: { operation: 'new' } });
    expect((await f.read()).conversationId).toBeUndefined();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.launches).toHaveLength(1);
    await recovered.saved();
  } finally {
    faults.directory = ''; faults.failSync = false; faults.failRollback = false; faults.onSync = undefined;
    log.mockRestore(); await f.cleanup();
  }
});

// queued whole-file publications must settle before failed clear readback decides its owner state
test.each(['initial', 'compensation'] as const)('serializes %s clear reconciliation with queued native event persistence', async scenario => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let failed = false;
  let held = false;
  let reads = 0;
  faults.directory = f.root;
  // compensating removal begins only after this idle-selection invalidation
  faults.onSync = scenario === 'compensation' ? () => f.emit({ type: 'model-pending', pending: { ...model, effort: 'medium' } }) : undefined;
  // fail one publication while queuing an event carrying the opposite eventual marker state
  faults.onRename = async marked => {
    // the first selected failure starts the competing event write
    if (!failed && (scenario === 'initial' ? marked : !marked)) {
      failed = true;
      f.emit({ type: 'turn', turn: { type: 'started' } });
      throw new Error('publication failed with a queued event write');
    }
    // hold the competing rename until the test inspects reconciliation ordering
    if (failed && !held) { held = true; await gate; }
  };
  // count only reconciliation reads after the injected publication failure
  faults.onRead = () => { if (failed) reads += 1; };
  // suppress the expected injected write error
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const pending = f.agents.newConversation(f.id);
  try {
    await vi.waitFor(() => expect(held).toBe(true));
    // no reconciliation may read an old file while an earlier rename is pending
    expect(reads).toBe(0);
    release();
    expect(await pending).toBe('refused');
    await f.agents.saved();
    faults.onRead = undefined;
    const stored = await f.read();
    const current = await f.agents.agent(f.id);
    expect(f.stop).not.toHaveBeenCalled();
    // the initial failure's queued marker requires a fenced exact clear recovery
    if (scenario === 'initial') {
      expect(stored.stockOmxClear).toMatchObject({ conversationId: original });
      expect(current?.structured?.lifecycle).toBe('failed');
      const recovered = f.recreate();
      await recovered.reattach();
      expect(f.stop).toHaveBeenCalledOnce();
      expect((await f.read()).stockOmxIntent?.operation).toBe('new');
      await recovered.saved();
    } else {
      expect(stored.stockOmxClear).toBeUndefined();
      expect(current?.structured?.lifecycle).toBe('live');
      // the marker-free source must not acquire retirement authority on a new controller
      const recovered = f.recreate();
      await recovered.reattach();
      expect(f.stop).not.toHaveBeenCalled();
      await recovered.saved();
    }
  } finally {
    release(); await pending; await f.agents.saved();
    faults.directory = ''; faults.onSync = undefined; faults.onRename = undefined; faults.onRead = undefined;
    log.mockRestore(); await f.cleanup();
  }
});

// retirement without proof must retain the original selection in a recoverable failed state
test('stock OMX clear fences a failed owner retirement', async () => {
  const f = await fixture();
  try {
    const before = await f.read();
    f.stop.mockRejectedValue(new Error('retirement unproved'));
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    expect(f.launches).toHaveLength(1);
    expect(await f.read()).toMatchObject({ conversationId: original, holder: before.holder, lifecycle: 'failed', turnUncertain: true });
    expect((await f.read()).stockOmxIntent).toBeUndefined();
    expect((await f.read()).stockOmxClear).toMatchObject({ conversationId: original });
    expect((await f.agents.agent(f.id))?.structured?.nativeHolderReconnect).toBeUndefined();
    const recovered = f.recreate();
    await recovered.reattach();
    expect(await recovered.restart(f.id)).toBe(false);
    expect(f.launches).toHaveLength(1);
    expect((await f.read()).stockOmxClear).toMatchObject({ conversationId: original });
    await recovered.saved();
  } finally { await f.cleanup(); }
});

// retain the public shutdown cause when clear loses its native connection
test('stock OMX clear reports damaged fresh shutdown evidence and retains its holder', async () => {
  const f = await fixture();
  const error = new StockOmxHolderRetirementError('lifecycle_log_corrupt');
  try {
    const before = await f.read();
    f.stop.mockRejectedValueOnce(error);
    await expect(f.agents.newConversation(f.id)).resolves.toBe('refused');
    expect(await f.read()).toMatchObject({
      holder: before.holder, lifecycle: 'failed', reason: error.message,
      stockOmxClear: { conversationId: original, processGeneration: before.processGeneration }
    });
    expect((await f.agents.agent(f.id))?.structured).toMatchObject({ pendingClearClose: true, reason: error.message });
    expect(f.launches).toHaveLength(1);
  } finally { await f.cleanup(); }
});

// a failure classified for the old holder cannot replace the new selection's reason
test('stock OMX clear leaves a displaced source reason intact after loss classification', async () => {
  const f = await fixture();
  const error = new StockOmxHolderRetirementError('lifecycle_log_corrupt');
  const replacementReason = 'The selected holder changed.';
  faults.directory = f.root;
  // displace the selector while the original loss classification is saving
  f.stop.mockImplementationOnce(async (_holder, selected) => {
    const record = selected as StructuredRecord;
    // switch the holder and its notice after the generic loss record has been written
    faults.onSync = () => {
      record.holder = { ...record.holder!, pane: '%other' };
      record.reason = replacementReason;
    };
    throw error;
  });
  try {
    await expect(f.agents.newConversation(f.id)).resolves.toBe('refused');
    expect((await f.agents.agent(f.id))?.structured?.reason).toBe(replacementReason);
    expect((await f.read()).reason).not.toBe(error.message);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.launches).toHaveLength(1);
  } finally { faults.directory = ''; faults.onSync = undefined; await f.cleanup(); }
});

// finish a pending clear without resuming the old thread or launching a fresh one
test('stock OMX closes an interrupted clear using only the current holder key', async () => {
  const f = await fixture();
  try {
    const priorKey = (await f.agents.agent(f.id))?.recoveryProcessKey;
    f.stop.mockRejectedValue(new Error('retirement unproved'));
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    const failed = await f.read();
    const agent = await f.agents.agent(f.id);
    const key = agent?.recoveryProcessKey;
    expect(key).toBeDefined();
    expect(key).not.toBe(priorKey);
    expect(agent?.structured).toMatchObject({ lifecycle: 'failed', pendingClearClose: true });
    expect(agent?.structured?.nativeHolderReconnect).toBeUndefined();
    await expect(f.agents.reconnectHolder(f.id, key!)).resolves.toBe(false);
    await expect(f.agents.turns.closeOperator?.(f.id)).resolves.toBe(false);
    await expect(f.agents.turns.closeOperator?.(f.id, priorKey)).rejects.toMatchObject({ reason: 'process_identity_changed' });
    expect(f.stop).toHaveBeenCalledTimes(1);

    await expect(f.agents.turns.closeOperator?.(f.id, key)).rejects.toThrow('retirement unproved');
    expect(await f.read()).toMatchObject({ holder: failed.holder, stockOmxClear: failed.stockOmxClear });
    expect((await f.agents.agent(f.id))?.recoveryProcessKey).toBe(key);

    f.stop.mockResolvedValue(undefined);
    await expect(f.agents.turns.closeOperator?.(f.id, key)).resolves.toBe(true);
    expect(f.stop).toHaveBeenCalledTimes(3);
    expect(f.stop).toHaveBeenLastCalledWith(failed.holder, expect.objectContaining({ id: f.id }));
    expect(f.launches).toHaveLength(1);
    expect(await f.read()).toBeUndefined();
  } finally { await f.cleanup(); }
});

// keep the original retirement selector if deletion fails after the process stops
test('stock OMX retries an interrupted clear close after record removal cannot be saved', async () => {
  const f = await fixture();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    f.stop.mockRejectedValueOnce(new Error('retirement unproved'));
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    const failed = await f.read();
    const key = (await f.agents.agent(f.id))?.recoveryProcessKey;
    expect(key).toBeDefined();
    // fail persistence only after successful provider retirement
    f.stop.mockImplementationOnce(async () => await f.writable(false));
    await expect(f.agents.turns.closeOperator?.(f.id, key)).rejects.toMatchObject({ reason: 'storage_failure' });
    expect(await f.read()).toMatchObject({ holder: failed.holder, stockOmxClear: failed.stockOmxClear });
    expect(await f.agents.agent(f.id)).toMatchObject({ recoveryProcessKey: key, structured: { pendingClearClose: true } });

    await f.writable(true);
    await expect(f.agents.turns.closeOperator?.(f.id, key)).resolves.toBe(true);
    expect(f.stop).toHaveBeenLastCalledWith(failed.holder, expect.objectContaining({ id: f.id }));
    expect(f.launches).toHaveLength(1);
    expect(await f.read()).toBeUndefined();
  } finally { log.mockRestore(); await f.writable(true); await f.cleanup(); }
});

// a retained clear and its queue survive an ambiguous removal and controller reload
test('stock OMX restores a clear record after deletion renames but directory sync fails', async () => {
  const f = await fixture();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const queueFile = join(f.root, 'queue.json');
  const scope = promptScope(f.id);
  const queued = new QueuedPromptService(queueFile);
  const drain = vi.fn(async () => true);
  const prompts = new PromptService({} as never, {} as never, undefined, queued, drain, undefined, undefined, undefined, undefined, undefined, f.agents.turns);
  try {
    f.stop.mockRejectedValueOnce(new Error('retirement unproved'));
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    const failed = await f.read();
    const key = (await f.agents.agent(f.id))?.recoveryProcessKey;
    const prompt = await queued.enqueue(scope, 'Keep this queued work');
    expect(prompt).toBeDefined();
    // fail after deletion reaches the directory entry and keep the provider result successful
    let visibleAfterRename: StructuredRecord | undefined = failed;
    f.stop.mockImplementationOnce(async () => {
      faults.directory = f.root;
      faults.failSync = true;
      // capture the state visible to a concurrent read before the failed directory sync
      faults.waitSync = async () => { visibleAfterRename = await f.read(); };
    });
    await expect(prompts.close(f.id, undefined, { recoveryProcessKey: key })).rejects.toMatchObject({ reason: 'storage_failure' });
    expect(visibleAfterRename).toBeUndefined();
    expect(await f.read()).toMatchObject({ holder: failed.holder, stockOmxClear: failed.stockOmxClear });
    expect(await queued.list(scope)).toEqual([prompt]);
    expect(drain).not.toHaveBeenCalled();

    const recovered = f.recreate();
    // hold boot retirement until an explicit close retry can observe the restored selector
    f.stop.mockRejectedValueOnce(new Error('retirement temporarily unavailable'));
    await recovered.reattach();
    const displayed = await recovered.agent(f.id);
    expect(displayed?.structured?.pendingClearClose).toBe(true);
    const reopenedQueue = new QueuedPromptService(queueFile);
    const retry = new PromptService({} as never, {} as never, undefined, reopenedQueue, drain, undefined, undefined, undefined, undefined, undefined, recovered.turns);
    await expect(retry.close(f.id, undefined, { recoveryProcessKey: displayed?.recoveryProcessKey })).resolves.toBe(true);
    expect(f.stop).toHaveBeenLastCalledWith(failed.holder, expect.objectContaining({ id: f.id }));
    expect(await f.read()).toBeUndefined();
    expect(await reopenedQueue.list(scope)).toEqual([]);
    expect(drain).toHaveBeenCalledExactlyOnceWith(scope, expect.objectContaining({ id: prompt!.id }));
    expect(f.launches).toHaveLength(1);
  } finally { faults.directory = ''; faults.failSync = false; faults.waitSync = undefined; log.mockRestore(); await f.cleanup(); }
});

// a restored pending clear cannot supply the source for a conversation switch
test('stock OMX requires exact operator close before replacing a restored pending clear', async () => {
  const f = await fixture();
  try {
    f.stop.mockRejectedValue(new Error('retirement unproved'));
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    const recovered = f.recreate();
    await recovered.reattach();
    const displayed = await recovered.agent(f.id);
    const key = displayed?.recoveryProcessKey;
    expect(key).toBeDefined();
    expect(displayed).toMatchObject({ attention: 'finished', structured: { lifecycle: 'failed', pendingClearClose: true } });
    expect(displayed?.structured?.nativeHolderReconnect).toBeUndefined();
    const failed = await f.read();
    // a valid current key still does not authorize an automatic replacement
    await expect(recovered.turns.closeReplacement?.(f.id, { lifecycle: 'failed', conversationId: original, recoveryProcessKey: key! })).resolves.toBe(false);
    expect(f.stop).toHaveBeenCalledTimes(2);
    expect(await f.read()).toEqual(failed);
    f.stop.mockResolvedValue(undefined);
    await expect(recovered.turns.closeOperator?.(f.id, key)).resolves.toBe(true);
    expect(f.stop).toHaveBeenLastCalledWith(failed.holder, expect.objectContaining({ id: f.id }));
    expect(f.launches).toHaveLength(1);
    expect(await f.read()).toBeUndefined();
  } finally { await f.cleanup(); }
});

// a displayed key cannot authorize a displaced holder before or across an await
test.each(['admission', 'before', 'after'] as const)('stock OMX preserves a clear whose holder changes at %s', async phase => {
  const f = await fixture();
  let record: StructuredRecord | undefined;
  // capture the live selector so a fixture callback can displace it at the async boundary
  f.stop.mockImplementationOnce(async (_holder, selected) => {
    record = selected as StructuredRecord;
    throw new Error('retirement unproved');
  });
  try {
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    const failed = await f.read();
    const key = (await f.agents.agent(f.id))?.recoveryProcessKey;
    expect(key).toBeDefined();
    // change the pane selector without changing the process birth
    const displace = () => { record!.holder = { ...record!.holder!, pane: '%other' }; };
    // inject the change before admission or at an async boundary
    if (phase === 'admission') {
      displace();
    } else if (phase === 'before') {
      faults.directory = f.root;
      faults.onSync = displace;
    } else {
      f.stop.mockImplementationOnce(async () => displace());
    }
    await expect(f.agents.turns.closeOperator?.(f.id, key)).rejects.toMatchObject({ reason: 'process_identity_changed' });
    expect(f.stop).toHaveBeenCalledTimes(phase === 'after' ? 2 : 1);
    expect(f.stop).toHaveBeenLastCalledWith(failed.holder, expect.objectContaining({ id: f.id }));
    expect(await f.read()).toMatchObject({ holder: failed.holder, stockOmxClear: failed.stockOmxClear });
    expect(record?.holder).toMatchObject({ pane: '%other' });
    expect((await f.agents.agent(f.id))?.recoveryProcessKey).not.toBe(key);
    expect(f.launches).toHaveLength(1);
  } finally { faults.directory = ''; faults.onSync = undefined; await f.cleanup(); }
});

// replay bookkeeping keeps the same displayed close authority
test('stock OMX can close a pending clear after its replay cursor advances', async () => {
  const f = await fixture();
  let record: StructuredRecord | undefined;
  // retain the live holder reference without changing its routing
  f.stop.mockImplementationOnce(async (_holder, selected) => {
    record = selected as StructuredRecord;
    throw new Error('retirement unproved');
  });
  try {
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    const key = (await f.agents.agent(f.id))?.recoveryProcessKey;
    record!.holder = { ...record!.holder!, read: 10 };
    expect((await f.agents.agent(f.id))?.recoveryProcessKey).toBe(key);
    await expect(f.agents.turns.closeOperator?.(f.id, key)).resolves.toBe(true);
    expect(f.stop).toHaveBeenLastCalledWith(record!.holder, expect.objectContaining({ id: f.id }));
    expect(await f.read()).toBeUndefined();
  } finally { await f.cleanup(); }
});

// a retained prompt receipt blocks shutdown even with the exact clear holder key
test('stock OMX preserves a guarded send that appears while saving a pending clear close', async () => {
  const f = await fixture();
  let record: StructuredRecord | undefined;
  // retain the exact record used by the original clear retirement
  f.stop.mockImplementationOnce(async (_holder, selected) => {
    record = selected as StructuredRecord;
    throw new Error('retirement unproved');
  });
  try {
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    const failed = await f.read();
    const key = (await f.agents.agent(f.id))?.recoveryProcessKey;
    expect(key).toBeDefined();
    faults.directory = f.root;
    // even an unreadable retained receipt stays fenced until reconciled
    faults.onSync = () => { record!.retainedIdleAttempt = {}; };
    await expect(f.agents.turns.closeOperator?.(f.id, key)).resolves.toBe(false);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(await f.read()).toMatchObject({ holder: failed.holder, stockOmxClear: failed.stockOmxClear });
    expect((await f.agents.agent(f.id))?.structured?.pendingClearClose).toBeUndefined();
  } finally { faults.directory = ''; faults.onSync = undefined; await f.cleanup(); }
});

// a new native turn during asynchronous preflight invalidates the original idle selection
test('stock OMX clear rechecks idle state after admission', async () => {
  const f = await fixture();
  try {
    // reproduce a turn notification arriving before the admission promise resolves
    f.admitNative.mockImplementation(async () => {
      f.emit({ type: 'turn', turn: { type: 'started' } });
      return proof;
    });
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.connection.close).not.toHaveBeenCalled();
    expect(f.launches).toHaveLength(1);
    expect(await f.read()).toMatchObject({ conversationId: original, lifecycle: 'live' });
    expect(f.releaseNative).toHaveBeenCalledWith(proof);
  } finally { await f.cleanup(); }
});

// unproved replacement admission must preserve the current owner and selected thread
test('stock OMX clear leaves the original owner untouched when admission fails', async () => {
  const f = await fixture();
  try {
    f.admitNative.mockResolvedValue(undefined);
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    expect(f.launches).toHaveLength(1);
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.connection.close).not.toHaveBeenCalled();
    expect(await f.read()).toMatchObject({ conversationId: original, lifecycle: 'live' });
  } finally { await f.cleanup(); }
});

// ordinary reset callers retain their refusal result and original owner for later reuse
test('ordinary stock OMX reset keeps its refusal contract on typed admission failure', async () => {
  const f = await fixture();
  try {
    f.admitNative.mockRejectedValueOnce(new NativeStructuredLaunchError('native_admission_probe_unavailable'));
    await expect(f.agents.newConversation(f.id)).resolves.toBe('refused');
    expect(f.stop).not.toHaveBeenCalled();
    expect(await f.read()).toMatchObject({ conversationId: original, lifecycle: 'live' });
  } finally { await f.cleanup(); }
});

// preserve safe launch diagnostics without exposing private discovery errors or retiring the owner
test.each([
  { error: new NativeStructuredLaunchError('native_admission_probe_unavailable'), detail: 'Native compatibility discovery is unavailable (native_admission_probe_unavailable).' },
  { error: new NativeQuestionAdmissionError('omx_hook_trust_required'), detail: 'Native hook trust review is required (omx_hook_trust_required).' },
  { error: new Error('private probe payload'), detail: 'The reset was refused.' }
])('queued stock OMX clear preserves its owner and reports $detail', async ({ error, detail }) => {
  const f = await fixture();
  try {
    f.admitNative.mockRejectedValueOnce(error);
    expect(await f.agents.turns.deliver(f.id, '/clear', [], { operatorAction: 'clear' }, () => {})).toEqual({ status: 'held' });
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.connection.close).not.toHaveBeenCalled();
    expect(f.launches).toHaveLength(1);
    expect(await f.read()).toMatchObject({ conversationId: original, lifecycle: 'live' });
    expect((await f.agents.transcript(f.id, 100))?.items).toContainEqual(expect.objectContaining({
      kind: 'notice', tone: 'warning', text: `Queued /clear could not start a fresh conversation. ${detail} Later queued work has not been sent.`
    }));
  } finally { await f.cleanup(); }
});

// only a refusal before retirement can transparently replay a Clear
test('stock OMX clear reports post-retirement hook drift without replaying the old clear', async () => {
  const f = await fixture();
  try {
    f.admitNative.mockRejectedValueOnce(new NativeQuestionAdmissionError('omx_hook_trust_required'));
    await expect(f.agents.newConversation(f.id)).rejects.toMatchObject({ reason: 'omx_hook_trust_required' });
    expect(f.stop).not.toHaveBeenCalled();
    expect(await f.read()).toMatchObject({ conversationId: original, lifecycle: 'live' });

    f.failHookTrust();
    await expect(f.agents.newConversation(f.id)).rejects.toMatchObject({ reason: 'native_admission_changed' });
    expect(f.stop).toHaveBeenCalledOnce();
    expect(await f.read()).toMatchObject({ lifecycle: 'exited', stockOmxIntent: { operation: 'new' } });
    expect((await f.read()).conversationId).toBeUndefined();
  } finally { await f.cleanup(); }
});

// a failed fresh launch must never silently resume the conversation the user cleared
test('stock OMX failed clear retains only a fresh startup intent', async () => {
  const f = await fixture();
  try {
    f.emit({ type: 'usage', usage: { cost: 1, contextTokens: 80_000, contextPercent: 80 } });
    f.failStart();
    expect(await f.agents.newConversation(f.id)).toBe('refused');
    expect(f.agents.contextTokens(f.id)).toBeUndefined();
    expect((await f.agents.transcript(f.id, 100))?.status).toEqual({ extension: [] });
    expect(f.launches).toHaveLength(2);
    expect(await f.read()).toMatchObject({ lifecycle: 'exited', stockOmxIntent: { operation: 'new' } });
    expect((await f.read()).conversationId).toBeUndefined();
    expect(await f.agents.restart(f.id)).toBe(false);
    expect(f.launches).toHaveLength(3);
    expect(f.launches[2].resume).toBeUndefined();
  } finally { await f.cleanup(); }
});

// ordinary restart still fails closed when its selected conversation cannot be located
test('stock OMX restart cannot become an accidental clear', async () => {
  const f = await fixture();
  try {
    expect(await f.agents.restart(f.id)).toBe(false);
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.launches).toHaveLength(1);
    expect(await f.read()).toMatchObject({ conversationId: original, lifecycle: 'live' });
  } finally { await f.cleanup(); }
});
