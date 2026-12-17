import { spawnSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { settleCodexConductorBrowserAnswer, type CodexConductorBrowserAnswer, type CodexConductorBrowserAuthority } from '../auth/codex-conductor-answer.js';
import { nativeCodexAnswers, nativeCodexQuestion, type CodexRpcEnvelope, type CodexServerRequest } from './codex.js';
import { codexConductorQuestionDisplayDigest } from './codex-conductor-operator-permits.js';
import { isObject } from './structured.js';

const maximumAnswers = 256;
const maximumRowBytes = 8192;
const unavailable = 'Conductor operator acceptance unavailable';
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u);
const placeId = z.string().min(1).max(4096).refine(value => Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value));
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,19})$/u);
const cursor = z.number().nonnegative().int().safe();
const nativeBirth = z.object({ pid: z.number().int().min(2).max(0x7fff_ffff), startTime: z.string().regex(/^\d{1,24}$/u),
  bootId: z.string().uuid() }).strict();
const scopeSchema = z.object({ ownerAgentId: id, placeId, projectId: id, holderId: id, generation: id, native: nativeBirth }).strict();
const displaySchema = scopeSchema.extend({ epoch: cursor.positive(), cut: cursor, frame: cursor.positive() }).strict();
const observationSchema = displaySchema.extend({ questionId: digest }).strict();
const directorySchema = z.object({ path: z.string(), device: decimal, inode: decimal, uid: cursor }).strict();
const physicalSchema = z.object({ threadId: id, turnId: id, itemId: id, requestId: cursor }).strict();
const bindingSchema = observationSchema.extend({ callback: physicalSchema, displayDigest: digest, answerDigest: digest }).strict();
const acceptedSchema = z.object({ schema: z.literal('rac-codex-conductor-accepted-answer/v1'), binding: bindingSchema, reservationDigest: digest }).strict();
const dispatchSchema = z.object({ schema: z.literal('rac-codex-conductor-answer-dispatch-unknown/v1'), decisionDigest: digest }).strict();
const spentSchema = z.object({ schema: z.literal('rac-codex-conductor-answer-spent/v1'), decisionDigest: digest }).strict();
const resolvedSchema = z.object({ schema: z.literal('rac-codex-conductor-answer-resolved/v1'), decisionDigest: digest,
  epoch: cursor.positive(), frame: cursor.positive() }).strict();
const rowSchema = z.discriminatedUnion('schema', [acceptedSchema, dispatchSchema, spentSchema, resolvedSchema]);
const documentSchema = z.object({ row: rowSchema, mac: digest }).strict();
const expectedFilename = /^[a-f0-9]{64}\.(?:accepted|dispatch-unknown|spent|resolved)$/u;
type Row = z.infer<typeof rowSchema>;
type Binding = z.infer<typeof bindingSchema>;
type Stamp = Readonly<{ anchor: string; fd: number }>;

export type CodexConductorAnswerScope = Readonly<z.infer<typeof scopeSchema>>;
export type CodexConductorAnswerObservation = Readonly<z.infer<typeof observationSchema>>;
export type CodexConductorAnswerDirectory = Readonly<z.infer<typeof directorySchema>>;
export type CodexConductorAcceptedAnswer = Readonly<{ decisionDigest: string; row: z.infer<typeof acceptedSchema> }>;
export type CodexConductorAnswerResolution = Readonly<{ sequence: number; message: Readonly<CodexRpcEnvelope> }>;
export type CodexConductorAnswerCut = Readonly<{ epoch: number; cut: number; decisions: number; unsettled: number; digest: string }>;

// hash canonical nonsecret coordinates rather than low entropy answers
const sha = (value: string): string => createHash('sha256').update(value).digest('hex');

// derive one browser id from the authenticated stream and complete displayed question
export function codexConductorQuestionPresentation(display: Omit<CodexConductorAnswerObservation, 'questionId'>, request: CodexServerRequest): string | undefined {
  const observed = displaySchema.safeParse(display);
  const callback = physicalCallback(request);
  const questionDigest = codexConductorQuestionDisplayDigest(request);
  // a non-question or malformed source cannot mint a display identity
  if (!observed.success || callback === undefined || questionDigest === undefined) return undefined;
  return sha(JSON.stringify(['rac-conductor/question-presentation/v1', observed.data, callback, questionDigest]));
}

