import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Socket } from 'node:net';
import { z } from 'zod';
import { consumeCodexConductorBootstrap, receiveCodexConductorBootstrap, type CodexConductorBootstrapExchangeIdentity } from './codex-conductor-bootstrap-channel.js';
import { attestCodexConductorControlPeer } from './codex-conductor-control-socket.js';
import type { CodexConductorBirth } from './codex-conductor-containment.js';
import { bindCodexConductorHostBootstrapDescriptor, prepareCodexConductorHostBootstrap, startCodexConductorHostBootstrap,
  type CodexConductorHostBootstrap, type CodexConductorHostBootstrapBinding } from './codex-conductor-host-bootstrap.js';
import { openCodexConductorHostRuntime, type CodexConductorHostRuntime, type CodexConductorHostRuntimeOptions } from './codex-conductor-host-runtime.js';
import { bindCodexConductorHostMetadataDescriptor, codexConductorHostMetadataSchema, runCodexConductorHostMetadata,
  type CodexConductorHostMetadataBinding } from './codex-conductor-host-metadata.js';
import { snapshotCodexConductorHostSelf } from './codex-conductor-host-self.js';
import type { CodexConductorPermitDirectory } from './codex-conductor-operator-permits.js';

const unavailable = 'Conductor sealed host receiver unavailable';
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,23})$/u);
const coordinate = z.object({ device: decimal, inode: decimal }).strict();
const boot = z.string().uuid();
const birth = z.object({ pid: z.number().int().min(2).max(0x7fff_ffff), startTime: decimal, bootId: boot }).strict();
// namespace selectors remain diagnostic until matched to this actual sealed task
const namespace = (name: string) => z.string().regex(new RegExp(`^${name}:\\[[1-9]\\d{0,19}\\]$`, 'u'));
const hostSelfSchema = z.object({ hostPid: z.number().int().min(2), namespacePid: z.number().int().min(1), startTime: decimal, bootId: boot,
    namespaces: z.object({ pid: namespace('pid'), net: namespace('net'), user: namespace('user'), mnt: namespace('mnt') }).strict(),
    executable: coordinate }).strict();
const childSchema = z.object({ child: birth, fd: z.number().int().min(3).max(0x7fff_ffff), nonce: boot,
  hostLaunch: hostSelfSchema, caller: hostSelfSchema, hostRoot: coordinate }).strict();
const supervisorSchema = z.object({ supervisor: birth, descriptorSha256: z.string().regex(/^[a-f0-9]{64}$/u), nonce: boot }).strict();
type Launch = Readonly<{ child: z.infer<typeof childSchema>; supervisor: z.infer<typeof supervisorSchema> }>;
export type CodexConductorHostReceiverOptions = Readonly<{ socket: Socket; expected: CodexConductorBootstrapExchangeIdentity;
  caller: CodexConductorBirth; directory: CodexConductorPermitDirectory;
  /** measured by the fixed starter outside the descriptor and key channel */
  packageSource?: CodexConductorHostRuntimeOptions['packageSource'] }>;

// preserve mutation evidence without reading a credential or accepting an inode number alone
function stamp(value: Stats): string {
  return [value.dev, value.ino, value.uid, value.mode, value.nlink, value.size, value.mtimeMs, value.ctimeMs].join(':');
}

// compare the exact private directory through both the named and opened views
function directoryCurrent(value: CodexConductorPermitDirectory): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(value.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const entry = fstatSync(fd, { bigint: true });
    const named = lstatSync(value.path, { bigint: true });
    return realpathSync(value.path) === value.path && entry.isDirectory() && named.isDirectory()
      && String(entry.dev) === value.device && String(entry.ino) === value.inode && named.dev === entry.dev && named.ino === entry.ino
      && Number(entry.uid) === value.uid && named.uid === entry.uid && value.uid === process.getuid?.()
      && (entry.mode & 0o7777n) === 0o700n && (named.mode & 0o7777n) === 0o700n;
  } catch { return false; }
  finally {
    // close only the descriptor opened for this bounded check
    if (fd !== undefined) closeSync(fd);
  }
}

