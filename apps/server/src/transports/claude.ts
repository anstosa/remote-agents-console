import { randomUUID } from 'node:crypto';
import { askUser, askUserReply } from '../adapters/ask-user.js';
import { claudeConversationName, claudeHookNonce, claudeTranscriptRecords, validClaudeSessionId } from '../adapters/claude-conversations.js';
import { conductorHandoff, conductorPrompt } from '../adapters/conductor-role.js';
import type { QuestionField } from '../adapters/types.js';
import { bounded, count, isObject, oneLine, outcome, strings, summary, text, thousands, waitingForAnswer, type Json, type LaunchReport, type BackgroundTask, type ModelInfo, type ModelSetting, type ProtocolClient, type StructuredQuestion, type TranscriptItem, type TranscriptTool } from './structured.js';

/**
 * The Claude protocol client (ADR 0015): Claude Code driven headless over stream-json lines,
 * `claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages
 * --permission-prompts host --permission-prompt-tool stdio` with `--mcp-config` naming the console's SDK MCP server and a
 * SessionStart hook that echoes the launch's nonce. With `--replay-user-messages` the CLI echoes
 * each prompt under the `uuid` it was sent with and reports its `command_lifecycle` (queued,
 * started, completed), which says when a steer is read and which prompt a Turn runs. Prompts are user messages; the CLI answers with the messages of each Turn and a
 * `result` at its end, and asks the console for tool permissions and `ask_user` over control
 * requests. Its Conversation is the session JSONL the TUI writes, which history is read from.
 * Records and fields it does not know are ignored, each kind logged once.
 */

/** Claude's effort levels, which RAC calls Efforts. */
export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/** The SDK MCP server serving the console's tools, and `ask_user` but to the Conductor; a launch names it in `--mcp-config` as `{ type: 'sdk', name }`. */
export const claudeMcpServer = 'rac';
/** `ask_user` as the model calls it. */
export const claudeAskUserTool = `mcp__${claudeMcpServer}__${askUser.name}`;
/** The Conductor's SDK MCP server for `ask_user`, so its `rac` serves the console's tools alone, as `/mcp` once did (ADR 0022). */
const claudeConductorMcpServer = 'operator';
export const claudeConductorAskUserTool = `mcp__${claudeConductorMcpServer}__${askUser.name}`;
/** The SDK MCP server serving `ask_user` to an Agent in `role`, as its launch declares it and its client serves it. */
export const claudeAskUserServer = (role?: 'conductor'): string => role === 'conductor' ? claudeConductorMcpServer : claudeMcpServer;
/** Every SDK MCP server an Agent in `role` is launched with. */
export const claudeMcpServers = (role?: 'conductor'): string[] => role === 'conductor' ? [claudeConductorMcpServer, claudeMcpServer] : [claudeMcpServer];
const askUserTools = new Set([claudeAskUserTool, claudeConductorAskUserTool]);
// the Conductor's SessionStart (`compact`) hook callback; fixed, so a reattached client answers the
// one an earlier client registered
const compactStateHook = 'rac-compact-state';
// Claude's tool names as the transcript's verbs; any other tool keeps its own name
const verbs: Record<string, string> = { Bash: 'Run', Grep: 'Search', Glob: 'Find', LS: 'List', MultiEdit: 'Edit', WebFetch: 'Fetch', [claudeAskUserTool]: 'Ask', [claudeConductorAskUserTool]: 'Ask' };
const editTools = new Set(['Edit', 'MultiEdit', 'Write']);
const controlTimeoutMs = 30_000;
// tells the CLI to list the console's tools again (probed on 2.1.332)
const toolsChanged = { subtype: 'mcp_message', server_name: claudeMcpServer, message: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } };
const compactTimeoutMs = 10 * 60_000;
// how long leftover steers wait, with the CLI quiet and nothing in flight, before they are taken as dropped
const leftoverMs = 60_000;
// at most this many questions stay open (more are refused at once) and this many choices show
const maxQuestions = 20;
const maxChoices = 50;

const ignored = new Set(['stream_event', 'rate_limit_event', 'system/status', 'system/thinking_tokens', 'system/hook_started', 'system/task_started', 'system/task_progress', 'system/task_updated', 'system/task_notification', 'system/permission_denied']);
// a task in the CLI's `background_tasks_changed` list (probed on 2.1.332); a subagent's own commands are not in it
const backgroundTask = (task: Json): BackgroundTask[] => typeof task.task_id !== 'string' ? [] : [{
  id: task.task_id,
  kind: task.task_type === 'local_agent' ? 'agent' : task.task_type === 'local_bash' ? 'shell' : 'other',
  description: typeof task.description === 'string' ? oneLine(task.description) : '',
  ...(typeof task.subagent_type === 'string' ? { agentType: oneLine(task.subagent_type) } : {})
}];
const logged = new Set<string>();
const unknown = (kind: string): void => {
  if (ignored.has(kind) || logged.has(kind)) return;
  logged.add(kind);
  console.warn(`[claude] ignoring ${kind} lines`);
};

// verify the requested mode under the console's inline settings alone
const whyWrongConductorSettings = (settings: Json | undefined, sandboxed: boolean): string | undefined => {
  if (settings === undefined) return 'Claude did not say which settings it runs under';
  const sources = Array.isArray(settings.sources) ? settings.sources.map(source => isObject(source) ? String(source.source) : '?') : [];
  if (sources.length !== 1 || sources[0] !== 'flagSettings') return `it loaded settings other than the console's (${sources.join(', ') || 'none'})`;
  const sandbox = isObject(settings.effective) && isObject(settings.effective.sandbox) ? settings.effective.sandbox : {};
  const applied = isObject(settings.applied) ? settings.applied : {};
  // off requires explicit disabled readback, never a missing or unrecognized sandbox
  if (!sandboxed) {
    const source = Array.isArray(settings.sources) && isObject(settings.sources[0]) ? settings.sources[0].settings : undefined;
    const selected = isObject(source) && isObject(source.sandbox) ? source.sandbox : {};
    // confirm the sealed source and effective settings independently
    if (selected.enabled !== false || sandbox.enabled !== false) return 'Claude did not confirm that the selected sandbox mode is off';
    // do not report an unrestricted file-tool mode when its applied state is unknown
    if (applied.outsideFileToolReadsBlocked !== false || applied.outsideFileToolWritesBlocked !== false) return 'Claude did not confirm that the selected folder restrictions are off';
    return undefined;
  }
  // the default mode keeps the same fail-closed checks
  if (sandbox.enabled !== true || sandbox.failIfUnavailable !== true || sandbox.allowUnsandboxedCommands !== false) return 'Claude\'s sandbox is not enabled to fail closed with no unsandboxed commands';
  if (applied.outsideFileToolReadsBlocked !== true || applied.outsideFileToolWritesBlocked !== true) return 'Claude\'s file tools are not kept to its folders';
  return undefined;
};

