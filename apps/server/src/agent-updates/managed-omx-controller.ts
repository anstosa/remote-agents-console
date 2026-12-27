import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gte, valid } from 'semver';
import { z } from 'zod';
import type { Agent } from '../domain/models.js';
import type { PromptService } from '../prompts/service.js';
import { writePrivate } from '../settings/files.js';
import type { StructuredAgents } from '../transports/structured-agents.js';
import type { AutomationStatus } from './automation.js';
import { managedOmxActivationNotDispatched, type AgentUpdateInstaller, type ManagedOmxActivationRequest, type ManagedOmxActivationScope, type ManagedOmxSelection } from './installer.js';
import { AgentUpdateManagedGate, type ManagedUpdateReservation } from './managed-gate.js';
import { confirmManagedOmxSuccessor, type ManagedOmxQualification } from './managed-omx-runtime.js';
import { agentUpdateDirectory, readPrivateAgentArtifact } from './storage.js';

type Host = Pick<AgentUpdateInstaller, 'prepareLock' | 'discoverManagedOmx' | 'inspectManagedOmxActivation' | 'launchManagedOmxActivation' | 'observeManagedOmxActivation' | 'observe' | 'isIdle'>;
type Identity = NonNullable<Awaited<ReturnType<StructuredAgents['automationIdentity']>>>;
type Options = Readonly<{
  checkout: string;
  request: ManagedOmxActivationRequest;
  enabled(): boolean;
  host: Host;
  gate: AgentUpdateManagedGate;
  inventory(): Promise<readonly Agent[] | undefined>;
  protectedScope(): Promise<boolean>;
  structured: Pick<StructuredAgents, 'agent' | 'restart' | 'automationIdentity'>;
  prompts: Pick<PromptService, 'acquireRestartLock' | 'mutating'>;
  qualify(agent: Agent | undefined, minimumVersion: string): Promise<ManagedOmxQualification | undefined>;
  trust(agent: Agent | undefined, selection: ManagedOmxSelection, authorize: () => boolean): Promise<boolean>;
  onRecoverySettled?(): void;
  pollMs?: number;
}>;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const qualification = z.object({ version: z.string().refine(value => valid(value) === value), generation: digest, contextClass: digest }).strict();
const source = z.object({ id: z.string().min(1).max(256), conversation: z.string().min(1).max(1024), generation: digest,
  target: qualification.optional() }).strict();
const journal = z.object({ schema: z.literal(1), configKey: digest, phase: z.enum(['publishing', 'activation_pending', 'complete', 'not_dispatched']),
  job: z.string().regex(/^[a-f0-9]{24}$/u), version: z.string().refine(value => valid(value) === value), manifestSha256: digest, scopeSha256: digest,
  installerJob: z.string().regex(/^[a-f0-9]{24}$/u), installerLock: z.string().regex(/^\d{1,20}:\d{1,20}$/u), members: z.array(source).max(2048)
}).strict().refine(value => new Set(value.members.map(member => member.id)).size === value.members.length);
type Record = z.infer<typeof journal>;

// complete only an enrolled installation whose native owners preserve their original conversations
export class ManagedOmxActivationController {
  private readonly configKey: string;
  private record?: Record;
  private status: AutomationStatus = { kind: 'omx', state: 'waiting' };
  private initializing?: Promise<void>;
  private running?: Promise<void>;
  private fence?: ManagedUpdateReservation;
  private unlocks: Array<() => void> = [];
  private unavailable = false;
  private closed = false;

  // bind recovery to the exact enrollment without storing private paths in the journal
  constructor(private readonly options: Options) {
    this.configKey = createHash('sha256').update(JSON.stringify(options.request)).digest('hex');
  }

  // publish only bounded lifecycle terms and no package or profile coordinates
  statuses(): AutomationStatus[] { return [{ ...this.status }]; }

  // restore possible installer effects before normal scheduling or worker admission
  async initialize(): Promise<void> { await (this.initializing ??= this.load()); }

  // coalesce periodic producers and contain malformed private state without guessing
  async tick(): Promise<void> {
    if (this.closed) return;
    await (this.running ??= this.cycle().catch(() => { this.publish('uncertain', 'storage_unavailable'); }).finally(() => { this.running = undefined; }));
  }

