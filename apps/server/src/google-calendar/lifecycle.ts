import { z } from 'zod';
import { normalizeCalendarLabels } from './agent-labels.js';
import { createHash, randomBytes } from 'node:crypto';
import { open, readFile, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedPromptLifecycleV1, CompletionBaseline } from '../adapters/types.js';
import { queueReadyPrompt } from '../adapters/codex-turns.js';
import { readBounded, writePrivate } from '../settings/files.js';
import { run, tmuxBinary } from '../tmux/command.js';
import type { CalendarAdmissionOwner, CalendarAdmissionPointer, CalendarCaptureSink, CalendarLabels } from './contracts.js';

type PromptLifecycleAdmission = { id: string; agentId: string; kind: string; submittedAt: string; transport?: 'tmux' | 'structured' };
type PromptLifecycleIntent = PromptLifecycleAdmission & {
  prompt: string;
  baseline?: CompletionBaseline;
  socketFingerprint: string;
  socketPath: string;
  paneId: string;
  processId?: number;
  sentAt: string;
};

type StructuredLifecycleIdentity = {
  activityId: string;
  agentId: string;
  kind: 'codex' | 'omx';
  processProofId: string;
  holderPid: number;
  holderStartTime: string;
  processGeneration: number;
  conversationId: string;
  turnId: string;
  at: string;
};

export type StructuredCalendarLifecycleEvent = StructuredLifecycleIdentity & (
  | { type: 'started' }
  | { type: 'question-opened' | 'question-resolved'; requestId: string | number; itemId: string }
  | { type: 'settled'; outcome: 'done' | 'cancelled' | 'failed' }
);
export type StructuredCalendarTerminalEvent = Extract<StructuredCalendarLifecycleEvent, { type: 'settled' }>;
export type StructuredCalendarStartEvent = Extract<StructuredCalendarLifecycleEvent, { type: 'started' }>;
export type StructuredCalendarQuestionEvent = Extract<StructuredCalendarLifecycleEvent, { type: 'question-opened' | 'question-resolved' }>;
export type StructuredCalendarUnavailableEvent = Omit<StructuredLifecycleIdentity, 'at'>;

export type PromptCalendarLifecycle = {
  admit(input: PromptLifecycleAdmission): Promise<void>;
  beforeSend(input: PromptLifecycleIntent): Promise<{ arm?: string }>;
  observe(id: string, capability: ManagedPromptLifecycleV1 | undefined): Promise<void>;
  observeStructured(input: StructuredCalendarLifecycleEvent): Promise<void>;
  confirmStructuredStart?(input: StructuredCalendarStartEvent): Promise<boolean>;
  confirmStructuredQuestion?(input: StructuredCalendarQuestionEvent): Promise<boolean>;
  confirmStructuredTerminal?(input: StructuredCalendarTerminalEvent): Promise<boolean>;
  releaseStructuredTerminal?(input: StructuredCalendarTerminalEvent): Promise<void>;
  confirmStructuredUnavailable?(input: StructuredCalendarUnavailableEvent, released?: true, retryOnly?: true): Promise<boolean>;
  ownsStructuredActivity?(activityId: string, agentId: string): Promise<boolean>;
  pending(): Promise<Array<{ id: string; agentId: string; kind: string }>>;
  // allow older lifecycle adapters to omit recovery proof
  proveNoPendingWork?(agentId: string, unattempted?: ReadonlySet<string>): Promise<(() => boolean) | undefined>;
  handOver(fromAgentId: string, toAgentId: string, promptIds?: readonly string[]): Promise<void>;
  missing(id: string): Promise<void>;
  invalid(id: string, reason: string): Promise<void>;
};

type ClaudeLifecycleContract = { cliVersion: string; payloadContract: string };
type GoogleCalendarLifecycleOptions = {
  sink: CalendarCaptureSink;
  labels(agentId: string): Promise<CalendarLabels>;
  captureDisabled?: boolean;
  claudeCompatibility?: () => ClaudeLifecycleContract | undefined;
  claudeSpoolFile?: string;
  file?: string;
  now?: () => Date;
};

// bound private scalars without accepting control bytes or coercing untrusted values
const storedText = (maximum: number) => z.string().min(1).max(maximum).regex(/^[^\u0000-\u001f\u007f]+$/u);
// permit supplementary unicode while enforcing the display-scalar bound
const storedLabel = storedText(160).refine(value => [...value].length <= 80);
// require finite positive instants without inventing ordering from wall-clock values
const storedTime = storedText(64).refine(value => Number.isFinite(Date.parse(value)) && Date.parse(value) > 0);
const storedOrdinal = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const storedHash = z.string().regex(/^[a-f0-9]{64}$/u);
const storedProcessProofId = z.string().regex(/^proof_[a-f0-9]{24}$/u);
const storedProcessStart = z.string().min(1).max(32).regex(/^\d+$/u);
const storedProtocolId = z.union([storedText(256), storedOrdinal]);
// accept only the two supported completion checkpoints and closed reset identities
const storedBaseline = z.union([
  z.object({ rollout: storedText(4096), ordinal: storedOrdinal, resetPane: z.object({ pid: storedOrdinal.positive(), cwd: storedText(4096).optional() }).strict().optional() }).strict(),
  z.object({ cwd: storedText(4096), resetAt: storedOrdinal, ordinal: storedOrdinal }).strict()
]);
const storedLabels = z.object({ worktree: storedLabel, project: storedLabel.optional(), agent: storedLabel }).strict();
const storedCommonCorrelation = {
  id: storedText(256), agentId: storedText(256), kind: storedText(64), submittedAt: storedTime,
  labels: storedLabels,
  admitted: z.boolean(), terminal: z.boolean().optional(),
  receiptSignalled: z.boolean().optional(), startSignalled: z.boolean().optional(), questionSignalled: z.boolean().optional(), receiptObserved: z.boolean().optional(),
  sentAt: storedTime.optional(), startedAt: storedTime.optional(), questionAt: storedTime.optional(), finishedAt: storedTime.optional(), missingSince: storedTime.optional(),
  invalidReason: storedText(256).optional()
};
const storedTmuxCorrelationFields = {
  ...storedCommonCorrelation,
  promptFingerprint: storedHash.optional(), transportFingerprint: storedHash.optional(), processGeneration: storedHash.optional(),
  baseline: storedBaseline.optional(), source: z.enum(['codex-rollout', 'claude-hook']).optional(), parserVersion: z.literal(1).optional(),
  processId: storedOrdinal.positive().optional(), processStart: storedProcessStart.optional(),
  socketPath: storedText(4096).optional(), paneId: z.string().max(32).regex(/^%\d+$/u).optional(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{24}$/u).optional(),
  receiptOrdinal: storedOrdinal.optional(), startOrdinal: storedOrdinal.optional(), terminalOrdinal: storedOrdinal.optional(), turnId: storedText(256).optional()
};

