import { afterEach, describe, expect, it, vi } from 'vitest';
import { piClient, piReportStatusKey } from '../src/transports/pi.js';
import type { LineChannel, StructuredEvent } from '../src/transports/structured.js';

// The Pi client over an in-memory channel: the test plays Pi, feeding it RPC records shaped as
// Pi 1.5.0 sends them (docs/rpc-extension-ui.md, rpc-commands.md) and reading what it sends back.
function piOverChannel(attached?: { dropped: number }) {
  const sent: Array<Record<string, unknown>> = [];
  const events: StructuredEvent[] = [];
  let listener: (line: string) => void = () => {};
  const channel: LineChannel = { send: line => sent.push(JSON.parse(line) as Record<string, unknown>), onLine: next => { listener = next; }, onClose: () => {}, close: () => {} };
  const connection = piClient(channel, event => events.push(event), { cwd: "/work", ...(attached === undefined ? {} : { attached }) });
  const pi = (record: object) => listener(JSON.stringify(record));
  const questions = () => events.flatMap(event => event.type === 'question' ? [event.question] : []);
  const closed = () => events.flatMap(event => event.type === 'question-closed' ? [event.id] : []);
  const responses = () => sent.filter(record => record.type === 'extension_ui_response');
  return { connection, sent, events, pi, questions, closed, responses };
}

afterEach(() => { vi.useRealTimers(); });

