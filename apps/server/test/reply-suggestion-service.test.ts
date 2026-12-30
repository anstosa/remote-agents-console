import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplySuggestionService } from '../src/reply-suggestions/service.js';
import type { ReplySuggestionSource } from '../src/reply-suggestions/types.js';

// hold provider work independently of the request deadline
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// represent one authoritative current conversation snapshot
function source(agentId = 'pi-1', identity = 'turn-1'): ReplySuggestionSource {
  return {
    kind: 'pi', transport: 'structured', runtimeGeneration: 'fixture-runtime', agentId, identity, sourceGeneration: 1, processGeneration: 1, conversationId: 'conversation-1',
    model: { model: 'openai/test-model', effort: 'high' },
    nativeModel: { provider: 'openai', id: 'test-model', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' },
    messages: [{ id: 'user-1', role: 'user', text: 'Keep the release local.' }, { id: 'assistant-1', role: 'assistant', text: 'Should I run the local test?' }]
  };
}

const replies = [{ label: 'Run local test', text: 'Run the local test without publishing anything.' }];

// restore deadline controls after each isolated coordinator test
afterEach(() => { vi.useRealTimers(); });

// server preparation depends on a current response and not a viewing client
describe('reply suggestion preparation', () => {
  // dashboard reads share only the settled current result
  it('publishes completed preparations without a client request or extra inference', async () => {
    const held = deferred<typeof replies>();
    let current = source();
    let route = 'own-login-1';
    const generate = vi.fn(() => held.promise);
    const service = new ReplySuggestionService({ source: async () => current, routeFingerprint: async () => route, generate });
    try {
      const key = (await service.prepare('pi-1'))!;
      expect(service.completed('pi-1', key)).toBeUndefined();
      held.resolve(replies);
      await vi.waitFor(() => expect(service.completed('pi-1', key)).toEqual({ sourceKey: key, suggestions: replies }));
      const completed = service.completed('pi-1', key)!;
      completed.suggestions[0]!.text = 'Edited in the browser.';
      expect(service.completed('pi-1', key)?.suggestions).toEqual(replies);
      expect(service.completed('pi-2', key)).toBeUndefined();
      expect(generate).toHaveBeenCalledTimes(1);

      route = 'own-login-2';
      const changedLogin = (await service.prepare('pi-1'))!;
      expect(service.completed('pi-1', key)).toBeUndefined();
      await vi.waitFor(() => expect(service.completed('pi-1', changedLogin)).toEqual({ sourceKey: changedLogin, suggestions: replies }));

      current = source('pi-1', 'turn-2');
      const changedTurn = (await service.prepare('pi-1'))!;
      expect(service.completed('pi-1', changedLogin)).toBeUndefined();
      await vi.waitFor(() => expect(service.completed('pi-1', changedTurn)).toEqual({ sourceKey: changedTurn, suggestions: replies }));
      service.invalidate('pi-1');
      expect(service.completed('pi-1', changedTurn)).toBeUndefined();
    } finally {
      service.stop();
    }
  });

  // uncertain source evidence cannot publish cached drafts or spend another attempt
  it.each(['source', 'route', 'unchanged'] as const)('withholds completed replies during %s revalidation', async change => {
    let current = source();
    let route = 'own-login-1';
    let hold = false;
    const checked = deferred<string>();
    const generate = vi.fn(async () => replies);
    const service = new ReplySuggestionService({ source: async () => current, routeFingerprint: async () => hold ? await checked.promise : route, generate });
    try {
      const key = (await service.prepare('pi-1'))!;
      await vi.waitFor(() => expect(service.completed('pi-1', key)?.suggestions).toEqual(replies));
      // source identity includes native model and target generation changes
      if (change === 'source') current = source('pi-1', 'turn-2');
      // credential changes retire an otherwise equal conversation
      if (change === 'route') route = 'own-login-2';
      hold = true;
      service.refresh();
      expect(service.current('pi-1', key)).toBe(false);
      expect(service.completed('pi-1', key)).toBeUndefined();
      const observed = service.observe('pi-1');
      hold = false;
      checked.resolve(route);
      const next = await observed;
      expect(service.current('pi-1', next!)).toBe(true);
      expect(next === key).toBe(change === 'unchanged');
      expect(service.completed('pi-1', key)?.suggestions).toEqual(change === 'unchanged' ? replies : undefined);
      expect(generate).toHaveBeenCalledTimes(1);
    } finally {
      checked.resolve(route);
      service.stop();
    }
  });

  // clients share the result without controlling or repeating background work
  it('prepares the current response without a client and shares it across authorized requests', async () => {
    const began = deferred<void>();
    const held = deferred<typeof replies>();
    const generate = vi.fn(() => { /* hold inference after the server dispatches it */ began.resolve(); return held.promise; });
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => 'own-login-1', generate });
    const key = (await service.prepare('pi-1'))!;
    await began.promise;
    expect(await service.prepare('pi-1')).toBe(key);
    expect(await service.request('pi-1', key, () => false)).toEqual({ status: 'denied' });
    const authorizeFirst = vi.fn(() => true);
    const first = service.request('pi-1', key, authorizeFirst);
    // let the first client join the held task before it loses control
    await vi.waitFor(() => expect(authorizeFirst).toHaveBeenCalledTimes(2));
    authorizeFirst.mockReturnValue(false);
    held.resolve(replies);
    const expected = { status: 'ready', sourceKey: key, suggestions: replies };
    expect(await first).toEqual({ status: 'denied' });
    expect(await service.request('pi-1', key, () => true)).toEqual(expected);
    expect(generate).toHaveBeenCalledTimes(1);
    service.stop();
  });

  // simultaneous completions share two running slots without dropping a queued source
  it('dispatches queued preparation when an underlying operation finishes', async () => {
    const held = deferred<typeof replies>();
    const later = deferred<typeof replies>();
    vi.useFakeTimers();
    const generate = vi.fn(async (current: ReplySuggestionSource) => /* hold both sets of work relative to their dispatch time */ current.agentId === 'pi-3' ? await later.promise : await held.promise);
    const service = new ReplySuggestionService({ source: async id => source(id), routeFingerprint: async () => 'own-login-1', generate });
    const [, , key] = await Promise.all(['pi-1', 'pi-2', 'pi-3'].map(id => /* schedule one completion per agent */ service.prepare(id)));
    expect(generate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(19_000);
    held.resolve(replies);
    const waiting = service.request('pi-3', key!, () => true);
    await vi.advanceTimersByTimeAsync(19_000);
    later.resolve(replies);
    expect(await waiting).toEqual({ status: 'ready', sourceKey: key, suggestions: replies });
    expect(generate).toHaveBeenCalledTimes(3);
    service.stop();
  });

  // a timed-out reader does not discard a result that can be prepared later
  it('bounds a queued read even when both providers ignore cancellation', async () => {
    vi.useFakeTimers();
    const held = deferred<typeof replies>();
    const generate = vi.fn(async (current: ReplySuggestionSource) => /* ignore cancellation in both occupied slots */ current.agentId === 'pi-3' ? replies : await held.promise);
    const service = new ReplySuggestionService({ source: async id => source(id), routeFingerprint: async () => 'own-login-1', generate });
    const [, , key] = await Promise.all(['pi-1', 'pi-2', 'pi-3'].map(id => /* queue the third completion */ service.prepare(id)));
    const waiting = service.request('pi-3', key!, () => true);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await waiting).toEqual({ status: 'ready', sourceKey: key, suggestions: [], timedOut: true });
    expect(generate).toHaveBeenCalledTimes(2);
    held.resolve(replies);
    await vi.advanceTimersByTimeAsync(0);
    expect(await service.request('pi-3', key!, () => true)).toEqual({ status: 'ready', sourceKey: key, suggestions: replies });
    expect(generate).toHaveBeenCalledTimes(3);
    service.stop();
  });

  // a full queue limits retained work but does not spend an attempt on overflow
  it('admits an overflowed response when a later scan finds capacity', async () => {
    const held = deferred<typeof replies>();
    const generate = vi.fn(() => held.promise);
    const service = new ReplySuggestionService({ source: async id => source(id), routeFingerprint: async () => 'own-login-1', generate });
    const keys = await Promise.all(Array.from({ length: 19 }, (_, index) => /* offer one more source than running and queued capacity */ service.prepare(`pi-${index + 1}`)));
    expect(generate).toHaveBeenCalledTimes(2);
    expect(keys.slice(0, 18).every(key => key !== undefined)).toBe(true);
    expect(keys[18]).toBeUndefined();
    held.resolve(replies);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(18));
    const key = (await service.prepare('pi-19'))!;
    expect(await service.request('pi-19', key, () => true)).toEqual({ status: 'ready', sourceKey: key, suggestions: replies });
    expect(generate).toHaveBeenCalledTimes(19);
    service.stop();
  });

  // dropping queued or active work never dispatches an obsolete response
  it('retires waiting preparations and aborts active work on shutdown', async () => {
    const held = deferred<typeof replies>();
    const signals: AbortSignal[] = [];
    const generate = vi.fn(async (_current: ReplySuggestionSource, signal: AbortSignal) => {
      // keep operations active even after their signals are aborted
      signals.push(signal);
      return await held.promise;
    });
    const service = new ReplySuggestionService({ source: async id => source(id), routeFingerprint: async () => 'own-login-1', generate });
    const [, , key] = await Promise.all(['pi-1', 'pi-2', 'pi-3', 'pi-4'].map(id => /* fill both active slots and leave pending work */ service.prepare(id)));
    expect(generate).toHaveBeenCalledTimes(2);
    service.invalidate('pi-3');
    expect(await service.request('pi-3', key!, () => true)).toEqual({ status: 'stale' });
    service.stop();
    expect(signals.every(signal => /* only the isolated inference is cancelled */ signal.aborted)).toBe(true);
    held.resolve(replies);
    await expect(service.prepare('pi-5')).resolves.toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(2);
  });

  // a queued response must still have the original account and conversation at dispatch
  it('does not dispatch a queued response after its route changes', async () => {
    const held = deferred<typeof replies>();
    let route = 'own-login-1';
    const generate = vi.fn(async (current: ReplySuggestionSource) => /* keep the first two operations in flight */ current.agentId === 'pi-3' ? replies : await held.promise);
    const routeFingerprint = vi.fn(async (_current: ReplySuggestionSource) => route);
    const service = new ReplySuggestionService({ source: async id => source(id), routeFingerprint, generate });
    const [, , key] = await Promise.all(['pi-1', 'pi-2', 'pi-3'].map(id => /* schedule one completion per agent */ service.prepare(id)));
    route = 'own-login-2';
    held.resolve(replies);
    // wait until draining has checked the account route and invalidated the old key
    await vi.waitFor(() => expect(routeFingerprint.mock.calls.filter(([current]) => current.agentId === 'pi-3')).toHaveLength(2));
    expect(generate).toHaveBeenCalledTimes(2);
    expect(await service.request('pi-3', key!, () => true)).toEqual({ status: 'stale' });
    service.stop();
  });

  // publication is independently fenced even if no client ever requests a result
  it('retains no output if the account changed during background inference', async () => {
    const held = deferred<typeof replies>();
    let route = 'own-login-1';
    const routeFingerprint = vi.fn(async () => route);
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint, generate: async () => await held.promise });
    const key = await service.prepare('pi-1');
    route = 'own-login-2';
    held.resolve(replies);
    // observe the background publication read before using client APIs at all
    await vi.waitFor(() => expect(routeFingerprint).toHaveBeenCalledTimes(2));
    route = 'own-login-1';
    expect(await service.observe('pi-1')).not.toBe(key);
    service.stop();
  });
});

