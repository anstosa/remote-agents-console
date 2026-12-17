import { createHash } from 'node:crypto';

/** exact same-account model selection for a no-effect ephemeral helper */
export type CodexNeutralSelection = Readonly<{
  model: Readonly<{ model: string; effort?: string }>;
  nativeModel: Readonly<{ provider: string; id: string }>;
}>;

// the floor rejects a truncated discovery table, not newer releases
export const minimumCodexNeutralFeatures = 215;

// reject short or ambiguous inventories while disabling newly discovered features
export function validCodexNeutralFeatures(features: readonly string[]): boolean {
  return features.length >= minimumCodexNeutralFeatures && new Set(features).size === features.length
    && features.every(feature => /* require literal dotted keys without empty segments */ feature.length <= 128 && /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/u.test(feature));
}

// bound fixed authored helper instructions independently of untrusted model input
function validInstructions(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 16384 && !/[\x00\p{Cs}]/u.test(value);
}

// quote trusted policy strings for generated toml
function tomlString(value: string): string { return JSON.stringify(value); }

// compare the native logical chatgpt account without retaining email or credential bytes
export function codexChatGptAccountDigest(value: unknown): string | undefined {
  // account inspection cannot fall back to api keys or an external auth provider
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const response = value as Record<string, unknown>;
  const account = response.account;
  // require the ordinary native chatgpt account response
  if (response.requiresOpenaiAuth !== true || account === null || typeof account !== 'object' || Array.isArray(account)) return undefined;
  const fields = account as Record<string, unknown>;
  // native account mode and at least one stable logical selector are mandatory
  if (fields.type !== 'chatgpt') return undefined;
  const identity = { email: fields.email, userId: response.userId, workspaceName: fields.workspaceName };
  // absence cannot become a shared anonymous identity
  if (!Object.values(identity).some(item => typeof item === 'string' && item.length > 0)) return undefined;
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

// bind a conductor helper to stable native user, workspace and actual provider routing
export function codexConductorAccountDigest(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const response = value as Record<string, unknown>;
  const account = response.account;
  const routing = response.workspaceRouting;
  // display names alone cannot distinguish homonymous workspaces on one account
  if (response.requiresOpenaiAuth !== true || account === null || typeof account !== 'object' || Array.isArray(account)
    || (account as Record<string, unknown>).type !== 'chatgpt' || typeof response.userId !== 'string' || response.userId.length < 1 || response.userId.length > 512
    || routing === null || typeof routing !== 'object' || Array.isArray(routing)) return undefined;
  const fields = routing as Record<string, unknown>;
  // these selectors are native account evidence, never a credential or a new login
  if (typeof fields.chatgptAccountId !== 'string' || fields.chatgptAccountId.length < 1 || fields.chatgptAccountId.length > 512
    || typeof fields.backendOrigin !== 'string' || fields.backendOrigin.length > 2048
    || !['NO_CONSTRAINT', 'us', 'us_cr'].includes(String(fields.accountRoutingOverride))) return undefined;
  let origin: URL;
  try { origin = new URL(fields.backendOrigin); } catch { return undefined; }
  // exact encrypted origins exclude path, credentials and ambiguous routing aliases
  if (origin.protocol !== 'https:' || origin.origin !== fields.backendOrigin || origin.username !== '' || origin.password !== '') return undefined;
  return createHash('sha256').update(JSON.stringify({ version: 1, userId: response.userId, accountId: fields.chatgptAccountId,
    backendOrigin: fields.backendOrigin, routing: fields.accountRoutingOverride })).digest('hex');
}

// build the exact capability-neutral Codex config after native feature discovery
export function codexCapabilityNeutralConfig(source: CodexNeutralSelection, catalog: string, features: readonly string[], instructions: string): string | undefined {
  // instructions are bounded trusted policy, never the historical input
  if (!validInstructions(instructions)) return undefined;
  const effort = source.model.effort;
  // exact model and effort are mandatory
  if (source.nativeModel.provider !== 'openai' || source.nativeModel.id !== source.model.model || effort === undefined || !/^[A-Za-z0-9._-]{1,100}$/u.test(source.nativeModel.id) || !/^[A-Za-z0-9_-]{1,32}$/u.test(effort) || !validCodexNeutralFeatures(features)) return undefined;
  return `model = ${tomlString(source.nativeModel.id)}
model_provider = "openai"
model_reasoning_effort = ${tomlString(effort)}
model_catalog_json = ${tomlString(catalog)}
project_doc_max_bytes = 0
web_search = "disabled"
approval_policy = "never"
sandbox_mode = "read-only"
developer_instructions = ${tomlString(instructions)}
include_permissions_instructions = false
include_apps_instructions = false
include_collaboration_mode_instructions = false
include_environment_context = false
include_environment_context_time = false
check_for_update_on_startup = false
cli_auth_credentials_store = "file"

[analytics]
enabled = false

[feedback]
enabled = false

[agents]
enabled = false

[features]
${[...features].sort().map(feature => `${tomlString(feature)} = false`).join('\n')}

[tools.experimental_request_user_input]
enabled = false

[tools.update_plan]
enabled = false

[skills]
include_instructions = false

[cloud.skills]
enabled = false
`;
}

// retain exposed model metadata while removing every model capability
export function codexCapabilityNeutralCatalog(source: CodexNeutralSelection, model: Record<string, unknown>, instructions: string): object | undefined {
  // a partial or malformed instruction template cannot become a model policy
  if (!validInstructions(instructions)) return undefined;
  const efforts = model.supportedReasoningEfforts;
  // require one exact fresh native catalog entry
  if ((model.id !== source.nativeModel.id && model.model !== source.nativeModel.id) || !Array.isArray(efforts) || !efforts.some(entry => entry !== null && typeof entry === 'object' && (entry as { reasoningEffort?: unknown }).reasoningEffort === source.model.effort)) return undefined;
  const supported = efforts.flatMap(entry => {
    // retain only valid effort metadata
    if (entry === null || typeof entry !== 'object') return [];
    const value = entry as { reasoningEffort?: unknown; description?: unknown };
    return typeof value.reasoningEffort === 'string' ? [{ effort: value.reasoningEffort, ...(typeof value.description === 'string' ? { description: value.description } : {}) }] : [];
  });
  return {
    models: [{
      slug: source.nativeModel.id,
      display_name: typeof model.displayName === 'string' ? model.displayName : source.nativeModel.id,
      description: typeof model.description === 'string' ? model.description : '',
      default_reasoning_level: typeof model.defaultReasoningEffort === 'string' ? model.defaultReasoningEffort : source.model.effort,
      supported_reasoning_levels: supported,
      shell_type: 'disabled', visibility: 'list', supported_in_api: true, priority: 1,
      ...(Array.isArray(model.additionalSpeedTiers) ? { additional_speed_tiers: model.additionalSpeedTiers } : {}),
      ...(Array.isArray(model.serviceTiers) ? { service_tiers: model.serviceTiers } : {}),
      ...(model.availableAccessPrograms !== undefined ? { available_access_programs: model.availableAccessPrograms } : {}),
      ...(model.availabilityNux !== undefined ? { availability_nux: model.availabilityNux } : {}),
      ...(model.upgrade !== undefined ? { upgrade: model.upgrade } : {}),
      model_messages: { instructions_template: instructions },
      include_skills_usage_instructions: false,
      include_plugin_usage_instructions: false,
      include_apps_usage_instructions: false,
      default_reasoning_summary: 'none', support_verbosity: true, default_verbosity: 'low',
      apply_patch_tool_type: null,
      truncation_policy: { mode: 'tokens', limit: 10_000 },
      supports_image_detail_original: false,
      context_window: typeof model.contextWindow === 'number' ? model.contextWindow : 128_000,
      max_context_window: typeof model.contextWindow === 'number' ? model.contextWindow : 128_000,
      effective_context_window_percent: 95,
      experimental_supported_tools: [], input_modalities: ['text'],
      supports_search_tool: false, supports_experimental_context: false,
      use_responses_lite: true, supports_reasoning_effort_updates: false,
      node_repl_auto_review_required: false, node_repl_disabled: true, tool_mode: 'direct'
    }]
  };
}
