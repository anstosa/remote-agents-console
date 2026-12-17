import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { codexConductorLaunchPolicyDigest, codexConductorToolMode, isCompiledCodexConductorLaunch,
  type CodexConductorLaunch, type CodexConductorNativeToolMode } from '../adapters/codex-conductor-launch.js';
import { isCodexConductorMetadataNoDispatch, isCodexConductorMetadataRetiredFailure, isCodexConductorTargetMetadataObservation,
  observeCodexConductorTargetMetadata, type CodexConductorMetadataNoDispatch, type CodexConductorMetadataRetiredFailure,
  type CodexConductorTargetMetadataObservation } from './codex-conductor-host-launcher.js';
import { bindCodexConductorHostMetadataDescriptor, codexConductorHostMetadataSchema,
  type CodexConductorHostMetadataBinding } from './codex-conductor-host-metadata.js';
import type { CodexConductorBootstrapDescriptor } from './codex-conductor-host-bootstrap.js';
import { codexConductorCatalogFingerprint, codexConductorCatalogMaximumBytes } from './codex-conductor-holder.js';
import { snapshotCodexConductorHostSelf } from './codex-conductor-host-self.js';
import { codexConductorInstalledPackageDigest } from './codex-conductor-host-sources.js';
import { captureCodexConductorModuleClosure } from './codex-conductor-module-closure.js';
import type { CodexConductorModelEfforts } from './codex-conductor-model-selection.js';
import { codexConductorPrivatePoolPartitions, openCodexConductorPrivatePool, type CodexConductorPrivateDirectory } from './codex-conductor-private-pool.js';
import type { CodexConductorReadbackSelection } from './codex-conductor-readback.js';
import { readCodexConductorRuntimeCredentialGeneration } from './codex-conductor-runtime-receipts.js';
import type { ModelSetting } from './structured.js';

declare const foundationBrand: unique symbol;
/** sealed installation observation; actual selected role activation remains separate */
export type CodexConductorTargetFoundation = Readonly<{ [foundationBrand]: true }>;
type NodeImage = Parameters<typeof import('./codex-conductor-host-launcher.js').launchCodexConductorHost>[0]['image'];
type Source = CodexConductorHostMetadataBinding['descriptor']['containment'];
export type CodexConductorFoundationScope = Readonly<{ image: NodeImage;
  program: Source['program']; helper: NonNullable<Source['helper']>; credentialDirectory: Source['credentialDirectory'];
  placeId: string; projectId: string; cwd: string; model: ModelSetting; catalogSha256?: string }>;
export type CodexConductorFoundationFacts = Readonly<{
  policy: Omit<CodexConductorBootstrapDescriptor['qualification'], 'catalogSha256' | 'policySha256'>;
  models: readonly CodexConductorModelEfforts[];
  modelToolMode: CodexConductorNativeToolMode;
  effectivePolicySha256: string;
  /** only the exact native cached metadata receipt can report this capability */
  sandboxTransition?: true;
}>;
type FoundationRecord = Readonly<{
  scope: CodexConductorFoundationScope;
  source: CodexConductorHostMetadataBinding['descriptor']['roleLaunch'];
  packageSources: CodexConductorTargetMetadataObservation['receipt']['sources'];
  credentialGenerationSha256: string;
  facts: CodexConductorFoundationFacts;
}>;
const foundations = new WeakMap<CodexConductorTargetFoundation, FoundationRecord>();
const emptyCatalogSha256 = codexConductorCatalogFingerprint([]);

// only an observed sealed metadata run may provision a trial pool
export function isCodexConductorTargetFoundation(value: CodexConductorTargetFoundation): boolean {
  const retained = foundations.get(value);
  return retained !== undefined && retained.source.toolMode === codexConductorToolMode(retained.facts.modelToolMode);
}

