import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { nativeCodexAnswers, nativeCodexQuestion, type CodexServerRequest, type NativeCodexQuestionRequest } from './codex.js';
import type { CodexConductorLease } from './codex-conductor-holder-control.js';
import { isObject } from './structured.js';

const maxPermitBytes = 4096;
// exhaustion holds new answers until explicit, proved physical retirement and recovery
const maximumPermits = 256;
const filename = /^[a-f0-9]{64}\.(?:permit|spent)$/u;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const identity = z.string().regex(/^[a-zA-Z0-9_.:-]{1,160}$/u);
const sequence = z.number().int().positive().safe();
const scopeSchema = z.object({ ownerAgentId: identity, projectId: identity, holderId: identity, generation: identity }).strict();
const bindingSchema = scopeSchema.extend({ epoch: sequence, threadId: identity, turnId: identity, itemId: identity,
  requestId: z.number().int().nonnegative().safe(), questionDigest: digest, answerDigest: digest }).strict();
const unsignedSchema = z.object({ schema: z.literal('rac-codex-conductor-operator-permit/v1'), binding: bindingSchema,
  decisionDigest: digest, nonce: z.string().uuid() }).strict();
const permitSchema = unsignedSchema.extend({ mac: digest }).strict();

export type CodexConductorOperatorScope = Readonly<z.infer<typeof scopeSchema>>;
export type CodexConductorOperatorBinding = Readonly<z.infer<typeof bindingSchema>>;
export type CodexConductorPermitDirectory = Readonly<{ path: string; device: string; inode: string; uid: number }>;
export type CodexConductorOperatorAdmission = Readonly<{
  /** prove the accepted operator decision rather than accepting a role, Boolean or MAC */
  accept(binding: CodexConductorOperatorBinding, observation: unknown): string | undefined | Promise<string | undefined>;
  /** independently verify the same durable accepted decision at both issue and consume */
  verifyReceipt(binding: CodexConductorOperatorBinding, decisionDigest: string): boolean;
  /** recheck the exact live holder/controller and pending question */
  current(binding: CodexConductorOperatorBinding): boolean;
}>;

// hash only bounded canonical data, never write raw operator answers to the permit store
function sha(value: string) { return createHash('sha256').update(value).digest('hex'); }

// bind the complete displayed prompt, ordering and flags rather than reusing opaque ids
function digestQuestion(native: NativeCodexQuestionRequest): string {
  return sha(JSON.stringify(['rac-native-codex-question-display/v1', native.isBlocking,
    native.questions.map(question => [question.id, question.header, question.question, question.isOther, question.isSecret,
      question.options.map(option => [option.label, option.description])])]));
}

/** let the trusted operator journal bind the actual displayed callback without storing its text */
export function codexConductorQuestionDisplayDigest(request: CodexServerRequest): string | undefined {
  const native = nativeCodexQuestion(request);
  return native === undefined ? undefined : digestQuestion(native);
}

// bind one exact native callback without treating its parameters as authority
function bindingOf(scope: CodexConductorOperatorScope, lease: CodexConductorLease, request: CodexServerRequest,
  answers: Readonly<Record<string, string>>, answerKey: Buffer): CodexConductorOperatorBinding | undefined {
  const native = nativeCodexQuestion(request);
  const canonical = nativeCodexAnswers(request, { ...answers });
  // a non-question or partial/invalid answer cannot identify an operator decision
  if (native === undefined || canonical === undefined) return undefined;
  const questionDigest = digestQuestion(native);
  // keyed digests do not disclose low-entropy or secret answers through receipt guessing
  const answerDigest = createHmac('sha256', answerKey).update('rac-conductor/operator-answer/digest/v1\0')
    .update(JSON.stringify([questionDigest, native.questions.map(question => [question.id, canonical[question.id].answers[0]])])).digest('hex');
  const parsed = bindingSchema.safeParse({ ...scope, epoch: lease.epoch, threadId: native.threadId, turnId: native.turnId, itemId: native.itemId,
    requestId: request.id, questionDigest, answerDigest });
  return parsed.success ? Object.freeze(parsed.data) : undefined;
}

