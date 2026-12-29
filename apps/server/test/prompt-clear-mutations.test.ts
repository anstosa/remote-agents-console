import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { codexAdapter } from '../src/adapters/codex.js';
import { QueuedPromptService, promptScope } from '../src/prompts/queue.js';
import { PromptService } from '../src/prompts/service.js';

const roots: string[] = [];

// remove only isolated queue stores after their awaited operations finish
afterEach(async () => {
  vi.restoreAllMocks();
  // each fixture owns its own temporary directory
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// pause one awaited boundary without timing-dependent sleeps
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

// exercise real queue and prompt policy without starting a model or a native process
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'rac-clear-mutations-'));
  roots.push(root);
  const agent = { id: 'native', kind: 'codex' as const, transport: 'structured' as const, home: root, title: '', attention: 'working' as 'working' | 'finished' };
  const queue = new QueuedPromptService(join(root, 'queue.json'));
  const calendar = { admit: vi.fn(async () => undefined), invalid: vi.fn(async () => undefined), handOver: vi.fn(async () => undefined), pending: async () => [] };
  const deliver = vi.fn(async (_id: string, prompt: string, _attachments: unknown[], options: { operatorAction?: 'clear' }) => ({ status: 'submitted' as const, instant: options.operatorAction === 'clear', reset: options.operatorAction === 'clear', prompt }));
  const structured = {
    owns: async () => true, target: async () => ({ agent }), gate: async () => 'none', held: () => false, mark: async () => ({}), deliver,
    observe: async () => ({ type: 'settled', message: 'done' }), externalReset: async () => true, recoverAnswer: async () => 'settled', clearDraft: async () => true
  };
  const prompts = new PromptService({} as never, {} as never, undefined, queue, undefined, () => codexAdapter, undefined, undefined, calendar as never, undefined, structured as never);
  await expect(prompts.submitClear(agent.id)).resolves.toBe(true);
  const reset = (await queue.list(promptScope(agent.id)))![0]!;
  return { agent, queue, prompts, reset, deliver, structured, calendar };
}

// a dispatch claim must cover the snapshot through reset and durable consumption
it.each(['edit', 'cancel', 'reorder', 'save', 'handover-from', 'handover-to'] as const)('conflicts %s while a queued clear dispatch owns the scope', async operation => {
  const f = await fixture();
  await f.prompts.submit(f.agent.id, 'After clear');
  const scope = promptScope(f.agent.id);
  const snapshotRead = barrier();
  const proceed = barrier();
  const next = f.queue.next.bind(f.queue);
  vi.spyOn(f.queue, 'next').mockImplementationOnce(async (...args) => {
    const selected = await next(...args);
    snapshotRead.release();
    await proceed.promise;
    return selected;
  });
  f.agent.attention = 'finished';
  const dispatch = f.prompts.observe(f.agent);
  await snapshotRead.promise;
  try {
    // the claim blocks semantic edits before the stale snapshot can reset
    if (operation === 'edit') expect(await f.prompts.updateQueued(f.agent.id, f.reset.id, 'prose')).toBeUndefined();
    // cancellation cannot report success after dispatch has already claimed the row
    if (operation === 'cancel') expect(await f.prompts.removeQueued(f.agent.id, f.reset.id)).toBe(false);
    // reordering cannot change the claimed head under an awaited reset
    if (operation === 'reorder') expect(await f.prompts.moveQueued(f.agent.id, f.reset.id, 'later')).toBeUndefined();
    // saving must not race the same action into both a note and native execution
    if (operation === 'save') {
      const save = vi.fn(async () => true);
      expect(await f.prompts.consumeQueuedOnSuccess(f.agent.id, f.reset.id, save)).toBe('failed');
      expect(save).not.toHaveBeenCalled();
    }
    // handover must reserve both its departing and destination scopes
    if (operation === 'handover-from' || operation === 'handover-to') {
      const from = operation === 'handover-from' ? f.agent.id : 'other';
      const to = operation === 'handover-from' ? 'other' : f.agent.id;
      await f.prompts.handOver(from, to);
      expect(await f.queue.list(promptScope('other'))).toEqual([]);
    }
    expect(await f.queue.list(scope)).toMatchObject([{ id: f.reset.id, text: '/clear' }, { text: 'After clear' }]);
    expect(f.deliver).not.toHaveBeenCalled();
  } finally { proceed.release(); await dispatch; }
  expect(f.deliver.mock.calls.map(call => call[1])).toEqual(['/clear']);
  expect(await f.queue.list(scope)).toMatchObject([{ text: 'After clear' }]);
  await f.prompts.observe(f.agent);
  expect(f.deliver.mock.calls.map(call => call[1])).toEqual(['/clear', 'After clear']);
});

