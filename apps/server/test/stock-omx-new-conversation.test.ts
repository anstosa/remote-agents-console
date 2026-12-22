import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { adhocScratchPlace } from '../src/places/places.js';
import { NativeStructuredLaunchError } from '../src/transports/native-launch-error.js';
import { NativeQuestionAdmissionError } from '../src/agent-compatibility/service.js';
import { StructuredAgents, type StructuredLaunch, type StructuredRecord, type StructuredProcesses } from '../src/transports/structured-agents.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';
import type { StockOmxHolderControl } from '../src/transports/stock-omx-provider-contract.js';

// inject only directory-sync and rollback-publication faults after a real JSON rename
const faults = vi.hoisted(() => ({ directory: '', failSync: false, failRollback: false, onSync: undefined as (() => void) | undefined, onRename: undefined as ((marked: boolean) => Promise<void>) | undefined, onRead: undefined as (() => void) | undefined }));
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
async function fixture({ resumePreflight = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-clear-')));
  const file = join(root, 'agents.json');
  const launches: StructuredLaunch[] = [];
  const persisted: StructuredRecord[] = [];
  const connection: StructuredConnection = {
    // detect accidental model input
    deliver: vi.fn(async () => 'refused' as const),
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
  const stop = vi.fn(async () => {});
  let fail = false;
  let hookTrustDrift = false;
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
    // owner replacement never uses reattachment
    attach: async () => undefined,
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
  return { agents, id, launches, persisted, connection, admitNative, releaseNative, preflightStockOmxResume, stop, root,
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
    await f.writable(false);
    expect(await f.agents.newConversation(f.id)).toBe('refused');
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
    f.failStart();
    expect(await f.agents.newConversation(f.id)).toBe('refused');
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
