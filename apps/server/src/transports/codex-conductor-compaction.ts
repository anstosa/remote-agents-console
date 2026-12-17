import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, fstatSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, opendir, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { writePrivate } from '../settings/files.js';
import { codexConductorContextSource } from './codex-conductor-context.js';
import { codexHistoricalCheckpointBytes, parseCodexHistoricalCheckpoint } from './codex-conductor-handoff.js';
export type { CodexHistoricalCheckpoint } from './codex-conductor-handoff.js';

const file = 'compaction.json';
const lockFile = 'compaction.lock';
const temporary = /^compaction\.json\.[a-f0-9]{16}\.tmp$/u;
const maxCheckpointBytes = codexHistoricalCheckpointBytes;
const maxJournalBytes = 96 * 1024;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const identifier = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f\p{Cs}]+$/u);
const revision = z.number().int().nonnegative().safe();
const generation = z.string().uuid();
const requestId = z.string().max(80).regex(/^rac-conductor-[1-9][0-9]{0,15}-[1-9][0-9]{0,15}$/u);
const scopeSchema = z.object({ ownerAgentId: identifier, placeId: identifier, threadId: identifier, accountDigest: digest, model: identifier, effort: identifier }).strict();
const holderSchema = z.object({ holderId: identifier, generation: identifier, controllerEpoch: revision.positive() }).strict();
const frontierSchema = z.object({ revision, cursor: revision, historyDigest: digest, lastTurnId: identifier.nullable() }).strict();
const sourceSchema = z.object({ historyDigest: digest, inputDigest: digest, focusDigest: digest.nullable(), previousCheckpointDigest: digest.nullable() }).strict();
const attemptSchema = z.object({ operationId: generation, holder: holderSchema, before: frontierSchema, source: sourceSchema }).strict();
const requestSchema = z.object({ id: requestId, digest }).strict();
const completionSchema = attemptSchema.pick({ operationId: true, holder: true, before: true }).extend({
  threadId: identifier, requestDigest: digest, after: frontierSchema, compactionItemId: identifier, compactTurnId: identifier,
  terminal: z.literal('completed'), qualifiedGeneration: generation, windowId: identifier
}).strict();
const retirementSchema = attemptSchema.pick({ operationId: true, holder: true, before: true }).extend({ threadId: identifier, requestDigest: digest.nullable(), neverReleased: z.literal(true) }).strict();
const contextRequestSchema = z.object({ operationId: generation, holder: holderSchema, threadId: identifier, requestDigest: digest,
  compactTurnId: identifier, windowId: identifier, nativeRequestId: z.union([identifier, revision]), sourceId: z.literal(codexConductorContextSource) }).strict();
const appliedSchema = contextRequestSchema.extend({ frontier: frontierSchema, generation, historicalDigest: digest, liveDigest: digest }).strict();
const held = attemptSchema.extend({ phase: z.literal('held') });
const prepared = attemptSchema.extend({ phase: z.literal('prepared'), request: requestSchema, checkpoint: z.string(), checkpointDigest: digest, restoreGeneration: generation });
const dispatched = prepared.extend({ phase: z.literal('dispatch-unknown'), contextRequest: contextRequestSchema.nullable(), observedApplied: appliedSchema.nullable() });
const complete = dispatched.extend({ phase: z.literal('complete'), completion: completionSchema, contextRequest: contextRequestSchema, observedApplied: appliedSchema });
const applied = complete.extend({ phase: z.literal('applied') });
const retainedLinkSchema = z.object({ operationId: generation, generation, checkpointDigest: digest }).strict();
const coldParentSchema = z.object({ holder: holderSchema, frontier: frontierSchema, generation, baselineDigest: digest.nullable() }).strict();
const firstColdParentSchema = z.object({ holder: holderSchema, frontier: z.null(), generation: z.null(), baselineDigest: z.null() }).strict();
const coldAppliedBase = z.object({ holder: holderSchema, threadId: identifier, turnId: z.null(), reason: z.literal('resume'),
  sourceId: z.literal(codexConductorContextSource), windowId: identifier, nativeRequestId: z.union([identifier, revision]), generation }).strict();
const retainedColdApplied = coldAppliedBase.extend({ historicalDigest: digest, liveDigest: digest, sequence: revision.positive() });
const emptyColdApplied = coldAppliedBase.extend({ historicalDigest: z.null(), liveDigest: digest, sequence: revision.positive() });
const coldAppliedSchema = z.union([retainedColdApplied, emptyColdApplied]);
const coldTerminal = { frontier: frontierSchema, retirementDigest: digest, selectionDigest: digest };
const coldSchema = z.union([
  z.object({ scope: scopeSchema, retained: retainedLinkSchema, previous: coldParentSchema, applied: retainedColdApplied, ...coldTerminal }).strict(),
  z.object({ scope: scopeSchema, retained: z.null(), previous: z.union([firstColdParentSchema, coldParentSchema]), applied: emptyColdApplied,
    ...coldTerminal, sourceJournalSha256: digest, priorActivationSha256: digest }).strict(),
]);
const journalSchema = z.object({ version: z.literal(1), revision, scope: scopeSchema,
  active: z.discriminatedUnion('phase', [held, prepared, dispatched, complete]).nullable(), retained: applied.nullable(), retired: retirementSchema.nullable(),
  cold: coldSchema.nullable().optional() }).strict();
const currentSchema = z.object({ scope: scopeSchema, holder: holderSchema, frontier: frontierSchema, idle: z.boolean(), activeTurnId: identifier.nullable(), applied: appliedSchema.optional(), coldApplied: coldAppliedSchema.optional() }).strict();