// derive physical identity from the native callback rather than request parameters from the browser
function physicalCallback(request: CodexServerRequest): z.infer<typeof physicalSchema> | undefined {
  const native = nativeCodexQuestion(request);
  // never mistake a tool, permission callback or response for a question
  if (request.kind !== 'request' || native === undefined) return undefined;
  const parsed = physicalSchema.safeParse({ threadId: native.threadId, turnId: native.turnId, itemId: native.itemId, requestId: request.id });
  return parsed.success ? parsed.data : undefined;
}

// ignore question text, answers and controller epochs when deduplicating the physical callback
function physicalKey(scope: CodexConductorAnswerScope, callback: z.infer<typeof physicalSchema>): string {
  return sha(JSON.stringify(['rac-conductor/physical-question/v1', scope.holderId, scope.generation, callback]));
}

// enforce exact kernel identity on the dedicated private journal directory
function checkDirectory(directory: CodexConductorAnswerDirectory, fd: number): void {
  const opened = fstatSync(fd, { bigint: true });
  const named = lstatSync(directory.path, { bigint: true });
  // reject aliases, replaced inodes and unsafe ownership or permissions
  if (!opened.isDirectory() || !named.isDirectory() || realpathSync(directory.path) !== directory.path
    || String(opened.dev) !== directory.device || String(opened.ino) !== directory.inode || Number(opened.uid) !== directory.uid
    || opened.dev !== named.dev || opened.ino !== named.ino || opened.uid !== named.uid || opened.mode !== named.mode
    || (opened.mode & 0o7777n) !== 0o700n) throw new Error(unavailable);
}

// hold further admissions rather than evicting possibly live callbacks
function hasCapacity(anchor: string): boolean {
  const directory = opendirSync(anchor);
  let rows = 0;
  let accepted = 0;
  try {
    // never allocate an unbounded directory listing
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      // foreign files and an unbounded directory both hold admission
      if (++rows > maximumAnswers * 4 || !entry.isFile() || !expectedFilename.test(entry.name)) return false;
      // count physical decisions rather than allowing marker eviction
      if (entry.name.endsWith('.accepted')) accepted += 1;
    }
    return accepted < maximumAnswers;
  } finally { directory.closeSync(); }
}

// detect partial, corrupt or substituted names without treating them as reusable
function exists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    // only absence allows creation
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// create one immutable private record, retaining even a failed partial publication
function publish(path: string, directory: number, value: string, uid: number): void {
  // admit only bounded content
  if (Buffer.byteLength(value) > maximumRowBytes) throw new Error(unavailable);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const file = fstatSync(fd, { bigint: true });
    // a new file must be private and singly linked before it can become evidence
    if (!file.isFile() || Number(file.uid) !== uid || file.nlink !== 1n || (file.mode & 0o7777n) !== 0o600n) throw new Error(unavailable);
    writeFileSync(fd, value);
    fsyncSync(fd);
    const confirmed = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    // confirm the synced record still owns its exact immutable filename
    if (confirmed.dev !== named.dev || confirmed.ino !== named.ino || confirmed.size !== BigInt(Buffer.byteLength(value))
      || named.size !== confirmed.size || named.mtimeNs !== confirmed.mtimeNs || named.ctimeNs !== confirmed.ctimeNs
      || named.uid !== file.uid || named.mode !== file.mode || named.nlink !== 1n) throw new Error(unavailable);
  } finally { closeSync(fd); }
  fsyncSync(directory);
}

// open the exact private authenticated row without following an alias or reading arbitrary content
function read(path: string, uid: number): z.infer<typeof documentSchema> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    // reject unsafe file shape before allocating the bounded buffer
    if (!opened.isFile() || Number(opened.uid) !== uid || opened.nlink !== 1n || (opened.mode & 0o7777n) !== 0o600n
      || opened.size < 1n || opened.size > BigInt(maximumRowBytes)) throw new Error(unavailable);
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    const named = lstatSync(path, { bigint: true });
    // detect writes, aliases and filename replacement during the bounded read
    if (BigInt(size) !== opened.size || opened.dev !== named.dev || opened.ino !== named.ino || opened.size !== named.size
      || opened.mtimeNs !== named.mtimeNs || opened.ctimeNs !== named.ctimeNs || opened.uid !== named.uid
      || opened.mode !== named.mode || opened.nlink !== named.nlink) throw new Error(unavailable);
    const encoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
    const parsed = documentSchema.parse(JSON.parse(encoded));
    // prohibit alternate encodings and duplicate field keys
    if (JSON.stringify(parsed) !== encoded) throw new Error(unavailable);
    return parsed;
  } finally { closeSync(fd); }
}

