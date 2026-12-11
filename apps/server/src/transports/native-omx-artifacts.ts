import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

export type NativeOmxArtifacts = Readonly<{
  launcher: Readonly<{ root: string; entrypoint: string; expectedDigest: string }>;
  plugin: Readonly<{ root: string; expectedDigest: string }>;
}>;

type TreePurpose = 'launcher' | 'plugin';
type VisitFrame = Readonly<{ phase: 'visit'; relativePath: string }>;
type FinishFrame = Readonly<{ phase: 'finish'; relativePath: string; identity: BigIntStats }>;
type TreeFrame = VisitFrame | FinishFrame;

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const maximumEntries = 100_000;
const maximumBytes = 128n * 1024n * 1024n;
const maximumPathBytes = 16 * 1024;
const readSize = 64 * 1024;

// encode one unsigned length exactly as the Codex plugin fingerprint does
function lengthBytes(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

// retain the filesystem fields that expose replacement or mutation
function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode
    && left.nlink === right.nlink && left.uid === right.uid && left.gid === right.gid
    && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

// reject paths whose spelling or ancestors do not name one exact canonical object
async function canonicalPath(path: string): Promise<boolean> {
  // absolute normalized spelling prevents aliases from selecting an artifact
  if (!isAbsolute(path) || resolve(path) !== path || Buffer.byteLength(path) > maximumPathBytes) return false;
  return await realpath(path) === path;
}

// keep traversal beneath the retained root descriptor
function retainedPath(rootFd: number, relativePath: string): string {
  const retainedRoot = `/proc/self/fd/${rootFd}`;
  return relativePath.length === 0 ? retainedRoot : join(retainedRoot, relativePath);
}

// keep visible revalidation tied to the original canonical root spelling
function visiblePath(root: string, relativePath: string): string {
  return relativePath.length === 0 ? root : join(root, relativePath);
}

// match the upstream generated-artifact exclusions before hashing an entry
function excludedPluginEntry(relativePath: string): boolean {
  // the root itself always remains in the digest
  if (relativePath.length === 0) return false;
  const name = basename(relativePath);
  return name === '__pycache__' || name === '.venv' || name.endsWith('.pyc') || name.endsWith('.egg-info');
}

// inventory one already retained directory descriptor
async function readOpenedDirectory(handle: FileHandle, expected: BigIntStats): Promise<string[]> {
  const before = await handle.stat({ bigint: true });
  // the open descriptor must still be the previously observed directory
  if (!before.isDirectory() || !sameIdentity(before, expected)) throw new Error('native OMX artifact directory changed');
  const rawNames = await readdir(`/proc/self/fd/${handle.fd}`, { encoding: 'buffer' });
  const after = await handle.stat({ bigint: true });
  // directory membership cannot change during its inventory
  if (!sameIdentity(before, after)) throw new Error('native OMX artifact directory changed');
  rawNames.sort(Buffer.compare);
  // decode every filesystem name without replacement bytes
  return rawNames.map(raw => {
    const name = raw.toString('utf8');
    // ambiguous filesystem names cannot enter a portable digest
    if (name.length === 0 || name === '.' || name === '..' || !Buffer.from(name, 'utf8').equals(raw)) {
      throw new Error('native OMX artifact path unsupported');
    }
    return name;
  });
}

// open an exact retained directory and close it after inventory
async function readDirectory(path: string, expected: BigIntStats): Promise<string[]> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    return await readOpenedDirectory(handle, expected);
  } finally {
    await handle.close();
  }
}

// stream one exact regular file into the digest while retaining its open identity
async function hashFile(path: string, expected: BigIntStats, hash: ReturnType<typeof createHash>): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    // the descriptor must identify the exact observed regular file
    if (!before.isFile() || !sameIdentity(before, expected)) throw new Error('native OMX artifact file changed');
    const buffer = Buffer.allocUnsafe(readSize);
    let remaining = before.size;
    // hash exactly the observed size without accepting truncation
    while (remaining > 0n) {
      const requested = Number(remaining < BigInt(buffer.length) ? remaining : BigInt(buffer.length));
      const { bytesRead } = await handle.read(buffer, 0, requested, null);
      // end of file before the retained size is a mutation
      if (bytesRead === 0) throw new Error('native OMX artifact file changed');
      hash.update(buffer.subarray(0, bytesRead));
      remaining -= BigInt(bytesRead);
    }
    // growth beyond the retained size is also a mutation
    if ((await handle.read(buffer, 0, 1, null)).bytesRead !== 0) throw new Error('native OMX artifact file changed');
    const after = await handle.stat({ bigint: true });
    // metadata drift revokes the bytes just observed
    if (!sameIdentity(before, after)) throw new Error('native OMX artifact file changed');
  } finally {
    await handle.close();
  }
}

