import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { snapshotCodexConductorHostSelf, type CodexConductorHostSelf } from './codex-conductor-host-self.js';

const systemSources = Object.freeze(['requirements.toml', 'managed_config.toml', 'config.toml']);
const directoryFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY | constants.O_NONBLOCK;
const unavailable = 'Conductor local system source evidence unavailable';
const schema = 'rac-codex-conductor-local-system-sources/v1';
type Identity = Readonly<{ device: string; inode: string }>;
type Scope = 'actual-host' | 'fixture-only';
type Anchor = Readonly<{ fd: number; path: string; view: string; stamp: readonly string[] }>;

export type CodexConductorHostSourceExpectation = Readonly<{
  /** actual sealed host launch attestation, not a label or a local snapshot granting authority */
  owner: CodexConductorHostSelf;
  /** the root identity independently observed in that host mount namespace */
  root: Identity;
}>;

declare const provenanceBrand: unique symbol;
export type CodexConductorHostSources<S extends Scope = 'actual-host'> = Readonly<{
  [provenanceBrand]: S;
  scope: S;
  digest: string;
  localSystem: 'absent';
  /** native package, cloud and other requirements still need independent admission */
  externalPolicy: 'unresolved';
  current(): boolean;
  close(): void;
}>;
const actualClosures = new WeakSet<object>();

// compare the actual opened identity without lossy numeric conversion
function identity(value: BigIntStats): Identity {
  return { device: String(value.dev), inode: String(value.ino) };
}

// only a kernel enoent is a candidate for absence
function absent(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) {
    // eacces, enotdir and every uncertain status must hold
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return true;
  }
}

