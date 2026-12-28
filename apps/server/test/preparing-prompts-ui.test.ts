import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreparingPromptQueue } from '../../web/src/preparing-prompts.js';

// keep one storage instance across simulated composer reloads
function useStorage() {
  const entries = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    // look up the current persisted queue
    getItem: (key: string) => entries.get(key) ?? null,
    // commit a changed queue
    setItem: (key: string, value: string) => entries.set(key, value),
    // release the stored batch
    removeItem: (key: string) => entries.delete(key)
  });
}

// verify the interval before the server accepts queued prompts
describe('prompts queued while preparing an agent', () => {
  // isolate browser storage between tests
  afterEach(() => vi.unstubAllGlobals());

  // a remount may see the same prompt while its request is still outstanding
  it('sends a handed off batch once and keeps attachments with their prompt', async () => {
    useStorage();
    const queue = new PreparingPromptQueue();
    const file = new File(['context'], 'context.txt');
    const first = queue.enqueue('launch', 'First prompt', [file]);
    const second = queue.enqueue('launch', 'Second prompt', []);
    const third = queue.enqueue('agent', 'Third prompt', []);
    queue.handoff('launch', 'agent');
    expect(queue.list('launch')).toEqual([]);
    expect(queue.list('agent')).toEqual([first, second, third]);
    let accept!: (accepted: boolean) => void;
    const response = new Promise<boolean>(resolve => { /* hold the first receipt across remount */ accept = resolve; });
    const send = vi.fn().mockReturnValueOnce(response).mockResolvedValue(true);
    const pending = queue.flush('agent', send);
    expect(queue.flush('agent', send)).toBe(pending);
    await Promise.resolve();
    queue.update('agent', first.id, 'Edited during send');
    queue.remove('agent', first.id);
    queue.move('agent', first.id, 'later');
    queue.move('agent', second.id, 'earlier');
    expect(queue.list('agent')).toEqual([first, second, third]);
    expect(send.mock.calls).toEqual([[first]]);
    accept(true);
    await expect(pending).resolves.toBe(true);
    expect(send.mock.calls).toEqual([[first], [second], [third]]);
    expect(queue.hasAny()).toBe(false);
  });

  // retain a rejected head and never retry automatically after reload
  it('requires an explicit retry before continuing a paused batch', async () => {
    useStorage();
    const queue = new PreparingPromptQueue();
    const first = queue.enqueue('source', 'First prompt', []);
    const second = queue.enqueue('source', 'Second prompt', []);
    const third = queue.enqueue('source', 'Third prompt', []);
    const send = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue(true);
    await expect(queue.flush('source', send)).resolves.toBe(false);
    expect(send.mock.calls).toEqual([[first], [second]]);
    queue.handoff('source', 'replacement');

    const restored = new PreparingPromptQueue();
    expect(restored.paused('replacement')).toBe(true);
    expect(restored.list('replacement')).toEqual([second, third]);
    await expect(restored.flush('replacement', send)).resolves.toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    restored.retry('replacement');
    await expect(restored.flush('replacement', send)).resolves.toBe(true);
    expect(send.mock.calls).toEqual([[first], [second], [second], [third]]);
  });

  // another document must not bypass the original lifecycle reservation
  it('restores waiting text paused and preserves its order until explicit retry', async () => {
    useStorage();
    const original = new PreparingPromptQueue();
    const first = original.enqueue('agent', 'First prompt', []);
    const second = original.enqueue('agent', 'Second prompt', []);
    const recovered = new PreparingPromptQueue();
    const send = vi.fn().mockResolvedValue(true);
    expect(recovered.list('agent')).toEqual([first, second]);
    await expect(recovered.flush('agent', send)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
    recovered.retry('agent');
    await expect(recovered.flush('agent', send)).resolves.toBe(true);
    expect(send.mock.calls).toEqual([[first], [second]]);
  });

  // recover pending edits, order and cancellation after a document reload
  it('edits, moves and cancels waiting prompts while keeping the batch paused', async () => {
    useStorage();
    const queue = new PreparingPromptQueue();
    const file = new File(['context'], 'context.txt');
    const first = queue.enqueue('agent', 'First prompt', []);
    const second = queue.enqueue('agent', 'Second prompt', [file]);
    const third = queue.enqueue('agent', 'Third prompt', []);
    queue.pause('agent');

    queue.update('agent', first.id, 'Updated first prompt');
    queue.update('agent', second.id, 'Updated second prompt');
    const updatedFirst = { ...first, text: 'Updated first prompt' };
    const updatedSecond = { ...second, text: 'Updated second prompt' };
    expect(queue.list('agent')).toEqual([updatedFirst, updatedSecond, third]);
    expect(new PreparingPromptQueue().list('agent')).toEqual([updatedFirst, third]);

    queue.move('agent', first.id, 'earlier');
    queue.move('agent', third.id, 'later');
    expect(queue.list('agent')).toEqual([updatedFirst, updatedSecond, third]);
    queue.move('agent', third.id, 'earlier');
    queue.move('agent', first.id, 'later');
    expect(queue.list('agent')).toEqual([third, updatedFirst, updatedSecond]);
    expect(new PreparingPromptQueue().list('agent')).toEqual([third, updatedFirst]);

    queue.remove('agent', first.id);
    expect(queue.list('agent')).toEqual([third, updatedSecond]);
    expect(queue.paused('agent')).toBe(true);
    const restored = new PreparingPromptQueue();
    expect(restored.list('agent')).toEqual([third]);
    expect(restored.paused('agent')).toBe(true);

    const send = vi.fn().mockResolvedValue(true);
    await expect(queue.flush('agent', send)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
    queue.retry('agent');
    await expect(queue.flush('agent', send)).resolves.toBe(true);
    expect(send.mock.calls).toEqual([[third], [updatedSecond]]);
  });
});
