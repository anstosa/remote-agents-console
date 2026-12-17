import { createHash } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { isIP } from 'node:net';
import type { ModelSetting } from '../transports/structured.js';
import { assertContainedCodexConductorEgress, codexConductorPolicySource, isCompiledCodexConductorPolicy,
  type CodexConductorNativeProfile, type CodexConductorPolicy, type CodexConductorPolicySource } from './codex-conductor-policy.js';

export type CodexConductorToolMode = 'direct' | 'code-mode-only';
export type CodexConductorNativeToolMode = 'direct' | 'code_mode' | 'code_mode_only' | null;

// native model metadata wins over configuration for the model's tool route
export function codexConductorToolMode(mode: CodexConductorNativeToolMode): CodexConductorToolMode {
  return mode === 'code_mode' || mode === 'code_mode_only' ? 'code-mode-only' : 'direct';
}

export type CodexConductorLaunchInputs = Readonly<{
  cwd: string;
  /** exact eligible model and effort from an independently admitted native catalog */
  model: ModelSetting;
  policy: CodexConductorPolicy;
  // inventory must come from the same independently pinned executable in a sealed metadata view
  featureInventory: string;
  toolMode: CodexConductorToolMode;
  providerOrigins: readonly string[];
}>;
export type CodexConductorLaunch = Readonly<{
  config: string;
  requirements: string;
  applicationEgress: string;
  applicationRequirements: Readonly<{ application: Readonly<{ network: Readonly<{ enabled: true; domains: Readonly<Record<string, 'allow'>> }> }>;
    features: Readonly<Record<string, false>> }>;
  /** immutable compiler data for independent local reconstruction, never a cross-process brand */
  source?: Readonly<{ policy: CodexConductorPolicySource; featureInventory: string; providerOrigins: readonly string[];
    toolMode: CodexConductorToolMode }>;
  args: readonly string[];
  hiddenPaths: readonly string[];
  readOnlyPaths: readonly string[];
  native: Readonly<{
    cwd: string;
    model: string;
    effort: string | null;
    profile: CodexConductorNativeProfile;
    commandEnvironment: Readonly<Record<string, string>>;
    features: Readonly<Record<string, boolean>>;
    removedDefaults: readonly string[];
    omittedRemovedConfig: readonly string[];
    codeMode: boolean;
  }>;
  sha256: string;
}>;
const coreFeatures = ['shell_tool', 'unified_exec', 'view_image', 'default_mode_request_user_input'] as const;
// these reviewed native removed keys retain no adjustable capability
const removedRuntimeDefaults = new Set(['terminal_resize_reflow', 'worktrees', 'tool_search_always_defer_mcp_tools',
  'resize_all_images', 'item_ids', 'realtime_conversation', 'tui_app_server']);
// native skips serialization for this legacy compatibility key
const omittedRemovedConfigKey = 'apps_mcp_path_override';
const compiledLaunches = new WeakSet<object>();

// structural lookalikes or serialized labels are not independently compiled plans
export function isCompiledCodexConductorLaunch(value: unknown): value is CodexConductorLaunch {
  return value !== null && typeof value === 'object' && compiledLaunches.has(value);
}

/** commit to effective compiled policy independently of model and effort selection */
export function codexConductorLaunchPolicyDigest(launch: CodexConductorLaunch): string {
  // a serialized source or native echo cannot manufacture an independently compiled policy
  if (!isCompiledCodexConductorLaunch(launch)) throw new Error('Conductor policy digest unavailable');
  return createHash('sha256').update(JSON.stringify({ version: 1, cwd: launch.native.cwd, profile: launch.native.profile,
    commandEnvironment: launch.native.commandEnvironment, features: launch.native.features, applicationEgress: launch.applicationEgress,
    applicationRequirements: launch.applicationRequirements, hiddenPaths: launch.hiddenPaths, readOnlyPaths: launch.readOnlyPaths })).digest('hex');
}

// compare canonical component boundaries rather than overlapping string prefixes
function inside(path: string, root: string): boolean { return path === root || path.startsWith(`${root}/`); }

// catalog selections are bounded quoted data rather than filenames or release-specific enums
function catalogLiteral(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && Buffer.byteLength(value) <= maximum
    && !/[\p{Cc}\p{Cs}]/u.test(value);
}

