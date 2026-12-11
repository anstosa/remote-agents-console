import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isObject, type LineChannel } from './structured.js';

// app-server has independent client and server request id spaces
export type CodexRpcId = string | number;
export type CodexServerRequest = { kind: 'request'; id: CodexRpcId; method: string; params?: unknown };
export type CodexRpcNotification = { kind: 'notification'; method: string; params?: unknown };
export type CodexRpcResponse = { kind: 'response'; id: CodexRpcId; result: unknown } | { kind: 'error'; id: CodexRpcId; error: unknown };
export type CodexRpcEnvelope = CodexServerRequest | CodexRpcNotification | CodexRpcResponse;

// retain native identifiers for a single exact user-input request
export type NativeCodexQuestion = { id: string; header: string; question: string; isOther: boolean; isSecret: boolean; options: Array<{ label: string; description: string }> };
export type NativeCodexQuestionRequest = { threadId: string; turnId: string; itemId: string; isBlocking: boolean; questions: NativeCodexQuestion[] };
export type NativeCodexApprovalDecision = 'grant' | 'deny' | 'cancel';
export type NativeCodexApprovalRequest = NativeCodexQuestionRequest & { approval: 'command' | 'file'; detail?: string };
export type NativeCodexInteractiveRequest = NativeCodexQuestionRequest | NativeCodexApprovalRequest;
export type NativeCodexAnswers = Record<string, { answers: [string] }>;

const maxLineBytes = 4 * 1024 * 1024;
// match the holder's bounded line budget for exact full-history replies
const maxHistoryLineBytes = 64 * 1024 * 1024;
const historyMethods = new Set(['thread/resume', 'thread/read', 'thread/turns/list']);
const maxPendingRequests = 128;
const maxServerRequests = 32;
const approvalChoices = [
  { label: 'Approve once', description: 'Allow only this command or file change.' },
  { label: 'Decline', description: 'Deny this request and continue the turn.' },
  { label: 'Cancel', description: 'Deny this request and interrupt the turn.' }
] as const;
const commandApprovalKeys = new Set(['approvalId', 'command', 'commandActions', 'cwd', 'environmentId', 'itemId', 'kind', 'networkApprovalContext', 'proposedExecpolicyAmendment', 'proposedNetworkPolicyAmendments', 'reason', 'startedAtMs', 'threadId', 'turnId']);
const fileApprovalKeys = new Set(['grantRoot', 'itemId', 'reason', 'startedAtMs', 'threadId', 'turnId']);

