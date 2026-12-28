type StoredPrompt = { id: string; text: string; createdAt: string };
type PreparingPrompt = StoredPrompt & { files: File[] };

const storagePrefix = 'remote-agent-console:preparing-prompts:';
const emptyQueue: readonly PreparingPrompt[] = [];

// restore only complete text prompts from browser storage
function restore(id: string): { queue: readonly PreparingPrompt[]; paused: boolean } {
  try {
    const stored = JSON.parse(localStorage.getItem(storagePrefix + id) ?? 'null') as { items?: unknown } | null;
    // ignore a missing or invalid queue
    if (!Array.isArray(stored?.items)) return { queue: emptyQueue, paused: false };
    const queue = stored.items.flatMap((row: unknown) => {
      // require the fields used for display and submission
      if (typeof row !== 'object' || row === null) return [];
      const { id, text, createdAt } = row as Partial<StoredPrompt>;
      return typeof id === 'string' && typeof text === 'string' && text.trim() && typeof createdAt === 'string'
        ? [{ id, text, createdAt, files: [] }]
        : [];
    });
    // restored work needs a deliberate retry in this document
    return { queue, paused: queue.length > 0 };
  } catch { return { queue: emptyQueue, paused: false }; }
}

// keep one queue across composer remounts while the destination changes
export class PreparingPromptQueue {
  private readonly queues = new Map<string, readonly PreparingPrompt[]>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly flushes = new Map<string, Promise<boolean>>();
  private readonly waitingForRetry = new Set<string>();
  private readonly sending = new Map<string, string>();

  // retain a stable snapshot for each composer
  list(id: string): readonly PreparingPrompt[] {
    const current = this.queues.get(id);
    // load each scope once for this document
    if (current !== undefined) return current;
    const { queue, paused } = restore(id);
    // a known failure still needs an explicit retry after reload
    if (paused && queue.length > 0) this.waitingForRetry.add(id);
    this.queues.set(id, queue);
    return queue;
  }

  // publish only updates to the subscribed composer
  subscribe(id: string, listener: () => void): () => void {
    const listeners = this.listeners.get(id) ?? new Set();
    listeners.add(listener);
    this.listeners.set(id, listeners);
    return () => {
      // prune subscriptions when a composer unmounts
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(id);
    };
  }

  // keep unsent work protected even when its composer is hidden
  hasAny(): boolean {
    return Array.from(this.queues.values()).some(queue => queue.length > 0);
  }

  // isolate a submission that may have reached the server already
  isSending(id: string, itemId: string): boolean {
    return this.sending.get(itemId) === id;
  }

  // expose whether waiting prompts need a deliberate retry
  paused(id: string): boolean {
    this.list(id);
    return this.waitingForRetry.has(id);
  }

  // stop delivery after an uncertain result
  pause(id: string): void {
    const queue = this.list(id);
    // an empty or already paused queue needs no update
    if (queue.length === 0 || this.waitingForRetry.has(id)) return;
    this.waitingForRetry.add(id);
    this.write(id, [...queue]);
    this.publish(id);
  }

  // let the owner resume delivery from the preserved head
  retry(id: string): void {
    const queue = this.list(id);
    // publish only a changed retry state
    if (!this.waitingForRetry.delete(id)) return;
    this.write(id, [...queue]);
    this.publish(id);
  }

  // capture the draft and its files as one queue entry
  enqueue(id: string, text: string, files: File[]): PreparingPrompt {
    const item = { id: crypto.randomUUID(), text, files: [...files], createdAt: new Date().toISOString() };
    this.write(id, [...this.list(id), item]);
    this.publish(id);
    return item;
  }

  // edit a waiting entry while preserving its files and position
  update(id: string, itemId: string, text: string): void {
    // an in-flight entry belongs to its outstanding request
    if (this.isSending(id, itemId)) return;
    this.write(id, this.list(id).map(item => item.id === itemId ? { ...item, text } : item));
    this.publish(id);
  }