// reject content-bearing fields and impossible pane evidence combinations on restore
const refineTmuxCorrelation = (row: z.infer<ReturnType<typeof z.object<typeof storedTmuxCorrelationFields>>>, context: z.RefinementCtx): void => {
  // keep rejection diagnostics independent of private persisted values
  const reject = () => context.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid_lifecycle_record' });
  const intent = [row.promptFingerprint, row.transportFingerprint, row.processGeneration, row.source, row.parserVersion, row.socketPath, row.paneId];
  // admission-only rows cannot contain partial transport or native checkpoints
  if (row.sentAt === undefined) {
    // reject partial evidence without an admitted transport identity
    if ([...intent, row.baseline, row.processId, row.processStart, row.nonce, row.startedAt, row.questionAt, row.finishedAt, row.receiptOrdinal, row.startOrdinal, row.terminalOrdinal, row.turnId].some(value => value !== undefined) || row.receiptObserved || row.receiptSignalled || row.startSignalled || row.questionSignalled) reject();
    return;
  }
  // every dispatched intent needs a complete fingerprint and transport identity
  if (intent.some(value => value === undefined) || row.processStart !== undefined && row.processId === undefined) reject();
  // managed Claude evidence cannot contain a native rollout checkpoint
  if (row.source === 'claude-hook') {
    // bind each managed arm to its exact process and nonce
    if (row.kind !== 'claude' || row.nonce === undefined || row.processId === undefined || row.processStart === undefined || [row.baseline, row.receiptOrdinal, row.startOrdinal, row.terminalOrdinal, row.turnId].some(value => value !== undefined)) reject();
  } else {
    // native evidence requires its exact matching checkpoint before acknowledgement
    if (row.kind === 'claude' || row.nonce !== undefined || row.receiptObserved && (row.baseline === undefined || row.receiptOrdinal === undefined) || row.startedAt !== undefined && (row.startOrdinal === undefined || row.turnId === undefined) || row.finishedAt !== undefined && row.terminalOrdinal === undefined) reject();
    // permit either receipt/start order but require distinct post-baseline checkpoints
    if (row.receiptOrdinal !== undefined && (row.baseline === undefined || row.receiptOrdinal <= row.baseline.ordinal) || row.startOrdinal !== undefined && (row.baseline === undefined || row.receiptOrdinal === undefined || row.startOrdinal <= row.baseline.ordinal || row.startOrdinal === row.receiptOrdinal) || row.terminalOrdinal !== undefined && (row.startOrdinal === undefined || row.receiptOrdinal === undefined || row.terminalOrdinal <= Math.max(row.startOrdinal, row.receiptOrdinal))) reject();
  }
  // persisted acknowledgements must have the evidence that made them safe to send
  if (row.receiptSignalled && !row.receiptObserved || row.startSignalled && (row.startedAt === undefined || !row.receiptSignalled) || row.questionSignalled && (row.questionAt === undefined || !row.startSignalled) || row.finishedAt !== undefined && row.startedAt === undefined) reject();
};
const storedCorrelation = z.object(storedTmuxCorrelationFields).strict().superRefine(refineTmuxCorrelation);
const storedTmuxCorrelation = z.object({ transport: z.literal('tmux'), ...storedTmuxCorrelationFields }).strict().superRefine(refineTmuxCorrelation);
const storedStructuredIdentity = {
  activityId: storedText(256), agentId: storedText(256), kind: z.enum(['codex', 'omx']), processProofId: storedProcessProofId,
  holderPid: storedOrdinal.positive(), holderStartTime: storedProcessStart, processGeneration: storedOrdinal,
  conversationId: storedText(256), turnId: storedText(256)
};
const storedStructuredUnavailable = z.object(storedStructuredIdentity).strict();
const storedStructuredAdmission = z.object({ agentId: storedText(256), kind: z.enum(['codex', 'omx']) }).strict();
const storedStructuredCorrelation = z.object({
  transport: z.literal('structured'),
  ...storedCommonCorrelation,
  kind: z.enum(['codex', 'omx']),
  processProofId: storedProcessProofId.optional(), holderPid: storedOrdinal.positive().optional(), holderStartTime: storedProcessStart.optional(), processGeneration: storedOrdinal.optional(),
  conversationId: storedText(256).optional(), turnId: storedText(256).optional(),
  requestId: storedProtocolId.optional(), itemId: storedText(256).optional(), questionResolvedAt: storedTime.optional(), outcome: z.enum(['done', 'cancelled', 'failed']).optional(),
  captureUnavailable: storedStructuredUnavailable.optional(),
  admittedAs: storedStructuredAdmission.optional(),
  suppressCapture: z.literal(true).optional(),
  terminalConfirmation: z.literal(true).optional()
}).strict().superRefine((row, context) => {
  // reject partial structured identities without native start evidence
  const reject = () => context.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid_lifecycle_record' });
  const identity = [row.processProofId, row.holderPid, row.holderStartTime, row.processGeneration, row.conversationId, row.turnId];
  // confirm absence without blessing a native timestamp or changing the exact admitted identity
  const unavailable = row.captureUnavailable;
  if (unavailable !== undefined && (row.finishedAt !== undefined || row.invalidReason !== undefined
    || unavailable.activityId !== row.id || unavailable.agentId !== row.agentId || unavailable.kind !== row.kind
    || row.sentAt !== undefined && !isDeepStrictEqual(identity, [unavailable.processProofId, unavailable.holderPid, unavailable.holderStartTime,
      unavailable.processGeneration, unavailable.conversationId, unavailable.turnId]))) reject();
  // preserve strict timestamped evidence until both owners acknowledge it
  if (row.terminalConfirmation === true && (unavailable !== undefined || row.finishedAt === undefined || row.invalidReason !== undefined)) reject();
  // admission-only rows contain no invented process or turn identity
  if (row.sentAt === undefined) {
    // keep every later phase absent until an exact start arrives
    if ([...identity, row.startedAt, row.questionAt, row.questionResolvedAt, row.finishedAt, row.requestId, row.itemId, row.outcome].some(value => value !== undefined) || row.receiptObserved || row.receiptSignalled || row.startSignalled || row.questionSignalled) reject();
    return;
  }
  // a started structured record has one complete exact native identity
  if (identity.some(value => value === undefined) || !row.receiptObserved || row.startedAt === undefined) reject();
  // question identity and phase must advance together
  if ((row.requestId === undefined) !== (row.itemId === undefined) || row.questionAt !== undefined && row.requestId === undefined || row.questionResolvedAt !== undefined && (row.questionAt === undefined || row.requestId === undefined)) reject();
  // terminal evidence always belongs to a started exact turn
  if ((row.finishedAt === undefined) !== (row.outcome === undefined)) reject();
  // a strict terminal receipt requires a fully acknowledged start and finish
  if (row.terminal === true && unavailable === undefined && (row.finishedAt === undefined || !row.startSignalled && row.suppressCapture !== true || row.invalidReason !== undefined)) reject();
  // local suppression always has exact terminal or unavailable evidence
  if (row.suppressCapture === true && row.terminalConfirmation !== true && unavailable === undefined) reject();
  // persisted acknowledgements must retain their exact evidence
  if (row.receiptSignalled && !row.receiptObserved || row.startSignalled && !row.receiptSignalled || row.questionSignalled && (row.questionAt === undefined || !row.startSignalled) || row.finishedAt !== undefined && row.startedAt === undefined) reject();
});
const storedStructuredEventFields = {
  ...storedStructuredIdentity, at: storedTime
};
const storedStructuredEvent = z.discriminatedUnion('type', [
  z.object({ ...storedStructuredEventFields, type: z.literal('started') }).strict(),
  z.object({ ...storedStructuredEventFields, type: z.literal('question-opened'), requestId: storedProtocolId, itemId: storedText(256) }).strict(),
  z.object({ ...storedStructuredEventFields, type: z.literal('question-resolved'), requestId: storedProtocolId, itemId: storedText(256) }).strict(),
  z.object({ ...storedStructuredEventFields, type: z.literal('settled'), outcome: z.enum(['done', 'cancelled', 'failed']) }).strict()
]);
type LegacyCorrelationRecord = z.infer<typeof storedCorrelation>;
type TmuxCorrelationRecord = z.infer<typeof storedTmuxCorrelation>;
type StructuredCorrelationRecord = z.infer<typeof storedStructuredCorrelation>;
type CorrelationRecord = TmuxCorrelationRecord | StructuredCorrelationRecord;