// retain the native canonical shape when called by the holder confirmation boundary
export function codexConductorQuestionReplyFields(value: unknown): Record<string, string> | undefined {
  if (!isObject(value) || Object.keys(value).length !== 1 || !isObject(value.answers) || Object.keys(value.answers).length > 16) return undefined;
  const entries: Array<[string, string]> = [];
  // exactly one explicit value per field
  for (const [name, row] of Object.entries(value.answers)) {
    if (!isObject(row) || Object.keys(row).length !== 1 || !Array.isArray(row.answers) || row.answers.length !== 1
      || typeof row.answers[0] !== 'string') return undefined;
    entries.push([name, row.answers[0]]);
  }
  return Object.fromEntries(entries);
}

// another controller epoch, display or answer cannot mint a second physical callback decision
function route(binding: CodexConductorOperatorBinding): string {
  const { holderId, generation, threadId, turnId, itemId, requestId } = binding;
  return sha(JSON.stringify([holderId, generation, threadId, turnId, itemId, requestId]));
}

// an alias or substituted inode cannot create a different permit directory
function checkDirectory(directory: CodexConductorPermitDirectory, fd: number): void {
  const opened = fstatSync(fd, { bigint: true });
  const named = lstatSync(directory.path, { bigint: true });
  if (!opened.isDirectory() || !named.isDirectory() || realpathSync(directory.path) !== directory.path
    || opened.dev !== named.dev || opened.ino !== named.ino || String(opened.dev) !== directory.device || String(opened.ino) !== directory.inode
    || Number(opened.uid) !== directory.uid || opened.uid !== named.uid || (opened.mode & 0o7777n) !== 0o700n || opened.mode !== named.mode) {
    throw new Error('Conductor permit directory changed');
  }
}

// read only a pinned private regular permit and do not follow a replacement
function readPermit(path: string, uid: number): z.infer<typeof permitSchema> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || Number(opened.uid) !== uid || opened.nlink !== 1n || (opened.mode & 0o7777n) !== 0o600n
      || opened.size < 1n || opened.size > BigInt(maxPermitBytes)) throw new Error('Conductor operator permit unavailable');
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    const named = lstatSync(path, { bigint: true });
    // invalid utf8 or a raced filename is not a signed decision
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
    if (BigInt(size) !== opened.size || opened.dev !== named.dev || opened.ino !== named.ino
      || opened.size !== named.size || opened.mtimeNs !== named.mtimeNs || opened.ctimeNs !== named.ctimeNs
      || opened.uid !== named.uid || opened.mode !== named.mode || opened.nlink !== named.nlink) throw new Error('Conductor operator permit changed');
    const permit = permitSchema.parse(JSON.parse(decoded));
    // canonical serialization excludes duplicate keys or ambiguous signed preimages
    if (JSON.stringify(permit) !== decoded) throw new Error('Conductor operator permit encoding unavailable');
    return permit;
  } finally { closeSync(fd); }
}

// exclusive durable files are never repaired or replaced after an uncertain write
function publish(path: string, directory: number, value: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const opened = fstatSync(fd);
    // an exclusive create still has to yield one private named record
    if (!opened.isFile() || opened.uid !== process.getuid?.() || opened.nlink !== 1 || (opened.mode & 0o7777) !== 0o600) throw new Error('Conductor permit publication unavailable');
    writeFileSync(fd, value);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  fsyncSync(directory);
}

// inspect only the bounded dedicated permit directory
function permitCapacity(anchor: string): boolean {
  const directory = opendirSync(anchor);
  let seen = 0;
  let permits = 0;
  try {
    // never allocate a complete attacker-controlled directory listing
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      if (++seen > maximumPermits * 2 || !entry.isFile() || !filename.test(entry.name)) return false;
      if (entry.name.endsWith('.permit')) permits++;
    }
    return permits < maximumPermits;
  } finally { directory.closeSync(); }
}

/**
 * Host-private single-use operator decisions; a controller key alone cannot issue or spend one.
 * The per-holder cap holds additional answers without eviction. Recover only after explicit
 * retirement is independently proved; never reclaim spent markers on a still-live holder.
 */
export class CodexConductorOperatorPermits {
  readonly #key: Buffer;
  private readonly scope: CodexConductorOperatorScope;
  private readonly directory: CodexConductorPermitDirectory;
  private readonly authority: CodexConductorOperatorAdmission;
  private closed = false;

