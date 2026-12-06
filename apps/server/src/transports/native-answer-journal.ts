import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { readBounded, writePrivate } from '../settings/files.js';

export type NativeAnswerState = 'accepted' | 'submitted' | 'resolved' | 'unknown';
export type NativeAnswerRequestKind = 'question' | 'permission';
export type NativeAnswerPermissionDecision = 'grant' | 'deny' | 'cancel';

export type NativeAnswerRequestIdentity = {
  kind: 'codex' | 'omx';
  requestKind: NativeAnswerRequestKind;
  processLaunchGeneration: string;
  processProof: string;
  holderChildIdentity: { pid: number; startTime: string };
  threadId: string;
  turnId: string;
  method: string;
  requestId: string | number;
  itemId: string;
  questionIds: string[];
};

export type NativeQuestionAnswers = Record<string, { answers: [string] }>;

export type NativeAnswerAuthority =
  | { kind: 'question'; actor: 'operator' | 'integration' | 'canary'; answerAuthorized: true }
  | { kind: 'permission'; actor: 'operator' | 'integration' | 'canary'; operatorAuthorized: boolean; decision: NativeAnswerPermissionDecision };

export type NativeAnswerOperation = {
  id: string;
  identity: NativeAnswerRequestIdentity;
  answerDigest: string;
  state: NativeAnswerState;
  acceptedAt: number;
  updatedAt: number;
  permissionDecision?: NativeAnswerPermissionDecision;
  recoveryDisposition: 'do-not-resend';
};

export type NativeAnswerAcceptance =
  | { created: true; disposition: 'submit-once'; operation: NativeAnswerOperation }
  | { created: false; disposition: 'do-not-submit'; operation: NativeAnswerOperation };

export type NativeAnswerProcessScope = Pick<NativeAnswerRequestIdentity, 'kind' | 'processLaunchGeneration' | 'processProof' | 'holderChildIdentity' | 'threadId'>;
export type NativeAnswerResumeDisposition = 'none' | 'unanswered' | 'unknown' | 'conflict';
export type NativeAnswerResumeResult = { pending: NativeAnswerResumeDisposition; resolved: number };

export type NativeAnswerJournalOptions = {
  maximumOperations?: number;
  maximumBytes?: number;
  answerRetentionMs?: number;
  metadataRetentionMs?: number;
  now?: () => number;
};

type DurableAnswerOperation = Omit<NativeAnswerOperation, 'recoveryDisposition'> & {
  requestKey: string;
};

type LegacyDurableAnswerOperation = DurableAnswerOperation & { answer?: NativeQuestionAnswers };
type DurableAnswerJournal = { version: 2; operations: DurableAnswerOperation[] };
type ParsedAnswerJournal = { journal: DurableAnswerJournal; migrated: boolean };

const defaultMaximumOperations = 32;
const defaultMaximumBytes = 512 * 1024;
const defaultAnswerRetentionMs = 24 * 60 * 60 * 1000;
const defaultMetadataRetentionMs = 7 * 24 * 60 * 60 * 1000;
const journalFile = 'journal.json';
const journalTemporaryPattern = /^journal\.json\.[a-f0-9]{16}\.tmp$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

export class NativeAnswerConflictError extends Error {
  // identify a conflicting explicit answer without retaining its content
  constructor() { super('native answer conflicts with the durable answer operation'); }
}

export class NativeAnswerCapacityError extends Error {
  // identify a full journal without evicting unresolved work
  constructor() { super('native answer journal capacity is exhausted'); }
}

// require one plain object before inspecting untrusted durable fields
function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// require an exact key set for durable identities and records
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  return actual.length === sorted.length && actual.every((key, index) => key === sorted[index]);
}

// accept a bounded protocol identifier without coercing its namespace
function protocolId(value: unknown): value is string | number {
  return typeof value === 'number'
    ? Number.isSafeInteger(value)
    : typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256;
}

// accept a bounded opaque proof or native identifier
function boundedString(value: unknown, maximum = 512): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maximum && !/[\u0000-\u001f\u007f]/u.test(value);
}

// accept one exact holder child lifetime
function holderChildIdentity(value: unknown): NativeAnswerRequestIdentity['holderChildIdentity'] | undefined {
  const record = objectRecord(value);
  // reject omitted or widened process identities
  if (record === undefined || !exactKeys(record, ['pid', 'startTime']) || !Number.isSafeInteger(record.pid) || Number(record.pid) <= 0 || !boundedString(record.startTime, 128)) return undefined;
  return { pid: Number(record.pid), startTime: record.startTime };
}

