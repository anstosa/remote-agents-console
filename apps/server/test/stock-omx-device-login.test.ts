import { describe, expect, it, vi } from 'vitest';
import { createStockOmxDeviceLogin, StockOmxDeviceLoginError } from '../src/transports/stock-omx-device-login.js';

type Call = Readonly<{ method: string; params?: unknown }>;

// create one externally settled promise for protocol race tests
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accepted, refused) => { resolve = accepted; reject = refused; });
  return { promise, resolve, reject };
}

describe('stock OMX same-holder device login', () => {
  it('correlates completion and proves only the chatgpt account type', async () => {
    const calls: Call[] = [];
    const request = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
      calls.push({ method, ...(params === undefined ? {} : { params }) });
      // return the installed device-code response
      if (method === 'account/login/start') return { type: 'chatgptDeviceCode', loginId: 'login-a', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' };
      // stock also returns private identity and experimental routing fields which must not escape
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'private@example.com' }, userId: 'private-user', requiresOpenaiAuth: true, workspaceRouting: { chatgptAccountId: 'private-account', backendOrigin: 'https://chatgpt.com', accountRoutingOverride: 'NO_CONSTRAINT' } };
      throw new Error('unexpected request');
    });
    const login = createStockOmxDeviceLogin('thread-a', request);

    await expect(login.driver.start()).resolves.toEqual({ verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' });
    const waiting = login.driver.wait();
    // a completion from another login id has no authority
    expect(login.notification({ kind: 'notification', method: 'account/login/completed', params: { loginId: 'login-other', success: true, error: null, onboardingEntrypoint: null } })).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(calls.some(call => call.method === 'account/read')).toBe(false);
    login.notification({ kind: 'notification', method: 'account/login/completed', params: { loginId: 'login-a', success: true, error: null, onboardingEntrypoint: null } });

    await expect(waiting).resolves.toBe('authenticated');
    expect(login.authenticated()).toBe(true);
    expect(calls).toEqual([
      { method: 'account/login/start', params: { type: 'chatgptDeviceCode' } },
      { method: 'account/read', params: { refreshToken: false } },
    ]);
  });

  it('rejects duplicate correlated completion before account readback settles', async () => {
    const account = deferred<unknown>();
    const login = createStockOmxDeviceLogin('thread-a', async method => {
      // hold account read open so a duplicate can race it
      if (method === 'account/login/start') return { type: 'chatgptDeviceCode', loginId: 'login-a', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' };
      if (method === 'account/read') return await account.promise;
      return {};
    });
    await login.driver.start();
    const waiting = login.driver.wait();
    const completed = { kind: 'notification' as const, method: 'account/login/completed', params: { loginId: 'login-a', success: true, error: null, onboardingEntrypoint: null } };
    login.notification(completed);
    await new Promise(resolve => setImmediate(resolve));
    login.notification(completed);
    account.resolve({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true });

    await expect(waiting).rejects.toMatchObject({ category: 'completion-duplicate' });
    expect(login.authenticated()).toBe(false);
  });

  it.each([
    [{ loginId: 'login-a', success: false, error: 'denied', onboardingEntrypoint: null }, 'completion-failed'],
    [{ loginId: 'login-a', success: true, error: null, onboardingEntrypoint: null, extra: true }, 'completion-response'],
  ])('fails closed for refused or malformed completion %#', async (params, category) => {
    const request = vi.fn(async () => ({ type: 'chatgptDeviceCode', loginId: 'login-a', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' }));
    const login = createStockOmxDeviceLogin('thread-a', request);
    await login.driver.start();
    login.notification({ kind: 'notification', method: 'account/login/completed', params });

    await expect(login.driver.wait()).rejects.toMatchObject({ category });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    { account: { type: 'chatgpt' } },
    { account: { type: 'chatgpt' }, requiresOpenaiAuth: 'true' },
    { account: { type: 'apiKey' }, requiresOpenaiAuth: true },
    { account: { type: 'chatgpt' }, requiresOpenaiAuth: true, unexplained: true },
  ])('requires exact authenticated account readback %#', async accountRead => {
    const login = createStockOmxDeviceLogin('thread-a', async method => {
      // return one exact start followed by the selected malformed readback
      if (method === 'account/login/start') return { type: 'chatgptDeviceCode', loginId: 'login-a', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' };
      return accountRead;
    });
    await login.driver.start();
    login.notification({ kind: 'notification', method: 'account/login/completed', params: { loginId: 'login-a', success: true, error: null, onboardingEntrypoint: null } });

    await expect(login.driver.wait()).rejects.toMatchObject({ category: 'account-type' });
    expect(login.authenticated()).toBe(false);
  });

  it('uses exact cancellation and never exposes the native login id', async () => {
    const calls: Call[] = [];
    const login = createStockOmxDeviceLogin('thread-a', async (method, params) => {
      calls.push({ method, ...(params === undefined ? {} : { params }) });
      // only start returns operator-visible device metadata
      if (method === 'account/login/start') return { type: 'chatgptDeviceCode', loginId: 'login-a', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' };
      return { status: 'cancelled' };
    });
    const exposed = await login.driver.start();

    await login.driver.cancel();
    expect(exposed).not.toHaveProperty('loginId');
    expect(calls.at(-1)).toEqual({ method: 'account/login/cancel', params: { loginId: 'login-a' } });
    await expect(login.driver.wait()).rejects.toEqual(expect.any(StockOmxDeviceLoginError));
    await expect(login.driver.wait()).rejects.toMatchObject({ category: 'cancelled' });
  });
});
