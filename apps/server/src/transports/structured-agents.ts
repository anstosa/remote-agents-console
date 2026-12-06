import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { gte, valid } from 'semver';
import { structuredAdapterFor } from '../adapters/registry.js';
import type { AdapterConfigs, AgentKind, AllowedModel, PromptCommand, SandboxSettings, StructuredAdapter } from '../adapters/types.js';
import type { Agent, AgentLifecycle } from '../domain/models.js';
import type { ShapedQuestion } from '../adapters/types.js';
import { placeHostRoot, type Place } from '../places/places.js';
import { inheritedHomeEnvironment } from '../places/launch-home.js';
import { conversationEnvironment } from '../adapters/conversation-environment.js';
import { expandCommand, withoutFlags } from '../launch/service.js';
import { compileNativeLaunch, nativeSecurityManifest } from '../launch/native-options.js';
import type { NativeLaunchSecurity } from '../launch/options-types.js';
import { run } from '../tmux/command.js';
import { serverCheckout } from '../workspaces/server-checkout.js';
import { connectHolder, type AgentUsage, type BackgroundTask, type CompactRequest, type ClientContext, type ConsoleTools, type HolderHello, type LineChannel, type PromptDisposition, type ModelInfo, type ModelSetting, type StructuredConnection, type StructuredEvent, type StructuredQuestion, type TranscriptItem, type TranscriptTool } from './structured.js';
import { agentPanel, type InterruptOutcome, type QuestionAnswer, type TurnEvent } from './transport.js';
import { validPrompt } from '../prompts/validation.js';
import { removeStagedAttachments, stagePromptAttachments, withAttachedFiles } from '../prompts/attachments.js';
import type { StructuredTurnTransport } from '../prompts/service.js';
import type { PromptLabel } from '../prompts/queue.js';
import { setAside } from '../set-aside.js';
import type { ReplySuggestionMessage, ReplySuggestionSource } from '../reply-suggestions/types.js';
import { piReplyRuntimeGeneration } from '../reply-suggestions/pi-runtime.js';
import { nativeReplyScope } from '../reply-suggestions/native-scope.js';
import { styledTerminalTail, type TerminalPreview } from '../adapters/terminal-preview.js';
import { screensaverRuntimeIdentity } from '../screensaver/identity.js';
import type { NativeQuestionLaunchContext, NativeQuestionProcessCompatibility } from '../agent-compatibility/contracts.js';
import { NativeQuestionAdmissionError, type NativeQuestionCompatibilityService } from '../agent-compatibility/service.js';
import type { NativeAnswerJournal } from './native-answer-journal.js';
import { bindNativeAnswerJournal } from './native-answer-binding.js';
import { createCodexAgentClient } from './codex-agent.js';
import { nativeCodexLaunchContext, nativeCodexProcessSpec } from '../adapters/native-codex-launch.js';

/**
 * Where a structured Agent's process runs: its holder's socket and tmux pane (ADR 0016), the
 * process's pid, and how many of its lines the console had read at its last idle point, which a
 * console that restarts reconnects from. `host` keeps a bridged pid out of the container's process
 * namespace: its exact tagged window is the only stop authority. `sandboxGeneration` binds a
 * bridged holder to the policy and trusted runtime it loaded.
 */
export type HolderRef = { agentId: string; socket: string; pane: string; tmuxSocket?: string; host?: true; sandboxGeneration?: string; pid?: number; startTime?: string; read?: number; nativeProof?: NativeQuestionProcessCompatibility };
/** Whether a holder's process has exited, with its exit status. */
export type HolderStatus = { dead: boolean; status?: number };
/** The command a holder runs: the program and its arguments, its environment, and the setup run first. */
export type HolderLaunch = { kind?: AgentKind; program: string; args: string[]; env: Record<string, string>; setup?: string; diagnostic?: true };
/**
 * A structured Agent as the console stores it, from launch until Close: its kind, Place, whether
 * it is Sandboxed, its current Conversation, its holder, its lifecycle, who launched it and its
 * role (the Conductor's). `access` is the hash of the console MCP token its current process holds,
 * while it runs.
 */
export type StructuredRecord = { id: string; kind: AgentKind; placeId: string; home: string; sandboxed: boolean; security?: NativeLaunchSecurity; model?: ModelSetting; conversationId?: string; holder?: HolderRef; lifecycle: AgentLifecycle; reason?: string; origin: 'operator' | { conductor: string } | { davo: string }; role?: 'conductor'; access?: string; launchedAt: number; version?: string; processGeneration?: number; turnRevision?: number; turnEventRevision?: number; turnState?: 'idle' | 'working' | 'unknown'; turnNativeId?: string; turnNativeRevision?: number; turnConversationId?: string; turnUncertain?: boolean; lifecycleCommand?: { commandId: string; expectedGeneration: number; effectGeneration?: number } };
/**
 * What a launch starts: one process of `kind` at `place`, for the Agent `id`, on a new
 * Conversation (on `model` when Allowed models are configured) or resuming the Conversation `resume`,
 * Sandboxed or not, with the Launch menu's native `security` choice (kept on the record, so a
 * restart keeps it), the nonce its launch report must echo, and the console's tools it may use.
 */
export type StructuredLaunch = { id: string; kind: AgentKind; place: Place; resume?: string; continue?: true; model?: ModelSetting; sandboxed: boolean; security?: NativeLaunchSecurity; nonce: string; role?: 'conductor'; tools?: ConsoleTools; nativeAdmission?: NativeQuestionProcessCompatibility };
/** One line between the console and an Agent's process, as it went over the wire. */
export type RawLine = { from: 'agent' | 'console'; line: string };
/**
 * A running process the console is connected to, how many of its lines the console has read, the
 * latest lines either way (Raw events), and, reattached, how many lines it could not replay.
 */
// `notice` is what the Agent should show about how its process was launched
export type StructuredProcess = { connection: StructuredConnection; holder: HolderRef; cursor?: () => number; raw?: () => readonly RawLine[]; dropped?: number; notice?: string; replyRuntimeGeneration?: string; releaseAdmission?: () => void };
/** Starts, reads and stops structured Agent processes; the holder in tmux outside tests. */
export interface StructuredProcesses {
  /** the current configured profile's server-readable conversation store */
  conversationEnvironment?(kind: AgentKind): NodeJS.ProcessEnv;
  /** Check exact installed admission before replacing an existing proven native holder. */
  admitNative?(kind: 'codex' | 'omx', place: Place, model?: ModelSetting, security?: NativeLaunchSecurity): Promise<NativeQuestionProcessCompatibility | undefined>;
  /** Release a replacement preflight lease after it can no longer create a child. */
  releaseNative?(proof: NativeQuestionProcessCompatibility): void;
  /** Start the process and connect its protocol client, which reports through `emit`. */
  start(launch: StructuredLaunch, emit: (event: StructuredEvent) => void): Promise<StructuredProcess | undefined>;
  /**
   * Connect again to a process this console started before it restarted, from the lines it had
   * read (`holder.read`), running in `cwd` on the Conversation the console last knew, with the
   * console's tools it may use; undefined when the process is gone.
   */
  attach(holder: HolderRef, kind: AgentKind, emit: (event: StructuredEvent) => void, at: { cwd: string; conversation?: string; role?: 'conductor'; tools?: ConsoleTools }): Promise<StructuredProcess | undefined>;
  /** The current bridged sandbox/runtime generation, or undefined when it cannot be proven. */
  sandboxGeneration?(kind: AgentKind): Promise<string | undefined>;
  /** The process's recent stderr, shown when it fails: what its holder window shows, its last `lines` (40). */
  stderr(holder: HolderRef, lines?: number): Promise<string | undefined>;
  /** Stop the process and remove its holder, then run its kind's teardown in its home. */
  stop(holder: HolderRef, agent: { kind: AgentKind; home: string }): Promise<void>;
}
/** Opens, reads and removes holder windows in a Place's Workspace session. */
export interface HolderWindows {
  openHolderWindow(place: Place, agentId: string, launch: HolderLaunch): Promise<HolderRef | undefined>;
  captureHolder(holder: HolderRef, lines?: number): Promise<string | undefined>;
  holderRunning(holder: HolderRef): Promise<boolean>;
  closeHolder(holder: HolderRef): Promise<void>;
  /** The current bridged sandbox/runtime generation, or undefined off bridge. */
  holderGeneration?(kind: AgentKind): Promise<string | undefined>;
}

