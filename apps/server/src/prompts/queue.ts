import type { AnalyticsActor } from '../analytics/sources.js';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { readBounded, writePrivate } from '../settings/files.js';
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
export type StablePromptIdentity = { id: string; operationKey: string; davoRequestId: string; operationExpiresAt?: string };
export type QueuedPrompt = { id: string; text: string; createdAt: string; attachments?: PromptAttachment[]; origin?: QueuedPromptOrigin; operationKey?: string; davoRequestId?: string; operationExpiresAt?: string; operatorAction?: 'clear'; browserProof?: string; analyticsActor?: AnalyticsActor; unattempted?: true; attemptedFromUnsent?: true } & PromptSender;
// queued prompts and history belong to the Agent they were sent to, never to a sibling at its Worktree
export const promptScope = (agentId: string) => `agent:${agentId}`;
export type QueuedPromptSummary = { id: string; text: string; createdAt: string; attachments?: Array<{ name: string; size: number }>; operationKey?: string; davoRequestId?: string } & PromptSender;
export type StableQueueResult = { kind: 'inserted' | 'existing'; prompt: QueuedPromptSummary } | { kind: 'conflict' | 'capacity' | 'invalid' };
type StoredQueues = Record<string, QueuedPrompt[]>;
type Consumption = { state: 'pending' | 'committed'; scope: string; index: number; prompt: QueuedPrompt };
type HandoverRows = Readonly<{ promptIds: readonly string[]; historyIds: readonly string[]; dispatchIds: readonly string[] }>;
export type RestartHandover = Readonly<{ from: string; restartToken: string }>;
type RestartProcessBirth = Readonly<{ pid: number; startTime: string }>;
export type RestartTmuxReceipt = Readonly<{ socket: string; paneId: string; generation: string; server: RestartProcessBirth; pane: RestartProcessBirth }>;
export type QueueHandover = Readonly<{ from: string; to: string; restartToken?: string; tmux?: RestartTmuxReceipt; finishing?: true; completed?: true }> & HandoverRows;
type PendingHandover = QueueHandover | RestartHandover & HandoverRows & { to?: undefined; tmux?: undefined; finishing?: undefined; completed?: undefined };
type QueuePublication = { unattempted?: true; beforePublish?: (prompt: QueuedPrompt) => Promise<boolean> };

