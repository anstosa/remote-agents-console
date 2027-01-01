import { analyticsStamp, reportAnalytics, type AnalyticsActor, type AnalyticsNativeObserver, type AnalyticsQuestionType, type AnalyticsSourceObserver, type AnalyticsTarget } from '../analytics/sources.js';
import type { AgentUpdateManagedGate } from '../agent-updates/managed-gate.js';
import type { ManagedOmxQualification } from '../agent-updates/managed-omx-runtime.js';
import { validAutomationFootprint, validInstallationRoots, type AutomationFootprint } from '../agent-updates/automation-scope.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { bindCodexConductorBrowserAnswer, type CodexConductorBrowserAnswer } from '../auth/codex-conductor-answer.js';
import { open, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { gte, valid } from 'semver';
import { structuredAdapterFor } from '../adapters/registry.js';
import { codexFamily, type AdapterConfigs, type AgentKind, type AllowedModel, type PromptCommand, type SandboxSettings, type StructuredAdapter } from '../adapters/types.js';
import { notificationOwner, type Agent, type AgentLifecycle } from '../domain/models.js';
import type { ShapedQuestion } from '../adapters/types.js';
import { placeHostRoot, scratchProjectId, type Place } from '../places/places.js';
import { inheritedHomeEnvironment } from '../places/launch-home.js';
import { conversationEnvironment } from '../adapters/conversation-environment.js';
import { expandCommand, validConductorHolderRetirement, withoutFlags } from '../launch/service.js';
import { compileNativeLaunch, nativeSecurityManifest } from '../launch/native-options.js';
import type { NativeLaunchSecurity } from '../launch/options-types.js';
import { run } from '../tmux/command.js';
import { serverCheckout } from '../workspaces/server-checkout.js';
import { projectIdOf } from '../workspaces/resolver.js';
import { connectHolder, type AgentUsage, type AgentGoal, type AgentGoalUpdate, type NativeAgentCapabilities, type NativeAgentLifecycle, type NativeChildViewCandidate, type NativeCollaborationReadback, type NativeThreadRecap, type NativeThreadMemoryModeReceipt, type NativeBackgroundTerminalIdentity, type NativeBackgroundTerminalStopPreview, type NativeBackgroundTerminalStopReceipt, type NativeReadKind, type NativeReasoningSummary, type BackgroundTask, type CompactRequest, type ClientContext, type ConsoleTools, type HolderHello, type LineChannel, type PromptDisposition, type ModelInfo, type ModelSetting, type StructuredConnection, type StructuredEvent, type StructuredQuestion, type TranscriptItem, type TranscriptTool } from './structured.js';
import { agentPanel, launchOwnerCurrent, type InterruptOutcome, type LaunchOwnership, type QuestionAnswer, type TurnEvent } from './transport.js';
import { validPrompt } from '../prompts/validation.js';
import { nativeOperatorCommand, nativeServiceTierCatalog, type NativeCommandRow } from '../commands/native-actions.js';
import { nativeSkillSelection } from './native-skill-selection.js';
import { removeStagedAttachments, stagePromptAttachments, withAttachedFiles, type AttachmentStagingWorkspace } from '../prompts/attachments.js';
import type { StructuredRestartTarget, StructuredTurnTransport } from '../prompts/service.js';
import { promptScope, type PromptLabel } from '../prompts/queue.js';
import { setAside } from '../set-aside.js';
import { writePrivate } from '../settings/files.js';
import type { ReplySuggestionMessage, ReplySuggestionSource } from '../reply-suggestions/types.js';
import { piReplyRuntimeGeneration } from '../reply-suggestions/pi-runtime.js';
import { nativeReplyScope } from '../reply-suggestions/native-scope.js';
import { codexStructuredReplyConversation } from '../adapters/codex-conversations.js';
import { styledTerminalTail, type TerminalPreview } from '../adapters/terminal-preview.js';
import { screensaverRuntimeIdentity } from '../screensaver/identity.js';
import type { NativeQuestionLaunchContext, NativeQuestionProcessCompatibility } from '../agent-compatibility/contracts.js';
import { NativeQuestionAdmissionError, type NativeQuestionCompatibilityService } from '../agent-compatibility/service.js';
import { isNativeLaunchRefusal, NativeStructuredLaunchError } from './native-launch-error.js';
import { CodexConductorProviderUnavailable, codexConductorHolderRef, codexConductorRetirement, codexConductorStartupIntent,
  codexConductorStartupSchema, isCodexConductorHolderSelector, matchesCodexConductorIntent, sameCodexConductorHolder,
  validCodexConductorThread, type CodexConductorHolderRef, type CodexConductorProviderScope, type CodexConductorRetirement, type CodexConductorRoleProvider,
  type CodexConductorStartupBinding, type CodexConductorStartupIntent, type CodexConductorStartupSelection } from './codex-conductor-provider-contract.js';
import type { NativeAnswerJournal } from './native-answer-journal.js';
import type { NativeHookTrustService } from '../agent-compatibility/hook-trust.js';
import { bindNativeAnswerJournal } from './native-answer-binding.js';
import { createCodexAgentClient, type CodexAgentRuntimeVerification, type CodexAgentSchema } from './codex-agent.js';
import type { StructuredCalendarLifecycleEvent } from '../google-calendar/lifecycle.js';
import { nativeCodexLaunchContext, nativeCodexProcessSpec } from '../adapters/native-codex-launch.js';
import type { NativeOmxHolderControl, NativeOmxLaunchDescriptor } from '../adapters/native-omx-launch.js';
import { readNativeOmxReady, retireNativeOmxHolder, terminateNativeOmxHolder, validNativeOmxHolderControl } from './native-omx-host-client.js';
import type { MaintenanceGate } from '../maintenance/gate.js';
import { validStockOmxHolderControl, type StockOmxHolderControl, type StockOmxRuntimeProvider, type StockOmxStartupCloseResult, type StockOmxStartupIntent, type StockOmxStartupRecovery } from './stock-omx-provider-contract.js';
import { decodeStockOmxHolderEndpoint, StockOmxHolderRetirementError, type StockOmxHolderEndpoint } from './stock-omx-holder-control.js';
import type { NativeStockOmxProcessSpec } from '../adapters/native-codex-launch.js';
import { decodeStockOmxLaunchAttempt, type StockOmxContainedHolderRoute, type StockOmxLaunchAttempt } from './stock-omx-launch-attempt.js';

/**
 * Where a structured Agent's process runs: its holder's socket and tmux pane (ADR 0016), the
 * process's pid, and how many of its lines the console had read at its last idle point, which a
 * console that restarts reconnects from. `host` keeps a bridged pid out of the container's process
 * namespace: its exact tagged window is the only stop authority. `sandboxGeneration` binds a
 * bridged holder to the policy and trusted runtime it loaded.
 */
export type HolderRef = { agentId: string; socket: string; pane: string; tmuxSocket?: string; host?: true; sandboxGeneration?: string; pid?: number; startTime?: string; read?: number; nativeProof?: NativeQuestionProcessCompatibility; installationRoots?: readonly string[]; nativeOmx?: NativeOmxHolderControl; stockOmx?: StockOmxHolderControl; stockOmxHolder?: StockOmxHolderEndpoint; stockOmxAttempt?: StockOmxLaunchAttempt };
// preserve the legacy holder boundary for windows, watches and native workers
export type StructuredOwnerRef = HolderRef | CodexConductorHolderRef;

// protected selectors cannot be reinterpreted as legacy tmux ownership
function legacyHolder(holder: StructuredOwnerRef | undefined): HolderRef | undefined {
  return holder === undefined || isCodexConductorHolderSelector(holder) ? undefined : holder as HolderRef;
}

// only the codex role, never an ordinary codex agent, uses the protected provider
function codexConductorRole(kind: AgentKind, role: 'conductor' | undefined): boolean { return kind === 'codex' && role === 'conductor'; }

/** Whether a holder's process has exited, with its exit status. */
export type HolderStatus = { dead: boolean; status?: number };
/** Kernel births captured from one admitted pane before predecessor retirement. */
export type ConductorHolderRetirement = Readonly<{
  bootId: string;
  pidNamespace: string;
  socket: string;
  device: string;
  inode: string;
  // the configured host spelling and its independently observed socket identity
  hostSocket?: Readonly<{ path: string; device: string; inode: string }>;
  server: Readonly<{ pid: number; startTime: string }>;
  // exact direct agent first and pane process last, with its holder between them
  ancestry: readonly Readonly<{ pid: number; startTime: string }>[];
  // present only when every live ancestor belonged to the pane's own linux session
  paneSession?: number;
  // tmux keeps the tty spelling even when the dead pane no longer exposes a pid
  paneTty?: string;
}>;
// retained live provenance does not revoke access or authorize a stop on its own
type LegacyConductorOwnership = Readonly<{
  kind: 'pi' | 'claude'; placeId: string; home: string; conversationId: string;
  holder: Readonly<Pick<HolderRef, 'agentId' | 'pane' | 'socket' | 'tmuxSocket' | 'host' | 'sandboxGeneration' | 'pid' | 'startTime'>>;
  proof: ConductorHolderRetirement;
}>;

// exclude the moving replay cursor from the immutable holder route
function legacyConductorRoute(holder: HolderRef): LegacyConductorOwnership['holder'] {
  const { agentId, pane, socket, tmuxSocket, host, sandboxGeneration, pid, startTime } = holder;
  return { agentId, pane, socket, ...(tmuxSocket === undefined ? {} : { tmuxSocket }), ...(host === undefined ? {} : { host }),
    ...(sandboxGeneration === undefined ? {} : { sandboxGeneration }), ...(pid === undefined ? {} : { pid }), ...(startTime === undefined ? {} : { startTime }) };
}
/** The command a holder runs: the program and its arguments, its environment, and the setup run first. */
export type HolderLaunch = { kind?: AgentKind; program: string; args: string[]; env: Record<string, string>; setup?: string; diagnostic?: true; nativeOmx?: NativeOmxLaunchDescriptor; stockOmxHolder?: Readonly<{ stateRoot: string; attempt?: StockOmxLaunchAttempt; spec?: NativeStockOmxProcessSpec }> };
/**
 * A structured Agent as the console stores it, from launch until Close: its kind, Place, whether
 * it is Sandboxed, its current Conversation, its holder, its lifecycle, who launched it and its
 * role (the Conductor's). `access` is the hash of the console MCP token its current process holds,
 * while it runs.
 */
/** Durable RAC-request-to-native-turn correlation, scoped to one holder generation. */
type CalendarActivity = { activityId: string; clientUserMessageId: string; conversationId: string; processGeneration: number; turnId?: string;
  retainedRecovery?: true; captureUnavailable?: true; startedAt?: number; question?: { requestId: string | number; itemId: string; openedAt: number; resolvedAt?: number };
  terminal?: { at: number; outcome: Extract<NativeAgentLifecycle, { type: 'settled' }>['outcome'] } };
type SettledCalendarEvent = Extract<StructuredCalendarLifecycleEvent, { type: 'settled' }>;
type StartedCalendarEvent = Extract<StructuredCalendarLifecycleEvent, { type: 'started' }>;
type QuestionCalendarEvent = Extract<StructuredCalendarLifecycleEvent, { type: 'question-opened' | 'question-resolved' }>;
type WitnessedExitOwner = Readonly<{ original: string | undefined; recovery: string | undefined }>;
type CalendarOwner = Readonly<Pick<SettledCalendarEvent, 'activityId' | 'processProofId' | 'holderPid' | 'holderStartTime'>>;
type UnavailableCalendarEvent = Omit<SettledCalendarEvent, 'type' | 'outcome' | 'at'>;
// persist the first recovered start before native input can take effect
type RetainedIdleAttempt = Readonly<{ clientUserMessageId: string; conversationId: string; processGeneration: number; activityId?: string; consumed?: true; adoptedTurnId?: string; submittedText?: string; noWire?: true }>;
// one wire attempt permitted by a live idle observation
type RetainedIdleDispatch = {
  clientUserMessageId: string;
  attempt: RetainedIdleAttempt;
  attempted?: true;
  wireTurnId?: string;
  turnId?: string;
  echo?: { turnId: string; itemId: string };
  terminal?: Extract<StructuredEvent, { type: 'turn' }>;
  adopted?: true;
  unconfirmed?: true;
};
type RetainedIdleEvidence = { conversationId: string; generation: number; connection: StructuredConnection; turnRevision: number; current(): boolean; dispatch?: RetainedIdleDispatch };
type OwnedNativeTerminal = Exclude<TurnEvent, { type: 'started' | 'exited' }>;
// a managed echo establishes one outcome lookup without any later control authority
type OwnedNativeTurn = Readonly<{ promptId: string; turnId: string; userItemId: string; conversationId: string; processGeneration: number; turnRevision: number; ownerProof: string; terminal?: OwnedNativeTerminal; acknowledged?: true }>;
// keep old outcome ownership separate from the replacement's live control authority
type GuardedColdResume = Readonly<{ conversationId: string; sourceGeneration: number; sourceProof: string; retiredGeneration: number; successorGeneration?: number; successorProof?: string; calendarOwner?: CalendarOwner }>;
// retain the selected thread and the protected predecessor through a failed replacement
type ConductorSandboxTransition = Readonly<{ from: boolean; to: boolean; conversation: string; source?: CodexConductorStartupBinding }>;
export type StructuredRecord = { id: string; kind: AgentKind; placeId: string; home: string; sandboxed: boolean; security?: NativeLaunchSecurity; model?: ModelSetting; conversationId?: string; holder?: StructuredOwnerRef; codexConductorIntent?: CodexConductorStartupIntent; legacyConductorOwnership?: LegacyConductorOwnership; conductorRetirement?: unknown; conductorSandboxTransition?: ConductorSandboxTransition; stockOmxClear?: { conversationId: string; processGeneration: number }; stockOmxIntent?: StockOmxStartupIntent; lifecycle: AgentLifecycle; reason?: string; origin: 'operator' | { conductor: string } | { davo: string }; role?: 'conductor'; access?: string; launchedAt: number; version?: string; toolingVersion?: string; processGeneration?: number; deliverySelectionRevision?: unknown; turnRevision?: number; turnEventRevision?: number; turnState?: 'idle' | 'working' | 'unknown'; turnNativeId?: string; turnNativeRevision?: number; turnConversationId?: string; turnUncertain?: boolean; retainedIdleAttempt?: unknown; ownedNativeTurn?: unknown; guardedColdResume?: unknown; calendarActivity?: CalendarActivity; lifecycleCommand?: { commandId: string; expectedGeneration: number; effectGeneration?: number; startupAttemptId?: string } };
/** Exact selected-owner evidence emitted only by a successful conversation reset. */
export type StructuredConversationResetReceipt = { agentId: string; mode: 'in-process' | 'stock-owner-replacement' | 'codex-conductor-owner-replacement'; before: { conversationId: string; processKey: string }; after: { conversationId: string; processKey: string } };
/**
 * What a launch starts: one process of `kind` at `place`, for the Agent `id`, on a new
 * Conversation (on `model` when Allowed models are configured) or resuming the Conversation `resume`,
 * Sandboxed or not, with the Launch menu's native `security` choice (kept on the record, so a
 * restart keeps it), the nonce its launch report must echo, and the console's tools it may use.
 */
export type StructuredLaunch = { id: string; kind: AgentKind; place: Place; resume?: string; continue?: true; model?: ModelSetting; sandboxed: boolean; security?: NativeLaunchSecurity; nonce: string; role?: 'conductor'; tools?: ConsoleTools; nativeAdmission?: NativeQuestionProcessCompatibility; bindStockOmxIntent?: (intent: StockOmxStartupIntent) => Promise<boolean>; stageStockOmxHolder?: (holder: HolderRef) => Promise<boolean>; guardedColdResume?: true };
/** One line between the console and an Agent's process, as it went over the wire. */
export type RawLine = { from: 'agent' | 'console'; line: string };
/**
 * A running process the console is connected to, how many of its lines the console has read, the
 * latest lines either way (Raw events), and, reattached, how many lines it could not replay.
 */
// `notice` is what the Agent should show about how its process was launched
export type StructuredProcess<H extends StructuredOwnerRef = HolderRef> = { connection: StructuredConnection; holder: H; cursor?: () => number; raw?: () => readonly RawLine[]; dropped?: number; notice?: string; replyRuntimeGeneration?: string; toolingVersion?: () => string | undefined; releaseAdmission?: () => void };
export type ManagedOmxRestart = Readonly<{ sourceGeneration: string; conversation: string; target: ManagedOmxQualification; authorize(): boolean }>;
type RelaunchSettings = { managedOmx?: ManagedOmxRestart; commandId?: string; model?: ModelSetting; located?: boolean; requireConversation?: boolean; freshConversation?: boolean; retainLaunchRefusal?: boolean; guardedColdResume?: GuardedColdResume; heldRecovery?: { key: string; current(): boolean }; signal?: AbortSignal };
/** Starts, reads and stops structured Agent processes; the holder in tmux outside tests. */
export interface StructuredProcesses {
  /** the only launch, recovery and retirement owner for a protected codex conductor */
  codexConductor?: CodexConductorRoleProvider;
  /** This process set has the durable stock startup-intent recovery contract. */
  stockOmxStartup?: true;
  /** Read-only routing check before a stock resume can retire its source. */
  preflightStockOmxResume?(conversation: string, source?: HolderRef): Promise<void>;
  /** the current configured profile's server-readable conversation store */
  conversationEnvironment?(kind: AgentKind): NodeJS.ProcessEnv;
  /** Check exact installed admission before replacing an existing proven native holder. */
  admitNative?(kind: 'codex' | 'omx', place: Place, model?: ModelSetting, security?: NativeLaunchSecurity): Promise<NativeQuestionProcessCompatibility | undefined>;
  /** consume only the exact managed stock qualification without changing profile trust */
  admitManagedOmx?(place: Place, model: ModelSetting | undefined, security: NativeLaunchSecurity | undefined, target: ManagedOmxQualification): Promise<NativeQuestionProcessCompatibility | undefined>;
  /** Release a replacement preflight lease after it can no longer create a child. */
  releaseNative?(proof: NativeQuestionProcessCompatibility): void;
  /** Verify the actual committed stock owner before exposing a selected conversation. */
  stockOmxReady?(holder: HolderRef, conversation: string, workspace: string): Promise<StockOmxHolderControl | undefined>;
  /** verify only the exact committed child for read-only reply source observation */
  stockOmxReplySourceProcess?: NonNullable<StockOmxRuntimeProvider['replySourceProcess']>;
  /** Recover only one already-staged stock launch without creating another writer. */
  recoverStockOmx?(holder: HolderRef, workspace: string): Promise<StockOmxStartupRecovery | undefined>;
  /** Recover one persisted pre-holder stock launch intent without discovering unrelated roots. */
  recoverStockOmxIntent?(agentId: string, workspace: string, intent: StockOmxStartupIntent): Promise<StockOmxStartupRecovery | undefined>;
  /** Close one persisted pre-holder startup only after exact provider settlement. */
  closeStockOmxIntent?(agentId: string, workspace: string, intent: StockOmxStartupIntent): Promise<StockOmxStartupCloseResult | undefined>;
  /** Fork through a retired creator wrapper without changing the source writer. */
  forkStockOmx?(holder: HolderRef, boundary: import('./structured.js').StockOmxForkBoundary, place: Place): Promise<string | undefined>;
  /** Start the process and connect its protocol client, which reports through `emit`. */
  start(launch: StructuredLaunch, emit: (event: StructuredEvent) => void): Promise<StructuredProcess | undefined>;
  /**
   * Connect again to a process this console started before it restarted, from the lines it had
   * read (`holder.read`), running in `cwd` on the Conversation the console last knew, with the
   * console's tools it may use; undefined when the process is gone.
   */
  attach(holder: HolderRef, kind: AgentKind, emit: (event: StructuredEvent) => void, at: { cwd: string; conversation?: string; version?: string; role?: 'conductor'; sandboxed?: boolean; tools?: ConsoleTools; signal?: AbortSignal; guardedColdResume?: true }): Promise<StructuredProcess | undefined>;
  /** Read the exact tagged holder's liveness without connecting to its protocol. */
  holderRunning?(holder: HolderRef): Promise<boolean>;
  /** The current bridged sandbox/runtime generation, or undefined when it cannot be proven. */
  sandboxGeneration?(kind: AgentKind): Promise<string | undefined>;
  /** The process's recent stderr, shown when it fails: what its holder window shows, its last `lines` (40). */
  stderr(holder: HolderRef, lines?: number): Promise<string | undefined>;
  /** Stop the process and remove its holder, then run its kind's teardown in its home. */
  stop(holder: HolderRef, agent: { kind: AgentKind; home: string }): Promise<void>;
  /** Capture the exact predecessor without performing any retirement effect. */
  prepareConductorRetirement?(holder: HolderRef, kind: AgentKind): Promise<ConductorHolderRetirement | undefined>;
  verifyExitedConductor?(holder: HolderRef, proof: ConductorHolderRetirement, kind: AgentKind): Promise<boolean>;
  /** Recheck the persisted capture after revocation, and prove the exact predecessor terminal. */
  retireConductor?(holder: HolderRef, proof: ConductorHolderRetirement, kind: AgentKind): Promise<boolean>;
}
/** Opens, reads and removes holder windows in a Place's Workspace session. */
export interface HolderWindows {
  /** Reserve one private armed stock OMX launch attempt before a holder can spawn. */
  reserveStockOmxAttempt?(place: Place, agentId: string, stateRoot: string): Promise<StockOmxLaunchAttempt | undefined>;
  /** Close only the exact pre-respawn tagged pane retained by one contained attempt. */
  closeStockOmxAttemptRoute?(attempt: StockOmxLaunchAttempt, route: StockOmxContainedHolderRoute): Promise<boolean>;
  openHolderWindow(place: Place, agentId: string, launch: HolderLaunch): Promise<HolderRef | undefined>;
  captureHolder(holder: HolderRef, lines?: number): Promise<string | undefined>;
  holderRunning(holder: HolderRef): Promise<boolean>;
  closeHolder(holder: HolderRef): Promise<void>;
  /** Capture and retire only the exact predecessor of a role cutover. */
  prepareConductorRetirement?(holder: HolderRef): Promise<ConductorHolderRetirement | undefined>;
  verifyExitedConductor?(holder: HolderRef, proof: ConductorHolderRetirement): Promise<boolean>;
  retireConductor?(holder: HolderRef, proof: ConductorHolderRetirement): Promise<boolean>;
  /** Run the configured teardown after exactly this holder was closed. */
  runHolderTeardown?(holder: HolderRef, kind: AgentKind, home: string): Promise<boolean>;
  /** The current bridged sandbox/runtime generation, or undefined off bridge. */
  holderGeneration?(kind: AgentKind): Promise<string | undefined>;
}

const running = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
// SIGTERM a process, and SIGKILL it if it is still running after the grace
async function terminate(pid: number, graceMs = 5_000): Promise<void> {
  try { process.kill(pid, 'SIGTERM'); } catch { return; }
  for (const deadline = Date.now() + graceMs; Date.now() < deadline && running(pid);) await new Promise(resolve => setTimeout(resolve, 100));
  if (running(pid)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
}

// the Raw events kept per Agent, each line cut short
const maxRawLines = 500;
const maxRawLine = 4_096;
// a protocol client over a holder connection, counting the child's lines it reads from the
// holder's cursor and keeping the latest lines either way
export function clientOver(adapter: StructuredAdapter, holder: HolderRef, { channel, hello }: { channel: LineChannel; hello: HolderHello }, emit: (event: StructuredEvent) => void, context: ClientContext): StructuredProcess {
  let read = hello.from;
  const raw: RawLine[] = [];
  const keep = (from: RawLine['from'], line: string) => {
    // native request and answer payloads never enter the raw diagnostic surface
    if (adapter.kind === 'codex' || adapter.kind === 'omx') return;
    raw.push({ from, line: line.slice(0, maxRawLine) }); raw.splice(0, raw.length - maxRawLines);
  };
  const counted: LineChannel = { ...channel, send: line => { keep('console', line); channel.send(line); }, onLine: listener => channel.onLine(line => { read += 1; keep('agent', line); listener(line); }) };
  // the pid is signalled on Close, so only a real one is kept
  const process = Number.isSafeInteger(hello.pid) && hello.pid > 1 ? { pid: hello.pid, ...(typeof hello.startTime === 'string' && /^\d+$/u.test(hello.startTime) ? { startTime: hello.startTime } : {}) } : {};
  return { holder: { ...holder, ...process }, connection: adapter.client(counted, emit, context), cursor: () => read, raw: () => raw,
    ...(context.attached === undefined ? {} : { dropped: context.attached.dropped }) };
}

/**
 * The structured Agents' processes, each run under a holder in its Place's Workspace session.
 * `files` are the kind's console-rendered files, and `home` the launch account's home where the
 * operator's `env` names none. The operator's `env` cannot replace what the Adapter composes from
 * them and the launch (its sandbox policy, the nonce its report must echo).
 */
export type NativeCodexRuntime = { compatibility: NativeQuestionCompatibilityService; journal: NativeAnswerJournal; hookTrust?: NativeHookTrustService; stockOmx?: StockOmxRuntimeProvider; stockOmxHookTrust?: NativeHookTrustService; verifyChild: (proof: NativeQuestionProcessCompatibility, hello: HolderHello) => Promise<boolean | { installationRoots: readonly string[] }>; verifyRuntime: (proof: NativeQuestionProcessCompatibility, context: NativeQuestionLaunchContext, hello: HolderHello, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>) => Promise<boolean>; verifyRuntimeCapabilities?: (proof: NativeQuestionProcessCompatibility, context: NativeQuestionLaunchContext, hello: HolderHello, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>) => Promise<CodexAgentRuntimeVerification>; verifyReattachedCapabilities?: (proof: NativeQuestionProcessCompatibility, hello: HolderHello, version: string | undefined, cwd: string, request: (method: string, params?: unknown) => Promise<unknown>) => Promise<Partial<CodexAgentSchema> | undefined> };

export function holderProcesses(windows: HolderWindows, configs: AdapterConfigs, files: (kind: AgentKind) => Promise<Record<string, string> | undefined> = async () => undefined, home?: string, sandbox: (kind: AgentKind) => SandboxSettings | undefined = () => undefined, native?: NativeCodexRuntime, codexConductor?: CodexConductorRoleProvider): StructuredProcesses {
  // share current-profile lookup across start, switching and reattachment
  const environment = (kind: AgentKind): NodeJS.ProcessEnv => conversationEnvironment(kind, configs[kind]?.env, home, home);
  // hold configured teardown until a durable at-most-once teardown receipt exists
  const canRetireConductor = (kind: AgentKind): boolean => (kind === 'pi' || kind === 'claude') && !configs[kind]?.teardown?.trim();
  // consume an exact installed admission before any managed native holder can be created
  // preserve actionable content-free admission stages without widening authority
  const refusedAdmission = (reason: NativeQuestionAdmissionError['reason']): NativeStructuredLaunchError =>
    new NativeStructuredLaunchError(reason === 'host_bridge_build_mismatch' || reason === 'omx_workflow_launch_unproved' ? reason : reason === 'installed_context_changed' ? 'native_admission_changed' : reason === 'compatibility_store_unavailable' ? 'native_admission_store_unavailable' : reason === 'compatibility_probe_unavailable' ? 'native_admission_probe_unavailable' : 'native_admission_refused');
  const admitNative = async (kind: 'codex' | 'omx', place: Place, model?: ModelSetting, security?: NativeLaunchSecurity): Promise<NativeQuestionProcessCompatibility | undefined> => {
    if (native === undefined) throw new NativeStructuredLaunchError('native_runtime_unavailable');
    // only the independently qualified provider may admit a real stock wrapper
    if (kind === 'omx' && native.stockOmx !== undefined) return await native.stockOmx.admit(place, model, security);
    const spec = nativeCodexProcessSpec(configs, kind, { responseOrigin: place.responseOrigin, ...(model === undefined ? {} : { model }), ...(security === undefined ? {} : { security }) });
    const context = nativeCodexLaunchContext(place.home, spec, security);
    // trust only verified tooling before compatibility captures the effective profile
    await native.hookTrust?.autoTrust(kind, context);
    const prepared = await native.compatibility.prepareLaunch(kind, context);
    // allow the operator to remedy the one reviewed trust refusal
    if (prepared.state === 'refused' && prepared.readiness.state === 'unavailable' && prepared.readiness.reason === 'omx_hook_trust_required' && kind === 'omx') throw new NativeQuestionAdmissionError(prepared.readiness.reason);
    if (prepared.state !== 'admitted') throw refusedAdmission(prepared.readiness.state === 'unavailable' ? prepared.readiness.reason : 'invalid_admission');
    return await native.compatibility.consumeLaunchAdmission(prepared.admission);
  };
  return {
    ...(codexConductor === undefined ? {} : { codexConductor }),
    conversationEnvironment: environment,
    holderRunning: holder => windows.holderRunning(holder),
    // only the legacy Pi and Claude providers may use tmux predecessor retirement
    async prepareConductorRetirement(holder, kind) {
      return canRetireConductor(kind) ? await windows.prepareConductorRetirement?.(holder) : undefined;
    },
    // require the same adapter and kernel route before revoking a naturally exited owner
    async verifyExitedConductor(holder, proof, kind) {
      return canRetireConductor(kind) && await windows.verifyExitedConductor?.(holder, proof) === true;
    },
    // no generic stop fallback can prove a Conductor terminal
    async retireConductor(holder, proof, kind) {
      return canRetireConductor(kind) && await windows.retireConductor?.(holder, proof) === true;
    },
    admitNative,
    // managed replacement never falls back to a trust-mutating ordinary admission
    admitManagedOmx: async (place, model, security, target) => await native?.stockOmx?.admitManagedUpdate?.(place, model, security, target),
    releaseNative: proof => { if (proof.kind === 'omx' && native?.stockOmx !== undefined) native.stockOmx.release(proof); else native?.compatibility.releaseLaunchProof(proof); },
    ...(native?.stockOmx === undefined ? {} : {
      stockOmxStartup: true as const,
      // verify routing through the same provider that will launch the replacement
      preflightStockOmxResume: (conversation, source) => native.stockOmx!.preflightResume(conversation, source),
      stockOmxReady: (holder, conversation, workspace) => native.stockOmx!.ready(holder, conversation, workspace),
      // observe the existing stock child without native protocol attachment
      stockOmxReplySourceProcess: async (holder, conversation, workspace) => await native.stockOmx!.replySourceProcess?.(holder, conversation, workspace),
      recoverStockOmx: (holder, workspace) => native.stockOmx!.recover(holder, workspace),
      recoverStockOmxIntent: (agentId, workspace, intent) => native.stockOmx!.recoverIntent(agentId, workspace, intent),
      closeStockOmxIntent: (agentId, workspace, intent) => native.stockOmx!.closeIntent(agentId, workspace, intent),
      forkStockOmx: (holder, boundary, place) => native.stockOmx!.fork(holder, boundary, place),
    }),
    // resolve history before creating a holder
    async start({ id, kind, place, resume, continue: latest, model, sandboxed, security, nonce, role, tools, nativeAdmission, bindStockOmxIntent, stageStockOmxHolder, guardedColdResume }, emit) {
      // protected starts use only the dedicated provider and its durable startup callbacks
      if (codexConductorRole(kind, role)) throw new CodexConductorProviderUnavailable();
      const adapter = structuredAdapterFor(kind);
      const configured = configs[kind];
      if (adapter === undefined || configured?.launchable !== true) return undefined;
      const replyRuntimeGeneration = kind === 'pi' ? await piReplyRuntimeGeneration(configured, home) : undefined;
      // one path namespace must drive session lookup, policy checks and the host process
      if (process.env.RAC_HOST_TMUX_DIR !== undefined && place.home !== placeHostRoot(place)) {
        if (codexFamily(kind)) throw new NativeStructuredLaunchError('native_workspace_alias_unavailable');
        console.warn(`[structured] ${place.home}: aliased host paths cannot launch ${kind}`);
        return undefined;
      }
      const env = environment(kind);
      const located = resume === undefined ? undefined : await adapter.conversations.locate(resume, place.home, env);
      if (resume !== undefined && located === undefined) return undefined;
      // a kind that names the latest Conversation itself resumes it, or starts a new one
      const latestId = resume === undefined && latest === true && adapter.conversations.latest !== undefined ? await adapter.conversations.latest(place.home, env) : undefined;
      const resumed = located ?? latestId;
      // this branch cannot silently revert to a plain Codex holder on failure
      if (kind === 'omx' && native?.stockOmx !== undefined) {
        if (role !== undefined || sandboxed) throw new NativeStructuredLaunchError('native_launch_policy_unsupported');
        const boundIntent: StockOmxStartupIntent = resumed === undefined
          ? { schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' }
          : { schema: 'rac-stock-omx-startup-intent/v1', operation: 'resume', conversation: resumed };
        // latest resolution is read-only, but its exact result must be durable before provider effects
        if (bindStockOmxIntent === undefined || !await bindStockOmxIntent(boundIntent)) throw new NativeStructuredLaunchError('omx_workflow_launch_unproved');
        return await native.stockOmx.start({ id, kind, place, ...(resumed === undefined ? {} : { resume: resumed }), ...(model === undefined ? {} : { model }), sandboxed, ...(security === undefined ? {} : { security }), nonce, ...(tools === undefined ? {} : { tools }), ...(nativeAdmission === undefined ? {} : { nativeAdmission }), ...(stageStockOmxHolder === undefined ? {} : { stageStockOmxHolder }), ...(guardedColdResume === undefined ? {} : { guardedColdResume }) }, emit);
      }
      // both Codex kinds use the direct native process and never fall back to a terminal launch
      if (kind === 'codex' || kind === 'omx') {
        if (native === undefined) throw new NativeStructuredLaunchError('native_runtime_unavailable');
        if (role !== undefined || sandboxed) throw new NativeStructuredLaunchError('native_launch_policy_unsupported');
        // re-discover at creation even after a replacement preflight; updates may race holder shutdown
        const proof = await admitNative(kind, place, model, security).catch(error => {
          // preserve the fixed trust remedy but never expose an arbitrary native error
          if (error instanceof NativeQuestionAdmissionError && error.reason === 'omx_hook_trust_required') throw error;
          if (error instanceof NativeQuestionAdmissionError) throw refusedAdmission(error.reason);
          if (error instanceof NativeStructuredLaunchError) throw error;
          throw new NativeStructuredLaunchError('native_launch_spec_invalid');
        });
        let adopted = false;
        try {
          if (nativeAdmission !== undefined && (proof?.processLaunchGeneration !== nativeAdmission.processLaunchGeneration || proof.contextClass !== nativeAdmission.contextClass)) throw new NativeStructuredLaunchError('native_admission_changed');
          if (proof === undefined || proof.kind !== kind || !await native.compatibility.verifyLiveProof(proof).catch(() => false)) throw new NativeStructuredLaunchError('native_admission_refused');
          // a metadata-only proof is not genuine OMX owner authority; the direct path stays refused
          if (kind === 'omx') throw new NativeStructuredLaunchError('omx_workflow_launch_unproved');
          const spec = nativeCodexProcessSpec(configs, kind, { responseOrigin: place.responseOrigin, ...(model === undefined ? {} : { model }), ...(security === undefined ? {} : { security }) });
          const holder = await windows.openHolderWindow(place, id, { kind, program: spec.program, args: spec.args, env: spec.env, ...(spec.setup === undefined ? {} : { setup: spec.setup }) }).catch(() => undefined);
          if (holder === undefined) throw new NativeStructuredLaunchError('native_holder_open_failed');
          const connected = await connectHolder(holder.socket, { attempts: 300 }).catch(() => undefined);
          if (connected === undefined || connected.hello.startTime === undefined || !Number.isSafeInteger(connected.hello.pid) || connected.hello.pid <= 1) { const cleaned = await windows.closeHolder(holder).then(() => true, () => false); throw new NativeStructuredLaunchError(cleaned ? 'native_holder_connect_failed' : 'native_holder_cleanup_failed'); }
          // prove the actual spawned executable and detached environment before initializing it
          const verified = await native.verifyChild(proof, connected.hello).catch(() => false as const);
          // reject a failed executable proof before exposing the connection
          if (!verified) { connected.channel.close(); const cleaned = await windows.closeHolder(holder).then(() => true, () => false); throw new NativeStructuredLaunchError(cleaned ? 'native_spawn_verification_failed' : 'native_holder_cleanup_failed'); }
          const binding = bindNativeAnswerJournal(native.journal, proof, { pid: connected.hello.pid, startTime: connected.hello.startTime });
          const context = nativeCodexLaunchContext(place.home, spec, security);
          // reproduce full metadata on this same app-server before its first thread starts
          const client = createCodexAgentClient({ ...binding, verifyNativeRuntime: (initialized, request) => (native.verifyRuntimeCapabilities ?? native.verifyRuntime)(proof, context, connected.hello, initialized, request) });
          const process = clientOver({ ...adapter, client }, { ...holder, nativeProof: proof, ...(verified === true ? {} : verified) }, connected, emit, { cwd: place.home, env, ...(spec.model === undefined ? {} : { model: spec.model }), nativeCodex: { kind, nonce, ...(resumed === undefined ? {} : { resume: resumed }), ...(spec.sandbox === undefined ? {} : { sandbox: spec.sandbox }), ...(spec.approvalPolicy === undefined ? {} : { approvalPolicy: spec.approvalPolicy }) } });
          adopted = true;
          return { ...process, releaseAdmission: () => native.compatibility.releaseLaunchProof(proof!) };
        } finally {
          // a failed creation or refusal releases the exact in-flight proof
          if (!adopted && proof !== undefined) native.compatibility.releaseLaunchProof(proof);
        }
      }
      const continues = latest === true && adapter.conversations.latest === undefined;
      const allowed = configured.allowedModels ?? (model === undefined ? [] : [{ model: model.model }]);
      const rendered = await files(kind);
      const settings = sandbox(kind);
      // a kind that takes the console's tools by token is given them with its token, not over its protocol
      const byToken = tools !== undefined && adapter.toolsByToken === true;
      const spec = adapter.launch({ cwd: place.home, sandboxed, nonce, ...(place.responseOrigin === undefined ? {} : { responseOrigin: place.responseOrigin }), ...(role === undefined ? {} : { role }), ...(byToken ? { consoleTools: true as const } : {}), ...(rendered === undefined ? {} : { files: rendered }), ...(settings === undefined ? {} : { sandbox: settings }), stateDirectory: adapter.conversations.stateDirectory(env), ...(resumed === undefined ? {} : { resume: resumed }), ...(continues ? { continue: true as const } : {}), ...(allowed.length === 0 ? {} : { models: { allowed: allowed.map(entry => entry.model), ...(model === undefined ? {} : { start: model }) } }) });
      // the operator's arguments, less what the launch composes itself (whatever the boot dropped,
      // for the Transport configured then), and the model and Launch menu choices, composed as for a
      // pane; a sealed launch takes only its model
      const sealed = spec.sealed === true;
      const chosen = sealed ? undefined : security;
      const choice = model === undefined && chosen === undefined ? undefined : { ...(model === undefined ? {} : { model }), ...(chosen === undefined ? {} : { security: chosen }) };
      // in a folder the CLI does not trust yet, its restrictions replace the operator's and come last
      const untrusted = sealed ? undefined : await adapter.untrusted?.(place.home, inheritedHomeEnvironment(configured.env, home));
      const operatorArgs = sealed ? [] : [adapter.conflictingArgs, untrusted?.reserved].reduce((args, reserved) => reserved === undefined ? args : withoutFlags(args, reserved), configured.args);
      const compiled = compileNativeLaunch(kind, { mode: resumed !== undefined ? 'resume' : continues ? 'continue' : 'fresh', ...(resumed === undefined ? {} : { conversationId: resumed }) }, operatorArgs, choice, spec).args;
      const args = untrusted === undefined ? compiled : [...compiled, ...untrusted.args];
      const holder = await windows.openHolderWindow(place, id, { kind, program: configured.program, args, env: { ...configured.env, ...spec.env }, ...(configured.setup === undefined ? {} : { setup: configured.setup }) });
      if (holder === undefined) return undefined;
      // a holder that a slow login shell or setup holds up is waited for as long as its launch
      // report is (30 s), not given up on first
      const connected = await connectHolder(holder.socket, { attempts: 300 });
      if (connected === undefined) { await windows.closeHolder(holder); return undefined; }
      // verify this launch's selected role mode over the protocol
      return { ...clientOver(adapter, holder, connected, emit, { cwd: place.home, env, ...(model === undefined ? {} : { model }), ...(role === undefined ? {} : { role, sandboxed }), ...(tools === undefined || byToken ? {} : { tools }) }), ...(untrusted === undefined ? {} : { notice: untrusted.notice }), ...(replyRuntimeGeneration === undefined ? {} : { replyRuntimeGeneration }) };
    },
    // restore profile-bound history after reconnecting
    async attach(holder, kind, emit, { cwd, conversation, version, role, sandboxed, tools, signal, guardedColdResume }) {
      // a protected role never contacts a legacy endpoint, even for read-only recovery
      if (codexConductorRole(kind, role) || isCodexConductorHolderSelector(holder)) return undefined;
      // expired recovery cannot contact a holder or construct a protocol client
      if (signal?.aborted === true) return undefined;
      // stock owner records are never interpreted by the old patched or plain paths
      if (holder.stockOmx !== undefined) {
        if (kind !== 'omx' || role !== undefined || native?.stockOmx === undefined) return undefined;
        return await native.stockOmx.attach(holder, emit, { cwd, ...(conversation === undefined ? {} : { conversation }), ...(version === undefined ? {} : { version }), ...(signal === undefined ? {} : { signal }), ...(guardedColdResume === undefined ? {} : { guardedColdResume }) });
      }
      const adapter = structuredAdapterFor(kind);
      // a holder that is gone, or not this Agent's any more, is never reached
      if (adapter === undefined || !await windows.holderRunning(holder) || signal?.aborted) return undefined;
      const connected = await connectHolder(holder.socket, { from: holder.read ?? 0, attempts: 3, ...(signal === undefined ? {} : { signal }) });
      // current installed changes do not invalidate a proven already-running child
      if (kind === 'codex' || kind === 'omx') {
        const proof = holder.nativeProof;
        if (native === undefined || proof === undefined || proof.kind !== kind || !await native.compatibility.verifyLiveProof(proof) || signal?.aborted || connected === undefined || connected.hello.pid !== holder.pid || connected.hello.startTime === undefined || connected.hello.startTime !== holder.startTime || conversation === undefined || role !== undefined) { connected?.channel.close(); return undefined; }
        const binding = bindNativeAnswerJournal(native.journal, proof, { pid: connected.hello.pid, startTime: connected.hello.startTime });
        return clientOver({ ...adapter, client: createCodexAgentClient({ ...binding, ...(native.verifyReattachedCapabilities === undefined ? {} : { verifyReattachedCapabilities: (version, request) => native.verifyReattachedCapabilities!(proof, connected.hello, version, cwd, request) }) }) }, holder, connected, emit, { cwd, env: environment(kind), attached: { dropped: connected.hello.dropped, conversation }, nativeCodex: { kind, resume: conversation, ...(version === undefined ? {} : { runtimeVersion: version }) } });
      }
      // cancellation must also fence non native protocol construction
      if (signal?.aborted) { connected?.channel.close(); return undefined; }
      // reattach with the retained process mode rather than the new desired configuration
      return connected === undefined ? undefined : clientOver(adapter, holder, connected, emit, { cwd, env: environment(kind), ...(role === undefined ? {} : { role, ...(sandboxed === undefined ? {} : { sandboxed }) }), ...(tools === undefined || adapter.toolsByToken === true ? {} : { tools }), attached: { dropped: connected.hello.dropped, ...(conversation === undefined ? {} : { conversation }) } });
    },
    sandboxGeneration: async kind => await windows.holderGeneration?.(kind),
    stderr: (holder, lines) => windows.captureHolder(holder, lines),
    async stop(holder, { kind, home }) {
      // a protected selector has no legacy stop route
      if (isCodexConductorHolderSelector(holder)) throw new CodexConductorProviderUnavailable();
      // exact independent stock settlement precedes generic holder retirement
      if (holder.stockOmx !== undefined) {
        if (kind !== 'omx' || native?.stockOmx === undefined) throw new Error('stock OMX holder identity unproved');
        await native.stockOmx.stop(holder, home);
        return;
      }
      // native pids may be signalled here; a host pid stops only through its exact tagged window
      const bridged = holder.host === true || process.env.RAC_HOST_TMUX_DIR !== undefined;
      // native OMX must prove its exact binding finalized before closing the generic holder
      if (holder.nativeOmx !== undefined) {
        // a stored selector cannot target any other holder
        if (kind !== 'omx' || holder.host !== true || !validNativeOmxHolderControl(holder.nativeOmx, holder.agentId, holder.socket)) throw new Error('native OMX holder identity unproved');
        await terminateNativeOmxHolder(holder.nativeOmx);
      } else if (!bridged && holder.pid !== undefined && await windows.holderRunning(holder)) await terminate(holder.pid);
      await windows.closeHolder(holder);
      // retire only a finalized owner after its exact generic holder has gone
      if (holder.nativeOmx !== undefined) await retireNativeOmxHolder(holder.nativeOmx);
      const teardown = configs[kind]?.teardown;
      // best-effort, as for a pane: a failed teardown never blocks the stop
      if (teardown !== undefined) {
        const command = expandCommand(teardown, { identity: home });
        // host teardown requires the same exact closed native holder receipt
        const tornDown = bridged ? codexFamily(kind) && await windows.runHolderTeardown?.(holder, kind, home).catch(() => false) === true : (await run('/bin/sh', ['-c', command], undefined, 60_000).catch(() => undefined))?.code === 0;
        if (!tornDown) console.error(`[structured] adapters.${kind} teardown failed in ${JSON.stringify(home)}`);
      }
    }
  };
}

// What this console knows of one structured Agent's process while it drives it. `generation`
// counts the processes it started for the Agent, `cursor` the lines read from the current one,
// `prompt` is the latest Turn's prompt, and `offPin` is set while the process runs below the
// bundled minimum version. `resyncing` from a reattach until the process has reported its
// Conversation (after the replay) or ended a Turn: until then it may be working. `busy` while an operation (a delivery, a Conversation or model
// change, a relaunch or reattach) is in flight. `turn` is how the latest
// Turn ended; `draft` the text offered for the composer until the next prompt or steer, numbered
// by `offers` so the web takes each one once. `nonce` is what the latest process's launch report
// must echo, and `refusal` why its report refused it. `access` is the console MCP token a
// Conductor's process is given once it reports in, and `scripts` the deadlines of its scripts running
type AnalyticsOrdinaryQuestion = { target: AnalyticsTarget; generation: string; answering: number; closed?: true; terminal?: true };
type Live = { toolingVersion?: () => string | undefined; generation: number; legacyConductorProof?: { generation: number; holder: LegacyConductorOwnership['holder']; proof: ConductorHolderRetirement }; legacyConversation?: { generation: number; id: string }; nativeSelectionRevision: number; nativeCatalogNonce: string; nonce?: string; access?: string; scripts?: Map<string, NodeJS.Timeout>; refusal?: string; connection?: StructuredConnection; cursor?: () => number; raw?: () => readonly RawLine[]; prompt?: string; offPin?: boolean; resyncing?: boolean; nativeHolderReconnect?: true; startupFence?: symbol; working: boolean; busy: boolean; turn?: Exclude<TurnEvent, { type: 'started' }>; witnessedExitOwner?: WitnessedExitOwner; questions: StructuredQuestion[]; steers: string[]; offers: number; draft?: { id: number; text: string }; transcript: TranscriptItem[]; previewOrder: Map<string, number>; previewRevision: number; previewFrontier?: number; previewAnswer?: { conversationId: string; generation: number; text: string; nativeTurnId?: string; itemId?: string }; historyConversationId?: string; historyGeneration?: number; nativeDisplayOnly?: true; nativeItemTurns?: Map<string, string>; activeNativeTurnId?: string; retainedNativePrompt?: { turnId: string; itemId: string; text: string; managed?: true; invalidated?: true; promptId?: string }; liveOwnedPrompt?: { promptId: string; generation: number }; acknowledgedOutcome?: OwnedNativeTurn; replyRuntimeGeneration?: string; replySourceGeneration: number; observedAt: Map<string, string>; revision: number; status: Map<string, string>; usage?: AgentUsage; background?: BackgroundTask[]; compacting?: boolean; queuedNext?: boolean; labelNext?: PromptLabel; promptIdNext?: string; stderr?: string; reported?: (reported: boolean) => void; conversationName?: string; model?: ModelSetting; pendingModel?: ModelSetting; serviceTier?: string; pendingServiceTier?: string; pendingReasoningSummary?: NativeReasoningSummary; observedReasoningSummary?: NativeReasoningSummary; collaborationMode?: NativeCollaborationReadback; pendingCollaborationMode?: string; nativeTerminalPreview?: { operationId: string; revision: string; conversationId: string; generation: number; expiresAt: number }; nativeCapabilities?: NativeAgentCapabilities; goal?: AgentGoal; nativeModel?: ModelInfo; models?: ModelInfo[]; modelGuard?: Promise<void>; desiredModel?: ModelSetting; desiredNativeDefault?: true; guarded?: boolean; noticeCount: number; notices: TranscriptItem[]; launchNotice?: string };
/** Why an operation on a structured Agent did not run: no such live Agent, it is working, or it refused. */
export type StructuredRefusal = 'unavailable' | 'busy' | 'refused';
type MaintenanceLease = Readonly<{ release(): boolean }>;
/** Minimal maintenance admission surface needed by the structured process owner. */
export type StructuredMaintenanceGate = Pick<MaintenanceGate, 'withAdmission' | 'withDispatchAdmission' | 'enterSettlement' | 'hasSettlement' | 'snapshot'>;
/** Content-free exact holder ownership and activity snapshot for maintenance settlement checks. */
export type StructuredHolderProofSnapshot = Readonly<{
  revision: string;
  holders: readonly Readonly<{
    id: string;
    kind: AgentKind;
    lifecycle: AgentLifecycle;
    home: string;
    conversationId?: string;
    processGeneration: number;
    turnState: 'idle' | 'working' | 'unknown';
    turnUncertain: boolean;
    holder: Readonly<{
      agentId: string;
      socket: string;
      pane: string;
      tmuxSocket?: string;
      host?: true;
      sandboxGeneration?: string;
      pid?: number;
      startTime?: string;
      nativeProof?: NativeQuestionProcessCompatibility;
    }>;
    observed: Readonly<{ loaded: boolean; connected?: boolean; working?: boolean; busy?: boolean; resyncing?: boolean; openQuestions?: number }>;
  }>[];
}>;
const maxTranscriptItems = 2_000;
// keep a reconnect's provisional event buffer bounded
const maxReconnectEvents = 4_096;
/** What every console MCP token a structured Agent holds starts with, so the gateway can tell it from OAuth's. */
// every console token's, the Conductor's and an Agent's alike; a live process holds one across a deploy
export const consoleTokenPrefix = 'rac-conductor.';
const consoleTokenPattern = new RegExp(`${consoleTokenPrefix.replace('.', '\\.')}[A-Za-z0-9_-]+`, 'gu');
const tokenHash = (token: string): string => createHash('sha256').update(token).digest('base64url');
/** How the console gives ordinary Agents its tools: by `tools` over their protocol, or at `endpoint` with a token for a kind that takes them so. */
export type AgentToolsOptions = { endpoint: string; tools: (agent: { id: string; placeId: string }) => ConsoleTools };
/** What the console gives the Conductor: its MCP endpoint, the model a fresh Conversation starts on, and how long a script may run. */
export type ConductorOptions = { endpoint: string; model: ModelSetting; scriptDeadlineMs: number };
// a question as every Inline question reaches the web: its choices, if any, are also its own
const shaped = ({ id, text, detail, permission, field, expiresAt, nativeFields }: StructuredQuestion): ShapedQuestion => ({ id, text, ...(detail === undefined ? {} : { detail }), ...(permission === undefined ? {} : { permission }), choices: field.kind === 'choice' ? field.choices : [], source: 'structured', field, ...(expiresAt === undefined ? {} : { expiresAt }), ...(nativeFields === undefined ? {} : { nativeFields }) });

/** The status line above an Agent's composer: its extension's statuses, its cost so far and how full its context is. */
export type AgentStatusLine = { extension: string[] } & Partial<AgentUsage>;
/** A transcript item as the transcript lists it: a tool call carries its last lines and line count, not its whole output or source. */
export type TranscriptLine = TranscriptItem | (Omit<TranscriptTool, 'output' | 'source'> & { tail?: string; outputLines?: number });
const transcriptLine = (item: TranscriptItem): TranscriptLine => {
  if (item.kind !== 'tool') return item;
  const { output, source: _source, ...line } = item;
  // a call with a result line or a diff shows no output lines
  if (output === undefined || line.result !== undefined || line.diff !== undefined) return line;
  const lines = output.split('\n');
  while (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return { ...line, tail: lines.slice(-5).join('\n'), outputLines: lines.length };
};
// a transcript item as plain text lines, as a log tail reads it; thinking is left out
const transcriptText = (item: TranscriptItem): string | undefined => {
  switch (item.kind) {
    case 'message': return item.role === 'user' ? `> ${item.text}` : item.text;
    case 'notice': return `* ${item.text}`;
    case 'settled': return `(${item.outcome})`;
    case 'tool': return `${item.parentId === undefined ? '' : '  '}- ${item.name}(${item.summary})${item.result === undefined ? '' : ` -> ${item.result}`}`;
    default: return undefined;
  }
};
// expose only authored assistant text and adapter-provided tool payloads
const transcriptPreviewText = (item: TranscriptItem): string | undefined => {
  switch (item.kind) {
    case 'message': return item.role === 'assistant' && item.text !== '' ? item.text : undefined;
    case 'tool': {
      const output = [item.output, item.diff?.patch].filter((value): value is string => value !== undefined && value !== '');
      return output.length === 0 ? undefined : output.join('\n');
    }
    default: return undefined;
  }
};
// move changed visible content to the newest emitted observation
const observePreview = (live: Live, item: TranscriptItem, previous?: TranscriptItem): void => {
  const text = transcriptPreviewText(item);
  // remove content that a replacement no longer exposes
  if (text === undefined) {
    live.previewOrder.delete(item.id);
    return;
  }
  // preserve recency when a streaming replacement has no visible change
  if (text === transcriptPreviewText(previous ?? item) && live.previewOrder.has(item.id)) return;
  live.previewOrder.set(item.id, live.previewRevision += 1);
};
// rebuild observation order from one protocol history snapshot
const resetPreview = (live: Live): void => {
  live.previewOrder = new Map();
  live.previewRevision = 0;
  // history order is the only recency evidence before live updates arrive
  for (const item of live.transcript) observePreview(live, item);
};
// anchor restored output after the latest ordinary prompt's preceding visible sequence
const restoredPreviewFrontier = (live: Live): number | undefined => {
  let promptIndex = -1;
  // locate the active turn's authoritative user boundary
  for (let index = 0; index < live.transcript.length; index += 1) {
    const item = live.transcript[index]!;
    if (item.kind === 'message' && item.role === 'user' && item.steer !== true) promptIndex = index;
  }
  if (promptIndex < 0) return undefined;
  let frontier = 0;
  // retain the visible sequence observed before that prompt
  for (let index = 0; index < promptIndex; index += 1) frontier = Math.max(frontier, live.previewOrder.get(live.transcript[index]!.id) ?? 0);
  return frontier;
};
// render the newest visible observations without prompt or thinking content
const structuredPreview = (live: Live | undefined, rows: number): TerminalPreview => {
  // let the terminal helper define invalid and empty windows
  if (live === undefined || !Number.isInteger(rows) || rows <= 0) return styledTerminalTail('', rows, true);
  const observed = live.transcript.flatMap((item, index) => {
    const text = transcriptPreviewText(item);
    const order = live.previewOrder.get(item.id) ?? index - live.transcript.length;
    // retained output needs exact active turn attribution
    if (live.working && live.nativeDisplayOnly === true && (live.activeNativeTurnId === undefined || live.nativeItemTurns?.get(item.id) !== live.activeNativeTurnId)) return [];
    // an ordinary active turn cannot borrow observations from its predecessor
    return text === undefined || live.working && live.nativeDisplayOnly !== true && live.previewFrontier !== undefined && order <= live.previewFrontier ? [] : [{ text, order }];
  }).sort((left, right) => left.order - right.order);
  const selected: string[] = [];
  let lines = 0;
  // collect from newest until the requested nonblank tail is covered
  for (let index = observed.length - 1; index >= 0 && lines < rows; index -= 1) {
    const text = observed[index]!.text;
    selected.unshift(text);
    lines += Math.max(1, text.split('\n').filter(line => line.trim() !== '').length);
  }
  // reset rendition between independent transcript observations
  return styledTerminalTail(selected.join('\x1b[0m\n'), rows, true);
};
const nonNegativeInt = (value: unknown): boolean => value === undefined || Number.isSafeInteger(value) && (value as number) >= 0;
// corrupted or exhausted selection epochs never attest a delivery owner
const validDeliverySelectionRevision = (value: unknown): value is number => typeof value === 'number'
  && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
// keep only native instants accepted by the calendar store
const nativeCalendarInstant = (value: number): boolean => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
// preserve the wire distinction between text and numeric request ids
const validCalendarRequest = (value: unknown): boolean => typeof value === 'number' ? Number.isSafeInteger(value) && value >= 0
  : typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);
// compare a reported version with its bundled minimum
const meetsMinimumVersion = (installed: unknown, minimum: unknown): installed is string => typeof installed === 'string' && typeof minimum === 'string' && valid(installed) !== null && valid(minimum) !== null && gte(installed, minimum);
// bound one persisted content-free native item id
const validNativeTurnId = (value: unknown): boolean => value === undefined || typeof value === 'string' && value.length > 0 && value.length <= 4_096 && !value.includes('\0');
// validate the exact native wire turn carried by a live event
const nativeWireTurnId = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value && !/[\u0000-\u001f\u007f-\u009f]/u.test(value) ? value : undefined;
// bind recovery to the native holder incarnation without persisting new control data
const ownedNativeHolderProof = (record: StructuredRecord): string | undefined => {
  const holder = legacyHolder(record.holder);
  const proof = holder?.nativeProof;
  const stock = holder?.stockOmx;
  // only an exact ordinary OMX holder can own this outcome
  if (record.kind !== 'omx' || record.role !== undefined || holder?.agentId !== record.id
    || holder.pid === undefined || holder.startTime === undefined || proof?.kind !== 'omx') return undefined;
  const child = stock?.owner?.child;
  const wrapper = stock?.owner?.wrapper;
  return createHash('sha256').update(JSON.stringify([holder.agentId, holder.socket, holder.pane, holder.tmuxSocket, holder.host,
    holder.pid, holder.startTime, proof.processProofId, proof.processLaunchGeneration, proof.contextClass, proof.admittedAt,
    stock?.rootId, stock?.reservationId, stock?.generation, stock?.owner?.ownerId, stock?.owner?.threadId,
    child?.pid, child?.startTime, child?.bootId, child?.uid, wrapper?.bootId, wrapper?.uid])).digest('hex');
};
// accept only bounded content from an exact native terminal receipt
const validOwnedNativeTerminal = (value: unknown): value is OwnedNativeTerminal => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const terminal = value as { type?: unknown; message?: unknown };
  return terminal.type === 'settled' ? Object.keys(terminal).length === 2 && typeof terminal.message === 'string' && terminal.message.length <= 64 * 1024
    : Object.keys(terminal).length === 1 && (terminal.type === 'failed' || terminal.type === 'aborted');
};
// parse the persisted lineage before checking the current owner
const storedGuardedColdResumeLink = (record: StructuredRecord): GuardedColdResume | undefined => {
  const value = record.guardedColdResume;
  if (typeof value !== 'object' || value === null || Array.isArray(value) || record.kind !== 'omx' || record.role !== undefined) return undefined;
  const link = value as Partial<GuardedColdResume>;
  if (!Object.keys(link).every(key => key === 'conversationId' || key === 'sourceGeneration' || key === 'sourceProof' || key === 'retiredGeneration'
    || key === 'successorGeneration' || key === 'successorProof' || key === 'calendarOwner') || nativeWireTurnId(link.conversationId) === undefined || link.conversationId !== record.conversationId
    || !Number.isSafeInteger(link.sourceGeneration) || Number(link.sourceGeneration) < 0
    || !Number.isSafeInteger(link.retiredGeneration) || Number(link.retiredGeneration) < Number(link.sourceGeneration)
    || typeof link.sourceProof !== 'string' || !/^[0-9a-f]{64}$/u.test(link.sourceProof)) return undefined;
  // an orphaned Calendar receipt keeps its old routing identity and cannot select the successor
  const calendar = link.calendarOwner;
  if (calendar !== undefined && (calendar === null || typeof calendar !== 'object' || Array.isArray(calendar)
    || Object.keys(calendar).length !== 4 || nativeWireTurnId(calendar.activityId) === undefined
    || typeof calendar.processProofId !== 'string' || !/^proof_[a-f0-9]{24}$/u.test(calendar.processProofId)
    || !Number.isSafeInteger(calendar.holderPid) || calendar.holderPid <= 0
    || typeof calendar.holderStartTime !== 'string' || !/^\d{1,32}$/u.test(calendar.holderStartTime))) return undefined;
  return link as GuardedColdResume;
};
// only the committed same-thread successor can read a retired owner's outcome
const guardedColdResumeLink = (record: StructuredRecord): GuardedColdResume | undefined => {
  const link = storedGuardedColdResumeLink(record);
  if (link === undefined) return undefined;
  // an uncommitted link permits only retrying the retired source's same-thread startup
  if (link.successorGeneration === undefined && link.successorProof === undefined) {
    return record.holder === undefined && link.retiredGeneration === (record.processGeneration ?? 0) ? link : undefined;
  }
  return link.successorGeneration === (record.processGeneration ?? 0) && typeof link.successorProof === 'string'
    && link.successorProof === ownedNativeHolderProof(record) && link.retiredGeneration + 1 === link.successorGeneration
    ? link : undefined;
};
// a malformed or changed binding may hold the owner but never proves an outcome
const exactOwnedNativeTurn = (record: StructuredRecord, value: unknown): value is OwnedNativeTurn => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const turn = value as Partial<OwnedNativeTurn>;
  const link = guardedColdResumeLink(record);
  return Object.keys(turn).every(key => key === 'promptId' || key === 'turnId' || key === 'userItemId'
    || key === 'conversationId' || key === 'processGeneration' || key === 'turnRevision' || key === 'ownerProof' || key === 'terminal' || key === 'acknowledged')
    && nativeWireTurnId(turn.promptId) !== undefined && nativeWireTurnId(turn.turnId) !== undefined
    && nativeWireTurnId(turn.userItemId) !== undefined && nativeWireTurnId(turn.conversationId) !== undefined
    && turn.conversationId === record.conversationId && Number.isSafeInteger(turn.processGeneration)
    && Number.isSafeInteger(turn.turnRevision) && Number(turn.turnRevision) >= 0
    && (turn.acknowledged === undefined || turn.acknowledged === true && turn.terminal !== undefined) && typeof turn.ownerProof === 'string'
    && (turn.processGeneration === (record.processGeneration ?? 0) && turn.ownerProof === ownedNativeHolderProof(record)
      || link?.successorProof !== undefined && link.sourceGeneration === turn.processGeneration && link.sourceProof === turn.ownerProof)
    && (turn.terminal === undefined || validOwnedNativeTerminal(turn.terminal));
};
// retain the original owner until its send and guarded Calendar receipts are durable
const guardedRetainedOwner = (record: StructuredRecord, live?: Live): boolean =>
  record.retainedIdleAttempt !== undefined || record.ownedNativeTurn !== undefined && record.ownedNativeTurn !== live?.acknowledgedOutcome || record.calendarActivity?.retainedRecovery === true
  || record.turnState === 'working' && live?.retainedNativePrompt?.managed === true;
// malformed or foreign markers remain guards without earning cleanup or adoption
const exactRetainedIdleAttempt = (record: StructuredRecord, value: unknown): value is RetainedIdleAttempt => {
  // validate the marker separately so a damaged receipt cannot discard the holder record
  if (typeof value !== 'object' || value === null || Array.isArray(value) || record.kind !== 'omx' || record.role !== undefined) return false;
  const attempt = value as Partial<RetainedIdleAttempt>;
  const link = guardedColdResumeLink(record);
  return Object.keys(attempt).every(key => key === 'clientUserMessageId' || key === 'conversationId' || key === 'processGeneration' || key === 'activityId' || key === 'consumed' || key === 'adoptedTurnId' || key === 'submittedText' || key === 'noWire')
    && nativeWireTurnId(attempt.clientUserMessageId) !== undefined && nativeWireTurnId(attempt.conversationId) !== undefined
    && attempt.conversationId === record.conversationId && Number.isSafeInteger(attempt.processGeneration)
    && (attempt.processGeneration === (record.processGeneration ?? 0) || link?.successorProof !== undefined && link.sourceGeneration === attempt.processGeneration)
    && (attempt.activityId === undefined || nativeWireTurnId(attempt.activityId) !== undefined)
    && (attempt.consumed === undefined || attempt.consumed === true && attempt.activityId !== undefined)
    && (attempt.adoptedTurnId === undefined || nativeWireTurnId(attempt.adoptedTurnId) !== undefined)
    && (attempt.submittedText === undefined || typeof attempt.submittedText === 'string' && attempt.submittedText.length <= 64 * 1024 * 1024 && !attempt.submittedText.includes('\0'))
    && (attempt.noWire === undefined || attempt.noWire === true && attempt.adoptedTurnId === undefined && attempt.consumed === undefined);
};
const nativeConversationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
// distinguish structured native marks from pane completion signatures
export const structuredTurnMarkPrefix = 'rac-structured-turn:';
// identify a turn frontier without reading transcript content
const structuredTurnMark = (record: StructuredRecord): string => `${structuredTurnMarkPrefix}${JSON.stringify({
  processGeneration: record.processGeneration ?? 0,
  conversationId: record.conversationId ?? null,
  turnRevision: record.turnRevision ?? 0,
  turnEventRevision: record.turnEventRevision ?? 0,
  state: record.turnState ?? 'idle',
  uncertain: record.turnUncertain === true
})}`;
const sandboxGenerationPattern = /^[0-9a-f]{64}$/u;
// a model the record may keep: one a launch may name as `--model`/`--effort` values
const storableModel = (model: unknown): model is ModelSetting => typeof model === 'object' && model !== null && typeof (model as ModelSetting).model === 'string' && /^[^\s-][^\s]{0,239}$/u.test((model as ModelSetting).model) && ((model as ModelSetting).effort === undefined || typeof (model as ModelSetting).effort === 'string' && /^[A-Za-z0-9._-]{1,32}$/u.test((model as ModelSetting).effort!));
// validate durable routing before any recovery can contact a retained native holder
const isStoredRecord = (value: unknown): value is StructuredRecord => {
  const record = value as Partial<StructuredRecord> | null;
  const owner = record?.holder;
  const holder = legacyHolder(owner);
  const protectedRole = record?.kind === 'codex' && record.role === 'conductor';
  const protectedHolder = codexConductorHolderRef(owner);
  const roleIntent = codexConductorStartupIntent(record?.codexConductorIntent);
  // never route a malformed role selector through a legacy holder record
  const validProtected = protectedRole ? typeof record.sandboxed === 'boolean' && record.access === undefined && record.security === undefined
    && record.stockOmxIntent === undefined && record.stockOmxClear === undefined && (record.codexConductorIntent === undefined || roleIntent !== undefined)
    && (owner === undefined || protectedHolder !== undefined && protectedHolder.agentId === record.id && protectedHolder.placeId === record.placeId
      && roleIntent !== undefined && matchesCodexConductorIntent(protectedHolder, roleIntent))
    && (record.lifecycle !== 'live' || protectedHolder !== undefined && validCodexConductorThread(record.conversationId))
    && (record.conversationId === undefined || validCodexConductorThread(record.conversationId))
    : record?.codexConductorIntent === undefined && !isCodexConductorHolderSelector(owner);
  const tmuxSocket = holder?.tmuxSocket;
  const validTmuxSocket = tmuxSocket === undefined || typeof tmuxSocket === 'string' && tmuxSocket.length > 0 && !tmuxSocket.includes('\0') && isAbsolute(tmuxSocket);
  const validHost = holder?.host === undefined || holder.host === true;
  // persist only bounded linux process lifetime identities
  const validStartTime = holder?.startTime === undefined || typeof holder.startTime === 'string' && /^\d{1,32}$/u.test(holder.startTime);
  const sandboxGeneration = holder?.sandboxGeneration;
  const validOmx = holder?.nativeOmx === undefined || record?.kind === 'omx' && holder.host === true
    && typeof holder.agentId === 'string' && typeof holder.socket === 'string' && validNativeOmxHolderControl(holder.nativeOmx, holder.agentId, holder.socket)
    && (record.lifecycle !== 'live' || holder.nativeOmx.ownerProof !== undefined && holder.nativeOmx.selectedThreadId === record.conversationId);
  // an opted-in control endpoint is tied to the retained stock owner root
  const validStockEndpoint = (() => {
    if (holder?.stockOmxHolder === undefined) return holder?.stockOmx === undefined;
    try {
      const endpoint = decodeStockOmxHolderEndpoint(holder.stockOmxHolder);
      return holder.stockOmx !== undefined && endpoint.stateRoot === join(holder.stockOmx.rootPath, '.omx', 'state')
        && dirname(endpoint.socket) === dirname(holder.socket) && endpoint.socket !== holder.socket;
    } catch { return false; }
  })();
  // a retained contained attempt must select this exact holder, endpoint and provisional root
  const validStockAttempt = (() => {
    if (holder?.stockOmxAttempt === undefined) return true;
    try {
      const attempt = decodeStockOmxLaunchAttempt(holder.stockOmxAttempt);
      return holder.stockOmx !== undefined && holder.stockOmxHolder !== undefined
        && attempt.agentId === holder.agentId && attempt.holderGeneration === attempt.endpoint.generation
        && isDeepStrictEqual(attempt.endpoint, holder.stockOmxHolder)
        && attempt.endpoint.stateRoot === join(holder.stockOmx.rootPath, '.omx', 'state');
    } catch { return false; }
  })();
  // stock and patched receipts are distinct formats and must never coexist
  const validStockOmx = holder?.stockOmx === undefined || record?.kind === 'omx' && holder.host === true
    && holder.nativeOmx === undefined && validStockOmxHolderControl(holder.stockOmx, holder, record.lifecycle === 'live' ? record.conversationId : undefined)
    && (record.lifecycle !== 'live' || holder.stockOmx.owner !== undefined && record.conversationId !== undefined);
  const validSandboxGeneration = sandboxGeneration === undefined || typeof sandboxGeneration === 'string' && sandboxGenerationPattern.test(sandboxGeneration);
  const origin = record?.origin;
  const originKeys = typeof origin === 'object' && origin !== null ? Object.keys(origin) : [];
  const validOrigin = origin === 'operator' || originKeys.length === 1 && (
    'conductor' in origin! && typeof origin.conductor === 'string' && origin.conductor.length > 0 && origin.conductor.length <= 240 && !origin.conductor.includes('\0')
    || 'davo' in origin! && typeof origin.davo === 'string' && origin.davo.length > 0 && origin.davo.length <= 240 && !origin.davo.includes('\0')
  );
  const activity = record?.calendarActivity;
  const calendarQuestion = activity?.question;
  const validCalendarQuestion = calendarQuestion === undefined || calendarQuestion !== null && typeof calendarQuestion === 'object'
    && activity?.retainedRecovery === true && activity.startedAt !== undefined && validCalendarRequest(calendarQuestion.requestId)
    && typeof calendarQuestion.itemId === 'string' && validCalendarRequest(calendarQuestion.itemId) && nativeCalendarInstant(calendarQuestion.openedAt)
    && (calendarQuestion.resolvedAt === undefined || nativeCalendarInstant(calendarQuestion.resolvedAt));
  const validActivity = activity === undefined || activity !== null && typeof activity === 'object' && typeof activity.activityId === 'string' && validNativeTurnId(activity.activityId) && typeof activity.clientUserMessageId === 'string' && validNativeTurnId(activity.clientUserMessageId) && typeof activity.conversationId === 'string' && validNativeTurnId(activity.conversationId) && Number.isSafeInteger(activity.processGeneration) && activity.processGeneration >= 0 && validNativeTurnId(activity.turnId)
    && (activity.retainedRecovery === undefined || activity.retainedRecovery === true)
    && (activity.captureUnavailable === undefined || activity.captureUnavailable === true && activity.retainedRecovery === true)
    && (activity.startedAt === undefined || activity.retainedRecovery === true && activity.turnId !== undefined
      && Number.isSafeInteger(activity.startedAt) && Math.abs(activity.startedAt) <= 8.64e15)
    && validCalendarQuestion
    && (activity.terminal === undefined || activity.retainedRecovery === true && activity.turnId !== undefined && activity.terminal !== null
      && Number.isSafeInteger(activity.terminal.at) && Math.abs(activity.terminal.at) <= 8.64e15
      && (activity.terminal.outcome === 'done' || activity.terminal.outcome === 'failed' || activity.terminal.outcome === 'cancelled'));
  const marker = record?.lifecycleCommand;
  const validMarker = marker === undefined || typeof marker.commandId === 'string' && marker.commandId.length > 0 && marker.commandId.length <= 240 && nonNegativeInt(marker.expectedGeneration) && nonNegativeInt(marker.effectGeneration)
    && (marker.startupAttemptId === undefined || protectedRole && validNativeTurnId(marker.startupAttemptId));
  // the Launch menu's security choice (checked against what it may be on reading) and the model last on
  const security = record?.security;
  const validSecurity = security === undefined || typeof security === 'object' && security !== null && !Array.isArray(security) && Object.values(security).every(option => typeof option === 'string');
  const validModel = record?.model === undefined || storableModel(record.model);
  const intent = record?.stockOmxIntent;
  const validStockIntent = intent === undefined || record?.kind === 'omx' && record.role === undefined
    && (record.lifecycle === 'starting' || record.lifecycle === 'failed' || record.lifecycle === 'exited')
    && intent.schema === 'rac-stock-omx-startup-intent/v1'
    && ((intent.operation === 'new' || intent.operation === 'pending-latest') && intent.conversation === undefined
      || intent.operation === 'resume' && typeof intent.conversation === 'string' && nativeConversationIdPattern.test(intent.conversation));
  const clear = record?.stockOmxClear;
  // retain even an unreadable retirement proof so its predecessor stays held after reload
  const validRetirement = record?.conductorRetirement === undefined || record.role === 'conductor'
    && (protectedRole ? protectedHolder !== undefined : holder !== undefined && holder.agentId === record.id)
    && record.lifecycle === 'failed' && record.access === undefined;
  const sandboxTransition = record?.conductorSandboxTransition;
  // a replacement marker can only resume the same stored conversation
  const validSandboxTransition = sandboxTransition === undefined || sandboxTransition !== null
    && record?.role === 'conductor' && typeof sandboxTransition.from === 'boolean' && typeof sandboxTransition.to === 'boolean'
    && sandboxTransition.from !== sandboxTransition.to && sandboxTransition.to === record.sandboxed
    && typeof sandboxTransition.conversation === 'string' && sandboxTransition.conversation === record.conversationId
    && (protectedRole ? codexConductorStartupIntent({ schema: codexConductorStartupSchema, attemptId: 'sandbox-transition',
      selection: { kind: 'resume', threadId: sandboxTransition.conversation }, binding: sandboxTransition.source })?.binding !== undefined
      : sandboxTransition.source === undefined && (record.kind === 'pi' || record.kind === 'claude'));
  // a pending clear selects only the exact retained committed owner and generation
  const validStockClear = clear === undefined || clear !== null && typeof clear === 'object' && record?.kind === 'omx'
    && holder?.stockOmx?.owner !== undefined && clear.conversationId === record.conversationId
    && nativeConversationIdPattern.test(clear.conversationId) && Number.isSafeInteger(clear.processGeneration)
    && clear.processGeneration >= 0 && clear.processGeneration === (record.processGeneration ?? 0)
    && holder.stockOmx.owner.threadId === clear.conversationId && record.stockOmxIntent === undefined;
  return typeof record === 'object' && record !== null && typeof record.id === 'string' && typeof record.kind === 'string' && typeof record.placeId === 'string' && typeof record.home === 'string'
    && validOrigin
    && validProtected
    && (record.toolingVersion === undefined || typeof record.toolingVersion === 'string' && record.toolingVersion.length <= 128)
    && nonNegativeInt(record.processGeneration)
    && nonNegativeInt(record.turnRevision)
    && nonNegativeInt(record.turnEventRevision)
    && (record.turnState === undefined || record.turnState === 'idle' || record.turnState === 'working' || record.turnState === 'unknown')
    && validNativeTurnId(record.turnNativeId)
    && nonNegativeInt(record.turnNativeRevision)
    && validNativeTurnId(record.turnConversationId)
    && (record.turnUncertain === undefined || typeof record.turnUncertain === 'boolean')
    && validMarker
    && validActivity
    && validSecurity
    && validOmx
    && validStockOmx
    && validStockEndpoint
    && validStockAttempt
    && validStockIntent
    && validStockClear
    && validRetirement
    && validSandboxTransition
    && validModel
    && (holder === undefined || typeof holder.agentId === 'string' && typeof holder.socket === 'string' && typeof holder.pane === 'string' && validTmuxSocket && validHost && validSandboxGeneration && validStartTime && (holder.host !== true || typeof tmuxSocket === 'string') && nonNegativeInt(holder.read) && (holder.pid === undefined || nonNegativeInt(holder.pid) && holder.pid > 1));
};

// the Launch menu's security options that loosen an Agent past the operator's own configuration
const loosening = new Set(['permissions:bypassPermissions', 'bypass:dangerous', 'filesystem:danger-full-access', 'approvals:never', 'sandbox:off']);
/**
 * The part of a stored Launch menu security choice a restart may re-emit: the options the kind's
 * native controls offer, never one that loosens it (a bypass is chosen again), so a record
 * rewritten on disk cannot loosen an Agent's next launch; restrictive ones (`plan`, `dontAsk`)
 * stay. The console keeps its records in memory, so a restart within one console run keeps the
 * whole choice. (A Sandboxed Pi's `sandboxed` is the record's own, restored as it is.)
 */
function restorableSecurity(kind: AgentKind, security: NativeLaunchSecurity): NativeLaunchSecurity {
  const { controls } = nativeSecurityManifest(kind, { filesystem: true, approvals: true, bypass: true, permissions: true });
  return Object.fromEntries(Object.entries(security).filter(([control, option]) => !loosening.has(`${control}:${option}`) && controls.find(candidate => candidate.id === control)?.options.some(candidate => candidate.id === option) === true));
}

// distinguish a refused pre-stop save from an uncertain native close
export class NativeCloseBeforeStopError extends Error {}

/**
 * The structured Agents (ADR 0015): each gets a console-minted id and a stored record, is
 * recorded at its Place, and is driven through its protocol client. Nothing is delivered before
 * its launch report arrives; without one the Agent is failed, with its stderr. Its Attention is
 * working from a Turn's start to its settling, finished otherwise.
 */
export class StructuredAgents {
  private readonly file: string;
  private records?: Promise<StructuredRecord[]>;
  private protectedStoreUncertain = false;
  private readonly quarantinedRows: unknown[] = [];
  private readonly live = new Map<string, Live>();
  private readonly checkingUnownedIdle = new WeakSet<Live>();
  private readonly readingOwnedNativeTurn = new WeakSet<OwnedNativeTurn>();
  private readonly unownedIdleEvidence = new WeakMap<Live, RetainedIdleEvidence>();
  private readonly listeners = new Set<() => void>();
  private mutation = Promise.resolve();
  private calendarMutation = Promise.resolve();
  private analyticsSource?: { observe: AnalyticsSourceObserver; worktree: (placeId: string) => string | undefined };
  private readonly analyticsQuestions = new WeakMap<StructuredQuestion, AnalyticsOrdinaryQuestion>();
  private analyticsAttempts = 0;

  // attach the local observer independently of calendar activity
  useAnalyticsSource(observe: AnalyticsSourceObserver, worktree: (placeId: string) => string | undefined): void {
    this.analyticsSource = { observe, worktree };
  }

  // project identity without copying operator-provided labels
  private analyticsTarget(record: StructuredRecord): AnalyticsTarget {
    let worktreeId: string | undefined;
    try { worktreeId = this.analyticsSource?.worktree(record.placeId); } catch { /* leave the worktree unknown */ }
    return {
      agentId: record.id, kind: record.kind, transport: 'structured',
      ...(worktreeId === undefined ? {} : { worktreeId }),
      ...(record.conversationId === undefined ? {} : { conversationId: record.conversationId })
    };
  }

  // pin telemetry to the selected connection and native conversation
  private analyticsTurn(record: StructuredRecord, live: Live, connection: StructuredConnection, requestId: string, actor: AnalyticsActor): { observe: AnalyticsNativeObserver; confirmed(): boolean } {
    const target = this.analyticsTarget(record);
    const generation = live.generation;
    let confirmed = false;
    return {
      // publish only the admitted request's exact native evidence
      observe: (conversationId, event) => {
        // stale or reselected owners cannot publish prior evidence
        if (this.live.get(record.id) !== live || live.generation !== generation || live.connection !== connection || record.conversationId !== conversationId || target.conversationId !== conversationId) return;
        // attach exact admitted request identity to the wire receipt
        if (event.type === 'native-confirmed') {
          confirmed = true;
          reportAnalytics(this.analyticsSource?.observe, {
            ...target, at: event.at, monotonic: event.monotonic, type: 'prompt-delivered', requestId, turnId: event.turnId, actor
          });
        } else reportAnalytics(this.analyticsSource?.observe, { ...event, ...target, requestId });
      },
      // a generic disposition can count delivery when the native callback did not
      confirmed: () => confirmed
    };
  }
  private calendarObserver?: (event: StructuredCalendarLifecycleEvent, confirmTerminal?: true) => Promise<boolean | void>;
  private calendarCaptureEnabled = false;
  private readonly replacementReservations = new Map<string, symbol>();
  private readonly deliveryController = randomUUID();
  private readonly pendingDeliverySelections = new WeakMap<StructuredRecord, number>();
  private calendarTerminalCleanup?: (event: SettledCalendarEvent) => Promise<void>;
  private calendarAdmitted?: (activityId: string, agentId: string) => Promise<boolean>;
  private calendarConfirmUnavailable?: (event: UnavailableCalendarEvent, released?: true, retryOnly?: true) => Promise<boolean>;
  private calendarConfirmStart?: (event: StartedCalendarEvent) => Promise<boolean>;
  private calendarConfirmQuestion?: (event: QuestionCalendarEvent) => Promise<boolean>;
  private readonly retryingCalendarTerminal = new WeakSet<CalendarActivity>();
  private calendarInvalidator?: (activityId: string, reason: string) => Promise<void>;

  /** Connect the exact native lifecycle to the existing Calendar owner. */
  useCalendarLifecycle(observer: (event: StructuredCalendarLifecycleEvent, confirmTerminal?: true) => Promise<boolean | void>, invalidate?: (activityId: string, reason: string) => Promise<void>,
    retired?: (event: SettledCalendarEvent) => Promise<void>, admitted?: (activityId: string, agentId: string) => Promise<boolean>,
    confirmUnavailable?: (event: UnavailableCalendarEvent, released?: true, retryOnly?: true) => Promise<boolean>, confirmStart?: (event: StartedCalendarEvent) => Promise<boolean>,
    confirmQuestion?: (event: QuestionCalendarEvent) => Promise<boolean>, captureEnabled = true): void {
    this.calendarObserver = observer;
    this.calendarInvalidator = invalidate;
    this.calendarTerminalCleanup = retired;
    this.calendarAdmitted = admitted;
    this.calendarConfirmUnavailable = confirmUnavailable;
    this.calendarConfirmStart = confirmStart;
    this.calendarConfirmQuestion = confirmQuestion;
    this.calendarCaptureEnabled = captureEnabled;
  }

  /**
   * `allowedModels` is the approval boundary for a kind's models (`adapters.<kind>.allowedModels`),
   * in the operator's order: the first is the default, and none means the kind's own default.
   */
  constructor(private readonly processes: StructuredProcesses, private readonly options: { file?: string; reportTimeoutMs?: number; reconnectTimeoutMs?: number; allowedModels?: (kind: AgentKind) => readonly AllowedModel[] | undefined; attachmentStaging?: AttachmentStagingWorkspace; maintenance?: StructuredMaintenanceGate } = {}) {
    this.file = options.file ?? join(serverCheckout(), '.data/structured-agents.json');
  }

  private updateGate?: AgentUpdateManagedGate;

  // share installation admission with managed launches and prompt owners
  useUpdateGate(gate: AgentUpdateManagedGate): void { this.updateGate = gate; }

  // retain both installation and maintenance admission until the mutation settles
  private async withMaintenanceAdmission<T>(target: string | undefined, refused: T, operation: () => Promise<T>): Promise<T> {
    const release = this.updateGate?.enter(target);
    // a reserved installation cannot accept new native mutations
    if (this.updateGate !== undefined && release === undefined) return refused;
    try {
      const gate = this.options.maintenance;
      // standalone construction retains its previous behavior
      if (gate === undefined) return await operation();
      const result = await gate.withAdmission(operation);
      return result.ok === true ? result.value : refused;
    } finally { release?.(); }
  }

  // settle one already-open exact operator question without admitting unrelated work
  private enterMaintenanceSettlement(id: string): MaintenanceLease | false | undefined {
    const release = this.updateGate?.enter(id);
    // keep the original question untouched while its installation is reserved
    if (this.updateGate !== undefined && release === undefined) return false;
    const gate = this.options.maintenance;
    // no configured gate preserves the existing standalone owner behavior
    if (gate === undefined) return release === undefined ? undefined : { release: () => { release(); return true; } };
    const entered = gate.enterSettlement();
    // a closed gate cannot authorize this exceptional completion path
    if (!entered.ok) { release?.(); return false; }
    return { ...entered, release: () => { release?.(); return entered.release(); } };
  }

  // expose the process owner's current store context without exposing it through the API
  conversationEnvironment(kind: AgentKind): NodeJS.ProcessEnv {
    return this.processes.conversationEnvironment?.(kind) ?? process.env;
  }

  /** Called whenever an Agent's state or transcript changes. */
  // retain an exact unsubscription for lifecycle owners
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    // detach only the subscribed callback
    return () => { this.listeners.delete(listener); };
  }

  // reconcile only recovered lifecycle claims after a verified same-holder adoption
  useLifecycleCommandRecovery(reconcile: () => Promise<void>): void { this.lifecycleCommandRecovery = reconcile; }
  private lifecycleCommandRecovery?: () => Promise<void>;

  private confirmedConductorCommands = new WeakSet<object>();

  // confirm the exact completion receipt only after connection adoption
  private async completeConductorCommand(record: StructuredRecord, current: () => boolean): Promise<boolean> {
    const marker = record.lifecycleCommand;
    // unrelated or completed commands need no new receipt
    if (marker === undefined || marker.startupAttemptId !== record.codexConductorIntent?.attemptId
        || marker.effectGeneration !== undefined && this.confirmedConductorCommands.has(marker)) return true;
    // a pending command belongs to exactly one verified successor
    if (record.processGeneration !== marker.expectedGeneration + 1) return false;
    const completed = { ...marker, effectGeneration: record.processGeneration };
    return await this.writeRecords(async records => {
      // queued completion cannot credit a displaced or disconnected adoption
      if (!current() || record.lifecycle !== 'live' || record.lifecycleCommand !== marker) return false;
      await writePrivate(this.file, JSON.stringify([...records.map(entry => entry === record ? { ...entry, lifecycleCommand: completed } : entry), ...this.quarantinedRows]));
      // failed writes never expose an unconfirmed completion through the policy reader
      if (!current() || record.lifecycleCommand !== marker) return false;
      record.lifecycleCommand = completed;
      this.confirmedConductorCommands.add(completed);
      return true;
    });
  }

  // a retired startup claim cannot reserve an independently verified later holder
  private lifecycleCommandOwnsProcess(record: StructuredRecord): boolean {
    const marker = record.lifecycleCommand;
    // completed commands hold no pending mutation reservation
    if (marker === undefined || marker.effectGeneration !== undefined) return false;
    const holder = codexConductorHolderRef(record.holder);
    const intent = record.codexConductorIntent;
    return !(marker.startupAttemptId !== undefined && intent !== undefined && holder !== undefined
      && marker.startupAttemptId !== intent.attemptId && (record.processGeneration ?? 0) > marker.expectedGeneration + 1
      && matchesCodexConductorIntent(holder, intent));
  }

  /** Settles once every record write queued so far has landed, so a stopping console keeps them. */
  async saved(): Promise<void> { await this.mutation; }

  /**
   * Launch a `kind` Agent at the Place, Sandboxed or not, resuming `resume` on the model it was on,
   * or on a new Conversation on `model`, else the first Allowed model, at the Effort asked for, else
   * the entry's default. Answers the new Agent's id once its process started (it may then have
   * failed to report in); undefined when it could not start, or `model` is not an Allowed model.
   */
  async launch(place: Place, kind: AgentKind, { resume, continue: latest, model, sandboxed = false, security, role, spawnedBy, workerOwner, nativeDefaultValidated, bindRestartAgent, signal }: { resume?: string; continue?: true; model?: ModelSetting; sandboxed?: boolean; security?: NativeLaunchSecurity; role?: 'conductor'; spawnedBy?: string; workerOwner?: { kind: 'davo'; id: string }; nativeDefaultValidated?: true; bindRestartAgent?: (id: string) => Promise<boolean>; signal?: AbortSignal } = {}): Promise<string | undefined> {
    return await this.withMaintenanceAdmission<string | undefined>(kind, undefined, async () => {
    // the Conductor starts on its configured model
    if (role === 'conductor') model ??= this.conductor?.model;
    // one launch cannot claim two independent owners
    if (spawnedBy !== undefined && workerOwner !== undefined) return undefined;
    // reject an owner tag that cannot identify its principal
    if (workerOwner !== undefined && workerOwner.id.length === 0) return undefined;
    const configured = this.options.allowedModels?.(kind);
    // an explicit empty policy never inherits native defaults
    if (configured !== undefined && configured.length === 0) return undefined;
    const selectedModel = model;
    const entry = selectedModel === undefined ? (resume === undefined && latest !== true ? this.allowed(kind)[0] : undefined) : this.allowed(kind).find(candidate => candidate.model === selectedModel.model);
    // explicit model choices remain within the configured policy
    if (model !== undefined && entry === undefined && !(configured === undefined && nativeDefaultValidated === true)) return undefined;
    const protectedRole = codexConductorRole(kind, role);
    // refuse before any ordinary admission or launch when the role provider is unavailable
    if (protectedRole && this.processes.codexConductor === undefined) throw new CodexConductorProviderUnavailable();
    const selected = entry?.model ?? model?.model;
    // both modes require the dedicated provider and an exact supported selection
    if (protectedRole && (security !== undefined || latest === true || spawnedBy !== undefined || workerOwner !== undefined
        || selected === undefined || resume !== undefined && !validCodexConductorThread(resume))) return undefined;
    const records = await this.load();
    // corruption is not absence of a prior protected writer
    if (role === 'conductor' && this.protectedStoreUncertain) {
      // preserve uncertain role evidence instead of creating a second writer
      if (protectedRole) throw new CodexConductorProviderUnavailable();
      return undefined;
    }
    // one pending, failed or live conductor blocks a second protected agent allocation
    if (protectedRole && records.some(candidate => candidate.role === 'conductor')) return undefined;
    const id = randomUUID();
    // bind the allocated identity before publishing or starting it
    if (bindRestartAgent !== undefined && !await bindRestartAgent(id)) return undefined;
    const origin: StructuredRecord['origin'] = workerOwner !== undefined ? { davo: workerOwner.id } : spawnedBy !== undefined ? { conductor: spawnedBy } : 'operator';
    const record: StructuredRecord = { id, kind, placeId: place.id, home: place.home, sandboxed, ...(security === undefined ? {} : { security: { ...security } }), lifecycle: 'starting', origin, ...(role === undefined ? {} : { role }), launchedAt: Date.now(), processGeneration: 0, turnRevision: 0, turnEventRevision: 0, turnState: 'idle' };
    const live = this.idle();
    records.push(record);
    this.live.set(record.id, live);
    // protected startup has its own immutable intent and full role readback
    if (protectedRole) {
      const effort = model?.effort ?? entry?.effort;
      live.busy = true;
      try {
        const started = await this.startCodexConductor(record, live, place, { model: selected!, ...(effort === undefined ? {} : { effort }) },
          resume === undefined ? { kind: 'new' } : { kind: 'resume', threadId: resume }, undefined, signal);
        // a pending startup remains visible for exact reconciliation rather than minting a second owner
        if (started || record.codexConductorIntent !== undefined) return record.id;
        records.splice(records.indexOf(record), 1);
        this.live.delete(record.id);
        return undefined;
      } finally {
        // do not clear a model guard that owns delivery readiness
        if (this.live.get(record.id) === live && live.modelGuard === undefined) live.busy = false;
        this.changed(live);
      }
    }
    let stockStartupFence: symbol | undefined;
    // stock startup identity survives before metadata roots, attempts or holders can be created
    if (kind === 'omx' && this.processes.stockOmxStartup === true) {
      stockStartupFence = Symbol('stock-omx-startup');
      live.startupFence = stockStartupFence;
      live.busy = true;
      record.stockOmxIntent = resume === undefined
        ? { schema: 'rac-stock-omx-startup-intent/v1', operation: latest === true ? 'pending-latest' : 'new' }
        : { schema: 'rac-stock-omx-startup-intent/v1', operation: 'resume', conversation: resume };
      if (!await this.save() || !records.includes(record) || this.live.get(record.id) !== live || record.lifecycle !== 'starting') {
        const index = records.indexOf(record);
        if (index >= 0) records.splice(index, 1);
        this.live.delete(record.id);
        return undefined;
      }
    }
    const effort = model?.effort ?? entry?.effort;
    // apply a selected resume model only after conversation restoration
    if (model !== undefined && (resume !== undefined || latest === true) && structuredAdapterFor(kind)?.launchSetsModel !== true) {
      live.desiredModel = { model: model.model, ...(effort === undefined ? {} : { effort }) };
      // only server-validated implicit defaults bypass a missing explicit list
      if (configured === undefined && nativeDefaultValidated === true) live.desiredNativeDefault = true;
    }
    let started: boolean | undefined;
    let discardedNoEffect = false;
    try {
      started = await this.start(record, live, { id: record.id, kind, place, ...(resume === undefined ? {} : { resume }), ...(latest === true ? { continue: true as const } : {}), ...(entry === undefined && model === undefined ? {} : { model: { model: entry?.model ?? model!.model, ...(effort === undefined ? {} : { effort }) } }) });
      // discard eligible stage refusals only after independent no-effect proof
      const intent = record.stockOmxIntent;
      if (started === undefined && stockStartupFence !== undefined && intent !== undefined && record.holder === undefined
          && (live.refusal === 'omx_hook_trust_required' || live.refusal === 'omx_stock_resume_unowned' || live.refusal === 'omx_stock_launch_config_required')) {
        const generation = live.generation;
        const lifecycle = record.lifecycle;
        const processGeneration = record.processGeneration;
        // retain the exact startup fence while the ownership service checks for effects
        const selected = (): boolean => records.includes(record) && this.live.get(record.id) === live
          && live.startupFence === stockStartupFence && live.busy && live.generation === generation
          && record.lifecycle === lifecycle && record.processGeneration === processGeneration
          && record.stockOmxIntent === intent && record.holder === undefined;
        const recovered = await this.processes.recoverStockOmxIntent?.(record.id, record.home, intent).catch(() => undefined);
        // uncertain or retryable preparation continues through normal recovery
        if (recovered?.state === 'no-effect' && selected()) {
          const index = records.indexOf(record);
          records.splice(index, 1);
          // never lose the durable retry identity if persistence fails
          if (await this.save()) {
            this.live.delete(record.id);
            discardedNoEffect = true;
          } else records.splice(index, 0, record);
        }
      }
    } finally {
      // release only this launch's fence without overriding a later model or recovery guard
      if (stockStartupFence !== undefined && live.startupFence === stockStartupFence) {
        delete live.startupFence;
        if (live.modelGuard === undefined) live.busy = false;
      }
    }
    // clean up the refused launch before returning its safe reason
    if (started === undefined) {
      const retainedStockAttempt = !discardedNoEffect && (legacyHolder(record.holder)?.stockOmx !== undefined || record.stockOmxIntent !== undefined);
      // a durably staged stock attempt remains visible until exact startup recovery settles it
      if (retainedStockAttempt) {
        record.lifecycle = 'failed';
        record.reason = 'Its staged stock OMX launch requires recovery.';
        await this.save();
      } else if (!discardedNoEffect) {
        records.splice(records.indexOf(record), 1);
        this.live.delete(record.id);
      }
      this.changed();
      // replayable trust refusal requires that no staged attempt remains
      if (live.refusal === 'omx_hook_trust_required') {
        // hand unresolved staging to exact recovery instead of opening a duplicate launch
        if (retainedStockAttempt) throw new NativeStructuredLaunchError('omx_stock_launch_recovery_required', record.id);
        throw new NativeQuestionAdmissionError(live.refusal);
      }
      if (isNativeLaunchRefusal(live.refusal)) throw new NativeStructuredLaunchError(live.refusal);
    }
    return started === true ? record.id : undefined;
    });
  }


  /** How the console gives the Conductor its access, model and script deadline. */
  useConductor(options: ConductorOptions): void { this.conductor = options; }
  private conductor?: ConductorOptions;

  /**
   * The console's tools for each ordinary Agent, the Conductor's workers included, when the
   * operator lets Agents use them, and the MCP endpoint a kind that takes them by token calls; the
   * Conductor's own come from `useConductorTools`.
   */
  useAgentTools(options: AgentToolsOptions): void { this.agentTools = options; }
  private agentTools?: AgentToolsOptions;
  /** The console's tools for the Conductor, where its kind serves them over its protocol; one that takes them by token reaches `/mcp`. */
  useConductorTools(tools: (conductor: { id: string }) => ConsoleTools): void { this.conductorTools = tools; }
  private conductorTools?: (conductor: { id: string }) => ConsoleTools;
  private toolsFor(record: StructuredRecord): { tools?: ConsoleTools } {
    if (record.role === 'conductor') return this.byToken(record) || this.conductorTools === undefined ? {} : { tools: this.conductorTools({ id: record.id }) };
    return this.agentTools === undefined ? {} : { tools: this.agentTools.tools({ id: record.id, placeId: record.placeId }) };
  }
  // its kind cannot carry the console's tools over its protocol, so it reaches `/mcp` with a token
  private byToken(record: StructuredRecord): boolean { return !codexConductorRole(record.kind, record.role) && structuredAdapterFor(record.kind)?.toolsByToken === true; }

  /** The Places a resume relaunches an Agent at, by id. */
  usePlaces(place: (placeId: string) => Promise<Place | undefined>): void { this.place = place; }
  private place: (placeId: string) => Promise<Place | undefined> = async () => undefined;

  /**
   * Resume an Exited Agent: relaunch its process with the same id on its Conversation (or on
   * `conversationId`), and its held queue drains once it reports in. False when it is not Exited
   * or could not start again; it stays Exited then.
   */
  async resume(id: string, conversationId?: string, { automatic = false } = {}): Promise<boolean> {
    return await this.withMaintenanceAdmission(id, false, async () => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id) ?? this.idle();
      if (record === undefined || record.lifecycle !== 'exited' || live.busy) return false;
      this.live.set(id, live);
      // retry a pending stock switch before falling back to the displayed conversation
      const pending = record.kind === 'omx' && this.processes.stockOmxStartup === true && record.stockOmxIntent?.operation === 'resume'
        ? record.stockOmxIntent.conversation : undefined;
      const selected = conversationId ?? pending ?? record.conversationId;
      // an explicitly requested same-thread cold view keeps all existing guarded ownership
      if (guardedRetainedOwner(record, live)) return !automatic && await this.resumeGuardedCold(record, live, selected);
      return await this.relaunch(record, live, selected) === true;
    });
  }

  // start a new view only after the stock provider independently proves the old owner retired
  private async resumeGuardedCold(record: StructuredRecord, live: Live, conversationId: string | undefined): Promise<boolean> {
    if (record.kind !== 'omx' || record.role !== undefined || this.processes.stockOmxStartup !== true
      || record.lifecycle !== 'exited' || live.connection !== undefined || live.nativeHolderReconnect
      || record.stockOmxClear !== undefined || conversationId === undefined || record.conversationId !== conversationId) return false;
    const holder = legacyHolder(record.holder);
    const generation = live.generation;
    const processGeneration = record.processGeneration ?? 0;
    live.busy = true;
    try {
      let link = guardedColdResumeLink(record);
      // obtain a fresh exact retirement proof before dropping the old holder receipt
      if (holder !== undefined) {
        const holderProof = ownedNativeHolderProof(record);
        if (holder.stockOmx?.owner?.threadId !== conversationId || holderProof === undefined) return false;
        const retirement = await this.processes.recoverStockOmx?.(holder, record.home).catch(() => undefined);
        // finish any old-owner Calendar callback before dropping its holder identity
        await this.calendarMutation;
        if (retirement?.state !== 'retired-owner' || retirement.conversation !== conversationId || record.holder !== holder
          || this.live.get(record.id) !== live || live.generation !== generation || live.connection !== undefined
          || record.lifecycle !== 'exited' || record.conversationId !== conversationId || (record.processGeneration ?? 0) !== processGeneration) return false;
        const previous = record.guardedColdResume;
        const activity = record.calendarActivity;
        const calendarOwner = link?.calendarOwner ?? (activity?.retainedRecovery === true && activity.conversationId === conversationId
          && activity.processGeneration === processGeneration && holder.nativeProof !== undefined && holder.pid !== undefined && holder.startTime !== undefined
          ? { activityId: activity.activityId, processProofId: holder.nativeProof.processProofId, holderPid: holder.pid, holderStartTime: holder.startTime } : undefined);
        link = { conversationId, sourceGeneration: link?.sourceGeneration ?? processGeneration, sourceProof: link?.sourceProof ?? holderProof,
          retiredGeneration: processGeneration, ...(calendarOwner === undefined ? {} : { calendarOwner }) };
        record.guardedColdResume = link;
        delete record.holder;
        // keep the verified old lineage across preparation failures or a controller restart
        if (!await this.save()) {
          record.holder = holder;
          record.guardedColdResume = previous;
          await this.save();
          return false;
        }
      }
      // retry only the specific retired root selected by the durable preparation
      if (link === undefined || guardedColdResumeLink(record) !== link || link.successorProof !== undefined) return false;
      const started = await this.relaunch(record, live, conversationId, { guardedColdResume: link }) === true;
      // use the ordinary same-holder attach for all outcome reads on the verified successor
      const successor = guardedColdResumeLink(record);
      const connection = this.live.get(record.id)?.connection;
      if (!started || successor?.successorProof === undefined || connection === undefined || this.live.get(record.id) !== live
        || (record.lifecycle as AgentLifecycle) !== 'live') return false;
      live.busy = true;
      live.generation += 1;
      live.connection = undefined;
      live.nativeHolderReconnect = true;
      live.resyncing = true;
      record.lifecycle = 'failed';
      record.reason = 'Its resumed native holder is waiting for the retained view.';
      connection.close();
      await this.save();
      live.busy = false;
      const recoveryProcessKey = this.projectAgent(record).recoveryProcessKey;
      return recoveryProcessKey !== undefined && await this.reconnectHolder(record.id, recoveryProcessKey);
    } finally { live.busy = false; }
  }

  // recover an exact connection or finish its already authorized mode change
  async recoverConductorConnection(id: string, options: { signal?: AbortSignal; sandboxed?: boolean } = {}): Promise<boolean> {
    return await this.withMaintenanceAdmission('codex', false, async () => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id);
      const transition = record?.conductorSandboxTransition;
      const modeRetry = transition !== undefined && options.sandboxed === transition.to
        && record?.sandboxed === transition.to && record.conversationId === transition.conversation;
      // ordinary attachment cannot cross a retirement marker or another operation
      if (record === undefined || !codexConductorRole(record.kind, record.role) || live === undefined
          || live.busy || live.connection !== undefined || live.nativeHolderReconnect !== true
          || options.signal?.aborted || record.lifecycle === 'live' || record.lifecycle === 'starting'
          || record.conductorRetirement !== undefined && !modeRetry) return false;
      live.busy = true;
      try {
        // only the persisted transition can reuse the qualified replacement path
        if (modeRetry) return await this.relaunchCodexConductor(record, live, transition.conversation,
          { model: record.model, requireConversation: true }, options.signal);
        // an unknown result leaves the existing hold and diagnostic intact
        return await this.recoverCodexConductor(record, live, true, options.signal) === 'live';
      } finally {
        // retain any model guard reservation on the exact recovered owner
        if (this.live.get(id) === live && live.modelGuard === undefined) {
          live.busy = false;
          this.changed(live);
        }
      }
    });
  }

  /** Reconnect the selected holder, with verified same-conversation restart for protected Conductor. */
  async reconnectHolder(id: string, recoveryProcessKey: string): Promise<boolean> {
    const selected = (await this.load()).find(candidate => candidate.id === id);
    // protected reconnect can retire and replace so its prospective kind must be admitted
    const target = selected !== undefined && codexConductorRole(selected.kind, selected.role) ? selected.kind : id;
    return await this.withMaintenanceAdmission(target, false, async () => {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    // protected recovery never falls through to ordinary native worker receipts
    if (record !== undefined && codexConductorRole(record.kind, record.role)) {
      if (live === undefined || live.busy || live.nativeHolderReconnect !== true || live.connection !== undefined
          || record.lifecycle === 'live' || record.lifecycle === 'starting' || this.projectAgent(record).recoveryProcessKey !== recoveryProcessKey) return false;
      return await this.reconnectCodexConductor(record, live);
    }
    const holder = record === undefined ? undefined : this.nativeHolderReceipt(record);
    // only the current displayed recovery identity may attempt a reconnect
    if (record === undefined || live === undefined || holder === undefined || record.lifecycle === 'live' || record.lifecycle === 'starting' || live.nativeHolderReconnect !== true || live.busy || live.connection !== undefined || this.projectAgent(record).recoveryProcessKey !== recoveryProcessKey) return false;
    const conversation = record.conversationId!;
    const processGeneration = record.processGeneration;
    const previousLifecycle = record.lifecycle;
    const previousReason = record.reason;
    const exitOwner = this.witnessedExitOwner(record);
    const attempt = ++live.generation;
    live.busy = true;
    this.changed(live);
    let attached: StructuredProcess | undefined;
    let lost = false;
    let committed = false;
    let expired = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // bound transport recovery only without expiring any operator question
    const deadline = new Promise<undefined>(resolve => {
      // abandon this provisional attempt rather than stopping its native holder
      timer = setTimeout(() => { expired = true; controller.abort(); resolve(undefined); }, this.options.reconnectTimeoutMs ?? 30_000);
    });
    // share one budget across liveness checks and the native handshake
    const withinDeadline = async <T>(operation: Promise<T>): Promise<T | undefined> => await Promise.race([operation, deadline]);
    const events: StructuredEvent[] = [];
    const next = this.idle();
    Object.assign(next, { generation: attempt, busy: true, resyncing: true, guarded: true, revision: live.revision, replySourceGeneration: live.replySourceGeneration + 1, noticeCount: live.noticeCount, notices: [...live.notices] });
    // keep provisional events private until the exact thread and replay are proved
    const receive = (event: StructuredEvent): void => {
      if (committed) { this.observe(record, next, attempt, event); return; }
      // late provider replay has no authority after this attempt expires
      if (expired) return;
      // a terminal or oversized replay cannot authorize a recovered connection
      if (event.type === 'exited' || events.length >= maxReconnectEvents) { lost = true; return; }
      events.push(event);
    };
    // never accept a mismatched thread, unverified history or forbidden restored model
    const replayReady = (): boolean => {
      if (lost || !events.some(event => event.type === 'conversation' && event.id === conversation) || !events.some(event => event.type === 'history' && event.conversationId === conversation)) return false;
      // every identity-bearing replay event must belong to the same selected conversation
      if (events.some(event => event.type === 'conversation' && event.id !== conversation || event.type === 'history' && event.conversationId !== conversation)) return false;
      const allowed = this.options.allowedModels?.(record.kind);
      const model = events.filter(event => event.type === 'model').at(-1);
      return allowed === undefined || model?.type === 'model' && allowed.some(entry => entry.model === model.current.model);
    };
    // freeze the exact persisted owner before each asynchronous boundary
    const stillSelected = (): boolean => !expired && this.live.get(id) === live && live.generation === attempt && record.holder === holder && record.conversationId === conversation && record.processGeneration === processGeneration && record.lifecycle === previousLifecycle;
    // newly verified holder absence permits the ordinary Exited state, not an automatic replacement
    const checkRunning = async (): Promise<boolean> => {
      const running = await withinDeadline(Promise.resolve(this.processes.holderRunning?.(holder)).catch(() => undefined));
      if (!stillSelected()) return false;
      // restore Resume only after exact tagged absence, never on a transport error
      if (running === false) {
        delete live.nativeHolderReconnect;
        live.resyncing = false;
        this.processExited(record, live, exitOwner);
        record.lifecycle = 'exited';
        record.reason = 'The native holder has exited. Resume can start a new process.';
        await this.save();
        this.changed(live);
      }
      return running === true;
    };
    try {
      // only a proved running tagged holder may be contacted
      if (!await checkRunning()) return false;
      attached = await withinDeadline(this.processes.attach(holder, record.kind, receive, { cwd: record.home, conversation, signal: controller.signal, ...(record.version === undefined ? {} : { version: record.version }), ...(guardedColdResumeLink(record)?.successorProof === undefined ? {} : { guardedColdResume: true as const }) }).then(result => {
        // a late provider result must release only its own provisional connection
        if (expired) { result?.connection.close(); return undefined; }
        return result;
      }).catch(() => undefined));
      // the attach boundary independently checks the persisted native proof and child hello
      if (attached === undefined || !this.sameNativeHolder(holder, attached.holder) || !stillSelected() || await withinDeadline(Promise.resolve(attached.connection.reconcileNative?.(conversation)).catch(() => false)) !== true || !stillSelected() || !replayReady()) return false;
      // recheck tagged liveness after the native handshake, before making replay visible
      if (!await checkRunning() || !replayReady()) return false;
      // durable adoption is not transport work and must complete atomically
      clearTimeout(timer);
      // preserve the old durable holder receipt and generation, not a replacement identity
      const connection = attached.connection;
      Object.assign(next, { connection, cursor: attached.cursor, raw: attached.raw, replyRuntimeGeneration: attached.replyRuntimeGeneration });
      // keep the outage visible through provisional adoption and replay persistence
      next.nativeHolderReconnect = true;
      this.live.set(id, next);
      record.lifecycle = 'live';
      delete record.reason;
      // no queued work or operator answer can see an uncommitted replay
      if (!await this.save() || !replayReady()) {
        record.lifecycle = previousLifecycle;
        // restore the exact previous disconnected state on any failed commit
        if (previousReason === undefined) delete record.reason; else record.reason = previousReason;
        this.live.set(id, live);
        await this.save();
        return false;
      }
      committed = true;
      // a restored active prompt must be visible before history reconciles its turn frontier
      next.working = events.some(event => event.type === 'history' && event.activePrompt === true);
      // publish only the now-authoritative replay in its original order
      for (const event of events) this.observe(record, next, attempt, event);
      next.resyncing = record.turnUncertain === true || record.retainedIdleAttempt !== undefined;
      const persisted = await this.save();
      const allowed = this.options.allowedModels?.(record.kind);
      // never release activity until the restored frontier is durable and the model remains permitted
      if (!persisted || allowed !== undefined && !allowed.some(entry => entry.model === next.model?.model)) {
        await this.classifyNativeConnectionLoss(record, next, attempt);
        next.busy = false;
        return false;
      }
      next.busy = false;
      // an intervening loss or replacement owns the marker now
      const stillConnected = (): boolean => this.live.get(id) === next && next.generation === attempt && next.connection === connection && record.lifecycle === 'live';
      // clear only the outage owned by the durably adopted connection
      if (!stillConnected()) return false;
      delete next.nativeHolderReconnect;
      this.changed(next);
      this.retryRetainedCalendar(record);
      return stillConnected();
    } finally {
      clearTimeout(timer);
      expired = true;
      // unsuccessful recovery detaches only this provisional client, never its child
      if (!committed) { controller.abort(); attached?.connection.close(); live.busy = false; this.changed(live); }
    }
    });
  }

  // identify the exact native holder receipt eligible for reconnect-only recovery
  private nativeHolderReceipt(record: StructuredRecord): HolderRef | undefined {
    // a requested clear must not reconnect its source as the selected conversation
    if (record.stockOmxClear !== undefined) return undefined;
    return this.nativeHolderIdentity(record);
  }

  // validate the retained holder independently of its available recovery actions
  private nativeHolderIdentity(record: StructuredRecord): HolderRef | undefined {
    const holder = legacyHolder(record.holder);
    // stock recovery requires a committed exact selected owner
    if (holder?.stockOmx !== undefined && (holder.stockOmxHolder === undefined || record.conversationId === undefined || !validStockOmxHolderControl(holder.stockOmx, holder, record.conversationId))) return undefined;
    return codexFamily(record.kind) && record.role === undefined && record.conversationId !== undefined && holder?.agentId === record.id && holder.pid !== undefined && holder.startTime !== undefined && holder.nativeProof?.kind === record.kind ? holder : undefined;
  }

  // permit only retirement of the disconnected owner selected by the clear marker
  private pendingClearCloseHolder(record: StructuredRecord, live: Live | undefined): HolderRef | undefined {
    const marker = record.stockOmxClear;
    // connected work and unsettled sends keep their existing lifecycle guards
    if (marker === undefined || record.kind !== 'omx' || (record.lifecycle !== 'failed' && record.lifecycle !== 'exited')
        || live === undefined || live.connection !== undefined || live.working || live.compacting || live.questions.length > 0
        || guardedRetainedOwner(record, live) || record.stockOmxIntent !== undefined
        || marker.conversationId !== record.conversationId || marker.processGeneration !== (record.processGeneration ?? 0)) return undefined;
    const holder = this.nativeHolderIdentity(record);
    return holder?.stockOmx?.owner?.threadId === marker.conversationId ? holder : undefined;
  }

  // compare immutable holder and process proof identity, ignoring the replay cursor
  private sameNativeHolder(expected: HolderRef, observed: HolderRef): boolean {
    const a = expected.nativeProof;
    const b = observed.nativeProof;
    // stock control and owner must survive replay unchanged
    if (!isDeepStrictEqual(expected.stockOmx, observed.stockOmx) || !isDeepStrictEqual(expected.stockOmxHolder, observed.stockOmxHolder)
        || !isDeepStrictEqual(expected.stockOmxAttempt, observed.stockOmxAttempt)) return false;
    return expected.agentId === observed.agentId && expected.pane === observed.pane && expected.socket === observed.socket && expected.tmuxSocket === observed.tmuxSocket && expected.host === observed.host && expected.sandboxGeneration === observed.sandboxGeneration && expected.pid === observed.pid && expected.startTime === observed.startTime && a !== undefined && b !== undefined && a.kind === b.kind && a.processProofId === b.processProofId && a.processLaunchGeneration === b.processLaunchGeneration && a.contextClass === b.contextClass && a.admittedAt === b.admittedAt;
  }

  // permit startup recovery to advance only the exact provisional control to its committed owner
  private sameRecoveredStockHolder(expected: HolderRef, recovery: Extract<StockOmxStartupRecovery, { state: 'committed' }>): boolean {
    const observed = recovery.holder;
    const pending = expected.stockOmx;
    const committed = observed.stockOmx;
    return pending !== undefined && committed?.owner !== undefined
      && committed.generation === pending.generation + (pending.owner === undefined ? 1 : 0)
      && (pending.owner === undefined || isDeepStrictEqual(pending.owner, committed.owner))
      && committed.owner.threadId === recovery.conversation
      && validStockOmxHolderControl(committed, observed, recovery.conversation)
      && this.sameNativeHolder(expected, { ...observed, stockOmx: pending });
  }

  /**
   * Stop the Agent's process, if it runs, and start it again on its Conversation, keeping its id and
   * queue. Not while it works: its Turn would never end, and the queue behind it would not wait.
   */
  async restart(id: string, { requireConversation = false, managedOmx, recoverHeldConductor, recoveryProcessKey, heldRecoveryCurrent, signal }: {
    requireConversation?: boolean; managedOmx?: ManagedOmxRestart; recoverHeldConductor?: true; recoveryProcessKey?: string;
    heldRecoveryCurrent?(): boolean; signal?: AbortSignal
  } = {}): Promise<boolean> {
    return await this.withMaintenanceAdmission(id, false, async () => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id) ?? this.idle();
      if (record === undefined || guardedRetainedOwner(record, live) || live.busy || live.working || record.lifecycle === 'starting') return false;
      let heldRecovery: RelaunchSettings['heldRecovery'];
      // an explicit recovery needs current operator authority over the exact failed process
      if (recoverHeldConductor === true) {
        if (!codexConductorRole(record.kind, record.role) || record.lifecycle !== 'failed' || live.connection !== undefined
            || recoveryProcessKey === undefined || this.recoveryProcessKey(record, live) !== recoveryProcessKey
            || heldRecoveryCurrent?.() !== true) return false;
        heldRecovery = { key: recoveryProcessKey, current: heldRecoveryCurrent };
      }
      this.live.set(id, live);
      // a managed target cannot authorize replacing a different source or conversation
      if (managedOmx !== undefined) {
        const source = await this.automationIdentity(id, 'omx');
        // only the exact connected ordinary stock owner participates in automatic handoff
        if (record.kind !== 'omx' || record.role !== undefined || !requireConversation || source?.connected !== true
            || source.stockLaunchGeneration === undefined || source.generation !== managedOmx.sourceGeneration
            || record.conversationId !== managedOmx.conversation || this.live.get(id) !== live || live.working || live.busy) return false;
      }
      // an interrupted clear may only retire its exact source and retry a fresh owner
      if (record.stockOmxClear !== undefined && (requireConversation || !await this.finishStockOmxClear(record, live))) return false;
      return await this.relaunch(record, live, record.conversationId, { requireConversation, heldRecovery, signal,
        ...(managedOmx === undefined ? {} : { managedOmx }) }) === true;
    });
  }

  // change only the selected idle role, never its conversation or structured actor
  async setConductorSandbox(id: string, sandboxed: boolean, signal?: AbortSignal): Promise<boolean> {
    // prospective replacements need launch-kind admission before any predecessor retirement
    const target = (await this.load()).find(candidate => candidate.id === id)?.kind ?? id;
    return await this.withMaintenanceAdmission(target, false, async () => {
      const records = await this.load();
      const record = records.find(candidate => candidate.id === id);
      const live = this.live.get(id) ?? this.idle();
      const conversation = record?.conversationId;
      const protectedRole = record !== undefined && codexConductorRole(record.kind, record.role);
      // do not race startup, active native work, or a previously selected successor
      if (record?.role !== 'conductor' || guardedRetainedOwner(record, live) || this.protectedStoreUncertain || record.lifecycle === 'starting'
          || record.conductorSandboxTransition !== undefined || conversation === undefined || live.busy || live.working
          || live.questions.length !== 0 || live.compacting || (live.scripts?.size ?? 0) !== 0
          || record.turnState === 'working' || records.some(candidate => candidate !== record && candidate.role === 'conductor')) return false;
      // equality does not constitute a restart request
      if (record.sandboxed === sandboxed) return true;
      // uncertainty can only be resolved by the original protected owner or its exact retained retirement
      if (record.conductorRetirement === undefined && (record.turnUncertain || live.resyncing) && !protectedRole) return false;
      const from = record.sandboxed;
      const holder = record.holder;
      const intent = record.codexConductorIntent;
      const generation = live.generation;
      const revision = record.turnEventRevision;
      const lifecycle = record.lifecycle;
      this.live.set(id, live);
      live.busy = true;
      // asynchronous qualification cannot transfer the selected idle source
      const current = (): boolean => signal?.aborted !== true && records.includes(record) && this.live.get(id) === live && live.busy
        && live.generation === generation && record.turnEventRevision === revision && record.lifecycle === lifecycle
        && record.holder === holder && record.codexConductorIntent === intent && record.conversationId === conversation
        && record.sandboxed === from && !live.working && live.questions.length === 0 && !live.compacting && (live.scripts?.size ?? 0) === 0;
      try {
        const place = await this.place(record.placeId);
        // do not retire until the successor's exact place has been selected
        if (place === undefined || place.home !== record.home || !current()) return false;
        if (protectedRole) {
          const provider = this.processes.codexConductor;
          const selected = codexConductorHolderRef(holder);
          // ownerless originals need a terminal record and an independently proved retired source
          if (provider === undefined || selected === undefined && (holder !== undefined || intent !== undefined || lifecycle !== 'exited')
              || placeHostRoot(place) !== place.home || !validCodexConductorThread(conversation)) return false;
          const scope = this.protectedScope(record, current);
          const source = await provider.prepareSandboxChange?.(selected, scope, sandboxed);
          // the qualified source must be the old descriptor, not another retired generation
          if (!current() || source === undefined || selected !== undefined && (intent === undefined || !isDeepStrictEqual(source, intent.binding)
              || !matchesCodexConductorIntent(selected, intent))) return false;
          const transition = Object.freeze({ from, to: sandboxed, conversation, source });
          // persist the new mode only as part of terminal settlement
          if (selected !== undefined ? !await this.retireCodexConductor(record, live, { sandboxTransition: transition, sourceStillIdle: current, signal })
              : !await this.settleConductorRetirement(record, live, conversation, transition)) return false;
        } else {
          const history = structuredAdapterFor(record.kind)?.conversations;
          // legacy adapters also require the exact resume target before retirement
          if ((record.kind !== 'pi' && record.kind !== 'claude') || history?.validId(conversation) !== true
              || await history.locate(conversation, record.home, this.conversationEnvironment(record.kind)) === undefined || !current()) return false;
          const transition = Object.freeze({ from, to: sandboxed, conversation });
          // use the same physical retirement proof as a cutover without removing its actor
          if (holder !== undefined) {
            if (!await this.retireLegacyConductor(record, records, live,
              async () => await this.settleConductorRetirement(record, live, conversation, transition), current)) return false;
          } else if (lifecycle !== 'exited' || intent !== undefined || live.connection !== undefined
              || !await this.settleConductorRetirement(record, live, conversation, transition)) return false;
        }
        // the retained transition also fences restart retries after a failed first launch
        return await this.relaunch(record, live, conversation, { requireConversation: true, signal }) === true;
      } catch { return false; }
      finally {
        // release only this owner's admission fence
        if (this.live.get(id) === live && live.modelGuard === undefined) live.busy = false;
      }
    });
  }

  /** Restart only the exact process generation a durable command claimed. */
  async restartAtGeneration(id: string, expectedGeneration: number, commandId?: string): Promise<'ok' | 'target_changed' | 'invalid_state' | 'unknown'> {
    return await this.withMaintenanceAdmission<'ok' | 'target_changed' | 'invalid_state' | 'unknown'>(id, 'invalid_state', async () => {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id) ?? this.idle();
    if (record === undefined || (record.processGeneration ?? 0) !== expectedGeneration) return 'target_changed';
    if (guardedRetainedOwner(record, live) || live.busy || live.working || record.lifecycle === 'starting') return 'invalid_state';
    if (commandId !== undefined && record.lifecycleCommand?.commandId !== commandId && this.lifecycleCommandOwnsProcess(record)) return 'target_changed';
    this.live.set(id, live);
    // reserve before marker persistence can yield to another lifecycle mutation
    live.busy = true;
    const previousMarker = record.lifecycleCommand;
    try {
      // claim one durable marker before the replacing effect
      if (commandId !== undefined) {
        record.lifecycleCommand = { commandId, expectedGeneration };
        if (!await this.save()) {
          // a failed claim cannot remain authoritative in memory
          if (previousMarker === undefined) delete record.lifecycleCommand; else record.lifecycleCommand = previousMarker;
          return 'invalid_state';
        }
        const current = (await this.load()).find(candidate => candidate.id === id);
        // a concurrent Close or target change invalidates the saved claim before any effect
        if (current !== record || (record.processGeneration ?? 0) !== expectedGeneration || record.lifecycleCommand?.commandId !== commandId || record.lifecycleCommand.expectedGeneration !== expectedGeneration || record.lifecycleCommand.effectGeneration !== undefined) return 'target_changed';
      }
      // only a verified adoption with a confirmed completion can acknowledge success
      if (await this.relaunch(record, live, record.conversationId, { commandId }) === true) return 'ok';
      const marker = record.lifecycleCommand;
      const holder = codexConductorHolderRef(record.holder);
      // an exact staged replacement stays uncertain instead of becoming a terminal refusal
      return commandId !== undefined && marker?.commandId === commandId && marker.startupAttemptId !== undefined
        && marker.startupAttemptId === record.codexConductorIntent?.attemptId && record.processGeneration === expectedGeneration + 1
        && holder !== undefined && matchesCodexConductorIntent(holder, record.codexConductorIntent!) ? 'unknown' : 'invalid_state';
    } finally {
      live.busy = false;
    }
    });
  }

  /** Resume only the exact exited generation a durable command claimed. */
  async resumeAtGeneration(id: string, expectedGeneration: number, conversationId?: string, commandId?: string): Promise<'ok' | 'target_changed' | 'invalid_state'> {
    return await this.withMaintenanceAdmission<'ok' | 'target_changed' | 'invalid_state'>(id, 'invalid_state', async () => {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id) ?? this.idle();
    if (record === undefined || (record.processGeneration ?? 0) !== expectedGeneration) return 'target_changed';
    if (guardedRetainedOwner(record, live) || record.lifecycle !== 'exited' || live.busy) return 'invalid_state';
    if (commandId !== undefined && record.lifecycleCommand?.commandId !== commandId && this.lifecycleCommandOwnsProcess(record)) return 'target_changed';
    this.live.set(id, live);
    // reserve before marker persistence can yield to another lifecycle mutation
    live.busy = true;
    const previousMarker = record.lifecycleCommand;
    try {
      // claim one durable marker before the replacing effect
      if (commandId !== undefined) {
        record.lifecycleCommand = { commandId, expectedGeneration };
        if (!await this.save()) {
          // a failed claim cannot remain authoritative in memory
          if (previousMarker === undefined) delete record.lifecycleCommand; else record.lifecycleCommand = previousMarker;
          return 'invalid_state';
        }
        const current = (await this.load()).find(candidate => candidate.id === id);
        // a concurrent Close or target change invalidates the saved claim before any effect
        if (current !== record || (record.processGeneration ?? 0) !== expectedGeneration || record.lifecycleCommand?.commandId !== commandId || record.lifecycleCommand.expectedGeneration !== expectedGeneration || record.lifecycleCommand.effectGeneration !== undefined) return 'target_changed';
      }
      return await this.relaunch(record, live, conversationId ?? record.conversationId, { commandId }) === true ? 'ok' : 'invalid_state';
    } finally {
      live.busy = false;
    }
    });
  }

  /** Stop the Agent's process and leave it Exited, saying why; a resume or restart starts it again. */
  async stop(id: string, reason: string): Promise<boolean> {
    return await this.withMaintenanceAdmission(id, false, async () => {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id) ?? this.idle();
    if (record === undefined || guardedRetainedOwner(record, live) || live.busy) return false;
    // a generic stop cannot discard an unresolved predecessor retirement
    if (record.conductorRetirement !== undefined) return false;
    this.live.set(id, live);
    // protected stop never erases an unverified physical owner
    if (codexConductorRole(record.kind, record.role)) {
      if (!await this.retireCodexConductor(record, live)) return false;
      record.reason = reason;
      await this.save();
      this.changed(live);
      return true;
    }
    // its process's last events change nothing now: it ends here as an exit does, its queue waiting for a resume
    live.generation += 1;
    live.connection?.close();
    this.processExited(record, live);
    live.resyncing = false;
    const legacy = legacyHolder(record.holder);
    // legacy stop cannot reach a protected physical holder
    if (legacy !== undefined) await this.processes.stop(legacy, record);
    this.discardAcknowledgedOutcome(record, live);
    record.holder = undefined;
    Object.assign(record, { lifecycle: 'exited', reason });
    await this.save();
    this.changed(live);
    return true;
    });
  }

  /** The Agent whose current process holds this console MCP token, if any. */
  async tokenHolder(token: string): Promise<StructuredRecord | undefined> {
    const hash = tokenHash(token);
    return (await this.load()).find(record => record.access === hash);
  }

  // reconcile failed publication without assuming that rejection means rename had no effect
  private async refuseStockOmxClear(record: StructuredRecord, live: Live, marker: NonNullable<StructuredRecord['stockOmxClear']>): Promise<void> {
    // queue readback behind prior publications and keep later saves behind its finalized state
    const decision = this.mutation.then(async () => {
      try {
        const stored: unknown = JSON.parse(await readFile(this.file, 'utf8'));
        const candidates = Array.isArray(stored) ? stored.filter(candidate => candidate?.id === record.id) : [];
        const source = candidates.length === 1 ? candidates[0] : undefined;
        // only exact marker-free durable readback permits the original connection to remain usable
        if (source?.stockOmxClear === undefined && source?.id === record.id && source.kind === record.kind
            && source.home === record.home && source.conversationId === marker.conversationId
            && (source.processGeneration ?? 0) === marker.processGeneration && isDeepStrictEqual(source.holder, record.holder)) {
          const directory = await open(dirname(this.file), 'r');
          // establish the marker-free directory entry before exposing the source as usable
          try { await directory.sync(); } finally { await directory.close(); }
          delete record.stockOmxClear;
          return;
        }
      } catch { /* ambiguous publication remains fenced below */ }
      record.stockOmxClear = marker;
      record.lifecycle = 'failed';
      record.reason = 'Its stock OMX clear intent could not be reconciled with durable storage.';
      record.turnState = 'unknown';
      record.turnUncertain = true;
      delete record.access;
      delete live.access;
      live.generation += 1;
      live.connection?.close();
      live.connection = undefined;
      live.working = false;
      live.turn = undefined;
      live.questions = [];
      live.resyncing = true;
      this.endScripts(live);
      this.changed(live);
    });
    // retain the same failure-isolated queue contract as ordinary record publication
    this.mutation = decision.catch(error => { console.error('[structured] clear reconciliation failed:', error instanceof Error ? error.message : error); });
    await decision;
  }

  // settle only a durably selected clear through the existing exact provider retirement
  private async finishStockOmxClear(record: StructuredRecord, live: Live): Promise<boolean> {
    const marker = record.stockOmxClear;
    const holder = legacyHolder(record.holder);
    // persisted routing never substitutes for the provider's independently verified stop
    if (guardedRetainedOwner(record, live) || marker === undefined || holder?.stockOmx?.owner?.threadId !== marker.conversationId
        || record.conversationId !== marker.conversationId || (record.processGeneration ?? 0) !== marker.processGeneration) return false;
    const wasBusy = live.busy;
    live.busy = true;
    const generation = live.generation += 1;
    live.connection?.close();
    live.connection = undefined;
    this.endScripts(live);
    // every awaited phase must retain this exact source and controller generation
    const selected = (expectedGeneration = generation): boolean => this.live.get(record.id) === live && live.generation === expectedGeneration
      && record.stockOmxClear === marker && record.holder === holder
      && !guardedRetainedOwner(record, live)
      && record.conversationId === marker.conversationId && (record.processGeneration ?? 0) === marker.processGeneration;
    try {
      // retries must establish a fully synced marker even after an ambiguous earlier publication
      if (!await this.save()) {
        record.lifecycle = 'failed';
        record.reason = 'Its pending stock OMX clear could not be persisted before retirement.';
        this.changed(live);
        return false;
      }
      // a durable retry cannot retire an owner replaced while its marker was syncing
      if (!selected()) return false;
      try { await this.processes.stop(holder, record); }
      catch (error) {
        // a stop failure belongs only to the source that attempted retirement
        if (!selected()) return false;
        const lossGeneration = record.lifecycle === 'live' ? generation + 1 : generation;
        // retain the marker even if retirement is uncertain so restart cannot resume the old thread
        await this.classifyNativeConnectionLoss(record, live, generation);
        // keep the bounded failure cause after the exact source has been classified
        if (error instanceof StockOmxHolderRetirementError && selected(lossGeneration)) {
          record.reason = error.message;
          await this.save();
          // avoid publishing a notice for a source displaced during persistence
          if (selected(lossGeneration)) this.changed(live);
        }
        return false;
      }
      // a provider receipt for a changed selection cannot advance this clear
      if (!selected()) return false;
      this.discardAcknowledgedOutcome(record, live);
      delete record.holder;
      delete record.conversationId;
      // retired context cannot return with a persistence recovery marker
      live.usage = undefined;
      delete record.stockOmxClear;
      record.stockOmxIntent = { schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' };
      record.lifecycle = 'exited';
      record.reason = 'Its stock OMX owner was cleared and a fresh start can be retried.';
      delete live.nativeHolderReconnect;
      live.resyncing = false;
      // retain phase one on failure so both this controller and a new one retry retirement exactly
      if (!await this.save()) {
        record.holder = holder;
        record.conversationId = marker.conversationId;
        record.stockOmxClear = marker;
        delete record.stockOmxIntent;
        record.lifecycle = 'failed';
        record.reason = 'Its retired stock OMX clear could not be persisted.';
        this.changed(live);
        return false;
      }
      this.changed(live);
      return true;
    } finally { live.busy = wasBusy; }
  }

  // snapshot only routing selectors; provider methods independently revalidate physical state
  private protectedScope(record: StructuredRecord, current: () => boolean): CodexConductorProviderScope {
    const holder = codexConductorHolderRef(record.holder);
    const transition = record.conductorSandboxTransition;
    return Object.freeze({ agentId: record.id, placeId: record.placeId, cwd: record.home, sandboxed: record.sandboxed, current,
      ...(transition?.source === undefined ? {} : { sandboxTransition: Object.freeze({ from: transition.from, to: transition.to,
        conversation: transition.conversation, source: transition.source }) }),
      ...(record.codexConductorIntent === undefined ? {} : { intent: record.codexConductorIntent }),
      ...(holder === undefined ? {} : { holder }), ...(record.conversationId === undefined ? {} : { conversation: record.conversationId }) });
  }

  // withhold provider output until this exact process and generation have been made durable
  private protectedEvents(current: () => boolean, observe: (event: StructuredEvent) => void) {
    const pending: StructuredEvent[] = [];
    let retainedBytes = 0;
    let released = false;
    let held = false;
    return {
      // a malformed or overflowing startup stream cannot supply a partial recovery baseline
      receive(event: StructuredEvent) {
        // stale events never reach a successor
        if (held || !current()) return;
        // preserve arrival order both before and after durable adoption
        if (released) { observe(event); return; }
        try {
          retainedBytes += Buffer.byteLength(JSON.stringify(event));
          // bound bytes as well as the number of provisional records
          if (pending.length >= 512 || retainedBytes > 12 * 1024 * 1024) throw new Error('Protected event buffer unavailable');
          pending.push(event);
        } catch { held = true; pending.length = 0; }
      },
      // inspect a bounded baseline without publishing or consuming its events
      inspect(): readonly StructuredEvent[] | undefined {
        return held || released || !current() ? undefined : pending;
      },
      // drain the provisional sequence once, then let live events flow
      release(): boolean {
        // late release or previous overflow never grants observation
        if (held || released || !current()) return false;
        released = true;
        // each event still belongs to the exact accepted lifecycle
        for (const event of pending.splice(0)) {
          // exit and other terminal events fence the remainder
          if (!current()) return false;
          observe(event);
        }
        return current();
      },
    };
  }

  // retain the uncertain generation without guessing which effects happened
  private async holdCodexConductor(record: StructuredRecord, live: Live, why: string): Promise<void> {
    live.generation += 1;
    live.connection?.close();
    // loss of the controller does not settle a native turn or synthesize terminal history
    live.connection = undefined;
    live.turn = undefined;
    live.working = false;
    live.questions = [];
    this.endScripts(live);
    live.resyncing = true;
    // expose reconnect only when the retained selector is structurally exact
    if (codexConductorHolderRef(record.holder) !== undefined) live.nativeHolderReconnect = true;
    else delete live.nativeHolderReconnect;
    delete live.nonce;
    delete live.reported;
    delete live.access;
    delete record.access;
    record.lifecycle = 'failed';
    record.reason = why;
    record.turnState = 'unknown';
    record.turnUncertain = true;
    record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
    await this.save();
    this.changed(live);
  }

  // the initial attempt and exact allocated holder are durable before the provider may initialize native work
  private async startCodexConductor(record: StructuredRecord, live: Live, place: Place, model: ModelSetting,
    selection: CodexConductorStartupSelection, commandId?: string, signal?: AbortSignal): Promise<boolean> {
    const provider = this.processes.codexConductor;
    const records = await this.load();
    // no missing or uncertain route can be made a fresh launch by an ordinary provider
    if (signal?.aborted || provider === undefined || this.protectedStoreUncertain || record.holder !== undefined || record.codexConductorIntent !== undefined
        || record.conductorRetirement !== undefined || place.id !== record.placeId || place.home !== record.home || placeHostRoot(place) !== place.home) return false;
    const oldBusy = live.busy;
    const generation = live.generation += 1;
    const processGeneration = (record.processGeneration ?? 0) + 1;
    live.busy = true;
    const nonce = randomBytes(16).toString('base64url');
    live.nonce = nonce;
    const intent = codexConductorStartupIntent({ schema: codexConductorStartupSchema, attemptId: randomUUID(), selection });
    // selectors originate here, but even a programmer mistake must fail closed
    if (intent === undefined) { live.busy = oldBusy; return false; }
    record.codexConductorIntent = intent;
    record.lifecycle = 'starting';
    delete record.reason;
    delete record.access;
    delete live.access;
    delete live.nativeHolderReconnect;
    Object.assign(live, { model: undefined, models: undefined, nativeModel: undefined, nativeCapabilities: undefined, pendingModel: undefined,
      desiredModel: undefined, desiredNativeDefault: undefined, serviceTier: undefined, guarded: undefined, resyncing: true });
    // this scope remains current through adoption and idle cursor persistence but not retirement or replacement
    const selected = (): boolean => records.includes(record) && this.live.get(record.id) === live && live.generation === generation
      && record.codexConductorIntent?.attemptId === intent.attemptId && record.conductorRetirement === undefined
      && (record.lifecycle === 'starting' || record.lifecycle === 'live');
    // cancellation revokes admission without erasing the exact staged owner
    const current = (): boolean => signal?.aborted !== true && selected();
    // staging mutates the record from the provider callback, not the caller's earlier empty snapshot
    const selectedHolder = (holder: CodexConductorHolderRef): boolean => record.holder === holder;
    let bound: CodexConductorStartupIntent | undefined;
    const publication: { staged?: CodexConductorHolderRef } = {};
    let publishing = false;
    let succeeded = false;
    let rejected = false;
    let process: StructuredProcess<CodexConductorHolderRef> | undefined;
    const events = this.protectedEvents(current, event => {
      // wrong or unproved native thread observations cannot overwrite the persisted selection
      if (event.type === 'conversation' && (!validCodexConductorThread(event.id)
          || selection.kind === 'resume' && event.id !== selection.threadId
          || record.conversationId !== undefined && event.id !== record.conversationId)) {
        rejected = true;
        // a changed native thread after activation cannot continue with the old owner identity
        if (succeeded) void this.holdCodexConductor(record, live, 'Its Codex Conductor thread no longer matches the selected owner.');
        return;
      }
      // the protected provider verifies containment itself instead of reporting an ordinary worker handshake
      if (event.type === 'report') return;
      // restore native activity only after the startup was durably adopted
      if (event.type === 'history' && typeof event.activePrompt === 'boolean') live.working = event.activePrompt;
      this.observe(record, live, generation, event);
    });
    // a terminal candidate cannot publish a partial startup baseline
    const receive = (event: StructuredEvent): void => {
      if (!succeeded && event.type === 'exited') rejected = true;
      events.receive(event);
    };
    try {
      // even apparently fresh records require the independent host/pool reservation check
      if (!await this.save() || !current()) return false;
      const scope = Object.freeze({ ...this.protectedScope(record, current), intent });
      const recovered = await provider.recover(scope);
      // an absent rac holder or a reused intent never authorizes native allocation
      if (!current() || recovered.state !== 'no-effect' || recovered.attemptId !== intent.attemptId) return false;
      // resume references only this provider's exact independently located private history
      if (selection.kind === 'resume' && (await provider.locateConversation(scope, selection.threadId) !== true || !current())) return false;
      process = await provider.start({ place, model, nonce, scope, signal, ...this.toolsFor(record),
        // serialize durable binding so a concurrent stage cannot race a not-yet-synced receipt
        bindIntent: async value => {
          const next = codexConductorStartupIntent({ ...intent, binding: value });
          // never substitute another generation for a binding that may already be durable
          if (next?.binding === undefined || publishing || !current() || record.lifecycle !== 'starting' || record.holder !== undefined) return false;
          if (bound !== undefined) return isDeepStrictEqual(bound, next);
          if (record.codexConductorIntent !== intent) return false;
          publishing = true;
          record.codexConductorIntent = next;
          try {
            // failed writes keep their last attempted evidence and never authorize the provider
            if (!await this.save() || !current() || record.codexConductorIntent !== next) return false;
            bound = next;
            return true;
          } finally { publishing = false; }
        },
        // require the exact bound selector and durable holder receipt before native initialization
        stageHolder: async (supplied, qualifiedModel = model) => {
          const next = codexConductorHolderRef(supplied);
          // native defaults must be resolved by the provider before custody is durable
          if (!storableModel(qualifiedModel) || qualifiedModel.model !== model.model || qualifiedModel.effort === undefined
              || model.effort !== undefined && qualifiedModel.effort !== model.effort) return false;
          // reject a crossed place, tenant, physical generation or pre-binding stage
          if (next === undefined || bound === undefined || publishing || !current() || record.lifecycle !== 'starting'
              || next.agentId !== record.id || next.placeId !== record.placeId || !matchesCodexConductorIntent(next, bound)) return false;
          if (publication.staged !== undefined) return isDeepStrictEqual(publication.staged, next);
          if (record.holder !== undefined || record.codexConductorIntent !== bound) return false;
          publishing = true;
          record.holder = next;
          record.processGeneration = processGeneration;
          record.model = { ...qualifiedModel };
          // staging reserves the generation while the command remains an uncertain claim
          if (commandId !== undefined) record.lifecycleCommand = { commandId, expectedGeneration: processGeneration - 1, startupAttemptId: intent.attemptId };
          try {
            // verify the selected receipt remained unchanged while syncing
            if (!await this.save() || !current() || record.holder !== next) return false;
            publication.staged = next;
            return true;
          } finally { publishing = false; }
        },
      }, receive);
      const returned = codexConductorHolderRef(process?.holder);
      const staged = publication.staged;
      // a returned connection is not an independent holder proof or a replacement for staging
      if (process === undefined || returned === undefined || staged === undefined || publishing || !current() || !selectedHolder(staged)
          || !sameCodexConductorHolder(staged, returned) || returned.read < staged.read) return false;
      // inspect the native selection without changing shared history or questions
      const baseline = (): string | undefined => {
        const replay = events.inspect();
        const allowed = this.options.allowedModels?.(record.kind);
        // require permitted readback from the selected candidate
        if (replay === undefined || rejected || allowed !== undefined && !allowed.some(entry => entry.model === model.model)) return undefined;
        const thread = replay.find(event => event.type === 'conversation');
        // require a valid native thread for the requested operation
        if (thread?.type !== 'conversation' || !validCodexConductorThread(thread.id)
            || selection.kind === 'resume' && thread.id !== selection.threadId) return undefined;
        // every identity and model in the buffered baseline must agree
        if (replay.some(event => event.type === 'conversation' && event.id !== thread.id
            || event.type === 'history' && event.conversationId !== thread.id
            || event.type === 'model' && (event.current.model !== model.model
              || model.effort !== undefined && event.current.effort !== model.effort))) return undefined;
        return replay.some(event => event.type === 'model')
          && (selection.kind === 'new' || replay.some(event => event.type === 'history' && event.conversationId === thread.id)) ? thread.id : undefined;
      };
      await live.modelGuard;
      // the role provider gives no mcp token and must independently prove role-console access
      if (!current() || baseline() === undefined || await process.connection.consoleAccess?.() !== true || !current()) return false;
      const connection = process.connection;
      const cursor = process.cursor;
      const committed = await this.writeRecords(async records => {
        const conversationId = baseline();
        // keep final publication bound to the selected startup
        if (!current() || conversationId === undefined || record.lifecycle !== 'starting') return false;
        // a cancelled write retains the exact successor and pending mode handoff on disk
        const nativeModel = events.inspect()?.filter(event => event.type === 'model').at(-1)?.current;
        // retain the independently validated model even if every later checkpoint fails
        if (!storableModel(nativeModel)) return false;
        const next = { ...record, conversationId, model: nativeModel };
        await writePrivate(this.file, JSON.stringify([...records.map(entry => entry === record ? next : entry), ...this.quarantinedRows]));
        // withdrawal leaves only recoverable custody on disk
        if (!current() || baseline() !== conversationId) return false;
        record.conversationId = conversationId;
        record.model = { ...nativeModel };
        record.turnState = 'idle';
        record.turnUncertain = false;
        delete record.turnNativeId;
        delete record.turnNativeRevision;
        delete record.turnConversationId;
        record.lifecycle = 'live';
        delete record.conductorSandboxTransition;
        live.connection = connection;
        live.cursor = cursor;
        live.guarded = true;
        delete live.raw;
        live.resyncing = false;
        succeeded = true;
        events.release();
        return true;
      });
      // only the committed startup can advance its cursor
      if (!committed || !current()) return false;
      this.idlePoint(record, live);
      await this.saved();
      // adoption without a synced command receipt remains eligible for exact recovery
      if (!await this.completeConductorCommand(record, current)) {
        if (current()) await this.holdCodexConductor(record, live, 'Its restart completion could not be saved. The exact holder is retained for recovery.');
        return false;
      }
      return current();
    } catch { return false; }
    finally {
      // detach only the exact provisional client, never a generic holder or a surviving native process
      if (!succeeded) {
        process?.connection.close();
        if (selected()) await this.holdCodexConductor(record, live, 'Its Codex Conductor startup could not be verified. The retained attempt was not replayed.');
      }
      process?.releaseAdmission?.();
      // retain an active model guard and never release a replacement's busy fence
      if (this.live.get(record.id) === live && record.codexConductorIntent?.attemptId === intent.attemptId) {
        delete live.nonce;
        if (live.modelGuard === undefined) live.busy = oldBusy;
        this.changed(live);
      }
    }
  }

  // one explicit reconnect owns attachment and any positively verified same-thread replacement
  private async reconnectCodexConductor(record: StructuredRecord, live: Live): Promise<boolean> {
    const conversation = record.conversationId;
    const original = codexConductorHolderRef(record.holder);
    const provider = this.processes.codexConductor;
    const model = record.model;
    live.busy = true;
    this.changed(live);
    try {
      const outcome = await this.recoverCodexConductor(record, live, true);
      // a surviving connection always wins over creating another native writer
      if (outcome === 'live') return true;
      // a verified holder awaiting durable completion must never take the replacement fallback
      if (outcome === 'checkpoint-pending') return false;
      // never reinterpret missing history or changed ownership as a fresh conversation
      if (provider === undefined || original === undefined || !validCodexConductorThread(conversation)
          || this.live.get(record.id) !== live || record.conversationId !== conversation
          || live.connection !== undefined || live.working || live.questions.length > 0 || live.compacting) return false;
      // uncertainty alone cannot authorize a stop; the provider must prove exact safe restart custody
      if (outcome !== 'retired') {
        const source = record.holder;
        const intent = record.codexConductorIntent;
        const current = (): boolean => this.live.get(record.id) === live && live.busy && record.holder === source
          && record.codexConductorIntent === intent && record.conversationId === conversation
          && live.connection === undefined && !live.working && live.questions.length === 0 && !live.compacting;
        const selected = codexConductorHolderRef(source);
        // restart qualification is separate from ordinary explicit close authority
        const prepared = selected !== undefined && sameCodexConductorHolder(original, selected)
          ? await provider.prepareReconnectRestart?.(selected, this.protectedScope(record, current)) : undefined;
        if (!prepared || !current() || !await this.retireCodexConductor(record, live, { sourceStillIdle: current, prepared })) {
          // a changed selection cannot be held by this obsolete recovery request
          if (current()) await this.holdCodexConductor(record, live, 'Reconnect could not safely restart this holder. Its exact retirement or unresolved effects need reconciliation.');
          return false;
        }
      }
      // cold startup independently verifies terminal custody and resumes only the retained thread
      return await this.relaunchCodexConductor(record, live, conversation, { model, requireConversation: true });
    } catch { return false; }
    finally {
      // keep a successor model guard reserved until its own completion
      if (this.live.get(record.id) === live && live.modelGuard === undefined) { live.busy = false; this.changed(live); }
    }
  }

  // recover one exact protected owner without invoking generic history, native admission or process stop
  private async recoverCodexConductor(record: StructuredRecord, live: Live, attach: boolean, signal?: AbortSignal): Promise<'live' | 'retired' | 'unknown' | 'checkpoint-pending'> {
    const provider = this.processes.codexConductor;
    const records = await this.load();
    const holder = codexConductorHolderRef(record.holder);
    const intent = record.codexConductorIntent;
    const marker = record.conductorRetirement;
    const retirement = holder === undefined ? undefined : codexConductorRetirement(marker, holder);
    const retainedThread = record.conversationId;
    // only a valid cold restart marker may ask the provider for exact terminal custody
    if (provider === undefined || this.protectedStoreUncertain || marker !== undefined && retirement?.idle === undefined && retirement?.heldRevision === undefined
        || record.holder !== undefined && holder === undefined || intent === undefined) return 'unknown';
    const oldBusy = live.busy;
    const generation = live.generation += 1;
    live.busy = true;
    live.resyncing = true;
    // retain the outage until the exact controller is durably adopted
    if (holder !== undefined) live.nativeHolderReconnect = true;
    const initialHolder = record.holder;
    const expectedModel = record.model ?? this.conductor?.model;
    const controller = new AbortController();
    // forward shutdown only to this provisional controller
    const cancel = (): void => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    // cancellation may have preceded listener registration
    if (signal?.aborted) controller.abort();
    let attached: StructuredProcess<CodexConductorHolderRef> | undefined;
    let succeeded = false;
    let recoveredCommand = false;
    // verify the record still selects exactly this recovery attempt and retained marker
    const current = (): boolean => !controller.signal.aborted && records.includes(record) && this.live.get(record.id) === live && generation === live.generation
      && record.codexConductorIntent === intent && record.conductorRetirement === marker
      && (retirement === undefined || record.conversationId === retainedThread)
      && (record.holder === initialHolder || holder !== undefined && record.holder !== undefined && legacyHolder(record.holder) === undefined
        && sameCodexConductorHolder(holder, record.holder as CodexConductorHolderRef));
    try {
      const scope = this.protectedScope(record, current);
      const recovered = await (retirement === undefined ? provider.recover(scope) : provider.recover(scope, retirement));
      // an old recovery decision cannot act for a selected successor
      if (!current()) return 'unknown';
      const observed = recovered.state === 'same-live' || recovered.state === 'retired' ? codexConductorHolderRef(recovered.holder) : undefined;
      const exact = observed !== undefined && observed.agentId === record.id && observed.placeId === record.placeId
        && matchesCodexConductorIntent(observed, intent) && (holder === undefined || sameCodexConductorHolder(holder, observed));
      // only explicit no-effect for an ownerless intent or verified exact retirement can release ownership
      if (recovered.state === 'no-effect' && holder === undefined && recovered.attemptId === intent.attemptId
          || recovered.state === 'retired' && exact && (recovered.conversation === undefined && retirement === undefined || validCodexConductorThread(recovered.conversation)
            && (record.conversationId === undefined || record.conversationId === recovered.conversation)
            && (intent.selection.kind === 'new' || intent.selection.threadId === recovered.conversation))) {
        return await this.settleConductorRetirement(record, live, recovered.state === 'retired' ? recovered.conversation : undefined) ? 'retired' : 'unknown';
      }
      // exact live recovery never spins up a fresh generation or advances past unread frames
      if (!attach || marker !== undefined || recovered.state !== 'same-live' || holder === undefined || !exact || !validCodexConductorThread(recovered.conversation)
          || record.conversationId !== undefined && record.conversationId !== recovered.conversation
          || intent.selection.kind === 'resume' && intent.selection.threadId !== recovered.conversation) return 'unknown';
      const conversation = recovered.conversation;
      let mismatched = false;
      const events = this.protectedEvents(current, event => {
        // reattach cannot change the thread or adopt a fresh report
        if (event.type === 'report') return;
        if (event.type === 'conversation' && event.id !== conversation) {
          mismatched = true;
          // a live controller cannot continue across an unselected native thread change
          if (succeeded) void this.holdCodexConductor(record, live, 'Its Codex Conductor thread no longer matches the recovered owner.');
          return;
        }
        // restore activity before history reconciles the retained turn without creating a new turn event
        if (event.type === 'history' && event.conversationId === conversation && typeof event.activePrompt === 'boolean') {
          live.working = event.activePrompt;
        }
        this.observe(record, live, generation, event);
      });
      // reject invalid replay before any shared observation can run
      const receive = (event: StructuredEvent): void => {
        // reports cannot grant fresh startup authority during attachment
        if (event.type === 'report') return;
        // loss or a foreign identity invalidates the entire provisional baseline
        if (!succeeded && (event.type === 'exited' || event.type === 'conversation' && event.id !== conversation
            || event.type === 'history' && event.conversationId !== conversation)) mismatched = true;
        events.receive(event);
      };
      attached = await provider.attach({ scope: Object.freeze({ ...scope, holder, conversation }), signal: controller.signal,
        ...(record.version === undefined ? {} : { version: record.version }), ...(record.model === undefined ? {} : { model: record.model }),
        ...this.toolsFor(record) }, receive);
      const returned = codexConductorHolderRef(attached?.holder);
      // only the exact recovered native birth may become the selected controller
      if (returned === undefined || !sameCodexConductorHolder(holder, returned) || returned.read < holder.read || attached === undefined || !current()) return 'unknown';
      // validate the complete replay without changing questions or durable turn state
      const baseline = (): boolean => {
        const replay = events.inspect();
        const allowed = this.options.allowedModels?.(record.kind);
        // require both the exact thread baseline and the configured permitted model
        if (replay === undefined || mismatched || expectedModel === undefined
            || !replay.some(event => event.type === 'conversation' && event.id === conversation)
            || !replay.some(event => event.type === 'history' && event.conversationId === conversation)
            || allowed !== undefined && !allowed.some(entry => entry.model === expectedModel.model)) return false;
        const models = replay.filter(event => event.type === 'model');
        return models.length > 0 && models.every(event => event.current.model === expectedModel.model
          && (expectedModel.effort === undefined || event.current.effort === expectedModel.effort));
      };
      // an existing policy guard must settle before adoption can be committed
      await live.modelGuard;
      if (!current() || !baseline() || await attached.connection.consoleAccess?.() !== true || !current() || !baseline()) return 'unknown';
      const connection = attached.connection;
      const cursor = attached.cursor;
      const adopted = await this.writeRecords(async records => {
        // the exact candidate must still own the queued write
        if (!current() || !baseline()) return false;
        // persist custody while retaining the hold and handoff until actual adoption
        const next = { ...record, conversationId: conversation, processGeneration: record.processGeneration || 1 };
        await writePrivate(this.file, JSON.stringify([...records.map(entry => entry === record ? next : entry), ...this.quarantinedRows]));
        // a failed sync or withdrawal needs no rollback because custody stayed recoverable
        if (!current() || !baseline()) return false;
        record.conversationId = next.conversationId;
        record.processGeneration = next.processGeneration;
        record.lifecycle = 'live';
        recoveredCommand = record.lifecycleCommand?.startupAttemptId === intent.attemptId;
        delete record.reason;
        delete record.conductorSandboxTransition;
        live.connection = connection;
        live.cursor = cursor;
        live.guarded = true;
        delete live.raw;
        succeeded = true;
        // shared observers see replay only after exact durable connection adoption
        events.release();
        // a replay callback can immediately report a genuine new connection loss
        if (current()) {
          delete live.nativeHolderReconnect;
          live.resyncing = false;
        }
        return true;
      });
      // storage failure after verified attachment cannot authorize a replacement writer
      if (!adopted) return current() ? 'checkpoint-pending' : 'unknown';
      if (!current()) return 'unknown';
      this.idlePoint(record, live);
      await this.saved();
      // only confirmed completion may settle the policy claim after a recovered adoption
      if (!await this.completeConductorCommand(record, current)) {
        if (current()) {
          await this.holdCodexConductor(record, live, 'Its recovered restart completion could not be saved. The exact holder is retained for recovery.');
          // this hold fenced our controller but still owns its admission reservation
          if (this.live.get(record.id) === live && live.generation === generation + 1 && record.codexConductorIntent === intent) live.busy = oldBusy;
        }
        return 'checkpoint-pending';
      }
      // boot reconciliation may have retained this exact command as uncertain
      if (current() && recoveredCommand) await this.lifecycleCommandRecovery?.().catch(() => undefined);
      return current() ? 'live' : 'unknown';
    } catch { return 'unknown'; }
    finally {
      signal?.removeEventListener('abort', cancel);
      // detach only this candidate; retaining ownership forbids fallback creation
      if (!succeeded) {
        const selected = current();
        controller.abort();
        attached?.connection.close();
        // failed provisional replay cannot expose actionable activity or questions
        if (selected) {
          live.working = false;
          live.questions = [];
          live.turn = undefined;
          live.resyncing = true;
        }
      }
      attached?.releaseAdmission?.();
      if (this.live.get(record.id) === live && live.generation === generation && live.modelGuard === undefined) live.busy = oldBusy;
    }
  }

  // persist exact terminal settlement without deleting private history or unresolved receipts
  private async settleConductorRetirement(record: StructuredRecord, live: Live, conversation?: string,
    sandboxTransition?: ConductorSandboxTransition): Promise<boolean> {
    // direct and recovered retirement both invalidate usage before durable settlement
    live.usage = undefined;
    const prior = { holder: record.holder, intent: record.codexConductorIntent, marker: record.conductorRetirement,
      thread: record.conversationId, sandboxed: record.sandboxed, transition: record.conductorSandboxTransition, ownership: record.legacyConductorOwnership };
    delete record.holder;
    delete record.codexConductorIntent;
    delete record.conductorRetirement;
    delete record.legacyConductorOwnership;
    if (conversation !== undefined) record.conversationId = conversation;
    record.lifecycle = 'exited';
    record.reason = 'Its exact Conductor holder is retired.';
    // the selected mode and terminal handoff become durable in the same write
    if (sandboxTransition !== undefined) {
      record.sandboxed = sandboxTransition.to;
      record.conductorSandboxTransition = sandboxTransition;
    }
    // maintain the retirement fence if publication of settlement was uncertain
    if (!await this.save()) {
      record.holder = prior.holder;
      record.codexConductorIntent = prior.intent;
      record.conductorRetirement = prior.marker;
      record.legacyConductorOwnership = prior.ownership;
      record.conversationId = prior.thread;
      record.sandboxed = prior.sandboxed;
      record.conductorSandboxTransition = prior.transition;
      record.lifecycle = 'failed';
      record.reason = 'Its Conductor retirement could not be recorded.';
      // publish cleared usage even when recovery selectors must remain
      this.changed(live);
      return false;
    }
    delete live.nativeHolderReconnect;
    live.resyncing = false;
    this.changed(live);
    return true;
  }

  // retire the handoff marker only after the selected successor has proved readiness
  private async finishConductorStartup(record: StructuredRecord, exactSelection?: () => boolean): Promise<boolean> {
    const transition = record.conductorSandboxTransition;
    delete record.conductorSandboxTransition;
    // unknown persistence must retain the exact resume constraint in memory
    if (await this.save() && exactSelection?.() !== false) return true;
    if (transition !== undefined) record.conductorSandboxTransition = transition;
    return false;
  }

  // revoke only this role's exact physical owner and prove terminal before any replacement allocation
  private async retireCodexConductor(record: StructuredRecord, live: Live, { sandboxTransition, sourceStillIdle, signal, prepared, closing, heldRetirementCurrent }: {
    sandboxTransition?: ConductorSandboxTransition; sourceStillIdle?: () => boolean; signal?: AbortSignal;
    prepared?: CodexConductorRetirement; closing?: true; heldRetirementCurrent?: () => boolean
  } = {}): Promise<boolean> {
    const provider = this.processes.codexConductor;
    const holder = codexConductorHolderRef(record.holder);
    const records = await this.load();
    // unavailable or malformed retained evidence never falls through to generic stop
    if (provider === undefined || this.protectedStoreUncertain || record.holder !== undefined && holder === undefined) return false;
    // an ownerless intent can only settle positively without allocating or attaching
    if (holder === undefined) return record.codexConductorIntent === undefined ? record.lifecycle === 'exited'
      : await this.recoverCodexConductor(record, live, false, signal) === 'retired';
    const source = record.holder;
    const intent = record.codexConductorIntent;
    const conversation = record.conversationId;
    const oldBusy = live.busy;
    live.busy = true;
    // retain the exact startup intent and thread across retirement waits
    const current = (): boolean => signal?.aborted !== true && records.includes(record) && this.live.get(record.id) === live && live.busy
      && record.holder === source && record.codexConductorIntent === intent && record.conversationId === conversation;
    try {
      const marker = record.conductorRetirement;
      const selected = marker ?? prepared ?? await provider.prepareRetirement(holder, this.protectedScope(record, current));
      let proof = codexConductorRetirement(selected, holder);
      // invalid retained markers stay held and are never reconstructed from a new observation
      const beforePublication = (): boolean => current() && record.conductorRetirement === marker && sourceStillIdle?.() !== false;
      if (proof === undefined || !beforePublication()) return false;
      // a saved held request confers no dispatch authority to other lifecycle operations
      if (proof.heldRevision !== undefined && !closing && (heldRetirementCurrent?.() !== true || !isDeepStrictEqual(proof, prepared))) return false;
      // replace only an unpublished idle marker whose newer cut is independently verified
      if (prepared !== undefined && !isDeepStrictEqual(proof, prepared)) {
        if (marker === undefined || proof.idle === undefined || prepared.idle === undefined
            || await provider.refreshReconnectRetirement?.(holder, proof, prepared, this.protectedScope(record, beforePublication)) !== true
            || !beforePublication()) return false;
        proof = prepared;
        record.conductorRetirement = proof;
      }
      if (marker === undefined) {
        record.conductorRetirement = proof;
        live.generation += 1;
        live.connection?.close();
        this.processExited(record, live);
        delete live.access;
        delete record.access;
        record.lifecycle = 'failed';
        record.reason = 'Its exact Codex Conductor retirement is pending.';
        record.turnState = 'unknown';
        record.turnUncertain = true;
        this.changed(live);
      }
      // preserve retry identity before attempting the one exact physical retirement
      const published = record.conductorRetirement;
      const selectedStillCurrent = (): boolean => current() && record.conductorRetirement === published && isDeepStrictEqual(published, proof);
      if (!await this.save() || !selectedStillCurrent()) return false;
      const scope = Object.freeze({ ...this.protectedScope(record, selectedStillCurrent), ...(heldRetirementCurrent === undefined ? {} : { heldRetirementCurrent }) });
      // admitted Close can settle an already terminal holder without selecting a cold successor
      let retired = closing === true && await provider.settleClosedHolder?.(holder, proof, scope) === true;
      // recheck operator authority after saving the marker and before any held dispatch
      if (!retired && selectedStillCurrent() && (proof.heldRevision === undefined || heldRetirementCurrent?.() === true)) {
        retired = await provider.retire(holder, proof, scope) === true;
        // a guarded stop can finish without proving cold custody
        if (!retired && closing && selectedStillCurrent()) {
          retired = await provider.settleClosedHolder?.(holder, proof, scope) === true;
        }
      }
      if (!retired || !selectedStillCurrent()) return false;
      return await this.settleConductorRetirement(record, live, undefined, sandboxTransition);
    } catch { return false; }
    finally {
      // release this retirement fence without touching a replacement session
      if (this.live.get(record.id) === live) live.busy = oldBusy;
    }
  }

  // cold resume or New may start only after the preceding exact writer is known terminal
  private async relaunchCodexConductor(record: StructuredRecord, live: Live, conversation: string | undefined,
    settings: { commandId?: string; model?: ModelSetting; requireConversation?: boolean; freshConversation?: boolean; heldRecovery?: RelaunchSettings['heldRecovery'] }, signal?: AbortSignal): Promise<boolean> {
    const provider = this.processes.codexConductor;
    const model = settings.model ?? this.conductor?.model ?? record.model;
    const original = record.conversationId;
    // no generic store can justify handing off an invalid role selection
    if (provider === undefined || this.protectedStoreUncertain || model === undefined || !storableModel(model)
        || live.working || live.questions.length > 0 || live.compacting
        || settings.requireConversation === true && (conversation === undefined || conversation !== original)
        || settings.freshConversation === true && (conversation !== undefined || original === undefined)
        || conversation !== undefined && !validCodexConductorThread(conversation)) return false;
    const oldBusy = live.busy;
    const source = record.holder;
    const sourceIntent = record.codexConductorIntent;
    const marker = record.conductorRetirement;
    const selectedHolder = codexConductorHolderRef(source);
    const prior = selectedHolder === undefined ? undefined : codexConductorRetirement(marker, selectedHolder);
    // ordinary restart cannot dispatch a saved explicit recovery request
    if (prior?.heldRevision !== undefined && settings.heldRecovery === undefined) return false;
    live.busy = true;
    // do not let a read-only history check select another owner while it was awaiting evidence
    const current = (): boolean => signal?.aborted !== true && this.live.get(record.id) === live && live.busy && record.holder === source && record.codexConductorIntent === sourceIntent && record.conversationId === original && !live.working && live.questions.length === 0 && !live.compacting;
    try {
      const place = await this.place(record.placeId);
      // revalidate the exact retained owner and canonical place after the asynchronous lookup
      if (place === undefined || place.home !== record.home || placeHostRoot(place) !== place.home || !current()) return false;
      const pendingMode = record.conductorSandboxTransition;
      // explicit recovery qualifies the same selected thread before requesting retirement
      if (settings.heldRecovery !== undefined) {
        const recovery = settings.heldRecovery;
        const revision = record.turnEventRevision;
        // hold the presented recovery identity across qualification awaits
        const heldCurrent = (): boolean => current() && recovery.current() && record.lifecycle === 'failed' && this.recoveryProcessKey(record, live) === recovery.key
          && record.turnEventRevision === revision && live.connection === undefined && record.conductorSandboxTransition === undefined
          && record.conductorRetirement === marker;
        // only a failed selected owner or its saved recovery may enter this path
        if (selectedHolder === undefined || sourceIntent === undefined || !validCodexConductorThread(conversation) || conversation !== original
            || marker !== undefined && prior?.heldRevision === undefined || !heldCurrent()) return false;
        const prepared = await provider.prepareHeldRestart?.(selectedHolder, this.protectedScope(record, heldCurrent), prior);
        // a generic terminal selector cannot stand in for explicit recovery custody
        if (!prepared || prepared.heldRevision === undefined || !heldCurrent()
            || !await this.retireCodexConductor(record, live, { sourceStillIdle: heldCurrent, signal, prepared, heldRetirementCurrent: recovery.current })) return false;
      } else if (record.lifecycle !== 'live' && sourceIntent !== undefined && (record.conductorRetirement === undefined || pendingMode !== undefined)) {
        // reconcile a disconnected exact owner before considering a replacement
        const outcome = record.conductorRetirement === undefined
          ? await this.recoverCodexConductor(record, live, settings.freshConversation !== true, signal) : 'unknown';
        if (outcome === 'live') return settings.freshConversation !== true && (conversation === undefined || record.conversationId === conversation);
        // storage uncertainty cannot authorize retirement of a verified adoption
        if (outcome === 'checkpoint-pending') return false;
        // only a retained mode operation may automatically retire an unadmitted successor
        if (outcome !== 'retired') {
          const candidate = codexConductorHolderRef(source);
          // only the exact retained mode operation may preflight its candidate
          if (pendingMode === undefined || settings.freshConversation === true || conversation !== pendingMode.conversation
              || record.conductorSandboxTransition !== pendingMode || candidate === undefined) return false;
          const prepared = await provider.prepareReconnectRestart?.(candidate, this.protectedScope(record, current));
          // persist the same selected retirement that qualified this mode candidate
          if (!prepared || !current() || !await this.retireCodexConductor(record, live, { sourceStillIdle: current, signal, prepared })) return false;
        }
      } else {
        const generation = live.generation;
        const revision = record.turnEventRevision;
        const lifecycle = record.lifecycle;
        // qualification may not reuse an earlier quiet cut after a completed intervening turn
        const sourceStillIdle = (): boolean => current() && live.generation === generation
          && record.turnEventRevision === revision && record.lifecycle === lifecycle;
        // verify private history on the last known generation before taking away its writer
        if (conversation !== undefined && (await provider.locateConversation(this.protectedScope(record, sourceStillIdle), conversation) !== true || !sourceStillIdle())) return false;
        // qualify a live successor before any retirement marker or physical stop is issued
        if (record.lifecycle === 'live') {
          const selected = codexConductorHolderRef(source);
          // unavailable or stale qualification preserves the original writer and question state
          if (selected === undefined || await provider.prepareLiveRestart?.(selected, this.protectedScope(record, sourceStillIdle)) !== true || !sourceStillIdle()) return false;
        }
        if ((source !== undefined || sourceIntent !== undefined) && !await this.retireCodexConductor(record, live, { sourceStillIdle, signal })) return false;
      }
      const next = settings.freshConversation === true ? undefined : conversation ?? record.conversationId;
      // missing history after selection has meaning, not permission to open an unrelated conversation
      if (settings.requireConversation && next === undefined || next !== undefined && !validCodexConductorThread(next)) return false;
      // a fresh replacement relinquishes the prior context before successor startup
      if (next === undefined) { delete record.conversationId; live.usage = undefined; }
      return await this.startCodexConductor(record, live, place, model, next === undefined ? { kind: 'new' } : { kind: 'resume', threadId: next }, settings.commandId, signal);
    } catch { return false; }
    finally {
      // operation-level busy reserves only this retained structured owner
      if (this.live.get(record.id) === live && live.modelGuard === undefined) live.busy = oldBusy;
    }
  }

  // start the Agent's process again under a new holder, on `conversationId` when its kind's store
  // still has it (a Conversation never saved starts afresh; one the caller `located` is taken as
  // found), on `model` when given; the old holder window goes first
  private async relaunch(record: StructuredRecord, live: Live, conversationId: string | undefined, settings: RelaunchSettings = {}): Promise<boolean | undefined> {
    // the replacement uses current launch configuration even if the old holder is disjoint
    const release = this.updateGate?.enter(record.kind);
    // refuse before retiring the old process, including protected agent paths
    if (this.updateGate !== undefined && release === undefined) return false;
    try { return await this.relaunchAdmitted(record, live, conversationId, settings); }
    finally { release?.(); }
  }

  // replace only under the selected launch scope
  private async relaunchAdmitted(record: StructuredRecord, live: Live, conversationId: string | undefined, { managedOmx, commandId, model: kept, located = false, requireConversation = false, freshConversation = false, retainLaunchRefusal = false, guardedColdResume, heldRecovery, signal }: RelaunchSettings): Promise<boolean | undefined> {
    // an unresolved retained send still owns its original holder
    const coldSource = (): boolean => guardedColdResume !== undefined && guardedColdResumeLink(record) === guardedColdResume
      && guardedColdResume.successorProof === undefined && guardedColdResume.conversationId === conversationId
      && record.lifecycle === 'exited' && record.holder === undefined && live.connection === undefined && !freshConversation;
    if (guardedColdResume === undefined ? guardedRetainedOwner(record, live) : !coldSource()) return false;
    const sandboxTransition = record.conductorSandboxTransition;
    // retries retain the handoff's thread and can never manufacture a fresh conversation
    if (sandboxTransition !== undefined) {
      if (freshConversation || conversationId !== sandboxTransition.conversation) return false;
      requireConversation = true;
    }
    // use the protected provider before any ordinary history lookup, native admission or stop
    if (codexConductorRole(record.kind, record.role)) return await this.relaunchCodexConductor(record, live, conversationId,
      { commandId, model: kept, requireConversation, freshConversation, heldRecovery }, signal);
    // a possibly surviving disconnected holder must not be stopped by resume or prompt delivery
    if (live.nativeHolderReconnect === true) return false;
    // only retirement can advance a fenced predecessor
    if (record.conductorRetirement !== undefined && sandboxTransition === undefined) return false;
    // only explicit interrupted-clear recovery can resolve its retained source holder
    if (record.stockOmxClear !== undefined) return false;
    // a deliberate reset cannot also select or require an existing conversation
    if (freshConversation && (conversationId !== undefined || requireConversation)) return false;
    const sourceRevision = freshConversation ? this.nativeRevision(record, live) : undefined;
    const sourceHolder = legacyHolder(record.holder);
    const sourceGeneration = live.generation;
    const sourceProcessGeneration = record.processGeneration;
    const sourceTurnRevision = record.turnEventRevision;
    const sourceLifecycle = record.lifecycle;
    const sourceConnection = live.connection;
    const sourceConversation = record.conversationId;
    live.busy = true;
    let nativeAdmission: NativeQuestionProcessCompatibility | undefined;
    try {
      const place = await this.place(record.placeId);
      if (place === undefined) return false;
      const history = structuredAdapterFor(record.kind)?.conversations;
      const selectedConversation = conversationId ?? (!freshConversation && record.kind === 'omx' && this.processes.stockOmxStartup === true
        && record.stockOmxIntent?.operation === 'resume' ? record.stockOmxIntent.conversation : undefined);
      // an exact restart requires a valid history identity before looking for it
      if (requireConversation && (selectedConversation === undefined || history?.validId(selectedConversation) !== true)) return false;
      const resume = selectedConversation === undefined || !located && await history?.locate(selectedConversation, record.home, this.conversationEnvironment(record.kind)) === undefined ? undefined : selectedConversation;
      // exact restarts must not turn missing history into a fresh session or end newer work
      if (requireConversation && (resume === undefined || record.conversationId !== resume || live.working || live.questions.length > 0 || live.compacting || live.resyncing)) return false;
      // only an explicit new-conversation request may retire a selected stock thread
      if (!freshConversation && record.kind === 'omx' && this.processes.stockOmxStartup === true
          && (record.stockOmxIntent?.operation === 'resume' && resume !== record.stockOmxIntent.conversation
            || record.stockOmxIntent?.operation === 'new' && conversationId !== undefined
            || record.stockOmxIntent?.operation === 'pending-latest' && conversationId !== undefined
            || record.conversationId !== undefined && resume === undefined)) return false;
      const stockResume = record.kind === 'omx' && this.processes.stockOmxStartup === true ? resume : undefined;
      // readable history is not permission to retire a writer for an unowned stock target
      if (stockResume !== undefined) {
        // a configured stock runtime cannot skip its ownership boundary
        if (this.processes.preflightStockOmxResume === undefined) throw new NativeStructuredLaunchError('omx_workflow_launch_unproved');
        await this.processes.preflightStockOmxResume(stockResume, sourceHolder);
      }
      // a replacement needs current installed proof before it can touch the existing holder
      const model = kept ?? (resume === undefined && record.role === 'conductor' ? this.conductor?.model : undefined) ?? (structuredAdapterFor(record.kind)?.launchSetsModel === true ? record.model : undefined);
      const nativeKind = record.kind === 'codex' || record.kind === 'omx';
      const admission = !nativeKind ? undefined : managedOmx === undefined
        ? this.processes.admitNative?.(record.kind as 'codex' | 'omx', place, model, record.security)
        : record.kind === 'omx' ? this.processes.admitManagedOmx?.(place, model, record.security, managedOmx.target) : undefined;
      nativeAdmission = nativeKind ? await admission?.catch(error => {
        // refuse before closing the source and retain the reviewed trust action
        if (record.kind === 'omx' && error instanceof NativeQuestionAdmissionError && error.reason === 'omx_hook_trust_required') throw error;
        // queued resets retain diagnostics without changing ordinary reset refusal contracts
        if (error instanceof NativeStructuredLaunchError && (retainLaunchRefusal || record.kind === 'omx' && error.reason === 'omx_workflow_launch_unproved')) throw error;
        return undefined;
      }) : undefined;
      if (nativeKind && nativeAdmission === undefined) return false;
      // changing installed metadata or a completed intervening turn revokes managed retirement
      if (managedOmx !== undefined && (!managedOmx.authorize() || nativeAdmission?.processLaunchGeneration !== managedOmx.target.generation
          || nativeAdmission.contextClass !== managedOmx.target.contextClass || record.turnEventRevision !== sourceTurnRevision
          || record.conversationId !== managedOmx.conversation)) return false;
      // an ownership check must not allow retirement of a changed source
      if (stockResume !== undefined && (this.live.get(record.id) !== live || record.holder !== sourceHolder
          || live.generation !== sourceGeneration || live.connection !== sourceConnection || live.working
          || record.processGeneration !== sourceProcessGeneration || record.lifecycle !== sourceLifecycle
          || record.conversationId !== sourceConversation)) return false;
      // native callbacks may change an exact restart while metadata admission is awaiting io
      if (requireConversation && (this.live.get(record.id) !== live || record.holder !== sourceHolder
          || live.generation !== sourceGeneration || live.connection !== sourceConnection
          || record.processGeneration !== sourceProcessGeneration || record.lifecycle !== sourceLifecycle
          || record.conversationId !== resume || live.working || live.questions.length > 0
          || live.compacting || live.resyncing || live.draft !== undefined || live.steers.length > 0
          || live.pendingModel !== undefined || live.pendingServiceTier !== undefined
          || live.pendingCollaborationMode !== undefined || live.pendingReasoningSummary !== undefined
          || (live.background?.length ?? 0) > 0)) return false;
      // native events during admission may invalidate the idle owner selected for clear
      if (freshConversation && (sourceRevision === undefined || this.live.get(record.id) !== live
          || record.holder !== sourceHolder || this.nativeRevision(record, live) !== sourceRevision
          || live.working || live.questions.length > 0 || live.compacting || live.resyncing)) return false;
      // recheck the durable send guard immediately before any retirement path
      if (guardedColdResume === undefined ? guardedRetainedOwner(record, live) : !coldSource()) return false;
      // clear intent must survive a controller crash before the owner can be touched
      if (freshConversation) {
        // this transition cannot name an uncommitted or unselected native owner
        if (sourceHolder?.stockOmx?.owner === undefined || record.conversationId === undefined) return false;
        const marker = { conversationId: record.conversationId, processGeneration: record.processGeneration ?? 0 };
        record.stockOmxClear = marker;
        // a refused first phase leaves the original process and connection usable
        if (!await this.save()) { await this.refuseStockOmxClear(record, live, marker); return false; }
        // persistence yields too, so recheck the selected idle owner before retirement
        if (guardedRetainedOwner(record, live) || this.live.get(record.id) !== live || record.holder !== sourceHolder || record.stockOmxClear !== marker
            || this.nativeRevision(record, live) !== sourceRevision || live.working || live.questions.length > 0 || live.compacting || live.resyncing) {
          delete record.stockOmxClear;
          // failed rollback may still leave the retirement marker published
          if (!await this.save()) await this.refuseStockOmxClear(record, live, marker);
          return false;
        }
        // retirement and the fresh ownerless state must both be durable before startup
        if (!await this.finishStockOmxClear(record, live)) return false;
      } else if (sandboxTransition !== undefined && sourceHolder !== undefined) {
        // a failed successor can only be retried after its own exact retirement settles
        if (!await this.retireLegacyConductor(record, await this.load(), live,
          async () => await this.settleConductorRetirement(record, live))) return false;
      } else {
        // the old process's last events are not this agent's after an ordinary relaunch
        live.generation += 1;
        live.reported?.(false);
        live.connection?.close();
        this.endScripts(live);
        // ordinary restart retains its existing retirement error contract
        const legacy = legacyHolder(record.holder);
    // legacy stop cannot reach a protected physical holder
    if (legacy !== undefined) await this.processes.stop(legacy, record);
      }
      this.discardAcknowledgedOutcome(record, live);
      record.holder = undefined;
      record.lifecycle = 'starting';
      delete record.reason;
      // a failed fresh startup must not retry the retired conversation or display its notices
      if (freshConversation) {
        delete record.conversationId;
        live.notices = [];
        live.transcript = [];
        live.observedAt.clear();
        resetPreview(live);
        live.conversationName = undefined;
        live.historyConversationId = undefined;
        live.historyGeneration = undefined;
        delete live.nativeDisplayOnly;
        delete live.activeNativeTurnId;
        delete live.retainedNativePrompt;
        live.nativeItemTurns?.clear();
        live.previewAnswer = undefined;
        live.replySourceGeneration += 1;
      }
      const retryLatestStock = !freshConversation && record.kind === 'omx' && this.processes.stockOmxStartup === true
        && record.stockOmxIntent?.operation === 'pending-latest' && resume === undefined;
      Object.assign(live, { working: false, questions: [], steers: [], guarded: false, connection: undefined, stderr: undefined, background: undefined });
      live.status.clear();
      // retain the exact retry identity before another provider preparation can begin
      if (!freshConversation && record.kind === 'omx' && this.processes.stockOmxStartup === true) {
        record.stockOmxIntent = retryLatestStock
          ? record.stockOmxIntent
          : resume === undefined
            ? { schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' }
            : { schema: 'rac-stock-omx-startup-intent/v1', operation: 'resume', conversation: resume };
        // failed intent persistence cannot authorize a replacement or strand a starting agent
        if (!await this.save()) {
          record.lifecycle = 'exited';
          record.reason = 'Its stock OMX startup intent could not be persisted.';
          this.changed(live);
          return false;
        }
      }
      // a Conductor's fresh Conversation starts on its configured model, and a kind whose resume
      // does not restore its model goes on with the Agent's
      const started = await this.start(record, live, { id: record.id, kind: record.kind, place,
        ...(retryLatestStock ? { continue: true as const } : resume === undefined ? {} : { resume }),
        ...(model === undefined ? {} : { model }), ...(nativeAdmission === undefined ? {} : { nativeAdmission }),
        ...(guardedColdResume === undefined ? {} : { guardedColdResume: true as const }) }, commandId, guardedColdResume);
      // one that did not start, or did not report in, stays Exited, so it can be resumed again
      if (started === undefined || (record.lifecycle as AgentLifecycle) === 'failed') {
        const refusal = live.refusal === 'omx_hook_trust_required' ? 'native_admission_changed' : live.refusal;
        record.lifecycle = 'exited';
        record.reason ??= isNativeLaunchRefusal(refusal) ? refusal : 'It could not be started again.';
        const marker = record.lifecycleCommand;
        // clear a known no-effect marker for a later command
        if (marker !== undefined && marker.commandId === commandId && marker.effectGeneration === undefined) delete record.lifecycleCommand;
        await this.save();
        this.changed(live);
        // the original holder may already be retired so do not offer transparent replay
        if (live.refusal === 'omx_hook_trust_required') throw new NativeStructuredLaunchError('native_admission_changed');
        return false;
      }
      return started;
    } finally {
      // the replacement preflight cannot be reused after this operation
      if (nativeAdmission !== undefined) this.processes.releaseNative?.(nativeAdmission);
      live.busy = false;
    }
  }

  // Start a process for the record and wait for its launch report: true once started (it may
  // then have failed to report in), false when it was closed meanwhile, undefined when no process
  // started. Events from an earlier process of the same Agent are ignored.
  private async start(record: StructuredRecord, live: Live, launch: Omit<StructuredLaunch, 'sandboxed' | 'nonce'>, commandId?: string, guardedColdResume?: GuardedColdResume): Promise<boolean | undefined> {
    const generation = live.generation += 1;
    // a successor cannot inherit an earlier startup waiter
    live.reported?.(false);
    // a replacement must report its own tooling version rather than inherit the retired process
    delete record.toolingVersion;
    delete live.toolingVersion;
    const records = await this.load();
    // never carry optional catalog or selection evidence to a different native child
    if (codexFamily(record.kind)) Object.assign(live, { nativeCapabilities: undefined, models: undefined, model: undefined, nativeModel: undefined, pendingModel: undefined, serviceTier: undefined, pendingServiceTier: undefined, collaborationMode: undefined, pendingCollaborationMode: undefined, nativeTerminalPreview: undefined, goal: undefined });
    // each process reports in under its own nonce, Sandboxed as the Agent was launched; a
    // Conductor's, and an Agent's whose kind takes the console's tools by token, gets its own
    // console token, and the one before it no longer works
    live.nonce = randomBytes(16).toString('base64url');
    delete live.refusal;
    const tools = this.toolsFor(record);
    if (this.byToken(record) && (record.role === 'conductor' || tools.tools !== undefined)) {
      live.access = `${consoleTokenPrefix}${randomBytes(32).toString('base64url')}`;
      record.access = tokenHash(live.access);
    } else delete record.access;
    // a stopped or displaced startup cannot publish new process evidence
    const current = (): boolean => this.live.get(record.id) === live && live.generation === generation;
    // only a still-starting generation owns the stock intent writes
    const selectedStockStartup = (): boolean => records.includes(record) && current() && record.lifecycle === 'starting';
    // bind Continue's read-only lookup result before the provider can mutate durable state
    const bindStockOmxIntent = async (intent: StockOmxStartupIntent): Promise<boolean> => {
      const previous = record.stockOmxIntent;
      const transition = previous?.operation === 'pending-latest'
        || previous?.operation === intent.operation && previous.conversation === intent.conversation;
      const candidate = { ...record, stockOmxIntent: intent };
      if (!selectedStockStartup() || previous === undefined || !transition || !isStoredRecord(candidate)) return false;
      if (isDeepStrictEqual(previous, intent)) return true;
      record.stockOmxIntent = intent;
      const persisted = await this.save();
      // a failed or displaced write restores the in-memory intent and never authorizes effects
      if (!persisted || !selectedStockStartup() || record.stockOmxIntent !== intent) {
        if (record.stockOmxIntent === intent) record.stockOmxIntent = previous;
        if (persisted) await this.save();
        return false;
      }
      return true;
    };
    // retain the exact contained holder before its native initialization can create a thread
    const stageStockOmxHolder = async (holder: HolderRef): Promise<boolean> => {
      if (record.kind !== 'omx' || !selectedStockStartup() || record.stockOmxIntent?.operation === 'pending-latest' || holder.agentId !== record.id
          || holder.stockOmx === undefined || holder.stockOmx.owner !== undefined || holder.stockOmxAttempt === undefined
          || holder.nativeProof?.kind !== 'omx' || this.live.get(record.id) !== live || live.generation !== generation) return false;
      const previous = legacyHolder(record.holder);
      // a repeated staging call must be byte-equivalent to the already durable selection
      if (previous !== undefined) return this.sameNativeHolder(previous, holder);
      const candidate = { ...record, holder };
      if (!isStoredRecord(candidate)) return false;
      record.holder = holder;
      const persisted = await this.save();
      if (!persisted || !selectedStockStartup() || record.holder !== holder) {
        if (record.holder === holder) record.holder = previous;
        if (persisted) await this.save();
        return false;
      }
      return true;
    };
    const sandboxTransition = record.conductorSandboxTransition;
    const requiredConversation = sandboxTransition?.conversation ?? guardedColdResume?.conversationId;
    let startupPending = requiredConversation !== undefined;
    let selectedConversation = requiredConversation === undefined;
    let wrongConversation = false;
    let confirmConversation: (() => void) | undefined;
    const conversationConfirmed = requiredConversation === undefined ? undefined
      : new Promise<void>(resolve => { confirmConversation = resolve; });
    if (!current()) return false;
    let reportTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveReport!: (value: boolean) => void;
    const reported = new Promise<boolean>(resolve => { resolveReport = resolve; });
    // settle the local wait without deleting a successor's callback
    const finishReport = (value: boolean) => {
      clearTimeout(reportTimer);
      // a later startup owns any replacement callback
      if (live.reported === finishReport) delete live.reported;
      resolveReport(value);
    };
    // capture early reports but leave provider preparation outside the clock
    live.reported = finishReport;
    let stockPublicationStage: string | undefined;
    try {
    const started = await this.processes.start({ ...launch, sandboxed: record.sandboxed, ...(record.security === undefined ? {} : { security: record.security }), nonce: live.nonce, ...(record.role === undefined ? {} : { role: record.role }), ...tools,
      ...(record.kind === 'omx' ? { bindStockOmxIntent, stageStockOmxHolder } : {}) }, event => {
      // a replaced holder cannot satisfy either of this startup's observations
      if (!current()) return;
      // never adopt fresh history during a mode-only resume
      if (startupPending && requiredConversation !== undefined && (event.type === 'conversation' || event.type === 'history')) {
        const observed = event.type === 'conversation' ? event.id : event.conversationId;
        // permit ordinary conversation changes only after the transition was committed
        if (observed !== requiredConversation) {
          wrongConversation = true;
          confirmConversation?.();
          return;
        }
        // wait for the actual process to report its selected session
        if (event.type === 'conversation' && observed === requiredConversation) {
          selectedConversation = true;
          confirmConversation?.();
        }
      }
      // the quiet bootstrap may show history but cannot recover the old owner's live turn
      if (guardedColdResume !== undefined) {
        if (event.type === 'history') {
          this.observe(record, live, generation, { type: 'history', items: event.items, conversationId: event.conversationId, nativeDisplayOnly: true });
          return;
        }
        // defer all turn and question events to the verified retained connection
        if (event.type !== 'report' && event.type !== 'conversation' && event.type !== 'model' && event.type !== 'exited') return;
      }
      this.observe(record, live, generation, event);
    }).catch(error => {
      // keep only the reviewed launch refusal and hide private process errors
      if (current()) {
        // only the selected generation can report a provider refusal
        if (record.kind === 'omx' && error instanceof NativeQuestionAdmissionError && error.reason === 'omx_hook_trust_required') live.refusal = error.reason;
        else if (error instanceof NativeStructuredLaunchError) live.refusal = error.reason;
      }
      return undefined;
    });
    // closed while it started: nothing may keep running for it
    if (!current()) {
      if (started !== undefined) { started.connection.close(); await this.processes.stop(started.holder, record); started.releaseAdmission?.(); }
      return false;
    }
    if (started === undefined) return undefined;
    stockPublicationStage = 'adopt';
    // shown once the process says which Conversation it is on, which clears earlier notices
    if (started.notice !== undefined) live.launchNotice = started.notice;
    const persisted = await this.adopt(record, live, started);
    // an intervening retirement owns the holder and its publication now
    if (!current()) { started.releaseAdmission?.(); return false; }
    // a native child cannot become live without a durable holder/proof receipt
    if (started.releaseAdmission !== undefined && !persisted) {
      await this.fail(record, live, 'Its native holder proof could not be persisted.', true);
      started.releaseAdmission();
      return true;
    }
    started.releaseAdmission?.();
    // persist one durable effect generation only after a new process was adopted
    record.processGeneration = (record.processGeneration ?? 0) + 1;
    // replacement cannot complete an earlier holder’s activity
    if (guardedColdResume === undefined) {
      if (record.calendarActivity !== undefined) await this.retireCalendarActivity(record);
      record.turnState = 'idle';
      record.turnUncertain = false;
      delete record.turnNativeId;
      delete record.turnNativeRevision;
      delete record.turnConversationId;
    } else {
      // preserve the old exact frontier and receipts until read-only recovery
      record.turnUncertain = true;
      live.resyncing = true;
    }
    // bind the observed generation to the command that caused it
    if (commandId !== undefined) record.lifecycleCommand = { commandId, expectedGeneration: record.processGeneration - 1, effectGeneration: record.processGeneration };
    stockPublicationStage = 'generation_persist';
    await this.save();
    stockPublicationStage = 'report_wait';
    // only an adopted generation can start its handshake deadline
    if (!current()) return false;
    const reportTimeoutMs = this.options.reportTimeoutMs ?? 30_000;
    // a synchronous or already-observed report needs no timer
    if (live.reported === finishReport) reportTimer = setTimeout(() => finishReport(false), reportTimeoutMs).unref();
    const reportSucceeded = await reported;
    // cancellation or replacement must not be diagnosed as a report failure
    if (!current()) return false;
    if (reportSucceeded) {
      // early reports must read tooling only from the adopted successor
      if (started.toolingVersion !== undefined) record.toolingVersion = started.toolingVersion();
      // Pi can report sandbox readiness before its protocol reports the restored session
      if (conversationConfirmed !== undefined && !selectedConversation && !wrongConversation) {
        const timer = setTimeout(() => confirmConversation?.(), reportTimeoutMs).unref();
        try { await conversationConfirmed; } finally { clearTimeout(timer); }
      }
      // the confirmation cannot grant access after close or replacement
      if (!current()) return false;
      // a missing or different session cannot gain console tools during a mode-only restart
      if (!selectedConversation || wrongConversation) {
        await this.fail(record, live, 'The Conductor did not resume its selected conversation.', true);
        return true;
      }
      // genuine OMX may become live only after the independent selected-thread owner proof is durable
      const holder = legacyHolder(record.holder);
      const nativeOmx = holder?.nativeOmx;
      // a fresh genuine OMX launch must never become live through an ordinary process report
      if (record.kind === 'omx' && (holder?.host !== true || holder.stockOmx === undefined && (nativeOmx === undefined || !validNativeOmxHolderControl(nativeOmx, holder.agentId, holder.socket)))) {
        await this.fail(record, live, 'Its genuine OMX owner control was not established.', true);
        return true;
      }
      // a stock owner uses the independently qualified provider, not the patched receipt reader
      if (holder !== undefined && holder.stockOmx !== undefined) {
        const conversationId = record.conversationId;
        if (record.kind !== 'omx' || holder.nativeOmx !== undefined || conversationId === undefined || !validStockOmxHolderControl(holder.stockOmx, holder)) {
          await this.fail(record, live, 'Its stock OMX owner control was invalid.', true);
          return true;
        }
        stockPublicationStage = 'stock_ready';
        const ready = await this.processes.stockOmxReady?.(holder, conversationId, record.home).catch(() => undefined);
        // the selected holder and thread must survive asynchronous host verification unchanged
        if (record.holder !== holder || record.conversationId !== conversationId || this.live.get(record.id) !== live || live.generation !== generation || record.lifecycle !== 'starting') return false;
        if (ready === undefined || !validStockOmxHolderControl(ready, holder, conversationId) || ready.rootId !== holder.stockOmx.rootId || ready.rootPath !== holder.stockOmx.rootPath || ready.reservationId !== holder.stockOmx.reservationId || ready.generation !== holder.stockOmx.generation + 1 || ready.owner === undefined) {
          await this.fail(record, live, 'Its stock OMX native owner could not be proved.', true);
          return true;
        }
        const retained = { ...holder, stockOmx: ready };
        record.holder = retained;
        // a quiet resume links only the verified same-thread successor to the retired source
        if (guardedColdResume !== undefined) {
          const successorProof = ownedNativeHolderProof(record);
          if (successorProof === undefined || record.guardedColdResume !== guardedColdResume || conversationId !== guardedColdResume.conversationId) {
            await this.fail(record, live, 'Its resumed native owner could not be linked to the pending outcome.', true);
            return true;
          }
          record.guardedColdResume = { ...guardedColdResume, successorGeneration: record.processGeneration ?? 0, successorProof };
        }
        stockPublicationStage = 'stock_owner_persist';
        const persistedOwner = await this.save();
        if (record.holder !== retained || record.conversationId !== conversationId || this.live.get(record.id) !== live || live.generation !== generation || record.lifecycle !== 'starting') return false;
        if (!persistedOwner) {
          await this.fail(record, live, 'Its stock OMX owner proof could not be persisted.', true);
          return true;
        }
      }
      if (holder !== undefined && nativeOmx !== undefined) {
        // an OMX ownership receipt cannot authorize a different adapter kind
        if (record.kind !== 'omx') { await this.fail(record, live, 'Its native owner kind did not match.', true); return true; }
        const conversationId = record.conversationId;
        const ready = conversationId === undefined ? undefined : await readNativeOmxReady(nativeOmx, conversationId).catch(() => undefined);
        // the proof cannot be grafted onto a replacement holder or conversation
        if (record.holder !== holder || record.conversationId !== conversationId
          || this.live.get(record.id) !== live || live.generation !== generation || record.lifecycle !== 'starting') return false;
        // a readiness refusal affects only the still-selected fresh holder
        if (ready === undefined) {
          await this.fail(record, live, 'Its genuine OMX owner readiness could not be proved.', true);
          return true;
        }
        const retainedHolder = { ...holder, nativeOmx: ready.control };
        record.holder = retainedHolder;
        // ownership must survive console restart before prompt delivery becomes available
        const persistedReady = await this.save();
        // revalidate the same holder after persistence before exposing the live state
        if (record.holder !== retainedHolder || record.conversationId !== conversationId
          || this.live.get(record.id) !== live || live.generation !== generation || record.lifecycle !== 'starting') return false;
        if (!persistedReady) {
          await this.fail(record, live, 'Its genuine OMX owner proof could not be persisted.', true);
          return true;
        }
      }
      // native OMX reports are admitted only after the owning process and holder are retained
      if (record.kind === 'omx' && record.lifecycle === 'starting' && record.access === undefined && record.role !== 'conductor') {
        record.lifecycle = 'live';
        delete record.stockOmxIntent;
        this.idlePoint(record, live);
        this.changed(live);
        stockPublicationStage = 'live_persist';
        if (!await this.save()) {
          await this.fail(record, live, 'Its completed stock OMX startup could not be persisted.', true);
          return true;
        }
      }
      stockPublicationStage = 'access';
      if (await this.grantAccess(record, live, tools.tools?.instructions, sandboxTransition === undefined ? undefined
        : () => selectedConversation && !wrongConversation)) {
        startupPending = false;
        await this.noteUnreachableModels(record, live);
      }
    }
    else if (record.lifecycle === 'starting') await this.fail(record, live, live.refusal ?? 'Its process did not report in after starting.', true);
    return true;
    } catch (error) {
      // product qualification retains only the fixed post-owner publication boundary
      if (record.kind === 'omx' && stockPublicationStage !== undefined) console.warn(`[native stock OMX product] publication_${stockPublicationStage}`);
      throw error;
    } finally {
      // success, refusal and displaced launches all release this exact waiter
      finishReport(false);
    }
  }

  /**
   * Reconnect to the processes of the live Agents this console drove before it restarted (ADR
   * 0016): each holder replays the lines read since the Agent's last idle point, so a Turn in
   * flight completes. An Agent whose process is gone is Exited. One with no process (Exited,
   * failed, or launched by a console that stopped before it reported in) shows its stderr again.
   */
  async reattach(): Promise<void> {
    await this.withMaintenanceAdmission<void>(undefined, undefined, async () => {
    const records = await this.load();
    await Promise.all(records.filter(record => (record.holder !== undefined || record.stockOmxIntent !== undefined || record.codexConductorIntent !== undefined) && !this.live.has(record.id)).map(async record => {
      const live = this.idle();
      this.live.set(record.id, live);
      // protected startup/feed recovery is adjudicated before any generic holder lookup
      if (codexConductorRole(record.kind, record.role)) {
        // retain an explicit terminal retry across console restarts without attaching or starting it
        if (record.conductorRetirement !== undefined) {
          const holder = codexConductorHolderRef(record.holder);
          // malformed selectors cannot expose a process-replacing recovery action
          if (holder !== undefined && codexConductorRetirement(record.conductorRetirement, holder) !== undefined) {
            live.nativeHolderReconnect = true;
            live.resyncing = true;
            this.changed(live);
          }
          return;
        }
        const outcome = await this.recoverCodexConductor(record, live, true);
        if (outcome === 'unknown' || outcome === 'checkpoint-pending') await this.holdCodexConductor(record, live, 'Its exact Codex Conductor holder could not be reconciled.');
        return;
      }
      // keep the unresolved predecessor visible without replaying its old controller
      if (record.conductorRetirement !== undefined) return;
      // after an interrupted mode-only boot, require exact retirement before any legacy retry
      if (record.conductorSandboxTransition !== undefined) {
        record.lifecycle = 'failed';
        record.reason = 'Its Conductor mode change could not be confirmed.';
        delete record.access;
        await this.save();
        this.changed(live);
        return;
      }
      live.resyncing = record.lifecycle === 'live';
      // only a live process this console reattaches to keeps its console token, and an ordinary
      // Agent's only while Agents may use the console's tools
      if (record.role !== 'conductor' && this.agentTools === undefined) delete record.access;
      // an interrupted clear never reattaches or resumes its cleared source conversation
      if (record.stockOmxClear !== undefined) {
        await this.finishStockOmxClear(record, live);
        return;
      }
      // an exited label does not settle a staged launch whose owner was never committed
      const stagedStock = legacyHolder(record.holder)?.stockOmxAttempt !== undefined
        && (record.lifecycle === 'starting' || (record.lifecycle === 'failed' || record.lifecycle === 'exited') && legacyHolder(record.holder)?.stockOmx?.owner === undefined);
      const pendingStock = record.holder === undefined && record.stockOmxIntent !== undefined
        && (record.lifecycle === 'starting' || record.lifecycle === 'failed' || record.lifecycle === 'exited');
      // recover one crash-window effect under an exact record and lifecycle fence
      if (stagedStock || pendingStock) {
        const expectedHolder = legacyHolder(record.holder);
        const expectedIntent = record.stockOmxIntent;
        const expectedLifecycle = record.lifecycle;
        const expectedConversation = record.conversationId;
        const expectedGeneration = record.processGeneration;
        const expectedColdLink = record.guardedColdResume;
        const coldLink = storedGuardedColdResumeLink(record);
        // recover only the exact queued same-thread successor and its one launch generation
        const coldStartup = coldLink !== undefined && coldLink.successorGeneration === undefined && coldLink.successorProof === undefined
          && expectedIntent?.operation === 'resume' && expectedIntent.conversation === coldLink.conversationId
          && ((expectedGeneration ?? 0) === coldLink.retiredGeneration || expectedGeneration === coldLink.retiredGeneration + 1) ? coldLink : undefined;
        // the committed successor may have exited before its live publication
        const committedCold = guardedColdResumeLink(record);
        const coldRetirement = coldStartup ?? (committedCold?.successorProof === undefined ? undefined : committedCold);
        const recoveryGeneration = live.generation += 1;
        const recoveryFence = Symbol('stock-omx-recovery');
        live.startupFence = recoveryFence;
        live.busy = true;
        let persistedRecovery = false;
        // every awaited recovery step must still own the same exact record
        const selected = (): boolean => records.includes(record) && this.live.get(record.id) === live
          && live.generation === recoveryGeneration && live.startupFence === recoveryFence && live.busy
          && record.holder === expectedHolder && record.stockOmxIntent === expectedIntent
          && record.lifecycle === expectedLifecycle && record.conversationId === expectedConversation
          && record.processGeneration === expectedGeneration && record.guardedColdResume === expectedColdLink;
        try {
          const recovered = stagedStock
            ? await this.processes.recoverStockOmx?.(expectedHolder!, record.home).catch(() => undefined)
            : await this.processes.recoverStockOmxIntent?.(record.id, record.home, expectedIntent!).catch(() => undefined);
          if (!selected()) return;
          const previous = { holder: record.holder, intent: record.stockOmxIntent, lifecycle: record.lifecycle,
            conversation: record.conversationId, reason: record.reason, uncertainty: record.turnUncertain };
          if (stagedStock && recovered?.state === 'committed' && this.sameRecoveredStockHolder(expectedHolder!, recovered)
            && (coldStartup === undefined || recovered.conversation === coldStartup.conversationId)) {
            record.holder = recovered.holder;
            record.conversationId = recovered.conversation;
            record.lifecycle = 'live';
            delete record.stockOmxIntent;
            delete record.reason;
            // link the same owner even if startup crashed before the controller counted it
            if (coldStartup !== undefined) {
              const successorProof = ownedNativeHolderProof(record);
              if (successorProof === undefined) {
                record.lifecycle = 'failed';
                record.reason = 'Its recovered native owner could not be linked to the pending outcome.';
              } else {
                const successorGeneration = coldStartup.retiredGeneration + 1;
                record.processGeneration = successorGeneration;
                record.turnUncertain = true;
                record.guardedColdResume = { ...coldStartup, successorGeneration, successorProof };
              }
            }
          } else if (recovered?.state === 'retired-owner' && (coldRetirement === undefined || recovered.conversation === coldRetirement.conversationId)) {
            record.holder = undefined;
            record.conversationId = recovered.conversation;
            record.lifecycle = 'exited';
            delete record.stockOmxIntent;
            record.reason = 'Its committed stock OMX owner exited during startup and can be resumed.';
          } else if (committedCold?.successorProof === undefined && (recovered?.state === 'settled-preparation' || pendingStock && (recovered?.state === 'no-effect' || recovered?.state === 'retryable-preparation'))) {
            record.holder = undefined;
            record.lifecycle = 'exited';
            record.reason = recovered.state === 'no-effect'
              ? 'Its stock OMX startup had no native effect and can be retried.'
              : recovered.state === 'retryable-preparation'
                ? 'Its incomplete stock OMX startup is retained for an exact retry.'
                : 'Its incomplete stock OMX startup was safely retired and can be retried.';
          } else {
            record.lifecycle = 'failed';
            record.reason = stagedStock
              ? 'Its staged stock OMX launch could not be recovered safely.'
              : 'Its pending stock OMX launch could not be recovered safely.';
          }
          // a witnessed no-effect or retired successor leaves the original outcome retryable
          if (coldRetirement !== undefined && record.lifecycle === 'exited' && record.holder === undefined) {
            const { successorGeneration: _generation, successorProof: _proof, ...source } = coldRetirement;
            record.guardedColdResume = { ...source, retiredGeneration: record.processGeneration ?? 0 };
          }
          const appliedHolder = record.holder;
          const appliedIntent = record.stockOmxIntent;
          const appliedLifecycle = record.lifecycle;
          const appliedConversation = record.conversationId;
          const appliedReason = record.reason;
          const appliedGeneration = record.processGeneration;
          const appliedColdLink = record.guardedColdResume;
          const appliedUncertainty = record.turnUncertain;
          const persisted = await this.save();
          // persistence and ownership must both survive before recovery is exposed
          const retained = records.includes(record) && this.live.get(record.id) === live
            && live.generation === recoveryGeneration && live.startupFence === recoveryFence && live.busy
            && record.holder === appliedHolder && record.stockOmxIntent === appliedIntent
            && record.lifecycle === appliedLifecycle && record.conversationId === appliedConversation
            && record.reason === appliedReason && record.processGeneration === appliedGeneration
            && record.guardedColdResume === appliedColdLink && record.turnUncertain === appliedUncertainty;
          if (!persisted || !retained) {
            // restore only fields still owned by this exact recovery mutation
            if (record.holder === appliedHolder && record.stockOmxIntent === appliedIntent
                && record.lifecycle === appliedLifecycle && record.conversationId === appliedConversation
                && record.reason === appliedReason && record.processGeneration === appliedGeneration
                && record.guardedColdResume === appliedColdLink && record.turnUncertain === appliedUncertainty) {
              record.holder = previous.holder;
              if (previous.intent === undefined) delete record.stockOmxIntent; else record.stockOmxIntent = previous.intent;
              record.lifecycle = previous.lifecycle;
              if (previous.conversation === undefined) delete record.conversationId; else record.conversationId = previous.conversation;
              if (previous.reason === undefined) delete record.reason; else record.reason = previous.reason;
              if (expectedGeneration === undefined) delete record.processGeneration; else record.processGeneration = expectedGeneration;
              if (expectedColdLink === undefined) delete record.guardedColdResume; else record.guardedColdResume = expectedColdLink;
              if (previous.uncertainty === undefined) delete record.turnUncertain; else record.turnUncertain = previous.uncertainty;
              if (persisted) await this.save();
            }
            return;
          }
          persistedRecovery = true;
          live.resyncing = record.lifecycle === 'live';
          this.changed(live);
          if (record.lifecycle !== 'live') return;
        } finally {
          // release only the recovery operation that installed this exact fence
          if (this.live.get(record.id) === live && live.generation === recoveryGeneration && live.startupFence === recoveryFence) {
            delete live.startupFence;
            live.busy = false;
            if (!persistedRecovery) this.live.delete(record.id);
          }
        }
      }
      if (record.lifecycle !== 'live') {
        delete record.access;
        if (record.lifecycle === 'starting') record.lifecycle = 'exited';
        await this.save();
        const nativeHolder = this.nativeHolderReceipt(record);
        // legacy Exited records may still point at a live holder; offer explicit recovery only
        if (nativeHolder !== undefined && await this.processes.holderRunning?.(nativeHolder).catch(() => undefined) !== false) {
          live.nativeHolderReconnect = true;
          live.resyncing = true;
          this.changed(live);
          return;
        }
        await this.readStderr(record, live);
        return;
      }
      // rotate a bridged sandbox before attach when this console cannot prove it is current
      if (await this.rotateStaleSandbox(record, live)) return;
      // a Conductor an older console gave a token over `/mcp` starts again, to be served over its protocol
      if (record.role === 'conductor' && record.access !== undefined && !this.byToken(record)) { await this.replaceProcess(record, live, 'The console now serves its tools over its protocol'); return; }
      const generation = live.generation += 1;
      // a deploy may have raised the minimum: an older process restarts once idle
      const minimum = structuredAdapterFor(record.kind)?.pinned()?.version;
      live.offPin = record.version !== undefined && minimum !== undefined && !meetsMinimumVersion(record.version, minimum);
      const holder = legacyHolder(record.holder);
      // no ordinary replay can reach a protected or missing holder
      if (holder === undefined) return;
      // match the attached role's settings to the stored launch mode
      const attached = await this.processes.attach(holder, record.kind, event => this.observe(record, live, generation, event), { cwd: record.home, ...(record.version === undefined ? {} : { version: record.version }), ...(record.conversationId === undefined ? {} : { conversation: record.conversationId }), ...(record.role === undefined ? {} : { role: record.role, sandboxed: record.sandboxed }), ...this.toolsFor(record), ...(guardedColdResumeLink(record)?.successorProof === undefined ? {} : { guardedColdResume: true as const }) }).catch(() => undefined);
      if (this.live.get(record.id) !== live || live.generation !== generation) { attached?.connection.close(); return; }
      if (attached === undefined) {
        // a refused exact native attach is not proof that its holder exited
        if (codexFamily(record.kind)) { await this.classifyNativeConnectionLoss(record, live, generation); return; }
        // a console that missed the actual exit cannot adjudicate abandoned effects from a dead pane
        if (record.legacyConductorOwnership !== undefined) record.turnUncertain = true;
        record.lifecycle = 'exited';
        delete record.access;
        await this.save();
        await this.readStderr(record, live);
        return;
      }
      await this.adopt(record, live, attached);
      // its state may have arrived before it was adopted
      await this.restartOffPin(record, live, true);
      // native replay must reconcile through thread/resume, not assume unseen input
      if (record.kind !== 'codex' && record.kind !== 'omx' && (attached.dropped ?? 0) > 0) {
        record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
        record.turnState = 'unknown';
        record.turnUncertain = true;
        await this.save();
        this.notice(live, `The console missed ${attached.dropped} lines of this Agent's output while it restarted. If a question was asked then, it is waiting unseen: cancel the Turn if it does not finish.`, 'warning');
      }
    }));
    });
  }

  // stop an old bridged sandbox before it can retain access, then relaunch the same Agent safely
  private async rotateStaleSandbox(record: StructuredRecord, live: Live): Promise<boolean> {
    const holder = legacyHolder(record.holder);
    const bridged = holder?.host === true || process.env.RAC_HOST_TMUX_DIR !== undefined;
    // native and unsandboxed processes, and kinds the console does not sandbox, keep their normal reattach path
    if (guardedRetainedOwner(record, live) || holder === undefined || !bridged || !record.sandboxed || structuredAdapterFor(record.kind)?.sandbox !== true) return false;
    const current = await this.processes.sandboxGeneration?.(record.kind).catch(() => undefined);
    // only the exact current generation may keep running across a deploy
    if (guardedRetainedOwner(record, live) || current !== undefined && holder.sandboxGeneration === current) return false;
    await this.replaceProcess(record, live, 'Its sandbox policy changed');
    return true;
  }

  // stop a process this console must not keep before it can retain access, then relaunch the same Agent
  private async replaceProcess(record: StructuredRecord, live: Live, why: string): Promise<void> {
    const holder = legacyHolder(record.holder);
    // only a legacy holder can be replaced through its ordinary adapter
    if (guardedRetainedOwner(record, live) || holder === undefined) return;
    // invalidate console access before waiting for the old host process to stop
    delete record.access;
    await this.save();
    // persistence cannot grant retirement while a send owns the holder
    if (guardedRetainedOwner(record, live)) return;
    live.generation += 1;
    live.reported?.(false);
    live.connection?.close();
    this.endScripts(live);
    try {
      await this.processes.stop(holder, record);
    } catch (error) {
      // retain the holder authority for an operator retry while keeping its console access revoked
      record.lifecycle = 'failed';
      record.reason = `${why}, but its old process could not be stopped: ${error instanceof Error ? error.message : String(error)}`;
      await this.save();
      this.changed(live);
      return;
    }
    this.discardAcknowledgedOutcome(record, live);
    record.holder = undefined;
    record.lifecycle = 'exited';
    record.reason = `${why} and its process was stopped.`;
    await this.save();
    live.resyncing = false;
    await this.relaunch(record, live, record.conversationId);
  }

  // drive the Agent through a process it started or reattached to
  private async adopt(record: StructuredRecord, live: Live, process: StructuredProcess): Promise<boolean> {
    // a staged stock launch cannot be replaced by another holder after native initialization
    const prior = legacyHolder(record.holder);
    if (prior?.stockOmx !== undefined && !this.sameNativeHolder(prior, process.holder)) return false;
    live.connection = process.connection;
    live.replyRuntimeGeneration = process.replyRuntimeGeneration;
    live.toolingVersion = process.toolingVersion;
    live.cursor = process.cursor;
    live.raw = process.raw;
    record.holder = process.holder;
    // ordinary agents do not need an additional retirement observation
    if (record.role === 'conductor') await this.captureLegacyConductorOwnership(record, live, prior, process.holder);
    // finish guards whose initial event preceded connection adoption
    if (live.guarded === true && live.model !== undefined) await this.guardAllowedModels(record, live);
    const persisted = await this.save();
    this.changed(live);
    this.retryRetainedCalendar(record);
    return persisted;
  }

  // measure the new live owner once without conditioning normal console access on retirement support
  private async captureLegacyConductorOwnership(record: StructuredRecord, live: Live, prior: HolderRef | undefined, holder: HolderRef): Promise<void> {
    // only an exact legacy role can retain this physical ownership receipt
    if (record.role !== 'conductor' || record.kind !== 'pi' && record.kind !== 'claude' || record.id !== holder.agentId
        || this.processes.verifyExitedConductor === undefined) return;
    const route = legacyConductorRoute(holder);
    const reattaching = prior !== undefined && isDeepStrictEqual(legacyConductorRoute(prior), route);
    const ownership = record.legacyConductorOwnership;
    const generation = live.generation;
    // a different selected birth cannot inherit a predecessor's retirement authority
    if (prior === undefined) delete record.legacyConductorOwnership;
    // attaching across ownership drift cannot manufacture a replacement receipt
    if (prior !== undefined && (!reattaching || ownership !== undefined && (ownership?.kind !== record.kind
        || ownership.placeId !== record.placeId || ownership.home !== record.home || !isDeepStrictEqual(ownership.holder, route)
        || ownership.conversationId !== record.conversationId && live.legacyConversation?.generation !== generation))) return;
    const proof = await this.processes.prepareConductorRetirement?.(holder, record.kind).catch(() => undefined);
    const current = legacyHolder(record.holder);
    // retain only the same current adoption with an independently measured session
    if (this.live.get(record.id) !== live || live.generation !== generation || current === undefined
      || !isDeepStrictEqual(legacyConductorRoute(current), route) || record.conductorRetirement !== undefined
      || !validConductorHolderRetirement(proof, holder) || proof.paneSession === undefined
      || reattaching && ownership !== undefined && !isDeepStrictEqual(ownership?.proof, proof)) return;
    live.legacyConductorProof = { generation, holder: Object.freeze(route), proof };
    // a new child must actually select its conversation before the receipt can bind it
    const observed = live.legacyConversation;
    this.bindLegacyConductorOwnership(record, live, observed?.generation === generation ? observed.id : reattaching ? record.conversationId : undefined);
  }

  // bind immutable physical evidence to the conversation this exact controller selected
  private bindLegacyConductorOwnership(record: StructuredRecord, live: Live, conversationId: string | undefined): void {
    const captured = live.legacyConductorProof;
    const holder = legacyHolder(record.holder);
    // a previous process or invalid conversation cannot authorize retained retirement
    if (record.role !== 'conductor' || record.kind !== 'pi' && record.kind !== 'claude' || conversationId === undefined
      || !structuredAdapterFor(record.kind)?.conversations?.validId(conversationId) || conversationId !== record.conversationId
      || captured?.generation !== live.generation || holder === undefined || record.conductorRetirement !== undefined
      || !isDeepStrictEqual(captured.holder, legacyConductorRoute(holder))) return;
    record.legacyConductorOwnership = Object.freeze({ kind: record.kind, placeId: record.placeId, home: record.home, conversationId,
      holder: captured.holder, proof: captured.proof });
  }

  // enforce one restored-model policy gate and release delivery only for its process generation
  private guardAllowedModels(record: StructuredRecord, live: Live): Promise<void> {
    const existing = live.modelGuard;
    // concurrent adoption and model events share the same gate
    if (existing !== undefined) return existing;
    const generation = live.generation;
    live.busy = true;
    const guard = this.holdToAllowedModels(record, live).catch(async () => {
      // a replaced or closed process cannot fail its successor
      if (this.live.get(record.id) !== live || live.generation !== generation) return;
      await this.fail(record, live, 'The selected model could not be applied.', true);
    });
    live.modelGuard = guard;
    void guard.finally(() => {
      // only this generation's active guard owns delivery readiness
      if (live.modelGuard !== guard) return;
      delete live.modelGuard;
      if (this.live.get(record.id) !== live || live.generation !== generation) return;
      live.busy = false;
      this.changed(live);
    });
    return guard;
  }

  // Give the Conductor, and a process holding a console token, the console's access over its
  // protocol before it goes live, with what an ordinary Agent is told of its tools; one whose client
  // cannot take it fails. The token is kept nowhere else in the console, only its hash.
  private async grantAccess(record: StructuredRecord, live: Live, instructions?: string, exactSelection?: () => boolean): Promise<boolean> {
    const token = live.access;
    delete live.access;
    const conductor = record.role === 'conductor';
    if (token === undefined && !conductor || record.lifecycle !== 'starting') return true;
    const generation = live.generation;
    const endpoint = conductor ? this.conductor?.endpoint : this.agentTools?.endpoint;
    // a Conductor whose kind serves the console's tools itself is given no token, only the go-ahead to serve them
    const granted = endpoint !== undefined && await live.connection?.consoleAccess?.(token === undefined ? undefined : { url: endpoint, token, ...(instructions === undefined ? {} : { instructions }) }).catch(() => false) === true;
    // a process that exited, was replaced or was closed meanwhile has been dealt with
    if (live.generation !== generation || this.live.get(record.id) !== live || record.lifecycle !== 'starting') return false;
    if (!granted || exactSelection?.() === false) { await this.fail(record, live, conductor ? 'It could not be given the console\'s tools: its launch policy could not be confirmed again, or its kind cannot host the Conductor.' : 'It could not be given the console\'s tools.', true); return false; }
    record.lifecycle = 'live';
    // keep the exact resume marker until the newly verified role is durable
    if (record.conductorSandboxTransition !== undefined && !await this.finishConductorStartup(record, exactSelection)) {
      await this.fail(record, live, 'The Conductor mode change could not be recorded.', true);
      return false;
    }
    this.idlePoint(record, live);
    this.changed(live);
    return true;
  }

  // restart an Agent below its bundled minimum once it is idle on its Conversation
  private async restartOffPin(record: StructuredRecord, live: Live, admitted = false): Promise<void> {
    // recheck eligibility only after admission so a refusal leaves the pending restart intact
    const restart = async (): Promise<void> => {
      // holder state may change while an event-driven restart waits for admission
      if (live.offPin !== true || live.connection === undefined || live.resyncing === true || live.working || live.busy || live.questions.length > 0) return;
      live.offPin = false;
      await this.relaunch(record, live, record.conversationId).catch(error => { console.error(`[structured] ${record.id} could not restart on the bundled minimum version:`, error); });
    };
    // reattach already owns an admission; event-driven idle restarts must acquire their own
    if (admitted) await restart(); else await this.withMaintenanceAdmission<void>(record.kind, undefined, restart);
  }

  // where a restarted console would reconnect from: the lines read through this idle point
  private idlePoint(record: StructuredRecord, live: Live, protectedCursor?: number): void {
    // retain the prior cursor until replay supplies a safe frame position for this terminal
    if (live.nativeDisplayOnly !== true && record.holder !== undefined && live.cursor !== undefined) {
      const cursor = protectedCursor ?? live.cursor();
      // a protected cursor cannot regress or turn an invalid reading into a fresh replay boundary
      if (!codexConductorRole(record.kind, record.role) || Number.isSafeInteger(cursor) && cursor >= (record.holder.read ?? 0)) {
        record.holder = { ...record.holder, read: cursor };
      }
    }
    void this.save();
  }

  // persist the protected provider's safe checkpoint after its terminal delivery microtask
  private settleProtectedIdleCursor(record: StructuredRecord, live: Live, generation: number): void {
    const { connection, cursor, turn } = live;
    const holder = codexConductorHolderRef(record.holder);
    const { processGeneration, turnEventRevision, conversationId } = record;
    // a provisional or incomplete owner cannot provide a deferred routing position
    if (connection === undefined || cursor === undefined || turn === undefined || holder === undefined || record.lifecycle !== 'live') return;
    // recheck the exact idle recipient before sampling and before persisting its position
    const currentHolder = (): CodexConductorHolderRef | undefined => {
      // a new turn, connection or generation invalidates this exact terminal checkpoint
      if (this.live.get(record.id) !== live || live.generation !== generation || live.connection !== connection || live.cursor !== cursor
          || live.turn !== turn || live.working || live.busy || live.resyncing || live.questions.length !== 0 || record.lifecycle !== 'live'
          || !codexConductorRole(record.kind, record.role) || record.processGeneration !== processGeneration || record.turnState !== 'idle'
          || record.turnEventRevision !== turnEventRevision || record.conversationId !== conversationId) return undefined;
      const current = codexConductorHolderRef(record.holder);
      // only the same physical holder can advance its own persisted replay origin
      return current !== undefined && sameCodexConductorHolder(current, holder) ? current : undefined;
    };
    setImmediate(() => {
      // do not consult the old provider after its recipient changes
      if (currentHolder() === undefined) return;
      try {
        const position = cursor();
        const current = currentHolder();
        // an unchanged position can mean unresolved native work; do not infer additional progress
        if (current !== undefined && Number.isSafeInteger(position) && position > current.read) this.idlePoint(record, live, position);
      } catch { /* retain the last safe checkpoint */ }
    });
  }

  // what this console knows of an Agent it has no process for yet
  private idle(): Live {
    return { generation: 0, nativeSelectionRevision: 0, nativeCatalogNonce: randomBytes(16).toString('base64url'), working: false, busy: false, questions: [], steers: [], offers: 0, transcript: [], previewOrder: new Map(), previewRevision: 0, replySourceGeneration: 0, observedAt: new Map(), revision: 0, status: new Map(), noticeCount: 0, notices: [] };
  }


  /**
   * Deliver a prompt as a Turn: only to a live Agent that is not already working (`busy` until
   * then, as is one not live). A prompt from the queue is marked so in the transcript.
   */
  async deliver(id: string, prompt: string, { queued = false, label, activityId, operatorPrompt, analyticsActor, preserveStaging, captureSelectionStamp, reserveGuardedHistory, releaseUnsentGuardedHistory, launchOwnership }: { queued?: boolean; label?: PromptLabel;
    activityId?: string; analyticsActor?: AnalyticsActor; operatorPrompt?: import('./codex-conductor-prompt-provenance.js').CodexConductorQueuedPromptProof;
    preserveStaging?: () => void; captureSelectionStamp?: (stamp: string) => void; reserveGuardedHistory?: (text: string) => Promise<boolean>; releaseUnsentGuardedHistory?: () => Promise<boolean>; launchOwnership?: LaunchOwnership } = {}): Promise<PromptDisposition | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    if (record === undefined) return undefined;
    const live = this.live.get(id);
    if (record.lifecycle !== 'live' || guardedRetainedOwner(record, live) || this.replacementReservations.has(id)
      || live?.connection === undefined || live.working || live.busy || live.resyncing === true) return 'busy';
    // native operator controls never fall through into a model turn
    if (codexFamily(record.kind) && nativeOperatorCommand(prompt) !== undefined) return 'refused';
    // a restored forbidden native model may only run with an exact allowed override
    const allowed = this.allowed(record.kind);
    if (codexFamily(record.kind) && this.options.allowedModels?.(record.kind) !== undefined && !allowed.some(entry => entry.model === (live.pendingModel ?? live.model)?.model)) return 'refused';
    const connection = live.connection;
    const deliveryGeneration = live.generation;
    const recoveredIdle = this.retainedIdleEvidence(record, live);
    const launchSelection = launchOwnership === undefined ? undefined : this.originalDeliveryOwner(record);
    // direct launch input requires a live original selection and no retained send
    if (launchOwnership !== undefined && (launchOwnership.structuredGeneration !== (record.processGeneration ?? 0)
      || launchSelection === undefined || !launchOwnership.matches(this.projectAgent(record)) || recoveredIdle !== undefined
      || live.questions.length !== 0 || live.compacting || live.nativeHolderReconnect || live.modelGuard !== undefined || live.desiredModel !== undefined)) return 'busy';
    // a stale native idle observation cannot authorize a managed send
    if (recoveredIdle !== undefined && (!recoveredIdle.current() || live.goal?.status === 'active')) {
      this.revokeRetainedIdle(live, recoveredIdle);
      return 'busy';
    }
    live.busy = true;
    live.queuedNext = queued;
    live.labelNext = label;
    live.promptIdNext = undefined;
    let keepDeliveryMetadata = false;
    // the Turn this prompt starts settles afresh, and an offered draft is spent
    live.turn = undefined;
    live.draft = undefined;
    try {
      // resolve dynamic controls under the same delivery reservation
      if (codexFamily(record.kind) && await this.nativeOperatorControl(id, prompt)) return 'refused';
      // persist identity before a native request can produce a lifecycle notification
      let activity: CalendarActivity | undefined;
      let stagedAttempt: RetainedIdleAttempt | undefined;
      let calendarWanted = this.calendarCaptureEnabled;
      // suppressed Calendar input has no durable correlation to own the recovered send
      if (calendarWanted && recoveredIdle !== undefined && activityId !== undefined && this.calendarAdmitted !== undefined) {
        try { calendarWanted = await this.calendarAdmitted(activityId, id); } catch { return 'busy'; }
      }
      // wait for the preceding exact settlement before reserving the next activity
      if (codexFamily(record.kind) && record.calendarActivity !== undefined) {
        await this.calendarMutation;
        if (record.calendarActivity !== undefined) await this.retireCalendarActivity(record);
      }
      if (calendarWanted && activityId !== undefined && this.calendarObserver !== undefined && codexFamily(record.kind) && legacyHolder(record.holder)?.nativeProof?.kind === record.kind && legacyHolder(record.holder)?.pid !== undefined && legacyHolder(record.holder)?.startTime !== undefined && record.conversationId !== undefined && record.calendarActivity === undefined) {
        activity = { activityId, clientUserMessageId: randomUUID(), conversationId: record.conversationId, processGeneration: record.processGeneration ?? 0,
          ...(recoveredIdle === undefined ? {} : { retainedRecovery: true }) };
        // publish rollback authority in the same first write as its retained calendar guard
        if (recoveredIdle !== undefined) {
          stagedAttempt = { clientUserMessageId: activity.clientUserMessageId, conversationId: activity.conversationId,
            processGeneration: activity.processGeneration, activityId, submittedText: prompt, noWire: true };
          record.retainedIdleAttempt = stagedAttempt;
        }
        record.calendarActivity = activity;
        // an unpersisted correlation must never claim provider lifecycle
        if (!await this.save()) {
          if (recoveredIdle !== undefined) { await this.retireDurableField(record, 'calendarActivity', activity); return 'busy'; }
          delete record.calendarActivity;
          activity = undefined;
        }
      }
      // a prompt may still run without Calendar, but no uncorrelated admission is left active
      if (calendarWanted && activityId !== undefined && codexFamily(record.kind) && activity === undefined) void this.calendarInvalidator?.(activityId, 'missing_lifecycle_evidence').catch(() => undefined);
      // only the protected role receives an accepted browser proof; ordinary native calendar correlation is unchanged
      const protectedPrompt = record.kind === 'codex' && record.role === 'conductor' && isCodexConductorHolderSelector(record.holder) ? operatorPrompt : undefined;
      const skill = codexFamily(record.kind) && live.nativeCapabilities?.skillsTypedInput === true ? /^(\$[^\s]+)(?:\s+([\s\S]*))?$/u.exec(prompt.trim()) : null;
      // typed dispatch requires a selection from the actual enabled native catalog
      const selected = skill !== null && connection.invokeSkill !== undefined ? nativeSkillSelection(record.kind, skill[1]!, await connection.commands?.().catch(() => []) ?? []) : undefined;
      const requestedAlias = selected !== undefined && record.kind === 'omx' && selected !== skill![1] ? skill![1].slice(1) : undefined;
      // arm correlation just before dispatch because an echo can arrive synchronously
      live.promptIdNext = activityId;
      let staleRecovery = false;
      let prepared: RetainedIdleAttempt | undefined = stagedAttempt;
      // revalidate after provider and native asynchronous preflight
      const current = (): boolean => {
        if (recoveredIdle !== undefined && this.retainedIdleEvidence(record, live) === recoveredIdle
          && this.live.get(id) === live && live.connection === connection && live.generation === deliveryGeneration
          && record.retainedIdleAttempt === prepared
          && !live.resyncing && !live.working && !live.compacting && live.questions.length === 0
          && live.goal?.status !== 'active' && recoveredIdle.current()) return true;
        staleRecovery = true;
        // restore the recovery flag only for this exact observation
        if (recoveredIdle !== undefined) this.revokeRetainedIdle(live, recoveredIdle);
        return false;
      };
      const attempt: RetainedIdleAttempt | undefined = recoveredIdle !== undefined && current() ? stagedAttempt ?? {
        clientUserMessageId: activity?.clientUserMessageId ?? randomUUID(), conversationId: recoveredIdle.conversationId,
        processGeneration: record.processGeneration ?? 0, ...(activityId === undefined ? {} : { activityId, submittedText: prompt })
      } : undefined;
      const recoveryDispatch: RetainedIdleDispatch | undefined = attempt === undefined ? undefined : { clientUserMessageId: attempt.clientUserMessageId, attempt };
      let preparedForSend = recoveredIdle === undefined;
      // persist the claim while the old uncertainty and busy admission still hold
      if (attempt !== undefined && exactRetainedIdleAttempt(record, attempt)) {
        prepared = attempt;
        record.retainedIdleAttempt = attempt;
        preparedForSend = await this.save() && current();
      }
      // reserve the exact receipt before any native write can be accepted
      if (preparedForSend && recoveryDispatch !== undefined && reserveGuardedHistory !== undefined) {
        try { preparedForSend = await reserveGuardedHistory(prompt) && current(); }
        catch { preparedForSend = false; }
      }
      // withdraw rollback authority durably before handing control to the native writer
      if (preparedForSend && recoveryDispatch?.attempt.noWire === true) {
        const { noWire: _noWire, ...wireAttempt } = recoveryDispatch.attempt;
        prepared = wireAttempt;
        record.retainedIdleAttempt = wireAttempt;
        recoveryDispatch.attempt = wireAttempt;
        preparedForSend = await this.save() && current();
      }
      const clientUserMessageId = recoveryDispatch?.clientUserMessageId ?? activity?.clientUserMessageId;
      const retainedIdle = recoveryDispatch === undefined ? undefined : {
        current,
        // the native client calls this only at the actual write boundary
        attempted: () => {
          recoveryDispatch.attempted = true;
          live.resyncing = true;
        }
      };
      const correlation = protectedPrompt === undefined ? clientUserMessageId === undefined ? undefined : { clientUserMessageId, ...(retainedIdle === undefined ? {} : { retainedIdle }) }
        : { clientUserMessageId: protectedPrompt.promptId, operatorPrompt: protectedPrompt };
      const analytics = this.analyticsSource === undefined || activityId === undefined || record.kind !== 'codex' || record.role === 'conductor' || this.analyticsAttempts >= 128
        ? undefined : this.analyticsTurn(record, live, connection, activityId, analyticsActor ?? 'unknown');
      // reprove the launch after asynchronous preflight while retaining the delivery reservation
      if (preparedForSend && launchOwnership !== undefined && (!await launchOwnerCurrent(launchOwnership)
        || this.live.get(id) !== live || live.connection !== connection || live.generation !== deliveryGeneration
        || record.lifecycle !== 'live' || this.originalDeliveryOwner(record) !== launchSelection
        || live.working || live.resyncing || live.questions.length !== 0 || live.compacting)) preparedForSend = false;
      // stamp the selected owner at the native write boundary after asynchronous preflight
      const needsSelectionStamp = captureSelectionStamp !== undefined && recoveredIdle === undefined;
      const selectionStamp = needsSelectionStamp && this.live.get(id) === live && live.connection === connection
        && live.generation === deliveryGeneration && record.lifecycle === 'live' && !live.working ? this.deliverySelectionStamp(record) : undefined;
      // a new ordinary dispatch cannot fall back to a legacy unstamped row
      if (needsSelectionStamp && selectionStamp === undefined) preparedForSend = false;
      // arm bounded optional telemetry immediately before the existing dispatch
      if (analytics !== undefined) this.analyticsAttempts += 1;
      let delivery: PromptDisposition | undefined;
      try {
        // only a new managed dispatch can use the earlier empty proof for its echo
        if (preparedForSend && recoveredIdle !== undefined && recoveryDispatch !== undefined) recoveredIdle.dispatch = recoveryDispatch;
        // treat changed recovery evidence as busy so the pending activity is released
        delivery = !preparedForSend ? 'busy' : selected !== undefined
          ? analytics === undefined ? await connection.invokeSkill!(selected.slice(1), record.kind === 'omx' ? prompt : skill![2], correlation, requestedAlias)
            : await connection.invokeSkill!(selected.slice(1), record.kind === 'omx' ? prompt : skill![2], correlation, requestedAlias, analytics.observe)
          : analytics === undefined ? await connection.deliver(prompt, correlation) : await connection.deliver(prompt, correlation, analytics.observe);
      } catch (error) {
        // an exception after a native write is another unproved first send
        if (recoveryDispatch === undefined) throw error;
        delivery = 'refused';
      } finally {
        // retire only the provisional latch budget
        if (analytics !== undefined) this.analyticsAttempts -= 1;
      }
      // distinguish exact adoption from a reply that cannot establish a native start
      if (recoveryDispatch?.adopted === true) delivery = 'started';
      if (delivery === 'started' && selectionStamp !== undefined) captureSelectionStamp?.(selectionStamp);
      const unconfirmed = recoveryDispatch?.attempted === true && delivery !== 'started';
      // keep the same native correlation and its input alive after a possible write
      if (unconfirmed) {
        recoveryDispatch.unconfirmed = true;
        preserveStaging?.();
        delivery = 'busy';
        this.changed(live);
      }
      // a revoked preflight leaves the prompt queued and cannot own a later echo
      if (staleRecovery && recoveryDispatch?.attempted !== true) delivery = 'busy';
      if (recoveredIdle !== undefined && recoveryDispatch?.attempted !== true && recoveredIdle.dispatch === recoveryDispatch) delete recoveredIdle.dispatch;
      // only the exact admitted attempt with no native write can be cleaned up here
      if (prepared !== undefined && recoveryDispatch?.attempted !== true && !await this.clearUnsentRetainedIdleAttempt(record, live, prepared, releaseUnsentGuardedHistory)) delivery = 'busy';
      // the adapter disposition proves delivery even when native coverage is absent
      if (delivery === 'started' && analytics?.confirmed() !== true && this.analyticsSource !== undefined && activityId !== undefined
        && !codexConductorRole(record.kind, record.role) && this.live.get(id) === live && live.connection === connection && live.generation === deliveryGeneration) {
        const target = { ...this.analyticsTarget(record), ...analyticsStamp(), requestId: activityId };
        reportAnalytics(this.analyticsSource.observe, { ...target, type: 'prompt-delivered', actor: analyticsActor ?? 'unknown' });
        reportAnalytics(this.analyticsSource.observe, { ...target, type: 'native-coverage-unavailable' });
      }
      keepDeliveryMetadata = delivery === 'started' || unconfirmed;
      // retain uncertain starts until exact settlement; a definitive busy result did not start
      if (!keepDeliveryMetadata && activity !== undefined && record.calendarActivity === activity && activity.turnId === undefined) {
        // a busy attempt can retry the same queued activity, whereas refusal is ambiguous
        if (delivery !== 'busy') void this.calendarInvalidator?.(activity.activityId, 'missing_lifecycle_evidence').catch(() => undefined);
        if (activity.retainedRecovery) await this.retireDurableField(record, 'calendarActivity', activity);
        else { delete record.calendarActivity; await this.save(); }
      }
      // the first recovered native frontier moves only after its exact echo is adopted
      if (delivery === 'started' && recoveredIdle === undefined) this.observeTurnEvent(record, { type: 'started' });
      // a process that went with the prompt unanswered refused nothing: the queue waits for a resume
      return delivery === 'refused' && live.connection !== connection ? 'busy' : delivery;
    } finally {
      // a refused or handled dispatch must not tag a later independent prompt
      if (!keepDeliveryMetadata) { live.queuedNext = undefined; live.labelNext = undefined; live.promptIdNext = undefined; }
      live.busy = false;
    }
  }

  // return only the current retained connection's proof of the old unowned frontier
  private retainedIdleEvidence(record: StructuredRecord, live: Live) {
    const evidence = this.unownedIdleEvidence.get(live);
    return evidence !== undefined && record.lifecycle === 'live' && record.lifecycleCommand === undefined
      && (record.turnUncertain === true || live.acknowledgedOutcome !== undefined && record.ownedNativeTurn === live.acknowledgedOutcome)
      && live.nativeDisplayOnly === true
      && evidence.connection === live.connection && evidence.generation === live.generation
      && evidence.conversationId === record.conversationId ? evidence : undefined;
  }

  // refresh a live observation without discarding an already attempted write
  private revokeRetainedIdle(live: Live, evidence: RetainedIdleEvidence): void {
    // only the current unspent proof can lose admission
    if (this.unownedIdleEvidence.get(live) !== evidence || evidence.dispatch?.attempted === true) return;
    this.unownedIdleEvidence.delete(live);
    delete live.acknowledgedOutcome;
    live.resyncing = true;
    this.changed(live);
  }

  // an actual owner transition can drop an already acknowledged, live-released outcome
  private discardAcknowledgedOutcome(record: StructuredRecord, live: Live): void {
    if (live.acknowledgedOutcome === undefined || live.acknowledgedOutcome !== record.ownedNativeTurn) return;
    delete record.ownedNativeTurn;
    delete live.acknowledgedOutcome;
    this.unownedIdleEvidence.delete(live);
  }

  // record no-wire proof before retiring its history and queue reservation
  private async clearUnsentRetainedIdleAttempt(record: StructuredRecord, live: Live, attempt: RetainedIdleAttempt, restore?: () => Promise<boolean>): Promise<boolean> {
    // a different owner or malformed marker cannot be removed by this attempt
    if (record.retainedIdleAttempt !== attempt || !exactRetainedIdleAttempt(record, attempt)) return false;
    const noWire: RetainedIdleAttempt = { ...attempt, noWire: true };
    record.retainedIdleAttempt = noWire;
    // a failed publication keeps the selected holder fenced for an exact retry
    if (!await this.save() || record.retainedIdleAttempt !== noWire) { live.resyncing = true; this.changed(live); return false; }
    // direct inputs have no application reservation to restore
    if (noWire.activityId === undefined) return await this.retireAdoptedAttempt(record, noWire);
    return await this.restoreUnsentGuardedPrompt(record.id, async () => restore === undefined || await restore());
  }

  // resume only a durable rollback proved before the native write boundary
  private async restoreUnsentGuardedPrompt(id: string, restore: (promptId: string) => Promise<boolean>): Promise<boolean> {
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    const attempt = record?.retainedIdleAttempt;
    // neither an ambiguous request nor an adopted turn can lend rollback authority
    if (record === undefined || !exactRetainedIdleAttempt(record, attempt) || attempt.noWire !== true || attempt.activityId === undefined) return false;
    // keep the exact selected rollback until its commit
    const current = (): boolean => records.includes(record) && record.retainedIdleAttempt === attempt && exactRetainedIdleAttempt(record, attempt);
    // republish after a possible post-rename sync failure before releasing reservations
    if (!await this.save() || !current()) return false;
    const activity = record.calendarActivity;
    // only this unsent request can retire its own pre-start native calendar guard
    if (activity !== undefined) {
      if (activity.retainedRecovery !== true || activity.activityId !== attempt.activityId
        || activity.clientUserMessageId !== attempt.clientUserMessageId || activity.conversationId !== attempt.conversationId
        || activity.processGeneration !== attempt.processGeneration || activity.turnId !== undefined
        || activity.startedAt !== undefined || activity.question !== undefined || activity.terminal !== undefined || activity.captureUnavailable !== undefined) return false;
      // keep the no-wire receipt until the calendar clear is durably confirmed
      if (!await this.retireDurableField(record, 'calendarActivity', activity) || !current()) return false;
    }
    // restoration cannot leave a new or foreign native calendar owner behind
    if (!await restore(attempt.activityId).catch(() => false) || !current() || record.calendarActivity !== undefined) return false;
    return await this.retireAdoptedAttempt(record, attempt);
  }

  // expose only an exact durably adopted request for receipt completion without resend
  private async readAcceptedGuardedPrompt(id: string): Promise<{ promptId: string; text: string } | undefined> {
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    const attempt = record?.retainedIdleAttempt;
    const owned = record?.ownedNativeTurn;
    // a response alone does not prove the native start and user echo joined
    if (record === undefined || !exactRetainedIdleAttempt(record, attempt) || attempt.activityId === undefined
      || attempt.adoptedTurnId === undefined || !exactOwnedNativeTurn(record, owned)
      || owned.promptId !== attempt.activityId || owned.turnId !== attempt.adoptedTurnId) return undefined;
    const binding = this.live.get(id)?.retainedNativePrompt;
    const text = attempt.submittedText ?? (binding?.managed === true && binding.promptId === owned.promptId
      && binding.turnId === owned.turnId && binding.itemId === owned.userItemId && !binding.invalidated ? binding.text : undefined);
    // old or altered display rows cannot reconstruct missing submitted input
    if (text === undefined || binding?.itemId === owned.userItemId && binding.invalidated === true) return undefined;
    // refuse an acceptance receipt replaced during its durable publication
    const current = (): boolean => records.includes(record) && record.retainedIdleAttempt === attempt && record.ownedNativeTurn === owned
      && exactRetainedIdleAttempt(record, attempt) && exactOwnedNativeTurn(record, owned);
    // acceptance becomes visible only after both durable records survive the write
    if (!await this.save() || !current()) return undefined;
    return { promptId: attempt.activityId, text };
  }

  // discharge a queued send only after its owner durably consumes the exact row
  private async acknowledgeRetainedIdleConsumption(id: string, promptId: string): Promise<boolean> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const attempt = record?.retainedIdleAttempt;
    // unrelated or unreadable markers cannot acknowledge another queue row
    if (record === undefined) return false;
    if (attempt === undefined) return true;
    if (!exactRetainedIdleAttempt(record, attempt) || attempt.activityId !== promptId) return false;
    const live = this.live.get(id);
    const dispatch = live === undefined ? undefined : this.retainedIdleEvidence(record, live)?.dispatch;
    // only an adopted turn or its still-classifiable live dispatch can accept consumption
    if (attempt.adoptedTurnId === undefined && (attempt.consumed || dispatch?.attempt !== attempt || dispatch.attempted !== true || dispatch.unconfirmed)) return false;
    const acknowledged: RetainedIdleAttempt = attempt.consumed ? attempt : { ...attempt, consumed: true };
    record.retainedIdleAttempt = acknowledged;
    // keep the exact claim until both proofs exist
    if (attempt.adoptedTurnId === undefined) {
      dispatch!.attempt = acknowledged;
      await this.save();
      return record.retainedIdleAttempt === undefined;
    }
    return await this.retireAdoptedAttempt(record, acknowledged);
  }

  // expose readiness only after the exact consumed claim is durably retired
  private async retireAdoptedAttempt(record: StructuredRecord, attempt: RetainedIdleAttempt): Promise<boolean> {
    const live = this.live.get(record.id);
    const connection = live?.connection;
    const generation = live?.generation;
    const retired = await this.retireDurableField(record, 'retainedIdleAttempt', attempt);
    // a retry can finish a guard restored on this controller
    if (retired && live !== undefined && connection !== undefined && this.live.get(record.id) === live
      && live.connection === connection && live.generation === generation && record.turnUncertain !== true
      && !live.nativeHolderReconnect && live.historyConversationId === record.conversationId && live.historyGeneration === generation) {
      live.resyncing = false;
      this.changed(live);
    }
    return retired || record.retainedIdleAttempt === undefined;
  }

  // adopt a fresh echo only when its managed start and exact wire identity agree
  private adoptRetainedIdleEcho(record: StructuredRecord, live: Live, generation: number, dispatch: RetainedIdleDispatch): void {
    const { echo, terminal, turnId } = dispatch;
    // a displaced or incomplete echo cannot attest the delivered prompt
    if (dispatch.attempted !== true || dispatch.unconfirmed || record.retainedIdleAttempt !== dispatch.attempt
      || !exactRetainedIdleAttempt(record, dispatch.attempt) || turnId === undefined || dispatch.wireTurnId !== turnId
      || echo?.turnId !== turnId || live.nativeItemTurns?.get(echo.itemId) !== turnId
      || (live.activeNativeTurnId !== turnId && (live.working || live.activeNativeTurnId !== undefined || terminal?.nativeTurnId !== turnId))) return;
    const index = live.transcript.findIndex(item => item.id === echo.itemId);
    const item = live.transcript[index];
    // recheck the retained display row after any asynchronous wire ordering
    if (item?.kind !== 'message' || item.role !== 'user' || item.steer === true) return;
    const promptId = dispatch.attempt.activityId;
    const ownerProof = ownedNativeHolderProof(record);
    const priorOwned = record.ownedNativeTurn;
    // only a previously acknowledged binding may give way to a new exact prompt
    if (promptId !== undefined && ownerProof === undefined || priorOwned !== undefined && priorOwned !== live.acknowledgedOutcome) return;
    const { queuedNext, labelNext, promptIdNext } = live;
    live.transcript[index] = { ...item, ...(queuedNext === true ? { queued: true } : {}), ...(labelNext === undefined ? {} : { label: labelNext }), ...(promptIdNext === undefined ? {} : { promptId: promptIdNext }) };
    live.queuedNext = undefined;
    live.labelNext = undefined;
    live.promptIdNext = undefined;
    live.prompt = item.text;
    live.retainedNativePrompt = { turnId, itemId: item.id, text: item.text, managed: true, promptId: dispatch.attempt.activityId };
    live.resyncing = false;
    dispatch.adopted = true;
    const unobservedStart = this.retainedIdleEvidence(record, live)?.turnRevision === (record.turnRevision ?? 0);
    this.unownedIdleEvidence.delete(live);
    // adoption records the exact successor while the application's queue row is still owned
    const acknowledged = dispatch.attempt.activityId === undefined || dispatch.attempt.consumed === true;
    const adopted = { ...dispatch.attempt, adoptedTurnId: turnId, submittedText: dispatch.attempt.submittedText ?? item.text };
    record.retainedIdleAttempt = adopted;
    this.observeNativePrompt(record, item.id, unobservedStart);
    // capture the assigned native revision in the same durable echo publication
    if (promptId !== undefined && ownerProof !== undefined) {
      record.ownedNativeTurn = { promptId, turnId, userItemId: item.id, conversationId: dispatch.attempt.conversationId,
        processGeneration: dispatch.attempt.processGeneration, turnRevision: record.turnRevision ?? 0, ownerProof } satisfies OwnedNativeTurn;
      live.liveOwnedPrompt = { promptId, generation };
    } else delete record.ownedNativeTurn;
    // a new managed echo belongs to the current holder, so its predecessor's lineage is spent
    if (priorOwned === live.acknowledgedOutcome && priorOwned !== undefined) delete record.guardedColdResume;
    delete live.acknowledgedOutcome;
    // settle the exact held terminal without republishing its preview eligibility
    if (terminal?.nativeTurnId === turnId) this.observe(record, live, generation, { type: 'turn', nativeTurnId: turnId, turn: terminal.turn });
    // use the guarded write when queue acknowledgment already arrived
    if (acknowledged) void this.retireAdoptedAttempt(record, adopted);
  }

  // resolve only an exact recorded application prompt on the verified attached owner
  private async readOwnedNativeTerminal(id: string, promptId: string): Promise<OwnedNativeTerminal | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    const connection = live?.connection;
    const turn = record?.ownedNativeTurn;
    // detached or unbound records cannot give read-side owner proof
    if (record === undefined || live === undefined || connection === undefined || !exactOwnedNativeTurn(record, turn)
      || turn.acknowledged || turn.promptId !== promptId || this.readingOwnedNativeTurn.has(turn)) return undefined;
    const generation = live.generation;
    // revalidate the complete selected binding around both read and persistence
    const current = (expected: OwnedNativeTurn): boolean => this.live.get(id) === live && live.connection === connection
      && live.generation === generation && record.lifecycle === 'live' && live.nativeDisplayOnly === true
      && !live.nativeHolderReconnect && live.historyConversationId === turn.conversationId && live.historyGeneration === generation
      && record.ownedNativeTurn === expected && exactOwnedNativeTurn(record, expected);
    if (!current(turn)) return undefined;
    this.readingOwnedNativeTurn.add(turn);
    try {
      // an exact live terminal still needs a durable receipt before it can settle the history owner
      if (turn.terminal !== undefined) return await this.save() && current(turn) ? turn.terminal : undefined;
      const result = await connection.recoverOwnedTerminal?.(turn.conversationId, turn.turnId, turn.userItemId);
      // a stale, incomplete or unavailable native read leaves the exact prompt pending
      if (result === undefined || !current(turn) || (result.outcome !== 'completed' && result.outcome !== 'failed' && result.outcome !== 'interrupted')) return undefined;
      const terminal: OwnedNativeTerminal = result.outcome === 'completed' ? { type: 'settled', message: result.answer }
        : { type: result.outcome === 'failed' ? 'failed' : 'aborted' };
      if (!validOwnedNativeTerminal(terminal)) return undefined;
      const resolved = { ...turn, terminal };
      record.ownedNativeTurn = resolved;
      return await this.save() && current(resolved) ? terminal : undefined;
    } catch {
      // the next observation can retry without turning a failed read into an outcome
      return undefined;
    } finally { this.readingOwnedNativeTurn.delete(turn); }
  }

  // discard the provider receipt only after durable outcome bookkeeping confirms it
  private async acknowledgeOwnedNativeTerminal(id: string, promptId: string): Promise<boolean> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const turn = record?.ownedNativeTurn;
    if (record === undefined) return false;
    if (turn === undefined) return true;
    if (!exactOwnedNativeTurn(record, turn) || turn.promptId !== promptId || turn.terminal === undefined) return false;
    const live = this.live.get(id);
    // a terminal observed on this attachment has no inherited readiness to restore
    if (!turn.acknowledged && live?.liveOwnedPrompt?.promptId === promptId && live.liveOwnedPrompt.generation === live.generation
      && record.turnState === 'idle' && record.turnUncertain !== true) {
      await this.resolveOwnedCalendar(record, turn);
      // preserve an exact app binding while its Calendar owner still has unresolved evidence
      if (record.calendarActivity?.retainedRecovery === true && record.calendarActivity.activityId === promptId) return false;
      return await this.retireDurableField(record, 'ownedNativeTurn', turn) || record.ownedNativeTurn === undefined;
    }
    // retain durable bookkeeping proof so another controller can retry the idle check
    const acknowledged: OwnedNativeTurn = turn.acknowledged ? turn : { ...turn, acknowledged: true };
    if (!turn.acknowledged) {
      record.ownedNativeTurn = acknowledged;
      if (!await this.save()) {
        if (record.ownedNativeTurn === acknowledged) record.ownedNativeTurn = turn;
        return false;
      }
    }
    await this.resolveOwnedCalendar(record, acknowledged);
    return live !== undefined && await this.releaseAcknowledgedOutcome(record, live, acknowledged);
  }

  // release only the inherited frontier after an independent native idle observation
  private async releaseAcknowledgedOutcome(record: StructuredRecord, live: Live, turn: OwnedNativeTurn): Promise<boolean> {
    const connection = live.connection;
    if (connection?.confirmIdle === undefined || this.checkingUnownedIdle.has(live)) return false;
    const generation = live.generation;
    const revision = live.revision;
    const eventRevision = record.turnEventRevision;
    // a newer frontier or competing claim must not borrow the older prompt's outcome
    const selected = (): boolean => this.live.get(record.id) === live && live.connection === connection
      && live.generation === generation && live.revision === revision && live.nativeDisplayOnly === true
      && record.lifecycle === 'live' && !live.nativeHolderReconnect && !live.working && !live.compacting && !live.busy
      && live.questions.length === 0 && live.steers.length === 0 && live.goal?.status !== 'active' && !live.status.has('native-answer-recovery')
      && live.historyConversationId === turn.conversationId && live.historyGeneration === generation
      && record.ownedNativeTurn === turn && exactOwnedNativeTurn(record, turn)
      && record.turnNativeId === turn.userItemId && record.turnConversationId === turn.conversationId
      && record.turnNativeRevision === turn.turnRevision && record.turnRevision === turn.turnRevision && record.turnEventRevision === eventRevision
      && (live.retainedNativePrompt?.managed !== true || live.retainedNativePrompt.promptId === turn.promptId
        && live.retainedNativePrompt.turnId === turn.turnId && live.retainedNativePrompt.itemId === turn.userItemId)
      && record.retainedIdleAttempt === undefined && record.calendarActivity === undefined && record.lifecycleCommand === undefined;
    if (!selected()) return false;
    this.checkingUnownedIdle.add(live);
    try {
      const idle = await connection.confirmIdle(turn.conversationId);
      // retain the old marker on disk and release only this live observation
      if (idle === undefined || !selected() || !idle()) return false;
      this.unownedIdleEvidence.set(live, { conversationId: turn.conversationId, generation, connection, turnRevision: turn.turnRevision, current: idle });
      live.acknowledgedOutcome = turn;
      // the separately verified idle proof retires only this exact old live binding
      if (live.retainedNativePrompt?.managed === true) delete live.retainedNativePrompt;
      live.resyncing = false;
      this.changed(live);
      return true;
    } catch { return false; }
    finally { this.checkingUnownedIdle.delete(live); }
  }

  /** Steer a working Agent only while its caller's freshly sampled Turn guard still holds. */
  async steer(id: string, prompt: string, mayDispatch?: () => boolean): Promise<'sent' | 'unsupported' | 'refused'> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    if (record === undefined || (codexFamily(record.kind) ? this.live.get(id)?.nativeCapabilities?.turnSteer !== true : structuredAdapterFor(record.kind)?.steers !== true)) return 'unsupported';
    const live = await this.connected(id);
    if (live === undefined || !live.working) return 'refused';
    // steering must not turn an operator control into model prose
    if (codexFamily(record.kind) && await this.nativeOperatorControl(id, prompt)) return 'refused';
    // recheck ownership after lookup and immediately before the transport effect
    if (mayDispatch?.() === false || !await live.connection.steer(prompt)) return 'refused';
    live.draft = undefined;
    return 'sent';
  }

  /**
   * Cancel a working Agent's Turn: the Turn is aborted, with the pending steers its protocol
   * drops (Claude keeps the ones it still runs as a Turn of their own). The dropped steers go to
   * `returned`, or are offered for the composer when nobody asked for them.
   */
  async interrupt(id: string, returned?: (steers: string[]) => void, mayDispatch?: () => boolean): Promise<InterruptOutcome> {
    const live = await this.connected(id);
    if (live === undefined) return 'unavailable';
    if (!live.working) return 'not-working';
    // recheck ownership after lookup and immediately before the transport effect
    if (mayDispatch?.() === false) return 'unavailable';
    const steers = await live.connection.cancel();
    if (steers === undefined) return 'unavailable';
    if (returned !== undefined) returned(steers);
    else if (steers.length > 0) this.offer(live, steers.join('\n\n'));
    return 'ok';
  }

  private offer(live: Live, text: string): void {
    live.draft = { id: live.offers += 1, text };
    this.changed(live);
  }

  /**
   * Answer one of a live Agent's open questions, or dismiss it. Only the `operator` answering in
   * the console itself grants a permission question; any answer may refuse one.
   */
  async answer(id: string, questionId: string, answer: QuestionAnswer, operator = false): Promise<boolean> {
    const live = await this.connected(id);
    const question = live?.questions.find(candidate => candidate.id === questionId);
    if (live === undefined || question === undefined || question.nativeFields !== undefined || !answerFits(question, answer) || question.permission === true && answer === 0 && !operator) return false;
    const settlement = this.enterMaintenanceSettlement(id);
    // only the already-open exact question may complete during a drain
    if (settlement === false) return false;
    const analyticsQuestion = this.analyticsQuestions.get(question);
    const generation = live.generation;
    const connection = live.connection;
    // some transports close the dialog before returning its disposition
    if (analyticsQuestion !== undefined) analyticsQuestion.answering += 1;
    try {
      // preserve the exact answer owner and transport admission checks
      if (this.live.get(id) !== live || !live.questions.includes(question) || !await connection.answer(questionId, answer, operator)) return false;
      // a positively accepted dismissal is a distinct terminal outcome
      if (analyticsQuestion !== undefined && this.live.get(id) === live && live.generation === generation && live.connection === connection) {
        this.observeAnalyticsQuestion(analyticsQuestion, questionId, typeof answer === 'object' ? 'question-dismissed' : 'question-answered', operator);
      }
      this.closeQuestion(live, questionId);
      return true;
    } finally {
      // a provider closure without accepted answer proof remains unknown
      if (analyticsQuestion !== undefined && --analyticsQuestion.answering === 0 && analyticsQuestion.closed) {
        this.observeAnalyticsQuestion(analyticsQuestion, questionId, 'question-closed');
      }
      settlement?.release();
    }
  }

  // native question sets are one controlled-browser operation, not independent legacy answers
  async answerNative(id: string, questionId: string, answers: Record<string, string>, operator = false, capability?: CodexConductorBrowserAnswer): Promise<boolean> {
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    const live = this.live.get(id);
    const connection = live?.connection;
    const question = live?.questions.find(candidate => candidate.id === questionId);
    const fields = question?.nativeFields;
    // reject partial, foreign or unavailable answer sets before touching the protocol
    if (record?.lifecycle !== 'live' || live === undefined || live.busy || connection === undefined || question === undefined || fields === undefined
      || Object.keys(answers).length !== fields.length || !fields.every(field => Object.hasOwn(answers, field.id) && typeof answers[field.id] === 'string' && answers[field.id]!.length <= 8192 && answers[field.id]!.trim() !== '' && (field.options.length === 0 || field.isOther || field.options.some(option => option.label === answers[field.id])))) return false;
    const protectedRole = record.kind === 'codex' && record.role === 'conductor';
    // the ordinary operator flag cannot answer a protected role question
    if (protectedRole ? connection.answerConductorNative === undefined : !operator || connection.answerNative === undefined) return false;
    const settlement = this.enterMaintenanceSettlement(id);
    // only one already-open authoritative native question may settle while draining
    if (settlement === false) return false;
    try {
      // pin the exact shown question, holder and selected role connection through every acceptance wait
      if (protectedRole) {
        const { holder, placeId, processGeneration } = record;
        const generation = live.generation;
        const current = (): boolean => records.includes(record) && record.lifecycle === 'live' && record.role === 'conductor'
          && record.kind === 'codex' && record.holder === holder && record.placeId === placeId && record.processGeneration === processGeneration
          && this.live.get(id) === live && live.connection === connection && live.generation === generation && !live.busy && live.questions.includes(question);
        // dispatch only with the browser capability bound to the still-live displayed question
        if (!bindCodexConductorBrowserAnswer(capability, { agentId: id, questionId, answers }, placeId, projectIdOf(placeId), current)) return false;
        return await connection.answerConductorNative!(questionId, answers, capability);
      }
      // the authoritative native resolution event, not local submission, closes the question
      return this.live.get(id) === live && live.questions.includes(question) && await connection.answerNative!(questionId, answers, true);
    } finally { settlement?.release(); }
  }

  // a live Agent this console holds a connection to
  private async connected(id: string): Promise<(Live & { connection: StructuredConnection }) | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    return record?.lifecycle === 'live' && live?.connection !== undefined ? live as Live & { connection: StructuredConnection } : undefined;
  }

  // expose one content-free durable native turn frontier
  private async turnMark(id: string): Promise<{ baselineCompletion?: string }> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    // omit a mark for a vanished structured target
    return record === undefined ? {} : { baselineCompletion: structuredTurnMark(record) };
  }

  // publish one owner-observed close without interpreting an unknown disposition
  private observeAnalyticsQuestion(question: AnalyticsOrdinaryQuestion, questionId: string, type: AnalyticsQuestionType, human = false): void {
    // a callback racing a local answer cannot replace its accepted outcome
    if (question.terminal) return;
    question.terminal = true;
    reportAnalytics(this.analyticsSource?.observe, { ...question.target, ...analyticsStamp(), type, questionId, questionGeneration: question.generation, ...(human ? {} : { human: false as const }) });
  }

  // retire exactly the question the live transport closed
  private closeQuestion(live: Live, questionId: string): void {
    const current = live.questions.find(candidate => candidate.id === questionId);
    const observation = current === undefined ? undefined : this.analyticsQuestions.get(current);
    // defer a racing closure until the explicit reply is resolved
    if (observation !== undefined) {
      observation.closed = true;
      // an unsolicited closure proves no answer or cancellation
      if (observation.answering === 0) this.observeAnalyticsQuestion(observation, questionId, 'question-closed');
    }
    const before = live.questions.length;
    live.questions = live.questions.filter(candidate => candidate.id !== questionId);
    // a brief native dialog cannot resurrect an earlier suggestion source
    if (live.questions.length !== before) { live.replySourceGeneration += 1; this.changed(live); }
  }

  // rule out owned activity before checking the retained native thread
  private unownedIdleCandidate(record: StructuredRecord, live: Live, conversationId: string): boolean {
    const allowed = this.options.allowedModels?.(record.kind);
    return record.lifecycle === 'live' && record.turnUncertain === true && live.resyncing === true
      && live.nativeDisplayOnly === true && !live.nativeHolderReconnect && !live.working && !live.compacting
      && live.historyConversationId === conversationId && live.historyGeneration === live.generation
      && live.questions.length === 0 && live.steers.length === 0 && !live.status.has('native-answer-recovery') && live.goal?.status !== 'active'
      && record.calendarActivity === undefined && record.lifecycleCommand === undefined && record.retainedIdleAttempt === undefined && record.ownedNativeTurn === undefined
      && this.retainedIdleEvidence(record, live)?.dispatch?.attempted !== true
      && live.promptIdNext === undefined && live.draft === undefined
      && (allowed === undefined || allowed.some(entry => entry.model === live.model?.model));
  }

  // release only a stale recovery fence on the same idle holder
  private async reconcileUnownedIdle(id: string, proveEmpty: (processGeneration: number) => Promise<(() => boolean) | undefined>): Promise<boolean> {
    const live = this.live.get(id);
    const connection = live?.connection;
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    // terminal confirmation is independent of idle reconciliation and store admission
    if (record !== undefined) this.retryRetainedCalendar(record);
    // skip ordinary observations without reading prompt stores
    if (live?.resyncing !== true || live.busy || connection?.confirmIdle === undefined) return false;
    const conversationId = record?.conversationId;
    const holder = record?.kind === 'omx' ? this.nativeHolderReceipt(record) : undefined;
    // match the adopted native owner and exact display-only history
    if (record === undefined || holder === undefined || conversationId === undefined
      || this.live.get(id) !== live || live.connection !== connection || live.busy || this.checkingUnownedIdle.has(live)
      || !this.unownedIdleCandidate(record, live, conversationId)) return false;
    const generation = live.generation;
    const processGeneration = record.processGeneration;
    const revision = live.revision;
    const turnState = record.turnState;
    const turnRevision = record.turnRevision;
    const turnEventRevision = record.turnEventRevision;
    // coalesce reads without blocking a newly claimed lifecycle operation
    this.checkingUnownedIdle.add(live);
    // check both durable and live boundaries across each asynchronous proof
    const selected = (): boolean => records.includes(record) && this.live.get(id) === live && live.connection === connection
      && live.generation === generation && live.revision === revision && !live.busy
      && record.holder === holder && record.conversationId === conversationId && record.processGeneration === processGeneration
      && record.turnState === turnState && record.turnRevision === turnRevision && record.turnEventRevision === turnEventRevision
      && this.unownedIdleCandidate(record, live, conversationId);
    try {
      const empty = await proveEmpty(processGeneration ?? 0);
      // avoid native reads when the application still owns work
      if (empty === undefined || !selected() || !empty()) return false;
      const idle = await connection.confirmIdle(conversationId);
      // keep the durable uncertainty and publish only the current live observation
      if (idle === undefined || !selected() || !empty() || !idle()) return false;
      this.unownedIdleEvidence.set(live, { conversationId, generation, connection, turnRevision: turnRevision ?? 0, current: idle });
      delete live.retainedNativePrompt;
      live.resyncing = false;
      this.changed(live);
      return true;
    } catch {
      // unreadable proof sources cannot establish idle
      return false;
    } finally {
      this.checkingUnownedIdle.delete(live);
    }
  }

  /**
   * The structured Agents' Transport for the queue policy: a prompt is delivered as a Turn, and
   * the Turn is read from the events its protocol client reported. A busy Agent leaves the prompt
   * queued; an outright refusal holds the queue, which becomes Notes. Nothing here is held by a
   * reset or recovered after a restart.
   */
  readonly turns: StructuredTurnTransport = {
    owns: async id => await this.has(id),
    // native admission and replacement stamping reserve the same owner without waiting on each other
    reserveOwnerReplacement: async id => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      if (record === undefined) return () => {};
      const live = this.live.get(id);
      if (this.replacementReservations.has(id) || live?.busy || guardedRetainedOwner(record, live)) return undefined;
      const reservation = Symbol(id);
      this.replacementReservations.set(id, reservation);
      // a duplicate release cannot erase another operation's reservation
      return () => { if (this.replacementReservations.get(id) === reservation) this.replacementReservations.delete(id); };
    },
    // bind a dispatch to the exact physical owner and selected conversation across reconnects
    originalDeliveryOwner: async id => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      if (record === undefined) return undefined;
      const selection = this.pendingDeliverySelections.get(record);
      // a failed same-owner selection write can retry without borrowing the previous epoch
      if (selection !== undefined) await this.persistDeliverySelection(record, selection);
      return record.lifecycle === 'live' && this.live.get(id)?.connection !== undefined ? this.originalDeliveryOwner(record) : undefined;
    },
    // compare only the durable current selection without changing its publication state
    deliverySelectionStamp: async id => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      return record?.lifecycle === 'live' && this.live.get(id)?.connection !== undefined ? this.deliverySelectionStamp(record) : undefined;
    },
    // only a witnessed exit belongs to an original owner after its connection is gone
    attestTerminalOwner: async (id, owner, type) => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id);
      return type === 'exited' && record?.lifecycle === 'exited' && live?.turn?.type === 'exited'
        && (live.witnessedExitOwner?.original === owner || live.witnessedExitOwner?.recovery === owner);
    },
    // protect the exact queued request or every candidate under an unreadable marker
    guardedAttempt: async (id, promptId) => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const attempt = record?.retainedIdleAttempt;
      const activity = record?.calendarActivity;
      const owned = record?.ownedNativeTurn;
      const live = this.live.get(id);
      const native = live?.retainedNativePrompt;
      return record !== undefined && (attempt !== undefined
        && (promptId === undefined || !exactRetainedIdleAttempt(record, attempt) || attempt.activityId === promptId)
        || activity?.retainedRecovery === true && (promptId === undefined || activity.activityId === promptId)
        || owned !== undefined && owned !== live?.acknowledgedOutcome && (promptId === undefined || !exactOwnedNativeTurn(record, owned) || owned.promptId === promptId)
        || record.turnState === 'working' && native?.managed === true && (promptId === undefined || native.promptId === promptId));
    },
    // finish only an exact adopted send without another native write
    acceptedGuardedPrompt: async id => await this.readAcceptedGuardedPrompt(id),
    // restore only the exact row whose native write was independently ruled out
    restoreUnsentGuardedPrompt: async (id, restore) => await this.restoreUnsentGuardedPrompt(id, restore),
    // consume only an owner-confirmed queue receipt
    acknowledgeConsumed: async (id, promptId) => await this.acknowledgeRetainedIdleConsumption(id, promptId),
    // find the exact durable prompt for a controller that lost its prior phase
    pendingOwnedTerminal: async id => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const turn = record?.ownedNativeTurn;
      return record !== undefined && turn !== this.live.get(id)?.acknowledgedOutcome && exactOwnedNativeTurn(record, turn) ? turn.promptId : undefined;
    },
    // consume the outcome guard only after the application's exact durable receipt
    acknowledgeOwnedTerminal: async (id, promptId) => await this.acknowledgeOwnedNativeTerminal(id, promptId),
    // expose exact terminal evidence without changing holder control or preview state
    ownedTerminal: async (id, promptId) => await this.readOwnedNativeTerminal(id, promptId),
    // share reconciliation between startup adoption and explicit reconnect
    reconcileUnownedIdle: async (id, proveEmpty) => await this.reconcileUnownedIdle(id, proveEmpty),
    target: async id => {
      const agent = (await this.agents()).find(candidate => candidate.id === id);
      return agent === undefined ? undefined : { agent };
    },
    gate: async () => 'none',
    held: () => false,
    mark: async agent => await this.turnMark(agent.id),
    // route explicit queued resets separately from model delivery
    deliver: async (id, prompt, attachments, options) => {
      const target = (await this.load()).find(candidate => candidate.id === id);
      // queued clear is a reset boundary rather than a model turn
      if (options.operatorAction === 'clear') {
        // refuse altered actions and target changes rather than resetting another kind
        if (target === undefined || !codexFamily(target.kind) || prompt !== '/clear' || attachments.length > 0 || options.sender?.from !== undefined || options.sender?.label !== undefined) return { status: 'held' };
        // leave a queued clear pending while the original holder still owns an unresolved send
        if (guardedRetainedOwner(target, this.live.get(id)) || this.replacementReservations.has(id)) return { status: 'busy' };
        const revision = await this.nativeCommandRevision(id);
        // wait for a live selected owner before attempting the idle-only reset
        if (revision === undefined) return { status: 'busy' };
        let outcome: 'ok' | StructuredRefusal;
        let refusal: string | undefined;
        try {
          const gate = this.options.maintenance;
          // a frozen queued reset keeps its exact dispatch lease through nested owner replacement
          if (gate !== undefined && options.maintenanceDispatch !== undefined && options.queuedPromptId !== undefined) {
            const admitted = await gate.withDispatchAdmission(options.maintenanceDispatch, { scope: promptScope(id), promptId: options.queuedPromptId }, async () => await this.newConversation(id, revision, undefined, true));
            outcome = admitted.ok ? admitted.value : 'busy';
          } else outcome = await this.newConversation(id, revision, undefined, true);
        } catch (error) {
          // retain only reviewed content-free stage codes rather than private native error text
          if (error instanceof NativeStructuredLaunchError) refusal = error.reason;
          else if (error instanceof NativeQuestionAdmissionError && error.reason === 'omx_hook_trust_required') refusal = error.reason;
          outcome = 'refused';
        }
        // consume only confirmed resets and hold failures ahead of later prompts
        if (outcome === 'ok') return { status: 'submitted', instant: true, reset: true, prompt };
        const live = this.live.get(id);
        // deferred failures must halt visibly rather than retrying a failed launch forever
        if (outcome !== 'busy' && live !== undefined) {
          const detail = refusal === undefined ? 'The reset was refused.'
            : refusal === 'native_admission_probe_unavailable' ? 'Native compatibility discovery is unavailable (native_admission_probe_unavailable).'
              : refusal === 'omx_hook_trust_required' ? 'Native hook trust review is required (omx_hook_trust_required).'
                : `Native launch was refused (${refusal}).`;
          this.notice(live, `Queued /clear could not start a fresh conversation. ${detail} Later queued work has not been sent.`, 'warning');
        }
        return { status: outcome === 'busy' ? 'busy' : 'held' };
      }
      // plain delivery paths cannot run operator controls or smuggle them via attachments
      if (target !== undefined && codexFamily(target.kind) && await this.nativeOperatorControl(id, prompt)) return { status: 'refused' };
      let workspace: string | undefined;
      let hostWorkspace: string | undefined;
      // preserve attachments instead of silently delivering text alone
      if (attachments.length > 0) {
        const record = (await this.load()).find(candidate => candidate.id === id);
        // only kinds that support staged file references may accept attachments
        if (record === undefined || structuredAdapterFor(record.kind)?.attachments !== true) return { status: 'refused' };
        workspace = record.home;
        // a host Scratch directory may not share the container's filesystem
        if (codexFamily(record.kind) && legacyHolder(record.holder)?.host === true && projectIdOf(record.placeId) === scratchProjectId) {
          const shared = this.options.attachmentStaging;
          // never send a reference whose host path cannot be resolved
          if (shared?.hostWorkspace === undefined || !isAbsolute(shared.hostWorkspace)) return { status: 'refused' };
          workspace = shared.workspace;
          hostWorkspace = shared.hostWorkspace;
        }
      }
      const staged = workspace === undefined ? [] : await stagePromptAttachments(workspace, attachments);
      // leave the queued prompt intact if staging failed
      if (staged === undefined) return { status: 'refused' };
      // reference the agent's namespace, but clean up using the local staging directory
      const sent = withAttachedFiles(prompt, staged.map(path => `@${hostWorkspace === undefined ? path : join(hostWorkspace, path)}`));
      let keepStagedInputs = false;
      let selectionStamp: string | undefined;
      const captureSelectionStamp = options.queuedPromptId !== undefined && (options.sender?.from !== undefined || options.launchOwnership !== undefined)
        ? (stamp: string): void => { selectionStamp = stamp; } : undefined;
      const delivery = await this.deliver(id, sent, { queued: options.waited === true, ...(options.queuedPromptId === undefined ? {} : { activityId: options.queuedPromptId }),
        ...(options.sender?.label === undefined ? {} : { label: options.sender.label }), ...(options.operatorPrompt === undefined ? {} : { operatorPrompt: options.operatorPrompt }), analyticsActor: options.analyticsActor,
        captureSelectionStamp, reserveGuardedHistory: options.reserveGuardedHistory, releaseUnsentGuardedHistory: options.releaseUnsentGuardedHistory, launchOwnership: options.launchOwnership,
        // a possible native start can still be reading these staged files
        preserveStaging: () => { keepStagedInputs = true; } });
      // abandoned batches must not survive a refused delivery
      if (!keepStagedInputs && workspace !== undefined && (delivery === undefined || delivery === 'busy' || delivery === 'refused')) await removeStagedAttachments(workspace, staged);
      if (delivery === undefined) return { status: 'refused' };
      if (delivery === 'busy') return { status: 'busy' };
      return delivery === 'refused' ? { status: 'held' } : { status: 'submitted', instant: delivery === 'handled', prompt: sent,
        ...(selectionStamp === undefined ? {} : { selectionStamp }) };
    },
    observe: async agent => {
      const live = this.live.get(agent.id);
      // a successor cannot complete work still awaiting recovery
      if (live?.nativeDisplayOnly === true && live.resyncing === true) return undefined;
      return live?.working === true ? { type: 'started', mark: await this.turnMark(agent.id) } : live?.turn;
    },
    // work the queue adopted while a reattached Agent resynced ended without a Turn: release it
    externalReset: async id => { const live = this.live.get(id); return live !== undefined && !live.working && live.resyncing !== true; },
    // after a console restart, the answer to a prompt whose Turn settled once the console reattached
    recoverAnswer: async (id, entries) => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id);
      // only a live turn can supply recovered text
      if (live === undefined) return 'settled';
      if (live.resyncing === true) return 'pending';
      const turn = live.turn;
      const entry = turn?.type === 'settled' ? entries.find(candidate => candidate.answer === undefined && candidate.text === live.prompt) : undefined;
      // no answer has matched the current settled turn
      if (entry === undefined || turn?.type !== 'settled') return 'settled';
      const answer = { entryId: entry.id, text: turn.message, correlation: 'heuristic' as const };
      // only an automation sender needs a notification hint
      if (entry.from === undefined && entry.label === undefined) return answer;
      const frontier = record === undefined ? undefined : structuredTurnMark(record);
      const selection = record?.deliverySelectionRevision;
      const generation = live.generation;
      // retire the hint even if working and settled both arrived between polls
      return { ...answer, quietCurrent: () => record !== undefined && this.live.get(id) === live
        && live.turn === turn && live.generation === generation && !live.working && live.resyncing !== true
        && record.deliverySelectionRevision === selection && structuredTurnMark(record) === frontier };
    },
    clearDraft: async () => true,
    answer: async (id, questionId, answer, operator) => await this.answer(id, questionId, answer, operator),
    // a working Agent's latest answer may be partial, so none is given until its Turn ends
    latestAnswer: async id => {
      const live = this.live.get(id);
      // unresolved native replay cannot certify a completed answer
      if (live === undefined || live.working || live.resyncing === true) return undefined;
      // retained display history needs protocol-proven final prose
      if (live.nativeDisplayOnly === true) {
        const answer = live.previewAnswer;
        return answer?.generation === live.generation && answer.conversationId === live.historyConversationId ? answer.text : undefined;
      }
      return live.transcript.filter((item): item is Extract<TranscriptItem, { kind: 'message' }> => item.kind === 'message' && item.role === 'assistant').at(-1)?.text;
    },
    recentLines: async (id, rows) => {
      if (!await this.has(id)) return undefined;
      const lines = (this.live.get(id)?.transcript ?? []).flatMap(item => transcriptText(item)?.split('\n') ?? []);
      return { text: lines.slice(-rows).join('\n'), older: lines.length > rows };
    },
    previewOutput: async (id, rows, expectedIdentity) => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id);
      const agent = record === undefined ? undefined : this.projectAgent(record);
      // hide transcript state until this exact process's native history proves the current conversation
      if (record?.conversationId === undefined || live === undefined || live.resyncing === true || live.historyConversationId !== record.conversationId || live.historyGeneration !== live.generation || expectedIdentity !== undefined && (agent === undefined || screensaverRuntimeIdentity(agent, 'output') !== expectedIdentity)) return undefined;
      return structuredPreview(live, rows);
    },
    previewAnswer: async (id, expectedIdentity) => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id);
      const agent = record === undefined ? undefined : this.projectAgent(record);
      // hide answers until this exact process's native history proves the current conversation
      if (record?.conversationId === undefined || live === undefined || live.working || live.resyncing === true || live.historyConversationId !== record.conversationId || live.historyGeneration !== live.generation || expectedIdentity !== undefined && (agent === undefined || screensaverRuntimeIdentity(agent, 'response') !== expectedIdentity)) return undefined;
      const completed = live.previewAnswer;
      // prefer the protocol's canonical completed answer for this conversation
      if (completed?.conversationId === record.conversationId && completed.generation === live.generation && completed.text.trim() !== '') return completed.text;
      return undefined;
    },
    steer: async (id, prompt, mayDispatch) => await this.steer(id, prompt, mayDispatch),
    interrupt: async (id, returned, mayDispatch) => await this.interrupt(id, returned, mayDispatch),
    close: async id => await this.close(id),
    // operator closes atomically fence either idle work or one exact disconnected holder
    closeOperator: async (id, recoveryProcessKey) => await this.close(id, { operator: true, ...(recoveryProcessKey === undefined ? {} : { recoveryProcessKey }) }),
    // ordinary replacements keep the exact displayed inactive generation fenced
    closeReplacement: async (id, expected) => expected !== undefined && typeof expected.recoveryProcessKey === 'string' && await this.close(id, { replacement: expected }),
    // managed reconciliation uses only its already-held settlement
    closeScheduledRun: async id => await this.closeScheduledRun(id),
    // a replaced generation cannot inherit managed launch teardown
    closeLaunched: async (id, expectedGeneration, scheduled) => scheduled
      ? await this.closeScheduledRun(id, expectedGeneration) : await this.close(id, { expectedGeneration })
  };

  // bind native controls to the selected live owner, not the changing transcript
  private nativeRevision(record: StructuredRecord | undefined, live: Live | undefined): string | undefined {
    if (record === undefined || guardedRetainedOwner(record, live) || !codexFamily(record.kind) || record.lifecycle !== 'live' || record.conversationId === undefined || live?.connection === undefined || live.resyncing) return undefined;
    return tokenHash(JSON.stringify([record.id, record.kind, record.processGeneration ?? 0, live.generation, legacyHolder(record.holder)?.pid, legacyHolder(record.holder)?.startTime, legacyHolder(record.holder)?.nativeProof?.processProofId, record.conversationId, live.nativeCatalogNonce, live.nativeSelectionRevision, live.model, live.pendingModel, live.serviceTier, live.pendingServiceTier, live.pendingReasoningSummary, live.observedReasoningSummary, live.collaborationMode, live.pendingCollaborationMode, live.nativeCapabilities]));
  }

  /** Return a selection revision, not a permission or a transcript revision. */
  async nativeCommandRevision(id: string): Promise<string | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    return this.nativeRevision(record, this.live.get(id));
  }

  /** Reset the idle selected owner and optionally report its exact before/after identity. */
  async newConversation(id: string, expectedRevision?: string, settled?: (receipt: StructuredConversationResetReceipt) => void, retainLaunchRefusal = false): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ record, live, connection }) => {
      const before = this.projectAgent(record);
      const protectedOwner = codexConductorRole(record.kind, record.role);
      const stockOwner = legacyHolder(record.holder)?.stockOmx !== undefined;
      // codex conductor replaces the exact retired writer but retains its role and history
      if (protectedOwner) {
        if (await this.relaunch(record, live, undefined, { freshConversation: true, retainLaunchRefusal, ...(live.model === undefined ? {} : { model: live.model }) }) !== true || record.lifecycle !== 'live') return false;
      } else if (stockOwner) {
        // stock OMX uses one conversation per wrapper; New allocates a distinct owner root
        // a receipt requires the same admitted replacement to have reached its live state
        if (await this.relaunch(record, live, undefined, { freshConversation: true, retainLaunchRefusal, ...(live.model === undefined ? {} : { model: live.model }) }) !== true || record.lifecycle !== 'live') return false;
      } else {
        // in-process adapters retain their existing reset and model enforcement contract
        if (!await this.revokeDeliverySelection(record, live, connection) || !await connection.newConversation()) return false;
        await this.holdToAllowedModels(record, live);
      }
      const after = this.projectAgent(record);
      // publish only a changed conversation on the exact successfully selected process
      if (record.lifecycle === 'live' && before.conversationId !== undefined && after.conversationId !== undefined
          && before.conversationId !== after.conversationId && before.recoveryProcessKey !== undefined && after.recoveryProcessKey !== undefined) {
        settled?.({ agentId: id, mode: protectedOwner ? 'codex-conductor-owner-replacement' : stockOwner ? 'stock-owner-replacement' : 'in-process',
          before: { conversationId: before.conversationId, processKey: before.recoveryProcessKey },
          after: { conversationId: after.conversationId, processKey: after.recoveryProcessKey } });
      }
      return record.lifecycle === 'live';
    }, expectedRevision);
  }

  /**
   * Switch to one of the kind's Conversations while idle, restoring its model if allowed: in place,
   * or for a kind that cannot, by restarting its process on it on the model it was on, keeping the
   * Agent's id and queue. A restart that fails leaves the Agent Exited, and the switch refused.
   */
  async switchConversation(id: string, conversationId: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ record, live, connection }) => {
      // never locate a role thread in the ordinary adapter's profile
      if (codexConductorRole(record.kind, record.role)) return await this.relaunch(record, live, conversationId,
        { ...(live.model === undefined ? {} : { model: live.model }) }) === true && record.lifecycle === 'live';
      const reference = await structuredAdapterFor(record.kind)?.conversations.locate(conversationId, record.home, this.conversationEnvironment(record.kind));
      if (reference === undefined) return false;
      // a different stock conversation has a different durable owner root
      if (legacyHolder(record.holder)?.stockOmx !== undefined) return await this.relaunch(record, live, conversationId, { located: true, ...(live.model === undefined ? {} : { model: live.model }) }) === true && record.lifecycle === 'live';
      if (connection.switchConversation === undefined) return await this.relaunch(record, live, conversationId, { located: true, ...(live.model === undefined ? {} : { model: live.model }) }) === true && record.lifecycle === 'live';
      if (!await this.revokeDeliverySelection(record, live, connection) || !await connection.switchConversation(reference)) return false;
      await this.holdToAllowedModels(record, live);
      return record.lifecycle === 'live';
    });
  }

  /** Fork only the exact settled native conversation and require a new selected id. */
  async forkConversation(id: string, expectedRevision?: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ record, live, connection }) => {
      const original = record.conversationId;
      // role ownership is not a worker-fork authorization
      if (codexConductorRole(record.kind, record.role)) return false;
      // stock fork creates a second agent, keeping the exact settled source writer selected
      const holder = legacyHolder(record.holder);
      if (holder?.stockOmx !== undefined) {
        const boundary = await connection.stockOmxForkBoundary?.();
        const place = await this.place(record.placeId);
        if (original === undefined || boundary?.sourceThreadId !== original || place === undefined || this.processes.forkStockOmx === undefined) return false;
        const child = await this.processes.forkStockOmx(holder, boundary, place);
        // creator retirement cannot authorize an altered source or select the same conversation
        if (child === undefined || child === original || record.holder !== holder || record.conversationId !== original || record.lifecycle !== 'live') return false;
        const childAgent = await this.launch(place, 'omx', { resume: child, ...(record.security === undefined ? {} : { security: record.security }), sandboxed: record.sandboxed });
        // a failed child must never appear as a successful replacement of the still-live source
        const selected = childAgent === undefined ? undefined : (await this.load()).find(candidate => candidate.id === childAgent);
        return selected?.lifecycle === 'live' && selected.conversationId === child && record.holder === holder && record.conversationId === original;
      }
      return original !== undefined && connection.forkConversation !== undefined
        && await this.revokeDeliverySelection(record, live, connection) && await connection.forkConversation() === true
        && record.conversationId !== undefined && record.conversationId !== original;
    }, expectedRevision);
  }

  /** Name the current Conversation while the Agent is idle. */
  async rename(id: string, name: string, expectedRevision?: string, expectedConversation?: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ record, connection }) => {
      // recovery cannot retarget a name captured for the previous selection
      if (expectedConversation !== undefined && record.conversationId !== expectedConversation) return false;
      return await connection.renameConversation(name);
    }, expectedRevision);
  }

  /**
   * Compact the Conversation while the Agent is idle (its kind marks the transcript); a refusal
   * carries the Agent's reason. Prompts wait in the queue meanwhile. `state` is read only
   * once the Agent is held, so it is as current as it can be.
   */
  async compact(id: string, { instructions, state, expectedRevision }: { instructions?: string; state?: () => Promise<string>; expectedRevision?: string } = {}): Promise<'ok' | Exclude<StructuredRefusal, 'refused'> | { refused: string }> {
    let reason = 'The agent did not compact.';
    const outcome = await this.whileIdle(id, async ({ live, connection }) => {
      // not a Turn, so the Agent is not working, but prompts wait on it all the same
      live.compacting = true;
      this.changed(live);
      try {
        // a summary without the console's state is still worth having
        const known = await state?.().catch((error: unknown) => { console.error('[structured] the state for a compaction could not be read:', error); return undefined; });
        const request: CompactRequest = { ...(instructions === undefined ? {} : { instructions }), ...(known === undefined ? {} : { state: known }) };
        const refusal = await connection.compact(request);
        if (refusal !== undefined) reason = refusal;
        return refusal === undefined;
      } finally { live.compacting = false; }
    }, expectedRevision);
    // queued prompts held back meanwhile can go now
    this.changed();
    return outcome === 'refused' ? { refused: reason } : outcome;
  }

  /** How many tokens the Agent's context holds now, when its kind says; unknown again right after a compaction. */
  contextTokens(id: string): number | undefined { return this.live.get(id)?.usage?.contextTokens; }

  /** The Allowed models the Agent can reach, in the operator's order, and the one it is on. */
  async models(id: string): Promise<{ models: ModelInfo[]; current?: ModelSetting } | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    if (record === undefined || live?.connection === undefined || record.lifecycle !== 'live') return undefined;
    // an empty list may be a failed read, so it is read again next time
    const reachable = live.models ?? await live.connection.models();
    if (reachable.length > 0) live.models = reachable;
    return { models: this.anyListed(record.kind) ? reachable : this.allowed(record.kind).flatMap(entry => reachable.find(model => model.id === entry.model) ?? []), ...(live.model === undefined ? {} : { current: live.model }) };
  }

  /** Publish service tiers only from this exact live model catalog. */
  async serviceTierCommands(id: string): Promise<NativeCommandRow[]> {
    const live = this.live.get(id);
    if (live?.nativeCapabilities?.modelList !== true) return [];
    // never publish tier choices obtained across a selection change
    const revision = await this.nativeCommandRevision(id);
    if (revision === undefined) return [];
    const listed = await this.models(id).catch(() => undefined);
    if (this.live.get(id) !== live || await this.nativeCommandRevision(id) !== revision) return [];
    return nativeServiceTierCatalog(listed?.models ?? [], live.pendingModel === undefined ? live.model?.model : undefined, live.nativeCapabilities, revision);
  }

  /** Keep native operator controls out of non-operator prompt delivery paths. */
  async nativeOperatorControl(id: string, prompt: string): Promise<boolean> {
    if (nativeOperatorCommand(prompt) !== undefined) return true;
    // dynamic commands are looked up only for a slash-prefixed draft
    if (!prompt.trimStart().startsWith('/')) return false;
    return nativeOperatorCommand(prompt, (await this.serviceTierCommands(id)).map(row => row.value)) !== undefined;
  }

  /** Stage the exact selected service tier without changing current native state. */
  async setServiceTier(id: string, tierId: string, expectedRevision?: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ live, connection }) => live.pendingModel === undefined && await connection.setServiceTier?.(tierId) === true, expectedRevision);
  }

  // stage only the selected holder's next-turn presentation preference
  async setReasoningSummary(id: string, value: NativeReasoningSummary, expectedRevision: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ live, connection }) => live.nativeCapabilities?.stockConfigSummaryStage === true && await connection.setReasoningSummary?.(value) === true, expectedRevision);
  }

  // retain one exact live connection/thread while reading a typed native contract
  private async selectedNativeRead<T>(id: string, read: (connection: StructuredConnection) => Promise<T | undefined>): Promise<{ value: T; revision: string } | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    const connection = live?.connection;
    // no caller-selected native thread can enter this boundary
    if (record === undefined || live === undefined || connection === undefined || this.nativeRevision(record, live) === undefined) return undefined;
    const conversation = record.conversationId;
    const generation = live.generation;
    const processGeneration = record.processGeneration;
    const value = await read(connection).catch(() => undefined);
    const current = (await this.load()).find(candidate => candidate.id === id);
    const revision = this.nativeRevision(current, live);
    // actual capability observation may refresh the revision, but never the selected owner
    if (value === undefined || current !== record || record.conversationId !== conversation
        || record.processGeneration !== processGeneration || this.live.get(id) !== live
        || live.generation !== generation || live.connection !== connection || revision === undefined) return undefined;
    return { value, revision };
  }

  // read the actual stable or experimental catalog and the staged/effective mode separately
  async nativeCollaborationModes(id: string) {
    const result = await this.selectedNativeRead(id, async connection => await connection.collaborationModes?.());
    const live = this.live.get(id);
    // a missing native response never establishes a catalog
    if (result === undefined || live === undefined) return undefined;
    return { catalog: result.value, revision: result.revision, current: live.collaborationMode, pending: live.pendingCollaborationMode };
  }

  // stage an exact native mode without bypassing the configured RAC model policy
  async stageNativeCollaborationMode(id: string, name: string, expectedRevision: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ record, live, connection }) => {
      // another staged model choice cannot silently be overridden by mode precedence
      if (live.pendingModel !== undefined || live.nativeCapabilities?.turnStartCollaborationMode !== true
          || connection.collaborationModes === undefined || connection.setCollaborationMode === undefined) return false;
      const conversationId = record.conversationId;
      const generation = live.generation;
      const processGeneration = record.processGeneration;
      const catalog = await connection.collaborationModes();
      const matches = catalog?.presets.filter(preset => preset.name === name);
      // a unique actual native preset, not a prose mode or an invented model, owns the transition
      if ((catalog?.collaborationMode !== 'stable' && catalog?.collaborationMode !== 'experimental') || matches?.length !== 1 || this.live.get(id) !== live
          || live.connection !== connection || record.lifecycle !== 'live'
          || record.conversationId !== conversationId || record.processGeneration !== processGeneration
          || live.generation !== generation || live.working || live.questions.length > 0
          || live.pendingModel !== undefined) return false;
      const preset = matches[0]!;
      const allowed = this.allowed(record.kind);
      // native mode settings must respect the same operator model restrictions
      if (preset.model !== undefined && allowed.length > 0 && !allowed.some(entry => entry.model === preset.model)) return false;
      return await connection.setCollaborationMode(name);
    }, expectedRevision);
  }

  // expose the scoped local memory summary only to the explicit operator read
  async nativeMemoryState(id: string) {
    return await this.selectedNativeRead(id, async connection => await connection.memoryState?.());
  }

  // expose scoped topology eligibility without publishing creator/account identities
  async nativeTopology(id: string) {
    const result = await this.selectedNativeRead(id, async connection => await connection.topology?.());
    // report only the exact observed eligibility and selection generation
    if (result === undefined) return undefined;
    const { conversationId, generation, canInspect, canSelectForDisplay, canBecomeWritable, canAcceptDirectInput, canCloseSideChat } = result.value;
    return { revision: result.revision, value: { conversationId, generation, canInspect, canSelectForDisplay, canBecomeWritable, canAcceptDirectInput, canCloseSideChat } };
  }

  // read IDE context metadata without automatically injecting untrusted selections
  async nativeIdeContext(id: string) {
    return await this.selectedNativeRead(id, async connection => await connection.ideContext?.());
  }

  // expose the loaded local counts, never a claim of cross-process authority
  async nativeSharedScope(id: string) {
    const result = await this.selectedNativeRead(id, async connection => await connection.sharedScope?.());
    // redact private profile/account/runtime correlation identifiers at the operator boundary
    if (result === undefined) return undefined;
    const { conversationId, localLoadedThreadCount, localActiveThreadCount, complete, canMutateSharedProfile, canMutateSharedAccount, canMutateSharedRuntime } = result.value;
    return { revision: result.revision, value: { conversationId, localLoadedThreadCount, localActiveThreadCount, complete, canMutateSharedProfile, canMutateSharedAccount, canMutateSharedRuntime } };
  }

  // enumerate only actual managed terminal incarnations for the selected native thread
  async nativeBackgroundTerminals(id: string) {
    return await this.selectedNativeRead(id, async connection => await connection.backgroundTerminals?.());
  }

  // create a single explicit stop preview without dispatching termination
  async previewNativeBackgroundTerminalStop(id: string, request: Readonly<{ all: boolean; terminals: readonly NativeBackgroundTerminalIdentity[] }>, expectedRevision: string) {
    let preview: NativeBackgroundTerminalStopPreview | undefined;
    let revision: string | undefined;
    const outcome = await this.whileIdle(id, async ({ record, live, connection }) => {
      const conversationId = record.conversationId;
      const generation = live.generation;
      // previous previews cannot authorize a different affected set
      delete live.nativeTerminalPreview;
      if (conversationId === undefined || live.nativeCapabilities?.backgroundTerminalStopPreview !== true || connection.previewBackgroundTerminalStop === undefined) return false;
      const result = await connection.previewBackgroundTerminalStop(request);
      const selectedRevision = this.nativeRevision(record, live);
      // exact current native result and a bounded expiry are required before offering confirmation
      if (result === undefined || !result.canCommit || result.conversationId !== conversationId
        || !Number.isSafeInteger(result.expiresInMs) || result.expiresInMs <= 0
        || selectedRevision === undefined || this.live.get(id) !== live || live.connection !== connection
        || live.generation !== generation || record.conversationId !== conversationId || record.lifecycle !== 'live' || live.working) return false;
      live.nativeTerminalPreview = {
        operationId: result.operationId, revision: selectedRevision, conversationId, generation,
        expiresAt: Date.now() + result.expiresInMs,
      };
      preview = result;
      revision = selectedRevision;
      return true;
    }, expectedRevision);
    return { outcome, ...(preview === undefined ? {} : { preview }), ...(revision === undefined ? {} : { revision }) };
  }

  // consume one exact explicitly confirmed preview before the native stop can have an effect
  async commitNativeBackgroundTerminalStop(id: string, operationId: string, expectedRevision: string) {
    let receipt: NativeBackgroundTerminalStopReceipt | undefined;
    const outcome = await this.whileIdle(id, async ({ record, live, connection }) => {
      const preview = live.nativeTerminalPreview;
      // no caller-provided operation identifier or stale scope can select an unreviewed affected set
      if (preview === undefined || preview.operationId !== operationId || preview.revision !== expectedRevision
        || preview.conversationId !== record.conversationId || preview.generation !== live.generation
        || Date.now() >= preview.expiresAt || live.nativeCapabilities?.backgroundTerminalStopCommit !== true || connection.commitBackgroundTerminalStop === undefined) return false;
      delete live.nativeTerminalPreview;
      const result = await connection.commitBackgroundTerminalStop(operationId, true);
      // partial outcomes stay explicit; never convert an uncertain dispatch into a complete stop
      if (result === undefined || result.conversationId !== preview.conversationId || result.operationId !== operationId
        || this.live.get(id) !== live || live.connection !== connection || live.generation !== preview.generation
        || record.conversationId !== preview.conversationId || record.lifecycle !== 'live') return false;
      receipt = result;
      return true;
    }, expectedRevision);
    return { outcome, ...(receipt === undefined ? {} : { receipt }) };
  }

  // compare and set the exact selected thread while the RAC owner is idle
  async setNativeMemoryMode(id: string, expected: 'enabled' | 'disabled', mode: 'enabled' | 'disabled', expectedRevision: string) {
    let receipt: NativeThreadMemoryModeReceipt | undefined;
    const outcome = await this.whileIdle(id, async ({ record, live, connection }) => {
      // stable capability and exact thread read-back are required before publication
      if (live.nativeCapabilities?.threadMemoryModeSet !== true || connection.setMemoryMode === undefined) return false;
      const conversationId = record.conversationId;
      const generation = live.generation;
      const result = await connection.setMemoryMode(expected, mode);
      // refuse stale or incomplete receipts instead of assuming the mutation settled
      if (result === undefined || result.conversationId !== conversationId || record.conversationId !== conversationId
          || result.previousMode !== expected || result.resultingMode !== mode || record.lifecycle !== 'live'
          || this.live.get(id) !== live || live.connection !== connection || live.generation !== generation) return false;
      receipt = result;
      return true;
    }, expectedRevision);
    return { outcome, ...(receipt === undefined ? {} : { receipt }) };
  }

  // recap is an explicit model-bearing operation on the settled selected thread
  async nativeRecap(id: string, expectedRevision: string) {
    let recap: NativeThreadRecap | undefined;
    const outcome = await this.whileIdle(id, async ({ record, live, connection }) => {
      // no capability probe or automatic prompt may invoke recap
      if (live.nativeCapabilities?.threadRecap !== true || connection.recap === undefined) return false;
      const conversationId = record.conversationId;
      const generation = live.generation;
      const result = await connection.recap();
      // only the exact source with a verified cleanup receipt can become operator output
      if (result?.cleanedUp !== true || result.conversationId !== conversationId || record.conversationId !== conversationId
          || record.lifecycle !== 'live' || this.live.get(id) !== live || live.connection !== connection
          || live.generation !== generation) return false;
      recap = result;
      return true;
    }, expectedRevision);
    return { outcome, ...(recap === undefined ? {} : { recap }) };
  }

  /** Publish read-only operator command output to the existing transcript. */
  async commandNotice(id: string, message: string, expectedRevision?: string): Promise<boolean> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    // refuse notices from a previous selection
    if (record?.lifecycle !== 'live' || live?.connection === undefined || expectedRevision !== undefined && this.nativeRevision(record, live) !== expectedRevision) return false;
    this.notice(live, message);
    this.changed(live);
    return true;
  }

  /** Display one exact connection's bounded, redacted native metadata read. */
  async readNativeCommand(id: string, kind: NativeReadKind, expectedRevision?: string): Promise<boolean> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    // use one owner snapshot before issuing the typed read
    if (record === undefined || record.lifecycle !== 'live' || !codexFamily(record.kind) || live?.connection?.readNative === undefined || expectedRevision !== undefined && this.nativeRevision(record, live) !== expectedRevision) return false;
    const generation = live.generation;
    const connection = live.connection;
    const result = await connection.readNative!(kind).catch(() => undefined);
    // do not carry a read across process generation or onto a replacement Agent
    if (this.live.get(id) !== live || live.generation !== generation || live.connection !== connection || record.lifecycle !== 'live' || expectedRevision !== undefined && this.nativeRevision(record, live) !== expectedRevision || result?.kind !== kind) return false;
    // bounded line-only notices contain no arbitrary native payloads
    if (result.lines.length > 256 || result.lines.some(line => typeof line !== 'string' || line.length > 512 || /[\u0000-\u001f\u007f]/u.test(line))) return false;
    this.notice(live, result.lines.join('\n') || 'No matching native metadata was reported.');
    this.changed(live);
    return true;
  }

  // expose an opaque display selector, never a native thread id or writable transition
  private childDisplay(revision: string, child: NativeChildViewCandidate) {
    return {
      key: tokenHash(JSON.stringify([revision, child.id, child.createdAt, child.role, child.nickname])),
      label: child.nickname ?? child.role ?? 'Native child',
      ...(child.role === undefined ? {} : { role: child.role }),
      status: child.status,
      canInspect: true as const,
      canSelectForDisplay: true as const,
      canBecomeWritable: false as const,
      canAcceptDirectInput: false as const
    };
  }

  // a native child selected by another RAC record remains owned through that record
  private childSelectedElsewhere(records: readonly StructuredRecord[], parentRecordId: string, childId: string): boolean {
    return records.some(candidate => candidate.id !== parentRecordId && candidate.conversationId === childId);
  }

  /** List exact direct native children, without changing the root's writable selection. */
  async nativeChildViews(id: string) {
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    const live = this.live.get(id);
    const revision = this.nativeRevision(record, live);
    const connection = live?.connection;
    // an absent complete inventory is not an empty child list
    if (revision === undefined || live?.nativeCapabilities?.nativeChildrenRead !== true || connection?.listNativeChildren === undefined) return undefined;
    const children = await connection.listNativeChildren().catch(() => undefined);
    const current = await this.load();
    if (children === undefined || !current.includes(record!) || live.connection !== connection || this.live.get(id) !== live || this.nativeRevision(record, live) !== revision) return undefined;
    const displays = children.filter(child => !this.childSelectedElsewhere(current, id, child.id)).map(child => this.childDisplay(revision, child));
    // duplicate display selectors cannot identify a unique child
    if (new Set(displays.map(child => child.key)).size !== displays.length) return undefined;
    return displays;
  }

  /** Read one current child as a display-only snapshot. */
  async nativeChildView(id: string, key: string) {
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    const live = this.live.get(id);
    const revision = this.nativeRevision(record, live);
    const connection = live?.connection;
    if (revision === undefined || live?.nativeCapabilities?.nativeChildrenRead !== true || connection?.listNativeChildren === undefined || connection.inspectNativeChild === undefined) return undefined;
    const children = await connection.listNativeChildren().catch(() => undefined);
    const afterList = await this.load();
    const matches = children?.filter(child => !this.childSelectedElsewhere(afterList, id, child.id) && this.childDisplay(revision, child).key === key);
    // reprove exact membership and the current parent before reading private history
    if (!afterList.includes(record!) || matches?.length !== 1 || live.connection !== connection || this.live.get(id) !== live || this.nativeRevision(record, live) !== revision) return undefined;
    const child = matches[0]!;
    const result = await connection.inspectNativeChild(child.id).catch(() => undefined);
    const afterInspect = await this.load();
    // the display key does not convey ownership; the transport proves it again
    if (!afterInspect.includes(record!) || this.childSelectedElsewhere(afterInspect, id, child.id) || result?.complete !== true || this.childDisplay(revision, result.child).key !== key || result.child.id !== child.id || live.connection !== connection || this.live.get(id) !== live || this.nativeRevision(record, live) !== revision) return undefined;
    const items = this.nativeMessageView(result.items);
    return items === undefined ? undefined : { child: this.childDisplay(revision, result.child), items, activePrompt: result.activePrompt, complete: true as const };
  }

  // project authored messages only, without tool payloads, private ids, or silent truncation
  private nativeMessageView(items: readonly TranscriptItem[]) {
    const messages: { id: string; kind: 'message'; role: 'user' | 'assistant'; text: string }[] = [];
    let bytes = 0;
    // reject a projection beyond the bounded export/view contract
    for (const item of items) {
      if (item.kind !== 'message') continue;
      bytes += Buffer.byteLength(item.text);
      if (bytes > 8 * 1024 * 1024 || messages.length >= 10_000) return undefined;
      messages.push({ id: String(messages.length + 1), kind: 'message', role: item.role, text: item.text });
    }
    return messages;
  }

  /** Export all authored messages in one exact settled native conversation. */
  async nativeHistoryExport(id: string, format: 'markdown' | 'text' = 'markdown') {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    const connection = live?.connection;
    const revision = this.nativeRevision(record, live);
    // an unsettled or incomplete transcript must not be called a complete export
    if (revision === undefined || record === undefined || live === undefined || live.working || live.busy || live.questions.length > 0 || connection?.exportNativeHistory === undefined) return undefined;
    // reject even a fully completed intervening turn during this history read
    const historyRevision = live.replySourceGeneration;
    const result = await connection.exportNativeHistory().catch(() => undefined);
    if (result?.complete !== true || result.activePrompt || live.replySourceGeneration !== historyRevision || result.conversationId !== record.conversationId || this.live.get(id) !== live || live.connection !== connection || live.working || live.busy || live.questions.length > 0 || this.nativeRevision(record, live) !== revision) return undefined;
    const messages = this.nativeMessageView(result.items);
    if (messages === undefined) return undefined;
    // plain scrollback uses the same exact bounded authored messages, not raw protocol frames
    if (format === 'text') return { scope: 'messages' as const, complete: true as const, text: messages.map(message => `${message.role === 'user' ? 'User' : 'Assistant'}\n${message.text}`).join('\n\n') };
    // keep the file's scope explicit instead of representing tool internals as exported
    const markdown = ['# Conversation messages', ...messages.map(message => `## ${message.role === 'user' ? 'User' : 'Assistant'}\n\n${message.text}`)].join('\n\n');
    return { scope: 'messages' as const, complete: true as const, markdown };
  }

  /** Apply an explicit goal update only against the current idle native thread. */
  async setGoal(id: string, update: AgentGoalUpdate, expectedRevision?: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ connection }) => connection.setGoal !== undefined && await connection.setGoal(update) !== undefined, expectedRevision);
  }

  /** Clear the current thread goal only when explicitly requested. */
  async clearGoal(id: string, expectedRevision?: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ connection }) => await connection.clearGoal?.() === true, expectedRevision);
  }

  /** The commands the live Agent's process lists itself; undefined when it is not live or its client cannot list them. */
  async commands(id: string): Promise<PromptCommand[] | undefined> {
    return await this.live.get(id)?.connection?.commands?.();
  }

  // with no Allowed models configured, whether the kind's Agents may take any model their client lists
  private anyListed(kind: AgentKind): boolean {
    return this.options.allowedModels?.(kind) === undefined && (structuredAdapterFor(kind)?.modelsWithoutPolicy === true || codexFamily(kind));
  }

  /**
   * Switch the Agent's model or Effort between Turns: only to an Allowed model (or, for a kind that
   * allows it with none configured, one its client lists), at the Effort asked for, else the
   * entry's default, else the current one. A kind whose Effort is set at launch restarts on the
   * Conversation to take a new one. The transcript marks the change.
   */
  async setModel(id: string, setting: ModelSetting, expectedRevision?: string): Promise<'ok' | 'not-allowed' | StructuredRefusal> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const listed = record !== undefined && this.anyListed(record.kind) ? await this.models(id) : undefined;
    const entry = record === undefined ? undefined : listed !== undefined ? listed.models.some(model => model.id === setting.model) ? { model: setting.model } : undefined : this.allowed(record.kind).find(candidate => candidate.model === setting.model);
    if (record !== undefined && entry === undefined) return 'not-allowed';
    // the Conductor runs on its configured model
    if (record?.role === 'conductor') return 'refused';
    return await this.whileIdle(id, async ({ record, live, connection }) => {
      const previous = live.model;
      let effort = setting.effort ?? entry?.effort ?? previous?.effort;
      const adapter = structuredAdapterFor(record.kind);
      // native choices must match the exact offered model and its own declared efforts
      if (codexFamily(record.kind)) {
        const offered = (live.models ?? await connection.models()).find(model => model.id === setting.model);
        if (offered === undefined) return false;
        if (effort !== undefined && !offered.efforts.includes(effort)) {
          // an unsupported inherited effort may fall back to that model's native default
          if (setting.effort !== undefined || entry?.effort !== undefined) return false;
          effort = undefined;
        }
      }
      if (!codexFamily(record.kind) && adapter?.launchSetsModel === true && effort !== undefined && effort !== previous?.effort) {
        // a steer the CLI still holds would be lost with its process
        if (live.steers.length > 0) return false;
        const offered = (live.models ?? await connection.models()).find(model => model.id === setting.model)?.efforts ?? [];
        if (!offered.includes(effort)) { this.notice(live, `${this.modelName(live, setting.model)} offers no effort ${effort}.`, 'warning'); return false; }
        // the Conversation goes on only once it has been saved, as after its first prompt
        const resumed = record.conversationId !== undefined && await adapter.conversations.locate(record.conversationId, record.home, this.conversationEnvironment(record.kind)) !== undefined;
        const restarted = await this.relaunch(record, live, resumed ? record.conversationId : undefined, { located: resumed, model: { model: setting.model, effort } }) === true && record.lifecycle === 'live';
        if (restarted) this.notice(live, `Model → ${this.modelName(live, setting.model)}, effort ${effort}: restarted ${resumed ? 'on the Conversation' : 'on a new Conversation, as the current one had not been saved yet'}`);
        return restarted;
      }
      if (!await connection.setModel({ model: setting.model, ...(effort === undefined ? {} : { effort }) })) return false;
      // native selections apply on the next turn, not the current model chip
      if (live.pendingModel !== undefined) { this.notice(live, `Next turn → ${this.modelName(live, live.pendingModel.model)}`); return true; }
      // the Effort the Agent reports it is on, which a kind that cannot change it live keeps
      const now = live.model?.effort;
      this.notice(live, previous?.model === setting.model ? `Effort → ${now ?? 'default'}` : `Model → ${this.modelName(live, setting.model)}${now === undefined ? '' : `, effort ${now}`}`);
      return true;
    }, expectedRevision);
  }

  /**
   * Close an Agent: stop its process, remove its holder and forget it. The Conductor is closed only
   * when it is `retired` (its configuration removed), never by an operation on Agents.
   */
  async close(id: string, options: { retired?: boolean; requireConductorRetirement?: true; expectedGeneration?: number; requireIdle?: boolean; operator?: true; recoveryProcessKey?: string; replacement?: StructuredRestartTarget } = {}): Promise<boolean> {
    return await this.withMaintenanceAdmission(id, false, async () => await this.closeRecord(id, options));
  }

  // settle a scheduled holder without admitting a new ordinary Close
  private async closeScheduledRun(id: string, expectedGeneration?: number): Promise<boolean> {
    // the same gate must own this asynchronous settlement context
    if (this.options.maintenance?.hasSettlement() !== true) return false;
    return await this.closeRecord(id, expectedGeneration === undefined ? {} : { expectedGeneration });
  }

  // retain revoked predecessor identity until the owning provider proves terminal state
  private async closeConductorRecord(record: StructuredRecord, records: StructuredRecord[], selected: Live | undefined): Promise<boolean> {
    return await this.retireLegacyConductor(record, records, selected ?? this.idle(), async () => {
      const index = records.indexOf(record);
      records.splice(index, 1);
      // retain the same retryable record when its removal was not durably confirmed
      if (!await this.save()) { records.splice(index, 0, record); return false; }
      this.live.delete(record.id);
      this.changed();
      return true;
    });
  }

  // separate exact legacy retirement from removal so a policy change keeps its actor
  private async retireLegacyConductor(record: StructuredRecord, records: StructuredRecord[], live: Live,
    settle: () => Promise<boolean>, sourceStillIdle?: () => boolean): Promise<boolean> {
    const holder = legacyHolder(record.holder);
    // an ordinary stop or unrelated holder cannot stand in for the role retirement provider
    if (holder === undefined || holder.agentId !== record.id || this.processes.prepareConductorRetirement === undefined || this.processes.retireConductor === undefined) return false;
    const oldBusy = live.busy;
    this.live.set(record.id, live);
    live.busy = true;
    // later observations cannot erase or take over the selected retirement
    const stillOwns = (): boolean => records.includes(record) && this.live.get(record.id) === live && record.holder === holder && live.busy;
    try {
      const previous = record.conductorRetirement;
      const ownership = record.legacyConductorOwnership;
      const conversation = record.conversationId;
      const revision = record.turnEventRevision;
      const lifecycle = record.lifecycle;
      const generation = live.generation;
      // a natural exit can only use the exact idle actor observed before the read-only checks
      const exitedIdle = (): boolean => stillOwns() && record.lifecycle === 'exited' && lifecycle === 'exited'
        && record.conversationId === conversation && record.legacyConductorOwnership === ownership
        && record.turnEventRevision === revision && live.generation === generation && record.turnState === 'idle'
        && !record.turnUncertain && !record.calendarActivity && !live.working && !live.compacting && live.questions.length === 0
        && (live.scripts?.size ?? 0) === 0 && (live.background?.length ?? 0) === 0;
      let proof = previous;
      // never replace retained but invalid proof with a newly discovered identity
      if (previous === undefined) {
        // the stored proof is bound to the selected adapter, place, actor and conversation
        if (ownership !== undefined && (ownership?.kind !== record.kind || ownership.placeId !== record.placeId || ownership.home !== record.home
            || ownership.conversationId !== conversation || !isDeepStrictEqual(ownership.holder, legacyConductorRoute(holder))
            || !validConductorHolderRetirement(ownership.proof, holder) || ownership.proof.paneSession === undefined)) return false;
        const measured = await this.processes.prepareConductorRetirement(holder, record.kind).catch(() => undefined);
        // a live measurement must agree with retained ownership when one exists
        if (measured !== undefined) {
          // no new tmux server or holder may replace the durable source
          if (ownership !== undefined && !isDeepStrictEqual(measured, ownership.proof)) return false;
          proof = measured;
        } else {
          // only the independently verified exact dead pane can introduce a natural retirement
          if (ownership === undefined || !exitedIdle()
              || await this.processes.verifyExitedConductor?.(holder, ownership.proof, record.kind).catch(() => false) !== true || !exitedIdle()) return false;
          proof = ownership.proof;
        }
      }
      // a missing route or process birth is not absence
      if (!stillOwns() || record.conductorRetirement !== previous || !validConductorHolderRetirement(proof, holder) || sourceStillIdle?.() === false) return false;
      // revoke role access and protocol observation before changing the physical predecessor
      if (previous === undefined) {
        record.conductorRetirement = proof;
        record.lifecycle = 'failed';
        record.reason = 'Its previous Conductor holder is awaiting retirement proof.';
        record.turnState = 'unknown';
        record.turnUncertain = true;
        delete record.access;
        delete live.access;
        live.generation += 1;
        live.connection?.close();
        live.connection = undefined;
        live.resyncing = false;
        this.endScripts(live);
        this.changed(live);
      }
      // persist the full exact retry identity and revocation before contacting the provider
      if (!await this.save() || !stillOwns() || record.conductorRetirement !== proof) return false;
      const retired = await this.processes.retireConductor(holder, proof, record.kind).catch(() => false);
      // a rejected stop, lost reply, or surviving child leaves the predecessor intact
      if (retired !== true || !stillOwns() || record.conductorRetirement !== proof) return false;
      return await settle();
    } finally { live.busy = oldBusy; }
  }

  // close only the selected record after admission or settlement is established
  private async closeRecord(id: string, { retired = false, requireConductorRetirement, expectedGeneration, requireIdle = false, operator, recoveryProcessKey, replacement }: { retired?: boolean; requireConductorRetirement?: true; expectedGeneration?: number; requireIdle?: boolean; operator?: true; recoveryProcessKey?: string; replacement?: StructuredRestartTarget } = {}): Promise<boolean> {
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    // closing a holder cannot discard the only receipt for an unclassified send
    if (record === undefined || guardedRetainedOwner(record, this.live.get(id)) || record.role === 'conductor' && !retired) return false;
    const selected = this.live.get(id);
    // an in-flight startup or recovery owns the record until its exact CAS settles
    if (selected?.busy) return false;
    // replacement binds the exact idle conversation and process, never reconnect shutdown
    const replacementAllowed = (): boolean => records.includes(record) && this.live.get(id) === selected
      && record.lifecycle === replacement?.lifecycle && record.conversationId === replacement.conversationId
      && record.stockOmxClear === undefined
      && (record.lifecycle !== 'live' || selected?.connection !== undefined)
      && selected?.nativeHolderReconnect !== true && selected?.working !== true && selected?.resyncing !== true
      && selected?.compacting !== true && (selected?.questions.length ?? 0) === 0
      && (selected?.background?.length ?? 0) === 0 && (selected?.scripts?.size ?? 0) === 0
      && this.projectAgent(record).recoveryProcessKey === replacement?.recoveryProcessKey;
    // a stale replacement cannot stop a newer holder or remove its queued work
    if (replacement !== undefined && !replacementAllowed()) return false;
    const clearMarker = record.stockOmxClear;
    // a pending clear may be removed only through explicit operator recovery
    if (clearMarker !== undefined && !operator) return false;
    // bind each operator close to the holder and lifecycle selected before persistence
    const sameSelection = (): boolean => records.includes(record) && this.live.get(id) === selected
      && record.stockOmxClear === clearMarker
      && (recoveryProcessKey === undefined || this.recoveryProcessKey(record, selected) === recoveryProcessKey);
    // preserve connected work and guarded sends even for an exact recovery key
    const operatorActivityAllowsClose = (): boolean => {
      // the clear marker permits exact retirement without making its source reconnectable
      if (clearMarker !== undefined) return recoveryProcessKey !== undefined
        && this.pendingClearCloseHolder(record, selected) !== undefined;
      return selected?.compacting !== true && (recoveryProcessKey === undefined
        ? selected?.nativeHolderReconnect !== true && (!codexFamily(record.kind) || !selected?.working && !selected?.resyncing && (selected?.questions.length ?? 0) === 0)
        : selected?.nativeHolderReconnect === true && selected.connection === undefined && record.lifecycle !== 'live' && record.lifecycle !== 'starting'
          && this.nativeHolderReceipt(record) !== undefined);
    };
    // distinguish a stale operator selection from activity that still prevents close
    const operatorCloseAllowed = (): boolean => {
      // the exact selection still needs ordinary activity admission
      if (sameSelection()) return operatorActivityAllowsClose();
      // even post-persistence drift is reported as a changed process identity
      if (recoveryProcessKey !== undefined && (clearMarker !== undefined || record.stockOmxClear !== undefined)) {
        throw new StockOmxHolderRetirementError('process_identity_changed');
      }
      return false;
    };
    // no awaited write or process contact occurs before the displayed precondition is checked
    if (operator && !operatorCloseAllowed()) return false;
    // settle an ownerless provider reservation before removing its only RAC retry identity
    if (record.stockOmxIntent !== undefined && record.holder === undefined) {
      const closeIntent = this.processes.closeStockOmxIntent;
      if (closeIntent === undefined) return false;
      const live = selected ?? this.idle();
      this.live.set(id, live);
      const intent = record.stockOmxIntent;
      const lifecycle = record.lifecycle;
      const conversation = record.conversationId;
      const processGeneration = record.processGeneration;
      const recoveryGeneration = live.generation += 1;
      const closeFence = Symbol('stock-omx-close');
      live.startupFence = closeFence;
      live.busy = true;
      try {
        const settled = await closeIntent(id, record.home, intent).catch(() => undefined);
        const retained = records.includes(record) && this.live.get(id) === live && live.generation === recoveryGeneration
          && live.startupFence === closeFence && live.busy && record.stockOmxIntent === intent && record.holder === undefined
          && record.lifecycle === lifecycle && record.conversationId === conversation && record.processGeneration === processGeneration;
        // retirement must settle the exact conversation selected by the resume intent
        const retiredResume = settled?.state === 'retired-owner' && intent.operation === 'resume' && settled.conversation === intent.conversation;
        if (!retained || !retiredResume && settled?.state !== 'no-effect' && settled?.state !== 'settled-preparation') return false;
        const index = records.indexOf(record);
        records.splice(index, 1);
        if (!await this.save()) {
          records.splice(index, 0, record);
          return false;
        }
        this.live.delete(id);
        this.changed();
        return true;
      } finally {
        // release only the exact Close that retained this lifecycle fence
        if (this.live.get(id) === live && live.generation === recoveryGeneration && live.startupFence === closeFence) {
          delete live.startupFence;
          live.busy = false;
        }
      }
    }
    // a task operation may close only its reserved idle process generation
    if (expectedGeneration !== undefined && (record.processGeneration ?? 0) !== expectedGeneration || requireIdle && (record.lifecycle !== 'live' || selected?.connection === undefined || selected.busy || selected.working || selected.resyncing || selected.questions.length > 0)) return false;
    // remove a protected record only after its provider proves the physical retirement
    if (codexConductorRole(record.kind, record.role)) {
      const live = selected ?? this.idle();
      this.live.set(id, live);
      if (!await this.retireCodexConductor(record, live, { closing: true })) return false;
      const index = records.indexOf(record);
      records.splice(index, 1);
      if (!await this.save()) { records.splice(index, 0, record); return false; }
      this.live.delete(id);
      this.changed();
      return true;
    }
    // Codex cutovers require exact retirement; an unresolved attempt cannot fall back later
    if (record.role === 'conductor' && (requireConductorRetirement === true || record.kind === 'codex' || record.conductorRetirement !== undefined)) {
      return await this.closeConductorRecord(record, records, selected);
    }
    // never erase an exact native holder receipt before its process has actually stopped
    const nativeHolder = legacyHolder(record.holder);
    if ((record.kind === 'codex' || record.kind === 'omx') && nativeHolder !== undefined) {
      const live = this.live.get(id);
      if (live !== undefined) live.busy = true;
      try {
        if (!await this.save()) throw new NativeCloseBeforeStopError('The native holder could not be safely recorded before Close.');
        // persistence cannot release the exact inactive replacement fence
        if (replacement !== undefined && !replacementAllowed()) return false;
        // recheck the operator fence after persistence without releasing its busy admission
        if (operator && !operatorCloseAllowed()) return false;
        // recheck the idle task fence after the durable write
        if (expectedGeneration !== undefined && (record.processGeneration ?? 0) !== expectedGeneration || requireIdle && (record.lifecycle !== 'live' || live?.working || live?.resyncing || (live?.questions.length ?? 0) > 0)) return false;
        // retain the connection and visible question on a failed exact-holder stop
        if (guardedRetainedOwner(record, live)) return false;
        await this.processes.stop(nativeHolder, record);
        // a settled clear retains its exact selector until deletion is durable
        if (clearMarker !== undefined) {
          // provider completion cannot authorize removal of a newer owner
          if (!operatorCloseAllowed()) return false;
          // keep verification inside the serialized writer through publication
          if (!await this.removeRetiredClear(record, () => sameSelection() && operatorActivityAllowsClose())) {
            // report a displaced selection separately from a failed write
            if (!operatorCloseAllowed()) return false;
            throw new StockOmxHolderRetirementError('storage_failure');
          }
        } else {
          live?.connection?.close();
          record.lifecycle = 'exited';
          const index = records.indexOf(record);
          records.splice(index, 1);
          // a verified stop can retry record removal after storage recovers
          if (!await this.save()) {
            records.splice(index, 0, record);
            throw new StockOmxHolderRetirementError('storage_failure');
          }
        }
        this.live.delete(id);
        // a closed native holder cannot keep an adopted report wait alive
        live?.reported?.(false);
        this.changed();
        return true;
      } finally { if (live !== undefined) live.busy = false; }
    }
    // a replacement may not acquire a newer conversation or lifecycle before removal
    if (replacement !== undefined && !replacementAllowed()) return false;
    // nothing is stopped or forgotten until the Close is recorded: an Agent whose Close cannot be
    // written stays, its queue with it
    const index = records.indexOf(record);
    records.splice(index, 1);
    if (!await this.save()) {
      records.splice(index, 0, record);
      throw new Error(`The Agent could not be closed: ${this.file} could not be written.`);
    }
    this.live.get(id)?.connection?.close();
    this.live.delete(id);
    // release only the removed record's pending report
    selected?.reported?.(false);
    const legacy = legacyHolder(record.holder);
    // legacy stop cannot reach a protected physical holder
    if (legacy !== undefined) await this.processes.stop(legacy, record);
    this.changed();
    return true;
  }

  async has(id: string): Promise<boolean> {
    return (await this.load()).some(record => record.id === id);
  }

  /** The dashboard's view of every structured Agent, at its Place. */
  async agents(): Promise<Agent[]> {
    return (await this.load()).map(record => this.projectAgent(record));
  }

  // carry the durable physical owner and selection frontier across controller restart
  private deliverySelectionStamp(record: StructuredRecord): string | undefined {
    const revision = record.deliverySelectionRevision === undefined ? 0 : record.deliverySelectionRevision;
    if (!validDeliverySelectionRevision(revision) || this.pendingDeliverySelections.has(record)) return undefined;
    const holder = legacyHolder(record.holder);
    const protectedHolder = codexConductorHolderRef(record.holder);
    const identity = protectedHolder !== undefined
      ? [protectedHolder.holderId, protectedHolder.generation, protectedHolder.native.pid, protectedHolder.native.startTime]
      : holder?.agentId === record.id ? [holder.socket, holder.pane, holder.tmuxSocket, holder.host, holder.pid, holder.startTime,
        holder.nativeProof?.processProofId, holder.stockOmx?.owner?.ownerId, holder.stockOmx?.owner?.child?.bootId] : undefined;
    return identity === undefined ? undefined : tokenHash(JSON.stringify([record.id, record.processGeneration ?? 0, revision, identity]));
  }

  // exact live-phase attribution still requires this controller to have observed delivery
  private originalDeliveryOwner(record: StructuredRecord): string | undefined {
    const stamp = this.deliverySelectionStamp(record);
    return stamp === undefined ? undefined : tokenHash(JSON.stringify([this.deliveryController, stamp]));
  }

  // durably retire the old selection before sending any in-place session change
  private async revokeDeliverySelection(record: StructuredRecord, live: Live, connection: StructuredConnection): Promise<boolean> {
    const holder = record.holder;
    const generation = live.generation;
    const processGeneration = record.processGeneration;
    const conversation = record.conversationId;
    const selected = (): boolean => this.live.get(record.id) === live && record.lifecycle === 'live' && record.holder === holder
      && live.generation === generation && live.connection === connection && !live.working && !guardedRetainedOwner(record, live)
      && record.processGeneration === processGeneration && record.conversationId === conversation;
    const currentRevision = record.deliverySelectionRevision === undefined ? 0 : record.deliverySelectionRevision;
    if (!selected() || !validDeliverySelectionRevision(currentRevision)) return false;
    const revision = currentRevision + 1;
    record.deliverySelectionRevision = revision;
    this.pendingDeliverySelections.set(record, revision);
    await this.persistDeliverySelection(record, revision);
    return selected() && record.deliverySelectionRevision === revision && !this.pendingDeliverySelections.has(record);
  }

  // publish a changed selection only after its exact record is durable
  private async persistDeliverySelection(record: StructuredRecord, revision: number): Promise<void> {
    if (await this.save() && record.deliverySelectionRevision === revision && this.pendingDeliverySelections.get(record) === revision) {
      this.pendingDeliverySelections.delete(record);
    }
  }

  // capture both private and browser-owner coordinates before a disconnect advances its fence
  private witnessedExitOwner(record: StructuredRecord): WitnessedExitOwner {
    const original = this.originalDeliveryOwner(record);
    return { original, recovery: original === undefined ? undefined : this.projectAgent(record).recoveryProcessKey };
  }

  // bind a pending clear key to its complete holder selection without replay position
  private recoveryProcessKey(record: StructuredRecord, live: Live | undefined): string {
    const roleHolder = codexConductorHolderRef(record.holder);
    const holder = legacyHolder(record.holder);
    const selector = [record.processGeneration ?? 0, live?.generation ?? 0,
      roleHolder?.native.pid ?? holder?.pid ?? null, roleHolder?.native.startTime ?? holder?.startTime ?? null,
      ...(roleHolder === undefined ? [] : [roleHolder.holderId, roleHolder.generation])];
    // close authority follows any change to the marker or immutable holder routing
    if (record.stockOmxClear !== undefined) {
      const { read: _cursor, ...identity } = holder ?? {};
      selector.push(JSON.stringify([record.id, record.stockOmxClear, record.conversationId, identity]));
    }
    return tokenHash(JSON.stringify(selector));
  }

  // project immutable holder birth without connection, cursor or conversation state
  private notificationOwnership(record: StructuredRecord, live: Live | undefined): NonNullable<Agent[typeof notificationOwner]> | undefined {
    const protectedHolder = codexConductorHolderRef(record.holder);
    const holder = legacyHolder(record.holder);
    const identity = protectedHolder !== undefined
      ? [protectedHolder.holderId, protectedHolder.generation, protectedHolder.native.pid, protectedHolder.native.startTime, protectedHolder.native.bootId]
      : holder?.agentId === record.id && holder.pid !== undefined && holder.startTime !== undefined
        ? [holder.socket, holder.pane, holder.tmuxSocket, holder.host, holder.pid, holder.startTime]
        : undefined;
    // older holder protocols can still bind a local selection without proving physical birth
    if (identity === undefined) return holder?.agentId !== record.id ? undefined
      : { key: tokenHash(JSON.stringify([holder.socket, holder.pane, holder.tmuxSocket, holder.pid, record.processGeneration ?? 0])), local: true };
    const ended = record.lifecycle === 'exited' && live?.witnessedExitOwner?.original !== undefined
      && live.witnessedExitOwner.original === this.originalDeliveryOwner(record);
    return { key: tokenHash(JSON.stringify(identity)), ...(ended ? { ended: true as const } : {}) };
  }

  // project the same process identity for dashboard tokens and transport reads
  private projectAgent(record: StructuredRecord): Agent {
    const live = this.live.get(record.id);
    // a surviving disconnected holder must not be advertised as a terminated process
    const lifecycle = live?.nativeHolderReconnect === true ? 'failed' : record.lifecycle;
    const current = live?.model;
    const name = current === undefined ? undefined : live?.models?.find(model => model.id === current.model)?.name;
    const questions = (live?.questions ?? []).map(shaped);
    // one resyncing after a reattach may be working: nothing takes it to have finished
    const attention = questions.length > 0 ? 'question' : live?.working === true || live?.resyncing === true ? 'working' : 'finished';
    const model = current === undefined ? undefined : { id: current.model, ...(name === undefined ? {} : { name }), ...(current.effort === undefined ? {} : { effort: current.effort }) };
    // publish a content-free catalog revision so the browser can discard stale selections
    const nativeActionCatalogRevision = this.nativeRevision(record, live);
    const recoveryProcessKey = this.recoveryProcessKey(record, live);
    const ownership = this.notificationOwnership(record, live);
    // distinguish reconnect uncertainty from an observed native turn
    const resyncing = live?.resyncing === true && !live.working;
    const pendingClearClose = this.pendingClearCloseHolder(record, live) !== undefined;
    return { id: record.id, transport: 'structured', panel: agentPanel('structured'), home: record.home, title: '', kind: record.kind, attention, placeId: record.placeId, recoveryProcessKey, ...(ownership === undefined ? {} : { [notificationOwner]: ownership }), ...(record.sandboxed ? { sandboxed: true } : {}), ...(record.conversationId === undefined ? {} : { conversationId: record.conversationId }), ...(questions[0] === undefined ? {} : { question: questions[0] }), ...(typeof record.origin === 'object' && 'conductor' in record.origin ? { spawnedBy: record.origin.conductor } : {}), structured: { lifecycle, ...(pendingClearClose ? { pendingClearClose: true as const } : {}), ...(resyncing ? { resyncing: true as const } : {}), ...(nativeActionCatalogRevision === undefined ? {} : { nativeActionCatalogRevision }), ...(live?.nativeHolderReconnect === true ? { nativeHolderReconnect: true as const } : {}), ...(live?.desiredModel !== undefined || live?.modelGuard !== undefined ? { preparing: true as const } : {}), ...(record.role === undefined ? {} : { role: record.role }), ...(record.reason === undefined ? {} : { reason: record.reason }), revision: live?.revision ?? 0, ...(live?.conversationName === undefined ? {} : { conversationName: live.conversationName }), ...(model === undefined ? {} : { model }), ...(live?.nativeCapabilities === undefined ? {} : { nativeCapabilities: live.nativeCapabilities }), ...(live?.pendingModel === undefined ? {} : { pendingModel: live.pendingModel }), ...(live?.serviceTier === undefined ? {} : { serviceTier: live.serviceTier }), ...(live?.pendingServiceTier === undefined ? {} : { pendingServiceTier: live.pendingServiceTier }), ...(live?.pendingReasoningSummary === undefined ? {} : { pendingReasoningSummary: live.pendingReasoningSummary }), ...(live?.observedReasoningSummary === undefined ? {} : { observedReasoningSummary: live.observedReasoningSummary }), ...(live?.collaborationMode === undefined ? {} : { collaborationMode: live.collaborationMode }), ...(live?.pendingCollaborationMode === undefined ? {} : { pendingCollaborationMode: live.pendingCollaborationMode }), ...(live?.goal === undefined ? {} : { goal: live.goal }), switchable: record.role === undefined && (!codexFamily(record.kind) || live?.nativeCapabilities?.modelList === true && live.nativeCapabilities.turnStartModel) && (this.allowed(record.kind).length > 0 || this.anyListed(record.kind)), ...(questions.length === 0 ? {} : { questions }), ...(live === undefined || live.steers.length === 0 ? {} : { steers: live.steers }), ...(live?.draft === undefined ? {} : { draft: live.draft }), ...(live?.compacting === true ? { compacting: true } : {}), ...(live?.background === undefined ? {} : { background: live.background }) } };
  }

  async agent(id: string): Promise<Agent | undefined> {
    return (await this.agents()).find(agent => agent.id === id);
  }

  // test the latest authored message in the current idle conversation
  hasMessageResponse(id: string, conversationId: string | undefined): boolean {
    const live = this.live.get(id);
    // ignore superseded history and unresolved or active turns
    if (conversationId === undefined || live?.connection === undefined || live.working || live.busy || live.resyncing === true || live.questions.length > 0 || live.historyConversationId !== conversationId || live.historyGeneration !== live.generation) return false;
    // only a fresh exact completion can make retained response suggestions eligible
    if (live.nativeDisplayOnly === true) return this.retainedReplyHead(live, conversationId) !== undefined;
    // status and tool items do not change the latest authored role
    for (let index = live.transcript.length - 1; index >= 0; index -= 1) {
      const item = live.transcript[index];
      // a newer user message must not fall back to an older answer
      if (item?.kind === 'message') return item.role === 'assistant' && item.text.trim() !== '';
    }
    return false;
  }

  // require the exact completed message and a live user item from its turn
  private retainedReplyHead(live: Live, conversationId: string): Extract<TranscriptItem, { kind: 'message' }> | undefined {
    const completed = live.previewAnswer;
    // snapshot previews lack a proven live answer item
    if (completed?.itemId === undefined || completed.nativeTurnId === undefined || completed.conversationId !== conversationId || completed.generation !== live.generation) return undefined;
    let head: Extract<TranscriptItem, { kind: 'message' }> | undefined;
    // scan the authored head and look behind it for a live prompt
    for (let index = live.transcript.length - 1; index >= 0; index -= 1) {
      const item = live.transcript[index];
      // tool output and status rows do not certify a response
      if (item?.kind !== 'message') continue;
      const sameTurn = live.nativeItemTurns?.get(item.id) === completed.nativeTurnId;
      // the newest message must still match the actual completed response
      if (head === undefined) {
        // a different response or a replacement of its text invalidates eligibility
        if (item.role !== 'assistant' || !sameTurn || item.id !== completed.itemId || item.text !== completed.text) return undefined;
        head = item;
      // only the newest regular input can give the response its context
      } else if (item.role === 'user' && item.steer !== true) return sameTurn ? head : undefined;
    }
    return undefined;
  }

  // prove stock resume ownership before an external replacement retires its exact source
  async preflightReplacementResume(conversation: string, sourceId?: string): Promise<void> {
    const source = sourceId === undefined ? undefined : (await this.load()).find(record => record.id === sourceId);
    // a stale source selector cannot silently weaken ownership validation
    if (sourceId !== undefined && (source === undefined || source.kind !== 'omx')) throw new NativeStructuredLaunchError('omx_workflow_launch_unproved');
    const preflight = this.processes.preflightStockOmxResume;
    // stock replacement never bypasses the provider's exact ownership boundary
    if (preflight === undefined) throw new NativeStructuredLaunchError('omx_workflow_launch_unproved');
    await preflight(conversation, legacyHolder(source?.holder));
  }

  /** Read one content-free store snapshot without contacting or changing any holder. */
  async holderProofSnapshot(): Promise<StructuredHolderProofSnapshot> {
    const holders = (await this.load()).flatMap(record => {
      const holder = legacyHolder(record.holder);
      // records without a holder carry no process authority into maintenance settlement
      if (holder === undefined) return [];
      const live = this.live.get(record.id);
      const copiedHolder = {
        agentId: holder.agentId,
        socket: holder.socket,
        pane: holder.pane,
        ...(holder.tmuxSocket === undefined ? {} : { tmuxSocket: holder.tmuxSocket }),
        ...(holder.host === undefined ? {} : { host: holder.host }),
        ...(holder.sandboxGeneration === undefined ? {} : { sandboxGeneration: holder.sandboxGeneration }),
        ...(holder.pid === undefined ? {} : { pid: holder.pid }),
        ...(holder.startTime === undefined ? {} : { startTime: holder.startTime }),
        ...(holder.nativeProof === undefined ? {} : { nativeProof: { ...holder.nativeProof } })
      };
      return [{
        id: record.id,
        kind: record.kind,
        lifecycle: record.lifecycle,
        home: record.home,
        ...(record.conversationId === undefined ? {} : { conversationId: record.conversationId }),
        processGeneration: record.processGeneration ?? 0,
        turnState: record.turnState ?? 'unknown',
        turnUncertain: record.turnUncertain === true,
        holder: copiedHolder,
        observed: live === undefined ? { loaded: false } : { loaded: true, connected: live.connection !== undefined, working: live.working, busy: live.busy, resyncing: live.resyncing === true, openQuestions: live.questions.length }
      }];
    }).sort((left, right) => left.id.localeCompare(right.id));
    // the digest binds the complete ordered proof set without becoming stop authority
    return { revision: tokenHash(JSON.stringify(holders)), holders };
  }

  // expose durable physical identity and the matching program version for update recovery
  async automationIdentity(id: string, targetKind?: AgentKind, footprint?: AutomationFootprint): Promise<{ stockLaunchGeneration?: string; stockContextClass?: string; disjointFrom?: readonly string[]; generation: string; version?: string; versionKind: AgentKind; connected: boolean; unsettled?: boolean; questionOpen?: boolean; recoveryProcessKey?: string; installationRoots?: readonly string[] } | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    // an absent record is a genuinely closed agent, not a guessed replacement
    if (record === undefined) return undefined;
    // protected inspection proves exclusion only and never permits ordinary worker activation
    if (codexConductorRole(record.kind, record.role)) {
      const holder = codexConductorHolderRef(record.holder);
      const inspect = this.processes.codexConductor?.inspectUpdateScope;
      const live = this.live.get(id);
      // absent authority or a transitional holder remains an overlapping unknown
      if (holder === undefined || inspect === undefined || live?.connection === undefined || footprint === undefined
          || !validAutomationFootprint(footprint)) return undefined;
      const intent = record.codexConductorIntent;
      const generation = live.generation;
      const connection = live.connection;
      // replay cursor checkpoints do not change the immutable physical holder selection
      const current = (): boolean => {
        const selected = codexConductorHolderRef(record.holder);
        return this.live.get(id) === live && live.generation === generation && live.connection === connection
          && !live.resyncing && !live.nativeHolderReconnect && selected !== undefined && sameCodexConductorHolder(holder, selected)
          && record.codexConductorIntent === intent && record.lifecycle === 'live'
          && record.conductorRetirement === undefined && record.conductorSandboxTransition === undefined;
      };
      // a stale physical selection cannot acquire even read-only scope evidence
      if (!current()) return undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const scope = await Promise.race([
          inspect.call(this.processes.codexConductor, holder, this.protectedScope(record, current), footprint.packageRoots),
          new Promise<'unknown'>(resolve => { deadline = setTimeout(() => resolve('unknown'), 3_000); })
        ]);
        // never transfer disjointness to a changed source or an overlapping installation
        if (scope !== 'disjoint' || !current()) return undefined;
        return { generation: tokenHash(JSON.stringify([holder.holderId, holder.generation, holder.native, generation])),
          versionKind: 'codex', connected: true, recoveryProcessKey: this.projectAgent(record).recoveryProcessKey,
          disjointFrom: [...footprint.roots] };
      } catch { return undefined; }
      finally { clearTimeout(deadline); }
    }
    const holder = legacyHolder(record.holder);
    // a synthetic or disconnected holder cannot authenticate an installation birth
    if (holder?.pid === undefined || holder.startTime === undefined || holder.agentId !== id) return undefined;
    const generation = createHash('sha256').update(JSON.stringify([record.id, record.processGeneration ?? 0, holder?.pid, holder?.startTime])).digest('hex');
    const versionKind = targetKind === 'codex' && codexFamily(record.kind) ? 'codex' : record.kind;
    const version = versionKind === 'omx' ? record.toolingVersion : record.version;
    const installationRoots = holder.nativeProof?.kind === record.kind && validInstallationRoots(holder.installationRoots) ? holder.installationRoots : undefined;
    const live = this.live.get(id);
    const questionOpen = (live?.questions.length ?? 0) > 0;
    return { generation, versionKind, recoveryProcessKey: this.projectAgent(record).recoveryProcessKey,
      connected: live?.connection !== undefined && live.resyncing !== true,
      unsettled: guardedRetainedOwner(record, live) || live?.busy === true || live?.compacting === true || record.turnUncertain === true || record.turnState === 'unknown'
        || !questionOpen && (live?.working === true || record.turnState === 'working'),
      questionOpen,
      ...(record.kind === 'omx' && live?.connection !== undefined && !live.resyncing && holder.nativeProof?.kind === 'omx'
          && validStockOmxHolderControl(holder.stockOmx, holder, record.conversationId) && holder.stockOmx.owner !== undefined
        ? { stockLaunchGeneration: holder.nativeProof.processLaunchGeneration, stockContextClass: holder.nativeProof.contextClass } : {}),
      ...(installationRoots === undefined ? {} : { installationRoots }), ...(version === undefined ? {} : { version }) };
  }

  // ask the protected provider about the complete managed mutation roots without granting restart authority
  async managedOmxProtectedScope(id: string, footprint: Readonly<{ root: string; profile: string }>): Promise<boolean> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const holder = codexConductorHolderRef(record?.holder);
    const inspect = this.processes.codexConductor?.inspectManagedOmxUpdateScope;
    const live = this.live.get(id);
    if (record === undefined || !codexConductorRole(record.kind, record.role) || holder === undefined || inspect === undefined || live?.connection === undefined) return false;
    const generation = live.generation;
    const connection = live.connection;
    const intent = record.codexConductorIntent;
    // only the exact stable protected selection can prove exclusion while its native turn continues
    const current = (): boolean => {
      const selected = codexConductorHolderRef(record.holder);
      return this.live.get(id) === live && live.generation === generation && live.connection === connection
        && !live.resyncing && !live.nativeHolderReconnect && selected !== undefined && sameCodexConductorHolder(holder, selected)
        && record.codexConductorIntent === intent && record.lifecycle === 'live'
        && record.conductorRetirement === undefined && record.conductorSandboxTransition === undefined;
    };
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!current()) return false;
      const result = await Promise.race([
        inspect.call(this.processes.codexConductor, holder, this.protectedScope(record, current), footprint),
        new Promise<'unknown'>(resolve => { deadline = setTimeout(() => resolve('unknown'), 3_000); })
      ]);
      return result === 'disjoint' && current();
    } catch { return false; }
    finally { clearTimeout(deadline); }
  }

  // derive managed qualification context from the actual selected worker rather than caller labels
  async managedOmxLaunchContext(id: string): Promise<{ cwd: string; model?: ModelSetting; security?: NativeLaunchSecurity; responseOrigin?: string } | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    // protected roles and detached owners never supply an ordinary worker launch selection
    if (record?.kind !== 'omx' || record.role !== undefined || record.lifecycle !== 'live' || live?.connection === undefined || live.resyncing) return undefined;
    const generation = live.generation;
    const source = record.holder;
    const place = await this.place(record.placeId);
    // an asynchronous place read cannot borrow a successor's model or origin
    if (place?.home !== record.home || this.live.get(id) !== live || live.generation !== generation || record.holder !== source) return undefined;
    return { cwd: record.home, ...(record.model === undefined ? {} : { model: record.model }),
      ...(record.security === undefined ? {} : { security: record.security }), ...(place.responseOrigin === undefined ? {} : { responseOrigin: place.responseOrigin }) };
  }

  /** Read exact live holder identity for workspace-scoped operations. */
  async workspaceIdentity(id: string): Promise<{ agent: Agent; processGeneration: number; holder: { pid: number; startTime: string; pane: string; socket: string; tmuxSocket?: string; host?: true } } | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    const holder = legacyHolder(record?.holder);
    // never create a synthetic pane or borrow a replacement process
    if (record?.lifecycle !== 'live' || live?.connection === undefined || live.resyncing === true || holder?.pid === undefined || holder.startTime === undefined || holder.agentId !== id || codexFamily(record.kind) && holder.nativeProof?.kind !== record.kind) return undefined;
    return { agent: this.projectAgent(record), processGeneration: record.processGeneration ?? 0, holder: { pid: holder.pid, startTime: holder.startTime, pane: holder.pane, socket: holder.socket, ...(holder.tmuxSocket === undefined ? {} : { tmuxSocket: holder.tmuxSocket }), ...(holder.host === undefined ? {} : { host: holder.host }) } };
  }

  /** capture one immutable current structured reply source */
  async replySuggestionSource(id: string): Promise<ReplySuggestionSource | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    // native Codex-family sources use their own rollout and verified direct holder
    if (record !== undefined && live !== undefined && codexFamily(record.kind)) return await this.codexReplySuggestionSource(record, live);
    // only one finished exact supported Conversation may leave this boundary
    if (record === undefined || record.kind !== 'pi' && record.kind !== 'claude' || record.lifecycle !== 'live' || live?.connection === undefined || live.working || live.busy || live.resyncing === true || live.questions.length > 0 || record.conversationId === undefined || live.historyConversationId !== record.conversationId || live.model === undefined || live.nativeModel === undefined) return undefined;
    const generation = live.replySourceGeneration;
    const processGeneration = record.processGeneration ?? 0;
    const conversationId = record.conversationId;
    const model = { ...live.model };
    const native = { ...live.nativeModel };
    const allowed = this.options.allowedModels?.(record.kind);
    // saved efforts are launch defaults while native state proves the active effort
    if (allowed === undefined || !allowed.some(entry => entry.model === model.model)) return undefined;
    const messages = this.replySuggestionMessages(live.transcript);
    // the latest complete assistant response is the source head
    if (messages === undefined || messages.at(-1)?.role !== 'assistant') return undefined;
    const latest = messages.at(-1)!;
    // pi retains its exact physical route and runtime generation contract
    if (record.kind === 'pi') {
      const runtimeGeneration = live.replyRuntimeGeneration;
      const slash = model.model.indexOf('/');
      // require current-console provenance and one physical provider-qualified route
      if (runtimeGeneration === undefined || slash <= 0 || slash === model.model.length - 1 || native.id !== model.model || native.provider !== model.model.slice(0, slash) || native.api === undefined || native.api === 'pi-virtual' || native.baseUrl === undefined) return undefined;
      const identity = createHash('sha256').update(JSON.stringify([record.id, processGeneration, runtimeGeneration, conversationId, generation, model, native.provider, native.id, native.api, native.baseUrl, latest.id, latest.text])).digest('base64url');
      return { kind: 'pi', transport: 'structured', agentId: record.id, identity, sourceGeneration: generation, processGeneration, runtimeGeneration, conversationId, model, nativeModel: { provider: native.provider, id: model.model.slice(slash + 1), api: native.api, baseUrl: native.baseUrl }, messages };
    }
    const holder = legacyHolder(record.holder);
    const connection = live.connection;
    // claude requires explicit effort, a resolved native id and one holder process lifetime
    if (model.effort === undefined || native.provider !== 'anthropic' || native.id === '' || holder?.pid === undefined || holder.startTime === undefined) return undefined;
    const scope = await nativeReplyScope('claude', { pid: holder.pid, startTime: holder.startTime }, process.env, conversationId, 'structured');
    const current = (await this.load()).find(candidate => candidate.id === id);
    const now = this.live.get(id);
    // asynchronous account proof cannot authorize a changed process or source head
    if (scope === undefined || current !== record || now !== live || record.lifecycle !== 'live' || live.connection !== connection || live.replySourceGeneration !== generation || (record.processGeneration ?? 0) !== processGeneration || record.conversationId !== conversationId || live.historyConversationId !== conversationId || live.working || live.busy || Boolean(live.resyncing) || live.questions.length > 0 || live.model?.model !== model.model || live.model.effort !== model.effort || live.nativeModel?.provider !== native.provider || live.nativeModel.id !== native.id || legacyHolder(record.holder)?.pid !== holder.pid || legacyHolder(record.holder)?.startTime !== holder.startTime) return undefined;
    const runtimeGeneration = scope.fingerprint;
    const identity = createHash('sha256').update(JSON.stringify([record.id, processGeneration, runtimeGeneration, conversationId, generation, model, native.provider, native.id, holder.pid, holder.startTime, latest.id, latest.text])).digest('base64url');
    return { kind: 'claude', transport: 'structured', agentId: record.id, identity, sourceGeneration: generation, processGeneration, runtimeGeneration, conversationId, model, nativeModel: { provider: 'anthropic', id: native.id }, nativeScope: scope, messages };
  }

  // use the exact admitted native child and its authored rollout
  private async codexReplySuggestionSource(record: StructuredRecord, live: Live): Promise<ReplySuggestionSource | undefined> {
    const kind = record.kind;
    const holder = legacyHolder(record.holder);
    const connection = live.connection;
    const conversationId = record.conversationId;
    const generation = live.replySourceGeneration;
    const processGeneration = record.processGeneration ?? 0;
    const historyGeneration = live.historyGeneration;
    const observed = live.model === undefined ? undefined : { ...live.model };
    // OMX uses the admitted direct Codex child, never an inferred wrapper or badge
    if ((kind !== 'codex' && kind !== 'omx') || record.lifecycle !== 'live' || holder?.nativeProof?.kind !== kind || holder.pid === undefined || holder.startTime === undefined || connection === undefined || live.working || live.busy || live.resyncing || live.questions.length > 0 || conversationId === undefined || live.historyConversationId !== conversationId || historyGeneration !== live.generation) return undefined;
    const head = this.replySuggestionMessages(live.transcript)?.at(-1);
    // require the same complete displayed source head before reading private route evidence
    if (head?.role !== 'assistant') return undefined;
    const retainedHead = live.nativeDisplayOnly === true ? this.retainedReplyHead(live, conversationId) : undefined;
    // retained rollout access needs the same proven authored head as discovery
    if (live.nativeDisplayOnly === true && retainedHead === undefined) return undefined;
    const stock = holder.stockOmx;
    const stockChild = stock?.owner?.child;
    // a retained stock receipt can select a bounded private read but cannot authorize publication
    if (stock !== undefined && (kind !== 'omx' || stockChild === undefined || record.stockOmxClear !== undefined || !validStockOmxHolderControl(stock, holder, conversationId))) return undefined;
    const child = stockChild === undefined ? { pid: holder.pid, startTime: holder.startTime } : { pid: stockChild.pid, startTime: stockChild.startTime };
    const scope = await nativeReplyScope('codex', child, process.env, conversationId, 'structured');
    // an unverified first-party account cannot borrow a different login
    if (scope === undefined) return undefined;
    if (live.pendingModel !== undefined) return undefined;
    const snapshot = await codexStructuredReplyConversation({ pid: child.pid, conversationId, cwd: record.home, configDir: scope.configDir });
    const latest = snapshot?.messages.at(-1);
    // native settings and authored final prose must agree with the live selection
    if (snapshot?.provider !== 'openai' || latest?.role !== 'assistant' || latest.text !== head.text || observed !== undefined && (observed.model !== snapshot.model || observed.effort !== undefined && observed.effort !== snapshot.effort)) return undefined;
    // rollout ids prefix a native payload id with its ordinal and may substitute the role
    if (retainedHead !== undefined && (retainedHead.id === 'assistant' || !/^(?:0|[1-9]\d*):/u.test(latest.id) || latest.id.slice(latest.id.indexOf(':') + 1) !== retainedHead.id)) return undefined;
    const allowed = this.options.allowedModels?.(kind);
    // preserve the operator's model policy without substituting another model
    if (allowed !== undefined && !allowed.some(entry => entry.model === snapshot.model)) return undefined;
    // require independent live verification of the exact child and owner before publication
    if (stockChild !== undefined && !isDeepStrictEqual(stockChild, await this.processes.stockOmxReplySourceProcess?.(holder, conversationId, record.home).catch(() => undefined))) return undefined;
    const current = (await this.load()).find(candidate => candidate.id === record.id);
    // discard evidence if any asynchronous read raced the selected process or conversation
    if (current !== record || this.live.get(record.id) !== live || record.lifecycle !== 'live' || live.connection !== connection || live.replySourceGeneration !== generation || (record.processGeneration ?? 0) !== processGeneration || record.conversationId !== conversationId || live.historyConversationId !== conversationId || live.historyGeneration !== historyGeneration || live.working || live.busy || live.resyncing || live.questions.length > 0 || legacyHolder(record.holder)?.pid !== holder.pid || legacyHolder(record.holder)?.startTime !== holder.startTime || legacyHolder(record.holder)?.nativeProof?.processProofId !== holder.nativeProof.processProofId || stock !== undefined && (record.stockOmxClear !== undefined || !this.sameNativeHolder(holder, legacyHolder(record.holder)!))) return undefined;
    // recheck the completed item and its prompt after private reads
    if (retainedHead !== undefined && this.retainedReplyHead(live, conversationId) !== retainedHead) return undefined;
    const model = { model: snapshot.model, effort: snapshot.effort };
    const runtimeGeneration = scope.fingerprint;
    const identity = createHash('sha256').update(JSON.stringify([record.id, kind, processGeneration, holder.nativeProof.processProofId, runtimeGeneration, conversationId, generation, model, snapshot.transcriptGeneration, latest.id, latest.text])).digest('base64url');
    return { kind, transport: 'structured', agentId: record.id, identity, sourceGeneration: generation, processGeneration, runtimeGeneration, conversationId, model, nativeModel: { provider: 'openai', id: model.model }, nativeScope: scope, messages: snapshot.messages };
  }

  // select bounded current-Conversation user and assistant prose
  private replySuggestionMessages(items: readonly TranscriptItem[]): ReplySuggestionMessage[] | undefined {
    const messages = items.flatMap((item): ReplySuggestionMessage[] => item.kind === 'message' && (item.role === 'user' || item.role === 'assistant') ? [{ id: item.id, role: item.role, text: item.text }] : []);
    const latest = messages.at(-1);
    // never truncate the live response into a different one
    if (latest?.role !== 'assistant' || latest.text.length === 0 || latest.text.length > 20_000 || Buffer.byteLength(latest.text, 'utf8') > 32 * 1_024) return undefined;
    const selected: ReplySuggestionMessage[] = [];
    let bytes = 0;
    // retain the newest complete messages inside both context limits
    for (let index = messages.length - 1; index >= 0 && selected.length < 12; index -= 1) {
      const message = messages[index]!;
      const size = Buffer.byteLength(message.text, 'utf8');
      if (bytes + size > 32 * 1_024) break;
      selected.unshift({ ...message });
      bytes += size;
    }
    return selected.at(-1)?.id === latest.id ? selected : undefined;
  }

  /** The Davo principal that owns a structured worker, if it is a Davo worker. */
  async workerOwner(id: string): Promise<string | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    return typeof record?.origin === 'object' && 'davo' in record.origin ? record.origin.davo : undefined;
  }

  /** The structured workers owned by one Davo principal without exposing ownership on Agent. */
  async ownedWorkers(owner: string): Promise<Agent[]> {
    const owned = new Set((await this.load()).filter(record => typeof record.origin === 'object' && 'davo' in record.origin && record.origin.davo === owner).map(record => record.id));
    return (await this.agents()).filter(agent => owned.has(agent.id));
  }

  /** The current process generation, used to fence recoverable lifecycle commands. */
  async processGeneration(id: string): Promise<number | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    return record === undefined ? undefined : record.processGeneration ?? 0;
  }

  // allow a restored Run to remove only an exited record with no holder or pending allocation
  async holderlessRunOwner(id: string, recovery: string): Promise<import('./transport.js').LaunchOwnership | undefined> {
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    // a saved Agent id never authorizes a physical holder or an unresolved startup
    if (record === undefined) return undefined;
    const current = () => records.includes(record) && record.lifecycle === 'exited' && record.holder === undefined
      && record.stockOmxIntent === undefined && record.codexConductorIntent === undefined
      && this.projectAgent(record).recoveryProcessKey === recovery;
    // capture only the exact exited generation selected by reconciliation
    if (!current()) return undefined;
    return {
      structuredGeneration: record.processGeneration ?? 0,
      // do not reuse a stale owner after this Agent resumes
      matches: agent => agent.id === id && agent.structured?.lifecycle === 'exited' && agent.recoveryProcessKey === recovery,
      current: async () => current()
    };
  }

  // retain the physical holder and selection independently of its browser recovery token
  async launchProcessOwner(id: string, recovery: string): Promise<{
    generation: number; current(): Promise<boolean>; exit(): Promise<'checking' | 'witnessed' | undefined>;
  } | undefined> {
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    // a fresh launch allocates generation one, even when a successor reached the census first
    if (record?.processGeneration !== 1 || this.projectAgent(record).recoveryProcessKey !== recovery) return undefined;
    const original = this.originalDeliveryOwner(record);
    // an unproved holder cannot authorize later settlement
    if (original === undefined) return undefined;
    const generation = record.processGeneration;
    // the immutable holder and native generation must still belong to this launch
    const selected = () => records.includes(record) && this.originalDeliveryOwner(record) === original;
    return {
      generation,
      // ordinary managed effects require the original connected selection
      current: async () => selected() && this.projectAgent(record).recoveryProcessKey === recovery,
      // only the provider's witnessed exit may outlive the connection fence
      exit: async () => {
        const live = this.live.get(id);
        // never wait for or settle a different process generation
        if (!selected()) return undefined;
        // the disconnected holder may still be undergoing an exact absence check
        if (record.lifecycle === 'live' && live?.resyncing === true && live.connection === undefined) return 'checking';
        return record.lifecycle === 'exited' && live?.witnessedExitOwner?.original === original ? 'witnessed' : undefined;
      }
    };
  }

  /** The durable marker for the lifecycle command that last claimed or changed this Agent. */
  async lifecycleCommandMarker(id: string): Promise<StructuredRecord['lifecycleCommand'] | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const marker = record?.lifecycleCommand;
    // ordinary and already confirmed receipts retain their existing read semantics
    if (record === undefined || marker === undefined) return undefined;
    if (marker.startupAttemptId === undefined || marker.effectGeneration === undefined || this.confirmedConductorCommands.has(marker)) return { ...marker };
    // confirmation may retain either its exact selected attempt or a settled ownerless generation
    const exact = (): boolean => record.lifecycleCommand === marker && marker.effectGeneration === record.processGeneration
      && marker.effectGeneration === marker.expectedGeneration + 1
      && (marker.startupAttemptId === record.codexConductorIntent?.attemptId
        || record.lifecycle === 'exited' && record.holder === undefined && record.codexConductorIntent === undefined && record.conductorRetirement === undefined);
    // a receipt surviving rename still requires a confirmed directory sync in this process
    const confirmed = await this.writeRecords(async records => {
      // confirmation cannot credit a historical claim on a different selected attempt
      if (!records.includes(record) || !exact()) return false;
      await writePrivate(this.file, JSON.stringify([...records, ...this.quarantinedRows]));
      // a concurrent transition cannot expose this obsolete receipt
      if (!records.includes(record) || !exact()) return false;
      this.confirmedConductorCommands.add(marker);
      return true;
    });
    const result = { ...marker };
    // failed confirmation exposes only the pending claim for exact recovery
    if (!confirmed) delete result.effectGeneration;
    return result;
  }

  /** When this server observed an item, not a provider-authored creation timestamp. */
  transcriptObservedAt(id: string, itemId: string): string | undefined {
    return this.live.get(id)?.observedAt.get(itemId);
  }

  /** The current Conversation's name, as the Agent last reported it. */
  conversationName(id: string): string | undefined {
    return this.live.get(id)?.conversationName;
  }

  /**
   * What an Agent's transcript Panel shows: its latest `limit` items as lines, how many earlier
   * items there are, and its stderr once it failed.
   */
  async transcript(id: string, limit: number): Promise<{ items: TranscriptLine[]; earlier: number; status: AgentStatusLine; latestAnswer?: { text: string; overflows: boolean }; stderr?: string } | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    if (record === undefined) return undefined;
    const live = this.live.get(id);
    const items = live?.transcript ?? [];
    const shown = items.slice(-limit);
    const status: AgentStatusLine = { extension: [...live?.status.values() ?? []], ...live?.usage };
    const answer = live?.previewAnswer;
    // use only the exact native completed-answer projection, never intermediate assistant prose
    const latestAnswer = record.lifecycle === 'live' && live !== undefined && !live.working && !live.resyncing && answer !== undefined && answer.conversationId === record.conversationId && answer.generation === live.generation ? { text: answer.text.slice(0, 30_000), overflows: answer.text.length > 30_000 } : undefined;
    return { items: shown.map(transcriptLine), earlier: items.length - shown.length, status, ...(latestAnswer === undefined ? {} : { latestAnswer }), ...(live?.stderr === undefined ? {} : { stderr: live.stderr }) };
  }

  /** The latest lines between the console and the Agent's process (Raw events), oldest first. */
  async rawEvents(id: string): Promise<readonly RawLine[] | undefined> {
    // a console token sent to the process is never shown
    return await this.has(id) ? (this.live.get(id)?.raw?.() ?? []).map(({ from, line }) => ({ from, line: line.replace(consoleTokenPattern, `${consoleTokenPrefix}[redacted]`) })) : undefined;
  }

  /** What the Agent's holder window shows (its process's stderr), and its tmux pane. */
  async holderWindow(id: string): Promise<{ pane: string; text: string } | undefined> {
    const holder = legacyHolder((await this.load()).find(record => record.id === id)?.holder);
    if (holder === undefined) return undefined;
    return { pane: holder.pane, text: await this.processes.stderr(holder, 500).catch(() => undefined) ?? '' };
  }

  /** One transcript item in full, with a tool call's whole output and a script's source. */
  async transcriptItem(id: string, itemId: string): Promise<TranscriptItem | undefined> {
    if (!await this.has(id)) return undefined;
    return this.live.get(id)?.transcript.find(item => item.id === itemId);
  }

  // advance one unique native turn state transition
  private observeTurnEvent(record: StructuredRecord, turn: TurnEvent): void {
    const state = turn.type === 'started' ? 'working' : 'idle';
    // deduplicate holder replay of the last durable transition
    if (record.turnState === state) return;
    record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
    record.turnState = state;
    // assign one monotonic identity at every distinct turn start
    if (state === 'working') record.turnRevision = (record.turnRevision ?? 0) + 1;
    void this.save();
  }

  // bind the active turn to its exact native user item
  private observeNativePrompt(record: StructuredRecord, nativeId: string, unobservedStart = false): void {
    const currentIdentified = record.turnNativeRevision === (record.turnRevision ?? 0);
    const missedStart = unobservedStart || record.turnState !== 'working' || currentIdentified && record.turnNativeId !== nativeId;
    // recover a start whose protocol event was unavailable
    if (missedStart) {
      record.turnRevision = (record.turnRevision ?? 0) + 1;
      record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
      record.turnState = 'working';
    }
    const changed = record.turnNativeId !== nativeId || record.turnConversationId !== record.conversationId || record.turnUncertain === true;
    record.turnNativeId = nativeId;
    record.turnNativeRevision = record.turnRevision ?? 0;
    record.turnConversationId = record.conversationId;
    record.turnUncertain = false;
    // persist only a newly proven native identity
    if (changed || missedStart) void this.save();
  }

  // recover the latest exact native turn identity from bounded history
  private observeTurnHistory(record: StructuredRecord, live: Live, items: readonly TranscriptItem[]): void {
    let promptIndex = -1;
    let settledIndex = -1;
    // locate only stable user and terminal item identities
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      if (item.kind === 'message' && item.role === 'user' && item.steer !== true) promptIndex = index;
      if (item.kind === 'settled') settledIndex = index;
    }
    // history without a native prompt cannot resolve missed activity
    if (promptIndex < 0) return;
    const nativeId = items[promptIndex]!.id;
    // reject the previous head replayed before the current active prompt identity
    if (record.turnState === 'working' && record.turnNativeRevision !== (record.turnRevision ?? 0) && nativeId === record.turnNativeId) return;
    // reject a stale same-conversation snapshot that omits the durable native head
    if (record.turnNativeId !== undefined && record.turnNativeRevision === (record.turnRevision ?? 0) && record.turnConversationId === record.conversationId && !items.some(item => item.id === record.turnNativeId)) return;
    const exactState = settledIndex > promptIndex ? 'idle' : live.working ? 'working' : undefined;
    const changedIdentity = record.turnNativeId !== nativeId;
    const changedConversation = record.turnConversationId !== record.conversationId;
    const currentIdentified = record.turnNativeRevision === (record.turnRevision ?? 0);
    const changedState = exactState !== undefined && record.turnState !== exactState;
    // one changed stable head proves at least one missed turn
    if (changedIdentity && !(record.turnState === 'working' && !currentIdentified)) {
      record.turnRevision = (record.turnRevision ?? 0) + 1;
      record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
    }
    record.turnNativeId = nativeId;
    record.turnNativeRevision = record.turnRevision ?? 0;
    record.turnConversationId = record.conversationId;
    // clear uncertainty only when history also proves the latest turn state
    const resolved = exactState !== undefined && record.turnUncertain === true;
    // retain a missed native terminal transition
    if (changedState) record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
    // adopt only the state proven by native history
    if (exactState !== undefined) record.turnState = exactState;
    // release only a fully proven replay gap
    if (resolved) record.turnUncertain = false;
    // persist every recovered frontier change
    if (changedIdentity || changedConversation || changedState || resolved) void this.save();
  }

  /** Invalidate an unresolved activity without manufacturing a native completion. */
  private async retireCalendarActivity(record: StructuredRecord): Promise<void> {
    const activity = record.calendarActivity;
    // retirement cannot invalidate the Calendar ownership of a guarded send
    if (activity === undefined || guardedRetainedOwner(record, this.live.get(record.id))) return;
    // only retire the matching receipt
    await this.calendarInvalidator?.(activity.activityId, 'missing_lifecycle_evidence').catch(() => undefined);
    if (record.calendarActivity === activity && !guardedRetainedOwner(record, this.live.get(record.id))) { delete record.calendarActivity; await this.save(); }
  }

  // preserve Calendar's original process coordinates during a verified cold resume
  private retainedCalendarIdentity(record: StructuredRecord, activity: CalendarActivity, turnId: string): UnavailableCalendarEvent | undefined {
    if (record.calendarActivity !== activity || record.kind !== 'omx' || record.conversationId !== activity.conversationId) return undefined;
    const lineage = storedGuardedColdResumeLink(record);
    const retired = lineage?.sourceGeneration === activity.processGeneration
      && lineage.calendarOwner?.activityId === activity.activityId ? lineage.calendarOwner : undefined;
    // before the persisted generation advances, a staged successor is still a different owner
    if (retired !== undefined && guardedColdResumeLink(record)?.successorProof === undefined) return undefined;
    const holder = legacyHolder(record.holder);
    const current = (record.processGeneration ?? 0) === activity.processGeneration && holder?.nativeProof?.kind === 'omx'
      && holder.pid !== undefined && holder.startTime !== undefined
      ? { activityId: activity.activityId, processProofId: holder.nativeProof.processProofId, holderPid: holder.pid, holderStartTime: holder.startTime } : undefined;
    const owner = retired ?? current;
    return owner === undefined ? undefined : { ...owner, agentId: record.id, kind: 'omx', processGeneration: activity.processGeneration,
      conversationId: activity.conversationId, turnId };
  }

  // resolve capture separately from the owned outcome without deriving a timestamp
  private async resolveOwnedCalendar(record: StructuredRecord, turn: OwnedNativeTurn): Promise<void> {
    const activity = record.calendarActivity;
    if (activity?.retainedRecovery !== true || activity.activityId !== turn.promptId) return;
    this.calendarMutation = this.calendarMutation.then(async () => {
      if (record.ownedNativeTurn !== turn || !exactOwnedNativeTurn(record, turn) || record.calendarActivity !== activity
        || activity.conversationId !== turn.conversationId || activity.processGeneration !== turn.processGeneration
        || activity.turnId !== undefined && activity.turnId !== turn.turnId) return;
      // the existing exact timestamped receipt takes precedence over unavailable capture
      if (activity.terminal !== undefined) { await this.confirmRetainedCalendarTerminal(record, activity); return; }
      // only exact native unavailability or physical retirement proves this capture cannot finish
      if (activity.captureUnavailable !== true && (record.processGeneration ?? 0) === activity.processGeneration) return;
      const identity = this.retainedCalendarIdentity(record, activity, turn.turnId);
      if (identity === undefined) return;
      // a retained unavailable transition resumes at the sink instead of replaying an already closed start
      const resumed = activity.question !== undefined && await this.calendarConfirmUnavailable?.(identity, undefined, true) === true;
      if (!resumed && (activity.question !== undefined && !await this.confirmRetainedCalendarProgress(record, activity, identity)
        || await this.calendarConfirmUnavailable?.(identity) !== true) || record.calendarActivity !== activity) return;
      // keep the owner fenced until unavailable capture and holder retirement are durable
      if (await this.retireDurableField(record, 'calendarActivity', activity)) {
        this.changed(this.live.get(record.id));
        await this.calendarConfirmUnavailable?.(identity, true);
      }
    }).catch(() => {});
    await this.calendarMutation;
  }

  // replay persisted progress in native order, even if Calendar lost the first write
  private async confirmRetainedCalendarProgress(record: StructuredRecord, activity: CalendarActivity, identity: UnavailableCalendarEvent): Promise<boolean> {
    const holder = record.holder;
    const link = record.guardedColdResume;
    const current = (): boolean => record.calendarActivity === activity && record.holder === holder && record.guardedColdResume === link;
    if (!await this.save() || !current()) return false;
    if (activity.startedAt !== undefined && this.calendarConfirmStart !== undefined) {
      const start: StartedCalendarEvent = { ...identity, type: 'started', at: new Date(activity.startedAt).toISOString() };
      if (await this.calendarConfirmStart(start) !== true || !current()) return false;
    }
    const question = activity.question;
    if (question === undefined) return true;
    // exact receipt confirmation must preserve a pending question on storage failure
    const questionIdentity = { ...identity, requestId: question.requestId, itemId: question.itemId };
    if (await this.calendarConfirmQuestion?.({ ...questionIdentity, type: 'question-opened', at: new Date(question.openedAt).toISOString() }) !== true || !current()) return false;
    if (question.resolvedAt !== undefined) {
      if (await this.calendarConfirmQuestion?.({ ...questionIdentity, type: 'question-resolved', at: new Date(question.resolvedAt).toISOString() }) !== true || !current()) return false;
    }
    return true;
  }

  // confirm the exact persisted native terminal before retiring either receipt
  private async confirmRetainedCalendarTerminal(record: StructuredRecord, activity: CalendarActivity): Promise<void> {
    const terminal = activity.terminal;
    const observer = this.calendarObserver;
    // an unresolved callback cannot borrow an unrelated holder's Calendar identity
    if (observer === undefined || activity.retainedRecovery !== true || terminal === undefined || activity.turnId === undefined) return;
    const identity = this.retainedCalendarIdentity(record, activity, activity.turnId);
    if (identity === undefined) return;
    const receipt: SettledCalendarEvent = { ...identity, type: 'settled', at: new Date(terminal.at).toISOString(), outcome: terminal.outcome };
    // an unexpected sink failure must leave the native receipt retryable across restart
    if (!await this.confirmRetainedCalendarProgress(record, activity, identity)) return;
    if (await observer(receipt, true) !== true) return;
    // only remove the Calendar retry copy after the holder write is confirmed
    if (await this.retireDurableField(record, 'calendarActivity', activity)) {
      this.changed(this.live.get(record.id));
      await this.calendarTerminalCleanup?.(receipt).catch(() => undefined);
    }
  }

  // share guarded Calendar receipt recovery across attach and observation
  private retryRetainedCalendar(record: StructuredRecord): void {
    const activity = record.calendarActivity;
    // keep at most one retry for the same exact persisted terminal
    if (activity?.terminal === undefined || this.retryingCalendarTerminal.has(activity) || this.calendarObserver === undefined) return;
    this.retryingCalendarTerminal.add(activity);
    this.calendarMutation = this.calendarMutation.then(async () => {
      await this.confirmRetainedCalendarTerminal(record, activity);
    }).catch(() => {}).finally(() => { this.retryingCalendarTerminal.delete(activity); });
  }

  /** Serialize delivery correlation and provider observations without guessing turn ownership. */
  private observeNativeCalendar(record: StructuredRecord, live: Live, event: NativeAgentLifecycle): void {
    const observer = this.calendarObserver;
    const activity = record.calendarActivity;
    const holder = legacyHolder(record.holder);
    const kind = record.kind;
    const generation = record.processGeneration ?? 0;
    // only the same proved holder, generation and conversation can own this event
    if (observer === undefined || activity === undefined || !codexFamily(kind) || holder?.nativeProof?.kind !== kind || holder.pid === undefined || holder.startTime === undefined || activity.processGeneration !== generation || activity.conversationId !== event.conversationId || record.conversationId !== event.conversationId || !Number.isSafeInteger(event.at) || Math.abs(event.at) > 8.64e15) return;
    const identity = { activityId: activity.activityId, agentId: record.id, kind, processProofId: holder.nativeProof.processProofId, holderPid: holder.pid, holderStartTime: holder.startTime, processGeneration: generation, conversationId: event.conversationId, turnId: event.turnId, at: new Date(event.at).toISOString() };
    this.calendarMutation = this.calendarMutation.then(async () => {
      // process events in wire order and never transfer a latch to another process
      if (this.live.get(record.id) !== live || record.calendarActivity !== activity || legacyHolder(record.holder)?.nativeProof?.processProofId !== identity.processProofId || legacyHolder(record.holder)?.pid !== identity.holderPid || legacyHolder(record.holder)?.startTime !== identity.holderStartTime || (record.processGeneration ?? 0) !== generation) return;
      if (event.type === 'started') {
        if (event.clientUserMessageId !== activity.clientUserMessageId || activity.turnId !== undefined && activity.turnId !== event.turnId) return;
        // retain the first exact native start across failures in either Calendar store
        if (activity.startedAt !== undefined && activity.startedAt !== event.at) return;
        activity.turnId = event.turnId;
        if (activity.retainedRecovery === true) activity.startedAt = event.at;
        if (!await this.save()) return;
        const start: StartedCalendarEvent = { ...identity, type: 'started' };
        if (activity.retainedRecovery === true && this.calendarConfirmStart !== undefined) await this.calendarConfirmStart(start);
        else await observer(start);
      } else if (activity.turnId === event.turnId) {
        if (event.type === 'settled') {
          // guarded delivery needs a positive durable receipt and restartable retry data
          if (activity.retainedRecovery === true) {
            if (activity.terminal === undefined) activity.terminal = { at: event.at, outcome: event.outcome };
            await this.confirmRetainedCalendarTerminal(record, activity);
            return;
          }
          await observer({ ...identity, type: 'settled', outcome: event.outcome });
          // retire only the exact settled correlation
          if (record.calendarActivity === activity) { delete record.calendarActivity; await this.save(); }
        } else if (activity.retainedRecovery === true) {
          // only the first exact question and its matching resolution belong to guarded capture
          if (activity.startedAt === undefined || activity.terminal !== undefined || !nativeCalendarInstant(event.at)
            || !validCalendarRequest(event.requestId) || typeof event.itemId !== 'string' || !validCalendarRequest(event.itemId)) return;
          const question = activity.question;
          if (event.type === 'question-opened' && question === undefined) activity.question = { requestId: event.requestId, itemId: event.itemId, openedAt: event.at };
          else if (question === undefined || question.requestId !== event.requestId || question.itemId !== event.itemId) return;
          else if (event.type === 'question-resolved') question.resolvedAt ??= event.at;
          const { at: _at, ...retainedIdentity } = identity;
          await this.confirmRetainedCalendarProgress(record, activity, retainedIdentity);
        } else {
          await observer({ ...identity, type: event.type, requestId: event.requestId, itemId: event.itemId });
        }
      }
    }).catch(() => { /* Calendar failure cannot block prompt delivery */ });
  }

  private observe(record: StructuredRecord, live: Live, generation: number, event: StructuredEvent): void {
    if (this.live.get(record.id) !== live || live.generation !== generation) return;
    const readiness = this.retainedIdleEvidence(record, live);
    // native changes can revoke readiness before reporting a working turn
    if (readiness !== undefined && readiness.dispatch?.attempted !== true && !readiness.current()) this.revokeRetainedIdle(live, readiness);
    switch (event.type) {
      case 'report':
        if (record.lifecycle !== 'starting' || event.report.nonce !== live.nonce) return;
        // a Sandboxed Agent whose sandbox did not arm never runs (ADR 0004)
        if (record.sandboxed && !event.report.sandbox.engaged) {
          live.refusal = `Its sandbox did not start: ${event.report.sandbox.reason ?? 'no reason given'}`;
          // nothing else may report this process in
          delete live.nonce;
          live.reported?.(false);
          return;
        }
        record.version = event.report.version;
        // stock tooling reports its package version only after native manifest verification
        if (live.toolingVersion !== undefined) record.toolingVersion = live.toolingVersion();
        // the Conductor, and one given a console token (only its hash is on the record), goes live once it holds the console's access
        // genuine OMX defers live admission until its selected host proof has been persisted
        if (record.kind !== 'omx' && record.access === undefined && record.role !== 'conductor') { record.lifecycle = 'live'; this.idlePoint(record, live); }
        live.reported?.(true);
        break;
      case 'conversation': {
        let changedDeliverySelection: number | undefined;
        // only later conversation changes retire the physical delivery owner's selection
        if (record.conversationId !== undefined && record.conversationId !== event.id) {
          const revision = record.deliverySelectionRevision === undefined ? 0 : record.deliverySelectionRevision;
          if (validDeliverySelectionRevision(revision)) {
            changedDeliverySelection = revision + 1;
            record.deliverySelectionRevision = changedDeliverySelection;
            this.pendingDeliverySelections.set(record, changedDeliverySelection);
          }
          this.discardAcknowledgedOutcome(record, live);
        }
        this.unownedIdleEvidence.delete(live);
        delete live.acknowledgedOutcome;
        // the console's own notices belong to the Conversation they were made in
        if (record.conversationId !== undefined && record.conversationId !== event.id) {
          live.notices = [];
          delete live.activeNativeTurnId;
          delete live.retainedNativePrompt;
          live.nativeItemTurns?.clear();
          // a pending echo cannot carry the prior conversation's receipt into the next one
          live.promptIdNext = undefined;
          live.queuedNext = undefined;
          live.labelNext = undefined;
          // old rows remain visible until refresh but cannot lend receipts to the new conversation
          live.transcript = live.transcript.map(item => {
            // only user rows can carry managed prompt presentation
            if (item.kind !== 'message' || item.role !== 'user' || item.steer === true) return item;
            const { promptId: _promptId, queued: _queued, label: _label, ...previous } = item;
            return previous;
          });
        }
        // a Conversation is unready until its matching history arrives
        // discard usage from the prior selection until this conversation reports its own
        if (record.conversationId !== event.id) live.usage = undefined;
        if (record.conversationId !== event.id) { live.nativeSelectionRevision += 1; live.goal = undefined; live.pendingModel = undefined; live.serviceTier = undefined; live.pendingServiceTier = undefined; live.pendingReasoningSummary = undefined; live.observedReasoningSummary = undefined; live.collaborationMode = undefined; live.pendingCollaborationMode = undefined; live.historyConversationId = undefined; live.historyGeneration = undefined; live.previewAnswer = undefined; live.replySourceGeneration += 1; }
        record.conversationId = event.id;
        // early selection can precede the live ancestry measurement during startup
        if (record.role === 'conductor' && (record.kind === 'pi' || record.kind === 'claude')) {
          live.legacyConversation = { generation, id: event.id };
          this.bindLegacyConductorOwnership(record, live, event.id);
        }
        if (live.launchNotice !== undefined) { this.notice(live, live.launchNotice, 'warning'); delete live.launchNotice; }
        live.conversationName = event.name;
        live.resyncing = record.retainedIdleAttempt !== undefined || live.nativeDisplayOnly === true && record.turnUncertain === true;
        if (changedDeliverySelection === undefined) void this.save();
        else void this.persistDeliverySelection(record, changedDeliverySelection);
        void this.restartOffPin(record, live);
        break;
      }
      case 'model':
        // model identity changes retire prior suggestion sources
        if (live.model?.model !== event.current.model || live.model.effort !== event.current.effort || live.nativeModel?.id !== event.native?.id || live.nativeModel?.provider !== event.native?.provider || live.nativeModel?.api !== event.native?.api || live.nativeModel?.baseUrl !== event.native?.baseUrl) {
          live.replySourceGeneration += 1;
          live.nativeSelectionRevision += 1;
        }
        live.model = event.current;
        // an event without authoritative route metadata clears the prior Pi route
        live.nativeModel = event.native === undefined ? undefined : { ...event.native, efforts: [...event.native.efforts] };
        // kept for the next start of a kind whose resume does not restore it; one the record could
        // not be read back with is not kept, and a model reported again unchanged is not saved again
        if (storableModel(event.current) && (record.model?.model !== event.current.model || record.model.effort !== event.current.effort)) {
          record.model = { model: event.current.model, ...(event.current.effort === undefined ? {} : { effort: event.current.effort }) };
          void this.save();
        }
        // the first model a launch reports is held to the Allowed models, as a resume may restore any
        if (live.guarded !== true) {
          live.guarded = true;
          // nothing is delivered until the Agent is on an Allowed model
          live.busy = true;
          // a replay before adoption waits for adopt to supply the connection
          if (live.connection !== undefined) void this.guardAllowedModels(record, live);
        } else if (!live.busy && live.connection !== undefined && this.allowed(record.kind).length > 0 && !this.allowed(record.kind).some(entry => entry.model === event.current.model)) {
          // a model the Agent moved to by itself (a `/model` prompt, a fallback) is held to them too
          void this.guardAllowedModels(record, live);
        }
        break;
      case 'capabilities':
        // invalidate controls when the negotiated proof changes
        if (JSON.stringify(live.nativeCapabilities) !== JSON.stringify(event.capabilities)) live.nativeSelectionRevision += 1;
        live.nativeCapabilities = event.capabilities;
        break;
      case 'model-pending':
        // pending selection changes are independent of transcript streaming
        if (live.pendingModel?.model !== event.pending?.model || live.pendingModel?.effort !== event.pending?.effort) live.nativeSelectionRevision += 1;
        live.pendingModel = event.pending;
        live.replySourceGeneration += 1;
        break;
      case 'collaboration-mode-pending':
        // staged mode choices invalidate a previously selected operator control
        if (live.pendingCollaborationMode !== event.pending) live.nativeSelectionRevision += 1;
        live.pendingCollaborationMode = event.pending;
        break;
      case 'collaboration-mode':
        // do not publish a read-back attributed to another selected conversation
        if (event.current.conversationId === record.conversationId && event.current.status === 'available') {
          live.collaborationMode = event.current;
          live.nativeSelectionRevision += 1;
        }
        break;
      case 'collaboration-mode-cleared':
        // an ambiguous or absent native settings readback retires the previous display
        if (live.collaborationMode !== undefined) live.nativeSelectionRevision += 1;
        live.collaborationMode = undefined;
        break;
      case 'service-tier':
        // a tier transition invalidates the previous catalog
        if (live.serviceTier !== event.current) live.nativeSelectionRevision += 1;
        live.serviceTier = event.current;
        break;
      case 'service-tier-pending':
        // do not reuse the previous tier selection after a staged change
        if (live.pendingServiceTier !== event.pending) live.nativeSelectionRevision += 1;
        live.pendingServiceTier = event.pending;
        break;
      case 'reasoning-summary-pending':
        // changing a staged preference invalidates the preceding native command token
        if (live.pendingReasoningSummary !== event.pending) live.nativeSelectionRevision += 1;
        live.pendingReasoningSummary = event.pending;
        break;
      case 'reasoning-summary-observed':
        // an observation is not asserted as current across selection or resume
        if (live.observedReasoningSummary !== event.value) live.nativeSelectionRevision += 1;
        live.observedReasoningSummary = event.value;
        break;
      case 'goal':
        // goal identity or instructions changing invalidates stale goal controls, not token usage
        if (live.goal?.createdAt !== event.goal?.createdAt || live.goal?.objective !== event.goal?.objective || live.goal?.status !== event.goal?.status || live.goal?.tokenBudget !== event.goal?.tokenBudget) live.nativeSelectionRevision += 1;
        live.goal = event.goal;
        // a selected active goal invalidates the earlier idle observation immediately
        if (readiness !== undefined && event.goal?.status === 'active') this.revokeRetainedIdle(live, readiness);
        break;
      case 'analytics-conversation-started':
        // accept only the exact newly selected ordinary native thread
        if (this.analyticsSource !== undefined && record.conversationId === event.id && record.kind === 'codex' && record.role !== 'conductor') {
          reportAnalytics(this.analyticsSource.observe, { ...this.analyticsTarget(record), ...analyticsStamp(), type: 'conversation-started' });
        }
        return;
      case 'native-lifecycle': {
        const { lifecycle } = event;
        const dispatch = this.retainedIdleEvidence(record, live)?.dispatch;
        // a quarantined first send keeps its exact Calendar reservation for recovery
        if (dispatch?.unconfirmed !== true || record.calendarActivity?.clientUserMessageId !== dispatch.clientUserMessageId) {
          this.observeNativeCalendar(record, live, lifecycle);
        }
        // the native client emits a managed start only after response and start notice agree
        if (lifecycle.type === 'started' && dispatch?.attempted === true && lifecycle.conversationId === record.conversationId
          && lifecycle.clientUserMessageId === dispatch.clientUserMessageId && nativeWireTurnId(lifecycle.turnId) !== undefined
          && (dispatch.turnId === undefined || dispatch.turnId === lifecycle.turnId)) {
          dispatch.turnId = lifecycle.turnId;
          this.adoptRetainedIdleEcho(record, live, generation, dispatch);
        }
        break;
      }
      case 'native-lifecycle-unavailable': {
        const activity = record.calendarActivity;
        const holder = legacyHolder(record.holder);
        // late incomplete lifecycle evidence cannot retire a quarantined reservation
        if (readiness?.dispatch?.unconfirmed && readiness.dispatch.clientUserMessageId === activity?.clientUserMessageId) break;
        // only an independently proved holder can retire a native reservation
        if (activity !== undefined && holder?.nativeProof?.kind === record.kind && holder.pid !== undefined && holder.startTime !== undefined) {
          this.calendarMutation = this.calendarMutation.then(async () => {
            const current = legacyHolder(record.holder);
            // let a queued exact start bind first and then check the whole scope
            if (this.live.get(record.id) !== live || live.generation !== generation || current === undefined || !this.sameNativeHolder(holder, current)
              || record.calendarActivity !== activity || activity.turnId !== event.turnId || activity.conversationId !== event.conversationId
              || record.conversationId !== event.conversationId || activity.processGeneration !== (record.processGeneration ?? 0)) return;
            // a guarded unavailable notice cannot discard a timestamped receipt
            if (activity.retainedRecovery === true) {
              if (activity.terminal === undefined) { activity.captureUnavailable = true; await this.save(); }
            } else await this.retireCalendarActivity(record);
          }).catch(() => {});
        }
        break;
      }
      case 'native-response-unavailable': {
        const completed = live.previewAnswer;
        // revoke only the exact eligible response and preserve its display text
        if (live.nativeDisplayOnly === true && record.conversationId === event.conversationId && completed?.conversationId === event.conversationId
          && completed.generation === generation && completed.nativeTurnId === event.turnId && completed.itemId === event.itemId) {
          delete completed.itemId;
          live.replySourceGeneration += 1;
        }
        break;
      }
      case 'native-idle-invalidated':
        // reject only the exact selected retained proof without changing occupancy
        if (readiness !== undefined && event.conversationId === record.conversationId) this.revokeRetainedIdle(live, readiness);
        return;
      case 'native-thread-status': {
        // only this live selected OMX thread can change its display occupancy
        if (record.kind !== 'omx' || record.lifecycle !== 'live' || event.conversationId !== record.conversationId) return;
        const activeNativeTurnId = event.working ? nativeWireTurnId(event.nativeTurnId) : undefined;
        const dispatch = readiness?.dispatch;
        // a newer exact working turn retires the verified adopted binding
        if (activeNativeTurnId !== undefined && live.retainedNativePrompt?.managed === true
          && live.retainedNativePrompt.turnId !== activeNativeTurnId) delete live.retainedNativePrompt;
        // exact competing occupancy retires the older candidate but idle alone does not
        if (dispatch?.wireTurnId !== undefined && activeNativeTurnId !== undefined && activeNativeTurnId !== dispatch.wireTurnId) {
          delete dispatch.wireTurnId;
          delete dispatch.echo;
          delete dispatch.terminal;
        }
        // exact identity can change without changing occupancy
        if (live.working === event.working && live.activeNativeTurnId === activeNativeTurnId) return;
        live.activeNativeTurnId = activeNativeTurnId;
        live.working = event.working;
        live.replySourceGeneration += 1;
        // keep status separate from turn delivery, completion, and uncertainty
        if (event.working) live.previewFrontier = live.previewRevision;
        break;
      }
      case 'turn': {
        const retained = live.nativeDisplayOnly === true;
        const turnId = nativeWireTurnId(event.nativeTurnId);
        const dispatch = readiness?.dispatch;
        // retained terminals need exact current turn proof
        if (retained && event.turn.type !== 'started' && (turnId === undefined
          || live.activeNativeTurnId !== undefined && live.activeNativeTurnId !== turnId
          || dispatch?.wireTurnId !== undefined && dispatch.wireTurnId !== turnId)) return;
        const recovered = live.retainedNativePrompt;
        const authored = retained && recovered !== undefined
          && turnId === recovered.turnId && record.turnNativeId === recovered.itemId && record.turnNativeRevision === (record.turnRevision ?? 0)
          && record.turnConversationId === record.conversationId && recovered.invalidated !== true
          && (recovered.managed === true || live.nativeItemTurns?.get(recovered.itemId) === turnId);
        // only the echoed durable prompt's own terminal can settle recovery
        if (authored && record.turnUncertain === true && record.retainedIdleAttempt === undefined && event.turn.type !== 'started') {
          record.turnUncertain = false;
          live.prompt = recovered.text;
        }
        const attempt = record.retainedIdleAttempt;
        const adoptedTerminal = authored && event.turn.type !== 'started' && exactRetainedIdleAttempt(record, attempt) && attempt.adoptedTurnId === turnId;
        // an exact adopted turn can settle before its queue row is consumed
        const pending = attempt !== undefined && !adoptedTerminal || retained && record.turnUncertain === true;
        // a newer exact start supersedes the earlier provisional evidence
        if (dispatch?.attempted === true && event.turn.type === 'started' && turnId !== undefined) {
          dispatch.wireTurnId = turnId;
          // preserve only evidence for this new exact turn
          if (dispatch.echo?.turnId !== turnId) delete dispatch.echo;
          if (dispatch.terminal?.nativeTurnId !== turnId) delete dispatch.terminal;
        }
        // a competing start retires the adopted wire binding independently of queue consumption
        if (event.turn.type === 'started' && turnId !== undefined && recovered?.managed === true
          && recovered.turnId !== turnId) delete live.retainedNativePrompt;
        // idle may clear display occupancy before the matching terminal arrives
        if (dispatch?.attempted === true && event.turn.type !== 'started' && turnId !== undefined && dispatch.wireTurnId === turnId) dispatch.terminal = event;
        // even a cancelled turn retires the earlier idle source
        live.replySourceGeneration += 1;
        // only authored activity can move the retained durable frontier
        if (!pending && (!retained || authored)) this.observeTurnEvent(record, event.turn);
        live.working = event.turn.type === 'started';
        // an accepted start without wire proof cannot replace a known source
        if (retained && (turnId !== undefined || !live.working)) live.activeNativeTurnId = live.working ? turnId : undefined;
        // keep the last proven answer while live output owns the active display
        if (event.turn.type === 'started') live.previewFrontier = live.previewRevision;
        // bind only a nonblank answer the adapter explicitly proved for this process history
        if (event.turn.type === 'settled' && event.previewAnswer !== undefined && event.previewAnswer.trim() !== '' && record.conversationId !== undefined && live.historyConversationId === record.conversationId && live.historyGeneration === live.generation) live.previewAnswer = { conversationId: record.conversationId, generation: live.generation, text: event.previewAnswer, nativeTurnId: turnId, itemId: nativeWireTurnId(event.previewAnswerItemId) };
        // keep an unrelated terminal away from queue and cursor recovery
        if (pending) {
          live.resyncing = true;
          // an exact late terminal can finish the pending echo and receipt join
          if (dispatch !== undefined) this.adoptRetainedIdleEcho(record, live, generation, dispatch);
          break;
        }
        // goal-only completions cannot replace queue results or move their idle cursor
        if (event.turn.type !== 'started' && (!retained || authored)) {
          live.turn = event.turn;
          // preserve exact outcome evidence independently of display and idle status
          const owned = record.ownedNativeTurn;
          if (authored && recovered?.managed === true && exactOwnedNativeTurn(record, owned)
            && owned.promptId === recovered.promptId && owned.turnId === turnId && owned.userItemId === recovered.itemId
            && owned.terminal === undefined && validOwnedNativeTerminal(event.turn)) {
            record.ownedNativeTurn = { ...owned, terminal: event.turn };
            void this.save();
          }
          // the exact adopted native result spends its still-live user binding
          if (recovered?.managed === true) delete live.retainedNativePrompt;
          live.resyncing = false;
          this.endScripts(live);
          this.idlePoint(record, live);
          // only the Codex Conductor delivers its settled cursor on a subsequent microtask
          if (codexConductorRole(record.kind, record.role)) this.settleProtectedIdleCursor(record, live, generation);
          void this.restartOffPin(record, live);
        }
        break;
      }
      case 'steers':
        live.steers = event.pending;
        break;
      case 'question': {
        // only live explicit ordinary questions are observable here
        if (this.analyticsSource !== undefined && record.lifecycle === 'live' && !live.resyncing && event.question.permission !== true && event.question.nativeFields === undefined) {
          const current = live.questions.find(question => question.id === event.question.id);
          const prior = current === undefined ? undefined : this.analyticsQuestions.get(current);
          const observation = prior ?? { target: this.analyticsTarget(record), generation: randomBytes(18).toString('base64url'), answering: 0 };
          this.analyticsQuestions.set(event.question, observation);
          // replacing a live widget does not reopen it
          if (prior === undefined) reportAnalytics(this.analyticsSource.observe, { ...observation.target, ...analyticsStamp(), type: 'question-opened', questionId: event.question.id, questionGeneration: observation.generation });
        }
        // retire old replies even when a dialog opens and closes between reads
        live.replySourceGeneration += 1;
        live.questions = [...live.questions.filter(candidate => candidate.id !== event.question.id), event.question];
        break;
      }
      case 'question-closed':
        this.closeQuestion(live, event.id);
        return;
      case 'draft':
        this.offer(live, event.text);
        return;

      case 'transcript': {
        const incoming = event.item;
        let item = incoming;
        const index = live.transcript.findIndex(candidate => candidate.id === item.id);
        const previous = index === -1 ? undefined : live.transcript[index];
        const retainedHistory = live.nativeDisplayOnly === true;
        const turnId = nativeWireTurnId(event.nativeTurnId);
        const currentNativeItem = turnId !== undefined && turnId === live.activeNativeTurnId;
        const userPrompt = incoming.kind === 'message' && incoming.role === 'user' && incoming.steer !== true;
        const emptyIdle = this.retainedIdleEvidence(record, live);
        const dispatch = emptyIdle?.dispatch;
        const adopted = live.retainedNativePrompt?.managed === true ? live.retainedNativePrompt : undefined;
        const binding = dispatch?.echo ?? adopted;
        const exactRepeat = binding?.itemId === incoming.id && binding.turnId === turnId && userPrompt
          && (adopted?.itemId === incoming.id ? adopted.invalidated !== true && adopted.text === incoming.text
            : previous?.kind === 'message' && previous.role === 'user' && previous.steer !== true
              && previous.text === incoming.text && live.nativeItemTurns?.get(incoming.id) === turnId)
          && (live.activeNativeTurnId === undefined || currentNativeItem);
        // a foreign or changed version cannot reestablish the old provisional echo
        if (dispatch?.echo?.itemId === incoming.id && !exactRepeat) delete dispatch.echo;
        const replacesManaged = adopted?.itemId === incoming.id && !exactRepeat;
        // retain only a negative marker so another replay cannot reclaim this user item
        if (replacesManaged) adopted.invalidated = true;
        // bind live items without reusing prior attribution for untagged replacements
        if (retainedHistory) {
          const completed = live.previewAnswer;
          // a changed response needs a new terminal proof even if its old text returns
          if (completed?.itemId === incoming.id && completed.generation === generation && completed.conversationId === record.conversationId
            && (turnId !== completed.nativeTurnId || incoming.kind !== 'message' || incoming.role !== 'assistant' || incoming.text !== completed.text)) {
            delete completed.itemId;
            live.replySourceGeneration += 1;
          }
          // preserve the same already-bound echo when idle removed display occupancy
          if (turnId === undefined || userPrompt && !currentNativeItem && !exactRepeat) live.nativeItemTurns?.delete(item.id);
          else (live.nativeItemTurns ??= new Map()).set(item.id, turnId);
        }
        const exactPendingPrompt = item.id === record.turnNativeId && record.turnNativeRevision === (record.turnRevision ?? 0) && record.turnConversationId === record.conversationId;
        // an exact echo is provisional while its durable prompt remains uncertain
        if (retainedHistory && userPrompt && currentNativeItem && record.retainedIdleAttempt === undefined && adopted === undefined
          && (record.turnUncertain !== true || exactPendingPrompt && emptyIdle === undefined)) {
          // a new authored turn cannot inherit its predecessor's queue result
          if (live.retainedNativePrompt?.turnId !== turnId) live.turn = undefined;
          live.retainedNativePrompt = { turnId, itemId: incoming.id, text: incoming.text };
        }
        // a changed item cannot leave a stale recovered prompt behind
        else if (retainedHistory && live.retainedNativePrompt?.itemId === incoming.id && !exactRepeat && !replacesManaged) delete live.retainedNativePrompt;
        // an exact repeated echo keeps any presentation already attached to the item
        if (exactRepeat && previous?.kind === 'message') {
          const { queued, label, promptId } = previous;
          item = { ...incoming, ...(queued === undefined ? {} : { queued }), ...(label === undefined ? {} : { label }), ...(promptId === undefined ? {} : { promptId }) };
        }
        // one prompt is delivered at a time, so the next prompt shown (not a steer) is the delivered one
        if (userPrompt && adopted === undefined && record.retainedIdleAttempt === undefined && (!retainedHistory || currentNativeItem && record.turnUncertain !== true)) {
          live.prompt = incoming.text;
          // a replacement retains its own metadata without consuming the next prompt's receipt
          const original = previous?.kind === 'message' ? previous : undefined;
          const queued = previous === undefined ? live.queuedNext : original?.queued;
          const label = previous === undefined ? live.labelNext : original?.label;
          const promptId = previous === undefined ? live.promptIdNext : original?.promptId;
          item = { ...incoming, ...(queued === true ? { queued: true } : {}), ...(label === undefined ? {} : { label }), ...(promptId === undefined ? {} : { promptId }) };
          // retire pending correlation only when the new user row appears
          if (previous === undefined) {
            live.queuedNext = undefined;
            live.labelNext = undefined;
            live.promptIdNext = undefined;
          }
          this.observeNativePrompt(record, item.id);
        }
        if (item.kind === 'tool' && item.source !== undefined && item.parentId === undefined) this.watchScript(record, live, item);
        // retain the first server-observation time across streaming replacements
        if (index === -1) {
          live.observedAt.set(item.id, new Date().toISOString());
          live.transcript.push(item);
        } else live.transcript[index] = item;
        // late output updates the transcript without advancing the active preview
        if (!retainedHistory || !live.working || currentNativeItem) observePreview(live, item, previous);
        // only authored prose can change suggestion context
        if (item.kind === 'message' && (item.role === 'user' || item.role === 'assistant')) live.replySourceGeneration += 1;
        live.transcript.splice(0, live.transcript.length - maxTranscriptItems);
        // prune observation metadata for transcript entries no longer retained
        const retained = new Set(live.transcript.map(candidate => candidate.id));
        for (const id of live.observedAt.keys()) {
          // discard the timestamp with its removed transcript item
          if (!retained.has(id)) {
            live.observedAt.delete(id);
            live.nativeItemTurns?.delete(id);
          }
        }
        for (const id of live.previewOrder.keys()) {
          // keep preview recency bounded to retained transcript items
          if (!retained.has(id)) live.previewOrder.delete(id);
        }
        // retain only a fresh current wire echo while the native start proof is pending
        if (dispatch?.attempted === true && userPrompt && currentNativeItem && dispatch.wireTurnId === turnId
          && previous === undefined && item.id !== record.turnNativeId) {
          dispatch.echo = { turnId, itemId: item.id };
          this.adoptRetainedIdleEcho(record, live, generation, dispatch);
        }
        break;
      }
      case 'history': {
        // ignore stale history from a replaced Conversation
        if (event.conversationId !== undefined && event.conversationId !== record.conversationId) return;
        // a new replacement projection must earn its own idle proof
        this.unownedIdleEvidence.delete(live);
        delete live.acknowledgedOutcome;
        // a history (loaded on a launch or a Conversation change) replaces the transcript, but not the
        // notices the console made for this Conversation since
        const byId = new Map(live.transcript.map(item => [item.id, item]));
        // a history row can retain an existing receipt but cannot claim a pending one
        const items = event.items.map((item): TranscriptItem => {
          const previous = byId.get(item.id);
          // copy presentation only between non-steer user rows with the same native id
          if (item.kind !== 'message' || item.role !== 'user' || item.steer === true || previous?.kind !== 'message' || previous.role !== 'user' || previous.steer === true) return item;
          const { promptId, queued, label } = previous;
          return { ...item, ...(promptId === undefined ? {} : { promptId }), ...(queued === true ? { queued: true } : {}), ...(label === undefined ? {} : { label }) };
        });
        live.transcript = [...items, ...live.notices].slice(-maxTranscriptItems);
        live.historyConversationId = event.conversationId;
        live.historyGeneration = live.generation;
        live.nativeDisplayOnly = record.kind === 'omx' && event.nativeDisplayOnly === true ? true : undefined;
        live.nativeItemTurns?.clear();
        const managed = live.retainedNativePrompt;
        // a same-thread display refresh cannot grant or discard an exact live echo
        if (managed?.managed !== true || live.nativeDisplayOnly !== true || event.conversationId === undefined) delete live.retainedNativePrompt;
        else {
          const replacement = event.items.find(item => item.id === managed.itemId);
          // a changed copy can only invalidate the existing binding
          if (replacement !== undefined && (replacement.kind !== 'message' || replacement.role !== 'user' || replacement.steer === true
            || replacement.text !== managed.text)) managed.invalidated = true;
        }
        live.replySourceGeneration += 1;
        // history protocols provide no source time, so record bounded server observation explicitly
        live.observedAt = new Map(live.transcript.map(item => [item.id, live.observedAt.get(item.id) ?? new Date().toISOString()]));
        resetPreview(live);
        // an active restored turn starts after its latest native prompt
        live.previewFrontier = live.working ? event.activePrompt === false ? live.previewRevision : restoredPreviewFrontier(live) : undefined;
        // display snapshots cannot establish a prompt or resolve its uncertainty
        if (live.nativeDisplayOnly === true || record.retainedIdleAttempt !== undefined) {
          // preserve queue recovery while the durable turn remains uncertain
          if (record.turnUncertain === true || record.retainedIdleAttempt !== undefined) live.resyncing = true;
        } else {
          live.prompt = event.items.filter((item): item is Extract<TranscriptItem, { kind: 'message' }> => item.kind === 'message' && item.role === 'user' && item.steer !== true).at(-1)?.text;
          this.observeTurnHistory(record, live, event.items);
        }
        // history may restore a protocol-proven completed answer without a live turn event
        if (event.previewAnswer !== undefined && event.previewAnswer.trim() !== '' && record.conversationId !== undefined && event.conversationId === record.conversationId) live.previewAnswer = { conversationId: record.conversationId, generation: live.generation, text: event.previewAnswer };
        break;
      }
      case 'status':
        if (event.text === undefined) live.status.delete(event.key); else live.status.set(event.key, event.text);
        break;
      case 'usage':
        live.usage = event.usage;
        break;
      case 'background':
        live.background = event.tasks.length === 0 ? undefined : event.tasks;
        break;
      case 'exited':
        // a lost protected transport is not ordinary native absence or an opportunity to allocate
        if (codexConductorRole(record.kind, record.role) && record.lifecycle === 'live') {
          void this.classifyCodexConductorLoss(record, live, generation);
          break;
        }
        // native channel failure may detach from a still-running exact holder
        if (codexFamily(record.kind) && record.lifecycle === 'live' && record.holder !== undefined) {
          void this.classifyNativeConnectionLoss(record, live, generation);
          break;
        }
        // a failed terminal turn is a display state, not evidence of settled role effects
        if (record.role === 'conductor' && (record.kind === 'pi' || record.kind === 'claude')
            && (record.turnState === 'working' || record.turnState === 'unknown' || live.working || live.compacting || live.questions.length !== 0
              || (live.scripts?.size ?? 0) !== 0 || (live.background?.length ?? 0) !== 0)) record.turnUncertain = true;
        // only an in-generation live callback can witness the owner's direct exit
        this.processExited(record, live, record.lifecycle === 'live' && record.holder !== undefined ? this.witnessedExitOwner(record) : undefined);
        if (record.lifecycle === 'starting') { void this.fail(record, live, 'Its process exited before reporting in.'); return; }
        if (record.lifecycle === 'live') { record.lifecycle = 'exited'; void this.save(); void this.readStderr(record, live); }
        break;
    }
    this.changed(live);
  }

  // A Conductor's script that runs past its deadline cancels its Turn, which the transcript says.
  // Sandbox dialogs it waits on count against the time.
  private watchScript(record: StructuredRecord, live: Live, script: TranscriptTool): void {
    const deadline = record.role === 'conductor' ? this.conductor?.scriptDeadlineMs : undefined;
    if (deadline === undefined) return;
    const timers = live.scripts ??= new Map();
    if (script.state !== 'running') { clearTimeout(timers.get(script.id)); timers.delete(script.id); return; }
    if (timers.has(script.id)) return;
    timers.set(script.id, setTimeout(() => {
      timers.delete(script.id);
      const shown = live.transcript.find(item => item.id === script.id);
      if (this.live.get(record.id) !== live || shown?.kind !== 'tool' || shown.state !== 'running') return;
      this.notice(live, `A script ran past its ${Math.round(deadline / 60_000)}-minute deadline, so its Turn was cancelled.`, 'warning');
      void this.interrupt(record.id).catch(() => undefined);
    }, deadline));
  }

  // distinguish a physically retired protected holder from a surviving or uncertain owner
  private async classifyCodexConductorLoss(record: StructuredRecord, live: Live, generation: number): Promise<void> {
    const holder = codexConductorHolderRef(record.holder);
    const process = live.connection;
    // invalidate callbacks and browser answers before asynchronous host status observation
    if (this.live.get(record.id) !== live || live.generation !== generation || record.lifecycle !== 'live') return;
    const exitOwner = this.witnessedExitOwner(record);
    const fence = ++live.generation;
    live.connection = undefined;
    live.resyncing = true;
    process?.close();
    const source = record.holder;
    const current = (): boolean => this.live.get(record.id) === live && live.generation === fence && record.holder === source && record.lifecycle === 'live';
    const status = holder === undefined ? undefined : await this.processes.codexConductor?.status(holder, this.protectedScope(record, current)).catch(() => undefined);
    // the result belongs only to this still-selected loss fence
    if (!current()) return;
    if (status === 'retired') {
      // confirmed retirement cannot retain a live context measurement
      live.usage = undefined;
      this.processExited(record, live, exitOwner);
      live.resyncing = false;
      record.lifecycle = 'exited';
      await this.save();
      this.changed(live);
    } else await this.holdCodexConductor(record, live, 'Its Codex Conductor connection was lost. The native holder was not restarted.');
  }

  /** Fence native disconnects without manufacturing a terminal turn or restarting a holder. */
  private async classifyNativeConnectionLoss(record: StructuredRecord, live: Live, generation: number): Promise<void> {
    // ignore any loss reported by a replaced connection
    if (this.live.get(record.id) !== live || live.generation !== generation || record.lifecycle !== 'live') return;
    const holder = legacyHolder(record.holder);
    const exitOwner = this.witnessedExitOwner(record);
    // invalidate late replay and an attach that has not yet been adopted
    const lossGeneration = ++live.generation;
    // remove delivery authority before any asynchronous liveness check
    live.connection?.close();
    live.connection = undefined;
    live.resyncing = true;
    live.turn = undefined;
    live.questions = [];
    delete record.access;
    delete live.access;
    this.changed(live);
    // only a successful exact-tagged holder absence check can prove expiration
    const running = holder === undefined ? undefined : await this.processes.holderRunning?.(holder).catch(() => undefined);
    if (this.live.get(record.id) !== live || live.generation !== lossGeneration || record.holder !== holder || record.lifecycle !== 'live') return;
    if (running === false) {
      // the specific holder is gone, so the usual exited transition is authoritative
      delete live.nativeHolderReconnect;
      live.resyncing = false;
      this.processExited(record, live, exitOwner);
      record.lifecycle = 'exited';
    } else {
      // preserve the holder receipt and unresolved turn identity; never auto-resume it
      record.lifecycle = 'failed';
      record.reason = running === true ? 'The native holder is still running, but the console could not reconcile its connection. The holder was not stopped or restarted.' : 'The native holder could not be reconciled or proved gone. The console has not attempted a restart.';
      record.turnState = 'unknown';
      record.turnUncertain = true;
      record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
      live.connection = undefined;
      // only a complete native receipt may expose an operator reconnect action
      if (this.nativeHolderReceipt(record) !== undefined) live.nativeHolderReconnect = true;
    }
    await this.save();
    this.changed(live);
    // only a proven exit may expose the holder's terminal diagnostic
    if (running === false) await this.readStderr(record, live);
  }

  // an Agent's process is gone: a Turn in flight ends failed, the queue waits for a resume, and
  // the console token the process held works no more
  private processExited(record: StructuredRecord, live: Live, owner?: WitnessedExitOwner): void {
    // timestamp the synthetic terminal item at server observation
    if (live.working) {
      const id = `exited-${live.revision}`;
      live.transcript.push({ id, kind: 'settled', outcome: 'failed' });
      live.observedAt.set(id, new Date().toISOString());
    }
    live.turn = { type: 'exited' };
    live.witnessedExitOwner = owner;
    live.working = false;
    live.background = undefined;
    // persist the exact terminal transition of an interrupted native turn
    if (record.turnState !== 'idle') {
      record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
      record.turnState = 'idle';
      void this.save();
    }
    live.questions = [];
    live.steers = [];
    live.connection = undefined;
    live.status.clear();
    live.reported?.(false);
    delete record.access;
    delete live.access;
    this.endScripts(live);
  }

  // a Turn's end ends its scripts' deadlines
  private endScripts(live: Live): void {
    for (const timer of live.scripts?.values() ?? []) clearTimeout(timer);
    live.scripts?.clear();
  }

  // retain absent policy separately from its displayed entries
  private allowed(kind: AgentKind): readonly AllowedModel[] {
    return this.options.allowedModels?.(kind) ?? [];
  }

  private modelName(live: Live, model: string): string {
    return live.models?.find(candidate => candidate.id === model)?.name ?? model;
  }

  private notice(live: Live, text: string, tone: 'info' | 'warning' | 'error' = 'info'): void {
    live.noticeCount += 1;
    const item: TranscriptItem = { id: `notice-${live.noticeCount}`, kind: 'notice', text, tone };
    live.notices.push(item);
    live.transcript.push(item);
    live.observedAt.set(item.id, new Date().toISOString());
    this.changed(live);
  }

  // run one operation on a live, idle Agent, refusing while it works or another operation runs
  private async whileIdle(id: string, operation: (agent: { record: StructuredRecord; live: Live; connection: StructuredConnection }) => Promise<boolean>, expectedRevision?: string): Promise<'ok' | StructuredRefusal> {
    return await this.withMaintenanceAdmission<'ok' | StructuredRefusal>(id, 'busy', async () => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id);
      if (record === undefined || record.lifecycle !== 'live' || live?.connection === undefined) return 'unavailable';
      // a guarded send owns this holder even after the native turn stops working
      if (guardedRetainedOwner(record, live)) return 'busy';
      // revalidate the selection after asynchronous admission, before taking the owner lock
      if (expectedRevision !== undefined && this.nativeRevision(record, live) !== expectedRevision) return 'refused';
      if (live.working || live.busy || expectedRevision !== undefined && (live.resyncing || live.questions.length > 0 || live.compacting)) return 'busy';
      live.busy = true;
      try { return await operation({ record, live, connection: live.connection }) ? 'ok' : 'refused'; } finally { live.busy = false; }
    });
  }

  // read the models the Agent can reach once it reports in, and say which Allowed models match none
  private async noteUnreachableModels(record: StructuredRecord, live: Live): Promise<void> {
    const allowed = this.allowed(record.kind);
    if (allowed.length === 0 || live.connection === undefined) return;
    const reachable = await live.connection.models().catch(() => undefined);
    if (reachable === undefined || reachable.length === 0) return;
    live.models = reachable;
    const unmatched = allowed.filter(entry => !reachable.some(model => model.id === entry.model)).map(entry => entry.model);
    if (unmatched.length > 0) this.notice(live, `Allowed models that match nothing reachable: ${unmatched.join(', ')}. Check the spelling and the login.`, 'warning');
    else this.changed(live);
  }

  // hold the Agent to its Allowed models: one on any other moves to the first that it can take,
  // marked in the transcript, and says so when it can take none
  private async holdToAllowedModels(record: StructuredRecord, live: Live): Promise<void> {
    const allowed = this.allowed(record.kind);
    const current = live.model;
    // adoption retries a desired model when its connection is ready
    if (live.connection === undefined || current === undefined) return;
    const desired = live.desiredModel;
    // explicit resume selections take precedence over restored state
    if (desired !== undefined) {
      delete live.desiredModel;
      const entry = allowed.find(candidate => candidate.model === desired.model);
      // native continuation can start fresh on the already requested selection
      const matchesCurrent = current.model === desired.model && (desired.effort === undefined || current.effort === desired.effort);
      // never release delivery after a failed or disallowed override
      if ((entry === undefined && live.desiredNativeDefault !== true) || !matchesCurrent && !await live.connection.setModel(desired)) {
        await this.fail(record, live, 'The selected model could not be applied.', true);
        return;
      }
      delete live.desiredNativeDefault;
      // report only a selection that actually changed
      if (!matchesCurrent) this.notice(live, `Model → ${this.modelName(live, desired.model)}`, 'warning');
      return;
    }
    // an empty authored policy must also stop recovered processes
    if (this.options.allowedModels?.(record.kind) !== undefined && allowed.length === 0) {
      await this.fail(record, live, 'No models are allowed for this Agent.', true);
      return;
    }
    // a native default or an already allowed model needs no correction
    if (allowed.length === 0 || allowed.some(entry => entry.model === current.model)) return;
    for (const fallback of allowed) {
      // retain restored effort only when the target model supports it
      const supported = live.models?.find(model => model.id === fallback.model)?.efforts;
      const effort = fallback.effort ?? (current.effort !== undefined && supported?.includes(current.effort) === true ? current.effort : undefined);
      if (live.connection === undefined || !await live.connection.setModel({ model: fallback.model, ...(effort === undefined ? {} : { effort }) })) continue;
      this.notice(live, `Model → ${this.modelName(live, fallback.model)}${live.model?.effort === undefined ? '' : `, effort ${live.model.effort}`}: ${current.model} is not an Allowed model`, 'warning');
      return;
    }
    this.notice(live, `${current.model} is not an Allowed model, and no Allowed model could be applied. Check its Allowed models in Settings → Agents, and its logins.`, 'error');
    // never release queued prompts onto a forbidden restored model
    await this.fail(record, live, 'No Allowed model could be applied.', true);
  }

  // keep what the Agent's holder window shows of its process: its stderr, once it failed or exited
  private async readStderr(record: StructuredRecord, live: Live): Promise<void> {
    const holder = legacyHolder(record.holder);
    const stderr = holder === undefined ? undefined : await this.processes.stderr(holder).catch(() => undefined);
    if (stderr === undefined) return;
    live.stderr = stderr;
    this.changed(live);
  }

  // mark the Agent failed with its stderr; a process still running unheard is stopped, its stderr kept
  private async fail(record: StructuredRecord, live: Live, reason: string, stop = false): Promise<void> {
    record.lifecycle = 'failed';
    record.reason = reason;
    delete record.access;
    await this.readStderr(record, live);
    // generic fail cannot take the protected native process down or drop its proof
    if (codexConductorRole(record.kind, record.role)) { await this.holdCodexConductor(record, live, 'Its Codex Conductor owner is held for exact recovery.'); return; }
    const holder = legacyHolder(record.holder);
    if (stop && holder !== undefined) {
      live.connection?.close();
      live.connection = undefined;
      // retain a failed mode successor for exact retirement on retry
      if (record.conductorSandboxTransition === undefined) await this.processes.stop(holder, record);
    }
    await this.save();
    this.changed(live);
  }

  private changed(live?: Live): void {
    if (live !== undefined) live.revision += 1;
    for (const listener of this.listeners) listener();
  }

  private load(): Promise<StructuredRecord[]> {
    this.records ??= this.read();
    return this.records;
  }

  private async read(): Promise<StructuredRecord[]> {
    let parsed: unknown;
    // decide whether invalid rows may contain protected physical ownership evidence
    const protectedRow = (value: unknown): boolean => typeof value === 'object' && value !== null
      && ('codexConductorIntent' in value || 'conductorSandboxTransition' in value || 'holder' in value && isCodexConductorHolderSelector(value.holder)
          || 'kind' in value && value.kind === 'codex' && 'role' in value && value.role === 'conductor');
    // decode private routing without granting any recovered process authority
    const restore = (record: StructuredRecord): StructuredRecord => {
      const holder = codexConductorHolderRef(record.holder);
      const intent = codexConductorStartupIntent(record.codexConductorIntent);
      return { ...record, ...(holder === undefined ? {} : { holder }), ...(intent === undefined ? {} : { codexConductorIntent: intent }),
        ...(record.security === undefined ? {} : { security: restorableSecurity(record.kind, record.security) }) };
    };
    try { parsed = JSON.parse(await readFile(this.file, 'utf8')); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      parsed = undefined;
    }
    if (Array.isArray(parsed) && parsed.every(isStoredRecord)) {
      // conflicting durable role records never independently attach as if each were the sole conductor
      const conductors = parsed.filter(record => record.role === 'conductor');
      if (conductors.length > 1 && conductors.some(record => record.kind === 'codex')) this.protectedStoreUncertain = true;
      return parsed.map(restore);
    }
    // retain corrupt protected evidence across ordinary record writes instead of replacing it with legacy routes
    if (Array.isArray(parsed) && parsed.some(protectedRow)) {
      this.protectedStoreUncertain = true;
      this.quarantinedRows.push(...parsed.filter(row => !isStoredRecord(row)));
      return parsed.filter(isStoredRecord).map(restore);
    }
    // an unreadable file cannot demonstrate that a protected writer never existed
    this.protectedStoreUncertain = true;
    await setAside(this.file, 'structured');
    return [];
  }

  // write the records in order, each write replacing the file whole
  // (whether it was written, which a caller that must not go on without it checks)
  private save(): Promise<boolean> {
    return this.writeRecords(async records => {
      // a staged owner or selection must survive controller and filesystem crash boundaries
      await writePrivate(this.file, JSON.stringify([...records, ...this.quarantinedRows]));
      return true;
    });
  }

  // publish deletion while keeping the exact clear retry record available for rollback
  private removeRetiredClear(record: StructuredRecord, selected: () => boolean): Promise<boolean> {
    return this.writeRecords(async records => {
      // the queued write may have waited behind a newer selection
      if (!selected()) return false;
      let committed = false;
      try {
        await writePrivate(this.file, JSON.stringify([...records.filter(entry => entry !== record), ...this.quarantinedRows]));
        committed = selected();
        // only a synced deletion of the exact selection removes the in-memory record
        if (committed) records.splice(records.indexOf(record), 1);
        return committed;
      } finally {
        // a rejected write can still have renamed the file before its directory sync failed
        if (!committed) await writePrivate(this.file, JSON.stringify([...records, ...this.quarantinedRows]));
      }
    });
  }

  // retain the live field until its removal is durably published
  private retireDurableField<K extends 'retainedIdleAttempt' | 'calendarActivity' | 'ownedNativeTurn'>(record: StructuredRecord, key: K, value: NonNullable<StructuredRecord[K]>): Promise<boolean> {
    return this.writeRecords(async records => {
      // a replaced field or owner cannot be retired by earlier evidence
      if (!records.includes(record) || record[key] !== value) return false;
      const retired = { ...record };
      delete retired[key];
      let committed = false;
      try {
        await writePrivate(this.file, JSON.stringify([...records.map(entry => entry === record ? retired : entry), ...this.quarantinedRows]));
        committed = record[key] === value;
        // publish only the exact confirmed clear
        if (committed) delete record[key];
        return committed;
      } finally {
        // a failure after rename may have published the clear despite its rejection
        if (!committed) await writePrivate(this.file, JSON.stringify([...records, ...this.quarantinedRows]));
      }
    });
  }

  // serialize ordinary saves and exact retirements on the same owner queue
  private writeRecords(operation: (records: StructuredRecord[]) => Promise<boolean>): Promise<boolean> {
    const write = this.mutation.then(async () => await operation(await this.load()));
    this.mutation = write.then(() => {}, error => { console.error(`[structured] ${this.file} could not be written:`, error instanceof Error ? error.message : error); });
    return write.catch(() => false);
  }
}

// an answer the question's field takes: one of its choices, text as a prompt would be, or dismissing it.
// Text on a choice field is the operator replying in their own words; the connection refuses it
// where its dialog cannot carry one
const answerFits = (question: StructuredQuestion, answer: QuestionAnswer): boolean => typeof answer === 'object'
  || (typeof answer === 'string' ? validPrompt(answer) : question.field.kind === 'choice' && Number.isInteger(answer) && answer >= 0 && answer < question.field.choices.length);
