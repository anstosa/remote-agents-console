import { createHash, randomUUID } from 'node:crypto';
import { gte, valid } from 'semver';
import { z } from 'zod';
import type { AgentKind } from './adapters/types.js';
import type { AgentUpdateStatus } from './agent-updates/service.js';
import { isFullGitSha } from './git/revision.js';
import type { GuardedNotificationStart } from './notification-delivery.js';
import type { ServerUpdatePreview } from './server-admin/service.js';
import { readBounded, writePrivate } from './settings/files.js';
import { systemUpdateRoute, systemUpdateSlots, systemUpdateTag, type SystemUpdateNotification, type SystemUpdateSlot, type SystemUpdateSnapshot } from './system-update-events.js';

type DeliveryState = 'pending' | 'claimed' | 'settled';
type UpdateComparison = { fingerprint: string; title: string; body: string; version?: string };
export type UpdateNotificationOutcome = { outcome: 'not-sent' | 'accepted' | 'ambiguous'; attempted?: boolean };
type UpdateNotificationOptions = {
  file: string;
  channel: 'browser' | 'join' | 'disabled';
  autoUpdate: boolean;
  statuses: () => Promise<AgentUpdateStatus[]>;
  updatePreview: () => Promise<ServerUpdatePreview | undefined>;
  deliver: (message: SystemUpdateNotification, guard: GuardedNotificationStart) => Promise<UpdateNotificationOutcome>;
  intervalMs?: number;
};

const intervalMs = 15 * 60_000;
const maximumStateBytes = 8_192;
const agentLabels: Record<AgentKind, string> = { codex: 'Codex', omx: 'OMX', claude: 'Claude', pi: 'Pi', opencode: 'OpenCode' };
const identifier = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
const targetSchema = z.object({
  id: identifier,
  fingerprint: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  delivery: z.enum(['pending', 'claimed', 'settled']),
  version: z.string().max(120).optional()
}).strict();
const slotSchema = z.object({
  slot: z.enum(systemUpdateSlots),
  revision: z.number().safe().int().positive(),
  target: targetSchema.optional()
}).strict();
const stateSchema = z.object({
  schemaVersion: z.literal(1),
  epoch: identifier,
  slots: z.array(slotSchema).max(systemUpdateSlots.length)
}).strict().refine(
  // reject competing histories for the same update source
  state => new Set(state.slots.map(entry => entry.slot)).size === state.slots.length
);
type StoredState = z.infer<typeof stateSchema>;
type SlotState = z.infer<typeof slotSchema>;

// identify the exact journal target in the expected delivery state
function deliveryTarget(state: StoredState | undefined, message: SystemUpdateNotification, delivery: DeliveryState): SlotState['target'] {
  // a replacement journal cannot authorize an older claim
  if (state?.epoch !== message.updateEpoch) return undefined;
  const target = state.slots.find(entry => entry.slot === message.updateSlot && entry.revision === message.updateRevision)?.target;
  return target?.id === message.updateTarget && target.delivery === delivery ? target : undefined;
}

// keep comparison evidence separate from presentation content
function fingerprint(...versions: string[]): string {
  return createHash('sha256').update(JSON.stringify(versions)).digest('base64url');
}

// accept only bounded version text from a complete comparison
function knownVersion(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 120 && !/[\u0000-\u001f\u007f]/u.test(value);
}

// distinguish a resolved agent update from a missing or failed probe
function agentComparison(status: AgentUpdateStatus | undefined): UpdateComparison | null | undefined {
  // retain the last confirmed target on incomplete evidence
  if (status === undefined || status.error !== undefined || !knownVersion(status.currentVersion) || !knownVersion(status.latestVersion)) return undefined;
  // clear only a verified comparison with no update
  if (!status.updateAvailable) return null;
  const { currentVersion, latestVersion } = status;
  const versions = `${currentVersion} -> ${latestVersion}`;
  return {
    fingerprint: fingerprint(currentVersion, latestVersion),
    title: `${agentLabels[status.kind]} update available`,
    body: status.pinned === true ? `${versions}: Pi is bundled in RAC; submit a local pin-update prompt from the launcher` : versions,
    version: latestVersion
  };
}

