/** one JSON-RPC request identity in the client-to-server namespace */
export type NativeOmxRpcId = string | number;

/** one outbound line observation for the host bridge */
export type NativeOmxRpcOutbound =
  | Readonly<{ type: 'forward' }>
  | Readonly<{ type: 'select'; id: NativeOmxRpcId; method: 'thread/start' | 'thread/resume' }>
  | Readonly<{ type: 'resume'; id: NativeOmxRpcId; threadId: string }>
  | Readonly<{ type: 'prompt'; id: NativeOmxRpcId; threadId: string; clientUserMessageId: string }>;

/** one inbound line observation for the host bridge */
export type NativeOmxRpcInbound =
  | Readonly<{ type: 'forward' }>
  | Readonly<{ type: 'selected'; id: NativeOmxRpcId; threadId: string }>
  | Readonly<{ type: 'resumed'; id: NativeOmxRpcId; threadId: string; cwd: string }>
  | Readonly<{ type: 'selection-error'; id: NativeOmxRpcId }>
  | Readonly<{ type: 'prompt-started'; id: NativeOmxRpcId; threadId: string; turnId: string; clientUserMessageId: string }>
  | Readonly<{ type: 'prompt-error'; id: NativeOmxRpcId; threadId: string; clientUserMessageId: string }>;

type PendingRequest =
  | Readonly<{ type: 'passthrough' }>
  | Readonly<{ type: 'selection'; method: 'thread/start' | 'thread/resume'; requestedThreadId?: string }>
  | Readonly<{ type: 'resume'; requestedThreadId: string }>
  | Readonly<{ type: 'prompt'; threadId: string; clientUserMessageId: string }>;

const exactId = /^[A-Za-z0-9._:-]{1,160}$/u;
const defaultPendingLimit = 1024;

/** expose one stable fail-closed tracker error */
export class NativeOmxRpcTrackerError extends Error {
  readonly code: string;

  /** retain a bounded machine-readable failure category */
  constructor(code: string, message: string) {
    super(message);
    this.name = 'NativeOmxRpcTrackerError';
    this.code = code;
  }
}

/** correlate actual public app-server requests without predicting native identifiers */
export class NativeOmxRpcTracker {
  private readonly pending = new Map<string, PendingRequest>();
  private selectedThreadId?: string;
  private selectionObserved = false;

  /** constrain outstanding client requests independently from line framing */
  constructor(private readonly expectedCwd?: string, private readonly pendingLimit = defaultPendingLimit) {
    // invalid bounds cannot silently disable the memory ceiling
    if ((expectedCwd !== undefined && expectedCwd.length === 0)
      || !Number.isSafeInteger(pendingLimit) || pendingLimit < 1 || pendingLimit > defaultPendingLimit) {
      throw new NativeOmxRpcTrackerError('pending_limit_invalid', 'The native OMX RPC pending-request limit is invalid.');
    }
  }

  /** initialize one recovered tracker with an independently proved retained thread */
  static forReconnect(expectedCwd: string, selectedThreadId: string, pendingLimit = defaultPendingLimit): NativeOmxRpcTracker {
    const tracker = new NativeOmxRpcTracker(expectedCwd, pendingLimit);
    // recovery authority comes from the private owner record and live host proof
    if (exactIdentifier(selectedThreadId) === undefined) {
      throw new NativeOmxRpcTrackerError('selected_thread_invalid', 'The recovered native OMX thread is invalid.');
    }
    tracker.selectedThreadId = selectedThreadId;
    tracker.selectionObserved = true;
    return tracker;
  }

  /** observe one exact client line before it reaches the app-server */
  observeOutbound(line: string): NativeOmxRpcOutbound {
    const message = parseRecord(line);
    // malformed and non-request input remains the app-server's responsibility
    if (message === undefined || typeof message.method !== 'string') return { type: 'forward' };
    const id = rpcId(message.id);
    // notifications carry no response correlation
    if (id === undefined) {
      // lifecycle-bearing methods must always have an actual response id
      if (message.method === 'thread/start' || message.method === 'thread/resume' || message.method === 'turn/start') {
        throw new NativeOmxRpcTrackerError('request_id_missing', 'A native OMX lifecycle request is missing its JSON-RPC id.');
      }
      return { type: 'forward' };
    }
    const key = rpcKey(id);
    // concurrent reuse could bind a response to the wrong public request
    if (this.pending.has(key)) throw new NativeOmxRpcTrackerError('request_id_duplicate', 'A native OMX JSON-RPC id is already pending.');
    // all request ids are retained so unrelated traffic cannot collide with lifecycle responses
    if (this.pending.size >= this.pendingLimit) throw new NativeOmxRpcTrackerError('pending_request_limit', 'Too many native OMX JSON-RPC requests are pending.');

    // selection after readiness is limited to an exact capability-free replay
    if (message.method === 'thread/start' || message.method === 'thread/resume') {
      const params = record(message.params);
      const requestedThreadId = message.method === 'thread/resume' ? exactIdentifier(params?.threadId) : undefined;
      // an already selected bridge permits only exact same-thread resume with no overrides
      if (this.selectedThreadId !== undefined) {
        if (message.method !== 'thread/resume' || requestedThreadId !== this.selectedThreadId
          || params === undefined || !exactKeys(params, ['threadId'])) {
          throw new NativeOmxRpcTrackerError('thread_reselection_unsupported', 'The native OMX bridge cannot select another thread or apply resume overrides.');
        }
        this.pending.set(key, { type: 'resume', requestedThreadId });
        return { type: 'resume', id, threadId: requestedThreadId };
      }
      // concurrent or repeated initial selection cannot race public identity
      if (this.selectionObserved) {
        throw new NativeOmxRpcTrackerError('thread_reselection_unsupported', 'The fresh native OMX bridge cannot select another thread.');
      }
      // resume must identify the exact existing thread before dispatch
      if (message.method === 'thread/resume' && requestedThreadId === undefined) {
        throw new NativeOmxRpcTrackerError('thread_resume_invalid', 'The native OMX thread resume request is invalid.');
      }
      this.selectionObserved = true;
      this.pending.set(key, { type: 'selection', method: message.method, ...(requestedThreadId === undefined ? {} : { requestedThreadId }) });
      return { type: 'select', id, method: message.method };
    }

    // prompt starts bind only to the one actual selected thread
    if (message.method === 'turn/start') {
      const params = record(message.params);
      const threadId = exactIdentifier(params?.threadId);
      const clientUserMessageId = exactIdentifier(params?.clientUserMessageId);
      // missing or foreign selectors never reach the supervised child
      if (threadId === undefined || clientUserMessageId === undefined || threadId !== this.selectedThreadId) {
        throw new NativeOmxRpcTrackerError('prompt_request_invalid', 'The native OMX prompt request does not match the selected thread.');
      }
      this.pending.set(key, { type: 'prompt', threadId, clientUserMessageId });
      return { type: 'prompt', id, threadId, clientUserMessageId };
    }

    this.pending.set(key, { type: 'passthrough' });
    return { type: 'forward' };
  }

