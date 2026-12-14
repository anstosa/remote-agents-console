type DisplayedPrompt = { id: string; text: string; promptId?: string };
type DisplayedSubmission = { queue: readonly DisplayedPrompt[]; history: readonly DisplayedPrompt[]; transcript: readonly DisplayedPrompt[] };
type PendingSubmission = {
  text: string;
  attachments: boolean;
  structured: boolean;
  before: DisplayedSubmission;
  accepted: boolean;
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

  // bound missing presentation evidence without turning acceptance into a failed send
  constructor(private confirmationTimeoutMs = 60_000) {}

  // snapshot old rows before submitting so repeated text cannot acknowledge a new prompt
  begin(agentId: string, text: string, attachments: boolean, structured: boolean, complete: () => void, onUnconfirmed?: () => void) {
    const before = this.displayed.get(agentId) ?? { queue: [], history: [], transcript: [] };
    const pending: PendingSubmission = { text, attachments, structured, before, accepted: false, complete };
    this.pending.set(agentId, pending);
    return {
      // the server receipt may arrive after its queue or transcript has already rendered
      accept: (promptId?: string) => {
        // stale callbacks cannot alter a newer reservation
        if (this.pending.get(agentId) !== pending || pending.accepted) return;
        pending.accepted = true;
        pending.timer = setTimeout(() => {
          // navigation does not discard the accepted prompt's recovery path
          if (this.pending.get(agentId) !== pending) return;
          this.finish(agentId, pending);
          onUnconfirmed?.();
        }, this.confirmationTimeoutMs);
        pending.promptId = promptId;
        this.confirm(agentId);
      },
      // errors and non-prompt actions retain the caller's existing cleanup path
      cancel: () => {
        // do not remove a successor submission
        if (this.pending.get(agentId) === pending) {
          clearTimeout(pending.timer);
          this.pending.delete(agentId);
        }
      }
    };
  }

  // distinguish prompt submission from answer and steer reservations sharing the same ui lock
  active(agentId: string) { return this.pending.has(agentId); }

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
    // stale or unrelated reads cannot finish another submission
    if (!queued && !visible) return;
    this.finish(agentId, pending);
  }

  // settle the reservation exactly once and retire its global recovery timer
  private finish(agentId: string, pending: PendingSubmission) {
    this.pending.delete(agentId);
    clearTimeout(pending.timer);
    pending.complete();
  }
}
