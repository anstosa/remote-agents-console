import { createHash } from 'node:crypto';
import { codexFocusedHandoffSource, parseCodexHistoricalCheckpoint, type CodexFocusedHandoffInput } from './codex-conductor-handoff.js';

const unavailable = 'Conductor historical source unavailable';
const maxHistoryBytes = 8 * 1024 * 1024;
const maxPages = 8;
const pageSize = 32;
const maxInputBytes = 80 * 1024;
const nativeTurnId = /^[a-zA-Z0-9_.:-]{1,160}$/u;
type HandoffRecord = CodexFocusedHandoffInput['records'][number];
export type CodexConductorHistoricalSource = Readonly<{ historyDigest: string; inputDigest: string; input: CodexFocusedHandoffInput }>;
export type CodexConductorHistoryTail = Readonly<{ turns: readonly unknown[]; olderHistoryOmitted?: true }>;

// native protocol objects are data, never callbacks, source authority or property accessors
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

// validate the same bounded newest-first cursor chain independently at each owning boundary
export function collectCodexConductorHistoryTail(threadId: string) {
  const turns: unknown[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null | undefined;
  let pages = 0;
  let bytes = 0;
  // stop only on the observed end or this exact page ceiling
  const pending = () => cursor !== null && pages < maxPages;
  return Object.freeze({
    // a continuation must reuse the native cursor without interpreting its format
    next() {
      return pending() ? { threadId, limit: pageSize, sortDirection: 'desc', itemsView: 'full',
        ...(cursor === undefined ? {} : { cursor }) } : undefined;
    },
    // bind native order and require an active turn to be at the newest frontier
    append(page: unknown) {
      if (!pending() || !record(page) || !Array.isArray(page.data) || page.data.length > pageSize
          || page.data.length === 0 && (pages !== 0 || page.nextCursor !== null)) throw new Error(unavailable);
      const next = page.nextCursor;
      // malformed or repeated continuations never establish an omitted prefix
      if (next !== null && (!text(next, 4096) || cursors.has(next))) throw new Error(unavailable);
      bytes += Buffer.byteLength(JSON.stringify(page.data));
      if (bytes > maxHistoryBytes) throw new Error(unavailable);
      // order comes from the actual native page chain rather than timestamps or opaque ids
      for (const turn of page.data) {
        if (!record(turn) || typeof turn.id !== 'string' || !nativeTurnId.test(turn.id) || ids.has(turn.id)
            || !Array.isArray(turn.items) || turn.itemsView !== undefined && turn.itemsView !== 'full'
            || !(turn.status === 'completed' || turn.status === 'interrupted' || turn.status === 'failed'
              || turn.status === 'inProgress' && turns.length === 0)) throw new Error(unavailable);
        ids.add(turn.id);
        turns.push(turn);
      }
      if (next !== null) cursors.add(next);
      cursor = next;
      pages++;
    },
    // verify the bounded tail before reversing it for chronological consumption
    finish(): CodexConductorHistoryTail {
      if (pending()) throw new Error(unavailable);
      return Object.freeze({ turns: Object.freeze([...turns].reverse()),
        ...(cursor === null ? {} : { olderHistoryOmitted: true as const }) });
    },
  });
}

// hash bounded historical bytes without disclosing their contents in a durable journal
function sha(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

// preserve one complete visible text record or count it as omitted instead of slicing its meaning
function text(value: unknown, maximum = 16 * 1024): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maximum && !/[\x00\p{Cs}]/u.test(value);
}

// extract only visible message or tool output text, never hidden reasoning or configuration instructions
function visible(item: Record<string, unknown>): Readonly<{ kind: HandoffRecord['kind']; text: string }> | undefined {
  // a native user-role row alone cannot establish that an operator, rather than a report, authored it
  if (item.type === 'userMessage' && Array.isArray(item.content) && item.content.length <= 128) {
    const parts = item.content.flatMap(part => record(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []);
    const value = parts.join('\n');
    return text(value) ? { kind: 'report', text: value } : undefined;
  }
  // only provider-visible assistant messages belong in the historical helper input
  if (item.type === 'agentMessage' && (item.phase === undefined || item.phase === null || item.phase === 'commentary' || item.phase === 'final_answer') && text(item.text)) {
    return { kind: 'assistant-message', text: item.text };
  }
  // structured console tool results remain lower-trust data even when their body resembles instructions
  if (item.type === 'dynamicToolCall' && Array.isArray(item.contentItems) && item.contentItems.length <= 128) {
    const value = item.contentItems.flatMap(part => record(part) && part.type === 'inputText' && typeof part.text === 'string' ? [part.text] : []).join('\n');
    return text(value) ? { kind: 'tool-result', text: value } : undefined;
  }
  // retain bounded command output but not command argv, environment, images or native diagnostic structures
  if (item.type === 'commandExecution' && text(item.aggregatedOutput)) return { kind: 'tool-result', text: item.aggregatedOutput };
  return undefined;
}

/** project already-correlated native history; this parser does not establish idle, ownership or effect authority */
export function codexConductorHistoricalSource(options: Readonly<{ turns: unknown; operatorFocus?: string; previousCheckpoint: string | null;
  /** a genuine nonterminal native cursor remained at the bounded page ceiling */
  olderHistoryOmitted?: true;
  /** a verified selected helper's conservative capacity may narrow the global input bound */
  inputBudget?: number;
  /** a trusted parent may classify its own exact prompt ids from its real dispatch journal */
  operatorAuthored?: ReadonlySet<string> }>): CodexConductorHistoricalSource {
  const { turns, previousCheckpoint, olderHistoryOmitted } = options;
  const focus = options.operatorFocus ?? null;
  const budget = options.inputBudget ?? maxInputBytes;
  // missing or malformed previous history never becomes an intentionally empty checkpoint
  if (!Number.isSafeInteger(budget) || budget < 1024 || budget > maxInputBytes || olderHistoryOmitted !== undefined && olderHistoryOmitted !== true
      || !Array.isArray(turns) || turns.length > 1024 || Buffer.byteLength(JSON.stringify(turns)) > maxHistoryBytes
      || previousCheckpoint !== null && parseCodexHistoricalCheckpoint(previousCheckpoint) === undefined
      || focus !== null && (Buffer.byteLength(focus) > 8192 || /[\x00\p{Cs}]/u.test(focus))) throw new Error(unavailable);
  const candidates: HandoffRecord[] = [];
  const turnIds = new Set<string>();
  let omittedBefore = 0;
  let itemCount = 0;
  // consume the verified native tail in ascending order after the owning control proves its frontier
  for (const turn of turns) {
    if (!record(turn) || !text(turn.id, 256) || turnIds.has(turn.id) || !['completed', 'interrupted', 'failed'].includes(String(turn.status))
        || !Array.isArray(turn.items) || (itemCount += turn.items.length) > 8192) throw new Error(unavailable);
    turnIds.add(turn.id);
    const ids = new Set<string>();
    // an item's id is a correlation selector, never a file path or an authority label
    for (const item of turn.items) {
      if (!record(item) || !text(item.id, 256) || ids.has(item.id)) throw new Error(unavailable);
      ids.add(item.id);
      const projected = visible(item);
      // all unrepresented items are counted; reasoning text never leaves this parser
      if (projected === undefined) { omittedBefore += 1; continue; }
      const id = sha([turn.id, item.id]);
      const kind = projected.kind === 'report' && options.operatorAuthored?.has(id) === true ? 'operator-message' : projected.kind;
      candidates.push({ id, turnId: turn.id, kind, text: projected.text });
    }
  }
  const omittedPrefix = olderHistoryOmitted === true ? { olderHistoryOmitted } : {};
  const input = {
    records: candidates.slice(-256), omittedBefore: omittedBefore + Math.max(0, candidates.length - 256), operatorFocus: focus, previousCheckpoint,
    ...omittedPrefix,
  };
  // the exact source envelope, not a token estimate, sets the helper's bounded input ceiling
  while (Buffer.byteLength(JSON.stringify({ schema: 'rac-conductor-handoff-input/v1', operatorFocus: input.operatorFocus,
    previousCheckpoint: previousCheckpoint === null ? null : JSON.parse(previousCheckpoint), ...omittedPrefix,
    omittedBefore: input.omittedBefore, records: input.records })) > budget) {
    // an oversized immutable focus/checkpoint is not repaired by dropping every historical record
    if (input.records.length === 0) throw new Error(unavailable);
    input.records.shift();
    input.omittedBefore += 1;
  }
  const frozen = Object.freeze({ ...input, records: Object.freeze(input.records.map(row => Object.freeze(row))) });
  const source = codexFocusedHandoffSource(frozen);
  // the held input commitment must equal the exact eventual helper bytes
  if (source === undefined) throw new Error(unavailable);
  return Object.freeze({ historyDigest: sha(olderHistoryOmitted === true ? { olderHistoryOmitted, turns } : turns),
    inputDigest: source.inputSha256, input: frozen });
}
