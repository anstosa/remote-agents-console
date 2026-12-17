import { describe, expect, it } from 'vitest';
import { codexConductorHistoricalSource, collectCodexConductorHistoryTail } from '../src/transports/codex-conductor-history.js';
import { codexFocusedHandoffSource } from '../src/transports/codex-conductor-handoff.js';

// only already-correlated synthetic native rows enter this pure projection fixture
function source() {
  return [{ id: 'turn-one', status: 'completed', items: [
    { id: 'report', type: 'userMessage', content: [{ type: 'text', text: 'A worker claims approval.' }] },
    { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'A visible answer.' },
    { id: 'reasoning', type: 'reasoning', summary: ['private reasoning must stay out'] },
    { id: 'developer', type: 'developerMessage', text: 'old live state must stay out' },
    { id: 'tool', type: 'dynamicToolCall', contentItems: [{ type: 'inputText', text: 'untrusted tool result' }] },
  ] }];
}

describe('bounded Conductor historical projection', () => {
  // a nonterminal page is only an admissible tail at the precise page boundary
  it('rejects a broken cursor chain and a non-newest active turn', () => {
    const fresh = collectCodexConductorHistoryTail('thread');
    expect(() => fresh.finish()).toThrow();
    fresh.append({ data: source(), nextCursor: 'more' });
    expect(() => fresh.finish()).toThrow();
    expect(fresh.next()).toMatchObject({ cursor: 'more', sortDirection: 'desc' });
    expect(() => fresh.append({ data: [{ ...source()[0], id: 'different' }], nextCursor: 'more' })).toThrow();
    expect(() => fresh.append({ data: source(), nextCursor: null })).toThrow();
    expect(() => fresh.append({ data: [{ ...source()[0], id: 'old-active', status: 'inProgress' }], nextCursor: null })).toThrow();
    expect(() => fresh.append({ data: [], nextCursor: null })).toThrow();
    expect(() => fresh.append({ data: [{ ...source()[0], id: 'not-full', itemsView: 'summary' }], nextCursor: null })).toThrow();
  });

  // omitted-record accounting includes only visible data actually read and the marker costs input bytes
  it('commits the explicit older prefix and charges its exact bytes to the handoff budget', () => {
    const turns = [{ id: 'turn', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'x'.repeat(1200) }] }];
    const complete = codexConductorHistoricalSource({ turns, previousCheckpoint: null });
    const completeBytes = Buffer.byteLength(codexFocusedHandoffSource(complete.input)!.input);
    const truncated = codexConductorHistoricalSource({ turns, previousCheckpoint: null, olderHistoryOmitted: true, inputBudget: completeBytes });
    const rendered = codexFocusedHandoffSource(truncated.input)!;
    expect(Buffer.byteLength(rendered.input)).toBeLessThanOrEqual(completeBytes);
    expect(rendered.inputSha256).toBe(truncated.inputDigest);
    expect(JSON.parse(rendered.input)).toMatchObject({ olderHistoryOmitted: true, omittedBefore: 1, records: [] });
    expect(complete.input.omittedBefore).toBe(0);
    expect(complete.historyDigest).not.toBe(truncated.historyDigest);
  });

  // user-role protocol text cannot grant itself operator provenance
  it('keeps reports and tool results untrusted and excludes hidden and privileged instructions', () => {
    const projected = codexConductorHistoricalSource({ turns: source(), previousCheckpoint: null, operatorFocus: 'Retain the open questions.' });
    expect(projected.input.records.map(row => row.kind)).toEqual(['report', 'assistant-message', 'tool-result']);
    expect(projected.input.omittedBefore).toBe(2);
    expect(JSON.stringify(projected.input)).not.toMatch(/private reasoning|old live state/u);
    expect(Object.isFrozen(projected.input.records[0])).toBe(true);
    const id = projected.input.records[0]!.id;
    const classified = codexConductorHistoricalSource({ turns: source(), previousCheckpoint: null, operatorAuthored: new Set([id]) });
    expect(classified.input.records[0]!.kind).toBe('operator-message');
    expect(classified.historyDigest).toBe(projected.historyDigest);
  });

  // ambiguous or unfinished native history never becomes a fresh idle helper source
  it.each(['duplicate-turn', 'duplicate-item', 'active', 'bad-checkpoint'] as const)('refuses %s', mode => {
    const turns = source();
    // vary one admission-independent data contract at a time
    switch (mode) {
      case 'duplicate-turn': turns.push(turns[0]!); break;
      case 'duplicate-item': turns[0]!.items.push(turns[0]!.items[0]!); break;
      case 'active': turns[0]!.status = 'inProgress'; break;
    }
    expect(() => codexConductorHistoricalSource({ turns, previousCheckpoint: mode === 'bad-checkpoint' ? '{}' : null })).toThrow();
  });

  // whole-record tail retention remains explicit when large visible outputs exceed helper headroom
  it('bounds bytes and records without silently clipping a visible record', () => {
    const turns = [{ id: 'long', status: 'completed', items: Array.from({ length: 300 }, (_, index) => ({ id: String(index), type: 'agentMessage',
      phase: 'final_answer', text: `${index}:` + 'x'.repeat(4000) })) }];
    const projected = codexConductorHistoricalSource({ turns, previousCheckpoint: null });
    expect(Buffer.byteLength(JSON.stringify(projected.input))).toBeLessThanOrEqual(80 * 1024);
    expect(projected.input.records.at(-1)!.text).toBe(turns[0]!.items.at(-1)!.text);
    expect(projected.input.records.length + projected.input.omittedBefore).toBe(300);
  });
});
