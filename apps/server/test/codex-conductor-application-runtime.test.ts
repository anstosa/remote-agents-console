import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { createCodexConductorBrowserAuthority } from '../src/auth/codex-conductor-answer.js';
import { AuthService } from '../src/auth/service.js';
import { ControlService } from '../src/auth/control.js';
import { IntegrationGateway, type IntegrationGatewayOptions } from '../src/integrations/mcp/gateway.js';
import { codexConductorLaunchPolicyDigest, type CodexConductorNativeToolMode, type CodexConductorToolMode } from '../src/adapters/codex-conductor-launch.js';
import { buildCodexConductorApplicationRuntime, codexConductorInstallationKey, deferCodexConductorApplicationRuntime,
  pinCodexConductorApplicationDirectory, readCodexConductorApplicationInstallation } from '../src/transports/codex-conductor-application-runtime.js';
import { codexConductorStartupSchema, type CodexConductorStartupBinding } from '../src/transports/codex-conductor-provider-contract.js';
import { codexConductorCatalogFingerprint } from '../src/transports/codex-conductor-holder.js';
import type { CodexConductorTargetMetadataOptions } from '../src/transports/codex-conductor-host-launcher.js';
import { codexConductorPrivatePoolPartitions, openCodexConductorPrivatePool } from '../src/transports/codex-conductor-private-pool.js';
import type { CodexConductorTargetFoundationOptions } from '../src/transports/codex-conductor-target-qualification.js';
import type { ModelSetting } from '../src/transports/structured.js';

const observations = vi.hoisted(() => ({
  calls: 0,
  producer: undefined as ((options: CodexConductorTargetFoundationOptions) => Promise<unknown>) | undefined,
  metadata: undefined as ((options: CodexConductorTargetMetadataOptions) => Promise<undefined>) | undefined,
  accepted: new WeakMap<object, { scope: CodexConductorTargetFoundationOptions['scope']; modelToolMode: CodexConductorNativeToolMode;
    observedToolMode: CodexConductorToolMode; effectivePolicySha256: string }>(),
  modelToolMode: 'direct' as CodexConductorNativeToolMode,
  models: [
    { model: 'fixture-model', defaultReasoningEffort: 'high', supportedReasoningEfforts: ['high'] },
    { model: 'alternative-model', defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['medium', 'high'] },
  ],
}));
// exercise the real metadata pool before pausing at the host observation boundary
vi.mock('../src/transports/codex-conductor-host-launcher.js', async load => {
  const actual = await load<typeof import('../src/transports/codex-conductor-host-launcher.js')>();
  return { ...actual,
    // all other host paths keep the real launcher behavior
    observeCodexConductorTargetMetadata: async (options: CodexConductorTargetMetadataOptions) => observations.metadata === undefined
      ? await actual.observeCodexConductorTargetMetadata(options) : await observations.metadata(options) };
});
vi.mock('../src/transports/codex-conductor-target-qualification.js', async load => {
  const actual = await load<typeof import('../src/transports/codex-conductor-target-qualification.js')>();
  return { ...actual,
    // simulate only the result of the costly sealed observation and retain actual refusal for forged data
    observeCodexConductorInstallationFoundation: async (options: CodexConductorTargetFoundationOptions) => {
      observations.calls++;
      return observations.producer === undefined ? await actual.observeCodexConductorInstallationFoundation(options) : await observations.producer(options);
    },
    isCodexConductorTargetFoundation: (proof: Parameters<typeof actual.isCodexConductorTargetFoundation>[0]) => {
      const record = observations.accepted.get(proof);
      return record === undefined ? actual.isCodexConductorTargetFoundation(proof)
        : record.observedToolMode === (record.modelToolMode === 'direct' || record.modelToolMode === null ? 'direct' : 'code-mode-only');
    },
    readCodexConductorTargetFoundation: (proof: Parameters<typeof actual.readCodexConductorTargetFoundation>[0],
      scope: Parameters<typeof actual.readCodexConductorTargetFoundation>[1], purpose: 'qualified' | 'discovery' = 'qualified') => {
      const record = observations.accepted.get(proof);
      if (record === undefined) return actual.readCodexConductorTargetFoundation(proof, scope, purpose);
      const route = record.modelToolMode === 'direct' || record.modelToolMode === null ? 'direct' : 'code-mode-only';
      return isDeepStrictEqual(record.scope, scope) && (purpose === 'discovery' || record.observedToolMode === route)
        ? { modelToolMode: record.modelToolMode, effectivePolicySha256: record.effectivePolicySha256,
          policy: { evidenceSha256: 'a'.repeat(64), accountDigest: 'b'.repeat(64),
          externalPolicySources: { packagedPolicySha256: 'c'.repeat(64), cloud: { kind: 'verified-empty', sourceSha256: 'd'.repeat(64) } } },
          models: observations.models } : undefined;
    },
    codexConductorFoundationMatchesLaunch: (proof: Parameters<typeof actual.codexConductorFoundationMatchesLaunch>[0],
      plan: Parameters<typeof actual.codexConductorFoundationMatchesLaunch>[1]) => {
      const record = observations.accepted.get(proof);
      return record === undefined ? actual.codexConductorFoundationMatchesLaunch(proof, plan)
        : plan.compiled.native.cwd === record.scope.cwd && plan.compiled.native.model === record.scope.model.model
          && plan.compiled.native.effort === (record.scope.model.effort ?? null)
          && plan.compiled.source?.toolMode === record.observedToolMode
          && (record.modelToolMode === 'direct' || record.modelToolMode === null ? 'direct' : 'code-mode-only') === record.observedToolMode;
    },
  };
});