export type CodexCompactionScope = Readonly<z.infer<typeof scopeSchema>>;
export type CodexCompactionFrontier = Readonly<z.infer<typeof frontierSchema>>;
export type CodexCompactionHolder = Readonly<z.infer<typeof holderSchema>>;
export type CodexCompactionAppliedEvidence = Readonly<z.infer<typeof appliedSchema>>;
export type CodexCompactionCompletionEvidence = Readonly<z.infer<typeof completionSchema>>;
export type CodexCompactionNoEffectEvidence = Readonly<z.infer<typeof retirementSchema>>;
export type CodexCompactionContextRequest = Readonly<z.infer<typeof contextRequestSchema>>;
export type CodexCompactionColdAppliedEvidence = Readonly<z.infer<typeof coldAppliedSchema>>;
export type CodexCompactionColdBaseline = Readonly<z.infer<typeof coldSchema>>;
export type CodexCompactionColdExpectation = Readonly<{ scope: CodexCompactionScope; retained: z.infer<typeof retainedLinkSchema> | null;
  previous: CodexCompactionColdBaseline['previous']; candidate: CodexCompactionCurrent }>;
export type CodexCompactionCurrent = Readonly<{ scope: CodexCompactionScope; holder: CodexCompactionHolder; frontier: CodexCompactionFrontier;
  idle: boolean; activeTurnId: string | null; applied?: CodexCompactionAppliedEvidence; coldApplied?: CodexCompactionColdAppliedEvidence }>;
export type CodexCompactionDirectory = Readonly<{ path: string; device: string; inode: string; uid: number }>;
export type CodexCompactionSource = Readonly<z.infer<typeof sourceSchema>>;
export type CodexCompactionAttempt = Readonly<z.infer<typeof attemptSchema> & { scope: CodexCompactionScope; requestDigest: string | null }>;
export type CodexCompactionRestoration = Readonly<{ request: CodexCompactionContextRequest; generation: string; historicalJson: string; historicalDigest: string }>;
export type CodexCompactionStatus = Readonly<{ phase: 'unavailable' | 'idle' | 'held' | 'prepared' | 'dispatch-unknown' | 'complete' | 'applied'; held: boolean }>;
export type CodexCompactionReleaseBoundary = Readonly<{ revision: number; retired: CodexCompactionNoEffectEvidence | null; applied: CodexCompactionAppliedEvidence | null; cold: CodexCompactionColdBaseline | null }>;
type Document = z.infer<typeof journalSchema>;
export type CodexCompactionDocument = Readonly<Document>;
export type CodexCompactionAbandonment = Readonly<{ baselineSha256: string; heldSha256: string; inactiveSha256: string; proof: CodexCompactionNoEffectEvidence }>;
type Attempt = NonNullable<Document['active']>;
type Locked = Readonly<{ root: FileHandle; lock: FileHandle; anchor: string }>;
declare const operationBrand: unique symbol;
export type CodexCompactionOperation = Readonly<{ [operationBrand]: never }>;

