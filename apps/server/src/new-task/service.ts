import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type { ValidatedConfig } from '../config/schema.js';
import type { DiscoveryService } from '../discovery/service.js';
import { agentAttentionState } from '../notifications.js';
import { paneTmuxSession, type Worktree } from '../domain/models.js';
import { cleanAndPushedOrDetached, type GitCommand } from '../git/worktree-state.js';
import type { LaunchService, NewTaskWindow } from '../launch/service.js';
import type { StructuredAgents } from '../transports/structured-agents.js';
import { worktreeHostRoot, worktreeMatchesWorkspace } from '../workspaces/resolver.js';
import { TmuxAdapter } from '../tmux/adapter.js';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import { hostCommand, hostInteractiveShellPath, interactiveShellBootstrap, interactiveShellPath, interactiveShellQuote } from '../tmux/interactive-shell.js';
import { startNamedReplacementSession, worktreeSessionName } from '../tmux/session-name.js';
import { NewTaskOperationStore, type NewTaskOperation } from './store.js';

export type NewTaskAvailability = { enabled: boolean; reason?: string };
export type NewTaskStartOutcome =
  | { status: 'task_started'; operationId: string; original: { agentId: string }; task?: { pane: string } }
  | { status: 'task_started_original_close_failed'; operationId: string; original: { agentId: string }; task: { pane: string }; reason: string }
  | { status: 'refused'; reason: string; operationId?: string };

type StructuredOwner = Pick<StructuredAgents, 'agent' | 'workspaceIdentity' | 'close'>;
type TaskWindows = Pick<LaunchService, 'openNewTaskWindow' | 'findNewTaskWindow' | 'verifyNewTaskWindow'>;
export type NewTaskServiceOptions = { structured?: StructuredOwner; windows?: TaskWindows; operations?: NewTaskOperationStore };

const unavailableReason = 'The working copy must be clean, and any checked-out branch must be pushed before starting a new task.';
const nativeUnavailableReason = 'The exact live agent process is not idle and available for New Task.';

// mint one bounded task id for the configured placeholder
const taskId = () => randomBytes(6).toString('base64url');

// bind a durable operation to the exact configured task and Worktree identity
const taskFingerprint = (worktree: Worktree): string => createHash('sha256').update(JSON.stringify([worktree.id, worktree.identity, worktree.newTask])).digest('hex');

export class NewTaskService {
  private readonly tmuxBinary = process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux';
  private readonly operations: NewTaskOperationStore;

  // preserve the legacy tmux path while adding explicit structured owners
  constructor(private readonly config: ValidatedConfig, private readonly discovery: DiscoveryService, private readonly tmux: TmuxAdapter, private readonly command: GitCommand = run, private readonly options: NewTaskServiceOptions = {}) {
    this.operations = options.operations ?? new NewTaskOperationStore();
  }

  // report availability for either an exact pane target or an exact live structured holder
  async available(agentId: string): Promise<NewTaskAvailability | undefined> {
    const pane = await this.discovery.target(agentId);
    const structured = pane === undefined ? await this.options.structured?.agent(agentId) : undefined;
    const agent = pane?.agent ?? structured;
    const worktree = agent === undefined ? undefined : this.worktree(agent.home);
    // hide New Task when its Worktree has no configured command
    if (worktree?.newTask === undefined) return undefined;
    const clean = await this.cleanAndPushed(worktree);
    // preserve the existing git guard before inspecting transport state
    if (!clean) return { enabled: false, reason: unavailableReason };
    // pane-backed agents retain the established transition
    if (pane !== undefined) return { enabled: true };
    const identity = await this.options.structured?.workspaceIdentity(agentId);
    return identity !== undefined && agentAttentionState(identity.agent) === 'finished'
      ? { enabled: true }
      : { enabled: false, reason: nativeUnavailableReason };
  }

  // keep callers that only understand atomic success on the old boolean contract
  async start(agentId: string): Promise<boolean> {
    return (await this.startDetailed(agentId)).status === 'task_started';
  }

