import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertContainedCodexConductorEgress, codexConductorPermissionProfile, codexConductorPolicySource, compileCodexConductorPolicy,
  compileCodexConductorPolicySource, isCompiledCodexConductorPolicy, readCodexConductorPolicySource, type CodexConductorPolicyScope, type CodexConductorPolicySource } from '../src/adapters/codex-conductor-policy.js';
import type { SandboxSettings } from '../src/adapters/types.js';

let root: string;
let scope: CodexConductorPolicyScope;

// build a private path view without using an operator profile or real credentials
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'rac-codex-policy-')));
  const parts = ['place', 'home', 'role', 'tmp', 'controller', 'runtime'];
  await Promise.all(parts.map(part => mkdir(join(root, part))));
  scope = { cwd: join(root, 'place'), operatorHome: join(root, 'home'), roleHome: join(root, 'role'), tempDirectory: join(root, 'tmp'),
    privatePaths: [join(root, 'controller')], readOnlyPaths: [], protectedRoots: [join(root, 'runtime')],
    commandEnvironment: { FIXTURE: 'explicit "value"', RAC_SESSION_SECRET: 'synthetic-only' } };
});

// remove only the test allocation
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

// each test selects only the policy inputs it exercises
function settings(override: Partial<SandboxSettings> = {}): SandboxSettings {
  return { allowedDomains: [], deniedDomains: [], allowWrite: [], denyWrite: [], denyRead: [], env: [], ...override };
}