/** validate bounded journal data without granting freshness, ownership or a release capability */
export function parseCodexConductorCompactionDocument(value: unknown): CodexCompactionDocument | undefined {
  try {
    // readers still independently pin the actual private file and prove its current physical holder
    if (Buffer.byteLength(JSON.stringify(value)) > maxJournalBytes) return undefined;
    const parsed = journalSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

/** compute the only exact transition from a held, never-dispatched attempt */
export function codexCompactionAbandonedTransition(document: CodexCompactionDocument, proof: CodexCompactionNoEffectEvidence) {
  const { active } = document;
  const parsed = retirementSchema.safeParse(proof);
  // a prepared or dispatched attempt cannot be discarded by a helper-only outcome
  if (!parsed.success || active?.phase !== 'held' || document.revision < 1 || !Number.isSafeInteger(document.revision + 1)
      || proof.requestDigest !== null || proof.threadId !== document.scope.threadId || proof.operationId !== active.operationId
      || !isDeepStrictEqual(proof.holder, active.holder) || !isDeepStrictEqual(proof.before, active.before)
      || !validate(document, document.scope)) return undefined;
  // reserve changes only these two existing fields in their original serialized order
  const baseline = { ...document, revision: document.revision - 1, active: null };
  const inactive = { ...document, revision: document.revision + 1, active: null, retired: parsed.data };
  return { document: inactive, baselineSha256: sha(JSON.stringify(baseline)),
    heldSha256: sha(JSON.stringify(document)), inactiveSha256: sha(JSON.stringify(inactive)) };
}

export type CodexConductorCompactionOptions = Readonly<{
  directory: CodexCompactionDirectory;
  scope: CodexCompactionScope;
  /** independent current role/holder proof, not a journal or RPC echo */
  current(): CodexCompactionCurrent | undefined;
  /** adjudicate the intentionally fresh allocation, never infer it from a lost file */
  freshDirectory(directory: CodexCompactionDirectory): boolean;
  verifyNoEffect(attempt: CodexCompactionAttempt, observation: unknown): unknown | Promise<unknown>;
  verifyCompletion(attempt: CodexCompactionAttempt, observation: unknown): unknown | Promise<unknown>;
  verifyContextRequest(attempt: CodexCompactionAttempt, observation: unknown): unknown | Promise<unknown>;
  verifyApplied(attempt: CodexCompactionAttempt, observation: unknown): unknown | Promise<unknown>;
  /** prove exact cold resume application, retained conversation/policy/catalog/account and prior physical retirement */
  verifyColdRestoration?(expectation: CodexCompactionColdExpectation, observation: unknown): unknown | Promise<unknown>;
  /** prove the current holder accepts this exact baseline; an empty journal is not cold activation proof */
  verifyRelease(current: CodexCompactionCurrent, boundary: CodexCompactionReleaseBoundary): boolean;
  /** the exact owning stdio writer; no promises, router, command, or fallback */
  writeNativeCompact(line: string): undefined;
}>;

// hash the exact retained bytes, not a reformatted equivalent
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

// render the sole native request; the focused output is never sent as a user turn
function wire(threadId: string, id: string): string {
  return JSON.stringify({ id, method: 'thread/compact/start', params: { threadId } });
}

// accept only an exact holder controller sequence without numeric overflow
function ownedRequest(id: string, holder: CodexCompactionHolder): boolean {
  const prefix = `rac-conductor-${holder.controllerEpoch}-`;
  return id.startsWith(prefix) && Number.isSafeInteger(Number(id.slice(prefix.length)));
}

// a new controller may inspect the very same verified native process without inheriting its write lease
function sameNative(left: CodexCompactionHolder, right: CodexCompactionHolder): boolean {
  return left.holderId === right.holderId && left.generation === right.generation;
}

// reject extra fields and oversized or non-unicode historical checkpoints
function validCheckpoint(value: string): boolean {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxCheckpointBytes || /\p{Cs}/u.test(value)) return false;
  return parseCodexHistoricalCheckpoint(value) !== undefined;
}

// bind a native context request to this sole witnessed compact write
function contextFor(operation: Pick<z.infer<typeof prepared>, 'operationId' | 'request' | 'holder' | 'before'>, request: CodexCompactionContextRequest): boolean {
  return request.operationId === operation.operationId && request.requestDigest === operation.request.digest
    && isDeepStrictEqual(request.holder, operation.holder) && request.compactTurnId !== operation.before.lastTurnId;
}

// require the exact expected source generation and distinct historical and live payload proofs
function appliedAttempt(operation: z.infer<typeof dispatched> | z.infer<typeof complete> | z.infer<typeof applied>, proof: CodexCompactionAppliedEvidence): boolean {
  const { frontier, generation: id, historicalDigest, liveDigest, ...request } = proof;
  return contextFor(operation, request) && isDeepStrictEqual(operation.contextRequest, request) && id === operation.restoreGeneration
    && historicalDigest === operation.checkpointDigest && historicalDigest !== liveDigest
    && frontier.cursor > operation.before.cursor && frontier.revision >= operation.before.revision;
}

// compare terminal compaction with the exact write and its already applied context receipt
function completedAttempt(operation: z.infer<typeof dispatched> | z.infer<typeof complete> | z.infer<typeof applied>, proof: CodexCompactionCompletionEvidence): boolean {
  const receipt = operation.observedApplied;
  return proof.operationId === operation.operationId && proof.requestDigest === operation.request.digest
    && isDeepStrictEqual(proof.holder, operation.holder) && isDeepStrictEqual(proof.before, operation.before)
    && proof.after.lastTurnId === proof.compactTurnId && proof.compactTurnId !== operation.before.lastTurnId
    && receipt !== null && proof.compactTurnId === receipt.compactTurnId && proof.windowId === receipt.windowId
    && proof.qualifiedGeneration === receipt.generation && appliedAttempt(operation, receipt)
    && proof.after.cursor > receipt.frontier.cursor && proof.after.revision > operation.before.revision;
}

// retain the original operation identity even after its checkpoint moves to another holder
function retainedLink(operation: z.infer<typeof applied>): z.infer<typeof retainedLinkSchema> {
  return { operationId: operation.operationId, generation: operation.observedApplied.generation, checkpointDigest: operation.checkpointDigest };
}

// bound the prior proof to one journal baseline rather than retaining an unbounded chain
function coldParent(operation: z.infer<typeof applied>): z.infer<typeof coldParentSchema> {
  return { holder: operation.observedApplied.holder, frontier: operation.completion.after,
    generation: operation.observedApplied.generation, baselineDigest: null };
}

/** derive the old generation from the inactive journal or independently sealed first owner */
export function codexCompactionColdParent(document: CodexCompactionDocument, initial: CodexCompactionHolder | undefined): CodexCompactionColdBaseline['previous'] | undefined {
  const cold = document.cold;
  // a previous cold application is distinct from a never-refreshed first holder
  if (cold != null) return { holder: cold.applied.holder, frontier: cold.frontier, generation: cold.applied.generation, baselineDigest: sha(JSON.stringify(cold)) };
  if (document.retained !== null) return coldParent(document.retained);
  return initial === undefined ? undefined : { holder: initial, frontier: null, generation: null, baselineDigest: null };
}

// check structural consistency without treating any persisted field as live evidence
function coldFor(scope: CodexCompactionScope, operation: Document['retained'], cold: CodexCompactionColdBaseline): boolean {
  const { previous, applied: receipt, frontier } = cold;
  // both branches require actual distinct generations and a frontier after acknowledgement
  if (!isDeepStrictEqual(cold.scope, scope) || sameNative(receipt.holder, previous.holder)
      || receipt.threadId !== scope.threadId || receipt.generation === previous.generation || frontier.cursor < receipt.sequence) return false;
  // no checkpoint or invented pre-refresh generation is allowed in this separate branch
  if (cold.retained === null) return operation === null && (previous.generation === null
    ? previous.frontier === null && previous.baselineDigest === null : previous.baselineDigest !== null);
  if (operation === null) return false;
  const original = coldParent(operation);
  return isDeepStrictEqual(cold.retained, retainedLink(operation))
    && (previous.baselineDigest === null ? isDeepStrictEqual(previous, original)
      : !sameNative(previous.holder, original.holder) && previous.generation !== original.generation)
    && !sameNative(receipt.holder, original.holder) && receipt.generation !== original.generation
    && receipt.historicalDigest === operation.checkpointDigest && receipt.liveDigest !== receipt.historicalDigest;
}

// compare only cursors from one independently verified physical native stream
function frontierAtOrAfter(current: CodexCompactionFrontier, baseline: CodexCompactionFrontier): boolean {
  return current.cursor >= baseline.cursor && (current.revision > baseline.revision || current.revision === baseline.revision
    && current.historyDigest === baseline.historyDigest && current.lastTurnId === baseline.lastTurnId);
}

// serialize only bounded state from the exact selected journal
function validate(document: Document, scope: CodexCompactionScope): boolean {
  if (!isDeepStrictEqual(document.scope, scope) || document.retired !== null && document.retired.threadId !== scope.threadId) return false;
  // one unresolved attempt and one last applied checkpoint are the only full records
  for (const operation of [document.active, document.retained]) {
    if (operation === null) continue;
    // the originating history and controller generation must be exact
    if (operation.source.historyDigest !== operation.before.historyDigest) return false;
    if (operation.phase === 'held') continue;
    if (!validCheckpoint(operation.checkpoint) || sha(operation.checkpoint) !== operation.checkpointDigest
      || operation.request.digest !== sha(wire(scope.threadId, operation.request.id))
      || !ownedRequest(operation.request.id, operation.holder)) return false;
    // no pre-terminal applied receipt can be manufactured without its exact context window
    if (operation.phase !== 'prepared' && (operation.contextRequest !== null && (operation.contextRequest.threadId !== scope.threadId || !contextFor(operation, operation.contextRequest))
      || operation.observedApplied !== null && !appliedAttempt(operation, operation.observedApplied))) return false;
    // check every receipt structurally while still requiring independent live authority
    if ((operation.phase === 'complete' || operation.phase === 'applied') && (operation.completion.threadId !== scope.threadId || !completedAttempt(operation, operation.completion))) return false;
  }
  // every cold baseline must match exactly one history mode of this journal
  if (document.cold != null && !coldFor(scope, document.retained, document.cold)) return false;
  return document.active === null || document.active.operationId !== document.retained?.operationId && document.active.operationId !== document.retired?.operationId
    && document.active.source.previousCheckpointDigest === (document.retained?.checkpointDigest ?? null);
}

// use the established linux file-description lock without transferring any role credentials
async function lockDescriptor(handle: FileHandle): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    const child = spawn('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'],
      { stdio: ['ignore', 'ignore', 'ignore', handle.fd], env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
    child.once('error', reject);
    // only the kernel's exact contention code is understood
    child.once('exit', code => { if (code === 0 || code === 75) resolve(code === 0); else reject(new Error('Codex compaction lock unavailable')); });
  });
}