const maxScopes = 500;
const maxPromptsPerScope = 50;
const maxLabelledPerScope = 40;
const maxStoredTextLength = 10_000_000;
const maxStoredAttachmentBytes = 100 * 1024 * 1024;
const validScope = (value: string) => value.length > 0 && value.length <= 4096 && !value.includes('\0');
const validId = (value: string) => /^[A-Za-z0-9_-]{12,64}$/u.test(value);
const validCorrelation = (value: string) => value.length > 0 && value.length <= 256 && !value.includes('\0');
// validate the original operation deadline without changing its bytes
const validDeadline = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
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
  const prompt = value as { id?: unknown; text?: unknown; createdAt?: unknown; attachments?: unknown; origin?: unknown; from?: unknown; label?: unknown; operationKey?: unknown; davoRequestId?: unknown; operationExpiresAt?: unknown; operatorAction?: unknown; browserProof?: unknown; analyticsActor?: unknown; unattempted?: unknown; attemptedFromUnsent?: unknown };
  if (typeof prompt.id !== 'string' || !validId(prompt.id) || typeof prompt.text !== 'string' || typeof prompt.createdAt !== 'string' || !Number.isFinite(Date.parse(prompt.createdAt))) return undefined;
  const rawAttachments = prompt.attachments ?? [];
  if (!Array.isArray(rawAttachments)) return undefined;
  const attachments = rawAttachments.filter((attachment): attachment is PromptAttachment => attachment !== null && typeof attachment === 'object' && typeof (attachment as { name?: unknown }).name === 'string' && typeof (attachment as { data?: unknown }).data === 'string');
  const correlated = typeof prompt.operationKey === 'string' && validCorrelation(prompt.operationKey) && typeof prompt.davoRequestId === 'string' && validCorrelation(prompt.davoRequestId) && prompt.label === 'davo';
  const uncorrelated = prompt.operationKey === undefined && prompt.davoRequestId === undefined;
  const operationExpiresAt = validDeadline(prompt.operationExpiresAt) ? prompt.operationExpiresAt : undefined;
  // reject malformed or detached epoch metadata before restoring queue evidence
  if (prompt.operationExpiresAt !== undefined && (!correlated || operationExpiresAt === undefined)) return undefined;
  // malformed reset metadata cannot turn persisted prose into a native action
  if (!validOperatorAction(prompt.operatorAction, prompt.text, attachments, prompt)) return undefined;
  if (attachments.length !== rawAttachments.length || !validPrompt(prompt.text, attachments) || prompt.origin !== undefined && !validOrigin(prompt.origin) || !validSender(prompt) || !correlated && !uncorrelated) return undefined;
  // browser provenance is private queue metadata; malformed proofs cannot block normal delivery
  const browserProof = attachments.length === 0 && uncorrelated && prompt.operatorAction === undefined && prompt.from === undefined
    && prompt.label === undefined && validCodexConductorBrowserPromptProof(prompt.browserProof) ? prompt.browserProof : undefined;
  const analyticsActor = prompt.analyticsActor === 'human' || prompt.analyticsActor === 'agent' || prompt.analyticsActor === 'automation' ? prompt.analyticsActor : undefined;
  return { id: prompt.id, text: prompt.text, createdAt: prompt.createdAt, ...(analyticsActor === undefined ? {} : { analyticsActor }), ...senderOf(prompt as PromptSender), ...(prompt.operatorAction === 'clear' ? { operatorAction: 'clear' as const } : {}),
    ...(browserProof === undefined ? {} : { browserProof }), ...(correlated ? { operationKey: prompt.operationKey as string, davoRequestId: prompt.davoRequestId as string } : {}), ...(operationExpiresAt === undefined ? {} : { operationExpiresAt }), ...(attachments.length === 0 ? {} : { attachments }), ...(prompt.origin === undefined ? {} : { origin: { home: prompt.origin.home, ...(prompt.origin.placeId === undefined ? {} : { placeId: prompt.origin.placeId }) } }), ...(prompt.attemptedFromUnsent === true ? { attemptedFromUnsent: true as const } : prompt.unattempted === true ? { unattempted: true as const } : {}) };
};
// validate the complete row and order retained by a guarded dequeue
const parseConsumption = (value: unknown): Consumption | undefined => {
  // require one plain receipt object
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const receipt = value as { state?: unknown; scope?: unknown; index?: unknown; prompt?: unknown };
  const prompt = parsePrompt(receipt.prompt);
  // guard both pending and committed receipts with the queue's row schema
  if (receipt.state !== 'pending' && receipt.state !== 'committed' || typeof receipt.scope !== 'string' || !validScope(receipt.scope)
    || typeof receipt.index !== 'number' || !Number.isSafeInteger(receipt.index) || receipt.index < 0 || receipt.index >= maxPromptsPerScope
    || prompt === undefined || Object.keys(receipt).length !== 4) return undefined;
  return { state: receipt.state, scope: receipt.scope, index: receipt.index, prompt };
};
const summarize = (prompt: QueuedPrompt): QueuedPromptSummary => ({ id: prompt.id, text: prompt.text, createdAt: prompt.createdAt, ...senderOf(prompt), ...(prompt.operationKey === undefined ? {} : { operationKey: prompt.operationKey }), ...(prompt.davoRequestId === undefined ? {} : { davoRequestId: prompt.davoRequestId }), ...(prompt.attachments === undefined ? {} : { attachments: prompt.attachments.map(attachment => ({ name: attachment.name, size: promptAttachmentBytes(attachment)! })) }) });
// compare the immutable durable prompt payload
const sameStablePrompt = (prompt: QueuedPrompt, scope: string, text: string, attachments: PromptAttachment[], origin: QueuedPromptOrigin | undefined, identity: StablePromptIdentity): boolean => prompt.id === identity.id
  && prompt.operationKey === identity.operationKey
  && prompt.davoRequestId === identity.davoRequestId
  && prompt.operationExpiresAt === identity.operationExpiresAt
  && prompt.label === 'davo'
  && prompt.text === text
  && JSON.stringify(prompt.attachments ?? []) === JSON.stringify(attachments)
  && JSON.stringify(prompt.origin) === JSON.stringify(origin)
  && validScope(scope);
// sum every durable queue budget across all scopes
const totals = (stored: StoredQueues) => Object.values(stored).flat().reduce((value, prompt) => ({ text: value.text + prompt.text.length, attachments: value.attachments + (prompt.attachments ?? []).reduce((sum, attachment) => sum + (promptAttachmentBytes(attachment) ?? 0), 0), attachmentFootprint: value.attachmentFootprint + promptAttachmentsStorageFootprint(prompt.attachments ?? []) }), { text: 0, attachments: 0, attachmentFootprint: 0 });

