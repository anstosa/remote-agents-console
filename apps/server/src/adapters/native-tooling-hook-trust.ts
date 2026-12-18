import { dirname, join, normalize, relative } from 'node:path';
import { valid } from 'semver';
import type { NativeHookTrustCandidate } from '../agent-compatibility/hook-trust.js';
import { compatibilityDigest } from '../agent-compatibility/manifest.js';
import { isObject } from '../transports/structured.js';
import { responseUrlSessionHookCommand } from './response-urls.js';

const sessionFlags = '/<session-flags>/config.toml';
const omxMarketplace = 'oh-my-codex-local';
const omxPluginId = `oh-my-codex@${omxMarketplace}`;
const omxHookFile = 'hooks/hooks.json';
const commandFields = new Set(['type', 'command', 'timeout', 'async', 'statusMessage', 'onFailure', 'includeWorkspaceRoots', 'additionalContextLimit']);
export type OmxToolingHookInstall = Readonly<{ root: string; manifest: unknown; identity: string }>;

// match native metadata and its declaration hash, including fields that hooks/list omits
function matchesCommandDeclaration(hook: NativeHookTrustCandidate, event: string, matcher: unknown, declaration: unknown, root?: string): boolean {
  // leave platform overrides, unknown fields and event-specific timeout normalization manual
  if (hook.toolingEnvelopeUnsupported || hook.handler !== 'command' || event === 'session_end' || event === 'interrupt'
      || !isObject(declaration) || Object.keys(declaration).some(key => !commandFields.has(key))
      || declaration.type !== 'command' || typeof declaration.command !== 'string'
      || matcher !== undefined && typeof matcher !== 'string') return false;
  const { command, statusMessage, onFailure, includeWorkspaceRoots, additionalContextLimit } = declaration;
  const configuredTimeout = declaration.timeout ?? 600;
  const async = declaration.async === undefined ? false : declaration.async;
  // normal command timeouts are floored at one second
  if (typeof configuredTimeout !== 'number' || !Number.isSafeInteger(configuredTimeout) || configuredTimeout < 0) return false;
  const timeout = Math.max(1, configuredTimeout);
  // compare the effective command and all execution fields visible in native metadata
  if (typeof async !== 'boolean'
      || statusMessage !== undefined && typeof statusMessage !== 'string'
      || onFailure !== undefined && onFailure !== 'continue' && onFailure !== 'block'
      || includeWorkspaceRoots !== undefined && typeof includeWorkspaceRoots !== 'boolean'
      || additionalContextLimit !== undefined && (!Number.isSafeInteger(additionalContextLimit) || Number(additionalContextLimit) < 0)
      || hook.matcher !== matcher || hook.timeoutSec !== timeout || (hook.async ?? false) !== async
      || hook.statusMessage !== statusMessage || (hook.additionalContextLimit ?? 2500) !== (additionalContextLimit ?? 2500)
      || hook.command !== command && (root === undefined || hook.command !== command.replaceAll('${PLUGIN_ROOT}', root))) return false;
  // codex hashes the sorted normalized declaration before expanding the plugin root
  const normalized = { type: 'command', command, timeout, async,
    ...(statusMessage === undefined ? {} : { statusMessage }),
    ...(onFailure === undefined ? {} : { onFailure }),
    ...(includeWorkspaceRoots === true ? { includeWorkspaceRoots } : {}),
    ...(additionalContextLimit === undefined || additionalContextLimit === 2500 ? {} : { additionalContextLimit })
  };
  const expected = `sha256:${compatibilityDigest({ event_name: event, hooks: [normalized], ...(matcher === undefined ? {} : { matcher }) })}`;
  // plugin hashes can carry a second content component that remains part of the exact native write
  return root === undefined ? hook.currentHash === expected : hook.currentHash.split('/', 1)[0] === expected;
}

