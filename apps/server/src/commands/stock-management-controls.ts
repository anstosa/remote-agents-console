import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { isObject, type Json } from '../transports/structured.js';

export type StockManagementCommand = 'mcp' | 'plugins' | 'apps' | 'usage' | 'import' | 'logout' | 'feedback' | 'daemon';
export type StockManagementReadKind = 'mcp' | 'plugins' | 'apps' | 'usage' | 'import' | 'logout';
export type StockManagementReadRequest = Readonly<{
  kind: StockManagementReadKind;
  method: 'config/read' | 'plugin/installed' | 'app/installed' | 'account/rateLimits/read' | 'externalAgentConfig/detect' | 'account/read';
  params?: Json;
  scopeDigest: string;
  passive: true;
}>;
export type StockManagementReadResult = Readonly<{ kind: StockManagementReadKind; lines: readonly string[] }>;
export type StockManagementEffectBlocker = Readonly<{ command: StockManagementCommand; supported: false; reason: string }>;
const safeIdentity = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}$/u;
const importItemTypes = new Set(['AGENTS_MD', 'CONFIG', 'SKILLS', 'PLUGINS', 'MCP_SERVER_CONFIG', 'SUBAGENTS', 'HOOKS', 'COMMANDS', 'MEMORY']);

/** hash one fixed management scope without publishing its private path or thread id */
function scopeDigest(kind: StockManagementReadKind, cwd: string, threadId?: string): string {
  return createHash('sha256').update(JSON.stringify([kind, cwd, threadId ?? null])).digest('base64url');
}

/** accept one printable bounded operator-facing label */
function displayText(value: unknown, max = 256): string | undefined {
  // reject empty, oversized and terminal-control-bearing labels
  if (typeof value !== 'string' || value.trim() === '' || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value.trim();
}

/** accept one exact absolute workspace root */
function workspaceRoot(value: string): string | undefined {
  // management reads never accept a relative or control-bearing working directory
  if (!isAbsolute(value) || value.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return resolve(value);
}

/** construct only documented passive stock reads */
export function stockManagementReadRequest(command: StockManagementCommand, context: Readonly<{ cwd: string; threadId?: string }>): StockManagementReadRequest | undefined {
  const cwd = workspaceRoot(context.cwd);
  // every workspace-scoped read needs an exact absolute root
  if (cwd === undefined) return undefined;
  // config/read inspects configured MCP registrations without starting servers
  if (command === 'mcp') return { kind: command, method: 'config/read', params: { cwd, includeLayers: false }, scopeDigest: scopeDigest(command, cwd, context.threadId), passive: true };
  // plugin/installed avoids remote catalogs and installation suggestions
  if (command === 'plugins') return { kind: command, method: 'plugin/installed', params: { cwds: [cwd], installSuggestionPluginNames: [] }, scopeDigest: scopeDigest(command, cwd, context.threadId), passive: true };
  // app/installed reads one committed selected-thread runtime snapshot without refreshing it
  if (command === 'apps') {
    // the thread binding is mandatory because app policy can differ per loaded thread
    if (context.threadId === undefined || !safeIdentity.test(context.threadId)) return undefined;
    return { kind: command, method: 'app/installed', params: { threadId: context.threadId, forceRefresh: false }, scopeDigest: scopeDigest(command, cwd, context.threadId), passive: true };
  }
  // rate-limit inspection is the stock account read and never consumes reset credits
  if (command === 'usage') return { kind: command, method: 'account/rateLimits/read', scopeDigest: scopeDigest(command, cwd, context.threadId), passive: true };
  // account/read classifies the selected process account without refreshing credentials
  if (command === 'logout') return { kind: command, method: 'account/read', params: { refreshToken: false }, scopeDigest: scopeDigest(command, cwd, context.threadId), passive: true };
  // project-only detection excludes the home tree and session contents
  if (command === 'import') return { kind: command, method: 'externalAgentConfig/detect', params: { cwds: [cwd], includeHome: false, maxSessions: 0 }, scopeDigest: scopeDigest(command, cwd, context.threadId), passive: true };
  return undefined;
}

/** summarize configured MCP registrations without names, commands, endpoints or credentials */
function mcpResult(value: unknown): StockManagementReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  const config = isObject(response?.config) ? response.config : undefined;
  const origins = isObject(response?.origins) ? response.origins : undefined;
  // a complete config response is required before counting registrations
  if (config === undefined || origins === undefined) return undefined;
  const servers = config.mcp_servers === undefined || config.mcp_servers === null ? [] : isObject(config.mcp_servers) ? Object.values(config.mcp_servers) : undefined;
  // malformed or unbounded private configuration yields no result
  if (servers === undefined || servers.length > 256) return undefined;
  let enabled = 0;
  // count only explicit registration state and discard every private field
  for (const raw of servers) {
    const server = isObject(raw) ? raw : undefined;
    // enabled defaults to true in the stock configuration contract
    if (server === undefined || server.enabled !== undefined && typeof server.enabled !== 'boolean') return undefined;
    // only an explicit false disables one registration
    if (server.enabled !== false) enabled += 1;
  }
  return { kind: 'mcp', lines: [`Configured MCP servers: ${servers.length}.`, `Enabled: ${enabled}; disabled: ${servers.length - enabled}.`, 'Names, commands, endpoints, environment values, authentication and live tools are redacted.'] };
}

/** summarize the committed app runtime snapshot without connector discovery */
function appsResult(value: unknown): StockManagementReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  const apps = Array.isArray(response?.apps) && response.apps.length <= 256 ? response.apps : undefined;
  // a malformed or unbounded committed snapshot is unavailable
  if (apps === undefined) return undefined;
  const seen = new Set<string>();
  const rows: string[] = [];
  let enabled = 0;
  let callable = 0;
  // retain only the documented installed snapshot fields
  for (const raw of apps) {
    const app = isObject(raw) ? raw : undefined;
    // every row must be one stock object before field validation
    if (app === undefined) return undefined;
    const id = typeof app.id === 'string' && safeIdentity.test(app.id) ? app.id : undefined;
    const name = app.runtimeName === null || app.runtimeName === undefined ? id : displayText(app.runtimeName);
    // ids are unique and state flags must be explicit booleans
    if (id === undefined || name === undefined || seen.has(id) || typeof app.enabled !== 'boolean' || typeof app.callable !== 'boolean') return undefined;
    seen.add(id);
    // aggregate effective state from the committed runtime snapshot
    if (app.enabled) enabled += 1;
    if (app.callable) callable += 1;
    rows.push(`${name}: enabled ${app.enabled ? 'yes' : 'no'}; callable ${app.callable ? 'yes' : 'no'}.`);
  }
  return { kind: 'apps', lines: [`Installed apps: ${apps.length}; enabled: ${enabled}; callable: ${callable}.`, ...rows] };
}