const cleanup: Array<() => Promise<void>> = [];
// remove only the temporary directories made by this suite
afterEach(async () => {
  observations.calls = 0;
  observations.producer = undefined;
  observations.metadata = undefined;
  observations.modelToolMode = 'direct';
  for (const remove of cleanup.splice(0)) await remove();
});

// model a provider's exact lifecycle hooks without creating an account or holder
function provider() {
  return {
    readyForCutover: vi.fn(async () => true), close: vi.fn(),
    start: vi.fn(async () => undefined), attach: vi.fn(async () => undefined),
    recover: vi.fn(async () => ({ state: 'unknown' as const })),
    status: vi.fn(async () => 'unknown' as const), prepareRetirement: vi.fn(async () => undefined),
    retire: vi.fn(async () => false), locateConversation: vi.fn(async () => false),
    watches: { prepare: vi.fn(async () => undefined), open: vi.fn(async () => undefined),
      stage: vi.fn(async () => undefined), start: vi.fn(async () => true),
      status: vi.fn(async () => ({ kind: 'unknown' as const })), connect: vi.fn(async () => undefined), retire: vi.fn(async () => undefined) },
  };
}

// stable early ports prefer unknown to absence and never fan out to a competing owner
it('fails closed before installation and forwards only to the installed owner', async () => {
  const deferred = deferCodexConductorApplicationRuntime();
  const primary = { ...provider(), cancelQualification: vi.fn() };
  const duplicate = provider();
  const scope = { agentId: 'owner', placeId: 'place', cwd: '/workspace', current: () => true };
  expect(await deferred.readyForCutover()).toBe(false);
  expect(await deferred.role.recover(scope)).toEqual({ state: 'unknown' });
  expect(deferred.install(primary)).toBe(true);
  expect(deferred.install(primary)).toBe(false);
  expect(deferred.install(duplicate)).toBe(false);
  expect(primary.close).not.toHaveBeenCalled();
  expect(duplicate.close).toHaveBeenCalledOnce();
  expect(await deferred.readyForCutover()).toBe(true);
  expect(await deferred.role.recover(scope)).toEqual({ state: 'unknown' });
  expect(primary.recover).toHaveBeenCalledExactlyOnceWith(scope);
  // cancellation keeps the installed provider available until final close
  deferred.cancelQualification();
  expect(primary.cancelQualification).toHaveBeenCalledOnce();
  expect(primary.close).not.toHaveBeenCalled();
  deferred.close();
  expect(primary.close).toHaveBeenCalledOnce();
  expect(await deferred.readyForCutover()).toBe(false);
  const afterClose = provider();
  expect(deferred.install(afterClose)).toBe(false);
  expect(afterClose.close).toHaveBeenCalledOnce();
});

