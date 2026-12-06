import { createHash, randomUUID } from 'node:crypto';
import type { PromptCommand } from '../adapters/types.js';
import { CodexLineClient, nativeCodexAnswers, nativeCodexApproval, nativeCodexApprovalDecision, nativeCodexInteractiveRequest, type CodexRpcId, type CodexRpcNotification, type CodexServerRequest, type NativeCodexAnswers, type NativeCodexInteractiveRequest } from './codex.js';
import { bounded, isObject, oneLine, summary, text, type AgentUsage, type ClientContext, type Json, type ModelInfo, type ModelSetting, type ProtocolClient, type StructuredEvent, type TranscriptItem, type TranscriptTool } from './structured.js';

const maxHistoryTurns = 2_048;
const maxHistoryItems = 20_000;
const maxCatalogPages = 8;
const maxCatalogModels = 800;
const maxCommands = 512;
const safeToken = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;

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
  threadSetName: boolean;
  threadCompactStart: boolean;
  threadSettingsUpdate: boolean;
  turnSteer: boolean;
};

/** Owner callbacks that fence durable answer submission and observe upstream resolution. */
export type CodexAgentClientOptions = {
  schema?: Partial<CodexAgentSchema>;
  nativeQuestionFeatureNames?: readonly string[];
  verifyNativeRuntime?: (initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>) => Promise<boolean>;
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
};

type CancelWaiter = { turnId: string; resolve: (closed: boolean) => void };

type HistoryResult = {
  items: TranscriptItem[];
  activePrompt: boolean;
  activeTurnId?: string;
  previewAnswer?: string;
};

type CodexNativeContext = NonNullable<ClientContext['nativeCodex']> & {
  nonce?: string;
  runtimeVersion?: string;
};

