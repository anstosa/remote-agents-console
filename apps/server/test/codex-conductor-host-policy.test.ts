import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { codexConductorLaunchPolicyDigest, compileCodexConductorLaunch, isCompiledCodexConductorLaunch } from '../src/adapters/codex-conductor-launch.js';
import { codexConductorPolicySource, compileCodexConductorPolicy, isCompiledCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { bindCodexConductorHostBootstrapDescriptor, type CodexConductorBootstrapDescriptor } from '../src/transports/codex-conductor-host-bootstrap.js';
import { codexConductorCatalogFingerprint } from '../src/transports/codex-conductor-holder.js';
import { openCodexConductorHostPolicy } from '../src/transports/codex-conductor-host-policy.js';

const roots: string[] = [];

// fingerprint only bounded actual synthetic file inputs
const sha = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

// reserve only independently owned isolated host filesystem coordinates
async function fixture() {
  const root = await mkdtemp('/tmp/rac-host-policy-');
  roots.push(root);
  // every directory used as a local compilation source is real, not a mocked filesystem label
  const dir = async (name: string) => {
    const path = join(root, name);
    await mkdir(path, { mode: 0o700 });
    const current = await lstat(path, { bigint: true });
    return { path, device: String(current.dev), inode: String(current.ino), uid: Number(current.uid) };
  };
  const cwd = await dir('workspace');
  const operator = await dir('operator');
  const allocation = await dir('main');
  const homeSource = await dir('main/home');
  const tempSource = await dir('main/temp');
  const holderDirectory = await dir('main/native');
  const permitDirectory = await dir('main/answers');
  await dir('main/inputs');
  const watchRoot = await dir('watch');
  const watchHome = await dir('watch/home');
  const watchTemp = await dir('watch/temp');
  const policy = compileCodexConductorPolicy({ allowedDomains: ['api.example.test'], deniedDomains: [], allowWrite: [],
    denyWrite: [join(cwd.path, 'readonly')], denyRead: [join(cwd.path, 'hidden')], env: ['FIXTURE'] }, {
    cwd: cwd.path, operatorHome: operator.path, roleHome: '/role/home', tempDirectory: '/role/tmp',
    namespaceStorage: { roleHomeSource: homeSource.path, tempDirectorySource: tempSource.path },
    privatePaths: [allocation.path], protectedRoots: [], readOnlyPaths: [],
    commandEnvironment: { FIXTURE: 'explicit fixture value', OPENAI_API_KEY: 'SYNTHETIC_UNSELECTED_SECRET', UNSELECTED: 'synthetic ambient value' },
  });
  const launch = compileCodexConductorLaunch({ cwd: cwd.path, model: { model: 'fixture-model', effort: 'high' }, policy, toolMode: 'direct',
    providerOrigins: ['https://provider.example.test:443'],
    featureInventory: ['shell_tool stable true', 'unified_exec stable true', 'view_image stable true',
      'default_mode_request_user_input stable false', 'network_proxy experimental false', 'code_mode_host stable true'].join('\n') });
  // the fixture never executes the placeholder selected program
  const file = async (name: string, value: string) => {
    const path = join(root, 'main/inputs', name);
    await writeFile(path, value, { mode: 0o600, flag: 'wx' });
    const current = await lstat(path, { bigint: true });
    return { path, device: String(current.dev), inode: String(current.ino), sha256: sha(value) };
  };
  const descriptor: CodexConductorBootstrapDescriptor = {
    schema: 'rac-codex-conductor-host-bootstrap/v1', scope: { instanceId: 'fixture-instance', ownerAgentId: 'fixture-agent',
      placeId: 'project:/workspace', projectId: 'fixture-project', holderId: 'fixture-holder', generation: 'fixture-generation' },
    holderDirectory, permitDirectory,
    containment: { program: await file('program', 'unused fixture image'), config: await file('config', launch.config),
      requirements: await file('requirements', launch.requirements), egress: await file('egress', launch.applicationEgress),
      cwd, homeSource, tempSource, readOnlyPaths: [...launch.readOnlyPaths], hiddenPaths: [...launch.hiddenPaths], network: 'host-managed-provider' },
    qualification: { evidenceSha256: '1'.repeat(64), policySha256: codexConductorLaunchPolicyDigest(launch), accountDigest: '2'.repeat(64),
      catalogSha256: codexConductorCatalogFingerprint([]) },
    selection: { kind: 'start', model: launch.native.model, modelProvider: 'openai', developerInstructions: 'Synthetic host policy only' },
    approvedCatalog: [], roleLaunch: { ...launch.source!, providerOrigins: [...launch.source!.providerOrigins],
      model: launch.native.model, effort: launch.native.effort },
  };
  const binding = bindCodexConductorHostBootstrapDescriptor(descriptor);
  const witness = { current: true };
  // product integration separately supplies the actual process and source lifetime check
  const current = (): boolean => witness.current;
  return { root, cwd, policy, launch, descriptor, binding, current, witness,
    override: { privateRoot: watchRoot.path, roleHomeSource: watchHome.path, tempDirectorySource: watchTemp.path } };
}

// remove only the bounded test allocations
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// brand comes from a real local compile against exact source bytes, not the serialized launch
it('recompiles the same Main policy and exact launch without ambient environment', async () => {
  const f = await fixture();
  const host = openCodexConductorHostPolicy(f);
  expect(host).toBeDefined();
  expect(isCompiledCodexConductorPolicy(host?.policy)).toBe(true);
  expect(isCompiledCodexConductorLaunch(host?.launch)).toBe(true);
  expect(host?.policy).toEqual(f.policy);
  expect(host?.policy).not.toBe(f.policy);
  expect(host?.launch).toEqual(f.launch);
  expect(host?.launch).not.toBe(f.launch);
  expect(host?.policy.commandEnvironment).toEqual(f.policy.commandEnvironment);
  expect(JSON.stringify(host?.launch)).not.toContain('SYNTHETIC_UNSELECTED_SECRET');
  expect(JSON.stringify(host?.launch)).not.toContain('synthetic ambient value');
  expect(codexConductorPolicySource(host?.policy)?.sha256).toBe(f.descriptor.roleLaunch?.policy.sha256);
  expect(openCodexConductorHostPolicy({ ...f, binding: { ...f.binding } })).toBeUndefined();
  expect(openCodexConductorHostPolicy({ ...f, binding: Object.freeze({ ...f.binding, descriptorSha256: '3'.repeat(64) }) })).toBeUndefined();
});

// every reconstructed semantic choice must agree with the independently sealed binding and pinned files
it.each(['missing', 'model/provider', 'model/config', 'policy digest', 'read-only paths', 'hidden paths', 'namespace storage', 'unhashed config'] as const)(
  'holds an independently rebound descriptor with mismatched %s', async change => {
    const f = await fixture();
    const descriptor = structuredClone(f.descriptor);
    const roleLaunch = descriptor.roleLaunch!;
    const selected = descriptor.selection;
    // use the actual strict binder so these cases test reconciliation rather than a malformed object shape
    const changed = change === 'missing' ? { ...descriptor, roleLaunch: undefined }
      : change === 'model/provider' ? { ...descriptor, selection: { ...selected, modelProvider: 'foreign' } }
      : change === 'model/config' ? { ...descriptor, roleLaunch: { ...roleLaunch, model: 'foreign-model' }, selection: { ...selected, model: 'foreign-model' } }
      : change === 'policy digest' ? { ...descriptor, qualification: { ...descriptor.qualification, policySha256: '3'.repeat(64) } }
      : change === 'read-only paths' ? { ...descriptor, containment: { ...descriptor.containment, readOnlyPaths: [] } }
      : change === 'hidden paths' ? { ...descriptor, containment: { ...descriptor.containment, hiddenPaths: [] } }
      : change === 'namespace storage' ? { ...descriptor, containment: { ...descriptor.containment, homeSource: {
        ...descriptor.containment.homeSource, path: f.override.roleHomeSource } } }
      : { ...descriptor, containment: { ...descriptor.containment, config: { ...descriptor.containment.config, sha256: '3'.repeat(64) } } };
    const candidate = bindCodexConductorHostBootstrapDescriptor(changed);
    expect(openCodexConductorHostPolicy({ binding: candidate, current: f.current })).toBeUndefined();
  },
);

// actual files and directory generations still matter after the producer fixed exact digests
it('refuses actual file mutation, aliases, and a replacement place', async () => {
  const f = await fixture();
  const config = f.descriptor.containment.config.path;
  const egress = f.descriptor.containment.egress.path;
  const bytes = await readFile(config);
  await writeFile(config, Buffer.from(bytes.map((value, i) => i === 0 ? value ^ 1 : value)));
  expect(openCodexConductorHostPolicy(f)).toBeUndefined();
  await writeFile(config, bytes);
  await rename(egress, egress + '.original');
  await symlink(egress + '.original', egress);
  expect(openCodexConductorHostPolicy(f)).toBeUndefined();
  await rm(egress);
  await rename(egress + '.original', egress);
  await rename(f.cwd.path, f.cwd.path + '.original');
  await mkdir(f.cwd.path);
  expect(openCodexConductorHostPolicy(f)).toBeUndefined();
});

// a separate watch recompiles policy rather than reusing a main storage brand or copied digest
it('derives only a fresh private Watch mask and loses admission on actual source or witness drift', async () => {
  const f = await fixture();
  const host = openCodexConductorHostPolicy(f)!;
  const watch = host.watchPolicy(f.override)!;
  expect(isCompiledCodexConductorPolicy(watch)).toBe(true);
  expect(watch).not.toBe(host.policy);
  expect(watch.nativeProfile).toEqual({ ...host.policy.nativeProfile, filesystem: {
    ...host.policy.nativeProfile.filesystem, [f.override.privateRoot]: 'deny',
  } });
  expect(watch.commandEnvironment).toEqual(host.policy.commandEnvironment);
  expect(watch.denyReadPaths).toContain(join(f.root, 'main'));
  const alias = join(f.override.privateRoot, 'alias');
  await symlink(f.override.roleHomeSource, alias);
  expect(host.watchPolicy({ ...f.override, roleHomeSource: alias })).toBeUndefined();
  await chmod(f.override.privateRoot, 0o755);
  expect(host.watchPolicy(f.override)).toBeUndefined();
  await chmod(f.override.privateRoot, 0o700);
  f.witness.current = false;
  expect(host.watchPolicy(f.override)).toBeUndefined();
  expect(openCodexConductorHostPolicy(f)).toBeUndefined();
  f.witness.current = true;
  const config = f.descriptor.containment.config.path;
  const before = await readFile(config);
  await delay(5);
  await writeFile(config, before);
  // even a same-byte rewrite cannot preserve this prior factory's pinned file generation
  expect(host.watchPolicy(f.override)).toBeUndefined();
});

// hold if the independent source witness withdraws during the factory or watch compilation
it('never returns compiler capabilities across a withdrawn source check', async () => {
  const f = await fixture();
  let checks = 0;
  expect(openCodexConductorHostPolicy({ ...f, current: () => ++checks < 3 })).toBeUndefined();
  expect(checks).toBe(3);
  let remaining = Infinity;
  const host = openCodexConductorHostPolicy({ ...f, current: () => remaining-- > 0 })!;
  remaining = 2;
  expect(host.watchPolicy(f.override)).toBeUndefined();
});
