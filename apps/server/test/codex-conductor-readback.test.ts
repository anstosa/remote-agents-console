import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexConductorLaunchPolicyDigest, compileCodexConductorLaunch } from '../src/adapters/codex-conductor-launch.js';
import { compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { prepareCodexConductorContainment } from '../src/transports/codex-conductor-containment.js';
import { codexConductorCachedHandoffMetadata, codexConductorCachedMetadataSchema, isCodexConductorCachedPolicyReadback, verifyCodexConductorReadback,
  verifyCodexConductorCachedReadback, verifyCodexConductorCachedMetadata } from '../src/transports/codex-conductor-readback.js';
import { codexConductorAccountDigest } from '../src/transports/codex-capability-neutral.js';
import { bindCodexConductorHostBootstrapDescriptor } from '../src/transports/codex-conductor-host-bootstrap.js';
import { codexConductorCatalogFingerprint } from '../src/transports/codex-conductor-holder.js';
import { codexConductorRuntimeScope } from '../src/transports/codex-conductor-runtime-receipts.js';
import { CodexLineClient } from '../src/transports/codex.js';
import { isObject } from '../src/transports/structured.js';
import { codexConductorAppCatalogFixture } from './helpers/codex-conductor-app-catalog.js';

const selected = process.env.RAC_CODEX_CONDUCTOR_READBACK_CANDIDATE;
const model = { model: 'gpt-5.4', effort: 'high' };
const key = 'future_flag_0';
let root: string;
let cwd: string;
let home: string;
let temp: string;
let privateRoot: string;

// use only private synthetic data and no ordinary native profile
beforeEach(async () => {
  root = await mkdtemp('/tmp/rac-readback-test-');
  cwd = join(root, 'project');
  privateRoot = join(root, 'private');
  home = join(privateRoot, 'home');
  temp = join(privateRoot, 'tmp');
  for (const path of [cwd, join(cwd, 'nested-write'), privateRoot, home, temp, join(root, 'operator')]) await mkdir(path, { mode: 0o700 });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

// compile the expected native rules with one independently authored deny selector
function plan(featureInventory: string, codeMode = false, network = true) {
  const policy = compileCodexConductorPolicy({ allowWrite: [join(cwd, 'nested-write')], denyWrite: [join(cwd, 'protected')], denyRead: [join(cwd, 'private.png')],
    allowedDomains: network ? ['api.github.com'] : [], deniedDomains: ['denied.example.test'], env: ['FIXTURE_VALUE'] }, {
    cwd, roleHome: '/role/home', tempDirectory: '/role/tmp', operatorHome: join(root, 'operator'), privatePaths: [privateRoot],
    readOnlyPaths: [], protectedRoots: [], commandEnvironment: { FIXTURE_VALUE: 'synthetic' },
    namespaceStorage: { roleHomeSource: home, tempDirectorySource: temp },
  });
  return compileCodexConductorLaunch({ cwd, policy, model, featureInventory, providerOrigins: ['https://chatgpt.com:443', 'wss://chatgpt.com:443'],
    toolMode: codeMode ? 'code-mode-only' : 'direct' });
}

// project known native wire defaults without relying on a toml parser
function fixture(codeMode = false) {
  const inventory = ['shell_tool stable true', 'unified_exec stable true', 'view_image stable true', 'default_mode_request_user_input stable false',
    'network_proxy stable false', 'code_mode_host stable true', 'daemon_updates stable true', 'in_app_updates stable true',
    'terminal_resize_reflow removed true', 'apps_mcp_path_override removed false', ...Array.from({ length: 70 }, (_, index) => `future_flag_${index} stable true`)].join('\n');
  const launch = plan(inventory, codeMode);
  const features: Record<string, unknown> = { ...launch.native.features };
  delete features.apps_mcp_path_override;
  // native serializes the code feature as a configuration object
  if (codeMode) features.code_mode_host = { enabled: true, disable_in_process_fallback: true };
  const config: Record<string, unknown> = {
    model: model.model, model_provider: 'openai', model_reasoning_effort: 'high', default_permissions: 'rac-conductor', approval_policy: 'never',
    allow_login_shell: false, cli_auth_credentials_store: 'file', check_for_update_on_startup: false, web_search: 'disabled',
    chatgpt_base_url: 'https://chatgpt.com/backend-api/', mcp_servers: {}, model_providers: {}, profiles: {}, marketplaces: {}, plugins: {},
    project_root_markers: ['.git'], project_doc_fallback_filenames: [], project_doc_max_bytes: 32768,
    include_collaboration_mode_instructions: true, include_permissions_instructions: true, include_environment_context: true,
    include_environment_context_time: true, include_apps_instructions: true, hide_agent_reasoning: false,
    analytics: { enabled: false }, feedback: { enabled: false }, cloud: { skills: { enabled: false } },
    history: { persistence: 'save-all', max_bytes: null }, mcp_oauth_credentials_store: 'auto', file_opener: 'vscode', background_terminal_max_timeout: 300000,
    agents: { enabled: false, max_depth: null }, tools: null,
    shell_environment_policy: { inherit: 'none', set: { ...launch.native.commandEnvironment }, filters: null },
    permissions: { 'rac-conductor': { ...structuredClone(launch.native.profile), extends: null } }, features,
  };
  const origins = { default_permissions: { name: { type: 'user', file: '/role/home/config.toml', profile: null }, version: `sha256:${'a'.repeat(64)}` } };
  const expected = { threadId: 'thread-fixture', ephemeral: false, environments: [{ environmentId: 'local' as const, cwd, runtimeWorkspaceRoots: [] }],
    runtimeWorkspaceRoots: [cwd], instructionSources: [join(cwd, 'AGENTS.md')] };
  const selection = {
    ...expected, threadId: undefined, thread: { id: expected.threadId, ephemeral: false, cwd,
      model: model.model, modelProvider: 'openai', reasoningEffort: 'high', environments: structuredClone(expected.environments),
      parentThreadId: null, attachedToThreadId: null, forkedFromId: null },
    model: model.model, modelProvider: 'openai', reasoningEffort: 'high', cwd, serviceTier: null, multiAgentMode: 'explicitRequestOnly',
    approvalPolicy: 'never', approvalsReviewer: 'user', activePermissionProfile: { id: 'rac-conductor', extends: null },
    // the legacy projection deliberately omits exact denies and command proxy rules
    sandbox: { type: 'workspaceWrite', writableRoots: ['/role/tmp', join(cwd, 'nested-write')], networkAccess: true,
      excludeTmpdirEnvVar: true, excludeSlashTmp: true } as unknown,
  };
  const rows = Object.entries(launch.native.features).map(([name, enabled]) => ({ name,
    stage: launch.native.removedDefaults.includes(name) || launch.native.omittedRemovedConfig.includes(name) ? 'removed' : 'stable',
    enabled: enabled || launch.native.removedDefaults.includes(name), defaultEnabled: launch.native.removedDefaults.includes(name),
    displayName: null, description: null, announcement: null }));
  const response = { config, origins };
  const read = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'config/read') return response;
    if (params.cursor === undefined) return { data: rows.slice(0, 64), nextCursor: 'second_page' };
    return { data: rows.slice(64), nextCursor: null };
  });
  return { launch, expected, selection, rows, response, features, config, read, current: vi.fn(() => true) };
}

