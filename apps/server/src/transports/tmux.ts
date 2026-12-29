import { pendingOmxRendererRecord } from '../adapters/omx-questions.js';
import { paneTmuxSession } from '../domain/models.js';
import { terminalReceiptMatches } from '../launch/terminal-policy.js';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import type { DiscoveryService } from '../discovery/service.js';
import type { TmuxAdapter } from '../tmux/adapter.js';
import { rendererChoiceKeys } from '../adapters/omx-renderer.js';
import { codexLatestWriterResponse } from '../adapters/codex-conversations.js';
import { claudeLatestResponse } from '../adapters/claude-conversations.js';
import { codexCollapsedPasteLabel, codexOutputFromCapture, codexOutputStartRow, failedTurnFromCapture, lastPromptFromHistory, latestCompletedAssistantTurn, queueReadyPrompt } from '../adapters/codex-turns.js';
import { claudeTerminalTail, styledTerminalTail, type TerminalPreview } from '../adapters/terminal-preview.js';
import { adapterFor } from '../adapters/registry.js';
import { codexFamily, type Adapter, type AgentKind, type CompletionBaseline, type CompletionEvent, type PaneSnapshot, type Submission, type SubmissionDraftState, type SubmissionMode, type TmuxKey } from '../adapters/types.js';
import type { Agent } from '../domain/models.js';
import type { PromptHistoryEntry } from '../prompt-history/service.js';
import { agentAttentionState } from '../notifications.js';
import { removeStagedAttachments, stagePromptAttachments, withAttachedFiles, type AttachmentStagingWorkspace } from '../prompts/attachments.js';
import { promptScope } from '../prompts/queue.js';
import type { ResetBoundary, ResetBoundaryStore } from '../prompts/reset-boundaries.js';
import { validPrompt, type PromptAttachment } from '../prompts/validation.js';
import { expandCommand } from '../launch/service.js';
import type { AgentWaiter } from '../launch/wait.js';
import { configuredWorktreeForWorkspace } from '../workspaces/resolver.js';
import { updateAdvisorLabel, updateAdvisorPendingLabel } from '../update-advisor.js';
import { isFullGitSha } from '../git/revision.js';
import { screensaverPreviewMode, type ScreensaverPreviewMode } from '../screensaver/identity.js';
import { NativeQuestionAdmissionError } from '../agent-compatibility/service.js';
import { NativeStructuredLaunchError } from './native-launch-error.js';
import { launchOwnerCurrent, type AgentTransport, type ConversationTarget, type Gate, type InterruptOutcome, type LaunchOutcome, type LaunchOwnership, type QuestionAnswer, type RenameOutcome, type SwitchOutcome, type TurnEvent } from './transport.js';

export const answerCaptureGraceMs = 10_000;
// preserve prompts through reset startup but do not strand them behind a dead pane
const conversationResetGraceMs = 10_000;
// a queued submit key can be swallowed when it races an unrendered composer
// wait briefly for a stable draft and retain the queue item if rendering fails
const composerRenderAttempts = 40;
const composerRenderPollMs = 50;
const composerRenderStableMs = 100;
// recover slow native submission without keeping failed queues in flight indefinitely
const submissionAcceptGraceMs = 4_000;
// cover control and fallback timeouts, initial cooldown and one fresh probe
const submissionInventoryGraceMs = 18_000;
// space retries by elapsed time even when terminal captures are slow
const submissionRetryDelaysMs = [300, 400, 800, 1_000, 1_000] as const;
const updateAdvisorComposerAttempts = 100;
const updateAdvisorReadyStableMs = 500;
const updateAdvisorStartAttempts = 50;
const updateAdvisorPollMs = 100;
// normalize terminal-wrapped prompts
const normalizedPrompt = (value: string) => value.replace(/\s+/gu, ' ').trim();
// normalize one styled terminal snapshot
const normalizedTerminalText = (value: string) => normalizedPrompt(value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, ''));
// show the newest pane rows from the current interaction without drafts or footer chrome
export function codexPaneOutputPreview(capture: string, rows: number): TerminalPreview | undefined {
  const output = codexOutputFromCapture(capture);
  // ambiguous scrollback must not become another turn's preview
  if (output === undefined) return undefined;
  return styledTerminalTail(output, rows, true, codexOutputStartRow(output));
}

// the console never composes submission through an unknown kind
export type AdapterView = Pick<Adapter, 'stateSource' | 'submission' | 'turns' | 'questions' | 'completion' | 'managedPromptLifecycleV1' | 'newConversation' | 'conversations'>;
// an Adapter that announces its own Attention state (rather than the console
// inferring it from the title): it must report `working` before a prompt counts
// as complete, and fires no Stop hook on an interrupt, so the console writes
// `finished` itself.
export const reportsOwnState = (adapter: AdapterView) => adapter.stateSource !== 'title';
export type TmuxTarget = NonNullable<Awaited<ReturnType<DiscoveryService['target']>>> & { processId?: number; launchOwnership?: LaunchOwnership };
// bind destructive restart to this target and its resolved conversation
export type RestartPaneTarget = TmuxTarget & { conversation?: string };
// distinguish an unavailable observation from proof of a different native target
type SubmissionTargetObservation = TmuxTarget | 'missing' | 'replaced';
type SubmissionRecovery = { gaps: number; recipient?: string };
type SubmissionWait = { until: number; inventoryUntil?: number };
// bound discovery normally, with a separate cap for one eligible inventory probe
const beforeSubmitWait = (ms: number): SubmissionWait => {
  const now = Date.now();
  return { until: now + ms, inventoryUntil: now + submissionInventoryGraceMs };
};
// retain a failed native draft until clearing succeeds or ownership is lost
export type FailedDraft = { agentId: string; target: TmuxTarget; prompt: string; submission: Adapter['submission']; recovery?: SubmissionRecovery };
// the pane marks a Turn's completion is read past: the last completed turn on screen and the rollout position
export type TurnMark = { baselineCompletion?: string; rolloutBaseline?: CompletionBaseline };
// what the Turn feed is watching: the prompt it waits on, whether it was seen starting, and its marks
export type TurnWatch = TurnMark & { state?: 'awaiting-start' | 'working' | 'awaiting-answer' | 'halted'; historyPrompt?: string };
export type TmuxTurnEvent = Exclude<TurnEvent, { type: 'started' }> | { type: 'started'; mark: TurnMark };
// how one delivery ended: refused before anything reached the pane, held with the queue (keeping
// a draft to clear; `intended` once the send intent was recorded), or submitted. An `instant`
// prompt completes without a Turn; `reset` is a new-conversation command whose boundary now
// holds the queue until the pane settles.
export type Delivery = { status: 'refused' } | { status: 'held'; failedDraft?: FailedDraft; intended?: true } | { status: 'submitted'; instant: boolean; prompt: string; rolloutBaseline?: CompletionBaseline; reset?: true };
// the pane facts a send intent is recorded with, just before the submit keys
export type SendIntent = { kind: AgentKind; prompt: string; baseline?: CompletionBaseline; socketFingerprint: string; socketPath: string; paneId: string; processId?: number; sentAt: string };
// `intent` records the send once the draft is proven and before any key; an `arm` it returns is
// sent in the same tmux batch as the keys
export type DeliveryOptions = { discovered?: TmuxTarget; submission?: 'queue' | 'enter' | 'confirmed-enter'; durable?: boolean; resetAt?: number; queuedPromptId?: string; launchOwnership?: LaunchOwnership; intent?: (send: SendIntent) => Promise<{ arm?: string }>; observeDelivery?: (agent: Agent) => void };
// classify recovered answers without lending notification hints to newer turns
export type RecoveredAnswer = 'pending' | 'settled' | { entryId: string; text: string; correlation: 'exact' | 'heuristic'; quietCurrent?: () => boolean };
// what the queue policy lends the Transport: its per-Agent input reservation, taken by every
// delivery, and word that a reset boundary was restored after a console restart, with the reset
// command it had already delivered (which leaves the queue)
export type PolicyHooks = { begin(agentId: string): (() => void) | undefined; version(agentId: string): number; busy(agentId: string): boolean; restored(scope: string, deliveredPromptId?: string): Promise<void> };
// keep reset readiness and its first-turn boundary separate from model completion
type ConversationReset = ResetBoundary & { observed: PaneSnapshot[]; state: 'pending' | 'ready' | 'expired' };
// share the adapter's reset and readiness snapshot shape
export const paneSnapshot = (agent: Agent): PaneSnapshot => ({ title: agent.title, attention: agentAttentionState(agent), ...(agent.conversationId === undefined ? {} : { conversationId: agent.conversationId }) });


/**
 * Launch a tmux Agent and return it: `start` opens its pane, and the new Agent is the first one
 * outside `before` that `matches`, waited for as its CLI starts.
 */
export async function launchTmuxAgent(waitForAgent: AgentWaiter, before: Set<string>, matches: (agent: Agent) => boolean, start: () => Promise<boolean>): Promise<LaunchOutcome> {
  try {
    // map only the actionable trust refusal into the launch contract
    if (!await start()) return { failure: 'refused' };
  } catch (error) {
    // retain exact staged recovery identities without claiming the agent started
    if (error instanceof NativeStructuredLaunchError) return { failure: 'refused', error: error.reason, ...(error.agentId === undefined ? {} : { agentId: error.agentId }) };
    // preserve every unrelated launch failure for its owning boundary
    if (!(error instanceof NativeQuestionAdmissionError) || error.reason !== 'omx_hook_trust_required') throw error;
    return { failure: 'refused', error: 'omx_hook_trust_required' };
  }
  const agent = await waitForAgent(before, matches);
  // retain the replacement fact without claiming a failed process is ready
  if (agent?.structured?.lifecycle === 'failed') return { failure: 'refused', agentId: agent.id, error: 'The replacement Agent could not start safely. Open its log for details.' };
  return agent === undefined ? { failure: 'timed-out' } : { agent };
}

/**
 * The tmux Transport (ADR 0015): drives an Agent's TUI by pasting and pressing keys in its pane,
 * and reads its Turns back from captures and the CLI's rollout. It owns everything pane-shaped
 * about delivery: draft checks, rollout baselines, the reset boundaries of `/clear` and `/new`,
 * and recovering an answer from the pane after a console restart.
 */
export class TmuxTransport implements AgentTransport {
  // retain the reset instant until the first real prompt anchors its fresh rollout
  private readonly conversationResets = new Map<string, ConversationReset>();
  // hydrate each scope once before input or observation can race its durable boundary
  private readonly restoredResets = new Map<string, Promise<void>>();
  private readonly openedQueuedQuestions = new Set<string>();

  // reset boundaries survive a console restart in `resets`; without it there is no durable
  // queue, so nothing is held behind a reset and delivery is best-effort
  constructor(private readonly discovery: DiscoveryService, private readonly tmux: TmuxAdapter, private readonly policy: PolicyHooks, private readonly resets?: ResetBoundaryStore, private readonly resolveAdapter: (kind: AgentKind) => AdapterView | undefined = adapterFor, private readonly teardownFor: (kind: AgentKind) => string | undefined = () => undefined, private readonly attachmentStaging?: AttachmentStagingWorkspace, private readonly restart?: (agentId: string, to: ConversationTarget) => Promise<SwitchOutcome>) {}

