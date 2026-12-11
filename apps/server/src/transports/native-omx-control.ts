import { z } from 'zod';

/** exact OMX native app-server contract identifier */
export const NATIVE_OMX_CONTROL_CONTRACT = 'omx.native-app-server/v1' as const;
/** launcher-compatible maximum for one fd3 JSON line */
export const NATIVE_OMX_MAX_FRAME_BYTES = 256 * 1024;

const id = z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/u);
const capability = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/u);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const executableDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const absolutePath = z.string().min(1).max(4096).startsWith('/');
const positiveInteger = z.number().int().positive().safe();
const processProofSchema = z.object({ pid: positiveInteger, startTime: z.string().min(1) }).strict();
const appServerProofSchema = processProofSchema.extend({ executableDigest }).strict();
const ownerProofSchema = z.object({
  contract: z.literal(NATIVE_OMX_CONTROL_CONTRACT),
  bindingId: id,
  bindingGeneration: positiveInteger,
  rootId: id,
  ownerInstanceId: id,
  canonicalCwd: absolutePath,
  canonicalCodexHome: absolutePath,
  launcher: processProofSchema,
  appServer: appServerProofSchema,
  pluginDistributionDigest: digest,
  reconnectCapability: capability,
  rendezvousPath: absolutePath,
}).strict();
export const nativeOmxOwnerProofSchema = ownerProofSchema;
export const nativeOmxPublicOwnerProofSchema = ownerProofSchema.omit({ reconnectCapability: true });
const closeReasonSchema = z.enum(['operator-stop', 'launch-failed', 'app-server-exited', 'owner-shutdown']);
const closeModeSchema = z.enum(['detach', 'terminate']);
export const nativeOmxCloseReceiptSchema = z.object({
  bindingId: id,
  bindingGeneration: positiveInteger,
  rootId: id,
  mode: closeModeSchema,
  appServer: z.enum(['running', 'exited']),
  binding: z.enum(['reconnectable', 'finalized']),
  sessionEndObserved: z.boolean(),
  stateFlushed: z.boolean(),
  releasedAt: z.number().int().nonnegative().safe(),
}).strict();
const failureReceiptSchema = z.object({
  contract: z.literal(NATIVE_OMX_CONTROL_CONTRACT),
  launchId: id.optional(),
  ownerInstanceId: id.optional(),
  code: id,
  message: z.string().max(NATIVE_OMX_MAX_FRAME_BYTES),
  lastProvenStage: z.enum(['request', 'binding', 'child', 'initialized', 'ready']),
  childExisted: z.boolean(),
  bindingCleaned: z.boolean(),
  childCleaned: z.boolean(),
  recoveryBindingId: id.optional(),
}).strict();
const hookTrustSchema = z.enum(['trusted', 'managed']);
const sessionStartHookSchema = z.object({ event: z.literal('SessionStart'), distributionDigest: digest, trust: hookTrustSchema }).strict();
const promptHookSchema = z.object({ event: z.literal('UserPromptSubmit'), distributionDigest: digest, trust: hookTrustSchema }).strict();
const receiptSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('prepared'), sequence: positiveInteger, proof: ownerProofSchema }).strict(),
  z.object({ type: z.literal('initialized'), sequence: positiveInteger, proof: ownerProofSchema, protocolVersion: z.string().min(1).max(256) }).strict(),
  z.object({ type: z.literal('ready'), sequence: positiveInteger, proof: ownerProofSchema, threadId: id, hook: sessionStartHookSchema, controllerActivation: capability.optional() }).strict(),
  z.object({ type: z.literal('controllerAttached'), sequence: positiveInteger, proof: ownerProofSchema }).strict(),
  z.object({ type: z.literal('promptActivated'), sequence: positiveInteger, proof: ownerProofSchema, threadId: id, turnId: id, clientUserMessageId: id, hook: promptHookSchema }).strict(),
  z.object({ type: z.literal('disconnected'), sequence: positiveInteger, proof: ownerProofSchema, reconnectable: z.literal(true) }).strict(),
  z.object({ type: z.literal('stopping'), sequence: positiveInteger, proof: ownerProofSchema, reason: closeReasonSchema }).strict(),
  z.object({ type: z.literal('finalized'), sequence: positiveInteger, proof: ownerProofSchema, close: nativeOmxCloseReceiptSchema }).strict(),
  z.object({ type: z.literal('failed'), sequence: positiveInteger, failure: failureReceiptSchema }).strict(),
  z.object({ type: z.literal('closeResult'), sequence: positiveInteger, proof: ownerProofSchema, close: nativeOmxCloseReceiptSchema }).strict(),
]);
const launchRequestSchema = z.object({
  contract: z.literal(NATIVE_OMX_CONTROL_CONTRACT),
  launchId: id,
  ownerInstanceId: id,
  cwd: absolutePath,
  profile: z.object({ codexHome: absolutePath, expectedConfigDigest: digest.optional() }).strict(),
  codex: z.object({
    program: absolutePath,
    args: z.array(z.string().max(16_384)).max(256),
    environment: z.record(z.string()),
  }).strict(),
}).strict();
const reconnectRequestSchema = z.object({
  contract: z.literal(NATIVE_OMX_CONTROL_CONTRACT),
  bindingId: id,
  bindingGeneration: positiveInteger,
  reconnectCapability: capability,
  expected: z.object({
    rootId: id,
    threadId: id,
    rendezvousPath: absolutePath,
    launcher: processProofSchema,
    appServer: processProofSchema,
  }).strict(),
}).strict();
export const nativeOmxReconnectOwnerSchema = z.object({
  proof: ownerProofSchema,
  selectedThreadId: id,
  lastSequence: positiveInteger,
}).strict();
export const nativeOmxControllerActivationRequestSchema = z.object({
  type: z.literal('activateController'),
  controllerActivation: capability,
}).strict();

