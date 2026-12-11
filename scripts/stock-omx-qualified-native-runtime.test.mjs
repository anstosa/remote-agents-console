// Offline asset and cancellation tests never execute a runtime or read a live fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { approvedRuntimeSha256, approvedRuntimeBytes, validateRuntimeApproval, validateApprovedRuntime,
  validateRuntimeCancellation, validateRuntimeEnvironment } from './stage-stock-omx-qualified-native-runtime.mjs';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// a reviewed executable digest cannot become a general-purpose source or command parameter
test('only the explicitly approved asset and closed dependency environment are accepted', () => {
  validateRuntimeApproval(['--approved-sha256', approvedRuntimeSha256]);
  for (const args of [[], ['--approved-sha256', 'f'.repeat(64)], ['--approved-sha256', approvedRuntimeSha256, '--source', '/elsewhere']]) {
    assert.throws(() => validateRuntimeApproval(args));
  }
  assert.throws(() => validateApprovedRuntime(Buffer.alloc(approvedRuntimeBytes)));
  assert.throws(() => validateApprovedRuntime(Buffer.alloc(1)));
  const env = { HOME: '/tmp/s-000000000001/home', PATH: '/home/ubuntu/n/bin:/usr/bin:/bin',
    TMPDIR: '/tmp/s-000000000001/tmp', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', OMX_NATIVE_AUTO_FETCH: '0' };
  validateRuntimeEnvironment(env);
  for (const key of ['XDG_CACHE_HOME', 'OMX_NATIVE_CACHE_DIR', 'OMX_RUNTIME_BINARY', 'OPENAI_API_KEY', 'NODE_OPTIONS']) {
    assert.throws(() => validateRuntimeEnvironment({ ...env, [key]: 'unapproved' }));
  }
});

// historical file names alone cannot authorize a fresh executable while a question remains unresolved
test('staging requires exact independently recorded native cancellation and unchanged physical traces', () => {
  const turnId = '01a262a1-98bd-77a2-99e4-984af3f0c8dc';
  const scope = { fixtureRoot: '/tmp/s-000000000001', uid: process.getuid(), nonce: 'nonce' };
  const target = { schema: 'rac-stock-omx-product-session-target/v1', agentId: 'agent', conversationId: 'thread' };
  const initial = Buffer.from('old-controller-evidence\n');
  const before = Buffer.from(JSON.stringify({ kind: 'hook', threadId: 'thread', turnId }) + '\n'
    + JSON.stringify({ kind: 'hook', threadId: 'thread', turnId }) + '\n');
  const recovered = Buffer.concat([before, Buffer.from(JSON.stringify({ kind: 'turn', threadId: 'thread', turnId, status: 'interrupted' }) + '\n')]);
  const receipt = { schema: 'rac-stock-omx-product-runtime-repair-cancellation/v1', nonce: 'nonce', agentId: 'agent', conversationId: 'thread', turnId,
    cancelled: { agentId: 'agent', conversationId: 'thread', turnId, verified: true, settled: true, outcome: 'cancelled' },
    journalBefore: [], journalAfter: [], initialTraceSha256: sha(initial), recoveredBeforeSha256: sha(before), recoveredBeforeBytes: before.length,
    recoveredAfterSha256: sha(recovered) };
  validateRuntimeCancellation(scope, target, receipt, initial, recovered);
  for (const changed of [{ nonce: 'foreign' }, { turnId: 'foreign' }, { recoveredBeforeBytes: 0 },
    { recoveredAfterSha256: 'f'.repeat(64) }, { journalAfter: ['submitted-answer'] }, { cancelled: { ...receipt.cancelled, verified: false } }]) {
    assert.throws(() => validateRuntimeCancellation(scope, target, { ...receipt, ...changed }, initial, recovered));
  }
  assert.throws(() => validateRuntimeCancellation(scope, target, receipt, initial, Buffer.concat([recovered, Buffer.from('{}\n')])));
});

// writable submounts must not inherit an ancestor's read-only classification
test('actual deepest mount bounds installed source code', async () => {
  const { mountIsReadonly } = await import('./stage-stock-omx-qualified-native-runtime.mjs');
  const mounts = '1 0 0:1 / / ro - tmpfs tmpfs ro\n2 1 0:2 / /source rw - tmpfs tmpfs rw\n3 2 0:3 / /source/stock ro - tmpfs tmpfs ro\n';
  assert(mountIsReadonly(mounts, '/source/stock/native-assets.js'));
  assert.equal(mountIsReadonly(mounts, '/source/writable.js'), false);
  assert.equal(mountIsReadonly(mounts, '/source'), false);
});

// a valid stock cache filename must not redirect publication through any symlink ancestor
test('rejects aliased or shared-write cache ancestry before stock publication', async () => {
  const { mkdtemp, mkdir, symlink, rm, chmod } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { validateCacheAncestors } = await import('./stage-stock-omx-qualified-native-runtime.mjs');
  const temporary = await mkdtemp(join(tmpdir(), 'runtime-cache-ancestry-'));
  try {
    const home = join(temporary, 'home');
    const other = join(temporary, 'outside');
    await mkdir(home, { mode: 0o700 });
    await mkdir(other, { mode: 0o700 });
    await validateCacheAncestors(home);
    await symlink(other, join(home, '.cache'));
    await assert.rejects(validateCacheAncestors(home));
    await rm(join(home, '.cache'));
    await mkdir(join(home, '.cache/oh-my-codex/native/0.22.42/linux-x64/omx-runtime'), { recursive: true, mode: 0o700 });
    await validateCacheAncestors(home);
    await chmod(join(home, '.cache/oh-my-codex'), 0o777);
    await assert.rejects(validateCacheAncestors(home));
  } finally { await rm(temporary, { recursive: true }); }
});

// the fail-fast dependency check cannot accept a command or write-mode escape hatch
test('dependency check has no caller arguments or installation fallback', async () => {
  const { validateDependencyArgs } = await import('./check-stock-omx-qualified-native-runtime.mjs');
  validateDependencyArgs([]);
  for (const argv of [['--hydrate'], ['--source', '/tmp/unapproved'], ['--approved-sha256', approvedRuntimeSha256]]) {
    assert.throws(() => validateDependencyArgs(argv));
  }
});
