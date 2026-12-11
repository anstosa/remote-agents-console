import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { captureNativeOmxProcessIdentity, verifyNativeOmxHostOwner, type NativeOmxHostOwnerProof } from '../src/transports/native-omx-host-proof.js';

// prove an actual local process pair and refuse receipt substitutions
test('native OMX owner proof verifies process birth executable cwd profile and private socket', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-proof-')));
  const cwd = join(root, 'workspace');
  const codexHome = join(root, 'profile');
  const rendezvousPath = join(root, 'controller.sock');
  await mkdir(cwd);
  await mkdir(codexHome);
  await chmod(root, 0o700);
  const server = createServer();
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    cwd, env: { ...process.env, CODEX_HOME: codexHome }, stdio: 'ignore',
  });
  try {
    await once(child, 'spawn');
    server.listen(rendezvousPath);
    await once(server, 'listening');
    await chmod(rendezvousPath, 0o600);
    const supervisor = await captureNativeOmxProcessIdentity(process.pid);
    const appServer = await captureNativeOmxProcessIdentity(child.pid!);
    const executableDigest = createHash('sha256').update(await readFile(process.execPath)).digest('hex');
    const pluginDistributionDigest = 'sha256:' + 'a'.repeat(64);
    const expected = { supervisor, supervisorProgram: process.execPath, codexProgram: process.execPath, codexExecutableDigest: executableDigest, cwd, codexHome, pluginDistributionDigest };
    const proof: NativeOmxHostOwnerProof = {
      launcher: supervisor, appServer: { ...appServer, executableDigest },
      canonicalCwd: cwd, canonicalCodexHome: codexHome, pluginDistributionDigest, rendezvousPath,
    };
    expect(await verifyNativeOmxHostOwner(proof, expected)).toBe(true);
    expect(await verifyNativeOmxHostOwner(proof, { ...expected, supervisorProgram: '/bin/false' })).toBe(false);
    expect(await verifyNativeOmxHostOwner(proof, { ...expected, codexExecutableDigest: 'e'.repeat(64) })).toBe(false);
    expect(await verifyNativeOmxHostOwner({ ...proof, pluginDistributionDigest: 'sha256:' + 'b'.repeat(64) }, expected)).toBe(false);
    expect(await verifyNativeOmxHostOwner({ ...proof, appServer: { ...proof.appServer, startTime: '0' } }, expected)).toBe(false);
    expect(await verifyNativeOmxHostOwner({ ...proof, appServer: { ...proof.appServer, executableDigest: 'b'.repeat(64) } }, expected)).toBe(false);
    expect(await verifyNativeOmxHostOwner({ ...proof, canonicalCwd: codexHome }, expected)).toBe(false);
    await chmod(rendezvousPath, 0o666);
    expect(await verifyNativeOmxHostOwner(proof, expected)).toBe(false);
  } finally {
    // stop only the inert child and exact temporary listener
    child.kill('SIGTERM');
    await once(child, 'close');
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
