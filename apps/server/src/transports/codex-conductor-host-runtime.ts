import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import type { Socket } from 'node:net';
import { basename, isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CodexConductorAcceptedAnswers } from './codex-conductor-accepted-answers.js';
import { codexCompactionColdParent, codexConductorColdPredecessorHolder, verifyCodexConductorColdHandoff } from './codex-conductor-cold-handoff.js';
import { codexConductorActivationSlot, codexConductorAdmissionTerminal, openCodexConductorAdmissionHost, type CodexConductorAdmissionHost, type CodexConductorAdmissionLease,
  type CodexConductorAdmissionScope, type CodexConductorAdmissionSnapshot } from './codex-conductor-admission-head.js';
import type { CodexConductorBirth, CodexConductorNamespaceObservation, CodexConductorPrepared } from './codex-conductor-containment.js';
import { codexConductorCachedReadback } from './codex-conductor-context.js';
import { attestCodexConductorControlPeer, readCodexConductorControlPeer, type CodexConductorControlPeer, type CodexConductorHostSidecarRequest } from './codex-conductor-control-socket.js';
import { readCodexConductorNativeIdle, type CodexConductorNativeIdle, type CodexConductorNativeSettlementSource } from './codex-conductor-holder-control.js';
import type { ActiveCodexConductorHolderRecord, CodexConductorNativeWrite } from './codex-conductor-holder.js';
import { bindCodexConductorHostBootstrapDescriptor, type CodexConductorBootstrapLocationProof, type CodexConductorHostBootstrapAdmission, type CodexConductorHostBootstrapBinding } from './codex-conductor-host-bootstrap.js';
import { captureCodexConductorHostSources, codexConductorInstalledPackageDigest, isCodexConductorHostSources,
  type CodexConductorHostSourceExpectation } from './codex-conductor-host-sources.js';
import { openCodexConductorHostPolicy, type CodexConductorHostPolicy } from './codex-conductor-host-policy.js';
import { codexConductorRuntimeScope, publishCodexConductorRuntimeIdle, readCodexConductorRuntimeActivation, readCodexConductorRuntimeCandidate,
  readCodexConductorRuntimeCompactionBoundary, readCodexConductorRuntimeCredentialGeneration, readCodexConductorRuntimeRetirement,
  selectCodexConductorRuntimeRetirement, verifyCodexConductorRuntimeIntentEpoch,
  verifyCodexConductorRuntimeNativeSnapshot, type CodexConductorRuntimeActivation, type CodexConductorRuntimeCandidate } from './codex-conductor-runtime-receipts.js';
import { openCodexConductorHostSidecars, type CodexConductorHostSidecarHelper, type CodexConductorHostSidecars } from './codex-conductor-host-sidecars.js';
import { openCodexConductorHostHelper, readCodexConductorAbandonedCompaction } from './codex-conductor-host-helper.js';
import type { CodexConductorPermitDirectory } from './codex-conductor-operator-permits.js';

const unavailable = 'Conductor host role admission unavailable';
const identity = /^[A-Za-z0-9_.:-]{1,160}$/u;
const digest = /^[a-f0-9]{64}$/u;
const allocationName = /^[a-f0-9]{32}$/u;
const decimal = /^(?:0|[1-9]\d{0,23})$/u;
const bootId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const system = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/mnt', '/proc', '/role', '/run', '/runtime', '/sbin', '/sys', '/tmp', '/usr'];
const fixed = ['native', 'answers', 'admission', 'intents', 'compaction', 'home', 'temp', 'inputs', 'bootstrap', 'owner', 'sidecars'] as const;
const privateOnly = ['native', 'answers', 'admission', 'intents', 'compaction', 'inputs', 'bootstrap', 'owner', 'sidecars'] as const;
const openDirectory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const fdInfoLimit = 1024;
const taskStatLimit = 4096;
const cachedReads = new Set([codexConductorCachedReadback, 'thread/loaded/list', 'thread/read', 'thread/turns/list']);
const reloadableReads = new Set(['config/read', 'account/read', 'model/list', 'experimentalFeature/list']);
const namedEffects = new Set(['turn/start', 'turn/interrupt', 'thread/compact/start', 'thread/name/set']);

type Pin = Readonly<{ identity: CodexConductorPermitDirectory; fd: number; mount: string }>;
type Layout = Readonly<{ root: Pin; directories: Readonly<Record<typeof fixed[number], Pin>> }>;

// accept only exact canonical spellings, never a symlink or a normalized parent traversal
function canonical(path: unknown): path is string {
  return typeof path === 'string' && path !== '/' && !path.endsWith('/') && isAbsolute(path) && normalize(path) === path
    && Buffer.byteLength(path) <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(path);
}

// compare path component boundaries rather than coincident prefixes
function inside(path: string, root: string): boolean { return path === root || path.startsWith(`${root}/`); }

// no trusted host storage may overlap a model workspace or an exposed source tree
function overlaps(left: string, right: string): boolean { return inside(left, right) || inside(right, left); }

// preserve device and inode identity as canonical decimal text
function coordinates(value: BigIntStats): Readonly<{ device: string; inode: string }> {
  return { device: String(value.dev), inode: String(value.ino) };
}

