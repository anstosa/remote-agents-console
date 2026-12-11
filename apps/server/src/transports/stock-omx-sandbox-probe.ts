import { isAbsolute } from 'node:path';
import { classifyStockOmxSandboxProbeOutput, CodexRpcRequestError, StockOmxSandboxProbeRpcError, type StockOmxSandboxProbeClassification, type StockOmxSandboxProbeRpcRefusal } from './codex.js';
import { isObject } from './structured.js';

const outputCap = 4_096;
const nativeTimeoutMs = 10_000;
const responseTimeoutMs = 15_000;

/** The closed diagnosis categories never retain native command output or error text. */
export type StockOmxSandboxProbeFailure =
  | 'already-requested' | 'owner-unavailable' | 'request-refused' | 'unsupported'
  | 'effective-policy-mismatch' | 'malformed-response' | 'process-exit' | 'output-mismatch' | 'timeout'
  | 'transport' | 'unexpected-notice' | 'unexpected-request' | 'qualification-incomplete';

export type { StockOmxSandboxProbeClassification, StockOmxSandboxProbeRpcRefusal } from './codex.js';

type StockOmxSandboxProbeObservation = Readonly<{
  exitCode: number;
  expectedOutput: boolean;
  classification: StockOmxSandboxProbeClassification;
}>;

export type StockOmxSandboxProbeResult = Readonly<{ effectiveSandbox?: 'danger-full-access' }> & (Readonly<{
  status: 'passed';
  category: 'exact-pwd';
} & StockOmxSandboxProbeObservation> | Readonly<{
  status: 'failed';
  category: StockOmxSandboxProbeFailure;
  rpcRefusal?: StockOmxSandboxProbeRpcRefusal;
} & Partial<StockOmxSandboxProbeObservation>>);

/** No caller-supplied path, command, permission policy or arbitrary RPC method is exposed. */
export type StockOmxSandboxProbeDriver = Readonly<{
  threadId: string;
  probe(): Promise<StockOmxSandboxProbeResult>;
}>;

export type StockOmxSandboxProbeController = Readonly<{
  driver: StockOmxSandboxProbeDriver;
  fail(category: StockOmxSandboxProbeFailure): void;
  finished(): boolean;
}>;

type Request = (method: string, params?: unknown) => Promise<unknown>;

// project the refusal into a content-free result
function refused(category: StockOmxSandboxProbeFailure): StockOmxSandboxProbeResult {
  return { status: 'failed', category };
}

// accept only the installed buffered command response shape with bounded exact fields
function observation(value: unknown, cwd: string): StockOmxSandboxProbeObservation | undefined {
  if (!isObject(value) || Object.keys(value).sort().join('\0') !== 'exitCode\0stderr\0stdout'
    || typeof value.exitCode !== 'number' || !Number.isInteger(value.exitCode) || value.exitCode < -2_147_483_648 || value.exitCode > 2_147_483_647
    || typeof value.stdout !== 'string' || typeof value.stderr !== 'string'
    || Buffer.byteLength(value.stdout) > outputCap || Buffer.byteLength(value.stderr) > outputCap) return undefined;
  return { exitCode: value.exitCode, expectedOutput: value.stdout === cwd + '\n' && value.stderr === '',
    classification: classifyStockOmxSandboxProbeOutput(value.stdout + '\n' + value.stderr) };
}

/** Build one fixture-only native probe after the independently committed owner is available. */
export function createStockOmxSandboxProbe(threadId: string, cwd: string, request: Request, eligible: () => boolean, expectedSandbox?: 'danger-full-access'): StockOmxSandboxProbeController {
  let requested = false;
  let effectiveSandbox: 'danger-full-access' | undefined;
  let terminal: StockOmxSandboxProbeResult | undefined;
  let interrupt!: (result: StockOmxSandboxProbeResult) => void;
  const interrupted = new Promise<StockOmxSandboxProbeResult>(resolve => { interrupt = resolve; });

  // keep the first result immutable while an incoming refusal races native completion
  const finish = (result: StockOmxSandboxProbeResult): StockOmxSandboxProbeResult => {
    terminal ??= effectiveSandbox === undefined ? result : { ...result, effectiveSandbox };
    interrupt(terminal);
    return terminal;
  };

  // preserve once-only native execution under the verified policy
  const probe = async (): Promise<StockOmxSandboxProbeResult> => {
    // repeated qualification attempts never issue another native effect
    if (requested) return refused('already-requested');
    requested = true;
    // a prior transport or notification refusal cannot be reopened
    if (terminal !== undefined) return terminal;
    // the supervisor may only drive the selected idle owner in its original workspace
    if (!eligible() || !isAbsolute(cwd) || cwd.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(cwd)) return finish(refused('owner-unavailable'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // read the effective startup policy independently before an explicit full-access command
      const execute = async (): Promise<StockOmxSandboxProbeResult> => {
        // legacy fixture tests retain inherited sandbox behavior only
        if (expectedSandbox === 'danger-full-access') {
          const value = await request('config/read', { cwd, includeLayers: false });
          // a late config response must never open execution after refusal
          if (terminal !== undefined) return terminal;
          // the readback must prove the exact unchanged selected owner
          if (!eligible()) return refused('owner-unavailable');
          // no inferred or configured-only permission evidence is sufficient
          if (!isObject(value) || !isObject(value.config) || value.config.sandbox_mode !== expectedSandbox) return refused('effective-policy-mismatch');
          effectiveSandbox = expectedSandbox;
        }
        // command/exec is independent of the thread and creates no conversation turn
        const value = await request('command/exec', { command: ['/usr/bin/pwd'], cwd, outputBytesCap: outputCap, timeoutMs: nativeTimeoutMs,
          ...(effectiveSandbox === undefined ? {} : { sandboxPolicy: { type: 'dangerFullAccess' } }) });

        // a changed selection cannot certify the native result
        if (!eligible()) return refused('owner-unavailable');
        const observed = observation(value, cwd);
        // malformed or oversized output cannot establish feasibility
        if (observed === undefined) return refused('malformed-response');
        // distinguish a native process failure from an unexpected successful output
        if (observed.exitCode !== 0) return { status: 'failed', category: 'process-exit', ...observed } as const;
        // the result must match the exact private workspace and contain no stderr
        if (!observed.expectedOutput) return { status: 'failed', category: 'output-mismatch', ...observed } as const;
        return { status: 'passed', category: 'exact-pwd', ...observed } as const;
      };
      const response = execute().catch(error => {
        // preserve only the transport's typed fixture refusal projection
        const category = error instanceof CodexRpcRequestError && error.code === -32601 ? 'unsupported' : 'request-refused';
        return error instanceof StockOmxSandboxProbeRpcError
          ? { status: 'failed', category, rpcRefusal: error.rpcRefusal } as const
          : refused(category);
      });
      // a lost native response cannot leave the machine qualification waiting or authorize replay
      const timeout = new Promise<StockOmxSandboxProbeResult>(resolve => { timer = setTimeout(() => resolve(refused('timeout')), responseTimeoutMs); });
      return finish(await Promise.race([response, interrupted, timeout]));
    } catch {
      return finish(refused('request-refused'));
    } finally {
      // retire only the local machine-response timer
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return {
    driver: { threadId, probe },
    fail: category => { finish(refused(category)); },
    finished: () => terminal !== undefined,
  };
}