export type NativeOmxProcessProof = Readonly<z.infer<typeof processProofSchema>>;
export type NativeOmxOwnerProof = Readonly<z.infer<typeof ownerProofSchema>>;
export type NativeOmxCloseReason = z.infer<typeof closeReasonSchema>;
export type NativeOmxCloseMode = z.infer<typeof closeModeSchema>;
export type NativeOmxCloseReceipt = Readonly<z.infer<typeof nativeOmxCloseReceiptSchema>>;
export type NativeOmxFailureReceipt = Readonly<z.infer<typeof failureReceiptSchema>>;
export type NativeOmxLaunchRequest = Readonly<z.infer<typeof launchRequestSchema>>;
export type NativeOmxReconnectRequest = Readonly<z.infer<typeof reconnectRequestSchema>>;
export type NativeOmxControllerActivationRequest = Readonly<z.infer<typeof nativeOmxControllerActivationRequestSchema>>;
export type NativeOmxReconnectOwner = Readonly<z.infer<typeof nativeOmxReconnectOwnerSchema>>;
export type NativeOmxCloseRequest = Readonly<{
  bindingId: string;
  bindingGeneration: number;
  reconnectCapability: string;
  reason: NativeOmxCloseReason;
  mode: NativeOmxCloseMode;
}>;
export type NativeOmxPublicOwnerProof = Readonly<Omit<NativeOmxOwnerProof, 'reconnectCapability'>>;
export type NativeOmxProofVerification = Readonly<{ ok: true } | { ok: false; code: string; message: string }>;
export type NativeOmxProofVerifier = (proof: NativeOmxPublicOwnerProof) => Promise<NativeOmxProofVerification>;
export type NativeOmxProofPersister = (proof: NativeOmxOwnerProof, selectedThreadId: string | undefined, lastSequence: number) => Promise<void>;
export type NativeOmxReconnectProofStager = (input: Readonly<{
  retainedProof: NativeOmxOwnerProof;
  retainedLastSequence: number;
  provisionalProof: NativeOmxOwnerProof;
  provisionalSequence: number;
  selectedThreadId: string;
  controllerActivation: string;
}>) => Promise<void>;
export type NativeOmxPrepared = Readonly<{ proof: NativeOmxPublicOwnerProof }>;
export type NativeOmxReady = Readonly<{
  proof: NativeOmxPublicOwnerProof;
  threadId: string;
  hook: Readonly<{ event: 'SessionStart'; distributionDigest: string; trust: 'trusted' | 'managed' }>;
}>;
export type NativeOmxReconnectActivation = Readonly<{
  proof: NativeOmxPublicOwnerProof;
  threadId: string;
  controllerActivation: string;
}>;
export type NativeOmxPromptActivation = Readonly<{
  proof: NativeOmxPublicOwnerProof;
  threadId: string;
  turnId: string;
  clientUserMessageId: string;
  hook: Readonly<{ event: 'UserPromptSubmit'; distributionDigest: string; trust: 'trusted' | 'managed' }>;
}>;
export type NativeOmxCloseOutcome =
  | Readonly<{ type: 'closed'; close: NativeOmxCloseReceipt }>
  | Readonly<{ type: 'failed'; failure: NativeOmxFailureReceipt; source: 'supervisor' | 'transport' | 'controller' }>;
export type NativeOmxControlPhase = 'idle' | 'requested' | 'prepared' | 'initialized' | 'ready-pending' | 'reconnecting' | 'reconnect-staged' | 'reconnect-activating' | 'ready' | 'closing' | 'closed' | 'failed';
export const nativeOmxControlStatusSchema = z.object({
  phase: z.enum(['idle', 'requested', 'prepared', 'initialized', 'ready-pending', 'reconnecting', 'reconnect-staged', 'reconnect-activating', 'ready', 'closing', 'closed', 'failed']),
  lastSequence: z.number().int().safe().nonnegative(),
  proof: nativeOmxPublicOwnerProofSchema.optional(),
  selectedThreadId: id.optional(),
  pendingPromptCount: z.number().int().safe().nonnegative(),
  failure: failureReceiptSchema.omit({ message: true }).optional(),
}).strict();
export type NativeOmxControlStatus = Readonly<{
  phase: NativeOmxControlPhase;
  lastSequence: number;
  proof?: NativeOmxPublicOwnerProof;
  selectedThreadId?: string;
  pendingPromptCount: number;
  failure?: Readonly<Omit<NativeOmxFailureReceipt, 'message'>>;
}>;
export type NativeOmxControlOptions = Readonly<{
  expected: Readonly<{ launchId: string; ownerInstanceId: string; canonicalCwd: string; canonicalCodexHome: string }>;
  send: (line: string) => void | Promise<void>;
  verifyOwnerProof: NativeOmxProofVerifier;
  persistOwnerProof: NativeOmxProofPersister;
  stageReconnectProof?: NativeOmxReconnectProofStager;
  maxFrameBytes?: number;
}>;

type Receipt = z.infer<typeof receiptSchema>;
type ReadyReceipt = Extract<Receipt, { type: 'ready' }>;
type PromptReceipt = Extract<Receipt, { type: 'promptActivated' }>;
type Waiter<T> = { resolve: (value: T) => void; reject: (error: Error) => void; cleanup: () => void };
type PromptExpectation = {
  readonly threadId: string;
  readonly clientUserMessageId: string;
  confirmedTurnId?: string;
  receipt?: PromptReceipt;
  readonly waiters: Set<Waiter<NativeOmxPromptActivation>>;
};
type ReconnectState = {
  readonly retainedProof: NativeOmxOwnerProof;
  readonly retainedLastSequence: number;
  readonly selectedThreadId: string;
  firstReceiptPending: boolean;
  provisionalReady?: ReadyReceipt;
  activation?: NativeOmxReconnectActivation;
};

const maximumWaiters = 64;
const maximumPendingPrompts = 128;
const maximumCompletedPrompts = 1024;

/** represent one closed, capability-redacted controller failure */
export class NativeOmxControlError extends Error {
  readonly code: string;
  readonly failure?: NativeOmxFailureReceipt;

  /** retain typed failure evidence without exposing private proof */
  constructor(code: string, message: string, failure?: NativeOmxFailureReceipt) {
    super(message);
    this.name = 'NativeOmxControlError';
    this.code = code;
    this.failure = failure;
  }
}

/** supervise one injected OMX fd3 attachment without launching processes */
export class NativeOmxControl {
  private readonly expected: NativeOmxControlOptions['expected'];
  private readonly send: NativeOmxControlOptions['send'];
  private readonly verifyOwnerProof: NativeOmxProofVerifier;
  private readonly persistOwnerProof: NativeOmxProofPersister;
  private readonly stageReconnectProof?: NativeOmxReconnectProofStager;
  private readonly maxFrameBytes: number;
  private phase: NativeOmxControlPhase = 'idle';
  private lastSequence = 0;
  private pendingBytes: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private operationChain: Promise<void> = Promise.resolve();
  private proof?: NativeOmxOwnerProof;
  private prepared?: NativeOmxPrepared;
  private pendingReady?: ReadyReceipt;
  private ready?: NativeOmxReady;
  private reconnect?: ReconnectState;
  private confirmedThreadId?: string;
  private closeRequest?: Readonly<{ reason: NativeOmxCloseReason; mode: NativeOmxCloseMode }>;
  private closeOutcome?: NativeOmxCloseOutcome;
  private failureError?: NativeOmxControlError;
  private readonly preparedWaiters = new Set<Waiter<NativeOmxPrepared>>();
  private readonly readyWaiters = new Set<Waiter<NativeOmxReady>>();
  private readonly reconnectActivationWaiters = new Set<Waiter<NativeOmxReconnectActivation>>();
  private readonly closeWaiters = new Set<Waiter<NativeOmxCloseOutcome>>();
  private readonly pendingPrompts = new Map<string, PromptExpectation>();
  private readonly completedPrompts = new Map<string, NativeOmxPromptActivation>();
  private readonly retiredPromptIds = new Set<string>();