// digest a fixed typed evidence projection rather than accepting a producer's readiness assertion
function sha(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

// bind nonproductive facts to the actual attested, reaped target run and selected application placement
export function collectCodexConductorTargetFoundation(observed: CodexConductorTargetMetadataObservation,
  binding: CodexConductorHostMetadataBinding, scope: CodexConductorFoundationScope): CodexConductorTargetFoundation | undefined {
  // only the sealed launcher can provide actual physical observation, not an exported json report
  if (!isCodexConductorTargetMetadataObservation(observed)) return undefined;
  const { launch, receipt } = observed;
  const { containment, roleLaunch } = binding.descriptor;
  // compare both observed installed bytes and the exact immutable mounted requirements sources
  if (launch.delivery.descriptorSha256 !== binding.descriptorSha256 || receipt.descriptorSha256 !== binding.descriptorSha256
      || !isDeepStrictEqual(receipt.owner, launch.owner) || receipt.nonce !== launch.delivery.nonce
      || receipt.sources.moduleClosureSha256 !== launch.moduleClosureSha256
      || receipt.sources.programSha256 !== scope.program.sha256 || receipt.sources.helperSha256 !== scope.helper.sha256
      || !isDeepStrictEqual(containment.program, scope.program) || !isDeepStrictEqual(containment.helper, scope.helper)
      || !isDeepStrictEqual(containment.credentialDirectory, scope.credentialDirectory)
      || !isDeepStrictEqual(observed.image, scope.image) || containment.cwd.path !== scope.cwd
      || scope.placeId.length === 0 || scope.projectId.length === 0 || roleLaunch.model !== scope.model.model
      || roleLaunch.effort !== (scope.model.effort ?? null)) return undefined;
  const { sources, observed: native } = receipt;
  // the independently received native catalog must match both the descriptor and the requested scope
  if (native.toolCatalogSha256 !== (scope.catalogSha256 ?? emptyCatalogSha256)
      || native.toolCatalogSha256 !== codexConductorCatalogFingerprint(binding.descriptor.approvedCatalog ?? [])) return undefined;
  const selected = native.models.find(row => row.model === scope.model.model);
  if (selected === undefined) return undefined;
  const packagedPolicySha256 = codexConductorInstalledPackageDigest({ closureSha256: launch.moduleClosureSha256,
    nodeFingerprint: scope.image.fingerprint, programSha256: scope.program.sha256, helperSha256: scope.helper.sha256 });
  const facts: CodexConductorFoundationFacts = Object.freeze({ policy: Object.freeze({ evidenceSha256: sha(receipt),
    accountDigest: native.accountDigest, externalPolicySources: Object.freeze({ packagedPolicySha256, cloud: Object.freeze({ ...native.cloud }) }) }),
  modelToolMode: selected.metadata.toolMode, effectivePolicySha256: sources.policySha256,
  ...(native.sandboxTransition === true ? { sandboxTransition: native.sandboxTransition } : {}),
  models: Object.freeze(native.models.map(row => Object.freeze({ model: row.model, defaultReasoningEffort: row.defaultReasoningEffort,
    supportedReasoningEfforts: Object.freeze([...row.supportedReasoningEfforts]) }))) });
  const proof = Object.freeze(Object.create(null)) as CodexConductorTargetFoundation;
  foundations.set(proof, Object.freeze({ scope: Object.freeze({ ...structuredClone(scope) }),
    source: roleLaunch, packageSources: sources, credentialGenerationSha256: native.credentialGenerationSha256, facts }));
  return proof;
}

// recheck the actual package and target scope independently before a bounded qualification trial
export function readCodexConductorTargetFoundation(proof: CodexConductorTargetFoundation, selected: CodexConductorFoundationScope,
  purpose: 'qualified' | 'discovery' = 'qualified'): CodexConductorFoundationFacts | undefined {
  const retained = foundations.get(proof);
  // code redeployment, account source drift or another model or place invalidate the proof
  return retained !== undefined && (purpose === 'discovery' || isCodexConductorTargetFoundation(proof)) && isDeepStrictEqual(retained.scope, selected)
    && readCodexConductorRuntimeCredentialGeneration({ directory: selected.credentialDirectory }) === retained.credentialGenerationSha256
    && captureCodexConductorModuleClosure().manifestSha256 === retained.packageSources.moduleClosureSha256 ? retained.facts : undefined;
}

// compare the original package and policy shape apart from the new owner's exact private home and temp
export function codexConductorFoundationMatchesLaunch(proof: CodexConductorTargetFoundation,
  plan: Readonly<{ compiled: CodexConductorLaunch; expected: Omit<CodexConductorReadbackSelection, 'threadId'> }>): boolean {
  const retained = foundations.get(proof);
  const { compiled, expected } = plan;
  if (retained === undefined || !isCompiledCodexConductorLaunch(compiled) || compiled.source === undefined) return false;
  const { policy: current, featureInventory, providerOrigins, toolMode } = compiled.source;
  const prior = retained.source;
  const { namespaceStorage: _priorStorage, ...priorScope } = prior.policy.scope;
  const { namespaceStorage: _currentStorage, ...currentScope } = current.scope;
  const bytes = (source: string) => createHash('sha256').update(source).digest('hex');
  // containment and native readback will verify this allocation's independent concrete masks again
  return toolMode === prior.toolMode && toolMode === codexConductorToolMode(retained.facts.modelToolMode)
    && codexConductorLaunchPolicyDigest(compiled) === retained.facts.effectivePolicySha256
    && featureInventory === prior.featureInventory && isDeepStrictEqual(prior.providerOrigins, providerOrigins)
    && isDeepStrictEqual(prior.policy.settings, current.settings) && isDeepStrictEqual(priorScope, currentScope)
    && isDeepStrictEqual(expected, prior.expected) && compiled.native.model === prior.model && compiled.native.effort === prior.effort
    && bytes(compiled.config) === retained.packageSources.configSha256 && bytes(compiled.requirements) === retained.packageSources.requirementsSha256
    && bytes(compiled.applicationEgress) === retained.packageSources.egressSha256;
}

export const codexConductorProductionGates = Object.freeze(['targetHolder', 'effectiveSandbox', 'accountContinuity',
  'toolChannel', 'commandWatches', 'compaction'] as const);
export type CodexConductorProductionGate = typeof codexConductorProductionGates[number];

// enforce full visible host proc before using proc absence as a retirement signal
function actualHostProc(hostProc: string): ReturnType<typeof snapshotCodexConductorHostSelf> & { mount: string } {
  const fd = openSync(hostProc, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    const mount = /^mnt_id:\s*([1-9]\d*)$/mu.exec(info)?.[1];
    const line = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find(value => mount !== undefined && value.startsWith(mount + ' '));
    const [local, remote] = line?.split(' - ') ?? [];
    const left = local?.split(' ') ?? [];
    const right = remote?.split(' ') ?? [];
    // partial, redacted or substituted procfs cannot prove the exact child was reaped
    if (mount === undefined || left[3] !== '/' || right[0] !== 'proc'
        || [...(left[5] ?? '').split(','), ...(right[2] ?? '').split(',')].some(value =>
          value.startsWith('hidepid=') && !['hidepid=0', 'hidepid=off'].includes(value))) throw new Error('Conductor target proc unavailable');
    return { ...snapshotCodexConductorHostSelf(hostProc), mount };
  } finally { closeSync(fd); }
}

// compare named and opened owner-private directories before sealing a descriptor
function pinDirectory(path: string): CodexConductorPrivateDirectory {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    const entry = lstatSync(path, { bigint: true });
    // only exact same-path allocations can be used by the sealed host
    if (before.dev !== entry.dev || before.ino !== entry.ino || before.uid !== entry.uid || before.mode !== entry.mode
        || Number(before.uid) !== process.getuid?.() || (before.mode & 0o7777n) !== 0o700n || realpathSync(path) !== path) {
      throw new Error('Conductor target allocation unavailable');
    }
    return Object.freeze({ path, uid: Number(before.uid), device: String(before.dev), inode: String(before.ino) });
  } finally { closeSync(fd); }
}

