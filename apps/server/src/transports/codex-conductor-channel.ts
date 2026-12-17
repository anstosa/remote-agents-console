import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { isAbsolute, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { codexConductorRefreshApplied, codexConductorRefreshRequest } from './codex-conductor-context.js';
import { codexConductorControllerMac, codexConductorRequestId, type CodexConductorChallenge } from './codex-conductor-holder-control.js';
import { CodexRpcRequestError, nativeCodexAnswers, nativeCodexQuestion, parseCodexRpcLine, type CodexRpcEnvelope, type CodexServerRequest } from './codex.js';
import { isObject } from './structured.js';
import { codexConductorSidecarFrame, codexConductorSidecarMutation, codexConductorSidecarResult, type CodexConductorSidecarFrame,
  type CodexConductorSidecarMutation, type CodexConductorSidecarResult } from './codex-conductor-sidecar-control.js';

const maximumInput = 12 * 1024 * 1024;
const maximumOutput = 4 * 1024 * 1024;
const maximumNativeLine = 4 * 1024 * 1024;
const maximumReplay = 4096;
const maximumPending = 32;
const defaultMetadataMs = 5000;
const questionMethod = 'item/tool/requestUserInput';
const toolMethod = 'item/tool/call';
const wireId = /^rac-conductor-([1-9][0-9]{0,15})-([1-9][0-9]{0,15})$/u;
const identity = /^[a-zA-Z0-9_.:-]{1,160}$/u;
const writes = new Set(['initialize', 'thread/start', 'thread/resume', 'turn/start', 'turn/interrupt', 'thread/name/set']);
const reservableWrites = new Set(['turn/start', 'turn/interrupt', 'thread/name/set']);

export type CodexConductorConnectedPeer = Readonly<{ socket: Socket; path: string; holderId: string; generation: string; signal: AbortSignal }>;
export type CodexConductorPeerProof = Readonly<{
  /** positive, independently established peer proof for the exact still-owned connected socket */
  current(): boolean;
  revoked?: AbortSignal;
}>;
export type CodexConductorChannelCallback = Readonly<{ sequence: number; request: CodexServerRequest }>;
export type CodexConductorChannelFrame = Readonly<{ sequence: number; line: string; message: Readonly<CodexRpcEnvelope>;
  origin: 'observer' | 'live'; callback?: CodexConductorChannelCallback }>;
export type CodexConductorChannelCut = Readonly<{ epoch: number; cut: number; questions: readonly CodexConductorChannelCallback[] }>;
export type CodexConductorChannelRetirement = Readonly<{ holderId: string; generation: string; epoch?: number; cut: number; ackSent?: number; attemptedCompactionId?: string }>;
export type CodexConductorChannelOptions = Readonly<{
  path: string; holderId: string; generation: string; key: Buffer; after: number;
  attestPeer(peer: CodexConductorConnectedPeer): CodexConductorPeerProof | undefined | Promise<CodexConductorPeerProof | undefined>;
  /** accept each exact frame synchronously; observer frames never grant tool/refresh callback authority */
  observe(frame: CodexConductorChannelFrame): undefined;
  /** retire only this connection's external role authority before the socket is destroyed */
  revoke(retired: CodexConductorChannelRetirement): undefined;
  signal?: AbortSignal;
  metadataMs?: number;
}>;
export type CodexConductorRequestReservation = Readonly<{ id: string; line: string; response: Promise<unknown> }>;
export type CodexConductorCompactionReservation = CodexConductorRequestReservation;
export type CodexConductorSidecarReservation = Readonly<{ frame: CodexConductorSidecarMutation; epoch: number }>;
type Pending = { id: string; response: Promise<unknown>; resolve(result: unknown): void; reject(error: Error): void };
type Exchange = { type: string; timer: NodeJS.Timeout; accept(value: Record<string, unknown>): void; reject(error: Error): void };
type ReplayFrame = { sequence: number; line: string; message: Readonly<CodexRpcEnvelope> };

// classify cursor numbers without coercing an invalid sequence or epoch
function cursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// require exact fixed envelope fields with only reviewed optional parameters
function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return isObject(value) && required.every(name => Object.hasOwn(value, name)) && Object.keys(value).every(name => required.includes(name) || optional.includes(name));
}

// freeze parsed protocol evidence before it leaves the owning channel
function freezeJson<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    // only bounded parsed JSON values reach this recursive projector
    for (const nested of Object.values(value)) freezeJson(nested);
    Object.freeze(value);
  }
  return value;
}