// a mutation claim that wins first must prevent dispatch from reading the old head
it.each(['cancel', 'reorder', 'save', 'handover'] as const)('respects %s that owns the queue before clear dispatch', async operation => {
  const f = await fixture();
  await f.prompts.submit(f.agent.id, 'After clear');
  const entered = barrier();
  const proceed = barrier();
  // hold the mutation after its scope reservation but before changing queue contents
  const pause = async () => { entered.release(); await proceed.promise; };
  let mutation: Promise<unknown>;
  // cancellation and reordering look up their target inside the scope reservation
  if (operation === 'cancel' || operation === 'reorder') {
    vi.spyOn(f.structured, 'target').mockImplementationOnce(async () => { await pause(); return { agent: f.agent }; });
    mutation = operation === 'cancel' ? f.prompts.removeQueued(f.agent.id, f.reset.id) : f.prompts.moveQueued(f.agent.id, f.reset.id, 'later');
  } else if (operation === 'save') {
    mutation = f.prompts.consumeQueuedOnSuccess(f.agent.id, f.reset.id, async () => { await pause(); return true; });
  } else {
    const move = f.queue.moveScope.bind(f.queue);
    vi.spyOn(f.queue, 'moveScope').mockImplementationOnce(async (...args) => { await pause(); return await move(...args); });
    mutation = f.prompts.handOver(f.agent.id, 'other');
  }
  await entered.promise;
  f.agent.attention = 'finished';
  const observing = f.prompts.observe(f.agent);
  let observed = false;
  void observing.then(() => { observed = true; });
  try {
    // a claimed mutation makes observation return without waiting for queue storage
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(observed).toBe(true);
    expect(f.deliver).not.toHaveBeenCalled();
  } finally { proceed.release(); await mutation; await observing; }
  await f.prompts.observe(f.agent);
  expect(f.deliver.mock.calls.map(call => call[1])).not.toContain('/clear');
  // transferred work stays intact rather than disappearing with the old dispatch snapshot
  if (operation === 'handover') expect(await f.queue.list(promptScope('other'))).toMatchObject([{ id: f.reset.id }, { text: 'After clear' }]);
  else expect(f.deliver.mock.calls.map(call => call[1])).toEqual(['After clear']);
});

// converting a reset into model work requires ordinary resubmission and its Calendar admission
it('rejects semantic reset edits and admits prose only after cancel and resubmit', async () => {
  const f = await fixture();
  expect(await f.prompts.updateQueued(f.agent.id, f.reset.id, 'ordinary prose')).toBeUndefined();
  expect(await f.queue.next(promptScope(f.agent.id))).toMatchObject({ id: f.reset.id, text: '/clear', operatorAction: 'clear' });
  expect(f.calendar.admit).not.toHaveBeenCalled();
  expect(f.deliver).not.toHaveBeenCalled();
  expect(await f.prompts.removeQueued(f.agent.id, f.reset.id)).toBe(true);
  expect(await f.prompts.submit(f.agent.id, 'ordinary prose')).toBe(true);
  const prose = (await f.queue.list(promptScope(f.agent.id)))![0]!;
  expect(f.calendar.admit).toHaveBeenCalledExactlyOnceWith({ id: prose.id, agentId: f.agent.id, kind: 'codex', submittedAt: prose.createdAt, transport: 'structured' });
  f.agent.attention = 'finished';
  await f.prompts.observe(f.agent);
  expect(f.deliver.mock.calls.map(call => call[1])).toEqual(['ordinary prose']);
});

