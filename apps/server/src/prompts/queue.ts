import type { AnalyticsActor } from '../analytics/sources.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ResetBoundaryStore } from './reset-boundaries.js';
import { validCodexConductorBrowserPromptProof, type CodexConductorBrowserPromptOrigin } from '../transports/codex-conductor-prompt-provenance.js';
import { maxStoredAttachmentFootprintBytes, promptAttachmentBytes, promptAttachmentsStorageFootprint, validPrompt, type PromptAttachment } from './validation.js';

// where the queuing Agent ran, so its prompts can still become Notes after it is gone
export type QueuedPromptOrigin = { home: string; placeId?: string };
/** The console's own prompts to an Agent, each of which starts a Turn it did not ask for (ADR 0019). */
export const promptLabels = ['report', 'event', 'run', 'davo'] as const;
export type PromptLabel = typeof promptLabels[number];
/** Who sent a prompt, when not the operator: another Agent (`from`, its id), or the console (`label`). */
export type PromptSender = { from?: string; label?: PromptLabel };
export type StablePromptIdentity = { id: string; operationKey: string; davoRequestId: string };
export type QueuedPrompt = { id: string; text: string; createdAt: string; attachments?: PromptAttachment[]; origin?: QueuedPromptOrigin; operationKey?: string; davoRequestId?: string; operatorAction?: 'clear'; browserProof?: string; analyticsActor?: AnalyticsActor } & PromptSender;
// queued prompts and history belong to the Agent they were sent to, never to a sibling at its Worktree
export const promptScope = (agentId: string) => `agent:${agentId}`;
export type QueuedPromptSummary = { id: string; text: string; createdAt: string; attachments?: Array<{ name: string; size: number }>; operationKey?: string; davoRequestId?: string } & PromptSender;
export type StableQueueResult = { kind: 'inserted' | 'existing'; prompt: QueuedPromptSummary } | { kind: 'conflict' | 'capacity' | 'invalid' };
type StoredQueues = Record<string, QueuedPrompt[]>;

const maxScopes = 500;
const maxPromptsPerScope = 50;
const maxLabelledPerScope = 40;
const maxStoredTextLength = 10_000_000;
const maxStoredAttachmentBytes = 100 * 1024 * 1024;
const validScope = (value: string) => value.length > 0 && value.length <= 4096 && !value.includes('\0');
const validId = (value: string) => /^[A-Za-z0-9_-]{12,64}$/u.test(value);
const validCorrelation = (value: string) => value.length > 0 && value.length <= 256 && !value.includes('\0');
const validSender = ({ from, label }: { from?: unknown; label?: unknown }): boolean => (from === undefined || typeof from === 'string' && validScope(from)) && (label === undefined || (promptLabels as readonly unknown[]).includes(label));
// preserve only an explicit attachment-free operator reset through queue persistence
const validOperatorAction = (action: unknown, text: string, attachments: readonly unknown[], sender: { from?: unknown; label?: unknown }): boolean => action === undefined || action === 'clear' && text === '/clear' && attachments.length === 0 && sender.from === undefined && sender.label === undefined;
// the sender fields a prompt carries, and none it does not
export const senderOf = ({ from, label }: PromptSender): PromptSender => ({ ...(from === undefined ? {} : { from }), ...(label === undefined ? {} : { label }) });