// distinguish retained thread reads from metadata that may contact providers or reload policy
function metadataRequest(method: string, supplied: unknown, active: boolean): boolean {
  const params = supplied === undefined ? {} : supplied;
  // normalize only the absent parameter object, never a raw capability
  const page = (value: Record<string, unknown>) => (value.cursor === undefined || typeof value.cursor === 'string' && value.cursor.length <= 4096)
    && (value.limit === undefined || cursor(value.limit) && value.limit > 0 && value.limit <= 100);
  // an opaque thread id still receives the holder's independent exact selection check
  const thread = (value: unknown) => typeof value === 'string' && identity.test(value);
  switch (method) {
    // do not let observers refresh credentials, fetch catalogs or reload cloud policy
    case 'config/read': return active && fields(params, [], ['includeLayers']) && (params.includeLayers === undefined || params.includeLayers === false);
    case 'account/read': return active && fields(params, [], ['refreshToken']) && (params.refreshToken === undefined || params.refreshToken === false);
    case 'model/list': return active && fields(params, [], ['cursor', 'limit']) && page(params);
    case 'experimentalFeature/list': return active && fields(params, [], ['cursor', 'limit', 'threadId']) && page(params)
      && (params.threadId === undefined || thread(params.threadId));
    case 'thread/loaded/list': return fields(params, []);
    // only the separately qualified cache-only endpoint may inspect policy before activation
    case 'thread/contextRefresh/readback': return fields(params, ['threadId']) && thread(params.threadId);
    // a paginated live thread read with turns can flush native persistence
    case 'thread/read': return fields(params, ['threadId'], ['includeTurns']) && thread(params.threadId)
      && (params.includeTurns === undefined || params.includeTurns === false || active && params.includeTurns === true);
    case 'thread/turns/list': return fields(params, ['threadId'], ['cursor', 'limit', 'sortDirection', 'itemsView']) && thread(params.threadId) && page(params)
      && (params.sortDirection === undefined || params.sortDirection === 'asc' || params.sortDirection === 'desc')
      && (params.itemsView === undefined || typeof params.itemsView === 'string' && identity.test(params.itemsView));
    default: return false;
  }
}

// a promise can be retained across journal awaits without producing unhandled rejections
function pending(id: string): Pending {
  let resolve!: Pending['resolve'];
  let reject!: Pending['reject'];
  const response = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
  void response.catch(() => undefined);
  return { id, response, resolve, reject };
}

// reconstruct only the holder's typed question snapshot, not a caller-supplied request object
function snapshotRequest(value: unknown): CodexServerRequest | undefined {
  if (!fields(value, ['kind', 'id', 'method', 'params']) || value.kind !== 'request' || !cursor(value.id) || value.method !== questionMethod) return undefined;
  const request: CodexServerRequest = { kind: 'request', id: value.id, method: questionMethod, params: value.params };
  return nativeCodexQuestion(request) === undefined ? undefined : freezeJson(request);
}

// compare exact request or turn identity before accepting evidence that a callback retired
function retiredBy(message: Readonly<CodexRpcEnvelope>, request: CodexServerRequest): boolean {
  if (message.kind !== 'notification' || !isObject(message.params) || !isObject(request.params) || request.params.threadId !== message.params.threadId) return false;
  const params = message.params;
  const resolution = message.method === 'serverRequest/resolved' && request.method === questionMethod
    || message.method === codexConductorRefreshApplied && request.method === codexConductorRefreshRequest && request.params.windowId === params.windowId;
  return resolution && params.requestId === request.id || message.method === 'turn/completed' && isObject(params.turn) && params.turn.id === request.params.turnId;
}

/** own only the authenticated controller socket; durable policy and native process ownership stay external */
export class CodexConductorChannel {
  private readonly socket: Socket;
  private readonly options: Omit<CodexConductorChannelOptions, 'key'>;
  private readonly abort = new AbortController();
  private readonly metadataMs: number;
  private proof?: CodexConductorPeerProof;
  private phase: 'connecting' | 'observer' | 'active' | 'refusing' | 'closed' = 'connecting';
  private sidecarSequence = 0;
  private reservedSidecar?: CodexConductorSidecarReservation;
  private exchange?: Exchange;
  private epoch?: number;
  private attached = false;
  private cut: number;
  private ackSent?: number;
  private sequence = 0;
  private observing = false;
  private closeReason?: Error;
  private components: Buffer[] = [];
  private bytes = 0;
  private readonly pending = new Map<string, Pending>();
  private callbacks = new Map<number, CodexConductorChannelCallback>();
  private reserved?: { token: CodexConductorRequestReservation; pending: Pending; method: string };
  private attemptedCompactionId?: string;

