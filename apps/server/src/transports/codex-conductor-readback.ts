import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, isAbsolute, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { codexConductorLaunchPolicyDigest, codexConductorToolMode, isCompiledCodexConductorLaunch, type CodexConductorLaunch } from '../adapters/codex-conductor-launch.js';
import { codexConductorAccountDigest } from './codex-capability-neutral.js';
import { codexConductorCachedReadback, codexConductorContextSource } from './codex-conductor-context.js';
import { codexConductorCatalogFingerprint, codexConductorCatalogMaximumBytes } from './codex-conductor-holder.js';
import type { CodexConductorHostBootstrapBinding } from './codex-conductor-host-bootstrap.js';
import { codexConductorRuntimeNativeSnapshotDigest, readCodexConductorRuntimeCredentialGeneration,
  verifyCodexConductorRuntimeNativeSnapshot, type CodexConductorRuntimeNativeSnapshot, type CodexConductorRuntimeReceiptOptions } from './codex-conductor-runtime-receipts.js';

type NativeEnvironment = Readonly<{ environmentId: 'local'; cwd: string; runtimeWorkspaceRoots: readonly string[] }>;
export type CodexConductorReadbackSelection = Readonly<{
  threadId: string;
  ephemeral: boolean;
  environments: readonly NativeEnvironment[];
  runtimeWorkspaceRoots: readonly string[];
  /** exact worktree instruction paths independently admitted as inert project data */
  instructionSources: readonly string[];
}>;
type ReadbackOptions = Readonly<{
  /** already compiled and independently bound to the immutable running view */
  launch: CodexConductorLaunch;
  expected: CodexConductorReadbackSelection;
  selection: unknown;
  /** the caller owns exact holder/lease and immutable requirements/effect checks */
  current(): boolean;
  read(method: 'config/read' | 'experimentalFeature/list', params: Readonly<Record<string, unknown>>): Promise<unknown>;
}>;
export type CodexConductorReadback = Readonly<{
  schema: 'rac-codex-conductor-readback/v1';
  launchSha256: string;
  /** digest of the validated readback provenance, not the mounted config bytes */
  configSha256: string;
  selectionSha256: string;
  featuresSha256: string;
  featureCount: number;
}>;

const profile = 'rac-conductor';
const maximumConfigBytes = 256 * 1024;
// the full-tool metadata and productive role share the same finite wire envelope
export const codexConductorCatalogReadbackMaximumBytes = maximumConfigBytes + codexConductorCatalogMaximumBytes;
const maximumFeaturePageBytes = 128 * 1024;
const limit = 64;
const maxPages = 32;
const stages = new Set(['beta', 'underDevelopment', 'stable', 'deprecated', 'removed']);
const hashPattern = /^[a-f0-9]{64}$/u;
const opaqueId = /^[A-Za-z0-9_.:-]{1,160}$/u;
const countSchema = z.number().int().nonnegative().safe();
const optionalCount = countSchema.nullable();
const effortSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const cachedModel = z.object({ model: z.string().min(1).max(256), defaultReasoningEffort: effortSchema.nullable(),
  supportedReasoningEfforts: z.array(effortSchema).max(32), metadata: z.object({ contextWindow: optionalCount, maxContextWindow: optionalCount,
    resolvedContextWindow: optionalCount, usableContextWindow: optionalCount, effectiveContextWindowPercent: countSchema.min(1).max(100),
    configuredAutoCompactTokenLimit: optionalCount, autoCompactTokenLimit: optionalCount,
    truncationPolicy: z.object({ mode: z.enum(['bytes', 'tokens']), limit: countSchema }).strict(),
    inputModalities: z.array(z.enum(['text', 'image', 'audio'])).max(3), toolMode: z.enum(['direct', 'code_mode', 'code_mode_only']).nullable(),
    shellType: z.enum(['unified_exec', 'disabled']), visibility: z.literal('list'), supportedInApi: z.boolean() }).strict() }).strict();
const cachedCapacity = z.object({ model: z.string().min(1).max(256), source: z.enum(['activeStep', 'selectedModel']),
  activeContextTokens: countSchema, autoCompactScopeTokens: countSchema, autoCompactScopeLimit: optionalCount,
  fullContextWindowLimit: optionalCount, baseWindowTokensRemaining: optionalCount, autoCompactWindowPrefillTokens: optionalCount }).strict();
const cachedProofs = new WeakSet<object>();