// operator commands do not represent model prompts
export function isAnalyticsPrompt(text: string, attachments: readonly PromptAttachment[], operatorAction: QueuedPrompt['operatorAction']): boolean {
  return operatorAction === undefined && !(attachments.length === 0 && text.startsWith('!'));
}
const validOrigin = (value: unknown): value is QueuedPromptOrigin => {
  if (value === null || typeof value !== 'object') return false;
  const origin = value as { home?: unknown; placeId?: unknown };
  return typeof origin.home === 'string' && validScope(origin.home) && (origin.placeId === undefined || typeof origin.placeId === 'string' && validScope(origin.placeId));
};
// validate stored prompt routing before restoring durable entries
const parsePrompt = (value: unknown): QueuedPrompt | undefined => {
  if (value === null || typeof value !== 'object') return undefined;
  const prompt = value as { id?: unknown; text?: unknown; createdAt?: unknown; attachments?: unknown; origin?: unknown; from?: unknown; label?: unknown; operationKey?: unknown; davoRequestId?: unknown; operatorAction?: unknown; browserProof?: unknown; analyticsActor?: unknown };
  if (typeof prompt.id !== 'string' || !validId(prompt.id) || typeof prompt.text !== 'string' || typeof prompt.createdAt !== 'string' || !Number.isFinite(Date.parse(prompt.createdAt))) return undefined;
  const rawAttachments = prompt.attachments ?? [];
  if (!Array.isArray(rawAttachments)) return undefined;
  const attachments = rawAttachments.filter((attachment): attachment is PromptAttachment => attachment !== null && typeof attachment === 'object' && typeof (attachment as { name?: unknown }).name === 'string' && typeof (attachment as { data?: unknown }).data === 'string');
  const correlated = typeof prompt.operationKey === 'string' && validCorrelation(prompt.operationKey) && typeof prompt.davoRequestId === 'string' && validCorrelation(prompt.davoRequestId) && prompt.label === 'davo';
  const uncorrelated = prompt.operationKey === undefined && prompt.davoRequestId === undefined;
  // malformed reset metadata cannot turn persisted prose into a native action
  if (!validOperatorAction(prompt.operatorAction, prompt.text, attachments, prompt)) return undefined;
  if (attachments.length !== rawAttachments.length || !validPrompt(prompt.text, attachments) || prompt.origin !== undefined && !validOrigin(prompt.origin) || !validSender(prompt) || !correlated && !uncorrelated) return undefined;
  // browser provenance is private queue metadata; malformed proofs cannot block normal delivery
  const browserProof = attachments.length === 0 && uncorrelated && prompt.operatorAction === undefined && prompt.from === undefined
    && prompt.label === undefined && validCodexConductorBrowserPromptProof(prompt.browserProof) ? prompt.browserProof : undefined;
  const analyticsActor = prompt.analyticsActor === 'human' || prompt.analyticsActor === 'agent' || prompt.analyticsActor === 'automation' ? prompt.analyticsActor : undefined;
  return { id: prompt.id, text: prompt.text, createdAt: prompt.createdAt, ...(analyticsActor === undefined ? {} : { analyticsActor }), ...senderOf(prompt as PromptSender), ...(prompt.operatorAction === 'clear' ? { operatorAction: 'clear' as const } : {}),
    ...(browserProof === undefined ? {} : { browserProof }), ...(correlated ? { operationKey: prompt.operationKey as string, davoRequestId: prompt.davoRequestId as string } : {}), ...(attachments.length === 0 ? {} : { attachments }), ...(prompt.origin === undefined ? {} : { origin: { home: prompt.origin.home, ...(prompt.origin.placeId === undefined ? {} : { placeId: prompt.origin.placeId }) } }) };
};
const summarize = (prompt: QueuedPrompt): QueuedPromptSummary => ({ id: prompt.id, text: prompt.text, createdAt: prompt.createdAt, ...senderOf(prompt), ...(prompt.operationKey === undefined ? {} : { operationKey: prompt.operationKey }), ...(prompt.davoRequestId === undefined ? {} : { davoRequestId: prompt.davoRequestId }), ...(prompt.attachments === undefined ? {} : { attachments: prompt.attachments.map(attachment => ({ name: attachment.name, size: promptAttachmentBytes(attachment)! })) }) });
// compare the immutable durable prompt payload
const sameStablePrompt = (prompt: QueuedPrompt, scope: string, text: string, attachments: PromptAttachment[], origin: QueuedPromptOrigin | undefined, identity: StablePromptIdentity): boolean => prompt.id === identity.id
  && prompt.operationKey === identity.operationKey
  && prompt.davoRequestId === identity.davoRequestId
  && prompt.label === 'davo'
  && prompt.text === text
  && JSON.stringify(prompt.attachments ?? []) === JSON.stringify(attachments)
  && JSON.stringify(prompt.origin) === JSON.stringify(origin)
  && validScope(scope);
// sum every durable queue budget across all scopes
const totals = (stored: StoredQueues) => Object.values(stored).flat().reduce((value, prompt) => ({ text: value.text + prompt.text.length, attachments: value.attachments + (prompt.attachments ?? []).reduce((sum, attachment) => sum + (promptAttachmentBytes(attachment) ?? 0), 0), attachmentFootprint: value.attachmentFootprint + promptAttachmentsStorageFootprint(prompt.attachments ?? []) }), { text: 0, attachments: 0, attachmentFootprint: 0 });