  // open a socket with no protocol writes before independent peer verification
  private constructor(options: Omit<CodexConductorChannelOptions, 'key'>) {
    this.options = options;
    this.cut = options.after;
    this.metadataMs = options.metadataMs ?? defaultMetadataMs;
    this.socket = connect(options.path);
    this.socket.on('data', this.data);
    this.socket.on('close', this.close);
    this.socket.on('error', this.close);
    options.signal?.addEventListener('abort', this.close, { once: true });
  }

  // independently prove the connected peer, then authenticate only to that exact holder
  static async attach(options: CodexConductorChannelOptions): Promise<CodexConductorChannel> {
    const { key, ...rest } = options;
    const timeout = options.metadataMs ?? defaultMetadataMs;
    if (!isAbsolute(rest.path) || normalize(rest.path) !== rest.path || Buffer.byteLength(rest.path) > 100 || rest.path.includes('\0')
      || !identity.test(rest.holderId) || !identity.test(rest.generation) || !Buffer.isBuffer(key) || key.length !== 32
      || !cursor(rest.after) || !Number.isInteger(timeout) || timeout < 10 || timeout > 30_000 || rest.signal?.aborted === true) throw new Error('Conductor channel identity unavailable');
    const channel = new CodexConductorChannel(Object.freeze(rest));
    const secret = Buffer.from(key);
    try {
      await channel.establish(secret);
      return channel;
    } catch {
      channel.close();
      throw new Error('Conductor channel attachment unavailable');
    } finally { secret.fill(0); }
  }

  // expose the last observed cut, not a durable receipt or mutation capability
  snapshot(): CodexConductorChannelCut {
    this.requireCurrent();
    if (this.epoch === undefined) throw new Error('Conductor observation unavailable');
    return Object.freeze({ epoch: this.epoch, cut: this.cut, questions: Object.freeze([...this.callbacks.values()].filter(callback => callback.request.method === questionMethod)) });
  }

  // explicitly fetch one observer cut since live frames are not delivered before activation
  async catchUp(): Promise<CodexConductorChannelCut> {
    return await this.observer(async () => await this.fetchCut());
  }

  // pump bounded catchup exchanges while awaiting the one exact observer RPC response
  async read(method: string, params?: unknown): Promise<unknown> {
    if (!metadataRequest(method, params, false)) throw new Error('Conductor observer request unavailable');
    return await this.observer(async () => {
      const request = this.allocate(method, params);
      const deadline = performance.now() + this.metadataMs;
      // a pending question is never answered or canceled by this independent read queue
      while (this.pending.has(request.id)) {
        const before = this.cut;
        const remaining = deadline - performance.now();
        if (remaining <= 0) { this.close(); throw new Error('Conductor observation unavailable'); }
        await this.fetchCut(remaining);
        // avoid polling empty windows without bounding question or model lifetime
        if (this.pending.has(request.id) && this.cut === before) await this.metadataPause(Math.min(20, Math.max(1, deadline - performance.now())));
      }
      return await request.response;
    });
  }

  // require a trusted external admission for the newest exact read and acknowledged cut
  async activate(confirm: (cut: CodexConductorChannelCut) => boolean | Promise<boolean>): Promise<boolean> {
    return await this.observer(async () => {
      const selected = await this.fetchCut();
      // operator and domain reconciliation remain outside the transport
      if (await confirm(selected) !== true) return false;
      this.requireCurrent();
      const latest = await this.fetchCut();
      // any movement while awaiting confirmation requires a new reconciliation
      if (selected.cut !== latest.cut || !isDeepStrictEqual(selected.questions, latest.questions)) return false;
      this.ack();
      await this.exchangeWith('active', { type: 'activate', cut: latest.cut }, value => {
        // promote inside frame consumption so coalesced first live frames remain ordered
        if (!fields(value, ['type', 'epoch']) || value.epoch !== latest.epoch || this.phase !== 'observer') throw new Error('Conductor activation unavailable');
        this.phase = 'active';
      });
      this.requireCurrent();
      return true;
    });
  }

  // distinguish native selection and a local proposal from the exact host's positive effect admission
  async confirmEffects(threadId: string): Promise<boolean> {
    this.requireCurrent();
    const epoch = this.epoch;
    if (this.phase !== 'active' || epoch === undefined || !identity.test(threadId)) return false;
    await this.exchangeWith('effects-confirmed', { type: 'confirm-effects', threadId }, value => {
      if (!fields(value, ['type', 'epoch', 'threadId']) || value.epoch !== epoch || value.threadId !== threadId)
        throw new Error('Conductor effect admission unavailable');
    });
    this.requireCurrent();
    return true;
  }