// accept only a complete exact tmux startup selection
const validRestartTmux = (value: unknown): value is RestartTmuxReceipt => {
  // a process birth must include the pid and kernel start time
  const birth = (row: unknown): row is RestartProcessBirth => row !== null && typeof row === 'object' && Object.keys(row).length === 2
    && 'pid' in row && typeof row.pid === 'number' && Number.isSafeInteger(row.pid) && row.pid > 0
    && 'startTime' in row && typeof row.startTime === 'string' && /^\d{1,32}$/u.test(row.startTime);
  // reject incomplete or extra launch identity fields
  if (value === null || typeof value !== 'object' || Object.keys(value).length !== 5) return false;
  const row = value as Partial<RestartTmuxReceipt>;
  return typeof row.socket === 'string' && validCorrelation(row.socket) && typeof row.paneId === 'string' && /^%\d{1,15}$/u.test(row.paneId)
    && typeof row.generation === 'string' && validId(row.generation) && birth(row.server) && birth(row.pane);
};

// validate handover routing and bounded receipt identities
const validHandover = (value: unknown): value is PendingHandover => {
  // accept one complete transfer record
  if (value === null || typeof value !== 'object' || !Object.keys(value).every(key => ['from', 'to', 'restartToken', 'tmux', 'finishing', 'completed', 'promptIds', 'historyIds', 'dispatchIds'].includes(key))) return false;
  const row = value as Partial<PendingHandover>;
  // reject ambiguous scope names and duplicate receipt ids
  const ids = (input: unknown, max: number, check: (value: string) => boolean): input is string[] => Array.isArray(input) && input.length <= max
    && input.every(value => typeof value === 'string' && check(value)) && new Set(input).size === input.length;
  return typeof row.from === 'string' && validScope(row.from) && (row.restartToken === undefined || typeof row.restartToken === 'string' && validId(row.restartToken))
    && (typeof row.to === 'string' ? validScope(row.to) && row.from !== row.to : row.to === undefined && row.restartToken !== undefined)
    && (row.tmux === undefined || row.to !== undefined && row.restartToken !== undefined && validRestartTmux(row.tmux))
    && (row.finishing === undefined || row.finishing === true && row.to !== undefined)
    && (row.completed === undefined || row.completed === true && row.finishing === true)
    && ids(row.promptIds, maxPromptsPerScope, validId) && ids(row.historyIds, 2_000, validId) && ids(row.dispatchIds, 4_096, validCorrelation);
};

export class QueuedPromptService {
  private mutation = Promise.resolve();
  private readonly finishedHandovers = new Map<string, QueueHandover>();
  private loading?: Promise<StoredQueues>;
  private stored?: StoredQueues;
  private consumptions: Consumption[] = [];
  private readonly consumptionFile: string;
  private readonly handoverFile: string;
  readonly resets: ResetBoundaryStore;

  // bind prompt storage, its serialized attachment budget and reset storage
  constructor(private readonly file = process.env.RAC_QUEUED_PROMPTS_FILE ?? '.data/queued-prompts.json', private readonly attachmentFootprintLimit = maxStoredAttachmentFootprintBytes) {
    this.resets = new ResetBoundaryStore(`${file}.resets.json`);
    this.consumptionFile = `${file}.consume.json`;
    this.handoverFile = `${file}.handover.json`;
  }

  async list(scope: string): Promise<QueuedPromptSummary[] | undefined> {
    if (!validScope(scope)) return undefined;
    await this.mutation;
    return ((await this.read())[scope] ?? []).map(summarize);
  }

  // a retained prompt id cannot be reported as missing during a split transfer
  async hasQueuedPrompt(promptId: string): Promise<boolean> {
    const boundary = this.mutation;
    await boundary;
    const { stored } = await this.readWithConsumptions();
    // count retained rows even if the previous publication did not confirm its sync
    const hasRow = (queues: StoredQueues): boolean => Object.values(queues).some(rows => rows.some(row => row.id === promptId));
    return this.mutation !== boundary || hasRow(stored) || this.stored !== undefined && hasRow(this.stored);
  }

  // identify a retained or unconfirmed dequeue for the original native turn
  async terminalDequeuePending(scope: string, promptId: string, original?: { operationKey: string; davoRequestId: string; expiresAt: string }): Promise<boolean> {
    const boundary = this.mutation;
    await boundary;
    const { stored, consumptions } = await this.readWithConsumptions();
    // only a known later admission of the same scoped tuple is a different owner
    const retainsOriginal = (owner: string, row: QueuedPrompt): boolean => row.id === promptId && !(original !== undefined && owner === scope
      && row.operationKey === original.operationKey && row.davoRequestId === original.davoRequestId && row.operationExpiresAt !== undefined
      && Date.parse(row.operationExpiresAt) > Date.parse(original.expiresAt));
    // retain unknown old rows in either the disk or process-owned snapshot
    const containsOriginal = (queues: StoredQueues): boolean => Object.entries(queues).some(([owner, rows]) => rows.some(row => retainsOriginal(owner, row)));
    // a visible journal commit needs confirmed sync before releasing the terminal
    const unconfirmed = consumptions.some(receipt => retainsOriginal(receipt.scope, receipt.prompt)
      && (receipt.state !== 'committed' || !this.consumptions.some(confirmed => isDeepStrictEqual(confirmed, receipt))));
    return this.mutation !== boundary || unconfirmed || containsOriginal(stored) || this.stored !== undefined && containsOriginal(this.stored);
  }

