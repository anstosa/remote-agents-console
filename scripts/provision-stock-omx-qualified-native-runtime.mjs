// Provision the reviewed runtime before a fresh disposable native product exists.
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, readlink, realpath, rm, statfs, unlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { approvedRuntimeSha256, approvedRuntimeBytes, runtimeRelativePath, validateApprovedRuntime,
  validateCacheAncestors, validateRuntimeEnvironment, mountIsReadonly } from './stage-stock-omx-qualified-native-runtime.mjs';

const root = '/tmp/s-000000000001';
const source = '/tmp/.rac-approved-native-runtime';
const packageRoot = '/home/ubuntu/n/lib/node_modules/oh-my-codex';
const approvedReviewDigest = 'sha256:af5135649d9abd5567204b8e58d64df370ceec815578bac8939d80fde95a1a5f';
const schema = 'rac-stock-omx-fresh-native-runtime-provision/v1';
const receiptName = 'product-fresh-native-runtime-provisioned.json';
const namespaceKeys = ['pid', 'net', 'mnt', 'ipc'];
const pristineEvidence = ['activation-notice.json', 'auth.json', 'ready.json', 'scope.json'];

// the provisioning route has no source or operation supplied by a caller
export function validateFreshProvisionArgs(argv) {
  assert.deepEqual(argv, []);
}

// correlate the fixed bootstrap receipts without importing any native login material
export function validateFreshProvisionScope(scope, notice, ready, auth, current) {
  assert.equal(scope.schema, 'rac-stock-omx-probe-scope/v1');
  assert.equal(scope.fixtureRoot, root);
  assert.equal(scope.uid, current.uid);
  assert.equal(scope.bootId, current.bootId);
  assert.match(scope.nonce, /^[a-f0-9]{32}$/u);
  assert.deepEqual(scope.namespaces, current.namespaces);
  assert(Number.isSafeInteger(scope.issuedAtMs) && Number.isSafeInteger(scope.expiresAtMs)
    && scope.issuedAtMs <= current.nowMs && scope.expiresAtMs > current.nowMs
    && scope.expiresAtMs <= scope.issuedAtMs + 15 * 60 * 1000);
  assert.equal(scope.stock.omxPackageRoot, packageRoot);
  assert.deepEqual(scope.subpaths, Object.fromEntries(Object.entries({ home: 'home', codexHome: 'codex', workspace: 'work',
    omxState: 'work/.omx', racData: 'rac/.data', auth: 'auth', sessions: 'sessions', answers: 'answers', holders: 'holders',
    listeners: 'listeners', logs: 'logs', evidence: 'evidence', browser: 'browser', tmp: 'tmp' })
    .map(([key, relative]) => [key, `${root}/${relative}`])));
  const rac = scope.rac;
  assert.equal(rac.visibleAgentCount, 0);
  assert.equal(rac.productionDiscoveryDisabled, true);
  assert.match(rac.instanceId, /^[a-f0-9-]{36}$/u);
  assert(Number.isInteger(ready.port) && ready.port > 0 && ready.port <= 65535);
  assert.equal(rac.baseUrl, `http://127.0.0.1:${ready.port}`);
  assert.equal(rac.readyReceipt, `${root}/evidence/ready.json`);
  assert.equal(rac.authenticatedReceipt, `${root}/evidence/auth.json`);
  assert.equal(scope.activationNotice, `${root}/evidence/activation-notice.json`);
  assert.deepEqual(ready, { schema: 'rac-disposable-ready/v1', nonce: scope.nonce, instanceId: rac.instanceId,
    bindHost: '127.0.0.1', port: ready.port, ready: true });
  assert.deepEqual(auth, { schema: 'rac-disposable-auth/v1', nonce: scope.nonce, instanceId: rac.instanceId,
    authenticated: true, visibleAgentCount: 0, productionDiscoveryDisabled: true });
  assert.deepEqual(notice, { schema: 'rac-bootstrap-notice/v1', nonce: scope.nonce, instanceId: rac.instanceId,
    reviewDigest: approvedReviewDigest, message: 'Visible OMX initialization turn: no model inference, no ordinary prompt admission.',
    delivery: 'supervisor-stdout-flushed', issuedAtMs: notice.issuedAtMs });
  assert(Number.isSafeInteger(notice.issuedAtMs) && notice.issuedAtMs >= scope.issuedAtMs
    && notice.issuedAtMs <= current.nowMs);
  assert.deepEqual(scope.storage.limits, { activeBytes: 384 * 1024 * 1024, logsEvidenceBytes: 64 * 1024 * 1024,
    quarantineBytes: 64 * 1024 * 1024, totalBytes: 512 * 1024 * 1024, retainedEvidenceBytes: 16 * 1024 * 1024 });
}