  // reserve exact effect metadata before the parent records its private dispatch-unknown grant
  reserveSidecar(op: CodexConductorSidecarMutation['op'], operationId: string, requestSha256: string): CodexConductorSidecarReservation | undefined {
    this.requireCurrent();
    if (this.phase !== 'active' || this.epoch === undefined || this.reservedSidecar !== undefined || this.exchange !== undefined) return undefined;
    const frame = codexConductorSidecarFrame({ op, operationId, requestSha256, sequence: this.sidecarSequence + 1 });
    if (frame === undefined || !codexConductorSidecarMutation(frame)) return undefined;
    const reservation = Object.freeze({ frame, epoch: this.epoch });
    this.reservedSidecar = reservation;
    return reservation;
  }

  // abandon a pre-send reservation only; a durable parent grant is never reverted by client state
  cancelSidecar(reservation: CodexConductorSidecarReservation): void {
    if (this.reservedSidecar === reservation) this.reservedSidecar = undefined;
  }

  // consume only this channel's original reservation and never resend after an uncertain write
  async sendSidecar(reservation: CodexConductorSidecarReservation): Promise<CodexConductorSidecarResult> {
    this.requireCurrent();
    if (this.reservedSidecar !== reservation || this.phase !== 'active' || this.epoch !== reservation.epoch || this.exchange !== undefined) {
      throw new Error('Conductor sidecar write unavailable');
    }
    this.reservedSidecar = undefined;
    return await this.sidecarExchange(reservation.frame);
  }

  // only the fixed read operations may bypass the private effect grant
  async readSidecar(op: 'compact-helper.status' | 'watch.status' | 'watch.read', operationId: string, requestSha256: string,
    read?: Readonly<{ from: number; limit: number }>): Promise<CodexConductorSidecarResult> {
    this.requireCurrent();
    const frame = codexConductorSidecarFrame({ op, operationId, requestSha256, sequence: this.sidecarSequence + 1, ...(read === undefined ? {} : { read }) });
    if (this.phase !== 'active' || this.reservedSidecar !== undefined || this.exchange !== undefined || frame === undefined
        || codexConductorSidecarMutation(frame)) throw new Error('Conductor sidecar read unavailable');
    return await this.sidecarExchange(frame);
  }

  // acknowledge only the exact sidecar receipt; it says nothing about command completion
  private async sidecarExchange(frame: CodexConductorSidecarFrame): Promise<CodexConductorSidecarResult> {
    this.requireCurrent();
    const epoch = this.epoch;
    if (epoch === undefined || this.phase !== 'active' || frame.sequence !== this.sidecarSequence + 1) throw new Error('Conductor sidecar unavailable');
    this.sidecarSequence = frame.sequence;
    let result: CodexConductorSidecarResult | undefined;
    await this.exchangeWith('sidecar-receipt', { type: 'sidecar', frame }, value => {
      if (!fields(value, ['type', 'epoch', 'sequence', 'result']) || value.epoch !== epoch || value.sequence !== frame.sequence
          || (result = codexConductorSidecarResult(frame, value.result)) === undefined) throw new Error('Conductor sidecar receipt unavailable');
    });
    this.requireCurrent();
    if (result === undefined) throw new Error('Conductor sidecar receipt unavailable');
    return result;
  }

  // send reviewed active RPCs without allowing a generic manual compact bypass
  async request(method: string, params?: unknown): Promise<unknown> {
    if (this.phase !== 'active' || !writes.has(method) && !metadataRequest(method, params, true)) throw new Error('Conductor request unavailable');
    return await this.allocate(method, params).response;
  }

  // forward only the fixed reviewed lifecycle notification
  initialized(): void {
    if (this.phase !== 'active' || this.reserved !== undefined) throw new Error('Conductor notification unavailable');
    this.send({ type: 'rpc', line: '{"method":"initialized"}' });
  }

  // prepare only reviewed active writes so durable admission can bind the exact native bytes
  reserveRequest(method: 'turn/start' | 'turn/interrupt' | 'thread/name/set', params: unknown): CodexConductorRequestReservation | undefined {
    if (!reservableWrites.has(method)) return undefined;
    return this.reserveNative(method, params);
  }

  // manual compaction keeps its distinct journal-only entrypoint
  reserveCompaction(threadId: string): CodexConductorCompactionReservation | undefined {
    if (typeof threadId !== 'string' || !identity.test(threadId)) return undefined;
    return this.reserveNative('thread/compact/start', { threadId });
  }

  // cancel only a wholly unused reservation, leaving the next native id unconsumed
  cancelReserved(token: CodexConductorRequestReservation): boolean {
    const selected = this.reserved;
    if (selected?.token !== token) return false;
    this.reserved = undefined;
    selected.pending.reject(new Error('Conductor request reservation unused'));
    return true;
  }