  // prove queued work has never been selected for a send
  async proveUnattempted(scope: string): Promise<{ rows: Pick<QueuedPrompt, 'id' | 'from'>[]; current(): boolean } | undefined> {
    // reject an invalid scope before reading its owner
    if (!validScope(scope)) return undefined;
    const boundary = this.mutation;
    await boundary;
    const [{ stored, consumptions }, handovers] = await Promise.all([this.readWithConsumptions(), this.readHandovers()]);
    const queue = stored[scope] ?? [];
    // a pending operation or an older unmarked row keeps its uncertainty
    if (queue.some(row => row.unattempted !== true) || this.stored !== undefined && !isDeepStrictEqual(this.stored[scope] ?? [], queue)
      || consumptions.some(receipt => receipt.scope === scope) || handovers.some(row => row.from === scope || row.to === scope) || this.mutation !== boundary) return undefined;
    return { rows: queue.map(({ id, from }) => ({ id, ...(from === undefined ? {} : { from }) })), current: () => this.mutation === boundary };
  }

  // validate complete prompt content once before queue persistence
  async enqueue(scope: string, text: string, attachments: PromptAttachment[] = [], origin?: QueuedPromptOrigin, sender: PromptSender = {}, operatorAction?: QueuedPrompt['operatorAction'],
    browserOrigin?: CodexConductorBrowserPromptOrigin, analyticsActor?: AnalyticsActor, publication?: QueuePublication): Promise<QueuedPromptSummary | undefined> {
    // prompt validation includes every attachment safeguard
    if (!validScope(scope) || !validPrompt(text, attachments) || origin !== undefined && !validOrigin(origin) || !validSender(sender)) return undefined;
    // callers must use the exact operator reset payload
    if (!validOperatorAction(operatorAction, text, attachments, sender)) return undefined;
    return await this.mutate(async stored => {
      if (stored[scope] === undefined && Object.keys(stored).length >= maxScopes) return undefined;
      const queue = stored[scope] ?? [];
      if (queue.length >= maxPromptsPerScope) return undefined;
      // the console's own prompts (held back by a budget) leave room for the operator's
      if (sender.label !== undefined && queue.filter(candidate => candidate.label !== undefined).length >= maxLabelledPerScope) return undefined;
      const prompt: QueuedPrompt = { id: randomBytes(18).toString('base64url'), text, createdAt: new Date().toISOString(), ...senderOf(sender), ...(analyticsActor === undefined || analyticsActor === 'unknown' ? {} : { analyticsActor }), ...(operatorAction === undefined ? {} : { operatorAction }), ...(attachments.length === 0 ? {} : { attachments }), ...(origin === undefined ? {} : { origin }) };
      // only the app's pre-wire publication path can certify unattempted work
      if (publication?.unattempted === true) prompt.unattempted = true;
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
      // reserve delegated ownership before the accepted queue row can appear
      if (publication?.beforePublish !== undefined && !await publication.beforePublish(prompt)) return undefined;
      return summarize(prompt);
    }, result => result !== undefined);
  }