// read one fixed supervisor publication without following links or accepting partial content
function readLaunchFile(directory: CodexConductorPermitDirectory, name: 'child.json' | 'launch.json'): unknown {
  const path = join(directory.path, name);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    // receipts are public metadata but still belong exclusively to this private bootstrap
    if (!directoryCurrent(directory) || !before.isFile() || before.nlink !== 1 || before.uid !== directory.uid
        || (before.mode & 0o7777) !== 0o600 || before.size < 2 || before.size > 16 * 1024
        || stamp(lstatSync(path)) !== stamp(before)) throw new Error(unavailable);
    const bytes = Buffer.alloc(before.size + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    // a replacement or in-place mutation invalidates the independent publication
    if (count !== before.size || stamp(fstatSync(fd)) !== stamp(before) || stamp(lstatSync(path)) !== stamp(before)
        || !directoryCurrent(directory)) throw new Error(unavailable);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count))) as unknown;
  } finally { closeSync(fd); }
}

// require the independently published supervisor and child to remain this actual host task
function launchCurrent(options: CodexConductorHostReceiverOptions, launch: Launch): boolean {
  try {
    const self = snapshotCodexConductorHostSelf('/proc');
    const root = statSync('/proc/self/root', { bigint: true });
    const ownStat = readFileSync('/proc/self/stat', 'utf8');
    const fields = ownStat.slice(ownStat.lastIndexOf(')') + 2).split(' ');
    const parentStat = readFileSync(`/proc/${launch.supervisor.supervisor.pid}/stat`, 'utf8');
    const parentFields = parentStat.slice(parentStat.lastIndexOf(')') + 2).split(' ');
    return directoryCurrent(options.directory) && launch.child.nonce === options.expected.nonce
      && launch.supervisor.nonce === options.expected.nonce && launch.supervisor.descriptorSha256 === options.expected.descriptorSha256
      && isDeepStrictEqual(launch.child.hostLaunch, self)
      && isDeepStrictEqual(options.caller, { pid: launch.child.caller.hostPid, startTime: launch.child.caller.startTime, bootId: launch.child.caller.bootId })
      && isDeepStrictEqual(launch.child.child, { pid: self.hostPid, startTime: self.startTime, bootId: self.bootId })
      && isDeepStrictEqual(launch.child.hostRoot, { device: String(root.dev), inode: String(root.ino) })
      && fields[1] === String(launch.supervisor.supervisor.pid) && parentFields[19] === launch.supervisor.supervisor.startTime
      && /^[RSDTtWKPI]$/u.test(parentFields[0] ?? '') && launch.supervisor.supervisor.bootId === self.bootId
      && isDeepStrictEqual(readLaunchFile(options.directory, 'child.json'), launch.child)
      && isDeepStrictEqual(readLaunchFile(options.directory, 'launch.json'), launch.supervisor);
  } catch { return false; }
}

// startup metadata polling is not a human question and never selects a user answer
async function publication(options: CodexConductorHostReceiverOptions): Promise<Launch> {
  const deadline = performance.now() + 5_000;
  // the fixed supervisor publishes after exec, so the first read may legitimately precede child.json
  while (performance.now() < deadline) {
    try {
      const child = childSchema.parse(readLaunchFile(options.directory, 'child.json'));
      const supervisor = supervisorSchema.parse(readLaunchFile(options.directory, 'launch.json'));
      const launch = Object.freeze({ child, supervisor });
      // no received controller key may substitute for the actual independently launched child
      if (!launchCurrent(options, launch)) throw new Error(unavailable);
      return launch;
    } catch (error) {
      // malformed or changed publications are not retried as a fresh owner
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !directoryCurrent(options.directory)) throw new Error(unavailable);
      await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
  }
  throw new Error(unavailable);
}