  // the journal's sole synchronous stdio seam, called only after fsynced dispatch-unknown
  writeReserved(line: string): undefined {
    const selected = this.reserved;
    if (this.phase !== 'active' || selected === undefined || selected.token.line !== line || selected.token.id !== this.nextId()) throw new Error('Conductor request reservation unavailable');
    this.requireCurrent();
    const encoded = this.encode({ type: 'rpc', line });
    this.reserved = undefined;
    this.sequence++;
    // only a manual compact attempt belongs in the compaction recovery receipt
    if (selected.method === 'thread/compact/start') this.attemptedCompactionId = selected.token.id;
    this.pending.set(selected.token.id, selected.pending);
    this.writeEncoded(encoded);
    return undefined;
  }

  // send only an explicit normalized answer for the still-held native question
  answer(callback: CodexConductorChannelCallback, supplied: Readonly<Record<string, string>>): boolean {
    if (!this.ownsCallback(callback) || callback.request.method !== questionMethod) return false;
    const answers = nativeCodexAnswers(callback.request, { ...supplied });
    return answers !== undefined && this.sendCallback(callback, { type: 'answer', sequence: callback.sequence, result: { answers } });
  }

  // never expose a generic callback result path for a native operator question
  result(callback: CodexConductorChannelCallback, result: unknown): boolean {
    return this.ownsCallback(callback) && (callback.request.method === toolMethod || callback.request.method === codexConductorRefreshRequest)
      && this.sendCallback(callback, { type: 'result', sequence: callback.sequence, result });
  }

  // await only the host's terminal negative enqueue receipt, never an operator answer or a native turn
  async refuseRefresh(callback: CodexConductorChannelCallback): Promise<boolean> {
    // an old, copied or non-refresh callback cannot enter the terminal negative protocol
    if (!this.ownsCallback(callback) || callback.request.method !== codexConductorRefreshRequest || this.exchange !== undefined) return false;
    this.phase = 'refusing';
    this.callbacks.delete(callback.sequence);
    try {
      await this.exchangeWith('refresh-refused', { type: 'refuse-refresh-terminal', sequence: callback.sequence }, value => {
        // only this authenticated physical holder can confirm the exact epoch and callback enqueue
        if (!fields(value, ['type', 'epoch', 'sequence']) || value.epoch !== this.epoch || value.sequence !== callback.sequence) throw new Error('Conductor terminal refusal unavailable');
      });
      return true;
    } catch { return false; }
    finally {
      // authority is withdrawn only after the terminal receipt or a bounded metadata failure
      this.close();
    }
  }

  // revoke exact external controller authority synchronously before destroying its socket
  close = (): void => {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    this.closeReason = new Error('Conductor channel closed');
    try { this.options.revoke(Object.freeze({ holderId: this.options.holderId, generation: this.options.generation,
      ...(!this.attached || this.epoch === undefined ? {} : { epoch: this.epoch }), cut: this.cut, ...(this.ackSent === undefined ? {} : { ackSent: this.ackSent }),
      ...(this.attemptedCompactionId === undefined ? {} : { attemptedCompactionId: this.attemptedCompactionId }) })); }
    catch { /* revoke failure never leaves the old socket active */ }
    this.abort.abort();
    this.options.signal?.removeEventListener('abort', this.close);
    this.proof?.revoked?.removeEventListener('abort', this.close);
    this.exchange?.reject(this.closeReason);
    this.exchange = undefined;
    for (const entry of this.pending.values()) entry.reject(this.closeReason);
    this.pending.clear();
    this.reserved?.pending.reject(this.closeReason);
    this.reserved = undefined;
    this.reservedSidecar = undefined;
    this.callbacks.clear();
    this.components = [];
    this.bytes = 0;
    this.socket.destroy();
  };

