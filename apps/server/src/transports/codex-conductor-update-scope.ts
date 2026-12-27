import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, statSync } from 'node:fs';
import { join, normalize, relative } from 'node:path';
import type { CodexConductorManagedOmxFootprint, CodexConductorUpdateScope } from './codex-conductor-provider-contract.js';

type Mount = Readonly<{ id: string; device: string; root: string; target: string; type: string; readOnly: boolean }>;
type Location = Readonly<{ device: string; path: string }>;
type Source = Readonly<{ path: string; device: string; inode: string; directory: boolean }>;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const identityFlags = 0x20_0000 | constants.O_NOFOLLOW;
const packagePath = /^\/[a-zA-Z0-9_./@+-]+\/lib\/node_modules\/(?:@openai\/codex|oh-my-codex)$/u;
const directFilesystems = new Set(['ext4', 'xfs', 'tmpfs']);
const pseudoFilesystems = new Set(['proc', 'devtmpfs', 'devpts', 'nsfs', 'sysfs', 'mqueue']);

// omx refreshes newly installed setup and may touch the protected credential profile
export function supportedCodexConductorUpdatePackages(packages: readonly string[]): boolean {
  return packages.length === 1 && packagePath.test(packages[0]!) && packages[0]!.endsWith('/lib/node_modules/@openai/codex');
}

// compare whole path components in one filesystem
function beneath(path: string, parent: string): boolean {
  return path === parent || path.startsWith(parent === '/' ? '/' : `${parent}/`);
}

// managed scope has exactly two non-nested canonical directory names
export function validCodexConductorManagedOmxFootprint(value: unknown): value is CodexConductorManagedOmxFootprint {
  // reject incomplete, malformed and extra footprint coordinates
  if (value === null || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'profile,root') return false;
  const { root, profile } = value as Partial<CodexConductorManagedOmxFootprint>;
  // the filesystem probe separately rejects aliases and unreadable mount coordinates
  const validPath = (path: unknown): path is string => typeof path === 'string' && Buffer.byteLength(path) <= 4096
    && path.startsWith('/') && !path.endsWith('/') && normalize(path) === path && !/[\u0000-\u001f\u007f\p{Cs}]/u.test(path);
  return validPath(root) && validPath(profile) && !beneath(root, profile) && !beneath(profile, root);
}

// compare physical backing locations rather than mount aliases or role names
export function compareCodexConductorMountScope(affected: readonly Location[], sources: readonly Location[]): CodexConductorUpdateScope {
  // absent coordinates cannot authorize a disjoint exclusion
  if (affected.length === 0 || sources.length === 0) return 'unknown';
  return affected.some(left => sources.some(right => left.device === right.device
    && (beneath(left.path, right.path) || beneath(right.path, left.path)))) ? 'overlapping' : 'disjoint';
}

// consume the actual kernel mount table without accepting a shortened snapshot
function mountTable(proc: string): Buffer {
  const fd = openSync(join(proc, 'mountinfo'), flags);
  try {
    const bytes = Buffer.alloc(1024 * 1024);
    let count = 0;
    // procfs tables can span multiple partial reads
    while (count < bytes.length) {
      const next = readSync(fd, bytes, count, bytes.length - count, null);
      if (next === 0) break;
      count += next;
    }
    // a clipped or empty table does not cover every mount alias
    if (count === 0 || count === bytes.length || bytes[count - 1] !== 10) throw new Error('mount table unavailable');
    return bytes.subarray(0, count);
  } finally { closeSync(fd); }
}

// retain only parsed kernel coordinates and recognized path escapes
function mountRows(contents: Buffer): readonly Mount[] {
  return new TextDecoder('utf8', { fatal: true }).decode(contents).trimEnd().split('\n').map(row => {
    const [left, right] = row.split(' - ');
    const [id, , device, root, target, options] = left!.split(' ');
    const type = right?.split(' ')[0];
    // namespace handles may be listed in unrelated host mounts but are never comparable sources
    if (!/^[1-9]\d{0,19}$/u.test(id ?? '') || !/^\d+:\d+$/u.test(device ?? '') || root === undefined
        || !root.startsWith('/') && !(type === 'nsfs' && /^[a-z]+:\[\d+\]$/u.test(root))
        || !target?.startsWith('/') || options === undefined || type === undefined) throw new Error('invalid mount row');
    return { id: id!, device: device!, root: mountPath(root), target: mountPath(target), type, readOnly: options.split(',').includes('ro') };
  });
}

// decode kernel quoting, including anonymous read-only bind data paths
function mountPath(path: string): string {
  return normalize(path.replace(/\\(040|011|012|134)/gu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8))));
}

// inspect every host path component without following a renamed symlink
function canonicalName(root: string, path: string): string {
  // reject root, aliases and traversal before resolving proc-relative components
  if (path.length > 4096 || path === '/' || !path.startsWith('/') || path.endsWith('/') || normalize(path) !== path
      || /[\u0000-\u001f\u007f]/u.test(path)) throw new Error('invalid source path');
  let name = root;
  // a final nofollow open cannot detect aliased ancestor directories by itself
  for (const component of path.slice(1).split('/')) {
    name = join(name, component);
    if (lstatSync(name).isSymbolicLink()) throw new Error('aliased source path');
  }
  return name;
}

