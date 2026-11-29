import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { record, safeAccountId } from './validation.js';
import {
  createCodexProtocolClient,
  initializeCodexProtocol,
  type CodexProtocolClient,
  type CodexProtocolClientFactory,
  type CodexProtocolNotification
} from './protocol.js';

export { safeAccountId } from './validation.js';

export type AccountRateLimitWindow = {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
};

export type AccountLimits = {
  primary?: AccountRateLimitWindow;
  secondary?: AccountRateLimitWindow;
  rateLimitResetCredits?: { availableCount: number };
};

export type AccountSummary = {
  id: string;
  label: string;
  active: boolean;
  authMode?: 'apikey';
  email?: string;
  planType?: string;
  limits?: AccountLimits;
  error?: string;
  logoutVersion?: string;
};

export type AccountResetOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';

export type AccountResetResult = {
  outcome: AccountResetOutcome;
  account?: AccountSummary;
};

export type AccountQueryResult = {
  account: unknown;
  rateLimits: unknown;
};

export type AccountQueryContext = {
  id: string;
  active: boolean;
  authMode: 'chatgpt' | 'apikey';
  codexHome: string;
  authFile: string;
  signal: AbortSignal;
};

export type AccountQuery = (context: AccountQueryContext) => Promise<AccountQueryResult>;

export type StartAddAccountResult = {
  loginId: string;
  verificationUrl: string;
  userCode: string;
};

export type AddAccountStatus =
  | { status: 'pending' }
  | { status: 'succeeded'; account: AccountSummary; activeChanged?: true }
  | { status: 'failed'; error: string };

export type AccountServiceOptions = {
  codexHome?: string;
  queryTimeoutMs?: number;
  loginTimeoutMs?: number;
  // the absolute Codex binary the account queries spawn; without it accounts report unavailable
  codexProgram?: string;
  createClient?: CodexProtocolClientFactory;
  queryAccount?: AccountQuery;
};

type ParsedAuth = {
  contents: Buffer;
  contentDigest: string;
  fingerprint: string;
  mode: 'chatgpt' | 'apikey';
};

type AccountIdentity = {
  email?: string;
  planType?: string;
};

type Slot = {
  id: string;
  authFile: string;
  label: string;
};

type AccountMove = {
  id: string;
  neighborId: string;
  direction: 'up' | 'down';
};

type StoreIdentity = {
  device: bigint;
  inode: bigint;
};

export type AccountMutationGuards = {
  beforeWrite?: () => void;
  beginActiveRemoval?: () => () => void;
  onActiveChanged?: () => void;
};

type LoginSession = {
  loginId: string;
  tempHome: string;
  repair?: RepairTarget;
  onActiveChanged?: () => void;
  client?: CodexProtocolClient;
  unsubscribe?: () => void;
  expiry?: NodeJS.Timeout;
  finalized: boolean;
  state: AddAccountStatus;
};

type RepairTarget = {
  id: string;
  authFile: string;
  sourceContentDigest: string;
  sourceFingerprint?: string;
};

const maxAuthFileBytes = 1024 * 1024;
const maxLabelFileBytes = 4096;
const maxOrderFileBytes = 128 * 1024;
const maxSequenceFileBytes = 64;
const maxOrderedAccounts = 1_000;
const defaultQueryTimeoutMs = 15_000;
const defaultLoginTimeoutMs = 10 * 60_000;
const completedLoginRetentionMs = 60 * 60_000;
const loginAuthPollIntervalMs = 50;
export const maxAccountLabelLength = 120;
export const maxApiKeyLength = 8192;

class AccountTimeoutError extends Error {}

// distinguish unsafe slots from operational storage failures
class InvalidAccountFileError extends Error {}

// identify account operations unsupported by one auth mode
export class UnsupportedAccountOperationError extends Error {}

// identify malformed reorder commands before storage access
export class InvalidAccountOrderError extends Error {}

// identify stale account views without converting them to storage failures
export class AccountConflictError extends Error {}

// match one filesystem error code
function hasFileErrorCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === code;
}

// read an optional directory without masking storage failures
async function readDirectory(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    // treat only an absent directory as empty
    if (hasFileErrorCode(error, 'ENOENT')) return [];
    throw error;
  }
}

// hash secret-bearing inputs
function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

