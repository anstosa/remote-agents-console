import { existsSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { NativeQuestionField, PromptCommand, QuestionField } from '../adapters/types.js';
import type { QuestionAnswer, TurnEvent } from './transport.js';
import type { AnalyticsNativeObserver } from '../analytics/sources.js';
import type { PromptLabel } from '../prompts/queue.js';
import type { CodexConductorBrowserAnswer } from '../auth/codex-conductor-answer.js';

/**
 * The structured Transport (ADR 0015): the protocol-neutral interface a protocol client offers
 * for one running Agent process, and the events it reports. Nothing here is shaped by any one
 * protocol; Pi and Claude are the clients behind it.
 */

/**
 * What the console-shipped extension reports once its Agent has started (ADR 0017), echoing the
 * nonce its launch was given so that only that launch's own process can report it in.
 */
export type LaunchReport = { loaded: true; sandbox: { engaged: boolean; reason?: string }; version: string; nonce: string };
/**
 * A tool call as the transcript shows it: its verb (`name`) and target (`summary`), its state and
 * duration, and what it gave back: its output, a short `result` line, or an edit's unified `diff` with its file's path.
 * A call another call made (a script's) sits under `parentId`; `kept: false` marks one whose
 * result the Conversation did not keep. A script carries its `source`.
 */
export type TranscriptTool = { id: string; kind: 'tool'; name: string; summary: string; state: 'running' | 'done' | 'failed'; parentId?: string; durationMs?: number; output?: string; result?: string; diff?: { path: string; patch: string; format?: 'native-add-content' | 'native-delete-content'; truncated?: true }; source?: string; kept?: false };
/**
 * One line of an Agent's transcript, replaced by a later item with the same id: a prompt (a steer
 * when sent mid-Turn, `queued` when it came from the queue), an answer, thinking (`live` while it
 * streams), a notice from the Agent's extension, a tool call, and the end of a Turn with its cost and tool calls.
 */
export type TranscriptItem =
  // managed user prompts carry their queue identity separately from the native item id
  | { id: string; kind: 'message'; role: 'user' | 'assistant'; text: string; steer?: true; queued?: true; label?: PromptLabel; promptId?: string }
  | { id: string; kind: 'thinking'; text: string; live?: true }
  // a compaction's notice carries the summary it left as its `detail`
  | { id: string; kind: 'notice'; text: string; tone: 'info' | 'warning' | 'error'; detail?: string }
  | { id: string; kind: 'settled'; outcome: 'done' | 'cancelled' | 'failed'; cost?: number; toolCalls?: number }
  | TranscriptTool;
/** What an Agent has used of its Conversation: its cost so far and how full its context is, as a share and in tokens. */
export type AgentUsage = { cost: number; contextPercent?: number; contextTokens?: number };
/** A task the Agent left running in the background, between and across its Turns: a subagent, a shell command, or another kind. */
export type BackgroundTask = { id: string; kind: 'agent' | 'shell' | 'other'; description: string; agentType?: string };
/**
 * A request to compact the Conversation: `instructions` for the summary, and the console's `state`
 * for an Agent whose extension appends it to the summary (the Conductor's).
 */
export type CompactRequest = { instructions?: string; state?: string };
/**
 * A model an Agent can run on: the kind's id for it, its display name and provider, its price per 1M
 * input and output tokens, its context window, and the Efforts it supports.
 */
export type ModelServiceTier = Readonly<{ id: string; name: string; description: string }>;
export type ModelInfo = { id: string; name: string; provider: string; api?: string; baseUrl?: string; inputPrice?: number; outputPrice?: number; contextWindow?: number; efforts: string[]; serviceTiers?: ModelServiceTier[] };
/** A model, by the kind's own id for it, and the Effort to run it at. */
export type ModelSetting = { model: string; effort?: string };
/** One stable collaboration preset whose hidden developer instructions never cross the protocol boundary. */
export type NativeCollaborationPreset = Readonly<{
  name: string;
  mode?: 'plan' | 'default';
  model?: string;
  reasoningEffort?: string;
  reasoningEffortOverride: 'preserve' | 'clear' | 'replace';
  developerInstructions: 'unspecified' | 'preserve' | 'clear' | 'replace';
}>;
/** Collaboration and recap support observed from one actual native catalog response. */
export type NativeCollaborationCatalog = Readonly<{
  presets: readonly NativeCollaborationPreset[];
  collaborationMode: 'stable' | 'experimental' | 'unsupported' | 'unknown';
  recap: 'stable' | 'unsupported' | 'unknown';
}>;
/** Exact native observation of a collaboration-mode transition. */
export type NativeCollaborationReadback = Readonly<{
  conversationId: string;
  status: 'available' | 'target-unavailable';
  observationRevision?: string;
  mode?: 'plan' | 'default';
} & ({ turnId: string; source?: 'active-turn' | 'settled-rollout' | 'settings-event' } | { turnId?: never; source: 'selected-settings' | 'resumed-settings' })>;
/** Read-only identity of the configuration already loaded for one exact thread. */
export type NativeConfigurationFingerprint = Readonly<{ conversationId: string; effectiveConfigDigest: string }>;
/** A bounded recap receipt for one exact settled thread revision. */
export type NativeThreadRecap = Readonly<{
  conversationId: string;
  turnId: string;
  summary: string;
  nextAction?: string;
  sourceRevision: string;
  accountRevision: string;
  model: string;
  modelProvider: string;
  cleanedUp: true;
}>;
/** The future-generation memory selection and scoped local summary for one exact thread. */
export type NativeThreadMemoryState = Readonly<{
  conversationId: string;
  scope: 'selected-local-profile-pipeline';
  pipeline?: 'v1' | 'v2';
  summaryStatus: 'available' | 'unavailable-or-disabled' | 'empty-missing-or-unreadable' | 'disabled-by-configuration' | 'feature-unavailable';
  summary?: string;
  v2Ready?: boolean;
  v2ConsolidatedThreads?: number;
  futureGenerationMode?: 'enabled' | 'disabled';
  futureGenerationModeSet: 'stable' | 'unsupported';
}>;
/** Exact compare-and-set receipt for a future-generation memory-mode transition. */
export type NativeThreadMemoryModeReceipt = Readonly<{
  conversationId: string;
  previousMode: 'enabled' | 'disabled';
  resultingMode: 'enabled' | 'disabled';
  changed: boolean;
  receiptRevision: string;
  changesActiveMemoryUse: false;
}>;
/** One managed background process identity; generation is present only for exact stop authority. */
export type NativeBackgroundTerminalIdentity = Readonly<{ itemId: string; processId: string; generation?: string }>;
/** Complete bounded background-process inventory for the exact selected thread. */
export type NativeBackgroundTerminalInventory = Readonly<{
  conversationId: string;
  terminals: readonly NativeBackgroundTerminalIdentity[];
  canPreviewStop: boolean;
}>;
/** Short-lived server-issued authority for one exact background-process set. */
export type NativeBackgroundTerminalStopPreview = Readonly<{
  conversationId: string;
  all: boolean;
  terminals: readonly NativeBackgroundTerminalIdentity[];
  operationId: string;
  expiresInMs: number;
  canCommit: true;
}>;
/** One bounded outcome from an explicitly confirmed background-process stop. */
export type NativeBackgroundTerminalStopOutcome = Readonly<{
  terminal: NativeBackgroundTerminalIdentity;
  status: 'exit-observed' | 'termination-dispatching' | 'termination-requested' | 'outcome-unconfirmed';
}>;
/** Exact affected-set receipt for one consumed stop preview. */
export type NativeBackgroundTerminalStopReceipt = Readonly<{
  conversationId: string;
  operationId: string;
  terminal: boolean;
  complete: boolean;
  outcomes: readonly NativeBackgroundTerminalStopOutcome[];
}>;
/** Read-only topology and authority metadata for the exact selected thread. */
export type NativeThreadTopology = Readonly<{
  conversationId: string;
  generation: string;
  creatorUserId?: string;
  creatorAccountId?: string;
  canInspect: boolean;
  canSelectForDisplay: boolean;
  canBecomeWritable: boolean;
  canAcceptDirectInput: boolean;
  canCloseSideChat: boolean;
}>;
/** One untrusted editor selection supplied by the launch-owned native provider. */
export type NativeIdeContext = Readonly<{
  conversationId: string;
  status: 'available' | 'provider-unavailable' | 'provider-busy' | 'scope-changed' | 'invalid-provider-response';
  workspaceRoot: string;
  observationDigest?: string;
  editorInstanceId?: string;
  selectionRevision?: string;
  activeFile?: Readonly<{
    relativePath: string;
    selections: readonly Readonly<{ start: Readonly<{ line: number; character: number }>; end: Readonly<{ line: number; character: number }> }>[];
    selectionText: string;
  }>;
  openTabs?: readonly string[];
  untrustedUserContext: true;
}>;
/** Current-server-only shared-scope observation that grants no cross-process authority. */
export type NativeSharedScope = Readonly<{
  conversationId: string;
  localLoadedThreadCount: number;
  localActiveThreadCount: number;
  localInventoryDigest: string;
  appServerInstanceId: string;
  profileIdentityDigest: string;
  accountOwnerDigest?: string;
  accountRevision: number;
  complete: boolean;
  canMutateSharedProfile: false;
  canMutateSharedAccount: false;
  canMutateSharedRuntime: false;
}>;
/** Optional native actions proved for one exact live process generation. */
export type NativeAgentCapabilities = Readonly<{
  modelList: boolean;
  skillsList: boolean;
  skillsTypedInput: boolean;
  threadSetName: boolean;
  threadCompactStart: boolean;
  threadGoalGet: boolean;
  threadGoalSet: boolean;
  threadGoalClear: boolean;
  threadFork: boolean;
  turnStartModel: boolean;
  turnStartServiceTier: boolean;
  turnSteer: boolean;
  nativeWarningsRead: boolean;
  nativeDebugConfigRead: boolean;
  nativeMcpRead: boolean;
  nativePluginsRead: boolean;
  nativeUsageRead: boolean;
  nativeHooksRead: boolean;
  nativeAppsRead: boolean;
  nativeChildrenRead: boolean;
  nativeFeatureRead: boolean;
  stockConfigSummaryStage?: boolean;
  stockThreadSettingsUpdate?: boolean;
  stockPermissionsRead?: boolean;
  stockImportPreview?: boolean;
  stockAccountRead?: boolean;
  stockSandboxReadiness?: boolean;
  stockRuntimeRead?: boolean;
  stockFeedbackPreview?: boolean;
  collaborationModeList?: boolean;
  turnStartCollaborationMode?: boolean;
  threadConfigurationFingerprintRead?: boolean;
  threadRecap?: boolean;
  threadMemoryStateRead?: boolean;
  threadMemoryModeSet?: boolean;
  threadTopologyRead?: boolean;
  threadIdeContextRead?: boolean;
  threadSharedScopeRead?: boolean;
  backgroundTerminalList?: boolean;
  backgroundTerminalStopPreview?: boolean;
  backgroundTerminalStopCommit?: boolean;
}>;
/** A bounded native diagnostics surface whose rows contain no protocol payloads or private config. */
export type NativeReadKind = 'warnings' | 'debug-config' | 'mcp' | 'plugins' | 'usage' | 'hooks' | 'apps' | 'subagents' | 'experimental' | 'config' | 'permissions' | 'setup-default-sandbox' | 'import' | 'logout' | 'feedback' | 'daemon';
/** A fixed stock turn-start presentation preference, not a profile or security change. */
export type NativeReasoningSummary = 'auto' | 'concise' | 'detailed' | 'none';
/** One redacted native read result, already safe for direct operator display. */
export type NativeReadResult = Readonly<{ kind: NativeReadKind; lines: readonly string[] }>;
/** One direct native child whose exact id remains private to the server connection. */
export type NativeChildViewCandidate = Readonly<{
  id: string;
  createdAt: number;
  status: 'notLoaded' | 'idle' | 'systemError' | 'active';
  role?: string;
  nickname?: string;
}>;
/** One complete bounded authored-text projection of an exact direct native child; valid non-text input placeholders are omitted. */
export type NativeChildView = Readonly<{
  child: NativeChildViewCandidate;
  items: readonly TranscriptItem[];
  activePrompt: boolean;
  complete: true;
}>;
/** One complete bounded authored-text export of the exact selected native thread; valid non-text input placeholders are omitted. */
export type NativeHistoryExport = Readonly<{
  conversationId: string;
  items: readonly TranscriptItem[];
  activePrompt: boolean;
  complete: true;
}>;
/** One native thread goal with its authoritative accounting counters. */
export type AgentGoal = Readonly<{
  threadId: string;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokenBudget?: number;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}>;
/** An explicit native goal mutation; user provenance is always supplied by the server. */
export type AgentGoalUpdate = Readonly<{
  objective?: string | null;
  status?: AgentGoal['status'] | null;
  tokenBudget?: number | null;
}>;
/** Exact content-free lifecycle evidence from one native protocol notification. */
export type NativeAgentLifecycle =
  | Readonly<{ type: 'started'; conversationId: string; turnId: string; clientUserMessageId: string; at: number }>
  | Readonly<{ type: 'question-opened' | 'question-resolved'; conversationId: string; turnId: string; requestId: string | number; itemId: string; at: number }>
  | Readonly<{ type: 'settled'; conversationId: string; turnId: string; outcome: 'done' | 'cancelled' | 'failed'; at: number }>;
/**
 * A question the Agent asks the operator, open until it is answered or dismissed: its text, what
 * it is about in full (`detail`, shown as written), one answer field, and when it lapses on its own
 * (epoch ms). A `permission` question asks to run a tool, which its first choice grants: only the
 * operator, answering in the console itself, may grant it.
 */
export type StructuredQuestion = { id: string; text: string; detail?: string; permission?: true; field: QuestionField; expiresAt?: number; nativeFields?: NativeQuestionField[] };
/**
 * What a protocol client reports: its launch report, a Turn's steps, its transcript, usage and background tasks, the current
 * Conversation and model, the steers still pending (the whole list each time), questions opening and
 * closing, text the Agent offers for the operator's draft, and the process exiting.
 */
export type StructuredEvent =
  | { type: 'report'; report: LaunchReport }
  // a completed answer is present only when the native adapter proves it
  | { type: 'turn'; turn: TurnEvent; previewAnswer?: string; previewAnswerItemId?: string; nativeTurnId?: string }
  | { type: 'transcript'; item: TranscriptItem; nativeTurnId?: string }
  // the Conversation's transcript as loaded from its history, replacing what was shown
  | { type: 'history'; items: TranscriptItem[]; conversationId?: string; previewAnswer?: string; activePrompt?: boolean; nativeDisplayOnly?: true }
  // exact selected-thread occupancy without a turn identity or terminal outcome
  | { type: 'native-thread-status'; conversationId: string; working: boolean; nativeTurnId?: string }
  | { type: 'native-idle-invalidated'; conversationId: string }
  // a status line the Agent's extension set, or cleared (no `text`)
  | { type: 'status'; key: string; text?: string }
  | { type: 'usage'; usage: AgentUsage }
  // the background tasks still running (the whole list each time)
  | { type: 'background'; tasks: BackgroundTask[] }
  | { type: 'conversation'; id: string; name?: string }
  // prove new native conversations without treating a resume as creation
  | { type: 'analytics-conversation-started'; id: string }
  | { type: 'model'; current: ModelSetting; native?: ModelInfo }
  // pending is not current until the native thread confirms it
  | { type: 'model-pending'; pending?: ModelSetting }
  | { type: 'service-tier'; current?: string }
  | { type: 'service-tier-pending'; pending?: string }
  | { type: 'reasoning-summary-pending'; pending?: NativeReasoningSummary }
  | { type: 'reasoning-summary-observed'; value?: NativeReasoningSummary }
  | { type: 'collaboration-mode-pending'; pending?: string }
  | { type: 'collaboration-mode'; current: NativeCollaborationReadback }
  | { type: 'collaboration-mode-cleared' }
  | { type: 'goal'; goal?: AgentGoal }
  | { type: 'capabilities'; capabilities: NativeAgentCapabilities }
  | { type: 'native-lifecycle'; lifecycle: NativeAgentLifecycle }
  | { type: 'native-lifecycle-unavailable'; conversationId: string; turnId: string; reason: 'reattach-terminal-without-timestamp' | 'retained-terminal-without-question-proof' }
  | { type: 'native-response-unavailable'; conversationId: string; turnId: string; itemId: string }
  | { type: 'steers'; pending: string[] }
  | { type: 'question'; question: StructuredQuestion }
  | { type: 'question-closed'; id: string }
  | { type: 'draft'; text: string }
  | { type: 'exited' };
/**
 * What became of a delivered prompt: a Turn started, it was handled at once without one, the Agent
 * is `busy` (already working, for now), or it was refused outright.
 */
export type PromptDisposition = 'started' | 'handled' | 'busy' | 'refused';
// private managed start correlation and its optional retained idle guard
export type NativePromptCorrelation = Readonly<{
  clientUserMessageId: string;
  operatorPrompt?: import('./codex-conductor-prompt-provenance.js').CodexConductorQueuedPromptProof;
  retainedIdle?: Readonly<{ current(): boolean; attempted(): void }>;
}>;
/**
 * A protocol client's connection to one Agent process; closing it leaves the process running.
 * The Conversation and model operations run between Turns; each answers false when the Agent
 * refused it. A Conversation change reports a `conversation` event, and the model it runs on a
 * `model` event: a switch restores that Conversation's own model, and a new one keeps the current.
 */
export interface StructuredConnection {
  /** Deliver a prompt as a Turn; an Agent already working answers `busy`. */
  deliver(prompt: string, correlation?: NativePromptCorrelation, observeAnalytics?: AnalyticsNativeObserver): Promise<PromptDisposition>;
  newConversation(): Promise<boolean>;
  /**
   * Switch to a Conversation by the reference its kind's store located; absent when the process
   * cannot switch in place, and the console restarts it on that Conversation instead (an Agent
   * whose process does not come back is then left Exited).
   */
  switchConversation?(reference: string): Promise<boolean>;
  renameConversation(name: string): Promise<boolean>;
  /**
   * Summarize the Conversation so far in place of its older messages, freeing context, and mark
   * the transcript; resolves to why it did not, if it did not.
   */
  compact(request: CompactRequest): Promise<string | undefined>;
  /** The models the Agent can reach now. */
  models(): Promise<ModelInfo[]>;
  setModel(setting: ModelSetting): Promise<boolean>;
  /** Stage one catalog-proved service tier for the next exact native turn. */
  setServiceTier?(tier: string): Promise<boolean>;
  /** Stage a presentation-only preference for the selected next native turn. */
  setReasoningSummary?(value: NativeReasoningSummary): Promise<boolean>;
  /** Optional native actions proved for this exact connection. */
  capabilities?(): NativeAgentCapabilities;
  /** List stable collaboration presets and their native feature support. */
  collaborationModes?(): Promise<NativeCollaborationCatalog | undefined>;
  /** Stage one exact catalog preset for the next native turn only. */
  setCollaborationMode?(name: string): Promise<boolean>;
  /** Read the selected thread's already-loaded configuration identity. */
  configurationFingerprint?(): Promise<NativeConfigurationFingerprint | undefined>;
  /** Generate a bounded recap of the selected thread's latest settled revision. */
  recap?(): Promise<NativeThreadRecap | undefined>;
  /** Read the selected thread's scoped memory state without global mutation. */
  memoryState?(): Promise<NativeThreadMemoryState | undefined>;
  /** Compare-and-set future-generation memory use for the selected thread. */
  setMemoryMode?(expected: 'enabled' | 'disabled', mode: 'enabled' | 'disabled'): Promise<NativeThreadMemoryModeReceipt | undefined>;
  /** Read topology and authority metadata for the exact selected thread. */
  topology?(): Promise<NativeThreadTopology | undefined>;
  /** Read launch-provider editor context as untrusted user context. */
  ideContext?(): Promise<NativeIdeContext | undefined>;
  /** Read current-server shared scope without acquiring mutation authority. */
  sharedScope?(): Promise<NativeSharedScope | undefined>;
  /** Read exact managed background process incarnations for the selected thread. */
  backgroundTerminals?(): Promise<NativeBackgroundTerminalInventory | undefined>;
  /** Mint one short-lived stop preview for an exact nonempty process set. */
  previewBackgroundTerminalStop?(request: Readonly<{ all: boolean; terminals: readonly NativeBackgroundTerminalIdentity[] }>): Promise<NativeBackgroundTerminalStopPreview | undefined>;
  /** Consume one exact preview through an explicit confirmed operator effect. */
  commitBackgroundTerminalStop?(operationId: string, confirmed: true): Promise<NativeBackgroundTerminalStopReceipt | undefined>;
  /** Confirm the exact saved thread and pending request have reconciled on a reattached native child. */
  reconcileNative?(conversationId: string): Promise<boolean>;
  /** Prove the selected retained thread is idle and return a fence for that observation. */
  confirmIdle?(conversationId: string): Promise<(() => boolean) | undefined>;
  /** Read one exact durable managed turn without selecting, resuming, or mutating it. */
  recoverOwnedTerminal?(conversationId: string, turnId: string, userItemId: string): Promise<Readonly<{ outcome: 'completed'; answer: string } | { outcome: 'failed' | 'interrupted' }> | undefined>;
  /** Read one proved native diagnostics surface without changing native or account state. */
  readNative?(kind: NativeReadKind): Promise<NativeReadResult | undefined>;
  /** List exact direct native children for server-private opaque-key minting. */
  listNativeChildren?(): Promise<readonly NativeChildViewCandidate[] | undefined>;
  /** Inspect one exact direct child without selecting, resuming, or changing it. */
  inspectNativeChild?(childId: string): Promise<NativeChildView | undefined>;
  /** Export the complete bounded transcript projection for the exact selected native thread. */
  exportNativeHistory?(): Promise<NativeHistoryExport | undefined>;
  /** Read the current native thread goal when supported. */
  goal?(): Promise<AgentGoal | undefined>;
  /** Apply an explicit operator goal mutation and return its authoritative result. */
  setGoal?(update: AgentGoalUpdate): Promise<AgentGoal | undefined>;
  /** Clear the current native thread goal through explicit operator authority. */
  clearGoal?(): Promise<boolean>;
  /** Fork through the latest exact settled native turn and select the new Conversation. */
  forkConversation?(): Promise<boolean>;
  /** Stock OMX forks into a different wrapper; the source stays selected. */
  stockOmxForkBoundary?(): Promise<Readonly<{ sourceThreadId: string; lastTurnId: string }> | undefined>;
  /** The commands the Agent's process offers at its prompt, as typed there; absent when its protocol cannot list them. */
  commands?(): Promise<PromptCommand[]>;
  /** Revalidate an inferred short OMX alias against the same freshly selected skill. */
  invokeSkill?(name: string, prompt?: string, correlation?: NativePromptCorrelation, requestedAlias?: string, observeAnalytics?: AnalyticsNativeObserver): Promise<PromptDisposition>;
  /** Redirect the working Agent with `prompt` (an idle one starts a Turn with it); false when refused. */
  steer(prompt: string): Promise<boolean>;
  /**
   * Abort the Turn; the pending steers it dropped, or undefined when it could not. A steer the
   * protocol keeps (Claude runs one as a Turn of its own after the abort) stays pending.
   */
  cancel(): Promise<string[] | undefined>;
  /**
   * Answer an open question by id, or dismiss it; false when it is no longer open. `operator` says
   * the operator answers in the console itself, as the client may tell the Agent.
   */
  answer(questionId: string, answer: QuestionAnswer, operator?: boolean): Promise<boolean>;
  /** Submit one complete native app-server question set; authoritative resolution closes it. */
  answerNative?(questionId: string, answers: Record<string, string>, operator?: boolean): Promise<boolean>;
  /** Settle a protected Codex Conductor question only with an exact browser acceptance capability. */
  answerConductorNative?(questionId: string, answers: Readonly<Record<string, string>>, capability: CodexConductorBrowserAnswer): Promise<boolean>;
  /**
   * Give the Agent the console's MCP endpoint and its token over the protocol itself, to be held
   * by the Agent's process and kept out of its commands (ADR 0018), with what an ordinary Agent is
   * told of the tools (its own identifiers); false when it was not taken. A Conductor whose kind
   * serves the console's tools itself is given nothing, only the go-ahead to serve its `tools` once
   * it confirms its sandbox again. A client that cannot do this cannot host the Conductor.
   */
  consoleAccess?(access?: { url: string; token: string; instructions?: string }): Promise<boolean>;
  close(): void;
}
/** A line-oriented connection to an Agent process; lines carry no terminator. */
export interface LineChannel {
  send(line: string): void;
  onLine(listener: (line: string) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}
/**
 * What a protocol client is told of its process: where it runs (`cwd`) and the model its launch
 * named, if any. `attached` says the channel reconnects to a process that reported in to an
 * earlier console: the client reads its state afresh, `dropped` lines it never sees (the holder's
 * replay overflowed) are resynced from the process, and `conversation` is the Conversation the
 * console last knew it on, for a protocol that does not say until a Turn starts.
 * `env` is the current profile's server read-view, not a holder launch environment. `role` is the
 * Agent's, on every process of it and every reattach to one, and `tools` the console's tools it
 * may use.
 */
export type StockOmxForkBoundary = Readonly<{ sourceThreadId: string; lastTurnId: string }>;
// the process owner supplies the mode that a sealed conductor client must verify
export type ClientContext = { cwd: string; env?: NodeJS.ProcessEnv; model?: ModelSetting; role?: 'conductor'; sandboxed?: boolean; attached?: { dropped: number; conversation?: string }; tools?: ConsoleTools; nativeCodex?: { resume?: string; sandbox?: string; approvalPolicy?: string; kind: 'codex' | 'omx'; nonce?: string; runtimeVersion?: string; quietRecovery?: true } };
/**
 * The console's tools an Agent may call, as the console decides them for that Agent: what the
 * Agent is told of them (its own identifiers), the MCP descriptors of those it may call now, and a
 * call's MCP result, which says when it was refused. A client whose protocol carries MCP serves
 * them to its Agent beside `ask_user`, a Conductor's only once its sandbox is confirmed (or at once
 * when reattached, since only a live Conductor is reattached to); a kind that takes them by token
 * (`toolsByToken`) gets none, its `instructions` going with its token (`consoleAccess`).
 */
export type ConsoleTools = { instructions: string; list(): Json[]; call(name: string, args: unknown): Promise<Json> };
/** A protocol client: it speaks one protocol over a channel and reports what it sees as events. */
export type ProtocolClient = (channel: LineChannel, emit: (event: StructuredEvent) => void, context: ClientContext) => StructuredConnection;

// Shaping a protocol's records into transcript items, shared by the protocol clients.
export type Json = { [key: string]: unknown };
export const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
export const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
/** A message's text: a string, or its text blocks joined. */
export const text = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.flatMap(block => isObject(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('') : '';
export const oneLine = (line: string): string => {
  const flat = line.replace(/\s+/gu, ' ').trim();
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
};
/** A tool call's one-line target: its first string argument. */
export const summary = (args: unknown): string => oneLine((isObject(args) ? Object.values(args).find((value): value is string => typeof value === 'string') : undefined) ?? '');
export const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
export const thousands = (tokens: number): string => `${Math.round(tokens / 1000)}k`;
export const outcome = (aborted: boolean, failed: boolean): 'done' | 'cancelled' | 'failed' => aborted ? 'cancelled' : failed ? 'failed' : 'done';
// the CLIs bound a tool's output (Pi to about 50 KiB); this guards every kept text against one that does not
const maxText = 64 * 1024;
export const bounded = (value: string): string => value.length > maxText ? value.slice(-maxText) : value;
/** What a tool call's line reads while its question waits in the Inline-question box. */
export const waitingForAnswer = 'waiting for your answer below';

/**
 * Split a byte stream into lines on LF only, dropping a CR before it. JSON may carry U+2028 and
 * U+2029 unescaped, so a generic line reader that also splits on those would corrupt records. A
 * line longer than `maxLine` characters (64 Mi) is cut there and the rest of it dropped, so no
 * line, nor output that never ends one, grows without bound.
 */
export function lineSplitter(onLine: (line: string) => void, maxLine = 64 * 1024 * 1024): { push(chunk: string): void } {
  let partial = '';
  // while the rest of a line already cut is dropped
  let cut = false;
  return {
    push(chunk) {
      // only the new chunk can hold the next LF, so a long line is scanned once
      let end = chunk.indexOf('\n');
      if (end !== -1) end += partial.length;
      partial += chunk;
      while (end !== -1) {
        if (cut) cut = false; else onLine(partial.slice(0, Math.min(end, maxLine)).replace(/\r$/u, ''));
        partial = partial.slice(end + 1);
        end = partial.indexOf('\n');
      }
      if (partial.length > maxLine) {
        if (!cut) onLine(partial.slice(0, maxLine));
        cut = true;
        partial = '';
      }
    }
  };
}

// the holder program beside this module: compiled JavaScript in a build, its TypeScript source
// (which Node runs directly) when the server runs from source
const holderEntry = (): string => {
  const compiled = fileURLToPath(new URL('./holder.js', import.meta.url));
  return existsSync(compiled) ? compiled : compiled.replace(/\.js$/u, '.ts');
};
/** The command running `argv` under the holder (ADR 0016), serving its stdio on `socket`. */
export const holderArgv = (socket: string, argv: readonly string[]): string[] => [process.execPath, holderEntry(), socket, '--', ...argv];

/**
 * The holder's answer to a connection, before any of its child's lines: the line it replays from,
 * and how many lines past the client's cursor it no longer had (the protocol client resyncs then).
 */
export type HolderHello = { holder: 1; pid: number; startTime?: string; from: number; dropped: number };

// options for opening a provisional holder data channel
type HolderConnectOptions = { from?: number; attempts?: number; intervalMs?: number; timeoutMs?: number; signal?: AbortSignal; pauseUntilSubscribed?: boolean };

/**
 * Connect to a holder's socket, retrying while the holder starts, having read `from` of its
 * child's lines already, and read its hello. Every later line is the child's, as the child wrote it.
 * `timeoutMs` bounds each connect and hello together, without multiplying the retry window.
 * `signal` cancels queued retries and remains effective until the socket closes.
 */
export async function connectHolder(path: string, { from = 0, attempts = 100, intervalMs = 100, timeoutMs = 1_000, signal, pauseUntilSubscribed = false }: HolderConnectOptions = {}): Promise<{ channel: LineChannel; hello: HolderHello } | undefined> {
  const deadline = performance.now() + attempts * intervalMs + timeoutMs;
  // a silent peer cannot reset the overall retry window
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const remaining = Math.ceil(deadline - performance.now());
    // a cancelled attempt must not acquire a holder writer
    if (signal?.aborted || remaining <= 0) return undefined;
    const connected = await holderChannel(connect(path), from, Math.min(timeoutMs, remaining), signal, pauseUntilSubscribed);
    // the socket abort listener has already detached a cancelled result
    if (signal?.aborted) return undefined;
    // a complete hello leaves the channel open for the protocol client
    if (connected !== undefined) return connected;
    // wait only when another attempt can still start
    if (attempt + 1 < attempts && deadline > performance.now()) {
      try { await delay(Math.min(intervalMs, Math.max(0, deadline - performance.now())), undefined, { signal }); }
      catch (error) {
        // aborting a retry delay is a normal refusal to connect
        if (signal?.aborted) return undefined;
        throw error;
      }
    }
  }
  return undefined;
}

// start collecting lines before the socket connects
function holderChannel(socket: Socket, from: number, timeoutMs: number, signal: AbortSignal | undefined, pauseUntilSubscribed: boolean): Promise<{ channel: LineChannel; hello: HolderHello } | undefined> {
  return new Promise(resolve => {
    const lineListeners: Array<(line: string) => void> = [];
    const closeListeners: Array<() => void> = [];
    const early: string[] = [];
    let hello: HolderHello | undefined;
    let closed = false;
    let pausedForSubscriber = false;
    // cancel the local transport without touching its holder
    const destroy = (): void => { socket.destroy(); };
    // cover both the socket connect and a missing hello
    const deadline = setTimeout(destroy, timeoutMs);
    const channel: LineChannel = {
      // forward complete frames only while the socket is open
      send(line) {
        // ignore writes after transport loss
        if (!socket.destroyed) socket.write(`${line}\n`);
      },
      // replay early lines in their original order
      onLine(listener) {
        lineListeners.push(listener);
        // drain the buffer once
        for (const line of early.splice(0)) listener(line);
        // receive the remaining replay only after the current read has drained
        if (pausedForSubscriber) {
          pausedForSubscriber = false;
          if (!socket.destroyed) socket.resume();
        }
      },
      // proof verification can finish after the close event
      onClose(listener) {
        // notify late subscribers instead of retaining them forever
        if (closed) listener(); else closeListeners.push(listener);
      },
      // detach an unused paused socket without waiting for unread data
      close() {
        if (pausedForSubscriber) destroy();
        else socket.end();
      }
    };
    // separate the initial holder frame from child output
    const lines = lineSplitter(line => {
      // discard trailing frames from a rejected socket read
      if (socket.destroyed) return;
      // the first frame must identify the holder protocol
      if (hello === undefined) {
        try { hello = JSON.parse(line) as HolderHello; } catch { socket.destroy(); return; }
        // a malformed hello cannot leave a live candidate behind
        if (hello?.holder !== 1) { hello = undefined; socket.destroy(); return; }
        clearTimeout(deadline);
        // apply socket backpressure before a slow owner check can accumulate replay
        if (pauseUntilSubscribed) {
          pausedForSubscriber = true;
          socket.pause();
        }
        resolve({ channel, hello });
        return;
      }
      // the caller may still be verifying native proof
      if (lineListeners.length === 0) early.push(line);
      // deliver child output without rewriting it
      for (const listener of lineListeners) listener(line);
    });
    socket.setEncoding('utf8');
    // send the requested replay cursor on connection
    socket.once('connect', () => {
      // cancellation may have raced the connect event
      if (!socket.destroyed) socket.write(`${JSON.stringify({ from })}\n`);
    });
    // frame the stream before a protocol client has subscribed
    socket.on('data', chunk => lines.push(chunk as unknown as string));
    // failures must release the candidate before a retry
    socket.on('error', destroy);
    // settle opening and notify active listeners exactly once
    socket.once('close', () => {
      closed = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', destroy);
      // a close before hello never grants a channel
      if (hello === undefined) resolve(undefined);
      // remove subscriptions before notifying them
      for (const listener of closeListeners.splice(0)) listener();
    });
    // keep cancellation armed after hello until the socket detaches
    signal?.addEventListener('abort', destroy, { once: true });
    // an already cancelled candidate never writes its cursor
    if (signal?.aborted) destroy();
  });
}