  // start or resume one server-owned operation without duplicating its task window
  async startDetailed(agentId: string, requestedOperationId?: string): Promise<NewTaskStartOutcome> {
    // an explicit retry may continue after its original Agent has already closed
    if (requestedOperationId !== undefined) {
      const requested = await this.operations.get(requestedOperationId);
      // never let one Agent claim another operation id
      if (requested === undefined || requested.agentId !== agentId) return { status: 'refused', reason: 'new_task_operation_unavailable' };
      return await this.resumeStructured(requested);
    }
    const pane = await this.discovery.target(agentId);
    // retain replacement-session behavior only for the established pane target
    if (pane !== undefined) return await this.startLegacy(agentId)
      ? { status: 'task_started', operationId: randomUUID(), original: { agentId } }
      : { status: 'refused', reason: 'new_task_preparation_failed' };
    const identity = await this.options.structured?.workspaceIdentity(agentId);
    const worktree = identity === undefined ? undefined : this.worktree(identity.agent.home);
    // require exact live ownership, idle state and configured Worktree
    if (identity === undefined || worktree?.newTask === undefined || agentAttentionState(identity.agent) !== 'finished' || !await this.cleanAndPushed(worktree)) return { status: 'refused', reason: 'new_task_preparation_failed' };
    const fingerprint = taskFingerprint(worktree);
    const unfinished = await this.operations.unfinished(agentId);
    // resume only the same configuration-bound operation
    if (unfinished !== undefined) return unfinished.worktreeId === worktree.id && unfinished.taskFingerprint === fingerprint
      ? await this.resumeStructured(unfinished)
      : { status: 'refused', reason: 'new_task_operation_conflict', operationId: unfinished.operationId };
    const operation = await this.operations.create({ operationId: randomUUID(), agentId, processGeneration: identity.processGeneration, holderPid: identity.holder.pid, holderStartTime: identity.holder.startTime, placeId: identity.agent.placeId ?? worktree.id, worktreeId: worktree.id, taskFingerprint: fingerprint, taskId: taskId() });
    return await this.resumeStructured(operation);
  }

  // resume a prepared or partial structured operation under its durable exact-holder fence
  private async resumeStructured(operation: NewTaskOperation): Promise<NewTaskStartOutcome> {
    const worktree = this.discovery.worktreesNow().find(candidate => candidate.id === operation.worktreeId);
    // changed or removed configuration cannot authorize recovery
    if (worktree?.newTask === undefined || taskFingerprint(worktree) !== operation.taskFingerprint || worktree.id !== operation.placeId) return { status: 'refused', reason: 'new_task_configuration_changed', operationId: operation.operationId };
    // a completed operation remains idempotent even after its task shell exits
    if (operation.state === 'complete') return { status: 'task_started', operationId: operation.operationId, original: { agentId: operation.agentId }, ...(operation.window === undefined ? {} : { task: { pane: operation.window.pane } }) };
    let taskWindow = operation.window as NewTaskWindow | undefined;
    // recover a crash between pane creation and journal publication by its exact tags
    if (taskWindow === undefined) {
      const recovered = await this.options.windows?.findNewTaskWindow(operation.placeId, operation.operationId, operation.taskFingerprint, worktreeHostRoot(worktree));
      // ambiguous task ownership never launches another command
      if (recovered?.status === 'unverified') return { status: 'refused', reason: 'new_task_window_unverified', operationId: operation.operationId };
      taskWindow = recovered?.status === 'found' ? recovered.window : undefined;
      // only the reserved holder generation may prepare the first task window
      if (taskWindow === undefined) {
        const current = await this.options.structured?.workspaceIdentity(operation.agentId);
        // a replaced or unavailable Agent leaves the operation prepared and untouched
        if (!this.sameIdentity(operation, current)) return { status: 'refused', reason: 'new_task_agent_changed', operationId: operation.operationId };
        const task = worktree.newTask.replaceAll('{taskId}', operation.taskId);
        taskWindow = await this.options.windows?.openNewTaskWindow(worktree, operation.operationId, operation.taskFingerprint, task);
        // preparation failure leaves the selected holder running
        if (taskWindow === undefined) return { status: 'refused', reason: 'new_task_preparation_failed', operationId: operation.operationId };
      }
      try {
        operation = await this.operations.taskStarted(operation.operationId, taskWindow) ?? operation;
      } catch {
        // the tagged task is recoverable; do not close the Agent before its fence is durable
        return { status: 'task_started_original_close_failed', operationId: operation.operationId, original: { agentId: operation.agentId }, task: { pane: taskWindow.pane }, reason: 'new_task_journal_unavailable' };
      }
    }
    // revalidate the exact tagged task target before changing the Agent
    if (!await this.options.windows?.verifyNewTaskWindow(taskWindow)) return { status: 'refused', reason: 'new_task_window_unverified', operationId: operation.operationId };
    const current = await this.options.structured?.workspaceIdentity(operation.agentId);
    // a missing record after task start means the exact close already completed before journal update
    if (current === undefined && await this.options.structured?.agent(operation.agentId) === undefined) {
      await this.operations.complete(operation.operationId);
      return { status: 'task_started', operationId: operation.operationId, original: { agentId: operation.agentId }, task: { pane: taskWindow.pane } };
    }
    // never close a replacement or an identity that cannot be proven
    if (!this.sameIdentity(operation, current)) return { status: 'task_started_original_close_failed', operationId: operation.operationId, original: { agentId: operation.agentId }, task: { pane: taskWindow.pane }, reason: 'new_task_agent_changed' };
    const closed = await this.options.structured?.close(operation.agentId, { expectedGeneration: operation.processGeneration, requireIdle: true }).catch(() => false) === true;
    // retain both safe identities when exact holder close fails
    if (!closed) return { status: 'task_started_original_close_failed', operationId: operation.operationId, original: { agentId: operation.agentId }, task: { pane: taskWindow.pane }, reason: 'original_close_failed' };
    await this.operations.complete(operation.operationId).catch(() => undefined);
    return { status: 'task_started', operationId: operation.operationId, original: { agentId: operation.agentId }, task: { pane: taskWindow.pane } };
  }

