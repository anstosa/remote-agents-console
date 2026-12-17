import { randomUUID } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { codexConductorPermissionProfile, type CodexConductorPolicy } from '../adapters/codex-conductor-policy.js';
import type { Place } from '../places/places.js';
import { CodexLineClient } from '../transports/codex.js';
import { isObject, type LineChannel } from '../transports/structured.js';

const maxCommandBytes = 32 * 1024;
const maxLineBytes = 16 * 1024;
const maxNativeChunkBytes = 72 * 1024;
const initializeTimeoutMs = 10_000;

export const codexCommandWatchRuntime = 'codex-conductor';
export type CodexCommandWatchRequest = Readonly<{ ownerAgentId: string; place: Readonly<Place>; watchId: string; command: string;
  predecessor?: CodexCommandWatchRetirement }>;
export type CodexCommandWatchBinding = Readonly<{
  ownerAgentId: string; ownerBirth: string; placeId: string; cwd: string;
  policyGeneration: string; watchId: string; watchBirth: string;
}>;
export type CodexCommandWatchLaunch = Readonly<{ binding: CodexCommandWatchBinding; policy: CodexConductorPolicy; command: string;
  predecessor?: CodexCommandWatchRetirement }>;
export type CodexCommandWatchOrigin = Readonly<{ holderGeneration: string; stdoutOrigin: string }>;
export type CodexCommandWatchAttempt = Readonly<{ binding: CodexCommandWatchBinding; origin?: CodexCommandWatchOrigin }>;
export type CodexCommandWatchOpened = Readonly<{ binding: CodexCommandWatchBinding; origin: CodexCommandWatchOrigin }>;
export type CodexCommandWatchRetirement = Readonly<{ kind: 'retired'; binding: CodexCommandWatchBinding; origin?: CodexCommandWatchOrigin; receiptId: string }>;
export type CodexCommandWatchStatus = Readonly<{ kind: 'unknown'; cleanup?: CodexCommandWatchRetirement } | { kind: 'active'; opened: CodexCommandWatchOpened }
  | { kind: 'exited'; opened: CodexCommandWatchOpened; status: number; outputEnd?: number; cleanup?: CodexCommandWatchRetirement }>
  | (CodexCommandWatchRetirement & Readonly<{ outputEnd?: number }>);
export type CodexCommandWatchReader = Readonly<{
  origin: CodexCommandWatchOrigin;
  from: number;
  channel: Pick<LineChannel, 'onLine' | 'onClose' | 'close'>;
}>;
export type CodexCommandWatchLauncher = Readonly<{
  /** independently verify a fresh Conductor owner and any predecessor's physical retirement */
  prepare(request: CodexCommandWatchRequest): Promise<Readonly<{
    ownerAgentId: string; ownerBirth: string; placeId: string; cwd: string; policyGeneration: string; policy: CodexConductorPolicy;
  }> | undefined>;
  /** open the durably reserved birth and return only content-free diagnostic coordinates */
  open(launch: CodexCommandWatchLaunch): Promise<CodexCommandWatchOpened | undefined>;
  /** stage a paused native birth without releasing command execution */
  stage?(launch: CodexCommandWatchLaunch, current?: () => boolean): Promise<CodexCommandWatchOpened | undefined>;
  /** release only a staged origin already committed by the root watch journal */
  start?(opened: CodexCommandWatchOpened, current?: () => boolean): Promise<boolean>;
}>;
export type CodexCommandWatchProvider = CodexCommandWatchLauncher & Readonly<{
  /** observe only by default; only the active arming path may resume a committed paused origin */
  status(attempt: CodexCommandWatchAttempt, resume?: () => boolean): Promise<CodexCommandWatchStatus>;
  /** independently open only a read-only stream for this exact stdout origin */
  connect(opened: CodexCommandWatchOpened, from: number): Promise<CodexCommandWatchReader | undefined>;
  /** observe an exact retirement after requesting it; unknown is not absence */
  retire(attempt: CodexCommandWatchAttempt): Promise<CodexCommandWatchRetirement | undefined>;
}>;
export type CodexCommandWatchWindows = Pick<CodexCommandWatchProvider, 'status' | 'connect' | 'retire'> & Readonly<{
  open(request: CodexCommandWatchRequest, reserve: (binding: CodexCommandWatchBinding) => Promise<boolean>,
    current: () => boolean, commit?: (opened: CodexCommandWatchOpened) => Promise<boolean>): Promise<CodexCommandWatchOpened | undefined>;
}>;

