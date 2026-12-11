// Stage only the explicitly approved installed stock runtime in the exact disposable cache.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readlink, realpath, rm, unlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const approvedRuntimeSha256 = '05cc2f60c381644827517c9e25947205b9aec95e860160e5c28a03c200b2eefa';
export const approvedRuntimeBytes = 1469128;
export const runtimeRelativePath = 'home/.cache/oh-my-codex/native/0.22.42/linux-x64/omx-runtime/omx-runtime';
const root = '/tmp/s-000000000001';
const expectedTurn = '01a262a1-98bd-77a2-99e4-984af3f0c8dc';
const packageRoot = '/home/ubuntu/n/lib/node_modules/oh-my-codex';

// keep the executable approval independent from hook trust or arbitrary caller paths
export function validateRuntimeApproval(argv) {
  assert.deepEqual(argv, ['--approved-sha256', approvedRuntimeSha256]);
}

// require the precise approved bytes rather than trusting a cache filename or sidecar alone
export function validateApprovedRuntime(bytes) {
  assert.equal(bytes.length, approvedRuntimeBytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), approvedRuntimeSha256);
}


// honor the deepest actual mount rather than a read-only ancestor with a writable child bind
export function mountIsReadonly(info, path) {
  assert(Buffer.byteLength(info) <= 1024 * 1024);
  let selected;
  // mountinfo paths are kernel escaped and contain no literal field separators
  for (const line of info.trimEnd().split('\n')) {
    const fields = line.split(' ');
    const mount = fields[4]?.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
    if (mount === undefined || !(mount === '/' || path === mount || path.startsWith(mount + '/'))) continue;
    if (selected === undefined || mount.length > selected.mount.length) selected = { mount, options: fields[5]?.split(',') ?? [] };
  }
  return selected?.options.includes('ro') === true;
}


// stock publication may follow a configured cache root so validate every existing ancestor first
export async function validateCacheAncestors(home, version = '0.22.42') {
  const paths = [home, `${home}/.cache`, `${home}/.cache/oh-my-codex`, `${home}/.cache/oh-my-codex/native`,
    `${home}/.cache/oh-my-codex/native/${version}`];
  // all accepted platform candidates share the same exclusively owned private cache ancestry
  for (const platform of ['linux-x64-musl', 'linux-x64-glibc', 'linux-x64']) {
    paths.push(`${home}/.cache/oh-my-codex/native/${version}/${platform}`,
      `${home}/.cache/oh-my-codex/native/${version}/${platform}/omx-runtime`);
  }
  // absent ancestors are created only by the stock publisher after the canonical home was proved
  for (const path of paths) {
    let info;
    try { info = await lstat(path); }
    catch (error) { assert.equal(error.code, 'ENOENT'); continue; }
    assert(info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid()
      && (info.mode & 0o022) === 0 && await realpath(path) === path);
  }
}

// read one bounded private regular file without following links or accepting an inode replacement
async function privateBytes(path, maximum) {
  const before = await lstat(path, { bigint: true });
  assert(before.isFile() && !before.isSymbolicLink() && before.uid === BigInt(process.getuid())
    && before.nlink === 1n && before.size <= BigInt(maximum) && (before.mode & 0o022n) === 0n);
  assert.equal(await realpath(path), path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    // every read remains bound to the original stable file
    const same = value => value.dev === before.dev && value.ino === before.ino && value.size === before.size
      && value.mtimeNs === before.mtimeNs && value.ctimeNs === before.ctimeNs;
    assert(same(await file.stat({ bigint: true })));
    const bytes = await file.readFile();
    assert(bytes.length <= maximum && same(await file.stat({ bigint: true })) && same(await lstat(path, { bigint: true })));
    return bytes;
  } finally { await file.close(); }
}

// decode only fixed source-owned evidence, never authentication or hook-secret files
async function privateJson(name) {
  return JSON.parse((await privateBytes(`${root}/evidence/${name}`, 65536)).toString('utf8'));
}