  // compare every persisted holder fence field before task creation or close
  private sameIdentity(operation: NewTaskOperation, identity: Awaited<ReturnType<StructuredOwner['workspaceIdentity']>>): boolean {
    return identity !== undefined
      && identity.agent.id === operation.agentId
      && identity.processGeneration === operation.processGeneration
      && identity.holder.pid === operation.holderPid
      && identity.holder.startTime === operation.holderStartTime
      && identity.agent.placeId === operation.placeId;
  }

  // preserve the previous pane-only replacement implementation unchanged
  private async startLegacy(agentId: string): Promise<boolean> {
    const target = await this.discovery.target(agentId);
    const worktree = target === undefined ? undefined : this.worktree(target.agent.home);
    // retain the existing clean-and-pushed preparation gate
    if (target === undefined || worktree?.newTask === undefined || !await this.cleanAndPushed(worktree)) return false;
    const path = worktreeHostRoot(worktree);
    const home = dirname(path);
    const task = worktree.newTask.replaceAll('{taskId}', taskId());
    // keep configured aliases and functions in the initialized native shell
    const shell = process.env.RAC_HOST_TMUX_DIR === undefined ? interactiveShellPath() : hostInteractiveShellPath();
    const script = hostCommand(`cd -- ${interactiveShellQuote(path, shell)} && eval ${interactiveShellQuote(task, shell)}`, home, undefined, shell);
    const session = worktreeSessionName(path);
    const currentSession = paneTmuxSession(target.agent.pane);
    const pane = await startNamedReplacementSession(this.tmuxBinary, target.socket.path, currentSession, session, ['-c', tmuxFormatLiteral(path), shell, '-lc', interactiveShellBootstrap(script, home, shell, true)], this.command);
    // leave the original session in place when no replacement pane exists
    if (pane === undefined) return false;
    // the new session replaces the Agent's as the Worktree's Workspace
    await this.tmux.markSessionPlace(target.socket, pane, worktree.id);
    return await this.tmux.closeSession(target.socket, currentSession);
  }

  // find the one configured Worktree matching the Agent's workspace identity
  private worktree(workspace: string): Worktree | undefined {
    return this.discovery.worktreesNow().find(worktree => worktreeMatchesWorkspace(worktree, workspace));
  }

  // preserve the repository's existing clean, pushed or detached policy
  private async cleanAndPushed(worktree: Worktree): Promise<boolean> {
    return await cleanAndPushedOrDetached(worktree.identity, this.command);
  }
}