// a local command's output, as `<local-command-stdout>…</local-command-stdout>`
const localOutput = (content: string): { text: string; tone: 'info' | 'warning' } | undefined => {
  const match = /^<local-command-(stdout|stderr)>([\s\S]*)<\/local-command-\1>$/u.exec(content.trim());
  return match === null ? undefined : { text: match[2]!.trim(), tone: match[1] === 'stderr' ? 'warning' : 'info' };
};
const interruption = (content: unknown): boolean => Array.isArray(content) && content.some(block => isObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text.startsWith('[Request interrupted by user'));
const contextTokens = (usage: unknown): number | undefined => {
  if (!isObject(usage)) return undefined;
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens, usage.output_tokens];
  return parts.every(part => typeof part === 'number') ? (parts as number[]).reduce((sum, part) => sum + part, 0) : undefined;
};
// a Turn's own cost, from the usage the CLI counts since its last result
const turnCost = (usage: unknown): number | undefined => {
  if (!isObject(usage)) return undefined;
  const costs = Object.values(usage).flatMap(model => isObject(model) && typeof model.costUSD === 'number' ? [model.costUSD] : []);
  return costs.length === 0 ? undefined : costs.reduce((sum, cost) => sum + cost, 0);
};
// the largest context window among the models in a usage record
const contextWindow = (usage: unknown): number | undefined => {
  if (!isObject(usage)) return undefined;
  const windows = Object.values(usage).flatMap(model => isObject(model) && typeof model.contextWindow === 'number' ? [model.contextWindow] : []);
  return windows.length === 0 ? undefined : Math.max(...windows);
};

const compaction = (record: Json): { before?: number; after?: number; auto: boolean } => {
  const meta = isObject(record.compact_metadata) ? record.compact_metadata : isObject(record.compactMetadata) ? record.compactMetadata : {};
  const before = meta.pre_tokens ?? meta.preTokens;
  const after = meta.post_tokens ?? meta.postTokens;
  return { ...(typeof before === 'number' ? { before } : {}), ...(typeof after === 'number' ? { after } : {}), auto: meta.trigger === 'auto' };
};
// a local command's output (`/rename`) or an API error, which the CLI sends as an answer
const synthetic = (message: Json): boolean => message.model === '<synthetic>';
const head = (value: string, max: number): string => value.length > max ? `${value.slice(0, max)}\n… ${value.length - max} more characters not shown` : value;
// how much of what a tool permission grants is shown; one that does not fit can only be denied
const maxPermissionDetail = 16 * 1024;
// Bidirectional and zero-width code points would let shown text differ from what runs, so each
// shows as its code point
const hidden = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu;
const visible = (value: string): string => value.replace(hidden, point => `<U+${point.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`);
// What a tool permission grants, in full: a command as it will run, the content a Write puts in
// its file, the change an Edit makes, then every other input key it grants with them (a timeout,
// `replace_all`, `dangerouslyDisableSandbox`); or else the tool's whole input.
const permissionDetail = (tool: string, input: unknown): string => {
  if (!isObject(input)) return '';
  const rest = (shown: string, keys: string[]) => {
    const others = Object.fromEntries(Object.entries(input).filter(([key]) => !keys.includes(key)));
    return visible(Object.keys(others).length === 0 ? shown : `${shown}\n\n${JSON.stringify(others, null, 2)}`);
  };
  if (tool === 'Bash' && typeof input.command === 'string') return rest(input.command, ['command']);
  if (tool === 'Write' && typeof input.file_path === 'string' && typeof input.content === 'string') return rest(`${input.file_path}\n\n${input.content}`, ['file_path', 'content']);
  if (tool === 'Edit' && typeof input.file_path === 'string' && typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    return rest(`${input.file_path}\n\n${[...input.old_string.split('\n').map(line => `-${line}`), ...input.new_string.split('\n').map(line => `+${line}`)].join('\n')}`, ['file_path', 'old_string', 'new_string']);
  }
  return visible(JSON.stringify(input, null, 2));
};