// detect same-device bind aliases in addition to inode changes
function mountId(fd: number): string {
  const info = openSync(`/proc/self/fdinfo/${fd}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(fdInfoLimit);
    const read = readSync(info, bytes, 0, bytes.length, null);
    const mount = /^mnt_id:[\t ]+([1-9]\d{0,19})$/mu.exec(bytes.subarray(0, read).toString('ascii'))?.[1];
    // an incomplete proc spelling does not prove a mount identity
    if (read === bytes.length || mount === undefined) throw new Error(unavailable);
    return mount;
  } finally { closeSync(info); }
}

// verify exact directory ownership without relying on its role-shaped name
function matchesDirectory(entry: BigIntStats, expected: CodexConductorPermitDirectory): boolean {
  return entry.isDirectory() && (entry.mode & 0o7777n) === 0o700n && Number(entry.uid) === expected.uid
    && String(entry.dev) === expected.device && String(entry.ino) === expected.inode;
}

// retain only an actual name and opening of the dedicated private allocation or fixed child directory
function openPin(path: string, relative: string, expected?: CodexConductorPermitDirectory): Pin {
  const fd = openSync(relative, openDirectory);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const found = Object.freeze({ path, ...coordinates(opened), uid: Number(opened.uid) });
    // both views need the same independently pinned uid, mode and backing inode
    if (realpathSync(path) !== path || !matchesDirectory(opened, found) || !matchesDirectory(lstatSync(path, { bigint: true }), found)
        || found.uid !== process.getuid?.() || expected !== undefined && !isDeepStrictEqual(found, expected)) throw new Error(unavailable);
    return { fd, identity: found, mount: mountId(fd) };
  } catch (error) { closeSync(fd); throw error; }
}

// a named replacement or remounted old inode invalidates the retained source boundary
function stillPinned(pin: Pin): boolean {
  const fresh = openPin(pin.identity.path, pin.identity.path, pin.identity);
  try { return fresh.mount === pin.mount && mountId(pin.fd) === pin.mount && matchesDirectory(fstatSync(pin.fd, { bigint: true }), pin.identity); }
  finally { closeSync(fresh.fd); }
}

// require the exact private leaf and reject same-inode mount aliases
function checkTransitionSource(inputs: Pin, file: CodexConductorHostBootstrapBinding['descriptor']['containment']['sandboxTransition']): void {
  // ordinary metadata, starts and same-policy resumes carry no transition
  if (file === undefined) return;
  const leaf = 'sandbox-transition';
  // no caller-selected filename can enter the runtime capability path
  if (file.path !== join(inputs.identity.path, leaf)) throw new Error(unavailable);
  const fd = openSync(`/proc/self/fd/${inputs.fd}/${leaf}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(file.path, { bigint: true });
    // require the same named private inode on the original input mount
    if (realpathSync(file.path) !== file.path || mountId(fd) !== inputs.mount || !opened.isFile() || !named.isFile()
      || String(opened.dev) !== file.device || String(opened.ino) !== file.inode || named.dev !== opened.dev || named.ino !== opened.ino
      || Number(opened.uid) !== inputs.identity.uid || opened.uid !== named.uid || (opened.mode & 0o7777n) !== 0o600n
      || opened.mode !== named.mode || opened.nlink !== 1n || named.nlink !== 1n || opened.size < 1n || opened.size > 131072n
      || opened.size !== named.size || opened.mtimeNs !== named.mtimeNs || opened.ctimeNs !== named.ctimeNs) throw new Error(unavailable);
  } finally { closeSync(fd); }
}

// protect the complete fixed host allocation before the native bootstrap can keep a writer
function layoutPins(allocation: CodexConductorPermitDirectory, binding: CodexConductorHostBootstrapBinding): Layout {
  const { descriptor } = binding;
  const native = descriptor.containment;
  const path = allocation.path;
  // only the exact dedicated allocation may contain native state, receipts and runtime sources
  if (!canonical(path) || !allocationName.test(basename(path)) || !decimal.test(allocation.device) || !decimal.test(allocation.inode)
      || allocation.uid !== process.getuid?.() || system.some(root => root !== '/tmp' && overlaps(root, path)) || overlaps(native.cwd.path, path)
      || native.readOnlyPaths.some(root => overlaps(root, path)) || native.credentialDirectory !== undefined && overlaps(native.credentialDirectory.path, path)
      || descriptor.holderDirectory.path !== join(path, 'native') || descriptor.permitDirectory.path !== join(path, 'answers')
      || native.homeSource.path !== join(path, 'home') || native.tempSource.path !== join(path, 'temp')
      || ![native.config, native.requirements, native.egress].every(file => inside(file.path, join(path, 'inputs')) && file.path !== join(path, 'inputs'))) throw new Error(unavailable);
  const root = openPin(path, path, allocation);
  const directories = {} as Record<typeof fixed[number], Pin>;
  try {
    const known = new Set([`${root.identity.device}:${root.identity.inode}`]);
    // retain each child relative to the pinned root rather than following a mutable parent spelling
    for (const name of fixed) {
      const expected = name === 'native' ? descriptor.holderDirectory : name === 'answers' ? descriptor.permitDirectory
        : name === 'home' ? native.homeSource : name === 'temp' ? native.tempSource : undefined;
      const pinned = openPin(join(path, name), `/proc/self/fd/${root.fd}/${name}`, expected);
      directories[name] = pinned;
      const coordinate = `${pinned.identity.device}:${pinned.identity.inode}`;
      // a nested mount or another name for the same inode is not an isolated control location
      if (known.has(coordinate) || root.mount !== pinned.mount) throw new Error(unavailable);
      known.add(coordinate);
    }
    checkTransitionSource(directories.inputs, native.sandboxTransition);
    return Object.freeze({ root, directories: Object.freeze(directories) });
  } catch (error) {
    // close only descriptors actually created by this incomplete open
    for (const pin of Object.values(directories)) closeSync(pin.fd);
    closeSync(root.fd);
    throw error;
  }
}