// leave optional methods disabled until the installed schema proof enables them
const defaultSchema: CodexAgentSchema = {
  modelList: false,
  skillsList: false,
  threadSetName: false,
  threadCompactStart: false,
  threadSettingsUpdate: false,
  turnSteer: false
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
function inputText(value: unknown): string {
  // retain only text input blocks in transcript prose
  if (!Array.isArray(value)) return '';
  return bounded(value.flatMap(item => isObject(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : []).join('\n'));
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
  const patch = bounded(changes.map(change => change.diff as string).join('\n'));
  const paths = changes.map(change => change.path as string);
  return {
    id: item.id,
    kind: 'tool',
    name: 'Edit',
    summary: oneLine(paths.length === 1 ? paths[0]! : `${paths.length} files`),
    state: toolState(item.status),
    ...(patch === '' ? {} : { diff: { path: paths.length === 1 ? paths[0]! : '', patch } })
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
  // reject ambiguous oversized or malformed history rather than truncate silently
  if (!Array.isArray(turnsValue) || turnsValue.length > maxHistoryTurns) throw new Error('Codex app-server history is invalid');
  const items: TranscriptItem[] = [];
  let activePrompt = false;
  let activeTurnId: string | undefined;
  let previewAnswer: string | undefined;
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
      const source = isObject(raw) ? raw : undefined;
      // retain only authoritative completed final-answer prose
      if (source?.type === 'agentMessage' && source.phase === 'final_answer' && typeof source.text === 'string' && source.text.trim() !== '') finalAnswer = bounded(source.text);
    }
    // one in-progress turn is the thread's active frontier
    if (turn.status === 'inProgress') {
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
  return { items, activePrompt, ...(activeTurnId === undefined ? {} : { activeTurnId }), ...(previewAnswer === undefined ? {} : { previewAnswer }) };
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
  return {
    id,
    name: typeof model.displayName === 'string' && model.displayName.trim() !== '' ? oneLine(model.displayName) : id,
    provider: typeof model.provider === 'string' && model.provider !== '' ? model.provider : 'openai',
    ...(typeof model.contextWindow === 'number' && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    efforts
  };
}

// map native token usage into the shared context meter without fabricating cost
function agentUsage(value: unknown): AgentUsage | undefined {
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
  return { ...defaultSchema, ...value };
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
      const trusted = hook.trustStatus === 'trusted' || hook.isManaged === true && hook.trustStatus === 'managed';
      // no trust bypass or modified/disabled hook can pass revalidation
      if (hook.enabled !== true || !trusted) return false;
    }
  }
  // at least one actual maintained hook must be loaded
  if (omxHooks === 0) return false;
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
  const schema = resolvedSchema(options.schema);
  const featureNames = new Set(options.nativeQuestionFeatureNames ?? ['default_mode_request_user_input']);
  // reject an empty or unsafe compatibility feature declaration
  if (featureNames.size === 0 || [...featureNames].some(name => !safeToken.test(name))) throw new Error('Codex native question feature schema is invalid');
  return (channel, emit, context) => {
    const nativeContext = context.nativeCodex as CodexNativeContext | undefined;
    let rpc!: CodexLineClient;
    let threadId = nativeContext?.resume;
    let currentModel = context.model;
    let currentName: string | undefined;
    let activeTurnId: string | undefined;
    let working: boolean | undefined = context.attached === undefined ? false : undefined;
    let starting = false;
    let cancelling = false;
    let selecting = false;
    let selectingThreadId: string | undefined;
    let reconciling = nativeContext?.resume !== undefined;
    let ownerClosed = false;
    let exited = false;
    let runtimeVersion: string | undefined;
    let cancelWaiter: CancelWaiter | undefined;
    let sequence = 0;
    let recoveryUnknownShown = false;
    const startedTurns = new Set<string>();
    const settledTurns = new Set<string>();
    const assistantText = new Map<string, string>();
    const reasoningText = new Map<string, string>();
    const tools = new Map<string, TranscriptTool>();
    const dialogs = new Map<string, NativeDialog>();
    const dialogByRequest = new Map<CodexRpcId, NativeDialog>();
    const replayChecks: Promise<void>[] = [];
    const replayedResolutions: CodexRpcId[] = [];
    const earlyUnsupported: CodexServerRequest[] = [];

    // emit process loss once without closing or answering a native question
    const processFailed = (lossRecorded = false): void => {
      // explicit client detach leaves the holder child running
      if (ownerClosed || exited) return;
      exited = true;
      // unresolved accepted writes become unknown when their exact child is lost
      if (!lossRecorded && options.onNativeLoss !== undefined) {
        for (const dialog of dialogs.values()) void Promise.resolve(options.onNativeLoss(dialog.identity, 'process-lost')).catch(() => undefined);
      }
      cancelWaiter?.resolve(false);
      cancelWaiter = undefined;
      emit({ type: 'exited' });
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

    // publish one turn start at most once
    const turnStarted = (id: string): void => {
      // duplicate start notifications replace no lifecycle state
      if (startedTurns.has(id) || settledTurns.has(id)) return;
      startedTurns.add(id);
      activeTurnId = id;
      working = true;
      emit({ type: 'turn', turn: { type: 'started' } });
    };

    // publish one terminal turn transition and preserve unresolved native input
    const turnCompleted = (turn: Json): void => {
      // require the exact active thread's known terminal turn
      if (typeof turn.id !== 'string' || settledTurns.has(turn.id)) return;
      const terminal = turn.status === 'completed' ? 'completed' : turn.status === 'interrupted' ? 'interrupted' : turn.status === 'failed' ? 'failed' : undefined;
      // ignore nonterminal turn snapshots
      if (terminal === undefined) return;
      settledTurns.add(turn.id);
      startedTurns.add(turn.id);
      // only the matching active turn retires current working state
      if (activeTurnId === turn.id) {
        activeTurnId = undefined;
        working = false;
        cancelling = false;
      }
      const message = assistantText.get(turn.id) ?? '';
      emit({ type: 'transcript', item: { id: `${turn.id}:settled`, kind: 'settled', outcome: terminal === 'completed' ? 'done' : terminal === 'interrupted' ? 'cancelled' : 'failed' } });
      emit({ type: 'turn', turn: terminal === 'completed' ? { type: 'settled', message } : terminal === 'interrupted' ? { type: 'aborted' } : { type: 'failed' }, ...(terminal === 'completed' && message.trim() !== '' ? { previewAnswer: message } : {}) });
      settleCancel();
    };

    // publish the exact native aggregate without any expiry or dismissal path
    const publishNativeQuestion = (dialog: NativeDialog): void => {
      // publish a replayed identity only after owner reconciliation accepts it
      if (dialog.published || dialog.recoveryUnknown === true) return;
      dialog.published = true;
      const first = dialog.native.questions[0]!;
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

    // retain one exact native request and reconcile replays before republishing it
    const openNativeQuestion = (request: CodexServerRequest): void => {
      const native = nativeCodexInteractiveRequest(request);
      const questionId = codexQuestionId(request);
      // an invalid native request cannot be answered or hidden
      if (native === undefined || questionId === undefined) throw new Error('Codex app-server native question is invalid');
      const expectedThreadId = selecting ? selectingThreadId : threadId;
      // no question may precede selection of its exact thread
      if (expectedThreadId === undefined || native.threadId !== expectedThreadId) throw new Error('Codex app-server native question changed thread');
      // a live question cannot replace another active turn identity
      if (!reconciling && activeTurnId !== undefined && native.turnId !== activeTurnId) throw new Error('Codex app-server native question changed turn');
      // one turn cannot expose multiple unrelated pending request identities
      if (dialogs.size > 0) throw new Error('Codex app-server native question state is ambiguous');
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
      activeTurnId = native.turnId;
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

    // close a question only after its exact upstream resolution and durable callback
    const resolveNativeQuestion = async (notification: CodexRpcNotification): Promise<void> => {
      const params = isObject(notification.params) ? notification.params : undefined;
      const dialog = params === undefined ? undefined : dialogByRequest.get(params.requestId as CodexRpcId);
      // unrelated or malformed resolution notifications cannot close local input
      if (dialog === undefined || params?.threadId !== dialog.identity.threadId || dialog.resolving) return;
      dialog.resolving = true;
      try {
        await options.onNativeResolution?.(dialog.identity);
      } catch {
        dialog.resolving = false;
        // persist ambiguity before detaching this unusable connection
        try { await options.onNativeLoss?.(dialog.identity, 'resolution-callback-failed'); } catch {
          // loss persistence failure cannot restore answer authority
        }
        rpc.close();
        processFailed(true);
        return;
      }
      const published = dialog.published;
      dialogs.delete(dialog.identity.questionId);
      dialogByRequest.delete(dialog.identity.requestId);
      // exact native resolution retires an unknown recovery warning
      if (dialog.recoveryUnknown === true) clearRecoveryUnknown();
      // close only an aggregate that this connection actually published
      if (published) emit({ type: 'question-closed', id: dialog.identity.questionId });
      settleCancel();
    };

    // publish one authoritative item snapshot or replacement
    const itemEvent = (value: unknown): void => {
      const item = codexTranscriptItem(value);
      // ignore only native item kinds this schema does not map
      if (item === undefined) return;
      // retain final assistant prose for terminal turn settlement
      if (item.kind === 'message' && item.role === 'assistant' && activeTurnId !== undefined) assistantText.set(activeTurnId, item.text);
      // retain tool records so bounded output deltas replace the same item
      if (item.kind === 'tool') tools.set(item.id, item);
      emit({ type: 'transcript', item });
    };

    // consume one notification only when its exact schema and thread binding are known
    const notification = (notice: CodexRpcNotification): void => {
      const params = isObject(notice.params) ? notice.params : undefined;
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
          void Promise.resolve(options.onNativeResolutionRequest(params.threadId as string, requestId)).then(matched => {
            // unrelated resolution ids leave recovery state unchanged
            if (matched) clearRecoveryUnknown();
          }).catch(() => {
            // durable resolution failure makes this connection unusable without widening answer authority
            rpc.close();
            processFailed(true);
          });
          return;
        }
        void resolveNativeQuestion(notice);
        return;
      }
      // ignore notifications from another loaded app-server thread
      if (typeof params?.threadId === 'string' && threadId !== undefined && params.threadId !== threadId) return;
      // route only installed notification shapes
      switch (notice.method) {
        case 'turn/started': {
          const turn = isObject(params?.turn) ? params.turn : undefined;
          // require one native turn id
          if (typeof turn?.id === 'string') turnStarted(turn.id);
          return;
        }
        case 'turn/completed': {
          const turn = isObject(params?.turn) ? params.turn : undefined;
          // reject no state for malformed completion snapshots
          if (turn !== undefined) turnCompleted(turn);
          return;
        }
        case 'item/started':
        case 'item/completed':
          itemEvent(params?.item);
          return;
        case 'item/agentMessage/delta': {
          // append only one exact item's bounded text delta
          if (typeof params?.itemId !== 'string' || typeof params.delta !== 'string') return;
          const value = bounded(`${assistantText.get(params.itemId) ?? ''}${params.delta}`);
          assistantText.set(params.itemId, value);
          // mirror the current turn's latest assistant frontier
          if (activeTurnId !== undefined) assistantText.set(activeTurnId, value);
          emit({ type: 'transcript', item: { id: params.itemId, kind: 'message', role: 'assistant', text: value } });
          return;
        }
        case 'item/reasoning/summaryTextDelta':
        case 'item/reasoning/textDelta': {
          // append only one exact item's bounded reasoning delta
          if (typeof params?.itemId !== 'string' || typeof params.delta !== 'string') return;
          const value = bounded(`${reasoningText.get(params.itemId) ?? ''}${params.delta}`);
          reasoningText.set(params.itemId, value);
          emit({ type: 'transcript', item: { id: params.itemId, kind: 'thinking', text: value, live: true } });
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
          emit({ type: 'transcript', item: next });
          return;
        }
        case 'thread/tokenUsage/updated': {
          const usage = agentUsage(params?.tokenUsage);
          // publish usage only from a complete native counter
          if (usage !== undefined) emit({ type: 'usage', usage });
          return;
        }
        case 'thread/name/updated':
          // publish only the current thread's bounded native name
          if (typeof params?.threadName === 'string') {
            currentName = bounded(params.threadName);
            // bind the name to a selected conversation
            if (threadId !== undefined) emit({ type: 'conversation', id: threadId, name: currentName });
          }
          return;
        case 'thread/status/changed': {
          const status = isObject(params?.status) ? params.status : undefined;
          // status never closes unresolved native input
          if (status?.type === 'idle' && dialogs.size === 0) working = false;
          // active status restores busy state
          if (status?.type === 'active') working = true;
          return;
        }
        case 'warning':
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
      // exact native input and installed one-shot approvals are the only accepted callbacks
      if (request.method === 'item/tool/requestUserInput' || nativeCodexApproval(request) !== undefined) {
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

    rpc = new CodexLineClient(channel, { request: serverRequest, notification, failed: () => processFailed() });
    // refuse each synchronously replayed unsupported callback after assignment
    for (const request of earlyUnsupported) rpc.refuse(request);

    // emit one validated thread snapshot and its authoritative history
    const observeThread = (snapshot: ThreadSnapshot): void => {
      const changedThread = threadId !== undefined && threadId !== snapshot.id;
      // retire only local display caches when selecting another exact thread
      if (changedThread) {
        startedTurns.clear();
        settledTurns.clear();
        assistantText.clear();
        reasoningText.clear();
        tools.clear();
      }
      threadId = snapshot.id;
      currentName = snapshot.name;
      const history = codexHistory(snapshot.turns);
      activeTurnId = history.activeTurnId;
      working = history.activePrompt || snapshot.status === 'active';
      emit({ type: 'conversation', id: snapshot.id, ...(snapshot.name === undefined ? {} : { name: snapshot.name }) });
      emit({ type: 'history', conversationId: snapshot.id, items: history.items, ...(history.previewAnswer === undefined ? {} : { previewAnswer: history.previewAnswer }), ...(history.activePrompt ? { activePrompt: true } : {}) });
      // publish the model only when the native response names it
      if (snapshot.model !== undefined) {
        currentModel = { model: snapshot.model, ...(snapshot.effort === undefined ? {} : { effort: snapshot.effort }) };
        emit({ type: 'model', current: currentModel });
      }
      // restore one active turn frontier after history hydration
      if (history.activeTurnId !== undefined) turnStarted(history.activeTurnId);
    };

    // start or resume one exact thread and validate pending input reconciliation
    const selectThread = async (resume?: string): Promise<boolean> => {
      const resumed = resume !== undefined;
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
        const result = resume === undefined
          ? await rpc.request('thread/start', {
            cwd: context.cwd,
            ...(context.model?.model === undefined ? {} : { model: context.model.model }),
            ...(nativeContext?.approvalPolicy === undefined ? {} : { approvalPolicy: nativeContext.approvalPolicy }),
            ...(nativeContext?.sandbox === undefined ? {} : { sandbox: nativeContext.sandbox })
          })
          : await rpc.request('thread/resume', {
            threadId: resume,
            // only a new admitted child may apply selected launch settings
            ...(context.attached !== undefined || context.model?.model === undefined ? {} : { model: context.model.model }),
            ...(context.attached !== undefined || nativeContext?.approvalPolicy === undefined ? {} : { approvalPolicy: nativeContext.approvalPolicy }),
            ...(context.attached !== undefined || nativeContext?.sandbox === undefined ? {} : { sandbox: nativeContext.sandbox })
          });
        const snapshot = threadSnapshot(result);
        // never accept a start or resume response without the requested identity
        if (snapshot === undefined || resume !== undefined && snapshot.id !== resume) throw new Error('Codex app-server thread response is invalid');
        // complete every replay authority check before state becomes visible
        await Promise.all(replayChecks);
        // every resume must reconcile waiting state with exactly one replayed request
        if (resumed) {
          // missing native status cannot prove that no input is hidden
          if (snapshot.status === undefined) throw new Error('Codex app-server resume status is unavailable');
          const waitingFlags = snapshot.activeFlags.filter(flag => flag === 'waitingOnUserInput' || flag === 'waitingOnApproval');
          const waiting = snapshot.status === 'active' && waitingFlags.length === 1;
          // missing, hidden, or unsolicited replay is an unsafe reconciliation
          if (waiting !== (dialogs.size === 1)) throw new Error('Codex app-server pending question could not be reconciled');
          const active = codexHistory(snapshot.turns).activeTurnId;
          const dialog = dialogs.values().next().value as NativeDialog | undefined;
          // a waiting request must belong to the exact active turn restored by history
          if (waiting && (dialog === undefined || active !== dialog.identity.turnId)) throw new Error('Codex app-server pending question changed turn');
          const expectedFlag = dialog === undefined || !('approval' in dialog.native) ? 'waitingOnUserInput' : 'waitingOnApproval';
          // question and approval callbacks cannot satisfy one another's resume status
          if (waiting && waitingFlags[0] !== expectedFlag) throw new Error('Codex app-server pending question kind changed');
          const recovery = await options.onNativeResume?.(snapshot.id, dialog?.identity, replayedResolutions);
          // exact pending answers are either new/unanswered or explicitly unknown
          if (waiting && recovery !== undefined) {
            if (recovery === 'unknown') publishRecoveryUnknown(dialog!);
            else if (recovery !== 'unanswered') throw new Error('Codex app-server native answer resume conflicted');
          }
          // an absent request without exact resolution remains visibly unknown
          if (!waiting && recovery === 'unknown') publishRecoveryUnknown();
          else if (!waiting && recovery !== undefined && recovery !== 'none') throw new Error('Codex app-server native answer resume conflicted');
        }
        observeThread(snapshot);
        // publish accepted replays only after authority, status, history, and thread agree
        if (resumed) {
          // restore each reconciled aggregate after its conversation history
          for (const dialog of dialogs.values()) publishNativeQuestion(dialog);
        }
        return true;
      } finally {
        // later live questions are ordinary requests rather than resume replay
        if (resumed) reconciling = false;
        selecting = false;
        selectingThreadId = undefined;
      }
    };

    // revalidate effective native input and OMX identity on this exact fresh process
    const validateRuntime = async (): Promise<void> => {
      const features = await rpc.request('experimentalFeature/list', {});
      // configuration drift that disabled native input blocks this child
      if (!nativeQuestionFeatureEnabled(features, featureNames)) throw new Error('Codex native questions are not enabled');
      // Codex requires no OMX plugin identity
      if (nativeContext?.kind !== 'omx') return;
      const [hooks, skills] = await Promise.all([
        rpc.request('hooks/list', { cwds: [context.cwd] }),
        rpc.request('skills/list', { cwds: [context.cwd], forceReload: true })
      ]);
      // missing or untrusted maintained runtime state blocks structured OMX
      if (!omxRuntimeReady(hooks, skills, context.cwd)) throw new Error('OMX native runtime could not be revalidated');
    };

    // perform the handshake only for a new child connection, never holder reattach
    const bootstrap = (async (): Promise<void> => {
      // managed Codex clients require one explicit native context
      if (nativeContext === undefined) throw new Error('Codex app-server context is unavailable');
      // only a fresh connection performs initialization
      if (context.attached === undefined) {
        const initialized = await rpc.request('initialize', { clientInfo: { name: 'remote-agent-console', title: 'Remote Agent Console', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
        // accept only one object response before sending the initialization notification
        if (!isObject(initialized)) throw new Error('Codex app-server initialization is invalid');
        const observedVersion = initializedVersion(initialized);
        // conflicting admission and live metadata cannot establish one runtime identity
        if (observedVersion !== undefined && nativeContext.runtimeVersion !== undefined && observedVersion !== nativeContext.runtimeVersion) throw new Error('Codex app-server runtime version changed');
        runtimeVersion = observedVersion ?? nativeContext.runtimeVersion;
        // a new managed child requires both launch nonce and observed runtime metadata
        if (nativeContext.nonce === undefined || nativeContext.nonce === '' || runtimeVersion === undefined) throw new Error('Codex app-server launch report metadata is unavailable');
        rpc.notify('initialized');
        // verify the fully spawned runtime before any thread can be started or resumed
        if (options.verifyNativeRuntime !== undefined && !await options.verifyNativeRuntime(initialized, (method, params) => rpc.request(method, params))) throw new Error('Codex app-server runtime verification failed');
        await validateRuntime();
      } else if (nativeContext.resume === undefined) {
        // reattach requires an exact stored thread
        throw new Error('Codex app-server reattach lacks an exact thread');
      }
      await selectThread(nativeContext.resume);
      // report only after the new child established its exact native thread
      if (context.attached === undefined) emit({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: runtimeVersion!, nonce: nativeContext.nonce! } });
    })().catch(error => {
      // bootstrap failure detaches and reports the unusable process connection
      if (!ownerClosed) {
        rpc.close();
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
        return !ownerClosed && !exited && threadId !== undefined;
      } catch {
        // hide protocol details from ordinary operations
        return false;
      }
    };

    // require a fully idle selected thread for between-turn operations
    const idle = (): boolean => working === false && !starting && !cancelling && !selecting && dialogs.size === 0 && activeTurnId === undefined;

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

    // list enabled typed skills and service-tier slash commands only when proved
    const commands = async (): Promise<PromptCommand[]> => {
      // no schema proof means no advertised prompt commands
      if (!schema.skillsList || !await ready()) return [];
      const [skillsValue, modelsValue] = await Promise.all([
        rpc.request('skills/list', { cwds: [context.cwd], forceReload: false }),
        schema.modelList ? rpc.request('model/list', { limit: 100 }) : Promise.resolve(undefined)
      ]);
      const commands = new Map<string, PromptCommand>();
      const skills = isObject(skillsValue) && Array.isArray(skillsValue.data) ? skillsValue.data : [];
      // collect enabled skills from the exact current cwd entry
      for (const rawEntry of skills) {
        const entry = isObject(rawEntry) ? rawEntry : undefined;
        // ignore unrelated or malformed workspace entries
        if (entry === undefined || entry.cwd !== context.cwd || !Array.isArray(entry.skills)) continue;
        // retain bounded enabled skill commands
        for (const rawSkill of entry.skills) {
          const skill = isObject(rawSkill) ? rawSkill : undefined;
          // a disabled or unsafe skill is not offered as a command
          if (skill?.enabled !== true || typeof skill.name !== 'string' || !safeToken.test(skill.name)) continue;
          commands.set(`$${skill.name}`, { name: `$${skill.name}`, ...(typeof skill.description === 'string' && skill.description.trim() !== '' ? { description: oneLine(skill.description) } : {}) });
        }
      }
      const nativeModels = isObject(modelsValue) && Array.isArray(modelsValue.data) ? modelsValue.data : [];
      // collect bounded native service-tier commands
      for (const rawModel of nativeModels) {
        const model = isObject(rawModel) ? rawModel : undefined;
        // ignore models without an explicit tier catalog
        if (!Array.isArray(model?.serviceTiers)) continue;
        // retain one safe slash command per tier
        for (const rawTier of model.serviceTiers) {
          const tier = isObject(rawTier) ? rawTier : undefined;
          const name = typeof tier?.name === 'string' ? `/${tier.name.trim().toLowerCase()}` : '';
          // ignore unsafe or duplicate dynamic command names
          if (tier === undefined || !/^\/[a-z0-9][a-z0-9-]{0,127}$/u.test(name)) continue;
          commands.set(name, { name, ...(typeof tier.description === 'string' && tier.description.trim() !== '' ? { description: oneLine(tier.description) } : {}) });
        }
      }
      return [...commands.values()].slice(0, maxCommands).sort((left, right) => left.name.localeCompare(right.name));
    };

    return {
      // deliver one text prompt as a new native turn
      async deliver(prompt) {
        // refuse delivery without one idle selected thread
        if (!await ready() || !idle() || threadId === undefined) return working === true || starting ? 'busy' : 'refused';
        starting = true;
        try {
          const result = await rpc.request('turn/start', { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }], clientUserMessageId: randomUUID(), ...(currentModel?.effort === undefined ? {} : { effort: currentModel.effort }) });
          const turn = isObject(result) && isObject(result.turn) ? result.turn : undefined;
          // require the exact native turn start response
          if (typeof turn?.id !== 'string') return 'refused';
          turnStarted(turn.id);
          return 'started';
        } catch {
          // native refusal starts no turn
          return 'refused';
        } finally {
          starting = false;
        }
      },
      // start a fresh thread only between turns
      async newConversation() {
        // thread creation cannot race active work
        if (!await ready() || !idle()) return false;
        try { return await selectThread(); } catch {
          // a rejected start keeps the current thread
          return false;
        }
      },
      // resume one exact stored thread only between turns
      async switchConversation(reference) {
        // thread switching cannot race active work
        if (!await ready() || !idle()) return false;
        try { return await selectThread(reference); } catch {
          // a failed resume leaves native subscription state uncertain
          rpc.close();
          processFailed();
          return false;
        }
      },
      // set the current native thread name only when the proved method exists
      async renameConversation(name) {
        // missing proof or active work refuses rename
        if (!schema.threadSetName || !await ready() || !idle() || threadId === undefined) return false;
        try {
          await rpc.request('thread/name/set', { threadId, name });
          currentName = name;
          emit({ type: 'conversation', id: threadId, name });
          return true;
        } catch {
          // preserve the prior observed name
          return false;
        }
      },
      // request native compaction without pretending custom instructions were accepted
      async compact(request) {
        // missing proof or active work refuses compaction
        if (!schema.threadCompactStart || !await ready() || !idle() || threadId === undefined) return 'Native compaction is unavailable.';
        // native compaction accepts no custom summary contract
        if (request.instructions?.trim() || request.state !== undefined) return 'Codex cannot apply custom compaction instructions through this protocol.';
        try {
          await rpc.request('thread/compact/start', { threadId });
          return undefined;
        } catch {
          // report native compaction refusal truthfully
          return 'Codex did not compact the conversation.';
        }
      },
      models,
      // update future turns only through the proved native settings method
      async setModel(setting: ModelSetting) {
        // missing proof or active work refuses model changes
        if (!schema.threadSettingsUpdate || !await ready() || !idle() || threadId === undefined) return false;
        try {
          await rpc.request('thread/settings/update', { threadId, model: setting.model, ...(setting.effort === undefined ? {} : { effort: setting.effort }) });
          currentModel = setting;
          emit({ type: 'model', current: setting });
          return true;
        } catch {
          // preserve the prior observed model
          return false;
        }
      },
      ...(schema.skillsList ? { commands } : {}),
      // steer only the exact active turn advertised by the proved schema
      async steer(prompt) {
        // absent method proof refuses steering
        if (!schema.turnSteer || !await ready()) return false;
        // an idle thread starts a normal turn instead
        if (working !== true || activeTurnId === undefined || threadId === undefined || dialogs.size > 0) return await this.deliver(prompt) === 'started';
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
        // cancel requires one exact active turn
        if (!await ready() || cancelling || threadId === undefined || activeTurnId === undefined || working !== true) return undefined;
        cancelling = true;
        const cancelledTurnId = activeTurnId;
        try {
          await rpc.request('turn/interrupt', { threadId, turnId: cancelledTurnId });
          const closed = await new Promise<boolean>(resolve => {
            // retain the exact turn identity until both closure signals arrive
            cancelWaiter = { turnId: cancelledTurnId, resolve };
            settleCancel();
          });
          return closed ? [] : undefined;
        } catch {
          // permit a later explicit cancel retry
          cancelling = false;
          cancelWaiter = undefined;
          return undefined;
        }
      },
      // aggregate native questions cannot be answered through the legacy one-field API
      async answer() { return false; },
      // delegate the complete exact response to the durable owner before any write
      async answerNative(questionId, supplied, operator = false) {
        const dialog = dialogs.get(questionId);
        // an absent, resolving, or unauthorised callback cannot write upstream
        if (dialog === undefined || dialog.resolving || !operator || options.authorizeNativeAnswer === undefined) return false;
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
          // approvals use only the reviewed one-shot decision response
          if (approvalDecision === undefined) rpc.respondToQuestion(dialog.request, { answers });
          else rpc.respondToApproval(dialog.request, { decision: approvalDecision === 'grant' ? 'accept' : approvalDecision === 'deny' ? 'decline' : 'cancel' });
        };
        try {
          const accepted = await options.authorizeNativeAnswer(dialog.identity, answers, submit, operator);
          // a rejected operation after a write attempt has an uncertain upstream outcome
          if (!accepted && submitted) {
            rpc.close();
            processFailed();
          }
          return accepted;
        } catch {
          // an exception after a write attempt also makes this connection unusable
          if (submitted) {
            rpc.close();
            processFailed();
          }
          // authority failure creates no direct fallback write
          return false;
        }
      },
      // detach this RAC client while leaving the holder child and unanswered request alive
      close() {
        ownerClosed = true;
        cancelWaiter?.resolve(false);
        cancelWaiter = undefined;
        rpc.close();
      }
    };
  };
}

/** Reviewed app-server client; registration and admission are deliberately owned elsewhere. */
export const codexAgentClient: ProtocolClient = createCodexAgentClient();
