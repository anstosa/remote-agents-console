import { createHash, createHmac } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { codexConductorToolMode, compileCodexConductorLaunch, type CodexConductorToolMode } from '../adapters/codex-conductor-launch.js';
import { compileCodexConductorPolicy } from '../adapters/codex-conductor-policy.js';
import type { SandboxSettings } from '../adapters/types.js';
import type { CodexConductorBrowserAuthority } from '../auth/codex-conductor-answer.js';
import type { ConductorCutoverPredecessor, HandoffState } from '../conductor/service.js';
import type { IntegrationPrincipal } from '../integrations/auth/index.js';
import { IntegrationGateway } from '../integrations/mcp/gateway.js';
import { placeHostRoot, type Place } from '../places/places.js';
import type { CodexCommandWatchProvider } from '../watches/codex-command.js';
import { createCodexConductorCompactionCoordinator } from './codex-conductor-compaction-coordinator.js';
import { verifyCodexConductorHostNode } from './codex-conductor-host-node.js';
import { codexConductorCatalogFingerprint } from './codex-conductor-holder.js';
import { codexConductorExactModelSelection } from './codex-conductor-model-selection.js';
import type { CodexConductorPrivateDirectory } from './codex-conductor-private-pool.js';
import type { CodexConductorProviderScope, CodexConductorRoleProvider } from './codex-conductor-provider-contract.js';
import { measureCodexConductorInstallationSource, openCodexConductorParentProvider, type CodexConductorParentProvider,
  type CodexConductorParentServices, type CodexConductorParentStorage } from './codex-conductor-role-provider.js';
import { codexConductorFoundationMatchesLaunch, observeCodexConductorInstallationFoundation, readCodexConductorTargetFoundation,
  type CodexConductorFoundationScope, type CodexConductorTargetFoundation } from './codex-conductor-target-qualification.js';
import type { ModelSetting } from './structured.js';

const unavailable = 'Codex Conductor installation unavailable';
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const path = z.string().refine(value => isAbsolute(value) && normalize(value) === value && value !== '/' && !value.endsWith('/')
  && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value));
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const number = z.string().regex(/^(?:0|[1-9]\d{0,23})$/u);
const selector = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u);
const file = z.object({ path, sha256: digest }).strict();
const installationSchema = z.object({ schema: z.literal('rac-codex-conductor-installation/v1'),
  privateRoot: path, rolePool: path, metadataPool: path, qualificationPool: path.optional(), qualificationAppPool: path.optional(),
  credentialDirectory: path, operatorHome: path, hostProc: path,
  program: file, helper: file, featureInventory: file, model: z.object({ model: selector, effort: selector }).strict(),
  node: z.object({ canonicalPath: path, device: number, inode: number, nodeVersion: z.string().regex(/^\d+\.\d+\.\d+$/u), nodeSha256: digest }).strict(),
  expected: z.object({ ephemeral: z.literal(false), environments: z.array(z.object({ environmentId: z.literal('local'), cwd: path,
    runtimeWorkspaceRoots: z.array(path).max(32) }).strict()).max(1), runtimeWorkspaceRoots: z.array(path).max(32),
    instructionSources: z.array(path).max(32) }).strict(), toolMode: z.enum(['direct', 'code-mode-only']) }).strict();
export type CodexConductorApplicationInstallation = Readonly<z.infer<typeof installationSchema>>;
const providerOrigins = Object.freeze(['https://chatgpt.com:443', 'https://auth.openai.com:443', 'wss://chatgpt.com:443']);
const unknownWatches = Object.freeze({ kind: 'unknown' as const });
const unknownRecovery = Object.freeze({ state: 'unknown' as const });

// only productive application runtimes have qualification to cancel
type InstalledRuntime = CodexConductorParentProvider & { cancelQualification?(): void };

