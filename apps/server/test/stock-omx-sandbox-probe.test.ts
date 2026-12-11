import { describe, expect, it, vi } from 'vitest';
import { CodexRpcRequestError } from '../src/transports/codex.js';
import { createStockOmxSandboxProbe } from '../src/transports/stock-omx-sandbox-probe.js';

describe('stock OMX no-model native sandbox probe', () => {
  it('executes only the fixed inherited-policy cwd diagnostic exactly once', async () => {
    const request = vi.fn(async () => ({ exitCode: 0, stdout: '/repo\n', stderr: '' }));
    const { driver, finished } = createStockOmxSandboxProbe('thread-a', '/repo', request, () => true);
    expect(request).not.toHaveBeenCalled();
    await expect(driver.probe()).resolves.toEqual({ status: 'passed', category: 'exact-pwd', exitCode: 0, expectedOutput: true,
      classification: { permissionDenied: false, sandboxSetup: false, namespaceFailure: false, bubblewrapFailure: false, missingFile: false } });
    expect(finished()).toBe(true);
    expect(request).toHaveBeenCalledExactlyOnceWith('command/exec', { command: ['/usr/bin/pwd'], cwd: '/repo', outputBytesCap: 4096, timeoutMs: 10000 });
    await expect(driver.probe()).resolves.toEqual({ status: 'failed', category: 'already-requested' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  // require an independent effective config read before the one explicit native execution
  it('qualifies full access only with exact readback and a fixed matching command policy', async () => {
    const request = vi.fn(async (method: string) => method === 'config/read'
      ? { config: { sandbox_mode: 'danger-full-access', privateValue: 'private' } }
      : { exitCode: 0, stdout: '/repo\n', stderr: '' });
    const { driver } = createStockOmxSandboxProbe('thread-a', '/repo', request, () => true, 'danger-full-access');
    const result = await driver.probe();
    expect(result).toMatchObject({ status: 'passed', category: 'exact-pwd', effectiveSandbox: 'danger-full-access' });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(request.mock.calls).toHaveLength(2);
    expect(request).toHaveBeenNthCalledWith(1, 'config/read', { cwd: '/repo', includeLayers: false });
    expect(request).toHaveBeenNthCalledWith(2, 'command/exec', { command: ['/usr/bin/pwd'], cwd: '/repo', outputBytesCap: 4096, timeoutMs: 10000, sandboxPolicy: { type: 'dangerFullAccess' } });
    await expect(driver.probe()).resolves.toEqual({ status: 'failed', category: 'already-requested' });
    expect(request.mock.calls).toHaveLength(2);
  });

  // mismatched or absent effective policy cannot authorize the probe
  it.each([{ config: { sandbox_mode: 'workspace-write' } }, { config: {} }, null])('refuses execution without exact native config readback', async value => {
    const request = vi.fn(async () => value);
    const { driver } = createStockOmxSandboxProbe('thread-a', '/repo', request, () => true, 'danger-full-access');
    await expect(driver.probe()).resolves.toEqual({ status: 'failed', category: 'effective-policy-mismatch' });
    expect(request).toHaveBeenCalledExactlyOnceWith('config/read', { cwd: '/repo', includeLayers: false });
  });

  // a late config response must not launch a command after a refusal
  it('does not execute after interruption while reading effective config', async () => {
    let resolve!: (value: unknown) => void;
    const request = vi.fn(() => new Promise(value => { resolve = value; }));
    const { driver, fail } = createStockOmxSandboxProbe('thread-a', '/repo', request, () => true, 'danger-full-access');
    const pending = driver.probe();
    fail('unexpected-request');
    resolve({ config: { sandbox_mode: 'danger-full-access' } });
    await expect(pending).resolves.toEqual({ status: 'failed', category: 'unexpected-request' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    { exitCode: 0, stdout: '/repo\n', stderr: '', extra: 'private' },
    { exitCode: '0', stdout: '/repo\n', stderr: '' },
    { exitCode: 0, stdout: '/repo\n', stderr: 'x'.repeat(4097) },
  ])('refuses malformed native responses without retaining contents', async value => {
    const { driver } = createStockOmxSandboxProbe('thread-a', '/repo', async () => value, () => true);
    await expect(driver.probe()).resolves.toEqual({ status: 'failed', category: 'malformed-response' });
  });

  it('reports only fixed classification of native failure', async () => {
    const { driver } = createStockOmxSandboxProbe('thread-a', '/repo', async () => ({
      exitCode: 1, stdout: '', stderr: 'private path: bwrap: creating new namespace: operation not permitted; sandbox setup failed',
    }), () => true);
    const result = await driver.probe();
    expect(result).toEqual({ status: 'failed', category: 'process-exit', exitCode: 1, expectedOutput: false,
      classification: { permissionDenied: true, sandboxSetup: true, namespaceFailure: true, bubblewrapFailure: true, missingFile: false } });
    expect(JSON.stringify(result)).not.toContain('private path');
  });

  it('distinguishes method absence from an otherwise refused request', async () => {
    for (const [error, category] of [[new CodexRpcRequestError(-32601), 'unsupported'], [new Error('private payload'), 'request-refused']] as const) {
      const { driver } = createStockOmxSandboxProbe('thread-a', '/repo', async () => { throw error; }, () => true);
      await expect(driver.probe()).resolves.toEqual({ status: 'failed', category });
    }
  });

  it('requires the exact still eligible owner before sending and accepting the diagnostic', async () => {
    const request = vi.fn(async () => ({ exitCode: 0, stdout: '/repo\n', stderr: '' }));
    await expect(createStockOmxSandboxProbe('thread-a', '/repo', request, () => false).driver.probe())
      .resolves.toEqual({ status: 'failed', category: 'owner-unavailable' });
    expect(request).not.toHaveBeenCalled();
    let eligible = true;
    const { driver } = createStockOmxSandboxProbe('thread-a', '/repo', async () => {
      eligible = false;
      return { exitCode: 0, stdout: '/repo\n', stderr: '' };
    }, () => eligible);
    await expect(driver.probe()).resolves.toEqual({ status: 'failed', category: 'owner-unavailable' });
  });

  it('cannot be promoted by a late native response after an unexpected callback', async () => {
    let resolve!: (value: unknown) => void;
    const { driver, fail } = createStockOmxSandboxProbe('thread-a', '/repo', () => new Promise(value => { resolve = value; }), () => true);
    const running = driver.probe();
    fail('unexpected-request');
    resolve({ exitCode: 0, stdout: '/repo\n', stderr: '' });
    await expect(running).resolves.toEqual({ status: 'failed', category: 'unexpected-request' });
    await expect(driver.probe()).resolves.toEqual({ status: 'failed', category: 'already-requested' });
  });

  it('ends only the bounded machine wait on absent native response', async () => {
    vi.useFakeTimers();
    try {
      const { driver } = createStockOmxSandboxProbe('thread-a', '/repo', () => new Promise(() => {}), () => true);
      const pending = driver.probe();
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(pending).resolves.toEqual({ status: 'failed', category: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });
});
