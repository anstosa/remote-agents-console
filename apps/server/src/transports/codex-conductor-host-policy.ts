import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { codexConductorLaunchPolicyDigest, compileCodexConductorLaunch, type CodexConductorLaunch } from '../adapters/codex-conductor-launch.js';
import { compileCodexConductorPolicySource, type CodexConductorPolicyStorageOverride } from '../adapters/codex-conductor-policy.js';
import type { CodexConductorHostBootstrapBinding } from './codex-conductor-host-bootstrap.js';

const unavailable = 'Conductor host policy unavailable';
const maximumBytes = 1024 * 1024;
const maximumEgress = 8192;
type Policy = ReturnType<typeof compileCodexConductorPolicySource>;
type Descriptor = CodexConductorHostBootstrapBinding['descriptor'];
type FrozenSource = Descriptor['containment']['config'];
type Input = Readonly<{ source: FrozenSource; bytes: string; maximum: number; stamp: string }>;

export type CodexConductorHostPolicyOptions = Readonly<{
  binding: CodexConductorHostBootstrapBinding;
  /** independently check the actual host source lifetime without borrowing a controller or model claim */
  current(): boolean;
}>;
export type CodexConductorHostPolicy = Readonly<{
  policy: Policy;
  launch: CodexConductorLaunch;
  /** retain the actual immutable source generation, never just its initial compilation */
  current(): boolean;
  /** recompile locally with disjoint watch storage after independently checking the original exact host inputs */
  watchPolicy(override: CodexConductorPolicyStorageOverride): Policy | undefined;
}>;

// digest only the exact sealed descriptor or fixed independently compiled bytes
function sha(bytes: string | Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }

// preserve real inode and mutation evidence without disclosing any policy source text
function stamp(value: BigIntStats): string {
  return [value.dev, value.ino, value.uid, value.mode, value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(':');
}

// prove the still-named place or storage identity without making directory contents part of the policy
function directoryCurrent(source: Descriptor['containment']['cwd'], privateSource: boolean): boolean {
  // projects may have ordinary permissions but dedicated role sources must remain owner-only
  const fd = openSync(source.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd, { bigint: true });
    const named = lstatSync(source.path, { bigint: true });
    return actual.isDirectory() && named.isDirectory() && actual.dev === named.dev && actual.ino === named.ino
      && String(actual.dev) === source.device && String(actual.ino) === source.inode && Number(actual.uid) === source.uid
      && named.uid === actual.uid && realpathSync(source.path) === source.path
      && (!privateSource || Number(actual.uid) === process.getuid?.() && (actual.mode & 0o7777n) === 0o700n && named.mode === actual.mode);
  } finally { closeSync(fd); }
}

// compare compiled policy bytes to the exact bounded private host source rather than trusting a serialized sha
function checked(source: FrozenSource, bytes: string, maximum: number): string {
  const expected = Buffer.from(bytes);
  // this check runs only against one independently bound immutable source selector
  if (expected.length > maximum || sha(expected) !== source.sha256 || realpathSync(source.path) !== source.path) throw new Error(unavailable);
  const fd = openSync(source.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd, { bigint: true });
    const seen = stamp(actual);
    // refuse borrowed, linked, mutable or replaced source files before reading actual bytes
    if (!actual.isFile() || actual.nlink !== 1n || Number(actual.uid) !== process.getuid?.()
        || (actual.mode & 0o7777n) !== 0o600n || actual.size !== BigInt(expected.length)
        || String(actual.dev) !== source.device || String(actual.ino) !== source.inode
        || stamp(lstatSync(source.path, { bigint: true })) !== seen) throw new Error(unavailable);
    const observed = Buffer.alloc(expected.length + 1);
    const count = readSync(fd, observed, 0, observed.length, 0);
    // even an identical rewrite after compilation needs a fresh independently admitted file generation
    if (count !== expected.length || !observed.subarray(0, count).equals(expected)
        || stamp(fstatSync(fd, { bigint: true })) !== seen || stamp(lstatSync(source.path, { bigint: true })) !== seen
        || realpathSync(source.path) !== source.path) throw new Error(unavailable);
    return seen;
  } finally { closeSync(fd); }
}