// compute one complete retained tree with the selected byte-compatible domain
async function observeTree(root: string, purpose: TreePurpose, entrypoint?: string): Promise<string> {
  // launcher selection is restricted to the canonical compiled distribution directory
  if (!await canonicalPath(root) || purpose === 'launcher' && basename(root) !== 'dist') {
    throw new Error('native OMX artifact root unavailable');
  }
  const rootVisible = await lstat(root, { bigint: true });
  // links and non-directories never qualify as artifact roots
  if (!rootVisible.isDirectory() || rootVisible.isSymbolicLink()) throw new Error('native OMX artifact root unavailable');
  let entryRelative: string | undefined;
  let entryBefore: BigIntStats | undefined;
  // launcher observations bind one exact contained regular entrypoint
  if (purpose === 'launcher') {
    // a launcher digest without an explicit entrypoint cannot qualify a candidate
    if (entrypoint === undefined || !await canonicalPath(entrypoint)) throw new Error('native OMX launcher entrypoint unavailable');
    entryRelative = relative(root, entrypoint);
    // relative containment excludes the root itself and every outside path
    if (entryRelative.length === 0 || entryRelative === '..' || entryRelative.startsWith(`..${sep}`) || isAbsolute(entryRelative)) {
      throw new Error('native OMX launcher entrypoint unavailable');
    }
    entryBefore = await lstat(entrypoint, { bigint: true });
    // the launch entrypoint must be a regular non-link file
    if (!entryBefore.isFile() || entryBefore.isSymbolicLink()) throw new Error('native OMX launcher entrypoint unavailable');
  }
  const rootHandle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const rootOpened = await rootHandle.stat({ bigint: true });
    // retain the exact canonical root across the complete traversal
    if (!sameIdentity(rootVisible, rootOpened)) throw new Error('native OMX artifact root changed');
    const hash = createHash('sha256');
    hash.update(purpose === 'launcher' ? 'rac-omx-launcher-v1' : 'codex-plugin-bundle-v1');
    const frames: TreeFrame[] = [{ phase: 'visit', relativePath: '' }];
    let entries = 0;
    let total = 0n;
    let entryObserved = false;
    // use explicit frames so malicious depth cannot exhaust the JavaScript stack
    while (frames.length > 0) {
      const frame = frames.pop()!;
      const retained = retainedPath(rootHandle.fd, frame.relativePath);
      const visible = visiblePath(root, frame.relativePath);
      // finish frames fence every directory after all descendants were hashed
      if (frame.phase === 'finish') {
        const retainedAfter = frame.relativePath.length === 0
          ? await rootHandle.stat({ bigint: true })
          : await lstat(retained, { bigint: true });
        const visibleAfter = await lstat(visible, { bigint: true });
        // replacements and descendant mutation invalidate the whole observation
        if (!sameIdentity(frame.identity, retainedAfter) || !sameIdentity(frame.identity, visibleAfter)) {
          throw new Error('native OMX artifact directory changed');
        }
        continue;
      }
      entries += 1;
      // a bounded inventory prevents attacker-controlled traversal work
      if (entries > maximumEntries) throw new Error('native OMX artifact inventory oversized');
      // plugin digest exclusions are byte-for-byte compatible with OMX and Codex
      if (purpose === 'plugin' && excludedPluginEntry(frame.relativePath)) continue;
      const relativeBytes = Buffer.from(frame.relativePath, 'utf8');
      // oversized path records cannot enter the trusted digest
      if (relativeBytes.byteLength > maximumPathBytes) throw new Error('native OMX artifact path oversized');
      const retainedMetadata = frame.relativePath.length === 0
        ? await rootHandle.stat({ bigint: true })
        : await lstat(retained, { bigint: true });
      const visibleMetadata = await lstat(visible, { bigint: true });
      // the retained tree and canonical visible tree must name the same object
      if (!sameIdentity(retainedMetadata, visibleMetadata) || retainedMetadata.isSymbolicLink()) {
        throw new Error('native OMX artifact entry changed');
      }
      hash.update(lengthBytes(BigInt(relativeBytes.byteLength)));
      hash.update(relativeBytes);
      // directories contribute their type and ordered descendants
      if (retainedMetadata.isDirectory()) {
        hash.update('directory');
        const children = frame.relativePath.length === 0
          ? await readOpenedDirectory(rootHandle, retainedMetadata)
          : await readDirectory(retained, retainedMetadata);
        frames.push({ phase: 'finish', relativePath: frame.relativePath, identity: retainedMetadata });
        // reverse insertion preserves ascending byte order during stack traversal
        for (let index = children.length - 1; index >= 0; index -= 1) {
          frames.push({ phase: 'visit', relativePath: join(frame.relativePath, children[index]!) });
        }
        continue;
      }
      // special files and links are never stable distribution bytes
      if (!retainedMetadata.isFile()) throw new Error('native OMX artifact entry unsupported');
      total += retainedMetadata.size;
      // total retained bytes bound both hashing work and candidate size
      if (total > maximumBytes) throw new Error('native OMX artifact bytes oversized');
      hash.update('file');
      hash.update(lengthBytes(retainedMetadata.size));
      await hashFile(retained, retainedMetadata, hash);
      const retainedAfter = await lstat(retained, { bigint: true });
      const visibleAfter = await lstat(visible, { bigint: true });
      // the visible file must remain the exact bytes that were hashed
      if (!sameIdentity(retainedMetadata, retainedAfter) || !sameIdentity(retainedMetadata, visibleAfter)) {
        throw new Error('native OMX artifact file changed');
      }
      // record only the exact preselected entrypoint identity
      if (purpose === 'launcher' && frame.relativePath === entryRelative) {
        // candidate qualification cannot silently retarget its launcher
        if (entryBefore === undefined || !sameIdentity(entryBefore, retainedMetadata)) {
          throw new Error('native OMX launcher entrypoint changed');
        }
        entryObserved = true;
      }
    }
    const rootAfter = await rootHandle.stat({ bigint: true });
    const rootVisibleAfter = await lstat(root, { bigint: true });
    // the canonical root identity must survive the entire hash pass
    if (!sameIdentity(rootOpened, rootAfter) || !sameIdentity(rootOpened, rootVisibleAfter) || await realpath(root) !== root) {
      throw new Error('native OMX artifact root changed');
    }
    // revalidate the entrypoint after every launcher byte has been observed
    if (purpose === 'launcher') {
      const entryAfter = entrypoint === undefined ? undefined : await lstat(entrypoint, { bigint: true });
      // absence or replacement of the selected entrypoint fails closed
      if (!entryObserved || entryBefore === undefined || entryAfter === undefined
          || !sameIdentity(entryBefore, entryAfter) || await realpath(entrypoint!) !== entrypoint) {
        throw new Error('native OMX launcher entrypoint changed');
      }
    }
    return `sha256:${hash.digest('hex')}`;
  } finally {
    await rootHandle.close();
  }
}