// parse the complete request identity used to bind one answer operation
function requestIdentity(value: unknown): NativeAnswerRequestIdentity | undefined {
  const record = objectRecord(value);
  const keys = ['kind', 'requestKind', 'processLaunchGeneration', 'processProof', 'holderChildIdentity', 'threadId', 'turnId', 'method', 'requestId', 'itemId', 'questionIds'];
  // require every authority and native protocol field
  if (record === undefined || !exactKeys(record, keys) || record.kind !== 'codex' && record.kind !== 'omx' || record.requestKind !== 'question' && record.requestKind !== 'permission' || !boundedString(record.processLaunchGeneration) || !boundedString(record.processProof, 1024) || !boundedString(record.threadId) || !boundedString(record.turnId) || !boundedString(record.method) || !protocolId(record.requestId) || !boundedString(record.itemId) || !Array.isArray(record.questionIds) || record.questionIds.length < 1 || record.questionIds.length > 16) return undefined;
  const child = holderChildIdentity(record.holderChildIdentity);
  // reject ambiguous or duplicated answer keys
  if (child === undefined || record.questionIds.some(id => !boundedString(id, 256)) || new Set(record.questionIds).size !== record.questionIds.length) return undefined;
  return {
    kind: record.kind,
    requestKind: record.requestKind,
    processLaunchGeneration: record.processLaunchGeneration,
    processProof: record.processProof,
    holderChildIdentity: child,
    threadId: record.threadId,
    turnId: record.turnId,
    method: record.method,
    requestId: record.requestId,
    itemId: record.itemId,
    questionIds: [...record.questionIds]
  };
}

// parse the immutable process and thread scope used for resume reconciliation
function processScope(value: unknown): NativeAnswerProcessScope | undefined {
  const record = objectRecord(value);
  const keys = ['kind', 'processLaunchGeneration', 'processProof', 'holderChildIdentity', 'threadId'];
  // require the same bounded proof and holder identity as a full answer operation
  if (record === undefined || !exactKeys(record, keys) || record.kind !== 'codex' && record.kind !== 'omx' || !boundedString(record.processLaunchGeneration) || !boundedString(record.processProof, 1024) || !boundedString(record.threadId)) return undefined;
  const child = holderChildIdentity(record.holderChildIdentity);
  // a partial holder lifetime cannot authorize journal reconciliation
  if (child === undefined) return undefined;
  return { kind: record.kind, processLaunchGeneration: record.processLaunchGeneration, processProof: record.processProof, holderChildIdentity: child, threadId: record.threadId };
}

// compare one operation against an immutable running process and exact thread
function inProcessScope(identity: NativeAnswerRequestIdentity, scope: NativeAnswerProcessScope): boolean {
  return identity.kind === scope.kind
    && identity.processLaunchGeneration === scope.processLaunchGeneration
    && identity.processProof === scope.processProof
    && identity.holderChildIdentity.pid === scope.holderChildIdentity.pid
    && identity.holderChildIdentity.startTime === scope.holderChildIdentity.startTime
    && identity.threadId === scope.threadId;
}

// parse a complete nonempty answer set for the exact question ids
function questionAnswers(value: unknown, identity: NativeAnswerRequestIdentity): NativeQuestionAnswers | undefined {
  const record = objectRecord(value);
  // require exactly one answer entry for every observed question
  if (record === undefined || !exactKeys(record, identity.questionIds)) return undefined;
  const entries: Array<[string, { answers: [string] }]> = [];
  // preserve the request's question order in canonical storage
  for (const questionId of identity.questionIds) {
    const entry = objectRecord(record[questionId]);
    // accept only the native one-answer field shape
    if (entry === undefined || !exactKeys(entry, ['answers']) || !Array.isArray(entry.answers) || entry.answers.length !== 1 || !boundedString(entry.answers[0], 8192) || entry.answers[0].trim().length === 0) return undefined;
    entries.push([questionId, { answers: [entry.answers[0]] }]);
  }
  const answers = Object.fromEntries(entries) as NativeQuestionAnswers;
  const roundTrip = objectRecord(JSON.parse(JSON.stringify(answers)) as unknown);
  // require every protocol id to survive as an own serialized key
  if (roundTrip === undefined || !exactKeys(roundTrip, identity.questionIds)) return undefined;
  return answers;
}