// alert only for a confirmed upstream commit range
function racComparison(preview: ServerUpdatePreview | undefined): UpdateComparison | null | undefined {
  // keep unavailable or malformed previews from clearing the target
  if (preview === undefined || !isFullGitSha(preview.targetSha) || !Number.isSafeInteger(preview.commitCount) || preview.commitCount < 0) return undefined;
  // a rebuild retry is available through the UI without an upstream alert
  if (!preview.available || preview.commitCount === 0) return null;
  return {
    fingerprint: fingerprint(preview.targetSha),
    title: 'Remote Agent Console update available',
    body: `${preview.commitCount} ${preview.commitCount === 1 ? 'commit' : 'commits'} upstream`
  };
}

// record a comparison without reserving a provider attempt
function observeSlot(slot: SystemUpdateSlot, previous: SlotState | undefined, comparison: UpdateComparison | null | undefined): SlotState | undefined {
  // a failed read never sends or retires a previous comparison
  if (comparison === undefined) return previous;
  // leave a completed reconciliation tombstone unchanged
  if (comparison === null && previous?.target === undefined) return previous;
  // retain eligibility while filling in the target version for older journals
  if (comparison !== null && previous?.target?.fingerprint === comparison.fingerprint) {
    return comparison.version !== undefined && previous.target.version === undefined
      ? { ...previous, target: { ...previous.target, version: comparison.version } }
      : previous;
  }
  const revision = (previous?.revision ?? 0) + 1;
  // prevent an invalid revision from escaping into storage or a worker envelope
  if (!Number.isSafeInteger(revision)) throw new Error('update_revision_exhausted');
  // a change or resolution advances only this slot
  if (comparison === null) return { slot, revision };
  return { slot, revision, target: { id: randomUUID(), fingerprint: comparison.fingerprint, delivery: 'pending', ...(comparison.version === undefined ? {} : { version: comparison.version }) } };
}

// resolve independent probes without letting one unavailable source reject the other
async function sample<T>(probe: () => Promise<T>): Promise<T | undefined> {
  try { return await probe(); }
  catch { return undefined; }
}

// own unattended update detection and durable delivery eligibility
export class UpdateNotificationObserver {
  private state?: StoredState;
  private unavailable = false;
  private running?: Promise<void>;
  private mutations = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private enrollmentPending = false;
  private installCheckPending = false;
  private readonly installRevisions = new Map<SystemUpdateSlot, number>();
  private closed = false;

  // retain the boot-effective channel for every comparison
  constructor(private readonly options: UpdateNotificationOptions) {}

  // begin one coalescing poll independently of browser connections
  start(): void {
    // avoid opening additional timers or restarting a closed observer
    if (this.closed || this.timer !== undefined) return;
    this.timer = setInterval(() => { void this.tick(); }, this.options.intervalMs ?? intervalMs);
    this.timer.unref();
    void this.tick();
  }