  // leave exact durable receipts for the next controller rather than replaying effects
  async close(): Promise<void> { this.closed = true; await this.running; this.release(); }

  // replace only this coordinator's restart locks and scoped producer token
  private release(): void {
    for (const unlock of this.unlocks.splice(0)) unlock();
    this.fence?.release();
    this.fence = undefined;
  }

  // retain a fixed public reason rather than exposing private host diagnostics
  private publish(state: AutomationStatus['state'], reason?: AutomationStatus['reason']): void {
    this.status = { kind: 'omx', state, ...(reason === undefined ? {} : { reason }) };
  }

  // reserve both stock aliases so another updater cannot replace their common native binary
  private reserve(): boolean {
    this.fence ??= this.options.gate.reserve(['codex', 'omx']);
    return this.fence !== undefined;
  }

  // load one owner-private record without creating state for an unused enrollment
  private async load(): Promise<void> {
    try {
      const directory = await agentUpdateDirectory(this.options.checkout, { create: false });
      const bytes = directory === undefined ? undefined : await readPrivateAgentArtifact(join(directory, 'managed-omx.json'), 256 * 1024);
      if (bytes === undefined) return;
      this.record = journal.parse(JSON.parse(bytes.toString('utf8')));
      // changed enrollment never acquires publication or replacement authority from old paths
      if (this.record.configKey !== this.configKey) {
        // an edited enrollment cannot discard a possible outstanding publication fence
        if (this.record.phase === 'complete' || this.record.phase === 'not_dispatched') { this.record = undefined; return; }
        this.reserve();
        this.unavailable = true; this.publish('uncertain', 'scope_changed'); return;
      }
      if (this.record.phase === 'publishing') { this.reserve(); await this.recover(); }
    } catch { this.reserve(); this.unavailable = true; this.publish('uncertain', 'storage_unavailable'); }
  }

  // persist the next phase before any publication or native retirement can happen
  private async save(record: Record): Promise<void> {
    const parsed = journal.parse(record);
    const directory = (await agentUpdateDirectory(this.options.checkout))!;
    await writePrivate(join(directory, 'managed-omx.json'), JSON.stringify(parsed) + '\n');
    this.record = parsed;
  }

  // inspect the exact original host transaction without rerunning setup or selector publication
  private async recover(): Promise<void> {
    const record = this.record;
    if (record?.phase !== 'publishing') return;
    if (!this.reserve()) { this.publish('uncertain', 'reservation_busy'); return; }
    const receipt = await this.options.host.observe(record.installerJob).catch(() => undefined);
    const busy = receipt?.confirmed === true && receipt.failure === 'installer_busy';
    // contention or exact verified unpublished cleanup proves no live publication occurred
    if (busy || managedOmxActivationNotDispatched(record, receipt)) {
      await this.save({ ...record, phase: 'not_dispatched' });
      this.release();
      this.publish('waiting', busy ? 'reservation_busy' : 'installer_failed');
      this.options.onRecoverySettled?.();
      return;
    }
    const idle = receipt?.confirmed === true || await this.options.host.isIdle(record.installerLock).catch(() => false);
    // an unconfirmed writer retains its fence even when no browser is connected
    if (!idle) { this.publish('installing', 'installer_unconfirmed'); return; }
    const actual = await this.options.host.observeManagedOmxActivation(this.options.request, record).catch(() => undefined);
    if (actual === undefined) { this.publish('uncertain', 'installer_unconfirmed'); return; }
    await this.save({ ...record, phase: 'activation_pending' });
    this.release();
    this.publish('activation_pending');
    this.options.onRecoverySettled?.();
  }

  // include every ordinary stock holder and preserve unavailable rows as blockers
  private async workers(): Promise<readonly Agent[] | undefined> {
    const inventory = await this.options.inventory();
    if (inventory === undefined) return undefined;
    this.options.gate.observe(inventory);
    return inventory.filter(agent => agent.kind === 'omx' && (agent.structured?.lifecycle !== 'exited' || agent.structured.nativeHolderReconnect === true));
  }

