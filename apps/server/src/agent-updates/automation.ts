import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { gt, valid } from 'semver';
import { z } from 'zod';
import { agentKinds, type AdapterConfigs, type AgentKind } from '../adapters/types.js';
import { writePrivate } from '../settings/files.js';
import { overlappingInstallations, resolveAutomationGroups, sameInstallationRoots, validInstallationRoots, type AutomationGroup } from './automation-scope.js';
import type { AgentUpdateServiceLike } from './service.js';
import type { ManagedOmxActivationController } from './managed-omx-controller.js';
import { agentUpdateDirectory, readPrivateAgentArtifact } from './storage.js';

export type { AutomationGroup } from './automation-scope.js';

export type AutomationMember = Readonly<{
  id: string;
  generation: string;
  installationRoots?: readonly string[];
  version?: string;
  versionKind?: AgentKind;
  state: 'idle' | 'working' | 'question' | 'unrestartable' | 'unsupported';
}>;

export type AutomationActivationTarget = Readonly<{ kind: AgentKind; minimumVersion: string }>;

export type AutomationReservation = Readonly<{
  inspect(target?: AutomationActivationTarget): Promise<readonly AutomationMember[] | undefined>;
  activate(member: AutomationMember, target: AutomationActivationTarget): Promise<boolean>;
  release(): void;
}>;

export type AutomationInstallBlockReason = 'inventory_unavailable' | 'unsupported_agent' | 'working' | 'pending_question';
export type AutomationReservationResult = AutomationReservation | Readonly<{ blocked: AutomationInstallBlockReason }>;

export type AutomationStatus = Readonly<{
  kind: AgentKind;
  state: 'current' | 'waiting' | 'installing' | 'restarting' | 'complete' | 'activation_pending' | 'deferred' | 'failed' | 'uncertain';
  reason?: 'scope_unproven' | 'working' | 'pending_question' | 'unsupported_agent' | 'inventory_unavailable' | 'reservation_busy' | 'version_check_failed' | 'installer_failed' | 'installer_unconfirmed' | 'restart_deferred' | 'scope_changed' | 'storage_unavailable';
}>;

export type AgentUpdateAutomationOptions = Readonly<{
  enabled(): boolean;
  adapters: AdapterConfigs;
  checkout: string;
  updates: Pick<AgentUpdateServiceLike, 'scopedStatus' | 'startAutomaticUpdate' | 'cancelAutomaticPreparation' | 'updateStatus' | 'automaticInstallerOutcome'>;
  reserve(group: AutomationGroup, phase: 'install' | 'recovery' | 'activation'): Promise<AutomationReservationResult | undefined>;
  managedOmx?: Pick<ManagedOmxActivationController, 'initialize' | 'tick' | 'statuses' | 'close'>;
  resolve?: () => Promise<ReadonlyMap<AgentKind, AutomationGroup>>;
}>;

const periodMs = 5_000;
const retryMs = 60_000;
const maximumJournalBytes = 256 * 1024;
const installationRoots = z.array(z.string()).refine(validInstallationRoots).optional();
const groupSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/u),
  kind: z.enum(agentKinds).refine((kind): boolean => kind !== 'pi'),
  kinds: z.array(z.enum(agentKinds).refine((kind): boolean => kind !== 'pi')).min(1).max(agentKinds.length),
  installationRoots,
  affectedRoots: installationRoots,
  preservesRunning: z.boolean()
}).strict().refine(group => group.kinds.includes(group.kind) && new Set(group.kinds).size === group.kinds.length
  && (group.affectedRoots === undefined || group.affectedRoots.every(root => group.installationRoots?.includes(root) === true)));
// verify a saved version before it participates in version comparison
const version = z.string().max(120).refine(value => valid(value) !== null);
// retain the source's own program version when an installation includes aliases
const sourceSchema = z.object({
  id: z.string().min(1).max(256), generation: z.string().min(1).max(256), version: version.optional(), versionKind: z.enum(agentKinds).optional(), installationRoots
}).strict().refine(source => source.version === undefined || source.versionKind !== undefined);
const intentSchema = z.object({
  group: groupSchema,
  job: z.string().regex(/^[a-f0-9]{24}$/u),
  previous: version,
  minimumVersion: version.optional(),
  members: z.array(sourceSchema).max(2048),
  state: z.enum(['preparing', 'installing', 'activation_pending', 'failed', 'uncertain']),
  retryAt: z.number().int().nonnegative().optional()
}).strict().refine(intent => new Set(intent.members.map(member => member.id)).size === intent.members.length
  && (intent.state !== 'activation_pending' || intent.minimumVersion !== undefined && gt(intent.minimumVersion, intent.previous)));