describe('codex conductor policy compiler', () => {
  // opt-out is confined to the inner workspace and direct command sockets
  it('removes optional restrictions without removing private role and console boundaries', () => {
    const authored = settings({ deniedDomains: ['*'], denyRead: [join(scope.cwd, 'optional')], denyWrite: [join(scope.cwd, 'locked')] });
    const required = { ...scope, readOnlyPaths: [join(scope.cwd, 'console')] };
    const on = compileCodexConductorPolicy(authored, required);
    expect(codexConductorPolicySource(compileCodexConductorPolicy(authored, { ...required, sandboxed: true })))
      .toEqual(codexConductorPolicySource(on));
    const off = compileCodexConductorPolicy(authored, { ...required, sandboxed: false });
    expect(off.networkProxy).toBe(false);
    expect(off.nativeProfile.network).toMatchObject({ enabled: true, domains: {} });
    expect(off.nativeProfile.filesystem).toMatchObject({ ':root': 'read', '/tmp': 'write', '/proc': 'deny', [scope.roleHome]: 'deny',
      [scope.privatePaths[0]!]: 'deny', [required.readOnlyPaths[0]!]: 'read' });
    expect(off.nativeProfile.filesystem).not.toHaveProperty([join(scope.cwd, 'optional')]);
    expect(off.nativeProfile.filesystem).not.toHaveProperty([join(scope.cwd, 'locked')]);
    expect(off.sourceMasks).toEqual(on.sourceMasks);
    expect(off.writeRoots).toEqual(on.writeRoots);
    expect(compileCodexConductorPolicySource(codexConductorPolicySource(off))).toEqual(off);
  });

  // named policy must not coexist with a legacy global sandbox selection
  it('renders isolated named policy and explicitly selected command settings', () => {
    const value = compileCodexConductorPolicy(settings({ allowedDomains: ['*.Example.test', 'shared.test'], deniedDomains: ['shared.test'], env: ['FIXTURE'] }), scope);
    expect(value.name).toBe(codexConductorPermissionProfile);
    expect(value.rootToml).toBe('default_permissions = "rac-conductor"\napproval_policy = "never"\nallow_login_shell = false\n');
    expect(value.networkProxy).toBe(true);
    expect(value.profileToml).toContain('"*.example.test" = "allow"');
    expect(value.profileToml).toContain('"shared.test" = "deny"');
    expect(value.profileToml).not.toContain('"shared.test" = "allow"');
    expect(value.profileToml).toContain('allow_local_binding = false');
    expect(value.profileToml).toContain('allow_upstream_proxy = false');
    expect(value.profileToml).toContain('dangerously_allow_all_unix_sockets = false');
    expect(value.profileToml).toContain('"FIXTURE" = "explicit \\"value\\""');
    expect(value.profileToml).not.toContain('synthetic-only');
    expect(value.writeRoots).toEqual([scope.cwd, scope.tempDirectory]);
    expect(value.denyReadPaths).toContain(scope.roleHome);
    expect(value.denyReadPaths).toContain(join(scope.operatorHome, '.codex'));
    expect(value.denyReadPaths).toContain(join(root, 'controller'));
    expect(value.readOnlyPaths).toContain(join(scope.cwd, '.git'));
    expect(value.readOnlyPaths).toContain(join(scope.cwd, '.codex'));
  });

  // order and duplicates do not change the rendered profile identity
  it('renders deterministically', () => {
    const first = settings({ allowedDomains: ['z.test', 'a.test'], denyRead: [join(root, 'z'), join(root, 'a')] });
    const second = settings({ allowedDomains: ['a.test', 'z.test', 'a.test'], denyRead: [join(root, 'a'), join(root, 'z')] });
    expect(compileCodexConductorPolicy(first, scope)).toEqual(compileCodexConductorPolicy(second, scope));
  });

  // narrower read-only rules never reopen a denied directory
  it('projects full denial over nested read-only paths', () => {
    const denied = join(scope.cwd, 'data');
    const child = join(denied, 'config');
    const value = compileCodexConductorPolicy(settings({ denyRead: [denied], denyWrite: [child] }), scope);
    expect(value.profileToml).toContain(`${JSON.stringify(denied)} = "deny"`);
    expect(value.profileToml).not.toContain(`${JSON.stringify(child)} = "read"`);
  });

  // native strips port restrictions and cannot safely compile such a policy
  it.each(['example.test:443', 'http://example.test', 'api?.example.test', '*.test', '**.example.test', 'example.test.'])('refuses unsupported domain rule %s', host => {
    expect(() => compileCodexConductorPolicy(settings({ allowedDomains: [host] }), scope)).toThrow('network rule');
    expect(() => compileCodexConductorPolicy(settings({ deniedDomains: [host] }), scope)).toThrow('network rule');
  });

  // empty or explicitly denied egress never turns into a network-enabled profile
  it('restricts the native network on empty and deny-all policies', () => {
    const empty = compileCodexConductorPolicy(settings(), scope);
    const denyAll = compileCodexConductorPolicy(settings({ allowedDomains: ['example.test'], deniedDomains: ['*'] }), scope);
    expect(empty.networkProxy).toBe(false);
    expect(denyAll.networkProxy).toBe(false);
    expect(denyAll.profileToml).toContain('enabled = false');
  });

  // controls and credentials cannot be serialized as shell configuration
  it.each(['CODEX_HOME', 'OPENAI_API_KEY', 'RAC_SESSION_SECRET', 'LD_PRELOAD', 'BASH_ENV', 'HTTP_PROXY', 'GH_TOKEN'])('refuses protected command variable %s', name => {
    expect(() => compileCodexConductorPolicy(settings({ env: [name] }), scope)).toThrow('environment variable unsupported');
  });

  // glob snapshots and lexical traversal cannot prove a persistent deny
  it.each(['~/../escape', '~/a//b', '~/nested/**/secrets', '~/a/./b'])('refuses an ambiguous policy path %s', value => {
    expect(() => compileCodexConductorPolicy(settings({ denyRead: [value] }), scope)).toThrow('exact canonical paths');
  });

  // aliases to a protected inode are not accepted as independent rules
  it('refuses symlink and hard-link rules', async () => {
    const alias = join(root, 'alias');
    await symlink(scope.roleHome, alias);
    expect(() => compileCodexConductorPolicy(settings({ allowWrite: [alias] }), scope)).toThrow('aliased');
    const file = join(root, 'file');
    const duplicate = join(root, 'duplicate');
    await writeFile(file, 'synthetic');
    await link(file, duplicate);
    expect(() => compileCodexConductorPolicy(settings({ denyRead: [duplicate] }), scope)).toThrow('aliased');
  });

  // do not grant a broad ancestor or a more-specific exception under operator denies
  it('refuses overlapping write roots', () => {
    expect(() => compileCodexConductorPolicy(settings({ allowWrite: [root] }), scope)).toThrow('overlaps protected state');
    expect(() => compileCodexConductorPolicy(settings({ allowWrite: [scope.roleHome] }), scope)).toThrow('overlaps protected state');
    expect(() => compileCodexConductorPolicy(settings({ denyWrite: [scope.cwd] }), scope)).toThrow('overlaps protected state');
    expect(() => compileCodexConductorPolicy(settings({ repositories: [join(scope.cwd, 'other')] }), scope)).toThrow('overlaps protected state');
  });

  // compilation may read path identities but never prepares a Git repository
  it('projects exact Git directions without creating placeholder files', async () => {
    const git = join(scope.cwd, '.git');
    await mkdir(git);
    const value = compileCodexConductorPolicy(settings(), { ...scope, git: { directory: git, commonDirectory: git } });
    expect(value.readOnlyPaths).toContain(join(git, 'config'));
    expect(value.readOnlyPaths).toContain(join(git, 'commondir'));
    expect(value.writeRoots).toContain(git);
    await expect(realpath(join(git, 'commondir'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // the native view can project private state without exposing its source in the workspace
  it('projects attested role storage onto fixed guest paths and masks its workspace source', async () => {
    const storage = join(scope.cwd, '.data');
    const namespaceStorage = { roleHomeSource: join(storage, 'role'), tempDirectorySource: join(storage, 'tmp') };
    await mkdir(storage, { mode: 0o700 });
    await mkdir(namespaceStorage.roleHomeSource, { mode: 0o700 });
    await mkdir(namespaceStorage.tempDirectorySource, { mode: 0o700 });
    const projected = { ...scope, roleHome: '/role/home', tempDirectory: '/role/tmp', namespaceStorage,
      privatePaths: [...scope.privatePaths, storage], protectedRoots: [...scope.protectedRoots, storage] };
    const value = compileCodexConductorPolicy(settings(), projected);
    expect(value.writeRoots).toEqual(['/role/tmp', scope.cwd]);
    expect(value.denyReadPaths).toContain(storage);
    expect(value.denyReadPaths).toContain('/role/home');
    expect(value.profileToml).not.toContain(namespaceStorage.roleHomeSource);
    expect(() => compileCodexConductorPolicy(settings(), { ...projected, privatePaths: scope.privatePaths })).toThrow('source mask unavailable');
    expect(() => compileCodexConductorPolicy(settings(), { ...projected, roleHome: '/some/home' })).toThrow('targets unavailable');
  });
});

describe('contained codex conductor host egress', () => {
  // the real topology cannot opt in to private routes claimed by literal rules
  it.each(['localhost', 'api.localhost', '*.api.localhost', '127.0.0.1', '0x7f.0.0.1', '10.0.0.4', '172.24.6.5', '169.254.169.254', '192.168.0.1', '100.64.0.1', '0.0.0.0'])('rejects private allowed selector %s', host => {
    expect(() => assertContainedCodexConductorEgress({ allowedDomains: [host] })).toThrow('private endpoint');
  });

  // the blocked native listener keeps ordinary DNS rules without asserting DNS proof
  it('preserves public host rules and the separate synthetic loopback test policy', () => {
    expect(() => assertContainedCodexConductorEgress({ allowedDomains: ['api.example.test', '*.example.test', '8.8.8.8'] })).not.toThrow();
    expect(compileCodexConductorPolicy(settings({ allowedDomains: ['127.0.0.2'] }), scope).profileToml).toContain('"127.0.0.2" = "allow"');
  });
});

// construct a canonical-looking digest for tests of the independent strict data boundary
function resign(input: Omit<CodexConductorPolicySource, 'sha256'>): CodexConductorPolicySource {
  const row = { schema: input.schema, settings: input.settings, scope: input.scope };
  return { ...row, sha256: createHash('sha256').update(JSON.stringify(row)).digest('hex') };
}

// create genuine separate namespace sources under one exact private parent
async function privateStorage(name: string) {
  const privateRoot = join(root, name);
  const roleHomeSource = join(privateRoot, 'profile');
  const tempDirectorySource = join(privateRoot, 'temp');
  await mkdir(privateRoot, { mode: 0o700 });
  await mkdir(roleHomeSource, { mode: 0o700 });
  await mkdir(tempDirectorySource, { mode: 0o700 });
  return { privateRoot, roleHomeSource, tempDirectorySource };
}

describe('sealed codex conductor policy source', () => {
  // the source owns a defensive snapshot and never retains the ambient environment
  it('exports only an actual compiler-owned policy and its filtered command environment', () => {
    const actual = settings({ allowWrite: [], denyRead: ['~/.fixture-private'], env: ['FIXTURE', 'MISSING_ALLOWED'] });
    const environment: NodeJS.ProcessEnv = { ...scope.commandEnvironment, UNUSED_ORDINARY_VAR: 'unselected-unserialized' };
    const selected = { ...scope, commandEnvironment: environment, privatePaths: [...scope.privatePaths, '~/.fixture-role'] };
    const compiler = compileCodexConductorPolicy(actual, selected);
    const source = codexConductorPolicySource(compiler)!;
    expect(source.settings).toEqual(actual);
    expect(source.scope.privatePaths).toContain(join(scope.operatorHome, '.fixture-role'));
    expect(source.scope.commandEnvironment).toEqual(compiler.commandEnvironment);
    expect(JSON.stringify(source)).not.toContain('RAC_SESSION_SECRET');
    expect(JSON.stringify(source)).not.toContain('synthetic-only');
    expect(JSON.stringify(source)).not.toContain('unselected-unserialized');
    expect(source.scope.commandEnvironment).not.toHaveProperty('MISSING_ALLOWED');
    expect(source.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(Object.isFrozen(source)).toBe(true);
    expect(Object.isFrozen(source.settings.denyRead)).toBe(true);
    expect(Object.isFrozen(source.scope.privatePaths)).toBe(true);
    expect(Object.isFrozen(source.scope.commandEnvironment)).toBe(true);
    expect(codexConductorPolicySource({ ...compiler })).toBeUndefined();
    expect(codexConductorPolicySource(JSON.parse(JSON.stringify(compiler)))).toBeUndefined();
    expect(codexConductorPolicySource(new Proxy(compiler, {}))).toBeUndefined();
    expect(isCompiledCodexConductorPolicy(source)).toBe(false);
    environment.FIXTURE = 'mutated fixture value';
    actual.denyRead.push(join(root, 'later'));
    expect(source.settings.denyRead).toEqual(['~/.fixture-private']);
    expect(source.scope.commandEnvironment.FIXTURE).toBe('explicit "value"');
    expect(codexConductorPolicySource(compiler)).toBe(source);
  });

  // explicit locale selection keeps the existing compiler behavior without reopening shell or path defaults
  it('retains an explicitly admitted locale in the actual filtered environment', () => {
    const compiled = compileCodexConductorPolicy(settings({ env: ['LANG'] }), { ...scope,
      commandEnvironment: { ...scope.commandEnvironment, LANG: 'en_US.UTF-8', HOME: '/not-authorized' } });
    const source = codexConductorPolicySource(compiled)!;
    expect(source.scope.commandEnvironment.LANG).toBe('en_US.UTF-8');
    expect(source.scope.commandEnvironment.HOME).toBe(scope.roleHome);
    expect(compileCodexConductorPolicySource(JSON.parse(JSON.stringify(source)))).toEqual(compiled);
  });

  // a json copy is recompilation input rather than native effective policy evidence
  it('recompiles the same policy and produces a deterministic canonical digest', () => {
    const authored = settings({ allowedDomains: ['*.Example.test', 'shared.test'], deniedDomains: ['shared.test'], env: ['FIXTURE'] });
    const policy = compileCodexConductorPolicy(authored, scope);
    const retained = codexConductorPolicySource(policy)!;
    const wire = JSON.parse(JSON.stringify(retained));
    const next = compileCodexConductorPolicySource({ sha256: wire.sha256, scope: { ...wire.scope, commandEnvironment: {
      FIXTURE: wire.scope.commandEnvironment.FIXTURE, LANG: 'C.UTF-8', TMPDIR: scope.tempDirectory, SHELL: '/bin/bash', PATH: '/usr/bin:/bin', HOME: scope.roleHome,
    } }, schema: wire.schema, settings: wire.settings });
    expect(isCompiledCodexConductorPolicy(next)).toBe(true);
    expect(next).not.toBe(policy);
    expect(next).toEqual(policy);
    expect(codexConductorPolicySource(next)?.sha256).toBe(retained.sha256);
  });

  // separately selected watch storage only adds a deny while retaining every original policy rule
  it('validates new projected source directories and preserves the original effective profile', async () => {
    const main = await privateStorage('main-private');
    const watch = await privateStorage('watch-private');
    const authored = settings({ env: ['FIXTURE'], allowedDomains: ['api.example.test'], denyWrite: [join(scope.cwd, 'fixture-readonly')] });
    const projected = { ...scope, roleHome: '/role/home', tempDirectory: '/role/tmp',
      namespaceStorage: { roleHomeSource: main.roleHomeSource, tempDirectorySource: main.tempDirectorySource },
      privatePaths: [...scope.privatePaths, main.privateRoot] };
    const compiled = compileCodexConductorPolicy(authored, projected);
    const retained = codexConductorPolicySource(compiled)!;
    const rebuilt = compileCodexConductorPolicySource(retained, watch);
    expect(rebuilt.nativeProfile).toEqual({ ...compiled.nativeProfile,
      filesystem: { ...compiled.nativeProfile.filesystem, [watch.privateRoot]: 'deny' } });
    expect(rebuilt.writeRoots).toEqual(compiled.writeRoots);
    expect(rebuilt.commandEnvironment).toEqual(compiled.commandEnvironment);
    expect(rebuilt.sourceMasks).toEqual(compiled.sourceMasks);
    expect(rebuilt.denyReadPaths).toContain(main.privateRoot);
    expect(codexConductorPolicySource(rebuilt)?.scope.namespaceStorage).toEqual({
      roleHomeSource: watch.roleHomeSource, tempDirectorySource: watch.tempDirectorySource,
    });
    const alias = join(watch.privateRoot, 'alias');
    await symlink(watch.roleHomeSource, alias);
    // an approved byte digest does not authorize a symlink or the existing main profile as watch storage
    expect(() => compileCodexConductorPolicySource(retained, { ...watch, roleHomeSource: alias })).toThrow('aliased');
    expect(() => compileCodexConductorPolicySource(retained, main)).toThrow('policy source unavailable');
    expect(() => compileCodexConductorPolicySource(retained, { ...watch, tempDirectorySource: main.tempDirectorySource })).toThrow('policy source unavailable');
  });

  // a signed-looking digest does not relax type validation or permit injected environment
  it('rejects tampering, unknown fields, inherited or accessor data, reserved keys, and oversized sources', () => {
    const source = codexConductorPolicySource(compileCodexConductorPolicy(settings({ env: ['FIXTURE'] }), scope))!;
    const hostileEnv = { ...source.scope.commandEnvironment, UNSELECTED: 'synthetic only' };
    expect(() => compileCodexConductorPolicySource({ ...source, scope: { ...source.scope, cwd: '/foreign' } })).toThrow('policy source unavailable');
    expect(() => compileCodexConductorPolicySource({ ...source, effectAuthority: true })).toThrow('policy source unavailable');
    expect(() => compileCodexConductorPolicySource(resign({ ...source, scope: { ...source.scope, commandEnvironment: hostileEnv } }))).toThrow('policy source unavailable');
    const reserved = JSON.parse(JSON.stringify(source));
    Object.defineProperty(reserved.scope.commandEnvironment, '__proto__', { enumerable: true, value: 'synthetic only' });
    expect(() => compileCodexConductorPolicySource(resign(reserved))).toThrow('policy source unavailable');
    expect(() => compileCodexConductorPolicySource({ ...source, scope: Object.create(source.scope) })).toThrow('policy source unavailable');
    let accessed = false;
    const accessor = { ...source, get scope() { accessed = true; return source.scope; } };
    expect(() => compileCodexConductorPolicySource(accessor)).toThrow('policy source unavailable');
    expect(accessed).toBe(false);
    expect(() => compileCodexConductorPolicySource(new Proxy(source, { ownKeys() { throw new Error('fixture proxy executed'); } }))).toThrow('policy source unavailable');
    const oversized = Array.from({ length: 70 }, (_value, i) => join(root, `missing-${i}`, ...Array(20).fill('x'.repeat(190))));
    expect(() => compileCodexConductorPolicySource(resign({ ...source, settings: { ...source.settings, denyRead: oversized } }))).toThrow('policy source unavailable');
    const legitimateButOversized = compileCodexConductorPolicy(settings({ denyRead: oversized }), scope);
    expect(isCompiledCodexConductorPolicy(legitimateButOversized)).toBe(true);
    expect(codexConductorPolicySource(legitimateButOversized)).toBeUndefined();
  });

  // changing a previously canonical path on disk cannot be hidden by an unchanged source digest
  it('checks actual filesystem identities during recompilation', async () => {
    const selected = join(root, 'currently-absent');
    const original = compileCodexConductorPolicy(settings({ denyRead: [selected] }), scope);
    const source = codexConductorPolicySource(original)!;
    await symlink(scope.roleHome, selected);
    // descriptor validation alone neither consults the changed path nor creates a policy brand
    const validated = readCodexConductorPolicySource(JSON.parse(JSON.stringify(source)))!;
    expect(validated).toEqual(source);
    expect(Object.isFrozen(validated.scope)).toBe(true);
    expect(isCompiledCodexConductorPolicy(validated)).toBe(false);
    expect(readCodexConductorPolicySource({ ...source, sha256: 'a'.repeat(64) })).toBeUndefined();
    expect(() => compileCodexConductorPolicySource(validated)).toThrow('aliased');
  });
});