  // native questions, queued controls and background work never become idle installation proof
  private state(agent: Agent, identity?: Identity): 'idle' | 'working' | 'question' | 'unsupported' {
    if (agent.transport !== 'structured' || agent.stale || agent.manualInputOnly || agent.reviewRun !== undefined
        || agent.structured?.role !== undefined || agent.structured?.lifecycle !== 'live' || agent.structured.nativeHolderReconnect
        || identity?.connected !== true || identity.recoveryProcessKey !== agent.recoveryProcessKey
        || identity.stockLaunchGeneration === undefined || identity.stockContextClass === undefined || agent.conversationId === undefined) return 'unsupported';
    if (identity.questionOpen || agent.question !== undefined || (agent.structured.questions?.length ?? 0) > 0) return 'question';
    if (agent.attention === 'working' || identity.unsettled || this.options.prompts.mutating(agent.id) || agent.structured.compacting
        || agent.structured.resyncing || agent.structured.preparing || agent.structured.draft !== undefined
        || agent.structured.pendingModel !== undefined || agent.structured.pendingServiceTier !== undefined
        || agent.structured.pendingCollaborationMode !== undefined || agent.structured.pendingReasoningSummary !== undefined
        || (agent.structured.steers?.length ?? 0) > 0 || (agent.structured.background?.length ?? 0) > 0) return 'working';
    return 'idle';
  }

  // validate the unchanged enrolled predecessor before selecting the prepared host publication
  private async begin(scope: ManagedOmxActivationScope): Promise<void> {
    const workers = await this.workers();
    if (workers === undefined) { this.publish('waiting', 'inventory_unavailable'); return; }
    if (!this.reserve()) { this.publish('waiting', 'reservation_busy'); return; }
    try {
      // empty inventory still needs an actual enrolled incumbent context before publication
      if (workers.length === 0 && await this.options.qualify(undefined, scope.currentVersion) === undefined) { this.publish('waiting', 'scope_unproven'); return; }
      const members: Record['members'] = [];
      for (const agent of workers) {
        const identity = await this.options.structured.automationIdentity(agent.id, 'omx');
        const state = this.state(agent, identity);
        if (state !== 'idle') { this.publish('waiting', state === 'question' ? 'pending_question' : state === 'working' ? 'working' : 'unsupported_agent'); return; }
        const unlock = await this.fence!.run(async () => await this.options.prompts.acquireRestartLock(agent.id));
        if (unlock === undefined) { this.publish('waiting', 'working'); return; }
        this.unlocks.push(unlock);
        const installed = await this.options.qualify(agent, identity!.version ?? scope.currentVersion);
        // unrelated profiles and pre-enrollment workers cannot borrow this stable selector
        if (installed === undefined || installed.generation !== identity!.stockLaunchGeneration || installed.contextClass !== identity!.stockContextClass) {
          this.publish('waiting', 'scope_unproven'); return;
        }
        members.push({ id: agent.id, conversation: agent.conversationId!, generation: identity!.generation });
      }
      const fresh = await this.workers();
      if (fresh === undefined || fresh.length !== members.length) { this.publish('waiting', 'inventory_unavailable'); return; }
      // all sources must still name the locked birth and conversation after qualification awaits
      for (const member of members) {
        const agent = fresh.find(candidate => candidate.id === member.id);
        const identity = agent === undefined ? undefined : await this.options.structured.automationIdentity(agent.id, 'omx');
        if (agent === undefined || agent.conversationId !== member.conversation || identity?.generation !== member.generation || this.state(agent, identity) !== 'idle') {
          this.publish('waiting', 'working'); return;
        }
      }
      // containment alone cannot authorize a protected credential-directory write
      if (!await this.options.protectedScope()) { this.publish('waiting', 'scope_unproven'); return; }
      const current = await this.options.host.inspectManagedOmxActivation(this.options.request, scope);
      if (current?.scopeSha256 !== scope.scopeSha256 || !this.options.enabled() || this.closed) { this.publish('waiting', 'scope_changed'); return; }
      const installerLock = await this.options.host.prepareLock();
      const record: Record = { schema: 1, configKey: this.configKey, phase: 'publishing', job: scope.job, version: scope.version,
        manifestSha256: scope.manifestSha256, scopeSha256: scope.scopeSha256, installerJob: randomBytes(12).toString('hex'), installerLock, members };
      await this.save(record);
      // policy can change while the durable intent is being written
      if (!await this.options.protectedScope() || !this.options.enabled() || this.closed) {
        await this.save({ ...record, phase: 'not_dispatched' });
        this.publish('waiting'); return;
      }
      this.publish('installing');
      const refused = await this.options.host.launchManagedOmxActivation(record.installerJob, this.options.request, scope, 15 * 60_000, Date.now() + 15 * 60_000, installerLock);
      // a proven pre-handoff refusal cannot leave a publication fence behind
      if (refused?.notDispatched === true) {
        await this.save({ ...record, phase: 'not_dispatched' });
        this.publish('waiting', 'installer_failed');
        return;
      }
      await this.recover();
    } finally {
      // only a possibly dispatched writer keeps the exact producer and restart fence
      if (this.record?.phase !== 'publishing') this.release();
    }
  }

