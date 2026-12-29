import type { AgentUpdateManagedGate } from '../agent-updates/managed-gate.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat, mkdir, open, opendir, readFile, realpath, unlink } from 'node:fs/promises';
import { constants as fsConstants, readlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { resolveAgentProgram, type ValidatedConfig } from '../config/schema.js';
import { run, tmuxFormatLiteral, tmuxLiteralArg } from '../tmux/command.js';
import { TmuxAdapter } from '../tmux/adapter.js';
import { hostCommand, hostInteractiveShellPath, interactiveShellBootstrap, interactiveShellName, interactiveShellPath, interactiveShellQuote } from '../tmux/interactive-shell.js';
import { availableSessionName, worktreeSessionName } from '../tmux/session-name.js';
import { recolorConsolePanes, terminalColorFallbackArgv, type PaneTheme } from '../tmux/terminal-colors.js';
import { holderAgentOption, holderPaneRole, processPaneRole } from '../tmux/stack-sessions.js';
import { ProcInspector } from '../discovery/processes.js';
import { restartReleaseOption, restartTerminalAgentId, terminalGenerationOption, terminalLaunchVariable, terminalProcessBirth, terminalProcessWasLaunched, terminalRestartRelease, type TerminalInputReceipt } from './terminal-policy.js';
import { ProcSocketFinder, workspaceRoot, type SocketFinder } from '../discovery/service.js';
import { projectIdOf, worktreeHostRoot, worktreeMatchesWorkspace } from '../workspaces/resolver.js';
import { adapterCapabilities, adapterFor, launchTransport, structuredAdapterFor } from '../adapters/registry.js';
import { adapterFileContext, hostVisibleRepoRoot, renderAdapterFiles } from '../adapters/files.js';
import { hostPiRuntime, verifyHostPiNode } from '../adapters/pi-runtime.js';
import { hostHolderRuntime, stockOmxContainedHolderModules, verifyHostNode } from '../adapters/host-runtime.js';
import { canonical, staticPolicy } from '../adapters/pi-sandbox.js';
import { agentKinds, type AgentKind, type LaunchInput, type LaunchMode, type LaunchSpec, type ReplacedFlagValue, type SandboxSettings } from '../adapters/types.js';
import { resolveLaunchProfile, type LaunchResolution, type LaunchScope } from './resolution.js';
import { WorktreeLaunchStore, scratchLaunchKey } from '../worktrees/store.js';
import type { Pane, SocketRef, Worktree } from '../domain/models.js';
import { updateAdvisorPendingLabel } from '../update-advisor.js';
import { holderArgv, type ModelSetting } from '../transports/structured.js';
import type { ConductorHolderRetirement, HolderLaunch, HolderRef, HolderStatus, HolderWindows } from '../transports/structured-agents.js';
import { snapshotCodexConductorHostSelf } from '../transports/codex-conductor-host-self.js';
import { nativeOmxHostModules, prepareNativeOmxHolderLaunch } from '../adapters/native-omx-launch.js';
import { createStockOmxHolderEndpoint, materializeStockOmxEnvironment, stockOmxContainedHolderArguments, stockOmxHolderArguments, writeStockOmxContainedHolderLaunchDescriptor } from '../transports/stock-omx-holder-control.js';
import {
  persistStockOmxContainedHolderRoute,
  readStockOmxLaunchAttemptEvidence,
  reserveStockOmxLaunchAttempt,
  validateStockOmxLaunchAttempt,
  type StockOmxContainedHolderRoute,
  type StockOmxLaunchAttempt,
} from '../transports/stock-omx-launch-attempt.js';
import { findUnissuedStockOmxLaunchAttempt } from '../transports/stock-omx-attempt-pool.js';
import { isFullGitSha } from '../git/revision.js';
import { accountHome, configuredPlaces, placeHostRoot, scratchHome, scratchPlaceLabel, scratchProjectId, worktreePlace, type Place } from '../places/places.js';
import { serverCheckout } from '../workspaces/server-checkout.js';
import { inheritedHomeEnvironment, resolveLaunchUserHome } from '../places/launch-home.js';
import { compileNativeLaunch } from './native-options.js';
import { resolveAllowedLaunchModel } from './options.js';
import type { NativeLaunchSecurity, PreparedLaunchChoice } from './options-types.js';
import { claudeReplyObserverConfiguration } from '../reply-suggestions/claude-observer.js';
import { withCodexResponseUrlContext } from '../adapters/response-urls.js';
import type { MaintenanceGate } from '../maintenance/gate.js';
import type { RestartTmuxReceipt } from '../prompts/queue.js';
import type { LaunchOwnership } from '../transports/transport.js';

/** How a structured Agent launches: resuming one Conversation, continuing the latest, or a new one on a chosen model; Sandboxed or not. */
export type StructuredLaunchOptions = { resume?: string; continue?: true; model?: ModelSetting; sandboxed?: boolean; security?: NativeLaunchSecurity; nativeDefaultValidated?: true; bindRestartAgent?: BindRestartAgent };
type LaunchObservation = { receipt?: LaunchOwnership; authorize?: () => Promise<void>; paneCreated?: true };
// bind a server-owned launch to its reserved source before handing it to discovery
type BindRestartAgent = (agentId: string, tmux?: RestartTmuxReceipt) => Promise<boolean>;
type RestartPaneBirth = { generation: string; selector?: string };
const restartPaneBirthFormat = '#{pane_id}:#{pid}:#{pane_pid}';
const restartReleaseFormat = `#{${restartReleaseOption}}`;
const restartGenerationFormat = `#{${terminalGenerationOption}}`;
const restartSelectorPattern = /^(%\d{1,12}):([1-9]\d{0,9}):([1-9]\d{0,9})$/u;
type WorktreeLaunch = { mode: LaunchMode; conversationId?: string; sandboxed?: boolean; kind?: AgentKind; model?: ModelSetting; kept?: ModelSetting; spawnedBy?: string; prepared?: PreparedLaunchChoice; bindRestartAgent?: BindRestartAgent };

export function expandCommand(command: string, worktree: Pick<Worktree, 'identity'>): string {
  const directory = `'${worktree.identity.replaceAll("'", "'\\''")}'`;
  const script = `'${command.replaceAll("'", "'\\''")}'`;
  return `cd -- ${directory} && eval ${script}`;
}

// shell-quote an argument only when it holds a character the shell would act on;
// the Adapter's plain flags (`resume`, `--last`) and validated ids stay legible.
const shellQuote = (value: string) => /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

// Compose the inner shell command the console runs: the configured program
// string followed by the Adapter's mode arguments. Fresh launches append
// nothing, so the operator's `command` runs exactly as before.
export function composeCommand(program: string, args: string[]): string {
  return args.length === 0 ? program : `${program} ${args.map(shellQuote).join(' ')}`;
}

// Compose a configured Adapter launch: [program, …adapter args, …operator args]
// with operator environment precedence except console-owned URL context, rendered as a
// shell-quoted assignment prefix. The program, args, and env are all quoted, so
// nothing in them expands. A configured `setup` command is the one deliberately
// raw part — operator-trust shell (like a Project's stack commands) — run in the
// launched pane before the program, in the launch cwd. It is wrapped in its own
// `eval '<setup>'` so it is a single command whose exit status gates the program
// through `&&`: a non-zero setup stops the agent from ever starting, and a
// compound setup (`a || b`, `a; b`, a multi-line command) cannot re-associate the
// `&&` and silently launch or skip the program. `extraArgs` are one launch's own
// arguments (a Review run's read-only flags), placed last.
export function composeLaunch(program: string, adapterArgs: string[], operatorArgs: string[], adapterEnv: Record<string, string> = {}, operatorEnv: Record<string, string> = {}, setup?: string, extraArgs: string[] = []): string {
  const env = { ...adapterEnv, ...operatorEnv };
  // keep current or cleared workspace context authoritative only when the adapter owns it
  if (Object.hasOwn(adapterEnv, 'RAC_RESPONSE_URL_INSTRUCTIONS')) env.RAC_RESPONSE_URL_INSTRUCTIONS = adapterEnv.RAC_RESPONSE_URL_INSTRUCTIONS!;
  const prefix = Object.entries(env).map(([name, value]) => `${name}=${shellQuote(value)}`).join(' ');
  const command = composeCommand(shellQuote(program), [...adapterArgs, ...operatorArgs, ...extraArgs]);
  const launch = prefix === '' ? command : `${prefix} ${command}`;
  return setup === undefined ? launch : `eval ${shellQuote(setup)} && ${launch}`;
}

// One Review run's launch (ADR 0010): its id, which marks the pane `@rac_review_run`, the
// label the Agent's tab reads as, the run's own arguments (placed last), the operator flags
// those replace or that would loosen the run's read-only policy, and the conversation it resumes
// through the Adapter's own resume launch, when it is not a new one.
export type ReviewRunLaunch = { runId: string; label: string; extraArgs: string[]; replacedFlags: ReadonlyMap<string, ReplacedFlagValue>; conversationId?: string };
// a Review run id: the random token the pane mark carries
const reviewRunIdPattern = /^[A-Za-z0-9_-]{8,64}$/u;
type AdapterFileRender = { ok: true; files?: Record<string, string>; key: string } | { ok: false; key: string };
type AdapterFileCache = { promise: Promise<AdapterFileRender> };
const stockOmxAttemptGenerationOption = '@rac_stock_omx_attempt_generation';
const conductorPaneFormat = `#{pane_id}\t#{pid}\t#{pane_pid}\t#{@rac_role}\t#{${holderAgentOption}}\t#{pane_dead}\t#{pane_tty}\t#{pane_dead_time}`;
const conductorPaneTty = /^\/dev\/pts\/\d{1,10}$/u;
type ConductorProcessBirth = ConductorHolderRetirement['server'];
type ConductorProc = { root: string; bootId: string; pidNamespace: string };
type ConductorSocketRoute = Pick<ConductorHolderRetirement, 'device' | 'inode' | 'hostSocket'>;

// a socket coordinate must be a bounded absolute literal, never an alias normalization
function conductorSocketPath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && resolve(value) === value && Buffer.byteLength(value) <= 107 && !/[\x00-\x1f\x7f]/u.test(value);
}

// validate a persisted selector without treating it as process authority
export function validConductorHolderRetirement(value: unknown, holder: HolderRef): value is ConductorHolderRetirement {
  const proof = value as Partial<ConductorHolderRetirement> | null;
  // require exact bounded birth pairs before using them as proc selectors
  const birth = (item: unknown): item is ConductorHolderRetirement['server'] => {
    const row = item as Partial<ConductorHolderRetirement['server']> | null;
    return row !== null && typeof row === 'object' && Object.keys(row).sort().join(',') === 'pid,startTime'
      && Number.isSafeInteger(row.pid) && row.pid! > 1 && row.pid! <= 0x7fffffff
      && typeof row.startTime === 'string' && /^\d{1,32}$/u.test(row.startTime);
  };
  const bridged = holder.host === true;
  const host = proof?.hostSocket;
  const keys = bridged ? ['ancestry', 'bootId', 'device', 'hostSocket', 'inode', 'pidNamespace', 'server', 'socket']
    : ['ancestry', 'bootId', 'device', 'inode', 'pidNamespace', 'server', 'socket'];
  // older in-progress retirements never acquire a new session selector
  if (proof?.paneSession !== undefined) keys.push('paneSession', 'paneTty');
  return proof !== null && typeof proof === 'object'
    && Object.keys(proof).sort().join(',') === keys.sort().join(',')
    && typeof proof.bootId === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u.test(proof.bootId)
    && typeof proof.pidNamespace === 'string' && /^pid:\[[1-9]\d{0,19}\]$/u.test(proof.pidNamespace)
    && conductorSocketPath(proof.socket)
    && (holder.tmuxSocket === undefined || holder.tmuxSocket === proof.socket)
    && typeof proof.device === 'string' && /^\d{1,24}$/u.test(proof.device)
    && typeof proof.inode === 'string' && /^[1-9]\d{0,23}$/u.test(proof.inode)
    && (!bridged || host !== undefined && host !== null && typeof host === 'object' && Object.keys(host).sort().join(',') === 'device,inode,path'
      && conductorSocketPath(host.path) && host.device === proof.device && host.inode === proof.inode)
    && birth(proof.server) && Array.isArray(proof.ancestry) && proof.ancestry.length >= 2 && proof.ancestry.length <= 8
    && proof.ancestry.every(birth) && new Set([proof.server.pid, ...proof.ancestry.map(item => item.pid)]).size === proof.ancestry.length + 1
    && proof.ancestry[0]!.pid === holder.pid && proof.ancestry[0]!.startTime === holder.startTime
    && (proof.paneSession === undefined || proof.paneSession === proof.ancestry.at(-1)!.pid
      && typeof proof.paneTty === 'string' && conductorPaneTty.test(proof.paneTty));
}

// read the selected process from a verified procfs namespace without inspecting its arguments
async function conductorProcess(proc: ConductorProc, pid: number): Promise<(ConductorProcessBirth & { parentPid: number; session: number; threads: number; state: string }) | undefined> {
  // bounded numeric selectors cannot leave the original process view
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) throw new Error('Conductor process selector unavailable');
  let raw: string;
  try { raw = await readFile(join(proc.root, String(pid), 'stat'), 'utf8'); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // proc reports esrch if the task leaves after opening its stat file
    if (code === 'ENOENT' || code === 'ESRCH') return undefined;
    throw error;
  }
  const opening = raw.indexOf('(');
  const closing = raw.lastIndexOf(')');
  const fields = raw.slice(closing + 2).trim().split(/\s+/u);
  const [state, parent] = fields;
  const session = fields[3];
  const threads = fields[17];
  const startTime = fields[19];
  // require the kernel row's actual pid, state, parent and birth
  if (opening < 1 || closing <= opening || Number(raw.slice(0, opening).trim()) !== pid
    || !/^[A-Za-z]$/u.test(state ?? '') || !/^\d{1,10}$/u.test(parent ?? '') || !/^\d{1,32}$/u.test(startTime ?? '')
    || !/^\d{1,10}$/u.test(session ?? '') || !/^\d{1,10}$/u.test(threads ?? '')) throw new Error('Conductor process birth unavailable');
  return { pid, startTime: startTime!, parentPid: Number(parent), session: Number(session), threads: Number(threads), state: state! };
}

// a kernel zombie or dead task has no remaining execution
function terminalConductorProcess(process: Awaited<ReturnType<typeof conductorProcess>>, expected: ConductorProcessBirth): boolean {
  return process === undefined || process.startTime !== expected.startTime || process.threads <= 1 && /^[ZxX]$/u.test(process.state);
}

// a retained pane cannot settle while any task in its original terminal session survives
async function terminalConductorSession(proc: ConductorProc, proof: ConductorHolderRetirement): Promise<boolean> {
  const session = proof.paneSession;
  // do not infer absence from partial or pid-filtered proc mounts
  if (session === undefined) return false;
  const root = await open(proc.root, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try {
    const mountId = (await readFile(`/proc/self/fdinfo/${root.fd}`, 'utf8')).match(/^mnt_id:\s+(\d+)$/mu)?.[1];
    const mounts = await readFile('/proc/self/mountinfo', 'utf8');
    const mount = mounts.trimEnd().split('\n').find(line => line.startsWith(`${mountId} `))?.split(' - ');
    // the opened mount must be an unfiltered proc root even when mounts share a path
    if (mount?.[0]?.split(' ')[3] !== '/' || mount[1]?.startsWith('proc ') !== true
        || mount[1].split(' ')[2]?.split(',').some(option => option.startsWith('hidepid=') && option !== 'hidepid=0')) return false;
    // hold one kernel directory across the complete census and birth checks
    const view = { ...proc, root: `/proc/self/fd/${root.fd}` };
    // a known pid reused for another birth is drift, not proof of this terminal transition
    for (const birth of proof.ancestry) {
      const process = await conductorProcess(view, birth.pid);
      // a zombie leader with live threads cannot settle either
      if (process !== undefined && (process.startTime !== birth.startTime || !terminalConductorProcess(process, birth))) return false;
    }
    const directory = await opendir(view.root);
    let scanned = 0;
    // inspect only numeric process rows in the verified namespace
    for await (const entry of directory) {
      // non-process files cannot establish or consume the process bound
      if (!/^[1-9]\d{0,9}$/u.test(entry.name)) continue;
      // refuse an incomplete census rather than treating it as no survivor
      if (++scanned > 32_768) return false;
      const process = await conductorProcess(view, Number(entry.name));
      // any still-executing member of the retained session blocks its release
      if (process?.session === session && !terminalConductorProcess(process, process)) return false;
    }
    return true;
  } finally { await root.close(); }
}

// Drop the replaced flags from the operator's arguments, each with its value (a following
// token that is not itself a flag, or an attached `--flag=value`/`-fvalue`), so a run's own flag
// never doubles an operator one: Codex refuses a repeated `--sandbox` or `--model`.
export function withoutFlags(args: string[], flags: ReadonlyMap<string, ReplacedFlagValue>): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    const attached = argument.startsWith('--') && argument.includes('=');
    // short value options also accept -fvalue and -f=value
    const attachedShort = /^-[^-].+/u.test(argument) && flags.get(argument.slice(0, 2)) === 'one';
    const value = flags.get(attached ? argument.slice(0, argument.indexOf('=')) : attachedShort ? argument.slice(0, 2) : argument);
    if (value === undefined) { kept.push(argument); continue; }
    // an attached value or a bare switch takes nothing more
    if (attached || attachedShort || value === 'none') continue;
    // consume the value token(s); a following flag is a separate argument
    while (index + 1 < args.length && !args[index + 1]!.startsWith('-')) { index += 1; if (value === 'one') break; }
  }
  return kept;
}

