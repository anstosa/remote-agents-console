import { createHash } from 'node:crypto';
import { gte, valid } from 'semver';
import type { NativeReplySuggestionSource, ReplySuggestionMessage } from './types.js';
import { replySuggestionPrompt } from './prompt.js';
import { replySuggestionSchema } from './validation.js';
import { codexCapabilityNeutralConfig, codexCapabilityNeutralCatalog, minimumCodexNeutralFeatures, validCodexNeutralFeatures } from '../transports/codex-capability-neutral.js';

export const nativeTimeoutMs = 20_000;
export const nativeFinalOutputBytes = 8 * 1_024;
export const nativeProtocolOutputBytes = 1024 * 1024;
export const nativeStderrBytes = 64 * 1024;
export const nativeRequestBytes = 128 * 1024;
const minimumCodexReplyVersion = '0.169.0';
// the oldest supported binary reports this many feature keys
const minimumCodexReplyFeatures = minimumCodexNeutralFeatures;
const minimumClaudeReplyVersion = '2.1.311';

// hash stable policy material for stale-route fences
export const nativePolicyGeneration = createHash('sha256').update(JSON.stringify([
  replySuggestionPrompt, replySuggestionSchema, nativeTimeoutMs, nativeFinalOutputBytes,
  minimumCodexReplyVersion, minimumCodexReplyFeatures, minimumClaudeReplyVersion, 'native-reply-policy-v3'
])).digest('hex');

// compare a parsed native release against its adapter floor
function supportsRelease(reported: string | undefined, minimum: string): boolean {
  const version = reported === undefined ? null : valid(reported);
  return version !== null && gte(version, minimum);
}

// require codex's native version banner
export function supportsCodexReplyVersion(banner: string): boolean {
  return supportsRelease(/^codex-cli (\d\S*)$/u.exec(banner)?.[1], minimumCodexReplyVersion);
}

// require claude's native version banner
export function supportsClaudeReplyVersion(banner: string): boolean {
  return supportsRelease(/^(\d\S*) \(Claude Code\)$/u.exec(banner)?.[1], minimumClaudeReplyVersion);
}

// reject short or ambiguous inventories without pinning later releases to one count
export function validCodexReplyFeatures(features: readonly string[]): boolean {
  return validCodexNeutralFeatures(features);
}

// copy only bounded authored conversation messages into inert data
export function nativeConversation(messages: readonly ReplySuggestionMessage[]): string | undefined {
  const value = `${replySuggestionPrompt}\n<conversation_json>${JSON.stringify(messages.map(message => ({ role: message.role, text: message.text })))}</conversation_json>`;
  return Buffer.byteLength(value, 'utf8') <= 64 * 1024 ? value : undefined;
}

// preserve the reply-suggestion policy while sharing the no-effect renderer
export function codexConfig(source: NativeReplySuggestionSource, catalog: string, features: readonly string[]): string | undefined {
  return codexCapabilityNeutralConfig(source, catalog, features, replySuggestionPrompt);
}

// preserve the reply-suggestion model projection with its existing instruction template
export function codexCatalog(source: NativeReplySuggestionSource, model: Record<string, unknown>): object | undefined {
  return codexCapabilityNeutralCatalog(source, model, replySuggestionPrompt);
}

// sanitize one exact native cache entry while preserving non-capability metadata
export function codexCachedCatalog(source: NativeReplySuggestionSource, model: Record<string, unknown>): object | undefined {
  const efforts = model.supported_reasoning_levels;
  // require the source model and effort in the native cache
  if (model.slug !== source.nativeModel.id || !Array.isArray(efforts) || !efforts.some(entry => entry !== null && typeof entry === 'object' && (entry as { effort?: unknown }).effort === source.model.effort)) return undefined;
  const sanitized = { ...model };
  // remove catalog-selected alternate capability routes
  for (const key of ['web_search_tool_type', 'web_search_provider', 'multi_agent_version', 'multi_agent_reasoning_effort']) delete sanitized[key];
  Object.assign(sanitized, {
    shell_type: 'disabled', apply_patch_tool_type: null, experimental_supported_tools: [],
    supports_search_tool: false, node_repl_auto_review_required: false, node_repl_disabled: true,
    tool_mode: 'direct', include_skills_usage_instructions: false,
    include_plugin_usage_instructions: false, include_apps_usage_instructions: false,
    model_messages: { instructions_template: replySuggestionPrompt }
  });
  return { models: [sanitized] };
}

// compose the proven no-tool, no-history native Claude invocation
export function claudeArguments(source: NativeReplySuggestionSource, mcpFile: string, sessionId: string): string[] | undefined {
  const effort = source.model.effort;
  // exact resolved native model and effort are mandatory
  if (source.nativeModel.provider !== 'anthropic' || effort === undefined || !/^[A-Za-z0-9._-]{1,100}$/u.test(source.nativeModel.id) || !/^[A-Za-z0-9._-]{1,100}$/u.test(source.model.model) || !/^[A-Za-z0-9_-]{1,32}$/u.test(effort) || !/^[0-9a-f-]{36}$/u.test(sessionId)) return undefined;
  return [
    '-p', '--safe-mode', '--tools', '', '--strict-mcp-config', '--mcp-config', mcpFile,
    '--permission-prompts', 'none', '--permission-mode', 'dontAsk', '--no-session-persistence',
    '--disable-slash-commands', '--no-chrome', '--prompt-suggestions', 'false', '--setting-sources', '',
    '--system-prompt', replySuggestionPrompt, '--system-prompt-snapshot', 'off', '--session-id', sessionId,
    '--model', source.nativeModel.id, '--effort', effort, '--output-format', 'stream-json', '--verbose'
  ];
}
