import { isObject } from '../transports/structured.js';

export type StockConfigRequest = (method: string, params?: unknown) => Promise<unknown>;
export type StockConfigControlKind = 'config' | 'experimental' | 'permissions' | 'hooks' | 'sandbox-readiness';
export type StockConfigControlContext = Readonly<{ threadId: string; cwd: string; platform?: NodeJS.Platform }>;
export type StockConfigControlResult = Readonly<{ kind: StockConfigControlKind; lines: readonly string[] }>;
export type StockFuturePreferenceAction =
  | Readonly<{ kind: 'disable-analytics' }>
  | Readonly<{ kind: 'model-verbosity'; value: 'low' | 'medium' | 'high' }>
  | Readonly<{ kind: 'reasoning-summary'; value: 'auto' | 'concise' | 'detailed' | 'none' }>;
export type StockConfigMutationScope = Readonly<{
  cwd: string;
  filePath: string;
  version: string;
  preferences: Readonly<{ analyticsEnabled?: boolean; modelVerbosity?: 'low' | 'medium' | 'high'; reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'none' }>;
}>;
export type StockConfigMutationPreview = Readonly<{
  action: StockFuturePreferenceAction;
  scope: StockConfigMutationScope;
  keyPath: 'analytics.enabled' | 'model_verbosity' | 'model_reasoning_summary';
  value: boolean | string;
  impact: 'future-profile-default';
}>;

const safeIdentity = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}$/u;
const featureStages = new Set(['beta', 'underDevelopment', 'stable', 'deprecated', 'removed']);
const hookEvents = new Set(['preModelRequest', 'postModelRequest', 'preToolUse', 'permissionRequest', 'postToolUse', 'preCompact', 'postCompact', 'sessionStart', 'sessionEnd', 'userPromptSubmit', 'subagentStart', 'subagentStop', 'stop', 'interrupt']);
const hookSources = new Set(['system', 'user', 'project', 'mdm', 'sessionFlags', 'plugin', 'cloudRequirements', 'cloudManagedConfig', 'legacyManagedConfigFile', 'legacyManagedConfigMdm', 'unknown']);
const hookTrust = new Set(['managed', 'untrusted', 'trusted', 'modified']);
const approvalPolicies = new Set(['untrusted', 'on-request', 'never']);
const sandboxModes = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const verbosityValues = new Set(['low', 'medium', 'high']);
const reasoningSummaryValues = new Set(['auto', 'concise', 'detailed', 'none']);
const maxPages = 8;
const pageLimit = 100;

type StockConfigPreferences = StockConfigMutationScope['preferences'];