// what a Console shell needs of its Place: membership, where it starts and whose HOME it exports
export type ConsoleShellPlace = Pick<Place, 'id' | 'kind' | 'projectId' | 'home' | 'hostPath'>;

// one worktree launch request: which conversation (if any) and whether to confine it
type LaunchRequest = { mode: LaunchMode; conversationId?: string; sandboxed: boolean; model?: ModelSetting; prepared?: PreparedLaunchChoice };
// preserve validated semantics while native adapters compile their own grammar
type ChosenLaunchInput = LaunchInput & { model?: ModelSetting; prepared?: PreparedLaunchChoice };

// one tmux session on its socket: the session a launch or a Console shell at a Place joins
export type TmuxSession = { socket: SocketRef; session: string };

// one exact task-owned pane inside an existing Place-marked Workspace session
export type NewTaskWindow = { pane: string; socket: SocketRef; session: string; cwd: string; placeId: string; operationId: string; taskFingerprint: string };
export type NewTaskWindowLookup = { status: 'found'; window: NewTaskWindow } | { status: 'absent' } | { status: 'unverified' };

// where a launch runs: the folder tmux opens it in (the host-visible one under the bridge) and
// the HOME its shell exports (`$HOME` leaves a local shell's own)
type LaunchSite = { cwd: string; home: string };
// what a pane launch records on its pane: a Sandboxed launch, and the Conductor that spawned a worker
type TerminalLaunch = Pick<TerminalInputReceipt, 'kind' | 'generation'>;
type PaneMarks = { sandboxed: boolean; spawnedBy?: string; terminal?: TerminalLaunch };

// only deliberate codex-family pane launches carry a binding nonce
function terminalLaunch(kind: AgentKind, generation: string): TerminalLaunch | undefined {
  return kind === 'codex' || kind === 'omx' ? { kind, generation } : undefined;
}

export function expandHomeCommand(command: string, home: string): string {
  return expandCommand(command, { identity: home });
}

export const scratchLabel = scratchPlaceLabel;

// The session a directory-Project or Scratch Place's launches and Console shells start in, named
// for its folder. tmux turns `.` into `_` in a session name, so the name is written that way up
// front and the free-name check compares what tmux will actually list.
// a structured kind that offers a sandbox launches Sandboxed unless the launch turns it off (ADR 0004)
const structuredSandboxed = (kind: AgentKind, requested: boolean | undefined): boolean => structuredAdapterFor(kind)?.sandbox === true && requested !== false;
// what a holder window runs while it is tagged, before the holder itself
const holderPlaceholder = ['/bin/sh', '-c', 'sleep 30'];
const placeSessionName = (place: Pick<Place, 'home' | 'hostPath'>): string => worktreeSessionName(placeHostRoot(place)).replaceAll('.', '_');
// allow approved host repairs without running hooks or blocking on their trust dialog
const updateAdvisorArgs = ['--dangerously-bypass-approvals-and-sandbox', '--no-alt-screen', '--disable', 'hooks'];
// preserve account options while keeping the advisor's policy and fixed checkout
const updateAdvisorReplacedFlags = new Map<string, ReplacedFlagValue>([
  ['-s', 'one'], ['--sandbox', 'one'], ['-a', 'one'], ['--ask-for-approval', 'one'],
  ['--dangerously-bypass-approvals-and-sandbox', 'none'], ['--yolo', 'none'],
  ['--full-auto', 'none'], ['--approve-for-me', 'none'], ['--no-alt-screen', 'none'],
  ['-C', 'one'], ['--cd', 'one'], ['--worktree', 'none']
]);

export class LaunchService implements HolderWindows {
  private pending = new Set<string>();
  private readonly launchObservation = new AsyncLocalStorage<LaunchObservation>();
  // authorize one host teardown only after this instance verified and closed that exact holder object
  private readonly closedHolderReceipts = new WeakSet<object>();
  // the configured Scratch folder's realpath, resolved once
  private scratchHomeValue?: Promise<string | undefined>;
  private readonly tmux = process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux'; private readonly hostSocket = process.env.RAC_HOST_TMUX_DIR === undefined ? undefined : join(process.env.RAC_HOST_TMUX_DIR, 'default');
  // the controlling browser's Light/Dark choice, which new panes start in; in memory, as that
  // browser posts it again whenever it reconnects
  private paneTheme: PaneTheme = 'mocha';
  private recolouring = Promise.resolve();
  private readonly localShell = interactiveShellPath();
  private readonly localShellName = interactiveShellName(this.localShell);
  private readonly hostShell = hostInteractiveShellPath();
  private readonly hostShellName = interactiveShellName(this.hostShell);
  // the login shell basename a Console shell reports when idle, for the busy check on End
  private get shellName(): string { return this.hostSocket === undefined ? this.localShellName : this.hostShellName; }
  // `root` (where launch descriptors are written for the local runner path) is a test seam.
  // `openTerminals` returns the `fingerprint\0paneId` keys of panes a browser currently has
  // open as a Terminal (a live pane-socket subscriber); Remove's blind kill skips them.
  // `placeAgentSession` finds the session of a live Agent at a Place, which a Place launch joins.
  constructor(private readonly config: ValidatedConfig, private readonly finder: SocketFinder = new ProcSocketFinder(), private readonly panes: TmuxAdapter = new TmuxAdapter(), private readonly paneRoot: (path: string) => Promise<string> = workspaceRoot, private readonly worktreeStore: WorktreeLaunchStore = new WorktreeLaunchStore(), private readonly discoveredWorktrees: () => Worktree[] = () => [], private readonly openTerminals: () => ReadonlySet<string> = () => new Set(), private readonly placeAgentSession: (placeId: string) => Promise<TmuxSession | undefined> = async () => undefined, private readonly root = `/tmp/remote-agent-console-${process.getuid?.() ?? 0}`, private readonly launchStructured: (place: Place, kind: AgentKind, options: StructuredLaunchOptions) => Promise<boolean | string | undefined> = async () => false, private readonly maintenance?: MaintenanceGate) {}

  // retain an exact receipt for this launch across nested asynchronous dispatch
  async observeLaunch(start: () => Promise<boolean>, authorize?: () => Promise<void>): Promise<{ launched: boolean; receipt?: LaunchOwnership; unverified?: true }> {
    const observation: LaunchObservation = authorize === undefined ? {} : { authorize };
    const launched = await this.launchObservation.run(observation, start);
    return { launched, ...(observation.receipt === undefined
      ? observation.paneCreated === true ? { unverified: true } : {}
      : { receipt: observation.receipt }) };
  }

  // a structured launch already owns the id allocated by its provider
  private async startStructured(place: Place, kind: AgentKind, options: StructuredLaunchOptions): Promise<boolean> {
    const launched = await this.launchStructured(place, kind, options);
    const observation = this.launchObservation.getStore();
    // record the provider receipt without changing the legacy boolean launch methods
    if (typeof launched === 'string' && observation !== undefined) {
      observation.receipt = {
        // accept only this provider's new agent
        matches: agent => agent.pane === undefined && agent.id === launched,
        // the provider allocated this opaque id exclusively
        current: async () => true
      };
    }
    return launched !== false && launched !== undefined;
  }

  private updateGate?: AgentUpdateManagedGate;

  // share installation reservations with structured and prompt owners
  useUpdateGate(gate: AgentUpdateManagedGate): void { this.updateGate = gate; }

  // retain installation and maintenance leases for the whole pane mutation
  private async withMaintenanceAdmission<T>(target: string | undefined, refused: T, operation: () => Promise<T>): Promise<T> {
    const release = this.updateGate?.enter(target);
    // refuse new producers into an installation while it updates
    if (this.updateGate !== undefined && release === undefined) return refused;
    try {
      // legacy standalone construction remains unchanged
      if (this.maintenance === undefined) return await operation();
      const admitted = await this.maintenance.withAdmission(operation);
      return admitted.ok ? admitted.value : refused;
    } finally { release?.(); }
  }

  // start new panes in `theme` and recolour the panes already started in the other one; passes
  // run one at a time, each in the latest theme, so a quick double toggle cannot end mismatched
  async setPaneTheme(theme: PaneTheme): Promise<void> {
    this.paneTheme = theme;
    this.recolouring = this.recolouring.then(async () => {
      const sockets = await this.finder.find().catch(() => []);
      await Promise.all(sockets.map(socket => recolorConsolePanes(this.tmux, socket.path, this.paneTheme).catch(() => undefined)));
    });
    await this.recolouring;
  }

  // a pane the operator currently has open as a Terminal (a live pane-socket subscriber)
  private paneHasOpenTerminal(pane: Pane): boolean {
    return this.openTerminals().has(`${pane.socket.fingerprint}\0${pane.paneId}`);
  }

  // one discovered Worktree by its wire id `<projectId>:<realpath>`
  private worktreeById(worktreeId: string): Worktree | undefined {
    return this.discoveredWorktrees().find(candidate => candidate.id === worktreeId);
  }

  // the Codex binary in the environment where the update advisor actually runs
  codexProgram(): string | undefined {
    const hostProgram = process.env.RAC_HOST_CODEX_BIN?.trim();
    // host tmux cannot execute a container-only RAC_CODEX_BIN path
    if (this.hostSocket !== undefined) return hostProgram || this.config.adapters.codex?.program;
    return resolveAgentProgram(this.config, 'codex');
  }

