import { analyticsStamp, NativeAnalyticsAttempt, type AnalyticsNativeObserver, type AnalyticsTool } from '../analytics/sources.js';
import { createHash, randomUUID } from 'node:crypto';
import type { PromptCommand } from '../adapters/types.js';
import { hasNativeOmxWorkflowHookFloor } from '../adapters/native-omx-hooks.js';
import { nativeSkillSelection } from './native-skill-selection.js';
import type { NativePromptCorrelation } from './structured.js';
import { readStockConfigControl } from '../commands/stock-config-controls.js';
import { stockManagementReadRequest, stockManagementReadResult, stockManagementEffectBlocker } from '../commands/stock-management-controls.js';
import { CodexLineClient, CodexRpcRequestError, nativeCodexAnswers, nativeCodexApproval, nativeCodexApprovalDecision, nativeCodexInteractiveRequest, type CodexRpcId, type CodexRpcNotification, type CodexServerRequest, type NativeCodexAnswers, type NativeCodexInteractiveRequest } from './codex.js';
import { stockOmxActivationInput, verifyStockOmxActivation, type StockOmxActivation } from './stock-omx-activation.js';
import { createStockOmxDeviceLogin, StockOmxDeviceLoginError, type StockOmxDeviceLoginController, type StockOmxDeviceLoginDriver } from './stock-omx-device-login.js';
import { createStockOmxSandboxProbe, type StockOmxSandboxProbeController, type StockOmxSandboxProbeDriver } from './stock-omx-sandbox-probe.js';
import { createStockOmxWorkflowCancel, type StockOmxWorkflowCancelController, type StockOmxWorkflowCancelDriver } from './stock-omx-workflow-cancel.js';
import { stockOmxApprovalFilePreview, stockOmxApprovalObservation, stockOmxLifecycleObservation, type StockOmxApprovalFilePreview, type StockOmxLifecycleObservation } from './stock-omx-observation.js';
import { nativeCodexBackgroundTerminalPage, nativeCodexBackgroundTerminalSelection, nativeCodexBackgroundTerminalStopPreview, nativeCodexBackgroundTerminalStopReceipt, nativeCodexBackgroundTerminals, nativeCodexCollaborationCatalog, nativeCodexCollaborationObservation, nativeCodexCollaborationReadback, nativeCodexResumedCollaboration, nativeCodexCollaborationSelection, nativeCodexConfigurationFingerprint, nativeCodexIdeContext, nativeCodexMemoryModeReceipt, nativeCodexMemoryState, nativeCodexSharedScope, nativeCodexStockBackgroundTerminals, nativeCodexStockMemoryState, nativeCodexThreadRecap, nativeCodexTopology } from './native-codex-contracts.js';
import { bounded, isObject, oneLine, summary, text, type AgentGoal, type AgentGoalUpdate, type AgentUsage, type ClientContext, type Json, type ModelInfo, type ModelSetting, type NativeAgentCapabilities, type NativeAgentLifecycle, type NativeBackgroundTerminalIdentity, type NativeBackgroundTerminalInventory, type NativeBackgroundTerminalStopPreview, type NativeBackgroundTerminalStopReceipt, type NativeChildView, type NativeChildViewCandidate, type NativeCollaborationCatalog, type NativeConfigurationFingerprint, type NativeHistoryExport, type NativeIdeContext, type NativeReadKind, type NativeReadResult, type NativeReasoningSummary, type NativeSharedScope, type NativeThreadMemoryModeReceipt, type NativeThreadMemoryState, type NativeThreadRecap, type NativeThreadTopology, type ProtocolClient, type StructuredEvent, type TranscriptItem, type TranscriptTool } from './structured.js';

const maxHistoryTurns = 2_048;
const maxHistoryItems = 20_000;
const maxHistoryExportBytes = 32 * 1024 * 1024;
const maxTranscriptText = 64 * 1024;
const maxHistoryPageSize = 64;
const maxHistoryPages = Math.ceil(maxHistoryTurns / maxHistoryPageSize);
const maxCatalogPages = 8;
const maxCatalogModels = 800;
const maxCommands = 512;
// bound journal work retained behind live native resolution callbacks
const maxPendingNativeResolutions = 32;
const defaultReattachTimeoutMs = 30_000;
const stockGoalOperationTimeoutMs = 10_000;
const stockQuietResumeConfig = { 'features.goals': false, thread_unload_delay_secs: 0 };
const retainedIdleChanges = new Set([
  'serverRequest/resolved', 'thread/closed', 'thread/goal/cleared', 'thread/goal/updated',
  'thread/status/changed', 'turn/completed', 'turn/started'
]);
const backgroundTerminalReceiptPollWindowMs = 5_000;
const backgroundTerminalReceiptPollIntervalMs = 250;
const automaticNameReceiptWaitMs = 2_000;
const safeToken = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;

