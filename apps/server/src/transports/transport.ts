import type { AgentKind } from '../adapters/types.js';
import type { TerminalPreview } from '../adapters/terminal-preview.js';
import type { Agent, SocketRef } from '../domain/models.js';
import type { TerminalBirth } from '../launch/terminal-policy.js';

/**
 * The seam between the console and an Agent (ADR 0015). An Agent carries a Transport beside its
 * kind: `tmux` drives the CLI's TUI in a pane, `structured` exchanges messages with the CLI.
 * Console-owned state (the queue, history, notifications, Notes) stays above the seam, keyed by
 * Agent id; a Transport only delivers and reports.
 */
export type Transport = 'tmux' | 'structured';
/** What an Agent's Panel shows: its pane's terminal, or a transcript of its Turns. */
export type AgentPanel = 'terminal' | 'transcript';
export const agentPanel = (transport: Transport): AgentPanel => transport === 'tmux' ? 'terminal' : 'transcript';

/**
 * One step of a Turn as its Transport observes it; `settled` carries the last assistant message.
 * `exited` ends a Turn whose Agent's process exited under it: the Turn failed, but the Agent's
 * queue is held for its resume rather than turned into Notes.
 */
export type TurnEvent = { type: 'started' } | { type: 'settled'; message: string } | { type: 'failed' } | { type: 'aborted' } | { type: 'exited' };
/** An answer to an Inline question: a choice's index, text, or dismissing the question. */
export type QuestionAnswer = number | string | { dismiss: true };
/**
 * Whether a Transport holds an Agent's queue before the next delivery: `none` holds nothing,
 * `pending` holds it while a new Conversation starts, `expired` gave up on that start (the queue
 * halts), `anchored` no longer holds it (the next prompt reads its answer past the new
 * Conversation's start), and `foreign` is another Agent's hold on the same queue.
 */
export type Gate = 'none' | 'anchored' | 'pending' | 'expired' | 'foreign';
export type InterruptOutcome = 'ok' | 'unavailable' | 'not-working';
// keep the exact launched process separate from its public agent id
export type LaunchOwnership = {
  matches(agent: Agent): boolean;
  current(): Promise<boolean>;
  pane?: { socket: SocketRef; paneId: string; server: TerminalBirth; pane: TerminalBirth };
  structuredGeneration?: number;
  structuredExit?(): Promise<'checking' | 'witnessed' | undefined>;
};
// an unproved owner cannot authorize a later action
export const launchOwnerCurrent = async (ownership?: LaunchOwnership): Promise<boolean> => ownership === undefined || await ownership.current().catch(() => false);
/** A launch's new Agent, or why there is none: its start was refused, or no Agent appeared in time. */
export type LaunchOutcome = { agent: Agent; ownership?: LaunchOwnership } | { failure: 'refused' | 'timed-out'; agentId?: string; error?: string };
/** `unsent` reached nothing; `stuck` may have left the name unsubmitted in the composer. */
export type RenameOutcome = 'sent' | 'unavailable' | 'busy' | 'unsent' | 'stuck';
/**
 * A Conversation to switch an Agent to: its kind and id, homed in the Worktree `worktreeId`, chosen
 * at the console's mutation generation `chosenAt` (a later mutation refuses the switch).
 */
export type ConversationTarget = { kind: AgentKind; id: string; worktreeId: string; chosenAt: number };
/** The Agent now on the Conversation (a new one when the switch restarted it), or why there is none. */
// a failed replacement can still produce an exact recovery record
export type SwitchOutcome = { status: 'switched'; agentId: string } | { status: 'unavailable' | 'busy' | 'failed' | 'timed-out'; error: string; agentId?: string };

/**
 * The operations every Transport performs on an Agent it looks up by id. `answer` and `rename`
 * take the Agent's input reservation (refused during a restart); `interrupt`, `close` and
 * `newConversation` do not, and prompt delivery runs under the reservation its caller holds.
 */
export interface AgentTransport {
  /** only an explicit operator answer may grant folder or tool permissions */
  answer(agentId: string, questionId: string, answer: QuestionAnswer, operator?: boolean): Promise<boolean>;
  /** `returned` hears the steers a cancel dropped, which go back to the operator. */
  interrupt(agentId: string, returned?: (steers: string[]) => void, mayDispatch?: () => boolean): Promise<InterruptOutcome>;
  close(agentId: string): Promise<boolean>;
  rename(agentId: string, name: string): Promise<RenameOutcome>;
  newConversation(agentId: string): Promise<boolean>;
  switchConversation(agentId: string, to: ConversationTarget): Promise<SwitchOutcome>;
  /** The Agent's latest completed answer as it shows it, if it shows one. */
  latestAnswer(agentId: string): Promise<string | undefined>;
  /** The latest `rows` lines the Agent shows, and whether it shows earlier ones; undefined when unreadable. */
  recentLines(agentId: string, rows: number): Promise<{ text: string; older: boolean } | undefined>;
  /** A passive text preview with display colors but no interactive terminal controls. */
  previewOutput?(agentId: string, rows: number, expectedIdentity?: string): Promise<TerminalPreview | undefined>;
  /** The current Conversation's answer when the transport can read beyond the visible screen. */
  previewAnswer?(agentId: string, expectedIdentity?: string): Promise<string | undefined>;
}
