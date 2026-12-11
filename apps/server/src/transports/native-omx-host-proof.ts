// independently prove the exact Linux supervisor, native child and private rendezvous
import { createHash } from 'node:crypto';
import { open, readFile, lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';

export type NativeOmxProcessIdentity = Readonly<{ pid: number; startTime: string }>;
export type NativeOmxHostOwnerProof = Readonly<{
  launcher: NativeOmxProcessIdentity;
  appServer: NativeOmxProcessIdentity & Readonly<{ executableDigest: string }>;
  canonicalCwd: string;
  canonicalCodexHome: string;
  pluginDistributionDigest: string;
  rendezvousPath: string;
}>;

export type NativeOmxHostExpectation = Readonly<{
  supervisor: NativeOmxProcessIdentity;
  supervisorProgram: string;
  codexProgram: string;
  codexExecutableDigest: string;
  cwd: string;
  codexHome: string;
  pluginDistributionDigest: string;
}>;

type ProcessRecord = NativeOmxProcessIdentity & Readonly<{ parent: number }>;
const digestPattern = /^[a-f0-9]{64}$/u;
const pluginDigestPattern = /^sha256:[a-f0-9]{64}$/u;

// parse only the immutable process lifetime and direct parent from one kernel record
async function proc(pid: number): Promise<ProcessRecord> {
  // never open a selector that is not an exact live process id
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('native owner process identity unavailable');
  const [raw, bootId] = await Promise.all([readFile(`/proc/${pid}/stat`, 'utf8'), readFile('/proc/sys/kernel/random/boot_id', 'utf8')]);
  const boot = bootId.trim();
  const first = raw.indexOf('(');
  const last = raw.lastIndexOf(')');
  const fields = raw.slice(last + 2).trim().split(/\s+/u);
  const startTicks = fields[19];
  const parent = Number(fields[1]);
  // a stopped zombie or malformed record cannot establish ownership
  if (first < 0 || last <= first || Number(raw.slice(0, first).trim()) !== pid || startTicks === undefined
      || !/^\d+$/u.test(startTicks) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(boot) || !Number.isSafeInteger(parent) || fields[0] === 'Z' || fields[0] === 'X') {
    throw new Error('native owner process identity unavailable');
  }
  // match OMX's public Linux identity, including the kernel boot rather than only raw ticks
  return { pid, startTime: `linux:${boot}:${startTicks}`, parent };
}

// capture the real supervisor birth before any receipt can authorize it
export async function captureNativeOmxProcessIdentity(pid: number): Promise<NativeOmxProcessIdentity> {
  const first = await proc(pid);
  const second = await proc(pid);
  // refuse a replacement process between observations
  if (first.startTime !== second.startTime) throw new Error('native owner process identity changed');
  return { pid, startTime: first.startTime };
}

// compare only non-secret process lifetime selectors
function sameProcess(left: NativeOmxProcessIdentity, right: NativeOmxProcessIdentity): boolean {
  return left.pid === right.pid && left.startTime === right.startTime;
}

// hash the open kernel executable while fencing its identity
async function verifyExecutable(pid: number, expectedPath: string, expectedDigest: string): Promise<boolean> {
  const path = await realpath(expectedPath);
  const file = await open(path, 'r');
  let running: Awaited<ReturnType<typeof open>> | undefined;
  try {
    running = await open(`/proc/${pid}/exe`, 'r');
    const [expected, actual] = await Promise.all([file.stat({ bigint: true }), running.stat({ bigint: true })]);
    // compare the actual running inode rather than a command-line spelling
    if (!expected.isFile() || !actual.isFile() || expected.dev !== actual.dev || expected.ino !== actual.ino
        || expected.size !== actual.size || actual.size > 1024n * 1024n * 1024n || (expected.mode & 0o111n) === 0n) return false;
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0n;
    // stream bounded executable bytes without retaining the contents
    while (true) {
      const { bytesRead } = await running.read(chunk, 0, chunk.length, null);
      // the exact expected size is the only permitted end of the file
      if (bytesRead === 0) break;
      total += BigInt(bytesRead);
      // growth during hashing does not produce a reusable identity
      if (total > actual.size) return false;
      hash.update(chunk.subarray(0, bytesRead));
    }
    const [after, visible, procVisible] = await Promise.all([
      running.stat({ bigint: true }), stat(path, { bigint: true }), stat(`/proc/${pid}/exe`, { bigint: true }),
    ]);
    return total === actual.size && hash.digest('hex') === expectedDigest
      && [after, visible, procVisible].every(value => value.dev === actual.dev && value.ino === actual.ino
        && value.size === actual.size && value.mtimeNs === actual.mtimeNs && value.ctimeNs === actual.ctimeNs);
  } finally {
    await Promise.all([file.close(), running?.close()]);
  }
}

// require the exact supervisor executable to be the already-running trusted wrapper node
async function verifySupervisorExecutable(pid: number, program: string): Promise<boolean> {
  const canonical = await realpath(program);
  const [selected, wrapper, actual] = await Promise.all([
    stat(canonical, { bigint: true }), stat('/proc/self/exe', { bigint: true }), stat(`/proc/${pid}/exe`, { bigint: true }),
  ]);
  // compare actual kernel inodes rather than trusting an executable name in a receipt
  return selected.isFile() && (selected.mode & 0o111n) !== 0n && [wrapper, actual].every(value => value.isFile()
    && value.dev === selected.dev && value.ino === selected.ino && value.size === selected.size
    && value.mtimeNs === selected.mtimeNs && value.ctimeNs === selected.ctimeNs);
}

// verify the supervisor receipt against the host process tree and preselected plugin distribution
export async function verifyNativeOmxHostOwner(proof: NativeOmxHostOwnerProof, expected: NativeOmxHostExpectation): Promise<boolean> {
  try {
    // a receipt cannot select its own expected plugin or launcher identity
    if (!sameProcess(proof.launcher, expected.supervisor) || proof.launcher.pid === proof.appServer.pid
        || !digestPattern.test(expected.codexExecutableDigest) || proof.appServer.executableDigest !== expected.codexExecutableDigest || !pluginDigestPattern.test(expected.pluginDistributionDigest)
        || proof.pluginDistributionDigest !== expected.pluginDistributionDigest
        || ![expected.supervisorProgram, expected.codexProgram, expected.cwd, expected.codexHome, proof.rendezvousPath].every(isAbsolute)) return false;
    const [launcher, child, cwd, home] = await Promise.all([
      proc(proof.launcher.pid), proc(proof.appServer.pid), realpath(expected.cwd), realpath(expected.codexHome),
    ]);
    // require the actual direct child and exact canonical profile and workspace
    if (!sameProcess(launcher, proof.launcher) || !sameProcess(child, proof.appServer) || child.parent !== launcher.pid
        || proof.canonicalCwd !== cwd || proof.canonicalCodexHome !== home) return false;
    const [actualCwd, cwdMetadata, childCwdMetadata, homeMetadata] = await Promise.all([
      realpath(`/proc/${child.pid}/cwd`), stat(cwd, { bigint: true }),
      stat(`/proc/${child.pid}/cwd`, { bigint: true }), stat(home, { bigint: true }),
    ]);
    // the child must still have the retained directory identity
    if (actualCwd !== cwd || !cwdMetadata.isDirectory() || !homeMetadata.isDirectory()
        || cwdMetadata.dev !== childCwdMetadata.dev || cwdMetadata.ino !== childCwdMetadata.ino) return false;
    const environment = await readFile(`/proc/${child.pid}/environ`);
    // inspect only the exact profile selector and never return environment values
    if (environment.byteLength > 2 * 1024 * 1024
        || environment.toString('utf8').split('\0').filter(value => value.startsWith('CODEX_HOME=')).join('') !== `CODEX_HOME=${home}`) return false;
    const [socket, parent, canonicalSocket, canonicalParent] = await Promise.all([
      lstat(proof.rendezvousPath), lstat(dirname(proof.rendezvousPath)),
      realpath(proof.rendezvousPath), realpath(dirname(proof.rendezvousPath)),
    ]);
    const uid = process.getuid?.();
    // the private rendezvous must be an exact owned socket in an exact private directory
    if (uid === undefined || socket.uid !== uid || parent.uid !== uid || !socket.isSocket() || !parent.isDirectory()
        || (socket.mode & 0o777) !== 0o600 || (parent.mode & 0o777) !== 0o700
        || canonicalSocket !== proof.rendezvousPath || canonicalParent !== dirname(proof.rendezvousPath)) return false;
    // the configured supervisor must actually execute the trusted wrapper's node inode
    if (!await verifySupervisorExecutable(launcher.pid, expected.supervisorProgram)) return false;
    // verify the exact code bytes only after the process and socket identities match
    if (!await verifyExecutable(child.pid, expected.codexProgram, expected.codexExecutableDigest)) return false;
    const [launcherAfter, childAfter, cwdAfter, homeAfter] = await Promise.all([
      proc(launcher.pid), proc(child.pid), stat(cwd, { bigint: true }), stat(home, { bigint: true }),
    ]);
    return sameProcess(launcher, launcherAfter) && sameProcess(child, childAfter) && childAfter.parent === launcher.pid
      && cwdAfter.dev === cwdMetadata.dev && cwdAfter.ino === cwdMetadata.ino
      && homeAfter.dev === homeMetadata.dev && homeAfter.ino === homeMetadata.ino
      && await verifySupervisorExecutable(launcher.pid, expected.supervisorProgram);
  } catch {
    // inability to observe a proof is a refusal, never permission to adopt the runtime
    return false;
  }
}