  /** retain injected authority boundaries and a launcher-compatible frame ceiling */
  constructor(options: NativeOmxControlOptions) {
    // invalid bounds cannot enlarge the upstream framing contract
    if (!Number.isSafeInteger(options.maxFrameBytes ?? NATIVE_OMX_MAX_FRAME_BYTES)
      || (options.maxFrameBytes ?? NATIVE_OMX_MAX_FRAME_BYTES) < 1
      || (options.maxFrameBytes ?? NATIVE_OMX_MAX_FRAME_BYTES) > NATIVE_OMX_MAX_FRAME_BYTES) {
      throw new NativeOmxControlError('frame_limit_invalid', 'The OMX control frame limit is invalid.');
    }
    this.expected = options.expected;
    this.send = options.send;
    this.verifyOwnerProof = options.verifyOwnerProof;
    this.persistOwnerProof = options.persistOwnerProof;
    this.stageReconnectProof = options.stageReconnectProof;
    this.maxFrameBytes = options.maxFrameBytes ?? NATIVE_OMX_MAX_FRAME_BYTES;
  }

  /** send one validated fresh-launch request on the injected fd3 writer */
  async start(request: NativeOmxLaunchRequest): Promise<void> {
    return await this.enqueue(async () => {
      // only one fresh launch can own this controller
      if (this.phase !== 'idle') throw new NativeOmxControlError('launch_already_started', 'The OMX control launch has already started.');
      const parsed = launchRequestSchema.safeParse(request);
      // malformed launch authority never reaches the supervisor
      if (!parsed.success) throw new NativeOmxControlError('launch_request_invalid', 'The OMX launch request is invalid.');
      // launch identity must match the host's canonical selection
      if (parsed.data.launchId !== this.expected.launchId
        || parsed.data.ownerInstanceId !== this.expected.ownerInstanceId
        || parsed.data.cwd !== this.expected.canonicalCwd
        || parsed.data.profile.codexHome !== this.expected.canonicalCodexHome) {
        throw new NativeOmxControlError('launch_identity_mismatch', 'The OMX launch request does not match the selected host identity.');
      }
      this.phase = 'requested';
      await this.writeFrame(parsed.data).catch((error: unknown) => {
        throw this.failLocal('control_write_failed', error, 'controller');
      });
    });
  }

  /** reverify and request one exact retained supervisor without adopting disk state */
  async startReconnect(request: NativeOmxReconnectRequest, owner: NativeOmxReconnectOwner): Promise<void> {
    return await this.enqueue(async () => {
      // reconnect requires a durable two-proof staging boundary
      if (!this.stageReconnectProof) throw new NativeOmxControlError('reconnect_persistence_unavailable', 'Durable OMX reconnect proof staging is unavailable.');
      // only one launch or reconnect attempt can own this controller
      if (this.phase !== 'idle') throw new NativeOmxControlError('launch_already_started', 'The OMX control launch has already started.');
      const parsedRequest = reconnectRequestSchema.safeParse(request);
      const parsedOwner = nativeOmxReconnectOwnerSchema.safeParse(owner);
      // malformed retained authority never reaches the rendezvous adapter
      if (!parsedRequest.success || !parsedOwner.success) {
        throw new NativeOmxControlError('reconnect_request_invalid', 'The OMX reconnect authority is invalid.');
      }
      const retained = parsedOwner.data.proof;
      const expected = parsedRequest.data.expected;
      // host identity and every retained selector must converge exactly
      if (retained.ownerInstanceId !== this.expected.ownerInstanceId
        || retained.canonicalCwd !== this.expected.canonicalCwd
        || retained.canonicalCodexHome !== this.expected.canonicalCodexHome
        || parsedRequest.data.bindingId !== retained.bindingId
        || parsedRequest.data.bindingGeneration !== retained.bindingGeneration
        || parsedRequest.data.reconnectCapability !== retained.reconnectCapability
        || expected.rootId !== retained.rootId
        || expected.threadId !== parsedOwner.data.selectedThreadId
        || expected.rendezvousPath !== retained.rendezvousPath
        || !sameProcessProof(expected.launcher, retained.launcher)
        || !sameProcessProof(expected.appServer, retained.appServer)) {
        throw new NativeOmxControlError('reconnect_authority_mismatch', 'The OMX reconnect request does not match the retained owner proof.');
      }
      this.phase = 'reconnecting';
      this.lastSequence = parsedOwner.data.lastSequence;
      this.reconnect = {
        retainedProof: retained,
        retainedLastSequence: parsedOwner.data.lastSequence,
        selectedThreadId: parsedOwner.data.selectedThreadId,
        firstReceiptPending: true,
      };
      let verification: NativeOmxProofVerification;
      try {
        verification = await this.verifyOwnerProof(publicProof(retained));
      } catch {
        throw this.failLocal('owner_proof_verifier_failed', undefined, 'controller');
      }
      // stale retained process identity cannot reach the private rendezvous
      if (!verification.ok) throw this.failLocal(verification.code, new Error(verification.message), 'controller');
      this.proof = retained;
      this.confirmedThreadId = parsedOwner.data.selectedThreadId;
      await this.writeFrame(parsedRequest.data).catch((error: unknown) => {
        throw this.failLocal('control_write_failed', error, 'controller');
      });
    });
  }

  /** wait until provisional rotated proof is verified and durably staged */
  async waitForReconnectActivation(signal?: AbortSignal): Promise<NativeOmxReconnectActivation> {
    // staged activation remains immutable until acknowledgement
    if (this.reconnect?.activation) return this.reconnect.activation;
    // terminal failure cannot be retried on this controller
    if (this.failureError) throw this.failureError;
    // fresh-launch controllers never produce reconnect activation
    if (!this.reconnect) throw new NativeOmxControlError('reconnect_not_started', 'The OMX reconnect handshake has not started.');
    return await this.waitOn(this.reconnectActivationWaiters, signal);
  }