// hash one canonical value without exposing answer content in metadata
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// derive the exact request key from every authority and protocol identity field
function requestKey(identity: NativeAnswerRequestIdentity): string {
  return digest(identity);
}

// derive one operation id from the exact request and explicit answer digest
function operationId(key: string, answerDigest: string): string {
  return digest([key, answerDigest]);
}

// accept only finite nonnegative durable timestamps
function timestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

// accept only an explicit permission outcome
function permissionDecision(value: unknown): value is NativeAnswerPermissionDecision {
  return value === 'grant' || value === 'deny' || value === 'cancel';
}

// parse one metadata-only durable operation and recompute its identity proofs
function durableOperation(value: unknown): DurableAnswerOperation | undefined {
  const record = objectRecord(value);
  // reject incomplete base records before metadata validation
  if (record === undefined || typeof record.state !== 'string') return undefined;
  const pending = record.state === 'accepted' || record.state === 'submitted';
  const terminal = record.state === 'resolved' || record.state === 'unknown';
  const identity = requestIdentity(record.identity);
  const permission = identity?.requestKind === 'permission';
  const keys = ['id', 'identity', 'answerDigest', 'state', 'acceptedAt', 'updatedAt', 'requestKey', ...(permission ? ['permissionDecision'] : [])];
  // require known states and exact metadata-only records
  if (!pending && !terminal || identity === undefined || !exactKeys(record, keys) || permission && !permissionDecision(record.permissionDecision) || typeof record.id !== 'string' || !digestPattern.test(record.id) || typeof record.requestKey !== 'string' || !digestPattern.test(record.requestKey) || typeof record.answerDigest !== 'string' || !digestPattern.test(record.answerDigest) || !timestamp(record.acceptedAt) || !timestamp(record.updatedAt) || record.updatedAt < record.acceptedAt) return undefined;
  // bind metadata to the exact request rather than trusting stored hashes
  if (requestKey(identity) !== record.requestKey || operationId(record.requestKey, record.answerDigest) !== record.id) return undefined;
  return {
    id: record.id,
    identity,
    answerDigest: record.answerDigest,
    state: record.state as NativeAnswerState,
    acceptedAt: record.acceptedAt,
    updatedAt: record.updatedAt,
    requestKey: record.requestKey,
    ...(permission ? { permissionDecision: record.permissionDecision as NativeAnswerPermissionDecision } : {})
  };
}

// parse and redact one legacy operation before it can enter current durable state
function legacyDurableOperation(value: unknown): LegacyDurableAnswerOperation | undefined {
  const record = objectRecord(value);
  // reject incomplete legacy records before state-specific validation
  if (record === undefined || typeof record.state !== 'string') return undefined;
  const pending = record.state === 'accepted' || record.state === 'submitted';
  const terminal = record.state === 'resolved' || record.state === 'unknown';
  const identity = requestIdentity(record.identity);
  const permission = identity?.requestKind === 'permission';
  const keys = ['id', 'identity', 'answerDigest', 'state', 'acceptedAt', 'updatedAt', 'requestKey', ...(permission ? ['permissionDecision'] : []), ...(pending ? ['answer'] : [])];
  // require the exact v1 shape before trusting its digest metadata
  if (!pending && !terminal || identity === undefined || !exactKeys(record, keys) || permission && !permissionDecision(record.permissionDecision) || typeof record.id !== 'string' || !digestPattern.test(record.id) || typeof record.requestKey !== 'string' || !digestPattern.test(record.requestKey) || typeof record.answerDigest !== 'string' || !digestPattern.test(record.answerDigest) || !timestamp(record.acceptedAt) || !timestamp(record.updatedAt) || record.updatedAt < record.acceptedAt) return undefined;
  // bind legacy metadata to the exact request
  if (requestKey(identity) !== record.requestKey || operationId(record.requestKey, record.answerDigest) !== record.id) return undefined;
  const answer = pending ? questionAnswers(record.answer, identity) : undefined;
  // validate legacy plaintext before redacting it
  if (pending && (answer === undefined || digest({ answer, ...(permission ? { permissionDecision: record.permissionDecision } : {}) }) !== record.answerDigest)) return undefined;
  return {
    id: record.id,
    identity,
    answerDigest: record.answerDigest,
    state: record.state as NativeAnswerState,
    acceptedAt: record.acceptedAt,
    updatedAt: record.updatedAt,
    requestKey: record.requestKey,
    ...(permission ? { permissionDecision: record.permissionDecision as NativeAnswerPermissionDecision } : {}),
    ...(answer === undefined ? {} : { answer })
  };
}