  /** observe one exact server line before it reaches the holder client */
  observeInbound(line: string): NativeOmxRpcInbound {
    const message = parseRecord(line);
    // raw lines, notifications and server-to-client requests are never synthesized or consumed
    if (message === undefined || typeof message.method === 'string') return { type: 'forward' };
    const id = rpcId(message.id);
    // messages without a response id cannot satisfy an outbound request
    if (id === undefined) return { type: 'forward' };
    const key = rpcKey(id);
    const pending = this.pending.get(key);
    // unmatched responses remain byte-for-byte app-server output
    if (pending === undefined) return { type: 'forward' };
    this.pending.delete(key);
    // ordinary responses have no lifecycle gate
    if (pending.type === 'passthrough') return { type: 'forward' };
    const hasError = Object.prototype.hasOwnProperty.call(message, 'error');
    const hasResult = Object.prototype.hasOwnProperty.call(message, 'result');
    // contradictory response envelopes cannot advance authority
    if (hasError === hasResult) throw new NativeOmxRpcTrackerError('response_invalid', 'The native OMX JSON-RPC response envelope is invalid.');

    // a thread selection error cannot produce readiness
    if (pending.type === 'selection' || pending.type === 'resume') {
      if (hasError) return { type: 'selection-error', id };
      const resultThreadId = exactIdentifier(record(record(message.result)?.thread)?.id);
      // only result.thread.id is the actual selected public identity
      if (resultThreadId === undefined || pending.requestedThreadId !== undefined && pending.requestedThreadId !== resultThreadId) {
        throw new NativeOmxRpcTrackerError('thread_response_invalid', 'The native OMX thread response is invalid.');
      }
      // replay additionally proves the retained canonical working directory
      if (pending.type === 'resume') {
        const cwd = record(message.result)?.cwd;
        if (typeof cwd !== 'string' || this.expectedCwd === undefined || cwd !== this.expectedCwd) {
          throw new NativeOmxRpcTrackerError('thread_response_invalid', 'The native OMX thread resume response does not prove the retained working directory.');
        }
        return { type: 'resumed', id, threadId: resultThreadId, cwd };
      }
      this.selectedThreadId = resultThreadId;
      return { type: 'selected', id, threadId: resultThreadId };
    }

    // an exact public refusal retires only its correlated prompt expectation
    if (hasError) return { type: 'prompt-error', id, threadId: pending.threadId, clientUserMessageId: pending.clientUserMessageId };
    const turnId = exactIdentifier(record(record(message.result)?.turn)?.id);
    // the actual server-assigned turn is required before activation can converge
    if (turnId === undefined) throw new NativeOmxRpcTrackerError('turn_response_invalid', 'The native OMX turn response is invalid.');
    return { type: 'prompt-started', id, threadId: pending.threadId, turnId, clientUserMessageId: pending.clientUserMessageId };
  }

  /** expose only the non-secret selected public thread */
  selectedThread(): string | undefined {
    return this.selectedThreadId;
  }
}

/** parse an untrusted line without changing it */
function parseRecord(line: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  // malformed JSON is preserved for the actual protocol peer
  try { parsed = JSON.parse(line) as unknown; } catch { return undefined; }
  return record(parsed);
}

/** narrow one plain JSON object */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** narrow one response identity without coercion */
function rpcId(value: unknown): NativeOmxRpcId | undefined {
  // JSON-RPC string and finite number ids retain distinct namespaces
  if (typeof value === 'string') return value;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** keep string and numeric request ids collision-free */
function rpcKey(value: NativeOmxRpcId): string {
  return `${typeof value}:${String(value)}`;
}

/** accept only identifiers the private OMX contract can correlate */
function exactIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && exactId.test(value) ? value : undefined;
}

/** require an exact field set without accepting future authority fields */
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
