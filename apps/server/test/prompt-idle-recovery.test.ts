import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Dispatches } from '../src/conductor/dispatches.js';
import type { Agent } from '../src/domain/models.js';
import { GoogleCalendarLifecycle } from '../src/google-calendar/lifecycle.js';
import { recoverPendingAgentLifecycleCommands } from '../src/integrations/mcp/agent-operations.js';
import { IntegrationPolicyService } from '../src/integrations/policy/service.js';
import { restartTerminalAgentId } from '../src/launch/terminal-policy.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { PromptOperationLedger } from '../src/prompts/operations.js';
import { QueuedPromptService, promptScope } from '../src/prompts/queue.js';
import { PromptService, type RestartTmuxReceipt, type StructuredTurnTransport } from '../src/prompts/service.js';
import type { TmuxTransport } from '../src/transports/tmux.js';
import * as privateFiles from '../src/settings/files.js';
import { tempDir } from './helpers/codex-fixtures.js';

// exercise the prompt service against all durable owners and one retained transport
async function fixture(capture = false) {
  const directory = await tempDir('rac-idle-recovery-');
  const calendarFile = join(directory, 'calendar.json');
  const operations = new PromptOperationLedger(join(directory, 'operations.json'), { clock: () => new Date('2030-01-01T00:00:00Z') });
  const queued = new QueuedPromptService(join(directory, 'queue.json'));
  const history = new PromptHistoryService(join(directory, 'history.json'));
  const calendar = new GoogleCalendarLifecycle({ file: calendarFile,
    sink: { admit: async () => true, signal: async () => undefined }, labels: async () => ({ worktree: 'Worktree', agent: 'OMX' }) });
  const policy = new IntegrationPolicyService(join(directory, 'policy.json'));
  let dispatchTime = 1_000_000;
  const report = vi.fn(async () => 'report');
  const attempts = new Map<string, string>();
  const accepted = new Map<string, { promptId: string; text: string }>();
  // each exact accepted receipt belongs to one holder and its retained attempt
  const adopt = (id: string, promptId: string, text: string): void => {
    attempts.set(promptId, id);
    accepted.set(id, { promptId, text });
  };
  // an ambiguous attempt has no authority to consume queue storage
  const acceptedGuardedPrompt = vi.fn<NonNullable<StructuredTurnTransport['acceptedGuardedPrompt']>>(async id => {
    const proof = accepted.get(id);
    return proof !== undefined && attempts.get(proof.promptId) === id ? proof : undefined;
  });
  // emulate lookup of the native owner's durable guard after controller reload
  const guardedAttempt = vi.fn(async (id: string, promptId?: string) => promptId === undefined
    ? [...attempts.values()].includes(id) : attempts.get(promptId) === id);
  // retire only the exact attempt after the queue owner consumes it
  const acknowledgeConsumed = vi.fn(async (_id: string, promptId: string) => { attempts.delete(promptId); return true; });
  // reopen the dispatch owner over the same durable rows
  const dispatchStore = () => new Dispatches({ file: join(directory, 'dispatches.json'), submit: report,
    queued: id => queued.list(promptScope(id)), history: (id, entryId, promptId) => history.findDispatchEntry(promptScope(id), entryId, promptId), inFlight: () => undefined,
    hasQueuedPrompt: promptId => queued.hasQueuedPrompt(promptId),
    guardedAttempt, notify: () => undefined, now: () => dispatchTime });
  const dispatches = dispatchStore();
  const agent = { id: 'retained-agent', kind: 'omx', transport: 'structured', home: directory, attention: 'working', recoveryProcessKey: 'exact-holder' } as Agent;
  const agents = new Map([[agent.id, agent]]);
  const scope = promptScope(agent.id);
  let beforeCommit: (() => Promise<void>) | undefined;
  // recheck the prompt proof across the transport's asynchronous commit
  const reconcile = vi.fn<NonNullable<StructuredTurnTransport['reconcileUnownedIdle']>>(async (id, proveEmpty) => {
    const target = agents.get(id) ?? agent;
    // already reconciled holders do not reenter the recovery path
    if (target.attention === 'finished') return false;
    const current = await proveEmpty(7);
    await beforeCommit?.();
    // publish idle only for a still-current proof
    if (current?.() !== true) return false;
    target.attention = 'finished';
    return true;
  });
  // mark a prompt as rendered on this same transport
  const deliver = vi.fn<StructuredTurnTransport['deliver']>(async (_id, prompt, _attachments, _options, rendering) => {
    rendering(prompt);
    return { status: 'submitted', prompt };
  });
  const ownedTerminal = vi.fn<NonNullable<StructuredTurnTransport['ownedTerminal']>>(async () => undefined);
  const interrupt = vi.fn<StructuredTurnTransport['interrupt']>(async () => 'ok');
  const observeTurn = vi.fn<StructuredTurnTransport['observe']>(async () => undefined);
  const pendingOwnedTerminal = vi.fn<NonNullable<StructuredTurnTransport['pendingOwnedTerminal']>>(async () => undefined);
  const acknowledgeOwnedTerminal = vi.fn<NonNullable<StructuredTurnTransport['acknowledgeOwnedTerminal']>>(async () => true);
  const fuzzyRecovery = vi.fn<StructuredTurnTransport['recoverAnswer']>(async () => 'settled');
  const transport = {
    owns: async () => true,
    target: async (id: string) => ({ agent: agents.get(id)! }),
    gate: async () => 'none',
    held: () => false,
    mark: async () => ({}),
    observe: observeTurn,
    recoverAnswer: fuzzyRecovery,
    reconcileUnownedIdle: reconcile,
    guardedAttempt,
    acknowledgeConsumed,
    acceptedGuardedPrompt,
    ownedTerminal,
    pendingOwnedTerminal,
    acknowledgeOwnedTerminal,
    interrupt,
    deliver
  } as StructuredTurnTransport;
  // reopen the prompt observer without keeping any process-local phase
  const openPrompts = (owner = history, pane?: TmuxTransport, queue = queued, enabled = capture, verifyRestartDestination?: (receipt: RestartTmuxReceipt) => Promise<boolean>, drain?: ConstructorParameters<typeof PromptService>[4]) => {
    const service = new PromptService({} as never, {} as never, owner, queue, drain, undefined, undefined, undefined,
      enabled ? calendar : undefined, pane, transport, undefined, { operations, calendar, policy, verifyRestartDestination });
    service.useDispatches(dispatches);
    return service;
  };
  const prompts = openPrompts();
  return { directory, calendarFile, agent, scope, prompts, queued, history, calendar, operations, policy, dispatches, dispatchStore,
    agents, attempts, adopt, guardedAttempt, acknowledgeConsumed, acceptedGuardedPrompt, observeTurn, ownedTerminal, pendingOwnedTerminal, acknowledgeOwnedTerminal, fuzzyRecovery, reconcile, deliver, report, openPrompts, transport, interrupt,
    // advance only the dispatch sweep clock
    advance: (milliseconds: number) => { dispatchTime += milliseconds; },
    // pause the fake transport after it has collected its proof sources
    beforeCommit: (effect: () => Promise<void>) => { beforeCommit = effect; } };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

describe('retained idle prompt recovery', () => {
  // the working dashboard snapshot must reach recovery before the ordinary busy branch
  it('restores delivery on the retained transport without creating a prompt receipt', async () => {
    const { directory, agent, scope, prompts, queued, history, deliver, reconcile } = await fixture();
    await prompts.observe(agent);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(agent.attention).toBe('finished');
    expect(deliver).not.toHaveBeenCalled();
    await expect(readdir(directory)).resolves.toEqual([]);

    await expect(prompts.submit(agent.id, 'new work')).resolves.toBe(true);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(agent.id, 'new work', [], expect.any(Object), expect.any(Function));
    await expect(queued.list(scope)).resolves.toEqual([]);
    await expect(history.list(scope)).resolves.toMatchObject([{ text: 'new work' }]);
  });

  // completed history and actively queued work do not own the prior native turn
  it('reconnects with settled history and an exact never-attempted dispatch', async () => {
    const { agent, scope, prompts, queued, history, deliver, dispatches, openPrompts, directory } = await fixture(true);
    const saved = (await history.record(scope, 'First prompt'))!;
    await history.recordAnswer(scope, saved.id, 'Settled before reconnect.');
    const promptId = await prompts.submitFrom(agent.id, 'Work waiting during reconnect', { from: 'conductor' });
    expect(promptId).toBeDefined();
    expect(deliver).not.toHaveBeenCalled();
    const reopenedQueue = new QueuedPromptService(join(directory, 'queue.json'));
    const reopened = openPrompts(history, undefined, reopenedQueue);
    await reopened.observe(agent);
    expect(agent.attention).toBe('finished');
    await reopened.observe(agent);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(agent.id, 'Work waiting during reconnect', [], expect.any(Object), expect.any(Function));
    await expect(dispatches.open('conductor')).resolves.toEqual([{ promptId, to: agent.id, delivered: true }]);
    await expect(reopenedQueue.list(scope)).resolves.toEqual([]);
    await expect(history.list(scope)).resolves.toMatchObject([{ promptId, from: 'conductor' }, { id: saved.id, answer: 'Settled before reconnect.' }]);
  });

  // an exact moved receipt can prove a known-unsent destination row
  it('recovers retained destination idle and sends a moved queued dispatch once', async () => {
    const { agent, agents, prompts, queued, deliver, dispatches, reconcile, openPrompts } = await fixture(true);
    const destination: Agent = { ...agent, id: 'destination', recoveryProcessKey: 'destination-holder' };
    agents.set(destination.id, destination);
    const promptId = await prompts.submitFrom(agent.id, 'Moved work', { from: 'conductor' });
    await expect(prompts.handOver(agent.id, destination.id)).resolves.toBe(true);
    await expect(dispatches.open('conductor')).resolves.toEqual([{ promptId, to: destination.id, delivered: false }]);
    // evaluate the queue proof against the retained destination
    reconcile.mockImplementationOnce(async (_id, proveEmpty) => {
      expect((await proveEmpty(7))?.()).toBe(true);
      destination.attention = 'finished';
      return true;
    });

    const reopened = openPrompts();
    await reopened.observe(destination);
    await reopened.observe(destination);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(destination.id, 'Moved work', [], expect.any(Object), expect.any(Function));
    await expect(queued.list(promptScope(destination.id))).resolves.toEqual([]);
    await expect(dispatches.open('conductor')).resolves.toEqual([{ promptId, to: destination.id, delivered: true }]);
  });

  // recover idle while a sibling checks its last published operation
  it('keeps retained idle recovery current during a sibling observation', async () => {
    const { agent, agents, prompts, operations, reconcile, beforeCommit, deliver } = await fixture(true);
    const sibling = { ...agent, id: 'idle-sibling', attention: 'finished' } as Agent;
    agents.set(sibling.id, sibling);
    prompts.useOperations(operations);
    const latestPublished = vi.spyOn(operations, 'latestPublished');
    const proofCollected = Promise.withResolvers<void>();
    const siblingObserved = Promise.withResolvers<void>();
    const reconcileRetained = reconcile.getMockImplementation()!;
    // give the ordinary sibling no retained holder to recover
    reconcile.mockImplementation(async (id, proveEmpty) => id === agent.id && await reconcileRetained(id, proveEmpty));
    // keep the retained proof open throughout the sibling observation
    beforeCommit(async () => {
      proofCollected.resolve();
      await siblingObserved.promise;
    });
    // run the ordinary observer while recovery awaits its native check
    const observeSibling = async () => {
      await proofCollected.promise;
      try { await prompts.observe(sibling); }
      finally { siblingObserved.resolve(); }
    };

    await Promise.all([prompts.observe(agent), observeSibling()]);
    expect(latestPublished).toHaveBeenCalledExactlyOnceWith(sibling.id);
    expect(agent.attention).toBe('finished');
    expect(deliver).not.toHaveBeenCalled();
  });

  // a queue-only working projection cannot survive a successful empty-scope proof
  it.each([false, true])('checks every owner again after the final ordinary queue row is explicitly removed (history %s)', async retainedHistory => {
    const { agent, scope, prompts, queued, history, deliver } = await fixture();
    const row = (await queued.enqueue(scope, 'pending legacy work'))!;
    await prompts.observe(agent);
    expect(agent.attention).toBe('working');
    expect(deliver).not.toHaveBeenCalled();
    await expect(prompts.removeQueued(agent.id, row.id)).resolves.toBe(true);
    await expect(queued.list(scope)).resolves.toEqual([]);
    await expect(history.list(scope)).resolves.toEqual([]);
    // the previous phase cannot mask newly recorded durable ownership
    if (retainedHistory) await history.record(scope, 'previous owner');
    await prompts.observe(agent);
    expect(deliver).not.toHaveBeenCalled();
    // owned history still blocks a readiness publication
    if (retainedHistory) {
      expect(agent.attention).toBe('working');
      return;
    }
    expect(agent.attention).toBe('finished');
    await expect(prompts.submit(agent.id, 'next authorized work')).resolves.toBe(true);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(agent.id, 'next authorized work', [], expect.any(Object), expect.any(Function));
  });

  // unresolved durable work stays out of the empty-scope recovery path
  it.each<[string, (context: Fixture) => Promise<unknown>]>([
    ['queued prompt', async ({ queued, scope }) => await queued.enqueue(scope, 'waiting')],
    ['history receipt', async ({ history, scope }) => await history.record(scope, 'delivered')],
    ['unreadable calendar', async ({ calendarFile }) => await writeFile(calendarFile, 'malformed', { mode: 0o600 })],
    ['undispatched calendar admission', async ({ calendar, agent }) => await calendar.admit({
      id: 'calendar-owner', agentId: agent.id, kind: 'omx', submittedAt: '2030-01-01T00:00:00Z', transport: 'structured'
    })],
    ['pending publication', async ({ operations, agent }) => {
      await operations.watchActivity(agent.id, '2031-01-01T00:00:00Z');
      await expect(operations.beginPublicationActivity(agent.id, 'publication', 0)).resolves.toMatchObject({ pending: true });
    }],
    ['prepared operation', async ({ operations, agent }) => await expect(operations.prepare({
      operationKey: 'operation', promptId: 'exact-prompt-id', agentId: agent.id, canonicalDestination: 'destination', payloadDigest: 'payload',
      targetDigest: 'target', generation: 1, davoRequestId: 'request', expiresAt: '2031-01-01T00:00:00Z', expectedActivityEpoch: 0
    })).resolves.toMatchObject({ kind: 'prepared' })]
  ])('keeps the delivery fence for a %s', async (_owner, setUp) => {
    const context = await fixture();
    await setUp(context);
    await context.prompts.observe(context.agent);
    expect(context.agent.attention).toBe('working');
    expect(context.deliver).not.toHaveBeenCalled();
  });

  // the delivered dispatch may be the only surviving receipt when history could not be written
  it('preserves an unanswered incoming dispatch through the idle sweep', async () => {
    const { agent, scope, prompts, queued, history, dispatches, report, advance } = await fixture();
    const sender = { ...agent, id: 'conductor', attention: 'finished' } as Agent;
    await dispatches.queued(agent.id, 'dispatch', { from: sender.id });
    await dispatches.delivered(agent.id, 'dispatch', { from: sender.id }, undefined);
    await expect(queued.list(scope)).resolves.toEqual([]);
    await expect(history.list(scope)).resolves.toEqual([]);

    await prompts.observe(agent);
    await dispatches.sweep([sender, agent]);
    advance(61_000);
    await prompts.observe(agent);
    await dispatches.sweep([sender, agent]);
    expect(agent.attention).toBe('working');
    expect(report).not.toHaveBeenCalled();
    await expect(dispatches.open(sender.id)).resolves.toEqual([{ promptId: 'dispatch', to: agent.id, delivered: true }]);
  });

  // removing a possibly sent row must not manufacture an undelivered outcome for any owner
  it('defers editing, removal, note export, handover, and sweep for an ambiguous send', async () => {
    const { agent, scope, prompts, queued, calendar, operations, dispatchStore, attempts, deliver, report } = await fixture(true);
    const sender = { ...agent, id: 'conductor', attention: 'finished' } as Agent;
    prompts.useOperations(operations);
    await prompts.observe(agent);
    // preserve a guarded attempt even though the provider could not acknowledge delivery
    deliver.mockImplementationOnce(async (_id, _text, _attachments, options) => {
      attempts.set(options.queuedPromptId!, agent.id);
      return { status: 'busy' };
    });
    const promptId = (await prompts.submitFrom(agent.id, 'maybe sent', { from: sender.id }))!;
    expect(promptId).toBeDefined();
    await expect(calendar.proveNoPendingWork(agent.id)).resolves.toBeUndefined();
    const ended = vi.fn();
    prompts.observePromptLifecycle({ ended });
    const calendarInvalid = vi.spyOn(calendar, 'invalid');
    const operationWrite = vi.spyOn(operations, 'recordLifecycle');
    const save = vi.fn(async () => true);
    await expect(prompts.updateQueued(agent.id, promptId, 'replacement')).resolves.toBeUndefined();
    await expect(prompts.removeQueued(agent.id, promptId)).resolves.toBe(false);
    await expect(prompts.removeQueued(agent.id, promptId, true)).resolves.toBe(false);
    await expect(prompts.consumeQueuedOnSuccess(agent.id, promptId, save)).resolves.toBe('failed');
    await prompts.handOver(agent.id, 'replacement');
    expect(save).not.toHaveBeenCalled();
    await expect(queued.list(scope)).resolves.toMatchObject([{ id: promptId, text: 'maybe sent' }]);
    await expect(queued.list(promptScope('replacement'))).resolves.toEqual([]);

    // simulate a row already absent when the controller reopens the stores
    await queued.remove(scope, promptId);
    const reopened = dispatchStore();
    await reopened.sweep([sender, agent]);
    await expect(reopened.open(sender.id)).resolves.toEqual([{ promptId, to: agent.id, delivered: false }]);
    expect(report).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
    expect(calendarInvalid).not.toHaveBeenCalled();
    expect(operationWrite).not.toHaveBeenCalled();
  });

  // losing an owner receipt or the queue write cannot acknowledge native consumption
  it.each(['history receipt', 'dispatch receipt', 'queue removal'] as const)('retains the native guard when %s persistence fails', async failure => {
    const { agent, scope, prompts, queued, history, dispatches, attempts, adopt, acknowledgeConsumed, deliver, openPrompts, directory } = await fixture();
    await prompts.observe(agent);
    // acknowledge the send on the wire while retaining its native ownership
    deliver.mockImplementationOnce(async (_id, prompt, _attachments, options) => {
      adopt(agent.id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    // fail only the selected proof publication
    if (failure === 'history receipt') vi.spyOn(history, 'record').mockRejectedValueOnce(new Error('history write failed'));
    else if (failure === 'dispatch receipt') vi.spyOn(dispatches, 'delivered').mockRejectedValueOnce(new Error('receipt write failed'));
    else vi.spyOn(queued, 'remove').mockRejectedValueOnce(new Error('queue write failed'));
    const submitted = prompts.submitFrom(agent.id, 'confirmed send', { from: 'conductor' });
    // confirmed admission remains observable while delivery bookkeeping is pending
    await expect(submitted).resolves.toEqual(expect.any(String));
    const [row] = (await queued.list(scope))!;
    expect(row).toMatchObject({ text: 'confirmed send' });
    expect(attempts.has(row!.id)).toBe(true);
    expect(acknowledgeConsumed).not.toHaveBeenCalled();
    const reopenedQueue = new QueuedPromptService(join(directory, 'queue.json'));
    const observer = openPrompts(history, undefined, reopenedQueue);
    await observer.observe(agent);
    await expect(reopenedQueue.list(scope)).resolves.toEqual([]);
    await expect(history.list(scope)).resolves.toMatchObject([{ promptId: row!.id, text: 'confirmed send' }]);
    expect(acknowledgeConsumed).toHaveBeenCalledExactlyOnceWith(agent.id, row!.id);
    expect(deliver).toHaveBeenCalledOnce();
  });

  // stable operation confirmation and a post-rename dequeue failure are independently replayable
  it.each(['operation receipt', 'expired operation', 'replacement operation', 'queue sync'] as const)('reconciles an accepted stable prompt after %s', async failure => {
    const { agent, scope, prompts, queued, history, operations, adopt, deliver, openPrompts, directory, acknowledgeConsumed } = await fixture();
    const queueFile = join(directory, 'queue.json');
    const input = { operationKey: 'recovery-operation', promptId: 'recovery-prompt-id', agentId: agent.id, canonicalDestination: 'destination',
      payloadDigest: 'payload', targetDigest: 'target', generation: 1, expectedActivityEpoch: 0, davoRequestId: 'recovery-request',
      expiresAt: '2031-01-01T00:00:00Z', text: 'Guarded operation' };
    await prompts.observe(agent);
    prompts.useOperations(operations);
    await prompts.watchActivity(agent.id, input.expiresAt);
    deliver.mockImplementationOnce(async (id, prompt, _attachments, options) => {
      // protect the original operation deadline before the fake native write
      await expect(options.reserveGuardedHistory?.(prompt)).resolves.toBe(true);
      adopt(id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    const confirm = operations.confirmGuardedDelivery.bind(operations);
    const persist = privateFiles.writePrivate;
    const operationWrite = vi.spyOn(operations, 'confirmGuardedDelivery').mockImplementation(async (expected, entryId) => {
      // deny only the selected delivered receipt before its publication
      if (failure !== 'queue sync') throw new Error('operation write failed');
      return await confirm(expected, entryId);
    });
    const queueWrite = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      // expose the row-free rename without confirming the durable queue publication
      if (failure === 'queue sync' && path === queueFile && JSON.parse(value)[scope] === undefined) {
        const temporary = `${queueFile}.test-next`;
        await writeFile(temporary, value, { mode: 0o600 });
        await rename(temporary, queueFile);
        throw new Error('queue sync failed');
      }
      return await persist(path, value);
    });
    try { await expect(prompts.publishOperation(input, async () => true)).resolves.toMatchObject({ kind: 'published' }); }
    finally { operationWrite.mockRestore(); queueWrite.mockRestore(); }
    await expect(queued.list(scope)).resolves.toMatchObject([{ id: input.promptId }]);

    const reopened = openPrompts(history, undefined, new QueuedPromptService(queueFile));
    const reopenedOperations = new PromptOperationLedger(join(directory, 'operations.json'), {
      clock: () => new Date(failure === 'expired operation' || failure === 'replacement operation' ? '2032-01-01T00:00:00Z' : '2030-01-01T00:00:00Z')
    });
    reopened.useOperations(reopenedOperations);
    const reported = vi.fn();
    reopened.observePromptLifecycle({ delivered: reported });
    // first discard expired operation authorization as a controller may have already done
    if (failure === 'expired operation' || failure === 'replacement operation') await reopenedOperations.pruneExpired();
    // reuse the same public tuple with a new operation deadline
    if (failure === 'replacement operation') {
      const { text: _text, ...identity } = input;
      await expect(reopenedOperations.prepare({ ...identity, expiresAt: '2033-01-01T00:00:00Z' })).resolves.toMatchObject({ kind: 'prepared' });
    }
    await reopened.observe(agent);
    // an old receipt cannot grant lifecycle authority to the replacement epoch
    if (failure === 'replacement operation') {
      const replacement = await reopened.lookupOperation(input.operationKey);
      expect(replacement).toMatchObject({ state: 'prepared', expiresAt: '2033-01-01T00:00:00Z' });
      expect(replacement).not.toHaveProperty('lifecycle');
      await expect(new QueuedPromptService(queueFile).list(scope)).resolves.toMatchObject([{ id: input.promptId }]);
      expect(reported).not.toHaveBeenCalled();
      expect(acknowledgeConsumed).not.toHaveBeenCalled();
      expect(deliver).toHaveBeenCalledOnce();
      return;
    }
    // cleanup does not renew stale automation authority or emit a delivery notification
    if (failure === 'expired operation') {
      await expect(reopened.lookupOperation(input.operationKey)).resolves.toBeUndefined();
      expect(reported).not.toHaveBeenCalled();
    } else await expect(reopened.lookupOperation(input.operationKey)).resolves.toMatchObject({ promptId: input.promptId, lifecycle: { state: 'delivered', exactTerminal: true } });
    await expect(new QueuedPromptService(queueFile).list(scope)).resolves.toEqual([]);
    expect(deliver).toHaveBeenCalledOnce();
  });

  // an original native outcome survives expiry without settling a replacement epoch
  it.each(['late terminal', 'pending terminal'] as const)('keeps an original guarded %s out of a replacement operation', async mode => {
    const { agent, scope, prompts, queued, history, operations, adopt, deliver, ownedTerminal, directory } = await fixture();
    const identity = { operationKey: 'reused-terminal-operation', promptId: 'original-terminal-id', agentId: agent.id, canonicalDestination: 'destination',
      payloadDigest: 'payload', targetDigest: 'target', generation: 1, expectedActivityEpoch: 0, davoRequestId: 'original-request', expiresAt: '2031-01-01T00:00:00Z' };
    const ended = vi.fn();
    prompts.observePromptLifecycle({ ended });
    await prompts.observe(agent);
    prompts.useOperations(operations);
    await prompts.watchActivity(agent.id, identity.expiresAt);
    // retain the original pre-wire deadline and adopt the exact native input
    deliver.mockImplementationOnce(async (id, prompt, _attachments, options) => {
      await expect(options.reserveGuardedHistory?.(prompt)).resolves.toBe(true);
      adopt(id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    await expect(prompts.publishOperation({ ...identity, text: 'Original operation' }, async () => true)).resolves.toMatchObject({ kind: 'published' });
    await expect(queued.list(scope)).resolves.toEqual([]);
    await expect(operations.lookup(identity.operationKey)).resolves.toMatchObject({ lifecycle: { state: 'delivered', exactTerminal: true } });
    ownedTerminal.mockResolvedValue({ type: 'settled', message: 'Only the original result' });
    // leave a detached retry from before expiry, or delay the original turn itself
    if (mode === 'pending terminal') {
      const write = vi.spyOn(operations, 'recordLifecycle').mockRejectedValueOnce(new Error('terminal write unavailable'));
      await prompts.observe(agent);
      await vi.waitFor(() => expect(write).toHaveBeenCalledWith(identity.promptId, { state: 'ended', outcome: 'completed' }, expect.objectContaining({ expiresAt: identity.expiresAt })));
      write.mockRestore();
    }

    const replacement = new PromptOperationLedger(join(directory, 'operations.json'), { clock: () => new Date('2032-01-01T00:00:00Z') });
    await replacement.pruneExpired();
    await expect(replacement.prepare({ ...identity, expiresAt: '2033-01-01T00:00:00Z' })).resolves.toMatchObject({ kind: 'prepared' });
    await replacement.transition(identity.operationKey, ['prepared'], 'published');
    await replacement.recordLifecycle(identity.promptId, { state: 'queued' });
    const successor = await replacement.lookup(identity.operationKey);
    prompts.useOperations(replacement);
    // let the old native result retire independently of its expired automation grant
    if (mode === 'late terminal') await prompts.observe(agent);
    await expect(prompts.lookupOperation(identity.operationKey)).resolves.toEqual(successor);
    await expect(replacement.lookup(identity.operationKey)).resolves.toEqual(successor);
    await expect(history.findExact(scope, identity.operationKey, identity.promptId)).resolves.toMatchObject({ operationExpiresAt: identity.expiresAt, nativeOutcome: 'completed', answer: 'Only the original result' });
    expect(ended).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledOnce();
  });

  // a successor can enqueue either side of the original terminal queue check
  it.each([
    ['before', 'settled'], ['before', 'failed'], ['after', 'settled'], ['after', 'failed']
  ] as const)('keeps a normally enqueued replacement unchanged %s the old %s queue check', async (ordering, outcome) => {
    const { agent, scope, prompts, queued, history, operations, adopt, deliver, dispatches, directory, ownedTerminal, acknowledgeOwnedTerminal } = await fixture();
    const identity = { operationKey: 'overlapping-operations', promptId: 'overlapping-prompt', agentId: agent.id, canonicalDestination: 'destination',
      payloadDigest: 'payload', targetDigest: 'target', generation: 1, expectedActivityEpoch: 0, davoRequestId: 'overlapping-request', expiresAt: '2031-01-01T00:00:00Z' };
    const ended = vi.fn();
    const dispatchedEnd = vi.spyOn(dispatches, 'ended');
    prompts.observePromptLifecycle({ ended });
    await prompts.observe(agent);
    prompts.useOperations(operations);
    await prompts.watchActivity(agent.id, identity.expiresAt);
    // commit the original exact send and retire its queue row
    deliver.mockImplementationOnce(async (id, prompt, _attachments, options) => {
      await expect(options.reserveGuardedHistory?.(prompt)).resolves.toBe(true);
      adopt(id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    await expect(prompts.publishOperation({ ...identity, text: 'Original work' }, async () => true)).resolves.toMatchObject({ kind: 'published' });
    await expect(queued.list(scope)).resolves.toEqual([]);

    let resume: (() => void) | undefined;
    let observation: Promise<void> | undefined;
    ownedTerminal.mockResolvedValueOnce(outcome === 'settled' ? { type: 'settled', message: 'Original result' } : { type: 'failed' });
    // the after-check case pauses the old observation before its history write
    if (ordering === 'after') {
      let publishing!: () => void;
      const entered = new Promise<void>(resolve => { publishing = resolve; });
      const blocked = new Promise<void>(resolve => { resume = resolve; });
      const persist = history.recordOwnedTerminal.bind(history);
      vi.spyOn(history, 'recordOwnedTerminal').mockImplementationOnce(async (...args) => {
        publishing();
        await blocked;
        return await persist(...args);
      });
      observation = prompts.observe(agent);
      await entered;
    }
    const replacementLedger = new PromptOperationLedger(join(directory, 'operations.json'), { clock: () => new Date('2032-01-01T00:00:00Z') });
    const replacement = { ...identity, expiresAt: '2033-01-01T00:00:00Z', text: 'Replacement work' };
    try {
      await replacementLedger.pruneExpired();
      prompts.useOperations(replacementLedger);
      await prompts.watchActivity(agent.id, replacement.expiresAt);
      await expect(prompts.publishOperation(replacement, async () => true)).resolves.toMatchObject({ kind: 'published' });
      expect(prompts.requestStatus(identity.promptId)).toMatchObject({ state: 'queued', submitted: false });
      await expect(queued.findQueued(scope, identity.promptId)).resolves.toMatchObject({ operationExpiresAt: replacement.expiresAt });
    } finally {
      resume?.();
      await (observation ?? prompts.observe(agent));
    }
    await expect(prompts.lookupOperation(identity.operationKey)).resolves.toMatchObject({ expiresAt: replacement.expiresAt, lifecycle: { state: 'queued' } });
    expect(prompts.requestStatus(identity.promptId)).toMatchObject({ state: 'queued', submitted: false });
    await expect(queued.list(scope)).resolves.toMatchObject([{ id: identity.promptId, text: 'Replacement work' }]);
    await expect(history.findExact(scope, identity.operationKey, identity.promptId)).resolves.toMatchObject({ operationExpiresAt: identity.expiresAt,
      nativeOutcome: outcome === 'settled' ? 'completed' : 'failed' });
    expect(acknowledgeOwnedTerminal).toHaveBeenCalledExactlyOnceWith(agent.id, identity.promptId);
    expect(dispatchedEnd).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledOnce();
  });

  // a terminal arriving after a failed dequeue cannot consume the send's acceptance proof
  it('keeps exact terminal ownership until the original queue row is durably removed', async () => {
    const { agent, scope, prompts, queued, history, adopt, deliver, pendingOwnedTerminal, ownedTerminal,
      acknowledgeOwnedTerminal, acceptedGuardedPrompt, openPrompts } = await fixture();
    await prompts.observe(agent);
    deliver.mockImplementationOnce(async (id, prompt, _attachments, options) => {
      adopt(id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    vi.spyOn(queued, 'remove').mockRejectedValueOnce(new Error('dequeue failed'));
    const promptId = (await prompts.submitFrom(agent.id, 'Exact send', { from: 'conductor' }))!;
    pendingOwnedTerminal.mockResolvedValue(promptId);
    ownedTerminal.mockResolvedValue({ type: 'settled', message: 'Exact answer' });
    // the first reopened observation cannot yet confirm the accepted receipt write
    acceptedGuardedPrompt.mockResolvedValueOnce(undefined);
    const reopened = openPrompts();
    await reopened.observe(agent);
    expect(acknowledgeOwnedTerminal).not.toHaveBeenCalled();
    await expect(history.findOwnedEntry(scope, promptId)).resolves.not.toHaveProperty('nativeOutcome');
    await expect(queued.list(scope)).resolves.toMatchObject([{ id: promptId }]);

    await reopened.observe(agent);
    await expect(queued.list(scope)).resolves.toEqual([]);
    await expect(history.findOwnedEntry(scope, promptId)).resolves.toMatchObject({ nativeOutcome: 'completed', answer: 'Exact answer' });
    expect(acknowledgeOwnedTerminal).toHaveBeenCalledExactlyOnceWith(agent.id, promptId);
    expect(deliver).toHaveBeenCalledOnce();
  });

  // one native start can wait for adoption while an independent holder commits its own dequeue
  it('preserves independent consumption receipts while the first native adoption is delayed', async () => {
    const { agent, agents, scope, prompts, queued, attempts, adopt, acknowledgeConsumed, deliver, openPrompts } = await fixture();
    const second: Agent = { ...agent, id: 'second-holder', attention: 'finished' };
    agents.set(second.id, second);
    await prompts.observe(agent);
    // the second adopts its wire acknowledgment while the first still lacks an echo
    deliver.mockImplementation(async (id, prompt, _attachments, options) => {
      if (id === second.id) adopt(id, options.queuedPromptId!, prompt);
      else attempts.set(options.queuedPromptId!, id);
      return { status: 'submitted', prompt };
    });
    const firstId = await prompts.submitFrom(agent.id, 'first native send', { from: 'conductor' });
    await expect(queued.committedConsumption(scope)).resolves.toBeUndefined();
    await expect(queued.list(scope)).resolves.toMatchObject([{ id: firstId }]);
    const secondId = await prompts.submitFrom(second.id, 'second native send', { from: 'conductor' });
    expect(secondId).toBeDefined();
    await expect(queued.list(promptScope(second.id))).resolves.toEqual([]);
    await expect(queued.committedConsumption(promptScope(second.id))).resolves.toBeUndefined();
    await expect(queued.committedConsumption(scope)).resolves.toBeUndefined();
    await expect(queued.list(scope)).resolves.toMatchObject([{ id: firstId }]);
    expect(attempts.get(firstId!)).toBe(agent.id);

    const reopened = openPrompts();
    await reopened.observe(agent);
    await expect(queued.list(scope)).resolves.toMatchObject([{ id: firstId }]);
    adopt(agent.id, firstId!, 'first native send');
    await reopened.observe(agent);
    await expect(queued.list(scope)).resolves.toEqual([]);
    await expect(queued.committedConsumption(scope)).resolves.toBeUndefined();
    expect(acknowledgeConsumed).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls.map(([id]) => id)).toEqual([agent.id, second.id]);
  });

  // a restart after native acknowledgment can finish history retention cleanup
  it('releases an already recorded terminal pin before the next queued delivery', async () => {
    const { agent, scope, directory, history, queued, openPrompts, deliver, acknowledgeOwnedTerminal } = await fixture();
    agent.attention = 'finished';
    const promptId = 'guarded-terminal-pin';
    const saved = (await history.record(scope, 'First prompt', {}, undefined, promptId, true))!;
    await history.recordOwnedTerminal(scope, saved.id, promptId, 'completed', 'Settled.');
    await queued.enqueue(scope, 'Next prompt');
    const reopenedHistory = new PromptHistoryService(join(directory, 'history.json'));
    await openPrompts(reopenedHistory).observe(agent);
    expect(acknowledgeOwnedTerminal).toHaveBeenCalledExactlyOnceWith(agent.id, promptId);
    await expect(reopenedHistory.unreleasedTerminal(scope)).resolves.toBeUndefined();
    expect(deliver).toHaveBeenCalledExactlyOnceWith(agent.id, 'Next prompt', [], expect.any(Object), expect.any(Function));
  });

  // a same-controller history fault must not require reconnect to clear its pin
  it('retries history release after the previously reconciled holder acknowledges terminal', async () => {
    const { agent, scope, prompts, history, queued, adopt, deliver, ownedTerminal, acknowledgeOwnedTerminal } = await fixture();
    await prompts.observe(agent);
    await prompts.observe(agent);
    // acknowledge the native send before admitting its exact terminal
    deliver.mockImplementationOnce(async (id, prompt, _attachments, options) => {
      adopt(id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    const id = await prompts.submitFrom(agent.id, 'First prompt', { from: 'conductor' });
    ownedTerminal.mockResolvedValueOnce({ type: 'settled', message: 'Settled.' });
    const release = vi.spyOn(history, 'releaseOwned').mockRejectedValue(new Error('history sync unavailable'));
    try {
      await queued.enqueue(scope, 'Next prompt');
      await prompts.observe(agent);
      await expect(history.unreleasedTerminal(scope)).resolves.toMatchObject({ promptId: id });
      expect(acknowledgeOwnedTerminal).toHaveBeenCalledExactlyOnceWith(agent.id, id);
      expect(deliver).toHaveBeenCalledOnce();
    } finally { release.mockRestore(); }

    await prompts.observe(agent);
    await expect(history.unreleasedTerminal(scope)).resolves.toBeUndefined();
    expect(acknowledgeOwnedTerminal).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenLastCalledWith(agent.id, 'Next prompt', [], expect.any(Object), expect.any(Function));
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  // an unavailable owner lookup after acknowledgment cannot authorize journal cleanup
  it('retains committed recovery bytes until the native guard is observed gone', async () => {
    const { agent, scope, prompts, queued, adopt, guardedAttempt, acknowledgeConsumed, deliver } = await fixture();
    await prompts.observe(agent);
    // simulate a durable accepted native attempt followed by an unavailable retirement read
    deliver.mockImplementationOnce(async (id, prompt, _attachments, options) => {
      adopt(id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    acknowledgeConsumed.mockImplementationOnce(async (_id, promptId) => {
      attempts.delete(promptId);
      guardedAttempt.mockRejectedValueOnce(new Error('owner lookup unavailable'));
      return true;
    });
    const promptId = await prompts.submitFrom(agent.id, 'keep my recovery bytes', { from: 'conductor' });
    expect(promptId).toBeDefined();
    await expect(queued.list(scope)).resolves.toEqual([]);
    await expect(queued.committedConsumption(scope)).resolves.toBe(promptId);

    await prompts.observe(agent);
    await expect(queued.committedConsumption(scope)).resolves.toBeUndefined();
    expect(deliver).toHaveBeenCalledOnce();
  });

  // an idle dashboard projection cannot complete or fail the guarded dispatch
  it('waits past answer grace and reports one exact late terminal', async () => {
    const { agent, scope, prompts, queued, adopt, deliver, ownedTerminal, dispatches, report } = await fixture();
    await prompts.observe(agent);
    // submit through the real prompt queue and arm its exact native guard
    deliver.mockImplementationOnce(async (id, prompt, _attachments, options) => {
      adopt(id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    const promptId = (await prompts.submitFrom(agent.id, 'long native terminal', { from: 'conductor' }))!;
    await expect(queued.list(scope)).resolves.toEqual([]);
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      await prompts.observe(agent);
      expect(prompts.inFlight(agent.id)?.promptId).toBe(promptId);
      expect(report).not.toHaveBeenCalled();
      // return an exact result only for the original delivered prompt
      ownedTerminal.mockImplementation(async (id, actual) => id === agent.id && actual === promptId ? { type: 'settled', message: 'Late answer.' } : undefined);
      await prompts.observe(agent);
      await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith('conductor', expect.stringContaining('Late answer.'), { label: 'report' }));
      await dispatches.sweep([agent, { ...agent, id: 'conductor' }]);
      expect(report).toHaveBeenCalledOnce();
      await expect(dispatches.open('conductor')).resolves.toEqual([]);
    } finally { time.mockRestore(); }
  });

  // forgetting the departing phase must not report the adopted prompt as interrupted
  it('preserves a guarded dispatch whose unresolved phase is handed over', async () => {
    const { agent, prompts, adopt, deliver, dispatches, report } = await fixture();
    await prompts.observe(agent);
    // acknowledge only the write and its consumption
    deliver.mockImplementationOnce(async (id, prompt, _attachments, options) => {
      adopt(id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    const promptId = await prompts.submitFrom(agent.id, 'unresolved terminal', { from: 'conductor' });
    await prompts.handOver(agent.id, 'replacement');
    expect(prompts.inFlight(agent.id)).toBeUndefined();
    await expect(dispatches.open('conductor')).resolves.toEqual([{ promptId, to: 'replacement', delivered: true }]);
    expect(report).not.toHaveBeenCalled();
  });

  // the ordinary structured path can report a real terminal from its original selected holder
  it.each([['failed', 'failed.'], ['aborted', 'was interrupted.']] as const)('reports an observed ordinary structured %s once', async (type, wording) => {
    const { agent, prompts, observeTurn, dispatches, report } = await fixture();
    await prompts.observe(agent);
    const promptId = await prompts.submitFrom(agent.id, 'ordinary structured prompt', { from: 'conductor' });
    observeTurn.mockResolvedValueOnce({ type });
    await prompts.observe(agent);
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith('conductor', expect.stringContaining(`${promptId} you queued to Agent ${agent.id} ${wording}`), { label: 'report' }));
    const sender: Agent = { ...agent, id: 'conductor' };
    await dispatches.sweep([sender, agent]);
    await expect(dispatches.open(sender.id)).resolves.toEqual([]);
    expect(report).toHaveBeenCalledOnce();
  });

  // ordinary dispatch history remains recoverable after a normal deploy
  it('recovers an unmoved Pi dispatch as an ordinary history answer', async () => {
    const { agent, scope, directory, prompts, history, transport, fuzzyRecovery, dispatchStore, openPrompts, report } = await fixture();
    agent.kind = 'pi';
    agent.transport = 'structured';
    await prompts.observe(agent);
    const promptId = (await prompts.submitFrom(agent.id, 'delegated work', { from: 'conductor' }))!;
    const entry = (await history.list(scope, true))![0]!;
    transport.originalDeliveryOwner = vi.fn(async () => undefined);
    const reopenedHistory = new PromptHistoryService(join(directory, 'history.json'));
    const reopenedDispatches = dispatchStore();
    const reopened = openPrompts(reopenedHistory);
    reopened.useDispatches(reopenedDispatches);
    await expect(reopenedDispatches.historyRecovery(agent.id, entry)).resolves.toBe('ordinary');
    fuzzyRecovery.mockImplementation(async (_id, entries) => entries.some(candidate => candidate.id === entry.id)
      ? { entryId: entry.id, text: 'Recovered answer', correlation: 'exact' } : 'settled');
    await reopened.observe(agent);
    const receipt = await reopenedHistory.findDispatchEntry(scope, entry.id, promptId);
    expect(receipt?.answer).toBe('Recovered answer');
    expect(receipt?.nativeOutcome).toBeUndefined();
    expect(receipt?.exactTerminal).toBeUndefined();
    await reopenedDispatches.sweep([{ ...agent, id: 'conductor' }, agent]);
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith('conductor', expect.stringContaining('Recovered answer'), { label: 'report' }));
  });

  // a durable selection stamp crosses a controller restart without becoming native outcome evidence
  it.each(['same', 'different', 'missing', 'malformed'] as const)('checks the saved ordinary selection when current evidence is %s', async selection => {
    const { agent, scope, directory, prompts, history, deliver, transport, fuzzyRecovery, dispatchStore, openPrompts, report } = await fixture();
    await prompts.observe(agent);
    const selectionStamp = 'A'.repeat(43);
    deliver.mockImplementationOnce(async (_id, prompt, _attachments, _options, rendering) => {
      rendering(prompt);
      return { status: 'submitted', instant: false, prompt, selectionStamp };
    });
    const promptId = (await prompts.submitFrom(agent.id, 'same delegated text', { from: 'conductor' }))!;
    const entry = (await history.list(scope, true))![0]!;
    expect(entry.selectionStamp).toBe(selectionStamp);
    await expect(history.list(scope)).resolves.toEqual([expect.not.objectContaining({ selectionStamp: expect.any(String) })]);
    const historyFile = join(directory, 'history.json');
    // an unreadable receipt remains explicitly protected after reopen
    if (selection === 'malformed') await writeFile(historyFile, JSON.stringify({ [scope]: [{ ...entry, selectionStamp: 4 }] }), { mode: 0o600 });
    transport.deliverySelectionStamp = async () => selection === 'missing' ? undefined : selection === 'different' ? 'B'.repeat(43) : selectionStamp;
    const reopenedHistory = new PromptHistoryService(historyFile);
    const reopenedDispatches = dispatchStore();
    const reopened = openPrompts(reopenedHistory);
    reopened.useDispatches(reopenedDispatches);
    fuzzyRecovery.mockImplementation(async (_id, entries) => entries.some(candidate => candidate.id === entry.id)
      ? { entryId: entry.id, text: 'Recovered text answer', correlation: 'heuristic', quietCurrent: () => true } : 'settled');
    await reopened.observe(agent);
    const found = await reopenedHistory.findDispatchEntry(scope, entry.id, promptId);
    expect(found?.selectionStamp).toBe(selection === 'malformed' ? null : selectionStamp);
    expect(found?.answer).toBe(selection === 'same' ? 'Recovered text answer' : undefined);
    expect(found?.nativeOutcome).toBeUndefined();
    expect(reopened.quiet({ id: agent.id, spawnedBy: 'conductor' })).toBe(selection === 'same');
    expect(reopened.inFlight(agent.id)).toBeUndefined();
    expect(reopened.davoOwned(agent.id)).toBe(false);
    await reopenedDispatches.sweep([{ ...agent, id: 'conductor' }, agent]);
    // only a matching stamp allows the preexisting heuristic history contract
    if (selection === 'same') await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith('conductor', expect.stringContaining('Recovered text answer'), { label: 'report' }));
    else expect(report).not.toHaveBeenCalled();
  });

  // interrupt admission does not attest the eventual native outcome
  it('keeps an interrupted dispatch open until the delayed native abort', async () => {
    const { agent, prompts, interrupt, observeTurn, dispatches, report, advance } = await fixture();
    await prompts.observe(agent);
    const promptId = (await prompts.submitFrom(agent.id, 'interrupt this turn', { from: 'conductor' }))!;
    await expect(prompts.cancel(agent.id, undefined, { promptId, from: 'conductor' })).resolves.toBe('ok');
    expect(interrupt).toHaveBeenCalledOnce();
    await prompts.observe(agent);
    const agents = [{ ...agent, id: 'conductor' }, agent];
    await dispatches.sweep(agents);
    advance(61_000);
    await dispatches.sweep(agents);
    expect(report).not.toHaveBeenCalled();
    await expect(dispatches.open('conductor')).resolves.toEqual([{ promptId, to: agent.id, delivered: true }]);
    expect(prompts.inFlight(agent.id)?.promptId).toBe(promptId);

    observeTurn.mockResolvedValueOnce({ type: 'aborted' });
    await prompts.observe(agent);
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith('conductor', expect.stringContaining('was interrupted.'), { label: 'report' }));
    await dispatches.sweep(agents);
    expect(report).toHaveBeenCalledOnce();
  });

  // unbound legacy history cannot be assigned a replacement answer after moving
  it.each([false, true])('recovers only a saved preexisting legacy answer after handover (%s)', async answered => {
    const { agent, scope, directory, agents, prompts, openPrompts, history, dispatches, dispatchStore, fuzzyRecovery, report } = await fixture();
    const promptId = 'legacy-dispatch';
    const sender = { from: 'conductor' };
    const entry = (await history.record(scope, 'same prompt', sender, undefined, promptId))!;
    await dispatches.queued(agent.id, promptId, sender);
    await dispatches.delivered(agent.id, promptId, sender, entry.id);
    // a previously confirmed answer remains valid after formatting and process changes
    if (answered) await history.recordAnswer(scope, entry.id, 'Original answer');
    const replacement: Agent = { ...agent, id: 'replacement', recoveryProcessKey: 'replacement-owner', attention: 'finished' };
    agents.set(replacement.id, replacement);
    await prompts.handOver(agent.id, replacement.id);
    const reopenedHistory = new PromptHistoryService(join(directory, 'history.json'));
    const reopenedDispatches = dispatchStore();
    const reopened = openPrompts(reopenedHistory);
    reopened.useDispatches(reopenedDispatches);
    // the replacement settled a fresh turn containing the same text
    fuzzyRecovery.mockImplementation(async (_agentId, entries) => entries.some(candidate => candidate.text === entry.text)
      ? { entryId: entry.id, text: 'Replacement answer', correlation: 'exact' } : 'settled');
    await reopened.observe(replacement);
    await reopenedDispatches.sweep([{ ...agent, id: sender.from }, replacement]);
    const found = await reopenedHistory.findDispatchEntry(promptScope(replacement.id), entry.id, promptId);
    expect(found?.answer).toBe(answered ? 'Original answer' : undefined);
    // the recovered history can report only its already saved result
    if (answered) await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(sender.from, expect.stringContaining('Original answer'), { label: 'report' }));
    else {
      expect(report).not.toHaveBeenCalled();
      await expect(reopenedDispatches.open(sender.from)).resolves.toEqual([{ promptId, to: replacement.id, delivered: true }]);
    }
  });

  // a terminal from a new process behind the same agent id cannot finish the original dispatch
  it.each([{ type: 'exited' }, { type: 'failed' }, { type: 'settled', message: 'Unrelated replacement answer' }] as const)('does not attribute an ordinary $type to a replaced structured owner', async terminal => {
    const { agent, scope, history, prompts, observeTurn, dispatches, dispatchStore, report } = await fixture();
    await prompts.observe(agent);
    const promptId = await prompts.submitFrom(agent.id, 'ordinary structured prompt', { from: 'conductor' });
    agent.recoveryProcessKey = 'replacement-holder';
    observeTurn.mockResolvedValueOnce(terminal);
    await prompts.observe(agent);
    await dispatches.sweep([{ ...agent, id: 'conductor' }, agent]);
    await expect(dispatches.open('conductor')).resolves.toEqual([{ promptId, to: agent.id, delivered: true }]);
    expect(report).not.toHaveBeenCalled();
    await expect(history.list(scope)).resolves.toEqual([expect.not.objectContaining({ answer: expect.any(String) })]);
    await dispatchStore().sweep([{ ...agent, id: 'conductor' }, agent]);
    expect(report).not.toHaveBeenCalled();
  });

  // a pane's rollout baseline cannot adopt history owned by the previous agent
  it.each(['moved', 'saved original', 'changed during observation', 'ordinary pane'] as const)('checks dispatch ownership around tmux adoption (%s)', async scenario => {
    const { agent, directory, scope, prompts, openPrompts, history, dispatches, dispatchStore, report, transport } = await fixture();
    const sender = { from: 'conductor' };
    const replacement: Agent = { ...agent, id: 'pane-agent', kind: 'codex', transport: 'tmux' };
    const to = promptScope(replacement.id);
    const moved = scenario === 'moved' || scenario === 'saved original';
    const promptId = 'legacy-tmux-dispatch';
    const entry = (await history.record(moved ? scope : to, 'identical prompt', sender, undefined, promptId))!;
    const initialAgent = moved ? agent.id : replacement.id;
    await dispatches.queued(initialAgent, promptId, sender);
    await dispatches.delivered(initialAgent, promptId, sender, entry.id);
    // an original saved answer can report even after transfer
    if (scenario === 'saved original') await history.recordAnswer(scope, entry.id, 'Original saved answer');
    // hand over legacy receipts using the real queue and history owners
    if (moved) await prompts.handOver(agent.id, replacement.id);
    transport.owns = async id => id !== replacement.id;
    const pane = {
      gate: async () => 'none', held: () => false, mark: async () => ({ rolloutBaseline: { rollout: '/fixture/replacement.jsonl', ordinal: 2 } }),
      observe: vi.fn(async () => ({ type: 'settled', message: 'Pane answer' })), recoverAnswer: vi.fn(async (_id: string, entries: Array<{ id: string }>) => entries.some(candidate => candidate.id === entry.id)
        ? { entryId: entry.id, text: 'Pane answer', correlation: 'exact' } : 'settled')
    } as unknown as TmuxTransport;
    const reopenedHistory = new PromptHistoryService(join(directory, 'history.json'));
    const reopenedDispatches = dispatchStore();
    const reopened = openPrompts(reopenedHistory, pane);
    reopened.useDispatches(reopenedDispatches);
    await reopened.observe(replacement);
    // apply new exact ownership requirements while a pane observation is in flight
    if (scenario === 'changed during observation') await reopenedDispatches.delivered(replacement.id, promptId, sender, entry.id, true);
    replacement.attention = 'finished';
    await reopened.observe(replacement);
    await reopenedDispatches.sweep([{ ...replacement, id: sender.from }, replacement]);
    const found = await reopenedHistory.findDispatchEntry(to, entry.id, promptId);
    const answer = scenario === 'saved original' ? 'Original saved answer' : scenario === 'ordinary pane' ? 'Pane answer' : undefined;
    expect(found?.answer).toBe(answer);
    // ordinary pane output and previously saved original evidence remain reportable
    if (answer !== undefined) await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(sender.from, expect.stringContaining(answer), { label: 'report' }));
    else {
      expect(report).not.toHaveBeenCalled();
      await expect(reopenedDispatches.open(sender.from)).resolves.toEqual([{ promptId, to: replacement.id, delivered: true }]);
    }
  });

  // a dispatch move must be durable before exposing an answer capture scope
  it.each([
    ['before rename', 'tmux'], ['before rename', 'structured'],
    ['after rename', 'tmux'], ['after rename', 'structured'],
    ['legacy split', 'tmux'], ['legacy split', 'structured']
  ] as const)('holds replacement history after a %s dispatch write on %s', async (failure, replacementTransport) => {
    const { agent, directory, scope, prompts, openPrompts, history, dispatches, dispatchStore, report, transport, fuzzyRecovery } = await fixture();
    const file = join(directory, 'dispatches.json');
    const sender = { from: 'conductor' };
    const replacement: Agent = { ...agent, id: 'destination', recoveryProcessKey: 'destination-owner', kind: replacementTransport === 'tmux' ? 'codex' : 'pi',
      transport: replacementTransport, attention: replacementTransport === 'tmux' ? 'working' : 'finished' };
    const to = promptScope(replacement.id);
    const promptId = 'dispatch-transfer';
    const entry = (await history.record(scope, 'same text', failure === 'legacy split' ? {} : sender, undefined, failure === 'legacy split' ? undefined : promptId))!;
    await dispatches.queued(agent.id, promptId, sender);
    await dispatches.delivered(agent.id, promptId, sender, entry.id);
    // exercise already split history written by older controllers too
    if (failure === 'legacy split') await history.moveScope(scope, to);
    else {
      const persist = privateFiles.writePrivate;
      const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
        // leave all other stores real during the attempted transfer
        if (path !== file) return await persist(path, value);
        // simulate an actual renamed snapshot whose directory sync failed
        if (failure === 'after rename') {
          const temporary = `${file}.test-next`;
          await writeFile(temporary, value, { mode: 0o600 });
          await rename(temporary, file);
        }
        throw new Error('fixture dispatch publication failed');
      });
      try { await expect(prompts.handOver(agent.id, replacement.id)).rejects.toThrow('fixture dispatch publication failed'); }
      finally { write.mockRestore(); }
    }
    const reopenedHistory = new PromptHistoryService(join(directory, 'history.json'));
    const reopenedDispatches = dispatchStore();
    const pane = { gate: async () => 'none', held: () => false, forget: async () => undefined, mark: async () => ({ rolloutBaseline: { rollout: '/fixture/other.jsonl', ordinal: 2 } }),
      observe: async () => ({ type: 'settled', message: 'Replacement output' }), recoverAnswer: fuzzyRecovery } as unknown as TmuxTransport;
    transport.owns = async id => id !== replacement.id || replacementTransport === 'structured';
    const reopened = openPrompts(reopenedHistory, pane);
    reopened.useDispatches(reopenedDispatches);
    fuzzyRecovery.mockImplementation(async (_id, entries) => entries.some(candidate => candidate.id === entry.id)
      ? { entryId: entry.id, text: 'Replacement output', correlation: 'heuristic' } : 'settled');
    const originalWrite = privateFiles.writePrivate;
    const held = failure === 'legacy split' ? undefined : vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      // keep the destination fenced until the dispatch publication can succeed
      if (path === file) throw new Error('fixture dispatch publication still unavailable');
      await originalWrite(path, value);
    });
    try {
      await reopened.observe(replacement);
      replacement.attention = 'finished';
      await reopened.observe(replacement);
    } finally { held?.mockRestore(); }
    const originalScope = failure === 'legacy split' ? to : scope;
    await expect(reopenedHistory.findDispatchEntry(originalScope, entry.id, promptId)).resolves.toEqual(entry);
    // a fresh controller still cannot see moved history after a failed dispatch write
    if (failure !== 'legacy split') await expect(reopenedHistory.list(to)).resolves.toEqual([]);
    const conductor: Agent = { ...agent, id: sender.from };
    await reopenedDispatches.sweep([conductor, replacement]);
    expect(report).not.toHaveBeenCalled();

    await reopenedHistory.recordAnswer(originalScope, entry.id, 'Saved original answer');
    const recommit = vi.spyOn(privateFiles, 'writePrivate');
    try {
      // legacy split files have no journal to identify the original transfer
      if (failure === 'legacy split') await reopened.handOver(agent.id, replacement.id);
      else await reopened.observe(replacement);
      // destination visibility after rename does not skip durable confirmation
      expect(recommit).toHaveBeenCalledWith(file, expect.stringContaining(`"to":"${replacement.id}"`));
    } finally { recommit.mockRestore(); }
    await reopenedDispatches.sweep([conductor, replacement]);
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(sender.from, expect.stringContaining('Saved original answer'), { label: 'report' }));
    await reopenedDispatches.sweep([conductor, replacement]);
    expect(report).toHaveBeenCalledOnce();
  });

  // a restart must publish its unchanged source before invoking the native close
  it('keeps source work open when the first restart intent write fails', async () => {
    const { agent, scope, prompts, directory, history, queued, transport } = await fixture();
    const close = vi.fn(async () => true);
    transport.close = close;
    const saved = await history.record(scope, 'Saved history');
    const row = await queued.enqueue(scope, 'Unsent prompt');
    const release = (await prompts.acquireRestartLock(agent.id))!;
    const file = `${join(directory, 'queue.json')}.handover.json`;
    const persist = privateFiles.writePrivate;
    const fail = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, contents) => {
      // reject the first intent without changing any other owner
      if (path === file) throw new Error('restart intent write failed');
      return await persist(path, contents);
    });
    try { await expect(prompts.prepareRestartHandover(agent.id)).resolves.toBeUndefined(); }
    finally { fail.mockRestore(); release(); }
    expect(close).not.toHaveBeenCalled();
    await expect(prompts.pendingRestartHandovers()).resolves.toEqual([]);
    await expect(history.list(scope)).resolves.toEqual([saved]);
    await expect(queued.list(scope)).resolves.toEqual([row]);
  });

  // an unbound intent fences the source until the actual replacement publishes its identity
  it('recovers a durable restart only onto its bound replacement', async () => {
    const { agent, scope, prompts, directory, history, queued, transport, openPrompts } = await fixture();
    const close = vi.fn(async () => true);
    transport.close = close;
    const row = await queued.enqueue(scope, 'Unsent prompt');
    const saved = await history.record(scope, 'Saved history');
    const release = (await prompts.acquireRestartLock(agent.id))!;
    try {
      const intent = (await prompts.prepareRestartHandover(agent.id))!;
      await expect(prompts.pendingRestartHandovers()).resolves.toEqual([agent.id]);
      await expect(prompts.handOver(agent.id, 'sibling')).resolves.toBe(false);
      await expect(prompts.close(agent.id)).resolves.toBe(false);
      expect(close).not.toHaveBeenCalled();
      await expect(prompts.close(agent.id, undefined, { restartHandover: intent })).resolves.toBe(true);
      expect(close).toHaveBeenCalledExactlyOnceWith(agent.id);
      await expect(queued.list(scope)).resolves.toEqual([row]);
      await expect(prompts.bindRestartHandover(intent, 'replacement')).resolves.toBe(true);
      await expect(prompts.bindRestartHandover(intent, 'sibling')).resolves.toBe(false);
      await prompts.observe({ ...agent, id: 'replacement', structured: { lifecycle: 'live', revision: 0, switchable: false } });
      await expect(prompts.pendingRestartHandovers()).resolves.toEqual([agent.id, 'replacement']);
    } finally { release(); }

    const reopenedQueue = new QueuedPromptService(join(directory, 'queue.json'));
    const reopened = openPrompts(history, undefined, reopenedQueue);
    await expect(reopened.pendingRestartHandovers()).resolves.toEqual([agent.id, 'replacement']);
    const replacement: Agent = { ...agent, id: 'replacement', structured: { lifecycle: 'starting', revision: 0, switchable: false } };
    await reopened.observe(replacement);
    await expect(reopened.pendingRestartHandovers()).resolves.toEqual([agent.id, 'replacement']);
    await expect(reopenedQueue.list(promptScope('replacement'))).resolves.toEqual([]);
    replacement.structured!.lifecycle = 'live';
    await reopened.observe(replacement);
    await expect(reopened.pendingRestartHandovers()).resolves.toEqual([]);
    await expect(reopenedQueue.list(promptScope('replacement'))).resolves.toEqual([row]);
    await expect(reopenedQueue.list(promptScope('sibling'))).resolves.toEqual([]);
    await expect(history.list(promptScope('replacement'))).resolves.toEqual([saved]);
  });

  // a visible final rename cannot release either endpoint before sync and source cleanup
  it.each(['same controller', 'reopened'] as const)('reconfirms final restart publication on the %s', async mode => {
    const { agent, scope, history, queued, directory, openPrompts, transport, deliver } = await fixture();
    const forget = vi.fn(async () => undefined);
    const tmux = { socket: 'socket-id', paneId: '%22', generation: 'gate-generation', server: { pid: 10, startTime: '100' }, pane: { pid: 22, startTime: '200' } };
    const verify = vi.fn<(receipt: RestartTmuxReceipt) => Promise<boolean>>(async () => true);
    const pane = { forget } as unknown as TmuxTransport;
    const prompts = openPrompts(history, pane, queued, false, verify);
    const destination: Agent = { ...agent, transport: 'tmux', id: restartTerminalAgentId(tmux.socket, tmux.paneId, tmux.generation, tmux.pane), attention: 'finished' };
    const queueFile = join(directory, 'queue.json');
    const observed = vi.fn();
    prompts.observePromptLifecycle({ handedOver: observed });
    transport.close = vi.fn(async () => true);
    const release = (await prompts.acquireRestartLock(agent.id))!;
    const tracked = (await prompts.submitTracked(agent.id, 'Waiting at restart'))!;
    const original = (await history.record(scope, 'Original history'))!;
    const intent = (await prompts.prepareRestartHandover(agent.id))!;
    await expect(prompts.close(agent.id, undefined, { restartHandover: intent })).resolves.toBe(true);
    await expect(prompts.bindRestartHandover(intent, destination.id, tmux)).resolves.toBe(true);
    await expect(prompts.bindRestartHandover(intent, destination.id, { ...tmux, pane: { ...tmux.pane, startTime: '201' } })).resolves.toBe(false);
    verify.mockResolvedValueOnce(false);
    await expect(prompts.handOver(agent.id, destination.id)).resolves.toBe(false);
    await expect(queued.list(scope)).resolves.toMatchObject([{ id: tracked.requestId }]);
    const persist = privateFiles.writePrivate;
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, contents) => {
      // expose the final-phase bytes but reject their directory publication
      if (path === `${queueFile}.handover.json` && JSON.parse(contents).some((row: { finishing?: true }) => row.finishing === true)) {
        await writeFile(`${path}.test-next`, contents, { mode: 0o600 });
        await rename(`${path}.test-next`, path);
        throw new Error('handover final sync failed');
      }
      await persist(path, contents);
    });
    const recoveredQueue = mode === 'reopened' ? new QueuedPromptService(queueFile) : queued;
    const recovered = mode === 'reopened' ? openPrompts(history, pane, recoveredQueue, false, verify) : prompts;
    try {
      await expect(prompts.handOver(agent.id, destination.id)).rejects.toThrow('handover final sync failed');
      release();
      await expect(recovered.pendingRestartHandovers()).resolves.toEqual([agent.id, destination.id]);
      await recovered.observe(destination);
      await expect(recovered.pendingRestartHandovers()).resolves.toEqual([agent.id, destination.id]);
      expect(prompts.requestStatus(tracked.requestId)).toMatchObject({ agentId: agent.id, state: 'queued' });
      expect(forget).not.toHaveBeenCalled();
      expect(observed).not.toHaveBeenCalled();
    } finally { write.mockRestore(); release(); }

    await recovered.observe(destination);
    await expect(recovered.pendingRestartHandovers()).resolves.toEqual([]);
    if (mode === 'same controller') expect(prompts.requestStatus(tracked.requestId)).toMatchObject({ agentId: destination.id, state: 'queued' });
    expect(forget).toHaveBeenCalledExactlyOnceWith(scope);
    expect(verify).toHaveBeenLastCalledWith(tmux);
    await expect(recoveredQueue.list(promptScope(destination.id))).resolves.toMatchObject([{ id: tracked.requestId }]);
    await expect(history.list(promptScope(destination.id))).resolves.toEqual([original]);
    expect(deliver).not.toHaveBeenCalled();
  });

  // departed destination work drains after either completed proof or safe cleanup replay
  it.each(['completed', 'before rename', 'after rename'] as const)('reopens a %s restart without a live replacement', async mode => {
    const { agent, scope, prompts, directory, queued, history, openPrompts } = await fixture();
    const queueFile = join(directory, 'queue.json');
    const destination = 'exited-destination';
    const row = await queued.enqueue(scope, 'Preserve in Notes');
    const persist = privateFiles.writePrivate;
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, contents) => {
      // isolate the final completion boundary after owner moves and source cleanup
      if (mode !== 'completed' && path === `${queueFile}.handover.json` && JSON.parse(contents).some((item: { completed?: true }) => item.completed === true)) {
        // expose a completion record whose directory sync was never confirmed
        if (mode === 'after rename') {
          await writeFile(`${path}.test-next`, contents, { mode: 0o600 });
          await rename(`${path}.test-next`, path);
        }
        throw new Error('completion publication failed');
      }
      await persist(path, contents);
    });
    const reopenedQueue = new QueuedPromptService(queueFile);
    const drain = vi.fn(async () => true);
    const reopened = openPrompts(history, undefined, reopenedQueue, false, undefined, drain);
    try {
      // show both a full commit and either uncertain state to the new controller
      if (mode === 'completed') {
        await expect(prompts.handOver(agent.id, destination)).resolves.toBe(true);
        await expect(reopened.pendingRestartHandovers()).resolves.toEqual([]);
      } else {
        await expect(prompts.handOver(agent.id, destination)).rejects.toThrow('completion publication failed');
        await expect(reopened.pendingRestartHandovers()).resolves.toEqual([agent.id, destination]);
      }
    } finally { write.mockRestore(); }

    const now = Date.now();
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await reopened.retireDeparted([]);
      await expect(reopened.pendingRestartHandovers()).resolves.toEqual([]);
      time.mockReturnValue(now + 31_000);
      await reopened.retireDeparted([]);
      expect(drain).toHaveBeenCalledExactlyOnceWith(promptScope(destination), expect.objectContaining({ id: row!.id, text: row!.text }));
      await expect(reopenedQueue.list(promptScope(destination))).resolves.toEqual([]);
    } finally { time.mockRestore(); }
  });

  // disabling capture leaves the exact local Calendar owner available to transfer its admissions
  it('completes a pending Calendar handover with capture disabled', async () => {
    const { agent, scope, prompts, directory, calendarFile, calendar, history, openPrompts, deliver } = await fixture(true);
    const destination: Agent = { ...agent, id: 'destination' };
    await expect(prompts.submit(agent.id, 'Awaiting Calendar admission')).resolves.toBe(true);
    const before = JSON.parse(await readFile(calendarFile, 'utf8')).records;
    expect(before).toEqual([expect.objectContaining({ agentId: agent.id, admitted: true })]);
    const handOver = vi.spyOn(calendar, 'handOver').mockRejectedValueOnce(new Error('Calendar write failed'));
    try {
      await expect(prompts.handOver(agent.id, destination.id)).rejects.toThrow('Calendar write failed');
      const reopened = openPrompts(history, undefined, new QueuedPromptService(join(directory, 'queue.json')), false);
      await reopened.observe(destination);
      await expect(reopened.pendingRestartHandovers()).resolves.toEqual([]);
      expect(handOver).toHaveBeenLastCalledWith(agent.id, destination.id, [before[0].id]);
      expect(JSON.parse(await readFile(calendarFile, 'utf8')).records).toEqual([{ ...before[0], agentId: destination.id }]);
      expect(deliver).not.toHaveBeenCalled();
      await expect(history.list(scope)).resolves.toEqual([]);
    } finally { handOver.mockRestore(); }
  });

  // a dispatch publication failure can leave a delegated row waiting in the destination queue
  it.each(['before rename', 'after rename'] as const)('blocks the destination send when queue handover fails %s', async failure => {
    const { agent, scope, directory, agents, prompts, openPrompts, history, dispatchStore, queued, deliver, report, advance } = await fixture();
    const file = join(directory, 'dispatches.json');
    const sender: Agent = { ...agent, id: 'conductor' };
    const destination: Agent = { ...agent, id: 'destination', attention: 'finished' };
    agents.set(destination.id, destination);
    const to = promptScope(destination.id);
    const promptId = (await prompts.submitFrom(agent.id, 'transfer queued work', { from: sender.id }))!;
    const row = (await queued.list(scope))![0]!;
    expect(row.id).toBe(promptId);
    const persist = privateFiles.writePrivate;
    let attemptedWrites = 0;
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, contents) => {
      // queue storage still completes its actual transfer
      if (path !== file) return await persist(path, contents);
      attemptedWrites += 1;
      // expose the exact new dispatch bytes after rename without confirming their sync
      if (failure === 'after rename') {
        const temporary = `${file}.test-next`;
        await writeFile(temporary, contents, { mode: 0o600 });
        await rename(temporary, file);
      }
      throw new Error('fixture dispatch transfer failed');
    });
    const reopenedDispatches = dispatchStore();
    const reopened = openPrompts();
    reopened.useDispatches(reopenedDispatches);
    try {
      await expect(prompts.handOver(agent.id, destination.id)).rejects.toThrow('fixture dispatch transfer failed');
      await expect(queued.list(scope)).resolves.toEqual([]);
      await expect(queued.list(to)).resolves.toEqual([row]);
      await reopenedDispatches.sweep([sender, agent, destination]);
      await reopenedDispatches.sweep([sender, destination]);
      advance(61_000);
      await reopenedDispatches.sweep([sender, destination]);
      expect(report).not.toHaveBeenCalled();
      await reopened.observe(destination);
      expect(deliver).not.toHaveBeenCalled();
      await expect(history.list(to)).resolves.toEqual([]);
      // observation retries publication before allowing a native send
      expect(attemptedWrites).toBe(2);
    } finally { write.mockRestore(); }
    await reopened.observe(destination);
    expect(deliver).not.toHaveBeenCalled();
    await reopened.observe(destination);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(destination.id, row.text, [], expect.any(Object), expect.any(Function));
    await expect(queued.list(to)).resolves.toEqual([]);
    await expect(reopenedDispatches.open(sender.id)).resolves.toEqual([{ promptId, to: destination.id, delivered: true }]);
    expect(report).not.toHaveBeenCalled();
  });

  // a known dispatch id cannot become a human prompt when its stored sender changes
  it.each([undefined, 'another-sender'])('holds a carried delegated row with queue sender %s', async changedSender => {
    const { agent, scope, directory, agents, prompts, openPrompts, dispatchStore, queued, deliver, report, advance } = await fixture();
    const sender: Agent = { ...agent, id: 'conductor' };
    const destination: Agent = { ...agent, id: 'destination', attention: 'finished' };
    agents.set(destination.id, destination);
    const to = promptScope(destination.id);
    const promptId = (await prompts.submitFrom(agent.id, 'same delegated queue row', { from: sender.id }))!;
    const row = (await queued.list(scope))![0]!;
    const queueFile = join(directory, 'queue.json');
    await writeFile(queueFile, JSON.stringify({ [to]: [{ ...row, from: changedSender }] }), { mode: 0o600 });
    const reopenedQueue = new QueuedPromptService(queueFile);
    const reopenedDispatches = dispatchStore();
    const reopened = openPrompts(undefined, undefined, reopenedQueue);
    reopened.useDispatches(reopenedDispatches);
    await reopenedDispatches.sweep([sender, destination]);
    advance(61_000);
    await reopenedDispatches.sweep([sender, destination]);
    expect(report).not.toHaveBeenCalled();
    await reopened.handOver(agent.id, destination.id);
    await reopened.observe(destination);
    expect(deliver).not.toHaveBeenCalled();
    await expect(reopenedQueue.list(to)).resolves.toMatchObject([{ id: promptId, text: row.text }]);
    await expect(reopenedDispatches.open(sender.id)).resolves.toEqual([{ promptId, to: destination.id, delivered: false }]);
  });

  // a discarded or unreadable ledger cannot grant delegated ownership from queue text alone
  it.each(['missing', 'unreadable'] as const)('holds a delegated row with a %s dispatch receipt', async receipt => {
    const { agent, scope, directory, prompts, queued, deliver } = await fixture();
    const file = join(directory, 'dispatches.json');
    // only the unreadable case had a previously recorded original owner
    if (receipt === 'unreadable') {
      await prompts.submitFrom(agent.id, 'queued delegated work', { from: 'conductor' });
      await writeFile(file, 'malformed', { mode: 0o600 });
    } else await queued.enqueue(scope, 'queued delegated work', [], undefined, { from: 'conductor' });
    agent.attention = 'finished';
    await prompts.observe(agent);
    expect(deliver).not.toHaveBeenCalled();
    await expect(queued.list(scope)).resolves.toMatchObject([{ text: 'queued delegated work', from: 'conductor' }]);
    // failed confirmation must leave an unreadable ledger untouched
    if (receipt === 'unreadable') await expect(readFile(file, 'utf8')).resolves.toBe('malformed');
  });

  // an anonymous working phase created for a later queue row cannot suppress exact recovery
  it('retries an owned outcome behind a waiting queue while readiness remains held', async () => {
    const { agent, scope, prompts, queued, history, ownedTerminal, pendingOwnedTerminal, acknowledgeOwnedTerminal, deliver } = await fixture();
    const promptId = 'owned-old-prompt';
    const original = (await history.record(scope, 'old native work', { from: 'conductor' }, undefined, promptId, true))!;
    const later = await queued.enqueue(scope, 'later work');
    pendingOwnedTerminal.mockResolvedValue(promptId);
    ownedTerminal.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ type: 'settled', message: 'Original outcome' });
    acknowledgeOwnedTerminal.mockImplementationOnce(async () => { pendingOwnedTerminal.mockResolvedValue(undefined); return true; });
    await prompts.observe(agent);
    expect(acknowledgeOwnedTerminal).not.toHaveBeenCalled();
    await prompts.observe(agent);
    await expect(history.findDispatchEntry(scope, original.id, promptId)).resolves.toMatchObject({ nativeOutcome: 'completed', answer: 'Original outcome' });
    expect(acknowledgeOwnedTerminal).toHaveBeenCalledExactlyOnceWith(agent.id, promptId);
    await expect(queued.list(scope)).resolves.toEqual([later]);
    expect(deliver).not.toHaveBeenCalled();
  });

  // a visible outcome must survive an additional durable publication before native acknowledgment
  it.each(['same controller', 'reopened controller'])('reconfirms a history directory sync on the %s', async mode => {
    const { directory, agent, scope, prompts, history, openPrompts, ownedTerminal, pendingOwnedTerminal, acknowledgeOwnedTerminal } = await fixture();
    const historyFile = join(directory, 'history.json');
    const promptId = 'guarded-dirsync';
    const entry = (await history.record(scope, 'native work', { from: 'conductor' }, undefined, promptId, true))!;
    pendingOwnedTerminal.mockResolvedValue(promptId);
    ownedTerminal.mockResolvedValue({ type: 'settled', message: 'Exact answer' });
    acknowledgeOwnedTerminal.mockImplementation(async () => { pendingOwnedTerminal.mockResolvedValue(undefined); return true; });
    const persist = privateFiles.writePrivate;
    let faults = 0;
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (file, value) => {
      // use the real rename, then fault the last directory sync step
      if (file === historyFile && value.includes('nativeOutcome')) {
        const temporary = `${file}.test-next`;
        await writeFile(temporary, value, { mode: 0o600 });
        await rename(temporary, file);
        faults += 1;
        throw new Error('fixture directory sync failed after history rename');
      }
      await persist(file, value);
    });
    const retry = mode === 'same controller' ? prompts : openPrompts(new PromptHistoryService(historyFile));
    try {
      await prompts.observe(agent);
      await expect(history.findDispatchEntry(scope, entry.id, promptId)).resolves.toMatchObject({ nativeOutcome: 'completed' });
      await retry.observe(agent);
      expect(faults).toBeGreaterThanOrEqual(2);
      expect(acknowledgeOwnedTerminal).not.toHaveBeenCalled();
    } finally { write.mockRestore(); }
    await retry.observe(agent);
    expect(acknowledgeOwnedTerminal).toHaveBeenCalledExactlyOnceWith(agent.id, promptId);
  });

  // restart observation must preserve a guarded Davo operation without a durable answer
  it('keeps a guarded delivered operation unresolved after controller-local phase loss', async () => {
    const { agent, scope, prompts, operations, history } = await fixture();
    await prompts.observe(agent);
    prompts.useOperations(operations);
    const identity = { operationKey: 'exact-operation', promptId: 'exact-prompt-id', agentId: agent.id, canonicalDestination: 'destination',
      payloadDigest: 'payload', targetDigest: 'target', generation: 1, davoRequestId: 'request', expiresAt: '2031-01-01T00:00:00Z', expectedActivityEpoch: 0 };
    await operations.prepare(identity);
    await operations.transition(identity.operationKey, ['prepared'], 'published');
    const entry = await history.record(scope, 'guarded operation', { label: 'davo' }, { id: identity.promptId, operationKey: identity.operationKey, davoRequestId: identity.davoRequestId }, identity.promptId);
    expect(entry).toBeDefined();
    await operations.recordLifecycle(identity.promptId, { state: 'delivered', exactTerminal: true, historyEntryId: entry!.id });
    await prompts.observe(agent);
    await expect(operations.lookup(identity.operationKey)).resolves.toMatchObject({ lifecycle: { state: 'delivered', exactTerminal: true } });
  });

  // a text match after restart does not become the guarded dispatch's durable answer
  it('recovers protected history only from the exact original prompt terminal', async () => {
    const { agent, scope, prompts, history, ownedTerminal, fuzzyRecovery } = await fixture();
    agent.attention = 'finished';
    const promptId = 'exact-prompt-id';
    const entry = (await history.record(scope, 'same text', { from: 'conductor' }, undefined, promptId, true))!;
    fuzzyRecovery.mockResolvedValue({ entryId: entry.id, text: 'Unrelated answer', correlation: 'exact' });
    await prompts.observe(agent);
    await expect(history.findDispatchEntry(scope, entry.id, promptId)).resolves.not.toHaveProperty('answer');
    expect(fuzzyRecovery).not.toHaveBeenCalled();

    ownedTerminal.mockResolvedValueOnce({ type: 'settled', message: 'Exact recovered answer' });
    await prompts.observe(agent);
    expect(ownedTerminal).toHaveBeenLastCalledWith(agent.id, promptId);
    await expect(history.findDispatchEntry(scope, entry.id, promptId)).resolves.toMatchObject({ answer: 'Exact recovered answer' });
  });

  // the provider's saved prompt id finds the resolved failure even beyond the presentation page
  it('retries a failed history receipt before releasing a reopened native terminal', async () => {
    const { agent, scope, prompts, history, ownedTerminal, pendingOwnedTerminal, acknowledgeOwnedTerminal, dispatches, report } = await fixture();
    agent.attention = 'finished';
    const promptId = 'exact-old-prompt';
    const original = (await history.record(scope, 'original work', { from: 'conductor' }, undefined, promptId, true))!;
    await dispatches.queued(agent.id, promptId, { from: 'conductor' });
    await dispatches.delivered(agent.id, promptId, { from: 'conductor' }, original.id, true);
    // put the exact original outside the dashboard history page
    for (let index = 0; index < 51; index += 1) await history.record(scope, `newer ${index}`);
    pendingOwnedTerminal.mockResolvedValue(promptId);
    ownedTerminal.mockResolvedValue({ type: 'failed' });
    vi.spyOn(history, 'recordOwnedTerminal').mockRejectedValueOnce(new Error('terminal receipt write failed'));
    await prompts.observe(agent);
    expect(acknowledgeOwnedTerminal).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();

    // verify the owner is called only after the full-retained result is readable
    acknowledgeOwnedTerminal.mockImplementationOnce(async (_id, actual) => {
      expect(actual).toBe(promptId);
      await expect(history.findDispatchEntry(scope, original.id, promptId)).resolves.toMatchObject({ nativeOutcome: 'failed' });
      pendingOwnedTerminal.mockResolvedValue(undefined);
      return true;
    });
    await prompts.observe(agent);
    expect(acknowledgeOwnedTerminal).toHaveBeenCalledExactlyOnceWith(agent.id, promptId);
    await dispatches.sweep([agent, { ...agent, id: 'conductor' }]);
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith('conductor', expect.stringContaining('failed.'), { label: 'report' }));
    await dispatches.sweep([agent, { ...agent, id: 'conductor' }]);
    expect(report).toHaveBeenCalledOnce();
  });

  // only the transport should refuse a guarded reset without changing the operation frontier
  it('does not stamp external activity while guard retirement is pending or failed', async () => {
    const { agent, prompts, operations, adopt, deliver, acknowledgeConsumed } = await fixture();
    await prompts.observe(agent);
    prompts.useOperations(operations);
    await operations.watchActivity(agent.id, '2031-01-01T00:00:00Z');
    // reserve the attempt on the first wire send
    deliver.mockImplementationOnce(async (id, prompt, _attachments, options) => {
      adopt(id, options.queuedPromptId!, prompt);
      return { status: 'submitted', prompt };
    });
    const entered = Promise.withResolvers<void>();
    const failure = Promise.withResolvers<void>();
    // hold the retirement write open before exposing its failure
    acknowledgeConsumed.mockImplementationOnce(async () => {
      entered.resolve();
      await failure.promise;
      return false;
    });
    const submitted = prompts.submitFrom(agent.id, 'native send', { from: 'conductor' });
    await entered.promise;
    const stamp = vi.spyOn(operations, 'beginExternalActivity');
    const reset = vi.fn(async () => 'busy');
    try {
      await expect(prompts.withExternalActivity(agent.id, reset, result => result === 'ok')).resolves.toBe('busy');
      await expect(prompts.close(agent.id)).resolves.toBe(false);
      await expect(prompts.withExternalActivity(agent.id, () => prompts.close(agent.id), closed => closed)).resolves.toBe(false);
      await prompts.handOver(agent.id, 'other-holder');
    }
    finally { failure.resolve(); }
    await submitted;
    const before = await operations.activitySnapshot(agent.id);
    await expect(prompts.withExternalActivity(agent.id, reset, result => result === 'ok')).resolves.toBe('busy');
    await expect(prompts.close(agent.id)).resolves.toBe(false);
    await prompts.handOver(agent.id, 'other-holder');
    expect(reset).toHaveBeenCalledTimes(2);
    expect(stamp).not.toHaveBeenCalled();
    await expect(operations.activitySnapshot(agent.id)).resolves.toEqual(before);
  });

  // close and handover must refuse before the in-flight send publishes its guard
  it('excludes a send waiting to publish its guard from all replacement stamps', async () => {
    const { agent, scope, prompts, operations, transport, queued, attempts, deliver } = await fixture();
    await prompts.observe(agent);
    prompts.useOperations(operations);
    await operations.watchActivity(agent.id, '2031-01-01T00:00:00Z');
    const row = (await queued.enqueue(scope, 'pending native work'))!;
    const reserved = Promise.withResolvers<void>();
    const publish = Promise.withResolvers<void>();
    let sending = false;
    // emulate provider admission before its durable attempt becomes observable
    deliver.mockImplementationOnce(async (id, _prompt, _attachments, options) => {
      sending = true;
      reserved.resolve();
      await publish.promise;
      attempts.set(options.queuedPromptId!, id);
      sending = false;
      return { status: 'busy' };
    });
    transport.reserveOwnerReplacement = vi.fn(async id => sending || await transport.guardedAttempt?.(id) === true ? undefined : () => undefined);
    const dispatch = prompts.observe(agent);
    await reserved.promise;
    const before = await operations.activitySnapshot(agent.id);
    const stamp = vi.spyOn(operations, 'beginExternalActivity');
    const reset = vi.fn(async () => 'ok');
    try {
      expect(attempts.size).toBe(0);
      await expect(prompts.close(agent.id)).resolves.toBe(false);
      await prompts.handOver(agent.id, 'replacement');
      await expect(prompts.withExternalActivity(agent.id, reset, result => result === 'ok', false, { refused: 'busy' })).resolves.toBe('busy');
      expect(reset).not.toHaveBeenCalled();
      expect(stamp).not.toHaveBeenCalled();
      await expect(operations.activitySnapshot(agent.id)).resolves.toEqual(before);
      await expect(queued.list(scope)).resolves.toEqual([row]);
    } finally { publish.resolve(); }
    await dispatch;
    expect(attempts.get(row.id)).toBe(agent.id);
  });

  // a replacement that owns admission blocks a later dispatch through its stamp
  it('holds queued delivery while a replacement activity stamp is pending', async () => {
    const { agent, scope, prompts, operations, transport, queued, deliver } = await fixture();
    await prompts.observe(agent);
    prompts.useOperations(operations);
    await operations.watchActivity(agent.id, '2031-01-01T00:00:00Z');
    const row = (await queued.enqueue(scope, 'waiting for replacement'))!;
    const release = vi.fn();
    transport.reserveOwnerReplacement = vi.fn(async () => release);
    const stamped = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const realStamp = operations.beginExternalActivity.bind(operations);
    const stamp = vi.spyOn(operations, 'beginExternalActivity').mockImplementationOnce(async id => {
      stamped.resolve();
      await finish.promise;
      return await realStamp(id);
    });
    const reset = vi.fn(async () => 'ok');
    const replacing = prompts.withExternalActivity(agent.id, reset, result => result === 'ok', false, { refused: 'busy' });
    await stamped.promise;
    try {
      await prompts.observe(agent);
      expect(deliver).not.toHaveBeenCalled();
      expect(reset).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      await expect(queued.list(scope)).resolves.toEqual([row]);
    } finally { finish.resolve(); }
    await expect(replacing).resolves.toBe('ok');
    expect(stamp).toHaveBeenCalledOnce();
    expect(reset).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    await prompts.observe(agent);
    expect(deliver).toHaveBeenCalledOnce();
  });

  // a destination send can veto transfer before the source ownership changes
  it('keeps the source operation frontier during a refused handover to a busy destination', async () => {
    const { agent, scope, directory, agents, prompts, operations, transport, queued, attempts, deliver } = await fixture();
    const destination: Agent = { ...agent, id: 'receiving-agent', attention: 'finished' };
    agents.set(destination.id, destination);
    const to = promptScope(destination.id);
    prompts.useOperations(operations);
    await operations.watchActivity(agent.id, '2031-01-01T00:00:00Z');
    await operations.beginPublicationActivity(agent.id, 'source-operation', 0);
    const before = await readFile(join(directory, 'operations.json'), 'utf8');
    const sourceRow = (await queued.enqueue(scope, 'source work'))!;
    const destRow = (await queued.enqueue(to, 'destination work'))!;
    const inFlight = Promise.withResolvers<void>();
    const publish = Promise.withResolvers<void>();
    let sending = false;
    deliver.mockImplementationOnce(async (id, _prompt, _attachments, options) => {
      sending = true;
      inFlight.resolve();
      await publish.promise;
      attempts.set(options.queuedPromptId!, id);
      sending = false;
      return { status: 'busy' };
    });
    const sourceRelease = vi.fn();
    transport.reserveOwnerReplacement = vi.fn(async id => id === destination.id && sending ? undefined : sourceRelease);
    const dispatch = prompts.observe(destination);
    await inFlight.promise;
    const stamp = vi.spyOn(operations, 'beginExternalActivity');
    try {
      expect(attempts.size).toBe(0);
      await prompts.handOver(agent.id, destination.id);
      expect(stamp).not.toHaveBeenCalled();
      expect(sourceRelease).toHaveBeenCalledOnce();
      expect(await readFile(join(directory, 'operations.json'), 'utf8')).toBe(before);
      await expect(queued.list(scope)).resolves.toEqual([sourceRow]);
      await expect(queued.list(to)).resolves.toEqual([destRow]);
    } finally { publish.resolve(); }
    await dispatch;
    expect(attempts.get(destRow.id)).toBe(destination.id);
  });

  // both sides remain reserved until a successful queue transfer has finished
  it('defers destination delivery during the source stamp and resumes it after handover', async () => {
    const { agent, scope, agents, prompts, operations, transport, queued, deliver } = await fixture();
    const destination: Agent = { ...agent, id: 'receiving-agent', attention: 'finished' };
    agents.set(destination.id, destination);
    const to = promptScope(destination.id);
    prompts.useOperations(operations);
    await operations.watchActivity(agent.id, '2031-01-01T00:00:00Z');
    const sourceRow = (await queued.enqueue(scope, 'source work'))!;
    const releases = vi.fn();
    transport.reserveOwnerReplacement = vi.fn(async id => () => releases(id));
    const stamped = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const realStamp = operations.beginExternalActivity.bind(operations);
    const stamp = vi.spyOn(operations, 'beginExternalActivity').mockImplementationOnce(async id => {
      stamped.resolve();
      await finish.promise;
      return await realStamp(id);
    });
    const moved = prompts.handOver(agent.id, destination.id);
    await stamped.promise;
    try {
      await prompts.observe(destination);
      expect(deliver).not.toHaveBeenCalled();
      expect(releases).not.toHaveBeenCalled();
      await expect(queued.list(scope)).resolves.toEqual([sourceRow]);
      await expect(queued.list(to)).resolves.toEqual([]);
    } finally { finish.resolve(); }
    await moved;
    expect(stamp).toHaveBeenCalledOnce();
    expect(releases.mock.calls).toEqual([[destination.id], [agent.id]]);
    await expect(queued.list(scope)).resolves.toEqual([]);
    await expect(queued.list(to)).resolves.toEqual([sourceRow]);
    await prompts.observe(destination);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(destination.id, 'source work', [], expect.any(Object), expect.any(Function));
    await expect(queued.list(to)).resolves.toEqual([]);
  });

  // the persisted restart owns the generation before the transport receives it
  it('defers idle recovery while an already claimed restart reaches the transport', async () => {
    const { agent, prompts, policy } = await fixture();
    const { command } = await policy.claimLifecycleCommand('owner', 'restart_agent', 'request', 'args', {
      targetAgentId: agent.id, operation: 'restart', expectedGeneration: 7
    });
    expect(command).toMatchObject({ state: 'pending', expectedGeneration: 7 });
    await expect(policy.proveNoLifecycleClaim(agent.id, 6)).resolves.toEqual(expect.any(Function));
    await expect(policy.proveNoLifecycleClaim('other-agent', 7)).resolves.toEqual(expect.any(Function));
    await prompts.observe(agent);
    expect(agent.attention).toBe('working');

    let processGeneration = 7;
    // pause at transport admission and observe the running claim too
    const restartAtGeneration = vi.fn(async () => {
      await prompts.observe(agent);
      expect(agent.attention).toBe('working');
      processGeneration += 1;
      return 'ok';
    });
    await recoverPendingAgentLifecycleCommands({ policy, processGeneration: async () => processGeneration,
      structuredAgents: { restartAtGeneration } } as never);
    expect(restartAtGeneration).toHaveBeenCalledWith(agent.id, 7, command!.id);
    await expect(policy.lifecycleCommand('owner', command!.id)).resolves.toMatchObject({ state: 'succeeded', currentGeneration: 8 });
  });

  // process-local activity can own a scope before it acquires a durable receipt
  it('keeps the delivery fence while a local prompt mutation owns the agent', async () => {
    const { agent, prompts, deliver } = await fixture();
    const release = prompts.beginAgentMutation(agent.id)!;
    try {
      await prompts.observe(agent);
      expect(agent.attention).toBe('working');
      expect(deliver).not.toHaveBeenCalled();
    } finally { release(); }
  });

  // persisted changes invalidate the proof even if all owners become empty again
  it.each<[string, (context: Fixture) => Promise<unknown>]>([
    ['queue admission', async ({ queued, scope }) => {
      const accepted = await queued.enqueue(scope, 'briefly queued');
      expect(accepted).toBeDefined();
      await queued.remove(scope, accepted!.id);
      await expect(queued.proveUnattempted(scope)).resolves.toMatchObject({ rows: [], current: expect.any(Function) });
    }],
    ['history receipt', async ({ history, scope }) => {
      expect(await history.record(scope, 'briefly recorded')).toBeDefined();
      await history.clearScope(scope);
      await expect(history.proveSettled(scope)).resolves.toEqual(expect.any(Function));
    }],
    ['calendar activity', async ({ calendar, agent }) => {
      await calendar.admit({ id: 'calendar-activity', agentId: agent.id, kind: 'omx', submittedAt: '2030-01-01T00:00:00Z', transport: 'structured' });
      await expect(calendar.proveNoPendingWork(agent.id)).resolves.toBeUndefined();
      await calendar.invalid('calendar-activity', 'missing_lifecycle_evidence');
      await expect(calendar.proveNoPendingWork(agent.id)).resolves.toEqual(expect.any(Function));
    }],
    ['publication attempt', async ({ operations, agent }) => {
      await operations.watchActivity(agent.id, '2031-01-01T00:00:00Z');
      await expect(operations.beginPublicationActivity(agent.id, 'publication', 0)).resolves.toMatchObject({ pending: true });
      await operations.abandonPublicationActivity(agent.id, 'publication', 0);
      await expect(operations.proveNoPendingWork(agent.id)).resolves.toEqual(expect.any(Function));
    }],
    ['dispatch handover', async ({ dispatches, agent }) => {
      await dispatches.queued(agent.id, 'dispatch', { from: 'conductor' });
      await expect(dispatches.proveNoIncomingDispatch(agent.id)).resolves.toBeUndefined();
      await dispatches.handedOver(agent.id, 'other-agent');
      await expect(dispatches.proveNoIncomingDispatch(agent.id)).resolves.toEqual(expect.any(Function));
    }],
    ['lifecycle claim', async ({ policy, agent }) => {
      const { command } = await policy.claimLifecycleCommand('owner', 'restart_agent', 'request', 'args', {
        targetAgentId: agent.id, operation: 'restart', expectedGeneration: 7
      });
      await expect(policy.proveNoLifecycleClaim(agent.id, 7)).resolves.toBeUndefined();
      await expect(policy.finishLifecycleCommand(command!.id, 'failed', 7)).resolves.toBe(true);
      await expect(policy.proveNoLifecycleClaim(agent.id, 7)).resolves.toEqual(expect.any(Function));
    }]
  ])('discards a previously empty proof after an intervening %s', async (_owner, change) => {
    const context = await fixture();
    context.beforeCommit(async () => { await change(context); });
    await context.prompts.observe(context.agent);
    expect(context.agent.attention).toBe('working');
    expect(context.deliver).not.toHaveBeenCalled();
  });

  // a formerly readable snapshot cannot disguise unreadable durable ownership
  it.each(['queue', 'history', 'calendar', 'operations', 'dispatches', 'policy'] as const)('validates the durable %s even after an empty read', async owner => {
    const { directory, agent, scope, queued, history, calendar, operations, dispatches, policy } = await fixture();
    await Promise.all([queued.list(scope), history.list(scope), calendar.pending(), operations.watchActivity(agent.id, '2031-01-01T00:00:00Z'), dispatches.open('conductor')]);
    const proofs = {
      queue: async () => (await queued.proveUnattempted(scope))?.current,
      history: () => history.proveSettled(scope),
      calendar: () => calendar.proveNoPendingWork(agent.id),
      operations: () => operations.proveNoPendingWork(agent.id),
      dispatches: () => dispatches.proveNoIncomingDispatch(agent.id),
      policy: () => policy.proveNoLifecycleClaim(agent.id, 7)
    };
    await expect(proofs[owner]()).resolves.toEqual(expect.any(Function));
    await writeFile(join(directory, `${owner}.json`), 'malformed', { mode: 0o600 });
    await expect(proofs[owner]()).rejects.toThrow();
  });

  // the normal reader may set aside corruption before retained recovery next checks it
  it('keeps recovery fenced after ordinary dispatch bookkeeping quarantines unreadable evidence', async () => {
    const { directory, agent, prompts, dispatches } = await fixture();
    await writeFile(join(directory, 'dispatches.json'), 'malformed', { mode: 0o600 });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try { await expect(dispatches.open('conductor')).resolves.toEqual([]); }
    finally { warning.mockRestore(); }
    await expect(dispatches.proveNoIncomingDispatch(agent.id)).resolves.toBeUndefined();
    await prompts.observe(agent);
    expect(agent.attention).toBe('working');
  });
});