/** one bounded durable hold per owned conversation, never a role or writer authority */
export class CodexConductorCompactionJournal {
  private readonly options: CodexConductorCompactionOptions;
  private readonly operations = new WeakMap<CodexCompactionOperation, string>();
  private serial: Promise<unknown> = Promise.resolve();

  // pin the selected exact logical scope and independently supplied filesystem identity
  constructor(options: CodexConductorCompactionOptions) {
    const { path, device, inode, uid } = options.directory;
    // callers cannot broaden the selected directory through pathname normalization
    if (!isAbsolute(path) || path === '/' || normalize(path) !== path || path.endsWith('/') || !/^\d+$/u.test(device) || !/^\d+$/u.test(inode)
      || !Number.isSafeInteger(uid) || uid < 0 || uid !== process.getuid?.()) throw new Error('Codex compaction directory unavailable');
    this.options = Object.freeze({ ...options, directory: Object.freeze({ path, device, inode, uid }), scope: Object.freeze(scopeSchema.parse(options.scope)) });
  }

  // explicitly initialize a never-used private allocation, never a missing restart record
  async initialize(): Promise<boolean> {
    return await this.locked(false, async locked => {
      // an existing record or missing independent freshness proof cannot start a replacement
      if (await this.load(locked, true) !== undefined || !this.options.freshDirectory(this.options.directory) || this.live() === undefined) return false;
      await this.persist(locked, { version: 1, revision: 0, scope: this.options.scope, active: null, retained: null, retired: null });
      return this.live() !== undefined;
    }, true);
  }

  // persist the hold before running the separately isolated focused helper
  async reserve(source: CodexCompactionSource): Promise<CodexCompactionOperation | undefined> {
    const history = sourceSchema.safeParse(source);
    // refuse unavailable provenance without altering any hold
    if (!history.success) return undefined;
    return await this.locked(undefined, async locked => {
      // retain the signed inactive byte order for any later authenticated no-effect rollback
      const document = await this.load(locked, false, true);
      const current = this.live();
      // only an idle exact holder at the selected history can reserve a new compact
      if (document === undefined || current === undefined || !current.idle || document.active !== null
        || !this.ready(document, current) || current.frontier.historyDigest !== history.data.historyDigest
        || (document.retained?.checkpointDigest ?? null) !== history.data.previousCheckpointDigest) return undefined;
      const active: Attempt = { phase: 'held', operationId: randomUUID(), holder: current.holder, before: current.frontier, source: history.data };
      await this.persist(locked, { ...document, revision: document.revision + 1, active });
      // a disconnected owner leaves a durable hold but gets no helper authority
      if (!this.idleAt(active)) return undefined;
      const token = Object.freeze(Object.create(null) as CodexCompactionOperation);
      this.operations.set(token, active.operationId);
      return token;
    });
  }

