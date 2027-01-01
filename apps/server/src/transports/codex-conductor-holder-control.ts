import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { nativeCodexAnswers, nativeCodexQuestion, parseCodexRpcLine, type CodexRpcId, type CodexRpcNotification, type CodexRpcResponse, type CodexServerRequest, type NativeCodexAnswers } from './codex.js';
import { codexConductorContextSource, codexConductorRefreshApplied, codexConductorRefreshRequest } from './codex-conductor-context.js';
import { isObject } from './structured.js';
import { codexConductorSidecarFrame, codexConductorSidecarMutation, matchesCodexConductorSidecarSettlement,
  type CodexConductorSidecarActorSource, type CodexConductorSidecarDispatch, type CodexConductorSidecarFrame,
  type CodexConductorSidecarSettlement } from './codex-conductor-sidecar-control.js';

const controlDomain = 'rac-codex-conductor-controller/v1';
const maxPending = 32;
const maxTurnToolIds = 4096;
const maxChallenges = 8;
const maxLineBytes = 4 * 1024 * 1024;
// keep one checked json tool envelope within the same bound on both peers
export const codexConductorToolResultBytes = 2 * 1024 * 1024;
const observerMetadata = new Set(['thread/loaded/list', 'thread/read', 'thread/turns/list', 'thread/contextRefresh/readback']);
const toolCall = 'item/tool/call';
const userQuestion = 'item/tool/requestUserInput';
const resolved = 'serverRequest/resolved';
const boundedIdentity = /^[a-zA-Z0-9_.:-]{1,160}$/u;
const generationPattern = /^[a-zA-Z0-9_.:-]{1,128}$/u;
const noncePattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u;
const macPattern = /^[a-f\d]{64}$/u;

export type CodexConductorChallenge = Readonly<{
  holderId: string;
  generation: string;
  controllerNonce: string;
  challengeId: string;
  epoch: number;
  after: number;
}>;
export type CodexConductorLease = Readonly<{ epoch: number }>;
export type CodexConductorReplayFrame = Readonly<{ sequence: number; line: string }>;
export type CodexConductorCatchup = Readonly<{ cut: number; replay: readonly CodexConductorReplayFrame[] }>;
export type CodexConductorAttachment = CodexConductorCatchup & Readonly<{ lease: CodexConductorLease }>;
declare const settlementBrand: unique symbol;
declare const settlementSourceBrand: unique symbol;
declare const admissionProofBrand: unique symbol;
declare const sidecarAdmissionBrand: unique symbol;
declare const nativeIdleBrand: unique symbol;
export type CodexConductorNativeSettlement = Readonly<{ [settlementBrand]: never }>;
export type CodexConductorNativeSettlementSource = Readonly<{ [settlementSourceBrand]: never }>;
export type CodexConductorControlAdmission = Readonly<{ [admissionProofBrand]: never }>;
export type CodexConductorSidecarAdmission = Readonly<{ [sidecarAdmissionBrand]: never }>;
export type CodexConductorNativeIdle = Readonly<{ [nativeIdleBrand]: never }>;
export type CodexConductorSidecarAdmissionProjection = Readonly<{
  holderId: string; generation: string; lease: Readonly<{epoch: number; cut: number}>;
  frame: CodexConductorSidecarFrame; current(): boolean;
}>;
export type CodexConductorSidecarMainRead = Readonly<{ method: string; epoch: number; sequence: number; requestSha256: string;
  resultSha256: string; params: Readonly<Record<string, unknown>>; result: unknown }>;
export type CodexConductorSidecarMainSnapshot = Readonly<{ threadId: string; frontier: number; terminalTurnId?: string;
  reads: readonly CodexConductorSidecarMainRead[] }>;
export type CodexConductorSidecarMainHold = Readonly<{
  current(): boolean;
  allowContinuation(proof: CodexConductorSidecarSettlement, continuation: Readonly<{ id: string; lineSha256: string }>): boolean;
  releaseNoEffect(proof: CodexConductorSidecarSettlement): boolean;
  releaseCompleted(): boolean;
}>;
export type CodexConductorSidecarMain = Readonly<{ snapshot: CodexConductorSidecarMainSnapshot; current(): boolean;
  hold(source: CodexConductorSidecarActorSource, dispatch: CodexConductorSidecarDispatch): CodexConductorSidecarMainHold | undefined }>;
export type CodexConductorSidecarControlClaim = Readonly<{ proof: CodexConductorSidecarAdmission; main?: CodexConductorSidecarMain;
  current(): boolean; finish(): void }>;
const sidecarAdmissions = new WeakMap<CodexConductorSidecarAdmission, Readonly<{
  source: CodexConductorNativeSettlementSource; projection: CodexConductorSidecarAdmissionProjection;
}>>();

// only the retained Control which observed this active socket can authorize its exact one-use sidecar frame
export function takeCodexConductorSidecarAdmission(source: CodexConductorNativeSettlementSource,
  proof: CodexConductorSidecarAdmission): CodexConductorSidecarAdmissionProjection | undefined {
  const record = sidecarAdmissions.get(proof);
  if (record?.source !== source || !record.projection.current()) return undefined;
  sidecarAdmissions.delete(proof);
  return record.projection;
}
export type CodexConductorNativeSettlementProjection = Readonly<{
  holderId: string; generation: string; lease: Readonly<{ epoch: number; cut: number }>;
  frame: Readonly<{ method: string | null; id: string | number; lineSha256: string }>;
  nativeFrame: number; kind: 'rpc-result' | 'rpc-no-effect-error' | 'question-resolved' | 'tool-resolved' | 'refresh-applied' | 'compact-completed'; callbackHigh?: number;
}>;
type Outbound = Pick<CodexConductorNativeSettlementProjection, 'lease' | 'frame'>;
export type CodexConductorControlAdmissionProjection = Readonly<{
  holderId: string; generation: string; lease: Outbound['lease'];
  kind: 'observe' | 'activate' | 'confirm-effects' | 'detach' | 'observer-read'; frame?: Outbound['frame']; threadId?: string;
  current(): boolean;
}>;
const admissions = new WeakMap<CodexConductorControlAdmission, Readonly<{
  source: CodexConductorNativeSettlementSource; projection: CodexConductorControlAdmissionProjection;
}>>();

// consume a local proof once and only from its actual retained control
export function takeCodexConductorControlAdmission(source: CodexConductorNativeSettlementSource, proof: CodexConductorControlAdmission,
  kind: CodexConductorControlAdmissionProjection['kind']): CodexConductorControlAdmissionProjection | undefined {
  const record = admissions.get(proof);
  // untrusted values and proofs from the wrong lifecycle phase never grant access
  if (record?.source !== source || record.projection.kind !== kind || !record.projection.current()) return undefined;
  admissions.delete(proof);
  return record.projection;
}
const nativeSettlements = new WeakMap<CodexConductorNativeSettlement, Readonly<{
  source: CodexConductorNativeSettlementSource; projection: CodexConductorNativeSettlementProjection;
}>>();
const nativeIdle = new WeakMap<CodexConductorNativeIdle, Readonly<{
  source: CodexConductorNativeSettlementSource; threadId: string; frontier: number; current(): boolean
}>>();

// take idle evidence only from the exact retained native control
export function readCodexConductorNativeIdle(source: CodexConductorNativeSettlementSource | undefined, proof: CodexConductorNativeIdle):
  Readonly<{ threadId: string; frontier: number }> | undefined {
  const row = nativeIdle.get(proof);
  return row !== undefined && row.source === source && row.current() ? { threadId: row.threadId, frontier: row.frontier } : undefined;
}

// only the exact retained control source can consume this one-use native observation
export function takeCodexConductorNativeSettlement(source: CodexConductorNativeSettlementSource, proof: CodexConductorNativeSettlement): CodexConductorNativeSettlementProjection | undefined {
  const record = nativeSettlements.get(proof);
  // serialized, forged and other-holder proofs have no native correlation
  if (record === undefined || record.source !== source) return undefined;
  nativeSettlements.delete(proof);
  return record.projection;
}