  // remove an entry the operator canceled before it was sent
  remove(id: string, itemId: string): void {
    // avoid a false cancellation while the response is pending
    if (this.isSending(id, itemId)) return;
    this.write(id, this.list(id).filter(item => item.id !== itemId));
    this.publish(id);
  }

  // reorder two adjacent waiting entries
  move(id: string, itemId: string, direction: 'earlier' | 'later'): void {
    const next = [...this.list(id)];
    const index = next.findIndex(item => item.id === itemId);
    const target = index + (direction === 'earlier' ? -1 : 1);
    // leave the in-flight head and queue bounds intact
    if (index < 0 || target < 0 || target >= next.length || this.isSending(id, itemId) || this.isSending(id, next[target]!.id)) return;
    [next[index], next[target]] = [next[target]!, next[index]!];
    this.write(id, next);
    this.publish(id);
  }

  // move waiting prompts to the confirmed replacement before notifying either composer
  handoff(from: string, to: string): void {
    // never copy a queue onto itself
    if (from === to) return;
    const waiting = this.list(from);
    // leave unrelated dashboard updates free of storage writes
    if (waiting.length === 0) return;
    const destination = this.list(to);
    // a rejected or uncertain prompt still needs operator input after a handoff
    if (this.waitingForRetry.delete(from)) this.waitingForRetry.add(to);
    for (const item of waiting) {
      // acknowledge an in-flight request at its new queue owner
      if (this.isSending(from, item.id)) this.sending.set(item.id, to);
    }
    this.write(to, [...waiting, ...destination]);
    this.write(from, emptyQueue);
    this.publish(from);
    this.publish(to);
  }

  // send in order and keep every entry without a positive receipt
  flush(id: string, send: (item: PreparingPrompt) => Promise<boolean>): Promise<boolean> {
    const current = this.flushes.get(id);
    // remounts share the existing request chain
    if (current !== undefined) return current;
    const run = Promise.resolve().then(async () => {
      // allow new entries behind the head while delivery is in progress
      for (let item = this.list(id)[0]; item !== undefined; item = this.list(id)[0]) {
        // wait for explicit retry or an outstanding receipt after handoff
        if (this.paused(id) || this.sending.has(item.id)) return false;
        this.sending.set(item.id, id);
        this.persist(id, this.list(id));
        let accepted = false;
        try { accepted = await send(item); } catch { /* retain the unsuccessful entry */ }
        const owner = this.sending.get(item.id) ?? id;
        this.sending.delete(item.id);
        // only an accepted submission may leave the queue
        if (accepted) this.remove(owner, item.id);
        else this.pause(owner);
        // leave the remaining batch for the new owner after a handoff
        if (!accepted || owner !== id) return accepted;
      }
      return true;
    }).finally(() => {
      // release the flush after its final receipt settles
      this.flushes.delete(id);
    });
    this.flushes.set(id, run);
    return run;
  }

  // replace the snapshot before persisting it
  private write(id: string, queue: readonly PreparingPrompt[]): void {
    // do not carry a paused state into a new batch
    if (queue.length === 0) this.waitingForRetry.delete(id);
    this.queues.set(id, queue);
    this.persist(id, queue);
  }

  // persist complete text prompts for recovery
  private persist(id: string, queue: readonly PreparingPrompt[]): void {
    try {
      const items = queue.flatMap(({ id, text, createdAt, files }) => files.length === 0 ? [{ id, text, createdAt }] : []);
      // release storage when no complete text prompts are available
      if (items.length === 0) localStorage.removeItem(storagePrefix + id);
      else localStorage.setItem(storagePrefix + id, JSON.stringify({ items }));
    } catch { /* browser storage is optional */ }
  }

  // refresh the rendered queue after its snapshot changes
  private publish(id: string): void {
    this.listeners.get(id)?.forEach(listener => listener());
  }
}

export const preparingPrompts = new PreparingPromptQueue();