// known optional config fields are admitted only in their unset form
const unsetConfig = new Set([
  'allow_symlinked_codex_home', 'approvals_reviewer', 'apps', 'apps_mcp_product_sku', 'audio', 'auto_review', 'browser_use',
  'code_mode', 'compact_prompt', 'computer_use', 'daybreak', 'desktop', 'developer_instructions', 'disable_paste_burst',
  'experimental_compact_prompt_file', 'experimental_realtime_start_instructions', 'experimental_realtime_webrtc_call_base_url',
  'experimental_realtime_ws_backend_prompt', 'experimental_realtime_ws_base_url', 'experimental_realtime_ws_model',
  'experimental_realtime_ws_startup_context', 'experimental_thread_store', 'experimental_thread_store_endpoint',
  'experimental_use_unified_exec_tool', 'forced_chatgpt_workspace_id', 'forced_login_method', 'ghost_snapshot', 'goals',
  'hooks', 'instructions', 'js_repl_node_module_dirs', 'js_repl_node_path', 'log_dir', 'mcp_enterprise_managed_auth',
  'mcp_oauth_callback_port', 'mcp_oauth_callback_url', 'mcp_optional_startup_grace_ms', 'memories', 'model_auto_compact_token_limit',
  'model_auto_compact_token_limit_scope', 'model_catalog_json', 'model_context_window', 'model_instructions_file',
  'model_post_turn_compact_threshold_percent', 'model_reasoning_summary', 'model_verbosity', 'notice', 'notify', 'openai_base_url',
  'orchestrator', 'oss_provider', 'otel', 'personality', 'plan_mode_reasoning_effort', 'profile', 'projects', 'realtime',
  'responses', 'responses_api_metadata', 'review_model', 'rollout_trace', 'sandbox_mode', 'sandbox_workspace_write', 'service_tier',
  'show_raw_agent_reasoning', 'skills', 'sqlite_home', 'suppress_unstable_features_warning', 'thread_unload_delay_secs',
  'tool_output_token_limit', 'tool_suggest', 'tools', 'tui', 'windows',
]);

// keep admission failures content-free across native and host boundaries
export class CodexConductorReadbackError extends Error {
  // the class identifies the failed proof without retaining untrusted data
  constructor(readonly code: 'stale' | 'selection' | 'config' | 'features') { super(`Conductor native ${code} readback unavailable`); }
}

// only plain json objects can enter the readback comparison
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

// return a digest of a bounded proof, never raw native configuration
function sha(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

// bound data independently of protocol frame and page ceilings
function bounded(value: unknown, maximum: number): boolean {
  return record(value) && Buffer.byteLength(JSON.stringify(value)) <= maximum;
}

// compare all authored fields and reject any unreviewed effective field
function exact(value: unknown, expected: Readonly<Record<string, unknown>>, nullable: readonly string[] = []): boolean {
  if (!record(value)) return false;
  return Object.entries(expected).every(([key, entry]) => Object.hasOwn(value, key) && isDeepStrictEqual(value[key], entry))
    && Object.entries(value).every(([key, entry]) => Object.hasOwn(expected, key) || nullable.includes(key) && entry === null);
}

// constrain approved paths without following filesystem aliases from the rpc result
function within(launch: CodexConductorLaunch, value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) <= 4096 && isAbsolute(value) && normalize(value) === value
    && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value) && (value === launch.native.cwd || value.startsWith(`${launch.native.cwd}/`))
    && !launch.hiddenPaths.some(path => value === path || value.startsWith(`${path}/`));
}

// reject contradictory compatibility projections without inferring granular denies from them
function sandboxMatches(launch: CodexConductorLaunch, value: unknown): boolean {
  const { native } = launch;
  // cwd is implicit in workspaceWrite and the compiler grants temp only by explicit path
  const writableRoots = Object.keys(native.profile.filesystem)
    .filter(path => path !== native.cwd && native.profile.filesystem[path] === 'write');
  if (!record(value) || !Array.isArray(value.writableRoots) || value.writableRoots.length !== writableRoots.length
      || new Set(value.writableRoots).size !== writableRoots.length || !value.writableRoots.every(path => writableRoots.includes(path))) return false;
  return exact(value, { type: 'workspaceWrite', writableRoots: value.writableRoots, networkAccess: native.profile.network.enabled,
    excludeTmpdirEnvVar: true, excludeSlashTmp: true });
}