/** provide stable ports while the app assembles its actual tools, browser and placement services */
export function deferCodexConductorApplicationRuntime() {
  let active: InstalledRuntime | undefined;
  let installed = false;
  let closed = false;
  const role: CodexConductorRoleProvider = {
    // unavailable protected starts never route to the ordinary codex adapter
    async start(input, emit) { return await active?.start(input, emit); },
    // retired or absent ports cannot attach by other holder kinds
    async attach(input, emit) { return await active?.attach(input, emit); },
    // missing authority is neither no effect nor retirement
    async recover(...args) { return await active?.recover(...args) ?? unknownRecovery; },
    // retain independently required physical status
    async status(holder, scope) { return await active?.status(holder, scope) ?? 'unknown'; },
    // absent protected custody cannot prove an install is disjoint
    async inspectUpdateScope(holder, scope, packageRoots) { return await active?.inspectUpdateScope?.(holder, scope, packageRoots) ?? 'unknown'; },
    // managed profile proof must reach the installed protected provider
    async inspectManagedOmxUpdateScope(holder, scope, footprint) { return await active?.inspectManagedOmxUpdateScope?.(holder, scope, footprint) ?? 'unknown'; },
    // attached replacement qualification never falls back to detached recovery
    async prepareLiveRestart(holder, scope) { return await active?.prepareLiveRestart?.(holder, scope) ?? false; },
    // only the active provider may qualify explicitly selected held recovery
    async prepareHeldRestart(holder, scope, prior) { return await active?.prepareHeldRestart?.(holder, scope, prior) ?? false; },
    // withholding an unproved reconnect replacement never authorizes a fresh writer
    async prepareReconnectRestart(holder, scope) { return await active?.prepareReconnectRestart?.(holder, scope) ?? false; },
    // only the installed provider can prove an unpublished idle request
    async refreshReconnectRetirement(holder, prior, next, scope) {
      return await active?.refreshReconnectRetirement?.(holder, prior, next, scope) ?? false;
    },
    // return only independently qualified exact custody for an explicit mode transition
    async prepareSandboxChange(holder, scope, target) { return await active?.prepareSandboxChange?.(holder, scope, target); },
    // no guessed retirement selector from the control plane
    async prepareRetirement(holder, scope) { return await active?.prepareRetirement(holder, scope); },
    // an unavailable provider cannot settle already terminal accounting
    async settleClosedHolder(holder, proof, scope) { return await active?.settleClosedHolder?.(holder, proof, scope) ?? false; },
    // never infer physical retirement from missing runtime
    async retire(holder, proof, scope) { return await active?.retire(holder, proof, scope) ?? false; },
    // ordinary conversations are not protected private histories
    async locateConversation(scope, thread) { return await active?.locateConversation(scope, thread) ?? false; },
  };
  const watches: CodexCommandWatchProvider = {
    // a not-yet-installed protected Watch is unavailable, not a legacy shell action
    async prepare(request) { return await active?.watches.prepare(request); },
    // productive protected Watches require separate staging and release
    async open() { return undefined; },
    // forward only to the exact current application provider
    async stage(launch, current) { return await active?.watches.stage?.(launch, current); },
    // product WatchService retains its independent staged-origin ownership
    async start(opened, current) { return await active?.watches.start?.(opened, current) ?? false; },
    // absent status never proves termination or allows another runner
    async status(attempt, resume) { return await active?.watches.status(attempt, resume) ?? unknownWatches; },
    // bind readers only to the already opened exact native sidecar
    async connect(opened, from) { return await active?.watches.connect(opened, from); },
    // close never kills a process from a pathname or guessed selector
    async retire(attempt) { return await active?.watches.retire(attempt); },
  };
  return Object.freeze({ role: Object.freeze(role), watches: Object.freeze(watches),
    // no late or duplicate owner replaces the already captured application runtime
    install(runtime: InstalledRuntime): boolean {
      if (closed || installed) {
        // a duplicate request for the active object cannot revoke its ownership
        if (runtime !== active) runtime.close();
        return false;
      }
      installed = true;
      active = runtime;
      return true;
    },
    // only the actual runtime's exact qualification can stop the previous configured Conductor
    async readyForCutover(predecessor?: ConductorCutoverPredecessor): Promise<boolean> { return await active?.readyForCutover(predecessor) ?? false; },
    // cancel qualification before draining operations that await it
    cancelQualification(): void { active?.cancelQualification?.(); },
    // withdrawal precedes cleanup so in-flight operations never acquire another owner
    close(): void {
      closed = true;
      const owned = active;
      active = undefined;
      owned?.close();
    },
  });
}

