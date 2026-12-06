import { createHmac } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  NativeQuestionDiscoveryProblem,
  nativeQuestionContextDimensions,
  nativeQuestionDependencyDimensions,
  nativeQuestionOmxDimensions,
  type NativeQuestionContextDimension,
  type NativeQuestionDependencyDimension,
  type NativeQuestionDiscovery,
  type NativeQuestionDiscoverySource,
  type NativeQuestionKind,
  type NativeQuestionLaunchContext,
  type NativeQuestionOmxDimension
} from '../agent-compatibility/contracts.js';

export type NativeManifestEvidencePart =
  | Readonly<{ label: string; value: string }>
  | Readonly<{ label: string; contentSha256: string; bytes: number }>;

export type NativeManifestEvidenceSet<Dimension extends string> = Readonly<Record<Dimension, readonly NativeManifestEvidencePart[]>>;

export type NativeCodexHostFileEvidence = Readonly<{
  path: string;
  device: string;
  inode: string;
  mode: number;
  size: number;
  modifiedNs: string;
  contentSha256: string;
}>;

export type NativeCodexHostObservation = Readonly<{
  schemaVersion: 1;
  kind: NativeQuestionKind;
  bridgeIdentity: string;
  runtime: Readonly<{
    probe: 'metadata-only-app-server';
    discovery: 'proc-tree';
    pid: number;
    startTime: string;
    configuredProgramPath: string;
    entrypointPath: string;
    nativeExecutablePath: string;
  }>;
  configuredProgram: NativeCodexHostFileEvidence;
  entrypoint: NativeCodexHostFileEvidence;
  nativeExecutable: NativeCodexHostFileEvidence;
  effective: Readonly<{
    cwd: string;
    interactionMode: 'default';
    profile?: string;
    model?: string;
    reasoningEffort?: string;
  }>;
  dependencies: NativeManifestEvidenceSet<Exclude<NativeQuestionDependencyDimension, 'hostExecutableContent' | 'hostExecutableEntrypoint'>>;
  context: NativeManifestEvidenceSet<NativeQuestionContextDimension>;
  omx?: NativeManifestEvidenceSet<NativeQuestionOmxDimension>;
  diagnostics?: Readonly<{ runtimeVersion?: string; omxVersion?: string }>;
}>;

export interface NativeCodexHostEvidenceCollector {
  // collect read-only evidence in the configured program's actual host namespace
  collect(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<unknown>;
}

export type NativeCodexManifestDiscoveryOptions = Readonly<{
  evidence: NativeCodexHostEvidenceCollector;
  identityKey: Uint8Array;
  hostBridgeIdentity: string;
}>;

type ParsedPart =
  | { label: string; type: 'value'; value: string }
  | { label: string; type: 'content'; contentSha256: string; bytes: number };

type ParsedObservation = Omit<NativeCodexHostObservation, 'dependencies' | 'context' | 'omx'> & {
  dependencies: Record<Exclude<NativeQuestionDependencyDimension, 'hostExecutableContent' | 'hostExecutableEntrypoint'>, ParsedPart[]>;
  context: Record<NativeQuestionContextDimension, ParsedPart[]>;
  omx?: Record<NativeQuestionOmxDimension, ParsedPart[]>;
};

const derivedDependencies = new Set<NativeQuestionDependencyDimension>(['hostExecutableContent', 'hostExecutableEntrypoint']);
const collectedDependencies = nativeQuestionDependencyDimensions.filter((dimension): dimension is Exclude<NativeQuestionDependencyDimension, 'hostExecutableContent' | 'hostExecutableEntrypoint'> => !derivedDependencies.has(dimension));
const sha256 = /^[a-f0-9]{64}$/u;
const decimal = /^(?:0|[1-9][0-9]{0,39})$/u;
const maximumParts = 256;
const maximumPartsPerDimension = 32;
const maximumValueBytes = 64 * 1024;
const maximumPrivateBytes = 512 * 1024;

export class NativeCodexManifestUnavailableError extends Error {
  readonly code = 'native_codex_manifest_unavailable';

