import { mcpCallerDefault, mcpPermissionCapabilities, mcpToolCallers, type McpToolCaller } from '../integrations/mcp/permissions.js';

type Json = Record<string, unknown>;
type Gate = 'read' | 'write' | 'dangerous';
type LegacyTool = { gate: Gate; callers: readonly McpToolCaller[]; conductorScopes?: readonly string[]; ceiling?: false };
const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);

// The rules the caller matrix replaced, frozen when they were removed: each tool's deployment
// gate, the callers that could reach it at all, the scopes the Conductor's contract required,
// and whether the shared ceiling held it off by default. A tool no caller could reach is absent.
const legacyTools: Record<string, LegacyTool> = {
  add_note_attachment: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  answer_agent_question: { gate: 'write', callers: ['chatgpt'] },
  answer_davo_choice: { gate: 'write', callers: ['davo'], ceiling: false },
  ask_comparison: { gate: 'write', callers: ['conductor'], conductorScopes: ['review:write'] },
  ask_review: { gate: 'write', callers: ['conductor'], conductorScopes: ['review:write'] },
  assess_branch_removal: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  assess_worktree_prune: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  assess_worktree_removal: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  begin_file_upload: { gate: 'write', callers: ['conductor'], conductorScopes: ['files:write'] },
  bind_davo_target: { gate: 'write', callers: ['davo'], ceiling: false },
  cancel_agent: { gate: 'write', callers: ['chatgpt', 'conductor'], conductorScopes: ['agents:control'] },
  cancel_file_transfer: { gate: 'write', callers: ['conductor'], conductorScopes: ['files:write'] },
  cancel_review_job: { gate: 'write', callers: ['conductor'], conductorScopes: ['review:write'] },
  close_agent: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:spawn'] },
  compact_conversation: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  create_note: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  create_worktree: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  deactivate_agent: { gate: 'dangerous', callers: ['chatgpt', 'conductor'], conductorScopes: ['agents:control', 'admin:dangerous'] },
  delegate_request: { gate: 'write', callers: ['davo'], ceiling: false },
  delete_note: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  download_file_chunk: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['files:read'] },
  execute_file_operation: { gate: 'write', callers: ['conductor'], conductorScopes: ['files:write'] },
  finalize_file_upload: { gate: 'write', callers: ['conductor'], conductorScopes: ['files:write'] },
  forget_conversation: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  get_agent_latest_response: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['logs:read'] },
  get_agent_log_tail: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['logs:read'] },
  get_agent_runtime: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  get_agent_status: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  get_ask_job: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  get_comparison: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['files:read'] },
  get_comparison_file: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['files:read'] },
  get_configured_action_status: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  get_file_operation: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['files:read'] },
  get_file_transfer: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['files:read'] },
  get_files_capabilities: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['files:read'] },
  get_github_overview: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['github:read'] },
  get_github_pull_request: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['github:read'] },
  get_launch_options: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  get_lifecycle_command: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  get_note: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['logs:read'] },
  get_process_log: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['logs:read'] },
  get_pull_request_draft: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  get_pull_request_status: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  get_review_job: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  get_review_status: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  get_stack_log: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['logs:read'] },
  get_stack_status: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  get_stored_review: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  get_transcript_item: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['logs:read'] },
  get_watch_events: { gate: 'read', callers: ['davo'] },
  get_worktree_status: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  invoke_configured_action: { gate: 'write', callers: ['conductor'], conductorScopes: ['prompts:write'] },
  launch_scratch_agent: { gate: 'write', callers: ['chatgpt'] },
  launch_worktree_agent: { gate: 'write', callers: ['chatgpt'] },
  list_agent_destinations: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  list_agent_models: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  list_agents: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  list_comparison_commits: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  list_configured_actions: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  list_conversations: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['logs:read'] },
  list_files: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['files:read'] },
  list_instances: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  list_merge_bases: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  list_note_attachments: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['logs:read'] },
  list_notes: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['logs:read'] },
  list_prompt_history: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['logs:read'] },
  list_queued_prompts: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['logs:read'] },
  list_review_options: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  list_schedule_targets: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  list_transcript_items: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['logs:read'] },
  list_watches: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  list_worktrees: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  move_branch: { gate: 'dangerous', callers: ['conductor'], conductorScopes: ['agents:control', 'admin:dangerous'] },
  move_pull_request: { gate: 'dangerous', callers: ['conductor'], conductorScopes: ['agents:control', 'admin:dangerous'] },
  move_queued_prompt: { gate: 'write', callers: ['chatgpt'] },
  new_conversation: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  prepare_file_operation: { gate: 'write', callers: ['conductor'], conductorScopes: ['files:write'] },
  preview_file: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['files:read'] },
  preview_file_object: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['files:read'] },
  preview_note_schedule: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  queue_prompt: { gate: 'write', callers: ['chatgpt', 'conductor'], conductorScopes: ['prompts:write'] },
  queue_prompt_with_attachments: { gate: 'write', callers: ['conductor'], conductorScopes: ['prompts:write'] },
  relay_agent_question_answer: { gate: 'write', callers: ['davo'] },
  remove_note_attachment: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  remove_note_schedule: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  remove_queued_prompt: { gate: 'write', callers: ['chatgpt', 'conductor'], conductorScopes: ['prompts:write'] },
  rename_conversation: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  resolve_configured_action: { gate: 'read', callers: ['davo', 'conductor'], conductorScopes: ['status:read'] },
  restart_agent: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  resume_agent: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  resume_conversation: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  run_note_now: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  run_stack_action: { gate: 'write', callers: ['chatgpt', 'conductor'], conductorScopes: ['stack:operate'] },
  schedule_note: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  set_agent_model_effort: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  set_merge_base: { gate: 'write', callers: ['conductor'], conductorScopes: ['review:write'] },
  set_note_schedule: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  spawn_agent: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:spawn'] },
  start_code_review: { gate: 'write', callers: ['conductor'], conductorScopes: ['review:write'] },
  start_new_task: { gate: 'dangerous', callers: ['chatgpt', 'conductor'], conductorScopes: ['agents:control', 'admin:dangerous'] },
  start_review: { gate: 'write', callers: ['chatgpt', 'conductor'], conductorScopes: ['review:write'] },
  start_review_tour: { gate: 'write', callers: ['conductor'], conductorScopes: ['review:write'] },
  steer_agent: { gate: 'write', callers: ['conductor'], conductorScopes: ['prompts:write'] },
  summarize_agent_response: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['logs:read'] },
  summarize_attention_items: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  summarize_workspace: { gate: 'read', callers: ['chatgpt', 'davo', 'conductor'], conductorScopes: ['status:read'] },
  switch_branch: { gate: 'dangerous', callers: ['conductor'], conductorScopes: ['agents:control', 'admin:dangerous'] },
  switch_conversation: { gate: 'write', callers: ['conductor'], conductorScopes: ['agents:control'] },
  switch_pull_request: { gate: 'dangerous', callers: ['chatgpt', 'conductor'], conductorScopes: ['agents:control', 'admin:dangerous'] },
  undo_note_delete: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  unwatch: { gate: 'write', callers: ['conductor'], conductorScopes: ['status:read'] },
  update_note: { gate: 'write', callers: ['conductor'], conductorScopes: ['notes:write'] },
  update_queued_prompt: { gate: 'write', callers: ['chatgpt', 'conductor'], conductorScopes: ['prompts:write'] },
  upload_file_chunk: { gate: 'write', callers: ['conductor'], conductorScopes: ['files:write'] },
  watch_command: { gate: 'write', callers: ['conductor'], conductorScopes: ['stack:operate'] },
  watch_process: { gate: 'write', callers: ['conductor'], conductorScopes: ['status:read'] },
  watch_pull_request: { gate: 'write', callers: ['conductor'], conductorScopes: ['status:read'] },
  watch_review_requests: { gate: 'write', callers: ['conductor'], conductorScopes: ['status:read'] },
};
const legacyConductorScopes = ['status:read', 'logs:read', 'files:read', 'prompts:write', 'agents:control', 'stack:operate', 'review:write', 'admin:dangerous', 'agents:spawn', 'notes:write', 'github:read', 'files:write'];
// a Conductor configured without `scopes` held every scope but these
const legacyOptInScopes = ['admin:dangerous', 'github:read'];