// accept one bounded operator-visible identity without terminal controls
function identity(value: unknown): string | undefined {
  // native identities must remain printable and bounded
  if (typeof value !== 'string' || !safeIdentity.test(value) || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value;
}

// accept one opaque bounded cursor without interpreting it
function cursor(value: unknown): string | undefined {
  // cursors are request data, not display text
  if (typeof value !== 'string' || value.length === 0 || value.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value;
}

// accept one bounded absolute path without terminal controls
function absolutePath(value: unknown): value is string {
  // stock scopes may use either native Unix or Windows absolute paths
  return typeof value === 'string' && value.length > 0 && value.length <= 4_096 && (value.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(value)) && !/[\u0000-\u001f\u007f]/u.test(value);
}

// validate safe effective preferences independently of write ownership
function stockConfigPreferences(value: unknown): StockConfigPreferences | undefined {
  const response = isObject(value) ? value : undefined;
  const config = isObject(response?.config) ? response.config : undefined;
  // safe reads require the typed effective config and origin map, but not a writable user layer
  if (response === undefined || config === undefined || !isObject(response.origins)) return undefined;
  const analytics = config.analytics === null || config.analytics === undefined ? undefined : isObject(config.analytics) ? config.analytics : null;
  const analyticsEnabled = analytics === undefined ? undefined : analytics === null || analytics.enabled === null || analytics.enabled === undefined ? undefined : typeof analytics.enabled === 'boolean' ? analytics.enabled : null;
  const modelVerbosity = config.model_verbosity === null || config.model_verbosity === undefined ? undefined : typeof config.model_verbosity === 'string' && verbosityValues.has(config.model_verbosity) ? config.model_verbosity as 'low' | 'medium' | 'high' : null;
  const reasoningSummary = config.model_reasoning_summary === null || config.model_reasoning_summary === undefined ? undefined : typeof config.model_reasoning_summary === 'string' && reasoningSummaryValues.has(config.model_reasoning_summary) ? config.model_reasoning_summary as 'auto' | 'concise' | 'detailed' | 'none' : null;
  // unknown effective values are never normalized into a write preview
  if (analytics === null || analyticsEnabled === null || modelVerbosity === null || reasoningSummary === null) return undefined;
  return {
    ...(analyticsEnabled === undefined ? {} : { analyticsEnabled }),
    ...(modelVerbosity === undefined ? {} : { modelVerbosity }),
    ...(reasoningSummary === undefined ? {} : { reasoningSummary }),
  };
}

// resolve one exact base user layer before constructing a private mutation preview
export function stockConfigMutationScope(value: unknown, cwd: string): StockConfigMutationScope | undefined {
  const response = isObject(value) ? value : undefined;
  const preferences = stockConfigPreferences(value);
  const layers = Array.isArray(response?.layers) && response.layers.length <= 64 ? response.layers : undefined;
  // mutation evidence additionally requires a complete layer list
  if (preferences === undefined || layers === undefined || !absolutePath(cwd)) return undefined;
  const userLayers: Array<{ filePath: string; version: string }> = [];
  // only the base user config file is a supported future-profile write target
  for (const raw of layers) {
    const layer = isObject(raw) ? raw : undefined;
    const name = isObject(layer?.name) ? layer.name : undefined;
    // malformed layers invalidate the complete scope proof
    if (layer === undefined || name === undefined || typeof name.type !== 'string' || typeof layer.version !== 'string') return undefined;
    // profile overlays are not silently collapsed into the base user file
    if (name.type === 'user' && (name.profile === null || name.profile === undefined)) {
      const filePath = absolutePath(name.file) ? name.file : undefined;
      const version = identity(layer.version);
      // one malformed user layer makes mutation authority ambiguous
      if (filePath === undefined || version === undefined) return undefined;
      userLayers.push({ filePath, version });
    }
  }
  // duplicate or absent writable layers cannot establish one exact file/version
  if (userLayers.length !== 1) return undefined;
  return { cwd, ...userLayers[0]!, preferences };
}

// read only safe future defaults and omit file paths, versions and origin values
async function readConfigControl(request: StockConfigRequest, context: StockConfigControlContext): Promise<StockConfigControlResult | undefined> {
  const value = await request('config/read', { cwd: context.cwd, includeLayers: true });
  const preferences = stockConfigPreferences(value);
  const mutable = stockConfigMutationScope(value, context.cwd) !== undefined;
  // malformed safe preference fields produce no partial display
  if (preferences === undefined) return undefined;
  return {
    kind: 'config',
    lines: [
      `Analytics: ${preferences.analyticsEnabled === undefined ? 'default' : preferences.analyticsEnabled ? 'enabled' : 'disabled'}.`,
      `Model verbosity: ${preferences.modelVerbosity ?? 'default'}.`,
      `Configured reasoning summary default: ${preferences.reasoningSummary ?? 'default'}.`,
      mutable ? 'A future-profile preference preview is available; applying it still requires separate exact profile authorization.' : 'No exact writable base user layer is proved; preferences are read-only.',
    ],
  };
}

// read the complete selected-thread experimental catalog without mutating enablement
async function readExperimentalControl(request: StockConfigRequest, context: StockConfigControlContext): Promise<StockConfigControlResult | undefined> {
  const rows: Array<{ name: string; stage: string; enabled: boolean; defaultEnabled: boolean }> = [];
  const names = new Set<string>();
  const cursors = new Set<string>();
  let next: string | undefined;
  // bounded pagination proves a complete finite catalog
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const response = await request('experimentalFeature/list', { threadId: context.threadId, limit: pageLimit, ...(next === undefined ? {} : { cursor: next }) });
    const page = isObject(response) ? response : undefined;
    const data = Array.isArray(page?.data) && page.data.length <= pageLimit ? page.data : undefined;
    const nextCursor = page?.nextCursor === null || page?.nextCursor === undefined ? undefined : cursor(page.nextCursor);
    // malformed cursors or rows cannot establish a complete catalog
    if (data === undefined || nextCursor === undefined && page?.nextCursor !== null && page?.nextCursor !== undefined || data.length === 0 && nextCursor !== undefined) return undefined;
    // validate every row before publishing any feature metadata
    for (const raw of data) {
      const feature = isObject(raw) ? raw : undefined;
      const name = identity(feature?.name);
      const stage = typeof feature?.stage === 'string' && featureStages.has(feature.stage) ? feature.stage : undefined;
      // duplicate names or unknown fields make mutation selection ambiguous
      if (name === undefined || stage === undefined || typeof feature?.enabled !== 'boolean' || typeof feature.defaultEnabled !== 'boolean' || names.has(name)) return undefined;
      names.add(name);
      rows.push({ name, stage, enabled: feature.enabled, defaultEnabled: feature.defaultEnabled });
    }
    // an exhausted cursor completes the read
    if (nextCursor === undefined) return { kind: 'experimental', lines: rows.length === 0 ? ['Experimental features: none.'] : rows.map(row => `${row.name}: ${row.enabled ? 'enabled' : 'disabled'} (${row.stage}; default ${row.defaultEnabled ? 'enabled' : 'disabled'}).`) };
    // repeated or overlong pagination cannot prove completion
    if (pageIndex === maxPages - 1 || cursors.has(nextCursor)) return undefined;
    cursors.add(nextCursor);
    next = nextCursor;
  }
  return undefined;
}

// read available permission profiles and configured defaults without changing a live thread
async function readPermissionsControl(request: StockConfigRequest, context: StockConfigControlContext): Promise<StockConfigControlResult | undefined> {
  const profiles: Array<{ id: string; allowed: boolean }> = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let next: string | undefined;
  // permission profile pages remain bounded and cwd-scoped
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const response = await request('permissionProfile/list', { cwd: context.cwd, limit: pageLimit, ...(next === undefined ? {} : { cursor: next }) });
    const page = isObject(response) ? response : undefined;
    const data = Array.isArray(page?.data) && page.data.length <= pageLimit ? page.data : undefined;
    const nextCursor = page?.nextCursor === null || page?.nextCursor === undefined ? undefined : cursor(page.nextCursor);
    // incomplete profile pages fail closed
    if (data === undefined || nextCursor === undefined && page?.nextCursor !== null && page?.nextCursor !== undefined || data.length === 0 && nextCursor !== undefined) return undefined;
    // expose only stable ids and allow/deny state, never arbitrary descriptions
    for (const raw of data) {
      const profile = isObject(raw) ? raw : undefined;
      const id = identity(profile?.id);
      // profile identity and effective requirements must be explicit
      if (id === undefined || typeof profile?.allowed !== 'boolean' || ids.has(id)) return undefined;
      ids.add(id);
      profiles.push({ id, allowed: profile.allowed });
    }
    // only after complete pagination read configured defaults
    if (nextCursor === undefined) break;
    // repeated cursors cannot establish a complete profile catalog
    if (pageIndex === maxPages - 1 || cursors.has(nextCursor)) return undefined;
    cursors.add(nextCursor);
    next = nextCursor;
  }
  const configResponse = await request('config/read', { cwd: context.cwd, includeLayers: false });
  const config = isObject(configResponse) && isObject(configResponse.config) && isObject(configResponse.origins) ? configResponse.config : undefined;
  const approval = config?.approval_policy === null || config?.approval_policy === undefined ? undefined : typeof config.approval_policy === 'string' && approvalPolicies.has(config.approval_policy) ? config.approval_policy : null;
  const sandbox = config?.sandbox_mode === null || config?.sandbox_mode === undefined ? undefined : typeof config.sandbox_mode === 'string' && sandboxModes.has(config.sandbox_mode) ? config.sandbox_mode : null;
  // malformed configured defaults invalidate the display rather than being guessed
  if (config === undefined || approval === null || sandbox === null) return undefined;
  return {
    kind: 'permissions',
    lines: [
      `Configured future approval default: ${approval ?? 'default'}.`,
      `Configured future sandbox default: ${sandbox ?? 'default'}.`,
      ...(profiles.length === 0 ? ['Permission profiles: none.'] : profiles.map(profile => `${profile.id}: ${profile.allowed ? 'allowed' : 'blocked by requirements'}.`)),
      'These are future defaults and selectable profiles, not the live thread’s effective permissions.',
    ],
  };
}