/** retain parent decisions for one exact holder without recovering or resending unknown writes */
export class CodexConductorAcceptedAnswers {
  private readonly directory: CodexConductorAnswerDirectory;
  private readonly scope: CodexConductorAnswerScope;
  readonly #key: Buffer;
  private closed = false;

  // consume only in-memory key material from the trusted generation provider
  constructor(directory: CodexConductorAnswerDirectory, generationKey: Buffer, scope: CodexConductorAnswerScope,
    private readonly browserAuthority?: CodexConductorBrowserAuthority) {
    this.directory = Object.freeze(directorySchema.parse(directory));
    this.scope = Object.freeze(scopeSchema.parse(scope));
    const path = directory.path;
    // the provider must pin a canonical directory and a separate 256-bit generation key
    if (!isAbsolute(path) || normalize(path) !== path || path.endsWith('/') || Buffer.byteLength(path) > 4096
      || /[\x00-\x1f\x7f\p{Cs}]/u.test(path) || directory.uid !== process.getuid?.() || !Buffer.isBuffer(generationKey)
      || generationKey.length !== 32) throw new Error(unavailable);
    this.#key = createHmac('sha256', generationKey).update('rac-conductor/operator-acceptance/key/v1\0').update(JSON.stringify(this.scope)).digest();
  }

  // persist acceptance and dispatch uncertainty before the one eligible enqueue
  async acceptAndDispatch(capability: CodexConductorBrowserAnswer, observation: CodexConductorAnswerObservation, request: CodexServerRequest,
    supplied: Readonly<Record<string, string>>, current: () => boolean, enqueue: () => undefined): Promise<boolean> {
    try {
      const answers = Object.freeze({ ...supplied });
      const binding = this.binding(observation, request, answers);
      // obscure incorrect browser input and retired native identities alike
      if (this.closed || this.browserAuthority === undefined || binding === undefined || !current()) return false;
      return await settleCodexConductorBrowserAnswer(this.browserAuthority, capability, { agentId: binding.ownerAgentId, placeId: binding.placeId,
        projectId: binding.projectId, questionId: binding.questionId, answers }, (reservation, browserCurrent) => {
        // the structured display, native callback and browser reservation must still be current after the wait
        const valid = (): boolean => !this.closed && browserCurrent() && current()
          && isDeepStrictEqual(binding, this.binding(observation, request, answers));
        const prepared = this.locked(({ anchor, fd }) => {
          const name = join(anchor, physicalKey(this.scope, binding.callback));
          // every file for this callback, even a partial write, blocks a second decision
          if (!valid() || !hasCapacity(anchor) || exists(`${name}.accepted`) || exists(`${name}.dispatch-unknown`)
            || exists(`${name}.spent`) || exists(`${name}.resolved`)) return false;
          const row = acceptedSchema.parse({ schema: 'rac-codex-conductor-accepted-answer/v1', binding,
            reservationDigest: this.mac('browser-reservation', JSON.stringify(reservation)) });
          const recorded = this.document(row);
          publish(`${name}.accepted`, fd, recorded, this.directory.uid);
          // a revoked decision is retained as accepted but must not reach any writer
          if (!valid()) return false;
          publish(`${name}.dispatch-unknown`, fd, this.document({ schema: 'rac-codex-conductor-answer-dispatch-unknown/v1',
            decisionDigest: sha(recorded) }), this.directory.uid);
          return true;
        });
        // unlock the journal for the independent holder verifier without inserting an async gap
        if (!prepared || !valid()) return false;
        return enqueue() === undefined;
      });
    } catch { return false; }
  }