// serialize parsed json deterministically
function canonicalJson(value: unknown): string {
  // preserve json scalar values
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  // preserve array order
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  const object = value as Record<string, unknown>;
  const fields: string[] = [];
  // sort object keys
  for (const key of Object.keys(object).sort()) fields.push(`${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  return `{${fields.join(',')}}`;
}

// select the first non-empty string
function firstString(object: Record<string, unknown>, keys: string[]): string | undefined {
  // inspect supported field aliases
  for (const key of keys) {
    const value = object[key];
    // return bounded scalar strings
    if (typeof value === 'string' && value.length > 0 && value.length <= 8192) return value;
  }
  return undefined;
}

// parse credentials without returning secrets
function parseAuth(contents: Buffer): ParsedAuth {
  let value: unknown;
  try {
    value = JSON.parse(contents.toString('utf8')) as unknown;
  } catch {
    throw new Error('Invalid account credentials file');
  }
  const auth = record(value);
  // require a json object
  if (!auth) throw new Error('Invalid account credentials file');
  const tokens = record(auth.tokens) ?? {};
  const apiKey = firstString(auth, ['OPENAI_API_KEY', 'openai_api_key', 'api_key', 'apiKey']);
  const accessToken = firstString(tokens, ['access_token', 'accessToken']);
  const refreshToken = firstString(tokens, ['refresh_token', 'refreshToken']);
  const idToken = firstString(tokens, ['id_token', 'idToken']);
  const accountId = firstString(tokens, ['account_id', 'accountId', 'chatgpt_account_id', 'chatgptAccountId'])
    ?? firstString(auth, ['account_id', 'accountId', 'chatgpt_account_id', 'chatgptAccountId']);
  const inferredMode = apiKey ? 'apikey' : accountId && (accessToken || refreshToken || idToken) ? 'chatgpt' : 'unknown';
  const mode = firstString(auth, ['auth_mode', 'authMode']) ?? inferredMode;
  // require recognized credential material
  if ((mode === 'chatgpt' && (!accountId || (!accessToken && !refreshToken && !idToken))) || (mode === 'apikey' && !apiKey) || (mode !== 'chatgpt' && mode !== 'apikey')) throw new Error('Invalid account credentials file');
  const contentDigest = digest(canonicalJson(value));
  // api keys remain distinct even when provider metadata contains one shared account id
  const identityKind = mode === 'apikey' ? 'api-key' : accountId ? 'account' : 'content';
  const identityValue = mode === 'apikey' ? digest(apiKey ?? '') : accountId ?? contentDigest;
  return {
    contents,
    contentDigest: digest(contents),
    fingerprint: digest(JSON.stringify([mode, identityKind, identityValue])),
    mode
  };
}

// read a bounded regular file without following symlinks
async function readRegularFile(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat();
    // reject non-files and oversized data
    if (!metadata.isFile() || metadata.size > maxBytes) throw new InvalidAccountFileError('Invalid file');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// replace one private file with optional crash durability
async function replacePrivateFile(path: string, contents: Buffer | string, durable: boolean): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
    // persist durable metadata contents before publishing the pathname
    if (durable) {
      const temporaryHandle = await open(temporary, constants.O_RDONLY);
      try {
        await temporaryHandle.sync();
      } finally {
        await temporaryHandle.close();
      }
    }
    await rename(temporary, path);
    // commit durable metadata path changes before acknowledging them
    if (durable) await syncDirectory(dirname(path));
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

// atomically replace one private file
async function atomicWrite(path: string, contents: Buffer | string): Promise<void> {
  await replacePrivateFile(path, contents, false);
}

// durably replace order or sequence metadata
async function durableMetadataWrite(path: string, contents: Buffer | string): Promise<void> {
  await replacePrivateFile(path, contents, true);
}

// commit directory entry changes before reporting a durable mutation
async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// normalize user-visible scalar data
function safeScalar(value: unknown, maxLength: number): string | undefined {
  // require printable strings
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  // reject empty, long, or control-bearing values
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  return trimmed;
}

// normalize one persisted account label
export function normalizeAccountLabel(value: unknown): string | undefined {
  // reject controls before whitespace trimming
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return undefined;
  return safeScalar(value, maxAccountLabelLength);
}

// normalize one api key without assuming provider prefixes
export function normalizeApiKey(value: unknown): string | undefined {
  // require one string input
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  // reject empty, long, whitespace-bearing, or control-bearing keys
  if (!normalized || normalized.length > maxApiKeyLength || /[\s\u0000-\u001f\u007f]/u.test(normalized)) return undefined;
  return normalized;
}

// read display identity from one Codex id token
function credentialIdentity(contents: Buffer): AccountIdentity | undefined {
  try {
    const auth = record(JSON.parse(contents.toString('utf8')) as unknown);
    const tokens = record(auth?.tokens);
    const idToken = firstString(tokens ?? {}, ['id_token', 'idToken']);
    // require one bounded jwt payload
    if (!idToken) return undefined;
    const payload = idToken.split('.')[1];
    // reject missing or oversized claims
    if (!payload || payload.length > 65_536) return undefined;
    const claims = record(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown);
    // require decoded claims
    if (!claims) return undefined;
    const provider = record(claims['https://api.openai.com/auth']);
    const identity: AccountIdentity = {};
    const email = safeScalar(claims.email, 254);
    // retain only verified-looking email claims
    if (email?.includes('@') && claims.email_verified !== false) identity.email = email;
    const planType = safeScalar(provider?.chatgpt_plan_type, 64);
    // retain only protocol-style plan claims
    if (planType && /^[a-z0-9_]+$/u.test(planType)) identity.planType = planType;
    return Object.keys(identity).length > 0 ? identity : undefined;
  } catch {
    return undefined;
  }
}

// normalize account identity responses
function accountIdentity(response: unknown): AccountIdentity | undefined {
  const envelope = record(response);
  const account = record(envelope?.account);
  // require an authenticated account shape
  if (!account || typeof account.type !== 'string') return undefined;
  const identity: AccountIdentity = {};
  // include only plausible email addresses
  const email = safeScalar(account.email, 254);
  // discard malformed email fields
  if (email?.includes('@')) identity.email = email;
  const planType = safeScalar(account.planType, 64);
  // restrict plan values to protocol-style identifiers
  if (planType && /^[a-z0-9_]+$/u.test(planType)) identity.planType = planType;
  return identity;
}

// normalize one rate-limit window
function rateLimitWindow(value: unknown): AccountRateLimitWindow | undefined {
  const window = record(value);
  // require a finite percentage
  if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)
    || window.usedPercent < 0 || window.usedPercent > 100) return undefined;
  const duration = window.windowDurationMins;
  const reset = window.resetsAt;
  // validate nullable duration
  if (duration !== null && (typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration < 0)) return undefined;
  // validate nullable reset timestamp
  if (reset !== null && (typeof reset !== 'number' || !Number.isSafeInteger(reset) || reset < 0)) return undefined;
  return { usedPercent: window.usedPercent, windowDurationMins: duration, resetsAt: reset };
}

// normalize a non-negative count
function availableCount(value: unknown): number | undefined {
  // accept safe integer json numbers
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  // accept serialized protocol integers
  if (typeof value === 'string' && /^\d{1,15}$/u.test(value)) {
    const parsed = Number(value);
    // keep only safe integers
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return undefined;
}

// validate one reset-credit provider outcome
function accountResetOutcome(value: unknown): AccountResetOutcome | undefined {
  // accept only documented protocol values
  if (value === 'reset' || value === 'nothingToReset' || value === 'noCredit' || value === 'alreadyRedeemed') return value;
  return undefined;
}

// normalize rate-limit responses
function accountLimits(response: unknown): { limits?: AccountLimits; planType?: string } {
  const envelope = record(response);
  const snapshot = record(envelope?.rateLimits);
  // omit malformed limit envelopes
  if (!envelope || !snapshot) return {};
  const limits: AccountLimits = {};
  const primary = rateLimitWindow(snapshot.primary);
  const secondary = rateLimitWindow(snapshot.secondary);
  // include valid primary windows
  if (primary) limits.primary = primary;
  // include valid secondary windows
  if (secondary) limits.secondary = secondary;
  const resetCredits = record(envelope.rateLimitResetCredits);
  const count = availableCount(resetCredits?.availableCount);
  // include available reset credits
  if (count !== undefined) limits.rateLimitResetCredits = { availableCount: count };
  const planType = safeScalar(snapshot.planType, 64);
  const validPlanType = planType && /^[a-z0-9_]+$/u.test(planType) ? planType : undefined;
  return { ...(Object.keys(limits).length > 0 ? { limits } : {}), ...(validPlanType ? { planType: validPlanType } : {}) };
}

// enforce one operation deadline
async function withDeadline<T>(task: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new AccountTimeoutError('Account operation timed out'));
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    // clear completed deadlines
    if (timer) clearTimeout(timer);
  }
}

// resolve the configured codex home
function defaultCodexHome(): string {
  return process.env.CODEX_HOME ?? join(process.env.HOME ?? homedir(), '.codex');
}

// constrain configurable operation deadlines
function boundedTimeout(value: number | undefined, fallback: number, maximum: number): number {
  // use defaults for invalid values
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(Math.floor(value), maximum);
}

export class CodexAccountService {
  readonly codexHome: string;
  readonly accountsDirectory: string;
  private readonly activeAuthFile: string;
  private readonly accountOrderFile: string;
  private readonly accountSequenceFile: string;
  private readonly queryTimeoutMs: number;
  private readonly loginTimeoutMs: number;
  private readonly createClient: CodexProtocolClientFactory;
  private readonly codexProgram?: string;
  private readonly injectedQuery?: AccountQuery;
  private readonly logoutKey = randomBytes(32);
  private readonly logins = new Map<string, LoginSession>();
  private mutationTail: Promise<void> = Promise.resolve();

  // configure account storage and protocol injection
  constructor(options: AccountServiceOptions = {}) {
    this.codexHome = options.codexHome ?? defaultCodexHome();
    this.accountsDirectory = join(this.codexHome, 'accounts');
    this.activeAuthFile = join(this.codexHome, 'auth.json');
    this.accountOrderFile = join(this.accountsDirectory, 'order.json');
    this.accountSequenceFile = join(this.accountsDirectory, 'sequence');
    this.queryTimeoutMs = boundedTimeout(options.queryTimeoutMs, defaultQueryTimeoutMs, 60_000);
    this.loginTimeoutMs = boundedTimeout(options.loginTimeoutMs, defaultLoginTimeoutMs, 24 * 60 * 60_000);
    this.createClient = options.createClient ?? createCodexProtocolClient;
    this.codexProgram = options.codexProgram;
    this.injectedQuery = options.queryAccount;
  }

  // list and query all configured accounts concurrently
  async listAccounts(): Promise<AccountSummary[]> {
    const [slots, activeContents] = await Promise.all([this.listCanonicalSlots(), this.readActiveContents()]);
    // query independent slots concurrently
    return await Promise.all(slots.map(slot => this.querySlot(slot, activeContents)));
  }

  // atomically select one configured account
  async switchAccount(id: string): Promise<AccountSummary> {
    // reject unsafe ids before path construction
    if (!safeAccountId.test(id)) throw new Error('Invalid account id');
    return await this.mutate(async () => {
      const authFile = join(this.accountsDirectory, `${id}.auth.json`);
      let parsed: ParsedAuth;
      try {
        parsed = parseAuth(await readRegularFile(authFile, maxAuthFileBytes));
      } catch {
        throw new Error('Account not found');
      }
      const label = await this.readLabel(id);
      await atomicWrite(this.activeAuthFile, parsed.contents);
      return { id, label, active: true, logoutVersion: this.logoutVersion(id, parsed.fingerprint, true), ...(parsed.mode === 'apikey' ? { authMode: 'apikey' as const } : {}) };
    });
  }

  // persist one label without changing account credentials
  async renameAccount(id: string, label: unknown): Promise<AccountSummary> {
    // reject unsafe ids before path construction
    if (!safeAccountId.test(id)) throw new Error('Invalid account id');
    const normalized = normalizeAccountLabel(label);
    // reject empty, control-bearing, and oversized labels
    if (normalized === undefined) throw new Error('Invalid account label');
    // serialize label writes with account persistence
    return await this.mutate(async () => {
      const authFile = join(this.accountsDirectory, `${id}.auth.json`);
      let contents: Buffer;
      try {
        contents = await readRegularFile(authFile, maxAuthFileBytes);
      } catch (error) {
        // hide missing and unsafe slots but preserve storage failures
        if (hasFileErrorCode(error, 'ENOENT') || hasFileErrorCode(error, 'ELOOP') || error instanceof InvalidAccountFileError) throw new Error('Account not found');
        throw error;
      }
      let parsed: ParsedAuth | undefined;
      try {
        parsed = parseAuth(contents);
      } catch { /* broken regular slots remain renameable */ }
      const activeContents = await this.readActiveContents();
      let activeAuth: ParsedAuth | undefined;
      try {
        activeAuth = activeContents === undefined ? undefined : parseAuth(activeContents);
      } catch { /* invalid active credentials match only identical invalid contents */ }
      const active = parsed === undefined
        ? activeContents !== undefined && digest(contents) === digest(activeContents)
        : parsed.fingerprint === activeAuth?.fingerprint;
      await atomicWrite(join(this.accountsDirectory, `${id}.label`), normalized);
      return {
        id,
        label: normalized,
        active,
        logoutVersion: this.logoutVersion(id, parsed?.fingerprint ?? `invalid:${digest(contents)}`, active),
        ...(parsed?.mode === 'apikey' ? { authMode: 'apikey' as const } : {})
      };
    });
  }

  // persist one adjacent move against the authoritative canonical rows
  async moveAccount(raw: unknown, beforeWrite?: () => void): Promise<string[]> {
    const command = this.parseMove(raw);
    return await this.mutate(async () => {
      let storeIdentity: StoreIdentity;
      try {
        storeIdentity = await this.accountStoreIdentity();
      } catch (error) {
        // an absent store has no canonical row or expected neighbor
        if (hasFileErrorCode(error, 'ENOENT')) throw new AccountConflictError('Account order changed');
        throw error;
      }
      const slots = await this.listCanonicalSlots();
      const ids = slots.map(slot => slot.id);
      const index = ids.indexOf(command.id);
      const expectedNeighbor = index + (command.direction === 'up' ? -1 : 1);
      // reject removed, hidden, or no-longer-adjacent rows
      if (index < 0 || expectedNeighbor < 0 || expectedNeighbor >= ids.length || ids[expectedNeighbor] !== command.neighborId) throw new AccountConflictError('Account order changed');
      await this.assertAccountStoreIdentity(storeIdentity);
      beforeWrite?.();
      [ids[index], ids[expectedNeighbor]] = [ids[expectedNeighbor]!, ids[index]!];
      await durableMetadataWrite(this.accountOrderFile, `${JSON.stringify(ids)}\n`);
      return ids;
    });
  }

  // remove one locally saved account without contacting the credential provider
  async removeAccount(id: string, logoutVersion: string, guards: AccountMutationGuards = {}): Promise<void> {
    // reject unsafe ids before path construction
    if (!safeAccountId.test(id)) throw new Error('Invalid account id');
    if (!/^[a-f0-9]{64}$/u.test(logoutVersion)) throw new AccountConflictError('Account changed');
    await this.mutate(async () => {
      let storeIdentity: StoreIdentity;
      try {
        storeIdentity = await this.accountStoreIdentity();
      } catch (error) {
        // retain the established missing-account response for an absent store
        if (hasFileErrorCode(error, 'ENOENT')) throw new Error('Account not found');
        throw error;
      }
      const authFile = join(this.accountsDirectory, `${id}.auth.json`);
      let contents: Buffer;
      try {
        contents = await readRegularFile(authFile, maxAuthFileBytes);
      } catch (error) {
        // reject absent, linked, and non-regular slots without mutating their paths
        if (hasFileErrorCode(error, 'ENOENT') || hasFileErrorCode(error, 'ELOOP') || error instanceof InvalidAccountFileError) throw new Error('Account not found');
        throw error;
      }
      let removedAuth: ParsedAuth | undefined;
      try {
        removedAuth = parseAuth(contents);
      } catch { /* invalid regular slots remain locally removable */ }
      const activeContents = await this.readOptionalManagedFile(this.activeAuthFile);
      const targetIdentity = removedAuth?.fingerprint ?? `invalid:${digest(contents)}`;
      const activeIdentity = activeContents === undefined ? undefined : this.logoutIdentity(activeContents);
      const removesActive = targetIdentity === activeIdentity;
      // require the exact identity and active impact shown in the confirmation dialog
      if (!this.matchesLogoutVersion(logoutVersion, id, targetIdentity, removesActive)) throw new AccountConflictError('Account changed');
      const matchingIds = [id];
      // discover other regular saved copies of the same reliable credential identity
      if (removedAuth !== undefined) {
        const entries = await readDirectory(this.accountsDirectory);
        // inspect only independently owned regular slot files
        for (const entry of entries) {
          // skip the target, links, directories, unrelated files, and unsafe ids
          if (!entry.isFile() || !entry.name.endsWith('.auth.json')) continue;
          const candidateId = entry.name.slice(0, -'.auth.json'.length);
          // keep only safe non-target ids
          if (candidateId === id || !safeAccountId.test(candidateId)) continue;
          const candidateContents = await readRegularFile(join(this.accountsDirectory, entry.name), maxAuthFileBytes);
          let candidate: ParsedAuth | undefined;
          try {
            candidate = parseAuth(candidateContents);
          } catch { /* invalid non-target slots cannot match a verified identity */ }
          // delete every saved copy of the same verified provider identity
          if (candidate?.fingerprint === removedAuth.fingerprint) matchingIds.push(candidateId);
        }
      }
      let removedSequence = 0;
      // retain the largest conventional id removed with this credential identity
      for (const matchingId of matchingIds) {
        const match = /^account-(\d+)$/u.exec(matchingId);
        const sequence = match?.[1] === undefined ? 0 : Number(match[1]);
        // keep only safe conventional sequence numbers
        if (Number.isSafeInteger(sequence) && sequence > removedSequence) removedSequence = sequence;
      }
      const currentSequence = removedSequence > 0 ? await this.readAccountSequence() : 0;
      let releaseActiveRemoval: (() => void) | undefined;
      // acquire lifecycle coordination only when the managed active credential changes
      if (removesActive) releaseActiveRemoval = guards.beginActiveRemoval?.();
      try {
        let writingStarted = false;
        // recheck controller ownership exactly once at the first mutating operation
        const beginWrite = () => {
          // started writes retain their original transaction authority
          if (writingStarted) return;
          guards.beforeWrite?.();
          writingStarted = true;
        };
        const activeBeforeEffects = await this.readOptionalManagedFile(this.activeAuthFile);
        const activeBeforeIdentity = activeBeforeEffects === undefined ? undefined : this.logoutIdentity(activeBeforeEffects);
        // preserve the active impact accepted by the destructive confirmation
        if ((targetIdentity === activeBeforeIdentity) !== removesActive) throw new AccountConflictError('Account changed');
        await this.assertAccountStoreIdentity(storeIdentity);
        // persist the id high-water mark before deletion to prevent billing-map id reuse
        if (removedSequence > 0) {
          beginWrite();
          await durableMetadataWrite(this.accountSequenceFile, `${Math.max(removedSequence, currentSequence)}\n`);
        }
        const activeBeforeCopies = await this.readOptionalManagedFile(this.activeAuthFile);
        const activeBeforeCopyIdentity = activeBeforeCopies === undefined ? undefined : this.logoutIdentity(activeBeforeCopies);
        // avoid deleting saved copies after the confirmed active impact changes
        if ((targetIdentity === activeBeforeCopyIdentity) !== removesActive) throw new AccountConflictError('Account changed');
        const removedIds = new Set<string>();
        // remove matching duplicate slots first so a failure leaves the requested target retryable
        for (const matchingId of matchingIds.filter(candidateId => candidateId !== id)) {
          const matchingFile = join(this.accountsDirectory, `${matchingId}.auth.json`);
          let candidateContents: Buffer;
          try {
            candidateContents = await readRegularFile(matchingFile, maxAuthFileBytes);
          } catch (error) {
            // ignore copies that disappeared, but preserve operational read failures for retry
            if (!hasFileErrorCode(error, 'ENOENT')) throw error;
            continue;
          }
          let candidate: ParsedAuth;
          try {
            candidate = parseAuth(candidateContents);
          } catch {
            // preserve a duplicate concurrently changed to invalid or unrelated contents
            continue;
          }
          // preserve a duplicate concurrently changed to another identity
          if (candidate.fingerprint !== removedAuth?.fingerprint) continue;
          try {
            beginWrite();
            await rm(matchingFile);
            removedIds.add(matchingId);
          } catch (error) {
            // ignore copies that disappeared, but preserve operational deletion failures for retry
            if (!hasFileErrorCode(error, 'ENOENT')) throw error;
          }
        }
        // persist duplicate removals before risking the requested retry target
        if (removedIds.size > 0) await syncDirectory(this.accountsDirectory);
        if (removesActive) {
          let activeNow: Buffer;
          try {
            activeNow = await readRegularFile(this.activeAuthFile, maxAuthFileBytes);
          } catch (error) {
            // disappearance changes the confirmed active impact
            if (hasFileErrorCode(error, 'ENOENT')) throw new AccountConflictError('Account changed');
            throw error;
          }
          // preserve a newer selection written by a native Codex process
          if (this.logoutIdentity(activeNow) !== targetIdentity) throw new AccountConflictError('Account changed');
          // an uncoordinated native writer can still replace this path after revalidation
          beginWrite();
          await rm(this.activeAuthFile);
          guards.onActiveChanged?.();
        } else {
          const activeNow = await this.readOptionalManagedFile(this.activeAuthFile);
          // preserve a slot that became active after the original confirmation
          if (activeNow !== undefined && this.logoutIdentity(activeNow) === targetIdentity) throw new AccountConflictError('Account changed');
        }
        // also durably complete an active unlink left unsynced by an earlier attempt
        await syncDirectory(this.codexHome);
        const finalTarget = await readRegularFile(authFile, maxAuthFileBytes);
        // revalidate immediately before unlinking to narrow the external replacement race
        if (this.logoutIdentity(finalTarget) !== targetIdentity) throw new AccountConflictError('Account changed');
        // delete the requested slot last so all reported failures remain retryable
        beginWrite();
        await rm(authFile);
        await syncDirectory(this.accountsDirectory);
        removedIds.add(id);
        // optional labels and order metadata must not turn a completed credential deletion into a failure
        await Promise.all([...removedIds].map(matchingId => rm(join(this.accountsDirectory, `${matchingId}.label`), { force: true }).catch(() => undefined)));
        const order = (await this.readAccountOrder()).filter(orderedId => !removedIds.has(orderedId));
        await durableMetadataWrite(this.accountOrderFile, `${JSON.stringify(order)}\n`).catch(() => undefined);
      } finally {
        releaseActiveRemoval?.();
      }
    });
  }

  // save one api key through an isolated codex login
  async addApiKeyAccount(apiKey: string): Promise<AccountSummary> {
    const normalized = normalizeApiKey(apiKey);
    // reject invalid keys before starting a credential process
    if (normalized === undefined) throw new Error('Invalid API key');
    const expectedFingerprint = digest(JSON.stringify(['apikey', 'api-key', digest(normalized)]));
    const tempHome = await mkdtemp(join(tmpdir(), 'rac-codex-api-key-'));
    let client: CodexProtocolClient | undefined;
    try {
      client = await withDeadline(this.createClient(tempHome, { command: this.codexProgram }), this.queryTimeoutMs);
      await withDeadline(initializeCodexProtocol(client), this.queryTimeoutMs, () => void client?.close());
      const response = record(await withDeadline(
        client.request('account/login/start', { type: 'apiKey', apiKey: normalized }),
        this.queryTimeoutMs,
        () => void client?.close()
      ));
      // require the synchronous api-key login result
      if (response?.type !== 'apiKey') throw new Error('Invalid API key login response');
      const parsed = await this.readCompletedAuth(tempHome);
      // require codex to persist the requested credential mode
      if (parsed.mode !== 'apikey' || parsed.fingerprint !== expectedFingerprint) throw new Error('Invalid API key credentials');
      return await this.persistAddedAccount(parsed, {});
    } catch {
      throw new Error('Unable to add API key account');
    } finally {
      await client?.close().catch(() => undefined);
      await rm(tempHome, { recursive: true, force: true });
    }
  }

  // redeem one provider reset credit for a configured account
  async consumeRateLimitReset(id: string): Promise<AccountResetResult> {
    // reject unsafe ids before path construction
    if (!safeAccountId.test(id)) throw new Error('Invalid account id');
    return await this.mutate(async () => {
      const authFile = join(this.accountsDirectory, `${id}.auth.json`);
      let parsed: ParsedAuth;
      try {
        parsed = parseAuth(await readRegularFile(authFile, maxAuthFileBytes));
      } catch {
        throw new Error('Account not found');
      }
      // reject chatgpt-only reset operations before provider startup
      if (parsed.mode === 'apikey') throw new UnsupportedAccountOperationError('API key accounts do not support ChatGPT resets');
      const label = await this.readLabel(id);
      const activeAuth = await this.readActiveAuth();
      const active = parsed.fingerprint === activeAuth?.fingerprint;
      const queryAuth = active && activeAuth !== undefined ? activeAuth : parsed;
      const slot = { id, authFile, label };
      const tempHome = await mkdtemp(join(tmpdir(), 'rac-codex-reset-'));
      const tempAuthFile = join(tempHome, 'auth.json');
      let client: CodexProtocolClient | undefined;
      try {
        await writeFile(tempAuthFile, queryAuth.contents, { mode: 0o600 });
        client = await withDeadline(this.createClient(tempHome, { command: this.codexProgram }), this.queryTimeoutMs);
        await withDeadline(initializeCodexProtocol(client), this.queryTimeoutMs, () => void client?.close());
        const response = record(await withDeadline(
          client.request('account/rateLimitResetCredit/consume', { idempotencyKey: randomUUID() }),
          this.queryTimeoutMs,
          () => void client?.close()
        ));
        const outcome = accountResetOutcome(response?.outcome);
        // require one documented provider outcome
        if (outcome === undefined) throw new Error('Invalid reset response');
        try {
          const account = await withDeadline(client.request('account/read', { refreshToken: !active }), this.queryTimeoutMs, () => void client?.close());
          const rateLimits = await withDeadline(client.request('account/rateLimits/read'), this.queryTimeoutMs, () => void client?.close());
          const identity = accountIdentity(account);
          // return the reset even when the refreshed identity is unavailable
          if (!identity) return { outcome };
          const limits = accountLimits(rateLimits);
          return {
            outcome,
            account: {
              id,
              label,
              active,
              ...identity,
              ...limits,
              ...(identity.planType ? { planType: identity.planType } : {})
            }
          };
        } catch {
          return { outcome };
        }
      } finally {
        await client?.close().catch(() => undefined);
        try {
          // retain any provider credential refresh before removing isolation
          await this.persistRefreshLocked(slot, parsed, queryAuth, tempAuthFile);
        } catch (error) {
          console.error('[accounts] reset credential persistence failed:', error instanceof Error ? error.message : 'unknown error');
          throw new Error('Unable to save refreshed account credentials');
        } finally {
          await rm(tempHome, { recursive: true, force: true });
        }
      }
    });
  }

  // begin an isolated device-code login
  async startAddAccount(repairAccountId?: string, onActiveChanged?: () => void): Promise<StartAddAccountResult> {
    const repair = repairAccountId === undefined ? undefined : await this.prepareRepairTarget(repairAccountId);
    const tempHome = await mkdtemp(join(tmpdir(), 'rac-codex-login-'));
    await mkdir(tempHome, { recursive: true, mode: 0o700 });
    let client: CodexProtocolClient | undefined;
    try {
      client = await withDeadline(this.createClient(tempHome, { command: this.codexProgram }), this.queryTimeoutMs);
      await withDeadline(initializeCodexProtocol(client), this.queryTimeoutMs, () => void client?.close());
      let session: LoginSession | undefined;
      let earlyCompletion: CodexProtocolNotification | undefined;
      // capture completion before and after session registration
      const unsubscribe = client.onNotification(notification => {
        // ignore unrelated notifications
        if (notification.method !== 'account/login/completed') return;
        // buffer notifications received before the login response
        if (!session) {
          earlyCompletion = notification;
          return;
        }
        void this.handleLoginCompletion(session, notification);
      });
      const response = record(await withDeadline(
        client.request('account/login/start', { type: 'chatgptDeviceCode' }),
        this.queryTimeoutMs,
        () => void client?.close()
      ));
      const loginId = safeScalar(response?.loginId, 200);
      const verificationUrl = safeVerificationUrl(response?.verificationUrl);
      const userCode = safeScalar(response?.userCode, 64);
      // require the expected device-code response
      if (response?.type !== 'chatgptDeviceCode' || !loginId || !verificationUrl || !userCode) {
        unsubscribe();
        throw new Error('Codex returned an invalid login response');
      }
      // reject duplicate protocol login ids
      if (this.logins.has(loginId)) {
        unsubscribe();
        throw new Error('Codex returned a duplicate login id');
      }
      const registeredSession: LoginSession = {
        loginId,
        tempHome,
        ...(repair === undefined ? {} : { repair }),
        ...(onActiveChanged === undefined ? {} : { onActiveChanged }),
        client,
        unsubscribe,
        finalized: false,
        state: { status: 'pending' }
      };
      session = registeredSession;
      this.logins.set(loginId, registeredSession);
      // expire abandoned login sessions
      registeredSession.expiry = setTimeout(() => void this.expireLogin(registeredSession), this.loginTimeoutMs);
      registeredSession.expiry.unref();
      // process buffered completion events
      if (earlyCompletion) void this.handleLoginCompletion(registeredSession, earlyCompletion);
      return { loginId, verificationUrl, userCode };
    } catch (error) {
      await client?.close().catch(() => undefined);
      await rm(tempHome, { recursive: true, force: true });
      throw error;
    }
  }

  // read one login result without exposing credentials
  async status(loginId: string): Promise<AddAccountStatus> {
    const session = this.logins.get(loginId);
    // report unknown login ids as failures
    if (!session) return { status: 'failed', error: 'Login session not found' };
    return session.state;
  }

  // cancel a pending device-code login
  async cancelAddAccount(loginId: string): Promise<boolean> {
    const session = this.logins.get(loginId);
    // reject missing or completed sessions
    if (!session || session.finalized) return false;
    session.finalized = true;
    session.state = { status: 'failed', error: 'Account login cancelled' };
    // cancel server-side polling best effort
    if (session.client) {
      await withDeadline(
        session.client.request('account/login/cancel', { loginId }),
        this.queryTimeoutMs,
        () => void session.client?.close()
      ).catch(() => undefined);
    }
    await this.cleanupLogin(session);
    this.retainLoginResult(session);
    return true;
  }

  // clean up all long-lived login processes
  async close(): Promise<void> {
    const sessions = [...this.logins.values()];
    // stop each pending process
    for (const session of sessions) {
      // preserve terminal results
      if (!session.finalized) {
        session.finalized = true;
        session.state = { status: 'failed', error: 'Account service stopped' };
      }
      await this.cleanupLogin(session);
    }
    this.logins.clear();
  }

  // discover canonical credential rows before applying presentation order
  private async listCanonicalSlots(): Promise<Slot[]> {
    const [entries, order] = await Promise.all([readDirectory(this.accountsDirectory), this.readAccountOrder()]);
    const slots: Slot[] = [];
    // inspect sorted directory entries
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      // accept regular auth files only
      if (!entry.isFile() || !entry.name.endsWith('.auth.json')) continue;
      const id = entry.name.slice(0, -'.auth.json'.length);
      // reject unsafe ids
      if (!safeAccountId.test(id)) continue;
      slots.push({ id, authFile: join(this.accountsDirectory, entry.name), label: await this.readLabel(id) });
    }
    const canonical: Slot[] = [];
    const fingerprints = new Set<string>();
    // retain the filename-first representative for each valid credential identity
    for (const slot of slots) {
      try {
        const fingerprint = parseAuth(await readRegularFile(slot.authFile, maxAuthFileBytes)).fingerprint;
        // hide later copies without letting presentation order change the representative
        if (fingerprints.has(fingerprint)) continue;
        fingerprints.add(fingerprint);
      } catch { /* retain each invalid regular slot as an independently repairable row */ }
      canonical.push(slot);
    }
    const rank = new Map(order.map((id, index) => [id, index]));
    // keep unlisted and newly discovered slots in deterministic filename order
    return canonical.sort((left, right) => (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER));
  }

  // parse one bounded adjacent-move command without filesystem access
  private parseMove(value: unknown): AccountMove {
    const move = record(value);
    // require only the documented scalar fields
    if (!move || Object.keys(move).sort().join(',') !== 'direction,id,neighborId'
      || typeof move.id !== 'string' || !safeAccountId.test(move.id)
      || typeof move.neighborId !== 'string' || !safeAccountId.test(move.neighborId)
      || move.id === move.neighborId || move.direction !== 'up' && move.direction !== 'down') throw new InvalidAccountOrderError('Invalid account order');
    return { id: move.id, neighborId: move.neighborId, direction: move.direction };
  }

  // sign the identity and active impact shown for destructive confirmation
  private logoutVersion(id: string, identity: string, removesActive: boolean): string {
    return createHmac('sha256', this.logoutKey).update(JSON.stringify([id, identity, removesActive])).digest('hex');
  }

  // derive the stable verified identity or protected invalid-content identity
  private logoutIdentity(contents: Buffer): string {
    try {
      return parseAuth(contents).fingerprint;
    } catch {
      return `invalid:${digest(contents)}`;
    }
  }

  // compare fixed-length versions without exposing credential identity material
  private matchesLogoutVersion(version: string, id: string, identity: string, removesActive: boolean): boolean {
    const expected = this.logoutVersion(id, identity, removesActive);
    return timingSafeEqual(Buffer.from(version, 'hex'), Buffer.from(expected, 'hex'));
  }

  // reject redirected or replaced account stores before destructive writes
  private async accountStoreIdentity(): Promise<StoreIdentity> {
    const metadata = await lstat(this.accountsDirectory, { bigint: true });
    // refuse an accounts child redirected outside the configured Codex home
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new InvalidAccountFileError('Invalid accounts directory');
    const [resolvedHome, resolvedAccounts] = await Promise.all([realpath(this.codexHome), realpath(this.accountsDirectory)]);
    // preserve bind-mounted configured homes while requiring their accounts child
    if (dirname(resolvedAccounts) !== resolvedHome) throw new InvalidAccountFileError('Invalid accounts directory');
    return { device: metadata.dev, inode: metadata.ino };
  }

  // ensure preflight and mutation still address the same directory object
  private async assertAccountStoreIdentity(expected: StoreIdentity): Promise<void> {
    const observed = await lstat(this.accountsDirectory, { bigint: true });
    // reject redirected, replaced, or non-directory stores
    if (observed.isSymbolicLink() || !observed.isDirectory() || observed.dev !== expected.device || observed.ino !== expected.inode) throw new AccountConflictError('Account store changed');
  }

  // read an optional managed file without masking inspection failures
  private async readOptionalManagedFile(path: string): Promise<Buffer | undefined> {
    try {
      return await readRegularFile(path, maxAuthFileBytes);
    } catch (error) {
      // absence is the only optional state
      if (hasFileErrorCode(error, 'ENOENT')) return undefined;
      throw error;
    }
  }

  // read a valid saved row order and ignore corrupt optional metadata
  private async readAccountOrder(): Promise<string[]> {
    try {
      const value = JSON.parse((await readRegularFile(this.accountOrderFile, maxOrderFileBytes)).toString('utf8')) as unknown;
      // require one bounded array
      if (!Array.isArray(value) || value.length > maxOrderedAccounts) return [];
      const ids: string[] = [];
      const unique = new Set<string>();
      // retain only safe unique ids from optional metadata
      for (const id of value) {
        // reject the entire corrupt order rather than partially reordering rows
        if (typeof id !== 'string' || !safeAccountId.test(id) || unique.has(id)) return [];
        unique.add(id);
        ids.push(id);
      }
      return ids;
    } catch {
      return [];
    }
  }

  // read the optional conventional account-id high-water mark
  private async readAccountSequence(): Promise<number> {
    let contents: Buffer;
    try {
      contents = await readRegularFile(this.accountSequenceFile, maxSequenceFileBytes);
    } catch (error) {
      // only a never-created sequence may start at zero
      if (hasFileErrorCode(error, 'ENOENT')) return 0;
      throw error;
    }
    const value = contents.toString('utf8').trim();
    // accept the full decimal range of non-negative JavaScript safe integers
    if (!/^\d{1,16}$/u.test(value)) throw new Error('Invalid account sequence');
    const sequence = Number(value);
    // fail closed instead of risking reuse after corrupt metadata
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('Invalid account sequence');
    return sequence;
  }

  // read a bounded optional label
  private async readLabel(id: string): Promise<string> {
    try {
      const label = safeScalar((await readRegularFile(join(this.accountsDirectory, `${id}.label`), maxLabelFileBytes)).toString('utf8'), 120);
      return label ?? id;
    } catch {
      return id;
    }
  }

  // read active credentials for identity and concurrency checks
  private async readActiveAuth(): Promise<ParsedAuth | undefined> {
    try {
      return parseAuth(await readRegularFile(this.activeAuthFile, maxAuthFileBytes));
    } catch {
      return undefined;
    }
  }

  // read active credential bytes for confirmation while preserving legacy list behavior
  private async readActiveContents(): Promise<Buffer | undefined> {
    try {
      return await readRegularFile(this.activeAuthFile, maxAuthFileBytes);
    } catch {
      return undefined;
    }
  }

  // read active credentials without masking storage failures
  private async readActiveAuthForRefresh(): Promise<ParsedAuth | undefined> {
    let contents: Buffer;
    try {
      contents = await readRegularFile(this.activeAuthFile, maxAuthFileBytes);
    } catch (error) {
      // tolerate only an absent active selection
      if (hasFileErrorCode(error, 'ENOENT')) return undefined;
      throw error;
    }
    try {
      return parseAuth(contents);
    } catch {
      return undefined;
    }
  }

  // snapshot one configured slot before a repair login
  private async prepareRepairTarget(id: string): Promise<RepairTarget> {
    // reject unsafe ids before path construction
    if (!safeAccountId.test(id)) throw new Error('Invalid account id');
    const authFile = join(this.accountsDirectory, `${id}.auth.json`);
    let contents: Buffer;
    try {
      contents = await readRegularFile(authFile, maxAuthFileBytes);
    } catch {
      throw new Error('Account not found');
    }
    let sourceAuth: ParsedAuth | undefined;
    try {
      sourceAuth = parseAuth(contents);
    } catch { /* invalid credentials remain repairable */ }
    // preserve api-key slots instead of replacing them through device auth
    if (sourceAuth?.mode === 'apikey') throw new UnsupportedAccountOperationError('API key accounts do not support ChatGPT login');
    return {
      id,
      authFile,
      sourceContentDigest: digest(contents),
      ...(sourceAuth === undefined ? {} : { sourceFingerprint: sourceAuth.fingerprint })
    };
  }

  // query one slot in a disposable codex home
  private async querySlot(slot: Slot, activeContents: Buffer | undefined): Promise<AccountSummary> {
    let contents: Buffer;
    try {
      contents = await readRegularFile(slot.authFile, maxAuthFileBytes);
    } catch {
      return { id: slot.id, label: slot.label, active: false, error: 'Invalid account credentials file' };
    }
    let parsed: ParsedAuth;
    try {
      parsed = parseAuth(contents);
    } catch {
      const active = activeContents !== undefined && digest(activeContents) === digest(contents);
      return { id: slot.id, label: slot.label, active, error: 'Invalid account credentials file', logoutVersion: this.logoutVersion(slot.id, `invalid:${digest(contents)}`, active) };
    }
    let activeAuth: ParsedAuth | undefined;
    try {
      activeAuth = activeContents === undefined ? undefined : parseAuth(activeContents);
    } catch { /* a valid slot never matches invalid active credentials */ }
    const active = parsed.fingerprint === activeAuth?.fingerprint;
    const summary: AccountSummary = {
      id: slot.id,
      label: slot.label,
      active,
      logoutVersion: this.logoutVersion(slot.id, parsed.fingerprint, active),
      ...(parsed.mode === 'apikey' ? { authMode: 'apikey' } : {})
    };
    const queryAuth = summary.active && activeAuth !== undefined ? activeAuth : parsed;
    const tempHome = await mkdtemp(join(tmpdir(), 'rac-codex-account-'));
    const tempAuthFile = join(tempHome, 'auth.json');
    const controller = new AbortController();
    let result: AccountSummary = summary;
    try {
      await writeFile(tempAuthFile, queryAuth.contents, { mode: 0o600 });
      const queryResult = await withDeadline(
        this.runQuery({ id: slot.id, active: summary.active, authMode: parsed.mode, codexHome: tempHome, authFile: tempAuthFile, signal: controller.signal }),
        this.queryTimeoutMs,
        () => controller.abort()
      );
      const identity = accountIdentity(queryResult.account);
      // report unauthenticated or malformed account responses
      if (!identity) {
        result = { ...summary, error: 'Account is not authenticated' };
      } else {
        const rateLimits = accountLimits(queryResult.rateLimits);
        result = {
          ...summary,
          ...identity,
          ...rateLimits,
          ...(identity.planType ? { planType: identity.planType } : {})
        };
      }
    } catch (error) {
      result = { ...summary, error: error instanceof AccountTimeoutError ? 'Account query timed out' : 'Account query failed' };
    } finally {
      controller.abort();
      try {
        // retain refreshes even when later account queries fail
        await this.persistRefresh(slot, parsed, queryAuth, tempAuthFile);
      } catch (error) {
        console.error('[accounts] query credential persistence failed:', error instanceof Error ? error.message : 'unknown error');
        result = { ...summary, error: 'Unable to save refreshed account credentials' };
      } finally {
        await rm(tempHome, { recursive: true, force: true });
      }
    }
    return result;
  }

  // execute an injected or real protocol query
  private async runQuery(context: AccountQueryContext): Promise<AccountQueryResult> {
    // use deterministic injected queries
    if (this.injectedQuery) return await this.injectedQuery(context);
    const client = await this.createClient(context.codexHome, { command: this.codexProgram });
    // terminate the child when the overall query aborts
    const abort = () => void client.close();
    context.signal.addEventListener('abort', abort, { once: true });
    try {
      // handle already-aborted contexts
      if (context.signal.aborted) throw new AccountTimeoutError('Account operation timed out');
      await initializeCodexProtocol(client);
      const account = await client.request('account/read', { refreshToken: !context.active });
      // api-key auth has no chatgpt rate-limit endpoint
      if (context.authMode === 'apikey') return { account, rateLimits: undefined };
      const rateLimits = await client.request('account/rateLimits/read');
      return { account, rateLimits };
    } finally {
      context.signal.removeEventListener('abort', abort);
      await client.close();
    }
  }

  // persist a valid refresh only when credential sources are unchanged
  private async persistRefresh(slot: Slot, slotAtStart: ParsedAuth, queryAuth: ParsedAuth, tempAuthFile: string): Promise<void> {
    await this.mutate(async () => this.persistRefreshLocked(slot, slotAtStart, queryAuth, tempAuthFile));
  }

  // persist a valid refresh while holding the mutation queue
  private async persistRefreshLocked(slot: Slot, slotAtStart: ParsedAuth, queryAuth: ParsedAuth, tempAuthFile: string): Promise<void> {
    let refreshedContents: Buffer;
    try {
      refreshedContents = await readRegularFile(tempAuthFile, maxAuthFileBytes);
    } catch (error) {
      // skip homes that did not write credentials
      if (hasFileErrorCode(error, 'ENOENT')) return;
      throw error;
    }
    let refreshed: ParsedAuth;
    try {
      refreshed = parseAuth(refreshedContents);
    } catch {
      return;
    }
    // reject identity-changing query results
    if (refreshed.fingerprint !== queryAuth.fingerprint) return;
    // skip fully unchanged sources
    if (refreshed.contentDigest === queryAuth.contentDigest && refreshed.contentDigest === slotAtStart.contentDigest) return;
    let currentContents: Buffer;
    try {
      currentContents = await readRegularFile(slot.authFile, maxAuthFileBytes);
    } catch (error) {
      // preserve external slot deletion as a concurrency no-op
      if (hasFileErrorCode(error, 'ENOENT')) return;
      throw error;
    }
    let current: ParsedAuth;
    try {
      current = parseAuth(currentContents);
    } catch {
      return;
    }
    // avoid overwriting concurrent slot changes
    if (current.contentDigest !== slotAtStart.contentDigest || current.fingerprint !== slotAtStart.fingerprint) return;
    const activeNow = await this.readActiveAuthForRefresh();
    // preserve concurrent refreshes of this identity
    if (activeNow?.fingerprint === queryAuth.fingerprint && activeNow.contentDigest !== queryAuth.contentDigest) return;
    // synchronize the configured slot with the live active snapshot
    if (current.contentDigest !== refreshed.contentDigest) await atomicWrite(slot.authFile, refreshed.contents);
    // carry refreshes through a concurrent switch to this exact source
    if (activeNow?.contentDigest === queryAuth.contentDigest && refreshed.contentDigest !== queryAuth.contentDigest) await atomicWrite(this.activeAuthFile, refreshed.contents);
  }

  // complete a matching login event exactly once
  private async handleLoginCompletion(session: LoginSession, notification: CodexProtocolNotification): Promise<void> {
    const params = record(notification.params);
    // ignore other login ids and malformed events
    if (params?.loginId !== session.loginId || typeof params.success !== 'boolean' || session.finalized) return;
    session.finalized = true;
    // record server-reported failures safely
    if (!params.success) {
      session.state = { status: 'failed', error: 'Account login failed' };
      await this.cleanupLogin(session);
      this.retainLoginResult(session);
      return;
    }
    try {
      const client = session.client;
      // require the live login client
      if (!client) throw new Error('Missing login client');
      const parsed = await this.readCompletedAuth(session.tempHome);
      const storedIdentity = credentialIdentity(parsed.contents);
      let identity = storedIdentity;
      try {
        const accountResponse = await withDeadline(
          client.request('account/read', { refreshToken: true }),
          this.queryTimeoutMs,
          () => void client.close()
        );
        identity = accountIdentity(accountResponse) ?? storedIdentity;
      } catch (error) {
        // require either provider or credential metadata
        if (identity === undefined) throw error;
      }
      // require a validated account identity
      if (!identity) throw new Error('Invalid account identity');
      let account: AccountSummary;
      let activeChanged = false;
      // only a repair can change the managed active credentials
      if (session.repair === undefined) {
        account = await this.persistAddedAccount(parsed, identity);
      } else {
        const repaired = await this.persistRepairedAccount(parsed, identity, session.repair, session.onActiveChanged);
        account = repaired.account;
        activeChanged = repaired.activeChanged;
      }
      session.state = { status: 'succeeded', account, ...(activeChanged ? { activeChanged: true as const } : {}) };
    } catch (error) {
      console.error('[accounts] device login persistence failed:', error instanceof Error ? error.message : 'unknown error');
      session.state = { status: 'failed', error: 'Unable to save account' };
    }
    await this.cleanupLogin(session);
    this.retainLoginResult(session);
  }

  // wait for codex to flush completed credentials
  private async readCompletedAuth(codexHome: string): Promise<ParsedAuth> {
    const authFile = join(codexHome, 'auth.json');
    const deadline = Date.now() + this.queryTimeoutMs;
    let lastError: unknown = new Error('Login credentials unavailable');
    // tolerate completion notifications that precede the atomic auth write
    while (Date.now() < deadline) {
      try {
        return parseAuth(await readRegularFile(authFile, maxAuthFileBytes));
      } catch (error) {
        lastError = error;
      }
      await new Promise<void>(resolve => setTimeout(resolve, loginAuthPollIntervalMs));
    }
    throw lastError;
  }

  // allocate and persist the next conventional account id
  private async persistAddedAccount(parsed: ParsedAuth, identity: AccountIdentity): Promise<AccountSummary> {
    return await this.mutate(async () => {
      const [entries, savedSequence] = await Promise.all([readDirectory(this.accountsDirectory), this.readAccountSequence()]);
      let highest = savedSequence;
      let existingId: string | undefined;
      let persistedLabel: string | undefined;
      // find the highest slot and any matching safe identity
      for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        // ignore unrelated and non-file entries
        if (!entry.isFile() || !entry.name.endsWith('.auth.json')) continue;
        const configuredId = entry.name.slice(0, -'.auth.json'.length);
        // ignore unsafe configured identifiers
        if (!safeAccountId.test(configuredId)) continue;
        const match = /^account-(\d+)\.auth\.json$/u.exec(entry.name);
        // track safe conventional sequence values
        if (match?.[1]) {
          const number = Number(match[1]);
          // retain the largest safe sequence
          if (Number.isSafeInteger(number) && number > highest) highest = number;
        }
        try {
          const existing = parseAuth(await readRegularFile(join(this.accountsDirectory, entry.name), maxAuthFileBytes));
          // reuse the first matching identity
          if (existingId === undefined && existing.fingerprint === parsed.fingerprint) existingId = configuredId;
        } catch { /* ignore invalid existing slots */ }
      }
      let id = existingId;
      // refresh a known identity in place
      if (id !== undefined) {
        persistedLabel = await this.readLabel(id);
        await atomicWrite(join(this.accountsDirectory, `${id}.auth.json`), parsed.contents);
      } else {
        await mkdir(this.accountsDirectory, { recursive: true, mode: 0o700 });
        let sequence = highest + 1;
        // allocate without replacing an external slot
        while (id === undefined) {
          // stop unsafe sequence overflow
          if (!Number.isSafeInteger(sequence)) throw new Error('Account slot limit reached');
          const candidate = `account-${sequence}`;
          const authFile = join(this.accountsDirectory, `${candidate}.auth.json`);
          const labelFile = join(this.accountsDirectory, `${candidate}.label`);
          const label = parsed.mode === 'apikey' ? `API key (${candidate})` : identity.email ?? candidate;
          try {
            // reserve every attempted id before credential creation so failed slots are never reused
            await durableMetadataWrite(this.accountSequenceFile, `${sequence}\n`);
            await writeFile(authFile, parsed.contents, { mode: 0o600, flag: 'wx' });
            try {
              await writeFile(labelFile, label, { mode: 0o600, flag: 'wx' });
              id = candidate;
              persistedLabel = label;
            } catch (error) {
              await rm(authFile, { force: true });
              // skip externally reserved labels
              if (hasFileErrorCode(error, 'EEXIST')) {
                sequence += 1;
                continue;
              }
              throw error;
            }
          } catch (error) {
            // skip externally reserved auth slots
            if (hasFileErrorCode(error, 'EEXIST')) {
              sequence += 1;
              continue;
            }
            throw error;
          }
        }
      }
      const persistedId = id;
      // require the completed allocation
      if (persistedId === undefined || persistedLabel === undefined) throw new Error('Unable to allocate account slot');
      const active = parsed.fingerprint === (await this.readActiveAuth())?.fingerprint;
      return { id: persistedId, label: persistedLabel, active, logoutVersion: this.logoutVersion(persistedId, parsed.fingerprint, active), ...(parsed.mode === 'apikey' ? { authMode: 'apikey' as const } : {}), ...identity };
    });
  }

  // replace one unchanged slot without changing the selected account
  private async persistRepairedAccount(
    parsed: ParsedAuth,
    identity: AccountIdentity,
    repair: RepairTarget,
    onActiveChanged?: () => void
  ): Promise<{ account: AccountSummary; activeChanged: boolean }> {
    return await this.mutate(async () => {
      const currentContents = await readRegularFile(repair.authFile, maxAuthFileBytes).catch(() => undefined);
      // preserve concurrent slot changes
      if (currentContents === undefined || digest(currentContents) !== repair.sourceContentDigest) throw new Error('Account changed during login');
      const activeContents = await readRegularFile(this.activeAuthFile, maxAuthFileBytes).catch(() => undefined);
      const activeAuth = await this.readActiveAuth();
      const activeByContents = activeContents !== undefined && digest(activeContents) === repair.sourceContentDigest;
      const activeByIdentity = repair.sourceFingerprint !== undefined && activeAuth?.fingerprint === repair.sourceFingerprint;
      const active = activeByContents || activeByIdentity;
      const activeChanged = active && (activeContents === undefined || digest(activeContents) !== parsed.contentDigest);
      await atomicWrite(repair.authFile, parsed.contents);
      // repair live credentials only when this slot is still selected
      if (activeChanged) {
        await atomicWrite(this.activeAuthFile, parsed.contents);
        onActiveChanged?.();
      }
      const label = await this.readLabel(repair.id);
      return {
        account: { id: repair.id, label, active, logoutVersion: this.logoutVersion(repair.id, parsed.fingerprint, active), ...identity },
        activeChanged
      };
    });
  }

  // expire an abandoned login session
  private async expireLogin(session: LoginSession): Promise<void> {
    // ignore already-completed sessions
    if (session.finalized) return;
    session.finalized = true;
    session.state = { status: 'failed', error: 'Account login expired' };
    // cancel server-side polling best effort
    if (session.client) {
      await withDeadline(
        session.client.request('account/login/cancel', { loginId: session.loginId }),
        this.queryTimeoutMs,
        () => void session.client?.close()
      ).catch(() => undefined);
    }
    await this.cleanupLogin(session);
    this.retainLoginResult(session);
  }

  // release one login process and temporary home
  private async cleanupLogin(session: LoginSession): Promise<void> {
    // clear the expiry timer
    if (session.expiry) clearTimeout(session.expiry);
    session.expiry = undefined;
    session.unsubscribe?.();
    session.unsubscribe = undefined;
    const client = session.client;
    session.client = undefined;
    // close the long-lived process
    if (client) await client.close().catch(() => undefined);
    const tempHome = session.tempHome;
    session.tempHome = '';
    // remove the isolated home once
    if (tempHome) await rm(tempHome, { recursive: true, force: true });
  }

  // retain terminal login status briefly
  private retainLoginResult(session: LoginSession): void {
    const timer = setTimeout(() => {
      // delete only the original session
      if (this.logins.get(session.loginId) === session) this.logins.delete(session.loginId);
    }, completedLoginRetentionMs);
    timer.unref();
  }

  // serialize credential mutations after prior failures
  private async mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation, operation);
    this.mutationTail = result.then(() => undefined, () => undefined);
    return await result;
  }
}

// accept bounded https verification urls
function safeVerificationUrl(value: unknown): string | undefined {
  const text = safeScalar(value, 2048);
  // reject missing urls
  if (!text) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
