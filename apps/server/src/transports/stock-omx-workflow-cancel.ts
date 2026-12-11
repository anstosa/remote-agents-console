import { isAbsolute, normalize } from 'node:path';
import { CodexRpcRequestError } from './codex.js';
import { isObject } from './structured.js';

const outputCap = 4_096;
const nativeTimeoutMs = 10_000;
const responseTimeoutMs = 20_000;

export type StockOmxWorkflowCancelFailure =
  | 'already-requested' | 'owner-unavailable' | 'account-unavailable' | 'effective-policy-mismatch'
  | 'turn-mismatch' | 'malformed-response' | 'process-exit' | 'output-mismatch'
  | 'unsupported' | 'request-refused' | 'timeout' | 'transport' | 'qualification-incomplete';

export type StockOmxWorkflowCancelResult =
  | Readonly<{ status: 'passed'; category: 'exact-stock-cancel'; exitCode: 0 }>
  | Readonly<{ status: 'failed'; category: StockOmxWorkflowCancelFailure }>;

/** Only the exact already interrupted native turn can be selected by the private fixture. */
export type StockOmxWorkflowCancelDriver = Readonly<{
  threadId: string;
  cancel(expectedSettledTurnId: string, verifyFrozenState: () => Promise<boolean>): Promise<StockOmxWorkflowCancelResult>;
}>;

export type StockOmxWorkflowCancelController = Readonly<{
  driver: StockOmxWorkflowCancelDriver;
  fail(category: StockOmxWorkflowCancelFailure): void;
  finished(): boolean;
  passed(): boolean;
  running(): boolean;
}>;

type Request = (method: string, params?: unknown) => Promise<unknown>;

