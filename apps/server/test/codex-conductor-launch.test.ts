import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compileCodexConductorLaunch, codexConductorFeatureInventory } from '../src/adapters/codex-conductor-launch.js';
import { compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import type { SandboxSettings } from '../src/adapters/types.js';
import { codexConductorSandboxTransition } from '../src/transports/codex-conductor-sandbox-transition.js';

let root: string;
let cwd: string;

// keep all compiler inputs synthetic and unrelated to host account state
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'rac-codex-launch-'));
  cwd = join(root, 'project');
  for (const name of ['project', 'operator', 'private', 'private/home', 'private/tmp', 'extra']) await mkdir(join(root, name), { mode: 0o700 });
});

// remove only this bounded fixture allocation
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

// include a future feature to verify capability discovery rather than a version allowlist
function input(settings: Partial<SandboxSettings> = {}, sandboxed = true) {
  return { cwd, model: { model: 'fixture-model', effort: 'high' }, toolMode: 'direct' as const,
    providerOrigins: ['https://provider.example.test:443', 'wss://provider.example.test:443'],
    featureInventory: ['shell_tool stable true', 'unified_exec stable true', 'view_image stable true',
      'default_mode_request_user_input stable false', 'network_proxy experimental false', 'code_mode_host stable true', 'future_unknown_feature stable true'].join('\n'),
    policy: compileCodexConductorPolicy({ allowedDomains: ['example.test'], deniedDomains: [], allowWrite: [], denyWrite: [], denyRead: [], env: [], ...settings }, {
      cwd, operatorHome: join(root, 'operator'), roleHome: '/role/home', tempDirectory: '/role/tmp',
      namespaceStorage: { roleHomeSource: join(root, 'private/home'), tempDirectorySource: join(root, 'private/tmp') },
      privatePaths: [join(root, 'private')], protectedRoots: [], readOnlyPaths: [], commandEnvironment: {}, sandboxed
    }) };
}