  // keep both connection establishment and the independent attestation bounded
  private async establish(secret: Buffer): Promise<void> {
    await this.metadataWait(new Promise<void>(resolve => this.socket.once('connect', resolve)));
    const proof = await this.metadataWait(Promise.resolve(this.options.attestPeer(Object.freeze({ socket: this.socket, path: this.options.path,
      holderId: this.options.holderId, generation: this.options.generation, signal: this.abort.signal }))));
    // a close while the verifier awaited may not expose a nonce, mac or replay
    if (proof === undefined || this.abort.signal.aborted || this.socket.destroyed) throw new Error('Conductor peer unavailable');
    this.proof = { current: () => proof.current(), ...(proof.revoked === undefined ? {} : { revoked: proof.revoked }) };
    this.proof.revoked?.addEventListener('abort', this.close, { once: true });
    this.requireCurrent();
    const nonce = randomUUID();
    let challenge: CodexConductorChallenge | undefined;
    await this.exchangeWith('challenge', { type: 'challenge', nonce, after: this.cut }, value => {
      if (!fields(value, ['type', 'challenge']) || !fields(value.challenge, ['holderId', 'generation', 'controllerNonce', 'challengeId', 'epoch', 'after'])
        || value.challenge.holderId !== this.options.holderId || value.challenge.generation !== this.options.generation
        || value.challenge.controllerNonce !== nonce || value.challenge.after !== this.cut || !cursor(value.challenge.epoch) || value.challenge.epoch < 1) throw new Error('Conductor challenge unavailable');
      challenge = value.challenge as CodexConductorChallenge;
    });
    this.requireCurrent();
    const selected = challenge!;
    const mac = codexConductorControllerMac(secret, selected);
    await this.exchangeWith('attached', { type: 'authenticate', challengeId: selected.challengeId, mac }, value => {
      if (!fields(value, ['type', 'epoch', 'cut', 'replay', 'questions']) || value.epoch !== selected.epoch) throw new Error('Conductor attachment unavailable');
      this.epoch = selected.epoch;
      this.phase = 'observer';
      this.applyCut(value);
      // a candidate epoch is not external retirement evidence until its complete cut was validated
      this.attached = true;
    });
    this.ack();
  }

  // serialize observer reads, replay and activation around one holder cut
  private async observer<T>(run: () => Promise<T>): Promise<T> {
    if (this.phase !== 'observer' || this.observing) throw new Error('Conductor observer busy');
    this.requireCurrent();
    this.observing = true;
    try { return await run(); }
    finally { this.observing = false; }
  }

  // read and acknowledge a complete contiguous observer replay
  private async fetchCut(timeout = this.metadataMs): Promise<CodexConductorChannelCut> {
    await this.exchangeWith('catchup', { type: 'catchup', cut: this.cut }, value => {
      if (!fields(value, ['type', 'cut', 'replay', 'questions'])) throw new Error('Conductor catchup unavailable');
      this.applyCut(value);
    }, timeout);
    this.ack();
    return this.snapshot();
  }

  // validate the whole replay and snapshot before exposing any of the new cut
  private applyCut(value: Record<string, unknown>): void {
    const cut = value.cut;
    if (!cursor(cut) || cut < this.cut || !Array.isArray(value.replay) || value.replay.length !== cut - this.cut
      || value.replay.length > maximumReplay || !Array.isArray(value.questions) || value.questions.length > maximumPending) throw new Error('Conductor replay gap');
    const frames = value.replay.map((frame: unknown, index) => this.decodeFrame(frame, this.cut + index + 1, false));
    const bySequence = new Map(frames.map(frame => [frame.sequence, frame.message]));
    const responses = new Set<string | number>();
    // a second receipt in the same batch cannot settle or impersonate the first
    for (const { message } of frames) {
      if (message.kind !== 'response' && message.kind !== 'error') continue;
      if (responses.has(message.id)) throw new Error('Conductor duplicate response');
      responses.add(message.id);
    }
    const questions = new Map<number, CodexConductorChannelCallback>();
    const ids = new Set<number | string>();
    // pending questions are independently snapshotted even when their frames were already acknowledged
    for (const record of value.questions) {
      if (!fields(record, ['sequence', 'request']) || !cursor(record.sequence) || record.sequence < 1 || record.sequence > cut || questions.has(record.sequence)) throw new Error('Conductor question snapshot unavailable');
      const sequence = record.sequence;
      const request = snapshotRequest(record.request);
      const known = bySequence.get(sequence) ?? this.callbacks.get(sequence)?.request;
      if (request === undefined || ids.has(request.id) || known !== undefined && !isDeepStrictEqual(known, request)
        || frames.some(frame => frame.sequence > sequence && retiredBy(frame.message, request))) throw new Error('Conductor question snapshot conflict');
      ids.add(request.id);
      questions.set(sequence, this.callbacks.get(sequence) ?? Object.freeze({ sequence, request }));
    }
    // older tool and refresh request frames are read-only reconciliation data
    for (const frame of frames) this.deliver(frame, 'observer');
    this.callbacks = new Map([...questions].sort(([left], [right]) => left - right));
  }

  // record the local ack write, never imply a holder or durable consumer confirmation
  private ack(): void { this.send({ type: 'ack', sequence: this.cut }); this.ackSent = this.cut; }