// forbid a different task, unaccounted native effect or a question answer before staging code
export function validateRuntimeCancellation(scope, target, receipt, initial, recovered) {
  assert.equal(scope.fixtureRoot, root);
  assert.equal(scope.uid, process.getuid());
  assert.equal(target.schema, 'rac-stock-omx-product-session-target/v1');
  assert.equal(receipt.schema, 'rac-stock-omx-product-runtime-repair-cancellation/v1');
  assert.equal(receipt.nonce, scope.nonce);
  assert.equal(receipt.agentId, target.agentId);
  assert.equal(receipt.conversationId, target.conversationId);
  assert.equal(receipt.turnId, expectedTurn);
  assert.deepEqual(receipt.cancelled, { agentId: target.agentId, conversationId: target.conversationId,
    turnId: expectedTurn, verified: true, settled: true, outcome: 'cancelled' });
  assert.deepEqual(receipt.journalBefore, []);
  assert.deepEqual(receipt.journalAfter, []);
  assert.equal(createHash('sha256').update(initial).digest('hex'), receipt.initialTraceSha256);
  assert.equal(createHash('sha256').update(recovered).digest('hex'), receipt.recoveredAfterSha256);
  assert(Number.isSafeInteger(receipt.recoveredBeforeBytes) && receipt.recoveredBeforeBytes > 0
    && receipt.recoveredBeforeBytes < recovered.length);
  assert.equal(createHash('sha256').update(recovered.subarray(0, receipt.recoveredBeforeBytes)).digest('hex'), receipt.recoveredBeforeSha256);
  const rows = recovered.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert(rows.length >= 3 && rows.length <= 256 && rows.every(row => row.threadId === target.conversationId && row.turnId === expectedTurn));
  const terminals = rows.filter(row => row.kind === 'turn');
  assert(terminals.length === 1 && terminals[0] === rows.at(-1) && terminals[0].status === 'interrupted');
}