// an edit's unified diff, from the hunks the CLI keeps of it (`structuredPatch`); a file Write
// created has none, so all of it is new
function editDiff(file: string | undefined, result: unknown): TranscriptTool['diff'] {
  if (!isObject(result)) return undefined;
  const path = typeof result.filePath === 'string' ? result.filePath : file;
  const hunks = Array.isArray(result.structuredPatch) ? result.structuredPatch.filter(isObject) : [];
  let body = hunks.flatMap(hunk => typeof hunk.oldStart === 'number' && typeof hunk.oldLines === 'number' && typeof hunk.newStart === 'number' && typeof hunk.newLines === 'number'
    ? [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${strings(hunk.lines).join('\n')}\n`] : []).join('');
  if (body === '' && result.type === 'create' && typeof result.content === 'string') {
    const lines = result.content.replace(/\n$/u, '').split('\n');
    body = `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}\n`;
  }
  return path === undefined || body === '' ? undefined : { path, patch: bounded(`--- ${path}\n+++ ${path}\n${body}`) };
}

// What a finished call gave back: its output (a command's last lines are its result line), plus an
// edit's diff, a read's line count, or any other call's first line.
function toolResult(name: string, file: string | undefined, output: string, result: unknown, failed: boolean): Pick<TranscriptTool, 'output' | 'result' | 'diff'> {
  const shown = output === '' ? {} : { output: bounded(output) };
  if (name === 'Bash') return shown;
  const diff = failed || !editTools.has(name) ? undefined : editDiff(file, result);
  if (diff !== undefined) return { ...shown, diff };
  if (!failed && name === 'Read') {
    const file = isObject(result) && isObject(result.file) ? result.file : undefined;
    return { ...shown, result: count(typeof file?.numLines === 'number' ? file.numLines : output === '' ? 0 : output.replace(/\n$/u, '').split('\n').length, 'line', 'lines') };
  }
  return output.trim() === '' ? shown : { ...shown, result: oneLine(output.trim().split('\n')[0]!) };
}

/**
 * Reads Claude's message records into transcript items, the same for the live stream and the
 * session JSONL: the two share message shapes and record ids (`uuid`), so a history reloaded
 * later replaces what the stream showed item for item. A tool call's result replaces its call,
 * and a compaction's summary fills in its notice. Each record gives the items it adds or replaces.
 */
function transcriptReader() {
  // the calls in flight, with the file an edit names
  const calls = new Map<string, { name: string; file?: string; at: number; item: TranscriptTool }>();
  // the latest compaction's notice, until its summary (and the command's own output) has passed
  let compacted: Extract<TranscriptItem, { kind: 'notice' }> | undefined;
  const notice = (id: string, said: string, tone: 'info' | 'warning' | 'error' = 'info'): TranscriptItem => ({ id, kind: 'notice', text: bounded(said), tone });

  // a user message's text: a prompt, or what a local command or a compaction left
  const userText = (record: Json, id: string, content: string): TranscriptItem[] => {
    if (record.isCompactSummary === true || record.isSynthetic === true) {
      if (compacted === undefined) return [];
      compacted = { ...compacted, detail: bounded(content) };
      return [compacted];
    }
    const local = localOutput(content);
    if (local !== undefined) {
      // a compaction's own "Compacted" line repeats its notice
      if (compacted !== undefined) { compacted = undefined; return []; }
      return local.text === '' ? [] : [notice(id, local.text, local.tone)];
    }
    // a slash command's echo, which its output follows
    if (content.trimStart().startsWith('<command-name>')) return [];
    compacted = undefined;
    return [{ id, kind: 'message', role: 'user', text: bounded(content) }];
  };

  return {
    items(record: Json): TranscriptItem[] {
      const id = typeof record.uuid === 'string' ? record.uuid : undefined;
      const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN;
      // a subagent's messages are its own transcript's
      if (id === undefined || record.isSidechain === true || (record.parent_tool_use_id !== undefined && record.parent_tool_use_id !== null)) return [];
      const message = isObject(record.message) ? record.message : {};
      switch (record.type) {
        case 'assistant': {
          const blocks = Array.isArray(message.content) ? message.content : [];
          compacted = undefined;
          if (synthetic(message)) {
            const said = text(blocks).trim();
            return said === '' ? [] : [notice(id, said, record.isApiErrorMessage === true || said.startsWith('API Error') ? 'error' : 'info')];
          }
          return blocks.flatMap((block, index): TranscriptItem[] => {
            if (!isObject(block)) return [];
            if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') return [{ id: `${id}:${index}`, kind: 'message', role: 'assistant', text: bounded(block.text) }];
            // Claude keeps its thinking to itself unless the operator's settings show it
            if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking !== '') return [{ id: `${id}:${index}`, kind: 'thinking', text: bounded(block.thinking) }];
            if (block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') return [];
            // an `ask_user` question shows once, in the Inline-question box, never as the call's target
            const item: TranscriptTool = { id: block.id, kind: 'tool', name: verbs[block.name] ?? block.name, summary: askUserTools.has(block.name) ? '' : summary(block.input), state: 'running' };
            calls.set(block.id, { name: block.name, ...(isObject(block.input) && typeof block.input.file_path === 'string' ? { file: block.input.file_path } : {}), at, item });
            return [item];
          });
        }
        case 'user': {
          if (record.isMeta === true) return [];
          const content = message.content;
          if (typeof content === 'string') return userText(record, id, content);
          if (!Array.isArray(content) || interruption(content)) return [];
          const results = content.filter(block => isObject(block) && block.type === 'tool_result') as Json[];
          if (results.length === 0) { const said = text(content); return said === '' ? [] : userText(record, id, said); }
          // the stream's `tool_use_result` is the JSONL's `toolUseResult`
          const kept = record.tool_use_result ?? record.toolUseResult;
          return results.flatMap(block => {
            const call = typeof block.tool_use_id === 'string' ? calls.get(block.tool_use_id) : undefined;
            if (call === undefined) return [];
            calls.delete(block.tool_use_id as string);
            const failed = block.is_error === true;
            const durationMs = Math.round(at - call.at);
            return [{ ...call.item, state: failed ? 'failed' as const : 'done' as const, ...(Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {}), ...toolResult(call.name, call.file, text(block.content), kept, failed) }];
          });
        }
        // a prompt sent mid-Turn, as the JSONL keeps it: by the id it was sent under
        case 'attachment': {
          const attachment = isObject(record.attachment) ? record.attachment : {};
          if (attachment.type !== 'queued_command' || attachment.commandMode !== 'prompt' || typeof attachment.prompt !== 'string') return [];
          return [{ id: typeof attachment.source_uuid === 'string' ? attachment.source_uuid : id, kind: 'message', role: 'user', text: bounded(attachment.prompt), steer: true }];
        }
        case 'system':
          if (record.subtype === 'compact_boundary') {
            const { before, after, auto } = compaction(record);
            const freed = before === undefined ? '' : after !== undefined ? `: ${thousands(before)} → ${thousands(after)} tokens of context` : `: ${thousands(before)} tokens of context before`;
            compacted = notice(id, `${auto ? 'Claude compacted the conversation as its context neared the model\'s limit' : 'Compacted the conversation'}${freed}`) as Extract<TranscriptItem, { kind: 'notice' }>;
            return [compacted];
          }
          // the JSONL's record of a local command's output, which the stream sends as a synthetic answer
          if (record.subtype === 'local_command' && typeof record.content === 'string') return userText(record, id, record.content);
          return [];
        default:
          return [];
      }
    },
    /** The call `toolUseId` while it waits on the operator, if it is still running. */
    waiting(toolUseId: string): TranscriptTool | undefined {
      const call = calls.get(toolUseId);
      return call === undefined ? undefined : { ...call.item, summary: waitingForAnswer };
    }
  };
}

/**
 * A Conversation's transcript from its session JSONL records: prompts (with the steers it folded
 * in), answers, thinking, tool calls with their results, notices, and the end of each prompt's
 * Turn with its tool calls, cancelled when it was interrupted and failed on an API error. The JSONL
 * keeps no cost per Turn. While a Turn is `running`, the last prompt's has no end yet.
 */
export function claudeHistory(lines: Iterable<string>, { running = false } = {}): TranscriptItem[] {
  const reader = transcriptReader();
  const items: TranscriptItem[] = [];
  const index = new Map<string, number>();
  let prompt: string | undefined;
  let toolCalls = 0;
  let interrupted = false;
  let failed = false;
  const settle = () => {
    if (prompt !== undefined) items.push({ id: `${prompt}:end`, kind: 'settled', outcome: outcome(interrupted, failed), toolCalls });
    prompt = undefined;
    toolCalls = 0;
    interrupted = false;
    failed = false;
  };
  for (const line of lines) {
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    if (!isObject(record)) continue;
    if (record.type === 'user' && isObject(record.message) && interruption(record.message.content)) interrupted = true;
    if (record.type === 'assistant' && record.isApiErrorMessage === true) failed = true;
    for (const item of reader.items(record)) {
      if (item.kind === 'message' && item.role === 'user' && item.steer !== true) { settle(); prompt = item.id; }
      const at = index.get(item.id);
      if (at !== undefined) { items[at] = item; continue; }
      if (item.kind === 'tool') toolCalls += 1;
      index.set(item.id, items.length);
      items.push(item);
    }
  }
  if (!running) settle();
  return items;
}

// accept only a non-error result that Claude durably marked completed
const claudeCompletedPreviewAnswer = (record: unknown): string | undefined => {
  if (!isObject(record) || record.type !== 'result' || record.subtype !== 'success' || record.is_error === true || record.terminal_reason !== 'completed' || typeof record.result !== 'string' || record.result.trim() === '') return undefined;
  return record.result;
};

// recover one answer durably completed in Claude's persisted session history
export function claudeHistoryPreviewAnswer(lines: Iterable<string>): string | undefined {
  let proven: string | undefined;
  for (const line of lines) {
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    if (!isObject(record) || record.type !== 'assistant' || record.synthetic === true || record.isMeta === true || record.isSidechain === true || record.parent_tool_use_id !== undefined && record.parent_tool_use_id !== null || record.isApiErrorMessage === true) continue;
    const message = isObject(record.message) ? record.message : undefined;
    if (message === undefined || synthetic(message) || message.stop_reason !== 'end_turn' || !Array.isArray(message.content)) continue;
    const completed = message.content.flatMap(block => isObject(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('');
    if (completed.trim() !== '') proven = completed;
  }
  return proven;
}


// a model as `initialize` lists it, with the Efforts it supports; an Effort is a launch argument
// (`--effort`) this client cannot change live (unverified: whether `/effort` works between Turns
// in `-p` mode), so the console starts the process again for one
const modelInfo = (model: Json): ModelInfo[] => typeof model.value !== 'string' ? [] : [{
  id: model.value, name: typeof model.displayName === 'string' && model.displayName !== '' ? model.displayName : model.value, provider: 'anthropic',
  efforts: model.supportsEffort === true ? strings(model.supportedEffortLevels) : []
}];

// an open question: a tool permission (`can_use_tool`), or an `ask_user` call, answered by `respond`;
// either names the tool call it holds up, when the CLI says
// a permission too long to show in full (`deniable`) offers only Deny
type Question = ({ kind: 'permission'; input: unknown; deniable?: true } | { kind: 'ask'; choices: string[]; respond: (body: Json) => void }) & { toolUseId?: string };
// a slash command the console sent as a prompt (under `id`), or a model switch, which ends no Turn; `seen` once it did what it was for
type Operation = { kind: 'rename' | 'compact' | 'clear' | 'model'; id?: string; seen: boolean; finish: (result?: Json) => void };

// bind protocol history and sandbox confirmation to the current profile
export const claudeClient: ProtocolClient = (channel, emit, { cwd, env, model: launched, role, sandboxed = true, attached, tools }) => {
  const conductor = role === 'conductor';
  const askServer = claudeAskUserServer(role);
  const servers = claudeMcpServers(role);
  // the console's state for the compaction under way, given once to its SessionStart callback
  let handoff: string | undefined;
  // new conductors and reattached opt-outs need a verified settings readback
  let accessAsked = false;
  let confirmed = !conductor || attached !== undefined && sandboxed;
  let offModeVerified = false;
  // an opted-out conductor cannot start work until its settings are proved
  const canAct = () => !conductor || sandboxed || confirmed;
  // resolved when the CLI next lists `rac` with the console's tools in it
  let relisted: (() => void) | undefined;
  // request ids no earlier client used, so a response replayed from before a reattach answers nothing
  const prefix = `rac-${randomUUID().slice(0, 8)}`;
  let requests = 0;
  const pending = new Map<string, (response: Json | undefined) => void>();
  const reader = transcriptReader();
  const transcript = (item: TranscriptItem) => emit({ type: 'transcript', item });
  let sessionId = attached?.conversation;
  // an attached session is already selected by the console
  let publishedSessionId = sessionId;
  let conversationName: string | undefined;
  // the Conversations this client has asked the CLI to title
  const titled = new Set<string>();
  let version: string | undefined;
  // every nonce a SessionStart hook printed, and those reported
  const nonces = new Set<string>();
  const told = new Set<string>();
  let reported = attached !== undefined;
  let models: Json[] | undefined;
  // the model by the kind's id for it (the launch's, until the CLI says), and the full id the CLI reports it by
  let current: ModelSetting | undefined = launched;
  let resolved: string | undefined;
  // a Turn runs from our prompt, or one the CLI starts itself, to its `result`. Unknown after a
  // replay that lost lines, until the CLI's state (`initialize`) or a Turn's start or end says.
  let working: boolean | undefined = attached !== undefined && attached.dropped > 0 ? undefined : false;
  let cancelling = false;
  // what this process has spent (the CLI's `total_cost_usd`), so a restarted Agent counts afresh
  let total: number | undefined;
  let tokens: number | undefined;
  let window: number | undefined;
  let toolCalls = 0;
  let answer = '';
  // the prompt the Turn in flight started with
  let turnPrompt: string | undefined;
  // the steers sent and not yet read: the CLI folds each into the Turn at its next tool boundary,
  // or runs it as a Turn of its own once the Turn ends
  const steers: Array<{ id: string; text: string }> = [];
  // A steer left over when its Turn ends stays pending until the CLI starts it, completes it or
  // gives it back: it may run several leftovers as Turns one after another, so a Turn's end says
  // nothing about the next one's. Only a CLI quiet for `leftoverMs` with nothing in flight has
  // dropped them, which keeps a lost lifecycle line from holding the Agent busy for good.
  let leftover: NodeJS.Timeout | undefined;
  const awaitLeftovers = () => {
    clearTimeout(leftover);
    if (steers.length === 0 || working === true) return;
    leftover = setTimeout(() => { if (working !== true && steers.length > 0) unread(steers.splice(0)); }, leftoverMs);
    leftover.unref?.();
  };
  const questions = new Map<string, Question>();
  let operation: Operation | undefined;
  const waiters: Array<(idle: boolean) => void> = [];

  // idle, and with no steer left for the CLI to run
  const idle = () => working === false && operation === undefined && steers.length === 0;
  const wake = () => { if (idle()) for (const waiter of waiters.splice(0)) waiter(true); };
  const nextIdle = () => new Promise<boolean>(resolve => waiters.push(resolve));
  const write = (record: Json) => channel.send(JSON.stringify(record));
  // the CLI keeps `id` as the message's `uuid`, in its echo, its lifecycle and the session JSONL
  const userMessage = (content: string, id: string = randomUUID()) => write({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '', uuid: id });
  // a control request's response, or undefined when it failed, timed out or the channel closed
  const control = (request: Json, timeoutMs = controlTimeoutMs): Promise<Json | undefined> => new Promise(resolve => {
    const id = `${prefix}-${requests += 1}`;
    const timer = setTimeout(() => { pending.delete(id); resolve(undefined); }, timeoutMs);
    pending.set(id, response => { clearTimeout(timer); resolve(response); });
    write({ type: 'control_request', request_id: id, request });
  });
  const reply = (requestId: string, response: Json) => write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  const refuse = (requestId: string, error: string) => write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error } });
  const showSteers = () => emit({ type: 'steers', pending: steers.map(steer => steer.text) });
  // withhold context until its session is published
  const usage = () => {
    const publishedTokens = sessionId !== undefined && sessionId === publishedSessionId ? tokens : undefined;
    emit({ type: 'usage', usage: { cost: total ?? 0, ...(publishedTokens === undefined ? {} : { contextTokens: publishedTokens, ...(window === undefined ? {} : { contextPercent: publishedTokens / window * 100 }) }) } });
  };

  // the Conversation and its history, including a fresh empty launch epoch
  const resync = async (): Promise<void> => {
    const id = sessionId;
    if (id === undefined) return;
    const [name, lines] = await Promise.all([claudeConversationName(id, cwd, env), claudeTranscriptRecords(id, cwd, env)]);
    if (id !== sessionId) return;
    conversationName = name;
    publishedSessionId = id;
    emit({ type: 'conversation', id, ...(name === undefined ? {} : { name }) });
    // replay usage that arrived while the session's history was loading
    if (tokens !== undefined || total !== undefined) usage();
    const items = lines === undefined ? [] : claudeHistory(lines, { running: working === true });
    const previewAnswer = lines === undefined ? undefined : claudeHistoryPreviewAnswer(lines);
    emit({ type: 'history', conversationId: id, items, ...(previewAnswer === undefined ? {} : { previewAnswer }) });
  };
  // print mode writes no `ai-title` of its own: once the session JSONL holds a Conversation's first
  // prompt, the CLI titles it as interactive Claude does (persisted as its `ai-title`, a title it
  // already has kept), else the prompt names it. Read after each Turn, unless a rename overtook it.
  const observeName = async () => {
    const id = sessionId;
    const before = conversationName;
    if (id === undefined) return;
    let name = await claudeConversationName(id, cwd, env);
    if (name !== undefined && !titled.has(id)) {
      titled.add(id);
      const response = await control({ subtype: 'generate_session_title', description: name, persist: true });
      if (typeof response?.title === 'string' && response.title.trim() !== '') name = response.title.trim();
    }
    if (id !== sessionId || conversationName !== before || name === undefined || name === before) return;
    conversationName = name;
    emit({ type: 'conversation', id, name });
  };
  // scope context measurements to the reported session
  const session = (id: unknown) => {
    // repeated reports keep the current measurements
    if (typeof id !== 'string' || !validClaudeSessionId(id) || id === sessionId) return;
    sessionId = id;
    tokens = undefined;
    window = undefined;
    // clear displayed context before reading the new session's history
    if (reported) {
      usage();
      void resync();
    }
  };
  // why the cli is not running the selected conductor settings
  const readConfinement = async () => whyWrongConductorSettings(await control({ subtype: 'get_settings' }), sandboxed);
  // the launch report, once the CLI has said its version: one for each nonce a SessionStart hook
  // printed, of which the console keeps the one its launch minted
  const reportIn = () => {
    const known = version;
    if (known === undefined) return;
    const report = (nonce: string, sandbox: LaunchReport['sandbox']) => emit({ type: 'report', report: { loaded: true, sandbox, version: known, nonce } });
    // confirm exact settings before reporting each real conductor nonce
    for (const nonce of nonces) {
      if (told.has(nonce)) continue;
      told.add(nonce);
      if (!conductor) report(nonce, { engaged: false, reason: 'the console does not sandbox Claude; its own sandbox follows the operator\'s settings' });
      else void readConfinement().then(reason => {
        // an off-mode report is not itself evidence of a validated opt-out
        if (!sandboxed) offModeVerified = reason === undefined;
        report(nonce, sandboxed && reason === undefined ? { engaged: true } : { engaged: false, reason: reason ?? 'Sandbox Conductor is off' });
      });
    }
    if (reported || told.size === 0) return;
    reported = true;
    const native = nativeModel();
    // publish resolved metadata only after a native event supplied it
    if (current !== undefined) emit({ type: 'model', current, ...(native === undefined ? {} : { native }) });
    void resync();
  };
  // the kind's id for a model the CLI names by its full id: itself when listed so, else the one
  // alias listed under it (`default` when it is the only one), else the full id
  const alias = (id: string): string => {
    const listed = models?.filter(entry => entry.value === id || entry.resolvedModel === id) ?? [];
    if (listed.length === 0 || listed.some(entry => entry.value === id)) return id;
    const named = listed.filter(entry => entry.value !== 'default');
    return named.length === 1 ? named[0]!.value as string : named.length === 0 ? 'default' : id;
  };
  // project one authoritative full claude model id from a native event
  const nativeModel = (): ModelInfo | undefined => {
    // no catalog alias can substitute for a native resolved id
    if (resolved === undefined) return undefined;
    const listed = models?.find(entry => entry.value === resolved || entry.resolvedModel === resolved);
    return {
      id: resolved,
      name: typeof listed?.displayName === 'string' && listed.displayName !== '' ? listed.displayName : resolved,
      provider: 'anthropic',
      efforts: listed?.supportsEffort === true ? strings(listed.supportedEffortLevels) : []
    };
  };
  // local selection commands make the active effort unobservable until relaunch
  const retireEffortForSelection = (prompt: string): void => {
    // match only a whole native model or effort command
    if (!/^\s*\/(?:model|effort)(?:\s+.*)?\s*$/u.test(prompt) || current?.effort === undefined) return;
    current = { model: current.model };
    const native = nativeModel();
    emit({ type: 'model', current, ...(native === undefined ? {} : { native }) });
  };
  // retain the selected alias while publishing the native resolved id
  const observeModel = (model: unknown) => {
    // malformed native events cannot change current identity
    if (typeof model !== 'string' || model === '') return;
    resolved = model;
    // the model it was on already, by its alias
    if (current === undefined || current.model !== model && models?.some(entry => entry.value === current!.model && entry.resolvedModel === model) !== true) current = { model: alias(model), ...(current?.effort === undefined ? {} : { effort: current.effort }) };
    emit({ type: 'model', current, native: nativeModel()! });
  };
  const turnStarted = () => {
    working = true;
    // a compaction within a Turn is Claude's own, never the console's
    handoff = undefined;
    toolCalls = 0;
    answer = '';
    turnPrompt = undefined;
    emit({ type: 'turn', turn: { type: 'started' } });
  };
  // a steer the CLI took up: folded into the Turn in flight, or, once that has ended, the prompt of
  // a Turn of its own (as after an interrupt)
  const steerTaken = (id: unknown) => {
    const at = steers.findIndex(steer => steer.id === id);
    if (at === -1) return;
    const [steer] = steers.splice(at, 1);
    if (working !== true) {
      turnStarted();
      turnPrompt = steer!.id;
      transcript({ id: steer!.id, kind: 'message', role: 'user', text: steer!.text });
    }
    showSteers();
  };
  // steers the CLI will not run: it completed them unread, or a Turn after theirs ended without them
  const unread = (dropped: Array<{ id: string; text: string }>) => {
    if (dropped.length === 0) return;
    for (const steer of dropped) transcript({ id: `${steer.id}:unread`, kind: 'notice', text: `The agent did not read this steer: ${oneLine(steer.text)}`, tone: 'warning' });
    showSteers();
    wake();
  };
  const closeQuestion = (id: string) => {
    if (!questions.delete(id)) return;
    emit({ type: 'question-closed', id });
  };
  // a question nobody answered: the CLI is told no, so no call waits on it
  const dismiss = (id: string, question: Question, why: string) => {
    if (question.kind === 'ask') question.respond({ result: { content: [{ type: 'text', text: askUserReply(question.choices, undefined) }] } });
    else reply(id, { behavior: 'deny', message: why });
    closeQuestion(id);
  };
  const openQuestion = (id: string, question: Question, shown: Omit<StructuredQuestion, 'id'>) => {
    if (questions.size >= maxQuestions) { dismiss(id, question, 'The operator has too many questions open.'); return; }
    questions.set(id, question);
    emit({ type: 'question', question: { id, ...shown } });
    const waiting = question.kind === 'ask' && question.toolUseId !== undefined ? reader.waiting(question.toolUseId) : undefined;
    if (waiting !== undefined) transcript(waiting);
  };

  // the console's SDK MCP servers: `ask_user`, and on `rac` the console's tools this Agent may use,
  // which the console decides afresh on every call
  const mcp = (requestId: string, request: Json) => {
    const message = isObject(request.message) ? request.message : {};
    const params = isObject(message.params) ? message.params : {};
    const respond = (body: Json) => reply(requestId, { mcp_response: { jsonrpc: '2.0', ...(message.id === undefined ? {} : { id: message.id }), ...body } });
    const name = String(request.server_name);
    if (!servers.includes(name)) { refuse(requestId, `No MCP server ${name} is served here.`); return; }
    const asks = name === askServer;
    const served = name === claudeMcpServer ? tools : undefined;
    switch (message.method) {
      case 'initialize':
        respond({ result: { protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18', capabilities: { tools: served === undefined ? {} : { listChanged: true } }, serverInfo: { name, version: '1' }, ...(served === undefined ? {} : { instructions: served.instructions }) } });
        return;
      case 'ping':
        respond({ result: {} });
        return;
      case 'tools/list':
        respond({ result: { tools: [...asks ? [{ name: askUser.name, description: askUser.description, inputSchema: askUser.parameters }] : [], ...confirmed ? served?.list() ?? [] : []] } });
        if (confirmed && served !== undefined) relisted?.();
        return;
      case 'tools/call': {
        if (params.name !== askUser.name && served !== undefined && typeof params.name === 'string') {
          if (!confirmed) { respond({ result: { content: [{ type: 'text', text: 'The console\'s tools are not available until it has confirmed this Agent\'s sandbox.' }], isError: true } }); return; }
          void served.call(params.name, params.arguments ?? {}).then(result => respond({ result }), (error: unknown) => {
            console.error(`[claude] the console tool ${params.name as string} failed:`, error);
            respond({ result: { content: [{ type: 'text', text: 'The console could not run this tool.' }], isError: true } });
          });
          return;
        }
        if (params.name !== askUser.name || !asks) { respond({ error: { code: -32602, message: `Unknown tool: ${String(params.name)}` } }); return; }
        const args = isObject(params.arguments) ? params.arguments : {};
        if (typeof args.question !== 'string' || args.question.trim() === '') { respond({ result: { content: [{ type: 'text', text: 'ask_user needs a question.' }], isError: true } }); return; }
        const choices = strings(args.choices).slice(0, maxChoices);
        const meta = isObject(params._meta) ? params._meta : {};
        const toolUseId = typeof meta['claudecode/toolUseId'] === 'string' ? meta['claudecode/toolUseId'] : undefined;
        openQuestion(requestId, { kind: 'ask', choices, respond, ...(toolUseId === undefined ? {} : { toolUseId }) }, { text: bounded(args.question), field: choices.length > 0 ? { kind: 'choice', choices: choices.map(oneLine) } : { kind: 'text', multiline: false } });
        return;
      }
      default:
        // a notification (`notifications/initialized`) needs no answer but the request's own
        respond(message.id === undefined ? { result: {} } : { error: { code: -32601, message: `Method not found: ${String(message.method)}` } });
    }
  };
  // `can_use_tool`, sent only with `--permission-prompt-tool stdio` (without it the CLI denies what
  // would prompt); its `permission_suggestions` (rules to save) are not offered
  const permission = (requestId: string, request: Json) => {
    const tool = visible(typeof request.tool_name === 'string' ? request.tool_name : 'a tool');
    const target = visible(summary(request.input));
    const reason = typeof request.decision_reason === 'string' && request.decision_reason !== '' ? ` ${visible(head(oneLine(request.decision_reason), 500))}` : '';
    // said first, since Allow would let the command reach what the sandbox keeps from it
    const unsandboxed = isObject(request.input) && request.input.dangerouslyDisableSandbox === true ? 'Runs OUTSIDE Claude\'s sandbox. ' : '';
    const toolUseId = typeof request.tool_use_id === 'string' ? { toolUseId: request.tool_use_id } : {};
    const detail = permissionDetail(tool, request.input);
    // what is granted must be what is shown, so a cut one can only be denied (and grants nothing)
    if (detail.length > maxPermissionDetail) {
      openQuestion(requestId, { kind: 'permission', input: request.input, deniable: true, ...toolUseId }, { text: `${unsandboxed}${tool}${target === '' ? '' : ` ${target}`} asks for permission, but what it would run is too long to show here in full, so it can only be denied.${reason}`, detail: head(detail, maxPermissionDetail), field: { kind: 'choice', choices: ['Deny'] } });
      return;
    }
    const field: QuestionField = { kind: 'choice', choices: ['Allow', 'Deny'] };
    openQuestion(requestId, { kind: 'permission', input: request.input, ...toolUseId }, { text: `${unsandboxed}Allow ${tool}${target === '' ? '' : ` ${target}`}?${reason}`, detail, permission: true, field });
  };

  const finishTurn = (record: Json, cost: number | undefined) => {
    working = false;
    for (const [id, question] of [...questions]) dismiss(id, question, 'The Turn ended before the operator answered.');
    const aborted = cancelling && record.subtype === 'error_during_execution';
    const failed = record.is_error === true && !aborted;
    cancelling = false;
    // under the id its history gives it, when the Turn's prompt is known
    transcript({ id: turnPrompt !== undefined ? `${turnPrompt}:end` : typeof record.uuid === 'string' ? record.uuid : randomUUID(), kind: 'settled', outcome: outcome(aborted, failed), ...(cost === undefined ? {} : { cost }), toolCalls });
    usage();
    const previewAnswer = claudeCompletedPreviewAnswer(record);
    emit({ type: 'turn', turn: aborted ? { type: 'aborted' } : failed ? { type: 'failed' } : { type: 'settled', message: typeof record.result === 'string' ? record.result : answer }, ...(aborted || failed || previewAnswer === undefined ? {} : { previewAnswer }) });
    void observeName();
    wake();
  };

  const handle = (line: string) => {
    let record: unknown;
    try { record = JSON.parse(line); } catch { return; }
    if (!isObject(record)) return;
    const main = record.parent_tool_use_id === null || record.parent_tool_use_id === undefined;
    switch (record.type) {
      case 'control_response': {
        const response = isObject(record.response) ? record.response : {};
        const resolve = typeof response.request_id === 'string' ? pending.get(response.request_id) : undefined;
        if (resolve === undefined) return;
        pending.delete(response.request_id as string);
        resolve(response.subtype === 'success' ? (isObject(response.response) ? response.response : {}) : undefined);
        return;
      }
      case 'control_request': {
        const request = isObject(record.request) ? record.request : undefined;
        if (typeof record.request_id !== 'string' || request === undefined) return;
        if (request.subtype === 'mcp_message') mcp(record.request_id, request);
        else if (request.subtype === 'can_use_tool') permission(record.request_id, request);
        // the Conductor's compaction asking for what to add after the summary; Claude's own has nothing
        else if (request.subtype === 'hook_callback' && conductor) {
          const state = request.callback_id === compactStateHook ? handoff : undefined;
          if (state !== undefined) handoff = undefined;
          reply(record.request_id, state === undefined ? {} : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: state } });
        }
        else { unknown(`control_request/${String(request.subtype)}`); refuse(record.request_id, `The console does not handle ${String(request.subtype)} requests.`); }
        return;
      }
      // the CLI no longer waits on a request it asked (an interrupt withdraws a waiting permission)
      case 'control_cancel_request':
        if (typeof record.request_id === 'string') closeQuestion(record.request_id);
        return;
      case 'system':
        switch (record.subtype) {
          // the start of every Turn, the CLI's own included, and of a console command
          case 'init':
            if (typeof record.claude_code_version === 'string') version ??= record.claude_code_version;
            session(record.session_id);
            observeModel(record.model);
            if ((operation !== undefined && operation.kind !== 'model') || working === true) return;
            // a Turn the CLI started with no lifecycle line before it: with a steer, if one waits
            if (steers.length > 0) steerTaken(steers[0]!.id); else turnStarted();
            return;
          case 'hook_started':
            if (record.hook_event === 'SessionStart') session(record.session_id);
            return;
          case 'hook_response': {
            if (record.hook_event !== 'SessionStart') return;
            session(record.session_id);
            const nonce = claudeHookNonce(record.stdout);
            if (nonce !== undefined) { nonces.add(nonce); reportIn(); }
            return;
          }
          case 'session_title_changed':
            if (typeof record.title !== 'string' || sessionId === undefined) return;
            if (operation?.kind === 'rename') operation.seen = true;
            conversationName = record.title;
            emit({ type: 'conversation', id: sessionId, name: record.title });
            return;
          case 'compact_boundary':
            if (operation?.kind === 'compact') operation.seen = true;
            for (const item of reader.items(record)) transcript(item);
            tokens = compaction(record).after;
            usage();
            return;
          case 'background_tasks_changed':
            emit({ type: 'background', tasks: Array.isArray(record.tasks) ? record.tasks.filter(isObject).flatMap(backgroundTask) : [] });
            return;
          default:
            unknown(`system/${String(record.subtype)}`);
            return;
        }
      case 'assistant': {
        const message = isObject(record.message) ? record.message : {};
        if (main) {
          if (!synthetic(message)) {
            tokens = contextTokens(message.usage) ?? tokens;
            const said = text(message.content);
            if (said !== '') answer = said;
          }
        }
        for (const item of reader.items(record)) {
          if (item.kind === 'tool' && item.state === 'running') toolCalls += 1;
          transcript(item);
        }
        return;
      }
      case 'user': {
        const message = isObject(record.message) ? record.message : {};
        // A prompt this client sent, echoed: shown when it was sent. A steer's echo comes when the
        // CLI folds it in. A local command's output is echoed too, and shown.
        if (record.isReplay === true && typeof message.content === 'string' && localOutput(message.content) === undefined) {
          if (working === true) steerTaken(record.uuid);
          return;
        }
        const results = main && Array.isArray(message.content) ? message.content.filter(block => isObject(block) && block.type === 'tool_result') as Json[] : [];
        // a call that ended waits on no question (one replayed after a reattach, say)
        for (const block of results) for (const [id, question] of [...questions]) if (question.toolUseId === block.tool_use_id) closeQuestion(id);
        // a model switch's own "Set model to" line repeats the console's notice
        for (const item of reader.items(record)) if (operation?.kind !== 'model' || item.kind !== 'notice') transcript(item);
        return;
      }
      // our prompts' lifecycle: a steer started was read (or starts a Turn of its own), and one
      // completed without starting was dropped
      case 'command_lifecycle': {
        if (record.state === 'started') {
          if (steers.some(steer => steer.id === record.command_uuid)) steerTaken(record.command_uuid);
          // a prompt this client did not send (an earlier console's, before a reattach) starting
          // a Turn: its id is the one the Turn's history goes under
          else if (working !== true && operation === undefined && typeof record.command_uuid === 'string') { turnStarted(); turnPrompt = record.command_uuid; }
        }
        // a steer the CLI ended without starting it was not read
        if (record.state === 'completed' || record.state === 'cancelled') {
          const at = steers.findIndex(steer => steer.id === record.command_uuid);
          if (at !== -1) unread(steers.splice(at, 1));
        }
        return;
      }
      // the new session `/clear` started (the id it gives is not the session's: that comes with
      // the SessionStart hook and the next `init`)
      case 'conversation_reset':
        if (operation?.kind === 'clear' && record.user_message_uuid === operation.id) operation.seen = true;
        return;
      case 'result': {
        // the Turn's own cost, else what the process's total grew by
        const before = total;
        if (typeof record.total_cost_usd === 'number') total = record.total_cost_usd;
        const cost = turnCost(record.model_usage_since_last_result) ?? (before === undefined || total === undefined ? undefined : total - before);
        // the window of the models this Turn used, else the session's
        window = contextWindow(record.model_usage_since_last_result) ?? window ?? contextWindow(record.modelUsage);
        // a console command ends no Turn
        if (operation !== undefined && operation.kind !== 'model') { operation.finish(record); usage(); return; }
        if (working === false) { usage(); return; }
        finishTurn(record, cost);
        return;
      }
      default:
        unknown(String(record.type));
    }
  };
  // after `handle` exists: `onLine` replays the lines that arrived before it, synchronously
  channel.onLine(line => {
    handle(line);
    // any line from the CLI is activity: the wait for leftover steers starts again from it
    awaitLeftovers();
  });
  channel.onClose(() => {
    clearTimeout(leftover);
    for (const resolve of pending.values()) resolve(undefined);
    pending.clear();
    operation?.finish();
    for (const waiter of waiters.splice(0)) waiter(false);
    questions.clear();
    emit({ type: 'exited' });
  });

  // a slash command sent as a prompt between verified idle turns
  const command = (kind: Operation['kind'], line: string, timeoutMs = controlTimeoutMs): Promise<{ result?: Json; seen: boolean }> => new Promise(resolve => {
    // keep compacting and other commands behind the same mode check as delivery
    if (!canAct() || !idle()) { resolve({ seen: false }); return; }
    const timer = setTimeout(() => op.finish(), timeoutMs);
    const op: Operation = {
      kind, id: randomUUID(), seen: false,
      finish: result => { if (operation !== op) return; clearTimeout(timer); operation = undefined; resolve({ ...(result === undefined ? {} : { result }), seen: op.seen }); wake(); }
    };
    operation = op;
    userMessage(line, op.id);
  });
  // Reattached, the CLI answers a second `initialize` in full, its `session_state` included, and
  // after the holder's replay, so the Conversation is read then. A CLI that does not answer is taken as idle.
  // The Conductor's role prompt rides it, and the hook that carries the console's state through a
  // compaction (ADR 0022).
  const initialize = async () => {
    const response = await control({ subtype: 'initialize', sdkMcpServers: servers, ...(conductor ? { appendSystemPrompt: conductorPrompt({ codeMode: false }), hooks: { SessionStart: [{ matcher: 'compact', hookCallbackIds: [compactStateHook] }] } } : {}) });
    if (response !== undefined) {
      if (typeof response.claude_code_version === 'string') version = response.claude_code_version;
      if (Array.isArray(response.models)) models = response.models.filter(isObject);
      reportIn();
    }
    if (working === undefined) {
      if (response === undefined || response.session_state === 'idle') { working = false; wake(); } else turnStarted();
    }
    // reattach an opt-out without trusting a persisted setting as evidence of effective mode
    if (attached !== undefined && conductor && !sandboxed) {
      const reason = response === undefined ? 'Claude did not confirm its settings after reconnecting' : await readConfinement();
      // keep the role's effects withheld when the current settings cannot be proved
      if (reason !== undefined) transcript({ id: 'claude-conductor-settings', kind: 'notice', text: reason, tone: 'error' });
      else confirmed = true;
    }
    // recover history without exposing capability when readback was refused
    if (attached !== undefined) void resync();
    // the CLI keeps the list it took from an earlier console, made under the matrix of that day
    if (attached !== undefined && tools !== undefined && confirmed) void control(toolsChanged);
  };
  void initialize();

  // queue a new turn only after the selected off mode is proved
  const deliver = async (prompt: string) => {
    // a reconnect can be physically attached but not ready to deliver
    if (!canAct() || !idle()) return 'busy' as const;
    retireEffortForSelection(prompt);
    turnStarted();
    const id = randomUUID();
    turnPrompt = id;
    transcript({ id, kind: 'message', role: 'user', text: prompt });
    userMessage(prompt, id);
    return 'started' as const;
  };
  return {
    deliver,
    // `/clear` starts a new session in the same process: a `conversation_reset` for its prompt
    async newConversation() {
      return (await command('clear', '/clear')).seen;
    },
    async renameConversation(name) {
      return (await command('rename', `/rename ${name.replace(/\s+/gu, ' ').trim()}`)).seen;
    },
    // The Conductor's summary keeps its handoff focus, and the console's state follows it as
    // context of its own, through the SessionStart callback; one that did not compact leaves none
    async compact({ instructions, state }) {
      const asked = instructions?.trim() ?? '';
      const focus = conductor ? [conductorHandoff, ...(asked === '' ? [] : [`The operator asks of this summary: ${asked}`])].join('\n\n') : asked;
      handoff = conductor ? state : undefined;
      const { result, seen } = await command('compact', focus === '' ? '/compact' : `/compact ${focus}`, compactTimeoutMs);
      if (seen) return undefined;
      handoff = undefined;
      return typeof result?.result === 'string' && result.result !== '' ? result.result : 'The agent did not compact.';
    },
    async models() {
      return models?.flatMap(modelInfo) ?? (current === undefined ? [] : [{ id: current.model, name: current.model, provider: 'anthropic', efforts: [] }]);
    },
    // Only the model changes: the Effort stays the launch's, so a change of it alone is refused.
    // One asked for mid-Turn (the console holding a restored model to the Allowed ones) waits for its end.
    async setModel({ model, effort }) {
      if (model === current?.model && effort !== undefined && effort !== current.effort) return false;
      while (!idle()) if (!await nextIdle()) return false;
      const op: Operation = { kind: 'model', seen: false, finish: () => { if (operation !== op) return; operation = undefined; wake(); } };
      operation = op;
      const response = await control({ subtype: 'set_model', model });
      op.finish();
      if (response === undefined) return false;
      // a successful response without its native id cannot retain the old route
      resolved = typeof response.model === 'string' && response.model !== '' ? response.model : undefined;
      current = { model, ...(current?.effort === undefined ? {} : { effort: current.effort }) };
      const native = nativeModel();
      emit({ type: 'model', current, ...(native === undefined ? {} : { native }) });
      return true;
    },
    // a steer may reach a running tool turn, so apply the same mode fence
    async steer(prompt) {
      // unverified mode cannot accept work even when the old turn is still active
      if (!canAct()) return false;
      if (working !== true) return await deliver(prompt) === 'started';
      retireEffortForSelection(prompt);
      const id = randomUUID();
      transcript({ id, kind: 'message', role: 'user', text: prompt, steer: true });
      steers.push({ id, text: prompt });
      showSteers();
      userMessage(prompt, id);
      return true;
    },
    // Nothing comes back: what the interrupt says it still had queued (`still_queued`, by uuid)
    // the CLI runs as a Turn of its own after it, so every steer stays pending until started.
    async cancel() {
      cancelling = true;
      const response = await control({ subtype: 'interrupt' });
      if (response === undefined || working === false) cancelling = false;
      return response === undefined ? undefined : [];
    },
    async answer(questionId, given, operator = false) {
      const question = questions.get(questionId);
      if (question === undefined) return false;
      if (question.kind === 'permission') {
        // text on the choice is a refusal in the answerer's own words; only the operator's is said to be theirs
        if (given === 0 && question.deniable !== true) reply(questionId, { behavior: 'allow', updatedInput: question.input });
        else if (given === (question.deniable === true ? 0 : 1)) reply(questionId, { behavior: 'deny', message: operator ? 'The operator denied this.' : 'This was denied.' });
        else if (typeof given === 'string') reply(questionId, { behavior: 'deny', message: `${operator ? 'The operator denied this and said' : 'This was denied, with the reply'}:\n\n${given}` });
        else if (typeof given === 'object') reply(questionId, { behavior: 'deny', message: operator ? 'The operator dismissed the permission request.' : 'The permission request was dismissed.' });
        else return false;
      } else {
        const chosen = typeof given === 'number' ? question.choices[given] : typeof given === 'string' ? given : undefined;
        if (typeof given === 'number' && chosen === undefined) return false;
        question.respond({ result: { content: [{ type: 'text', text: askUserReply(question.choices, chosen) }] } });
      }
      closeQuestion(questionId);
      return true;
    },
    // only serve a conductor's tools after rechecking its exact selected settings
    async consoleAccess(access) {
      // an unproved startup opt-out cannot gain authority from a later request
      if (!conductor || accessAsked || tools === undefined || access !== undefined || !sandboxed && !offModeVerified) return false;
      accessAsked = true;
      if (await readConfinement() !== undefined) return false;
      confirmed = true;
      let timer: NodeJS.Timeout | undefined;
      const listed = new Promise<boolean>(resolve => { relisted = () => resolve(true); });
      const taken = await control(toolsChanged) !== undefined && await Promise.race([listed, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), controlTimeoutMs); })]);
      clearTimeout(timer);
      relisted = undefined;
      if (!taken) confirmed = false;
      return taken;
    },
    close: () => channel.close()
  };
};