  // confirm one exact committed successor against fresh native generation and profile evidence
  private async confirmed(member: Record['members'][number], agent: Agent, identity: Identity, target: ManagedOmxQualification): Promise<boolean> {
    return confirmManagedOmxSuccessor(member, target, { id: agent.id, conversation: agent.conversationId,
      generation: identity.generation, connected: identity.connected, kind: agent.kind, version: identity.version,
      stockLaunchGeneration: identity.stockLaunchGeneration, stockContextClass: identity.stockContextClass })
      && await this.options.host.observeManagedOmxActivation(this.options.request, this.record!) !== undefined;
  }

  // resume only saved original conversations and never call the installer again
  private async activate(): Promise<void> {
    let record = this.record!;
    if (await this.options.host.observeManagedOmxActivation(this.options.request, record) === undefined) { this.publish('uncertain', 'scope_changed'); return; }
    if (!this.reserve()) { this.publish('activation_pending', 'reservation_busy'); return; }
    const authorize = (): boolean => !this.closed && this.options.enabled() && this.fence !== undefined;
    try {
      // lock every original owner before any profile trust transition or candidate qualification
      for (const saved of record.members) {
        const agent = await this.options.structured.agent(saved.id);
        const identity = agent === undefined ? undefined : await this.options.structured.automationIdentity(saved.id, 'omx');
        if (agent === undefined || identity === undefined || agent.conversationId !== saved.conversation) { this.publish('activation_pending', 'inventory_unavailable'); return; }
        const state = this.state(agent, identity);
        if (state !== 'idle') { this.publish('activation_pending', state === 'question' ? 'pending_question' : state === 'working' ? 'working' : 'restart_deferred'); return; }
        const unlock = await this.fence!.run(async () => await this.options.prompts.acquireRestartLock(saved.id));
        if (unlock === undefined) { this.publish('activation_pending', 'working'); return; }
        this.unlocks.push(unlock);
      }
      const targets = new Map<string, ManagedOmxQualification>();
      const cohort = record.members.length === 0 ? [undefined] : record.members;
      // the trusted broker can authorize only this exact publication while its source locks remain held
      for (const saved of cohort) {
        const agent = saved === undefined ? undefined : await this.options.structured.agent(saved.id);
        if (!await this.options.protectedScope() || !authorize() || !await this.options.trust(agent, record, authorize)) { this.publish('activation_pending', 'version_check_failed'); return; }
        const target = await this.options.qualify(agent, record.version);
        if (target === undefined || !gte(target.version, record.version)) { this.publish('activation_pending', 'version_check_failed'); return; }
        if (saved !== undefined) targets.set(saved.id, target);
      }
      // recheck exact source state after asynchronous profile and native metadata work
      for (const saved of record.members) {
        const agent = await this.options.structured.agent(saved.id);
        const identity = agent === undefined ? undefined : await this.options.structured.automationIdentity(saved.id, 'omx');
        const target = targets.get(saved.id)!;
        if (agent === undefined || identity === undefined || agent.conversationId !== saved.conversation) { this.publish('activation_pending', 'inventory_unavailable'); return; }
        if (await this.confirmed(saved, agent, identity, target)) continue;
        if (identity.generation !== saved.generation || this.state(agent, identity) !== 'idle') { this.publish('activation_pending', 'restart_deferred'); return; }
        record = { ...record, members: record.members.map(member => member.id === saved.id ? { ...member, target } : member) };
        await this.save(record);
        // policy changes during metadata or durable writes cannot authorize retirement
        if (!authorize()) { this.publish('activation_pending', 'restart_deferred'); return; }
        this.publish('restarting');
        const started = await this.fence!.run(async () => await this.options.structured.restart(saved.id,
          { requireConversation: true, managedOmx: { sourceGeneration: saved.generation, conversation: saved.conversation, target, authorize } }));
        if (!started) { this.publish('activation_pending', 'restart_deferred'); return; }
        const deadline = Date.now() + 30_000;
        let verified = false;
        // startup acceptance is not completion until actual new owner readback has settled
        do {
          const after = await this.options.structured.agent(saved.id);
          const actual = after === undefined ? undefined : await this.options.structured.automationIdentity(saved.id, 'omx');
          if (after !== undefined && actual !== undefined && await this.confirmed(saved, after, actual, target)) { verified = true; break; }
          if (after?.conversationId !== saved.conversation || after.structured?.lifecycle === 'failed' || after.structured?.lifecycle === 'exited') break;
          await delay(this.options.pollMs ?? 100);
        } while (!this.closed && Date.now() < deadline);
        if (!verified) { this.publish('activation_pending', 'restart_deferred'); return; }
      }
      // earlier members must still be actual successors after the last asynchronous restart
      for (const saved of record.members) {
        const agent = await this.options.structured.agent(saved.id);
        const identity = agent === undefined ? undefined : await this.options.structured.automationIdentity(saved.id, 'omx');
        if (agent === undefined || identity === undefined || !await this.confirmed(saved, agent, identity, targets.get(saved.id)!)) {
          this.publish('activation_pending', 'restart_deferred'); return;
        }
      }
      if (await this.options.host.observeManagedOmxActivation(this.options.request, record) === undefined || !authorize()) { this.publish('activation_pending', 'scope_changed'); return; }
      await this.save({ ...record, phase: 'complete' });
      this.publish('complete');
    } finally { this.release(); }
  }

