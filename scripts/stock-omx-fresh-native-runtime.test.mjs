// Offline admission tests never execute or install the stock runtime.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateFreshProvisionArgs, validateFreshProvisionScope, validatePristineNativeProfile } from './provision-stock-omx-qualified-native-runtime.mjs';

const fixtureRoot = '/tmp/s-000000000001';
const reviewedDigest = 'sha256:af5135649d9abd5567204b8e58d64df370ceec815578bac8939d80fde95a1a5f';

// construct only the empty local-RAC bootstrap evidence consumed before a native profile exists
function freshScope() {
  const nonce = 'a'.repeat(32);
  const instanceId = 'c0f40cc5-0bdf-47df-87d5-06c33af5373b';
  const current = { uid: process.getuid(), bootId: 'boot', nowMs: 4200,
    namespaces: { pid: 'pid:[1]', net: 'net:[2]', mnt: 'mnt:[3]', ipc: 'ipc:[4]' } };
  const scope = { schema: 'rac-stock-omx-probe-scope/v1', fixtureRoot, nonce, uid: current.uid,
    bootId: current.bootId, namespaces: current.namespaces, issuedAtMs: 4000, expiresAtMs: 904000,
    stock: { omxPackageRoot: '/home/ubuntu/n/lib/node_modules/oh-my-codex' },
    subpaths: Object.fromEntries(Object.entries({ home: 'home', codexHome: 'codex', workspace: 'work', omxState: 'work/.omx',
      racData: 'rac/.data', auth: 'auth', sessions: 'sessions', answers: 'answers', holders: 'holders', listeners: 'listeners',
      logs: 'logs', evidence: 'evidence', browser: 'browser', tmp: 'tmp' }).map(([key, relative]) => [key, `${fixtureRoot}/${relative}`])),
    rac: { instanceId, baseUrl: 'http://127.0.0.1:10000', readyReceipt: `${fixtureRoot}/evidence/ready.json`,
      authenticatedReceipt: `${fixtureRoot}/evidence/auth.json`, visibleAgentCount: 0, productionDiscoveryDisabled: true },
    activationNotice: `${fixtureRoot}/evidence/activation-notice.json`,
    storage: { limits: { activeBytes: 384 * 1024 * 1024, logsEvidenceBytes: 64 * 1024 * 1024, quarantineBytes: 64 * 1024 * 1024,
      totalBytes: 512 * 1024 * 1024, retainedEvidenceBytes: 16 * 1024 * 1024 } } };
  const ready = { schema: 'rac-disposable-ready/v1', nonce, instanceId, bindHost: '127.0.0.1', port: 10000, ready: true };
  const auth = { schema: 'rac-disposable-auth/v1', nonce, instanceId, authenticated: true, visibleAgentCount: 0,
    productionDiscoveryDisabled: true };
  const notice = { schema: 'rac-bootstrap-notice/v1', nonce, instanceId, reviewDigest: reviewedDigest,
    message: 'Visible OMX initialization turn: no model inference, no ordinary prompt admission.',
    delivery: 'supervisor-stdout-flushed', issuedAtMs: 4100 };
  return { scope, ready, auth, notice, current };
}

// a fresh stage must not expose arbitrary source, command, digest or environment options
test('fresh provisioning takes no caller arguments', () => {
  validateFreshProvisionArgs([]);
  for (const args of [['--source', '/tmp/unreviewed'], ['--approved-sha256', reviewedDigest], ['--hydrate'], ['--retry']]) {
    assert.throws(() => validateFreshProvisionArgs(args));
  }
});