// bound protocol text before holding it in question state
const boundedText = (value: unknown, limit: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= limit;

// require one installed approval payload without accepting undocumented permission profiles
function approvalBase(value: unknown, keys: ReadonlySet<string>): { threadId: string; turnId: string; itemId: string; reason?: string } | undefined {
  if (!isObject(value) || Object.keys(value).some(key => !keys.has(key)) || !boundedText(value.threadId, 256) || !boundedText(value.turnId, 256) || !boundedText(value.itemId, 256) || !Number.isSafeInteger(value.startedAtMs) || Number(value.startedAtMs) < 0 || value.reason !== undefined && value.reason !== null && (typeof value.reason !== 'string' || value.reason.length > 8192)) return undefined;
  return { threadId: value.threadId, turnId: value.turnId, itemId: value.itemId, ...(typeof value.reason === 'string' && value.reason.trim() !== '' ? { reason: value.reason } : {}) };
}

// parse only one-shot command and file approval callbacks from the installed schema
export function nativeCodexApproval(request: CodexServerRequest): NativeCodexApprovalRequest | undefined {
  const value = request.params;
  const command = request.method === 'item/commandExecution/requestApproval';
  const file = request.method === 'item/fileChange/requestApproval';
  // all other callbacks, including generic permission profiles, remain unsupported
  if (!command && !file) return undefined;
  const base = approvalBase(value, command ? commandApprovalKeys : fileApprovalKeys);
  // reject session-wide file grants and command subtypes with distinct approval semantics
  if (base === undefined || !isObject(value) || file && value.grantRoot !== undefined && value.grantRoot !== null || command && value.kind !== undefined && value.kind !== 'command') return undefined;
  // validate optional installed fields before using any part of the request
  if (command && (value.approvalId !== undefined && value.approvalId !== null && !boundedText(value.approvalId, 256) || value.command !== undefined && value.command !== null && (typeof value.command !== 'string' || value.command.length > 65_536) || value.cwd !== undefined && value.cwd !== null && (typeof value.cwd !== 'string' || value.cwd.length > 8_192) || value.environmentId !== undefined && value.environmentId !== null && !boundedText(value.environmentId, 256) || value.commandActions !== undefined && value.commandActions !== null && (!Array.isArray(value.commandActions) || value.commandActions.length > 64) || value.proposedExecpolicyAmendment !== undefined && value.proposedExecpolicyAmendment !== null && (!Array.isArray(value.proposedExecpolicyAmendment) || value.proposedExecpolicyAmendment.length > 64) || value.proposedNetworkPolicyAmendments !== undefined && value.proposedNetworkPolicyAmendments !== null && (!Array.isArray(value.proposedNetworkPolicyAmendments) || value.proposedNetworkPolicyAmendments.length > 64) || value.networkApprovalContext !== undefined && value.networkApprovalContext !== null && !isObject(value.networkApprovalContext))) return undefined;
  const subject = command ? 'Approve this command?' : 'Approve these file changes?';
  const detail = command && typeof value.command === 'string' && value.command.trim() !== '' ? value.command : base.reason;
  return {
    ...base,
    isBlocking: true,
    approval: command ? 'command' : 'file',
    ...(detail === undefined ? {} : { detail }),
    questions: [{ id: 'decision', header: 'Approval', question: subject, isOther: false, isSecret: false, options: approvalChoices.map(choice => ({ ...choice })) }]
  };
}

// parse either supported interactive callback without widening the accepted method set
export function nativeCodexInteractiveRequest(request: CodexServerRequest): NativeCodexInteractiveRequest | undefined {
  return nativeCodexQuestion(request) ?? nativeCodexApproval(request);
}

// parse the native question contract without accepting an automatic resolution deadline
export function nativeCodexQuestion(request: CodexServerRequest): NativeCodexQuestionRequest | undefined {
  const value = request.params;
  if (request.method !== 'item/tool/requestUserInput' || !isObject(value) || !boundedText(value.threadId, 256) || !boundedText(value.turnId, 256) || !boundedText(value.itemId, 256) || typeof value.isBlocking !== 'boolean' || value.autoResolutionMs != null || !Array.isArray(value.questions) || value.questions.length < 1 || value.questions.length > 3) return undefined;
  const questions: NativeCodexQuestion[] = [];
  // preserve field order and avoid ambiguous duplicated answer keys
  for (const item of value.questions) {
    if (!isObject(item) || !boundedText(item.id, 256) || typeof item.header !== 'string' || item.header.length > 256 || !boundedText(item.question, 8192) || questions.some(question => question.id === item.id) || (item.isOther !== undefined && typeof item.isOther !== 'boolean') || (item.isSecret !== undefined && typeof item.isSecret !== 'boolean') || (item.options != null && (!Array.isArray(item.options) || item.options.length > 16))) return undefined;
    const options: NativeCodexQuestion['options'] = [];
    // preserve exact choice values instead of using the displayed index upstream
    for (const option of item.options ?? []) {
      if (!isObject(option) || !boundedText(option.label, 1024) || typeof option.description !== 'string' || option.description.length > 4096 || options.some(existing => existing.label === option.label)) return undefined;
      options.push({ label: option.label, description: option.description });
    }
    questions.push({ id: item.id, header: item.header, question: item.question, isOther: item.isOther === true, isSecret: item.isSecret === true, options });
  }
  return { threadId: value.threadId, turnId: value.turnId, itemId: value.itemId, isBlocking: value.isBlocking, questions };
}

// build only a complete explicit answer set for the exact observed request
export function nativeCodexAnswers(request: CodexServerRequest, supplied: Record<string, string>): NativeCodexAnswers | undefined {
  const native = nativeCodexInteractiveRequest(request);
  // require one answer for every field and no unobserved answer keys
  if (native === undefined || Object.keys(supplied).length !== native.questions.length) return undefined;
  const entries: Array<[string, { answers: [string] }]> = [];
  // preserve native field order in the durable and upstream payloads
  for (const question of native.questions) {
    const answer = Object.hasOwn(supplied, question.id) ? supplied[question.id] : undefined;
    // reject blank, oversized, or out-of-range values before durable acceptance
    if (!boundedText(answer, 8192) || answer.trim() === '' || question.options.length > 0 && !question.isOther && !question.options.some(option => option.label === answer)) return undefined;
    entries.push([question.id, { answers: [answer] }]);
  }
  const answers = Object.fromEntries(entries) as NativeCodexAnswers;
  const roundTrip = JSON.parse(JSON.stringify(answers)) as unknown;
  // require every protocol id to survive as an own serialized key
  if (!isObject(roundTrip) || Object.keys(roundTrip).length !== native.questions.length || native.questions.some(question => !Object.hasOwn(roundTrip, question.id))) return undefined;
  return answers;
}

// map the explicit displayed choice to the durable permission decision
export function nativeCodexApprovalDecision(request: CodexServerRequest, supplied: Record<string, string>): NativeCodexApprovalDecision | undefined {
  if (nativeCodexApproval(request) === undefined || Object.keys(supplied).length !== 1) return undefined;
  return supplied.decision === 'Approve once' ? 'grant' : supplied.decision === 'Decline' ? 'deny' : supplied.decision === 'Cancel' ? 'cancel' : undefined;
}

// accept only the canonical complete answer body produced for this request
function validNativeAnswer(request: CodexServerRequest, result: unknown): boolean {
  // reject widened or partially structured response bodies
  if (!isObject(result) || !isObject(result.answers) || Object.keys(result).length !== 1) return false;
  const entries: Array<[string, string]> = [];
  // recover the single native answer value without accepting additional fields
  for (const [id, value] of Object.entries(result.answers)) {
    // require the app-server's exact one-answer entry shape
    if (!isObject(value) || Object.keys(value).length !== 1 || !Array.isArray(value.answers) || value.answers.length !== 1 || typeof value.answers[0] !== 'string') return false;
    entries.push([id, value.answers[0]]);
  }
  const flat = Object.fromEntries(entries);
  const canonical = nativeCodexAnswers(request, flat);
  return canonical !== undefined && isDeepStrictEqual(result.answers, canonical);
}

// accept only the three reviewed one-shot approval outcomes
function validNativeApproval(request: CodexServerRequest, result: unknown): boolean {
  if (nativeCodexApproval(request) === undefined || !isObject(result) || Object.keys(result).length !== 1) return false;
  return result.decision === 'accept' || result.decision === 'decline' || result.decision === 'cancel';
}

// accept bounded ids in both protocol namespaces without coercing them
const validId = (value: unknown): value is CodexRpcId => typeof value === 'number' ? Number.isSafeInteger(value) : typeof value === 'string' && value.length > 0 && value.length <= 256;

// classify by envelope shape before considering any request id
export function parseCodexRpcLine(line: string, historyResponse?: (id: string) => boolean): CodexRpcEnvelope {
  const bytes = Buffer.byteLength(line);
  const large = bytes > maxLineBytes;
  // reject malformed or oversized input without exposing its contents
  if (large && (historyResponse === undefined || bytes > maxHistoryLineBytes)) throw new Error('Codex app-server protocol line exceeds the limit');
  let value: unknown;
  try { value = JSON.parse(line) as unknown; } catch { throw new Error('Codex app-server sent invalid JSON'); }
  // the protocol permits an absent jsonrpc field but not a different version
  if (!isObject(value) || ('jsonrpc' in value && value.jsonrpc !== '2.0')) throw new Error('Codex app-server sent an invalid envelope');
  // larger frames must be successful thread snapshots or turn pages for an exact pending history request
  if (large && ('method' in value || 'error' in value || typeof value.id !== 'string' || !historyResponse?.(value.id) || !isObject(value.result)
      || !isObject(value.result.thread) && !Array.isArray(value.result.data))) throw new Error('Codex app-server protocol line exceeds the limit');
  // a server request always has a method even when its id is numeric
  if ('method' in value) {
    if (typeof value.method !== 'string' || value.method.length === 0 || value.method.length > 256 || 'result' in value || 'error' in value) throw new Error('Codex app-server sent an invalid method envelope');
    const method = value.method;
    const params = 'params' in value ? { params: value.params } : {};
    // reject invalid ids rather than mistaking a request for a notification
    if ('id' in value) {
      if (!validId(value.id)) throw new Error('Codex app-server sent an invalid request id');
      return { kind: 'request', id: value.id, method, ...params };
    }
    return { kind: 'notification', method, ...params };
  }
  // a response must contain precisely one result or error
  if (!validId(value.id) || ('result' in value) === ('error' in value)) throw new Error('Codex app-server sent an invalid response');
  return 'error' in value ? { kind: 'error', id: value.id, error: value.error } : { kind: 'response', id: value.id, result: value.result };
}

type Pending = { method: string; resolve(value: unknown): void; reject(error: Error): void; diagnoseStockSandboxProbe?: true };

/** Content-free client error that retains only a native JSON-RPC code. */
export class CodexRpcRequestError extends Error {
  // discard native messages and data because they may contain private payloads
  constructor(readonly code?: number) { super('Codex app-server rejected the request'); }
}

export type StockOmxSandboxProbeClassification = Readonly<{
  permissionDenied: boolean;
  sandboxSetup: boolean;
  namespaceFailure: boolean;
  bubblewrapFailure: boolean;
  missingFile: boolean;
}>;

export type StockOmxSandboxProbeRpcRefusal = Readonly<{
  boundary: 'local-environment-unavailable' | 'exec-build-failed' | 'managed-proxy-failed' | 'exec-start-failed' | 'invalid-params' | 'other';
  code?: number;
  classification: StockOmxSandboxProbeClassification;
}>;

// classify only a small fixed vocabulary without preserving private diagnostics
export function classifyStockOmxSandboxProbeOutput(output: string): StockOmxSandboxProbeClassification {
  return {
    permissionDenied: /permission denied|access denied|operation not permitted/iu.test(output),
    sandboxSetup: /sandbox setup|sandbox initialization|failed to (initialize|launch|run|start) sandbox|sandbox error|sandbox failed/iu.test(output),
    namespaceFailure: /namespace failed|namespace: operation not permitted|creating new namespace|unshare failed/iu.test(output),
    bubblewrapFailure: /bwrap:|bubblewrap:/iu.test(output),
    missingFile: /no such file|file not found|not a directory/iu.test(output),
  };
}

/** The fixture-only error retains a bounded projection, never native message or data. */
export class StockOmxSandboxProbeRpcError extends CodexRpcRequestError {
  // retain only the typed projection alongside the ordinary error shape
  constructor(readonly rpcRefusal: StockOmxSandboxProbeRpcRefusal) { super(rpcRefusal.code); }
}

// recognize only either exact fixed fixture request
function isFixedStockSandboxProbe(method: string, params: unknown): boolean {
  return method === 'command/exec' && isObject(params)
    && (Object.keys(params).sort().join('\0') === 'command\0cwd\0outputBytesCap\0timeoutMs'
      || Object.keys(params).sort().join('\0') === 'command\0cwd\0outputBytesCap\0sandboxPolicy\0timeoutMs'
        && isObject(params.sandboxPolicy) && Object.keys(params.sandboxPolicy).join('\0') === 'type'
        && params.sandboxPolicy.type === 'dangerFullAccess')
    && Array.isArray(params.command) && params.command.length === 1 && params.command[0] === '/usr/bin/pwd'
    && typeof params.cwd === 'string' && isAbsolute(params.cwd) && params.cwd.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(params.cwd)
    && params.outputBytesCap === 4096 && params.timeoutMs === 10000;
}

// project known native refusal boundaries before discarding the original error envelope
function projectStockSandboxProbeRefusal(code: number | undefined, rawMessage: unknown): StockOmxSandboxProbeRpcRefusal {
  const message = typeof rawMessage === 'string' && Buffer.byteLength(rawMessage) <= 4096 ? rawMessage : '';
  const boundedCode = code !== undefined && code >= -2_147_483_648 && code <= 2_147_483_647 ? code : undefined;
  const boundary = boundedCode === -32602 ? 'invalid-params'
    : message === 'local environment is not configured' ? 'local-environment-unavailable'
    : message.startsWith('exec failed:') ? 'exec-build-failed'
    : message.startsWith('failed to start managed network proxy:') ? 'managed-proxy-failed'
    : message.startsWith('failed to spawn command:') ? 'exec-start-failed'
    : 'other';
  return { boundary, ...(boundedCode === undefined ? {} : { code: boundedCode }), classification: classifyStockOmxSandboxProbeOutput(message) };
}

type CodexRpcHandlers = {
  request(request: CodexServerRequest): void;
  notification(notification: CodexRpcNotification): void;
  failed(error: Error): void;
  diagnoseStockSandboxProbe?: true;
};

/**
 * Bidirectional app-server RPC over the existing holder channel. This is deliberately not an
 * Agent registration: interactive server requests need a separate, verified authority and
 * resolution contract before any managed launch can use this client.
 */
export class CodexLineClient {
  private readonly prefix = `rac-${randomUUID()}`;
  private nextId = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly incoming = new Map<CodexRpcId, { request: CodexServerRequest; attempted: boolean }>();
  private closed = false;

  // connect both directions before receiving any buffered replay
  constructor(private readonly channel: LineChannel, private readonly handlers: CodexRpcHandlers) {
    channel.onClose(() => this.fail(new Error('Codex app-server channel closed')));
    channel.onLine(line => this.receive(line));
  }

  // send one client request without a user-question deadline
  request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed || this.pending.size >= maxPendingRequests) return Promise.reject(new Error('Codex app-server client is unavailable'));
    const id = `${this.prefix}-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      // only the injected fixture mode can project errors from this fixed request
      const diagnoseStockSandboxProbe = this.handlers.diagnoseStockSandboxProbe === true && isFixedStockSandboxProbe(method, params);
      this.pending.set(id, { method, resolve, reject, ...(diagnoseStockSandboxProbe ? { diagnoseStockSandboxProbe: true } : {}) });
      // treat a failed write as an uncertain transport failure
      try { this.channel.send(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })); }
      catch { this.fail(new Error('Codex app-server request write failed')); }
    });
  }

  // send a client notification without generating a request id
  notify(method: string, params?: unknown): void {
    if (this.closed) throw new Error('Codex app-server client is closed');
    try { this.channel.send(JSON.stringify({ method, ...(params === undefined ? {} : { params }) })); }
    catch { this.fail(new Error('Codex app-server notification write failed')); }
  }

  // handle only the exact observed sender request, never a guessed id
  respondToQuestion(request: CodexServerRequest, result: unknown): void {
    // this feasibility client cannot grant any other kind of callback
    if (request.method !== 'item/tool/requestUserInput') throw new Error('Codex app-server request is not native user input');
    // never send a partial, empty, or automatically populated response
    if (!validNativeAnswer(request, result)) throw new Error('Codex app-server question answer is incomplete or invalid');
    this.reply(request, { result });
  }

  // respond only to exact installed command/file approval callbacks with a one-shot outcome
  respondToApproval(request: CodexServerRequest, result: unknown): void {
    if (!validNativeApproval(request, result)) throw new Error('Codex app-server approval decision is invalid');
    this.reply(request, { result });
  }

  // reject unsupported callbacks without granting or answering them
  refuse(request: CodexServerRequest): void {
    // a real native question must remain pending until explicit operator action
    if (request.method === 'item/tool/requestUserInput' || nativeCodexApproval(request) !== undefined) throw new Error('Native user input cannot be automatically refused');
    this.reply(request, { error: { code: -32601, message: 'Unsupported app-server request' } });
  }

  // send at most one response attempt for this observation
  private reply(request: CodexServerRequest, body: { result: unknown } | { error: { code: number; message: string } }): void {
    const pending = this.incoming.get(request.id);
    if (this.closed || pending?.request !== request || pending.attempted) throw new Error('Codex app-server request is no longer current');
    pending.attempted = true;
    try { this.channel.send(JSON.stringify({ id: request.id, ...body })); }
    catch {
      // propagate uncertainty so durable authority cannot record normal success
      const error = new Error('Codex app-server response outcome is unknown');
      this.fail(error);
      throw error;
    }
  }

  // route responses and requests in independent namespaces
  private receive(line: string): void {
    if (this.closed) return;
    try {
      // decode a larger line only while a bounded history response is outstanding
      const historyPending = Buffer.byteLength(line) > maxLineBytes && [...this.pending.values()].some(pending => historyMethods.has(pending.method));
      const message = parseCodexRpcLine(line, historyPending ? id => historyMethods.has(this.pending.get(id)?.method ?? '') : undefined);
      if (message.kind === 'request') {
        // identical replay is harmless, but a changed request cannot be answered
        const previous = this.incoming.get(message.id);
        if (previous !== undefined) {
          if (!isDeepStrictEqual(previous.request, message)) throw new Error('Codex app-server changed a pending request');
          return;
        }
        if (this.incoming.size >= maxServerRequests) throw new Error('Codex app-server pending requests exceed the limit');
        this.incoming.set(message.id, { request: message, attempted: false });
        this.handlers.request(message);
      } else if (message.kind === 'notification') {
        // only a thread-bound resolution can retire a pending question
        if (message.method === 'serverRequest/resolved' && isObject(message.params) && validId(message.params.requestId)) {
          const observed = this.incoming.get(message.params.requestId);
          if (isObject(observed?.request.params) && typeof message.params.threadId === 'string' && observed.request.params.threadId === message.params.threadId) this.incoming.delete(message.params.requestId);
        }
        this.handlers.notification(message);
      } else if (typeof message.id === 'string') {
        // ignore stale or foreign responses without touching server requests
        const pending = this.pending.get(message.id);
        if (pending === undefined) return;
        this.pending.delete(message.id);
        // retain only content-free native error classification for bounded fallback decisions
        if (message.kind === 'error') {
          const detail = isObject(message.error) ? message.error : undefined;
          const codeValue = detail?.code;
          // retain only a numeric classification and discard arbitrary error content
          const code = Number.isSafeInteger(codeValue) ? Number(codeValue) : undefined;
          // preserve ordinary errors unchanged outside the exact fixture request
          pending.reject(pending.diagnoseStockSandboxProbe === true
            ? new StockOmxSandboxProbeRpcError(projectStockSandboxProbeRefusal(code, detail?.message))
            : new CodexRpcRequestError(code));
        }
        else pending.resolve(message.result);
      }
    } catch {
      this.fail(new Error('Codex app-server protocol could not be reconciled'));
    }
  }

  // detach without answering a pending server request
  close(): void { this.fail(new Error('Codex app-server client detached'), false); }

  // resolve the local lifecycle exactly once without synthesizing an answer
  private fail(error: Error, report = true): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.incoming.clear();
    this.channel.close();
    if (report) this.handlers.failed(error);
  }
}