describe('the Pi client', () => {
  it('maps a confirm to a Yes/No choice and answers Yes as confirmed, No as not', async () => {
    const { connection, pi, questions, responses } = piOverChannel();
    pi({ type: 'extension_ui_request', id: 'c1', method: 'confirm', title: 'Clear session?', message: 'All messages will be lost.' });
    pi({ type: 'extension_ui_request', id: 'c2', method: 'confirm', title: 'Proceed?', message: '' });
    expect(questions()).toEqual([
      { id: 'c1', text: 'Clear session?\n\nAll messages will be lost.', field: { kind: 'choice', choices: ['Yes', 'No'] } },
      { id: 'c2', text: 'Proceed?', field: { kind: 'choice', choices: ['Yes', 'No'] } }
    ]);
    expect(await connection.answer('c1', 0)).toBe(true);
    expect(await connection.answer('c2', 1)).toBe(true);
    expect(responses()).toEqual([{ type: 'extension_ui_response', id: 'c1', confirmed: true }, { type: 'extension_ui_response', id: 'c2', confirmed: false }]);
  });

  it('maps input to one line of text and editor to several with a prefill; text answers as its value, Dismiss as cancelled', async () => {
    const { connection, pi, questions, closed, responses } = piOverChannel();
    pi({ type: 'extension_ui_request', id: 'i1', method: 'input', title: 'Name?', placeholder: 'your name' });
    pi({ type: 'extension_ui_request', id: 'e1', method: 'editor', title: 'Edit', prefill: 'line 1\nline 2' });
    expect(questions()).toEqual([
      { id: 'i1', text: 'Name?', field: { kind: 'text', multiline: false, placeholder: 'your name' } },
      { id: 'e1', text: 'Edit', field: { kind: 'text', multiline: true, prefill: 'line 1\nline 2' } }
    ]);
    // a choice index is no answer to a text question
    expect(await connection.answer('i1', 0)).toBe(false);
    expect(await connection.answer('i1', 'Tony')).toBe(true);
    expect(await connection.answer('e1', { dismiss: true })).toBe(true);
    expect(responses()).toEqual([{ type: 'extension_ui_response', id: 'i1', value: 'Tony' }, { type: 'extension_ui_response', id: 'e1', cancelled: true }]);
    expect(closed()).toEqual(['i1', 'e1']);
    expect(await connection.answer('e1', 'again')).toBe(false);
  });

  it('answers a select with the option itself and drops a question whose timeout lapsed', async () => {
    vi.useFakeTimers({ now: 1_000 });
    const { connection, pi, questions, closed, responses } = piOverChannel();
    pi({ type: 'extension_ui_request', id: 's1', method: 'select', title: 'Allow?', options: ['Allow', 'Block'], timeout: 10_000 });
    expect(questions()).toEqual([{ id: 's1', text: 'Allow?', field: { kind: 'choice', choices: ['Allow', 'Block'] }, expiresAt: 11_000 }]);
    vi.advanceTimersByTime(10_000);
    expect(closed()).toEqual(['s1']);
    expect(await connection.answer('s1', 0)).toBe(false);

    pi({ type: 'extension_ui_request', id: 's2', method: 'select', title: 'Allow?', options: ['Allow', 'Block'] });
    expect(await connection.answer('s2', 1)).toBe(true);
    expect(responses()).toEqual([{ type: 'extension_ui_response', id: 's2', value: 'Block' }]);
  });

  it('takes a reply in the operator\'s own words on an ask_user select, and on no other extension\'s', async () => {
    const { connection, pi, responses } = piOverChannel();
    pi({ type: 'extension_ui_request', id: 'other', method: 'select', title: 'Allow?', options: ['Allow', 'Block'] });
    pi({ type: 'extension_ui_request', id: 'ask', method: 'select', title: JSON.stringify({ rac: 'dialog', toolCallId: 'call_1', text: 'Which colour?' }), options: ['red', 'blue'] });
    expect(await connection.answer('other', 'Neither, ask me later')).toBe(false);
    expect(await connection.answer('ask', 'Why does it matter?')).toBe(true);
    expect(responses()).toEqual([{ type: 'extension_ui_response', id: 'ask', value: 'Why does it matter?' }]);
  });

  it('closes the questions still open when the Turn settles', () => {
    const { pi, closed } = piOverChannel();
    pi({ type: 'agent_start' });
    pi({ type: 'extension_ui_request', id: 'q1', method: 'input', title: 'Name?' });
    pi({ type: 'agent_settled', aborted: true });
    expect(closed()).toEqual(['q1']);
  });

  it('offers set_editor_text as a draft and reports the pending steers', () => {
    const { pi, events } = piOverChannel();
    pi({ type: 'extension_ui_request', id: 'd1', method: 'set_editor_text', text: 'prefilled text' });
    pi({ type: 'queue_update', steering: ['Use tabs'], followUp: [] });
    expect(events).toEqual([{ type: 'draft', text: 'prefilled text' }, { type: 'steers', pending: ['Use tabs'] }]);
  });

  it('marks the transcript with each compaction, its cause and summary, and with one that failed but not one cancelled', () => {
    const { pi, events } = piOverChannel();
    const result = { summary: '## Goal\nShip it', firstKeptEntryId: 'e9', tokensBefore: 152_400, estimatedTokensAfter: 31_200 };
    pi({ type: 'compaction_start', reason: 'manual' });
    pi({ type: 'compaction_end', reason: 'manual', result, aborted: false, willRetry: false });
    pi({ type: 'compaction_end', reason: 'threshold', result, aborted: false, willRetry: false });
    pi({ type: 'compaction_end', reason: 'overflow', result: { ...result, estimatedTokensAfter: undefined }, aborted: false, willRetry: true });
    pi({ type: 'compaction_end', reason: 'threshold', result: undefined, aborted: false, willRetry: false, errorMessage: 'Auto-compaction failed: rate limited' });
    pi({ type: 'compaction_end', reason: 'threshold', result: undefined, aborted: true, willRetry: false });
    expect(events).toEqual([
      { type: 'transcript', item: { id: 'n1', kind: 'notice', tone: 'info', text: 'Compacted the conversation: 152k → about 31k tokens of context', detail: '## Goal\nShip it' } },
      { type: 'transcript', item: { id: 'n2', kind: 'notice', tone: 'info', text: 'Pi compacted the conversation as its context neared the model\'s limit: 152k → about 31k tokens of context', detail: '## Goal\nShip it' } },
      { type: 'transcript', item: { id: 'n3', kind: 'notice', tone: 'info', text: 'Pi compacted the conversation after the model refused it as too long: 152k tokens of context before', detail: '## Goal\nShip it' } },
      { type: 'transcript', item: { id: 'n4', kind: 'notice', tone: 'warning', text: 'Auto-compaction failed: rate limited' } }
    ]);
  });

  it('reads a prompt Pi handled without a Turn, one it refused while working, and one it refused outright', async () => {
    const { connection, sent, pi } = piOverChannel();
    const handled = connection.deliver('/rac-status');
    pi({ type: 'response', id: sent.at(-1)!.id, command: 'prompt', success: true, data: { disposition: 'handled' } });
    expect(await handled).toBe('handled');
    const busy = connection.deliver('Second');
    pi({ type: 'response', id: sent.at(-1)!.id, command: 'prompt', success: false, error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message." });
    expect(await busy).toBe('busy');
    const refused = connection.deliver('Third');
    pi({ type: 'response', id: sent.at(-1)!.id, command: 'prompt', success: false, error: 'No API key found for openai.' });
    expect(await refused).toBe('refused');
  });

  it('cancels by clearing the queue before aborting, and gives back the steers it cleared', async () => {
    const { connection, sent, pi } = piOverChannel();
    const cancelled = connection.cancel();
    expect(sent.at(-1)).toMatchObject({ type: 'clear_queue' });
    pi({ type: 'response', id: sent.at(-1)!.id, command: 'clear_queue', success: true, data: { steering: ['Never mind'], followUp: [] } });
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: 'abort' }));
    pi({ type: 'response', id: sent.at(-1)!.id, command: 'abort', success: true });
    expect(await cancelled).toEqual(['Never mind']);
  });

  it('lists the skills and prompt templates Pi loaded as `/` commands, but not the RAC extension\'s own', async () => {
    const { connection, sent, pi } = piOverChannel();
    const listed = connection.commands!();
    expect(sent.at(-1)).toMatchObject({ type: 'get_commands' });
    pi({ type: 'response', id: sent.at(-1)!.id, command: 'get_commands', success: true, data: { commands: [
      { name: 'skill:grilling', description: 'Grill the user\n  relentlessly.', source: 'skill' },
      { name: 'fix-tests', description: 'Fix failing tests', source: 'prompt' },
      { name: 'rac-console', description: 'Console access', source: 'extension' },
      { name: 'no description', source: 'prompt' },
      { name: 'bare', source: 'prompt' }
    ] } });
    expect(await listed).toEqual([
      { name: '/bare' },
      { name: '/fix-tests', description: 'Fix failing tests' },
      { name: '/skill:grilling', description: 'Grill the user relentlessly.' }
    ]);
  });

  it('lists no commands when Pi refuses the request', async () => {
    const { connection, sent, pi } = piOverChannel();
    const listed = connection.commands!();
    pi({ type: 'response', id: sent.at(-1)!.id, command: 'get_commands', success: false, error: 'nope' });
    expect(await listed).toEqual([]);
  });

  it('closes a dialog once the tool call it names has ended, as a replayed dialog answered before a restart has', () => {
    const { pi, questions, closed } = piOverChannel();
    pi({ type: 'agent_start' });
    pi({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'ask_user', args: { question: 'Which colour?' } });
    pi({ type: 'extension_ui_request', id: 'q1', method: 'select', title: JSON.stringify({ rac: 'dialog', toolCallId: 'call_1', text: 'Which colour?' }), options: ['red', 'blue'] });
    expect(questions()).toHaveLength(1);
    pi({ type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'ask_user', result: { content: [{ type: 'text', text: 'blue' }] }, isError: false });
    expect(closed()).toEqual(['q1']);
  });

  it('gives each request an id no other client used, so a response replayed from before a restart answers nothing', async () => {
    const first = piOverChannel();
    const second = piOverChannel();
    void first.connection.models();
    let answered = false;
    void second.connection.models().then(() => { answered = true; });
    // the earlier client's response, replayed to the later one
    second.pi({ type: 'response', id: first.sent[0]!.id, command: 'get_available_models', success: true, data: { models: [] } });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(answered).toBe(false);
  });

  // confirm the session before reading its stats on reattach
  it('reattached, reads the Conversation, its history and usage afresh, without waiting for a launch report', async () => {
    const { sent, events, pi } = piOverChannel({ dropped: 0 });
    expect(sent.map(record => record.type)).toEqual(expect.arrayContaining(['get_state', 'get_messages']));
    const state = sent.find(record => record.type === 'get_state')!;
    pi({ type: 'response', id: state.id, command: 'get_state', success: true, data: { sessionId: 'retained' } });
    await vi.waitFor(() => expect(sent.some(record => record.type === 'get_session_stats')).toBe(true));
    // the replay holds the rest of the Turn in flight, which settles as it would have
    pi({ type: 'agent_start' });
    pi({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop' } });
    pi({ type: 'agent_settled', aborted: false });
    expect(events.filter(event => event.type === 'turn')).toEqual([{ type: 'turn', turn: { type: 'started' } }, { type: 'turn', turn: { type: 'settled', message: 'Done' }, previewAnswer: 'Done' }]);
    expect(events.some(event => event.type === 'report')).toBe(false);
  });

  // session controls only settle after the replacement selection is visible
  it.each(['new_session', 'switch_session'] as const)('clears stale usage after %s is accepted and retries failed selection readback', async command => {
    const { connection, sent, events, pi } = piOverChannel({ dropped: 0 });
    const reference = '/work/saved.jsonl';
    // answer only the current request for the given command
    const reply = (type: string, data?: object) => {
      const request = sent.findLast(record => record.type === type)!;
      pi({ type: 'response', id: request.id, command: type, success: data !== undefined, data });
    };
    // inspect usage at the adapter boundary
    const usage = () => events.filter(event => event.type === 'usage').map(event => event.usage);
    // run the selected session control in both the refusal and acceptance cases
    const change = () => command === 'new_session' ? connection.newConversation() : connection.switchConversation!(reference);
    reply('get_state', { sessionId: 'old' });
    await vi.waitFor(() => expect(sent.some(record => record.type === 'get_session_stats')).toBe(true));
    reply('get_session_stats', { sessionId: 'old', cost: 1, contextUsage: { tokens: 80_000, percent: 80 } });
    await vi.waitFor(() => expect(usage()).toEqual([{ cost: 1, contextTokens: 80_000, contextPercent: 80 }]));

    const cancelled = change();
    reply(command, { cancelled: true });
    expect(await cancelled).toBe(false);
    expect(usage()).toEqual([{ cost: 1, contextTokens: 80_000, contextPercent: 80 }]);

    pi({ type: 'message_end', message: { role: 'assistant' } });
    const stale = sent.findLast(record => record.type === 'get_session_stats')!;
    const changed = change();
    reply(command, { cancelled: false });
    // Pi reads the saved model before refreshing its selected conversation
    if (command === 'switch_session') {
      await vi.waitFor(() => expect(sent.some(record => record.type === 'get_entries')).toBe(true));
      reply('get_entries', { entries: [] });
    }
    await vi.waitFor(() => expect(sent.filter(record => record.type === 'get_state')).toHaveLength(2));
    expect(usage().at(-1)).toEqual({ cost: 0 });
    reply('get_state');
    await vi.waitFor(() => expect(sent.filter(record => record.type === 'get_state')).toHaveLength(3));
    reply('get_state', { sessionId: 'new', sessionFile: reference });
    expect(await changed).toBe(true);
    pi({ type: 'response', id: stale.id, command: stale.type, success: true, data: { cost: 2, contextUsage: { tokens: 90_000, percent: 90 } } });
    await Promise.resolve();
    expect(usage().at(-1)).toEqual({ cost: 0 });
    expect(events.filter(event => event.type === 'conversation').at(-1)).toEqual({ type: 'conversation', id: 'new' });
    reply('get_session_stats', { sessionId: 'new', cost: 0.01, contextUsage: { tokens: 1_000, percent: 1 } });
    await vi.waitFor(() => expect(usage().at(-1)).toEqual({ cost: 0.01, contextTokens: 1_000, contextPercent: 1 }));
  });

  // a lost response and a previous-session readback cannot confirm a reset
  it.each(['new_session', 'switch_session'] as const)('holds session controls after unconfirmed %s until a read-only recovery', async type => {
    vi.useFakeTimers();
    const { connection, sent, events, pi } = piOverChannel({ dropped: 0 });
    const reference = '/work/saved.jsonl';
    const state = sent.find(record => record.type === 'get_state')!;
    pi({ type: 'response', id: state.id, command: state.type, success: true, data: { sessionId: 'old' } });
    await vi.advanceTimersByTimeAsync(0);
    const changed = type === 'new_session' ? connection.newConversation() : connection.switchConversation!(reference);
    const command = sent.at(-1)!;
    pi({ type: 'response', id: command.id, command: command.type, success: true, data: { cancelled: false } });
    await vi.advanceTimersByTimeAsync(0);
    // switching reads the saved model before requesting selection readback
    if (type === 'switch_session') {
      const entries = sent.at(-1)!;
      pi({ type: 'response', id: entries.id, command: entries.type, success: true, data: { entries: [] } });
      await vi.advanceTimersByTimeAsync(0);
    }
    const lost = sent.at(-1)!;
    expect(lost.type).toBe('get_state');
    await vi.advanceTimersToNextTimerAsync();
    const retried = sent.at(-1)!;
    expect(retried.type).toBe('get_state');
    expect(retried.id).not.toBe(lost.id);
    pi({ type: 'response', id: lost.id, command: lost.type, success: true, data: { sessionId: 'late' } });
    pi({ type: 'response', id: retried.id, command: retried.type, success: true, data: { sessionId: 'old' } });
    expect(await changed).toBe(false);
    expect(await connection.deliver('Hold while selection is unconfirmed')).toBe('busy');
    const beforeControls = sent.length;
    const heldRename = connection.renameConversation('Unconfirmed name');
    const heldCompact = connection.compact({});
    const heldModel = connection.setModel({ model: 'openai/gpt-test' });
    const heldSteer = connection.steer('Hold this too');
    expect(sent.slice(beforeControls)).toEqual([]);
    expect(sent.some(record => record.type === 'prompt')).toBe(false);
    expect(await heldRename).toBe(false);
    expect(await heldCompact).toEqual(expect.any(String));
    expect(await heldModel).toBe(false);
    expect(await heldSteer).toBe(false);
    expect(events.filter(event => event.type === 'conversation')).toEqual([{ type: 'conversation', id: 'old' }]);
    expect(events.filter(event => event.type === 'usage')).toEqual([{ type: 'usage', usage: { cost: 0 } }]);

    const catalog = connection.commands!();
    const recovery = sent.at(-1)!;
    expect(recovery.type).toBe('get_state');
    pi({ type: 'response', id: recovery.id, command: recovery.type, success: true, data: { sessionId: 'fresh', sessionFile: reference } });
    await vi.advanceTimersByTimeAsync(0);
    // let the recovered selection publish its transcript, usage, and catalog
    const recoveredReplies = { get_messages: { messages: [] }, get_session_stats: { sessionId: 'fresh', cost: 0.01, contextUsage: { percent: 3, tokens: 3_000 } }, get_commands: { commands: [] } };
    for (const [command, data] of Object.entries(recoveredReplies)) {
      const request = sent.findLast(record => record.type === command)!;
      pi({ type: 'response', id: request.id, command, success: true, data });
    }
    expect(await catalog).toEqual([]);
    expect(events.filter(event => event.type === 'conversation').at(-1)).toEqual({ type: 'conversation', id: 'fresh' });
    expect(events).toContainEqual({ type: 'history', conversationId: 'fresh', items: [] });
    expect(events).toContainEqual({ type: 'usage', usage: { cost: 0.01, contextPercent: 3, contextTokens: 3_000 } });

    const renamed = connection.renameConversation('Fresh name');
    const rename = sent.at(-1)!;
    expect(rename).toMatchObject({ type: 'set_session_name', name: 'Fresh name' });
    pi({ type: 'response', id: rename.id, command: rename.type, success: true });
    await vi.advanceTimersByTimeAsync(0);
    const renamedState = sent.at(-1)!;
    pi({ type: 'response', id: renamedState.id, command: renamedState.type, success: true, data: { sessionId: 'fresh', sessionName: 'Fresh name' } });
    expect(await renamed).toBe(true);

    const compacted = connection.compact({});
    const compact = sent.at(-1)!;
    expect(compact).toMatchObject({ type: 'compact' });
    pi({ type: 'response', id: compact.id, command: compact.type, success: true });
    await vi.advanceTimersByTimeAsync(0);
    const stats = sent.at(-1)!;
    pi({ type: 'response', id: stats.id, command: stats.type, success: true, data: { sessionId: 'fresh', cost: 0.02 } });
    expect(await compacted).toBeUndefined();
  });

  it('marks a fresh Conversation history ready even when it is empty', async () => {
    const { sent, events, pi } = piOverChannel();
    pi({ type: 'extension_ui_request', id: 'report', method: 'setStatus', statusKey: piReportStatusKey, statusText: JSON.stringify({ loaded: true, nonce: 'nonce', version: '1.5.2', sandbox: { engaged: false } }) });
    const state = sent.find(record => record.type === 'get_state')!;
    const messages = sent.find(record => record.type === 'get_messages')!;
    pi({ type: 'response', id: messages.id, command: 'get_messages', success: true, data: { messages: [] } });
    pi({ type: 'response', id: state.id, command: 'get_state', success: true, data: { sessionId: 'fresh', model: { provider: 'openai', id: 'gpt-test', name: 'GPT test', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' } } });
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'history', conversationId: 'fresh', items: [] }));
    expect(events).toContainEqual({ type: 'model', current: { model: 'openai/gpt-test' }, native: expect.objectContaining({ id: 'openai/gpt-test', provider: 'openai', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' }) });
  });

  it('ignores startup history that resolves after a same-Conversation Turn starts', async () => {
    const { sent, events, pi } = piOverChannel();
    pi({ type: 'extension_ui_request', id: 'report', method: 'setStatus', statusKey: piReportStatusKey, statusText: JSON.stringify({ loaded: true, nonce: 'nonce', version: '1.5.2', sandbox: { engaged: false } }) });
    const state = sent.find(record => record.type === 'get_state')!;
    const stale = sent.find(record => record.type === 'get_messages')!;
    pi({ type: 'response', id: state.id, command: 'get_state', success: true, data: { sessionId: 'same', model: { provider: 'openai', id: 'gpt-test', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' } } });
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'conversation', id: 'same' }));
    pi({ type: 'agent_start' });
    pi({ type: 'message_end', message: { role: 'user', content: 'New prompt' } });
    pi({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'New question?' }], stopReason: 'stop' } });
    pi({ type: 'response', id: stale.id, command: 'get_messages', success: true, data: { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Stale question?' }], stopReason: 'stop' }] } });
    pi({ type: 'agent_settled', aborted: false });
    const refreshed = sent.filter(record => record.type === 'get_messages').at(-1)!;
    expect(refreshed.id).not.toBe(stale.id);
    pi({ type: 'response', id: refreshed.id, command: 'get_messages', success: true, data: { messages: [{ role: 'user', content: 'New prompt' }, { role: 'assistant', content: [{ type: 'text', text: 'New question?' }], stopReason: 'stop' }] } });
    await vi.waitFor(() => expect(events.filter(event => event.type === 'history')).toEqual([{ type: 'history', conversationId: 'same', previewAnswer: 'New question?', items: [{ id: 'h0', kind: 'message', role: 'user', text: 'New prompt' }, { id: 'h1', kind: 'message', role: 'assistant', text: 'New question?' }, { id: 'h2', kind: 'settled', outcome: 'done', cost: 0, toolCalls: 0 }] }]));
  });

  it('after an overflowed replay, settles a Turn whose start it missed', async () => {
    const { sent, events, pi } = piOverChannel({ dropped: 40 });
    pi({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop' } });
    pi({ type: 'agent_settled', aborted: false });
    expect(events.filter(event => event.type === 'turn')).toEqual([{ type: 'turn', turn: { type: 'settled', message: 'Done' }, previewAnswer: 'Done' }]);
    // Pi works on: the state it reports decides that the Agent is working, and a dialog it opened in the lines missed is unknown
    pi({ type: 'agent_start' });
    const { id } = sent.find(record => record.type === 'get_state')!;
    pi({ type: 'response', id, command: 'get_state', success: true, data: { sessionId: 's1', isStreaming: true } });
    expect(events.filter(event => event.type === 'turn').at(-1)).toEqual({ type: 'turn', turn: { type: 'started' } });
  });

  it('after an overflowed replay in the middle of a Turn, takes the Agent to be working when Pi says it is', async () => {
    const { sent, events, pi } = piOverChannel({ dropped: 40 });
    const stale = sent.find(record => record.type === 'get_messages')!;
    const { id } = sent.find(record => record.type === 'get_state')!;
    pi({ type: 'response', id, command: 'get_state', success: true, data: { sessionId: 's1', isStreaming: true } });
    await vi.waitFor(() => expect(events.filter(event => event.type === 'turn')).toEqual([{ type: 'turn', turn: { type: 'started' } }]));
    const fresh = sent.filter(record => record.type === 'get_messages').at(-1)!;
    expect(fresh.id).not.toBe(stale.id);
    pi({ type: 'response', id: fresh.id, command: 'get_messages', success: true, data: { messages: [
      { role: 'user', content: 'Earlier prompt' },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }], stopReason: 'stop' },
      { role: 'user', content: 'Active prompt' }
    ] } });
    await vi.waitFor(() => expect(events.filter(event => event.type === 'history')).toEqual([{ type: 'history', conversationId: 's1', previewAnswer: 'Earlier answer', activePrompt: true, items: [
      { id: 'h0', kind: 'message', role: 'user', text: 'Earlier prompt' },
      { id: 'h1', kind: 'message', role: 'assistant', text: 'Earlier answer' },
      { id: 'h2', kind: 'settled', outcome: 'done', cost: 0, toolCalls: 0 },
      { id: 'h3', kind: 'message', role: 'user', text: 'Active prompt' }
    ] }]));
    pi({ type: 'agent_settled', aborted: false });
    expect(events.filter(event => event.type === 'turn').at(-1)).toEqual({ type: 'turn', turn: { type: 'settled', message: '' } });
  });

  // standalone compaction has no active prompt whose prior answer is live output
  it('restores completed history behind a compaction-only reattach frontier', async () => {
    const { sent, events, pi } = piOverChannel({ dropped: 40 });
    const state = sent.find(record => record.type === 'get_state')!;
    const history = sent.find(record => record.type === 'get_messages')!;
    pi({ type: 'response', id: state.id, command: 'get_state', success: true, data: { sessionId: 's1', isStreaming: false, isCompacting: true } });
    await vi.waitFor(() => expect(events.filter(event => event.type === 'turn')).toEqual([{ type: 'turn', turn: { type: 'started' } }]));
    expect(sent.filter(record => record.type === 'get_messages')).toHaveLength(1);
    pi({ type: 'response', id: history.id, command: 'get_messages', success: true, data: { messages: [
      { role: 'user', content: 'Earlier prompt' },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }], stopReason: 'stop' }
    ] } });
    await vi.waitFor(() => expect(events.filter(event => event.type === 'history')).toEqual([{ type: 'history', conversationId: 's1', previewAnswer: 'Earlier answer', activePrompt: false, items: [
      { id: 'h0', kind: 'message', role: 'user', text: 'Earlier prompt' },
      { id: 'h1', kind: 'message', role: 'assistant', text: 'Earlier answer' },
      { id: 'h2', kind: 'settled', outcome: 'done', cost: 0, toolCalls: 0 }
    ] }]));
  });
});