  // insert one caller-stable Davo prompt or return its exact prior row
  async putIfAbsent(scope: string, text: string, attachments: PromptAttachment[], origin: QueuedPromptOrigin, identity: StablePromptIdentity): Promise<StableQueueResult> {
    // require the complete stable correlation tuple
    if (!validScope(scope) || !validPrompt(text, attachments) || !validOrigin(origin) || !validId(identity.id) || !validCorrelation(identity.operationKey) || !validCorrelation(identity.davoRequestId)
      || identity.operationExpiresAt !== undefined && !validDeadline(identity.operationExpiresAt)) return { kind: 'invalid' };
    return await this.mutate(stored => {
      // a consumed stable identity remains reserved until its native owner retires the receipt
      if (this.consumptions.some(({ prompt }) => prompt.id === identity.id || prompt.operationKey === identity.operationKey)) return { kind: 'conflict' as const };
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

  // fetch an exact retained prompt independently of queue priority
  async findQueued(scope: string, id: string): Promise<QueuedPrompt | undefined> {
    await this.mutation;
    const prompt = (await this.read())[scope]?.find(row => row.id === id);
    return prompt === undefined ? undefined : structuredClone(prompt);
  }

  // revoke no-wire provenance before dispatch and restore it only on a proved no-wire return
  async setUnattempted(scope: string, id: string, unattempted: boolean): Promise<boolean> {
    return await this.mutate(stored => {
      const prompt = stored[scope]?.find(row => row.id === id);
      // a vanished row never authorizes a send
      if (prompt === undefined) return 'missing' as const;
      // restore only a prior affirmative proof carried by this attempt
      if (unattempted) {
        // a visible restoration can still lack its directory sync
        if (prompt.unattempted === true) return 'changed' as const;
        if (prompt.attemptedFromUnsent !== true) return 'unchanged' as const;
        delete prompt.attemptedFromUnsent;
        prompt.unattempted = true;
      } else if (prompt.unattempted === true) {
        // reserve enough preimage to recover a verified no-wire attempt
        delete prompt.unattempted;
        prompt.attemptedFromUnsent = true;
      } else {
        // a different later attempt cannot restore the earlier proof
        if (prompt.attemptedFromUnsent !== true) return 'unchanged' as const;
        delete prompt.attemptedFromUnsent;
      }
      return 'changed' as const;
    }, result => result === 'changed') !== 'missing';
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

  // retain the exact preimage while a guarded native dequeue commits
  async remove(scope: string, id: string, recoverable = false): Promise<QueuedPrompt | undefined> {
    // reject an invalid scope or prompt id
    if (!validScope(scope) || !validId(id)) return undefined;
    let consumption: Consumption | undefined;
    return await this.mutate(stored => {
      // a scope cannot supersede its own committed receipt awaiting acknowledgment
      if (recoverable && this.consumptions.some(receipt => receipt.scope === scope)) return undefined;
      const queue = stored[scope];
      // remove only the exact existing row
      if (queue === undefined) return undefined;
      const index = queue.findIndex(prompt => prompt.id === id);
      if (index < 0) return undefined;
      const prompt = queue.splice(index, 1)[0]!;
      // save only this prompt and its original order
      if (recoverable) consumption = { state: 'pending', scope, index, prompt };
      if (queue.length === 0) delete stored[scope];
      return prompt;
    }, result => result !== undefined, () => consumption);
  }

  // return only a durable committed consumption for the exact native owner
  async committedConsumption(scope: string): Promise<string | undefined> {
    await this.mutation;
    await this.read();
    return this.consumptions.find(receipt => receipt.state === 'committed' && receipt.scope === scope)?.prompt.id;
  }

  // discard a committed row's recovery bytes after native ownership is retired
  async retireConsumption(scope: string, id: string): Promise<void> {
    await this.serialize(async () => {
      await this.read();
      const receipt = this.consumptions.find(receipt => receipt.scope === scope && receipt.prompt.id === id);
      // never retire another agent or a pending consumption
      if (receipt?.state !== 'committed') return;
      try { await this.writeConsumptions(this.consumptions.filter(candidate => candidate !== receipt)); }
      catch (error) {
        // inspect the durable journal before a later write can republish this receipt
        delete this.stored;
        throw error;
      }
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

  // read the pending exact transfer for either endpoint
  async pendingHandover(scope: string): Promise<PendingHandover | undefined> {
    return (await this.readPendingHandovers()).find(row => row.from === scope || row.to === scope);
  }

  // expose only exact source and bound replacement scopes for dashboard fencing
  async pendingHandoverScopes(): Promise<string[]> {
    return (await this.readPendingHandovers()).flatMap(row => row.to === undefined ? [row.from] : [row.from, row.to]);
  }

  // find transferred work whose source cleanup can resume without a live agent
  async pendingHandoverCompletions(): Promise<QueueHandover[]> {
    return (await this.readPendingHandovers()).filter((row): row is QueueHandover => row.to !== undefined && row.finishing === true && row.completed !== true);
  }

  // confirm completed records even if both agents exited before controller restart
  private async readPendingHandovers(): Promise<PendingHandover[]> {
    await this.mutation;
    const pending = await this.readHandovers();
    // unfinished ownership still requires the exact destination to act
    if (!pending.some(row => row.completed === true)) return pending;
    return await this.serialize(async () => {
      const current = await this.readHandovers();
      // another observer may already have confirmed the visible record
      if (!current.some(row => row.completed === true)) return current;
      try { await this.writeHandovers(current); }
      catch { return current; }
      return current.filter(row => row.completed !== true);
    });
  }

  // reserve the departing source before any process can be closed
  async reserveRestartHandover(intent: RestartHandover, historyIds: readonly string[], dispatchIds: readonly string[]): Promise<boolean> {
    return await this.serialize(async () => {
      const pending = await this.readHandovers();
      const stored = await this.read();
      const record = { ...intent, promptIds: (stored[intent.from] ?? []).map(row => row.id), historyIds, dispatchIds };
      // leave the source open if any prior transfer or consumption still owns it
      if (!validHandover(record) || pending.length >= maxScopes || pending.some(row => row.from === intent.from || row.to === intent.from)
        || this.consumptions.some(row => row.scope === intent.from)) return false;
      await this.writeHandovers([...pending, record]);
      return true;
    });
  }

  // bind the one destination identified by the admitted launch boundary
  async bindRestartHandover(intent: RestartHandover, to: string, tmux?: RestartTmuxReceipt): Promise<boolean> {
    return await this.serialize(async () => {
      const pending = await this.readHandovers();
      const source = pending.find(row => row.from === intent.from && row.restartToken === intent.restartToken);
      // never attach a different replacement or claim a scope reserved by another launch
      if (source === undefined || source.to !== undefined && (source.to !== to || !isDeepStrictEqual(source.tmux, tmux))
        || pending.some(row => row !== source && (row.from === to || row.to === to))) return false;
      const record = { ...source, to, ...(tmux === undefined ? {} : { tmux }) };
      // unchanged visible bindings must still get a confirmed directory sync
      if (!validHandover(record)) return false;
      await this.writeHandovers(pending.map(row => row === source ? record : row));
      return true;
    });
  }

  // cancel an unbound reservation only when its caller proved no source closure
  async cancelRestartHandover(intent: RestartHandover): Promise<void> {
    await this.serialize(async () => {
      const pending = await this.readHandovers();
      const source = pending.find(row => row.from === intent.from && row.restartToken === intent.restartToken && row.to === undefined);
      // a bound destination or newer restart cannot be erased by an old caller
      if (source !== undefined) await this.writeHandovers(pending.filter(row => row !== source));
    });
  }

  // move an unjournaled queue when the caller owns both scopes and no other stores
  async moveScope(from: string, to: string, receipt?: QueueHandover): Promise<boolean> {
    // only valid distinct scopes can move
    if (!validScope(from) || !validScope(to) || from === to) return false;
    // a journaled caller is bound to the exact set it selected
    if (receipt !== undefined) return receipt.from === from && receipt.to === to && await this.moveHandover(receipt);
    return await this.mutate(stored => {
      const moving = stored[from];
      // an already moved queue leaves the destination intact
      if (moving === undefined) return true;
      const merged = [...moving, ...stored[to] ?? []];
      // preserve both queues when the destination cannot fit the transfer
      if (merged.length > maxPromptsPerScope) return false;
      stored[to] = merged;
      delete stored[from];
      return true;
    }, result => result);
  }

  // reserve a bounded exact transfer before any store changes ownership
  async prepareHandover(from: string, to: string, historyIds: readonly string[], dispatchIds: readonly string[]): Promise<QueueHandover | undefined> {
    return await this.serialize(async () => {
      const pending = await this.readHandovers();
      const existing = pending.find(row => row.from === from || row.to === from || row.from === to || row.to === to);
      // reuse only the original selected endpoints after a partial write
      if (existing !== undefined && (existing.from !== from || existing.to !== to)) return undefined;
      // completion replay has already moved every durable work owner
      if (existing?.to !== undefined && existing.finishing === true) return existing.completed === true ? undefined : existing;
      const stored = await this.read();
      const record: QueueHandover = { ...(existing ?? { from, promptIds: (stored[from] ?? []).map(row => row.id), historyIds, dispatchIds }), to };
      // retain capacity failures at the source before reserving another target
      if (!validHandover(record) || this.consumptions.some(row => row.scope === from || row.scope === to)
        || existing === undefined && (pending.length >= maxScopes || record.promptIds.length + (stored[to]?.length ?? 0) > maxPromptsPerScope)) return undefined;
      await this.writeHandovers(existing === undefined ? [...pending, record] : pending);
      return existing?.to === undefined ? record : existing;
    });
  }

  // apply the same queue ownership move after either a lost pre-rename or post-rename acknowledgment
  private async moveHandover(record: QueueHandover): Promise<boolean> {
    return await this.mutate(stored => {
      const { from, to, promptIds } = record;
      const source = stored[from] ?? [];
      const destination = stored[to] ?? [];
      const sourceIds = source.map(row => row.id);
      // a visible destination still needs a successful queue publication
      if (source.length === 0 && promptIds.every((id, index) => destination[index]?.id === id)) return true;
      // refuse late admissions, conflicting ids, or changed position
      if (sourceIds.length !== promptIds.length || sourceIds.some((id, index) => id !== promptIds[index])
        || destination.some(row => promptIds.includes(row.id)) || source.length + destination.length > maxPromptsPerScope) return false;
      stored[to] = [...source, ...destination];
      delete stored[from];
      return true;
    }, result => result);
  }

  // confirm the final journal record before the service retires source ownership
  async finishHandover(record: QueueHandover): Promise<() => Promise<void>> {
    return await this.serialize(async () => {
      const pending = await this.readHandovers();
      const selected = pending.find(row => row.from === record.from || row.to === record.to);
      // preserve any later transfer that replaced the original journal entry
      if (selected === undefined || !isDeepStrictEqual(selected, record)) throw new Error('queue handover changed');
      const finished: QueueHandover = { ...record, finishing: true };
      await this.writeHandovers(pending.map(row => row === selected ? finished : row));
      // record source cleanup durably before releasing either pending endpoint
      return async () => await this.serialize(async () => {
        const remaining = await this.readHandovers();
        const ready = remaining.find(row => isDeepStrictEqual(row, finished));
        // a later transfer cannot complete a superseded journal record
        if (ready === undefined) throw new Error('queue handover completion changed');
        await this.writeHandovers(remaining.map(row => row === ready ? { ...finished, completed: true } : row));
      });
    });
  }

  // recognize only complete private handover receipts
  private async readHandovers(): Promise<PendingHandover[]> {
    const raw = await readBounded(this.handoverFile, true, true, 8 * 1024 * 1024);
    // older installations have no pending transfer file
    if (raw === undefined) return [];
    const value = JSON.parse(raw) as unknown;
    // every scope may belong to at most one transfer
    if (!Array.isArray(value) || value.length > maxScopes || value.some(row => !validHandover(row))) throw new Error('invalid queue handover journal');
    const scopes = value.flatMap(row => row.to === undefined ? [row.from] : [row.from, row.to]);
    // an endpoint belongs only to its reserved transfer
    if (new Set(scopes).size !== scopes.length) throw new Error('invalid queue handover journal');
    // a visible final rename is pending until this controller confirms sync and cleanup
    return value.filter(row => row.completed !== true || !isDeepStrictEqual(this.finishedHandovers.get(row.from), row));
  }

  // fsync the selected transfer before any dependent store write
  private async writeHandovers(value: PendingHandover[]): Promise<void> {
    const serialized = JSON.stringify(value);
    // retain current receipts when the configured bound is exhausted
    if (Buffer.byteLength(serialized) > 8 * 1024 * 1024) throw new Error('queue handover journal exceeds storage limits');
    await writePrivate(this.handoverFile, serialized);
    // successful later publications can compact receipts whose cleanup already completed
    const written = new Map(value.map(row => [row.from, row]));
    for (const [from, record] of this.finishedHandovers) {
      if (!isDeepStrictEqual(written.get(from), record)) this.finishedHandovers.delete(from);
    }
    // only a completed record with confirmed sync can release its scopes
    for (const row of value) {
      if (row.completed === true) this.finishedHandovers.set(row.from, row);
    }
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

  // serialize queue writes and the bounded native consumption journal
  private async mutate<T>(change: (stored: StoredQueues) => T | Promise<T>, shouldWrite: (result: T) => boolean = () => true, journal?: () => Consumption | undefined): Promise<T> {
    return await this.serialize(async () => {
      const stored = structuredClone(await this.read());
      const result = await change(stored);
      // publish only durable mutations
      if (shouldWrite(result)) {
        const pending = journal?.();
        const prior = this.consumptions;
        try {
          // preserve the exact row before publishing the row-free queue
          if (pending !== undefined) await this.writeConsumptions([...prior, pending]);
          await this.write(stored);
          // commit only after the queue write and directory sync succeed
          if (pending !== undefined) await this.writeConsumptions([...prior, { ...pending, state: 'committed' }]);
        } catch (error) {
          // neither a failed queue rename nor a failed commit sync may publish the cache
          delete this.stored;
          throw error;
        }
        this.stored = stored;
      }
      return result;
    });
  }

  // share the queue write frontier with journal cleanup
  private async serialize<T>(task: () => Promise<T>): Promise<T> {
    const operation = this.mutation.then(task);
    this.mutation = operation.then(() => undefined, () => undefined);
    return await operation;
  }

  // share one initial load and its recovery work across concurrent callers
  private async read(): Promise<StoredQueues> {
    // reuse the process-owned durable snapshot
    if (this.stored !== undefined) return this.stored;
    const loading = this.loading ??= this.loadAndRecover();
    try { return await loading; }
    finally {
      // clear only this initialization attempt
      if (this.loading === loading) delete this.loading;
    }
  }

  // reconcile the journal before allowing another mutation or returning a commit receipt
  private async loadAndRecover(): Promise<StoredQueues> {
    const { stored, consumptions } = await this.readWithConsumptions();
    // a pending decision restores the queue, while a visible commit needs its own durable confirmation
    if (consumptions.length > 0) {
      // at most one incomplete queue replacement exists under the serialized writer
      if (consumptions.some(receipt => receipt.state === 'pending')) await this.write(stored);
      await this.writeConsumptions(consumptions.filter(receipt => receipt.state === 'committed'));
    } else {
      this.consumptions = [];
    }
    this.stored = stored;
    return stored;
  }

  // apply pending recovery without changing files for a read-only proof
  private async readWithConsumptions(): Promise<{ stored: StoredQueues; consumptions: Consumption[] }> {
    const [stored, consumptions] = await Promise.all([this.readDisk(), this.readConsumptions()]);
    // no prior consumption owns a queue row
    if (consumptions.length === 0) return { stored, consumptions };
    const consumedIds = new Set(consumptions.map(receipt => receipt.prompt.id));
    const rows = Object.entries(stored).flatMap(([scope, prompts]) => prompts.flatMap((prompt, index) => consumedIds.has(prompt.id) ? [{ scope, index, prompt }] : []));
    const pending = consumptions.find(receipt => receipt.state === 'pending');
    // a committed receipt never restores a queue row
    if (rows.some(row => row.prompt.id !== pending?.prompt.id)) throw new Error('committed queue consumption still has a queued row');
    // after a commit the original remains only in the journal until acknowledged
    if (pending === undefined) return { stored, consumptions };
    // a restart might find the row already restored or never removed
    if (rows.length > 0) {
      const first = rows[0]!;
      // do not duplicate or replace a row that belongs elsewhere
      if (rows.length !== 1 || first.scope !== pending.scope || first.index !== pending.index
        || JSON.stringify(first.prompt) !== JSON.stringify(pending.prompt)) throw new Error('queued consumption identity changed');
      return { stored, consumptions };
    }
    const queue = stored[pending.scope] ?? [];
    // recovery preserves the original position and storage bounds
    if (pending.index > queue.length || queue.length >= maxPromptsPerScope) throw new Error('queued consumption position changed');
    queue.splice(pending.index, 0, pending.prompt);
    stored[pending.scope] = queue;
    this.checkSize(stored);
    return { stored, consumptions };
  }

  // read the bounded private journal, retaining each full row until acknowledgment
  private async readConsumptions(): Promise<Consumption[]> {
    const raw = await readBounded(this.consumptionFile, true, true, this.consumptionLimit());
    // an installation that has never sent a guarded prompt has no journal
    if (raw === undefined) return [];
    const value = JSON.parse(raw) as { version?: unknown; receipts?: unknown } | null;
    // refuse any unrecognized journal instead of discarding ownership evidence
    if (value === null || typeof value !== 'object' || value.version !== 1 || !Array.isArray(value.receipts) || value.receipts.length > maxScopes || Object.keys(value).length !== 2) throw new Error('invalid queue consumption journal');
    const receipts = value.receipts.map(parseConsumption);
    // one pending write and one outstanding consumption per exact scope
    if (receipts.some(receipt => receipt === undefined) || receipts.filter(receipt => receipt?.state === 'pending').length > 1
      || new Set(receipts.map(receipt => receipt?.scope)).size !== receipts.length || new Set(receipts.map(receipt => receipt?.prompt.id)).size !== receipts.length) throw new Error('invalid queue consumption receipt');
    return receipts as Consumption[];
  }

  // bound outstanding consumption bytes independently of the live queue
  private consumptionLimit(): number { return this.attachmentFootprintLimit + 16 * 1024 * 1024; }

  // publish every unresolved receipt before updating its live projection
  private async writeConsumptions(consumptions: Consumption[]): Promise<void> {
    const value = JSON.stringify({ version: 1, receipts: consumptions });
    // fail closed at capacity before publishing a new queue replacement
    if (consumptions.length > maxScopes || Buffer.byteLength(value) > this.consumptionLimit()) throw new Error('queue consumption journal exceeds storage limits');
    await writePrivate(this.consumptionFile, value);
    this.consumptions = consumptions;
  }

  // validate the durable file without publishing a snapshot
  private async readDisk(): Promise<StoredQueues> {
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
    this.checkSize(stored);
    return stored;
  }

  // reject persisted data outside any aggregate storage budget
  private checkSize(stored: StoredQueues): void {
    const size = totals(stored);
    if (Object.keys(stored).length > maxScopes || size.text > maxStoredTextLength || size.attachments > maxStoredAttachmentBytes || size.attachmentFootprint > this.attachmentFootprintLimit) throw new Error('queued prompts file exceeds storage limits');
  }

  // make queue consumption durable before releasing native delivery ownership
  private async write(value: StoredQueues): Promise<void> { await writePrivate(this.file, JSON.stringify(value)); }
}