describe('reply suggestion demand coordinator', () => {
  // temporary source loss retires pills without buying the same source again
  it.each(['success', 'empty', 'throw'] as const)('does not repeat a %s attempt after source recovery', async outcome => {
    let current: ReplySuggestionSource | undefined = source();
    const generate = vi.fn(async () => {
      // every terminal outcome consumes the semantic attempt
      if (outcome === 'throw') throw new Error('private upstream detail');
      return outcome === 'empty' ? [] : replies;
    });
    const service = new ReplySuggestionService({ source: async () => current, routeFingerprint: async () => 'own-login-1', generate });
    const first = (await service.observe('pi-1'))!;
    expect(await service.request('pi-1', first, () => true)).toEqual({ status: 'ready', sourceKey: first, suggestions: outcome === 'success' ? replies : [] });
    current = undefined;
    expect(await service.observe('pi-1')).toBeUndefined();
    current = source();
    const recovered = (await service.observe('pi-1'))!;
    expect(recovered).not.toBe(first);
    expect(await service.request('pi-1', recovered, () => true)).toEqual({ status: 'ready', sourceKey: recovered, suggestions: [] });
    expect(generate).toHaveBeenCalledTimes(1);
    service.stop();
  });

  // rejected preflight is final even when the source becomes readable again
  it('does not repeat a rejected selection barrier after source recovery', async () => {
    let current: ReplySuggestionSource | undefined = source();
    const validate = vi.fn(async () => false);
    const generate = vi.fn(async () => replies);
    const service = new ReplySuggestionService({ source: async () => current, routeFingerprint: async () => 'own-login-1', validate, generate });
    await service.request('pi-1', (await service.observe('pi-1'))!, () => true);
    current = undefined;
    await service.observe('pi-1');
    current = source();
    const recovered = (await service.observe('pi-1'))!;
    expect(await service.request('pi-1', recovered, () => true)).toEqual({ status: 'ready', sourceKey: recovered, suggestions: [] });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
    service.stop();
  });

  // an actual new source or credential route may still receive one authorized attempt
  it('allows one attempt for each changed semantic source or route', async () => {
    let current: ReplySuggestionSource | undefined = source();
    let route = 'own-login-1';
    const generate = vi.fn(async () => replies);
    const service = new ReplySuggestionService({ source: async () => current, routeFingerprint: async () => route, generate });
    await service.request('pi-1', (await service.observe('pi-1'))!, () => true);
    current = undefined;
    await service.observe('pi-1');
    current = source('pi-1', 'turn-2');
    await service.request('pi-1', (await service.observe('pi-1'))!, () => true);
    route = 'own-login-2';
    const key = (await service.observe('pi-1'))!;
    expect(await service.request('pi-1', key, () => true)).toEqual({ status: 'ready', sourceKey: key, suggestions: replies });
    await service.request('pi-1', key, () => true);
    expect(generate).toHaveBeenCalledTimes(3);
    service.stop();
  });

  // rejected capacity consumes demand even after the occupied slots settle
  it('does not retry a capacity rejection after source recovery', async () => {
    const began = [deferred<void>(), deferred<void>()];
    const held = deferred<typeof replies>();
    let thirdAvailable = true;
    const generate = vi.fn(async () => {
      began[generate.mock.calls.length - 1]?.resolve();
      return await held.promise;
    });
    const service = new ReplySuggestionService({
      source: async id => id === 'pi-3' && !thirdAvailable ? undefined : source(id),
      routeFingerprint: async () => 'own-login-1',
      generate
    });
    const first = service.request('pi-1', (await service.observe('pi-1'))!, () => true);
    await began[0]!.promise;
    const second = service.request('pi-2', (await service.observe('pi-2'))!, () => true);
    await began[1]!.promise;
    const thirdKey = (await service.observe('pi-3'))!;
    expect(await service.request('pi-3', thirdKey, () => true)).toEqual({ status: 'ready', sourceKey: thirdKey, suggestions: [] });
    thirdAvailable = false;
    await service.observe('pi-3');
    held.resolve(replies);
    await Promise.all([first, second]);
    thirdAvailable = true;
    const recovered = (await service.observe('pi-3'))!;
    expect(recovered).not.toBe(thirdKey);
    expect(await service.request('pi-3', recovered, () => true)).toEqual({ status: 'ready', sourceKey: recovered, suggestions: [] });
    expect(generate).toHaveBeenCalledTimes(2);
    service.stop();
  });

  // unsettled attempts remain pinned while bounded settled history turns over
  it('never duplicates an ignored-abort attempt after source recovery and ledger churn', async () => {
    const began = deferred<void>();
    const held = deferred<typeof replies>();
    let originalAvailable = true;
    let epoch = 0;
    const generate = vi.fn(async (current: ReplySuggestionSource) => {
      // keep the original operation alive after its caller is retired
      if (current.agentId === 'pi-1') { began.resolve(); return await held.promise; }
      return replies;
    });
    const service = new ReplySuggestionService({
      source: async id => id === 'pi-1' ? originalAvailable ? source(id) : undefined : source(id, `turn-${epoch}`),
      routeFingerprint: async () => 'own-login-1',
      generate
    });
    const firstKey = (await service.observe('pi-1'))!;
    const pending = service.request('pi-1', firstKey, () => true);
    await began.promise;
    originalAvailable = false;
    await service.observe('pi-1');
    expect(await pending).toEqual({ status: 'stale' });
    // more settled sources than the ledger bound cannot evict active work
    for (epoch = 0; epoch < 1_030; epoch += 1) {
      const nextKey = (await service.observe('pi-2'))!;
      await service.request('pi-2', nextKey, () => true);
    }
    originalAvailable = true;
    const recovered = (await service.observe('pi-1'))!;
    expect(recovered).not.toBe(firstKey);
    expect(await service.request('pi-1', recovered, () => true)).toEqual({ status: 'ready', sourceKey: recovered, suggestions: [] });
    expect(generate).toHaveBeenCalledTimes(1_031);
    held.resolve(replies);
    service.stop();
  });

  // native selection checks never run from dashboard observation
  it('requires a fresh selection barrier before spending provider work', async () => {
    const validate = vi.fn(async () => false);
    const generate = vi.fn(async () => replies);
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => 'own-login-1', validate, generate });
    const key = (await service.observe('pi-1'))!;
    expect(validate).not.toHaveBeenCalled();
    expect(await service.request('pi-1', key, () => true)).toEqual({ status: 'ready', sourceKey: key, suggestions: [] });
    expect(await service.request('pi-1', key, () => true)).toEqual({ status: 'ready', sourceKey: key, suggestions: [] });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
    service.stop();
  });

  // a late native selection transition cannot publish otherwise valid drafts
  it('rechecks the native selection after generation and drops changed output', async () => {
    const validate = vi.fn(async () => true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const generate = vi.fn(async () => replies);
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => 'own-login-1', validate, generate });
    const key = (await service.observe('pi-1'))!;
    expect(await service.request('pi-1', key, () => true)).toEqual({ status: 'ready', sourceKey: key, suggestions: [] });
    expect(validate).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledTimes(1);
    service.stop();
  });

  // selection observation cannot extend a departed controller reservation
  it('does not dispatch when authority is lost during a native barrier', async () => {
    const began = deferred<void>();
    const held = deferred<boolean>();
    let authorized = true;
    const validate = vi.fn(async () => { began.resolve(); return await held.promise; });
    const generate = vi.fn(async () => replies);
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => 'own-login-1', validate, generate });
    const key = (await service.observe('pi-1'))!;
    const pending = service.request('pi-1', key, () => authorized);
    await began.promise;
    authorized = false;
    held.resolve(true);
    expect(await pending).toEqual({ status: 'denied' });
    expect(generate).not.toHaveBeenCalled();
    service.stop();
  });

  // an ignored-abort selection read cannot escape the shared request deadline
  it('bounds a pending native barrier without dispatching after timeout', async () => {
    vi.useFakeTimers();
    const began = deferred<void>();
    const held = deferred<boolean>();
    let signal: AbortSignal | undefined;
    const validate = vi.fn(async (_source: ReplySuggestionSource, current: AbortSignal) => { signal = current; began.resolve(); return await held.promise; });
    const generate = vi.fn(async () => replies);
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => 'own-login-1', validate, generate });
    const key = (await service.observe('pi-1'))!;
    const pending = service.request('pi-1', key, () => true);
    await began.promise;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await pending).toEqual({ status: 'ready', sourceKey: key, suggestions: [], timedOut: true });
    expect(signal?.aborted).toBe(true);
    held.resolve(true);
    await vi.runAllTimersAsync();
    expect(generate).not.toHaveBeenCalled();
    service.stop();
  });

  // dashboard observation resolves identity without spending an inference
  it('observes an opaque stable key without calling the provider', async () => {
    const generate = vi.fn(async () => replies);
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => 'own-login-1', generate });
    const key = await service.observe('pi-1');
    expect(key).toBeTypeOf('string');
    expect(key).not.toContain('own-login');
    expect(await service.observe('pi-1')).toBe(key);
    expect(generate).not.toHaveBeenCalled();
    service.stop();
  });

  // statements may get suggestions but unavailable routes and nonresponses may not
  it('observes an assistant statement without falling back for an unavailable route, a user message, or blank prose', async () => {
    const generate = vi.fn(async () => replies);
    let fingerprint: string | undefined;
    const statement = { id: 'done', role: 'assistant', text: 'The local test is complete.' } as const;
    let current: ReplySuggestionSource = { ...source(), messages: [statement] };
    const service = new ReplySuggestionService({ source: async () => current, routeFingerprint: async () => fingerprint, generate });
    expect(await service.observe('pi-1')).toBeUndefined();
    fingerprint = 'own-login-1';
    expect(await service.observe('pi-1')).toEqual(expect.any(String));
    current = { ...source(), messages: [statement, { id: 'next', role: 'user', text: 'Check the logs.' }] };
    expect(await service.observe('pi-1')).toBeUndefined();
    current = { ...source(), messages: [statement, { id: 'blank', role: 'assistant', text: ' \n ' }] };
    expect(await service.observe('pi-1')).toBeUndefined();
    expect(generate).not.toHaveBeenCalled();
    service.stop();
  });

  // duplicate authorized requests share one provider operation
  it('coalesces requests and caches one attempt for the current key', async () => {
    const began = deferred<void>();
    const held = deferred<typeof replies>();
    const generate = vi.fn(() => { began.resolve(); return held.promise; });
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => 'own-login-1', generate });
    const key = (await service.observe('pi-1'))!;
    const first = service.request('pi-1', key, () => true);
    const second = service.request('pi-1', key, () => true);
    await began.promise;
    expect(generate).toHaveBeenCalledTimes(1);
    held.resolve(replies);
    const expected = { status: 'ready', sourceKey: key, suggestions: replies };
    expect(await first).toEqual(expected);
    expect(await second).toEqual(expected);
    expect(await service.request('pi-1', key, () => true)).toEqual(expected);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]?.[2]).toBe('own-login-1');
    service.stop();
  });

  // account replacement cannot reuse a key even when text and model stay equal
  it('retires keys after credential-route changes and away-and-back transitions', async () => {
    let fingerprint = 'own-login-1';
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => fingerprint, generate: async () => replies });
    const first = (await service.observe('pi-1'))!;
    fingerprint = 'own-login-2';
    const second = await service.observe('pi-1');
    fingerprint = 'own-login-1';
    const third = await service.observe('pi-1');
    expect(second).not.toBe(first);
    expect(third).not.toBe(first);
    expect(await service.request('pi-1', first, () => true)).toEqual({ status: 'stale' });
    service.stop();
  });

  // changed response and native-dialog invalidation abort only background inference
  it.each(['response', 'unavailable', 'invalidate'] as const)('discards held output after %s', async change => {
    let current: ReplySuggestionSource | undefined = source();
    const began = deferred<void>();
    const held = deferred<typeof replies>();
    let signal!: AbortSignal;
    const service = new ReplySuggestionService({
      source: async () => current, routeFingerprint: async () => 'own-login-1',
      generate: async (_source, abort) => { signal = abort; began.resolve(); return await held.promise; }
    });
    const key = (await service.observe('pi-1'))!;
    const result = service.request('pi-1', key, () => true);
    await began.promise;
    // each change represents an independent source retirement path
    if (change === 'response') current = source('pi-1', 'turn-2');
    else if (change === 'unavailable') current = undefined;
    else service.invalidate('pi-1');
    // explicit invalidation is already enough to retire the prior operation
    if (change !== 'invalidate') await service.observe('pi-1');
    expect(signal.aborted).toBe(true);
    held.resolve(replies);
    expect(await result).toEqual({ status: 'stale' });
    service.stop();
  });

  // publication authority never comes from an old admission decision
  it('denies work and output when the initiating authority disappears', async () => {
    let allowed = false;
    const began = deferred<void>();
    const held = deferred<typeof replies>();
    const generate = vi.fn(() => { began.resolve(); return held.promise; });
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => 'own-login-1', generate });
    const key = (await service.observe('pi-1'))!;
    expect(await service.request('pi-1', key, () => allowed)).toEqual({ status: 'denied' });
    expect(generate).not.toHaveBeenCalled();
    allowed = true;
    const result = service.request('pi-1', key, () => allowed);
    await began.promise;
    allowed = false;
    held.resolve(replies);
    expect(await result).toEqual({ status: 'denied' });
    service.stop();
  });

  // failed output is memoized rather than replaced by generic or alternate work
  it('memoizes a provider failure without retries', async () => {
    const generate = vi.fn(async () => { throw new Error('private upstream detail'); });
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => 'own-login-1', generate });
    const key = (await service.observe('pi-1'))!;
    expect(await service.request('pi-1', key, () => true)).toEqual({ status: 'ready', sourceKey: key, suggestions: [] });
    expect(await service.request('pi-1', key, () => true)).toEqual({ status: 'ready', sourceKey: key, suggestions: [] });
    expect(generate).toHaveBeenCalledTimes(1);
    service.stop();
  });

  // ignoring cancellation must not free capacity for an unbounded detached call
  it('enforces deadlines while quarantining unsettled provider slots', async () => {
    vi.useFakeTimers();
    const began = [deferred<void>(), deferred<void>()];
    const held = [deferred<typeof replies>(), deferred<typeof replies>()];
    const signals: AbortSignal[] = [];
    let calls = 0;
    const generate = vi.fn(async (_source: ReplySuggestionSource, signal: AbortSignal) => {
      const index = calls++;
      signals.push(signal);
      began[index]?.resolve();
      return await held[index]!.promise;
    });
    const service = new ReplySuggestionService({ source: async id => source(id), routeFingerprint: async () => 'own-login-1', generate });
    const firstKey = (await service.observe('pi-1'))!;
    const secondKey = (await service.observe('pi-2'))!;
    const first = service.request('pi-1', firstKey, () => true);
    const second = service.request('pi-2', secondKey, () => true);
    await Promise.all(began.map(item => item.promise));
    await vi.advanceTimersByTimeAsync(20_000);
    const timedOut = { status: 'ready', sourceKey: firstKey, suggestions: [], timedOut: true };
    expect(await first).toEqual(timedOut);
    expect(await second).toEqual({ ...timedOut, sourceKey: secondKey });
    expect(await service.request('pi-1', firstKey, () => true)).toEqual(timedOut);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    const thirdKey = (await service.observe('pi-3'))!;
    expect(await service.request('pi-3', thirdKey, () => true)).toEqual({ status: 'ready', sourceKey: thirdKey, suggestions: [] });
    expect(generate).toHaveBeenCalledTimes(2);
    held[0]!.resolve(replies);
    held[1]!.resolve(replies);
    // an ignored abort cannot replace a cached timeout with late drafts
    await vi.runAllTimersAsync();
    expect(await service.request('pi-1', firstKey, () => true)).toEqual(timedOut);
    expect(generate).toHaveBeenCalledTimes(2);
    service.stop();
  });

  // a pending route lookup cannot restore an invalidated observation
  it('does not revive a key after removal during asynchronous observation', async () => {
    const began = deferred<void>();
    const route = deferred<string>();
    const service = new ReplySuggestionService({ source: async () => source(), routeFingerprint: async () => { began.resolve(); return await route.promise; }, generate: async () => replies });
    const pending = service.observe('pi-1');
    await began.promise;
    service.invalidate('pi-1');
    route.resolve('own-login-1');
    expect(await pending).toBeUndefined();
    service.stop();
  });
});