// observe one canonical compiled OMX launcher distribution
export async function observeNativeOmxLauncherDigest(root: string, entrypoint: string): Promise<string> {
  return await observeTree(root, 'launcher', entrypoint);
}

// observe one plugin with the exact upstream Codex bundle-v1 byte contract
export async function observeNativeOmxPluginDigest(root: string): Promise<string> {
  return await observeTree(root, 'plugin');
}

// accept only the closed descriptor shape before reading host artifacts
function validDescriptor(artifacts: NativeOmxArtifacts): boolean {
  const value = artifacts as unknown as Record<string, unknown>;
  // descriptor fields outside the signed proof shape are not accepted
  if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'launcher,plugin') return false;
  const launcher = value.launcher as Record<string, unknown> | undefined;
  const plugin = value.plugin as Record<string, unknown> | undefined;
  // both nested records must be exact bounded string selections
  if (launcher === null || typeof launcher !== 'object' || Array.isArray(launcher)
      || plugin === null || typeof plugin !== 'object' || Array.isArray(plugin)
      || Object.keys(launcher).sort().join(',') !== 'entrypoint,expectedDigest,root'
      || Object.keys(plugin).sort().join(',') !== 'expectedDigest,root') return false;
  return typeof launcher.root === 'string' && typeof launcher.entrypoint === 'string'
    && typeof launcher.expectedDigest === 'string' && digestPattern.test(launcher.expectedDigest)
    && typeof plugin.root === 'string' && typeof plugin.expectedDigest === 'string'
    && digestPattern.test(plugin.expectedDigest);
}

// independently verify both selected distributions against trusted observations
export async function verifyNativeOmxArtifacts(artifacts: NativeOmxArtifacts): Promise<boolean> {
  try {
    // malformed descriptors cannot select filesystem reads
    if (!validDescriptor(artifacts)) return false;
    const launcherDigest = await observeNativeOmxLauncherDigest(artifacts.launcher.root, artifacts.launcher.entrypoint);
    // refuse before touching the plugin when launcher qualification already failed
    if (launcherDigest !== artifacts.launcher.expectedDigest) return false;
    const pluginDigest = await observeNativeOmxPluginDigest(artifacts.plugin.root);
    return pluginDigest === artifacts.plugin.expectedDigest;
  } catch {
    // every observation failure is a qualification refusal
    return false;
  }
}