// match native evidence to the exact admitted and started turn
const matchesStructuredTurn = (record: CorrelationRecord | undefined, event: StructuredCalendarLifecycleEvent): record is StructuredCorrelationRecord => record?.transport === 'structured'
  && record.admitted && record.invalidReason === undefined && record.captureUnavailable === undefined && record.agentId === event.agentId && record.kind === event.kind && record.processProofId === event.processProofId
  && record.holderPid === event.holderPid && record.holderStartTime === event.holderStartTime && record.processGeneration === event.processGeneration
  && record.conversationId === event.conversationId && record.turnId === event.turnId && record.startedAt !== undefined;
// preserve the timestamp and result of an already observed terminal
const matchesStructuredTerminal = (record: CorrelationRecord | undefined, event: StructuredCalendarTerminalEvent): record is StructuredCorrelationRecord => matchesStructuredTurn(record, event)
  && (record.finishedAt === undefined || record.finishedAt === event.at && record.outcome === event.outcome);
// reject duplicate ownership before constructing a map
const uniqueRecords = (document: { records: Array<{ id: string }> }): boolean => new Set(document.records.map(record => record.id)).size === document.records.length;
const storedLifecycleV1 = z.object({ version: z.literal(1), records: z.array(storedCorrelation).max(10_000) }).strict().refine(uniqueRecords);
const storedLifecycleV2 = z.object({ version: z.literal(2), records: z.array(z.union([storedTmuxCorrelation, storedStructuredCorrelation])).max(10_000) }).strict().refine(uniqueRecords);
const storedLifecycle = z.union([storedLifecycleV1, storedLifecycleV2]);
type LifecycleDocumentV2 = z.infer<typeof storedLifecycleV2>;
type ClaudeJournal = {
  activityId?: unknown;
  nonce?: unknown;
  processGeneration?: unknown;
  state?: unknown;
  startedAt?: unknown;
  firstQuestionAt?: unknown;
  finishedAt?: unknown;
  contaminatedAt?: unknown;
  recordedAt?: unknown;
  expiresAt?: unknown;
  process?: { pid?: unknown; start?: unknown };
};

const maximumLifecycleBytes = 32 * 1024 * 1024;
const maximumClaudeSpoolBytes = 8 * 1024 * 1024;
const fingerprint = (value: string): string => createHash('sha256').update(value).digest('hex');

class CaptureStoreError extends Error {}

// persist exact native correlation without prompt content or filesystem paths
export class GoogleCalendarLifecycle implements PromptCalendarLifecycle {
  private readonly file: string;
  private readonly claudeSpoolFile: string;
  private readonly now: () => Date;
  private mutation = Promise.resolve();
  private records?: Map<string, CorrelationRecord>;

  // bind the optional capture sink and private lifecycle store
  constructor(private readonly options: GoogleCalendarLifecycleOptions) {
    this.file = options.file ?? process.env.RAC_GOOGLE_CALENDAR_LIFECYCLE_FILE ?? '.data/google-calendar-lifecycle.json';
    this.claudeSpoolFile = options.claudeSpoolFile ?? process.env.RAC_GOOGLE_CALENDAR_CLAUDE_SPOOL_FILE ?? join(dirname(this.file), 'google-calendar-claude-lifecycle.jsonl');
    this.now = options.now ?? (() => new Date());
  }

  // snapshot safe labels and provider policy at durable queue admission
  async admit(input: PromptLifecycleAdmission): Promise<void> {
    const { transport = 'tmux', ...admission } = input;
    let providerAdmitted = false;
    try {
      await this.serialize(async records => {
      // preserve one activity identity while allowing exact pre-start ownership handover
      const existing = records.get(admission.id);
      if (existing !== undefined) {
        providerAdmitted = existing.admitted;
        // transfer only an undispatched record of the same transport family
        if (existing.sentAt === undefined && !existing.terminal && existing.transport === transport
          && !(existing.transport === 'structured' && existing.captureUnavailable !== undefined)
          && (existing.agentId !== admission.agentId || existing.kind !== admission.kind)) {
          records.set(admission.id, { ...existing, agentId: admission.agentId, kind: admission.kind } as CorrelationRecord);
          await this.persist(records);
        }
        return;
      }
      // structured capture is reserved for native Codex-family Agents
      if (transport === 'structured' && admission.kind !== 'codex' && admission.kind !== 'omx') return;
      const labels = normalizeCalendarLabels(await this.options.labels(admission.agentId).catch(() => ({ worktree: 'Scratch', project: 'Scratch', agent: 'Agent' })), admission.kind);
      const admitted = await this.options.sink.admit({ ...admission, labels }).catch(() => false);
      // suppressions never occupy correlation storage
      if (!admitted) return;
      providerAdmitted = true;
      records.set(admission.id, { ...admission, transport, labels, admitted: true,
        ...(transport === 'structured' ? { admittedAs: { agentId: admission.agentId, kind: admission.kind } } : {}) } as CorrelationRecord);
      await this.persist(records);
      });
    } catch (error) {
      // compensate only a provider capture orphaned by local storage
      if (providerAdmitted && error instanceof CaptureStoreError) await this.compensate(admission.id);
    }
  }

  // durably pin intent before submit keys; failure degrades capture only
  async beforeSend(input: PromptLifecycleIntent): Promise<{ arm?: string }> {
    try {
      return await this.serialize(async records => {
      const current = records.get(input.id);
      // unsupported adapters and unadmitted activities remain inert
      if (current === undefined || !current.admitted || current.transport !== 'tmux') return {};
      if (input.kind !== 'claude' && input.baseline === undefined) {
        await this.fail(records, current, 'unsupported_lifecycle_contract');
        return {};
      }
      const promptFingerprint = fingerprint(input.prompt);
      const transportFingerprint = fingerprint(queueReadyPrompt(input.prompt));
      const processStart = input.processId === undefined ? undefined : await this.processStart(input.processId);
      const processGeneration = fingerprint(`${input.socketFingerprint}\0${input.paneId}\0${input.processId ?? ''}\0${processStart ?? ''}`);
      const claudeContract = input.kind === 'claude' ? this.options.claudeCompatibility?.() : undefined;
      const nonce = input.kind === 'claude' && claudeContract !== undefined && input.processId !== undefined && processStart !== undefined ? randomBytes(18).toString('base64url') : undefined;
      // no installed Claude version/payload fixture means production stays visibly unsupported
      if (input.kind === 'claude' && (claudeContract === undefined || nonce === undefined || input.processId === undefined || processStart === undefined)) {
        await this.fail(records, current, 'unsupported_lifecycle_contract');
        return {};
      }
      records.set(input.id, { ...current, agentId: input.agentId, kind: input.kind, promptFingerprint, transportFingerprint, ...(input.baseline === undefined ? {} : { baseline: structuredClone(input.baseline) }), processGeneration, source: input.kind === 'claude' ? 'claude-hook' : 'codex-rollout', parserVersion: 1, ...(input.processId === undefined ? {} : { processId: input.processId }), ...(processStart === undefined ? {} : { processStart }), socketPath: input.socketPath, paneId: input.paneId, ...(nonce === undefined ? {} : { nonce }), sentAt: input.sentAt });
      await this.persist(records);
      if (input.kind !== 'claude') return {};
      const arm = { v: 1, state: 'armed', activityId: input.id, nonce, promptFingerprint, paneId: input.paneId, processGeneration, contract: claudeContract, process: { pid: input.processId, start: processStart }, armedAt: input.sentAt, expiresAt: new Date(Date.parse(input.sentAt) + 30_000).toISOString() };
      return { arm: Buffer.from(JSON.stringify(arm)).toString('base64url') };
      });
    } catch (error) {
      // pre-key storage failures invalidate the exact admitted provider capture
      if (error instanceof CaptureStoreError) await this.compensate(input.id);
      return {};
    }
  }