  // verify a prepared decision against the holder's independent exact pending question and reply
  verifyDispatch(observation: CodexConductorAnswerObservation, request: CodexServerRequest, supplied: Readonly<Record<string, string>>): CodexConductorAcceptedAnswer | undefined {
    try {
      const binding = this.binding(observation, request, supplied);
      // no accepted receipt exists without the exact observation and canonical answer
      if (this.closed || binding === undefined) return undefined;
      return this.locked(({ anchor }) => this.dispatchable(join(anchor, physicalKey(this.scope, binding.callback)), binding));
    } catch { return undefined; }
  }

  // independently spend an accepted reply before the holder's sole synchronous native write
  consumeDispatch(observation: CodexConductorAnswerObservation, request: CodexServerRequest, supplied: Readonly<Record<string, string>>,
    current: () => boolean): boolean {
    try {
      const binding = this.binding(observation, request, supplied);
      // the exact holder callback must be current before and after the irreversible spend
      if (this.closed || binding === undefined || !current()) return false;
      const spent = this.locked(({ anchor, fd }) => {
        const name = join(anchor, physicalKey(this.scope, binding.callback));
        const accepted = this.dispatchable(name, binding);
        // do not admit a duplicate, mismatched or unconfirmed reply
        if (accepted === undefined || this.closed || !current() || !isDeepStrictEqual(binding, this.binding(observation, request, supplied))) return false;
        publish(`${name}.spent`, fd, this.document({ schema: 'rac-codex-conductor-answer-spent/v1', decisionDigest: accepted.decisionDigest }),
          this.directory.uid);
        return true;
      });
      return spent && !this.closed && current() && isDeepStrictEqual(binding, this.binding(observation, request, supplied));
    } catch { return false; }
  }

  // record only the exact native resolution observation, including after authenticated reattach
  resolve(observation: CodexConductorAnswerObservation, request: CodexServerRequest, frame: CodexConductorAnswerResolution, current: () => boolean): boolean {
    try {
      const observed = this.observation(observation, request);
      const callback = physicalCallback(request);
      const message = frame.message;
      // turn completion, local submission and unrelated notifications never settle uncertainty
      if (this.closed || observed === undefined || callback === undefined || !cursor.positive().safeParse(frame.sequence).success
        || frame.sequence <= observation.frame || message.kind !== 'notification' || message.method !== 'serverRequest/resolved'
        || !isObject(message.params) || message.params.threadId !== callback.threadId || message.params.requestId !== callback.requestId) return false;
      return this.locked(({ anchor, fd }) => {
        const name = join(anchor, physicalKey(this.scope, callback));
        // native cancellation can resolve an unanswered question without minting browser acceptance
        if (!exists(`${name}.accepted`)) return current() && !exists(`${name}.dispatch-unknown`) && !exists(`${name}.spent`) && !exists(`${name}.resolved`);
        const accepted = this.accepted(name);
        // a valid row from another physical callback cannot settle this one
        if (!isDeepStrictEqual(callback, accepted.row.binding.callback)) return false;
        const dispatched = exists(`${name}.dispatch-unknown`);
        // a partial or unrelated dispatch marker never constitutes authoritative evidence
        if (dispatched) {
          const dispatch = this.trusted(`${name}.dispatch-unknown`);
          // bind the dispatch marker to the exact accepted decision
          if (dispatch.row.schema !== 'rac-codex-conductor-answer-dispatch-unknown/v1'
            || dispatch.row.decisionDigest !== accepted.decisionDigest) return false;
        }
        // a spent marker is valid only for the very same prepared dispatch
        if (exists(`${name}.spent`)) {
          const spent = this.trusted(`${name}.spent`);
          // an orphan or corrupted spend cannot confer resolution authority
          if (!dispatched || spent.row.schema !== 'rac-codex-conductor-answer-spent/v1'
            || spent.row.decisionDigest !== accepted.decisionDigest) return false;
        }
        // retain the original physical decision even across epochs while refusing stale frames
        if (!current() || frame.sequence <= accepted.row.binding.frame || observation.epoch < accepted.row.binding.epoch) return false;
        const row = resolvedSchema.parse({ schema: 'rac-codex-conductor-answer-resolved/v1', decisionDigest: accepted.decisionDigest,
          epoch: observation.epoch, frame: frame.sequence });
        // duplicate exact observations do not mutate the immutable record
        if (exists(`${name}.resolved`)) return isDeepStrictEqual(this.trusted(`${name}.resolved`).row, row);
        publish(`${name}.resolved`, fd, this.document(row), this.directory.uid);
        return true;
      });
    } catch { return false; }
  }

