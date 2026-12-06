import { randomBytes } from 'node:crypto';
import type {
  NativeQuestionAdmissionReadiness,
  NativeQuestionCanaryChallenge,
  NativeQuestionCanaryLaunchGate,
  NativeQuestionCanaryProcessCompatibility,
  NativeQuestionCanaryResult,
  NativeQuestionCanaryRunner,
  NativeQuestionDiscovery,
  NativeQuestionDiscoverySource,
  NativeQuestionInstalledContext,
  NativeQuestionKind,
  NativeQuestionLaunchContext,
  NativeQuestionProcessCompatibility,
  NativeQuestionReadiness,
  NativeQuestionReason,
  NativeQuestionVerifiedCanary
} from './contracts.js';
import { compatibilityDigest, createNativeQuestionInstalledContext, equivalentNativeQuestionContext, parseNativeQuestionLaunchContext } from './manifest.js';
import { NativeQuestionProofStore, NativeQuestionProofStoreError, type NativeQuestionProofRecord } from './store.js';

const admissionTokenBrand: unique symbol = Symbol('native-question-admission');
const digestPattern = /^[a-f0-9]{64}$/u;
const evidenceIdentityPattern = /^(?:[a-f0-9]{64}|[a-zA-Z0-9_-]{43})$/u;
const runtimeIdPattern = /^[a-zA-Z0-9_-]{8,128}$/u;
const defaultAdmissionLifetimeMs = 30_000;
const maximumOutstandingAdmissions = 64;

export type NativeQuestionAdmissionToken = Readonly<{
  tokenId: string;
  kind: NativeQuestionKind;
  [admissionTokenBrand]: true;
}>;

export type NativeQuestionPreparedLaunch =
  | Readonly<{ state: 'admitted'; admission: NativeQuestionAdmissionToken }>
  | Readonly<{ state: 'refused'; readiness: NativeQuestionReadiness }>;

type AdmissionRecord = Readonly<{
  kind: NativeQuestionKind;
  launchContext: NativeQuestionLaunchContext;
  installed: NativeQuestionInstalledContext;
  proofId: string;
  createdAt: number;
}>;

type Inspection = Readonly<{
  installed?: NativeQuestionInstalledContext;
  readiness: NativeQuestionAdmissionReadiness;
}>;

export type NativeQuestionCompatibilityServiceOptions = Readonly<{
  storeDirectory: string;
  discovery: NativeQuestionDiscoverySource;
  canary?: NativeQuestionCanaryRunner;
  retainedProofIds?: () => Promise<ReadonlySet<string>>;
  now?: () => Date;
  admissionLifetimeMs?: number;
}>;

// carry one safe refusal reason across internal launch boundaries
export class NativeQuestionAdmissionError extends Error {
  constructor(readonly reason: NativeQuestionReason | 'invalid_admission') {
    super('native question admission refused');
    this.name = 'NativeQuestionAdmissionError';
  }
}