/** summarize installed local plugins without marketplace paths or remote metadata */
function pluginsResult(value: unknown): StockManagementReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  const marketplaces = Array.isArray(response?.marketplaces) && response.marketplaces.length <= 64 ? response.marketplaces : undefined;
  const loadErrors = response?.marketplaceLoadErrors === undefined ? [] : Array.isArray(response.marketplaceLoadErrors) && response.marketplaceLoadErrors.length <= 64 ? response.marketplaceLoadErrors : undefined;
  // one complete bounded installed snapshot is required
  if (marketplaces === undefined || loadErrors === undefined) return undefined;
  const seen = new Set<string>();
  const names: string[] = [];
  let enabled = 0;
  // flatten only installed rows from each bounded marketplace
  for (const rawMarketplace of marketplaces) {
    const marketplace = isObject(rawMarketplace) ? rawMarketplace : undefined;
    const plugins = Array.isArray(marketplace?.plugins) && marketplace.plugins.length <= 512 ? marketplace.plugins : undefined;
    // marketplace names and paths are deliberately not displayed
    if (plugins === undefined) return undefined;
    // validate every installed row without retaining remote catalog fields
    for (const rawPlugin of plugins) {
      const plugin = isObject(rawPlugin) ? rawPlugin : undefined;
      // every row must be one stock object before field validation
      if (plugin === undefined) return undefined;
      const id = typeof plugin.id === 'string' && safeIdentity.test(plugin.id) ? plugin.id : undefined;
      const name = displayText(plugin.name);
      // stock must explicitly identify installed and enabled state
      if (id === undefined || name === undefined || typeof plugin.installed !== 'boolean' || typeof plugin.enabled !== 'boolean') return undefined;
      // uninstalled suggestions do not belong in this passive inventory
      if (!plugin.installed) continue;
      // duplicate ids make mutation targeting ambiguous even though this view is read-only
      if (seen.has(id)) return undefined;
      seen.add(id);
      if (plugin.enabled) enabled += 1;
      names.push(`${name}: ${plugin.enabled ? 'enabled' : 'disabled'}.`);
    }
  }
  return { kind: 'plugins', lines: [`Installed plugins: ${names.length}; enabled: ${enabled}; disabled: ${names.length - enabled}.`, ...names, `Local marketplace load errors: ${loadErrors.length}; paths and messages are redacted.`] };
}