// parse the whole bounded journal and identify a required v1 redaction write
function parseJournal(raw: string | undefined): ParsedAnswerJournal {
  // an absent journal represents no prior answer operations
  if (raw === undefined) return { journal: { version: 2, operations: [] }, migrated: false };
  let value: unknown;
  try { value = JSON.parse(raw) as unknown; } catch { throw new Error('invalid native answer journal'); }
  const record = objectRecord(value);
  // reject widened top-level state and excessive on-disk operation counts
  if (record === undefined || !exactKeys(record, ['version', 'operations']) || record.version !== 1 && record.version !== 2 || !Array.isArray(record.operations) || record.operations.length > defaultMaximumOperations) throw new Error('invalid native answer journal');
  const migrated = record.version === 1;
  const operations: DurableAnswerOperation[] = [];
  // validate every operation before using any durable state
  for (const value of record.operations) {
    const parsed = migrated ? legacyDurableOperation(value) : durableOperation(value);
    // reject a partially valid journal instead of dropping authority records
    if (parsed === undefined || operations.some(existing => existing.id === parsed.id || existing.requestKey === parsed.requestKey)) throw new Error('invalid native answer journal');
    // retain the validated v1 state until load can timestamp ambiguous pending work
    operations.push({
      id: parsed.id,
      identity: parsed.identity,
      answerDigest: parsed.answerDigest,
      state: parsed.state,
      acceptedAt: parsed.acceptedAt,
      updatedAt: parsed.updatedAt,
      requestKey: parsed.requestKey,
      ...(parsed.permissionDecision === undefined ? {} : { permissionDecision: parsed.permissionDecision })
    });
  }
  return { journal: { version: 2, operations }, migrated };
}

// expose content-free metadata with an explicit recovery prohibition
function publicOperation(operation: DurableAnswerOperation): NativeAnswerOperation {
  return {
    id: operation.id,
    identity: operation.identity,
    answerDigest: operation.answerDigest,
    state: operation.state,
    acceptedAt: operation.acceptedAt,
    updatedAt: operation.updatedAt,
    ...(operation.permissionDecision === undefined ? {} : { permissionDecision: operation.permissionDecision }),
    recoveryDisposition: 'do-not-resend'
  };
}

/**
 * Owner-private durable answer metadata for native structured questions. The journal never stores
 * answer bytes and gives duplicate or recovered operations a do-not-submit disposition.
 */
export class NativeAnswerJournal {
  private readonly directory: string;
  private readonly path: string;
  private readonly maximumOperations: number;
  private readonly maximumBytes: number;
  private readonly answerRetentionMs: number;
  private readonly metadataRetentionMs: number;
  private readonly now: () => number;
  private mutation = Promise.resolve();

  // bind one journal to the checkout-local private state directory
  constructor(checkout: string, options: NativeAnswerJournalOptions = {}) {
    this.directory = join(checkout, '.data', 'native-question-answers');
    this.path = join(this.directory, journalFile);
    this.maximumOperations = options.maximumOperations ?? defaultMaximumOperations;
    this.maximumBytes = options.maximumBytes ?? defaultMaximumBytes;
    this.answerRetentionMs = options.answerRetentionMs ?? defaultAnswerRetentionMs;
    this.metadataRetentionMs = options.metadataRetentionMs ?? defaultMetadataRetentionMs;
    this.now = options.now ?? Date.now;
    // reject options that could disable the durable safety bounds
    if (!Number.isSafeInteger(this.maximumOperations) || this.maximumOperations < 1 || this.maximumOperations > defaultMaximumOperations || !Number.isSafeInteger(this.maximumBytes) || this.maximumBytes < 1024 || this.maximumBytes > defaultMaximumBytes || !Number.isSafeInteger(this.answerRetentionMs) || this.answerRetentionMs < 1 || !Number.isSafeInteger(this.metadataRetentionMs) || this.metadataRetentionMs < 1) throw new RangeError('invalid native answer journal bounds');
  }