export type CodexCommandWatchNative = Readonly<{
  binding: CodexCommandWatchBinding;
  /** exact private configuration mount scheduled for this dedicated process */
  codexHome: string;
  /** dedicated app-server stdio without credentials, controller peers or command input */
  channel: LineChannel;
  /** the host lease retires this native process before making a replacement generation current */
  revoked: AbortSignal;
  /** atomically dispatch while this exact host owner, Place, policy, and birth are still current */
  admit(binding: CodexCommandWatchBinding, dispatch: () => void): void;
}>;

export type CodexCommandWatchResult = Readonly<{ kind: 'exited'; status: number } | { kind: 'unavailable' | 'revoked' }>;

// reject ambiguous or unbounded lease and path identities
function exactText(value: unknown, limit = 256): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= limit && !/[\x00-\x1f\x7f-\x9f\p{Cs}]/u.test(value);
}

// keep user shell source as one bounded argv element
function validCommand(command: string): boolean {
  return typeof command === 'string' && command.trim() !== '' && !/[\x00\p{Cs}]/u.test(command) && Buffer.byteLength(command) <= maxCommandBytes;
}

// validate paths without substituting a console path for a bridged Place
function validCwd(cwd: string): boolean {
  return exactText(cwd, 4096) && cwd !== '/' && !cwd.endsWith('/') && isAbsolute(cwd) && normalize(cwd) === cwd;
}

// check the bounded diagnostic schema without accepting extra metadata
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

// parse a selector for the trusted provider; stored fields grant no authority
function watchBinding(value: unknown): CodexCommandWatchBinding | undefined {
  if (!isObject(value) || !exactKeys(value, ['ownerAgentId', 'ownerBirth', 'placeId', 'cwd', 'policyGeneration', 'watchId', 'watchBirth'])
    || !exactText(value.ownerAgentId) || !exactText(value.ownerBirth) || !exactText(value.placeId, 8192) || !exactText(value.cwd, 4096)
    || !validCwd(value.cwd) || !exactText(value.policyGeneration) || !exactText(value.watchId) || !exactText(value.watchBirth)) return undefined;
  return Object.freeze({ ownerAgentId: value.ownerAgentId, ownerBirth: value.ownerBirth, placeId: value.placeId, cwd: value.cwd,
    policyGeneration: value.policyGeneration, watchId: value.watchId, watchBirth: value.watchBirth });
}

// retain only bounded non-secret holder and stdout incarnation labels
export function codexCommandWatchOrigin(value: unknown): CodexCommandWatchOrigin | undefined {
  if (!isObject(value) || !exactKeys(value, ['holderGeneration', 'stdoutOrigin']) || !exactText(value.holderGeneration) || !exactText(value.stdoutOrigin)) return undefined;
  return Object.freeze({ holderGeneration: value.holderGeneration, stdoutOrigin: value.stdoutOrigin });
}

// parse an exact attempted launch, even when the actual stdout origin remains unknown
export function codexCommandWatchAttempt(value: unknown): CodexCommandWatchAttempt | undefined {
  if (!isObject(value) || !exactKeys(value, ['binding'], ['origin'])) return undefined;
  const binding = watchBinding(value.binding);
  const origin = codexCommandWatchOrigin(value.origin);
  if (binding === undefined || value.origin !== undefined && origin === undefined) return undefined;
  return Object.freeze({ binding, ...(origin === undefined ? {} : { origin }) });
}

// match the independently returned origin to the exact requested birth and any previously retained origin
export function codexCommandWatchOpened(value: unknown, expected: CodexCommandWatchAttempt): CodexCommandWatchOpened | undefined {
  const parsed = codexCommandWatchAttempt(value);
  if (parsed?.origin === undefined || !isDeepStrictEqual(parsed.binding, expected.binding)
    || expected.origin !== undefined && !isDeepStrictEqual(parsed.origin, expected.origin)) return undefined;
  return Object.freeze({ binding: parsed.binding, origin: parsed.origin });
}

// preserve a typed exact retirement diagnostic without treating its serialized form as a receipt
export function codexCommandWatchRetirement(value: unknown, expected?: CodexCommandWatchAttempt): CodexCommandWatchRetirement | undefined {
  if (!isObject(value) || !exactKeys(value, ['kind', 'binding', 'receiptId'], ['origin']) || value.kind !== 'retired' || !exactText(value.receiptId)) return undefined;
  const parsed = codexCommandWatchAttempt({ binding: value.binding, ...(value.origin === undefined ? {} : { origin: value.origin }) });
  if (parsed === undefined || expected !== undefined && (!isDeepStrictEqual(parsed.binding, expected.binding)
    || expected.origin !== undefined && !isDeepStrictEqual(parsed.origin, expected.origin))) return undefined;
  return Object.freeze({ kind: 'retired', ...parsed, receiptId: value.receiptId });
}