  // stop admitting new sends and wait for bounded in-flight work
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.running;
    await this.mutations;
  }

  // recheck pending updates after enrollment, including races with an active poll
  recheck(): void {
    // an enrollment request does not activate a stopped or fixture-only observer
    if (this.closed || this.timer === undefined || this.unavailable) return;
    // wait for the active poll to settle any late no-send result
    if (this.running !== undefined) {
      this.enrollmentPending = true;
      return;
    }
    // avoid extra host probes when there is no eligible work to deliver
    if (this.state?.slots.some(entry => entry.target?.delivery === 'pending') === true) void this.tick();
  }

  // coalesce boot, periodic and enrollment-triggered checks
  tick(): Promise<void> {
    // stop if the update state cannot prove delivery eligibility
    if (this.closed || this.unavailable) return Promise.resolve();
    this.running ??= this.observe().finally(() => {
      this.running = undefined;
      const installCheck = this.installCheckPending;
      const enrollment = this.enrollmentPending;
      this.installCheckPending = false;
      this.enrollmentPending = false;
      // prefer a fresh comparison for a legacy journal after installation
      if (installCheck) void this.tick();
      else if (enrollment) this.recheck();
    });
    return this.running;
  }

  // retire a target when a durable installer receipt proves its release is installed
  async observeInstalled(status: AgentUpdateStatus): Promise<void> {
    // incomplete or unrelated evidence cannot change notification state
    if (this.closed || this.options.autoUpdate || status.error !== undefined || !knownVersion(status.currentVersion)) return;
    const installed = valid(status.currentVersion);
    // keep the saved registry comparison when the installed version cannot be ordered
    if (installed === null) return;
    const slot: SystemUpdateSlot = `agent:${status.kind}`;
    this.installRevisions.set(slot, (this.installRevisions.get(slot) ?? 0) + 1);
    const refresh = await this.mutate(async () => {
      // wait for the preceding writer before reading the current target
      if (this.closed) return false;
      const state = await this.load();
      const entry = state.slots.find(candidate => candidate.slot === slot);
      // there is no outstanding target to retire
      if (entry?.target === undefined) return false;
      const target = entry.target.version === undefined ? null : valid(entry.target.version);
      // an older journal needs a complete new comparison to decide resolution
      if (target === null) return true;
      // a successful install of an older release cannot clear a newer target
      if (gte(installed, target)) {
        const resolved = observeSlot(slot, entry, null)!;
        await this.persist({ ...state, slots: state.slots.map(candidate => candidate.slot === slot ? resolved : candidate) });
      }
      return false;
    });
    // coalesce the legacy fallback with an active comparison
    if (refresh) {
      // let an older probe settle before sampling a fresh comparison
      if (this.running === undefined) void this.tick();
      else this.installCheckPending = true;
    }
  }

  // expose only source identities and tombstones for authenticated reconciliation
  snapshot(): SystemUpdateSnapshot | undefined {
    const state = this.state;
    // leave clients on their existing state when storage is unavailable
    if (state === undefined || this.unavailable) return undefined;
    return {
      schemaVersion: 1,
      epoch: state.epoch,
      slots: state.slots.map(({ slot, revision, target }) => ({ slot, revision, ...(target === undefined ? {} : { targetId: target.id }) }))
    };
  }

  // create or load a private journal without resetting uncertain claims
  private async load(): Promise<StoredState> {
    // only one observation owns the in-memory state
    if (this.state !== undefined) return this.state;
    const raw = await readBounded(this.options.file, true, true, maximumStateBytes);
    // preserve the persistent epoch and unfinished delivery claims on restart
    if (raw !== undefined) return (this.state = stateSchema.parse(JSON.parse(raw)));
    const fresh: StoredState = { schemaVersion: 1, epoch: randomUUID(), slots: [] };
    await this.persist(fresh);
    return fresh;
  }

  // publish state before changing the current snapshot
  private async persist(state: StoredState): Promise<void> {
    await writePrivate(this.options.file, JSON.stringify(state));
    this.state = state;
  }

  // serialize journal changes independently of provider responses
  private mutate<T>(write: () => Promise<T>): Promise<T | undefined> {
    const result = this.mutations.then(async () => {
      // a failed write may have published bytes without confirming durability
      if (this.unavailable) return undefined;
      try { return await write(); }
      catch {
        this.unavailable = true;
        console.warn('[notifications] Update comparison state is unavailable.');
        return undefined;
      }
    });
    this.mutations = result.then(() => undefined);
    return result;
  }

  // sample host versions without holding the journal frontier
  private async observe(): Promise<void> {
    const state = await this.mutate(() => this.load());
    // avoid probing after close starts
    if (this.closed || state === undefined) return;
    const installRevisions = new Map(this.installRevisions);
    const [statuses, preview] = await Promise.all([
      this.options.autoUpdate ? undefined : sample(this.options.statuses),
      sample(this.options.updatePreview)
    ]);
    const dispatches = await this.mutate(() => this.recordComparisons(statuses, preview, installRevisions));
    await Promise.all((dispatches ?? []).map(message => this.dispatch(message, installRevisions.get(message.updateSlot))));
  }

  // update the inventory before making any eligible work available for dispatch
  private async recordComparisons(statuses: AgentUpdateStatus[] | undefined, preview: ServerUpdatePreview | undefined, installRevisions: ReadonlyMap<SystemUpdateSlot, number>): Promise<SystemUpdateNotification[]> {
    // a late probe cannot start delivery after closing
    if (this.closed) return [];
    const state = await this.load();
    const slots = new Map(state.slots.map(entry => [entry.slot, entry]));
    const dispatches: SystemUpdateNotification[] = [];
    let changed = false;
    // project only the fixed source inventory, even if a probe returns duplicates
    for (const slot of systemUpdateSlots) {
      // a completed installer supersedes samples started before its receipt
      if (installRevisions.get(slot) !== this.installRevisions.get(slot)) continue;
      const prior = slots.get(slot);
      const comparison = slot === 'rac' ? racComparison(preview) : this.options.autoUpdate ? null : agentComparison(statuses?.find(status => `agent:${status.kind}` === slot));
      const next = observeSlot(slot, prior, comparison);
      // unavailable slots keep their existing state
      if (next === undefined) continue;
      // retain an unchanged comparison without another journal write
      if (next !== prior) {
        changed = true;
        slots.set(slot, next);
      }
      // dispatch only pending work with a complete current comparison
      if (comparison == null || next.target?.delivery !== 'pending') continue;
      dispatches.push({
        kind: 'update',
        schemaVersion: 1,
        updateSlot: slot,
        updateEpoch: state.epoch,
        updateRevision: next.revision,
        updateTarget: next.target.id,
        title: comparison.title,
        body: comparison.body,
        tag: systemUpdateTag(slot),
        url: systemUpdateRoute(slot)
      });
    }
    // persist all changed identities, with unsent targets still pending
    if (changed) await this.persist({ ...state, slots: [...slots.values()] });
    return dispatches;
  }

  // update only the exact target still holding the expected eligibility state
  private async transitionDelivery(message: SystemUpdateNotification, previous: DeliveryState, delivery: DeliveryState): Promise<boolean> {
    const state = await this.load();
    const target = deliveryTarget(state, message, previous);
    // a late dispatch or result cannot revive a resolved or replaced target
    if (target === undefined) return false;
    await this.persist({ ...state, slots: state.slots.map(entry => entry.slot === message.updateSlot ? { ...entry, target: { ...target, delivery } } : entry) });
    return true;
  }

  // claim one update just before handoff, then settle outside the writer queue
  private async dispatch(message: SystemUpdateNotification, installRevision: number | undefined): Promise<void> {
    // recheck after the durable write because close or installer evidence can arrive during it
    const current = () => !this.closed && this.installRevisions.get(message.updateSlot) === installRevision;
    const started = await this.mutate(async () => {
      // leave work pending if we can prove the attempt never started
      if (!current() || !await this.transitionDelivery(message, 'pending', 'claimed')) return undefined;
      return { delivery: current() ? this.attempt(message) : Promise.resolve('pending' as const) };
    });
    // no claim was acquired for this dispatch
    if (started === undefined) return;
    const outcome = await started.delivery;
    await this.mutate(() => this.transitionDelivery(message, 'claimed', outcome));
  }

  // preserve eligibility only when the delivery route permits another attempt
  private async attempt(message: SystemUpdateNotification): Promise<DeliveryState> {
    try {
      const { outcome, attempted } = await this.options.deliver(message, start => this.mutate(async () => {
        // serialize post admission behind any pending installer tombstone
        if (this.closed || deliveryTarget(this.state, message, 'claimed') === undefined) return undefined;
        // the exact target check and request initiation share one mutation turn
        return { result: start() };
      }));
      // require explicit proof that apprise never started a request
      return outcome === 'not-sent' && (this.options.channel === 'browser' || attempted === false) ? 'pending' : 'settled';
    } catch {
      // an exception alone does not prove no provider accepted the request
      return 'settled';
    }
  }
}