// preserve only canonical path ancestry without allowing numeric prefix aliases
function beneath(value: string, root: string): boolean { return value === root || value.startsWith(root + '/'); }

// compare full durable mutation stamps before and after reading one bounded configuration source
function stamp(value: BigIntStats): string {
  return [value.dev, value.ino, value.mode, value.uid, value.nlink, value.size, value.mtimeNs, value.ctimeNs].map(String).join(':');
}

// per-host settings and inventories must be actual private owner files, not model-writable or borrowed paths
function privateFile(pathname: string, maximum: number): Buffer {
  const fd = openSync(pathname, flags);
  try {
    const before = fstatSync(fd, { bigint: true });
    // keep the opened file bounded and reject guest-accessible aliases
    if (!before.isFile() || (before.mode & 0o7777n) !== 0o600n || Number(before.uid) !== process.getuid?.()
        || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maximum) || realpathSync(pathname) !== pathname) throw new Error(unavailable);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    // truncation, append and replacement are all uncertain ownership
    if (count !== Number(before.size) || stamp(before) !== stamp(fstatSync(fd, { bigint: true }))
        || stamp(before) !== stamp(lstatSync(pathname, { bigint: true }))) throw new Error(unavailable);
    return bytes.subarray(0, count);
  } finally { closeSync(fd); }
}

// read one ignored per-host file and only the explicitly anchored placement and runtime sources
export function readCodexConductorApplicationInstallation(fileName: string): CodexConductorApplicationInstallation {
  const bytes = privateFile(path.parse(fileName), 96 * 1024);
  const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const installed = installationSchema.parse(raw);
  const pools = [installed.rolePool, installed.metadataPool, installed.qualificationPool, installed.qualificationAppPool]
    .filter((value): value is string => value !== undefined);
  const sources = [installed.program.path, installed.helper.path, installed.featureInventory.path, fileName];
  // all private runtime sources share one explicitly approved same-path mount but never its credential tree
  if (![...pools, ...sources].every(value => value !== installed.privateRoot && beneath(value, installed.privateRoot))
      || pools.some((pool, index) => pools.some((candidate, other) => index !== other && beneath(pool, candidate)))
      || beneath(installed.credentialDirectory, installed.privateRoot) || beneath(installed.privateRoot, installed.credentialDirectory)
      || beneath(installed.node.canonicalPath, installed.credentialDirectory)
      || [...sources, installed.node.canonicalPath].some(source => pools.some(pool => beneath(source, pool)))) throw new Error(unavailable);
  return installed;
}

// pin actual local owner-private same-path directories without creating a missing installation
export function pinCodexConductorApplicationDirectory(path: string): CodexConductorPrivateDirectory {
  const fd = openSync(path, flags | constants.O_DIRECTORY);
  try {
    const entry = fstatSync(fd, { bigint: true });
    // the same pathname cannot silently select a different private inode
    if (!entry.isDirectory() || entry.uid !== BigInt(process.getuid?.() ?? -1) || (entry.mode & 0o7777n) !== 0o700n
        || realpathSync(path) !== path || stamp(entry) !== stamp(lstatSync(path, { bigint: true }))) throw new Error(unavailable);
    return { path, device: String(entry.dev), inode: String(entry.ino), uid: Number(entry.uid) };
  } finally { closeSync(fd); }
}

export type CodexConductorApplicationRuntimeOptions = Readonly<{
  instanceOrigin: string;
  place: Place;
  configModel(): ModelSetting | undefined;
  allowModel(id: string): boolean;
  /** productive authority is unavailable until the configured role actually selects codex */
  configured(scope: CodexConductorProviderScope): boolean;
  principal(agentId: string): IntegrationPrincipal;
  scope(): Readonly<{ projectIds: readonly string[]; placeIds: readonly string[] }>;
  gateway: IntegrationGateway;
  browserAuthority: CodexConductorBrowserAuthority;
  verifyBrowserPrompt?: CodexConductorParentServices['verifyBrowserPrompt'];
  sandbox(): SandboxSettings;
  /** trusted application setting for the optional command sandbox */
  sandboxed?(): boolean;
  /** paths that remain protected when the optional restrictions are disabled */
  sandboxBoundary?(): Readonly<{ denyRead: readonly string[]; denyWrite: readonly string[] }>;
  /** actual configured project and adapter roots, not browser supplied paths */
  writeRoots: readonly string[];
  commandEnvironment(): NodeJS.ProcessEnv;
  capture(conductorId: string, signal: AbortSignal): Promise<HandoffState>;
  environment?: NodeJS.ProcessEnv;
  /** in-process operator fixture only; never set by buildApp or an application route */
  trial?: CodexConductorTargetFoundation;
}>;
export type CodexConductorApplicationRuntime = CodexConductorParentProvider & Readonly<{
  /** explicit internal operator invocation; no network or model-facing route calls this */
  observeFoundation(signal: AbortSignal): Promise<CodexConductorTargetFoundation | undefined>;
  /** abort pending qualification before releasing live controller state */
  cancelQualification(): void;
}>;

