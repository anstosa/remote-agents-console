import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promptLabels, senderOf, type PromptSender, type StablePromptIdentity } from '../prompts/queue.js';
import { writePrivate } from '../settings/files.js';

export type NativePromptOutcome = 'completed' | 'failed' | 'interrupted';
export type PromptHistoryEntry = { id: string; text: string; createdAt: string; answer?: string; answeredAt?: string; operationKey?: string; davoRequestId?: string; promptId?: string; exactTerminal?: true; nativeOutcome?: NativePromptOutcome; structuredOwner?: string; selectionStamp?: string | null; guarded?: 'reserved' | 'delivered'; operationExpiresAt?: string } & PromptSender;
type StoredPromptHistoryEntry = Omit<PromptHistoryEntry, 'selectionStamp'> & { selectionStamp?: unknown };
type StoredHistory = Record<string, PromptHistoryEntry[]>;

const maxScopes = 500;
const maxEntriesPerScope = 2_000;
const listedEntriesPerScope = 50;
const maxTotalTextLength = 10_000_000;
const maxAnswerLength = 64_000;
const validScope = (value: string) => value.length > 0 && value.length <= 4096 && !value.includes("\0");
const validText = (value: string) => value.trim().length > 0 && value.length <= 64_000 && !value.includes('\0');
const validCorrelation = (value: string) => value.length > 0 && value.length <= 256 && !value.includes('\0');
// accept only the finite deadline of an exact managed operation
const validDeadline = (value: unknown): value is string => typeof value === 'string' && value.length <= 32 && Number.isFinite(Date.parse(value));
// validate an ordinary receipt independently from stable Davo correlation
const validPromptId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{12,64}$/u.test(value);
// validate the opaque provider selection receipt before storing or recovering it
const validSelectionStamp = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
// validate persisted history entries
const validEntry = (value: unknown): value is StoredPromptHistoryEntry => {
  // require the base prompt fields
  if (value === null || typeof value !== 'object') return false;
  const entry = value as { id?: unknown; text?: unknown; createdAt?: unknown; answer?: unknown; answeredAt?: unknown; from?: unknown; label?: unknown; operationKey?: unknown; davoRequestId?: unknown; promptId?: unknown; exactTerminal?: unknown; nativeOutcome?: unknown; structuredOwner?: unknown; guarded?: unknown; operationExpiresAt?: unknown };
  const validAnswer = entry.answer === undefined && entry.answeredAt === undefined
    || typeof entry.answer === 'string'
      && validText(entry.answer)
      && typeof entry.answeredAt === 'string'
      && Number.isFinite(Date.parse(entry.answeredAt));
  const correlated = typeof entry.operationKey === 'string' && validCorrelation(entry.operationKey) && typeof entry.davoRequestId === 'string' && validCorrelation(entry.davoRequestId) && entry.label === 'davo';
  const uncorrelated = entry.operationKey === undefined && entry.davoRequestId === undefined;
  return typeof entry.id === 'string'
    && /^[A-Za-z0-9_-]{12,64}$/u.test(entry.id)
    && typeof entry.text === 'string'
    && validText(entry.text)
    && typeof entry.createdAt === 'string'
    && Number.isFinite(Date.parse(entry.createdAt))
    && (entry.from === undefined || typeof entry.from === 'string' && validScope(entry.from))
    && (entry.label === undefined || (promptLabels as readonly unknown[]).includes(entry.label))
    && (entry.promptId === undefined || validPromptId(entry.promptId))
    && (entry.exactTerminal === undefined || entry.exactTerminal === true && validPromptId(entry.promptId))
    && (entry.guarded === undefined || entry.exactTerminal === true && (entry.guarded === 'delivered'
      || entry.guarded === 'reserved' && entry.nativeOutcome === undefined && entry.answer === undefined))
    && (entry.operationExpiresAt === undefined || entry.exactTerminal === true && correlated && validDeadline(entry.operationExpiresAt))
    && (entry.structuredOwner === undefined || typeof entry.structuredOwner === 'string' && validScope(entry.structuredOwner) && validPromptId(entry.promptId) && typeof entry.from === 'string')
    && (entry.nativeOutcome === undefined || entry.exactTerminal === true && (entry.nativeOutcome === 'completed'
      || (entry.nativeOutcome === 'failed' || entry.nativeOutcome === 'interrupted') && entry.answer === undefined))
    && (correlated || uncorrelated)
    && validAnswer;
};
// count all persisted history text
const totalTextLength = (stored: StoredHistory) => Object.values(stored).flat().reduce((total, entry) => total + entry.text.length + (entry.answer?.length ?? 0), 0);

