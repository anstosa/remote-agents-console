import { lstat, realpath, readFile, readdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { getuid } from 'node:process';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { run } from '../tmux/command.js';
import { TmuxAdapter } from '../tmux/adapter.js';
import { parseTerminalReceipt, restartTerminalAgentId, terminalAgentId, terminalProcessBirth, terminalReceiptMatches, terminalRestartRelease, type TerminalInputReceipt } from '../launch/terminal-policy.js';
import { ProcInspector, type ProcessInspector } from './processes.js';
import { GithubService } from '../github/service.js';
import { messageAsksQuestion, parseReportedAttention, resolveAttention } from '../adapters/attention.js';
import { codexProcessOwnsConversation, codexWriterConversationId } from '../adapters/codex-conversations.js';
import type { ReplySuggestionService } from '../reply-suggestions/service.js';
import { adapterCapabilities, adapterFor, adapters, paneExcluded, structuredAdapters } from '../adapters/registry.js';
import { projectIdOf, worktreeMatchesWorkspace, worktreePathOf, worktreeWireId } from '../workspaces/resolver.js';
import { gitCommonDir, listWorktrees, type WorktreeEntry } from '../git/worktrees.js';
import { worktreeManagementAvailability } from '../worktrees/management.js';
import type { WorktreeLaunchStore } from '../worktrees/store.js';
import { codexFamily, type Adapter, type AdapterConfigs, type AgentKind, type AttentionState, type Conversation, type ConversationSummary, type InlineQuestion } from '../adapters/types.js';
import { notificationOwner, type Agent, type AgentPane, type Dashboard, type DashboardPlace, type DashboardProject, type DashboardWorktree, type GitComparisonSummary, type GitStatusSummary, type GitUpstreamSummary, type Pane, type Project, type PullRequestSummary, type SocketRef, type TmuxAgent, type Worktree } from '../domain/models.js';
import { agentPanel } from '../transports/transport.js';
import { withQuestionShape } from '../adapters/inline-questions.js';
import { addUntrackedLineStats, comparisonAgainst, prComparisonCandidates, workingStatus } from '../git/comparison.js';
import { isUpdateAdvisorLabel } from '../update-advisor.js';
import { holderPaneRole } from '../tmux/stack-sessions.js';
import { accountHome, adhocScratchPlace, configuredPlaces, markedPlace, placeForRoot, scratchHome, scratchProjectId, worktreePlace, type Place } from '../places/places.js';
import { inheritedHomeEnvironment } from '../places/launch-home.js';
import { implicitProject } from '../config/schema.js';
import { timed } from '../dashboard/timing.js';
import { recoveryProcessKey } from '../server-admin/recovery-proc.js';

// share the adapter's environment-aware listing contract
type ConversationList = NonNullable<NonNullable<Adapter['conversations']>['list']>;

export interface SocketFinder {
  find(): Promise<SocketRef[]>;
  notificationEndedSockets?(sockets: readonly SocketRef[]): ReadonlySet<string> | undefined;
}
type NotificationScanEvidence = { panes: ReadonlySet<string>; sockets: ReadonlySet<string>; endedSockets: ReadonlySet<string>; generation: number };
type NotificationDashboardEvidence = NotificationScanEvidence & { observation: number };
// project inventory is private and deliberately omits display metadata
export type WorktreeInventory = {
  revision: number;
  at: number;
  projects: readonly {
    id: string;
    repository: string;
    complete: boolean;
    worktrees: readonly { id: string; path: string }[];
  }[];
};

// invalidation withdraws authority without retiring any checkout
export type WorktreeInventoryEvent = { type: 'published'; inventory: WorktreeInventory } | { type: 'invalidated' };
export type LaunchCensus = Pick<Dashboard, 'agents' | 'tmuxOutage' | 'tmuxLastKnownAgents'>;
type LaunchPaneObservation = {
  readonly sessionMarks: Map<string, string>;
  readonly sockets: readonly SocketRef[];
  readonly reported: ReadonlyMap<string, AttentionState>;
  readonly questionPayloads: ReadonlyMap<string, string>;
  readonly outage?: Pick<Required<LaunchCensus>, 'tmuxOutage' | 'tmuxLastKnownAgents'>;
};
// keep the input policy even when no process can satisfy its launch receipt
type DiscoveredTmuxTarget = { agent: TmuxAgent; socket: SocketRef; terminalGeneration?: string; terminalInput?: TerminalInputReceipt };

/** one atomic recognized tmux source target, kept private from dashboard payloads */
export type TmuxReplySuggestionTarget = {
  id: string;
  kind: 'codex' | 'omx' | 'claude';
  attention: AttentionState;
  panePid: number;
  cwd: string;
  conversationId?: string;
  previewConversationId?: string;
  conversationProof?: string;
  process: { pid: number; startTime: string };
  generation: number;
};

// a socket file can disappear or outlive its listener
function socketIsAbandoned(path: string): Promise<'refused' | 'missing' | 'unknown'> {
  // older node runtimes can truncate paths past linux's unix address limit
  if (Buffer.byteLength(path) > 107) return Promise.resolve('unknown');
  // keep the path if the probe cannot establish whether a listener exists
  return new Promise(resolve => {
    const connection = createConnection({ path });
    // close the probe without sending a tmux command
    const finish = (evidence: 'refused' | 'missing' | 'unknown') => { connection.destroy(); resolve(evidence); };
    connection.once('connect', () => { /* listening does not imply tmux is responsive */ finish('unknown'); });
    connection.once('error', (error: NodeJS.ErrnoException) => {
      // do not mistake permission or resource errors for a missing listener
      finish(error.code === 'ECONNREFUSED' ? 'refused' : error.code === 'ENOENT' ? 'missing' : 'unknown');
    });
    connection.setTimeout(500, () => { /* leave timeouts to normal tmux health checks */ finish('unknown'); });
  });
}

export class ProcSocketFinder implements SocketFinder {
  private readonly endedNotifications = new WeakMap<readonly SocketRef[], ReadonlySet<string>>();

  // keep exact refused endpoints tied to the scan that actually probed them
  notificationEndedSockets(sockets: readonly SocketRef[]): ReadonlySet<string> | undefined {
    return this.endedNotifications.get(sockets);
  }

  private async socket(path: string, uid: number, resolveEntry = true): Promise<SocketRef | undefined> {
    try {
      const info = await lstat(path);
      if (!info.isSocket() || info.uid !== uid) return undefined;
      const canonical = resolveEntry ? await realpath(path).catch(() => path) : path;
      const key = `${canonical}:${info.dev}:${info.ino}`;
      return { fingerprint: createHash('sha256').update(key).digest('base64url').slice(0, 22), path: canonical, device: Number(info.dev), inode: Number(info.ino) };
    } catch { return undefined; }
  }

  // check a mounted name without attributing its probe to a replacement inode
  private async mountedSocket(socket: SocketRef, uid: number, ended: Set<string>): Promise<SocketRef | undefined> {
    // keep the configured default in recovery even without a listener
    const retainDefault = basename(socket.path) === 'default';
    let candidate = socket;
    // retry one verified replacement without chasing a rapidly changing name
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const abandoned = await socketIsAbandoned(candidate.path);
      const current = await this.socket(candidate.path, uid, false);
      // a vanished or ineligible entry no longer identifies a tmux server
      if (current === undefined) return undefined;
      // apply the result only to the inode that was checked
      if (current.fingerprint === candidate.fingerprint) {
        // a verified endpoint refused the probe while retaining its original inode
        if (abandoned === 'refused') ended.add(current.fingerprint);
        return retainDefault || abandoned === 'unknown' ? current : undefined;
      }
      candidate = current;
    }
    return retainDefault ? candidate : undefined;
  }

  async find(): Promise<SocketRef[]> {
    const uid = getuid?.();
    if (uid === undefined) throw new Error('Linux UID is required');
    const mountedSocketRoot = process.env.RAC_HOST_TMUX_DIR;
    if (mountedSocketRoot !== undefined) {
      // canonicalize only the directory and never resolve a mounted child as a symlink
      const mount = await realpath(mountedSocketRoot).catch(() => mountedSocketRoot);
      const entries = await readdir(mount, { withFileTypes: true }).catch(() => []);
      const sockets = (await Promise.all(entries.map(entry => { /* check the final component directly */ return this.socket(join(mount, entry.name), uid, false); }))).filter((socket): socket is SocketRef => socket !== undefined);
      // probe the mount directly because the host's socket table need not be readable
      if (sockets.length > 0) {
        const ended = new Set<string>();
        const admitted = await Promise.all(sockets.map(socket => { /* check exact mounted candidates */ return this.mountedSocket(socket, uid, ended); }));
        const present = admitted.filter((socket): socket is SocketRef => socket !== undefined);
        this.endedNotifications.set(present, ended);
        return present;
      }
    }

    const procRoot = process.env.RAC_HOST_PROC ?? '/proc';
    const hostUid = process.env.RAC_HOST_UID ?? String(uid);
    const hostSocketRoot = process.env.RAC_HOST_TMUX_SOURCE ?? `/tmp/tmux-${hostUid}`;
    const unixSockets = process.env.RAC_HOST_UNIX_SOCKETS ?? `${procRoot}/net/unix`;
    const text = await readFile(unixSockets, 'utf8');
    const sockets: SocketRef[] = [];
    const seen = new Set<string>();
    for (const row of text.split('\n').slice(1).map(line => line.trim().split(/\s+/)).filter(parts => parts.length >= 8 && parts[7]?.startsWith('/'))) {
      const hostPath = row[7]!;
      // Probe only tmux's own socket directory. Other services' sockets accept
      // the connection but never answer the tmux handshake, so each one would
      // block list-panes until the command timeout.
      if (!hostPath.startsWith(`${hostSocketRoot}/`)) continue;
      const path = mountedSocketRoot !== undefined ? join(mountedSocketRoot, hostPath.slice(hostSocketRoot.length)) : hostPath;
      const socket = await this.socket(path, uid);
      if (socket === undefined) continue;
      const key = `${socket.path}:${socket.device}:${socket.inode}`;
      if (!seen.has(key)) { seen.add(key); sockets.push(socket); }
    }
    return sockets;
  }
}
// compare the working tree with its merge target
async function gitPrComparison(workspace: string, branch: string | undefined, working: GitStatusSummary | undefined, prBase?: string, defaultBranch?: string): Promise<GitComparisonSummary | undefined> {
  const candidates = await prComparisonCandidates(workspace, branch, prBase, defaultBranch);
  const untracked = working?.changes?.filter(change => change.code === '??') ?? [];
  return (await comparisonAgainst(workspace, candidates, untracked))?.comparison;
}
type GitCommand = (binary: string, args: string[]) => Promise<{ code: number; stdout: string }>;
// compare HEAD with the current branch's configured upstream
export async function gitUpstreamSummary(workspace: string, command: GitCommand = run): Promise<GitUpstreamSummary | undefined> {
  const upstream = await command('/usr/bin/git', ['-C', workspace, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const name = upstream.code === 0 ? upstream.stdout.trim() : '';
  // detached, untracked, and gone upstreams do not produce a rebase prompt
  if (!name || /[\u0000-\u001f\u007f]/u.test(name) || name.length > 512) return undefined;
  const counts = await command('/usr/bin/git', ['-C', workspace, 'rev-list', '--left-right', '--count', `HEAD...${name}`]);
  const match = counts.code === 0 ? /^(\d+)\s+(\d+)$/u.exec(counts.stdout.trim()) : undefined;
  if (match == null) return undefined;
  const ahead = Number(match[1]);
  const behind = Number(match[2]);
  if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) return undefined;
  return { upstream: name, ahead, behind };
}
// a branch is published when it has an upstream configured (even one since deleted) or an
// `origin/<branch>` ref; `remoteHead` is that ref's commit, which moves on a push
type GitPublication = { published: boolean; remoteHead: string | null };
export async function gitPublication(workspace: string, branch: string, command: GitCommand = run): Promise<GitPublication> {
  const [local, remote] = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
  const listed = await command('/usr/bin/git', ['-C', workspace, 'for-each-ref', '--format=%(refname)%09%(objectname)%09%(upstream)', local, remote]);
  // a pattern also matches refs beneath it, so only the exact refs count
  const rows = listed.code === 0 ? listed.stdout.split('\n').map(line => line.split('\t')) : [];
  const upstream = rows.find(([ref]) => ref === local)?.[2] ?? '';
  const remoteHead = rows.find(([ref]) => ref === remote)?.[1] ?? '';
  return { published: upstream !== '' || remoteHead !== '', remoteHead: remoteHead === '' ? null : remoteHead };
}
type GitMeta = { workspace: string; branch?: string; gitStatus?: GitStatusSummary; gitPrStatus?: GitComparisonSummary; gitUpstream?: GitUpstreamSummary; publication?: GitPublication };
// retain one pending or completed root lookup until expiry
type RootLookup = { expiresAt: number; value: Promise<string> };
type MessageState = { hasQuestion: boolean; hasResponse: boolean };
// discovery reads branch summaries and forgets origins when checkouts change
type BranchLookup = Pick<GithubService, 'repositoryAt' | 'branch' | 'invalidateRepositories'> & Partial<Pick<GithubService, 'knownRepositoryParent'>>;
// resolve one pane path to its repository root
export async function workspaceRoot(path: string): Promise<string> {
  const canonical = await realpath(path).catch(() => path);
  const root = await run('/usr/bin/git', ['-C', canonical, 'rev-parse', '--show-toplevel']);
  return root.code === 0 ? root.stdout.trim() : canonical;
}
// collect branch metadata
async function gitMeta(path: string, rootKnown = false, defaultBranch?: string): Promise<GitMeta> {
  const workspace = rootKnown ? path : await workspaceRoot(path);
  const [symbolicBranch, gitStatus] = await Promise.all([
    run('/usr/bin/git', ['-C', workspace, 'symbolic-ref', '--short', 'HEAD']),
    workingStatus(workspace, { lineStats: true })
  ]);
  // enrich untracked line counts
  if (gitStatus !== undefined) await addUntrackedLineStats(workspace, gitStatus);
  const branch = symbolicBranch.code === 0 ? symbolicBranch.stdout.trim() : undefined;
  const [gitPrStatus, gitUpstream, publication] = await Promise.all([
    gitPrComparison(workspace, branch, gitStatus, undefined, defaultBranch),
    branch === undefined ? Promise.resolve(undefined) : gitUpstreamSummary(workspace),
    branch === undefined ? Promise.resolve(undefined) : gitPublication(workspace, branch)
  ]);
  // return symbolic branches directly
  if (branch !== undefined) return { workspace, branch, ...(gitStatus === undefined ? {} : { gitStatus }), ...(gitPrStatus === undefined ? {} : { gitPrStatus }), ...(gitUpstream === undefined ? {} : { gitUpstream }), ...(publication === undefined ? {} : { publication }) };
  const sha = await run('/usr/bin/git', ['-C', workspace, 'rev-parse', '--short', 'HEAD']);
  return { workspace, ...(sha.code === 0 ? { branch: sha.stdout.trim() } : {}), ...(gitStatus === undefined ? {} : { gitStatus }), ...(gitPrStatus === undefined ? {} : { gitPrStatus }) };
}
export class DiscoveryService {
  private generation = 0; private snapshot: Agent[] = [];
  private panePids = new Map<string, number>();
  // retain native pane facts privately for conditional restarts
  private restartPanes = new Map<string, Pane>();
  // distinguish native agent replacement beneath an unchanged tmux shell
  private agentPids = new Map<string, number>();
  // bind Claude's reported session to the exact agent ancestry that emitted its hook
  private paneConversationProcessProofs = new Map<string, string>();
  // atomically published native reply targets never trigger dashboard refreshes
  private replyTargets = new Map<string, TmuxReplySuggestionTarget>();
  // bind each captured row set to its own atomic target generations
  private readonly replyTargetGenerations = new WeakMap<readonly Agent[], ReadonlyMap<string, number>>();
  private replyTargetCounter = 0;
  // resolve unreported writers only when passive previews are configured
  private screensaverPreviews = false;
  // raw `#{pane_current_path}` per agent id, so the Adapter can match a sandboxed
  // pane's rollout by its working directory without readlink-ing its descriptors
  private paneCwds = new Map<string, string>();
  // reported @rac_attention per agent id, so the dashboard re-resolves with the question
  private paneReported = new Map<string, AttentionState>();
  // the base64 reported Inline question payload (`@rac_question`) per agent id, kept
  // server-side so the dashboard and answer path can re-derive it; never published
  private paneQuestionPayloads = new Map<string, string>();
  // coalesce transcript reads without delaying live pane status scans
  private readonly messageStates = new Map<string, MessageState & { identity: string; pending: boolean; nextReadAt: number }>();
  // each tmux session's `@rac_place` mark, keyed like `Agent.sessionId`
  // (`${fingerprint}:${session}`); rediscovered every scan, then extended by the dashboard's claims
  private sessionMarks = new Map<string, string>();
  // the panes of every unmarked session the last scan saw, by session key, for the dashboard to claim
  private unmarkedSessions = new Map<string, Pane[]>();
  // the session key of every Console shell (a pane marked `@rac_role=shell`), so the dashboard
  // can count each Place's shells; rediscovered every scan, nothing persisted
  private consoleShellSessions: string[] = [];
  // the configured Scratch folder's realpath, resolved once
  private scratchHomeValue?: Promise<string | undefined>;
  private readonly serverStartedAt = Date.now();
  private refreshedAt = 0;
  private refreshInFlight?: Promise<Agent[]>;
  private readonly launchPaneObservations = new WeakMap<Agent[], LaunchPaneObservation>();
  // pending scans and completed snapshots keep separate checkout generations
  private refreshEpoch = -1;
  private snapshotEpoch = -1;
  private socketSnapshot: SocketRef[] = [];
  private readonly notificationScanEvidence = new WeakMap<readonly Agent[], NotificationScanEvidence>();
  private readonly notificationDashboardEvidence = new WeakMap<Dashboard, NotificationDashboardEvidence>();
  private notificationObservation = 0;
  private socketsRefreshedAt = 0;
  private socketRefreshInFlight?: Promise<SocketRef[]>;
  private unavailableSocketFingerprints = new Set<string>();
  private tmuxOutageSince?: number;
  private lastTmuxHealthyAt?: number;
  private readonly lastKnownTmuxAgents = new Map<string, TmuxAgent>();
  private dashboardSnapshot?: { refreshedAt: number; value: Dashboard };
  private dashboardRefreshInFlight?: Promise<Dashboard>;
  private worktreeSnapshot: Worktree[] = [];
  // the configured Projects followed by the implicit ones the last Worktree scan resolved
  private projectList?: readonly Project[];
  // the Worktrees opened as folders this run, which name their implicit Projects until a session
  // mark or pin does (ADR 0014)
  private readonly openedWorktreeIds = new Set<string>();
  // the Prune-eligible checkout paths per Project (git's prunable entries plus console
  // records git lists nowhere), published atomically with the worktree snapshot (ADR 0003)
  private staleSnapshot = new Map<string, string[]>();
  // the pins read with the worktree snapshot, for the directory-Project and Scratch Places
  private pinSnapshot: Record<string, boolean> = {};
  // the directory-Project and Scratch Places the last built dashboard listed, by id
  private listedPlaces = new Map<string, Place>();
  private worktreesRefreshedAt = 0;
  private worktreesRefreshInFlight?: Promise<Worktree[]>;
  // bumped by invalidateWorktrees(); a scan that began under an older epoch read stale pins
  private worktreesEpoch = 0;
  private worktreesInFlightEpoch = -1;
  private worktreeInventory?: WorktreeInventory;
  private worktreeInventoryRevision = 0;
  private readonly worktreeInventoryListeners = new Set<(event: WorktreeInventoryEvent) => void>();
  // `spread` scales the entry's lifetime by 0.8–1.2, so checkouts read in the same poll do not
  // all expire in the same later one and re-read as one burst
  private readonly gitMetadata = new Map<string, { refreshedAt: number; value: GitMeta; busy: boolean; spread: number }>();
  private readonly gitMetadataInFlight = new Map<string, Promise<GitMeta>>();
  // cache canonical roots by raw pane cwd so symlink changes expire too
  private readonly workspaceRoots = new Map<string, RootLookup>();
  // expire PR comparisons with their metadata snapshot, including checkout invalidation
  private readonly gitPrComparisons = new WeakMap<GitMeta, Map<string, Promise<GitComparisonSummary | undefined>>>();
  // a workspace's common git dir (null = none), cached so a persistent Scratch pane does not
  // re-spawn `git rev-parse` on every poll; invalidateWorktrees() clears it
  private readonly commonDirCache = new Map<string, string | null>();
  // the structured Agents (ADR 0015), recorded at their Places rather than found in panes
  private structuredAgents: () => Promise<readonly Agent[]> = async () => [];
  // a structured Agent's final message, which its Transport holds
  private structuredAnswer: (agentId: string) => Promise<string | undefined> = async () => undefined;
  // distinguish a current structured response from any historical assistant message
  private structuredHasResponse: (agentId: string, conversationId: string | undefined) => boolean = () => false;
  // precompute completed responses independently of browser visibility
  private replySuggestions?: ReplySuggestionService;
  private static readonly refreshCacheMs = 2_000;
  private static readonly gitMetadataCacheMs = 30_000;
  private static readonly closedGitMetadataCacheMs = 10 * 60_000;
  // take only the GitHub reads discovery needs
  constructor(private readonly finder: SocketFinder = new ProcSocketFinder(), private readonly tmux = new TmuxAdapter(), private readonly processes: ProcessInspector = new ProcInspector(), private readonly github: BranchLookup = new GithubService(), private readonly adapters: AdapterConfigs = {}, private readonly configuredProjects: readonly Project[] = [], private readonly pinStore?: Pick<WorktreeLaunchStore, 'pins'> & Partial<Pick<WorktreeLaunchStore, 'keys' | 'labels' | 'issues'>>, private readonly listWorktreesImpl: (path: string) => Promise<WorktreeEntry[] | undefined> = listWorktrees, private readonly scratchDirectory?: string, private readonly launchHome?: string | null) {}
  // opt into writer-bound identity discovery without changing reported session semantics
  enableScreensaverPreviews(): void { this.screensaverPreviews = true; }
  // list the structured Agents on the dashboard beside the panes' Agents, fresh on every change
  useStructuredAgents(source: { agents(): Promise<readonly Agent[]>; onChange(listener: () => void): void; turns: { latestAnswer(agentId: string): Promise<string | undefined> }; hasMessageResponse(agentId: string, conversationId: string | undefined): boolean }): void {
    this.structuredAgents = () => source.agents();
    this.structuredAnswer = agentId => source.turns.latestAnswer(agentId);
    // read the current conversation head independently of question presentation
    this.structuredHasResponse = (agentId, conversationId) => source.hasMessageResponse(agentId, conversationId);
    source.onChange(() => { this.dashboardSnapshot = undefined; this.replySuggestions?.refresh(); });
  }
  // attach response precomputation and source invalidation
  useReplySuggestions(source: ReplySuggestionService): void { this.replySuggestions = source; this.dashboardSnapshot = undefined; }
  // every Project the console knows right now; the list may change between calls, so callers
  // read it each time rather than keeping it
  projectsNow(): readonly Project[] { return this.projectList ?? this.configuredProjects; }
  // every configured Place over this Worktree set: the Worktrees, the directory Projects and the Scratch folder
  private async places(worktrees: readonly Worktree[]): Promise<Place[]> {
    this.scratchHomeValue ??= scratchHome(this.scratchDirectory, this.configuredProjects, this.launchHome);
    return configuredPlaces(worktrees, this.projectsNow(), await this.scratchHomeValue);
  }
  // the Place a discovered agent belongs to: its session's; a modal update advisor is never placed
  private placeOf(agent: Agent, places: readonly Place[], sessionMarks = this.sessionMarks): Place | undefined {
    if (agent.pane === undefined) return agent.placeId === undefined ? undefined : markedPlace(places, agent.placeId);
    const mark = sessionMarks.get(agent.pane.sessionId);
    return isUpdateAdvisorLabel(agent.displayLabel) || mark === undefined ? undefined : markedPlace(places, mark);
  }
  // Claim each unmarked session the last scan saw, once: a session the console did not create
  // (one running before marks, or the operator's own with an agent started by hand) is marked
  // with the nearest Place of its Agent, else its Console shell, else a console-managed pane.
  // A git checkout in no configured Place, or below the configured Scratch folder, is marked
  // with its own Worktree instead: its implicit Project's (ADR 0014).
  // It is never re-derived, so a shell that later `cd`s elsewhere stays in the Workspace. A
  // session with none of these (the operator's own shells, `rac-stack-*` runs) stays unmarked.
  // Only the dashboard claims, over its settled Worktree set: a claim against a Worktree list
  // not yet scanned would mark a Worktree's session as Scratch for good. Answers whether a claim
  // named a Worktree that set does not list yet, which the caller re-scans for.
  private async claimSessions(agents: readonly Agent[], places: readonly Place[]): Promise<boolean> {
    let unlisted = false;
    // join physical panes by socket and pane id, not by durable agent generation
    const agentHomes = new Map(agents.flatMap(agent => agent.pane === undefined || isUpdateAdvisorLabel(agent.displayLabel) ? []
      : [[`${agent.pane.socketFingerprint}:${agent.pane.paneId}`, agent.home] as const]));
    await Promise.all([...this.unmarkedSessions].map(async ([key, sessionPanes]) => {
      const agentHome = sessionPanes.map(pane => agentHomes.get(`${pane.socket.fingerprint}:${pane.paneId}`)).find(home => home !== undefined);
      const claimant = sessionPanes.find(pane => pane.role === 'shell') ?? sessionPanes.find(pane => pane.consoleManaged === true);
      const root = agentHome ?? (claimant === undefined ? undefined : await this.cachedWorkspaceRoot(claimant.path));
      if (root === undefined) return;
      const placeId = await this.rootPlaceId(root, places, false);
      if (projectIdOf(placeId) !== scratchProjectId && !places.some(place => place.id === placeId)) unlisted = true;
      const { socket, sessionId } = sessionPanes[0]!;
      // the claim holds until the next scan even if the write fails; that scan claims again
      await this.tmux.markSessionPlace(socket, sessionId, placeId).catch(() => false);
      this.sessionMarks.set(key, placeId);
      this.unmarkedSessions.delete(key);
    }));
    return unlisted;
  }
  // The Place id a root (git toplevel, else the folder) belongs to, the one rule claims and Open
  // folder share: the nearest configured Place holding it, except that a root in none, or below
  // the configured Scratch folder, is the Worktree of its git checkout (ADR 0014). A root that is
  // no checkout joins that Scratch folder for a claim, but is its own Place when `ownFolder`.
  private async rootPlaceId(root: string, places: readonly Place[], ownFolder: boolean): Promise<string> {
    const nearest = placeForRoot(places, root);
    if (nearest.adhoc !== true && (nearest.kind !== 'scratch' || nearest.home === root)) return nearest.id;
    return await this.checkoutWorktreeId(root) ?? (ownFolder ? worktreeWireId(scratchProjectId, root) : nearest.id);
  }
  // The Place a folder opens as (Open folder): the Place of its root by the claim rule, over a
  // fresh scan so a checkout added since the last one is a Place of its own, except that a folder
  // that is no git checkout is its own Scratch Place even below the configured Scratch folder. A
  // Worktree is returned once the published snapshot, which a launch reads, lists it; one no scan
  // listed before names its implicit Project for the rest of this run. Undefined when none does.
  async openFolder(folder: string): Promise<Place | undefined> {
    const toplevel = await this.cachedWorkspaceRoot(folder);
    // git can name a toplevel the folder is not in (`core.worktree`); the folder itself opens then
    const root = folder === toplevel || folder.startsWith(`${toplevel}/`) ? toplevel : folder;
    const places = await this.places(await this.worktrees(true));
    const placeId = await this.rootPlaceId(root, places, true);
    const listed = places.find(place => place.id === placeId);
    if (listed !== undefined && listed.kind !== 'worktree') return listed;
    if (projectIdOf(placeId) === scratchProjectId) return adhocScratchPlace(root);
    if (listed === undefined) this.openedWorktreeIds.add(placeId);
    for (let attempt = 0; ; attempt += 1) {
      const worktree = this.worktreesNow().find(candidate => candidate.id === placeId);
      if (worktree !== undefined) return worktreePlace(worktree);
      if (attempt === 2) break;
      await this.worktrees(true);
    }
    this.openedWorktreeIds.delete(placeId);
    return undefined;
  }
  // The Worktree id of a git checkout root no configured Place holds: the Worktree of the
  // configured Project managing its repository (one created since the last scan), else of its
  // implicit Project. Undefined when the root is no checkout git lists, such as a `.git` folder.
  private async checkoutWorktreeId(root: string): Promise<string | undefined> {
    const project = await implicitProject(root);
    if (project === undefined) return undefined;
    const entries = await this.listWorktreesImpl(root);
    const listed = await Promise.all((entries ?? []).filter(entry => !entry.bare).map(entry => realpath(entry.path).catch(() => entry.path)));
    if (!listed.includes(root)) return undefined;
    const configured = this.configuredProjects.find(candidate => candidate.available && candidate.identity === project.identity);
    return worktreeWireId((configured ?? project).id, root);
  }
  // The implicit Projects these Place ids name (ADR 0014): `<id>:<path>` whose id no configured
  // Project has, whose path is a git checkout deriving that same id, and whose repository no
  // configured Project manages. Rebuilt on every Worktree scan, so a Project that no session mark
  // or pin names any more drops out, taking its Worktrees with it.
  private async resolveImplicitProjects(placeIds: Iterable<string>): Promise<readonly Project[] | undefined> {
    const configuredIds = new Set(this.configuredProjects.map(project => project.id));
    const configuredIdentities = new Set(this.configuredProjects.filter(project => project.available).map(project => project.identity));
    const found = new Map<string, Project>();
    for (const placeId of new Set(placeIds)) {
      const id = projectIdOf(placeId);
      const path = worktreePathOf(placeId);
      if (path === undefined || id === scratchProjectId || configuredIds.has(id) || found.has(id)) continue;
      const project = await implicitProject(path);
      if (project?.id === id && !configuredIdentities.has(project.identity)) found.set(id, project);
    }
    return found.size === 0 ? undefined : [...this.configuredProjects, ...found.values()];
  }
  // reuse socket discovery across adjacent requests
  private async sockets(force = false, separate = false): Promise<SocketRef[]> {
    // serve the recent socket snapshot
    if (!force && !separate && Date.now() - this.socketsRefreshedAt < DiscoveryService.refreshCacheMs) return this.socketSnapshot;
    // a launch census cannot inherit sockets gathered for an earlier scan
    while (separate && this.socketRefreshInFlight !== undefined) await this.socketRefreshInFlight.catch(() => undefined);
    // coalesce concurrent socket scans
    if (this.socketRefreshInFlight !== undefined) return this.socketRefreshInFlight;
    const refresh = this.finder.find().then(sockets => {
      this.socketSnapshot = sockets;
      this.socketsRefreshedAt = Date.now();
      return sockets;
    }).finally(() => {
      // release only the active scan
      if (this.socketRefreshInFlight === refresh) this.socketRefreshInFlight = undefined;
    });
    this.socketRefreshInFlight = refresh;
    return refresh;
  }
  // read agent state, optionally bypassing cache or forcing a separate scan
  async refresh(force = false, fresh = false, separate: boolean | 'dashboard' = false): Promise<Agent[]> {
    // finish any older pane inventory before taking a launch census with new sockets
    while (separate && this.refreshInFlight !== undefined) await this.refreshInFlight.catch(() => undefined);
    // finish older scans before a forced or post-checkout read
    if (this.refreshInFlight && (force || this.refreshEpoch !== this.worktreesEpoch)) await this.refreshInFlight;
    // reuse only ordinary fresh snapshots
    if (!force && !fresh && !separate && this.snapshotEpoch === this.worktreesEpoch && Date.now() - this.refreshedAt < DiscoveryService.refreshCacheMs) return this.snapshot;
    // coalesce matching live scans
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshEpoch = this.worktreesEpoch;
    this.refreshInFlight = this.discover(force, separate).finally(() => { this.refreshInFlight = undefined; });
    return this.refreshInFlight;
  }

  // only a complete discovery of the exact socket can prove a pane is absent from RAC
  get tmuxDiscoverySockets(): ReadonlySet<string> | undefined {
    return this.tmuxOutageSince === undefined ? new Set(this.socketSnapshot.map(socket => socket.fingerprint)) : undefined;
  }

  // expose physical absence separately from optional agent process recognition
  notificationPhysicalPaneCensus(dashboard: Dashboard): Omit<NotificationDashboardEvidence, 'generation'> | undefined {
    const evidence = this.notificationDashboardEvidence.get(dashboard);
    // a newer scan invalidates old absence proof instead of mixing two observations
    return evidence === undefined || evidence.generation !== this.generation || evidence.observation !== this.notificationObservation ? undefined
      : { panes: new Set(evidence.panes), sockets: new Set(evidence.sockets), endedSockets: new Set(evidence.endedSockets), observation: evidence.observation };
  }
  // share root resolution across panes without retaining stale checkout identities
  private cachedWorkspaceRoot(path: string): Promise<string> {
    const now = Date.now();
    const cached = this.workspaceRoots.get(path);
    // pending and settled lookups share the same promise
    if (cached !== undefined && cached.expiresAt > now) return cached.value;
    // discard expired paths when a pane visits a new or expired directory
    for (const [key, entry] of this.workspaceRoots) {
      // pending commands remain coalesced until they settle
      if (entry.expiresAt <= now) this.workspaceRoots.delete(key);
    }
    const entry: RootLookup = {
      expiresAt: Infinity,
      // the cache window starts when canonicalization and git finish
      value: workspaceRoot(path).then(root => {
        entry.expiresAt = Date.now() + DiscoveryService.gitMetadataCacheMs;
        return root;
      }).catch(error => {
        // a failed old generation must not delete a newer lookup
        if (this.workspaceRoots.get(path) === entry) this.workspaceRoots.delete(path);
        throw error;
      })
    };
    this.workspaceRoots.set(path, entry);
    return entry.value;
  }
  // discover agents while reusing sockets unless the caller forces discovery
  private async discover(force = false, separate: boolean | 'dashboard' = false): Promise<Agent[]> {
    const epoch = this.worktreesEpoch;
    // lifecycle-sensitive reads still revalidate roots, once per forced scan
    if (force) this.workspaceRoots.clear();
    const sockets = await this.sockets(force, separate !== false);
    // dashboard command connections follow the discovered socket inventory
    this.tmux.retainSockets?.(sockets);
    const listings = await Promise.all(sockets.map(async socket => ({
      socket,
      // legacy injected readers only model complete listings
      inventory: this.tmux.listPaneInventory === undefined
        ? { status: 'available' as const, panes: await this.tmux.listPanes(socket) }
        : await this.tmux.listPaneInventory(socket, separate === 'dashboard' ? 'wait' : separate)
    })));
    const health = this.tmux.socketHealthNow?.();
    const unavailable = new Set<string>();
    // completeness belongs to this read, not a previous or concurrent health record
    for (const { socket, inventory } of listings) {
      if (inventory.status === 'unavailable') unavailable.add(socket.fingerprint);
    }
    // incomplete listings cannot publish targets, even when some rows parsed successfully
    const panes = listings.flatMap(({ socket, inventory }) => inventory.status === 'available' ? inventory.panes.filter(pane => pane.dead !== true).map(pane => ({ ...pane, socket })) : []);
    // only a successful read of the same socket can prove physical pane absence
    const notificationSockets = new Set(listings.filter(({ inventory }) => inventory.status === 'available').map(({ socket }) => socket.fingerprint));
    const notificationPanes = new Set(panes.map(pane => JSON.stringify([pane.socket.fingerprint, pane.paneId])));
    const panePids = new Map<string, number>();
    const restartPanes = new Map<string, Pane>();
    const agentPids = new Map<string, number>();
    const paneCwds = new Map<string, string>();
    const paneReported = new Map<string, AttentionState>();
    const paneQuestionPayloads = new Map<string, string>();
    const paneConversationProcessProofs = new Map<string, string>();
    const replyCandidates = new Map<string, Omit<TmuxReplySuggestionTarget, 'generation'>>();
    const places = await this.places(this.worktreeSnapshot);
    // a holder's pane runs a structured Agent's process, never a recognised Agent's
    const discovered: Agent[] = (await Promise.all(panes.filter(pane => pane.role !== holderPaneRole && !paneExcluded(pane)).map(async (pane): Promise<Agent | undefined> => {
      // ordinary polling revalidates established lineages; lifecycle scans walk afresh
      const recognized = await this.processes.recognizeAgent(pane.pid, { reusePositive: !force });
      if (recognized === undefined) {
        // a pane whose agent is gone must not keep a stale report; nothing else clears it. A
        // worker's `@rac_spawned_by` goes with it, but never starts the clearing: it is set before
        // the agent's process is recognised
        if (pane.reportedAttention !== undefined || pane.reportedSession !== undefined || pane.reportedSessionProcesses !== undefined
          || pane.reportedSandboxed !== undefined || pane.reportedQuestion !== undefined) void this.tmux.unsetReportedState(pane.socket, pane.paneId).catch(() => {});
        return undefined;
      }
      const home = await this.cachedWorkspaceRoot(pane.path);
      // preserve regular codex launch scopes and gate restarted scopes on the exact pane birth
      const ordinaryCodexPane = codexFamily(recognized.kind) && pane.reviewRun === undefined && !isUpdateAdvisorLabel(pane.displayLabel);
      const generation = pane.consoleManaged === true ? pane.terminalGeneration : undefined;
      const restartBirth = pane.restartRelease === undefined || generation === undefined ? undefined : await terminalProcessBirth(pane.pid);
      const exactRestart = generation !== undefined && restartBirth !== undefined && pane.restartRelease === terminalRestartRelease(generation, restartBirth);
      // inherited release metadata cannot give a respawn the previous queue scope
      const id = exactRestart ? restartTerminalAgentId(pane.socket.fingerprint, pane.paneId, generation, restartBirth)
        : terminalAgentId(pane.socket.fingerprint, pane.paneId, ordinaryCodexPane && pane.restartRelease === undefined ? generation : undefined);
      panePids.set(id, pane.pid);
      restartPanes.set(id, pane);
      agentPids.set(id, recognized.pid);
      paneCwds.set(id, pane.path);
      const reported = parseReportedAttention(pane.reportedAttention);
      if (reported !== undefined) paneReported.set(id, reported);
      if (pane.reportedQuestion !== undefined && pane.reportedQuestion.length > 0) paneQuestionPayloads.set(id, pane.reportedQuestion);
      const attention = resolveAttention({ kind: recognized.kind, title: pane.title, reported, hasQuestion: false });
      const conversationId = pane.reportedSession !== undefined && pane.reportedSession.length > 0 ? pane.reportedSession : undefined;
      // codex-family panes launched outside RAC may not have installed hooks
      const previewConversationId = this.screensaverPreviews && conversationId === undefined && recognized.startTime !== undefined && codexFamily(recognized.kind)
        ? await codexWriterConversationId(recognized.pid).catch(() => undefined) : undefined;
      const proofSeparator = pane.reportedSessionProcesses?.indexOf('|') ?? -1;
      const proofSession = proofSeparator < 0 ? undefined : pane.reportedSessionProcesses?.slice(0, proofSeparator);
      const proofProcesses = proofSeparator < 0 ? undefined : pane.reportedSessionProcesses?.slice(proofSeparator + 1);
      const reporterProcesses = proofProcesses !== undefined && /^\d+:\d+(?:,\d+:\d+){0,11}$/u.test(proofProcesses) ? proofProcesses.split(',') : [];
      const conversationProof = proofSession === conversationId && recognized.startTime !== undefined
        && reporterProcesses.includes(`${recognized.pid}:${recognized.startTime}`) ? pane.reportedSessionProcesses : undefined;
      // accept only a hook report bound to this session and exact native lifetime
      if (conversationProof !== undefined) {
        paneConversationProcessProofs.set(id, conversationProof);
      }
      const agentPane: AgentPane = { paneId: pane.paneId, sessionId: `${pane.socket.fingerprint}:${pane.sessionId}`, socketFingerprint: pane.socket.fingerprint, ...(pane.paneMode === undefined ? {} : { paneMode: pane.paneMode }) };
      // expose only an opaque match hint when discovery proved one exact process lifetime
      const processKey = recognized.startTime === undefined ? {} : {
        recoveryProcessKey: recoveryProcessKey(recognized.kind, recognized.pid, recognized.startTime),
        [notificationOwner]: { key: createHash('sha256').update(JSON.stringify([recognized.kind, recognized.pid, recognized.startTime])).digest('base64url') }
      };
      // only the deliberately launched lifetime can restore managed terminal input
      const terminal = ordinaryCodexPane && (pane.restartRelease === undefined || exactRestart) ? await this.paneTerminalReceipt(pane, recognized) : undefined;
      const manualInputOnly = ordinaryCodexPane && terminal === undefined;
      const agent: Agent = { id, home, title: pane.title, kind: recognized.kind, attention, ...processKey, ...(pane.reportedSandboxed === '1' ? { sandboxed: true } : {}), ...(conversationId === undefined ? {} : { conversationId }), ...(previewConversationId === undefined ? {} : { previewConversationId }), ...(pane.displayLabel === undefined ? {} : { displayLabel: pane.displayLabel }), ...(pane.reviewRun === undefined ? {} : { reviewRun: pane.reviewRun }), ...(pane.spawnedBy === undefined ? {} : { spawnedBy: pane.spawnedBy }), transport: 'tmux', panel: agentPanel('tmux'), pane: agentPane, ...(manualInputOnly ? { manualInputOnly: true as const } : {}) };
      // reply inference requires a closed native kind and a proven process lifetime
      if ((recognized.kind === 'codex' || recognized.kind === 'omx' || recognized.kind === 'claude') && recognized.startTime !== undefined) {
        replyCandidates.set(id, {
          id,
          kind: recognized.kind,
          attention,
          panePid: pane.pid,
          cwd: pane.path,
          ...(conversationId === undefined ? {} : { conversationId }),
          ...(previewConversationId === undefined ? {} : { previewConversationId }),
          ...(conversationProof === undefined ? {} : { conversationProof }),
          process: { pid: recognized.pid, startTime: recognized.startTime }
        });
      }
      return agent;
    }))).filter((agent): agent is Agent => agent !== undefined);
    const sessionKey = (pane: Pane) => `${pane.socket.fingerprint}:${pane.sessionId}`;
    this.sessionMarks = new Map();
    this.unmarkedSessions = new Map();
    for (const pane of panes) {
      if (pane.placeMark !== undefined) this.sessionMarks.set(sessionKey(pane), pane.placeMark);
      else if (!pane.sessionName?.startsWith('rac-stack-')) this.unmarkedSessions.set(sessionKey(pane), [...this.unmarkedSessions.get(sessionKey(pane)) ?? [], pane]);
    }
    // the Agent the server acts on keeps `home` as its pane root, the folder it runs in (a
    // teardown, attachments, file links and conversations all act there); only the dashboard
    // publishes its Place's home. The snapshot Place may trail a fresh Worktree scan by one tick,
    // and an Agent in a session not yet claimed has none until the next scan.
    const agents = discovered.map(agent => { const place = this.placeOf(agent, places); return place === undefined ? agent : { ...agent, placeId: place.id }; });
    this.consoleShellSessions = panes.filter(pane => pane.role === 'shell').map(sessionKey);
    this.snapshot = agents;
    this.panePids = panePids;
    this.restartPanes = restartPanes;
    this.agentPids = agentPids;
    this.paneCwds = paneCwds;
    this.paneReported = paneReported;
    this.paneQuestionPayloads = paneQuestionPayloads;
    this.paneConversationProcessProofs = paneConversationProcessProofs;
    // publish completeness with the pane inventory it describes
    this.observeTmuxHealth(sockets, health, unavailable);
    // retain the launch scan's own observations across subsequent refreshes and dashboard claims
    if (separate === true) {
      const outage = this.launchOutage();
      this.launchPaneObservations.set(agents, { sessionMarks: new Map(this.sessionMarks), sockets, reported: paneReported, questionPayloads: paneQuestionPayloads, ...(outage === undefined ? {} : { outage }) });
    }
    this.publishReplyTargets(replyCandidates);
    // retain the scan binding even when a newer census replaces global targets
    this.replyTargetGenerations.set(agents, new Map([...this.replyTargets].map(([id, target]) => [id, target.generation])));
    // discard removed panes so late transcript reads cannot restore their state
    for (const id of this.messageStates.keys()) {
      // detach absent panes from both cached and in-flight reads
      if (!panePids.has(id)) this.invalidateMessageQuestion(id);
    }
    this.refreshedAt = Date.now();
    this.snapshotEpoch = epoch;
    this.generation++;
    // retain physical completeness with this exact recognized-agent snapshot
    this.notificationScanEvidence.set(agents, { panes: notificationPanes, sockets: notificationSockets, endedSockets: this.finder.notificationEndedSockets?.(sockets) ?? new Set(), generation: this.generation });
    return agents;
  }

  // retain one honest aggregate outage without treating an expected empty inventory as degraded
  private observeTmuxHealth(sockets: readonly SocketRef[], health: ReturnType<TmuxAdapter['socketHealthNow']> | undefined, unavailable: ReadonlySet<string>): void {
    this.unavailableSocketFingerprints = new Set(unavailable);
    // the earliest current socket failure anchors this degraded period
    if (unavailable.size > 0) {
      const started = sockets.flatMap(socket => {
        const observed = health?.get(socket.path);
        return observed?.fingerprint === socket.fingerprint && observed.status === 'unavailable' ? [observed.since] : [];
      });
      this.tmuxOutageSince ??= started.length === 0 ? Date.now() : Math.min(...started);
      return;
    }
    const allObservedHealthy = health === undefined || sockets.every(socket => {
      const observed = health.get(socket.path);
      return observed?.fingerprint === socket.fingerprint && observed.status === 'healthy';
    });
    // a complete nonempty inventory proves recovery; no sockets is a valid idle state
    if (sockets.length > 0 && allObservedHealthy) this.lastTmuxHealthyAt = Date.now();
    this.tmuxOutageSince = undefined;
  }
  // resolve known panes without blocking on dashboard enrichment
  async target(id: string, force = false): Promise<DiscoveredTmuxTarget | undefined> {
    // refresh launch-sensitive pane state on demand
    if (force) await this.refresh(true);
    // discover only targets absent from the runtime snapshot
    if (!this.snapshot.some(candidate => candidate.id === id)) await this.refresh(true);
    return await this.snapshotTarget(id);
  }
  // resolve a pane from the current snapshot only, for callers that must not wait on a scan
  async snapshotTarget(id: string): Promise<DiscoveredTmuxTarget | undefined> {
    const agent = this.snapshot.find((candidate): candidate is TmuxAgent => candidate.id === id && candidate.pane !== undefined);
    if (agent === undefined) return undefined;
    // retain the generation marker alongside the exact atomic agent snapshot even when its receipt failed
    const pane = this.restartPanes.get(id);
    const physicalId = terminalAgentId(agent.pane.socketFingerprint, agent.pane.paneId);
    const terminalGeneration = !codexFamily(agent.kind) || id === physicalId ? undefined : pane?.terminalGeneration;
    const terminalInput = terminalGeneration === undefined || agent.manualInputOnly === true ? undefined : parseTerminalReceipt(pane?.terminalInputReceipt);
    const socket = (await this.sockets()).find(candidate => candidate.fingerprint === agent.pane.socketFingerprint);
    return socket === undefined ? undefined : { agent, socket, ...(terminalGeneration === undefined ? {} : { terminalGeneration }),
      ...(terminalInput === undefined ? {} : { terminalInput }) };
  }

  // accepted lifetime evidence remains valid even while a tool temporarily owns the foreground
  private async paneTerminalReceipt(pane: Pane, leader: { kind: AgentKind; pid: number; startTime?: string }): Promise<TerminalInputReceipt | undefined> {
    const receipt = parseTerminalReceipt(pane.terminalInputReceipt);
    // an old pane, copied receipt or replaced launcher must not inherit managed input
    if (receipt === undefined || pane.consoleManaged !== true || receipt.generation !== pane.terminalGeneration || receipt.socket !== pane.socket.fingerprint || receipt.pane !== pane.paneId
      || receipt.panePid !== pane.pid || receipt.kind !== leader.kind || receipt.leader.pid !== leader.pid || receipt.leader.startTime !== leader.startTime) return undefined;
    const [server, recipient] = await Promise.all([terminalProcessBirth(receipt.server.pid), terminalProcessBirth(receipt.recipient.pid)]);
    return server?.startTime === receipt.server.startTime && recipient?.startTime === receipt.recipient.startTime ? receipt : undefined;
  }

  // prove the original launch and its exact foreground recipient at the mutation boundary
  async terminalInputCurrent(socket: SocketRef, expected: TerminalInputReceipt): Promise<boolean> {
    // refuse another server before querying its pane
    if (socket.fingerprint !== expected.socket) return false;
    const pane = await this.tmux.terminalPane(socket, expected.pane);
    // require the same durable policy and exact live coordinates
    if (pane?.receipt === undefined || pane.generation !== expected.generation || pane.panePid !== expected.panePid || pane.serverPid !== expected.server.pid || !terminalReceiptMatches(pane.receipt, expected)) return false;
    const [server, leader] = await Promise.all([terminalProcessBirth(pane.serverPid), this.processes.recognizeAgent(pane.panePid)]);
    // verify the matching launch lifetime before resolving its foreground recipient
    if (server?.startTime !== expected.server.startTime || leader?.kind !== expected.kind || leader.pid !== expected.leader.pid || leader.startTime !== expected.leader.startTime) return false;
    const recipient = await this.processes.recognizeAgent(pane.panePid, { foregroundNative: 'codex', inputAncestor: leader.pid });
    return recipient?.kind === 'codex' && recipient.pid === expected.recipient.pid && recipient.startTime === expected.recipient.startTime;
  }

  // resolve a stream's actual pane without yielding to another inventory publication
  snapshotPaneAgent(socketFingerprint: string, paneId: string): TmuxAgent | undefined {
    return this.snapshot.find((candidate): candidate is TmuxAgent => candidate.stale !== true
      && candidate.pane?.socketFingerprint === socketFingerprint && candidate.pane.paneId === paneId);
  }

  // the OS pid backing one discovered pane, for the Adapter's rollout reads
  paneProcessId(id: string): number | undefined {
    return this.panePids.get(id);
  }

  // read the pane facts alongside the last refreshed agent target
  restartPane(id: string): Pane | undefined {
    return this.restartPanes.get(id);
  }

  // expose the recognized native descendant rather than its persistent pane shell
  agentProcessId(id: string): number | undefined {
    return this.agentPids.get(id);
  }

  // expose the last published lifetime and attention without starting another scan
  submissionSnapshot(id: string): Pick<Agent, 'recoveryProcessKey' | 'attention'> | undefined {
    return this.snapshot.find(agent => agent.id === id);
  }

  // prove the terminal recipient's live lifetime, not only the omx wrapper
  async submissionRecipient(agentId: string, kind: AgentKind, pid: number): Promise<string | undefined> {
    // only Codex-family adapters observe and recover native drafts
    if (!codexFamily(kind)) return undefined;
    const panePid = this.paneProcessId(agentId);
    // examine the whole pane, not only the recognized launcher and its descendants
    if (panePid === undefined || this.agentProcessId(agentId) !== pid) return undefined;
    const process = await this.processes.recognizeAgent(panePid, { foregroundNative: 'codex', inputAncestor: pid });
    // dashboard-only recognition cannot prove an input recipient
    return process?.kind === 'codex' && process.startTime !== undefined ? recoveryProcessKey('codex', process.pid, process.startTime) : undefined;
  }

  // preserve target generations across identical scans and advance every observed replacement
  private publishReplyTargets(candidates: ReadonlyMap<string, Omit<TmuxReplySuggestionTarget, 'generation'>>): void {
    const published = new Map<string, TmuxReplySuggestionTarget>();
    // compare only concrete target fields, never discovery's scan generation
    for (const [id, candidate] of candidates) {
      const previous = this.replyTargets.get(id);
      const previousKey = previous === undefined ? undefined : this.replyTargetKey(previous);
      const candidateKey = this.replyTargetKey(candidate);
      const generation = previousKey === candidateKey ? previous!.generation : ++this.replyTargetCounter;
      published.set(id, { ...candidate, process: { ...candidate.process }, generation });
    }
    // observed replacements and departures immediately retire their draft keys
    for (const [id, previous] of this.replyTargets) {
      // unchanged target generations preserve their one cached attempt
      if (published.get(id)?.generation !== previous.generation) this.replySuggestions?.invalidate(id);
    }
    this.replyTargets = published;
  }

  // identify one target without object-identity or ordinary-scan churn
  private replyTargetKey(target: Omit<TmuxReplySuggestionTarget, 'generation'> | TmuxReplySuggestionTarget): string {
    return JSON.stringify([target.id, target.kind, target.attention, target.panePid, target.cwd, target.conversationId, target.previewConversationId, target.conversationProof, target.process.pid, target.process.startTime]);
  }

  // return a defensive copy from the last atomic pane scan
  replySuggestionTarget(id: string): TmuxReplySuggestionTarget | undefined {
    const target = this.replyTargets.get(id);
    return target === undefined ? undefined : { ...target, process: { ...target.process } };
  }

  // require one conversation source owned by the exact native process generation
  async previewConversationOwned(expected: TmuxReplySuggestionTarget): Promise<boolean> {
    const before = this.replyTargets.get(expected.id);
    const conversationId = expected.conversationId ?? expected.previewConversationId;
    // reject retired or mixed atomic targets before native source discovery
    if (before === undefined || conversationId === undefined || before.generation !== expected.generation
      || this.replyTargetKey(before) !== this.replyTargetKey(expected)) return false;
    if (expected.kind === 'claude') {
      return expected.conversationProof !== undefined && this.paneConversationProcessProofs.get(expected.id) === expected.conversationProof;
    }
    // Codex/OMX ownership requires the exact process's open writer, never cwd fallback
    const owned = await codexProcessOwnsConversation(expected.process.pid, conversationId).catch(() => false);
    const after = this.replyTargets.get(expected.id);
    // a concurrent replacement invalidates even a matching writer result
    return owned && after !== undefined && after.generation === expected.generation
      && this.replyTargetKey(after) === this.replyTargetKey(expected);
  }

  // freshly validate the recognized lifetime without dashboard, target or refresh recursion
  async validateReplySuggestionTarget(expected: TmuxReplySuggestionTarget): Promise<boolean> {
    const before = this.replyTargets.get(expected.id);
    // require the exact published generation before the proc read
    if (before === undefined || before.generation !== expected.generation || this.replyTargetKey(before) !== this.replyTargetKey(expected)) return false;
    const recognized = await this.processes.recognizeAgent(expected.panePid, { reusePositive: false }).catch(() => undefined);
    // require the same native process lifetime and kind
    if (recognized === undefined || recognized.kind !== expected.kind || recognized.pid !== expected.process.pid || recognized.startTime !== expected.process.startTime) return false;
    const after = this.replyTargets.get(expected.id);
    // a concurrent scan replacement invalidates the completed proc proof
    return after !== undefined && after.generation === expected.generation && this.replyTargetKey(after) === this.replyTargetKey(expected);
  }

  // the raw reported Inline question payload one pane carries, for the answer path
  reportedQuestionPayload(id: string): string | undefined {
    return this.paneQuestionPayloads.get(id);
  }

  // the pane's working directory, for the Adapter's privilege-free rollout match —
  // but only when no other discovered pane shares it, so a directory running two
  // agents fails closed to the TUI path rather than risk a sibling's rollout
  paneWorkingDirectory(id: string): string | undefined {
    const path = this.paneCwds.get(id);
    if (path === undefined) return undefined;
    let count = 0;
    for (const value of this.paneCwds.values()) if (value === path && (count += 1) > 1) return undefined;
    return path;
  }

  // the pane's own working directory, for reading a conversation already known by id (Claude
  // keys its transcripts by that folder). A sibling in the same folder is harmless here: the id
  // is exact, so unlike `paneWorkingDirectory` this does not fail closed when a folder is shared.
  paneDirectory(id: string): string | undefined {
    return this.paneCwds.get(id);
  }

  // resolve the selected pane, its Adapter, and the pane facts its conversation lives under
  private async conversationContext(id: string): Promise<{ agent: Agent; adapter: Adapter['conversations'] & {}; pane: { pid: number; cwd?: string } } | undefined> {
    const target = await this.target(id);
    if (target === undefined) return undefined;
    const conversations = adapterFor(target.agent.kind)?.conversations;
    const pid = this.panePids.get(target.agent.id);
    // require exact pane identity and an Adapter that resolves conversations
    if (conversations === undefined || pid === undefined) return undefined;
    // the unique working directory is the discover fallback for a confined service
    const cwd = this.paneWorkingDirectory(target.agent.id);
    return { agent: target.agent, adapter: conversations, pane: { pid, ...(cwd === undefined ? {} : { cwd }) } };
  }

  // the pane's own reported conversation id (`@rac_session`), when the Adapter accepts it
  private reportedConversationId(context: { agent: Agent; adapter: Adapter['conversations'] & {} }): string | undefined {
    const reported = context.agent.conversationId;
    return reported !== undefined && context.adapter.validId(reported) ? reported : undefined;
  }

  // the pane's current top-level conversation id: the reported `@rac_session`, else the Adapter's discovery
  async conversationId(id: string): Promise<string | undefined> {
    const context = await this.conversationContext(id);
    if (context === undefined) return undefined;
    return this.reportedConversationId(context) ?? (await context.adapter.discover?.(context.pane))?.id;
  }

  // a destructive restart requires process-bound history, not the latest history in a directory
  async restartConversationId(id: string): Promise<string | undefined> {
    const target = await this.target(id);
    // reject absent or superseded process identity before reading a pane's proof
    if (target?.agent.recoveryProcessKey === undefined || this.snapshot.find(agent => agent.id === id)?.recoveryProcessKey !== target.agent.recoveryProcessKey) return undefined;
    const { kind, conversationId } = target.agent;
    const proof = this.paneConversationProcessProofs.get(id);
    // accept an adapter-validated report only when discovery tied it to this process
    if (conversationId !== undefined && proof?.startsWith(`${conversationId}|`) && adapterFor(kind)?.conversations?.validId(conversationId) === true) return conversationId;
    const pid = this.agentPids.get(id);
    // native Codex writer evidence works when a pane was started without hooks
    return pid !== undefined && codexFamily(kind) ? await codexWriterConversationId(pid).catch(() => undefined) : undefined;
  }

  // the pane's current Conversation with its name (the id resolved and its store name read)
  async conversation(id: string): Promise<Conversation | undefined> {
    const context = await this.conversationContext(id);
    if (context === undefined) return undefined;
    const reported = this.reportedConversationId(context);
    // a reported id skips the fd-walk; its name is read by id (Codex) or by id and
    // the pane's working directory (Claude, whose transcript is keyed by cwd)
    if (reported !== undefined) {
      const name = await context.adapter.readName?.(reported, this.paneDirectory(context.agent.id));
      return { id: reported, ...(name === undefined ? {} : { title: name }) };
    }
    // the fd-walk fallback takes `discover`'s message-derived title, not the store
    // name — no reported id means no cheap by-id `readName` read
    return await context.adapter.discover?.(context.pane);
  }

  // The Named conversations under these directories across every registered kind that
  // lists, each row tagged with its kind. A per-account read failure contributes no rows for
  // that store rather than failing the whole union — the console only reads the agents'
  // stores, never writes them, so a locked or absent store degrades to "nothing listed".
  async conversations(directories: readonly string[], runtime?: { kind: AgentKind; env: NodeJS.ProcessEnv }): Promise<Array<ConversationSummary & { kind: AgentKind }>> {
    // an empty directory allowlist cannot contribute any conversations
    if (directories.length === 0) return [];
    // retain the mounted default store and every configured launch account without switching credentials
    const homes = this.launchHome === null ? [] : this.launchHome === undefined
      ? [...new Set(this.configuredProjects.map(project => accountHome(this.configuredProjects, project.id)))]
      : [this.launchHome];
    const kinds = new Set<AgentKind>();
    const seen = new Map<ConversationList, Set<string>>();
    const stores: Array<{ kind: AgentKind; list: ConversationList; env: NodeJS.ProcessEnv }> = [];
    // one kind has one store implementation across transports
    for (const adapter of [...adapters, ...structuredAdapters]) {
      // lifecycle preflight reads only the selected runtime's current store
      if (runtime !== undefined && adapter.kind !== runtime.kind) continue;
      const conversations = adapter.conversations;
      const list = conversations?.list;
      // skip unsupported readers and duplicate transport facades
      if (conversations === undefined || list === undefined || kinds.has(adapter.kind)) continue;
      kinds.add(adapter.kind);
      const configured = this.adapters[adapter.kind];
      const environments: NodeJS.ProcessEnv[] = [runtime?.env ?? process.env];
      // browsing includes account overrides even when no launch home is available
      if (runtime === undefined && (configured !== undefined || homes.length > 0)) {
        // keep every known launch account while honoring explicit adapter selectors
        for (const home of [undefined, ...homes]) {
          environments.push(inheritedHomeEnvironment(configured?.env, home));
        }
      }
      const roots = seen.get(list) ?? new Set<string>();
      seen.set(list, roots);
      // shared readers run once per physical account store rather than once globally
      for (const env of environments) {
        const root = conversations.stateDirectory(env);
        const canonical = await realpath(root).catch(() => root);
        // aliases of the same store must not duplicate scans
        if (roots.has(canonical)) continue;
        roots.add(canonical);
        stores.push({ kind: adapter.kind, list, env });
      }
    }
    // isolate missing or unreadable accounts without hiding healthy stores
    const perStore = await Promise.all(stores
      .map(async store => (await store.list(directories, store.env).catch(() => []))
        .map(summary => ({ ...summary, kind: store.kind }))));
    const unique = new Map<string, ConversationSummary & { kind: AgentKind }>();
    // copied histories and shared Codex/OMX stores represent one conversation
    for (const row of perStore.flat()) {
      const key = JSON.stringify([codexFamily(row.kind) ? 'codex' : row.kind, row.id, row.directory]);
      const existing = unique.get(key);
      // prefer the freshest copy without changing stable registry attribution on ties
      if (existing === undefined || row.lastActiveAt > existing.lastActiveAt) unique.set(key, row);
    }
    return [...unique.values()];
  }
  // the Worktrees discovered from every available Project (bare and stale entries
  // excluded), pins folded in, cached with the 30s git-metadata window until a console
  // mutation invalidates it. Ordered config → Main first → Linked by branch (detached last).
  async worktrees(force = false): Promise<Worktree[]> {
    if (!force && Date.now() - this.worktreesRefreshedAt < DiscoveryService.gitMetadataCacheMs) return this.worktreeSnapshot;
    // coalesce only onto an in-flight scan begun since the last invalidation; a forced read
    // (a just-added worktree) or a post-invalidation read (a pin toggle) always scans fresh,
    // so a scan that started under the old pins can never satisfy it
    if (!force && this.worktreesRefreshInFlight !== undefined && this.worktreesInFlightEpoch === this.worktreesEpoch) return this.worktreesRefreshInFlight;
    const epoch = this.worktreesEpoch;
    const refresh = this.discoverWorktrees().then(({ worktrees, stale, pins, projects, complete }) => {
      // publish only when this is still the newest scan and no invalidation raced it, so a
      // stale scan's completion never re-stamps the cache over a fresher pin/worktree set
      if (this.worktreesRefreshInFlight === refresh && this.worktreesEpoch === epoch) {
        this.worktreeSnapshot = worktrees;
        this.staleSnapshot = stale;
        this.pinSnapshot = pins;
        this.projectList = projects;
        this.worktreesRefreshedAt = Date.now();
        this.publishWorktreeInventory(worktrees, projects ?? this.configuredProjects, complete);
      }
      return worktrees;
    }).finally(() => { if (this.worktreesRefreshInFlight === refresh) this.worktreesRefreshInFlight = undefined; });
    this.worktreesRefreshInFlight = refresh;
    this.worktreesInFlightEpoch = epoch;
    return refresh;
  }

  // the last discovered Worktree set, for the synchronous scope resolution the prompt
  // queue and its siblings run while handling a request
  // the current snapshot, replaced wholesale on refresh and never mutated — consumers
  // (the ProjectProxy target map) memoize by array identity, so keep it that way
  worktreesNow(): Worktree[] { return this.worktreeSnapshot; }
  // observe accepted inventories rather than the return value of a refresh
  onWorktreeInventory(listener: (event: WorktreeInventoryEvent) => void): () => void {
    this.worktreeInventoryListeners.add(listener);
    // seed a late subscriber only with the still-authoritative publication
    if (this.worktreeInventory !== undefined) {
      try { listener({ type: 'published', inventory: this.worktreeInventory }); } catch { /* observers cannot fail discovery */ }
    }
    // detach without changing the shared discovery cache
    return () => { this.worktreeInventoryListeners.delete(listener); };
  }

  // emit a private projection only for the scan that was actually published
  private publishWorktreeInventory(worktrees: readonly Worktree[], projects: readonly Project[], complete: ReadonlySet<string>): void {
    const byProject = new Map<string, Array<{ id: string; path: string }>>();
    // project only checkout identity and path
    for (const { id, path, projectId } of worktrees) {
      const group = byProject.get(projectId) ?? [];
      group.push({ id, path });
      byProject.set(projectId, group);
    }
    const inventory: WorktreeInventory = {
      revision: ++this.worktreeInventoryRevision,
      at: this.worktreesRefreshedAt,
      projects: projects.filter(project => { /* directory projects have no git inventory */ return project.mode === 'repository'; }).map(project => {
        // a failed git list leaves the project present but not authoritative
        return { id: project.id, repository: project.identity, complete: complete.has(project.id), worktrees: byProject.get(project.id) ?? [] };
      })
    };
    this.worktreeInventory = inventory;
    this.notifyWorktreeInventory({ type: 'published', inventory });
  }

  // keep optional inventory observers isolated from the core refresh
  private notifyWorktreeInventory(event: WorktreeInventoryEvent): void {
    // one observer cannot prevent another from receiving a publication
    for (const listener of this.worktreeInventoryListeners) {
      try { listener(event); } catch { /* observers cannot fail discovery */ }
    }
  }
  /** The Places whose Workspace session the last scan found. */
  workspacePlaces(): ReadonlySet<string> { return new Set(this.sessionMarks.values()); }

  // drop the Worktree and dashboard caches so the next read re-runs `git worktree list` and
  // rebuilds — called after a console add/remove and after a pin toggle. The epoch bump makes
  // any scan already in flight (which read the old pins) stale, so it cannot re-stamp the cache.
  // also drops checkout roots, origins and git metadata after branch or status changes
  invalidateWorktrees(): void {
    this.worktreesRefreshedAt = 0;
    this.worktreesEpoch += 1;
    this.refreshedAt = 0;
    this.dashboardSnapshot = undefined;
    this.dashboardRefreshInFlight = undefined;
    this.gitMetadata.clear();
    this.gitMetadataInFlight.clear();
    this.workspaceRoots.clear();
    this.commonDirCache.clear();
    this.github.invalidateRepositories();
    this.worktreeInventory = undefined;
    this.notifyWorktreeInventory({ type: 'invalidated' });
  }

  // the branch's pull request as the poll last read it; the dashboard never waits on GitHub, and
  // its reads keep the branch in the poll
  private async pullRequestOf(meta: GitMeta, branch: string | undefined): Promise<PullRequestSummary | undefined> {
    if (!branch) return undefined;
    const repository = await this.github.repositoryAt(meta.workspace);
    return repository === undefined ? undefined : (await this.github.branch(repository, branch, meta.publication?.published ?? false, { includeUpstream: true, remoteHead: meta.publication?.remoteHead })).pullRequest;
  }

  // retain the projects whose git inventory actually succeeded
  private async discoverWorktrees(): Promise<{ worktrees: Worktree[]; stale: Map<string, string[]>; pins: Record<string, boolean>; projects: readonly Project[] | undefined; complete: Set<string> }> {
    const pins = (await this.pinStore?.pins()) ?? {};
    const labels = (await this.pinStore?.labels?.()) ?? {};
    const issues = (await this.pinStore?.issues?.()) ?? {};
    // every stored key, so a worktree key git lists nowhere counts as an orphaned record
    const storeKeys = (await this.pinStore?.keys?.()) ?? [];
    const projects = await this.resolveImplicitProjects([...this.sessionMarks.values(), ...Object.keys(pins).filter(id => pins[id] === true), ...this.openedWorktreeIds]);
    const worktrees: Worktree[] = [];
    const stale = new Map<string, string[]>();
    const complete = new Set<string>();
    for (const project of projects ?? this.configuredProjects) {
      if (!project.available) continue;
      const entries = await this.listWorktreesImpl(project.path);
      if (entries === undefined) continue;
      complete.add(project.id);
      // git lists the Main worktree first; a bare repository lists its bare entry first
      const mainPath = entries[0] !== undefined && !entries[0].bare ? await realpath(entries[0].path).catch(() => entries[0]!.path) : undefined;
      // every path git lists (prunable included), so a record matching a prunable checkout
      // is counted once (as a prunable entry) rather than again as an orphaned record
      const listedPaths = new Set(await Promise.all(entries.filter(entry => !entry.bare).map(entry => realpath(entry.path).catch(() => entry.path))));
      const stalePaths = [...await Promise.all(entries.filter(entry => !entry.bare && entry.prunable).map(entry => realpath(entry.path).catch(() => entry.path)))];
      for (const key of storeKeys) {
        if (projectIdOf(key) !== project.id) continue;
        const recordPath = worktreePathOf(key);
        if (recordPath !== undefined && !listedPaths.has(recordPath)) stalePaths.push(recordPath);
      }
      if (stalePaths.length > 0) stale.set(project.id, stalePaths);
      const usable: Worktree[] = [];
      for (const entry of entries) {
        // a bare entry is never a Worktree; a stale (prunable) one is hidden and kept
        if (entry.bare || entry.prunable) continue;
        const path = await realpath(entry.path).catch(() => entry.path);
        const main = path === mainPath;
        const id = worktreeWireId(project.id, path);
        const sha = entry.head === undefined ? undefined : entry.head.slice(0, 7);
        const leaf = path.split('/').pop() ?? path;
        // a pull request's checkout is named for its folder, since the PR's branch can be any name (or a fork's rac/pr/…)
        const generatedLabel = main ? project.label : /^pr-[1-9]\d*$/u.test(leaf) ? `${project.label} · ${leaf}` : entry.branch !== undefined ? `${project.label} · ${entry.branch}` : `${project.label} · ${sha ?? leaf}`;
        const customLabel = labels[id];
        const label = customLabel ?? generatedLabel;
        // use exact checkout settings without leaking defaults into disabled stacks
        const stack = project.worktreeOverrides?.find(override => override.path === path) ?? project;
        usable.push({
          id, projectId: project.id, label, ...(customLabel === undefined ? {} : { customLabel: true }), ...(issues[id] === undefined ? {} : { issue: issues[id] }), path, identity: path,
          ...(main && project.hostPath !== undefined ? { hostPath: project.hostPath } : {}),
          // an implicit Project's Main worktree starts unpinned, so a repository an agent once ran in keeps no tab
          available: true, pinned: pins[id] ?? (main && project.implicit !== true), main, detached: entry.detached, locked: entry.locked,
          ...(entry.locked && entry.lockedReason !== undefined ? { lockedReason: entry.lockedReason } : {}),
          ...(entry.branch === undefined ? {} : { branch: entry.branch }),
          ...(entry.detached && sha !== undefined ? { sha } : {}),
          ...(stack.commands === undefined ? {} : { commands: stack.commands }),
          ...(project.newTask === undefined ? {} : { newTask: project.newTask }),
          ...(project.defaultBranch === undefined ? {} : { defaultBranch: project.defaultBranch }),
          ...(stack.projectUrl === undefined ? {} : { projectUrl: stack.projectUrl, ...(stack.projectPort === undefined ? {} : { projectPort: stack.projectPort }) })
        });
      }
      // explicit checkout order first, then the existing main/branch/detached defaults
      usable.sort((left, right) => {
        const leftOrder = project.worktreeOrder?.indexOf(left.path) ?? -1;
        const rightOrder = project.worktreeOrder?.indexOf(right.path) ?? -1;
        // unlisted checkouts follow every configured checkout
        if (leftOrder !== rightOrder) return (leftOrder < 0 ? Infinity : leftOrder) - (rightOrder < 0 ? Infinity : rightOrder);
        // keep the main checkout first within the unlisted group
        if (left.main !== right.main) return left.main ? -1 : 1;
        // keep detached checkouts after named branches within the unlisted group
        if (left.detached !== right.detached) return left.detached ? 1 : -1;
        return (left.branch ?? left.sha ?? '').localeCompare(right.branch ?? right.sha ?? '');
      });
      worktrees.push(...usable);
    }
    return { worktrees, stale, pins, projects, complete };
  }

  // read launch readiness without waiting for git, questions or dashboard publication
  async launchAgents(checkQuestionFor?: string): Promise<LaunchCensus> {
    const panes = await this.refresh(false, true, true);
    const observation = this.launchPaneObservations.get(panes)!;
    const discovered = [...panes, ...await this.structuredAgents()];
    const worktrees = await this.worktrees();
    // managed launches already carry a place mark; only full discovery claims other sessions
    const places = await this.places(worktrees);
    // match the same worktree identity used by the dashboard without its enrichment
    const worktreeById = new Map(worktrees.map(worktree => [worktree.id, worktree]));
    // place healthy-source observations even when a different socket is unavailable
    return { ...observation.outage, agents: await Promise.all(discovered.map(async agent => {
      const place = this.placeOf(agent, places, observation.sessionMarks);
      // preserve unplaced agents for label-based launch matching
      if (place === undefined) return agent;
      const worktree = worktreeById.get(place.id);
      const placed = { ...agent, home: place.home, placeId: place.id, ...(worktree === undefined ? {} : { worktreeId: worktree.id, projectId: worktree.projectId }) };
      // check native questions only on the selected terminal that might be closed
      if (agent.id !== checkQuestionFor || agent.pane === undefined) return placed;
      const questionFolder = worktree !== undefined && worktreeMatchesWorkspace(worktree, agent.home) ? worktree.identity : agent.home;
      const reported = observation.reported.get(agent.id);
      const question = await this.agentQuestion(agent, questionFolder, observation);
      return { ...placed, attention: resolveAttention({ kind: agent.kind, title: agent.title, reported, hasQuestion: question !== undefined }) };
    })) };
  }

  // retain last-known rows for occupancy only when this scan could not check their sockets
  private launchOutage(): Pick<Required<LaunchCensus>, 'tmuxOutage' | 'tmuxLastKnownAgents'> | undefined {
    // a complete scan can prove the absence of a prior pane
    if (this.tmuxOutageSince === undefined) return undefined;
    return {
      tmuxOutage: { unavailableSockets: this.unavailableSocketFingerprints.size, since: new Date(this.tmuxOutageSince).toISOString(), ...(this.lastTmuxHealthyAt === undefined ? {} : { lastHealthyAt: new Date(this.lastTmuxHealthyAt).toISOString() }) },
      tmuxLastKnownAgents: [...this.lastKnownTmuxAgents.values()].filter(agent => this.unavailableSocketFingerprints.has(agent.pane.socketFingerprint)).map(agent => ({ ...agent, stale: true }))
    };
  }

  // build or reuse one dashboard view; freshAgents bypasses pane snapshots only. `steps` takes
  // the build's step timings (`discovery.*`) when this call builds
  async dashboard(force = false, freshAgents = false, steps?: Record<string, number>, separate = false): Promise<Dashboard> {
    const cached = this.dashboardSnapshot;
    // bypass cached state for lifecycle checks
    if (!force && !freshAgents && !separate && cached !== undefined && Date.now() - cached.refreshedAt < DiscoveryService.refreshCacheMs) return cached.value;
    // reuse only ordinary dashboard refreshes
    if (!force && !freshAgents && !separate && this.dashboardRefreshInFlight !== undefined) return this.dashboardRefreshInFlight;
    const startedAt = Date.now();
    const observation = ++this.notificationObservation;
    const value = this.buildDashboard(observation, force, freshAgents, steps, separate)
      .then(dashboard => {
        // publish only the newest build without re-aging an older agent snapshot
        if (this.dashboardRefreshInFlight === value) {
          this.dashboardSnapshot = { refreshedAt: startedAt, value: dashboard };
          // refresh healthy sockets during partial outages without losing unavailable rows
          this.rememberTmuxAgents([...dashboard.agents, ...(dashboard.tmuxLastKnownAgents ?? [])]);
        }
        return dashboard;
      })
      .finally(() => {
        if (this.dashboardRefreshInFlight === value) this.dashboardRefreshInFlight = undefined;
      });
    this.dashboardRefreshInFlight = value;
    return value;
  }

  // enrich one discovered dashboard
  // the Inline question one agent is asking: OMX's structured file (`pending`), else
  // the Claude payload it reported on its pane (`reported`), confirmed live against a
  // fresh capture. One capture per dashboard build per agent that holds a payload.
  private async agentQuestion(agent: Agent, workspace: string, observation?: Pick<LaunchPaneObservation, 'questionPayloads' | 'sockets'>): Promise<InlineQuestion | undefined> {
    const questions = adapterFor(agent.kind)?.questions;
    if (questions === undefined || agent.pane === undefined) return undefined;
    const { paneId, socketFingerprint } = agent.pane;
    const pending = await questions.pending?.(workspace, paneId);
    if (pending !== undefined || questions.reported === undefined) return pending;
    const payload = (observation?.questionPayloads ?? this.paneQuestionPayloads).get(agent.id);
    if (payload === undefined) return undefined;
    const socket = (observation?.sockets ?? this.socketSnapshot).find(candidate => candidate.fingerprint === socketFingerprint);
    if (socket === undefined) return undefined;
    const capture = await this.tmux.capture(socket, paneId).catch(() => undefined);
    return capture === undefined ? undefined : questions.reported(payload, capture);
  }

  // accepted prompts and native dialogs supersede cached and in-flight responses
  invalidateMessageQuestion(agentId: string): void {
    const state = this.messageStates.get(agentId);
    // dashboard builds may still hold this mutable observation
    if (state !== undefined) { state.hasQuestion = false; state.hasResponse = false; }
    this.messageStates.delete(agentId);
    this.replySuggestions?.invalidate(agentId);
    this.dashboardSnapshot = undefined;
  }

  // read idle responses independently of browser connections and native answer dialogs
  private agentMessageState(agent: Agent): MessageState {
    const read = adapterFor(agent.kind)?.conversations?.latestMessage;
    const pid = this.panePids.get(agent.id);
    // new work, native dialogs and vanished panes invalidate older message reads
    if (agent.attention !== 'finished' || read === undefined || pid === undefined) {
      this.invalidateMessageQuestion(agent.id);
      return { hasQuestion: false, hasResponse: false };
    }
    // claude has an exact session id; codex's directory fallback must be unshared
    const cwd = agent.kind === 'claude' ? this.paneDirectory(agent.id) : this.paneWorkingDirectory(agent.id);
    const pane = { pid, ...(cwd === undefined ? {} : { cwd }), ...(agent.conversationId === undefined ? {} : { conversationId: agent.conversationId }) };
    const identity = JSON.stringify([agent.kind, agent.recoveryProcessKey ?? this.agentPids.get(agent.id), pane]);
    const previous = this.messageStates.get(agent.id);
    // prevent an older dashboard build from publishing a replaced conversation
    if (previous !== undefined && previous.identity !== identity) this.invalidateMessageQuestion(agent.id);
    const state = previous?.identity === identity ? previous : { identity, hasQuestion: false, hasResponse: false, pending: false, nextReadAt: 0 };
    this.messageStates.set(agent.id, state);
    // bound identity scans across faster pane polls without caching a stale rollout path
    if (!state.pending && Date.now() >= state.nextReadAt) {
      state.pending = true;
      void read(pane).catch(() => undefined).then(message => {
        // ignore replies from removed panes, older conversations or resumed work
        if (this.messageStates.get(agent.id) === state) {
          state.hasQuestion = messageAsksQuestion(message);
          state.hasResponse = Boolean(message?.trim());
          // retire the source only from the current transcript observation
          if (!state.hasResponse) this.replySuggestions?.invalidate(agent.id);
        }
      }).finally(() => {
        state.pending = false;
        state.nextReadAt = Date.now() + DiscoveryService.refreshCacheMs;
      });
    }
    return state;
  }

  // cache the pull request-aware base without slowing live pane scans
  private async gitPrComparisonForBase(meta: GitMeta, branch: string | undefined, pullRequest: PullRequestSummary | undefined, defaultBranch?: string): Promise<GitComparisonSummary | undefined> {
    const baseBranch = pullRequest?.baseBranch;
    // the parent base name does not identify a ref on origin
    if (baseBranch === undefined || pullRequest?.repository !== undefined) return meta.gitPrStatus;
    const preferredBase = baseBranch.startsWith('origin/') || baseBranch.startsWith('refs/') ? baseBranch : `origin/${baseBranch}`;
    const comparisons = this.gitPrComparisons.get(meta) ?? new Map<string, Promise<GitComparisonSummary | undefined>>();
    this.gitPrComparisons.set(meta, comparisons);
    const key = JSON.stringify([branch, preferredBase, defaultBranch]);
    const cached = comparisons.get(key);
    // share both pending and completed comparisons across agents and dashboard polls
    if (cached !== undefined) return cached;
    // resolve the full ladder only inside the shared cache promise
    const value = (async () => {
      const candidates = await prComparisonCandidates(meta.workspace, branch, preferredBase, defaultBranch);
      // reuse a comparison that already resolved the first-priority candidate
      if (meta.gitPrStatus?.base === candidates[0]) return meta.gitPrStatus;
      const untracked = meta.gitStatus?.changes?.filter(change => change.code === '??') ?? [];
      return (await comparisonAgainst(meta.workspace, candidates, untracked))?.comparison;
    })().catch(error => {
      comparisons.delete(key);
      throw error;
    });
    comparisons.set(key, value);
    return value;
  }

  // enrich live agent state with independently cached worktree metadata
  private async buildDashboard(observation: number, force = false, freshAgents = false, steps?: Record<string, number>, separate = false): Promise<Dashboard> {
    const paneAgents = await timed(steps, 'discovery.paneScan', () => this.refresh(force, freshAgents, separate ? 'dashboard' : false));
    const capturedTargets = this.replyTargetGenerations.get(paneAgents);
    const discovered = [...paneAgents, ...await timed(steps, 'discovery.structuredAgents', () => this.structuredAgents())];
    // do not make the recovery screen wait for git, question or place enrichment
    if (this.tmuxOutageSince !== undefined) {
      const previous = this.dashboardSnapshot?.value;
      return this.notificationDashboard({
        generation: this.generation, serverStartedAt: this.serverStartedAt, adapters: adapterCapabilities(this.adapters), agents: discovered,
        projects: previous?.projects ?? [], places: previous?.places ?? [],
        tmuxOutage: {
          unavailableSockets: this.unavailableSocketFingerprints.size,
          since: new Date(this.tmuxOutageSince).toISOString(),
          ...(this.lastTmuxHealthyAt === undefined ? {} : { lastHealthyAt: new Date(this.lastTmuxHealthyAt).toISOString() })
        },
        tmuxLastKnownAgents: [...this.lastKnownTmuxAgents.values()].filter(agent => this.unavailableSocketFingerprints.has(agent.pane.socketFingerprint))
          .map(agent => ({ ...agent, stale: true }))
      }, paneAgents, observation);
    }
    let worktrees = await timed(steps, 'discovery.worktrees', () => this.worktrees(force));
    // a `git worktree add` from a terminal appears within one tick: if a live agent sits
    // in a checkout we do not know yet whose repository is a configured Project, re-scan once
    if (!force && await timed(steps, 'discovery.unknownWorktreeCheck', () => this.hasUnknownProjectWorktree(discovered, worktrees))) worktrees = await timed(steps, 'discovery.worktreeRescan', () => this.worktrees(true));
    // re-place every agent against this (possibly fresher) Worktree set, publishing the
    // console-side Place home; a Worktree's Agents take its git identity as before
    let places = await timed(steps, 'discovery.places', () => this.places(worktrees));
    if (await timed(steps, 'discovery.claimSessions', () => this.claimSessions(discovered, places))) { worktrees = await timed(steps, 'discovery.worktreeRescan', () => this.worktrees(true)); places = await timed(steps, 'discovery.places', () => this.places(worktrees)); }
    const worktreeById = new Map(worktrees.map(worktree => [worktree.id, worktree] as const));
    // the checkout each Agent's git metadata reads: its Worktree, else the one its pane is in
    const homeOf = (agent: Agent) => { const place = this.placeOf(agent, places); return (place === undefined ? undefined : worktreeById.get(place.id))?.identity ?? agent.home; };
    const busyHomes = new Set(discovered.filter(agent => agent.attention === 'working').map(homeOf));
    // a checkout whose Workspace is open (its session has a pane, or an Agent runs there)
    const openPlaces = this.workspacePlaces();
    const openHomes = new Set([...discovered.map(homeOf), ...worktrees.filter(worktree => openPlaces.has(worktree.id)).map(worktree => worktree.identity)]);
    // share git snapshots with the owning project's comparison default
    const metadataFor = (workspace: string, defaultBranch?: string) => {
      const cached = this.gitMetadata.get(workspace);
      const busy = busyHomes.has(workspace);
      // An open Workspace's checkout can change at any moment, from its Agents or its terminals,
      // so its Git state is re-read about every 30 s; a closed one's is kept about 10 minutes.
      // A snapshot read while an Agent was working expires once it stops, so its last edits show.
      const ttl = cached?.busy === true && !busy ? 0 : openHomes.has(workspace) ? DiscoveryService.gitMetadataCacheMs : DiscoveryService.closedGitMetadataCacheMs;
      if (cached !== undefined && Date.now() - cached.refreshedAt < ttl * cached.spread) return Promise.resolve(cached.value);
      const active = this.gitMetadataInFlight.get(workspace);
      // coalesce matching repository scans
      if (active !== undefined) return active;
      const value = gitMeta(workspace, true, defaultBranch).then(meta => {
        // a scan begun before invalidateWorktrees() read the old checkout; do not cache it
        if (this.gitMetadataInFlight.get(workspace) === value) this.gitMetadata.set(workspace, { refreshedAt: Date.now(), value: meta, busy, spread: 0.8 + Math.random() * 0.4 });
        return meta;
      }).finally(() => {
        // release only the matching scan
        if (this.gitMetadataInFlight.get(workspace) === value) this.gitMetadataInFlight.delete(workspace);
      });
      this.gitMetadataInFlight.set(workspace, value);
      // refresh expired metadata without delaying console traffic
      if (cached !== undefined) return Promise.resolve(cached.value);
      return value;
    };
    // the stable tab order follows configured checkout order and discovery defaults
    const orderOf = new Map(worktrees.map((worktree, index) => [worktree.id, index] as const));
    // retain mutable observations until all panes and places finish enrichment
    const messageStates = new Map<string, MessageState>();
    const agents = await timed(steps, 'discovery.agentDetails', () => Promise.all(discovered.map(async (discoveredAgent) => {
      const place = this.placeOf(discoveredAgent, places);
      const agent = place === undefined ? discoveredAgent : { ...discoveredAgent, placeId: place.id, home: place.home };
      const worktree = place === undefined ? undefined : worktreeById.get(place.id);
      const home = homeOf(discoveredAgent);
      // a question file lives where the pane runs, read through the console-side path when that
      // is the Worktree itself
      const questionFolder = worktree !== undefined && worktreeMatchesWorkspace(worktree, discoveredAgent.home) ? worktree.identity : discoveredAgent.home;
      const defaultBranch = worktree?.defaultBranch ?? this.projectsNow().find(project => project.id === place?.projectId)?.defaultBranch;
      const [meta, question] = await Promise.all([
        timed(steps, 'discovery.agent.gitMeta', () => metadataFor(home, defaultBranch)),
        timed(steps, 'discovery.agent.question', () => this.agentQuestion(agent, questionFolder))
      ]);
      // native questions replace prose state without starting another transcript read
      if (question !== undefined) this.invalidateMessageQuestion(agent.id);
      let messageState: MessageState;
      // native questions suppress prose reply suggestions
      if (question !== undefined) messageState = { hasQuestion: false, hasResponse: false };
      // a structured Agent's final message is read directly from its Transport
      else if (agent.transport === 'structured') {
        const answer = agent.attention === 'finished'
          ? await timed(steps, 'discovery.agent.structuredAnswer', () => this.structuredAnswer(agent.id))
          : undefined;
        messageState = { hasQuestion: messageAsksQuestion(answer), hasResponse: false };
      // tmux transcripts retain their existing guarded cache
      } else messageState = this.agentMessageState(agent);
      // retain tmux observations by reference until concurrent transcript reads settle
      messageStates.set(agent.id, messageState);
      const branch = meta.branch ?? agent.branch;
      const pullRequest = await timed(steps, 'discovery.agent.pullRequest', () => this.pullRequestOf(meta, branch));
      const gitPrStatus = await timed(steps, 'discovery.agent.prComparison', () => this.gitPrComparisonForBase(meta, branch, pullRequest, defaultBranch));
      const details = worktree === undefined
        ? { ...agent, branch, ...(gitPrStatus === undefined ? {} : { gitPrStatus }), ...(meta.gitUpstream === undefined ? {} : { gitUpstream: meta.gitUpstream }) }
        : { ...agent, branch, ...(meta.gitStatus === undefined ? {} : { gitStatus: meta.gitStatus }), ...(gitPrStatus === undefined ? {} : { gitPrStatus }), ...(meta.gitUpstream === undefined ? {} : { gitUpstream: meta.gitUpstream }), home: worktree.identity, projectId: worktree.projectId, worktreeId: worktree.id, ...(worktree.newTask === undefined ? {} : { newTaskConfigured: true }), ...(worktree.projectUrl === undefined ? {} : { projectUrl: worktree.projectUrl, projectProxied: worktree.projectPort !== undefined }) };
      // re-resolve now that a pending Inline question is known (precedence: reported → question → inferred → finished)
      // a structured Agent's Transport reports its Attention exactly
      const attention = agent.transport === 'structured' ? agent.attention : resolveAttention({ kind: agent.kind, title: agent.title, reported: this.paneReported.get(agent.id), hasQuestion: question !== undefined });
      return { ...details, attention, ...(pullRequest === undefined ? {} : { pullRequest }), ...(question === undefined ? {} : { question: withQuestionShape(question) }) };
    })));
    // a Worktree with a live agent carries its git metadata on the Agent; an idle one carries
    // it on the Worktree record, as the flat list used to. A modal advisor never claims one.
    const activeAgents = agents.filter(agent => !isUpdateAdvisorLabel(agent.displayLabel));
    const activeWorktreeIds = new Set(activeAgents.flatMap(agent => agent.worktreeId === undefined ? [] : [agent.worktreeId]));
    // every Console shell counts for its session's Place, by the same rule as Agents
    const shellPlaces = this.consoleShellSessions.flatMap(key => { const mark = this.sessionMarks.get(key); return mark === undefined ? [] : markedPlace(places, mark) ?? []; });
    const shellCounts = new Map<string, number>();
    for (const place of shellPlaces) shellCounts.set(place.id, (shellCounts.get(place.id) ?? 0) + 1);
    const worktreeViews = await timed(steps, 'discovery.idleWorktrees', () => Promise.all(worktrees.map(async (worktree): Promise<DashboardWorktree> => {
      // a Worktree carries its Console-shell count whether or not it has a live Agent, so the
      // row shows it and the idle-tab retain rule can keep the tab open (spec, Console shells)
      const consoleShells = shellCounts.get(worktree.id) ?? 0;
      const base: DashboardWorktree = { id: worktree.id, projectId: worktree.projectId, label: worktree.label, ...(worktree.customLabel === true ? { customLabel: true } : {}), path: worktree.path, available: worktree.available, pinned: worktree.pinned, main: worktree.main, detached: worktree.detached, locked: worktree.locked, order: orderOf.get(worktree.id) ?? 0, ...(worktree.branch === undefined ? {} : { branch: worktree.branch }), ...(worktree.sha === undefined ? {} : { sha: worktree.sha }), ...(consoleShells > 0 ? { consoleShells } : {}), ...(worktree.projectUrl === undefined ? {} : { projectUrl: worktree.projectUrl, projectProxied: worktree.projectPort !== undefined }) };
      if (activeWorktreeIds.has(worktree.id)) return base;
      const meta = await timed(steps, 'discovery.worktree.gitMeta', () => metadataFor(worktree.identity, worktree.defaultBranch));
      const pullRequest = await timed(steps, 'discovery.worktree.pullRequest', () => this.pullRequestOf(meta, meta.branch));
      const gitPrStatus = await timed(steps, 'discovery.worktree.prComparison', () => this.gitPrComparisonForBase(meta, meta.branch, pullRequest, worktree.defaultBranch));
      return { ...base, ...(meta.gitStatus === undefined ? {} : { gitStatus: meta.gitStatus }), ...(gitPrStatus === undefined ? {} : { gitPrStatus }), ...(meta.gitUpstream === undefined ? {} : { gitUpstream: meta.gitUpstream }), ...(pullRequest === undefined ? {} : { pullRequest }) };
    })));
    const byProject = new Map<string, DashboardWorktree[]>();
    for (const view of worktreeViews) { const list = byProject.get(view.projectId) ?? []; list.push(view); byProject.set(view.projectId, list); }
    const projects: DashboardProject[] = await timed(steps, 'discovery.projects', () => Promise.all(this.projectsNow().map(async project => {
      const management = worktreeManagementAvailability(project);
      // the GitHub panel shows only where the origin is on github.com
      const github = project.mode === 'repository' ? await timed(steps, 'discovery.project.githubOrigin', () => this.github.repositoryAt(project.path).catch(() => undefined)) : undefined;
      // the fork hint is display-only: never hold a dashboard build on a GitHub read for it
      const parent = github === undefined ? undefined : this.github.knownRepositoryParent?.(github);
      return { id: project.id, ...(project.implicit === true ? { implicit: true as const } : {}), label: project.label, mode: project.mode, ...(github === undefined ? {} : { github: `${github.owner}/${github.name}` }), ...(parent === undefined ? {} : { githubForkOf: `${parent.owner}/${parent.name}` }), available: project.available, ...(project.unavailableReason === undefined ? {} : { unavailableReason: project.unavailableReason }), manageWorktrees: management.available, ...(management.reason === undefined ? {} : { manageWorktreesReason: management.reason }), stalePaths: this.staleSnapshot.get(project.id) ?? [], ...(project.commands?.setup === undefined ? {} : { setup: true }), worktrees: byProject.get(project.id) ?? [] };
    })));
    const listed = this.listPlaces(places, [...discovered.flatMap(agent => this.placeOf(agent, places) ?? []), ...shellPlaces, ...await timed(steps, 'discovery.scratchPlaces', () => this.pinnedScratchPlaces(places))]);
    this.listedPlaces = new Map(listed.map(place => [place.id, place]));
    // materialize flags only at publication so concurrent replies can invalidate earlier panes
    const presentedAgents = await Promise.all(agents.map(async agent => {
      // this captured dashboard row can hide suggestions but cannot retire a newer source
      if (agent.attention !== 'finished' || agent.question !== undefined) return agent;
      const state = messageStates.get(agent.id);
      // a same-pane replacement cannot lend its source to this captured row
      const currentTarget = () => agent.transport === 'structured' || capturedTargets?.has(agent.id) === true && capturedTargets.get(agent.id) === this.replyTargets.get(agent.id)?.generation;
      // recheck the response after source lookup rather than freezing its eligibility
      const hasResponse = () => agent.transport === 'structured'
        ? agent.structured?.lifecycle === 'live' && this.structuredHasResponse(agent.id, agent.conversationId)
        : state?.hasResponse === true;
      // manual-only panes retain source discovery without spending on unusable drafts
      const sourceKey = currentTarget() && hasResponse() ? await (agent.manualInputOnly === true
        ? this.replySuggestions?.observe(agent.id)
        : this.replySuggestions?.prepare(agent.id)) : undefined;
      // preserve the question badge independently of the suggestion source
      const withQuestion = state?.hasQuestion === true ? { ...agent, hasMessageQuestion: true as const } : agent;
      // a user message or an invalidated read cannot publish a response or key
      if (!currentTarget() || !hasResponse() || sourceKey === undefined) return withQuestion;
      const completed = agent.manualInputOnly === true ? undefined : this.replySuggestions?.completed(agent.id, sourceKey);
      return { ...withQuestion, messageReplySuggestionKey: sourceKey, ...(completed === undefined ? {} : { messageReplySuggestions: completed }) };
    }));
    const dashboard = { generation: this.generation, serverStartedAt: this.serverStartedAt, adapters: adapterCapabilities(this.adapters), agents: presentedAgents, projects, places: listed.map(place => this.placeView(place, shellCounts)) };
    return this.notificationDashboard(dashboard, paneAgents, observation);
  }

  // bind healthy sources and exact failures to this dashboard even during a partial outage
  private notificationDashboard(dashboard: Dashboard, paneAgents: Agent[], observation: number): Dashboard {
    const evidence = this.notificationScanEvidence.get(paneAgents);
    // concurrent enrichment cannot lend a later scan's physical facts to this dashboard
    if (evidence !== undefined) this.notificationDashboardEvidence.set(dashboard, { ...evidence, observation });
    return dashboard;
  }

  // cache current healthy rows and retained unavailable rows for display, never targeting
  private rememberTmuxAgents(agents: readonly Agent[]): void {
    this.lastKnownTmuxAgents.clear();
    // structured agents have independent lifetimes
    for (const agent of agents) {
      const { pane, messageReplySuggestionKey: _key, messageReplySuggestions: _suggestions, ...retained } = agent;
      // retained panes cannot replay suggestions during an outage
      if (agent.transport === 'tmux' && pane !== undefined) this.lastKnownTmuxAgents.set(agent.id, { ...retained, pane });
    }
  }

  // The directory-Project or Scratch Place with this id, as the current dashboard lists it (with
  // its bridge host path), so a Place route only reaches a folder the console already shows.
  // Worktrees are not included; they resolve from the Worktree snapshot.
  async place(id: string): Promise<Place | undefined> {
    await this.dashboard();
    return this.listedPlaces.get(id);
  }

  // the pinned ad-hoc Scratch Places: a pinned `scratch:<root>` whose folder still resolves to that
  // root (not removed, not swapped for a symlink) and lies inside no configured Place but the
  // Scratch folder, where a folder since made part of a directory Project would otherwise linger
  // as a Place of its own
  private async pinnedScratchPlaces(configured: readonly Place[]): Promise<Place[]> {
    const pinned = await Promise.all(Object.entries(this.pinSnapshot).map(async ([id, isPinned]) => {
      const root = worktreePathOf(id);
      if (!isPinned || projectIdOf(id) !== scratchProjectId || root === undefined) return undefined;
      if (await realpath(root).catch(() => undefined) !== root) return undefined;
      return markedPlace(configured, id);
    }));
    return pinned.filter((place): place is Place => place !== undefined);
  }

  // the directory-Project and Scratch Places the dashboard lists: every configured one, then each
  // other Scratch Place that holds an Agent or a Console shell or is pinned, ordered by home
  private listPlaces(configured: readonly Place[], occupied: readonly Place[]): Place[] {
    const known = new Set(configured.map(place => place.id));
    const adhoc = new Map<string, Place>();
    for (const place of occupied) if (!known.has(place.id)) adhoc.set(place.id, place);
    return [...configured.filter(place => place.kind !== 'worktree'), ...[...adhoc.values()].sort((left, right) => left.home.localeCompare(right.home))];
  }
  // one listed Place on the wire, with its pin and Console-shell count
  private placeView(place: Place, shellCounts: ReadonlyMap<string, number>): DashboardPlace {
    const consoleShells = shellCounts.get(place.id) ?? 0;
    return { id: place.id, kind: place.kind === 'directory' ? 'directory' : 'scratch', projectId: place.projectId, label: place.label, home: place.home, ...(place.adhoc === true ? { adhoc: true as const } : {}), pinned: this.pinSnapshot[place.id] ?? false, ...(consoleShells > 0 ? { consoleShells } : {}) };
  }

  // whether a live agent sits in a checkout that is not a known Worktree but whose
  // repository is a configured Project — the signal to re-run discovery on demand
  private async hasUnknownProjectWorktree(agents: Agent[], worktrees: Worktree[]): Promise<boolean> {
    const seen = new Set<string>();
    for (const agent of agents) {
      // the checkout the pane is in, not the Place it was placed in: a new Worktree nested in
      // a known one is placed in the outer one until the re-scan lists it
      const root = agent.home;
      if (isUpdateAdvisorLabel(agent.displayLabel) || seen.has(root)) continue;
      seen.add(root);
      if (worktrees.some(worktree => worktreeMatchesWorkspace(worktree, root))) continue;
      const common = await this.cachedCommonDir(root);
      if (common !== undefined && this.projectsNow().some(project => project.available && project.identity === common)) return true;
    }
    return false;
  }

  // the workspace's common git dir, memoised until the next invalidateWorktrees()
  private async cachedCommonDir(workspace: string): Promise<string | undefined> {
    const cached = this.commonDirCache.get(workspace);
    if (cached !== undefined) return cached ?? undefined;
    const common = await gitCommonDir(workspace).catch(() => undefined);
    if (this.commonDirCache.size < 500) this.commonDirCache.set(workspace, common ?? null);
    return common;
  }
}
