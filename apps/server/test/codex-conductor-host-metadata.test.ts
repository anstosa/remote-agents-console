import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileCodexConductorLaunch } from '../src/adapters/codex-conductor-launch.js';
import { compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { bindCodexConductorHostMetadataDescriptor, codexConductorHostMetadataSchema, publishCodexConductorHostMetadataDelivery,
  readCodexConductorHostMetadataFailure, readCodexConductorHostMetadataReceipt, runCodexConductorHostMetadata } from '../src/transports/codex-conductor-host-metadata.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';
import { isCodexConductorMetadataNoDispatch, observeCodexConductorTargetMetadata } from '../src/transports/codex-conductor-host-launcher.js';
import { codexConductorCatalogFingerprint } from '../src/transports/codex-conductor-holder.js';
import { codexConductorPrivatePoolPartitions, openCodexConductorPrivatePool } from '../src/transports/codex-conductor-private-pool.js';
import { observeCodexConductorInstallationFoundation } from '../src/transports/codex-conductor-target-qualification.js';
import { runCodexConductorTargetProbe } from '../src/transports/codex-conductor-target-probe.js';
import { codexConductorAppCatalogFixture } from './helpers/codex-conductor-app-catalog.js';

vi.mock('../src/transports/codex-conductor-target-probe.js', () => ({
  // unit fixtures verify the post-probe metadata protocol through actual containment
  runCodexConductorTargetProbe: vi.fn(),
}));


const cleanup: string[] = [];
const model = 'fixture-model';
const threadId = 'fixture-metadata-thread';
const canIsolate = process.platform === 'linux' && spawnSync('/usr/bin/cc', ['--version']).status === 0
  && spawnSync('/usr/bin/bwrap', ['--unshare-all', '--as-pid-1', '--share-net', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--', '/usr/bin/true'], { timeout: 5000 }).status === 0;

// keep cleanup inside individually created fixture roots
afterEach(async () => {
  for (const root of cleanup.splice(0).reverse()) await rm(root, { recursive: true, force: true });
});

// commit only exact synthetic data or compiler bytes
function sha(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

// capture real inode coordinates from known fixture sources
function directory(path: string) {
  const s = lstatSync(path, { bigint: true });
  return { device: String(s.dev), inode: String(s.ino), path, uid: Number(s.uid) };
}

// reproduce bounded cached wire without using or copying credentials
function cached(launch: ReturnType<typeof compileCodexConductorLaunch>, cwd: string, auth: string, dynamicTools: readonly unknown[]) {
  const s = lstatSync(auth, { bigint: true });
  const { profile, features, commandEnvironment } = launch.native;
  const source = { type: 'systemRequirementsToml', file: '/etc/codex/requirements.toml' };
  return { status: 'available', snapshot: {
    thread: { id: threadId, ephemeral: false, cwd, model, modelProvider: 'openai', reasoningEffort: 'high',
      environments: [], parentThreadId: null, attachedToThreadId: null, forkedFromId: null },
    settings: { model, modelProvider: 'openai', reasoningEffort: 'high', cwd, serviceTier: null, multiAgentMode: 'explicitRequestOnly',
      approvalPolicy: 'never', approvalsReviewer: 'user', activePermissionProfile: { id: 'rac-conductor', extends: null },
      sandbox: { type: 'workspaceWrite', writableRoots: ['/role/tmp'], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      runtimeWorkspaceRoots: [cwd], instructionSources: [], permissionProfile: { type: 'managed', network: 'restricted',
        file_system: { type: 'restricted', entries: Object.entries(profile.filesystem).map(([path, access]) =>
          ({ path: path === ':root' ? { type: 'special', value: { kind: 'root' } } : { type: 'path', path }, access })) } } },
    config: {
      origins: { default_permissions: { name: { type: 'user', file: '/role/home/config.toml', profile: null }, version: `sha256:${'a'.repeat(64)}` } },
      commandEnvironmentSha256: sha(JSON.stringify(Object.fromEntries(Object.entries(commandEnvironment)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)))),
      config: { model, model_provider: 'openai', model_reasoning_effort: 'high', default_permissions: 'rac-conductor',
        approval_policy: 'never', allow_login_shell: false, cli_auth_credentials_store: 'file', check_for_update_on_startup: false,
        web_search: 'disabled', chatgpt_base_url: 'https://chatgpt.com/backend-api/', mcp_servers: {}, model_providers: {}, profiles: {},
        marketplaces: {}, plugins: {}, project_root_markers: ['.git'], project_doc_fallback_filenames: [], project_doc_max_bytes: 32768,
        include_collaboration_mode_instructions: true, include_permissions_instructions: true, include_environment_context: true,
        include_environment_context_time: true, include_apps_instructions: true, hide_agent_reasoning: false,
        analytics: { enabled: false }, feedback: { enabled: false }, cloud: { skills: { enabled: false } },
        history: { persistence: 'save-all', max_bytes: null }, mcp_oauth_credentials_store: 'auto', file_opener: 'vscode',
        background_terminal_max_timeout: 300000, agents: { enabled: false }, shell_environment_policy: { inherit: 'none', set: {} },
        permissions: { 'rac-conductor': { ...profile, extends: null } }, features } },
    requirements: { ...launch.applicationRequirements, applicationSource: source, featuresSource: source },
    features: Object.entries(features).map(([name, enabled]) => ({ name, stage: 'stable', enabled, defaultEnabled: false,
      displayName: null, description: null, announcement: null })),
    account: { userId: 'fixture-user', workspaceId: 'fixture-account', planType: 'plus', backendOrigin: 'https://chatgpt.com',
      accountRoutingOverride: 'NO_CONSTRAINT' },
    models: [{ model, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['high'], metadata: { contextWindow: 128000,
      maxContextWindow: 128000, resolvedContextWindow: 128000, usableContextWindow: 121600, effectiveContextWindowPercent: 95,
      configuredAutoCompactTokenLimit: null, autoCompactTokenLimit: 110000, truncationPolicy: { mode: 'tokens', limit: 10000 },
      inputModalities: ['text'], toolMode: 'direct', shellType: 'unified_exec', visibility: 'list', supportedInApi: true } }],
    mainContext: null, dynamicTools,
    continuity: { sourceId: 'rac.console', threadId, windowId: 'fixture-window', authGeneration: '1', applicationPolicyRevision: '1',
      authFileRevision: { device: String(s.dev), inode: String(s.ino), size: String(s.size), ctimeSeconds: String(s.ctimeNs / 1_000_000_000n),
        ctimeNanoseconds: String(s.ctimeNs % 1_000_000_000n), mtimeSeconds: String(s.mtimeNs / 1_000_000_000n),
        mtimeNanoseconds: String(s.mtimeNs % 1_000_000_000n) }, cloud: { source: 'notRequiredForVerifiedPersonalPlan' } } } };
}

// one real native fixture runs only fixed stdio metadata and never contacts a provider
type HostileMetadata = 'request' | 'guardian';

function nativeSource(result: ReturnType<typeof cached>, hostile: HostileMetadata | undefined, rpcError: boolean) {
  return String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
int main(void) {
  const char *credentials = getenv("CODEX_CREDENTIALS_DIRECTORY_FD");
  struct stat pinned;
  if (!credentials || fstat(atoi(credentials), &pinned) || !S_ISDIR(pinned.st_mode)) return 8;
  FILE *trace = fopen("metadata-native.log", "w");
  FILE *scratch = fopen("/role/home/scratch", "w");
  if (!trace || !scratch) return 9;
  fputs("temporary", scratch);
  fclose(scratch);
  const char *methods[] = {"initialize","initialized","account/read","model/list","thread/start","thread/contextRefresh/readback"};
  const char *results[] = {"{\"codexHome\":\"/role/home\"}","{}","{}","{}",
    ${JSON.stringify(JSON.stringify({ thread: { id: threadId } }))},${JSON.stringify(JSON.stringify(result))}};
  static char line[2 * 1024 * 1024];
  size_t i = 0;
  int initialCacheRead = 1;
  while (fgets(line, sizeof(line), stdin)) {
    if (i >= 6) return 10;
    char expected[128];
    snprintf(expected, sizeof(expected), "\"method\":\"%s\"", methods[i]);
    fputs(line, trace);
    fflush(trace);
    if (!strstr(line, expected)) return 11;
    if (i == 1) { i++; continue; }
    char *id = strstr(line, "\"id\":\"");
    if (!id) return 12;
    id += 6;
    char *end = strchr(id, '"');
    if (!end) return 13;
    *end = 0;
    /* interleave bounded informational notices without settling the outstanding request */
    if (i == 2) {
      puts("{\"method\":\"configWarning\",\"params\":{\"summary\":\"fixture informational notice\"}}");
      puts("{\"method\":\"skills/changed\",\"params\":{}}");
    }
    if (i == 2 && ${rpcError ? '1' : '0'}) {
      printf("{\"id\":\"%s\",\"error\":{\"code\":-32603,\"message\":\"fixture-private-value\",\"data\":{\"secret\":\"fixture-private-value\"}}}\n", id);
      fflush(stdout);
      continue;
    }
    if (i == 4 && ${hostile === 'request' ? '1' : '0'}) {
      puts("{\"id\":44,\"method\":\"item/tool/requestUserInput\",\"params\":{\"threadId\":\"${threadId}\"}}");
    }
    if (i == 4 && ${hostile === 'guardian' ? '1' : '0'}) {
      puts("{\"method\":\"guardianWarning\",\"params\":{\"threadId\":\"${threadId}\",\"message\":\"fixture guardian notice\"}}");
    }
    /* interleave advisory notices after the thread is selected */
    if (i == 5 && initialCacheRead) {
      initialCacheRead = 0;
      puts("{\"method\":\"warning\",\"params\":{\"threadId\":null,\"message\":\"fixture advisory warning\"}}");
      puts("{\"method\":\"deprecationNotice\",\"params\":{\"summary\":\"fixture API deprecation\",\"details\":null}}");
      puts("{\"method\":\"account/updated\",\"params\":{\"authMode\":null,\"planType\":null,\"reason\":\"workspaceRoutingReady\"}}");
      puts("{\"method\":\"account/rateLimits/updated\",\"params\":{\"rateLimits\":{}}}");
      printf("{\"id\":\"%s\",\"result\":{\"status\":\"unavailable\"}}\n", id);
      fflush(stdout);
      continue;
    }
    printf("{\"id\":\"%s\",\"result\":%s}\n", id, results[i]);
    fflush(stdout);
    i++;
  }
  return 0;
}
`;
}

// allocate only inert fixture identity, executable and compiler data
async function fixture(options: { compile?: boolean; hostile?: HostileMetadata; rpcError?: boolean; wide?: true } = {}) {
  const root = await mkdtemp('/tmp/rac-metadata-');
  cleanup.push(root);
  vi.mocked(runCodexConductorTargetProbe).mockResolvedValue({ sha256: '1'.repeat(64), resourceSha256: '2'.repeat(64),
    runnerPid: 1234, runnerStartTime: '1234', outerNetworkNamespace: snapshotCodexConductorHostSelf('/proc').namespaces.net });
  const allocation = join(root, 'private');
  const cwd = join(root, 'work');
  const operator = join(root, 'operator');
  const creds = join(operator, 'credentials');
  const [bootstrap, inputs, home, temp] = ['bootstrap', 'inputs', 'home', 'temp'].map(name => join(allocation, name)) as [string, string, string, string];
  for (const name of [allocation, cwd, operator, creds, bootstrap, inputs, home, temp]) await mkdir(name, { mode: 0o700 });
  const catalog = options.wide === true ? await codexConductorAppCatalogFixture(root, cwd) : [];
  const auth = join(creds, 'auth.json');
  await writeFile(auth, '{"fixture":"not-a-token"}', { mode: 0o600 });
  const policy = compileCodexConductorPolicy({ allowWrite: [], denyWrite: [], denyRead: [], allowedDomains: [], deniedDomains: ['*'], env: [] },
    { cwd, operatorHome: operator, roleHome: '/role/home', tempDirectory: '/role/tmp', namespaceStorage: { roleHomeSource: home, tempDirectorySource: temp },
      privatePaths: [allocation], protectedRoots: [], readOnlyPaths: [], commandEnvironment: {} });
  const launch = compileCodexConductorLaunch({ policy, cwd, model: { model, effort: 'high' }, providerOrigins: ['https://chatgpt.com:443', 'https://auth.openai.com:443'],
    toolMode: 'direct', featureInventory: 'shell_tool stable true\nunified_exec stable true\nview_image stable true\ndefault_mode_request_user_input stable false\nnetwork_proxy stable false\ncode_mode_host stable true\ndaemon_updates stable true\nin_app_updates stable true\n' });
  const executable = join(root, 'native');
  // compile a local harmless fixed transcript driver only if intentionally launched
  if (options.compile !== false) {
    const source = join(root, 'fixture.c');
    await writeFile(source, nativeSource(cached(launch, cwd, auth, catalog), options.hostile, options.rpcError === true), { mode: 0o600 });
    const cc = spawnSync('/usr/bin/cc', ['-Wall', '-Werror', '-o', executable, source], { timeout: 5000, encoding: 'utf8' });
    expect(cc.status, cc.stderr).toBe(0);
  } else await writeFile(executable, 'fixture not executed', { mode: 0o600 });
  // keep compiled source paths and content identities explicit
  async function input(path: string, bytes?: string) {
    if (bytes !== undefined) await writeFile(path, bytes, { mode: 0o600 });
    const { uid: _uid, ...id } = directory(path);
    return { ...id, sha256: sha(await readFile(path)) };
  }
  const descriptor = { schema: codexConductorHostMetadataSchema, allocation: directory(allocation), bootstrap: directory(bootstrap), inputs: directory(inputs),
    ...(catalog.length === 0 ? {} : { approvedCatalog: [...catalog] }),
    containment: { program: await input(executable), helper: await input(realpathSync('/usr/bin/true')), config: await input(join(inputs, 'config'), launch.config),
      requirements: await input(join(inputs, 'requirements'), launch.requirements), egress: await input(join(inputs, 'egress'), launch.applicationEgress),
      cwd: directory(cwd), homeSource: directory(home), tempSource: directory(temp), credentialDirectory: directory(creds),
      hiddenPaths: launch.hiddenPaths, readOnlyPaths: launch.readOnlyPaths },
    roleLaunch: { ...launch.source!, model, effort: 'high', expected: { ephemeral: false, environments: [], runtimeWorkspaceRoots: [cwd], instructionSources: [] } } };
  const binding = bindCodexConductorHostMetadataDescriptor(descriptor);
  const owner = snapshotCodexConductorHostSelf('/proc');
  const physicalRoot = statSync('/proc/self/root', { bigint: true });
  const run = { binding, nonce: randomUUID(), owner: { pid: owner.hostPid, startTime: owner.startTime, bootId: owner.bootId },
    key: Buffer.alloc(32, 29), launch: { owner, root: { device: String(physicalRoot.dev), inode: String(physicalRoot.ino) } },
    moduleClosureSha256: 'b'.repeat(64), current: () => true, signal: new AbortController().signal };
  return { descriptor, run, root, bootstrap, cwd, home, temp, auth, catalog };
}

describe('Codex Conductor metadata descriptor', () => {
  // only the new strict data projection may use this path
  it('refuses productive or caller-defined capability input', async () => {
    const f = await fixture({ compile: false });
    expect(() => bindCodexConductorHostMetadataDescriptor({ ...f.descriptor, qualification: { accountDigest: 'a'.repeat(64) } })).toThrow();
    expect(() => bindCodexConductorHostMetadataDescriptor({ ...f.descriptor, containment: { ...f.descriptor.containment, args: ['exec'] } })).toThrow();
    expect(() => bindCodexConductorHostMetadataDescriptor({ ...f.descriptor, roleLaunch: { ...f.descriptor.roleLaunch,
      providerOrigins: ['https://somewhere.invalid:443', 'https://auth.openai.com:443'] } })).toThrow();
    expect(() => bindCodexConductorHostMetadataDescriptor({ ...f.descriptor, bootstrap: f.descriptor.inputs })).toThrow();
    expect(readCodexConductorHostMetadataReceipt(f.run)).toBeUndefined();
  });

  // immutable delivery will not overwrite a possibly owned older publication
  it('cannot publish a second delivery or treat it as metadata evidence', async () => {
    const f = await fixture({ compile: false });
    publishCodexConductorHostMetadataDelivery(f.run);
    expect(() => publishCodexConductorHostMetadataDelivery(f.run)).toThrow();
    expect(readCodexConductorHostMetadataReceipt(f.run)).toBeUndefined();
  });

  // an exact pre-dispatch receipt can retire its bound row but copied evidence has no authority
  it('issues only the actual pre-dispatch terminal witness and releases only that metadata charge', async () => {
    const f = await fixture({ compile: false });
    const canonicalPath = realpathSync(process.execPath);
    const { device, inode } = directory(canonicalPath);
    const nodeVersion = process.versions.node;
    const nodeSha256 = sha(readFileSync(canonicalPath));
    const image = { canonicalPath, device, inode, nodeVersion, nodeSha256,
      fingerprint: sha(JSON.stringify([canonicalPath, nodeSha256, nodeVersion])) };
    const noDispatch = vi.fn();
    const input = { image, binding: f.run.binding, hostProc: '/proc', current: () => true, noDispatch };
    expect(await observeCodexConductorTargetMetadata({ ...input, environment: {} })).toBeUndefined();
    expect(noDispatch).toHaveBeenCalledOnce();
    const proof = noDispatch.mock.calls[0]![0];
    expect(proof).toMatchObject({ descriptorSha256: f.run.binding.descriptorSha256, bootstrap: f.descriptor.bootstrap,
      allocation: f.descriptor.allocation });
    expect(isCodexConductorMetadataNoDispatch(proof)).toBe(true);
    expect(isCodexConductorMetadataNoDispatch({ ...proof })).toBe(false);
    expect(await readdir(f.bootstrap)).toEqual([]);

    const poolPath = join(f.root, 'pool');
    await mkdir(poolPath, { mode: 0o700 });
    const poolDirectory = directory(poolPath);
    const key = Buffer.alloc(32, 42);
    const source = f.run.binding.descriptor;
    const role = source.roleLaunch;
    const selected = { image, program: source.containment.program, helper: source.containment.helper!,
      credentialDirectory: source.containment.credentialDirectory, placeId: 'fixture-place', projectId: 'fixture-project',
      cwd: f.cwd, model: { model, effort: 'high' } };
    const options = { scope: selected, directory: poolDirectory, poolKey: key, hostProc: '/proc', environment: {},
      current: () => true, signal: new AbortController().signal,
      // use the actual scoped compiler with the exact reservation directories
      plan(storage: { home: ReturnType<typeof directory>; temp: ReturnType<typeof directory> }) {
        const policy = compileCodexConductorPolicy(role.policy.settings, { ...role.policy.scope, privatePaths: [poolPath],
          namespaceStorage: { roleHomeSource: storage.home.path, tempDirectorySource: storage.temp.path } });
        return { compiled: compileCodexConductorLaunch({ policy, cwd: f.cwd, model: selected.model, featureInventory: role.featureInventory,
          providerOrigins: role.providerOrigins, toolMode: role.toolMode }), expected: role.expected };
      },
    };
    expect(await observeCodexConductorInstallationFoundation(options)).toBeUndefined();
    expect(await observeCodexConductorInstallationFoundation(options)).toBeUndefined();
    const pool = openCodexConductorPrivatePool({ directory: poolDirectory, key, limits: codexConductorPrivatePoolPartitions.metadata,
      current: () => true, freshDirectory: () => false, verifyRetired: () => false });
    key.fill(0);
    try { expect(pool.allocations()).toMatchObject({ ok: true, value: [{ retired: true }, { retired: true }] }); }
    finally { pool.close(); }
  });
});

describe.runIf(canIsolate)('real contained Codex Conductor metadata preflight', () => {
  // the opt-in runs the actual locally built package graph through the detached sealed host
  it.runIf(process.env.RAC_CODEX_CONDUCTOR_SEALED_METADATA === '1' && existsSync('/usr/bin/tmux'))(
    'sealed target rejects a fake package before native metadata can use the credential source', async () => {
      const f = await fixture();
      const tmux = join(f.root, 'tmux');
      const socket = join(tmux, 'default');
      await mkdir(tmux, { mode: 0o700 });
      const command = spawnSync('/usr/bin/tmux', ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'metadata-fixture', '/usr/bin/sleep 45'],
        { timeout: 5000, encoding: 'utf8' });
      expect(command.status, command.stderr).toBe(0);
      try {
        const canonicalPath = realpathSync(process.execPath);
        const nodeVersion = process.versions.node;
        const nodeSha256 = sha(readFileSync(canonicalPath));
        const p = statSync(canonicalPath, { bigint: true });
        // the real peer verifier requires exactly the compiled module graph, not a Vitest transformed source
        const compiled = new URL('../dist/transports/codex-conductor-host-launcher.js', import.meta.url).href;
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
const {observeCodexConductorTargetMetadata}=await import(process.argv[1]);
const input=JSON.parse(process.argv[2]);
let beforeDispatch=false;
const value=await observeCodexConductorTargetMetadata({...input,current:()=>true,signal:AbortSignal.timeout(35000),noDispatch(){beforeDispatch=true;}});
console.log(JSON.stringify({value:value??null,beforeDispatch}));
`, compiled, JSON.stringify({ binding: f.run.binding, image: { canonicalPath, nodeVersion, nodeSha256,
          device: String(p.dev), inode: String(p.ino), fingerprint: sha(JSON.stringify([canonicalPath, nodeSha256, nodeVersion])) },
        hostProc: '/proc', environment: { RAC_HOST_REPOSITORY: realpathSync(fileURLToPath(new URL('../../../', import.meta.url))),
          RAC_HOST_NODE_BIN: canonicalPath, RAC_HOST_TMUX_DIR: tmux } })], { timeout: 38_000, encoding: 'utf8', maxBuffer: 1024 * 1024 });
        expect(child.status, child.stderr).toBe(0);
        const output: unknown = JSON.parse(child.stdout);
        const artifacts = await readdir(f.bootstrap);
        const terminal = artifacts.includes('terminal.json') ? JSON.parse(await readFile(join(f.bootstrap, 'terminal.json'), 'utf8')) : undefined;
        expect(output).toEqual({ value: null, beforeDispatch: false });
        expect(terminal, JSON.stringify({artifacts,stderr:child.stderr})).toMatchObject({ code: 1, child: expect.objectContaining({ pid: expect.any(Number) }) });
        expect(artifacts.sort()).toEqual(['child.json', 'launch.json', 'metadata-delivered.json', 'ready.json', 'terminal.json']);
        expect(existsSync(join(f.cwd, 'metadata-native.log'))).toBe(false);
        expect(await readdir(f.home)).toEqual([]);
        expect(await readdir(f.temp)).toEqual([]);
      } finally {
        // only this dedicated test tmux socket belongs to the fixture
        spawnSync('/usr/bin/tmux', ['-S', socket, 'kill-server'], { timeout: 5000 });
      }
    }, 40_000);

  // pre-native probe failures expose only a fixed phase and never become retirement evidence
  it('records bounded preparation diagnostics without minting native receipts', async () => {
    const f = await fixture();
    publishCodexConductorHostMetadataDelivery(f.run);
    vi.mocked(runCodexConductorTargetProbe).mockRejectedValueOnce(new Error('fixture-private-value'));
    await expect(runCodexConductorHostMetadata(f.run)).rejects.toThrow('Conductor sealed metadata unavailable');
    const diagnostic = await readFile(join(f.bootstrap, 'metadata-preparation-diagnostic.json'), 'utf8');
    expect(JSON.parse(diagnostic)).toMatchObject({ row: { schema: 'rac-codex-conductor-metadata-preparation-diagnostic/v1', phase: 'synthetic' } });
    expect(diagnostic).not.toContain('fixture-private-value');
    expect(readCodexConductorHostMetadataFailure(f.run)).toBeUndefined();
    expect(readCodexConductorHostMetadataReceipt(f.run)).toBeUndefined();
    expect(await readdir(f.home)).toEqual([]);
    expect(await readdir(f.temp)).toEqual([]);
  });

  // check actual no-turn stdio, retirement, private cleanup and independent HMAC custody
  it.each(['empty', 'app'] as const)('reads only the exact selected %s catalog and retires without a turn', async variant => {
    const f = await fixture(variant === 'app' ? { wide: true } : {});
    publishCodexConductorHostMetadataDelivery(f.run);
    await runCodexConductorHostMetadata(f.run);
    const methods = (await readFile(join(f.cwd, 'metadata-native.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(methods.map(item => item.method)).toEqual(['initialize', 'initialized', 'account/read', 'model/list', 'thread/start',
      'thread/contextRefresh/readback', 'thread/contextRefresh/readback']);
    expect(methods[2]?.params).toEqual({ refreshToken: false });
    expect(methods[4]?.params).toMatchObject({ permissions: 'rac-conductor', contextRefreshSource: 'rac.console', dynamicTools: f.catalog, ephemeral: false });
    // the full app catalog exercises both directions above the ordinary 256 kib wire bound
    if (variant === 'app') expect(Buffer.byteLength(JSON.stringify(methods[4]))).toBeGreaterThan(256 * 1024);
    expect(methods[5]?.params).toEqual({ threadId });
    expect(methods[6]?.params).toEqual({ threadId });
    expect(methods[6]?.id).not.toBe(methods[5]?.id);
    const receipt = readCodexConductorHostMetadataReceipt(f.run);
    expect(receipt).toMatchObject({ nonce: f.run.nonce, observed: { toolCatalogSha256: codexConductorCatalogFingerprint(f.catalog),
      models: [expect.objectContaining({ model })] } });
    expect(() => lstatSync(`/proc/${receipt!.native.pid}`)).toThrow();
    expect(await readdir(f.home)).toEqual([]);
    expect(await readdir(f.temp)).toEqual([]);
    expect(await readdir(f.bootstrap)).toEqual(['metadata-delivered.json', 'metadata.json']);
    expect(await readFile(f.auth, 'utf8')).toBe('{"fixture":"not-a-token"}');
    expect(readCodexConductorHostMetadataReceipt({ ...f.run, key: Buffer.alloc(32, 28) })).toBeUndefined();
    expect(readCodexConductorHostMetadataReceipt({ ...f.run, nonce: randomUUID() })).toBeUndefined();
  });

  // the child gets no answer, fallback, cached continuation or receipt after an unexpected server request
  it.each(['request', 'guardian'] as const)('retires without proceeding past a native %s', async hostile => {
    const f = await fixture({ hostile });
    publishCodexConductorHostMetadataDelivery(f.run);
    await expect(runCodexConductorHostMetadata(f.run)).rejects.toThrow('Conductor sealed metadata unavailable');
    const trace = await readFile(join(f.cwd, 'metadata-native.log'), 'utf8');
    expect(trace).toContain('thread/start');
    expect(trace).not.toMatch(/thread\/contextRefresh\/readback|"result"/u);
    expect(readCodexConductorHostMetadataReceipt(f.run)).toBeUndefined();
    expect(readCodexConductorHostMetadataFailure(f.run)).toMatchObject({ phase: 'select', protocol: hostile === 'request'
      ? { kind: 'unexpected-request', method: 'item/tool/requestUserInput' }
      : { kind: 'unexpected-notification', method: 'guardianWarning' } });
  });

  // a native rpc refusal carries only a method and code after both exact processes have exited
  it('publishes a content-free signed metadata failure after actual native and monitor retirement', async () => {
    const f = await fixture({ rpcError: true });
    publishCodexConductorHostMetadataDelivery(f.run);
    await expect(runCodexConductorHostMetadata(f.run)).rejects.toThrow('Conductor sealed metadata unavailable');
    const failure = readCodexConductorHostMetadataFailure(f.run);
    expect(failure).toMatchObject({ phase: 'account', rpc: { method: 'account/read', code: -32603 },
      protocol: { kind: 'rpc-error', method: 'account/read' }, nonce: f.run.nonce });
    expect(() => lstatSync(`/proc/${failure!.native.pid}`)).toThrow();
    expect(() => lstatSync(`/proc/${failure!.monitor.pid}`)).toThrow();
    expect(await readFile(join(f.bootstrap, 'metadata-failure.json'), 'utf8')).not.toContain('fixture-private-value');
    expect(readCodexConductorHostMetadataFailure({ ...f.run, key: Buffer.alloc(32, 28) })).toBeUndefined();
    expect(readCodexConductorHostMetadataReceipt(f.run)).toBeUndefined();
  });

  // even genuine key bytes cannot replace a post-delivery signed marker
  it('does not release native while the exact sender delivery has not completed', async () => {
    const f = await fixture();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 150);
    try { await expect(runCodexConductorHostMetadata({ ...f.run, signal: controller.signal })).rejects.toThrow(); }
    finally { clearTimeout(timer); }
    await expect(readFile(join(f.cwd, 'metadata-native.log'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(f.bootstrap)).toEqual([]);
    expect(readCodexConductorHostMetadataFailure(f.run)).toBeUndefined();
  });
});