  // durably accept one complete answer after caller-proven operator authority
  async accept(identityValue: NativeAnswerRequestIdentity, answerValue: NativeQuestionAnswers, authority: NativeAnswerAuthority): Promise<NativeAnswerAcceptance> {
    return await this.serialize(async () => {
      const identity = requestIdentity(identityValue);
      // authority and identity must be explicit at the admission boundary
      if (identity === undefined || authority?.kind !== identity.requestKind || authority.kind === 'question' && authority.answerAuthorized !== true || authority.kind === 'permission' && (!permissionDecision(authority.decision) || authority.decision === 'grant' && (authority.actor !== 'operator' || authority.operatorAuthorized !== true))) throw new Error('invalid native answer acceptance');
      const answer = questionAnswers(answerValue, identity);
      // partial or empty answer sets never enter durable state
      if (answer === undefined) throw new Error('invalid native answer acceptance');
      const journal = await this.load();
      const changed = this.maintain(journal);
      const key = requestKey(identity);
      const decision = authority.kind === 'permission' ? authority.decision : undefined;
      const answerDigest = digest({ answer, ...(decision === undefined ? {} : { permissionDecision: decision }) });
      const existing = journal.operations.find(operation => operation.requestKey === key);
      // exact duplicate acceptance is idempotent and never authorizes another send
      if (existing !== undefined) {
        if (changed) await this.persist(journal);
        if (existing.answerDigest !== answerDigest) throw new NativeAnswerConflictError();
        return { created: false, disposition: 'do-not-submit', operation: publicOperation(existing) };
      }
      const at = this.currentTime();
      const operation: DurableAnswerOperation = { id: operationId(key, answerDigest), identity, answerDigest, state: 'accepted', acceptedAt: at, updatedAt: at, requestKey: key, ...(decision === undefined ? {} : { permissionDecision: decision }) };
      this.makeCapacity(journal, operation);
      journal.operations.push(operation);
      await this.persist(journal);
      return { created: true, disposition: 'submit-once', operation: publicOperation(operation) };
    });
  }

  // record that the one permitted response write completed
  async markSubmitted(id: string): Promise<NativeAnswerOperation> {
    return await this.transition(id, 'submitted');
  }

  // close one operation only after exact upstream resolution proof
  async markResolved(id: string): Promise<NativeAnswerOperation> {
    return await this.transition(id, 'resolved');
  }

  // close an unreconcilable operation without retrying its answer
  async markUnknown(id: string): Promise<NativeAnswerOperation> {
    return await this.transition(id, 'unknown');
  }

  // read one content-free operation while applying retention
  async get(id: string): Promise<NativeAnswerOperation | undefined> {
    return await this.serialize(async () => {
      const journal = await this.load();
      // make expiry and answer erasure durable on observation
      if (this.maintain(journal)) await this.persist(journal);
      const operation = journal.operations.find(candidate => candidate.id === id);
      return operation === undefined ? undefined : publicOperation(operation);
    });
  }

  // list bounded content-free operations in durable order
  async list(): Promise<NativeAnswerOperation[]> {
    return await this.serialize(async () => {
      const journal = await this.load();
      // make expiry and answer erasure durable on observation
      if (this.maintain(journal)) await this.persist(journal);
      return journal.operations.map(publicOperation);
    });
  }