// workspace discovery changes per-call permissions, not the lifetime of an admitted physical role
export function codexConductorApplicationAuthorityGeneration(instanceId: string,
  scope: Pick<CodexConductorProviderScope, 'agentId' | 'placeId'>, model: ModelSetting | undefined,
  configured: Readonly<{ projectIds: readonly string[]; placeIds: readonly string[] }>): string {
  return createHash('sha256').update(JSON.stringify([instanceId, scope.agentId, scope.placeId,
    model, [...new Set(configured.projectIds)].sort()])).digest('hex');
}

// normalize explicitly selected operator roots without substituting a container path or silently ignoring bad inputs
function hostRoots(installation: CodexConductorApplicationInstallation, place: Place, options: CodexConductorApplicationRuntimeOptions):
  Readonly<{ actual: readonly string[]; potential: readonly string[] }> {
  // keep every authored root protected from package placement, even before future worktrees exist
  const paths = (roots: readonly string[]) => [...new Set(roots.map(value => path.parse(value === '~' ? installation.operatorHome
    : value.startsWith('~/') ? join(installation.operatorHome, value.slice(2)) : value)))].sort();
  const actual = paths([placeHostRoot(place), ...options.sandbox().allowWrite]);
  return { actual, potential: paths(options.writeRoots).filter(value => !actual.includes(value)) };
}

// derive only this installation's private key and erase the decoded copy of the configured session secret
export function codexConductorInstallationKey(instanceOrigin: string, installation: CodexConductorApplicationInstallation, encoded: string): Buffer {
  const secret = Buffer.from(encoded, 'base64url');
  try {
    // no secret or configured path is emitted into logs or the sealed public descriptor
    if (secret.length < 32 || instanceOrigin.length === 0 || instanceOrigin.length > 2048) throw new Error(unavailable);
    return createHmac('sha256', secret).update('rac-codex-conductor/installation/v1\0')
      .update(JSON.stringify([instanceOrigin, installation.privateRoot, installation.rolePool])).digest();
  } finally { secret.fill(0); }
}

// select persistent custody from the exact installation and console origin
function codexConductorApplicationInstanceId(instanceOrigin: string): string {
  return 'rac-' + createHash('sha256').update(instanceOrigin).digest('hex').slice(0, 32);
}

// enable retirement without loading a replacement place, model, gateway or native program
export function buildCodexConductorRetirementRuntime(instanceOrigin: string, environment = process.env,
  partition: 'production' | 'qualification' = 'production'): CodexConductorParentProvider | undefined {
  let master: Buffer | undefined;
  try {
    const installationFile = environment.RAC_CODEX_CONDUCTOR_INSTALLATION_FILE;
    // a missing installation grants no authority over a retained owner
    if (installationFile === undefined) return undefined;
    const installation = readCodexConductorApplicationInstallation(installationFile);
    const root = pinCodexConductorApplicationDirectory(installation.privateRoot);
    const productionPool = pinCodexConductorApplicationDirectory(installation.rolePool);
    const poolPath = partition === 'production' ? productionPool.path : installation.qualificationPool;
    // recover only the installed partition and never initialize a missing trial pool
    if (poolPath === undefined) return undefined;
    const pool = pinCodexConductorApplicationDirectory(poolPath);
    // reuse only the exact installation's private role pool
    if (pool.device !== root.device || pool.inode === root.inode) return undefined;
    master = codexConductorInstallationKey(instanceOrigin, installation, environment.RAC_SESSION_SECRET ?? '');
    return openCodexConductorParentProvider({ instanceId: codexConductorApplicationInstanceId(instanceOrigin),
      hostProc: installation.hostProc, privatePool: pool, masterKey: master,
      ...(partition === 'qualification' ? { retireTrialAgainst: productionPool } : {}),
      // no current place or productive services can be resolved from this runtime
      place: () => undefined });
  } catch { return undefined; }
  finally { master?.fill(0); }
}