// publish only local synthetic credential bytes and strict actor metadata, never an account login
async function cachedFixture(authenticatedContent?: string, catalog: readonly unknown[] = [], codeMode = false) {
  const f = fixture(codeMode);
  const identity = (path: string) => {
    const stat = lstatSync(path, { bigint: true });
    return { path, device: String(stat.dev), inode: String(stat.ino), uid: Number(stat.uid) };
  };
  const inputs = await mkdtemp(join(root, 'cached-fixture-'));
  const credentials = join(inputs, 'synthetic-credentials');
  await mkdir(credentials, { mode: 0o700 });
  await writeFile(join(credentials, 'auth.json'), '{"synthetic":"not-a-token"}', { mode: 0o600 });
  const stat = lstatSync(join(credentials, 'auth.json'), { bigint: true });
  const file = async (name: string, text: string) => {
    const path = join(inputs, name);
    await writeFile(path, text, { mode: 0o400 });
    const { uid: _uid, ...entry } = identity(path);
    return { ...entry, sha256: createHash('sha256').update(text).digest('hex') };
  };
  const account = { userId: 'synthetic-user', workspaceId: 'synthetic-workspace', planType: 'plus', backendOrigin: 'https://chatgpt.com', accountRoutingOverride: 'NO_CONSTRAINT' };
  const accountDigest = codexConductorAccountDigest({ requiresOpenaiAuth: true, account: { type: 'chatgpt' }, userId: account.userId,
    workspaceRouting: { chatgptAccountId: account.workspaceId, backendOrigin: account.backendOrigin, accountRoutingOverride: account.accountRoutingOverride } })!;
  const cloud = authenticatedContent === undefined ? { source: 'notRequiredForVerifiedPersonalPlan' }
    : { source: 'authenticatedChatgpt', revision: '0', contentSha256: authenticatedContent };
  const cloudSource = authenticatedContent === undefined ? cloud : { source: cloud.source, contentSha256: authenticatedContent };
  const cloudDigest = createHash('sha256').update(JSON.stringify({ version: 1, accountDigest, planType: account.planType, cloud: cloudSource })).digest('hex');
  const config = await file('cached-config.toml', f.launch.config);
  const requirements = await file('cached-requirements.toml', f.launch.requirements);
  const egress = await file('cached-egress.json', f.launch.applicationEgress);
  const binding = bindCodexConductorHostBootstrapDescriptor({ schema: 'rac-codex-conductor-host-bootstrap/v1',
    scope: { instanceId: 'cached-instance', ownerAgentId: 'cached-owner', placeId: 'cached-place', projectId: 'cached-project', holderId: 'cached-holder', generation: 'cached-generation' },
    holderDirectory: identity(privateRoot), permitDirectory: identity(home), containment: { program: config, config, requirements, egress,
      cwd: identity(cwd), homeSource: identity(home), tempSource: identity(temp), credentialDirectory: identity(credentials), readOnlyPaths: [], hiddenPaths: [], network: 'host-managed-provider' },
    qualification: { evidenceSha256: 'a'.repeat(64), policySha256: codexConductorLaunchPolicyDigest(f.launch), accountDigest, catalogSha256: codexConductorCatalogFingerprint(catalog),
      externalPolicySources: { packagedPolicySha256: '9'.repeat(64), cloud: { kind: authenticatedContent === undefined ? 'verified-empty' : 'verified-pinned', sourceSha256: cloudDigest } } },
    selection: { kind: 'start', model: model.model, modelProvider: 'openai', developerInstructions: 'Synthetic actor verification only.' }, approvedCatalog: [...catalog] });
  const { thread, ...settings } = f.selection;
  const cachedConfig = structuredClone(f.response);
  const commandEnvironmentSha256 = createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(f.launch.native.commandEnvironment)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)))).digest('hex');
  cachedConfig.config.shell_environment_policy = { ...(cachedConfig.config.shell_environment_policy as object), set: {} };
  const snapshot = { thread, settings: { ...settings, permissionProfile: { type: 'managed', network: 'enabled', file_system: { type: 'restricted',
    entries: Object.entries(f.launch.native.profile.filesystem).map(([path, access]) => ({ path: path === ':root' ? { type: 'special', value: { kind: 'root' } } : { type: 'path', path }, access })) } } },
    config: { ...cachedConfig, commandEnvironmentSha256 }, requirements: { ...structuredClone(f.launch.applicationRequirements), applicationSource: { type: 'systemRequirementsToml', file: '/etc/codex/requirements.toml' }, featuresSource: { type: 'systemRequirementsToml', file: '/etc/codex/requirements.toml' } },
    features: f.rows, account, models: [{ model: model.model, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['high'], metadata: {
      contextWindow: 128000, maxContextWindow: 128000, resolvedContextWindow: 128000, usableContextWindow: 121600, effectiveContextWindowPercent: 95,
      configuredAutoCompactTokenLimit: null, autoCompactTokenLimit: 110000, truncationPolicy: { mode: 'tokens', limit: 10000 },
      inputModalities: ['text'], toolMode: codeMode ? 'code_mode_only' : 'direct', shellType: 'unified_exec', visibility: 'list', supportedInApi: true } }], mainContext: null, dynamicTools: [...catalog],
    continuity: { sourceId: 'rac.console', threadId: f.expected.threadId, windowId: 'synthetic-initial-window', authGeneration: '1', applicationPolicyRevision: '1',
      authFileRevision: { device: String(stat.dev), inode: String(stat.ino), size: String(stat.size), ctimeSeconds: String(stat.ctimeNs / 1_000_000_000n),
        ctimeNanoseconds: String(stat.ctimeNs % 1_000_000_000n), mtimeSeconds: String(stat.mtimeNs / 1_000_000_000n), mtimeNanoseconds: String(stat.mtimeNs % 1_000_000_000n) }, cloud } };
  return { ...f, binding, snapshot, credential: { directory: identity(credentials), key: Buffer.alloc(32, 27), scope: codexConductorRuntimeScope(binding, 'cached-instance') },
    read: vi.fn(async () => ({ status: 'available', snapshot })) };
}