// the renderer never takes ordinary adapter args, setup or ambient process credentials
describe('Codex Conductor closed launch renderer', () => {
  // inherited capability bytes come only from compiled modes and canonical native profile rows
  it('binds exact cold transition selectors and both typed native profiles', () => {
    const previous = compileCodexConductorLaunch(input({ denyRead: [join(cwd, '\u{10000}'), join(cwd, '\uE000')] }));
    const next = compileCodexConductorLaunch(input({}, false));
    const scope = { threadId: '12345678-1234-1234-1234-123456789abc',
      holderId: '22345678-1234-1234-1234-123456789abc', restoreGeneration: '32345678-1234-1234-1234-123456789abc' };
    const transition = codexConductorSandboxTransition({ previous, next, ...scope });
    const payload = JSON.parse(transition.payload);
    expect(payload).toMatchObject({ schema: 'rac-codex-sandbox-transition/v1', ...scope, ...transition.request,
      previousPermissionProfile: { type: 'managed', network: 'enabled' }, nextPermissionProfile: { type: 'managed', network: 'enabled' },
      previousNetworkProxy: true, nextNetworkProxy: false });
    // astral and bmp selectors retain native byte ordering under exact typed equality
    expect(payload.previousPermissionProfile.file_system.entries).toEqual(Object.entries(previous.native.profile.filesystem)
      .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(([path, access]) => ({ access,
        path: path === ':root' ? { type: 'special', value: { kind: 'root' } } : { type: 'path', path } })));
    expect(Object.keys(transition.request).sort()).toEqual(['holderId', 'nextPolicySha256', 'previousPolicySha256', 'restoreGeneration']);
    expect(() => codexConductorSandboxTransition({ previous, next: previous, ...scope })).toThrow();
    expect(() => codexConductorSandboxTransition({ previous: { ...previous }, next, ...scope })).toThrow();
    expect(() => codexConductorSandboxTransition({ previous, next, ...scope, threadId: 'ordinary-label' })).toThrow();
  });

  // direct command egress never removes the separate provider allowlist or protective mounts
  it('uses explicit opt-out only for the named managed command profile', () => {
    const enabled = compileCodexConductorLaunch(input());
    const off = compileCodexConductorLaunch(input({}, false));
    expect(off.native.profile.filesystem['/tmp']).toBe('write');
    expect(off.native.profile.network.enabled).toBe(true);
    expect(off.native.features.network_proxy).toBe(false);
    expect(off.applicationEgress).toBe(enabled.applicationEgress);
    expect(off.requirements).toBe(enabled.requirements);
    expect(off.hiddenPaths).toEqual(enabled.hiddenPaths);
  });

  // discovery explicitly closes even capabilities newer than the current build
  it('disables unselected discovered features and renders exact encrypted provider routes', () => {
    const result = compileCodexConductorLaunch(input());
    expect(result.config).toContain('"future_unknown_feature" = false');
    expect(result.config).toContain('"network_proxy" = true');
    expect(result.config).toContain('"shell_tool" = true');
    expect(result.config).toContain('"default_mode_request_user_input" = true');
    expect(result.config).toContain('"code_mode_host" = false');
    expect(result.config).toContain('[cloud.skills]\nenabled = false');
    expect(result.config).toContain('[agents]\nenabled = false');
    expect(result.config).toContain('model_reasoning_effort = "high"');
    expect(result.config).not.toContain('sandbox_mode');
    expect(result.args).toEqual(['app-server', '--strict-config', '--ignore-project-config', '--listen', 'stdio://']);
    expect(JSON.parse(result.applicationEgress)).toEqual({ schema: 'codex-application-egress/v1',
      origins: ['https://provider.example.test:443', 'wss://provider.example.test:443'] });
    expect(result.requirements).toContain('"provider.example.test" = "allow"');
    expect(result.hiddenPaths).toContain(join(cwd, '.codex'));
    expect(result.hiddenPaths).toContain(join(cwd, '.agents'));
    expect(result.hiddenPaths).toContain(join(cwd, '.mcp.json'));
    expect(result.hiddenPaths).not.toContain(join(root, 'operator/.codex'));
  });

  // synthetic loopback grants must not be promoted to a host-network launch
  it.each(['localhost', '127.0.0.1', '10.0.0.1'])('rejects a local command-domain grant %s', domain => {
    expect(() => compileCodexConductorLaunch(input({ allowedDomains: [domain] }))).toThrow('private endpoint');
  });

  // the process helper route cannot silently fall back to embedded model execution
  it('selects code mode only through a pinned sibling with fallback disabled', () => {
    const result = compileCodexConductorLaunch({ ...input(), toolMode: 'code-mode-only' });
    expect(result.config).toContain('[features.code_mode_host]\nenabled = true\ndisable_in_process_fallback = true');
    expect(result.config).not.toContain('"code_mode_host" =');
    expect(result.args.join(' ')).not.toContain('--code-mode-host');
  });

  // named permissions cannot grant an unmounted writable directory on this minimal topology
  it('refuses extra writable roots rather than silently making them readonly', () => {
    expect(() => compileCodexConductorLaunch(input({ allowWrite: [join(root, 'extra')] }))).toThrow('policy mounts');
  });

  // exact rule and source projections remain immutable from compilation to launch
  it('requires a minted policy despite a frozen, structurally identical copy', () => {
    const value = input();
    const { policy } = value;
    for (const record of [policy, policy.nativeProfile, policy.nativeProfile.filesystem, policy.nativeProfile.network, policy.nativeProfile.network.domains,
      policy.commandEnvironment, policy.allowedDomains, policy.sourceMasks, policy.denyReadPaths, policy.readOnlyPaths, policy.writeRoots]) expect(Object.isFrozen(record)).toBe(true);
    const copies = [
      { ...policy },
      { ...policy, rootToml: 'default_permissions = ":danger-full-access"\n' },
      { ...policy, profileToml: policy.profileToml + '\n[mcp_servers.synthetic]\ncommand = "fixture"\n' },
      { ...policy, sourceMasks: Object.freeze([]) },
    ];
    for (const copy of copies) expect(() => compileCodexConductorLaunch({ ...value, policy: Object.freeze(copy) })).toThrow('independently compiled');
  });

  // source-approved future selectors remain quoted data instead of compiler enum members
  it.each(['none', 'future-effort', undefined])('renders an opaque catalog model and effort %s', effort => {
    const model = { model: 'vendor/model"revision\\next', ...(effort === undefined ? {} : { effort }) };
    const launch = compileCodexConductorLaunch({ ...input(), model });
    expect(launch.config.split('\n')[0]).toBe(`model = ${JSON.stringify(model.model)}`);
    expect(launch.native).toMatchObject({ model: model.model, effort: effort ?? null });
    // omission stays absent rather than selecting a known default
    if (effort === undefined) expect(launch.config).not.toContain('model_reasoning_effort');
    else expect(launch.config).toContain(`model_reasoning_effort = ${JSON.stringify(effort)}\n`);
  });

  // catalog literals cannot carry line breaks or invalid unicode
  it.each(['', ' padded', 'bad\nmodel', 'bad\0model', 'bad\uD800model', 'x'.repeat(257)])('rejects unsafe or oversized catalog literals', id => {
    expect(() => compileCodexConductorLaunch({ ...input(), model: { model: id } })).toThrow('model selection');
    expect(() => compileCodexConductorLaunch({ ...input(), model: { model: 'vendor/model', effort: id } })).toThrow('model selection');
  });

  // no caller-controlled address form can bypass the immutable origin ceiling
  it.each(['https://provider.example.test', 'http://provider.example.test:443', 'https://127.0.0.1:443',
    'https://localhost:443', 'https://x.localhost:443', 'https://127.1:443', 'https://provider.example.test:443/path',
    'https://user@provider.example.test:443', 'https://provider.example.test:443?q=1', 'https://provider.example.test:443#x',
    'https://provider.example.test.:443', 'https://*.example.test:443'])('refuses ambiguous provider origin %s', origin => {
    expect(() => compileCodexConductorLaunch({ ...input(), providerOrigins: [origin] })).toThrow('provider route');
  });

  // a missing prerequisite does not activate another tool family
  it.each(['shell_tool', 'unified_exec', 'view_image', 'network_proxy', 'default_mode_request_user_input'])('refuses missing native capability %s', name => {
    const value = input();
    expect(() => compileCodexConductorLaunch({ ...value,
      featureInventory: value.featureInventory.split('\n').filter(line => !line.startsWith(name + ' ')).join('\n') })).toThrow('native capability');
  });

  // malformed discovery cannot leave a default feature enabled
  it.each(['', 'garbage', 'a stable true\na stable false', 'feature stable yes', 'feature\u0000 stable true'])('rejects malformed inventory', inventory => {
    expect(() => codexConductorFeatureInventory(inventory)).toThrow();
  });

  // fingerprints cover configuration semantics without depending on input row order
  it('canonicalizes discovery and origin ordering', () => {
    const value = input();
    expect(compileCodexConductorLaunch({ ...value, featureInventory: value.featureInventory.split('\n').reverse().join('\n'),
      providerOrigins: [...value.providerOrigins].reverse() })).toEqual(compileCodexConductorLaunch(value));
  });
});