/** assemble the actual application's configured services without opening an account or authorizing cutover */
export async function buildCodexConductorApplicationRuntime(options: CodexConductorApplicationRuntimeOptions): Promise<CodexConductorApplicationRuntime | undefined> {
  const environment = options.environment ?? process.env;
  const installationFile = environment.RAC_CODEX_CONDUCTOR_INSTALLATION_FILE;
  // an absent installation is not a startup error for pi, claude or ordinary codex
  if (installationFile === undefined || !(options.gateway instanceof IntegrationGateway) || options.place.kind !== 'directory') return undefined;
  let master: Buffer | undefined;
  let stopMetadata: (() => void) | undefined;
  try {
    const installed = readCodexConductorApplicationInstallation(installationFile);
    const root = pinCodexConductorApplicationDirectory(installed.privateRoot);
    const pool = pinCodexConductorApplicationDirectory(installed.rolePool);
    const metadata = pinCodexConductorApplicationDirectory(installed.metadataPool);
    const trial = options.trial === undefined || installed.qualificationPool === undefined ? undefined : pinCodexConductorApplicationDirectory(installed.qualificationPool);
    const credential = pinCodexConductorApplicationDirectory(installed.credentialDirectory);
    const place = Object.freeze({ ...options.place });
    const cwd = placeHostRoot(place);
    const { actual: writeRoots, potential: potentialWriteRoots } = hostRoots(installed, place, options);
    const directories = [root, pool, metadata, credential, ...(trial === undefined ? [] : [trial])];
    // same-path private source evidence is mandatory before introducing the protected provider
    if (pool.device !== root.device || metadata.device !== root.device || credential.path === cwd || place.home !== cwd
        || options.trial !== undefined && trial?.device !== root.device
        || new Set(directories.map(value => `${value.device}:${value.inode}`)).size !== directories.length
        || [...writeRoots, ...potentialWriteRoots].some(value => [root.path, installed.credentialDirectory]
          .some(target => beneath(target, value) || beneath(value, target)))) return undefined;
    const inventory = privateFile(installed.featureInventory.path, 128 * 1024);
    // independently pin the actual inventory rather than digesting an operator's assertion
    if (createHash('sha256').update(inventory).digest('hex') !== installed.featureInventory.sha256) return undefined;
    const features = new TextDecoder('utf-8', { fatal: true }).decode(inventory);
    // this runtime's verified interpreter never replaces the shared pi or ordinary codex node selector
    const hostEnvironment = Object.freeze({ RAC_HOST_TMUX_DIR: environment.RAC_HOST_TMUX_DIR,
      RAC_TMUX_BIN: environment.RAC_TMUX_BIN, RAC_HOST_REPOSITORY: environment.RAC_HOST_REPOSITORY,
      RAC_HOST_NODE_BIN: installed.node.canonicalPath });
    const verified = await verifyCodexConductorHostNode(installed.node.canonicalPath, writeRoots,
      { environment: hostEnvironment, potentialWriteRoots, expectedImage: installed.node });
    const image = Object.freeze({ ...verified, device: installed.node.device, inode: installed.node.inode });
    // the static role catalog is preview data only; no actual agent scope or call lease exists here
    const applicationCatalog = () => options.gateway.codexConductorCatalog(options.principal('codex-conductor-preflight'));
    const trialCatalogSha256 = options.trial === undefined ? undefined : codexConductorCatalogFingerprint(applicationCatalog());
    // authenticate the same physical package, credential scope and actual Place before creating a fresh signed trial header
    if (options.trial !== undefined && trialCatalogSha256 !== undefined) {
      const program = measureCodexConductorInstallationSource(installed.program.path, 512 * 1024 ** 2);
      const helper = measureCodexConductorInstallationSource(installed.helper.path, 128 * 1024 ** 2);
      if (!options.allowModel(installed.model.model) || program.sha256 !== installed.program.sha256 || helper.sha256 !== installed.helper.sha256
          || readCodexConductorTargetFoundation(options.trial, { image, program, helper, credentialDirectory: credential,
            placeId: place.id, projectId: place.projectId, cwd, model: installed.model, catalogSha256: trialCatalogSha256 }) === undefined) return undefined;
    }
    const instanceId = codexConductorApplicationInstanceId(options.instanceOrigin);
    master = codexConductorInstallationKey(options.instanceOrigin, installed, environment.RAC_SESSION_SECRET ?? '');
    // recompile for the actual private storage selected by each sealed attempt
    const compile = (model: ModelSetting, storage: Pick<CodexConductorParentStorage, 'home' | 'temp'>, toolMode: CodexConductorToolMode,
      sandboxed = options.sandboxed?.() !== false) => {
      // preserve the legacy sealed on-source; its merged settings already include this boundary
      const boundary = sandboxed ? undefined : options.sandboxBoundary?.();
      // no trusted application boundary means no opt-out launch
      if (!sandboxed && boundary === undefined) throw new Error(unavailable);
      const policy = compileCodexConductorPolicy(options.sandbox(), { cwd, operatorHome: installed.operatorHome,
        roleHome: '/role/home', tempDirectory: '/role/tmp', namespaceStorage: { roleHomeSource: storage.home.path, tempDirectorySource: storage.temp.path },
        sandboxed, privatePaths: [root.path, ...boundary?.denyRead ?? []],
        readOnlyPaths: boundary?.denyWrite ?? [], protectedRoots: [], commandEnvironment: options.commandEnvironment() });
      const compiled = compileCodexConductorLaunch({ cwd, model, policy, featureInventory: features, providerOrigins, toolMode });
      // the selection pins are never a substitute for the native catalog and exact cached policy
      return { compiled, expected: installed.expected };
    };
    const stopped = new AbortController();
    const metadataKey = createHmac('sha256', master).update('rac-conductor/metadata-pool/v1\0').update(JSON.stringify([instanceId, metadata.path])).digest();
    // leave controller and metadata keys in place until shutdown drains their owners
    const cancelQualification = () => { stopped.abort(); };
    // revoke the observing owner before clearing any parent-owned secret
    const stop = () => { cancelQualification(); metadataKey.fill(0); };
    stopMetadata = stop;
    // do not reuse runtime file or writable-root assumptions after a configuration change
    const installationCurrent = () => !stopped.signal.aborted
      && isDeepStrictEqual(readCodexConductorApplicationInstallation(installationFile), installed)
      && createHash('sha256').update(privateFile(installed.featureInventory.path, 128 * 1024)).digest('hex') === installed.featureInventory.sha256
      && isDeepStrictEqual(hostRoots(installed, place, options), { actual: writeRoots, potential: potentialWriteRoots });
    // observe only the already configured package and private source before any protected startup
    const observeSelectedFoundation = async (signal: AbortSignal, model: ModelSetting, selected: () => boolean,
      approvedCatalog: readonly unknown[], toolMode: CodexConductorToolMode) => {
      const live = AbortSignal.any([signal, stopped.signal]);
      try {
        if (approvedCatalog.length === 0) return undefined;
        const catalogSha256 = codexConductorCatalogFingerprint(approvedCatalog);
        // a changed declaration or disallowed selection cannot authorize the metadata worker
        const current = () => !live.aborted && selected() && options.allowModel(model.model) === true && installationCurrent()
          && codexConductorCatalogFingerprint(applicationCatalog()) === catalogSha256;
        if (!current() || options.trial !== undefined) return undefined;
        const program = measureCodexConductorInstallationSource(installed.program.path, 512 * 1024 ** 2);
        const helper = measureCodexConductorInstallationSource(installed.helper.path, 128 * 1024 ** 2);
        // selected config paths do not attest package bytes or current credential custody
        if (program.sha256 !== installed.program.sha256 || helper.sha256 !== installed.helper.sha256 || program.sha256 === helper.sha256
            || !isDeepStrictEqual(pinCodexConductorApplicationDirectory(credential.path), credential) || !current()) return undefined;
        const scope = { image, program, helper, credentialDirectory: credential, placeId: place.id, projectId: place.projectId, cwd, model, catalogSha256 };
        const foundation = await observeCodexConductorInstallationFoundation({ scope, approvedCatalog,
          directory: metadata, poolKey: metadataKey, hostProc: installed.hostProc, environment: hostEnvironment, signal: live, current,
          plan: storage => compile(model, storage, toolMode) });
        // a result that arrives after cancellation cannot qualify a new writer
        return foundation === undefined || !current() ? undefined : { foundation, scope };
      } catch { return undefined; }
    };
    type Selection = Readonly<{ model: ModelSetting; foundation: CodexConductorTargetFoundation }>;
    // combine exact effort and native tool route into at most one second sealed observation
    const qualifySelectedFoundation = async (signal: AbortSignal, requested: ModelSetting, current: () => boolean,
      catalog: readonly unknown[]): Promise<Selection | undefined> => {
      const seen = await observeSelectedFoundation(signal, requested, current, catalog, installed.toolMode);
      const facts = seen === undefined ? undefined : readCodexConductorTargetFoundation(seen.foundation, seen.scope, 'discovery');
      if (seen === undefined || facts === undefined || !current()) return undefined;
      const model = codexConductorExactModelSelection(requested, facts.models);
      if (model === undefined) return undefined;
      const toolMode = codexConductorToolMode(facts.modelToolMode);
      const exact = isDeepStrictEqual(model, requested) && toolMode === installed.toolMode
        ? seen : await observeSelectedFoundation(signal, model, current, catalog, toolMode);
      if (exact === undefined || !current() || signal.aborted
          || !codexConductorFoundationMatchesLaunch(exact.foundation, compile(model, { home: pool, temp: metadata }, toolMode))) return undefined;
      return Object.freeze({ model, foundation: exact.foundation });
    };
    // the explicit operator trial observes its installed probe pair with the same role catalog
    const observeFoundation = async (signal: AbortSignal) => {
      try { return signal.aborted ? undefined : (await qualifySelectedFoundation(signal, installed.model, () => true, applicationCatalog()))?.foundation; }
      catch { return undefined; }
    };
    // model allowlisting is separate from the native catalog and applies to the current settings
    const configuredSelection = () => {
      const model = options.configModel();
      return model !== undefined && options.allowModel(model.model) === true
        ? { model: model.model, ...(model.effort === undefined ? {} : { effort: model.effort }) } : undefined;
    };
    // compile the current policy for comparison only; neither existing directory is mounted by this projection
    const productionPlan = (model: ModelSetting, toolMode = installed.toolMode, sandboxed?: boolean) => {
      const configuredModel = configuredSelection();
      // an explicit effort is never replaced by a default
      if (!installationCurrent() || configuredModel?.model !== model.model
          || configuredModel.effort !== undefined && configuredModel.effort !== model.effort) return undefined;
      return { ...compile(model, { home: pool, temp: metadata }, toolMode, sandboxed), configuredModel };
    };
    type Target = Omit<CodexConductorFoundationScope, 'model'>;
    let foundation: Selection | undefined;
    let pending: Readonly<{ selected: Target; configured: ModelSetting; sandboxed: boolean; result: Promise<Selection | undefined> }> | undefined;
    // singleflight only the same settings and target; checked proof never transfers to another pair
    const productionFoundation = async (selected: Target): Promise<Selection | undefined> => {
      const configured = configuredSelection();
      const sandboxed = options.sandboxed?.() !== false;
      if (configured === undefined || productionPlan(configured) === undefined) return undefined;
      const catalog = applicationCatalog();
      if (catalog.length === 0 || codexConductorCatalogFingerprint(catalog) !== selected.catalogSha256) return undefined;
      // reject changed settings before and after any metadata or filesystem boundary
      const current = () => isDeepStrictEqual(configured, configuredSelection()) && sandboxed === (options.sandboxed?.() !== false);
      // revalidate actual scoped provenance, policy bytes and the authenticated selected pair
      const matches = (candidate: Selection | undefined): candidate is Selection => {
        if (candidate === undefined || !current()) return false;
        const facts = readCodexConductorTargetFoundation(candidate.foundation, { ...selected, model: candidate.model });
        if (facts === undefined) return false;
        const plan = productionPlan(candidate.model, codexConductorToolMode(facts.modelToolMode));
        return plan !== undefined && codexConductorFoundationMatchesLaunch(candidate.foundation, plan)
          && isDeepStrictEqual(codexConductorExactModelSelection(configured, facts.models), candidate.model);
      };
      // checked cached evidence may be reused only for this exact configured selection
      if (matches(foundation)) return foundation;
      foundation = undefined;
      // a changed request cannot join or race an admitted metadata run
      if (pending !== undefined && (!isDeepStrictEqual(pending.selected, selected) || !isDeepStrictEqual(pending.configured, configured)
          || pending.sandboxed !== sandboxed)) return undefined;
      // missing effort or a mismatched route permits discovery but never a productive start
      pending ??= { selected: structuredClone(selected), configured, sandboxed,
        result: qualifySelectedFoundation(stopped.signal, configured, current, catalog).finally(() => { pending = undefined; }) };
      const collected = await pending.result;
      // a changed pair, credential, or mounted policy invalidates the returned observation
      if (!matches(collected)) return undefined;
      foundation = collected;
      return collected;
    };
    const services: CodexConductorParentServices = {
      gateway: options.gateway,
      browserAuthority: options.browserAuthority,
      verifyBrowserPrompt: options.verifyBrowserPrompt,
      ...(options.trial === undefined ? { production: Object.freeze({ placeId: place.id, configuredSelection,
        sandboxed: () => options.sandboxed?.() !== false,
        catalog: applicationCatalog, plan: productionPlan, observeFoundation: productionFoundation }) } : {}),
      // actual parent scope is retained and rechecked through each controller and effect await
      authority(scope) {
        const selected = options.configured(scope) && scope.current() && scope.placeId === place.id && scope.cwd === place.home;
        if (!selected) return undefined;
        const principal = options.principal(scope.agentId);
        const limits = options.scope();
        const authorityGeneration = codexConductorApplicationAuthorityGeneration(instanceId, scope, options.configModel(), limits);
        // match the same owner and configured gateway scope rather than trusting the supplied actor id alone
        return scope.current() && principal.subjectId === scope.agentId ? { enabled: true, principal, scope: limits, authorityGeneration } : undefined;
      },
      // capture live, actual application state at the verified native generation boundary
      capture: options.capture,
      // recompile against this exact allocation; no compiled path from a prior role is reusable
      launch(selected, model, storage, toolMode) {
        const configured = configuredSelection();
        // only a normalized pair can be bound to an actual owner allocation
        if (!isDeepStrictEqual(selected, place) || !installationCurrent() || model.effort === undefined
            || (options.trial !== undefined && !isDeepStrictEqual(model, installed.model)) || configured?.model !== model.model
            || configured.effort !== undefined && configured.effort !== model.effort) return undefined;
        // this launch selector is not a provider catalogue or claim of account eligibility; native readback checks both
        return { ...compile(model, storage, toolMode),
          catalog: [{ id: model.model, name: model.model, provider: 'openai', efforts: [model.effort] }] };
      },
      // actual helper coordinator is constructed for the sealed generation only
      compaction: createCodexConductorCompactionCoordinator,
    };
    const provider = openCodexConductorParentProvider({ instanceId, hostProc: installed.hostProc, privatePool: trial ?? pool, masterKey: master,
      installation: { image, program: installed.program.path, programSha256: installed.program.sha256,
        helper: installed.helper.path, helperSha256: installed.helper.sha256, credentialDirectory: credential.path,
        writeRoots, potentialWriteRoots, environment: hostEnvironment },
      ...(trial === undefined || options.trial === undefined || trialCatalogSha256 === undefined ? {}
        : { trial: { foundation: options.trial, productionPool: pool, catalogSha256: trialCatalogSha256 } }),
      services, place: id => id === place.id ? place : undefined });
    return Object.freeze({ ...provider,
      observeFoundation,
      cancelQualification,
      // revoke any unused operator preflight before releasing application-owned keys
      close() {
        stop();
        provider.close();
      },
    });
  } catch { stopMetadata?.(); return undefined; }
  finally { master?.fill(0); }
}