type Lane = Partial<Record<'read' | 'write', boolean>>;
type LegacyPolicy = { readEnabled: boolean; writeEnabled: boolean; dangerousEnabled: boolean; ceiling: Record<string, Lane>; davo: Record<string, Lane>; writeToolsEnabled: boolean; conductor: Record<string, Lane>; conductorScopes: readonly string[] };

export type CallerMatrixPlan = { newConfig: Json; cells: number; runBy: number; errors: string[] };

// the keys the matrix replaced, wherever one is still written
export function needsCallerMatrixMigration(raw: unknown): boolean {
  if (!isObject(raw)) return false;
  const integrations = isObject(raw.integrations) ? raw.integrations : {};
  const realtime = isObject(integrations.realtime) ? integrations.realtime : {};
  const conductor = isObject(raw.conductor) ? raw.conductor : {};
  return Object.hasOwn(integrations, 'mcp') || Object.hasOwn(realtime, 'permissions') || Object.hasOwn(realtime, 'writeToolsEnabled') || Object.hasOwn(conductor, 'scopes') || Object.hasOwn(conductor, 'permissions');
}

// whether a caller could call a tool under the old scopes, gates, ceiling and reductions, its own switch aside
function legacyAllowed(policy: LegacyPolicy, name: string, caller: McpToolCaller): boolean {
  const tool = Object.hasOwn(legacyTools, name) ? legacyTools[name] : undefined;
  if (tool === undefined || !tool.callers.includes(caller)) return false;
  const lane = tool.gate === 'read' ? 'read' : 'write';
  if (!(policy.ceiling[name]?.[lane] ?? tool.ceiling ?? true)) return false;
  if ((caller === 'davo' ? policy.davo : caller === 'conductor' ? policy.conductor : {})[name]?.[lane] === false) return false;
  if (tool.gate === 'read' ? !policy.readEnabled : caller === 'davo' && !policy.writeToolsEnabled) return false;
  // the Conductor's writes skipped the deployment gates but needed its scopes
  if (caller === 'conductor') return (tool.conductorScopes ?? []).every(scope => policy.conductorScopes.includes(scope));
  return tool.gate === 'read' || (tool.gate === 'write' ? policy.writeEnabled : policy.dangerousEnabled);
}