// locate the actual opened mount and any submounts a subtree operation can reach
function location(root: string, mounts: readonly Mount[], path: string, directory: boolean, expected?: Source, directOnly = false): Location[] {
  const name = canonicalName(root, path);
  const fd = openSync(name, identityFlags | (directory ? constants.O_DIRECTORY : 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    // canonical coordinates must still name a single verified file or a real directory
    if ((directory ? !opened.isDirectory() : !opened.isFile() || opened.nlink !== 1n)
        || expected !== undefined && (String(opened.dev) !== expected.device || String(opened.ino) !== expected.inode)) throw new Error('source identity changed');
    const id = /^mnt_id:[\t ]+([1-9]\d{0,19})$/mu.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
    const mount = mounts.find(candidate => candidate.id === id);
    // no unsupported filesystem layer may nominate a physically disjoint file
    if (mount === undefined || !beneath(path, mount.target) || !directFilesystems.has(mount.type)) throw new Error('source mount unproved');
    const named = lstatSync(canonicalName(root, path), { bigint: true });
    // reject path exchange between mount selection and the named readback
    if (opened.dev !== named.dev || opened.ino !== named.ino || opened.ctimeNs !== named.ctimeNs) throw new Error('source changed');
    const here = { device: mount.device, path: join(mount.root, relative(mount.target, path)) };
    const submounts = directory ? mounts.filter(candidate => candidate.target !== path && beneath(candidate.target, path)) : [];
    // a managed mutation root must not traverse bind aliases or any descendant mount
    if (directOnly && (mount.root !== '/' || submounts.length > 0
        || mounts.some(candidate => candidate.id !== mount.id && candidate.device === mount.device && candidate.root === '/'))) throw new Error('aliased mutation scope');
    // an unknown backing layer under an updater or private subtree is not disjointness proof
    if (submounts.some(candidate => !directFilesystems.has(candidate.type))) throw new Error('submount scope unproved');
    return [here, ...submounts.map(candidate => ({ device: candidate.device, path: candidate.root }))];
  } finally { closeSync(fd); }
}

// measure selected directories and pinned sources in one unchanged host mount view
function inspectHostSources(host: string, paths: readonly string[], sources: readonly Source[], managed = false):
  Readonly<{ affected: readonly Location[]; protectedSources: readonly Location[] }> | undefined {
  // absent or oversized source inventories cannot prove disjointness
  if (sources.length < 1 || sources.length > 32) return undefined;
  const table = mountTable(host);
  const mounts = mountRows(table);
  const root = join(host, 'root');
  const affected = paths.flatMap(path => location(root, mounts, path, true, undefined, managed));
  const protectedSources = sources.flatMap(source => location(root, mounts, source.path, source.directory, source));
  // refuse a concurrent mount topology change instead of comparing mixed snapshots
  return table.equals(mountTable(host)) ? { affected, protectedSources } : undefined;
}

// verify canonical package roots and provider-pinned named dependencies in the same host view
export function inspectCodexConductorHostSources(host: string, packages: readonly string[], sources: readonly Source[]):
  Readonly<{ affected: readonly Location[]; protectedSources: readonly Location[] }> | undefined {
  try {
    // only canonical npm Codex and OMX mutation roots participate
    if (packages.length < 1 || packages.length > 2 || new Set(packages).size !== packages.length
        || packages.some(path => !packagePath.test(path))) return undefined;
    return inspectHostSources(host, packages, sources);
  } catch { return undefined; }
}

// inspect only explicit managed release and profile directories, never a raw package install
export function inspectCodexConductorManagedOmxHostSources(host: string, footprint: CodexConductorManagedOmxFootprint, sources: readonly Source[]):
  Readonly<{ affected: readonly Location[]; protectedSources: readonly Location[] }> | undefined {
  try {
    // incomplete or alternate targets do not borrow an existing package proof
    if (!validCodexConductorManagedOmxFootprint(footprint)) return undefined;
    const named = inspectHostSources(host, [footprint.root, footprint.profile], sources, true);
    // the independently named release and profile may not share physical mutation coordinates
    if (named === undefined || compareCodexConductorMountScope(named.affected.slice(0, 1), named.affected.slice(1)) !== 'disjoint') return undefined;
    return named;
  } catch { return undefined; }
}

// require the authenticated mount snapshot before interpreting backing coordinates
export function authenticatedCodexConductorNativeScope(table: Buffer, digest: string): readonly Location[] | undefined {
  try {
    if (createHash('sha256').update(table).digest('hex') !== digest) return undefined;
    const mounts = mountRows(table);
    // a layered mount can alias a package tree despite its different vfs device
    if (!['/runtime/codex', '/runtime/codex-code-mode-host'].every(path => mounts.some(mount => mount.target === path && mount.readOnly))
        || mounts.some(mount => !directFilesystems.has(mount.type) && !pseudoFilesystems.has(mount.type))) return undefined;
    // kernel control filesystems do not host the supported npm package tree
    return mounts.filter(mount => directFilesystems.has(mount.type)).map(mount => ({ device: mount.device, path: mount.root }));
  } catch { return undefined; }
}

// measure the authenticated native projection separately from its copied source images
export function inspectCodexConductorNativeMounts(proc: string, digest: string): readonly Location[] | undefined {
  try {
    const table = mountTable(proc);
    const scope = authenticatedCodexConductorNativeScope(table, digest);
    // neither an unauthenticated view nor a substituted executable is comparable
    if (scope === undefined || readlinkSync(join(proc, 'exe')) !== '/runtime/codex') return undefined;
    const executable = statSync(join(proc, 'exe'), { bigint: true });
    const bound = statSync(join(proc, 'root/runtime/codex'), { bigint: true });
    // the native image is a verified distinct staging inode, not the original source inode
    if (!bound.isFile() || bound.dev !== executable.dev || bound.ino !== executable.ino || !table.equals(mountTable(proc))) return undefined;
    return scope;
  } catch { return undefined; }
}
