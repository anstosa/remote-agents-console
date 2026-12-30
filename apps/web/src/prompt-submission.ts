type DisplayedPrompt = { id: string; text: string; promptId?: string };
type DisplayedSubmission = { queue: readonly DisplayedPrompt[]; history: readonly DisplayedPrompt[]; transcript: readonly DisplayedPrompt[] };
type PendingSubmission = {
  text: string;
  attachments: boolean;
  structured: boolean;
  before: DisplayedSubmission;
  accepted: boolean;
  removed: Set<string>;
  promptId?: string;
  complete: () => void;
  timer?: ReturnType<typeof setTimeout>;
};

// tolerate transport whitespace and staged file references without matching unrelated prose
const matchesSubmission = (shown: string, pending: PendingSubmission) => {
  const text = pending.text.trim();
  // attachment references follow the original prompt rather than replacing it
  if (pending.attachments) {
    const marker = shown.lastIndexOf('Attached files:\n');
    return marker >= 0 && shown.slice(0, marker).trim() === text && shown.slice(marker + 'Attached files:\n'.length).trim().startsWith('@');
  }
  return shown.trim() === text;
};

// keep acceptance separate from evidence committed by the owning react surfaces
export class PromptSubmissionTracker {
  private displayed = new Map<string, DisplayedSubmission>();
  private pending = new Map<string, PendingSubmission>();
  private listeners = new Map<string, Set<() => void>>();

  // bound missing presentation evidence without turning acceptance into a failed send
  constructor(private confirmationTimeoutMs = 60_000) {}

  // snapshot old rows before submitting so repeated text cannot acknowledge a new prompt
  begin(agentId: string, text: string, attachments: boolean, structured: boolean, complete: () => void, onUnconfirmed?: () => void) {
    const before = this.displayed.get(agentId) ?? { queue: [], history: [], transcript: [] };
    const pending: PendingSubmission = { text, attachments, structured, before, accepted: false, removed: new Set(), complete };
    this.pending.set(agentId, pending);
    return {
      // the server receipt may arrive after its queue or transcript has already rendered
      accept: (promptId?: string, queueOnly = false) => {
        // stale callbacks cannot alter a newer reservation
        if (this.pending.get(agentId) !== pending || pending.accepted) return;
        pending.accepted = true;
        pending.promptId = promptId;
        // durable control receipts and earlier explicit removals survive queue consumption
        if (promptId !== undefined && (queueOnly || pending.removed.has(promptId))) {
          this.finish(agentId, pending);
          return;
        }
        pending.timer = setTimeout(() => {
          // navigation does not discard the accepted prompt's recovery path
          if (this.pending.get(agentId) !== pending) return;
          this.finish(agentId, pending);
          onUnconfirmed?.();
        }, this.confirmationTimeoutMs);
        this.confirm(agentId);
        this.notify(agentId);
      },
      // errors and non-prompt actions retain the caller's existing cleanup path
      cancel: () => {
        // do not remove a successor submission
        if (this.pending.get(agentId) === pending) {
          clearTimeout(pending.timer);
          this.pending.delete(agentId);
          this.notify(agentId);
        }
      }
    };
  }

  // distinguish prompt submission from answer and steer reservations sharing the same ui lock
  active(agentId: string) { return this.pending.has(agentId); }

  // permit queue management and older answers only after ordinary structured acceptance
  awaitingTranscript(agentId: string) {
    const pending = this.pending.get(agentId);
    return pending?.accepted === true && pending.structured;
  }

  // keep admission controls current even when presentation reads fail
  subscribe(agentId: string, listener: () => void) {
    const listeners = this.listeners.get(agentId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(agentId, listeners);
    // retire subscribers when their composer unmounts
    return () => {
      listeners.delete(listener);
      // empty agents retain no listener registry
      if (listeners.size === 0) this.listeners.delete(agentId);
    };
  }

  // explicit queue removal ends only the accepted submission with that exact receipt
  remove(agentId: string, promptId: string) {
    const pending = this.pending.get(agentId);
    // explicit removal may commit before the submission response arrives
    if (pending === undefined) return;
    pending.removed.add(promptId);
    // disappearing reads alone cannot prove cancellation rather than dispatch
    if (!pending.accepted || pending.promptId !== promptId) return;
    this.finish(agentId, pending);
  }

  // publish acceptance and completion independently of network refreshes
  private notify(agentId: string) {
    this.listeners.get(agentId)?.forEach(listener => listener());
  }

  // publish only after the queue count or corresponding history rows have committed
  observe(agentId: string, surface: keyof DisplayedSubmission, prompts: readonly DisplayedPrompt[]) {
    const previous = this.displayed.get(agentId) ?? { queue: [], history: [], transcript: [] };
    // do not retain rich answer payloads or unrelated transcript metadata
    const shown = prompts.map(({ id, text, promptId }) => ({ id, text, promptId }));
    this.displayed.set(agentId, { ...previous, [surface]: shown });
    this.confirm(agentId);
  }

  // release only this accepted prompt when one eligible surface proves its arrival
  private confirm(agentId: string) {
    const pending = this.pending.get(agentId);
    const displayed = this.displayed.get(agentId);
    // an http success alone is never presentation evidence
    if (pending === undefined || !pending.accepted || displayed === undefined) return;
    // prefer exact receipt identities over text when the server supplies them
    const queued = displayed.queue.some(prompt => pending.promptId === undefined
      ? !pending.before.queue.some(previous => previous.id === prompt.id) && prompt.text.trim() === pending.text.trim()
      : prompt.id === pending.promptId);
    const history = pending.structured ? displayed.transcript : displayed.history;
    const before = pending.structured ? pending.before.transcript : pending.before.history;
    const visible = history.some(prompt => pending.promptId !== undefined
      ? prompt.promptId === pending.promptId
      : !before.some(previous => previous.id === prompt.id) && matchesSubmission(prompt.text, pending));
    // structured chat must render the prompt before queue acceptance can release loading
    if (!visible && (pending.structured || !queued)) return;
    this.finish(agentId, pending);
  }

  // settle the reservation exactly once and retire its global recovery timer
  private finish(agentId: string, pending: PendingSubmission) {
    this.pending.delete(agentId);
    clearTimeout(pending.timer);
    pending.complete();
    this.notify(agentId);
  }
}