// check the exact previously admitted ordered source and environment coordinates
function selectionMatches(launch: CodexConductorLaunch, expected: CodexConductorReadbackSelection, value: unknown): boolean {
  const { native } = launch;
  // a bare thread/read result cannot stand in for the full start or resume settings
  if (!opaqueId.test(expected.threadId) || typeof expected.ephemeral !== 'boolean' || !bounded(value, maximumConfigBytes)
      || !record(value) || !record(value.thread)) return false;
  const { thread } = value;
  const validRoots = (paths: unknown): boolean => Array.isArray(paths) && paths.length <= 32
    && new Set(paths).size === paths.length && paths.every(path => within(launch, path));
  // only the explicitly selected local environment can acquire effect scope
  if (!validRoots(expected.runtimeWorkspaceRoots) || !Array.isArray(expected.environments) || expected.environments.length > 1
      || !expected.environments.every(env => record(env) && exact(env, { environmentId: 'local', cwd: env.cwd, runtimeWorkspaceRoots: env.runtimeWorkspaceRoots })
        && within(launch, env.cwd) && validRoots(env.runtimeWorkspaceRoots))
      || !validRoots(expected.instructionSources)
      || !expected.instructionSources.every(path => ['AGENTS.md', 'AGENTS.override.md'].includes(basename(path)))) return false;
  return thread.id === expected.threadId && thread.ephemeral === expected.ephemeral && thread.cwd === native.cwd
    && thread.model === native.model && thread.modelProvider === 'openai' && thread.reasoningEffort === native.effort
    && thread.parentThreadId === null && thread.attachedToThreadId === null && thread.forkedFromId === null
    && isDeepStrictEqual(thread.environments, expected.environments)
    && value.model === native.model && value.modelProvider === 'openai' && value.reasoningEffort === native.effort
    && value.cwd === native.cwd && value.serviceTier === null && value.multiAgentMode === 'explicitRequestOnly'
    && value.approvalPolicy === 'never' && value.approvalsReviewer === 'user' && exact(value.activePermissionProfile, { id: profile, extends: null })
    && sandboxMatches(launch, value.sandbox)
    && isDeepStrictEqual(value.runtimeWorkspaceRoots, expected.runtimeWorkspaceRoots)
    && isDeepStrictEqual(value.instructionSources, expected.instructionSources);
}

// config origins are provenance, not comparison with the projected file's byte hash
function configOrigin(value: unknown): string | undefined {
  if (!record(value) || Object.keys(value).length === 0 || Object.keys(value).length > 4096) return undefined;
  let version: string | undefined;
  // no unreviewed project, session override, or alternate role config origin is acceptable
  for (const entry of Object.values(value)) {
    if (!record(entry) || !exact(entry, { name: { type: 'user', file: '/role/home/config.toml', profile: null }, version: entry.version })
        || typeof entry.version !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(entry.version)
        || version !== undefined && version !== entry.version) return undefined;
    version = entry.version;
  }
  return version;
}

// check the serialized requested flags as well as the independent effective feature pages
function configuredFeatures(value: unknown, native: CodexConductorLaunch['native']): boolean {
  if (!record(value) || Object.keys(value).some(name => !Object.hasOwn(native.features, name))) return false;
  return Object.entries(native.features).every(([name, enabled]) => {
    // the exact source-reviewed removed config key may be omitted by serialization
    if (!Object.hasOwn(value, name)) return !enabled && native.omittedRemovedConfig.includes(name);
    // a process helper cannot silently fall back to in-process code mode
    if (name === 'code_mode_host' && native.codeMode) return exact(value[name], { enabled: true, disable_in_process_fallback: true });
    return value[name] === enabled;
  });
}

// validate the role's effective named filesystem and command network rules
function namedPolicy(value: unknown, policy: CodexConductorLaunch['native']['profile']): boolean {
  if (!record(value) || Object.keys(value).length !== 1 || !record(value[profile])) return false;
  const active = value[profile];
  return exact(active, { filesystem: active.filesystem, network: active.network }, ['description', 'extends', 'workspace_roots', 'credentials'])
    && exact(active.filesystem, policy.filesystem, ['glob_scan_max_depth'])
    && exact(active.network, policy.network, ['transparent_tcp', 'mode', 'unix_sockets', 'mitm']);
}