  // give the helper only the prior historical checkpoint under the exact current hold
  async helperHistory(token: CodexCompactionOperation): Promise<Readonly<{ previous: string | null }> | undefined> {
    return await this.locked(undefined, async locked => {
      const document = await this.load(locked);
      const operation = document?.active;
      return operation?.phase === 'held' && this.owns(token, operation) && this.idleAt(operation) ? { previous: document?.retained?.checkpoint ?? null } : undefined;
    });
  }

  // read retained source before committing a new input hash without conferring a writer
  async priorHistory(): Promise<Readonly<{ previous: string | null }> | undefined> {
    return await this.locked(undefined, async locked => {
      const document = await this.load(locked);
      return document === undefined || document.active !== null ? undefined : Object.freeze({ previous: document.retained?.checkpoint ?? null });
    });
  }

  // revalidate a separately attested inactive baseline under the exact journal lock
  async matchesInactive(candidate: CodexCompactionDocument): Promise<boolean> {
    return await this.locked(false, async locked => {
      const document = await this.load(locked);
      return document !== undefined && document.active === null && isDeepStrictEqual(document, candidate);
    });
  }

  /** reconcile an already retired helper once under the exact positively verified observer */
  async recoverAbandoned(verified: CodexCompactionAbandonment, current: () => boolean): Promise<boolean> {
    return await this.locked(false, async locked => {
      const document = await this.load(locked, false, true);
      if (document === undefined || current() !== true) return false;
      // an interruption after reconciliation must not make a second mutation or launch a helper
      if (document.active === null) return sha(JSON.stringify(document)) === verified.inactiveSha256
        && isDeepStrictEqual(document.retired, verified.proof);
      const next = codexCompactionAbandonedTransition(document, verified.proof);
      if (next === undefined || next.baselineSha256 !== verified.baselineSha256
          || next.heldSha256 !== verified.heldSha256 || next.inactiveSha256 !== verified.inactiveSha256) return false;
      await this.persist(locked, next.document, current);
      return current() === true;
    });
  }

  // disclose the actual minted operation id only to its still-owned idle reservation
  async heldAttempt(token: CodexCompactionOperation): Promise<CodexCompactionAttempt | undefined> {
    return await this.locked(undefined, async locked => {
      const operation = (await this.load(locked))?.active;
      return operation?.phase === 'held' && this.owns(token, operation) && this.idleAt(operation) ? this.attempt(operation) : undefined;
    });
  }

  // persist checkpoint bytes and the exact compact frame before attempting native dispatch
  async prepare(token: CodexCompactionOperation, checkpoint: string, nativeRequestId: string): Promise<boolean> {
    // invalid helper output is not a reason to discard the hold or truncate history
    if (!validCheckpoint(checkpoint) || !requestId.safeParse(nativeRequestId).success) return false;
    return await this.locked(false, async locked => {
      const document = await this.load(locked);
      const operation = document?.active;
      // only this process's one-shot reservation may be made dispatchable
      if (document === undefined || operation?.phase !== 'held' || !this.owns(token, operation) || !this.idleAt(operation)
        || !ownedRequest(nativeRequestId, operation.holder)) return false;
      const active = { ...operation, phase: 'prepared' as const, checkpoint, checkpointDigest: sha(checkpoint),
        request: { id: nativeRequestId, digest: sha(wire(this.options.scope.threadId, nativeRequestId)) }, restoreGeneration: randomUUID() };
      await this.persist(locked, { ...document, revision: document.revision + 1, active });
      return this.idleAt(operation);
    });
  }

  // write at most once after the durable uncertain boundary; never retry an ambiguous write
  async dispatch(token: CodexCompactionOperation): Promise<boolean> {
    return await this.locked(false, async locked => {
      const document = await this.load(locked);
      const operation = document?.active;
      // a restart has no equivalent process-local dispatch token
      if (document === undefined || operation?.phase !== 'prepared' || !this.owns(token, operation) || !this.idleAt(operation)) return false;
      const line = wire(document.scope.threadId, operation.request.id);
      await this.persist(locked, { ...document, revision: document.revision + 1,
        active: { ...operation, phase: 'dispatch-unknown', contextRequest: null, observedApplied: null } });
      // no await separates the independent final owner/frontier check from the actual write
      this.checkLocked(locked);
      if (!this.idleAt(operation)) return false;
      this.options.writeNativeCompact(line);
      return true;
    });
  }

  // inspect durable labels without creating authority, releasing a hold, or creating files
  async inspect(): Promise<CodexCompactionStatus> {
    const unavailable = { phase: 'unavailable', held: true } as const;
    return await this.locked<CodexCompactionStatus>(unavailable, async locked => {
      const document = await this.load(locked);
      if (document === undefined) return unavailable;
      if (document.active !== null) return { phase: document.active.phase, held: true };
      const current = this.live();
      return { phase: document.retained === null ? 'idle' : 'applied', held: current === undefined || !this.ready(document, current) };
    });
  }