  /** acknowledge exact provisional-ready delivery only after durable staging */
  async acknowledgeReconnectActivation(request: NativeOmxControllerActivationRequest): Promise<void> {
    return await this.enqueue(async () => {
      const parsed = nativeOmxControllerActivationRequestSchema.safeParse(request);
      const activation = this.reconnect?.activation;
      // stale or foreign acknowledgements cannot rotate the retained capability
      if (!parsed.success || this.phase !== 'reconnect-staged' || !activation
        || parsed.data.controllerActivation !== activation.controllerActivation) {
        throw new NativeOmxControlError('reconnect_activation_mismatch', 'The OMX reconnect activation acknowledgement is invalid.');
      }
      this.phase = 'reconnect-activating';
      await this.writeFrame(parsed.data).catch((error: unknown) => {
        throw this.failLocal('control_write_failed', error, 'controller');
      });
    });
  }

  /** consume one arbitrary fd3 byte chunk through serialized bounded NDJSON parsing */
  async accept(chunk: string | Uint8Array): Promise<void> {
    return await this.enqueue(async () => {
      // terminal controllers accept no additional authority frames
      if (this.phase === 'closed' || this.phase === 'failed') throw new NativeOmxControlError('control_terminal', 'The OMX control stream is terminal.');
      await this.consumeBytes(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
    });
  }

  /** bind the actual public thread response to a possibly earlier ready receipt */
  async confirmSelectedThread(threadId: string): Promise<void> {
    return await this.enqueue(async () => {
      // public confirmation is valid only after initialization began
      if (!id.safeParse(threadId).success || !['initialized', 'ready-pending', 'ready'].includes(this.phase)) {
        throw new NativeOmxControlError('selected_thread_invalid', 'The selected OMX thread confirmation is invalid.');
      }
      // one controller cannot silently switch its selected thread
      if (this.confirmedThreadId !== undefined && this.confirmedThreadId !== threadId) {
        throw this.failLocal('selected_thread_mismatch', undefined, 'controller');
      }
      this.confirmedThreadId = threadId;
      await this.completeReady();
    });
  }

  /** register one outbound prompt before its server-assigned turn is known */
  async expectPrompt(input: Readonly<{ threadId: string; clientUserMessageId: string }>): Promise<void> {
    return await this.enqueue(async () => {
      // prompts are admitted only on the exact confirmed ready thread
      if (this.phase !== 'ready' || input.threadId !== this.ready?.threadId || !id.safeParse(input.clientUserMessageId).success) {
        throw new NativeOmxControlError('prompt_expectation_invalid', 'The OMX prompt expectation is invalid.');
      }
      // stale and duplicate client identifiers cannot gain fresh authority
      if (this.pendingPrompts.has(input.clientUserMessageId) || this.completedPrompts.has(input.clientUserMessageId)
        || this.retiredPromptIds.has(input.clientUserMessageId)) {
        throw new NativeOmxControlError('prompt_duplicate', 'The OMX prompt client identifier was already used.');
      }
      // bounded history never forgets an identifier and therefore never reauthorizes it
      if (this.pendingPrompts.size + this.completedPrompts.size + this.retiredPromptIds.size >= maximumCompletedPrompts) {
        throw new NativeOmxControlError('prompt_history_limit', 'The OMX prompt identifier history is full.');
      }
      // pending prompts are bounded independently of frame size
      if (this.pendingPrompts.size >= maximumPendingPrompts) {
        throw new NativeOmxControlError('prompt_limit', 'Too many OMX prompt activations are pending.');
      }
      this.pendingPrompts.set(input.clientUserMessageId, { ...input, waiters: new Set() });
    });
  }

  /** bind an actual public turn response to its possibly earlier activation receipt */
  async confirmPromptTurn(clientUserMessageId: string, turnId: string): Promise<void> {
    return await this.enqueue(async () => {
      const pending = this.pendingPrompts.get(clientUserMessageId);
      // confirmations cannot revive stale or unknown prompts
      if (!pending || !id.safeParse(turnId).success) throw new NativeOmxControlError('prompt_confirmation_unknown', 'The OMX prompt confirmation is unknown.');
      // a public response cannot change an already bound server turn
      if (pending.confirmedTurnId !== undefined && pending.confirmedTurnId !== turnId) {
        throw this.failLocal('prompt_turn_mismatch', undefined, 'controller');
      }
      pending.confirmedTurnId = turnId;
      this.completePrompt(pending);
    });
  }

  /** retire an exact public turn error only before private activation */
  async cancelPrompt(clientUserMessageId: string): Promise<void> {
    return await this.enqueue(async () => {
      const pending = this.pendingPrompts.get(clientUserMessageId);
      // unknown and already retired identifiers are stale cancellations
      if (!pending) throw new NativeOmxControlError('prompt_expectation_unknown', 'The OMX prompt expectation is unknown.');
      // private activation followed by public refusal is an authority contradiction
      if (pending.receipt) throw this.failLocal('prompt_activation_contradicted', undefined, 'controller');
      const error = new NativeOmxControlError('prompt_cancelled', 'The public OMX turn request was refused before activation.');
      this.pendingPrompts.delete(clientUserMessageId);
      this.retiredPromptIds.add(clientUserMessageId);
      rejectWaiters(pending.waiters, error);
    });
  }

  /** wait for a prompt's receipt and public response to agree */
  async waitForPrompt(clientUserMessageId: string, signal?: AbortSignal): Promise<NativeOmxPromptActivation> {
    const completed = this.completedPrompts.get(clientUserMessageId);
    // already completed evidence is stable and immediately reusable
    if (completed) return completed;
    const pending = this.pendingPrompts.get(clientUserMessageId);
    // unknown identifiers cannot create unbounded orphan waiters
    if (!pending) throw new NativeOmxControlError('prompt_expectation_unknown', 'The OMX prompt expectation is unknown.');
    return await this.waitOn(pending.waiters, signal);
  }

  /** request exact detach or termination with the privately retained capability */
  async requestClose(reason: NativeOmxCloseReason, mode: NativeOmxCloseMode): Promise<void> {
    return await this.enqueue(async () => {
      const preReadyTermination = mode === 'terminate'
        && (this.phase === 'prepared' || this.phase === 'initialized' || this.phase === 'ready-pending');
      // termination may clean an exact proved pre-ready binding; detach still requires readiness
      if ((!preReadyTermination && this.phase !== 'ready') || !this.proof) {
        throw new NativeOmxControlError('close_not_ready', 'The OMX control attachment is not proved for the requested close mode.');
      }
      // runtime callers cannot smuggle untyped close selectors
      if (!closeReasonSchema.safeParse(reason).success || !closeModeSchema.safeParse(mode).success) {
        throw new NativeOmxControlError('close_request_invalid', 'The OMX close request is invalid.');
      }
      // detach cannot race an unconfirmed prompt receipt
      if (mode === 'detach' && this.pendingPrompts.size > 0) throw new NativeOmxControlError('detach_prompt_pending', 'An OMX prompt activation is still pending.');
      this.closeRequest = { reason, mode };
      this.phase = 'closing';
      const request: NativeOmxCloseRequest = {
        bindingId: this.proof.bindingId,
        bindingGeneration: this.proof.bindingGeneration,
        reconnectCapability: this.proof.reconnectCapability,
        reason,
        mode,
      };
      await this.writeFrame(request).catch((error: unknown) => {
        throw this.failLocal('control_write_failed', error, 'controller');
      });
    });
  }

  /** mark fd3 EOF without inventing detach or cleanup success */
  async transportClosed(): Promise<void> {
    return await this.enqueue(async () => {
      // a verified terminal receipt already owns the outcome
      if (this.phase === 'closed' || this.phase === 'failed') return;
      // partial JSON is a distinct bounded framing failure
      if (this.pendingBytes.length > 0) {
        this.failLocal('control_frame_truncated', undefined, 'transport');
        return;
      }
      this.failLocal('control_transport_closed', undefined, 'transport');
    });
  }

  /** wait for verified and durably persisted prepared proof */
  async waitForPrepared(signal?: AbortSignal): Promise<NativeOmxPrepared> {
    // completed preparation is immutable
    if (this.prepared) return this.prepared;
    // terminal failure cannot be retried on this controller
    if (this.failureError) throw this.failureError;
    // reconnect revalidates retained proof but never fabricates prepared
    if (this.reconnect) throw new NativeOmxControlError('prepared_unavailable_on_reconnect', 'Reconnect does not produce a fresh prepared receipt.');
    return await this.waitOn(this.preparedWaiters, signal);
  }

  /** wait for ready proof plus the exact public selected-thread response */
  async waitForReady(signal?: AbortSignal): Promise<NativeOmxReady> {
    // completed readiness is immutable
    if (this.ready) return this.ready;
    // terminal failure cannot be retried on this controller
    if (this.failureError) throw this.failureError;
    return await this.waitOn(this.readyWaiters, signal);
  }

  /** wait for a typed supervisor or unproved transport close outcome */
  async waitForClose(signal?: AbortSignal): Promise<NativeOmxCloseOutcome> {
    // terminal evidence is immutable
    if (this.closeOutcome) return this.closeOutcome;
    return await this.waitOn(this.closeWaiters, signal);
  }

  /** expose only process identity and lifecycle state, never the reconnect capability */
  status(): NativeOmxControlStatus {
    return {
      phase: this.phase,
      lastSequence: this.lastSequence,
      ...(this.proof ? { proof: publicProof(this.proof) } : {}),
      ...(this.ready ? { selectedThreadId: this.ready.threadId } : {}),
      pendingPromptCount: this.pendingPrompts.size,
      ...(this.closeOutcome?.type === 'failed' ? { failure: failureWithoutMessage(this.closeOutcome.failure) } : {}),
    };
  }

  /** serialize state transitions across transport and public-response races */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operationChain.then(operation);
    this.operationChain = next.then(() => undefined, () => undefined);
    return next;
  }