  // reconcile only versioned exact native evidence
  async observe(id: string, capability: ManagedPromptLifecycleV1 | undefined): Promise<void> {
    await this.serialize(async records => {
      const current = records.get(id);
      // missing capabilities are explicit and never approximated from polling
      if (current === undefined || !current.admitted || current.terminal || current.transport === 'structured' && current.captureUnavailable !== undefined) return;
      if (current.invalidReason !== undefined) {
        await this.fail(records, current, current.invalidReason);
        return;
      }
      // retry persisted native evidence before touching a possibly truncated source tail
      await this.deliver(records, current);
      if (current.terminal || current.finishedAt !== undefined) return;
      // structured evidence arrives only through the exact validated callback
      if (current.transport === 'structured') return;
      if (current.kind === 'claude') {
        await this.observeClaude(records, current);
        return;
      }
      if (capability?.version !== 1 || !capability.compatible() || current.baseline === undefined || current.promptFingerprint === undefined || current.transportFingerprint === undefined) {
        await this.fail(records, current, 'unsupported_lifecycle_contract');
        return;
      }
      const evidence = await capability.inspect(current.baseline, { fingerprint: current.promptFingerprint, transportFingerprint: current.transportFingerprint }, {
        ...(current.receiptOrdinal === undefined ? {} : { receiptOrdinal: current.receiptOrdinal }),
        ...(current.startOrdinal === undefined ? {} : { startOrdinal: current.startOrdinal }),
        ...(current.turnId === undefined ? {} : { turnId: current.turnId }),
        ...(current.startedAt === undefined ? {} : { startedAt: current.startedAt })
      }).catch(() => ({ state: 'invalid' as const, reason: 'missing_lifecycle_evidence' as const }));
      // preserve native evidence before any optional-provider signal attempt
      if (evidence.state === 'invalid') {
        current.invalidReason = evidence.reason;
        await this.persist(records);
        await this.fail(records, current, evidence.reason);
        return;
      }
      const next = structuredClone(current);
      if (evidence.receiptOrdinal !== undefined) { next.receiptObserved = true; next.receiptOrdinal = evidence.receiptOrdinal; }
      if (evidence.startOrdinal !== undefined) next.startOrdinal = evidence.startOrdinal;
      if (evidence.turnId !== undefined) next.turnId = evidence.turnId;
      if (evidence.startedAt !== undefined) next.startedAt = evidence.startedAt;
      if (evidence.state === 'finished') { next.terminalOrdinal = evidence.terminalOrdinal; next.finishedAt = evidence.finishedAt; }
      // reject only this activity before malformed evidence can enter the durable document
      if (!storedTmuxCorrelation.safeParse(next).success) {
        await this.fail(records, current, 'missing_lifecycle_evidence');
        return;
      }
      Object.assign(current, next);
      const liveProcessStart = current.processId === undefined ? undefined : await this.processStart(current.processId);
      // a successful inspection on the exact live generation cancels absence aging
      if (current.processId !== undefined && liveProcessStart === current.processStart) current.missingSince = undefined;
      await this.persist(records);
      if (evidence.state === 'pending' && current.processId !== undefined && liveProcessStart !== current.processStart) {
        await this.markMissing(records, current);
        return;
      }
      await this.deliver(records, current);
    }).catch(() => undefined);
  }

  // reconcile one exact validated structured lifecycle event
  async observeStructured(input: StructuredCalendarLifecycleEvent): Promise<void> {
    const parsed = storedStructuredEvent.safeParse(input);
    // reject malformed internal callback data without retaining its fields
    if (!parsed.success) {
      const candidate = input as unknown;
      const activityId = typeof candidate === 'object' && candidate !== null && 'activityId' in candidate ? (candidate as { activityId?: unknown }).activityId : undefined;
      // invalidate only a bounded activity identity recoverable from the malformed callback
      if (storedText(256).safeParse(activityId).success) await this.invalid(activityId as string, 'missing_lifecycle_evidence');
      return;
    }
    await this.serialize(async records => {
      const event = parsed.data;
      const current = records.get(event.activityId);
      // replay after provider acknowledgement is inert
      if (current === undefined || !current.admitted || current.terminal || current.transport === 'structured' && current.captureUnavailable !== undefined) return;
      // retry a previously persisted failure before accepting new evidence
      if (current.invalidReason !== undefined) {
        await this.fail(records, current, current.invalidReason);
        return;
      }
      // never reinterpret transport or agent ownership from lifecycle evidence
      if (current.transport !== 'structured' || current.agentId !== event.agentId) {
        await this.fail(records, current, 'missing_lifecycle_evidence');
        return;
      }
      // an eligible pre-dispatch handover may change only the Codex-family kind
      if (current.kind !== event.kind) {
        if (event.type === 'started' && current.sentAt === undefined) current.kind = event.kind;
        else {
          await this.fail(records, current, 'missing_lifecycle_evidence');
          return;
        }
      }
      const exactTurn = current.sentAt !== undefined
        && current.processProofId === event.processProofId
        && current.holderPid === event.holderPid
        && current.holderStartTime === event.holderStartTime
        && current.processGeneration === event.processGeneration
        && current.conversationId === event.conversationId
        && current.turnId === event.turnId;
      // exact replays after terminal evidence only retry provider acknowledgement
      if (current.finishedAt !== undefined && exactTurn) {
        const sameTerminal = event.type === 'settled' && current.outcome === event.outcome;
        const sameQuestion = (event.type === 'question-opened' || event.type === 'question-resolved') && current.requestId === event.requestId && current.itemId === event.itemId;
        if (event.type === 'started' || sameTerminal || sameQuestion) {
          await this.deliver(records, current);
          return;
        }
      }
      // only the exact native start may establish the correlation
      if (event.type === 'started') {
        if (current.sentAt === undefined) Object.assign(current, {
          processProofId: event.processProofId, holderPid: event.holderPid, holderStartTime: event.holderStartTime,
          processGeneration: event.processGeneration, conversationId: event.conversationId, turnId: event.turnId,
          sentAt: event.at, receiptObserved: true, startedAt: event.at
        });
        else if (!exactTurn) {
          await this.fail(records, current, 'missing_lifecycle_evidence');
          return;
        }
      } else {
        // later phases cannot create a synthetic start or replace its identity
        if (!exactTurn || current.startedAt === undefined || current.finishedAt !== undefined) {
          await this.fail(records, current, 'missing_lifecycle_evidence');
          return;
        }
        // capture only the first exact question request
        if (event.type === 'question-opened') {
          if (current.requestId === undefined) Object.assign(current, { requestId: event.requestId, itemId: event.itemId, questionAt: event.at });
          else if ((current.requestId !== event.requestId || current.itemId !== event.itemId) && current.questionResolvedAt === undefined) {
            await this.fail(records, current, 'missing_lifecycle_evidence');
            return;
          }
        }
        // resolve the first captured request and ignore later pairs after its resolution
        if (event.type === 'question-resolved' && current.questionResolvedAt === undefined) {
          if (current.requestId !== event.requestId || current.itemId !== event.itemId || current.questionAt === undefined) {
            await this.fail(records, current, 'missing_lifecycle_evidence');
            return;
          }
          current.questionResolvedAt ??= event.at;
        }
        // settle only the exact started turn
        if (event.type === 'settled') Object.assign(current, { finishedAt: event.at, outcome: event.outcome });
      }
      // validate the complete next record before publication
      if (!storedStructuredCorrelation.safeParse(current).success) {
        await this.fail(records, current, 'missing_lifecycle_evidence');
        return;
      }
      await this.persist(records);
      await this.deliver(records, current);
    }).catch(() => undefined);
  }