// start a real restart reservation without an adopted working phase
async function restarting() {
  const f = await fixture();
  await f.prompts.removeQueued(f.agent.id, f.reset.id);
  f.agent.attention = 'finished';
  await f.prompts.observe(f.agent);
  const releaseRestart = await f.prompts.acquireRestartLock(f.agent.id);
  expect(releaseRestart).toBeDefined();
  await expect(f.prompts.submitClear(f.agent.id)).resolves.toBe(true);
  const reset = (await f.queue.list(promptScope(f.agent.id)))![0]!;
  return { ...f, reset, releaseRestart: releaseRestart! };
}

// a successful transfer cannot strand later accepted work on its retired source
it.each(['ordinary prose', '/clear'])('refuses %s admission after a restart handover has moved its queue', async text => {
  const f = await restarting();
  const moved = barrier();
  const proceed = barrier();
  f.calendar.handOver.mockImplementationOnce(async () => { moved.release(); await proceed.promise; });
  const handover = f.prompts.handOver(f.agent.id, 'other');
  await moved.promise;
  try {
    const accepted = text === '/clear' ? await f.prompts.submitClear(f.agent.id) : await f.prompts.submit(f.agent.id, text);
    expect(accepted).toBe(false);
    expect(f.calendar.admit).not.toHaveBeenCalled();
  } finally { proceed.release(); await handover; f.releaseRestart(); }
  expect(await f.queue.list(promptScope(f.agent.id))).toEqual([]);
  expect(await f.queue.list(promptScope('other'))).toMatchObject([{ text: '/clear' }]);
  expect(f.calendar.handOver).toHaveBeenCalledExactlyOnceWith(f.agent.id, 'other', expect.arrayContaining([f.reset.id]));
  await f.prompts.observe({ ...f.agent, id: 'other' });
  expect(f.deliver.mock.calls.map(call => call[1])).toEqual(['/clear']);
});

// complete preexisting admission and Calendar ownership before transferring either queue
it('waits for a restart admission already persisting its Calendar entry before handover', async () => {
  const f = await restarting();
  const admitted = barrier();
  const proceed = barrier();
  f.calendar.admit.mockImplementationOnce(async () => { admitted.release(); await proceed.promise; });
  const submitting = f.prompts.submit(f.agent.id, 'Before handover');
  await admitted.promise;
  const move = vi.spyOn(f.queue, 'moveScope');
  const handover = f.prompts.handOver(f.agent.id, 'other');
  try {
    // the transfer must wait even though queue persistence itself already finished
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(move).not.toHaveBeenCalled();
    expect(f.calendar.handOver).not.toHaveBeenCalled();
  } finally { proceed.release(); await submitting; await handover; f.releaseRestart(); }
  expect(await f.queue.list(promptScope(f.agent.id))).toEqual([]);
  expect(await f.queue.list(promptScope('other'))).toMatchObject([{ text: '/clear' }, { text: 'Before handover' }]);
  expect(f.calendar.admit).toHaveBeenCalledTimes(1);
  expect(f.calendar.handOver).toHaveBeenCalledExactlyOnceWith(f.agent.id, 'other', expect.arrayContaining([f.reset.id]));
  await f.prompts.observe({ ...f.agent, id: 'other' });
  await f.prompts.observe({ ...f.agent, id: 'other' });
  expect(f.deliver.mock.calls.map(call => call[1])).toEqual(['/clear', 'Before handover']);
});

// a stale asynchronous target lookup cannot revive admissions after transfer finishes
it('refuses a source admission whose target lookup spans a completed handover', async () => {
  const f = await restarting();
  const discovering = barrier();
  const proceed = barrier();
  vi.spyOn(f.structured, 'target').mockImplementationOnce(async () => { discovering.release(); await proceed.promise; return { agent: f.agent }; });
  const submitting = f.prompts.submit(f.agent.id, 'stale source');
  await discovering.promise;
  try { await f.prompts.handOver(f.agent.id, 'other'); }
  finally { proceed.release(); }
  expect(await submitting).toBe(false);
  f.releaseRestart();
  expect(await f.queue.list(promptScope(f.agent.id))).toEqual([]);
  expect(await f.queue.list(promptScope('other'))).toMatchObject([{ text: '/clear' }]);
  expect(f.calendar.admit).not.toHaveBeenCalled();
});