  // expose one content-free failure for every private collection error
  constructor() { super('native Codex compatibility discovery is unavailable'); }
}

// require one plain object before inspecting bridge evidence
function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// require an exact key set for every evidence object
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  return actual.length === sorted.length && actual.every((key, index) => key === sorted[index]);
}

// accept bounded text while optionally retaining structured private content
function text(value: unknown, limit: number, controls = false): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= limit && (controls || !/[\u0000-\u001f\u007f]/u.test(value));
}

// parse one private value or host-computed content identity
function parsePart(value: unknown): ParsedPart | undefined {
  const record = objectRecord(value);
  // private values remain memory-bounded and never enter output
  if (record !== undefined && exactKeys(record, ['label', 'value']) && text(record.label, 128) && text(record.value, maximumValueBytes, true) && !record.value.includes('\0')) return { label: record.label, type: 'value', value: record.value };
  // large host artifacts travel only as byte count plus SHA-256
  if (record !== undefined && exactKeys(record, ['label', 'contentSha256', 'bytes']) && text(record.label, 128) && typeof record.contentSha256 === 'string' && sha256.test(record.contentSha256) && Number.isSafeInteger(record.bytes) && Number(record.bytes) >= 0) return { label: record.label, type: 'content', contentSha256: record.contentSha256, bytes: Number(record.bytes) };
  return undefined;
}

// parse complete ordered evidence for every required dimension
function parseSet<Dimension extends string>(value: unknown, dimensions: readonly Dimension[], budget: { parts: number; bytes: number }): Record<Dimension, ParsedPart[]> | undefined {
  const record = objectRecord(value);
  // exact discovery cannot omit or invent dimensions
  if (record === undefined || !exactKeys(record, dimensions)) return undefined;
  const parsed = {} as Record<Dimension, ParsedPart[]>;
  // preserve order for precedence-sensitive config and instruction layers
  for (const dimension of dimensions) {
    const values = record[dimension];
    // every identity needs at least one bounded contribution
    if (!Array.isArray(values) || values.length < 1 || values.length > maximumPartsPerDimension) return undefined;
    const parts: ParsedPart[] = [];
    const labels = new Set<string>();
    // duplicate labels would make precedence ambiguous
    for (const candidate of values) {
      const part = parsePart(candidate);
      // enforce one global bounded private observation
      if (part === undefined || labels.has(part.label) || ++budget.parts > maximumParts) return undefined;
      labels.add(part.label);
      budget.bytes += part.type === 'value' ? Buffer.byteLength(part.value) : 0;
      // raw values never exceed the private collection bound
      if (budget.bytes > maximumPrivateBytes) return undefined;
      parts.push(part);
    }
    parsed[dimension] = parts;
  }
  return parsed;
}

// parse one executable host artifact with exact stat and content evidence
function parseFile(value: unknown): NativeCodexHostFileEvidence | undefined {
  const record = objectRecord(value);
  const keys = ['path', 'device', 'inode', 'mode', 'size', 'modifiedNs', 'contentSha256'];
  // require a nonempty regular executable and no version allowlist
  if (record === undefined || !exactKeys(record, keys) || !text(record.path, 4096) || !isAbsolute(record.path) || typeof record.device !== 'string' || !decimal.test(record.device) || typeof record.inode !== 'string' || !decimal.test(record.inode) || !Number.isSafeInteger(record.mode) || (Number(record.mode) & 0o170000) !== 0o100000 || (Number(record.mode) & 0o111) === 0 || !Number.isSafeInteger(record.size) || Number(record.size) <= 0 || typeof record.modifiedNs !== 'string' || !decimal.test(record.modifiedNs) || typeof record.contentSha256 !== 'string' || !sha256.test(record.contentSha256)) return undefined;
  return { path: record.path, device: record.device, inode: record.inode, mode: Number(record.mode), size: Number(record.size), modifiedNs: record.modifiedNs, contentSha256: record.contentSha256 };
}