const running = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
// SIGTERM a process, and SIGKILL it if it is still running after the grace
async function terminate(pid: number, graceMs = 5_000): Promise<void> {
  try { process.kill(pid, 'SIGTERM'); } catch { return; }
  for (const deadline = Date.now() + graceMs; Date.now() < deadline && running(pid);) await new Promise(resolve => setTimeout(resolve, 100));
  if (running(pid)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
}

// the Raw events kept per Agent, each line cut short
const maxRawLines = 500;
const maxRawLine = 4_096;
// a protocol client over a holder connection, counting the child's lines it reads from the
// holder's cursor and keeping the latest lines either way
function clientOver(adapter: StructuredAdapter, holder: HolderRef, { channel, hello }: { channel: LineChannel; hello: HolderHello }, emit: (event: StructuredEvent) => void, context: ClientContext): StructuredProcess {
  let read = hello.from;
  const raw: RawLine[] = [];
  const keep = (from: RawLine['from'], line: string) => {
    // native request and answer payloads never enter the raw diagnostic surface
    if (adapter.kind === 'codex' || adapter.kind === 'omx') return;
    raw.push({ from, line: line.slice(0, maxRawLine) }); raw.splice(0, raw.length - maxRawLines);
  };
  const counted: LineChannel = { ...channel, send: line => { keep('console', line); channel.send(line); }, onLine: listener => channel.onLine(line => { read += 1; keep('agent', line); listener(line); }) };
  // the pid is signalled on Close, so only a real one is kept
  const process = Number.isSafeInteger(hello.pid) && hello.pid > 1 ? { pid: hello.pid, ...(typeof hello.startTime === 'string' && /^\d+$/u.test(hello.startTime) ? { startTime: hello.startTime } : {}) } : {};
  return { holder: { ...holder, ...process }, connection: adapter.client(counted, emit, context), cursor: () => read, raw: () => raw, ...(context.attached === undefined ? {} : { dropped: context.attached.dropped }) };
}

/**
 * The structured Agents' processes, each run under a holder in its Place's Workspace session.
 * `files` are the kind's console-rendered files, and `home` the launch account's home where the
 * operator's `env` names none. The operator's `env` cannot replace what the Adapter composes from
 * them and the launch (its sandbox policy, the nonce its report must echo).
 */
export type NativeCodexRuntime = { compatibility: NativeQuestionCompatibilityService; journal: NativeAnswerJournal; verifyChild: (proof: NativeQuestionProcessCompatibility, hello: HolderHello) => Promise<boolean>; verifyRuntime: (proof: NativeQuestionProcessCompatibility, context: NativeQuestionLaunchContext, hello: HolderHello, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>) => Promise<boolean> };

export function holderProcesses(windows: HolderWindows, configs: AdapterConfigs, files: (kind: AgentKind) => Promise<Record<string, string> | undefined> = async () => undefined, home?: string, sandbox: (kind: AgentKind) => SandboxSettings | undefined = () => undefined, native?: NativeCodexRuntime): StructuredProcesses {
  // share current-profile lookup across start, switching and reattachment
  const environment = (kind: AgentKind): NodeJS.ProcessEnv => conversationEnvironment(kind, configs[kind]?.env, home, home);
  // consume an exact installed admission before any managed native holder can be created
  const admitNative = async (kind: 'codex' | 'omx', place: Place, model?: ModelSetting, security?: NativeLaunchSecurity): Promise<NativeQuestionProcessCompatibility | undefined> => {
    if (native === undefined) return undefined;
    const spec = nativeCodexProcessSpec(configs, kind, { ...(model === undefined ? {} : { model }), ...(security === undefined ? {} : { security }) });
    const prepared = await native.compatibility.prepareLaunch(kind, nativeCodexLaunchContext(place.home, spec, security));
    // allow the operator to remedy the one reviewed trust refusal
    if (prepared.state === 'refused' && prepared.readiness.state === 'unavailable' && prepared.readiness.reason === 'omx_hook_trust_required' && kind === 'omx') throw new NativeQuestionAdmissionError(prepared.readiness.reason);
    return prepared.state === 'admitted' ? await native.compatibility.consumeLaunchAdmission(prepared.admission) : undefined;
  };
  return {
    conversationEnvironment: environment,
    admitNative,
    releaseNative: proof => native?.compatibility.releaseLaunchProof(proof),
    // resolve history before creating a holder
    async start({ id, kind, place, resume, continue: latest, model, sandboxed, security, nonce, role, tools, nativeAdmission }, emit) {
      const adapter = structuredAdapterFor(kind);
      const configured = configs[kind];
      if (adapter === undefined || configured?.launchable !== true) return undefined;
      const replyRuntimeGeneration = kind === 'pi' ? await piReplyRuntimeGeneration(configured, home) : undefined;
      // one path namespace must drive session lookup, policy checks and the host process
      if (process.env.RAC_HOST_TMUX_DIR !== undefined && place.home !== placeHostRoot(place)) { console.warn(`[structured] ${place.home}: aliased host paths cannot launch ${kind}`); return undefined; }
      const env = environment(kind);
      const located = resume === undefined ? undefined : await adapter.conversations.locate(resume, place.home, env);
      if (resume !== undefined && located === undefined) return undefined;
      // a kind that names the latest Conversation itself resumes it, or starts a new one
      const latestId = resume === undefined && latest === true && adapter.conversations.latest !== undefined ? await adapter.conversations.latest(place.home, env) : undefined;
      const resumed = located ?? latestId;
      // both Codex kinds use the direct native process and never fall back to a terminal launch
      if (kind === 'codex' || kind === 'omx') {
        if (native === undefined || role !== undefined || sandboxed) return undefined;
        // re-discover at creation even after a replacement preflight; updates may race holder shutdown
        const proof = await admitNative(kind, place, model, security);
        let adopted = false;
        try {
          if (nativeAdmission !== undefined && (proof?.processLaunchGeneration !== nativeAdmission.processLaunchGeneration || proof.contextClass !== nativeAdmission.contextClass)) return undefined;
          if (proof === undefined || proof.kind !== kind || !await native.compatibility.verifyLiveProof(proof)) return undefined;
          const spec = nativeCodexProcessSpec(configs, kind, { ...(model === undefined ? {} : { model }), ...(security === undefined ? {} : { security }) });
          const holder = await windows.openHolderWindow(place, id, { kind, program: spec.program, args: spec.args, env: spec.env });
          if (holder === undefined) return undefined;
          const connected = await connectHolder(holder.socket, { attempts: 300 });
          if (connected === undefined || connected.hello.startTime === undefined || !Number.isSafeInteger(connected.hello.pid) || connected.hello.pid <= 1) { await windows.closeHolder(holder); return undefined; }
          // prove the actual spawned executable and detached environment before initializing it
          if (!await native.verifyChild(proof, connected.hello).catch(() => false)) { connected.channel.close(); await windows.closeHolder(holder); return undefined; }
          const binding = bindNativeAnswerJournal(native.journal, proof, { pid: connected.hello.pid, startTime: connected.hello.startTime });
          const context = nativeCodexLaunchContext(place.home, spec, security);
          // reproduce full metadata on this same app-server before its first thread starts
          const client = createCodexAgentClient({ ...binding, verifyNativeRuntime: (initialized, request) => native.verifyRuntime(proof, context, connected.hello, initialized, request) });
          const process = clientOver({ ...adapter, client }, { ...holder, nativeProof: proof }, connected, emit, { cwd: place.home, env, ...(spec.model === undefined ? {} : { model: spec.model }), nativeCodex: { kind, nonce, ...(resumed === undefined ? {} : { resume: resumed }), ...(spec.sandbox === undefined ? {} : { sandbox: spec.sandbox }), ...(spec.approvalPolicy === undefined ? {} : { approvalPolicy: spec.approvalPolicy }) } });
          adopted = true;
          return { ...process, releaseAdmission: () => native.compatibility.releaseLaunchProof(proof!) };
        } finally {
          // a failed creation or refusal releases the exact in-flight proof
          if (!adopted && proof !== undefined) native.compatibility.releaseLaunchProof(proof);
        }
      }
      const continues = latest === true && adapter.conversations.latest === undefined;
      const allowed = configured.allowedModels ?? (model === undefined ? [] : [{ model: model.model }]);
      const rendered = await files(kind);
      const settings = sandbox(kind);
      // a kind that takes the console's tools by token is given them with its token, not over its protocol
      const byToken = tools !== undefined && adapter.toolsByToken === true;
      const spec = adapter.launch({ cwd: place.home, sandboxed, nonce, ...(place.responseOrigin === undefined ? {} : { responseOrigin: place.responseOrigin }), ...(role === undefined ? {} : { role }), ...(byToken ? { consoleTools: true as const } : {}), ...(rendered === undefined ? {} : { files: rendered }), ...(settings === undefined ? {} : { sandbox: settings }), stateDirectory: adapter.conversations.stateDirectory(env), ...(resumed === undefined ? {} : { resume: resumed }), ...(continues ? { continue: true as const } : {}), ...(allowed.length === 0 ? {} : { models: { allowed: allowed.map(entry => entry.model), ...(model === undefined ? {} : { start: model }) } }) });
      // the operator's arguments, less what the launch composes itself (whatever the boot dropped,
      // for the Transport configured then), and the model and Launch menu choices, composed as for a
      // pane; a sealed launch takes only its model
      const sealed = spec.sealed === true;
      const chosen = sealed ? undefined : security;
      const choice = model === undefined && chosen === undefined ? undefined : { ...(model === undefined ? {} : { model }), ...(chosen === undefined ? {} : { security: chosen }) };
      // in a folder the CLI does not trust yet, its restrictions replace the operator's and come last
      const untrusted = sealed ? undefined : await adapter.untrusted?.(place.home, inheritedHomeEnvironment(configured.env, home));
      const operatorArgs = sealed ? [] : [adapter.conflictingArgs, untrusted?.reserved].reduce((args, reserved) => reserved === undefined ? args : withoutFlags(args, reserved), configured.args);
      const compiled = compileNativeLaunch(kind, { mode: resumed !== undefined ? 'resume' : continues ? 'continue' : 'fresh', ...(resumed === undefined ? {} : { conversationId: resumed }) }, operatorArgs, choice, spec).args;
      const args = untrusted === undefined ? compiled : [...compiled, ...untrusted.args];
      const holder = await windows.openHolderWindow(place, id, { kind, program: configured.program, args, env: { ...configured.env, ...spec.env }, ...(configured.setup === undefined ? {} : { setup: configured.setup }) });
      if (holder === undefined) return undefined;
      // a holder that a slow login shell or setup holds up is waited for as long as its launch
      // report is (30 s), not given up on first
      const connected = await connectHolder(holder.socket, { attempts: 300 });
      if (connected === undefined) { await windows.closeHolder(holder); return undefined; }
      return { ...clientOver(adapter, holder, connected, emit, { cwd: place.home, env, ...(model === undefined ? {} : { model }), ...(role === undefined ? {} : { role }), ...(tools === undefined || byToken ? {} : { tools }) }), ...(untrusted === undefined ? {} : { notice: untrusted.notice }), ...(replyRuntimeGeneration === undefined ? {} : { replyRuntimeGeneration }) };
    },
    // restore profile-bound history after reconnecting
    async attach(holder, kind, emit, { cwd, conversation, role, tools }) {
      const adapter = structuredAdapterFor(kind);
      // a holder that is gone, or not this Agent's any more, is never reached
      if (adapter === undefined || !await windows.holderRunning(holder)) return undefined;
      const connected = await connectHolder(holder.socket, { from: holder.read ?? 0, attempts: 3 });
      // current installed changes do not invalidate a proven already-running child
      if (kind === 'codex' || kind === 'omx') {
        const proof = holder.nativeProof;
        if (native === undefined || proof === undefined || proof.kind !== kind || !await native.compatibility.verifyLiveProof(proof) || connected === undefined || connected.hello.pid !== holder.pid || connected.hello.startTime === undefined || connected.hello.startTime !== holder.startTime || conversation === undefined || role !== undefined) { connected?.channel.close(); return undefined; }
        const binding = bindNativeAnswerJournal(native.journal, proof, { pid: connected.hello.pid, startTime: connected.hello.startTime });
        return clientOver({ ...adapter, client: createCodexAgentClient(binding) }, holder, connected, emit, { cwd, env: environment(kind), attached: { dropped: connected.hello.dropped, conversation }, nativeCodex: { kind, resume: conversation } });
      }
      return connected === undefined ? undefined : clientOver(adapter, holder, connected, emit, { cwd, env: environment(kind), ...(role === undefined ? {} : { role }), ...(tools === undefined || adapter.toolsByToken === true ? {} : { tools }), attached: { dropped: connected.hello.dropped, ...(conversation === undefined ? {} : { conversation }) } });
    },
    sandboxGeneration: async kind => await windows.holderGeneration?.(kind),
    stderr: (holder, lines) => windows.captureHolder(holder, lines),
    async stop(holder, { kind, home }) {
      // native pids may be signalled here; a host pid stops only through its exact tagged window
      const bridged = holder.host === true || process.env.RAC_HOST_TMUX_DIR !== undefined;
      if (!bridged && holder.pid !== undefined && await windows.holderRunning(holder)) await terminate(holder.pid);
      await windows.closeHolder(holder);
      const teardown = configs[kind]?.teardown;
      // best-effort, as for a pane: a failed teardown never blocks the stop
      if (teardown !== undefined && (bridged || (await run('/bin/sh', ['-c', expandCommand(teardown, { identity: home })], undefined, 60_000).catch(() => undefined))?.code !== 0)) console.error(`[structured] adapters.${kind} teardown failed in ${JSON.stringify(home)}`);
    }
  };
}

// What this console knows of one structured Agent's process while it drives it. `generation`
// counts the processes it started for the Agent, `cursor` the lines read from the current one,
// `prompt` is the latest Turn's prompt, and `offPin` is set while the process runs below the
// bundled minimum version. `resyncing` from a reattach until the process has reported its
// Conversation (after the replay) or ended a Turn: until then it may be working. `busy` while an operation (a delivery, a Conversation or model
// change, a relaunch or reattach) is in flight. `turn` is how the latest
// Turn ended; `draft` the text offered for the composer until the next prompt or steer, numbered
// by `offers` so the web takes each one once. `nonce` is what the latest process's launch report
// must echo, and `refusal` why its report refused it. `access` is the console MCP token a
// Conductor's process is given once it reports in, and `scripts` the deadlines of its scripts running
type Live = { generation: number; nonce?: string; access?: string; scripts?: Map<string, NodeJS.Timeout>; refusal?: string; connection?: StructuredConnection; cursor?: () => number; raw?: () => readonly RawLine[]; prompt?: string; offPin?: boolean; resyncing?: boolean; working: boolean; busy: boolean; turn?: Exclude<TurnEvent, { type: 'started' }>; questions: StructuredQuestion[]; steers: string[]; offers: number; draft?: { id: number; text: string }; transcript: TranscriptItem[]; previewOrder: Map<string, number>; previewRevision: number; previewFrontier?: number; previewAnswer?: { conversationId: string; generation: number; text: string }; historyConversationId?: string; historyGeneration?: number; replyRuntimeGeneration?: string; replySourceGeneration: number; observedAt: Map<string, string>; revision: number; status: Map<string, string>; usage?: AgentUsage; background?: BackgroundTask[]; compacting?: boolean; queuedNext?: boolean; labelNext?: PromptLabel; stderr?: string; reported?: (reported: boolean) => void; conversationName?: string; model?: ModelSetting; nativeModel?: ModelInfo; models?: ModelInfo[]; modelGuard?: Promise<void>; desiredModel?: ModelSetting; desiredNativeDefault?: true; guarded?: boolean; noticeCount: number; notices: TranscriptItem[]; launchNotice?: string };
/** Why an operation on a structured Agent did not run: no such live Agent, it is working, or it refused. */
export type StructuredRefusal = 'unavailable' | 'busy' | 'refused';
const maxTranscriptItems = 2_000;
/** What every console MCP token a structured Agent holds starts with, so the gateway can tell it from OAuth's. */
// every console token's, the Conductor's and an Agent's alike; a live process holds one across a deploy
export const consoleTokenPrefix = 'rac-conductor.';
const consoleTokenPattern = new RegExp(`${consoleTokenPrefix.replace('.', '\\.')}[A-Za-z0-9_-]+`, 'gu');
const tokenHash = (token: string): string => createHash('sha256').update(token).digest('base64url');
/** How the console gives ordinary Agents its tools: by `tools` over their protocol, or at `endpoint` with a token for a kind that takes them so. */
export type AgentToolsOptions = { endpoint: string; tools: (agent: { id: string; placeId: string }) => ConsoleTools };
/** What the console gives the Conductor: its MCP endpoint, the model a fresh Conversation starts on, and how long a script may run. */
export type ConductorOptions = { endpoint: string; model: ModelSetting; scriptDeadlineMs: number };
// a question as every Inline question reaches the web: its choices, if any, are also its own
const shaped = ({ id, text, detail, permission, field, expiresAt, nativeFields }: StructuredQuestion): ShapedQuestion => ({ id, text, ...(detail === undefined ? {} : { detail }), ...(permission === undefined ? {} : { permission }), choices: field.kind === 'choice' ? field.choices : [], source: 'structured', field, ...(expiresAt === undefined ? {} : { expiresAt }), ...(nativeFields === undefined ? {} : { nativeFields }) });

/** The status line above an Agent's composer: its extension's statuses, its cost so far and how full its context is. */
export type AgentStatusLine = { extension: string[] } & Partial<AgentUsage>;
/** A transcript item as the transcript lists it: a tool call carries its last lines and line count, not its whole output or source. */
export type TranscriptLine = TranscriptItem | (Omit<TranscriptTool, 'output' | 'source'> & { tail?: string; outputLines?: number });
const transcriptLine = (item: TranscriptItem): TranscriptLine => {
  if (item.kind !== 'tool') return item;
  const { output, source: _source, ...line } = item;
  // a call with a result line or a diff shows no output lines
  if (output === undefined || line.result !== undefined || line.diff !== undefined) return line;
  const lines = output.split('\n');
  while (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return { ...line, tail: lines.slice(-5).join('\n'), outputLines: lines.length };
};
// a transcript item as plain text lines, as a log tail reads it; thinking is left out
const transcriptText = (item: TranscriptItem): string | undefined => {
  switch (item.kind) {
    case 'message': return item.role === 'user' ? `> ${item.text}` : item.text;
    case 'notice': return `* ${item.text}`;
    case 'settled': return `(${item.outcome})`;
    case 'tool': return `${item.parentId === undefined ? '' : '  '}- ${item.name}(${item.summary})${item.result === undefined ? '' : ` -> ${item.result}`}`;
    default: return undefined;
  }
};
// expose only authored assistant text and adapter-provided tool payloads
const transcriptPreviewText = (item: TranscriptItem): string | undefined => {
  switch (item.kind) {
    case 'message': return item.role === 'assistant' && item.text !== '' ? item.text : undefined;
    case 'tool': {
      const output = [item.output, item.diff?.patch].filter((value): value is string => value !== undefined && value !== '');
      return output.length === 0 ? undefined : output.join('\n');
    }
    default: return undefined;
  }
};
// move changed visible content to the newest emitted observation
const observePreview = (live: Live, item: TranscriptItem, previous?: TranscriptItem): void => {
  const text = transcriptPreviewText(item);
  // remove content that a replacement no longer exposes
  if (text === undefined) {
    live.previewOrder.delete(item.id);
    return;
  }
  // preserve recency when a streaming replacement has no visible change
  if (text === transcriptPreviewText(previous ?? item) && live.previewOrder.has(item.id)) return;
  live.previewOrder.set(item.id, live.previewRevision += 1);
};
// rebuild observation order from one protocol history snapshot
const resetPreview = (live: Live): void => {
  live.previewOrder = new Map();
  live.previewRevision = 0;
  // history order is the only recency evidence before live updates arrive
  for (const item of live.transcript) observePreview(live, item);
};
// anchor restored output after the latest ordinary prompt's preceding visible sequence
const restoredPreviewFrontier = (live: Live): number | undefined => {
  let promptIndex = -1;
  // locate the active turn's authoritative user boundary
  for (let index = 0; index < live.transcript.length; index += 1) {
    const item = live.transcript[index]!;
    if (item.kind === 'message' && item.role === 'user' && item.steer !== true) promptIndex = index;
  }
  if (promptIndex < 0) return undefined;
  let frontier = 0;
  // retain the visible sequence observed before that prompt
  for (let index = 0; index < promptIndex; index += 1) frontier = Math.max(frontier, live.previewOrder.get(live.transcript[index]!.id) ?? 0);
  return frontier;
};
// render the newest visible observations without prompt or thinking content
const structuredPreview = (live: Live | undefined, rows: number): TerminalPreview => {
  // let the terminal helper define invalid and empty windows
  if (live === undefined || !Number.isInteger(rows) || rows <= 0) return styledTerminalTail('', rows, true);
  const observed = live.transcript.flatMap((item, index) => {
    const text = transcriptPreviewText(item);
    const order = live.previewOrder.get(item.id) ?? index - live.transcript.length;
    // an ordinary active turn cannot borrow observations from its predecessor
    return text === undefined || live.working && live.previewFrontier !== undefined && order <= live.previewFrontier ? [] : [{ text, order }];
  }).sort((left, right) => left.order - right.order);
  const selected: string[] = [];
  let lines = 0;
  // collect from newest until the requested nonblank tail is covered
  for (let index = observed.length - 1; index >= 0 && lines < rows; index -= 1) {
    const text = observed[index]!.text;
    selected.unshift(text);
    lines += Math.max(1, text.split('\n').filter(line => line.trim() !== '').length);
  }
  // reset rendition between independent transcript observations
  return styledTerminalTail(selected.join('\x1b[0m\n'), rows, true);
};
const nonNegativeInt = (value: unknown): boolean => value === undefined || Number.isSafeInteger(value) && (value as number) >= 0;
// compare a reported version with its bundled minimum
const meetsMinimumVersion = (installed: unknown, minimum: unknown): installed is string => typeof installed === 'string' && typeof minimum === 'string' && valid(installed) !== null && valid(minimum) !== null && gte(installed, minimum);
// bound one persisted content-free native item id
const validNativeTurnId = (value: unknown): boolean => value === undefined || typeof value === 'string' && value.length > 0 && value.length <= 4_096 && !value.includes('\0');
// distinguish structured native marks from pane completion signatures
export const structuredTurnMarkPrefix = 'rac-structured-turn:';
const sandboxGenerationPattern = /^[0-9a-f]{64}$/u;
// a model the record may keep: one a launch may name as `--model`/`--effort` values
const storableModel = (model: unknown): model is ModelSetting => typeof model === 'object' && model !== null && typeof (model as ModelSetting).model === 'string' && /^[^\s-][^\s]{0,239}$/u.test((model as ModelSetting).model) && ((model as ModelSetting).effort === undefined || typeof (model as ModelSetting).effort === 'string' && /^[A-Za-z0-9._-]{1,32}$/u.test((model as ModelSetting).effort!));
const isStoredRecord = (value: unknown): value is StructuredRecord => {
  const record = value as Partial<StructuredRecord> | null;
  const holder = record?.holder;
  const tmuxSocket = holder?.tmuxSocket;
  const validTmuxSocket = tmuxSocket === undefined || typeof tmuxSocket === 'string' && tmuxSocket.length > 0 && !tmuxSocket.includes('\0') && isAbsolute(tmuxSocket);
  const validHost = holder?.host === undefined || holder.host === true;
  // persist only bounded linux process lifetime identities
  const validStartTime = holder?.startTime === undefined || typeof holder.startTime === 'string' && /^\d{1,32}$/u.test(holder.startTime);
  const sandboxGeneration = holder?.sandboxGeneration;
  const validSandboxGeneration = sandboxGeneration === undefined || typeof sandboxGeneration === 'string' && sandboxGenerationPattern.test(sandboxGeneration);
  const origin = record?.origin;
  const originKeys = typeof origin === 'object' && origin !== null ? Object.keys(origin) : [];
  const validOrigin = origin === 'operator' || originKeys.length === 1 && (
    'conductor' in origin! && typeof origin.conductor === 'string' && origin.conductor.length > 0 && origin.conductor.length <= 240 && !origin.conductor.includes('\0')
    || 'davo' in origin! && typeof origin.davo === 'string' && origin.davo.length > 0 && origin.davo.length <= 240 && !origin.davo.includes('\0')
  );
  const marker = record?.lifecycleCommand;
  const validMarker = marker === undefined || typeof marker.commandId === 'string' && marker.commandId.length > 0 && marker.commandId.length <= 240 && nonNegativeInt(marker.expectedGeneration) && nonNegativeInt(marker.effectGeneration);
  // the Launch menu's security choice (checked against what it may be on reading) and the model last on
  const security = record?.security;
  const validSecurity = security === undefined || typeof security === 'object' && security !== null && !Array.isArray(security) && Object.values(security).every(option => typeof option === 'string');
  const validModel = record?.model === undefined || storableModel(record.model);
  return typeof record === 'object' && record !== null && typeof record.id === 'string' && typeof record.kind === 'string' && typeof record.placeId === 'string' && typeof record.home === 'string'
    && validOrigin
    && nonNegativeInt(record.processGeneration)
    && nonNegativeInt(record.turnRevision)
    && nonNegativeInt(record.turnEventRevision)
    && (record.turnState === undefined || record.turnState === 'idle' || record.turnState === 'working' || record.turnState === 'unknown')
    && validNativeTurnId(record.turnNativeId)
    && nonNegativeInt(record.turnNativeRevision)
    && validNativeTurnId(record.turnConversationId)
    && (record.turnUncertain === undefined || typeof record.turnUncertain === 'boolean')
    && validMarker
    && validSecurity
    && validModel
    && (holder === undefined || typeof holder.agentId === 'string' && typeof holder.socket === 'string' && typeof holder.pane === 'string' && validTmuxSocket && validHost && validSandboxGeneration && validStartTime && (holder.host !== true || typeof tmuxSocket === 'string') && nonNegativeInt(holder.read) && (holder.pid === undefined || nonNegativeInt(holder.pid) && holder.pid > 1));
};

// the Launch menu's security options that loosen an Agent past the operator's own configuration
const loosening = new Set(['permissions:bypassPermissions', 'bypass:dangerous', 'filesystem:danger-full-access', 'approvals:never', 'sandbox:off']);
/**
 * The part of a stored Launch menu security choice a restart may re-emit: the options the kind's
 * native controls offer, never one that loosens it (a bypass is chosen again), so a record
 * rewritten on disk cannot loosen an Agent's next launch; restrictive ones (`plan`, `dontAsk`)
 * stay. The console keeps its records in memory, so a restart within one console run keeps the
 * whole choice. (A Sandboxed Pi's `sandboxed` is the record's own, restored as it is.)
 */
function restorableSecurity(kind: AgentKind, security: NativeLaunchSecurity): NativeLaunchSecurity {
  const { controls } = nativeSecurityManifest(kind, { filesystem: true, approvals: true, bypass: true, permissions: true });
  return Object.fromEntries(Object.entries(security).filter(([control, option]) => !loosening.has(`${control}:${option}`) && controls.find(candidate => candidate.id === control)?.options.some(candidate => candidate.id === option) === true));
}

/**
 * The structured Agents (ADR 0015): each gets a console-minted id and a stored record, is
 * recorded at its Place, and is driven through its protocol client. Nothing is delivered before
 * its launch report arrives; without one the Agent is failed, with its stderr. Its Attention is
 * working from a Turn's start to its settling, finished otherwise.
 */
export class StructuredAgents {
  private readonly file: string;
  private records?: Promise<StructuredRecord[]>;
  private readonly live = new Map<string, Live>();
  private readonly listeners = new Set<() => void>();
  private mutation = Promise.resolve();

  /**
   * `allowedModels` is the approval boundary for a kind's models (`adapters.<kind>.allowedModels`),
   * in the operator's order: the first is the default, and none means the kind's own default.
   */
  constructor(private readonly processes: StructuredProcesses, private readonly options: { file?: string; reportTimeoutMs?: number; allowedModels?: (kind: AgentKind) => readonly AllowedModel[] | undefined } = {}) {
    this.file = options.file ?? join(serverCheckout(), '.data/structured-agents.json');
  }

  // expose the process owner's current store context without exposing it through the API
  conversationEnvironment(kind: AgentKind): NodeJS.ProcessEnv {
    return this.processes.conversationEnvironment?.(kind) ?? process.env;
  }

  /** Called whenever an Agent's state or transcript changes. */
  onChange(listener: () => void): void { this.listeners.add(listener); }

  /** Settles once every record write queued so far has landed, so a stopping console keeps them. */
  async saved(): Promise<void> { await this.mutation; }

  /**
   * Launch a `kind` Agent at the Place, Sandboxed or not, resuming `resume` on the model it was on,
   * or on a new Conversation on `model`, else the first Allowed model, at the Effort asked for, else
   * the entry's default. Answers the new Agent's id once its process started (it may then have
   * failed to report in); undefined when it could not start, or `model` is not an Allowed model.
   */
  async launch(place: Place, kind: AgentKind, { resume, continue: latest, model, sandboxed = false, security, role, spawnedBy, workerOwner, nativeDefaultValidated }: { resume?: string; continue?: true; model?: ModelSetting; sandboxed?: boolean; security?: NativeLaunchSecurity; role?: 'conductor'; spawnedBy?: string; workerOwner?: { kind: 'davo'; id: string }; nativeDefaultValidated?: true } = {}): Promise<string | undefined> {
    // the Conductor starts on its configured model
    if (role === 'conductor') model ??= this.conductor?.model;
    // one launch cannot claim two independent owners
    if (spawnedBy !== undefined && workerOwner !== undefined) return undefined;
    // reject an owner tag that cannot identify its principal
    if (workerOwner !== undefined && workerOwner.id.length === 0) return undefined;
    const configured = this.options.allowedModels?.(kind);
    // an explicit empty policy never inherits native defaults
    if (configured !== undefined && configured.length === 0) return undefined;
    const entry = model === undefined ? (resume === undefined && latest !== true ? this.allowed(kind)[0] : undefined) : this.allowed(kind).find(candidate => candidate.model === model.model);
    // explicit model choices remain within the configured policy
    if (model !== undefined && entry === undefined && !(configured === undefined && nativeDefaultValidated === true)) return undefined;
    const records = await this.load();
    const origin: StructuredRecord['origin'] = workerOwner !== undefined ? { davo: workerOwner.id } : spawnedBy !== undefined ? { conductor: spawnedBy } : 'operator';
    const record: StructuredRecord = { id: randomUUID(), kind, placeId: place.id, home: place.home, sandboxed, ...(security === undefined ? {} : { security: { ...security } }), lifecycle: 'starting', origin, ...(role === undefined ? {} : { role }), launchedAt: Date.now(), processGeneration: 0, turnRevision: 0, turnEventRevision: 0, turnState: 'idle' };
    const live = this.idle();
    records.push(record);
    this.live.set(record.id, live);
    const effort = model?.effort ?? entry?.effort;
    // apply a selected resume model only after conversation restoration
    if (model !== undefined && (resume !== undefined || latest === true) && structuredAdapterFor(kind)?.launchSetsModel !== true) {
      live.desiredModel = { model: model.model, ...(effort === undefined ? {} : { effort }) };
      // only server-validated implicit defaults bypass a missing explicit list
      if (configured === undefined && nativeDefaultValidated === true) live.desiredNativeDefault = true;
    }
    const started = await this.start(record, live, { id: record.id, kind, place, ...(resume === undefined ? {} : { resume }), ...(latest === true ? { continue: true as const } : {}), ...(entry === undefined && model === undefined ? {} : { model: { model: entry?.model ?? model!.model, ...(effort === undefined ? {} : { effort }) } }) });
    // clean up the refused launch before returning its safe reason
    if (started === undefined) {
      records.splice(records.indexOf(record), 1);
      this.live.delete(record.id);
      this.changed();
      // the refusal is scoped to this launch attempt
      if (live.refusal === 'omx_hook_trust_required') throw new NativeQuestionAdmissionError(live.refusal);
    }
    return started === true ? record.id : undefined;
  }


  /** How the console gives the Conductor its access, model and script deadline. */
  useConductor(options: ConductorOptions): void { this.conductor = options; }
  private conductor?: ConductorOptions;

  /**
   * The console's tools for each ordinary Agent, the Conductor's workers included, when the
   * operator lets Agents use them, and the MCP endpoint a kind that takes them by token calls; the
   * Conductor's own come from `useConductorTools`.
   */
  useAgentTools(options: AgentToolsOptions): void { this.agentTools = options; }
  private agentTools?: AgentToolsOptions;
  /** The console's tools for the Conductor, where its kind serves them over its protocol; one that takes them by token reaches `/mcp`. */
  useConductorTools(tools: (conductor: { id: string }) => ConsoleTools): void { this.conductorTools = tools; }
  private conductorTools?: (conductor: { id: string }) => ConsoleTools;
  private toolsFor(record: StructuredRecord): { tools?: ConsoleTools } {
    if (record.role === 'conductor') return this.byToken(record) || this.conductorTools === undefined ? {} : { tools: this.conductorTools({ id: record.id }) };
    return this.agentTools === undefined ? {} : { tools: this.agentTools.tools({ id: record.id, placeId: record.placeId }) };
  }
  // its kind cannot carry the console's tools over its protocol, so it reaches `/mcp` with a token
  private byToken(record: StructuredRecord): boolean { return structuredAdapterFor(record.kind)?.toolsByToken === true; }

  /** The Places a resume relaunches an Agent at, by id. */
  usePlaces(place: (placeId: string) => Promise<Place | undefined>): void { this.place = place; }
  private place: (placeId: string) => Promise<Place | undefined> = async () => undefined;

  /**
   * Resume an Exited Agent: relaunch its process with the same id on its Conversation (or on
   * `conversationId`), and its held queue drains once it reports in. False when it is not Exited
   * or could not start again; it stays Exited then.
   */
  async resume(id: string, conversationId?: string): Promise<boolean> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id) ?? this.idle();
    if (record === undefined || record.lifecycle !== 'exited' || live.busy) return false;
    this.live.set(id, live);
    return await this.relaunch(record, live, conversationId ?? record.conversationId) === true;
  }

  /**
   * Stop the Agent's process, if it runs, and start it again on its Conversation, keeping its id and
   * queue. Not while it works: its Turn would never end, and the queue behind it would not wait.
   */
  async restart(id: string, { requireConversation = false } = {}): Promise<boolean> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id) ?? this.idle();
    if (record === undefined || live.busy || live.working || record.lifecycle === 'starting') return false;
    this.live.set(id, live);
    return await this.relaunch(record, live, record.conversationId, { requireConversation }) === true;
  }

  /** Restart only the exact process generation a durable command claimed. */
  async restartAtGeneration(id: string, expectedGeneration: number, commandId?: string): Promise<'ok' | 'target_changed' | 'invalid_state'> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id) ?? this.idle();
    if (record === undefined || (record.processGeneration ?? 0) !== expectedGeneration) return 'target_changed';
    if (live.busy || live.working || record.lifecycle === 'starting') return 'invalid_state';
    if (commandId !== undefined && record.lifecycleCommand !== undefined && record.lifecycleCommand.commandId !== commandId && record.lifecycleCommand.effectGeneration === undefined) return 'target_changed';
    this.live.set(id, live);
    // reserve before marker persistence can yield to another lifecycle mutation
    live.busy = true;
    const previousMarker = record.lifecycleCommand;
    try {
      // claim one durable marker before the replacing effect
      if (commandId !== undefined) {
        record.lifecycleCommand = { commandId, expectedGeneration };
        if (!await this.save()) {
          // a failed claim cannot remain authoritative in memory
          if (previousMarker === undefined) delete record.lifecycleCommand; else record.lifecycleCommand = previousMarker;
          return 'invalid_state';
        }
        const current = (await this.load()).find(candidate => candidate.id === id);
        // a concurrent Close or target change invalidates the saved claim before any effect
        if (current !== record || (record.processGeneration ?? 0) !== expectedGeneration || record.lifecycleCommand?.commandId !== commandId || record.lifecycleCommand.expectedGeneration !== expectedGeneration || record.lifecycleCommand.effectGeneration !== undefined) return 'target_changed';
      }
      return await this.relaunch(record, live, record.conversationId, { commandId }) === true ? 'ok' : 'invalid_state';
    } finally {
      live.busy = false;
    }
  }

  /** Resume only the exact exited generation a durable command claimed. */
  async resumeAtGeneration(id: string, expectedGeneration: number, conversationId?: string, commandId?: string): Promise<'ok' | 'target_changed' | 'invalid_state'> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id) ?? this.idle();
    if (record === undefined || (record.processGeneration ?? 0) !== expectedGeneration) return 'target_changed';
    if (record.lifecycle !== 'exited' || live.busy) return 'invalid_state';
    if (commandId !== undefined && record.lifecycleCommand !== undefined && record.lifecycleCommand.commandId !== commandId && record.lifecycleCommand.effectGeneration === undefined) return 'target_changed';
    this.live.set(id, live);
    // reserve before marker persistence can yield to another lifecycle mutation
    live.busy = true;
    const previousMarker = record.lifecycleCommand;
    try {
      // claim one durable marker before the replacing effect
      if (commandId !== undefined) {
        record.lifecycleCommand = { commandId, expectedGeneration };
        if (!await this.save()) {
          // a failed claim cannot remain authoritative in memory
          if (previousMarker === undefined) delete record.lifecycleCommand; else record.lifecycleCommand = previousMarker;
          return 'invalid_state';
        }
        const current = (await this.load()).find(candidate => candidate.id === id);
        // a concurrent Close or target change invalidates the saved claim before any effect
        if (current !== record || (record.processGeneration ?? 0) !== expectedGeneration || record.lifecycleCommand?.commandId !== commandId || record.lifecycleCommand.expectedGeneration !== expectedGeneration || record.lifecycleCommand.effectGeneration !== undefined) return 'target_changed';
      }
      return await this.relaunch(record, live, conversationId ?? record.conversationId, { commandId }) === true ? 'ok' : 'invalid_state';
    } finally {
      live.busy = false;
    }
  }

  /** Stop the Agent's process and leave it Exited, saying why; a resume or restart starts it again. */
  async stop(id: string, reason: string): Promise<boolean> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id) ?? this.idle();
    if (record === undefined || live.busy) return false;
    this.live.set(id, live);
    // its process's last events change nothing now: it ends here as an exit does, its queue waiting for a resume
    live.generation += 1;
    live.connection?.close();
    this.processExited(record, live);
    live.resyncing = false;
    if (record.holder !== undefined) await this.processes.stop(record.holder, record);
    record.holder = undefined;
    Object.assign(record, { lifecycle: 'exited', reason });
    await this.save();
    this.changed(live);
    return true;
  }

  /** The Agent whose current process holds this console MCP token, if any. */
  async tokenHolder(token: string): Promise<StructuredRecord | undefined> {
    const hash = tokenHash(token);
    return (await this.load()).find(record => record.access === hash);
  }

  // start the Agent's process again under a new holder, on `conversationId` when its kind's store
  // still has it (a Conversation never saved starts afresh; one the caller `located` is taken as
  // found), on `model` when given; the old holder window goes first
  private async relaunch(record: StructuredRecord, live: Live, conversationId: string | undefined, { commandId, model: kept, located = false, requireConversation = false }: { commandId?: string; model?: ModelSetting; located?: boolean; requireConversation?: boolean } = {}): Promise<boolean | undefined> {
    live.busy = true;
    let nativeAdmission: NativeQuestionProcessCompatibility | undefined;
    try {
      const place = await this.place(record.placeId);
      if (place === undefined) return false;
      const history = structuredAdapterFor(record.kind)?.conversations;
      // an exact restart requires a valid history identity before looking for it
      if (requireConversation && (conversationId === undefined || history?.validId(conversationId) !== true)) return false;
      const resume = conversationId === undefined || !located && await history?.locate(conversationId, record.home, this.conversationEnvironment(record.kind)) === undefined ? undefined : conversationId;
      // exact restarts must not turn missing history into a fresh session or end newer work
      if (requireConversation && (resume === undefined || record.conversationId !== resume || live.working || live.questions.length > 0 || live.compacting || live.resyncing)) return false;
      // a replacement needs current installed proof before it can touch the existing holder
      const model = kept ?? (resume === undefined && record.role === 'conductor' ? this.conductor?.model : undefined) ?? (structuredAdapterFor(record.kind)?.launchSetsModel === true ? record.model : undefined);
      const nativeKind = record.kind === 'codex' || record.kind === 'omx';
      nativeAdmission = nativeKind ? await this.processes.admitNative?.(record.kind as 'codex' | 'omx', place, model, record.security).catch(error => {
        // refuse before closing the source and retain the reviewed trust action
        if (record.kind === 'omx' && error instanceof NativeQuestionAdmissionError && error.reason === 'omx_hook_trust_required') throw error;
        return undefined;
      }) : undefined;
      if (nativeKind && nativeAdmission === undefined) return false;
      // the old process's last events (its exit) are not this Agent's any more
      live.generation += 1;
      live.connection?.close();
      this.endScripts(live);
      if (record.holder !== undefined) await this.processes.stop(record.holder, record);
      record.holder = undefined;
      record.lifecycle = 'starting';
      delete record.reason;
      Object.assign(live, { working: false, questions: [], steers: [], guarded: false, connection: undefined, stderr: undefined, background: undefined });
      live.status.clear();
      // a Conductor's fresh Conversation starts on its configured model, and a kind whose resume
      // does not restore its model goes on with the Agent's
      const started = await this.start(record, live, { id: record.id, kind: record.kind, place, ...(resume === undefined ? {} : { resume }), ...(model === undefined ? {} : { model }), ...(nativeAdmission === undefined ? {} : { nativeAdmission }) }, commandId);
      // one that did not start, or did not report in, stays Exited, so it can be resumed again
      if (started === undefined || (record.lifecycle as AgentLifecycle) === 'failed') {
        record.lifecycle = 'exited';
        record.reason ??= live.refusal === 'omx_hook_trust_required' ? live.refusal : 'It could not be started again.';
        const marker = record.lifecycleCommand;
        // clear a known no-effect marker for a later command
        if (marker !== undefined && marker.commandId === commandId && marker.effectGeneration === undefined) delete record.lifecycleCommand;
        await this.save();
        this.changed(live);
        // retain the exited record before exposing a trust refusal
        if (live.refusal === 'omx_hook_trust_required') throw new NativeQuestionAdmissionError(live.refusal);
        return false;
      }
      return started;
    } finally {
      // the replacement preflight cannot be reused after this operation
      if (nativeAdmission !== undefined) this.processes.releaseNative?.(nativeAdmission);
      live.busy = false;
    }
  }

  // Start a process for the record and wait for its launch report: true once started (it may
  // then have failed to report in), false when it was closed meanwhile, undefined when no process
  // started. Events from an earlier process of the same Agent are ignored.
  private async start(record: StructuredRecord, live: Live, launch: Omit<StructuredLaunch, 'sandboxed' | 'nonce'>, commandId?: string): Promise<boolean | undefined> {
    const generation = live.generation += 1;
    // each process reports in under its own nonce, Sandboxed as the Agent was launched; a
    // Conductor's, and an Agent's whose kind takes the console's tools by token, gets its own
    // console token, and the one before it no longer works
    live.nonce = randomBytes(16).toString('base64url');
    delete live.refusal;
    const tools = this.toolsFor(record);
    if (this.byToken(record) && (record.role === 'conductor' || tools.tools !== undefined)) {
      live.access = `${consoleTokenPrefix}${randomBytes(32).toString('base64url')}`;
      record.access = tokenHash(live.access);
    } else delete record.access;
    const reported = new Promise<boolean>(resolve => {
      live.reported = resolve;
      setTimeout(() => resolve(false), this.options.reportTimeoutMs ?? 30_000).unref();
    });
    const started = await this.processes.start({ ...launch, sandboxed: record.sandboxed, ...(record.security === undefined ? {} : { security: record.security }), nonce: live.nonce, ...(record.role === undefined ? {} : { role: record.role }), ...tools }, event => this.observe(record, live, generation, event)).catch(error => {
      // keep only the reviewed launch refusal and hide private process errors
      if (record.kind === 'omx' && error instanceof NativeQuestionAdmissionError && error.reason === 'omx_hook_trust_required') live.refusal = error.reason;
      return undefined;
    });
    // closed while it started: nothing may keep running for it
    if (this.live.get(record.id) !== live || live.generation !== generation) {
      if (started !== undefined) { started.connection.close(); await this.processes.stop(started.holder, record); started.releaseAdmission?.(); }
      return false;
    }
    if (started === undefined) return undefined;
    // shown once the process says which Conversation it is on, which clears earlier notices
    if (started.notice !== undefined) live.launchNotice = started.notice;
    const persisted = await this.adopt(record, live, started);
    // a native child cannot become live without a durable holder/proof receipt
    if (started.releaseAdmission !== undefined && !persisted) {
      await this.fail(record, live, 'Its native holder proof could not be persisted.', true);
      started.releaseAdmission();
      return true;
    }
    started.releaseAdmission?.();
    // persist one durable effect generation only after a new process was adopted
    record.processGeneration = (record.processGeneration ?? 0) + 1;
    record.turnState = 'idle';
    record.turnUncertain = false;
    delete record.turnNativeId;
    delete record.turnNativeRevision;
    delete record.turnConversationId;
    // bind the observed generation to the command that caused it
    if (commandId !== undefined) record.lifecycleCommand = { commandId, expectedGeneration: record.processGeneration - 1, effectGeneration: record.processGeneration };
    await this.save();
    if (await reported) { if (await this.grantAccess(record, live, tools.tools?.instructions)) await this.noteUnreachableModels(record, live); }
    else if (record.lifecycle === 'starting') await this.fail(record, live, live.refusal ?? 'Its process did not report in after starting.', true);
    return true;
  }

  /**
   * Reconnect to the processes of the live Agents this console drove before it restarted (ADR
   * 0016): each holder replays the lines read since the Agent's last idle point, so a Turn in
   * flight completes. An Agent whose process is gone is Exited. One with no process (Exited,
   * failed, or launched by a console that stopped before it reported in) shows its stderr again.
   */
  async reattach(): Promise<void> {
    await Promise.all((await this.load()).filter(record => record.holder !== undefined && !this.live.has(record.id)).map(async record => {
      const live = this.idle();
      this.live.set(record.id, live);
      live.resyncing = record.lifecycle === 'live';
      // only a live process this console reattaches to keeps its console token, and an ordinary
      // Agent's only while Agents may use the console's tools
      if (record.role !== 'conductor' && this.agentTools === undefined) delete record.access;
      if (record.lifecycle !== 'live') {
        delete record.access;
        if (record.lifecycle === 'starting') record.lifecycle = 'exited';
        await this.save();
        await this.readStderr(record, live);
        return;
      }
      // rotate a bridged sandbox before attach when this console cannot prove it is current
      if (await this.rotateStaleSandbox(record, live)) return;
      // a Conductor an older console gave a token over `/mcp` starts again, to be served over its protocol
      if (record.role === 'conductor' && record.access !== undefined && !this.byToken(record)) { await this.replaceProcess(record, live, 'The console now serves its tools over its protocol'); return; }
      const generation = live.generation += 1;
      // a deploy may have raised the minimum: an older process restarts once idle
      const minimum = structuredAdapterFor(record.kind)?.pinned()?.version;
      live.offPin = record.version !== undefined && minimum !== undefined && !meetsMinimumVersion(record.version, minimum);
      const attached = await this.processes.attach(record.holder!, record.kind, event => this.observe(record, live, generation, event), { cwd: record.home, ...(record.conversationId === undefined ? {} : { conversation: record.conversationId }), ...(record.role === undefined ? {} : { role: record.role }), ...this.toolsFor(record) }).catch(() => undefined);
      if (this.live.get(record.id) !== live || live.generation !== generation) { attached?.connection.close(); return; }
      if (attached === undefined) {
        record.lifecycle = 'exited';
        delete record.access;
        await this.save();
        await this.readStderr(record, live);
        return;
      }
      await this.adopt(record, live, attached);
      // its state may have arrived before it was adopted
      this.restartOffPin(record, live);
      // native replay must reconcile through thread/resume, not assume unseen input
      if (record.kind !== 'codex' && record.kind !== 'omx' && (attached.dropped ?? 0) > 0) {
        record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
        record.turnState = 'unknown';
        record.turnUncertain = true;
        await this.save();
        this.notice(live, `The console missed ${attached.dropped} lines of this Agent's output while it restarted. If a question was asked then, it is waiting unseen: cancel the Turn if it does not finish.`, 'warning');
      }
    }));
  }

  // stop an old bridged sandbox before it can retain access, then relaunch the same Agent safely
  private async rotateStaleSandbox(record: StructuredRecord, live: Live): Promise<boolean> {
    const holder = record.holder;
    const bridged = holder?.host === true || process.env.RAC_HOST_TMUX_DIR !== undefined;
    // native and unsandboxed processes, and kinds the console does not sandbox, keep their normal reattach path
    if (holder === undefined || !bridged || !record.sandboxed || structuredAdapterFor(record.kind)?.sandbox !== true) return false;
    const current = await this.processes.sandboxGeneration?.(record.kind).catch(() => undefined);
    // only the exact current generation may keep running across a deploy
    if (current !== undefined && holder.sandboxGeneration === current) return false;
    await this.replaceProcess(record, live, 'Its sandbox policy changed');
    return true;
  }

  // stop a process this console must not keep before it can retain access, then relaunch the same Agent
  private async replaceProcess(record: StructuredRecord, live: Live, why: string): Promise<void> {
    const holder = record.holder!;
    // invalidate console access before waiting for the old host process to stop
    delete record.access;
    await this.save();
    live.generation += 1;
    live.connection?.close();
    this.endScripts(live);
    try {
      await this.processes.stop(holder, record);
    } catch (error) {
      // retain the holder authority for an operator retry while keeping its console access revoked
      record.lifecycle = 'failed';
      record.reason = `${why}, but its old process could not be stopped: ${error instanceof Error ? error.message : String(error)}`;
      await this.save();
      this.changed(live);
      return;
    }
    record.holder = undefined;
    record.lifecycle = 'exited';
    record.reason = `${why} and its process was stopped.`;
    await this.save();
    live.resyncing = false;
    await this.relaunch(record, live, record.conversationId);
  }

  // drive the Agent through a process it started or reattached to
  private async adopt(record: StructuredRecord, live: Live, process: StructuredProcess): Promise<boolean> {
    live.connection = process.connection;
    live.replyRuntimeGeneration = process.replyRuntimeGeneration;
    live.cursor = process.cursor;
    live.raw = process.raw;
    record.holder = process.holder;
    // finish guards whose initial event preceded connection adoption
    if (live.guarded === true && live.model !== undefined) await this.guardAllowedModels(record, live);
    const persisted = await this.save();
    this.changed(live);
    return persisted;
  }

  // enforce one restored-model policy gate and release delivery only for its process generation
  private guardAllowedModels(record: StructuredRecord, live: Live): Promise<void> {
    const existing = live.modelGuard;
    // concurrent adoption and model events share the same gate
    if (existing !== undefined) return existing;
    const generation = live.generation;
    live.busy = true;
    const guard = this.holdToAllowedModels(record, live).catch(async () => {
      // a replaced or closed process cannot fail its successor
      if (this.live.get(record.id) !== live || live.generation !== generation) return;
      await this.fail(record, live, 'The selected model could not be applied.', true);
    });
    live.modelGuard = guard;
    void guard.finally(() => {
      // only this generation's active guard owns delivery readiness
      if (live.modelGuard !== guard) return;
      delete live.modelGuard;
      if (this.live.get(record.id) !== live || live.generation !== generation) return;
      live.busy = false;
      this.changed(live);
    });
    return guard;
  }

  // Give the Conductor, and a process holding a console token, the console's access over its
  // protocol before it goes live, with what an ordinary Agent is told of its tools; one whose client
  // cannot take it fails. The token is kept nowhere else in the console, only its hash.
  private async grantAccess(record: StructuredRecord, live: Live, instructions?: string): Promise<boolean> {
    const token = live.access;
    delete live.access;
    const conductor = record.role === 'conductor';
    if (token === undefined && !conductor || record.lifecycle !== 'starting') return true;
    const generation = live.generation;
    const endpoint = conductor ? this.conductor?.endpoint : this.agentTools?.endpoint;
    // a Conductor whose kind serves the console's tools itself is given no token, only the go-ahead to serve them
    const granted = endpoint !== undefined && await live.connection?.consoleAccess?.(token === undefined ? undefined : { url: endpoint, token, ...(instructions === undefined ? {} : { instructions }) }).catch(() => false) === true;
    // a process that exited, was replaced or was closed meanwhile has been dealt with
    if (live.generation !== generation || this.live.get(record.id) !== live || record.lifecycle !== 'starting') return false;
    if (!granted) { await this.fail(record, live, conductor ? 'It could not be given the console\'s tools: its sandbox could not be confirmed again, or its kind cannot host the Conductor.' : 'It could not be given the console\'s tools.', true); return false; }
    record.lifecycle = 'live';
    this.idlePoint(record, live);
    this.changed(live);
    return true;
  }

  // restart an Agent below its bundled minimum once it is idle on its Conversation
  private restartOffPin(record: StructuredRecord, live: Live): void {
    if (live.offPin !== true || live.connection === undefined || live.resyncing === true || live.working || live.busy || live.questions.length > 0) return;
    live.offPin = false;
    void this.relaunch(record, live, record.conversationId).catch(error => { console.error(`[structured] ${record.id} could not restart on the bundled minimum version:`, error); });
  }

  // where a restarted console would reconnect from: the lines read through this idle point
  private idlePoint(record: StructuredRecord, live: Live): void {
    if (record.holder !== undefined && live.cursor !== undefined) record.holder = { ...record.holder, read: live.cursor() };
    void this.save();
  }

  // what this console knows of an Agent it has no process for yet
  private idle(): Live {
    return { generation: 0, working: false, busy: false, questions: [], steers: [], offers: 0, transcript: [], previewOrder: new Map(), previewRevision: 0, replySourceGeneration: 0, observedAt: new Map(), revision: 0, status: new Map(), noticeCount: 0, notices: [] };
  }


  /**
   * Deliver a prompt as a Turn: only to a live Agent that is not already working (`busy` until
   * then, as is one not live). A prompt from the queue is marked so in the transcript.
   */
  async deliver(id: string, prompt: string, { queued = false, label }: { queued?: boolean; label?: PromptLabel } = {}): Promise<PromptDisposition | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    if (record === undefined) return undefined;
    const live = this.live.get(id);
    if (record.lifecycle !== 'live' || live?.connection === undefined || live.working || live.busy || live.resyncing === true) return 'busy';
    live.busy = true;
    live.queuedNext = queued;
    live.labelNext = label;
    // the Turn this prompt starts settles afresh, and an offered draft is spent
    live.turn = undefined;
    live.draft = undefined;
    try {
      const connection = live.connection;
      const delivery = await connection.deliver(prompt);
      if (delivery !== 'started') { live.queuedNext = undefined; live.labelNext = undefined; }
      // bind a successful native delivery even before its echoed start event
      if (delivery === 'started') this.observeTurnEvent(record, { type: 'started' });
      // a process that went with the prompt unanswered refused nothing: the queue waits for a resume
      return delivery === 'refused' && live.connection !== connection ? 'busy' : delivery;
    } finally { live.busy = false; }
  }

  /** Steer a working Agent only while its caller's freshly sampled Turn guard still holds. */
  async steer(id: string, prompt: string, mayDispatch?: () => boolean): Promise<'sent' | 'unsupported' | 'refused'> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    if (record === undefined || structuredAdapterFor(record.kind)?.steers !== true) return 'unsupported';
    const live = await this.connected(id);
    if (live === undefined || !live.working) return 'refused';
    // recheck ownership after lookup and immediately before the transport effect
    if (mayDispatch?.() === false || !await live.connection.steer(prompt)) return 'refused';
    live.draft = undefined;
    return 'sent';
  }

  /**
   * Cancel a working Agent's Turn: the Turn is aborted, with the pending steers its protocol
   * drops (Claude keeps the ones it still runs as a Turn of their own). The dropped steers go to
   * `returned`, or are offered for the composer when nobody asked for them.
   */
  async interrupt(id: string, returned?: (steers: string[]) => void, mayDispatch?: () => boolean): Promise<InterruptOutcome> {
    const live = await this.connected(id);
    if (live === undefined) return 'unavailable';
    if (!live.working) return 'not-working';
    // recheck ownership after lookup and immediately before the transport effect
    if (mayDispatch?.() === false) return 'unavailable';
    const steers = await live.connection.cancel();
    if (steers === undefined) return 'unavailable';
    if (returned !== undefined) returned(steers);
    else if (steers.length > 0) this.offer(live, steers.join('\n\n'));
    return 'ok';
  }

  private offer(live: Live, text: string): void {
    live.draft = { id: live.offers += 1, text };
    this.changed(live);
  }

  /**
   * Answer one of a live Agent's open questions, or dismiss it. Only the `operator` answering in
   * the console itself grants a permission question; any answer may refuse one.
   */
  async answer(id: string, questionId: string, answer: QuestionAnswer, operator = false): Promise<boolean> {
    const live = await this.connected(id);
    const question = live?.questions.find(candidate => candidate.id === questionId);
    if (live === undefined || question === undefined || question.nativeFields !== undefined || !answerFits(question, answer) || question.permission === true && answer === 0 && !operator || !await live.connection.answer(questionId, answer, operator)) return false;
    this.closeQuestion(live, questionId);
    return true;
  }

  // native question sets are one controlled-browser operation, not independent legacy answers
  async answerNative(id: string, questionId: string, answers: Record<string, string>, operator = false): Promise<boolean> {
    const live = await this.connected(id);
    const question = live?.questions.find(candidate => candidate.id === questionId);
    const fields = question?.nativeFields;
    // reject partial, foreign, or non-operator answers before touching the protocol
    if (!operator || live?.busy || live?.connection.answerNative === undefined || fields === undefined || Object.keys(answers).length !== fields.length || !fields.every(field => Object.hasOwn(answers, field.id) && typeof answers[field.id] === 'string' && answers[field.id]!.length <= 8192 && answers[field.id]!.trim() !== '' && (field.options.length === 0 || field.isOther || field.options.some(option => option.label === answers[field.id])))) return false;
    // the authoritative native resolution event, not local submission, closes the question
    return await live.connection.answerNative(questionId, answers, true);
  }

  // a live Agent this console holds a connection to
  private async connected(id: string): Promise<(Live & { connection: StructuredConnection }) | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    return record?.lifecycle === 'live' && live?.connection !== undefined ? live as Live & { connection: StructuredConnection } : undefined;
  }

  // expose one content-free durable native turn frontier
  private async turnMark(id: string): Promise<{ baselineCompletion?: string }> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    // omit a mark for a vanished structured target
    if (record === undefined) return {};
    const frontier = {
      processGeneration: record.processGeneration ?? 0,
      conversationId: record.conversationId ?? null,
      turnRevision: record.turnRevision ?? 0,
      turnEventRevision: record.turnEventRevision ?? 0,
      state: record.turnState ?? 'idle',
      uncertain: record.turnUncertain === true
    };
    return { baselineCompletion: `${structuredTurnMarkPrefix}${JSON.stringify(frontier)}` };
  }

  private closeQuestion(live: Live, questionId: string): void {
    const before = live.questions.length;
    live.questions = live.questions.filter(candidate => candidate.id !== questionId);
    // a brief native dialog cannot resurrect an earlier suggestion source
    if (live.questions.length !== before) { live.replySourceGeneration += 1; this.changed(live); }
  }

  /**
   * The structured Agents' Transport for the queue policy: a prompt is delivered as a Turn, and
   * the Turn is read from the events its protocol client reported. A busy Agent leaves the prompt
   * queued; an outright refusal holds the queue, which becomes Notes. Nothing here is held by a
   * reset or recovered after a restart.
   */
  readonly turns: StructuredTurnTransport = {
    owns: async id => await this.has(id),
    target: async id => {
      const agent = (await this.agents()).find(candidate => candidate.id === id);
      return agent === undefined ? undefined : { agent };
    },
    gate: async () => 'none',
    held: () => false,
    mark: async agent => await this.turnMark(agent.id),
    deliver: async (id, prompt, attachments, options) => {
      // a kind that reads `@path` takes the files staged in its home, named under the prompt
      const home = attachments.length === 0 ? undefined : await this.agent(id).then(agent => agent !== undefined && structuredAdapterFor(agent.kind)?.attachments === true ? agent.home : undefined);
      const staged = home === undefined ? [] : await stagePromptAttachments(home, attachments);
      if (staged === undefined) return { status: 'refused' };
      const sent = withAttachedFiles(prompt, staged.map(path => `@${path}`));
      const delivery = await this.deliver(id, sent, { queued: options.waited === true, ...(options.sender?.label === undefined ? {} : { label: options.sender.label }) });
      if (home !== undefined && (delivery === undefined || delivery === 'busy' || delivery === 'refused')) await removeStagedAttachments(home, staged);
      if (delivery === undefined) return { status: 'refused' };
      if (delivery === 'busy') return { status: 'busy' };
      return delivery === 'refused' ? { status: 'held' } : { status: 'submitted', instant: delivery === 'handled', prompt: sent };
    },
    observe: async agent => {
      const live = this.live.get(agent.id);
      return live?.working === true ? { type: 'started', mark: await this.turnMark(agent.id) } : live?.turn;
    },
    // work the queue adopted while a reattached Agent resynced ended without a Turn: release it
    externalReset: async id => { const live = this.live.get(id); return live !== undefined && !live.working && live.resyncing !== true; },
    // after a console restart, the answer to a prompt whose Turn settled once the console reattached
    recoverAnswer: async (id, entries) => {
      const live = this.live.get(id);
      if (live?.resyncing === true) return 'pending';
      const entry = live?.turn?.type === 'settled' ? entries.find(candidate => candidate.answer === undefined && candidate.text === live.prompt) : undefined;
      return entry === undefined || live?.turn?.type !== 'settled' ? 'settled' : { entryId: entry.id, text: live.turn.message, correlation: 'exact' };
    },
    clearDraft: async () => true,
    answer: async (id, questionId, answer, operator) => await this.answer(id, questionId, answer, operator),
    // a working Agent's latest answer may be partial, so none is given until its Turn ends
    latestAnswer: async id => this.live.get(id)?.working === true ? undefined : this.live.get(id)?.transcript.filter((item): item is Extract<TranscriptItem, { kind: 'message' }> => item.kind === 'message' && item.role === 'assistant').at(-1)?.text,
    recentLines: async (id, rows) => {
      if (!await this.has(id)) return undefined;
      const lines = (this.live.get(id)?.transcript ?? []).flatMap(item => transcriptText(item)?.split('\n') ?? []);
      return { text: lines.slice(-rows).join('\n'), older: lines.length > rows };
    },
    previewOutput: async (id, rows, expectedIdentity) => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id);
      const agent = record === undefined ? undefined : this.projectAgent(record);
      // hide transcript state until this exact process's native history proves the current conversation
      if (record?.conversationId === undefined || live === undefined || live.resyncing === true || live.historyConversationId !== record.conversationId || live.historyGeneration !== live.generation || expectedIdentity !== undefined && (agent === undefined || screensaverRuntimeIdentity(agent, 'output') !== expectedIdentity)) return undefined;
      return structuredPreview(live, rows);
    },
    previewAnswer: async (id, expectedIdentity) => {
      const record = (await this.load()).find(candidate => candidate.id === id);
      const live = this.live.get(id);
      const agent = record === undefined ? undefined : this.projectAgent(record);
      // hide answers until this exact process's native history proves the current conversation
      if (record?.conversationId === undefined || live === undefined || live.working || live.resyncing === true || live.historyConversationId !== record.conversationId || live.historyGeneration !== live.generation || expectedIdentity !== undefined && (agent === undefined || screensaverRuntimeIdentity(agent, 'response') !== expectedIdentity)) return undefined;
      const completed = live.previewAnswer;
      // prefer the protocol's canonical completed answer for this conversation
      if (completed?.conversationId === record.conversationId && completed.generation === live.generation && completed.text.trim() !== '') return completed.text;
      return undefined;
    },
    steer: async (id, prompt, mayDispatch) => await this.steer(id, prompt, mayDispatch),
    interrupt: async (id, returned, mayDispatch) => await this.interrupt(id, returned, mayDispatch),
    close: async id => await this.close(id)
  };

  /** Start a new Conversation in place while the Agent is idle; it keeps the model and Effort. */
  async newConversation(id: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ record, live, connection }) => {
      if (!await connection.newConversation()) return false;
      await this.holdToAllowedModels(record, live);
      return record.lifecycle === 'live';
    });
  }

  /**
   * Switch to one of the kind's Conversations while idle, restoring its model if allowed: in place,
   * or for a kind that cannot, by restarting its process on it on the model it was on, keeping the
   * Agent's id and queue. A restart that fails leaves the Agent Exited, and the switch refused.
   */
  async switchConversation(id: string, conversationId: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ record, live, connection }) => {
      const reference = await structuredAdapterFor(record.kind)?.conversations.locate(conversationId, record.home, this.conversationEnvironment(record.kind));
      if (reference === undefined) return false;
      if (connection.switchConversation === undefined) return await this.relaunch(record, live, conversationId, { located: true, ...(live.model === undefined ? {} : { model: live.model }) }) === true && record.lifecycle === 'live';
      if (!await connection.switchConversation(reference)) return false;
      await this.holdToAllowedModels(record, live);
      return record.lifecycle === 'live';
    });
  }

  /** Name the current Conversation while the Agent is idle. */
  async rename(id: string, name: string): Promise<'ok' | StructuredRefusal> {
    return await this.whileIdle(id, async ({ connection }) => await connection.renameConversation(name));
  }

  /**
   * Compact the Conversation while the Agent is idle (its kind marks the transcript); a refusal
   * carries the Agent's reason. Prompts wait in the queue meanwhile. `state` is read only
   * once the Agent is held, so it is as current as it can be.
   */
  async compact(id: string, { instructions, state }: { instructions?: string; state?: () => Promise<string> } = {}): Promise<'ok' | Exclude<StructuredRefusal, 'refused'> | { refused: string }> {
    let reason = 'The agent did not compact.';
    const outcome = await this.whileIdle(id, async ({ live, connection }) => {
      // not a Turn, so the Agent is not working, but prompts wait on it all the same
      live.compacting = true;
      this.changed(live);
      try {
        // a summary without the console's state is still worth having
        const known = await state?.().catch((error: unknown) => { console.error('[structured] the state for a compaction could not be read:', error); return undefined; });
        const request: CompactRequest = { ...(instructions === undefined ? {} : { instructions }), ...(known === undefined ? {} : { state: known }) };
        const refusal = await connection.compact(request);
        if (refusal !== undefined) reason = refusal;
        return refusal === undefined;
      } finally { live.compacting = false; }
    });
    // queued prompts held back meanwhile can go now
    this.changed();
    return outcome === 'refused' ? { refused: reason } : outcome;
  }

  /** How many tokens the Agent's context holds now, when its kind says; unknown again right after a compaction. */
  contextTokens(id: string): number | undefined { return this.live.get(id)?.usage?.contextTokens; }

  /** The Allowed models the Agent can reach, in the operator's order, and the one it is on. */
  async models(id: string): Promise<{ models: ModelInfo[]; current?: ModelSetting } | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    if (record === undefined || live?.connection === undefined || record.lifecycle !== 'live') return undefined;
    // an empty list may be a failed read, so it is read again next time
    const reachable = live.models ?? await live.connection.models();
    if (reachable.length > 0) live.models = reachable;
    return { models: this.anyListed(record.kind) ? reachable : this.allowed(record.kind).flatMap(entry => reachable.find(model => model.id === entry.model) ?? []), ...(live.model === undefined ? {} : { current: live.model }) };
  }

  /** The commands the live Agent's process lists itself; undefined when it is not live or its client cannot list them. */
  async commands(id: string): Promise<PromptCommand[] | undefined> {
    return await this.live.get(id)?.connection?.commands?.();
  }

  // with no Allowed models configured, whether the kind's Agents may take any model their client lists
  private anyListed(kind: AgentKind): boolean {
    return this.options.allowedModels?.(kind) === undefined && structuredAdapterFor(kind)?.modelsWithoutPolicy === true;
  }

  /**
   * Switch the Agent's model or Effort between Turns: only to an Allowed model (or, for a kind that
   * allows it with none configured, one its client lists), at the Effort asked for, else the
   * entry's default, else the current one. A kind whose Effort is set at launch restarts on the
   * Conversation to take a new one. The transcript marks the change.
   */
  async setModel(id: string, setting: ModelSetting): Promise<'ok' | 'not-allowed' | StructuredRefusal> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const listed = record !== undefined && this.anyListed(record.kind) ? await this.models(id) : undefined;
    const entry = record === undefined ? undefined : listed !== undefined ? listed.models.some(model => model.id === setting.model) ? { model: setting.model } : undefined : this.allowed(record.kind).find(candidate => candidate.model === setting.model);
    if (record !== undefined && entry === undefined) return 'not-allowed';
    // the Conductor runs on its configured model
    if (record?.role === 'conductor') return 'refused';
    return await this.whileIdle(id, async ({ record, live, connection }) => {
      const previous = live.model;
      const effort = setting.effort ?? entry?.effort ?? previous?.effort;
      const adapter = structuredAdapterFor(record.kind);
      if (adapter?.launchSetsModel === true && effort !== undefined && effort !== previous?.effort) {
        // a steer the CLI still holds would be lost with its process
        if (live.steers.length > 0) return false;
        const offered = (live.models ?? await connection.models()).find(model => model.id === setting.model)?.efforts ?? [];
        if (!offered.includes(effort)) { this.notice(live, `${this.modelName(live, setting.model)} offers no effort ${effort}.`, 'warning'); return false; }
        // the Conversation goes on only once it has been saved, as after its first prompt
        const resumed = record.conversationId !== undefined && await adapter.conversations.locate(record.conversationId, record.home, this.conversationEnvironment(record.kind)) !== undefined;
        const restarted = await this.relaunch(record, live, resumed ? record.conversationId : undefined, { located: resumed, model: { model: setting.model, effort } }) === true && record.lifecycle === 'live';
        if (restarted) this.notice(live, `Model → ${this.modelName(live, setting.model)}, effort ${effort}: restarted ${resumed ? 'on the Conversation' : 'on a new Conversation, as the current one had not been saved yet'}`);
        return restarted;
      }
      if (!await connection.setModel({ model: setting.model, ...(effort === undefined ? {} : { effort }) })) return false;
      // the Effort the Agent reports it is on, which a kind that cannot change it live keeps
      const now = live.model?.effort;
      this.notice(live, previous?.model === setting.model ? `Effort → ${now ?? 'default'}` : `Model → ${this.modelName(live, setting.model)}${now === undefined ? '' : `, effort ${now}`}`);
      return true;
    });
  }

  /**
   * Close an Agent: stop its process, remove its holder and forget it. The Conductor is closed only
   * when it is `retired` (its configuration removed), never by an operation on Agents.
   */
  async close(id: string, { retired = false } = {}): Promise<boolean> {
    const records = await this.load();
    const record = records.find(candidate => candidate.id === id);
    if (record === undefined || record.role === 'conductor' && !retired) return false;
    // never erase an exact native holder receipt before its process has actually stopped
    if ((record.kind === 'codex' || record.kind === 'omx') && record.holder !== undefined) {
      const live = this.live.get(id);
      if (live?.busy) return false;
      if (live !== undefined) live.busy = true;
      try {
        if (!await this.save()) throw new Error('The native holder could not be safely recorded before Close.');
        // retain the connection and visible question on a failed exact-holder stop
        await this.processes.stop(record.holder, record);
        live?.connection?.close();
        record.lifecycle = 'exited';
        const index = records.indexOf(record);
        records.splice(index, 1);
        if (!await this.save()) {
          records.splice(index, 0, record);
          throw new Error('The native holder stopped, but its closed record could not be written.');
        }
        this.live.delete(id);
        this.changed();
        return true;
      } finally { if (live !== undefined) live.busy = false; }
    }
    // nothing is stopped or forgotten until the Close is recorded: an Agent whose Close cannot be
    // written stays, its queue with it
    const index = records.indexOf(record);
    records.splice(index, 1);
    if (!await this.save()) {
      records.splice(index, 0, record);
      throw new Error(`The Agent could not be closed: ${this.file} could not be written.`);
    }
    this.live.get(id)?.connection?.close();
    this.live.delete(id);
    if (record.holder !== undefined) await this.processes.stop(record.holder, record);
    this.changed();
    return true;
  }

  async has(id: string): Promise<boolean> {
    return (await this.load()).some(record => record.id === id);
  }

  /** The dashboard's view of every structured Agent, at its Place. */
  async agents(): Promise<Agent[]> {
    return (await this.load()).map(record => this.projectAgent(record));
  }

  // project the same process identity for dashboard tokens and transport reads
  private projectAgent(record: StructuredRecord): Agent {
    const live = this.live.get(record.id);
    const lifecycle = record.lifecycle;
    const current = live?.model;
    const name = current === undefined ? undefined : live?.models?.find(model => model.id === current.model)?.name;
    const questions = (live?.questions ?? []).map(shaped);
    // one resyncing after a reattach may be working: nothing takes it to have finished
    const attention = questions.length > 0 ? 'question' : live?.working === true || live?.resyncing === true ? 'working' : 'finished';
    const model = current === undefined ? undefined : { id: current.model, ...(name === undefined ? {} : { name }), ...(current.effort === undefined ? {} : { effort: current.effort }) };
    const recoveryProcessKey = tokenHash(JSON.stringify([record.processGeneration ?? 0, live?.generation ?? 0, record.holder?.pid ?? null, record.holder?.startTime ?? null]));
    return { id: record.id, transport: 'structured', panel: agentPanel('structured'), home: record.home, title: '', kind: record.kind, attention, placeId: record.placeId, recoveryProcessKey, ...(record.sandboxed ? { sandboxed: true } : {}), ...(record.conversationId === undefined ? {} : { conversationId: record.conversationId }), ...(questions[0] === undefined ? {} : { question: questions[0] }), ...(typeof record.origin === 'object' && 'conductor' in record.origin ? { spawnedBy: record.origin.conductor } : {}), structured: { lifecycle, ...(live?.desiredModel !== undefined || live?.modelGuard !== undefined ? { preparing: true as const } : {}), ...(record.role === undefined ? {} : { role: record.role }), ...(record.reason === undefined ? {} : { reason: record.reason }), revision: live?.revision ?? 0, ...(live?.conversationName === undefined ? {} : { conversationName: live.conversationName }), ...(model === undefined ? {} : { model }), switchable: record.role === undefined && record.kind !== 'codex' && record.kind !== 'omx' && (this.allowed(record.kind).length > 0 || this.anyListed(record.kind)), ...(questions.length === 0 ? {} : { questions }), ...(live === undefined || live.steers.length === 0 ? {} : { steers: live.steers }), ...(live?.draft === undefined ? {} : { draft: live.draft }), ...(live?.compacting === true ? { compacting: true } : {}), ...(live?.background === undefined ? {} : { background: live.background }) } };
  }

  async agent(id: string): Promise<Agent | undefined> {
    return (await this.agents()).find(agent => agent.id === id);
  }

  /** capture one immutable current structured reply source */
  async replySuggestionSource(id: string): Promise<ReplySuggestionSource | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    // only one finished exact supported Conversation may leave this boundary
    if (record === undefined || record.kind !== 'pi' && record.kind !== 'claude' || record.lifecycle !== 'live' || live?.connection === undefined || live.working || live.busy || live.resyncing === true || live.questions.length > 0 || record.conversationId === undefined || live.historyConversationId !== record.conversationId || live.model === undefined || live.nativeModel === undefined) return undefined;
    const generation = live.replySourceGeneration;
    const processGeneration = record.processGeneration ?? 0;
    const conversationId = record.conversationId;
    const model = { ...live.model };
    const native = { ...live.nativeModel };
    const allowed = this.options.allowedModels?.(record.kind);
    // saved efforts are launch defaults while native state proves the active effort
    if (allowed === undefined || !allowed.some(entry => entry.model === model.model)) return undefined;
    const messages = this.replySuggestionMessages(live.transcript);
    // the latest complete assistant question is the source head
    if (messages === undefined || messages.at(-1)?.role !== 'assistant') return undefined;
    const latest = messages.at(-1)!;
    // pi retains its exact physical route and runtime generation contract
    if (record.kind === 'pi') {
      const runtimeGeneration = live.replyRuntimeGeneration;
      const slash = model.model.indexOf('/');
      // require current-console provenance and one physical provider-qualified route
      if (runtimeGeneration === undefined || slash <= 0 || slash === model.model.length - 1 || native.id !== model.model || native.provider !== model.model.slice(0, slash) || native.api === undefined || native.api === 'pi-virtual' || native.baseUrl === undefined) return undefined;
      const identity = createHash('sha256').update(JSON.stringify([record.id, processGeneration, runtimeGeneration, conversationId, generation, model, native.provider, native.id, native.api, native.baseUrl, latest.id, latest.text])).digest('base64url');
      return { kind: 'pi', transport: 'structured', agentId: record.id, identity, sourceGeneration: generation, processGeneration, runtimeGeneration, conversationId, model, nativeModel: { provider: native.provider, id: model.model.slice(slash + 1), api: native.api, baseUrl: native.baseUrl }, messages };
    }
    const holder = record.holder;
    const connection = live.connection;
    // claude requires explicit effort, a resolved native id and one holder process lifetime
    if (model.effort === undefined || native.provider !== 'anthropic' || native.id === '' || holder?.pid === undefined || holder.startTime === undefined) return undefined;
    const scope = await nativeReplyScope('claude', { pid: holder.pid, startTime: holder.startTime }, process.env, conversationId, 'structured');
    const current = (await this.load()).find(candidate => candidate.id === id);
    const now = this.live.get(id);
    // asynchronous account proof cannot authorize a changed process or source head
    if (scope === undefined || current !== record || now !== live || record.lifecycle !== 'live' || live.connection !== connection || live.replySourceGeneration !== generation || (record.processGeneration ?? 0) !== processGeneration || record.conversationId !== conversationId || live.historyConversationId !== conversationId || live.working || live.busy || Boolean(live.resyncing) || live.questions.length > 0 || live.model?.model !== model.model || live.model.effort !== model.effort || live.nativeModel?.provider !== native.provider || live.nativeModel.id !== native.id || record.holder?.pid !== holder.pid || record.holder.startTime !== holder.startTime) return undefined;
    const runtimeGeneration = scope.fingerprint;
    const identity = createHash('sha256').update(JSON.stringify([record.id, processGeneration, runtimeGeneration, conversationId, generation, model, native.provider, native.id, holder.pid, holder.startTime, latest.id, latest.text])).digest('base64url');
    return { kind: 'claude', transport: 'structured', agentId: record.id, identity, sourceGeneration: generation, processGeneration, runtimeGeneration, conversationId, model, nativeModel: { provider: 'anthropic', id: native.id }, nativeScope: scope, messages };
  }

  // select bounded current-Conversation user and assistant prose
  private replySuggestionMessages(items: readonly TranscriptItem[]): ReplySuggestionMessage[] | undefined {
    const messages = items.flatMap((item): ReplySuggestionMessage[] => item.kind === 'message' && (item.role === 'user' || item.role === 'assistant') ? [{ id: item.id, role: item.role, text: item.text }] : []);
    const latest = messages.at(-1);
    // never truncate the live question into a different one
    if (latest?.role !== 'assistant' || latest.text.length === 0 || latest.text.length > 20_000 || Buffer.byteLength(latest.text, 'utf8') > 32 * 1_024) return undefined;
    const selected: ReplySuggestionMessage[] = [];
    let bytes = 0;
    // retain the newest complete messages inside both context limits
    for (let index = messages.length - 1; index >= 0 && selected.length < 12; index -= 1) {
      const message = messages[index]!;
      const size = Buffer.byteLength(message.text, 'utf8');
      if (bytes + size > 32 * 1_024) break;
      selected.unshift({ ...message });
      bytes += size;
    }
    return selected.at(-1)?.id === latest.id ? selected : undefined;
  }

  /** The Davo principal that owns a structured worker, if it is a Davo worker. */
  async workerOwner(id: string): Promise<string | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    return typeof record?.origin === 'object' && 'davo' in record.origin ? record.origin.davo : undefined;
  }

  /** The structured workers owned by one Davo principal without exposing ownership on Agent. */
  async ownedWorkers(owner: string): Promise<Agent[]> {
    const owned = new Set((await this.load()).filter(record => typeof record.origin === 'object' && 'davo' in record.origin && record.origin.davo === owner).map(record => record.id));
    return (await this.agents()).filter(agent => owned.has(agent.id));
  }

  /** The current process generation, used to fence recoverable lifecycle commands. */
  async processGeneration(id: string): Promise<number | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    return record === undefined ? undefined : record.processGeneration ?? 0;
  }

  /** The durable marker for the lifecycle command that last claimed or changed this Agent. */
  async lifecycleCommandMarker(id: string): Promise<StructuredRecord['lifecycleCommand'] | undefined> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    return record?.lifecycleCommand === undefined ? undefined : { ...record.lifecycleCommand };
  }

  /** When this server observed an item, not a provider-authored creation timestamp. */
  transcriptObservedAt(id: string, itemId: string): string | undefined {
    return this.live.get(id)?.observedAt.get(itemId);
  }

  /** The current Conversation's name, as the Agent last reported it. */
  conversationName(id: string): string | undefined {
    return this.live.get(id)?.conversationName;
  }

  /**
   * What an Agent's transcript Panel shows: its latest `limit` items as lines, how many earlier
   * items there are, and its stderr once it failed.
   */
  async transcript(id: string, limit: number): Promise<{ items: TranscriptLine[]; earlier: number; status: AgentStatusLine; stderr?: string } | undefined> {
    if (!await this.has(id)) return undefined;
    const live = this.live.get(id);
    const items = live?.transcript ?? [];
    const shown = items.slice(-limit);
    const status: AgentStatusLine = { extension: [...live?.status.values() ?? []], ...live?.usage };
    return { items: shown.map(transcriptLine), earlier: items.length - shown.length, status, ...(live?.stderr === undefined ? {} : { stderr: live.stderr }) };
  }

  /** The latest lines between the console and the Agent's process (Raw events), oldest first. */
  async rawEvents(id: string): Promise<readonly RawLine[] | undefined> {
    // a console token sent to the process is never shown
    return await this.has(id) ? (this.live.get(id)?.raw?.() ?? []).map(({ from, line }) => ({ from, line: line.replace(consoleTokenPattern, `${consoleTokenPrefix}[redacted]`) })) : undefined;
  }

  /** What the Agent's holder window shows (its process's stderr), and its tmux pane. */
  async holderWindow(id: string): Promise<{ pane: string; text: string } | undefined> {
    const holder = (await this.load()).find(record => record.id === id)?.holder;
    if (holder === undefined) return undefined;
    return { pane: holder.pane, text: await this.processes.stderr(holder, 500).catch(() => undefined) ?? '' };
  }

  /** One transcript item in full, with a tool call's whole output and a script's source. */
  async transcriptItem(id: string, itemId: string): Promise<TranscriptItem | undefined> {
    if (!await this.has(id)) return undefined;
    return this.live.get(id)?.transcript.find(item => item.id === itemId);
  }

  // advance one unique native turn state transition
  private observeTurnEvent(record: StructuredRecord, turn: TurnEvent): void {
    const state = turn.type === 'started' ? 'working' : 'idle';
    // deduplicate holder replay of the last durable transition
    if (record.turnState === state) return;
    record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
    record.turnState = state;
    // assign one monotonic identity at every distinct turn start
    if (state === 'working') record.turnRevision = (record.turnRevision ?? 0) + 1;
    void this.save();
  }

  // bind the active turn to its exact native user item
  private observeNativePrompt(record: StructuredRecord, nativeId: string): void {
    const currentIdentified = record.turnNativeRevision === (record.turnRevision ?? 0);
    const missedStart = record.turnState !== 'working' || currentIdentified && record.turnNativeId !== nativeId;
    // recover a start whose protocol event was unavailable
    if (missedStart) {
      record.turnRevision = (record.turnRevision ?? 0) + 1;
      record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
      record.turnState = 'working';
    }
    const changed = record.turnNativeId !== nativeId || record.turnConversationId !== record.conversationId || record.turnUncertain === true;
    record.turnNativeId = nativeId;
    record.turnNativeRevision = record.turnRevision ?? 0;
    record.turnConversationId = record.conversationId;
    record.turnUncertain = false;
    // persist only a newly proven native identity
    if (changed || missedStart) void this.save();
  }

  // recover the latest exact native turn identity from bounded history
  private observeTurnHistory(record: StructuredRecord, live: Live, items: readonly TranscriptItem[]): void {
    let promptIndex = -1;
    let settledIndex = -1;
    // locate only stable user and terminal item identities
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      if (item.kind === 'message' && item.role === 'user' && item.steer !== true) promptIndex = index;
      if (item.kind === 'settled') settledIndex = index;
    }
    // history without a native prompt cannot resolve missed activity
    if (promptIndex < 0) return;
    const nativeId = items[promptIndex]!.id;
    // reject the previous head replayed before the current active prompt identity
    if (record.turnState === 'working' && record.turnNativeRevision !== (record.turnRevision ?? 0) && nativeId === record.turnNativeId) return;
    // reject a stale same-conversation snapshot that omits the durable native head
    if (record.turnNativeId !== undefined && record.turnNativeRevision === (record.turnRevision ?? 0) && record.turnConversationId === record.conversationId && !items.some(item => item.id === record.turnNativeId)) return;
    const exactState = settledIndex > promptIndex ? 'idle' : live.working ? 'working' : undefined;
    const changedIdentity = record.turnNativeId !== nativeId;
    const changedConversation = record.turnConversationId !== record.conversationId;
    const currentIdentified = record.turnNativeRevision === (record.turnRevision ?? 0);
    const changedState = exactState !== undefined && record.turnState !== exactState;
    // one changed stable head proves at least one missed turn
    if (changedIdentity && !(record.turnState === 'working' && !currentIdentified)) {
      record.turnRevision = (record.turnRevision ?? 0) + 1;
      record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
    }
    record.turnNativeId = nativeId;
    record.turnNativeRevision = record.turnRevision ?? 0;
    record.turnConversationId = record.conversationId;
    // clear uncertainty only when history also proves the latest turn state
    const resolved = exactState !== undefined && record.turnUncertain === true;
    // retain a missed native terminal transition
    if (changedState) record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
    // adopt only the state proven by native history
    if (exactState !== undefined) record.turnState = exactState;
    // release only a fully proven replay gap
    if (resolved) record.turnUncertain = false;
    // persist every recovered frontier change
    if (changedIdentity || changedConversation || changedState || resolved) void this.save();
  }

  private observe(record: StructuredRecord, live: Live, generation: number, event: StructuredEvent): void {
    if (this.live.get(record.id) !== live || live.generation !== generation) return;
    switch (event.type) {
      case 'report':
        if (record.lifecycle !== 'starting' || event.report.nonce !== live.nonce) return;
        // a Sandboxed Agent whose sandbox did not arm never runs (ADR 0004)
        if (record.sandboxed && !event.report.sandbox.engaged) {
          live.refusal = `Its sandbox did not start: ${event.report.sandbox.reason ?? 'no reason given'}`;
          // nothing else may report this process in
          delete live.nonce;
          live.reported?.(false);
          return;
        }
        record.version = event.report.version;
        // the Conductor, and one given a console token (only its hash is on the record), goes live once it holds the console's access
        if (record.access === undefined && record.role !== 'conductor') { record.lifecycle = 'live'; this.idlePoint(record, live); }
        live.reported?.(true);
        break;
      case 'conversation':
        // the console's own notices belong to the Conversation they were made in
        if (record.conversationId !== undefined && record.conversationId !== event.id) live.notices = [];
        // a Conversation is unready until its matching history arrives
        if (record.conversationId !== event.id) { live.historyConversationId = undefined; live.historyGeneration = undefined; live.previewAnswer = undefined; live.replySourceGeneration += 1; }
        record.conversationId = event.id;
        if (live.launchNotice !== undefined) { this.notice(live, live.launchNotice, 'warning'); delete live.launchNotice; }
        live.conversationName = event.name;
        live.resyncing = false;
        void this.save();
        this.restartOffPin(record, live);
        break;
      case 'model':
        // model identity changes retire prior suggestion sources
        if (live.model?.model !== event.current.model || live.model.effort !== event.current.effort || live.nativeModel?.id !== event.native?.id || live.nativeModel?.provider !== event.native?.provider || live.nativeModel?.api !== event.native?.api || live.nativeModel?.baseUrl !== event.native?.baseUrl) live.replySourceGeneration += 1;
        live.model = event.current;
        // an event without authoritative route metadata clears the prior Pi route
        live.nativeModel = event.native === undefined ? undefined : { ...event.native, efforts: [...event.native.efforts] };
        // kept for the next start of a kind whose resume does not restore it; one the record could
        // not be read back with is not kept, and a model reported again unchanged is not saved again
        if (storableModel(event.current) && (record.model?.model !== event.current.model || record.model.effort !== event.current.effort)) {
          record.model = { model: event.current.model, ...(event.current.effort === undefined ? {} : { effort: event.current.effort }) };
          void this.save();
        }
        // the first model a launch reports is held to the Allowed models, as a resume may restore any
        if (live.guarded !== true) {
          live.guarded = true;
          // nothing is delivered until the Agent is on an Allowed model
          live.busy = true;
          // a replay before adoption waits for adopt to supply the connection
          if (live.connection !== undefined) void this.guardAllowedModels(record, live);
        } else if (!live.busy && live.connection !== undefined && this.allowed(record.kind).length > 0 && !this.allowed(record.kind).some(entry => entry.model === event.current.model)) {
          // a model the Agent moved to by itself (a `/model` prompt, a fallback) is held to them too
          void this.guardAllowedModels(record, live);
        }
        break;
      case 'turn':
        // even a cancelled turn retires the earlier idle source
        live.replySourceGeneration += 1;
        this.observeTurnEvent(record, event.turn);
        live.working = event.turn.type === 'started';
        // keep the last proven answer while live output owns the active display
        if (event.turn.type === 'started') live.previewFrontier = live.previewRevision;
        // bind only a nonblank answer the adapter explicitly proved for this process history
        if (event.turn.type === 'settled' && event.previewAnswer !== undefined && event.previewAnswer.trim() !== '' && record.conversationId !== undefined && live.historyConversationId === record.conversationId && live.historyGeneration === live.generation) live.previewAnswer = { conversationId: record.conversationId, generation: live.generation, text: event.previewAnswer };
        if (event.turn.type !== 'started') { live.turn = event.turn; live.resyncing = false; this.endScripts(live); this.idlePoint(record, live); this.restartOffPin(record, live); }
        break;
      case 'steers':
        live.steers = event.pending;
        break;
      case 'question':
        // retire old replies even when a dialog opens and closes between reads
        live.replySourceGeneration += 1;
        live.questions = [...live.questions.filter(candidate => candidate.id !== event.question.id), event.question];
        break;
      case 'question-closed':
        this.closeQuestion(live, event.id);
        return;
      case 'draft':
        this.offer(live, event.text);
        return;

      case 'transcript': {
        let item = event.item;
        // one prompt is delivered at a time, so the next prompt shown (not a steer) is the delivered one
        if (item.kind === 'message' && item.role === 'user' && item.steer !== true) {
          live.prompt = item.text;
          if (live.queuedNext === true) item = { ...item, queued: true };
          if (live.labelNext !== undefined) item = { ...item, label: live.labelNext };
          live.queuedNext = undefined;
          live.labelNext = undefined;
          this.observeNativePrompt(record, item.id);
        }
        if (item.kind === 'tool' && item.source !== undefined && item.parentId === undefined) this.watchScript(record, live, item);
        const index = live.transcript.findIndex(candidate => candidate.id === item.id);
        const previous = index === -1 ? undefined : live.transcript[index];
        // retain the first server-observation time across streaming replacements
        if (index === -1) {
          live.observedAt.set(item.id, new Date().toISOString());
          live.transcript.push(item);
        } else live.transcript[index] = item;
        observePreview(live, item, previous);
        // only authored prose can change suggestion context
        if (item.kind === 'message' && (item.role === 'user' || item.role === 'assistant')) live.replySourceGeneration += 1;
        live.transcript.splice(0, live.transcript.length - maxTranscriptItems);
        // prune observation metadata for transcript entries no longer retained
        const retained = new Set(live.transcript.map(candidate => candidate.id));
        for (const id of live.observedAt.keys()) {
          // discard the timestamp with its removed transcript item
          if (!retained.has(id)) live.observedAt.delete(id);
        }
        for (const id of live.previewOrder.keys()) {
          // keep preview recency bounded to retained transcript items
          if (!retained.has(id)) live.previewOrder.delete(id);
        }
        break;
      }
      case 'history':
        // ignore stale history from a replaced Conversation
        if (event.conversationId !== undefined && event.conversationId !== record.conversationId) return;
        // a history (loaded on a launch or a Conversation change) replaces the transcript, but not the
        // notices the console made for this Conversation since
        live.transcript = [...event.items, ...live.notices].slice(-maxTranscriptItems);
        live.historyConversationId = event.conversationId;
        live.historyGeneration = live.generation;
        live.replySourceGeneration += 1;
        // history protocols provide no source time, so record bounded server observation explicitly
        live.observedAt = new Map(live.transcript.map(item => [item.id, live.observedAt.get(item.id) ?? new Date().toISOString()]));
        resetPreview(live);
        // an active restored turn starts after its latest native prompt
        live.previewFrontier = live.working ? event.activePrompt === false ? live.previewRevision : restoredPreviewFrontier(live) : undefined;
        live.prompt = event.items.filter((item): item is Extract<TranscriptItem, { kind: 'message' }> => item.kind === 'message' && item.role === 'user' && item.steer !== true).at(-1)?.text;
        this.observeTurnHistory(record, live, event.items);
        // history may restore a protocol-proven completed answer without a live turn event
        if (event.previewAnswer !== undefined && event.previewAnswer.trim() !== '' && record.conversationId !== undefined && event.conversationId === record.conversationId) live.previewAnswer = { conversationId: record.conversationId, generation: live.generation, text: event.previewAnswer };
        break;
      case 'status':
        if (event.text === undefined) live.status.delete(event.key); else live.status.set(event.key, event.text);
        break;
      case 'usage':
        live.usage = event.usage;
        break;
      case 'background':
        live.background = event.tasks.length === 0 ? undefined : event.tasks;
        break;
      case 'exited':
        this.processExited(record, live);
        if (record.lifecycle === 'starting') { void this.fail(record, live, 'Its process exited before reporting in.'); return; }
        if (record.lifecycle === 'live') { record.lifecycle = 'exited'; void this.save(); void this.readStderr(record, live); }
        break;
    }
    this.changed(live);
  }

  // A Conductor's script that runs past its deadline cancels its Turn, which the transcript says.
  // Sandbox dialogs it waits on count against the time.
  private watchScript(record: StructuredRecord, live: Live, script: TranscriptTool): void {
    const deadline = record.role === 'conductor' ? this.conductor?.scriptDeadlineMs : undefined;
    if (deadline === undefined) return;
    const timers = live.scripts ??= new Map();
    if (script.state !== 'running') { clearTimeout(timers.get(script.id)); timers.delete(script.id); return; }
    if (timers.has(script.id)) return;
    timers.set(script.id, setTimeout(() => {
      timers.delete(script.id);
      const shown = live.transcript.find(item => item.id === script.id);
      if (this.live.get(record.id) !== live || shown?.kind !== 'tool' || shown.state !== 'running') return;
      this.notice(live, `A script ran past its ${Math.round(deadline / 60_000)}-minute deadline, so its Turn was cancelled.`, 'warning');
      void this.interrupt(record.id).catch(() => undefined);
    }, deadline));
  }

  // an Agent's process is gone: a Turn in flight ends failed, the queue waits for a resume, and
  // the console token the process held works no more
  private processExited(record: StructuredRecord, live: Live): void {
    // timestamp the synthetic terminal item at server observation
    if (live.working) {
      const id = `exited-${live.revision}`;
      live.transcript.push({ id, kind: 'settled', outcome: 'failed' });
      live.observedAt.set(id, new Date().toISOString());
    }
    live.turn = { type: 'exited' };
    live.working = false;
    live.background = undefined;
    // persist the exact terminal transition of an interrupted native turn
    if (record.turnState !== 'idle') {
      record.turnEventRevision = (record.turnEventRevision ?? 0) + 1;
      record.turnState = 'idle';
      void this.save();
    }
    live.questions = [];
    live.steers = [];
    live.connection = undefined;
    live.status.clear();
    live.reported?.(false);
    delete record.access;
    delete live.access;
    this.endScripts(live);
  }

  // a Turn's end ends its scripts' deadlines
  private endScripts(live: Live): void {
    for (const timer of live.scripts?.values() ?? []) clearTimeout(timer);
    live.scripts?.clear();
  }

  // retain absent policy separately from its displayed entries
  private allowed(kind: AgentKind): readonly AllowedModel[] {
    return this.options.allowedModels?.(kind) ?? [];
  }

  private modelName(live: Live, model: string): string {
    return live.models?.find(candidate => candidate.id === model)?.name ?? model;
  }

  private notice(live: Live, text: string, tone: 'info' | 'warning' | 'error' = 'info'): void {
    live.noticeCount += 1;
    const item: TranscriptItem = { id: `notice-${live.noticeCount}`, kind: 'notice', text, tone };
    live.notices.push(item);
    live.transcript.push(item);
    live.observedAt.set(item.id, new Date().toISOString());
    this.changed(live);
  }

  // run one operation on a live, idle Agent, refusing while it works or another operation runs
  private async whileIdle(id: string, operation: (agent: { record: StructuredRecord; live: Live; connection: StructuredConnection }) => Promise<boolean>): Promise<'ok' | StructuredRefusal> {
    const record = (await this.load()).find(candidate => candidate.id === id);
    const live = this.live.get(id);
    if (record === undefined || record.lifecycle !== 'live' || live?.connection === undefined) return 'unavailable';
    if (live.working || live.busy) return 'busy';
    live.busy = true;
    try { return await operation({ record, live, connection: live.connection }) ? 'ok' : 'refused'; } finally { live.busy = false; }
  }

  // read the models the Agent can reach once it reports in, and say which Allowed models match none
  private async noteUnreachableModels(record: StructuredRecord, live: Live): Promise<void> {
    const allowed = this.allowed(record.kind);
    if (allowed.length === 0 || live.connection === undefined) return;
    const reachable = await live.connection.models().catch(() => undefined);
    if (reachable === undefined || reachable.length === 0) return;
    live.models = reachable;
    const unmatched = allowed.filter(entry => !reachable.some(model => model.id === entry.model)).map(entry => entry.model);
    if (unmatched.length > 0) this.notice(live, `Allowed models that match nothing reachable: ${unmatched.join(', ')}. Check the spelling and the login.`, 'warning');
    else this.changed(live);
  }

  // hold the Agent to its Allowed models: one on any other moves to the first that it can take,
  // marked in the transcript, and says so when it can take none
  private async holdToAllowedModels(record: StructuredRecord, live: Live): Promise<void> {
    const allowed = this.allowed(record.kind);
    const current = live.model;
    // adoption retries a desired model when its connection is ready
    if (live.connection === undefined || current === undefined) return;
    const desired = live.desiredModel;
    // explicit resume selections take precedence over restored state
    if (desired !== undefined) {
      delete live.desiredModel;
      const entry = allowed.find(candidate => candidate.model === desired.model);
      // never release delivery after a failed or disallowed override
      if ((entry === undefined && live.desiredNativeDefault !== true) || !await live.connection.setModel(desired)) {
        await this.fail(record, live, 'The selected model could not be applied.', true);
        return;
      }
      delete live.desiredNativeDefault;
      this.notice(live, `Model → ${this.modelName(live, desired.model)}`, 'warning');
      return;
    }
    // an empty authored policy must also stop recovered processes
    if (this.options.allowedModels?.(record.kind) !== undefined && allowed.length === 0) {
      await this.fail(record, live, 'No models are allowed for this Agent.', true);
      return;
    }
    // a native default or an already allowed model needs no correction
    if (allowed.length === 0 || allowed.some(entry => entry.model === current.model)) return;
    for (const fallback of allowed) {
      // retain restored effort only when the target model supports it
      const supported = live.models?.find(model => model.id === fallback.model)?.efforts;
      const effort = fallback.effort ?? (current.effort !== undefined && supported?.includes(current.effort) === true ? current.effort : undefined);
      if (live.connection === undefined || !await live.connection.setModel({ model: fallback.model, ...(effort === undefined ? {} : { effort }) })) continue;
      this.notice(live, `Model → ${this.modelName(live, fallback.model)}${live.model?.effort === undefined ? '' : `, effort ${live.model.effort}`}: ${current.model} is not an Allowed model`, 'warning');
      return;
    }
    this.notice(live, `${current.model} is not an Allowed model, and no Allowed model could be applied. Check its Allowed models in Settings → Agents, and its logins.`, 'error');
    // never release queued prompts onto a forbidden restored model
    await this.fail(record, live, 'No Allowed model could be applied.', true);
  }

  // keep what the Agent's holder window shows of its process: its stderr, once it failed or exited
  private async readStderr(record: StructuredRecord, live: Live): Promise<void> {
    const stderr = record.holder === undefined ? undefined : await this.processes.stderr(record.holder).catch(() => undefined);
    if (stderr === undefined) return;
    live.stderr = stderr;
    this.changed(live);
  }

  // mark the Agent failed with its stderr; a process still running unheard is stopped, its stderr kept
  private async fail(record: StructuredRecord, live: Live, reason: string, stop = false): Promise<void> {
    record.lifecycle = 'failed';
    record.reason = reason;
    delete record.access;
    await this.readStderr(record, live);
    if (stop && record.holder !== undefined) { live.connection?.close(); live.connection = undefined; await this.processes.stop(record.holder, record); }
    await this.save();
    this.changed(live);
  }

  private changed(live?: Live): void {
    if (live !== undefined) live.revision += 1;
    for (const listener of this.listeners) listener();
  }

  private load(): Promise<StructuredRecord[]> {
    this.records ??= this.read();
    return this.records;
  }

  private async read(): Promise<StructuredRecord[]> {
    let parsed: unknown;
    try { parsed = JSON.parse(await readFile(this.file, 'utf8')); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      parsed = undefined;
    }
    if (Array.isArray(parsed) && parsed.every(isStoredRecord)) return parsed.map(record => record.security === undefined ? record : { ...record, security: restorableSecurity(record.kind, record.security) });
    await setAside(this.file, 'structured');
    return [];
  }

  // write the records in order, each write replacing the file whole
  // (whether it was written, which a caller that must not go on without it checks)
  private save(): Promise<boolean> {
    const write = this.mutation.then(async () => {
      const records = await this.load();
      await mkdir(dirname(this.file), { recursive: true });
      const next = `${this.file}.next`;
      await writeFile(next, JSON.stringify(records), { mode: 0o600 });
      await rename(next, this.file);
    });
    this.mutation = write.catch(error => { console.error(`[structured] ${this.file} could not be written:`, error instanceof Error ? error.message : error); });
    return write.then(() => true, () => false);
  }
}

// an answer the question's field takes: one of its choices, text as a prompt would be, or dismissing it.
// Text on a choice field is the operator replying in their own words; the connection refuses it
// where its dialog cannot carry one
const answerFits = (question: StructuredQuestion, answer: QuestionAnswer): boolean => typeof answer === 'object'
  || (typeof answer === 'string' ? validPrompt(answer) : question.field.kind === 'choice' && Number.isInteger(answer) && answer >= 0 && answer < question.field.choices.length);
