import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { captureCodexConductorFixtureHostSources, captureCodexConductorHostSources, isCodexConductorHostSources,
  type CodexConductorHostSources } from '../src/transports/codex-conductor-host-sources.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';

const roots: string[] = [];
const closures: CodexConductorHostSources<'fixture-only'>[] = [];

// close only this suite's witnesses and remove its owned fixture roots
afterEach(() => {
  // release exact directory descriptors before cleanup
  for (const closure of closures.splice(0)) closure.close();
  // no installation path is a fixture cleanup target
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// use independent actual process and root metadata in a temporary source view
function fixture(layout: 'none' | 'etc' | 'codex' = 'codex') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rac-host-sources-')));
  roots.push(root);
  const etc = join(root, 'etc');
  const codex = join(etc, 'codex');
  // build only the fixture's chosen source ancestry
  if (layout !== 'none') mkdirSync(etc, { mode: 0o700 });
  // retain missing intermediate components as distinct observations
  if (layout === 'codex') mkdirSync(codex, { mode: 0o700 });
  const stat = lstatSync(root, { bigint: true });
  const expected = { owner: snapshotCodexConductorHostSelf('/proc'), root: { device: String(stat.dev), inode: String(stat.ino) } };
  // track only a witness this test actually owns
  const capture = () => {
    const closure = captureCodexConductorFixtureHostSources(root, expected);
    // failed publication allocates no retained handles
    if (closure !== undefined) closures.push(closure);
    return closure;
  };
  return { root, etc, codex, expected, capture };
}

describe('local system source provenance', () => {
  // qualify known local absence without making an independent package or cloud claim
  it('returns stable fd-bound fixture facts but no production provenance', () => {
    const f = fixture();
    const first = f.capture();
    const second = f.capture();
    expect(first).toMatchObject({ scope: 'fixture-only', localSystem: 'absent', externalPolicy: 'unresolved',
      digest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(first?.digest).toBe(second?.digest);
    expect(first?.current()).toBe(true);
    expect(isCodexConductorHostSources(first)).toBe(false);
    expect(isCodexConductorHostSources({ ...first, scope: 'actual-host' })).toBe(false);
    expect(captureCodexConductorHostSources(f.expected)).toBeUndefined();
    first?.close();
    first?.close();
    expect(first?.current()).toBe(false);
    expect(second?.current()).toBe(true);
  });

  // exact supervisor birth, mount namespace, image and root must agree independently
  it('rejects foreign owner, mount, executable and root selectors', () => {
    const f = fixture();
    const { owner } = f.expected;
    expect(captureCodexConductorFixtureHostSources(f.root, { ...f.expected, owner: { ...owner, startTime: '0' } })).toBeUndefined();
    expect(captureCodexConductorFixtureHostSources(f.root, { ...f.expected,
      owner: { ...owner, namespaces: { ...owner.namespaces, mnt: 'mnt:[1]' } } })).toBeUndefined();
    expect(captureCodexConductorFixtureHostSources(f.root, { ...f.expected,
      owner: { ...owner, executable: { ...owner.executable, inode: '0' } } })).toBeUndefined();
    expect(captureCodexConductorFixtureHostSources(f.root, { ...f.expected, root: { ...f.expected.root, inode: '0' } })).toBeUndefined();
  });

  // even an empty administrative source is present, not supported absence
  it.each(['requirements.toml', 'managed_config.toml', 'config.toml'])('refuses present %s and withdraws an older closure', source => {
    const f = fixture();
    const older = f.capture();
    expect(older?.current()).toBe(true);
    const file = join(f.codex, source);
    writeFileSync(file, '', { mode: 0o600 });
    expect(f.capture()).toBeUndefined();
    expect(older?.current()).toBe(false);
    unlinkSync(file);
    expect(older?.current()).toBe(false);
    expect(f.capture()?.current()).toBe(true);
  });

  // creating an absent intermediate component invalidates the old observation even when all final names remain absent
  it.each(['none', 'etc'] as const)('pins the exact nearest parent for %s directory layout', layout => {
    const f = fixture(layout);
    const earlier = f.capture();
    expect(earlier?.current()).toBe(true);
    mkdirSync(layout === 'none' ? f.etc : f.codex, { mode: 0o700 });
    const later = f.capture();
    expect(later?.current()).toBe(true);
    expect(later?.digest).not.toBe(earlier?.digest);
    expect(earlier?.current()).toBe(false);
  });

  // a new directory at the same spelling cannot adopt old absence
  it('rejects inode replacement and a changed ancestor generation', () => {
    const f = fixture();
    const before = f.capture();
    expect(before?.current()).toBe(true);
    renameSync(f.codex, join(f.etc, 'old'));
    mkdirSync(f.codex, { mode: 0o700 });
    expect(before?.current()).toBe(false);
    const after = f.capture();
    expect(after?.current()).toBe(true);
    expect(after?.digest).not.toBe(before?.digest);
    chmodSync(f.etc, 0o720);
    expect(after?.current()).toBe(false);
    expect(f.capture()).toBeUndefined();
  });

  // lstat-only absence checks refuse dangling links and special files without opening either
  it('refuses symlinked, nondirectory and special sources without reading them', () => {
    const f = fixture('etc');
    writeFileSync(f.codex, '');
    expect(f.capture()).toBeUndefined();
    unlinkSync(f.codex);
    symlinkSync(join(f.root, 'missing'), f.codex, 'dir');
    expect(f.capture()).toBeUndefined();
    unlinkSync(f.codex);
    mkdirSync(f.codex, { mode: 0o700 });
    const source = join(f.codex, 'requirements.toml');
    symlinkSync(join(f.root, 'missing'), source);
    expect(f.capture()).toBeUndefined();
    unlinkSync(source);
    expect(spawnSync('/usr/bin/mkfifo', [source], { timeout: 1000 }).status).toBe(0);
    expect(f.capture()).toBeUndefined();
  });

  // an absent file cannot be inferred from denied search or a renamed root
  it('holds when a witnessed parent cannot be searched or the fixture root moves', () => {
    const f = fixture();
    const closure = f.capture();
    expect(closure?.current()).toBe(true);
    chmodSync(f.codex, 0);
    try {
      expect(closure?.current()).toBe(false);
      // root can open mode-zero directories, but not an unprivileged supervisor
      if (process.getuid?.() !== 0) expect(f.capture()).toBeUndefined();
    } finally { chmodSync(f.codex, 0o700); }
    const next = f.capture();
    expect(next?.current()).toBe(true);
    const moved = `${f.root}-moved`;
    renameSync(f.root, moved);
    roots.push(moved);
    expect(next?.current()).toBe(false);
    expect(f.capture()).toBeUndefined();
  });
});
