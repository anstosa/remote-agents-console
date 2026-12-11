import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  nativeQuestionContextDimensions,
  nativeQuestionDependencyDimensions,
  nativeQuestionKinds,
  nativeQuestionOmxDimensions,
  type NativeQuestionContextDimension,
  type NativeQuestionDependencyDimension,
  type NativeQuestionDiscovery,
  type NativeQuestionIdentitySet,
  type NativeQuestionInstalledContext,
  type NativeQuestionKind,
  type NativeQuestionLaunchContext,
  type NativeQuestionManifest,
  type NativeQuestionOmxDimension
} from './contracts.js';

const identityPattern = /^(?:[a-f0-9]{64}|[a-zA-Z0-9_-]{43})$/u;
const maximumDiagnosticVersionLength = 128;
const maximumLaunchValueLength = 4096;
const launchSecurityValues = Object.freeze({
  filesystem: new Set(['inherit', 'read-only', 'workspace-write', 'danger-full-access']),
  approvals: new Set(['inherit', 'untrusted', 'on-failure', 'on-request', 'never']),
  bypass: new Set(['inherit', 'dangerous'])
});

// recognize an ordinary json record
function objectRecord(value: unknown): Record<string, unknown> | undefined {
  // reject arrays and scalar values
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

// require an exact bounded object shape
function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

// parse every reviewed identity dimension conservatively
function identitySet<Dimension extends string>(value: unknown, dimensions: readonly Dimension[]): NativeQuestionIdentitySet<Dimension> | undefined {
  const record = objectRecord(value);
  // require every and only reviewed dimensions
  if (record === undefined || !exactKeys(record, dimensions)) return undefined;
  const parsed = {} as Record<Dimension, string>;
  // preserve the reviewed dimension order in the private manifest
  for (const dimension of dimensions) {
    const identity = record[dimension];
    // accept only opaque fixed-size identities
    if (typeof identity !== 'string' || !identityPattern.test(identity)) return undefined;
    parsed[dimension] = identity;
  }
  return Object.freeze(parsed) as NativeQuestionIdentitySet<Dimension>;
}

// parse diagnostic versions without making them compatibility inputs
function diagnostics(value: unknown, kind: NativeQuestionKind): NativeQuestionDiscovery['diagnostics'] | undefined | false {
  // allow diagnostics to be omitted entirely
  if (value === undefined) return undefined;
  const record = objectRecord(value);
  // constrain diagnostics to version labels only
  if (record === undefined || !Object.keys(record).every(key => key === 'runtimeVersion' || kind === 'omx' && key === 'omxVersion')) return false;
  // require short printable version labels when present
  if (![record.runtimeVersion, record.omxVersion].every(item => item === undefined || typeof item === 'string' && item.length > 0 && item.length <= maximumDiagnosticVersionLength && !/[\u0000-\u001f\u007f]/u.test(item))) return false;
  return Object.freeze({
    ...(typeof record.runtimeVersion === 'string' ? { runtimeVersion: record.runtimeVersion } : {}),
    ...(typeof record.omxVersion === 'string' ? { omxVersion: record.omxVersion } : {})
  });
}

// parse a launch selection without treating it as discovered proof
export function parseNativeQuestionLaunchContext(value: unknown): NativeQuestionLaunchContext {
  const record = objectRecord(value);
  const optionalKeys = ['profile', 'model', 'reasoningEffort', 'responseOrigin', 'security'].filter(key => record?.[key] !== undefined);
  // require the exact normal-mode selection shape
  if (record === undefined || record.interactionMode !== 'default' || !exactKeys(record, ['cwd', 'interactionMode', ...optionalKeys])) throw new Error('invalid native question launch context');
  const strings = [record.cwd, ...optionalKeys.filter(key => key !== 'security').map(key => record[key])];
  // reject empty, unbounded, or control-bearing selectors
  if (!strings.every(item => typeof item === 'string' && item.length > 0 && item.length <= maximumLaunchValueLength && !/[\u0000-\u001f\u007f]/u.test(item)) || !isAbsolute(record.cwd as string)) throw new Error('invalid native question launch context');
  let responseOrigin: string | undefined;
  // accept only one canonical public response origin
  try {
    const parsed = record.responseOrigin === undefined ? undefined : new URL(record.responseOrigin as string);
    responseOrigin = parsed !== undefined && (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.username === '' && parsed.password === '' && parsed.origin === record.responseOrigin ? parsed.origin : undefined;
  } catch { responseOrigin = undefined; }
  // require an exact credential-free http(s) origin when one is present
  if (record.responseOrigin !== undefined && responseOrigin === undefined) throw new Error('invalid native question launch context');
  const security = record.security === undefined ? undefined : objectRecord(record.security);
  // accept only the semantic Codex security axes and their reviewed enum values
  if (security !== undefined && (!exactKeys(security, Object.keys(security).filter(key => key === 'filesystem' || key === 'approvals' || key === 'bypass')) || Object.keys(security).length === 0 || !Object.entries(security).every(([key, selected]) => typeof selected === 'string' && launchSecurityValues[key as keyof typeof launchSecurityValues]?.has(selected)))) throw new Error('invalid native question launch context');
  return Object.freeze({
    cwd: record.cwd as string,
    interactionMode: 'default',
    ...(typeof record.profile === 'string' ? { profile: record.profile } : {}),
    ...(typeof record.model === 'string' ? { model: record.model } : {}),
    ...(typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {}),
    ...(responseOrigin === undefined ? {} : { responseOrigin }),
    ...(security === undefined ? {} : { security: Object.freeze({ ...security }) as Readonly<Record<string, string>> })
  });
}

// parse one exact discovery result from the trusted host-context seam
export function parseNativeQuestionDiscovery(value: unknown, expectedKind?: NativeQuestionKind): NativeQuestionDiscovery {
  const record = objectRecord(value);
  // reject missing, extra, and cross-kind discovery data
  if (record === undefined || record.schemaVersion !== 1 || !nativeQuestionKinds.includes(record.kind as NativeQuestionKind) || expectedKind !== undefined && record.kind !== expectedKind) throw new Error('native question discovery unavailable');
  const kind = record.kind as NativeQuestionKind;
  const allowedKeys = ['schemaVersion', 'kind', 'dependencies', 'context', ...(kind === 'omx' ? ['omx'] : []), ...(record.diagnostics === undefined ? [] : ['diagnostics'])];
  // require the kind-specific exact shape
  if (!exactKeys(record, allowedKeys)) throw new Error('native question discovery unavailable');
  const dependencies = identitySet<NativeQuestionDependencyDimension>(record.dependencies, nativeQuestionDependencyDimensions);
  const context = identitySet<NativeQuestionContextDimension>(record.context, nativeQuestionContextDimensions);
  const omx = kind === 'omx' ? identitySet<NativeQuestionOmxDimension>(record.omx, nativeQuestionOmxDimensions) : undefined;
  const parsedDiagnostics = diagnostics(record.diagnostics, kind);
  // fail closed on any incomplete or malformed identity set
  if (dependencies === undefined || context === undefined || kind === 'omx' && omx === undefined || parsedDiagnostics === false) throw new Error('native question discovery unavailable');
  return Object.freeze({
    schemaVersion: 1,
    kind,
    dependencies,
    context,
    ...(omx === undefined ? {} : { omx }),
    ...(parsedDiagnostics === undefined ? {} : { diagnostics: parsedDiagnostics })
  });
}

// serialize a json value with stable recursive key ordering
export function canonicalCompatibilityJson(value: unknown): string {
  // preserve primitive json values directly
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  // preserve array order while canonicalizing its members
  if (Array.isArray(value)) return `[${value.map(item => canonicalCompatibilityJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalCompatibilityJson(record[key])}`).join(',')}}`;
}

// derive a private full digest from one canonical compatibility value
export function compatibilityDigest(value: unknown): string {
  return createHash('sha256').update(canonicalCompatibilityJson(value), 'utf8').digest('hex');
}

// hash one exact host artifact into the private manifest identity format
export function compatibilityIdentity(value: string | NodeJS.ArrayBufferView): string {
  return createHash('sha256').update(value).digest('hex');
}

// build the reviewed private manifest without diagnostic version labels
export function createNativeQuestionInstalledContext(value: unknown, expectedKind?: NativeQuestionKind): NativeQuestionInstalledContext {
  const discovery = parseNativeQuestionDiscovery(value, expectedKind);
  const manifest: NativeQuestionManifest = Object.freeze({
    schemaVersion: 1,
    equivalenceVersion: 'native-question-exact-v1',
    kind: discovery.kind,
    dependencies: discovery.dependencies,
    context: discovery.context,
    ...(discovery.omx === undefined ? {} : { omx: discovery.omx })
  });
  const installedGeneration = compatibilityDigest(manifest);
  const contextClass = compatibilityDigest({
    schemaVersion: manifest.schemaVersion,
    equivalenceVersion: manifest.equivalenceVersion,
    kind: manifest.kind,
    context: manifest.context
  });
  return Object.freeze({ manifest, installedGeneration, contextClass });
}

// compare two installed contexts under the frozen exact-equivalence artifact
export function equivalentNativeQuestionContext(left: NativeQuestionInstalledContext, right: NativeQuestionInstalledContext): boolean {
  return left.installedGeneration === right.installedGeneration && left.contextClass === right.contextClass;
}