// enforce the same closed home environment used by the proved native child hooks
export function validateRuntimeEnvironment(env) {
  assert.deepEqual({ ...env }, { HOME: `${root}/home`, PATH: '/home/ubuntu/n/bin:/usr/bin:/bin',
    TMPDIR: `${root}/tmp`, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', OMX_NATIVE_AUTO_FETCH: '0' });
}

// execute only the approved stock runtime's bounded read-only schema command
function probeSchema(path) {
  const result = spawnSync(path, ['schema', '--json'], { cwd: `${root}/work`, env: process.env,
    encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  const schema = JSON.parse(result.stdout);
  assert(schema !== null && typeof schema === 'object' && !Array.isArray(schema));
}

// publish through stock OMX's own cache API, then prove resolution and the actual lease transport
async function run() {
  validateRuntimeEnvironment(process.env);
  // task directories and native source modules must not resolve through aliases
  for (const path of [root, `${root}/home`, `${root}/tmp`, `${root}/evidence`, packageRoot]) {
    const info = await lstat(path);
    assert(info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid() && await realpath(path) === path);
  }
  const scope = await privateJson('scope.json');
  // the source receipt cannot authorize execution from a different current namespace
  for (const name of ['pid', 'net', 'mnt', 'ipc']) assert.equal(await readlink(`/proc/self/ns/${name}`), scope.namespaces[name]);
  assert.equal(scope.stock.omxPackageRoot, packageRoot);
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  // only immutable installed source and this reviewed helper may supply executable code
  for (const path of [packageRoot, `${packageRoot}/dist/cli/native-assets.js`, `${packageRoot}/dist/runtime/bridge.js`,
    `${packageRoot}/dist/state/mode-binding-lease.js`, fileURLToPath(import.meta.url)]) assert(mountIsReadonly(mounts, path));
  assert.equal(JSON.parse(await readFile(`${packageRoot}/package.json`, 'utf8')).version, '0.22.42');
  const target = await privateJson('product-session-target.json');
  const cancelled = await privateJson('product-runtime-repair-cancelled.json');
  const initial = await privateBytes(`${root}/evidence/product-lifecycle-initial.jsonl`, 65536);
  const recovered = await privateBytes(`${root}/evidence/product-lifecycle-recover.jsonl`, 65536);
  validateRuntimeCancellation(scope, target, cancelled, initial, recovered);
  const source = `${root}/tmp/native-runtime-approved-input`;
  validateApprovedRuntime(await privateBytes(source, approvedRuntimeBytes));
  const destination = `${root}/${runtimeRelativePath}`;
  await validateCacheAncestors(`${root}/home`);
  // evidence is append-only and no existing success receipt can be replaced after publication
  try { await lstat(`${root}/evidence/product-native-runtime-staged.json`); assert.fail('runtime receipt is not fresh'); }
  catch (error) { assert.equal(error.code, 'ENOENT'); }
  // no existing artifact, invalid entry or symlink may be quarantined or overwritten by this repair
  for (const platform of ['linux-x64-musl', 'linux-x64-glibc', 'linux-x64']) {
    for (const suffix of ['', '.sha256']) {
      const path = `${root}/home/.cache/oh-my-codex/native/0.22.42/${platform}/omx-runtime/omx-runtime${suffix}`;
      try { await lstat(path); assert.fail('runtime cache is not fresh'); }
      catch (error) { assert.equal(error.code, 'ENOENT'); }
    }
  }
  const assets = await import(pathToFileURL(`${packageRoot}/dist/cli/native-assets.js`).href);
  const published = await assets.publishLocalNativeBinary('omx-runtime', '0.22.42', source, process.env);
  assert.equal(published, destination);
  await validateCacheAncestors(`${root}/home`);
  const bridge = await import(pathToFileURL(`${packageRoot}/dist/runtime/bridge.js`).href);
  assert.equal(bridge.resolveRuntimeBinaryPath(), destination);
  validateApprovedRuntime(await privateBytes(destination, approvedRuntimeBytes));
  assert.equal((await privateBytes(`${destination}.sha256`, 65)).toString('utf8'), approvedRuntimeSha256 + '\n');
  probeSchema(destination);
  const scratch = `${root}/tmp/native-runtime-lease-preflight`;
  await mkdir(scratch, { mode: 0o700 });
  await mkdir(`${scratch}/.omx/state`, { mode: 0o700, recursive: true });
  const leases = await import(pathToFileURL(`${packageRoot}/dist/state/mode-binding-lease.js`).href);
  const binding = await leases.resolveValidatedCanonicalModeBinding(`${scratch}/.omx/state/native-runtime-probe.json`);
  let acquired = false;
  await leases.withCanonicalModeBindingLease(binding, async () => { acquired = true; });
  assert(acquired);
  // a lock preflight never authors or repairs genuine workflow state
  try { await lstat(binding.path); assert.fail('lease probe authored mode state'); }
  catch (error) { assert.equal(error.code, 'ENOENT'); }
  await rm(scratch, { recursive: true });
  validateRuntimeCancellation(scope, target, cancelled,
    await privateBytes(`${root}/evidence/product-lifecycle-initial.jsonl`, 65536),
    await privateBytes(`${root}/evidence/product-lifecycle-recover.jsonl`, 65536));
  await unlink(source);
  // incomplete temporary cleanup cannot publish a success receipt to the next coordinator
  for (const path of [source, scratch]) {
    try { await lstat(path); assert.fail('runtime temporary cleanup is incomplete'); }
    catch (error) { assert.equal(error.code, 'ENOENT'); }
  }
  const receipt = { schema: 'rac-stock-omx-product-native-runtime-stage/v1', nonce: scope.nonce,
    agentId: target.agentId, conversationId: target.conversationId, sha256: approvedRuntimeSha256,
    bytes: approvedRuntimeBytes, relativePath: runtimeRelativePath, verifiedResolver: true, schemaProbePassed: true,
    leaseProbePassed: true, stockPublisher: true };
  const output = await open(`${root}/evidence/product-native-runtime-staged.json`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await output.writeFile(JSON.stringify(receipt) + '\n'); await output.sync(); }
  finally { await output.close(); }
  process.stdout.write(JSON.stringify(receipt) + '\n');
}

// imports are side-effect free and only the exact operator-approved asset can execute
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { validateRuntimeApproval(process.argv.slice(2)); await run(); }
  catch { process.stdout.write('{"schema":"rac-stock-omx-product-native-runtime-stage/v1","status":"refused"}\n'); process.exitCode = 1; }
}
