import { randomBytes } from 'node:crypto';
import { NativeQuestionDiscoveryProblem, nativeQuestionContextDimensions, nativeQuestionDependencyDimensions, nativeQuestionOmxDimensions } from './contracts.js';
import type {
  NativeQuestionAdmissionReadiness,
  NativeQuestionDiscovery,
  NativeQuestionDiscoverySource,
  NativeQuestionInstalledContext,
  NativeQuestionKind,
  NativeQuestionLaunchContext,
  NativeQuestionProcessCompatibility,
  NativeQuestionReadiness,
  NativeQuestionReason
} from './contracts.js';
import { compatibilityDigest, createNativeQuestionInstalledContext, equivalentNativeQuestionContext, parseNativeQuestionLaunchContext } from './manifest.js';
import { NativeQuestionProofStore, nativeQuestionProofTimestamp, type NativeQuestionProofRecord } from './store.js';

const admissionTokenBrand: unique symbol = Symbol('native-question-admission');
const digestPattern = /^[a-f0-9]{64}$/u;
const defaultAdmissionLifetimeMs = 30_000;
const maximumOutstandingAdmissions = 64;

export type NativeQuestionAdmissionToken = Readonly<{
  tokenId: string;
  kind: NativeQuestionKind;
  [admissionTokenBrand]: true;
}>;

export type NativeQuestionPreparedLaunch =
  | Readonly<{ state: 'admitted'; admission: NativeQuestionAdmissionToken }>
  | Readonly<{ state: 'refused'; readiness: NativeQuestionReadiness; mismatch?: string }>;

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
  mismatch?: string;
}>;

export type NativeQuestionCompatibilityServiceOptions = Readonly<{
  storeDirectory: string;
  discovery: NativeQuestionDiscoverySource;
  retainedProofIds?: () => Promise<ReadonlySet<string>>;
  now?: () => Date;
  admissionLifetimeMs?: number;
}>;

// carry one safe refusal reason across internal launch boundaries
export class NativeQuestionAdmissionError extends Error {
  constructor(readonly reason: NativeQuestionReason | 'invalid_admission', readonly mismatch?: string) {
    super('native question admission refused');
    this.name = 'NativeQuestionAdmissionError';
  }
}

// carry only reviewed content-free reasons across discovery failures
function discoveryReason(kind: NativeQuestionKind, error: unknown): NativeQuestionReason {
  if (error instanceof NativeQuestionDiscoveryProblem && (error.reason === 'host_bridge_build_mismatch' || kind === 'omx' && (error.reason === 'omx_hook_trust_required' || error.reason === 'omx_workflow_launch_unproved'))) return error.reason;
  return 'compatibility_probe_unavailable';
}

// choose the newest exact admission for one installed context
function matchingProof(records: readonly NativeQuestionProofRecord[], installed: NativeQuestionInstalledContext): NativeQuestionProofRecord | undefined {
  return records
    .filter(record => record.kind === installed.manifest.kind && record.installedGeneration === installed.installedGeneration && record.contextClass === installed.contextClass)
    .sort((left, right) => nativeQuestionProofTimestamp(right).localeCompare(nativeQuestionProofTimestamp(left)) || right.proofId.localeCompare(left.proofId))[0];
}

