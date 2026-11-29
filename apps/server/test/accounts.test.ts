import { chmodSync, writeFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CodexAccountService,
  UnsupportedAccountOperationError,
  type AddAccountStatus,
  type CodexProtocolClient,
  type CodexProtocolNotification,
  type CodexProtocolNotificationListener
} from '../src/accounts/index.js';

const roots: string[] = [];

// allocate one disposable codex home
async function accountHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rac-accounts-test-'));
  roots.push(root);
  return root;
}

// build representative chatgpt credentials
function auth(accountId: string, accessToken: string, refreshToken = 'refresh-secret'): string {
  return JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { account_id: accountId, access_token: accessToken, refresh_token: refreshToken }
  });
}

// build representative api-key credentials
function apiKeyAuth(apiKey: string): string {
  return JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: apiKey });
}

// build credentials with safe display claims
function authWithIdentity(accountId: string, accessToken: string, email: string, planType: string): string {
  const payload = Buffer.from(JSON.stringify({ email, email_verified: true, 'https://api.openai.com/auth': { chatgpt_plan_type: planType } })).toString('base64url');
  return JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { account_id: accountId, access_token: accessToken, refresh_token: 'refresh-secret', id_token: `header.${payload}.signature` }
  });
}

// persist one configured account slot
async function writeSlot(home: string, id: string, contents: string, label?: string): Promise<void> {
  const accounts = join(home, 'accounts');
  await mkdir(accounts, { recursive: true });
  await writeFile(join(accounts, `${id}.auth.json`), contents);
  // persist optional labels
  if (label !== undefined) await writeFile(join(accounts, `${id}.label`), label);
}

// return one opaque logout precondition from the public account snapshot
async function logoutVersion(service: CodexAccountService, id: string): Promise<string> {
  const account = (await service.listAccounts()).find(candidate => candidate.id === id);
  const version = account?.logoutVersion;
  // keep fixture mistakes explicit
  if (version === undefined || !/^[a-f0-9]{64}$/u.test(version)) throw new Error(`Missing logout version for ${id}`);
  return version;
}

// avoid provider processes in storage-only account tests
const storageQuery = async () => ({ account: { account: { type: 'chatgpt' } }, rateLimits: { rateLimits: { primary: null, secondary: null } } });

// wait for an asynchronous login notification handler
async function waitForTerminalStatus(service: CodexAccountService, loginId: string): Promise<AddAccountStatus> {
  // poll within one focused test deadline
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const status = await service.status(loginId);
    // return the first terminal state
    if (status.status !== 'pending') return status;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Login did not complete');
}

class FakeProtocolClient implements CodexProtocolClient {
  readonly calls: Array<{ method: string; params?: unknown }> = [];
  readonly notifications: Array<{ method: string; params?: unknown }> = [];
  closed = false;
  private readonly listeners = new Set<CodexProtocolNotificationListener>();

  // configure deterministic protocol responses
  constructor(
    private readonly respond: (method: string, params?: unknown) => Promise<unknown>
  ) {}

  // record and answer one request
  async request(method: string, params?: unknown): Promise<unknown> {
    this.calls.push({ method, ...(params !== undefined ? { params } : {}) });
    return await this.respond(method, params);
  }

  // record one client notification
  notify(method: string, params?: unknown): void {
    this.notifications.push({ method, ...(params !== undefined ? { params } : {}) });
  }

  // subscribe to fake notifications
  onNotification(listener: CodexProtocolNotificationListener): () => void {
    this.listeners.add(listener);
    // remove the exact listener
    return () => this.listeners.delete(listener);
  }

  // mark cleanup
  async close(): Promise<void> {
    this.closed = true;
  }