// open one server-owned Watch birth without borrowing an ordinary agent launcher
export async function openCodexCommandWatch(launcher: CodexCommandWatchLauncher, supplied: CodexCommandWatchRequest,
  reserve: (binding: CodexCommandWatchBinding) => Promise<boolean>, current: () => boolean,
  commit?: (opened: CodexCommandWatchOpened) => Promise<boolean>): Promise<CodexCommandWatchOpened | undefined> {
  // a half-installed staged lifecycle cannot silently fall through to one-phase execution
  if ((launcher.stage === undefined) !== (launcher.start === undefined)
      || launcher.stage !== undefined && commit === undefined) return undefined;
  const predecessor = codexCommandWatchRetirement(supplied.predecessor);
  // reject an invalid predecessor before handing any position to the provider
  if (supplied.predecessor !== undefined && predecessor === undefined) return undefined;
  const request = Object.freeze({ ownerAgentId: supplied.ownerAgentId, watchId: supplied.watchId, command: supplied.command,
    place: Object.freeze({ ...supplied.place }), ...(predecessor === undefined ? {} : { predecessor }) });
  const cwd = request.place.hostPath ?? request.place.home;
  // resolve only a bounded server-selected owner and exact Place
  if (!exactText(request.ownerAgentId) || !exactText(request.watchId) || !exactText(request.place.id, 8192) || !validCwd(cwd) || !validCommand(request.command)) return undefined;
  // a retirement diagnostic cannot be moved to another owner or place
  if (predecessor !== undefined && (predecessor.binding.ownerAgentId !== request.ownerAgentId
    || predecessor.binding.watchId !== request.watchId || predecessor.binding.placeId !== request.place.id || predecessor.binding.cwd !== cwd)) return undefined;
  const owner = await launcher.prepare(request);
  // never substitute the same Place or a same-kind Agent for the selected owner birth
  if (owner === undefined || owner.ownerAgentId !== request.ownerAgentId || owner.placeId !== request.place.id || owner.cwd !== cwd
    || !exactText(owner.ownerBirth) || !exactText(owner.policyGeneration) || owner.policy.name !== codexConductorPermissionProfile) return undefined;
  const binding = Object.freeze({ ownerAgentId: request.ownerAgentId, ownerBirth: owner.ownerBirth, placeId: request.place.id, cwd,
    policyGeneration: owner.policyGeneration, watchId: request.watchId, watchBirth: randomUUID() });
  const launch = Object.freeze({ binding, policy: owner.policy, command: request.command, ...(predecessor === undefined ? {} : { predecessor }) });
  // durable reservation is mandatory before the provider may stage or launch the sidecar
  if (await reserve(binding) !== true || current() !== true) return undefined;
  const opened = await (launcher.stage === undefined ? launcher.open(launch) : launcher.stage(launch, current));
  // a wrong receipt is uncertain, not a safe invitation to run the Watch again
  if (opened === undefined) return undefined;
  const verified = codexCommandWatchOpened(opened, { binding });
  // a previously retired stdout origin must never be used for a fresh birth
  if (verified === undefined || predecessor?.origin !== undefined && (verified.origin.stdoutOrigin === predecessor.origin.stdoutOrigin
    || verified.origin.holderGeneration === predecessor.origin.holderGeneration)) throw new Error('Codex Watch holder identity unavailable');
  // the root journal must own the real stdout origin before the command can be released
  if (launcher.start !== undefined && (current() !== true || await commit!(verified) !== true || current() !== true
      || await launcher.start(verified, current) !== true)) return undefined;
  return verified;
}

// decode bounded standard base64 without silent Node decoding repairs
function decodeBytes(value: unknown): Buffer | undefined {
  // limit the encoded frame before allocating its decoded bytes
  if (typeof value !== 'string' || value.length > Math.ceil(maxNativeChunkBytes / 3) * 4 || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/u.test(value)) return undefined;
  const decoded = Buffer.from(value, 'base64');
  return decoded.length <= maxNativeChunkBytes && decoded.toString('base64') === value ? decoded : undefined;
}

