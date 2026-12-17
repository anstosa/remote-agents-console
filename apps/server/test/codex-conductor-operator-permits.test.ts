import { createHash, createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, link, lstat, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodexServerRequest } from '../src/transports/codex.js';
import { codexConductorQuestionDisplayDigest, CodexConductorOperatorPermits, type CodexConductorOperatorAdmission, type CodexConductorOperatorBinding } from '../src/transports/codex-conductor-operator-permits.js';

const scope = { ownerAgentId: 'owner-a', projectId: 'project-a', holderId: 'holder-a', generation: 'birth-a' };
const lease = Object.freeze({ epoch: 4 });
const key = Buffer.alloc(32, 3);
const native: CodexServerRequest = { kind: 'request', id: 13, method: 'item/tool/requestUserInput',
  params: { threadId: 'thread-a', turnId: 'turn-a', itemId: 'item-a', isBlocking: false,
    questions: [{ id: 'color', header: 'Synthetic', question: 'Pick one synthetic option',
      options: [{ label: 'Synthetic blue', description: '' }, { label: 'Synthetic green', description: '' }] }] } };
const accepted = Object.freeze({ trustedOperatorFixture: true });
const blue = Object.freeze({ color: 'Synthetic blue' });
const result = { answers: { color: { answers: [blue.color] } } };
const cleanup: Array<() => Promise<void>> = [];

// retire only private fixture-owned data and signing material
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

// emulate an independent accepted operator journal while testing actual private permit persistence
async function fixture() {
  const path = await mkdtemp('/tmp/rac-codex-permits-');
  cleanup.push(async () => { await rm(path, { recursive: true, force: true }); });
  const stat = await lstat(path, { bigint: true });
  const dir = { path, device: String(stat.dev), inode: String(stat.ino), uid: Number(stat.uid) };
  let current = true;
  let journalAllows = true;
  const acceptedReceipts = new Map<string, string>();
  const authority: CodexConductorOperatorAdmission = {
    // only this fixture's independently observed journal decision can be recorded
    accept: vi.fn((binding, observation) => {
      if (observation !== accepted) return undefined;
      const encoded = JSON.stringify(binding);
      const digest = createHash('sha256').update('accepted-operator-fixture:' + encoded).digest('hex');
      acceptedReceipts.set(encoded, digest);
      return digest;
    }),
    // signing alone never makes the receipt valid
    verifyReceipt: vi.fn((binding, digest) => journalAllows && acceptedReceipts.get(JSON.stringify(binding)) === digest),
    current: () => current,
  };
  // reopening keeps real durable permit and spent bytes but not an instance's memory
  function open(overrides: Partial<CodexConductorOperatorAdmission> = {}, signing = key) {
    const store = new CodexConductorOperatorPermits(dir, signing, scope, { ...authority, ...overrides });
    cleanup.push(async () => { store.close(); });
    return store;
  }
  return { dir, open, authority, current: (value: boolean) => { current = value; }, journal: (value: boolean) => { journalAllows = value; } };
}

