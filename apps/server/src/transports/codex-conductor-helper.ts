import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAudit } from './codex-audit.js';
import { codexConductorAccountDigest } from './codex-capability-neutral.js';
import { codexFocusedHandoffInstructions, codexHistoricalCheckpointBytes, codexHistoricalOutputSchema, isPreparedCodexFocusedHandoffPlan, parseCodexHistoricalCheckpoint,
  type CodexFocusedHandoffPlan } from './codex-conductor-handoff.js';
import { prepareCodexConductorContainment, type CodexConductorContainment, type CodexConductorContainmentSpec, type CodexConductorPrepared } from './codex-conductor-containment.js';
import { CodexLineClient, type CodexRpcNotification, type CodexServerRequest } from './codex.js';
import { isObject, type LineChannel } from './structured.js';

type SharedInputs = Pick<CodexConductorContainmentSpec, 'program' | 'requirements' | 'egress' | 'certificateAuthority'
  | 'credentialDirectory' | 'credentialDirectoryIdentity' | 'network'>;
export type CodexConductorHelperOptions = Readonly<{
  plan: CodexFocusedHandoffPlan;
  shared: SharedInputs;
  accountDigest: string;
  /** independently prove the durable pre-helper hold and exact source/account/model generation */
  current(): boolean;
  /** independently admit mandatory inputs and the exact staged no-effect view before native boot */
  admitPrepared(value: CodexConductorPrepared): boolean | Promise<boolean>;
  /** actual sidecar head transaction, retaining its lock through the helper's one exec byte */
  admitRelease?(prepared: CodexConductorPrepared, enqueue: () => undefined): boolean;
  /** allow the parent to reconcile a cooperating refresh before inference or publishing its result */
  confirmAccount?(phase: 'before-inference' | 'after-inference', accountDigest: string): boolean | Promise<boolean>;
  /** only fixed helper metadata and the sole inference request reach this exact native writer */
  admitNativeWrite?(kind: 'metadata' | 'inference', lineSha256: string, enqueue: () => undefined): boolean;
  /** disclose actual physical retirement and completed private cleanup even on a refused helper */
  observeRetired?(proof: CodexConductorHelperRetirement): void;
  signal?: AbortSignal;
}>;
export type CodexConductorHelperResult = Readonly<{
  historicalJson: string; historicalSha256: string; inputSha256: string; accountDigest: string;
  model: string; effort: string; ephemeral: true; cleanupComplete: true;
}>;
declare const retirementBrand: unique symbol;
export type CodexConductorHelperRetirement = Readonly<{ prepared: CodexConductorPrepared; cleanupComplete: true; [retirementBrand]: never }>;
const retirements = new WeakSet<object>();

// a copied diagnostic is never the runner's positive physical retirement proof
export function isCodexConductorHelperRetirement(value: unknown): value is CodexConductorHelperRetirement {
  return typeof value === 'object' && value !== null && retirements.has(value);
}
const timeoutMs = 120_000;
const maximumProtocol = 2 * 1024 * 1024;
const maximumRequest = 128 * 1024;

// hash only the bytes actually projected or validated at this boundary
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