// distinguish absent paths from dangling links and permission errors
async function absent(path) {
  try { await lstat(path); }
  catch (error) { assert.equal(error.code, 'ENOENT'); return; }
  assert.fail('unexpected existing native state');
}

// check a private directory without silently repairing its owner, permissions or aliases
async function privateDirectory(path, exclusive = true) {
  const info = await lstat(path);
  assert(info.isDirectory() && info.uid === process.getuid() && (info.mode & (exclusive ? 0o077 : 0o022)) === 0
    && await realpath(path) === path);
}

// use bounded reads pinned to a canonical private inode, never a credential file
async function privateBytes(path, maximum, executable = false) {
  const before = await lstat(path, { bigint: true });
  assert(before.isFile() && before.uid === BigInt(process.getuid()) && before.nlink === 1n && before.size <= BigInt(maximum)
    && (executable ? (before.mode & 0o022n) === 0n && (before.mode & 0o100n) !== 0n : (before.mode & 0o177n) === 0n)
    && await realpath(path) === path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // compare every authority-bearing metadata field across the finite read
    const same = row => ['dev', 'ino', 'uid', 'nlink', 'mode', 'size', 'mtimeNs', 'ctimeNs'].every(key => row[key] === before[key]);
    assert(same(await file.stat({ bigint: true })));
    const bytes = Buffer.alloc(maximum + 1);
    const count = Number(before.size);
    let offset = 0;
    // the source may not grow or return truncated data while being read
    while (offset <= count) {
      const { bytesRead } = await file.read(bytes, offset, count + 1 - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    assert(offset === count && same(await file.stat({ bigint: true })) && same(await lstat(path, { bigint: true }))
      && await realpath(path) === path);
    return bytes.subarray(0, count);
  } finally { await file.close(); }
}

// insist on the initial native-free skeleton before publishing any executable
export async function validatePristineNativeProfile(fixture) {
  for (const relative of ['', '/home', '/codex', '/work', '/work/.omx', '/rac/.data', '/auth', '/sessions',
    '/answers', '/holders', '/listeners', '/evidence', '/tmp']) await privateDirectory(`${fixture}${relative}`);
  // the intermediate checkout directory inherits privacy from the owner-only fixture root
  await privateDirectory(`${fixture}/rac`, false);
  // the empty native profile and work roots exclude both credential and workflow state
  for (const relative of ['codex', 'work/.omx', 'auth', 'sessions', 'answers', 'holders', 'listeners']) {
    assert.deepEqual(await readdir(`${fixture}/${relative}`), []);
  }
  assert.deepEqual(await readdir(`${fixture}/work`), ['.omx']);
  assert.deepEqual((await readdir(`${fixture}/evidence`)).sort(), pristineEvidence);
  // unrelated browser-cache files are allowed but no native home or runtime state is reusable
  for (const relative of ['home/.codex', 'home/.omx', 'home/.cache/oh-my-codex', 'tmp/native-runtime-fresh-preflight']) {
    await absent(`${fixture}/${relative}`);
  }
  // the preflight app has no selected provider and may persist only non-native local state
  const stores = [`${fixture}/rac/.data`, `${fixture}/.data`];
  for (const store of stores) {
    try { await privateDirectory(store, false); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const relative of ['structured-agents.json', 'structured', 'native-questions', 'native-questions-stock-omx',
      'native-question-answers', 'prompt-history.json', 'queued-prompts.json']) await absent(`${store}/${relative}`);
  }
}

// prove the actual stock runtime executable and canonical mode lease on scratch only
async function probeRuntime(destination, mark) {
  mark('schema');
  const result = spawnSync(destination, ['schema', '--json'], { cwd: `${root}/work`, env: process.env,
    encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  const reported = JSON.parse(result.stdout);
  assert(reported !== null && typeof reported === 'object' && !Array.isArray(reported));
  mark('lease');
  const scratch = `${root}/tmp/native-runtime-fresh-preflight`;
  await mkdir(scratch, { mode: 0o700 });
  await mkdir(`${scratch}/.omx/state`, { mode: 0o700, recursive: true });
  const leases = await import(pathToFileURL(`${packageRoot}/dist/state/mode-binding-lease.js`).href);
  const expectedPath = `${scratch}/.omx/state/native-runtime-probe.json`;
  const binding = await leases.resolveValidatedCanonicalModeBinding(expectedPath);
  assert.equal(binding.path, expectedPath);
  let acquired = false;
  await leases.withCanonicalModeBindingLease(binding, async () => { acquired = true; });
  assert(acquired);
  await absent(expectedPath);
  mark('cleanup');
  await rm(scratch, { recursive: true });
  await absent(scratch);
}

// admit only the fresh kernel-isolated profile and publish with stock's own cache API
async function run(mark) {
  mark('fresh-profile');
  validateRuntimeEnvironment(process.env);
  assert.equal(process.cwd(), root);
  await validatePristineNativeProfile(root);
  mark('scope');
  const evidence = `${root}/evidence`;
  // these four bootstrap receipts describe the local empty RAC only
  const readReceipt = async name => JSON.parse((await privateBytes(`${evidence}/${name}`, 65536)).toString('utf8'));
  const current = { uid: process.getuid(), bootId: (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    namespaces: Object.fromEntries(await Promise.all(namespaceKeys.map(async name => [name, await readlink(`/proc/self/ns/${name}`)]))),
    nowMs: Date.now() };
  const scope = await readReceipt('scope.json');
  validateFreshProvisionScope(scope, await readReceipt('activation-notice.json'), await readReceipt('ready.json'),
    await readReceipt('auth.json'), current);
  mark('source');
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  // only the fixed installed modules and reviewed read-only source can execute here
  for (const path of [packageRoot, `${packageRoot}/package.json`, `${packageRoot}/dist/cli/native-assets.js`,
    `${packageRoot}/dist/runtime/bridge.js`, `${packageRoot}/dist/state/mode-binding-lease.js`,
    fileURLToPath(import.meta.url), fileURLToPath(new URL('./stage-stock-omx-qualified-native-runtime.mjs', import.meta.url))]) {
    assert(await realpath(path) === path && mountIsReadonly(mounts, path));
  }
  assert.equal(JSON.parse(await readFile(`${packageRoot}/package.json`, 'utf8')).version, '0.22.42');
  const storage = await statfs(root);
  assert(storage.type === 0x1021994 && storage.blocks * storage.bsize <= 256 * 1024 * 1024);
  validateApprovedRuntime(await privateBytes(source, approvedRuntimeBytes));
  await validateCacheAncestors(`${root}/home`);
  mark('runtime-publication');
  const assets = await import(pathToFileURL(`${packageRoot}/dist/cli/native-assets.js`).href);
  const destination = `${root}/${runtimeRelativePath}`;
  assert.equal(await assets.publishLocalNativeBinary('omx-runtime', '0.22.42', source, process.env), destination);
  await validateCacheAncestors(`${root}/home`);
  // verify published bytes before schema or lease execution rather than trusting a filename
  validateApprovedRuntime(await privateBytes(destination, approvedRuntimeBytes, true));
  assert.equal((await privateBytes(`${destination}.sha256`, 65)).toString('utf8'), approvedRuntimeSha256 + '\n');
  const bridge = await import(pathToFileURL(`${packageRoot}/dist/runtime/bridge.js`).href);
  assert.equal(bridge.resolveRuntimeBinaryPath(), destination);
  await probeRuntime(destination, mark);
  mark('cleanup');
  validateApprovedRuntime(await privateBytes(source, approvedRuntimeBytes));
  await unlink(source);
  await absent(source);
  mark('receipt');
  // the fresh stage receipt has no agent, thread or cancellation claim
  const receipt = { schema, nonce: scope.nonce, approvedReviewDigest, sha256: approvedRuntimeSha256, bytes: approvedRuntimeBytes,
    relativePath: runtimeRelativePath, verifiedResolver: true, schemaProbePassed: true, leaseProbePassed: true,
    stockPublisher: true, modelRequests: 0, credentialReads: 0 };
  const output = await open(`${evidence}/${receiptName}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await output.writeFile(JSON.stringify(receipt) + '\n'); await output.sync(); }
  finally { await output.close(); }
  const directory = await open(evidence, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); }
  finally { await directory.close(); }
  process.stdout.write(JSON.stringify(receipt) + '\n');
}

// imports stay inert and report only a fixed refusal on an unqualified invocation
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  let stage = 'arguments';
  // every refusal reports only an internally fixed stage name, never the exception or private path
  try { validateFreshProvisionArgs(process.argv.slice(2)); await run(next => { stage = next; }); }
  catch { process.stdout.write(JSON.stringify({ schema, status: 'refused', stage }) + '\n'); process.exitCode = 1; }
}
