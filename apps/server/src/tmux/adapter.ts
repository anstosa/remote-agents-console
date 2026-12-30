import { rendererChoiceKeys } from '../adapters/omx-renderer.js';
import { encodeTerminalReceipt, omxQuestionRendererBirth, parseTerminalReceipt, restartReleaseOption, terminalGenerationOption, terminalPolicyOption, terminalProcessBirth, type TerminalBirth, type TerminalInputReceipt } from '../launch/terminal-policy.js';
import type { TmuxCommandRegistry } from './command-registry.js';
import type { Pane, PaneListingSnapshot, SocketRef, TmuxSocketHealth } from '../domain/models.js';
import { lastPromptFromHistory, latestAgentMessageFromHistory, latestCompletedAssistantMessage } from '../adapters/codex-turns.js';
import type { AttentionState, TmuxKey } from '../adapters/types.js';
import { processNameOption, processPaneRole, processWorktreeOption } from './stack-sessions.js';
import { capturePaneArgs, paneIdPattern as paneId, run, sessionIdPattern as sessionId, socketIsCurrent, tmuxBinary, tmuxFormatLiteral, type RunResult } from './command.js';

const attentionStates: ReadonlySet<string> = new Set(['working', 'finished', 'question']);
const inputBlockingPaneModes: ReadonlySet<string> = new Set(['copy-mode', 'view-mode']);
// use the per-pane counter when supported and otherwise require a quiet window
const cleanupActivityFormat = '#{?pane_output_generation,p#{pane_output_generation},w#{window_activity}}';
const cleanupActivityPattern = /^[pw][1-9]\d*$/u;
const paneModeFormat = '#{pane_in_mode}\t#{pane_mode}';

// a chord written in one send-keys is read as Meta; wait this long after Escape
const postEscapeDelayMs = 120;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const paneSnapshotTtlMs = 2_000;
const paneReadTimeoutMs = 2_000;
const paneRetryBaseMs = 5_000;
const paneRetryMaxMs = 30_000;
const previewRetryMs = 1_000;

type PaneHealthEntry = { fingerprint: string; status: 'healthy'|'unavailable'; failures: number; retryAt: number; since?: number; lastHealthyAt?: number; observedAt?: number; retry?: Promise<PaneListingSnapshot> };
export type LaunchedPane = { socket: SocketRef; paneId: string; server: TerminalBirth; pane: TerminalBirth };
type PaneInputGuard = { authorize(): Promise<boolean>; onVeto?: () => void; launchPane?: LaunchedPane };

// sanitize terminal controls without rewriting semantic SGR state
function safeTerminalText(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === '\x1b') {
      const next = value[index + 1];
      if (next === '[') {
        let end = index + 2;
        while (end < value.length && (value.charCodeAt(end) < 0x40 || value.charCodeAt(end) > 0x7e)) end += 1;
        if (value[end] === 'm') result += value.slice(index, end + 1);
        index = end < value.length ? end : value.length;
        continue;
      }
      if (next === ']' || next === 'P' || next === '^' || next === '_') {
        index += 1;
        while (index + 1 < value.length && value[index] !== '\x07' && !(value[index] === '\x1b' && value[index + 1] === '\\')) index += 1;
        if (value[index] === '\x1b') index += 1;
        continue;
      }
      index += next === undefined ? 0 : 1;
      continue;
    }
    if (character >= '\x20' || character === '\n' || character === '\r' || character === '\t') result += character;
  }
  return result.replace(/(?:[ \t]*\r?\n)+[ \t]*$/u, '');
}

// prevent background bleed only when preparing a browser snapshot
function safeSnapshot(value: string): string {
  const trimmed = safeTerminalText(value);
  return trimmed && `${trimmed.replace(/\r?\n/g, '\x1b[49m\n')}\x1b[49m`;
}