// identify only the fixed manifest dimension that changed, never either opaque identity
function installedContextMismatch(left: NativeQuestionInstalledContext, right: NativeQuestionInstalledContext): string {
  // context-class drift takes priority because it changes the selected execution context
  for (const dimension of nativeQuestionContextDimensions) {
    if (left.manifest.context[dimension] !== right.manifest.context[dimension]) return `ctx_${dimension.replace(/[A-Z]/gu, letter => `_${letter.toLowerCase()}`)}`;
  }
  // executable and protocol changes are reported only by their public dimension name
  for (const dimension of nativeQuestionDependencyDimensions) {
    if (left.manifest.dependencies[dimension] !== right.manifest.dependencies[dimension]) return `dep_${dimension.replace(/[A-Z]/gu, letter => `_${letter.toLowerCase()}`)}`;
  }
  // OMX inventory changes remain distinct from generic native dependencies
  for (const dimension of nativeQuestionOmxDimensions) {
    if (left.manifest.omx?.[dimension] !== right.manifest.omx?.[dimension]) return `omx_${dimension.replace(/[A-Z]/gu, letter => `_${letter.toLowerCase()}`)}`;
  }
  return 'manifest';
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
  // pin each in-flight admission until its holder is durably recorded or explicitly refused
  private readonly admittedProofIds = new Map<string, number>();
  private readonly leasedProofs = new WeakSet<NativeQuestionProcessCompatibility>();

  // bind trusted discovery and private storage once
  constructor(private readonly options: NativeQuestionCompatibilityServiceOptions) {
    this.store = new NativeQuestionProofStore(options.storeDirectory);
    this.now = options.now ?? (() => new Date());
    this.admissionLifetimeMs = options.admissionLifetimeMs ?? defaultAdmissionLifetimeMs;
    // reject unsafe token lifetimes at composition time
    if (!Number.isSafeInteger(this.admissionLifetimeMs) || this.admissionLifetimeMs <= 0 || this.admissionLifetimeMs > 5 * 60_000) throw new Error('invalid native question admission lifetime');
  }

  // inspect trusted host context and persist its exact authenticated admission
  async readiness(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeQuestionReadiness> {
    return this.publicReadiness((await this.inspect(kind, context)).readiness);
  }

  // mint one private in-memory admission after current exact discovery
  async prepareLaunch(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeQuestionPreparedLaunch> {
    const inspection = await this.inspect(kind, context);
    // refuse without creating a token when discovery or authenticated storage is unavailable
    if (inspection.readiness.state !== 'ready' || inspection.installed === undefined) return { state: 'refused', readiness: this.publicReadiness(inspection.readiness), ...(inspection.mismatch === undefined ? {} : { mismatch: inspection.mismatch }) };
    this.pruneAdmissions();
    // bound unconsumed internal authority
    if (this.admissions.size >= maximumOutstandingAdmissions) return { state: 'refused', readiness: { state: 'unavailable', reason: 'compatibility_store_unavailable' } };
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
      } catch (error) {
        throw new NativeQuestionAdmissionError(discoveryReason(admission.kind, error));
      }
      // reject any relevant change after token issuance
      if (!equivalentNativeQuestionContext(admission.installed, current)) {
        const mismatch = installedContextMismatch(admission.installed, current);
        console.warn(`[native question admission] ${mismatch}`);
        throw new NativeQuestionAdmissionError('installed_context_changed', mismatch);
      }
      let records: NativeQuestionProofRecord[];
      try {
        records = await this.store.all();
      } catch {
        throw new NativeQuestionAdmissionError('compatibility_store_unavailable');
      }
      const proof = matchingProof(records, current);
      // require the same authenticated record that minted the token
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
    // reject malformed or widened live-proof shapes
    if (proof === null || typeof proof !== 'object' || Array.isArray(proof) || Object.keys(proof).sort().join(',') !== 'admittedAt,contextClass,kind,processLaunchGeneration,processProofId' || (proof.kind !== 'codex' && proof.kind !== 'omx') || !digestPattern.test(proof.processLaunchGeneration) || !digestPattern.test(proof.contextClass) || !/^proof_[a-f0-9]{24}$/u.test(proof.processProofId) || typeof proof.admittedAt !== 'string' || !Number.isFinite(Date.parse(proof.admittedAt))) return false;
    let records: NativeQuestionProofRecord[];
    try {
      records = await this.store.all();
    } catch {
      return false;
    }
    return records.some(record => record.kind === proof.kind && record.installedGeneration === proof.processLaunchGeneration && record.contextClass === proof.contextClass && record.proofId === proof.processProofId);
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
      const record = (await this.store.all()).find(candidate => candidate.proofId === proof.processProofId
        && candidate.installedGeneration === proof.processLaunchGeneration && candidate.contextClass === proof.contextClass);
      // a missing immutable proof cannot supply a comparison baseline
      if (record === undefined) return false;
      const expected = { manifest: record.manifest, installedGeneration: record.installedGeneration, contextClass: record.contextClass };
      const matches = installed.installedGeneration === expected.installedGeneration && installed.contextClass === expected.contextClass;
      // expose only the fixed public dimension name, never either opaque identity
      if (!matches) console.warn(`[native question spawned] ${installedContextMismatch(expected, installed)}`);
      return matches;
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

  // discover and authenticate one exact host context without user interaction
  private async inspect(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<Inspection> {
    let launchContext: NativeQuestionLaunchContext;
    let installed: NativeQuestionInstalledContext;
    try {
      launchContext = parseNativeQuestionLaunchContext(context);
      installed = await this.discover(kind, launchContext);
    } catch (error) {
      // expose only the reviewed operator-actionable discovery reason
      return { readiness: { state: 'unavailable', reason: discoveryReason(kind, error) } };
    }
    let records: NativeQuestionProofRecord[];
    try {
      records = await this.store.all();
    } catch {
      return { installed, readiness: { state: 'unavailable', reason: 'compatibility_store_unavailable' } };
    }
    const existing = matchingProof(records, installed);
    // reuse either a legacy proof or a metadata admission for this exact context
    if (existing !== undefined) return { installed, readiness: this.ready(kind, installed, existing) };
    let current: NativeQuestionInstalledContext;
    try {
      current = await this.discover(kind, launchContext);
    } catch (error) {
      return { installed, readiness: { state: 'unavailable', reason: discoveryReason(kind, error) } };
    }
    // do not persist discovery metadata that changed during inspection
    if (!equivalentNativeQuestionContext(installed, current)) {
      const mismatch = installedContextMismatch(installed, current);
      console.warn(`[native question admission] ${mismatch}`);
      return { installed, readiness: { state: 'unavailable', reason: 'installed_context_changed' }, mismatch };
    }
    try {
      const proof = await this.store.admit(current, this.now().toISOString(), `proof_${randomBytes(12).toString('hex')}`, this.retainedProofs());
      return { installed: current, readiness: this.ready(kind, current, proof) };
    } catch {
      // authentication, capacity, and artifact failures all remain fail-closed
      return { installed: current, readiness: { state: 'unavailable', reason: 'compatibility_store_unavailable' } };
    }
  }

  // build one private ready result from an authenticated exact record
  private ready(kind: NativeQuestionKind, installed: NativeQuestionInstalledContext, proof: NativeQuestionProofRecord): NativeQuestionAdmissionReadiness {
    return { state: 'ready', kind, installedGeneration: installed.installedGeneration, contextClass: installed.contextClass, proofId: proof.proofId, provedAt: nativeQuestionProofTimestamp(proof) };
  }

  // include live holders and in-flight tokens in bounded-record retention
  private retainedProofs(): (() => Promise<ReadonlySet<string>>) | undefined {
    if (this.options.retainedProofIds === undefined && this.admittedProofIds.size === 0 && this.admissions.size === 0) return undefined;
    return async () => new Set([
      ...(this.options.retainedProofIds === undefined ? [] : await this.options.retainedProofIds()),
      ...this.admittedProofIds.keys(),
      ...[...this.admissions.values()].map(admission => admission.proofId)
    ]);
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
