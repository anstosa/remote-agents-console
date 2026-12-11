import { describe, expect, it } from 'vitest';
import { NativeOmxRpcTracker, NativeOmxRpcTrackerError } from '../src/transports/native-omx-rpc-tracker.js';

/** serialize one JSON-RPC line without adding transport framing */
function line(value: unknown): string {
  return JSON.stringify(value);
}

// prove exact public request and response correlation
describe('NativeOmxRpcTracker lifecycle correlation', () => {
  // bind only the actual thread and server-assigned turn ids
  it('tracks the first thread selection and exact prompt response without predicting a turn', () => {
    const tracker = new NativeOmxRpcTracker();

    expect(tracker.observeOutbound(line({ id: 1, method: 'thread/start', params: { cwd: '/workspace' } }))).toEqual({ type: 'select', id: 1, method: 'thread/start' });
    expect(tracker.selectedThread()).toBeUndefined();
    expect(tracker.observeInbound(line({ id: 1, result: { thread: { id: 'thread-actual' } } }))).toEqual({ type: 'selected', id: 1, threadId: 'thread-actual' });
    expect(tracker.selectedThread()).toBe('thread-actual');

    expect(tracker.observeOutbound(line({ id: 'prompt-request', method: 'turn/start', params: {
      threadId: 'thread-actual', clientUserMessageId: 'client-message-1', input: [],
    } }))).toEqual({ type: 'prompt', id: 'prompt-request', threadId: 'thread-actual', clientUserMessageId: 'client-message-1' });
    expect(tracker.observeInbound(line({ id: 'prompt-request', result: { turn: { id: 'turn-from-server' } } }))).toEqual({
      type: 'prompt-started', id: 'prompt-request', threadId: 'thread-actual', turnId: 'turn-from-server', clientUserMessageId: 'client-message-1',
    });
  });

  // require an exact resume result
  it('rejects a resume response for a different thread', () => {
    const tracker = new NativeOmxRpcTracker();
    tracker.observeOutbound(line({ id: 2, method: 'thread/resume', params: { threadId: 'thread-requested' } }));

    expect(() => tracker.observeInbound(line({ id: 2, result: { thread: { id: 'thread-other' } } })))
      .toThrowError(expect.objectContaining({ code: 'thread_response_invalid' }));
  });

  // admit only the holder's exact post-ready replay without changing selection
  it('tracks an exact same-thread resume and proves its retained cwd', () => {
    const tracker = new NativeOmxRpcTracker('/workspace');
    tracker.observeOutbound(line({ id: 1, method: 'thread/start', params: { cwd: '/workspace' } }));
    tracker.observeInbound(line({ id: 1, result: { thread: { id: 'thread-1' }, cwd: '/workspace' } }));

    expect(tracker.observeOutbound(line({ id: 2, method: 'thread/resume', params: { threadId: 'thread-1' } })))
      .toEqual({ type: 'resume', id: 2, threadId: 'thread-1' });
    expect(tracker.observeInbound(line({ id: 2, result: { thread: { id: 'thread-1' }, cwd: '/workspace' } })))
      .toEqual({ type: 'resumed', id: 2, threadId: 'thread-1', cwd: '/workspace' });
    expect(tracker.selectedThread()).toBe('thread-1');
  });

  // recovered holders begin with only their independently proved native selection
  it('initializes reconnect correlation without fabricating another selection', () => {
    const tracker = NativeOmxRpcTracker.forReconnect('/workspace', 'thread-1');

    expect(tracker.selectedThread()).toBe('thread-1');
    expect(tracker.observeOutbound(line({ id: 2, method: 'thread/resume', params: { threadId: 'thread-1' } })))
      .toEqual({ type: 'resume', id: 2, threadId: 'thread-1' });
  });

  // foreign identities and any replay override remain selection attempts
  it('refuses foreign, extended, or unproved same-thread resume', () => {
    const tracker = new NativeOmxRpcTracker('/workspace');
    tracker.observeOutbound(line({ id: 1, method: 'thread/start', params: {} }));
    tracker.observeInbound(line({ id: 1, result: { thread: { id: 'thread-1' } } }));

    expect(() => tracker.observeOutbound(line({ id: 2, method: 'thread/resume', params: { threadId: 'thread-2' } })))
      .toThrowError(expect.objectContaining({ code: 'thread_reselection_unsupported' }));
    expect(() => tracker.observeOutbound(line({ id: 3, method: 'thread/resume', params: { threadId: 'thread-1', cwd: '/workspace' } })))
      .toThrowError(expect.objectContaining({ code: 'thread_reselection_unsupported' }));
    tracker.observeOutbound(line({ id: 4, method: 'thread/resume', params: { threadId: 'thread-1' } }));
    expect(() => tracker.observeInbound(line({ id: 4, result: { thread: { id: 'thread-1' }, cwd: '/other' } })))
      .toThrowError(expect.objectContaining({ code: 'thread_response_invalid' }));
  });

  // retain exact refusal correlation for control cancellation
  it('returns a prompt error only for the matching pending request', () => {
    const tracker = new NativeOmxRpcTracker();
    tracker.observeOutbound(line({ id: 3, method: 'thread/start', params: {} }));
    tracker.observeInbound(line({ id: 3, result: { thread: { id: 'thread-1' } } }));
    tracker.observeOutbound(line({ id: 4, method: 'turn/start', params: { threadId: 'thread-1', clientUserMessageId: 'client-1' } }));

    expect(tracker.observeInbound(line({ id: 999, error: { code: -1 } }))).toEqual({ type: 'forward' });
    expect(tracker.observeInbound(line({ id: 4, error: { code: -32000, message: 'refused' } }))).toEqual({
      type: 'prompt-error', id: 4, threadId: 'thread-1', clientUserMessageId: 'client-1',
    });
  });

  // preserve traffic outside the two lifecycle gates
  it('forwards notifications, raw lines, server requests and ordinary responses', () => {
    const tracker = new NativeOmxRpcTracker();

    expect(tracker.observeOutbound('not-json')).toEqual({ type: 'forward' });
    expect(tracker.observeOutbound(line({ method: 'initialized', params: {} }))).toEqual({ type: 'forward' });
    expect(tracker.observeOutbound(line({ id: 'ordinary', method: 'model/list', params: {} }))).toEqual({ type: 'forward' });
    expect(tracker.observeInbound(line({ id: 'server-request', method: 'item/tool/call', params: {} }))).toEqual({ type: 'forward' });
    expect(tracker.observeInbound(line({ id: 'ordinary', result: { data: [] } }))).toEqual({ type: 'forward' });
    expect(tracker.observeInbound('raw-child-line')).toEqual({ type: 'forward' });
  });

  // fail closed on concurrency that could alias lifecycle authority
  it('rejects duplicate ids, foreign prompt threads and a second selection', () => {
    const tracker = new NativeOmxRpcTracker();
    tracker.observeOutbound(line({ id: 5, method: 'thread/start', params: {} }));
    expect(() => tracker.observeOutbound(line({ id: 5, method: 'model/list', params: {} })))
      .toThrowError(expect.objectContaining({ code: 'request_id_duplicate' }));
    tracker.observeInbound(line({ id: 5, result: { thread: { id: 'thread-1' } } }));
    expect(() => tracker.observeOutbound(line({ id: 6, method: 'thread/start', params: {} })))
      .toThrowError(expect.objectContaining({ code: 'thread_reselection_unsupported' }));
    expect(() => tracker.observeOutbound(line({ id: 7, method: 'turn/start', params: { threadId: 'thread-2', clientUserMessageId: 'client-2' } })))
      .toThrowError(expect.objectContaining({ code: 'prompt_request_invalid' }));
  });

  // keep the exported error category stable
  it('rejects invalid pending bounds with a typed error', () => {
    expect(() => new NativeOmxRpcTracker(undefined, 0)).toThrowError(NativeOmxRpcTrackerError);
  });
});