// read one legacy boolean, reporting anything the old schema would have refused
function flag(record: Json, key: string, fallback: boolean, path: string, errors: string[]): boolean {
  const value = record[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') { errors.push(`${path}.${key} must be a boolean`); return fallback; }
  return value;
}

// read one legacy permission table, judged by the frozen rules: a tool no caller could reach
// contributes nothing, and a reachable one takes only its own lane
function lanes(value: unknown, path: string, errors: string[]): Record<string, Lane> {
  if (value === undefined) return {};
  if (!isObject(value)) { errors.push(`${path} must be an object`); return {}; }
  const out: Record<string, Lane> = {};
  for (const [name, lane] of Object.entries(value)) {
    const tool = Object.hasOwn(legacyTools, name) ? legacyTools[name] : undefined;
    if (tool === undefined) {
      if (!mcpPermissionCapabilities.some(capability => capability.name === name)) errors.push(`${path}.${name} is not a known tool`);
      continue;
    }
    const mode = tool.gate === 'read' ? 'read' : 'write';
    if (!isObject(lane) || Object.keys(lane).some(key => key !== mode) || lane[mode] !== undefined && typeof lane[mode] !== 'boolean') { errors.push(`${path}.${name} takes only a boolean \`${mode}\``); continue; }
    out[name] = lane as Lane;
  }
  return out;
}

// Davo's projection of invoke_configured_action ran any shell button, though no Davo cell let it
// be called; each shell button that names no runner is opened to Davo, which takes effect only
// once the operator allows Davo's cell. Malformed lists are left for validation
function runByDavo(buttons: unknown): { buttons: unknown; count: number } {
  if (!isObject(buttons)) return { buttons, count: 0 };
  let count = 0;
  const list = (value: unknown) => Array.isArray(value) ? value.map(button => {
    if (!isObject(button) || !isObject(button.action) || !Object.hasOwn(button.action, 'shellCommand') || Object.hasOwn(button.action, 'runBy')) return button;
    count += 1;
    return { ...button, action: { ...button.action, runBy: ['davo'] } };
  }) : value;
  const out = Object.fromEntries(Object.entries(buttons).map(([slot, value]) => [slot, slot === 'splits' && isObject(value) ? Object.fromEntries(Object.entries(value).map(([split, entries]) => [split, list(entries)])) : list(value)]));
  return { buttons: out, count };
}

// copy a record without the given keys, preserving order
const without = (record: Json, keys: readonly string[]): Json => Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));