  // A pane's CLI cannot switch Conversation in place: the switch closes it and launches the kind
  // resuming the Conversation, under the queue's restart reservation and hand-over (in `app.ts`)
  async switchConversation(agentId: string, to: ConversationTarget): Promise<SwitchOutcome> {
    return await this.restart?.(agentId, to) ?? { status: 'unavailable', error: 'The agent cannot switch conversations.' };
  }

  async target(agentId: string, force = false): Promise<TmuxTarget | undefined> {
    return await this.discovery.target(agentId, force);
  }

  // a retired generation cannot fall back to the unmarked legacy input route
  private terminalReceiptInvalid(target: TmuxTarget): boolean {
    return target.terminalGeneration !== undefined && target.terminalInput?.generation !== target.terminalGeneration;
  }

  // check the receipt captured with the original target after tmux prepares input
  private terminalGuard(expected: TmuxTarget): (() => Promise<boolean>) | undefined {
    // guard delayed input too when a refresh has already disproved this receipt
    if (this.terminalReceiptInvalid(expected)) return async () => false;
    const receipt = expected.terminalInput;
    const ownership = expected.launchOwnership;
    // unaffected adapters retain their established input path
    if (receipt === undefined && ownership === undefined) return undefined;
    return async () => (receipt === undefined || await this.discovery.terminalInputCurrent(expected.socket, receipt))
      && await launchOwnerCurrent(ownership);
  }

  // match only a receipt for this terminal owner before staging or mutating input
  private async launchTargetCurrent(target: TmuxTarget, ownership?: LaunchOwnership): Promise<boolean> {
    const pane = ownership?.pane;
    return ownership === undefined || pane !== undefined && pane.paneId === target.agent.pane.paneId
      && pane.socket.fingerprint === target.socket.fingerprint && pane.socket.path === target.socket.path
      && ownership.matches(target.agent) && await launchOwnerCurrent(ownership);
  }

  // managed terminal pastes must still target their admitted native process
  private async pasteInput(target: TmuxTarget, buffer: string, text: string, expected = target, pane = target.agent.pane.paneId): Promise<boolean> {
    const authorize = this.terminalGuard(expected);
    // a separate host pane has no authority from the agent's receipt
    if (this.terminalReceiptInvalid(expected) || authorize !== undefined && pane !== expected.agent.pane.paneId) return false;
    const launchPane = expected.launchOwnership?.pane;
    // preserve existing adapter callers when no launch receipt applies
    if (launchPane !== undefined) return await this.tmux.pastePrompt(target.socket, pane, buffer, text, authorize, launchPane);
    return authorize === undefined ? await this.tmux.pastePrompt(target.socket, pane, buffer, text)
      : await this.tmux.pastePrompt(target.socket, pane, buffer, text, authorize);
  }

  // revalidate managed terminal input at each individual key mutation
  private async sendInput(target: TmuxTarget, keys: readonly TmuxKey[], expected = target, pane = target.agent.pane.paneId): Promise<boolean> {
    const authorize = this.terminalGuard(expected);
    // the launch receipt grants no control of a popup's separate pane
    if (this.terminalReceiptInvalid(expected) || authorize !== undefined && pane !== expected.agent.pane.paneId) return false;
    const launchPane = expected.launchOwnership?.pane;
    return authorize === undefined ? await this.tmux.sendKeys(target.socket, pane, keys)
      : await this.tmux.sendKeys(target.socket, pane, keys, { authorize, ...(launchPane === undefined ? {} : { launchPane }) });
  }

  // Paste and submit a new-conversation reset command (`/clear`, `/new`) through the
  // Adapter's own submission path, without the history and completion tracking a real
  // prompt gets. The Run primitive drives the settle polling itself over the Adapter's
  // `newConversation.settled` rule (Scheduled prompts); this call only lands the command.
  async newConversation(agentId: string, command?: string): Promise<boolean> {
    const first = await this.discovery.target(agentId);
    // keep manual-only codex panes free of automated reset input
    if (first === undefined || first.agent.manualInputOnly === true) return false;
    const adapter = this.resolveAdapter(first.agent.kind);
    const reset = command ?? adapter?.newConversation?.command;
    if (adapter === undefined || reset === undefined) return false;
    const composed = adapter.submission.prepare(reset, 'prompt');
    const buffer = `rac-${randomBytes(18).toString('base64url')}`;
    // paste only into the original admitted recipient
    if (!await this.pasteInput(first, buffer, composed.text)) return false;
    // re-read so the submit keys reflect send-time state and the pane is still the same one
    const submitTarget = await this.discovery.target(agentId, true);
    if (submitTarget === undefined || submitTarget.socket.fingerprint !== first.socket.fingerprint || submitTarget.agent.pane.paneId !== first.agent.pane.paneId) return false;
    // an idle pane takes the Adapter's idle keys (Codex submits `/new` with Enter, not Tab)
    const keys = agentAttentionState(submitTarget.agent) === 'finished' ? composed.idleKeys ?? composed.keys : composed.keys;
    const submitted = await this.sendInput(submitTarget, keys, first);
    // clear stale prose questions after delivery
    if (submitted) this.discovery.invalidateMessageQuestion?.(agentId);
    return submitted;
  }

  // Name the current Conversation with the CLI's own rename command: paste it and press its keys
  // under the Agent's input reservation. `again` presses the keys once more for a paste that
  // landed while its Enter did not.
  async rename(agentId: string, name: string, again = false, ownership?: LaunchOwnership): Promise<RenameOutcome> {
    const observed = await this.discovery.target(agentId);
    // bind both the paste and any retried keys to the original launch
    if (observed === undefined || !await this.launchTargetCurrent(observed, ownership)) return 'unavailable';
    const target = ownership === undefined ? observed : { ...observed, launchOwnership: ownership };
    const rename = target === undefined ? undefined : this.resolveAdapter(target.agent.kind)?.conversations?.rename?.(name);
    // names in retiring panes can still be changed through their native terminal
    if (target === undefined || rename === undefined || target.agent.manualInputOnly === true) return 'unavailable';
    // hold the agent's lifecycle mutation lock across the paste so a concurrent restart/switch
    // cannot close the pane mid-delivery (and so it, in turn, defers to this rename), exactly as
    // prompt submission does; a live restart reservation refuses the rename
    const release = this.policy.begin(agentId);
    if (release === undefined) return 'busy';
    try {
      // retry and submit cannot send keys into a successor to the pasted draft
      if (!again && !await this.pasteInput(target, `rac-${randomBytes(18).toString('base64url')}`, rename.text)) return 'unsent';
      return await this.sendInput(target, rename.keys) ? 'sent' : 'stuck';
    } finally { release(); }
  }

  // press the Adapter's submit keys again for a prompt pasted into an idle composer
  async resubmit(target: TmuxTarget, prompt: string, ownership?: LaunchOwnership): Promise<void> {
    // no automated keys after a pane is retired from managed delivery
    if (target.agent.manualInputOnly === true || !await this.launchTargetCurrent(target, ownership)) return;
    const submission = this.resolveAdapter(target.agent.kind)?.submission;
    const release = submission === undefined ? undefined : this.policy.begin(target.agent.id);
    if (submission === undefined || release === undefined) return;
    const composed = submission.prepare(prompt, 'prompt');
    try { await this.sendInput(target, composed.idleKeys ?? composed.keys, ownership === undefined ? target : { ...target, launchOwnership: ownership }).catch(() => false); }
    finally { release(); }
  }

  async capture(target: TmuxTarget): Promise<string | undefined> {
    return await this.tmux.capture(target.socket, target.agent.pane.paneId).catch(() => undefined);
  }

  // leave a pane mode (a picker or copy mode) the Agent's pane is in
  async exitPaneMode(agentId: string): Promise<boolean | undefined> {
    const target = await this.discovery.target(agentId);
    return target === undefined ? undefined : await this.tmux.exitPaneMode(target.socket, target.agent.pane.paneId);
  }

  // hand an interactive Review run's Agent back to its Worktree by dropping its run mark
  async unmarkReviewRun(agentId: string, ownership?: LaunchOwnership): Promise<boolean> {
    const target = await this.discovery.target(agentId);
    // handing back a review cannot clear a replacement's metadata
    if (target === undefined || !await this.launchTargetCurrent(target, ownership)) return false;
    return ownership?.pane === undefined ? await this.tmux.unmarkReviewRun(target.socket, target.agent.pane.paneId)
      : await this.tmux.unmarkReviewRun(target.socket, target.agent.pane.paneId, ownership.pane);
  }

  // mark one advisor reusable only after its initial prompt is scheduled
  async markUpdateAdvisorReady(agentId: string, targetSha: string, ownership?: LaunchOwnership): Promise<boolean> {
    // require one server-owned target and live advisor pane
    if (!isFullGitSha(targetSha)) return false;
    const target = await this.discovery.target(agentId);
    // a ready mark belongs to the same live process that accepted the prompt
    if (target === undefined || target.agent.displayLabel !== updateAdvisorPendingLabel(targetSha) || !await this.launchTargetCurrent(target, ownership)) return false;
    const label = updateAdvisorLabel(targetSha);
    return ownership?.pane === undefined ? await this.tmux.label(target.socket, target.agent.pane.paneId, label)
      : await this.tmux.label(target.socket, target.agent.pane.paneId, label, ownership.pane, () => launchOwnerCurrent(ownership));
  }

  // Whether the Agent's reset boundary holds its queue, restoring a durable one first. `retry`
  // makes an expired boundary pending again for new input (answering as it stood before), and
  // `settle` checks whether a pending one settled into a ready pane (`anchored`) or expired.
  async gate(agentId: string, step?: 'retry' | 'settle'): Promise<Gate> {
    const scope = promptScope(agentId);
    await this.restoreReset(scope, agentId);
    const reset = this.conversationResets.get(scope);
    if (reset === undefined) return 'none';
    if (reset.agentId !== agentId) return 'foreign';
    if (step === 'settle') {
      const settled = await this.settleReset(agentId, scope);
      return settled === 'ready' ? 'anchored' : settled;
    }
    const gate = reset.state === 'pending' ? 'pending' : 'anchored';
    if (step === 'retry' && reset.state === 'expired') reset.state = 'pending';
    return gate;
  }

  // whether a pending reset holds the Agent's queue, as last restored or read by `gate`
  held(agentId: string): boolean {
    return this.conversationResets.get(promptScope(agentId))?.state === 'pending';
  }

  async forget(scope: string): Promise<void> {
    await this.resets?.clear(scope);
    for (const state of [this.conversationResets, this.restoredResets]) state.delete(scope);
  }

  // The Turn feed, polled: while the Agent works the Turn has `started` (with the marks its
  // completion is read past, captured unless `turn` already has them); once it is idle the Turn
  // has `settled` with its answer, `failed` or been `aborted`, or nothing is known yet.
  async observe(agent: Pick<Agent, 'id' | 'kind' | 'attention'>, turn: TurnWatch): Promise<TmuxTurnEvent | undefined> {
    if (agentAttentionState(agent) !== 'finished') return { type: 'started', mark: await this.mark(agent, turn) };
    return await this.settled(agent.id, turn);
  }