export type CodexConductorQuestionProjection = Readonly<{ frame: number; cut: number }>;
export type CodexConductorCallbackClaim = Readonly<{ request: CodexServerRequest }>;
type CallbackKind = 'tool' | 'question' | 'refresh';
type SelectionMethod = 'thread/start' | 'thread/resume';
type ExecutionMethod = 'turn/start' | 'thread/compact/start';
type Candidate = { connection: symbol; challenge: CodexConductorChallenge };
type Controller = {
  connection: symbol; lease: CodexConductorLease; active: boolean; cut: number;
  offered: number; acknowledged: number; requestSequence: number; sidecarSequence: number; sidecarPending?: symbol
};
type HelperHold = { writer: Controller; frame: CodexConductorSidecarFrame; source: CodexConductorSidecarActorSource;
  dispatch: CodexConductorSidecarDispatch; continuation?: Readonly<{ id: string; lineSha256: string }>;
  stage: 'waiting' | 'ready' | 'compacting' | 'complete' };
type Execution = { method: ExecutionMethod; turnId?: string; acknowledged: boolean; terminal: boolean;
  outbound?: Outbound; compacted?: true; applied?: true; outcome?: string; toolIds?: Set<string> };
type Callback = {
  kind: CallbackKind; request: CodexServerRequest; sequence: number;
  attempted: boolean; claim?: CodexConductorCallbackClaim; generation?: string; outbound?: Outbound; toolReplySuccess?: boolean
};
type Options = Readonly<{
  holderId: string;
  generation: string;
  key: Buffer;
  selection: { method: SelectionMethod; params: Record<string, unknown> };
  /** exact staged restoration for the productive cold path */
  coldRestore?: Readonly<{ generation: string; checkpointSha256: string | null }>;
  toolCatalog: readonly Readonly<{ name: string; namespace?: string }>[];
  replayFrames?: number;
  replayBytes?: number;
}>;
type Write = (line: string, observerRead?: CodexConductorControlAdmission) => undefined;

// bound identity fields without treating them as grants
function identity(value: unknown): value is string {
  return typeof value === 'string' && boundedIdentity.test(value);
}

// keep opaque values bounded without coercion
function text(value: unknown, bytes: number): value is string {
  return typeof value === 'string' && value.length <= bytes && Buffer.byteLength(value) <= bytes;
}