// replace scopes, gates and permission tables with the cells where each caller's tools differ from the manifest's default
export function planCallerMatrixMigration(raw: unknown): CallerMatrixPlan {
  const errors: string[] = [];
  if (!isObject(raw)) return { newConfig: {}, cells: 0, runBy: 0, errors: ['configuration is not a JSON object'] };
  if (!needsCallerMatrixMigration(raw)) return { newConfig: raw, cells: 0, runBy: 0, errors };
  if (Object.hasOwn(raw, 'mcp')) errors.push('configuration declares both `mcp` and the permission settings it replaces; migrate one representation only');
  const integrations = isObject(raw.integrations) ? raw.integrations : {};
  const mcp = integrations.mcp === undefined ? {} : isObject(integrations.mcp) ? integrations.mcp : (errors.push('integrations.mcp must be an object'), {});
  const realtime = isObject(integrations.realtime) ? integrations.realtime : {};
  const conductor = isObject(raw.conductor) ? raw.conductor : {};
  const unknown = Object.keys(mcp).filter(key => !['readEnabled', 'writeEnabled', 'dangerousEnabled', 'permissions'].includes(key));
  if (unknown.length > 0) errors.push(`integrations.mcp.${unknown[0]} is not recognized`);
  const scopes = conductor.scopes === undefined ? legacyConductorScopes.filter(scope => !legacyOptInScopes.includes(scope)) : Array.isArray(conductor.scopes) && conductor.scopes.every(scope => typeof scope === 'string' && legacyConductorScopes.includes(scope)) ? conductor.scopes as string[] : (errors.push('conductor.scopes must list known scopes'), []);
  const policy: LegacyPolicy = {
    readEnabled: flag(mcp, 'readEnabled', true, 'integrations.mcp', errors),
    writeEnabled: flag(mcp, 'writeEnabled', false, 'integrations.mcp', errors),
    dangerousEnabled: flag(mcp, 'dangerousEnabled', false, 'integrations.mcp', errors),
    ceiling: lanes(mcp.permissions, 'integrations.mcp.permissions', errors),
    writeToolsEnabled: flag(realtime, 'writeToolsEnabled', false, 'integrations.realtime', errors),
    davo: lanes(realtime.permissions, 'integrations.realtime.permissions', errors),
    conductor: lanes(conductor.permissions, 'conductor.permissions', errors),
    conductorScopes: scopes
  };
  const tools: Json = {};
  let cells = 0;
  // write a cell only where the old rules and the manifest's default disagree; Agents had no old rules,
  // and a tool the frozen table does not name had none either, so it keeps its default
  for (const { name } of mcpPermissionCapabilities) {
    if (!Object.hasOwn(legacyTools, name)) continue;
    for (const caller of mcpToolCallers.filter(candidate => candidate !== 'agents')) {
      const fallback = mcpCallerDefault(name, caller);
      if (fallback === 'never') continue;
      const allowed = legacyAllowed(policy, name, caller);
      if (allowed === (fallback === 'on')) continue;
      tools[name] = { ...(tools[name] as Json | undefined), [caller]: allowed };
      cells += 1;
    }
  }
  let runBy = 0;
  // backfill one button tree, counting the shell buttons it gave Davo
  const davo = (buttons: unknown) => { const result = runByDavo(buttons); runBy += result.count; return result.buttons; };
  const out: Json = {};
  // retain source order, placing the matrix where the integrations were
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'buttons') { out.buttons = davo(value); continue; }
    if (key === 'projects' && Array.isArray(value)) { out.projects = value.map(project => isObject(project) && Object.hasOwn(project, 'buttons') ? { ...project, buttons: davo(project.buttons) } : project); continue; }
    if (key === 'integrations' && isObject(value)) {
      const rest = without(value, ['mcp']);
      out.integrations = isObject(rest.realtime) ? { ...rest, realtime: without(rest.realtime, ['permissions', 'writeToolsEnabled']) } : rest;
      if (cells > 0) out.mcp = { tools };
    } else if (key === 'conductor' && isObject(value)) out.conductor = without(value, ['scopes', 'permissions']);
    else out[key] = value;
  }
  if (cells > 0 && !Object.hasOwn(out, 'mcp')) out.mcp = { tools };
  return { newConfig: out, cells, runBy, errors };
}
