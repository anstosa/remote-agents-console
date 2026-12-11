import type { CodexRpcNotification } from './codex.js';
import { isObject } from './structured.js';

const loginIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const userCodePattern = /^[A-Z0-9][A-Z0-9-]{3,63}$/u;

/** Stable refusal categories safe to retain without native account or device-code data. */
export type StockOmxDeviceLoginRefusal =
  | 'start-already-requested'
  | 'start-refused'
  | 'start-response'
  | 'completion-response'
  | 'completion-failed'
  | 'completion-duplicate'
  | 'account-read'
  | 'account-type'
  | 'cancelled'
  | 'transport'
  | 'qualification-incomplete'
  | 'unexpected-notice'
  | 'unexpected-request';

/** Content-free login error used by the disposable qualification boundary. */
export class StockOmxDeviceLoginError extends Error {
  // retain only a fixed category, never native error or account content
  constructor(readonly category: StockOmxDeviceLoginRefusal) {
    super(`Stock OMX device login ${category}`);
    this.name = 'StockOmxDeviceLoginError';
  }
}

/** The only native login operations exposed to the disposable product driver. */
export type StockOmxDeviceLoginDriver = Readonly<{
  threadId: string;
  start(): Promise<Readonly<{ verificationUrl: string; userCode: string }>>;
  wait(): Promise<'authenticated'>;
  cancel(): Promise<void>;
}>;

export type StockOmxDeviceLoginController = Readonly<{
  driver: StockOmxDeviceLoginDriver;
  notification(notice: CodexRpcNotification): boolean;
  fail(category: StockOmxDeviceLoginRefusal): void;
  authenticated(): boolean;
  whenAuthenticated(): Promise<void>;
}>;

type Request = (method: string, params?: unknown) => Promise<unknown>;
type LoginState = 'idle' | 'starting' | 'waiting' | 'reading' | 'authenticated' | 'refused' | 'cancelled';
type Completion = Readonly<{ loginId: string; success: boolean }>;