  // publish one fake notification
  emit(notification: CodexProtocolNotification): void {
    // notify each current listener
    for (const listener of this.listeners) listener(notification);
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('codex multi-account service', () => {
  it('uses the codex home default and discovers only safe regular slots', async () => {
    const home = await accountHome();
    vi.stubEnv('CODEX_HOME', home);
    await writeSlot(home, 'account-1', auth('acct-one', 'access-one'), 'First account');
    await writeSlot(home, 'account_2', auth('acct-two', 'access-two'));
    await writeSlot(home, 'account-3', auth('acct-one', 'duplicate-access'));
    await writeSlot(home, 'bad.name', auth('acct-bad', 'access-bad'));
    await mkdir(join(home, 'accounts', 'directory.auth.json'));
    const queried: string[] = [];
    const service = new CodexAccountService({
      // record deterministic account queries
      queryAccount: async context => {
        queried.push(context.id);
        return {
          account: { account: { type: 'chatgpt', email: `${context.id}@example.com`, planType: 'plus', accessToken: 'must-not-leak' } },
          rateLimits: { rateLimits: { primary: null, secondary: null, planType: 'plus' }, rateLimitResetCredits: null }
        };
      }
    });

    const summaries = await service.listAccounts();
    expect(service.codexHome).toBe(home);
    expect(summaries).toMatchObject([
      { id: 'account_2', label: 'account_2', active: false, email: 'account_2@example.com', planType: 'plus' },
      { id: 'account-1', label: 'First account', active: false, email: 'account-1@example.com', planType: 'plus' }
    ]);
    expect(queried.sort()).toEqual(['account-1', 'account_2']);
    expect(JSON.stringify(summaries)).not.toContain('must-not-leak');
  });

  it('queries slots concurrently, marks stable active identity, sanitizes limits, and persists refreshes to that slot only', async () => {
    const home = await accountHome();
    const originalOne = auth('acct-one', 'old-access-one', 'old-refresh-one');
    const originalTwo = auth('acct-two', 'old-access-two', 'old-refresh-two');
    await writeSlot(home, 'account-1', originalOne, 'One');
    await writeSlot(home, 'account-2', originalTwo, 'Two');
    await writeFile(join(home, 'auth.json'), auth('acct-one', 'different-active-token'));
    const started = new Set<string>();
    const queriedAuth = new Map<string, string>();
    let release!: () => void;
    const bothStarted = new Promise<void>(resolve => { release = resolve; });
    const service = new CodexAccountService({
      codexHome: home,
      // hold both queries until concurrency is observed
      queryAccount: async context => {
        started.add(context.id);
        queriedAuth.set(context.id, await readFile(context.authFile, 'utf8'));
        // release after both slots begin
        if (started.size === 2) release();
        await bothStarted;
        // simulate a token refresh for one slot
        if (context.id === 'account-1') await writeFile(context.authFile, auth('acct-one', 'new-access-one', 'new-refresh-one'));
        return {
          account: { account: { type: 'chatgpt', email: `${context.id}@example.com`, planType: 'pro', refreshToken: 'hidden' } },
          rateLimits: {
            rateLimits: {
              primary: { usedPercent: 12.5, windowDurationMins: 300, resetsAt: 1_800_000_000 },
              secondary: { usedPercent: 101, windowDurationMins: 10_080, resetsAt: 1_900_000_000 },
              planType: 'pro'
            },
            rateLimitResetCredits: { availableCount: '2', credits: [{ id: 'secret-credit' }] }
          }
        };
      }
    });

    const summaries = await service.listAccounts();

    expect(started).toEqual(new Set(['account-1', 'account-2']));
    expect(queriedAuth).toEqual(new Map([
      ['account-1', auth('acct-one', 'different-active-token')],
      ['account-2', originalTwo]
    ]));
    expect(summaries).toMatchObject([
      {
        id: 'account-1', label: 'One', active: true, email: 'account-1@example.com', planType: 'pro',
        limits: {
          primary: { usedPercent: 12.5, windowDurationMins: 300, resetsAt: 1_800_000_000 },
          rateLimitResetCredits: { availableCount: 2 }
        }
      },
      {
        id: 'account-2', label: 'Two', active: false, email: 'account-2@example.com', planType: 'pro',
        limits: {
          primary: { usedPercent: 12.5, windowDurationMins: 300, resetsAt: 1_800_000_000 },
          rateLimitResetCredits: { availableCount: 2 }
        }
      }
    ]);
    expect(await readFile(join(home, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(auth('acct-one', 'new-access-one', 'new-refresh-one'));
    expect(await readFile(join(home, 'accounts', 'account-2.auth.json'), 'utf8')).toBe(originalTwo);
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(auth('acct-one', 'new-access-one', 'new-refresh-one'));
    expect(JSON.stringify(summaries)).not.toMatch(/hidden|secret-credit|old-access|new-access/u);
  });

  it('uses the initialized app-server sequence and cleans isolated homes after queries', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-one', 'access-one'));
    let isolatedHome = '';
    const client = new FakeProtocolClient(async method => {
      // return protocol-shaped account data
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'one@example.com', planType: 'team' }, requiresOpenaiAuth: false };
      // return protocol-shaped rate limits
      if (method === 'account/rateLimits/read') {
        return {
          rateLimits: {
            primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1_800_000_000 },
            secondary: null,
            planType: 'team'
          },
          rateLimitResetCredits: { availableCount: 1 }
        };
      }
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated protocol home
      createClient: async codexHome => {
        isolatedHome = codexHome;
        return client;
      }
    });

    await expect(service.listAccounts()).resolves.toMatchObject([{ id: 'account-1', email: 'one@example.com', planType: 'team' }]);
    expect(client.calls).toEqual([
      {
        method: 'initialize',
        params: {
          clientInfo: { name: 'remote-agent-console', title: 'Remote Agent Console', version: '1.0.0' },
          capabilities: { experimentalApi: true, requestAttestation: false }
        }
      },
      { method: 'account/read', params: { refreshToken: true } },
      { method: 'account/rateLimits/read' }
    ]);
    expect(client.notifications).toEqual([{ method: 'initialized' }]);
    expect(client.closed).toBe(true);
    await expect(access(isolatedHome)).rejects.toThrow();
  });

  it('redeems one reset credit through an isolated account and returns refreshed limits', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-one', 'access-one'), 'Personal');
    let isolatedHome = '';
    const client = new FakeProtocolClient(async (method, params) => {
      // accept one idempotent reset attempt
      if (method === 'account/rateLimitResetCredit/consume') {
        expect(params).toMatchObject({ idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/u) });
        return { outcome: 'reset' };
      }
      // return the refreshed account identity
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'personal@example.com', planType: 'pro' } };
      // return the refreshed usage snapshot
      if (method === 'account/rateLimits/read') {
        return {
          rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_900_000_000 }, secondary: null, planType: 'pro' },
          rateLimitResetCredits: { availableCount: 1 }
        };
      }
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated reset home
      createClient: async codexHome => {
        isolatedHome = codexHome;
        return client;
      }
    });

    await expect(service.consumeRateLimitReset('account-1')).resolves.toEqual({
      outcome: 'reset',
      account: {
        id: 'account-1', label: 'Personal', active: false, email: 'personal@example.com', planType: 'pro',
        limits: {
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_900_000_000 },
          rateLimitResetCredits: { availableCount: 1 }
        }
      }
    });
    expect(client.calls.map(call => call.method)).toEqual([
      'initialize',
      'account/rateLimitResetCredit/consume',
      'account/read',
      'account/rateLimits/read'
    ]);
    expect(client.closed).toBe(true);
    await expect(access(isolatedHome)).rejects.toThrow();
    await expect(service.consumeRateLimitReset('../account-1')).rejects.toThrow('Invalid account id');
  });

  it('bounds hanging queries and returns an account-local safe error', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-one', 'access-one'));
    let isolatedHome = '';
    const service = new CodexAccountService({
      codexHome: home,
      queryTimeoutMs: 20,
      // wait for query cancellation
      queryAccount: async context => {
        isolatedHome = context.codexHome;
        await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), { once: true }));
        throw new Error('refresh-secret must not leak');
      }
    });

    await expect(service.listAccounts()).resolves.toMatchObject([
      { id: 'account-1', label: 'account-1', active: false, error: 'Account query timed out' }
    ]);
    await expect(access(isolatedHome)).rejects.toThrow();
  });

  it('atomically switches a revalidated safe slot without querying or exposing auth', async () => {
    const home = await accountHome();
    const selected = auth('acct-two', 'selected-secret');
    await writeSlot(home, 'account-2', selected, 'Second');
    await writeFile(join(home, 'auth.json'), auth('acct-one', 'old-active-secret'));
    const service = new CodexAccountService({ codexHome: home });

    await expect(service.switchAccount('account-2')).resolves.toMatchObject({ id: 'account-2', label: 'Second', active: true });
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(selected);
    await expect(service.switchAccount('../account-2')).rejects.toThrow('Invalid account id');
    await expect(service.switchAccount('missing')).rejects.toThrow('Account not found');
    await writeSlot(home, 'broken', '{}');
    await expect(service.switchAccount('broken')).rejects.toThrow('Account not found');
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(selected);
  });

  it('persists trimmed labels for chatgpt and api-key slots without changing active auth or querying providers', async () => {
    const home = await accountHome();
    const chatgpt = auth('acct-one', 'chatgpt-secret');
    const apiKey = apiKeyAuth('api-key-secret');
    await writeSlot(home, 'account-1', chatgpt, 'Personal');
    await writeSlot(home, 'account-2', apiKey, 'Production API');
    await writeFile(join(home, 'auth.json'), chatgpt);
    let queryCount = 0;
    const service = new CodexAccountService({
      codexHome: home,
      // fail if rename starts a provider query
      queryAccount: async () => {
        queryCount += 1;
        throw new Error('provider must not run');
      }
    });

    await expect(service.renameAccount('account-1', '  Primary account  ')).resolves.toMatchObject({
      id: 'account-1', label: 'Primary account', active: true
    });
    await expect(service.renameAccount('account-2', 'Usage key')).resolves.toMatchObject({
      id: 'account-2', label: 'Usage key', active: false, authMode: 'apikey'
    });

    expect(queryCount).toBe(0);
    expect(await readFile(join(home, 'accounts', 'account-1.label'), 'utf8')).toBe('Primary account');
    expect(await readFile(join(home, 'accounts', 'account-2.label'), 'utf8')).toBe('Usage key');
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(chatgpt);
    const reloaded = new CodexAccountService({
      codexHome: home,
      // return minimal safe account data after reload
      queryAccount: async () => ({ account: { account: { type: 'chatgpt' } }, rateLimits: undefined })
    });
    await expect(reloaded.listAccounts()).resolves.toMatchObject([
      { id: 'account-1', label: 'Primary account' },
      { id: 'account-2', label: 'Usage key', authMode: 'apikey' }
    ]);
  });

  it('validates rename inputs and renames an existing broken regular slot', async () => {
    const home = await accountHome();
    await writeSlot(home, 'broken', '{}', 'Broken');
    const service = new CodexAccountService({ codexHome: home });

    // reject unsafe names and identifiers before writing labels
    for (const label of ['', '   ', '\nName', 'Name\t', 'line\nbreak', 'control\u0085', 'x'.repeat(121), 42]) {
      await expect(service.renameAccount('broken', label)).rejects.toThrow('Invalid account label');
    }
    await expect(service.renameAccount('../broken', 'Safe')).rejects.toThrow('Invalid account id');
    await expect(service.renameAccount('missing', 'Safe')).rejects.toThrow('Account not found');
    // reject auth files reached through symlinks
    const linkedAuth = join(home, 'linked-auth.json');
    await writeFile(linkedAuth, auth('acct-linked', 'linked-secret'));
    await symlink(linkedAuth, join(home, 'accounts', 'linked.auth.json'));
    await expect(service.renameAccount('linked', 'Unsafe link')).rejects.toThrow('Account not found');
    await expect(service.renameAccount('broken', '  Needs login  ')).resolves.toMatchObject({
      id: 'broken', label: 'Needs login', active: false
    });
    expect(await readFile(join(home, 'accounts', 'broken.auth.json'), 'utf8')).toBe('{}');
    expect(await readFile(join(home, 'accounts', 'broken.label'), 'utf8')).toBe('Needs login');
  });

  // preserve operational filesystem failures for the http boundary
  it('propagates account storage failures instead of reporting a missing rename target', async () => {
    const home = await accountHome();
    const accountsPath = join(home, 'accounts');
    await writeFile(accountsPath, 'unexpected regular file');
    const service = new CodexAccountService({ codexHome: home });

    await expect(service.renameAccount('account-1', 'Renamed')).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(await readFile(accountsPath, 'utf8')).toBe('unexpected regular file');
  });

  it('persists a preferred account order and appends newly discovered slots', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-one', 'access-one'));
    await writeSlot(home, 'account-2', auth('acct-two', 'access-two'));
    await writeSlot(home, 'account-3', auth('acct-three', 'access-three'));
    const options = {
      codexHome: home,
      // avoid provider processes while exercising persisted ordering
      queryAccount: async () => ({ account: { account: { type: 'chatgpt' } }, rateLimits: { rateLimits: { primary: null, secondary: null } } })
    };
    const service = new CodexAccountService(options);

    await expect(service.moveAccount({ id: 'account-3', neighborId: 'account-2', direction: 'up' })).resolves.toEqual(['account-1', 'account-3', 'account-2']);
    await expect(service.moveAccount({ id: 'account-3', neighborId: 'account-1', direction: 'up' })).resolves.toEqual(['account-3', 'account-1', 'account-2']);

    await writeSlot(home, 'account-4', auth('acct-four', 'access-four'));
    const restarted = new CodexAccountService(options);
    expect((await restarted.listAccounts()).map(account => account.id)).toEqual(['account-3', 'account-1', 'account-2', 'account-4']);
    await expect(restarted.moveAccount({ id: 'account-1', neighborId: 'account-1', direction: 'up' })).rejects.toThrow('Invalid account order');
    await expect(restarted.moveAccount({ id: 'missing', neighborId: 'account-1', direction: 'up' })).rejects.toThrow('Account order changed');
    await expect(restarted.moveAccount({ id: 'account-1', neighborId: 'account-4', direction: 'up' })).rejects.toThrow('Account order changed');
    expect((await restarted.listAccounts()).map(account => account.id)).toEqual(['account-3', 'account-1', 'account-2', 'account-4']);

    const absent = new CodexAccountService({ codexHome: await accountHome(), queryAccount: storageQuery });
    await expect(absent.moveAccount({ id: 'account-1', neighborId: 'account-2', direction: 'sideways' })).rejects.toThrow('Invalid account order');
    await expect(absent.moveAccount({ id: 'account-1', neighborId: 'account-2', direction: 'up' })).rejects.toThrow('Account order changed');
  });

  it('rejects a stale adjacent move without undoing an acknowledged order', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-one', 'access-one'));
    await writeSlot(home, 'account-2', auth('acct-two', 'access-two'));
    await writeSlot(home, 'account-3', auth('acct-three', 'access-three'));
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });

    await expect(service.moveAccount({ id: 'account-2', neighborId: 'account-1', direction: 'up' })).resolves.toEqual(['account-2', 'account-1', 'account-3']);
    await expect(service.moveAccount({ id: 'account-2', neighborId: 'account-3', direction: 'down' })).rejects.toThrow('Account order changed');
    expect((await service.listAccounts()).map(account => account.id)).toEqual(['account-2', 'account-1', 'account-3']);
  });

  it('keeps duplicate representatives stable when presentation order changes', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', apiKeyAuth('shared-key'), 'Canonical');
    await writeSlot(home, 'account-copy', apiKeyAuth('shared-key'), 'Copy');
    await writeSlot(home, 'account-2', apiKeyAuth('other-key'), 'Other');
    await writeFile(join(home, 'accounts', 'order.json'), '["account-copy","account-2","account-1"]\n');
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });

    expect((await service.listAccounts()).map(account => account.id)).toEqual(['account-2', 'account-1']);
    await expect(service.moveAccount({ id: 'account-copy', neighborId: 'account-2', direction: 'up' })).rejects.toThrow('Account order changed');
    await expect(service.moveAccount({ id: 'account-1', neighborId: 'account-2', direction: 'up' })).resolves.toEqual(['account-1', 'account-2']);
    expect((await service.listAccounts()).map(account => account.id)).toEqual(['account-1', 'account-2']);
  });

  it('logs out saved accounts locally and clears active credentials only for the removed identity', async () => {
    const home = await accountHome();
    const active = auth('acct-one', 'active-access');
    await writeSlot(home, 'account-1', active, 'Active');
    await writeSlot(home, 'account-copy', auth('acct-one', 'duplicate-access'), 'Duplicate');
    await writeSlot(home, 'account-2', auth('acct-two', 'inactive-access'), 'Inactive');
    await writeFile(join(home, 'auth.json'), active);
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });
    await service.moveAccount({ id: 'account-2', neighborId: 'account-1', direction: 'up' });
    let inactiveGuardStarted = false;

    // inactive removal must not acquire the active lifecycle guard
    await expect(service.removeAccount('account-2', await logoutVersion(service, 'account-2'), {
      beginActiveRemoval: () => {
        inactiveGuardStarted = true;
        return () => {};
      }
    })).resolves.toBeUndefined();
    expect(inactiveGuardStarted).toBe(false);
    await expect(access(join(home, 'accounts', 'account-2.auth.json'))).rejects.toThrow();
    await expect(access(join(home, 'accounts', 'account-2.label'))).rejects.toThrow();
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(active);
    expect(await readFile(join(home, 'accounts', 'order.json'), 'utf8')).toBe('["account-1"]\n');

    let activeChanged = 0;
    let activeGuardReleased = false;
    // active removal reports the invalidation and releases its lifecycle guard
    await expect(service.removeAccount('account-1', await logoutVersion(service, 'account-1'), {
      beginActiveRemoval: () => () => { activeGuardReleased = true; },
      onActiveChanged: () => { activeChanged += 1; }
    })).resolves.toBeUndefined();
    expect(activeChanged).toBe(1);
    expect(activeGuardReleased).toBe(true);
    await expect(access(join(home, 'accounts', 'account-1.auth.json'))).rejects.toThrow();
    await expect(access(join(home, 'accounts', 'account-copy.auth.json'))).rejects.toThrow();
    await expect(access(join(home, 'accounts', 'account-copy.label'))).rejects.toThrow();
    await expect(access(join(home, 'auth.json'))).rejects.toThrow();
    expect(await readFile(join(home, 'accounts', 'order.json'), 'utf8')).toBe('[]\n');
    await expect(service.removeAccount('account-1', '0'.repeat(64))).rejects.toThrow('Account not found');
  });

  it('syncs a prior active unlink before an inactive retry can remove the saved slot', async () => {
    const home = await accountHome();
    const selected = auth('acct-one', 'selected');
    await writeSlot(home, 'account-1', selected);
    await writeFile(join(home, 'auth.json'), selected);
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });
    let activeChanges = 0;

    try {
      await expect(service.removeAccount('account-1', await logoutVersion(service, 'account-1'), {
        // deny the directory open immediately after the active unlink
        onActiveChanged: () => {
          activeChanges += 1;
          chmodSync(home, 0o100);
        }
      })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      chmodSync(home, 0o700);
    }
    expect(activeChanges).toBe(1);
    await expect(access(join(home, 'auth.json'))).rejects.toThrow();
    await expect(access(join(home, 'accounts', 'account-1.auth.json'))).resolves.toBeUndefined();

    const inactiveVersion = await logoutVersion(service, 'account-1');
    try {
      await expect(service.removeAccount('account-1', inactiveVersion, {
        // require the retry to sync the parent before deleting the saved slot
        beforeWrite: () => { chmodSync(home, 0o100); }
      })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      chmodSync(home, 0o700);
    }
    expect(activeChanges).toBe(1);
    await expect(access(join(home, 'accounts', 'account-1.auth.json'))).resolves.toBeUndefined();
    await expect(service.removeAccount('account-1', inactiveVersion)).resolves.toBeUndefined();
    await expect(access(join(home, 'accounts', 'account-1.auth.json'))).rejects.toThrow();
  });

  it('rechecks controller authority at the first unlink for an inactive named slot', async () => {
    const home = await accountHome();
    await writeSlot(home, 'named', auth('acct-named', 'named-access'));
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });
    const version = await logoutVersion(service, 'named');
    let guardChecks = 0;

    await expect(service.removeAccount('named', version, {
      beforeWrite: () => {
        guardChecks += 1;
        throw new Error('retired controller');
      }
    })).rejects.toThrow('retired controller');
    expect(guardChecks).toBe(1);
    await expect(access(join(home, 'accounts', 'named.auth.json'))).resolves.toBeUndefined();

    await expect(service.removeAccount('named', version, {
      beforeWrite: () => { guardChecks += 1; }
    })).resolves.toBeUndefined();
    expect(guardChecks).toBe(2);
    await expect(access(join(home, 'accounts', 'named.auth.json'))).rejects.toThrow();
  });

  it('requires a fresh logout version when credentials or active impact change', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-one', 'access-one'));
    await writeSlot(home, 'account-2', auth('acct-two', 'access-two'));
    await writeFile(join(home, 'auth.json'), auth('acct-one', 'active-one'));
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });
    const staleIdentity = await logoutVersion(service, 'account-2');
    await writeFile(join(home, 'accounts', 'account-2.auth.json'), auth('acct-replacement', 'replacement'));

    await expect(service.removeAccount('account-2', staleIdentity)).rejects.toThrow('Account changed');
    expect(await readFile(join(home, 'accounts', 'account-2.auth.json'), 'utf8')).toBe(auth('acct-replacement', 'replacement'));

    const staleActiveImpact = await logoutVersion(service, 'account-2');
    await service.switchAccount('account-2');
    await expect(service.removeAccount('account-2', staleActiveImpact)).rejects.toThrow('Account changed');
    expect(await readFile(join(home, 'accounts', 'account-2.auth.json'), 'utf8')).toBe(auth('acct-replacement', 'replacement'));

    await service.switchAccount('account-1');
    const concurrentActiveImpact = await logoutVersion(service, 'account-2');
    await expect(service.removeAccount('account-2', concurrentActiveImpact, {
      // make the confirmed inactive row active at the commit boundary
      beforeWrite: () => { writeFileSync(join(home, 'auth.json'), auth('acct-replacement', 'replacement')); }
    })).rejects.toThrow('Account changed');
    expect(await readFile(join(home, 'accounts', 'account-2.auth.json'), 'utf8')).toBe(auth('acct-replacement', 'replacement'));
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(auth('acct-replacement', 'replacement'));
  });

  it('preserves a duplicate changed to another credential before logout effects', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-one', 'access-one'));
    await writeSlot(home, 'account-copy', auth('acct-one', 'duplicate-access'), 'Copy');
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });
    const version = await logoutVersion(service, 'account-1');

    await expect(service.removeAccount('account-1', version, {
      // replace the preflight duplicate with a distinct credential
      beforeWrite: () => { writeFileSync(join(home, 'accounts', 'account-copy.auth.json'), auth('acct-two', 'replacement')); }
    })).resolves.toBeUndefined();
    await expect(access(join(home, 'accounts', 'account-1.auth.json'))).rejects.toThrow();
    expect(await readFile(join(home, 'accounts', 'account-copy.auth.json'), 'utf8')).toBe(auth('acct-two', 'replacement'));
    expect(await readFile(join(home, 'accounts', 'account-copy.label'), 'utf8')).toBe('Copy');
  });

  it('allows an active token refresh for the same verified identity during logout', async () => {
    const home = await accountHome();
    const selected = auth('acct-one', 'selected');
    await writeSlot(home, 'account-1', selected);
    await writeFile(join(home, 'auth.json'), selected);
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });
    const version = await logoutVersion(service, 'account-1');

    await expect(service.removeAccount('account-1', version, {
      // refresh tokens without changing the verified account identity
      beforeWrite: () => { writeFileSync(join(home, 'auth.json'), auth('acct-one', 'refreshed')); }
    })).resolves.toBeUndefined();
    await expect(access(join(home, 'auth.json'))).rejects.toThrow();
    await expect(access(join(home, 'accounts', 'account-1.auth.json'))).rejects.toThrow();
  });

  it('preserves a newer shared active credential and rejects retired mutation guards', async () => {
    const home = await accountHome();
    const selected = auth('acct-one', 'selected');
    await writeSlot(home, 'account-1', selected);
    await writeFile(join(home, 'auth.json'), selected);
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });
    const version = await logoutVersion(service, 'account-1');
    let released = false;

    await expect(service.removeAccount('account-1', version, {
      beginActiveRemoval: () => () => { released = true; },
      beforeWrite: () => { writeFileSync(join(home, 'auth.json'), auth('acct-two', 'new-selection')); }
    })).rejects.toThrow('Account changed');
    expect(released).toBe(true);
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(auth('acct-two', 'new-selection'));
    expect(await readFile(join(home, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(selected);

    const refreshedVersion = await logoutVersion(service, 'account-1');
    await expect(service.removeAccount('account-1', refreshedVersion, { beforeWrite: () => { throw new Error('retired controller'); } })).rejects.toThrow('retired controller');
    expect(await readFile(join(home, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(selected);
  });

  it('keeps distinct api keys separate even when provider account metadata matches', async () => {
    const home = await accountHome();
    const keyed = (apiKey: string) => JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: apiKey, tokens: { account_id: 'shared-provider-account' } });
    await writeSlot(home, 'account-1', keyed('first-key'));
    await writeSlot(home, 'account-2', keyed('second-key'));
    await writeFile(join(home, 'auth.json'), keyed('second-key'));
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });

    await expect(service.listAccounts()).resolves.toMatchObject([
      { id: 'account-1', active: false, authMode: 'apikey' },
      { id: 'account-2', active: true, authMode: 'apikey' }
    ]);
    await service.removeAccount('account-1', await logoutVersion(service, 'account-1'));
    expect(await readFile(join(home, 'accounts', 'account-2.auth.json'), 'utf8')).toBe(keyed('second-key'));
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(keyed('second-key'));
  });

  it('rejects a redirected accounts directory without touching its target', async () => {
    const home = await accountHome();
    const outside = await accountHome();
    await writeSlot(outside, 'account-1', auth('acct-outside', 'outside'));
    await symlink(join(outside, 'accounts'), join(home, 'accounts'));
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });

    await expect(service.moveAccount({ id: 'account-1', neighborId: 'account-2', direction: 'down' })).rejects.toThrow('Invalid accounts directory');
    await expect(service.removeAccount('account-1', '0'.repeat(64))).rejects.toThrow('Invalid accounts directory');
    expect(await readFile(join(outside, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(auth('acct-outside', 'outside'));
  });

  it('removes broken regular slots but rejects linked slots without touching their targets or unrelated active auth', async () => {
    const home = await accountHome();
    const active = auth('acct-active', 'active-access');
    await mkdir(join(home, 'accounts'), { recursive: true });
    await writeFile(join(home, 'auth.json'), active);
    await writeFile(join(home, 'accounts', 'broken.auth.json'), '{broken');
    const outside = join(home, 'outside-auth.json');
    await writeFile(outside, auth('acct-outside', 'outside-access'));
    await symlink(outside, join(home, 'accounts', 'linked.auth.json'));
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });

    const staleBrokenVersion = await logoutVersion(service, 'broken');
    await writeFile(join(home, 'accounts', 'broken.auth.json'), '{replaced');
    await expect(service.removeAccount('broken', staleBrokenVersion)).rejects.toThrow('Account changed');
    expect(await readFile(join(home, 'accounts', 'broken.auth.json'), 'utf8')).toBe('{replaced');
    await expect(service.removeAccount('broken', await logoutVersion(service, 'broken'))).resolves.toBeUndefined();
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(active);
    await expect(service.removeAccount('linked', '0'.repeat(64))).rejects.toThrow('Account not found');
    expect(await readFile(outside, 'utf8')).toBe(auth('acct-outside', 'outside-access'));
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(active);
    await expect(service.removeAccount('../outside-auth', '0'.repeat(64))).rejects.toThrow('Invalid account id');
  });

  it('does not reuse a conventional account id after local logout', async () => {
    const home = await accountHome();
    const apiKey = 'new-provider-secret';
    await writeSlot(home, 'account-7', auth('acct-old', 'old-access'), 'Old account');
    let loginHome = '';
    const client = new FakeProtocolClient(async method => {
      // persist the new api key before the synchronous login response
      if (method === 'account/login/start') {
        await writeFile(join(loginHome, 'auth.json'), apiKeyAuth(apiKey), { mode: 0o600 });
        return { type: 'apiKey' };
      }
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated api-key home
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });

    await service.removeAccount('account-7', await logoutVersion(service, 'account-7'));
    await expect(service.addApiKeyAccount(apiKey)).resolves.toMatchObject({ id: 'account-8', label: 'API key (account-8)' });
    expect(await readFile(join(home, 'accounts', 'sequence'), 'utf8')).toBe('8\n');
    await expect(access(join(home, 'accounts', 'account-7.auth.json'))).rejects.toThrow();
    expect(await readFile(join(home, 'accounts', 'account-8.auth.json'), 'utf8')).toBe(apiKeyAuth(apiKey));
  });

  it('fails closed on corrupt id sequence metadata and accepts the safe-integer maximum', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-one', 'access-one'));
    await writeFile(join(home, 'accounts', 'sequence'), 'corrupt\n');
    const service = new CodexAccountService({ codexHome: home, queryAccount: storageQuery });

    await expect(service.removeAccount('account-1', await logoutVersion(service, 'account-1'))).rejects.toThrow('Invalid account sequence');
    expect(await readFile(join(home, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(auth('acct-one', 'access-one'));

    await writeFile(join(home, 'accounts', 'sequence'), `${Number.MAX_SAFE_INTEGER}\n`);
    await expect(service.removeAccount('account-1', await logoutVersion(service, 'account-1'))).resolves.toBeUndefined();
    expect(await readFile(join(home, 'accounts', 'sequence'), 'utf8')).toBe(`${Number.MAX_SAFE_INTEGER}\n`);
  });

  it('adds a trimmed api key through isolated codex login without changing the active account', async () => {
    const home = await accountHome();
    const active = auth('acct-active', 'active-secret');
    const apiKey = 'provider-api-secret';
    await writeSlot(home, 'account-2', auth('acct-existing', 'existing-secret'));
    await writeFile(join(home, 'auth.json'), active);
    let isolatedHome = '';
    const client = new FakeProtocolClient(async (method, params) => {
      // persist the api key before the synchronous login response
      if (method === 'account/login/start') {
        expect(params).toEqual({ type: 'apiKey', apiKey });
        await writeFile(join(isolatedHome, 'auth.json'), apiKeyAuth(apiKey), { mode: 0o600 });
        return { type: 'apiKey' };
      }
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated api-key home
      createClient: async codexHome => {
        isolatedHome = codexHome;
        return client;
      }
    });

    const account = await service.addApiKeyAccount(`  ${apiKey}\n`);

    expect(account).toMatchObject({ id: 'account-3', label: 'API key (account-3)', active: false, authMode: 'apikey' });
    expect(JSON.stringify(account)).not.toContain(apiKey);
    expect(await readFile(join(home, 'accounts', 'account-3.auth.json'), 'utf8')).toBe(apiKeyAuth(apiKey));
    expect(await readFile(join(home, 'accounts', 'account-3.label'), 'utf8')).toBe('API key (account-3)');
    expect((await stat(join(home, 'accounts', 'account-3.auth.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, 'accounts', 'account-3.label'))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(active);
    expect(client.calls.map(call => call.method)).toEqual(['initialize', 'account/login/start']);
    expect(client.closed).toBe(true);
    await expect(access(isolatedHome)).rejects.toThrow();
  });

  it('reuses a named api-key slot and preserves its label', async () => {
    const home = await accountHome();
    const apiKey = 'named-api-secret';
    const active = apiKeyAuth(apiKey);
    await writeSlot(home, 'production', apiKeyAuth(apiKey), 'Production API');
    await writeFile(join(home, 'auth.json'), active);
    let isolatedHome = '';
    const client = new FakeProtocolClient(async method => {
      // persist matching credentials in the isolated home
      if (method === 'account/login/start') {
        await writeFile(join(isolatedHome, 'auth.json'), apiKeyAuth(apiKey), { mode: 0o600 });
        return { type: 'apiKey' };
      }
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture each isolated api-key home
      createClient: async codexHome => {
        isolatedHome = codexHome;
        return client;
      }
    });

    await expect(service.addApiKeyAccount(apiKey)).resolves.toMatchObject({ id: 'production', label: 'Production API', active: true, authMode: 'apikey' });
    expect(await readFile(join(home, 'accounts', 'production.label'), 'utf8')).toBe('Production API');
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(active);
    await expect(access(join(home, 'accounts', 'account-1.auth.json'))).rejects.toThrow();
  });

  it('lists api-key accounts without requesting chatgpt rate limits', async () => {
    const home = await accountHome();
    const credentials = apiKeyAuth('listed-api-secret');
    await writeSlot(home, 'account-1', credentials, 'API key (account-1)');
    await writeFile(join(home, 'auth.json'), credentials);
    const client = new FakeProtocolClient(async method => {
      // return the api-key account shape
      if (method === 'account/read') return { account: { type: 'apiKey' }, requiresOpenaiAuth: true };
      // fail if the unsupported endpoint is called
      if (method === 'account/rateLimits/read') throw new Error('chatgpt authentication required');
      return {};
    });
    const service = new CodexAccountService({ codexHome: home, createClient: async () => client });

    await expect(service.listAccounts()).resolves.toMatchObject([
      { id: 'account-1', label: 'API key (account-1)', active: true, authMode: 'apikey' }
    ]);
    expect(client.calls.map(call => call.method)).toEqual(['initialize', 'account/read']);
  });

  it('rejects device repair and reset for api-key slots before provider startup', async () => {
    const home = await accountHome();
    const credentials = apiKeyAuth('operation-api-secret');
    await writeSlot(home, 'account-1', credentials, 'API key (account-1)');
    let createCount = 0;
    const service = new CodexAccountService({
      codexHome: home,
      // count provider clients that must not start
      createClient: async () => {
        createCount += 1;
        throw new Error('provider must not start');
      }
    });

    await expect(service.startAddAccount('account-1')).rejects.toThrow(UnsupportedAccountOperationError);
    await expect(service.consumeRateLimitReset('account-1')).rejects.toThrow(UnsupportedAccountOperationError);
    expect(createCount).toBe(0);
    expect(await readFile(join(home, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(credentials);
    await expect(service.switchAccount('account-1')).resolves.toMatchObject({ id: 'account-1', label: 'API key (account-1)', active: true, authMode: 'apikey' });
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(credentials);
  });

  it('rejects unsafe api keys before protocol use and hides provider failures', async () => {
    const home = await accountHome();
    const secret = 'provider-failure-secret';
    let createCount = 0;
    let isolatedHome = '';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new FakeProtocolClient(async method => {
      // return one secret-bearing provider failure
      if (method === 'account/login/start') throw new Error(`provider rejected ${secret}`);
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // count only accepted api-key attempts
      createClient: async codexHome => {
        createCount += 1;
        isolatedHome = codexHome;
        return client;
      }
    });

    // reject malformed values before spawning codex
    for (const invalid of ['', '   ', 'embedded space', 'line\nbreak', 'x'.repeat(8193)]) {
      await expect(service.addApiKeyAccount(invalid)).rejects.toThrow('Invalid API key');
    }
    expect(createCount).toBe(0);
    await expect(service.addApiKeyAccount(secret)).rejects.toThrow('Unable to add API key account');
    expect(createCount).toBe(1);
    expect(logged).not.toHaveBeenCalled();
    await expect(access(isolatedHome)).rejects.toThrow();
  });

  it('rejects mismatched api-key credentials written by codex', async () => {
    const home = await accountHome();
    let isolatedHome = '';
    const client = new FakeProtocolClient(async method => {
      // persist a different credential than the submitted key
      if (method === 'account/login/start') {
        await writeFile(join(isolatedHome, 'auth.json'), apiKeyAuth('different-secret'), { mode: 0o600 });
        return { type: 'apiKey' };
      }
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the rejected isolated home
      createClient: async codexHome => {
        isolatedHome = codexHome;
        return client;
      }
    });

    await expect(service.addApiKeyAccount('submitted-secret')).rejects.toThrow('Unable to add API key account');
    await expect(access(join(home, 'accounts'))).rejects.toThrow();
    await expect(access(isolatedHome)).rejects.toThrow();
  });

  it('persists a rotated credential when the later account query fails', async () => {
    const home = await accountHome();
    const original = auth('acct-one', 'old-access', 'old-refresh');
    const refreshed = auth('acct-one', 'new-access', 'new-refresh');
    await writeSlot(home, 'account-1', original);
    const service = new CodexAccountService({
      codexHome: home,
      // rotate before a later provider failure
      queryAccount: async context => {
        await writeFile(context.authFile, refreshed);
        throw new Error('rate limits failed');
      }
    });

    await expect(service.listAccounts()).resolves.toMatchObject([
      { id: 'account-1', label: 'account-1', active: false, error: 'Account query failed' }
    ]);
    expect(await readFile(join(home, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(refreshed);
  });

  it('reports a safe account error when refreshed credentials cannot be persisted', async () => {
    const home = await accountHome();
    const refreshed = auth('acct-one', 'new-access', 'new-refresh');
    await writeSlot(home, 'account-1', auth('acct-one', 'old-access', 'old-refresh'));
    let isolatedHome = '';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const service = new CodexAccountService({
      codexHome: home,
      // replace the slot directory after the isolated refresh
      queryAccount: async context => {
        isolatedHome = context.codexHome;
        await writeFile(context.authFile, refreshed);
        await rm(join(home, 'accounts'), { recursive: true, force: true });
        await writeFile(join(home, 'accounts'), 'blocked');
        return {
          account: { account: { type: 'chatgpt', email: 'one@example.com', planType: 'pro' } },
          rateLimits: { rateLimits: { primary: null, secondary: null, planType: 'pro' } }
        };
      }
    });

    await expect(service.listAccounts()).resolves.toMatchObject([
      { id: 'account-1', label: 'account-1', active: false, error: 'Unable to save refreshed account credentials' }
    ]);
    expect(logged).toHaveBeenCalledWith('[accounts] query credential persistence failed:', expect.any(String));
    await expect(access(isolatedHome)).rejects.toThrow();
    logged.mockRestore();
  });

  it('fails a reset when refreshed credentials cannot be persisted', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-one', 'old-access', 'old-refresh'));
    let isolatedHome = '';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new FakeProtocolClient(async method => {
      // rotate credentials and make their source unavailable
      if (method === 'account/rateLimitResetCredit/consume') {
        await writeFile(join(isolatedHome, 'auth.json'), auth('acct-one', 'new-access', 'new-refresh'));
        await rm(join(home, 'accounts'), { recursive: true, force: true });
        await writeFile(join(home, 'accounts'), 'blocked');
        return { outcome: 'reset' };
      }
      // retain a valid provider response before persistence
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'one@example.com', planType: 'pro' } };
      // return an empty rate-limit snapshot
      if (method === 'account/rateLimits/read') return { rateLimits: { primary: null, secondary: null, planType: 'pro' } };
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated reset home
      createClient: async codexHome => {
        isolatedHome = codexHome;
        return client;
      }
    });

    await expect(service.consumeRateLimitReset('account-1')).rejects.toThrow('Unable to save refreshed account credentials');
    expect(logged).toHaveBeenCalledWith('[accounts] reset credential persistence failed:', expect.any(String));
    await expect(access(isolatedHome)).rejects.toThrow();
    logged.mockRestore();
  });

  it('completes device-code login into the next account slot and retains only safe status', async () => {
    const home = await accountHome();
    const originalActive = auth('acct-existing', 'active-secret');
    await writeSlot(home, 'account-2', auth('acct-existing', 'existing-secret'));
    await writeFile(join(home, 'auth.json'), originalActive);
    let client!: FakeProtocolClient;
    let loginHome = '';
    client = new FakeProtocolClient(async method => {
      // create credentials as the real login flow does
      if (method === 'account/login/start') {
        await writeFile(join(loginHome, 'auth.json'), auth('acct-new', 'new-access-secret', 'new-refresh-secret'));
        return {
          type: 'chatgptDeviceCode',
          loginId: 'login-123',
          verificationUrl: 'https://auth.openai.com/device',
          userCode: 'ABCD-EFGH'
        };
      }
      // return the post-login identity
      if (method === 'account/read') {
        return { account: { type: 'chatgpt', email: 'new@example.com', planType: 'plus', accessToken: 'hidden' } };
      }
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // retain the isolated login home for assertions
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });
    let activeChanges = 0;

    await expect(service.startAddAccount(undefined, () => { activeChanges += 1; })).resolves.toEqual({
      loginId: 'login-123',
      verificationUrl: 'https://auth.openai.com/device',
      userCode: 'ABCD-EFGH'
    });
    client.emit({
      method: 'account/login/completed',
      params: { loginId: 'login-123', success: true, error: null, onboardingEntrypoint: null }
    });
    const status = await waitForTerminalStatus(service, 'login-123');

    expect(status).toMatchObject({
      status: 'succeeded',
      account: { id: 'account-3', label: 'new@example.com', active: false, email: 'new@example.com', planType: 'plus' }
    });
    expect(status).not.toHaveProperty('activeChanged');
    expect(activeChanges).toBe(0);
    expect(JSON.stringify(status)).not.toMatch(/access-secret|refresh-secret|hidden/u);
    expect(await readFile(join(home, 'accounts', 'account-3.auth.json'), 'utf8')).toBe(auth('acct-new', 'new-access-secret', 'new-refresh-secret'));
    expect(await readFile(join(home, 'accounts', 'account-3.label'), 'utf8')).toBe('new@example.com');
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(originalActive);
    expect(client.closed).toBe(true);
    await expect(access(loginHome)).rejects.toThrow();
    await service.close();
  });

  it('does not treat an unreadable account directory as an empty allocation', async () => {
    const home = await accountHome();
    const accountsPath = join(home, 'accounts');
    await writeFile(accountsPath, 'existing-storage');
    let client!: FakeProtocolClient;
    let loginHome = '';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    client = new FakeProtocolClient(async method => {
      // create completed login credentials
      if (method === 'account/login/start') {
        await writeFile(join(loginHome, 'auth.json'), auth('acct-new', 'new-access'));
        return { type: 'chatgptDeviceCode', loginId: 'login-storage-error', verificationUrl: 'https://auth.openai.com/device', userCode: 'SAVE-CODE' };
      }
      // return the completed identity
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'new@example.com', planType: 'plus' } };
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated login home
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });

    const login = await service.startAddAccount();
    client.emit({ method: 'account/login/completed', params: { loginId: login.loginId, success: true } });

    await expect(waitForTerminalStatus(service, login.loginId)).resolves.toEqual({ status: 'failed', error: 'Unable to save account' });
    expect(await readFile(accountsPath, 'utf8')).toBe('existing-storage');
    expect(logged).toHaveBeenCalledWith('[accounts] device login persistence failed:', expect.any(String));
    logged.mockRestore();
    await service.close();
  });

  it('waits for completed device credentials to finish writing before saving the account', async () => {
    const home = await accountHome();
    let client!: FakeProtocolClient;
    let loginHome = '';
    client = new FakeProtocolClient(async method => {
      // return login metadata before credentials exist
      if (method === 'account/login/start') {
        return { type: 'chatgptDeviceCode', loginId: 'login-delayed-auth', verificationUrl: 'https://auth.openai.com/device', userCode: 'WAIT-CODE' };
      }
      // reproduce the empty post-login identity response
      if (method === 'account/read') return { account: null, requiresOpenaiAuth: true };
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      queryTimeoutMs: 1_000,
      // capture the isolated login home
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });

    const login = await service.startAddAccount();
    client.emit({ method: 'account/login/completed', params: { loginId: login.loginId, success: true } });
    // emulate Codex flushing auth after its completion notification
    await new Promise(resolve => setTimeout(resolve, 75));
    const delayedAuth = authWithIdentity('acct-delayed', 'delayed-access', 'delayed@example.com', 'plus');
    await writeFile(join(loginHome, 'auth.json'), delayedAuth);

    await expect(waitForTerminalStatus(service, login.loginId)).resolves.toMatchObject({
      status: 'succeeded',
      account: { id: 'account-1', label: 'delayed@example.com', active: false, email: 'delayed@example.com', planType: 'plus' }
    });
    expect(await readFile(join(home, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(delayedAuth);
    await service.close();
  });

  it('reuses an existing slot when the same account is added again without overwriting its label', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-1', auth('acct-same', 'old-access'), 'Existing');
    let client!: FakeProtocolClient;
    let loginHome = '';
    client = new FakeProtocolClient(async method => {
      // replace the same identity with new credentials
      if (method === 'account/login/start') {
        await writeFile(join(loginHome, 'auth.json'), auth('acct-same', 'new-access'));
        return { type: 'chatgptDeviceCode', loginId: 'login-same', verificationUrl: 'https://auth.openai.com/device', userCode: 'SAME-CODE' };
      }
      // return the repeated account identity
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'same@example.com', planType: 'pro' } };
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated login home
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });

    const login = await service.startAddAccount();
    client.emit({ method: 'account/login/completed', params: { loginId: login.loginId, success: true } });
    await expect(waitForTerminalStatus(service, login.loginId)).resolves.toMatchObject({
      status: 'succeeded', account: { id: 'account-1', label: 'Existing' }
    });
    expect(await readFile(join(home, 'accounts', 'account-1.label'), 'utf8')).toBe('Existing');
    expect(await readFile(join(home, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(auth('acct-same', 'new-access'));
    await expect(access(join(home, 'accounts', 'account-2.auth.json'))).rejects.toThrow();
    await service.close();
  });

  it('repairs one failed slot without changing the active account', async () => {
    const home = await accountHome();
    const active = auth('acct-one', 'active-access');
    await writeFile(join(home, 'auth.json'), active);
    await writeSlot(home, 'account-2', '{}', 'Work');
    let client!: FakeProtocolClient;
    let loginHome = '';
    client = new FakeProtocolClient(async method => {
      // replace failed credentials during device login
      if (method === 'account/login/start') {
        await writeFile(join(loginHome, 'auth.json'), auth('acct-two', 'repaired-access'));
        return { type: 'chatgptDeviceCode', loginId: 'login-repair', verificationUrl: 'https://auth.openai.com/device', userCode: 'FIX-ACCOUNT' };
      }
      // return the repaired account identity
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'work@example.com', planType: 'business' } };
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated repair home
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });
    let activeChanges = 0;

    const login = await service.startAddAccount('account-2', () => { activeChanges += 1; });
    client.emit({ method: 'account/login/completed', params: { loginId: login.loginId, success: true } });
    await expect(waitForTerminalStatus(service, login.loginId)).resolves.toMatchObject({
      status: 'succeeded',
      account: { id: 'account-2', label: 'Work', active: false, email: 'work@example.com', planType: 'business' }
    });
    expect((await service.status(login.loginId))).not.toHaveProperty('activeChanged');
    expect(activeChanges).toBe(0);
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(active);
    expect(await readFile(join(home, 'accounts', 'account-2.auth.json'), 'utf8')).toBe(auth('acct-two', 'repaired-access'));
    await expect(access(join(home, 'accounts', 'account-3.auth.json'))).rejects.toThrow();
    await expect(service.startAddAccount('../account-2')).rejects.toThrow('Invalid account id');
    await expect(service.startAddAccount('missing')).rejects.toThrow('Account not found');
    await service.close();
  });

  it('signals one successful repair that changes the active credentials', async () => {
    const home = await accountHome();
    const expired = auth('acct-work', 'expired-access');
    const repaired = auth('acct-work', 'repaired-access');
    await writeFile(join(home, 'auth.json'), expired);
    await writeSlot(home, 'account-2', expired, 'Work');
    let client!: FakeProtocolClient;
    let loginHome = '';
    client = new FakeProtocolClient(async method => {
      // replace the selected credentials during device login
      if (method === 'account/login/start') {
        await writeFile(join(loginHome, 'auth.json'), repaired);
        return { type: 'chatgptDeviceCode', loginId: 'login-active-repair', verificationUrl: 'https://auth.openai.com/device', userCode: 'ACTIVE-FIX' };
      }
      // return the repaired account identity
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'work@example.com', planType: 'business' } };
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated repair home
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });
    let activeChanges = 0;

    const login = await service.startAddAccount('account-2', () => { activeChanges += 1; });
    client.emit({ method: 'account/login/completed', params: { loginId: login.loginId, success: true } });

    await expect(waitForTerminalStatus(service, login.loginId)).resolves.toMatchObject({
      status: 'succeeded',
      activeChanged: true,
      account: { id: 'account-2', label: 'Work', active: true, email: 'work@example.com', planType: 'business' }
    });
    expect(activeChanges).toBe(1);
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(repaired);
    expect(await readFile(join(home, 'accounts', 'account-2.auth.json'), 'utf8')).toBe(repaired);
    await service.close();
  });

  it('does not recreate a locally logged-out slot when a pending repair completes', async () => {
    const home = await accountHome();
    await writeSlot(home, 'account-2', '{}', 'Work');
    let client!: FakeProtocolClient;
    let loginHome = '';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    client = new FakeProtocolClient(async method => {
      // stage repaired credentials before local logout wins the mutation race
      if (method === 'account/login/start') {
        await writeFile(join(loginHome, 'auth.json'), auth('acct-two', 'repaired-access'));
        return { type: 'chatgptDeviceCode', loginId: 'login-removed-repair', verificationUrl: 'https://auth.openai.com/device', userCode: 'REMOVE-ME' };
      }
      // return the repaired provider identity
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'work@example.com', planType: 'business' } };
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated repair home
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });

    const login = await service.startAddAccount('account-2');
    await service.removeAccount('account-2', await logoutVersion(service, 'account-2'));
    client.emit({ method: 'account/login/completed', params: { loginId: login.loginId, success: true } });

    await expect(waitForTerminalStatus(service, login.loginId)).resolves.toEqual({ status: 'failed', error: 'Unable to save account' });
    await expect(access(join(home, 'accounts', 'account-2.auth.json'))).rejects.toThrow();
    await expect(access(join(home, 'accounts', 'account-2.label'))).rejects.toThrow();
    await service.close();
  });

  it('preserves a label renamed while a broken-slot repair is pending', async () => {
    const home = await accountHome();
    const active = auth('acct-one', 'active-access');
    await writeFile(join(home, 'auth.json'), active);
    await writeSlot(home, 'account-2', '{}', 'Original');
    let client!: FakeProtocolClient;
    let loginHome = '';
    client = new FakeProtocolClient(async method => {
      // persist repaired credentials before completion
      if (method === 'account/login/start') {
        await writeFile(join(loginHome, 'auth.json'), auth('acct-two', 'repaired-access'));
        return { type: 'chatgptDeviceCode', loginId: 'login-concurrent-label', verificationUrl: 'https://auth.openai.com/device', userCode: 'FIX-LABEL' };
      }
      // return the repaired account identity
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'work@example.com', planType: 'business' } };
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated repair home
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });

    const login = await service.startAddAccount('account-2');
    await expect(service.renameAccount('account-2', 'Renamed during login')).resolves.toMatchObject({ label: 'Renamed during login' });
    client.emit({ method: 'account/login/completed', params: { loginId: login.loginId, success: true } });

    await expect(waitForTerminalStatus(service, login.loginId)).resolves.toMatchObject({
      status: 'succeeded',
      account: { id: 'account-2', label: 'Renamed during login', active: false, email: 'work@example.com', planType: 'business' }
    });
    expect(await readFile(join(home, 'accounts', 'account-2.label'), 'utf8')).toBe('Renamed during login');
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(active);
    await service.close();
  });

  it('cancels pending device-code logins and cleans their isolated process', async () => {
    const home = await accountHome();
    let loginHome = '';
    const client = new FakeProtocolClient(async method => {
      // return a pending device-code login
      if (method === 'account/login/start') {
        return {
          type: 'chatgptDeviceCode',
          loginId: 'login-cancel',
          verificationUrl: 'https://auth.openai.com/device',
          userCode: 'CANCEL-ME'
        };
      }
      // acknowledge cancellation
      if (method === 'account/login/cancel') return { status: 'cancelled' };
      return {};
    });
    const service = new CodexAccountService({
      codexHome: home,
      // capture the isolated login home
      createClient: async codexHome => {
        loginHome = codexHome;
        return client;
      }
    });

    await service.startAddAccount();
    await expect(service.cancelAddAccount('login-cancel')).resolves.toBe(true);
    await expect(service.status('login-cancel')).resolves.toEqual({ status: 'failed', error: 'Account login cancelled' });
    expect(client.calls).toContainEqual({ method: 'account/login/cancel', params: { loginId: 'login-cancel' } });
    expect(client.closed).toBe(true);
    await expect(access(loginHome)).rejects.toThrow();
    await expect(service.cancelAddAccount('login-cancel')).resolves.toBe(false);
    await service.close();
  });
});
