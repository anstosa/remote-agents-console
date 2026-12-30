import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { observedInstallationRoots } from '../agent-updates/automation-scope.js';
import { qualifyManagedOmxLaunch, stockOmxInitializerCommand, type ManagedOmxNativeEvidence, type ManagedOmxQualification } from '../agent-updates/managed-omx-runtime.js';
import { structuredAdapterFor } from '../adapters/registry.js';
import type { AdapterConfigs } from '../adapters/types.js';
import type { Place } from '../places/places.js';
import type { NativeLaunchSecurity } from '../launch/options-types.js';
import { nativeStockOmxLaunchContext, nativeStockOmxProcessSpec, type NativeStockOmxProcessSpec } from '../adapters/native-codex-launch.js';
import type { NativeCodexHostEvidence } from '../adapters/native-codex-host-evidence.js';
import type { NativeCodexManifestDiscovery } from '../adapters/native-codex-manifest.js';
import type { NativeHookTrustService } from '../agent-compatibility/hook-trust.js';
import { NativeQuestionAdmissionError, type NativeQuestionCompatibilityService } from '../agent-compatibility/service.js';
import type { NativeQuestionLaunchContext, NativeQuestionProcessCompatibility, NativeQuestionReadiness } from '../agent-compatibility/contracts.js';
import { bindNativeAnswerJournal } from './native-answer-binding.js';
import type { NativeAnswerJournal } from './native-answer-journal.js';
import { createCodexAgentClient } from './codex-agent.js';
import { clientOver, type HolderRef, type StructuredLaunch, type StructuredProcess } from './structured-agents.js';
import { type HolderHello, type LineChannel, type ModelSetting, type StockOmxForkBoundary, type StructuredEvent } from './structured.js';
import { bindStockOmxOwnerActivation, stockOmxTrustedInventory, type StockOmxActivation, type StockOmxForkReceipt } from './stock-omx-activation.js';
import type { StockOmxDeviceLoginDriver } from './stock-omx-device-login.js';
import type { StockOmxSandboxProbeDriver } from './stock-omx-sandbox-probe.js';
import type { StockOmxWorkflowCancelDriver } from './stock-omx-workflow-cancel.js';
import type { StockOmxHostCapture } from './stock-omx-host-capture.js';
import { StockOmxConversationSnapshotChanged, StockOmxConversationWriteConflict, type StockOmxConversationRecord, type StockOmxConversationStore, type StockOmxRetirementProof } from './stock-omx-conversation-store.js';
import { validStockOmxHolderControl, type StockOmxHolderControl, type StockOmxLaunchChoice, type StockOmxRuntimeProvider, type StockOmxStartupCloseResult, type StockOmxStartupIntent, type StockOmxStartupRecovery } from './stock-omx-provider-contract.js';
import { NativeStructuredLaunchError } from './native-launch-error.js';
import { StockOmxHolderRetirementError } from './stock-omx-holder-control.js';
import { stockOmxActiveReceiptBinding, type StockOmxLaunchAttempt, type StockOmxLaunchAttemptSnapshot } from './stock-omx-launch-attempt.js';
import type { StockOmxLifecycleObservation } from './stock-omx-observation.js';
import type { StockOmxOwnerReceipt } from './stock-omx-owner.js';

type StockConnection = { holder: HolderRef; connected: { channel: LineChannel; hello: HolderHello } };

const maxStartupRecoveryAttempts = 4;

// the fixed host holder implementation owns exact process creation and retirement, not this router
export interface StockOmxOwnerLifecycle {
  reserve?(place: Place, agentId: string, spec: NativeStockOmxProcessSpec): Promise<StockOmxLaunchAttempt | undefined>;
  releaseAttempt?(attempt: StockOmxLaunchAttempt): Promise<void>;
  publishForAttempt?(attempt: StockOmxLaunchAttempt, publish: () => Promise<boolean>): Promise<boolean>;
  /** Reconcile only terminal prepared pointers under the successor's exact armed claim. */
  prepareForLaunch?(root: StockOmxConversationRecord, place: Place, spec: NativeStockOmxProcessSpec, attempt: StockOmxLaunchAttempt): Promise<boolean>;
  recoverPrepared?(root: StockOmxConversationRecord, workspace: string, holder?: HolderRef): Promise<StockOmxLaunchAttemptSnapshot | undefined>;
  open(place: Place, agentId: string, spec: NativeStockOmxProcessSpec, attempt?: StockOmxLaunchAttempt): Promise<StockConnection | undefined>;
  attach(holder: HolderRef, signal?: AbortSignal): Promise<StockConnection['connected'] | undefined>;
  close(holder: HolderRef, root: StockOmxConversationRecord, workspace?: string): Promise<void>;
  retired(root: StockOmxConversationRecord, workspace?: string): Promise<StockOmxRetirementProof | undefined>;
  forkCreator(place: Place, root: StockOmxConversationRecord, boundary: StockOmxForkBoundary): Promise<StockOmxForkReceipt | undefined>;
}

/** Fixture-only proof context for one already committed contained owner. */
export type StockOmxDeviceLoginQualification = Readonly<{
  agentId: string;
  threadId: string;
  ownerReceiptSha256: `sha256:${string}`;
  driver: StockOmxDeviceLoginDriver;
}>;

/** Fixture-only machine checkpoint context for one exact committed no-model owner. */
export type StockOmxSandboxProbeQualification = Readonly<{
  agentId: string;
  threadId: string;
  ownerReceiptSha256: `sha256:${string}`;
  driver: StockOmxSandboxProbeDriver;
}>;

/** Fixture-only cancellation context for the independently retained stopped owner. */
export type StockOmxWorkflowCancelQualification = Readonly<{
  agentId: string;
  threadId: string;
  ownerReceiptSha256: `sha256:${string}`;
  driver: StockOmxWorkflowCancelDriver;
}>;

export type StockOmxProviderDependencies = Readonly<{
  configs: AdapterConfigs;
  hostCheckout: string;
  store: StockOmxConversationStore;
  compatibility: NativeQuestionCompatibilityService;
  manifest: NativeCodexManifestDiscovery;
  evidence: NativeCodexHostEvidence;
  capture: StockOmxHostCapture;
  journal: NativeAnswerJournal;
  lifecycle: StockOmxOwnerLifecycle;
  hookTrust?: NativeHookTrustService;
  containedLaunches?: boolean;
  collectManagedUpdate?: (context: NativeQuestionLaunchContext) => Promise<ManagedOmxNativeEvidence | undefined>;
  trustManagedUpdate?: (context: NativeQuestionLaunchContext, expectedReleaseProgram: string, authorize: () => boolean,
    arm: (selection: Readonly<Record<string, string>>) => Promise<boolean>) => Promise<boolean>;
  qualifyDeviceLogin?: (context: StockOmxDeviceLoginQualification) => Promise<void>;
  qualifySandboxProbe?: (context: StockOmxSandboxProbeQualification) => Promise<void>;
  qualifyWorkflowCancel?: (context: StockOmxWorkflowCancelQualification) => Promise<void>;
  observeLifecycle?: (receipt: StockOmxLifecycleObservation) => void;
}>;

// derive only the exact metadata stored for the current prepared or committed root
function control(record: StockOmxConversationRecord): StockOmxHolderControl {
  return { schema: 'rac-stock-omx-holder/v1', rootId: record.rootId, rootPath: record.rootPath,
    reservationId: record.reservationId, generation: record.generation, ...(record.owner === null ? {} : { owner: record.owner }) };
}

// a readable Codex rollout does not establish a registered stock OMX root
function resumeRoot(records: readonly StockOmxConversationRecord[], conversation: string): StockOmxConversationRecord {
  const selected = records.find(record => record.threadId === conversation);
  // an external thread is never adopted as a genuine stock continuation
  if (selected === undefined) throw new NativeStructuredLaunchError('omx_stock_resume_unowned');
  return selected;
}

// retired history is startup evidence only for its exact resume conversation
function hasStartupAgentEvidence(record: StockOmxConversationRecord, agentId: string, intent: StockOmxStartupIntent): boolean {
  const exactResume = intent.operation === 'resume' && record.threadId === intent.conversation;
  return (exactResume || record.phase !== 'committed' || record.retirement == null)
    && (record.preparedAgentId === agentId || record.launchAttempt?.agentId === agentId);
}