  /** parse all complete lines while retaining one bounded partial frame */
  private async consumeBytes(chunk: Buffer): Promise<void> {
    let offset = 0;
    // scan the supplied chunk without ever concatenating more than one frame
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset);
      // retain only one bounded partial frame
      if (newline < 0) {
        const tail = chunk.subarray(offset);
        if (this.pendingBytes.length + tail.length > this.maxFrameBytes) throw this.failLocal('control_frame_oversized', undefined, 'transport');
        this.pendingBytes = this.pendingBytes.length === 0 ? Buffer.from(tail) : Buffer.concat([this.pendingBytes, tail]);
        return;
      }
      const piece = chunk.subarray(offset, newline);
      // a complete frame includes its newline in the ceiling
      if (this.pendingBytes.length + piece.length + 1 > this.maxFrameBytes) throw this.failLocal('control_frame_oversized', undefined, 'transport');
      const frame = this.pendingBytes.length === 0 ? piece : Buffer.concat([this.pendingBytes, piece]);
      this.pendingBytes = Buffer.alloc(0);
      offset = newline + 1;
      // empty control frames are never keepalives
      if (frame.length === 0) throw this.failLocal('control_frame_invalid', undefined, 'transport');
      let decoded: unknown;
      try {
        decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame)) as unknown;
      } catch {
        throw this.failLocal('control_frame_invalid', undefined, 'transport');
      }
      const parsed = receiptSchema.safeParse(decoded);
      // closed schemas prevent future authority fields from degrading silently
      if (!parsed.success) throw this.failLocal('control_receipt_invalid', undefined, 'transport');
      await this.handleReceipt(parsed.data);
    }
  }

  /** apply one exact monotonically sequenced lifecycle receipt */
  private async handleReceipt(receipt: Receipt): Promise<void> {
    const firstReconnectReceipt = this.reconnect?.firstReceiptPending === true;
    // reconnect resumes an unknown later sequence while fresh launch begins at one
    if (firstReconnectReceipt) {
      if ((receipt.type !== 'ready' && receipt.type !== 'failed') || receipt.sequence <= this.lastSequence) {
        throw this.failLocal('reconnect_receipt_invalid', undefined, 'transport');
      }
      this.reconnect!.firstReceiptPending = false;
    } else if (receipt.sequence !== this.lastSequence + 1) {
      throw this.failLocal('control_sequence_invalid', undefined, 'transport');
    }
    this.lastSequence = receipt.sequence;
    // typed supervisor failures do not invent owner proof
    if (receipt.type === 'failed') {
      this.acceptFailure(receipt.failure);
      return;
    }
    // provisional reconnect ready is the sole receipt allowed to rotate capability
    if (receipt.type !== 'prepared' && !(receipt.type === 'ready' && this.reconnect !== undefined)) {
      this.assertPinnedProof(receipt.proof, receipt.type === 'controllerAttached' ? this.reconnect?.provisionalReady?.proof : this.proof);
    }
    // lifecycle variants have explicit state ownership
    switch (receipt.type) {
      case 'prepared': await this.acceptPrepared(receipt.proof, receipt.sequence); return;
      case 'initialized':
        if (this.phase !== 'prepared') throw this.failLocal('initialized_out_of_order', undefined, 'transport');
        this.phase = 'initialized';
        await this.persistCurrentOwner(receipt.sequence, undefined);
        return;
      case 'ready':
        if (this.reconnect) await this.acceptReconnectReady(receipt);
        else await this.acceptReady(receipt);
        return;
      case 'promptActivated': await this.acceptPrompt(receipt); return;
      case 'disconnected':
        if (this.phase !== 'closing' || this.closeRequest?.mode !== 'detach') throw this.failLocal('disconnect_out_of_order', undefined, 'transport');
        await this.persistCurrentOwner(receipt.sequence, this.ready?.threadId);
        return;
      case 'stopping':
        if (this.phase !== 'closing' || this.closeRequest?.mode !== 'terminate' || receipt.reason !== this.closeRequest.reason) {
          throw this.failLocal('stopping_mismatch', undefined, 'transport');
        }
        return;
      case 'finalized': await this.acceptClose(receipt.close, receipt.sequence); return;
      case 'closeResult': await this.acceptClose(receipt.close, receipt.sequence); return;
      case 'controllerAttached': await this.acceptControllerAttached(receipt.proof, receipt.sequence); return;
    }
  }

  /** verify and durably retain the first actual process proof */
  private async acceptPrepared(proof: NativeOmxOwnerProof, sequence: number): Promise<void> {
    // prepared is the first receipt of one requested fresh launch
    if (this.phase !== 'requested' || this.proof) throw this.failLocal('prepared_out_of_order', undefined, 'transport');
    // host owner and canonical paths must match exactly
    if (proof.ownerInstanceId !== this.expected.ownerInstanceId
      || proof.canonicalCwd !== this.expected.canonicalCwd
      || proof.canonicalCodexHome !== this.expected.canonicalCodexHome) {
      throw this.failLocal('prepared_identity_mismatch', undefined, 'transport');
    }
    const publicOwner = publicProof(proof);
    let verification: NativeOmxProofVerification;
    try {
      verification = await this.verifyOwnerProof(publicOwner);
    } catch {
      throw this.failLocal('owner_proof_verifier_failed', undefined, 'controller');
    }
    // callback refusal cannot be converted into owner authority
    if (!verification.ok) throw this.failLocal(verification.code, new Error(verification.message), 'controller');
    try {
      await this.persistOwnerProof(cloneOwnerProof(proof), undefined, sequence);
    } catch {
      throw this.failLocal('owner_proof_persist_failed', undefined, 'controller');
    }
    this.proof = proof;
    this.prepared = { proof: publicOwner };
    this.phase = 'prepared';
    settleWaiters(this.preparedWaiters, this.prepared);
  }

  /** retain ready evidence until the actual public thread response agrees */
  private async acceptReady(receipt: ReadyReceipt): Promise<void> {
    // readiness follows initialization exactly once
    if (this.phase !== 'initialized' || this.pendingReady) throw this.failLocal('ready_out_of_order', undefined, 'transport');
    // provisional reconnect activation is outside this fresh-launch controller
    if (receipt.controllerActivation !== undefined) throw this.failLocal('reconnect_unsupported', undefined, 'transport');
    // SessionStart must attest the retained distribution itself
    if (receipt.hook.distributionDigest !== receipt.proof.pluginDistributionDigest) {
      throw this.failLocal('session_start_digest_mismatch', undefined, 'transport');
    }
    this.pendingReady = receipt;
    this.phase = 'ready-pending';
    await this.completeReady();
  }

  /** verify and durably stage one provisional rotated reconnect proof */
  private async acceptReconnectReady(receipt: ReadyReceipt): Promise<void> {
    const reconnect = this.reconnect;
    const retained = reconnect?.retainedProof;
    const activationId = receipt.controllerActivation;
    // reconnect ready is provisional exactly once and must carry activation authority
    if (this.phase !== 'reconnecting' || !reconnect || !retained || !activationId || reconnect.provisionalReady) {
      throw this.failLocal('reconnect_ready_out_of_order', undefined, 'transport');
    }
    // reconnect cannot select a different retained thread or distribution
    if (receipt.threadId !== reconnect.selectedThreadId
      || receipt.hook.distributionDigest !== receipt.proof.pluginDistributionDigest
      || !samePublicProof(receipt.proof, retained)
      || receipt.proof.reconnectCapability === retained.reconnectCapability) {
      throw this.failLocal('reconnect_ready_mismatch', undefined, 'transport');
    }
    let verification: NativeOmxProofVerification;
    try {
      verification = await this.verifyOwnerProof(publicProof(receipt.proof));
    } catch {
      throw this.failLocal('owner_proof_verifier_failed', undefined, 'controller');
    }
    // rotated capability cannot replace process proof verification
    if (!verification.ok) throw this.failLocal(verification.code, new Error(verification.message), 'controller');
    try {
      await this.stageReconnectProof!({
        retainedProof: cloneOwnerProof(retained),
        retainedLastSequence: reconnect.retainedLastSequence,
        provisionalProof: cloneOwnerProof(receipt.proof),
        provisionalSequence: receipt.sequence,
        selectedThreadId: receipt.threadId,
        controllerActivation: activationId,
      });
    } catch {
      throw this.failLocal('reconnect_proof_stage_failed', undefined, 'controller');
    }
    reconnect.provisionalReady = receipt;
    reconnect.activation = { proof: publicProof(receipt.proof), threadId: receipt.threadId, controllerActivation: activationId };
    this.phase = 'reconnect-staged';
    settleWaiters(this.reconnectActivationWaiters, reconnect.activation);
  }

  /** commit provisional owner proof only after the replay attachment barrier */
  private async acceptControllerAttached(proof: NativeOmxOwnerProof, sequence: number): Promise<void> {
    const reconnect = this.reconnect;
    const receipt = reconnect?.provisionalReady;
    // controllerAttached alone cannot create a reconnect lease
    if (this.phase !== 'reconnect-activating' || !reconnect || !receipt) {
      throw this.failLocal('controller_attached_out_of_order', undefined, 'transport');
    }
    try {
      await this.persistOwnerProof(cloneOwnerProof(proof), reconnect.selectedThreadId, sequence);
    } catch {
      throw this.failLocal('owner_proof_persist_failed', undefined, 'controller');
    }
    this.proof = proof;
    this.ready = { proof: publicProof(proof), threadId: reconnect.selectedThreadId, hook: receipt.hook };
    this.phase = 'ready';
    settleWaiters(this.readyWaiters, this.ready);
  }

  /** complete readiness only after control and public protocol evidence converge */
  private async completeReady(): Promise<void> {
    const receipt = this.pendingReady;
    // either side may arrive first without manufacturing the missing side
    if (!receipt || !this.confirmedThreadId || this.ready) return;
    // the public response must select the exact privately prepared thread
    if (receipt.threadId !== this.confirmedThreadId) throw this.failLocal('ready_thread_mismatch', undefined, 'controller');
    try {
      await this.persistOwnerProof(cloneOwnerProof(receipt.proof), receipt.threadId, receipt.sequence);
    } catch {
      throw this.failLocal('owner_proof_persist_failed', undefined, 'controller');
    }
    this.ready = { proof: publicProof(receipt.proof), threadId: receipt.threadId, hook: receipt.hook };
    this.phase = 'ready';
    settleWaiters(this.readyWaiters, this.ready);
  }

  /** retain one activation until its public server-assigned turn agrees */
  private async acceptPrompt(receipt: PromptReceipt): Promise<void> {
    // activation requires a fully confirmed ready thread
    if (this.phase !== 'ready' || receipt.threadId !== this.ready?.threadId) throw this.failLocal('prompt_activation_out_of_order', undefined, 'transport');
    // prompt hooks must attest the retained distribution
    if (receipt.hook.distributionDigest !== receipt.proof.pluginDistributionDigest) {
      throw this.failLocal('prompt_digest_mismatch', undefined, 'transport');
    }
    const pending = this.pendingPrompts.get(receipt.clientUserMessageId);
    // unknown, stale, and duplicate receipts cannot authorize turns
    if (!pending || pending.receipt || pending.threadId !== receipt.threadId) throw this.failLocal('prompt_activation_stale', undefined, 'transport');
    // a response that raced first must name the same exact server turn
    if (pending.confirmedTurnId !== undefined && pending.confirmedTurnId !== receipt.turnId) {
      throw this.failLocal('prompt_turn_mismatch', undefined, 'transport');
    }
    await this.persistCurrentOwner(receipt.sequence, receipt.threadId);
    pending.receipt = receipt;
    this.completePrompt(pending);
  }

  /** publish one prompt only after both exact turn observations exist */
  private completePrompt(pending: PromptExpectation): void {
    // neither receipt-first nor response-first races are authority by themselves
    if (!pending.receipt || !pending.confirmedTurnId) return;
    // both observations must retain one exact server-assigned turn
    if (pending.receipt.turnId !== pending.confirmedTurnId) throw this.failLocal('prompt_turn_mismatch', undefined, 'controller');
    const activation: NativeOmxPromptActivation = {
      proof: publicProof(pending.receipt.proof),
      threadId: pending.receipt.threadId,
      turnId: pending.receipt.turnId,
      clientUserMessageId: pending.receipt.clientUserMessageId,
      hook: pending.receipt.hook,
    };
    this.pendingPrompts.delete(pending.clientUserMessageId);
    this.completedPrompts.set(pending.clientUserMessageId, activation);
    settleWaiters(pending.waiters, activation);
  }

  /** accept only exact cleanup evidence for the requested close mode */
  private async acceptClose(close: NativeOmxCloseReceipt, sequence: number): Promise<void> {
    const proof = this.proof;
    const requested = this.closeRequest;
    // unsolicited cleanup receipts cannot close another holder
    if (this.phase !== 'closing' || !proof || !requested) throw this.failLocal('close_out_of_order', undefined, 'transport');
    // close identity and mode must match the held private capability's proof
    if (close.bindingId !== proof.bindingId || close.bindingGeneration !== proof.bindingGeneration
      || close.rootId !== proof.rootId || close.mode !== requested.mode) {
      throw this.failLocal('close_identity_mismatch', undefined, 'transport');
    }
    // detach retains exactly the live reconnectable holder
    if (close.mode === 'detach' && (close.appServer !== 'running' || close.binding !== 'reconnectable'
      || close.sessionEndObserved || close.stateFlushed)) {
      throw this.failLocal('detach_receipt_invalid', undefined, 'transport');
    }
    // termination succeeds only with exited child and finalized flushed binding
    if (close.mode === 'terminate' && (close.appServer !== 'exited' || close.binding !== 'finalized' || !close.stateFlushed)) {
      throw this.failLocal('terminate_receipt_invalid', undefined, 'transport');
    }
    // reconnectable detach retains the latest durable sequence lower bound
    if (close.mode === 'detach') await this.persistCurrentOwner(sequence, this.ready?.threadId);
    this.closeOutcome = { type: 'closed', close };
    this.phase = 'closed';
    settleWaiters(this.closeWaiters, this.closeOutcome);
  }

  /** accept a typed supervisor failure while preserving its cleanup facts */
  private acceptFailure(receipt: NativeOmxFailureReceipt): void {
    // supplied correlations must match this exact launch
    if ((receipt.launchId !== undefined && receipt.launchId !== this.expected.launchId)
      || (receipt.ownerInstanceId !== undefined && receipt.ownerInstanceId !== this.expected.ownerInstanceId)
      || (receipt.recoveryBindingId !== undefined && this.proof !== undefined && receipt.recoveryBindingId !== this.proof.bindingId)) {
      throw this.failLocal('failure_identity_mismatch', undefined, 'transport');
    }
    const sanitized = sanitizeFailure(receipt, this.privateSecrets());
    const error = new NativeOmxControlError(sanitized.code, sanitized.message, sanitized);
    this.failureError = error;
    this.closeOutcome = { type: 'failed', failure: sanitized, source: 'supervisor' };
    this.phase = 'failed';
    rejectWaiters(this.preparedWaiters, error);
    rejectWaiters(this.readyWaiters, error);
    rejectWaiters(this.reconnectActivationWaiters, error);
    rejectPromptWaiters(this.pendingPrompts, error);
    settleWaiters(this.closeWaiters, this.closeOutcome);
  }

  /** require every later proof to equal the privately pinned prepared proof */
  private assertPinnedProof(proof: NativeOmxOwnerProof, expected = this.proof): void {
    // JSON equality is safe for this closed scalar record and includes the capability
    if (!expected || JSON.stringify(proof) !== JSON.stringify(expected)) {
      throw this.failLocal('owner_proof_changed', undefined, 'transport');
    }
  }

  /** transition to a typed failure without claiming supervisor cleanup */
  private failLocal(code: string, cause: unknown, source: 'transport' | 'controller'): NativeOmxControlError {
    // preserve the first terminal cause across racing failures
    if (this.failureError) return this.failureError;
    const childExisted = this.proof !== undefined;
    const message = sanitizeText(cause instanceof Error ? cause.message : code, this.privateSecrets());
    const failure: NativeOmxFailureReceipt = {
      contract: NATIVE_OMX_CONTROL_CONTRACT,
      launchId: this.expected.launchId,
      ownerInstanceId: this.expected.ownerInstanceId,
      code: id.safeParse(code).success ? code : 'controller_failed',
      message,
      lastProvenStage: this.ready || (this.reconnect && this.proof) ? 'ready' : this.phase === 'initialized' || this.phase === 'ready-pending' ? 'initialized' : childExisted ? 'child' : 'request',
      childExisted,
      bindingCleaned: false,
      childCleaned: false,
      ...(this.proof ? { recoveryBindingId: this.proof.bindingId } : {}),
    };
    const error = new NativeOmxControlError(failure.code, failure.message, failure);
    this.failureError = error;
    this.closeOutcome = { type: 'failed', failure, source };
    this.phase = 'failed';
    rejectWaiters(this.preparedWaiters, error);
    rejectWaiters(this.readyWaiters, error);
    rejectWaiters(this.reconnectActivationWaiters, error);
    rejectPromptWaiters(this.pendingPrompts, error);
    settleWaiters(this.closeWaiters, this.closeOutcome);
    return error;
  }

  /** collect private handshake values solely for failure-message redaction */
  private privateSecrets(): readonly string[] {
    return [
      this.proof?.reconnectCapability,
      this.reconnect?.provisionalReady?.proof.reconnectCapability,
      this.reconnect?.activation?.controllerActivation,
    ].filter((value): value is string => value !== undefined);
  }

  /** advance durable owner sequence only after one receipt is semantically accepted */
  private async persistCurrentOwner(sequence: number, selectedThreadId: string | undefined): Promise<void> {
    const proof = this.proof;
    // accepted owner receipts always require exact retained authority
    if (!proof) throw this.failLocal('owner_proof_missing', undefined, 'controller');
    try {
      await this.persistOwnerProof(cloneOwnerProof(proof), selectedThreadId, sequence);
    } catch {
      throw this.failLocal('owner_proof_persist_failed', undefined, 'controller');
    }
  }

  /** write one complete bounded NDJSON request */
  private async writeFrame(value: unknown): Promise<void> {
    const line = `${JSON.stringify(value)}\n`;
    // outbound control requests obey the same frame ceiling
    if (Buffer.byteLength(line) > this.maxFrameBytes) throw new NativeOmxControlError('control_frame_oversized', 'The OMX control request exceeds the frame limit.');
    await this.send(line);
  }

  /** register one abort-safe bounded waiter */
  private waitOn<T>(waiters: Set<Waiter<T>>, signal?: AbortSignal): Promise<T> {
    // caller cancellation never changes controller authority
    if (signal?.aborted) return Promise.reject(abortError());
    const totalWaiters = this.preparedWaiters.size + this.readyWaiters.size + this.reconnectActivationWaiters.size + this.closeWaiters.size
      + [...this.pendingPrompts.values()].reduce((sum, prompt) => sum + prompt.waiters.size, 0);
    // waiter registration itself has a fixed memory ceiling
    if (totalWaiters >= maximumWaiters) return Promise.reject(new NativeOmxControlError('waiter_limit', 'Too many OMX control waits are pending.'));
    return new Promise<T>((resolve, reject) => {
      const aborted = () => {
        waiter.cleanup();
        reject(abortError());
      };
      const waiter: Waiter<T> = {
        resolve,
        reject,
        cleanup: () => {
          waiters.delete(waiter);
          signal?.removeEventListener('abort', aborted);
        },
      };
      waiters.add(waiter);
      signal?.addEventListener('abort', aborted, { once: true });
    });
  }
}