  // the marks a Turn's completion is read past, keeping any already taken
  async mark(agent: Pick<Agent, 'id' | 'kind'>, have: TurnMark = {}): Promise<TurnMark> {
    const baselineCompletion = have.baselineCompletion ?? await this.completionSignature(agent.id);
    // keep the pre-submit baseline a sent prompt already carries; capturing it now
    // would sit past this turn's own `task_started` and miss a fast completion
    const rolloutBaseline = have.rolloutBaseline ?? await this.captureRolloutBaseline(agent.id, this.resolveAdapter(agent.kind));
    return { ...(baselineCompletion === undefined ? {} : { baselineCompletion }), ...(rolloutBaseline === undefined ? {} : { rolloutBaseline }) };
  }

  // An externally reset pane (a `/clear` typed by hand) spins without a Turn: once the actual pane
  // is ready with an empty composer, not merely its cached title, its snapshot becomes the boundary
  // the next prompt anchors on, while the work it ended is still `current`. True once remembered.
  async externalReset(agentId: string, current: () => boolean): Promise<boolean> {
    const target = await this.discovery.target(agentId, true);
    const capability = target === undefined ? undefined : this.resolveAdapter(target.agent.kind)?.newConversation;
    const capture = target === undefined ? undefined : await this.tmux.capture(target.socket, target.agent.pane.paneId).catch(() => undefined);
    if (target === undefined || capability === undefined || capture === undefined
      || agentAttentionState(target.agent) !== 'finished' || capability.ready(paneSnapshot(target.agent), capture).state !== 'ready'
      || !capability.composerEmpty(capture) || !current()) return false;
    // the reset time is unknown; follow the pane's first rollout replacement instead
    await this.rememberReset(promptScope(agentId), { agentId, at: Date.now(), before: paneSnapshot(target.agent), external: true }, 'ready');
    return true;
  }

  // send one prompt to a stable pane. `resetAt`, when set, anchors the completion
  // baseline on the conversation the pane was just reset into. `rendering` hears that the
  // prompt sits pasted while its composer is checked.
  async deliver(agentId: string, prompt: string, attachments: PromptAttachment[], options: DeliveryOptions, rendering: (prompt: string) => void): Promise<Delivery> {
    const { discovered, submission = 'queue', durable = false, resetAt, queuedPromptId, launchOwnership } = options;
    const original = discovered ?? await this.discovery.target(agentId);
    // require one live agent before staging or pasting
    if (!original || !await this.launchTargetCurrent(original, launchOwnership)) return { status: 'refused' };
    // existing durable work is recovered to notes rather than sent through retired panes
    if (original.agent.manualInputOnly === true) return durable ? { status: 'held' } : { status: 'refused' };
    const processId = this.discovery.agentProcessId?.(agentId);
    const first: TmuxTarget = { ...original, ...(processId === undefined ? {} : { processId }), ...(launchOwnership === undefined ? {} : { launchOwnership }) };
    // the Adapter describes the paste text and the submit keys; the console pastes and sends them
    const adapter = this.resolveAdapter(first.agent.kind);
    if (adapter === undefined) return { status: 'refused' };
    const capability = adapter.newConversation;
    const reset = attachments.length === 0 && capability !== undefined
      && (prompt.trim() === capability.command || capability.aliases?.includes(prompt.trim()) === true);
    // reset commands have no model answer, even when startup briefly looks busy
    const instant = reset || (adapter.submission.completesWithoutWork?.(prompt) ?? false);
    const scope = promptScope(agentId);
    // codex can read shared files outside an unmounted scratch home
    const sharedStaging = attachments.length > 0 && codexFamily(first.agent.kind) && configuredWorktreeForWorkspace(this.discovery.worktreesNow(), first.agent.home) === undefined ? this.attachmentStaging : undefined;
    const hostWorkspace = sharedStaging?.hostWorkspace;
    // never paste a container-only path when the host mapping is unavailable
    if (sharedStaging !== undefined && (hostWorkspace === undefined || !isAbsolute(hostWorkspace))) return { status: 'refused' };
    const workspace = sharedStaging?.workspace ?? this.workspaceFor(first.agent.home);
    const staged = await stagePromptAttachments(workspace, attachments);
    if (staged === undefined) return { status: 'refused' };
    // name shared files in the agent's namespace while retaining local cleanup paths
    const references = staged.map(path => `@${hostWorkspace === undefined ? path : join(hostWorkspace, path)}`);
    const attachmentPrompt = withAttachedFiles(prompt, references);
    const shellMode = attachments.length === 0 && prompt.startsWith('!');
    const mode: SubmissionMode = shellMode ? 'shell' : 'prompt';
    const composed = adapter.submission.prepare(attachmentPrompt, mode);
    const observeDraft = adapter.submission.observeDraft;
    // adapters without draft observation retain best-effort tmux delivery
    const settle = durable && submission === 'queue' && observeDraft !== undefined && typeof this.tmux.capture === 'function' && this.resets !== undefined;
    const recovery: SubmissionRecovery = { gaps: 0 };
    // retain cleanup coordinates through every post-paste failure
    const failedDraft = settle ? { agentId, target: first, prompt: composed.text, submission: adapter.submission, recovery } : undefined;
    const buffer = `rac-${randomBytes(18).toString('base64url')}`;
    // keep the server-owned prompt out of the startup shell
    if (submission === 'confirmed-enter' && !await this.waitForUpdateAdvisorReady(agentId, first)) {
      await removeStagedAttachments(workspace, staged);
      return { status: 'refused' };
    }
    const pasteTarget = await this.submissionTarget(agentId, first).catch(() => undefined);
    // attachment staging and startup waits must not paste into a replacement process
    if (pasteTarget === undefined || agentAttentionState(pasteTarget.agent) === 'question') {
      await removeStagedAttachments(workspace, staged);
      return { status: 'refused' };
    }
    // pin the native recipient before the paste, including the codex child of omx
    if (settle && first.processId !== undefined) recovery.recipient = await this.discovery.submissionRecipient?.(agentId, first.agent.kind, first.processId).catch(() => undefined);
    // recipient discovery can outlast the pane snapshot
    if (settle && !this.submissionProcessCurrent(agentId, first)) {
      await removeStagedAttachments(workspace, staged);
      return { status: 'refused' };
    }
    // a rejected paste does not establish ownership of pre-existing native text
    if (!await this.pasteInput(pasteTarget, buffer, composed.text, first)) {
      await removeStagedAttachments(workspace, staged);
      return { status: 'refused' };
    }
    const second = await this.submissionTarget(agentId, first, true, settle ? beforeSubmitWait(submissionAcceptGraceMs) : undefined, recovery).catch(() => undefined);
    // never adopt a new process after the paste
    if (!second) {
      await removeStagedAttachments(workspace, staged);
      // hold durable ownership through a failed post-paste discovery scan
      return settle ? { status: 'held', failedDraft } : { status: 'refused' };
    }
    // wait until the fresh advisor composer rendered the complete paste
    if (submission === 'confirmed-enter' && !await this.waitForUpdateAdvisorComposer(agentId, second, attachmentPrompt)) {
      await removeStagedAttachments(workspace, staged);
      return { status: 'refused' };
    }
    // hold the scope so a quick second submit queues behind this one, then let the
    // Adapter-owned composer observation settle before the submit key
    if (settle) {
      rendering(attachmentPrompt);
      // retain durable work instead of submitting an unrendered draft
      if (!await this.waitForComposerRender(agentId, second, composed.text, observeDraft, recovery)) {
        await this.clearFailedDraft(agentId, second, composed.text, adapter.submission, recovery);
        return { status: 'held', failedDraft };
      }
    }
    // snapshot the rollout baseline before the turn starts: completion is then a
    // `task_complete` recorded past it (the native-Codex TUI renders no boundary,
    // so scraping the pane never observes the finish)
    const previousReset = this.conversationResets.get(scope);
    const matchingReset = previousReset?.agentId === agentId ? previousReset : undefined;
    const baselineResetAt = resetAt ?? (matchingReset?.external ? undefined : matchingReset?.at);
    const rolloutBaseline = this.resets === undefined && queuedPromptId === undefined || instant ? undefined : await this.captureRolloutBaseline(agentId, adapter, baselineResetAt, matchingReset?.external);
    // the send intent's instant, separate from transport and reset deadlines
    const sentAt = new Date().toISOString();
    // the exact pre-key intent, recorded before the tracked submit path proceeds
    const calendarIntent: { arm?: string } | undefined = options.intent === undefined ? undefined : await options.intent({
      kind: first.agent.kind,
      prompt: attachmentPrompt,
      ...(rolloutBaseline === undefined ? {} : { baseline: rolloutBaseline }),
      socketFingerprint: second.socket.fingerprint,
      socketPath: second.socket.path,
      paneId: second.agent.pane.paneId,
      ...(first.processId === undefined ? {} : { processId: first.processId }),
      sentAt
    }).catch(() => ({}));
    // retain durable ownership when the final proof fails; a recorded intent no longer holds
    const abortBeforeKeys = (): Delivery => ({ status: 'held', failedDraft, ...(calendarIntent === undefined ? {} : { intended: true as const }) });
    // refresh after every settle/baseline delay so key selection reflects send-time state
    // let a transient discovery gap recover without giving up the already-pasted draft
    const submitWait = settle ? beforeSubmitWait(submissionAcceptGraceMs) : undefined;
    let submitTarget = await this.submissionTarget(agentId, second, true, submitWait, recovery).catch(() => undefined);
    // never submit through a replacement pane or native question
    if (!submitTarget || agentAttentionState(submitTarget.agent) === 'question') {
      return abortBeforeKeys();
    }
    // preserve operator edits made while the initial baseline was being read
    if (settle) {
      const captured = await this.tmux.capture(submitTarget.socket, submitTarget.agent.pane.paneId).catch(() => undefined);
      // first-paste delivery permits an exact collapsed label but never known edits
      if (captured === undefined || observeDraft(captured, composed.text) !== 'visible' || adapter.submission.ownsDraft?.(captured, composed.text) === false) {
        return abortBeforeKeys();
      }
      submitTarget = await this.submissionTarget(agentId, second, true, submitWait, recovery).catch(() => undefined);
      // captures may outlive the original native process or reveal a new question
      if (!submitTarget || agentAttentionState(submitTarget.agent) === 'question') {
        return abortBeforeKeys();
      }
      const latestCapture = await this.tmux.capture(submitTarget.socket, submitTarget.agent.pane.paneId).catch(() => undefined);
      // a slow final capture cannot extend the pre-submit window
      if (submitWait !== undefined && Date.now() >= submitWait.until) return abortBeforeKeys();
      // lifecycle scans can outlast the draft and must not authorize stale input
      if (latestCapture === undefined || observeDraft(latestCapture, composed.text) !== 'visible' || !this.submissionProcessCurrent(agentId, second)
        || !this.firstKeyOwnsDraft(adapter.submission, latestCapture, composed.text, recovery)) {
        return abortBeforeKeys();
      }
    }
    // use direct submit only while the final target is idle
    const adapterKeys = agentAttentionState(submitTarget.agent) === 'finished' ? composed.idleKeys ?? composed.keys : composed.keys;
    // the update advisor is submitted with Enter regardless of the Adapter's keys
    const keys: TmuxKey[] = submission === 'enter' || submission === 'confirmed-enter' ? ['Enter'] : adapterKeys;
    const submittedAt = Date.now();
    const resetBefore = paneSnapshot(submitTarget.agent);
    // arm and submit Claude in one ordered tmux batch after exact draft ownership
    const launchPane = first.launchOwnership?.pane;
    const submittedWithArm = first.terminalInput !== undefined || calendarIntent?.arm === undefined ? undefined
      : await (launchPane === undefined ? this.tmux.armAndSendKeys(submitTarget.socket, submitTarget.agent.pane.paneId, calendarIntent.arm, keys)
        : this.tmux.armAndSendKeys(submitTarget.socket, submitTarget.agent.pane.paneId, calendarIntent.arm, keys, { authorize: () => launchOwnerCurrent(first.launchOwnership), launchPane })).catch(() => false);
    // use the final validated target at the adapter's input boundary
    const deliveryTarget = submitTarget;
    let vetoed = false;
    const submittedKeys = async () => {
      // preserve the original calling convention for non-queued sends such as advisors
      if (!settle) return await this.sendInput(deliveryTarget, keys, first);
      return await this.tmux.sendKeys(deliveryTarget.socket, deliveryTarget.agent.pane.paneId, keys, {
        authorize: () => this.submissionInputCurrent(agentId, first, recovery, submitWait?.until),
        onVeto: () => { vetoed = true; }, ...(launchPane === undefined ? {} : { launchPane })
      });
    };
    let submitted = submittedWithArm ?? await submittedKeys().catch(() => false);
    // an empty composer cannot acknowledge a key that was never sent
    if (vetoed) return abortBeforeKeys();
    // share the reset clock with its readiness boundary
    const acceptUntil = reset ? submittedAt + conversationResetGraceMs : Date.now() + submissionAcceptGraceMs;
    // inspect ambiguous transport failures too before abandoning a pasted draft
    if (settle) submitted = await this.waitForSubmissionAccepted(agentId, submitTarget, composed, adapter.submission, adapter.completion, rolloutBaseline, attachmentPrompt, acceptUntil, recovery, reset && codexFamily(first.agent.kind));
    // confirm the server-owned prompt left the composer
    if (submitted && submission === 'confirmed-enter') submitted = await this.waitForUpdateAdvisorStart(agentId, submitTarget, attachmentPrompt);
    // clear stale prose questions after delivery
    if (submitted) this.discovery.invalidateMessageQuestion?.(agentId);
    // halt only when a durable prompt is still waiting
    if (!submitted) return abortBeforeKeys();
    // proven composer acceptance is not a native turn clock
    if (!instant && !shellMode && (settle || submission === 'confirmed-enter')) {
      try { options.observeDelivery?.(deliveryTarget.agent); } catch { /* telemetry cannot block delivery */ }
    }
    // hold follow-ups through startup and anchor their completion on the new thread
    const remembered = reset && this.resets !== undefined;
    if (remembered) await this.rememberReset(scope, { agentId, at: submittedAt, before: resetBefore, ...(queuedPromptId === undefined ? {} : { resetPromptId: queuedPromptId }) }, 'pending');
    // a real prompt consumes the boundary it anchored on
    if (!instant) await this.consumeReset(scope, matchingReset?.id);
    return { status: 'submitted', instant, prompt: attachmentPrompt, ...(rolloutBaseline === undefined ? {} : { rolloutBaseline }), ...(remembered ? { reset: true as const } : {}) };
  }

