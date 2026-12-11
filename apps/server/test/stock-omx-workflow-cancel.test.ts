import { describe, expect, it, vi } from 'vitest';
import { CodexRpcRequestError } from '../src/transports/codex.js';
import { createStockOmxWorkflowCancel } from '../src/transports/stock-omx-workflow-cancel.js';

const target = 'turn-interrupted';
const success = { exitCode: 0, stdout: 'Cancelled: deep-interview\n', stderr: '' };

// model the exact settled native history without starting any actual child
function thread(overrides: Record<string, unknown> = {}) {
  return { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' },
    turns: [{ id: 'turn-earlier', status: 'completed' }, { id: target, status: 'interrupted' }], ...overrides } };
}

// build a response table for the fixed local RPC sequence
function fixture(responses: Record<string, unknown> = {}) {
  let eligible = true;
  const request = vi.fn(async (method: string, _params?: unknown) => {
    // every unrelated RPC is a test failure rather than an approved fallback
    if (Object.hasOwn(responses, method)) return responses[method];
    switch (method) {
      case 'account/read': return { account: { type: 'chatgpt', privateValue: 'not published' }, requiresOpenaiAuth: true };
      case 'config/read': return { config: { sandbox_mode: 'danger-full-access', privateValue: 'not published' } };
      case 'thread/read': return thread();
      case 'command/exec': return success;
      default: throw new Error(`unexpected method ${method}`);
    }
  });
  const verifyOwner = vi.fn(async () => true);
  const verifyFrozenState = vi.fn(async () => true);
  const controller = createStockOmxWorkflowCancel('thread-a', '/repo', '/stock/omx', request, () => eligible, verifyOwner);
  return { request, controller, verifyOwner, verifyFrozenState, invalidate: () => { eligible = false; } };
}

