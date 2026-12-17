import { createHash } from 'node:crypto';
import type { CodexConductorBrowserAnswer } from '../auth/codex-conductor-answer.js';
import { codexConductorQuestionPresentation, type CodexConductorAnswerObservation, type CodexConductorAnswerResolution, type CodexConductorAnswerScope } from './codex-conductor-accepted-answers.js';
import type { HandoffState } from '../conductor/service.js';
import type { QuestionAnswer } from './transport.js';
import { codexAgentUsage, codexHistory, codexTranscriptItem } from './codex-agent.js';
import { nativeCodexAnswers, nativeCodexQuestion, type CodexRpcId, type CodexServerRequest, type NativeCodexQuestionRequest } from './codex.js';
import { connectCodexConductorChannel, type CodexConductorChannel, type CodexConductorChannelCallback, type CodexConductorChannelCut, type CodexConductorRequestReservation,
  type CodexConductorChannelFrame, type CodexConductorChannelOptions, type CodexConductorCompactionReservation,
  type CodexConductorSidecarReservation } from './codex-conductor-channel.js';
import type { CodexConductorSidecarMutation, CodexConductorSidecarResult } from './codex-conductor-sidecar-control.js';
import { codexConductorApplicationContext, codexConductorContextSource, CodexConductorContextRefresh,
  codexConductorRefreshApplied, codexConductorRefreshRequest, codexConductorCachedReadback } from './codex-conductor-context.js';
import { parseCodexHistoricalCheckpoint } from './codex-conductor-handoff.js';
import { collectCodexConductorHistoryTail, type CodexConductorHistoryTail } from './codex-conductor-history.js';
import { codexConductorSandboxTransitionRequestSchema, type CodexConductorSandboxTransitionRequest } from './codex-conductor-sandbox-transition.js';
import { codexConductorToolCancellation, codexConductorToolCompletion } from './codex-conductor-holder-control.js';
import { codexConductorOperatorUserItem, type CodexConductorPendingOperatorPrompt, type CodexConductorPromptProvenance } from './codex-conductor-prompt-provenance.js';
import { bounded, isObject, type CompactRequest, type ModelInfo, type ModelSetting, type PromptDisposition,
  type StructuredConnection, type StructuredEvent, type TranscriptTool } from './structured.js';

const unavailable = 'Codex Conductor is held or unavailable.';
const questionMethod = 'item/tool/requestUserInput';
const toolMethod = 'item/tool/call';
const nativeId = /^[a-zA-Z0-9_.:-]{1,160}$/u;
const maxFrameCallbacks = 32;
const maxProgressItems = 64;
const maxSelectionReads = 96;
// leave space for the authenticated transport envelope around the bounded reply
const maxCallbackBytes = 4 * 1024 * 1024 - 1024;
const maxCallbackNodes = 128;
const refusal = Object.freeze({ success: false, contentItems: Object.freeze([{ type: 'inputText', text: '{"ok":false,"error":{"code":"conductor_call_unavailable"}}' }]) });

export type CodexConductorRoleOwner = Readonly<{ holderId: string; generation: string; epoch: number; threadId: string }>;
export type CodexConductorRoleTurn = CodexConductorRoleOwner & Readonly<{ turnId: string; turnSequence: number }>;
export type CodexConductorRoleCall = CodexConductorRoleTurn & Readonly<{ callId: string; nativeRequestId: CodexRpcId; name: string; namespace?: string; arguments: unknown;
  /** the gateway must recheck this at its final admission boundary */
  canDispatch(): boolean;
  /** the gateway calls this synchronously at its checked release boundary */
  enqueue(result: unknown): boolean;
}>;
export type CodexConductorRoleQuestion = CodexConductorRoleTurn & Readonly<{ id: string; nativeRequestId: CodexRpcId; itemId: string; sequence: number;
  request: CodexServerRequest; observation: CodexConductorAnswerObservation }>;
export type CodexConductorRoleCompact = CodexConductorRoleOwner & Readonly<{ request: Readonly<CompactRequest>; nativeRequestId: string; line: string;
  response: Promise<unknown>; source?: CodexConductorRoleCompactSource; prepared?: object; writeExact(line: string): undefined }>;
export type CodexConductorRoleCompactSource = Readonly<{ threadId: string; epoch: number; from: number; cut: number }> & CodexConductorHistoryTail;
export type CodexConductorCompactPreparationReader = Readonly<{ source: CodexConductorRoleCompactSource;
  /** actual final correlated response at source.cut; rereading would advance that initial source */
  cached: unknown;
  read(method: typeof codexConductorCachedReadback, params?: Readonly<{ threadId: string }>): Promise<unknown> }>;
export type CodexConductorRoleSidecarPort = Readonly<{
  position(): Readonly<{ threadId: string; epoch: number; cut: number }>;
  reserve(op: CodexConductorSidecarMutation['op'], operationId: string, requestSha256: string): CodexConductorSidecarReservation | undefined;
  cancel(reservation: CodexConductorSidecarReservation): void;
  send(reservation: CodexConductorSidecarReservation): Promise<CodexConductorSidecarResult>;
  read(op: 'compact-helper.status' | 'watch.status' | 'watch.read', operationId: string, requestSha256: string,
    page?: Readonly<{ from: number; limit: number }>): Promise<CodexConductorSidecarResult>;
}>;
/** only the trusted role factory receives this selected-thread cache reader */
export type CodexConductorRoleContinuityPort = Readonly<{
  position(): Readonly<{ threadId: string; epoch: number; cut: number }>;
  read(): Promise<unknown>;
  current(): boolean;
}>;
export type CodexConductorRoleCallbackWrite = Readonly<{ method: null; id: number; lineSha256: string }>;
export type CodexConductorRoleAnswerWrite = CodexConductorRoleCallbackWrite;
export type CodexConductorRoleWrite = Readonly<{ method: 'turn/start' | 'turn/interrupt' | 'thread/name/set'; id: string; lineSha256: string }>;
/** one synchronous election for the exact reserved browser turn, not a serializable no-send selector */
export type CodexConductorOperatorGrantBoundary = Readonly<{
  beforeGrant(owner: CodexConductorRoleOwner, write: CodexConductorRoleWrite): void;
  notGranted(owner: CodexConductorRoleOwner, write: CodexConductorRoleWrite): void;
}>;
type Selection = Readonly<{ kind: 'start'; params: Readonly<Record<string, unknown>> }
  | { kind: 'resume'; params: Readonly<{ threadId: string; contextRefreshSource: typeof codexConductorContextSource;
    racSandboxTransition?: CodexConductorSandboxTransitionRequest }> }
  | { kind: 'attach'; threadId: string }>;
type ContextOptions = ConstructorParameters<typeof CodexConductorContextRefresh>[0];
type SelectionReadMethod = 'config/read' | 'experimentalFeature/list' | 'account/read' | 'model/list' | typeof codexConductorCachedReadback;
export type CodexConductorColdHistory = Readonly<{ cursor: number; historyDigest: string; lastTurnId: string | null }>;
export type CodexConductorSelectionReader = Readonly<{
  kind: 'start' | 'resume' | 'attach' | 'metadata';
  /** actual candidate history observed after native applied and before effects */
  coldHistory?: CodexConductorColdHistory;
  /** sequential, bounded metadata reads exist only while this selection verifier is running */
  read(method: SelectionReadMethod, params?: Readonly<Record<string, unknown>>): Promise<unknown>;
}>;
const selectionReads = new Set<string>(['config/read', 'experimentalFeature/list', 'account/read', 'model/list', codexConductorCachedReadback]);
export type CodexConductorAgentOptions = Readonly<{
  channel: Omit<CodexConductorChannelOptions, 'observe'>;
  selection: Selection;
  conductorId: string;
  /** independently admitted place, project and actual native birth for browser question provenance */
  questionScope: Pick<CodexConductorAnswerScope, 'placeId' | 'projectId' | 'native'>;
  model: ModelSetting;
  /** only the already-approved reachable role catalog */
  catalog: readonly ModelInfo[];
  current(): boolean;
  /** reclaim only an independently reconciled exact cut; no tool effects in this callback */
  activate(cut: CodexConductorChannelCut, threadId?: string, turnId?: string): boolean | Promise<boolean>;
  /** independently verify native profile, account, catalog and selected thread readback */
  verifySelection(snapshot: unknown, owner: CodexConductorRoleOwner, reader: CodexConductorSelectionReader): boolean | Promise<boolean>;
  /** revalidate before reserving a native write id and return its exact synchronous ownership fence */
  revalidateNative?(owner: CodexConductorRoleOwner): Promise<(() => boolean) | undefined>;
  /** durable admission callback must invoke the sole checked enqueue synchronously */
  withReleased(owner: CodexConductorRoleOwner, enqueue: () => undefined, write: CodexConductorRoleWrite, current: () => boolean,
    operator?: CodexConductorOperatorGrantBoundary): Promise<boolean>;
  /** record the exact callback dispatch before nominating its one-use synchronous release latch */
  withCallbackReply(owner: CodexConductorRoleOwner, callback: CodexConductorChannelCallback, write: CodexConductorRoleCallbackWrite, enqueue: () => undefined): boolean;
  capture: (conductorId: string, signal: AbortSignal) => HandoffState | Promise<HandoffState>;
  dispatch(call: CodexConductorRoleCall): Promise<boolean>;
  /** explicitly authorize one durable operator answer and invoke the sole checked writer */
  answer(question: CodexConductorRoleQuestion, answers: Readonly<Record<string, string>>, enqueue: () => undefined,
    capability: CodexConductorBrowserAnswer, write: CodexConductorRoleAnswerWrite, current: () => boolean): Promise<boolean>;
  /** settle only the exact later authenticated native resolution, never a local submission */
  resolveAnswer(question: CodexConductorRoleQuestion, frame: CodexConductorAnswerResolution): boolean;
  /** journal retains an unknown attempt; the adapter cannot retry it */
  compact?: (operation: CodexConductorRoleCompact) => Promise<boolean>;
  /** enables fixed pre-reservation metadata reads; only the local host correlator proves their source */
  captureCompactSource?: true;
  /** obtain the actual durable helper result before reserving a native compact line */
  prepareCompact?(owner: CodexConductorRoleOwner, request: Readonly<CompactRequest>,
    reader: CodexConductorCompactPreparationReader): Promise<object | undefined>;
  /** constructor-only host transport access; not a structured connection action or a model tool */
  installSidecar?(port: CodexConductorRoleSidecarPort): void;
  /** constructor-only cached continuity reader with no native write surface */
  installContinuity?(port: CodexConductorRoleContinuityPort): void;
  /** wait for the initial productive cut to be confirmed by the exact physical host */
  confirmEffects?: true;
  restoration?: ContextOptions['restoration'];
  applied?: (owner: CodexConductorRoleOwner, observation: Readonly<Record<string, unknown>>, sequence: number) => boolean | Promise<boolean>;
  /** independent journal consumers may retain exact content-free native lifecycle observations */
  observeLifecycle?: (turn: CodexConductorRoleTurn, event: Readonly<{ type: 'started' | 'terminal' | 'compacted'; status?: string; itemId?: string; sequence: number }>) => undefined;
  /** persist only an exact accepted terminal with its callback and effect prerequisites settled */
  observeCursor?(sequence: number): void;
  /** only the private accepted queue and actual native ack/item can attribute operator history */
  promptProvenance?: CodexConductorPromptProvenance;
  emit(event: StructuredEvent): void;
}>;