  // recover a reset even when its command was consumed before the server restarted
  private async restoreReset(scope: string, agentId: string): Promise<void> {
    // deployments without durable queues have no boundary to restore
    if (this.resets === undefined) return;
    let restoration = this.restoredResets.get(scope);
    // share one in-flight read so an observer cannot reinstall a consumed boundary
    if (restoration === undefined) {
      restoration = this.resets.get(scope).then(async boundary => {
        // missing boundaries leave normal completion recovery unchanged
        if (boundary === undefined) return;
        // close the crash window between durable reset acknowledgement and queue removal
        await this.policy.restored(scope, boundary.resetPromptId);
        this.conversationResets.set(scope, { ...boundary, observed: [], state: 'pending' });
      }).catch(error => {
        this.restoredResets.delete(scope);
        throw error;
      });
      this.restoredResets.set(scope, restoration);
    }
    await restoration;
    const reset = this.conversationResets.get(scope);
    // distinguish a live sibling from a genuinely removed reset owner
    if (reset !== undefined && reset.agentId !== agentId && await this.discovery.target(reset.agentId, true) === undefined) {
      await this.resets.clear(scope, reset.id);
      // preserve any replacement recorded during the fresh discovery read
      if (this.conversationResets.get(scope) === reset) this.conversationResets.delete(scope);
    }
  }

  // consume the durable boundary once a real post-reset prompt is accepted
  private async consumeReset(scope: string, resetId: string | undefined): Promise<void> {
    if (resetId !== undefined) await this.resets?.clear(scope, resetId);
    this.conversationResets.delete(scope);
  }

  // persist before the reset command leaves the queue, including an empty follow-up queue
  private async rememberReset(scope: string, boundary: Omit<ResetBoundary, 'id'>, state: 'pending' | 'ready'): Promise<void> {
    const durable = { ...boundary, id: randomBytes(18).toString('base64url') };
    await this.resets?.set(scope, durable);
    this.conversationResets.set(scope, { ...durable, observed: [], state });
  }

  // retain queued work until the reset settles into a genuinely ready empty composer;
  // `expired` is a reset lost or blocked past its grace, whose queue the caller holds
  private async settleReset(agentId: string, scope: string): Promise<'ready' | 'pending' | 'expired'> {
    const reset = this.conversationResets.get(scope);
    // normal turns and already settled resets need no additional terminal reads
    if (reset === undefined || reset.state !== 'pending') return 'ready';
    const target = reset.agentId === agentId ? await this.discovery.target(agentId, true) : undefined;
    const capability = target === undefined ? undefined : this.resolveAdapter(target.agent.kind)?.newConversation;
    let lost = false;
    // never release a reset into a different pane or unsupported adapter
    if (target !== undefined && capability !== undefined) {
      const snapshot = paneSnapshot(target.agent);
      reset.observed.push(snapshot);
      // bound reset diagnostics even if a dialog remains open indefinitely
      if (reset.observed.length > 20) reset.observed.shift();
      // an external boundary was already settled when recorded; only readiness needs rechecking
      const settling = reset.external ? 'settled' : capability.settled(reset.before, reset.observed, Date.now() - reset.at);
      lost = settling === 'lost';
      // a visible composer during startup is not permission to submit
      if (settling === 'settled' && snapshot.attention === 'finished') {
        const capture = await this.tmux.capture(target.socket, target.agent.pane.paneId).catch(() => undefined);
        // wait through loading, drafts, and dialogs without pasting into them
        if (capture !== undefined && capability.ready(snapshot, capture).state === 'ready' && capability.composerEmpty(capture)) {
          // another observer may already have advanced to a newer reset
          if (this.conversationResets.get(scope) !== reset) return 'pending';
          reset.state = 'ready';
          return 'ready';
        }
      }
    }
    // leave genuinely lost or blocked resets recoverable through the existing notes path
    if ((lost || Date.now() - reset.at >= conversationResetGraceMs) && this.conversationResets.get(scope) === reset) {
      // retain the first-turn anchor while releasing the failed readiness reservation
      reset.state = 'expired';
      return 'expired';
    }
    return 'pending';
  }

  // wait (briefly) for a pasted interactive prompt to render on the validated pane,
  // so the submit key is not swallowed by a composer that has not yet caught up
  private async waitForComposerRender(agentId: string, target: TmuxTarget, prompt: string, observeDraft: (capture: string, prompt: string) => SubmissionDraftState, recovery: SubmissionRecovery): Promise<boolean> {
    let renderedSince: number | undefined;
    const wait = beforeSubmitWait(composerRenderAttempts * composerRenderPollMs);
    // poll within the bounded render window
    for (let attempt = 0; attempt < composerRenderAttempts && Date.now() < wait.until; attempt += 1) {
      const gaps = recovery.gaps;
      const current = await this.submissionTarget(agentId, target, false, wait, recovery).catch(() => undefined);
      // never render-gate a replacement pane or native question
      if (current === undefined || agentAttentionState(current.agent) === 'question') return false;
      // time without a target is not evidence of continuous composer rendering
      if (gaps !== recovery.gaps) renderedSince = undefined;
      const captured = await this.tmux.capture(current.socket, current.agent.pane.paneId).catch(() => undefined);
      const rendered = captured !== undefined && observeDraft(captured, prompt) === 'visible';
      // retain only uninterrupted live-composer rendering
      if (!rendered) renderedSince = undefined;
      else if (renderedSince === undefined) renderedSince = Date.now();
      else if (Date.now() - renderedSince >= composerRenderStableMs) return true;
      await new Promise(resolve => setTimeout(resolve, composerRenderPollMs));
    }
    return false;
  }