/** summarize one stable usage window without account or credit metadata */
function usageWindow(value: unknown, label: string): string | undefined {
  // null means the account has no secondary window
  if (value === null) return `${label}: unavailable.`;
  const window = isObject(value) ? value : undefined;
  // percentages and optional times must remain safe nonnegative integers
  if (window === undefined || !Number.isSafeInteger(window.usedPercent) || Number(window.usedPercent) < 0 || Number(window.usedPercent) > 100
      || window.windowDurationMins !== null && window.windowDurationMins !== undefined && (!Number.isSafeInteger(window.windowDurationMins) || Number(window.windowDurationMins) < 0)
      || window.resetsAt !== null && window.resetsAt !== undefined && (!Number.isSafeInteger(window.resetsAt) || Number(window.resetsAt) < 0)) return undefined;
  const duration = window.windowDurationMins === null || window.windowDurationMins === undefined ? 'unknown window' : `${window.windowDurationMins} minute window`;
  const reset = window.resetsAt === null || window.resetsAt === undefined ? 'reset unavailable' : `resets at Unix ${window.resetsAt}`;
  return `${label}: ${window.usedPercent}% used; ${duration}; ${reset}.`;
}

/** summarize stock rate limits without account ids, credits, auth or upsell metadata */
function usageResult(value: unknown): StockManagementReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  const limits = isObject(response?.rateLimits) ? response.rateLimits : undefined;
  // the historical bucket is the bounded compatibility view
  if (limits === undefined) return undefined;
  const primary = usageWindow(limits.primary, 'Primary usage');
  const secondary = usageWindow(limits.secondary, 'Secondary usage');
  // one malformed window invalidates the whole snapshot
  if (primary === undefined || secondary === undefined) return undefined;
  return { kind: 'usage', lines: [primary, secondary, 'Account identifiers, credits, authentication, and upsell metadata are redacted.'] };
}

/** classify current authentication without exposing user, workspace or routing identifiers */
function accountResult(value: unknown): StockManagementReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  // auth requirements must be explicit even when no account is present
  if (response === undefined || typeof response.requiresOpenaiAuth !== 'boolean') return undefined;
  const account = response.account === null || response.account === undefined ? undefined : isObject(response.account) ? response.account : null;
  // malformed account metadata yields no status
  if (account === null) return undefined;
  let type = 'signed out or unavailable';
  // only the fixed stock account variants enter the display
  if (account !== undefined) {
    const names: Readonly<Record<string, string>> = { apiKey: 'API key', chatgpt: 'ChatGPT', amazonBedrock: 'Amazon Bedrock', gcp: 'Google Cloud Vertex AI' };
    // unknown variants cannot be safely summarized
    if (typeof account.type !== 'string' || names[account.type] === undefined) return undefined;
    type = names[account.type];
  }
  return { kind: 'logout', lines: [`Authentication type: ${type}.`, `OpenAI authentication required: ${response.requiresOpenaiAuth ? 'yes' : 'no'}.`, 'Email, user, workspace, routing, credential and token metadata are redacted.', 'Logout remains unavailable until the runtime can prove every affected account session.'] };
}

/** sanitize one stock-detected project migration item for a future exact import */
function importItem(value: unknown, cwd: string): Json | undefined {
  const item = isObject(value) ? value : undefined;
  const itemType = typeof item?.itemType === 'string' && importItemTypes.has(item.itemType) ? item.itemType : undefined;
  const description = displayText(item?.description, 512);
  // home-scoped and session imports are intentionally unavailable
  if (itemType === undefined || description === undefined || item?.cwd !== cwd) return undefined;
  const details = item.details === null || item.details === undefined ? undefined : isObject(item.details) ? item.details : null;
  // malformed details never become import parameters
  if (details === null) return undefined;
  let sanitizedDetails: Json | undefined;
  // retain only the one known metadata family for this item type
  if (details !== undefined) {
    const key = itemType === 'SKILLS' ? 'skills' : itemType === 'PLUGINS' ? 'plugins' : itemType === 'MCP_SERVER_CONFIG' ? 'mcpServers' : itemType === 'SUBAGENTS' ? 'subagents' : itemType === 'HOOKS' ? 'hooks' : itemType === 'COMMANDS' ? 'commands' : itemType === 'MEMORY' ? 'memory' : undefined;
    // config and AGENTS.md items carry no reusable structured details
    if (key !== undefined) {
      const rows = Array.isArray(details[key]) && details[key].length <= 256 ? details[key] : undefined;
      // the selected metadata family must be complete and bounded
      if (rows === undefined) return undefined;
      if (key === 'memory') {
        // memory strings remain server-side and bounded before exact replay
        if (!rows.every(row => typeof row === 'string' && row.length <= 16_384 && !/[\u0000\u007f]/u.test(row))) return undefined;
        sanitizedDetails = { memory: rows };
      } else if (key === 'plugins') {
        const plugins: Json[] = [];
        // retain only marketplace and plugin names from stock detection
        for (const raw of rows) {
          const plugin = isObject(raw) ? raw : undefined;
          const marketplaceName = displayText(plugin?.marketplaceName);
          const pluginNames = Array.isArray(plugin?.pluginNames) && plugin.pluginNames.length <= 256 ? plugin.pluginNames.map(name => displayText(name)) : undefined;
          // incomplete plugin metadata cannot be replayed exactly
          if (marketplaceName === undefined || pluginNames === undefined || pluginNames.some(name => name === undefined)) return undefined;
          plugins.push({ marketplaceName, pluginNames: pluginNames as string[] });
        }
        sanitizedDetails = { plugins };
      } else {
        const names: Json[] = [];
        // every other family is a fixed list of named rows
        for (const raw of rows) {
          const row = isObject(raw) ? raw : undefined;
          const name = displayText(row?.name);
          // unnamed entries cannot become exact import selections
          if (name === undefined) return undefined;
          names.push({ name });
        }
        sanitizedDetails = { [key]: names };
      }
    }
  }
  return { itemType, cwd, description, ...(sanitizedDetails === undefined ? {} : { details: sanitizedDetails }) };
}

