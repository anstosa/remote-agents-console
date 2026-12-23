import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { hostHolderRuntime, type HostHolderRuntime } from '../adapters/host-runtime.js';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import { isObject } from './structured.js';
import {
  stockOmxActiveContainmentDigest,
  decodeStockOmxVerifiedProcessExitReceipt,
  verifyStockOmxRetainedOwnerEvidence,
  type StockOmxExitedOwnerExpectation,
  type StockOmxHostAttemptRetirementEvidence,
  type StockOmxOwnerHostBaseline,
  type StockOmxOwnerHostObservation,
  type StockOmxRetainedOwnerExpectation,
  type StockOmxRetainedOwnerObservation,
  type StockOmxVerifiedProcessExitReceipt,
} from './stock-omx-owner.js';
import type { StockOmxLaunchAttempt, StockOmxLaunchAttemptSnapshot } from './stock-omx-launch-attempt.js';
import type { StockOmxConversationRecord } from './stock-omx-conversation-store.js';
import { stockOmxPreparedPointerSelection } from './stock-omx-prepared-pointer.js';

const ownerModule = 'transports/stock-omx-owner.js';
const attemptModule = 'transports/stock-omx-launch-attempt.js';
const holderControlModule = 'transports/stock-omx-holder-control.js';
const preparedPointerModule = 'transports/stock-omx-prepared-pointer.js';
const conversationStoreModule = 'transports/stock-omx-conversation-store.js';
const hostCaptureModules = [ownerModule, attemptModule, holderControlModule, preparedPointerModule, conversationStoreModule] as const;
const maximumOutputBytes = 256 * 1024;

// the only inputs come from the already verified wrapper and native child inspection
export type StockOmxHostCaptureScope = Readonly<{
  stateRoot: string;
  workspace: string;
  wrapperPid: number;
  wrapperStartTime: string;
  childPid: number;
  childStartTime: string;
  containment?: Readonly<{
    launchAttempt: StockOmxLaunchAttempt;
    activeReceiptSha256: string;
  }>;
}>;

// quote one fixed host-runtime argument, never a caller shell command
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

// run the fixed read-only verifier in the same host namespace as the holder
export class StockOmxHostCapture {
  private readonly runtime: HostHolderRuntime;
  private readonly tmux: string;
  private readonly socket: string;

  // a container-local filesystem observation cannot establish the host owner
  constructor(private readonly environment: NodeJS.ProcessEnv = process.env) {
    const runtime = hostHolderRuntime(environment, undefined, hostCaptureModules);
    const directory = environment.RAC_HOST_TMUX_DIR;
    if (runtime === undefined || directory === undefined || !directory.startsWith('/')) throw new Error('Stock OMX host capture is unavailable');
    this.runtime = runtime;
    this.tmux = environment.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    this.socket = join(directory, 'default');
  }

  // check workspace eligibility in the holder namespace before reserving a probe
  async workspaceEligible(workspace: string): Promise<boolean> {
    const value = await this.invoke('captureStockOmxWorkspaceEligibility', [workspace]);
    // accept only the fixed boolean result from the verified helper
    if (Object.keys(value).length !== 1 || typeof value.eligible !== 'boolean') throw new Error('Stock OMX host workspace response is invalid');
    return value.eligible;
  }

  // recover only a successor-leased generated root through the exact host namespace verifier
  async preparePointer(root: StockOmxConversationRecord, workspace: string, attempt: StockOmxLaunchAttempt, wrapperProgram: string): Promise<boolean> {
    const value = await this.invoke('prepareStockOmxPointerForLaunch', [stockOmxPreparedPointerSelection(root), workspace, attempt, wrapperProgram]);
    // no unstructured helper output can authorize starting a replacement
    if (Object.keys(value).length !== 1 || typeof value.ready !== 'boolean') throw new Error('Stock OMX pointer preparation response is invalid');
    return value.ready;
  }

  // inspect only the exact generated root and already-proved child births
  async baseline(scope: StockOmxHostCaptureScope): Promise<StockOmxOwnerHostBaseline> {
    const value = await this.invoke('captureStockOmxOwnerBaseline', [{
      stateRoot: scope.stateRoot, workspace: scope.workspace, wrapperPid: scope.wrapperPid, childPid: scope.childPid,
      ...(scope.containment === undefined ? {} : { containment: scope.containment }),
    }]);
    const baseline = value as StockOmxOwnerHostBaseline;
    // verify that host discovery did not drift to a reused pid or another root
    if (baseline.stateRoot !== scope.stateRoot || baseline.workspace !== scope.workspace || baseline.wrapper?.pid !== scope.wrapperPid || baseline.wrapper.startTime !== scope.wrapperStartTime || baseline.child?.pid !== scope.childPid || baseline.child.startTime !== scope.childStartTime) throw new Error('Stock OMX host baseline changed');
    // contained callers supply only the durable attempt and active receipt digest, never pid mappings
    if (scope.containment === undefined && baseline.containment !== undefined
        || scope.containment !== undefined && (baseline.containment === undefined
          || !isDeepStrictEqual(baseline.containment.attempt, scope.containment.launchAttempt)
          || stockOmxActiveContainmentDigest(baseline.containment.active) !== scope.containment.activeReceiptSha256)) {
      throw new Error('Stock OMX host containment baseline changed');
    }
    return baseline;
  }