  // reconcile only positively verified native evidence; reconciliation never writes a native command
  async reconcile(kind: 'never-released' | 'completed', observation: unknown): Promise<boolean> {
    return await this.locked(false, async locked => {
      // the live no-effect path must publish the same inactive bytes as observer recovery
      const document = await this.load(locked, false, kind === 'never-released');
      const operation = document?.active;
      const observing = this.live();
      // recovery is not inferred from disconnected, missing, or foreign process evidence
      if (document === undefined || operation === null || operation === undefined || operation.phase === 'complete' || observing === undefined || !observing.idle) return false;
      const ref = this.attempt(operation);
      // only an explicit, independently proved non-release may discard a held attempt
      if (kind === 'never-released') {
        // a verified manual context callback proves that a compact did start
        if (operation.phase === 'dispatch-unknown' && operation.contextRequest !== null) return false;
        const proof = retirementSchema.safeParse(await this.options.verifyNoEffect(ref, observation));
        const after = this.live();
        if (!proof.success || !isDeepStrictEqual(after, observing) || proof.data.threadId !== ref.scope.threadId || proof.data.operationId !== ref.operationId || proof.data.requestDigest !== ref.requestDigest
          || !isDeepStrictEqual(proof.data.holder, ref.holder) || !isDeepStrictEqual(proof.data.before, ref.before) || !isDeepStrictEqual(observing.frontier, ref.before)) return false;
        await this.persist(locked, { ...document, revision: document.revision + 1, active: null, retired: proof.data });
        return isDeepStrictEqual(this.live(), observing);
      }
      // a prepared or never-published frame cannot be mapped to an unrelated native turn
      if (kind !== 'completed' || operation.phase !== 'dispatch-unknown' || operation.observedApplied === null || operation.contextRequest === null) return false;
      const proof = completionSchema.safeParse(await this.options.verifyCompletion(ref, observation));
      const after = this.live();
      if (!proof.success || proof.data.threadId !== ref.scope.threadId || !isDeepStrictEqual(after, observing) || !completedAttempt(operation, proof.data)
        || !isDeepStrictEqual(observing.frontier, proof.data.after)) return false;
      const active = { ...operation, phase: 'complete' as const, completion: proof.data,
        contextRequest: operation.contextRequest, observedApplied: operation.observedApplied };
      await this.persist(locked, { ...document, revision: document.revision + 1, active });
      return isDeepStrictEqual(this.live(), observing);
    });
  }

  // bind the manual in-flight context callback before offering any historical source bytes
  async restoration(token: CodexCompactionOperation, observation: unknown): Promise<CodexCompactionRestoration | undefined> {
    return await this.locked(undefined, async locked => {
      const document = await this.load(locked);
      const operation = document?.active;
      const before = this.live();
      // no replay or post-terminal request can generate an extra native turn or context reply
      if (document === undefined || operation?.phase !== 'dispatch-unknown' || operation.contextRequest !== null || !this.owns(token, operation)
        || before === undefined || before.idle || !isDeepStrictEqual(before.holder, operation.holder)) return undefined;
      const proof = contextRequestSchema.safeParse(await this.options.verifyContextRequest(this.attempt(operation), observation));
      // offer only a current, observed callback for this exact dispatch
      if (!proof.success || proof.data.threadId !== document.scope.threadId || !contextFor(operation, proof.data) || !this.currentContextRequest(proof.data)) return undefined;
      await this.persist(locked, { ...document, revision: document.revision + 1, active: { ...operation, contextRequest: proof.data } });
      // the owning native reply path must also recheck immediately before sending
      if (!this.currentContextRequest(proof.data)) return undefined;
      return { request: proof.data, generation: operation.restoreGeneration, historicalJson: operation.checkpoint, historicalDigest: operation.checkpointDigest };
    });
  }

  // record the exact native applied receipt before accepting a terminal compaction
  async observeApplied(observation: unknown): Promise<boolean> {
    return await this.locked(false, async locked => {
      const document = await this.load(locked);
      const operation = document?.active;
      // recovery can observe original receipts but never resend context or compact
      if (document === undefined || operation?.phase !== 'dispatch-unknown' || operation.contextRequest === null || operation.observedApplied !== null) return false;
      const proof = appliedSchema.safeParse(await this.options.verifyApplied(this.attempt(operation), observation));
      // ordinary ACKs and uncorrelated generations cannot establish a restoration receipt
      if (!proof.success || !appliedAttempt(operation, proof.data) || !this.currentApplied(proof.data)) return false;
      await this.persist(locked, { ...document, revision: document.revision + 1, active: { ...operation, observedApplied: proof.data } });
      return this.currentApplied(proof.data);
    });
  }

  // commit release metadata; callers must still fence their action with withReleased
  async apply(): Promise<boolean> {
    return await this.locked(false, async locked => {
      const document = await this.load(locked);
      const operation = document?.active;
      // there is no new native request after completion
      if (document === undefined || operation?.phase !== 'complete' || !this.currentApplied(operation.observedApplied, operation.completion.after)) return false;
      const retained = { ...operation, phase: 'applied' as const };
      // a genuinely new compact replaces the prior checkpoint and owns its own physical baseline
      const next = { ...document, revision: document.revision + 1, active: null, retained, cold: null };
      await this.persist(locked, next);
      const current = this.live();
      return current !== undefined && this.ready(next, current);
    });
  }