  // acknowledge a cleared composer or fresh exact structured receipt
  private async waitForSubmissionAccepted(agentId: string, target: TmuxTarget, composed: Submission, submission: Adapter['submission'], completion: Adapter['completion'] | undefined, baseline: CompletionBaseline | undefined, receiptPrompt: string, acceptUntil: number, recovery: SubmissionRecovery, recoverReset: boolean): Promise<boolean> {
    // a reset may briefly disappear from discovery while its new composer loads
    const resetWait = recoverReset ? { until: acceptUntil, inventoryUntil: acceptUntil } : undefined;
    const initialGaps = recovery.gaps;
    const acceptAttempts = Math.ceil((acceptUntil - Date.now()) / composerRenderPollMs);
    // after any discovery interruption, only a verified empty live composer can acknowledge delivery
    const receipt = async (): Promise<boolean> =>
      recovery.gaps === 0 && baseline !== undefined && completion?.accepted !== undefined
        && await completion.accepted(baseline, receiptPrompt).catch(() => false);
    // a failed recipient check on an empty redraw is terminal for acceptance
    const confirmEmpty = async (): Promise<boolean> => {
      // corroborate an empty redraw after discovery loss with fresh native input evidence
      if (recoverReset && recovery.gaps > initialGaps) {
        const captured = await this.tmux.capture(target.socket, target.agent.pane.paneId).catch(() => undefined);
        if (captured === undefined || submission.observeDraft!(captured, composed.text) !== 'cleared') return false;
      }
      const accepted = await this.submissionInputCurrent(agentId, target, recovery, recoverReset ? acceptUntil : undefined);
      if (!accepted) recovery.gaps += 1;
      return accepted;
    };
    let retryIndex = 0;
    let retryAt = Date.now() + submissionRetryDelaysMs[0];
    let draft: SubmissionDraftState | undefined;
    // poll within the acceptance deadline and retry only visible server-owned drafts
    for (let attempt = 0; attempt < acceptAttempts && Date.now() < acceptUntil; attempt += 1) {
      const current = await this.submissionTarget(agentId, target, false, resetWait, recovery).catch(() => undefined);
      // a discovery miss after a key is not a safe opportunity to submit again
      if (current === undefined) return false;
      // an uninterrupted receipt can acknowledge a turn that has opened a native question
      if (agentAttentionState(current.agent) === 'question') return await receipt();
      const captured = await this.tmux.capture(current.socket, current.agent.pane.paneId).catch(() => undefined);
      draft = captured === undefined ? undefined : submission.observeDraft!(captured, composed.text);
      const retryDue = Date.now() >= retryAt;
      // advance from this observation rather than bunching up missed retry slots
      if (retryDue) retryAt = Date.now() + (submissionRetryDelaysMs[++retryIndex] ?? Infinity);
      // bound rollout reads while checking before retries and final recovery
      if ((draft === 'cleared' || attempt === 0 || retryDue || attempt === acceptAttempts - 1) && await receipt()) return true;
      if (draft === 'cleared') {
        const confirmed = await this.submissionTarget(agentId, target, true, resetWait, recovery).catch(() => undefined);
        // only an exact recipient can acknowledge a cleared composer
        return confirmed !== undefined && agentAttentionState(confirmed.agent) !== 'question'
          && await confirmEmpty();
      }
      // let an in-flight snapshot finish without extending recovery
      if (Date.now() >= acceptUntil) break;
      // recover submit keys swallowed while the previous turn finishes
      if (recovery.gaps === 0 && retryDue && draft === 'visible' && captured !== undefined && this.recoveryOwnsDraft(submission, captured, composed.text, recovery) === true) {
        const retryTarget = await this.submissionTarget(agentId, target, true, resetWait, recovery).catch(() => undefined);
        // an expired scan enters verified cleanup rather than another submit attempt
        if (Date.now() >= acceptUntil) break;
        // revalidate before every side effect
        if (retryTarget === undefined || agentAttentionState(retryTarget.agent) === 'question') return false;
        const latestCapture = await this.tmux.capture(retryTarget.socket, retryTarget.agent.pane.paneId).catch(() => undefined);
        // terminal captures also consume the bounded acceptance window
        if (Date.now() >= acceptUntil) break;
        // preserve any replacement or question observed during capture
        if (!this.submissionProcessCurrent(agentId, target) || agentAttentionState(retryTarget.agent) === 'question') return false;
        const latestDraft = latestCapture === undefined ? 'unknown' : submission.observeDraft!(latestCapture, composed.text);
        // native acceptance during discovery needs no second submit key
        if (latestDraft === 'cleared') return await confirmEmpty();
        // recovering observation cannot authorize another reset key
        if (recovery.gaps > 0) continue;
        // require fresh content proof after the potentially slow identity read
        if (latestCapture === undefined || latestDraft !== 'visible' || this.recoveryOwnsDraft(submission, latestCapture, composed.text, recovery) !== true || !this.submissionProcessCurrent(agentId, target)) continue;
        const keys = agentAttentionState(retryTarget.agent) === 'finished' ? composed.idleKeys ?? composed.keys : composed.keys;
        // inspect again after transport failure rather than immediately giving up
        let vetoed = false;
        const launchPane = target.launchOwnership?.pane;
        await this.tmux.sendKeys(retryTarget.socket, retryTarget.agent.pane.paneId, keys, {
          authorize: () => this.submissionInputCurrent(agentId, target, recovery, acceptUntil),
          onVeto: () => { vetoed = true; }, ...(launchPane === undefined ? {} : { launchPane })
        }).catch(() => false);
        // a veto cannot be treated as an ambiguous delivery or an eligible retry
        if (vetoed) { recovery.gaps += 1; return false; }
        // give the native composer the full interval after the actual retry key
        retryAt = Date.now() + (submissionRetryDelaysMs[retryIndex] ?? Infinity);
      }
      await new Promise(resolve => setTimeout(resolve, composerRenderPollMs));
    }
    // inspect the final redraw unless a slow capture already exceeded the deadline
    const current = await this.submissionTarget(agentId, target, true, undefined, recovery).catch(() => undefined);
    // a missing or replaced target cannot authorize a late rollout receipt
    if (current === undefined) return false;
    // only the original live pane can supply a final redraw
    if (Date.now() <= acceptUntil + composerRenderPollMs && agentAttentionState(current.agent) !== 'question') {
      const captured = await this.tmux.capture(current.socket, current.agent.pane.paneId).catch(() => undefined);
      draft = captured === undefined ? undefined : submission.observeDraft!(captured, composed.text);
      // a last-moment native acceptance must not become an undelivered note
      if (draft === 'cleared') return await confirmEmpty();
    }
    // trust a late structured receipt before clearing a stale composer frame
    if (await receipt()) return true;
    // hidden frames or interrupted reset observations must defer native cleanup
    if (draft === 'visible' && !(recoverReset && recovery.gaps > initialGaps)) await this.clearFailedDraft(agentId, target, composed.text, submission, recovery);
    return false;
  }

  // retain the original pane identity through bounded discovery gaps
  private async submissionTarget(agentId: string, expected: TmuxTarget, force = true, wait?: SubmissionWait, recovery?: SubmissionRecovery): Promise<TmuxTarget | undefined> {
    // wait only while the original target remains unproven rather than disproven
    const maxAttempts = wait === undefined ? 1 : Math.ceil(((wait.inventoryUntil ?? wait.until) - Date.now()) / composerRenderPollMs);
    for (let attempt = 0; attempt < maxAttempts && (wait === undefined || Date.now() < wait.until); attempt += 1) {
      const observed = await this.observeSubmissionTarget(agentId, expected, force).catch(error => {
        // preserve the one-shot failure contract for cleanup and non-durable delivery
        if (wait === undefined) {
          if (recovery !== undefined) recovery.gaps += 1;
          throw error;
        }
        return 'missing' as const;
      });
      // return only an on-time exact target; a known replacement stops immediately
      if (observed !== 'missing') return observed === 'replaced' || wait !== undefined && Date.now() >= wait.until ? undefined : observed;
      // track discontinuity even when a later observation recovers the same pane
      if (recovery !== undefined) recovery.gaps += 1;
      // keep non-durable and cleanup discovery one-shot
      if (wait === undefined) return undefined;
      const backoff = (this.tmux.paneInventoryRetryAt?.(expected.socket) ?? 0) - Date.now();
      // wait through at most one inventory cooldown and skip ineligible forced scans
      if (backoff > 0) {
        // once the eligible probe failed, do not follow later exponential cooldowns
        if (wait.inventoryUntil === undefined || Date.now() + backoff >= wait.inventoryUntil) return undefined;
        wait.until = wait.inventoryUntil;
        delete wait.inventoryUntil;
      }
      // a late negative observation cannot justify more polling without an eligible probe
      if (Date.now() >= wait.until) return undefined;
      const delay = Math.min(wait.until - Date.now(), Math.max(composerRenderPollMs, backoff));
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    return undefined;
  }

  // classify one discovery read without treating a lack of evidence as a replacement
  private async observeSubmissionTarget(agentId: string, expected: TmuxTarget, force: boolean): Promise<SubmissionTargetObservation> {
    const current = await this.discovery.target(agentId, force);
    const ownership = expected.launchOwnership;
    // a reused id is not the owner of this launch's draft or keys
    if (ownership !== undefined && (!await launchOwnerCurrent(ownership) || current !== undefined && !ownership.matches(current.agent))) return 'replaced';
    // reject positively observed replacement sockets, panes, and agent kinds
    if (current !== undefined && (current.socket.fingerprint !== expected.socket.fingerprint || current.socket.path !== expected.socket.path
      || current.agent.pane.paneId !== expected.agent.pane.paneId || current.agent.kind !== expected.agent.kind)) return 'replaced';
    // a managed terminal operation cannot be adopted by another launch receipt
    if (current !== undefined && expected.terminalInput !== undefined
      && (current.terminalInput === undefined || !terminalReceiptMatches(current.terminalInput, expected.terminalInput))) return 'replaced';
    const processId = this.discovery.agentProcessId?.(agentId);
    const expectedKey = expected.agent.recoveryProcessKey;
    const key = current?.agent.recoveryProcessKey;
    // same pid and pane do not prove that a reused process is the original one
    if (expectedKey !== undefined && key !== undefined && expectedKey !== key) return 'replaced';
    // a different recognized process is not a temporary missing observation
    if (expected.processId !== undefined && processId !== undefined && processId !== expected.processId) return 'replaced';
    // never return an unverified target to a caller that may send keys
    if (current !== undefined && (expected.processId === undefined || processId === expected.processId)
      && (expectedKey === undefined || key === expectedKey)) {
      return { ...current, ...(expected.processId === undefined ? {} : { processId: expected.processId }), ...(ownership === undefined ? {} : { launchOwnership: ownership }) };
    }
    const listing = this.tmux.paneSnapshotsNow?.().get(expected.socket.path);
    // a complete inventory can prove the original pane departed
    if (listing?.status === 'available' && !listing.panes.some(pane => pane.paneId === expected.agent.pane.paneId && pane.dead !== true)) return 'replaced';
    return 'missing';
  }

  // reject published lifetime and question changes without another full discovery refresh
  private submissionProcessCurrent(agentId: string, expected: TmuxTarget): boolean {
    const observed = this.discovery.submissionSnapshot?.(agentId);
    return (expected.processId === undefined || this.discovery.agentProcessId?.(agentId) === expected.processId)
      && (expected.agent.recoveryProcessKey === undefined || observed?.recoveryProcessKey === expected.agent.recoveryProcessKey)
      && observed?.attention !== 'question';
  }

  // recheck the original input recipient after tmux prepares the pane to accept a key
  private async submissionInputCurrent(agentId: string, target: TmuxTarget, recovery: SubmissionRecovery, until = Infinity): Promise<boolean> {
    // do not spend the deadline verifying a target already known to have changed
    if (Date.now() >= until || !this.submissionProcessCurrent(agentId, target)) return false;
    // revalidate a pinned recipient; recovery cannot fall back to an unproven recipient
    if ((recovery.gaps > 0 || recovery.recipient !== undefined) && this.discovery.submissionRecipient !== undefined) {
      if (recovery.recipient === undefined || target.processId === undefined
        || await this.discovery.submissionRecipient(agentId, target.agent.kind, target.processId) !== recovery.recipient) return false;
    }
    const authorize = this.terminalGuard(target);
    // check after other draft checks so the proof is adjacent to the adapter mutation
    return (authorize === undefined || await authorize()) && Date.now() < until && this.submissionProcessCurrent(agentId, target);
  }

  // prefer strict adapter evidence after losing track of native input
  private recoveryOwnsDraft(submission: Adapter['submission'], capture: string, prompt: string, recovery: SubmissionRecovery): boolean | undefined {
    return recovery.gaps > 0 && submission.ownsRecoveredDraft !== undefined
      ? submission.ownsRecoveredDraft(capture, prompt) : submission.ownsDraft?.(capture, prompt);
  }

  // only uninterrupted first delivery may trust an otherwise unchanged collapsed label
  private firstKeyOwnsDraft(submission: Adapter['submission'], capture: string, prompt: string, recovery: SubmissionRecovery): boolean {
    const owned = this.recoveryOwnsDraft(submission, capture, prompt, recovery);
    return recovery.gaps > 0 ? owned === true : owned !== false;
  }

  // clear a held delivery's draft before its queue is saved; true once nothing of it remains
  async clearDraft(draft: FailedDraft): Promise<boolean> {
    return await this.clearFailedDraft(draft.agentId, draft.target, draft.prompt, draft.submission, draft.recovery);
  }

  // remove only an observed server-owned draft without interrupting native work
  private async clearFailedDraft(agentId: string, expected: TmuxTarget, prompt: string, submission: Adapter['submission'], recovery: SubmissionRecovery = { gaps: 0 }): Promise<boolean> {
    // adapters must explicitly describe safe clearing
    if (submission.clearDraft === undefined || submission.observeDraft === undefined) return true;
    // retry one swallowed clear only after observing the same live draft again
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await this.observeSubmissionTarget(agentId, expected, true).catch(() => null);
      // transient discovery errors cannot prove that the draft disappeared
      if (current === null) { recovery.gaps += 1; return false; }
      // a proven replacement no longer holds the original draft
      if (current === 'replaced') return true;
      // preserve native questions and replacement panes
      if (current === 'missing') {
        recovery.gaps += 1;
        const snapshots = this.tmux.paneSnapshotsNow?.();
        const processId = this.discovery.agentProcessId?.(agentId);
        // a recognized replacement cannot retain the old native draft's ownership
        if (expected.processId !== undefined && processId !== undefined && processId !== expected.processId) return true;
        // legacy transports without inventory observations keep their existing absence contract
        if (snapshots === undefined) return true;
        const listing = snapshots.get(expected.socket.path);
        // only a complete listing that omits the exact pane proves removal
        return listing?.status === 'available' && !listing.panes.some(pane => pane.paneId === expected.agent.pane.paneId && pane.dead !== true);
      }
      // an unanswered native question cannot authorize cleanup
      if (agentAttentionState(current.agent) === 'question') return false;
      // a different proven foreground recipient releases the old draft without writing
      if (recovery.recipient !== undefined && current.processId !== undefined && this.discovery.submissionRecipient !== undefined) {
        const recipient = await this.discovery.submissionRecipient(agentId, current.agent.kind, current.processId).catch(() => undefined);
        if (recipient !== undefined && recipient !== recovery.recipient) return true;
      }
      const captured = await this.tmux.capture(current.socket, current.agent.pane.paneId).catch(() => undefined);
      // matching scrollback or an unknown composer cannot authorize deletion
      if (captured === undefined) return false;
      const draft = submission.observeDraft(captured, prompt);
      // transient redraws keep cleanup pending rather than pretending it completed
      if (draft === 'unknown') return false;
      // a cleared composer needs no ownership proof or additional keys
      if (draft === 'cleared' || draft === 'different') return true;
      const owned = this.recoveryOwnsDraft(submission, captured, prompt, recovery);
      // hidden paste contents and missing ownership observers keep cleanup pending
      if (owned === undefined) return false;
      // preserve operator-modified drafts without deleting their text
      if (!owned) return true;
      const clearTarget = await this.submissionTarget(agentId, expected, true, undefined, recovery).catch(() => undefined);
      // revalidate after capture before injecting a destructive key
      if (clearTarget === undefined || agentAttentionState(clearTarget.agent) === 'question') return false;
      const latestCapture = await this.tmux.capture(clearTarget.socket, clearTarget.agent.pane.paneId).catch(() => undefined);
      // do not clear stale input after a slow lifecycle scan
      if (latestCapture === undefined) return false;
      const latestDraft = submission.observeDraft(latestCapture, prompt);
      // native acceptance or manual clearing needs no destructive key
      if (latestDraft === 'cleared' || latestDraft === 'different') return true;
      const latestOwned = this.recoveryOwnsDraft(submission, latestCapture, prompt, recovery);
      // keep hidden input pending until its ownership becomes provable
      if (latestDraft !== 'visible' || latestOwned === undefined) return false;
      // leave an operator edit untouched even if it arrived during discovery
      if (!latestOwned) return true;
      // account for identity or question changes observed during the final capture
      if (!this.submissionProcessCurrent(agentId, expected) || agentAttentionState(clearTarget.agent) === 'question') return false;
      const launchPane = expected.launchOwnership?.pane;
      await this.tmux.sendKeys(clearTarget.socket, clearTarget.agent.pane.paneId, submission.clearDraft, {
        authorize: () => this.submissionInputCurrent(agentId, expected, recovery), ...(launchPane === undefined ? {} : { launchPane })
      }).catch(() => false);
      await new Promise(resolve => setTimeout(resolve, composerRenderPollMs));
    }
    // verify the native redraw even after the final clearing attempt
    const captured = await this.tmux.capture(expected.socket, expected.agent.pane.paneId).catch(() => undefined);
    return captured !== undefined && submission.observeDraft(captured, prompt) === 'cleared';
  }