  // list dispatched durable correlations independently of process-local prompt phases
  async pending(): Promise<Array<{ id: string; agentId: string; kind: string }>> {
    // wait for prior writes without invalidating idle evidence
    return await this.mutation.then(async () => [...(await this.load()).values()]
      .filter(record => record.admitted && !record.terminal && (record.sentAt !== undefined || record.invalidReason !== undefined))
      .map(record => ({ id: record.id, agentId: record.agentId, kind: record.kind }))).catch(() => []);
  }

  // distinguish intentional suppression from an unavailable admission lookup
  async ownsStructuredActivity(activityId: string, agentId: string): Promise<boolean> {
    return await this.serialize(async records => {
      const record = records.get(activityId);
      return record?.transport === 'structured' && record.agentId === agentId && record.admitted && !record.terminal
        && record.invalidReason === undefined && record.captureUnavailable === undefined && record.terminalConfirmation === undefined;
    });
  }

  // replay the original start before attempting the matching guarded terminal
  async confirmStructuredStart(input: StructuredCalendarStartEvent): Promise<boolean> {
    const parsed = storedStructuredEvent.safeParse(input);
    // malformed evidence cannot authorize or invalidate a capture
    if (!parsed.success || parsed.data.type !== 'started') return false;
    const event = parsed.data;
    return await this.serialize(async records => {
      const current = records.get(event.activityId);
      // preserve unrelated or unavailable ownership
      if (current?.transport !== 'structured' || !current.admitted || current.agentId !== event.agentId
        || current.invalidReason !== undefined || current.captureUnavailable !== undefined) return false;
      const binding = current.sentAt === undefined;
      const localOnly = this.options.captureDisabled || current.suppressCapture;
      // bind the native kind at dispatch after a pre-dispatch handover
      if (binding) {
        Object.assign(current, { kind: event.kind, processProofId: event.processProofId, holderPid: event.holderPid, holderStartTime: event.holderStartTime,
          processGeneration: event.processGeneration, conversationId: event.conversationId, turnId: event.turnId,
          sentAt: event.at, startedAt: event.at, receiptObserved: true });
      // once bound, only the exact native start can replay
      } else if (!matchesStructuredTurn(current, event) || current.sentAt !== event.at || current.startedAt !== event.at) return false;
      // publish new evidence and confirm its durability when capture stays local
      if (binding || localOnly) await this.persist(records);
      // a retried start must never deliver or prune a saved terminal receipt
      if (localOnly) return true;
      await this.deliverStart(records, current);
      // a visible row from a previous failed directory sync still needs durable confirmation
      if (current.startSignalled !== true) return false;
      await this.persist(records);
      return true;
    }).catch(() => false);
  }

  // retain the exact first question without invalidating an unavailable start
  async confirmStructuredQuestion(input: StructuredCalendarQuestionEvent): Promise<boolean> {
    const parsed = storedStructuredEvent.safeParse(input);
    // reject evidence outside the guarded question contract
    if (!parsed.success || parsed.data.type !== 'question-opened' && parsed.data.type !== 'question-resolved') return false;
    const event = parsed.data;
    return await this.serialize(async records => {
      const current = records.get(event.activityId);
      // only a confirmed start can own question evidence
      if (!matchesStructuredTurn(current, event) || !this.options.captureDisabled && current.suppressCapture !== true && current.startSignalled !== true) return false;
      // record the first question once and require the same coordinates on replay
      if (event.type === 'question-opened' && current.questionAt === undefined && current.finishedAt === undefined) {
        Object.assign(current, { requestId: event.requestId, itemId: event.itemId, questionAt: event.at });
      }
      // unrelated questions cannot mutate this activity
      if (current.requestId !== event.requestId || current.itemId !== event.itemId || current.questionAt === undefined) return false;
      // bind the matching resolution before accepting later terminal evidence
      if (event.type === 'question-resolved' && current.finishedAt === undefined) current.questionResolvedAt ??= event.at;
      // do not change recorded evidence, including after terminal replay
      if ((event.type === 'question-opened' ? current.questionAt : current.questionResolvedAt) !== event.at) return false;
      await this.persist(records);
      // disabled capture retains ordering locally without signalling the provider
      if (this.options.captureDisabled || current.suppressCapture) return true;
      await this.deliverQuestion(records, current);
      return current.questionSignalled === true;
    }).catch(() => false);
  }

  // keep an exact terminal receipt until the native owner durably releases its correlation
  async confirmStructuredTerminal(input: StructuredCalendarTerminalEvent): Promise<boolean> {
    const parsed = storedStructuredEvent.safeParse(input);
    // malformed or mismatched evidence cannot invalidate a guarded activity
    if (!parsed.success || parsed.data.type !== 'settled') return false;
    const event = parsed.data;
    return await this.serialize(async records => {
      const current = records.get(event.activityId);
      // do not infer acknowledged completion from a missing row
      if (!matchesStructuredTerminal(current, event)) return false;
      // after reload the exact terminal can be acknowledged without repeating the sink call
      if (current.terminal === true) {
        await this.persist(records);
        return true;
      }
      current.finishedAt = event.at;
      current.outcome = event.outcome;
      current.terminalConfirmation = true;
      await this.persist(records);
      return await this.deliver(records, current, true);
    }).catch(() => false);
  }

  // remove a terminal receipt only after the original holder has durably released it
  async releaseStructuredTerminal(input: StructuredCalendarTerminalEvent): Promise<void> {
    await this.serialize(async records => {
      const current = records.get(input.activityId);
      // ignore stale or incomplete release attempts
      if (!matchesStructuredTerminal(current, input) || current.terminal !== true) return;
      records.delete(input.activityId);
      await this.persist(records);
    }).catch(() => undefined);
  }

