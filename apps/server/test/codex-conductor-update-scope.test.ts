import { createHash } from 'node:crypto';
import { lstat, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { authenticatedCodexConductorNativeScope, compareCodexConductorMountScope, inspectCodexConductorHostSources, inspectCodexConductorManagedOmxHostSources,
  supportedCodexConductorUpdatePackages } from '../src/transports/codex-conductor-update-scope.js';
import { deferCodexConductorApplicationRuntime } from '../src/transports/codex-conductor-application-runtime.js';

const cleanup: string[] = [];

// remove only the directories made by this suite
afterEach(async () => {
  for (const directory of cleanup.splice(0)) await rm(directory, { recursive: true, force: true });
});

// setup-refresh effects cannot borrow a package-only proof
it('admits a canonical Codex package but not an OMX setup footprint', () => {
  const codex = '/npm/lib/node_modules/@openai/codex';
  const omx = '/npm/lib/node_modules/oh-my-codex';
  expect(supportedCodexConductorUpdatePackages([codex])).toBe(true);
  expect(supportedCodexConductorUpdatePackages([omx])).toBe(false);
  expect(supportedCodexConductorUpdatePackages([codex, omx])).toBe(false);
  expect(supportedCodexConductorUpdatePackages([])).toBe(false);
});

// a different mount device is not a positive proof for an opaque backing layer
it('rejects unproved overlay and network filesystems even when mount tables are authenticated', () => {
  const direct = ['1 5 0:61 /staged / rw - tmpfs tmpfs rw', '2 1 0:62 / /proc ro - proc proc rw',
    '3 1 8:48 /private/codex /runtime/codex ro - ext4 /dev/sda rw',
    '4 1 8:48 /private/helper /runtime/codex-code-mode-host ro - ext4 /dev/sda rw'];
  // derive the digest from the same exact bytes as a genuine live snapshot
  const inspect = (rows: string[], digest?: string) => {
    const table = Buffer.from(`${rows.join('\n')}\n`);
    return authenticatedCodexConductorNativeScope(table, digest ?? createHash('sha256').update(table).digest('hex'));
  };
  expect(inspect(direct)).toContainEqual({ device: '8:48', path: '/private/codex' });
  expect(inspect(direct, '0'.repeat(64))).toBeUndefined();
  expect(inspect(direct.slice(0, -1))).toBeUndefined();
  expect(inspect([...direct, '6 1 0:63 / /external ro - overlay none rw'])).toBeUndefined();
  expect(inspect([...direct, '6 1 0:63 / /external ro - fuse.sshfs remote rw'])).toBeUndefined();
  expect(inspect([...direct, '6 1 0:63 / /external ro - 9p remote rw'])).toBeUndefined();
});

// a bind can alias a differently named subtree on the same device
it('recognizes overlapping backing paths despite different namespace names', () => {
  const packageRoot = { device: '8:48', path: '/npm/lib/node_modules/@openai/codex' };
  const disjoint = { device: '8:48', path: '/private/codex' };
  const bindAlias = { device: '8:48', path: '/npm/lib/node_modules/@openai/codex/vendor' };
  expect(compareCodexConductorMountScope([packageRoot], [disjoint])).toBe('disjoint');
  expect(compareCodexConductorMountScope([packageRoot], [disjoint, bindAlias])).toBe('overlapping');
  expect(compareCodexConductorMountScope([packageRoot], [{ ...bindAlias, device: '8:49' }])).toBe('disjoint');
  expect(compareCodexConductorMountScope([], [disjoint])).toBe('unknown');
});

// use actual proc mount identities as well as exact named source coordinates
it('requires real canonical npm and private source paths and refuses aliases or drift', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rac-conductor-update-'));
  cleanup.push(root);
  const npm = join(root, 'lib/node_modules/@openai/codex');
  const privatePath = join(root, 'private');
  await mkdir(npm, { recursive: true });
  await mkdir(privatePath);
  const source = join(privatePath, 'program');
  await writeFile(source, 'source');
  const stat = await lstat(source, { bigint: true });
  const named = { path: source, device: String(stat.dev), inode: String(stat.ino), directory: false };
  const inspect = (paths = [npm], expected = named) => inspectCodexConductorHostSources('/proc/self', paths, [expected]);
  expect(inspect()).toMatchObject({ affected: [{ path: expect.stringMatching(/\/lib\/node_modules\/@openai\/codex$/u) }] });
  expect(inspect([privatePath])).toBeUndefined();
  expect(inspect([npm], { ...named, inode: '0' })).toBeUndefined();
  const alias = join(root, 'alias');
  await symlink(privatePath, alias);
  expect(inspect([npm], { ...named, path: join(alias, 'program') })).toBeUndefined();
  const updaterAlias = join(root, 'lib/node_modules/oh-my-codex');
  await symlink(npm, updaterAlias);
  expect(inspect([updaterAlias])).toBeUndefined();
  await link(source, join(privatePath, 'second-link'));
  expect(inspect()).toBeUndefined();
});

