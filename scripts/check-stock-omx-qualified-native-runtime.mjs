// Fail before device authentication when the approved qualification runtime is unavailable.
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, open, readFile, readlink, realpath } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { approvedRuntimeSha256, approvedRuntimeBytes, runtimeRelativePath, validateApprovedRuntime,
  validateCacheAncestors, validateRuntimeEnvironment, mountIsReadonly } from './stage-stock-omx-qualified-native-runtime.mjs';

const root = '/tmp/s-000000000001';
const packageRoot = '/home/ubuntu/n/lib/node_modules/oh-my-codex';

// a dependency preflight does not accept commands, environment overrides or authentication material
export function validateDependencyArgs(argv) {
  assert.deepEqual(argv, []);
}

// require a stable canonical cache file before reading its checksum or approved executable bytes
async function cacheBytes(path, limit, executable = false) {
  const meta = await lstat(path, { bigint: true });
  assert(meta.isFile() && !meta.isSymbolicLink() && meta.nlink === 1n && meta.uid === BigInt(process.getuid())
    && (meta.mode & 0o022n) === 0n && (!executable || (meta.mode & 0o100n) !== 0n) && meta.size <= BigInt(limit)
    && await realpath(path) === path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    // the verified bytes must belong to the exact inode frozen before opening
    const same = row => row.dev === meta.dev && row.ino === meta.ino && row.size === meta.size
      && row.mtimeNs === meta.mtimeNs && row.ctimeNs === meta.ctimeNs;
    assert(same(await handle.stat({ bigint: true })));
    const bytes = await handle.readFile();
    assert(bytes.length <= limit && same(await handle.stat({ bigint: true })) && same(await lstat(path, { bigint: true })));
    return bytes;
  } finally { await handle.close(); }
}

// inspect the same stock resolver environment as native hooks without executing the runtime
async function run() {
  validateRuntimeEnvironment(process.env);
  const scope = JSON.parse((await cacheBytes(`${root}/evidence/scope.json`, 65536)).toString('utf8'));
  assert(scope.fixtureRoot === root && scope.uid === process.getuid() && scope.stock.omxPackageRoot === packageRoot);
  // a cached receipt alone cannot identify the current private process namespace
  for (const name of ['pid', 'net', 'mnt', 'ipc']) assert.equal(await readlink(`/proc/self/ns/${name}`), scope.namespaces[name]);
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  assert(mountIsReadonly(mounts, packageRoot) && mountIsReadonly(mounts, fileURLToPath(import.meta.url)));
  await validateCacheAncestors(`${root}/home`);
  const binary = `${root}/${runtimeRelativePath}`;
  validateApprovedRuntime(await cacheBytes(binary, approvedRuntimeBytes, true));
  assert.equal((await cacheBytes(`${binary}.sha256`, 65)).toString('utf8'), approvedRuntimeSha256 + '\n');
  const bridge = await import(pathToFileURL(`${packageRoot}/dist/runtime/bridge.js`).href);
  assert.equal(bridge.resolveRuntimeBinaryPath(), binary);
  process.stdout.write(JSON.stringify({ schema: 'rac-stock-omx-native-runtime-dependency/v1',
    nativeRuntimeAvailable: true, approvedAsset: true, stockResolver: true, modelRequests: 0, credentialReads: 0 }) + '\n');
}

// the cache check remains read-only and never hydrates, downloads or starts a model
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { validateDependencyArgs(process.argv.slice(2)); await run(); }
  catch { process.stdout.write('{"schema":"rac-stock-omx-native-runtime-dependency/v1","nativeRuntimeAvailable":false}\n'); process.exitCode = 1; }
}