  // reconcile durable answer state against one authoritative same-process thread resume
  async reconcileResume(scopeValue: NativeAnswerProcessScope, pendingValue?: NativeAnswerRequestIdentity, resolvedRequestIds: readonly (string | number)[] = []): Promise<NativeAnswerResumeResult> {
    return await this.serialize(async () => {
      const scope = processScope(scopeValue);
      const pending = pendingValue === undefined ? undefined : requestIdentity(pendingValue);
      // a pending request must belong to the exact immutable process and thread
      if (scope === undefined || pending !== undefined && !inProcessScope(pending, scope) || pendingValue !== undefined && pending === undefined || resolvedRequestIds.some(requestId => !protocolId(requestId))) throw new Error('invalid native answer resume reconciliation');
      const journal = await this.load();
      let changed = this.maintain(journal);
      let resolved = 0;
      let disposition: NativeAnswerResumeDisposition = pending === undefined ? 'none' : 'unanswered';
      const pendingKey = pending === undefined ? undefined : requestKey(pending);
      const resolvedIds = new Set(resolvedRequestIds.map(requestId => `${typeof requestId}:${String(requestId)}`));
      // settle only operations bound to this exact surviving process and thread
      for (const operation of journal.operations) {
        if (!inProcessScope(operation.identity, scope)) continue;
        const explicitlyResolved = resolvedIds.has(`${typeof operation.identity.requestId}:${String(operation.identity.requestId)}`);
        // only an exact native resolution observation can prove successful consumption
        if (explicitlyResolved && operation.state !== 'resolved') {
          operation.state = 'resolved';
          operation.updatedAt = this.currentTime();
          resolved += 1;
          changed = true;
          if (pendingKey === operation.requestKey) disposition = 'conflict';
          continue;
        }
        // an exact pending request cannot be treated as resolved or answered again
        if (pendingKey !== undefined && operation.requestKey === pendingKey) {
          if (operation.state === 'resolved') disposition = 'conflict';
          else if (operation.state === 'unknown') disposition = 'unknown';
          else {
            operation.state = 'unknown';
            operation.updatedAt = this.currentTime();
            disposition = 'unknown';
            changed = true;
          }
          continue;
        }
        // absence without exact native resolution is ambiguous and forbids retry
        if ((pendingKey === undefined || operation.requestKey !== pendingKey) && (operation.state === 'accepted' || operation.state === 'submitted')) {
          operation.state = 'unknown';
          operation.updatedAt = this.currentTime();
          disposition = 'unknown';
          changed = true;
        }
        // retain an existing unknown outcome visibly until exact resolution or retention cleanup
        if ((pendingKey === undefined || operation.requestKey !== pendingKey) && operation.state === 'unknown') disposition = 'unknown';
      }
      // publish all reconciliation transitions in one private atomic write
      if (changed) await this.persist(journal);
      return { pending: disposition, resolved };
    });
  }