// compare the entire managed profile to exact credential and other protected backing paths
it('finds shared managed profile, release and native scope while allowing separate physical roots', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rac-conductor-managed-scope-'));
  cleanup.push(base);
  const root = join(base, 'managed');
  const profile = join(base, 'ordinary-codex');
  const credentials = join(base, 'protected-codex', 'credentials');
  await mkdir(root);
  await mkdir(profile);
  await mkdir(credentials, { recursive: true });
  const selected = await lstat(credentials, { bigint: true });
  const source = { path: credentials, device: String(selected.dev), inode: String(selected.ino), directory: true };
  // compare both named protected sources and the independently authenticated native projection
  const inspect = (managedProfile: string, additional: readonly { device: string; path: string }[] = []) => {
    const snapshot = inspectCodexConductorManagedOmxHostSources('/proc/self', { root, profile: managedProfile }, [source]);
    return snapshot === undefined ? 'unknown' : compareCodexConductorMountScope(snapshot.affected, [...snapshot.protectedSources, ...additional]);
  };
  expect(inspect(profile)).toBe('disjoint');
  expect(inspect(credentials)).toBe('overlapping');
  expect(inspect(join(base, 'protected-codex'))).toBe('overlapping');
  const measured = inspectCodexConductorManagedOmxHostSources('/proc/self', { root, profile }, [source]);
  // an authenticated native bind of the release root is independently overlapping
  expect(inspect(profile, [measured!.affected[0]!])).toBe('overlapping');
});

// nonexistent, aliased or unsupported physical directories cannot prove managed exclusion
it('withholds managed proof for missing, aliased, nested, non-directory or opaque roots', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rac-conductor-managed-unknown-'));
  cleanup.push(base);
  const root = join(base, 'managed');
  const profile = join(base, 'ordinary-codex');
  const alias = join(base, 'alias');
  const file = join(base, 'config.toml');
  await mkdir(root);
  await mkdir(profile);
  await symlink(profile, alias);
  await writeFile(file, 'test fixture');
  const selected = await lstat(file, { bigint: true });
  const source = { path: file, device: String(selected.dev), inode: String(selected.ino), directory: false };
  expect(inspectCodexConductorManagedOmxHostSources('/proc/self', { root, profile }, [source])).toBeDefined();
  // refuse invalid profiles instead of guessing physical separation
  for (const invalid of [join(base, 'missing'), alias, root, join(root, 'nested'), file, '/proc']) {
    expect(inspectCodexConductorManagedOmxHostSources('/proc/self', { root, profile: invalid }, [source])).toBeUndefined();
  }
  expect(inspectCodexConductorManagedOmxHostSources('/proc/self', { root, profile }, [{ ...source, inode: '0' }])).toBeUndefined();
});

// an uninstalled protected runtime cannot tell the host updater it is disjoint
it('returns unknown before the protected provider has been installed', async () => {
  const runtime = deferCodexConductorApplicationRuntime();
  const inspect = runtime.role.inspectUpdateScope;
  expect(inspect).toBeDefined();
  await expect(inspect!(undefined!, undefined!, [])).resolves.toBe('unknown');
  expect(runtime.role.inspectManagedOmxUpdateScope).toBeDefined();
  await expect(runtime.role.inspectManagedOmxUpdateScope!(undefined!, undefined!, { root: '/managed', profile: '/profile' })).resolves.toBe('unknown');
});