// parse the metadata-only app-server child and its actual executable lineage
function parseRuntime(value: unknown): NativeCodexHostObservation['runtime'] | undefined {
  const record = objectRecord(value);
  const keys = ['probe', 'discovery', 'pid', 'startTime', 'configuredProgramPath', 'entrypointPath', 'nativeExecutablePath'];
  // only a live proc-tree observation can identify the wrapper and selected native binary
  if (record === undefined || !exactKeys(record, keys) || record.probe !== 'metadata-only-app-server' || record.discovery !== 'proc-tree' || !Number.isSafeInteger(record.pid) || Number(record.pid) <= 0 || typeof record.startTime !== 'string' || !decimal.test(record.startTime) || !text(record.configuredProgramPath, 4096) || !isAbsolute(record.configuredProgramPath) || !text(record.entrypointPath, 4096) || !isAbsolute(record.entrypointPath) || !text(record.nativeExecutablePath, 4096) || !isAbsolute(record.nativeExecutablePath)) return undefined;
  return { probe: 'metadata-only-app-server', discovery: 'proc-tree', pid: Number(record.pid), startTime: record.startTime, configuredProgramPath: record.configuredProgramPath, entrypointPath: record.entrypointPath, nativeExecutablePath: record.nativeExecutablePath };
}

// parse exact effective values used by the metadata child
function parseEffective(value: unknown): NativeCodexHostObservation['effective'] | undefined {
  const record = objectRecord(value);
  const optional = ['profile', 'model', 'reasoningEffort'].filter(key => record?.[key] !== undefined);
  // default mode is mandatory and selected values stay bounded
  if (record === undefined || !exactKeys(record, ['cwd', 'interactionMode', ...optional]) || !text(record.cwd, 4096) || !isAbsolute(record.cwd) || record.interactionMode !== 'default' || record.profile !== undefined && !text(record.profile, 256) || record.model !== undefined && !text(record.model, 256) || record.reasoningEffort !== undefined && !text(record.reasoningEffort, 128)) return undefined;
  return { cwd: record.cwd, interactionMode: 'default', ...(record.profile === undefined ? {} : { profile: record.profile as string }), ...(record.model === undefined ? {} : { model: record.model as string }), ...(record.reasoningEffort === undefined ? {} : { reasoningEffort: record.reasoningEffort as string }) };
}

// accept bounded diagnostics without treating versions as compatibility ceilings
function parseDiagnostics(value: unknown, kind: NativeQuestionKind): NativeQuestionDiscovery['diagnostics'] | undefined | false {
  // version text is optional because content identities are authoritative
  if (value === undefined) return undefined;
  const record = objectRecord(value);
  const optional = ['runtimeVersion', ...(kind === 'omx' ? ['omxVersion'] : [])].filter(key => record?.[key] !== undefined);
  // reject widened diagnostics while accepting arbitrary newer versions
  if (record === undefined || !exactKeys(record, optional) || record.runtimeVersion !== undefined && !text(record.runtimeVersion, 128) || record.omxVersion !== undefined && !text(record.omxVersion, 128)) return false;
  return { ...(record.runtimeVersion === undefined ? {} : { runtimeVersion: record.runtimeVersion as string }), ...(record.omxVersion === undefined ? {} : { omxVersion: record.omxVersion as string }) };
}