  // inspect one exact attempt only through the fixed host pid namespace bridge
  async inspectAttempt(attempt: StockOmxLaunchAttempt): Promise<StockOmxLaunchAttemptSnapshot> {
    const value = await this.invoke('captureStockOmxLaunchAttemptSnapshot', [attempt]) as StockOmxLaunchAttemptSnapshot;
    // the host response cannot redirect the durable attempt coordinate
    if (!isDeepStrictEqual(value.attempt, attempt)) {
      throw new Error('Stock OMX host attempt changed');
    }
    return value;
  }

  // pidfd-stop only one exact ownerless started attempt through the host bridge
  async retirePreparedAttempt(attempt: StockOmxLaunchAttempt): Promise<StockOmxHostAttemptRetirementEvidence> {
    const value = await this.invoke('retireStockOmxStartedLaunchAttempt', [attempt]) as StockOmxHostAttemptRetirementEvidence;
    const snapshot = value.snapshot;
    // started retirement must preserve the exact attempt and independently settle both namespace births
    if (value.schema !== 'rac-stock-omx-host-attempt-retirement/v1'
        || !isDeepStrictEqual(snapshot?.attempt, attempt) || snapshot.gate !== 'started'
        || !isDeepStrictEqual(value.monitor, snapshot.prepared?.monitor)
        || !isDeepStrictEqual(value.namespaceInit, snapshot.prepared?.namespaceInit)
        || value.monitorState !== snapshot.monitorState || value.namespaceInitState !== snapshot.namespaceInitState
        || !['absent', 'reused'].includes(value.monitorState ?? '')
        || !['absent', 'reused'].includes(value.namespaceInitState ?? '')
        || !['pidfd-sigkill', 'already-terminal'].includes(value.monitorStop)
        || value.namespaceInitTerminal !== true) {
      throw new Error('Stock OMX host prepared retirement changed');
    }
    return value;
  }

  // use the actual frozen pre-turn snapshot and exact server-selected native thread
  async observation(baseline: StockOmxOwnerHostBaseline, threadId: string): Promise<StockOmxOwnerHostObservation> {
    // the server retains the original history prefix; the host only needs frozen selectors
    return await this.invoke('captureStockOmxOwnerObservation', [{ ...baseline, history: [] }, threadId]) as StockOmxOwnerHostObservation;
  }

  // reattachment observes the retained exact owner, not a new initialization or state adoption
  async reattach(expected: StockOmxRetainedOwnerExpectation): Promise<boolean> {
    const observed = await this.invoke('captureStockOmxRetainedOwnerObservation', [expected]) as StockOmxRetainedOwnerObservation;
    const verification = verifyStockOmxRetainedOwnerEvidence(expected, observed);
    // retain only the verifier's fixed refusal code, never observed owner payloads
    if (!verification.ok) console.warn(`[native stock OMX owner] reattach_${verification.code}`);
    return verification.ok;
  }

  // prove old process exit only with a detailed exact-root receipt, never an exit-status boolean
  async exited(expected: StockOmxExitedOwnerExpectation): Promise<StockOmxVerifiedProcessExitReceipt | undefined> {
    const receipt = await this.invoke('captureStockOmxVerifiedProcessExitReceipt', [expected]);
    return decodeStockOmxVerifiedProcessExitReceipt(receipt, expected);
  }

  // these fixed compiled operations are the entire host capture surface
  private async invoke(method: 'captureStockOmxWorkspaceEligibility' | 'captureStockOmxOwnerBaseline' | 'captureStockOmxOwnerObservation' | 'captureStockOmxRetainedOwnerObservation' | 'captureStockOmxVerifiedProcessExitReceipt' | 'captureStockOmxLaunchAttemptSnapshot' | 'retireStockOmxStartedLaunchAttempt' | 'prepareStockOmxPointerForLaunch', inputs: readonly unknown[]): Promise<Record<string, unknown>> {
    const runtime = hostHolderRuntime(this.environment, undefined, hostCaptureModules);
    // recheck the exact compiled verifier and holder closure before every observation
    if (runtime?.fingerprint !== this.runtime.fingerprint || runtime.node !== this.runtime.node || runtime.modules !== this.runtime.modules) throw new Error('Stock OMX host capture runtime changed');
    const args = JSON.stringify(inputs);
    if (Buffer.byteLength(args) > 64 * 1024) throw new Error('Stock OMX host capture input is too large');
    const module = pathToFileURL(join(runtime.modules, method === 'prepareStockOmxPointerForLaunch' ? preparedPointerModule : ownerModule)).href;
    const resultExpression = method === 'prepareStockOmxPointerForLaunch' ? '{ready:value}' : 'value';
    const script = `import(${JSON.stringify(module)}).then(async m=>{const value=await m.${method}(...${args});process.stdout.write(JSON.stringify(${resultExpression}))}).catch(()=>{process.exitCode=1})`;
    const timeoutMs = method === 'retireStockOmxStartedLaunchAttempt' ? 25_000 : 15_000;
    const result = await run(this.tmux, ['-S', this.socket, 'run-shell', tmuxFormatLiteral(`${quote(runtime.node)} -e ${quote(script)}`)], undefined, timeoutMs);
    // never publish private helper output or infer proof from an exit status
    if (result.code !== 0 || result.timedOut === true || result.stdoutTruncated === true || Buffer.byteLength(result.stdout) > maximumOutputBytes) throw new Error('Stock OMX host capture failed');
    const value: unknown = JSON.parse(result.stdout);
    if (!isObject(value)) throw new Error('Stock OMX host capture response is invalid');
    return value;
  }
}