  // serialize mutations and maintenance within the owning holder process
  private async serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(action, action);
    this.mutation = result.then(() => undefined, () => undefined);
    return await result;
  }

  // load one owner-private bounded journal after validating its directory
  private async load(): Promise<DurableAnswerJournal> {
    await this.ensurePrivateDirectory();
    await this.removeAbandonedWrites();
    const parsed = parseJournal(await readBounded(this.path, true, true, this.maximumBytes));
    // redact a fully validated v1 journal before exposing any migrated metadata
    if (parsed.migrated) {
      const at = this.currentTime();
      // recovered pending work is ambiguous and can never authorize a resend
      for (const operation of parsed.journal.operations) {
        if (operation.state !== 'accepted' && operation.state !== 'submitted') continue;
        operation.state = 'unknown';
        operation.updatedAt = Math.max(operation.updatedAt, at);
      }
      await this.persist(parsed.journal);
    }
    return parsed.journal;
  }

  // retire non-authoritative crash artifacts without reading their contents
  private async removeAbandonedWrites(): Promise<void> {
    const paths = (await readdir(this.directory))
      .filter(name => journalTemporaryPattern.test(name))
      .map(name => join(this.directory, name));
    // require every candidate to be an ordinary private writer artifact
    for (const path of paths) {
      const details = await lstat(path);
      // reject unexpected ownership links or exposure before touching any artifact
      if (!details.isFile() || details.uid !== process.getuid?.() || (details.mode & 0o7777) !== 0o600 || details.nlink !== 1) {
        throw new Error('invalid native answer journal temporary file');
      }
    }
    // serialize cleanup with journal mutations and never recover answers from temp files
    for (const path of paths) {
      await unlink(path);
    }
    // make removal durable even when the canonical journal needs no migration
    if (paths.length > 0) {
      const directory = await open(this.directory, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
  }

  // require the journal directory to remain account-owned and mode 0700
  private async ensurePrivateDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const details = await lstat(this.directory);
    const owner = process.getuid?.();
    // reject links, foreign ownership and any remaining exposure
    if (!details.isDirectory() || details.isSymbolicLink() || (details.mode & 0o077) !== 0 || owner !== undefined && details.uid !== owner) throw new Error('invalid native answer journal directory');
  }

  // read one safe monotonic wall-clock sample for durable ordering
  private currentTime(): number {
    const value = this.now();
    // reject clocks that cannot be represented durably
    if (!timestamp(value)) throw new Error('invalid native answer journal clock');
    return value;
  }

  // expire unresolved receipts and old terminal metadata without evicting live work
  private maintain(journal: DurableAnswerJournal): boolean {
    const at = this.currentTime();
    let changed = false;
    const retained: DurableAnswerOperation[] = [];
    // close expired pending receipts and remove expired terminal receipts
    for (const operation of journal.operations) {
      if ((operation.state === 'accepted' || operation.state === 'submitted') && at - operation.acceptedAt >= this.answerRetentionMs) {
        operation.state = 'unknown';
        operation.updatedAt = at;
        changed = true;
      }
      // terminal metadata has a separate bounded retention window
      if ((operation.state === 'resolved' || operation.state === 'unknown') && at - operation.updatedAt >= this.metadataRetentionMs) {
        changed = true;
        continue;
      }
      retained.push(operation);
    }
    // replace only when retention changed the durable catalog
    if (changed) journal.operations = retained;
    return changed;
  }

  // reserve operation and byte capacity by dropping oldest terminal metadata only
  private makeCapacity(journal: DurableAnswerJournal, operation: DurableAnswerOperation): void {
    const terminal = (): DurableAnswerOperation[] => journal.operations
      .filter(candidate => candidate.state === 'resolved' || candidate.state === 'unknown')
      .sort((left, right) => left.updatedAt - right.updatedAt || left.id.localeCompare(right.id));
    // remove only terminal receipts until the operation count has room
    while (journal.operations.length >= this.maximumOperations) {
      const removable = terminal()[0];
      // unresolved operations are never evicted for new answers
      if (removable === undefined) throw new NativeAnswerCapacityError();
      journal.operations = journal.operations.filter(candidate => candidate.id !== removable.id);
    }
    // remove only terminal receipts until the serialized file fits
    while (this.serializedBytes({ version: 2, operations: [...journal.operations, operation] }) > this.maximumBytes) {
      const removable = terminal()[0];
      // an oversized answer or all-unresolved journal fails closed
      if (removable === undefined) throw new NativeAnswerCapacityError();
      journal.operations = journal.operations.filter(candidate => candidate.id !== removable.id);
    }
  }

  // apply one legal state transition to metadata-only durable state
  private async transition(id: string, next: Exclude<NativeAnswerState, 'accepted'>): Promise<NativeAnswerOperation> {
    return await this.serialize(async () => {
      // require one exact content-free operation id
      if (!digestPattern.test(id)) throw new Error('invalid native answer operation id');
      const journal = await this.load();
      const changed = this.maintain(journal);
      const operation = journal.operations.find(candidate => candidate.id === id);
      // never infer an operation from a missing durable identity
      if (operation === undefined) {
        if (changed) await this.persist(journal);
        throw new Error('native answer operation not found');
      }
      // exact repeated terminal/submitted observations are idempotent
      if (operation.state === next) {
        if (changed) await this.persist(journal);
        return publicOperation(operation);
      }
      const allowed = next === 'submitted'
        ? operation.state === 'accepted'
        : next === 'resolved'
          ? operation.state === 'accepted' || operation.state === 'submitted' || operation.state === 'unknown'
          : operation.state === 'accepted' || operation.state === 'submitted';
      // only exact later resolution may close a previously unknown outcome
      if (!allowed) throw new Error('invalid native answer operation transition');
      operation.state = next;
      operation.updatedAt = this.currentTime();
      await this.persist(journal);
      return publicOperation(operation);
    });
  }

  // count utf8 bytes exactly as they will be published
  private serializedBytes(journal: DurableAnswerJournal): number {
    return Buffer.byteLength(`${JSON.stringify(journal)}\n`);
  }

  // atomically publish a validated bounded owner-private journal
  private async persist(journal: DurableAnswerJournal): Promise<void> {
    const serialized = `${JSON.stringify(journal)}\n`;
    const parsed = parseJournal(serialized);
    // refuse a torn or oversized in-memory state before touching disk
    if (this.serializedBytes(journal) > this.maximumBytes || parsed.migrated || parsed.journal.operations.length !== journal.operations.length) throw new NativeAnswerCapacityError();
    await writePrivate(this.path, serialized);
    const details = await lstat(this.path);
    const owner = process.getuid?.();
    // verify the atomically published file retained owner-only permissions
    if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0 || owner !== undefined && details.uid !== owner) throw new Error('invalid native answer journal file');
  }
}
