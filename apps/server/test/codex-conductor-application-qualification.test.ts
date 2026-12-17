import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp, type CodexConductorQualificationPorts } from '../src/app.js';
import { IntegrationGateway } from '../src/integrations/mcp/gateway.js';
import { DashboardUpdates } from '../src/dashboard/updates.js';
import { codexConductorInstallationKey, pinCodexConductorApplicationDirectory, readCodexConductorApplicationInstallation } from '../src/transports/codex-conductor-application-runtime.js';
import { codexConductorCatalogFingerprint } from '../src/transports/codex-conductor-holder.js';
import { codexConductorPrivatePoolPartitions, openCodexConductorPrivatePool } from '../src/transports/codex-conductor-private-pool.js';
import { digestCodexConductorRootArtifact } from '../src/transports/codex-conductor-qualification-artifact.js';
import { codexConductorQualificationEnvironment } from '../src/transports/codex-conductor-qualification-command.js';
import { testAuthService } from './helpers/auth.js';
import { testConfig, testProject } from './helpers/config.js';

const roots: string[] = [];
const compiled = process.env.RAC_CODEX_CONDUCTOR_QUALIFICATION_COMMAND_FIXTURE_ENTRY
  ?? fileURLToPath(new URL('../dist/transports/codex-conductor-qualification-command.js', import.meta.url));
// restore private test stores without touching real app state
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// build a deliberately distinct local application data root
async function fixture() {
  const root = await mkdtemp('/tmp/cc-app-qualification-');
  roots.push(root);
  return root;
}

// full root evidence changes on application tool code changes, even when native host code did not change
it('fingerprints actual built root bytes and rejects substituted source aliases', async () => {
  const root = await fixture();
  await mkdir(join(root, 'transports'));
  await writeFile(join(root, 'app.js'), '// actual built root');
  await writeFile(join(root, 'transports', 'codex-conductor-role-provider.js'), '// role process');
  const gateway = join(root, 'gateway.js');
  await writeFile(gateway, '// first tool policy');
  const before = digestCodexConductorRootArtifact(root);
  expect(digestCodexConductorRootArtifact(root)).toBe(before);
  await writeFile(gateway, '// changed tool policy');
  expect(digestCodexConductorRootArtifact(root)).not.toBe(before);
  await symlink(gateway, join(root, 'aliased.js'));
  expect(() => digestCodexConductorRootArtifact(root)).toThrow('Root artifact unavailable');
});

// finalize the real application services without starting a runner, holder, listener or predecessor
it('hands the private operator hook the real finalized app service owner without starting it', async () => {
  const root = await fixture();
  const place = join(root, 'selected-workspace');
  await mkdir(place, { mode: 0o700 });
  vi.stubEnv('RAC_SERVER_CHECKOUT', root);
  vi.stubEnv('RAC_CODEX_CONDUCTOR_INSTALLATION_FILE', join(root, 'unopened-installation.json'));
  vi.stubEnv('RAC_WATCHES_FILE', join(root, 'watches.json'));
  vi.stubEnv('RAC_QUEUED_PROMPTS_FILE', join(root, 'queue.json'));
  let finalized: CodexConductorQualificationPorts | undefined;
  const dashboards = new DashboardUpdates();
  const app = await buildApp(testConfig({ projects: [testProject({ path: place, identity: place, mode: 'directory', id: 'trial' })],
    conductor: { kind: 'pi', projectId: 'trial', model: 'synthetic/fixture', spawnKinds: ['pi'], maxWorkers: 1,
      maxSelfStartedTurnsPerHour: 1, scriptDeadlineMinutes: 1 },
    adapters: { codex: { program: '/usr/bin/false', args: [], env: {}, launchable: true, allowedModels: [{ model: 'fixture-model', effort: 'high' }] } } }),
  { auth: await testAuthService(), dashboardUpdates: dashboards, codexConductorQualification(ports) { finalized = ports; } });
  try {
    expect(finalized?.options.gateway).toBeInstanceOf(IntegrationGateway);
    expect(finalized?.options.place).toMatchObject({ projectId: 'trial', home: place, kind: 'directory' });
    expect(finalized?.options.allowModel('fixture-model')).toBe(true);
    expect(finalized?.options.allowModel('out-of-scope')).toBe(false);
    // the parent fingerprints the real complete gateway contract before reserving any native storage
    const options = finalized!.options;
    const catalog = options.gateway.codexConductorCatalog(options.principal('fixture-conductor'));
    expect(catalog[0]?.tools.length).toBeGreaterThan(100);
    expect(codexConductorCatalogFingerprint(catalog)).toMatch(/^[a-f0-9]{64}$/u);
    // capture can run inside a dashboard dispatch and must not await that same dashboard build
    const refresh = vi.spyOn(dashboards, 'refresh').mockRejectedValue(new Error('recursive effectful dashboard refresh'));
    expect(await options.capture('fixture-conductor', new AbortController().signal)).toMatchObject({ workers: [], dispatches: [], watches: [] });
    expect(refresh).not.toHaveBeenCalled();
    refresh.mockRestore();
    expect(finalized?.structured).toBe(app.structuredAgents);
    expect(finalized?.watches).toBe(app.watches);
    expect(await finalized?.structured.agents()).toEqual([]);
    expect(app.server.listening).toBe(false);
  } finally { await app.close(); }
});