// compare reviewed effective defaults and capabilities without a release allowlist
function configMatches(launch: CodexConductorLaunch, value: unknown, committedEnvironment = false): string | undefined {
  if (!bounded(value, maximumConfigBytes) || !record(value) || !exact(value, { config: value.config, origins: value.origins,
    ...(committedEnvironment ? { commandEnvironmentSha256: value.commandEnvironmentSha256 } : {}) }) || !record(value.config)) return undefined;
  const { config } = value;
  const { native } = launch;
  const environment = Object.fromEntries(Object.entries(native.commandEnvironment).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  // cached observers return a deterministic commitment, never arbitrary command environment values
  if (committedEnvironment && value.commandEnvironmentSha256 !== sha(environment)) return undefined;
  const origin = configOrigin(value.origins);
  const expected = {
    model: native.model, model_provider: 'openai', model_reasoning_effort: native.effort, default_permissions: profile, approval_policy: 'never',
    allow_login_shell: false, cli_auth_credentials_store: 'file', check_for_update_on_startup: false, web_search: 'disabled',
    chatgpt_base_url: 'https://chatgpt.com/backend-api/', mcp_servers: {}, model_providers: {}, profiles: {}, marketplaces: {}, plugins: {},
    project_root_markers: ['.git'], project_doc_fallback_filenames: [], project_doc_max_bytes: 32768,
    include_collaboration_mode_instructions: true, include_permissions_instructions: true, include_environment_context: true,
    include_environment_context_time: true, include_apps_instructions: true, hide_agent_reasoning: false,
    analytics: { enabled: false }, feedback: { enabled: false }, cloud: { skills: { enabled: false } },
    history: { persistence: 'save-all', max_bytes: null }, mcp_oauth_credentials_store: 'auto', file_opener: 'vscode', background_terminal_max_timeout: 300000,
    agents: config.agents, shell_environment_policy: config.shell_environment_policy, permissions: config.permissions, features: config.features,
  };
  // null-only normalization is limited to known reviewed fields
  if (origin === undefined || !exact(config, expected, [...unsetConfig])
      || !exact(config.agents, { enabled: false }, ['max_concurrent_threads_per_session', 'max_depth', 'default_subagent_model',
        'default_subagent_reasoning_effort', 'job_max_runtime_seconds', 'interrupt_message'])
      || !exact(config.shell_environment_policy, { inherit: 'none', set: committedEnvironment ? {} : native.commandEnvironment },
        ['ignore_default_excludes', 'exclude', 'include_only', 'filters', 'experimental_use_profile'])
      || !namedPolicy(config.permissions, native.profile) || !configuredFeatures(config.features, native)) return undefined;
  return origin;
}

// verify a page against the trusted executable inventory, not its display descriptions
function addFeatures(value: unknown, native: CodexConductorLaunch['native'], seen: Map<string, boolean>): string | null {
  if (!bounded(value, maximumFeaturePageBytes) || !record(value) || !exact(value, { data: value.data, nextCursor: value.nextCursor })
      || !Array.isArray(value.data) || value.data.length === 0 || value.data.length > limit
      || value.nextCursor !== null && (typeof value.nextCursor !== 'string' || !/^[^\x00-\x20\x7f\p{Cs}]{1,128}$/u.test(value.nextCursor))) throw new CodexConductorReadbackError('features');
  // unknown keys or duplicates mean the discovery and active role do not match
  for (const row of value.data) {
    if (!record(row) || !exact(row, { name: row.name, stage: row.stage, enabled: row.enabled, defaultEnabled: row.defaultEnabled,
      displayName: row.displayName, description: row.description, announcement: row.announcement })
      || typeof row.name !== 'string' || !Object.hasOwn(native.features, row.name) || seen.has(row.name)
      || typeof row.enabled !== 'boolean' || typeof row.defaultEnabled !== 'boolean'
      || typeof row.stage !== 'string' || !stages.has(row.stage)
      || [row.displayName, row.description, row.announcement].some(text => text !== null && (typeof text !== 'string' || Buffer.byteLength(text) > 2048))) throw new CodexConductorReadbackError('features');
    // only these exact source-vetted removed defaults can differ from authored false
    const removedDefault = native.removedDefaults.includes(row.name);
    const omittedLegacy = native.omittedRemovedConfig.includes(row.name);
    if ((removedDefault || omittedLegacy) && (row.stage !== 'removed' || row.defaultEnabled !== removedDefault)
      || row.enabled !== (removedDefault || native.features[row.name])) throw new CodexConductorReadbackError('features');
    seen.set(row.name, row.enabled);
  }
  return value.nextCursor;
}

/** collect pre-input native evidence only; a passing receipt grants no role authority */
export async function verifyCodexConductorReadback(options: ReadbackOptions): Promise<CodexConductorReadback> {
  const { launch } = options;
  const observe = options.current.bind(options);
  const read = options.read.bind(options);
  // current ownership and exact selection are prerequisites, not consequences of readback
  if (observe() !== true) throw new CodexConductorReadbackError('stale');
  let expected: CodexConductorReadbackSelection;
  try {
    // freeze the selection evidence across asynchronous observer calls
    if (!isCompiledCodexConductorLaunch(launch) || !hashPattern.test(launch.sha256)
        || !bounded(options.expected, maximumConfigBytes) || !selectionMatches(launch, options.expected, options.selection)) throw new CodexConductorReadbackError('selection');
    const selected = options.expected;
    expected = structuredClone({ threadId: selected.threadId, ephemeral: selected.ephemeral, environments: selected.environments,
      runtimeWorkspaceRoots: selected.runtimeWorkspaceRoots, instructionSources: selected.instructionSources });
  } catch {
    throw new CodexConductorReadbackError('selection');
  }
  // a changed expectation is stale even before a caller's independent lease revocation
  const current = (): boolean => observe() === true && isDeepStrictEqual(options.expected, expected);
  let phase: 'config' | 'features' = 'config';
  try {
    const config = await read('config/read', { includeLayers: false });
    if (!current()) throw new CodexConductorReadbackError('stale');
    const origin = configMatches(launch, config);
    if (origin === undefined) throw new CodexConductorReadbackError('config');
    phase = 'features';
    const expectedCount = Object.keys(launch.native.features).length;
    const seen = new Map<string, boolean>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    // read only the exact loaded thread until every independently discovered key was observed
    for (let page = 0; page < maxPages; page += 1) {
      const value = await read('experimentalFeature/list', { threadId: expected.threadId, limit, ...(cursor === undefined ? {} : { cursor }) });
      if (!current()) throw new CodexConductorReadbackError('stale');
      const next = addFeatures(value, launch.native, seen);
      if (next === null) {
        // reading a strict subset never proves optional capabilities closed
        if (seen.size !== expectedCount) throw new CodexConductorReadbackError('features');
        if (!selectionMatches(launch, expected, options.selection)) throw new CodexConductorReadbackError('selection');
        const effective = Object.keys(launch.native.features).map(name => [name, seen.get(name)]);
        return Object.freeze({ schema: 'rac-codex-conductor-readback/v1', launchSha256: launch.sha256,
          configSha256: sha([launch.sha256, origin]), selectionSha256: sha([launch.sha256, expected]), featuresSha256: sha(effective), featureCount: seen.size });
      }
      // cursor cycles and trailing pages cannot extend the known inventory
      if (seen.size >= expectedCount || cursors.has(next)) throw new CodexConductorReadbackError('features');
      cursors.add(next);
      cursor = next;
    }
    throw new CodexConductorReadbackError('features');
  } catch (error) {
    // raw native replies and transport diagnostics stay outside the proof surface
    if (error instanceof CodexConductorReadbackError) throw error;
    throw new CodexConductorReadbackError(phase);
  }
}

export type CodexConductorCachedReadbackOptions = Readonly<{
  launch: CodexConductorLaunch;
  binding: CodexConductorHostBootstrapBinding;
  expected: CodexConductorReadbackSelection;
  credential: CodexConductorRuntimeReceiptOptions;
  /** only first selection may await the native background cache; never a continuity refresh */
  initialCache?: true;
  current(): boolean;
  read(method: typeof codexConductorCachedReadback, params: Readonly<{ threadId: string }>): Promise<unknown>;
}>;
export type CodexConductorCachedPolicyReadback = Readonly<{ receiptSha256: string; nativeSnapshot: CodexConductorRuntimeNativeSnapshot;
  windowId: string; authGeneration: string; models: readonly Readonly<Record<string, unknown>>[];
  mainContext: Readonly<Record<string, unknown>> | null }>;

/** admit only this process's actually verified cached observation, not a reconstructed selector */
export function isCodexConductorCachedPolicyReadback(value: unknown): value is CodexConductorCachedPolicyReadback {
  return value !== null && typeof value === 'object' && cachedProofs.has(value);
}

/** project same-account helper metadata without inventing an absent context window or effort */
export function codexConductorCachedHandoffMetadata(proof: CodexConductorCachedPolicyReadback, model: string, effort: string): Readonly<Record<string, unknown>> | undefined {
  // serialized policy receipts and model-supplied rows cannot become an authenticated catalog
  if (!isCodexConductorCachedPolicyReadback(proof)) return undefined;
  const rows = proof.models.filter(row => row.model === model);
  // one exact supported row is required even when the provider omits a picker default
  if (rows.length !== 1) return undefined;
  const parsed = cachedModel.safeParse(rows[0]);
  // usable native capacity is conservative; the neutral catalog may narrow it further, never expand it
  if (!parsed.success || !parsed.data.supportedReasoningEfforts.includes(effort) || parsed.data.metadata.usableContextWindow === null
      || parsed.data.metadata.usableContextWindow < 32768) return undefined;
  const row = parsed.data;
  return freezeProjection({ id: model, model, contextWindow: row.metadata.usableContextWindow,
    defaultReasoningEffort: row.defaultReasoningEffort,
    supportedReasoningEfforts: row.supportedReasoningEfforts.map(reasoningEffort => ({ reasoningEffort })) });
}

// retain only immutable safe json projections across helper and compaction consumers
function freezeProjection<T>(value: T): T {
  // recursive shape and size have already been bounded by the strict native schemas
  if (value !== null && typeof value === 'object') {
    // freeze each child before publishing its enclosing provider observation
    for (const child of Object.values(value)) freezeProjection(child);
    Object.freeze(value);
  }
  return value;
}

// bind native inherited-fd metadata to the selected real credential file without reading token bytes
function credentialRevision(credential: CachedSourceOptions['credential']): Readonly<Record<string, string>> {
  const stat = lstatSync(`${credential.directory.path}/auth.json`, { bigint: true });
  return { device: String(stat.dev), inode: String(stat.ino), size: String(stat.size), ctimeSeconds: String(stat.ctimeNs / 1_000_000_000n),
    ctimeNanoseconds: String(stat.ctimeNs % 1_000_000_000n), mtimeSeconds: String(stat.mtimeNs / 1_000_000_000n), mtimeNanoseconds: String(stat.mtimeNs % 1_000_000_000n) };
}

// compare the actual managed rule set rather than the lossy legacy workspace-write projection
function selectedPermissions(launch: CodexConductorLaunch, value: unknown): boolean {
  if (!record(value) || !exact(value, { type: 'managed', file_system: value.file_system, network: launch.native.profile.network.enabled ? 'enabled' : 'restricted' })
      || !record(value.file_system) || !exact(value.file_system, { type: 'restricted', entries: value.file_system.entries })
      || !Array.isArray(value.file_system.entries) || value.file_system.entries.length !== Object.keys(launch.native.profile.filesystem).length) return false;
  const found = new Map<string, unknown>();
  // no extra allow, omitted deny, duplicate or implicit source may acquire an effect scope
  for (const entry of value.file_system.entries) {
    if (!record(entry) || !exact(entry, { path: entry.path, access: entry.access }) || !record(entry.path)) return false;
    const selector = exact(entry.path, { type: 'special', value: { kind: 'root' } }) ? ':root'
      : exact(entry.path, { type: 'path', path: entry.path.path }) && typeof entry.path.path === 'string' ? entry.path.path : undefined;
    // glob and inherited metadata permissions need an explicit compiler contract before admission
    if (selector === undefined || found.has(selector) || !Object.hasOwn(launch.native.profile.filesystem, selector)) return false;
    found.set(selector, entry.access);
  }
  return Object.entries(launch.native.profile.filesystem).every(([selector, access]) => found.get(selector) === access);
}

// check only positively sourced native mandatory policy and the exact compiler-authored values
function cachedRequirements(launch: CodexConductorLaunch, value: unknown): boolean {
  if (!record(value) || !exact(value, { application: launch.applicationRequirements.application, features: launch.applicationRequirements.features,
    applicationSource: value.applicationSource, featuresSource: value.featuresSource })) return false;
  // recursion is bounded and enterprise policy is accepted only with its separately pinned cloud source
  const source = (item: unknown, depth = 0): boolean => {
    if (depth > 8 || !record(item)) return false;
    if (exact(item, { type: 'systemRequirementsToml', file: '/etc/codex/requirements.toml' }) || exact(item, { type: 'enterpriseManaged' })) return true;
    return exact(item, { type: 'composite', sources: item.sources }) && Array.isArray(item.sources) && item.sources.length > 0
      && item.sources.length <= 8 && item.sources.every(child => source(child, depth + 1));
  };
  return source(value.applicationSource) && source(value.featuresSource);
}

type CachedSourceOptions = Readonly<{
  launch: CodexConductorLaunch;
  expected: CodexConductorReadbackSelection;
  credential: Pick<CodexConductorRuntimeReceiptOptions, 'directory' | 'key'>;
  initialCache?: true;
  current(): boolean;
  read: CodexConductorCachedReadbackOptions['read'];
}>;

// share static native validation without treating freshly observed account or cloud identities as approved
async function observeCachedSource(options: CachedSourceOptions, expectedCatalog: string, kind: 'metadata' | 'role') {
  const { launch, credential } = options;
  const expected = structuredClone(options.expected);
  if (!isCompiledCodexConductorLaunch(launch) || !options.current() || expected.ephemeral) throw new Error();
  const before = readCodexConductorRuntimeCredentialGeneration(credential);
  const authFileRevision = credentialRevision(credential);
  // one original credential and selection generation must survive every startup observation
  const sameSource = (): boolean => options.current() && isDeepStrictEqual(options.expected, expected) && before !== undefined
    && before === readCodexConductorRuntimeCredentialGeneration(credential)
    && isDeepStrictEqual(authFileRevision, credentialRevision(credential));
  if (!sameSource()) throw new Error();
  let value: unknown;
  const observations = options.initialCache === true ? 16 : 1;
  // only this exact no-effect native result permits another bounded initial observation
  for (let attempt = 0; attempt < observations; attempt++) {
    if (!sameSource()) throw new Error();
    value = await options.read(codexConductorCachedReadback, { threadId: expected.threadId });
    if (!sameSource()) throw new Error();
    if (!exact(value, { status: 'unavailable' }) || attempt + 1 === observations) break;
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  // only the selected role can carry its independently bounded dynamic catalog
  const maximumEnvelope = kind === 'role' ? codexConductorCatalogReadbackMaximumBytes : maximumConfigBytes;
  // the native unavailable result cannot be promoted to cached or empty evidence
  if (!options.current() || !isDeepStrictEqual(options.expected, expected) || before === undefined || before !== readCodexConductorRuntimeCredentialGeneration(credential)
      || !isDeepStrictEqual(authFileRevision, credentialRevision(credential)) || !bounded(value, maximumEnvelope)
      || !record(value) || !exact(value, { status: 'available', snapshot: value.snapshot }) || !record(value.snapshot)) throw new Error();
  const snap = value.snapshot;
  const supportsSandboxTransition = Object.hasOwn(snap, 'racSandboxTransition');
  const { dynamicTools, ...policySnapshot } = snap;
  // larger tool schemas do not enlarge the budget for account, configuration or policy fields
  if (kind === 'role' && (!Array.isArray(dynamicTools)
      || Buffer.byteLength(JSON.stringify(dynamicTools)) > codexConductorCatalogMaximumBytes
      || !bounded({ status: 'available', snapshot: policySnapshot }, maximumConfigBytes))) throw new Error();
  // unknown top-level capability sources remain unavailable until reviewed
  if (!exact(snap, { thread: snap.thread, settings: snap.settings, config: snap.config, requirements: snap.requirements, features: snap.features,
    account: snap.account, models: snap.models, mainContext: snap.mainContext, dynamicTools: snap.dynamicTools, continuity: snap.continuity,
    ...(supportsSandboxTransition ? { racSandboxTransition: { schema: 'rac-codex-sandbox-transition/v1', sealedFd: true } } : {}) })
      || !record(snap.settings) || !selectedPermissions(launch, snap.settings.permissionProfile)
      || !selectionMatches(launch, expected, { ...snap.settings, thread: snap.thread }) || configMatches(launch, snap.config, true) === undefined
      || !cachedRequirements(launch, snap.requirements) || codexConductorCatalogFingerprint(snap.dynamicTools) !== expectedCatalog
      || !Array.isArray(snap.features) || snap.features.length !== Object.keys(launch.native.features).length) throw new Error();
  const seen = new Map<string, boolean>();
  // reuse the strict row validator locally; no legacy paging rpc is emitted
  for (let index = 0; index < snap.features.length; index += limit) addFeatures({ data: snap.features.slice(index, index + limit), nextCursor: null }, launch.native, seen);
  if (seen.size !== Object.keys(launch.native.features).length || !record(snap.account) || !record(snap.continuity)) throw new Error();
  const account = snap.account;
  const accountDigest = codexConductorAccountDigest({ requiresOpenaiAuth: true, account: { type: 'chatgpt' }, userId: account.userId,
    workspaceRouting: { chatgptAccountId: account.workspaceId, backendOrigin: account.backendOrigin, accountRoutingOverride: account.accountRoutingOverride } });
  const continuity = snap.continuity;
  const numeric = (item: unknown): item is string => typeof item === 'string' && /^(?:0|[1-9]\d{0,23})$/u.test(item);
  if (!exact(account, { userId: account.userId, workspaceId: account.workspaceId, planType: account.planType, backendOrigin: account.backendOrigin, accountRoutingOverride: account.accountRoutingOverride })
      || accountDigest === undefined || typeof account.planType !== 'string' || account.planType.length > 64
      || !exact(continuity, { sourceId: codexConductorContextSource, threadId: expected.threadId, windowId: continuity.windowId,
        authGeneration: continuity.authGeneration, applicationPolicyRevision: continuity.applicationPolicyRevision, authFileRevision, cloud: continuity.cloud })
      || typeof continuity.windowId !== 'string' || !opaqueId.test(continuity.windowId) || !numeric(continuity.authGeneration)
      || !numeric(continuity.applicationPolicyRevision) || !record(continuity.cloud)) throw new Error();
  const cloud = continuity.cloud;
  // authenticated empty policy is different from unavailable or a public-mac disk cache
  if (!exact(cloud, { source: 'notRequiredForVerifiedPersonalPlan' })
      && !(exact(cloud, { source: 'authenticatedChatgpt', revision: cloud.revision, contentSha256: cloud.contentSha256 }) && typeof cloud.revision === 'string'
        && cloud.revision.length > 0 && cloud.revision.length <= 256 && typeof cloud.contentSha256 === 'string' && hashPattern.test(cloud.contentSha256))) throw new Error();
  const cloudSource = cloud.source === 'authenticatedChatgpt' ? { source: cloud.source, contentSha256: cloud.contentSha256 } : cloud;
  const cloudSourceSha256 = sha({ version: 1, accountDigest, planType: account.planType, cloud: cloudSource });
  const cloudKind = cloud.source === 'notRequiredForVerifiedPersonalPlan' ? 'verified-empty' as const : 'verified-pinned' as const;
  const models = z.array(cachedModel).min(1).max(1024).parse(snap.models);
  const capacity = cachedCapacity.nullable().parse(snap.mainContext);
  const selected = models.filter(row => row.model === launch.native.model);
  if (selected.length !== 1 || launch.native.effort !== null && !selected[0]!.supportedReasoningEfforts.includes(launch.native.effort)
      || new Set(models.map(row => row.model)).size !== models.length || capacity !== null && capacity.model !== launch.native.model) throw new Error();
  // do not let policy or credentials change during projection
  if (!options.current() || !isDeepStrictEqual(options.expected, expected)
      || before !== readCodexConductorRuntimeCredentialGeneration(credential)) throw new Error();
  return { snapshot: snap, accountDigest, cloudKind, cloudSourceSha256, credentialGenerationSha256: before, models, capacity,
    modelToolMode: selected[0]!.metadata.toolMode,
    ...(supportsSandboxTransition ? { sandboxTransition: true as const } : {}),
    continuity: { windowId: continuity.windowId, authGeneration: continuity.authGeneration } };
}

// share the exact bounded export shape with the signed host metadata receipt
export const codexConductorCachedMetadataSchema = z.object({ accountDigest: z.string().regex(hashPattern),
  cloud: z.object({ kind: z.enum(['verified-empty', 'verified-pinned']), sourceSha256: z.string().regex(hashPattern) }).strict(),
  credentialGenerationSha256: z.string().regex(hashPattern), toolCatalogSha256: z.string().regex(hashPattern),
  models: z.array(cachedModel).min(1).max(1024), mainContext: cachedCapacity.nullable(), sandboxTransition: z.literal(true).optional() }).strict();
export type CodexConductorCachedMetadata = Readonly<z.infer<typeof codexConductorCachedMetadataSchema>>;

// project only metadata for the exact declared catalog without minting the productive readback brand
export async function verifyCodexConductorCachedMetadata(options: CachedSourceOptions,
  approvedCatalog: readonly unknown[] = []): Promise<CodexConductorCachedMetadata> {
  try {
    const toolCatalogSha256 = codexConductorCatalogFingerprint(approvedCatalog);
    const { accountDigest, cloudKind, cloudSourceSha256, credentialGenerationSha256, models, capacity, sandboxTransition } =
      await observeCachedSource(options, toolCatalogSha256, approvedCatalog.length === 0 ? 'metadata' : 'role');
    return freezeProjection({ accountDigest, cloud: { kind: cloudKind, sourceSha256: cloudSourceSha256 }, credentialGenerationSha256,
      toolCatalogSha256, models, mainContext: capacity, ...(sandboxTransition === true ? { sandboxTransition } : {}) });
  } catch { throw new CodexConductorReadbackError('stale'); }
}

/** verify one pure cached actor snapshot; this never qualifies a package or reloads native state */
export async function verifyCodexConductorCachedReadback(options: CodexConductorCachedReadbackOptions): Promise<CodexConductorCachedPolicyReadback> {
  const { launch, binding, credential } = options;
  try {
    const expected = structuredClone(options.expected);
    // only actual independently compiled launch inputs and the exact bound scope may reach native
    if (!isCompiledCodexConductorLaunch(launch) || !options.current() || expected.ephemeral || credential.scope.descriptorSha256 !== binding.descriptorSha256
        || credential.scope.accountDigest !== binding.descriptor.qualification.accountDigest
        || credential.scope.policySha256 !== codexConductorLaunchPolicyDigest(launch)
        || binding.descriptor.containment.config.sha256 !== createHash('sha256').update(launch.config).digest('hex')
        || binding.descriptor.containment.requirements.sha256 !== createHash('sha256').update(launch.requirements).digest('hex')
        || binding.descriptor.containment.egress.sha256 !== createHash('sha256').update(launch.applicationEgress).digest('hex')
        || !isDeepStrictEqual(binding.descriptor.containment.credentialDirectory, credential.directory)
        || binding.descriptor.qualification.externalPolicySources === undefined) throw new Error();
    const observed = await observeCachedSource(options, credential.scope.catalogSha256, 'role');
    const { snapshot: snap, accountDigest, cloudKind, cloudSourceSha256, credentialGenerationSha256: before, models, capacity, continuity } = observed;
    // observing a model with a disabled required tool host is useful for discovery only
    if ((codexConductorToolMode(observed.modelToolMode) === 'code-mode-only') !== launch.native.codeMode) throw new Error();
    const external = binding.descriptor.qualification.externalPolicySources;
    // predeclared role identity and cloud proof remain mandatory for productive activation
    if (accountDigest !== credential.scope.accountDigest || cloudKind !== external.cloud.kind || cloudSourceSha256 !== external.cloud.sourceSha256) throw new Error();
    const nativeSnapshot: CodexConductorRuntimeNativeSnapshot = Object.freeze({ schema: 'rac-codex-conductor-native-continuity/v1', threadId: expected.threadId,
      profile: 'rac-conductor', accountDigest, policySha256: credential.scope.policySha256, catalogSha256: credential.scope.catalogSha256,
      configSha256: binding.descriptor.containment.config.sha256, requirementsSha256: binding.descriptor.containment.requirements.sha256,
      effectivePolicySha256: credential.scope.policySha256, packagedPolicySha256: external.packagedPolicySha256,
      credentialGenerationSha256: before, cloud: Object.freeze({ kind: cloudKind, accountDigest, sourceSha256: cloudSourceSha256 }) });
    if (!verifyCodexConductorRuntimeNativeSnapshot(nativeSnapshot, { binding, scope: credential.scope, threadId: expected.threadId })
        || !options.current() || !isDeepStrictEqual(options.expected, expected) || before !== readCodexConductorRuntimeCredentialGeneration(credential)) throw new Error();
    const proof = Object.freeze({ receiptSha256: sha([codexConductorRuntimeNativeSnapshotDigest(nativeSnapshot), snap]), nativeSnapshot,
      windowId: continuity.windowId, authGeneration: continuity.authGeneration,
      models: freezeProjection(models), mainContext: capacity === null ? null : Object.freeze(capacity) });
    cachedProofs.add(proof);
    return proof;
  } catch { throw new CodexConductorReadbackError('stale'); }
}