// the host may retrieve compiler provenance only while its independently pinned immutable sources remain current
export function openCodexConductorHostPolicy(options: CodexConductorHostPolicyOptions): CodexConductorHostPolicy | undefined {
  const { binding, current: sourceCurrent } = options;
  // malformed or asynchronous observations never stand in for exact host source liveness
  const current = (): boolean => {
    try {
      const result: unknown = sourceCurrent.call(options);
      // observe an erroneous async rejection without treating it as a later approval
      if (result instanceof Promise) void result.catch(() => undefined);
      return result === true;
    } catch { return false; }
  };
  try {
    const { descriptor } = binding;
    const { roleLaunch, containment, selection } = descriptor;
    const storage = roleLaunch?.policy.scope.namespaceStorage;
    const place = Object.freeze({ ...containment.cwd });
    const home = Object.freeze({ ...containment.homeSource });
    const temp = Object.freeze({ ...containment.tempSource });
    // all local compiler roots must still refer to the actual selected place and main storage
    const directories = (): boolean => directoryCurrent(place, false) && directoryCurrent(home, true) && directoryCurrent(temp, true);
    // reject a changed carrier, different workspace or borrowed main profile before consulting local policy inputs
    if (!current() || roleLaunch === undefined || !Object.isFrozen(binding) || !Object.isFrozen(descriptor) || !Object.isFrozen(roleLaunch)
        || sha(JSON.stringify(descriptor)) !== binding.descriptorSha256 || roleLaunch.policy.scope.cwd !== place.path
        || storage?.roleHomeSource !== home.path || storage.tempDirectorySource !== temp.path
        || roleLaunch.toolMode === 'code-mode-only' && containment.helper === undefined
        || selection.kind === 'start' && (selection.model !== roleLaunch.model || selection.modelProvider !== 'openai') || !directories()) return undefined;
    const policy = compileCodexConductorPolicySource(roleLaunch.policy);
    const launch = compileCodexConductorLaunch({ cwd: place.path, policy, model: {
      model: roleLaunch.model, ...(roleLaunch.effort === null ? {} : { effort: roleLaunch.effort }),
    }, featureInventory: roleLaunch.featureInventory, toolMode: roleLaunch.toolMode, providerOrigins: roleLaunch.providerOrigins });
    // effective named permissions, source masks and mounted read-only rules must all match the selected qualification
    if (launch.source === undefined || launch.source.policy.sha256 !== roleLaunch.policy.sha256
        || !isDeepStrictEqual(launch.hiddenPaths, containment.hiddenPaths) || !isDeepStrictEqual(launch.readOnlyPaths, containment.readOnlyPaths)
        || codexConductorLaunchPolicyDigest(launch) !== descriptor.qualification.policySha256 || !current()) return undefined;
    const watchSource = launch.source.policy;
    // save independent coordinates and a real generation witness for every bounded startup artifact
    const capture = (source: FrozenSource, bytes: string, maximum: number): Input => {
      const named = Object.freeze({ ...source });
      return Object.freeze({ source: named, bytes, maximum, stamp: checked(named, bytes, maximum) });
    };
    const inputs = [
      capture(containment.config, launch.config, maximumBytes),
      capture(containment.requirements, launch.requirements, maximumBytes),
      capture(containment.egress, launch.applicationEgress, maximumEgress),
    ];
    // compare the whole independently read file generation before returning compiler capabilities
    const live = (): boolean => {
      try {
        return current() && directories() && inputs.every(input => checked(input.source, input.bytes, input.maximum) === input.stamp) && directories() && current();
      } catch { return false; }
    };
    // the proof is current only while every exact host source still agrees
    if (!live()) return undefined;
    return Object.freeze({ policy, launch, current: live,
      // watch compilation does not grant authority to start a process or to replace an existing writer
      watchPolicy(override: CodexConductorPolicyStorageOverride) {
        try {
          // do not use a credentialed or changed role policy as a source after drift
          if (!live()) return undefined;
          const watch = compileCodexConductorPolicySource(watchSource, override);
          // a new storage mask must not widen the selected command environment, network or write roots
          return live() && isDeepStrictEqual(watch.commandEnvironment, policy.commandEnvironment)
            && isDeepStrictEqual(watch.nativeProfile.network, policy.nativeProfile.network) && isDeepStrictEqual(watch.writeRoots, policy.writeRoots)
            ? watch : undefined;
        } catch { return undefined; }
      },
    });
  } catch {
    // do not disclose config, environment or projection bytes on any refusal
    return undefined;
  }
}