// recognize only an already retired owner from the validated store snapshot
function retiredResume(records: readonly StockOmxConversationRecord[], agentId: string, intent: StockOmxStartupIntent): Extract<StockOmxStartupRecovery, { state: 'retired-owner' }> | undefined {
  const conversation = intent.conversation;
  // an unresolved or fresh launch cannot borrow history
  if (intent.operation !== 'resume' || conversation === undefined) return undefined;
  const [root, competing] = records.filter(record => hasStartupAgentEvidence(record, agentId, intent));
  // any other unresolved launch or second mapping makes this intent ambiguous
  if (root === undefined || competing !== undefined || root.threadId !== conversation || root.phase !== 'committed'
      || root.owner === null || root.retirement == null || root.launchAttempt !== undefined && root.launchAttempt.agentId !== agentId
      || records.some(record => record !== root && record.threadId === conversation)) return undefined;
  return { state: 'retired-owner', conversation };
}

// bind one retained RAC holder to the same durable contained launch selected by the root
function exactAttempt(holder: HolderRef, record: StockOmxConversationRecord, required: boolean): boolean {
  const holderAttempt = holder.stockOmxAttempt;
  const recordAttempt = record.launchAttempt;
  // legacy diagnostic roots remain uncontained only when neither side claims an attempt
  if (holderAttempt === undefined || recordAttempt === undefined) return !required && holderAttempt === undefined && recordAttempt === undefined;
  return isDeepStrictEqual(holderAttempt, recordAttempt)
    && holder.stockOmxHolder !== undefined && isDeepStrictEqual(holderAttempt.endpoint, holder.stockOmxHolder)
    && holderAttempt.agentId === holder.agentId && holderAttempt.endpoint.stateRoot === join(record.rootPath, '.omx', 'state');
}

// an archived exact attempt can be acknowledged again after a RAC write failure
function settledStagedPreparation(holder: HolderRef, records: readonly StockOmxConversationRecord[]): boolean {
  const provisional = holder.stockOmx;
  const attempt = holder.stockOmxAttempt;
  // only the exact staged holder and its unclaimed successor can reuse settlement
  if (provisional === undefined || provisional.owner !== undefined || attempt === undefined || attempt.agentId !== holder.agentId
      || !isDeepStrictEqual(attempt.endpoint, holder.stockOmxHolder)) return false;
  return records.filter(record => record.rootId === provisional.rootId && record.rootPath === provisional.rootPath
    && record.reservationId === provisional.reservationId && record.phase === 'prepared' && record.owner === null
    && record.claimedBy === undefined && record.launchAttempt === undefined && record.generation === provisional.generation + 1
    && attempt.endpoint.stateRoot === join(record.rootPath, '.omx', 'state')
    && isDeepStrictEqual(record.retiredPreparations?.at(-1)?.attempt, attempt)).length === 1;
}

// project stock compatibility refusals into the same fixed launch-stage contract as direct native starts
function admissionRefusal(error: NativeQuestionAdmissionError): NativeQuestionAdmissionError | NativeStructuredLaunchError {
  // hook trust remains an operator-remediable admission result at the HTTP boundary
  if (error.reason === 'omx_hook_trust_required') return error;
  return new NativeStructuredLaunchError(error.reason === 'host_bridge_build_mismatch' || error.reason === 'omx_workflow_launch_unproved' ? error.reason
    : error.reason === 'installed_context_changed' ? 'native_admission_changed'
      : error.reason === 'compatibility_store_unavailable' ? 'native_admission_store_unavailable'
        : error.reason === 'compatibility_probe_unavailable' ? 'native_admission_probe_unavailable'
          : 'native_admission_refused');
}