  // reconcile physical decisions against one authenticated native cut without exposing answers
  reconcileCut(epoch: number, cut: number, current: () => boolean): CodexConductorAnswerCut | undefined {
    try {
      // a stale owner or unbounded cursor cannot inspect acceptance state
      if (this.closed || !cursor.positive().safeParse(epoch).success || !cursor.safeParse(cut).success || !current()) return undefined;
      return this.locked(({ anchor }) => {
        const directory = opendirSync(anchor);
        const groups = new Map<string, Set<string>>();
        let rows = 0;
        try {
          // partial or foreign evidence must never become an empty journal
          for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
            // aliases and unfamiliar records cannot become reconciliation evidence
            if (++rows > maximumAnswers * 4 || !entry.isFile() || !expectedFilename.test(entry.name)) throw new Error(unavailable);
            const [name, kind] = entry.name.split('.') as [string, string];
            const kinds = groups.get(name) ?? new Set<string>();
            kinds.add(kind);
            groups.set(name, kinds);
          }
        } finally { directory.closeSync(); }
        const evidence: Array<readonly [string, string]> = [];
        let unsettled = 0;
        // validate every signed chain before publishing even an aggregate count
        for (const [physical, kinds] of [...groups].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
          // orphaned markers cannot stand in for an operator decision
          if (!kinds.has('accepted') || groups.size > maximumAnswers) throw new Error(unavailable);
          const name = join(anchor, physical);
          const accepted = this.accepted(name);
          const { epoch: acceptedEpoch, cut: _cut, frame, questionId: _question, callback, displayDigest: _display,
            answerDigest: _answer, ...scope } = accepted.row.binding;
          // prior display epochs remain valid only within the same physical holder and observed frontier
          if (!isDeepStrictEqual(scope, this.scope) || physicalKey(this.scope, callback) !== physical
            || acceptedEpoch > epoch || frame > cut) throw new Error(unavailable);
          evidence.push([`${physical}.accepted`, accepted.decisionDigest]);
          // every follow-on record must name the same immutable accepted decision
          for (const kind of ['dispatch-unknown', 'spent', 'resolved']) {
            // absent records retain uncertainty rather than being synthesized
            if (!kinds.has(kind)) continue;
            const document = this.trusted(`${name}.${kind}`);
            const row = document.row;
            const schema = kind === 'dispatch-unknown' ? 'rac-codex-conductor-answer-dispatch-unknown/v1'
              : kind === 'spent' ? 'rac-codex-conductor-answer-spent/v1' : 'rac-codex-conductor-answer-resolved/v1';
            // filename substitution and orphan spends cannot settle a decision
            if (row.schema !== schema || !('decisionDigest' in row) || row.decisionDigest !== accepted.decisionDigest
              || kind === 'spent' && !kinds.has('dispatch-unknown')) throw new Error(unavailable);
            // native resolution must be later than acceptance and within this authenticated cut
            if (row.schema === 'rac-codex-conductor-answer-resolved/v1'
              && (row.epoch < acceptedEpoch || row.epoch > epoch || row.frame <= frame || row.frame > cut)) throw new Error(unavailable);
            evidence.push([`${physical}.${kind}`, sha(JSON.stringify(document))]);
          }
          // only actual native resolution closes acceptance or dispatch uncertainty
          if (!kinds.has('resolved')) unsettled++;
        }
        // withdrawal during filesystem observation cannot publish a usable cut
        if (this.closed || !current()) return undefined;
        return Object.freeze({ epoch, cut, decisions: groups.size, unsettled,
          digest: this.mac('reconciled-cut', JSON.stringify([this.scope, epoch, cut, evidence])) });
      });
    } catch { return undefined; }
  }

  // retire the in-memory signing authority without removing durable decisions
  close(): void { this.closed = true; this.#key.fill(0); }

  // prove the observation belongs to the exact independently pinned holder scope
  private observation(observation: CodexConductorAnswerObservation, request: CodexServerRequest): CodexConductorAnswerObservation | undefined {
    const result = observationSchema.safeParse(observation);
    // reject coordinates outside the configured exact journal scope
    if (!result.success) return undefined;
    const { questionId, ...display } = result.data;
    const { epoch: _epoch, cut: _cut, frame: _frame, ...scope } = display;
    return isDeepStrictEqual(scope, this.scope) && codexConductorQuestionPresentation(display, request) === questionId ? result.data : undefined;
  }

  // bind exact native fields and their canonical ordered explicit answers
  private binding(observation: CodexConductorAnswerObservation, request: CodexServerRequest, supplied: Readonly<Record<string, string>>): Binding | undefined {
    const observed = this.observation(observation, request);
    const callback = physicalCallback(request);
    const native = nativeCodexQuestion(request);
    const displayDigest = codexConductorQuestionDisplayDigest(request);
    const answers = nativeCodexAnswers(request, { ...supplied });
    // never sign partial answers or reuse an id as proof of what was displayed
    if (observed === undefined || callback === undefined || native === undefined || displayDigest === undefined || answers === undefined) return undefined;
    return bindingSchema.parse({ ...observed, callback, displayDigest, answerDigest: this.mac('answer', JSON.stringify([
      displayDigest, native.questions.map(question => [question.id, answers[question.id]!.answers[0]]),
    ])) });
  }

  // use separate domains for sensitive low entropy answers, provenance and journal signatures
  private mac(domain: 'document' | 'answer' | 'browser-reservation' | 'reconciled-cut', payload: string): string {
    return createHmac('sha256', this.#key).update(`rac-conductor/operator-acceptance/${domain}/v1\0`).update(payload).digest('hex');
  }

  // encode the exact signed canonical document
  private document(row: Row): string { return JSON.stringify({ row, mac: this.mac('document', JSON.stringify(row)) }); }

  // require a canonical signed document rather than accepting arbitrary JSON or Boolean claims
  private trusted(path: string): z.infer<typeof documentSchema> {
    const value = read(path, this.directory.uid);
    const mac = this.mac('document', JSON.stringify(value.row));
    // compare fixed size hexadecimal digests without early exit
    if (!timingSafeEqual(Buffer.from(value.mac, 'hex'), Buffer.from(mac, 'hex'))) throw new Error(unavailable);
    return value;
  }

  // read the immutable parent row and derive the content-free decision identifier
  private accepted(name: string): CodexConductorAcceptedAnswer {
    const document = this.trusted(`${name}.accepted`);
    // no other record type constitutes browser acceptance
    if (document.row.schema !== 'rac-codex-conductor-accepted-answer/v1') throw new Error(unavailable);
    Object.freeze(document.row.binding.callback);
    Object.freeze(document.row.binding.native);
    Object.freeze(document.row.binding);
    return Object.freeze({ decisionDigest: sha(JSON.stringify(document)), row: Object.freeze(document.row) });
  }

  // validate the complete immutable chain beneath the exact directory lock
  private dispatchable(name: string, binding: Binding): CodexConductorAcceptedAnswer | undefined {
    // spent, resolved and partial response filenames all deny reuse
    if (exists(`${name}.spent`) || exists(`${name}.resolved`)) return undefined;
    const accepted = this.accepted(name);
    const dispatch = this.trusted(`${name}.dispatch-unknown`);
    return dispatch.row.schema === 'rac-codex-conductor-answer-dispatch-unknown/v1'
      && dispatch.row.decisionDigest === accepted.decisionDigest && isDeepStrictEqual(binding, accepted.row.binding) ? accepted : undefined;
  }

  // flock the exact private directory file description across RAC and the host verifier
  private locked<T>(use: (directory: Stamp) => T): T {
    const fd = openSync(this.directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      checkDirectory(this.directory, fd);
      const lock = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'],
        { stdio: ['ignore', 'ignore', 'ignore', fd], env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 1000 });
      // busy or unproved locks must not enqueue a reply
      if (lock.error !== undefined || lock.status !== 0) throw new Error(unavailable);
      checkDirectory(this.directory, fd);
      const result = use({ anchor: `/proc/self/fd/${fd}`, fd });
      checkDirectory(this.directory, fd);
      return result;
    } finally { closeSync(fd); }
  }
}