// publish bounded compiler inputs only to an already pinned fresh allocation
function writeInput(directory: CodexConductorPrivateDirectory, name: 'config' | 'requirements' | 'egress', source: string): Source['program'] {
  const bytes = Buffer.from(source);
  const path = join(directory.path, name);
  const parent = openSync(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const anchor = join(`/proc/self/fd/${parent}`, name);
    const opened = fstatSync(parent, { bigint: true });
    // avoid reopening an unrelated input directory if the public name changed
    if (bytes.length < 1 || bytes.length > 1024 * 1024 || String(opened.dev) !== directory.device
        || String(opened.ino) !== directory.inode || !isDeepStrictEqual(pinDirectory(directory.path), directory)) throw new Error('Conductor target inputs unavailable');
    const fd = openSync(anchor, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      fsyncSync(parent);
      const observed = fstatSync(fd, { bigint: true });
      const named = lstatSync(path, { bigint: true });
      // return a content digest only for the exact named immutable bootstrap source
      if (observed.dev !== named.dev || observed.ino !== named.ino || observed.size !== BigInt(bytes.length)) throw new Error('Conductor target inputs unavailable');
      return { path, device: String(observed.dev), inode: String(observed.ino), sha256: createHash('sha256').update(bytes).digest('hex') };
    } finally { closeSync(fd); }
  } finally { closeSync(parent); }
}

