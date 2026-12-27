import { gte, valid } from 'semver';
import type { NativeQuestionDiscovery, NativeQuestionLaunchContext, NativeQuestionProcessCompatibility } from '../agent-compatibility/contracts.js';
import type { NativeQuestionCompatibilityService } from '../agent-compatibility/service.js';
import { isObject } from '../transports/structured.js';

export type ManagedOmxQualification = Readonly<{ version: string; generation: string; contextClass: string }>;
export type ManagedOmxNativeEvidence = Readonly<{ manifest: NativeQuestionDiscovery; version: string }>;
type Compatibility = Pick<NativeQuestionCompatibilityService, 'prepareLaunch' | 'consumeLaunchAdmission' | 'verifySpawnedManifest' | 'releaseLaunchProof'>;
const identity = /^[a-f0-9]{64}$/u;

// resolve the one maintained initializer for metadata and actual stock startup
export function stockOmxInitializerCommand(value: unknown, cwd: string): string | undefined {
  const entries = isObject(value) && Array.isArray(value.data) ? value.data : [];
  const entry = entries.length === 1 && isObject(entries[0]) ? entries[0] : undefined;
  // neither copied labels nor a hook from another workspace can authorize startup
  if (entry?.cwd !== cwd || !Array.isArray(entry.hooks)) return undefined;
  const rows = entry.hooks.filter(row => isObject(row) && row.eventName === 'sessionStart' && row.enabled === true
    && row.source === 'plugin' && typeof row.pluginId === 'string' && row.pluginId.split('@')[0] === 'oh-my-codex');
  return rows.length === 1 && isObject(rows[0]) && typeof rows[0].command === 'string' ? rows[0].command : undefined;
}

// derive a durable comparison identity from fresh native admission and observed candidate metadata
export async function qualifyManagedOmxLaunch(context: NativeQuestionLaunchContext, minimumVersion: string, compatibility: Compatibility,
  observe: (context: NativeQuestionLaunchContext) => Promise<ManagedOmxNativeEvidence | undefined>): Promise<ManagedOmxQualification | undefined> {
  // a malformed version request cannot trigger native discovery
  if (valid(minimumVersion) !== minimumVersion) return undefined;
  let proof: NativeQuestionProcessCompatibility | undefined;
  try {
    const prepared = await compatibility.prepareLaunch('omx', context);
    // use the ordinary metadata-only admission without mutating trust policy
    if (prepared.state !== 'admitted') return undefined;
    proof = await compatibility.consumeLaunchAdmission(prepared.admission);
    // retain only exact stock compatibility coordinates
    if (proof.kind !== 'omx' || !identity.test(proof.processLaunchGeneration) || !identity.test(proof.contextClass)) return undefined;
    const actual = await observe(context);
    // the wrapper and selected plugin must share a version and match the exact manifest
    if (actual?.manifest.kind !== 'omx' || actual.manifest.diagnostics?.omxVersion !== actual.version
        || valid(actual.version) !== actual.version || !gte(actual.version, minimumVersion)
        || !await compatibility.verifySpawnedManifest(proof, actual.manifest)) return undefined;
    return Object.freeze({ version: actual.version, generation: proof.processLaunchGeneration, contextClass: proof.contextClass });
  } catch { return undefined; }
  finally {
    // metadata qualification never transfers a live worker admission lease
    if (proof !== undefined) compatibility.releaseLaunchProof(proof);
  }
}

export type ManagedOmxSource = Readonly<{ id: string; conversation: string; generation: string }>;
export type ManagedOmxSuccessor = Readonly<{ id: string; conversation?: string; generation: string; connected: boolean;
  kind: string; version?: string; stockLaunchGeneration?: string; stockContextClass?: string }>;

// require a verified new native writer rather than a successful restart request
export function confirmManagedOmxSuccessor(source: ManagedOmxSource, target: ManagedOmxQualification, after?: ManagedOmxSuccessor): boolean {
  return after?.kind === 'omx' && after.connected && source.id === after.id && source.conversation === after.conversation
    && source.generation !== after.generation && after.stockLaunchGeneration === target.generation && after.stockContextClass === target.contextClass
    && after.version !== undefined && valid(after.version) === after.version && valid(target.version) === target.version && gte(after.version, target.version);
}
