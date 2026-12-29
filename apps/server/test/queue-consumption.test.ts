import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { tempDir } from './helpers/codex-fixtures.js';

// preserve real file replacement and selectively fault its directory sync
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
afterEach(() => vi.mocked(open).mockImplementation(actual.open));

// fault the actual directory file handle only after a selected rename is visible
function failSyncAfterRename(directory: string, changed: () => Promise<boolean>) {
  let failed = false;
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await actual.open(...args);
    // verify the source writer already replaced the file before rejecting directory publication
    if (!failed && args[0] === directory && await changed()) {
      failed = true;
      vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('fixture directory sync failed after rename'));
    }
    return handle;
  });
}

// inspect one test-owned durable snapshot
async function json(file: string) { return JSON.parse(await readFile(file, 'utf8')); }

describe('guarded queue consumption recovery', () => {
  // an exact later queue epoch cannot hide an unconfirmed original consumption
  it('holds an uncertain original dequeue and excludes a later stable admission after retirement', async () => {
    const directory = await tempDir('rac-queue-epoch-fence-');
    const file = join(directory, 'queue.json');
    const scope = 'agent:first';
    const id = 'stable-prompt-epoch';
    const original = { operationKey: 'operation-key', davoRequestId: 'request-id', expiresAt: '2031-01-01T00:00:00Z' };
    const stable = { id, operationKey: original.operationKey, davoRequestId: original.davoRequestId, operationExpiresAt: original.expiresAt };
    const queue = new QueuedPromptService(file);
    await expect(queue.putIfAbsent(scope, 'Original', [], { home: directory }, stable)).resolves.toMatchObject({ kind: 'inserted' });
    await expect(queue.terminalDequeuePending(scope, id, original)).resolves.toBe(true);
    failSyncAfterRename(directory, async () => (await json(`${file}.consume.json`)).receipts[0].state === 'committed');
    await expect(queue.remove(scope, id, true)).rejects.toThrow('fixture directory sync failed after rename');
    await expect(queue.terminalDequeuePending(scope, id, original)).resolves.toBe(true);

    const reopened = new QueuedPromptService(file);
    await expect(reopened.terminalDequeuePending(scope, id, original)).resolves.toBe(true);
    await expect(reopened.committedConsumption(scope)).resolves.toBe(id);
    await expect(reopened.terminalDequeuePending(scope, id, original)).resolves.toBe(false);
    const successor = { ...stable, operationExpiresAt: '2033-01-01T00:00:00Z' };
    await expect(reopened.putIfAbsent(scope, 'Replacement', [], { home: directory }, successor)).resolves.toMatchObject({ kind: 'conflict' });
    await reopened.retireConsumption(scope, id);
    await expect(reopened.putIfAbsent(scope, 'Replacement', [], { home: directory }, successor)).resolves.toMatchObject({ kind: 'inserted' });
    await expect(reopened.terminalDequeuePending(scope, id, original)).resolves.toBe(false);
    await expect(reopened.terminalDequeuePending(scope, id, { ...original, expiresAt: successor.operationExpiresAt })).resolves.toBe(true);
    await expect(reopened.hasQueuedPrompt(id)).resolves.toBe(true);
    expect((await reopened.list(scope))?.[0]).not.toHaveProperty('operationExpiresAt');

    const legacy = { id: 'legacy-prompt-epoch', operationKey: 'legacy-operation', davoRequestId: original.davoRequestId };
    await reopened.putIfAbsent(scope, 'Legacy work', [], { home: directory }, legacy);
    await expect(reopened.terminalDequeuePending(scope, legacy.id, { ...original, operationKey: legacy.operationKey })).resolves.toBe(true);
  });

  // a visible no-wire restoration is not durable until its directory sync succeeds
  it('republishes an already-visible unattempted row after failed sync', async () => {
    const directory = await tempDir('rac-queue-no-wire-');
    const file = join(directory, 'queue.json');
    const scope = 'agent:first';
    const queue = new QueuedPromptService(file);
    const row = (await queue.enqueue(scope, 'Never sent', [], undefined, {}, undefined, undefined, undefined, { unattempted: true }))!;
    await expect(queue.setUnattempted(scope, row.id, false)).resolves.toBe(true);
    // reject the parent sync whenever the exact restored row is already visible
    const restored = async () => (await json(file))[scope][0].unattempted === true;
    failSyncAfterRename(directory, restored);
    await expect(queue.setUnattempted(scope, row.id, true)).rejects.toThrow('fixture directory sync failed after rename');
    expect(await restored()).toBe(true);

    const reopened = new QueuedPromptService(file);
    failSyncAfterRename(directory, restored);
    await expect(reopened.setUnattempted(scope, row.id, true)).rejects.toThrow('fixture directory sync failed after rename');
    await expect(reopened.setUnattempted(scope, row.id, true)).resolves.toBe(true);
    await expect(reopened.proveUnattempted(scope)).resolves.toMatchObject({ rows: [{ id: row.id }] });
  });

  // both replaced files can reject during their parent-directory sync
  it.each(['queue', 'journal'] as const)('recovers the full row after a post-rename %s sync failure', async failedFile => {
    const directory = await tempDir('rac-queue-consumption-');
    const file = join(directory, 'queue.json');
    const journal = `${file}.consume.json`;
    const queue = new QueuedPromptService(file);
    const first = (await queue.enqueue('agent:first', 'Original prompt', [{ name: 'context.txt', data: 'YWJj' }]))!;
    const next = (await queue.enqueue('agent:first', 'Tail prompt'))!;
    const second = (await queue.enqueue('agent:second', 'Independent prompt'))!;
    const original = (await queue.next('agent:first'))!;
    failSyncAfterRename(directory, async () => failedFile === 'queue'
      ? (await json(file))['agent:first'][0].id === next.id
      : (await json(journal)).receipts[0].state === 'committed');
    await expect(queue.remove('agent:first', first.id, true)).rejects.toThrow('fixture directory sync failed after rename');
    expect((await json(file))['agent:first']).toMatchObject([{ id: next.id }]);
    expect((await json(journal)).receipts).toEqual([{ scope: 'agent:first', index: 0, state: failedFile === 'queue' ? 'pending' : 'committed', prompt: original }]);

    const reopened = new QueuedPromptService(file);
    // pending writes restore the exact row, while a visible commit retains the bytes only in the journal
    if (failedFile === 'queue') {
      await expect(reopened.next('agent:first')).resolves.toEqual(original);
      await expect(reopened.committedConsumption('agent:first')).resolves.toBeUndefined();
      await expect(reopened.list('agent:first')).resolves.toEqual([first, next]);
    } else {
      await expect(reopened.committedConsumption('agent:first')).resolves.toBe(first.id);
      await expect(reopened.list('agent:first')).resolves.toEqual([next]);
    }

    // a later independent commit must preserve the earlier unresolved owner's full receipt
    await expect(reopened.remove('agent:second', second.id, true)).resolves.toMatchObject({ id: second.id });
    expect((await json(journal)).receipts).toMatchObject(failedFile === 'queue'
      ? [{ scope: 'agent:second', state: 'committed', prompt: { id: second.id } }]
      : [{ scope: 'agent:first', state: 'committed', prompt: original }, { scope: 'agent:second', state: 'committed', prompt: { id: second.id } }]);
    const reopenedAgain = new QueuedPromptService(file);
    await expect(reopenedAgain.list('agent:second')).resolves.toEqual([]);
    await expect(reopenedAgain.committedConsumption('agent:second')).resolves.toBe(second.id);
    await expect(reopenedAgain.list('agent:first')).resolves.toEqual(failedFile === 'queue' ? [first, next] : [next]);
  });

  // a failed cleanup after native acknowledgment cannot restore a committed row
  it('never resurrects a consumed row after the journal cleanup rename', async () => {
    const directory = await tempDir('rac-queue-consumption-cleanup-');
    const file = join(directory, 'queue.json');
    const queue = new QueuedPromptService(file);
    const row = (await queue.enqueue('agent:first', 'Consumed prompt'))!;
    await expect(queue.remove('agent:first', row.id, true)).resolves.toMatchObject({ id: row.id });
    failSyncAfterRename(directory, async () => (await json(`${file}.consume.json`)).receipts.length === 0);
    await expect(queue.retireConsumption('agent:first', row.id)).rejects.toThrow('fixture directory sync failed after rename');
    const reopened = new QueuedPromptService(file);
    await expect(reopened.list('agent:first')).resolves.toEqual([]);
    await expect(reopened.committedConsumption('agent:first')).resolves.toBeUndefined();
    await expect(reopened.enqueue('agent:first', 'Later prompt')).resolves.toMatchObject({ text: 'Later prompt' });
    await expect(reopened.list('agent:first')).resolves.toMatchObject([{ text: 'Later prompt' }]);
  });
});
