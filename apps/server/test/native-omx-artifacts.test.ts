import { mkdtemp, mkdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  observeNativeOmxLauncherDigest,
  observeNativeOmxPluginDigest,
  verifyNativeOmxArtifacts,
  type NativeOmxArtifacts,
} from '../src/transports/native-omx-artifacts.js';

const launcherDigest = 'sha256:8ecbbbcda5bec59bceb79b9ea822d8708558212f00aa9ea005e098b53d48e99b';
const pluginDigest = 'sha256:4fc38e08d08aae1048218f1165779a6e528046811bc3eacac7f41c4100a7d579';

// build inert compiled and plugin trees with stable known bundle bytes
async function fixture(): Promise<Readonly<{
  root: string;
  dist: string;
  entrypoint: string;
  plugin: string;
  pluginEntry: string;
  artifacts: NativeOmxArtifacts;
}>> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-artifacts-')));
  const dist = join(root, 'package', 'dist');
  const entrypoint = join(dist, 'cli', 'native-app-server.js');
  const plugin = join(root, 'plugin');
  const pluginEntry = join(plugin, 'hooks', 'codex-native-hook.mjs');
  await Promise.all([mkdir(join(dist, 'cli'), { recursive: true }), mkdir(join(plugin, 'hooks'), { recursive: true })]);
  await Promise.all([
    writeFile(entrypoint, 'export const inert = true;\n'),
    writeFile(join(dist, 'manifest.json'), '{}\n'),
    writeFile(pluginEntry, 'export {};\n'),
    writeFile(join(plugin, 'package.json'), '{}\n'),
    writeFile(join(plugin, 'ignored.pyc'), 'not fingerprinted'),
  ]);
  return {
    root,
    dist,
    entrypoint,
    plugin,
    pluginEntry,
    artifacts: {
      launcher: { root: dist, entrypoint, expectedDigest: launcherDigest },
      plugin: { root: plugin, expectedDigest: pluginDigest },
    },
  };
}

// prove exact domains and reject byte changes in either selected distribution
test('native OMX artifact proof matches bundle-v1 and refuses tampered entrypoint or plugin bytes', async () => {
  const value = await fixture();
  try {
    expect(await observeNativeOmxLauncherDigest(value.dist, value.entrypoint)).toBe(launcherDigest);
    expect(await observeNativeOmxPluginDigest(value.plugin)).toBe(pluginDigest);
    expect(await verifyNativeOmxArtifacts(value.artifacts)).toBe(true);
    await writeFile(value.entrypoint, 'export const inert = false;\n');
    expect(await verifyNativeOmxArtifacts(value.artifacts)).toBe(false);
    await writeFile(value.entrypoint, 'export const inert = true;\n');
    expect(await verifyNativeOmxArtifacts(value.artifacts)).toBe(true);
    await writeFile(value.pluginEntry, 'export const changed = true;\n');
    expect(await verifyNativeOmxArtifacts(value.artifacts)).toBe(false);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});

// refuse links and noncanonical launcher selections before qualification
test('native OMX artifact proof refuses linked entries and a launcher root outside dist', async () => {
  const value = await fixture();
  try {
    const launcherLink = join(value.dist, 'linked.js');
    await symlink(value.entrypoint, launcherLink);
    await expect(observeNativeOmxLauncherDigest(value.dist, value.entrypoint)).rejects.toThrow('entry');
    await unlink(launcherLink);
    const pluginLink = join(value.plugin, 'linked.mjs');
    await symlink(value.pluginEntry, pluginLink);
    await expect(observeNativeOmxPluginDigest(value.plugin)).rejects.toThrow('entry');
    await unlink(pluginLink);
    await expect(observeNativeOmxLauncherDigest(value.plugin, value.pluginEntry)).rejects.toThrow('root');
    expect(await verifyNativeOmxArtifacts({
      ...value.artifacts,
      launcher: { ...value.artifacts.launcher, expectedDigest: 'sha256:' + '0'.repeat(64) },
    })).toBe(false);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});