export class QueuedPromptService {
  private mutation = Promise.resolve();
  private stored?: StoredQueues;
  readonly resets: ResetBoundaryStore;

  // bind prompt storage, its serialized attachment budget and reset storage
  constructor(private readonly file = process.env.RAC_QUEUED_PROMPTS_FILE ?? '.data/queued-prompts.json', private readonly attachmentFootprintLimit = maxStoredAttachmentFootprintBytes) {
    this.resets = new ResetBoundaryStore(`${file}.resets.json`);
  }

  async list(scope: string): Promise<QueuedPromptSummary[] | undefined> {
    if (!validScope(scope)) return undefined;
    await this.mutation;
    return ((await this.read())[scope] ?? []).map(summarize);
  }

  // validate complete prompt content once before queue persistence
  async enqueue(scope: string, text: string, attachments: PromptAttachment[] = [], origin?: QueuedPromptOrigin, sender: PromptSender = {}, operatorAction?: QueuedPrompt['operatorAction'],
    browserOrigin?: CodexConductorBrowserPromptOrigin, analyticsActor?: AnalyticsActor): Promise<QueuedPromptSummary | undefined> {
    // prompt validation includes every attachment safeguard
    if (!validScope(scope) || !validPrompt(text, attachments) || origin !== undefined && !validOrigin(origin) || !validSender(sender)) return undefined;
    // callers must use the exact operator reset payload
    if (!validOperatorAction(operatorAction, text, attachments, sender)) return undefined;
    return await this.mutate(stored => {
      if (stored[scope] === undefined && Object.keys(stored).length >= maxScopes) return undefined;
      const queue = stored[scope] ?? [];
      if (queue.length >= maxPromptsPerScope) return undefined;
      // the console's own prompts (held back by a budget) leave room for the operator's
      if (sender.label !== undefined && queue.filter(candidate => candidate.label !== undefined).length >= maxLabelledPerScope) return undefined;
      const prompt: QueuedPrompt = { id: randomBytes(18).toString('base64url'), text, createdAt: new Date().toISOString(), ...senderOf(sender), ...(analyticsActor === undefined || analyticsActor === 'unknown' ? {} : { analyticsActor }), ...(operatorAction === undefined ? {} : { operatorAction }), ...(attachments.length === 0 ? {} : { attachments }), ...(origin === undefined ? {} : { origin }) };
      // only an explicitly authorized plain browser input receives a commitment to this exact accepted row
      if (browserOrigin !== undefined && scope.startsWith('agent:') && origin?.placeId !== undefined && attachments.length === 0
          && operatorAction === undefined && sender.from === undefined && sender.label === undefined) {
        const proof = browserOrigin.sign({ agentId: scope.slice(6), placeId: origin.placeId, cwd: origin.home, promptId: prompt.id, text });
        if (validCodexConductorBrowserPromptProof(proof)) prompt.browserProof = proof;
      }
      queue.push(prompt);
      stored[scope] = queue;
      const size = totals(stored);
      // roll back any aggregate decoded or serialized storage overflow
      if (size.text > maxStoredTextLength || size.attachments > maxStoredAttachmentBytes || size.attachmentFootprint > this.attachmentFootprintLimit) {
        queue.pop();
        if (queue.length === 0) delete stored[scope];
        return undefined;
      }
      return summarize(prompt);
    });
  }