  // retire only an exact old capture whose end timestamp cannot be proved
  async confirmStructuredUnavailable(input: StructuredCalendarUnavailableEvent, released?: true, retryOnly?: true): Promise<boolean> {
    const parsed = storedStructuredUnavailable.safeParse(input);
    if (!parsed.success) return false;
    const event = parsed.data;
    return await this.serialize(async records => {
      const current = records.get(event.activityId);
      // a sink activity alone cannot prove the original process and turn identity
      if (current === undefined) return false;
      if (current.transport !== 'structured' || !current.admitted || current.agentId !== event.agentId
        || current.sentAt !== undefined && (current.kind !== event.kind || current.processProofId !== event.processProofId || current.holderPid !== event.holderPid
          || current.holderStartTime !== event.holderStartTime || current.processGeneration !== event.processGeneration
          || current.conversationId !== event.conversationId || current.turnId !== event.turnId)
        || current.captureUnavailable !== undefined && !isDeepStrictEqual(current.captureUnavailable, event)) return false;
      // retries can resume only an exact transition already begun
      if (retryOnly === true && current.captureUnavailable === undefined && current.terminalConfirmation !== true) return false;
      // delete the tombstone only after the native owner durably releases its copy
      if (released === true) {
        if (!current.terminal || current.kind !== event.kind) return false;
        records.delete(event.activityId);
        await this.persist(records);
        return true;
      }
      if (current.terminal) {
        if (current.kind !== event.kind) return false;
        // confirm the tombstone before letting its native owner retire
        await this.persist(records);
        return true;
      }
      // keep and deliver existing native finish evidence with its original timestamp
      if (current.finishedAt !== undefined) {
        current.terminalConfirmation = true;
        delete current.invalidReason;
        await this.persist(records);
        return await this.deliver(records, current, true);
      }
      const owner = await this.admissionOwner(current);
      // a transferred admission can bind its native kind before any start was recorded
      if (owner === undefined || current.kind !== event.kind && owner.agentId === current.agentId) return false;
      // bind the exact native owner before the sink can publish unavailable evidence
      if (current.captureUnavailable === undefined) {
        current.kind = event.kind;
        current.captureUnavailable = event;
        delete current.invalidReason;
      }
      // retain the disabled disposition through a later configuration change
      if (this.options.captureDisabled) current.suppressCapture = true;
      // revalidate durable ownership before acknowledging a readable marker
      await this.persist(records);
      const confirmed = current.suppressCapture
        ? await this.options.sink.suppressRetained?.({ id: current.id, submittedAt: current.submittedAt, ...owner })
        : await this.options.sink.confirmUnavailable?.({ id: current.id, ...owner });
      if (confirmed !== true) return false;
      current.terminal = true;
      await this.persist(records);
      return true;
    }).catch(() => false);
  }

  // distinguish unreadable storage from a scope with no admitted activity
  async proveNoPendingWork(agentId: string, unattempted?: ReadonlySet<string>): Promise<(() => boolean) | undefined> {
    const boundary = this.mutation;
    await boundary;
    const records = await this.readDisk();
    // count unfinished activity in both the durable and process-owned snapshots
    const hasPending = (source: Map<string, CorrelationRecord>) => [...source.values()].some(record => record.agentId === agentId && record.admitted && !record.terminal
      && !(unattempted?.has(record.id) && record.sentAt === undefined && record.invalidReason === undefined
        && (record.transport !== 'structured' || record.captureUnavailable === undefined && record.terminalConfirmation !== true)));
    // only proved unsent admissions can coexist with an idle owner
    if (hasPending(records) || this.records !== undefined && hasPending(this.records) || this.mutation !== boundary) return undefined;
    return () => this.mutation === boundary;
  }

  // transfer only work that has not acquired a native dispatch generation
  async handOver(fromAgentId: string, toAgentId: string, promptIds?: readonly string[]): Promise<void> {
    const exact = promptIds === undefined ? undefined : new Set(promptIds);
    // callers without a transfer receipt retain best-effort behavior
    const moved = this.serialize(async records => {
      let changed = false;
      let destinationRetained = false;
      // retain active correlations on their old exact process
      for (const [id, record] of records) {
        if (exact !== undefined && !exact.has(id)) continue;
        // a replay must durably acknowledge an already visible transfer
        if (exact !== undefined && record.agentId === toAgentId) destinationRetained = true;
        if (record.agentId !== fromAgentId || record.sentAt !== undefined || record.terminal || record.transport === 'structured' && record.captureUnavailable !== undefined) continue;
        records.set(id, { ...record, agentId: toAgentId } as CorrelationRecord);
        changed = true;
      }
      if (changed || destinationRetained) await this.persist(records);
    });
    if (exact === undefined) await moved.catch(() => undefined);
    else await moved;
  }

  // record one absent owner without guessing a stop instant
  async missing(id: string): Promise<void> {
    await this.serialize(async records => {
      const current = records.get(id);
      if (current !== undefined && !current.terminal && !(current.transport === 'structured' && (current.captureUnavailable !== undefined || current.terminalConfirmation === true))) await this.markMissing(records, current);
    }).catch(() => undefined);
  }

  // report bounded invalid evidence without affecting prompt execution
  async invalid(id: string, reason: string): Promise<void> {
    await this.serialize(async records => {
      const current = records.get(id);
      if (current !== undefined && !current.terminal && !(current.transport === 'structured' && (current.captureUnavailable !== undefined || current.terminalConfirmation === true))) await this.fail(records, current, reason);
    }).catch(() => undefined);
  }

  // serialize one private state mutation
  private async serialize<T>(operation: (records: Map<string, CorrelationRecord>) => Promise<T>): Promise<T> {
    const result = this.mutation.then(async () => {
      const stored = await this.load();
      const working = new Map([...stored].map(([id, record]) => [id, structuredClone(record)]));
      return operation(working);
    });
    this.mutation = result.then(() => undefined, () => undefined);
    return await result;
  }

  // load one bounded versioned document
  private async load(): Promise<Map<string, CorrelationRecord>> {
    // reuse an already published snapshot
    if (this.records !== undefined) return this.records;
    const records = await this.readDisk();
    return this.records ??= records;
  }

  // validate the durable file without publishing a snapshot
  private async readDisk(): Promise<Map<string, CorrelationRecord>> {
    try {
      const raw = await readBounded(this.file, true, true, maximumLifecycleBytes);
      // treat a missing file as an unused lifecycle store
      if (raw === undefined) return new Map();
      // validate the entire document before allowing any correlation or evidence lookup
      const parsed = storedLifecycle.parse(JSON.parse(raw));
      // keep v1 bytes authoritative until a later successful serialized mutation
      const records: CorrelationRecord[] = parsed.version === 1
        ? parsed.records.map((record: LegacyCorrelationRecord) => ({ ...record, transport: 'tmux' as const }))
        : parsed.records;
      return new Map(records.map(record => [record.id, record]));
    } catch (error) {
      throw error instanceof CaptureStoreError ? error : new CaptureStoreError('capture_store_unavailable', { cause: error });
    }
  }

  // atomically publish sanitized correlation state
  private async persist(records: Map<string, CorrelationRecord>): Promise<void> {
    try {
      await this.writeRecords(records);
      this.records = new Map([...records].map(([id, record]) => [id, structuredClone(record)]));
    } catch (error) {
      throw error instanceof CaptureStoreError ? error : new CaptureStoreError('capture_store_unavailable', { cause: error });
    }
  }

  // write one bounded private document without publishing an in-memory snapshot
  private async writeRecords(records: Map<string, CorrelationRecord>): Promise<void> {
    const document = storedLifecycleV2.parse({ version: 2, records: [...records.values()] } satisfies LifecycleDocumentV2);
    const value = `${JSON.stringify(document)}\n`;
    if (Buffer.byteLength(value) > maximumLifecycleBytes) throw new CaptureStoreError('capture_store_unavailable');
    await writePrivate(this.file, value);
  }