// the command is explicit and cannot treat arguments, environment statuses or absent settings as approval
it.runIf(process.env.RAC_CODEX_CONDUCTOR_QUALIFICATION_COMMAND_ACTUAL === '1')('refuses an unconfigured compiled command without touching any credentials', async () => {
  const root = await fixture();
  const output = await promisify(execFile)(process.execPath, [compiled, '--target-holder'], { cwd: root, env: { HOME: root },
    timeout: 5000, maxBuffer: 4096 }).catch(error => error);
  expect(output.code).toBe(2);
  expect(JSON.parse(output.stdout)).toMatchObject({ schema: 'rac-codex-conductor-private-trial-error/v1',
    canEnableConductor: false, refused: 'app-isolation' });
});

// the real authored pi config still validates without importing ambient app state
it('preserves the same-path pi validation bridge while redirecting instance stores', () => {
  const source = { PI_CODING_AGENT_DIR: '/host/pi', RAC_HOST_NODE_BIN: '/host/node', RAC_HOST_REPOSITORY: '/host/repo',
    RAC_WATCHES_FILE: '/live/watches', RAC_SERVER_CHECKOUT: '/live/checkout', OPENAI_API_KEY: 'fixture-only' };
  expect(codexConductorQualificationEnvironment(source, '/isolated')).toEqual({
    PI_CODING_AGENT_DIR: source.PI_CODING_AGENT_DIR, RAC_HOST_NODE_BIN: source.RAC_HOST_NODE_BIN, RAC_HOST_REPOSITORY: source.RAC_HOST_REPOSITORY,
    RAC_SERVER_CHECKOUT: '/isolated', RAC_PASSWORD_HASH: '$argon2id$private-qualification-no-login',
    HOME: '/isolated/home', CODEX_HOME: '/isolated/home/codex', TMPDIR: '/isolated/tmp',
    XDG_CONFIG_HOME: '/isolated/home/config', XDG_STATE_HOME: '/isolated/home/state',
  });
});

// prove retirement in the standalone process before any app construction or native scope exists
it.runIf(process.env.RAC_CODEX_CONDUCTOR_QUALIFICATION_COMMAND_ACTUAL === '1')('retires a proven pre-app failure and permits another exact bounded attempt', async () => {
  const root = await fixture();
  const privateRoot = join(root, 'private');
  await mkdir(privateRoot, { mode: 0o700 });
  const rolePool = join(privateRoot, 'role'), metadataPool = join(privateRoot, 'metadata'), qualificationPool = join(privateRoot, 'trial');
  const qualificationAppPool = join(privateRoot, 'scratch'), credentialDirectory = join(root, 'unused-auth');
  const configPath = join(root, 'malformed-config.json'), installationPath = join(privateRoot, 'installation.json');
  for (const path of [rolePool, metadataPool, qualificationPool, qualificationAppPool, credentialDirectory]) await mkdir(path, { mode: 0o700 });
  const source = (name: string) => ({ path: join(privateRoot, name), sha256: 'd'.repeat(64) });
  const publicOrigin = 'https://fixture.example';
  await writeFile(configPath, JSON.stringify({ publicOrigin, projects: 'deliberately malformed' }), { mode: 0o600 });
  await writeFile(installationPath, JSON.stringify({ schema: 'rac-codex-conductor-installation/v1',
    privateRoot, rolePool, metadataPool, qualificationPool, qualificationAppPool, credentialDirectory,
    operatorHome: root, hostProc: '/proc', program: source('unused-program'), helper: source('unused-helper'),
    featureInventory: source('unused-inventory'), model: { model: 'fixture-model', effort: 'high' },
    node: { canonicalPath: '/no-fixture-node', device: '1', inode: '2', nodeVersion: '22.24.0', nodeSha256: 'd'.repeat(64) },
    expected: { ephemeral: false, environments: [], runtimeWorkspaceRoots: [], instructionSources: [] }, toolMode: 'direct' }), { mode: 0o600 });
  const secret = Buffer.alloc(48, 7).toString('base64url');
  // each retry gets a different fsynced evidence row but never crosses the app boundary
  for (const attempt of [1, 2]) {
    const output = await promisify(execFile)(process.execPath, [compiled, '--target-holder'], { cwd: root,
      env: { HOME: root, RAC_CONFIG: configPath, RAC_CODEX_CONDUCTOR_INSTALLATION_FILE: installationPath, RAC_SESSION_SECRET: secret },
      timeout: 5000, maxBuffer: 4096 }).catch(error => error);
    expect(output.code, `attempt ${attempt}`).toBe(2);
    expect(JSON.parse(output.stdout)).toMatchObject({ canEnableConductor: false, stage: 'config-validation', preAppRetired: true });
  }
  const master = codexConductorInstallationKey(publicOrigin, readCodexConductorApplicationInstallation(installationPath), secret);
  const key = createHmac('sha256', master).update('rac-conductor/qualification-app-pool/v1\0').update(qualificationAppPool).digest();
  master.fill(0);
  const pool = openCodexConductorPrivatePool({ directory: pinCodexConductorApplicationDirectory(qualificationAppPool), key,
    limits: codexConductorPrivatePoolPartitions.qualificationApp, current: () => true, freshDirectory: () => false, verifyRetired: () => false });
  key.fill(0);
  try {
    const entries = pool.allocations();
    expect(entries).toMatchObject({ ok: true, value: [{ retired: true }, { retired: true }] });
    if (!entries.ok) throw new Error('fixture pool unavailable');
    // read only the recorded positive no-app artifact under each exact reservation
    for (const entry of entries.value) {
      const { payload } = JSON.parse(await readFile(join(entry.allocation.directory.path, 'pre-app-no-effect.json'), 'utf8'));
      expect(JSON.parse(payload)).toMatchObject({ appEntered: false, stage: 'config-validation',
        descriptorSha256: entry.allocation.request.descriptorSha256 });
    }
  } finally { pool.close(); }
}, 15_000);