// summarize the exact selected thread's hooks without commands, paths, hashes or errors
async function readHooksControl(request: StockConfigRequest, context: StockConfigControlContext): Promise<StockConfigControlResult | undefined> {
  const response = await request('hooks/list', { threadId: context.threadId });
  const entries = isObject(response) && Array.isArray(response.data) && response.data.length <= 64 ? response.data : undefined;
  // require one complete bounded selected-thread inventory
  if (entries === undefined) return undefined;
  let total = 0;
  let enabled = 0;
  let warnings = 0;
  let errors = 0;
  const events = new Map<string, number>();
  const sources = new Map<string, number>();
  const trust = new Map<string, number>();
  // aggregate fixed enums only and discard content-bearing fields
  for (const rawEntry of entries) {
    const entry = isObject(rawEntry) ? rawEntry : undefined;
    const hooks = Array.isArray(entry?.hooks) && entry.hooks.length <= 512 ? entry.hooks : undefined;
    // warnings/errors are counted without retaining path or text
    if (hooks === undefined || !Array.isArray(entry?.warnings) || !Array.isArray(entry.errors) || entry.warnings.length > 512 || entry.errors.length > 512) return undefined;
    warnings += entry.warnings.length;
    errors += entry.errors.length;
    // validate each hook's fixed public metadata
    for (const rawHook of hooks) {
      const hook = isObject(rawHook) ? rawHook : undefined;
      const event = typeof hook?.eventName === 'string' && hookEvents.has(hook.eventName) ? hook.eventName : undefined;
      const source = typeof hook?.source === 'string' && hookSources.has(hook.source) ? hook.source : undefined;
      const trustStatus = typeof hook?.trustStatus === 'string' && hookTrust.has(hook.trustStatus) ? hook.trustStatus : undefined;
      // every displayed count derives from a validated fixed enum
      if (hook === undefined || event === undefined || source === undefined || trustStatus === undefined || typeof hook.enabled !== 'boolean') return undefined;
      total += 1;
      if (hook.enabled) enabled += 1;
      events.set(event, (events.get(event) ?? 0) + 1);
      sources.set(source, (sources.get(source) ?? 0) + 1);
      trust.set(trustStatus, (trust.get(trustStatus) ?? 0) + 1);
    }
  }
  // render deterministic fixed-enum counts for operator display
  const counts = (values: ReadonlyMap<string, number>): string => [...values.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, count]) => `${name}: ${count}`).join(', ') || 'none';
  return { kind: 'hooks', lines: [`Hooks: ${total} total; ${enabled} enabled; ${total - enabled} disabled.`, `Events: ${counts(events)}.`, `Sources: ${counts(sources)}.`, `Trust: ${counts(trust)}.`, `Load diagnostics: ${warnings} warnings; ${errors} errors.`, 'Commands, paths, hashes, warning text and error text are redacted.'] };
}