// abandon a stuck read-only admission without allowing its eventual result to boot native code
async function admission(operation: () => boolean | Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve, reject) => {
    // cancellation releases only the staged helper; it does not answer an operator question
    const abort = (): void => resolve(false);
    signal.addEventListener('abort', abort, { once: true });
    void Promise.resolve().then(() => signal.aborted ? false : operation()).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// connect an already-contained helper without exposing child handles or a control principal
function helperChannel(native: CodexConductorContainment, signal: AbortSignal, admitWrite: CodexConductorHelperOptions['admitNativeWrite']): LineChannel {
  let partial = '';
  let bytes = 0;
  let closed = false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const lines: Array<(line: string) => void> = [];
  const endings: Array<() => void> = [];
  // protocol failure never answers a callback or falls back to an ordinary native launch
  const close = (): void => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    // local notification precedes asynchronous physical retirement
    for (const listener of endings) listener();
    void native.retire().catch(() => undefined);
  };
  native.stdout.on('data', (chunk: Buffer) => {
    if (closed) return;
    bytes += chunk.length;
    // bound the whole ephemeral session, including ignored notification content
    if (bytes > maximumProtocol) { close(); return; }
    try {
      partial += decoder.decode(chunk, { stream: true });
      // process complete lines in their original physical order
      while (partial.includes('\n')) {
        const end = partial.indexOf('\n');
        const line = partial.slice(0, end);
        partial = partial.slice(end + 1);
        // a single response cannot exhaust the total protocol allowance
        if (Buffer.byteLength(line) > 256 * 1024) throw new Error();
        for (const listener of lines) listener(line);
      }
    } catch { close(); }
  });
  native.stdout.once('end', close);
  native.stdout.once('error', close);
  native.stdin.once('error', close);
  let stderrBytes = 0;
  // native diagnostics never enter the historical checkpoint or application logs
  native.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > 64 * 1024) close();
  });
  native.stderr.once('error', close);
  signal.addEventListener('abort', close, { once: true });
  // the caller installs listeners before releasing the positive native gate
  return {
    send(line) {
      if (closed || signal.aborted || Buffer.byteLength(line) > maximumRequest || line.includes('\n')) throw new Error('Conductor helper transport unavailable');
      const request: unknown = JSON.parse(line);
      // this helper has no general-purpose native request or callback route
      if (!isObject(request) || typeof request.method !== 'string' || !['initialize', 'initialized', 'account/read', 'thread/start', 'turn/start'].includes(request.method)) throw new Error('Conductor helper request unavailable');
      let within = true;
      let used = false;
      // retain the final source transaction across only this synchronous physical write
      const enqueue = (): undefined => {
        if (!within || used || closed || signal.aborted) throw new Error('Conductor helper enqueue refused');
        used = true;
        native.stdin.write(`${line}\n`);
        return undefined;
      };
      try {
        const granted: unknown = admitWrite === undefined ? (enqueue(), true) : admitWrite(request.method === 'turn/start' ? 'inference' : 'metadata', sha(line), enqueue);
        // no async or unchecked success can retain a later native writer
        if (granted instanceof Promise) void granted.catch(() => undefined);
        if (granted !== true || !used) throw new Error('Conductor helper admission refused');
      } finally { within = false; }
    },
    onLine(listener) { lines.push(listener); },
    onClose(listener) { if (closed) listener(); else endings.push(listener); },
    close
  };
}

// validate only the same-account native no-effect thread selected by this helper
function helperThread(value: unknown, plan: CodexFocusedHandoffPlan, cwd: string): string | undefined {
  if (!isObject(value) || !isObject(value.thread)) return undefined;
  const thread = value.thread;
  // a persistent rollout, environment, different model or provider is never a helper result
  if (typeof thread.id !== 'string' || thread.id.length === 0 || thread.id.length > 256 || thread.model !== plan.model
    || thread.modelProvider !== 'openai' || thread.reasoningEffort !== plan.effort || thread.ephemeral !== true || thread.path != null
    || thread.cwd !== cwd || !Array.isArray(thread.environments) || thread.environments.length !== 0
    || value.model !== plan.model || value.modelProvider !== 'openai' || value.reasoningEffort !== plan.effort
    || value.approvalPolicy !== 'never' || !isObject(value.sandbox) || value.sandbox.type !== 'readOnly' || value.sandbox.networkAccess !== false
    || !Array.isArray(value.runtimeWorkspaceRoots) || value.runtimeWorkspaceRoots.length !== 0
    || !Array.isArray(value.instructionSources) || value.instructionSources.length !== 0) return undefined;
  return thread.id;
}