describe('Codex Conductor host operator permits', () => {
  // reconnecting changes the target writer but never creates another physical callback decision
  it('cannot issue or spend the same callback again in a later controller epoch', async () => {
    const f = await fixture();
    const initial = f.open();
    expect(await initial.issue(lease, native, blue, accepted)).toBe(true);
    expect(initial.consume(lease, native, result)).toBe(true);
    initial.close();
    const successor = f.open();
    const next = { epoch: lease.epoch + 1 };
    expect(await successor.issue(next, native, blue, accepted)).toBe(false);
    expect(successor.consume(next, native, result)).toBe(false);
    const foreign = new CodexConductorOperatorPermits(f.dir, key, { ...scope, projectId: 'different-project' }, f.authority);
    try { expect(await foreign.issue(next, native, blue, accepted)).toBe(false); }
    finally { foreign.close(); }
    expect((await readdir(f.dir.path)).filter(path => path.endsWith('.permit'))).toHaveLength(1);
    expect((await readdir(f.dir.path)).filter(path => path.endsWith('.spent'))).toHaveLength(1);
  });

  it('requires a trusted explicit acceptance and stores no raw answer or controller key', async () => {
    const f = await fixture();
    const store = f.open();
    expect(await store.issue(lease, native, blue, true)).toBe(false);
    expect(await store.issue(lease, native, blue, { ...accepted })).toBe(false);
    expect(store.consume(lease, native, result)).toBe(false);
    expect(await readdir(f.dir.path)).toEqual([]);
    expect(await store.issue(lease, native, blue, accepted)).toBe(true);
    const [name] = await readdir(f.dir.path);
    expect(name).toMatch(/^[a-f0-9]{64}\.permit$/u);
    const record = await readFile(join(f.dir.path, name), 'utf8');
    expect(record).not.toContain(blue.color);
    expect(record).not.toContain(key.toString('hex'));
    const permitKey = createHmac('sha256', key).update('rac-conductor/operator-permit/key/v1\0').update(JSON.stringify(scope)).digest();
    const answerDigest = createHmac('sha256', permitKey).update('rac-conductor/operator-answer/digest/v1\0')
      .update(JSON.stringify([codexConductorQuestionDisplayDigest(native), [['color', blue.color]]])).digest('hex');
    expect(JSON.parse(record)).toMatchObject({ binding: { ...scope, epoch: lease.epoch, threadId: 'thread-a', turnId: 'turn-a',
      itemId: 'item-a', requestId: native.id, questionDigest: codexConductorQuestionDisplayDigest(native), answerDigest }, mac: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(await lstat(join(f.dir.path, name))).toMatchObject({ nlink: 1, mode: 0o100600 });
  });

  it('binds exact answer, question, physical holder and authenticated epoch before durable single spend', async () => {
    const f = await fixture();
    const initial = f.open();
    expect(await initial.issue(lease, native, blue, accepted)).toBe(true);
    expect(initial.consume({ epoch: 5 }, native, result)).toBe(false);
    expect(initial.consume(lease, { ...native, id: 14 }, result)).toBe(false);
    expect(initial.consume(lease, native, { answers: { color: { answers: ['Synthetic green'] } } })).toBe(false);
    expect(initial.consume(lease, native, { answers: { color: { answers: ['Synthetic blue', 'Synthetic green'] } } })).toBe(false);
    expect(initial.consume(lease, { ...native, method: 'item/tool/call' }, result)).toBe(false);
    expect(f.open({}, Buffer.alloc(32, 4)).consume(lease, native, result)).toBe(false);
    const foreign = new CodexConductorOperatorPermits(f.dir, key, { ...scope, generation: 'foreign-birth' }, f.authority);
    try { expect(foreign.consume(lease, native, result)).toBe(false); } finally { foreign.close(); }
    const recovered = f.open();
    expect(recovered.consume(lease, native, result)).toBe(true);
    expect((await readdir(f.dir.path)).filter(path => path.endsWith('.spent'))).toHaveLength(1);
    expect(await initial.issue(lease, native, blue, accepted)).toBe(false);
    expect(initial.consume(lease, native, result)).toBe(false);
    expect(f.open().consume(lease, native, result)).toBe(false);
  });

  it('binds the full native display even when every callback id and selected answer stays the same', async () => {
    const f = await fixture();
    const store = f.open();
    const shown = native.params as { isBlocking: boolean; questions: Array<{
      header: string; question: string; options: Array<{ label: string; description: string }>
    }> };
    const field = shown.questions[0];
    const full = codexConductorQuestionDisplayDigest(native);
    expect(full).toMatch(/^[a-f0-9]{64}$/u);
    // the same two fields in another display order do not describe the accepted question
    const secondField = { ...field, id: 'another-field' };
    const firstOrder = { ...native, params: { ...shown, questions: [field, secondField] } };
    const secondOrder = { ...native, params: { ...shown, questions: [secondField, field] } };
    const firstDigest = codexConductorQuestionDisplayDigest(firstOrder);
    expect(firstDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(codexConductorQuestionDisplayDigest(secondOrder)).not.toBe(firstDigest);
    expect(await store.issue(lease, native, blue, accepted)).toBe(true);
    const variants = [
      { ...shown, isBlocking: true },
      { ...shown, questions: [{ ...field, header: 'Changed header' }] },
      { ...shown, questions: [{ ...field, question: 'Changed synthetic prompt' }] },
      { ...shown, questions: [{ ...field, isSecret: true }] },
      { ...shown, questions: [{ ...field, isOther: true }] },
      { ...shown, questions: [{ ...field, options: [...field.options].reverse() }] },
      { ...shown, questions: [{ ...field, options: [{ ...field.options[0], description: 'Changed synthetic description' }, field.options[1]] }] },
    ];
    // unchanged ids, choice text and epoch cannot authorize a modified display
    for (const params of variants) {
      const changed = { ...native, params };
      const digest = codexConductorQuestionDisplayDigest(changed);
      expect(digest).toMatch(/^[a-f0-9]{64}$/u);
      expect(digest).not.toBe(full);
      expect(store.consume(lease, changed, result)).toBe(false);
      expect(await store.issue(lease, changed, blue, accepted)).toBe(false);
    }
    expect((await readdir(f.dir.path)).filter(path => path.endsWith('.spent'))).toHaveLength(0);
    expect(store.consume(lease, native, result)).toBe(true);
  });

  it('rechecks the accepted decision independently of its valid MAC and exact live identity', async () => {
    const f = await fixture();
    const store = f.open();
    expect(await store.issue(lease, native, blue, accepted)).toBe(true);
    f.journal(false);
    expect(store.consume(lease, native, result)).toBe(false);
    expect((await readdir(f.dir.path)).filter(path => path.endsWith('.spent'))).toHaveLength(0);
    f.journal(true);
    f.current(false);
    expect(store.consume(lease, native, result)).toBe(false);
    f.current(true);
    expect(store.consume(lease, native, result)).toBe(true);
  });

  it('does not issue after asynchronous approval loses the exact current question', async () => {
    const f = await fixture();
    const store = f.open({ async accept(binding, observation) {
      const decision = await f.authority.accept(binding, observation);
      f.current(false);
      return decision;
    } });
    expect(await store.issue(lease, native, blue, accepted)).toBe(false);
    expect(await readdir(f.dir.path)).toEqual([]);
    expect(store.consume(lease, native, result)).toBe(false);
  });

  it('preserves the spent marker after a final admission failure so an uncertain send cannot be retried', async () => {
    const f = await fixture();
    const store = f.open();
    expect(await store.issue(lease, native, blue, accepted)).toBe(true);
    const [name] = await readdir(f.dir.path);
    const spent = join(f.dir.path, name!.replace(/\.permit$/u, '.spent'));
    const check = (binding: CodexConductorOperatorBinding, receipt: string) => !existsSync(spent) && f.authority.verifyReceipt(binding, receipt);
    expect(f.open({ verifyReceipt: check }).consume(lease, native, result)).toBe(false);
    expect(existsSync(spent)).toBe(true);
    expect(store.consume(lease, native, result)).toBe(false);
  });

  it('rejects symlink, hard-link/mode or replaced-inode inputs and an unexpectedly populated store', async () => {
    const f = await fixture();
    const store = f.open();
    expect(await store.issue(lease, native, blue, accepted)).toBe(true);
    const [name] = await readdir(f.dir.path);
    const filename = join(f.dir.path, name!);
    await chmod(filename, 0o644);
    expect(store.consume(lease, native, result)).toBe(false);
    await chmod(filename, 0o600);
    const duplicate = filename + '.duplicate';
    await link(filename, duplicate);
    expect(store.consume(lease, native, result)).toBe(false);
    await unlink(duplicate);
    const moved = filename + '.old';
    await rename(filename, moved);
    await symlink(moved, filename);
    expect(store.consume(lease, native, result)).toBe(false);
    const secondNative = { ...native, id: 15 };
    expect(await store.issue(lease, secondNative, blue, accepted)).toBe(false);
    // a loose directory is not made private or reclaimed by the permit reader
    await chmod(f.dir.path, 0o755);
    expect(store.consume(lease, native, result)).toBe(false);
    expect(await readFile(moved, 'utf8')).not.toContain(blue.color);
  });

  it('bounds retained permit rows without evicting accepted or spent decisions', async () => {
    const f = await fixture();
    const store = f.open();
    // create only synthetic fixed-size rows to exercise the capacity boundary
    for (let index = 0; index < 256; index++) {
      await writeFile(join(f.dir.path, `${index.toString(16).padStart(64, '0')}.permit`), '{}', { mode: 0o600 });
    }
    expect(await store.issue(lease, native, blue, accepted)).toBe(false);
    expect(await readdir(f.dir.path)).toHaveLength(256);
  });
});