  // validate frame order, bounded native JSON and the allocator's epoch namespace
  private decodeFrame(value: unknown, sequence: number, live: boolean): ReplayFrame {
    if (!fields(value, live ? ['type', 'sequence', 'line'] : ['sequence', 'line']) || value.sequence !== sequence || !cursor(sequence)
      || typeof value.line !== 'string' || /[\r\n]/u.test(value.line) || Buffer.byteLength(value.line) > maximumNativeLine) throw new Error('Conductor native frame unavailable');
    const message = freezeJson(parseCodexRpcLine(value.line));
    if (message.kind === 'response' || message.kind === 'error') {
      const id = typeof message.id === 'string' ? wireId.exec(message.id) : null;
      const epoch = Number(id?.[1]);
      const number = Number(id?.[2]);
      if (this.epoch === undefined || !cursor(epoch) || !cursor(number) || epoch > this.epoch
        || epoch === this.epoch && (number > this.sequence || !this.pending.has(String(message.id)))) throw new Error('Conductor native response identity unavailable');
    } else if (message.kind === 'request' && (!cursor(message.id) || ![questionMethod, toolMethod, codexConductorRefreshRequest].includes(message.method))) throw new Error('Conductor native callback unavailable');
    return { sequence, line: value.line, message };
  }

  // deliver one validated frame, then settle only its exact current pending request
  private deliver(frame: ReplayFrame, origin: 'observer' | 'live'): void {
    this.requireCurrent();
    const { message } = frame;
    let callback: CodexConductorChannelCallback | undefined;
    if (origin === 'live' && message.kind === 'request') {
      if (this.callbacks.size >= maximumPending || [...this.callbacks.values()].some(entry => entry.request.id === message.id)
        || message.method === questionMethod && nativeCodexQuestion(message) === undefined) throw new Error('Conductor live callback unavailable');
      callback = Object.freeze({ sequence: frame.sequence, request: message });
      this.callbacks.set(callback.sequence, callback);
    } else if (message.kind === 'notification') {
      // retire exact observations without synthesizing a response
      for (const [sequence, value] of this.callbacks) if (retiredBy(message, value.request)) this.callbacks.delete(sequence);
    }
    if (this.options.observe(Object.freeze({ ...frame, origin, ...(callback === undefined ? {} : { callback }) })) !== undefined) throw new Error('Conductor replay consumer unavailable');
    this.requireCurrent();
    this.cut = frame.sequence;
    if (message.kind === 'response' || message.kind === 'error') {
      const request = this.pending.get(String(message.id));
      if (request === undefined) return;
      this.pending.delete(request.id);
      if (message.kind === 'response') request.resolve(message.result);
      else request.reject(new CodexRpcRequestError(isObject(message.error) && Number.isSafeInteger(message.error.code) ? Number(message.error.code) : undefined));
    }
  }

  // an observed callback object is a one-use transport reference, not Console permission
  private ownsCallback(callback: CodexConductorChannelCallback): boolean {
    return this.phase === 'active' && this.callbacks.get(callback.sequence) === callback;
  }

  // unknown delivery cannot be retried on this or another controller
  private sendCallback(callback: CodexConductorChannelCallback, envelope: unknown): boolean {
    if (!this.ownsCallback(callback)) return false;
    try {
      this.requireCurrent();
      const encoded = this.encode(envelope);
      this.callbacks.delete(callback.sequence);
      this.writeEncoded(encoded);
      return true;
    } catch { return false; }
  }

  // ordinary allocation and manual reservation use the same exact native namespace
  private nextId(): string {
    if (this.epoch === undefined) throw new Error('Conductor request identity unavailable');
    return codexConductorRequestId({ epoch: this.epoch }, this.sequence + 1);
  }

  // take no allocator position until the complete fixed envelope passes the actual byte ceiling
  private reserveNative(method: string, params: unknown): CodexConductorRequestReservation | undefined {
    if (this.phase !== 'active' || this.reserved !== undefined || this.pending.size >= maximumPending) return undefined;
    this.requireCurrent();
    const id = this.nextId();
    const line = JSON.stringify({ id, method, params });
    this.encode({ type: 'rpc', line });
    const request = pending(id);
    const token = Object.freeze({ id, line, response: request.response });
    this.reserved = { token, pending: request, method };
    return token;
  }