// accept only canonical absolute coordinates from the independently verified provider
function fixedPath(value: string): boolean {
  return isAbsolute(value) && normalize(value) === value && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

// project every refusal without retaining native response content
function refused(category: StockOmxWorkflowCancelFailure): StockOmxWorkflowCancelResult {
  return { status: 'failed', category };
}

// require the latest exact turn to be interrupted with no active thread work
function interruptedThread(value: unknown, threadId: string, cwd: string, turnId: string): boolean {
  const thread = isObject(value) && isObject(value.thread) ? value.thread : undefined;
  // reject missing status, changed workspace or any active flags
  if (thread === undefined || thread.id !== threadId || thread.cwd !== cwd || !isObject(thread.status)
      || thread.status.type !== 'idle' || (thread.status.activeFlags !== undefined
        && (!Array.isArray(thread.status.activeFlags) || thread.status.activeFlags.length !== 0))
      || !Array.isArray(thread.turns) || thread.turns.length === 0 || thread.turns.length > 2048) return false;
  const turns = thread.turns;
  // all preceding turns must be unique and terminal and the target must be the exact latest turn
  const ids = new Set<string>();
  return turns.every((turn, index) => {
    // a repeated turn id cannot describe an unambiguous retained history
    if (!isObject(turn) || typeof turn.id !== 'string' || turn.id.length === 0 || ids.has(turn.id)) return false;
    ids.add(turn.id);
    return index === turns.length - 1 ? turn.id === turnId && turn.status === 'interrupted'
      : turn.id !== turnId && ['completed', 'interrupted', 'failed'].includes(String(turn.status));
  });
}

// accept only the exact stock cancellation line and no unbounded or private native output
function commandResult(value: unknown): StockOmxWorkflowCancelResult {
  // reject partial, streamed or extra result fields
  if (!isObject(value) || Object.keys(value).sort().join('\0') !== 'exitCode\0stderr\0stdout'
      || typeof value.exitCode !== 'number' || !Number.isInteger(value.exitCode)
      || typeof value.stdout !== 'string' || typeof value.stderr !== 'string'
      || Buffer.byteLength(value.stdout) > outputCap || Buffer.byteLength(value.stderr) > outputCap) return refused('malformed-response');
  // one successful active interview cancellation is the only qualified output
  if (value.exitCode !== 0) return refused('process-exit');
  if (value.stdout !== 'Cancelled: deep-interview\n' || value.stderr !== '') return refused('output-mismatch');
  return { status: 'passed', category: 'exact-stock-cancel', exitCode: 0 };
}

/** Qualify one stock CLI cancellation from the already admitted, retained native owner. */
export function createStockOmxWorkflowCancel(
  threadId: string, cwd: string, executable: string, request: Request, eligible: () => boolean, verifyOwner: () => Promise<boolean>,
): StockOmxWorkflowCancelController {
  let requested = false;
  let active = false;
  let invalidated = false;
  let terminal: StockOmxWorkflowCancelResult | undefined;
  let interrupt!: (result: StockOmxWorkflowCancelResult) => void;
  const interrupted = new Promise<StockOmxWorkflowCancelResult>(resolve => { interrupt = resolve; });

  // an ambiguous or refused attempt must never authorize another command
  const finish = (result: StockOmxWorkflowCancelResult): StockOmxWorkflowCancelResult => {
    terminal ??= result;
    interrupt(terminal);
    return terminal;
  };

  // check both the client selection and independently retained process evidence
  const ownerAvailable = async (): Promise<boolean> => terminal === undefined && eligible() && await verifyOwner() && terminal === undefined && eligible();

  // expose only one bounded fixed operation and no caller-controlled command or policy
  const cancel = async (expectedSettledTurnId: string, verifyFrozenState: () => Promise<boolean>): Promise<StockOmxWorkflowCancelResult> => {
    // a duplicate request cannot replay an ambiguous native effect
    if (requested) return refused('already-requested');
    requested = true;
    // an invalid coordinate cannot enter the native transport
    if (terminal !== undefined) return terminal;
    if (!eligible() || !fixedPath(cwd) || !fixedPath(executable)) return finish(refused('owner-unavailable'));
    if (typeof expectedSettledTurnId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(expectedSettledTurnId)) return finish(refused('turn-mismatch'));
    active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // prove the existing authenticated account, effective policy and exact native turn before execution
      const execute = async (): Promise<StockOmxWorkflowCancelResult> => {
        if (!await ownerAvailable()) return refused('owner-unavailable');
        const account = await request('account/read', { refreshToken: false });
        // account contents never enter any persisted qualification result
        if (terminal !== undefined) return terminal;
        if (!eligible()) return refused('owner-unavailable');
        if (!isObject(account) || !isObject(account.account) || account.account.type !== 'chatgpt'
            || typeof account.requiresOpenaiAuth !== 'boolean') return refused('account-unavailable');
        const config = await request('config/read', { cwd, includeLayers: false });
        // no command is issued unless stock startup already independently uses this policy
        if (terminal !== undefined) return terminal;
        if (!eligible()) return refused('owner-unavailable');
        if (!isObject(config) || !isObject(config.config) || config.config.sandbox_mode !== 'danger-full-access') return refused('effective-policy-mismatch');
        if (!await ownerAvailable()) return refused('owner-unavailable');
        const before = await request('thread/read', { threadId, includeTurns: true });
        // require the final authoritative read to identify the previously interrupted turn
        if (terminal !== undefined) return terminal;
        if (!eligible()) return refused('owner-unavailable');
        if (!interruptedThread(before, threadId, cwd, expectedSettledTurnId)) return refused('turn-mismatch');
        // the private fixture must re-read its frozen workflow proof immediately before the command
        if (!await verifyFrozenState()) return refused('owner-unavailable');
        // cancellation or a changed live selection during that read cannot dispatch a late command
        if (terminal !== undefined) return terminal;
        if (!eligible()) return refused('owner-unavailable');
        const value = await request('command/exec', {
          command: [executable, 'cancel'], cwd, outputBytesCap: outputCap, timeoutMs: nativeTimeoutMs,
          sandboxPolicy: { type: 'dangerFullAccess' },
        });
        // never certify the effect on a different or no longer idle owner
        if (terminal !== undefined) return terminal;
        if (!await ownerAvailable()) return refused('owner-unavailable');
        const after = await request('thread/read', { threadId, includeTurns: true });
        if (terminal !== undefined) return terminal;
        if (!eligible()) return refused('owner-unavailable');
        if (!interruptedThread(after, threadId, cwd, expectedSettledTurnId)) return refused('turn-mismatch');
        return commandResult(value);
      };
      const response = execute().catch(error => refused(error instanceof CodexRpcRequestError && error.code === -32601 ? 'unsupported' : 'request-refused'));
      // a lost machine response ends local waiting without retrying the command
      const timeout = new Promise<StockOmxWorkflowCancelResult>(resolve => { timer = setTimeout(() => resolve(refused('timeout')), responseTimeoutMs); });
      return finish(await Promise.race([response, interrupted, timeout]));
    } finally {
      // leave ordinary owner operations available after this fixed qualification attempt terminates
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return { driver: { threadId, cancel }, fail: category => {
    // post-RPC evidence may still fail while the independent fixture post-proof runs
    invalidated = true;
    finish(refused(category));
  }, finished: () => terminal !== undefined, passed: () => !invalidated && terminal?.status === 'passed', running: () => active };
}