/** own exactly one fixed sealed host until its physical native child has terminated */
export async function runCodexConductorHostBootstrapReceiver(options: CodexConductorHostReceiverOptions): Promise<void> {
  const lifetime = new AbortController();
  let controllerKey: Buffer | undefined;
  let answerKey: Buffer | undefined;
  let runtime: CodexConductorHostRuntime | undefined;
  let host: CodexConductorHostBootstrap | undefined;
  try {
    const launch = await publication(options);
    const current = (): boolean => !lifetime.signal.aborted && launchCurrent(options, launch);
    const peer = await attestCodexConductorControlPeer(options.socket, options.caller, lifetime.signal, launch.child.caller);
    // only the actual accepted rac peer may enter the fixed key channel
    if (peer === undefined || !current()) throw new Error(unavailable);
    let binding: CodexConductorHostBootstrapBinding | undefined;
    let metadata: CodexConductorHostMetadataBinding | undefined;
    const handoff = await receiveCodexConductorBootstrap({ ...options, peer, signal: lifetime.signal, current,
      // canonical binding is data validation, not source or effect authority
      validateDescriptor(value) {
        // the strict metadata schema never enters the productive runtime factory
        if (value.schema === codexConductorHostMetadataSchema) {
          const candidate = bindCodexConductorHostMetadataDescriptor(value);
          if (!isDeepStrictEqual(candidate.descriptor.bootstrap, options.directory)
              || candidate.descriptorSha256 !== options.expected.descriptorSha256
              || typeof options.packageSource?.closureSha256 !== 'string') return false;
          metadata = candidate;
          return true;
        }
        const candidate = bindCodexConductorHostBootstrapDescriptor(value);
        // the actual instance identity is mandatory on the production receiver path
        if (candidate.descriptor.scope.instanceId === undefined || candidate.descriptor.qualification.externalPolicySources === undefined
            || candidate.descriptorSha256 !== options.expected.descriptorSha256) return false;
        binding = candidate;
        return true;
      } });
    // consume only after physical bootstrap fd closure; no borrowed buffer crosses an await
    if (handoff === undefined || !consumeCodexConductorBootstrap(handoff, input => {
      controllerKey = Buffer.from(input.controllerKey);
      answerKey = Buffer.from(input.answerKey);
      return undefined;
    }) || controllerKey === undefined || answerKey === undefined || !current()) throw new Error(unavailable);
    // no descriptor or key holder can supply installed code evidence
    const packageSource = options.packageSource;
    if (packageSource === undefined) throw new Error(unavailable);
    // consume and erase unrelated answer custody before the metadata-only subprocess
    if (metadata !== undefined) {
      answerKey.fill(0);
      await runCodexConductorHostMetadata({ binding: metadata, owner: launch.child.child, nonce: options.expected.nonce,
        key: controllerKey, launch: { owner: launch.child.hostLaunch, root: launch.child.hostRoot },
        moduleClosureSha256: packageSource.closureSha256, current, signal: lifetime.signal });
      return;
    }
    if (binding === undefined) throw new Error(unavailable);
    const selected = binding as CodexConductorHostBootstrapBinding;
    const allocationPath = dirname(selected.descriptor.holderDirectory.path);
    const allocationStat = lstatSync(allocationPath, { bigint: true });
    const allocation = { path: allocationPath, device: String(allocationStat.dev), inode: String(allocationStat.ino), uid: Number(allocationStat.uid) };
    runtime = openCodexConductorHostRuntime({ binding: selected, allocation, packageSource,
      hostLaunch: { owner: launch.child.hostLaunch, root: launch.child.hostRoot },
      caller: options.caller, callerSource: launch.child.caller, instanceId: selected.descriptor.scope.instanceId!, controllerKey, answerKey });
    // the concrete host factory independently opens head, policy sources and private journals
    if (runtime === undefined || !current()) throw new Error(unavailable);
    const source = await prepareCodexConductorHostBootstrap({ descriptor: selected.descriptor, directory: options.directory,
      derivedKey: controllerKey, answerKey, proveLocation: runtime.proveLocation });
    // a refused publication never reaches the native startup factory
    if (source === undefined) throw new Error(unavailable);
    const started = await startCodexConductorHostBootstrap({ source, qualify: () => runtime?.admission, signal: lifetime.signal });
    // keys have been copied only into the owned host and its concrete verifier
    controllerKey.fill(0);
    answerKey.fill(0);
    if (!started.ok) throw new Error(unavailable);
    host = started.host;
    let exited = false;
    const terminal = host.waitForExit().finally(() => { exited = true; });
    // losing rac or bootstrap eof does not own this persistent native lifetime
    while (!exited) {
      // only a signed exact terminal head can request ordinary retirement
      const request = runtime.retirementRequest(host.nativeIdle());
      if (request !== undefined) await host.retire(request);
      // a changed sealed launcher boundary is fatal, never a fresh launch or replay
      if (!launchCurrent(options, launch)) throw new Error(unavailable);
      await Promise.race([terminal, new Promise<void>(resolve => setTimeout(resolve, 250))]);
    }
    await terminal;
  } catch {
    // abort only this already owned object, never a nominated pid or another holder
    lifetime.abort();
    if (host !== undefined) await host.waitForExit().catch(() => undefined);
    throw new Error(unavailable);
  } finally {
    lifetime.abort();
    controllerKey?.fill(0);
    answerKey?.fill(0);
    try {
      // controller loss never retires sidecars but physical owner termination does
      if (runtime !== undefined && !await runtime.stopSidecars()) throw new Error(unavailable);
    } finally {
      runtime?.close();
      // the transport owns no child after successful key consumption
      if (!options.socket.destroyed) options.socket.destroy();
    }
  }
}