/** strip the only confidential owner-proof field */
function publicProof(proof: NativeOmxOwnerProof): NativeOmxPublicOwnerProof {
  const { reconnectCapability: _privateCapability, ...safe } = cloneOwnerProof(proof);
  return safe;
}

/** copy private proof before it crosses an injected callback boundary */
function cloneOwnerProof(proof: NativeOmxOwnerProof): NativeOmxOwnerProof {
  return {
    ...proof,
    launcher: { ...proof.launcher },
    appServer: { ...proof.appServer },
  };
}

/** compare one exact PID and process-birth pair */
function sameProcessProof(left: NativeOmxProcessProof, right: NativeOmxProcessProof): boolean {
  return left.pid === right.pid && left.startTime === right.startTime;
}

/** require reconnect proof identity to differ only by private capability */
function samePublicProof(left: NativeOmxOwnerProof, right: NativeOmxOwnerProof): boolean {
  return JSON.stringify(publicProof(left)) === JSON.stringify(publicProof(right));
}

/** settle and remove every waiter exactly once */
function settleWaiters<T>(waiters: Set<Waiter<T>>, value: T): void {
  // cleanup removes abort listeners before callbacks run
  for (const waiter of [...waiters]) {
    waiter.cleanup();
    waiter.resolve(value);
  }
}

