import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { gte, valid } from 'semver';
import type { Agent } from '../domain/models.js';
import type { PromptService } from '../prompts/service.js';
import type { StructuredAgents } from '../transports/structured-agents.js';
import { AgentUpdateManagedGate } from './managed-gate.js';
import { installBlock, type AutomationGroup, type AutomationMember, type AutomationReservation, type AutomationReservationResult } from './automation.js';
import { sameInstallationRoots } from './automation-scope.js';

type UpdateIdentity = NonNullable<Awaited<ReturnType<StructuredAgents['automationIdentity']>>>;

// distinguish native questions from completed responses that merely ask in prose
function member(agent: Agent, group: AutomationGroup, prompts: Pick<PromptService, 'mutating'>, identity?: UpdateIdentity): AutomationMember {
  const roots = identity?.installationRoots;
  const state = identity?.connected !== true || roots === undefined || agent.stale || agent.manualInputOnly || agent.reviewRun !== undefined || agent.structured?.role !== undefined
    || agent.structured?.nativeHolderReconnect || agent.structured?.lifecycle === 'starting' || agent.structured?.lifecycle === 'failed'
    ? 'unsupported'
    : agent.attention === 'working' || prompts.mutating(agent.id) || agent.structured?.compacting
      || identity.unsettled || agent.structured?.resyncing || agent.structured?.preparing
      || agent.structured?.draft !== undefined || agent.structured?.pendingModel !== undefined
      || agent.structured?.pendingServiceTier !== undefined || agent.structured?.pendingCollaborationMode !== undefined
      || agent.structured?.pendingReasoningSummary !== undefined || (agent.structured?.steers?.length ?? 0) > 0
      || (agent.structured?.background?.length ?? 0) > 0 ? 'working'
      : identity.questionOpen || agent.question !== undefined || (agent.structured?.questions?.length ?? 0) > 0 ? 'question'
        : agent.transport !== 'structured' || agent.conversationId === undefined
          || agent.structured?.lifecycle !== 'live'
          || !roots.every(root => group.installationRoots?.includes(root) === true) ? 'unrestartable' : 'idle';
  const generation = identity?.generation ?? createHash('sha256').update(JSON.stringify([agent.id, agent.pane])).digest('hex');
  return { id: agent.id, generation, state, ...(identity === undefined ? {} : { versionKind: identity.versionKind }),
    ...(identity?.version === undefined || valid(identity.version) === null ? {} : { version: identity.version }),
    ...(roots === undefined ? {} : { installationRoots: roots }) };
}