  // observe durable effects first and admit at most one configured publication per cycle
  private async cycle(): Promise<void> {
    await this.initialize();
    if (this.unavailable) { this.reserve(); return; }
    if (this.closed) return;
    if (this.record?.phase === 'publishing') { await this.recover(); if (this.record.phase === 'publishing') return; }
    if (!this.options.enabled()) return;
    if (this.record?.phase === 'activation_pending') { await this.activate(); return; }
    const scope = await this.options.host.discoverManagedOmx(this.options.request);
    if (scope === undefined) { if (this.record?.phase !== 'complete') this.publish('waiting', 'scope_unproven'); return; }
    if (this.record?.job === scope.job && this.record.phase !== 'not_dispatched') { this.publish(this.record.phase === 'complete' ? 'complete' : 'activation_pending'); return; }
    await this.begin(scope);
  }
}

// retain unknown publication fences even if the operator removes managed enrollment
export class ManagedOmxRecoveryGuard {
  private initializing?: Promise<void>;
  private fence?: ManagedUpdateReservation;
  private blocked = false;

  // this guard never reconstructs authority from private paths recorded by an earlier controller
  constructor(private readonly checkout: string, private readonly gate: AgentUpdateManagedGate) {}

  // inspect only the bounded local journal and never call the host helper
  async initialize(): Promise<void> {
    await (this.initializing ??= (async () => {
      try {
        const directory = await agentUpdateDirectory(this.checkout, { create: false });
        const bytes = directory === undefined ? undefined : await readPrivateAgentArtifact(join(directory, 'managed-omx.json'), 256 * 1024);
        if (bytes === undefined) return;
        const phase = journal.parse(JSON.parse(bytes.toString('utf8'))).phase;
        if (phase === 'complete' || phase === 'not_dispatched') return;
      } catch { /* malformed or unreadable state cannot disprove a prior publication */ }
      this.blocked = true;
      this.fence ??= this.gate.reserve(['codex', 'omx']);
    })());
  }

  // retry a reservation blocked by another recovering coordinator without taking new effects
  async tick(): Promise<void> { await this.initialize(); if (this.blocked) this.fence ??= this.gate.reserve(['codex', 'omx']); }

  // expose only the missing enrollment and no stale private coordinates
  statuses(): AutomationStatus[] { return this.blocked ? [{ kind: 'omx', state: 'uncertain', reason: 'scope_changed' }] : []; }

  // release only this process's in-memory reservation during shutdown
  async close(): Promise<void> { this.fence?.release(); }
}