/** reject and remove every waiter exactly once */
function rejectWaiters<T>(waiters: Set<Waiter<T>>, error: Error): void {
  // cleanup removes abort listeners before callbacks run
  for (const waiter of [...waiters]) {
    waiter.cleanup();
    waiter.reject(error);
  }
}

/** reject every prompt waiter without retaining orphan promises */
function rejectPromptWaiters(prompts: ReadonlyMap<string, PromptExpectation>, error: Error): void {
  // each pending prompt owns an independent waiter set
  for (const prompt of prompts.values()) rejectWaiters(prompt.waiters, error);
}

/** create a platform-standard abort rejection */
function abortError(): Error {
  return new DOMException('The OMX control wait was aborted.', 'AbortError');
}

/** redact private capability text from untrusted failure messages */
function sanitizeText(message: string, privateSecrets: readonly string[] = []): string {
  let safe = message;
  // every exact retained private value is replaced independently
  for (const secret of privateSecrets) safe = safe.split(secret).join('[redacted]');
  return safe;
}

/** retain typed cleanup facts while redacting untrusted text */
function sanitizeFailure(failure: NativeOmxFailureReceipt, privateSecrets: readonly string[] = []): NativeOmxFailureReceipt {
  return { ...failure, message: sanitizeText(failure.message, privateSecrets) };
}

/** omit arbitrary supervisor text from public status */
function failureWithoutMessage(failure: NativeOmxFailureReceipt): Omit<NativeOmxFailureReceipt, 'message'> {
  const { message: _message, ...safe } = failure;
  return safe;
}