// parse and cross-bind one complete verified-host observation
function parseObservation(value: unknown, kind: NativeQuestionKind, launch: NativeQuestionLaunchContext, bridgeIdentity: string): ParsedObservation | undefined {
  const record = objectRecord(value);
  const optional = ['omx', 'diagnostics'].filter(key => record?.[key] !== undefined);
  const keys = ['schemaVersion', 'kind', 'bridgeIdentity', 'runtime', 'configuredProgram', 'entrypoint', 'nativeExecutable', 'effective', 'dependencies', 'context', ...optional];
  // bind the result to the requested kind, bridge and schema
  if (record === undefined || !exactKeys(record, keys) || record.schemaVersion !== 1 || record.kind !== kind || record.bridgeIdentity !== bridgeIdentity) return undefined;
  const runtime = parseRuntime(record.runtime);
  const configuredProgram = parseFile(record.configuredProgram);
  const entrypoint = parseFile(record.entrypoint);
  const nativeExecutable = parseFile(record.nativeExecutable);
  const effective = parseEffective(record.effective);
  // runtime paths must name the exact artifacts that were hashed on the host
  if (runtime === undefined || configuredProgram === undefined || entrypoint === undefined || nativeExecutable === undefined || effective === undefined || runtime.configuredProgramPath !== configuredProgram.path || runtime.entrypointPath !== entrypoint.path || runtime.nativeExecutablePath !== nativeExecutable.path) return undefined;
  // requested overrides and working directory must be effective in the observed child
  if (effective.cwd !== launch.cwd || effective.interactionMode !== launch.interactionMode || launch.profile !== undefined && effective.profile !== launch.profile || launch.model !== undefined && effective.model !== launch.model || launch.reasoningEffort !== undefined && effective.reasoningEffort !== launch.reasoningEffort) return undefined;
  const budget = { parts: 0, bytes: 0 };
  const dependencies = parseSet(record.dependencies, collectedDependencies, budget);
  const context = parseSet(record.context, nativeQuestionContextDimensions, budget);
  const omx = record.omx === undefined ? undefined : parseSet(record.omx, nativeQuestionOmxDimensions, budget);
  const diagnostics = parseDiagnostics(record.diagnostics, kind);
  // OMX requires all plugin dimensions and plain Codex must carry none
  if (dependencies === undefined || context === undefined || diagnostics === false || (kind === 'omx') !== (omx !== undefined)) return undefined;
  return {
    schemaVersion: 1,
    kind,
    bridgeIdentity,
    runtime,
    configuredProgram,
    entrypoint,
    nativeExecutable,
    effective,
    dependencies,
    context,
    ...(omx === undefined ? {} : { omx }),
    ...(diagnostics === undefined ? {} : { diagnostics })
  };
}

// add one unambiguous length-framed value to an opaque identity
function frame(hash: ReturnType<typeof createHmac>, value: string): void {
  const bytes = Buffer.from(value);
  hash.update(String(bytes.length));
  hash.update(':');
  hash.update(bytes);
}

// derive one installation-keyed dimension identity
function identity(key: Buffer, scope: string, parts: readonly ParsedPart[]): string {
  const hash = createHmac('sha256', key);
  frame(hash, 'rac-native-codex-manifest/v1');
  frame(hash, scope);
  // preserve contribution type and precedence order
  for (const part of parts) {
    frame(hash, part.label);
    frame(hash, part.type);
    // protect raw paths, config and possible secrets behind the private key
    if (part.type === 'value') frame(hash, part.value);
    // bind host-computed content to its exact byte count
    if (part.type === 'content') {
      frame(hash, String(part.bytes));
      frame(hash, part.contentSha256);
    }
  }
  return hash.digest('base64url');
}

// express an actual host file as path, stat and content contributions
function fileParts(label: string, file: NativeCodexHostFileEvidence): ParsedPart[] {
  return [
    { label: `${label}/path`, type: 'value', value: file.path },
    { label: `${label}/stat`, type: 'value', value: `${file.device}:${file.inode}:${file.mode}:${file.modifiedNs}` },
    { label: `${label}/content`, type: 'content', bytes: file.size, contentSha256: file.contentSha256 }
  ];
}

// bind selected launch values only to their owning context dimensions
function effectiveParts(dimension: NativeQuestionContextDimension, observation: ParsedObservation): ParsedPart[] {
  const parts = [...observation.context[dimension]];
  // keep unrelated dimensions stable when one launch selection changes
  if (dimension === 'cwd') parts.unshift({ label: 'effective-cwd', type: 'value', value: observation.effective.cwd });
  if (dimension === 'interactionMode') parts.unshift({ label: 'effective-interaction-mode', type: 'value', value: observation.effective.interactionMode });
  if (dimension === 'profile') parts.unshift({ label: 'effective-profile', type: 'value', value: observation.effective.profile ?? 'native-default' });
  if (dimension === 'modelFamily') parts.unshift({ label: 'effective-model', type: 'value', value: observation.effective.model ?? 'native-default' });
  if (dimension === 'reasoningEffort') parts.unshift({ label: 'effective-reasoning-effort', type: 'value', value: observation.effective.reasoningEffort ?? 'native-default' });
  return parts;
}

/**
 * Produces installed-context discovery identities from injected read-only host evidence. The host
 * source must launch the configured app-server through the verified bridge, use only metadata RPCs,
 * hash host artifacts in that namespace, and return its exact proc-tree observation.
 */