type ProgressItem = { kind: 'thinking' | 'assistant'; text: string } | { kind: 'command'; item: TranscriptTool }
  | { kind: 'complete' };
type Execution = { kind: 'prompt' | 'compact' | 'reattach'; turn?: CodexConductorRoleTurn; terminal?: true; acknowledged?: true; answer?: string;
  progress?: Map<string, ProgressItem>;
  applied?: true; compacted?: true; terminalSequence?: number; outcome?: 'done' | 'cancelled' | 'failed'; cancelResult?: (interrupted: boolean) => void;
  operatorPrompt?: { pending: CodexConductorPendingOperatorPrompt; item?: Readonly<{ id: string; turnId: string; wire: unknown }>; saved?: true; ambiguous?: true } };

// settle only the genuine turn-start response plus the exact observed native user item, in either arrival order
function commitOperatorPrompt(active: Execution): void {
  const proof = active.operatorPrompt;
  if (active.acknowledged !== true || active.turn === undefined || proof?.item?.turnId !== active.turn.turnId || proof.ambiguous || proof.saved) return;
  if (proof.pending.commit(active.turn.turnId, proof.item.wire)) proof.saved = true;
}
type HeldQuestion = { callback: CodexConductorChannelCallback; identity: CodexConductorRoleQuestion; native: NativeCodexQuestionRequest; submitting: boolean; attempted: boolean };
type HeldRefresh = Readonly<{ callback: CodexConductorChannelCallback; owner: CodexConductorRoleOwner; active: Execution | undefined;
  turn: CodexConductorRoleTurn | undefined; phase: 'selection' | 'ready' }>;
type PreparedCallbackReply = Readonly<{ write: CodexConductorRoleCallbackWrite; result: Readonly<Record<string, unknown>> }>;

// reject a noncanonical opaque id without using it as authority
function id(value: unknown): value is string { return typeof value === 'string' && nativeId.test(value); }

// require the selected bounded conversation identity
function threadOf(value: unknown): Record<string, unknown> | undefined {
  return isObject(value) && isObject(value.thread) && id(value.thread.id) ? value.thread : undefined;
}

// durable admission receives only the exact prepared identity and digest, never raw user input
function writeOf(reservation: CodexConductorRequestReservation, method: CodexConductorRoleWrite['method']): CodexConductorRoleWrite {
  return Object.freeze({ method, id: reservation.id, lineSha256: createHash('sha256').update(reservation.line).digest('hex') });
}

// detach exact callback bytes from mutable gateway values without running serialization hooks
function prepareCallbackReply(callback: CodexConductorChannelCallback, result: unknown): PreparedCallbackReply | undefined {
  const id = callback.request.id;
  // the holder accepts only actual numeric native callbacks and object results
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || !isObject(result)) return undefined;
  let nodes = maxCallbackNodes;
  let bytes = maxCallbackBytes;
  // account for strings before serializing the bounded json tree
  const copyText = (value: string): string => {
    // avoid scanning text that cannot fit regardless of encoding
    if (value.length > bytes || (bytes -= Buffer.byteLength(value)) < 0) throw new Error(unavailable);
    return value;
  };
  // clone only plain json data and retain the wire encoder's key order
  const copy = (value: unknown, depth: number): unknown => {
    // bounded depth also rejects cycles without retaining the caller's graph
    if (--nodes < 0 || depth > 8) throw new Error(unavailable);
    // no bigints, non-finite numbers or undefined values can become native json
    if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
    // account for caller-provided text before allocating the detached line
    if (typeof value === 'string') return copyText(value);
    // reject all other primitives and serialization hooks
    if (typeof value !== 'object') throw new Error(unavailable);
    const keys = Reflect.ownKeys(value);
    // reject array holes, extra properties and accessor values
    if (Array.isArray(value)) {
      // only ordinary bounded arrays can encode the exact native element sequence
      if (Object.getPrototypeOf(value) !== Array.prototype || value.length > nodes || keys.length !== value.length + 1) throw new Error(unavailable);
      const items: unknown[] = [];
      // read own data descriptors only and preserve canonical element order
      for (let index = 0; index < value.length; index++) {
        const field = Object.getOwnPropertyDescriptor(value, String(index));
        // never invoke an accessor to obtain callback bytes
        if (field === undefined || !Object.hasOwn(field, 'value')) throw new Error(unavailable);
        items.push(copy(field.value, depth + 1));
      }
      return Object.freeze(items);
    }
    const proto = Object.getPrototypeOf(value);
    // custom prototypes and excess fields cannot add hidden reply state
    if (proto !== Object.prototype && proto !== null || keys.length > nodes) throw new Error(unavailable);
    const fields: Record<string, unknown> = Object.create(null);
    // preserve own keys including names that would otherwise invoke prototype setters
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      // no symbols, non-json fields or caller getters are consulted
      if (typeof key !== 'string' || field?.enumerable !== true || !Object.hasOwn(field, 'value')) throw new Error(unavailable);
      fields[copyText(key)] = copy(field.value, depth + 1);
    }
    return Object.freeze(fields);
  };
  try {
    const frozen = copy(result, 0) as Readonly<Record<string, unknown>>;
    const line = JSON.stringify({ id, result: frozen });
    // bound the actual native bytes as well as pre-encoding input
    if (Buffer.byteLength(line) > maxCallbackBytes) return undefined;
    return Object.freeze({ result: frozen, write: Object.freeze({ method: null, id, lineSha256: createHash('sha256').update(line).digest('hex') }) });
  } catch { return undefined; }
}

// collect the verified recent tail without replaying requests or inventing older history
async function readHistory(read: (method: string, params: unknown) => Promise<unknown>, threadId: string) {
  const reading = collectCodexConductorHistoryTail(threadId);
  // each page continues only from the preceding native response
  for (let params = reading.next(); params !== undefined; params = reading.next()) reading.append(await read('thread/turns/list', params));
  const tail = reading.finish();
  const history = codexHistory(tail.turns);
  // the browser must not present a bounded tail as complete transcript history
  const items: typeof history.items = tail.olderHistoryOmitted === true
    ? [{ id: `rac:retained-history-tail:${threadId}`, kind: 'notice', tone: 'info', text: 'Earlier history is not shown.' }, ...history.items]
    : history.items;
  return { ...history, items, tail };
}