// foreign, stale or nonempty scope receipts cannot admit the reviewed dependency
test('fresh scope requires exact namespace, profile approval, no agents and unchanged storage envelope', () => {
  const { scope, notice, ready, auth, current } = freshScope();
  validateFreshProvisionScope(scope, notice, ready, auth, current);
  const invalidScopes = [{ schema: 'other' }, { uid: current.uid + 1 }, { nonce: 'foreign' }, { bootId: 'foreign' },
    { fixtureRoot: '/tmp/elsewhere' }, { expiresAtMs: 4100 }, { expiresAtMs: 904001 }, { issuedAtMs: 4201 },
    { namespaces: { ...current.namespaces, pid: 'pid:[5]' } },
    { storage: { limits: { ...scope.storage.limits, totalBytes: 1024 * 1024 * 1024 } } },
    { subpaths: { ...scope.subpaths, home: '/tmp/other' } }, { stock: { omxPackageRoot: '/tmp/other' } },
    { rac: { ...scope.rac, visibleAgentCount: 1 } }, { rac: { ...scope.rac, baseUrl: 'http://example.com:10000' } }];
  // every changed authority-bearing input is rejected independently
  for (const patch of invalidScopes) assert.throws(() => validateFreshProvisionScope({ ...scope, ...patch }, notice, ready, auth, current));
  for (const patch of [{ reviewDigest: 'unapproved' }, { nonce: 'foreign' }, { delivery: 'unconfirmed' }, { issuedAtMs: 3999 }]) {
    assert.throws(() => validateFreshProvisionScope(scope, { ...notice, ...patch }, ready, auth, current));
  }
  assert.throws(() => validateFreshProvisionScope(scope, notice, { ...ready, ready: false }, auth, current));
  assert.throws(() => validateFreshProvisionScope(scope, notice, ready, { ...auth, visibleAgentCount: 1 }, current));
  assert.throws(() => validateFreshProvisionScope(scope, notice, ready, { ...auth, instanceId: 'foreign' }, current));
});

// generate an inert owner-private skeleton without an agent or native credential
async function skeleton(root) {
  for (const relative of ['home', 'codex', 'work', 'work/.omx', 'rac', 'rac/.data', 'auth', 'sessions', 'answers', 'holders',
    'listeners', 'evidence', 'tmp']) await mkdir(join(root, relative), { mode: relative === 'rac' ? 0o755 : 0o700 });
  for (const name of ['activation-notice.json', 'auth.json', 'ready.json', 'scope.json']) {
    await writeFile(join(root, 'evidence', name), '{}', { mode: 0o600 });
  }
}

// no existing workflow state, credentials or side effects can be overwritten by a fresh provisioning attempt
test('initial inventory excludes native credentials, owner records, previous evidence and answer journals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fresh-runtime-profile-'));
  try {
    await skeleton(root);
    // browser-local caches are not selected native state
    await mkdir(join(root, 'home/.cache'), { mode: 0o700 });
    await mkdir(join(root, 'home/.cache/fontconfig'), { mode: 0o700 });
    await writeFile(join(root, 'rac/.data/worktrees.json'), '{}', { mode: 0o600 });
    await validatePristineNativeProfile(root);
    for (const relative of ['codex/auth.json', 'work/.omx/state.json', 'evidence/product-lifecycle-initial.jsonl',
      'evidence/product-fresh-native-runtime-provisioned.json', 'answers/pending', 'rac/.data/structured-agents.json',
      'rac/.data/native-question-answers', 'rac/.data/structured', 'home/.codex', 'home/.cache/oh-my-codex',
      'tmp/native-runtime-fresh-preflight']) {
      const path = join(root, relative);
      await writeFile(path, 'unread test sentinel', { mode: 0o600 });
      await assert.rejects(validatePristineNativeProfile(root));
      await rm(path);
    }
    await mkdir(join(root, '.data'), { mode: 0o700 });
    await writeFile(join(root, '.data/prompt-history.json'), '{}', { mode: 0o600 });
    await assert.rejects(validatePristineNativeProfile(root));
  } finally { await rm(root, { recursive: true }); }
});

// links cannot redirect any selected cache, profile or journal coordinate
test('initial inventory rejects dangling state links and aliased private roots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fresh-runtime-links-'));
  try {
    await skeleton(root);
    await symlink(join(root, 'missing'), join(root, 'rac/.data/native-question-answers'));
    await assert.rejects(validatePristineNativeProfile(root));
    await rm(join(root, 'rac/.data/native-question-answers'));
    await rm(join(root, 'codex'), { recursive: true });
    await symlink(join(root, 'home'), join(root, 'codex'));
    await assert.rejects(validatePristineNativeProfile(root));
  } finally { await rm(root, { recursive: true }); }
});