// compare only plain JSON wire objects and explicit keys
function keys(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return isObject(value) && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

// prevent returned native objects from mutating a claim
function freezeJson<T>(value: T): T {
  // only parsed JSON objects and arrays enter here
  if (value !== null && typeof value === 'object') {
    // freeze nested wire identities before handing them out
    for (const nested of Object.values(value)) freezeJson(nested);
    Object.freeze(value);
  }
  return value;
}

// check auth fields before computing an unambiguous domain-bound transcript
export function codexConductorControllerMac(key: Buffer, challenge: CodexConductorChallenge): string {
  // keys live in trusted peers only and challenge fields are not secrets
  if (!Buffer.isBuffer(key) || key.length !== 32 || !identity(challenge.holderId) || !identity(challenge.generation)
    || typeof challenge.controllerNonce !== 'string' || !noncePattern.test(challenge.controllerNonce)
    || typeof challenge.challengeId !== 'string' || !noncePattern.test(challenge.challengeId)
    || !Number.isSafeInteger(challenge.epoch) || challenge.epoch < 1 || !cursor(challenge.after)) {
    throw new Error('invalid Conductor controller challenge');
  }
  return createHmac('sha256', key).update(JSON.stringify([
    controlDomain, challenge.holderId, challenge.generation, challenge.controllerNonce,
    challenge.challengeId, challenge.epoch, challenge.after
  ])).digest('hex');
}

// client requests are independent of native callback ids and prior controller epochs
export function codexConductorRequestId(lease: CodexConductorLease, sequence: number): string {
  // never encode an ambiguous or overflowing sequence
  if (!Number.isSafeInteger(sequence) || sequence < 1 || !Number.isSafeInteger(lease.epoch) || lease.epoch < 1) {
    throw new Error('invalid Conductor request sequence');
  }
  return `rac-conductor-${lease.epoch}-${sequence}`;
}

// replay cursors are numeric holder-local positions
function cursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// parse one complete line, never a batch or injected second frame
function decode(line: string, maxBytes = maxLineBytes) {
  // bound trusted and untrusted frames before parsing
  if (!text(line, maxBytes) || line.includes('\n') || line.includes('\r')) throw new Error('invalid Conductor frame');
  return parseCodexRpcLine(line);
}

// allow only the reviewed client handshake, including lifecycle notifications
function initialize(params: unknown): boolean {
  return keys(params, ['clientInfo', 'capabilities'])
    && keys(params.clientInfo, ['name', 'version'], ['title'])
    && identity(params.clientInfo.name) && identity(params.clientInfo.version)
    && (params.clientInfo.title === undefined || text(params.clientInfo.title, 128))
    && keys(params.capabilities, ['experimentalApi']) && params.capabilities.experimentalApi === true;
}

// allow only bounded pages over the already selected conversation or provider
function page(params: Record<string, unknown>): boolean {
  return (params.cursor === undefined || text(params.cursor, 4096))
    && (params.limit === undefined || cursor(params.limit) && params.limit > 0 && params.limit <= 100);
}

// restrict inactive observers to retained conversation data before validating parameters
function readAllowed(method: string, params: unknown, threadId: string | undefined, active: boolean): boolean {
  // account, catalog and config reads can contact providers or reload active policy
  if (!active && !observerMetadata.has(method)) return false;
  const value = params === undefined ? {} : params;
  switch (method) {
    // cache-only readback accepts the exact installed thread and no behavior overrides
    case 'thread/contextRefresh/readback': return threadId !== undefined && keys(value, ['threadId']) && value.threadId === threadId;
    case 'config/read':
      return keys(value, [], ['includeLayers']) && (value.includeLayers === undefined || value.includeLayers === false);
    case 'account/read':
      return keys(value, [], ['refreshToken']) && (value.refreshToken === undefined || value.refreshToken === false);
    case 'model/list':
      return keys(value, [], ['cursor', 'limit']) && page(value);
    case 'experimentalFeature/list':
      return keys(value, [], ['cursor', 'limit', 'threadId']) && page(value)
        && (value.threadId === undefined || threadId !== undefined && value.threadId === threadId);
    case 'thread/loaded/list':
      // this independent read queue stays available while exact cold resume is blocked
      return keys(value, []);
    case 'thread/read':
      return threadId !== undefined && keys(value, ['threadId'], ['includeTurns'])
        // paginated live history can persist a thread when includeTurns is true
        && value.threadId === threadId && (value.includeTurns === undefined || value.includeTurns === false || active && value.includeTurns === true);
    case 'thread/turns/list':
      return threadId !== undefined && keys(value, ['threadId'], ['cursor', 'limit', 'sortDirection', 'itemsView'])
        && value.threadId === threadId && page(value)
        && (value.sortDirection === undefined || value.sortDirection === 'asc' || value.sortDirection === 'desc')
        && (value.itemsView === undefined || value.itemsView === 'summary' || value.itemsView === 'full');
    default:
      return false;
  }
}

// keep runtime authority out of ordinary role turn input
function turnInput(params: unknown, threadId: string): boolean {
  return keys(params, ['threadId', 'input'], ['clientUserMessageId', 'additionalContext'])
    && params.threadId === threadId
    && (params.clientUserMessageId === undefined || identity(params.clientUserMessageId))
    && (params.additionalContext === undefined || keys(params.additionalContext, [codexConductorContextSource])
      && keys(params.additionalContext[codexConductorContextSource], ['kind', 'value'])
      && params.additionalContext[codexConductorContextSource].kind === 'application'
      && text(params.additionalContext[codexConductorContextSource].value, 8192))
    && Array.isArray(params.input) && params.input.length > 0 && params.input.length <= 8
    // permit text and inline image bytes only, never model-fetchable URLs or local files
    && params.input.every((item: unknown) => keys(item, ['type', 'text'], ['text_elements'])
      && item.type === 'text' && text(item.text, 256 * 1024) && item.text.trim() !== ''
      && (item.text_elements === undefined || Array.isArray(item.text_elements) && item.text_elements.length === 0)
      || keys(item, ['type', 'url']) && item.type === 'image' && text(item.url, 2 * 1024 * 1024)
      && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/u.test(item.url));
}

// verify explicit user input by the existing native question contract
function questionResult(request: CodexServerRequest, result: unknown): Readonly<{ answers: NativeCodexAnswers }> | undefined {
  // reject extra values or answers before consulting the canonical native mapping
  if (!keys(result, ['answers']) || !isObject(result.answers)) return undefined;
  const values: Array<[string, string]> = [];
  // flatten the exact one-answer representation without inherited properties
  for (const [key, value] of Object.entries(result.answers)) {
    // a callback response must contain a single typed answer per question
    if (!keys(value, ['answers']) || !Array.isArray(value.answers) || value.answers.length !== 1
      || typeof value.answers[0] !== 'string') return undefined;
    values.push([key, value.answers[0]]);
  }
  const canonical = nativeCodexAnswers(request, Object.fromEntries(values));
  return canonical !== undefined && isDeepStrictEqual(canonical, result.answers) ? freezeJson({ answers: canonical }) : undefined;
}

// validate the bounded context-only response
function contextGeneration(value: unknown): string | undefined {
  return keys(value, ['context', 'generation'], ['historicalContext']) && typeof value.generation === 'string' && generationPattern.test(value.generation)
    && keys(value.context, ['kind', 'value']) && value.context.kind === 'application'
    && text(value.context.value, 8192) && value.context.value.length > 0
    && (value.historicalContext === undefined || keys(value.historicalContext, ['kind', 'value'])
      && value.historicalContext.kind === 'untrusted' && text(value.historicalContext.value, 16 * 1024)
      && value.historicalContext.value.length > 0) ? value.generation : undefined;
}

// key tool names by both native parts without path or delimiter ambiguity
function toolKey(name: string, namespace?: string): string {
  return JSON.stringify([namespace ?? null, name]);
}

// keep callback results text-only and within the channel's limits
function toolResult(value: unknown): value is { success: boolean } {
  // bound the full json text envelope without widening the multi-item or frame limits
  if (!keys(value, ['success', 'contentItems']) || typeof value.success !== 'boolean'
    || !Array.isArray(value.contentItems) || value.contentItems.length === 0 || value.contentItems.length > 8) return false;
  const limit = value.contentItems.length === 1 ? codexConductorToolResultBytes : 32 * 1024;
  return value.contentItems.every((item: unknown) => keys(item, ['type', 'text']) && item.type === 'inputText' && text(item.text, limit));
}

// match the native completion to the original callback without trusting its displayed output
export function codexConductorToolCompletion(params: unknown, request: CodexServerRequest): boolean {
  const original = request.params;
  return request.method === toolCall && isObject(original) && isObject(params) && params.threadId === original.threadId
    && params.turnId === original.turnId && isObject(params.item) && params.item.type === 'dynamicToolCall'
    && params.item.id === original.callId && params.item.tool === original.tool
    && (params.item.namespace ?? null) === (original.namespace ?? null)
    && isDeepStrictEqual(params.item.arguments, original.arguments)
    && typeof params.item.success === 'boolean' && params.item.status === (params.item.success ? 'completed' : 'failed');
}

// native withdrawal has no content; every permitted rac response contains text
export function codexConductorToolCancellation(item: unknown): boolean {
  return isObject(item) && item.type === 'dynamicToolCall' && item.status === 'failed' && item.success === false
    && Array.isArray(item.contentItems) && item.contentItems.length === 0;
}

type ToolEnd = Readonly<{ kind: 'received' | 'cancelled'; callback: Callback }>;

/** in-process gate for one verified private holder; no socket, spawn, or effect authority */
export class CodexConductorHolderControl {
  readonly #key: Buffer;
  private readonly holderId: string;
  private readonly generation: string;
  private readonly selection: Options['selection'];
  private readonly coldRestore: Options['coldRestore'];
  private readonly toolCatalog: ReadonlySet<string>;
  private readonly frameLimit: number;
  private readonly byteLimit: number;
  private readonly candidates = new Map<string, Candidate>();
  private readonly frames: CodexConductorReplayFrame[] = [];
  private readonly pending = new Map<string, { method: string; epoch: number; read: boolean; outbound: Outbound;
    mainReadParams?: Readonly<Record<string, unknown>> }>();
  readonly #settlementSource = Object.freeze(Object.create(null)) as CodexConductorNativeSettlementSource;
  private readonly callbacks = new Map<CodexRpcId, Callback>();
  private readonly nativeRecent = new Set<number>();
  private writer?: Controller;
  private nativeHighest = -1;
  private epoch = 0;
  private sequence = 0;
  private bytes = 0;
  private acknowledged = 0;
  private held = false;
  private initialized = false;
  private installed = false;
  private selectionSent = false;
  private resumeApplied = false;
  private threadId?: string;
  private execution?: Execution;
  private helper?: HelperHold;
  private mainMutation = Symbol('initial Conductor main state');
  private lastTerminalTurnId?: string;
  private mainReads: CodexConductorSidecarMainRead[] = [];
  private mainReadBytes = 0;
  private mainReadOverflow = false;

  // freeze trusted bootstrap inputs independently of socket payloads
  constructor(options: Options) {
    // this module cannot make an arbitrary startup override safe
    if (!identity(options.holderId) || !identity(options.generation) || !Buffer.isBuffer(options.key) || options.key.length !== 32
      || !isObject(options.selection.params) || options.selection.params.contextRefreshSource !== codexConductorContextSource
      || options.selection.method !== 'thread/start' && options.selection.method !== 'thread/resume'
      || options.selection.method === 'thread/start' && (options.selection.params.permissions !== 'rac-conductor'
        || options.selection.params.approvalPolicy !== 'never' || Object.hasOwn(options.selection.params, 'sandbox')
        || Object.hasOwn(options.selection.params, 'config'))
      || options.selection.method === 'thread/resume' && (!keys(options.selection.params,
        options.selection.params.racSandboxTransition === undefined ? ['contextRefreshSource', 'threadId'] : ['contextRefreshSource', 'threadId', 'racSandboxTransition'])
        || !identity(options.selection.params.threadId))) throw new Error('invalid Conductor holder inputs');
    const encoded = JSON.stringify(options.selection.params);
    // ensure the fixed startup request fits the same transport boundary
    if (!text(encoded, maxLineBytes - 1024) || options.toolCatalog.length > 128
      // reject unbounded or malformed model-facing tool names
      || options.toolCatalog.some(tool => !identity(tool.name) || tool.namespace !== undefined && !identity(tool.namespace))) {
      throw new Error('invalid Conductor holder inputs');
    }
    this.#key = Buffer.from(options.key);
    this.holderId = options.holderId;
    this.generation = options.generation;
    this.selection = { method: options.selection.method, params: freezeJson(JSON.parse(encoded) as Record<string, unknown>) };
    // protected restoration can only belong to this selected resume
    if (options.coldRestore !== undefined && (options.selection.method !== 'thread/resume' || !identity(options.coldRestore.generation)
        || options.coldRestore.checkpointSha256 !== null && !/^[a-f0-9]{64}$/u.test(options.coldRestore.checkpointSha256))) throw new Error('invalid Conductor cold restoration');
    const transition = options.selection.params.racSandboxTransition;
    // only this holder's exact cold restore may carry the native sealed-policy capability
    if (transition !== undefined && (options.selection.method !== 'thread/resume' || options.coldRestore === undefined
        || !isObject(transition) || !keys(transition, ['previousPolicySha256', 'nextPolicySha256', 'holderId', 'restoreGeneration'])
        || typeof transition.previousPolicySha256 !== 'string' || !macPattern.test(transition.previousPolicySha256)
        || typeof transition.nextPolicySha256 !== 'string' || !macPattern.test(transition.nextPolicySha256)
        || transition.previousPolicySha256 === transition.nextPolicySha256 || transition.holderId !== options.holderId
        || transition.restoreGeneration !== options.coldRestore.generation || !noncePattern.test(options.holderId)
        || !noncePattern.test(options.coldRestore.generation))) throw new Error('invalid Conductor sandbox transition');
    this.coldRestore = options.coldRestore === undefined ? undefined : Object.freeze({ ...options.coldRestore });
    // the current catalog is independently reconciled by the role holder on resume
    this.toolCatalog = new Set(options.toolCatalog.map(tool => toolKey(tool.name, tool.namespace)));
    this.frameLimit = options.replayFrames ?? 512;
    this.byteLimit = options.replayBytes ?? 8 * 1024 * 1024;
    // hard ceilings prevent accidental unbounded replay retention
    if (!cursor(this.frameLimit) || this.frameLimit === 0 || this.frameLimit > 4096
      || !cursor(this.byteLimit) || this.byteLimit === 0 || this.byteLimit > 32 * 1024 * 1024) {
      throw new Error('invalid Conductor replay bounds');
    }
  }

  // bind the real host assembly to this control without exporting a projection-minting capability
  nativeSettlementSource(): CodexConductorNativeSettlementSource { return this.#settlementSource; }

  // attest a detached native with no unfinished work
  nativeIdle(): CodexConductorNativeIdle | undefined {
    const threadId = this.threadId;
    const frontier = this.sequence;
    // a live writer or incomplete lifecycle prevents an idle observation
    const current = () => this.threadId === threadId && this.sequence === frontier && this.writer === undefined
      && !this.held && this.execution === undefined && this.pending.size === 0 && this.callbacks.size === 0 && this.helper === undefined;
    if (threadId === undefined || !current()) return undefined;
    const proof = Object.freeze(Object.create(null)) as CodexConductorNativeIdle;
    nativeIdle.set(proof, { source: this.#settlementSource, threadId, frontier, current });
    return proof;
  }

  // bind one host-local sidecar proof until exact receipt or detach without retaining any Head lock
  claimSidecarAdmission(lease: CodexConductorLease, supplied: CodexConductorSidecarFrame): CodexConductorSidecarControlClaim | undefined {
    const writer = this.owner(lease);
    const frame = codexConductorSidecarFrame(supplied);
    // held main permits fixed status and read only until its exact continuation is ready
    if (writer?.active !== true || this.threadId === undefined || frame === undefined || frame.sequence !== writer.sidecarSequence + 1
        || writer.sidecarPending !== undefined || codexConductorSidecarMutation(frame) && this.helper !== undefined) return undefined;
    const proof = Object.freeze(Object.create(null)) as CodexConductorSidecarAdmission;
    const claim = Symbol('exact Conductor sidecar intent');
    const current = () => this.owner(lease) === writer && writer.active && writer.sidecarPending === claim && writer.sidecarSequence === frame.sequence;
    const main = frame.op === 'compact-helper.begin' ? this.#main(writer, frame, current) : undefined;
    if (frame.op === 'compact-helper.begin' && main === undefined) return undefined;
    writer.sidecarSequence = frame.sequence;
    writer.sidecarPending = claim;
    const projection = Object.freeze({ holderId: this.holderId, generation: this.generation,
      lease: Object.freeze({ epoch: lease.epoch, cut: writer.cut }), frame, current: () => current() && (main?.current() ?? true) });
    sidecarAdmissions.set(proof, { source: this.#settlementSource, projection });
    return Object.freeze({ proof, ...(main === undefined ? {} : { main }), current,
      finish() {
        // delayed or duplicated endings cannot release a newer claim
        if (writer.sidecarPending === claim) writer.sidecarPending = undefined;
        sidecarAdmissions.delete(proof);
      },
    });
  }

  // bind an actual idle native frontier and its read receipts, not a parent-supplied transcript
  #main(writer: Controller, frame: CodexConductorSidecarFrame, current: () => boolean): CodexConductorSidecarMain | undefined {
    const threadId = this.threadId;
    const frontier = this.sequence;
    const mutation = this.mainMutation;
    // pure metadata can advance the stream cut but cannot advance Main mutation
    const idle = (): boolean => !this.held && this.threadId === threadId && this.mainMutation === mutation
      && this.execution === undefined && this.callbacks.size === 0 && this.pending.size === 0;
    const exact = (): boolean => idle() && this.sequence === frontier;
    if (threadId === undefined || !exact() || this.mainReadOverflow || writer.acknowledged !== frontier) return undefined;
    const reads = this.mainReads.filter(read => read.epoch === writer.lease.epoch);
    // no helper run may infer unavailable native history or readback from a caller snapshot
    if (!['thread/read', 'thread/turns/list', 'thread/contextRefresh/readback'].every(method => reads.some(read => read.method === method))) return undefined;
    const snapshot = Object.freeze({ threadId, frontier, ...(this.lastTerminalTurnId === undefined ? {} : { terminalTurnId: this.lastTerminalTurnId }),
      reads: Object.freeze(reads) });
    return Object.freeze({ snapshot, current: () => current() && exact(),
      hold: (source, dispatch) => {
        // acquire the one hold for this admitted idle main without taking a future native request id
        if (!current() || !exact() || this.helper !== undefined || source === undefined || dispatch === undefined) return undefined;
        const hold: HelperHold = { writer, frame, source, dispatch, stage: 'waiting' };
        this.helper = hold;
        // loss of a controller never releases the physical hold or lends it to another writer
        const owned = (): boolean => this.helper === hold && this.owner(writer.lease) === writer && writer.active;
        return Object.freeze({ current: owned,
          allowContinuation: (proof, continuation) => {
            // metadata may refresh before the parent prepares this exact next native line
            if (!owned() || hold.stage !== 'waiting' || !idle() || !matchesCodexConductorSidecarSettlement(hold.source, hold.dispatch, proof)
                || !keys(continuation, ['id', 'lineSha256']) || writer.requestSequence === Number.MAX_SAFE_INTEGER
                || continuation.id !== codexConductorRequestId(writer.lease, writer.requestSequence + 1) || !macPattern.test(continuation.lineSha256)) return false;
            hold.continuation = Object.freeze({ ...continuation });
            hold.stage = 'ready';
            return true;
          },
          releaseNoEffect: proof => {
            // an unbound waiting hold can retire after the old controller disconnects, never after native N was admitted
            if (this.helper !== hold || hold.stage !== 'waiting' || hold.continuation !== undefined || !idle()
                || this.writer?.active === true && this.writer !== writer
                || !matchesCodexConductorSidecarSettlement(hold.source, hold.dispatch, proof, 'no-main-effect')) return false;
            this.helper = undefined;
            return true;
          },
          releaseCompleted: () => {
            // the host additionally requires its actual durable application and terminal journal state
            if (!owned() || hold.stage !== 'complete' || this.execution !== undefined || this.callbacks.size !== 0 || this.pending.size !== 0) return false;
            this.helper = undefined;
            return true;
          },
        });
      },
    });
  }

  // challenges name one prospective epoch and a previously acknowledged cursor
  challenge(connection: symbol, controllerNonce: string, after: number): CodexConductorChallenge | undefined {
    // no timer displaces an existing writer or expires a question
    if (typeof connection !== 'symbol' || this.held || this.writer !== undefined || typeof controllerNonce !== 'string' || !noncePattern.test(controllerNonce)
      || !cursor(after) || after > this.acknowledged || this.epoch === Number.MAX_SAFE_INTEGER
      || this.candidates.size >= maxChallenges) return undefined;
    // stale or repeated challenge requests cannot accumulate on one socket
    for (const candidate of this.candidates.values()) {
      // one challenge per connection
      if (candidate.connection === connection) return undefined;
    }
    const challenge = Object.freeze({
      holderId: this.holderId, generation: this.generation, controllerNonce,
      challengeId: randomUUID(), epoch: this.epoch + 1, after
    });
    this.candidates.set(challenge.challengeId, { connection, challenge });
    return challenge;
  }

  // authenticate exactly one observer without yet granting writes
  acquire(connection: symbol, challengeId: string, mac: string): CodexConductorAttachment | undefined {
    const candidate = this.candidates.get(challengeId);
    // another connection may not burn or claim this challenge
    if (candidate?.connection !== connection) return undefined;
    this.candidates.delete(challengeId);
    const challenge = candidate.challenge;
    // consume even a bad attempt and compare fixed-length proofs in constant time
    if (this.held || this.writer !== undefined || challenge.epoch !== this.epoch + 1 || typeof mac !== 'string' || !macPattern.test(mac)
      || !timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(codexConductorControllerMac(this.#key, challenge), 'hex'))) return undefined;
    const caught = this.replay(challenge.after);
    // a gap after authentication cannot establish a recoverable writer
    if (caught === undefined) return undefined;
    this.epoch = challenge.epoch;
    this.candidates.clear();
    const lease = Object.freeze({ epoch: this.epoch });
    this.writer = { connection, lease, active: false, cut: caught.cut, offered: caught.cut, acknowledged: challenge.after, requestSequence: 0, sidecarSequence: 0 };
    return Object.freeze({ lease, ...caught });
  }

  // read a newer frozen cut if native output arrived during reconciliation
  catchUp(lease: CodexConductorLease, previousCut: number): CodexConductorCatchup | undefined {
    const writer = this.owner(lease);
    // a stale or already-active cursor cannot restart observation
    if (writer === undefined || writer.active || writer.cut !== previousCut) return undefined;
    const caught = this.replay(previousCut);
    // replay overflow holds the holder rather than treating a partial trace as proof
    if (caught === undefined) return undefined;
    writer.cut = writer.offered = caught.cut;
    return caught;
  }

  // check replay and correlation before seeking independent live effect admission
  #canActivate(lease: CodexConductorLease, cut: number): boolean {
    const writer = this.owner(lease);
    // never permit a transition over an unobserved frame or replay an uncertain effect
    return !(writer === undefined || writer.active || this.helper !== undefined || writer.cut !== cut || writer.acknowledged !== cut || this.sequence !== cut
      // a prior unresolved mutation may already have been applied
      || [...this.pending.values()].some(entry => entry.epoch !== lease.epoch && !entry.read)
      || [...this.callbacks.values()].some(callback => callback.sequence <= cut
        && (callback.kind !== 'question' || callback.attempted)));
  }

  // bind observer operations to the actual authenticated local writer and current cut
  observerAdmission(lease: CodexConductorLease): CodexConductorControlAdmission | undefined {
    const writer = this.owner(lease);
    // do not derive an observer from a claimed epoch or an active writer
    if (writer === undefined || writer.active) return undefined;
    return this.#admission('observe', writer, () => this.owner(lease) === writer && !writer.active);
  }

  // require the same acknowledged native cut before and during durable promotion
  activationAdmission(lease: CodexConductorLease, cut: number): CodexConductorControlAdmission | undefined {
    const writer = this.owner(lease);
    // an observer behind the native stream cannot produce promotion evidence
    if (writer === undefined || !this.#canActivate(lease, cut)) return undefined;
    return this.#admission('activate', writer, () => this.#canActivate(lease, cut));
  }

  // require the actual completed native selection before confirming initial productive admission
  effectsAdmission(lease: CodexConductorLease, threadId: string): CodexConductorControlAdmission | undefined {
    const writer = this.owner(lease);
    const live = (): boolean => writer !== undefined && this.owner(lease) === writer && writer.active && this.threadId === threadId
      && this.pending.size === 0 && this.callbacks.size === 0 && this.execution === undefined && this.helper === undefined && !this.held;
    if (writer === undefined || !live()) return undefined;
    return this.#admission('confirm-effects', writer, live, undefined, threadId);
  }

  // call only after replay and external durable question/effect reconciliation
  activate(lease: CodexConductorLease, cut: number): boolean {
    const writer = this.owner(lease);
    // forbid a stale promotion after the external authority returned
    if (writer === undefined || !this.#canActivate(lease, cut)) return false;
    writer.active = true;
    return true;
  }

  // record offers only for the exact live current owner and consecutive native frames
  offer(lease: CodexConductorLease, frame: CodexConductorReplayFrame): boolean {
    const writer = this.owner(lease);
    // callers cannot manufacture replay cursor authority from a number
    if (writer === undefined || !writer.active || frame.sequence !== writer.offered + 1 || !this.frames.includes(frame)) return false;
    writer.offered = frame.sequence;
    return true;
  }

  // a reconnect can claim only a cursor previously acknowledged by its verified predecessor
  acknowledge(lease: CodexConductorLease, sequence: number): boolean {
    const writer = this.owner(lease);
    // ACKs cannot jump ahead of the actual replay or live offer
    if (writer === undefined || !cursor(sequence) || sequence < writer.acknowledged || sequence > writer.offered) return false;
    writer.acknowledged = sequence;
    this.acknowledged = Math.max(this.acknowledged, sequence);
    return true;
  }

  // retire the exact controller before permitting a new challenge
  release(lease: CodexConductorLease): boolean {
    const writer = this.owner(lease);
    // an old lease cannot retire its successor
    if (writer === undefined) return false;
    this.disconnected(writer.connection);
    return true;
  }

  // call only from the holder's exact authenticated socket close or explicit release
  disconnected(connection: symbol): CodexConductorControlAdmission | undefined {
    const writer = this.writer?.connection === connection ? this.writer : undefined;
    // no delivery from this socket can race a replacement lease
    if (writer !== undefined) {
      this.writer = undefined;
      // never clear an attempted question or any uncertain tool effect
      for (const callback of this.callbacks.values()) {
        // an unattempted explicit question may be reconciled by the next owner
        if (callback.kind === 'question' && !callback.attempted) callback.claim = undefined;
      }
    }
    // discard only stale challenges from this same connection
    for (const [id, candidate] of this.candidates) {
      // a foreign disconnect cannot revoke a live challenge
      if (candidate.connection === connection) this.candidates.delete(id);
    }
    // fence the exact old writer before issuing detached evidence
    return writer === undefined ? undefined : this.#admission('detach', writer,
      () => this.writer === undefined && this.epoch === writer.lease.epoch);
  }

  // accept a bounded verified child line and correlate lifecycle before offering it
  observeNative(line: string): { frame: CodexConductorReplayFrame; request?: CodexServerRequest; settlement?: CodexConductorNativeSettlement;
    cancelledToolSequence?: number } | undefined {
    // fail closed on malformed trusted-stream frames or exhausted counters
    if (this.held || this.sequence === Number.MAX_SAFE_INTEGER) return undefined;
    try {
      const message = decode(line);
      const frame = Object.freeze({ sequence: ++this.sequence, line });
      let request: CodexServerRequest | undefined;
      const active = this.execution;
      const toolEnd = this.completedTool(message);
      const settled = this.settlement(message, toolEnd?.kind === 'received' ? toolEnd.callback : undefined);
      // native requests, notices and client responses occupy separate namespaces
      if (message.kind === 'request') {
        request = this.rememberCallback(message, frame.sequence);
      } else if (message.kind === 'notification') {
        this.notice(message);
        // unlink only after the matching native notice has passed the lifecycle parser
        if (toolEnd !== undefined) this.callbacks.delete(toolEnd.callback.request.id);
      } else {
        this.response(message);
      }
      // keep only the bounded contiguous replay suffix
      this.frames.push(frame);
      this.bytes += Buffer.byteLength(line);
      // a future replay must detect any omitted sequence explicitly
      while (this.frames.length > this.frameLimit || this.bytes > this.byteLimit) {
        this.bytes -= Buffer.byteLength(this.frames.shift()!.line);
      }
      // the final independent native observation completes a manual barrier, never a generic rpc acknowledgement alone
      const compact = active?.method === 'thread/compact/start' && active.acknowledged && active.terminal && active.compacted && active.applied
        && active.outcome === 'completed' && active.outbound !== undefined
        ? Object.freeze({ holderId: this.holderId, generation: this.generation, ...active.outbound, kind: 'compact-completed' as const, nativeFrame: this.sequence }) : undefined;
      const projection = compact ?? settled;
      // the held continuation completes only after the actual applied, terminal and rpc observations
      const held = this.helper;
      if (held?.stage === 'compacting' && held.continuation !== undefined && compact !== undefined
          && compact.frame.id === held.continuation.id && compact.frame.lineSha256 === held.continuation.lineSha256) held.stage = 'complete';
      let settlement: CodexConductorNativeSettlement | undefined;
      // mint only after the native lifecycle parser accepted this exact complete frame
      if (projection !== undefined) {
        settlement = Object.freeze(Object.create(null)) as CodexConductorNativeSettlement;
        nativeSettlements.set(settlement, { source: this.#settlementSource, projection });
      }
      return { frame, ...(request === undefined ? {} : { request }), ...(settlement === undefined ? {} : { settlement }),
        ...(toolEnd?.kind === 'cancelled' ? { cancelledToolSequence: toolEnd.callback.sequence } : {}) };
    } catch {
      this.close();
      return undefined;
    }
  }

  // forward only one exact reviewed method with role-constrained parameters
  forward(lease: CodexConductorLease, line: string, write: Write): boolean {
    const writer = this.owner(lease);
    // former owners cannot reach the child, even with a syntactically valid request
    if (writer === undefined) return false;
    let message: ReturnType<typeof decode>;
    try { message = decode(line); } catch { return false; }
    const hold = this.helper;
    // preserve the reserved id and permit only the cached credential read once compacting
    if (hold !== undefined) {
      const read = message.kind === 'request'
        && (hold.stage === 'waiting' && observerMetadata.has(message.method)
          || hold.stage === 'compacting' && message.method === 'thread/contextRefresh/readback')
        && readAllowed(message.method, message.params, this.threadId, false);
      const compact = hold.stage === 'ready' && hold.continuation !== undefined && message.kind === 'request' && message.method === 'thread/compact/start'
        && message.id === hold.continuation.id && createHash('sha256').update(JSON.stringify({ id: message.id, method: message.method,
          ...(message.params === undefined ? {} : { params: message.params }) })).digest('hex') === hold.continuation.lineSha256;
      // no held continuation or credential read transfers to another or inactive writer
      if (hold.writer !== writer || !writer.active || !read && !compact) return false;
    }
    // a single reviewed lifecycle notification follows the successful initialization
    if (message.kind === 'notification') {
      // forbid caller-designated extensions or replayed initialization
      if (!writer.active || message.method !== 'initialized' || message.params !== undefined || !this.initialized || this.installed) return false;
      this.installed = true;
      return this.write(write, { method: 'initialized' });
    }
    // callback replies require the separate exact held-claim path
    if (message.kind !== 'request' || writer.requestSequence === Number.MAX_SAFE_INTEGER
      || message.id !== codexConductorRequestId(lease, writer.requestSequence + 1)
      || this.pending.size >= maxPending) return false;
    const { id, method, params } = message;
    const read = this.installed && readAllowed(method, params, this.threadId, writer.active);
    // observers can reconcile reads but cannot enqueue any work
    if (!read && (!writer.active || !this.prepare(method, params))) return false;
    writer.requestSequence++;
    const value = { id, method, ...(params === undefined ? {} : { params }) };
    const outbound = this.outbound(lease, method, id, value);
    const mainReadParams = hold === undefined && read && ['thread/read', 'thread/turns/list', 'thread/contextRefresh/readback'].includes(method) && isObject(params)
      && params.threadId === this.threadId ? freezeJson(structuredClone(params)) : undefined;
    this.pending.set(id, { method, epoch: lease.epoch, read, outbound, ...(mainReadParams === undefined ? {} : { mainReadParams }) });
    // any accepted native mutation invalidates a history snapshot and no-effect proof from an earlier main state
    if (!read) {
      this.mainMutation = Symbol('accepted Conductor main mutation');
      this.mainReads = [];
      this.mainReadBytes = 0;
      this.mainReadOverflow = false;
    }
    // retain the exact manual request until its independent native barrier observations all complete
    if (method === 'thread/compact/start' && this.execution?.method === method) this.execution.outbound = outbound;
    // only an inactive writer's validated read can carry the local read proof
    const observerRead = writer.active ? undefined : this.#admission('observer-read', writer,
      () => this.owner(lease) === writer && !writer.active, outbound.frame);
    // an uncertain write remains tied to this one held continuation
    if (hold !== undefined && !read) hold.stage = 'compacting';
    try { return this.write(write, value, observerRead); }
    finally {
      // an unconsumed local read proof cannot outlive the owning writer callback
      if (observerRead !== undefined) admissions.delete(observerRead);
    }
  }

  // surface only still-open questions for trusted operator reconciliation
  pendingQuestions(lease: CodexConductorLease): readonly CodexServerRequest[] {
    // observers may inspect questions without being granted reply authority
    if (this.owner(lease) === undefined) return [];
    return [...this.callbacks.values()].filter(callback => callback.kind === 'question' && !callback.attempted)
      .map(callback => callback.request);
  }

  // claim once, then let the independent gateway or operator journal authorize the effect
  claimCallback(lease: CodexConductorLease, request: CodexServerRequest): CodexConductorCallbackClaim | undefined {
    const writer = this.owner(lease);
    const callback = this.callbacks.get(request.id);
    // no replayed tool execution, snapshot response, or forged callback object
    if (writer?.active !== true || callback?.request !== request || callback.claim !== undefined
      || this.helper !== undefined && (this.helper.writer !== writer || this.helper.stage !== 'compacting' || callback.kind !== 'refresh')
      || callback.attempted || callback.kind !== 'question' && callback.sequence <= writer.cut
      || callback.kind === 'tool' && (this.execution?.turnId === undefined || this.execution.terminal || this.refreshHeld())) return undefined;
    const claim = Object.freeze({ request });
    callback.claim = claim;
    return claim;
  }

  // revalidate after an async gateway result or around a durable operator answer
  holdsCallback(lease: CodexConductorLease, claim: CodexConductorCallbackClaim): boolean {
    const callback = this.callbacks.get(claim.request.id);
    const writer = this.owner(lease);
    return writer?.active === true && callback?.claim === claim && !callback.attempted
      && (this.helper === undefined || this.helper.writer === writer && this.helper.stage === 'compacting' && callback.kind === 'refresh')
      && (callback.kind !== 'tool' || this.execution?.turnId !== undefined && !this.execution.terminal && !this.refreshHeld());
  }

  // write one already authorized result from a tool or context refresh
  reply(lease: CodexConductorLease, claim: CodexConductorCallbackClaim, result: unknown, write: Write): boolean {
    // the calling holder supplies the separately authorized effect
    if (!this.holdsCallback(lease, claim)) return false;
    const callback = this.callbacks.get(claim.request.id)!;
    const generation = callback.kind === 'refresh' ? contextGeneration(result) : undefined;
    const toolSuccess = callback.kind === 'tool' && toolResult(result) ? result.success : undefined;
    // the generic callback path may not answer or close a question
    if (callback.kind === 'question' || !(callback.kind === 'tool' ? toolSuccess !== undefined : generation !== undefined)) return false;
    // do not trust a prepared grant to describe different physical reply bytes
    if (this.coldRestore !== undefined && callback.kind === 'refresh' && isObject(callback.request.params) && callback.request.params.turnId === null
        && (generation !== this.coldRestore.generation || !isObject(result) || (this.coldRestore.checkpointSha256 === null
          ? Object.hasOwn(result, 'historicalContext') : !isObject(result.historicalContext) || typeof result.historicalContext.value !== 'string'
            || createHash('sha256').update(result.historicalContext.value).digest('hex') !== this.coldRestore.checkpointSha256))) return false;
    callback.attempted = true;
    callback.generation = generation;
    const value = { id: callback.request.id, result };
    callback.outbound = this.outbound(lease, null, callback.request.id, value);
    const enqueued = this.write(write, value);
    // an attempted but uncertain native response never authorizes a tool settlement
    if (enqueued) callback.toolReplySuccess = toolSuccess;
    return enqueued;
  }

  // retire one safely refused refresh without manufacturing an operator answer
  refuseRefresh(lease: CodexConductorLease, claim: CodexConductorCallbackClaim, write: Write): boolean {
    // only the exact unattempted refresh claim can receive this fixed pre-write error
    if (!this.holdsCallback(lease, claim)) return false;
    const callback = this.callbacks.get(claim.request.id)!;
    // questions and tool effects never share this context-only refusal route
    if (callback.kind !== 'refresh') return false;
    callback.attempted = true;
    return this.write(write, { id: callback.request.id, error: { code: -32000, message: 'Conductor context refresh unavailable' } });
  }

  // forward a separately confirmed operator answer without adding a timer or fallback
  replyToQuestion(lease: CodexConductorLease, claim: CodexConductorCallbackClaim, result: unknown,
    confirmed: (request: CodexServerRequest, result: unknown, projection: CodexConductorQuestionProjection) => boolean, write: Write): boolean {
    // an explicit answer route must consult the trusted holder's operator journal
    if (!this.holdsCallback(lease, claim)) return false;
    const callback = this.callbacks.get(claim.request.id)!;
    const answer = callback.kind === 'question' ? questionResult(callback.request, result) : undefined;
    // validate the whole answer before asking for the exact confirmation
    if (answer === undefined) return false;
    try {
      // confirmation may release the lease so recheck before sending
      if (confirmed(callback.request, answer, Object.freeze({ frame: callback.sequence, cut: this.owner(lease)!.cut })) !== true || !this.holdsCallback(lease, claim)) return false;
    } catch { return false; }
    callback.attempted = true;
    const value = { id: callback.request.id, result: answer };
    callback.outbound = this.outbound(lease, null, callback.request.id, value);
    return this.write(write, value);
  }

  // retire all leases on proved child exit or uncertain transport, never auto-answer
  close(): void {
    this.held = true;
    this.writer = undefined;
    this.candidates.clear();
    this.#key.fill(0);
  }

  // use object identity for in-process leases, never wire-provided epoch equality
  private owner(lease: CodexConductorLease): Controller | undefined {
    return !this.held && this.writer?.lease === lease ? this.writer : undefined;
  }

  // a context receipt gates subsequent callbacks but never grants tool authority
  private refreshHeld(): boolean {
    return [...this.callbacks.values()].some(callback => callback.kind === 'refresh');
  }

  // keep the latest complete contiguous trace or refuse recovery
  private replay(after: number): CodexConductorCatchup | undefined {
    // an evicted prefix is not equivalent to an empty replay
    if (after < (this.frames[0]?.sequence ?? this.sequence + 1) - 1 || after > this.sequence) return undefined;
    return Object.freeze({ cut: this.sequence, replay: Object.freeze(this.frames.filter(frame => frame.sequence > after)) });
  }

  // reserve at most one initialized thread selection and one exact native turn
  private prepare(method: string, params: unknown): boolean {
    // first request binds the reviewed protocol capability
    if (method === 'initialize') return !this.initialized && this.pending.size === 0 && initialize(params);
    // no application work before the handshake is sent
    if (!this.installed) return false;
    // bootstrap remains single use even if native selection refuses
    if (method === this.selection.method && !this.selectionSent && isDeepStrictEqual(params, this.selection.params)) {
      this.selectionSent = true;
      return true;
    }
    // a caller cannot name a different or unreconciled thread
    if (this.threadId === undefined) return false;
    // cancellation is explicit, current, and never synthesized by this module
    if (method === 'turn/interrupt') return this.execution?.turnId !== undefined && !this.execution.terminal
      && keys(params, ['threadId', 'turnId']) && params.threadId === this.threadId && params.turnId === this.execution.turnId;
    // a held callback and an active turn fence additional input
    if (this.execution !== undefined || this.callbacks.size !== 0) return false;
    // a naming acknowledgement must settle before another active write can begin
    if ([...this.pending.values()].some(entry => entry.method === 'thread/name/set')) return false;
    // metadata changes cannot carry selection, policy or alternate-thread overrides
    if (method === 'thread/name/set') return keys(params, ['threadId', 'name']) && params.threadId === this.threadId
      && typeof params.name === 'string' && params.name.trim() === params.name && params.name.length > 0
      && Buffer.byteLength(params.name) <= 256 && !/[\p{Cc}\p{Cs}]/u.test(params.name);
    // do not accept alternate filesystem, plugin, provider or approval arguments
    if (method === 'turn/start' && turnInput(params, this.threadId)
      || method === 'thread/compact/start' && keys(params, ['threadId']) && params.threadId === this.threadId) {
      this.execution = { method, acknowledged: false, terminal: false };
      return true;
    }
    return false;
  }

  // correlate an actual child request without using its payload as controller authority
  private rememberCallback(request: CodexServerRequest, sequence: number): CodexServerRequest {
    const params = request.params;
    const { id } = request;
    // pinned native allocates integer IDs; bound out-of-order interleaving
    if (typeof id !== 'number' || !cursor(id) || id < this.nativeHighest - 128 || this.nativeRecent.has(id)
      || this.callbacks.size >= maxPending || !isObject(params)) throw new Error('invalid Conductor callback');
    const kind = request.method === userQuestion ? 'question' : request.method === toolCall ? 'tool'
      : request.method === codexConductorRefreshRequest ? 'refresh' : undefined;
    const cold = kind === 'refresh' && params.reason === 'resume' && params.turnId === null
      && this.selection.method === 'thread/resume' && this.selectionSent && this.threadId === undefined
      && params.threadId === this.selection.params.threadId && !this.resumeApplied;
    const current = this.threadId !== undefined && params.threadId === this.threadId && this.execution?.turnId !== undefined
      && params.turnId === this.execution.turnId && !this.execution.terminal;
    // only declared tools, explicit user questions, and exact context refreshes can be answered
    if (kind === undefined || !cold && !current
      || kind === 'question' && nativeCodexQuestion(request) === undefined
      || kind === 'tool' && (this.refreshHeld() || !identity(params.tool) || !identity(params.callId) || !Object.hasOwn(params, 'arguments')
        || params.namespace != null && !identity(params.namespace)
        || !this.toolCatalog.has(toolKey(params.tool, typeof params.namespace === 'string' ? params.namespace : undefined)))
      || kind === 'refresh' && (params.sourceId !== codexConductorContextSource || !identity(params.windowId)
        || !cold && params.reason !== undefined || this.refreshHeld())) {
      throw new Error('unbound Conductor callback');
    }
    // a completed call id cannot rebind another request within the same turn
    if (kind === 'tool' && typeof params.callId === 'string') {
      const ids = this.execution!.toolIds ??= new Set();
      if (ids.size >= maxTurnToolIds || ids.has(params.callId)) throw new Error('ambiguous Conductor tool callback');
      ids.add(params.callId);
    }
    this.nativeHighest = Math.max(this.nativeHighest, id);
    this.nativeRecent.add(id);
    // preserve only the recent numeric delivery window
    for (const previous of this.nativeRecent) {
      // lower ids cannot come back in as new callbacks
      if (previous < this.nativeHighest - 128) this.nativeRecent.delete(previous);
    }
    const bound = freezeJson(request);
    this.callbacks.set(id, { kind, sequence, request: bound, attempted: false });
    return bound;
  }

  // retain only the exact final canonical native frame coordinates, never its contents
  private outbound(lease: CodexConductorLease, method: string | null, id: CodexRpcId, value: unknown): Outbound {
    const writer = this.owner(lease);
    // a lost controller cannot manufacture correlation for a later native observation
    if (writer === undefined) throw new Error('Conductor settlement owner unavailable');
    return Object.freeze({ lease: Object.freeze({ epoch: lease.epoch, cut: writer.cut }),
      frame: Object.freeze({ method, id, lineSha256: createHash('sha256').update(JSON.stringify(value)).digest('hex') }) });
  }

  // find an exact terminal tool item only under the still-current native turn
  private completedTool(message: ReturnType<typeof decode>): ToolEnd | undefined {
    const active = this.execution;
    // a matching-looking item cannot revive a terminal or unbound turn
    if (message.kind !== 'notification' || message.method !== 'item/completed' || !isObject(message.params)
      || this.threadId === undefined || message.params.threadId !== this.threadId || active?.turnId === undefined
      || active.terminal || message.params.turnId !== active.turnId || !isObject(message.params.item)) return undefined;
    const params = message.params;
    const success = message.params.item.success;
    // call ids are unique within this turn
    const callback = [...this.callbacks.values()].find(candidate => candidate.kind === 'tool'
      && codexConductorToolCompletion(params, candidate.request));
    // withdrawal retires only an unattempted native delivery; it proves nothing about gateway effects
    if (codexConductorToolCancellation(message.params.item)) {
      return callback !== undefined && !callback.attempted ? { kind: 'cancelled', callback } : undefined;
    }
    // a premature exact item must not reach a controller that has only queued its socket reply
    if (callback !== undefined && callback.toolReplySuccess === undefined) throw new Error('Conductor tool completed before native reply');
    return callback !== undefined && callback.toolReplySuccess === success ? { kind: 'received', callback } : undefined;
  }

  // capture correlation before the lifecycle parser removes its private pending entry
  private settlement(message: ReturnType<typeof decode>, completedTool: Callback | undefined): CodexConductorNativeSettlementProjection | undefined {
    let outbound: Outbound | undefined;
    let kind: CodexConductorNativeSettlementProjection['kind'] | undefined;
    let callbackHigh: number | undefined;
    // a successful rpc response proves a write was received, not that the logical turn finished
    if (completedTool !== undefined) {
      outbound = completedTool.outbound;
      kind = 'tool-resolved';
      callbackHigh = this.nativeHighest;
    } else if (message.kind === 'response' && typeof message.id === 'string') {
      const entry = this.pending.get(message.id);
      // compaction and refresh require their separate applied-generation and terminal protocol
      if (entry !== undefined && ['turn/start', 'turn/interrupt', 'thread/name/set'].includes(entry.method)) {
        outbound = entry.outbound;
        kind = 'rpc-result';
      }
    } else if (message.kind === 'notification' && message.method === codexConductorRefreshApplied && isObject(message.params)) {
      const callback = this.callbacks.get(message.params.requestId as CodexRpcId);
      const params = callback?.request.params;
      // cold restoration remains pinned until the separate selected-thread proof and physical generation retirement
      if (callback?.kind === 'refresh' && callback.attempted && callback.outbound !== undefined && isObject(params) && params.turnId !== null) {
        outbound = callback.outbound;
        kind = 'refresh-applied';
        callbackHigh = this.nativeHighest;
      }
    } else if (message.kind === 'notification' && message.method === resolved && isObject(message.params) && message.params.threadId === this.threadId) {
      const callback = this.callbacks.get(message.params.requestId as CodexRpcId);
      // generic resolution belongs to questions only
      if (callback?.attempted === true && callback.outbound !== undefined && callback.kind === 'question') {
        outbound = callback.outbound;
        kind = 'question-resolved';
        callbackHigh = this.nativeHighest;
      }
    }
    // unknown or malformed observations retain all durable write evidence
    if (outbound === undefined || kind === undefined) return undefined;
    return Object.freeze({ holderId: this.holderId, generation: this.generation, ...outbound, kind, nativeFrame: this.sequence,
      ...(callbackHigh === undefined ? {} : { callbackHigh }) });
  }

  // process native lifecycle and receipt events without inventing a successful turn
  private notice(message: CodexRpcNotification): void {
    const params = message.params;
    // most streaming notices do not affect holder ownership or readiness
    if (!isObject(params)) return;
    // exact typed applied is distinct from generic request completion
    if (message.method === codexConductorRefreshApplied) {
      const callback = this.callbacks.get(params.requestId as CodexRpcId);
      const pending = callback?.request.params;
      // a malformed or stale receipt does not release the context hold
      if (callback?.kind !== 'refresh' || !callback.attempted || !isObject(pending) || params.generation !== callback.generation
        || params.threadId !== pending.threadId || params.turnId !== pending.turnId
        || params.windowId !== pending.windowId || params.sourceId !== pending.sourceId || params.reason !== pending.reason) {
        throw new Error('unmatched Conductor refresh receipt');
      }
      this.callbacks.delete(callback.request.id);
      this.resumeApplied = this.resumeApplied || pending.reason === 'resume';
      // a manual operation must install its own same-turn generation before completing
      if (this.execution?.method === 'thread/compact/start' && pending.turnId === this.execution.turnId) this.execution.applied = true;
    } else if (this.threadId !== undefined && params.threadId === this.threadId) {
      // generic resolution is only a question receipt
      if (message.method === resolved) {
        const callback = this.callbacks.get(params.requestId as CodexRpcId);
        if (callback?.kind === 'question') this.callbacks.delete(callback.request.id);
      } else if (message.method === 'item/completed' && this.execution?.method === 'thread/compact/start'
          && this.execution.turnId !== undefined && params.turnId === this.execution.turnId && isObject(params.item) && params.item.type === 'contextCompaction') {
        // duplicate or unbound compaction items cannot certify a completed manual barrier
        if (!identity(params.item.id) || this.execution.compacted) throw new Error('Conductor compaction item conflicted');
        this.execution.compacted = true;
      } else if (message.method === 'turn/started') {
        this.started(params.turn);
      } else if (message.method === 'turn/completed') {
        this.completed(params.turn);
      }
    }
  }

  // combine exact request outcomes with event-based turn lifecycle
  private response(message: CodexRpcResponse): void {
    // late unrelated responses cannot create native state
    if (typeof message.id !== 'string') return;
    const entry = this.pending.get(message.id);
    // do not reclassify an old id as an owner or callback
    if (entry === undefined) return;
    // these reviewed native mutations return a typed empty result rather than an arbitrary success-shaped value
    if (message.kind === 'response' && ['turn/interrupt', 'thread/name/set', 'thread/compact/start'].includes(entry.method)
        && (!isObject(message.result) || Object.keys(message.result).length !== 0)) throw new Error('Conductor mutation response unproved');
    this.pending.delete(message.id);
    // retain only the actual successful scoped native read under its exact pending correlation
    if (!this.mainReadOverflow && entry.mainReadParams !== undefined && message.kind === 'response' && isObject(message.result)) {
      const raw = JSON.stringify(message.result);
      const bytes = Buffer.byteLength(raw);
      if (this.mainReads.length >= 64 || this.mainReadBytes + bytes > 8 * 1024 * 1024) {
        // refuse partial history rather than evicting an earlier page and calling the suffix complete
        this.mainReads = [];
        this.mainReadBytes = 0;
        this.mainReadOverflow = true;
      } else {
        this.mainReadBytes += bytes;
        this.mainReads.push(Object.freeze({ method: entry.method, epoch: entry.epoch, sequence: this.sequence,
          requestSha256: entry.outbound.frame.lineSha256, resultSha256: createHash('sha256').update(raw).digest('hex'),
          params: entry.mainReadParams, result: freezeJson(message.result) }));
      }
    }
    // initialization and selection failures require a fresh qualified holder
    if (entry.method === 'initialize') {
      // no later method can revive failed initialization
      if (message.kind !== 'response' || !isObject(message.result)) throw new Error('Conductor initialization failed');
      this.initialized = true;
    } else if (entry.method === this.selection.method) {
      const thread = message.kind === 'response' && isObject(message.result) ? message.result.thread : undefined;
      // an acknowledged cold resume must already have delivered its fresh generation
      if (!isObject(thread) || !identity(thread.id) || this.selection.method === 'thread/resume'
        && (thread.id !== this.selection.params.threadId || !this.resumeApplied)) throw new Error('Conductor selection failed');
      this.threadId = thread.id;
    } else if (entry.method === this.execution?.method) {
      // a refused request with no native start can be attempted as a new operation
      if (message.kind === 'error') {
        // conflicting native observations require explicit reconciliation
        if (this.execution.turnId !== undefined) throw new Error('Conductor turn admission conflicted');
        this.execution = undefined;
      } else {
        // turn id must match even if started arrived before this response
        if (entry.method === 'turn/start') this.started(isObject(message.result) ? message.result.turn : undefined);
        this.execution.acknowledged = true;
        // terminal can arrive before the corresponding rpc response
        if (this.execution.terminal) this.execution = undefined;
      }
    }
  }

  // bind only a lifecycle event or response on the admitted native operation
  private started(turn: unknown): void {
    // reject an autonomous or overlapping turn rather than adopting it silently
    if (this.execution === undefined || !isObject(turn) || !identity(turn.id)
      || this.execution.turnId !== undefined && this.execution.turnId !== turn.id) throw new Error('unexpected Conductor turn');
    this.execution.turnId = turn.id;
  }

  // clear terminal notifications only for the exact independently started turn
  private completed(turn: unknown): void {
    const execution = this.execution;
    // a lost or different active turn is not a settlement receipt
    if (execution?.turnId === undefined || !isObject(turn) || turn.id !== execution.turnId
      || execution.terminal || typeof turn.status !== 'string' || !['completed', 'interrupted', 'failed'].includes(turn.status)) {
      throw new Error('unmatched Conductor terminal turn');
    }
    // retire canceled questions without generating any response
    for (const [id, callback] of this.callbacks) {
      const params = callback.request.params;
      // a terminal event with pending refresh can never establish readiness
      if (callback.kind === 'refresh') throw new Error('Conductor turn ended during refresh');
      // a terminal turn cannot certify unresolved tool replies or permit another turn
      if (callback.kind === 'question' && isObject(params) && params.turnId === turn.id) this.callbacks.delete(id);
    }
    // a successful manual terminal cannot bypass either the item or applied-generation observation
    if (execution.method === 'thread/compact/start' && turn.status === 'completed' && (!execution.compacted || !execution.applied)) throw new Error('Conductor compaction completion unproved');
    execution.terminal = true;
    this.lastTerminalTurnId = execution.turnId;
    execution.outcome = turn.status;
    // preserve early terminal evidence until the matching client outcome arrives
    if (execution.acknowledged) this.execution = undefined;
  }

  // never retry a partially delivered request or callback result
  private write(write: Write, value: unknown, observerRead?: CodexConductorControlAdmission): boolean {
    try {
      const line = JSON.stringify(value);
      // all generated frames remain single bounded lines
      if (!text(line, maxLineBytes) || (observerRead === undefined ? write(line) : write(line, observerRead)) !== undefined) {
        throw new Error('uncertain Conductor write');
      }
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  // keep proof state in the control process and tie it to an unchanged cut
  #admission(kind: CodexConductorControlAdmissionProjection['kind'], writer: Controller, live: () => boolean,
    frame?: Outbound['frame'], threadId?: string): CodexConductorControlAdmission {
    const cut = writer.cut;
    const proof = Object.freeze(Object.create(null)) as CodexConductorControlAdmission;
    admissions.set(proof, Object.freeze({ source: this.#settlementSource, projection: Object.freeze({
      holderId: this.holderId, generation: this.generation, kind, lease: Object.freeze({ epoch: writer.lease.epoch, cut }),
      frame, threadId, current: () => writer.cut === cut && live(),
    }) }));
    return proof;
  }
}