// keep native recovery receipts through confirmed owner acknowledgment
const pinned = (entry: PromptHistoryEntry): boolean => entry.guarded !== undefined || entry.exactTerminal === true && entry.nativeOutcome === undefined;

export class PromptHistoryService {
  private mutation = Promise.resolve();

  constructor(private readonly file = process.env.RAC_PROMPT_HISTORY_FILE ?? '.data/prompt-history.json') {}

  // expose protection metadata only for internal recovery reads
  async list(scope: string, withRecovery = false): Promise<PromptHistoryEntry[] | undefined> {
    if (!validScope(scope)) return undefined;
    await this.mutation;
    const entries = ((await this.read())[scope] ?? []).filter(entry => entry.guarded !== 'reserved').slice(0, listedEntriesPerScope);
    return withRecovery ? entries : entries.map(({ exactTerminal: _exactTerminal, nativeOutcome: _nativeOutcome, structuredOwner: _structuredOwner,
      selectionStamp: _selectionStamp, guarded: _guarded, operationExpiresAt: _operationExpiresAt, ...entry }) => entry);
  }

  // allow settled presentation history while preserving unresolved delivery ownership
  async proveSettled(scope: string): Promise<(() => boolean) | undefined> {
    // reject an invalid scope before reading its owner
    if (!validScope(scope)) return undefined;
    const boundary = this.mutation;
    await boundary;
    const stored = await this.read();
    // read the complete history and reject any intervening mutation
    if (stored[scope]?.some(entry => pinned(entry) || entry.nativeOutcome === undefined && entry.answer === undefined) || this.mutation !== boundary) return undefined;
    return () => this.mutation === boundary;
  }

  // keep the submission receipt separate from the answer's history entry id
  async record(scope: string, text: string, sender: PromptSender = {}, identity?: StablePromptIdentity, promptId?: string, exactTerminal?: true,
    structuredOwner?: string, selectionStamp?: string, reserve = false, operationExpiresAt?: string): Promise<PromptHistoryEntry | undefined> {
    // reject malformed receipt ids before writing history
    if (promptId !== undefined && !validPromptId(promptId) || exactTerminal === true && promptId === undefined) return undefined;
    // retain an original owner only for a real dispatch receipt
    if (structuredOwner !== undefined && (!validScope(structuredOwner) || promptId === undefined || sender.from === undefined)) return undefined;
    // only an ordinary delegated delivery can carry a selection receipt
    if (selectionStamp !== undefined && (!validSelectionStamp(selectionStamp) || exactTerminal === true || promptId === undefined || sender.from === undefined)) return undefined;
    // validate optional stable correlation as one complete tuple
    if (!validScope(scope) || !validText(text) || identity !== undefined && (!/^[A-Za-z0-9_-]{12,64}$/u.test(identity.id) || !validCorrelation(identity.operationKey) || !validCorrelation(identity.davoRequestId) || sender.label !== 'davo')) return undefined;
    // retain only the original deadline validated by guarded preflight
    if (operationExpiresAt !== undefined && (exactTerminal !== true || identity === undefined || !validDeadline(operationExpiresAt))) return undefined;
    return await this.mutate(stored => {
      // retries share one exact stable history id even for ordinary operator input
      if (exactTerminal === true) {
        const matches = Object.entries(stored).flatMap(([owner, entries]) => entries.filter(entry => entry.promptId === promptId).map(entry => ({ owner, entry })));
        if (matches.length > 0) {
          const [{ owner, entry }] = matches as [{ owner: string; entry: PromptHistoryEntry }];
          // refuse ambiguous or different content and provenance
          if (matches.length !== 1 || owner !== scope || entry.exactTerminal !== true || entry.text !== text
            || entry.from !== sender.from || entry.label !== sender.label || entry.operationKey !== identity?.operationKey
            || entry.davoRequestId !== identity?.davoRequestId || entry.structuredOwner !== structuredOwner || entry.operationExpiresAt !== operationExpiresAt) return undefined;
          // only an unused reservation may precede native I/O
          if (reserve) return entry.guarded === 'reserved' ? entry : undefined;
          // keep the original id when the exact accepted echo arrives
          if (entry.guarded === 'reserved') entry.guarded = 'delivered';
          return entry;
        }
      }
      // return only one exact prior stable record
      if (identity !== undefined) {
        const existing = Object.entries(stored).flatMap(([candidateScope, entries]) => entries.map(entry => ({ candidateScope, entry }))).find(candidate => candidate.entry.id === identity.id || candidate.entry.operationKey === identity.operationKey);
        if (existing !== undefined) return existing.candidateScope === scope
          && existing.entry.id === identity.id
          && existing.entry.operationKey === identity.operationKey
          && existing.entry.davoRequestId === identity.davoRequestId
          && existing.entry.text === text
          && existing.entry.label === 'davo'
          ? existing.entry
          : undefined;
      }
      const entry: PromptHistoryEntry = { id: identity?.id ?? randomBytes(18).toString('base64url'), text, createdAt: new Date().toISOString(), ...senderOf(sender), ...(identity === undefined ? {} : { operationKey: identity.operationKey, davoRequestId: identity.davoRequestId }), ...(promptId === undefined ? {} : { promptId }), ...(exactTerminal === true ? { exactTerminal } : {}), ...(structuredOwner === undefined ? {} : { structuredOwner }), ...(selectionStamp === undefined ? {} : { selectionStamp }) };
      // preserve the future terminal receipt before native input can start
      if (exactTerminal === true) entry.guarded = reserve ? 'reserved' : 'delivered';
      if (operationExpiresAt !== undefined) entry.operationExpiresAt = operationExpiresAt;
      stored[scope] = [entry, ...(stored[scope] ?? [])];
      this.fit(stored);
      return stored[scope]?.includes(entry) ? entry : undefined;
    });
  }