  // durably accept an already-applied cold resume without rewriting or repeating compaction
  async rebindCold(observation: unknown, initial?: CodexCompactionHolder): Promise<boolean> {
    const verify = this.options.verifyColdRestoration;
    if (verify === undefined) return false;
    return await this.locked(false, async locked => {
      const document = await this.load(locked);
      const candidate = this.live();
      // a bare empty journal without the sealed first owner's identity still cannot rebind
      if (document === undefined || document.active !== null || candidate?.idle !== true || candidate.coldApplied === undefined
        || !isDeepStrictEqual(candidate.holder, candidate.coldApplied.holder)) return false;
      const retained = document.retained;
      const previous = codexCompactionColdParent(document, initial);
      // same-live reattach uses its existing proof and cannot masquerade as new physical retirement
      if (previous === undefined || sameNative(candidate.holder, previous.holder)
          || retained !== null && sameNative(candidate.holder, retained.holder)) return false;
      const expectation = { scope: document.scope, retained: retained === null ? null : retainedLink(retained), previous, candidate };
      // no field of an unverified callback or a disk record is sufficient to mint authority
      const proof = coldSchema.safeParse(await verify(structuredClone(expectation), observation));
      // require the exact earlier snapshot after the independent asynchronous verification
      const current = () => isDeepStrictEqual(candidate, this.live());
      if (!proof.success || !current() || !coldFor(document.scope, retained, proof.data)
        || !isDeepStrictEqual(proof.data.previous, previous) || !isDeepStrictEqual(proof.data.applied, candidate.coldApplied)
        || !isDeepStrictEqual(proof.data.frontier, candidate.frontier)) return false;
      const next = { ...document, revision: document.revision + 1, cold: proof.data };
      await this.persist(locked, next, current);
      // an fsync completed after drift cannot release any owner
      return current() && this.ready(next, candidate);
    });
  }

  // release only at the owning synchronous queue or authority boundary
  async withReleased(use: () => undefined): Promise<boolean> {
    return await this.locked(false, async locked => {
      const document = await this.load(locked);
      this.checkLocked(locked);
      const current = this.live();
      // restored disk state is only a constraint on independent live applied proof
      if (document === undefined || current === undefined || !this.ready(document, current)) return false;
      use();
      return true;
    });
  }

  // compare one private process-local operation token with the persisted slot
  private owns(token: CodexCompactionOperation, attempt: Attempt): boolean {
    return this.operations.get(token) === attempt.operationId;
  }

  // require a fresh selected role and do not forward arbitrary proof fields
  private live(): CodexCompactionCurrent | undefined {
    const current = this.options.current();
    // only a verified role in this exact logical conversation can observe or act
    if (current === undefined || !isDeepStrictEqual(current.scope, this.options.scope)) return undefined;
    const proof = currentSchema.safeParse(current);
    return proof.success && proof.data.idle === (proof.data.activeTurnId === null) ? proof.data : undefined;
  }

  // enforce the exact idle pre-effect holder and frontier, not just a matching thread id
  private idleAt(operation: Attempt): boolean {
    const current = this.live();
    return current?.idle === true && isDeepStrictEqual(current.holder, operation.holder) && isDeepStrictEqual(current.frontier, operation.before);
  }

  // only the live original owning controller may prepare a context reply
  private currentContextRequest(request: CodexCompactionContextRequest): boolean {
    const current = this.live();
    return current !== undefined && isDeepStrictEqual(current.holder, request.holder) && current.activeTurnId === request.compactTurnId;
  }

  // an exact applied generation may be verified after subsequent terminal frames
  private currentApplied(proof: CodexCompactionAppliedEvidence, after?: CodexCompactionFrontier): boolean {
    const current = this.live();
    return current !== undefined && sameNative(current.holder, proof.holder) && isDeepStrictEqual(current.applied, proof)
      && current.frontier.cursor >= proof.frontier.cursor && current.frontier.revision >= proof.frontier.revision
      && (after === undefined || current.idle && isDeepStrictEqual(current.frontier, after));
  }

  // use a retained baseline only when the current authority independently proves it
  private ready(document: Document, current: CodexCompactionCurrent): boolean {
    const retained = document.retained;
    const cold = document.cold ?? null;
    // once rebased the retired physical holder cannot fall back to its retained proof
    const verifiedBaseline = cold !== null ? sameNative(current.holder, cold.applied.holder)
      && isDeepStrictEqual(current.coldApplied, cold.applied) && frontierAtOrAfter(current.frontier, cold.frontier)
      : retained === null || sameNative(current.holder, retained.observedApplied.holder)
      && isDeepStrictEqual(current.applied, retained.observedApplied) && frontierAtOrAfter(current.frontier, retained.completion.after);
    return document.active === null && verifiedBaseline
      && this.options.verifyRelease(current, structuredClone({ revision: document.revision, retired: document.retired, applied: retained?.observedApplied ?? null, cold }))
      && isDeepStrictEqual(current, this.live());
  }

  // pass only exact attempt metadata, not checkpoint or bearer bytes, to native verifiers
  private attempt(operation: Attempt): CodexCompactionAttempt {
    const { operationId, holder, before, source } = operation;
    return structuredClone({ operationId, holder, before, source, scope: this.options.scope,
      requestDigest: operation.phase === 'held' ? null : operation.request.digest });
  }