function bottomAlignedWindow(lines: string[], rows: number): string[] {
  // tmux returns unused rows after the pane content. Move that space above
  // the content so a short browser frame remains anchored to the bottom.
  let contentEnd = lines.length;
  while (contentEnd > 0) {
    const visible = safeSnapshot(lines[contentEnd - 1]!).replace(/\x1b\[[0-?]*[ -/]*m/gu, '').trim();
    if (visible) break;
    contentEnd -= 1;
  }
  const content = lines.slice(0, contentEnd);
  return [...Array.from({ length: Math.max(0, rows - content.length) }, () => ''), ...content];
}

export type CapturedWindow = { text: string; older: boolean; lastPrompt?: string; latestAgentMessage?: string; latestAssistantMessage?: string; latestAssistantMessageOverflows?: boolean };

// Run a `capture-pane` for a pane at the given scrollback depth and return its raw
// stdout, or undefined on failure. The default spawns a tmux process; the log socket
// passes one that issues the capture over its control-mode connection (ADR 0008), so
// the live view captures with no process spawn while the processing below is shared.
export type PaneCaptureRunner = (depth: number) => Promise<string | undefined>;

export type PaneSize = { cols: number; rows: number };
// clientLimit: the largest pane size every tmux client attached to the pane's
// session can display; absent when nothing is attached
// window: the whole window the pane sits in
export type PaneGeometry = PaneSize & { clientLimit?: PaneSize; window?: PaneSize };
// The console imposes no size ceiling of its own; the only bound is tmux's own maximum
// window dimension (WINDOW_MAXIMUM, 10000). A pane tmux has already made larger (a wide
// attached terminal) is still reported as it is. (Sizing, ADR 0008: the old 500x300 clamp
// is gone.)
export const paneSizeLimit: PaneSize = { cols: 10_000, rows: 10_000 };

type Layout = { windowCols: number; windowRows: number; paneCols: number; paneRows: number };
const layoutFormat = '#{window_width}\t#{window_height}\t#{pane_width}\t#{pane_height}';
// one attached client per line: tty width, tty height, flags, its session's status-line setting
const clientFormat = '#{client_width}\t#{client_height}\t#{client_flags}\t#{status}';

function parseLayout(line: string | undefined): Layout | undefined {
  const match = /^(\d+)\t(\d+)\t(\d+)\t(\d+)$/u.exec(line ?? '');
  if (match === null) return undefined;
  return { windowCols: Number(match[1]), windowRows: Number(match[2]), paneCols: Number(match[3]), paneRows: Number(match[4]) };
}

// `status` is off, on, or a line count
const statusLines = (status: string): number => status === 'off' ? 0 : status === 'on' ? 1 : Number.parseInt(status, 10) || 1;

// Mirror tmux's own ignore_client_size(): suspended clients do not count, and an
// ignore-size client counts only when no other client is attached. The console's
// own control-mode client (ADR 0008) attaches with `ignore-size` and never declares
// a size, but tmux still lists it, sometimes with a phantom 80x24; it is never a real
// viewport, so it is dropped outright rather than allowed to clamp every pane to
// 80x24. tmux sizes a window to the space beneath each client's status line, and the
// console sizes a pane to the window minus its companion panes, so both come off the limit.
function clientLimit(layout: Layout, lines: string[]): PaneSize | undefined {
  const clients = lines.flatMap(line => {
    const match = /^(\d+)\t(\d+)\t([^\t]*)\t([^\t]*)$/u.exec(line);
    if (match === null) return [];
    const flags = new Set(match[3]!.split(','));
    const ttyCols = Number(match[1]);
    const ttyRows = Number(match[2]);
    if (flags.has('suspended') || flags.has('control-mode') || ttyCols < 2 || ttyRows < 2) return [];
    return [{ cols: ttyCols, rows: ttyRows - statusLines(match[4]!), ignored: flags.has('ignore-size') }];
  });
  const counted = clients.some(client => !client.ignored) ? clients.filter(client => !client.ignored) : clients;
  if (counted.length === 0) return undefined;
  const extraCols = Math.max(0, layout.windowCols - layout.paneCols);
  const extraRows = Math.max(0, layout.windowRows - layout.paneRows);
  return {
    cols: Math.max(2, Math.min(...counted.map(client => client.cols)) - extraCols),
    rows: Math.max(2, Math.min(...counted.map(client => client.rows)) - extraRows)
  };
}

export class TmuxAdapter {
  private readonly binary = tmuxBinary();
  private readonly inputQueues = new Map<string, Promise<boolean>>();
  private commandsClosed = false;
  private readonly paneSnapshots = new Map<string, { fingerprint: string; at: number; status: 'pending'|'available'|'unavailable'; panes?: Pane[]; retryAt?: number }>();
  private readonly paneHealth = new Map<string, PaneHealthEntry>();
  // overlapping reads share a lifetime independently of snapshot publication
  private readonly paneReadLifetimes = new Map<string, { fingerprint: string }>();
  private readonly fallbackReads = new Map<string, { fingerprint: string; value: Promise<RunResult | undefined> }>();
  private readonly previewReads = new Map<string, { fingerprint: string; value: Promise<string | undefined> }>();
  private readonly previewFailures = new Map<string, { fingerprint: string; retryAt: number }>();

  // production supplies server-owned reads; standalone adapters retain spawned commands
  constructor(private readonly commands?: Pick<TmuxCommandRegistry, 'listPanes' | 'retainSockets' | 'closeAll'>) {}

  // expose recent complete and failed observations for dashboard stack state
  paneSnapshotsNow(): ReadonlyMap<string, PaneListingSnapshot> {
    const snapshots = new Map<string, PaneListingSnapshot>();
    const now = Date.now();
    // prune observations after their reuse window
    for (const [path, entry] of this.paneSnapshots) {
      // in-flight reads have made no observation yet
      if (entry.status === 'pending') continue;
      const expiresAt = entry.status === 'unavailable' && entry.retryAt !== undefined ? entry.retryAt : entry.at + paneSnapshotTtlMs;
      // expired observations become not observed
      if (expiresAt <= now) { this.paneSnapshots.delete(path); continue; }
      // complete listings may be empty; failed listings remain unknown
      snapshots.set(path, entry.status === 'available' && entry.panes !== undefined ? { status: 'available', panes: entry.panes } : { status: 'unavailable' });
    }
    return snapshots;
  }

  // expose only fingerprint-bound health, never pending reads or stale replacements
  socketHealthNow(): ReadonlyMap<string, TmuxSocketHealth> {
    const health = new Map<string, TmuxSocketHealth>();
    // copy observations so callers cannot mutate retry state
    for (const [path, entry] of this.paneHealth) {
      // healthy entries always carry their latest successful observation
      if (entry.status === 'healthy' && entry.lastHealthyAt !== undefined) health.set(path, { fingerprint: entry.fingerprint, status: 'healthy', lastHealthyAt: entry.lastHealthyAt });
      // retain actual failed-probe time without refreshing it during backoff reads
      else if (entry.status === 'unavailable' && entry.since !== undefined) health.set(path, { fingerprint: entry.fingerprint, status: 'unavailable', since: entry.since, ...(entry.lastHealthyAt === undefined ? {} : { lastHealthyAt: entry.lastHealthyAt }), ...(entry.observedAt === undefined ? {} : { observedAt: entry.observedAt }) });
    }
    return health;
  }

  // allow bounded input recovery to wait for the exact socket's next eligible scan
  paneInventoryRetryAt(socket: SocketRef): number | undefined {
    const health = this.paneHealth.get(socket.path);
    return health?.fingerprint === socket.fingerprint && health.status === 'unavailable' ? health.retryAt : undefined;
  }

  // reap sockets missing from discovery, including identities replaced at the same path
  retainSockets(sockets: readonly SocketRef[]): void {
    this.commands?.retainSockets(sockets);
    const live = new Map(sockets.map(socket => [socket.path, socket.fingerprint]));
    // discard matching stale observations with their transports
    for (const [path, entry] of this.paneSnapshots) {
      // only the same socket identity can reuse a snapshot
      if (live.get(path) !== entry.fingerprint) this.paneSnapshots.delete(path);
    }
    // retire outage and pending fallback state with the exact socket lifetime
    for (const [path, entry] of this.paneHealth) {
      // replacements must begin with no inherited health or backoff
      if (live.get(path) !== entry.fingerprint) this.paneHealth.delete(path);
    }
    // retire reads even when they are still waiting for the persistent transport
    for (const [path, owner] of this.paneReadLifetimes) {
      // replacement or disappearance invalidates the lifetime
      if (live.get(path) !== owner.fingerprint) this.paneReadLifetimes.delete(path);
    }
    // pending processes may finish, but their result cannot become the replacement's
    for (const [path, entry] of this.fallbackReads) {
      // discard only reads outside the retained lifetime
      if (live.get(path) !== entry.fingerprint) this.fallbackReads.delete(path);
    }
    // preview subprocesses may finish but replacements cannot share their bytes
    for (const [key, entry] of this.previewReads) {
      const path = key.slice(0, key.indexOf('\u0000'));
      if (live.get(path) !== entry.fingerprint) this.previewReads.delete(key);
    }
    // pane-local capture cooldowns retire with their exact socket lifetime
    for (const [key, entry] of this.previewFailures) {
      const path = key.slice(0, key.indexOf('\u0000'));
      if (live.get(path) !== entry.fingerprint) this.previewFailures.delete(key);
    }
  }

  // app shutdown owns the persistent dashboard transport
  closeCommands(): void { this.commandsClosed = true; this.commands?.closeAll(); this.paneSnapshots.clear(); this.paneHealth.clear(); this.paneReadLifetimes.clear(); this.fallbackReads.clear(); this.previewReads.clear(); this.previewFailures.clear(); }

  // advance one socket's bounded retry window after an incomplete observation
  private markPaneReadUnavailable(socket: SocketRef, entry: { retryAt?: number }): void {
    const now = Date.now();
    const previous = this.paneHealth.get(socket.path);
    const same = previous?.fingerprint === socket.fingerprint;
    const failures = same ? previous.failures + 1 : 1;
    const retryMs = Math.min(paneRetryMaxMs, paneRetryBaseMs * 2 ** Math.min(failures - 1, 3));
    const health: PaneHealthEntry = {
      fingerprint: socket.fingerprint,
      status: 'unavailable',
      observedAt: performance.now(),
      failures,
      retryAt: now + retryMs,
      since: same && previous.since !== undefined ? previous.since : now,
      ...(same && previous.lastHealthyAt !== undefined ? { lastHealthyAt: previous.lastHealthyAt } : {})
    };
    this.paneHealth.set(socket.path, health);
    entry.retryAt = health.retryAt;
  }

  // clear failure history only after a complete pane listing
  private markPaneReadHealthy(socket: SocketRef): void {
    this.paneHealth.set(socket.path, { fingerprint: socket.fingerprint, status: 'healthy', failures: 0, retryAt: 0, lastHealthyAt: Date.now() });
  }

  // tmux 3.8 reports no current target when its server has no sessions
  private async spawnPaneListing(socket: SocketRef, args: string[], ownsRead: () => boolean): Promise<RunResult> {
    const deadline = performance.now() + paneReadTimeoutMs;
    const result: RunResult = await run(this.binary, args, undefined, paneReadTimeoutMs).catch(() => ({ code: -1, stdout: '', stderr: 'tmux pane listing failed' }));
    // confirm the specific empty-server error instead of hiding failed listings
    if (result.code !== 1 || result.timedOut || result.stdoutTruncated || result.stdout !== '' || result.stderr.trim() !== 'no current target') return result;
    // do not start a confirmation on a retired or replaced socket
    const valid = await socketIsCurrent(socket).catch(() => false);
    if (this.commandsClosed || !valid || !ownsRead()) return result;
    const remainingMs = Math.floor(deadline - performance.now());
    // both commands share one fallback budget
    if (remainingMs <= 0) return result;
    const sessions = await run(this.binary, ['-S', socket.path, 'list-sessions', '-F', '#{session_id}'], undefined, remainingMs).catch(() => undefined);
    // only a complete empty response confirms the server is healthy
    if (sessions?.code !== 0 || sessions.timedOut || sessions.stdoutTruncated || sessions.stdout !== '' || sessions.stderr !== '') return result;
    // production validates the shared read on return; standalone reads must also recheck identity
    if (this.commands === undefined) {
      const stillCurrent = await socketIsCurrent(socket).catch(() => false);
      // reject stale or retired standalone confirmations
      if (this.commandsClosed || !stillCurrent || !ownsRead()) return result;
    }
    return sessions;
  }

  // production fallback readers share one bounded read per socket
  private async fallbackPaneListing(socket: SocketRef, args: string[], ownsLifetime: () => boolean): Promise<RunResult | undefined> {
    // a retired transport read cannot establish a new fallback
    if (!ownsLifetime()) return undefined;
    // standalone adapters in tests and utilities have no persistent transport to recover from
    if (this.commands === undefined) return await this.spawnPaneListing(socket, args, ownsLifetime);
    const current = this.fallbackReads.get(socket.path);
    // coalesce only the exact socket lifetime
    if (current?.fingerprint === socket.fingerprint) return current.value;
    // tie the shared read to its exact retained lifetime
    const ownsRead = () => ownsLifetime() && this.fallbackReads.get(socket.path)?.value === value;
    const value: Promise<RunResult | undefined> = (async () => {
      const valid = await socketIsCurrent(socket).catch(() => false);
      // shutdown and replacement identities cannot spawn a late client
      if (this.commandsClosed || !valid || !ownsRead()) return undefined;
      const result = await this.spawnPaneListing(socket, args, ownsRead);
      const stillCurrent = await socketIsCurrent(socket).catch(() => false);
      // a path replaced while the client ran cannot lend panes to the old identity
      if (this.commandsClosed || !stillCurrent || !ownsRead()) return undefined;
      return result;
    })().finally(() => {
      // release only the still-current shared read
      if (this.fallbackReads.get(socket.path)?.value === value) this.fallbackReads.delete(socket.path);
    });
    this.fallbackReads.set(socket.path, { fingerprint: socket.fingerprint, value });
    return value;
  }

  // leave history views but reject unrelated selectors
  private async preparePaneInput(socket: SocketRef, pane: string, expected?: LaunchedPane): Promise<boolean> {
    const status = await run(this.binary, ['-S', socket.path, 'display-message', '-p', '-t', pane, paneModeFormat]);
    // require one current pane-mode snapshot
    if (status.code !== 0) return false;
    const match = /^([01])\t([^\r\n]*)\r?\n?$/u.exec(status.stdout);
    // reject malformed or unsupported mode state
    if (match === null) return false;
    // normal panes accept input directly
    if (match[1] === '0') return true;
    // never inject into selectors or other pane modes
    if (!inputBlockingPaneModes.has(match[2]!)) return false;
    // do not cancel history mode in a respawned pane
    if (expected !== undefined) return await this.mutateLaunchedPane(socket, pane, expected, `send-keys -X -t ${pane} cancel`);
    return (await run(this.binary, ['-S', socket.path, 'send-keys', '-X', '-t', pane, 'cancel'])).code === 0;
  }

  // prove process birth off-server, then compare pane coordinates in the same tmux command as the mutation
  private async mutateLaunchedPane(socket: SocketRef, pane: string, expected: LaunchedPane, command: string, onVeto?: () => void): Promise<boolean> {
    // distinguish proof refusal from an uncertain tmux execution error
    const veto = () => { onVeto?.(); return false; };
    // a mismatched or replaced socket cannot supply a target for an exact launch
    if (this.commandsClosed || !paneId.test(pane) || pane !== expected.paneId || socket.fingerprint !== expected.socket.fingerprint
      || socket.path !== expected.socket.path || socket.device !== expected.socket.device || socket.inode !== expected.socket.inode || !await socketIsCurrent(socket)) return veto();
    const [server, process] = await Promise.all([terminalProcessBirth(expected.server.pid), terminalProcessBirth(expected.pane.pid)]);
    // reject dead or reused processes before touching their numeric coordinates
    if (this.commandsClosed || server?.startTime !== expected.server.startTime || process?.startTime !== expected.pane.startTime || !await socketIsCurrent(socket)) return veto();
    const selector = `#{==:#{pane_id}:#{pid}:#{pane_pid}:#{pane_dead},${pane}:${expected.server.pid}:${expected.pane.pid}:0}`;
    const result = await run(this.binary, ['-S', socket.path, 'if-shell', '-F', '-t', pane, selector, command, 'display-message -p skipped']);
    // only the explicit false branch proves the action was vetoed
    if (result.code === 0 && result.stdout.trim() === 'skipped') return veto();
    return result.code === 0 && result.stdout.trim() === '';
  }

  // the mode holding a pane that input cannot leave (a picker such as `choose-tree`'s
  // tree-mode); a history view is left by the next keystroke, so it reads as none
  async heldPaneMode(socket: SocketRef, pane: string): Promise<string | undefined> {
    if (!paneId.test(pane)) return undefined;
    const status = await run(this.binary, ['-S', socket.path, 'display-message', '-p', '-t', pane, paneModeFormat]);
    const match = status.code === 0 ? /^1\t([^\r\n]+)\r?\n?$/u.exec(status.stdout) : null;
    return match === null || inputBlockingPaneModes.has(match[1]!) ? undefined : match[1];
  }

  // leave whatever mode holds a pane, pickers included (`copy-mode -q` cancels every mode)
  async exitPaneMode(socket: SocketRef, pane: string): Promise<boolean> {
    return paneId.test(pane) && (await run(this.binary, ['-S', socket.path, 'copy-mode', '-q', '-t', pane])).code === 0;
  }

  // target only live panes from a complete inventory
  async listPanes(socket: SocketRef): Promise<Pane[]> {
    const listing = await this.listPaneInventory(socket);
    return listing.status === 'available' ? listing.panes.filter(pane => pane.dead !== true) : [];
  }

  // bind completeness to this read, while retaining dead rows for stack display
  async listPaneInventory(socket: SocketRef, fresh: boolean | 'wait' = false): Promise<PaneListingSnapshot> {
    // dashboards wait for earlier listings while launch censuses retain refusal semantics
    while (fresh === 'wait' && !this.commandsClosed) {
      const fallback = this.fallbackReads.get(socket.path);
      const health = this.paneHealth.get(socket.path);
      const pending = fallback?.fingerprint === socket.fingerprint ? fallback.value : health?.fingerprint === socket.fingerprint ? health.retry : undefined;
      // no asynchronous gap remains before the new inventory starts
      if (pending === undefined) break;
      await pending.catch(() => undefined);
    }
    // shutdown cannot spawn a fallback from a late refresh
    if (this.commandsClosed) return { status: 'unavailable' };
    const health = this.paneHealth.get(socket.path);
    const fallback = this.fallbackReads.get(socket.path);
    // a lifecycle request cannot establish absence from an earlier shared listing
    if (fresh && (fallback?.fingerprint === socket.fingerprint || health?.fingerprint === socket.fingerprint && health.retry !== undefined)) return { status: 'unavailable' };
    // forced lifecycle reads refresh healthy sockets but cannot bypass outage cooldown
    if (health?.fingerprint === socket.fingerprint && health.status === 'unavailable') {
      // let at most one probe use both the control reader and fallback after expiry
      if (health.retryAt > Date.now()) return { status: 'unavailable' };
      health.retry ??= this.readPaneInventory(socket).finally(() => { /* release only this health observation */ health.retry = undefined; });
      return await health.retry;
    }
    return await this.readPaneInventory(socket);
  }

  // publish an observation only while its exact socket read is still current
  private async readPaneInventory(socket: SocketRef): Promise<PaneListingSnapshot> {
    const format = `#{pane_id}\t#{session_id}\t#{session_name}\t#{pane_pid}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_title}\t#{@rac_display_label}\t#{pane_start_command}\t#{@rac_attention}\t#{@rac_session}\t#{@rac_session_processes}\t#{@rac_sandboxed}\t#{@rac_question}\t#{@rac_console_managed}\t#{@rac_role}\t#{@rac_pane_name}\t#{window_id}\t#{?pane_in_mode,#{pane_mode},}\t#{@rac_place}\t#{${processNameOption}}\t#{@rac_review_run}\t#{pane_dead}\t#{pane_dead_status}\t#{@rac_key_binding}\t#{@rac_spawned_by}\t${cleanupActivityFormat}\t#{${terminalGenerationOption}}\t#{${terminalPolicyOption}}\t#{${restartReleaseOption}}\t#{${processWorktreeOption}}`;
    const entry: { fingerprint: string; at: number; status: 'pending'|'available'|'unavailable'; panes?: Pane[]; retryAt?: number } = { fingerprint: socket.fingerprint, at: Date.now(), status: 'pending' };
    this.paneSnapshots.set(socket.path, entry);
    const previous = this.paneReadLifetimes.get(socket.path);
    const lifetime = previous?.fingerprint === socket.fingerprint ? previous : { fingerprint: socket.fingerprint };
    this.paneReadLifetimes.set(socket.path, lifetime);
    // distinguish actual retirement from a newer snapshot of the same lifetime
    const ownsLifetime = () => this.paneReadLifetimes.get(socket.path) === lifetime;
    const persistent = await this.commands?.listPanes(socket, format).catch(() => undefined);
    const out: RunResult | undefined = persistent === undefined ? await this.fallbackPaneListing(socket, ['-S', socket.path, 'list-panes', '-a', '-F', format], ownsLifetime) : { code: 0, stdout: persistent, stderr: '' };
    // failed or partial reads cannot claim that the stack stopped
    if (this.commandsClosed || out === undefined || out.code !== 0 || out.timedOut || out.stdoutTruncated) {
      entry.status = 'unavailable'; entry.at = Date.now();
      // shutdown is not a socket outage
      if (!this.commandsClosed && this.paneSnapshots.get(socket.path) === entry) this.markPaneReadUnavailable(socket, entry);
      return { status: 'unavailable' };
    }
    const lines = out.stdout.split('\n').filter(Boolean);
    const panes: Pane[] = lines.flatMap((line) => {
      const [id, session, name, pid, path, command, title, displayLabel, startCommand, attention, sessionRef, sessionProcesses, sandboxed, question, consoleManaged, role, paneName, windowId, mode, placeMark, processName, reviewRun, dead, status, keyBinding, spawnedBy, activity, terminalGeneration, terminalInputReceipt, restartRelease, ...worktree] = line.split('\t');
      const exitCode = status && /^\d+$/u.test(status) ? Number(status) : undefined;
      // unsupported or malformed activity fields are never cleanup evidence
      const cleanupActivity = cleanupActivityPattern.test(activity ?? '') ? activity : undefined;
      // dead remain-on-exit panes may have neither cwd nor a live pid
      if (!paneId.test(id) || !sessionId.test(session) || !name || (dead !== '1' && (!/^\d+$/.test(pid) || !path))) return [];
      return [{ paneId: id, sessionId: session, sessionName: name, pid: Number(pid) || 0, path: path ?? '', command: command ?? '', title: title ?? '', ...(displayLabel ? { displayLabel } : {}), ...(startCommand ? { startCommand } : {}), ...(attention ? { reportedAttention: attention } : {}), ...(sessionRef ? { reportedSession: sessionRef } : {}), ...(sessionProcesses ? { reportedSessionProcesses: sessionProcesses } : {}), ...(sandboxed ? { reportedSandboxed: sandboxed } : {}), ...(question ? { reportedQuestion: question } : {}), ...(consoleManaged === '1' ? { consoleManaged: true } : {}), ...(role ? { role } : {}), ...(role === processPaneRole && processName ? { processName } : {}), ...(paneName ? { paneName } : {}), ...(windowId ? { windowId } : {}), ...(mode && !inputBlockingPaneModes.has(mode) ? { paneMode: mode } : {}), ...(placeMark ? { placeMark } : {}), ...(reviewRun ? { reviewRun } : {}), ...(dead === '0' || dead === '1' ? { dead: dead === '1' } : {}), ...(exitCode === undefined ? {} : { exitCode }), ...(keyBinding ? { keyBinding } : {}), ...(spawnedBy ? { spawnedBy } : {}), ...(cleanupActivity === undefined ? {} : { cleanupActivity }), ...(terminalGeneration ? { terminalGeneration } : {}), ...(terminalInputReceipt ? { terminalInputReceipt } : {}), ...(restartRelease ? { restartRelease } : {}), ...(worktree.length === 0 ? {} : { processWorktree: worktree.join('\t') }), socket }];
    });
    // retain only a complete reply; a malformed row must not hide a running process
    entry.status = panes.length === lines.length ? 'available' : 'unavailable';
    entry.at = Date.now();
    // complete replies carry their panes, including an empty list
    if (entry.status === 'available') {
      entry.panes = panes;
      // only the newest overlapping read publishes socket health
      if (this.paneSnapshots.get(socket.path) === entry) this.markPaneReadHealthy(socket);
      return { status: 'available', panes };
    }
    // malformed replies are unavailable and use the same bounded retry window
    if (this.paneSnapshots.get(socket.path) === entry) this.markPaneReadUnavailable(socket, entry);
    return { status: 'unavailable' };
  }

  // the pane ids of one tmux session, for the pane socket's membership check: a pane may
  // be streamed only if it belongs to the target Agent's session (Decided at charting).
  // A fresh listing on every socket open, so a pane split by hand in an attached terminal
  // is pickable and a stale id is refused.
  async sessionPaneIds(socket: SocketRef, session: string): Promise<string[]> {
    if (!sessionId.test(session)) return [];
    const out = await run(this.binary, ['-S', socket.path, 'list-panes', '-s', '-t', session, '-F', '#{pane_id}']);
    if (out.code !== 0) return [];
    return out.stdout.split('\n').map(line => line.trim()).filter(id => paneId.test(id));
  }

  // clear the console-owned reported-state options once a pane's agent is gone, and the
  // Conductor's mark on a worker's pane, so an Agent started there later is not its worker
  async unsetReportedState(socket: SocketRef, pane: string): Promise<boolean> {
    if (!paneId.test(pane)) return false;
    const results = await Promise.all(['@rac_attention', '@rac_session', '@rac_session_processes', '@rac_sandboxed', '@rac_question', '@rac_spawned_by'].map(
      option => run(this.binary, ['-S', socket.path, 'set-option', '-p', '-t', pane, '-u', option])
    ));
    return results.every(result => result.code === 0);
  }

  // hand a Review run's pane back to the operator: drop its `@rac_review_run` mark, so its Agent
  // is an ordinary one again (completion notifications, launch adoption)
  async unmarkReviewRun(socket: SocketRef, pane: string, expected?: LaunchedPane): Promise<boolean> {
    // release a managed review only from the pane it launched
    if (expected !== undefined) return await this.mutateLaunchedPane(socket, pane, expected, `set-option -p -t ${pane} -u @rac_review_run`);
    return paneId.test(pane) && (await run(this.binary, ['-S', socket.path, 'set-option', '-p', '-t', pane, '-u', '@rac_review_run'])).code === 0;
  }

  // Mark a session as the Workspace of a Place: `@rac_place` is a session option, so every pane
  // of the session, in any window made later too, reads it (`Pane.placeMark`). `target` is the
  // session id or one of its pane ids.
  async markSessionPlace(socket: SocketRef, target: string, placeId: string): Promise<boolean> {
    if ((!sessionId.test(target) && !paneId.test(target)) || placeId.length === 0 || /[\0\r\n]/u.test(placeId)) return false;
    return (await run(this.binary, ['-S', socket.path, 'set-option', '-t', target, '@rac_place', placeId])).code === 0;
  }

  // Mark a pane as a Console shell (ADR 0001 style): `@rac_role=shell` so launch adoption,
  // Remove's blind kill and cleanup all skip it, and `@rac_pane_name` (the picker's name,
  // empty by default). Both are set at creation so a restart rediscovers the shell from them.
  async markConsoleShell(socket: SocketRef, pane: string, name: string): Promise<boolean> {
    if (!paneId.test(pane) || name.length > 120 || /[\0\r\n]/u.test(name)) return false;
    if ((await run(this.binary, ['-S', socket.path, 'set-option', '-p', '-t', pane, '@rac_role', 'shell'])).code !== 0) return false;
    return (await run(this.binary, ['-S', socket.path, 'set-option', '-p', '-t', pane, '@rac_pane_name', name])).code === 0;
  }

  // Open a Console shell in a new detached window of an existing session, cwd the Worktree,
  // running the given login-shell argv, and mark it. Returns the new pane id, or undefined on
  // failure. The window is detached (`-d`) so an attached terminal is not yanked to it (spec).
  async createConsoleShellWindow(socket: SocketRef, session: string, cwd: string, shellArgv: readonly string[], name: string): Promise<string | undefined> {
    if (!sessionId.test(session) && !/^[A-Za-z0-9_@%+=:,./-]+$/u.test(session)) return undefined;
    const created = await run(this.binary, ['-S', socket.path, 'new-window', '-d', '-t', session, '-c', tmuxFormatLiteral(cwd), '-P', '-F', '#{pane_id}', '--', ...shellArgv]);
    if (created.code !== 0) return undefined;
    const pane = created.stdout.trim();
    if (!paneId.test(pane)) return undefined;
    if (await this.markConsoleShell(socket, pane, name)) return pane;
    // an unmarked shell would be adopted by a later Launch (it looks like an idle landing
    // shell); end it rather than leak an operator-owned pane the console cannot see
    await this.close(socket, pane);
    return undefined;
  }

  // rename one Console shell: write (or clear, when empty) its `@rac_pane_name` option, the
  // name the picker shows. Rejects control characters and an over-long name; an empty name
  // unsets the option so the picker falls back to `command · ~/path`.
  async renamePaneName(socket: SocketRef, pane: string, name: string): Promise<boolean> {
    if (!paneId.test(pane) || name.length > 120 || /[\0\r\n]/u.test(name)) return false;
    const args = name === ''
      ? ['-S', socket.path, 'set-option', '-p', '-t', pane, '-u', '@rac_pane_name']
      : ['-S', socket.path, 'set-option', '-p', '-t', pane, '@rac_pane_name', name];
    return (await run(this.binary, args)).code === 0;
  }

  // assign one server-owned pane label
  async label(socket: SocketRef, pane: string, label: string, expected?: LaunchedPane, authorize?: () => Promise<boolean>): Promise<boolean> {
    // reject unsafe pane coordinates and control characters
    if (!paneId.test(pane) || label.length === 0 || label.length > 120 || /[\0\r\n]/u.test(label)) return false;
    // guard the label at the same action boundary as the new pane's other metadata
    if (expected !== undefined) return socket.fingerprint === expected.socket.fingerprint && pane === expected.paneId
      && (authorize === undefined || await authorize()) && await this.setLaunchedPaneOption(expected, 'pane', '@rac_display_label', label);
    return (await run(this.binary, ['-S', socket.path, 'set-option', '-p', '-t', pane, '@rac_display_label', label])).code === 0;
  }

  // apply launch metadata only while the new pane still belongs to its launch
  async setLaunchedPaneOption(expected: LaunchedPane, scope: 'pane' | 'session', option: string, value: string): Promise<boolean> {
    // keep the nested command's option name and literal value in their own tokens
    if (!/^@rac_[a-z0-9_]+$/u.test(option) || /[\0\r\n]/u.test(value)) return false;
    const literal = value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$');
    return await this.mutateLaunchedPane(expected.socket, expected.paneId, expected,
      `set-option ${scope === 'pane' ? '-p ' : ''}-t ${expected.paneId} ${option} "${literal}"`);
  }

  // preserve original styles for adapter-owned semantic parsing
  async capture(socket: SocketRef, pane: string): Promise<string | undefined> {
    // reject unsafe pane coordinates
    if (!paneId.test(pane)) return undefined;
    const out = await run(this.binary, ['-S', socket.path, ...capturePaneArgs(pane, 800)]);
    return out.code === 0 ? safeTerminalText(out.stdout).slice(-96_000) : undefined;
  }

  // capture a pane's scrollback to the given depth, spawning a tmux process unless a
  // control-connection runner is supplied (ADR 0008)
  private async captureText(socket: SocketRef, pane: string, depth: number, captureVia?: PaneCaptureRunner): Promise<string | undefined> {
    if (captureVia !== undefined) return await captureVia(depth);
    const out = await run(this.binary, ['-S', socket.path, ...capturePaneArgs(pane, depth)]);
    return out.code === 0 ? out.stdout : undefined;
  }

  // retain a bounded lookbehind so text previews can skip composer rows before taking the tail
  async capturePreview(socket: SocketRef, pane: string, previewIdentity: string): Promise<string | undefined> {
    // reject unsafe pane coordinates and unbounded coalescing keys
    if (!paneId.test(pane) || previewIdentity === '' || previewIdentity.length > 128) return undefined;
    const health = this.paneHealth.get(socket.path);
    // do not multiply capture processes while this exact socket is cooling down
    if (health?.fingerprint === socket.fingerprint && health.status === 'unavailable' && health.retryAt > Date.now()) return undefined;
    const key = `${socket.path}\u0000${pane}\u0000${previewIdentity}`;
    const failure = this.previewFailures.get(key);
    // a vanished pane cools down without suppressing its healthy siblings
    if (failure?.fingerprint === socket.fingerprint && failure.retryAt > Date.now()) return undefined;
    // release this expired generation before starting its retry
    if (failure !== undefined) this.previewFailures.delete(key);
    const existing = this.previewReads.get(key);
    // coalesce passive reads only within this socket lifetime
    if (existing?.fingerprint === socket.fingerprint) return await existing.value;
    const entry = {
      fingerprint: socket.fingerprint,
      value: Promise.resolve(undefined) as Promise<string | undefined>
    };
    entry.value = this.captureText(socket, pane, 64).then(stdout => {
      // a retired socket read must not publish into its replacement
      if (this.previewReads.get(key) !== entry || this.commandsClosed) return undefined;
      // pane-local disappearance cannot establish a socket outage
      if (stdout === undefined) {
        this.previewFailures.set(key, { fingerprint: socket.fingerprint, retryAt: Date.now() + previewRetryMs });
        // bound retired conversation identities on long-lived sockets
        while (this.previewFailures.size > 1_024) this.previewFailures.delete(this.previewFailures.keys().next().value!);
        return undefined;
      }
      this.previewFailures.delete(key);
      return safeTerminalText(stdout);
    }).finally(() => {
      // release only the matching in-flight capture
      if (this.previewReads.get(key) === entry) this.previewReads.delete(key);
    });
    this.previewReads.set(key, entry);
    return await entry.value;
  }

  // freshly verify the pane and its report or confirmed absence of one
  async previewTargetMatches(socket: SocketRef, pane: string, expectedPid: number, expectedConversationId: string | undefined, expectedConversationProof?: string): Promise<boolean> {
    // reject unsafe coordinates and option values before invoking tmux
    if (!paneId.test(pane) || !Number.isSafeInteger(expectedPid) || expectedPid <= 0
      || expectedConversationId !== undefined && (expectedConversationId === '' || expectedConversationId.length > 256 || /[\0\r\n\t]/u.test(expectedConversationId))
      || expectedConversationProof !== undefined && (expectedConversationProof.length > 4_096 || /[\0\r\n\t]/u.test(expectedConversationProof))) return false;
    const out = await run(this.binary, ['-S', socket.path, 'display-message', '-p', '-t', pane, '#{pane_id}\t#{pane_pid}\t#{@rac_session}\t#{@rac_session_processes}']);
    // require one complete current-pane identity record
    const match = out.code === 0 ? /^(%\d+)\t([1-9]\d*)\t([^\r\n\t]*)\t([^\r\n\t]*)\r?\n?$/u.exec(out.stdout) : null;
    return match !== null && match[1] === pane && Number(match[2]) === expectedPid && match[3] === (expectedConversationId ?? '')
      && (expectedConversationProof === undefined || match[4] === expectedConversationProof);
  }

  // capture only the current browser window
  async captureRecentWindow(socket: SocketRef, pane: string, rows: number, captureVia?: PaneCaptureRunner): Promise<CapturedWindow | undefined> {
    // reject unsafe pane coordinates
    if (!paneId.test(pane) || !Number.isInteger(rows) || rows < 2 || rows > paneSizeLimit.rows) return undefined;
    const depth = Math.min(300, rows + 24);
    const stdout = await this.captureText(socket, pane, depth, captureVia);
    // reject failed captures
    if (stdout === undefined) return undefined;
    const lines = stdout.replace(/\r?\n$/u, '').split(/\r?\n/u);
    const start = Math.max(0, lines.length - rows);
    const window = bottomAlignedWindow(lines.slice(start), rows);
    return { text: safeSnapshot(window.join('\n')), older: start > 0 };
  }

  // The deep Capture the derive reads (lastPrompt and the latest agent/assistant messages come
  // from the full history); returns the concrete bottom window of `rows` lines.
  async captureWindow(socket: SocketRef, pane: string, rows: number, captureVia?: PaneCaptureRunner): Promise<CapturedWindow | undefined> {
    if (!paneId.test(pane) || !Number.isInteger(rows) || rows < 2 || rows > paneSizeLimit.rows) return undefined;
    const stdout = await this.captureText(socket, pane, 5_000, captureVia);
    if (stdout === undefined) return undefined;
    const lines = stdout.replace(/\r?\n$/u, '').split(/\r?\n/u);
    const start = Math.max(0, lines.length - rows);
    const lastPrompt = lastPromptFromHistory(stdout);
    const latestAgentMessage = latestAgentMessageFromHistory(stdout);
    const assistantMessage = latestCompletedAssistantMessage(stdout);
    const latestAssistantMessage = assistantMessage !== undefined && assistantMessage.text.length <= 30_000 ? assistantMessage.text : undefined;
    const latestAssistantMessageOverflows = assistantMessage === undefined || latestAssistantMessage === undefined ? undefined : assistantMessage.rows > rows;
    const window = bottomAlignedWindow(lines.slice(start), rows);
    return { text: safeSnapshot(window.join('\n')), older: start > 0, ...(lastPrompt === undefined ? {} : { lastPrompt }), ...(latestAgentMessage === undefined ? {} : { latestAgentMessage }), ...(latestAssistantMessage === undefined ? {} : { latestAssistantMessage, latestAssistantMessageOverflows }) };
  }

  async resize(socket: SocketRef, pane: string, cols: number, rows: number): Promise<boolean> {
    if (!paneId.test(pane) || !Number.isInteger(cols) || cols < 2 || cols > paneSizeLimit.cols || !Number.isInteger(rows) || rows < 2 || rows > paneSizeLimit.rows) return false;
    const readLayout = async () => {
      const out = await run(this.binary, ['-S', socket.path, 'display-message', '-p', '-t', pane, layoutFormat]);
      return out.code === 0 ? parseLayout(out.stdout.trim()) : undefined;
    };
    const apply = async (windowCols: number, windowRows: number) => {
      if (windowCols < 2 || windowRows < 2) return false;
      if ((await run(this.binary, ['-S', socket.path, 'resize-window', '-t', pane, '-x', String(windowCols), '-y', String(windowRows)])).code !== 0) return false;
      return (await run(this.binary, ['-S', socket.path, 'resize-pane', '-t', pane, '-x', String(cols), '-y', String(rows)])).code === 0;
    };

    const before = await readLayout();
    if (before === undefined) return false;
    if (before.paneCols === cols && before.paneRows === rows) return true;

    // A worktree window can contain HUD or worker panes. Those panes and their
    // borders consume part of the window, so making the whole window the same
    // size as the browser leaves the agent pane too short. Preserve the
    // non-agent portion of each axis and size the target pane exactly.
    const extraCols = Math.max(0, before.windowCols - before.paneCols);
    const extraRows = Math.max(0, before.windowRows - before.paneRows);
    if (!await apply(cols + extraCols, rows + extraRows)) return false;

    const after = await readLayout();
    if (after === undefined) return false;
    if (after.paneCols === cols && after.paneRows === rows) return true;

    // Some tiled layouts redistribute space during the first window resize.
    // Correct once using the observed delta rather than accepting tmux's
    // successful-but-clamped resize-pane result.
    if (!await apply(after.windowCols + cols - after.paneCols, after.windowRows + rows - after.paneRows)) return false;
    const corrected = await readLayout();
    return corrected?.paneCols === cols && corrected.paneRows === rows;
  }

  async size(socket: SocketRef, pane: string): Promise<PaneGeometry | undefined> {
    if (!paneId.test(pane)) return undefined;
    // one tmux process answers both questions; the layout line comes first
    const out = await run(this.binary, ['-S', socket.path, 'display-message', '-p', '-t', pane, layoutFormat, ';', 'list-clients', '-t', pane, '-F', clientFormat]);
    if (out.code !== 0) return undefined;
    const [first, ...clients] = out.stdout.split('\n').filter(line => line !== '');
    const layout = parseLayout(first);
    if (layout === undefined) return undefined;
    const { paneCols: cols, paneRows: rows } = layout;
    if (cols < 1 || rows < 1) return undefined;
    const limit = clientLimit(layout, clients);
    const window = { cols: layout.windowCols, rows: layout.windowRows };
    return limit === undefined ? { cols, rows, window } : { cols, rows, window, clientLimit: limit };
  }

  // resize-window pins the window at a manual size that ignores attached
  // clients; unsetting the option hands the size back to tmux. `target` is a pane or a
  // window id (`@N`), which still resolves after the released pane has died
  async unpinWindowSize(socket: SocketRef, target: string): Promise<boolean> {
    if (!paneId.test(target) && !/^@\d+$/u.test(target)) return false;
    return (await run(this.binary, ['-S', socket.path, 'set-option', '-w', '-t', target, '-u', 'window-size'])).code === 0;
  }

  // read the actual pane and server without falling back to another pane on lookup failure
  async terminalPane(socket: SocketRef, pane: string): Promise<{ panePid: number; serverPid: number; generation: string; receipt?: TerminalInputReceipt } | undefined> {
    // require one exact live socket and a numeric pane selector
    if (!paneId.test(pane) || !await socketIsCurrent(socket)) return undefined;
    const format = `#{pane_id}\t#{pane_pid}\t#{pid}\t#{pane_dead}\t#{@rac_console_managed}\t#{${terminalGenerationOption}}\t#{${terminalPolicyOption}}`;
    const result = await run(this.binary, ['-S', socket.path, 'display-message', '-p', '-t', pane, format]);
    const [actual, panePid, serverPid, dead, managed, generation, encoded] = result.stdout.trimEnd().split('\t');
    // refuse absent, reused or unmanaged locations
    if (result.code !== 0 || actual !== pane || dead !== '0' || managed !== '1' || !/^[A-Za-z0-9_-]{24}$/u.test(generation ?? '') || !/^\d{1,10}$/u.test(panePid ?? '') || !/^\d{1,10}$/u.test(serverPid ?? '')
      || !await socketIsCurrent(socket)) return undefined;
    const receipt = parseTerminalReceipt(encoded);
    return { panePid: Number(panePid), serverPid: Number(serverPid), generation: generation!, ...(receipt === undefined ? {} : { receipt }) };
  }

  // locate a question renderer only in the admitted source's same tmux session
  async omxQuestionRenderer(socket: SocketRef, pane: string, source: TerminalInputReceipt, session: string, path: string): Promise<TerminalBirth | undefined> {
    // a foreign session or nonnumeric pane cannot be a renderer
    if (!paneId.test(pane) || !sessionId.test(session) || socket.fingerprint !== source.socket || !await socketIsCurrent(socket)) return undefined;
    const format = '#{pane_id}\t#{pane_pid}\t#{pid}\t#{session_id}\t#{pane_dead}';
    const result = await run(this.binary, ['-S', socket.path, 'display-message', '-p', '-t', pane, format]);
    const [actual, pid, serverPid, actualSession, dead] = result.stdout.trimEnd().split('\t');
    // verify physical coordinates before reading a renderer lifetime
    if (result.code !== 0 || actual !== pane || serverPid !== String(source.server.pid) || actualSession !== session || dead !== '0'
      || !/^\d{1,10}$/u.test(pid ?? '') || !await socketIsCurrent(socket)) return undefined;
    return await omxQuestionRendererBirth(Number(pid), path, source.pane);
  }

  // publish a launch receipt only in the exact pane read by the launch owner
  async markTerminalInput(socket: SocketRef, receipt: TerminalInputReceipt): Promise<boolean> {
    // keep malformed selectors out of tmux format conditions
    if (!paneId.test(receipt.pane) || !/^[A-Za-z0-9_-]{24}$/u.test(receipt.generation) || !await socketIsCurrent(socket)) return false;
    const selector = `${receipt.pane}:${receipt.panePid}:${receipt.server.pid}:0:1:${receipt.generation}`;
    const match = `#{==:#{pane_id}:#{pane_pid}:#{pid}:#{pane_dead}:#{@rac_console_managed}:#{${terminalGenerationOption}},${selector}}`;
    const encoded = encodeTerminalReceipt(receipt);
    const command = `set-option -p -t ${receipt.pane} ${terminalPolicyOption} ${encoded}`;
    const result = await run(this.binary, ['-S', socket.path, 'if-shell', '-F', '-t', receipt.pane, match, command]);
    return result.code === 0;
  }

  // paste one named buffer into the live process
  async pastePrompt(socket: SocketRef, pane: string, buffer: string, prompt: string, authorize?: () => Promise<boolean>, launchPane?: LaunchedPane): Promise<boolean> {
    // require safe tmux coordinates
    if (!paneId.test(pane) || !/^rac-[a-zA-Z0-9_-]+$/.test(buffer)) return false;
    const load = await run(this.binary, ['-S', socket.path, 'load-buffer', '-b', buffer, '-'], prompt);
    // stop on buffer failure
    if (load.code !== 0) return false;
    // restore the live pane and recheck its recipient before pasting
    if (!await this.preparePaneInput(socket, pane, launchPane) || authorize !== undefined && (!await authorize().catch(() => false) || !await socketIsCurrent(socket))) {
      await run(this.binary, ['-S', socket.path, 'delete-buffer', '-b', buffer]);
      return false;
    }
    // close the race between authorization and the actual paste
    if (launchPane !== undefined) {
      const pasted = await this.mutateLaunchedPane(socket, pane, launchPane, `paste-buffer -p -d -b ${buffer} -t ${pane}`);
      // a veto leaves the named buffer loaded
      if (!pasted) await run(this.binary, ['-S', socket.path, 'delete-buffer', '-b', buffer]);
      return pasted;
    }
    return (await run(this.binary, ['-S', socket.path, 'paste-buffer', '-p', '-d', '-b', buffer, '-t', pane])).code === 0;
  }

  // submit the composed launch command into a reused idle shell (launch path)
  async enter(socket: SocketRef, pane: string): Promise<boolean> {
    // require one writable pane
    if (!paneId.test(pane) || !await this.preparePaneInput(socket, pane)) return false;
    return (await run(this.binary, ['-S', socket.path, 'send-keys', '-t', pane, 'Enter'])).code === 0;
  }

  /**
   * Send an Adapter-composed key sequence one `send-keys` at a time (ADR 0002).
   * The keys are the Adapter's own words (submit, interrupt, option select); the
   * console performs the side effect. One invocation per key keeps a chord from
   * being read as Meta, and a key following `Escape` waits so the same does not
   * happen across the pair (Claude's interrupt is `Escape` then `C-c`).
   */
  async sendKeys(socket: SocketRef, pane: string, keys: readonly (TmuxKey | typeof rendererChoiceKeys[number])[], guard?: PaneInputGuard): Promise<boolean> {
    // distinguish a rejected write from a command with an ambiguous outcome
    const veto = () => { guard?.onVeto?.(); return false; };
    // require one writable pane
    if (!paneId.test(pane) || keys.length === 0) return veto();
    // do not prepare modes on a socket already known to have changed
    if (guard !== undefined && !await socketIsCurrent(socket)) return veto();
    if (!await this.preparePaneInput(socket, pane, guard?.launchPane).catch(() => false)) return veto();
    // preserve adapter key ordering
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      // do not inject after mode preparation or a previous key invalidates the target
      if (guard !== undefined && (!await guard.authorize().catch(() => false) || !await socketIsCurrent(socket))) return index === 0 ? veto() : false;
      // apply each key under the launch's exact pane guard when present
      if (guard?.launchPane !== undefined) {
        // a forged key cannot extend the guarded tmux command
        if (!/^[a-zA-Z0-9-]+$/u.test(key)) return index === 0 ? veto() : false;
        // a late veto cannot erase effects from earlier keys
        if (!await this.mutateLaunchedPane(socket, pane, guard.launchPane, `send-keys -t ${pane} ${key}`, index === 0 ? guard.onVeto : undefined)) return false;
      // ordinary adapter keys remain separate argv values
      } else if ((await run(this.binary, ['-S', socket.path, 'send-keys', '-t', pane, key])).code !== 0) return false;
      // prevent one escape chord
      if (key === 'Escape' && index + 1 < keys.length) await delay(postEscapeDelayMs);
    }
    return true;
  }

  // keep managed Claude arming and submission in one guarded tmux batch
  async armAndSendKeys(socket: SocketRef, pane: string, arm: string, keys: readonly TmuxKey[], guard?: PaneInputGuard): Promise<boolean> {
    // reject unsafe pane coordinates and unbounded or malformed opaque arm bytes
    if (!paneId.test(pane) || keys.length === 0 || !/^[A-Za-z0-9_-]{1,16384}$/u.test(arm)) return false;
    // apply the same history-view and selector safety as ordinary adapter input
    if (!await this.preparePaneInput(socket, pane, guard?.launchPane)) return false;
    // recheck ownership after preparing the terminal
    if (guard !== undefined && !await guard.authorize().catch(() => false)) return false;
    // arm and send inside one conditional action on the launch-owned pane
    if (guard?.launchPane !== undefined) return keys.every(key => /^[a-zA-Z0-9-]+$/u.test(key))
      && await this.mutateLaunchedPane(socket, pane, guard.launchPane, `set-option -p -t ${pane} @rac_calendar_arm ${arm} ; send-keys -t ${pane} ${keys.join(' ')}`);
    return (await run(this.binary, ['-S', socket.path, 'set-option', '-p', '-t', pane, '@rac_calendar_arm', arm, ';', 'send-keys', '-t', pane, ...keys])).code === 0;
  }

  // write a console-owned Attention state on a pane (e.g. `finished` after an interrupt)
  async setReportedAttention(socket: SocketRef, pane: string, state: AttentionState): Promise<boolean> {
    if (!paneId.test(pane) || !attentionStates.has(state)) return false;
    return (await run(this.binary, ['-S', socket.path, 'set-option', '-p', '-t', pane, '@rac_attention', state])).code === 0;
  }

  // serialize terminal frames for each pane
  async input(socket: SocketRef, pane: string, value: string): Promise<boolean> {
    // require bounded terminal input
    if (!paneId.test(pane) || !value || value.length > 65_536 || value.includes('\0')) return false;
    const key = `${socket.path}\0${pane}`;
    const previous = this.inputQueues.get(key) ?? Promise.resolve(true);
    const queued = previous.catch(() => false).then((ready) => ready && this.sendInput(socket, pane, value));
    this.inputQueues.set(key, queued);
    try {
      return await queued;
    } finally {
      if (this.inputQueues.get(key) === queued) this.inputQueues.delete(key);
    }
  }

  private async sendInput(socket: SocketRef, pane: string, value: string): Promise<boolean> {
    // restore the live pane once per ordered input frame
    if (!await this.preparePaneInput(socket, pane)) return false;
    // preserve input order across literal and named keys
    for (const part of value.split(/(\r\n|\r|\n|\x03)/u)) {
      // skip split gaps
      if (!part) continue;
      const args = /^(?:\r\n|\r|\n)$/u.test(part)
        ? ['-S', socket.path, 'send-keys', '-t', pane, 'Enter']
        : part === '\x03'
          ? ['-S', socket.path, 'send-keys', '-t', pane, 'C-c']
          : ['-S', socket.path, 'send-keys', '-l', '-t', pane, part];
      // stop after the first rejected input part
      if ((await run(this.binary, args)).code !== 0) return false;
    }
    return true;
  }

  async close(socket: SocketRef, pane: string): Promise<boolean> {
    return paneId.test(pane) && (await run(this.binary, ['-S', socket.path, 'kill-pane', '-t', pane])).code === 0;
  }

  // a managed launch may close only the pane lifetime it created
  async closeLaunchedPane(expected: LaunchedPane): Promise<boolean> {
    return await this.mutateLaunchedPane(expected.socket, expected.paneId, expected, `kill-pane -t ${expected.paneId}`);
  }

  // close only while the observed pane and its native activity markers still match
  async closePaneForRestart(pane: Pane): Promise<boolean> {
    const { socket, paneId: id, sessionId: session, pid, cleanupActivity, reportedSession = '' } = pane;
    // validate every value interpolated into a tmux format
    if (this.commandsClosed || !paneId.test(id) || !sessionId.test(session) || !Number.isSafeInteger(pid) || pid <= 1
      || cleanupActivity === undefined || !cleanupActivityPattern.test(cleanupActivity) || !/^[A-Za-z0-9_-]*$/u.test(reportedSession)
      || !await socketIsCurrent(socket) || this.commandsClosed) return false;
    const checks = [
      `#{==:#{pane_id},${id}}`, `#{==:#{session_id},${session}}`, `#{==:#{pane_pid},${pid}}`,
      `#{==:${cleanupActivityFormat},${cleanupActivity}}`, `#{==:#{@rac_session},${reportedSession}}`,
      '#{==:#{pane_dead},0}', '#{==:#{@rac_question},}', '#{||:#{==:#{@rac_attention},},#{==:#{@rac_attention},finished}}'
    ];
    // check in the same tmux command queue as the kill
    const guard = checks.reduce((condition, check) => `#{&&:${condition},${check}}`);
    const result = await run(this.binary, ['-S', socket.path, 'if-shell', '-F', '-t', id, guard, `kill-pane -t ${id}`, 'display-message -p skipped']);
    return result.code === 0 && !result.timedOut && result.stdout === '';
  }

  // let tmux recheck identity and activity in the same command queue as the close
  async closeIdlePane(pane: Pane & { cleanupActivity: string }): Promise<boolean> {
    const { socket, paneId: id, pid, sessionId: session, windowId: window, cleanupActivity } = pane;
    // only built-in format names and validated identifiers reach the command
    if (this.commandsClosed || !paneId.test(id) || !/^\$\d+$/u.test(session) || !/^@\d+$/u.test(window ?? '') || !Number.isSafeInteger(pid) || pid <= 1
      || !cleanupActivityPattern.test(cleanupActivity) || !await socketIsCurrent(socket) || this.commandsClosed) return false;
    // match attached viewers by session but ignore rac's no-output inventory client
    const inSession = `#{S:#{?#{&&:#{==:#{session_id},${session}},#{==:#{session_name},#{client_session}}},1,}}`;
    const isViewer = '#{!:#{&&:#{client_control_mode},#{m:*no-output*,#{client_flags}}}}';
    const unattended = `#{==:#{L:#{?#{&&:${inSession},${isViewer}},1,}},}`;
    const checks = [
      `#{==:#{pane_id},${id}}`, `#{==:#{session_id},${session}}`, `#{==:#{window_id},${window}}`, `#{==:#{pane_pid},${pid}}`,
      `#{==:${cleanupActivityFormat},${cleanupActivity}}`,
      unattended, '#{==:#{window_linked},0}', '#{==:#{pane_dead},0}', '#{==:#{pane_in_mode},0}',
      '#{==:#{@rac_role},}', '#{==:#{@rac_review_run},}', '#{==:#{@rac_spawned_by},}', '#{==:#{@rac_question},}',
      '#{||:#{==:#{@rac_attention},},#{==:#{@rac_attention},finished}}'
    ];
    // every condition must still hold; the else branch reports a no-op
    const guard = checks.reduce((condition, check) => `#{&&:${condition},${check}}`);
    const result = await run(this.binary, ['-S', socket.path, 'if-shell', '-F', '-t', id, guard, `kill-pane -t ${id}`, 'display-message -p skipped']);
    return result.code === 0 && !result.timedOut && result.stdout === '';
  }

  // run one shell command through the agent's tmux server, so under the host
  // bridge it executes on the host — the same side the agent's files live on.
  // tmux format-expands a run-shell argument before running it, so a `#(…)` in
  // the command would execute as a format substitution before `/bin/sh` ever
  // sees it. Double every `#` so tmux collapses it back to a literal `#` and the
  // command reaches the shell exactly as composed — the callers here compose a
  // plain shell command and never a tmux format (existing callers carry no `#`,
  // so this is a no-op for them), while a command built over an agent-controlled
  // path (a teardown's `cd -- '<workspace>'`) cannot smuggle a `#(…)` through.
  async runShell(socket: SocketRef, command: string): Promise<boolean> {
    if (!command || command.includes('\0')) return false;
    const literal = command.replaceAll('#', '##');
    return (await run(this.binary, ['-S', socket.path, 'run-shell', literal])).code === 0;
  }

  async terminateHostProcess(socket: SocketRef, pid: number): Promise<boolean> {
    if (!Number.isSafeInteger(pid) || pid <= 1) return false;
    return await this.runShell(socket, `kill -TERM -- ${pid}`);
  }

  async closeSession(socket: SocketRef, session: string): Promise<boolean> {
    return sessionId.test(session) && (await run(this.binary, ['-S', socket.path, 'kill-session', '-t', session])).code === 0;
  }

  async attachArgs(socket: SocketRef, session: string): Promise<string[] | undefined> {
    return sessionId.test(session) ? ['-S', socket.path, 'attach-session', '-t', session] : undefined;
  }
}