// require profile/system marketplace registration rather than a project replacement
export function omxMarketplaceSource(value: unknown, profile: string): string | undefined {
  const reply = isObject(value) ? value : undefined;
  const config = isObject(reply?.config) ? reply.config : undefined;
  const marketplaces = isObject(config?.marketplaces) ? config.marketplaces : undefined;
  const source = isObject(marketplaces?.[omxMarketplace]) ? marketplaces[omxMarketplace] : undefined;
  const plugins = isObject(config?.plugins) ? config.plugins : undefined;
  const plugin = isObject(plugins?.[omxPluginId]) ? plugins[omxPluginId] : undefined;
  // the documented native origins must attest each relevant effective setting
  if (!isObject(source) || source.source_type !== 'local' || typeof source.source !== 'string' || !source.source.startsWith('/') || !isObject(plugin) || plugin.enabled !== true || !isObject(reply?.origins) || !Array.isArray(reply.layers)) return undefined;
  const { origins, layers } = reply;
  // compare reported origin to an exact observed layer
  const originMatches = (key: string): boolean => {
    const row = isObject(origins[key]) ? origins[key] : undefined;
    const name = isObject(row?.name) ? row.name : undefined;
    // session flags and project/plugin origins cannot install trusted tooling on the operator's behalf
    if (name === undefined || typeof row?.version !== 'string' || name.type !== 'system' && !(name.type === 'user' && name.file === join(profile, 'config.toml'))) return false;
    return layers.some(layer => isObject(layer) && isObject(layer.name) && layer.name.type === name.type && layer.name.file === name.file && layer.version === row.version);
  };
  return [`marketplaces.${omxMarketplace}.source`, `marketplaces.${omxMarketplace}.source_type`, `plugins.${omxPluginId}.enabled`].every(originMatches) ? source.source : undefined;
}

// recognize only the exact application declarations at their generated session slots
export function racGeneratedHook(hook: NativeHookTrustCandidate, responseContext: boolean, stockStopper?: string): boolean {
  // a project, plugin or additional session flag cannot borrow the generated slot
  if (hook.source !== 'sessionFlags' || hook.sourcePath !== sessionFlags || hook.pluginId !== undefined || hook.handler !== 'command' || hook.async !== false) return false;
  const responseSlot = hook.event === 'sessionStart' ? 'session_start:1:0' : hook.event === 'subagentStart' ? 'subagent_start:0:0' : undefined;
  // the response context flag is set only when the current launch builder emits this hook
  if (responseContext && responseSlot !== undefined && hook.key === `${sessionFlags}:${responseSlot}`
      && matchesCommandDeclaration(hook, responseSlot.split(':', 1)[0]!, undefined,
        { type: 'command', command: responseUrlSessionHookCommand, timeout: 5, additionalContextLimit: 1000 })) return true;
  return stockStopper !== undefined && hook.event === 'sessionStart' && hook.key === `${sessionFlags}:session_start:0:0`
    && matchesCommandDeclaration(hook, 'session_start', 'startup|resume|clear',
      { type: 'command', command: stockStopper, timeout: 10, onFailure: 'block' });
}

// resolve only the native per-profile cache location for the installed OMX distribution
export function omxCacheRoot(hook: NativeHookTrustCandidate, profile: string): string | undefined {
  // native source, exact path shape and installed bytes are separate checks
  if (hook.source !== 'plugin' || hook.pluginId !== omxPluginId || hook.handler !== 'command' || normalize(hook.sourcePath) !== hook.sourcePath) return undefined;
  const root = dirname(dirname(hook.sourcePath));
  const cache = join(profile, 'plugins/cache/oh-my-codex-local/oh-my-codex');
  const version = relative(cache, root);
  return !version.includes('/') && valid(version) !== null && hook.sourcePath === join(root, omxHookFile) ? root : undefined;
}

// check the complete declaration at the native persisted hook coordinate
export function omxInstalledHook(hook: NativeHookTrustCandidate, install: Pick<OmxToolingHookInstall, 'root' | 'manifest'>): boolean {
  // the caller has independently verified that both package and cache contain this manifest
  if (hook.sourcePath !== join(install.root, omxHookFile) || hook.pluginId !== omxPluginId || !/^[a-zA-Z]{1,40}$/u.test(hook.event)) return false;
  const eventKey = hook.event.replace(/[A-Z]/gu, char => `_${char.toLowerCase()}`);
  const eventName = hook.event[0]!.toUpperCase() + hook.event.slice(1);
  const prefix = `${omxPluginId}:${omxHookFile}:${eventKey}:`;
  // indices refer to entries in the verified package manifest
  if (!hook.key.startsWith(prefix)) return false;
  const coordinate = /^(\d{1,4}):(\d{1,4})$/u.exec(hook.key.slice(prefix.length));
  const manifest = isObject(install.manifest) && isObject(install.manifest.hooks) ? install.manifest.hooks : undefined;
  const groups = manifest?.[eventName];
  const group = coordinate === null || !Array.isArray(groups) ? undefined : groups[Number(coordinate[1])];
  const command = isObject(group) && Array.isArray(group.hooks) ? group.hooks[Number(coordinate?.[2])] : undefined;
  // unknown matcher-group fields cannot be interpreted as part of a proved declaration
  return isObject(group) && Object.keys(group).every(key => key === 'matcher' || key === 'hooks')
    && matchesCommandDeclaration(hook, eventKey, group.matcher, command, install.root);
}