// reserve this instance's managed producers without claiming host-wide exclusion
export async function reserveManagedAgentUpdate(
  gate: AgentUpdateManagedGate,
  group: AutomationGroup,
  inventory: () => Promise<readonly Agent[] | undefined>,
  prompts: Pick<PromptService, 'acquireRestartLock' | 'mutating'>,
  structured: Pick<StructuredAgents, 'agent' | 'restart' | 'automationIdentity'>,
  phase: 'install' | 'recovery' | 'activation' = 'install'
): Promise<AutomationReservationResult | undefined> {
  const initial = phase === 'recovery' ? [] : await inventory();
  // an unavailable socket or provider never represents an empty installation
  if (initial === undefined) return phase === 'install' ? { blocked: 'inventory_unavailable' } : undefined;
  const affectedRoots = group.affectedRoots ?? group.installationRoots;
  // confirmed exited agents retain queues but no longer hold an installation open
  const affectedKinds = (agent: Agent): boolean => group.kinds.includes(agent.kind)
    && (agent.structured?.lifecycle !== 'exited' || agent.structured.nativeHolderReconnect === true);
  // resolve only physical births that still match their inventory snapshots
  const identityFor = async (agent: Agent, target = group.kind): Promise<UpdateIdentity | undefined> => {
    // fresh refusal must revoke cached exclusions before any later producer enters
    gate.unbind(agent);
    const footprint = affectedRoots === undefined || group.packageRoots === undefined ? undefined
      : { roots: affectedRoots, packageRoots: group.packageRoots };
    const identity = agent.transport === 'structured' ? await structured.automationIdentity(agent.id, target, footprint).catch(() => undefined) : undefined;
    // an old or missing birth cannot authorize disjoint activity or physical installation
    if (identity?.recoveryProcessKey === undefined || identity.recoveryProcessKey !== agent.recoveryProcessKey) return undefined;
    // cache a disjoint scope only for the currently observed physical process
    if (identity.installationRoots !== undefined) gate.bind(agent, identity.installationRoots);
    // protected scope exclusions never claim membership in a private npm installation
    if (identity.disjointFrom !== undefined) gate.exclude(agent, identity.disjointFrom);
    return identity;
  };
  // classify both observations against the same proved installation scope
  const observeMember = async (agent: Agent, target?: AutomationGroup['kind']): Promise<AutomationMember | undefined> => {
    const identity = await identityFor(agent, target);
    // exact protected evidence excludes only the proved updater footprint
    if (affectedRoots !== undefined && affectedRoots.length > 0 && affectedRoots.every(root => identity?.disjointFrom?.includes(root))) return undefined;
    // proved disjoint holders cannot block or become activation targets for this updater
    if (identity?.installationRoots !== undefined && affectedRoots !== undefined
        && !identity.installationRoots.some(root => affectedRoots.includes(root))) return undefined;
    return member(agent, group, prompts, identity);
  };
  gate.observe(initial);
  // resolve launch-era holder bindings before testing admission for in-flight disjoint producers
  const candidates = initial.filter(affectedKinds);
  // defer known blocked installs without touching admission for operators or managed consumers
  if (phase === 'install') {
    const members = await Promise.all(candidates.map(agent => observeMember(agent)));
    const blocked = installBlock(group, members.filter(candidate => candidate !== undefined));
    // the optimistic read may defer an install but cannot authorize one
    if (blocked !== undefined) return { blocked };
  } else await Promise.all(candidates.map(agent => identityFor(agent)));
  const reservation = gate.reserve(group.kinds, affectedRoots);
  // settle preexisting launches and input before freezing final membership
  if (reservation === undefined) return undefined;
  const locks = new Map<string, () => void>();
  const originals = new Map<string, Agent>();
  let released = false;
  // release only the exact prompt reservations and group acquired here
  const release = () => {
    // repeated recovery cleanup cannot release another generation
    if (released) return;
    released = true;
    // retain the group fence until all per-agent owner locks are gone
    for (const unlock of locks.values()) unlock();
    locks.clear();
    reservation.release();
  };
  // reread activity while managed launch and input admission remains frozen
  const inspect: AutomationReservation['inspect'] = async target => {
    // stale callback holders cannot inspect on behalf of a released fence
    if (released) return undefined;
    const agents = await inventory();
    // preserve uncertainty instead of using a previous dashboard as empty proof
    if (agents === undefined) return undefined;
    gate.observe(agents);
    const members: AutomationMember[] = [];
    // inspect all aliases sharing the installation, not merely the selected updater kind
    for (const agent of agents.filter(affectedKinds)) {
      let observed = await observeMember(agent, target?.kind);
      // a disjoint source remains outside the managed operation
      if (observed === undefined) continue;
      originals.set(agent.id, agent);
      // a pending native question stays on its original process and is never restart-locked
      if (observed.state === 'idle' && !locks.has(agent.id)) {
        const unlock = await reservation.run(async () => await prompts.acquireRestartLock(agent.id));
        // phase or queued-input uncertainty must block physical installation
        if (unlock === undefined) observed = { ...observed, state: 'working' };
        else locks.set(agent.id, unlock);
      }
      members.push(observed);
    }
    return members;
  };
  return {
      inspect,
      release,
      // activate only an exact idle source with a preserved saved conversation
      activate: async (selected, target) => {
        // never use cached identity to retire a changed or questioning source
        if (released || selected.state !== 'idle') return false;
        const source = originals.get(selected.id);
        const current = await structured.agent(selected.id);
        const identity = current === undefined ? undefined : await identityFor(current, target.kind);
        // recheck source ownership and all restart-sensitive state after asynchronous lookup
        if (source?.conversationId === undefined || current === undefined
            || current.conversationId !== source.conversationId
            || identity?.generation !== selected.generation || member(current, group, prompts, identity).state !== 'idle'
            || !sameInstallationRoots(identity.installationRoots, selected.installationRoots)
            || !locks.has(selected.id)) return false;
        const started = await reservation.run(async () => await structured.restart(selected.id, { requireConversation: true }));
        // refused admission leaves the original question and holder intact
        if (!started) return false;
        const deadline = Date.now() + 30_000;
        // confirm a replacement is live on the selected conversation, not merely launched
        do {
          const successor = await structured.agent(selected.id);
          const successorIdentity = successor === undefined ? undefined : await identityFor(successor, target.kind);
          // changed conversation cannot be repaired by starting a fresh chat
          if (successor?.conversationId !== source.conversationId) return false;
          // only a new process generation with the retained conversation completes activation
          if (successor.structured?.lifecycle === 'live' && !successor.structured.resyncing
              && successorIdentity !== undefined && successorIdentity.generation !== selected.generation
              && sameInstallationRoots(successorIdentity.installationRoots, selected.installationRoots)
              && successorIdentity.versionKind === target.kind && successorIdentity.version !== undefined
              && valid(successorIdentity.version) !== null && gte(successorIdentity.version, target.minimumVersion)) return true;
          // defer failed replacement without retrying the installer
          if (successor.structured?.lifecycle === 'failed' || successor.structured?.lifecycle === 'exited') return false;
          await delay(100);
        } while (!released && Date.now() < deadline);
        return false;
      }
  };
}