// match the private supervisor's sorted compact JSON receipt digest
function canonicalJson(value: unknown): string {
  // JSON scalar encoding is already canonical for the retained receipt types
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  // arrays preserve their receipt-defined order while canonicalizing nested objects
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  const object = value as Record<string, unknown>;
  const fields: string[] = [];
  // object keys use the same lexical ordering as Python sort_keys
  for (const key of Object.keys(object).sort()) {
    // undefined is absent under JSON object semantics
    if (object[key] === undefined) continue;
    fields.push(`${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  }
  return `{${fields.join(',')}}`;
}

// bind the callback request to the exact committed owner receipt
export function stockOmxOwnerReceiptDigest(owner: StockOmxOwnerReceipt): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(canonicalJson(owner)).digest('hex')}`;
}

/** Concrete orchestration for a fully qualified stock provider. Not enabled by default. */
export class StockOmxProvider implements StockOmxRuntimeProvider {
  private recoveryStoreTail: Promise<void> = Promise.resolve();

  // dependencies are host-owned typed services, never user-supplied commands or paths
  constructor(private readonly deps: StockOmxProviderDependencies) {}

  // normalize only the generated root coordinate for reusable metadata admission
  private spec(root: string, place: Pick<Place, 'responseOrigin'>, model?: ModelSetting, security?: NativeLaunchSecurity): NativeStockOmxProcessSpec {
    return nativeStockOmxProcessSpec(this.deps.configs, { omxRoot: root, hostCheckout: this.deps.hostCheckout,
      ...(model === undefined ? {} : { model }), ...(security === undefined ? {} : { security }),
      ...(place.responseOrigin === undefined ? {} : { responseOrigin: place.responseOrigin }) });
  }

  // preflight context uses the same spec builder as the actual independently owned launch
  launchContext(cwd: string, choice: StockOmxLaunchChoice): NativeQuestionLaunchContext {
    const spec = this.spec(join(this.deps.hostCheckout, '.data', 'structured', 'stock-omx-metadata-coordinate'), choice, choice.model, choice.security);
    return nativeStockOmxLaunchContext(cwd, spec, choice.security);
  }

  // keep readiness and admission on the same stock metadata service
  readiness(context: NativeQuestionLaunchContext): Promise<NativeQuestionReadiness> { return this.deps.compatibility.readiness('omx', context); }

  // admit managed inspection only for the exact enrolled stable runtime shape
  private managedUpdateCollector(): StockOmxProviderDependencies['collectManagedUpdate'] {
    const configured = this.deps.configs.omx;
    const enrollment = configured?.updates?.managedOmx;
    return enrollment !== undefined && this.deps.containedLaunches === true && configured?.setup === undefined
      && configured?.env.CODEX_HOME !== undefined && isAbsolute(configured.env.CODEX_HOME)
      && configured.program === join(enrollment.root, 'current/lib/node_modules/oh-my-codex/dist/cli/omx.js')
      && configured.env.XDG_CACHE_HOME === join(enrollment.root, 'current/cache')
      ? this.deps.collectManagedUpdate : undefined;
  }

  // qualify the same enrolled runtime selection used by ordinary worker launch
  async qualifyManagedUpdate(cwd: string, choice: StockOmxLaunchChoice, minimumVersion: string): Promise<ManagedOmxQualification | undefined> {
    const collect = this.managedUpdateCollector();
    // default or legacy stock paths cannot borrow managed activation capability
    if (collect === undefined) return undefined;
    try {
      const context = this.launchContext(cwd, choice);
      const qualified = await qualifyManagedOmxLaunch(context, minimumVersion, this.deps.compatibility, collect);
      // a changed launch choice cannot carry an earlier metadata generation into replacement
      return qualified !== undefined && isDeepStrictEqual(this.launchContext(cwd, choice), context) ? qualified : undefined;
    } catch { return undefined; }
  }

  // route only enrolled, presently authorized auto-trust through the incumbent broker
  async trustManagedUpdate(cwd: string, choice: StockOmxLaunchChoice, expectedReleaseProgram: string, authorize: () => boolean,
    arm: (selection: Readonly<Record<string, string>>) => Promise<boolean>): Promise<boolean> {
    if (this.managedUpdateCollector() === undefined || !authorize()) return false;
    const trust = this.deps.trustManagedUpdate;
    // when auto-trust is disabled, use only immutable read-only qualification
    if (trust === undefined) return true;
    try {
      const context = this.launchContext(cwd, choice);
      return await trust(context, expectedReleaseProgram, () => authorize() && isDeepStrictEqual(this.launchContext(cwd, choice), context), arm);
    } catch { return false; }
  }

  // consume a fresh lease only for the managed generation selected before retirement
  async admitManagedUpdate(place: Place, model: ModelSetting | undefined, security: NativeLaunchSecurity | undefined,
    expected: ManagedOmxQualification): Promise<NativeQuestionProcessCompatibility | undefined> {
    // a dormant or differently configured provider must leave the source holder alone
    if (this.managedUpdateCollector() === undefined) return undefined;
    let proof: NativeQuestionProcessCompatibility | undefined;
    let accepted = false;
    try {
      const choice = { ...(model === undefined ? {} : { model }), ...(security === undefined ? {} : { security }),
        ...(place.responseOrigin === undefined ? {} : { responseOrigin: place.responseOrigin }) };
      const context = this.launchContext(place.home, choice);
      const prepared = await this.deps.compatibility.prepareLaunch('omx', context);
      // never promote new or changed hooks on the update coordinator's behalf
      if (prepared.state !== 'admitted') return undefined;
      proof = await this.deps.compatibility.consumeLaunchAdmission(prepared.admission);
      accepted = proof.kind === 'omx' && proof.processLaunchGeneration === expected.generation && proof.contextClass === expected.contextClass
        && isDeepStrictEqual(this.launchContext(place.home, choice), context);
      return accepted ? proof : undefined;
    } catch { return undefined; }
    finally {
      // a refused proof must not retain a pin or authorize a worker launch
      if (proof !== undefined && !accepted) this.release(proof);
    }
  }

  // the compatibility service uses independent stock metadata discovery, not plain Codex admission
  async admit(place: Place, model?: ModelSetting, security?: NativeLaunchSecurity): Promise<NativeQuestionProcessCompatibility | undefined> {
    try {
      // reject an incompatible legacy setup before allocating any holder or workflow root
      const configured = this.deps.configs.omx;
      const codexHome = configured?.env.CODEX_HOME;
      if (this.deps.containedLaunches === true && (configured?.setup !== undefined || codexHome === undefined || !isAbsolute(codexHome) || /[\u0000-\u001f\u007f]/u.test(codexHome))) {
        throw new NativeStructuredLaunchError('omx_stock_launch_config_required');
      }
      const context = this.launchContext(place.home, { ...(model === undefined ? {} : { model }), ...(security === undefined ? {} : { security }), ...(place.responseOrigin === undefined ? {} : { responseOrigin: place.responseOrigin }) });
      // settle metadata-only tooling trust before issuing fresh compatibility evidence
      if (configured?.updates?.managedOmx === undefined) await this.deps.hookTrust?.autoTrust('omx', context);
      const prepared = await this.deps.compatibility.prepareLaunch('omx', context);
      if (prepared.state !== 'admitted') throw new NativeQuestionAdmissionError(prepared.readiness.state === 'unavailable' ? prepared.readiness.reason : 'invalid_admission', prepared.mismatch);
      return await this.deps.compatibility.consumeLaunchAdmission(prepared.admission);
    } catch (error) {
      // private discovery failures collapse to a reviewed content-free creation stage
      if (error instanceof NativeQuestionAdmissionError) {
        console.warn(`[native stock OMX launch] ${error.mismatch ?? `admission_${error.reason}`}`);
        throw admissionRefusal(error);
      }
      throw error;
    }
  }

  // release the same immutable compatibility proof lease
  release(proof: NativeQuestionProcessCompatibility): void { this.deps.compatibility.releaseLaunchProof(proof); }

  // reject an unowned target before the caller detaches its current writer
  async preflightResume(conversation: string, source?: HolderRef): Promise<void> {
    // unreadable routing metadata cannot establish ownership
    const { records } = await this.deps.store.snapshot().catch(() => { throw new NativeStructuredLaunchError('omx_workflow_launch_unproved'); });
    const selected = resumeRoot(records, conversation);
    // the exact same owner is still live here and is retired only after preflight
    if (source?.stockOmx?.owner?.threadId === conversation
        && (await this.exactRoot(source, conversation, records) !== selected || !isDeepStrictEqual(source.stockOmx, control(selected)))) {
      throw new NativeStructuredLaunchError('omx_workflow_launch_unproved');
    }
  }

  // one exact prepared root for New, bound Fork, or independently retired cold Resume
  private async prepareRoot(workspace: string, agentId: string, resume?: string): Promise<StockOmxConversationRecord> {
    let snapshot = await this.deps.store.snapshot();
    // recover only prior controller attempts, never revoke a claim held by a live replacement
    if (this.deps.containedLaunches === true && this.deps.lifecycle.recoverPrepared !== undefined) {
      for (const candidate of snapshot.records) {
        // an exact known prepared thread or an ownerless New is the only generic recovery target
        if (candidate.phase !== 'prepared' || candidate.launchAttempt === undefined || candidate.claimedBy === undefined
            || candidate.operation === 'fork' && candidate.threadId === null
            || (resume === undefined ? candidate.launchAttempt.agentId !== agentId : candidate.threadId !== resume)) continue;
        const observed = await this.deps.lifecycle.recoverPrepared(candidate, workspace).catch(() => undefined);
        if (observed === undefined) continue;
        const fresh = await this.deps.store.snapshot();
        // a concurrent committed or changed generation remains authoritative
        const retained = fresh.records.find(record => record.reservationId === candidate.reservationId);
        if (retained?.generation !== candidate.generation || retained.claimedBy !== candidate.claimedBy) continue;
        await this.deps.store.settlePreparedAttempt({ reservationId: candidate.reservationId, claimId: candidate.claimedBy, expectedGeneration: candidate.generation, expectedRevision: fresh.revision, observed }).catch(() => undefined);
      }
      snapshot = await this.deps.store.snapshot();
    }
    if (resume === undefined) {
      // only a retry of the same operator-visible launch can reuse its retired prepared root
      const previous = snapshot.records.filter(record => record.phase === 'prepared' && record.operation === 'new' && record.claimedBy === undefined && (record.preparedAgentId === agentId || record.preparedAgentId === undefined && record.retiredPreparations?.at(-1)?.attempt.agentId === agentId));
      if (previous.length === 1) return previous[0]!;
      if (previous.length > 1) throw new NativeStructuredLaunchError('omx_workflow_launch_unproved');
      return (await this.deps.store.prepareNew({ expectedRevision: snapshot.revision, ...(this.deps.containedLaunches === true ? { agentId } : {}) })).record;
    }
    // reselect from the authoritative startup snapshot even after a caller preflight
    const selected = resumeRoot(snapshot.records, resume);
    if (selected.phase === 'prepared' && (selected.operation === 'fork' || selected.operation === 'cold-resume') && selected.owner === null && selected.claimedBy === undefined) return selected;
    const retirement = selected.phase === 'committed' ? await this.deps.lifecycle.retired(selected, workspace) : undefined;
    if (retirement === undefined) throw new NativeStructuredLaunchError('omx_workflow_launch_unproved');
    // independent crash recovery may itself publish the retirement in the store
    const retired = await this.deps.store.snapshot();
    const current = retired.records.find(record => record.rootId === selected.rootId && record.threadId === resume);
    if (current?.generation !== selected.generation || !isDeepStrictEqual(current.owner, selected.owner) || !isDeepStrictEqual(current.retirement, retirement)) throw new NativeStructuredLaunchError('omx_workflow_launch_unproved');
    return (await this.deps.store.prepareColdResume({ threadId: resume, expectedGeneration: selected.generation, expectedRevision: retired.revision, retirement })).record;
  }

  // create one verified stock wrapper, leaving ordinary prompt admission behind the client gate
  async start(launch: StructuredLaunch, emit: (event: StructuredEvent) => void): Promise<StructuredProcess | undefined> {
    // the cancellation fixture cannot create another owner
    if (this.deps.qualifyWorkflowCancel !== undefined) return undefined;
    const adapter = structuredAdapterFor('omx');
    if (adapter === undefined || launch.kind !== 'omx' || launch.sandboxed || launch.role !== undefined) return undefined;
    // quiet recovery requires a saved conversation and an ordinary owner
    if (launch.guardedColdResume === true && (launch.resume === undefined || this.deps.qualifyDeviceLogin !== undefined
        || this.deps.qualifySandboxProbe !== undefined)) return undefined;
    // the disposable login injection is unavailable outside the independently contained path
    if (this.deps.qualifyDeviceLogin !== undefined && this.deps.containedLaunches !== true) throw new NativeStructuredLaunchError('native_admission_refused');
    // the disposable sandbox probe is a fresh contained no-model owner, never an auth or resume path
    if (this.deps.qualifySandboxProbe !== undefined && (this.deps.containedLaunches !== true || this.deps.qualifyDeviceLogin !== undefined || launch.resume !== undefined)) throw new NativeStructuredLaunchError('native_admission_refused');
    const proof = await this.admit(launch.place, launch.model, launch.security);
    if (proof === undefined) throw new NativeStructuredLaunchError('native_admission_refused');
    let opened: StockConnection | undefined;
    let root: StockOmxConversationRecord | undefined;
    let attempt: StockOmxLaunchAttempt | undefined;
    let adopted = false;
    try {
      // a replacement preflight may not be reused for a changed installed context
      // distinguish only fixed proof-fence stages while retaining the same closed refusal
      if (proof.kind !== 'omx') {
        console.warn('[native stock OMX launch] proof_kind');
        throw new NativeStructuredLaunchError('native_admission_changed');
      }
      if (launch.nativeAdmission !== undefined && (launch.nativeAdmission.processLaunchGeneration !== proof.processLaunchGeneration || launch.nativeAdmission.contextClass !== proof.contextClass)) {
        console.warn('[native stock OMX launch] replacement_admission');
        throw new NativeStructuredLaunchError('native_admission_changed');
      }
      if (!await this.deps.compatibility.verifyLiveProof(proof)) {
        console.warn('[native stock OMX launch] proof_store');
        throw new NativeStructuredLaunchError('native_admission_changed');
      }
      root = await this.prepareRoot(launch.place.home, launch.id, launch.resume);
      const spec = this.spec(root.rootPath, launch.place, launch.model, launch.security);
      // the contained path never falls back to an unrecorded holder after reservation failure
      if (this.deps.containedLaunches === true) {
        attempt = await this.deps.lifecycle.reserve?.(launch.place, launch.id, spec);
        if (attempt === undefined) throw new NativeStructuredLaunchError('native_holder_open_failed');
      }
      const claimId = attempt?.claimId ?? randomUUID();
      const claimSnapshot = await this.deps.store.snapshot();
      // commit the exact preparation claim before any holder process can start
      root = (await this.deps.store.claimPrepared({ reservationId: root.reservationId, expectedGeneration: root.generation, expectedRevision: claimSnapshot.revision, claimId, ...(attempt === undefined ? {} : { attempt }) })).record;
      const prepared = root;
      // a stale provisional pointer must be resolved before any replacement pane or process exists
      if (attempt !== undefined && await this.deps.lifecycle.prepareForLaunch?.(prepared, launch.place, spec, attempt) !== true) {
        throw new NativeStructuredLaunchError('omx_stock_launch_recovery_required');
      }
      opened = attempt === undefined ? await this.deps.lifecycle.open(launch.place, launch.id, spec) : await this.deps.lifecycle.open(launch.place, launch.id, spec, attempt);
      if (opened === undefined || opened.holder.host !== true || opened.connected.hello.startTime === undefined) throw new NativeStructuredLaunchError('native_holder_open_failed');
      const { holder, connected } = opened;
      const startTime = connected.hello.startTime;
      if (startTime === undefined) throw new NativeStructuredLaunchError('native_spawn_verification_failed');
      const stagedHolder = { ...holder, nativeProof: proof, stockOmx: control(prepared), ...(attempt === undefined ? {} : { stockOmxAttempt: attempt }) };
      // contained native effects begin only after RAC durably retains the exact holder and attempt
      if (this.deps.containedLaunches === true && (launch.stageStockOmxHolder === undefined || !await launch.stageStockOmxHolder(stagedHolder))) {
        throw new NativeStructuredLaunchError('native_holder_open_failed');
      }
      const child = await this.deps.evidence.inspectStockOmxChild(connected.hello, spec.stockOmx);
      if (child.stockOmx === undefined || !await this.deps.compatibility.verifySpawnedExecutable(proof, this.deps.manifest.executableIdentities(child))) throw new NativeStructuredLaunchError('native_spawn_verification_failed');
      const context = nativeStockOmxLaunchContext(launch.place.home, spec, launch.security);
      let activation: StockOmxActivation | undefined;
      let containment: Awaited<ReturnType<typeof stockOmxActiveReceiptBinding>> | undefined;
      let committedOwner: StockOmxOwnerReceipt | undefined;
      let toolingVersion: string | undefined;
      // review the complete hook inventory from the selected workspace
      const reviewInventory = (inventory: unknown) => {
        const initializer = stockOmxInitializerCommand(inventory, context.cwd);
        // require the exact stock initializer before reviewing the remaining hooks
        if (initializer === undefined) {
          console.warn('[native stock OMX runtime] initializer');
          return undefined;
        }
        const commands = { initializer, stopper: spec.stockOmx.bootstrapStopper.command };
        const reviewed = stockOmxTrustedInventory(inventory, context.cwd, commands);
        // any untrusted or malformed row makes the inventory unusable
        if (reviewed === undefined) {
          console.warn('[native stock OMX runtime] review');
          return undefined;
        }
        return { commands, reviewed };
      };
      const journal = bindNativeAnswerJournal(this.deps.journal, proof, { pid: connected.hello.pid, startTime });
      const client = createCodexAgentClient({ ...journal, ...(this.deps.observeLifecycle === undefined ? {} : { observeStockOmxLifecycle: this.deps.observeLifecycle }),
        ...(this.deps.qualifyDeviceLogin === undefined ? {} : { qualifyStockOmxDeviceLogin: async (driver: StockOmxDeviceLoginDriver) => {
          const owner = committedOwner;
          // only the exact committed owner and selected native thread may request qualification
          if (owner === undefined || owner.threadId !== driver.threadId) throw new Error('Stock OMX device login owner is unavailable');
          await this.deps.qualifyDeviceLogin!({ agentId: launch.id, threadId: owner.threadId, ownerReceiptSha256: stockOmxOwnerReceiptDigest(owner), driver });
        } }),
        ...(this.deps.qualifySandboxProbe === undefined ? {} : { qualifyStockOmxSandboxProbe: async (driver: StockOmxSandboxProbeDriver) => {
          const owner = committedOwner;
          // a qualification driver cannot escape the exact committed owner and selected thread
          if (owner === undefined || owner.threadId !== driver.threadId) throw new Error('Stock OMX sandbox qualification owner is unavailable');
          await this.deps.qualifySandboxProbe!({ agentId: launch.id, threadId: owner.threadId, ownerReceiptSha256: stockOmxOwnerReceiptDigest(owner), driver });
        } }),
        // review the hooks from the same live manifest observation
        verifyNativeRuntime: async (initialized, request) => {
          let runtimeStage = 'collect';
          try {
            const initializeMismatch = this.deps.evidence.stockInitializeProtocolMismatch(initialized);
            // retain only one fixed initialize subfield category for disposable diagnosis
            if (initializeMismatch !== undefined) console.warn(`[native stock OMX initialize] ${initializeMismatch}`);
            // independently reproduce the manifest before allowing any native thread creation
            let inventory: unknown;
            const observation = await this.deps.evidence.collectLiveStock(context, spec, connected.hello, initialized, async (method, params) => {
              const response = await request(method, params);
              // keep the inventory from the exact observed workspace and child
              if (method === 'hooks/list') inventory = response;
              return response;
            });
            runtimeStage = 'manifest';
            const observedManifest = this.deps.manifest.fromObservation('omx', context, observation);
            if (!await this.deps.compatibility.verifySpawnedManifest(proof, observedManifest)) {
              console.warn('[native stock OMX runtime] manifest');
              return false;
            }
            runtimeStage = 'review';
            // refuse an insufficient manifest inventory before further live probes
            if (reviewInventory(inventory) === undefined) return false;
            // exact wrapper/child births and the prepared root are frozen before SessionStart
            runtimeStage = 'containment';
            containment = attempt === undefined ? undefined : await stockOmxActiveReceiptBinding(attempt);
            runtimeStage = 'capabilities';
            const capabilities = await this.deps.evidence.featureCapabilities(initialized, context.cwd, request);
            // require the native plugin and exact wrapper package to agree, never the underlying Codex version
            if (child.stockOmx?.toolingVersion !== undefined && observedManifest.diagnostics?.omxVersion === child.stockOmx.toolingVersion) toolingVersion = child.stockOmx.toolingVersion;
            return { admitted: true, capabilities };
          } catch (error) {
            // disposable qualification retains only the fixed provider stage, never native error content
            console.warn(`[native stock OMX runtime] ${runtimeStage}`);
            throw error;
          }
        },
        // authorize thread selection and activation from the current reviewed inventory
        reviewStockOmxStartupHooks: inventory => {
          const authority = reviewInventory(inventory);
          // the later runtime sweep must independently prove full trust
          if (authority === undefined) return false;
          activation = bindStockOmxOwnerActivation({ cwd: context.cwd, stateRoot: spec.stockOmx.stateRoot, ...authority,
            baseline: () => this.deps.capture.baseline({ stateRoot: spec.stockOmx.stateRoot, workspace: context.cwd,
              wrapperPid: child.stockOmx!.wrapperPid, wrapperStartTime: child.stockOmx!.wrapperStartTime,
              childPid: child.runtime.pid, childStartTime: child.runtime.startTime, ...(containment === undefined ? {} : { containment }) }),
            observation: (baseline, thread) => this.deps.capture.observation(baseline, thread),
            persist: async owner => {
              // commit only the actual native owner receipt to the still-selected reservation
              const publish = async () => {
                const snapshot = await this.deps.store.snapshot();
                const committed = await this.deps.store.commitPrepared({ reservationId: prepared.reservationId, expectedGeneration: prepared.generation, expectedRevision: snapshot.revision, owner, claimId });
                // retain the exact store-decoded owner for the later supervisor request
                if (committed.record.owner !== null && isDeepStrictEqual(committed.record.owner, owner)) committedOwner = committed.record.owner;
                return committedOwner !== undefined;
              };
              // a contained activation cannot publish after its exact lease is closing
              if (attempt === undefined) return await publish();
              const persisted = await this.deps.lifecycle.publishForAttempt?.(attempt, publish) === true;
              // release outside the tracked publication so close can safely wait for it
              if (persisted) await this.deps.lifecycle.releaseAttempt?.(attempt);
              return persisted;
            }, reattach: async () => false });
          return true;
        }, stockOmxActivation: {
          prepare: async (thread, restored, request) => {
            if (activation === undefined) throw new Error('Stock OMX activation inventory is unavailable');
            return await activation.prepare(thread, restored, request);
          },
          // pass the optional unloaded-session proof through to persistence
          prove: async (receipt, request, beforePersist) => activation !== undefined && await activation.prove(receipt, request, beforePersist),
          // recheck the exact owner after restoring regular native settings
          reattach: async thread => {
            const owner = committedOwner;
            // a replaced or retired owner cannot restore goal execution
            if (owner === undefined || owner.threadId !== thread) return false;
            const current = (await this.deps.store.snapshot()).records.find(record => record.reservationId === prepared.reservationId);
            return current?.phase === 'committed' && current.generation === prepared.generation + 1 && current.retirement === null
              && isDeepStrictEqual(current.owner, owner) && isDeepStrictEqual(current.rootIdentity, prepared.rootIdentity)
              && await this.deps.compatibility.verifyLiveProof(proof)
              && await this.deps.capture.reattach({ receipt: owner, stateRoot: spec.stockOmx.stateRoot, workspace: context.cwd, uid: owner.wrapper.uid });
          }
        } });
      const installationRoots = observedInstallationRoots('omx', child.entrypoint.path, child.nativeExecutable.path);
      const process = clientOver({ ...adapter, client }, { ...stagedHolder, ...(installationRoots === undefined ? {} : { installationRoots }) }, connected, emit,
        { cwd: launch.place.home, ...(spec.model === undefined ? {} : { model: spec.model }), nativeCodex: { kind: 'omx', nonce: launch.nonce,
          ...(launch.resume === undefined ? {} : { resume: launch.resume }), ...(launch.guardedColdResume === true ? { quietRecovery: true } : {}),
          ...(spec.sandbox === undefined ? {} : { sandbox: spec.sandbox }), ...(spec.approvalPolicy === undefined ? {} : { approvalPolicy: spec.approvalPolicy }) } });
      adopted = true;
      return { ...process, toolingVersion: () => toolingVersion, releaseAdmission: () => this.release(proof) };
    } finally {
      // an unadopted wrapper must be settled at its exact private root, never abandoned or replayed
      if (!adopted) {
        try { if (opened !== undefined && root !== undefined) { opened.connected.channel.close(); await this.deps.lifecycle.close(opened.holder, root); } }
        finally {
          if (attempt !== undefined) await this.deps.lifecycle.releaseAttempt?.(attempt);
          this.release(proof);
        }
      }
    }
  }

  // select an exact root from one immutable store snapshot
  private async exactRoot(holder: HolderRef, conversation?: string, records?: readonly StockOmxConversationRecord[]): Promise<StockOmxConversationRecord | undefined> {
    if (holder.stockOmx === undefined || !validStockOmxHolderControl(holder.stockOmx, holder) || holder.nativeOmx !== undefined) return undefined;
    const matches = (records ?? (await this.deps.store.snapshot()).records).filter(record => record.rootId === holder.stockOmx!.rootId && record.rootPath === holder.stockOmx!.rootPath
      && record.reservationId === holder.stockOmx!.reservationId && (conversation === undefined || record.threadId === conversation));
    // duplicate or attempt-shifted records never select a recovery target
    return matches.length === 1 && exactAttempt(holder, matches[0]!, this.deps.containedLaunches === true) ? matches[0] : undefined;
  }

  // order boot recovery reads and cas writes without queueing independent host probes
  private runRecoveryStoreOperation<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.recoveryStoreTail.then(operation);
    // a refusal in one recovery must not block the next queued recovery
    this.recoveryStoreTail = pending.then(() => undefined, () => undefined);
    return pending;
  }

  // renew exact store and host evidence only after an independently classified conflict
  private async retryStartupRecovery(recover: () => Promise<StockOmxStartupRecovery | undefined>): Promise<StockOmxStartupRecovery | undefined> {
    // only external contention and evidence changes consume the bounded retry budget
    for (let retry = 0; ; retry += 1) {
      try {
        return await recover();
      } catch (error) {
        // unsafe file and ambiguous ownership failures must remain terminal
        if (!(error instanceof StockOmxConversationSnapshotChanged || error instanceof StockOmxConversationWriteConflict)
            || retry + 1 === maxStartupRecoveryAttempts) throw error;
        // spread repeated races with writers outside the boot recovery queue
        await wait(25 * 2 ** retry + randomInt(25));
      }
    }
  }

  // recover one staged startup without creating, resuming or selecting another native writer
  async recover(holder: HolderRef, workspace: string): Promise<StockOmxStartupRecovery | undefined> {
    const proof = holder.nativeProof;
    const provisional = holder.stockOmx;
    // only the exact admitted holder may recover its staged startup
    if (!workspace.startsWith('/') || proof?.kind !== 'omx' || provisional === undefined
        || !validStockOmxHolderControl(provisional, holder, provisional.owner?.threadId)
        || !await this.deps.compatibility.verifyLiveProof(proof)) return undefined;
    let selected: StockOmxConversationRecord | undefined;
    // discard failed snapshot reads and select the same evidence again on retry
    return await this.retryStartupRecovery(async () => {
      // do not read through another local recovery's publication
      const { records } = await this.runRecoveryStoreOperation(() => this.deps.store.snapshot());
      // an already archived exact attempt makes holder clearing idempotent after a rac write failure
      if (settledStagedPreparation(holder, records)) return { state: 'settled-preparation' };
      const root = await this.exactRoot(holder, undefined, records);
      // a replacement claim or another owner must never inherit the retry
      if (root === undefined || selected !== undefined && !isDeepStrictEqual(root, selected)) return undefined;
      selected = root;
      return await this.recoverRoot(holder, workspace, provisional, root);
    });
  }

  // resolve only the selected root and obtain fresh host evidence for this attempt
  private async recoverRoot(holder: HolderRef, workspace: string, provisional: StockOmxHolderControl, root: StockOmxConversationRecord): Promise<StockOmxStartupRecovery | undefined> {
    // an ownerless attempt can only be retired and archived through independent host evidence
    if (root.phase === 'prepared') {
      // the provisional routing receipt has no authority over a successor generation
      if (provisional.owner !== undefined || root.generation !== provisional.generation) return undefined;
      return await this.recoverPreparation(root, holder.agentId, workspace, holder) ? { state: 'settled-preparation' } : undefined;
    }
    // a committed owner must be the sole one-generation successor to the staged routing receipt
    const expectedGeneration = provisional.owner === undefined ? provisional.generation + 1 : provisional.generation;
    if (root.owner === null || root.generation !== expectedGeneration || root.threadId !== root.owner.threadId
        || provisional.owner !== undefined && !isDeepStrictEqual(provisional.owner, root.owner)
        || root.owner.wrapper.pid !== holder.pid || root.owner.wrapper.startTime !== holder.startTime) return undefined;
    const retained = await this.deps.capture.reattach({ receipt: root.owner, stateRoot: join(root.rootPath, '.omx', 'state'), workspace, uid: root.owner.wrapper.uid }).catch(() => false);
    // an exact independently retired owner keeps its conversation but never its dead holder
    if (!retained) {
      const retirement = await this.deps.lifecycle.retired(root, workspace).catch(() => undefined);
      return retirement === undefined ? undefined : { state: 'retired-owner', conversation: root.owner.threadId };
    }
    return { state: 'committed', holder: { ...holder, stockOmx: control(root) }, conversation: root.owner.threadId };
  }

  // obtain live host evidence before entering the short serialized publication section
  private async recoverPreparation(root: StockOmxConversationRecord, agentId: string, workspace: string, holder?: HolderRef): Promise<boolean> {
    const claimId = root.claimedBy;
    const attempt = root.launchAttempt;
    // require one exact ownerless attempt before asking the host to retire it
    if (root.phase !== 'prepared' || root.owner !== null || attempt === undefined || claimId !== attempt.claimId
        || attempt.agentId !== agentId || this.deps.lifecycle.recoverPrepared === undefined) return false;
    const observed = await this.deps.lifecycle.recoverPrepared(root, workspace, holder).catch(error => {
      const storage = StockOmxHolderRetirementError.fromStorage(error);
      // a failed storage operation cannot look like missing process evidence
      if (storage !== undefined) throw storage;
      return undefined;
    });
    // no write is authorized without the exact independent retirement receipt
    if (observed === undefined || !isDeepStrictEqual(observed.attempt, attempt)) return false;
    // snapshot and settle together so concurrent local recovery cannot reuse a stale revision
    return await this.runRecoveryStoreOperation(async () => {
      const { records, revision } = await this.deps.store.snapshot();
      const current = records.find(record => record.reservationId === root.reservationId);
      // even a changed field on the same generation ends the operation
      if (!isDeepStrictEqual(current, root)) return false;
      await this.deps.store.settlePreparedAttempt({ reservationId: root.reservationId, expectedGeneration: root.generation,
        expectedRevision: revision, claimId, observed });
      return true;
    });
  }

  // recover a preparation or an already retired owner selected by this startup intent
  async recoverIntent(agentId: string, workspace: string, intent: StockOmxStartupIntent): Promise<StockOmxStartupRecovery | undefined> {
    // scope recovery to a supported intent and an absolute workspace
    if (!workspace.startsWith('/') || intent.schema !== 'rac-stock-omx-startup-intent/v1') return undefined;
    let selected: StockOmxConversationRecord | undefined;
    // an intent without a holder still retries only its initially selected claim
    return await this.retryStartupRecovery(async () => {
      // take one snapshot outside any local publication
      const { records } = await this.runRecoveryStoreOperation(() => this.deps.store.snapshot());
      // match only roots a startup intent could have created
      const owned = records.filter(record => record.phase === 'prepared' && record.owner === null && (
        intent.operation === 'new' && record.operation === 'new' && record.threadId === null && record.preparedAgentId === agentId
        || intent.operation === 'resume' && record.operation === 'cold-resume' && record.threadId === intent.conversation
          && (record.launchAttempt === undefined || record.launchAttempt.agentId === agentId)
      ));
      const prepared = owned.length === 1 ? owned[0] : undefined;
      // losing the selected claim is not evidence that the intent had no effect
      if (selected !== undefined && !isDeepStrictEqual(prepared, selected)) return undefined;
      // latest cannot have a preparation until its intent is resolved
      if (owned.length === 0) return records.some(record => hasStartupAgentEvidence(record, agentId, intent))
        ? retiredResume(records, agentId, intent) : { state: 'no-effect' };
      // duplicate roots never grant retirement authority
      if (prepared === undefined) return undefined;
      // reuse only an unclaimed New or a Resume with its archived exact attempt
      if (prepared.claimedBy === undefined) return prepared.launchAttempt === undefined && (
        intent.operation === 'new' && prepared.preparedAgentId === agentId
        || intent.operation === 'resume' && prepared.retiredPreparations?.at(-1)?.attempt.agentId === agentId
      ) ? { state: 'retryable-preparation' } : undefined;
      selected = prepared;
      return await this.recoverPreparation(prepared, agentId, workspace) ? { state: 'retryable-preparation' } : undefined;
    });
  }

  // close only an intent whose provider proves there is no native writer to stop
  async closeIntent(agentId: string, workspace: string, intent: StockOmxStartupIntent): Promise<StockOmxStartupCloseResult | undefined> {
    if (!workspace.startsWith('/') || intent.schema !== 'rac-stock-omx-startup-intent/v1') return undefined;
    let snapshot = await this.deps.store.snapshot();
    // abandoned New allocations are terminal but never mask another unresolved root
    const agentEvidence = snapshot.records.some(record => hasStartupAgentEvidence(record, agentId, intent)
      || intent.operation !== 'new' && record.abandonedAgentId === agentId);
    // an unresolved latest lookup cannot have created a provider root under this RAC identity
    if (intent.operation === 'pending-latest') return agentEvidence ? undefined : { state: 'no-effect' };
    const candidates = snapshot.records.filter(record => record.phase === 'prepared' && record.owner === null && (
      intent.operation === 'new' && record.operation === 'new' && record.threadId === null && record.preparedAgentId === agentId
      || intent.operation === 'resume' && record.operation === 'cold-resume' && record.threadId === intent.conversation
    ));
    // distinguish an exact retirement from a startup that never had an effect
    if (candidates.length === 0) return agentEvidence ? retiredResume(snapshot.records, agentId, intent) : { state: 'no-effect' };
    if (candidates.length !== 1) return undefined;
    let prepared = candidates[0]!;
    // an unclaimed cold Resume remains available for a later explicit Resume without RAC adopting it
    if (intent.operation === 'resume' && prepared.claimedBy === undefined && prepared.launchAttempt === undefined) return { state: 'settled-preparation' };
    if (prepared.claimedBy !== undefined) {
      const attempt = prepared.launchAttempt;
      if (attempt === undefined || attempt.agentId !== agentId || prepared.claimedBy !== attempt.claimId
          || this.deps.lifecycle.recoverPrepared === undefined) return undefined;
      const observed = await this.deps.lifecycle.recoverPrepared(prepared, workspace).catch(() => undefined);
      if (observed === undefined) return undefined;
      snapshot = await this.deps.store.snapshot();
      const current = snapshot.records.find(record => record.reservationId === prepared.reservationId);
      if (current?.generation !== prepared.generation || current.claimedBy !== prepared.claimedBy
          || !isDeepStrictEqual(current.launchAttempt, prepared.launchAttempt)) return undefined;
      const settled = await this.deps.store.settlePreparedAttempt({ reservationId: prepared.reservationId,
        expectedGeneration: prepared.generation, expectedRevision: snapshot.revision, claimId: prepared.claimedBy, observed }).catch(() => undefined);
      if (settled === undefined) return undefined;
      prepared = settled.record;
      snapshot = { ...snapshot, revision: settled.revision };
    }
    // a settled Resume is deliberately retained for later explicit selection
    if (intent.operation === 'resume') return prepared.claimedBy === undefined && prepared.launchAttempt === undefined
      ? { state: 'settled-preparation' } : undefined;
    // New Close archives the exact allocation and prevents any later implicit reuse
    if (prepared.preparedAgentId !== agentId || prepared.claimedBy !== undefined || prepared.launchAttempt !== undefined) return undefined;
    const abandoned = await this.deps.store.abandonPreparedNew({ reservationId: prepared.reservationId, agentId,
      expectedGeneration: prepared.generation, expectedRevision: snapshot.revision }).catch(() => undefined);
    return abandoned?.record.abandonedAgentId === agentId ? { state: 'settled-preparation' } : undefined;
  }

  // verify exact live owner state before publishing a ready selection or controller reattachment
  async ready(holder: HolderRef, conversation: string, workspace: string): Promise<StockOmxHolderControl | undefined> {
    let stage = 'root';
    try {
      const root = await this.exactRoot(holder, conversation);
      // require one exact selected root
      if (root === undefined) { console.warn('[native stock OMX owner] ready_root'); return undefined; }
      // only a committed root can publish ready
      if (root.phase !== 'committed') { console.warn('[native stock OMX owner] ready_phase'); return undefined; }
      // the committed root must retain its owner
      if (root.owner === null) { console.warn('[native stock OMX owner] ready_owner'); return undefined; }
      // ready advances exactly one staged generation
      if (holder.stockOmx === undefined || root.generation !== holder.stockOmx.generation + 1) { console.warn('[native stock OMX owner] ready_generation'); return undefined; }
      // the staged native proof remains mandatory
      if (holder.nativeProof === undefined) { console.warn('[native stock OMX owner] ready_proof'); return undefined; }
      stage = 'live_proof';
      // the installed process proof must still be live
      if (!await this.deps.compatibility.verifyLiveProof(holder.nativeProof)) { console.warn('[native stock OMX owner] ready_live_proof'); return undefined; }
      // the committed wrapper must be this holder birth
      if (root.owner.wrapper.pid !== holder.pid || root.owner.wrapper.startTime !== holder.startTime) { console.warn('[native stock OMX owner] ready_wrapper'); return undefined; }
      stage = 'reattach';
      // the native child/workspace binding is read from the exact holder's persisted workspace
      if (!await this.deps.capture.reattach({ receipt: root.owner, stateRoot: join(root.rootPath, '.omx', 'state'), workspace, uid: root.owner.wrapper.uid })) return undefined;
      return control(root);
    } catch (error) {
      // qualification receives only the fixed failed read boundary
      console.warn(`[native stock OMX owner] ready_${stage}`);
      throw error;
    }
  }

  // confirm the selected live child without changing ownership or attaching to its stream
  async replySourceProcess(holder: HolderRef, conversation: string, workspace: string): Promise<StockOmxOwnerReceipt['child'] | undefined> {
    const stock = holder.stockOmx;
    const owner = stock?.owner;
    const proof = holder.nativeProof;
    // only a committed product holder with exact local provenance can supply replies
    if (stock === undefined || owner === undefined || proof?.kind !== 'omx' || holder.host !== true
        || !workspace.startsWith('/') || !validStockOmxHolderControl(stock, holder, conversation)
        || this.deps.qualifySandboxProbe !== undefined || this.deps.qualifyWorkflowCancel !== undefined) return undefined;
    // match the holder receipt to the durable root and still-selected native thread
    const committed = async (): Promise<StockOmxConversationRecord | undefined> => {
      const root = await this.exactRoot(holder, conversation);
      return root?.phase === 'committed' && root.retirement == null && root.generation === stock.generation
        && isDeepStrictEqual(root.owner, owner) ? root : undefined;
    };
    const root = await committed();
    // recheck the committed root after independent host observation of the wrapper and child
    if (root === undefined || !await this.deps.compatibility.verifyLiveProof(proof)
        || !await this.deps.capture.reattach({ receipt: owner, stateRoot: join(root.rootPath, '.omx', 'state'), workspace, uid: owner.wrapper.uid })
        || await committed() === undefined) return undefined;
    return { ...owner.child };
  }

  // same-holder reattachment retains the original native request connection and answer journal
  async attach(holder: HolderRef, emit: (event: StructuredEvent) => void, at: { cwd: string; conversation?: string; version?: string; signal?: AbortSignal; guardedColdResume?: true }): Promise<StructuredProcess | undefined> {
    // expired attempts cannot open another controller or start native reconciliation
    if (at.signal?.aborted === true) return undefined;
    // a no-model diagnostic holder cannot acquire operator authority via reattachment
    if (this.deps.qualifySandboxProbe !== undefined) return undefined;
    // diagnostic reattachment cannot claim quiet recovery authority
    if (at.guardedColdResume === true && (this.deps.qualifyDeviceLogin !== undefined || this.deps.qualifyWorkflowCancel !== undefined)) return undefined;
    // the retained cancellation fixture must remain contained and separately authenticated
    if (this.deps.qualifyWorkflowCancel !== undefined && (this.deps.containedLaunches !== true || this.deps.qualifyDeviceLogin !== undefined)) return undefined;
    const adapter = structuredAdapterFor('omx');
    const proof = holder.nativeProof;
    const conversation = at.conversation;
    if (adapter === undefined || proof === undefined || conversation === undefined || holder.stockOmx?.owner === undefined || !validStockOmxHolderControl(holder.stockOmx, holder, conversation)) return undefined;
    const root = await this.exactRoot(holder, conversation);
    if (root?.owner === null || root?.owner === undefined || root.generation !== holder.stockOmx.generation || !isDeepStrictEqual(root.owner, holder.stockOmx.owner) || !await this.deps.compatibility.verifyLiveProof(proof) || at.signal?.aborted) return undefined;
    // the fixed qualification cannot attach a retired or uncontained owner
    if (this.deps.qualifyWorkflowCancel !== undefined && (root.phase !== 'committed' || root.retirement != null || root.owner.containment === undefined)) return undefined;
    const verify = async (): Promise<boolean> => await this.deps.capture.reattach({ receipt: root.owner!, stateRoot: join(root.rootPath, '.omx', 'state'), workspace: at.cwd, uid: root.owner!.wrapper.uid });
    if (!await verify() || at.signal?.aborted) return undefined;
    const connected = await this.deps.lifecycle.attach(holder, at.signal);
    // cancellation never grants a late provider result protocol authority
    if (at.signal?.aborted || connected === undefined || connected.hello.pid !== holder.pid || connected.hello.startTime !== holder.startTime || connected.hello.startTime === undefined) { connected?.channel.close(); return undefined; }
    const journal = bindNativeAnswerJournal(this.deps.journal, proof, { pid: connected.hello.pid, startTime: connected.hello.startTime });
    // recover the fixed executable only from the same provider configuration and admitted wrapper proof
    const qualification = this.deps.qualifyWorkflowCancel === undefined ? undefined : this.spec(root.rootPath, {}).stockOmx;
    const client = createCodexAgentClient({ ...journal,
      ...(qualification === undefined ? {} : { qualifyStockOmxWorkflowCancel: {
        executable: qualification.wrapperProgram,
        // revalidate the exact stored owner and independent wrapper executable evidence
        verifyOwner: async () => {
          const current = await this.exactRoot(holder, conversation);
          // no retired or substituted root can establish live execution authority
          if (current === undefined || current.phase !== 'committed' || current.retirement != null
              || !isDeepStrictEqual(current.owner, root.owner) || !isDeepStrictEqual(current.rootIdentity, root.rootIdentity)
              || !await this.deps.compatibility.verifyLiveProof(proof) || !await verify()) return false;
          const child = await this.deps.evidence.inspectStockOmxChild(connected.hello, qualification);
          return child.stockOmx !== undefined && await this.deps.compatibility.verifySpawnedExecutable(proof, this.deps.manifest.executableIdentities(child));
        },
        // bind the fixed driver to the retained agent and owner receipt, not caller supplied paths
        qualify: async (driver: StockOmxWorkflowCancelDriver) => {
          // the owner must have an independent retained containment receipt
          if (driver.threadId !== conversation || root.owner === null || root.owner.containment === undefined) throw new Error('Stock OMX workflow cancellation owner is unavailable');
          await this.deps.qualifyWorkflowCancel!({ agentId: holder.agentId, threadId: conversation, ownerReceiptSha256: stockOmxOwnerReceiptDigest(root.owner), driver });
        },
      } }),
      ...(this.deps.observeLifecycle === undefined ? {} : { observeStockOmxLifecycle: this.deps.observeLifecycle }), stockOmxActivation: {
      prepare: async () => { throw new Error('Stock OMX reattach cannot initialize another owner'); }, prove: async () => false,
      reattach: async thread => thread === conversation && await verify(),
    }, verifyReattachedCapabilities: (version, request) => this.deps.evidence.featureCapabilities(version === undefined ? {} : { version }, at.cwd, request) });
    return clientOver({ ...adapter, client }, holder, connected, emit, { cwd: at.cwd, attached: { dropped: connected.hello.dropped, conversation }, nativeCodex: {
      kind: 'omx', resume: conversation, ...(at.version === undefined ? {} : { runtimeVersion: at.version }),
      ...(at.guardedColdResume === true ? { quietRecovery: true } : {})
    } });
  }

  // retain the committed lineage for cold Resume; exact holder closure is delegated only to its host owner
  async stop(holder: HolderRef, workspace: string): Promise<void> {
    // reject invalid workspaces before any host operation
    if (!workspace.startsWith('/')) throw new StockOmxHolderRetirementError('process_identity_changed');
    try {
      const provisional = holder.stockOmx;
      // a started but uncommitted contained holder must also release its durable preparation claim
      if (this.deps.containedLaunches === true && provisional !== undefined && provisional.owner === undefined) {
        await this.stopStagedPreparation(holder, workspace);
        return;
      }
      const root = await this.exactRoot(holder);
      // committed or legacy stops retain their existing retirement path
      if (root === undefined) throw new StockOmxHolderRetirementError('process_identity_changed');
      await this.deps.lifecycle.close(holder, root, workspace);
    } catch (error) {
      const filesystem = error as NodeJS.ErrnoException | undefined;
      // hide malformed or missing required paths and filesystem errors that name a private path
      if (filesystem?.code === 'ENOENT' || filesystem?.code === 'ENOTDIR'
          || (typeof filesystem?.errno === 'number' && typeof filesystem.syscall === 'string' && typeof filesystem.path === 'string')) {
        throw new StockOmxHolderRetirementError('storage_failure');
      }
      // redact storage failures even when the first snapshot read failed
      throw StockOmxHolderRetirementError.fromStorage(error) ?? error;
    }
  }

  // settle one staged claim before allowing the controller to forget its exact holder
  private async stopStagedPreparation(holder: HolderRef, workspace: string): Promise<void> {
    const provisional = holder.stockOmx;
    const attempt = holder.stockOmxAttempt;
    // an incomplete or conflicting route cannot retire a process or settle a claim
    if (holder.host !== true || holder.nativeOmx !== undefined || attempt === undefined || !validStockOmxHolderControl(provisional, holder)
        || provisional.owner !== undefined) throw new Error('Stock OMX prepared holder retirement is unavailable');
    let selected: StockOmxConversationRecord | undefined;
    let gracefulFailure: StockOmxHolderRetirementError | undefined;
    // retry snapshot publication only for the same prepared attempt
    const settled = await this.retryStartupRecovery(async () => {
      const { records } = await this.runRecoveryStoreOperation(() => this.deps.store.snapshot());
      // a previous close may have settled the attempt before its RAC record write failed
      if (settledStagedPreparation(holder, records)) return { state: 'settled-preparation' };
      const root = await this.exactRoot(holder, undefined, records);
      // a staged holder cannot retire a committed or displaced owner
      if (root === undefined || root.phase !== 'prepared' || root.owner !== null || root.generation !== provisional.generation
          || root.claimedBy !== attempt.claimId || selected !== undefined && !isDeepStrictEqual(selected, root)) return undefined;
      // preserve graceful eof as the first attempt while its original baseline is available
      if (selected === undefined) {
        selected = root;
        try {
          await this.deps.lifecycle.close(holder, root, workspace);
        } catch (error) {
          // a lost graceful receipt is resolved only by exact contained recovery below
          gracefulFailure = error instanceof StockOmxHolderRetirementError ? error : StockOmxHolderRetirementError.fromStorage(error);
        }
        // even failed graceful retirement must release this controller's attempt lease
        await this.deps.lifecycle.releaseAttempt?.(attempt);
        const fresh = await this.runRecoveryStoreOperation(() => this.deps.store.snapshot());
        // graceful retirement may yield while another controller publishes settlement or ownership
        if (settledStagedPreparation(holder, fresh.records)) return { state: 'settled-preparation' };
        if (!isDeepStrictEqual(fresh.records.find(record => record.reservationId === root.reservationId), root)) return undefined;
      }
      return await this.recoverPreparation(root, holder.agentId, workspace, holder) ? { state: 'settled-preparation' } : undefined;
    });
    // pane loss or a disconnected protocol cannot authorize removal of the durable selector
    if (settled?.state !== 'settled-preparation') throw gracefulFailure ?? new StockOmxHolderRetirementError('shutdown_incomplete');
  }

  // create, retire and bind the exact fork creator before a new child owner can resume it
  async fork(holder: HolderRef, boundary: StockOmxForkBoundary, place: Place): Promise<string | undefined> {
    // a no-model diagnostic also cannot create a separate owner by forking
    if (this.deps.qualifySandboxProbe !== undefined || this.deps.qualifyWorkflowCancel !== undefined) return undefined;
    const source = await this.exactRoot(holder, boundary.sourceThreadId);
    if (source?.owner === null || source?.owner === undefined || source.phase !== 'committed' || holder.stockOmx?.owner === undefined || holder.stockOmx.generation !== source.generation || !isDeepStrictEqual(holder.stockOmx.owner, source.owner) || !await this.deps.capture.reattach({ receipt: source.owner, stateRoot: join(source.rootPath, '.omx', 'state'), workspace: place.home, uid: source.owner.wrapper.uid })) return undefined;
    let snapshot = await this.deps.store.snapshot();
    const pending = snapshot.records.filter(record => record.phase === 'prepared' && record.operation === 'fork'
      && record.forkSource?.threadId === boundary.sourceThreadId && record.forkSource.recordGeneration === source.generation
      && record.forkSource.ownerId === source.owner!.ownerId && record.forkEffect?.sourceThreadId === boundary.sourceThreadId
      && record.forkEffect.lastTurnId === boundary.lastTurnId);
    // one exact pending handoff may be recovered; multiple matching journals are ambiguous
    if (pending.length > 1) return undefined;
    let prepared = pending[0];
    // retire a prior creator before interpreting its durable effect journal
    if (prepared?.claimedBy !== undefined) {
      if (prepared.launchAttempt === undefined || this.deps.lifecycle.recoverPrepared === undefined) return undefined;
      const observed = await this.deps.lifecycle.recoverPrepared(prepared, place.home, prepared.forkEffect?.creatorHolder).catch(() => undefined);
      if (observed === undefined) return undefined;
      snapshot = await this.deps.store.snapshot();
      const retained = snapshot.records.find(record => record.reservationId === prepared!.reservationId);
      if (retained?.generation !== prepared.generation || retained.claimedBy !== prepared.claimedBy) return undefined;
      prepared = (await this.deps.store.settlePreparedAttempt({
        reservationId: prepared.reservationId, claimId: prepared.claimedBy,
        expectedGeneration: prepared.generation, expectedRevision: snapshot.revision, observed,
      })).record;
      snapshot = await this.deps.store.snapshot();
    }
    // a prior durable result is safe to publish only after its creator attempt is terminal
    if (prepared?.threadId === null && prepared.forkEffect?.phase === 'result') {
      const bound = await this.deps.store.bindPreparedThread({
        reservationId: prepared.reservationId, threadId: prepared.forkEffect.childThreadId!,
        expectedGeneration: prepared.generation, expectedRevision: snapshot.revision,
      });
      return bound.record.threadId ?? undefined;
    }
    // an already bound but not yet owned child is the only retry target for this source boundary
    if (prepared?.threadId !== null && prepared?.forkEffect?.phase === 'result') return prepared.threadId;
    // an issued request without an exact holder result is permanently effect-unknown and is never replayed
    if (prepared?.forkEffect?.phase === 'armed') return undefined;
    if (prepared === undefined) {
      prepared = (await this.deps.store.prepareFork({
        sourceThreadId: boundary.sourceThreadId, lastTurnId: boundary.lastTurnId,
        expectedSourceGeneration: source.generation, expectedRevision: snapshot.revision,
      })).record;
      snapshot = await this.deps.store.snapshot();
    }
    // only a request-free durable intent reaches a new creator
    if (prepared.threadId !== null || prepared.claimedBy !== undefined
        || prepared.forkEffect === undefined || prepared.forkEffect.phase !== 'intent') return undefined;
    let attempt: StockOmxLaunchAttempt | undefined;
    try {
      // the contained fork creator obtains its own durable endpoint before the reservation claim
      if (this.deps.containedLaunches === true) {
        attempt = await this.deps.lifecycle.reserve?.(place, `fork-${prepared.rootId.slice('root-'.length)}`, this.spec(prepared.rootPath, place));
        if (attempt === undefined) return undefined;
      }
      const claimId = attempt?.claimId ?? randomUUID();
      const claimed = (await this.deps.store.claimPrepared({
        reservationId: prepared.reservationId, expectedGeneration: prepared.generation,
        expectedRevision: snapshot.revision, claimId, ...(attempt === undefined ? {} : { attempt }),
      })).record;
      const receipt = await this.deps.lifecycle.forkCreator(place, claimed, boundary);
      if (receipt === undefined || receipt.sourceThreadId !== boundary.sourceThreadId || receipt.lastTurnId !== boundary.lastTurnId) return undefined;
      const current = await this.deps.store.snapshot();
      const recorded = current.records.find(record => record.reservationId === claimed.reservationId);
      // the lifecycle must have durably recorded this exact child before retiring its creator
      if (recorded?.forkEffect?.phase !== 'result' || recorded.forkEffect.childThreadId !== receipt.childThreadId
          || recorded.claimedBy !== claimId) return undefined;
      await this.deps.store.bindPreparedThread({ reservationId: recorded.reservationId, threadId: receipt.childThreadId, expectedGeneration: recorded.generation, expectedRevision: current.revision, claimId });
      return receipt.childThreadId;
    } finally {
      // never retain a dead controller lease after an exact fork result or refused handoff
      if (attempt !== undefined) await this.deps.lifecycle.releaseAttempt?.(attempt);
    }
  }
}