// inspect Windows sandbox readiness without starting privileged setup
async function readSandboxReadinessControl(request: StockConfigRequest, context: StockConfigControlContext): Promise<StockConfigControlResult | undefined> {
  // missing host evidence must not be interpreted as a non-Windows host
  if (context.platform === undefined) return { kind: 'sandbox-readiness', lines: ['Host platform is unknown; sandbox readiness was not queried.'] };
  // the stock setup API exists only on Windows
  if (context.platform !== 'win32') return { kind: 'sandbox-readiness', lines: ['Default sandbox setup is not applicable on this host platform.'] };
  const response = await request('windowsSandbox/readiness', {});
  const status = isObject(response) && (response.status === 'ready' || response.status === 'notConfigured' || response.status === 'updateRequired') ? response.status : undefined;
  // setup remains a separate privileged operator action
  if (status === undefined) return undefined;
  return { kind: 'sandbox-readiness', lines: [`Windows sandbox readiness: ${status}.`, 'Setup is not started by this read-only control.'] };
}

// dispatch exactly one requested control family
export async function readStockConfigControl(request: StockConfigRequest, kind: StockConfigControlKind, context: StockConfigControlContext): Promise<StockConfigControlResult | undefined> {
  // caller selection is already bound by the owning native holder
  if (identity(context.threadId) === undefined || !absolutePath(context.cwd)) return undefined;
  if (kind === 'config') return await readConfigControl(request, context);
  if (kind === 'experimental') return await readExperimentalControl(request, context);
  if (kind === 'permissions') return await readPermissionsControl(request, context);
  if (kind === 'hooks') return await readHooksControl(request, context);
  return await readSandboxReadinessControl(request, context);
}

// derive one fixed non-authority-changing future preference preview
export function previewStockFuturePreference(scope: StockConfigMutationScope, action: StockFuturePreferenceAction): StockConfigMutationPreview | undefined {
  // analytics can only be disabled through this path
  if (action.kind === 'disable-analytics') return scope.preferences.analyticsEnabled === false ? undefined : { action, scope, keyPath: 'analytics.enabled', value: false, impact: 'future-profile-default' };
  // verbosity changes presentation, not tools, sandbox or approval authority
  if (action.kind === 'model-verbosity') return scope.preferences.modelVerbosity === action.value ? undefined : { action, scope, keyPath: 'model_verbosity', value: action.value, impact: 'future-profile-default' };
  // reasoning summaries change presentation only
  return scope.preferences.reasoningSummary === action.value ? undefined : { action, scope, keyPath: 'model_reasoning_summary', value: action.value, impact: 'future-profile-default' };
}