  private readonly adapterFileCache = new Map<AgentKind, AdapterFileCache>();
  private expectedPiPolicy: string | undefined;
  // identify only observer settings that change rendered claude hooks
  private adapterFileKey(kind: AgentKind): string {
    if (kind !== 'claude') return kind;
    const observer = claudeReplyObserverConfiguration();
    return observer === undefined ? 'claude:null' : JSON.stringify(['claude', observer.observerDir, observer.policyNonce]);
  }
  // validate host policy ancestry before any renderer can create or replace a file
  private async prepareHostAdapterDirectory(): Promise<void> {
    const context = adapterFileContext();
    const repo = hostVisibleRepoRoot();
    // host policies may only live in the state tree every existing sandbox already denies
    if (context === undefined || repo === undefined || !isAbsolute(context.filesDir)) throw new Error('Pi host bridge policy storage must be console-owned absolute state');
    const state = resolve(repo, '.data');
    const base = resolve(context.filesDir);
    // reject custom writable roots and symlinked ancestry before mkdir or write
    if (canonical(repo) !== resolve(repo) || canonical(base) !== base || base !== state && !base.startsWith(`${state}${sep}`)) throw new Error('Pi host bridge policy directory must stay in console-owned .data');
    const descendants = relative(resolve(repo), base).split(sep);
    let directory = resolve(repo);
    const directories = [directory];
    // enumerate only fixed descendants of the trusted checkout
    for (const part of descendants) { directory = join(directory, part); directories.push(directory); }
    // validate existing state and create absent private descendants without following links
    for (const path of directories) {
      // never create an absent checkout as a side effect of rendering
      if (path !== resolve(repo)) await mkdir(path, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
      const info = await lstat(path);
      // other users and symlink aliases cannot own trusted renderer ancestry
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) throw new Error('Pi host bridge policy directory is not private console state');
    }
    // preflight each rendered kind before any adapter is written
    for (const kind of agentKinds) {
      // kinds without managed files create no output directory
      if ((adapterFor(kind) ?? structuredAdapterFor(kind))?.files === undefined) continue;
      const path = join(base, kind);
      await mkdir(path, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
      const info = await lstat(path);
      // a pre-seeded directory link must fail before the renderer follows it
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) throw new Error('Pi host bridge policy directory is not private console state');
    }
    const policy = await lstat(join(base, 'pi/sandbox.json')).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; });
    // refuse pre-seeded file links before any adapter writes through that pathname
    if (policy !== undefined && (!policy.isFile() || policy.nlink !== 1 || policy.uid !== process.getuid?.() || (policy.mode & 0o022) !== 0)) throw new Error('Pi host bridge policy is not private immutable console state');
  }
  // This kind's rendered console-owned files for `LaunchInput.files`, or `undefined`
  // when the kind declares none (Codex) — which keeps the
  // launch hot path off the filesystem. Only a *successful* render is memoized; a
  // transient failure is logged, degrades this launch to no files (it omits
  // `--settings`) rather than failing, and clears the memo so the next launch retries.
  async adapterFiles(kind: AgentKind): Promise<Record<string, string> | undefined> {
    if ((adapterFor(kind) ?? structuredAdapterFor(kind))?.files === undefined) return undefined;
    // validate old sandbox-controlled paths before boot rendering or reattach can touch them
    if (this.hostSocket !== undefined) await this.prepareHostAdapterDirectory();
    const adapterDirectory = process.env.RAC_ADAPTER_FILES_DIR;
    // bridged policy files must have one absolute spelling in both namespaces
    if (this.hostSocket !== undefined && adapterDirectory !== undefined && !isAbsolute(adapterDirectory)) throw new Error('Pi host bridge requires an absolute adapter policy directory');
    // serialize each kind so an older render cannot overwrite a newer observer policy
    while (true) {
      const key = this.adapterFileKey(kind);
      const existing = this.adapterFileCache.get(kind);
      // a changed claude policy waits for the in-flight render before replacing it
      if (existing !== undefined) {
        const result = await existing.promise;
        const currentKey = this.adapterFileKey(kind);
        // failed files are never handed to a launch
        if (!result.ok) {
          if (this.adapterFileCache.get(kind) === existing) this.adapterFileCache.delete(kind);
          if (currentKey !== result.key) continue;
          return undefined;
        }
        // a completed stale observer render is replaced before this launch continues
        if (result.key !== currentKey) {
          if (this.adapterFileCache.get(kind) === existing) this.adapterFileCache.delete(kind);
          continue;
        }
        return result.files;
      }
      let renderedKey = key;
      const promise = renderAdapterFiles(process.env, candidate => {
        const effective = this.sandboxSettings(candidate);
        // retain expected policy bytes independently of mutable on-disk configuration
        if (candidate === 'pi') this.expectedPiPolicy = JSON.stringify(staticPolicy(effective), null, 2);
        return effective;
      }, [kind], candidate => {
        // capture the exact observer configuration used by synchronous file generation
        if (candidate === 'claude') renderedKey = this.adapterFileKey(candidate);
      }).then(rendered => {
        return { ok: true as const, files: rendered[kind], key: renderedKey };
      }).catch(error => {
        // only a failed pi render invalidates its runtime policy proof
        if (kind === 'pi') this.expectedPiPolicy = undefined;
        console.error(`[launch] ${kind} adapter files not rendered:`, error instanceof Error ? error.message : 'unknown error');
        return { ok: false as const, key: renderedKey };
      });
      const cache: AdapterFileCache = { promise };
      this.adapterFileCache.set(kind, cache);
    }
  }

  // separate mandatory console state, runtime and listener boundaries from authored sandbox rules
  sandboxBoundary(): { deniedDomains: string[]; denyRead: string[]; denyWrite: string[] } {
    const checkout = serverCheckout();
    const hostCheckout = hostVisibleRepoRoot();
    const configured = process.env.RAC_CONFIG === undefined ? undefined : resolve(process.env.RAC_CONFIG);
    const adapterDirectory = process.env.RAC_ADAPTER_FILES_DIR;
    const configuredRelative = configured === undefined ? undefined : relative(checkout, configured);
    // protect the same console state in the host namespace a bridged process sees
    const hostConfigured = hostCheckout === undefined || configuredRelative === undefined || configuredRelative === '..' || configuredRelative.startsWith(`..${sep}`) || isAbsolute(configuredRelative) ? undefined : join(hostCheckout, configuredRelative);
    const consoleState = [this.root, join(checkout, '.data'), join(checkout, '.env'), ...(adapterDirectory === undefined ? [] : [resolve(adapterDirectory)]), ...(configured === undefined ? [] : [configured]), ...(hostCheckout === undefined ? [] : [join(hostCheckout, '.data'), join(hostCheckout, '.env')]), ...(hostConfigured === undefined ? [] : [hostConfigured])];
    const hostNode = process.env.RAC_HOST_NODE_BIN?.trim();
    // deny the executable and its directory so writable Places cannot replace host launch code
    const consoleRuntime = hostCheckout === undefined ? [] : [join(hostCheckout, 'apps/server/dist'), join(hostCheckout, 'node_modules'), join(hostCheckout, 'apps/server/node_modules'), ...(hostNode === undefined || !isAbsolute(hostNode) ? [] : [hostNode, dirname(hostNode)])];
    const consoleHosts = [this.config.publicOrigin?.hostname, this.config.listen?.host].filter((host): host is string => host !== undefined);
    return { deniedDomains: consoleHosts, denyRead: consoleState, denyWrite: [...consoleState, ...consoleRuntime] };
  }

  // combine authored rules with independently mandatory console boundaries without changing their order
  sandboxSettings(kind: AgentKind): SandboxSettings {
    const checkout = serverCheckout();
    const hostCheckout = hostVisibleRepoRoot();
    const boundary = this.sandboxBoundary();
    const settings = this.config.adapters[kind]?.sandbox ?? { allowedDomains: [], deniedDomains: [], allowWrite: [], denyWrite: [], denyRead: [], env: [] };
    const repositories = [checkout, ...(hostCheckout === undefined ? [] : [hostCheckout]), ...this.config.projects.flatMap(project => [project.path, project.worktreesDirectory, ...(project.hostPath === undefined ? [] : [project.hostPath])])];
    return { ...settings, deniedDomains: [...settings.deniedDomains, ...boundary.deniedDomains], denyRead: [...settings.denyRead, ...boundary.denyRead], denyWrite: [...settings.denyWrite, ...boundary.denyWrite], repositories };
  }

  // bind bridged holders to the policy and trusted runtime they actually loaded
  async holderGeneration(kind: AgentKind, place?: Place): Promise<string | undefined> {
    // native holders keep their existing deploy reattachment behavior
    if (this.hostSocket === undefined || kind !== 'pi') return undefined;
    const runtime = hostPiRuntime();
    const policy = (await this.adapterFiles(kind))?.['sandbox.json'];
    // a missing policy or runtime cannot authorize a surviving host process
    if (runtime === undefined || policy === undefined) throw new Error('Pi host bridge generation is unavailable');
    const writeRoots = [...(place === undefined ? [] : [place.home, placeHostRoot(place)]), ...(this.config.scratchDirectory === undefined ? [] : [this.config.scratchDirectory]), ...this.config.projects.flatMap(project => [project.path, project.worktreesDirectory, ...(project.hostPath === undefined ? [] : [project.hostPath])]), ...Object.values(this.config.adapters).flatMap(adapter => adapter?.sandbox?.allowWrite ?? [])];
    const configuredHome = inheritedHomeEnvironment(this.config.adapters.pi?.env, this.config.launchHome ?? undefined).HOME;
    const home = configuredHome ?? await resolveLaunchUserHome();
    // never authorize protected roots against the container account
    if (home === undefined || !isAbsolute(home) || /[\u0000-\u001f\u007f]/u.test(home)) throw new Error('Pi host bridge requires a proven host home or an absolute adapters.pi.env.HOME');
    const directory = canonical(dirname(policy));
    const protectedState = canonical(join(hostVisibleRepoRoot()!, '.data'));
    const inProtectedState = directory === protectedState || directory.startsWith(`${protectedState}${sep}`);
    // the default console state is already denied; custom storage must be outside every write root
    if (!inProtectedState && writeRoots.some(root => {
      const expanded = root === '~' || root.startsWith('~/') ? join(home!, root.slice(1)) : root;
      const writable = canonical(expanded);
      return directory === writable || directory.startsWith(writable.endsWith(sep) ? writable : `${writable}${sep}`);
    })) throw new Error('Pi host bridge policy directory overlaps a writable Place or sandbox root');
    const [fileInfo, directoryInfo, contents] = await Promise.all([lstat(policy), lstat(dirname(policy)), readFile(policy)]);
    // reject aliases and paths other users can replace before Pi loads the policy
    if (!fileInfo.isFile() || fileInfo.nlink !== 1 || fileInfo.uid !== process.getuid?.() || (fileInfo.mode & 0o022) !== 0 || !directoryInfo.isDirectory() || directoryInfo.uid !== process.getuid?.() || (directoryInfo.mode & 0o022) !== 0 || canonical(policy) !== resolve(policy)) throw new Error('Pi host bridge policy is not private immutable console state');
    // generations authorize server-rendered bytes, never whatever a sandbox left on disk
    if (this.expectedPiPolicy === undefined || !contents.equals(Buffer.from(this.expectedPiPolicy))) throw new Error('Pi host bridge policy does not match its server-rendered configuration');
    const node = await verifyHostPiNode(runtime.node, { ...process.env, HOME: home }, undefined, writeRoots);
    return createHash('sha256').update('pi-host-sandbox-v1').update(runtime.fingerprint).update(node).update(this.expectedPiPolicy).digest('hex');
  }

  // the launchable kinds in registry (resolution) order for the current configuration
  private launchableKinds(): AgentKind[] {
    return agentKinds.filter(kind => {
      const configured = this.config.adapters[kind];
      // deny-all policies remain configured but cannot become a launch default
      return (configured?.launchable ?? false) && configured?.allowedModels?.length !== 0 && (adapterFor(kind) ?? structuredAdapterFor(kind)) !== undefined;
    });
  }

  // expose the effective server default, falling back when its configured kind is unavailable
  defaultAgent(): AgentKind | undefined {
    const launchable = this.launchableKinds();
    return this.config.defaultAgent !== undefined && launchable.includes(this.config.defaultAgent) ? this.config.defaultAgent : launchable[0];
  }

  // accept settings choices only for kinds this server can launch now
  isLaunchableKind(kind: AgentKind): boolean {
    return this.launchableKinds().includes(kind);
  }

  // resolve which kind a launch uses: an explicit request must be launchable; otherwise
  // the same precedence the dashboard displays, so the launched kind never diverges from
  // the one the Launch button named (an unreadable store falls back to the first launchable)
  async resolveLaunchKind(scopeKey: string, requested?: AgentKind): Promise<AgentKind | undefined> {
    const kinds = this.launchableKinds();
    // explicit requests keep their fixed model-policy error instead of becoming target errors
    if (requested !== undefined) {
      const configured = this.config.adapters[requested];
      return (configured?.launchable ?? false) && (adapterFor(requested) ?? structuredAdapterFor(requested)) !== undefined ? requested : undefined;
    }
    if (kinds.length === 0) return undefined;
    // a single launchable kind is always the answer; skip the store read on the hot path
    if (kinds.length === 1) return kinds[0];
    const remembered = await this.worktreeStore.launchProfiles().catch(() => ({} as Record<string, AgentKind | undefined>));
    return resolveLaunchProfile(kinds, this.rememberedChain(scopeKey, remembered), adapterCapabilities(this.config.adapters), this.defaultAgent()).kind;
  }

  // worktrees inherit their project's last choice; ad-hoc scratch folders remember only their own
  private rememberedChain(key: string, remembered: Record<string, AgentKind | undefined>): Array<{ origin: LaunchScope; kind?: AgentKind }> {
    // configured scratch always follows the server default
    if (key === scratchLaunchKey) return [];
    const projectId = projectIdOf(key);
    // never inherit a legacy scratch group record
    if (projectId === scratchProjectId) return [{ origin: 'scratch', kind: remembered[key] }];
    // a bare `<projectId>` key resolves in the project scope; a worktree key falls back to it
    if (projectId === key) return [{ origin: 'project', kind: remembered[key] }];
    return [{ origin: 'worktree', kind: remembered[key] }, { origin: 'project', kind: remembered[projectId] }];
  }

  // publish the launch resolutions from one store read so the web does not rederive them
  async launchResolutions(scopeKeys: Iterable<string>): Promise<Map<string, LaunchResolution>> {
    const launchable = this.launchableKinds();
    const capabilities = adapterCapabilities(this.config.adapters);
    const remembered = await this.worktreeStore.launchProfiles().catch(() => ({} as Record<string, AgentKind | undefined>));
    const resolutions = new Map<string, LaunchResolution>();
    for (const key of new Set(scopeKeys)) resolutions.set(key, resolveLaunchProfile(launchable, this.rememberedChain(key, remembered), capabilities, this.defaultAgent()));
    return resolutions;
  }

  // compose the inner shell command for a launch of `kind`: [program, …adapter args,
  // …operator args] from the kind's configured entry, then a review run's own arguments
  // with the operator flags they replace dropped; persistent codex context is added only
  // after model and security compilation; a kind with no entry cannot launch
  private composeKindLaunch(kind: AgentKind, input: ChosenLaunchInput, review?: ReviewRunLaunch, terminal?: TerminalLaunch): string | undefined {
    const adapter = adapterFor(kind);
    const configured = this.config.adapters[kind];
    if (adapter === undefined || configured === undefined) return undefined;
    const spec = adapter.launch(input);
    // fixed review restrictions remain separate from manual security
    if (review !== undefined) {
      const modelIndex = review.extraArgs.findIndex(argument => argument === '--model' || argument === '-m');
      const requested = modelIndex < 0 ? undefined : { model: review.extraArgs[modelIndex + 1]! };
      const selected = resolveAllowedLaunchModel(kind, configured, requested);
      const replacements = new Map(review.replacedFlags);
      const extra = [...review.extraArgs];
      // an explicit policy owns model selection even when the preset omits it
      if (selected !== undefined) {
        replacements.set('--model', 'one');
        replacements.set('-m', 'one');
        if (modelIndex < 0) extra.push('--model', selected.model);
      }
      const reviewed: LaunchSpec = { args: [...spec.args, ...withoutFlags(configured.args, replacements), ...extra], ...(spec.env === undefined ? {} : { env: spec.env }) };
      const contextual = withCodexResponseUrlContext(kind, input.responseOrigin, reviewed);
      return composeLaunch(configured.program, contextual.args, [], contextual.env, configured.env, configured.setup);
    }
    const selection = input.model === undefined && input.prepared === undefined ? undefined : { ...(input.model === undefined ? {} : { model: input.model }), ...(input.prepared === undefined ? {} : { security: input.prepared.security }) };
    const compiled = compileNativeLaunch(kind, input, configured.args, selection, spec);
    const contextual = withCodexResponseUrlContext(kind, input.responseOrigin, compiled);
    // scope the reserved generation to the native command, not its setup or shell
    const env = terminal === undefined ? configured.env : { ...configured.env, [terminalLaunchVariable]: terminal.generation };
    return composeLaunch(configured.program, contextual.args, [], contextual.env, env, configured.setup);
  }

  // the inner command for a worktree launch with its current tunneled origin
  private async worktreeCommand(worktree: Worktree, kind: AgentKind, input: LaunchRequest, terminal?: TerminalLaunch): Promise<string | undefined> {
    const files = await this.adapterFiles(kind);
    const responseOrigin = worktreePlace(worktree).responseOrigin;
    return this.composeKindLaunch(kind, { mode: input.mode, ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }), cwd: worktree.identity, sandboxed: input.sandboxed, ...(responseOrigin === undefined ? {} : { responseOrigin }), ...(input.model === undefined ? {} : { model: input.model }), ...(input.prepared === undefined ? {} : { prepared: input.prepared }), ...(files === undefined ? {} : { files }) }, undefined, terminal);
  }

  // the inner command for a directory or scratch launch with its Place origin
  private async scratchCommand(kind: AgentKind, cwd: string, responseOrigin?: string, model?: ModelSetting, prepared?: PreparedLaunchChoice, conversationId?: string, terminal?: TerminalLaunch): Promise<string | undefined> {
    const files = await this.adapterFiles(kind);
    const mode = conversationId === undefined ? { mode: 'fresh' as const } : { mode: 'resume' as const, conversationId };
    return this.composeKindLaunch(kind, { ...mode, cwd, sandboxed: false, ...(responseOrigin === undefined ? {} : { responseOrigin }), ...(model === undefined ? {} : { model }), ...(prepared === undefined ? {} : { prepared }), ...(files === undefined ? {} : { files }) }, undefined, terminal);
  }

  // resolve the authenticated account home independently from the launch directory
  agentHome(projectId?: string): string {
    // preserve offline settings without authorizing a guessed account
    if (this.config.launchHome === null) throw new Error('launch_home_unavailable');
    return this.config.launchHome ?? accountHome(this.config.projects, projectId);
  }

  // every configured Place over the current Worktree snapshot
  private async places(): Promise<Place[]> {
    this.scratchHomeValue ??= scratchHome(this.config.scratchDirectory, this.config.projects, this.config.launchHome);
    return configuredPlaces(this.discoveredWorktrees(), this.config.projects, await this.scratchHomeValue);
  }

  // the configured Scratch folder's Place, which a Scratch launch joins
  async scratchPlace(): Promise<Place> {
    const place = (await this.places()).find(candidate => candidate.kind === 'scratch');
    // an unresolved launch account cannot supply a default scratch folder
    if (place === undefined) throw new Error('no configured Scratch Place');
    return place;
  }

  // the Place of an available directory Project, which its in-place launch joins
  async directoryPlace(projectId: string): Promise<Place | undefined> {
    return (await this.places()).find(candidate => candidate.kind === 'directory' && candidate.projectId === projectId);
  }

  // an idle login shell Remove may close: never a transient stack-command pane, a pane with
  // a console role, or a pane the operator has open as a Terminal
  private idleLandingShell(pane: Pane): boolean {
    if (pane.sessionName?.startsWith('rac-stack-')) return false;
    // a Review run's pane stays its run's, even once its Agent has exited to the shell
    if (pane.reviewRun !== undefined) return false;
    if (pane.role !== undefined || this.paneHasOpenTerminal(pane)) return false;
    return pane.command === this.hostShellName;
  }

  // every pane on every socket, the sockets listed concurrently, in discovery order
  private async listedPanes(): Promise<Array<{ socket: SocketRef; pane: Pane }>> {
    const sockets = await this.finder.find();
    const listed = await Promise.all(sockets.map(async socket => ({ socket, panes: await this.panes.listPanes(socket) })));
    return listed.flatMap(({ socket, panes }) => panes.map(pane => ({ socket, pane })));
  }

  // the session a launch or a Console shell at a Place joins: its live Agent's, else the one
  // holding its Console shells, else the one holding its Stack process, else any pane in the
  // marked Workspace, so a launch never replaces or modifies an existing Place session
  private async placeSession(place: Pick<Place, 'id'>): Promise<TmuxSession | undefined> {
    const agent = await this.placeAgentSession(place.id);
    if (agent !== undefined) return agent;
    const panes = await this.markedPanes(place);
    const member = panes.find(pane => pane.role === 'shell') ?? panes.find(pane => pane.role === processPaneRole) ?? panes[0];
    return member === undefined ? undefined : { socket: member.socket, session: member.sessionId };
  }

  // prove one existing session still carries the exact Place mark
  private async placeSessionMarked(placeId: string, session: TmuxSession): Promise<boolean> {
    const marked = await run(this.tmux, ['-S', session.socket.path, 'show-options', '-v', '-t', session.session, '@rac_place']).catch(() => undefined);
    return marked?.code === 0 && marked.stdout.trim() === placeId;
  }

  // prove a task pane still has its immutable console marks, Place session, cwd and liveness
  async verifyNewTaskWindow(window: NewTaskWindow): Promise<boolean> {
    const socket = (await this.finder.find()).find(candidate => candidate.fingerprint === window.socket.fingerprint && candidate.path === window.socket.path);
    // reject a restarted or missing tmux server before addressing its pane id
    if (socket === undefined || !await this.placeSessionMarked(window.placeId, { socket, session: window.session })) return false;
    const format = '#{pane_id}\t#{session_id}\t#{pane_dead}\t#{pane_current_path}\t#{@rac_role}\t#{@rac_new_task_operation}\t#{@rac_new_task_fingerprint}';
    const shown = await run(this.tmux, ['-S', socket.path, 'display-message', '-p', '-t', window.pane, format]).catch(() => undefined);
    // require every exact task marker on one live pane in the same session
    if (shown?.code !== 0) return false;
    const [pane, session, dead, cwd, role, operationId, taskFingerprint] = shown.stdout.trimEnd().split('\t');
    return pane === window.pane && session === window.session && dead === '0' && cwd === window.cwd && role === 'shell' && operationId === window.operationId && taskFingerprint === window.taskFingerprint;
  }

  // recover one unique task pane by its server-owned operation tag without creating another
  async findNewTaskWindow(placeId: string, operationId: string, taskFingerprint: string, cwd: string): Promise<NewTaskWindowLookup> {
    const matches: NewTaskWindow[] = [];
    // inspect only panes already inside this Place-marked Workspace
    for (const pane of await this.markedPanes({ id: placeId })) {
      const candidate: NewTaskWindow = { pane: pane.paneId, socket: pane.socket, session: pane.sessionId, cwd, placeId, operationId, taskFingerprint };
      const marks = await run(this.tmux, ['-S', pane.socket.path, 'display-message', '-p', '-t', pane.paneId, '#{@rac_new_task_operation}\t#{@rac_new_task_fingerprint}']).catch(() => undefined);
      // retain only panes carrying this operation's exact tags
      if (marks?.code === 0 && marks.stdout.trimEnd() === `${operationId}\t${taskFingerprint}`) matches.push(candidate);
    }
    // distinguish safe absence from a stale or duplicate task target
    if (matches.length === 0) return { status: 'absent' };
    if (matches.length !== 1 || !await this.verifyNewTaskWindow(matches[0]!)) return { status: 'unverified' };
    return { status: 'found', window: matches[0]! };
  }

  // start one task-owned shell window beside existing holders and panes without changing the session
  async openNewTaskWindow(worktree: Worktree, operationId: string, taskFingerprint: string, task: string): Promise<NewTaskWindow | undefined> {
    return await this.withMaintenanceAdmission<NewTaskWindow | undefined>(undefined, undefined, async () => await this.openNewTaskWindowAdmitted(worktree, operationId, taskFingerprint, task));
  }

  // keep the admitted task-window lifecycle in one owner method
  private async openNewTaskWindowAdmitted(worktree: Worktree, operationId: string, taskFingerprint: string, task: string): Promise<NewTaskWindow | undefined> {
    const key = `new-task:${operationId}`;
    // serialize duplicate requests for the same durable operation
    if (this.pending.has(key)) return undefined;
    this.pending.add(key);
    try {
      const joined = await this.placeSession(worktree);
      // never create a second Workspace session for New Task
      if (joined === undefined || !await this.placeSessionMarked(worktree.id, joined)) return undefined;
      const path = worktreeHostRoot(worktree);
      const home = dirname(path);
      const shell = this.hostSocket === undefined ? this.localShell : this.hostShell;
      const command = hostCommand(`cd -- ${interactiveShellQuote(path, shell)} && eval ${interactiveShellQuote(task, shell)}`, home, undefined, shell);
      const argv = terminalColorFallbackArgv(this.hostSocket === undefined ? this.tmux : 'tmux', this.paneTheme, [shell, '-lc', interactiveShellBootstrap(command, home, shell, true)]);
      const pane = await this.openPane(joined, path, argv, worktree.identity);
      // leave the selected Agent untouched when preparation fails
      if (pane === undefined) return undefined;
      const configured = await this.finishCreatedPane(joined.socket.path, pane, worktree.identity, async () =>
        (await run(this.tmux, ['-S', joined.socket.path, 'set-option', '-p', '-t', pane, '@rac_role', 'shell', ';', 'set-option', '-p', '-t', pane, '@rac_pane_name', 'New task', ';', 'set-option', '-p', '-t', pane, '@rac_new_task_operation', tmuxLiteralArg(operationId), ';', 'set-option', '-p', '-t', pane, '@rac_new_task_fingerprint', tmuxLiteralArg(taskFingerprint)])).code === 0);
      // finishCreatedPane already removed an incompletely marked window
      if (!configured) return undefined;
      const window: NewTaskWindow = { pane, socket: joined.socket, session: joined.session, cwd: path, placeId: worktree.id, operationId, taskFingerprint };
      // retain only a live pane whose exact marks and Workspace still verify
      if (await this.verifyNewTaskWindow(window)) return window;
      await run(this.tmux, ['-S', joined.socket.path, 'kill-pane', '-t', pane]).catch(() => undefined);
      return undefined;
    } finally {
      this.pending.delete(key);
    }
  }

  // kill every idle interactive shell sitting exactly in this Worktree in its Workspace session —
  // remove's first step, so a removed checkout leaves no dangling shell pane behind. A running
  // agent does not report the shell command, so its pane is never touched.
  async killWorktreeShells(worktree: Worktree): Promise<void> {
    for (const { socket, pane } of await this.listedPanes()) {
      if (pane.placeMark !== worktree.id) continue;
      // leave a Console shell and any pane open as a Terminal alone; the operator ends those
      // deliberately (Remove is separately refused while a Console shell exists)
      if (!this.idleLandingShell(pane)) continue;
      if (!await this.paneRootIsWorktree(worktree, pane.path)) continue;
      await this.panes.close(socket, pane.paneId).catch(() => false);
    }
  }

  // the Console shells the operator created at this Place: panes marked `@rac_role=shell` in
  // its Workspace session, wherever their shells have `cd`'d. Drives the panes API (rename,
  // end), the Remove gate, and the launch "join the shells' session" rule.
  async placeConsoleShells(place: Pick<Place, 'id'>): Promise<Pane[]> {
    return (await this.placePanes(place)).filter(pane => pane.role === 'shell');
  }

  // Every pane the console may stream for a Place: every pane of the tmux sessions marked as its
  // Workspace (`@rac_place`), its live Agent's window, its Console shells, an idle landing shell,
  // and nothing from any other session, even a pane sat in the Place's folder. Membership for
  // the Place pane socket and the source of the panes-API listing. The console's own
  // `rac-stack-*` sessions are never marked, so their transient command runs never count.
  // A holder's pane is never one: the process it holds is an Agent's, driven without its pane.
  async placePanes(place: Pick<Place, 'id'>): Promise<Pane[]> {
    return (await this.markedPanes(place)).filter(pane => pane.role !== holderPaneRole);
  }

  // every pane of the sessions marked as the Place's Workspace
  private async markedPanes(place: Pick<Place, 'id'>): Promise<Pane[]> {
    const sockets = await this.finder.find();
    return (await Promise.all(sockets.map(socket => this.panes.listPanes(socket)))).flat().filter(pane => pane.placeMark === place.id);
  }

  // whether a Console shell is busy (its foreground command is not the login shell), so the
  // panes API can ask the operator to confirm ending it
  consoleShellBusy(pane: Pane): boolean {
    return pane.command !== this.shellName;
  }

  // is a shell's git toplevel exactly this worktree (a subdirectory counts, a nested checkout does not)?
  private async paneRootIsWorktree(worktree: Worktree, paneCwd: string): Promise<boolean> {
    // a shell already at the worktree root needs no git resolution
    if (worktreeMatchesWorkspace(worktree, paneCwd)) return true;
    return worktreeMatchesWorkspace(worktree, await this.paneRoot(paneCwd));
  }
  // label a pane (or a session's active pane) so its tab reads as its Place or modal flow
  private async labelPane(socketPath: string | undefined, target: string, label: string): Promise<boolean> {
    return await this.setLaunchOption(socketPath, target, 'pane', '@rac_display_label', label);
  }
  // launch one ordinary scratch agent of the resolved (or requested) kind at the Scratch Place:
  // the configured Scratch directory when set, else the account home
  async launchHome(kind?: AgentKind, model?: ModelSetting, sandboxed?: boolean, prepared?: PreparedLaunchChoice, spawnedBy?: string): Promise<boolean> {
    // an offline account must not launch under a guessed scratch home
    if (this.config.launchHome === null && this.config.scratchDirectory === undefined) return false;
    return await this.launchRemembering(await this.scratchPlace(), scratchLaunchKey, kind, model, sandboxed, prepared, spawnedBy);
  }

  // launch one agent directly in a non-git `directory` Project — the same in-place spawn
  // Scratch uses (no Worktree), joining the Project's Place and labeled with the Project so
  // its tab reads as the Project; discovery keeps its notes and console-named conversations
  // under the Scratch persistence key for the directory. Only an available `directory` Project
  // launches this way: a `repository` Project launches through its Worktrees, and an
  // unavailable one has nothing to launch into. Remembers the kind under the Project scope.
  async launchProjectDirectory(projectId: string, kind?: AgentKind, model?: ModelSetting, sandboxed?: boolean, prepared?: PreparedLaunchChoice, spawnedBy?: string): Promise<boolean> {
    const place = await this.directoryPlace(projectId);
    return place !== undefined && await this.launchRemembering(place, projectId, kind, model, sandboxed, prepared, spawnedBy);
  }

  // launch a fresh agent at any Place through its own launch: a Worktree's, a directory
  // Project's, the Scratch folder's, or in place in an ad-hoc Scratch folder, remembering the kind
  // under that folder's own scope. Only Open folder launches in an ad-hoc folder. A Conductor's
  // worker names it as `spawnedBy` (ADR 0018).
  async launchAt(place: Place, kind?: AgentKind, model?: ModelSetting, sandboxed?: boolean, prepared?: PreparedLaunchChoice, spawnedBy?: string): Promise<boolean> {
    if (place.kind === 'worktree') return await this.launch(place.id, kind, model, sandboxed, spawnedBy, prepared);
    if (place.kind === 'directory') return await this.launchProjectDirectory(place.projectId, kind, model, sandboxed, prepared, spawnedBy);
    return place.adhoc === true ? await this.launchRemembering(place, place.id, kind, model, sandboxed, prepared, spawnedBy) : await this.launchHome(kind, model, sandboxed, prepared, spawnedBy);
  }

  // launch in place with the resolved or requested kind; storage failures never fail a launch
  private async launchRemembering(place: Place, scope: string, kind?: AgentKind, model?: ModelSetting, sandboxed?: boolean, prepared?: PreparedLaunchChoice, spawnedBy?: string): Promise<boolean> {
    const resolved = await this.resolveLaunchKind(scope, kind);
    // refuse an unconfigured or unlaunchable kind
    if (resolved === undefined) return false;
    // structured transport owns its own admission through holder creation
    if (launchTransport(resolved, this.config.adapters) === 'structured') return await this.launchInPlaceRemembering(place, scope, resolved, model, sandboxed, prepared, spawnedBy);
    return await this.withMaintenanceAdmission(resolved, false, async () => await this.launchInPlaceRemembering(place, scope, resolved, model, sandboxed, prepared, spawnedBy));
  }

  // retain the pane launch's admission through its launch-profile completion
  private async launchInPlaceRemembering(place: Place, scope: string, kind: AgentKind, model?: ModelSetting, sandboxed?: boolean, prepared?: PreparedLaunchChoice, spawnedBy?: string): Promise<boolean> {
    const launched = await this.launchInPlace(place, kind, model, sandboxed, prepared, spawnedBy);
    // a one-off scratch choice or a conductor worker does not change later launches
    if (launched && scope !== scratchLaunchKey && spawnedBy === undefined) await this.worktreeStore.rememberLaunchProfile(scope, kind).catch(() => {});
    return launched;
  }

  // launch one dedicated advisor in a fixed server-owned checkout
  async launchUpdateAdvisor(repository: string, targetSha: string): Promise<boolean> {
    // reject malformed internal paths
    if (!repository.startsWith('/') || repository.includes('\0') || !isFullGitSha(targetSha)) return false;
    const program = this.codexProgram();
    // report unavailable when no Codex binary is configured
    if (program === undefined) return false;
    // share normal codex account settings even with a host executable override
    const configured = this.config.adapters.codex;
    const operatorArgs = withoutFlags(configured?.args ?? [], updateAdvisorReplacedFlags);
    // setup remains tied to its configured executable
    const command = composeLaunch(program, [], operatorArgs, {}, configured?.env, program === configured?.program ? configured.setup : undefined, updateAdvisorArgs);
    const label = updateAdvisorPendingLabel(targetSha);
    return await this.withMaintenanceAdmission(undefined, false, async () => await this.launchUpdateAdvisorAdmitted(repository, command, label));
  }

  // keep the admitted advisor lifecycle through pane metadata completion
  private async launchUpdateAdvisorAdmitted(repository: string, command: string, label: string): Promise<boolean> {
    // the advisor is a modal flow, never part of a Place: its own uniquely named session every time
    const key = `advisor:${repository}:${label}`;
    if (this.pending.has(key)) return false;
    this.pending.add(key);
    try {
      const id = randomBytes(18).toString('base64url');
      const session = `rac-${id.slice(0, 12)}`;
      const pane = await this.openLaunchPane({ cwd: repository, home: this.agentHome() }, command, id, session, repository);
      // nothing was created to roll back
      if (pane === undefined) return false;
      // protect the pane until its label is complete
      return await this.finishCreatedPane(this.hostSocket, pane, repository, async () => await this.labelPane(this.hostSocket, pane, label));
    } finally { this.pending.delete(key); }
  }

  // resume an exact pane conversation and identify only the pane this launch opened
  async resumeScratch(place: Place, conversationId: string, prepared: PreparedLaunchChoice, closeSource: () => Promise<boolean>, spawnedBy: string | undefined, bindRestartAgent: BindRestartAgent): Promise<{ agentId: string } | { sourceClosed: boolean }> {
    const kind = prepared.kind;
    // never fall back to the latest conversation in a shared folder
    if (place.kind !== 'scratch' || launchTransport(kind, this.config.adapters) !== 'tmux' || adapterFor(kind)?.conversations?.validId(conversationId) !== true) return { sourceClosed: false };
    let sourceClosed = false;
    let agentId: string | undefined;
    // reserve the place and prepare its command before asking the transport to close the source
    const launched = await this.launchInPlace(place, kind, prepared.model, undefined, prepared, spawnedBy, { conversationId, closeSource: async () => {
      sourceClosed = await closeSource();
      return sourceClosed;
    }, identify: async (pane, birth, socket) => {
      agentId = await this.releaseRestartPane(pane, birth, bindRestartAgent, socket);
      return agentId !== undefined;
    } });
    return launched && agentId !== undefined ? { agentId } : { sourceClosed };
  }

  // arm and durably bind the created pane before waking its startup gate
  private async releaseRestartPane(pane: string, birth: RestartPaneBirth, bind: BindRestartAgent, socket?: SocketRef): Promise<string | undefined> {
    const knownPath = socket?.path ?? this.hostSocket;
    const reported = knownPath === undefined ? await run(this.tmux, ['display-message', '-p', '-t', pane, '#{socket_path}']) : undefined;
    // bridged sockets are addressed through their mounted path
    const path = knownPath ?? (reported?.code === 0 ? reported.stdout.trim() : '');
    if (path === '' || birth.selector === undefined) return undefined;
    const canonical = await realpath(path).catch(() => path);
    const found = (await this.finder.find()).find(candidate => candidate.path === canonical);
    // a different socket cannot inherit the launch receipt
    if (found === undefined || socket !== undefined && found.fingerprint !== socket.fingerprint) return undefined;
    const exactPane = `#{==:${restartPaneBirthFormat},${birth.selector}}`;
    const armed = await run(this.tmux, ['-S', found.path, 'if-shell', '-F', '-t', pane, exactPane, `set-option -p -t ${pane} ${terminalGenerationOption} ${birth.generation}`, 'display-message -p skipped']);
    // require the gate's exact pane and process birth before journaling it
    if (armed.code !== 0 || armed.stdout.trim() !== '') return undefined;
    const observed = await this.readRestartPane(found, pane);
    if (observed === undefined || observed.selector !== birth.selector || observed.generation !== birth.generation || observed.release !== '') return undefined;
    const receipt: RestartTmuxReceipt = { socket: found.fingerprint, paneId: pane, generation: birth.generation, server: observed.server, pane: observed.pane };
    const agentId = restartTerminalAgentId(found.fingerprint, pane, receipt.generation, receipt.pane);
    // no adapter code can run until binding is durable and the same gate remains staged
    if (!await bind(agentId, receipt) || !await this.restartPaneCurrent(receipt, false)) return undefined;
    const current = `#{&&:${exactPane},#{==:${restartGenerationFormat},${birth.generation}}}`;
    const release = terminalRestartRelease(receipt.generation, receipt.pane);
    const wake = await run(this.tmux, ['-S', found.path, 'if-shell', '-F', '-t', pane, current,
      `set-option -p -t ${pane} ${restartReleaseOption} ${release} ; wait-for -S ${birth.generation}`, 'display-message -p skipped']);
    return wake.code === 0 && wake.stdout.trim() === '' ? agentId : undefined;
  }

  // recheck stored birth and release on the actual tmux server before handing over work
  async restartPaneCurrent(receipt: RestartTmuxReceipt, released = true): Promise<boolean> {
    const socket = (await this.finder.find()).find(candidate => candidate.fingerprint === receipt.socket);
    // a different socket or a respawned pane cannot inherit the persisted transfer
    if (socket === undefined) return false;
    const observed = await this.readRestartPane(socket, receipt.paneId);
    return observed?.generation === receipt.generation && observed.release === (released ? terminalRestartRelease(receipt.generation, receipt.pane) : '')
      && isDeepStrictEqual(observed.server, receipt.server) && isDeepStrictEqual(observed.pane, receipt.pane);
  }

  // verify tmux readback and both live proc birth times against one socket
  private async readRestartPane(socket: SocketRef, paneId: string) {
    const reply = await run(this.tmux, ['-S', socket.path, 'display-message', '-p', '-t', paneId, `${restartPaneBirthFormat}\t${restartGenerationFormat}\t${restartReleaseFormat}`]);
    const [selector, generation, release = ''] = reply.stdout.trimEnd().split('\t');
    const selected = restartSelectorPattern.exec(selector ?? '');
    // reject an absent, rebound or reused pane
    if (reply.code !== 0 || selected === null || selected[1] !== paneId) return undefined;
    const [server, pane] = await Promise.all([terminalProcessBirth(Number(selected[2])), terminalProcessBirth(Number(selected[3]))]);
    // ensure the socket still owns the readback after checking proc state
    if (server === undefined || pane === undefined || !(await this.finder.find()).some(candidate => candidate.fingerprint === socket.fingerprint)) return undefined;
    return { selector, generation, release, server, pane };
  }

  // launch into a directory-Project or Scratch Place without modifying an idle shell's input
  private async launchInPlace(place: Place, kind: AgentKind, model?: ModelSetting, sandboxed?: boolean, prepared?: PreparedLaunchChoice, spawnedBy?: string, resume?: { conversationId: string; closeSource: () => Promise<boolean>; identify: (pane: string, birth: RestartPaneBirth, socket?: SocketRef) => Promise<boolean> }): Promise<boolean> {
    // the structured owner retains its own admission across holder creation
    if (launchTransport(kind, this.config.adapters) === 'structured') return await this.launchInPlaceAdmitted(place, kind, model, sandboxed, prepared, spawnedBy, resume);
    return await this.withMaintenanceAdmission(kind, false, async () => await this.launchInPlaceAdmitted(place, kind, model, sandboxed, prepared, spawnedBy, resume));
  }

  // perform one launch only while its owning admission remains live
  private async launchInPlaceAdmitted(place: Place, kind: AgentKind, model?: ModelSetting, sandboxed?: boolean, prepared?: PreparedLaunchChoice, spawnedBy?: string, resume?: { conversationId: string; closeSource: () => Promise<boolean>; identify: (pane: string, birth: RestartPaneBirth, socket?: SocketRef) => Promise<boolean> }): Promise<boolean> {
    if (this.pending.has(place.id)) { console.warn(`[launch] ${place.home}: a launch is already in progress`); return false; }
    this.pending.add(place.id);
    try {
      // automatic and manual launches share explicit-list enforcement
      const validatedModel = resolveAllowedLaunchModel(kind, this.config.adapters[kind], model, { nativeDefaultValidated: prepared !== undefined });
      model = prepared === undefined ? validatedModel : model === undefined ? undefined : { ...model };
      // a structured Agent runs under a holder rather than in a pane (ADR 0015)
      if (launchTransport(kind, this.config.adapters) === 'structured') return await this.startStructured(place, kind, { ...(model === undefined ? {} : { model }), sandboxed: structuredSandboxed(kind, sandboxed), ...(prepared === undefined ? {} : { security: prepared.security, nativeDefaultValidated: true as const }) });
      // under the Docker bridge the host-visible path is what the host tmux can cd into; HOME is
      // the default account home for every directory-Project and Scratch launch
      const site: LaunchSite = { cwd: placeHostRoot(place), home: this.agentHome() };
      const id = randomBytes(18).toString('base64url');
      const terminal = terminalLaunch(kind, id);
      const command = await this.scratchCommand(kind, site.cwd, place.responseOrigin, model, prepared, resume?.conversationId, terminal);
      if (command === undefined) { console.warn(`[launch] ${place.home}: agent kind ${kind} produced no launch command`); return false; }
      // an exact resume must not spawn a second writer if closure is refused
      if (resume !== undefined && !await resume.closeSource()) return false;
      const marks: PaneMarks = { sandboxed: false, ...(spawnedBy === undefined ? {} : { spawnedBy }), ...(terminal === undefined ? {} : { terminal }) };
      const birth: RestartPaneBirth | undefined = resume === undefined ? undefined : { generation: id };
      const joined = await this.placeSession(place);
      if (joined !== undefined) {
        const pane = await this.launchInSessionWindow(site, command, id, marks, joined, place.home, birth);
        // the window failed or already rolled back
        if (pane === undefined) return false;
        // protect the pane until its label and restart identity are complete
        return await this.finishTerminalPane(joined.socket.path, pane, place.home, marks, async () => await this.labelPane(joined.socket.path, pane, place.label) && (resume === undefined || await resume.identify(pane, birth!, joined.socket)), birth);
      }
      const session = await this.availableSessionName(placeSessionName(place));
      const pane = await this.openLaunchPane(site, command, id, session, place.home, birth);
      if (pane === undefined) return false;
      // protect the pane until all place metadata and restart identity are complete
      return await this.finishTerminalPane(this.hostSocket, pane, place.home, marks, async () => await this.markSessionPlace(this.hostSocket, pane, place.id) && await this.labelPane(this.hostSocket, pane, place.label) && await this.markConsoleManaged(this.hostSocket, pane) && await this.markLaunch(this.hostSocket, pane, marks) && (resume === undefined || await resume.identify(pane, birth!)), birth);
    } finally {
      this.pending.delete(place.id);
    }
  }

  // Open a detached pane running the composed launch at the site — the host bootstrap on the
  // bridge socket, else the local runner, which keeps the command out of the process table — as a
  // window of the joined session, else as a new session of that name.
  private async openLaunchPane(site: LaunchSite, command: string, id: string, at: TmuxSession | string, logName: string, birth?: RestartPaneBirth): Promise<string | undefined> {
    const authorize = this.launchObservation.getStore()?.authorize;
    // launch the bridge login shell only after an exact restart release
    if (this.hostSocket !== undefined) {
      const argv = this.hostShellArgv(expandHomeCommand(command, site.cwd), site.home);
      // the resolved session can span a launch-options invalidation
      if (authorize !== undefined) await authorize();
      return await this.openPane(at, site.cwd, birth === undefined ? argv : this.restartGateArgv(argv, 'tmux', birth.generation), logName, birth, true);
    }
    const { descriptor, runner } = await this.writeLaunchDescriptor(id, command, site, birth);
    let pane: string | undefined;
    try {
      const argv = terminalColorFallbackArgv(this.tmux, this.paneTheme, [process.execPath, runner, descriptor]);
      // validate after both session selection and descriptor preparation
      if (authorize !== undefined) await authorize();
      pane = await this.openPane(at, undefined, argv, logName, birth, true);
      return pane;
    } finally {
      // clean failed or refused launch descriptors
      if (pane === undefined) await unlink(descriptor).catch(() => {});
    }
  }

  // wait before any login shell or adapter setup can run
  private restartGateArgv(argv: string[], tmux: string, generation: string): string[] {
    // read field 22 after removing the parenthesized proc name
    const startTime = `$(IFS= read -r stat < "/proc/$$/stat" && set -- \${stat##*) } && shift 19 && printf '%s' "$1")`;
    const gate = `timeout 60 "$1" wait-for "$2" && [ "$("$1" display-message -p -t "$TMUX_PANE" '${restartReleaseFormat}')" = "$2:$$:${startTime}" ] || exit 1\nshift 2\nexec "$@"`;
    return ['/bin/sh', '-c', gate, 'rac-restart', tmux, generation, ...argv];
  }

  // Open a detached pane running `argv` as a new window of a joined session, else as a new session
  // of that name on the launch socket, and return its pane id, which later options target: a bare
  // session name can resolve to a window of the same name in another session.
  private async openPane(at: TmuxSession | string, cwd: string | undefined, argv: readonly string[], logName: string, birth?: RestartPaneBirth, observe = false): Promise<string | undefined> {
    const observation = observe && birth === undefined ? this.launchObservation.getStore() : undefined;
    const create = typeof at === 'string'
      ? [...(this.hostSocket === undefined ? [] : ['-S', this.hostSocket]), 'new-session', '-d', '-s', tmuxFormatLiteral(at)]
      : ['-S', at.socket.path, 'new-window', '-d', '-t', at.session];
    const format = observation !== undefined ? `${restartPaneBirthFormat}\t#{socket_path}` : birth === undefined ? '#{pane_id}' : restartPaneBirthFormat;
    const created = await run(this.tmux, [...create, ...(cwd === undefined ? [] : ['-c', tmuxFormatLiteral(cwd)]), '-P', '-F', format, '--', ...argv]);
    if (created.code !== 0) {
      console.error(`[launch] ${logName}: tmux ${typeof at === 'string' ? `new-session '${at}'` : `new-window in '${at.session}'`} failed (code ${created.code})${created.stderr.trim() === '' ? '' : `: ${created.stderr.trim()}`}`);
      return undefined;
    }
    const selector = created.stdout.trim();
    // capture the created pane and birth before waiting for its agent to appear
    if (observation !== undefined) {
      observation.paneCreated = true;
      return await this.observePane(at, selector, observation);
    }
    // ordinary launches need only the pane id
    if (birth === undefined) return selector;
    // keep only a valid server and pane birth selector for restart
    if (!restartSelectorPattern.test(selector)) return undefined;
    birth.selector = selector;
    return selector.split(':')[0];
  }

  // resolve the actual socket and startup process named by tmux at creation
  private async observePane(at: TmuxSession | string, output: string, observation: LaunchObservation): Promise<string | undefined> {
    const [selector, reportedSocket] = output.split('\t');
    const selected = restartSelectorPattern.exec(selector ?? '');
    // refuse malformed creation metadata before making any readiness claim
    if (selected === null) return undefined;
    const [, paneId, serverPid, panePid] = selected;
    const path = typeof at === 'string' ? this.hostSocket ?? reportedSocket : at.socket.path;
    // an unproved creation cannot authorize metadata or rollback
    if (path === undefined || path === '') return undefined;
    const canonical = await realpath(path).catch(() => path);
    const [server, pane, socket] = await Promise.all([
      terminalProcessBirth(Number(serverPid)), terminalProcessBirth(Number(panePid)),
      typeof at === 'string' ? this.finder.find().then(sockets => sockets.find(candidate => candidate.path === canonical)) : at.socket
    ]);
    // inability to prove birth must never fall back to side effects on a bare pane id
    if (socket === undefined || server === undefined || pane === undefined) return undefined;
    observation.receipt = {
      pane: { socket, paneId: paneId!, server, pane },
      // correlate the launch to exactly one pane on its tmux server
      matches: agent => agent.pane?.socketFingerprint === socket.fingerprint && agent.pane.paneId === paneId,
      // fail closed if the selected pane or server was replaced while waiting
      current: async () => {
        const current = await this.readRestartPane(socket, paneId!);
        return isDeepStrictEqual(current?.server, server) && isDeepStrictEqual(current?.pane, pane);
      }
    };
    return paneId;
  }

  // the bridge login shell exec'ing `command` through the interactive bootstrap with the account's
  // HOME and PATH, or with no command the interactive shell itself under that HOME; colors are
  // established before the shell or the command starts
  private hostShellArgv(command: string, home: string): string[] {
    return terminalColorFallbackArgv('tmux', this.paneTheme, [this.hostShell, '-lc', interactiveShellBootstrap(command === '' ? '' : hostCommand(command, home), home, this.hostShell)]);
  }

  // where a worktree launch runs: its host root with its Project's account home on the bridge,
  // else the checkout with the local shell's own HOME
  private worktreeSite(worktree: Worktree): LaunchSite {
    return this.hostSocket === undefined ? { cwd: worktree.identity, home: '$HOME' } : { cwd: worktreeHostRoot(worktree), home: this.agentHome(worktree.projectId) };
  }

  // launch a fresh agent in a worktree, resolving the kind (or using the requested one); a
  // Conductor's worker names it as `spawnedBy` (ADR 0018), which only a pane launch records
  async launch(worktreeId: string, kind?: AgentKind, model?: ModelSetting, sandboxed?: boolean, spawnedBy?: string, prepared?: PreparedLaunchChoice, bindRestartAgent?: BindRestartAgent): Promise<boolean> {
    return await this.launchWorktree(worktreeId, { mode: 'fresh', ...(kind === undefined ? {} : { kind }), ...(model === undefined ? {} : { model }), ...(sandboxed === undefined ? {} : { sandboxed }), ...(spawnedBy === undefined ? {} : { spawnedBy }), ...(prepared === undefined ? {} : { prepared }), bindRestartAgent });
  }

  // launch a Review run's Agent (ADR 0010): a `kind` pane in the Worktree's Workspace, fresh or
  // resuming the run's conversation (an id its Adapter accepts), always a new window, with the
  // run's read-only arguments composed in. The pane is marked
  // `@rac_review_run=<runId>` (so other launch flows and completion notifications
  // leave it alone) and labelled with the run. It joins the Place's session, else any session
  // marked as its Workspace, else starts one under a free name, never displacing another
  // session. The kind is not remembered as the Worktree's last-used one. Another launch in
  // flight at the Worktree is waited out rather than refused: a tour and its Code review
  // may launch together.
  async launchReviewRun(worktreeId: string, kind: AgentKind, review: ReviewRunLaunch): Promise<boolean> {
    const worktree = this.worktreeById(worktreeId);
    const resumable = review.conversationId === undefined || adapterFor(kind)?.conversations?.validId(review.conversationId) === true;
    if (worktree === undefined || !this.isLaunchableKind(kind) || !reviewRunIdPattern.test(review.runId) || !resumable) { console.warn(`[launch] review run: cannot launch ${kind} in ${worktreeId}`); return false; }
    return await this.withMaintenanceAdmission(kind, false, async () => await this.launchReviewRunAdmitted(worktree, kind, review));
  }

  // retain review admission while waiting for and completing its exact pane
  private async launchReviewRunAdmitted(worktree: Worktree, kind: AgentKind, review: ReviewRunLaunch): Promise<boolean> {
    const worktreeId = worktree.id;
    if (!await this.waitForLaunchSlot(worktreeId)) { console.warn(`[launch] ${worktree.identity}: a review run waited too long for another launch`); return false; }
    this.pending.add(worktreeId);
    try {
      const files = await this.adapterFiles(kind);
      const mode = review.conversationId === undefined ? { mode: 'fresh' as const } : { mode: 'resume' as const, conversationId: review.conversationId };
      const responseOrigin = worktreePlace(worktree).responseOrigin;
      const command = this.composeKindLaunch(kind, { ...mode, cwd: worktree.identity, sandboxed: false, ...(responseOrigin === undefined ? {} : { responseOrigin }), ...(files === undefined ? {} : { files }) }, review);
      if (command === undefined) return false;
      const id = randomBytes(18).toString('base64url');
      const site = this.worktreeSite(worktree);
      const joined = await this.placeSession(worktree);
      // tmux turns `.` into `_` in a session name, so the free-name check compares what it lists
      const socketPath = joined === undefined ? this.hostSocket : joined.socket.path;
      const pane = await this.openLaunchPane(site, command, id, joined ?? await this.availableSessionName(worktreeSessionName(worktreeHostRoot(worktree)).replaceAll('.', '_')), worktree.identity);
      if (pane === undefined) return false;
      // reject any pane missing required review metadata
      return await this.finishCreatedPane(socketPath, pane, worktree.identity, async () => await this.markReviewRun(socketPath, pane, review) && (joined !== undefined || await this.markSessionPlace(socketPath, pane, worktree.id)) && await this.markConsoleManaged(socketPath, pane));
    } finally {
      this.pending.delete(worktreeId);
    }
  }

  // wait for another launch at this scope to finish, up to the launch-ready window
  private async waitForLaunchSlot(scope: string): Promise<boolean> {
    for (let attempt = 0; attempt < 240 && this.pending.has(scope); attempt += 1) await new Promise(resolve => setTimeout(resolve, 250));
    return !this.pending.has(scope);
  }

  // mark a Review run's pane with its run id and label it with the run
  private async markReviewRun(socketPath: string | undefined, pane: string, review: ReviewRunLaunch): Promise<boolean> {
    return await this.setLaunchOption(socketPath, pane, 'pane', '@rac_review_run', review.runId) && await this.labelPane(socketPath, pane, review.label);
  }

  // resume the previous conversation (Codex: `codex resume --last`), no shell alias
  // (`kept` is the model a restart keeps, which a kind whose resume does not restore it is named)
  async resume(worktreeId: string, kind?: AgentKind, prepared?: PreparedLaunchChoice, kept?: ModelSetting, bindRestartAgent?: BindRestartAgent): Promise<boolean> {
    return await this.launchWorktree(worktreeId, { mode: 'continue', ...(kind === undefined ? {} : { kind }), ...(prepared === undefined ? {} : { prepared, model: prepared.model }), ...(kept === undefined ? {} : { kept }), bindRestartAgent });
  }

  // resume one exact listed conversation by its id, through its Adapter kind
  async resumeConversation(worktreeId: string, threadId: string, kind?: AgentKind, prepared?: PreparedLaunchChoice, kept?: ModelSetting, bindRestartAgent?: BindRestartAgent): Promise<boolean> {
    // validate the id through the resuming Adapter rather than a hard-coded UUID pattern, so a
    // kind whose ids are not UUIDs still resumes; a validated id also keeps the host command
    // free of shell input, whether the id is quoted or substituted
    const resumeKind = kind ?? await this.resolveLaunchKind(worktreeId);
    if (resumeKind === undefined || (adapterFor(resumeKind) ?? structuredAdapterFor(resumeKind))?.conversations?.validId(threadId) !== true) return false;
    return await this.launchWorktree(worktreeId, { mode: 'resume', conversationId: threadId, kind: resumeKind, ...(prepared === undefined ? {} : { prepared, model: prepared.model }), ...(kept === undefined ? {} : { kept }), bindRestartAgent });
  }

  // expose exact-resume support before destructive lifecycle work: a known Worktree
  // resumes through any launchable Adapter
  canResumeConversation(worktreeId: string): boolean {
    return this.worktreeById(worktreeId) !== undefined && this.launchableKinds().length > 0;
  }

  // start one worktree in the requested mode, composing its command from the Adapter
  private async launchWorktree(worktreeId: string, input: WorktreeLaunch): Promise<boolean> {
    const worktree = this.worktreeById(worktreeId);
    // Every refusal below logs its reason. The web only ever sees a bare "couldn't
    // start", so without this the operator has nothing to diagnose from — the cause
    // never leaves this method (see the sibling logs in dispatchWorktreeLaunch).
    if (worktree === undefined) { console.warn(`[launch] no worktree matches id ${worktreeId}`); return false; }
    const kind = await this.resolveLaunchKind(worktreeId, input.kind);
    // refuse an unconfigured or unlaunchable kind
    if (kind === undefined) { console.warn(`[launch] ${worktree.identity}: no launchable agent kind (check adapters.*.launchable and the agent binary)`); return false; }
    // the structured owner retains its own admission across holder creation
    if (launchTransport(kind, this.config.adapters) === 'structured') return await this.launchWorktreeAdmitted(worktree, input, kind);
    return await this.withMaintenanceAdmission(kind, false, async () => await this.launchWorktreeAdmitted(worktree, input, kind));
  }

  // perform one worktree launch only while its owning admission remains live
  private async launchWorktreeAdmitted(worktree: Worktree, input: WorktreeLaunch, kind: AgentKind): Promise<boolean> {
    const worktreeId = worktree.id;
    // serialize each worktree launch
    if (this.pending.has(worktreeId)) { console.warn(`[launch] ${worktree.identity}: a launch is already in progress`); return false; }
    this.pending.add(worktreeId);
    try {
      // validate policy before launching a replacement process
      const structured = launchTransport(kind, this.config.adapters) === 'structured';
      const keepRestored = input.prepared?.keepCurrent === true || (structured && input.mode !== 'fresh' && input.model === undefined && input.prepared === undefined);
      const validatedModel = keepRestored ? undefined : resolveAllowedLaunchModel(kind, this.config.adapters[kind], input.model, { nativeDefaultValidated: input.prepared !== undefined });
      // a restart keeping its model names it to a kind whose resume does not restore it
      const model = input.prepared === undefined ? validatedModel : input.model === undefined ? keepRestored && structured && structuredAdapterFor(kind)?.launchSetsModel === true ? input.kept : undefined : { ...input.model };
      let launched: boolean;
      // preserve the chosen structured provider rather than falling back to a pane
      if (structured) {
        launched = await this.startStructured(worktreePlace(worktree), kind, { ...(input.conversationId === undefined ? {} : { resume: input.conversationId }), ...(input.mode === 'continue' ? { continue: true as const } : {}), ...(model === undefined ? {} : { model }), sandboxed: structuredSandboxed(kind, input.prepared?.security.sandbox === 'off' ? false : input.prepared?.security.sandbox === 'on' ? true : input.sandboxed), ...(input.prepared === undefined ? {} : { security: input.prepared.security, nativeDefaultValidated: true as const }), ...(input.bindRestartAgent === undefined ? {} : { bindRestartAgent: input.bindRestartAgent }) });
      } else {
        const id = randomBytes(18).toString('base64url');
        const terminal = terminalLaunch(kind, id);
        // a tmux launch is never Sandboxed by the console here
        const command = await this.worktreeCommand(worktree, kind, { mode: input.mode, ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }), sandboxed: false, ...(model === undefined ? {} : { model }), ...(input.prepared === undefined ? {} : { prepared: input.prepared }) }, terminal);
        // a worktree with no launch command (and no override) cannot start
        if (command === undefined) { console.warn(`[launch] ${worktree.identity}: agent kind ${kind} produced no launch command`); return false; }
        launched = await this.dispatchWorktreeLaunch(worktree, command, id, { sandboxed: false, ...(input.spawnedBy === undefined ? {} : { spawnedBy: input.spawnedBy }), ...(terminal === undefined ? {} : { terminal }) }, input.bindRestartAgent);
      }
      // record the kind so it resolves first next time — for this Worktree and for its
      // Project (which seeds a fresh Worktree), but not the kind the Conductor chose for a
      // worker; storage failure never fails a live launch
      if (launched && input.spawnedBy === undefined) {
        await this.worktreeStore.rememberLaunchProfile(worktreeId, kind).catch(() => {});
        await this.worktreeStore.rememberLaunchProfile(worktree.projectId, kind).catch(() => {});
      }
      return launched;
    } finally {
      this.pending.delete(worktreeId);
    }
  }

  // dispatch a composed worktree launch without modifying an idle shell's input
  private async dispatchWorktreeLaunch(worktree: Worktree, command: string, id: string, marks: PaneMarks, bindRestartAgent?: BindRestartAgent): Promise<boolean> {
    const site = this.worktreeSite(worktree);
    const birth: RestartPaneBirth | undefined = bindRestartAgent === undefined ? undefined : { generation: id };
    // require a durable exact destination before completing a replacement launch
    const bind = async (pane: string, socket?: SocketRef): Promise<boolean> => {
      if (bindRestartAgent === undefined) return true;
      return await this.releaseRestartPane(pane, birth!, bindRestartAgent, socket) !== undefined;
    };
    // join the marked Place session without modifying any existing pane
    const joined = await this.placeSession(worktree);
    // a joined launch binds only its successfully published pane
    if (joined !== undefined) {
      const pane = await this.launchInSessionWindow(site, command, id, marks, joined, worktree.identity, birth);
      // an incomplete pane cannot inherit the source queue
      return pane !== undefined && await this.finishTerminalPane(joined.socket.path, pane, worktree.identity, marks, () => bind(pane, joined.socket), birth);
    }
    const session = worktreeSessionName(worktreeHostRoot(worktree));
    // suffix past an unmarked name collision instead of displacing an unproven session
    const name = await this.availableSessionName(session);
    const pane = await this.openLaunchPane(site, command, id, name, worktree.identity, birth);
    // nothing was created to roll back
    if (pane === undefined) return false;
    // protect the pane until all worktree metadata is complete
    return await this.finishTerminalPane(this.hostSocket, pane, worktree.identity, marks, async () => await this.markSessionPlace(this.hostSocket, pane, worktree.id) && await this.markConsoleManaged(this.hostSocket, pane) && await this.markLaunch(this.hostSocket, pane, marks) && await bind(pane), birth);
  }

  // launch the agent in a new detached window of an existing session (the session holding the
  // place's console shells or live agent), mirroring the fresh-session dispatch but with
  // `new-window` — the same host bootstrap / local runner split. returns the new pane, marked
  // console-managed (and with its `marks`), or undefined; `logName` names the place in logs.
  private async launchInSessionWindow(site: LaunchSite, command: string, id: string, marks: PaneMarks, joined: TmuxSession, logName: string, birth?: RestartPaneBirth): Promise<string | undefined> {
    const pane = await this.openLaunchPane(site, command, id, joined, logName, birth);
    // nothing was created to roll back
    if (pane === undefined) return undefined;
    // protect the pane until all window metadata is complete
    return await this.finishCreatedPane(joined.socket.path, pane, logName, async () => await this.markConsoleManaged(joined.socket.path, pane) && await this.markLaunch(joined.socket.path, pane, marks), birth) ? pane : undefined;
  }

  // keep only a fresh pane with all required metadata
  private async finishCreatedPane(socketPath: string | undefined, pane: string, logName: string, configure: () => Promise<boolean>, birth?: RestartPaneBirth): Promise<boolean> {
    const expected = this.launchObservation.getStore()?.receipt?.pane;
    let configured = false;
    // treat metadata transport errors as incomplete launches
    try {
      configured = await configure();
    } catch {
      console.error(`[launch] ${logName}: pane metadata command failed for ${pane}`);
    }
    // close the exact pane created by this launch
    if (!configured) {
      console.error(`[launch] ${logName}: could not configure new pane ${pane}`);
      const selection = socketPath === undefined ? [] : ['-S', socketPath];
      const exact = birth?.selector;
      // never fall back to a numeric pane id if observed birth can no longer be proved
      if (expected !== undefined) {
        // the receipt belongs only to the pane created by this scope
        if (expected.paneId === pane) await this.panes.closeLaunchedPane(expected).catch(() => false);
        return false;
      }
      // a restart rollback cannot kill a reused pane on a replacement server
      if (exact !== undefined) await run(this.tmux, [...selection, 'if-shell', '-F', '-t', pane, `#{==:${restartPaneBirthFormat},${exact}}`, `kill-pane -t ${pane}`]).catch(() => undefined);
      else await run(this.tmux, [...selection, 'kill-pane', '-t', pane]).catch(() => undefined);
    }
    return configured;
  }

  // Write the local-runner launch descriptor (the composed command wrapped in the interactive
  // bootstrap, run out of the process table) and return the descriptor path plus the runner
  // entrypoint. Shared by every local launch: a fresh session or a window in an existing one.
  private async writeLaunchDescriptor(id: string, command: string, site: LaunchSite, birth?: RestartPaneBirth): Promise<{ descriptor: string; runner: string }> {
    const descriptor = join(await this.privateDirectory(), `${id}.json`);
    const shell = [this.localShell, '-lc', interactiveShellBootstrap(expandHomeCommand(command, site.cwd), site.home, this.localShell)];
    const [program, ...args] = birth === undefined ? shell : this.restartGateArgv(shell, this.tmux, birth.generation);
    const payload = { program, args, cwd: site.cwd };
    const handle = await open(descriptor, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(payload));
    await handle.close();
    return { descriptor, runner: new URL('./runner.js', import.meta.url).pathname };
  }

  // start the Worktree's own idle interactive shell — a login shell in the checkout, no
  // agent command — so a freshly added Worktree gets a tab and a Workspace session even
  // when the operator declines to launch an agent. Its
  // session name is `basename(worktree dir)` like a launch, but gains `-2`/`-3` suffixes
  // when a different Worktree already holds that name (two Projects can share a checkout
  // basename), so it never displaces another. It is a Console shell's login shell without the
  // Console shell role, marked through its new pane id (a dotted session name is no tmux target).
  async startWorktreeShell(worktree: Worktree): Promise<boolean> {
    // preserve completed worktree creation when its account is offline
    if (this.config.launchHome === null) return false;
    return await this.withMaintenanceAdmission(undefined, false, async () => await this.startWorktreeShellAdmitted(worktree));
  }

  // retain admission through session creation and all ownership marks
  private async startWorktreeShellAdmitted(worktree: Worktree): Promise<boolean> {
    const name = await this.availableSessionName(worktreeSessionName(worktreeHostRoot(worktree)));
    const { cwd, argv } = this.consoleShellCommand(worktreePlace(worktree), '');
    const pane = await this.openPane(name, cwd, argv, worktree.identity);
    return pane !== undefined
      && await this.markSessionPlace(this.hostSocket, pane, worktree.id)
      && await this.markConsoleManaged(this.hostSocket, pane);
  }

  // a session name free on the relevant socket: the base name, else `-2`/`-3`/… — so a
  // new Worktree's idle shell never collides with a same-basename Worktree of another
  // Project. Falls back to a random suffix after a run of taken names.
  private async availableSessionName(base: string): Promise<string> {
    return await availableSessionName(this.tmux, this.hostSocket === undefined ? [] : ['-S', this.hostSocket], base);
  }

  // the login-shell command and cwd for a Console shell at a Place: a native login shell in the
  // Place home, or the host bootstrap in its host root on the host socket (same shape as
  // `startWorktreeShell`), with the HOME the Place's own Agent launch exports. Never sandboxed —
  // it is the operator's own shell, not the Agent's. A `command` (the configured editor) is exec'd
  // through the interactive bootstrap, so the pane ends with it.
  private consoleShellCommand(place: ConsoleShellPlace, command: string): { cwd: string; argv: string[] } {
    // color setup precedes even operator login-shell startup files
    if (this.hostSocket === undefined) return { cwd: place.home, argv: terminalColorFallbackArgv(this.tmux, this.paneTheme, command === '' ? [this.localShell, '-l'] : [this.localShell, '-lc', interactiveShellBootstrap(command, '$HOME', this.localShell)]) };
    // a Worktree launch exports its Project's account home; directory and Scratch launches the default one
    const home = this.agentHome(place.kind === 'worktree' ? place.projectId : undefined);
    return { cwd: placeHostRoot(place), argv: this.hostShellArgv(command, home) };
  }

  // Open a Console shell at the Place and return the new pane id, or undefined on failure.
  // Placement (spec): a detached window in the session of the Place's live Agent (the caller
  // resolves it from discovery), else the session already holding the Place's Console shells,
  // else a fresh console session named for the Place — so agent and shells stay in one session.
  // `keyBinding` (`table chord`) tags the pane of a key binding's Terminal, so `reuse` finds it.
  async createConsoleShell(place: ConsoleShellPlace, name: string, command = '', keyBinding?: string): Promise<string | undefined> {
    // refuse before session lookup or pane creation under an unknown account
    if (this.config.launchHome === null) return undefined;
    return await this.withMaintenanceAdmission<string | undefined>(undefined, undefined, async () => await this.createConsoleShellAdmitted(place, name, command, keyBinding));
  }

  // retain admission through shell creation and optional command metadata
  private async createConsoleShellAdmitted(place: ConsoleShellPlace, name: string, command = '', keyBinding?: string): Promise<string | undefined> {
    const { cwd, argv } = this.consoleShellCommand(place, command);
    const joined = await this.placeSession(place);
    const pane = joined !== undefined
      ? await this.panes.createConsoleShellWindow(joined.socket, joined.session, cwd, argv, name)
      : await this.createConsoleShellSession(place, cwd, argv, name);
    // a command's pane closes when it exits, even under an operator's `remain-on-exit on`
    if (pane !== undefined && command !== '') {
      const socketPath = joined === undefined ? this.hostSocket : joined.socket.path;
      await run(this.tmux, [...(socketPath === undefined ? [] : ['-S', socketPath]), 'set-option', '-p', '-t', pane, 'remain-on-exit', 'off']);
      if (keyBinding !== undefined) await run(this.tmux, [...(socketPath === undefined ? [] : ['-S', socketPath]), 'set-option', '-p', '-t', pane, '@rac_key_binding', tmuxLiteralArg(keyBinding)]);
    }
    return pane;
  }

  // create the Place's first Console shell as a fresh console session named for the Place
  // (the no-live-Agent path); a later Launch adds its window to this session
  private async createConsoleShellSession(place: ConsoleShellPlace, cwd: string, argv: string[], name: string): Promise<string | undefined> {
    const pane = await this.openPane(await this.availableSessionName(placeSessionName(place)), cwd, argv, place.home);
    if (pane === undefined) return undefined;
    // the Place mark first: a session with a Console shell and no mark is one a claim would mark;
    // closing its only pane tears down an unmarked session rather than leak it
    return await this.finishCreatedPane(this.hostSocket, pane, place.home, async () => await this.markSessionPlace(this.hostSocket, pane, place.id) && await this.markPaneConsoleShell(this.hostSocket, pane, name)) ? pane : undefined;
  }

  // mark a freshly created session's pane as a Console shell (the fresh-session path already
  // knows its socket, so it sets the options directly rather than through a SocketRef)
  private async markPaneConsoleShell(socketPath: string | undefined, pane: string, name: string): Promise<boolean> {
    const socket = socketPath === undefined ? [] : ['-S', socketPath];
    if ((await run(this.tmux, [...socket, 'set-option', '-p', '-t', pane, '@rac_role', 'shell'])).code !== 0) return false;
    return (await run(this.tmux, [...socket, 'set-option', '-p', '-t', pane, '@rac_pane_name', name])).code === 0;
  }

  // mark a session the console created as the Workspace of this Place (`@rac_place`), so every
  // pane opened in it belongs there; `target` is one of its pane ids
  private async markSessionPlace(socketPath: string | undefined, target: string, placeId: string): Promise<boolean> {
    return await this.setLaunchOption(socketPath, target, 'session', '@rac_place', placeId);
  }

  // leave managed input disabled until all pane metadata has committed
  private async finishTerminalPane(socketPath: string | undefined, pane: string, logName: string, marks: PaneMarks, configure: () => Promise<boolean>, birth?: RestartPaneBirth): Promise<boolean> {
    const started = await this.finishCreatedPane(socketPath, pane, logName, configure, birth);
    // incomplete starts roll back without authorizing input
    if (started) this.admitTerminalPane(socketPath, pane, marks.terminal);
    return started;
  }

  // do not delay display or ready detection while the native child starts
  private admitTerminalPane(socketPath: string | undefined, pane: string, terminal?: TerminalLaunch): void {
    // other adapters and special launches retain their existing policy
    if (terminal === undefined) return;
    void this.bindTerminalPane(socketPath, pane, terminal).catch(() => {
      // an unproven launch remains available for manual terminal input
    });
  }

  // capture the exact foreground lifetime only in this admitted launch's startup
  private async bindTerminalPane(socketPath: string | undefined, pane: string, terminal: TerminalLaunch): Promise<void> {
    const discovered = socketPath === undefined ? await run(this.tmux, ['display-message', '-p', '-t', pane, '#{socket_path}']) : undefined;
    const path = socketPath ?? (discovered?.code === 0 ? discovered.stdout.trim() : '');
    // the known bridge path or the local server must identify one discovered socket
    if (path === '') return;
    const canonical = await realpath(path).catch(() => path);
    const socket = (await this.finder.find()).find(candidate => candidate.path === canonical);
    // a vanished socket cannot be replaced while waiting for the native child
    if (socket === undefined) return;
    const paneRoute = await this.panes.terminalPane(socket, pane);
    const server = paneRoute === undefined ? undefined : await terminalProcessBirth(paneRoute.serverPid);
    // only the initial launcher with its own nonce can establish the receipt
    if (paneRoute?.generation !== terminal.generation || paneRoute.receipt !== undefined || server === undefined) return;
    const processes = new ProcInspector();
    const deadline = Date.now() + 30_000;
    // bound startup attempts without creating a restart-time adoption path
    while (Date.now() < deadline) {
      const leader = await processes.recognizeAgent(paneRoute.panePid);
      // a competing recognized kind cannot be our launched agent
      if (leader !== undefined && leader.kind !== terminal.kind) return;
      // the wrapper and the recipient must descend from this one admitted launch
      if (leader?.startTime !== undefined) {
        const leaderBirth = { pid: leader.pid, startTime: leader.startTime };
        // do not wait for a successor after observing a different launch
        if (!await terminalProcessWasLaunched(leaderBirth, terminal.generation)) return;
        const native = await processes.recognizeAgent(paneRoute.panePid, { foregroundNative: 'codex', inputAncestor: leader.pid });
        // the native child can appear after the launcher
        if (native?.kind === 'codex' && native.startTime !== undefined) {
          const recipient = { pid: native.pid, startTime: native.startTime };
          const serverNow = await terminalProcessBirth(server.pid);
          // reject changed server birth or a child with no admitted generation
          if (serverNow?.startTime !== server.startTime || !await terminalProcessWasLaunched(recipient, terminal.generation)) return;
          await this.panes.markTerminalInput(socket, { ...terminal, socket: socket.fingerprint, pane, panePid: paneRoute.panePid, server, leader: leaderBirth, recipient });
          return;
        }
      }
      await delay(100, undefined, { ref: false });
    }
  }

  // mark panes the console deliberately owns, so retained OMX workers remain launchable
  private async markConsoleManaged(socketPath: string | undefined, target: string): Promise<boolean> {
    return await this.setLaunchOption(socketPath, target, 'pane', '@rac_console_managed', '1');
  }

  // record a Sandboxed launch on the pane so `Agent.sandboxed` reflects it (a dead pane's option
  // is cleared by discovery), and a Conductor's worker as `@rac_spawned_by`, its `Agent.spawnedBy`
  private async markLaunch(socketPath: string | undefined, target: string, { sandboxed, spawnedBy, terminal }: PaneMarks): Promise<boolean> {
    // stop configuring as soon as the launch loses the pane
    if (sandboxed && !await this.setLaunchOption(socketPath, target, 'pane', '@rac_sandboxed', '1')) return false;
    // publish a unique queue identity before launch completion, never input authority
    if (terminal !== undefined && !await this.setLaunchOption(socketPath, target, 'pane', terminalGenerationOption, terminal.generation)) return false;
    return spawnedBy === undefined || await this.setLaunchOption(socketPath, target, 'pane', '@rac_spawned_by', spawnedBy);
  }

  // keep each option bound to the observed process, including session options targeted by pane
  private async setLaunchOption(socketPath: string | undefined, target: string, scope: 'pane' | 'session', option: string, value: string): Promise<boolean> {
    const expected = this.launchObservation.getStore()?.receipt?.pane;
    // a mismatched target cannot borrow the exact launch receipt
    if (expected !== undefined) return expected.paneId === target && await this.panes.setLaunchedPaneOption(expected, scope, option, value);
    const socket = socketPath === undefined ? [] : ['-S', socketPath];
    return (await run(this.tmux, [...socket, 'set-option', ...(scope === 'pane' ? ['-p'] : []), '-t', target, option, tmuxLiteralArg(value)])).code === 0;
  }

  // The console's private directory, or a folder in it, made owner-only. One that is not the
  // console user's, or is open to others (another user made it first in the shared /tmp, say), is
  // refused: launch descriptors and holder sockets live there.
  private async privateDirectory(name?: string, root = this.root): Promise<string> {
    const directories = name === undefined ? [root] : [root, join(root, name)];
    // validate every created private path before storing launch control data in it
    for (const directory of directories) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new Error(`${directory} is not private to the console: it must be the console user's own, with mode 0700`);
    }
    return directories.at(-1)!;
  }

  // reserve one private armed attempt before any contained stock holder can spawn
  async reserveStockOmxAttempt(place: Place, agentId: string, stateRoot: string): Promise<StockOmxLaunchAttempt | undefined> {
    // durable stock attempts exist only in the canonical host-visible repository state
    if (this.hostSocket === undefined || place.home !== placeHostRoot(place)) return undefined;
    const repository = process.env.RAC_HOST_REPOSITORY?.trim();
    // a missing or relative repository cannot supply a shared holder coordinate
    if (repository === undefined || !isAbsolute(repository)) throw new Error('Host bridge requires absolute RAC_HOST_REPOSITORY');
    const privateRoot = join(repository, '.data', 'structured');
    const holders = await this.privateDirectory('holders', privateRoot);
    const attempts = await this.privateDirectory('stock-omx-launch-attempts', privateRoot);
    // a crash before claim or holder publication can reuse only its exact armed allocation
    const reservation = { agentId, holderDirectory: holders, stateRoot };
    return await findUnissuedStockOmxLaunchAttempt(attempts, reservation) ?? await reserveStockOmxLaunchAttempt(attempts, reservation);
  }

  // Open a structured Agent's holder window in its Place's Workspace session, creating the session
  // when the Place has none (ADR 0016). The holder serves the launch's stdio on a socket in the
  // console's private directory. The window is tagged while it runs a placeholder, so it is never
  // briefly a Terminal and keeps its pane even when the holder exits at once; the holder then runs
  // through the operator's login shell, with its environment and setup, as a pane launch does.
  async openHolderWindow(place: Place, agentId: string, launch: HolderLaunch): Promise<HolderRef | undefined> {
    const host = this.hostSocket !== undefined;
    const kind = launch.kind ?? 'pi';
    // bridged structured sessions require one canonical path for history and sandbox policy
    if (host && place.home !== placeHostRoot(place)) { console.warn(`[launch] ${place.home}: structured Agents cannot launch through an aliased host path`); return undefined; }
    // a blank override inherits the proven launch account, never Docker's HOME
    const environment = inheritedHomeEnvironment(launch.env, this.config.launchHome ?? undefined);
    // legacy callers without validated runtime defaults still resolve the actual account
    if (environment.HOME === undefined) Object.assign(environment, inheritedHomeEnvironment({}, await resolveLaunchUserHome()));
    // a bridged shell must protect and load the host account rather than the container account
    if (host && (environment.HOME === undefined || !isAbsolute(environment.HOME) || /[\u0000-\u001f\u007f]/u.test(environment.HOME))) throw new Error(`Host bridge requires a proven host home or an absolute adapters.${kind}.env.HOME`);
    // genuine OMX uses a separately verified compiled host bridge, never the direct holder fallback
    if (launch.nativeOmx !== undefined && (kind !== 'omx' || !host)) return undefined;
    // stock lifecycle control is opt-in and cannot share patched authority
    if (launch.stockOmxHolder !== undefined && (kind !== 'omx' || !host || launch.nativeOmx !== undefined)) return undefined;
    const stockAttempt = launch.stockOmxHolder?.attempt;
    const stockSpec = launch.stockOmxHolder?.spec;
    const containedStock = stockAttempt !== undefined || stockSpec !== undefined;
    // the old uncontained holder remains diagnostic-only; product launches require a reservation
    if (launch.stockOmxHolder !== undefined && !containedStock && launch.diagnostic !== true) return undefined;
    // an attempted contained launch is all-or-nothing and never falls back to the diagnostic route
    if (containedStock && (stockAttempt === undefined || stockSpec === undefined || launch.diagnostic === true
        || stockAttempt.agentId !== agentId || stockAttempt.endpoint.stateRoot !== launch.stockOmxHolder?.stateRoot
        || stockSpec.stockOmx.stateRoot !== launch.stockOmxHolder?.stateRoot
        || !isDeepStrictEqual({ program: launch.program, args: launch.args, env: launch.env, ...(launch.setup === undefined ? {} : { setup: launch.setup }) },
          { program: stockSpec.program, args: stockSpec.args, env: stockSpec.env, ...(stockSpec.setup === undefined ? {} : { setup: stockSpec.setup }) }))) return undefined;
    if (stockAttempt !== undefined && await validateStockOmxLaunchAttempt(stockAttempt) !== 'armed') return undefined;
    const holderModules = launch.nativeOmx !== undefined ? nativeOmxHostModules : containedStock ? stockOmxContainedHolderModules : [];
    const runtime = host ? kind === 'pi' ? hostPiRuntime() : hostHolderRuntime(process.env, undefined, holderModules) : undefined;
    // a bridged launch must never fall back to container-only runtime paths
    if (host && runtime === undefined) throw new Error(`${kind === 'pi' ? 'Pi host bridge' : 'Host bridge'} runtime is unavailable`);
    // revalidate executable topology before every holder launch
    const sandboxGeneration = host && kind === 'pi' ? await this.holderGeneration('pi', place) : undefined;
    // generic holders still require one immutable verified host node
    if (host && kind !== 'pi') await verifyHostNode(runtime!.node);
    // bridged holder sockets need one path visible unchanged on both sides
    const privateRoot = host ? join(process.env.RAC_HOST_REPOSITORY!.trim(), '.data', 'structured') : this.root;
    // stock metadata labels are longer than a normal agent id; keep the socket name bounded
    const socketName = launch.stockOmxHolder !== undefined && launch.diagnostic === true ? `s-${randomBytes(16).toString('hex')}.sock` : `${agentId}.sock`;
    const socket = join(privateRoot, 'holders', socketName);
    // linux unix sockets leave one byte for the terminator
    if (Buffer.byteLength(socket) > 107) { console.warn(`[launch] ${place.home}: holder socket path is too long`); return undefined; }
    const holders = await this.privateDirectory('holders', privateRoot);
    // contained stock reuses its pre-spawn endpoint; diagnostics allocate their legacy endpoint here
    const stockEndpoint = stockAttempt?.endpoint ?? (launch.stockOmxHolder === undefined ? undefined : createStockOmxHolderEndpoint(holders, launch.stockOmxHolder.stateRoot));
    const cwd = placeHostRoot(place);
    let containedSpec = stockSpec;
    // containment receives only the reviewed host path and exact explicit profile homes
    if (stockSpec !== undefined) {
      containedSpec = { ...stockSpec, env: materializeStockOmxEnvironment(stockSpec.env, environment.HOME, process.env.RAC_HOST_PATH) };
    }
    // only the exact private descriptor crosses the contained holder argv boundary
    const stockDescriptor = stockAttempt === undefined || containedSpec === undefined ? undefined
      : await writeStockOmxContainedHolderLaunchDescriptor(stockAttempt.attemptDirectory, cwd, containedSpec);
    // pass only the server-owned descriptor and exact private socket to the durable host wrapper
    const omx = launch.nativeOmx === undefined ? undefined : await prepareNativeOmxHolderLaunch(holders, agentId, cwd, launch.nativeOmx);
    const omxRuntime = runtime !== undefined && 'modules' in runtime ? runtime : undefined;
    // only the already verified host node and independently qualified launcher entrypoint may supervise OMX
    if (omx !== undefined && (omxRuntime === undefined || launch.program !== omxRuntime.node
      || launch.nativeOmx === undefined || launch.args.length !== 4
      || launch.args[0] !== launch.nativeOmx.artifacts.launcher.entrypoint || launch.args[1] !== 'native-app-server'
      || launch.args[2] !== '--control-fd' || launch.args[3] !== '3')) { await omx.removeUnstarted(); return undefined; }
    const argv = omx === undefined ? [launch.program, ...launch.args] : [
      omxRuntime!.node, join(omxRuntime!.modules, 'transports/native-omx-host-bridge.js'),
      '--launch-descriptor', omx.descriptorPath, '--control-socket', omx.control.socket,
      '--owner-dir', omx.control.ownerDirectory, '--', launch.program, ...launch.args,
    ];
    const [node, ...holder] = runtime === undefined ? holderArgv(socket, argv) : [runtime.node, runtime.holder,
      ...(stockDescriptor !== undefined ? stockOmxContainedHolderArguments(socket, stockDescriptor)
        : stockEndpoint === undefined ? [socket, '--', ...argv] : stockOmxHolderArguments(socket, stockEndpoint, argv))];
    const command = composeLaunch(node!, holder, [], environment, {}, launch.setup);
    // disposable native probes must never compete for or join a workspace session
    const joined = launch.diagnostic === true ? undefined : await this.placeSession(place);
    const tmuxSocket = joined?.socket.path ?? this.hostSocket;
    // every contained route records one explicit host tmux socket before a pane can start
    if (stockAttempt !== undefined && tmuxSocket === undefined) return undefined;
    const socketArgs = tmuxSocket === undefined ? [] : ['-S', tmuxSocket];
    const sessionBase = launch.diagnostic === true ? `rac-native-${agentId}` : placeSessionName(place);
    const pane = await this.openPane(joined ?? await this.availableSessionName(sessionBase), cwd, holderPlaceholder, place.home);
    // only a never-started fresh launch may remove its exact descriptor here
    if (pane === undefined) { await omx?.removeUnstarted(); return undefined; }
    const account = host ? environment.HOME! : this.agentHome(place.kind === 'worktree' ? place.projectId : undefined);
    const launchArgv = host ? this.hostShellArgv(expandHomeCommand(command, cwd), account) : [this.localShell, '-lc', interactiveShellBootstrap(expandHomeCommand(command, cwd), '$HOME', this.localShell)];
    const route: StockOmxContainedHolderRoute | undefined = stockAttempt === undefined ? undefined : {
      schema: 'rac-stock-omx-contained-holder-route/v1', attemptId: stockAttempt.attemptId,
      claimId: stockAttempt.claimId, agentId, dataSocket: socket, controlSocket: stockAttempt.endpoint.socket,
      pane, tmuxSocket: tmuxSocket!, generationTag: stockAttempt.gateGeneration,
    };
    const started = await this.finishCreatedPane(tmuxSocket, pane, place.home, async () => {
      const marks = [
        ...socketArgs, 'set-option', '-w', '-t', pane, 'remain-on-exit', 'on',
        ';', 'set-option', '-p', '-t', pane, '@rac_role', holderPaneRole,
        ';', 'set-option', '-p', '-t', pane, holderAgentOption, agentId,
        ...(route === undefined ? [] : [';', 'set-option', '-p', '-t', pane, stockOmxAttemptGenerationOption, route.generationTag]),
      ];
      // metadata and the unique attempt tag precede durable route publication
      if ((await run(this.tmux, marks)).code !== 0
          || launch.diagnostic !== true && joined === undefined && !await this.markSessionPlace(tmuxSocket, pane, place.id)) return false;
      if (route !== undefined) {
        await persistStockOmxContainedHolderRoute(stockAttempt!, route);
        // a changed pane cannot consume the now-durable start coordinate
        if (await this.stockAttemptPane(stockAttempt!, route) === undefined) return false;
      }
      return (await run(this.tmux, [...socketArgs, 'respawn-pane', '-k', '-t', pane, '-c', tmuxFormatLiteral(cwd), '--', ...launchArgv])).code === 0;
    });
    // only an unconsumed exact descriptor may be removed after a failed pane start
    if (!started) await omx?.removeUnstarted();
    return started ? { agentId, socket, pane, ...(host ? { host: true as const, sandboxGeneration } : {}), ...(tmuxSocket === undefined ? {} : { tmuxSocket }), ...(omx === undefined ? {} : { nativeOmx: omx.control }), ...(stockEndpoint === undefined ? {} : { stockOmxHolder: stockEndpoint }), ...(stockAttempt === undefined ? {} : { stockOmxAttempt: stockAttempt }) } : undefined;
  }

  // resolve one durable contained route only while its exact pane generation tag remains attached
  private async stockAttemptPane(
    attempt: StockOmxLaunchAttempt,
    route: StockOmxContainedHolderRoute,
  ): Promise<{ socketArgs: string[] } & HolderStatus | undefined> {
    const retained = await readStockOmxLaunchAttemptEvidence(attempt);
    // cleanup authority is the immutable attempt file, never a caller-reconstructed holder
    if (!isDeepStrictEqual(retained.holderRoute, route)) throw new Error('The stock OMX holder route changed.');
    const socketArgs = ['-S', route.tmuxSocket];
    const marks = await run(this.tmux, [...socketArgs, 'display-message', '-p', '-t', route.pane,
      `#{pane_id} #{@rac_role} #{${holderAgentOption}} #{${stockOmxAttemptGenerationOption}} #{pane_dead} #{pane_dead_status}`]).catch(() => undefined);
    const [observedPane, role, agentId, generationTag, dead, status] = marks?.code === 0 ? marks.stdout.trim().split(' ') : [];
    // absence is proven only by a successful exact pane inventory on the retained tmux server
    // tmux can return the current pane when the requested pane no longer exists
    if (marks?.code !== 0 || observedPane !== route.pane) {
      const panes = await run(this.tmux, [...socketArgs, 'list-panes', '-a', '-f', `#{==:#{pane_id},${route.pane}}`, '-F', '#{pane_id}']).catch(() => undefined);
      // the filtered query proves only this exact id absent without returning sibling inventory
      if (panes?.code === 0 && panes.stdout.trim() === '') return undefined;
      throw new Error('The stock OMX holder pane could not be verified.');
    }
    // pane id reuse or changed metadata never inherits cleanup authority
    if (role !== holderPaneRole || agentId !== route.agentId || generationTag !== route.generationTag) {
      throw new Error('The stock OMX holder pane generation changed.');
    }
    return { socketArgs, dead: dead === '1', ...(status === undefined || status === '' || Number.isNaN(Number(status)) ? {} : { status: Number(status) }) };
  }

  // close only the exact pane journaled before contained respawn; sibling panes remain untouched
  async closeStockOmxAttemptRoute(attempt: StockOmxLaunchAttempt, route: StockOmxContainedHolderRoute): Promise<boolean> {
    const pane = await this.stockAttemptPane(attempt, route);
    // already absent is a terminal exact cleanup outcome, not permission to enumerate another pane
    if (pane === undefined) return true;
    if ((await run(this.tmux, [...pane.socketArgs, 'kill-pane', '-t', route.pane])).code === 0) return true;
    // a disappearance racing the exact kill is successful only after the same route proves absence
    return await this.stockAttemptPane(attempt, route) === undefined;
  }

  // the tmux arguments that reach a holder's pane, or none once the pane is not that holder's any
  // more: a tmux server restart reuses pane ids
  private async holderPane(holder: HolderRef): Promise<{ socketArgs: string[] } & HolderStatus | undefined> {
    if (holder.stockOmxAttempt !== undefined) {
      const route = (await readStockOmxLaunchAttemptEvidence(holder.stockOmxAttempt)).holderRoute;
      // every persisted holder field must remain the pre-respawn route selected by the attempt
      if (route === undefined || holder.host !== true || holder.agentId !== route.agentId
          || holder.socket !== route.dataSocket || holder.pane !== route.pane || holder.tmuxSocket !== route.tmuxSocket
          || !isDeepStrictEqual(holder.stockOmxHolder, holder.stockOmxAttempt.endpoint)) {
        throw new Error('The stock OMX holder reference changed.');
      }
      return await this.stockAttemptPane(holder.stockOmxAttempt, route);
    }
    // old bridged records without a socket marker still resolve only on the configured host socket
    const socketPath = holder.tmuxSocket ?? this.hostSocket;
    const socketArgs = socketPath === undefined ? [] : ['-S', socketPath];
    const marks = await run(this.tmux, [...socketArgs, 'display-message', '-p', '-t', holder.pane, `#{@rac_role} #{${holderAgentOption}} #{pane_dead} #{pane_dead_status}`]).catch(() => undefined);
    // only a successful enumeration may prove absence after a failed identity query
    if (marks?.code !== 0) {
      const panes = await run(this.tmux, [...socketArgs, 'list-panes', '-a', '-F', '#{pane_id}']).catch(() => undefined);
      // transport errors and an existing unverified pane must preserve stop authority
      if (panes?.code === 0 && !panes.stdout.trim().split('\n').includes(holder.pane)) return undefined;
      throw new Error('The holder window could not be verified.');
    }
    const [role, agentId, dead, status] = marks?.code === 0 ? marks.stdout.trim().split(' ') : [];
    if (role !== holderPaneRole || agentId !== holder.agentId) return undefined;
    return { socketArgs, dead: dead === '1', ...(status === undefined || status === '' || Number.isNaN(Number(status)) ? {} : { status: Number(status) }) };
  }

  // whether a holder's pane is this Agent's and its holder still runs (a dead pane's holder, and
  // its child, have exited, and their pids may belong to other processes by now)
  async holderRunning(holder: HolderRef): Promise<boolean> {
    return (await this.holderPane(holder))?.dead === false;
  }

  // whether a holder's process has exited, with its exit status; undefined once its pane is gone
  async holderStatus(holder: HolderRef): Promise<HolderStatus | undefined> {
    const pane = await this.holderPane(holder);
    return pane === undefined ? undefined : { dead: pane.dead, ...(pane.status === undefined ? {} : { status: pane.status }) };
  }

  // the last `lines` a holder's pane shows: its child's stderr, and the holder's exit line
  async captureHolder(holder: HolderRef, lines = 40): Promise<string | undefined> {
    const socketArgs = (await this.holderPane(holder))?.socketArgs;
    if (socketArgs === undefined) return undefined;
    const captured = await run(this.tmux, [...socketArgs, 'capture-pane', '-p', '-J', '-t', holder.pane, '-S', `-${lines}`]);
    return captured.code === 0 ? captured.stdout.trim() : undefined;
  }

  // select an actual local or mounted host procfs, never infer a missing host view
  private async conductorProc(holder: HolderRef, serverPid: number): Promise<ConductorProc> {
    const bridged = this.hostSocket !== undefined;
    const root = bridged ? process.env.RAC_HOST_PROC : '/proc';
    // only the recorded topology can supply retirement coordinates
    if ((holder.host === true) !== bridged || root === undefined || !Number.isSafeInteger(serverPid) || serverPid <= 1 || serverPid > 0x7fffffff) throw new Error('Conductor proc view unavailable');
    const actual = snapshotCodexConductorHostSelf(root);
    const server = join(root, String(serverPid));
    const status = await readFile(join(server, 'status'), 'utf8');
    // the tmux server must use the PID numbers returned by the selected proc mount
    if (status.match(/^NSpid:[\t ]+(\d+)[\t ]*$/mu)?.[1] !== String(serverPid)) throw new Error('Conductor tmux namespace unavailable');
    return { root, bootId: actual.bootId, pidNamespace: readlinkSync(join(server, 'ns/pid')) };
  }

  // derive the two configured spellings without using an address reported by tmux
  private conductorHostSocket(holder: HolderRef, socket: string | undefined): string | undefined {
    // only the configured topology can select a socket
    if ((holder.host === true) !== (this.hostSocket !== undefined) || socket !== undefined && !conductorSocketPath(socket)) throw new Error('Conductor socket route unavailable');
    // a native installation uses its one local socket spelling
    if (this.hostSocket === undefined) return undefined;
    const source = process.env.RAC_HOST_TMUX_SOURCE;
    // bridge routes may use only a direct entry in the configured mount and its source
    if (!conductorSocketPath(source) || source === '/' || socket === undefined || dirname(socket) !== dirname(this.hostSocket)
      || !/^[A-Za-z0-9_.-]{1,80}$/u.test(basename(socket))) throw new Error('Conductor host socket route unavailable');
    const hostSocket = join(source, basename(socket));
    // a matching leaf still needs independent inode proof in the actual host view
    if (!conductorSocketPath(hostSocket)) throw new Error('Conductor host socket route unavailable');
    return hostSocket;
  }

  // query one original pane and refuse replacement tags or fallback pane selection
  private async conductorPane(holder: HolderRef, socket?: string): Promise<{ pid?: number; server: number; dead: boolean; tty: string; deadTime: string; socket: string } | undefined> {
    const reported = this.conductorHostSocket(holder, socket) ?? socket;
    const socketArgs = socket === undefined ? [] : ['-S', socket];
    const marks = await run(this.tmux, [...socketArgs, 'display-message', '-p', '-t', holder.pane, `${conductorPaneFormat}\t#{socket_path}`]);
    const [pane, server, pid, role, owner, dead, tty, deadTime, actual, ...extra] = marks.stdout.trimEnd().split('\t');
    // tmux may print a different current pane when the requested pane is gone
    if (marks.code !== 0 || marks.timedOut === true || marks.stdoutTruncated === true || pane !== holder.pane) return undefined;
    // a pane that still exists with changed ownership must stay indeterminate
    if (role !== holderPaneRole || owner !== holder.agentId || !/^[01]$/u.test(dead ?? '') || !(dead === '1' && pid === '' || /^\d{1,10}$/u.test(pid ?? ''))
      || tty === undefined || deadTime === undefined || !/^\d{0,16}$/u.test(deadTime)
      || !/^\d{1,10}$/u.test(server ?? '') || !conductorSocketPath(actual)
      || reported !== undefined && reported !== actual || extra.length !== 0) throw new Error('Conductor pane identity changed');
    return { ...(pid === '' ? {} : { pid: Number(pid) }), server: Number(server), dead: dead === '1', tty, deadTime, socket: socket ?? actual };
  }

  // bind the observed tmux server to its actual private socket entry
  private async conductorSocket(socket: string): Promise<{ device: string; inode: string }> {
    const stat = await lstat(socket, { bigint: true });
    // a link, missing path, or foreign socket is not the retained server
    if (!stat.isSocket() || Number(stat.uid) !== process.getuid?.()) throw new Error('Conductor tmux socket unavailable');
    return { device: String(stat.dev), inode: String(stat.ino) };
  }

  // prove both configured names denote one live socket entry in the relevant namespaces
  private async conductorSocketRoute(holder: HolderRef, socket: string, serverPid: number, proc: ConductorProc): Promise<ConductorSocketRoute> {
    const host = this.conductorHostSocket(holder, socket);
    const client = await this.conductorSocket(socket);
    // a native installation has no host alias to verify
    if (host === undefined) return client;
    const visible = await this.conductorSocket(`${proc.root}/${serverPid}/root${host}`);
    // compare actual socket identities through the verified tmux server's root view
    if (!isDeepStrictEqual(visible, client)) throw new Error('Conductor tmux socket alias changed');
    return { ...client, hostSocket: Object.freeze({ path: host, ...visible }) };
  }

  // establish exact live agent-to-holder-to-pane ancestry before any predecessor stop
  async prepareConductorRetirement(holder: HolderRef): Promise<ConductorHolderRetirement | undefined> {
    try {
      // no stock or ordinary native controller is retired through this legacy route
      if (holder.stockOmx !== undefined || holder.stockOmxAttempt !== undefined || holder.nativeOmx !== undefined || holder.nativeProof !== undefined
        || !/^%\d{1,10}$/u.test(holder.pane) || !/^[A-Za-z0-9_.:-]{1,160}$/u.test(holder.agentId) || holder.pid === undefined) return undefined;
      const pane = await this.conductorPane(holder, holder.tmuxSocket ?? this.hostSocket);
      // a dead, absent, or indistinguishable pane cannot supply an initial birth proof
      if (pane === undefined || pane.dead || pane.pid === undefined) return undefined;
      const proc = await this.conductorProc(holder, pane.server);
      const socket = await this.conductorSocketRoute(holder, pane.socket, pane.server, proc);
      const server = await conductorProcess(proc, pane.server);
      // the exact live tmux server must be in the namespace naming its pane PID
      if (server === undefined || terminalConductorProcess(server, server)) return undefined;
      const ancestry: ConductorProcessBirth[] = [];
      let exactSession = true;
      let pid = holder.pid;
      // follow only bounded direct parents, not the host process inventory
      while (ancestry.length < 8) {
        const observed = await conductorProcess(proc, pid);
        // do not trace descendants of a recycled or terminal selector
        if (observed === undefined || terminalConductorProcess(observed, observed) || ancestry.length === 0 && observed.startTime !== holder.startTime) return undefined;
        exactSession &&= observed.session === pane.pid;
        ancestry.push(Object.freeze({ pid: observed.pid, startTime: observed.startTime }));
        // the exact pane leader is tmux's child, not merely a process with the same tag
        if (observed.pid === pane.pid) {
          // require the actual pane-to-server parent edge
          if (observed.parentPid !== server.pid) return undefined;
          break;
        }
        pid = observed.parentPid;
      }
      const proof = Object.freeze({ bootId: proc.bootId, pidNamespace: proc.pidNamespace, socket: pane.socket, ...socket,
        server: Object.freeze({ pid: server.pid, startTime: server.startTime }), ancestry: Object.freeze(ancestry),
        ...(exactSession && conductorPaneTty.test(pane.tty) ? { paneSession: pane.pid, paneTty: pane.tty } : {}) });
      // neither a changed socket nor a label without its live ancestry can authorize retirement
      return ancestry.at(-1)?.pid === pane.pid && validConductorHolderRetirement(proof, holder)
        && isDeepStrictEqual(await this.conductorPane(holder, pane.socket), pane)
        && isDeepStrictEqual(await this.conductorSocketRoute(holder, pane.socket, pane.server, proc), socket)
        && isDeepStrictEqual(await this.conductorProc(holder, pane.server), proc) ? proof : undefined;
    } catch { return undefined; }
  }

  // prove that the same kernel view and exact tmux server still admit observations
  private async conductorRetirementCurrent(holder: HolderRef, proof: ConductorHolderRetirement, proc: ConductorProc): Promise<boolean> {
    const server = await conductorProcess(proc, proof.server.pid);
    // require the same alive server and namespace before reading its host socket view
    if (terminalConductorProcess(server, proof.server) || proc.bootId !== proof.bootId || proc.pidNamespace !== proof.pidNamespace
      || !isDeepStrictEqual(await this.conductorProc(holder, proof.server.pid), proc)) return false;
    const socket = await this.conductorSocketRoute(holder, proof.socket, proof.server.pid, proc);
    return socket.device === proof.device && socket.inode === proof.inode && isDeepStrictEqual(socket.hostSocket, proof.hostSocket);
  }

  // establish a natural exit without revoking or stopping any live actor
  async verifyExitedConductor(holder: HolderRef, proof: ConductorHolderRetirement): Promise<boolean> {
    try {
      // the initial dead-pane proof must originate from a live terminal session
      if (!validConductorHolderRetirement(proof, holder) || proof.paneSession === undefined || !/^%\d{1,10}$/u.test(holder.pane)
          || !/^[A-Za-z0-9_.:-]{1,160}$/u.test(holder.agentId)) return false;
      const proc = await this.conductorProc(holder, proof.server.pid);
      // only a present, exact, dead pane can introduce a natural retirement
      if (!await this.conductorRetirementCurrent(holder, proof, proc)) return false;
      const pane = await this.conductorPane(holder, proof.socket);
      return pane?.dead === true && pane.tty === proof.paneTty && pane.deadTime !== ''
        && (pane.pid === undefined || pane.pid === proof.paneSession) && pane.server === proof.server.pid
        && await terminalConductorSession(proc, proof) && await this.conductorRetirementCurrent(holder, proof, proc)
        && isDeepStrictEqual(await this.conductorPane(holder, proof.socket), pane);
    } catch { return false; }
  }

  // target only the retained pane and wait for both pane absence and exact process termination
  async retireConductor(holder: HolderRef, proof: ConductorHolderRetirement): Promise<boolean> {
    try {
      // a persisted selector is never a substitute for matching the current server and child
      if (!validConductorHolderRetirement(proof, holder) || !/^%\d{1,10}$/u.test(holder.pane)
        || !/^[A-Za-z0-9_.:-]{1,160}$/u.test(holder.agentId)) return false;
      const proc = await this.conductorProc(holder, proof.server.pid);
      // recheck the same server and proc view at each observation boundary
      const current = async (): Promise<boolean> => await this.conductorRetirementCurrent(holder, proof, proc);
      // a mismatched server/socket or another boot is not an observed retirement
      if (!await current()) return false;
      const pane = await this.conductorPane(holder, proof.socket);
      const panePid = proof.ancestry.at(-1)!.pid;
      // only the selected generation's exact process chain can satisfy retirement
      const terminal = async (): Promise<boolean> => proof.paneSession !== undefined ? await terminalConductorSession(proc, proof)
        : (await Promise.all(proof.ancestry.map(async birth => terminalConductorProcess(await conductorProcess(proc, birth.pid), birth)))).every(Boolean);
      const args = ['-S', proof.socket];
      // an already killed pane is checked read-only on the original server
      if (pane !== undefined) {
        // remeasure live births without changing the selector of an existing retirement
        const observed = pane.dead ? undefined : await this.prepareConductorRetirement(holder);
        const { paneSession: _session, paneTty: _tty, ...legacyProof } = proof;
        const { paneSession: _observedSession, paneTty: _observedTty, ...legacyObserved } = observed ?? {};
        // older tmux builds may retain the pid, but a dead pane without one needs the live tty receipt
        const exactDeadPane = pane.dead && proof.paneSession !== undefined && pane.tty === proof.paneTty
          && pane.deadTime !== '' && (pane.pid === undefined || pane.pid === panePid);
        // live targets must still have the same exact original ancestry
        if (pane.pid !== panePid && !exactDeadPane || pane.server !== proof.server.pid
          || pane.dead && proof.paneSession !== undefined && !exactDeadPane
          || (pane.dead ? !await terminal() : proof.paneSession === undefined ? !isDeepStrictEqual(legacyObserved, legacyProof) : !isDeepStrictEqual(observed, proof))
          || !await current()) return false;
        const tuple = [holder.pane, proof.server.pid, pane.pid ?? '', holderPaneRole, holder.agentId, pane.dead ? '1' : '0', pane.tty, pane.deadTime].join('|');
        const format = conductorPaneFormat.replaceAll('\t', '|');
        // check the pane identity again in tmux's own command queue before applying its action
        const result = await run(this.tmux, [...args, 'if-shell', '-F', '-t', holder.pane, `#{==:${format},${tuple}}`, `kill-pane -t ${holder.pane}`]);
        // command acceptance is not evidence that the physical process exited
        if (result.code !== 0 || result.timedOut === true) return false;
      }
      const deadline = Date.now() + 2500;
      // a failed or partial hangup retains the original holder for exact retry
      do {
        const absent = await run(this.tmux, [...args, 'list-panes', '-a', '-f', `#{==:#{pane_id},${holder.pane}}`, '-F', '#{pane_id}']);
        // inventory is an exact filtered check on the retained server, never a discovered sibling
        if (absent.code !== 0 || absent.timedOut === true || absent.stdoutTruncated === true || !await current()) return false;
        // neither an exited pane alone nor a dead process with its pane still present releases cutover
        if (absent.stdout === '' && await terminal() && await current()) return true;
        await delay(25);
      } while (Date.now() < deadline);
      return false;
    } catch { return false; }
  }

  // remove a holder's window, which hangs up the holder and its child
  async closeHolder(holder: HolderRef): Promise<void> {
    const socketArgs = (await this.holderPane(holder))?.socketArgs;
    // generation rotation must not claim success after a failed host stop
    if (socketArgs === undefined) return;
    const action = holder.stockOmxAttempt === undefined ? 'kill-window' : 'kill-pane';
    if ((await run(this.tmux, [...socketArgs, action, '-t', holder.pane])).code !== 0) throw new Error('The holder window could not be closed.');
    this.closedHolderReceipts.add(holder);
  }

  // run this kind's configured teardown on the host only after closing this exact verified holder
  async runHolderTeardown(holder: HolderRef, kind: AgentKind, home: string): Promise<boolean> {
    // consume the in-memory close receipt even when later validation refuses the command
    if (!this.closedHolderReceipts.delete(holder)) return false;
    const socket = holder.tmuxSocket ?? this.hostSocket;
    const teardown = this.config.adapters[kind]?.teardown;
    // never use a holder-supplied socket or a caller-supplied generic command
    if (this.hostSocket === undefined || socket !== this.hostSocket || teardown === undefined) return false;
    // protect operator commands from tmux format substitution, as TmuxAdapter.runShell does
    const literal = expandCommand(teardown, { identity: home }).replaceAll('#', '##');
    return (await run(this.tmux, ['-S', socket, 'run-shell', literal]).catch(() => undefined))?.code === 0;
  }

}