// recognize an ordinary runtime record
function objectRecord(value: unknown): Record<string, unknown> | undefined {
  // reject arrays and scalar values
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

// require one exact runtime result shape
function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

// choose the newest exact proof for one installed context
function matchingProof(records: readonly NativeQuestionProofRecord[], installed: NativeQuestionInstalledContext): NativeQuestionProofRecord | undefined {
  return records
    .filter(record => record.kind === installed.manifest.kind && record.installedGeneration === installed.installedGeneration && record.contextClass === installed.contextClass)
    .sort((left, right) => right.provedAt.localeCompare(left.provedAt) || right.proofId.localeCompare(left.proofId))[0];
}

// validate the genuine OMX receipt against every frozen binding
function validOmxReceipt(canary: Record<string, unknown>, installed: NativeQuestionInstalledContext, observation: Record<string, unknown>): boolean {
  const receipt = objectRecord(canary.activationReceipt);
  const omx = installed.manifest.omx;
  // require the complete reviewed receipt rather than discovery or model text
  if (receipt === undefined || omx === undefined || !exactKeys(receipt, ['origin', 'source', 'event', 'status', 'trustedDiscovery', 'typedNativeSkillInput', 'pluginIdentity', 'pluginSourceIdentity', 'pluginTrustIdentity', 'pluginLoadStateIdentity', 'hookIdentity', 'hookSourcePathIdentity', 'skillIdentity', 'skillSourcePathIdentity', 'activationReceiptContractIdentity', 'nativeSkillInputContractIdentity', 'runtimeProcessProofId', 'threadIdentity', 'turnIdentity', 'canaryInvocationId', 'installedGeneration', 'contextClass'])) return false;
  return receipt.origin === 'native-plugin-hook-completion'
    && receipt.source === 'plugin'
    && receipt.event === 'userPromptSubmit'
    && receipt.status === 'completed'
    && receipt.trustedDiscovery === true
    && receipt.typedNativeSkillInput === true
    && receipt.pluginIdentity === omx.plugin
    && receipt.pluginSourceIdentity === omx.pluginSource
    && receipt.pluginTrustIdentity === omx.pluginTrust
    && receipt.pluginLoadStateIdentity === omx.pluginLoadState
    && receipt.hookIdentity === omx.hook
    && receipt.hookSourcePathIdentity === omx.hookSourcePath
    && receipt.skillIdentity === omx.skill
    && receipt.skillSourcePathIdentity === omx.skillSourcePath
    && receipt.activationReceiptContractIdentity === omx.activationReceiptContract
    && receipt.nativeSkillInputContractIdentity === omx.nativeSkillInputContract
    && receipt.runtimeProcessProofId === observation.runtimeProcessProofId
    && receipt.threadIdentity === observation.threadIdentity
    && receipt.turnIdentity === observation.turnIdentity
    && receipt.canaryInvocationId === observation.invocationId
    && receipt.installedGeneration === installed.installedGeneration
    && receipt.contextClass === installed.contextClass;
}

// accept only the authority-run no-timeout/replay/explicit-answer canary contract
function verifiedCanary(value: unknown, challenge: NativeQuestionCanaryChallenge, installed: NativeQuestionInstalledContext, process: NativeQuestionCanaryProcessCompatibility | undefined): NativeQuestionVerifiedCanary | undefined {
  const observation = objectRecord(value);
  const hasReceipt = observation?.activationReceipt !== undefined;
  // require the exact content-free evidence shape
  if (observation === undefined || !exactKeys(observation, ['outcome', 'contractVersion', 'invocationId', 'kind', 'installedGeneration', 'contextClass', 'runtimeProcessProofId', 'threadIdentity', 'turnIdentity', 'requestIdentity', 'pendingWithoutDeadline', 'replayedExactRequest', 'explicitOperatorAnswer', 'matchingResolution', 'turnSettled', 'holderRetained', 'childOutsideTmux', 'answerRecovery', ...(hasReceipt ? ['activationReceipt'] : [])])) return undefined;
  // bind every result to the consumed single-use launch and frozen challenge
  if (process === undefined || observation.outcome !== 'verified' || observation.contractVersion !== 'native-question-canary-v1' || observation.invocationId !== challenge.invocationId || observation.kind !== challenge.kind || observation.installedGeneration !== installed.installedGeneration || observation.contextClass !== installed.contextClass || observation.runtimeProcessProofId !== process.processProofId) return undefined;
  // require actual wait, replay, explicit resolution, settlement, and outside-tmux evidence
  if (observation.pendingWithoutDeadline !== true || observation.replayedExactRequest !== true || observation.explicitOperatorAnswer !== true || observation.matchingResolution !== true || observation.turnSettled !== true || observation.holderRetained !== true || observation.childOutsideTmux !== true || observation.answerRecovery !== 'no-resend') return undefined;
  // require opaque content-free runtime identities
  if (!runtimeIdPattern.test(String(observation.runtimeProcessProofId)) || ![observation.threadIdentity, observation.turnIdentity, observation.requestIdentity].every(identity => typeof identity === 'string' && evidenceIdentityPattern.test(identity))) return undefined;
  // forbid an OMX-like receipt on Codex and require the exact native OMX receipt
  if (installed.manifest.kind === 'codex' && hasReceipt || installed.manifest.kind === 'omx' && !validOmxReceipt(observation, installed, observation)) return undefined;
  return structuredClone(observation) as NativeQuestionVerifiedCanary;
}

// map only reviewed safe canary outcomes to readiness
function failedCanary(result: NativeQuestionCanaryResult): NativeQuestionAdmissionReadiness {
  // preserve explicit operator cancellation without recording incompatibility
  if (result.outcome === 'cancelled') return { state: 'needs-validation', reason: 'validation_cancelled' };
  // keep infrastructure unavailability distinct from incompatible behavior
  if (result.outcome === 'failed' && result.reason === 'validation_unavailable') return { state: 'unavailable', reason: 'validation_unavailable' };
  // expose only fixed content-free failure reasons
  if (result.outcome === 'failed' && result.reason === 'omx_activation_unverified') return { state: 'incompatible', reason: 'omx_activation_unverified' };
  return { state: 'incompatible', reason: 'native_question_canary_failed' };
}

// project private full hashes into short opaque API identifiers
function shortIdentity(prefix: string, value: string): string {
  return `${prefix}_${compatibilityDigest({ prefix, value }).slice(0, 16)}`;
}

export class NativeQuestionCompatibilityService {
  private readonly store: NativeQuestionProofStore;
  private readonly now: () => Date;
  private readonly admissionLifetimeMs: number;
  private readonly admissions = new Map<NativeQuestionAdmissionToken, AdmissionRecord>();
  private readonly activeCanaries = new Set<string>();
  // pin each in-flight admission until its holder is durably recorded or explicitly refused
  private readonly admittedProofIds = new Map<string, number>();
  private readonly leasedProofs = new WeakSet<NativeQuestionProcessCompatibility>();

  // bind trusted discovery, canary authority, and private storage once
  constructor(private readonly options: NativeQuestionCompatibilityServiceOptions) {
    this.store = new NativeQuestionProofStore(options.storeDirectory);
    this.now = options.now ?? (() => new Date());
    this.admissionLifetimeMs = options.admissionLifetimeMs ?? defaultAdmissionLifetimeMs;
    // reject unsafe token lifetimes at composition time
    if (!Number.isSafeInteger(this.admissionLifetimeMs) || this.admissionLifetimeMs <= 0 || this.admissionLifetimeMs > 5 * 60_000) throw new Error('invalid native question admission lifetime');
  }

  // inspect current host context without accepting caller-provided proof material
  async readiness(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeQuestionReadiness> {
    return this.publicReadiness((await this.inspect(kind, context)).readiness);
  }

  // run the injected authority canary and persist proof only after exact completion
  async validate(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeQuestionReadiness> {
    let launchContext: NativeQuestionLaunchContext;
    let installed: NativeQuestionInstalledContext;
    try {
      launchContext = parseNativeQuestionLaunchContext(context);
      installed = await this.discover(kind, launchContext);
    } catch {
      return { state: 'unavailable', reason: 'compatibility_probe_unavailable' };
    }
    // refuse when no server-owned canary authority was composed
    if (this.options.canary === undefined) return { state: 'unavailable', reason: 'validation_unavailable' };
    const canaryKey = compatibilityDigest({ kind, launchContext });
    // serialize validation for one exact launch selection
    if (this.activeCanaries.has(canaryKey)) return { state: 'unavailable', reason: 'validation_unavailable' };
    this.activeCanaries.add(canaryKey);
    const invocationId = `canary_${randomBytes(12).toString('hex')}`;
    const challenge: NativeQuestionCanaryChallenge = Object.freeze({
      contractVersion: 'native-question-canary-v1',
      invocationId,
      kind,
      installedGeneration: installed.installedGeneration,
      contextClass: installed.contextClass,
      manifest: installed.manifest,
      answerRecovery: 'no-resend'
    });
    let consumed = false;
    let canaryProcess: NativeQuestionCanaryProcessCompatibility | undefined;
    const gate: NativeQuestionCanaryLaunchGate = Object.freeze({
      consume: async () => {
        // burn the gate before any asynchronous rediscovery
        if (consumed) throw new NativeQuestionAdmissionError('invalid_admission');
        consumed = true;
        const current = await this.discover(kind, launchContext);
        // reject a context change immediately before canary child creation
        if (!equivalentNativeQuestionContext(installed, current)) throw new NativeQuestionAdmissionError('installed_context_changed');
        canaryProcess = Object.freeze({
          role: 'compatibility',
          kind,
          processLaunchGeneration: installed.installedGeneration,
          processProofId: `canaryproof_${randomBytes(12).toString('hex')}`,
          contextClass: installed.contextClass,
          admittedAt: this.now().toISOString(),
          canaryInvocationId: invocationId,
          authority: Object.freeze({ console: false, mcp: false, worker: false, conductor: false, arbitraryPrompt: false, attachments: false, permissionGrant: false })
        });
        return canaryProcess;
      }
    });
    try {
      const result = await this.options.canary.run(challenge, gate, launchContext);
      // return reviewed safe failure states without writing readiness
      if (result.outcome !== 'verified') return this.publicReadiness(failedCanary(result));
      // reject successful metadata that never consumed isolated launch admission
      if (!consumed) return { state: 'incompatible', reason: 'native_question_canary_failed' };
      const verified = verifiedCanary(result, challenge, installed, canaryProcess);
      // reject model-like or incompletely bound success metadata
      if (verified === undefined) return { state: 'incompatible', reason: kind === 'omx' ? 'omx_activation_unverified' : 'native_question_canary_failed' };
      const current = await this.discover(kind, launchContext);
      // reject a successful canary whose installed context changed during execution
      if (!equivalentNativeQuestionContext(installed, current)) return { state: 'needs-validation', reason: 'installed_context_changed' };
      const provedAt = this.now().toISOString();
      const proofId = `proof_${randomBytes(12).toString('hex')}`;
      const proof = await this.store.append(current, verified, provedAt, proofId, this.options.retainedProofIds === undefined ? undefined : async () => new Set([...await this.options.retainedProofIds!(), ...this.admittedProofIds.keys(), ...[...this.admissions.values()].map(admission => admission.proofId)]));
      return this.publicReadiness({ state: 'ready', kind, installedGeneration: current.installedGeneration, contextClass: current.contextClass, proofId: proof.proofId, provedAt: proof.provedAt });
    } catch (error) {
      // preserve known context races as a revalidation requirement
      if (error instanceof NativeQuestionAdmissionError && error.reason === 'installed_context_changed') return { state: 'needs-validation', reason: 'installed_context_changed' };
      // treat store corruption separately from runner/probe unavailability
      if (error instanceof NativeQuestionProofStoreError) return { state: 'unavailable', reason: 'compatibility_store_unavailable' };
      return { state: 'unavailable', reason: 'validation_unavailable' };
    } finally {
      this.activeCanaries.delete(canaryKey);
    }
  }

  // mint one private in-memory admission after current proof comparison
  async prepareLaunch(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeQuestionPreparedLaunch> {
    const inspection = await this.inspect(kind, context);
    // refuse without creating a token when readiness is not exact
    if (inspection.readiness.state !== 'ready' || inspection.installed === undefined) return { state: 'refused', readiness: this.publicReadiness(inspection.readiness) };
    this.pruneAdmissions();
    // bound unconsumed internal authority
    if (this.admissions.size >= maximumOutstandingAdmissions) return { state: 'refused', readiness: { state: 'unavailable', reason: 'validation_unavailable' } };
    const token = Object.freeze({ tokenId: `admission_${randomBytes(12).toString('hex')}`, kind, [admissionTokenBrand]: true }) as NativeQuestionAdmissionToken;
    this.admissions.set(token, Object.freeze({ kind, launchContext: parseNativeQuestionLaunchContext(context), installed: inspection.installed, proofId: inspection.readiness.proofId, createdAt: this.now().getTime() }));
    return { state: 'admitted', admission: token };
  }

  // burn one admission and rediscover exact host context immediately before spawn
  async consumeLaunchAdmission(token: NativeQuestionAdmissionToken): Promise<NativeQuestionProcessCompatibility> {
    const admission = this.admissions.get(token);
    this.admissions.delete(token);
    // reject fabricated, replayed, and expired in-memory tokens
    if (admission === undefined || this.now().getTime() - admission.createdAt > this.admissionLifetimeMs) throw new NativeQuestionAdmissionError('invalid_admission');
    // protect this proof through the entire spawn and persistence window
    this.admittedProofIds.set(admission.proofId, (this.admittedProofIds.get(admission.proofId) ?? 0) + 1);
    let leased = false;
    try {
      let current: NativeQuestionInstalledContext;
      try {
        current = await this.discover(admission.kind, admission.launchContext);
      } catch {
        throw new NativeQuestionAdmissionError('compatibility_probe_unavailable');
      }
      // reject any relevant change after token issuance
      if (!equivalentNativeQuestionContext(admission.installed, current)) throw new NativeQuestionAdmissionError('installed_context_changed');
      let records: NativeQuestionProofRecord[];
      try {
        records = await this.store.all();
      } catch {
        throw new NativeQuestionAdmissionError('compatibility_store_unavailable');
      }
      const proof = matchingProof(records, current);
      // require the same authenticated proof that minted the token
      if (proof === undefined || proof.proofId !== admission.proofId) throw new NativeQuestionAdmissionError('invalid_admission');
      const process = Object.freeze({
        kind: admission.kind,
        processLaunchGeneration: current.installedGeneration,
        processProofId: proof.proofId,
        contextClass: current.contextClass,
        admittedAt: this.now().toISOString()
      });
      this.leasedProofs.add(process);
      leased = true;
      return process;
    } finally {
      // an unsuccessful consume cannot retain a pin forever
      if (!leased) this.unpin(admission.proofId);
    }
  }

  // release only the exact in-memory lease after safe spawn failure or durable holder adoption
  releaseLaunchProof(proof: NativeQuestionProcessCompatibility): void {
    if (!this.leasedProofs.delete(proof)) return;
    this.unpin(proof.processProofId);
  }

  // maintain the count for concurrent uses of the same immutable proof
  private unpin(id: string): void {
    const count = this.admittedProofIds.get(id) ?? 0;
    if (count <= 1) this.admittedProofIds.delete(id); else this.admittedProofIds.set(id, count - 1);
  }

  // authenticate an immutable old-process proof without consulting current disk context
  async verifyLiveProof(proof: NativeQuestionProcessCompatibility): Promise<boolean> {
    const value = objectRecord(proof);
    // reject malformed or widened live-proof shapes
    if (value === undefined || !exactKeys(value, ['kind', 'processLaunchGeneration', 'processProofId', 'contextClass', 'admittedAt']) || (value.kind !== 'codex' && value.kind !== 'omx') || !digestPattern.test(String(value.processLaunchGeneration)) || !digestPattern.test(String(value.contextClass)) || !/^proof_[a-f0-9]{24}$/u.test(String(value.processProofId)) || typeof value.admittedAt !== 'string' || !Number.isFinite(Date.parse(value.admittedAt))) return false;
    let records: NativeQuestionProofRecord[];
    try {
      records = await this.store.all();
    } catch {
      return false;
    }
    return records.some(record => record.kind === value.kind && record.installedGeneration === value.processLaunchGeneration && record.contextClass === value.contextClass && record.proofId === value.processProofId);
  }

  // before first initialization, require the spawned executable to match the admitted manifest
  async verifySpawnedExecutable(proof: NativeQuestionProcessCompatibility, actual: Pick<NativeQuestionDiscovery['dependencies'], 'hostExecutableContent' | 'hostExecutableEntrypoint'>): Promise<boolean> {
    if (!await this.verifyLiveProof(proof)) return false;
    try {
      const record = (await this.store.all()).find(candidate => candidate.proofId === proof.processProofId && candidate.installedGeneration === proof.processLaunchGeneration && candidate.contextClass === proof.contextClass);
      return record !== undefined && record.manifest.dependencies.hostExecutableContent === actual.hostExecutableContent && record.manifest.dependencies.hostExecutableEntrypoint === actual.hostExecutableEntrypoint;
    } catch { return false; }
  }

  // verify the full effective manifest collected from this actual initialized child
  async verifySpawnedManifest(proof: NativeQuestionProcessCompatibility, actual: NativeQuestionDiscovery): Promise<boolean> {
    if (!await this.verifyLiveProof(proof)) return false;
    try {
      const installed = createNativeQuestionInstalledContext(actual, proof.kind);
      return installed.installedGeneration === proof.processLaunchGeneration && installed.contextClass === proof.contextClass;
    } catch { return false; }
  }

  // turn private readiness into the only API-safe shape
  publicReadiness(readiness: NativeQuestionAdmissionReadiness): NativeQuestionReadiness {
    // retain fixed safe reasons without private identifiers
    if (readiness.state !== 'ready') return readiness;
    return Object.freeze({
      state: 'ready',
      kind: readiness.kind,
      generationId: shortIdentity('gen', readiness.installedGeneration),
      proofId: shortIdentity('proof', readiness.proofId),
      contextId: shortIdentity('ctx', readiness.contextClass),
      provedAt: readiness.provedAt
    });
  }

  // discover and compare current context against authenticated proofs
  private async inspect(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<Inspection> {
    let installed: NativeQuestionInstalledContext;
    try {
      const launchContext = parseNativeQuestionLaunchContext(context);
      installed = await this.discover(kind, launchContext);
    } catch {
      return { readiness: { state: 'unavailable', reason: 'compatibility_probe_unavailable' } };
    }
    let records: NativeQuestionProofRecord[];
    try {
      records = await this.store.all();
    } catch {
      return { installed, readiness: { state: 'unavailable', reason: 'compatibility_store_unavailable' } };
    }
    const proof = matchingProof(records, installed);
    // return readiness only for the exact current generation and context
    if (proof !== undefined) return { installed, readiness: { state: 'ready', kind, installedGeneration: installed.installedGeneration, contextClass: installed.contextClass, proofId: proof.proofId, provedAt: proof.provedAt } };
    const superseded = records.some(record => record.kind === kind);
    return { installed, readiness: { state: 'needs-validation', reason: superseded ? 'installed_context_changed' : 'validation_required' } };
  }

  // call the injected exact-host discovery seam for one launch selection
  private async discover(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeQuestionInstalledContext> {
    const value = await this.options.discovery.discover(kind, context);
    return createNativeQuestionInstalledContext(value, kind);
  }

  // discard expired authority tokens before enforcing the in-memory bound
  private pruneAdmissions(): void {
    const now = this.now().getTime();
    // remove only admissions whose short pre-launch lifetime ended
    for (const [token, admission] of this.admissions) {
      // preserve every still-current admission
      if (now - admission.createdAt <= this.admissionLifetimeMs) continue;
      this.admissions.delete(token);
    }
  }
}
