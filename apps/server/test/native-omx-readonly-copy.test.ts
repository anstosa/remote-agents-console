import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { once } from 'node:events';
import { describe, expect, test } from 'vitest';
import { captureNativeOmxProcessIdentity } from '../src/transports/native-omx-host-proof.js';
import { openNativeOmxReadonlyArtifact, parseNativeOmxReadonlyCopyMount, verifyNativeOmxReadonlyCopy, type NativeOmxReadonlyArtifact } from '../src/transports/native-omx-readonly-copy.js';

const bwrap = '/usr/bin/bwrap';
// skip explicitly unless this host supports the exact readonly fd-copy primitive
const bwrapSupported = existsSync(bwrap) && spawnSync(bwrap, [
  '--unshare-user', '--ro-bind', '/', '/', '--tmpfs', '/tmp', '--ro-bind-data', '0', '/tmp/probe', '--', '/bin/true',
], { input: '' }).status === 0;

// express the independently selected artifact digest in the runtime contract's domain
function digest(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

describe('native OMX readonly artifact source', () => {
  test('opens one canonical exact regular file at offset zero and rejects aliases or wrong content', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-readonly-source-')));
    const path = join(root, 'artifact.js');
    const link = join(root, 'artifact-link.js');
    const content = 'reviewed source bytes';
    await writeFile(path, content, { mode: 0o600 });
    await symlink(path, link);
    let artifact: NativeOmxReadonlyArtifact | undefined;
    try {
      artifact = await openNativeOmxReadonlyArtifact(path, Buffer.byteLength(content), digest(content));
      expect(artifact).toMatchObject({ path, bytes: Buffer.byteLength(content), digest: digest(content) });
      expect((await artifact.handle.read(Buffer.alloc(1), 0, 1, null)).buffer.toString()).toBe(content[0]);
      await expect(openNativeOmxReadonlyArtifact(path, Buffer.byteLength(content) + 1, digest(content))).rejects.toThrow('artifact unavailable');
      await expect(openNativeOmxReadonlyArtifact(path, Buffer.byteLength(content), digest('other'))).rejects.toThrow('artifact changed');
      await expect(openNativeOmxReadonlyArtifact(link, Buffer.byteLength(content), digest(content))).rejects.toThrow('selection invalid');
      await expect(openNativeOmxReadonlyArtifact('relative.js', Buffer.byteLength(content), digest(content))).rejects.toThrow('selection invalid');
    } finally {
      await artifact?.handle.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('native OMX readonly mount proof parser', () => {
  const target = '/tmp/reviewed artifact.js';
  const escapedTarget = '/tmp/reviewed\\040artifact.js';
  const valid = `123 122 0:95 /copy-root//deleted ${escapedTarget} ro,nosuid,nodev,relatime - tmpfs tmpfs rw,uid=1000,gid=1000`;

  test('accepts exactly one escaped readonly tmpfs file mount', () => {
    expect(parseNativeOmxReadonlyCopyMount(valid, target)).toEqual({ mountId: '123', device: '0:95', root: '/copy-root//deleted', target, options: ['nodev', 'nosuid', 'relatime', 'ro'], filesystem: 'tmpfs', source: 'tmpfs' });
  });

  test('rejects writable, duplicate, ordinary bind and malformed mount records', () => {
    expect(parseNativeOmxReadonlyCopyMount(valid.replace('ro,nosuid,nodev', 'rw,nosuid,nodev'), target)).toBeUndefined();
    expect(parseNativeOmxReadonlyCopyMount(`${valid}\n${valid}`, target)).toBeUndefined();
    expect(parseNativeOmxReadonlyCopyMount(valid.replace('- tmpfs tmpfs', '- ext4 /dev/sdd'), target)).toBeUndefined();
    expect(parseNativeOmxReadonlyCopyMount(valid.replace('//deleted', '/live'), target)).toBeUndefined();
    expect(parseNativeOmxReadonlyCopyMount(valid.replace('\\040', '\\bad'), target)).toBeUndefined();
    expect(parseNativeOmxReadonlyCopyMount(valid, 'relative')).toBeUndefined();
  });
});

type InertNamespace = Readonly<{ child: ChildProcess; lines: Interface; pid: number }>;

// start one harmless process that waits while its namespace is inspected
async function inertNamespace(args: string[], inherited?: number): Promise<InertNamespace> {
  const script = `const fs=require('node:fs'),path=process.argv[1];process.stdout.write(JSON.stringify({pid:process.pid})+'\\n',()=>{});process.stdin.once('data',()=>{let error;try{fs.writeFileSync(path,'changed')}catch(value){error=value.code}process.stdout.write(JSON.stringify({content:fs.readFileSync(path,'utf8'),error})+'\\n',()=>process.exit(0))})`;
  const stdio = inherited === undefined ? ['pipe', 'pipe', 'pipe'] as const : ['pipe', 'pipe', 'pipe', inherited] as const;
  const child = spawn(bwrap, [...args, '--die-with-parent', '--', process.execPath, '-e', script, '/tmp/rac-readonly-copy'], { stdio });
  const lines = createInterface({ input: child.stdout! });
  try {
    const [line] = await once(lines, 'line');
    const value: unknown = JSON.parse(String(line));
    // refuse malformed child identity output
    if (value === null || typeof value !== 'object' || !('pid' in value) || !Number.isSafeInteger(value.pid)) throw new Error('inert namespace identity unavailable');
    return { child, lines, pid: Number(value.pid) };
  } catch (error) {
    lines.close();
    // stop only the child retained by this failed startup
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
    throw error;
  }
}

// stop only the exact disposable namespace process retained by this test
async function stopNamespace(namespace: InertNamespace | undefined): Promise<void> {
  // an unstarted fixture needs no cleanup
  if (namespace === undefined) return;
  namespace.lines.close();
  // observe close before stopping the exact retained child
  if (namespace.child.exitCode === null && namespace.child.signalCode === null) {
    const closed = once(namespace.child, 'close');
    namespace.child.kill('SIGTERM');
    await closed;
  }
}

test.skipIf(!bwrapSupported)('proves a detached readonly copy survives source rewrite and unlink', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-readonly-copy-')));
  const path = join(root, 'artifact.js');
  const original = 'original reviewed copy';
  await writeFile(path, original, { mode: 0o600 });
  let artifact: NativeOmxReadonlyArtifact | undefined;
  let namespace: InertNamespace | undefined;
  try {
    artifact = await openNativeOmxReadonlyArtifact(path, Buffer.byteLength(original), digest(original));
    // child fd 3 is the exact retained descriptor, copied into its private tmpfs namespace
    namespace = await inertNamespace(['--unshare-user', '--ro-bind', '/', '/', '--tmpfs', '/tmp', '--ro-bind-data', '3', '/tmp/rac-readonly-copy'], artifact.handle.fd);
    const identity = await captureNativeOmxProcessIdentity(namespace.pid);
    // mutation and unlink of the source pathname cannot change the detached copy
    await writeFile(path, 'mutated source after copy');
    await unlink(path);
    expect(await verifyNativeOmxReadonlyCopy(artifact, identity, '/tmp/rac-readonly-copy')).toBe(true);
    expect(await verifyNativeOmxReadonlyCopy(artifact, { ...identity, startTime: `${identity.startTime}-stale` }, '/tmp/rac-readonly-copy')).toBe(false);
    const closed = once(namespace.child, 'close');
    namespace.child.stdin!.write('inspect\n');
    const [line] = await once(namespace.lines, 'line');
    expect(JSON.parse(String(line))).toEqual({ content: original, error: 'EROFS' });
    await closed;
  } finally {
    await stopNamespace(namespace);
    await artifact?.handle.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.skipIf(!bwrapSupported)('rejects ordinary same-inode and different mutable readonly binds', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-readonly-bind-')));
  const path = join(root, 'artifact.js');
  const mutablePath = join(root, 'mutable-other.js');
  const original = 'ordinary bind source';
  await writeFile(path, original, { mode: 0o600 });
  await writeFile(mutablePath, 'different mutable source', { mode: 0o600 });
  let artifact: NativeOmxReadonlyArtifact | undefined;
  let namespace: InertNamespace | undefined;
  try {
    artifact = await openNativeOmxReadonlyArtifact(path, Buffer.byteLength(original), digest(original));
    namespace = await inertNamespace(['--unshare-user', '--ro-bind', '/', '/', '--tmpfs', '/tmp', '--ro-bind', path, '/tmp/rac-readonly-copy']);
    const identity = await captureNativeOmxProcessIdentity(namespace.pid);
    expect(await verifyNativeOmxReadonlyCopy(artifact, identity, '/tmp/rac-readonly-copy')).toBe(false);
    await stopNamespace(namespace);
    namespace = undefined;
    namespace = await inertNamespace(['--unshare-user', '--ro-bind', '/', '/', '--tmpfs', '/tmp', '--ro-bind', mutablePath, '/tmp/rac-readonly-copy']);
    const mutableIdentity = await captureNativeOmxProcessIdentity(namespace.pid);
    expect(await verifyNativeOmxReadonlyCopy(artifact, mutableIdentity, '/tmp/rac-readonly-copy')).toBe(false);
  } finally {
    await stopNamespace(namespace);
    await artifact?.handle.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