// a world-readable file, alias or extraneous readiness field cannot configure the protected runtime
it('reads only a strict private per-host installation and derives a disjoint key', async () => {
  const root = await mkdtemp('/tmp/cc-install-');
  cleanup.push(async () => { await rm(root, { recursive: true, force: true }); });
  const privateRoot = join(root, 'installation');
  await mkdir(privateRoot, { mode: 0o700 });
  const file = join(privateRoot, 'settings.json');
  const row = { schema: 'rac-codex-conductor-installation/v1', privateRoot, rolePool: join(privateRoot, 'r'),
    metadataPool: join(privateRoot, 'm'), credentialDirectory: join(root, 'auth'),
    operatorHome: '/example/home', hostProc: '/proc', program: { path: join(privateRoot, 'native'), sha256: 'a'.repeat(64) },
    helper: { path: join(privateRoot, 'helper'), sha256: 'b'.repeat(64) },
    featureInventory: { path: join(privateRoot, 'features'), sha256: 'c'.repeat(64) }, model: { model: 'native-model', effort: 'high' },
    node: { canonicalPath: '/example/node', device: '1', inode: '2', nodeVersion: '22.2.0', nodeSha256: 'd'.repeat(64) },
    expected: { ephemeral: false, environments: [], runtimeWorkspaceRoots: ['/workspace'], instructionSources: [] }, toolMode: 'direct' };
  await writeFile(file, JSON.stringify(row), { mode: 0o600 });
  const installed = readCodexConductorApplicationInstallation(file);
  expect(installed).toEqual(row);
  const secret = Buffer.alloc(48, 7).toString('base64url');
  const key = codexConductorInstallationKey('https://example.test', installed, secret);
  expect(key).toEqual(codexConductorInstallationKey('https://example.test', installed, secret));
  expect(key).not.toEqual(codexConductorInstallationKey('https://other.test', installed, secret));
  expect(key).not.toEqual(codexConductorInstallationKey('https://example.test', { ...installed, rolePool: installed.metadataPool }, secret));
  const alias = join(privateRoot, 'alias.json');
  await symlink(file, alias);
  expect(() => readCodexConductorApplicationInstallation(alias)).toThrow();
  await chmod(file, 0o644);
  expect(() => readCodexConductorApplicationInstallation(file)).toThrow();
  await chmod(file, 0o600);
  await writeFile(file, JSON.stringify({ ...row, ready: true }));
  expect(() => readCodexConductorApplicationInstallation(file)).toThrow();
  await writeFile(file, JSON.stringify({ ...row, metadataPool: join(row.rolePool, 'subpool') }));
  expect(() => readCodexConductorApplicationInstallation(file)).toThrow();
});