  // insert one caller-stable Davo prompt or return its exact prior row
  async putIfAbsent(scope: string, text: string, attachments: PromptAttachment[], origin: QueuedPromptOrigin, identity: StablePromptIdentity): Promise<StableQueueResult> {
    // require the complete stable correlation tuple
    if (!validScope(scope) || !validPrompt(text, attachments) || !validOrigin(origin) || !validId(identity.id) || !validCorrelation(identity.operationKey) || !validCorrelation(identity.davoRequestId)) return { kind: 'invalid' };
    return await this.mutate(stored => {
      const all = Object.entries(stored).flatMap(([candidateScope, prompts]) => prompts.map(prompt => ({ candidateScope, prompt })));
      const existing = all.find(candidate => candidate.prompt.id === identity.id || candidate.prompt.operationKey === identity.operationKey);
      // replay only the exact same scoped prompt bytes
      if (existing !== undefined) return existing.candidateScope === scope && sameStablePrompt(existing.prompt, scope, text, attachments, origin, identity)
        ? { kind: 'existing' as const, prompt: summarize(existing.prompt) }
        : { kind: 'conflict' as const };
      // preserve every existing scope and prompt at capacity
      if (stored[scope] === undefined && Object.keys(stored).length >= maxScopes) return { kind: 'capacity' as const };
      const queue = stored[scope] ?? [];
      if (queue.length >= maxPromptsPerScope || queue.filter(candidate => candidate.label !== undefined).length >= maxLabelledPerScope) return { kind: 'capacity' as const };
      const prompt: QueuedPrompt = { ...identity, text, createdAt: new Date().toISOString(), label: 'davo', ...(attachments.length === 0 ? {} : { attachments }), origin };
      queue.push(prompt);
      stored[scope] = queue;
      const size = totals(stored);
      // roll back aggregate storage overflow
      if (size.text > maxStoredTextLength || size.attachments > maxStoredAttachmentBytes || size.attachmentFootprint > this.attachmentFootprintLimit) {
        queue.pop();
        if (queue.length === 0) delete stored[scope];
        return { kind: 'capacity' as const };
      }
      return { kind: 'inserted' as const, prompt: summarize(prompt) };
    }, result => result.kind === 'inserted');
  }

  // find one exact stable prompt beyond the presentation list
  async findExact(scope: string, operationKey: string, promptId: string): Promise<QueuedPrompt | undefined> {
    // reject malformed exact lookup
    if (!validScope(scope) || !validCorrelation(operationKey) || !validId(promptId)) return undefined;
    await this.mutation;
    const prompt = (await this.read())[scope]?.find(candidate => candidate.operationKey === operationKey && candidate.id === promptId);
    return prompt === undefined ? undefined : structuredClone(prompt);
  }

  // typed resets require cancellation and resubmission before becoming model work
  async update(scope: string, id: string, text: string): Promise<QueuedPromptSummary | undefined> {
    if (!validScope(scope) || !validId(id) || typeof text !== 'string') return undefined;
    return await this.mutate(stored => {
      const prompt = stored[scope]?.find(candidate => candidate.id === id);
      if (prompt === undefined || !validPrompt(text, prompt.attachments ?? [])) return undefined;
      // semantic reset edits would bypass ordinary prompt lifecycle admission
      if (prompt.operatorAction === 'clear' && text.trim() !== '/clear') return undefined;
      const previous = prompt.text;
      // whitespace-only edits preserve an existing reset but never create one
      const normalized = prompt.operatorAction === 'clear' ? '/clear' : text;
      prompt.text = normalized;
      if (totals(stored).text > maxStoredTextLength) {
        prompt.text = previous;
        return undefined;
      }
      // a queue edit does not reuse the previous authenticated text commitment
      if (normalized !== previous) delete prompt.browserProof;
      return summarize(prompt);
    });
  }

  async move(scope: string, id: string, direction: 'earlier' | 'later'): Promise<QueuedPromptSummary[] | undefined> {
    if (!validScope(scope) || !validId(id)) return undefined;
    return await this.mutate(stored => {
      const queue = stored[scope];
      if (queue === undefined) return undefined;
      const index = queue.findIndex(prompt => prompt.id === id);
      if (index < 0) return undefined;
      const next = direction === 'earlier' ? index - 1 : index + 1;
      if (next < 0 || next >= queue.length) return queue.map(summarize);
      [queue[index], queue[next]] = [queue[next]!, queue[index]!];
      return queue.map(summarize);
    });
  }

  async remove(scope: string, id: string): Promise<QueuedPrompt | undefined> {
    if (!validScope(scope) || !validId(id)) return undefined;
    return await this.mutate(stored => {
      const queue = stored[scope];
      if (queue === undefined) return undefined;
      const index = queue.findIndex(prompt => prompt.id === id);
      if (index < 0) return undefined;
      const [prompt] = queue.splice(index, 1);
      if (queue.length === 0) delete stored[scope];
      return prompt;
    });
  }