/** run one no-principal helper; injected admission is required and does not itself qualify a deployment */
export async function runCodexConductorHelper(options: CodexConductorHelperOptions): Promise<CodexConductorHelperResult> {
  const { plan } = options;
  // all selection and hold checks precede even temporary allocation or native metadata
  if (!isPreparedCodexFocusedHandoffPlan(plan) || !options.current() || options.signal?.aborted || !/^[a-f0-9]{64}$/u.test(options.accountDigest)
    || sha(plan.input) !== plan.inputSha256) throw new Error('Conductor focused handoff unavailable');
  const signal = options.signal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]);
  const root = await mkdtemp(join(tmpdir(), 'rac-codex-handoff-'));
  const rootIdentity = await lstat(root, { bigint: true });
  let native: CodexConductorContainment | undefined;
  let rpc: CodexLineClient | undefined;
  let result: CodexConductorHelperResult | undefined;
  let clean = false;
  let refused = false;
  try {
    const home = join(root, 'home');
    const temporary = join(root, 'tmp');
    const cwd = join(root, 'cwd');
    // no selected project, role files, console sockets or ordinary native home enter this view
    for (const path of [home, temporary, cwd]) await mkdir(path, { mode: 0o700 });
    const config = join(root, 'config.toml');
    const catalog = join(root, 'model-catalog.json');
    await writeFile(config, plan.config, { flag: 'wx', mode: 0o400 });
    await writeFile(catalog, plan.catalog, { flag: 'wx', mode: 0o400 });
    // caller-supplied args, helper binaries and alternate local effect mounts are not supported
    native = await prepareCodexConductorContainment({ program: options.shared.program, requirements: options.shared.requirements,
      egress: options.shared.egress, certificateAuthority: options.shared.certificateAuthority,
      credentialDirectory: options.shared.credentialDirectory, credentialDirectoryIdentity: options.shared.credentialDirectoryIdentity,
      network: options.shared.network,
      config: { path: config, sha256: sha(plan.config) },
      modelCatalog: { path: catalog, sha256: sha(plan.catalog) }, cwd, homeSource: home, tempSource: temporary, readOnlyPaths: [], hiddenPaths: [],
      args: ['app-server', '--strict-config', '--ignore-project-config', '--listen', 'stdio://'] }, async prepared => {
      // mandatory policy and exact native/source evidence must be proved outside self-reported metadata
      if (!options.current() || signal.aborted || await admission(() => options.admitPrepared(prepared), signal) !== true || !options.current() || signal.aborted) throw new Error('Conductor helper staged admission unavailable');
    });
    const audit = new CodexAudit();
    let selectedThread: string | undefined;
    let selectedTurn: string | undefined;
    let submitting = false;
    let startedTurn = false;
    const observedThreads = new Set<string>();
    const observedTurns = new Set<string>();
    let resolveTerminal!: () => void;
    let rejectTerminal!: (error: Error) => void;
    const terminal = new Promise<void>((resolve, reject) => { resolveTerminal = resolve; rejectTerminal = reject; });
    void terminal.catch(() => undefined);
    const channel = helperChannel(native, signal, options.admitNativeWrite);
    // the audit is independent of successful rpc responses and rejects every tool or callback
    const observe = (message: CodexRpcNotification | CodexServerRequest): void => {
      try {
        if (!options.current() || signal.aborted) throw new Error();
        const params = isObject(message.params) ? message.params : {};
        // native turn and item events cannot omit the binding used to validate their result
        const scopedItem = message.method.startsWith('item/');
        const scopedTurn = message.method.startsWith('turn/');
        // no spontaneous native work may precede the sole submitted inference
        if ((scopedItem || scopedTurn) && !submitting) throw new Error();
        if ((scopedItem || scopedTurn) && (typeof params.threadId !== 'string' || params.threadId.length === 0)) throw new Error();
        if (scopedItem && (typeof params.turnId !== 'string' || params.turnId.length === 0)) throw new Error();
        if (scopedTurn && (message.method === 'turn/started' || message.method === 'turn/completed')
          && (!isObject(params.turn) || typeof params.turn.id !== 'string' || params.turn.id.length === 0)) throw new Error();
        // optional remote control is closed, never merely ignored as an inert status update
        if (message.method === 'remoteControl/status/changed' && params.status !== 'disabled') throw new Error();
        // scope every observed item and turn to this one helper conversation
        if (typeof params.threadId === 'string') observedThreads.add(params.threadId);
        if (isObject(params.thread) && typeof params.thread.id === 'string') observedThreads.add(params.thread.id);
        if (typeof params.turnId === 'string') observedTurns.add(params.turnId);
        if (isObject(params.turn) && typeof params.turn.id === 'string') observedTurns.add(params.turn.id);
        if (observedThreads.size > 1 || selectedThread !== undefined && [...observedThreads].some(id => id !== selectedThread)
          || observedTurns.size > 1 || selectedTurn !== undefined && [...observedTurns].some(id => id !== selectedTurn)) throw new Error();
        audit.consume({ ...message });
        if (message.method === 'turn/started') startedTurn = true;
        if (message.method === 'turn/completed') resolveTerminal();
      } catch {
        refused = true;
        rejectTerminal(new Error('Conductor helper effect or context refused'));
        channel.close();
      }
    };
    rpc = new CodexLineClient(channel, { notification: observe, request: observe,
      failed: () => { refused = true; rejectTerminal(new Error('Conductor helper native session unavailable')); } });
    await native.release(() => options.current() && !signal.aborted,
      options.admitRelease === undefined ? undefined : enqueue => options.admitRelease!(native!.prepared, enqueue));
    // the no-effect thread has no rac role, tool catalog, context-refresh source or principal
    await rpc.request('initialize', { clientInfo: { name: 'rac-focused-handoff', title: 'RAC focused handoff helper', version: '1' }, capabilities: { experimentalApi: true } });
    rpc.notify('initialized');
    const accountBefore = codexConductorAccountDigest(await rpc.request('account/read', { refreshToken: false }));
    // a real cooperating rotation must be rebound by the parent before any model input is sent
    if (accountBefore === options.accountDigest && options.confirmAccount !== undefined
        && await options.confirmAccount('before-inference', accountBefore) !== true) throw new Error();
    if (accountBefore !== options.accountDigest || !options.current() || signal.aborted) throw new Error();
    const started = await rpc.request('thread/start', { model: plan.model, modelProvider: 'openai', cwd,
      baseInstructions: codexFocusedHandoffInstructions, developerInstructions: codexFocusedHandoffInstructions,
      threadSource: 'rac-focused-handoff', sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true,
      environments: [], runtimeWorkspaceRoots: [], dynamicTools: [], selectedCapabilityRoots: [], allowProviderModelFallback: false });
    selectedThread = helperThread(started, plan, cwd);
    // no model input is sent before exact native thread settings have been read back
    if (selectedThread === undefined || [...observedThreads].some(id => id !== selectedThread) || !options.current() || signal.aborted) throw new Error();
    submitting = true;
    const turn = await rpc.request('turn/start', { threadId: selectedThread, input: [{ type: 'text', text: plan.input, text_elements: [] }],
      effort: plan.effort, outputSchema: codexHistoricalOutputSchema, environments: [], runtimeWorkspaceRoots: [], approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly', networkAccess: false } });
    selectedTurn = isObject(turn) && isObject(turn.turn) && typeof turn.turn.id === 'string' ? turn.turn.id : undefined;
    if (selectedTurn === undefined || [...observedTurns].some(id => id !== selectedTurn)) throw new Error();
    await terminal;
    const accountAfter = codexConductorAccountDigest(await rpc.request('account/read', { refreshToken: false }));
    // result publication requires the same logical account and a current verified successor generation
    if (accountAfter === options.accountDigest && options.confirmAccount !== undefined
        && await options.confirmAccount('after-inference', accountAfter) !== true) throw new Error();
    const outcome = audit.result();
    // only a successful exact-account terminal answer can become untrusted historical context
    if (refused || !startedTurn || !options.current() || signal.aborted || accountAfter !== accountBefore || observedThreads.size !== 1 || !observedThreads.has(selectedThread)
      || observedTurns.size !== 1 || !observedTurns.has(selectedTurn) || outcome.terminalStatus !== 'completed'
      || outcome.finalAnswerCount !== 1 || outcome.finalText === undefined || Buffer.byteLength(outcome.finalText) > codexHistoricalCheckpointBytes
      || parseCodexHistoricalCheckpoint(outcome.finalText) === undefined || outcome.toolEvents !== 0 || outcome.rerouteEvents !== 0 || outcome.serverRequests !== 0 || outcome.errorEvents !== 0) throw new Error();
    const checkpoint = parseCodexHistoricalCheckpoint(outcome.finalText)!;
    // plausible invented references are not accepted merely because they match an id pattern
    if ([...checkpoint.watchIds, ...checkpoint.workerIds].some(id => !plan.input.includes(id))) throw new Error();
    result = Object.freeze({ historicalJson: outcome.finalText, historicalSha256: sha(outcome.finalText), inputSha256: plan.inputSha256,
      accountDigest: accountBefore!, model: plan.model, effort: plan.effort, ephemeral: true, cleanupComplete: true });
  } catch {
    // raw native/provider data is deliberately excluded from the error surface
    throw new Error('Conductor focused handoff unavailable');
  } finally {
    rpc?.close();
    await native?.retire();
    const current = await lstat(root, { bigint: true });
    // never recursively clean a replaced temporary root or clean before physical retirement
    if (current.dev !== rootIdentity.dev || current.ino !== rootIdentity.ino || !current.isDirectory() || current.isSymbolicLink()) throw new Error('Conductor focused handoff cleanup unproved');
    await rm(root, { recursive: true });
    clean = true;
    // no proof is minted before both the exact native retirement and its private cleanup succeed
    if (native !== undefined && options.observeRetired !== undefined) {
      const proof = Object.freeze({ prepared: native.prepared, cleanupComplete: true }) as CodexConductorHelperRetirement;
      retirements.add(proof);
      options.observeRetired(proof);
    }
  }
  // cleanup and the durable hold must remain current before publishing even inert output
  if (refused || !clean || result === undefined || !options.current() || signal.aborted) throw new Error('Conductor focused handoff unavailable');
  return result;
}
