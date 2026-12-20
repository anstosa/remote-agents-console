import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { analyticsFact } from '../src/analytics/events.js';
import type { AnalyticsCorrelation, AnalyticsJournal, AnalyticsTransaction } from '../src/analytics/journal.js';
import { AnalyticsService } from '../src/analytics/service.js';
import type { AnalyticsSourceEvent } from '../src/analytics/sources.js';

const support = { agentId: 'system-agent-a', worktreeId: '/private/tree', kind: 'codex', conversationId: 'native-thread-a', transport: 'structured' } as const;
const origin = 1_800_000_000_000;

// use the real source reducer without enabling durable collection
function fixture() {
  const transactions: AnalyticsTransaction[] = [];
  const unavailable: number[] = [];
  const pairs = new Map<string, AnalyticsCorrelation>();
  const receipts = new Set<string>();
  const seen = new Set<string>();
  // project deterministic opaque test ids without exposing source strings
  const project = (domain: string, ...parts: string[]) => createHash('sha256').update(JSON.stringify([domain, ...parts])).digest('base64url');
  const journal = {
    available: true, project,
    // capture the bounded loss signal without retaining rejected metadata
    noteUnavailableObservation: (at: number) => { unavailable.push(at); },
    // expose only the same committed state available to the real writer
    openCorrelations: () => [...pairs.values()],
    // replay must consult committed source identities
    hasReceipt: (id: string) => receipts.has(id),
    // schema one facts also have deterministic ids
    hasFactReceipt: (id: string) => seen.has(id),
    // validate and apply the complete source transaction synchronously
    recordSource: async (_at: number, build: () => AnalyticsTransaction | undefined) => {
      const transaction = build();
      // a replay has no durable changes
      if (transaction === undefined) return true;
      // retain only schema-valid fact identities
      for (const fact of transaction.facts ?? []) seen.add(analyticsFact.parse(fact).id);
      // apply the exact open or close mutation
      for (const { key, value } of transaction.correlations ?? []) {
        // a missing value removes only its own pair
        if (value === undefined) pairs.delete(key);
        else pairs.set(key, value);
      }
      // close replay admission after committing its changes
      for (const receipt of transaction.receipts ?? []) receipts.add(receipt.id);
      transactions.push(transaction);
      return true;
    },
    close: async () => {}
  } as unknown as AnalyticsJournal;
  const service = new AnalyticsService(journal);
  // read each emitted fact exactly once from the captured transactions
  const facts = () => transactions.flatMap(transaction => transaction.facts ?? []);
  return { service, transactions, facts, project, unavailable };
}

// place native and wall timing in the same observed domain
function stamp(monotonic: number) {
  return { at: origin + Math.floor(monotonic), monotonic };
}