  // derive a distinct signing key without retaining or serializing the controller material
  constructor(directory: CodexConductorPermitDirectory, holderKey: Buffer, scope: CodexConductorOperatorScope, authority: CodexConductorOperatorAdmission) {
    if (!Buffer.isBuffer(holderKey) || holderKey.length !== 32 || !isAbsolute(directory.path) || normalize(directory.path) !== directory.path || directory.path.endsWith('/')
      || /[\x00-\x1f\x7f\p{Cs}]/u.test(directory.path) || !/^\d+$/u.test(directory.device)
      || !/^\d+$/u.test(directory.inode) || directory.uid !== process.getuid?.()
      || typeof authority?.accept !== 'function' || typeof authority.verifyReceipt !== 'function' || typeof authority.current !== 'function') {
      throw new Error('Conductor operator permit authority unavailable');
    }
    this.scope = Object.freeze(scopeSchema.parse(scope));
    this.directory = Object.freeze({ ...directory });
    this.authority = Object.freeze({ ...authority });
    this.#key = createHmac('sha256', holderKey).update('rac-conductor/operator-permit/key/v1\0')
      .update(JSON.stringify(this.scope)).digest();
  }

  // persist only independently accepted answers, never merely an asserted operator flag
  async issue(lease: CodexConductorLease, request: CodexServerRequest, answer: Readonly<Record<string, string>>, observation: unknown): Promise<boolean> {
    try {
      const binding = bindingOf(this.scope, lease, request, answer, this.#key);
      if (binding === undefined || this.closed || this.authority.current(binding) !== true) return false;
      const receipt = await this.authority.accept(binding, observation);
      if (!digest.safeParse(receipt).success || this.closed) return false;
      const decisionDigest = receipt!;
      return this.locked((anchor, fd) => {
        if (!permitCapacity(anchor) || !this.valid(binding, decisionDigest)) return false;
        const permit = unsignedSchema.parse({ schema: 'rac-codex-conductor-operator-permit/v1', binding, decisionDigest, nonce: randomUUID() });
        publish(join(anchor, `${route(binding)}.permit`), fd, JSON.stringify({ ...permit, mac: this.sign(permit) }));
        return this.valid(binding, decisionDigest);
      });
    } catch { return false; }
  }

  // spend before returning to the holder writer, even when its subsequent write is uncertain
  consume(lease: CodexConductorLease, request: CodexServerRequest, result: unknown): boolean {
    try {
      const fields = codexConductorQuestionReplyFields(result);
      const binding = fields === undefined ? undefined : bindingOf(this.scope, lease, request, fields, this.#key);
      if (binding === undefined || this.closed || this.authority.current(binding) !== true) return false;
      return this.locked((anchor, fd) => {
        const name = route(binding);
        const { mac, ...permit } = readPermit(join(anchor, `${name}.permit`), this.directory.uid);
        if (!isDeepStrictEqual(binding, permit.binding) || !timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(this.sign(permit), 'hex'))
          || !this.valid(binding, permit.decisionDigest)) return false;
        publish(join(anchor, `${name}.spent`), fd, '');
        // last owner/decision check happens synchronously before the caller's native write
        return this.valid(binding, permit.decisionDigest);
      });
    } catch { return false; }
  }

  // retire in-memory signing authority without removing any spent evidence
  close(): void { this.closed = true; this.#key.fill(0); }

  // require current decision provenance in addition to signature integrity
  private valid(binding: CodexConductorOperatorBinding, receipt: string): boolean {
    return !this.closed && this.authority.current(binding) === true && this.authority.verifyReceipt(binding, receipt) === true
      && !this.closed && this.authority.current(binding) === true;
  }

  // domain-separate the exact signed nonsecret acceptance coordinates
  private sign(permit: z.infer<typeof unsignedSchema>): string {
    return createHmac('sha256', this.#key).update('rac-conductor/operator-permit/document/v1\0').update(JSON.stringify(permit)).digest('hex');
  }

  // serialize durable reservations across processes by the exact private directory description
  private locked(use: (anchor: string, fd: number) => boolean): boolean {
    const fd = openSync(this.directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      checkDirectory(this.directory, fd);
      const lock = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'],
        { stdio: ['ignore', 'ignore', 'ignore', fd], env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 1000 });
      if (lock.error !== undefined || lock.status !== 0) return false;
      checkDirectory(this.directory, fd);
      const result = use(`/proc/self/fd/${fd}`, fd);
      checkDirectory(this.directory, fd);
      return result;
    } finally { closeSync(fd); }
  }
}