  // terminalize one invalid correlation exactly once
  private async fail(records: Map<string, CorrelationRecord>, current: CorrelationRecord, reason: string): Promise<void> {
    current.invalidReason = reason;
    records.set(current.id, current);
    await this.persist(records);
    await this.clearClaudeArm(current);
    await this.options.sink.signal({ id: current.id, type: 'invalid', reason });
    await this.compactClaudeSpool(current);
    // prune only after the provider durably acknowledges terminal evidence
    records.delete(current.id);
    await this.persist(records);
  }

  // advance only the sent and started receipts before later activity phases
  private async deliverStart(records: Map<string, CorrelationRecord>, current: CorrelationRecord): Promise<void> {
    if (current.receiptObserved && !current.receiptSignalled) {
      await this.options.sink.signal({ id: current.id, type: 'sent', at: current.sentAt });
      current.receiptSignalled = true;
      await this.persist(records);
    }
    if (current.startedAt !== undefined && !current.startSignalled) {
      const labels = normalizeCalendarLabels(await this.options.labels(current.agentId).catch(() => current.labels), current.kind);
      current.labels = labels;
      await this.persist(records);
      await this.options.sink.signal({ id: current.id, type: 'started', at: current.startedAt, labels });
      current.startSignalled = true;
      await this.persist(records);
    }
  }

  // publish the first question before a terminal can be acknowledged
  private async deliverQuestion(records: Map<string, CorrelationRecord>, current: CorrelationRecord): Promise<void> {
    // a recorded question cannot outrun the durable start acknowledgement
    if (current.startSignalled && current.questionAt !== undefined && !current.questionSignalled) {
      await this.options.sink.signal({ id: current.id, type: 'question', at: current.questionAt });
      current.questionSignalled = true;
      await this.persist(records);
    }
  }

  // recover the original identity of a preexisting lifecycle row from the sink
  private async admissionOwner(current: StructuredCorrelationRecord): Promise<CalendarAdmissionOwner | undefined> {
    if (current.admittedAs !== undefined) return current.admittedAs;
    const pointer: CalendarAdmissionPointer = { id: current.id, submittedAt: current.submittedAt };
    const owner = this.options.sink.retainedAdmission === undefined ? { agentId: current.agentId, kind: current.kind }
      : await this.options.sink.retainedAdmission(pointer);
    const parsed = storedStructuredAdmission.safeParse(owner);
    if (!parsed.success) return undefined;
    current.admittedAs = parsed.data;
    return current.admittedAs;
  }

  // advance provider state only after each durable sink acknowledgement
  private async deliver(records: Map<string, CorrelationRecord>, current: CorrelationRecord, confirmTerminal = false): Promise<boolean> {
    // disabled recovery closes exact retained evidence without queuing an event
    if (current.transport === 'structured' && current.terminalConfirmation === true && (this.options.captureDisabled || current.suppressCapture)) {
      const owner = await this.admissionOwner(current);
      if (owner === undefined) return false;
      current.suppressCapture = true;
      await this.persist(records);
      if (await this.options.sink.suppressRetained?.({ id: current.id, submittedAt: current.submittedAt, ...owner }) !== true) return false;
      current.terminal = true;
      await this.persist(records);
      return true;
    }
    await this.deliverStart(records, current);
    await this.deliverQuestion(records, current);
    if (current.finishedAt !== undefined && !current.terminal) {
      // strict callers retain exact sink and lifecycle evidence for restart retry
      if (confirmTerminal || current.transport === 'structured' && current.terminalConfirmation === true) {
        const confirmed = await this.options.sink.confirmFinished?.({ id: current.id, at: current.finishedAt,
          ...(current.questionAt === undefined ? {} : { questionAt: current.questionAt }) });
        // a missing capability or failed sink cannot acknowledge this terminal
        if (confirmed !== true) return false;
        current.terminal = true;
        await this.persist(records);
        return true;
      }
      await this.options.sink.signal({ id: current.id, type: 'finished', at: current.finishedAt });
      await this.compactClaudeSpool(current);
      // acknowledged terminal captures no longer occupy correlation storage
      records.delete(current.id);
      await this.persist(records);
    }
    return false;
  }

  // invalidate one provider capture after local correlation storage fails
  private async compensate(id: string): Promise<void> {
    await this.options.sink.signal({ id, type: 'invalid', reason: 'capture_store_unavailable' }).catch(() => undefined);
  }