  async consumeOnSuccess(scope: string, id: string, use: (prompt: QueuedPrompt) => Promise<boolean>): Promise<'missing' | 'failed' | 'consumed'> {
    if (!validScope(scope) || !validId(id)) return 'missing';
    return await this.mutate(async stored => {
      const queue = stored[scope];
      const index = queue?.findIndex(prompt => prompt.id === id) ?? -1;
      if (queue === undefined || index < 0) return 'missing';
      if (!await use(queue[index]!)) return 'failed';
      queue.splice(index, 1);
      if (queue.length === 0) delete stored[scope];
      return 'consumed';
    }, result => result === 'consumed');
  }

  // hand one scope's prompts to another, ahead of any already waiting there; refuses rather
  // than drop prompts past the per-scope cap
  async moveScope(from: string, to: string): Promise<boolean> {
    if (!validScope(from) || !validScope(to) || from === to) return false;
    return await this.mutate(stored => {
      const moving = stored[from];
      if (moving === undefined) return true;
      const merged = [...moving, ...stored[to] ?? []];
      if (merged.length > maxPromptsPerScope) return false;
      stored[to] = merged;
      delete stored[from];
      return true;
    });
  }

  async scopes(): Promise<string[]> {
    await this.mutation;
    return Object.keys(await this.read());
  }

  // read the serialized queue identity set and a content-free exact byte digest
  async maintenanceInventory(): Promise<{ entries: { scope: string; promptId: string }[]; digest: string }> {
    await this.mutation;
    const stored = await this.read();
    const hash = createHash('sha256').update('rac-maintenance-queue-content-v1\0');
    const entries: { scope: string; promptId: string }[] = [];
    // retain queue order and all original prompt bytes without exporting their contents
    for (const scope of Object.keys(stored).sort()) {
      for (const prompt of stored[scope]!) {
        entries.push({ scope, promptId: prompt.id });
        hash.update(JSON.stringify([scope, prompt])).update('\0');
      }
    }
    return { entries, digest: hash.digest('hex') };
  }

  // the first queued prompt that may go out now: the head, unless `admits` holds some back
  async next(scope: string, admits: (prompt: QueuedPrompt) => boolean = () => true): Promise<QueuedPrompt | undefined> {
    if (!validScope(scope)) return undefined;
    await this.mutation;
    return (await this.read())[scope]?.find(admits);
  }

  // drop every queued prompt for one scope — Remove deletes the Worktree's queue outright
  async clearScope(scope: string): Promise<void> {
    if (!validScope(scope)) return;
    await this.mutate(stored => { delete stored[scope]; });
    await this.resets.clear(scope);
  }

  private async mutate<T>(change: (stored: StoredQueues) => T | Promise<T>, shouldWrite: (result: T) => boolean = () => true): Promise<T> {
    const operation = this.mutation.then(async () => {
      const stored = structuredClone(await this.read());
      const result = await change(stored);
      // publish only durable mutations
      if (shouldWrite(result)) {
        await this.write(stored);
        this.stored = stored;
      }
      return result;
    });
    this.mutation = operation.then(() => undefined, () => undefined);
    return await operation;
  }

  private async read(): Promise<StoredQueues> {
    // reuse the process-owned durable snapshot
    if (this.stored !== undefined) return this.stored;
    const raw = await readFile(this.file, 'utf8').then(value => JSON.parse(value) as unknown).catch(error => {
      // treat missing storage as an empty queue
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    });
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid queued prompts file');
    const stored: StoredQueues = {};
    for (const [scope, prompts] of Object.entries(raw)) {
      if (!validScope(scope) || !Array.isArray(prompts) || prompts.length > maxPromptsPerScope) throw new Error('invalid queued prompts file');
      const parsed = prompts.map(parsePrompt);
      if (parsed.some(prompt => prompt === undefined)) throw new Error('invalid queued prompts file');
      stored[scope] = parsed as QueuedPrompt[];
    }
    const size = totals(stored);
    // reject persisted data outside any aggregate storage budget
    if (Object.keys(stored).length > maxScopes || size.text > maxStoredTextLength || size.attachments > maxStoredAttachmentBytes || size.attachmentFootprint > this.attachmentFootprintLimit) throw new Error('queued prompts file exceeds storage limits');
    this.stored = stored;
    return stored;
  }

  private async write(value: StoredQueues): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const next = `${this.file}.next`;
    await writeFile(next, JSON.stringify(value), { mode: 0o600 });
    await rename(next, this.file);
  }
}