  // abandon a history reservation only after the provider proves it never wrote input
  async releaseReserved(scope: string, promptId: string): Promise<void> {
    await this.mutate(stored => {
      const rows = stored[scope];
      // a delivered row cannot be retired by failed preflight
      if (rows === undefined) return;
      const kept = rows.filter(entry => entry.promptId !== promptId || entry.guarded !== 'reserved');
      // avoid empty scope placeholders
      if (kept.length === 0) delete stored[scope];
      else stored[scope] = kept;
    });
  }

  // unpin the exact history receipt after native outcome acknowledgment
  async releaseOwned(scope: string, entryId: string, promptId: string): Promise<void> {
    await this.mutate(stored => {
      const entry = stored[scope]?.find(candidate => candidate.id === entryId && candidate.promptId === promptId);
      // only a committed result may become presentation history
      if (entry?.guarded === 'delivered' && entry.nativeOutcome !== undefined) delete entry.guarded;
    });
  }

  // find one exact stable record beyond the 50-row presentation slice
  async findExact(scope: string, operationKey: string, promptId: string): Promise<PromptHistoryEntry | undefined> {
    // reject malformed exact lookup
    if (!validScope(scope) || !validCorrelation(operationKey) || !/^[A-Za-z0-9_-]{12,64}$/u.test(promptId)) return undefined;
    await this.mutation;
    const entry = (await this.read())[scope]?.find(candidate => candidate.guarded !== 'reserved' && candidate.operationKey === operationKey && candidate.id === promptId);
    return entry === undefined ? undefined : structuredClone(entry);
  }

  // read a dispatch's exact receipt without the presentation limit
  async findDispatchEntry(scope: string, entryId: string, promptId: string, confirmOutcome = false): Promise<PromptHistoryEntry | undefined> {
    // allow old receipts without an embedded prompt id, but never a different id
    if (!validScope(scope) || !validPromptId(entryId) || !validPromptId(promptId)) return undefined;
    await this.mutation;
    const entry = (await this.read())[scope]?.find(candidate => candidate.guarded !== 'reserved' && candidate.id === entryId && (candidate.promptId === undefined || candidate.promptId === promptId));
    // a guarded result can be visible after rename while its directory sync failed
    if (confirmOutcome && entry?.nativeOutcome !== undefined) return await this.recordOwnedTerminal(scope, entryId, promptId, entry.nativeOutcome, entry.answer);
    return entry === undefined ? undefined : structuredClone(entry);
  }