describe('analytics lifecycle joins', () => {
  // use request identity after a worktree agent replacement
  it('deduplicates an admission and measures queue delay after exact handover', () => {
    const f = fixture();
    const accepted: AnalyticsSourceEvent = { ...support, ...stamp(100), type: 'prompt-accepted', requestId: 'request-a', actor: 'human', queued: true };
    f.service.observe(accepted);
    f.service.observe({ ...accepted, ...stamp(120), agentId: 'replacement' });
    f.service.observe({ ...support, ...stamp(400), agentId: 'replacement', type: 'prompt-delivered', requestId: 'request-a', actor: 'human', turnId: 'turn-a' });
    expect(f.facts().filter(fact => fact.metric === 'prompts')).toHaveLength(1);
    expect(f.facts().filter(fact => fact.metric === 'queueMs')).toMatchObject([{ value: 300, agent: f.project('agent', 'replacement') }]);
    expect(JSON.stringify(f.transactions)).not.toContain('/private/tree');
  });

  // a first visible response before confirmation cannot be substituted with a later delta
  it('withholds pre-confirmation timing without poisoning supported work metrics', () => {
    const f = fixture();
    const turn = { ...support, requestId: 'request-a', turnId: 'turn-a' };
    f.service.observe({ ...turn, ...stamp(300), type: 'prompt-delivered', actor: 'human' });
    f.service.observe({ ...turn, ...stamp(100), type: 'turn-started' });
    f.service.observe({ ...turn, ...stamp(200), type: 'first-response' });
    f.service.observe({ ...turn, ...stamp(350), type: 'first-response' });
    f.service.observe({ ...turn, ...stamp(700.25), type: 'turn-settled', outcome: 'completed' });
    expect(f.facts().filter(fact => fact.metric === 'firstResponseMs')).toHaveLength(0);
    expect(f.facts().filter(fact => fact.metric === 'workingMs')).toMatchObject([{ value: 600.25, startedAt: origin + 100 }]);
    expect(f.facts().filter(fact => fact.metric === 'turnDurationMs')).toMatchObject([{ value: 600.25 }]);
    expect(f.transactions.flatMap(transaction => transaction.gaps ?? [])).toHaveLength(0);
  });

  // compare exact conversation identity independently of a live agent incarnation
  it('pairs only the latest settlement with a new human prompt on the same conversation', () => {
    const f = fixture();
    const turn = { ...support, requestId: 'request-a', turnId: 'turn-a' };
    f.service.observe({ ...turn, ...stamp(100), type: 'turn-settled', outcome: 'completed' });
    f.service.observe({ ...turn, ...stamp(200), turnId: 'turn-b', type: 'turn-settled', outcome: 'completed' });
    f.service.observe({ ...support, ...stamp(250), agentId: 'replacement', type: 'prompt-accepted', requestId: 'background', actor: 'automation' });
    f.service.observe({ ...support, ...stamp(300), agentId: 'replacement', conversationId: 'another', type: 'prompt-accepted', requestId: 'other', actor: 'human' });
    f.service.observe({ ...support, ...stamp(400), agentId: 'replacement', type: 'prompt-accepted', requestId: 'follow', actor: 'human' });
    f.service.observe({ ...support, ...stamp(500), agentId: 'replacement', type: 'prompt-accepted', requestId: 'follow-again', actor: 'human' });
    expect(f.facts().filter(fact => fact.metric === 'followUpMs')).toMatchObject([{ value: 200 }]);
  });

  // do not count both stages, but never drop tools observed only at completion
  it('counts complete-only, duplicate, and observed-start tools exactly once each', () => {
    const f = fixture();
    const tool = { ...support, requestId: 'request-a', turnId: 'turn-a', tool: 'mcp' } as const;
    f.service.observe({ ...tool, ...stamp(100), type: 'tool-started', toolId: 'both' });
    f.service.observe({ ...tool, ...stamp(150), type: 'tool-started', toolId: 'both' });
    f.service.observe({ ...tool, ...stamp(200), type: 'tool-ended', toolId: 'both', failed: true });
    f.service.observe({ ...tool, ...stamp(210), type: 'tool-ended', toolId: 'both', failed: true });
    f.service.observe({ ...tool, ...stamp(300), type: 'tool-ended', toolId: 'terminal-only', durationMs: 23, failed: false });
    f.service.observe({ ...tool, ...stamp(350), type: 'tool-started', toolId: 'terminal-only' });
    expect(f.facts().filter(fact => fact.metric === 'tools').map(fact => fact.at)).toEqual([origin + 100, origin + 300]);
    expect(f.facts().filter(fact => fact.metric === 'toolMs').map(fact => fact.value)).toEqual([100, 23]);
    expect(f.facts().filter(fact => fact.metric === 'failedTools').map(fact => fact.value)).toEqual([1, 0]);
    expect(JSON.stringify(f.transactions)).not.toContain('terminal-only');
  });

  // fallback disposition proves delivery without claiming a native tool or turn
  it('records request-scoped unavailability and never persists an arbitrary model', () => {
    const f = fixture();
    const delivery = { ...support, requestId: 'request-a', model: 'private arbitrary model text' };
    f.service.observe({ ...delivery, ...stamp(100), type: 'prompt-delivered', actor: 'human' });
    f.service.observe({ ...delivery, ...stamp(100), type: 'native-coverage-unavailable' });
    f.service.observe({ ...delivery, ...stamp(130), type: 'native-coverage-unavailable' });
    expect(f.facts()).toMatchObject([
      { metric: 'deliveredPrompts', value: 1, transport: 'structured' },
      { metric: 'nativeUnavailable', value: 1, transport: 'structured' }
    ]);
    expect(JSON.stringify(f.transactions)).not.toContain(delivery.model);
  });

  // a broken turn cannot complete a partial timing pair
  it('clears pending work and response timing after a source loss', () => {
    const f = fixture();
    const turn = { ...support, requestId: 'request-a', turnId: 'turn-a' };
    f.service.observe({ ...turn, ...stamp(100), type: 'prompt-delivered', actor: 'human' });
    f.service.observe({ ...turn, ...stamp(200), type: 'turn-started' });
    f.service.observe({ ...turn, ...stamp(300), type: 'turn-gap' });
    f.service.observe({ ...turn, ...stamp(400), type: 'first-response' });
    f.service.observe({ ...turn, ...stamp(500), type: 'turn-settled', outcome: 'completed' });
    expect(f.facts().filter(fact => fact.metric === 'firstResponseMs' || fact.metric === 'workingMs')).toHaveLength(0);
    expect(new Set(f.facts().filter(fact => fact.metric === 'timingUnavailable').map(fact => fact.family))).toEqual(new Set(['turn', 'delivery']));
    expect(f.facts().filter(fact => fact.metric === 'nativeUnavailable')).toHaveLength(0);
    expect(f.transactions.flatMap(transaction => transaction.gaps ?? [])).toHaveLength(0);
  });

  // use the same provider identifier without pretending another provider ships native telemetry
  it('partitions projected Conversation identities by provider and deduplicates a resumed Conversation', () => {
    const f = fixture();
    f.service.observe({ ...support, ...stamp(100), type: 'conversation-started' });
    f.service.observe({ ...support, ...stamp(150), agentId: 'new-owner', type: 'conversation-started' });
    f.service.observe({ ...support, ...stamp(175), agentId: 'omx-owner', kind: 'omx', type: 'conversation-started' });
    f.service.observe({ ...support, ...stamp(200), kind: 'pi', type: 'conversation-started' });
    expect(f.facts().filter(fact => fact.metric === 'conversationsStarted').map(fact => fact.conversation)).toEqual([
      f.project('conversation', 'codex', support.conversationId),
      f.project('conversation', 'pi', support.conversationId)
    ]);
  });

  // an ordinary accepted reply and terminal dismiss have different timing semantics
  it('retires pending questions on accepted dismissal and unknown closure without fabricating an answer', () => {
    const f = fixture();
    const question = { ...support, questionId: 'question', questionGeneration: 'first' };
    f.service.observe({ ...question, ...stamp(100), type: 'question-opened' });
    f.service.observe({ ...question, ...stamp(200), type: 'question-dismissed' });
    f.service.observe({ ...question, ...stamp(250), questionGeneration: 'second', type: 'question-opened' });
    f.service.observe({ ...question, ...stamp(300), questionGeneration: 'second', type: 'question-closed' });
    expect(f.facts().map(fact => [fact.metric, fact.family])).toEqual([
      ['openedQuestions', undefined], ['dismissedQuestions', undefined], ['openedQuestions', undefined], ['timingUnavailable', 'question']
    ]);
    expect(f.transactions.flatMap(transaction => transaction.correlations ?? []).filter(mutation => mutation.value === undefined)).toHaveLength(2);
  });

  // invalid wire metadata never reaches the deferred transaction queue
  it('rejects oversized identities and nonfinite clocks as bounded source loss', () => {
    const f = fixture();
    f.service.observe({ ...support, ...stamp(100), type: 'prompt-delivered', requestId: 'x'.repeat(4_097), actor: 'human' });
    f.service.observe({ ...support, ...stamp(200), monotonic: Infinity, type: 'prompt-delivered', requestId: 'clock', actor: 'human' });
    expect(f.unavailable).toEqual([origin + 100, origin + 200]);
    expect(f.transactions).toEqual([]);
  });
});
