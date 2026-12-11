import { createHash } from 'node:crypto';
import { open, lstat, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { NativeOmxArtifacts } from '../transports/native-omx-artifacts.js';
import type { NativeOmxLaunchRequest, NativeOmxPublicOwnerProof } from '../transports/native-omx-control.js';

export type NativeOmxLaunchDescriptor = Readonly<{
  version: 1;
  pluginDistributionDigest: string;
  codexExecutableDigest: string;
  artifacts: NativeOmxArtifacts;
  launch: NativeOmxLaunchRequest;
}>;

export type NativeOmxHolderControl = Readonly<{
  socket: string;
  ownerDirectory: string;
  launchId: string;
  ownerInstanceId: string;
  qualification: Readonly<{ artifacts: NativeOmxArtifacts; codexProgram: string; codexExecutableDigest: string; canonicalCwd: string; canonicalCodexHome: string }>;
  ownerDirectoryIdentity?: Readonly<{ device: string; inode: string; uid: number }>;
  controlSocketIdentity?: Readonly<{ device: string; inode: string }>;
  ownerProof?: NativeOmxPublicOwnerProof;
  selectedThreadId?: string;
}>;

export const nativeOmxHostModules = [
  'transports/native-omx-host-bridge.js',
  'transports/native-omx-rpc-tracker.js',
  'transports/native-omx-control.js',
  'transports/native-omx-host-proof.js',
  'transports/native-omx-owner-store.js',
  'transports/native-omx-durable-owner.js',
  'transports/native-omx-artifacts.js',
] as const;

const privateIdentifier = /^[A-Za-z0-9._:-]{1,160}$/u;

// derive a compact exact generation path without reusing a finalized agent's owner directory
export function nativeOmxOwnerKey(agentId: string, launchId: string, ownerInstanceId: string): string {
  return 'omx-' + createHash('sha256').update(JSON.stringify([agentId, launchId, ownerInstanceId])).digest('hex').slice(0, 24);
}

// construct a host-owned descriptor without including a retained capability or a caller-chosen control path
export async function prepareNativeOmxHolderLaunch(
  holders: string, agentId: string, cwd: string, descriptor: NativeOmxLaunchDescriptor,
): Promise<Readonly<{ descriptorPath: string; control: NativeOmxHolderControl; removeUnstarted: () => Promise<void> }>> {
  const parent = await lstat(holders);
  // only an exact private directory and a safe generated holder identifier can select launch files
  if (!isAbsolute(holders) || await realpath(holders) !== holders || !parent.isDirectory()
      || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700
      || !privateIdentifier.test(agentId) || agentId === '.' || agentId === '..') throw new Error('native OMX private holder directory unavailable');
  const launch = descriptor.launch;
  // the internal qualification cannot silently select another workspace or arbitrary app-server argv
  if (descriptor.version !== 1 || !/^[a-f0-9]{64}$/u.test(descriptor.codexExecutableDigest) || !/^sha256:[a-f0-9]{64}$/u.test(descriptor.pluginDistributionDigest)
      || launch.contract !== 'omx.native-app-server/v1' || launch.cwd !== cwd
      || !privateIdentifier.test(launch.launchId) || !privateIdentifier.test(launch.ownerInstanceId)
      || !isAbsolute(launch.profile.codexHome) || !isAbsolute(launch.codex.program)
      || launch.codex.args.length !== 1 || launch.codex.args[0] !== 'app-server'
      || Object.keys(launch.codex.environment).length !== 0) throw new Error('native OMX qualified launch descriptor invalid');
  // the independent selected distribution is pinned in the descriptor, not inferred from a receipt
  if (descriptor.artifacts?.plugin.expectedDigest !== descriptor.pluginDistributionDigest) throw new Error('native OMX artifact selection invalid');
  const ownerKey = nativeOmxOwnerKey(agentId, launch.launchId, launch.ownerInstanceId);
  const ownerDirectory = join(holders, ownerKey);
  const socket = join(ownerDirectory, 'control.sock');
  const descriptorPath = join(holders, ownerKey + '.launch.json');
  // a host Unix control socket must be representable without truncation
  if (Buffer.byteLength(socket) > 107) throw new Error('native OMX control socket path too long');
  // the owner directory belongs only to the forthcoming fresh bridge
  try {
    await lstat(ownerDirectory);
    throw new Error('native OMX owner directory already exists');
  } catch (error) {
    // initial absence is the only permitted fresh allocation
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const bytes = Buffer.from(JSON.stringify(descriptor) + '\n', 'utf8');
  // do not write an oversized or caller-extended launch document in the private holder area
  if (bytes.byteLength > 64 * 1024) throw new Error('native OMX launch descriptor too large');
  const handle = await open(descriptorPath, 'wx', 0o600);
  let identity: Awaited<ReturnType<typeof handle.stat>>;
  try {
    identity = await handle.stat();
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    const directory = await lstat(holders);
    const current = await lstat(descriptorPath).catch(() => undefined);
    // remove only the exact incomplete descriptor from this exclusive write
    const opened = await handle.stat().catch(() => undefined);
    if (opened !== undefined && directory.dev === parent.dev && directory.ino === parent.ino && current?.dev === opened.dev && current.ino === opened.ino) {
      await unlink(descriptorPath);
    }
    throw error;
  } finally {
    await handle.close();
  }
  // remove only the exact fresh descriptor on a proved pre-spawn failure
  const removeUnstarted = async () => {
    const directory = await lstat(dirname(descriptorPath));
    const current = await lstat(descriptorPath).catch(() => undefined);
    // do not unlink a replacement descriptor, or one consumed by a different owner
    if (directory.dev === parent.dev && directory.ino === parent.ino && current?.dev === identity.dev && current.ino === identity.ino) {
      await unlink(descriptorPath);
    }
  };
  return { descriptorPath, control: {
    socket, ownerDirectory, launchId: launch.launchId, ownerInstanceId: launch.ownerInstanceId,
    qualification: { artifacts: descriptor.artifacts, codexProgram: launch.codex.program, codexExecutableDigest: descriptor.codexExecutableDigest, canonicalCwd: launch.cwd, canonicalCodexHome: launch.profile.codexHome },
  }, removeUnstarted };
}