// admit only the reviewed OpenAI device-login destination shown to the operator
function verificationUrl(value: unknown): string | undefined {
  // reject missing or unbounded values
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_048) return undefined;
  try {
    const url = new URL(value);
    // credentials, queries, fragments and alternate hosts never become operator-visible
    if (url.protocol !== 'https:' || url.hostname !== 'auth.openai.com' || url.pathname !== '/codex/device'
      || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

// decode only the correlation and outcome fields of the installed completion notification
function completion(notice: CodexRpcNotification): Completion | undefined {
  const params = isObject(notice.params) ? notice.params : undefined;
  // missing or unknown fields could carry a different future completion contract
  if (notice.method !== 'account/login/completed' || params === undefined
    || Object.keys(params).sort().join('\0') !== ['error', 'loginId', 'onboardingEntrypoint', 'success'].join('\0')) return undefined;
  // the result remains correlated solely by the bounded native login id
  if (typeof params.loginId !== 'string' || !loginIdPattern.test(params.loginId) || typeof params.success !== 'boolean') return undefined;
  // optional installed fields remain content-free and bounded
  if (params.error !== null && (typeof params.error !== 'string' || params.error.length > 1_024)
    || params.success && params.error !== null && params.error !== '') return undefined;
  // device completion has no onboarding authority in the reviewed native contract
  if (params.onboardingEntrypoint !== null) return undefined;
  return { loginId: params.loginId, success: params.success };
}

/** Build one login state machine over the already selected sole app-server holder. */
export function createStockOmxDeviceLogin(threadId: string, request: Request): StockOmxDeviceLoginController {
  let state: LoginState = 'idle';
  let loginId: string | undefined;
  let failure: StockOmxDeviceLoginError | undefined;
  let completionSeen = false;
  let buffered: Completion[] = [];
  let settleCompletion!: () => void;
  let rejectCompletion!: (error: StockOmxDeviceLoginError) => void;
  const completed = new Promise<void>((resolve, reject) => { settleCompletion = resolve; rejectCompletion = reject; });
  // a transport failure may precede the driver's wait call
  void completed.catch(() => undefined);
  let settleAuthenticated!: () => void;
  let rejectAuthenticated!: (error: StockOmxDeviceLoginError) => void;
  const authentication = new Promise<void>((resolve, reject) => { settleAuthenticated = resolve; rejectAuthenticated = reject; });
  // qualification cleanup may observe failure before a caller awaits authentication
  void authentication.catch(() => undefined);
  let waitPromise: Promise<'authenticated'> | undefined;

  // close this exact login without exposing native failure details
  const fail = (category: StockOmxDeviceLoginRefusal): void => {
    // terminal success and the first refusal are immutable
    if (state === 'authenticated' || state === 'refused' || state === 'cancelled') return;
    failure = new StockOmxDeviceLoginError(category);
    state = category === 'cancelled' ? 'cancelled' : 'refused';
    rejectCompletion(failure);
    rejectAuthenticated(failure);
  };

  // apply one exact completion only to the login id returned by this holder
  const applyCompletion = (candidate: Completion): void => {
    // another holder login cannot complete this operation
    if (loginId === undefined || candidate.loginId !== loginId) return;
    // duplicate authoritative completion is an ambiguous native outcome
    if (completionSeen) {
      fail('completion-duplicate');
      return;
    }
    completionSeen = true;
    // unsuccessful completion never permits account readback
    if (!candidate.success) {
      fail('completion-failed');
      return;
    }
    settleCompletion();
  };

  // start exactly one device-code operation on the selected holder
  const start = async (): Promise<Readonly<{ verificationUrl: string; userCode: string }>> => {
    // repeated starts could create an uncorrelated native login
    if (state !== 'idle') throw new StockOmxDeviceLoginError('start-already-requested');
    state = 'starting';
    let value: unknown;
    try {
      value = await request('account/login/start', { type: 'chatgptDeviceCode' });
    } catch {
      fail('start-refused');
      throw failure!;
    }
    const response = isObject(value) ? value : undefined;
    const url = verificationUrl(response?.verificationUrl);
    const code = typeof response?.userCode === 'string' && userCodePattern.test(response.userCode) ? response.userCode : undefined;
    const id = typeof response?.loginId === 'string' && loginIdPattern.test(response.loginId) ? response.loginId : undefined;
    // only the installed device-code response can establish the correlation id
    if (response?.type !== 'chatgptDeviceCode' || id === undefined || url === undefined || code === undefined) {
      fail('start-response');
      throw failure!;
    }
    loginId = id;
    state = 'waiting';
    // completion may race the response on the same native channel
    for (const candidate of buffered) applyCompletion(candidate);
    buffered = [];
    // an invalid or duplicate early completion already refused the operation
    if (failure !== undefined) throw failure;
    return { verificationUrl: url, userCode: code };
  };

  // await the correlated completion and prove only the non-secret account type
  const wait = (): Promise<'authenticated'> => {
    // all callers observe the same account read and terminal result
    if (waitPromise !== undefined) return waitPromise;
    waitPromise = (async () => {
      // a driver cannot wait on a login it did not start
      if (state === 'idle' || state === 'starting') throw new StockOmxDeviceLoginError('qualification-incomplete');
      // preserve the exact terminal refusal
      if (failure !== undefined) throw failure;
      await completed;
      // a duplicate completion can refuse the operation before readback begins
      if (failure !== undefined) throw failure;
      state = 'reading';
      let value: unknown;
      try {
        value = await request('account/read', { refreshToken: false });
      } catch {
        fail('account-read');
        throw failure!;
      }
      const response = isObject(value) ? value : undefined;
      const account = isObject(response?.account) ? response.account : undefined;
      const refusal = failure as StockOmxDeviceLoginError | undefined;
      // an asynchronous notification refusal outranks account contents
      if (refusal !== undefined) throw refusal;
      // stock account/read also carries private user and experimental routing metadata
      // only the authenticated account type and configured provider's boolean requirement grant admission
      if (response === undefined || Object.keys(response).some(key => !['account', 'requiresOpenaiAuth', 'userId', 'workspaceRouting'].includes(key))
        || account?.type !== 'chatgpt' || typeof response.requiresOpenaiAuth !== 'boolean') {
        fail('account-type');
        throw failure!;
      }
      state = 'authenticated';
      // release client-side turn admission before the fixture publishes success
      settleAuthenticated();
      return 'authenticated' as const;
    })();
    return waitPromise;
  };

  // cancel only the login id returned by this same holder
  const cancel = async (): Promise<void> => {
    const id = loginId;
    // cancellation before start has no native target
    if (id === undefined) {
      fail('cancelled');
      return;
    }
    // terminal operations cannot be cancelled again
    if (state === 'authenticated' || state === 'cancelled') return;
    try {
      await request('account/login/cancel', { loginId: id });
    } finally {
      fail('cancelled');
    }
  };

  const driver: StockOmxDeviceLoginDriver = { threadId, start, wait, cancel };
  return {
    driver,
    // consume only native device-login completions while this qualification owns the holder
    notification: notice => {
      // unrelated methods remain under the client's ordinary pre-ready policy
      if (notice.method !== 'account/login/completed') return false;
      const candidate = completion(notice);
      // a malformed claimed completion refuses this exact login
      if (candidate === undefined) {
        fail('completion-response');
        return true;
      }
      // retain a bounded response-race window until start returns the login id
      if (state === 'starting') {
        if (buffered.length >= 8) fail('completion-duplicate');
        else buffered.push(candidate);
        return true;
      }
      applyCompletion(candidate);
      return true;
    },
    fail,
    authenticated: () => state === 'authenticated',
    whenAuthenticated: async () => await authentication,
  };
}