  // find one guarded row from the provider's exact pending prompt id across the full history
  async findOwnedEntry(scope: string, promptId: string): Promise<PromptHistoryEntry | undefined> {
    // reject incomplete native receipt identity
    if (!validScope(scope) || !validPromptId(promptId)) return undefined;
    await this.mutation;
    const entries = (await this.read())[scope]?.filter(candidate => candidate.guarded !== 'reserved' && candidate.exactTerminal === true && candidate.promptId === promptId);
    return entries?.length === 1 ? structuredClone(entries[0]!) : undefined;
  }

  // preserve pre-wire history identity when the console restarts after acceptance
  async findGuardedEntry(scope: string, promptId: string): Promise<PromptHistoryEntry | undefined> {
    await this.mutation;
    const entries = (await this.read())[scope]?.filter(entry => entry.promptId === promptId && entry.exactTerminal === true);
    return entries?.length === 1 ? structuredClone(entries[0]!) : undefined;
  }

  // find a committed result awaiting final retention cleanup beyond the displayed page
  async unreleasedTerminal(scope: string): Promise<PromptHistoryEntry | undefined> {
    await this.mutation;
    return (await this.read())[scope]?.find(entry => entry.guarded === 'delivered' && entry.nativeOutcome !== undefined);
  }

  // durably record a provider-verified native result before acknowledging its owner
  async recordOwnedTerminal(scope: string, entryId: string, promptId: string, outcome: NativePromptOutcome, answer?: string): Promise<PromptHistoryEntry | undefined> {
    // only a successful terminal can carry answer text
    if (!validScope(scope) || !validPromptId(entryId) || !validPromptId(promptId) || !['completed', 'failed', 'interrupted'].includes(outcome)
      || answer !== undefined && (outcome !== 'completed' || !validText(answer))) return undefined;
    return await this.mutate(stored => {
      const entries = stored[scope];
      const index = entries?.findIndex(candidate => candidate.guarded !== 'reserved' && candidate.id === entryId && candidate.promptId === promptId && candidate.exactTerminal === true) ?? -1;
      // require the exact protected dispatch row
      if (entries === undefined || index < 0) return undefined;
      const entry = entries[index]!;
      // repeated acknowledgments must agree with the first durable result
      if (entry.nativeOutcome !== undefined) return entry.nativeOutcome === outcome && entry.answer === answer ? entry : undefined;
      // do not overwrite an already recorded incompatible response
      if (entry.answer !== undefined && entry.answer !== answer) return undefined;
      const completed = { ...entry, guarded: 'delivered' as const, nativeOutcome: outcome, ...(answer === undefined ? {} : { answer, answeredAt: new Date().toISOString() }) };
      entries[index] = completed;
      this.fit(stored);
      return completed;
    });
  }

  // attach the completed assistant answer
  async recordAnswer(scope: string, entryId: string, answer: string): Promise<PromptHistoryEntry | undefined> {
    // reject invalid updates
    if (!validScope(scope) || !/^[A-Za-z0-9_-]{12,64}$/u.test(entryId) || !validText(answer)) return undefined;
    return await this.mutate(stored => {
      const entries = stored[scope];
      const index = entries?.findIndex(entry => entry.id === entryId) ?? -1;
      // require the original prompt
      if (entries === undefined || index < 0 || entries[index]!.exactTerminal === true) return undefined;
      const completed = { ...entries[index]!, answer, answeredAt: new Date().toISOString() };
      entries[index] = completed;
      this.fit(stored);
      return stored[scope]?.includes(completed) ? completed : undefined;
    });
  }