// inspect bounded process metadata, never a candidate's environment or credentials
function birthCurrent(expected: CodexConductorBirth, parent?: number): boolean {
  // validate the fixed proc task selector before any read
  if (!Number.isSafeInteger(expected.pid) || expected.pid < 2 || expected.pid > 0x7fff_ffff
      || !decimal.test(expected.startTime) || !bootId.test(expected.bootId)) return false;
  let fd: number | undefined;
  try {
    fd = openSync(`/proc/${expected.pid}/stat`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.alloc(taskStatLimit);
    const size = readSync(fd, bytes, 0, bytes.length, null);
    const raw = bytes.subarray(0, size).toString('utf8');
    const pivot = raw.lastIndexOf(')');
    const fields = raw.slice(pivot + 2).split(' ');
    return size > 0 && size < bytes.length && pivot > 0 && raw.slice(0, raw.indexOf(' ')) === String(expected.pid)
      && /^[RSDTtWKPI]$/u.test(fields[0] ?? '') && fields[19] === expected.startTime
      && (parent === undefined || fields[1] === String(parent))
      && readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() === expected.bootId;
  } catch { return false; }
  finally {
    // close only a successfully opened proc descriptor
    if (fd !== undefined) closeSync(fd);
  }
}

// inspect only exact host-private paths under the actual native mount view
function hidePrivate(view: CodexConductorNamespaceObservation, paths: readonly Pin[]): boolean {
  // the namespace root must be the observed live task, not a reused pid or replacement mount
  if (!birthCurrent(view.birth)) return false;
  const rootPath = `/proc/${view.birth.pid}/root`;
  try {
    const root = statSync(rootPath, { bigint: true });
    // the actual root must retain the observed inode
    if (!isDeepStrictEqual(coordinates(root), view.root)) return false;
    // positively rule out every fixed private location at its canonical guest spelling
    for (const pin of paths) {
      try {
        lstatSync(`${rootPath}${pin.identity.path}`, { bigint: true });
        // even a different inode or a symlink at this spelling is unexpected
        return false;
      } catch (error) {
        // permissions or a truncated proc view do not prove absence
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
    }
    return birthCurrent(view.birth) && isDeepStrictEqual(coordinates(statSync(rootPath, { bigint: true })), view.root);
  } catch { return false; }
}

const namespaceNames = ['pid', 'net', 'user', 'mnt'] as const;
const mountInfoLimit = 256 * 1024;

export type CodexConductorHostRuntimeOptions = Readonly<{
  binding: CodexConductorHostBootstrapBinding;
  allocation: CodexConductorPermitDirectory;
  hostLaunch: CodexConductorHostSourceExpectation;
  /** immutable code evidence from the sealed starter rather than the received descriptor */
  packageSource: Readonly<{ closureSha256: string; nodeFingerprint: string }>;
  /** taken from the fixed bootstrap listener's actual kernel peer */
  caller: CodexConductorBirth;
  /** immutable actual rac image and namespaces independently checked by the fixed supervisor */
  callerSource: CodexConductorHostSourceExpectation['owner'];
  instanceId: string;
  controllerKey: Buffer;
  answerKey: Buffer;
  /** optional trusted owning helper actor; never constructed from the bootstrap descriptor */
  helper?: CodexConductorHostSidecarHelper;
}>;

export type CodexConductorHostRuntime = Readonly<{
  admission: CodexConductorHostBootstrapAdmission;
  policy?: CodexConductorHostPolicy;
  proveLocation(binding: CodexConductorHostBootstrapBinding, directory: CodexConductorPermitDirectory): CodexConductorBootstrapLocationProof | undefined;
  retirementRequest(idle?: CodexConductorNativeIdle): Readonly<{ nonce: string }> | undefined;
  stopSidecars(): Promise<boolean>;
  close(): void;
}>;

// prove a nominated replacement's actual kernel birth, namespaces and executable selectors
function candidateCurrent(candidate: CodexConductorRuntimeCandidate): boolean {
  // independent current proc state is mandatory before a reciprocal socket check
  if (!birthCurrent(candidate.rac)) return false;
  try {
    const task = `/proc/${candidate.rac.pid}`;
    const executable = statSync(`${task}/exe`, { bigint: true });
    return executable.isFile() && isDeepStrictEqual(coordinates(executable), candidate.executable)
      && namespaceNames.every(name => readlinkSync(`${task}/ns/${name}`) === candidate.namespaces[name])
      && birthCurrent(candidate.rac);
  } catch { return false; }
}

// compare mounted source and namespace topology to the retained preparation
function nativeView(prepared: CodexConductorPrepared, view: CodexConductorNamespaceObservation,
  host: CodexConductorHostSourceExpectation, paths: readonly Pin[]): boolean {
  // no projected control location may appear through the actual native proc root
  if (view.parentPid !== prepared.monitor.pid || view.namespacePid !== 1 || prepared.network !== 'host-managed-provider'
      || !digest.test(view.mountsSha256) || !isDeepStrictEqual(view.birth, prepared.init.birth)
      || !isDeepStrictEqual(prepared.init.root, view.root) || !isDeepStrictEqual(view.namespaces, prepared.init.namespaces)
      || view.mountsSha256 !== prepared.init.mountsSha256 || isDeepStrictEqual(view.root, host.root)
      || !birthCurrent(prepared.monitor) || !birthCurrent(view.birth, prepared.monitor.pid) || !hidePrivate(view, paths)) return false;
  let fd: number | undefined;
  try {
    const task = `/proc/${view.birth.pid}`;
    // require the deliberately shared networking namespace and separately unshared policy domains
    const same = namespaceNames.every(name => readlinkSync(`${task}/ns/${name}`) === view.namespaces[name]
      && (view.namespaces[name] === host.owner.namespaces[name]) === (name === 'net'));
    // namespace labels alone do not prove the bounded mount generation
    if (!same) return false;
    fd = openSync(`${task}/mountinfo`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.alloc(mountInfoLimit);
    let offset = 0;
    // read until actual proc eof because a short seq-file read is not necessarily complete
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      // a bounded complete read must match the prepared mount generation
      if (count === 0) return offsetsMatch();
      offset += count;
    }
    return false;

    // check the complete bounded mount evidence and the still-current birth
    function offsetsMatch(): boolean {
      return offset > 0 && createHash('sha256').update(bytes.subarray(0, offset)).digest('hex') === view.mountsSha256
        && birthCurrent(view.birth, prepared.monitor.pid);
    }
  } catch { return false; }
  finally {
    // close only a descriptor opened by this observation
    if (fd !== undefined) closeSync(fd);
  }
}

// require the actual host-selected executable and projected config generations
function preparedInputs(prepared: CodexConductorPrepared, binding: CodexConductorHostBootstrapBinding,
  packageSource: CodexConductorHostRuntimeOptions['packageSource']): boolean {
  const d = binding.descriptor.containment;
  return prepared.schema === 'rac-codex-conductor-prepared/v1' && prepared.network === d.network
    && prepared.programSha256 === d.program.sha256 && prepared.helperSha256 === d.helper?.sha256
    && prepared.helperSha256 !== undefined && installedPackageMatches(binding, packageSource, prepared.programSha256, prepared.helperSha256)
    && prepared.configSha256 === d.config.sha256 && prepared.requirementsSha256 === d.requirements.sha256
    && prepared.egressSha256 === d.egress.sha256 && prepared.certificateAuthoritySha256 === d.certificateAuthority?.sha256
    && prepared.modelCatalogSha256 === d.modelCatalog?.sha256 && prepared.sandboxTransitionSha256 === d.sandboxTransition?.sha256;
}

// compare an immutable package commitment independently of projected policy files
function installedPackageMatches(binding: CodexConductorHostBootstrapBinding, source: CodexConductorHostRuntimeOptions['packageSource'],
  programSha256: string, helperSha256: string): boolean {
  return codexConductorInstalledPackageDigest({ ...source, programSha256, helperSha256 })
    === binding.descriptor.qualification.externalPolicySources?.packagedPolicySha256;
}

// compare the head projection to the exact active host holder
function ownsHead(head: CodexConductorAdmissionSnapshot, holder: ActiveCodexConductorHolderRecord): boolean {
  return head.holder !== null && isDeepStrictEqual(head.holder, {
    owner: holder.owner, native: holder.active.birth,
    endpoint: { device: holder.socket.dev, inode: holder.socket.ino }, mountsSha256: holder.active.mountsSha256,
  });
}

// create the concrete held host authority from the sealed launch and parent-initialized head
export function openCodexConductorHostRuntime(options: CodexConductorHostRuntimeOptions): CodexConductorHostRuntime | undefined {
  const { binding, allocation, hostLaunch, caller, callerSource, instanceId } = options;
  const { descriptor } = binding;
  // private test networking never becomes production host admission
  if (descriptor.containment.network !== 'host-managed-provider' || !identity.test(instanceId) || !digest.test(binding.descriptorSha256)
      || !Buffer.isBuffer(options.controllerKey) || options.controllerKey.length !== 32
      || !Buffer.isBuffer(options.answerKey) || options.answerKey.length !== 32 || options.controllerKey.equals(options.answerKey)
      || hostLaunch.owner.hostPid === caller.pid || hostLaunch.owner.bootId !== caller.bootId || !birthCurrent(caller)
      || callerSource.hostPid !== caller.pid || callerSource.startTime !== caller.startTime || callerSource.bootId !== caller.bootId) return undefined;
  const controllerKey = Buffer.from(options.controllerKey);
  const answerKey = Buffer.from(options.answerKey);
  const owner = Object.freeze({ pid: hostLaunch.owner.hostPid, startTime: hostLaunch.owner.startTime, bootId: hostLaunch.owner.bootId });
  let layout: Layout | undefined;
  let sources: ReturnType<typeof captureCodexConductorHostSources>;
  let view: CodexConductorAdmissionHost | undefined;
  let head: CodexConductorAdmissionHost | undefined;
  let nativeSource: CodexConductorNativeSettlementSource | undefined;
  let idleRevision: number | undefined;
  let answers: CodexConductorAcceptedAnswers | undefined;
  let sidecars: CodexConductorHostSidecars | undefined;
  let staged: CodexConductorPrepared | undefined;
  let coldStage: Awaited<ReturnType<typeof verifyCodexConductorColdHandoff>>;
  let journals: Readonly<{ epoch: number; intent: string; revision: number; answers: string }> | undefined;
  let released = false;
  let closed = false;

  // release only this factory's retained local observations and copies of fd-delivered keys
  const close = (): void => {
    // cleanup may run from both bootstrap refusal and terminal ownership completion
    if (closed) return;
    closed = true;
    head?.close();
    view?.close();
    sources?.close();
    answers?.close();
    sidecars?.close();
    controllerKey.fill(0);
    answerKey.fill(0);
    // no effect proof may reuse these pinned host-only allocation descriptors
    if (layout !== undefined) {
      // preserve all bytes while closing each owned descriptor
      for (const pin of [layout.root, ...Object.values(layout.directories)]) closeSync(pin.fd);
    }
  };
  try {
    // the carrier's descriptor digest is a selector until the actual frozen bytes reproduce it
    if (bindCodexConductorHostBootstrapDescriptor(descriptor).descriptorSha256 !== binding.descriptorSha256) throw new Error(unavailable);
    // reject a mismatched installation before staging even a paused native process
    const packageSource = Object.freeze({ ...options.packageSource });
    const { program, helper: packageHelper } = descriptor.containment;
    if (packageHelper === undefined || !installedPackageMatches(binding, packageSource, program.sha256, packageHelper.sha256)) throw new Error(unavailable);
    const pins = layoutPins(allocation, binding);
    layout = pins;
    sources = captureCodexConductorHostSources(hostLaunch);
    // local system evidence must come from the actual sealed owner and pinned real root
    if (!isCodexConductorHostSources(sources) || !sources.current()) throw new Error(unavailable);
    const scope = codexConductorRuntimeScope(binding, instanceId);
    const cold = descriptor.selection.kind === 'resume' ? descriptor.selection.handoff : undefined;
    // productive cold boot requires a sealed private copy from a different physical generation
    if (descriptor.selection.kind === 'resume' && (cold === undefined || cold.threadId !== descriptor.selection.threadId
        || cold.predecessor.holderId === scope.holderId || cold.predecessor.generation === scope.generation
        || cold.predecessor.allocationId === basename(allocation.path) || descriptor.roleLaunch?.effort == null)) throw new Error(unavailable);
    const headOptions = Object.freeze({ directory: pins.directories.admission.identity, scope, key: controllerKey, rac: caller, hostProc: '/proc' });
    const ownerDirectory = pins.directories.owner.identity;
    const privatePaths = [pins.root, ...privateOnly.map(name => pins.directories[name])];
    view = openCodexConductorAdmissionHost(headOptions);

    // every prewrite and peer disclosure depends on the unchanged actual owner and fixed mount sources
    const physicalSourcesCurrent = (): boolean => {
      try {
        // stop before any new authority when the allocation mount proof changed
        if (closed || sources?.current() !== true || !stillPinned(pins.root) || !fixed.every(name => stillPinned(pins.directories[name]))) return false;
        checkTransitionSource(pins.directories.inputs, descriptor.containment.sandboxTransition);
        return true;
      }
      catch { return false; }
    };
    const policy = descriptor.roleLaunch === undefined ? undefined : openCodexConductorHostPolicy({ binding, current: physicalSourcesCurrent });
    // a present but unprovable compiler projection cannot be ignored as an older metadata-only fixture
    if (descriptor.roleLaunch !== undefined && policy === undefined) throw new Error(unavailable);
    const sourcesCurrent = (): boolean => physicalSourcesCurrent() && (policy === undefined || policy.current());
    const expectedMain = descriptor.roleLaunch?.expected;
    const helper = options.helper ?? (policy === undefined || expectedMain === undefined ? undefined : openCodexConductorHostHelper({
      store: { directory: pins.directories.sidecars.identity, scope, key: controllerKey }, owner: ownerDirectory,
      compaction: pins.directories.compaction.identity, binding, policy, expectedMain, current: sourcesCurrent
    }));
    // an independently described helper cannot silently disappear from the productive role
    if (expectedMain !== undefined && helper === undefined) throw new Error(unavailable);
    sidecars = openCodexConductorHostSidecars({ directory: pins.directories.sidecars.identity, scope, key: controllerKey, policy,
      program: descriptor.containment.program, current: sourcesCurrent, ...(helper === undefined ? {} : { helper }),
      // only an originally sealed cold descriptor may name a predecessor anchor
      ...(descriptor.selection.kind === 'resume' ? { coldWatchAnchor: descriptor.selection.handoff?.predecessor.generation } : {}) });
    // never silently drop a protected actor store when the current verified layout is unavailable
    if (sidecars === undefined) throw new Error(unavailable);
    const actors = sidecars;

    // only the verified parent publication grants permission to stage this newly allocated holder
    const bootHead = (): boolean => {
      const found = (head ?? view)?.inspect();
      return found?.ok === true && found.head.phase === 'boot-selection' && found.head.controller === 'detached'
        && found.head.revision === 1 && found.head.holder === null && found.head.lease === null && found.head.selected === null
        && found.head.grants.length === 0 && isDeepStrictEqual(found.head.scope, scope) && isDeepStrictEqual(found.head.rac, caller)
        && birthCurrent(caller) && sourcesCurrent();
    };

    // recheck physical holder and host policy without reentering the head while it is held
    const holderCurrent = (holder: ActiveCodexConductorHolderRecord): boolean => released && staged !== undefined && sourcesCurrent()
      && holder.phase === 'active' && holder.holderId === scope.holderId && holder.generation === scope.generation
      && holder.selectionSha256 === scope.selectionSha256 && holder.catalogSha256 === scope.catalogSha256
      && isDeepStrictEqual(holder.owner, owner) && isDeepStrictEqual(holder.prepared, staged)
      && holder.stateDirectory.dev === pins.directories.native.identity.device && holder.stateDirectory.ino === pins.directories.native.identity.inode
      && nativeView(staged, holder.active, hostLaunch, privatePaths);

    // verify only actual credential inode generation and never read token bytes
    const currentCredentialGeneration = (): string | undefined => descriptor.containment.credentialDirectory === undefined
      ? undefined : readCodexConductorRuntimeCredentialGeneration({ directory: descriptor.containment.credentialDirectory, key: controllerKey, scope });

    // prove the authenticated parent receipt against the actual physical head and lease
    const activationReceipt = (snapshot: CodexConductorAdmissionSnapshot, lease: CodexConductorAdmissionLease) => {
      return readCodexConductorRuntimeActivation({ directory: ownerDirectory, key: controllerKey, scope, rac: snapshot.rac,
        holder: snapshot.holder, lease, headRevision: snapshot.revision, slot: codexConductorActivationSlot(snapshot) });
    };

    // check a fresh committed epoch against the actual intent and accepted-answer journals once
    const journalCut = (receipt: CodexConductorRuntimeActivation): boolean => {
      const selected = { epoch: receipt.lease.epoch, intent: receipt.intentEpochDigest, revision: receipt.intentRevision, answers: receipt.answerCutDigest };
      // later normal dispatch mutates the same durable journal, not its admitted cut
      if (isDeepStrictEqual(journals, selected)) return true;
      // every successor epoch needs fresh independently observed journals
      if (journals !== undefined && journals.epoch >= selected.epoch
          || !verifyCodexConductorRuntimeIntentEpoch({ directory: pins.directories.intents.identity, key: controllerKey, scope, activation: receipt })) return false;
      const cut = answers?.reconcileCut(receipt.lease.epoch, receipt.lease.cut, sourcesCurrent);
      // unavailable or unresolved answer evidence cannot be normalized to an empty cut
      if (cut === undefined || cut.unsettled !== 0 || cut.digest !== receipt.answerCutDigest || !sourcesCurrent()) return false;
      journals = Object.freeze(selected);
      return true;
    };

    // reconcile an advancing observer cut without a second operation inside the admission head lock
    const reconcile = (snapshot: CodexConductorAdmissionSnapshot, lease: CodexConductorAdmissionLease): boolean => {
      // fresh boot admits only head and control vetted boot metadata and exact retained cold restoration
      if (snapshot.phase === 'boot-selection') return lease.cut === 0 && snapshot.selected === null && snapshot.grants.length === 0
        && isDeepStrictEqual(snapshot.rac, caller) && sourcesCurrent();
      const receipt = activationReceipt(snapshot, lease);
      const boot = snapshot.controller === 'active' && snapshot.activeAnchor === null ? snapshot.bootProposal : null;
      // only the original locked selection transition can advance the genesis proposal revision
      const publicationRevision = boot === null ? snapshot.revision : boot.headRevision;
      // attached role writes still need actual external native policy evidence, not source absence
      if (policy === undefined || !policy.current() || snapshot.phase !== 'effects-released' || receipt === undefined || receipt.headRevision !== publicationRevision
          || snapshot.selected === null || (receipt.originSelectionReceiptSha256 ?? receipt.selectionReceiptSha256) !== snapshot.selected.receiptSha256
          || (boot === null ? snapshot.controller !== 'observer' || receipt.originSelectionReceiptSha256 === null
            : receipt.originSelectionReceiptSha256 !== null || snapshot.revision !== boot.headRevision + 1
              || !isDeepStrictEqual(boot.lease, lease) || !isDeepStrictEqual(boot.rac, snapshot.rac))
          || receipt.nativeSnapshot.credentialGenerationSha256 !== currentCredentialGeneration()
          || !verifyCodexConductorRuntimeNativeSnapshot(receipt.nativeSnapshot, { binding, scope, threadId: snapshot.selected.threadId })
          || receipt.compactionBaselineDigest === null) return false;
      const boundary = readCodexConductorRuntimeCompactionBoundary({ directory: pins.directories.compaction.identity, key: controllerKey,
        scope, threadId: snapshot.selected.threadId });
      if (boundary?.digest !== receipt.compactionBaselineDigest) return false;
      const prior = snapshot.activeAnchor;
      // independently attest a reconnect journal delta before allowing any native effects
      if (boot === null && prior !== null) {
        const previous = readCodexConductorRuntimeActivation({ directory: ownerDirectory, key: controllerKey, scope, holder: snapshot.holder,
          rac: prior.rac, lease: prior.lease, headRevision: snapshot.revision, slot: prior.slot });
        if (previous?.compactionBaselineDigest == null) return false;
        if (previous.compactionBaselineDigest !== boundary.digest) {
          const abandoned = snapshot.sidecarGrants.length === 0 ? readCodexConductorAbandonedCompaction({
            store: { directory: pins.directories.sidecars.identity, key: controllerKey, scope }, compaction: pins.directories.compaction.identity,
            threadId: snapshot.selected.threadId, priorEpoch: prior.lease.epoch, baselineSha256: previous.compactionBaselineDigest,
          }) : undefined;
          if (abandoned?.recovery.inactiveSha256 !== boundary.digest) return false;
        }
      }
      // the genesis cold release needs the real rebind and the exact physically spent restore grant
      if (boot !== null && cold !== undefined) {
        const baseline = boundary.document.cold;
        const previous = coldStage?.document;
        const grant = snapshot.grants.find(row => row.status === 'spent' && row.refresh !== null)?.refresh;
        if (baseline == null || previous === undefined || grant == null || boundary.document.revision !== previous.revision + 1
            || !isDeepStrictEqual(boundary.document.retained, previous.retained) || !isDeepStrictEqual(boundary.document.retired, previous.retired)
            || baseline.selectionDigest !== receipt.selectionReceiptSha256 || baseline.retirementDigest !== cold.predecessor.retirementSha256
            || !isDeepStrictEqual(baseline.previous, codexCompactionColdParent(previous, codexConductorColdPredecessorHolder(cold)))
            || baseline.retained === null && (baseline.sourceJournalSha256 !== cold.journal.sha256
              || baseline.priorActivationSha256 !== cold.predecessor.activationSha256)
            || baseline.applied.holder.holderId !== scope.holderId || baseline.applied.holder.generation !== scope.generation
            || baseline.applied.holder.controllerEpoch !== lease.epoch || baseline.applied.threadId !== snapshot.selected.threadId
            || baseline.applied.generation !== cold.restoreGeneration || baseline.applied.historicalDigest !== cold.checkpointSha256
            || grant.generation !== baseline.applied.generation || grant.checkpointSha256 !== baseline.applied.historicalDigest
            || grant.requestId !== baseline.applied.nativeRequestId || grant.windowId !== baseline.applied.windowId) return false;
      }
      return journalCut(receipt);
    };

    // maintain the exact previously admitted role policy and activation receipt under either effect lane
    const roleCurrent = (snapshot: CodexConductorAdmissionSnapshot): boolean => {
      const lease = snapshot.lease;
      // boot and undecided leases do not confer model or sidecar effects
      if (lease === null || snapshot.phase !== 'effects-released' || snapshot.controller !== 'active' || snapshot.selected === null
          || snapshot.activeAnchor === null || !isDeepStrictEqual(snapshot.activeAnchor.lease, lease)
          || !isDeepStrictEqual(snapshot.activeAnchor.rac, snapshot.rac)
          || policy === undefined || !policy.current()) return false;
      // the receipt reader permits a same-active-lease readback at the current revision
      const receipt = activationReceipt(snapshot, lease);
      return receipt !== undefined
        && (receipt.originSelectionReceiptSha256 ?? receipt.selectionReceiptSha256) === snapshot.selected.receiptSha256
        && receipt.nativeSnapshot.credentialGenerationSha256 === currentCredentialGeneration()
        && (scope.selection.method !== 'thread/resume' || receipt.compactionBaselineDigest !== null)
        && verifyCodexConductorRuntimeNativeSnapshot(receipt.nativeSnapshot, { binding, scope, threadId: snapshot.selected.threadId })
        && journalCut(receipt);
    };

    // allow holder staging only after actual signed initial parent metadata exists
    if (!bootHead()) throw new Error(unavailable);
    const admission: CodexConductorHostBootstrapAdmission = {
      // bind the actually verified mounted binaries before the release byte
      async prepared(actualBinding, prepared) {
        if (staged !== undefined || head === undefined || !isDeepStrictEqual(actualBinding, binding) || !bootHead()
            || !preparedInputs(prepared, binding, packageSource) || !nativeView(prepared, prepared.init, hostLaunch, privatePaths)) return false;
        // verify real copied bytes and inode generations with native still blocked on its physical gate
        if (cold !== undefined) {
          const role = descriptor.roleLaunch!;
          coldStage = await verifyCodexConductorColdHandoff({ roots: { home: pins.directories.home.identity, compaction: pins.directories.compaction.identity },
            handoff: cold, threadId: cold.threadId, cwd: descriptor.containment.cwd.path, model: role.model, effort: role.effort!,
            ownerAgentId: scope.ownerAgentId, placeId: scope.placeId, accountDigest: scope.accountDigest, preparedMount: true, current: bootHead });
          if (coldStage === undefined || !coldStage.current() || !nativeView(prepared, prepared.init, hostLaunch, privatePaths)) return false;
        }
        const { instanceId: _instanceId, ...answerScope } = descriptor.scope;
        answers = new CodexConductorAcceptedAnswers(pins.directories.answers.identity, answerKey, { ...answerScope, native: prepared.init.birth });
        answerKey.fill(0);
        staged = structuredClone(prepared);
        return true;
      },
      // no second release or arbitrary prepared replacement can reach native
      release(actualBinding, prepared) {
        if (released || staged === undefined || head === undefined || !isDeepStrictEqual(binding, actualBinding)
            || !isDeepStrictEqual(staged, prepared) || !bootHead() || cold !== undefined && coldStage?.current() !== true
            || !nativeView(prepared, prepared.init, hostLaunch, privatePaths)) return false;
        released = true;
        return true;
      },
      // an exact physical observation alone grants neither a controller nor a native writer
      observation(holder, lease) { return holderCurrent(holder) && (lease === undefined || head?.controllerCurrent(holder, lease) === true); },
      // never enable the legacy boolean activation path
      activation() { return false; },
      async controllerPeer(socket: Socket, holder, signal) {
        const observed = head?.inspect();
        // a foreign owner, a closed socket or a stale head cannot get a fresh challenge
        if (!holderCurrent(holder) || signal.aborted || observed?.ok !== true || observed.head.controller !== 'detached') return undefined;
        const snapshot = observed.head;
        // boot admits its actual launching caller only, replacement needs a previously selected physical holder
        if (snapshot.phase !== 'boot-selection' && (snapshot.phase !== 'effects-released' || snapshot.selected === null || !ownsHead(snapshot, holder))) return undefined;
        const transfer = snapshot.phase === 'effects-released' && !birthCurrent(snapshot.rac);
        const candidate = transfer ? readCodexConductorRuntimeCandidate({ directory: ownerDirectory, key: controllerKey, scope }) : undefined;
        const expected = transfer ? candidate?.rac : snapshot.rac;
        // the receipt nominates a candidate only, accepted socket and the head prove real birth and old death
        if (expected === undefined || !birthCurrent(expected) || candidate !== undefined && !candidateCurrent(candidate)) return undefined;
        const token = await attestCodexConductorControlPeer(socket, expected, signal, transfer ? undefined : callerSource);
        return token !== undefined && !signal.aborted && holderCurrent(holder) && (candidate === undefined || candidateCurrent(candidate)
          && isDeepStrictEqual(candidate, readCodexConductorRuntimeCandidate({ directory: ownerDirectory, key: controllerKey, scope })))
          && isDeepStrictEqual(readCodexConductorControlPeer(token, socket), expected) ? token : undefined;
      },
      controllerAdmission: Object.freeze({
        // only opaque actual local control and kernel sources can change the head
        observe: (holder, peer, proof) => holderCurrent(holder) && head?.observeController(holder, peer, proof) === true,
        // a reconciled cut is verified within the durable host promotion transaction
        activate: (holder, peer, proof) => holderCurrent(holder) && head?.activateController(holder, peer, proof) === true,
        // the independently selected boot thread needs a positive productive acknowledgement
        confirmEffects: (holder, peer, proof) => holderCurrent(holder) && head?.confirmEffects(holder, peer, proof) === true,
        // fencing an already bound old socket does not require requalifying its model view
        detach: (holder, peer, proof) => head?.detachController(holder, peer, proof) === true,
      }),
      // register only once before native staging and replace the read-only bootstrap handle
      settlementSource(source: CodexConductorNativeSettlementSource) {
        if (head !== undefined || staged !== undefined || !bootHead()) throw new Error(unavailable);
        head = openCodexConductorAdmissionHost(headOptions, source, {
          // check the physical holder without rereading untrusted replacement candidate state
          current: (candidateScope, holder, rac) => isDeepStrictEqual(candidateScope, scope) && birthCurrent(rac) && holderCurrent(holder),
          reconciled: reconcile,
        }, actors.source);
        nativeSource = source;
        view?.close();
        view = undefined;
        return undefined;
      },
      // spend the exact durable grant while retaining the head lock through native enqueue
      nativeWrite(request: CodexConductorNativeWrite, enqueue) {
        const before = head?.inspect();
        // the real owning control must supply its active lease or an opaque observer read proof
        if (head === undefined || before?.ok !== true || !holderCurrent(request.holder) || !ownsHead(before.head, request.holder)
            || before.head.lease === null || before.head.lease.epoch !== request.lease.epoch) return false;
        const snapshot = before.head;
        const lease = before.head.lease;
        // only attached observers may perform the limited head and control vetted metadata reads
        const observer = snapshot.controller === 'observer' && request.observerRead !== undefined;
        // terminal or held phases never enter an effect transaction
        if (snapshot.phase !== 'boot-selection' && snapshot.phase !== 'effects-released') return false;
        const hot = snapshot.phase === 'effects-released';
        // no named role effect may borrow a boot snapshot even if the parent advances the head concurrently
        if (!hot && request.method !== undefined && namedEffects.has(request.method)) return false;
        // the cold boot reply must name the staged generation and checkpoint approved before launch
        const coldGrant = !hot && request.method === undefined ? snapshot.grants.find(row => row.id === request.id)?.refresh : undefined;
        if (coldGrant != null && (cold === undefined || coldGrant.generation !== cold.restoreGeneration
            || coldGrant.checkpointSha256 !== cold.checkpointSha256 || coldGrant.threadId !== cold.threadId)) return false;
        // loaded-thread metadata may establish a readback under an expired credentials generation
        const cached = request.method !== undefined && cachedReads.has(request.method);
        // old reload-capable rpc methods are not the independently qualified cached readback path
        if (request.method !== undefined && reloadableReads.has(request.method)) return false;
        const requireActivation = hot && !observer && !cached;
        // unavailable or ambiguous external native policy never becomes a positive selected effect
        if (requireActivation && !roleCurrent(snapshot)) return false;
        return head.withNativeWrite(request, lease.cut, () => {
          // recheck the receipt inside the same physical write transaction after the durable spend
          if (requireActivation && !roleCurrent(snapshot)) throw new Error(unavailable);
          const result = enqueue();
          // a concurrent credential replacement after enqueue retains unknown dispatch and fences the holder
          if (requireActivation && !roleCurrent(snapshot)) throw new Error(unavailable);
          return result;
        }, request.observerRead, snapshot.phase);
      },
      // fixed sidecar transport can reach only this retained physical runtime and its signed head
      async sidecar(holder, request: CodexConductorHostSidecarRequest) {
        if (head === undefined || !holderCurrent(holder) || !request.current()) return { kind: 'unknown' };
        return await actors.handle({ holder, request, head, effective: snapshot => holderCurrent(holder) && roleCurrent(snapshot) });
      },
      // physical holder termination, not controller detach, owns sidecar retirement
      stopSidecars: () => actors.stop(),
      // only the bound actual native correlator can settle a spent grant
      nativeSettlement(holder, proof) { return holderCurrent(holder) && head?.settleNative(holder, proof) === true; },
      // require the exact signed parent terminal transition without granting browse or execution
      retirement(holder, observation, idle) {
        const terminal = head?.inspect();
        // an idle-only stop must recheck the physical native before retirement
        if (closed || terminal?.ok !== true || terminal.head.phase !== 'retiring' || !ownsHead(terminal.head, holder)) return false;
        const required = codexConductorAdmissionTerminal(terminal.head)?.idle;
        const current = idle === undefined ? undefined : readCodexConductorNativeIdle(nativeSource, idle);
        return (required === undefined || current !== undefined && current.threadId === terminal.head.selected?.threadId
            && current.frontier >= required.frontier)
          // terminal authority is separate from the productive controller's former birth
          && birthCurrent(terminal.head.terminal?.rac ?? terminal.head.rac) && stillPinned(pins.root) && stillPinned(pins.directories.owner)
          && readCodexConductorRuntimeRetirement({ directory: ownerDirectory, scope, key: controllerKey,
            head: terminal.head, observation }) === true;
      },
      // the actual detach hook fences previously retained epochs without a generic fallback
      revoke() { return undefined; },
    };
    return Object.freeze({ admission: Object.freeze(admission), close, ...(policy === undefined ? {} : { policy }),
      // the sealed receiver shares the same exact terminal sidecar operation
      stopSidecars: () => actors.stop(),
      // poll terminal requests and publish the detached native's observed idle cut
      retirementRequest(idle) {
        try {
          const found = head?.inspect();
          // preserve only this holder's pinned authorization directory
          if (closed || found?.ok !== true || found.head.holder === null || !isDeepStrictEqual(found.head.holder.owner, owner)
              || !stillPinned(pins.root) || !stillPinned(pins.directories.owner)) return undefined;
          const receipt = { directory: ownerDirectory, key: controllerKey, scope, head: found.head };
          // a terminal request needs the exact requesting console birth
          if (found.head.phase === 'retiring') return birthCurrent(found.head.terminal?.rac ?? found.head.rac)
            ? selectCodexConductorRuntimeRetirement(receipt) : undefined;
          const current = idle === undefined ? undefined : readCodexConductorNativeIdle(nativeSource, idle);
          // keep one stable idle cut for each detached revision
          if (current !== undefined && idleRevision !== found.head.revision
              && publishCodexConductorRuntimeIdle({ ...receipt, ...current })) {
            idleRevision = found.head.revision;
          }
          return undefined;
        } catch { return undefined; }
      },
      // only the current parent-selected allocation may retain its sealed bootstrap publication
      proveLocation(candidate: CodexConductorHostBootstrapBinding, directory: CodexConductorPermitDirectory) {
        // the parent scan must already have fenced every predecessor before minting this head
        if (!isDeepStrictEqual(candidate, binding) || !isDeepStrictEqual(directory, pins.directories.bootstrap.identity) || !bootHead()) return undefined;
        return Object.freeze({
          // the same proof remains subject to the actual paused mount view through final release
          current: () => bootHead() && (staged === undefined || nativeView(staged, staged.init, hostLaunch, privatePaths)),
        });
      },
    });
  } catch {
    close();
    return undefined;
  }
}