  // preflight local parsing/size before taking a native request id
  private allocate(method: string, params: unknown): Pending {
    if (this.reserved !== undefined || this.pending.size >= maximumPending) throw new Error('Conductor allocator held');
    this.requireCurrent();
    const id = this.nextId();
    const line = JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) });
    const encoded = this.encode({ type: 'rpc', line });
    const request = pending(id);
    this.sequence++;
    this.pending.set(id, request);
    this.writeEncoded(encoded);
    return request;
  }

  // never send a challenge, replay request or action on stale independent peer proof
  private requireCurrent(): void {
    try {
      if (this.phase !== 'closed' && !this.socket.destroyed && this.proof !== undefined && this.proof.revoked?.aborted !== true
        && this.options.signal?.aborted !== true && this.proof.current() === true && !this.isClosed()) return;
    } catch { /* an unavailable proof is not current ownership */ }
    this.close();
    throw new Error('Conductor peer unavailable');
  }

  // a verifier can synchronously revoke the channel before returning
  private isClosed(): boolean { return this.abort.signal.aborted || this.socket.destroyed || this.proof?.revoked?.aborted === true; }

  // encode a single transport envelope within the holder's actual byte limit
  private encode(value: unknown): string {
    const line = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(line) > maximumOutput) throw new Error('Conductor output unavailable');
    return line;
  }

  // any potentially started socket write failure retires this exact controller
  private writeEncoded(encoded: string): void {
    try {
      this.requireCurrent();
      if (this.socket.writableLength + Buffer.byteLength(encoded) > maximumOutput || !this.socket.writable) throw new Error('Conductor socket output unavailable');
      this.socket.write(encoded);
    } catch {
      this.close();
      throw new Error('Conductor socket write unavailable');
    }
  }

  // no raw caller can write to the socket through this private frame seam
  private send(value: unknown): void { this.writeEncoded(this.encode(value)); }

  // wait for exactly one challenged or observer metadata response
  private async exchangeWith(type: string, message: unknown, apply: (value: Record<string, unknown>) => void, timeout = this.metadataMs): Promise<void> {
    this.requireCurrent();
    if (this.exchange !== undefined) throw new Error('Conductor metadata busy');
    return await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(this.close, timeout);
      this.exchange = { type, timer,
        // apply synchronously before the next frame in the same socket chunk
        accept: value => { apply(value); resolve(); },
        reject: error => { clearTimeout(timer); reject(error); } };
      try { this.send(message); }
      catch { this.close(); }
    });
  }

  // bounded attachment metadata only; this deadline never answers or cancels a native question
  private async metadataWait<T>(operation: Promise<T>): Promise<T> {
    let cancel!: () => void;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        cancel = () => reject(new Error('Conductor attachment unavailable'));
        if (this.abort.signal.aborted) cancel();
        else this.abort.signal.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(this.close, this.metadataMs);
      })]);
    } finally { clearTimeout(timer); this.abort.signal.removeEventListener('abort', cancel); }
  }

  // poll only observer metadata without keeping extra timers after disconnect
  private async metadataPause(ms: number): Promise<void> {
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); this.abort.signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, ms);
      if (this.abort.signal.aborted) done();
      else this.abort.signal.addEventListener('abort', done, { once: true });
    });
    this.requireCurrent();
  }

  // process each bounded UTF-8 newline frame with no unsolicited pre-proof inputs
  private data = (chunk: Buffer): void => {
    try {
      let offset = 0;
      while (offset < chunk.length) {
        this.requireCurrent();
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.length : newline;
        const part = chunk.subarray(offset, end);
        this.bytes += part.length;
        if (this.bytes > maximumInput || this.components.length >= 65536) throw new Error('Conductor socket input unavailable');
        this.components.push(part);
        if (newline === -1) return;
        const line = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(this.components, this.bytes));
        this.components = []; this.bytes = 0;
        this.receive(JSON.parse(line));
        offset = newline + 1;
      }
    } catch { this.close(); }
  };

  // separate metadata exchanges from live native frames and reject all foreign envelope types
  private receive(value: unknown): void {
    if (!isObject(value)) throw new Error('Conductor envelope unavailable');
    const waiting = this.exchange;
    if (waiting !== undefined && value.type === waiting.type) {
      clearTimeout(waiting.timer);
      // retain the reject path until decoding completed, even if the consumer fails
      try { waiting.accept(value); }
      catch (error) { waiting.reject(new Error('Conductor metadata unavailable')); throw error; }
      finally { this.exchange = undefined; }
      return;
    }
    if (this.phase === 'refusing' && value.type === 'frame') {
      // terminal refusal cannot resume: validate queued native data without releasing payload or callback authority
      this.cut = this.decodeFrame(value, this.cut + 1, true).sequence;
      return;
    }
    // no terminal refusal path can return to ordinary observation or active effects
    if (this.phase !== 'active' || value.type !== 'frame') throw new Error('Conductor frame unavailable');
    this.deliver(this.decodeFrame(value, this.cut + 1, true), 'live');
    this.ack();
  }
}

// expose the sole independently attested controller client factory
export async function connectCodexConductorChannel(options: CodexConductorChannelOptions): Promise<CodexConductorChannel> {
  return await CodexConductorChannel.attach(options);
}