  // make capacity for both current text and the largest possible guarded answer
  private fit(stored: StoredHistory): void {
    const scopes = Object.entries(stored);
    // keep oldest eligible history separate from protected receipts
    const oldestFirst = ([, left]: [string, PromptHistoryEntry[]], [, right]: [string, PromptHistoryEntry[]]): number =>
      Date.parse(left.at(-1)?.createdAt ?? '') - Date.parse(right.at(-1)?.createdAt ?? '');
    // evict only whole presentation scopes at the scope budget
    for (const [scope, entries] of scopes.filter(([, rows]) => rows.every(entry => !pinned(entry))).sort(oldestFirst)) {
      if (Object.keys(stored).length <= maxScopes) break;
      delete stored[scope];
    }
    // reject pins that cannot fit before writing any new receipt
    if (Object.keys(stored).length > maxScopes) throw new Error('protected history scope capacity reached');
    let budget = 0;
    const candidates: { scope: string; entries: PromptHistoryEntry[] }[] = [];
    // keep protected entries within the existing per-scope bound
    for (const [scope, entries] of Object.entries(stored)) {
      const protectedCount = entries.filter(pinned).length;
      // no presentation row may evict an exact receipt
      if (protectedCount > maxEntriesPerScope) throw new Error('protected history entry capacity reached');
      let remaining = maxEntriesPerScope - protectedCount;
      const kept = entries.filter(entry => pinned(entry) || remaining-- > 0);
      stored[scope] = kept;
      // count future answer space only for receipts admitted under this budget
      for (const entry of kept) {
        budget += entry.text.length + (entry.guarded !== undefined && entry.nativeOutcome === undefined ? maxAnswerLength : entry.answer?.length ?? 0);
      }
      candidates.push({ scope, entries: kept.filter(entry => !pinned(entry)) });
    }
    // preserve each scope's established ordering while evicting its oldest presentation row
    while (budget > maxTotalTextLength) {
      const oldest = candidates.filter(row => row.entries.length > 0)
        .sort((left, right) => Date.parse(left.entries.at(-1)!.createdAt) - Date.parse(right.entries.at(-1)!.createdAt))[0];
      // insufficient budget cannot be resolved by dropping protected receipts
      if (oldest === undefined) throw new Error('protected history text capacity reached');
      const { scope } = oldest;
      const entry = oldest.entries.pop()!;
      const entries = stored[scope]!;
      entries.splice(entries.indexOf(entry), 1);
      budget -= entry.text.length + (entry.answer?.length ?? 0);
      if (entries.length === 0) delete stored[scope];
    }
  }

  // select history rows before handing the queue to a replacement
  async handoverIds(scope: string): Promise<string[]> {
    await this.mutation;
    return ((await this.read())[scope] ?? []).map(entry => entry.id);
  }

  // hand one scope's history to another, behind its newer entries
  async moveScope(from: string, to: string, ids?: readonly string[]): Promise<void> {
    if (!validScope(from) || !validScope(to) || from === to) return;
    await this.mutate(stored => {
      const moving = stored[from];
      if (moving === undefined) return;
      const selected = ids === undefined ? moving : moving.filter(row => ids.includes(row.id));
      stored[to] = [...stored[to] ?? [], ...selected];
      const remaining = moving.filter(row => !selected.includes(row));
      // retain only rows outside this exact transfer
      if (remaining.length === 0) delete stored[from];
      else stored[from] = remaining;
      this.fit(stored);
    });
  }

  async scopes(): Promise<string[]> {
    await this.mutation;
    return Object.keys(await this.read());
  }

  // drop every recorded prompt for one scope — a departed Agent's history goes with it
  async clearScope(scope: string): Promise<void> {
    if (!validScope(scope)) return;
    await this.mutate(stored => {
      const retained = (stored[scope] ?? []).filter(pinned);
      // housekeeping cannot discard unresolved native evidence
      if (retained.length === 0) delete stored[scope];
      else stored[scope] = retained;
    });
  }

  private async mutate<T>(change: (stored: StoredHistory) => T | Promise<T>): Promise<T> {
    const operation = this.mutation.then(async () => {
      const stored = await this.read();
      const result = await change(stored);
      await this.write(stored);
      return result;
    });
    this.mutation = operation.then(() => undefined, () => undefined);
    return await operation;
  }

  private async read(): Promise<StoredHistory> {
    let serialized: string;
    try { serialized = await readFile(this.file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    const raw = JSON.parse(serialized) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid prompt history file');
    const stored: StoredHistory = {};
    for (const [scope, entries] of Object.entries(raw)) {
      if (!validScope(scope) || !Array.isArray(entries) || entries.length > maxEntriesPerScope || entries.some(entry => !validEntry(entry))) throw new Error('invalid prompt history file');
      // unusable selection evidence must never become an unstamped legacy row
      stored[scope] = entries.map(({ selectionStamp, ...entry }) => ({ ...entry,
        ...(selectionStamp === undefined ? {} : { selectionStamp: validSelectionStamp(selectionStamp) && validPromptId(entry.promptId) && entry.from !== undefined ? selectionStamp : null }) }));
    }
    if (Object.keys(stored).length > maxScopes || totalTextLength(stored) > maxTotalTextLength) throw new Error('prompt history file exceeds storage limits');
    return stored;
  }

  // commit the history receipt before a guarded native delivery can leave the queue
  private async write(value: StoredHistory): Promise<void> { await writePrivate(this.file, JSON.stringify(value)); }
}