const journalSchema = z.array(intentSchema).max(agentKinds.length).refine(intents => new Set(intents.map(intent => intent.group.key)).size === intents.length);
type Intent = z.infer<typeof intentSchema>;
type Source = z.infer<typeof sourceSchema>;

// keep only paired validated version evidence in the durable source identity
function sourceMember({ id, generation, version: observed, versionKind, installationRoots: roots }: AutomationMember): Source {
  const parsed = version.safeParse(observed);
  const source = { id, generation, ...(roots === undefined ? {} : { installationRoots: [...roots] }) };
  // retain a known program even before telemetry has populated its running version
  if (versionKind === undefined) return source;
  return { ...source, versionKind, ...(parsed.success ? { version: parsed.data } : {}) };
}

// use the updater floor only for its own program and never downgrade another consumer
function activationTarget(source: Source, installed: AutomationActivationTarget): AutomationActivationTarget | undefined {
  // require the old running version only for a different program than the updater
  if (source.versionKind === undefined) return undefined;
  if (source.versionKind !== installed.kind) return source.version === undefined ? undefined : { kind: source.versionKind, minimumVersion: source.version };
  return source.version !== undefined && gt(source.version, installed.minimumVersion) ? { kind: source.versionKind, minimumVersion: source.version } : installed;
}

// classify uncertainty and states that cannot sit through this installer
export function installBlock(group: AutomationGroup, members: readonly AutomationMember[] | undefined): AutomationInstallBlockReason | undefined {
  // an unknown inventory never means an empty group
  if (members === undefined) return 'inventory_unavailable';
  // protected or unsafe agents block installation
  if (members.some(member => member.state === 'unsupported')) return 'unsupported_agent';
  // observe active turns and unsettled mutations before handoff
  if (members.some(member => member.state === 'working')) return 'working';
  // defer when installation could disrupt an outstanding request
  if (!group.preservesRunning && members.some(member => member.state === 'question')) return 'pending_question';
  return undefined;
}

// compare group membership without treating a newly discovered holder as previously covered
function sameHolders(members: Intent['members'], inventory: readonly AutomationMember[]): boolean {
  return members.length === inventory.length && members.every(member => inventory.some(current => current.id === member.id && current.generation === member.generation
    && sameInstallationRoots(current.installationRoots, member.installationRoots)));
}

export class AgentUpdateAutomation {
  private readonly intents = new Map<string, Intent>();
  private readonly states = new Map<AgentKind, AutomationStatus>();
  private readonly reservations = new Map<string, AutomationReservation>();
  private readonly cancelledPreparations = new Set<string>();
  private readonly candidateKinds: AgentKind[];
  private readonly resolve: () => Promise<ReadonlyMap<AgentKind, AutomationGroup>>;
  private initializing?: Promise<void>;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private storageUnavailable = false;

  // only configured non-pinned agents can become automatic update candidates
  constructor(private readonly options: AgentUpdateAutomationOptions) {
    this.candidateKinds = agentKinds.filter(kind => kind !== 'pi' && options.adapters[kind]?.updates !== undefined && options.adapters[kind]?.updates?.managedOmx === undefined);
    this.resolve = options.resolve ?? (() => resolveAutomationGroups(options.adapters));
  }

  // expose bounded status without identities, commands or paths
  statuses(): AutomationStatus[] {
    const statuses = new Map(this.candidateKinds.flatMap(kind => {
      const status = this.states.get(kind);
      return status === undefined ? [] : [[kind, status] as const];
    }));
    // managed recovery status takes precedence over a removed enrollment's raw updater row
    for (const status of this.options.managedOmx?.statuses() ?? []) statuses.set(status.kind, status);
    // legacy raw omx effects cannot disappear behind a new managed enrollment status
    if (this.options.adapters.omx?.updates?.managedOmx !== undefined && [...this.intents.values()].some(intent => intent.group.kind === 'omx' && (intent.state === 'activation_pending' || intent.state === 'uncertain'))) statuses.set('omx', { kind: 'omx', state: 'uncertain', reason: 'scope_changed' });
    return [...statuses.values()];
  }

  // load and reconstruct any in-flight fence before starting normal scheduling
  async initialize(): Promise<void> {
    await (this.initializing ??= (async () => {
      await this.load();
      await this.options.managedOmx?.initialize();
    })());
  }