export class NativeCodexManifestDiscovery implements NativeQuestionDiscoverySource {
  private readonly key: Buffer;

  // retain one private identity key and expected verified host bridge generation
  constructor(private readonly options: NativeCodexManifestDiscoveryOptions) {
    this.key = Buffer.from(options.identityKey);
    // enough entropy is required to hide dictionary-sized path and config values
    if (this.key.length < 32 || this.key.length > 128 || !text(options.hostBridgeIdentity, 256)) throw new RangeError('invalid native Codex manifest discovery options');
  }

  // derive the same executable identities for an actual admitted holder before any model turn
  executableIdentities(observation: Pick<NativeCodexHostObservation, 'runtime' | 'configuredProgram' | 'entrypoint' | 'nativeExecutable'>): Pick<NativeQuestionDiscovery['dependencies'], 'hostExecutableContent' | 'hostExecutableEntrypoint'> {
    const runtimeParts: ParsedPart[] = [
      { label: 'bridge', type: 'value', value: this.options.hostBridgeIdentity },
      { label: 'probe', type: 'value', value: observation.runtime.probe },
      { label: 'discovery', type: 'value', value: observation.runtime.discovery }
    ];
    const files = [...fileParts('configured-program', observation.configuredProgram), ...fileParts('entrypoint', observation.entrypoint), ...fileParts('native-executable', observation.nativeExecutable)];
    return { hostExecutableContent: identity(this.key, 'dependency/hostExecutableContent', files), hostExecutableEntrypoint: identity(this.key, 'dependency/hostExecutableEntrypoint', [...runtimeParts, ...files]) };
  }

  // collect exact identities without issuing readiness or running an inference
  async discover(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeQuestionDiscovery> {
    try {
      // reject invalid calls before touching the host bridge
      if (kind !== 'codex' && kind !== 'omx' || !text(context.cwd, 4096) || !isAbsolute(context.cwd) || context.interactionMode !== 'default') throw new NativeCodexManifestUnavailableError();
      return this.fromObservation(kind, context, await this.options.evidence.collect(kind, context));
    } catch (error) {
      // collapse helper, bridge and validation failures without leaking evidence
      if (error instanceof NativeQuestionDiscoveryProblem) throw error;
      throw new NativeCodexManifestUnavailableError();
    }
  }

  // apply identical keyed manifest derivation to the actual spawned child's private metadata
  fromObservation(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, observed: unknown): NativeQuestionDiscovery {
    try {
      const observation = parseObservation(observed, kind, context, this.options.hostBridgeIdentity);
      // missing executable or same-path evidence fails closed
      if (observation === undefined) throw new NativeCodexManifestUnavailableError();
      const dependencies = { ...this.executableIdentities(observation) } as Record<NativeQuestionDependencyDimension, string>;
      // derive remaining dimensions independently for precise invalidation
      for (const dimension of collectedDependencies) dependencies[dimension] = identity(this.key, `dependency/${dimension}`, observation.dependencies[dimension]);
      const manifestContext = {} as Record<NativeQuestionContextDimension, string>;
      // return only keyed identities, never raw paths or evidence
      for (const dimension of nativeQuestionContextDimensions) manifestContext[dimension] = identity(this.key, `context/${dimension}`, effectiveParts(dimension, observation));
      let omx: Record<NativeQuestionOmxDimension, string> | undefined;
      // include OMX only when its complete selected plugin surface was observed
      if (observation.omx !== undefined) {
        omx = {} as Record<NativeQuestionOmxDimension, string>;
        for (const dimension of nativeQuestionOmxDimensions) omx[dimension] = identity(this.key, `omx/${dimension}`, observation.omx[dimension]);
      }
      return {
        schemaVersion: 1,
        kind,
        dependencies,
        context: manifestContext,
        ...(omx === undefined ? {} : { omx }),
        ...(observation.diagnostics === undefined ? {} : { diagnostics: observation.diagnostics })
      };
    } catch {
      // collapse helper, bridge and validation failures without leaking evidence
      throw new NativeCodexManifestUnavailableError();
    }
  }
}