// run one argv-safe command through the dedicated named-policy native sandbox
export async function runCodexCommandWatch(launch: CodexCommandWatchLaunch, native: CodexCommandWatchNative, emit: (line: string) => void): Promise<CodexCommandWatchResult> {
  const { policy, command } = launch;
  const binding = Object.freeze({ ...launch.binding });
  // same-named policy is not enough to adopt a different Watch birth or owner
  if (native.revoked.aborted || !isDeepStrictEqual(binding, native.binding) || !validCwd(binding.cwd) || !validCwd(native.codexHome) || !validCommand(command)
    || !exactText(binding.ownerAgentId) || !exactText(binding.ownerBirth) || !exactText(binding.placeId, 8192) || !exactText(binding.policyGeneration)
    || !exactText(binding.watchId) || !exactText(binding.watchBirth) || policy.name !== codexConductorPermissionProfile) {
    native.channel.close();
    return { kind: native.revoked.aborted ? 'revoked' : 'unavailable' };
  }
  const processId = `rac-watch-${binding.watchBirth}`;
  const line = Buffer.alloc(maxLineBytes);
  let used = 0;
  let truncated = false;
  let dispatched = false;
  // emit at most one bounded data line per native newline
  const flush = () => {
    // a subscriber can synchronously retire the exact lease
    if (native.revoked.aborted) return;
    emit(truncated ? '[watch stdout line exceeded 16 KiB]' : line.toString('utf8', 0, used).replace(/\r$/u, ''));
    used = 0;
    truncated = false;
  };
  const client = new CodexLineClient(native.channel, {
    // a command Watch cannot approve, answer, or broker a native callback
    request() { throw new Error('unexpected native Watch callback'); },
    // only exact-origin stdout can acquire Watch replay positions
    notification(notice) {
      if (notice.method !== 'command/exec/outputDelta') return;
      const frame = notice.params;
      // single-use stdio cannot contain output from any other process
      if (!dispatched || native.revoked.aborted || !isObject(frame) || frame.processId !== processId || frame.capReached !== false
        || (frame.stream !== 'stdout' && frame.stream !== 'stderr')) throw new Error('invalid native Watch output frame');
      const bytes = decodeBytes(frame.deltaBase64);
      // malformed stderr is not treated as healthy stream either
      if (bytes === undefined) throw new Error('invalid native Watch output bytes');
      // stderr is not a Watch event and is never reflected in diagnostics
      if (frame.stream === 'stderr') return;
      // retain complete logical lines across frames without accumulating oversized text
      for (let offset = 0; offset < bytes.length;) {
        const newline = bytes.indexOf(10, offset);
        const end = newline === -1 ? bytes.length : newline;
        const available = Math.min(end - offset, maxLineBytes - used);
        bytes.copy(line, used, offset, offset + available);
        used += available;
        truncated ||= end - offset > available;
        // empty stdout lines still advance the read cursor
        if (newline !== -1) flush();
        offset = end + 1;
      }
    },
    // pending requests carry only generic transport failures
    failed() {}
  });
  // closing this exact origin cancels its native command without touching the owner app-server
  const retire = () => client.close();
  native.revoked.addEventListener('abort', retire, { once: true });
  const timeout = setTimeout(retire, initializeTimeoutMs);
  try {
    const initialized = await client.request('initialize', { clientInfo: { name: 'rac-codex-watch', version: '1' }, capabilities: { experimentalApi: true } });
    clearTimeout(timeout);
    // refuse an unknown native handshake before giving the transport any shell source
    if (!isObject(initialized) || initialized.platformOs !== 'linux' || initialized.platformFamily !== 'unix' || !exactText(initialized.userAgent, 4096)
      || initialized.codexHome !== native.codexHome) return { kind: 'unavailable' };
    client.notify('initialized');
    let response: Promise<unknown> | undefined;
    let admitting = true;
    try {
      native.admit(binding, () => {
        // an admission callback cannot defer, repeat, or dispatch after revocation
        if (!admitting || dispatched || native.revoked.aborted) return;
        dispatched = true;
        response = client.request('command/exec', {
          command: ['/bin/bash', '--noprofile', '--norc', '-c', command], cwd: binding.cwd, permissionProfile: codexConductorPermissionProfile, processId,
          streamStdoutStderr: true, disableOutputCap: true, disableTimeout: true
        });
        // observe rejection even when admission itself fails after writing
        void response.catch(() => undefined);
      });
    } finally { admitting = false; }
    // do not translate a refusal to exit status or retry with a legacy sandbox
    if (response === undefined) return { kind: native.revoked.aborted ? 'revoked' : 'unavailable' };
    const exited = await response;
    // close and retire without treating a stale completion as a fresh result
    if (native.revoked.aborted) return { kind: 'revoked' };
    // streamed bytes must not be repeated or injected in the terminal response
    if (!isObject(exited) || typeof exited.exitCode !== 'number' || !Number.isInteger(exited.exitCode) || exited.exitCode < -2147483648 || exited.exitCode > 2147483647
      || exited.stdout !== '' || exited.stderr !== '') return { kind: 'unavailable' };
    // emit a final unterminated stdout line only after a verified exit
    if (used > 0 || truncated) flush();
    return native.revoked.aborted ? { kind: 'revoked' } : { kind: 'exited', status: exited.exitCode };
  } catch {
    return { kind: native.revoked.aborted ? 'revoked' : 'unavailable' };
  } finally {
    clearTimeout(timeout);
    native.revoked.removeEventListener('abort', retire);
    retire();
  }
}