  // remove acknowledged exact Claude records without discarding other pending evidence
  private async compactClaudeSpool(current: CorrelationRecord): Promise<void> {
    if (current.transport !== 'tmux' || current.kind !== 'claude' || current.nonce === undefined || current.processGeneration === undefined) return;
    const lock = `${this.claudeSpoolFile}.lock`;
    let lockFile: Awaited<ReturnType<typeof open>> | undefined;
    try {
      try { lockFile = await open(lock, 'wx', 0o600); } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw error;
        const age = this.now().getTime() - await stat(lock).then(value => value.mtimeMs);
        // never remove a live producer lock
        if (age <= 5_000) throw new CaptureStoreError('capture_store_unavailable');
        await unlink(lock);
        lockFile = await open(lock, 'wx', 0o600);
      }
      const raw = await readBounded(this.claudeSpoolFile, true, true, maximumClaudeSpoolBytes);
      if (raw === undefined) return;
      const retained = raw.split('\n').filter(line => {
        if (line === '') return false;
        let candidate: ClaudeJournal;
        try { candidate = JSON.parse(line) as ClaudeJournal; } catch { return true; }
        return !this.exactClaudeJournal(candidate, current);
      });
      await writePrivate(this.claudeSpoolFile, retained.length === 0 ? '' : `${retained.join('\n')}\n`);
    } catch (error) {
      throw error instanceof CaptureStoreError ? error : new CaptureStoreError('capture_store_unavailable', { cause: error });
    } finally {
      // release only a lock acquired by this collector
      if (lockFile !== undefined) {
        await lockFile.close().catch(() => undefined);
        await unlink(lock).catch(() => undefined);
      }
    }
  }

  // read one Linux process start token for generation-safe Claude arms
  private async processStart(pid: number): Promise<string | undefined> {
    const root = process.env.RAC_HOST_PROC ?? '/proc';
    const raw = await readFile(`${root}/${pid}/stat`, 'utf8').catch(() => undefined);
    const close = raw?.lastIndexOf(')') ?? -1;
    if (close < 0) return undefined;
    const fields = raw!.slice(close + 2).split(' ');
    const start = fields[19];
    return start !== undefined && /^\d+$/u.test(start) && fields[0] !== 'Z' && fields[0] !== 'X' ? start : undefined;
  }

  // consume the durable spool and pane journal for the exact Claude generation
  private async observeClaude(records: Map<string, CorrelationRecord>, current: TmuxCorrelationRecord): Promise<void> {
    if (current.socketPath === undefined || current.paneId === undefined || current.nonce === undefined) return;
    const [spooled, pane] = await Promise.all([this.claudeSpoolJournal(current), this.claudePaneJournal(current)]);
    const candidates = [spooled, pane].filter((journal): journal is ClaudeJournal => journal !== undefined);
    const journal = candidates.sort((left, right) => this.claudeJournalTime(left) - this.claudeJournalTime(right)).at(-1);
    // stale or malformed journals cannot keep an old activity pending forever
    if (journal === undefined) {
      const arm = await this.claudePaneArm(current);
      const liveStart = current.processId === undefined ? undefined : await this.processStart(current.processId);
      const exactLiveProcess = liveStart !== undefined && liveStart === current.processStart;
      const unexpiredArm = arm?.state === 'armed' && typeof arm.expiresAt === 'string' && Date.parse(arm.expiresAt) >= this.now().getTime();
      // a still-live exact pre-submit arm remains within its bounded acceptance window
      if (exactLiveProcess && unexpiredArm) {
        await this.clearMissing(records, current);
        return;
      }
      await this.markMissing(records, current);
      return;
    }
    if (journal.state === 'invalid') { await this.fail(records, current, 'missing_lifecycle_evidence'); return; }
    const processStart = current.processId === undefined ? undefined : await this.processStart(current.processId);
    // only an exact terminal journal survives process exit or replacement
    if (journal.state !== 'terminal' && (processStart === undefined || processStart !== current.processStart)) {
      await this.markMissing(records, current);
      return;
    }
    if (typeof journal.startedAt === 'string') { current.receiptObserved = true; current.startedAt = journal.startedAt; }
    if (typeof journal.firstQuestionAt === 'string') current.questionAt = journal.firstQuestionAt;
    if (journal.state === 'terminal' && typeof journal.finishedAt === 'string') current.finishedAt = journal.finishedAt;
    await this.persist(records);
    // active evidence still requires the exact nonce authority in the live pane
    if (journal.state === 'active') {
      const activeArm = await this.claudePaneArm(current);
      if (activeArm?.state !== 'active') {
        await this.markMissing(records, current);
        return;
      }
    }
    // only terminal evidence or a validated live arm cancels absence aging
    await this.clearMissing(records, current);
    await this.deliver(records, current);
  }

  // read the last exact sanitized journal from the private host-visible spool
  private async claudeSpoolJournal(current: TmuxCorrelationRecord): Promise<ClaudeJournal | undefined> {
    const raw = await readBounded(this.claudeSpoolFile, true, true, maximumClaudeSpoolBytes).catch(() => undefined);
    // reject an unrotated or externally replaced spool rather than reading without bounds
    if (raw === undefined) return undefined;
    const lines = raw.trimEnd().split('\n');
    // scan newest-first for this opaque activity identity
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      let candidate: ClaudeJournal;
      try { candidate = JSON.parse(lines[index]!) as ClaudeJournal; } catch { continue; }
      if (this.exactClaudeEvidence(candidate, current)) return candidate;
    }
    return undefined;
  }

  // decode one managed option from the exact socket and pane
  private async claudePaneOption(current: TmuxCorrelationRecord, option: '@rac_calendar_journal' | '@rac_calendar_arm'): Promise<ClaudeJournal | undefined> {
    // keep absent pane coordinates outside the tmux command boundary
    if (current.socketPath === undefined || current.paneId === undefined) return undefined;
    const shown = await run(tmuxBinary(), ['-S', current.socketPath, 'show-options', '-p', '-v', '-t', current.paneId, option]).catch(() => undefined);
    // reject failed commands and absent option bytes before decoding
    if (shown === undefined || shown.code !== 0 || shown.stdout.trim() === '') return undefined;
    try {
      const candidate: unknown = JSON.parse(Buffer.from(shown.stdout.trim(), 'base64url').toString('utf8'));
      // malformed objects cannot supply journal evidence or an arm nonce
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
      return candidate as ClaudeJournal;
    } catch { return undefined; }
  }

  // read one exact pane journal without treating stale bytes as current evidence
  private async claudePaneJournal(current: TmuxCorrelationRecord): Promise<ClaudeJournal | undefined> {
    const candidate = await this.claudePaneOption(current, '@rac_calendar_journal');
    return candidate !== undefined && this.exactClaudeEvidence(candidate, current) ? candidate : undefined;
  }

  // read the current exact arm used to distinguish a live pre-submit wait from stale evidence
  private async claudePaneArm(current: TmuxCorrelationRecord): Promise<ClaudeJournal | undefined> {
    const candidate = await this.claudePaneOption(current, '@rac_calendar_arm');
    return candidate !== undefined && this.exactClaudeJournal(candidate, current) && (candidate.state === 'armed' || candidate.state === 'active') ? candidate : undefined;
  }

  // require all opaque correlation keys before accepting hook bytes
  private exactClaudeJournal(journal: ClaudeJournal, current: TmuxCorrelationRecord): boolean {
    return journal.activityId === current.id && journal.nonce === current.nonce && journal.processGeneration === current.processGeneration;
  }

  // accept only finite timestamped states emitted by the pinned helper protocol
  private exactClaudeEvidence(journal: ClaudeJournal, current: TmuxCorrelationRecord): boolean {
    if (!this.exactClaudeJournal(journal, current)) return false;
    if (journal.state === 'invalid') return this.validClaudeTime(journal.contaminatedAt) || this.validClaudeTime(journal.recordedAt);
    if (!this.validClaudeTime(journal.startedAt)) return false;
    // an optional question uses the same persisted instant predicate in either state
    if (journal.firstQuestionAt !== undefined && (!this.validClaudeTime(journal.firstQuestionAt) || Date.parse(journal.firstQuestionAt) < Date.parse(journal.startedAt))) return false;
    if (journal.state === 'active') return true;
    return journal.state === 'terminal' && this.validClaudeTime(journal.finishedAt) && Date.parse(journal.finishedAt) >= Date.parse(journal.startedAt);
  }

  // recognize one finite hook timestamp
  private validClaudeTime(value: unknown): value is string {
    return storedTime.safeParse(value).success;
  }

  // compare sanitized hook records by their latest lifecycle instant
  private claudeJournalTime(journal: ClaudeJournal): number {
    const value = journal.finishedAt ?? journal.firstQuestionAt ?? journal.startedAt ?? journal.contaminatedAt ?? journal.recordedAt;
    return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0;
  }

  // cancel bounded absence aging after exact live evidence returns
  private async clearMissing(records: Map<string, CorrelationRecord>, current: CorrelationRecord): Promise<void> {
    if (current.missingSince === undefined) return;
    current.missingSince = undefined;
    await this.persist(records);
  }

  // bound native and managed process disappearance before declaring missing evidence
  private async markMissing(records: Map<string, CorrelationRecord>, current: CorrelationRecord): Promise<void> {
    const now = this.now();
    current.missingSince ??= now.toISOString();
    await this.persist(records);
    if (now.getTime() - Date.parse(current.missingSince) < 10 * 60_000) return;
    current.invalidReason = 'missing_lifecycle_evidence';
    await this.persist(records);
    await this.fail(records, current, current.invalidReason);
  }

  // clear only the exact Claude generation this activity armed
  private async clearClaudeArm(current: CorrelationRecord): Promise<void> {
    if (current.transport !== 'tmux' || current.kind !== 'claude' || current.socketPath === undefined || current.paneId === undefined || current.nonce === undefined) return;
    const binary = tmuxBinary();
    const arm = await this.claudePaneOption(current, '@rac_calendar_arm');
    // retain the arm when current option bytes cannot establish its identity
    if (arm === undefined) return;
    if (arm.nonce === current.nonce) await run(binary, ['-S', current.socketPath, 'set-option', '-p', '-t', current.paneId, '-u', '@rac_calendar_arm']).catch(() => undefined);
  }
}