// use a short prose topic without copying staged paths or obvious credentials
function automaticConversationName(prompt: string): string | undefined {
  const rawLine = prompt.slice(0, 512).trimStart().split(/\r?\n/u, 1)[0] ?? '';
  const line = rawLine.trim().replace(/\s+/gu, ' ');
  // skip operator commands, injected startup text and potentially private references
  if (/^(?:[#<$!]|attached files:)/iu.test(line) || line === stockOmxActivationInput
      || /[\p{Cf}\u0000-\u001f\u007f]/u.test(rawLine) || /[\\/@`<>=:]|\w\.\w|[\w-]{24,}|\d{5,}/iu.test(line)) return undefined;
  // spaced or punctuated numeric identifiers remain private even without a long individual group
  if (/\d{5,}/u.test(line.replace(/[\s()+-]/gu, ''))) return undefined;
  // reject credential assignments without rejecting ordinary topics about authentication
  if (/\b(?:bearer (?!token\b)\S|(?:password|passphrase|secret|token|api[- ]?key) (?:is|value)\b|(?:use|using|paste|enter|set) (?:(?:the|my|your) )?(?:password|passphrase|secret|token|api[- ]?key) \S|(?:sk-|gh[pousr]_)[\w-]{8,})/iu.test(line)) return undefined;
  const name = line.replace(/[.!?]+$/u, '');
  // a short acknowledgment or nontext input makes an unhelpful topic
  if (name.length < 8 || !/\p{L}/u.test(name)) return undefined;
  const prefix = name.slice(0, 79).replace(/[\uD800-\uDBFF]$/u, '');
  return name.length <= 80 ? name : `${prefix.replace(/\s+\S*$/u, '')}…`;
}

/** Exact native request identity, before process and holder authority fields are added by the owner. */
export type CodexNativeRequestIdentity = {
  kind: 'codex' | 'omx';
  questionId: string;
  threadId: string;
  turnId: string;
  itemId: string;
  method: 'item/tool/requestUserInput' | 'item/commandExecution/requestApproval' | 'item/fileChange/requestApproval';
  requestId: CodexRpcId;
  questionIds: string[];
};

/** Installed method surface accepted by the compatibility proof for this process. */
export type CodexAgentSchema = {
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
  /** Legacy source compatibility only; stable model updates use turn/start. */
  threadSettingsUpdate: boolean;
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
  stockConfigSummaryStage: boolean;
  stockThreadSettingsUpdate: boolean;
  stockPermissionsRead: boolean;
  stockImportPreview: boolean;
  stockAccountRead: boolean;
  stockSandboxReadiness: boolean;
  stockRuntimeRead: boolean;
  stockFeedbackPreview: boolean;
  collaborationModeList: boolean;
  turnStartCollaborationMode: boolean;
  threadConfigurationFingerprintRead: boolean;
  threadRecap: boolean;
  threadMemoryStateRead: boolean;
  threadMemoryModeSet: boolean;
  threadTopologyRead: boolean;
  threadIdeContextRead: boolean;
  threadSharedScopeRead: boolean;
  backgroundTerminalList: boolean;
  backgroundTerminalStopPreview: boolean;
  backgroundTerminalStopCommit: boolean;
};

/** Admission result with an independently negotiated optional feature overlay. */
export type CodexAgentRuntimeVerification = boolean | Readonly<{
  admitted: true;
  capabilities?: Partial<CodexAgentSchema>;
}>;

/** Owner callbacks that fence durable answer submission and observe upstream resolution. */
export type CodexAgentClientOptions = {
  schema?: Partial<CodexAgentSchema>;
  nativeQuestionFeatureNames?: readonly string[];
  verifyNativeRuntime?: (initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>) => Promise<CodexAgentRuntimeVerification>;
  verifyReattachedCapabilities?: (runtimeVersion: string | undefined, request: (method: string, params?: unknown) => Promise<unknown>) => Promise<Partial<CodexAgentSchema> | undefined>;
  reattachTimeoutMs?: number;
  stockOmxActivation?: StockOmxActivation;
  reviewStockOmxStartupHooks?: (inventory: unknown) => boolean;
  qualifyStockOmxDeviceLogin?: (driver: StockOmxDeviceLoginDriver) => Promise<void>;
  qualifyStockOmxSandboxProbe?: (driver: StockOmxSandboxProbeDriver) => Promise<void>;
  qualifyStockOmxWorkflowCancel?: Readonly<{ executable: string; verifyOwner(): Promise<boolean>; qualify(driver: StockOmxWorkflowCancelDriver): Promise<void> }>;
  observeStockOmxLifecycle?: (receipt: StockOmxLifecycleObservation) => void;
  authorizeNativeAnswer?: (
    identity: CodexNativeRequestIdentity,
    answers: NativeCodexAnswers,
    submit: () => void,
    operator: boolean
  ) => Promise<boolean>;
  onNativeResume?: (threadId: string, pending?: CodexNativeRequestIdentity, resolvedRequestIds?: readonly CodexRpcId[]) => Promise<'none' | 'unanswered' | 'unknown' | 'conflict'>;
  onNativeReplay?: (identity: CodexNativeRequestIdentity) => Promise<boolean>;
  onNativeResolution?: (identity: CodexNativeRequestIdentity) => void | Promise<void>;
  onNativeResolutionRequest?: (threadId: string, requestId: CodexRpcId) => boolean | Promise<boolean>;
  onNativeLoss?: (identity: CodexNativeRequestIdentity, reason: 'resolution-callback-failed' | 'process-lost') => void | Promise<void>;
};

type ThreadSnapshot = {
  id: string;
  name?: string;
  model?: string;
  effort?: string;
  turns: Json[];
  status?: 'idle' | 'active' | 'systemError' | 'notLoaded';
  activeFlags: string[];
};

type NativeDialog = {
  identity: CodexNativeRequestIdentity;
  request: CodexServerRequest;
  native: NativeCodexInteractiveRequest;
  published: boolean;
  resolving: boolean;
  recoveryUnknown?: true;
  analytics?: { attempt: NativeAnalyticsAttempt; answering: number; submitted?: true; cancelling?: true; resolved?: true; terminal?: true };
};

type CancelWaiter = { turnId: string; resolve: (closed: boolean) => void };
type NameWaiter = { name: string; resolve: (observed: boolean) => void };
type AutomaticNameWrite = { threadId: string; settled: Promise<void>; manualWait?: Promise<boolean> };

// order manual naming behind one prior write without accumulating waiters
function awaitEarlierAutomaticName(write: AutomaticNameWrite): Promise<boolean> {
  return write.manualWait ??= new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), automaticNameReceiptWaitMs);
    // retain the wire effect fence even if this bounded manual wait has expired
    void write.settled.then(() => { clearTimeout(timer); resolve(true); });
  });
}

type CompactWaiter = {
  turnId?: string;
  itemId?: string;
  itemSettled: boolean;
  turnSettled: boolean;
  failed: boolean;
  resolve: (settled: boolean) => void;
};

type CatalogSkill = { name: string; path: string; description?: string; unavailable?: never }
  | { name: string; unavailable: string; path?: never; description?: never };
type PendingCollaborationMode = { name: string; mode: 'plan' | 'default'; value: Json };
type PendingCollaborationObservation = { conversationId: string; turnId: string; mode: 'plan' | 'default'; selectionEpoch: number; afterSequence: number };
type PendingBackgroundTerminalStop = Readonly<{
  conversationId: string;
  selectionEpoch: number;
  terminals: readonly NativeBackgroundTerminalIdentity[];
  expiresAt: number;
}>;

type BoundedBackgroundTerminalReceiptRead = Readonly<{ value: unknown }>;

const stockAuthModes = new Set(['apikey', 'chatgpt', 'chatgptAuthTokens', 'headers', 'agentIdentity', 'personalAccessToken', 'bedrockApiKey', 'bedrockAccessKeys']);
const stockPlanTypes = new Set(['free', 'go', 'plus', 'pro', 'prolite', 'promax', 'team', 'self_serve_business_prolite', 'self_serve_business_usage_based', 'business', 'ent26', 'enterprise_cbp_automation', 'enterprise_cbp_usage_based', 'enterprise', 'edu', 'edu_plus', 'edu_pro', 'sci', 'sci_plus', 'unknown']);

// require every source-pinned field and reject every unreviewed field
function exactStockLifecycleKeys(value: Json, required: readonly string[], allowed: readonly string[] = required): boolean {
  const keys = Object.keys(value);
  return required.every(key => keys.includes(key)) && keys.every(key => allowed.includes(key));
}

// bound structured refresh payloads without interpreting their private values
function stockLifecycleJsonFits(value: Json, maximum: number): boolean {
  return Buffer.byteLength(JSON.stringify(value)) <= maximum;
}

const stockMcpStartupMethod = 'mcpServer/startupStatus/updated';

// validate the passive mcp envelope separately from its thread binding
function validStockMcpStartupParams(params: Json): boolean {
  const duration = params.durationMs;
  return exactStockLifecycleKeys(params, ['threadId', 'name', 'status'], ['threadId', 'name', 'environmentId', 'status', 'durationMs', 'error', 'failureReason'])
    && typeof params.name === 'string' && safeToken.test(params.name)
    && (params.environmentId === null || params.environmentId === undefined || typeof params.environmentId === 'string' && safeToken.test(params.environmentId))
    && (params.status === 'starting' || params.status === 'ready' || params.status === 'failed' || params.status === 'cancelled')
    && (duration === null || duration === undefined || Number.isSafeInteger(duration) && Number(duration) >= 0 && Number(duration) <= 86_400_000)
    && (params.error === null || params.error === undefined || typeof params.error === 'string' && params.error.length <= 16_384)
    && (params.failureReason === null || params.failureReason === undefined || params.failureReason === 'reauthenticationRequired');
}

const stockUsageCounters = ['cachedInputTokens', 'inputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens'] as const;
const stockUsageFields = [...stockUsageCounters, 'cacheWriteInputTokens'] as const;

// check integer shape without assigning meaning to discarded accounting values
function stockUsageCounter(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

// discard only the installed passive resume envelope, never arbitrary history metadata
function validStockResumeUsage(params: Json): boolean {
  const usage = isObject(params.tokenUsage) ? params.tokenUsage : undefined;
  // both accounting buckets use the same closed public schema
  const breakdown = (value: unknown): boolean => isObject(value)
    && exactStockLifecycleKeys(value, stockUsageCounters, stockUsageFields) && Object.values(value).every(stockUsageCounter);
  return exactStockLifecycleKeys(params, ['threadId', 'turnId', 'tokenUsage'])
    && typeof params.turnId === 'string' && Buffer.byteLength(params.turnId) <= 256
    && usage !== undefined && exactStockLifecycleKeys(usage, ['last', 'total'], ['last', 'total', 'modelContextWindow'])
    && (usage.modelContextWindow == null || stockUsageCounter(usage.modelContextWindow))
    && breakdown(usage.last) && breakdown(usage.total);
}

// accept only source-pinned harmless lifecycle refresh shapes before a stock thread owns turns
function harmlessStockPreOwnerNotification(notice: CodexRpcNotification, selectedThreadId?: string): boolean {
  const params = isObject(notice.params) ? notice.params : undefined;
  if (params === undefined) return false;
  const threadMatches = params.threadId === null || selectedThreadId !== undefined && params.threadId === selectedThreadId;
  // MCP startup refreshes are read-only and may bind only the selected thread or no thread
  if (notice.method === stockMcpStartupMethod) return threadMatches && validStockMcpStartupParams(params);
  // account identity refreshes contain no thread, turn or callback authority
  if (notice.method === 'account/updated') {
    return exactStockLifecycleKeys(params, ['authMode', 'planType', 'reason'])
      && (params.authMode === null || typeof params.authMode === 'string' && stockAuthModes.has(params.authMode))
      && (params.planType === null || typeof params.planType === 'string' && stockPlanTypes.has(params.planType))
      && (params.reason === null || params.reason === 'workspaceRoutingReady' || params.reason === 'unknown');
  }
  // rate-limit refreshes remain bounded opaque account metadata
  if (notice.method === 'account/rateLimits/updated') {
    const rateLimits = isObject(params.rateLimits) ? params.rateLimits : undefined;
    return exactStockLifecycleKeys(params, ['rateLimits']) && rateLimits !== undefined
      && exactStockLifecycleKeys(rateLimits, ['limitId', 'limitName', 'normalModelSlug', 'primary', 'secondary', 'credits', 'individualLimit', 'spendControlReached', 'planType', 'rateLimitReachedType'])
      && (rateLimits.planType === null || typeof rateLimits.planType === 'string' && stockPlanTypes.has(rateLimits.planType))
      && stockLifecycleJsonFits(params, 64 * 1024);
  }
  // app catalog refreshes are bounded data and cannot select or invoke an app
  if (notice.method === 'app/list/updated') {
    return exactStockLifecycleKeys(params, ['data']) && Array.isArray(params.data) && params.data.length <= 256
      && stockLifecycleJsonFits(params, 256 * 1024);
  }
  // local skill invalidation carries no metadata or execution authority
  if (notice.method === 'skills/changed') {
    return exactStockLifecycleKeys(params, []);
  }
  // global remote-control status has no thread, turn, callback or unreviewed fields
  if (notice.method === 'remoteControl/status/changed') {
    return exactStockLifecycleKeys(params, ['status', 'serverName', 'installationId', 'environmentId'])
      && (params.status === 'disabled' || params.status === 'connecting' || params.status === 'connected' || params.status === 'errored')
      && typeof params.serverName === 'string' && safeToken.test(params.serverName)
      && typeof params.installationId === 'string' && safeToken.test(params.installationId)
      && (params.environmentId === null || typeof params.environmentId === 'string' && safeToken.test(params.environmentId));
  }
  // configuration warnings are bounded display-only native diagnostics
  if (notice.method === 'configWarning') {
    return exactStockLifecycleKeys(params, ['summary', 'details'], ['summary', 'details', 'path', 'range'])
      && typeof params.summary === 'string' && params.summary.length <= 16_384
      && (params.details === null || typeof params.details === 'string' && params.details.length <= 16_384)
      && (params.path === null || params.path === undefined || typeof params.path === 'string' && params.path.length <= 8192)
      && (params.range === null || params.range === undefined || isObject(params.range) && stockLifecycleJsonFits(params.range, 2048));
  }
  // deprecation notices are bounded display-only native diagnostics
  if (notice.method === 'deprecationNotice') {
    return exactStockLifecycleKeys(params, ['summary', 'details'])
      && typeof params.summary === 'string' && params.summary.length <= 16_384
      && (params.details === null || typeof params.details === 'string' && params.details.length <= 16_384);
  }
  // warnings may bind only the selected thread or no thread and carry no callback
  if (notice.method === 'warning') {
    return exactStockLifecycleKeys(params, ['threadId', 'message']) && threadMatches
      && typeof params.message === 'string' && params.message.length <= 16_384;
  }
  return false;
}

// accept only the exact idle selected-thread status while same-holder login is pending
function harmlessStockLoginStatus(notice: CodexRpcNotification, selectedThreadId?: string): boolean {
  const params = isObject(notice.params) ? notice.params : undefined;
  const status = isObject(params?.status) ? params.status : undefined;
  return notice.method === 'thread/status/changed' && selectedThreadId !== undefined && params?.threadId === selectedThreadId
    && exactStockLifecycleKeys(params, ['threadId', 'status']) && status !== undefined
    && exactStockLifecycleKeys(status, ['type']) && status.type === 'idle';
}

// detect native work while a guarded selection is still private
function stockQuietActivity(envelope: CodexRpcNotification | CodexServerRequest, threadId: string): boolean {
  // a quiet selection must not acquire any callback
  if (envelope.kind === 'request') return true;
  const params = isObject(envelope.params) ? envelope.params : undefined;
  // another thread's notifications do not describe the selected owner
  if (typeof params?.threadId === 'string' && params.threadId !== threadId) return false;
  // only positive idle can keep the quiet selection usable
  if (envelope.method === 'thread/status/changed') return !harmlessStockLoginStatus(envelope, threadId);
  return envelope.method === 'thread/closed' || /^(turn|item|hook)\//u.test(envelope.method) || params?.turnId != null;
}

// read every stock terminal page before publishing one complete inventory
async function stockBackgroundTerminals(request: (method: string, params?: unknown) => Promise<unknown>, conversationId: string, firstValue: unknown): Promise<NativeBackgroundTerminalInventory | undefined> {
  const terminals: NativeBackgroundTerminalIdentity[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  // pagination remains bounded even if a future server returns an endless catalog
  for (let pageIndex = 0; pageIndex < maxCatalogPages; pageIndex += 1) {
    const value = pageIndex === 0 ? firstValue : await request('thread/backgroundTerminals/list', { threadId: conversationId, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    const page = nativeCodexBackgroundTerminalPage(value);
    // malformed pages cannot establish a complete process inventory
    if (page === undefined || page.terminals.length === 0 && page.nextCursor !== undefined) return undefined;
    terminals.push(...page.terminals);
    // the final page is complete only after the stock cursor is exhausted
    if (page.nextCursor === undefined) return nativeCodexStockBackgroundTerminals(terminals, conversationId);
    // repeated cursors cannot be followed safely
    if (cursors.has(page.nextCursor)) return undefined;
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return undefined;
}

// read the stock selected-thread summary and optional profile readiness metadata
async function stockMemoryState(request: (method: string, params?: unknown) => Promise<unknown>, conversationId: string): Promise<NativeThreadMemoryState | undefined> {
  const summary = await request('thread/memory/read', { threadId: conversationId });
  let status: unknown;
  try {
    status = await request('memory/status', {});
  } catch {
    // the selected summary remains useful when optional profile readiness is unavailable
  }
  return nativeCodexStockMemoryState(summary, conversationId, status);
}

// prefer stock reads while retaining the stronger optional future read contract
async function selectedMemoryState(request: (method: string, params?: unknown) => Promise<unknown>, conversationId: string): Promise<NativeThreadMemoryState | undefined> {
  try {
    const stock = await stockMemoryState(request, conversationId);
    // a valid stock response is the complete selected-thread result
    return stock;
  } catch (error) {
    // only exact method absence can select the stronger optional future contract
    if (!(error instanceof CodexRpcRequestError) || error.code !== -32601) return undefined;
  }
  try {
    return nativeCodexMemoryState(await request('thread/memory/state/read', { threadId: conversationId }), conversationId);
  } catch {
    // neither safe read contract is available
    return undefined;
  }
}

// prefer stock pagination while retaining a future exact-incarnation inventory
async function selectedBackgroundTerminals(request: (method: string, params?: unknown) => Promise<unknown>, conversationId: string): Promise<NativeBackgroundTerminalInventory | undefined> {
  let firstValue: unknown;
  try {
    firstValue = await request('thread/backgroundTerminals/list', { threadId: conversationId, limit: 100 });
  } catch (error) {
    // only exact method absence can select the stronger optional future contract
    if (!(error instanceof CodexRpcRequestError) || error.code !== -32601) return undefined;
    try {
      return nativeCodexBackgroundTerminals(await request('thread/backgroundTerminals/control/list', { threadId: conversationId }), conversationId);
    } catch {
      // neither safe inventory contract is available
      return undefined;
    }
  }
  try {
    return await stockBackgroundTerminals(request, conversationId, firstValue);
  } catch {
    // a later page failure cannot prove that the stock method itself is absent
    return undefined;
  }
}

// bound only machine receipt re-reads without imposing a deadline on user input
async function boundedBackgroundTerminalReceiptRead(read: () => Promise<unknown>, deadline: number): Promise<BoundedBackgroundTerminalReceiptRead | undefined> {
  const remainingMs = deadline - Date.now();
  // an exhausted window never starts another protocol request
  if (remainingMs <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), remainingMs); });
  try {
    return await Promise.race([
      Promise.resolve().then(read).then(value => ({ value }), () => undefined),
      timeout
    ]);
  } finally {
    // every response or synchronous request failure disarms the technical deadline
    if (timer !== undefined) clearTimeout(timer);
  }
}

// pace repeat receipt reads while keeping the whole settlement window bounded
async function waitForBackgroundTerminalReceiptPoll(deadline: number): Promise<boolean> {
  const remainingMs = deadline - Date.now();
  // no delay or request is permitted after the settlement window closes
  if (remainingMs <= 0) return false;
  await new Promise(resolve => setTimeout(resolve, Math.min(backgroundTerminalReceiptPollIntervalMs, remainingMs)));
  return Date.now() < deadline;
}

type HistoryResult = {
  items: TranscriptItem[];
  activePrompt: boolean;
  activeTurnId?: string;
  previewAnswer?: string;
  previewTextOwners?: Map<string, string | undefined>;
};

type CodexNativeContext = NonNullable<ClientContext['nativeCodex']> & {
  nonce?: string;
  runtimeVersion?: string;
};

// leave optional methods disabled until the installed schema proof enables them
const defaultSchema: CodexAgentSchema = {
  modelList: false,
  skillsList: false,
  skillsTypedInput: false,
  threadSetName: false,
  threadCompactStart: false,
  threadGoalGet: false,
  threadGoalSet: false,
  threadGoalClear: false,
  threadFork: false,
  turnStartModel: false,
  turnStartServiceTier: false,
  threadSettingsUpdate: false,
  turnSteer: false,
  nativeWarningsRead: false,
  nativeDebugConfigRead: false,
  nativeMcpRead: false,
  nativePluginsRead: false,
  nativeUsageRead: false,
  nativeHooksRead: false,
  nativeAppsRead: false,
  nativeChildrenRead: false,
  nativeFeatureRead: false,
  stockConfigSummaryStage: false,
  stockThreadSettingsUpdate: false,
  stockPermissionsRead: false,
  stockImportPreview: false,
  stockAccountRead: false,
  stockSandboxReadiness: false,
  stockRuntimeRead: false,
  stockFeedbackPreview: false,
  collaborationModeList: false,
  turnStartCollaborationMode: false,
  threadConfigurationFingerprintRead: false,
  threadRecap: false,
  threadMemoryStateRead: false,
  threadMemoryModeSet: false,
  threadTopologyRead: false,
  threadIdeContextRead: false,
  threadSharedScopeRead: false,
  backgroundTerminalList: false,
  backgroundTerminalStopPreview: false,
  backgroundTerminalStopCommit: false
};

// derive a local opaque id without publishing native request identifiers
export function codexQuestionId(request: CodexServerRequest): string | undefined {
  const native = nativeCodexInteractiveRequest(request);
  // refuse to mint identity for an invalid or auto-resolving request
  if (native === undefined) return undefined;
  // include the canonical visible payload so a stale tab cannot approve changed content
  const source = JSON.stringify([native.threadId, native.turnId, native.itemId, typeof request.id, request.id, native]);
  return `codex-question-${createHash('sha256').update(source).digest('hex').slice(0, 32)}`;
}

// read text blocks from one native user input list
// project authored prose or an echoed typed skill without exposing its native path
function inputText(value: unknown): string {
  // unsupported content is not displayed as user prose
  if (!Array.isArray(value)) return '';
  const prose = value.flatMap(item => isObject(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : []).join('\n');
  // a bare typed skill can have no text block in the native user item
  if (prose !== '') return bounded(prose);
  return bounded(value.flatMap(item => isObject(item) && item.type === 'skill' && typeof item.name === 'string' && safeToken.test(item.name) ? [`$${item.name}`] : []).join('\n'));
}

// map native lifecycle labels without inventing successful completion
function toolState(value: unknown): TranscriptTool['state'] {
  return value === 'completed' ? 'done' : value === 'inProgress' ? 'running' : 'failed';
}

// extract bounded human-readable output from a native tool result
function resultText(value: unknown): string | undefined {
  const record = isObject(value) ? value : undefined;
  const shown = record === undefined ? '' : text(record.content);
  // return no fabricated output for an absent native result
  if (shown.trim() === '') return undefined;
  return bounded(shown);
}

// join native file changes into one truthful tool record
function fileChange(item: Json): TranscriptTool | undefined {
  // require one stable item id and the native change array
  if (typeof item.id !== 'string' || !Array.isArray(item.changes)) return undefined;
  const changes = item.changes.filter(isObject).filter(change => typeof change.path === 'string' && typeof change.diff === 'string');
  const rawPatch = changes.map(change => change.diff as string).join('\n');
  const patch = bounded(rawPatch);
  const paths = changes.map(change => change.path as string);
  // only a single native add or delete carries whole-file content rather than unified hunks
  const kind = item.changes.length === 1 && changes.length === 1 ? changes[0]?.kind : undefined;
  const format = isObject(kind) && Object.keys(kind).length === 1
    ? kind.type === 'add' ? 'native-add-content' as const : kind.type === 'delete' ? 'native-delete-content' as const : undefined
    : undefined;
  return {
    id: item.id,
    kind: 'tool',
    name: 'Edit',
    summary: oneLine(paths.length === 1 ? paths[0]! : `${paths.length} files`),
    state: toolState(item.status),
    ...(patch === '' && format === undefined ? {} : { diff: { path: paths.length === 1 ? paths[0]! : '', patch,
      ...(format === undefined ? {} : { format, ...(rawPatch === patch ? {} : { truncated: true as const }) }) } })
  };
}

// shape one validated native item for transcript replacement by id
export function codexTranscriptItem(value: unknown): TranscriptItem | undefined {
  const item = isObject(value) ? value : undefined;
  // all displayed item kinds require one bounded native id
  if (item === undefined || typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 512 || typeof item.type !== 'string') return undefined;
  // map only protocol item shapes whose display semantics are known
  switch (item.type) {
    case 'userMessage': {
      const shown = inputText(item.content);
      return shown === '' ? undefined : { id: typeof item.clientId === 'string' && item.clientId !== '' ? item.clientId : item.id, kind: 'message', role: 'user', text: shown };
    }
    case 'agentMessage':
      return typeof item.text === 'string' && item.text !== '' ? { id: item.id, kind: 'message', role: 'assistant', text: bounded(item.text) } : undefined;
    case 'reasoning': {
      const parts = [...Array.isArray(item.summary) ? item.summary.filter((part): part is string => typeof part === 'string') : [], ...Array.isArray(item.content) ? item.content.filter((part): part is string => typeof part === 'string') : []];
      const shown = bounded(parts.join('\n'));
      return shown === '' ? undefined : { id: item.id, kind: 'thinking', text: shown };
    }
    case 'commandExecution':
      return {
        id: item.id,
        kind: 'tool',
        name: 'Run',
        summary: typeof item.command === 'string' ? oneLine(item.command) : '',
        state: toolState(item.status),
        ...(typeof item.durationMs === 'number' && item.durationMs >= 0 ? { durationMs: Math.round(item.durationMs) } : {}),
        ...(typeof item.aggregatedOutput === 'string' && item.aggregatedOutput !== '' ? { output: bounded(item.aggregatedOutput) } : {})
      };
    case 'fileChange':
      return fileChange(item);
    case 'mcpToolCall': {
      const output = resultText(item.result) ?? (isObject(item.error) && typeof item.error.message === 'string' ? bounded(item.error.message) : undefined);
      return {
        id: item.id,
        kind: 'tool',
        name: typeof item.tool === 'string' ? item.tool : 'MCP',
        summary: summary(item.arguments),
        state: toolState(item.status),
        ...(typeof item.durationMs === 'number' && item.durationMs >= 0 ? { durationMs: Math.round(item.durationMs) } : {}),
        ...(output === undefined ? {} : { output })
      };
    }
    case 'dynamicToolCall': {
      const output = Array.isArray(item.contentItems) ? bounded(item.contentItems.map(part => isObject(part) && typeof part.text === 'string' ? part.text : '').filter(Boolean).join('\n')) : '';
      return {
        id: item.id,
        kind: 'tool',
        name: typeof item.tool === 'string' ? item.tool : 'Tool',
        summary: summary(item.arguments),
        state: toolState(item.status),
        ...(typeof item.durationMs === 'number' && item.durationMs >= 0 ? { durationMs: Math.round(item.durationMs) } : {}),
        ...(output === '' ? {} : { output })
      };
    }
    case 'collabAgentToolCall':
      return { id: item.id, kind: 'tool', name: 'Agent', summary: typeof item.prompt === 'string' ? oneLine(item.prompt) : '', state: toolState(item.status) };
    case 'webSearch':
      return { id: item.id, kind: 'tool', name: 'Search', summary: typeof item.query === 'string' ? oneLine(item.query) : '', state: 'done' };
    case 'contextCompaction':
      return { id: item.id, kind: 'notice', text: 'Codex compacted the conversation', tone: 'info' };
    case 'plan':
      return typeof item.text === 'string' && item.text !== '' ? { id: item.id, kind: 'thinking', text: bounded(item.text) } : undefined;
    default:
      return undefined;
  }
}

// flatten one bounded native thread history in recorded turn order
export function codexHistory(turnsValue: unknown): HistoryResult {
  return projectCodexHistory(turnsValue, false);
}

// a retained stock snapshot can render unfinished rows without selecting any turn
function projectCodexHistory(turnsValue: unknown, displayOnly: boolean): HistoryResult {
  // reject ambiguous oversized or malformed history rather than truncate silently
  if (!Array.isArray(turnsValue) || turnsValue.length > maxHistoryTurns) throw new Error('Codex app-server history is invalid');
  const items: TranscriptItem[] = [];
  let activePrompt = false;
  let activeTurnId: string | undefined;
  let previewAnswer: string | undefined;
  const previewTextOwners = displayOnly ? new Map<string, string | undefined>() : undefined;
  let nativeItems = 0;
  // preserve the server's turn order and item replacement ids
  for (const value of turnsValue) {
    const turn = isObject(value) ? value : undefined;
    // require each turn to have exact identity and a bounded item list
    if (turn === undefined || typeof turn.id !== 'string' || !Array.isArray(turn.items)) throw new Error('Codex app-server history is invalid');
    nativeItems += turn.items.length;
    // refuse history whose total item count exceeds the reviewed memory bound
    if (nativeItems > maxHistoryItems) throw new Error('Codex app-server history is too large');
    let finalAnswer = '';
    // retain only understood transcript records
    for (const raw of turn.items) {
      const item = codexTranscriptItem(raw);
      // ignore forward-compatible item kinds without misrepresenting them
      if (item === undefined) continue;
      items.push(item);
      // repeated ids across turns cannot prove a visible prefix owner
      if (previewTextOwners !== undefined && (item.kind === 'tool' || item.kind === 'message' && item.role === 'assistant')) {
        const owner = validNativeTurnId(turn.id) ? turn.id : undefined;
        if (!previewTextOwners.has(item.id)) previewTextOwners.set(item.id, owner);
        else if (previewTextOwners.get(item.id) !== owner) previewTextOwners.set(item.id, undefined);
      }
      const source = isObject(raw) ? raw : undefined;
      // retain only authoritative completed final-answer prose
      if (source?.type === 'agentMessage' && source.phase === 'final_answer' && typeof source.text === 'string' && source.text.trim() !== '') finalAnswer = bounded(source.text);
    }
    // one in-progress turn is the thread's active frontier
    if (turn.status === 'inProgress') {
      // retain incomplete history without assigning it live turn authority
      if (displayOnly) continue;
      // reject multiple simultaneous active turns in one thread
      if (activeTurnId !== undefined) throw new Error('Codex app-server history has multiple active turns');
      activePrompt = true;
      activeTurnId = turn.id;
      continue;
    }
    const settled = turn.status === 'completed' ? 'done' : turn.status === 'interrupted' ? 'cancelled' : turn.status === 'failed' ? 'failed' : undefined;
    // append a terminal marker only for a known terminal status
    if (settled !== undefined) items.push({ id: `${turn.id}:settled`, kind: 'settled', outcome: settled });
    // the most recent completed final answer is the preview frontier
    if (turn.status === 'completed' && finalAnswer !== '') previewAnswer = finalAnswer;
  }
  return { items, activePrompt, ...(activeTurnId === undefined ? {} : { activeTurnId }), ...(previewAnswer === undefined ? {} : { previewAnswer }), ...(previewTextOwners === undefined ? {} : { previewTextOwners }) };
}

// a turn target must be nonempty and contain no control characters
function validNativeTurnId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

// accept one well-formed non-text user input that authored-message exports intentionally omit
function validNonTextUserInput(value: unknown): boolean {
  const input = isObject(value) ? value : undefined;
  // every supported placeholder carries a stable nonempty identity field
  if (input === undefined || typeof input.type !== 'string') return false;
  switch (input.type) {
    case 'image': {
      const camel = typeof input.imageUrl === 'string' ? input.imageUrl : undefined;
      const snake = typeof input.image_url === 'string' ? input.image_url : undefined;
      const url = camel ?? snake;
      // accept either installed spelling but reject conflicting duplicate fields
      return url !== undefined && url.length > 0 && (camel === undefined || snake === undefined || camel === snake);
    }
    case 'localImage':
    case 'local_image':
      return typeof input.path === 'string' && input.path.length > 0;
    case 'skill':
    case 'mention':
      return typeof input.name === 'string' && input.name.length > 0 && typeof input.path === 'string' && input.path.length > 0;
    default:
      return false;
  }
}

// prove that one recognized native item is complete in the authored-text transcript projection
function exactTranscriptItemFits(value: unknown): boolean {
  const item = isObject(value) ? value : undefined;
  // unknown or malformed items are outside the supported transcript projection
  if (item === undefined || typeof item.type !== 'string') return true;
  // compare only source fields whose transcript values use the shared text bound
  switch (item.type) {
    case 'userMessage': {
      // a recognized authored message must have nonempty structured content
      if (!Array.isArray(item.content) || item.content.length === 0) return false;
      const textParts: string[] = [];
      // malformed text and unknown placeholder shapes cannot be silently omitted
      for (const rawPart of item.content) {
        const part = isObject(rawPart) ? rawPart : undefined;
        // retain exact authored text while allowing documented non-text placeholders
        if (part?.type === 'text') {
          if (typeof part.text !== 'string') return false;
          textParts.push(part.text);
        } else if (!validNonTextUserInput(part)) return false;
      }
      // attachment-only messages are outside authored-text scope; present text must project visibly
      return textParts.length === 0 || textParts.join('\n').length > 0 && textParts.join('\n').length <= maxTranscriptText;
    }
    case 'agentMessage':
      return typeof item.text === 'string' && item.text.length > 0 && item.text.length <= maxTranscriptText;
    case 'plan':
      return typeof item.text !== 'string' || item.text.length <= maxTranscriptText;
    case 'reasoning':
      return [...Array.isArray(item.summary) ? item.summary.filter((part): part is string => typeof part === 'string') : [], ...Array.isArray(item.content) ? item.content.filter((part): part is string => typeof part === 'string') : []].join('\n').length <= maxTranscriptText;
    case 'commandExecution':
      return typeof item.aggregatedOutput !== 'string' || item.aggregatedOutput.length <= maxTranscriptText;
    case 'fileChange':
      return !Array.isArray(item.changes) || item.changes.filter(isObject).filter(change => typeof change.path === 'string' && typeof change.diff === 'string').map(change => change.diff as string).join('\n').length <= maxTranscriptText;
    case 'mcpToolCall': {
      const result = isObject(item.result) ? text(item.result.content) : '';
      const error = isObject(item.error) && typeof item.error.message === 'string' ? item.error.message : '';
      return (result === '' ? error : result).length <= maxTranscriptText;
    }
    case 'dynamicToolCall':
      return !Array.isArray(item.contentItems) || item.contentItems.map(part => isObject(part) && typeof part.text === 'string' ? part.text : '').filter(Boolean).join('\n').length <= maxTranscriptText;
    default:
      return true;
  }
}

// project exact bounded history only when no retained text or aggregate output is truncated
function completeCodexHistory(turnsValue: unknown): HistoryResult | undefined {
  // the ordinary history validator owns turn and item cardinality checks
  if (!Array.isArray(turnsValue)) return undefined;
  // one oversized retained item makes a full export unavailable
  if (turnsValue.some(turn => isObject(turn) && Array.isArray(turn.items) && !turn.items.every(exactTranscriptItemFits))) return undefined;
  const history = codexHistory(turnsValue);
  // bound the aggregate export rather than silently returning a partial projection
  if (Buffer.byteLength(JSON.stringify(history.items)) > maxHistoryExportBytes) return undefined;
  return history;
}

type NativeTurnPage = Readonly<{ turns: readonly Json[]; nextCursor?: string; backwardsCursor?: string }>;

// accept one opaque pagination cursor without interpreting or displaying it
function nativeHistoryCursor(value: unknown): string | undefined {
  // control characters and oversized values cannot become follow-up request parameters
  if (typeof value !== 'string' || value.length === 0 || value.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value;
}

// validate one stock full-item turn page before it enters a complete export
function nativeTurnPage(value: unknown): NativeTurnPage | undefined {
  const response = isObject(value) ? value : undefined;
  const rows = Array.isArray(response?.data) && response.data.length <= maxHistoryPageSize ? response.data : undefined;
  const nextCursor = response?.nextCursor === null || response?.nextCursor === undefined ? undefined : nativeHistoryCursor(response.nextCursor);
  const backwardsCursor = response?.backwardsCursor === null || response?.backwardsCursor === undefined ? undefined : nativeHistoryCursor(response.backwardsCursor);
  // cursor and row fields must match the generated stock response exactly
  if (rows === undefined || nextCursor === undefined && response?.nextCursor !== null && response?.nextCursor !== undefined
      || backwardsCursor === undefined && response?.backwardsCursor !== null && response?.backwardsCursor !== undefined) return undefined;
  const turns: Json[] = [];
  // every page row must prove full persisted items and a recognized lifecycle state
  for (const row of rows) {
    const turn = isObject(row) ? row : undefined;
    if (turn === undefined || typeof turn.id !== 'string' || !safeToken.test(turn.id) || turn.itemsView !== 'full'
        || !Array.isArray(turn.items) || !['completed', 'interrupted', 'failed', 'inProgress'].includes(String(turn.status))) return undefined;
    turns.push(turn);
  }
  return { turns, ...(nextCursor === undefined ? {} : { nextCursor }), ...(backwardsCursor === undefined ? {} : { backwardsCursor }) };
}

// collect a complete bounded stock history and recheck its newest turn for concurrent change
async function paginatedCodexHistory(request: (method: string, params?: unknown) => Promise<unknown>, conversationId: string): Promise<HistoryResult | undefined> {
  const turns: Json[] = [];
  const turnIds = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let rawBytes = 0;
  // the fixed page ceiling matches the reviewed turn-count bound
  for (let pageIndex = 0; pageIndex < maxHistoryPages; pageIndex += 1) {
    const page = nativeTurnPage(await request('thread/turns/list', { threadId: conversationId, limit: maxHistoryPageSize, sortDirection: 'asc', itemsView: 'full', ...(cursor === undefined ? {} : { cursor }) }));
    // empty continuing pages, duplicate turns and repeated cursors cannot prove completion
    if (page === undefined || page.turns.length === 0 && page.nextCursor !== undefined) return undefined;
    rawBytes += Buffer.byteLength(JSON.stringify(page.turns));
    // raw native history and its item count remain bounded before projection
    if (rawBytes > maxHistoryExportBytes || turns.length + page.turns.length > maxHistoryTurns) return undefined;
    for (const turn of page.turns) {
      // one duplicate id makes cursor pagination ambiguous
      if (turnIds.has(turn.id as string)) return undefined;
      turnIds.add(turn.id as string);
      turns.push(turn);
    }
    // the exhausted cursor completes pagination
    if (page.nextCursor === undefined) {
      const latest = nativeTurnPage(await request('thread/turns/list', { threadId: conversationId, limit: 1, sortDirection: 'desc', itemsView: 'full' }));
      const newest = turns.at(-1);
      // a new or changed newest turn invalidates the multi-page snapshot
      if (latest === undefined || latest.turns.length !== (newest === undefined ? 0 : 1)
          || newest !== undefined && JSON.stringify(latest.turns[0]) !== JSON.stringify(newest)) return undefined;
      return completeCodexHistory(turns);
    }
    // the final allowed page must exhaust its cursor
    if (pageIndex === maxHistoryPages - 1 || cursors.has(page.nextCursor)) return undefined;
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return undefined;
}

// find the newest exact terminal boundary in validated thread history
function latestSettledTurn(turns: readonly Json[]): string | undefined {
  // scan newest first so the fork includes every settled turn
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    // only installed terminal statuses establish a fork boundary
    if (typeof turn?.id === 'string' && (turn.status === 'completed' || turn.status === 'interrupted' || turn.status === 'failed')) return turn.id;
  }
  return undefined;
}

// parse one thread snapshot from start, resume, or read results
function threadSnapshot(value: unknown): ThreadSnapshot | undefined {
  const response = isObject(value) ? value : undefined;
  const thread = isObject(response?.thread) ? response.thread : undefined;
  // require an exact native conversation id and a bounded turn collection
  if (thread === undefined || typeof thread.id !== 'string' || thread.id.length === 0 || thread.id.length > 512 || !Array.isArray(thread.turns) || thread.turns.length > maxHistoryTurns) return undefined;
  const status = isObject(thread.status) && typeof thread.status.type === 'string' && ['idle', 'active', 'systemError', 'notLoaded'].includes(thread.status.type) ? thread.status.type as ThreadSnapshot['status'] : undefined;
  // an active thread must expose its complete waiting flags
  if (status === 'active' && (!isObject(thread.status) || !Array.isArray(thread.status.activeFlags))) return undefined;
  const activeFlags = status === 'active' && isObject(thread.status) && Array.isArray(thread.status.activeFlags) ? thread.status.activeFlags.filter((flag): flag is string => typeof flag === 'string') : [];
  const model = typeof response?.model === 'string' ? response.model : typeof thread.model === 'string' ? thread.model : undefined;
  const effort = typeof response?.reasoningEffort === 'string' ? response.reasoningEffort : typeof thread.reasoningEffort === 'string' ? thread.reasoningEffort : undefined;
  return {
    id: thread.id,
    ...(typeof thread.name === 'string' ? { name: thread.name } : {}),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    turns: thread.turns as Json[],
    ...(status === undefined ? {} : { status }),
    activeFlags
  };
}

// validate one stable read response against its exact thread and workspace
function exactReadThread(value: unknown, threadId: string, cwd: string): ThreadSnapshot | undefined {
  const response = isObject(value) ? value : undefined;
  const thread = isObject(response?.thread) ? response.thread : undefined;
  const snapshot = threadSnapshot(value);
  // thread/read must echo the exact requested identity and workspace
  if (thread === undefined || snapshot === undefined || snapshot.id !== threadId || thread.cwd !== cwd) return undefined;
  return snapshot;
}

type OwnedNativeOutcome = Readonly<{ outcome: 'completed'; answer: string } | { outcome: 'failed' | 'interrupted' }>;

// recover only the outcome of one previously bound native turn and user item
function ownedNativeOutcome(snapshot: ThreadSnapshot, turnId: string, userItemId: string): OwnedNativeOutcome | undefined {
  const matches = snapshot.turns.filter(turn => isObject(turn) && turn.id === turnId);
  const turn = matches[0];
  // only an exact terminal turn with a complete bounded item view can prove an outcome
  if (matches.length !== 1 || turn === undefined || turn.itemsView !== undefined && turn.itemsView !== 'full'
      || !Array.isArray(turn.items) || turn.items.length > maxHistoryItems
      || turn.status !== 'completed' && turn.status !== 'failed' && turn.status !== 'interrupted') return undefined;
  const ids = new Set<string>();
  let bound = false;
  let answer: string | undefined;
  // prove the managed echo and any authored final answer in their original order
  for (const item of turn.items) {
    // malformed item identities or duplicates cannot establish provenance
    if (!isObject(item) || !validNativeTurnId(item.id) || ids.has(item.id) || typeof item.type !== 'string') return undefined;
    ids.add(item.id);
    const projectedId = item.type === 'userMessage' && typeof item.clientId === 'string' && item.clientId !== '' ? item.clientId : item.id;
    // match the same unique native user identity the live transcript projected
    if (projectedId === userItemId) {
      // a malformed or repeated echo is not the uniquely adopted item
      if (item.type !== 'userMessage' || bound || !exactTranscriptItemFits(item) || codexTranscriptItem(item)?.id !== userItemId) return undefined;
      bound = true;
    }
    // only a complete post-echo final answer can prove successful authored text
    if (turn.status === 'completed' && item.type === 'agentMessage' && item.phase === 'final_answer') {
      if (!bound || answer !== undefined || typeof item.text !== 'string' || !exactTranscriptItemFits(item) || item.text.trim() === '') return undefined;
      answer = item.text;
    }
  }
  // absent echoes or incomplete successful answers stay pending
  if (!bound) return undefined;
  return turn.status === 'completed' ? answer === undefined ? undefined : { outcome: 'completed', answer } : { outcome: turn.status };
}

// validate one child read against the complete direct-child inventory identity
function exactChildRead(value: unknown, parentThreadId: string, cwd: string, listed: NativeChildSummary): { child: NativeChildSummary; snapshot: ThreadSnapshot } | undefined {
  const response = isObject(value) ? value : undefined;
  const thread = isObject(response?.thread) ? response.thread : undefined;
  const child = nativeChild(thread, parentThreadId, cwd);
  const snapshot = exactReadThread(value, listed.id, cwd);
  // immutable ownership and presentation metadata must agree across list and read
  if (child === null || child === undefined || snapshot === undefined || child.id !== listed.id || child.createdAt !== listed.createdAt || child.role !== listed.role || child.nickname !== listed.nickname) return undefined;
  return { child, snapshot };
}

// parse one bounded model record without inferring unsupported efforts
function modelInfo(value: unknown): ModelInfo | undefined {
  const model = isObject(value) ? value : undefined;
  const id = typeof model?.model === 'string' ? model.model : typeof model?.id === 'string' ? model.id : undefined;
  // require a safe stable model identifier
  if (model === undefined || id === undefined || !safeToken.test(id)) return undefined;
  const efforts: string[] = [];
  // retain only explicit unique reasoning effort records
  for (const raw of Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []) {
    const entry = isObject(raw) ? raw : undefined;
    // ignore forward-compatible malformed effort metadata
    if (typeof entry?.reasoningEffort !== 'string' || !safeToken.test(entry.reasoningEffort) || efforts.includes(entry.reasoningEffort)) continue;
    efforts.push(entry.reasoningEffort);
  }
  const serviceTiers: NonNullable<ModelInfo['serviceTiers']> = [];
  const tierIds = new Set<string>();
  let validTiers = model.serviceTiers === undefined || Array.isArray(model.serviceTiers) && model.serviceTiers.length <= 32;
  // retain only a complete bounded service-tier catalog for this model
  for (const raw of validTiers && Array.isArray(model.serviceTiers) ? model.serviceTiers : []) {
    const tier = isObject(raw) ? raw : undefined;
    // one malformed or duplicate tier disables this model's dynamic tier actions
    if (tier === undefined || typeof tier.id !== 'string' || !safeToken.test(tier.id) || tierIds.has(tier.id) || typeof tier.name !== 'string' || tier.name.trim() === '' || typeof tier.description !== 'string') {
      validTiers = false;
      serviceTiers.length = 0;
      break;
    }
    tierIds.add(tier.id);
    serviceTiers.push({ id: tier.id, name: oneLine(tier.name), description: oneLine(tier.description) });
  }
  return {
    id,
    name: typeof model.displayName === 'string' && model.displayName.trim() !== '' ? oneLine(model.displayName) : id,
    provider: typeof model.provider === 'string' && model.provider !== '' ? model.provider : 'openai',
    ...(typeof model.contextWindow === 'number' && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    efforts,
    ...(validTiers && serviceTiers.length > 0 ? { serviceTiers } : {})
  };
}

// map native token usage into the shared context meter without fabricating cost
export function codexAgentUsage(value: unknown): AgentUsage | undefined {
  const tokenUsage = isObject(value) ? value : undefined;
  const last = isObject(tokenUsage?.last) ? tokenUsage.last : undefined;
  const tokens = typeof last?.totalTokens === 'number' && Number.isFinite(last.totalTokens) && last.totalTokens >= 0 ? last.totalTokens : undefined;
  const window = typeof tokenUsage?.modelContextWindow === 'number' && Number.isFinite(tokenUsage.modelContextWindow) && tokenUsage.modelContextWindow > 0 ? tokenUsage.modelContextWindow : undefined;
  // require the native current-context total before publishing usage
  if (tokens === undefined) return undefined;
  return { cost: 0, contextTokens: tokens, ...(window === undefined ? {} : { contextPercent: Math.max(0, Math.min(100, tokens / window * 100)) }) };
}

// combine the reviewed schema defaults with a generation-specific proof result
function resolvedSchema(value: Partial<CodexAgentSchema> | undefined): CodexAgentSchema {
  const resolved = { ...defaultSchema };
  // optional entries become available only from explicit boolean proof
  for (const key of Object.keys(defaultSchema) as Array<keyof CodexAgentSchema>) resolved[key] = value?.[key] === true;
  return resolved;
}

// omit the legacy experimental write from the published stable capability surface
function capabilitySnapshot(schema: CodexAgentSchema): NativeAgentCapabilities {
  return {
    modelList: schema.modelList,
    skillsList: schema.skillsList,
    skillsTypedInput: schema.skillsTypedInput,
    threadSetName: schema.threadSetName,
    threadCompactStart: schema.threadCompactStart,
    threadGoalGet: schema.threadGoalGet,
    threadGoalSet: schema.threadGoalSet,
    threadGoalClear: schema.threadGoalClear,
    threadFork: schema.threadFork,
    turnStartModel: schema.turnStartModel,
    turnStartServiceTier: schema.turnStartServiceTier,
    turnSteer: schema.turnSteer,
    nativeWarningsRead: schema.nativeWarningsRead,
    nativeDebugConfigRead: schema.nativeDebugConfigRead,
    nativeMcpRead: schema.nativeMcpRead,
    nativePluginsRead: schema.nativePluginsRead,
    nativeUsageRead: schema.nativeUsageRead,
    nativeHooksRead: schema.nativeHooksRead,
    nativeAppsRead: schema.nativeAppsRead,
    nativeChildrenRead: schema.nativeChildrenRead,
    nativeFeatureRead: schema.nativeFeatureRead,
    ...(schema.stockConfigSummaryStage ? { stockConfigSummaryStage: true } : {}),
    ...(schema.stockThreadSettingsUpdate ? { stockThreadSettingsUpdate: true } : {}),
    ...(schema.stockPermissionsRead ? { stockPermissionsRead: true } : {}),
    ...(schema.stockImportPreview ? { stockImportPreview: true } : {}),
    ...(schema.stockAccountRead ? { stockAccountRead: true } : {}),
    ...(schema.stockSandboxReadiness ? { stockSandboxReadiness: true } : {}),
    ...(schema.stockRuntimeRead ? { stockRuntimeRead: true } : {}),
    ...(schema.stockFeedbackPreview ? { stockFeedbackPreview: true } : {}),
    collaborationModeList: schema.collaborationModeList,
    turnStartCollaborationMode: schema.turnStartCollaborationMode,
    threadConfigurationFingerprintRead: schema.threadConfigurationFingerprintRead,
    threadRecap: schema.threadRecap,
    threadMemoryStateRead: schema.threadMemoryStateRead,
    threadMemoryModeSet: schema.threadMemoryModeSet,
    threadTopologyRead: schema.threadTopologyRead,
    threadIdeContextRead: schema.threadIdeContextRead,
    threadSharedScopeRead: schema.threadSharedScopeRead,
    backgroundTerminalList: schema.backgroundTerminalList,
    backgroundTerminalStopPreview: schema.backgroundTerminalStopPreview,
    backgroundTerminalStopCommit: schema.backgroundTerminalStopCommit
  };
}

const configLayerTypes = new Set(['packagedDefaults', 'mdm', 'system', 'enterpriseManaged', 'user', 'project', 'sessionFlags', 'legacyManagedConfigTomlFromFile', 'legacyManagedConfigTomlFromMdm']);
const hookEventNames = new Set(['preModelRequest', 'postModelRequest', 'preToolUse', 'permissionRequest', 'postToolUse', 'preCompact', 'postCompact', 'sessionStart', 'sessionEnd', 'userPromptSubmit', 'subagentStart', 'subagentStop', 'stop', 'interrupt']);
const hookSources = new Set(['system', 'user', 'project', 'mdm', 'sessionFlags', 'plugin', 'cloudRequirements', 'cloudManagedConfig', 'legacyManagedConfigFile', 'legacyManagedConfigMdm', 'unknown']);
const hookTrustStatuses = new Set(['managed', 'untrusted', 'trusted', 'modified']);

// accept one bounded display label without terminal control characters
function nativeDisplayLabel(value: unknown): string | undefined {
  // native labels must remain printable and short enough for one operator row
  if (typeof value !== 'string' || value.trim() === '' || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value.trim();
}

// summarize safe effective values and fixed source classes without exposing private layer metadata
function nativeDebugConfigResult(value: unknown, requirementsValue?: unknown): NativeReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  // includeLayers must return one complete bounded layer array
  if (!isObject(response?.config) || !isObject(response.origins) || !Array.isArray(response.layers) || response.layers.length > 64) return undefined;
  const counts = new Map<string, number>();
  const order: string[] = [];
  // retain only fixed schema layer types
  for (const raw of response.layers) {
    const layer = isObject(raw) ? raw : undefined;
    const name = isObject(layer?.name) ? layer.name : undefined;
    // raw config, origin and path fields never enter the result
    if (layer === undefined || !isObject(layer.config) || typeof layer.version !== 'string' || typeof name?.type !== 'string' || !configLayerTypes.has(name.type)) return undefined;
    counts.set(name.type, (counts.get(name.type) ?? 0) + 1);
    order.push(name.type);
  }
  const breakdown = [...counts.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, count]) => `${name}: ${count}`).join(', ');
  const config = response.config;
  const model = config.model === null || config.model === undefined ? undefined : typeof config.model === 'string' && safeToken.test(config.model) ? config.model : null;
  const provider = config.model_provider === null || config.model_provider === undefined ? undefined : typeof config.model_provider === 'string' && safeToken.test(config.model_provider) ? config.model_provider : null;
  const effort = config.model_reasoning_effort === null || config.model_reasoning_effort === undefined ? undefined : typeof config.model_reasoning_effort === 'string' && safeToken.test(config.model_reasoning_effort) ? config.model_reasoning_effort : null;
  const sandboxModes = new Set(['read-only', 'workspace-write', 'danger-full-access']);
  const sandbox = config.sandbox_mode === null || config.sandbox_mode === undefined ? undefined : typeof config.sandbox_mode === 'string' && sandboxModes.has(config.sandbox_mode) ? config.sandbox_mode : null;
  const scalarApproval = typeof config.approval_policy === 'string' && ['untrusted', 'on-request', 'never'].includes(config.approval_policy) ? config.approval_policy : undefined;
  const granularApproval = isObject(config.approval_policy) && isObject(config.approval_policy.granular)
    && typeof config.approval_policy.granular.sandbox_approval === 'boolean' && typeof config.approval_policy.granular.rules === 'boolean'
    && typeof config.approval_policy.granular.mcp_elicitations === 'boolean' ? 'granular' : undefined;
  const approval = config.approval_policy === null || config.approval_policy === undefined ? undefined : scalarApproval ?? granularApproval ?? null;
  // malformed allowlisted fields invalidate the summary instead of leaking arbitrary values
  if (model === null || provider === null || effort === null || sandbox === null || approval === null) return undefined;
  const effective = [model === undefined ? undefined : `Model: ${model}.`, provider === undefined ? undefined : `Model provider: ${provider}.`, effort === undefined ? undefined : `Reasoning effort: ${effort}.`, approval === undefined ? undefined : `Approval policy: ${approval}.`, sandbox === undefined ? undefined : `Sandbox mode: ${sandbox}.`].filter((line): line is string => line !== undefined);
  const sources: string[] = [];
  // retain only known configuration keys and fixed source enums, never origin paths or values
  for (const key of ['model', 'model_provider', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity', 'approval_policy', 'sandbox_mode']) {
    const raw = response.origins[key];
    if (raw === undefined) continue;
    const origin = isObject(raw) && isObject(raw.name) ? raw.name : undefined;
    if (typeof origin?.type !== 'string' || !configLayerTypes.has(origin.type)) return undefined;
    sources.push(`${key}: ${origin.type}`);
  }
  const requirementsResponse = requirementsValue === undefined ? undefined : isObject(requirementsValue) ? requirementsValue : null;
  const requirements = requirementsResponse?.requirements;
  // count only top-level managed requirement fields and never display their values
  if (requirementsResponse === null || requirements !== null && requirements !== undefined && !isObject(requirements)) return undefined;
  const requirementCount = requirements === null ? 0 : isObject(requirements) && Object.keys(requirements).length <= 128 ? Object.keys(requirements).length : undefined;
  return { kind: 'debug-config', lines: [`Configuration layers: ${response.layers.length}.`, breakdown === '' ? 'Layer types: none.' : `Layer types: ${breakdown}.`, order.length === 0 ? 'Native layer order: none.' : `Native layer order: ${order.join(' → ')}.`, ...(requirementCount === undefined ? [] : [`Managed requirement fields: ${requirementCount}.`]), ...effective, ...(sources.length === 0 ? [] : [`Effective setting sources: ${sources.join('; ')}.`])] };
}

// read safe config and requirement metadata without making debug output depend on the optional count
async function nativeDebugConfig(request: (method: string, params?: unknown) => Promise<unknown>, cwd: string): Promise<NativeReadResult | undefined> {
  const config = await request('config/read', { cwd, includeLayers: true });
  let requirements: unknown;
  try {
    requirements = await request('configRequirements/read');
  } catch {
    // older runtimes retain the allowlisted config summary without a requirement count
  }
  return nativeDebugConfigResult(config, requirements);
}

// summarize configured MCP registrations without starting servers or exposing names and endpoints
function nativeMcpResult(value: unknown, observed: ReadonlyMap<string, 'starting' | 'ready' | 'failed' | 'cancelled'>): NativeReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  const config = isObject(response?.config) ? response.config : undefined;
  // config/read is the safe source because status discovery may connect configured servers
  if (config === undefined || !isObject(response?.origins)) return undefined;
  const servers = config.mcp_servers === undefined || config.mcp_servers === null ? [] : isObject(config.mcp_servers) ? Object.values(config.mcp_servers) : undefined;
  // malformed private config yields no display result
  if (servers === undefined || servers.length > 256) return undefined;
  let enabled = 0;
  // count registrations without retaining their private keys or commands
  for (const raw of servers) {
    const server = isObject(raw) ? raw : undefined;
    // enabled is optional and defaults to true
    if (server === undefined || server.enabled !== undefined && typeof server.enabled !== 'boolean') return undefined;
    // only an explicit false disables a registration
    if (server.enabled !== false) enabled += 1;
  }
  const counts = new Map<string, number>();
  // aggregate only fixed native startup states, never server identities or errors
  for (const status of observed.values()) counts.set(status, (counts.get(status) ?? 0) + 1);
  const runtime = observed.size === 0
    ? 'Runtime status: no exact selected-thread status observed on this connection.'
    : `Observed runtime status: ${['starting', 'ready', 'failed', 'cancelled'].map(status => `${status}: ${counts.get(status) ?? 0}`).join(', ')}.`;
  return { kind: 'mcp', lines: [`Configured MCP servers: ${servers.length}.`, `Enabled: ${enabled}; disabled: ${servers.length - enabled}.`, runtime, 'Server names, commands, endpoints, errors, and authentication are redacted.'] };
}

// summarize one bounded local plugin catalog without exposing marketplace paths or remote metadata
function nativePluginsResult(value: unknown): NativeReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  // local discovery must return a bounded marketplace array
  if (!Array.isArray(response?.marketplaces) || response.marketplaces.length > 64) return undefined;
  const plugins: Array<{ name: string; installed: boolean; enabled: boolean; version?: string }> = [];
  // flatten only safe catalog presentation fields
  for (const rawMarketplace of response.marketplaces) {
    const marketplace = isObject(rawMarketplace) ? rawMarketplace : undefined;
    // marketplace paths and load errors are intentionally ignored
    if (marketplace === undefined || typeof marketplace.name !== 'string' || !Array.isArray(marketplace.plugins) || marketplace.plugins.length > 512) return undefined;
    // validate each public plugin row before exposing any catalog
    for (const rawPlugin of marketplace.plugins) {
      const plugin = isObject(rawPlugin) ? rawPlugin : undefined;
      const name = nativeDisplayLabel(plugin?.name);
      const version = plugin?.localVersion === null || plugin?.localVersion === undefined ? undefined : nativeDisplayLabel(plugin.localVersion);
      // omit all private and remote identifiers from the result
      if (plugin === undefined || name === undefined || typeof plugin.installed !== 'boolean' || typeof plugin.enabled !== 'boolean' || plugin.localVersion !== null && plugin.localVersion !== undefined && version === undefined || plugins.length >= 255) return undefined;
      plugins.push({ name, installed: plugin.installed, enabled: plugin.enabled, ...(version === undefined ? {} : { version }) });
    }
  }
  plugins.sort((left, right) => left.name.localeCompare(right.name));
  const lines = plugins.map(plugin => `${plugin.name} — ${plugin.installed ? 'installed' : 'available'}, ${plugin.enabled ? 'enabled' : 'disabled'}${plugin.version === undefined ? '' : `, version ${plugin.version}`}.`);
  return { kind: 'plugins', lines: [`Local plugins: ${plugins.length}.`, ...(lines.length === 0 ? ['No local plugins were reported.'] : lines)] };
}

// summarize hook state using fixed enums while withholding commands, paths, keys, and plugin identities
function nativeHooksResult(value: unknown, cwd: string): NativeReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  // one exact workspace entry avoids combining unrelated private configuration
  if (!Array.isArray(response?.data) || response.data.length > 64) return undefined;
  const entries = response.data.filter(entry => isObject(entry) && entry.cwd === cwd);
  const entry = entries[0];
  // duplicate or missing workspace state is ambiguous
  if (entries.length !== 1 || !isObject(entry) || !Array.isArray(entry.hooks) || !Array.isArray(entry.errors) || !Array.isArray(entry.warnings) || entry.hooks.length > 512) return undefined;
  const hooks = entry.hooks;
  const errors = entry.errors;
  const warnings = entry.warnings;
  const events = new Map<string, number>();
  const sources = new Map<string, number>();
  const trust = new Map<string, number>();
  let enabled = 0;
  // retain only schema enums and booleans, never executable hook metadata
  for (const rawHook of hooks) {
    const hook = isObject(rawHook) ? rawHook : undefined;
    // malformed rows cannot be safely summarized
    if (hook === undefined || typeof hook.eventName !== 'string' || !hookEventNames.has(hook.eventName) || typeof hook.source !== 'string' || !hookSources.has(hook.source) || typeof hook.trustStatus !== 'string' || !hookTrustStatuses.has(hook.trustStatus) || typeof hook.enabled !== 'boolean') return undefined;
    events.set(hook.eventName, (events.get(hook.eventName) ?? 0) + 1);
    sources.set(hook.source, (sources.get(hook.source) ?? 0) + 1);
    trust.set(hook.trustStatus, (trust.get(hook.trustStatus) ?? 0) + 1);
    // count enabled rows without exposing their handlers
    if (hook.enabled) enabled += 1;
  }
  // format only fixed enum counters into deterministic rows
  const totals = (values: Map<string, number>): string => [...values.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, count]) => `${name}: ${count}`).join(', ') || 'none';
  return {
    kind: 'hooks',
    lines: [
      `Hooks: ${hooks.length} total; ${enabled} enabled; ${hooks.length - enabled} disabled.`,
      `Events: ${totals(events)}.`,
      `Sources: ${totals(sources)}.`,
      `Trust: ${totals(trust)}.`,
      `Load diagnostics: ${warnings.length} warnings; ${errors.length} errors.`
    ]
  };
}

// validate and format one rate-limit window without account identifiers
function nativeUsageWindow(value: unknown, label: string): string | undefined {
  // null means the server has no window for this slot
  if (value === null || value === undefined) return `${label}: unavailable.`;
  const window = isObject(value) ? value : undefined;
  // percentages and optional counters must retain exact safe integers
  if (window === undefined || !Number.isSafeInteger(window.usedPercent) || Number(window.usedPercent) < 0 || Number(window.usedPercent) > 100 || window.windowDurationMins !== null && window.windowDurationMins !== undefined && (!Number.isSafeInteger(window.windowDurationMins) || Number(window.windowDurationMins) < 0) || window.resetsAt !== null && window.resetsAt !== undefined && (!Number.isSafeInteger(window.resetsAt) || Number(window.resetsAt) < 0)) return undefined;
  const duration = window.windowDurationMins === null || window.windowDurationMins === undefined ? 'unknown window' : `${window.windowDurationMins} minute window`;
  const reset = window.resetsAt === null || window.resetsAt === undefined ? 'reset unavailable' : `resets at Unix ${window.resetsAt}`;
  return `${label}: ${window.usedPercent}% used; ${duration}; ${reset}.`;
}

// summarize included usage without account, credit, upsell, or authentication metadata
function nativeUsageResult(value: unknown): NativeReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  const limits = isObject(response?.rateLimits) ? response.rateLimits : undefined;
  // the historical rateLimits bucket is the stable bounded view
  if (limits === undefined) return undefined;
  const primary = nativeUsageWindow(limits.primary, 'Primary usage');
  const secondary = nativeUsageWindow(limits.secondary, 'Secondary usage');
  // a malformed window invalidates the result
  if (primary === undefined || secondary === undefined) return undefined;
  return { kind: 'usage', lines: [primary, secondary, 'Account identifiers, credits, authentication, and upsell metadata are redacted.'] };
}

type NativeChildSummary = NativeChildViewCandidate;

// accept one optional bounded child label while distinguishing absence from malformed input
function nativeChildLabel(value: unknown): { valid: boolean; value?: string } {
  // null and omission both mean no label
  if (value === null || value === undefined) return { valid: true };
  const label = nativeDisplayLabel(value);
  return label === undefined ? { valid: false } : { valid: true, value: label };
}

// validate one direct child while refusing inconsistent parent ownership metadata
function nativeChild(value: unknown, parentThreadId: string, cwd: string): NativeChildSummary | null | undefined {
  const thread = isObject(value) ? value : undefined;
  const source = isObject(thread?.source) ? thread.source : undefined;
  const subAgent = isObject(source?.subAgent) ? source.subAgent : undefined;
  const spawn = isObject(subAgent?.thread_spawn) ? subAgent.thread_spawn : undefined;
  const sourceParent = typeof spawn?.parent_thread_id === 'string' ? spawn.parent_thread_id : undefined;
  const topMatches = thread?.parentThreadId === parentThreadId;
  const sourceMatches = sourceParent === parentThreadId;
  // rows unrelated on both ownership fields are safely excluded
  if (!topMatches && !sourceMatches) return null;
  // one-sided ownership, another cwd, or an invalid hidden id makes the child ambiguous
  if (!topMatches || !sourceMatches || thread?.cwd !== cwd || typeof thread.id !== 'string' || !safeToken.test(thread.id) || !Number.isSafeInteger(thread.createdAt) || Number(thread.createdAt) < 0) return undefined;
  const status = isObject(thread.status) ? thread.status : undefined;
  const statusTypes: NativeChildSummary['status'][] = ['notLoaded', 'idle', 'systemError', 'active'];
  // status is displayed only from the fixed stable enum
  if (status === undefined || !statusTypes.includes(status.type as NativeChildSummary['status']) || status.type === 'active' && (!Array.isArray(status.activeFlags) || !status.activeFlags.every(flag => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput'))) return undefined;
  const topRole = nativeChildLabel(thread.agentRole);
  const sourceRole = nativeChildLabel(spawn?.agent_role);
  const topNickname = nativeChildLabel(thread.agentNickname);
  const sourceNickname = nativeChildLabel(spawn?.agent_nickname);
  // label disagreement could join metadata from different ownership records
  if (!topRole.valid || !sourceRole.valid || !topNickname.valid || !sourceNickname.valid || topRole.value !== undefined && sourceRole.value !== undefined && topRole.value !== sourceRole.value || topNickname.value !== undefined && sourceNickname.value !== undefined && topNickname.value !== sourceNickname.value) return undefined;
  const role = topRole.value ?? sourceRole.value;
  const nickname = topNickname.value ?? sourceNickname.value;
  return {
    id: thread.id,
    createdAt: Number(thread.createdAt),
    status: status.type as NativeChildSummary['status'],
    ...(role === undefined ? {} : { role }),
    ...(nickname === undefined ? {} : { nickname })
  };
}

// read every bounded direct-parent catalog page across both archived scopes
async function nativeChildren(request: (method: string, params?: unknown) => Promise<unknown>, parentThreadId: string, cwd: string): Promise<NativeChildSummary[] | undefined> {
  const children: NativeChildSummary[] = [];
  const childIds = new Set<string>();
  // archived and non-archived histories are disjoint required scopes
  for (const archived of [false, true]) {
    let cursor: string | undefined;
    const cursors = new Set<string>();
    let completed = false;
    // bounded pagination must reach an explicit terminal cursor
    for (let page = 0; page < maxCatalogPages; page += 1) {
      // the ordinary catalog omits empty-preview native children
      const value = await request('thread/list', { archived, currentAccountOnly: true, cwd, parentThreadId, limit: 100, sourceKinds: ['subAgentThreadSpawn'], useStateDbOnly: true, sortKey: 'created_at', sortDirection: 'asc', ...(cursor === undefined ? {} : { cursor }) });
      const response = isObject(value) ? value : undefined;
      // oversized or malformed pages cannot establish complete ownership
      if (!Array.isArray(response?.data) || response.data.length > 100 || response.nextCursor !== undefined && response.nextCursor !== null && (typeof response.nextCursor !== 'string' || response.nextCursor.length === 0 || response.nextCursor.length > 4096)) return undefined;
      // collect only exact direct children from the selected native thread
      for (const rawThread of response.data) {
        const child = nativeChild(rawThread, parentThreadId, cwd);
        // independently exclude rows outside the selected parent
        if (child === null) continue;
        // ambiguous ownership or duplicate pages fail closed
        if (child === undefined || childIds.has(child.id) || children.length >= 255) return undefined;
        childIds.add(child.id);
        children.push(child);
      }
      // a null or absent cursor proves this archived scope complete
      if (response.nextCursor === undefined || response.nextCursor === null) {
        completed = true;
        break;
      }
      // cursor cycles can never prove complete pagination
      if (cursors.has(response.nextCursor)) return undefined;
      cursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }
    // exhausting the page bound refuses a partial overview
    if (!completed) return undefined;
  }
  children.sort((left, right) => left.createdAt - right.createdAt || (left.nickname ?? '').localeCompare(right.nickname ?? '') || left.id.localeCompare(right.id));
  return children;
}

// render a private direct-child inventory without publishing native ids
async function nativeChildrenResult(request: (method: string, params?: unknown) => Promise<unknown>, parentThreadId: string, cwd: string): Promise<NativeReadResult | undefined> {
  const children = await nativeChildren(request, parentThreadId, cwd);
  // incomplete discovery cannot support even a redacted overview
  if (children === undefined) return undefined;
  const lines = children.map((child, index) => `${index + 1}. ${child.nickname ?? 'Unnamed subagent'} — role ${child.role ?? 'default'}; status ${child.status}.`);
  return { kind: 'subagents', lines: [`Direct subagents: ${children.length}.`, ...(lines.length === 0 ? ['No direct subagents were reported.'] : lines)] };
}

// read a complete bounded experimental-feature catalog for the selected thread
async function nativeFeaturesResult(request: (method: string, params?: unknown) => Promise<unknown>, threadId: string): Promise<NativeReadResult | undefined> {
  const features: Array<{ name: string; stage: string; enabled: boolean; defaultEnabled: boolean }> = [];
  const names = new Set<string>();
  const cursors = new Set<string>();
  const stages = new Set(['beta', 'underDevelopment', 'stable', 'deprecated', 'removed']);
  let cursor: string | undefined;
  let completed = false;
  // bounded pagination must reach its explicit terminal cursor
  for (let page = 0; page < maxCatalogPages; page += 1) {
    const value = await request('experimentalFeature/list', { threadId, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    const response = isObject(value) ? value : undefined;
    // every row must fit the safe fixed feature projection
    if (!Array.isArray(response?.data) || response.data.length > 100 || response.nextCursor !== undefined && response.nextCursor !== null && (typeof response.nextCursor !== 'string' || response.nextCursor.length === 0 || response.nextCursor.length > 4096)) return undefined;
    // validate and retain only stable keys, stages and booleans
    for (const rawFeature of response.data) {
      const feature = isObject(rawFeature) ? rawFeature : undefined;
      // duplicate or arbitrary labels make the catalog unsafe to display
      if (feature === undefined || typeof feature.name !== 'string' || !safeToken.test(feature.name) || names.has(feature.name) || typeof feature.stage !== 'string' || !stages.has(feature.stage) || typeof feature.enabled !== 'boolean' || typeof feature.defaultEnabled !== 'boolean' || features.length >= 255) return undefined;
      names.add(feature.name);
      features.push({ name: feature.name, stage: feature.stage, enabled: feature.enabled, defaultEnabled: feature.defaultEnabled });
    }
    // a null or absent cursor proves the feature catalog complete
    if (response.nextCursor === undefined || response.nextCursor === null) {
      completed = true;
      break;
    }
    // cursor cycles can never prove complete pagination
    if (cursors.has(response.nextCursor)) return undefined;
    cursors.add(response.nextCursor);
    cursor = response.nextCursor;
  }
  // exhausting the page bound refuses a partial catalog
  if (!completed) return undefined;
  features.sort((left, right) => left.name.localeCompare(right.name));
  const lines = features.map(feature => `${feature.name} — ${feature.stage}; ${feature.enabled ? 'enabled' : 'disabled'}; default ${feature.defaultEnabled ? 'enabled' : 'disabled'}.`);
  return { kind: 'experimental', lines: [`Native features: ${features.length}.`, ...(lines.length === 0 ? ['No native features were reported.'] : lines)] };
}

// accept old boolean admission while keeping every absent optional row false
function verifiedSchema(result: CodexAgentRuntimeVerification): CodexAgentSchema | undefined {
  // false always refuses the mandatory runtime
  if (result === false) return undefined;
  // legacy true proves admission but no optional capability
  if (result === true) return resolvedSchema(undefined);
  // malformed optional projection never fabricates an available method
  if (!isObject(result) || result.admitted !== true) return undefined;
  return resolvedSchema(isObject(result.capabilities) ? result.capabilities as Partial<CodexAgentSchema> : undefined);
}

// parse one authoritative native goal without weakening accounting fields
function agentGoal(value: unknown, expectedThreadId: string): AgentGoal | undefined {
  const goal = isObject(value) ? value : undefined;
  const statuses: AgentGoal['status'][] = ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'];
  // bind every result to the exact selected thread and complete counters
  if (goal === undefined || goal.threadId !== expectedThreadId || typeof goal.objective !== 'string' || goal.objective.length > 64 * 1024 || !statuses.includes(goal.status as AgentGoal['status'])) return undefined;
  const counters = [goal.tokensUsed, goal.timeUsedSeconds, goal.createdAt, goal.updatedAt];
  // native int64 values outside JavaScript's exact range cannot be represented truthfully
  if (counters.some(counter => !Number.isSafeInteger(counter) || Number(counter) < 0) || goal.tokenBudget !== null && goal.tokenBudget !== undefined && (!Number.isSafeInteger(goal.tokenBudget) || Number(goal.tokenBudget) < 0)) return undefined;
  return {
    threadId: expectedThreadId,
    objective: bounded(goal.objective),
    status: goal.status as AgentGoal['status'],
    ...(goal.tokenBudget === null || goal.tokenBudget === undefined ? {} : { tokenBudget: Number(goal.tokenBudget) }),
    tokensUsed: Number(goal.tokensUsed),
    timeUsedSeconds: Number(goal.timeUsedSeconds),
    createdAt: Number(goal.createdAt),
    updatedAt: Number(goal.updatedAt)
  };
}

// read one unambiguous effective goal feature
function nativeGoalFeature(value: unknown): boolean | undefined {
  const response = isObject(value) ? value : undefined;
  // a partial catalog cannot prove the feature state
  if (!Array.isArray(response?.data) || response.data.length > 256 || response.nextCursor != null) return undefined;
  // malformed catalog rows cannot establish capability availability
  if (response.data.some(row => !isObject(row) || typeof row.name !== 'string' || typeof row.enabled !== 'boolean')) return undefined;
  const goals = response.data.filter(row => isObject(row) && row.name === 'goals');
  return goals.length === 1 && typeof goals[0].enabled === 'boolean' ? goals[0].enabled : undefined;
}

// validate an explicit operator goal mutation before the protocol write
function goalMutation(value: AgentGoalUpdate): AgentGoalUpdate | undefined {
  const statuses: AgentGoal['status'][] = ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'];
  // preserve omission separately from explicit null
  if (value.objective !== undefined && value.objective !== null && (typeof value.objective !== 'string' || value.objective.length > 64 * 1024)) return undefined;
  // unknown statuses never reach the native thread
  if (value.status !== undefined && value.status !== null && !statuses.includes(value.status)) return undefined;
  // token budgets must retain exact nonnegative integer semantics
  if (value.tokenBudget !== undefined && value.tokenBudget !== null && (!Number.isSafeInteger(value.tokenBudget) || value.tokenBudget < 0)) return undefined;
  return value;
}

// retain uniquely addressed enabled skills for the exact current cwd
function catalogSkills(value: unknown, cwd: string): CatalogSkill[] | undefined {
  const response = isObject(value) ? value : undefined;
  // malformed or oversized catalog discovery disables only skill-dependent rows
  if (!Array.isArray(response?.data) || response.data.length > 128) return undefined;
  const entries = response.data.filter(entry => isObject(entry) && entry.cwd === cwd);
  // duplicate workspace entries make name-to-path selection ambiguous
  if (entries.length !== 1 || !Array.isArray(entries[0]!.skills) || !Array.isArray(entries[0]!.errors) || entries[0]!.errors.length > 0 || entries[0]!.skills.length > maxCommands) return undefined;
  const found: CatalogSkill[] = [];
  const names = new Set<string>();
  const ambiguous = new Set<string>();
  // validate every enabled row before exposing any typed selection
  for (const raw of entries[0]!.skills) {
    const skill = isObject(raw) ? raw : undefined;
    // disabled rows have no invocation authority
    if (skill?.enabled === false) continue;
    // incomplete enabled rows invalidate the dependent overlay
    if (skill?.enabled !== true || typeof skill.name !== 'string' || !safeToken.test(skill.name) || typeof skill.path !== 'string' || skill.path.length === 0 || skill.path.length > 4096) return undefined;
    // colliding names cannot select a path but do not invalidate unrelated skills
    if (names.has(skill.name)) {
      ambiguous.add(skill.name);
      continue;
    }
    names.add(skill.name);
    found.push({ name: skill.name, path: skill.path, ...(typeof skill.description === 'string' && skill.description.trim() !== '' ? { description: oneLine(skill.description) } : {}) });
  }
  // retain conflicts for alias checks without exposing a representative path or description
  return found.map(skill => ambiguous.has(skill.name) ? { name: skill.name, unavailable: 'Multiple enabled skills share this name.' } : skill);
}

// read one bounded runtime version from initialize metadata when the server supplies it
function initializedVersion(value: unknown): string | undefined {
  const response = isObject(value) ? value : undefined;
  const serverInfo = isObject(response?.serverInfo) ? response.serverInfo : undefined;
  const prefix = 'remote-agent-console/';
  // installed app-server echoes the initializing client name before its runtime version
  if (response?.userAgent !== undefined) {
    // a different or malformed client echo cannot identify this process
    if (typeof response.userAgent !== 'string' || !response.userAgent.startsWith(prefix)) throw new Error('Codex app-server user agent is invalid');
    const version = response.userAgent.slice(prefix.length);
    // accept every newer printable version without an allowlist or ceiling
    if (version.length === 0 || version.length > 128 || /[\u0000-\u001f\u007f]/u.test(version)) throw new Error('Codex app-server runtime version is invalid');
    return version;
  }
  const direct = typeof serverInfo?.version === 'string' ? serverInfo.version : typeof response?.version === 'string' ? response.version : undefined;
  // accept only printable bounded metadata
  if (direct === undefined || direct.length === 0 || direct.length > 128 || /[\u0000-\u001f\u007f]/u.test(direct)) return undefined;
  return direct;
}

// require one enabled native-input feature from the generation's proved stable names
function nativeQuestionFeatureEnabled(value: unknown, names: ReadonlySet<string>): boolean {
  const response = isObject(value) ? value : undefined;
  // incomplete feature discovery never revalidates a launch
  if (!Array.isArray(response?.data)) return false;
  return response.data.some(feature => isObject(feature) && typeof feature.name === 'string' && names.has(feature.name) && feature.enabled === true);
}

// verify the effective OMX plugin hooks and maintained interview skill without changing trust
function omxRuntimeReady(hooksValue: unknown, skillsValue: unknown, cwd: string): boolean {
  const hooks = isObject(hooksValue) && Array.isArray(hooksValue.data) ? hooksValue.data : undefined;
  const skills = isObject(skillsValue) && Array.isArray(skillsValue.data) ? skillsValue.data : undefined;
  // both exact discovery surfaces are mandatory
  if (hooks === undefined || skills === undefined) return false;
  let omxHooks = 0;
  const maintainedHooks: Record<string, unknown>[] = [];
  // reject any hook load error and every untrusted or disabled OMX hook
  for (const rawEntry of hooks) {
    const entry = isObject(rawEntry) ? rawEntry : undefined;
    // incomplete entries or load errors invalidate effective runtime state
    if (entry === undefined || !Array.isArray(entry.hooks) || !Array.isArray(entry.errors) || entry.errors.length > 0) return false;
    // inspect only hooks owned by the exact maintained plugin id
    for (const rawHook of entry.hooks) {
      const hook = isObject(rawHook) ? rawHook : undefined;
      // unrelated hooks do not contribute OMX identity
      if (hook?.source !== 'plugin' || typeof hook.pluginId !== 'string' || hook.pluginId.split('@')[0] !== 'oh-my-codex') continue;
      omxHooks += 1;
      maintainedHooks.push(hook);
      const trusted = hook.trustStatus === 'trusted' || hook.isManaged === true && hook.trustStatus === 'managed';
      // no trust bypass or modified/disabled hook can pass revalidation
      if (hook.enabled !== true || !trusted) return false;
    }
  }
  // the maintained workflow floor must be loaded on this exact process
  if (omxHooks === 0 || !hasNativeOmxWorkflowHookFloor(maintainedHooks)) return false;
  // require the maintained enabled skill in the addressed workspace entry
  for (const rawEntry of skills) {
    const entry = isObject(rawEntry) ? rawEntry : undefined;
    // ignore another cwd but reject no matching maintained skill below
    if (entry === undefined || entry.cwd !== cwd || !Array.isArray(entry.skills)) continue;
    // one exact enabled maintained skill proves effective installation presence
    if (entry.skills.some(skill => isObject(skill) && skill.enabled === true && (skill.name === 'deep-interview' || skill.name === 'oh-my-codex:deep-interview'))) return true;
  }
  return false;
}

// create one protocol client whose per-process callbacks own answer durability
export function createCodexAgentClient(options: CodexAgentClientOptions = {}): ProtocolClient {
  const configuredSchema = resolvedSchema(options.schema);
  const featureNames = new Set(options.nativeQuestionFeatureNames ?? ['default_mode_request_user_input']);
  // reject an empty or unsafe compatibility feature declaration
  if (featureNames.size === 0 || [...featureNames].some(name => !safeToken.test(name))) throw new Error('Codex native question feature schema is invalid');
  return (channel, publish, context) => {
    // capability proof belongs to this exact process generation, never another connection
    let schema = { ...configuredSchema };
    const nativeContext = context.nativeCodex as CodexNativeContext | undefined;
    const quietRecovery = nativeContext?.quietRecovery === true;
    // quiet recovery applies only to a known ordinary stock OMX conversation
    if (quietRecovery && (nativeContext?.kind !== 'omx' || nativeContext.resume === undefined || options.stockOmxActivation === undefined
        || options.qualifyStockOmxDeviceLogin !== undefined || options.qualifyStockOmxSandboxProbe !== undefined || options.qualifyStockOmxWorkflowCancel !== undefined)) throw new Error('Stock OMX quiet recovery scope is unavailable');
    // the isolated no-model diagnostic cannot coexist with authentication or reattachment
    if (options.qualifyStockOmxSandboxProbe !== undefined && (options.stockOmxActivation === undefined
      || options.qualifyStockOmxDeviceLogin !== undefined || nativeContext?.kind !== 'omx'
      || context.attached !== undefined || nativeContext.resume !== undefined
      || nativeContext.sandbox !== undefined && nativeContext.sandbox !== 'danger-full-access' || nativeContext.approvalPolicy !== undefined)) throw new Error('Stock OMX sandbox qualification scope is unavailable');
    // cancellation qualification is only available to the retained stock owner, never a fresh or plain agent
    if (options.qualifyStockOmxWorkflowCancel !== undefined && (options.stockOmxActivation === undefined
      || options.qualifyStockOmxDeviceLogin !== undefined || options.qualifyStockOmxSandboxProbe !== undefined
      || nativeContext?.kind !== 'omx' || context.attached === undefined || nativeContext.resume === undefined)) throw new Error('Stock OMX workflow cancellation qualification scope is unavailable');
    let rpc!: CodexLineClient;
    let threadId = nativeContext?.resume;
    let currentModel = context.model;
    let pendingModel: ModelSetting | undefined;
    let pendingServiceTier: string | undefined;
    let pendingReasoningSummary: NativeReasoningSummary | undefined;
    let observedReasoningSummary: NativeReasoningSummary | undefined;
    let pendingCollaborationMode: PendingCollaborationMode | undefined;
    let pendingCollaborationObservation: PendingCollaborationObservation | undefined;
    let collaborationSettingsSequence = 0;
    let latestCollaborationSettings: { sequence: number; value: unknown } | undefined;
    type SelectedSettingsAttempt = { threadId: string; epoch: number; floor: number; matches: (event: unknown) => boolean; matched?: unknown; sawEvent: boolean };
    let selectedSettingsAttempt: SelectedSettingsAttempt | undefined;
    let turnNotificationSequence = 0;
    let latestNotifiedTurnId: string | undefined;
    let collaborationCatalog: NativeCollaborationCatalog | undefined;
    const backgroundTerminalStops = new Map<string, PendingBackgroundTerminalStop>();
    let currentName: string | undefined;
    let freshNamingEpoch: number | undefined;
    let nameCandidate: { name: string; turnId: string } | undefined;
    let exactCompletedNamingTurn: string | undefined;
    let automaticNameWrite: AutomaticNameWrite | undefined;
    let activeTurnId: string | undefined;
    let lastSettledTurnId: string | undefined;
    let working: boolean | undefined = context.attached === undefined ? false : undefined;
    let starting = false;
    let analyticsAttempt: NativeAnalyticsAttempt | undefined;
    let cancelling = false;
    let selecting = false;
    let selectingThreadId: string | undefined;
    // a holder batch can deliver mcp status before selection's continuation
    let stockMcpSelectionThreadId: string | undefined;
    let selectionEpoch = 0;
    let reconciling = nativeContext?.resume !== undefined;
    let replayingHolder = context.attached !== undefined;
    let ownerClosed = false;
    let exited = false;
    let runtimeVersion: string | undefined = nativeContext?.runtimeVersion;
    let runtimePlatform: string | undefined;
    let cancelWaiter: CancelWaiter | undefined;
    let nameWaiter: NameWaiter | undefined;
    let compactWaiter: CompactWaiter | undefined;
    let sequence = 0;
    let recoveryUnknownShown = false;
    const retainedStockAttach = context.attached !== undefined && options.stockOmxActivation !== undefined;
    let retainedStockBeforeResponse = retainedStockAttach;
    let retainedStockGoal: Extract<StructuredEvent, { type: 'goal' }> | undefined;
    let retainedStockUsage: Extract<StructuredEvent, { type: 'usage' }> | undefined;
    let retainedStockTerminalTarget: string | undefined;
    let retainedStockPendingIdle = false;
    let retainedStockPendingTerminal: Extract<StructuredEvent, { type: 'turn' }> | undefined;
    let retainedIdleRevision = 0;
    let confirmingRetainedIdle = false;
    let readingOwnedTerminal = false;
    // hydrate the retained replay privately until the matched history replaces it
    const emit = (event: StructuredEvent): void => {
      // preserve receipts and keep only the latest metadata absent from thread history
      if (retainedStockBeforeResponse) {
        if (event.type === 'transcript' || event.type === 'turn' || event.type === 'conversation') return;
        if (event.type === 'goal') { retainedStockGoal = event; return; }
        if (event.type === 'usage') { retainedStockUsage = event; return; }
      }
      publish(event);
    };
    // a stock wrapper is never ready solely because the native thread was opened
    let stockOwnerReady = options.stockOmxActivation === undefined;
    let stockAccountAuthenticated = options.qualifyStockOmxDeviceLogin === undefined && options.qualifyStockOmxSandboxProbe === undefined;
    let stockDeviceLogin: StockOmxDeviceLoginController | undefined;
    let stockSandboxProbe: StockOmxSandboxProbeController | undefined;
    let stockWorkflowCancel: StockOmxWorkflowCancelController | undefined;
    // ordinary writes remain unavailable until both the fixed command and private state proof pass
    let stockWorkflowCancelApproved = options.qualifyStockOmxWorkflowCancel === undefined;
    let stockActivationViolation = false;
    let stockBootstrapStage = context.attached === undefined ? 'initialize' : 'reattach_owner';
    let stockActivationViolationStage: string | undefined;
    let stockActivationViolationMethod: string | undefined;
    let stockActivation: { notices: CodexRpcNotification[]; settle: () => void; frozen: boolean } | undefined;
    let stockGoalFeatureState: boolean | undefined;
    let stockGoalUnload: { threadId: string; closed(): void; complete: boolean } | undefined;
    let stockSelectionReplay: Array<CodexServerRequest | CodexRpcNotification> | undefined;
    let wakeStockSelectionReplay: (() => void) | undefined;
    let nativeWarningCount = 0;
    let nativeConfigWarningCount = 0;
    const nativeWarnings: string[] = [];
    const nativeMcpStatuses = new Map<string, 'starting' | 'ready' | 'failed' | 'cancelled'>();
    const startedTurns = new Set<string>();
    const notifiedStartedTurns = new Set<string>();
    const scheduledLifecycleStarts = new Set<string>();
    const publishedLifecycleStarts = new Set<string>();
    const managedStartCorrelations = new Map<string, string>();
    type UnavailableLifecycle = Extract<StructuredEvent, { type: 'native-lifecycle-unavailable' }>;
    type LifecycleReceipt = Exclude<NativeAgentLifecycle, { type: 'started' }> | UnavailableLifecycle;
    type TerminalLifecycle = Extract<NativeAgentLifecycle, { type: 'settled' }> | UnavailableLifecycle;
    const pendingLifecycle = new Map<string, LifecycleReceipt[]>();
    const retainedSettlements = new Map<string, TerminalLifecycle>();
    const settledTurns = new Set<string>();
    const turnOutcomes = new Map<string, 'completed' | 'interrupted' | 'failed'>();
    const lifecycleSettledTurns = new Set<string>();
    const assistantText = new Map<string, string>();
    const assistantTextOwners = new Map<string, string>();
    const turnAnswers = new Map<string, { itemId: string; text: string; final: boolean }>();
    const reasoningText = new Map<string, string>();
    const tools = new Map<string, TranscriptTool>();
    const toolOutputOwners = new Map<string, string>();
    // retain only bounded native file preview digests for the optional private qualification observer
    const approvalPreviews = new Map<string, StockOmxApprovalFilePreview>();
    const dialogs = new Map<string, NativeDialog>();
    const dialogByRequest = new Map<CodexRpcId, NativeDialog>();
    let nativeResolutionFrontier = Promise.resolve();
    let retainedLifecyclePending = 0;
    const replayChecks: Promise<void>[] = [];
    const replayedResolutions: CodexRpcId[] = [];
    const earlyUnsupported: CodexServerRequest[] = [];
    let reattachTimer: NodeJS.Timeout | undefined;
    let interruptReattach: ((reason: string) => void) | undefined;

    // disarm the bootstrap deadline after one transport outcome
    const finishReattach = (reason?: string): void => {
      // a detach must release waiters even while a host verifier is pending
      if (reason !== undefined) interruptReattach?.(reason);
      interruptReattach = undefined;
      clearTimeout(reattachTimer);
      reattachTimer = undefined;
      wakeStockSelectionReplay?.();
      wakeStockSelectionReplay = undefined;
    };

    // stale host or journal completion cannot reopen the closed channel
    const requireAttachedConnection = (): void => {
      // fresh startup follows its own process lifecycle
      if (context.attached !== undefined && (ownerClosed || exited)) throw new Error('Codex app-server reattach is no longer current');
    };

    // emit process loss once without closing or answering a native question
    const processFailed = (lossRecorded = false): void => {
      // explicit client detach leaves the holder child running
      if (ownerClosed || exited) return;
      exited = true;
      analyticsAttempt?.disconnect();
      analyticsAttempt = undefined;
      finishReattach('Codex app-server reattach channel closed');
      // transport loss cannot leave an initialization waiting for a terminal receipt
      if (stockActivation !== undefined) {
        stockActivationViolation = true;
        stockActivationViolationStage = 'activation_transport_loss';
        stockActivation.settle();
      }
      // same-holder authentication cannot survive loss of its sole native writer
      stockDeviceLogin?.fail('transport');
      stockSandboxProbe?.fail('transport');
      stockWorkflowCancel?.fail('transport');
      // unresolved accepted writes become unknown when their exact child is lost
      if (!lossRecorded && options.onNativeLoss !== undefined) {
        for (const dialog of dialogs.values()) void Promise.resolve(options.onNativeLoss(dialog.identity, 'process-lost')).catch(() => undefined);
      }
      cancelWaiter?.resolve(false);
      cancelWaiter = undefined;
      nameWaiter?.resolve(false);
      nameWaiter = undefined;
      compactWaiter?.resolve(false);
      compactWaiter = undefined;
      emit({ type: 'exited' });
    };

    // finish compaction only after both its exact item and turn settle
    const settleCompact = (): void => {
      const waiter = compactWaiter;
      // no compaction is awaiting authoritative lifecycle evidence
      if (waiter === undefined) return;
      // process loss cannot leave the operation pending forever
      if (ownerClosed || exited) {
        compactWaiter = undefined;
        waiter.resolve(false);
        return;
      }
      // acknowledgement and either lifecycle half are insufficient
      if (!waiter.itemSettled || !waiter.turnSettled) return;
      compactWaiter = undefined;
      waiter.resolve(!waiter.failed);
    };

    // finish cancel only after both the exact turn and its question requests close
    const settleCancel = (): void => {
      const waiter = cancelWaiter;
      // interrupt acknowledgement alone is not authoritative turn closure
      if (waiter === undefined) return;
      // a loss observed before waiter installation cannot leave cancel pending forever
      if (ownerClosed || exited) {
        cancelWaiter = undefined;
        waiter.resolve(false);
        return;
      }
      // retain the operation while either native closure signal is absent
      if (!settledTurns.has(waiter.turnId) || [...dialogs.values()].some(dialog => dialog.identity.turnId === waiter.turnId)) return;
      cancelWaiter = undefined;
      waiter.resolve(true);
    };

    // release public occupancy only after ordered durable receipts are published
    const releaseRetainedOccupancy = (): void => {
      if (!retainedStockAttach || ownerClosed || exited || retainedLifecyclePending > 0 || dialogs.size !== 0 || retainedSettlements.size !== 0) return;
      if (retainedStockPendingTerminal !== undefined) {
        const terminal = retainedStockPendingTerminal;
        retainedStockPendingTerminal = undefined;
        retainedStockPendingIdle = false;
        working = false;
        emit(terminal);
        return;
      }
      if (!retainedStockPendingIdle) return;
      retainedStockPendingIdle = false;
      const wasWorking = working;
      working = false;
      // preserve a known turn until its late terminal frame
      if (activeTurnId !== undefined) {
        retainedStockTerminalTarget = activeTurnId;
        activeTurnId = undefined;
      }
      if (!retainedStockBeforeResponse && threadId !== undefined && wasWorking !== false) emit({ type: 'native-thread-status', conversationId: threadId, working: false });
    };

    // extend the durable callback frontier only while retained receipts are pending
    const queueRetainedLifecycle = (operation: () => void | Promise<void>): Promise<void> => {
      // excessive outstanding receipts detach without affecting the holder
      if (retainedLifecyclePending >= 2_048) {
        rpc.close();
        processFailed();
        return Promise.resolve();
      }
      retainedLifecyclePending += 1;
      const queued = nativeResolutionFrontier.then(() => {
        if (!ownerClosed && !exited) return operation();
      }).finally(() => {
        retainedLifecyclePending -= 1;
        // the successor may appear only after all earlier receipts are published
        if (retainedLifecyclePending === 0 && !reconciling) {
          releaseRetainedOccupancy();
          for (const dialog of dialogs.values()) publishNativeQuestion(dialog);
        }
      });
      nativeResolutionFrontier = queued;
      void queued.catch(() => undefined);
      return queued;
    };

    // publish positive and unavailable receipts through the same wire order
    const emitLifecycleReceipt = (receipt: LifecycleReceipt): void => {
      if (receipt.type === 'native-lifecycle-unavailable') emit(receipt);
      else emit({ type: 'native-lifecycle', lifecycle: receipt });
    };

    // queue fresh-child lifecycle until its managed turn correlation is authoritative
    const nativeLifecycle = (lifecycle: LifecycleReceipt): void => {
      const awaitingManagedStart = starting || managedStartCorrelations.has(lifecycle.turnId) || scheduledLifecycleStarts.has(lifecycle.turnId);
      // only pre-existing reattach turns bypass new managed-start correlation
      if ((context.attached !== undefined && !awaitingManagedStart) || publishedLifecycleStarts.has(lifecycle.turnId)) {
        emitLifecycleReceipt(lifecycle);
        return;
      }
      const queued = pendingLifecycle.get(lifecycle.turnId) ?? [];
      // bound optional calendar evidence without affecting the native process
      if (queued.length < 8) queued.push(lifecycle);
      pendingLifecycle.set(lifecycle.turnId, queued);
      // discard only the oldest uncorrelated optional turn when the bound is exceeded
      if (pendingLifecycle.size > 128) pendingLifecycle.delete(pendingLifecycle.keys().next().value as string);
    };

    // publish an exact managed start only after response and notification agree
    const publishLifecycleStart = (id: string): void => {
      const clientUserMessageId = managedStartCorrelations.get(id);
      // an unrelated or notification-only turn cannot claim a managed delivery
      if (threadId === undefined || clientUserMessageId === undefined || !notifiedStartedTurns.has(id) || scheduledLifecycleStarts.has(id) || publishedLifecycleStarts.has(id)) return;
      const conversationId = threadId;
      scheduledLifecycleStarts.add(id);
      const startedAt = Date.now();
      // preserve authoritative receipt order after the correlated start
      const publish = (): void => {
        scheduledLifecycleStarts.delete(id);
        publishedLifecycleStarts.add(id);
        emit({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId, turnId: id, clientUserMessageId, at: startedAt } });
        const queued = pendingLifecycle.get(id) ?? [];
        pendingLifecycle.delete(id);
        for (const lifecycle of queued) emitLifecycleReceipt(lifecycle);
      };
      if (retainedLifecyclePending > 0) void queueRetainedLifecycle(publish);
      else publish();
    };

    // publish one turn start at most once
    const turnStarted = (id: string, authoritative = false): void => {
      // historical starts cannot establish a retained control target
      if (retainedStockBeforeResponse) return;
      const firstNotice = authoritative && !notifiedStartedTurns.has(id);
      // retain exact notification evidence even when the start response arrived first
      if (authoritative) {
        turnNotificationSequence += 1;
        latestNotifiedTurnId = id;
        notifiedStartedTurns.add(id);
        publishLifecycleStart(id);
      }
      // another exact turn supersedes an unconfirmed settings observation
      if (pendingCollaborationObservation !== undefined && pendingCollaborationObservation.turnId !== id) pendingCollaborationObservation = undefined;
      // a first valid retained notice grants controls even after delivery acceptance
      if (retainedStockAttach && firstNotice && !settledTurns.has(id)) {
        activeTurnId = id;
        working = true;
        retainedStockPendingIdle = false;
        retainedStockPendingTerminal = undefined;
        retainedStockTerminalTarget = undefined;
        emit({ type: 'turn', turn: { type: 'started' }, nativeTurnId: id });
      }
      // duplicate start notifications replace no lifecycle state
      if (settledTurns.has(id) || startedTurns.has(id)) return;
      // a new exact target supersedes an earlier completion wait
      retainedStockTerminalTarget = undefined;
      startedTurns.add(id);
      // retained managed delivery can mark busy without opening controls
      if (!retainedStockAttach) activeTurnId = id;
      working = true;
      if (!retainedStockAttach || !firstNotice) emit({ type: 'turn', turn: { type: 'started' } });
    };

    // publish one terminal turn transition and preserve unresolved native input
    const turnCompleted = (turn: Json): void => {
      // require the exact active thread's known terminal turn
      if (typeof turn.id !== 'string' || settledTurns.has(turn.id)) return;
      const terminal = turn.status === 'completed' ? 'completed' : turn.status === 'interrupted' ? 'interrupted' : turn.status === 'failed' ? 'failed' : undefined;
      // ignore nonterminal turn snapshots
      if (terminal === undefined) return;
      const historicalTerminal = retainedStockBeforeResponse;
      const unknownAtTerminal = retainedStockAttach && recoveryUnknownShown;
      // a settled staged turn can no longer acquire current mode from a delayed event
      if (pendingCollaborationObservation?.turnId === turn.id) pendingCollaborationObservation = undefined;
      settledTurns.add(turn.id);
      turnOutcomes.set(turn.id, terminal);
      lifecycleSettledTurns.add(turn.id);
      lastSettledTurnId = turn.id;
      startedTurns.add(turn.id);
      const wasCurrent = activeTurnId === turn.id || working === false && retainedStockTerminalTarget === turn.id;
      // only the matching active turn retires current working state
      if (wasCurrent) {
        activeTurnId = undefined;
        retainedStockTerminalTarget = undefined;
        if (!retainedStockAttach) working = false;
        cancelling = false;
      }
      const answer = turnAnswers.get(turn.id);
      const message = answer?.text ?? '';
      turnAnswers.delete(turn.id);
      const turnIdentity = retainedStockAttach ? { nativeTurnId: turn.id } : {};
      emit({ type: 'transcript', item: { id: `${turn.id}:settled`, kind: 'settled', outcome: terminal === 'completed' ? 'done' : terminal === 'interrupted' ? 'cancelled' : 'failed' }, ...turnIdentity });
      // an older terminal event cannot release the restored active thread for writes
      const preview = terminal === 'completed' && answer !== undefined && message.trim() !== ''
        ? { previewAnswer: message, ...(retainedStockAttach && answer.final ? { previewAnswerItemId: answer.itemId } : {}) } : {};
      const event: Extract<StructuredEvent, { type: 'turn' }> = { type: 'turn', turn: terminal === 'completed' ? { type: 'settled', message } : terminal === 'interrupted' ? { type: 'aborted' } : { type: 'failed' }, ...preview, ...turnIdentity };
      if (!retainedStockAttach) emit(event);
      else if (wasCurrent) retainedStockPendingTerminal = event;
      // terminal native notification is the authoritative calendar boundary
      if (threadId !== undefined) {
        const lifecycle = { type: 'settled', conversationId: threadId, turnId: turn.id, outcome: terminal === 'completed' ? 'done' : terminal === 'interrupted' ? 'cancelled' : 'failed', at: Date.now() } as const;
        const hasRetainedDialog = retainedStockAttach && [...dialogs.values()].some(dialog => dialog.identity.turnId === lifecycle.turnId);
        const hasUnprovedClosure = unknownAtTerminal || retainedStockAttach && !hasRetainedDialog && !notifiedStartedTurns.has(lifecycle.turnId);
        // one resolved callback cannot certify a turn with aggregate uncertainty
        const receipt: TerminalLifecycle = historicalTerminal || hasUnprovedClosure
          ? { type: 'native-lifecycle-unavailable', conversationId: lifecycle.conversationId, turnId: lifecycle.turnId, reason: historicalTerminal ? 'reattach-terminal-without-timestamp' : 'retained-terminal-without-question-proof' }
          : lifecycle;
        // hold even an unavailable receipt behind a known callback's durable closure
        if (hasRetainedDialog) retainedSettlements.set(lifecycle.turnId, receipt);
        else if (retainedLifecyclePending > 0) void queueRetainedLifecycle(() => nativeLifecycle(receipt));
        else nativeLifecycle(receipt);
      }
      releaseRetainedOccupancy();
      // bind a compaction turn to its terminal status
      if (compactWaiter?.turnId === turn.id) {
        compactWaiter.turnSettled = true;
        compactWaiter.failed ||= terminal !== 'completed';
        settleCompact();
      }
      settleCancel();
    };

    // publish the exact native aggregate without any expiry or dismissal path
    const publishNativeQuestion = (dialog: NativeDialog): void => {
      // unresolved journal work cannot grant publication or successor answer authority
      if (ownerClosed || exited || retainedLifecyclePending > 0 || dialog.published || dialog.resolving || dialog.recoveryUnknown === true || dialogs.get(dialog.identity.questionId) !== dialog || [...dialogs.values()].some(pending => pending.resolving)) return;
      dialog.published = true;
      const first = dialog.native.questions[0]!;
      // qualifications and resumed dialogs do not supply live answer latency
      if (!reconciling && !('approval' in dialog.native) && analyticsAttempt?.conversationId === dialog.identity.threadId) {
        dialog.analytics = { attempt: analyticsAttempt, answering: 0 };
        analyticsAttempt.observe({ ...analyticsStamp(), type: 'question-opened', turnId: dialog.identity.turnId, questionId: dialog.identity.questionId });
      }
      emit({
        type: 'question',
        question: {
          id: dialog.identity.questionId,
          text: dialog.native.questions.length === 1 ? first.question : `Codex asks ${dialog.native.questions.length} questions`,
          ...('approval' in dialog.native ? { permission: true as const, ...(dialog.native.detail === undefined ? {} : { detail: dialog.native.detail }) } : {}),
          field: dialog.native.questions.length === 1 && first.options.length > 0
            ? { kind: 'choice', choices: first.options.map(option => option.label), descriptions: first.options.map(option => option.description) }
            : { kind: 'text', multiline: true },
          nativeFields: dialog.native.questions
        }
      });
      nativeLifecycle({ type: 'question-opened', conversationId: dialog.identity.threadId, turnId: dialog.identity.turnId, requestId: dialog.identity.requestId, itemId: dialog.identity.itemId, at: Date.now() });
    };

    // show an uncertain accepted answer without exposing a resend action
    const publishRecoveryUnknown = (dialog?: NativeDialog): void => {
      // one pending request produces one stable recovery notice
      if (recoveryUnknownShown || dialog?.recoveryUnknown === true) return;
      recoveryUnknownShown = true;
      if (dialog !== undefined) dialog.recoveryUnknown = true;
      emit({ type: 'status', key: 'native-answer-recovery', text: 'Native answer outcome unknown. The answer was not resent; cancel the turn if it remains waiting.' });
      emit({ type: 'transcript', item: { id: `codex-notice-${sequence += 1}`, kind: 'notice', text: 'Native answer outcome unknown. The answer was not resent.', tone: 'warning' } });
    };

    // clear recovery copy only after exact native resolution evidence
    const clearRecoveryUnknown = (): void => {
      // duplicate resolution observations produce no duplicate status mutation
      if (!recoveryUnknownShown) return;
      recoveryUnknownShown = false;
      emit({ type: 'status', key: 'native-answer-recovery' });
    };

    // only the current journal may clear its aggregate unknown warning
    const recheckRetainedRecovery = async (resolvedThread: string): Promise<void> => {
      const epoch = selectionEpoch;
      const pending = dialogs.values().next().value as NativeDialog | undefined;
      const fence = (): boolean => !ownerClosed && !exited && !reconciling && recoveryUnknownShown && threadId === resolvedThread && selectionEpoch === epoch
        && dialogs.size === (pending === undefined ? 0 : 1) && dialogs.values().next().value === pending && pending?.resolving !== true;
      if (!fence()) return;
      const result = await options.onNativeResume?.(resolvedThread, pending?.identity, []);
      if (!fence() || result !== (pending === undefined ? 'none' : 'unanswered')) return;
      clearRecoveryUnknown();
      // an independently unanswered current callback can now be published
      if (pending !== undefined) {
        delete pending.recoveryUnknown;
        publishNativeQuestion(pending);
      }
    };

    // retain one exact native request and reconcile replays before republishing it
    const openNativeQuestion = (request: CodexServerRequest): void => {
      const native = nativeCodexInteractiveRequest(request);
      const questionId = codexQuestionId(request);
      // an invalid native request cannot be answered or hidden
      if (native === undefined || questionId === undefined || !validNativeTurnId(native.turnId)) throw new Error('Codex app-server native question is invalid');
      const expectedThreadId = selecting ? selectingThreadId : threadId;
      // no question may precede selection of its exact thread
      if (expectedThreadId === undefined || native.threadId !== expectedThreadId) throw new Error('Codex app-server native question changed thread');
      // a live question cannot replace another active turn identity
      if (!reconciling && activeTurnId !== undefined && native.turnId !== activeTurnId) throw new Error('Codex app-server native question changed turn');
      // one active callback may follow resolved callbacks awaiting bounded durable closure
      if (dialogs.has(questionId) || dialogs.size >= maxPendingNativeResolutions || [...dialogs.values()].some(dialog => !dialog.resolving)) throw new Error('Codex app-server native question state is ambiguous');
      const identity: CodexNativeRequestIdentity = {
        kind: nativeContext?.kind ?? 'codex',
        questionId,
        threadId: native.threadId,
        turnId: native.turnId,
        itemId: native.itemId,
        method: request.method as CodexNativeRequestIdentity['method'],
        requestId: request.id,
        questionIds: native.questions.map(question => question.id)
      };
      const dialog = { identity, request, native, published: false, resolving: false };
      dialogs.set(questionId, dialog);
      dialogByRequest.set(request.id, dialog);
      // a retained callback grants authority for its dialog only
      if (!retainedStockAttach) activeTurnId = native.turnId;
      else {
        retainedStockPendingIdle = false;
        if (retainedStockPendingTerminal?.nativeTurnId !== native.turnId) retainedStockPendingTerminal = undefined;
      }
      working = true;
      // every resume must let the durable owner reject already-accepted or changed work
      if (reconciling && options.onNativeResume === undefined && options.onNativeReplay !== undefined) {
        replayChecks.push(options.onNativeReplay(identity).then(accepted => {
          // a rejected replay fails bootstrap without an answer or blind resend
          if (!accepted) throw new Error('Codex app-server native replay was rejected');
        }));
        return;
      }
      // defer all resumed requests until waiting status is cross-checked
      if (reconciling) return;
      publishNativeQuestion(dialog);
    };

    // retire the exact dialog from both local indexes
    const removeNativeQuestion = (dialog: NativeDialog): void => {
      // an older closure cannot erase a successor that reused its lookup key
      if (dialogs.get(dialog.identity.questionId) === dialog) dialogs.delete(dialog.identity.questionId);
      // native rpc ids may be reused after upstream resolution
      if (dialogByRequest.get(dialog.identity.requestId) === dialog) dialogByRequest.delete(dialog.identity.requestId);
    };

    // close only questions opened by the same admitted attempt
    const observeQuestionTerminal = (dialog: NativeDialog, type: 'question-answered' | 'question-cancelled' | 'question-closed'): void => {
      const state = dialog.analytics;
      // a replaced connection or already settled outcome cannot give fresh evidence
      if (state === undefined || state.attempt !== analyticsAttempt || state.terminal || ownerClosed || exited) return;
      // wait for exact owner completion before classifying a racing resolution
      if (type === 'question-closed' && (!state.resolved || state.answering > 0 || state.cancelling)) return;
      state.terminal = true;
      state.attempt.observe({ ...analyticsStamp(), type, turnId: dialog.identity.turnId, questionId: dialog.identity.questionId });
    };

    // durably record exact resolution before releasing any live input
    const recordNativeResolution = async (dialog: NativeDialog, replayed: boolean, at: number): Promise<void> => {
      // queued journal work cannot reopen a detached connection
      if (ownerClosed || exited) return;
      try {
        await options.onNativeResolution?.(dialog.identity);
      } catch {
        // persist ambiguity before detaching this unusable connection
        try { await options.onNativeLoss?.(dialog.identity, 'resolution-callback-failed'); } catch {
          // loss persistence failure cannot restore answer authority
        }
        // replay reconciliation owns failure before it can publish history
        if (replayed) throw new Error('Codex app-server replay resolution could not be recorded');
        rpc.close();
        processFailed(true);
        return;
      }
      // durable completion cannot publish after either kind of connection detaches
      if (ownerClosed || exited) return;
      // historical dialogs were already removed in wire order
      if (!replayed) removeNativeQuestion(dialog);
      // record exact closure even if the provider supplies no reason
      if (dialog.analytics !== undefined) {
        dialog.analytics.resolved = true;
        observeQuestionTerminal(dialog, 'question-closed');
      }
      nativeLifecycle({ type: 'question-resolved', conversationId: dialog.identity.threadId, turnId: dialog.identity.turnId, requestId: dialog.identity.requestId, itemId: dialog.identity.itemId, at });
      // keep a terminal-before-resolution receipt bound to the exact turn
      const heldSettlement = retainedSettlements.get(dialog.identity.turnId);
      if (heldSettlement !== undefined && ![...dialogs.values()].some(pending => pending.identity.turnId === dialog.identity.turnId)) {
        retainedSettlements.delete(dialog.identity.turnId);
        nativeLifecycle(heldSettlement);
      }
      if (!retainedStockAttach && dialog.recoveryUnknown === true) clearRecoveryUnknown();
      // close only an aggregate that this connection actually published
      if (dialog.published) emit({ type: 'question-closed', id: dialog.identity.questionId });
      // publish only the retained live successor after all preceding resolutions settle
      if (!reconciling && !retainedStockAttach) {
        // intermediate callbacks already resolved on the wire remain hidden
        for (const pending of dialogs.values()) publishNativeQuestion(pending);
      }
      // a resolved dialog does not identify which journal operation was unknown
      if (retainedStockAttach) {
        try { await recheckRetainedRecovery(dialog.identity.threadId); } catch { /* keep the warning if the read failed */ }
      }
      settleCancel();
    };

    // reconcile historical callbacks in wire order without bypassing journal checks
    const resolveNativeQuestion = (dialog: NativeDialog, thread: unknown): void => {
      // unrelated or duplicate resolutions cannot retire this dialog
      if (thread !== dialog.identity.threadId || dialog.resolving) return;
      dialog.resolving = true;
      const replayed = reconciling && !dialog.published;
      // the next replay frame may already contain another exact pending callback
      if (replayed) removeNativeQuestion(dialog);
      // preserve native wire order across asynchronous journal callbacks
      const receivedAt = Date.now();
      const record = (): Promise<void> => recordNativeResolution(dialog, replayed, receivedAt);
      const recorded = retainedStockAttach ? queueRetainedLifecycle(record) : nativeResolutionFrontier.then(record);
      if (!retainedStockAttach) nativeResolutionFrontier = recorded;
      // resumed publication must still await every exact journal callback
      if (replayed) replayChecks.push(recorded);
      // observe failures even before bootstrap can await its replay frontier
      void recorded.catch(() => undefined);
    };

    // tag retained output only with its exact native wire turn
    const retainedWireTurn = (wireThread: unknown, wireTurn: unknown): { nativeTurnId?: string } => {
      return retainedStockAttach && threadId !== undefined && wireThread === threadId && validNativeTurnId(wireTurn) ? { nativeTurnId: wireTurn } : {};
    };

    // keep exact answer evidence through the retained turn's idle-to-terminal gap
    const answerTurn = (wireTurn?: string): string | undefined => {
      const target = activeTurnId ?? (retainedStockAttach && working === false ? retainedStockTerminalTarget : undefined);
      return retainedStockAttach && wireTurn !== target ? undefined : target;
    };

    // replace retained assistant text and retire any invalidated answer candidate
    const cacheRetainedAssistant = (itemId: string, value: string, owner?: string): void => {
      const previousOwner = assistantTextOwners.get(itemId);
      if (previousOwner !== undefined && previousOwner !== owner && turnAnswers.get(previousOwner)?.itemId === itemId) turnAnswers.delete(previousOwner);
      assistantText.set(itemId, value);
      if (owner === undefined) assistantTextOwners.delete(itemId);
      else assistantTextOwners.set(itemId, owner);
    };

    // revoke exact finality without replacing the displayed answer
    const revokeRetainedResponse = (itemId: string, priorOwner?: string, wireOwner?: string): void => {
      const answer = priorOwner === undefined ? undefined : turnAnswers.get(priorOwner);
      if (answer?.itemId === itemId) answer.final = false;
      const held = retainedStockPendingTerminal;
      const heldTurn = held?.nativeTurnId;
      if (held?.previewAnswerItemId === itemId && heldTurn !== undefined && (heldTurn === priorOwner || heldTurn === wireOwner)) delete held.previewAnswerItemId;
      // only a settled known owner could have published eligible response evidence
      if (!retainedStockBeforeResponse && threadId !== undefined && priorOwner !== undefined && notifiedStartedTurns.has(priorOwner) && settledTurns.has(priorOwner)) {
        emit({ type: 'native-response-unavailable', conversationId: threadId, turnId: priorOwner, itemId });
      }
    };

    // publish one authoritative item snapshot or replacement
    const itemEvent = (value: unknown, completed = false, notificationTurnId?: unknown, notificationThreadId?: unknown): void => {
      const nativeItem = isObject(value) ? value : undefined;
      const wireTurn = retainedWireTurn(notificationThreadId, notificationTurnId);
      // even a filtered replacement must preserve only the exact unchanged final proof
      if (retainedStockAttach && typeof nativeItem?.id === 'string' && assistantText.has(nativeItem.id)) {
        const owner = assistantTextOwners.get(nativeItem.id);
        const textItem = nativeItem.type === 'agentMessage' && typeof nativeItem.text === 'string';
        const unchangedFinal = owner !== undefined && textItem && completed && nativeItem.phase === 'final_answer'
          && nativeItem.text !== '' && nativeItem.text === assistantText.get(nativeItem.id) && owner === wireTurn.nativeTurnId;
        if (!unchangedFinal) revokeRetainedResponse(nativeItem.id, owner, wireTurn.nativeTurnId);
        // an incompatible replacement cannot supply the late terminal's response
        if ((!textItem || nativeItem.text === '') && owner !== undefined && owner === retainedStockTerminalTarget && turnAnswers.get(owner)?.itemId === nativeItem.id) turnAnswers.delete(owner);
        // empty snapshots reset the prefix and other kinds invalidate its owner
        if (textItem && nativeItem.text === '') cacheRetainedAssistant(nativeItem.id, '', wireTurn.nativeTurnId);
        else if (!textItem) assistantTextOwners.delete(nativeItem.id);
      }
      // bind only an exact compaction item from the operation's own turn
      if (compactWaiter !== undefined && nativeItem?.type === 'contextCompaction' && typeof nativeItem.id === 'string' && typeof notificationTurnId === 'string' && (compactWaiter.turnId === undefined || compactWaiter.turnId === notificationTurnId)) {
        compactWaiter.turnId = notificationTurnId;
        compactWaiter.itemId = nativeItem.id;
        const outcome = turnOutcomes.get(notificationTurnId);
        // a terminal turn may have arrived before its final compaction item
        if (outcome !== undefined) {
          compactWaiter.turnSettled = true;
          compactWaiter.failed ||= outcome !== 'completed';
        }
        // item completion is authoritative even if its start notification was missed
        if (completed) compactWaiter.itemSettled = true;
        settleCompact();
      }
      const item = codexTranscriptItem(value);
      // ignore only native item kinds this schema does not map
      if (item === undefined) return;
      // reuse the rendered item to project only fixed metadata from the exact wire turn
      if (!reconciling && analyticsAttempt !== undefined && notificationThreadId === analyticsAttempt.conversationId && typeof notificationTurnId === 'string') {
        // the transcript fallback for unknown status is not outcome evidence
        const toolStatus = nativeItem?.status;
        // an exact tool completion may arrive without its start
        if (item.kind === 'tool') analyticsAttempt.observe({
          ...analyticsStamp(), type: completed ? 'tool-ended' : 'tool-started', turnId: notificationTurnId,
          toolId: item.id, tool: analyticsTool(nativeItem?.type),
          ...(completed && (toolStatus === 'failed' || toolStatus === 'completed') ? { failed: toolStatus === 'failed' } : {}),
          ...(completed && item.durationMs !== undefined && Number.isFinite(item.durationMs) ? { durationMs: item.durationMs } : {})
        });
        // an authored item can prove the first visible response
        if (item.kind === 'message' && item.role === 'assistant' && item.text.trim() !== '') analyticsAttempt.observe({ ...analyticsStamp(), type: 'first-response', turnId: notificationTurnId });
      }
      // keep item replacement separate from exact turn settlement text
      if (item.kind === 'message' && item.role === 'assistant') {
        if (retainedStockAttach) cacheRetainedAssistant(item.id, item.text, wireTurn.nativeTurnId);
        const target = answerTurn(wireTurn.nativeTurnId);
        // only a complete final snapshot proves the authored response item
        if (target !== undefined) {
          const final = completed && nativeItem?.phase === 'final_answer' && nativeItem.text === item.text;
          turnAnswers.set(target, { itemId: item.id, text: item.text, final });
        }
      }
      // retain tool records so bounded output deltas replace the same item
      if (item.kind === 'tool') {
        tools.set(item.id, item);
        if (wireTurn.nativeTurnId === undefined) toolOutputOwners.delete(item.id);
        else toolOutputOwners.set(item.id, wireTurn.nativeTurnId);
      }
      emit({ type: 'transcript', item, ...wireTurn });
    };

    // classify only fixed protocol kinds without reading tool names or payloads
    const analyticsTool = (value: unknown): AnalyticsTool => {
      switch (value) {
        case 'commandExecution': return 'shell';
        case 'fileChange': return 'file-change';
        case 'mcpToolCall': return 'mcp';
        case 'webSearch': return 'search';
        case 'collabAgentToolCall': return 'agent';
        default: return 'other';
      }
    };

    // publish only a stock settings event that follows the exact staged turn request
    const publishCollaborationObservation = (): void => {
      const pending = pendingCollaborationObservation;
      const observed = latestCollaborationSettings;
      // a stale selection, earlier event or absent staged turn proves no current mode
      if (pending === undefined || observed === undefined || observed.sequence <= pending.afterSequence
          || threadId !== pending.conversationId || selectionEpoch !== pending.selectionEpoch) return;
      const readback = nativeCodexCollaborationObservation(observed.value, pending.conversationId, pending.turnId);
      // only the exact requested mode promotes current state
      if (readback?.mode !== pending.mode) return;
      pendingCollaborationObservation = undefined;
      emit({ type: 'collaboration-mode', current: readback });
    };

    // write only selected-thread presentation or collaboration settings and require a later exact native event
    const updateSelectedSettings = async (change: { collaborationMode: Json } | { summary: NativeReasoningSummary }, matches: (event: unknown) => boolean): Promise<{ status: 'updated'; event: unknown } | { status: 'unsupported' | 'denied' | 'unverified' }> => {
      const selectedThreadId = threadId;
      const epoch = selectionEpoch;
      const floor = collaborationSettingsSequence;
      if (selectedThreadId === undefined || !idle() || selecting || selectedSettingsAttempt !== undefined) return { status: 'denied' };
      const attempt: SelectedSettingsAttempt = { threadId: selectedThreadId, epoch, floor, matches, sawEvent: false };
      selectedSettingsAttempt = attempt;
      const current = (): boolean => selectedThreadId === threadId && epoch === selectionEpoch && !selecting && !ownerClosed && !exited && idle();
      try {
        const result = await rpc.request('thread/settings/update', { threadId: selectedThreadId, ...change });
        // the stock operation acknowledges with an empty response and separate settings event
        if (!isObject(result) || Object.keys(result).length !== 0 || !current()) return { status: 'unverified' };
        const deadline = Date.now() + 1_000;
        // retain one matching event even when unrelated events precede or follow it
        while (current()) {
          if (attempt.matched !== undefined) return { status: 'updated', event: attempt.matched };
          if (Date.now() >= deadline) break;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        return { status: 'unverified' };
      } catch (error) {
        // only method absence permits the old staged next-turn behavior
        if (error instanceof CodexRpcRequestError && error.code === -32601 && current() && !attempt.sawEvent) {
          publishContractCapabilities({ stockThreadSettingsUpdate: false });
          return { status: 'unsupported' };
        }
        // a definitive RPC refusal without any observed change leaves the prior observation intact
        return { status: error instanceof CodexRpcRequestError && !attempt.sawEvent ? 'denied' : 'unverified' };
      } finally {
        // late settings notifications cannot satisfy an already-retired operation
        if (selectedSettingsAttempt === attempt) selectedSettingsAttempt = undefined;
      }
    };

    // retain post-proof events until the restored snapshot is installed
    const bufferStockSelectionReplay = (envelope: CodexRpcNotification | CodexServerRequest): boolean => {
      // other native sessions have no post-selection buffer
      if (stockSelectionReplay === undefined) return false;
      // an excessive replay cannot publish a partial turn
      if (stockSelectionReplay.length >= 2_048) {
        stockActivationViolationStage = retainedStockAttach ? 'reattach_selection_overflow' : 'goal_reload_overflow';
        rpc.close();
        processFailed();
      } else {
        stockSelectionReplay.push(envelope);
        wakeStockSelectionReplay?.();
        wakeStockSelectionReplay = undefined;
      }
      return true;
    };

    // native resume may replay its pending callback after sending the snapshot
    const waitForRetainedQuestion = async (selectedThread: string, selectedTurn: string, waitingOnApproval: boolean): Promise<Map<CodexRpcNotification, CodexRpcId>> => {
      const replay = stockSelectionReplay!;
      // scan each buffered envelope only once within the existing reattach deadline
      for (let index = 0; ; index += 1) {
        while (index >= replay.length) {
          await new Promise<void>(resolve => { wakeStockSelectionReplay = resolve; });
          requireAttachedConnection();
        }
        const request = replay[index]!;
        if (request.kind !== 'request') continue;
        const native = nativeCodexInteractiveRequest(request);
        // unrelated protocol callbacks still follow ordinary dispatch after bootstrap
        if (native === undefined && request.method !== 'item/tool/requestUserInput' && request.method !== 'item/commandExecution/requestApproval' && request.method !== 'item/fileChange/requestApproval') continue;
        if (native === undefined || native.threadId !== selectedThread || native.turnId !== selectedTurn || ('approval' in native) !== waitingOnApproval) throw new Error('Stock OMX retained question does not match resume');
        const priorResolutions = new Map<CodexRpcNotification, CodexRpcId>();
        // a terminal or resolution preceding this replay voids its snapshot claim
        for (const earlier of replay.slice(0, index)) {
          if (earlier.kind !== 'notification' || !isObject(earlier.params) || earlier.params.threadId !== selectedThread) continue;
          const { requestId, status, turn } = earlier.params;
          if (earlier.method === 'serverRequest/resolved' && requestId === request.id
              || earlier.method === 'thread/status/changed' && isObject(status) && status.type === 'idle'
              || earlier.method === 'turn/completed' && isObject(turn) && turn.id === selectedTurn) throw new Error('Stock OMX retained question was superseded');
          // include earlier exact resolutions in the durable resume check
          if (earlier.method === 'serverRequest/resolved' && (typeof requestId === 'number' && Number.isSafeInteger(requestId)
              || typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 256)) priorResolutions.set(earlier, requestId);
        }
        // claim only this exact callback and keep all later events in wire order
        replay.splice(index, 1);
        openNativeQuestion(request);
        return priorResolutions;
      }
    };

    // consume one notification only when its exact schema and thread binding are known
    const notification = (notice: CodexRpcNotification): void => {
      const params = isObject(notice.params) ? notice.params : undefined;
      // reload events may arrive before the new response
      if (bufferStockSelectionReplay(notice)) return;
      // accept only the bounded native unload acknowledgement
      if (stockGoalUnload !== undefined && params !== undefined && notice.method === 'thread/closed' && exactStockLifecycleKeys(params, ['threadId'])) {
        // another closure cannot release the selected thread
        if (params.threadId === stockGoalUnload.threadId) stockGoalUnload.closed();
        return;
      }
      // the temporary session can become unloaded while owner proof is frozen
      if (stockGoalUnload !== undefined && params?.threadId === stockGoalUnload.threadId && notice.method === 'thread/status/changed'
          && exactStockLifecycleKeys(params, ['threadId', 'status']) && isObject(params.status)
          && exactStockLifecycleKeys(params.status, ['type']) && (params.status.type === 'idle' || params.status.type === 'notLoaded')) return;
      // initialization notifications are separate from ordinary prompt and transcript state
      if (stockActivation !== undefined) {
        // exact passive lifecycle refreshes have no selected-turn or owner effect
        if (harmlessStockPreOwnerNotification(notice, threadId ?? selectingThreadId)) return;
        if (stockActivation.frozen || stockActivation.notices.length >= 256) {
          stockActivationViolation = true;
          stockActivationViolationStage = stockActivation.frozen ? 'activation_notice_after_freeze' : 'activation_notice_overflow';
        }
        else stockActivation.notices.push(notice);
        if (stockActivationViolation || notice.method === 'turn/completed') stockActivation.settle();
        return;
      }
      // a no-model probe accepts only passive refreshes, not additional native execution
      if (stockSandboxProbe !== undefined) {
        if (!harmlessStockPreOwnerNotification(notice, threadId ?? selectingThreadId)
          && !harmlessStockLoginStatus(notice, threadId ?? selectingThreadId)) stockSandboxProbe.fail('unexpected-notice');
        return;
      }
      // the fixture-only login owns only exact account completion and passive refreshes
      if (stockDeviceLogin !== undefined && !stockAccountAuthenticated) {
        // an exact correlated completion is consumed by the closed login state machine
        if (stockDeviceLogin.notification(notice)) return;
        // source-pinned account and catalog refreshes have no turn or callback effect
        if (harmlessStockPreOwnerNotification(notice, threadId ?? selectingThreadId)
          || harmlessStockLoginStatus(notice, threadId ?? selectingThreadId)) return;
        stockDeviceLogin.fail('unexpected-notice');
        return;
      }
      // the fresh stock owner has not yet acquired ordinary turn authority
      if (!stockOwnerReady) {
        if (harmlessStockPreOwnerNotification(notice, threadId ?? selectingThreadId)) {
          // the exact global lifecycle refresh has no thread, turn, callback or owner effect
          return;
        } else if (notice.method === stockMcpStartupMethod && selecting && threadId === undefined && selectingThreadId === undefined
            && typeof params?.threadId === 'string' && safeToken.test(params.threadId)
            && (stockMcpSelectionThreadId === undefined || stockMcpSelectionThreadId === params.threadId)
            && validStockMcpStartupParams(params)) {
          // retain only an untrusted candidate identity, never the status or error
          stockMcpSelectionThreadId = params.threadId;
          return;
        } else if (notice.method === 'thread/goal/cleared' && nativeContext?.resume !== undefined && selecting
            && selectingThreadId === nativeContext.resume && params !== undefined
            && exactStockLifecycleKeys(params, ['threadId']) && params.threadId === nativeContext.resume) {
          // stock resume reports the selected goal absence before the owner is established
          return;
        } else if (notice.method === 'thread/goal/updated' && nativeContext?.kind === 'omx'
            && nativeContext.resume !== undefined && selecting && selectingThreadId === nativeContext.resume
            && (stockBootstrapStage === 'select_thread' || stockBootstrapStage === 'owner_prepare')
            && params?.threadId === nativeContext.resume && params.turnId == null
            && exactStockLifecycleKeys(params, ['threadId', 'goal'], ['threadId', 'turnId', 'goal'])
            && agentGoal(params.goal, nativeContext.resume) !== undefined) {
          // allow the passive native resume snapshot
          return;
        } else if (notice.method === 'thread/tokenUsage/updated' && nativeContext?.kind === 'omx'
            && nativeContext.resume !== undefined && selecting
            && (stockBootstrapStage === 'select_thread' || stockBootstrapStage === 'owner_prepare')
            && selectingThreadId === nativeContext.resume && params?.threadId === nativeContext.resume && validStockResumeUsage(params)) {
          // discard historical usage before activation starts
          return;
        } else if (notice.method !== 'thread/started' && notice.method !== 'thread/status/changed' && notice.method !== 'warning' && notice.method !== 'configWarning') {
          stockActivationViolation = true;
          // only the bounded native method name may diagnose an unknown pre-owner notice
          stockActivationViolationMethod = /^[A-Za-z0-9_/.-]{1,64}$/u.test(notice.method) ? notice.method : undefined;
          stockActivationViolationStage = new Map([
            ['thread/name/updated', 'pre_owner_notice_thread_name'],
            ['thread/tokenUsage/updated', 'pre_owner_notice_thread_usage'],
            ['account/rateLimits/updated', 'pre_owner_notice_rate_limits'],
            ['model/rerouted', 'pre_owner_notice_model_rerouted'],
            ['turn/started', 'pre_owner_notice_turn_started'],
            ['turn/completed', 'pre_owner_notice_turn_completed'],
            ['item/started', 'pre_owner_notice_item_started'],
            ['item/completed', 'pre_owner_notice_item_completed'],
            ['hook/started', 'pre_owner_notice_hook_started'],
            ['hook/completed', 'pre_owner_notice_hook_completed'],
          ]).get(notice.method) ?? 'pre_owner_notice_other';
        }
        return;
      }
      // exact selected notices expire both local and published idle evidence
      if (retainedStockAttach && threadId !== undefined && params?.threadId === threadId && retainedIdleChanges.has(notice.method)) {
        retainedIdleRevision += 1;
        // historical replay predates idle readiness
        if (!retainedStockBeforeResponse) emit({ type: 'native-idle-invalidated', conversationId: threadId });
      }
      // authoritative request resolution uses its own exact request identity map
      if (notice.method === 'serverRequest/resolved') {
        const requestId = typeof params?.requestId === 'number' && Number.isSafeInteger(params.requestId) || typeof params?.requestId === 'string' && params.requestId.length > 0 && params.requestId.length <= 256 ? params.requestId as CodexRpcId : undefined;
        const exactThread = typeof params?.threadId === 'string' && (params.threadId === threadId || params.threadId === selectingThreadId);
        const dialog = requestId === undefined ? undefined : dialogByRequest.get(requestId);
        // retain an exact replayed resolution even when its request callback was missed
        if (dialog === undefined && requestId !== undefined && exactThread && reconciling) {
          if (!replayedResolutions.some(candidate => candidate === requestId)) replayedResolutions.push(requestId);
          return;
        }
        // a delayed orphan resolution may close only a journal operation in this process scope
        if (dialog === undefined && requestId !== undefined && exactThread && options.onNativeResolutionRequest !== undefined) {
          const resolvedThread = params.threadId as string;
          void Promise.resolve(options.onNativeResolutionRequest(resolvedThread, requestId)).then(async matched => {
            if (!matched || !recoveryUnknownShown) return;
            if (!retainedStockAttach) { clearRecoveryUnknown(); return; }
            await recheckRetainedRecovery(resolvedThread);
          }).catch(() => {
            // durable resolution failure makes this connection unusable without widening answer authority
            rpc.close();
            processFailed(true);
          });
          return;
        }
        // matched requests carry the full durable question identity
        if (dialog !== undefined) resolveNativeQuestion(dialog, params?.threadId);
        return;
      }
      // ignore notifications from another loaded app-server thread
      if (typeof params?.threadId === 'string' && threadId !== undefined && params.threadId !== threadId) return;
      // optional disposable qualification observes only selected, already-proved stock owner events
      if (options.stockOmxActivation !== undefined && options.observeStockOmxLifecycle !== undefined) {
        const receipt = stockOmxLifecycleObservation(notice, threadId);
        if (receipt !== undefined) options.observeStockOmxLifecycle(receipt);
        const preview = stockOmxApprovalFilePreview(notice, threadId);
        // discard older digests rather than widening the private observation budget
        if (preview !== undefined) {
          if (approvalPreviews.size >= 64) approvalPreviews.delete(approvalPreviews.keys().next().value!);
          approvalPreviews.set(preview.itemId, preview);
        }
        // a new or completed turn cannot lend a stale file preview to another request
        if (notice.method === 'turn/started' || notice.method === 'turn/completed') approvalPreviews.clear();
      }
      // route only installed notification shapes
      switch (notice.method) {
        case 'turn/started': {
          const turn = isObject(params?.turn) ? params.turn : undefined;
          // require one native turn id
          if (typeof turn?.id === 'string' && (!retainedStockAttach
              || params?.threadId === threadId && validNativeTurnId(turn.id) && turn.status === 'inProgress')) {
            // only exact live thread notifications can measure a turn start
            if (!reconciling && analyticsAttempt !== undefined && params?.threadId === analyticsAttempt.conversationId) analyticsAttempt.observe({ ...analyticsStamp(), type: 'turn-started', turnId: turn.id });
            turnStarted(turn.id, true);
          }
          return;
        }
        case 'turn/completed': {
          const turn = isObject(params?.turn) ? params.turn : undefined;
          // reject no state for malformed completion snapshots
          if (turn !== undefined && (!retainedStockAttach || params?.threadId === threadId && validNativeTurnId(turn.id))) {
            // only the selected thread's successful notification qualifies a topic
            if (freshNamingEpoch === selectionEpoch && threadId !== undefined && params?.threadId === threadId
                && typeof turn.id === 'string' && !settledTurns.has(turn.id) && turn.status === 'completed') exactCompletedNamingTurn = turn.id;
            // never derive a terminal outcome from an unlabeled snapshot
            if (!reconciling && analyticsAttempt !== undefined && params?.threadId === analyticsAttempt.conversationId && typeof turn.id === 'string') {
              const outcome = turn.status === 'interrupted' ? 'cancelled' : turn.status === 'completed' || turn.status === 'failed' ? turn.status : undefined;
              // omit unsupported outcome classes
              if (outcome !== undefined) analyticsAttempt.observe({ ...analyticsStamp(), type: 'turn-settled', turnId: turn.id, outcome });
            }
            turnCompleted(turn);
            nameSettledConversation();
          }
          return;
        }
        case 'item/started':
        case 'item/completed':
          // carry exact wire ownership into the optional projection
          itemEvent(params?.item, notice.method === 'item/completed', params?.turnId, params?.threadId);
          return;
        case 'item/agentMessage/delta': {
          // append only one exact item's bounded text delta
          if (typeof params?.itemId !== 'string' || typeof params.delta !== 'string') return;
          // no fallback to the browser's currently displayed turn
          if (!reconciling && analyticsAttempt !== undefined && params.threadId === analyticsAttempt.conversationId && typeof params.turnId === 'string' && params.delta.trim() !== '') analyticsAttempt.observe({ ...analyticsStamp(), type: 'first-response', turnId: params.turnId });
          const prefix = assistantText.get(params.itemId);
          const value = bounded(`${prefix ?? ''}${params.delta}`);
          const wireTurn = retainedWireTurn(params.threadId, params.turnId).nativeTurnId;
          const priorOwner = assistantTextOwners.get(params.itemId);
          // an exact delta does not prove the ownership of earlier cached text
          const owner = prefix === undefined || priorOwner === wireTurn ? wireTurn : undefined;
          if (retainedStockAttach) {
            // a changed aggregate cannot preserve a previously completed full item
            if (params.delta.length !== 0 || priorOwner !== wireTurn) revokeRetainedResponse(params.itemId, priorOwner, wireTurn);
            cacheRetainedAssistant(params.itemId, value, owner);
          }
          else assistantText.set(params.itemId, value);
          const target = answerTurn(owner);
          // a delta can extend only the selected turn's proven prefix
          if (target !== undefined) {
            const previous = turnAnswers.get(target);
            // only a no-op preserves the completed full item
            const final = params.delta.length === 0 && previous?.itemId === params.itemId && previous.text === value && previous.final;
            turnAnswers.set(target, { itemId: params.itemId, text: value, final });
          }
          emit({ type: 'transcript', item: { id: params.itemId, kind: 'message', role: 'assistant', text: value }, ...(owner === undefined ? {} : { nativeTurnId: owner }) });
          return;
        }
        case 'item/reasoning/summaryTextDelta':
        case 'item/reasoning/textDelta': {
          // append only one exact item's bounded reasoning delta
          if (typeof params?.itemId !== 'string' || typeof params.delta !== 'string') return;
          const value = bounded(`${reasoningText.get(params.itemId) ?? ''}${params.delta}`);
          reasoningText.set(params.itemId, value);
          emit({ type: 'transcript', item: { id: params.itemId, kind: 'thinking', text: value, live: true }, ...retainedWireTurn(params.threadId, params.turnId) });
          return;
        }
        case 'item/commandExecution/outputDelta': {
          // replace the exact live command record with bounded aggregate output
          if (typeof params?.itemId !== 'string' || typeof params.delta !== 'string') return;
          const tool = tools.get(params.itemId);
          // a delta without its item start is not a complete transcript record
          if (tool === undefined) return;
          const next = { ...tool, output: bounded(`${tool.output ?? ''}${params.delta}`) };
          tools.set(params.itemId, next);
          // command preview cannot adopt an unrelated output or diff prefix
          const wireTurn = retainedWireTurn(params.threadId, params.turnId).nativeTurnId;
          const owner = !tool.output && !tool.diff?.patch || toolOutputOwners.get(params.itemId) === wireTurn ? wireTurn : undefined;
          if (owner === undefined) toolOutputOwners.delete(params.itemId);
          else toolOutputOwners.set(params.itemId, owner);
          emit({ type: 'transcript', item: next, ...(owner === undefined ? {} : { nativeTurnId: owner }) });
          return;
        }
        case 'thread/tokenUsage/updated': {
          const usage = codexAgentUsage(params?.tokenUsage);
          // publish usage only from a complete native counter
          if (usage !== undefined) emit({ type: 'usage', usage });
          return;
        }
        case 'thread/name/updated':
          // publish only the current thread's bounded native name
          if (threadId !== undefined && params?.threadId === threadId && typeof params.threadName === 'string') {
            currentName = bounded(params.threadName);
            emit({ type: 'conversation', id: threadId, name: currentName });
            // resolve only the exact requested name after native read-back
            if (nameWaiter?.name === currentName) {
              const waiter = nameWaiter;
              nameWaiter = undefined;
              waiter.resolve(true);
            }
          }
          return;
        case 'thread/settings/updated': {
          // a missing or foreign thread id cannot prove selected settings
          if (threadId === undefined || params?.threadId !== threadId || selecting) return;
          collaborationSettingsSequence += 1;
          latestCollaborationSettings = { sequence: collaborationSettingsSequence, value: params };
          // preserve only matching exact-thread evidence for the outstanding settings request
          const attempt = selectedSettingsAttempt;
          if (attempt !== undefined && attempt.threadId === threadId && attempt.epoch === selectionEpoch && collaborationSettingsSequence > attempt.floor) {
            attempt.sawEvent = true;
            if (attempt.matches(params)) attempt.matched = params;
          }
          publishCollaborationObservation();
          const settings = isObject(params?.threadSettings) ? params.threadSettings : undefined;
          // only an exact native settings event can report the observed summary preference
          if (settings !== undefined && Object.hasOwn(settings, 'summary')) {
            const value = settings.summary;
            if (value === 'auto' || value === 'concise' || value === 'detailed' || value === 'none' || value === null) {
              observedReasoningSummary = value ?? undefined;
              emit({ type: 'reasoning-summary-observed', value: observedReasoningSummary });
            }
          }
          const model = typeof settings?.model === 'string' && safeToken.test(settings.model) ? settings.model : undefined;
          const effort = settings?.effort === null ? undefined : typeof settings?.effort === 'string' && safeToken.test(settings.effort) ? settings.effort : undefined;
          // incomplete settings cannot confirm a requested model transition
          if (model === undefined) return;
          currentModel = { model, ...(effort === undefined ? {} : { effort }) };
          emit({ type: 'model', current: currentModel });
          // promote only the pending request that matches observed stable settings
          if (pendingModel !== undefined && pendingModel.model === model && (pendingModel.effort === undefined || pendingModel.effort === effort)) {
            pendingModel = undefined;
            emit({ type: 'model-pending' });
          }
          const serviceTier = settings?.serviceTier === null ? undefined : typeof settings?.serviceTier === 'string' && safeToken.test(settings.serviceTier) ? settings.serviceTier : undefined;
          emit({ type: 'service-tier', ...(serviceTier === undefined ? {} : { current: serviceTier }) });
          // promote only the pending tier matching observed stable settings
          if (pendingServiceTier !== undefined && pendingServiceTier === serviceTier) {
            pendingServiceTier = undefined;
            emit({ type: 'service-tier-pending' });
          }
          return;
        }
        case 'mcpServer/startupStatus/updated': {
          const statuses = new Set(['starting', 'ready', 'failed', 'cancelled']);
          const environmentId = params?.environmentId === null || params?.environmentId === undefined ? '' : typeof params.environmentId === 'string' && safeToken.test(params.environmentId) ? params.environmentId : undefined;
          const name = params?.name;
          const status = params?.status;
          // only exact selected-thread bounded identities and fixed states enter the aggregate
          if (params?.threadId !== threadId || typeof name !== 'string' || !safeToken.test(name)
              || typeof status !== 'string' || !statuses.has(status) || environmentId === undefined || nativeMcpStatuses.size >= 256 && !nativeMcpStatuses.has(JSON.stringify([name, environmentId]))) return;
          nativeMcpStatuses.set(JSON.stringify([name, environmentId]), status as 'starting' | 'ready' | 'failed' | 'cancelled');
          return;
        }
        case 'thread/goal/updated': {
          const goal = threadId === undefined ? undefined : agentGoal(params?.goal, threadId);
          // malformed goal notifications cannot replace authoritative state
          if (goal !== undefined) emit({ type: 'goal', goal });
          return;
        }
        case 'thread/goal/cleared':
          // bind clearing to the current exact thread through the common filter above
          if (threadId !== undefined && params?.threadId === threadId) emit({ type: 'goal' });
          return;
        case 'thread/status/changed': {
          const status = isObject(params?.status) ? params.status : undefined;
          // only an exact selected status can release a retained active display
          if (retainedStockAttach && (threadId === undefined || params?.threadId !== threadId)) return;
          // status never closes unresolved native input
          if (status?.type === 'idle') {
            if (retainedStockAttach) {
              retainedStockPendingIdle = true;
              releaseRetainedOccupancy();
            } else if (dialogs.size === 0) working = false;
          }
          // active status restores busy state
          if (status?.type === 'active') {
            const occupancyChanged = working !== true || retainedStockPendingTerminal !== undefined;
            working = true;
            retainedStockPendingIdle = false;
            retainedStockPendingTerminal = undefined;
            retainedStockTerminalTarget = undefined;
            if (retainedStockAttach && !retainedStockBeforeResponse && threadId !== undefined && occupancyChanged) emit({ type: 'native-thread-status', conversationId: threadId, working: true, ...retainedWireTurn(params?.threadId, activeTurnId) });
          }
          return;
        }
        case 'warning': {
          const message = typeof params?.message === 'string' ? params.message : typeof params?.summary === 'string' ? params.summary : undefined;
          // retain only exact general warning text already displayed in this selected-thread scope
          if (typeof params?.message === 'string' && params.threadId === threadId) {
            nativeWarningCount += 1;
            // keep only the four most recent already-displayed warnings
            if (nativeWarnings.length >= 4) nativeWarnings.shift();
            nativeWarnings.push(bounded(params.message));
          }
          // show only bounded user-facing native diagnostics
          if (message !== undefined) emit({ type: 'transcript', item: { id: `codex-notice-${sequence += 1}`, kind: 'notice', text: bounded(message), tone: 'warning' } });
          return;
        }
        case 'configWarning':
          // count only the stable summary-bearing notification and discard path and details
          if (typeof params?.summary === 'string' && threadId !== undefined) nativeConfigWarningCount += 1;
          return;
        case 'deprecationNotice': {
          const message = typeof params?.message === 'string' ? params.message : typeof params?.summary === 'string' ? params.summary : undefined;
          // show only bounded user-facing native diagnostics
          if (message !== undefined) emit({ type: 'transcript', item: { id: `codex-notice-${sequence += 1}`, kind: 'notice', text: bounded(message), tone: 'warning' } });
          return;
        }
        default:
          return;
      }
    };

    // refuse every unsupported callback without exposing or granting its payload
    const serverRequest = (request: CodexServerRequest): void => {
      // keep callbacks ordered with the restored thread's live events
      if (bufferStockSelectionReplay(request)) return;
      // a newly arriving request invalidates cancellation eligibility without answering it
      if (stockWorkflowCancel !== undefined && !stockWorkflowCancelApproved) stockWorkflowCancel.fail('owner-unavailable');
      // no native question or approval can be answered by a no-model probe
      if (stockSandboxProbe !== undefined) {
        stockSandboxProbe.fail('unexpected-request');
        // genuine input remains unanswered for exact fixture retirement
        if (request.method !== 'item/tool/requestUserInput' && nativeCodexApproval(request) === undefined) rpc.refuse(request);
        return;
      }
      // no native question or approval may cross the pending authentication gate
      if (stockDeviceLogin !== undefined && !stockAccountAuthenticated) {
        stockDeviceLogin.fail('unexpected-request');
        // the holder client is already assigned before post-owner authentication starts
        if (rpc !== undefined) rpc.refuse(request);
        else earlyUnsupported.push(request);
        return;
      }
      // never answer startup callbacks before the fresh owner is proved
      if (!stockOwnerReady) {
        stockActivationViolation = true;
        stockActivationViolationStage = request.method === 'item/tool/requestUserInput'
          ? 'pre_owner_request_user_input'
          : nativeCodexApproval(request) !== undefined ? 'pre_owner_request_approval' : 'pre_owner_request_other';
        stockActivation?.settle();
        return;
      }
      // exact native input and installed one-shot approvals are the only accepted callbacks
      if (request.method === 'item/tool/requestUserInput' || nativeCodexApproval(request) !== undefined) {
        // a callback invalidates earlier idle evidence even if it closes immediately
        if (retainedStockAttach) retainedIdleRevision += 1;
        // observe the native request and exact effect only in the explicitly injected qualification driver
        if (options.stockOmxActivation !== undefined && options.observeStockOmxLifecycle !== undefined) {
          const approval = nativeCodexApproval(request);
          if (approval !== undefined) {
            const receipt = stockOmxApprovalObservation(request, threadId, codexQuestionId(request), approvalPreviews.get(approval.itemId));
            if (receipt !== undefined) options.observeStockOmxLifecycle(receipt);
          }
        }
        openNativeQuestion(request);
        return;
      }
      // holder replay may arrive before constructor assignment completes
      if (rpc === undefined) {
        earlyUnsupported.push(request);
        return;
      }
      rpc.refuse(request);
    };

    // subscribe to the original wire stream only after the required owner proof
    const subscribe = (): void => {
      rpc = new CodexLineClient(channel, { request: serverRequest, notification, failed: () => processFailed(),
        replayingHolder: () => replayingHolder,
        ...(options.qualifyStockOmxSandboxProbe === undefined ? {} : { diagnoseStockSandboxProbe: true }) });
    };
    // detect a detached channel even while the retained proof has not returned
    if (retainedStockAttach) channel.onClose(() => { if (rpc === undefined) processFailed(); });
    else subscribe();

    // detach the provisional channel even before an rpc client was installed
    const detach = (): void => {
      if (rpc === undefined) channel.close();
      else rpc.close();
    };

    // emit one validated thread snapshot and its authoritative history
    const observeThread = (snapshot: ThreadSnapshot, validatedHistory?: HistoryResult): void => {
      const changedThread = threadId !== undefined && threadId !== snapshot.id;
      // no pending evidence can move between conversations
      if (changedThread) analyticsAttempt = undefined;
      // retire only local display caches when selecting another exact thread
      if (changedThread) {
        startedTurns.clear();
        notifiedStartedTurns.clear();
        scheduledLifecycleStarts.clear();
        publishedLifecycleStarts.clear();
        managedStartCorrelations.clear();
        pendingLifecycle.clear();
        settledTurns.clear();
        turnOutcomes.clear();
        lifecycleSettledTurns.clear();
        assistantText.clear();
        assistantTextOwners.clear();
        turnAnswers.clear();
        reasoningText.clear();
        tools.clear();
        toolOutputOwners.clear();
        approvalPreviews.clear();
        // pending settings are scoped to the prior exact conversation
        if (pendingModel !== undefined) {
          pendingModel = undefined;
          emit({ type: 'model-pending' });
        }
        // pending tier selection is scoped to the prior exact conversation
        if (pendingServiceTier !== undefined) {
          pendingServiceTier = undefined;
          emit({ type: 'service-tier-pending' });
        }
      // summary preferences belong only to the selected conversation
      if (pendingReasoningSummary !== undefined) { pendingReasoningSummary = undefined; emit({ type: 'reasoning-summary-pending' }); }
      if (observedReasoningSummary !== undefined) { observedReasoningSummary = undefined; emit({ type: 'reasoning-summary-observed' }); }
        // pending collaboration selection belongs only to the prior exact conversation
        if (pendingCollaborationMode !== undefined) {
          pendingCollaborationMode = undefined;
          emit({ type: 'collaboration-mode-pending' });
        }
        pendingCollaborationObservation = undefined;
        latestCollaborationSettings = undefined;
        nativeMcpStatuses.clear();
        nativeWarningCount = 0;
        nativeConfigWarningCount = 0;
        nativeWarnings.length = 0;
        collaborationCatalog = undefined;
      }
      threadId = snapshot.id;
      currentName = snapshot.name;
      const history = validatedHistory ?? codexHistory(snapshot.turns);
      lastSettledTurnId = latestSettledTurn(snapshot.turns);
      activeTurnId = history.activeTurnId;
      working = history.activePrompt || snapshot.status === 'active';
      retainedStockTerminalTarget = undefined;
      retainedStockPendingIdle = false;
      retainedStockPendingTerminal = undefined;
      // the retained snapshot restores prefixes missing from a rotated replay window
      if (validatedHistory !== undefined && retainedStockAttach) {
        assistantText.clear();
        assistantTextOwners.clear();
        reasoningText.clear();
        tools.clear();
        toolOutputOwners.clear();
        // cache only items present in the authoritative replacement history
        for (const item of history.items) {
          if (item.kind === 'message' && item.role === 'assistant') assistantText.set(item.id, item.text);
          if (item.kind === 'thinking') reasoningText.set(item.id, item.text);
          if (item.kind === 'tool') tools.set(item.id, item);
        }
        // keep snapshot ownership available for future exact deltas only
        for (const [itemId, owner] of history.previewTextOwners ?? []) {
          if (owner === undefined) continue;
          if (assistantText.has(itemId)) assistantTextOwners.set(itemId, owner);
          if (tools.has(itemId)) toolOutputOwners.set(itemId, owner);
        }
      }
      emit({ type: 'conversation', id: snapshot.id, ...(snapshot.name === undefined ? {} : { name: snapshot.name }) });
      // report exact retained occupancy independently of the displayed transcript
      if (retainedStockAttach) emit({ type: 'native-thread-status', conversationId: snapshot.id, working });
      const activePrompt = retainedStockAttach && snapshot.status === 'active' || history.activePrompt;
      emit({ type: 'history', conversationId: snapshot.id, items: history.items, ...(history.previewAnswer === undefined ? {} : { previewAnswer: history.previewAnswer }), ...(activePrompt ? { activePrompt: true } : {}), ...(retainedStockAttach ? { nativeDisplayOnly: true } as const : {}) });
      // a terminal seen only in reattach history has no trustworthy lifecycle timestamp
      if (context.attached !== undefined && reconciling && !activePrompt && lastSettledTurnId !== undefined && !lifecycleSettledTurns.has(lastSettledTurnId)) emit({ type: 'native-lifecycle-unavailable', conversationId: snapshot.id, turnId: lastSettledTurnId, reason: 'reattach-terminal-without-timestamp' });
      // publish the model only when the native response names it
      if (snapshot.model !== undefined) {
        currentModel = { model: snapshot.model, ...(snapshot.effort === undefined ? {} : { effort: snapshot.effort }) };
        emit({ type: 'model', current: currentModel });
      }
      // restore one active turn frontier after history hydration
      if (history.activeTurnId !== undefined) turnStarted(history.activeTurnId);
    };

    // publish one capability patch proved by an actual response from this process
    const publishContractCapabilities = (patch: Partial<CodexAgentSchema>): void => {
      schema = { ...schema, ...patch };
      emit({ type: 'capabilities', capabilities: capabilitySnapshot(schema) });
    };

    // advertise memory writes only when a stable setter has an observed comparison value
    const publishMemoryCapabilities = (memory: NativeThreadMemoryState): void => {
      publishContractCapabilities({ threadMemoryStateRead: true, threadMemoryModeSet: memory.futureGenerationModeSet === 'stable' && memory.futureGenerationMode !== undefined });
    };

    // begin bounded read-only discovery without delaying startup on an older server
    const beginNativeContractDiscovery = (): void => {
      const selectedThreadId = threadId;
      const epoch = selectionEpoch;
      // discovery requires one exact selected thread
      if (selectedThreadId === undefined) return;
      collaborationCatalog = undefined;
      backgroundTerminalStops.clear();
      publishContractCapabilities({
        nativeAppsRead: false,
        collaborationModeList: false,
        turnStartCollaborationMode: false,
        threadConfigurationFingerprintRead: false,
        threadRecap: false,
        threadMemoryStateRead: false,
        threadMemoryModeSet: false,
        threadTopologyRead: false,
        threadIdeContextRead: false,
        threadSharedScopeRead: false,
        backgroundTerminalList: false,
        backgroundTerminalStopPreview: false,
        backgroundTerminalStopCommit: false
      });
      // bind every asynchronous proof to this exact selection frontier
      const current = (): boolean => threadId === selectedThreadId && selectionEpoch === epoch && !selecting && !ownerClosed && !exited;

      // installed app inventory is the committed cached snapshot, never app/list discovery
      const appScope = { cwd: context.cwd, threadId: selectedThreadId };
      const appRead = stockManagementReadRequest('apps', appScope);
      if (appRead !== undefined) void rpc.request(appRead.method, appRead.params).then(value => {
        if (current() && stockManagementReadResult(appRead, value, appScope) !== undefined) publishContractCapabilities({ nativeAppsRead: true });
      }).catch(() => undefined);

      void rpc.request('collaborationMode/list', {}).then(value => {
        const catalog = nativeCodexCollaborationCatalog(value);
        // stale or malformed catalog responses prove no capability
        if (!current() || catalog === undefined) return;
        collaborationCatalog = catalog;
        publishContractCapabilities({ collaborationModeList: true, turnStartCollaborationMode: catalog.collaborationMode === 'stable' || catalog.collaborationMode === 'experimental', threadRecap: catalog.recap === 'stable' });
      }).catch(() => undefined);

      void rpc.request('thread/configuration/fingerprint', { threadId: selectedThreadId }).then(value => {
        const fingerprint = nativeCodexConfigurationFingerprint(value, selectedThreadId);
        // only an exact current-thread response proves the read surface
        if (!current() || fingerprint === undefined) return;
        publishContractCapabilities({ threadConfigurationFingerprintRead: true });
      }).catch(() => undefined);

      void selectedMemoryState((method, params) => rpc.request(method, params), selectedThreadId).then(memory => {
        // only the actual scoped response can establish memory availability
        if (!current() || memory === undefined) return;
        publishMemoryCapabilities(memory);
      }).catch(() => undefined);

      void rpc.request('thread/topology/read', { threadId: selectedThreadId }).then(value => {
        const topology = nativeCodexTopology(value, selectedThreadId);
        // topology metadata never grants authority when the response is malformed or stale
        if (!current() || topology === undefined) return;
        publishContractCapabilities({ threadTopologyRead: true });
      }).catch(() => undefined);

      void rpc.request('thread/ideContext/read', { threadId: selectedThreadId, workspaceRoot: context.cwd }).then(value => {
        const ide = nativeCodexIdeContext(value, selectedThreadId, context.cwd);
        // only the launch-owned provider's exact response proves IDE reads
        if (!current() || ide === undefined) return;
        publishContractCapabilities({ threadIdeContextRead: true });
      }).catch(() => undefined);

      void rpc.request('thread/sharedScope/read', { threadId: selectedThreadId }).then(value => {
        const shared = nativeCodexSharedScope(value, selectedThreadId);
        // shared-scope reads remain unavailable unless all mutation grants are false
        if (!current() || shared === undefined) return;
        publishContractCapabilities({ threadSharedScopeRead: true });
      }).catch(() => undefined);

      void selectedBackgroundTerminals((method, params) => rpc.request(method, params), selectedThreadId).then(inventory => {
        // only an exact actual inventory response proves list and preview support
        if (!current() || inventory === undefined) return;
        publishContractCapabilities({ backgroundTerminalList: true, backgroundTerminalStopPreview: inventory.canPreviewStop, backgroundTerminalStopCommit: false });
      }).catch(() => undefined);
    };

    // bound native bootstrapping without imposing a question deadline
    const stockGoalOperation = async <T>(operation: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Stock OMX goal operation timed out')), stockGoalOperationTimeoutMs);
        });
        return await Promise.race([operation, deadline]);
      } finally {
        clearTimeout(timer);
      }
    };

    // read complete catalogs when older servers ignore the name filter
    const readStockGoalFeature = async (selectedThread?: string): Promise<boolean | undefined> => {
      const rows: unknown[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      // bound pagination and retain the original catalog ceiling
      for (let page = 0; page < maxCatalogPages; page += 1) {
        const value = await stockGoalOperation(rpc.request('experimentalFeature/list', {
          ...(selectedThread === undefined ? {} : { threadId: selectedThread }),
          names: ['goals'], limit: 100, ...(cursor === undefined ? {} : { cursor })
        }));
        const response = isObject(value) ? value : undefined;
        // incomplete or malformed pages cannot establish a feature state
        if (!Array.isArray(response?.data) || response.data.length > 100 || rows.length + response.data.length > 256) return undefined;
        rows.push(...response.data);
        // only a complete catalog can supply the exact goal entry
        if (response.nextCursor == null) return nativeGoalFeature({ data: rows });
        // refuse invalid cursors and cycles without retrying an ambiguous read
        if (typeof response.nextCursor !== 'string' || response.nextCursor.length === 0 || response.nextCursor.length > 4096 || cursors.has(response.nextCursor)) return undefined;
        cursors.add(response.nextCursor);
        cursor = response.nextCursor;
      }
      return undefined;
    };

    // release the temporary session before its owner can become durable
    const unloadStockGoalSession = async (selectedThread: string): Promise<void> => {
      stockBootstrapStage = 'goal_unload';
      let closed!: () => void;
      const unloaded = new Promise<void>(resolve => { closed = resolve; });
      const unloading = { threadId: selectedThread, closed, complete: false };
      stockGoalUnload = unloading;
      const result = await stockGoalOperation(rpc.request('thread/unsubscribe', { threadId: selectedThread }));
      // require this client's subscription and the exact native close
      if (!isObject(result) || result.status !== 'unsubscribed') throw new Error('Stock OMX temporary thread could not unsubscribe');
      await stockGoalOperation(unloaded);
      // any intervening effects invalidate the frozen proof
      if (stockActivationViolation || ownerClosed || exited) throw new Error('Stock OMX temporary thread did not remain idle');
      unloading.complete = true;
    };

    // establish exact stopped native activation before publishing the selected thread
    const activateStockOwner = async (snapshot: ThreadSnapshot, restored: boolean, deferGoal: boolean): Promise<ThreadSnapshot> => {
      const activation = options.stockOmxActivation;
      stockBootstrapStage = 'owner_guard';
      // a pending or active restored turn requires a separate explicit recovery path
      if (activation === undefined || nativeContext?.kind !== 'omx' || snapshot.status !== 'idle' || stockActivationViolation || dialogs.size !== 0) throw new Error('Stock OMX initialization is unavailable');
      const request = (method: string, params?: unknown) => rpc.request(method, params);
      stockBootstrapStage = 'owner_prepare';
      // native readback must prove the per-session override took effect
      if (deferGoal && await readStockGoalFeature(snapshot.id) !== false) throw new Error('Stock OMX goal deferral is unproved');
      // no native effect may cross the pre-activation readback
      if (stockActivationViolation) throw new Error('Stock OMX initialization observed unexpected activity');
      const hooks = await activation.prepare(snapshot.id, restored, request);
      if (stockActivationViolation) throw new Error('Stock OMX initialization observed unexpected activity');
      emit({ type: 'status', key: 'omx-initialization', text: restored ? 'Initializing OMX (native history compaction may run)' : 'Initializing OMX (no model request)' });
      let settle!: () => void;
      const completed = new Promise<void>(resolve => { settle = resolve; });
      const evidence = { notices: [] as CodexRpcNotification[], settle, frozen: false };
      stockActivation = evidence;
      // this is an internal startup readiness bound, never an operator question deadline
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Stock OMX initialization did not settle')), 120_000); });
        stockBootstrapStage = 'owner_turn_start';
        const result = await Promise.race([request('turn/start', { threadId: snapshot.id, input: [{ type: 'text', text: stockOmxActivationInput, text_elements: [] }] }), deadline]);
        const turn = isObject(result) && isObject(result.turn) ? result.turn : undefined;
        if (typeof turn?.id !== 'string') throw new Error('Stock OMX initialization turn identity is unavailable');
        stockBootstrapStage = 'owner_turn_settle';
        await Promise.race([completed, deadline]);
        // observe the exact terminal native selection without starting another turn
        stockBootstrapStage = 'owner_thread_read';
        const read = await Promise.race([request('thread/read', { threadId: snapshot.id, includeTurns: true }), deadline]);
        const current = exactReadThread(read, snapshot.id, context.cwd);
        // nothing can extend the verified terminal receipt while host proof is pending
        evidence.frozen = true;
        stockBootstrapStage = 'owner_receipt_verify';
        let receiptStage = 'unknown';
        const receipt = verifyStockOmxActivation(snapshot.id, turn.id, restored, hooks, evidence.notices, stage => { receiptStage = stage; });
        // preserve each independent receipt refusal as one fixed launch stage
        if (stockActivationViolation) {
          stockBootstrapStage = `owner_receipt_violation_${stockActivationViolationStage ?? 'unknown'}`;
          throw new Error('Stock OMX native owner could not be proved');
        }
        if (current === undefined) {
          stockBootstrapStage = 'owner_receipt_thread_read';
          throw new Error('Stock OMX native owner could not be proved');
        }
        if (current.status !== 'idle') {
          stockBootstrapStage = 'owner_receipt_thread_status';
          throw new Error('Stock OMX native owner could not be proved');
        }
        if (receipt === undefined) {
          stockBootstrapStage = `owner_receipt_${receiptStage}`;
          throw new Error('Stock OMX native owner could not be proved');
        }
        stockBootstrapStage = 'owner_prove';
        const beforePersist = deferGoal ? () => unloadStockGoalSession(snapshot.id) : undefined;
        const proof = beforePersist === undefined ? activation.prove(receipt, request) : activation.prove(receipt, request, beforePersist);
        // never publish a proof that lost the native activation frontier
        if (!await Promise.race([proof, deadline]) || stockActivationViolation
            || deferGoal && stockGoalUnload?.complete !== true) throw new Error('Stock OMX native owner could not be proved');
        stockOwnerReady = true;
        // retain the exact selection epoch while the fixture independently proves the committed owner
        if (options.qualifyStockOmxSandboxProbe !== undefined) {
          const selectedEpoch = selectionEpoch;
          stockSandboxProbe = createStockOmxSandboxProbe(snapshot.id, context.cwd, request,
            () => stockOwnerReady && !ownerClosed && !exited && !selecting && threadId === snapshot.id && selectionEpoch === selectedEpoch && idle(),
            nativeContext.sandbox === 'danger-full-access' ? 'danger-full-access' : undefined);
        }
        // device authentication starts asynchronously so the proved owner can be published live first
        if (options.qualifyStockOmxDeviceLogin !== undefined) {
          const login = createStockOmxDeviceLogin(snapshot.id, request);
          stockDeviceLogin = login;
          stockAccountAuthenticated = false;
          void login.whenAuthenticated().then(() => {
            // the exact same holder's readback opens turns before success is externally published
            if (stockDeviceLogin === login && !ownerClosed && !exited) stockAccountAuthenticated = true;
          }).catch(() => undefined);
          void Promise.resolve().then(() => options.qualifyStockOmxDeviceLogin!(login.driver)).then(() => {
            // returning without native readback cannot open ordinary turn admission
            if (!login.authenticated()) throw new StockOmxDeviceLoginError('qualification-incomplete');
            // retire only the still-current completed injection controller
            if (stockDeviceLogin === login && stockAccountAuthenticated) stockDeviceLogin = undefined;
          }).catch(error => {
            const category = error instanceof StockOmxDeviceLoginError ? error.category : 'qualification-incomplete';
            login.fail(category);
            // disposable diagnostics retain only the fixed refusal category
            console.warn(`[native stock OMX login] ${category}`);
          });
        }
        stockBootstrapStage = 'owner_complete';
        return current;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        stockGoalUnload = undefined;
        stockActivation = undefined;
        emit({ type: 'status', key: 'omx-initialization' });
      }
    };

    // prove feature availability before suppressing every fresh resume
    const requireStockGoalFeature = async (): Promise<void> => {
      // a partial bulk catalog needs a focused capability lookup
      if (stockGoalFeatureState === undefined) {
        stockBootstrapStage = 'goal_feature';
        stockGoalFeatureState = await readStockGoalFeature();
      }
      // missing capability evidence cannot authorize automatic work
      if (stockGoalFeatureState === undefined) throw new Error('Stock OMX native goal feature is unavailable');
    };

    // start or resume one exact thread and validate pending input reconciliation
    const selectThread = async (resume?: string): Promise<boolean> => {
      const resumed = resume !== undefined;
      const previousThreadId = threadId;
      // every selection attempt invalidates reads begun against the prior frontier
      selectionEpoch += 1;
      nameCandidate = undefined;
      exactCompletedNamingTurn = undefined;
      backgroundTerminalStops.clear();
      selecting = true;
      selectingThreadId = resume;
      // isolate replay checks to this exact resume operation
      if (resumed) {
        // preserve holder lines replayed synchronously during client construction
        if (!reconciling) {
          replayChecks.length = 0;
          replayedResolutions.length = 0;
        }
        reconciling = true;
      }
      try {
        // project settings can enable goals despite global flags or unproved goal reads
        const deferGoal = resume !== undefined && context.attached === undefined && options.stockOmxActivation !== undefined
          && nativeContext?.kind === 'omx';
        const quietAttach = quietRecovery && retainedStockAttach && resume !== undefined;
        // no saved-goal or optional ui capability can bypass the temporary suppression
        if (deferGoal) await requireStockGoalFeature();
        // never reselect an attached guarded thread under unproved goal settings
        if (quietAttach) {
          stockBootstrapStage = 'quiet_goal_check';
          if (await readStockGoalFeature(resume) !== false) throw new Error('Stock OMX quiet recovery is unproved');
          requireAttachedConnection();
          stockSelectionReplay = [];
        }
        // only the actual selection can receive historical resume notifications
        stockBootstrapStage = 'select_thread';
        const resumeParams = {
          threadId: resume,
          // only a new admitted child may apply selected launch settings
          ...(context.attached !== undefined || context.model?.model === undefined ? {} : { model: context.model.model }),
          ...(context.attached !== undefined || nativeContext?.approvalPolicy === undefined ? {} : { approvalPolicy: nativeContext.approvalPolicy }),
          ...(context.attached !== undefined || nativeContext?.sandbox === undefined ? {} : { sandbox: nativeContext.sandbox })
        };
        // separate the live stream from the replay at the matched wire response
        const beginRetainedSelectionReplay = (): void => {
          retainedStockBeforeResponse = false;
          stockSelectionReplay ??= [];
        };
        let result = resume === undefined
          ? await rpc.request('thread/start', {
            cwd: context.cwd,
            ...(context.model?.model === undefined ? {} : { model: context.model.model }),
            ...(options.stockOmxActivation === undefined ? {} : { allowProviderModelFallback: false }),
            ...(nativeContext?.approvalPolicy === undefined ? {} : { approvalPolicy: nativeContext.approvalPolicy }),
            ...(nativeContext?.sandbox === undefined ? {} : { sandbox: nativeContext.sandbox })
          })
          : await rpc.request('thread/resume', deferGoal || quietAttach ? { ...resumeParams, config: stockQuietResumeConfig } : resumeParams,
            retainedStockAttach ? beginRetainedSelectionReplay : undefined);
        let snapshot = threadSnapshot(result);
        // never accept a start or resume response without the requested identity
        if (snapshot === undefined || resume !== undefined && snapshot.id !== resume) throw new Error('Codex app-server thread response is invalid');
        // an attached quiet selection must prove its exact idle scope and settings
        if (quietAttach && (exactReadThread(result, resume, context.cwd)?.status !== 'idle'
            || await readStockGoalFeature(resume) !== false)) throw new Error('Stock OMX quiet reattach is unproved');
        // a pre-selection mcp notice must agree with the exact response before owner setup
        if (stockMcpSelectionThreadId !== undefined && stockMcpSelectionThreadId !== snapshot.id) {
          stockActivationViolationStage = 'pre_owner_notice_mcp_thread_mismatch';
          throw new Error('Stock OMX MCP startup status does not match thread selection');
        }
        // bind subsequent pre-owner refreshes to the exact native selection response
        selectingThreadId = snapshot.id;
        // stock selection never accepts a provider fallback or an unproved resumed model
        if (options.stockOmxActivation !== undefined && context.model?.model !== undefined && snapshot.model !== context.model.model) throw new Error('Stock OMX selected model changed');
        // retain the resume reply when older thread reads omit model metadata
        const selectedModel = snapshot.model;
        // a real stock owner must settle its visible startup before ordinary history or questions
        if (options.stockOmxActivation !== undefined && context.attached === undefined) snapshot = await activateStockOwner(snapshot, resumed, deferGoal);
        // an active snapshot is display evidence and does not name a current control target
        const retainedHistory = retainedStockAttach ? projectCodexHistory(snapshot.turns, true) : undefined;
        const waitingFlags = snapshot.activeFlags.filter(flag => flag === 'waitingOnUserInput' || flag === 'waitingOnApproval');
        // two native wait flags cannot identify one exact retained request
        if (retainedStockAttach && waitingFlags.length > 1) throw new Error('Stock OMX retained question status is ambiguous');
        const waiting = snapshot.status === 'active' && waitingFlags.length === 1;
        const retainedWaitingTurn = retainedStockAttach && waiting ? codexHistory(snapshot.turns).activeTurnId : undefined;
        let retainedPriorResolutions = new Map<CodexRpcNotification, CodexRpcId>();
        let recheckedRetainedResolutions = false;
        // a rotated holder may receive its only pending callback after the matched response
        if (retainedStockAttach && waiting && dialogs.size === 0) {
          if (!validNativeTurnId(retainedWaitingTurn)) throw new Error('Stock OMX retained question turn is unavailable');
          retainedPriorResolutions = await waitForRetainedQuestion(snapshot.id, retainedWaitingTurn, waitingFlags[0] === 'waitingOnApproval');
        }
        // wait for replay checks added while earlier journal writes were pending
        let checked = 0;
        do {
          const batch = replayChecks.slice(checked);
          checked += batch.length;
          await Promise.all(batch);
          requireAttachedConnection();
        } while (checked < replayChecks.length);
        // every resume must reconcile waiting state with exactly one replayed request
        if (resumed) {
          // missing native status cannot prove that no input is hidden
          if (snapshot.status === undefined) throw new Error('Codex app-server resume status is unavailable');
          // missing, hidden, or unsolicited replay is an unsafe reconciliation
          if (waiting !== (dialogs.size === 1)) throw new Error('Codex app-server pending question could not be reconciled');
          // a pending answer still needs a single matching turn and its exact journal receipt
          const active = retainedStockAttach ? retainedWaitingTurn : codexHistory(snapshot.turns).activeTurnId;
          const dialog = dialogs.values().next().value as NativeDialog | undefined;
          // a waiting request must belong to the exact active turn restored by history
          if (waiting && (!validNativeTurnId(active) || dialog === undefined || active !== dialog.identity.turnId)) throw new Error('Codex app-server pending question changed turn');
          const expectedFlag = dialog === undefined || !('approval' in dialog.native) ? 'waitingOnUserInput' : 'waitingOnApproval';
          // question and approval callbacks cannot satisfy one another's resume status
          if (waiting && waitingFlags[0] !== expectedFlag) throw new Error('Codex app-server pending question kind changed');
          const checkedReplayCount = replayedResolutions.length;
          const checkedResolutions = [...new Set([...replayedResolutions, ...retainedPriorResolutions.values()])];
          const recovery = await options.onNativeResume?.(snapshot.id, dialog?.identity, checkedResolutions);
          recheckedRetainedResolutions = recovery !== undefined;
          requireAttachedConnection();
          // never expose a question that the native snapshot and journal did not check
          if (checked !== replayChecks.length || checkedReplayCount !== replayedResolutions.length
            || dialogs.values().next().value !== dialog) throw new Error('Codex app-server native replay changed during reconciliation');
          // exact pending answers are either new/unanswered or explicitly unknown
          if (waiting && recovery !== undefined) {
            if (recovery === 'unknown') publishRecoveryUnknown(dialog!);
            else if (recovery !== 'unanswered') throw new Error('Codex app-server native answer resume conflicted');
          }
          // an absent request without exact resolution remains visibly unknown
          if (!waiting && recovery === 'unknown') publishRecoveryUnknown();
          else if (!waiting && recovery !== undefined && recovery !== 'none') throw new Error('Codex app-server native answer resume conflicted');
        }
        // reopen the exact unloaded thread with goal suppression only for guarded recovery
        if (deferGoal) {
          stockBootstrapStage = 'goal_reload';
          stockSelectionReplay = [];
          result = await stockGoalOperation(rpc.request('thread/resume', quietRecovery ? { ...resumeParams, config: stockQuietResumeConfig } : resumeParams));
          const restored = exactReadThread(result, snapshot.id, context.cwd);
          // prove quiet settings on the exact reloaded thread before publishing it
          if (restored?.status !== 'idle' || restored.model !== selectedModel) throw new Error('Stock OMX restored goal owner is unavailable');
          const goals = await readStockGoalFeature(snapshot.id);
          if (typeof goals !== 'boolean' || quietRecovery && goals !== false
              || !await stockGoalOperation(options.stockOmxActivation!.reattach(snapshot.id)) || ownerClosed || exited) throw new Error('Stock OMX restored goal owner is unavailable');
          snapshot = restored;
        }
        // never publish a guarded owner that acquired work during selection
        if (quietRecovery && stockSelectionReplay?.some(envelope => stockQuietActivity(envelope, snapshot!.id))) throw new Error('Stock OMX quiet recovery observed work');
        observeThread(snapshot, retainedHistory);
        // publish metadata at the same cut before applying post-response changes
        if (retainedStockGoal !== undefined) { emit(retainedStockGoal); retainedStockGoal = undefined; }
        if (retainedStockUsage !== undefined) { emit(retainedStockUsage); retainedStockUsage = undefined; }
        // initial reattach is a resume but a later new selection can supply a topic
        freshNamingEpoch = !resumed && snapshot.id !== previousThreadId && nativeContext !== undefined
          && context.role === undefined && options.qualifyStockOmxDeviceLogin === undefined && options.qualifyStockOmxSandboxProbe === undefined
          && options.qualifyStockOmxWorkflowCancel === undefined ? selectionEpoch : undefined;
        // a proved new native thread is not a resume
        if (!resumed && nativeContext?.kind === 'codex' && context.attached === undefined) emit({ type: 'analytics-conversation-started', id: snapshot.id });
        // a genuine stock resume may report effective settings without attributing them to an invented turn
        if (resumed) {
          const mode = nativeCodexResumedCollaboration(result, snapshot.id);
          if (mode !== undefined) emit({ type: 'collaboration-mode', current: mode });
          else emit({ type: 'collaboration-mode-cleared' });
        }
        // project events received after the matched response onto the installed snapshot
        if (stockSelectionReplay !== undefined) {
          const replay = stockSelectionReplay;
          stockSelectionReplay = undefined;
          reconciling = false;
          // preserve callbacks and turn events in their original order
          for (const envelope of replay) {
            // use the same handlers as later live events
            if (envelope.kind === 'notification') {
              // exact prior resolutions were already consumed by the resume journal
              if (!recheckedRetainedResolutions || !retainedPriorResolutions.has(envelope)) notification(envelope);
            }
            else serverRequest(envelope);
          }
        }
        // a live resolution already queued behind the response can close a replayed dialog
        if (resumed) {
          for (const dialog of dialogs.values()) publishNativeQuestion(dialog);
        }
        return true;
      } finally {
        // later live questions are ordinary requests rather than resume replay
        if (resumed) reconciling = false;
        replayingHolder = false;
        selecting = false;
        selectingThreadId = undefined;
        stockMcpSelectionThreadId = undefined;
        stockSelectionReplay = undefined;
      }
    };

    // revalidate effective native input and OMX identity on this exact fresh process
    const validateRuntime = async (): Promise<void> => {
      stockBootstrapStage = 'validate_features';
      const features = await rpc.request('experimentalFeature/list', {});
      // configuration drift that disabled native input blocks this child
      if (!nativeQuestionFeatureEnabled(features, featureNames)) throw new Error('Codex native questions are not enabled');
      stockGoalFeatureState = nativeGoalFeature(features);
      // Codex requires no OMX plugin identity
      if (nativeContext?.kind !== 'omx') return;
      stockBootstrapStage = 'validate_runtime';
      const [hooks, skills] = await Promise.all([
        rpc.request('hooks/list', { cwds: [context.cwd] }),
        rpc.request('skills/list', { cwds: [context.cwd], forceReload: true })
      ]);
      // missing or untrusted maintained runtime state blocks structured OMX
      if (!omxRuntimeReady(hooks, skills, context.cwd)) throw new Error('OMX native runtime could not be revalidated');
      // stock startup must also review every current hook before thread selection
      if (options.reviewStockOmxStartupHooks !== undefined && !options.reviewStockOmxStartupHooks(hooks)) throw new Error('Stock OMX startup hooks could not be reviewed');
    };

    // initialize a fresh child or reconcile the exact retained thread
    const negotiate = async (): Promise<void> => {
      requireAttachedConnection();
      // managed Codex clients require one explicit native context
      if (nativeContext === undefined) throw new Error('Codex app-server context is unavailable');
      // only a fresh connection performs initialization
      if (context.attached === undefined) {
        // refuse unsupported callbacks observed while the constructor subscribed
        for (const request of earlyUnsupported) rpc.refuse(request);
        stockBootstrapStage = 'initialize';
        const initialized = await rpc.request('initialize', { clientInfo: { name: 'remote-agent-console', title: 'Remote Agent Console', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
        // accept only one object response before sending the initialization notification
        if (!isObject(initialized)) throw new Error('Codex app-server initialization is invalid');
        // host platform is observed from the actual native initialization, not the RAC container
        runtimePlatform = typeof initialized.platformOs === 'string' && safeToken.test(initialized.platformOs) ? initialized.platformOs : undefined;
        const observedVersion = initializedVersion(initialized);
        // conflicting admission and live metadata cannot establish one runtime identity
        if (observedVersion !== undefined && nativeContext.runtimeVersion !== undefined && observedVersion !== nativeContext.runtimeVersion) throw new Error('Codex app-server runtime version changed');
        runtimeVersion = observedVersion ?? nativeContext.runtimeVersion;
        // a new managed child requires both launch nonce and observed runtime metadata
        if (nativeContext.nonce === undefined || nativeContext.nonce === '' || runtimeVersion === undefined) throw new Error('Codex app-server launch report metadata is unavailable');
        rpc.notify('initialized');
        // verify mandatory admission and independently adopt this exact child's optional overlay
        if (options.verifyNativeRuntime !== undefined) {
          stockBootstrapStage = 'runtime_verify';
          const runtimeVerification = await options.verifyNativeRuntime(initialized, (method, params) => rpc.request(method, params));
          stockBootstrapStage = runtimeVerification === false ? 'runtime_result_false'
            : runtimeVerification === true ? 'runtime_result_true'
              : isObject(runtimeVerification) && runtimeVerification.admitted === true ? 'runtime_result_admitted' : 'runtime_result_malformed';
          const verified = verifiedSchema(runtimeVerification);
          // mandatory verification remains fail-closed regardless of optional rows
          if (verified === undefined) throw new Error('Codex app-server runtime verification failed');
          schema = verified;
        }
        await validateRuntime();
      } else if (nativeContext.resume === undefined) {
        // reattach requires an exact stored thread
        throw new Error('Codex app-server reattach lacks an exact thread');
      }
      // revalidate the same retained owner before processing buffered operator requests
      if (retainedStockAttach && options.stockOmxActivation !== undefined) {
        stockBootstrapStage = 'reattach_owner';
        if (nativeContext.resume === undefined || stockActivationViolation || !await options.stockOmxActivation.reattach(nativeContext.resume)) throw new Error('Stock OMX reattach owner is unavailable');
        requireAttachedConnection();
        stockOwnerReady = true;
        subscribe();
      }
      // unsupported requests from synchronous replay are refused only after owner proof
      if (context.attached !== undefined) {
        requireAttachedConnection();
        for (const request of earlyUnsupported) rpc.refuse(request);
      }
      // exact selection and pending-request reconciliation precede every optional reattach probe
      stockBootstrapStage = 'select_thread';
      await selectThread(nativeContext.resume);
      requireAttachedConnection();
      // optional capability probes cannot publish after detach
      if (context.attached !== undefined && options.verifyReattachedCapabilities !== undefined) {
        let capabilities: Partial<CodexAgentSchema> | undefined;
        try {
          // reattach negotiates optional rows only after this holder restored its answer authority
          capabilities = await options.verifyReattachedCapabilities(nativeContext.runtimeVersion, (method, params) => rpc.request(method, params));
        } catch {
          // optional reattach discovery failure keeps the admitted holder usable with all rows false
        }
        requireAttachedConnection();
        schema = resolvedSchema(capabilities);
      }
      // only the explicitly injected retained-owner fixture receives the one-shot cancellation driver
      if (options.qualifyStockOmxWorkflowCancel !== undefined && threadId !== undefined) {
        const qualification = options.qualifyStockOmxWorkflowCancel;
        const selectedThread = threadId;
        const selectedEpoch = selectionEpoch;
        const sequenceFloor = turnNotificationSequence;
        const settledFloor = lastSettledTurnId;
        const controller = createStockOmxWorkflowCancel(selectedThread, context.cwd, qualification.executable,
          (method, params) => rpc.request(method, params),
          () => stockOwnerReady && stockAccountAuthenticated && !ownerClosed && !exited && threadId === selectedThread
            && selectionEpoch === selectedEpoch && turnNotificationSequence === sequenceFloor && lastSettledTurnId === settledFloor
            && !recoveryUnknownShown && selectedSettingsAttempt === undefined && idle(),
          qualification.verifyOwner);
        stockWorkflowCancel = controller;
        void Promise.resolve().then(() => qualification.qualify(controller.driver)).then(() => {
          // only the callback's completed state proof plus an exact native success opens ordinary use
          if (!controller.passed() || ownerClosed || exited || threadId !== selectedThread || selectionEpoch !== selectedEpoch
              || turnNotificationSequence !== sequenceFloor || lastSettledTurnId !== settledFloor || !idle()) {
            controller.fail('qualification-incomplete');
            return;
          }
          stockWorkflowCancelApproved = true;
        }).catch(() => {
          controller.fail('qualification-incomplete');
          console.warn('[native stock OMX workflow cancel] qualification-incomplete');
        });
      }
      // the no-model probe needs no optional catalog discovery or operator controls
      if (stockSandboxProbe === undefined) beginNativeContractDiscovery();
      // report only after the new child established its exact native thread
      if (context.attached === undefined) emit({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: runtimeVersion!, nonce: nativeContext.nonce! } });
      // the injected fixture waits for an independent machine checkpoint before using its driver
      if (stockSandboxProbe !== undefined) {
        const probe = stockSandboxProbe;
        void Promise.resolve().then(() => options.qualifyStockOmxSandboxProbe!(probe.driver)).then(() => {
          if (!probe.finished()) probe.fail('qualification-incomplete');
        }).catch(() => {
          probe.fail('qualification-incomplete');
          console.warn('[native stock OMX sandbox probe] qualification-incomplete');
        });
      }
    };
    // only the transport handshake has a deadline
    const interrupted = context.attached === undefined ? undefined : new Promise<never>((_resolve, reject) => {
      // trigger the same fail closed path for timeout or connection loss
      interruptReattach = reason => reject(new Error(reason));
      reattachTimer = setTimeout(() => interruptReattach?.('Codex app-server reattach timed out'), options.reattachTimeoutMs ?? defaultReattachTimeoutMs);
      reattachTimer.unref();
    });
    const handshake = negotiate();
    // bound recovery even while a verifier is waiting outside the rpc client
    const bootstrap = (interrupted === undefined ? handshake : Promise.race([handshake, interrupted]).finally(() => finishReattach())).catch(error => {
      // disposable qualification records only a fixed stock stage, never native payloads or errors
      if (stockActivationViolationStage === 'pre_owner_notice_other' && stockActivationViolationMethod !== undefined) console.warn(`[native stock OMX notice] ${stockActivationViolationMethod}`);
      if (options.stockOmxActivation !== undefined && nativeContext?.kind === 'omx') console.warn(`[native stock OMX launch] ${stockActivationViolationStage ?? `bootstrap_${stockBootstrapStage}`}`);
      // bootstrap failure detaches and reports the unusable process connection
      if (!ownerClosed) {
        detach();
        processFailed();
      }
      throw error;
    });
    // keep startup rejection observed until public operations return their safe result
    void bootstrap.catch(() => undefined);

    // await bootstrap without leaking protocol failure details to ordinary operations
    const ready = async (): Promise<boolean> => {
      try {
        await bootstrap;
        // a diagnostic holder never grants ordinary operator turn or control admission
        return options.qualifyStockOmxSandboxProbe === undefined && stockWorkflowCancelApproved && stockOwnerReady && !ownerClosed && !exited && threadId !== undefined;
      } catch {
        // hide protocol details from ordinary operations
        return false;
      }
    };

    // require a fully idle selected thread for between-turn operations
    const idle = (): boolean => working === false && !starting && !cancelling && !selecting && compactWaiter === undefined && nameWaiter === undefined && dialogs.size === 0 && activeTurnId === undefined && retainedLifecyclePending === 0;

    // pin an operator control to the occupied turn at entry
    const retainedControlTarget = (): { threadId: string; turnId: string; epoch: number } | undefined => {
      return retainedStockAttach && working === true && !retainedStockPendingIdle && threadId !== undefined && validNativeTurnId(activeTurnId)
        ? { threadId, turnId: activeTurnId, epoch: selectionEpoch } : undefined;
    };

    // readiness cannot transfer an operator intent to a replacement turn
    const sameRetainedControlTarget = (target: ReturnType<typeof retainedControlTarget>): boolean => {
      return !retainedStockAttach || target !== undefined && target.threadId === threadId && target.turnId === activeTurnId && target.epoch === selectionEpoch;
    };

    // consume one exact successful candidate without delaying turns or other threads
    function nameSettledConversation(): void {
      const candidate = nameCandidate;
      // completion may be received before the start request releases its reservation
      if (candidate === undefined || starting || !settledTurns.has(candidate.turnId)) return;
      nameCandidate = undefined;
      // unproved, busy or already named selections receive no background write
      if (candidate.turnId !== exactCompletedNamingTurn || freshNamingEpoch !== selectionEpoch || threadId === undefined
          || currentName !== undefined || !schema.threadSetName || ownerClosed || exited || !idle() || automaticNameWrite !== undefined) return;
      freshNamingEpoch = undefined;
      const write = { threadId, settled: rpc.request('thread/name/set', { threadId, name: candidate.name }).then(() => undefined, () => undefined) };
      automaticNameWrite = write;
      // retain ambiguous writes for ordering but never retry them or infer a name from an ack
      void write.settled.then(() => { if (automaticNameWrite === write) automaticNameWrite = undefined; });
    }

    // list all bounded native model pages from the proved schema
    const models = async (): Promise<ModelInfo[]> => {
      // a missing method proof permits only the already observed current model
      if (!schema.modelList || !await ready()) return currentModel === undefined ? [] : [{ id: currentModel.model, name: currentModel.model, provider: 'openai', efforts: currentModel.effort === undefined ? [] : [currentModel.effort] }];
      const found: ModelInfo[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      // paginate only within the reviewed page and item bounds
      for (let page = 0; page < maxCatalogPages; page += 1) {
        const value = await rpc.request('model/list', { limit: 100, ...(cursor === undefined ? {} : { cursor }) });
        const result = isObject(value) ? value : undefined;
        // reject incomplete native catalog pages
        if (!Array.isArray(result?.data) || result.data.length > 100 || result.nextCursor !== undefined && result.nextCursor !== null && typeof result.nextCursor !== 'string') return [];
        // retain exact unique model identities
        for (const raw of result.data) {
          const model = modelInfo(raw);
          // reject a malformed or duplicate catalog instead of presenting partial policy
          if (model === undefined || seen.has(model.id) || found.length >= maxCatalogModels) return [];
          seen.add(model.id);
          found.push(model);
        }
        cursor = typeof result.nextCursor === 'string' && result.nextCursor !== '' ? result.nextCursor : undefined;
        // finish after the last native page
        if (cursor === undefined) return found;
      }
      return [];
    };

    // list proved skills and retain conflicts without invocation authority
    const commands = async (): Promise<PromptCommand[]> => {
      // no schema proof means no advertised prompt commands
      if (!schema.skillsList || !await ready()) return [];
      const skills = catalogSkills(await rpc.request('skills/list', { cwds: [context.cwd], forceReload: false }), context.cwd);
      // malformed optional catalog data disables only contextual skills
      if (skills === undefined) return [];
      return skills.map(skill => ({ name: `$${skill.name}`, ...(skill.description === undefined ? {} : { description: skill.description }), ...(skill.unavailable === undefined ? {} : { unavailable: skill.unavailable }) })).sort((left, right) => left.name.localeCompare(right.name));
    };

    // start one native turn without promoting its pending model before observation
    const startTurn = async (input: Json[], requestedClientId: string = randomUUID(), observeAnalytics?: AnalyticsNativeObserver, namingPrompt?: string, retainedIdle?: NativePromptCorrelation['retainedIdle']): Promise<'started' | 'busy' | 'refused'> => {
      // refuse delivery without one idle selected thread
      if (!stockAccountAuthenticated || !await ready() || !idle() || selectedSettingsAttempt !== undefined || threadId === undefined || requestedClientId.length === 0 || requestedClientId.length > 512 || /[\u0000-\u001f\u007f]/u.test(requestedClientId)) return working === true || starting || selectedSettingsAttempt !== undefined || retainedLifecyclePending > 0 ? 'busy' : 'refused';
      // finish asynchronous preflight before checking and consuming retained idle authority
      if (retainedIdle !== undefined && !retainedIdle.current()) return 'busy';
      starting = true;
      const selectedThreadId = threadId;
      const selectedEpoch = selectionEpoch;
      const topic = namingPrompt !== undefined && freshNamingEpoch === selectedEpoch && currentName === undefined && schema.threadSetName
        ? automaticConversationName(namingPrompt) : undefined;
      const attempt = observeAnalytics === undefined ? undefined : new NativeAnalyticsAttempt(selectedThreadId, observeAnalytics);
      analyticsAttempt = attempt;
      let analyticsAccepted = false;
      const attachedSetting = schema.turnStartModel ? pendingModel : undefined;
      const attachedTier = schema.turnStartServiceTier ? pendingServiceTier : undefined;
      const attachedSummary = schema.stockConfigSummaryStage ? pendingReasoningSummary : undefined;
      const attachedMode = schema.turnStartCollaborationMode ? pendingCollaborationMode : undefined;
      const collaborationObservationFloor = collaborationSettingsSequence;
      const collaborationTurnNotificationFloor = turnNotificationSequence;
      try {
        const result = await rpc.request('turn/start', {
          threadId: selectedThreadId,
          input,
          clientUserMessageId: requestedClientId,
          ...(attachedSetting === undefined ? {} : { model: attachedSetting.model, ...(attachedSetting.effort === undefined ? {} : { effort: attachedSetting.effort }) }),
          ...(attachedTier === undefined ? {} : { serviceTier: attachedTier }),
          ...(attachedSummary === undefined ? {} : { summary: attachedSummary }),
          ...(attachedMode === undefined ? {} : { collaborationMode: attachedMode.value })
        }, attempt === undefined ? undefined : result => {
          const receipt = isObject(result) && isObject(result.turn) ? result.turn : undefined;
          // read the confirmation clock in wire order and only on the selected thread
          if (threadId === selectedThreadId && !ownerClosed && !exited && typeof receipt?.id === 'string' && receipt.id.length > 0 && receipt.id.length <= 512) attempt.confirm(receipt.id);
        }, retainedIdle === undefined ? undefined : { beforeSend: () => retainedIdle.attempted() });
        const turn = isObject(result) && isObject(result.turn) ? result.turn : undefined;
        // require the exact native turn start response
        if (typeof turn?.id !== 'string' || retainedStockAttach && !validNativeTurnId(turn.id)) {
          // a refused turn must not silently retain the attempted preference
          if (attachedSummary !== undefined && pendingReasoningSummary === attachedSummary) { pendingReasoningSummary = undefined; emit({ type: 'reasoning-summary-pending' }); }
          // a refused start also clears the exact attached tier transition
          if (pendingServiceTier === attachedTier && attachedTier !== undefined) {
            pendingServiceTier = undefined;
            emit({ type: 'service-tier-pending' });
          }
          // a refused start consumes only the exact attached next-turn mode
          if (pendingCollaborationMode === attachedMode && attachedMode !== undefined) {
            pendingCollaborationMode = undefined;
            emit({ type: 'collaboration-mode-pending' });
          }
          return 'refused';
        }
        const previousCorrelation = managedStartCorrelations.get(turn.id);
        // conflicting response correlation makes this process unusable
        if (previousCorrelation !== undefined && previousCorrelation !== requestedClientId) {
          rpc.close();
          processFailed();
          return 'refused';
        }
        managedStartCorrelations.set(turn.id, requestedClientId);
        // only an accepted delivery on the original fresh thread may supply the topic
        if (topic !== undefined && freshNamingEpoch === selectedEpoch && selectionEpoch === selectedEpoch && threadId === selectedThreadId
            && currentName === undefined && schema.threadSetName && !ownerClosed && !exited) nameCandidate = { name: topic, turnId: turn.id };
        publishLifecycleStart(turn.id);
        turnStarted(turn.id);
        // acceptance consumes the next-turn preference without fabricating observed settings
        if (attachedSummary !== undefined && pendingReasoningSummary === attachedSummary) { pendingReasoningSummary = undefined; emit({ type: 'reasoning-summary-pending' }); }
        // next-turn mode selection is consumed by this accepted turn even if read-back fails
        if (pendingCollaborationMode === attachedMode && attachedMode !== undefined) {
          pendingCollaborationMode = undefined;
          emit({ type: 'collaboration-mode-pending' });
        }
        // promote collaboration state only after a contract-specific native observation
        if (attachedMode !== undefined) {
          // stock Codex proves current mode only through its exact thread-settings event
          if (collaborationCatalog?.collaborationMode === 'experimental') {
            // terminal-before-response races cannot be relabeled by a delayed settings event
            if (!settledTurns.has(turn.id) && activeTurnId === turn.id
                && (turnNotificationSequence === collaborationTurnNotificationFloor || latestNotifiedTurnId === turn.id)) {
              pendingCollaborationObservation = { conversationId: selectedThreadId, turnId: turn.id, mode: attachedMode.mode, selectionEpoch, afterSequence: collaborationObservationFloor };
              publishCollaborationObservation();
            }
          } else {
            try {
              const readbackValue = await rpc.request('collaborationMode/list', { threadId: selectedThreadId, turnId: turn.id });
              const readback = nativeCodexCollaborationReadback(readbackValue, selectedThreadId, turn.id);
              // mismatched or unavailable settings never become effective local state
              if (readback?.status === 'available' && readback.mode === attachedMode.mode && threadId === selectedThreadId) emit({ type: 'collaboration-mode', current: readback });
            } catch {
              // read-back failure does not relabel an already accepted native turn
            }
          }
        }
        // publish only after the owning request accepted this exact turn
        if (analyticsAttempt === attempt && threadId === selectedThreadId && !ownerClosed && !exited) {
          attempt?.accept();
          analyticsAccepted = true;
        }
        return 'started';
      } catch {
        // a failed delivery retires only the exact attempted summary setting
        if (attachedSummary !== undefined && pendingReasoningSummary === attachedSummary) { pendingReasoningSummary = undefined; emit({ type: 'reasoning-summary-pending' }); }
        // a failed write also clears the exact attached tier transition
        if (pendingServiceTier === attachedTier && attachedTier !== undefined) {
          pendingServiceTier = undefined;
          emit({ type: 'service-tier-pending' });
        }
        // a failed write also retires the exact attempted next-turn mode
        if (pendingCollaborationMode === attachedMode && attachedMode !== undefined) {
          pendingCollaborationMode = undefined;
          emit({ type: 'collaboration-mode-pending' });
        }
        return 'refused';
      } finally {
        // a refusal cannot donate buffered evidence to another attempt
        if (!analyticsAccepted && analyticsAttempt === attempt) analyticsAttempt = undefined;
        starting = false;
        nameSettledConversation();
      }
    };

    return {
      // prove readiness only for the exact conversation on an existing holder
      async reconcileNative(conversationId) {
        return context.attached !== undefined && await ready() && threadId === conversationId;
      },
      // confirm idle on the same retained owner without changing its state
      async confirmIdle(conversationId: string): Promise<(() => boolean) | undefined> {
        const activation = options.stockOmxActivation;
        // qualification and fresh connections have no retained recovery metadata
        if (!retainedStockAttach || activation === undefined || nativeContext?.kind !== 'omx' || nativeContext.resume !== conversationId
            || options.qualifyStockOmxWorkflowCancel !== undefined || !await ready() || confirmingRetainedIdle || !schema.threadGoalGet) return undefined;
        const epoch = selectionEpoch;
        const revision = retainedIdleRevision;
        const controller = new AbortController();
        // preserve the evidence across the caller's asynchronous save
        const current = (): boolean => threadId === conversationId && selectionEpoch === epoch && retainedIdleRevision === revision
          && !controller.signal.aborted && !ownerClosed && !exited && !reconciling && !recoveryUnknownShown && !retainedStockPendingIdle
          && retainedStockPendingTerminal === undefined && selectedSettingsAttempt === undefined && idle();
        // never read while a known local operation or native dialog is pending
        if (!current()) return undefined;
        confirmingRetainedIdle = true;
        // keep one bounded read attempt in flight on this retained connection
        const proof = (async (): Promise<(() => boolean) | undefined> => {
          // the exact retained host owner must still exist
          if (!await activation.reattach(conversationId) || !current()) return undefined;
          const goalResult = await rpc.request('thread/goal/get', { threadId: conversationId }, undefined, { signal: controller.signal });
          const goal = isObject(goalResult) ? goalResult.goal : undefined;
          const status = agentGoal(goal, conversationId)?.status;
          // malformed, missing, or active goals cannot prove an idle scope
          if (!current() || goal !== null && (status === undefined || status === 'active')) return undefined;
          const value = await rpc.request('thread/read', { threadId: conversationId, includeTurns: false }, undefined, { signal: controller.signal });
          const snapshot = exactReadThread(value, conversationId, context.cwd);
          const thread = isObject(value) && isObject(value.thread) ? value.thread : undefined;
          const flags = isObject(thread?.status) ? thread.status.activeFlags : undefined;
          return current() && snapshot?.status === 'idle' && snapshot.turns.length === 0
            && (flags === undefined || Array.isArray(flags) && flags.length === 0) ? current : undefined;
        })();
        try {
          return await stockGoalOperation(proof);
        } catch {
          // expire the exact pending request so a later attempt can retry
          controller.abort();
          return undefined;
        } finally {
          confirmingRetainedIdle = false;
        }
      },
      // recover private outcome evidence without installing a snapshot into live state
      async recoverOwnedTerminal(conversationId: string, turnId: string, userItemId: string): Promise<OwnedNativeOutcome | undefined> {
        const activation = options.stockOmxActivation;
        // only an ordinary retained OMX selection can supply this recovery proof
        if (!retainedStockAttach || activation === undefined || nativeContext?.kind !== 'omx' || nativeContext.resume !== conversationId
            || options.qualifyStockOmxWorkflowCancel !== undefined || !validNativeTurnId(turnId) || !validNativeTurnId(userItemId)
            || !await ready() || readingOwnedTerminal || threadId !== conversationId) return undefined;
        const epoch = selectionEpoch;
        const controller = new AbortController();
        // a close, replaced selection, or expired attempt invalidates this read
        const current = (): boolean => threadId === conversationId && selectionEpoch === epoch && !selecting && !reconciling
          && !ownerClosed && !exited && !controller.signal.aborted;
        readingOwnedTerminal = true;
        // bracket the bounded read with the same authenticated host owner
        const proof = (async (): Promise<OwnedNativeOutcome | undefined> => {
          if (!await activation.reattach(conversationId) || !current()) return undefined;
          const snapshot = exactReadThread(await rpc.request('thread/read', { threadId: conversationId, includeTurns: true }, undefined,
            { signal: controller.signal }), conversationId, context.cwd);
          // unloaded, error, or unproved native scopes cannot supply outcomes
          if (!current() || snapshot === undefined || snapshot.status !== 'idle' && snapshot.status !== 'active') return undefined;
          const outcome = ownedNativeOutcome(snapshot, turnId, userItemId);
          // freshly reprove ownership before returning any authored text
          return outcome !== undefined && await activation.reattach(conversationId) && current() ? outcome : undefined;
        })();
        try {
          return await stockGoalOperation(proof);
        } catch {
          // expire only this read and allow the same owner to retry
          controller.abort();
          return undefined;
        } finally {
          readingOwnedTerminal = false;
        }
      },
      // deliver one text prompt as a new native turn
      async deliver(prompt, correlation, observeAnalytics) {
        return await startTurn([{ type: 'text', text: prompt, text_elements: [] }], correlation?.clientUserMessageId, observeAnalytics, prompt, correlation?.retainedIdle);
      },
      // start a fresh thread only between turns
      async newConversation() {
        // thread creation cannot race active work
        if (options.stockOmxActivation !== undefined || !await ready() || !idle()) return false;
        try {
          const selected = await selectThread();
          // refresh optional contracts only after exact selection succeeds
          if (selected) beginNativeContractDiscovery();
          return selected;
        } catch {
          // a rejected start keeps the current thread
          return false;
        }
      },
      // resume one exact stored thread only between turns
      async switchConversation(reference) {
        // thread switching cannot race active work
        if (options.stockOmxActivation !== undefined || !await ready() || !idle()) return false;
        try {
          const selected = await selectThread(reference);
          // refresh optional contracts only after exact selection succeeds
          if (selected) beginNativeContractDiscovery();
          return selected;
        } catch {
          // a failed resume leaves native subscription state uncertain
          rpc.close();
          processFailed();
          return false;
        }
      },
      // fork through the latest exact settled boundary and select its new thread
      async stockOmxForkBoundary() {
        // the source client only reports a boundary, never creates or selects the child
        if (options.stockOmxActivation === undefined || !schema.threadFork || !await ready() || !idle() || threadId === undefined || lastSettledTurnId === undefined) return undefined;
        return { sourceThreadId: threadId, lastTurnId: lastSettledTurnId };
      },
      async forkConversation() {
        const sourceThreadId = threadId;
        const boundary = lastSettledTurnId;
        // an empty or active thread has no proved eligible fork boundary
        if (options.stockOmxActivation !== undefined || !schema.threadFork || !await ready() || !idle() || sourceThreadId === undefined || boundary === undefined) return false;
        starting = true;
        try {
          const result = await rpc.request('thread/fork', { threadId: sourceThreadId, lastTurnId: boundary });
          const fork = threadSnapshot(result);
          // require a distinct idle fork containing the exact requested terminal boundary
          if (fork === undefined || fork.id === sourceThreadId || fork.status === 'active' || latestSettledTurn(fork.turns) !== boundary) return false;
          starting = false;
          const selected = await selectThread(fork.id);
          // an altered resume boundary makes the selected fork ambiguous
          if (!selected || lastSettledTurnId !== boundary) {
            rpc.close();
            processFailed();
            return false;
          }
          // an admitted distinct fork is a newly created native conversation
          if (nativeContext?.kind === 'codex') emit({ type: 'analytics-conversation-started', id: fork.id });
          beginNativeContractDiscovery();
          return true;
        } catch {
          // native refusal keeps the original selected thread
          return false;
        } finally {
          starting = false;
        }
      },
      // set the current native thread name only when the proved method exists
      async renameConversation(name) {
        // missing proof or active work refuses rename
        if (!schema.threadSetName || name.length > 64 * 1024 || !await ready() || !idle() || threadId === undefined) return false;
        const selectedThreadId = threadId;
        const selectedEpoch = selectionEpoch;
        const automatic = automaticNameWrite;
        // do not let an earlier uncertain write overtake an explicit operator name
        if (automatic?.threadId === selectedThreadId) {
          const settled = await awaitEarlierAutomaticName(automatic);
          // a technical deadline never clears the underlying write identity
          if (!settled || ownerClosed || exited || !idle() || threadId !== selectedThreadId || selectionEpoch !== selectedEpoch) return false;
        }
        const observed = new Promise<boolean>(resolve => { nameWaiter = { name, resolve }; });
        try {
          await rpc.request('thread/name/set', { threadId: selectedThreadId, name });
          return await observed;
        } catch {
          // preserve the prior observed name and retire this exact wait
          if (nameWaiter?.name === name) {
            const waiter = nameWaiter;
            nameWaiter = undefined;
            waiter.resolve(false);
          }
          return false;
        }
      },
      // request native compaction without pretending custom instructions were accepted
      async compact(request) {
        // missing proof or active work refuses compaction
        if (!stockAccountAuthenticated || !schema.threadCompactStart || !await ready() || !idle() || threadId === undefined) return 'Native compaction is unavailable.';
        // native compaction accepts no custom summary contract
        if (request.instructions?.trim() || request.state !== undefined) return 'Codex cannot apply custom compaction instructions through this protocol.';
        const settled = new Promise<boolean>(resolve => { compactWaiter = { itemSettled: false, turnSettled: false, failed: false, resolve }; });
        try {
          await rpc.request('thread/compact/start', { threadId });
          return await settled ? undefined : 'Codex did not complete conversation compaction.';
        } catch {
          // retire only the operation whose acknowledgement was refused
          const waiter = compactWaiter;
          compactWaiter = undefined;
          waiter?.resolve(false);
          // report native compaction refusal truthfully
          return 'Codex did not compact the conversation.';
        }
      },
      models,
      // stage a stable model override for the next exact turn
      async setModel(setting: ModelSetting) {
        // missing proof or active work refuses model changes
        if (!schema.turnStartModel || !await ready() || !idle() || threadId === undefined || !safeToken.test(setting.model) || setting.effort !== undefined && !safeToken.test(setting.effort)) return false;
        const priorTarget = pendingModel?.model ?? currentModel?.model;
        // a tier selected for another model cannot cross the model transition
        if (pendingServiceTier !== undefined && priorTarget !== setting.model) {
          pendingServiceTier = undefined;
          emit({ type: 'service-tier-pending' });
        }
        pendingModel = { model: setting.model, ...(setting.effort === undefined ? {} : { effort: setting.effort }) };
        // keep an already staged mode aligned because native mode settings override top-level model fields
        if (pendingCollaborationMode !== undefined) {
          const preset = collaborationCatalog?.presets.find(candidate => candidate.name === pendingCollaborationMode?.name);
          const value = preset === undefined ? undefined : nativeCodexCollaborationSelection(preset, setting.model, setting.effort);
          // catalog drift retires the mode instead of sending conflicting settings
          if (value === undefined || preset?.mode === undefined) {
            pendingCollaborationMode = undefined;
            emit({ type: 'collaboration-mode-pending' });
          } else pendingCollaborationMode = { name: preset.name, mode: preset.mode, value };
        }
        emit({ type: 'model-pending', pending: pendingModel });
        return true;
      },
      // stage one exact catalog tier for the next native turn
      async setServiceTier(tier) {
        // tier selection needs both stable turn input and the exact current model catalog
        if (!schema.turnStartServiceTier || !schema.modelList || !safeToken.test(tier) || !await ready() || !idle() || currentModel === undefined) return false;
        const targetModel = pendingModel?.model ?? currentModel.model;
        const catalog = await models();
        // a concurrent turn or changed model invalidates the catalog selection
        if (!idle() || (pendingModel?.model ?? currentModel?.model) !== targetModel) return false;
        const selected = catalog.find(model => model.id === targetModel)?.serviceTiers?.find(candidate => candidate.id === tier);
        // unknown dynamic names never fall back to prompt text
        if (selected === undefined) return false;
        pendingServiceTier = selected.id;
        emit({ type: 'service-tier-pending', pending: selected.id });
        return true;
      },
      // a fixed presentation preference is staged without changing the shared native profile
      async setReasoningSummary(value) {
        if (!schema.stockConfigSummaryStage || !['auto', 'concise', 'detailed', 'none'].includes(value) || !await ready() || !idle() || threadId === undefined || selecting) return false;
        // prefer the actual stock selected-thread settings write when available
        if (schema.stockThreadSettingsUpdate) {
          const selectedThreadId = threadId;
          const outcome = await updateSelectedSettings({ summary: value }, event => {
            const params = isObject(event) ? event : undefined;
            return params?.threadId === selectedThreadId && isObject(params.threadSettings) && params.threadSettings.summary === value;
          });
          if (outcome.status === 'denied' || outcome.status === 'unverified') return false;
          if (outcome.status === 'updated') {
            // a later native event may report another summary rather than the requested effect
            const latest = isObject(latestCollaborationSettings?.value) && isObject(latestCollaborationSettings.value.threadSettings) ? latestCollaborationSettings.value.threadSettings : undefined;
            if (latest !== undefined && Object.hasOwn(latest, 'summary') && latest.summary !== value) return false;
            if (pendingReasoningSummary !== undefined) { pendingReasoningSummary = undefined; emit({ type: 'reasoning-summary-pending' }); }
            return true;
          }
        }
        pendingReasoningSummary = value;
        emit({ type: 'reasoning-summary-pending', pending: value });
        return true;
      },
      // expose only the capability state proved for this exact process
      capabilities() { return capabilitySnapshot(schema); },
      // list collaboration presets only from one validated native response
      async collaborationModes(): Promise<NativeCollaborationCatalog | undefined> {
        // catalog reads wait for exact-child admission
        if (!await ready()) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const catalog = nativeCodexCollaborationCatalog(await rpc.request('collaborationMode/list', {}));
          // a concurrent thread transition invalidates the catalog for this connection frontier
          if (catalog === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting) return undefined;
          collaborationCatalog = catalog;
          publishContractCapabilities({ collaborationModeList: true, turnStartCollaborationMode: catalog.collaborationMode === 'stable' || catalog.collaborationMode === 'experimental', threadRecap: catalog.recap === 'stable' });
          return catalog;
        } catch {
          // unsupported or refused discovery exposes no inferred catalog
          return undefined;
        }
      },
      // stage one exact preset for the next accepted native turn
      async setCollaborationMode(name): Promise<boolean> {
        // selection requires response-proved stock or stable support and an idle exact thread
        if (!schema.turnStartCollaborationMode || !safeToken.test(name) || !await ready() || !idle() || threadId === undefined
            || collaborationCatalog?.collaborationMode !== 'stable' && collaborationCatalog?.collaborationMode !== 'experimental') return false;
        const matches = collaborationCatalog.presets.filter(preset => preset.name === name);
        // duplicate or absent names never fall back to an arbitrary preset
        if (matches.length !== 1) return false;
        const selected = matches[0]!;
        const value = nativeCodexCollaborationSelection(selected, pendingModel?.model ?? currentModel?.model, pendingModel?.effort ?? currentModel?.effort);
        // presets without faithful stable turn-start semantics are explicitly refused
        if (value === undefined || selected.mode === undefined) return false;
        // stock settings/update changes only the selected thread's subsequent-turn preset
        if (schema.stockThreadSettingsUpdate && collaborationCatalog.collaborationMode === 'experimental') {
          const selectedThreadId = threadId;
          const epoch = selectionEpoch;
          const outcome = await updateSelectedSettings({ collaborationMode: value }, event => {
            const observed = nativeCodexCollaborationObservation(event, selectedThreadId);
            const settings = isObject(event) && isObject(event.threadSettings) && isObject(event.threadSettings.collaborationMode) && isObject(event.threadSettings.collaborationMode.settings) ? event.threadSettings.collaborationMode.settings : undefined;
            const requested = isObject(value) && isObject(value.settings) ? value.settings : undefined;
            // match the requested native mode and model; built-in instructions are expanded by stock Codex
            return observed?.mode === selected.mode && settings !== undefined && requested !== undefined && settings.model === requested.model
              && (requested.reasoning_effort === undefined || settings.reasoning_effort === requested.reasoning_effort);
          });
          // preserve a prior valid observation on native denial; only an ambiguous effect retires it
          if (outcome.status === 'denied') return false;
          if (outcome.status === 'unverified') {
            if (selectedThreadId === threadId && epoch === selectionEpoch) emit({ type: 'collaboration-mode-cleared' });
            return false;
          }
          if (outcome.status === 'updated') {
            const observed = nativeCodexCollaborationObservation(outcome.event, selectedThreadId);
            if (observed === undefined) return false;
            // a later complete conflicting settings event must not be overwritten by older proof
            const latest = nativeCodexCollaborationObservation(latestCollaborationSettings?.value, selectedThreadId);
            if (latest !== undefined && latest.mode !== observed.mode) { emit({ type: 'collaboration-mode', current: latest }); return false; }
            pendingCollaborationMode = undefined;
            emit({ type: 'collaboration-mode-pending' });
            emit({ type: 'collaboration-mode', current: observed });
            return true;
          }
        }
        pendingCollaborationMode = { name: selected.name, mode: selected.mode, value };
        emit({ type: 'collaboration-mode-pending', pending: selected.name });
        return true;
      },
      // read the already-loaded configuration identity for the selected thread
      async configurationFingerprint(): Promise<NativeConfigurationFingerprint | undefined> {
        // fingerprint reads require one stable selection frontier
        if (!await ready() || threadId === undefined || selecting) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const fingerprint = nativeCodexConfigurationFingerprint(await rpc.request('thread/configuration/fingerprint', { threadId: selectedThreadId }), selectedThreadId);
          // stale or malformed responses never establish configuration identity
          if (fingerprint === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting) return undefined;
          publishContractCapabilities({ threadConfigurationFingerprintRead: true });
          return fingerprint;
        } catch {
          // read refusal changes no local configuration claim
          return undefined;
        }
      },
      // generate a recap only through explicitly advertised stable authority
      async recap(): Promise<NativeThreadRecap | undefined> {
        const selectedThreadId = threadId;
        const expectedTurnId = lastSettledTurnId;
        // recap cannot probe support, race active work, or summarize an unsettled frontier
        if (!schema.threadRecap || !await ready() || !idle() || selectedThreadId === undefined || expectedTurnId === undefined) return undefined;
        const epoch = selectionEpoch;
        try {
          const recap = nativeCodexThreadRecap(await rpc.request('thread/recap', { threadId: selectedThreadId, expectedTurnId }), selectedThreadId, expectedTurnId);
          // exact source and selection stability are mandatory after model-backed work
          if (recap === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting || lastSettledTurnId !== expectedTurnId) return undefined;
          return recap;
        } catch {
          // native refusal or cleanup failure exposes no partial summary
          return undefined;
        }
      },
      // read one exact selected thread's scoped memory state
      async memoryState(): Promise<NativeThreadMemoryState | undefined> {
        // scoped reads require a stable selected thread
        if (!await ready() || threadId === undefined || selecting) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const memory = await selectedMemoryState((method, params) => rpc.request(method, params), selectedThreadId);
          // stale or malformed memory cannot become operator-visible state
          if (memory === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting) return undefined;
          publishMemoryCapabilities(memory);
          return memory;
        } catch {
          // read refusal changes no memory capability claim
          return undefined;
        }
      },
      // compare-and-set future-generation memory use and verify exact read-back
      async setMemoryMode(expected, mode): Promise<NativeThreadMemoryModeReceipt | undefined> {
        // the persistent thread setting cannot race a turn or bypass advertised CAS support
        if (!schema.threadMemoryModeSet || !await ready() || !idle() || threadId === undefined) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const receipt = nativeCodexMemoryModeReceipt(await rpc.request('thread/memoryMode/set', { threadId: selectedThreadId, expectedMode: expected, mode }), selectedThreadId, expected, mode);
          // a malformed receipt cannot authorize the follow-up read
          if (receipt === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting) return undefined;
          const state = nativeCodexMemoryState(await rpc.request('thread/memory/state/read', { threadId: selectedThreadId }), selectedThreadId);
          // exact resulting mode must be observed on the unchanged selected thread
          if (state?.futureGenerationMode !== mode || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting) return undefined;
          publishMemoryCapabilities(state);
          return receipt;
        } catch {
          // CAS refusal leaves current memory selection unchanged
          return undefined;
        }
      },
      // read exact topology metadata without previewing or committing mutations
      async topology(): Promise<NativeThreadTopology | undefined> {
        // topology reads require one stable selected thread
        if (!await ready() || threadId === undefined || selecting) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const topology = nativeCodexTopology(await rpc.request('thread/topology/read', { threadId: selectedThreadId }), selectedThreadId);
          // a selection race or malformed authority record fails closed
          if (topology === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting) return undefined;
          publishContractCapabilities({ threadTopologyRead: true });
          return topology;
        } catch {
          // read refusal grants no topology capability
          return undefined;
        }
      },
      // read editor context only through the native launch-owned provider
      async ideContext(): Promise<NativeIdeContext | undefined> {
        // provider reads require one stable selected workspace thread
        if (!await ready() || threadId === undefined || selecting) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const ide = nativeCodexIdeContext(await rpc.request('thread/ideContext/read', { threadId: selectedThreadId, workspaceRoot: context.cwd }), selectedThreadId, context.cwd);
          // invalid provider or selection responses never become trusted instructions
          if (ide === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting) return undefined;
          publishContractCapabilities({ threadIdeContextRead: true });
          return ide;
        } catch {
          // absent providers expose no synthetic editor state
          return undefined;
        }
      },
      // read current-server shared scope while requiring every mutation grant to remain false
      async sharedScope(): Promise<NativeSharedScope | undefined> {
        // shared-scope reads require one stable selected thread
        if (!await ready() || threadId === undefined || selecting) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const shared = nativeCodexSharedScope(await rpc.request('thread/sharedScope/read', { threadId: selectedThreadId }), selectedThreadId);
          // stale, malformed, or authority-expanding responses fail closed
          if (shared === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting) return undefined;
          publishContractCapabilities({ threadSharedScopeRead: true });
          return shared;
        } catch {
          // read refusal grants no shared-scope claim
          return undefined;
        }
      },
      // list exact managed background process incarnations without host process access
      async backgroundTerminals(): Promise<NativeBackgroundTerminalInventory | undefined> {
        // inventory reads require one stable selected thread
        if (!await ready() || threadId === undefined || selecting) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const inventory = await selectedBackgroundTerminals((method, params) => rpc.request(method, params), selectedThreadId);
          // stale or malformed inventories grant neither read nor preview capability
          if (inventory === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting) return undefined;
          publishContractCapabilities({ backgroundTerminalList: true, backgroundTerminalStopPreview: inventory.canPreviewStop });
          return inventory;
        } catch {
          // unsupported or shared scope exposes no inferred process inventory
          return undefined;
        }
      },
      // mint one short-lived stop authority for an exact nonempty affected set
      async previewBackgroundTerminalStop(request): Promise<NativeBackgroundTerminalStopPreview | undefined> {
        const terminals = nativeCodexBackgroundTerminalSelection(request.terminals);
        // previewing requires response-proved sole-controller support and an idle exact thread
        if (typeof request.all !== 'boolean' || terminals === undefined || !schema.backgroundTerminalStopPreview || !await ready() || !idle() || threadId === undefined || selecting) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        const selection = { all: request.all, terminals };
        try {
          const preview = nativeCodexBackgroundTerminalStopPreview(await rpc.request('thread/backgroundTerminals/control/preview', { threadId: selectedThreadId, all: selection.all, terminals: selection.terminals }), selectedThreadId, selection);
          // no token survives selection drift or a malformed affected-set readback
          if (preview === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting || !idle()) return undefined;
          backgroundTerminalStops.set(preview.operationId, { conversationId: selectedThreadId, selectionEpoch: epoch, terminals: preview.terminals, expiresAt: Date.now() + preview.expiresInMs });
          publishContractCapabilities({ backgroundTerminalStopCommit: true });
          return preview;
        } catch {
          // native scope refusal mints no local commit authority
          return undefined;
        }
      },
      // consume one exact preview through an explicit confirmed operator effect
      async commitBackgroundTerminalStop(operationId, confirmed): Promise<NativeBackgroundTerminalStopReceipt | undefined> {
        const preview = backgroundTerminalStops.get(operationId);
        // confirmation, expiry, and id must all match before awaiting readiness
        if (confirmed !== true || !schema.backgroundTerminalStopCommit || preview === undefined || preview.expiresAt <= Date.now()) return undefined;
        // process readiness cannot consume a preview after another caller or selection frontier
        if (!await ready() || backgroundTerminalStops.get(operationId) !== preview || preview.expiresAt <= Date.now() || !idle() || threadId !== preview.conversationId || selectionEpoch !== preview.selectionEpoch || selecting || ownerClosed || exited) return undefined;
        // the local token is one-use even if transport delivery or native validation fails
        backgroundTerminalStops.delete(operationId);
        // bind every initial and duplicate receipt read to the consumed preview frontier
        const currentScope = (): boolean => threadId === preview.conversationId && selectionEpoch === preview.selectionEpoch && !selecting && idle() && !ownerClosed && !exited;
        // duplicate calls use the exact operation id and cannot select a new target
        const requestReceipt = (): Promise<unknown> => rpc.request('thread/backgroundTerminals/control/commit', { threadId: preview.conversationId, operationId, confirmed: true });
        try {
          let receipt = nativeCodexBackgroundTerminalStopReceipt(await requestReceipt(), preview.conversationId, operationId, preview.terminals);
          // exact affected-set receipts cannot cross a thread selection or active-turn boundary
          if (receipt === undefined || !currentScope()) return undefined;
          // terminal receipts already contain the strongest upstream observation available
          if (receipt.terminal) return receipt;
          const deadline = Date.now() + backgroundTerminalReceiptPollWindowMs;
          let immediate = true;
          // only validated nonterminal receipts authorize bounded idempotent re-reads
          while (Date.now() < deadline) {
            // every re-read starts inside the same exact idle selection frontier
            if (!currentScope()) return undefined;
            // the first duplicate read is immediate; later reads are paced
            if (!immediate && !await waitForBackgroundTerminalReceiptPoll(deadline)) break;
            immediate = false;
            // scope drift during the wait fails closed before another request
            if (!currentScope()) return undefined;
            const reread = await boundedBackgroundTerminalReceiptRead(requestReceipt, deadline);
            // a response cannot cross a thread selection or active-turn boundary
            if (!currentScope()) return undefined;
            // ambiguous transport failure or timeout never triggers another request
            if (reread === undefined) return receipt;
            const nextReceipt = nativeCodexBackgroundTerminalStopReceipt(reread.value, preview.conversationId, operationId, preview.terminals);
            // malformed duplicate receipts cannot justify another protocol request
            if (nextReceipt === undefined) return receipt;
            receipt = nextReceipt;
            // only the native receipt can prove terminal settlement
            if (receipt.terminal) return receipt;
          }
          // the strongest proved incomplete receipt is safe only in the unchanged scope
          return currentScope() ? receipt : undefined;
        } catch {
          // an ambiguous transport failure never triggers an automatic retry
          return undefined;
        }
      },
      // read one bounded native surface without exposing raw protocol payloads
      async readNative(kind: NativeReadKind): Promise<NativeReadResult | undefined> {
        // reads wait for exact-child admission and never run on an exited connection
        if (!await ready()) return undefined;
        try {
          // warnings are connection-local observations, not a historical native query
          if (kind === 'warnings') return schema.nativeWarningsRead ? { kind, lines: [`Warnings observed for this selected thread on this connection: ${nativeWarningCount + nativeConfigWarningCount}.`, `General warnings: ${nativeWarningCount}; configuration warnings: ${nativeConfigWarningCount}.`, ...(nativeWarnings.length === 0 ? ['No recent displayed general warnings.'] : ['Recent displayed general warnings:', ...nativeWarnings]), 'Configuration warning text, paths, and details are redacted.'] } : undefined;
          // config diagnostics disclose only layer categories and counts
          if (kind === 'debug-config') return schema.nativeDebugConfigRead ? await nativeDebugConfig((method, params) => rpc.request(method, params), context.cwd) : undefined;
          // MCP diagnostics use config metadata so no server is started or contacted
          if (kind === 'mcp') return schema.nativeMcpRead ? nativeMcpResult(await rpc.request('config/read', { cwd: context.cwd, includeLayers: false }), nativeMcpStatuses) : undefined;
          // prefer the passive installed catalog, falling back only for an absent method
          if (kind === 'plugins') {
            if (!schema.nativePluginsRead || threadId === undefined || selecting) return undefined;
            const scope = { cwd: context.cwd, threadId };
            const epoch = selectionEpoch;
            const read = stockManagementReadRequest(kind, scope);
            if (read === undefined) return undefined;
            try {
              const result = stockManagementReadResult(read, await rpc.request(read.method, read.params), scope);
              return threadId === scope.threadId && selectionEpoch === epoch && !selecting ? result : undefined;
            } catch (error) {
              // a denial, malformed response, or transport failure cannot fall through to another catalog
              if (!(error instanceof CodexRpcRequestError) || error.code !== -32601 || threadId !== scope.threadId || selectionEpoch !== epoch || selecting) return undefined;
              const result = nativePluginsResult(await rpc.request('plugin/list', { cwds: [context.cwd], forceRefetch: false, marketplaceKinds: ['local'] }));
              return threadId === scope.threadId && selectionEpoch === epoch && !selecting ? result : undefined;
            }
          }
          // usage is a read-only account snapshot and never consumes reset credits
          if (kind === 'usage') return schema.nativeUsageRead ? nativeUsageResult(await rpc.request('account/rateLimits/read')) : undefined;
          // hook reads expose only fixed enums and aggregate load counts
          if (kind === 'hooks') return schema.nativeHooksRead ? nativeHooksResult(await rpc.request('hooks/list', { cwds: [context.cwd] }), context.cwd) : undefined;
          // subagent reads bind complete thread-list pagination to one selected parent
          if (kind === 'subagents') {
            const selectedThreadId = threadId;
            // no selected thread means there is no parent ownership boundary
            if (!schema.nativeChildrenRead || selectedThreadId === undefined || selecting) return undefined;
            const result = await nativeChildrenResult((method, params) => rpc.request(method, params), selectedThreadId, context.cwd);
            // a concurrent switch invalidates the entire multi-page result
            return threadId === selectedThreadId && !selecting ? result : undefined;
          }
          // feature reads use the selected thread's refreshed project-local configuration
          if (kind === 'experimental') {
            const selectedThreadId = threadId;
            // no selected thread means feature enablement cannot be scoped exactly
            if (!schema.nativeFeatureRead || selectedThreadId === undefined || selecting) return undefined;
            const result = await nativeFeaturesResult((method, params) => rpc.request(method, params), selectedThreadId);
            // a concurrent switch invalidates the entire multi-page result
            return threadId === selectedThreadId && !selecting ? result : undefined;
          }
          // these additional stock controls are scoped to the exact selected holder, never a caller-supplied thread
          const selectedThreadId = threadId;
          const epoch = selectionEpoch;
          if (selectedThreadId === undefined || selecting) return undefined;
          const current = (): boolean => threadId === selectedThreadId && selectionEpoch === epoch && !selecting && !ownerClosed && !exited;
          if (kind === 'config' || kind === 'permissions' || kind === 'setup-default-sandbox') {
            const permitted = kind === 'config' ? schema.nativeDebugConfigRead : kind === 'permissions' ? schema.stockPermissionsRead : schema.stockSandboxReadiness;
            if (!permitted) return undefined;
            const platform = runtimePlatform === 'windows' || runtimePlatform === 'win32' ? 'win32' : runtimePlatform === 'macos' || runtimePlatform === 'darwin' ? 'darwin' : runtimePlatform === 'linux' ? 'linux' : undefined;
            const result = await readStockConfigControl((method, params) => rpc.request(method, params), kind === 'setup-default-sandbox' ? 'sandbox-readiness' : kind, { threadId: selectedThreadId, cwd: context.cwd, platform });
            if (result === undefined || !current()) return undefined;
            return { kind, lines: [...result.lines, ...(kind === 'config' ? [`Observed reasoning summary: ${observedReasoningSummary ?? 'unavailable'}.`, `Next-turn reasoning summary: ${pendingReasoningSummary ?? 'none staged'}.`, ...(schema.stockConfigSummaryStage ? ['Use /config summary auto|concise|detailed|none to select a reasoning summary (staged on older supported runtimes).'] : [])] : [])] };
          }
          if (kind === 'apps' || kind === 'import' || kind === 'logout') {
            const permitted = kind === 'apps' ? schema.nativeAppsRead : kind === 'import' ? schema.stockImportPreview : schema.stockAccountRead;
            if (!permitted) return undefined;
            const scope = { cwd: context.cwd, threadId: selectedThreadId };
            const read = stockManagementReadRequest(kind, scope);
            if (read === undefined) return undefined;
            const result = stockManagementReadResult(read, await rpc.request(read.method, read.params), scope);
            if (result === undefined || !current()) return undefined;
            return { kind, lines: result.lines };
          }
          if (kind === 'feedback' || kind === 'daemon') {
            const permitted = kind === 'feedback' ? schema.stockFeedbackPreview : schema.stockRuntimeRead;
            if (!permitted || !current()) return undefined;
            const blocker = stockManagementEffectBlocker(kind);
            return { kind, lines: [...(kind === 'daemon' ? [`Selected native app-server: connected.`, `Runtime version: ${runtimeVersion ?? 'unavailable'}.`] : ['No diagnostic bundle has been created or submitted.']), ...(blocker === undefined ? [] : [blocker.reason])] };
          }
          // no generic stock or custom method passthrough
          return undefined;
        } catch {
          // read failure changes no native or cached state
          return undefined;
        }
      },
      // list exact direct children for server-private opaque-key minting
      async listNativeChildren(): Promise<readonly NativeChildViewCandidate[] | undefined> {
        // child inventory requires the proved account- and workspace-scoped list surface
        if (!schema.nativeChildrenRead || !await ready() || threadId === undefined || selecting) return undefined;
        const parentThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const children = await nativeChildren((method, params) => rpc.request(method, params), parentThreadId, context.cwd);
          // a concurrent selection or closed connection invalidates the whole inventory
          if (children === undefined || threadId !== parentThreadId || selectionEpoch !== epoch || selecting || ownerClosed || exited) return undefined;
          return children.map(child => ({ ...child }));
        } catch {
          // read failure changes no native or cached state
          return undefined;
        }
      },
      // inspect one exact direct child without selecting or resuming it
      async inspectNativeChild(childId: string): Promise<NativeChildView | undefined> {
        // unsafe ids and missing list proof never reach thread/read
        if (!schema.nativeChildrenRead || !safeToken.test(childId) || !await ready() || threadId === undefined || selecting) return undefined;
        const parentThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const children = await nativeChildren((method, params) => rpc.request(method, params), parentThreadId, context.cwd);
          const listed = children?.find(child => child.id === childId);
          // complete membership and a stable selected parent are mandatory before reading
          if (listed === undefined || threadId !== parentThreadId || selectionEpoch !== epoch || selecting || ownerClosed || exited) return undefined;
          const value = await rpc.request('thread/read', { threadId: childId, includeTurns: true });
          const read = exactChildRead(value, parentThreadId, context.cwd, listed);
          // never publish a child read across a parent selection boundary
          if (read === undefined || threadId !== parentThreadId || selectionEpoch !== epoch || selecting || ownerClosed || exited) return undefined;
          const history = completeCodexHistory(read.snapshot.turns);
          // a truncated projection is not a complete read-only child view
          if (history === undefined) return undefined;
          return { child: read.child, items: history.items, activePrompt: history.activePrompt, complete: true };
        } catch {
          // malformed, oversized, or failed reads expose no partial child history
          return undefined;
        }
      },
      // export a fresh complete bounded projection of the selected thread
      async exportNativeHistory(): Promise<NativeHistoryExport | undefined> {
        // export waits for admission and one stable selected native thread
        if (!await ready() || threadId === undefined || selecting) return undefined;
        const selectedThreadId = threadId;
        const epoch = selectionEpoch;
        try {
          const before = exactReadThread(await rpc.request('thread/read', { threadId: selectedThreadId, includeTurns: false }), selectedThreadId, context.cwd);
          // bind pagination to one fresh exact thread and workspace observation
          if (before === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting || ownerClosed || exited) return undefined;
          let history: HistoryResult | undefined;
          try {
            history = await paginatedCodexHistory((method, params) => rpc.request(method, params), selectedThreadId);
          } catch (error) {
            // fallback only for an absent method or an exact empty-rollout read after stock -32600
            if (!(error instanceof CodexRpcRequestError) || error.code !== -32601 && error.code !== -32600) return undefined;
            const fallback = exactReadThread(await rpc.request('thread/read', { threadId: selectedThreadId, includeTurns: true }), selectedThreadId, context.cwd);
            // stock no-rollout refusal may prove only an actually empty exact thread
            if (fallback === undefined || error.code === -32600 && fallback.turns.length !== 0) return undefined;
            history = completeCodexHistory(fallback.turns);
          }
          // malformed pagination or any projection truncation cannot claim completeness
          if (history === undefined) return undefined;
          const after = exactReadThread(await rpc.request('thread/read', { threadId: selectedThreadId, includeTurns: false }), selectedThreadId, context.cwd);
          // recheck native and local selection identity after every page and fallback read
          if (after === undefined || threadId !== selectedThreadId || selectionEpoch !== epoch || selecting || ownerClosed || exited) return undefined;
          return { conversationId: selectedThreadId, items: history.items, activePrompt: history.activePrompt, complete: true };
        } catch {
          // oversized or failed reads are never mislabeled as complete exports
          return undefined;
        }
      },
      // read the current authoritative native goal
      async goal() {
        // missing proof or absent thread exposes no goal state
        if (!schema.threadGoalGet || !await ready() || threadId === undefined) return undefined;
        try {
          const result = await rpc.request('thread/goal/get', { threadId });
          const goal = isObject(result) && result.goal !== null ? agentGoal(result.goal, threadId) : undefined;
          // a malformed non-null response is never treated as no goal
          if (isObject(result) && result.goal !== null && goal === undefined) return undefined;
          emit({ type: 'goal', ...(goal === undefined ? {} : { goal }) });
          return goal;
        } catch {
          // read failure changes no observed goal state
          return undefined;
        }
      },
      // mutate the current native goal through explicit user provenance
      async setGoal(update: AgentGoalUpdate) {
        const mutation = goalMutation(update);
        // mutation cannot race a turn or carry an empty/invalid request
        if (!schema.threadGoalSet || mutation === undefined || Object.keys(mutation).length === 0 || !await ready() || !idle() || threadId === undefined) return undefined;
        try {
          const result = await rpc.request('thread/goal/set', { threadId, ...mutation, origin: 'user' });
          const goal = isObject(result) ? agentGoal(result.goal, threadId) : undefined;
          // only the complete authoritative goal is published
          if (goal === undefined) return undefined;
          emit({ type: 'goal', goal });
          return goal;
        } catch {
          // native refusal changes no observed goal state
          return undefined;
        }
      },
      // clear the current native goal through explicit user provenance
      async clearGoal() {
        // clearing cannot race active work
        if (!schema.threadGoalClear || !await ready() || !idle() || threadId === undefined) return false;
        try {
          const result = await rpc.request('thread/goal/clear', { threadId, origin: 'user' });
          const cleared = isObject(result) && result.cleared === true;
          // the exact successful response is authoritative even when no notification follows
          if (cleared) emit({ type: 'goal' });
          return cleared;
        } catch {
          // native refusal preserves current goal state
          return false;
        }
      },
      commands,
      // invoke one exact enabled skill by its catalog path
      async invokeSkill(name, prompt, correlation, requestedAlias, observeAnalytics) {
        // typed input requires both catalog and input-shape proof
        if (!schema.skillsList || !schema.skillsTypedInput || !safeToken.test(name) || !await ready() || !idle()) return 'refused';
        try {
          const skills = catalogSkills(await rpc.request('skills/list', { cwds: [context.cwd], forceReload: false }), context.cwd);
          const selected = skills?.find(skill => skill.name === name);
          // absent or ambiguous catalog selection never falls back to plain text
          if (selected === undefined || selected.unavailable !== undefined) return 'refused';
          // recheck only an original short omx alias against this fresh full inventory
          if (requestedAlias !== undefined && (nativeContext?.kind !== 'omx' || !safeToken.test(requestedAlias)
              || requestedAlias.includes(':') || requestedAlias === name
              || nativeSkillSelection('omx', `$${requestedAlias}`, skills!.map(skill => ({ name: `$${skill.name}`, unavailable: skill.unavailable }))) !== `$${name}`)) return 'refused';
          const input: Json[] = [{ type: 'skill', name: selected.name, path: selected.path }];
          // retain optional accompanying prose as a separate typed block
          if (prompt !== undefined && prompt !== '') input.push({ type: 'text', text: prompt, text_elements: [] });
          return await startTurn(input, correlation?.clientUserMessageId, observeAnalytics, undefined, correlation?.retainedIdle);
        } catch {
          // catalog failure starts no turn
          return 'refused';
        }
      },
      // steer only the exact active turn advertised by the proved schema
      async steer(prompt) {
        const retainedTarget = retainedControlTarget();
        // absent method proof refuses steering
        if (!stockAccountAuthenticated || !schema.turnSteer || !await ready() || !sameRetainedControlTarget(retainedTarget)) return false;
        // an idle thread starts a normal turn instead
        if (working !== true || retainedStockPendingIdle || !validNativeTurnId(activeTurnId) || threadId === undefined || dialogs.size > 0) return !retainedStockAttach && await this.deliver(prompt) === 'started';
        try {
          await rpc.request('turn/steer', { threadId, expectedTurnId: activeTurnId, input: [{ type: 'text', text: prompt, text_elements: [] }], clientUserMessageId: randomUUID() });
          return true;
        } catch {
          // native steer refusal changes no local queue
          return false;
        }
      },
      // interrupt one exact active turn without responding to its native question
      async cancel() {
        const retainedTarget = retainedControlTarget();
        // cancel requires one exact active turn
        if (!await ready() || !sameRetainedControlTarget(retainedTarget) || cancelling || retainedStockPendingIdle || threadId === undefined || !validNativeTurnId(activeTurnId) || working !== true) return undefined;
        cancelling = true;
        const cancelledTurnId = activeTurnId;
        // freeze only live unanswered dialogs of this exact interrupt attempt
        const affected = [...dialogs.values()].filter(dialog => dialog.identity.turnId === cancelledTurnId && !dialog.resolving && dialog.analytics !== undefined && !dialog.analytics.terminal);
        // defer an exact closure until the interrupt outcome is known
        for (const dialog of affected) dialog.analytics!.cancelling = true;
        try {
          await rpc.request('turn/interrupt', { threadId, turnId: cancelledTurnId });
          const closed = await new Promise<boolean>(resolve => {
            // retain the exact turn identity until both closure signals arrive
            cancelWaiter = { turnId: cancelledTurnId, resolve };
            settleCancel();
          });
          // interrupted turn and exact unanswered request closure are both required
          if (closed && turnOutcomes.get(cancelledTurnId) === 'interrupted') {
            // never infer cancellation from a requested or uncertain answer
            for (const dialog of affected) {
              const state = dialog.analytics!;
              // a matched owner resolution must have retired this precise request
              if (state.resolved && state.answering === 0 && !state.submitted) observeQuestionTerminal(dialog, 'question-cancelled');
            }
          }
          return closed ? [] : undefined;
        } catch {
          // permit a later explicit cancel retry
          cancelling = false;
          cancelWaiter = undefined;
          return undefined;
        } finally {
          // ambiguous but confirmed closures remain distinct from cancellation
          for (const dialog of affected) {
            delete dialog.analytics!.cancelling;
            observeQuestionTerminal(dialog, 'question-closed');
          }
        }
      },
      // aggregate native questions cannot be answered through the legacy one-field API
      async answer() { return false; },
      // delegate the complete exact response to the durable owner before any write
      async answerNative(questionId, supplied, operator = false) {
        const dialog = dialogs.get(questionId);
        // an absent, resolving, or unauthorised callback cannot write upstream
        if (ownerClosed || exited || !stockWorkflowCancelApproved || !stockAccountAuthenticated || dialog === undefined || !dialog.published || dialog.resolving || !operator || options.authorizeNativeAnswer === undefined) return false;
        const answers = nativeCodexAnswers(dialog.request, supplied);
        // partial or invalid answer sets never reach durable authority
        if (answers === undefined) return false;
        const approvalDecision = nativeCodexApprovalDecision(dialog.request, supplied);
        let submitted = false;
        // expose one exact one-shot protocol write only to the durable callback
        const submit = (): void => {
          // repeated callback submission cannot create another response attempt
          if (submitted) throw new Error('Codex native answer was already submitted');
          submitted = true;
          // remember attempted answer provenance without copying the answers
          if (dialog.analytics !== undefined) dialog.analytics.submitted = true;
          // approvals use only the reviewed one-shot decision response
          if (approvalDecision === undefined) rpc.respondToQuestion(dialog.request, { answers });
          else rpc.respondToApproval(dialog.request, { decision: approvalDecision === 'grant' ? 'accept' : approvalDecision === 'deny' ? 'decline' : 'cancel' });
        };
        // a durable resolution may arrive while the answer owner is still settling
        if (dialog.analytics !== undefined) dialog.analytics.answering += 1;
        try {
          const accepted = await options.authorizeNativeAnswer(dialog.identity, answers, submit, operator);
          // a rejected operation after a write attempt has an uncertain upstream outcome
          if (!accepted && submitted) {
            rpc.close();
            processFailed();
          }
          // only a confirmed operator answer to an explicit admitted question is a sample
          if (accepted && submitted && approvalDecision === undefined) observeQuestionTerminal(dialog, 'question-answered');
          return accepted;
        } catch {
          // an exception after a write attempt also makes this connection unusable
          if (submitted) {
            rpc.close();
            processFailed();
          }
          // authority failure creates no direct fallback write
          return false;
        } finally {
          // a racing resolution without accepted proof remains unknown
          if (dialog.analytics !== undefined) {
            dialog.analytics.answering -= 1;
            observeQuestionTerminal(dialog, 'question-closed');
          }
        }
      },
      // detach this RAC client while leaving the holder child and unanswered request alive
      close() {
        analyticsAttempt?.disconnect();
        analyticsAttempt = undefined;
        ownerClosed = true;
        finishReattach('Codex app-server reattach detached');
        // an unfinished fixture login can no longer read the same-holder account
        stockDeviceLogin?.fail('transport');
        stockSandboxProbe?.fail('transport');
        stockWorkflowCancel?.fail('transport');
        cancelWaiter?.resolve(false);
        cancelWaiter = undefined;
        nameWaiter?.resolve(false);
        nameWaiter = undefined;
        compactWaiter?.resolve(false);
        compactWaiter = undefined;
        detach();
      }
    };
  };
}

/** Reviewed app-server client; registration and admission are deliberately owned elsewhere. */
export const codexAgentClient: ProtocolClient = createCodexAgentClient();