/** summarize only exact project-scoped import candidates */
function importResult(value: unknown, cwd: string): StockManagementReadResult | undefined {
  const response = isObject(value) ? value : undefined;
  const items = Array.isArray(response?.items) && response.items.length <= 256 ? response.items : undefined;
  const connectors = response?.connectors === undefined ? [] : Array.isArray(response.connectors) && response.connectors.length <= 256 ? response.connectors : undefined;
  // malformed or unbounded detection has no actionable preview
  if (items === undefined || connectors === undefined) return undefined;
  const counts = new Map<string, number>();
  // validate every candidate against the exact requested project root
  for (const raw of items) {
    const item = importItem(raw, cwd);
    // home/session or malformed candidates invalidate the bounded preview
    if (item === undefined || typeof item.itemType !== 'string') return undefined;
    counts.set(item.itemType, (counts.get(item.itemType) ?? 0) + 1);
  }
  const breakdown = [...counts.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([kind, count]) => `${kind}: ${count}`).join(', ');
  return { kind: 'import', lines: [`Project-scoped import candidates: ${items.length}.`, breakdown === '' ? 'Candidate types: none.' : `Candidate types: ${breakdown}.`, `Detected connector candidates: ${connectors.length}; names and session evidence are redacted.`, 'Home-scoped and session-content imports are excluded.'] };
}

/** parse one response only against the request that fixed its scope */
export function stockManagementReadResult(request: StockManagementReadRequest, value: unknown, context: Readonly<{ cwd: string; threadId?: string }>): StockManagementReadResult | undefined {
  const expected = stockManagementReadRequest(request.kind, context);
  // stale or caller-fabricated request metadata cannot select a parser
  if (expected === undefined || JSON.stringify(expected) !== JSON.stringify(request)) return undefined;
  // each parser exposes only its fixed redacted result
  if (request.kind === 'mcp') return mcpResult(value);
  if (request.kind === 'plugins') return pluginsResult(value);
  if (request.kind === 'apps') return appsResult(value);
  if (request.kind === 'usage') return usageResult(value);
  if (request.kind === 'logout') return accountResult(value);
  return importResult(value, resolve(context.cwd));
}

/** explain why one remaining effect cannot be safely dispatched from stock metadata alone */
export function stockManagementEffectBlocker(command: StockManagementCommand): StockManagementEffectBlocker | undefined {
  // passive commands already have exact read contracts
  if (command === 'mcp' || command === 'apps' || command === 'usage') return undefined;
  if (command === 'plugins') return { command, supported: false, reason: 'Stock install and uninstall affect a shared plugin profile; the passive installed snapshot does not enumerate every affected holder.' };
  if (command === 'logout') return { command, supported: false, reason: 'The passive account status is available, but stock account/logout has no affected-session list or scoped logout receipt.' };
  if (command === 'daemon') return { command, supported: false, reason: 'Stock daemon mutations affect a shared host runtime and expose no selected-holder reservation or affected-set receipt.' };
  if (command === 'import') return { command, supported: false, reason: 'Run project-only detection, retain its exact server-side result, and require explicit confirmation before minting an import plan.' };
  return { command, supported: false, reason: 'Stock feedback/save writes an archive and feedback/upload sends externally; neither effect runs without an exact reviewed destination and explicit send-or-save consent.' };
}