describe('fixed retained stock OMX workflow cancellation', () => {
  it('executes only one exact stock command after recovering the authorized idle native turn', async () => {
    const { request, controller, verifyOwner, verifyFrozenState } = fixture();
    expect(request).not.toHaveBeenCalled();
    await expect(controller.driver.cancel(target, verifyFrozenState)).resolves.toEqual({ status: 'passed', category: 'exact-stock-cancel', exitCode: 0 });
    expect(controller.passed()).toBe(true);
    expect(controller.finished()).toBe(true);
    expect(controller.running()).toBe(false);
    expect(request.mock.calls).toEqual([
      ['account/read', { refreshToken: false }], ['config/read', { cwd: '/repo', includeLayers: false }],
      ['thread/read', { threadId: 'thread-a', includeTurns: true }],
      ['command/exec', { command: ['/stock/omx', 'cancel'], cwd: '/repo', outputBytesCap: 4096, timeoutMs: 10000, sandboxPolicy: { type: 'dangerFullAccess' } }],
      ['thread/read', { threadId: 'thread-a', includeTurns: true }],
    ]);
    expect(verifyOwner).toHaveBeenCalledTimes(3);
    expect(verifyFrozenState).toHaveBeenCalledOnce();
    expect(verifyFrozenState.mock.invocationCallOrder[0]).toBeGreaterThan(request.mock.invocationCallOrder[2]!);
    expect(verifyFrozenState.mock.invocationCallOrder[0]).toBeLessThan(request.mock.invocationCallOrder[3]!);
    await expect(controller.driver.cancel(target, verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'already-requested' });
    expect(request).toHaveBeenCalledTimes(5);
  });

  it.each([
    { account: null, requiresOpenaiAuth: true }, { account: { type: 'apiKey' }, requiresOpenaiAuth: false },
    { account: { type: 'chatgpt' } },
  ])('refuses if the original ChatGPT account is not proved', async value => {
    const { controller, request, verifyFrozenState } = fixture({ 'account/read': value });
    await expect(controller.driver.cancel(target, verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'account-unavailable' });
    expect(request).toHaveBeenCalledExactlyOnceWith('account/read', { refreshToken: false });
  });

  it.each([{ config: { sandbox_mode: 'workspace-write' } }, { config: {} }, undefined])('never overrides an unproved effective policy', async value => {
    const { controller, request, verifyFrozenState } = fixture({ 'config/read': value });
    await expect(controller.driver.cancel(target, verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'effective-policy-mismatch' });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['account/read', 'config/read']);
  });

  it.each([
    thread({ id: 'other' }), thread({ cwd: '/other' }), thread({ status: { type: 'active' } }),
    thread({ status: { type: 'idle', activeFlags: ['waitingOnUserInput'] } }),
    thread({ turns: [{ id: target, status: 'completed' }] }),
    thread({ turns: [{ id: target, status: 'interrupted' }, { id: 'newer', status: 'completed' }] }),
    thread({ turns: [{ id: 'a', status: 'completed' }, { id: 'a', status: 'completed' }, { id: target, status: 'interrupted' }] }),
    thread({ turns: [{ id: 'a', status: 'inProgress' }, { id: target, status: 'interrupted' }] }),
  ])('refuses stale, active, malformed or ambiguous native turn histories', async value => {
    const { controller, request, verifyFrozenState } = fixture({ 'thread/read': value });
    await expect(controller.driver.cancel(target, verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'turn-mismatch' });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['account/read', 'config/read', 'thread/read']);
    expect(verifyFrozenState).not.toHaveBeenCalled();
  });

  it.each([false, 'throw'])('refuses changed private workflow proof at the final dispatch gate', async outcome => {
    const { controller, request, verifyFrozenState } = fixture();
    // a read-only private state recheck must complete before execution
    verifyFrozenState.mockImplementation(async () => { if (outcome === 'throw') throw new Error('private'); return false; });
    expect(await controller.driver.cancel(target, verifyFrozenState)).toMatchObject({ status: 'failed' });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['account/read', 'config/read', 'thread/read']);
    expect(controller.passed()).toBe(false);
  });

  // loss during the final state proof cannot dispatch a late command
  it('uses one machine-only wait and rejects transport failure and duplicate concurrent calls', async () => {
    const { controller, request, verifyFrozenState } = fixture();
    let unpark!: (value: boolean) => void;
    verifyFrozenState.mockImplementation(() => new Promise(resolve => { unpark = resolve; }));
    const pending = controller.driver.cancel(target, verifyFrozenState);
    await vi.waitFor(() => expect(verifyFrozenState).toHaveBeenCalledOnce());
    await expect(controller.driver.cancel(target, verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'already-requested' });
    controller.fail('transport');
    unpark(true);
    await expect(pending).resolves.toEqual({ status: 'failed', category: 'transport' });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['account/read', 'config/read', 'thread/read']);
    expect(controller.passed()).toBe(false);
  });

  it('rejects owner loss before execution and after a machine effect', async () => {
    const before = fixture();
    before.verifyOwner.mockResolvedValue(false);
    await expect(before.controller.driver.cancel(target, before.verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'owner-unavailable' });
    expect(before.request).not.toHaveBeenCalled();

    const after = fixture();
    after.verifyOwner.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(after.controller.driver.cancel(target, after.verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'owner-unavailable' });
    expect(after.request.mock.calls.map(([method]) => method)).toEqual(['account/read', 'config/read', 'thread/read', 'command/exec']);
  });

  it('does not certify a changed authoritative thread following the fixed command', async () => {
    const { controller, request, verifyFrozenState } = fixture();
    const ordinary = request.getMockImplementation()!;
    let reads = 0;
    // the final thread read, not just the command exit status, is authoritative
    request.mockImplementation(async (method, params) => method === 'thread/read' && ++reads === 2 ? thread({ id: 'other' }) : await ordinary(method, params));
    await expect(controller.driver.cancel(target, verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'turn-mismatch' });
    expect(controller.passed()).toBe(false);
  });

  it.each([
    [null, 'malformed-response'], [{ ...success, extra: 1 }, 'malformed-response'],
    [{ ...success, stdout: 'x'.repeat(4097) }, 'malformed-response'],
    [{ ...success, exitCode: 1, stderr: 'private' }, 'process-exit'],
    [{ ...success, stdout: 'No active modes to cancel.\n' }, 'output-mismatch'],
    [{ ...success, stdout: 'Cancelled: team\nCancelled: deep-interview\n' }, 'output-mismatch'],
  ])('projects only fixed failure categories from native command responses', async (response, category) => {
    const { controller, verifyFrozenState } = fixture({ 'command/exec': response });
    await expect(controller.driver.cancel(target, verifyFrozenState)).resolves.toEqual({ status: 'failed', category });
  });

  it('retains method absence and expires the machine wait without replaying a command', async () => {
    const unsupported = fixture();
    unsupported.request.mockRejectedValue(new CodexRpcRequestError(-32601));
    await expect(unsupported.controller.driver.cancel(target, unsupported.verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'unsupported' });

    vi.useFakeTimers();
    try {
      const { controller, request, verifyFrozenState } = fixture();
      const ordinary = request.getMockImplementation()!;
      let finishCommand!: (value: unknown) => void;
      // a missing machine reply is unresolved, never implicit success or permission to retry
      request.mockImplementation(async (method, params) => method === 'command/exec' ? await new Promise(resolve => { finishCommand = resolve; }) : await ordinary(method, params));
      const pending = controller.driver.cancel(target, verifyFrozenState);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(pending).resolves.toEqual({ status: 'failed', category: 'timeout' });
      finishCommand(success);
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.passed()).toBe(false);
      await expect(controller.driver.cancel(target, verifyFrozenState)).resolves.toEqual({ status: 'failed', category: 'already-requested' });
      expect(request.mock.calls.filter(([method]) => method === 'command/exec')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates native success if independent postproof has not completed', async () => {
    const { controller, verifyFrozenState } = fixture();
    await controller.driver.cancel(target, verifyFrozenState);
    expect(controller.passed()).toBe(true);
    controller.fail('qualification-incomplete');
    expect(controller.passed()).toBe(false);
  });
});