// parse the exact discovered feature inventory without assuming a version ceiling
function discoveredFeatures(raw: string): readonly Readonly<{ name: string; stage: string; baseline: boolean }>[] {
  // malformed or excessive output cannot leave an undiscovered default enabled
  if (Buffer.byteLength(raw) > 128 * 1024 || raw.includes('\0')) throw new Error('Conductor feature inventory unavailable');
  const rows = raw.trim().split('\n');
  const keys = new Set<string>();
  const features: Array<Readonly<{ name: string; stage: string; baseline: boolean }>> = [];
  // new optional features are accepted and explicitly disabled rather than version-rejected
  for (const row of rows) {
    const parsed = /^([a-z][a-z0-9_.-]{0,127})\s+([^\r\n]+?)\s+(true|false)$/u.exec(row.trim());
    // duplicate or ambiguous entries cannot prove closed capability sources
    if (parsed === null || keys.has(parsed[1]!) || keys.size >= 1024) throw new Error('Conductor feature inventory unavailable');
    keys.add(parsed[1]!);
    features.push(Object.freeze({ name: parsed[1]!, stage: parsed[2]!.trim(), baseline: parsed[3] === 'true' }));
  }
  return Object.freeze(features.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

// preserve the metadata-only inventory surface for callers that need just names
export function codexConductorFeatureInventory(raw: string): readonly string[] {
  return Object.freeze(discoveredFeatures(raw).map(feature => feature.name));
}

// select exact encrypted application origins independently of command-domain permissions
function origins(values: readonly string[]): { origins: readonly string[]; hosts: readonly string[] } {
  // the ceiling accepts a finite explicitly provisioned provider set only
  if (!Array.isArray(values) || values.length === 0 || values.length > 32) throw new Error('Conductor provider routes unavailable');
  const selected = new Set<string>();
  const hosts = new Set<string>();
  // never inherit a system proxy, environment URL or arbitrary model-generated route
  for (const value of values) {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error('Conductor provider route invalid'); }
    const host = url.hostname;
    const port = url.port || '443';
    // production provider routes cannot name local or alternate numeric addresses
    if (!['https:', 'wss:'].includes(url.protocol) || url.username !== '' || url.password !== '' || url.pathname !== '/'
      || url.search !== '' || url.hash !== '' || isIP(host) !== 0 || !host.includes('.') || host.endsWith('.')
      || host === 'localhost' || host.endsWith('.localhost') || !/^[a-z0-9.-]+$/u.test(host)
      || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
      || !/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535
      || value !== `${url.protocol}//${host}:${port}`) throw new Error('Conductor provider route invalid');
    selected.add(value); hosts.add(host);
  }
  return { origins: Object.freeze([...selected].sort()), hosts: Object.freeze([...hosts].sort()) };
}

/** render only role-owned startup inputs; this is not process or admin-policy admission */
export function compileCodexConductorLaunch(input: CodexConductorLaunchInputs): CodexConductorLaunch {
  const { cwd, policy, model } = input;
  // mount destinations cannot replace runtime, private profile or system policy roots
  if (!isAbsolute(cwd) || normalize(cwd) !== cwd || cwd === '/' || /[\x00-\x1f\x7f]/u.test(cwd)
    || cwd === '/tmp' || ['/usr', '/etc', '/runtime', '/role', '/proc', '/dev'].some(root => inside(cwd, root) || inside(root, cwd))) throw new Error('Conductor workspace unavailable');
  // copied toml, capability rows or masks cannot acquire preboot policy provenance
  if (!isCompiledCodexConductorPolicy(policy)) throw new Error('Conductor policy must be independently compiled');
  // this minimal outer view admits no silent read-only substitute for extra write roots
  if (policy.name !== 'rac-conductor' || policy.writeRoots.some(root => !inside(root, cwd) && root !== '/role/tmp')
    || !policy.writeRoots.includes(cwd) || !policy.writeRoots.includes('/role/tmp')
    || policy.commandEnvironment.HOME !== '/role/home' || policy.commandEnvironment.TMPDIR !== '/role/tmp') throw new Error('Conductor policy mounts unavailable');
  // model and effort are exact already-allowed catalog selections, not arbitrary native options
  const { model: modelId, effort } = model;
  if (!catalogLiteral(modelId, 256) || effort !== undefined && !catalogLiteral(effort, 64)) throw new Error('Conductor model selection unavailable');
  // host-network topology cannot inherit the synthetic fixture's local endpoint grants
  if (policy.networkProxy) assertContainedCodexConductorEgress({ allowedDomains: [...policy.allowedDomains] });
  const inventory = discoveredFeatures(input.featureInventory);
  const features = inventory.map(feature => feature.name);
  const enabled = new Set<string>(coreFeatures);
  // only the allowlisted mode starts a proxy; explicit opt-out uses direct networking
  if (policy.networkProxy) enabled.add('network_proxy');
  // the helper must remain a pinned sibling and has no in-process fallback
  if (input.toolMode === 'code-mode-only') enabled.add('code_mode_host');
  else if (input.toolMode !== 'direct') throw new Error('Conductor tool mode unavailable');
  // missing required capabilities refuse without guessing replacement tool implementations
  if ([...enabled].some(name => !features.includes(name))) throw new Error('Conductor native capability unavailable');
  const featureSelection = Object.freeze(Object.fromEntries(features.map(name => [name, enabled.has(name)])));
  const removedDefaults = Object.freeze(inventory.filter(row => row.stage === 'removed' && row.baseline && removedRuntimeDefaults.has(row.name)).map(row => row.name));
  const omittedRemovedConfig = Object.freeze(inventory.filter(row => row.stage === 'removed' && !row.baseline && row.name === omittedRemovedConfigKey).map(row => row.name));
  const native = Object.freeze({ cwd, model: modelId, effort: effort ?? null, profile: policy.nativeProfile,
    commandEnvironment: policy.commandEnvironment, features: featureSelection, removedDefaults, omittedRemovedConfig,
    codeMode: input.toolMode === 'code-mode-only' });
  const provider = origins(input.providerOrigins);
  const config = [
    `model = ${JSON.stringify(modelId)}`,
    ...(effort === undefined ? [] : [`model_reasoning_effort = ${JSON.stringify(effort)}`]),
    'model_provider = "openai"', 'cli_auth_credentials_store = "file"', 'check_for_update_on_startup = false',
    'web_search = "disabled"', policy.rootToml.trimEnd(),
    '[analytics]', 'enabled = false', '[feedback]', 'enabled = false', '[agents]', 'enabled = false',
    '[cloud.skills]', 'enabled = false', '[features]',
    ...features.filter(name => name !== 'code_mode_host' || input.toolMode !== 'code-mode-only')
      .map(name => `${JSON.stringify(name)} = ${featureSelection[name]}`),
    ...(input.toolMode !== 'code-mode-only' ? [] : ['[features.code_mode_host]', 'enabled = true', 'disable_in_process_fallback = true']),
    policy.profileToml
  ].join('\n');
  // managed application policy adds a second domain check but never replaces the exact fd ceiling
  const managedDisable = ['daemon_updates', 'in_app_updates'].filter(name => features.includes(name));
  const requirements = ['[application.network]', 'enabled = true', '[application.network.domains]',
    ...provider.hosts.map(host => `${JSON.stringify(host)} = "allow"`),
    // update features need local managed constraints rather than user config overrides
    ...(managedDisable.length === 0 ? [] : ['', '[features]', ...managedDisable.map(name => `${name} = false`)]), ''].join('\n');
  const applicationRequirements = Object.freeze({ application: Object.freeze({ network: Object.freeze({ enabled: true as const,
    domains: Object.freeze(Object.fromEntries(provider.hosts.map(host => [host, 'allow' as const]))) }) }),
    features: Object.freeze(Object.fromEntries(managedDisable.map(name => [name, false as const]))) });
  const applicationEgress = JSON.stringify({ schema: 'codex-application-egress/v1', origins: provider.origins });
  const args = Object.freeze(['app-server', '--strict-config', '--ignore-project-config', '--listen', 'stdio://']);
  const hiddenPaths = Object.freeze([...new Set([...policy.sourceMasks, ...policy.denyReadPaths.filter(path => inside(path, cwd))])].sort());
  const readOnlyPaths = Object.freeze(policy.readOnlyPaths.filter(path => inside(path, cwd)));
  const policySource = codexConductorPolicySource(policy);
  const source = policySource === undefined ? undefined : Object.freeze({ policy: policySource,
    featureInventory: inventory.map(entry => `${entry.name} ${entry.stage} ${entry.baseline}`).join('\n'),
    providerOrigins: provider.origins, toolMode: input.toolMode });
  const result = Object.freeze({ config, requirements, applicationEgress, applicationRequirements, args, hiddenPaths, readOnlyPaths, native,
    ...(source === undefined ? {} : { source }),
    sha256: createHash('sha256').update(JSON.stringify([cwd, config, requirements, applicationEgress, args, hiddenPaths, readOnlyPaths, native])).digest('hex') });
  compiledLaunches.add(result);
  return result;
}
