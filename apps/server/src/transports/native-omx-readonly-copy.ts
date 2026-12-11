// defensive proof primitive for one copied artifact; this does not admit or launch OMX
import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { open, lstat, readFile, readlink, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { captureNativeOmxProcessIdentity, type NativeOmxProcessIdentity } from './native-omx-host-proof.js';

const maximumArtifactBytes = 1024n * 1024n * 1024n;
const maximumPathBytes = 16 * 1024;
const maximumMountInfoBytes = 2 * 1024 * 1024;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const namespacePattern = /^mnt:\[\d+\]$/u;

export type NativeOmxReadonlyArtifact = Readonly<{
  path: string;
  handle: FileHandle;
  bytes: number;
  digest: string;
  identity: Readonly<{ device: string; inode: string }>;
}>;

export type NativeOmxReadonlyCopyMount = Readonly<{
  mountId: string;
  device: string;
  root: string;
  target: string;
  options: readonly string[];
  filesystem: 'tmpfs';
  source: 'tmpfs';
}>;

// retain every field that can expose mutation while one descriptor is hashed
function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode
    && left.nlink === right.nlink && left.uid === right.uid && left.gid === right.gid
    && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

// hash exactly the retained size with explicit positions so the inherited descriptor stays at zero
async function hashOpened(handle: FileHandle, expected: BigIntStats): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  // bound memory and numeric positions before reading any content
  if (!expected.isFile() || expected.size < 0n || expected.size > maximumArtifactBytes) throw new Error('native OMX readonly artifact unavailable');
  // read only bytes covered by the retained initial stat
  while (BigInt(position) < expected.size) {
    const remaining = expected.size - BigInt(position);
    const requested = Number(remaining < BigInt(buffer.length) ? remaining : BigInt(buffer.length));
    const { bytesRead } = await handle.read(buffer, 0, requested, position);
    // truncation cannot produce an admitted digest
    if (bytesRead === 0) throw new Error('native OMX readonly artifact changed');
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  // explicit reads must never advance the descriptor inherited by a copier
  const fdInfo = await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
  if (!/^pos:\s+0$/mu.test(fdInfo)) throw new Error('native OMX readonly artifact descriptor changed');
  return `sha256:${hash.digest('hex')}`;
}

// accept only one canonical non-link source whose independently selected size and digest match
export async function openNativeOmxReadonlyArtifact(path: string, expectedBytes: number, expectedDigest: string): Promise<NativeOmxReadonlyArtifact> {
  if (!isAbsolute(path) || resolve(path) !== path || Buffer.byteLength(path) > maximumPathBytes || !Number.isSafeInteger(expectedBytes)
      || expectedBytes < 0 || BigInt(expectedBytes) > maximumArtifactBytes || !digestPattern.test(expectedDigest)) {
    throw new Error('native OMX readonly artifact selection invalid');
  }
  // canonical spelling and O_NOFOLLOW exclude final-component aliases and links
  if (await realpath(path) !== path) throw new Error('native OMX readonly artifact selection invalid');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const [before, visibleBefore] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })]);
    if (!before.isFile() || before.size !== BigInt(expectedBytes) || visibleBefore.isSymbolicLink() || !sameFile(before, visibleBefore)) {
      throw new Error('native OMX readonly artifact unavailable');
    }
    const digest = await hashOpened(handle, before);
    const [after, visibleAfter] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })]);
    // the pathname and descriptor must still name the exact bytes independently selected by the caller
    if (digest !== expectedDigest || !sameFile(before, after) || !sameFile(before, visibleAfter)) throw new Error('native OMX readonly artifact changed');
    return Object.freeze({
      path,
      handle,
      bytes: Number(before.size),
      digest,
      identity: Object.freeze({ device: String(before.dev), inode: String(before.ino) }),
    });
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// decode the escaping defined by proc mountinfo without accepting an ambiguous backslash
function mountField(value: string): string | undefined {
  if (/\\(?![0-7]{3})/u.test(value)) return undefined;
  return value.replace(/\\([0-7]{3})/gu, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

// prove one exact readonly tmpfs file mount from bounded kernel mountinfo
export function parseNativeOmxReadonlyCopyMount(raw: string, logicalPath: string): NativeOmxReadonlyCopyMount | undefined {
  if (!isAbsolute(logicalPath) || resolve(logicalPath) !== logicalPath || logicalPath === '/' || Buffer.byteLength(logicalPath) > maximumPathBytes || Buffer.byteLength(raw) > maximumMountInfoBytes) return undefined;
  const matches: NativeOmxReadonlyCopyMount[] = [];
  // mountinfo is line based; every path field is octal-escaped by the kernel
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue;
    const fields = line.split(' ');
    const separator = fields.indexOf('-');
    // malformed records cannot establish an exact mount
    if (separator < 6 || fields.length < separator + 4) return undefined;
    const mountId = fields[0]!;
    const device = fields[2]!;
    const root = mountField(fields[3]!);
    const target = mountField(fields[4]!);
    const options = new Set(fields[5]!.split(','));
    const filesystem = fields[separator + 1];
    const source = mountField(fields[separator + 2]!);
    // ignore other mounts, but require exactly one readonly tmpfs-backed file at the target
    if (target !== logicalPath) continue;
    if (!/^\d+$/u.test(mountId) || !/^\d+:\d+$/u.test(device) || root === undefined || !isAbsolute(root) || !root.endsWith('//deleted') || source !== 'tmpfs' || filesystem !== 'tmpfs'
        || !['ro', 'nosuid', 'nodev'].every(option => options.has(option))) return undefined;
    matches.push({ mountId, device, root, target, options: Object.freeze([...options].sort()), filesystem: 'tmpfs', source: 'tmpfs' });
  }
  return matches.length === 1 ? Object.freeze(matches[0]!) : undefined;
}

// compare only a boot-qualified process identity already selected by an owning protocol
function sameProcess(left: NativeOmxProcessIdentity, right: NativeOmxProcessIdentity): boolean {
  return left.pid === right.pid && left.startTime === right.startTime;
}

// prove one detached immutable copy; callers still need complete closure and creator authority
export async function verifyNativeOmxReadonlyCopy(source: NativeOmxReadonlyArtifact, process: NativeOmxProcessIdentity, logicalPath: string): Promise<boolean> {
  let copied: FileHandle | undefined;
  try {
    // reject unbounded or ambiguous caller input
    if (!digestPattern.test(source.digest) || !Number.isSafeInteger(source.bytes) || source.bytes < 0 || BigInt(source.bytes) > maximumArtifactBytes
        || !isAbsolute(logicalPath) || resolve(logicalPath) !== logicalPath || logicalPath === '/' || Buffer.byteLength(logicalPath) > maximumPathBytes) return false;
    const parentNamespace = await readlink('/proc/self/ns/mnt');
    const [before, namespaceBefore, rawMounts] = await Promise.all([
      captureNativeOmxProcessIdentity(process.pid), readlink(`/proc/${process.pid}/ns/mnt`), readFile(`/proc/${process.pid}/mountinfo`, 'utf8'),
    ]);
    // the copy must live in the exact selected process and a private mount namespace
    if (!sameProcess(before, process) || !namespacePattern.test(parentNamespace) || !namespacePattern.test(namespaceBefore) || namespaceBefore === parentNamespace
        || parseNativeOmxReadonlyCopyMount(rawMounts, logicalPath) === undefined) return false;
    const visible = `/proc/${process.pid}/root${logicalPath}`;
    copied = await open(visible, constants.O_RDONLY | constants.O_NOFOLLOW);
    const [copiedBefore, visibleBefore] = await Promise.all([copied.stat({ bigint: true }), lstat(visible, { bigint: true })]);
    // zero links proves detached backing; identity checks reject a read-only view of another source
    if (!copiedBefore.isFile() || visibleBefore.isSymbolicLink() || copiedBefore.nlink !== 0n || copiedBefore.size !== BigInt(source.bytes)
        || !sameFile(copiedBefore, visibleBefore)
        || String(copiedBefore.dev) === source.identity.device && String(copiedBefore.ino) === source.identity.inode) return false;
    const digest = await hashOpened(copied, copiedBefore);
    const [copiedAfter, visibleAfter, after, namespaceAfter, rawMountsAfter, parentNamespaceAfter] = await Promise.all([
      copied.stat({ bigint: true }), lstat(visible, { bigint: true }), captureNativeOmxProcessIdentity(process.pid), readlink(`/proc/${process.pid}/ns/mnt`),
      readFile(`/proc/${process.pid}/mountinfo`, 'utf8'), readlink('/proc/self/ns/mnt'),
    ]);
    const mountBefore = parseNativeOmxReadonlyCopyMount(rawMounts, logicalPath);
    const mountAfter = parseNativeOmxReadonlyCopyMount(rawMountsAfter, logicalPath);
    return digest === source.digest && sameFile(copiedBefore, copiedAfter) && sameFile(copiedBefore, visibleAfter) && sameProcess(before, after)
      && namespaceBefore === namespaceAfter && parentNamespace === parentNamespaceAfter
      && mountBefore !== undefined && JSON.stringify(mountBefore) === JSON.stringify(mountAfter);
  } catch {
    // missing kernel proof is a refusal, never permission to activate the copied artifact
    return false;
  } finally {
    await copied?.close();
  }
}
