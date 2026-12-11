import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MaintenanceGate } from '../src/maintenance/gate.js';
import { PromptService, promptScope } from '../src/prompts/service.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { stated } from './helpers/agent.js';

const controller = 'verified-test-controller';
const socket = { fingerprint: 'socket', path: '/tmp/sock', device: 1, inode: 1 };

// use only the fake transport; no real pane, model or host is contacted
function fixture(directory: string, gate: MaintenanceGate, beforeTarget?: () => Promise<void>) {
  const first = stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/tmp', title: '' });
  const second = stated({ id: 'socket:%2', pane: { paneId: '%2', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/tmp', title: '' });
  const queue = new QueuedPromptService(join(directory, 'queue.json'));
  const discovery = { worktreesNow: () => [], target: async (id: string) => {
    await beforeTarget?.();
    const agent = id === first.id ? first : id === second.id ? second : undefined;
    return agent === undefined ? undefined : { agent, socket };
  } };
  const pastePrompt = vi.fn(async () => true);
  const sendKeys = vi.fn(async () => true);
  const prompts = new PromptService(discovery as never, { pastePrompt, sendKeys } as never, undefined, queue, undefined, undefined, undefined, undefined, undefined, undefined, undefined, gate);
  return { first, second, queue, prompts, pastePrompt, sendKeys };
}

describe('prompt owner maintenance fence', () => {
  // preserve every queued byte and admit only the exact frozen prompt
  it('refuses new admissions and queue edits while draining, but delivers pre-fence work', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-maintenance-prompts-'));
    try {
      const gate = await MaintenanceGate.load(join(directory, 'gate.json'));
      const { first, second, queue, prompts, pastePrompt } = fixture(directory, gate);
      const scope = promptScope(first.id);
      const existing = (await queue.enqueue(scope, 'pre-fence prompt'))!;
      const stale = (await queue.enqueue('agent:departed', 'stale non-live prompt'))!;
      const drain = await gate.beginDrain(controller);
      if (!drain.ok) throw new Error(drain.reason);
      expect(await prompts.submit(first.id, 'new prompt')).toBe(false);
      expect(prompts.beginAgentMutation(first.id)).toBeUndefined();
      expect(await prompts.submitFrom(first.id, 'new automatic prompt', { label: 'davo' })).toBeUndefined();
      expect(await prompts.updateQueued(first.id, existing.id, 'rewrite')).toBeUndefined();
      expect(await prompts.moveQueued(first.id, existing.id, 'earlier')).toBeUndefined();
      expect(await prompts.removeQueued(first.id, existing.id)).toBe(false);
      expect(await prompts.consumeQueuedOnSuccess(first.id, existing.id, async () => true)).toBe('failed');
      expect(await queue.list(scope)).toMatchObject([{ id: existing.id, text: 'pre-fence prompt' }]);
      expect(await prompts.maintenanceSnapshot([first.id, second.id])).toMatchObject({
        liveQueue: [{ scope, promptId: existing.id }],
        nonLiveQueue: [{ scope: 'agent:departed', promptId: stale.id }],
        activeScopes: []
      });
      // a drain with no frozen receipt cannot send even the existing prompt
      await prompts.observe(first as never);
      expect(pastePrompt).not.toHaveBeenCalled();
      const frozen = await gate.freezeQueue(drain.epoch, controller, async () => (await prompts.maintenanceSnapshot([first.id]))!.liveQueue);
      expect(frozen.ok).toBe(true);
      // simulate a missed producer: the final dispatch boundary still rejects its new identity
      const late = (await queue.enqueue(promptScope(second.id), 'unfrozen prompt'))!;
      await prompts.observe(second as never);
      expect(pastePrompt).not.toHaveBeenCalled();
      expect(await queue.list(promptScope(second.id))).toMatchObject([{ id: late.id }]);
      await prompts.observe(first as never);
      expect(pastePrompt).toHaveBeenCalledTimes(1);
      expect(pastePrompt.mock.calls[0]).toContain('pre-fence prompt ');
      expect(await queue.list(scope)).toEqual([]);
      expect(await queue.list('agent:departed')).toMatchObject([{ id: stale.id }]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  // admission leases must survive asynchronous target lookups until queue persistence
  it('does not freeze the queue across an in-flight prompt admission', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-maintenance-admission-'));
    let releaseTarget!: () => void;
    let markEntered!: () => void;
    const pending = new Promise<void>(resolve => { releaseTarget = resolve; });
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    try {
      const gate = await MaintenanceGate.load(join(directory, 'gate.json'));
      const { first, queue, prompts, pastePrompt } = fixture(directory, gate, async () => { markEntered(); await pending; });
      const submission = prompts.submit(first.id, 'already admitted');
      await entered;
      const drain = await gate.beginDrain(controller);
      if (!drain.ok) throw new Error(drain.reason);
      expect((await gate.freezeQueue(drain.epoch, controller, async () => [])).ok).toBe(false);
      releaseTarget();
      expect(await submission).toBe(true);
      expect(pastePrompt).not.toHaveBeenCalled();
      const stored = await queue.list(promptScope(first.id));
      expect(stored).toMatchObject([{ text: 'already admitted' }]);
      expect((await gate.freezeQueue(drain.epoch, controller, async () => (await prompts.maintenanceSnapshot([first.id]))!.liveQueue)).ok).toBe(true);
    } finally {
      releaseTarget();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