type MetadataPlan = Readonly<{ compiled: CodexConductorLaunch; expected: CodexConductorHostMetadataBinding['descriptor']['roleLaunch']['expected'] }>;
export type CodexConductorTargetFoundationOptions = Readonly<{
  scope: CodexConductorFoundationScope;
  approvedCatalog?: readonly unknown[];
  directory: CodexConductorPrivateDirectory;
  /** already domain-separated for this specific per-host metadata pool */
  poolKey: Buffer;
  hostProc: string;
  environment?: NodeJS.ProcessEnv;
  signal: AbortSignal;
  current(): boolean;
  plan(storage: Readonly<{ home: CodexConductorPrivateDirectory; temp: CodexConductorPrivateDirectory }>): MetadataPlan | undefined;
}>;

/** operator-owned preflight; reserve bounded separate storage and use only the fixed sealed metadata exchange */
export async function observeCodexConductorInstallationFoundation(
  options: CodexConductorTargetFoundationOptions): Promise<CodexConductorTargetFoundation | undefined> {
  let pool: ReturnType<typeof openCodexConductorPrivatePool> | undefined;
  try {
    const parent = actualHostProc(options.hostProc);
    const current = (): boolean => !options.signal.aborted && options.current() === true
      && isDeepStrictEqual(pinDirectory(options.directory.path), options.directory)
      && isDeepStrictEqual(actualHostProc(options.hostProc), parent);
    // the pool key, configured inode and explicit live operator invocation must all agree
    if (!current() || options.scope.helper === undefined || options.scope.credentialDirectory === undefined) return undefined;
    const approvedCatalog = options.approvedCatalog ?? [];
    // reject unbounded or crossed tool declarations before booking metadata storage
    if (Buffer.byteLength(JSON.stringify(approvedCatalog)) > codexConductorCatalogMaximumBytes
        || codexConductorCatalogFingerprint(approvedCatalog) !== (options.scope.catalogSha256 ?? emptyCatalogSha256)) return undefined;
    const ownerAgentId = 'conductor-target-metadata';
    let beforeDispatch: CodexConductorMetadataNoDispatch | undefined;
    let retiredFailure: CodexConductorMetadataRetiredFailure | undefined;
    pool = openCodexConductorPrivatePool({ directory: options.directory, key: options.poolKey, current,
      limits: codexConductorPrivatePoolPartitions.metadata,
      freshDirectory: value => current() && isDeepStrictEqual(value, options.directory),
      // require physical terminal evidence or this invocation's exact pre-dispatch witness
      verifyRetired(allocation, observation) {
        return current() && ((isCodexConductorTargetMetadataObservation(observation)
          || observation === retiredFailure && isCodexConductorMetadataRetiredFailure(observation))
          && observation.receipt.descriptorSha256 === allocation.request.descriptorSha256
          && observation.launch.delivery.descriptorSha256 === allocation.request.descriptorSha256
          || observation === beforeDispatch && isCodexConductorMetadataNoDispatch(observation)
          && observation.descriptorSha256 === allocation.request.descriptorSha256
          && isDeepStrictEqual(observation.allocation, allocation.directory));
      },
    });
    // reuse a valid retired inventory but never repair a corrupted or uncertain earlier launch
    let inventory = pool.inspect();
    if (!inventory.ok && inventory.reason !== 'busy') {
      try { lstatSync(join(options.directory.path, '.pool.json')); return undefined; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined; }
      inventory = pool.initialize();
    }
    if (!inventory.ok || inventory.value.overCapacity || inventory.value.allocations !== inventory.value.retired) return undefined;
    const reserved = pool.reserveUnbound({ ownerAgentId, generation: randomUUID(), retainedBytes: 64 * 1024 ** 2, peakBytes: 512 * 1024 ** 2 }, 'exclusive-owner');
    if (!reserved.ok) return undefined;
    const allocation = reserved.value.allocation.directory;
    const child = (name: 'bootstrap' | 'inputs' | 'home' | 'temp') => {
      const fd = openSync(allocation.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const selected = join(allocation.path, name);
      try {
        const seen = fstatSync(fd, { bigint: true });
        // allocate only deterministic children under the still-owned exact reservation
        if (!current() || String(seen.dev) !== allocation.device || String(seen.ino) !== allocation.inode
            || !isDeepStrictEqual(pinDirectory(allocation.path), allocation)) throw new Error('Conductor target allocation unavailable');
        mkdirSync(join(`/proc/self/fd/${fd}`, name), { mode: 0o700 });
        fsyncSync(fd);
        return pinDirectory(selected);
      } finally { closeSync(fd); }
    };
    const bootstrap = child('bootstrap'), inputs = child('inputs'), home = child('home'), temp = child('temp');
    const plan = options.plan({ home, temp });
    const launch = plan?.compiled;
    // never pass an arbitrary argv or acceptance assertion into the diagnostic process
    if (plan === undefined || launch === undefined || !isCompiledCodexConductorLaunch(launch) || launch.source === undefined
        || launch.native.cwd !== options.scope.cwd || launch.native.model !== options.scope.model.model
        || launch.native.effort !== (options.scope.model.effort ?? null)) return undefined;
    const place = lstatSync(options.scope.cwd, { bigint: true });
    if (!place.isDirectory() || realpathSync(options.scope.cwd) !== options.scope.cwd || !current()) return undefined;
    const binding = bindCodexConductorHostMetadataDescriptor({ schema: codexConductorHostMetadataSchema, allocation, bootstrap, inputs,
      ...(approvedCatalog.length === 0 ? {} : { approvedCatalog }),
      containment: { program: options.scope.program, helper: options.scope.helper, credentialDirectory: options.scope.credentialDirectory,
        config: writeInput(inputs, 'config', launch.config), requirements: writeInput(inputs, 'requirements', launch.requirements),
        egress: writeInput(inputs, 'egress', launch.applicationEgress), cwd: { path: options.scope.cwd, uid: Number(place.uid),
          device: String(place.dev), inode: String(place.ino) }, homeSource: home, tempSource: temp,
        readOnlyPaths: launch.readOnlyPaths, hiddenPaths: launch.hiddenPaths },
      roleLaunch: { ...launch.source, model: launch.native.model, effort: launch.native.effort, expected: plan.expected },
    });
    const assigned = pool.bindDescriptor(reserved.value.binding, binding.descriptorSha256);
    if (!assigned.ok || !current()) return undefined;
    const observed = await observeCodexConductorTargetMetadata({ binding, image: options.scope.image, current, signal: options.signal,
      hostProc: options.hostProc, environment: options.environment,
      // bind the launcher witness to the exact sealed paths used in this attempt
      noDispatch(witness) {
        if (witness.descriptorSha256 === binding.descriptorSha256 && isDeepStrictEqual(witness.bootstrap, bootstrap)) beforeDispatch = witness;
      },
      retiredFailure(witness) { retiredFailure = witness; } });
    // nonproductive failures retire the charge but cannot create a foundation
    const terminal = retiredFailure ?? beforeDispatch;
    if (observed === undefined && terminal !== undefined && current()) {
      pool.retire(assigned.value, terminal);
      return undefined;
    }
    // interrupted or unverifiable attempts remain charged
    if (observed === undefined || !current() || !pool.retire(assigned.value, observed).ok || !current()) return undefined;
    return collectCodexConductorTargetFoundation(observed, binding, options.scope);
  } catch { return undefined; }
  finally { pool?.close(); }
}
