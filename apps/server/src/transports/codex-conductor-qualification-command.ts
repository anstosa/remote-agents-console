import { createHash, createHmac, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type { CodexConductorQualificationPorts } from '../app.js';
import { pinCodexConductorApplicationDirectory, readCodexConductorApplicationInstallation, codexConductorInstallationKey } from './codex-conductor-application-runtime.js';
import { collectCodexConductorApplicationTargetHolder, type CodexConductorTrialEvidence } from './codex-conductor-application-qualification.js';
import { captureCodexConductorRootArtifact } from './codex-conductor-qualification-artifact.js';
import { codexConductorPrivatePoolPartitions, openCodexConductorPrivatePool, type CodexConductorPrivateAllocation } from './codex-conductor-private-pool.js';

const refused = 'Codex Conductor isolated qualification unavailable';
const kept = new Set(['PATH', 'LANG', 'LC_ALL', 'TZ', 'RAC_CONFIG', 'RAC_SESSION_SECRET', 'RAC_CODEX_CONDUCTOR_INSTALLATION_FILE',
  'RAC_TMUX_BIN', 'RAC_HOST_TMUX_DIR', 'RAC_HOST_TMUX_SOURCE', 'RAC_HOST_REPOSITORY', 'RAC_HOST_WORKSPACE',
  'RAC_HOST_NODE_BIN', 'RAC_HOST_INTERACTIVE_SHELL', 'RAC_HOST_PATH', 'RAC_HOST_UID', 'RAC_HOST_PROC', 'PI_CODING_AGENT_DIR']);
type TrialPhase = 'pool' | 'config-validation' | 'app-build' | 'target-collector' | 'publication';
type PreAppRetirement = Readonly<{ schema: 'rac-codex-conductor-private-pre-app/v1'; stage: 'pool' | 'config-validation';
  descriptorSha256: string; appEntered: false }>;

// report a fixed diagnostic stage without disclosing raw config or exception text
class TrialRefusal extends Error {
  constructor(readonly stage: TrialPhase, readonly preAppRetired: boolean) { super(refused); }
}

// no migrations, ambient credentials or mutable external state are used to load the target config
function readConfig(path: string): Readonly<{ raw: unknown; digest: string }> {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(file, { bigint: true });
    const stable = (info: typeof before) => info.dev === before.dev && info.ino === before.ino && info.size === before.size
      && info.mode === before.mode && info.ctimeNs === before.ctimeNs && info.mtimeNs === before.mtimeNs;
    if (!before.isFile() || before.size < 1n || before.size > 2n * 1024n ** 2n || realpathSync(path) !== path
        || !stable(lstatSync(path, { bigint: true }))) throw new Error(refused);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const size = readSync(file, bytes, 0, bytes.length, 0);
    // both original fd and current mounted name must supply exactly these bytes
    if (BigInt(size) !== before.size || !stable(fstatSync(file, { bigint: true })) || !stable(lstatSync(path, { bigint: true }))) throw new Error(refused);
    const used = bytes.subarray(0, size);
    return { raw: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(used)), digest: createHash('sha256').update(used).digest('hex') };
  } finally { closeSync(file); }
}

// retain the existing same-path pi bridge only for unchanged authored config validation
export function codexConductorQualificationEnvironment(source: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(source).filter(([key]) => kept.has(key))),
    RAC_SERVER_CHECKOUT: root, RAC_PASSWORD_HASH: '$argon2id$private-qualification-no-login',
    HOME: join(root, 'home'), CODEX_HOME: join(root, 'home', 'codex'), TMPDIR: join(root, 'tmp'),
    XDG_CONFIG_HOME: join(root, 'home', 'config'), XDG_STATE_HOME: join(root, 'home', 'state') };
}

// mutate only the standalone command process after selecting its own private scratch
function isolateEnvironment(root: string): void {
  const isolated = codexConductorQualificationEnvironment(process.env, root);
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(isolated, key)) delete process.env[key];
  Object.assign(process.env, isolated);
  process.chdir(root);
}

