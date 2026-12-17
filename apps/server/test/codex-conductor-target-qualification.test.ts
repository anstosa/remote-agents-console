import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { CodexConductorTargetMetadataObservation } from '../src/transports/codex-conductor-host-launcher.js';
import type { CodexConductorHostMetadataBinding } from '../src/transports/codex-conductor-host-metadata.js';
import { codexConductorInstalledPackageDigest } from '../src/transports/codex-conductor-host-sources.js';
import { codexConductorPrivatePoolLimits, codexConductorPrivatePoolPartitions, openCodexConductorPrivatePool } from '../src/transports/codex-conductor-private-pool.js';
import { collectCodexConductorTargetFoundation, observeCodexConductorInstallationFoundation, readCodexConductorTargetFoundation,
  type CodexConductorFoundationScope, type CodexConductorTargetFoundation } from '../src/transports/codex-conductor-target-qualification.js';

// arbitrary saved reports or copied receipt data cannot bootstrap a real target installation
it('cannot use synthetic statuses or persisted metadata as a target foundation', () => {
  const report = { canEnableConductor: true, targetHolder: true, effectiveSandbox: true, accountContinuity: true,
    toolChannel: true, commandWatches: true, compaction: true, receipt: { sources: { programSha256: 'a'.repeat(64) },
      observed: { sandboxTransition: true } } };
  const selected = {} as CodexConductorFoundationScope;
  expect(collectCodexConductorTargetFoundation(report as unknown as CodexConductorTargetMetadataObservation,
    {} as CodexConductorHostMetadataBinding, selected)).toBeUndefined();
  expect(readCodexConductorTargetFoundation(report as unknown as CodexConductorTargetFoundation, selected)).toBeUndefined();
});

// a process that never reached positive launch-and-retirement cannot release the signed metadata reservation
it('accounts for an uncertain attempt and does not create another credential-bearing path', async () => {
  const root = await mkdtemp('/tmp/cc-foundation-');
  const metadataPool = join(root, 'metadata');
  const credentials = join(root, 'credentials');
  const key = Buffer.alloc(32, 49);
  try {
    await mkdir(metadataPool, { mode: 0o700 });
    await mkdir(credentials, { mode: 0o700 });
    // capture exact fixture identities; no auth file or real runtime image is used
    const identity = async (path: string) => {
      const stat = await lstat(path, { bigint: true });
      return { path, device: String(stat.dev), inode: String(stat.ino), uid: Number(stat.uid) };
    };
    const directory = await identity(metadataPool);
    const credentialDirectory = await identity(credentials);
    const scope = { helper: { path: '/never-executed', device: '1', inode: '2', sha256: 'f'.repeat(64) },
      credentialDirectory } as CodexConductorFoundationScope;
    let planned = 0;
    const options = { scope, directory, poolKey: key, hostProc: '/proc', signal: new AbortController().signal, current: () => true,
      // simulate compiler refusal after binding the actual private scratch directories
      plan: () => { planned++; return undefined; } };
    expect(await observeCodexConductorInstallationFoundation(options)).toBeUndefined();
    expect(await observeCodexConductorInstallationFoundation(options)).toBeUndefined();
    expect(planned).toBe(1);
    const pool = openCodexConductorPrivatePool({ directory, key, limits: codexConductorPrivatePoolPartitions.metadata, current: () => true,
      freshDirectory: () => false, verifyRetired: () => false });
    try {
      expect(pool.inspect()).toMatchObject({ ok: true, value: { allocations: 1, retired: 0, overCapacity: false } });
    } finally { pool.close(); }
  } finally {
    key.fill(0);
    await rm(root, { recursive: true, force: true });
  }
});

// each signed runtime ledger consumes part of the same approved peak and retained budget
it('partitions the installation role-state budget across independently locked pools', () => {
  const pools = Object.values(codexConductorPrivatePoolPartitions);
  expect(pools.reduce((total, pool) => total + pool.retainedBytes, 0)).toBeLessThanOrEqual(codexConductorPrivatePoolLimits.retainedBytes);
  expect(pools.reduce((total, pool) => total + pool.peakBytes, 0)).toBeLessThanOrEqual(codexConductorPrivatePoolLimits.peakBytes);
});

// only immutable code changes move this commitment; dynamic config gets its own native policy proof
it('binds the prepared package, node image and sealed module closure independently', () => {
  const pins = { closureSha256: '1'.repeat(64), nodeFingerprint: '2'.repeat(64), programSha256: '3'.repeat(64), helperSha256: '4'.repeat(64) };
  const digest = codexConductorInstalledPackageDigest(pins);
  expect(codexConductorInstalledPackageDigest({ ...pins })).toBe(digest);
  for (const name of Object.keys(pins)) {
    expect(codexConductorInstalledPackageDigest({ ...pins, [name]: '5'.repeat(64) })).not.toBe(digest);
  }
  expect(() => codexConductorInstalledPackageDigest({ ...pins, helperSha256: '' })).toThrow();
});