  // start bounded background scheduling without a browser subscription
  start(): void {
    // avoid duplicate loops and keep disabled installations quiet
    if (this.timer !== undefined || this.closed) return;
    this.timer = setInterval(() => { void this.tick(); }, periodMs);
    this.timer.unref();
    void this.tick();
  }

  // stop new effects; durable receipts drive the next controller's recovery
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    const managedClose = this.options.managedOmx?.close();
    await this.running;
    await managedClose;
    // discard only this controller's in-memory reservations
    for (const key of this.reservations.keys()) this.release(key);
  }

  // coalesce timer ticks and manual fixture ticks
  async tick(): Promise<void> {
    // never start new work during shutdown
    if (this.closed) return;
    await (this.running ??= this.cycle().catch(() => this.markStorageUnavailable()).finally(() => { this.running = undefined; }));
  }

  // initialize persistent intents without creating files for the disabled default
  private async load(): Promise<void> {
    try {
      const folder = await agentUpdateDirectory(this.options.checkout, { create: false });
      const bytes = folder === undefined ? undefined : await readPrivateAgentArtifact(join(folder, 'automatic.json'), maximumJournalBytes);
      // missing storage represents a fresh installation only
      if (bytes === undefined) return;
      const intents = journalSchema.parse(JSON.parse(bytes.toString('utf8')));
      // recover existing effects before any independent scheduling
      for (const intent of intents) this.intents.set(intent.group.key, intent);
      await this.recoverInstallers();
    } catch {
      this.markStorageUnavailable();
    }
  }

  // retain a bounded reason instead of probing after rejected storage
  private markStorageUnavailable(): void {
    this.storageUnavailable = true;
    // keep the status free of private paths and exception details
    for (const kind of this.candidateKinds) this.publish(kind, 'uncertain', 'storage_unavailable');
  }

  // commit one bounded transaction journal before mutating the in-memory view
  private async save(intent: Intent, remove = false): Promise<void> {
    const next = new Map(this.intents);
    // retain records until settled activation or confirmed refusal
    if (remove) next.delete(intent.group.key);
    else next.set(intent.group.key, intent);
    const encoded = `${JSON.stringify(journalSchema.parse([...next.values()]))}\n`;
    // reject state that the recovery reader would refuse
    if (Buffer.byteLength(encoded) > maximumJournalBytes) throw new Error('Agent automation state unavailable');
    const folder = (await agentUpdateDirectory(this.options.checkout))!;
    await writePrivate(join(folder, 'automatic.json'), encoded);
    this.intents.clear();
    // publish only persisted state to subsequent ticks
    for (const [key, value] of next) this.intents.set(key, value);
  }

  // decode only explicit known status terms into the public stream
  private publish(kind: AgentKind, state: AutomationStatus['state'], reason?: AutomationStatus['reason']): void {
    this.states.set(kind, { kind, state, ...(reason === undefined ? {} : { reason }) });
  }

  // recover ephemeral package paths only from a freshly matching installation scope
  private async reserve(group: AutomationGroup, phase: 'install' | 'recovery' | 'activation'): Promise<AutomationReservationResult | undefined> {
    // recovery must fence durable effects even when fresh host resolution is unavailable
    if (phase === 'recovery') return await this.options.reserve(group, phase);
    // ordinary scheduling already carries freshly resolved canonical paths
    if (group.packageRoots !== undefined) return await this.options.reserve(group, phase);
    const current = (await this.resolve()).get(group.kind);
    const matches = current?.key === group.key && sameInstallationRoots(current.installationRoots, group.installationRoots)
      && sameInstallationRoots(current.affectedRoots, group.affectedRoots);
    return await this.options.reserve(matches ? { ...group, packageRoots: current.packageRoots } : group, phase);
  }

  // release the exact reservation held by this coordinator
  private release(key: string): void {
    const reservation = this.reservations.get(key);
    this.reservations.delete(key);
    reservation?.release();
  }

  // observe possible host effects regardless of the setting's current value
  private async recoverInstallers(): Promise<void> {
    // at most one installer is active, including startup recovery
    for (const intent of [...this.intents.values()]) {
      // activation-only records do not hold the installer reservation
      if (intent.state !== 'installing' && intent.state !== 'preparing') continue;
      const { group } = intent;
      const reservation = this.reservations.get(group.key) ?? await this.reserve(group, 'recovery').catch(() => undefined);
      // keep retrying the fence and observation without admitting new installers
      if (reservation !== undefined && !('blocked' in reservation)) this.reservations.set(group.key, reservation);
      // an unpermitted preparation cannot dispatch and can be cancelled under the service lock
      if (await this.options.updates.cancelAutomaticPreparation?.(group.kind, intent.job, intent.state === 'preparing').catch(() => false)) {
        await this.save(intent, true);
        this.cancelledPreparations.add(group.key);
        this.publish(group.kind, 'waiting');
        this.release(group.key);
        continue;
      }
      const job = await Promise.resolve().then(() => this.options.updates.updateStatus(group.kind, intent.job)).catch(() => undefined);
      // missing receipts are not safe grounds for repeating or releasing the effect
      if (job === undefined || job.id !== intent.job || job.kind !== group.kind) {
        this.publish(group.kind, 'uncertain', 'installer_unconfirmed');
        continue;
      }
      // leave the fence in place while the previous command may still run
      if (job.state === 'running') {
        this.publish(group.kind, 'installing', reservation === undefined || 'blocked' in reservation ? 'reservation_busy' : undefined);
        continue;
      }
      const observed = job.agent?.currentVersion;
      // only a verified installation can authorize an automatic activation
      if (job.state === 'complete' && observed !== undefined && gt(observed, intent.previous) && intent.members.length > 0) {
        await this.save({ ...intent, state: 'activation_pending', minimumVersion: observed });
        this.publish(group.kind, 'activation_pending');
      } else if (job.state === 'failed') {
        const outcome = await this.options.updates.automaticInstallerOutcome?.(intent.job).catch(() => 'unknown') ?? 'unknown';
        // keep the fence if a terminal response cannot prove physical quiescence
        if (outcome === 'unknown') {
          this.publish(group.kind, 'uncertain', 'installer_unconfirmed');
          continue;
        }
        const uncertain = outcome === 'unconfirmed';
        await this.save({ ...intent, state: uncertain ? 'uncertain' : 'failed', ...(uncertain ? {} : { retryAt: Date.now() + retryMs }) });
        this.publish(group.kind, uncertain ? 'uncertain' : 'failed', uncertain ? 'installer_unconfirmed' : 'installer_failed');
      } else {
        await this.save(intent, true);
        this.publish(group.kind, 'complete');
      }
      // terminal update status is observed only after the service proves installer settlement
      this.release(group.key);
    }
  }

  // retry only original holders after a verified install and a fresh reservation
  private async activate(intent: Intent): Promise<void> {
    const { group, minimumVersion } = intent;
    // malformed or pre-version activation intents cannot retire a live holder
    if (minimumVersion === undefined) throw new Error('Agent activation version unavailable');
    const installed = { kind: group.kind, minimumVersion };
    const reservation = await this.reserve(group, 'activation').catch(() => undefined);
    // never act while another RAC mutation still holds the group
    if (reservation === undefined || 'blocked' in reservation) {
      this.publish(group.kind, 'activation_pending', 'reservation_busy');
      return;
    }
    try {
      const members = await reservation.inspect(installed).catch(() => undefined);
      // an unavailable inventory is not an empty group
      if (members === undefined) {
        this.publish(group.kind, 'activation_pending', 'inventory_unavailable');
        return;
      }
      let reason: AutomationStatus['reason'];
      const remaining: Intent['members'] = [];
      // process only members present before the install
      for (const member of intent.members) {
        const active = members.find(candidate => candidate.id === member.id);
        // an agent no longer in the managed inventory has nothing to restart
        if (active === undefined) continue;
        const target = activationTarget(member, installed);
        const actual = active.version === undefined ? null : valid(active.version);
        // do not compare unrelated programs or retire an unverified source
        if (target === undefined || target.kind !== active.versionKind || !sameInstallationRoots(active.installationRoots, member.installationRoots)) {
          reason ??= active.state === 'question' ? 'pending_question' : 'restart_deferred';
          remaining.push(member);
          continue;
        }
        // never retire a changed generation or treat unverified replacement as completion
        if (active.generation !== member.generation) {
          // require a live successor at the floor for its own program
          if (active.state !== 'idle' || actual === null || gt(target.minimumVersion, actual)) {
            reason ??= 'restart_deferred';
            remaining.push(member);
          }
          continue;
        }
        // leave waiting questions natively answerable on the original process
        if (active.state !== 'idle' || member.version !== undefined && valid(member.version) !== actual || !this.options.enabled() || this.closed) {
          reason ??= active.state === 'question' ? 'pending_question' : active.state === 'working' ? 'working' : 'restart_deferred';
          remaining.push(member);
          continue;
        }
        this.publish(group.kind, 'restarting');
        // keep a deferred original holder for another exact attempt
        if (!await reservation.activate(active, target).catch(() => false)) {
          reason ??= 'restart_deferred';
          remaining.push(member);
        }
      }
      // keep each ineligible original holder durable across controller restarts
      if (remaining.length > 0) {
        // avoid rewriting identical state and fsyncing on every idle poll
        if (remaining.length !== intent.members.length) await this.save({ ...intent, members: remaining });
        this.publish(group.kind, 'activation_pending', reason);
      } else {
        await this.save(intent, true);
        this.publish(group.kind, 'complete');
      }
    } finally {
      reservation.release();
    }
  }

  // hold the selected managed scope from the last idle observation through settlement
  private async install(group: AutomationGroup, previous: string): Promise<void> {
    const reservation = await this.reserve(group, 'install').catch(() => undefined);
    // do not attempt an installation without exclusive RAC admission
    if (reservation === undefined) {
      this.publish(group.kind, 'waiting', 'reservation_busy');
      return;
    }
    // an already blocked inventory must not acquire exclusive agent admission
    if ('blocked' in reservation) {
      this.publish(group.kind, 'waiting', reservation.blocked);
      return;
    }
    let retained = false;
    try {
      const inventory = await reservation.inspect().catch(() => undefined);
      const blocked = installBlock(group, inventory);
      // defer over active or unknown holders and unpreservable questions
      if (blocked !== undefined || inventory === undefined || this.closed || !this.options.enabled()) {
        this.publish(group.kind, 'waiting', blocked);
        return;
      }
      const intent: Intent = {
        // retain scope hashes without persisting private canonical package paths
        group: { key: group.key, kind: group.kind, kinds: [...group.kinds], preservesRunning: group.preservesRunning,
          installationRoots: group.installationRoots?.slice(), affectedRoots: group.affectedRoots?.slice() },
        members: inventory.map(sourceMember),
        job: randomBytes(12).toString('hex'), previous, state: 'preparing'
      };
      await this.save(intent);
      // abort a persisted intent that has not started if the controller closes or policy changes
      if (this.closed || !this.options.enabled()) {
        await this.save(intent, true);
        return;
      }
      this.reservations.set(group.key, reservation);
      retained = true;
      // reacquire fresh scope and activity immediately before the existing installer takes effect
      const check = async (): Promise<boolean> => {
        // while settling shutdown never start a new automatic host effect
        if (this.closed || !this.options.enabled() || this.reservations.get(group.key) !== reservation) return false;
        const qualified = (await this.resolve()).get(group.kind);
        // reject changed package scope or changed supported updater shape
        if (qualified?.key !== group.key || !sameInstallationRoots(qualified.installationRoots, group.installationRoots)
            || !sameInstallationRoots(qualified.affectedRoots, group.affectedRoots)) return false;
        const fresh = await reservation.inspect().catch(() => undefined);
        return !this.closed && this.options.enabled() && fresh !== undefined && installBlock(group, fresh) === undefined && sameHolders(intent.members, fresh);
      };
      // persist possible dispatch before permitting the service to clear its prepared marker
      const admit = async (): Promise<boolean> => {
        // a changed controller or policy cannot authorize a staged preflight
        if (this.closed || !this.options.enabled() || this.reservations.get(group.key) !== reservation) return false;
        await this.save({ ...intent, state: 'installing' });
        return !this.closed && this.options.enabled();
      };
      const started = await this.options.updates.startAutomaticUpdate!(group.kind, intent.job, check, admit).catch(() => undefined);
      // only explicit refusals establish that there was no handoff
      if (started?.outcome === 'busy' || started?.outcome === 'unavailable') {
        await this.save(intent, true);
        this.publish(group.kind, started.outcome === 'busy' ? 'waiting' : 'deferred', started.outcome === 'busy' ? 'reservation_busy' : 'scope_unproven');
        this.release(group.key);
      } else if (started === undefined || started.outcome === 'failed' || started.job.id !== intent.job) {
        this.publish(group.kind, 'uncertain', 'installer_unconfirmed');
      } else this.publish(group.kind, 'installing');
    } finally {
      // retain the exact reservation when an installer effect may still be running
      if (!retained) reservation.release();
    }
  }

  // sweep tracked effects before admitting new work for any known installation
  private async cycle(): Promise<void> {
    await this.initialize();
    // reject malformed journal or closed scheduler without adding any effect
    if (this.storageUnavailable || this.closed) return;
    await this.recoverInstallers();
    // recover shared writers before admitting a separately managed publication
    if (![...this.intents.values()].some(intent => intent.state === 'installing' || intent.state === 'preparing'
        || intent.group.kind === 'omx' && (intent.state === 'activation_pending' || intent.state === 'uncertain'))) await this.options.managedOmx?.tick();
    // disabled automation observes in-flight jobs but does not schedule probes or activation
    if (!this.options.enabled() || this.options.updates.scopedStatus === undefined || this.options.updates.startAutomaticUpdate === undefined
        || this.options.updates.cancelAutomaticPreparation === undefined) return;
    const groups = await this.resolve().catch(() => new Map<AgentKind, AutomationGroup>());
    const now = Date.now();
    // discard expired settled failures before looking for overlapping intents
    for (const intent of [...this.intents.values()]) {
      // preserve backoff and never discard an unsettled effect
      if (intent.state === 'failed' && (intent.retryAt ?? 0) <= now) await this.save(intent, true);
    }
    // resume exact stored activations, not installs, after controller restart
    for (const intent of [...this.intents.values()]) {
      // installers and failed attempts have separate disposition
      if (intent.state !== 'activation_pending') continue;
      // managed enrollment cannot inherit an older unrestricted omx activation
      if (intent.group.kind === 'omx' && this.options.adapters.omx?.updates?.managedOmx !== undefined) {
        this.publish('omx', 'uncertain', 'scope_changed');
        continue;
      }
      // a changed installation binding never grants takeover authority
      const current = groups.get(intent.group.kind);
      if (current?.key !== intent.group.key || !sameInstallationRoots(current.installationRoots, intent.group.installationRoots)
          || !sameInstallationRoots(current.affectedRoots, intent.group.affectedRoots)) {
        this.publish(intent.group.kind, 'activation_pending', 'scope_changed');
        continue;
      }
      await this.activate(intent);
    }
    // one possible installer admission remains globally serialized by the durable service
    if ([...this.intents.values()].some(intent => intent.state === 'installing' || intent.state === 'preparing')) return;
    const cancelled = new Set(this.cancelledPreparations);
    this.cancelledPreparations.clear();
    // poll supported groups only, leaving pinned and opaque updater kinds untouched
    for (const kind of this.candidateKinds) {
      const group = groups.get(kind);
      // unknown updaters remain available only through manual routes
      if (group === undefined) {
        this.publish(kind, 'deferred', 'scope_unproven');
        continue;
      }
      // defer a recovered cancellation until the next ordinary scheduling pass
      if (cancelled.has(group.key)) continue;
      const pending = this.intents.get(group.key) ?? [...this.intents.values()].find(intent => overlappingInstallations(intent.group, group));
      // a changed scope cannot supersede unresolved activation or install provenance
      if (pending !== undefined && pending.group.key !== group.key) {
        this.publish(kind, 'deferred', 'scope_changed');
        continue;
      }
      // do not install while a group is still activating or an uncertain outcome remains
      if (pending?.state === 'activation_pending') {
        // display the shared blocker for sibling updaters without replacing the owner's detailed reason
        if (pending.group.kind !== kind) this.publish(kind, 'activation_pending', 'reservation_busy');
        continue;
      }
      // require operator reconciliation of an unconfirmed installer rather than replaying it
      if (pending?.state === 'uncertain') {
        this.publish(kind, 'uncertain', 'installer_unconfirmed');
        continue;
      }
      // delay automatic retry after a confirmed failed attempt
      if (pending?.state === 'failed' && (pending.retryAt ?? 0) > Date.now()) continue;
      // stop the loop when the effective policy or controller changes
      if (!this.options.enabled() || this.closed) return;
      const current = await this.options.updates.scopedStatus(kind).catch(() => undefined);
      // report version unavailability without touching the installer
      if (current === undefined || current.error !== undefined || current.currentVersion === undefined) this.publish(kind, 'deferred', 'version_check_failed');
      else if (current.updateAvailable) await this.install(group, current.currentVersion);
      else if (this.states.get(kind)?.state !== 'complete') this.publish(kind, 'current');
      // subsequent disjoint groups will be considered after settlement
      if ([...this.intents.values()].some(intent => intent.state === 'installing' || intent.state === 'preparing')) return;
    }
  }
}