// commit output only to this exact private application reservation, with no credentials or text from a conversation
function publishTrial(allocation: CodexConductorPrivateAllocation, key: Buffer, evidence: CodexConductorTrialEvidence | PreAppRetirement): void {
  const filename = evidence.schema === 'rac-codex-conductor-private-pre-app/v1' ? 'pre-app-no-effect.json' : 'trial-evidence.json';
  const pin = openSync(allocation.directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const inside = fstatSync(pin, { bigint: true });
    if (String(inside.dev) !== allocation.directory.device || String(inside.ino) !== allocation.directory.inode
        || !isDeepStrictEqual(pinCodexConductorApplicationDirectory(allocation.directory.path), allocation.directory)) throw new Error(refused);
    const payload = JSON.stringify(evidence);
    const mac = createHmac('sha256', key).update('rac-conductor/private-app-trial/v1\0')
      .update(JSON.stringify([allocation.id, allocation.directory, evidence])).digest('hex');
    const receipt = openSync(`/proc/self/fd/${pin}/${filename}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(receipt, JSON.stringify({ payload, mac }) + '\n');
      fsyncSync(receipt);
      fsyncSync(pin);
      // report only after the selected receipt is durably pinned under this attempt
      const named = lstatSync(join(allocation.directory.path, filename), { bigint: true });
      const opened = fstatSync(receipt, { bigint: true });
      if (opened.dev !== named.dev || opened.ino !== named.ino || !isDeepStrictEqual(pinCodexConductorApplicationDirectory(allocation.directory.path), allocation.directory)) throw new Error(refused);
    } finally { closeSync(receipt); }
  } finally { closeSync(pin); }
}

// classify only this command's own closed trial, never production readiness
function trialScratchRetired(result: CodexConductorTrialEvidence): boolean {
  return result.targetHolder?.retired.phase === 'retired'
    || result.targetHolder === undefined && (result.targetHolderAttempted === false
      || result.targetHolderAttempted && result.refused === 'target-holder' && result.targetStartupRefusal !== undefined);
}

// fail closed on an unconfigured operator run, then measure the exact compiled Root before importing the application
async function main(): Promise<void> {
  if (process.argv.length !== 3 || process.argv[2] !== '--target-holder') throw new Error(refused);
  const configPath = process.env.RAC_CONFIG;
  const installationPath = process.env.RAC_CODEX_CONDUCTOR_INSTALLATION_FILE;
  const secret = process.env.RAC_SESSION_SECRET;
  if (configPath === undefined || !configPath.startsWith('/') || installationPath === undefined || secret === undefined) throw new Error(refused);
  // only compiled entry points so a source checkout label cannot stand in for app bytes
  const rootArtifactSha256 = captureCodexConductorRootArtifact();
  const configuration = readConfig(configPath);
  const installation = readCodexConductorApplicationInstallation(installationPath);
  if (installation.qualificationAppPool === undefined || installation.qualificationPool === undefined) throw new Error(refused);
  const directory = pinCodexConductorApplicationDirectory(installation.qualificationAppPool);
  const privateRoot = pinCodexConductorApplicationDirectory(installation.privateRoot);
  const rolePaths = [installation.rolePool, installation.metadataPool, installation.qualificationPool, installation.credentialDirectory];
  // disjoint inode identity matters even when all configured path spellings are distinct
  if (privateRoot.device !== directory.device || directory.inode === privateRoot.inode || rolePaths.some(path => {
    const other = pinCodexConductorApplicationDirectory(path);
    return other.device === directory.device && other.inode === directory.inode;
  })) throw new Error(refused);
  const publicOrigin = new URL((configuration.raw as { publicOrigin?: string })?.publicOrigin ?? '').origin;
  const key = codexConductorInstallationKey(publicOrigin, installation, secret);
  const trialKey = createHmac('sha256', key).update('rac-conductor/qualification-app-pool/v1\0').update(directory.path).digest();
  key.fill(0);
  let closeable: FastifyInstance | undefined;
  let allocation: CodexConductorPrivateAllocation | undefined;
  let cleanTerminal: CodexConductorTrialEvidence | undefined;
  let beforeApp: PreAppRetirement | undefined;
  let phase: TrialPhase = 'pool';
  let appEntered = false;
  let appClosed = false;
  const signal = new AbortController();
  const stop = () => signal.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const builtinRootCurrent = (): boolean => {
    try { return !signal.signal.aborted && captureCodexConductorRootArtifact() === rootArtifactSha256
      && readConfig(configPath).digest === configuration.digest
      && isDeepStrictEqual(readCodexConductorApplicationInstallation(installationPath), installation); }
    catch { return false; }
  };
  const pool = openCodexConductorPrivatePool({ directory, key: trialKey, limits: codexConductorPrivatePoolPartitions.qualificationApp,
    current: () => isDeepStrictEqual(pinCodexConductorApplicationDirectory(directory.path), directory),
    freshDirectory: candidate => isDeepStrictEqual(candidate, directory),
    // retire a completed trial or this writer's positive pre-app closure, never generic failures
    verifyRetired: (candidate, observed) => allocation !== undefined && isDeepStrictEqual(candidate, allocation)
      && (appClosed && observed === cleanTerminal && cleanTerminal !== undefined && trialScratchRetired(cleanTerminal)
        || !appEntered && beforeApp !== undefined && observed === beforeApp),
  });
  try {
    let status = pool.inspect();
    // permit only an existing valid terminal inventory or a genuinely unused scratch root
    if (!status.ok && status.reason !== 'busy') {
      try { lstatSync(join(directory.path, '.pool.json')); throw new Error(refused); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      status = pool.initialize();
    }
    if (!status.ok || status.value.allocations !== status.value.retired || status.value.overCapacity || !builtinRootCurrent()) throw new Error(refused);
    const allocated = pool.reserveUnbound({ ownerAgentId: 'conductor-qualification-app', generation: randomUUID(),
      retainedBytes: 64 * 1024 ** 2, peakBytes: 96 * 1024 ** 2 }, 'exclusive-owner');
    if (!allocated.ok) throw new Error(refused);
    const descriptorSha256 = createHash('sha256').update(JSON.stringify(['rac-conductor/qualification-app/v1',
      rootArtifactSha256, configuration.digest, allocated.value.allocation.directory])).digest('hex');
    const bound = pool.bindDescriptor(allocated.value.binding, descriptorSha256);
    if (!bound.ok) throw new Error(refused);
    allocation = bound.value;
    const root = allocation.directory.path;
    phase = 'config-validation';
    for (const name of ['.data', 'home', 'tmp']) mkdirSync(join(root, name), { mode: 0o700 });
    isolateEnvironment(root);
    const { validateConfig } = await import('../config/schema.js');
    const config = await validateConfig(configuration.raw, { checkExecutables: false,
      resolveLaunchHome: async () => installation.operatorHome, warn: () => undefined });
    // never boot index, bind an http listener or start the existing Conductor, schedules or optional observer loops
    phase = 'app-build';
    appEntered = true;
    const { buildApp } = await import('../app.js');
    let ports: CodexConductorQualificationPorts | undefined;
    closeable = await buildApp({ ...config, replySuggestions: false, remoteServers: [], googleCalendar: undefined,
      resourceMonitoring: false, screensaver: undefined,
      ...(config.integrations === undefined ? {} : { integrations: { ...config.integrations,
        realtime: { ...config.integrations.realtime, enabled: false }, multiInstance: { enabled: false } } }) },
    { codexConductorQualification(finalized) { ports = finalized; } });
    if (ports === undefined || !builtinRootCurrent()) throw new Error(refused);
    phase = 'target-collector';
    const result = await collectCodexConductorApplicationTargetHolder({ builtRootCurrent: builtinRootCurrent,
      signal: signal.signal, installed: installation, application: ports });
    await closeable.close();
    closeable = undefined;
    appClosed = true;
    phase = 'publication';
    publishTrial(allocation, trialKey, result);
    // metadata keeps its separate charge; close only the exact trial's proved terminal scratch
    if (trialScratchRetired(result)) {
      cleanTerminal = result;
      if (!pool.retire(allocation, result).ok) throw new Error(refused);
    }
    process.stdout.write(JSON.stringify(result) + '\n');
    // a positive target-holder pair passes this command only, not the unrun gates
    process.exitCode = result.targetHolder !== undefined && result.refused === undefined ? 0 : 2;
  } catch {
    let preAppRetired = false;
    // only the reserving process can attest it never entered the application import or build
    if (allocation !== undefined && !appEntered && (phase === 'pool' || phase === 'config-validation')) {
      try {
        const positive = Object.freeze({ schema: 'rac-codex-conductor-private-pre-app/v1', stage: phase,
          descriptorSha256: allocation.request.descriptorSha256, appEntered: false } as const);
        publishTrial(allocation, trialKey, positive);
        beforeApp = positive;
        preAppRetired = pool.retire(allocation, positive).ok;
      } catch { /* retain any uncertain publication and its original charge */ }
    }
    throw new TrialRefusal(phase, preAppRetired);
  } finally {
    await closeable?.close().catch(() => undefined);
    pool.close();
    trialKey.fill(0);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

// importing the module never starts a qualification or reads installation accounts
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(error => {
    process.stdout.write(JSON.stringify({ schema: 'rac-codex-conductor-private-trial-error/v1', canEnableConductor: false, refused: 'app-isolation',
      ...(error instanceof TrialRefusal ? { stage: error.stage, preAppRetired: error.preAppRetired } : {}) }) + '\n');
    process.exitCode = 2;
  });
}