/** compose the protected role channel without exposing ordinary native fanouts */
export async function connectCodexConductorAgent(options: CodexConductorAgentOptions): Promise<StructuredConnection> {
  const withCallbackReply = options.withCallbackReply;
  // never open a role transport without its exact callback admission boundary
  if (typeof withCallbackReply !== 'function') throw new Error(unavailable);
  const selection = structuredClone(options.selection);
  const model = structuredClone(options.model);
  const catalog = structuredClone(options.catalog);
  const questionScope = structuredClone(options.questionScope);
  const contextOwner = Symbol('exact conductor context owner');
  const lifetime = new AbortController();
  let channel: CodexConductorChannel | undefined;
  let owner: CodexConductorRoleOwner | undefined;
  let context: CodexConductorContextRefresh | undefined;
  let phase: 'observer' | 'selection' | 'ready' | 'refusing' | 'closed' = 'observer';
  let execution: Execution | undefined;
  let admission = false;
  let compactAdmission = false;
  let continuityReading = false;
  let observerRevision = 0;
  let liveSemanticRevision = 0;
  let turnSequence = 0;
  let activationCut = 0;
  let pendingRefresh: HeldRefresh | undefined;
  let pendingApplied = false;
  let appliedWork: Promise<void> | undefined;
  let resumeApplied = false;
  const questions = new Map<string, HeldQuestion>();
  const pendingTools = new Map<CodexRpcId, { callback: CodexConductorChannelCallback; replySuccess?: boolean }>();
  let transcriptBuffer: StructuredEvent[] | undefined;

  // live attach frames may coalesce with activation before history is published
  const emit = (event: StructuredEvent): void => {
    if (transcriptBuffer === undefined) { options.emit(event); return; }
    if (transcriptBuffer.length >= 256) throw new Error(unavailable);
    transcriptBuffer.push(event);
  };

  // clear current activity without pretending an unfinished item's operation succeeded
  const clearProgress = (active?: Execution): void => {
    if (active?.progress !== undefined) {
      for (const [id, item] of active.progress) {
        if (item.kind === 'thinking') emit({ type: 'transcript', item: { id, kind: 'thinking', text: item.text } });
      }
      active.progress.clear();
    }
  };

  // compare the live host assertion at every effect boundary
  const owns = (): boolean => {
    try { return phase !== 'refusing' && phase !== 'closed' && !lifetime.signal.aborted && options.current() === true; } catch { return false; }
  };

  let cursor = options.channel.after;
  let cursorHeld = false;
  // checkpoint a completed recipient only after the channel has committed the actual frame sequence
  const checkpoint = (sequence: number | undefined): void => {
    const pipe = channel;
    if (sequence === undefined || options.observeCursor === undefined || pipe === undefined) return;
    queueMicrotask(() => {
      if (cursorHeld || !owns() || channel !== pipe || phase !== 'ready' || execution !== undefined || questions.size !== 0 || pendingTools.size !== 0
          || pendingRefresh !== undefined || pendingApplied || sequence <= cursor || sequence > pipe.snapshot().cut) return;
      try {
        options.observeCursor?.(sequence);
        cursor = sequence;
      } catch { close(); }
    });
  };

  // read actual metadata through this selected controller without exporting its rpc writer
  const verify = async (snapshot: unknown, binding: CodexConductorRoleOwner, kind: CodexConductorSelectionReader['kind'],
    coldHistory?: CodexConductorColdHistory): Promise<boolean> => {
    const pipe = channel;
    const selectedPhase = phase;
    let open = true;
    let reading = false;
    let reads = 0;
    // retained verifier functions cannot read another epoch or outlive this exact observation
    const current = (): boolean => open && pipe !== undefined && channel === pipe && owner === binding && phase === selectedPhase && owns();
    const reader: CodexConductorSelectionReader = Object.freeze({ kind, ...(coldHistory === undefined ? {} : { coldHistory }),
      // the channel and holder independently reject overridden or unbounded metadata parameters
      async read(method: SelectionReadMethod, params: Readonly<Record<string, unknown>> = {}) {
        // a verifier cannot multiply requests or interleave two native metadata observations
        if (!current() || reading || !selectionReads.has(method)) throw new Error(unavailable);
        // exhaustion is a held verification, not an invitation to use an alternate channel
        if (reads >= maxSelectionReads) { close(); throw new Error(unavailable); }
        const selected = { ...structuredClone(params) };
        // thread-bound readback cannot replace the actual selected protected conversation
        if (method === 'experimentalFeature/list' || method === codexConductorCachedReadback) {
          // a caller-selected thread cannot replace the bound observation
          if (selected.threadId !== undefined && selected.threadId !== binding.threadId) throw new Error(unavailable);
          selected.threadId = binding.threadId;
        }
        reading = true;
        reads += 1;
        let timer: NodeJS.Timeout | undefined;
        try {
          const response = selectedPhase === 'observer' ? pipe!.read(method, selected) : pipe!.request(method, selected);
          const expired = new Promise<never>((_resolve, reject) => {
            // this deadline covers only a metadata rpc and never answers or dismisses a question
            timer = setTimeout(() => { close(); reject(new Error(unavailable)); }, options.channel.metadataMs ?? 5000);
          });
          const result = await Promise.race([response, expired]);
          // no awaited metadata result can carry an expired selection forward
          if (!current()) throw new Error(unavailable);
          return result;
        } finally {
          // cancel only this metadata timer and preserve the native question's lifetime
          if (timer !== undefined) clearTimeout(timer);
          reading = false;
        }
      }
    });
    try { return await options.verifySelection(snapshot, binding, reader) === true && current() && !reading; }
    finally {
      open = false;
      // an unawaited metadata observation cannot outlive verification or advance readiness
      if (reading) close();
    }
  };

  // clear local authority before delivering external revocation
  const closed = (): void => {
    if (phase === 'closed') return;
    phase = 'closed';
    context?.disconnect(contextOwner);
    lifetime.abort();
    execution?.cancelResult?.(false);
    questions.clear();
    pendingTools.clear();
    const published = transcriptBuffer === undefined;
    transcriptBuffer = undefined;
    // a failed provisional attach must not disclose any buffered presentation
    if (published) { try { clearProgress(execution); } catch { /* presentation cannot delay revocation */ } }
  };

  // an explicit close or completed terminal exchange retires only this authenticated controller
  const retire = (): void => { closed(); channel?.close(); };

  // other local continuations may not overtake the host's terminal refusal acknowledgement
  const close = (): void => {
    // the channel itself still revokes immediately on external transport loss
    if (phase !== 'refusing') retire();
  };

  // permit at most one synchronous reply after exact durable admission and current source checks
  const replyCallback = (binding: CodexConductorRoleOwner, callback: CodexConductorChannelCallback, prepared: PreparedCallbackReply,
    current: () => boolean, send: () => boolean): boolean => {
    const pipe = channel;
    // metadata is not permission and may never follow a changed physical controller
    const live = (): boolean => owner === binding && pipe !== undefined && channel === pipe && owns() && current();
    let open = true;
    let nominated = false;
    let invalid = false;
    let attempted = false;
    // nomination is a latch so denial or a synchronous throw never emits socket bytes
    const enqueue = (): undefined => {
      // retained or repeated nomination cannot turn a refusal into success
      if (!open || nominated || !live()) {
        invalid = true;
        // a late duplicate can hold its original recipient but not a later turn
        if (attempted && live()) close();
        throw new Error(unavailable);
      }
      nominated = true;
      return undefined;
    };
    try {
      // verify ownership before exposing exact request coordinates to the trusted factory
      if (!live()) return false;
      const admitted: unknown = withCallbackReply(binding, callback, prepared.write, enqueue);
      open = false;
      // an asynchronous result may not complete synchronous native admission
      if (admitted instanceof Promise) void admitted.catch(() => undefined);
      // send only after a positive nomination and a fresh live fence without an async gap
      if (admitted !== true || !nominated || invalid || !live()) return false;
      attempted = true;
      // a failed or drifted transport enqueue may be uncertain and is never retried
      if (send() !== true || !live()) { close(); return false; }
      return true;
    } catch {
      // only a potentially attempted socket enqueue requires uncertainty retirement here
      if (attempted) close();
      return false;
    } finally { open = false; }
  };

  // the original live turn or exact cold selection must still own this refresh
  const currentRefresh = (refresh: HeldRefresh): boolean => pendingRefresh === refresh && phase === refresh.phase
    && execution === refresh.active && execution?.turn === refresh.turn && refresh.active?.terminal !== true && !pendingApplied;

  // an accepted turn result and its native notification must identify the same exact execution
  const startTurn = (value: unknown, active: Execution): CodexConductorRoleTurn => {
    if (owner === undefined || context === undefined || !isObject(value) || !id(value.id) || value.status !== 'inProgress'
      || execution !== active || !owns()) throw new Error(unavailable);
    if (active.turn !== undefined) {
      if (active.turn.turnId !== value.id) throw new Error(unavailable);
      return active.turn;
    }
    const turn = Object.freeze({ ...owner, turnId: value.id, turnSequence: ++turnSequence });
    if (!context.observeTurn(contextOwner, turn.turnId)) throw new Error(unavailable);
    active.turn = turn;
    if (active.kind !== 'reattach') emit({ type: 'turn', turn: { type: 'started' } });
    return turn;
  };

  // bound streaming rows without letting late deltas re-open completed items
  const rememberProgress = (active: Execution, itemId: string, item: ProgressItem): boolean => {
    const rows = active.progress ??= new Map();
    if (!rows.has(itemId) && rows.size >= maxProgressItems) return false;
    rows.set(itemId, item);
    return true;
  };

  // project normal codex deltas scoped to this authenticated native turn
  const progressDelta = (method: string, params: Record<string, unknown>, active: Execution): void => {
    if (!id(params.itemId) || typeof params.delta !== 'string' || params.delta.length === 0) return;
    const previous = active.progress?.get(params.itemId);
    if (method === 'item/commandExecution/outputDelta') {
      // do not invent a command row for a delta without its item snapshot
      if (previous?.kind === 'command') {
        previous.item = { ...previous.item, output: bounded((previous.item.output ?? '') + params.delta) };
        emit({ type: 'transcript', item: previous.item });
      }
      return;
    }
    const kind = method === 'item/agentMessage/delta' ? 'assistant' : 'thinking';
    // some native streams provide a delta before a displayable initial item
    if (previous !== undefined && previous.kind !== kind) return;
    const text = bounded((previous?.text ?? '') + params.delta);
    if (!rememberProgress(active, params.itemId, { kind, text })) return;
    emit({ type: 'transcript', item: kind === 'assistant' ? { id: params.itemId, kind: 'message', role: 'assistant', text }
      : { id: params.itemId, kind: 'thinking', text, live: true } });
  };

  // use the same native transcript projection as ordinary codex plus exact live item ownership
  const progressItem = (value: unknown, completed: boolean, active: Execution): void => {
    if (!isObject(value)) return;
    const item = codexTranscriptItem(value);
    // preserve displayable snapshots that do not qualify as bounded streaming identities
    if (!id(value.id)) {
      if (item !== undefined && (completed || value.type !== 'contextCompaction')) emit({ type: 'transcript', item });
      return;
    }
    const previous = active.progress?.get(value.id);
    if (completed) {
      if (item !== undefined) {
        // if native omits the final command output, keep the exact deltas already observed
        const display = item.kind === 'tool' && previous?.kind === 'command' && item.output === undefined
          ? { ...item, output: previous.item.output } : item;
        emit({ type: 'transcript', item: display });
      }
      else if (previous?.kind === 'thinking') emit({ type: 'transcript', item: { id: value.id, kind: 'thinking', text: previous.text } });
      // exact completion wins over any later delta with the same native id
      if (previous !== undefined || ['reasoning', 'agentMessage', 'commandExecution'].includes(String(value.type))) {
        rememberProgress(active, value.id, { kind: 'complete' });
      }
      return;
    }
    // retain the first exact streamed item without replacing a newer frontier
    if (previous !== undefined) return;
    if (value.type === 'reasoning') {
      const text = item?.kind === 'thinking' ? item.text : '';
      if (rememberProgress(active, value.id, { kind: 'thinking', text })) {
        emit({ type: 'transcript', item: { id: value.id, kind: 'thinking', text, live: true } });
      }
      return;
    }
    if (value.type === 'commandExecution' && item?.kind === 'tool' && item.state === 'running') rememberProgress(active, value.id, { kind: 'command', item });
    if (value.type === 'agentMessage' && item?.kind === 'message') rememberProgress(active, value.id, { kind: 'assistant', text: item.text });
    // a compaction start cannot announce completed compaction
    if (item !== undefined && value.type !== 'contextCompaction') emit({ type: 'transcript', item });
  };

  // bind context capture and typed refresh output to the same observed callback
  const bind = (epoch: number, threadId: string): CodexConductorRoleOwner => {
    if (owner !== undefined) throw new Error(unavailable);
    owner = Object.freeze({ holderId: options.channel.holderId, generation: options.channel.generation, epoch, threadId });
    context = new CodexConductorContextRefresh({ owner: contextOwner, conductorId: options.conductorId, threadId, capture: options.capture,
      async restoration(window, request) {
        const manual = execution?.kind === 'compact';
        const cold = window.turnId === null;
        const staged = await options.restoration?.(window, request);
        // manual and cold restoration cannot invent a generation after dispatch
        if ((manual || cold) && (staged?.generation === undefined || staged.generation === ''
          || manual && staged.historicalContext === undefined
          || cold && selection.kind === 'resume' && selection.params.racSandboxTransition !== undefined
            && staged.generation !== selection.params.racSandboxTransition.restoreGeneration)) throw new Error(unavailable);
        // restored historical text must retain the vetted lower-trust checkpoint shape
        if (staged?.historicalContext !== undefined && (staged.historicalContext.kind !== 'untrusted'
          || parseCodexHistoricalCheckpoint(staged.historicalContext.value) === undefined)) throw new Error(unavailable);
        return staged ?? {};
      },
      // the real channel is the only writer and the native callback must still be live
      respond(request, result) {
        const refresh = pendingRefresh;
        // preserve the selected callback and immutable context before asking for admission
        if (refresh === undefined || refresh.callback.request !== request || !currentRefresh(refresh)) throw new Error(unavailable);
        const prepared = prepareCallbackReply(refresh.callback, result);
        // only the actual pending native callback receives the frozen result
        if (prepared === undefined || !replyCallback(refresh.owner, refresh.callback, prepared, () => currentRefresh(refresh),
          () => channel?.result(refresh.callback, prepared.result) === true)) throw new Error(unavailable);
        return undefined;
      },
    });
    return owner;
  };

  // bind the browser display to the exact physical callback and authenticated controller cut
  const findQuestion = (callback: CodexConductorChannelCallback, turn: CodexConductorRoleTurn, cut = activationCut): HeldQuestion => {
    const native = nativeCodexQuestion(callback.request);
    if (native === undefined || native.threadId !== turn.threadId || native.turnId !== turn.turnId) throw new Error(unavailable);
    const display = { ownerAgentId: options.conductorId, ...questionScope, holderId: turn.holderId, generation: turn.generation,
      epoch: turn.epoch, cut, frame: callback.sequence };
    const questionId = codexConductorQuestionPresentation(display, callback.request);
    // an invalid scope or native presentation can never receive a browser route
    if (questionId === undefined) throw new Error(unavailable);
    const observation = Object.freeze({ ...display, native: Object.freeze({ ...questionScope.native }), questionId });
    const identity = Object.freeze({ ...turn, id: questionId, nativeRequestId: callback.request.id, itemId: native.itemId, sequence: callback.sequence,
      request: callback.request, observation });
    return { identity, native, callback, submitting: false, attempted: false };
  };

  // there is no expiry, dismissal or default selection on a native operator question
  const publishQuestion = (question: HeldQuestion): void => {
    const first = question.native.questions[0]!;
    const only = question.native.questions.length === 1;
    emit({ type: 'question', question: { id: question.identity.id, text: only ? first.question : `Codex asks ${question.native.questions.length} questions`,
      field: only && first.options.length !== 0 ? { kind: 'choice', choices: first.options.map(value => value.label), descriptions: first.options.map(value => value.description) }
        : { kind: 'text', multiline: true }, nativeFields: question.native.questions } });
  };

  // synchronize only an actual live native refresh and an exact typed applied receipt
  const refresh = (callback: CodexConductorChannelCallback): void => {
    const selected = context;
    const active = execution;
    // cold resume has no turn; every other refresh belongs to its original active turn
    if (selected === undefined || owner === undefined || pendingRefresh !== undefined || !owns() || phase !== 'selection' && phase !== 'ready'
      || (phase === 'selection' ? selection.kind !== 'resume' || active !== undefined
        : active?.turn === undefined || active.terminal)) throw new Error(unavailable);
    const refresh = Object.freeze({ callback, owner, active, turn: active?.turn, phase });
    pendingRefresh = refresh;
    void selected.handleRequest(contextOwner, callback.request).then(async outcome => {
      // a stale capture cannot answer or refuse any later callback
      if (!owns() || !currentRefresh(refresh)) return;
      if (outcome === 'sent') return;
      // only a known pre-write refusal may use the terminal acknowledgement path
      if (outcome === 'refused' && channel !== undefined) {
        phase = 'refusing';
        // fence local effects without revoking the channel before the host's terminal response
        try { await channel.refuseRefresh(callback); } catch { /* terminal transport loss remains held */ }
        retire();
        return;
      }
      // uncertain or refused restoration cannot issue another role turn
      close();
    }, close);
  };

  // use only authenticated live callbacks and never hand the gateway a generic RPC writer
  const tool = (callback: CodexConductorChannelCallback, turn: CodexConductorRoleTurn): void => {
    const request = callback.request;
    const params = request.params;
    const binding = owner;
    const active = execution;
    // the tool must belong to the exact authenticated execution that observed it
    if (binding === undefined || active?.turn !== turn || pendingTools.size >= maxFrameCallbacks || pendingTools.has(request.id)
      || !isObject(params) || params.threadId !== turn.threadId || params.turnId !== turn.turnId || !id(params.tool) || !id(params.callId)
      || params.namespace != null && !id(params.namespace) || !Object.hasOwn(params, 'arguments')) throw new Error(unavailable);
    const pending: { callback: CodexConductorChannelCallback; replySuccess?: boolean } = { callback };
    pendingTools.set(request.id, pending);
    let released = false;
    // same id text cannot rebind a tool to a different native execution object
    const recipient = (): boolean => owns() && phase === 'ready' && execution === active && active.turn === turn && active.terminal !== true
      && pendingTools.get(request.id) === pending;
    const canDispatch = (): boolean => !released && recipient() && execution?.kind !== 'compact' && pendingRefresh === undefined && !pendingApplied && questions.size === 0;
    // same-turn output may still drain if a new operator question blocks further admission
    const enqueue = (result: unknown): boolean => {
      // duplicate release and retired recipients have no writer
      if (released || !recipient()) return false;
      released = true;
      const prepared = prepareCallbackReply(callback, result);
      // even content-free refusals require the exact methodless reply grant
      if (prepared === undefined || !isObject(prepared.result) || typeof prepared.result.success !== 'boolean'
        || !replyCallback(binding, callback, prepared, recipient,
        () => channel?.result(callback, prepared.result) === true)) { close(); return false; }
      pending.replySuccess = prepared.result.success;
      return true;
    };
    // a live but held caller gets only a constant content-free refusal
    if (!canDispatch()) { enqueue(refusal); return; }
    const call = Object.freeze({ ...turn, callId: params.callId, nativeRequestId: request.id, name: params.tool, arguments: params.arguments,
      ...(typeof params.namespace === 'string' ? { namespace: params.namespace } : {}), canDispatch, enqueue });
    void options.dispatch(call).then(ok => {
      if (recipient() && (!ok || !released)) close();
    }, () => {
      // a stale failed gateway may not retire the replacement callback or turn
      if (recipient()) close();
    });
  };

  // project structured transcript and terminal state from the exact native live turn
  const notice = (frame: CodexConductorChannelFrame): void => {
    const message = frame.message;
    if (message.kind !== 'notification' || owner === undefined || !isObject(message.params)) return;
    const params = message.params;
    if (params.threadId !== owner.threadId) return;
    if (message.method === codexConductorRefreshApplied) {
      if (pendingRefresh === undefined || pendingApplied || context?.handleApplied(contextOwner, message) !== true) throw new Error(unavailable);
      const applied = pendingRefresh;
      const cold = params.turnId === null;
      const active = execution;
      const digests = typeof params.windowId === 'string' ? context.appliedDigests(contextOwner, cold ? null : String(params.turnId), params.windowId) : undefined;
      // callback-provided hashes never replace commitments to the actual application bytes sent
      if (digests === undefined) throw new Error(unavailable);
      pendingApplied = true;
      appliedWork = Promise.resolve(options.applied?.(owner, Object.freeze({ ...params, liveDigest: digests.liveDigest,
        historicalDigest: digests.historicalDigest }), frame.sequence) ?? (!cold && active?.kind !== 'compact')).then(ok => {
        if (!owns() || pendingRefresh !== applied) return;
        if (ok !== true) { close(); return; }
        pendingRefresh = undefined; pendingApplied = false;
        if (cold) resumeApplied = true;
        if (!cold && active !== undefined) active.applied = true;
      }, close);
      return;
    }
    const active = execution;
    if (active === undefined) return;
    // the socket can deliver a response and user item together before the response continuation establishes the turn
    if (message.method === 'item/completed' && !active.terminal && active.operatorPrompt !== undefined && id(params.turnId)) {
      const user = codexConductorOperatorUserItem(params.item);
      const proof = active.operatorPrompt;
      if (user !== undefined && user.clientId === proof.pending.clientId) {
        if (proof.item !== undefined && (proof.item.id !== user.id || proof.item.turnId !== params.turnId)) proof.ambiguous = true;
        else proof.item = Object.freeze({ id: user.id, turnId: params.turnId, wire: params.item });
        if (owns()) commitOperatorPrompt(active);
      }
    }
    if (message.method === 'turn/started') {
      const turn = startTurn(params.turn, active);
      options.observeLifecycle?.(turn, Object.freeze({ type: 'started', sequence: frame.sequence }));
      return;
    }
    const turn = active.turn;
    if (turn === undefined || active.terminal) return;
    // only the authenticated current turn can advance the role's context meter
    if (message.method === 'thread/tokenUsage/updated' && params.turnId === turn.turnId) {
      const usage = codexAgentUsage(params.tokenUsage);
      // missing native counters are unknown, not a fabricated empty context
      if (usage !== undefined) emit({ type: 'usage', usage });
    } else if (message.method === 'serverRequest/resolved') {
      // close only the concrete native resolution, never the local answer attempt
      for (const [key, question] of questions) {
        if (question.identity.nativeRequestId !== params.requestId) continue;
        // durable settlement must consume this exact later native observation before the ui closes
        if (options.resolveAnswer(question.identity, Object.freeze({ sequence: frame.sequence, message })) !== true) throw new Error(unavailable);
        questions.delete(key);
        emit({ type: 'question-closed', id: key });
      }
    } else if ((message.method === 'item/started' || message.method === 'item/completed') && params.turnId === turn.turnId) {
      // use only the genuine post-reply tool item after the holder's durable receipt
      if (message.method === 'item/completed' && isObject(params.item) && params.item.type === 'dynamicToolCall') {
        const matches = [...pendingTools].filter(([, pending]) => codexConductorToolCompletion(params, pending.callback.request));
        const match = matches.length === 1 ? matches[0] : undefined;
        // detach only this controller so the existing holder can reconcile actual gateway outcomes
        if (match !== undefined && codexConductorToolCancellation(params.item)) {
          close();
          return;
        }
        if (match !== undefined && match[1].replySuccess !== undefined && match[1].replySuccess === params.item.success) pendingTools.delete(match[0]);
      }
      progressItem(params.item, message.method === 'item/completed', active);
      if (message.method === 'item/completed' && active.kind === 'compact' && isObject(params.item) && params.item.type === 'contextCompaction' && id(params.item.id)) {
        if (active.compacted) throw new Error(unavailable);
        active.compacted = true;
        options.observeLifecycle?.(turn, Object.freeze({ type: 'compacted', sequence: frame.sequence, itemId: params.item.id }));
      }
      if (message.method === 'item/completed' && isObject(params.item) && params.item.type === 'agentMessage' && params.item.phase === 'final_answer' && typeof params.item.text === 'string') {
        active.answer = params.item.text.slice(0, 128 * 1024);
      }
    } else if (params.turnId === turn.turnId && (message.method === 'item/agentMessage/delta' || message.method === 'item/reasoning/summaryTextDelta'
        || message.method === 'item/reasoning/textDelta' || message.method === 'item/commandExecution/outputDelta')) {
      progressDelta(message.method, params, active);
    } else if (message.method === 'turn/completed' && isObject(params.turn) && params.turn.id === turn.turnId) {
      const status = params.turn.status;
      if (!['completed', 'interrupted', 'failed'].includes(String(status)) || pendingRefresh !== undefined && !pendingApplied || questions.size !== 0) throw new Error(unavailable);
      active.terminal = true;
      active.terminalSequence = frame.sequence;
      // closing delivery for an unresolved tool is not evidence of its native result
      if (pendingTools.size !== 0) cursorHeld = true;
      pendingTools.clear();
      context?.observeTurn(contextOwner, undefined);
      const outcome = status === 'completed' ? 'done' : status === 'interrupted' ? 'cancelled' : 'failed';
      active.outcome = outcome;
      const answer = active.answer ?? '';
      options.observeLifecycle?.(turn, Object.freeze({ type: 'terminal', sequence: frame.sequence, status: String(status) }));
      clearProgress(active);
      active.cancelResult?.(outcome === 'cancelled');
      emit({ type: 'transcript', item: { id: `${turn.turnId}:settled`, kind: 'settled', outcome } });
      emit({ type: 'turn', turn: outcome === 'done' ? { type: 'settled', message: answer } : outcome === 'cancelled' ? { type: 'aborted' } : { type: 'failed' } });
      if (active.kind !== 'compact' && active.acknowledged) {
        execution = undefined;
        checkpoint(active.terminalSequence);
      }
    }
  };

  // a replayed tool or refresh frame is evidence only, never an authority source
  const observe = (frame: CodexConductorChannelFrame): undefined => {
    if (frame.origin === 'observer') {
      const message = frame.message;
      if (message.kind === 'request' || message.kind === 'notification' && /^(?:turn\/|item\/|serverRequest\/|thread\/contextRefresh)/u.test(message.method)) observerRevision += 1;
      return undefined;
    }
    if (!owns()) throw new Error(unavailable);
    // pure metadata responses do not change the selected main turn frontier
    if (frame.message.kind === 'request' || frame.message.kind === 'notification'
        && /^(?:turn\/|item\/|serverRequest\/|thread\/contextRefresh)/u.test(frame.message.method)) liveSemanticRevision++;
    const callback = frame.callback;
    if (callback === undefined) { notice(frame); return undefined; }
    const request = callback.request;
    if (request.method === codexConductorRefreshRequest) { refresh(callback); return undefined; }
    const turn = execution?.turn;
    if (phase !== 'ready' || turn === undefined || execution?.terminal) throw new Error(unavailable);
    if (request.method === toolMethod) { tool(callback, turn); return undefined; }
    if (request.method !== questionMethod || execution?.kind === 'compact' || questions.size >= maxFrameCallbacks) throw new Error(unavailable);
    const question = findQuestion(callback, turn);
    if (questions.has(question.identity.id)) throw new Error(unavailable);
    questions.set(question.identity.id, question);
    publishQuestion(question);
    return undefined;
  };

  try {
    const transition = selection.kind === 'resume' ? selection.params.racSandboxTransition : undefined;
    const checkedTransition = transition === undefined ? undefined : codexConductorSandboxTransitionRequestSchema.safeParse(transition);
    // only the sealed holder's exact optional cold selector expands the ordinary two-field resume
    if (!owns() || selection.kind === 'resume' && (!id(selection.params.threadId) || selection.params.contextRefreshSource !== codexConductorContextSource
      || Object.keys(selection.params).length !== (transition === undefined ? 2 : 3) || options.restoration === undefined || options.applied === undefined
      || checkedTransition !== undefined && (!checkedTransition.success || checkedTransition.data.holderId !== options.channel.holderId
        || checkedTransition.data.previousPolicySha256 === checkedTransition.data.nextPolicySha256))) throw new Error(unavailable);
    channel = await connectCodexConductorChannel({ ...options.channel, observe,
      // close local authority before retiring any server-side gateway permit
      revoke(retired) { closed(); return options.channel.revoke(retired); } });
    const pipe = channel;
    if (!owns()) throw new Error(unavailable);
    if (selection.kind === 'attach') {
      if (!id(selection.threadId)) throw new Error(unavailable);
      await pipe.catchUp();
      const frontier = observerRevision;
      const snapshot = await pipe.read('thread/read', { threadId: selection.threadId, includeTurns: false });
      if (threadOf(snapshot)?.id !== selection.threadId) throw new Error(unavailable);
      const history = await readHistory((method, params) => pipe.read(method, params), selection.threadId);
      const binding = bind(pipe.snapshot().epoch, selection.threadId);
      if (!await verify(snapshot, binding, 'attach') || !owns() || frontier !== observerRevision) throw new Error(unavailable);
      if (history.activeTurnId !== undefined) {
        const retained: Execution = { kind: 'reattach', acknowledged: true };
        execution = retained;
        startTurn({ id: history.activeTurnId, status: 'inProgress' }, retained);
        const running = history.tail.turns.find(turn => isObject(turn) && turn.id === history.activeTurnId);
        // exact observer history can seed a running command without publishing new activity or replaying a callback
        if (isObject(running) && Array.isArray(running.items)) {
          for (const value of running.items) {
            if (isObject(value) && id(value.id) && value.type === 'commandExecution' && value.status === 'inProgress') {
              const item = codexTranscriptItem(value);
              if (item?.kind === 'tool') rememberProgress(retained, value.id, { kind: 'command', item });
            }
          }
        }
      }
      let selectedQuestions: HeldQuestion[] = [];
      if (!await pipe.activate(async cut => {
        if (frontier !== observerRevision || cut.epoch !== binding.epoch || cut.questions.length > maxFrameCallbacks) return false;
        const active = execution?.turn;
        if (cut.questions.length > 0 && active === undefined) return false;
        selectedQuestions = cut.questions.map(callback => findQuestion(callback, active!, cut.cut));
        if (new Set(selectedQuestions.map(value => value.identity.id)).size !== selectedQuestions.length) return false;
        if (await options.activate(cut, binding.threadId, active?.turnId) !== true || !owns() || frontier !== observerRevision) return false;
        // install callback fences before the channel can release coalesced live frames
        for (const question of selectedQuestions) questions.set(question.identity.id, question);
        activationCut = cut.cut;
        transcriptBuffer = [];
        phase = 'ready';
        return true;
      })) throw new Error(unavailable);
      // replay history before any queued live presentation
      options.emit({ type: 'conversation', id: binding.threadId });
      options.emit({ type: 'history', items: history.items, conversationId: binding.threadId, activePrompt: history.activePrompt, previewAnswer: history.previewAnswer });
      const buffered = transcriptBuffer;
      transcriptBuffer = undefined;
      for (const question of selectedQuestions) {
        if (questions.get(question.identity.id) === question) publishQuestion(question);
      }
      for (const event of buffered ?? []) options.emit(event);
    } else {
      const initializing = pipe.snapshot();
      if (initializing.cut !== 0 || !await pipe.activate(async cut => cut.cut === 0 && cut.questions.length === 0 && await options.activate(cut) === true && owns())) throw new Error(unavailable);
      phase = 'selection';
      const initialized = await pipe.request('initialize', { clientInfo: { name: 'rac-conductor', version: '1' }, capabilities: { experimentalApi: true } });
      // app-server must acknowledge the sealed role home before selection
      if (!owns() || !isObject(initialized) || initialized.codexHome !== '/role/home') throw new Error(unavailable);
      pipe.initialized();
      if (selection.kind === 'resume') {
        if (!id(selection.params.threadId) || options.restoration === undefined || options.applied === undefined) throw new Error(unavailable);
        bind(initializing.epoch, selection.params.threadId);
        if (context?.beginResume(contextOwner) !== true) throw new Error(unavailable);
      }
      const response = await pipe.request(selection.kind === 'resume' ? 'thread/resume' : 'thread/start', selection.params);
      const thread = threadOf(response);
      if (thread === undefined || !id(thread.id)) throw new Error(unavailable);
      if (selection.kind === 'resume') {
        await appliedWork;
        if (owner?.threadId !== thread.id || !resumeApplied || pendingApplied || !owns()) throw new Error(unavailable);
      }
      const binding = owner ?? bind(initializing.epoch, thread.id);
      const history = selection.kind === 'resume' ? await readHistory((method, params) => pipe.request(method, params), binding.threadId) : undefined;
      let coldHistory: CodexConductorColdHistory | undefined;
      // reject unresolved old work before publishing any new selection authority
      if (history !== undefined) {
        const tip = history.tail.turns.at(-1);
        if (!owns() || history.activePrompt || isObject(tip) && tip.status === 'inProgress') throw new Error(unavailable);
        coldHistory = Object.freeze({ cursor: pipe.snapshot().cut, lastTurnId: isObject(tip) && typeof tip.id === 'string' ? tip.id : null,
          historyDigest: createHash('sha256').update(JSON.stringify(history.tail.olderHistoryOmitted === true ? history.tail : history.tail.turns)).digest('hex') });
      }
      if (!await verify(response, binding, selection.kind, coldHistory) || !owns()) throw new Error(unavailable);
      // release a new role only after actual host acknowledgement rather than the rac proposal alone
      if (options.confirmEffects === true && !await pipe.confirmEffects(binding.threadId)) throw new Error(unavailable);
      if (!owns()) throw new Error(unavailable);
      phase = 'ready';
      options.emit({ type: 'conversation', id: binding.threadId });
      if (history !== undefined) options.emit({ type: 'history', items: history.items, conversationId: binding.threadId, activePrompt: false, previewAnswer: history.previewAnswer });
    }
    options.emit({ type: 'model', current: model });
  } catch {
    close();
    throw new Error(unavailable);
  }

  const pipe = channel;
  const selected = owner;
  if (pipe === undefined || selected === undefined || !owns()) { close(); throw new Error(unavailable); }
  // publish a narrow fixed port only to the actual trusted owning factory
  if (options.installSidecar !== undefined) {
    const current = (): void => {
      if (!owns() || channel !== pipe || owner !== selected || phase !== 'ready') throw new Error(unavailable);
    };
    const port: CodexConductorRoleSidecarPort = Object.freeze({
      position() { current(); const { epoch, cut } = pipe.snapshot(); return Object.freeze({ threadId: selected.threadId, epoch, cut }); },
      reserve(op, operationId, requestSha256) { current(); return pipe.reserveSidecar(op, operationId, requestSha256); },
      cancel(reservation) { current(); pipe.cancelSidecar(reservation); },
      async send(reservation) { current(); return await pipe.sendSidecar(reservation); },
      async read(op, operationId, requestSha256, page) { current(); return await pipe.readSidecar(op, operationId, requestSha256, page); },
    });
    try { options.installSidecar(port); current(); }
    catch { close(); throw new Error(unavailable); }
  }

  // bind continuity to the exact live channel and selected role without exporting its allocator
  if (options.installContinuity !== undefined) {
    const position = (): Readonly<{ threadId: string; epoch: number; cut: number }> => {
      // the channel snapshot checks its actual peer even if application ownership is unchanged
      if (!owns() || channel !== pipe || owner !== selected || phase !== 'ready') throw new Error(unavailable);
      const { epoch, cut } = pipe.snapshot();
      // a new native epoch cannot inherit the installed reader
      if (epoch !== selected.epoch) throw new Error(unavailable);
      return Object.freeze({ threadId: selected.threadId, epoch, cut });
    };
    const port: CodexConductorRoleContinuityPort = Object.freeze({ position,
      // report current ownership without returning a stale cut
      current() {
        try { position(); return true; } catch { return false; }
      },
      // a timed-out observation retains its one in-flight slot without dismissing a native question
      async read() {
        position();
        const compact = compactAdmission ? pendingRefresh : undefined;
        // preparation has a separate reader and the exact reserved compact line cannot be overtaken
        if (arguments.length !== 0 || continuityReading
          || compactAdmission && (compact === undefined || compact.active?.kind !== 'compact' || !currentRefresh(compact))) throw new Error(unavailable);
        continuityReading = true;
        let timer: NodeJS.Timeout | undefined;
        const response = pipe.request(codexConductorCachedReadback, { threadId: selected.threadId });
        try {
          // expire only the caller's wait for the cached response
          const expired = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(unavailable)), options.channel.metadataMs ?? 5000);
          });
          const result = await Promise.race([response, expired]);
          position();
          // the compact response is usable only in the exact still-pending refresh window
          if (compact !== undefined && !currentRefresh(compact)) throw new Error(unavailable);
          return result;
        } finally {
          clearTimeout(timer);
          // release the slot only when both this observation and its native request have ended
          const drained = (): void => { continuityReading = false; };
          void response.then(drained, drained);
        }
      },
    });
    try { options.installContinuity(port); position(); }
    catch { close(); throw new Error(unavailable); }
  }

  // preserve the exact operation across asynchronous revalidation before consuming its id
  const revalidateNative = async (pending: () => boolean): Promise<(() => boolean) | undefined> => {
    if (!pending()) return undefined;
    // use the original fence when no extra continuity policy was installed
    if (options.revalidateNative === undefined) return pending;
    const verified = await options.revalidateNative(selected);
    // readback does not confer permission and cannot follow a retired recipient
    return verified !== undefined && pending() && verified() ? () => pending() && verified() : undefined;
  };

  // validate and persist exactly one complete operator answer without selecting defaults
  const answer = async (questionId: string, supplied: Readonly<Record<string, string>>, capability: CodexConductorBrowserAnswer): Promise<boolean> => {
    const question = questions.get(questionId);
    const active = execution;
    const turn = active?.turn;
    // the browser presentation must still identify this exact live native turn
    if (!owns() || phase !== 'ready' || question === undefined || question.attempted || question.submitting
      || active === undefined || turn === undefined || active.terminal || turn.turnId !== question.identity.turnId
      || turn.turnSequence !== question.identity.turnSequence) return false;
    const answers = Object.freeze({ ...supplied });
    const canonical = nativeCodexAnswers(question.callback.request, { ...answers });
    // bind the exact future reply before durable browser admission can await
    const prepared = canonical === undefined ? undefined : prepareCallbackReply(question.callback, { answers: canonical });
    // a partial or noncanonical answer never reaches either admission layer
    if (prepared === undefined) return false;
    question.submitting = true;
    let writerOpen = true;
    let sent = false;
    let invalid = false;
    // neither a replaced question nor a new execution can inherit the browser's write or failure
    const pending = (): boolean => phase === 'ready' && execution === active && active.turn === turn && !active.terminal
      && questions.get(questionId) === question;
    // an accepted decision can write only while the original browser operation remains open
    const current = (): boolean => owns() && pending() && question.submitting;
    try {
      const accepted = await options.answer(question.identity, answers, () => {
        // the parent journal can offer the unique writer only for this still-pending decision
        if (!writerOpen || !current() || question.attempted) {
          invalid = true;
          // only the original still-pending recipient can be held by a repeated writer
          if (question.attempted && pending()) close();
          throw new Error(unavailable);
        }
        question.attempted = true;
        // the dedicated native question encoder uses the same frozen scalar fields as the digest
        sent = replyCallback(selected, question.callback, prepared, current, () => pipe.answer(question.callback, answers));
        // degraded head admission never turns into a successful browser decision
        if (!sent) throw new Error(unavailable);
        return undefined;
      }, capability, prepared.write, current);
      // native resolution has already retired an old answer's uncertainty boundary
      if (question.attempted && pending() && (accepted !== true || !sent || invalid)) close();
      return accepted === true && sent && !invalid;
    } catch {
      // an old parent failure cannot retire a new turn after exact native resolution
      if (question.attempted && pending()) close();
      return false;
    }
    finally { writerOpen = false; question.submitting = false; }
  };

  return {
    // ordinary user input cannot carry caller-supplied sandbox, catalog or role instructions
    async deliver(prompt, correlation): Promise<PromptDisposition> {
      // an unresolved native reply fences the next prompt
      if (!owns() || phase !== 'ready' || cursorHeld) return 'refused';
      if (admission || execution !== undefined || pendingRefresh !== undefined || pendingApplied || questions.size > 0) return 'busy';
      if (typeof prompt !== 'string' || prompt.trim() === '' || Buffer.byteLength(prompt) > 256 * 1024 || /[\u0000\p{Cs}]/u.test(prompt)
        || correlation !== undefined && !id(correlation.clientUserMessageId)) return 'refused';
      admission = true;
      let response: Promise<unknown> | undefined;
      let reserved: CodexConductorRequestReservation | undefined;
      let writerOpen = true;
      const active: Execution = { kind: 'prompt' };
      try {
        const state = codexConductorApplicationContext(await options.capture(options.conductorId, lifetime.signal));
        // metadata can allocate only before this turn reserves its exact wire id
        const pending = (): boolean => owns() && phase === 'ready' && execution === undefined && questions.size === 0
          && pendingRefresh === undefined && !pendingApplied && writerOpen && response === undefined;
        const verified = await revalidateNative(pending);
        if (verified === undefined || continuityReading || !verified()) return 'refused';
        // a raw browser proof is never the native id; the local accepted journal reserves its exact derived id
        const operator = correlation?.operatorPrompt === undefined ? undefined
          : options.promptProvenance?.plan(selected.threadId, prompt, correlation.operatorPrompt);
        const clientUserMessageId = operator?.clientId ?? (correlation?.operatorPrompt === undefined ? correlation?.clientUserMessageId : undefined);
        reserved = pipe.reserveRequest('turn/start', { threadId: selected.threadId, input: [{ type: 'text', text: prompt, text_elements: [] }],
          additionalContext: { [codexConductorContextSource]: { kind: 'application', value: state } },
          ...(clientUserMessageId === undefined ? {} : { clientUserMessageId }) });
        // an occupied allocator cannot be bypassed by an unreserved request
        if (reserved === undefined) return 'refused';
        const prepared = reserved;
        const exactWrite = writeOf(prepared, 'turn/start');
        const decision: { phase: 'unoffered' | 'reserved' | 'not-granted' } = { phase: 'unoffered' };
        let electionOpen = true;
        // this callback is valid only on the current exact owner and reserved frame's synchronous election stack
        const elect = (candidate: CodexConductorRoleOwner, write: CodexConductorRoleWrite, next: 'reserved' | 'not-granted'): void => {
          if (!electionOpen || !writerOpen || response !== undefined || candidate !== selected || write !== exactWrite || decision.phase !== 'unoffered') {
            throw new Error(unavailable);
          }
          decision.phase = next;
        };
        const boundary: CodexConductorOperatorGrantBoundary | undefined = operator === undefined ? undefined : Object.freeze({
          // the owning session calls here immediately before it attempts the first durable head mutation
          beforeGrant(candidate, write) {
            elect(candidate, write, 'reserved');
            active.operatorPrompt = { pending: operator.reserve() };
          },
          // an explicit pre-head refusal leaves the browser queue and provenance ledger wholly unconsumed
          notGranted(candidate, write) { elect(candidate, write, 'not-granted'); },
        });
        let grant: Promise<boolean>;
        try {
          grant = options.withReleased(selected, () => {
            if (!verified() || operator !== undefined && active.operatorPrompt === undefined) throw new Error(unavailable);
            execution = active;
            response = prepared.response;
            pipe.writeReserved(prepared.line);
            void response.catch(() => undefined);
            return undefined;
          }, exactWrite, verified, boundary);
        } finally {
          // even a promise microtask cannot reuse the pre-head election after the synchronous stack returned
          electionOpen = false;
        }
        const admitted = await grant;
        writerOpen = false;
        // only this exact no-mutation election, never an exception or bare false, may leave the queue retryable
        if (admitted !== true || response === undefined) {
          if (response !== undefined) close();
          return admitted === false && response === undefined && decision.phase === 'not-granted' ? 'busy' : 'refused';
        }
        const result = await response;
        startTurn(isObject(result) ? result.turn : undefined, active);
        active.acknowledged = true;
        if (owns()) commitOperatorPrompt(active);
        if (active.terminal) {
          execution = undefined;
          checkpoint(active.terminalSequence);
        }
        return 'started';
      } catch { if (response !== undefined) close(); return 'refused'; }
      finally {
        writerOpen = false; admission = false;
        // only an unattempted frame may release its allocator reservation
        if (reserved !== undefined) pipe.cancelReserved(reserved);
      }
    },

    // cancellation is explicit and cannot turn a pending question into a dismissal
    async cancel() {
      const active = execution;
      const turn = active?.turn;
      if (!owns() || phase !== 'ready' || active === undefined || turn === undefined || active.kind === 'compact' || active.terminal || active.cancelResult !== undefined || questions.size !== 0 || pendingRefresh !== undefined || pendingApplied) return undefined;
      let sent: Promise<unknown> | undefined;
      let reserved: CodexConductorRequestReservation | undefined;
      let writerOpen = true;
      let settle!: (interrupted: boolean) => void;
      const terminal = new Promise<boolean>(resolve => { settle = resolve; });
      active.cancelResult = settle;
      try {
        // a late readback cannot interrupt a later turn or a now-blocking operator question
        const pending = (): boolean => owns() && phase === 'ready' && execution === active && active.turn === turn && !active.terminal
          && questions.size === 0 && pendingRefresh === undefined && !pendingApplied && writerOpen && sent === undefined;
        const verified = await revalidateNative(pending);
        if (verified === undefined || continuityReading || !verified()) return undefined;
        reserved = pipe.reserveRequest('turn/interrupt', { threadId: selected.threadId, turnId: turn.turnId });
        // explicit cancellation cannot invent a second allocator or an unbound native id
        if (reserved === undefined) return undefined;
        const prepared = reserved;
        const admitted = await options.withReleased(selected, () => {
          if (!verified()) throw new Error(unavailable);
          sent = prepared.response;
          pipe.writeReserved(prepared.line);
          void sent.catch(() => undefined);
          return undefined;
        }, writeOf(prepared, 'turn/interrupt'), verified);
        writerOpen = false;
        if (admitted !== true || sent === undefined) { if (sent !== undefined) close(); return undefined; }
        await sent;
        return await terminal ? [] : undefined;
      } catch { if (sent !== undefined) close(); return undefined; }
      finally {
        writerOpen = false; active.cancelResult = undefined;
        // the same exact unused cancellation may retire locally without native replay
        if (reserved !== undefined) pipe.cancelReserved(reserved);
      }
    },

    // the journal alone may consume the one reserved manual compact frame
    async compact(request) {
      // a held tool cursor cannot start a separate compaction operation
      if (!owns() || phase !== 'ready' || cursorHeld || options.compact === undefined || options.restoration === undefined || options.applied === undefined
        || admission || continuityReading || execution !== undefined || pendingRefresh !== undefined || questions.size !== 0) return unavailable;
      admission = true;
      compactAdmission = true;
      let reservation: CodexConductorCompactionReservation | undefined;
      let attempted = false;
      let preparationAttempted = false;
      let writerOpen = true;
      const active: Execution = { kind: 'compact' };
      try {
        const exactRequest = Object.freeze({ ...request });
        let source: CodexConductorRoleCompactSource | undefined;
        let prepared: object | undefined;
        // establish the actual scoped history tail before reserving the next native sequence number
        if (options.captureCompactSource === true || options.prepareCompact !== undefined) {
          const from = pipe.snapshot();
          const frontier = liveSemanticRevision;
          const deadline = performance.now() + (options.channel.metadataMs ?? 5000);
          const idle = (): boolean => owns() && admission && phase === 'ready' && owner === selected && execution === undefined
            && !pendingApplied && pendingRefresh === undefined && questions.size === 0 && liveSemanticRevision === frontier;
          // this deadline bounds native read metadata only, never a question or helper inference
          const read = async (method: string, params: unknown, remaining = deadline - performance.now()): Promise<unknown> => {
            if (!idle() || remaining <= 0) throw new Error(unavailable);
            let timer: NodeJS.Timeout | undefined;
            try {
              const expired = new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => { close(); reject(new Error(unavailable)); }, remaining);
              });
              const value = await Promise.race([pipe.request(method, params), expired]);
              if (!idle()) throw new Error(unavailable);
              return value;
            } finally { clearTimeout(timer); }
          };
          const thread = await read('thread/read', { threadId: selected.threadId, includeTurns: false });
          if (threadOf(thread)?.id !== selected.threadId) return unavailable;
          const history = await readHistory(read, selected.threadId);
          if (history.activeTurnId !== undefined || history.activePrompt) return unavailable;
          const cached = await read(codexConductorCachedReadback, { threadId: selected.threadId });
          const end = pipe.snapshot();
          // expose only transport coordinates; root independently matches the actual typed native readbacks
          if (!idle() || !isObject(cached) || cached.status !== 'available' || end.epoch !== from.epoch || end.cut <= from.cut) return unavailable;
          source = Object.freeze({ threadId: selected.threadId, epoch: end.epoch, from: from.cut, cut: end.cut, ...history.tail });
          // helper inference and continuity refresh must finish before reserving native N
          if (options.prepareCompact !== undefined) {
            let open = true;
            let reading = false;
            let reads = 0;
            const reader: CodexConductorCompactPreparationReader = Object.freeze({ source, cached,
              async read(method: typeof codexConductorCachedReadback, params?: Readonly<{ threadId: string }>) {
              if (!open || reading || reads >= 16 || method !== codexConductorCachedReadback || !idle()
                  || params !== undefined && params.threadId !== selected.threadId) throw new Error(unavailable);
              reading = true;
              reads++;
              try { return await read(method, { threadId: selected.threadId }, options.channel.metadataMs ?? 5000); }
              finally { reading = false; }
            } });
            preparationAttempted = true;
            try { prepared = await options.prepareCompact(selected, exactRequest, reader); }
            finally { open = false; if (reading) close(); }
            // an absent or stale helper receipt never releases a potentially held main
            if (!idle() || typeof prepared !== 'object' || prepared === null || pipe.snapshot().epoch !== end.epoch) { close(); return unavailable; }
          }
        }
        reservation = pipe.reserveCompaction(selected.threadId);
        if (reservation === undefined) { if (preparationAttempted) close(); return unavailable; }
        const exact = reservation;
        const result = await options.compact(Object.freeze({ ...selected, request: exactRequest, nativeRequestId: exact.id,
          line: exact.line, response: exact.response, ...(source === undefined ? {} : { source }), ...(prepared === undefined ? {} : { prepared }),
          writeExact(line: string): undefined {
            if (!owns() || !writerOpen || attempted || execution !== undefined || questions.size !== 0 || pendingRefresh !== undefined || line !== exact.line) throw new Error(unavailable);
            attempted = true;
            execution = active;
            return pipe.writeReserved(line);
          },
        }));
        writerOpen = false;
        if (result !== true || !attempted || active.outcome !== 'done' || !active.compacted || !active.applied || pendingRefresh !== undefined || pendingApplied || !owns()) {
          if (attempted || preparationAttempted) close();
          return unavailable;
        }
        execution = undefined;
        checkpoint(active.terminalSequence);
        return undefined;
      } catch { if (attempted || preparationAttempted) close(); return unavailable; }
      finally {
        writerOpen = false; admission = false;
        compactAdmission = false;
        if (reservation !== undefined) pipe.cancelReserved(reservation);
      }
    },

    // naming is one idle metadata operation, not a new selection or a model-facing tool
    async renameConversation(name: string) {
      // refuse malformed, overlapping or held work before reserving the metadata writer
      if (!owns() || phase !== 'ready' || cursorHeld || admission || execution !== undefined || pendingRefresh !== undefined || pendingApplied || questions.size !== 0
        || typeof name !== 'string' || name.trim() !== name || name.length === 0 || Buffer.byteLength(name) > 256 || /[\p{Cc}\p{Cs}]/u.test(name)) return false;
      admission = true;
      let sent: Promise<unknown> | undefined;
      let reserved: CodexConductorRequestReservation | undefined;
      let writerOpen = true;
      try {
        // a readback may not rename after the selected idle role or exact request is retired
        const pending = (): boolean => owns() && phase === 'ready' && writerOpen && sent === undefined && execution === undefined
          && pendingRefresh === undefined && !pendingApplied && questions.size === 0;
        const verified = await revalidateNative(pending);
        if (verified === undefined || continuityReading || !verified()) return false;
        reserved = pipe.reserveRequest('thread/name/set', { threadId: selected.threadId, name });
        // no metadata operation may bypass a held exact-frame allocator
        if (reserved === undefined) return false;
        const prepared = reserved;
        const admitted = await options.withReleased(selected, () => {
          // admission may await durable checks but cannot retain an asynchronous writer
          if (!verified()) throw new Error(unavailable);
          sent = prepared.response;
          pipe.writeReserved(prepared.line);
          void sent.catch(() => undefined);
          return undefined;
        }, writeOf(prepared, 'thread/name/set'), verified);
        writerOpen = false;
        // an attempted write without its durable admission has an uncertain outcome
        if (admitted !== true || sent === undefined) {
          // only a physically attempted request can leave metadata settlement uncertain
          if (sent !== undefined) close();
          return false;
        }
        const response = await sent;
        // native metadata acknowledgements contain no alternate configuration or selection
        if (!isObject(response) || Object.keys(response).length !== 0 || !owns()) throw new Error(unavailable);
        const snapshot = await pipe.request('thread/read', { threadId: selected.threadId, includeTurns: false });
        const observed = threadOf(snapshot);
        // neither the setter's reply nor an unsolicited name notification is readback proof
        if (observed?.id !== selected.threadId || observed.name !== name || !await verify(snapshot, selected, 'metadata')
          || !owns() || phase !== 'ready' || execution !== undefined || pendingRefresh !== undefined || pendingApplied || questions.size !== 0) throw new Error(unavailable);
        emit({ type: 'conversation', id: selected.threadId, name });
        return true;
      } catch {
        // a failed proof after the sole write keeps this controller unavailable
        if (sent !== undefined) close();
        return false;
      }
      finally {
        writerOpen = false; admission = false;
        // a denied unused rename leaves no native request id consumed
        if (reserved !== undefined) pipe.cancelReserved(reserved);
      }
    },

    // these operations need a newly approved physical selection, not a wide native RPC
    async newConversation() { return false; },
    async setModel(_setting: ModelSetting) { return false; },
    async steer(_prompt: string) { return false; },
    async models() { return owns() && phase === 'ready' ? structuredClone([...catalog]) : []; },
    // attest only this ready native peer; the owning role session checks signed console authority
    async consoleAccess(access) {
      if (access !== undefined || !owns() || phase !== 'ready') return false;
      try { return pipe.snapshot().epoch === selected.epoch && owns(); }
      catch { return false; }
    },
    async answer(questionId: string, _supplied: QuestionAnswer, _operator?: boolean) {
      // native role answers require the opaque authenticated browser decision seam
      return false;
    },
    // the legacy operator boolean cannot authorize a protected role answer
    async answerNative() { return false; },
    answerConductorNative: answer,
    close: retire,
  };
}