  // check the same pending advisor during readiness, rendering and submission
  private async updateAdvisorTarget(agentId: string, expected: TmuxTarget): Promise<TmuxTarget | undefined> {
    const target = await this.discovery.target(agentId, true);
    return target !== undefined && target.socket.fingerprint === expected.socket.fingerprint && target.agent.pane.paneId === expected.agent.pane.paneId
      && target.agent.displayLabel === expected.agent.displayLabel && await this.launchTargetCurrent(target, expected.launchOwnership) ? target : undefined;
  }

  // wait for one stable empty Codex composer before pasting
  private async waitForUpdateAdvisorReady(agentId: string, expected: TmuxTarget): Promise<boolean> {
    let readySince: number | undefined;
    // bound fresh-process startup
    for (let attempt = 0; attempt < updateAdvisorComposerAttempts; attempt += 1) {
      const target = await this.updateAdvisorTarget(agentId, expected);
      // reject pane replacement during launch
      if (target === undefined) return false;
      const captured = await this.tmux.capture(target.socket, target.agent.pane.paneId);
      const plain = captured?.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '');
      const ready = agentAttentionState(target.agent) === 'finished' && plain !== undefined && /(?:^|\n)›(?:\s|$)/u.test(plain);
      // retain only uninterrupted readiness
      if (!ready) readySince = undefined;
      else if (readySince === undefined) readySince = Date.now();
      else if (Date.now() - readySince >= updateAdvisorReadyStableMs) return true;
      await new Promise(resolve => setTimeout(resolve, updateAdvisorPollMs));
    }
    return false;
  }

  // wait for one pasted advisor prompt to reach Codex
  private async waitForUpdateAdvisorComposer(agentId: string, expected: TmuxTarget, prompt: string): Promise<boolean> {
    const normalized = normalizedPrompt(prompt);
    // match the visible tail because Codex scrolls long composers to the cursor
    const visibleSuffix = normalized.slice(-Math.min(96, normalized.length));
    // match Codex's exact long-paste placeholder
    const collapsedPaste = codexCollapsedPasteLabel(queueReadyPrompt(prompt));
    // bound fresh-process startup
    for (let attempt = 0; attempt < updateAdvisorComposerAttempts; attempt += 1) {
      const target = await this.updateAdvisorTarget(agentId, expected);
      // reject pane replacement during launch
      if (target === undefined) return false;
      const captured = await this.tmux.capture(target.socket, target.agent.pane.paneId);
      // submit only after the pasted prompt begins rendering
      const composer = captured === undefined ? '' : normalizedTerminalText(captured);
      if (composer.includes(visibleSuffix) || composer.includes(collapsedPaste)) return true;
      await new Promise(resolve => setTimeout(resolve, updateAdvisorPollMs));
    }
    return false;
  }

  // confirm one advisor prompt actually started
  private async waitForUpdateAdvisorStart(agentId: string, expected: TmuxTarget, prompt: string): Promise<boolean> {
    const normalized = normalizedPrompt(prompt);
    // bound submission confirmation and retry dropped Enter keys
    for (let attempt = 0; attempt < updateAdvisorStartAttempts; attempt += 1) {
      const target = await this.updateAdvisorTarget(agentId, expected);
      // reject pane replacement during submission
      if (target === undefined) return false;
      // accept working, questioning, or already completed prompts
      if (agentAttentionState(target.agent) !== 'finished') return true;
      const captured = await this.tmux.capture(target.socket, target.agent.pane.paneId);
      if (normalizedPrompt(lastPromptFromHistory(captured ?? '') ?? '') === normalized) return true;
      // retry only after Codex had time to process the first key
      if ((attempt === 9 || attempt === 24) && !await this.sendInput(target, ['Enter'], expected)) return false;
      await new Promise(resolve => setTimeout(resolve, updateAdvisorPollMs));
    }
    return false;
  }

  // What restart recovery reads back from the pane: the latest completed Turn on screen, matched
  // to an unanswered entry by its prompt; with the prompt scrolled away, only to the newest entry,
  // and only for work the console `sawWorking` since it started.
  async recoverAnswer(agentId: string, entries: readonly PromptHistoryEntry[], sawWorking: boolean): Promise<RecoveredAnswer> {
    const target = await this.discovery.target(agentId);
    // require a stable pane
    if (target === undefined) return 'pending';
    const capture = await this.tmux.capture(target.socket, target.agent.pane.paneId).catch(() => undefined);
    // require terminal history
    if (capture === undefined) return 'pending';
    const turn = latestCompletedAssistantTurn(capture);
    // require a completed turn
    if (turn === undefined) return 'pending';
    const newest = entries[0];
    let entry: PromptHistoryEntry | undefined;
    let correlation: 'exact' | 'heuristic' = 'exact';
    // recover only observed work when its prompt text scrolled away
    if (turn.prompt === undefined) {
      correlation = 'heuristic';
      entry = sawWorking && newest?.answer === undefined && !entries.some(candidate => candidate.answer === turn.text) ? newest : undefined;
    } else {
      const capturedPrompt = turn.prompt;
      entry = entries.find(candidate => candidate.answer === undefined && normalizedPrompt(candidate.text) === normalizedPrompt(capturedPrompt));
    }
    // require an unanswered match
    return entry === undefined ? 'settled' : { entryId: entry.id, text: turn.text, correlation };
  }

  // the settled Turn's answer, read past its marks
  private async settled(agentId: string, turn: TurnWatch): Promise<TmuxTurnEvent | undefined> {
    // rollout-based completion (native Codex; OMX when its rollout resolves): the
    // structured `task_complete`/`turn_aborted` events are authoritative and, unlike
    // the TUI parse, need no `─ Worked for` footer — which the native build never
    // renders. When the rollout resolves it stays authoritative; only an unresolvable
    // rollout falls through to the TUI parse below.
    if (turn.rolloutBaseline !== undefined) {
      const event = await this.rolloutCompletion(agentId, turn.rolloutBaseline);
      if (event?.kind === 'aborted') return { type: 'aborted' };
      if (event?.kind === 'completed') return { type: 'settled', message: event.answer };
      if (event?.kind === 'pending') return undefined;
    }
    const target = await this.discovery.target(agentId);
    // require the original pane
    if (target === undefined) return undefined;
    const capture = await this.tmux.capture(target.socket, target.agent.pane.paneId).catch(() => undefined);
    // require a completed response
    if (capture === undefined) return undefined;
    // fail explicit terminal errors without waiting through the grace window
    if (failedTurnFromCapture(capture)) return { type: 'failed' };
    // wait for the latest completed response
    const completed = latestCompletedAssistantTurn(capture);
    if (completed === undefined) return undefined;
    const prompt = turn.historyPrompt;
    const completion = this.completionSignatureFromCapture(capture);
    const promptMatches = prompt === undefined
      || completed.prompt !== undefined && normalizedPrompt(completed.prompt) === normalizedPrompt(prompt)
      || turn.state !== 'awaiting-start' && completed.prompt === undefined && completion !== turn.baselineCompletion;
    // reject stale pane completions
    if (!promptMatches) return undefined;
    // reject completions that predate externally tracked work
    if (prompt === undefined && completion === turn.baselineCompletion) return undefined;
    return { type: 'settled', message: completed.text };
  }

  // the OS pid backing one discovered pane, when the discovery service exposes it
  private paneProcessId(agentId: string): number | undefined {
    return typeof this.discovery.paneProcessId === 'function' ? this.discovery.paneProcessId(agentId) : undefined;
  }

  // bind screensaver bytes to one proven conversation and freshly verified process generation
  private async nativePreviewProof(agentId: string, target: TmuxTarget, mode: ScreensaverPreviewMode, expectedIdentity: string | undefined) {
    const { conversationId, previewConversationId, recoveryProcessKey } = target.agent;
    // native history and pane bytes require the server-issued conversation/process token
    if (expectedIdentity === undefined || (conversationId ?? previewConversationId) === undefined || recoveryProcessKey === undefined
      || screensaverPreviewMode(target.agent, expectedIdentity) !== mode) return undefined;
    const proof = this.discovery.replySuggestionTarget(agentId);
    // require one atomic discovery projection for the same pane-native generation
    if (proof === undefined || proof.id !== agentId || proof.kind !== target.agent.kind || proof.conversationId !== conversationId || proof.previewConversationId !== previewConversationId
      || proof.panePid !== this.paneProcessId(agentId) || proof.process.pid !== this.discovery.agentProcessId?.(agentId)) return undefined;
    // pane reports alone can survive replacement, so require native process ownership
    return await this.discovery.previewConversationOwned(proof).catch(() => false) ? proof : undefined;
  }

  // bind a passive read to the exact native process and pane lifetime it started on
  private async previewTargetCurrent(agentId: string, expected: TmuxTarget, conversationId: string | undefined, recoveryProcessKey: string | undefined, panePid: number | undefined, agentPid: number | undefined): Promise<boolean> {
    const current = await this.discovery.target(agentId).catch(() => undefined);
    // reject a replacement socket, pane, kind or conversation
    if (current === undefined || current.socket.fingerprint !== expected.socket.fingerprint
      || current.agent.pane.paneId !== expected.agent.pane.paneId || current.agent.kind !== expected.agent.kind
      || current.agent.conversationId !== conversationId
      || current.agent.previewConversationId !== expected.agent.previewConversationId
      || current.agent.recoveryProcessKey !== recoveryProcessKey) return false;
    // reject process replacements whenever discovery can prove either generation
    if (panePid !== undefined && this.paneProcessId(agentId) !== panePid) return false;
    if (agentPid !== undefined && this.discovery.agentProcessId?.(agentId) !== agentPid) return false;
    return true;
  }

  // the raw reported Inline question payload one pane carries, when discovery exposes it
  private reportedQuestionPayload(agentId: string): string | undefined {
    return typeof this.discovery.reportedQuestionPayload === 'function' ? this.discovery.reportedQuestionPayload(agentId) : undefined;
  }

  // the pane's unique working directory, when the discovery service exposes it: the
  // Adapter's privilege-free fallback for a sandboxed pane whose descriptors a
  // confined service cannot readlink
  private paneWorkingDirectory(agentId: string): string | undefined {
    return typeof this.discovery.paneWorkingDirectory === 'function' ? this.discovery.paneWorkingDirectory(agentId) : undefined;
  }

  // snapshot the rollout completion baseline before a turn starts, when the Adapter
  // reads completion from its event log and the pane's pid is known. The pid drives
  // the exact fd-walk; the working directory is the fallback when it is blocked.
  // `resetAt` defers the baseline to the conversation the pane was just reset into.
  // untracked resets follow the pane's first replacement without guessing its timestamp
  async captureRolloutBaseline(agentId: string, adapter: AdapterView | undefined, resetAt?: number, followReset?: boolean): Promise<CompletionBaseline | undefined> {
    if (adapter?.completion === undefined) return undefined;
    const pid = this.paneProcessId(agentId);
    if (pid === undefined) return undefined;
    const cwd = this.paneWorkingDirectory(agentId);
    return await adapter.completion.baseline({ pid, ...(cwd === undefined ? {} : { cwd }) }, resetAt, followReset).catch(() => undefined);
  }

  // the newest terminal turn past the snapshotted baseline from the Adapter's event
  // log, or undefined when the Adapter has no such capability
  private async rolloutCompletion(agentId: string, baseline: CompletionBaseline): Promise<CompletionEvent | undefined> {
    const target = await this.discovery.target(agentId);
    if (target === undefined) return undefined;
    const adapter = this.resolveAdapter(target.agent.kind);
    if (adapter?.completion === undefined) return undefined;
    return await adapter.completion.since(baseline).catch(() => undefined);
  }

  // capture the latest completed turn identity
  async completionSignature(agentId: string): Promise<string | undefined> {
    const target = await this.discovery.target(agentId);
    if (target === undefined) return undefined;
    const capture = await this.tmux.capture(target.socket, target.agent.pane.paneId).catch(() => undefined);
    if (capture === undefined) return undefined;
    const completion = this.completionSignatureFromCapture(capture);
    if (completion !== undefined) return completion;
    // retain the completion hidden by current in-progress output
    const currentPrompt = capture.lastIndexOf('\n› ');
    return currentPrompt < 0 ? undefined : this.completionSignatureFromCapture(capture.slice(0, currentPrompt));
  }

  // identify a completion without retaining pane output
  private completionSignatureFromCapture(capture: string): string | undefined {
    const turn = latestCompletedAssistantTurn(capture);
    return turn === undefined ? undefined : `${turn.prompt ?? ''}\0${turn.text}`;
  }

  private workspaceFor(workspace: string): string {
    return configuredWorktreeForWorkspace(this.discovery.worktreesNow(), workspace)?.identity ?? workspace;
  }

  // reveal a collapsed native question without choosing or submitting an answer
  async openQueuedQuestion(agentId: string, observedCapture: string, mayOpen: () => boolean): Promise<boolean> {
    const first = await this.discovery.target(agentId);
    const queued = first === undefined ? undefined : this.resolveAdapter(first.agent.kind)?.questions?.queued;
    // unsupported adapters and retired terminals never receive automatic keystrokes
    if (first === undefined || first.agent.manualInputOnly === true || queued === undefined) return false;
    const question = queued(observedCapture);
    // rearm after completion, not when the operator merely collapses the editor
    if (question === undefined) {
      this.openedQueuedQuestions.delete(agentId);
      return false;
    }
    const key = question.key;
    // leave an expanded editor untouched
    if (key === undefined) return false;
    // coalesce viewers and avoid racing a newly started manual operation
    if (this.openedQueuedQuestions.has(agentId) || !mayOpen() || this.policy.busy(agentId)) return false;
    const release = this.policy.begin(agentId);
    // respect a restart reservation acquired during discovery
    if (release === undefined) return false;
    const version = this.policy.version(agentId);
    try {
      const capture = await this.tmux.capture(first.socket, first.agent.pane.paneId).catch(() => undefined);
      // never act on a footer that changed since the pane derive
      if (capture === undefined || queued(capture)?.key !== key) return false;
      const second = await this.discovery.target(agentId);
      // require the same live target, viewer lease, and untouched input generation
      if (second === undefined || second.socket.fingerprint !== first.socket.fingerprint || second.agent.pane.paneId !== first.agent.pane.paneId
        || second.agent.kind !== first.agent.kind || !mayOpen() || this.policy.version(agentId) !== version) return false;
      const opened = await this.sendInput(second, [key], first);
      // suppress duplicate opening shortcuts until the native dialog changes the footer
      if (opened) this.openedQueuedQuestions.add(agentId);
      return opened;
    } finally {
      release();
    }
  }

  // answer in a separate renderer only after proving its exact pending state and recipient
  private async answerOmxRenderer(target: TmuxTarget, pane: string, workspace: string, questionId: string, index: number,
    stillCurrent: () => Promise<boolean>): Promise<boolean> {
    const source = target.terminalInput;
    const authorizeSource = this.terminalGuard(target);
    // the source receipt cannot itself authorize input into a second pane
    if (source?.kind !== 'omx' || authorizeSource === undefined) return false;
    const expected = await pendingOmxRendererRecord(workspace, source.pane);
    const key = rendererChoiceKeys[index];
    // bind the same simple question and never confirm an assumed cursor selection
    if (expected?.directChoice !== true || expected.question.id !== questionId || expected.question.pane?.targetPaneId !== pane || key === undefined) return false;
    const session = paneTmuxSession(target.agent.pane);
    const renderer = await this.tmux.omxQuestionRenderer(target.socket, pane, source, session, expected.path);
    // never act on an unverified pane id from the workspace record
    if (renderer === undefined) return false;
    return await this.tmux.sendKeys(target.socket, pane, [key], { authorize: async () => {
      // a closed source or a changed browser input generation ends delivery
      if (!await stillCurrent() || !await authorizeSource()) return false;
      const pending = await pendingOmxRendererRecord(workspace, source.pane);
      // require the same live state file, return pane, question and renderer birth before each key
      if (pending?.directChoice !== true || pending.recordId !== expected.recordId || pending.path !== expected.path || pending.question.id !== questionId
        || pending.question.pane?.targetPaneId !== pane) return false;
      const current = await this.tmux.omxQuestionRenderer(target.socket, pane, source, session, pending.path);
      return current?.pid === renderer.pid && current.startTime === renderer.startTime;
    } });
  }

  // answer the current question directly without queueing a new agent turn; a pane question
  // has no dismissal, so dismissing one is refused
  async answer(agentId: string, questionId: string, answer: QuestionAnswer, operator = false): Promise<boolean> {
    if (typeof answer === 'object') return false;
    const textAnswer = typeof answer === 'string';
    // reject empty text, oversized input, and terminal control sequences
    if (questionId.length === 0 || (textAnswer
      ? !validPrompt(answer) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(answer)
      : !Number.isInteger(answer) || answer < 0 || answer > 15)) return false;
    // serialize question delivery with active input and restart handoffs
    if (this.policy.busy(agentId)) return false;
    const release = this.policy.begin(agentId);
    // respect an existing lifecycle reservation
    if (release === undefined) return false;
    const version = this.policy.version(agentId);
    try {
      const first = await this.discovery.target(agentId);
      // require a live managed-input target before deriving its question
      if (!first || first.agent.manualInputOnly === true) return false;
      const adapter = this.resolveAdapter(first.agent.kind);
      if (adapter?.questions === undefined) return false;
      const workspace = this.workspaceFor(first.agent.home);
      let question = await adapter.questions.pending?.(workspace, first.agent.pane.paneId);
      let capture: string | undefined;
      // re-derive reported questions from their current hook payload and pane
      if (question === undefined && adapter.questions.reported !== undefined) {
        const payload = this.reportedQuestionPayload(agentId);
        capture = payload === undefined ? undefined : await this.tmux.capture(first.socket, first.agent.pane.paneId).catch(() => undefined);
        question = capture === undefined ? undefined : adapter.questions.reported(payload!, capture);
      }
      // re-derive native questions from the current terminal capture
      if (question === undefined && adapter.questions.parse !== undefined) {
        capture = await this.tmux.capture(first.socket, first.agent.pane.paneId).catch(() => undefined);
        question = capture === undefined ? undefined : adapter.questions.parse(capture);
      }
      // refuse stale answers and out-of-range choices
      if (question === undefined || question.id !== questionId || (!textAnswer && answer >= question.choices.length)) return false;
      // native folder permissions require the operator, never an agent-selected default
      if (question.permission === true && !operator) return false;
      // only native queued-editor answers may release that editor's suppression
      const queuedQuestion = capture === undefined ? undefined : adapter.questions.queued?.(capture);
      const targetPane = question.pane?.targetPaneId ?? first.agent.pane.paneId;
      // verify the target, managed-input mode and input generation before each delivery stage
      const stillCurrent = async () => {
        const current = await this.discovery.target(agentId);
        return current !== undefined && current.socket.fingerprint === first.socket.fingerprint
          && current.agent.pane.paneId === first.agent.pane.paneId && current.agent.kind === first.agent.kind
          && current.agent.manualInputOnly !== true && this.policy.version(agentId) === version;
      };
      // refuse replacement panes or intervening operator input
      if (!await stillCurrent()) return false;
      // preserve cursor-aware numbered selection
      if (!textAnswer) {
        const keys = adapter.submission.selectOption(question.pane?.rows?.[answer] ?? answer, question.pane?.selectedIndex);
        const separateRenderer = first.terminalInput !== undefined && targetPane !== first.agent.pane.paneId;
        const sent = separateRenderer ? operator && await this.answerOmxRenderer(first, targetPane, workspace, question.id, answer, stillCurrent)
          : await this.sendInput(first, keys, first, targetPane);
        // rearm the next follow-up without requiring an observed empty queue
        if (sent && queuedQuestion !== undefined && queuedQuestion.key === undefined) this.openedQueuedQuestions.delete(agentId);
        return sent;
      }
      const keys = capture === undefined ? undefined : adapter.questions.textEntry?.(question, capture);
      // unsupported menus must not receive a normal prompt or an implicit default
      if (keys === undefined) return false;
      // navigate without submitting a recommended option
      if (keys.length > 0 && !await this.sendInput(first, keys, first, targetPane)) return false;
      // recheck after navigation before inserting the answer
      if (!await stillCurrent()) return false;
      const buffer = `rac-${randomBytes(18).toString('base64url')}`;
      // bracketed paste keeps multiline answers and leading digits out of menu shortcuts
      if (!await this.pasteInput(first, buffer, adapter.questions.textAnswer?.(answer) ?? answer, first, targetPane)) return false;
      // never submit into a replacement pane after a slow paste
      if (!await stillCurrent()) return false;
      const sent = await this.sendInput(first, ['Enter'], first, targetPane);
      // text answers release the same follow-up suppression as numbered choices
      if (sent && queuedQuestion !== undefined && queuedQuestion.key === undefined) this.openedQueuedQuestions.delete(agentId);
      return sent;
    } finally { release(); }
  }

  // interrupt a working Agent; a stray interrupt on a finished pane is refused so
  // it can never send a chord that exits the agent or opens a Rewind dialog
  async interrupt(agentId: string, _returned?: (steers: string[]) => void, mayDispatch?: () => boolean): Promise<InterruptOutcome> {
    const target = await this.discovery.target(agentId);
    // never send cancellation to a successor under a retired launch generation
    if (target === undefined || this.terminalReceiptInvalid(target)) return 'unavailable';
    const adapter = this.resolveAdapter(target.agent.kind);
    if (adapter === undefined) return 'unavailable';
    // the interrupt is sent only while the Agent is working or a question is pending
    if (agentAttentionState(target.agent) === 'finished') return 'not-working';
    // bind integration cancellation to the same Turn after asynchronous target discovery
    if (mayDispatch !== undefined && !mayDispatch()) return 'not-working';
    if (!await this.sendInput(target, adapter.submission.interrupt)) return 'unavailable';
    // a reported-state Agent fires no Stop hook on an interrupt; write `finished`
    // ourselves so the pane does not keep looking busy (Codex's title already stops)
    if (reportsOwnState(adapter)) await this.tmux.setReportedAttention(target.socket, target.agent.pane.paneId, 'finished').catch(() => false);
    return 'ok';
  }

  // stop one Agent by killing its pane; a kind with a configured teardown command
  // then gets a best-effort post-stop cleanup in the stopped agent's home
  // (never on cleanup or new-task pane kills, which bypass this path)
  async close(agentId: string, expected?: RestartPaneTarget): Promise<boolean> {
    // verify a supplied source conversation before the forced idle and lifetime check
    if (expected?.conversation !== undefined && await this.discovery.restartConversationId(agentId) !== expected.conversation) return false;
    const target = await this.discovery.target(agentId, expected !== undefined);
    // never let a new process in the same pane inherit restart authority
    if (target === undefined || expected !== undefined && (
      expected.agent.recoveryProcessKey === undefined || target.agent.recoveryProcessKey !== expected.agent.recoveryProcessKey
      || target.agent.kind !== expected.agent.kind || target.agent.placeId !== expected.agent.placeId || agentAttentionState(target.agent) !== 'finished'
      || target.agent.pane.paneId !== expected.agent.pane.paneId || target.agent.pane.sessionId !== expected.agent.pane.sessionId
      || target.socket.fingerprint !== expected.socket.fingerprint || target.agent.conversationId !== expected.agent.conversationId
    )) return false;
    // neither ordinary close nor exact restart may inherit a retired terminal generation
    if (this.terminalReceiptInvalid(target) || expected !== undefined && target.terminalGeneration !== expected.terminalGeneration) return false;
    const authorize = this.terminalGuard(expected ?? target);
    // prove the original native recipient just before closing its pane
    if (authorize !== undefined && !await authorize().catch(() => false)) return false;
    // close with the pane facts from that scan, not an unconditional second lookup
    if (expected !== undefined) {
      const pane = this.discovery.restartPane(agentId);
      // bind those facts back to the checked socket and pane before issuing the native guard
      if (pane === undefined || pane.socket.fingerprint !== target.socket.fingerprint || `${pane.socket.fingerprint}:${pane.sessionId}` !== target.agent.pane.sessionId
        || pane.paneId !== target.agent.pane.paneId || pane.reportedSession !== target.agent.conversationId || !await this.tmux.closePaneForRestart(pane)) return false;
    } else if (!await this.tmux.close(target.socket, target.agent.pane.paneId)) return false;
    await this.runTeardown(target);
    return true;
  }

  // managed cleanup may stop a working launch but must never kill a successor
  async closeLaunched(agentId: string, ownership: LaunchOwnership): Promise<boolean> {
    const target = await this.discovery.target(agentId, true);
    // require both the exact observed agent and the tmux-side final guard
    if (target === undefined || ownership.pane === undefined || !await this.launchTargetCurrent(target, ownership)
      || !await this.tmux.closeLaunchedPane(ownership.pane)) return false;
    await this.runTeardown(target);
    return true;
  }

  // run teardown only after a verified close
  private async runTeardown(target: TmuxTarget): Promise<void> {
    const teardown = this.teardownFor(target.agent.kind);
    if (teardown !== undefined) {
      const done = await this.tmux.runShell(target.socket, expandCommand(teardown, { identity: target.agent.home })).catch(() => false);
      // a failed teardown never blocks the stop; the setup command is the safety net.
      // the workspace is an agent-controlled path (its cwd), so JSON-encode it — a
      // directory name may hold newlines or control bytes that would forge log lines
      if (!done) console.error(`[prompts] adapters.${target.agent.kind} teardown failed in ${JSON.stringify(target.agent.home)}`);
    }
  }

  // the latest completed answer the pane's deep capture shows (over a window of its usual 120 rows)
  async latestAnswer(agentId: string): Promise<string | undefined> {
    const target = await this.discovery.target(agentId);
    return target === undefined ? undefined : (await this.tmux.captureWindow(target.socket, target.agent.pane.paneId, 120).catch(() => undefined))?.latestAssistantMessage;
  }

  // resolve the current conversation before selecting its latest response
  async previewAnswer(agentId: string, expectedIdentity?: string): Promise<string | undefined> {
    const target = await this.discovery.target(agentId);
    // never read a transcript for a departed pane
    if (target === undefined) return undefined;
    const { kind, conversationId, previewConversationId, recoveryProcessKey } = target.agent;
    const proof = await this.nativePreviewProof(agentId, target, 'response', expectedIdentity);
    // unknown conversations and unverified native generations have no safe response source
    if (proof === undefined) return undefined;
    // Claude reports an exact native session, and its transcript is filed by cwd
    const pid = this.paneProcessId(agentId);
    const agentPid = this.discovery.agentProcessId?.(agentId);
    let response: string | undefined;
    // Claude requires its exact reported native session and worktree transcript
    if (kind === 'claude') response = conversationId === undefined ? undefined : await claudeLatestResponse(conversationId, this.discovery.paneDirectory(agentId));
    // Codex requires the known pane process before resolving its writer-owned rollout
    else if (pid !== undefined && codexFamily(kind)) {
      const writer = conversationId ?? previewConversationId;
      response = writer === undefined || agentPid === undefined ? undefined : await codexLatestWriterResponse(agentPid, writer);
    }
    // unknown terminal formats cannot safely provide a response preview
    else return undefined;
    const current = await this.previewTargetCurrent(agentId, target, conversationId, recoveryProcessKey, pid, agentPid);
    const paneCurrent = pid !== undefined
      && await this.tmux.previewTargetMatches(target.socket, target.agent.pane.paneId, pid, conversationId, proof.conversationProof).catch(() => false);
    // fresh conversation and process reads close replacement races hidden by stale inventory
    return current && paneCurrent && await this.discovery.previewConversationOwned(proof).catch(() => false)
      && await this.discovery.validateReplySuggestionTarget(proof) ? response : undefined;
  }

  // take a live window from the displayed pane, not a guessed native tool-result block
  async previewOutput(agentId: string, rows: number, expectedIdentity?: string): Promise<TerminalPreview | undefined> {
    const target = await this.discovery.target(agentId);
    const panePid = this.paneProcessId(agentId);
    const agentPid = this.discovery.agentProcessId?.(agentId);
    const conversationId = target?.agent.conversationId;
    const recoveryProcessKey = target?.agent.recoveryProcessKey;
    const proof = target === undefined ? undefined : await this.nativePreviewProof(agentId, target, 'output', expectedIdentity);
    // do not capture a pane without exact conversation and process evidence
    if (target === undefined || proof === undefined || expectedIdentity === undefined) return undefined;
    const output = await this.tmux.capturePreview(target.socket, target.agent.pane.paneId, expectedIdentity);
    // a failed pane-local capture needs no separate identity subprocess
    if (output === undefined) return undefined;
    const paneCurrent = panePid !== undefined
      && await this.tmux.previewTargetMatches(target.socket, target.agent.pane.paneId, panePid, conversationId, proof.conversationProof).catch(() => false);
    // report an unreadable pane rather than reviving an older response
    if (!paneCurrent || !await this.previewTargetCurrent(agentId, target, conversationId, recoveryProcessKey, panePid, agentPid)
      || !await this.discovery.previewConversationOwned(proof).catch(() => false)
      || !await this.discovery.validateReplySuggestionTarget(proof)) return undefined;
    if (codexFamily(target.agent.kind)) return codexPaneOutputPreview(output, rows);
    if (target.agent.kind === 'claude') return claudeTerminalTail(output, rows);
    // adapters without a verified terminal boundary must not expose drafts or chrome
    return undefined;
  }

  async recentLines(agentId: string, rows: number): Promise<{ text: string; older: boolean } | undefined> {
    const target = await this.discovery.target(agentId);
    const captured = target === undefined ? undefined : await this.tmux.captureRecentWindow(target.socket, target.agent.pane.paneId, rows);
    return captured === undefined ? undefined : { text: captured.text, older: captured.older };
  }
}