// bind the descriptor to its actual mount rather than only its backing inode
function mountId(fd: number): string {
  const info = openSync(`/proc/self/fdinfo/${fd}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(1024);
    const length = readSync(info, bytes, 0, bytes.length, null);
    const mount = /^mnt_id:\s+([1-9]\d{0,19})$/mu.exec(bytes.subarray(0, length).toString('ascii'))?.[1];
    // reject a truncated or unsupported descriptor report
    if (length === bytes.length || mount === undefined) throw new Error(unavailable);
    return mount;
  } finally { closeSync(info); }
}

// keep both structural identity and directory generation for checked absence
function stamp(fd: number): readonly string[] {
  const value = fstatSync(fd, { bigint: true });
  // a borrowed or externally writable path cannot attest admin-layer absence
  if (!value.isDirectory() || (value.mode & 0o022n) !== 0n) throw new Error(unavailable);
  return [value.dev, value.ino, value.mode, value.uid, value.gid, value.nlink, value.mtimeNs, value.ctimeNs, mountId(fd)].map(String);
}

// retain an actual directory descriptor reached through an already pinned parent
function pin(path: string): Anchor {
  const fd = openSync(path, directoryFlags);
  try { return { fd, path, view: `/proc/self/fd/${fd}`, stamp: stamp(fd) }; }
  catch (error) { closeSync(fd); throw error; }
}

// verify both the retained descriptor and a fresh open from the same pinned ancestry
function stillNamed(value: Anchor): boolean {
  const named = pin(value.path);
  try { return isDeepStrictEqual(value.stamp, named.stamp) && isDeepStrictEqual(value.stamp, stamp(value.fd)); }
  finally { closeSync(named.fd); }
}

// inspect only the fixed reviewed source names and never open a possible policy file
function missing(anchors: readonly Anchor[]): boolean {
  const nearest = anchors.at(-1)!;
  // an intermediate absent directory is itself part of the observed generation
  if (anchors.length < 3) return absent(`${nearest.view}/${anchors.length === 1 ? 'etc' : 'codex'}`);
  return systemSources.every(source => absent(`${nearest.view}/${source}`));
}

// refuse foreign or drifted supervisor context even if local files are absent
function ownerCurrent(owner: CodexConductorHostSelf): boolean {
  return isDeepStrictEqual(owner, snapshotCodexConductorHostSelf('/proc'));
}

// close every pinned directory without changing any source or retaining borrowed metadata handles
function unpin(anchors: Anchor[]): void {
  // close children before their descriptor-relative parent paths disappear
  for (const anchor of anchors.splice(0).reverse()) closeSync(anchor.fd);
}

// bind local source observations to this exact process and root generation
function capture<S extends Scope>(root: string, scope: S, expected: CodexConductorHostSourceExpectation): CodexConductorHostSources<S> | undefined {
  const anchors: Anchor[] = [];
  try {
    const owner = snapshotCodexConductorHostSelf('/proc');
    // caller-selected spellings or a different root cannot select substitute sources
    if (realpathSync(root) !== root || !isDeepStrictEqual(owner, expected.owner)) throw new Error(unavailable);
    const base = pin(root);
    anchors.push(base);
    // exact host root evidence is independently supplied by the attested launch
    if (!isDeepStrictEqual(identity(fstatSync(base.fd, { bigint: true })), expected.root)) throw new Error(unavailable);
    // only these two known, no-follow components may add a directory anchor
    for (const part of ['etc', 'codex']) {
      const path = `${anchors.at(-1)!.view}/${part}`;
      // remember exactly which component was absent rather than guessing from a final path lookup
      if (absent(path)) break;
      anchors.push(pin(path));
    }
    // no old closure survives observed source or owner drift
    const observed = (): boolean => ownerCurrent(owner) && realpathSync(root) === root
      && missing(anchors) && anchors.every(stillNamed) && ownerCurrent(owner);
    // any actual system layer is unsupported until there is a verified policy projection for it
    if (!observed()) throw new Error(unavailable);
    const digest = createHash('sha256').update(JSON.stringify([schema, scope, owner, anchors.map(anchor => anchor.stamp), systemSources])).digest('hex');
    let open = true;
    const live = {
      scope, digest, localSystem: 'absent' as const, externalPolicy: 'unresolved' as const,
      // recheck the same live kernel view and permanently withdraw upon any uncertainty
      current(): boolean {
        // a closed or invalidated witness cannot be reactivated
        if (!open) return false;
        try {
          // both no-follow path evidence and unchanged supervisor identity are required
          if (observed()) return true;
        } catch { /* unreadable observations fail closed */ }
        live.close();
        return false;
      },
      // discard the current witness without altering the underlying system sources
      close(): void {
        open = false;
        actualClosures.delete(live);
        unpin(anchors);
      },
    };
    const closure = Object.freeze(live) as CodexConductorHostSources<S>;
    // fixture roots can never mint actual-host provenance
    if (scope === 'actual-host') actualClosures.add(closure);
    return closure;
  } catch {
    unpin(anchors);
    return undefined;
  }
}

/** accept only a live production closure from this module; check current separately at the effect boundary */
export function isCodexConductorHostSources(value: unknown): value is CodexConductorHostSources {
  return typeof value === 'object' && value !== null && actualClosures.has(value);
}

/** attest absence only in the exact sealed host launch's canonical root */
export function captureCodexConductorHostSources(expected: CodexConductorHostSourceExpectation): CodexConductorHostSources | undefined {
  return capture('/', 'actual-host', expected);
}

/** exercise the same fd walk against an explicit fixture root without minting host authority */
export function captureCodexConductorFixtureHostSources(root: string, expected: CodexConductorHostSourceExpectation): CodexConductorHostSources<'fixture-only'> | undefined {
  // tests cannot silently normalize a fixture symlink or substitute the actual root
  if (!isAbsolute(root) || root === '/' || normalize(root) !== root || root.endsWith('/') || Buffer.byteLength(root) > 4096
      || /[\x00-\x1f\x7f\p{Cs}]/u.test(root)) return undefined;
  return capture(root, 'fixture-only', expected);
}
// bind immutable installed code only; dynamic policy bytes get independent source checks
export function codexConductorInstalledPackageDigest(source: Readonly<{ closureSha256: string; nodeFingerprint: string;
  programSha256: string; helperSha256: string }>): string {
  const pins = [source.closureSha256, source.nodeFingerprint, source.programSha256, source.helperSha256];
  // no package commitment can be generated from missing or ambiguous source identities
  if (pins.some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value))) throw new Error('Conductor installed package unavailable');
  return createHash('sha256').update(JSON.stringify(['rac-conductor/target-package-inputs/v1', ...pins])).digest('hex');
}