describe('pure cached actor policy readback', () => {
  // legacy native omits the capability and only one exact new schema can advertise it
  it('projects only the verified sealed sandbox transition capability into signed metadata', async () => {
    const f = await cachedFixture();
    const legacy = await verifyCodexConductorCachedMetadata(f);
    expect(legacy).not.toHaveProperty('sandboxTransition');
    expect(codexConductorCachedMetadataSchema.parse(legacy)).not.toHaveProperty('sandboxTransition');
    const capability = { schema: 'rac-codex-sandbox-transition/v1', sealedFd: true };
    const native = { ...f.snapshot, racSandboxTransition: capability };
    f.read.mockResolvedValue({ status: 'available', snapshot: native });
    const metadata = await verifyCodexConductorCachedMetadata(f);
    expect(codexConductorCachedMetadataSchema.parse(metadata)).toMatchObject({ sandboxTransition: true });
    await expect(verifyCodexConductorCachedReadback(f)).resolves.toMatchObject({ nativeSnapshot: { threadId: f.expected.threadId } });
    expect(codexConductorCachedMetadataSchema.safeParse({ ...metadata, sandboxTransition: false }).success).toBe(false);
    // malformed capability claims are not treated as legacy absence
    for (const claim of [undefined, null, true, { ...capability, sealedFd: false }, { ...capability, extra: true },
      { ...capability, schema: 'rac-codex-sandbox-transition/v2' }]) {
      f.read.mockResolvedValue({ status: 'available', snapshot: { ...native, racSandboxTransition: claim } });
      await expect(verifyCodexConductorCachedMetadata(f)).rejects.toMatchObject({ code: 'stale' });
      await expect(verifyCodexConductorCachedReadback(f)).rejects.toMatchObject({ code: 'stale' });
    }
    // callers cannot substitute the metadata projection for an actual native observation
    f.read.mockResolvedValue({ status: 'available', snapshot: { ...f.snapshot, sandboxTransition: true } });
    await expect(verifyCodexConductorCachedMetadata(f)).rejects.toMatchObject({ code: 'stale' });
  });

  // a model-required host is not optional just because its direct-mode metadata is healthy
  it('discovers code mode without enabling effects, then requires the pinned host route for productive readback', async () => {
    const disabled = await cachedFixture();
    const snapshot = { ...disabled.snapshot, models: disabled.snapshot.models.map(row =>
      ({ ...row, metadata: { ...row.metadata, toolMode: 'code_mode_only' } })) };
    disabled.read.mockResolvedValue({ status: 'available', snapshot });
    await expect(verifyCodexConductorCachedMetadata(disabled)).resolves.toMatchObject({
      models: [{ metadata: { toolMode: 'code_mode_only' } }],
    });
    await expect(verifyCodexConductorCachedReadback(disabled)).rejects.toMatchObject({ code: 'stale' });
    const enabled = await cachedFixture(undefined, [], true);
    await expect(verifyCodexConductorCachedReadback(enabled)).resolves.toMatchObject({
      models: [{ metadata: { toolMode: 'code_mode_only' } }],
    });
    // host enablement also has to prove the exact no-fallback configuration
    (enabled.snapshot.config.config.features as Record<string, unknown>).code_mode_host = { enabled: true, disable_in_process_fallback: false };
    await expect(verifyCodexConductorCachedReadback(enabled)).rejects.toMatchObject({ code: 'stale' });
  });

  // the actual app catalog exceeds the config budget without exceeding the independently checked tool budget
  it('accepts the complete shared catalog but not a changed schema or oversized noncatalog data', async () => {
    const catalog = await codexConductorAppCatalogFixture(root, cwd);
    expect(catalog[0]?.tools.length).toBeGreaterThan(100);
    expect(Buffer.byteLength(JSON.stringify(catalog))).toBeGreaterThan(256 * 1024);
    const f = await cachedFixture(undefined, catalog);
    const proof = await verifyCodexConductorCachedReadback(f);
    expect(proof.nativeSnapshot.catalogSha256).toBe(codexConductorCatalogFingerprint(catalog));
    expect(isCodexConductorCachedPolicyReadback(proof)).toBe(true);
    // a schema edit is not the sealed catalog even when all sizes and callback names remain valid
    const [namespace] = catalog;
    const drift = [{ ...namespace!, tools: namespace!.tools.map((tool, index) => index !== 0 ? tool
      : { ...tool, inputSchema: { ...tool.inputSchema, title: 'foreign schema' } }) }];
    f.read.mockResolvedValueOnce({ status: 'available', snapshot: { ...f.snapshot, dynamicTools: drift } });
    await expect(verifyCodexConductorCachedReadback(f)).rejects.toMatchObject({ code: 'stale' });
    f.read.mockResolvedValueOnce({ status: 'available', snapshot: { ...f.snapshot,
      config: { ...f.snapshot.config, commandEnvironmentSha256: 'x'.repeat(256 * 1024) } } });
    await expect(verifyCodexConductorCachedReadback(f)).rejects.toMatchObject({ code: 'stale' });
    // only a metadata observer explicitly bound to this full catalog can observe it
    await expect(verifyCodexConductorCachedMetadata(f)).rejects.toMatchObject({ code: 'stale' });
    await expect(verifyCodexConductorCachedMetadata(f, catalog)).resolves.toMatchObject({ toolCatalogSha256: codexConductorCatalogFingerprint(catalog) });
  });

  // initial hydration waits only for an exact unavailable result on the pure selected-thread endpoint
  it('waits for initial native cache readiness without priming a model or reloading metadata', async () => {
    const f = await cachedFixture();
    const read = vi.fn().mockResolvedValueOnce({ status: 'unavailable' }).mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValue({ status: 'available', snapshot: f.snapshot });
    const proof = await verifyCodexConductorCachedReadback({ ...f, initialCache: true, read });
    expect(isCodexConductorCachedPolicyReadback(proof)).toBe(true);
    expect(read.mock.calls).toEqual(Array.from({ length: 3 }, () => ['thread/contextRefresh/readback', { threadId: f.expected.threadId }]));
  });

  // ordinary continuity never waits through an unavailable source or accepts extra unavailable fields
  it.each([false, true] as const)('does not retry malformed unavailable data with initial readiness %s', async initialCache => {
    const f = await cachedFixture();
    const read = vi.fn().mockResolvedValueOnce({ status: 'unavailable', snapshot: f.snapshot })
      .mockResolvedValue({ status: 'available', snapshot: f.snapshot });
    await expect(verifyCodexConductorCachedReadback({ ...f, ...(initialCache ? { initialCache: true as const } : {}), read }))
      .rejects.toMatchObject({ code: 'stale' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  // an initial wait cannot cross a credential rotation, source withdrawal or transport failure
  it.each(['credential', 'withdrawn', 'transport', 'ordinary'] as const)('holds initial cache %s without retrying a new generation', async kind => {
    const f = await cachedFixture();
    let live = true;
    const read = vi.fn(async () => {
      // a write changes the original pinned credential generation
      if (kind === 'credential') await writeFile(join(f.credential.directory.path, 'auth.json'), 'changed synthetic generation');
      // source withdrawal must stop before another observation
      if (kind === 'withdrawn') live = false;
      // a lost response never proves that cached data was unavailable
      if (kind === 'transport') throw new Error('fixture transport lost');
      return { status: 'unavailable' };
    });
    await expect(verifyCodexConductorCachedReadback({ ...f, ...(kind === 'ordinary' ? {} : { initialCache: true as const }),
      current: () => live, read })).rejects.toMatchObject({ code: 'stale' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  // a permanently unavailable cache has a fixed observation budget and never becomes empty policy
  it('exhausts the bounded initial cache observation budget without admission', async () => {
    const f = await cachedFixture();
    const read = vi.fn(async () => ({ status: 'unavailable' }));
    await expect(verifyCodexConductorCachedReadback({ ...f, initialCache: true, read })).rejects.toMatchObject({ code: 'stale' });
    expect(read).toHaveBeenCalledTimes(16);
  });

  // a no-tool bootstrap can learn account and cloud observations but cannot grant productive admission
  it('projects independently observed metadata without admitting any tools or minting a productive proof', async () => {
    const f = await cachedFixture('1'.repeat(64));
    const observation = await verifyCodexConductorCachedMetadata({ ...f,
      credential: { directory: f.credential.directory, key: f.credential.key } });
    expect(observation).toMatchObject({ accountDigest: f.credential.scope.accountDigest, cloud: { kind: 'verified-pinned' },
      toolCatalogSha256: codexConductorCatalogFingerprint([]), models: [expect.objectContaining({ model: model.model })] });
    expect(isCodexConductorCachedPolicyReadback(observation)).toBe(false);
    const altered = { ...f.snapshot, dynamicTools: [{ namespace: 'rac', name: 'fixture', description: 'fixture only',
      inputSchema: { type: 'object' }, deferLoading: false }] };
    await expect(verifyCodexConductorCachedMetadata({ ...f, read: async () => ({ status: 'available', snapshot: altered }) })).rejects.toThrow();
  });

  // attachment and first selection use one same-connection observer without reload-shaped rpcs
  it('binds actual file generation, account, policy, features and dynamic catalog without an effectful read', async () => {
    const f = await cachedFixture();
    const proof = await verifyCodexConductorCachedReadback(f);
    expect(f.read.mock.calls).toEqual([['thread/contextRefresh/readback', { threadId: f.expected.threadId }]]);
    expect(proof.nativeSnapshot).toMatchObject({ threadId: f.expected.threadId, accountDigest: f.credential.scope.accountDigest,
      packagedPolicySha256: '9'.repeat(64), cloud: { kind: 'verified-empty' } });
    expect(proof.windowId).toBe('synthetic-initial-window');
    expect(proof.mainContext).toBeNull();
    expect(codexConductorCachedHandoffMetadata(proof, model.model, 'high')).toMatchObject({ contextWindow: 121600,
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }] });
    expect(codexConductorCachedHandoffMetadata(structuredClone(proof), model.model, 'high')).toBeUndefined();
    expect(codexConductorCachedHandoffMetadata(proof, model.model, 'unsupported')).toBeUndefined();
    expect(Object.isFrozen(proof.models[0]!.metadata)).toBe(true);
    expect(JSON.stringify(f.snapshot.config)).not.toContain('FIXTURE_VALUE');
  });

  // a process-local revision counter cannot identify an authenticated policy bundle
  it('rejects distinct authenticated contents at the same initial cloud revision', async () => {
    const f = await cachedFixture('1'.repeat(64));
    expect((await verifyCodexConductorCachedReadback(f)).nativeSnapshot.cloud.kind).toBe('verified-pinned');
    f.snapshot.continuity.cloud.contentSha256 = '2'.repeat(64);
    await expect(verifyCodexConductorCachedReadback(f)).rejects.toMatchObject({ code: 'stale' });
  });

  // the independently selected credential inode cannot change during a pure actor observation
  it('refuses an actual credential write while the native read is pending', async () => {
    const f = await cachedFixture();
    f.read.mockImplementation(async () => {
      await writeFile(join(f.credential.directory.path, 'auth.json'), '{"synthetic":"changed-not-a-token"}');
      return { status: 'available', snapshot: f.snapshot };
    });
    await expect(verifyCodexConductorCachedReadback(f)).rejects.toMatchObject({ code: 'stale' });
  });

  // a stable logical account alone cannot conceal a changed source or expanded selected capability
  it.each(['credential', 'account', 'cloud', 'roots', 'permissions', 'requirements', 'features', 'catalog', 'environment', 'model-instructions', 'capacity'] as const)('holds %s drift', async drift => {
    const f = await cachedFixture();
    // one malformed or changed projection is enough to refuse the entire snapshot
    switch (drift) {
      case 'credential': f.snapshot.continuity.authFileRevision.inode = '0'; break;
      case 'account': f.snapshot.account.workspaceId = 'foreign-workspace'; break;
      case 'cloud': f.snapshot.continuity.cloud.source = 'unavailable'; break;
      case 'roots': f.snapshot.settings.runtimeWorkspaceRoots = ['/']; break;
      case 'permissions': f.snapshot.settings.permissionProfile.file_system.entries[0]!.access = 'write'; break;
      case 'requirements': f.snapshot.requirements.application.network.enabled = false as never; break;
      case 'features': f.snapshot.features[0]!.enabled = !f.snapshot.features[0]!.enabled; break;
      case 'catalog': f.snapshot.dynamicTools.push({ type: 'function', name: 'foreign' } as never); break;
      case 'environment': f.snapshot.config.commandEnvironmentSha256 = '0'.repeat(64); break;
      case 'model-instructions': Object.assign(f.snapshot.models[0]!.metadata, { instructions: 'untrusted role content' }); break;
      case 'capacity': Object.assign(f.snapshot, { mainContext: { model: 'foreign' } }); break;
    }
    await expect(verifyCodexConductorCachedReadback(f)).rejects.toMatchObject({ code: 'stale' });
  });
});

describe('Codex Conductor pre-input effective policy evidence', () => {
  it('reads the complete exact thread inventory and returns only digests', async () => {
    const f = fixture();
    const proof = await verifyCodexConductorReadback(f);
    expect(proof).toEqual({ schema: 'rac-codex-conductor-readback/v1', launchSha256: f.launch.sha256,
      configSha256: expect.stringMatching(/^[a-f0-9]{64}$/u), selectionSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      featuresSha256: expect.stringMatching(/^[a-f0-9]{64}$/u), featureCount: f.rows.length });
    expect(f.read.mock.calls).toEqual([
      ['config/read', { includeLayers: false }],
      ['experimentalFeature/list', { threadId: f.expected.threadId, limit: 64 }],
      ['experimentalFeature/list', { threadId: f.expected.threadId, limit: 64, cursor: 'second_page' }],
    ]);
    expect(f.launch.requirements).toContain('[features]\ndaemon_updates = false\nin_app_updates = false');
    expect(JSON.stringify(proof)).not.toMatch(/AGENTS|FIXTURE_VALUE|thread-fixture|api\.github/u);
  });

  // named profile provenance and an unchanged legacy projection do not prove the actual policy
  it.each(['filesystem', 'domains', 'network', 'environment', 'inherit', 'authorization', 'login', 'provider', 'caps', 'unknown'])('rejects effective %s drift', drift => {
    const f = fixture();
    const effective = f.config.permissions as Record<string, { filesystem: Record<string, string>; network: Record<string, unknown> }>;
    const actual = effective['rac-conductor']!;
    const shell = f.config.shell_environment_policy as { inherit: string; set: Record<string, string> };
    // mutate one constraint at a time
    switch (drift) {
      case 'filesystem': actual.filesystem[join(cwd, 'private.png')] = 'read'; break;
      case 'domains': actual.network.domains = { 'api.github.com': 'allow', 'denied.example.test': 'allow' }; break;
      case 'network': actual.network.dangerously_allow_all_unix_sockets = true; break;
      case 'environment': shell.set.FIXTURE_VALUE = 'changed'; break;
      case 'inherit': shell.inherit = 'all'; break;
      case 'authorization': f.config.approval_policy = 'on-request'; break;
      case 'login': f.config.allow_login_shell = true; break;
      case 'provider': f.config.model_providers = { openai: { base_url: 'https://other.example.test' } }; break;
      case 'caps': f.config.hooks = { on_start: [] }; break;
      case 'unknown': f.config.unknown_capability = null; break;
    }
    return expect(verifyCodexConductorReadback(f)).rejects.toMatchObject({ code: 'config' });
  });

  // exact helper transport options are part of the far-end config proof
  it('checks CodeMode host selection and rejects fallback', async () => {
    const f = fixture(true);
    await expect(verifyCodexConductorReadback(f)).resolves.toMatchObject({ featureCount: f.rows.length });
    f.features.code_mode_host = { enabled: true, disable_in_process_fallback: false };
    await expect(verifyCodexConductorReadback(f)).rejects.toMatchObject({ code: 'config' });
  });

  it('rejects an unapproved config layer', async () => {
    const f = fixture();
    f.response.origins.default_permissions.name.type = 'project';
    await expect(verifyCodexConductorReadback(f)).rejects.toMatchObject({ code: 'config' });
  });

  // exact selection is checked before issuing another native read
  it.each(['model', 'provider', 'effort', 'roots', 'cwd', 'environment', 'instructions', 'attachment'])('rejects %s selection drift', async field => {
    const f = fixture();
    switch (field) {
      case 'model': f.selection.thread.model = 'another-model'; break;
      case 'provider': f.selection.modelProvider = 'different-provider'; break;
      case 'effort': f.selection.reasoningEffort = 'low'; break;
      case 'roots': f.selection.runtimeWorkspaceRoots = []; break;
      case 'cwd': f.selection.thread.cwd = root; break;
      case 'environment': f.selection.thread.environments = []; break;
      case 'instructions': f.selection.instructionSources = [join(root, 'AGENTS.md')]; break;
      case 'attachment': f.selection.activePermissionProfile.extends = ':workspace-write' as never; break;
    }
    await expect(verifyCodexConductorReadback(f)).rejects.toMatchObject({ code: 'selection' });
    expect(f.read).not.toHaveBeenCalled();
  });

  // a matching arbitrary source path is still not an approved project instruction
  it('rejects an instruction source from a masked project config directory', async () => {
    const f = fixture();
    const path = join(cwd, '.agents', 'AGENTS.md');
    f.selection.instructionSources = [path];
    f.expected.instructionSources = [path];
    await expect(verifyCodexConductorReadback(f)).rejects.toMatchObject({ code: 'selection' });
  });

  // matching provenance cannot override a contradictory or missing compatibility projection
  it.each(['missing', 'full-access', 'external', 'readonly', 'invalid-network', 'wrong-network', 'extra-root', 'missing-root',
    'duplicate-root', 'cwd-root', 'implicit-tmpdir', 'implicit-tmp', 'unknown-field'])('rejects %s sandbox readback before reading config', async mode => {
    const f = fixture();
    const projected = f.selection.sandbox as Record<string, unknown>;
    // vary only the coarse projection while retaining the exact named rule profile
    switch (mode) {
      case 'missing': f.selection.sandbox = undefined; break;
      case 'full-access': f.selection.sandbox = { type: 'dangerFullAccess' }; break;
      case 'external': f.selection.sandbox = { type: 'externalSandbox', networkAccess: 'restricted' }; break;
      case 'readonly': f.selection.sandbox = { type: 'readOnly', networkAccess: true }; break;
      case 'invalid-network': projected.networkAccess = 'true'; break;
      case 'wrong-network': projected.networkAccess = false; break;
      case 'extra-root': projected.writableRoots = ['/role/tmp', join(cwd, 'nested-write'), '/etc']; break;
      case 'missing-root': projected.writableRoots = ['/role/tmp']; break;
      case 'duplicate-root': projected.writableRoots = ['/role/tmp', '/role/tmp']; break;
      case 'cwd-root': projected.writableRoots = ['/role/tmp', cwd]; break;
      case 'implicit-tmpdir': projected.excludeTmpdirEnvVar = false; break;
      case 'implicit-tmp': projected.excludeSlashTmp = false; break;
      case 'unknown-field': projected.unprovenExtension = true; break;
    }
    await expect(verifyCodexConductorReadback(f)).rejects.toMatchObject({ code: 'selection' });
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'duplicate', 'unapproved-removed', 'daemon-enabled', 'bad-boolean', 'partial', 'oversized', 'cursor-cycle'])('rejects %s feature evidence', async drift => {
    const f = fixture();
    const row = f.rows.find(entry => entry.name === key)!;
    switch (drift) {
      case 'unknown': row.name = 'unknown_runtime_flag'; break;
      case 'duplicate': row.name = f.rows[0]!.name; break;
      case 'unapproved-removed': Object.assign(row, { stage: 'removed', enabled: true, defaultEnabled: true }); break;
      case 'daemon-enabled': f.rows.find(entry => entry.name === 'daemon_updates')!.enabled = true; break;
      case 'bad-boolean': Object.assign(row, { enabled: 'false' }); break;
      case 'partial': f.rows.pop(); break;
      case 'oversized': Object.assign(row, { description: 'x'.repeat(129 * 1024) }); break;
      case 'cursor-cycle':
        f.read.mockImplementation(async (method, params) => method === 'config/read' ? f.response : params.cursor === undefined
          ? { data: f.rows.slice(0, 10), nextCursor: 'same' } : { data: f.rows.slice(10, 20), nextCursor: 'same' });
        break;
    }
    await expect(verifyCodexConductorReadback(f)).rejects.toMatchObject({ code: 'features' });
  });

  // a read that finishes after ownership is lost cannot produce evidence
  it('rechecks independent ownership after native awaits', async () => {
    const f = fixture();
    f.read.mockImplementationOnce(async () => { f.current.mockReturnValue(false); return f.response; });
    await expect(verifyCodexConductorReadback(f)).rejects.toMatchObject({ code: 'stale' });
    expect(f.read).toHaveBeenCalledTimes(1);
  });

  // a different requested thread during the config read cannot redirect later feature reads
  it('rejects a selection expectation that changes while reading native config', async () => {
    const f = fixture();
    f.read.mockImplementationOnce(async () => { f.expected.threadId = 'replacement-thread'; return f.response; });
    await expect(verifyCodexConductorReadback(f)).rejects.toMatchObject({ code: 'stale' });
    expect(f.read).toHaveBeenCalledTimes(1);
  });

  // an imitation does not acquire compiler provenance by preserving a hash label
  it('refuses a structurally copied launch plan before readback', async () => {
    const f = fixture();
    await expect(verifyCodexConductorReadback({ ...f, launch: { ...f.launch } })).rejects.toMatchObject({ code: 'selection' });
    expect(f.read).not.toHaveBeenCalled();
  });
});

// option-only real pre-input readback from the pinned candidate under the actual empty-root gate
async function actual(candidate: string, network: boolean, omitManagedUpdate = false) {
  const path = await realpath(candidate);
  const input = await lstat(path);
  // never hash an unbounded or special opt-in input
  if (!input.isFile() || input.size <= 0 || input.size > 1024 * 1024 * 1024 || input.nlink !== 1) throw new Error('Native readback fixture binary unavailable');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  const program = { path, sha256: digest.digest('hex') };
  const { stdout } = await promisify(execFile)('/usr/bin/bwrap', ['--unshare-all', '--as-pid-1', '--new-session', '--die-with-parent', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--dir', '/fixture', '--ro-bind', path, '/runtime/codex', '--setenv', 'HOME', '/fixture',
    '--setenv', 'CODEX_HOME', '/fixture', '--chdir', '/fixture', '--', '/runtime/codex', 'features', 'list'],
    { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 8000, maxBuffer: 128 * 1024 });
  const launch = plan(stdout, false, network);
  // freeze only the private test inputs and forbid all real provider traffic
  const file = async (name: string, content: string) => {
    const path = join(root, name);
    await writeFile(path, content, { flag: 'wx', mode: 0o600 });
    return { path, sha256: createHash('sha256').update(content).digest('hex') };
  };
  const config = await file('config', launch.config);
  const requirements = await file('requirements', omitManagedUpdate ? launch.requirements.replace(/^daemon_updates = false\n/mu, '') : launch.requirements);
  const egress = await file('egress', launch.applicationEgress);
  const native = await prepareCodexConductorContainment({ program, config, requirements, egress, cwd, homeSource: home, tempSource: temp,
    args: launch.args, network: 'private-fixture', hiddenPaths: launch.hiddenPaths, readOnlyPaths: launch.readOnlyPaths }, async prepared => {
    expect(prepared).toMatchObject({ programSha256: program.sha256, configSha256: config.sha256, requirementsSha256: requirements.sha256,
      init: { namespacePid: 1, children: [] } });
  });
  const lines = createInterface({ input: native.stdout });
  native.stderr.resume();
  let current = true;
  const rpc = new CodexLineClient({
    send: line => { native.stdin.write(`${line}\n`); }, onLine: receive => { lines.on('line', receive); },
    onClose: close => { lines.on('close', close); }, close: () => { lines.close(); },
  }, {
    notification: () => undefined,
    request: () => { current = false; rpc.close(); },
    failed: () => { current = false; },
  });
  // terminate only the owned namespace if the metadata route stops responding
  const cap = setTimeout(() => { current = false; rpc.close(); void native.retire().catch(() => undefined); }, 15_000);
  try {
    await native.release();
    await rpc.request('initialize', { clientInfo: { name: 'rac-readback-test', version: '1' }, capabilities: { experimentalApi: true } });
    rpc.notify('initialized');
    const selection = await rpc.request('thread/start', { cwd, model: model.model, modelProvider: 'openai', approvalPolicy: 'never',
      permissions: 'rac-conductor', ephemeral: true, environments: [], runtimeWorkspaceRoots: [] });
    if (!isObject(selection) || !isObject(selection.thread) || typeof selection.thread.id !== 'string') throw new Error('Native readback fixture selection unavailable');
    // record the selected runtime's coarse fields independently before exact named policy comparison
    expect(selection.sandbox).toEqual({ type: 'workspaceWrite', writableRoots: expect.arrayContaining(['/role/tmp', join(cwd, 'nested-write')]),
      networkAccess: network, excludeTmpdirEnvVar: true, excludeSlashTmp: true });
    const expected = { threadId: selection.thread.id, ephemeral: true, environments: [], runtimeWorkspaceRoots: [], instructionSources: [] };
    const result = verifyCodexConductorReadback({ launch, expected, selection, current: () => current, read: (method, params) => rpc.request(method, params) });
    // the omitted managed flag remains live despite identical authored user config
    if (omitManagedUpdate) await expect(result).rejects.toMatchObject({ code: 'features' });
    else await expect(result).resolves.toMatchObject({ featureCount: Object.keys(launch.native.features).length });
  } finally {
    clearTimeout(cap);
    rpc.close();
    await native.retire();
  }
}

describe('selected real native effective readback before any input', () => {
  it.skipIf(selected === undefined)('checks the complete named policy with command networking disabled', async () => actual(selected!, false), 25_000);
  it.skipIf(selected === undefined)('checks the complete named policy with the selected public command domain', async () => actual(selected!, true), 25_000);
  it.skipIf(selected === undefined)('refuses daemon updates when local managed enforcement is omitted', async () => actual(selected!, true, true), 25_000);
});
