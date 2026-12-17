type JsonObject = Record<string, unknown>;

// preserve one diagnostic identity for both no-effect workers
export class NativeWorkerError extends Error {
  // carry only a stable diagnostic code
  constructor(readonly code: string) { super(code); }
}

// require one plain json object
function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

type CodexAuditResult = {
  terminalStatus: 'completed' | 'failed'; finalText?: string; finalAnswerCount: number;
  toolEvents: number; rerouteEvents: number; serverRequests: number; errorEvents: number;
};

// pinned inert notifications from the supported native protocol
const codexInertNotifications = new Set([
  'account/rateLimits/updated', 'account/updated', 'configWarning', 'deprecationNotice',
  'remoteControl/status/changed', 'thread/started', 'thread/status/changed', 'thread/tokenUsage/updated',
  'turn/started', 'turn/completed', 'turn/moderationMetadata', 'warning',
  'item/started', 'item/completed', 'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta', 'item/reasoning/summaryPartAdded'
]);

export class CodexAudit {
  private terminal?: 'completed' | 'failed';
  private finalTexts: string[] = [];
  private tools = 0;
  private reroutes = 0;
  private requests = 0;
  private errors = 0;

  // reject every native effect or reroute while retaining final answer text only
  consume(message: JsonObject): void {
    const method = typeof message.method === 'string' ? message.method : undefined;
    // server callbacks would require an effect handler
    if (method !== undefined && message.id !== undefined) { this.requests += 1; throw new NativeWorkerError('codex_server_request'); }
    // responses carry no auditable event
    if (method === undefined) return;
    const params = object(message.params) ?? {};
    // any reroute invalidates the result
    if (method === 'model/rerouted') { this.reroutes += 1; throw new NativeWorkerError('codex_model_rerouted'); }
    // errors and retry announcements fail immediately
    if (method === 'error') { this.errors += 1; throw new NativeWorkerError('codex_turn_error'); }
    // explicit failure is terminal
    if (method === 'turn/failed') { this.terminal = 'failed'; throw new NativeWorkerError('codex_turn_failed'); }
    // unknown protocol additions cannot silently acquire authority
    if (!codexInertNotifications.has(method)) throw new NativeWorkerError('codex_unknown_event');
    // validate nested terminal status and error
    if (method === 'turn/completed') {
      // one native turn has exactly one terminal event
      if (this.terminal !== undefined) throw new NativeWorkerError('codex_duplicate_terminal');
      const turn = object(params.turn);
      this.terminal = turn?.status === 'completed' && turn.error == null ? 'completed' : 'failed';
      // reject failed nested terminal state
      if (this.terminal !== 'completed') throw new NativeWorkerError('codex_turn_failed');
    }
    const item = object(params.item);
    // only inert message and reasoning items are permitted
    if (item !== undefined) {
      const itemType = item.type;
      // reject every tool or effect item
      if (!['userMessage', 'agentMessage', 'reasoning'].includes(String(itemType))) { this.tools += 1; throw new NativeWorkerError('codex_tool_event'); }
      // retain only one completed final-answer message
      if (method === 'item/completed' && itemType === 'agentMessage' && item.phase === 'final_answer' && typeof item.text === 'string') this.finalTexts.push(item.text);
    }
    // catch effect methods without item payloads
    if (['commandExecution', 'fileChange', 'mcpToolCall', 'mcpServer/', 'tool/call'].some(marker => method.includes(marker))) { this.tools += 1; throw new NativeWorkerError('codex_tool_event'); }
  }

  // expose one sanitized terminal audit
  result(): CodexAuditResult {
    return {
      terminalStatus: this.terminal ?? 'failed',
      ...(this.finalTexts.length === 1 ? { finalText: this.finalTexts[0] } : {}),
      finalAnswerCount: this.finalTexts.length,
      toolEvents: this.tools, rerouteEvents: this.reroutes, serverRequests: this.requests, errorEvents: this.errors
    };
  }
}
