import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  NativeAnswerCapacityError,
  NativeAnswerConflictError,
  NativeAnswerJournal,
  type NativeAnswerRequestIdentity,
  type NativeQuestionAnswers
} from '../src/transports/native-answer-journal.js';

const roots: string[] = [];

// create one isolated checkout for a durable journal
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rac-native-answer-journal-'));
  roots.push(root);
  return root;
}

// build one complete exact native request identity
function identity(requestId: string | number = 'request-1'): NativeAnswerRequestIdentity {
  return {
    kind: 'codex',
    requestKind: 'question',
    processLaunchGeneration: 'launch-generation-1',
    processProof: 'process-proof-1',
    holderChildIdentity: { pid: 4321, startTime: '987654' },
    threadId: 'thread-1',
    turnId: 'turn-1',
    method: 'item/tool/requestUserInput',
    requestId,
    itemId: 'item-1',
    questionIds: ['color']
  };
}

// build one complete native answer set
function answer(value = 'Blue'): NativeQuestionAnswers {
  return { color: { answers: [value] } };
}

// reproduce the stable v1 digest format for a migration fixture
function legacyDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const questionAuthority = { kind: 'question', actor: 'operator', answerAuthorized: true } as const;

describe('native answer journal', () => {
  // remove only this suite's private journal fixtures
  afterEach(async () => {
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  it('survives reopen and makes duplicate acceptance non-submitting', async () => {
    const root = await fixture();
    const accepted = await new NativeAnswerJournal(root).accept(identity(), answer(), questionAuthority);
    expect(accepted).toMatchObject({ created: true, disposition: 'submit-once', operation: { state: 'accepted', recoveryDisposition: 'do-not-resend' } });
    expect(accepted.operation).not.toHaveProperty('answer');

    const directory = join(root, '.data', 'native-question-answers');
    await writeFile(join(directory, 'journal.json.crash.tmp'), '{partial', { mode: 0o600 });
    const abandoned = join(directory, 'journal.json.0123456789abcdef.tmp');
    await writeFile(abandoned, '{partial', { mode: 0o600 });
    const reopened = new NativeAnswerJournal(root);
    await expect(reopened.get(accepted.operation.id)).resolves.toEqual(accepted.operation);
    await expect(stat(abandoned)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(directory, 'journal.json.crash.tmp'), 'utf8')).toBe('{partial');
    await expect(reopened.accept(identity(), answer(), questionAuthority)).resolves.toMatchObject({
      created: false,
      disposition: 'do-not-submit',
      operation: { id: accepted.operation.id, state: 'accepted', recoveryDisposition: 'do-not-resend' }
    });
  });

  it('rejects a different answer for the same exact request', async () => {
    const root = await fixture();
    const journal = new NativeAnswerJournal(root);
    await journal.accept(identity(), answer('Blue'), questionAuthority);

    await expect(journal.accept(identity(), answer('Green'), questionAuthority)).rejects.toBeInstanceOf(NativeAnswerConflictError);
    await expect(journal.list()).resolves.toHaveLength(1);
  });

  it('persists explicit lifecycle states without answer content', async () => {
    const root = await fixture();
    const journal = new NativeAnswerJournal(root);
    const accepted = await journal.accept(identity(), answer('private Blue answer'), questionAuthority);
    const path = join(root, '.data', 'native-question-answers', 'journal.json');
    const acceptedRaw = await readFile(path, 'utf8');
    expect(acceptedRaw).not.toContain('private Blue answer');
    expect(JSON.parse(acceptedRaw)).toMatchObject({ version: 2, operations: [{ state: 'accepted' }] });
    expect(JSON.parse(acceptedRaw).operations[0]).not.toHaveProperty('answer');

    await expect(journal.markSubmitted(accepted.operation.id)).resolves.toMatchObject({ state: 'submitted' });
    await expect(new NativeAnswerJournal(root).get(accepted.operation.id)).resolves.toMatchObject({ state: 'submitted', recoveryDisposition: 'do-not-resend' });
    expect(await readFile(path, 'utf8')).not.toContain('private Blue answer');
    await expect(journal.markSubmitted(accepted.operation.id)).resolves.toMatchObject({ state: 'submitted' });
    await expect(journal.markResolved(accepted.operation.id)).resolves.toMatchObject({ state: 'resolved' });
    await expect(new NativeAnswerJournal(root).get(accepted.operation.id)).resolves.toMatchObject({ state: 'resolved', recoveryDisposition: 'do-not-resend' });
    expect(await readFile(path, 'utf8')).not.toContain('private Blue answer');
    await expect(journal.markUnknown(accepted.operation.id)).rejects.toThrow('invalid native answer operation transition');
  });

  it('redacts a valid v1 pending record during migration without granting resend authority', async () => {
    const root = await fixture();
    const exact = identity('legacy-request');
    const legacyAnswer = answer('legacy private answer');
    const requestKey = legacyDigest(exact);
    const answerDigest = legacyDigest({ answer: legacyAnswer });
    const id = legacyDigest([requestKey, answerDigest]);
    const directory = join(root, '.data', 'native-question-answers');
    const path = join(directory, 'journal.json');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const legacyRaw = `${JSON.stringify({ version: 1, operations: [{ id, identity: exact, answerDigest, state: 'submitted', acceptedAt: 100, updatedAt: 101, requestKey, answer: legacyAnswer }] })}\n`;
    await writeFile(path, legacyRaw, { mode: 0o600 });
    await writeFile(join(directory, 'journal.json.0123456789abcdef.tmp'), legacyRaw, { mode: 0o600 });

    const migrated = new NativeAnswerJournal(root, { now: () => 102 });
    await expect(migrated.get(id)).resolves.toMatchObject({ id, identity: exact, answerDigest, state: 'unknown', acceptedAt: 100, updatedAt: 102, recoveryDisposition: 'do-not-resend' });
    const migratedRaw = await readFile(path, 'utf8');
    expect(migratedRaw).not.toContain('legacy private answer');
    expect(JSON.parse(migratedRaw)).toMatchObject({ version: 2, operations: [{ id, identity: exact, answerDigest, state: 'unknown', acceptedAt: 100, updatedAt: 102, requestKey }] });
    expect(JSON.parse(migratedRaw).operations[0]).not.toHaveProperty('answer');
    expect(await readdir(directory)).toEqual(['journal.json']);
    await expect(migrated.accept(exact, legacyAnswer, questionAuthority)).resolves.toMatchObject({ created: false, disposition: 'do-not-submit', operation: { id, state: 'unknown' } });
  });

  // reject unexpected filesystem objects without deleting their targets
  it.each(['exposed', 'directory', 'symlink', 'hardlink'] as const)('fails closed on a %s temporary artifact', async kind => {
    const root = await fixture();
    const journal = new NativeAnswerJournal(root);
    await journal.accept(identity(), answer(), questionAuthority);
    const directory = join(root, '.data', 'native-question-answers');
    const path = join(directory, 'journal.json.0123456789abcdef.tmp');
    const target = join(root, 'unrelated');
    await writeFile(target, 'unrelated', { mode: 0o600 });
    // create the invalid candidate under the exact writer naming convention
    if (kind === 'exposed') {
      await writeFile(path, 'partial', { mode: 0o600 });
      await chmod(path, 0o644);
    }
    else if (kind === 'directory') await mkdir(path);
    else if (kind === 'symlink') await symlink(target, path);
    else await link(target, path);
    await expect(journal.list()).rejects.toThrow('invalid native answer journal temporary file');
    expect(await readFile(target, 'utf8')).toBe('unrelated');
    expect(await readdir(directory)).toContain('journal.json.0123456789abcdef.tmp');
  });

  it('roundtrips arbitrary protocol field ids without losing durable identity', async () => {
    const root = await fixture();
    const exact = { ...identity('key-map-request'), questionIds: ['__proto__', '2', '1'] };
    const exactAnswers = Object.fromEntries([
      ['__proto__', { answers: ['reserved'] }],
      ['2', { answers: ['two'] }],
      ['1', { answers: ['one'] }]
    ]) as NativeQuestionAnswers;
    const journal = new NativeAnswerJournal(root);
    const accepted = await journal.accept(exact, exactAnswers, questionAuthority);

    await expect(new NativeAnswerJournal(root).get(accepted.operation.id)).resolves.toEqual(accepted.operation);
    await expect(new NativeAnswerJournal(root).accept(exact, exactAnswers, questionAuthority)).resolves.toMatchObject({ created: false, disposition: 'do-not-submit', operation: { id: accepted.operation.id } });
  });

  it('erases unknown and expired answer content without retry authority', async () => {
    const root = await fixture();
    let now = 1_000;
    const journal = new NativeAnswerJournal(root, { now: () => now, answerRetentionMs: 10, metadataRetentionMs: 20 });
    const first = await journal.accept(identity('request-unknown'), answer('unknown secret'), questionAuthority);
    await expect(journal.markUnknown(first.operation.id)).resolves.toMatchObject({ state: 'unknown', recoveryDisposition: 'do-not-resend' });
    const path = join(root, '.data', 'native-question-answers', 'journal.json');
    expect(await readFile(path, 'utf8')).not.toContain('unknown secret');
    await expect(journal.markResolved(first.operation.id)).resolves.toMatchObject({ state: 'resolved', recoveryDisposition: 'do-not-resend' });

    const secondIdentity = { ...identity('request-expired'), itemId: 'item-2' };
    const second = await journal.accept(secondIdentity, answer('expired secret'), questionAuthority);
    now += 10;
    await expect(journal.get(second.operation.id)).resolves.toMatchObject({ state: 'unknown', recoveryDisposition: 'do-not-resend' });
    expect(await readFile(path, 'utf8')).not.toContain('expired secret');
    now += 20;
    await expect(journal.list()).resolves.toEqual([]);
  });

  it('never evicts unresolved operations to admit another answer', async () => {
    const root = await fixture();
    const journal = new NativeAnswerJournal(root, { maximumOperations: 2 });
    const first = await journal.accept(identity('request-1'), answer('one'), questionAuthority);
    await journal.accept({ ...identity('request-2'), itemId: 'item-2' }, answer('two'), questionAuthority);

    await expect(journal.accept({ ...identity('request-3'), itemId: 'item-3' }, answer('three'), questionAuthority)).rejects.toBeInstanceOf(NativeAnswerCapacityError);
    await journal.markResolved(first.operation.id);
    await expect(journal.accept({ ...identity('request-3'), itemId: 'item-3' }, answer('three'), questionAuthority)).resolves.toMatchObject({ created: true });
    const retained = await journal.list();
    expect(retained).toHaveLength(2);
    expect(retained.some(operation => operation.id === first.operation.id)).toBe(false);
    expect(retained.every(operation => operation.state === 'accepted')).toBe(true);
  });

  // resume reconciliation mutates only operations in one exact immutable process scope
  it('atomically reconciles exact pending, settled, and stale process operations', async () => {
    const root = await fixture();
    const journal = new NativeAnswerJournal(root);
    const first = await journal.accept(identity('request-pending'), answer('private pending'), questionAuthority);
    await journal.markSubmitted(first.operation.id);
    const exact = identity();
    const scope = { kind: exact.kind, processLaunchGeneration: exact.processLaunchGeneration, processProof: exact.processProof, holderChildIdentity: exact.holderChildIdentity, threadId: exact.threadId };

    await expect(journal.reconcileResume(scope, identity('request-pending'))).resolves.toEqual({ pending: 'unknown', resolved: 0 });
    expect((await journal.get(first.operation.id))?.state).toBe('unknown');

    const nextIdentity = { ...identity('request-settled'), itemId: 'item-settled' };
    const next = await journal.accept(nextIdentity, answer('private settled'), questionAuthority);
    await journal.markSubmitted(next.operation.id);
    const currentIdentity = { ...identity('request-current'), itemId: 'item-current' };
    await expect(journal.reconcileResume(scope, currentIdentity)).resolves.toEqual({ pending: 'unknown', resolved: 0 });
    expect((await journal.get(next.operation.id))?.state).toBe('unknown');

    const explicitIdentity = { ...identity('request-resolved'), itemId: 'item-resolved' };
    const explicit = await journal.accept(explicitIdentity, answer('private resolved'), questionAuthority);
    await journal.markSubmitted(explicit.operation.id);
    await expect(journal.reconcileResume(scope, undefined, [explicitIdentity.requestId])).resolves.toEqual({ pending: 'unknown', resolved: 1 });
    expect((await journal.get(explicit.operation.id))?.state).toBe('resolved');

    const staleScope = { ...scope, holderChildIdentity: { pid: scope.holderChildIdentity.pid + 1, startTime: 'replacement' } };
    const staleIdentity = { ...identity('request-stale'), itemId: 'item-stale' };
    const stale = await journal.accept(staleIdentity, answer('private stale'), questionAuthority);
    await expect(journal.reconcileResume(staleScope)).resolves.toEqual({ pending: 'none', resolved: 0 });
    expect((await journal.get(stale.operation.id))?.state).toBe('accepted');
  });

  it('permits grants only from the controlled operator and fences the decision', async () => {
    const root = await fixture();
    const journal = new NativeAnswerJournal(root);
    const permission = { ...identity('permission-1'), requestKind: 'permission' as const, method: 'item/tool/requestApproval', itemId: 'approval-1' };
    await expect(journal.accept(permission, answer('Allow'), { kind: 'permission', actor: 'integration', operatorAuthorized: false, decision: 'grant' })).rejects.toThrow('invalid native answer acceptance');
    await expect(journal.accept(permission, answer('Allow'), { kind: 'permission', actor: 'canary', operatorAuthorized: true, decision: 'grant' })).rejects.toThrow('invalid native answer acceptance');

    await expect(journal.accept(permission, answer('Allow'), { kind: 'permission', actor: 'operator', operatorAuthorized: true, decision: 'grant' })).resolves.toMatchObject({
      created: true,
      operation: { permissionDecision: 'grant', state: 'accepted' }
    });
    await expect(journal.accept(permission, answer('Allow'), { kind: 'permission', actor: 'operator', operatorAuthorized: true, decision: 'deny' })).rejects.toBeInstanceOf(NativeAnswerConflictError);

    const denied = { ...permission, requestId: 'permission-2', itemId: 'approval-2' };
    await expect(journal.accept(denied, answer('Deny'), { kind: 'permission', actor: 'integration', operatorAuthorized: false, decision: 'deny' })).resolves.toMatchObject({ created: true, operation: { permissionDecision: 'deny' } });
  });

  it('uses mode 0700 storage and mode 0600 records and rejects exposure', async () => {
    const root = await fixture();
    const journal = new NativeAnswerJournal(root);
    await journal.accept(identity(), answer(), questionAuthority);
    const directory = join(root, '.data', 'native-question-answers');
    const path = join(directory, 'journal.json');
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    await chmod(path, 0o644);
    await expect(journal.list()).rejects.toThrow();
    await chmod(path, 0o600);
    await chmod(directory, 0o755);
    await expect(journal.list()).rejects.toThrow('invalid native answer journal directory');
  });

  it('does not create an answer record for invalid or partial acceptance', async () => {
    const root = await fixture();
    const journal = new NativeAnswerJournal(root);
    await expect(journal.accept(identity(), {} as NativeQuestionAnswers, questionAuthority)).rejects.toThrow('invalid native answer acceptance');
    await expect(stat(join(root, '.data', 'native-question-answers', 'journal.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