  // serialize local transitions and use a kernel CAS lock across independent process owners
  private async locked<T>(unavailable: T, use: (locked: Locked) => Promise<T>, initialize = false): Promise<T> {
    const action = async (): Promise<T> => {
      let root: FileHandle | undefined;
      let lock: FileHandle | undefined;
      try {
        root = await open(this.options.directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const anchor = `/proc/self/fd/${root.fd}`;
        this.checkRoot(root);
        // even bootstrap cannot create a lock in an already-owned or unknown allocation
        if (initialize && !this.options.freshDirectory(this.options.directory)) return unavailable;
        // inspection never creates replacement state or lock paths
        lock = await open(join(anchor, lockFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
          | (initialize ? constants.O_CREAT : 0), 0o600);
        const held = { root, lock, anchor };
        this.checkLocked(held);
        if (!await lockDescriptor(lock)) return unavailable;
        this.checkLocked(held);
        return await use(held);
      } catch { return unavailable; }
      finally { await lock?.close().catch(() => undefined); await root?.close().catch(() => undefined); }
    };
    const next = this.serial.then(action);
    // all failures remain closed without poisoning later diagnostic reads
    this.serial = next.then(() => undefined, () => undefined);
    return await next;
  }

  // reject an unsafe or substituted root even while a descriptor pins the original inode
  private checkRoot(handle: FileHandle): void {
    const expected = this.options.directory;
    const opened = fstatSync(handle.fd, { bigint: true });
    const named = lstatSync(expected.path, { bigint: true });
    // compare the descriptor and current name before trusting exact private permissions
    if (!opened.isDirectory() || !named.isDirectory() || realpathSync(expected.path) !== expected.path
      || opened.dev !== named.dev || opened.ino !== named.ino || String(opened.dev) !== expected.device || String(opened.ino) !== expected.inode
      || opened.uid !== BigInt(expected.uid) || opened.uid !== named.uid || opened.mode !== named.mode
      || (opened.mode & 0o7777n) !== 0o700n) throw new Error('Codex compaction directory changed');
  }

  // an aliased or replaced lock never confers journal exclusivity
  private checkLocked(locked: Locked): void {
    this.checkRoot(locked.root);
    const fd = fstatSync(locked.lock.fd, { bigint: true });
    const path = lstatSync(join(locked.anchor, lockFile), { bigint: true });
    // keep the exact lock file description and its unchanged name bound together
    if (!fd.isFile() || !path.isFile() || fd.dev !== path.dev || fd.ino !== path.ino || fd.uid !== BigInt(this.options.directory.uid)
      || fd.uid !== path.uid || fd.mode !== path.mode || fd.size !== path.size || fd.nlink !== path.nlink
      || (fd.mode & 0o7777n) !== 0o600n || fd.nlink !== 1n || fd.size !== 0n) throw new Error('Codex compaction lock changed');
  }

  // load one owner-private bounded file and validate all internal byte bindings
  private async load(locked: Locked, optional = false, rawOrder = false): Promise<Document | undefined> {
    const path = join(locked.anchor, file);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
      // only explicit bootstrap can examine a missing file
      if (optional && error.code === 'ENOENT') return undefined;
      throw error;
    });
    // absent state is never idle outside explicit initialization
    if (handle === undefined) return undefined;
    try {
      const details = await handle.stat();
      // require owner-private, single-linked bounded regular storage at the opened inode
      if (!details.isFile() || details.nlink !== 1 || details.uid !== this.options.directory.uid || (details.mode & 0o7777) !== 0o600 || details.size > maxJournalBytes) throw new Error('Codex compaction journal unavailable');
      const buffer = Buffer.alloc(details.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const named = lstatSync(path);
      const bytes = buffer.subarray(0, bytesRead);
      const text = bytes.toString('utf8');
      // detect inode substitution, truncated writes, and invalid utf8 without reopening the file
      if (bytesRead !== details.size || named.dev !== details.dev || named.ino !== details.ino || named.size !== details.size
        || named.uid !== details.uid || named.mode !== details.mode || named.nlink !== details.nlink
        || named.mtimeMs !== details.mtimeMs || named.ctimeMs !== details.ctimeMs || !bytes.equals(Buffer.from(text))) throw new Error('Codex compaction journal unavailable');
      const raw: unknown = JSON.parse(text);
      const document = journalSchema.parse(raw);
      this.checkLocked(locked);
      // refuse internal scope, frontier, or payload cross-binding
      if (!validate(document, this.options.scope)) throw new Error('Codex compaction journal binding unavailable');
      // exact byte recovery only uses the original minified order after structural validation
      if (rawOrder && text !== JSON.stringify(raw)) throw new Error('Codex compaction journal serialization unavailable');
      return rawOrder ? raw as Document : document;
    } finally { await handle.close(); }
  }

  // reuse fsync/rename publication and clean only uncommitted helper temporary names
  private async persist(locked: Locked, document: Document, beforePublish?: () => boolean): Promise<void> {
    const bytes = JSON.stringify(document);
    if (Buffer.byteLength(bytes) > maxJournalBytes || !journalSchema.safeParse(document).success || !validate(document, this.options.scope)) throw new Error('Codex compaction journal unavailable');
    const entries = await opendir(locked.anchor);
    let count = 0;
    // a bounded, dedicated directory may contain only this journal and its failed staging files
    for await (const entry of entries) {
      if (++count > 8) throw new Error('Codex compaction directory not exclusive');
      if (entry.name === lockFile || entry.name === file) continue;
      if (!temporary.test(entry.name) || !entry.isFile()) throw new Error('Codex compaction directory not exclusive');
      const path = join(locked.anchor, entry.name);
      const details = await lstat(path);
      if (!details.isFile() || details.uid !== this.options.directory.uid || (details.mode & 0o7777) !== 0o600 || details.nlink !== 1) throw new Error('Codex compaction staging unavailable');
      await unlink(path);
    }
    this.checkLocked(locked);
    // recheck cold authority after directory awaits and immediately before publication
    if (beforePublish !== undefined && !beforePublish()) throw new Error('Codex compaction publication owner changed');
    await writePrivate(join(locked.anchor, file), bytes);
    // publication is not a dispatch permit unless exact durable bytes are observable
    if (!isDeepStrictEqual(await this.load(locked), document)) throw new Error('Codex compaction publication unavailable');
  }
}