// actual host node setup can assemble the fallback without opening any managed credential or touching pi
it.runIf(existsSync('/usr/bin/tmux'))('gates the production start on scoped evidence using the real local host node bridge', async () => {
  const root = await mkdtemp('/tmp/cc-app-');
  const tmux = join(root, 'mux');
  const socket = join(tmux, 'default');
  cleanup.push(async () => { await rm(root, { recursive: true, force: true }); });
  const privateRoot = join(root, 'private');
  const rolePool = join(privateRoot, 'r'), metadataPool = join(privateRoot, 'm');
  const credentialDirectory = join(root, 'credential'), cwd = join(root, 'work');
  for (const path of [tmux, privateRoot, rolePool, metadataPool, credentialDirectory, cwd]) await mkdir(path, { mode: 0o700 });
  const running = spawnSync('/usr/bin/tmux', ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'app-fixture', '/usr/bin/sleep 40'],
    { timeout: 5_000, encoding: 'utf8' });
  expect(running.status, running.stderr).toBe(0);
  try {
    const privateConfig = join(privateRoot, 'installation.json');
    const inventory = join(privateRoot, 'features');
    const features = 'shell_tool stable true\nunified_exec stable true\nview_image stable true\ndefault_mode_request_user_input stable false\ncode_mode_host stable false';
    await writeFile(inventory, features, { mode: 0o600 });
    const protectedImage = await mkdtemp(join(homedir(), '.cache', 'cc-app-node-'));
    cleanup.push(async () => { await rm(protectedImage, { recursive: true, force: true }); });
    const canonicalPath = join(protectedImage, 'node');
    await copyFile('/proc/self/exe', canonicalPath);
    await chmod(canonicalPath, 0o555);
    const node = await lstat(canonicalPath, { bigint: true });
    const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
    const model = { model: 'fixture-model', effort: 'high' };
    const program = join(privateRoot, 'fixture-program'), helper = join(privateRoot, 'fixture-helper');
    await copyFile('/usr/bin/true', program);
    await copyFile('/usr/bin/false', helper);
    await writeFile(privateConfig, JSON.stringify({ schema: 'rac-codex-conductor-installation/v1', privateRoot, rolePool,
      metadataPool, credentialDirectory, operatorHome: root, hostProc: '/proc',
      program: { path: program, sha256: sha(await readFile(program)) },
      helper: { path: helper, sha256: sha(await readFile(helper)) },
      featureInventory: { path: inventory, sha256: sha(features) }, model,
      node: { canonicalPath, device: String(node.dev), inode: String(node.ino), nodeVersion: process.versions.node, nodeSha256: sha(await readFile(canonicalPath)) },
      expected: { ephemeral: false, environments: [], runtimeWorkspaceRoots: [cwd], instructionSources: [] }, toolMode: 'direct' }), { mode: 0o600 });
    const place = { id: 'dir:fixture', projectId: 'dir', kind: 'directory' as const, home: cwd, label: 'fixture' };
    const secret = Buffer.alloc(32, 73).toString('base64url');
    const origin = new URL('https://fixture.example');
    const authority = createCodexConductorBrowserAuthority(new AuthService('$argon2id$fixture', secret), new ControlService(), origin);
    let configured: ModelSetting = { ...model };
    const gateway = new IntegrationGateway({} as IntegrationGatewayOptions);
    const catalog = gateway.codexConductorCatalog({ subjectId: 'preview', audience: origin.origin, authentication: 'conductor' });
    const catalogSha256 = codexConductorCatalogFingerprint(catalog);
    const runtime = await buildCodexConductorApplicationRuntime({ instanceOrigin: origin.origin, place,
      gateway, browserAuthority: authority.authority,
      configModel: () => configured, allowModel: id => observations.models.some(row => row.model === id), configured: () => true,
      principal: id => ({ subjectId: id, audience: origin.origin, authentication: 'conductor' }),
      scope: () => ({ projectIds: [place.projectId], placeIds: [place.id] }),
      capture() { throw new Error('no handoff during construction'); },
      sandbox: () => ({ allowWrite: [], denyWrite: [], denyRead: [], allowedDomains: [], deniedDomains: ['*'], env: [] }),
      writeRoots: [join(root, 'future-worktrees', 'nested')], commandEnvironment: () => ({}),
      environment: { RAC_CODEX_CONDUCTOR_INSTALLATION_FILE: privateConfig, RAC_HOST_NODE_BIN: '/ordinary-worker-node',
        RAC_HOST_TMUX_DIR: tmux, RAC_SESSION_SECRET: secret } });
    try {
      expect(runtime).toBeDefined();
      // this forged object still goes through the genuine foundation reader
      observations.producer = async () => ({ canEnableConductor: true });
      expect(await runtime?.readyForCutover()).toBe(false);
      expect(await runtime?.observeFoundation(AbortSignal.abort())).toBeUndefined();
      expect(existsSync(join(rolePool, '.pool.json'))).toBe(false);
      expect(existsSync(join(metadataPool, '.pool.json'))).toBe(false);
      expect(observations.calls).toBe(1);

      // deliberate fixture evidence stands in only for the already qualified sealed host result
      const observed: ModelSetting[] = [];
      const routes: CodexConductorToolMode[] = [];
      const accept = async (selection: CodexConductorTargetFoundationOptions) => {
        expect(selection.current()).toBe(true);
        expect(selection.scope).toMatchObject({ cwd, placeId: place.id, projectId: place.projectId, catalogSha256 });
        expect(selection.approvedCatalog).toEqual(catalog);
        observed.push(structuredClone(selection.scope.model));
        const plan = selection.plan({ home: pinCodexConductorApplicationDirectory(rolePool),
          temp: pinCodexConductorApplicationDirectory(metadataPool) })!;
        expect(plan.compiled.native).toMatchObject({
          model: selection.scope.model.model, effort: selection.scope.model.effort ?? null,
        });
        const route = plan.compiled.source!.toolMode;
        routes.push(route);
        const proof = Object.freeze({});
        observations.accepted.set(proof, { scope: selection.scope, observedToolMode: route, modelToolMode: observations.modelToolMode,
          effectivePolicySha256: codexConductorLaunchPolicyDigest(plan.compiled) });
        return proof;
      };
      observations.producer = accept;
      expect(await Promise.all([runtime!.readyForCutover(), runtime!.readyForCutover()])).toEqual([true, true]);
      expect(observations.calls).toBe(2);
      expect(existsSync(join(rolePool, '.pool.json'))).toBe(true);
      // a native-unsupported effort is refused even if settings name an allowed model
      configured = { ...model, effort: 'low' };
      expect(await runtime!.readyForCutover()).toBe(false);
      expect(observed).toEqual([model, configured]);
      // a changed allowed model and its explicit nondefault effort need their own exact proof
      configured = { model: 'alternative-model', effort: 'high' };
      expect(await runtime!.readyForCutover()).toBe(true);
      expect(observed.at(-1)).toEqual(configured);
      // an in-flight observation cannot authorize the new selection even if it returns old evidence
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      observations.producer = async selection => {
        const proof = await accept(selection);
        entered.resolve();
        await release.promise;
        expect(selection.current()).toBe(false);
        return proof;
      };
      configured = { ...model };
      const stale = runtime!.readyForCutover();
      await entered.promise;
      try {
        configured = { model: 'alternative-model' };
        expect(await runtime!.readyForCutover()).toBe(false);
      } finally { release.resolve(); }
      expect(await stale).toBe(false);
      observations.producer = accept;
      // omitted settings effort follows the authenticated default, not the installation's high
      expect(await Promise.all([runtime!.readyForCutover(), runtime!.readyForCutover()])).toEqual([true, true]);
      expect(observed).toEqual([model, { ...model, effort: 'low' }, { model: 'alternative-model', effort: 'high' }, model,
        { model: 'alternative-model' }, { model: 'alternative-model', effort: 'medium' }]);
      // a required helper route must obtain its own positive sealed observation before cutover
      configured = { ...model };
      observations.modelToolMode = 'code_mode_only';
      observations.producer = async selection => routes.at(-1) === 'direct' && observed.at(-1)?.model === model.model
        ? undefined : await accept(selection);
      expect(await runtime!.readyForCutover()).toBe(false);
      observations.producer = accept;
      expect(await runtime!.readyForCutover()).toBe(true);
      expect(routes.slice(-2)).toEqual(['direct', 'code-mode-only']);
      expect(observed.slice(-2)).toEqual([model, model]);
      // return to another declared model before checking the product allocation seam
      observations.modelToolMode = 'direct';
      configured = { model: 'alternative-model' };
      expect(await runtime!.readyForCutover()).toBe(true);
      const beforeStage = observations.calls;
      const bindIntent = vi.fn(async (_binding: CodexConductorStartupBinding) => false);
      const stageHolder = vi.fn(async () => true);
      const scope = { agentId: 'fixture-conductor', placeId: place.id, cwd, current: () => true,
        intent: { schema: codexConductorStartupSchema, attemptId: 'ready-fixture-attempt', selection: { kind: 'new' as const } } };
      // stop at the product binding boundary before any configured executable can run
      expect(await runtime!.start({ place, scope, nonce: 'fixture', model, bindIntent, stageHolder }, vi.fn())).toBeUndefined();
      expect(bindIntent).not.toHaveBeenCalled();
      expect(await runtime!.start({ place, scope, nonce: 'fixture', model: configured, bindIntent, stageHolder }, vi.fn())).toBeUndefined();
      expect(bindIntent).toHaveBeenCalledOnce();
      // the bound production holder already uses the observed native default
      const bound = bindIntent.mock.calls[0]![0];
      const allocation = join(rolePool, bound.allocationId);
      const descriptor = await readFile(join(allocation, 'owner', 'descriptor.json'), 'utf8');
      expect(sha(descriptor)).toBe(bound.descriptorSha256);
      expect(JSON.parse(descriptor).roleLaunch).toMatchObject({ model: 'alternative-model', effort: 'medium' });
      expect(await readFile(join(allocation, 'inputs', 'config'), 'utf8')).toContain('model_reasoning_effort = "medium"');
      expect(stageHolder).not.toHaveBeenCalled();
      expect(observations.calls).toBe(beforeStage);
      // the isolated operator exercises the same declaration, not the old empty metadata path
      expect(await runtime!.observeFoundation(new AbortController().signal)).toBeDefined();
      expect(observations.calls).toBe(beforeStage + 1);
      // tool names alone cannot reuse an already verified declaration
      const preview = vi.spyOn(gateway, 'codexConductorCatalog').mockReturnValue([
        { ...catalog[0], description: 'changed contract with the same tool names' },
      ]);
      try {
        observations.producer = async selection => {
          expect(selection.scope.catalogSha256).not.toBe(catalogSha256);
          return undefined;
        };
        expect(await runtime!.readyForCutover()).toBe(false);
        expect(observations.calls).toBe(beforeStage + 2);
      } finally { preview.mockRestore(); }

      // pause the real uncached production qualification after its metadata reservation is bound
      const target = await vi.importActual<typeof import('../src/transports/codex-conductor-target-qualification.js')>(
        '../src/transports/codex-conductor-target-qualification.js');
      let poolOptions: CodexConductorTargetFoundationOptions | undefined;
      observations.producer = async options => {
        poolOptions = options;
        return await target.observeCodexConductorInstallationFoundation(options);
      };
      const enteredHostWait = Promise.withResolvers<CodexConductorTargetMetadataOptions>();
      observations.metadata = async options => {
        // install the cancellation listener before notifying the test
        const cancelled = once(options.signal!, 'abort');
        enteredHostWait.resolve(options);
        await cancelled;
        return undefined;
      };
      const deferred = deferCodexConductorApplicationRuntime();
      expect(deferred.install(runtime!)).toBe(true);
      const qualifying = deferred.readyForCutover();
      // fail immediately if setup refused before the metadata wait
      const host = await Promise.race([enteredHostWait.promise, qualifying.then(() => { throw new Error('metadata wait was not reached'); })]);
      expect(host.current()).toBe(true);
      expect(host.signal?.aborted).toBe(false);
      deferred.cancelQualification();
      expect(host.signal?.aborted).toBe(true);
      expect(host.current()).toBe(false);
      expect(await qualifying).toBe(false);

      // the interrupted reservation stays authenticated and charged until separate retirement proof
      const metadata = openCodexConductorPrivatePool({ directory: poolOptions!.directory, key: poolOptions!.poolKey,
        current: () => true, limits: codexConductorPrivatePoolPartitions.metadata,
        freshDirectory: () => false, verifyRetired: () => false });
      try {
        expect(metadata.allocations()).toMatchObject({ ok: true, value: [{ retired: false, allocation: {
          directory: host.binding.descriptor.allocation, request: { descriptorSha256: host.binding.descriptorSha256 }
        } }] });
      } finally { metadata.close(); }
      deferred.close();
      expect(poolOptions!.poolKey.equals(Buffer.alloc(poolOptions!.poolKey.length))).toBe(true);
    } finally { runtime?.close(); }
  } finally {
    // stop only this fixture's private tmux server
    spawnSync('/usr/bin/tmux', ['-S', socket, 'kill-server'], { timeout: 5_000 });
  }
}, 10_000);
