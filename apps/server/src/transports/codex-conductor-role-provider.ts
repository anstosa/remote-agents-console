import { createHash, createHmac, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync,
  writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { codexConductorLaunchPolicyDigest, codexConductorToolMode, isCompiledCodexConductorLaunch, type CodexConductorLaunch,
  type CodexConductorToolMode } from '../adapters/codex-conductor-launch.js';
import { compileCodexConductorPolicySource } from '../adapters/codex-conductor-policy.js';
import { conductorPrompt } from '../adapters/conductor-role.js';
import type { CodexConductorBrowserAuthority } from '../auth/codex-conductor-answer.js';
import type { ConductorCutoverPredecessor, HandoffState } from '../conductor/service.js';
import { CodexConductorIntentIndex } from '../integrations/mcp/codex-conductor-intents.js';
import { IntegrationGateway } from '../integrations/mcp/gateway.js';
import { placeHostRoot, type Place } from '../places/places.js';
import { run } from '../tmux/command.js';
import { CodexConductorAcceptedAnswers } from './codex-conductor-accepted-answers.js';
import { codexConductorActivationSlot, codexConductorPristineResumeHead, openCodexConductorAdmissionHost, openCodexConductorAdmissionRac,
  requestCodexConductorAdmissionRetirement, requestCodexConductorUnselectedRetirement, type CodexConductorAdmissionHostOptions,
  type CodexConductorAdmissionSnapshot, type CodexConductorRetirementIdle } from './codex-conductor-admission-head.js';
import type { CodexConductorBirth } from './codex-conductor-containment.js';
import type { CodexConductorColdHistory, CodexConductorCompactPreparationReader, CodexConductorRoleContinuityPort, CodexConductorRoleOwner,
  CodexConductorRoleSidecarPort } from './codex-conductor-agent.js';
import { stageCodexConductorColdHandoff, verifyCodexConductorColdRollout, type CodexConductorColdHandoff } from './codex-conductor-cold-handoff.js';
import { bindCodexConductorHostBootstrapDescriptor, type CodexConductorBootstrapDescriptor, type CodexConductorHostBootstrapBinding } from './codex-conductor-host-bootstrap.js';
import { launchCodexConductorHost, type CodexConductorHostLaunchOptions } from './codex-conductor-host-launcher.js';
import { CodexConductorHostCapture } from './codex-conductor-host-capture.js';
import { readCodexConductorAbandonedCompaction } from './codex-conductor-host-helper.js';
import { verifyCodexConductorHostNode } from './codex-conductor-host-node.js';
import { readCodexConductorRetiredWatch, type CodexConductorRetiredWatch } from './codex-conductor-host-watches.js';
import { codexConductorCatalogFingerprint, verifyCodexConductorUnreleasedStartup,
  type ActiveCodexConductorHolderRecord } from './codex-conductor-holder.js';
import { snapshotCodexConductorHostSelf } from './codex-conductor-host-self.js';
import { snapshotCodexConductorSocket } from './codex-conductor-peer.js';
import { codexConductorPrivatePoolPartitions, openCodexConductorPrivatePool, type CodexConductorPrivateAllocation, type CodexConductorPrivateDirectory,
  type CodexConductorPrivatePool, type CodexConductorPrivatePoolOptions, type CodexConductorPrivateUnboundAllocation } from './codex-conductor-private-pool.js';
import { codexConductorHolderRef, codexConductorRetirement, codexConductorStartupIntent, matchesCodexConductorIntent, sameCodexConductorHolder,
  validCodexConductorThread, type CodexConductorHolderRef, type CodexConductorProviderRecovery, type CodexConductorProviderScope, type CodexConductorProviderStart, type CodexConductorRoleProvider,
  type CodexConductorManagedOmxFootprint, type CodexConductorRetirement, type CodexConductorSandboxTransition, type CodexConductorStartupIntent, type CodexConductorUpdateScope } from './codex-conductor-provider-contract.js';
import { verifyCodexConductorCachedReadback, type CodexConductorCachedPolicyReadback,
  isCodexConductorCachedPolicyReadback, type CodexConductorReadbackSelection } from './codex-conductor-readback.js';
import { connectCodexConductorRoleSession, type CodexConductorRoleSessionOptions, type CodexConductorSessionAuthority,
  type CodexConductorSessionCompaction, type CodexConductorSessionEpochObservation } from './codex-conductor-role-session.js';
import { codexConductorRuntimeNativeSnapshotDigest, codexConductorRuntimeScope, codexConductorRuntimeSelection,
  publishCodexConductorRuntimeActivation, publishCodexConductorRuntimeCandidate,
  readCodexConductorRuntimeAbandonedObserver, readCodexConductorRuntimeActivation, readCodexConductorRuntimeCompactionDigest, readCodexConductorRuntimeCompactionBoundary,
  readCodexConductorRuntimeCredentialGeneration, readCodexConductorRuntimeIdle, selectCodexConductorRuntimeRetirement,
  verifyCodexConductorRuntimeIntentEpoch, verifyCodexConductorRuntimeNativeSnapshot, type CodexConductorRuntimeActivation,
  type CodexConductorRuntimeReceiptOptions } from './codex-conductor-runtime-receipts.js';
import type { CodexCompactionDocument } from './codex-conductor-compaction.js';
import type { ModelInfo, ModelSetting, StructuredEvent } from './structured.js';
import type { StructuredProcess } from './structured-agents.js';
import { createCodexConductorWatchProvider, type CodexConductorWatchOwner } from './codex-conductor-watch-provider.js';
import type { CodexCommandWatchAttempt, CodexCommandWatchProvider } from '../watches/codex-command.js';
import { codexConductorSidecarFrameHash, type CodexConductorSidecarMutation } from './codex-conductor-sidecar-control.js';
import { isCodexConductorCompactionBoundaryProof, type CodexConductorCompactionBoundaryProof,
  type CodexConductorCompactionRecoveryBaseline } from './codex-conductor-compaction-coordinator.js';
import { openCodexConductorActorSchedule } from './codex-conductor-actor-schedule.js';
import { codexConductorExactModelSelection, type CodexConductorModelEfforts } from './codex-conductor-model-selection.js';
import { codexConductorFoundationMatchesLaunch, isCodexConductorTargetFoundation, readCodexConductorTargetFoundation,
  type CodexConductorFoundationScope, type CodexConductorTargetFoundation } from './codex-conductor-target-qualification.js';
import { openCodexConductorPromptProvenance, readCodexConductorOperatorAuthored,
  type CodexConductorBrowserPromptFields } from './codex-conductor-prompt-provenance.js';
import { codexConductorSandboxTransition } from './codex-conductor-sandbox-transition.js';
import { compareCodexConductorMountScope, inspectCodexConductorHostSources, inspectCodexConductorManagedOmxHostSources, inspectCodexConductorNativeMounts,
  supportedCodexConductorUpdatePackages, validCodexConductorManagedOmxFootprint } from './codex-conductor-update-scope.js';

const unavailable = 'Conductor role provider unavailable';
// keep the existing adapters' role and data-trust instructions on the native console namespace
export const codexConductorRoleInstructions = conductorPrompt({ codeMode: false })
  .replaceAll('mcp__rac__', 'rac.').replaceAll('ask_user', 'message_user.request_user_input');
// native code mode uses flattened namespaces, not pi's result wrappers or mcp names
const codeModeRoleInstructions = conductorPrompt({ codeMode: false })
  .replace('MCP tools (`mcp__rac__*`)', 'console tools (`tools.rac__*` inside the native `exec` tool)')
  .replace('Your shell cannot reach the console.', 'Use native Code Mode to call and batch the console tools. Your shell cannot reach the console.')
  .replaceAll('ask_user', 'tools.message_user__request_user_input');
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const bootId = z.string().uuid();
const id = /^[A-Za-z0-9_.:-]{1,160}$/u;
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,23})$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const coordinate = z.object({ device: decimal, inode: decimal }).strict();
const birth = z.object({ pid: z.number().int().min(2).max(0x7fff_ffff), startTime: decimal, bootId }).strict();
const startup = z.object({ supervisor: birth, descriptorSha256: digest, nonce: bootId }).strict();
// retain exact namespaces only for the actual sealed bootstrap child
const namespace = (name: string) => z.string().regex(new RegExp(`^${name}:\\[[1-9]\\d{0,19}\\]$`, 'u'));
const hostSelf = z.object({ hostPid: z.number().int().min(2), namespacePid: z.number().int().min(1), startTime: decimal, bootId,
  namespaces: z.object({ pid: namespace('pid'), net: namespace('net'), user: namespace('user'), mnt: namespace('mnt') }).strict(),
  executable: coordinate }).strict();
const child = z.object({ child: birth, fd: z.number().int().min(3).max(0x7fff_ffff), nonce: bootId, hostRoot: coordinate,
  hostLaunch: hostSelf, caller: hostSelf }).strict();
const terminal = z.object({ child: birth, code: z.number().int(), nonce: bootId }).strict();
const kernelStamp = z.object({ dev: decimal, ino: decimal }).strict();
const nativeProjection = z.object({ birth, mountsSha256: digest }).passthrough();
const fullNative = z.object({ birth, mountsSha256: digest, descriptorsSha256: digest, root: coordinate,
  namespacePid: z.number().int().min(1), parentPid: z.number().int().min(1), children: z.array(z.number().int().min(2)).max(256),
  namespaces: z.object({ pid: namespace('pid'), net: namespace('net'), user: namespace('user'), mnt: namespace('mnt'),
    ipc: namespace('ipc'), uts: namespace('uts') }).strict() }).strict();
const holderBase = z.object({ schema: z.literal('rac-codex-conductor-holder/v1'), holderId: z.string(), generation: z.string(),
  owner: birth, stateDirectory: kernelStamp, selectionSha256: digest, catalogSha256: digest,
  prepared: z.object({ schema: z.literal('rac-codex-conductor-prepared/v1'), monitor: birth, init: nativeProjection,
    invocationSha256: digest, programSha256: digest, helperSha256: digest.optional(), configSha256: digest,
    requirementsSha256: digest, egressSha256: digest, certificateAuthoritySha256: digest.optional(), modelCatalogSha256: digest.optional(),
    sandboxTransitionSha256: digest.optional(),
    network: z.literal('host-managed-provider') }).strict() });
const holderRow = z.discriminatedUnion('phase', [
  holderBase.extend({ phase: z.literal('active'), active: nativeProjection, socket: kernelStamp }).strict(),
  // an established hold keeps its original prepared birth but does not retain a controller
  holderBase.extend({ phase: z.literal('held'), reason: z.enum(['native-frame-refused', 'native-transport-lost',
    'native-write-refused', 'native-catalog-unproved']) }).strict(),
  holderBase.extend({ phase: z.literal('retired'), reason: z.enum(['requested', 'native-exited', 'startup-refused']),
    monitorExit: z.object({ code: z.number().int().nullable(), signal: z.string().nullable() }).strict(), nativeStderrObserved: z.boolean(),
    unreleasedMac: digest.optional() }).strict(),
]);
const pendingHolder = holderBase.omit({ prepared: true }).extend({ phase: z.enum(['reserved', 'prepared']),
  prepared: holderBase.shape.prepared.optional() }).strict();
const waitingOnHost = Symbol('exact host not staged');
type HolderRow = z.infer<typeof holderRow>;
type KernelRoot = Readonly<ReturnType<typeof snapshotCodexConductorHostSelf> & { completeProc: boolean; mount: string }>;
type Physical = Readonly<{ row: HolderRow; launch: z.infer<typeof startup>; child: z.infer<typeof child>;
  bootstrap: CodexConductorPrivateDirectory; native: CodexConductorPrivateDirectory }>;
type Owned = Readonly<{ reference: CodexConductorHolderRef; allocation: CodexConductorPrivateAllocation;
  head: CodexConductorAdmissionSnapshot; headOptions: CodexConductorAdmissionHostOptions;
  owner: CodexConductorPrivateDirectory; physical: Physical; bootHolder?: ActiveCodexConductorHolderRecord }>;
type ChargeRetirement = 'terminal' | 'closed-holder' | 'interrupted-cold-boot' | Readonly<{ previousBoot: string }> | Readonly<{ coldRetirementSha256: string }>;
type SourceFiles = CodexConductorBootstrapDescriptor['containment'];
type Installation = Readonly<{ image: CodexConductorHostLaunchOptions['image'];
  /** all paths come from the fixed target-host installation, never a Place or browser request */
  program: string; helper: string; credentialDirectory: string;
  programSha256?: string; helperSha256?: string;
  writeRoots: readonly string[]; potentialWriteRoots?: readonly string[]; environment?: NodeJS.ProcessEnv }>;
type ObservedInstallation = Readonly<{ image: Installation['image']; sources: { program: SourceFiles['program'];
  helper: NonNullable<SourceFiles['helper']>; credentialDirectory: CodexConductorPrivateDirectory } }>;
// a verifier must supply independently established policy and catalog evidence, not a caller-selected readiness flag
type QualifiedInstallation = ObservedInstallation & Readonly<{
  policy: Omit<CodexConductorBootstrapDescriptor['qualification'], 'catalogSha256' | 'policySha256'>;
  modelProvider: string; developerInstructions: string;
  models: readonly CodexConductorModelEfforts[];
  foundation?: CodexConductorTargetFoundation;
  catalogSha256: string;
  toolMode: CodexConductorToolMode;
  effectivePolicySha256: string;
  productionLaunch?: CodexConductorLaunch;
  previousModeLaunch?: CodexConductorLaunch;
  sandboxTransition?: true;
}>;
type RetiredLineageLink = Readonly<{ prior: CodexConductorColdHandoff['predecessor'];
  predecessor: CodexConductorColdHandoff['predecessor'] | null }>;
type ColdSource = RetiredLineageLink & Readonly<{ binding: CodexConductorHostBootstrapBinding; directory: CodexConductorPrivateDirectory;
  roots: Readonly<{ home: CodexConductorPrivateDirectory; compaction: CodexConductorPrivateDirectory }>;
  document: CodexCompactionDocument; activation: CodexConductorRuntimeActivation; current(): boolean }>;
type Staged = Readonly<{ reference: CodexConductorHolderRef; binding: CodexConductorHostBootstrapBinding;
  allocation: CodexConductorPrivateAllocation; cold?: ColdSource }>;
const subdirectories = ['native', 'answers', 'admission', 'intents', 'compaction', 'home', 'temp', 'inputs', 'bootstrap', 'owner', 'sidecars'] as const;
const baseRetention = 256 * 1024 ** 2;
const basePeak = 384 * 1024 ** 2;

/** compare compatible cold selections only after old custody and current qualification are independently proved */
export function codexConductorColdContinuity(previous: Readonly<{ binding: CodexConductorHostBootstrapBinding; model: ModelSetting;
  native: CodexConductorRuntimeActivation['nativeSnapshot'] }>, model: ModelSetting,
  qualified: Pick<QualifiedInstallation, 'policy' | 'effectivePolicySha256' | 'catalogSha256' | 'sources' | 'productionLaunch' | 'previousModeLaunch' | 'sandboxTransition'>,
  transition?: CodexConductorSandboxTransition): boolean {
  const { containment, qualification, scope, roleLaunch } = previous.binding.descriptor;
  const before = qualification.externalPolicySources;
  const after = qualified.policy.externalPolicySources;
  // the old and new host package pins name distinct verified packages, not the conversation's native policy
  return before !== undefined && after !== undefined && previous.native.packagedPolicySha256 === before.packagedPolicySha256
    && isDeepStrictEqual(before.cloud, after.cloud) && previous.model.model === model.model
    && previous.model.effort === model.effort && model.effort !== undefined
    && previous.native.accountDigest === qualified.policy.accountDigest && previous.native.catalogSha256 === qualified.catalogSha256
    && (transition === undefined ? previous.native.policySha256 === qualified.effectivePolicySha256
      : qualified.sandboxTransition === true && roleLaunch !== undefined && transition.from !== transition.to && (roleLaunch.policy.scope.sandboxed !== false) === transition.from
      && transition.conversation === previous.native.threadId && transition.source.holderId === scope.holderId
      && transition.source.generation === scope.generation && transition.source.allocationId === basename(dirname(containment.homeSource.path))
      && transition.source.descriptorSha256 === previous.binding.descriptorSha256
      && qualified.productionLaunch?.source !== undefined && (qualified.productionLaunch.source.policy.scope.sandboxed !== false) === transition.to
      && codexConductorLaunchPolicyDigest(qualified.productionLaunch) === qualified.effectivePolicySha256
      && qualified.previousModeLaunch?.source !== undefined && (qualified.previousModeLaunch.source.policy.scope.sandboxed !== false) === transition.from
      && codexConductorLaunchPolicyDigest(qualified.previousModeLaunch) === previous.native.policySha256)
    // an explicitly authorized mode migration may use its independently observed capable native successor
    && (isDeepStrictEqual(containment.program, qualified.sources.program) || transition !== undefined && qualified.sandboxTransition === true)
    && isDeepStrictEqual(containment.helper, qualified.sources.helper);
}

/** reserve one role profile; caller still owns selection and all live authority */
export function reserveCodexConductorParentRole(pool: CodexConductorPrivatePool, ownerAgentId: string, generation: string) {
  // a bounded cold copy occupies the new profile's existing rollout space, not a second new profile
  return pool.reserveUnbound({ ownerAgentId, generation, retainedBytes: baseRetention, peakBytes: basePeak }, 'exclusive-owner');
}

/** select the unique tip of already verified terminal generations without file order */
export function selectCodexConductorRetiredTip<T extends RetiredLineageLink>(entries: readonly T[]): T | undefined {
  const candidates = new Map<string, T>();
  // duplicate allocation identities cannot name two certified terminal records
  for (const entry of entries) {
    if (candidates.has(entry.prior.allocationId)) return undefined;
    candidates.set(entry.prior.allocationId, entry);
  }
  const consumed = new Set<string>();
  // each successor must commit one exact terminal predecessor and cannot fork it
  for (const { predecessor } of entries) {
    if (predecessor === null) continue;
    if (consumed.has(predecessor.allocationId)
        || !isDeepStrictEqual(predecessor, candidates.get(predecessor.allocationId)?.prior)) return undefined;
    consumed.add(predecessor.allocationId);
  }
  // an unrelated cycle can leave a unique apparent tip without belonging to that lineage
  const tips = entries.filter(entry => !consumed.has(entry.prior.allocationId));
  if (tips.length !== 1) return undefined;
  const tip = tips[0]!;
  const seen = new Set<T>();
  let walking: T | undefined = tip;
  // require the selected chain to include every certified generation
  while (walking !== undefined && !seen.has(walking)) {
    seen.add(walking);
    walking = walking.predecessor === null ? undefined : candidates.get(walking.predecessor.allocationId);
  }
  return walking === undefined && seen.size === entries.length ? tip : undefined;
}

export type CodexConductorParentLaunch = Readonly<{ compiled: CodexConductorLaunch;
  expected: Omit<CodexConductorReadbackSelection, 'threadId'>; catalog: readonly ModelInfo[] }>;
export type CodexConductorParentStorage = Readonly<{ allocation: CodexConductorPrivateDirectory;
  home: CodexConductorPrivateDirectory; temp: CodexConductorPrivateDirectory; sidecars: CodexConductorPrivateDirectory }>;
export type CodexConductorParentCompaction = Readonly<{
  effects: CodexConductorSessionCompaction;
  /** prepare the exact durable thread journal; the provider reads its real release boundary independently */
  prepare(readback: CodexConductorCachedPolicyReadback, selectedOwner: CodexConductorRoleOwner, history?: CodexConductorColdHistory): void | Promise<void>;
}>;
export type CodexConductorParentServices = Readonly<{
  gateway: IntegrationGateway;
  browserAuthority: CodexConductorBrowserAuthority;
  /** installation-observed package and exact current product compiler projection */
  production?: Readonly<{ placeId: string;
    catalog(): readonly unknown[];
    sandboxed?(): boolean;
    configuredSelection(): ModelSetting | undefined;
    plan(model: ModelSetting, toolMode?: CodexConductorToolMode, sandboxed?: boolean): (Pick<CodexConductorParentLaunch, 'compiled' | 'expected'> & Readonly<{ configuredModel: ModelSetting }>) | undefined;
    observeFoundation(scope: Omit<CodexConductorFoundationScope, 'model'>): Promise<Readonly<{
      model: ModelSetting; foundation: CodexConductorTargetFoundation }> | undefined> }>;
  verifyBrowserPrompt?(fields: CodexConductorBrowserPromptFields, proof: string): boolean;
  authority(scope: CodexConductorProviderScope): CodexConductorSessionAuthority | undefined;
  capture(conductorId: string, signal: AbortSignal): HandoffState | Promise<HandoffState>;
  launch(place: Place, model: ModelSetting, storage: CodexConductorParentStorage, toolMode: CodexConductorToolMode): CodexConductorParentLaunch | undefined;
  compaction(context: Readonly<{ directory: CodexConductorPrivateDirectory; holder: CodexConductorHolderRef;
    binding: CodexConductorHostBootstrapBinding; model: ModelSetting; fresh: boolean; current(): boolean;
    operatorAuthored?(threadId: string, turns: readonly unknown[]): ReadonlySet<string>;
    actor(): CodexConductorWatchOwner | undefined;
    refreshReadback(reader: CodexConductorCompactPreparationReader, source: 'cut' | 'successor'): Promise<CodexConductorCachedPolicyReadback | undefined>;
    refreshBoundary(proof: CodexConductorCompactionBoundaryProof): boolean;
    recoverRetained(checked: CodexConductorCachedPolicyReadback, selectedOwner: CodexConductorRoleOwner): CodexConductorCompactionRecoveryBaseline | undefined;
    cold?: Readonly<{ document: CodexCompactionDocument; current(): boolean }>;
  }>): CodexConductorParentCompaction | undefined;
}>;
export type CodexConductorParentProviderOptions = Readonly<{
  instanceId: string;
  hostProc: string;
  privatePool: CodexConductorPrivateDirectory;
  /** independently provisioned in-memory secret; not a persisted receipt or environment variable copied to the host */
  masterKey: Buffer;
  installation?: Installation;
  services?: CodexConductorParentServices;
  /** trusted operator only; this distinct signed private storage can never qualify a cutover */
  trial?: Readonly<{ foundation: CodexConductorTargetFoundation; productionPool: CodexConductorPrivateDirectory; catalogSha256: string }>;
  /** select the existing trial ledger for terminal recovery without opening productive services */
  retireTrialAgainst?: CodexConductorPrivateDirectory;
  /** actual Place registry lookup; returned routing data never authenticates the pool or kernel */
  place(placeId: string): Place | undefined;
}>;
export type CodexConductorParentProvider = CodexConductorRoleProvider & Readonly<{
  readyForCutover(predecessor?: ConductorCutoverPredecessor): Promise<boolean>;
  watches: CodexCommandWatchProvider;
  /** operator-owned trial reads only; these observations do not qualify other gates */
  trialTarget?(agentId: string, phase: 'active' | 'retired'): CodexConductorTrialTargetObservation | undefined;
  trialStartupRefusal?(agentId: string): CodexConductorTrialStartupRefusal | undefined;
  close(): void;
}>;
export type CodexConductorTrialTargetObservation = Readonly<{ phase: 'active' | 'retired'; agentId: string; holderSha256: string;
  descriptorSha256: string; nativeThreadIdSha256: string; evidenceSha256: string; catalogSha256: string; accountDigest: string;
  effectivePolicySha256: string; packagedPolicySha256: string }>;
export type CodexConductorTrialStartupRefusal = Readonly<{ agentId: string; attemptId: string; descriptorSha256: string }>;

// compare exact file identity and its mutation stamp around bounded reads
function same(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode && a.nlink === b.nlink
    && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// project actual kernel coordinates without lossy number conversion
function coordinates(entry: BigIntStats): z.infer<typeof coordinate> { return { device: String(entry.dev), inode: String(entry.ino) }; }

// accept only the actual proc mount identity of an opened descriptor
function mountId(fd: number): string {
  const mount = /^mnt_id:[\t ]+([1-9]\d{0,19})$/mu.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
  if (mount === undefined) throw new Error(unavailable);
  return mount;
}

// pin one exact private directory, never creating it during a read
function privateDirectory(path: string, parent?: CodexConductorPrivateDirectory): CodexConductorPrivateDirectory {
  const fd = openSync(path, flags | constants.O_DIRECTORY);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    // borrowed, aliased, remapped or changed private storage is not a recoverable location
    if (!opened.isDirectory() || Number(opened.uid) !== process.getuid?.() || (opened.mode & 0o7777n) !== 0o700n
        || realpathSync(path) !== path || opened.dev !== named.dev || opened.ino !== named.ino
        || parent !== undefined && (dirname(path) !== parent.path || String(opened.dev) !== parent.device
          || !isDeepStrictEqual(privateDirectory(parent.path), parent))) throw new Error(unavailable);
    return Object.freeze({ path, uid: Number(opened.uid), ...coordinates(opened) });
  } finally { closeSync(fd); }
}

// consume only the fixed private metadata file and never read persisted keys or native transcripts
function read(directory: CodexConductorPrivateDirectory, name: string, maximum = 16 * 1024): { raw: string; value: unknown } {
  const parent = openSync(directory.path, flags | constants.O_DIRECTORY);
  try {
    const before = fstatSync(parent, { bigint: true });
    const path = join(`/proc/self/fd/${parent}`, name);
    const fd = openSync(path, flags);
    try {
      const found = fstatSync(fd, { bigint: true });
      // a replaced name, wrong owner, mounted child or oversized file is not evidence
      if (!isDeepStrictEqual(privateDirectory(directory.path), directory) || !isDeepStrictEqual(coordinates(before), {
        device: directory.device, inode: directory.inode,
      }) || !found.isFile() || found.dev !== before.dev || found.nlink !== 1n || Number(found.uid) !== directory.uid
          || (found.mode & 0o7777n) !== 0o600n || found.size < 2n || found.size > BigInt(maximum) || mountId(fd) !== mountId(parent)
          || !same(found, lstatSync(path, { bigint: true }))) throw new Error(unavailable);
      const bytes = Buffer.alloc(Number(found.size) + 1);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      // reject partial reads and runtime races rather than interpreting absence
      if (BigInt(count) !== found.size || !same(found, fstatSync(fd, { bigint: true }))
          || !same(found, lstatSync(path, { bigint: true })) || !isDeepStrictEqual(privateDirectory(directory.path), directory)) throw new Error(unavailable);
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
      const value: unknown = JSON.parse(raw);
      // the existing launch supervisor publishes bare json while the holder appends a newline
      if (raw !== JSON.stringify(value) && raw !== JSON.stringify(value) + '\n') throw new Error(unavailable);
      return { raw, value };
    } finally { closeSync(fd); }
  } finally { closeSync(parent); }
}

// prove whether procfs actually exposes the whole selected PID namespace before accepting ENOENT
function kernelRoot(hostProc: string): KernelRoot {
  const self = snapshotCodexConductorHostSelf(hostProc);
  const fd = openSync(hostProc, flags | constants.O_DIRECTORY);
  try {
    const mount = mountId(fd);
    // mount id selects the actual opened procfs, including bind mounts with an alternate public path
    const line = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
      .find(value => value.startsWith(`${mount} `));
    const [left, right] = line?.split(' - ') ?? [];
    const metadata = left?.split(' ') ?? [];
    const superblock = right?.split(' ') ?? [];
    const restrictions = [...(metadata[5] ?? '').split(','), ...(superblock[2] ?? '').split(',')];
    const completeProc = metadata[3] === '/' && superblock[0] === 'proc'
      && restrictions.every(value => !value.startsWith('hidepid=') || value === 'hidepid=0' || value === 'hidepid=off');
    return { ...self, completeProc, mount };
  } finally { closeSync(fd); }
}

// read only an actual kernel task; access failures never mean death
function task(hostProc: string, kernel: KernelRoot, expected: CodexConductorBirth, parentPid?: number): 'live' | 'dead' | 'unknown' {
  // a direct task lookup cannot identify a birth from another boot
  if (expected.bootId !== kernel.bootId) return 'unknown';
  const root = join(hostProc, String(expected.pid));
  let fd: number | undefined;
  try {
    fd = openSync(join(root, 'stat'), flags);
    const bytes = Buffer.alloc(4096);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const value = bytes.subarray(0, count).toString('utf8');
    const end = value.lastIndexOf(')');
    const fields = value.slice(end + 2).split(' ');
    // only an actual known kernel state can settle this exact birth
    if (count < 1 || count === bytes.length || end < 1 || value.split(' ', 1)[0] !== String(expected.pid)
        || !/^[RSDZTWtXxKPI]$/u.test(fields[0] ?? '') || !/^\d{1,24}$/u.test(fields[19] ?? '')) return 'unknown';
    // a borrowed live process cannot stand in for the actual supervisor's child
    if (fields[19] !== expected.startTime) return 'dead';
    // a dead thread-group leader can still have running threads
    if (/^[ZXx]$/u.test(fields[0]!)) return fields[17] === '1' ? 'dead' : 'unknown';
    return parentPid === undefined || fields[1] === String(parentPid) ? 'live' : 'unknown';
  } catch (error) {
    // cross-namespace signal-zero would check a different PID; trust only directly observable proc absence
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !kernel.completeProc) return 'unknown';
    try { lstatSync(root); return 'unknown'; }
    catch (next) { return (next as NodeJS.ErrnoException).code === 'ENOENT' ? 'dead' : 'unknown'; }
  } finally { if (fd !== undefined) closeSync(fd); }
}

// keep generation keys independently domain-separated from the pool and from each other
function generationKey(master: Buffer, instanceId: string, allocation: Pick<CodexConductorPrivateAllocation, 'id' | 'request'>,
  purpose: 'controller' | 'operator' = 'controller'): Buffer {
  return createHmac('sha256', master).update(`rac-conductor/provider/${purpose}/v1\0`)
    .update(JSON.stringify([instanceId, allocation.request.ownerAgentId, allocation.request.generation, allocation.id])).digest();
}

// compare exact startup supervisor, sealed child and native record before consulting active or terminal kernel state
function physical(allocation: CodexConductorPrivateAllocation, binding: CodexConductorHostBootstrapBinding): Physical {
  const native = privateDirectory(join(allocation.directory.path, 'native'), allocation.directory);
  const bootstrap = privateDirectory(join(allocation.directory.path, 'bootstrap'), allocation.directory);
  const launch = startup.parse(read(bootstrap, 'launch.json').value);
  const selected = child.parse(read(bootstrap, 'child.json').value);
  const value = read(native, 'holder.json').value;
  const pending = pendingHolder.safeParse(value);
  // an exact provisional publication can advance; it is neither a terminal failure nor an active holder
  if (pending.success && pending.data.holderId === binding.descriptor.scope.holderId && pending.data.generation === binding.descriptor.scope.generation
      && isDeepStrictEqual(pending.data.owner, selected.child) && pending.data.stateDirectory.dev === native.device
      && pending.data.stateDirectory.ino === native.inode) throw waitingOnHost;
  const row = holderRow.parse(value);
  const descriptor = binding.descriptor;
  const launched = selected.hostLaunch;
  const sources = descriptor.containment;
  // none of these independent publications is allowed to nominate a different generation or program
  if (!isDeepStrictEqual(native, descriptor.holderDirectory) || launch.descriptorSha256 !== binding.descriptorSha256
      || launch.nonce !== selected.nonce || launch.supervisor.bootId !== selected.child.bootId
      || launch.supervisor.pid === selected.child.pid || launched.namespacePid !== launched.hostPid
      || selected.caller.bootId !== launched.bootId || selected.caller.hostPid === launched.hostPid || selected.caller.hostPid === launch.supervisor.pid
      || selected.caller.namespaces.net !== launched.namespaces.net
      || !isDeepStrictEqual(selected.child, { pid: launched.hostPid, bootId: launched.bootId, startTime: launched.startTime })
      || !isDeepStrictEqual(row.owner, selected.child) || row.holderId !== descriptor.scope.holderId || row.generation !== descriptor.scope.generation
      || row.stateDirectory.dev !== native.device || row.stateDirectory.ino !== native.inode
      || row.prepared.programSha256 !== sources.program.sha256 || row.prepared.helperSha256 !== sources.helper?.sha256
      || row.prepared.configSha256 !== sources.config.sha256 || row.prepared.requirementsSha256 !== sources.requirements.sha256
      || row.prepared.egressSha256 !== sources.egress.sha256 || row.prepared.certificateAuthoritySha256 !== sources.certificateAuthority?.sha256
      || row.prepared.modelCatalogSha256 !== sources.modelCatalog?.sha256
      || row.prepared.sandboxTransitionSha256 !== sources.sandboxTransition?.sha256) throw new Error(unavailable);
  return { row, launch, child: selected, bootstrap, native };
}

// authenticate non-secret owner metadata against the signed admission head and exact Place selection
function descriptorOf(allocation: CodexConductorPrivateAllocation, instanceId: string, place?: Place): {
  binding: CodexConductorHostBootstrapBinding; owner: CodexConductorPrivateDirectory;
} {
  const owner = privateDirectory(join(allocation.directory.path, 'owner'), allocation.directory);
  const value = read(owner, 'descriptor.json', 1152 * 1024);
  const binding = bindCodexConductorHostBootstrapDescriptor(value.value);
  const scope = binding.descriptor.scope;
  // neither private placement nor a valid descriptor alone establishes the selected owner's identity
  if (binding.descriptorSha256 !== allocation.request.descriptorSha256 || value.raw !== JSON.stringify(binding.descriptor)
      || scope.instanceId !== instanceId || scope.ownerAgentId !== allocation.request.ownerAgentId || scope.generation !== allocation.request.generation
      || binding.descriptor.containment.network !== 'host-managed-provider' || place !== undefined && (scope.placeId !== place.id
        || scope.projectId !== place.projectId || binding.descriptor.containment.cwd.path !== placeHostRoot(place))) throw new Error(unavailable);
  return { binding, owner };
}

// hash only exact bounded public source bytes, never credential storage
export function measureCodexConductorInstallationSource(path: string, maximum: number): SourceFiles['program'] {
  const fd = openSync(path, flags);
  try {
    const before = fstatSync(fd, { bigint: true });
    // a symlink, pipe, substituted inode or writable shared source cannot be qualified
    if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o7022n) !== 0n || before.size < 1n
        || before.size > BigInt(maximum) || realpathSync(path) !== path || !same(before, lstatSync(path, { bigint: true }))) throw new Error(unavailable);
    const digest = createHash('sha256');
    const page = Buffer.alloc(Math.min(256 * 1024, Number(before.size)));
    let position = 0;
    // a growing file is detected without chasing unbounded input
    while (position < Number(before.size)) {
      const count = readSync(fd, page, 0, Math.min(page.length, Number(before.size) - position), position);
      if (count < 1) throw new Error(unavailable);
      digest.update(page.subarray(0, count));
      position += count;
    }
    if (!same(before, fstatSync(fd, { bigint: true })) || !same(before, lstatSync(path, { bigint: true }))) throw new Error(unavailable);
    return Object.freeze({ path, ...coordinates(before), sha256: digest.digest('hex') });
  } finally { closeSync(fd); }
}

// sync the exact opened private directory, not an alias or arbitrary replacement
function syncDirectory(directory: CodexConductorPrivateDirectory): void {
  const fd = openSync(directory.path, flags | constants.O_DIRECTORY);
  try {
    if (!isDeepStrictEqual(coordinates(fstatSync(fd, { bigint: true })), { device: directory.device, inode: directory.inode })
        || !isDeepStrictEqual(privateDirectory(directory.path), directory)) throw new Error(unavailable);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

// durable exclusive metadata publication leaves evidence after interruption and never repairs an existing name
function publish(directory: CodexConductorPrivateDirectory, name: string, bytes: Buffer): string {
  const parent = openSync(directory.path, flags | constants.O_DIRECTORY);
  try {
    const opened = fstatSync(parent, { bigint: true });
    if (!isDeepStrictEqual(coordinates(opened), { device: directory.device, inode: directory.inode })
        || !isDeepStrictEqual(privateDirectory(directory.path), directory)) throw new Error(unavailable);
    const anchored = join(`/proc/self/fd/${parent}`, name);
    const fd = openSync(anchored, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      fsyncSync(parent);
      const path = join(directory.path, name);
      // returning a selector also requires the exact still-named published inode
      if (!same(fstatSync(fd, { bigint: true }), lstatSync(path, { bigint: true }))
          || !isDeepStrictEqual(privateDirectory(directory.path), directory)) throw new Error(unavailable);
      return path;
    } finally { closeSync(fd); }
  } finally { closeSync(parent); }
}

// compare path boundaries, not lexical prefixes shared by unrelated roles
function overlaps(a: string, b: string): boolean { return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`); }

// locate the exact private holder endpoint without connecting to it during a pool scan
function socketCurrent(path: string, expected: Readonly<{ device: string; inode: string; uid: number }>): boolean {
  try {
    const actual = lstatSync(path, { bigint: true });
    return actual.isSocket() && actual.nlink === 1n && (actual.mode & 0o7777n) === 0o600n && Number(actual.uid) === expected.uid
      && String(actual.dev) === expected.device && String(actual.ino) === expected.inode;
  } catch { return false; }
}

// actual path absence is needed in addition to the host's exact terminal records
function absent(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

// prepare deterministic recovery and retirement authority without a delegated write-capable callback
export function openCodexConductorParentProvider(options: CodexConductorParentProviderOptions): CodexConductorParentProvider {
  const { instanceId, hostProc } = options;
  const trial = options.trial === undefined ? undefined : Object.freeze({ ...options.trial,
    productionPool: Object.freeze({ ...options.trial.productionPool }) });
  const retireTrialAgainst = options.retireTrialAgainst;
  const services = options.services === undefined ? undefined : Object.freeze({ ...options.services });
  // malformed bootstrap configuration cannot allocate a generation or open a controller
  if (!id.test(instanceId) || !Buffer.isBuffer(options.masterKey) || options.masterKey.length !== 32
      || !isDeepStrictEqual(options.privatePool, privateDirectory(options.privatePool.path))
      || retireTrialAgainst !== undefined && (trial !== undefined || services !== undefined || options.installation !== undefined
        || overlaps(options.privatePool.path, retireTrialAgainst.path)
        || !isDeepStrictEqual(retireTrialAgainst, privateDirectory(retireTrialAgainst.path))
        || retireTrialAgainst.device === options.privatePool.device && retireTrialAgainst.inode === options.privatePool.inode)
      || trial !== undefined && (!isCodexConductorTargetFoundation(trial.foundation) || overlaps(options.privatePool.path, trial.productionPool.path)
        || !isDeepStrictEqual(trial.productionPool, privateDirectory(trial.productionPool.path))
        || trial.productionPool.device === options.privatePool.device && trial.productionPool.inode === options.privatePool.inode)) {
    throw new Error(unavailable);
  }
  const directory = Object.freeze({ ...options.privatePool });
  const installation = options.installation === undefined ? undefined : Object.freeze({ ...options.installation,
    image: Object.freeze({ ...options.installation.image }), writeRoots: Object.freeze([...options.installation.writeRoots]),
    potentialWriteRoots: Object.freeze([...options.installation.potentialWriteRoots ?? []]) });
  const initial = kernelRoot(hostProc);
  const master = Buffer.from(options.masterKey);
  const watchOwners = new Map<string, CodexConductorWatchOwner>();
  const controllers = new Set<() => void>();
  const watches = createCodexConductorWatchProvider(agentId => watchOwners.get(agentId));
  const poolKey = createHmac('sha256', master).update('rac-conductor/provider/pool/v1\0').update(instanceId).digest();
  const rac = Object.freeze({ pid: initial.hostPid, startTime: initial.startTime, bootId: initial.bootId });
  let closed = false;
  const retirementProofs = new WeakMap<object, { owner: Owned; reason: ChargeRetirement }>();
  const startupRefusals = new WeakMap<object, Readonly<{ allocation: CodexConductorPrivateAllocation; current(): boolean }>>();
  const abandonedReservations = new WeakMap<object, Readonly<{ allocation: CodexConductorPrivateUnboundAllocation; current(): boolean }>>();
  const trialStaged = new Map<string, Staged>();
  const trialBoots = new Map<string, Readonly<{ placeId: string; cwd: string; intent: CodexConductorStartupIntent }>>();
  let updateSources: Readonly<{ descriptor: string; files: readonly BigIntStats[] }> | undefined;

  // every pool operation is tied to this actual parent kernel birth and name
  function parent(): KernelRoot {
    const kernel = kernelRoot(hostProc);
    // a remounted host source or a changed process identity is not a new authority
    if (closed || !isDeepStrictEqual(kernel, initial)) throw new Error(unavailable);
    return kernel;
  }

  // Place is a current registry lookup; the descriptor and head bind it independently
  function scopedPlace(scope: CodexConductorProviderScope): Place {
    parent();
    const place = options.place(scope.placeId);
    // no fallback to a project, another relay Place or a raw workspace path
    if (!id.test(scope.agentId) || scope.current() !== true || place === undefined || place.id !== scope.placeId
        || place.home !== scope.cwd) throw new Error(unavailable);
    return place;
  }

  // consult exact app ownership and Place scope, never an authority from a native callback
  function authority(scope: CodexConductorProviderScope): CodexConductorSessionAuthority | undefined {
    const place = scopedPlace(scope);
    const current = services?.authority(scope);
    return current?.enabled === true && current.principal.subjectId === scope.agentId && current.principal.authentication === 'conductor'
      && current.principal.federated === undefined && typeof current.authorityGeneration === 'string' && current.authorityGeneration.length > 0
      && (current.scope.placeIds.includes(scope.placeId) || current.scope.projectIds.includes(place.projectId))
      && current.principal.places?.(place) !== false && scope.current() === true ? current : undefined;
  }

  // require actual locally branded policy compilation for the chosen model and workspace
  function launchPlan(scope: CodexConductorProviderScope, model: ModelSetting, allocation: CodexConductorPrivateDirectory,
    toolMode: CodexConductorToolMode): CodexConductorParentLaunch | undefined {
    const place = scopedPlace(scope);
    const storage = { allocation, home: privateDirectory(join(allocation.path, 'home'), allocation),
      temp: privateDirectory(join(allocation.path, 'temp'), allocation), sidecars: privateDirectory(join(allocation.path, 'sidecars'), allocation) };
    const plan = services?.launch(place, model, storage, toolMode);
    if (plan === undefined || !isCompiledCodexConductorLaunch(plan.compiled) || plan.compiled.source === undefined
        || plan.compiled.source.toolMode !== toolMode
        || (plan.compiled.source.policy.scope.sandboxed !== false) !== (scope.sandboxed !== false)
        || plan.compiled.native.cwd !== placeHostRoot(place) || plan.compiled.native.model !== model.model
        || plan.compiled.native.effort !== (model.effort ?? null) || plan.expected.ephemeral !== false
        || !plan.catalog.some(entry => entry.id === model.model && (model.effort === undefined || entry.efforts.includes(model.effort)))) return undefined;
    return Object.freeze({ compiled: plan.compiled, expected: structuredClone(plan.expected), catalog: structuredClone(plan.catalog) });
  }

  // use an independently signed head keyed for exactly this real private allocation
  function headOptions(allocation: CodexConductorPrivateAllocation, binding: CodexConductorHostBootstrapBinding): CodexConductorAdmissionHostOptions {
    return { directory: privateDirectory(join(allocation.directory.path, 'admission'), allocation.directory),
      scope: codexConductorRuntimeScope(binding, instanceId), rac, hostProc, key: generationKey(master, instanceId, allocation) };
  }

  // a read-only head handle never has observer promotion or native settlement sources
  function inspect(selected: CodexConductorAdmissionHostOptions): CodexConductorAdmissionSnapshot {
    const host = openCodexConductorAdmissionHost(selected);
    try {
      const observed = host.inspect();
      // missing or unverifiable state is not evidence of a startup that never took effect
      if (!observed.ok) throw new Error(unavailable);
      return observed.head;
    } finally { host.close(); }
  }

  // establish exact birth and bound source coordinates without sending a socket byte
  function live(physical: Physical, head: CodexConductorAdmissionSnapshot): boolean {
    const kernel = parent();
    const { row } = physical;
    // a pending or retired holder row cannot stand in for a live physical native
    if (row.phase !== 'active' || head.holder === null || !isDeepStrictEqual(row.active.birth, head.holder.native)
        || row.active.mountsSha256 !== head.holder.mountsSha256 || row.socket.dev !== head.holder.endpoint.device
        || row.socket.ino !== head.holder.endpoint.inode || !hostOwnerCurrent(physical, kernel)
        || task(hostProc, kernel, row.active.birth) !== 'live') return false;
    return socketCurrent(join(physical.native.path, 'controller.sock'), { ...head.holder.endpoint, uid: physical.native.uid })
      && task(hostProc, parent(), row.active.birth) === 'live';
  }

  // verify the sealed receiver independently of the endpoint it normally serves
  function hostOwnerCurrent(physical: Physical, kernel: KernelRoot): boolean {
    const { row, child: launched, launch } = physical;
    // prove the original supervising task still owns this exact receiver
    if (task(hostProc, kernel, row.owner, launch.supervisor.pid) !== 'live'
        || task(hostProc, kernel, launch.supervisor) !== 'live') return false;
    const ownerProc = join(hostProc, String(row.owner.pid));
    // the exact sealed owner must still execute the independently published image with its original root
    return isDeepStrictEqual(coordinates(statSync(join(ownerProc, 'exe'), { bigint: true })), launched.hostLaunch.executable)
      && isDeepStrictEqual(coordinates(statSync(join(ownerProc, 'root'), { bigint: true })), launched.hostRoot)
      && Object.entries(launched.hostLaunch.namespaces).every(([name, value]) => readlinkSync(join(ownerProc, 'ns', name)) === value)
      && task(hostProc, parent(), row.owner, launch.supervisor.pid) === 'live';
  }

  // prove the original physical native still at the pristine terminal-only boundary
  function unselectedBootHolder(physical: Physical, binding: CodexConductorHostBootstrapBinding,
    head: CodexConductorAdmissionSnapshot): ActiveCodexConductorHolderRecord | undefined {
    const { row, child: sealed, launch } = physical;
    const selection = binding.descriptor.selection;
    // account for a sealed cold resume without granting its first controller
    if (row.phase !== 'active' || selection.kind !== 'resume' || selection.handoff?.threadId !== selection.threadId
        || !codexConductorPristineResumeHead(head) || row.selectionSha256 !== head.scope.selectionSha256
        || row.catalogSha256 !== head.scope.catalogSha256 || !isDeepStrictEqual(head.rac,
          { pid: sealed.caller.hostPid, startTime: sealed.caller.startTime, bootId: sealed.caller.bootId })) return undefined;
    const native = fullNative.parse(row.active);
    const origin = fullNative.parse(row.prepared.init);
    const kernel = parent();
    const monitor = row.prepared.monitor;
    const proc = join(hostProc, String(native.birth.pid));
    // require the original host mount and exact monitored native lifetime
    if (!kernel.completeProc || !hostOwnerCurrent(physical, kernel) || native.parentPid !== monitor.pid || native.namespacePid !== 1
        || new Set([row.owner.pid, launch.supervisor.pid, monitor.pid, native.birth.pid]).size !== 4
        || native.children.length !== 0 || !isDeepStrictEqual(native.birth, origin.birth)
        || !isDeepStrictEqual(native.root, origin.root) || !isDeepStrictEqual(native.namespaces, origin.namespaces)
        || native.mountsSha256 !== origin.mountsSha256 || !isDeepStrictEqual(coordinates(statSync(join(proc, 'root'), { bigint: true })), native.root)
        || Object.entries(native.namespaces).some(([name, value]) => readlinkSync(join(proc, 'ns', name)) !== value)
        || task(hostProc, kernel, monitor, row.owner.pid) !== 'live' || task(hostProc, kernel, native.birth, monitor.pid) !== 'live'
        || !socketCurrent(join(physical.native.path, 'controller.sock'), { device: row.socket.dev, inode: row.socket.ino, uid: physical.native.uid })) return undefined;
    // the actual bounded mount table must remain the sealed staged generation
    const file = openSync(join(proc, 'mountinfo'), flags);
    try {
      const bytes = Buffer.alloc(1024 * 1024);
      let count = 0;
      // procfs may split one snapshot across multiple reads
      while (count < bytes.length) {
        const read = readSync(file, bytes, count, bytes.length - count, null);
        if (read === 0) break;
        count += read;
      }
      if (count === 0 || count === bytes.length || createHash('sha256').update(bytes.subarray(0, count)).digest('hex') !== native.mountsSha256
          || task(hostProc, parent(), native.birth, monitor.pid) !== 'live') return undefined;
    } finally { closeSync(file); }
    return { ...row, active: native, prepared: { ...row.prepared, init: origin } };
  }

  // a proved held receiver can consume only its signed terminal request
  function held(physical: Physical, head: CodexConductorAdmissionSnapshot): boolean {
    const { row } = physical;
    const kernel = parent();
    // the signed admitted topology must match the original prepared namespace
    if (row.phase !== 'held' || head.holder === null || !kernel.completeProc
        || !isDeepStrictEqual(head.holder.owner, row.owner) || !isDeepStrictEqual(head.holder.native, row.prepared.init.birth)
        || head.holder.mountsSha256 !== row.prepared.init.mountsSha256
        || new Set([row.owner.pid, physical.launch.supervisor.pid, row.prepared.monitor.pid, row.prepared.init.birth.pid]).size !== 4
        || !hostOwnerCurrent(physical, kernel)) return false;
    const endpoint = join(physical.native.path, 'controller.sock');
    // the closed listener may retain its own inode but never a substituted one
    return (absent(endpoint) || socketCurrent(endpoint, { ...head.holder.endpoint, uid: physical.native.uid }))
      && task(hostProc, kernel, row.prepared.monitor, row.owner.pid) === 'live'
      && task(hostProc, parent(), row.prepared.init.birth, row.prepared.monitor.pid) === 'live';
  }

  // verify the exact endpoint while allowing a closed listener to lack its socket file
  function terminalEndpoint(physical: Physical, head: CodexConductorAdmissionSnapshot): boolean {
    const endpoint = join(physical.native.path, 'controller.sock');
    return head.holder !== null && (absent(endpoint) || socketCurrent(endpoint, { ...head.holder.endpoint, uid: physical.native.uid }));
  }

  // require the ordinary cold handoff for the retained conversation
  function selectsColdBoot(scope: CodexConductorProviderScope, reference: CodexConductorHolderRef,
    binding: CodexConductorHostBootstrapBinding): boolean {
    const { selection } = binding.descriptor;
    return reference.read === 0 && scope.sandboxTransition === undefined && selection.kind === 'resume'
      && selection.sandboxTransition === undefined && selection.handoff?.threadId === selection.threadId && scope.conversation === selection.threadId;
  }

  // identify a cold resume before selection or effects
  function unselectedColdBoot(scope: CodexConductorProviderScope, source: Owned, binding: CodexConductorHostBootstrapBinding): boolean {
    const { head, physical: { row, child }, reference } = source;
    const { holder } = head;
    // the sealed thread must still be the original selection
    if (!selectsColdBoot(scope, reference, binding) || head.scope.selection.method !== 'thread/resume'
        || head.scope.selection.threadId !== scope.conversation) return false;
    // a pristine candidate holds only its exact physical startup evidence
    if (source.bootHolder !== undefined) return codexConductorPristineResumeHead(head);
    // otherwise require the first lease before any selection or effects
    if (head.controller !== 'detached' || head.lease?.epoch !== 1 || head.lease.cut !== 0
        || head.selected !== null || head.activeAnchor !== null || head.bootProposal !== null
        || head.grants.length !== 0 || head.sidecarGrants.length !== 0 || head.requestGrantHigh !== 0 || head.sidecarRequestHigh !== 0
        || head.nativeSettlementFrame !== 0 || head.settledCallbacks !== null || holder === null
        || !isDeepStrictEqual(row.prepared.init.birth, holder.native)
        || !isDeepStrictEqual(head.rac, { pid: child.caller.hostPid, startTime: child.caller.startTime, bootId: child.caller.bootId })) return false;
    // a retry keeps the exact previously signed terminal request
    return head.phase === 'boot-selection' && head.terminal === undefined
      || head.phase === 'retiring' && head.terminal?.nonce === nonce(source);
  }

  // prove the physical terminal state without settling the owner's effects
  function ended(physical: Physical, head: CodexConductorAdmissionSnapshot): boolean {
    const { row, launch } = physical;
    const kernel = parent();
    // a previous boot has no live processes to probe
    const previousBoot = row.owner.bootId !== kernel.bootId;
    // without the signed original endpoint and native birth the terminal record cannot establish retirement
    if (row.phase !== 'retired' || head.holder === null || !isDeepStrictEqual(row.prepared.init.birth, head.holder.native)
        || !kernel.completeProc || ![launch.supervisor, row.owner, head.holder.native, row.prepared.monitor]
          .every(birth => birth.bootId === row.owner.bootId && (previousBoot || task(hostProc, kernel, birth) === 'dead'))) return false;
    const exit = terminal.parse(read(physical.bootstrap, 'terminal.json').value);
    // the retired holder closes its imported listener but deliberately retains its exact private socket inode
    return exit.code === 0 && exit.nonce === launch.nonce && isDeepStrictEqual(exit.child, row.owner)
      && isDeepStrictEqual(row.owner, head.holder.owner) && terminalEndpoint(physical, head);
  }

  // authenticate the original requested retirement and its signed owner scope
  function requestedRetirement(physical: Physical, head: CodexConductorAdmissionSnapshot, receipt: CodexConductorRuntimeReceiptOptions) {
    const { row } = physical;
    // a native exit may leave unresolved effects even after a reboot
    if (head.phase !== 'retiring' || head.holder === null || row.phase !== 'retired' || row.reason !== 'requested'
        || row.selectionSha256 !== head.scope.selectionSha256 || row.catalogSha256 !== head.scope.catalogSha256) return undefined;
    const terminal = selectCodexConductorRuntimeRetirement({ ...receipt, head });
    return terminal === undefined ? undefined : { terminal, monitorExit: row.monitorExit };
  }

  // evidence of process death across boots needs its own signed terminal request
  function settledTerminal(source: Pick<Owned, 'physical' | 'head' | 'owner' | 'headOptions'>): boolean {
    const { physical, head, owner, headOptions } = source;
    return ended(physical, head) && (physical.row.owner.bootId === rac.bootId
      || requestedRetirement(physical, head, { directory: owner, key: headOptions.key, scope: headOptions.scope }) !== undefined);
  }

  // an interrupted boot must acknowledge the exact terminal request
  function settledInterruptedColdBoot(source: Owned): boolean {
    const { physical, head, owner, headOptions } = source;
    const marker = nonce(source);
    return head.terminal?.nonce === marker && requestedRetirement(physical, head, {
      directory: owner, key: headOptions.key, scope: headOptions.scope
    })?.terminal.nonce === marker && ended(physical, head);
  }

  // recognize only a sealed active owner and controller from the same previous kernel boot
  function rebooted(physical: Physical, head: CodexConductorAdmissionSnapshot): string | undefined {
    const { row, launch, child } = physical;
    const { holder, activeAnchor } = head;
    const kernel = parent();
    const boot = row.owner.bootId;
    // an inaccessible current boot, mismatched endpoint or provisional owner cannot establish terminal custody
    if (!kernel.completeProc || boot === kernel.bootId || row.phase !== 'active' || head.phase !== 'effects-released'
        || holder === null || activeAnchor === null || !isDeepStrictEqual(row.owner, holder.owner)
        || row.selectionSha256 !== head.scope.selectionSha256 || row.catalogSha256 !== head.scope.catalogSha256
        || !isDeepStrictEqual(row.active.birth, holder.native) || !isDeepStrictEqual(row.prepared.init.birth, holder.native)
        || row.active.mountsSha256 !== holder.mountsSha256 || row.socket.dev !== holder.endpoint.device
        || row.socket.ino !== holder.endpoint.inode || !terminalEndpoint(physical, head)
        || ![launch.supervisor, child.caller, row.prepared.monitor, holder.native, head.rac, activeAnchor.rac]
          .every(birth => birth.bootId === boot)) return undefined;
    return boot;
  }

  // verify no native byte was sent for this exact bound but never adopted startup
  function unreleasedStartup(allocation: CodexConductorPrivateAllocation, scope: CodexConductorProviderScope,
    intent: CodexConductorStartupIntent): boolean {
    let source: CodexConductorAdmissionHostOptions | undefined;
    try {
      const selected = intent.binding;
      if (selected === undefined || scope.holder !== undefined || !scope.current() || allocation.id !== selected.allocationId
          || allocation.request.descriptorSha256 !== selected.descriptorSha256
          || allocation.request.generation !== selected.generation || allocation.request.generation !== intent.attemptId
          || allocation.request.ownerAgentId !== scope.agentId) return false;
      const { binding } = descriptorOf(allocation, instanceId);
      const original = binding.descriptor.scope;
      const selection = binding.descriptor.selection;
      // retired storage is read against its own signed place and selection, not a replacement setting
      if (original.holderId !== selected.holderId || original.placeId !== scope.placeId || binding.descriptor.containment.cwd.path !== scope.cwd
          || (intent.selection.kind === 'new' ? selection.kind !== 'start'
            : selection.kind !== 'resume' || selection.threadId !== intent.selection.threadId)) return false;
      source = headOptions(allocation, binding);
      const head = inspect(source);
      const found = physical(allocation, binding);
      const { row, child, launch, bootstrap, native } = found;
      // a pristine signed head excludes any adopted endpoint, provisional native selection or grant
      if (head.revision !== 1 || head.phase !== 'boot-selection' || head.controller !== 'detached' || head.holder !== null
          || head.lease !== null || head.selected !== null || head.activeAnchor !== null || head.bootProposal !== null
          || head.grants.length !== 0 || head.sidecarGrants.length !== 0 || head.terminal !== undefined
          || row.phase !== 'retired' || row.reason !== 'startup-refused' || row.unreleasedMac === undefined
          || row.selectionSha256 !== head.scope.selectionSha256 || row.catalogSha256 !== head.scope.catalogSha256
          || !isDeepStrictEqual(head.rac, { pid: child.caller.hostPid, startTime: child.caller.startTime, bootId: child.caller.bootId })) return false;
      const receipt = read(native, 'holder.json').value;
      const exit = terminal.parse(read(bootstrap, 'terminal.json').value);
      const kernel = parent();
      const births = [launch.supervisor, row.owner, row.prepared.monitor, row.prepared.init.birth];
      // the signed observed stage and matching supervisor reap must persist under full host proc
      return verifyCodexConductorUnreleasedStartup(receipt, source.key) && isDeepStrictEqual(holderRow.parse(receipt), row)
        && row.prepared.init.parentPid === row.prepared.monitor.pid && row.prepared.init.namespacePid === 1
        && exit.code === 1 && exit.nonce === launch.nonce && isDeepStrictEqual(exit.child, row.owner)
        && kernel.completeProc && new Set(births.map(birth => birth.pid)).size === births.length
        && births.every(birth => task(hostProc, kernel, birth) === 'dead')
        && absent(join(bootstrap.path, 'bootstrap.sock')) && absent(join(native.path, 'controller.sock')) && scope.current();
    } catch { return false; }
    finally { source?.key.fill(0); }
  }

  // the pool itself needs this exact kernel endpoint for storage accounting, not authorization to connect
  const socket: NonNullable<CodexConductorPrivatePoolOptions['socket']> = (path, identity) => {
    let selected: CodexConductorAdmissionHostOptions | undefined;
    try {
      const native = dirname(path);
      const allocationDirectory = privateDirectory(dirname(native), directory);
      // callers cannot nominate an alternate pathname or borrow another placement
      if (basename(native) !== 'native' || basename(path) !== 'controller.sock') return false;
      const owner = privateDirectory(join(allocationDirectory.path, 'owner'), allocationDirectory);
      const binding = bindCodexConductorHostBootstrapDescriptor(read(owner, 'descriptor.json', 1152 * 1024).value);
      const { ownerAgentId, generation } = binding.descriptor.scope;
      // pool accounting verifies its own signed reserve subsequently; the read-only socket check never interprets these amounts
      const allocation = { id: basename(allocationDirectory.path), directory: allocationDirectory,
        request: { ownerAgentId, generation, descriptorSha256: binding.descriptorSha256, retainedBytes: 1, peakBytes: 1 } };
      selected = headOptions(allocation, binding);
      const head = inspect(selected);
      const selectedPhysical = physical(allocation, binding);
      // account for the exact sealed genesis socket without granting admission
      if (head.holder === null) {
        const boot = unselectedBootHolder(selectedPhysical, binding, head);
        return selectedPhysical.native.path === native && boot?.socket.dev === identity.device && boot.socket.ino === identity.inode;
      }
      // account for the exact retained inode after a previous boot without granting it a lease
      return head.holder?.endpoint.device === identity.device && head.holder.endpoint.inode === identity.inode
        && selectedPhysical.native.path === native && (live(selectedPhysical, head) || held(selectedPhysical, head)
          || ended(selectedPhysical, head) || rebooted(selectedPhysical, head) !== undefined);
    } catch { return false; }
    finally { selected?.key.fill(0); }
  };

  let initializingFoundation: CodexConductorTargetFoundation | undefined;
  const poolOptions: CodexConductorPrivatePoolOptions = { directory, key: poolKey,
    limits: trial === undefined && retireTrialAgainst === undefined ? codexConductorPrivatePoolPartitions.production : codexConductorPrivatePoolPartitions.trial,
    // either the isolated trial or a successful scoped production observation must own first publication
    freshDirectory: actual => isDeepStrictEqual(actual, directory) && (trial !== undefined
      || initializingFoundation !== undefined && isCodexConductorTargetFoundation(initializingFoundation)),
    current() { parent(); return true; },
    socket,
    // persist the actual reserving rac identity for optional later no-effect recovery
    unboundWriter() { parent(); return rac; },
    // only this factory's checked old-writer observation can discharge the unbound charge
    verifyAbandonedUnbound(allocation, proof) {
      const retained = typeof proof === 'object' && proof !== null ? abandonedReservations.get(proof) : undefined;
      return retained !== undefined && isDeepStrictEqual(allocation, retained.allocation) && retained.current();
    },
    // only the exact locally checked owner observation can reduce accounted peak exposure
    verifyRetired(allocation, proof) {
      if (typeof proof !== 'object' || proof === null) return false;
      const refused = startupRefusals.get(proof);
      // no ordinary terminal path can substitute for the signed unreleased startup
      if (refused !== undefined) return isDeepStrictEqual(allocation, refused.allocation) && refused.current();
      const retained = retirementProofs.get(proof);
      if (retained === undefined || !isDeepStrictEqual(allocation, retained.owner.allocation)) return false;
      const exact = inspect(retained.owner.headOptions);
      const { binding, owner } = descriptorOf(allocation, instanceId);
      const observed = physical(allocation, binding);
      return chargeRetired(retained.owner, { ...retained.owner, physical: observed, head: exact, owner }, retained.reason);
    },
  };
  let pool: ReturnType<typeof openCodexConductorPrivatePool>;
  try {
    pool = openCodexConductorPrivatePool(poolOptions);
    // only an unused exact trial store or a valid entirely retired inventory can start another trial
    if (trial !== undefined) {
      let inventory = pool.inspect();
      if (!inventory.ok && inventory.reason !== 'busy' && absent(join(directory.path, '.pool.json'))) inventory = pool.initialize();
      if (!inventory.ok || inventory.value.overCapacity || inventory.value.allocations !== inventory.value.retired) {
        pool.close();
        throw new Error(unavailable);
      }
    }
  }
  catch (error) { master.fill(0); throw error; }
  finally { poolKey.fill(0); }

  // recognize only the exact persisted mode operation and its sealed predecessor link
  function modeCandidateScope(scope: CodexConductorProviderScope, binding: CodexConductorHostBootstrapBinding,
    head: CodexConductorAdmissionSnapshot): boolean {
    const transition = scope.sandboxTransition;
    const { selection, roleLaunch } = binding.descriptor;
    const handoff = selection.kind === 'resume' ? selection.handoff : undefined;
    const prior = handoff?.predecessor;
    // require the original private cold copy and the exact signed target policy
    if (transition === undefined || transition.from === transition.to || scope.sandboxed !== transition.to
        || scope.conversation !== transition.conversation || scope.intent?.selection.kind !== 'resume'
        || scope.intent.selection.threadId !== transition.conversation || head.scope.selection.method !== 'thread/resume'
        || head.scope.selection.threadId !== transition.conversation || selection.kind !== 'resume'
        || selection.threadId !== transition.conversation || handoff?.threadId !== transition.conversation
        || prior === undefined || roleLaunch === undefined || (roleLaunch.policy.scope.sandboxed !== false) !== transition.to
        || prior.allocationId !== transition.source.allocationId || prior.holderId !== transition.source.holderId
        || prior.generation !== transition.source.generation || prior.descriptorSha256 !== transition.source.descriptorSha256) return false;
    return true;
  }

  // a failed mode candidate may be stopped but never treated as an activated history source
  function unselectedModeCandidate(scope: CodexConductorProviderScope, binding: CodexConductorHostBootstrapBinding, owner: Owned): boolean {
    const { head, physical: observed } = owner;
    if (!modeCandidateScope(scope, binding, head)) return false;
    // a pristine cold boot never admitted even the first controller
    if (owner.bootHolder !== undefined) return codexConductorPristineResumeHead(head);
    // boot admission can send metadata but this exact held candidate never received an effect grant
    return (head.phase === 'boot-selection' && head.terminal === undefined || head.phase === 'retiring')
      && (observed.row.phase === 'held' || head.phase === 'retiring' && (observed.row.phase === 'retired' && observed.row.reason === 'requested'
        || observed.row.phase === 'active' && isBootTerminal(owner)))
      && head.lease?.epoch === 1 && head.lease.cut === 0 && head.selected === null && head.activeAnchor === null && head.bootProposal === null
      && head.grants.length === 0 && head.sidecarGrants.length === 0 && head.requestGrantHigh === 0
      && head.sidecarRequestHigh === 0 && head.nativeSettlementFrame === 0 && head.settledCallbacks === null;
  }

  // resolve the exact private reservation, then independent signed head and actual bootstrap publications
  function owned(scope: CodexConductorProviderScope, supplied: CodexConductorHolderRef, terminal = false, recoverColdBoot = false): Owned {
    // retirement checks the original signed place even if it is no longer configured
    parent();
    const place = terminal ? undefined : scopedPlace(scope);
    const reference = codexConductorHolderRef(supplied);
    const intent = codexConductorStartupIntent(scope.intent);
    // absent durable holders and startup intents may not be reconstructed from physical-looking labels
    if (reference === undefined || intent === undefined || terminal && scope.holder === undefined || !matchesCodexConductorIntent(reference, intent)
        || reference.agentId !== scope.agentId || reference.placeId !== scope.placeId || reference.generation !== intent.attemptId
        || scope.holder !== undefined && !sameCodexConductorHolder(reference, scope.holder)) throw new Error(unavailable);
    const found = pool.lookup({ ownerAgentId: reference.agentId, generation: reference.generation });
    // an unbound attempt is occupancy only, never a launch or retirement election
    if (!found.ok || found.value === undefined || found.value.unbound === true) throw new Error(unavailable);
    const { allocation } = found.value;
    const { id: allocationId, ...location } = reference.allocation;
    if (allocationId !== allocation.id || allocation.request.descriptorSha256 !== reference.descriptorSha256
        || !isDeepStrictEqual(location, allocation.directory)) throw new Error(unavailable);
    const { binding, owner } = descriptorOf(allocation, instanceId, place);
    // a removed location must match both captured selectors, never a caller-proposed replacement
    if (binding.descriptor.scope.placeId !== scope.placeId || binding.descriptor.containment.cwd.path !== scope.cwd) throw new Error(unavailable);
    const selected = headOptions(allocation, binding);
    try {
      const head = inspect(selected);
      const observed = physical(allocation, binding);
      // only terminal recovery can use a pristine staged selector
      const bootHolder = terminal && head.holder === null && reference.read === 0
        && (modeCandidateScope(scope, binding, head) || recoverColdBoot && selectsColdBoot(scope, reference, binding))
        ? unselectedBootHolder(observed, binding, head) : undefined;
      const ownership = { reference, allocation, head, headOptions: selected, owner, physical: observed,
        ...(bootHolder === undefined ? {} : { bootHolder }) };
      const known = head.holder ?? (bootHolder === undefined ? undefined : { owner: bootHolder.owner, native: bootHolder.active.birth,
        endpoint: { device: bootHolder.socket.dev, inode: bootHolder.socket.ino } });
      // a terminal retry must preserve the candidate's exact authenticated request
      const pendingMode = (): boolean => terminal && unselectedModeCandidate(scope, binding, ownership)
        && (head.phase !== 'retiring' || selectCodexConductorRuntimeRetirement({ directory: owner, key: selected.key,
          scope: head.scope, head })?.nonce === nonce(ownership));
      // selected live and terminal records share the same authenticated owner, native birth, scope and endpoint
      if (known === undefined || head.scope.holderId !== reference.holderId || head.scope.evidenceSha256 !== reference.evidenceSha256
          || head.scope.selectionSha256 !== reference.selectionSha256 || head.scope.catalogSha256 !== observed.row.catalogSha256
          || head.scope.selectionSha256 !== observed.row.selectionSha256 || !isDeepStrictEqual(known.owner, reference.host)
          || !isDeepStrictEqual(observed.row.owner, reference.host) || !isDeepStrictEqual(known.native, reference.native)
          || known.endpoint.device !== reference.endpoint.device || known.endpoint.inode !== reference.endpoint.inode
          || reference.endpoint.path !== join(observed.native.path, 'controller.sock')
          || intent.selection.kind !== (head.scope.selection.method === 'thread/start' ? 'new' : 'resume')
          || intent.selection.kind === 'resume' && (head.scope.selection.method !== 'thread/resume' || intent.selection.threadId !== head.scope.selection.threadId)
          || scope.conversation !== undefined && scope.conversation !== head.selected?.threadId
            && !pendingMode() && !(recoverColdBoot && unselectedColdBoot(scope, ownership, binding))
          || scope.current() !== true) throw new Error(unavailable);
      return ownership;
    } catch (error) { selected.key.fill(0); throw error; }
  }

  // compare the installer namespace from its real tmux server rather than the container
  async function updateHost(): Promise<string | undefined> {
    const bridge = process.env.RAC_HOST_TMUX_DIR;
    // an in-process installer runs in the same namespace as the console
    if (bridge === undefined) return '/proc/self';
    const tmux = process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    const result = await run(tmux, ['-S', join(bridge, 'default'), 'display-message', '-p', '#{pid}'], undefined, 1000);
    const pid = result.stdout.trim();
    // failed observation or configuration drift cannot prove the installer's host view
    return result.code === 0 && /^[1-9]\d{0,9}$/u.test(pid) && process.env.RAC_HOST_TMUX_DIR === bridge
      && (process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux') === tmux ? join(hostProc, pid) : undefined;
  }

  // authenticate immutable executable sources once per exact descriptor, then check their stamps
  function updateImagesCurrent(binding: CodexConductorHostBootstrapBinding): boolean {
    const { program, helper } = binding.descriptor.containment;
    // only the configured protected program and its separate Code Mode helper are supported
    if (installation === undefined || helper === undefined || program.path !== installation.program || helper.path !== installation.helper
        || installation.programSha256 !== program.sha256 || installation.helperSha256 !== helper.sha256) return false;
    const images = [program, helper];
    const files = images.map(image => lstatSync(image.path, { bigint: true }));
    // a changed exact generation must not keep its earlier image proof
    if (updateSources?.descriptor === binding.descriptorSha256) return files.every((file, index) => same(file, updateSources!.files[index]!));
    const measured = images.map((image, index) => measureCodexConductorInstallationSource(image.path, (index === 0 ? 512 : 128) * 1024 ** 2));
    // the current named files must still match both the sealed identities and measured bytes
    if (!isDeepStrictEqual(images, measured) || !images.every((image, index) => same(files[index]!, lstatSync(image.path, { bigint: true })))) return false;
    updateSources = { descriptor: binding.descriptorSha256, files };
    return true;
  }

  // read only verified custody and backing locations, never an observer or mutation port
  async function inspectMutationScope(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope,
    target: { packages: readonly string[] } | { managed: CodexConductorManagedOmxFootprint }): Promise<CodexConductorUpdateScope> {
    let observed: Owned | undefined;
    try {
      // raw npm setup effects are outside the supported package-only footprint
      if ('packages' in target && !supportedCodexConductorUpdatePackages(target.packages)) return 'unknown';
      // incomplete startup, trial and disconnected authority must not grant an exception
      if (installation === undefined || services?.production?.placeId !== scope.placeId || scope.holder === undefined || scope.conversation === undefined
          || scope.current() !== true || trial !== undefined || retireTrialAgainst !== undefined) return 'unknown';
      const deadline = performance.now() + 2500;
      const installer = await updateHost();
      // require an authenticated comparison against the selected installer's host view
      if (installer === undefined || performance.now() >= deadline || !scope.current()) return 'unknown';
      observed = owned(scope, holder);
      const { binding } = descriptorOf(observed.allocation, instanceId);
      const { containment, roleLaunch } = binding.descriptor;
      const host = join(hostProc, String(holder.host.pid));
      // verify the currently selected live role and the exact installer's mount namespace
      const installerCurrent = () => readlinkSync(join(installer, 'ns/mnt')) === observed!.physical.child.hostLaunch.namespaces.mnt
        && isDeepStrictEqual(coordinates(statSync(join(installer, 'root'), { bigint: true })), observed!.physical.child.hostRoot);
      // compare the exact protected policy and its independently selected source images
      if (observed.head.phase !== 'effects-released' || roleLaunch === undefined
          || (roleLaunch.policy.scope.sandboxed !== false) !== (scope.sandboxed !== false)
          || !live(observed.physical, observed.head) || !installerCurrent() || !updateImagesCurrent(binding)) return 'unknown';
      // managed updates can touch a profile, so positive protected credential evidence is mandatory
      if ('managed' in target && containment.credentialDirectory?.path !== installation.credentialDirectory) return 'unknown';
      const files = [containment.program, containment.helper, containment.config, containment.requirements, containment.egress,
        containment.certificateAuthority, containment.modelCatalog, containment.sandboxTransition].flatMap(source => source === undefined ? [] : [{ ...source, directory: false }]);
      const directories = [observed.allocation.directory, containment.cwd, containment.homeSource, containment.tempSource,
        containment.credentialDirectory, ...('managed' in target ? [binding.descriptor.holderDirectory, binding.descriptor.permitDirectory] : [])]
        .flatMap(source => source === undefined ? [] : [{ ...source, directory: true }]);
      const interpreter = { path: installation.image.canonicalPath, device: installation.image.device, inode: installation.image.inode, directory: false };
      const sources = [...files, ...directories, interpreter];
      const named = 'managed' in target ? inspectCodexConductorManagedOmxHostSources(host, target.managed, sources)
        : inspectCodexConductorHostSources(host, target.packages, sources);
      const native = inspectCodexConductorNativeMounts(join(hostProc, String(holder.native.pid)), observed.head.holder!.mountsSha256);
      const current = inspect(observed.headOptions);
      // require current ready custody after reads without freezing native turns or questions
      if (named === undefined || native === undefined || performance.now() >= deadline || !scope.current()
          || current.phase !== 'effects-released' || current.selected?.threadId !== scope.conversation
          || !isDeepStrictEqual(current.holder, observed.head.holder) || !installerCurrent()
          || !live(observed.physical, current) || !updateImagesCurrent(binding)) return 'unknown';
      return compareCodexConductorMountScope(named.affected, [...named.protectedSources, ...native]);
    } catch { return 'unknown'; }
    finally { observed?.headOptions.key.fill(0); }
  }

  // keep a signed distinction between pristine and previously controlled terminal origins
  function terminalNonce(owner: Owned, boot = false, idle?: CodexConductorRetirementIdle, heldRevision?: number): string {
    const purpose = heldRevision !== undefined ? 'terminal-held' : idle !== undefined ? 'terminal-idle' : boot ? 'terminal-unselected' : 'terminal';
    return createHmac('sha256', owner.headOptions.key).update(`rac-conductor/provider/${purpose}/v1\0`)
      .update(JSON.stringify([owner.allocation.id, owner.reference.holderId, owner.reference.host, owner.reference.native,
        owner.reference.descriptorSha256, ...(idle === undefined ? [] : [idle.headRevision, idle.frontier]),
        ...(heldRevision === undefined ? [] : [heldRevision])])).digest('hex');
  }

  // distinguish a pristine terminal handoff even after another console takes over its polling
  function isBootTerminal(owner: Owned): boolean {
    return owner.head.phase === 'retiring' && owner.head.terminal?.nonce === terminalNonce(owner, true);
  }

  // derive the deterministic exact marker without persisting a bearer secret
  function nonce(owner: Owned, idle = owner.head.terminal?.idle, heldRevision?: number): string {
    return terminalNonce(owner, owner.bootHolder !== undefined || isBootTerminal(owner), idle, heldRevision);
  }

  // bind the exact prepared terminal cut to the structured retry selector
  function retirementSelector(owner: Owned, idle = owner.head.terminal?.idle, heldRevision?: number): CodexConductorRetirement | undefined {
    const holder = owner.reference;
    return codexConductorRetirement({ schema: 'rac-codex-conductor-retirement/v1', agentId: holder.agentId, placeId: holder.placeId,
      attemptId: holder.attemptId, holderId: holder.holderId, generation: holder.generation, descriptorSha256: holder.descriptorSha256,
      receiptSha256: createHash('sha256').update(nonce(owner, idle, heldRevision)).digest('hex'),
      ...(idle === undefined ? {} : { idle }), ...(heldRevision === undefined ? {} : { heldRevision }) }, holder);
  }

  // distinguish a saved console selector from a signed terminal request
  function unpublishedIdleRetirement(owner: Owned, proof: CodexConductorRetirement): boolean {
    const { head } = owner;
    const idle = proof.idle;
    return idle !== undefined && head.phase === 'effects-released' && head.terminal === undefined
      && idle.headRevision <= head.revision && isDeepStrictEqual(retirementSelector(owner, idle), proof);
  }

  // observe the idle cut from the original sealed host
  function nativeIdle(owner: Owned): CodexConductorRetirementIdle | undefined {
    return readCodexConductorRuntimeIdle({ directory: owner.owner, key: owner.headOptions.key, scope: owner.head.scope, head: owner.head });
  }

  // require the exact current writer or positive proc evidence that the prior writer exited
  function terminalCurrent(owner: Pick<Owned, 'head' | 'physical' | 'bootHolder'>): boolean {
    const kernel = parent();
    const { rac: previous, terminal } = owner.head;
    // include a prior terminal requester without transferring the productive lease
    return [previous, terminal?.rac ?? previous].every(source =>
      isDeepStrictEqual(source, rac) || task(hostProc, kernel, source) === 'dead')
      && (owner.bootHolder !== undefined && codexConductorPristineResumeHead(owner.head) || live(owner.physical, owner.head) || held(owner.physical, owner.head));
  }

  // an explicit held request must still own the proved cut or its exact signed terminal
  function heldStopCurrent(owner: Owned, revision: number): boolean {
    const { head } = owner;
    return held(owner.physical, head) && (head.phase === 'effects-released' && head.terminal === undefined && head.revision === revision
      || head.phase === 'retiring' && head.revision > revision && head.terminal?.idle === undefined
        && head.terminal?.nonce === nonce(owner, undefined, revision));
  }

  // a selected predecessor may keep its charge through read-only qualification of another place
  function cutoverPredecessor(predecessor: ConductorCutoverPredecessor, place: Place): boolean {
    const inventory = pool.allocations();
    // neither an unknown reservation nor a same-place selector can justify a move
    if (!inventory.ok || predecessor.placeId === place.id) return false;
    const pending = inventory.value.filter(row => !row.retired);
    const prior = pending[0];
    // exact signed inventory must identify one bound departing owner
    if (pending.length !== 1 || prior === undefined || prior.unbound === true
        || prior.allocation.request.ownerAgentId !== predecessor.agentId) return false;
    const { binding, owner } = descriptorOf(prior.allocation, instanceId);
    const source = headOptions(prior.allocation, binding);
    try {
      const head = inspect(source);
      const observed = physical(prior.allocation, binding);
      // preflight cannot treat an incomplete startup or an unknown writer as an incumbent
      return head.scope.placeId === predecessor.placeId && head.activeAnchor !== null
        && (settledTerminal({ physical: observed, head, owner, headOptions: source }) || terminalCurrent({ head, physical: observed }));
    } finally { source.key.fill(0); }
  }

  // recheck terminal evidence with the same proof used to authorize release
  function chargeRetired(original: Owned, observed: Owned, reason: ChargeRetirement): boolean {
    // ordinary retirement continues to accept the exact terminal owner
    if (reason === 'terminal') return isDeepStrictEqual(observed.head.holder, original.head.holder)
      && isDeepStrictEqual(observed.head.scope, original.head.scope) && settledTerminal(observed);
    // close accounting and cold custody retain their exact authenticated head
    if (!isDeepStrictEqual(observed.head, original.head)) return false;
    // close accounting never grants a cold predecessor
    if (reason === 'closed-holder') return settledTerminal(observed);
    // idle recovery must keep the authenticated cold proof at the accounting boundary
    if (typeof reason === 'object' && 'coldRetirementSha256' in reason) {
      return coldRetirement(observed.physical, observed.head, {
        directory: observed.owner, key: observed.headOptions.key, scope: observed.headOptions.scope
      }) === reason.coldRetirementSha256;
    }
    return reason === 'interrupted-cold-boot' ? settledInterruptedColdBoot(observed)
      : rebooted(observed.physical, observed.head) === reason.previousBoot;
  }

  // track exactly one terminal proof object only for the duration of the pool transaction
  function releaseCharge(owner: Owned, reason: ChargeRetirement = 'terminal'): boolean {
    const proof = Object.freeze({});
    retirementProofs.set(proof, { owner, reason });
    try {
      const result = pool.retire(owner.allocation, proof);
      // an already released charge counts only if the independently observed physical terminal evidence persists
      if (result.ok) return true;
      const prior = pool.lookup({ ownerAgentId: owner.reference.agentId, generation: owner.reference.generation });
      // re-read the already retired storage rather than reusing the pretransaction physical record
      if (!prior.ok || prior.value?.retired !== true || !isDeepStrictEqual(prior.value.allocation, owner.allocation)) return false;
      const { binding } = descriptorOf(owner.allocation, instanceId);
      const observed = physical(owner.allocation, binding);
      const exact = inspect(owner.headOptions);
      // an idempotent retry still belongs to the same signed head
      return isDeepStrictEqual(exact, owner.head) && chargeRetired(owner, { ...owner, physical: observed, head: exact }, reason);
    } finally { retirementProofs.delete(proof); }
  }

  // retire only this allocation; later attempts can reuse its positive no-effect proof
  function releaseStartupCharge(scope: CodexConductorProviderScope, intent: CodexConductorStartupIntent): boolean {
    const found = pool.lookup({ ownerAgentId: scope.agentId, generation: intent.attemptId });
    if (!found.ok || found.value === undefined || found.value.unbound === true) return false;
    const { allocation, retired } = found.value;
    const current = () => unreleasedStartup(allocation, scope, intent);
    if (!current()) return false;
    if (retired) return true;
    const proof = Object.freeze({});
    startupRefusals.set(proof, { allocation, current });
    try { return pool.retire(allocation, proof).ok; }
    finally { startupRefusals.delete(proof); }
  }

  // prove this fresh attempt never reached physical bootstrap before reducing its peak charge
  function releaseAbandonedReservation(scope: CodexConductorProviderScope, intent: CodexConductorStartupIntent,
    allocation: CodexConductorPrivateUnboundAllocation): boolean {
    const writer = allocation.writer;
    // legacy allocations have no persistent prior writer and need separate offline proof
    if (writer === undefined || scope.holder !== undefined || intent.binding !== undefined
        || allocation.request.ownerAgentId !== scope.agentId || allocation.request.generation !== intent.attemptId) return false;
    const current = (): boolean => {
      try {
        const kernel = parent();
        // the actual host proc must prove this exact creator dead before touching its reservation
        if (!kernel.completeProc || task(hostProc, kernel, writer) !== 'dead' || authority(scope) === undefined
            || !isDeepStrictEqual(privateDirectory(allocation.directory.path, directory), allocation.directory)) return false;
        // an unexpected host or native publication keeps the charge even if its creator exited
        for (const name of ['bootstrap', 'admission', 'native']) {
          const path = join(allocation.directory.path, name);
          // a partially constructed layout need not have reached this empty directory
          if (absent(path)) continue;
          const pinned = privateDirectory(path, allocation.directory);
          const entries = opendirSync(path, { bufferSize: 1 });
          try {
            // only a still-pinned empty startup directory can be abandoned here
            if (entries.readSync() !== null || !isDeepStrictEqual(privateDirectory(path, allocation.directory), pinned)) return false;
          } finally { entries.closeSync(); }
        }
        return scope.current() === true && task(hostProc, parent(), writer) === 'dead';
      } catch { return false; }
    };
    // mint one process-local observation for the storage transaction only
    if (!current()) return false;
    const proof = Object.freeze({});
    abandonedReservations.set(proof, { allocation, current });
    try { return pool.recoverUnbound(allocation, proof).ok; }
    finally { abandonedReservations.delete(proof); }
  }

  // share the exact cold journal checks before requesting retirement and after terminal proof
  async function coldJournals(source: Pick<Owned, 'allocation' | 'owner' | 'head' | 'headOptions'>,
    binding: CodexConductorHostBootstrapBinding, threadId: string, current: () => boolean) {
    const { allocation, owner, head, headOptions: selected } = source;
    const active = head.activeAnchor;
    // unconfirmed activation or unsettled native or sidecar writes cannot seed a successor
    if (head.selected?.threadId !== threadId || active === null || head.holder === null
        || head.sidecarGrants.length !== 0 || head.grants.some(grant => grant.refresh === null || grant.status !== 'spent')) return undefined;
    const sources = privateDirectory(join(allocation.directory.path, 'compaction'), allocation.directory);
    const journal = privateDirectory(join(allocation.directory.path, 'intents'), allocation.directory);
    const receipt = { directory: owner, key: selected.key, scope: selected.scope };
    const committed = isDeepStrictEqual(head.lease, active.lease) && isDeepStrictEqual(head.rac, active.rac);
    // a signed observer draft proves only empty intents; the former active slot still owns the cold baseline
    const activation = committed ? readCodexConductorRuntimeActivation({ ...receipt, rac: active.rac, holder: head.holder,
      lease: active.lease, headRevision: head.revision, slot: active.slot })
      : readCodexConductorRuntimeAbandonedObserver({ ...receipt, head, intents: journal });
    const boundary = readCodexConductorRuntimeCompactionBoundary({ ...receipt, directory: sources, threadId });
    // require the signed activation and its exact persisted context boundary
    if (activation === undefined || boundary === undefined
        || activation.compactionBaselineDigest !== boundary.digest
        || (activation.originSelectionReceiptSha256 ?? activation.selectionReceiptSha256) !== head.selected.receiptSha256
        || !verifyCodexConductorRuntimeNativeSnapshot(activation.nativeSnapshot, { binding, scope: head.scope, threadId })) return undefined;
    // only the committed owner can have settled rows after the activation revision
    if (committed) {
      const intents = new CodexConductorIntentIndex({ directory: journal,
        freshDirectory: () => false, verifyEpoch: () => false, verifyResolution: () => undefined });
      const effects = await intents.inspect();
      // settled intent revisions may advance without changing the admitted owner epoch
      if (effects?.epoch == null || effects.unresolved || effects.revision < activation.intentRevision
          || createHash('sha256').update(JSON.stringify(effects.epoch)).digest('base64url') !== activation.intentEpochDigest) return undefined;
    }
    if (!current()) return undefined;
    const answerKey = generationKey(master, instanceId, allocation, 'operator');
    try {
      const { instanceId: _instance, ...answerScope } = binding.descriptor.scope;
      const answers = new CodexConductorAcceptedAnswers(privateDirectory(join(allocation.directory.path, 'answers'), allocation.directory),
        answerKey, { ...answerScope, native: head.holder.native });
      try {
        // a discarded observer must not be used to carry any question decision into a cold copy
        const cut = answers.reconcileCut(active.lease.epoch, Number.MAX_SAFE_INTEGER, current);
        if (cut?.unsettled !== 0 || !committed && cut.decisions !== 0) return undefined;
      } finally { answers.close(); }
    } finally { answerKey.fill(0); }
    return { active, activation, boundary, sources };
  }

  // reconcile the old committed journals before discharging a rebooted owner's pool charge
  async function releaseRebooted(source: Owned, threadId: string, scope: CodexConductorProviderScope): Promise<boolean> {
    const boot = rebooted(source.physical, source.head);
    // leave same-boot loss on the ordinary recovery path
    if (boot === undefined) return false;
    const { binding } = descriptorOf(source.allocation, instanceId, scopedPlace(scope));
    // check the authenticated head again after reading the retained journals
    const current = (): boolean => scope.current() === true && isDeepStrictEqual(inspect(source.headOptions), source.head)
      && rebooted(physical(source.allocation, binding), source.head) === boot;
    return await coldJournals(source, binding, threadId, current) !== undefined && current() && releaseCharge(source, { previousBoot: boot });
  }

  // preserve existing lineage receipts and bind rebooted sources to a distinct kernel proof
  function coldRetirement(physical: Physical, head: CodexConductorAdmissionSnapshot,
    receipt: CodexConductorRuntimeReceiptOptions): string | undefined {
    const priorBoot = rebooted(physical, head);
    // record the old boot so the source can be checked again on any later boot
    if (priorBoot !== undefined) return createHash('sha256').update(JSON.stringify([
      'rac-codex-conductor-reboot/v1', head.scope, head.holder, head.revision, priorBoot, physical.launch.supervisor, physical.row.prepared.monitor
    ])).digest('hex');
    const requested = requestedRetirement(physical, head, receipt);
    // retain the original digest for a host-confirmed retirement, including across later boots
    if (requested === undefined || !ended(physical, head)) return undefined;
    return createHash('sha256').update(JSON.stringify([head.scope, head.holder, head.revision, requested.terminal, requested.monitorExit])).digest('hex');
  }

  // collect only independently verified terminal generations of the same thread
  async function coldLineage(scope: CodexConductorProviderScope, threadId: string,
    { include, omit }: { include?: CodexConductorPrivateAllocation; omit?: string } = {}): Promise<ColdSource[] | undefined> {
    const place = scopedPlace(scope);
    const inventory = pool.allocations();
    if (!inventory.ok || !validCodexConductorThread(threadId)) return undefined;
    const candidates: ColdSource[] = [];
    // every matching retired generation participates in the lineage rather than a timestamp election
    for (const { allocation, retired, unbound } of inventory.value) {
      // the exact terminal candidate may be checked before discharging its pool charge
      if (allocation.id === omit || allocation.request.ownerAgentId !== scope.agentId
          || unbound === true || !retired && !isDeepStrictEqual(allocation, include)) continue;
      const { binding, owner } = descriptorOf(allocation, instanceId);
      if (binding.descriptor.scope.placeId !== place.id) continue;
      descriptorOf(allocation, instanceId, place);
      const selected = headOptions(allocation, binding);
      try {
        const head = inspect(selected);
        if (head.selected?.threadId !== threadId) continue;
        const receipt = { directory: owner, key: selected.key, scope: selected.scope };
        const retirementSha256 = coldRetirement(physical(allocation, binding), head, receipt);
        // only positive physical retirement can mint a source
        if (retirementSha256 === undefined) return undefined;
        const current = (): boolean => {
          let reopened: CodexConductorAdmissionHostOptions | undefined;
          try {
            // physical and durable old ownership must remain frozen across the copy and cold application
            if (scope.current() !== true || !isDeepStrictEqual(descriptorOf(allocation, instanceId, place).binding, binding)) return false;
            reopened = headOptions(allocation, binding);
            const actual = inspect(reopened);
            return isDeepStrictEqual(actual, head)
              && coldRetirement(physical(allocation, binding), actual, { ...receipt, key: reopened.key }) === retirementSha256;
          } catch { return false; }
          finally { reopened?.key.fill(0); }
        };
        const journals = await coldJournals({ allocation, owner, head, headOptions: selected }, binding, threadId, current);
        // an unavailable journal keeps the exact predecessor fenced
        if (journals === undefined) return undefined;
        const { active, activation, boundary, sources } = journals;
        const prior = Object.freeze({ allocationId: allocation.id, holderId: head.scope.holderId, generation: head.scope.generation,
          epoch: active.lease.epoch, descriptorSha256: binding.descriptorSha256,
          activationSha256: createHash('sha256').update(JSON.stringify(activation)).digest('hex'),
          retirementSha256 });
        // a signed resume descriptor without its predecessor cannot anchor a lineage
        const choice = binding.descriptor.selection;
        const predecessor = choice.kind === 'start' ? null : choice.handoff?.predecessor;
        if (predecessor === undefined) return undefined;
        candidates.push(Object.freeze({ binding, directory: allocation.directory, prior, predecessor, document: boundary.document, activation,
          roots: Object.freeze({ home: binding.descriptor.containment.homeSource, compaction: sources }), current }));
      } finally { selected.key.fill(0); }
    }
    return candidates;
  }

  // resolve only one complete signed lineage of physically retired holders for this thread
  async function coldPredecessor(scope: CodexConductorProviderScope, threadId: string,
    candidate?: CodexConductorPrivateAllocation): Promise<ColdSource | undefined> {
    const candidates = await coldLineage(scope, threadId, { include: candidate });
    const latest = candidates === undefined ? undefined : selectCodexConductorRetiredTip(candidates);
    return latest?.current() === true ? latest : undefined;
  }

  // verify the held tip completes the retired lineage before asking it to stop
  async function heldColdSource(source: Owned, binding: CodexConductorHostBootstrapBinding, scope: CodexConductorProviderScope,
    threadId: string, current: () => boolean) {
    const candidates = await coldLineage({ ...scope, current }, threadId, { omit: source.allocation.id });
    // a clean start owns an empty lineage and a resume must extend its unique tip
    if (candidates === undefined || !current()) return undefined;
    const { selection, containment } = binding.descriptor;
    const tip = selectCodexConductorRetiredTip(candidates);
    // an absent or invalid retired chain cannot stand in for a signed predecessor
    if (selection.kind === 'start' ? candidates.length !== 0 : tip === undefined || !tip.current()
        || !isDeepStrictEqual(selection.handoff?.predecessor, tip.prior)) return undefined;
    const journals = await coldJournals(source, binding, threadId, current);
    // use the same private rollout selection and header checks as cold staging
    if (journals === undefined || !await verifyCodexConductorColdRollout({ threadId, cwd: scope.cwd,
      source: { home: containment.homeSource, compaction: journals.sources }, current })) return undefined;
    return current() ? journals : undefined;
  }

  // legacy requested labels can race a natural exit, which cannot yield the monitor kill result
  function heldRetirementAcknowledged(owner: Owned) {
    const { physical, head, headOptions, owner: directory } = owner;
    const acknowledged = requestedRetirement(physical, head, { directory, key: headOptions.key, scope: headOptions.scope });
    return acknowledged?.monitorExit.code === null && acknowledged.monitorExit.signal === 'SIGKILL';
  }

  // discharge a restart checkpoint only when this exact owner can seed the retained conversation
  async function releaseColdRestart(source: Owned, proof: CodexConductorRetirement, scope: CodexConductorProviderScope): Promise<boolean> {
    const { head, physical: original, owner, headOptions } = source;
    const threadId = head.selected?.threadId;
    // only a qualified restart marker can release cold custody
    if (proof.idle === undefined && proof.heldRevision === undefined || !validCodexConductorThread(threadId)) return false;
    const priorBoot = unpublishedIdleRetirement(source, proof) ? rebooted(original, head) : undefined;
    const terminal = head.terminal;
    // both explicit held restart and same-boot idle restart require the host's acknowledgement
    if (priorBoot === undefined && (terminal === undefined || terminal.nonce !== nonce(source, proof.idle, proof.heldRevision)
        || !isDeepStrictEqual(retirementSelector(source, proof.idle, proof.heldRevision), proof)
        || !isDeepStrictEqual(terminal.idle, proof.idle) || !ended(original, head)
        || requestedRetirement(original, head, { directory: owner, key: headOptions.key, scope: headOptions.scope })?.terminal.nonce !== terminal.nonce)) return false;
    // a requested label without the actual monitor kill outcome cannot advance held custody
    if (proof.heldRevision !== undefined && !heldRetirementAcknowledged(source)) return false;
    const retained = await coldPredecessor(scope, threadId, source.allocation);
    // the same rollout must remain readable after the old native process has stopped
    if (retained === undefined || proof.heldRevision !== undefined && !await verifyCodexConductorColdRollout({
      source: retained.roots, cwd: scope.cwd, threadId, current: retained.current })) return false;
    // preserve the checkpoint unless the exact source is still the eligible cold lineage tip
    return retained?.prior.allocationId === source.allocation.id && retained.current() && isDeepStrictEqual(inspect(headOptions), head)
      && scope.current() && releaseCharge(source, { coldRetirementSha256: retained.prior.retirementSha256 });
  }

  // retire an interrupted boot and preserve its original cold history
  async function retireInterruptedColdBoot(source: Owned, scope: CodexConductorProviderScope,
    binding: CodexConductorHostBootstrapBinding): Promise<boolean> {
    const { allocation, head, headOptions, reference } = source;
    const { selection } = binding.descriptor;
    // only a sealed cold resume can carry a predecessor
    if (selection.kind !== 'resume' || selection.handoff === undefined) return false;
    const { handoff, threadId } = selection;
    const prior = await coldPredecessor(scope, threadId);
    // the failed boot cannot replace or redirect its predecessor
    if (prior === undefined || !isDeepStrictEqual(handoff.predecessor, prior.prior)) return false;
    const current = (candidate: Owned): boolean => {
      // repeat the physical and journal checks under the terminal fence
      if (!prior.current() || !isDeepStrictEqual(descriptorOf(allocation, instanceId, scopedPlace(scope)).binding, binding)
          || !unselectedColdBoot(scope, candidate, binding)) return false;
      const intents = privateDirectory(join(allocation.directory.path, 'intents'), allocation.directory);
      const compaction = privateDirectory(join(allocation.directory.path, 'compaction'), allocation.directory);
      const initialized = { version: 1, revision: 0, head: null, retiredEpochs: [], records: [] };
      // require the copied boundary and an empty intent index
      if (!isDeepStrictEqual(read(intents, 'intents.json').value, initialized)
          || readCodexConductorRuntimeCompactionBoundary({ directory: compaction, key: headOptions.key, scope: head.scope, threadId })?.digest
            !== handoff.journal.sha256) return false;
      const answers = privateDirectory(join(allocation.directory.path, 'answers'), allocation.directory);
      const entries = opendirSync(answers.path, { bufferSize: 1 });
      try {
        // an unselected boot has no decisions to transfer
        return entries.readSync() === null && isDeepStrictEqual(privateDirectory(answers.path, allocation.directory), answers)
          && scope.current() === true;
      } finally { entries.closeSync(); }
    };
    // only an acknowledged terminal request can release this boot
    if (settledInterruptedColdBoot(source)) return current(source) && releaseCharge(source, 'interrupted-cold-boot');
    const kernel = parent();
    // an incomplete proc view or surviving original console cannot authorize retirement
    if (!kernel.completeProc || task(hostProc, kernel, head.rac) !== 'dead') return false;
    const marker = nonce(source);
    const boot = source.bootHolder;
    // the pristine owner uses terminal authority without a controller lease
    const requested = boot === undefined
      ? requestCodexConductorAdmissionRetirement(headOptions, head, marker, exact => {
        // recheck the original first lease under its signed head lock
        const candidate = { ...source, head: exact, physical: physical(allocation, binding) };
        return terminalCurrent(candidate) && current(candidate);
      })
      : requestCodexConductorUnselectedRetirement(headOptions, head, boot, marker, exact => {
        // the staged endpoint and native birth must still be physically exact
        const observed = physical(allocation, binding);
        const bootHolder = unselectedBootHolder(observed, binding, exact);
        const candidate = { ...source, head: exact, physical: observed, bootHolder };
        return isDeepStrictEqual(bootHolder, boot) && terminalCurrent(candidate) && current(candidate);
      });
    // no receipt can substitute for an unissued or refused request
    if (!requested) return false;
    const deadline = performance.now() + 5000;
    // allow the surviving host to settle its own exact terminal request
    while (performance.now() < deadline && scope.current() === true) {
      await new Promise<void>(resolve => setTimeout(resolve, 40));
      try {
        const candidate = owned(scope, reference, true, true);
        try {
          // a natural native exit cannot acknowledge this retirement
          if (candidate.physical.row.phase === 'retired' && candidate.physical.row.reason !== 'requested') return false;
          // wait for the exact receipt and final supervisor exit
          if (settledInterruptedColdBoot(candidate) && current(candidate)) return releaseCharge(candidate, 'interrupted-cold-boot');
        } finally { candidate.headOptions.key.fill(0); }
      } catch { /* the holder and supervisor can finish at different times */ }
    }
    return false;
  }

  // follow only this sealed role's exact cold chain, without inferring Watch retirement from Main retirement
  function retiredWatch(scope: CodexConductorProviderScope, handoff: CodexConductorColdHandoff, attempt: CodexCommandWatchAttempt,
    current: () => boolean, command?: string): CodexConductorRetiredWatch | undefined {
    const seen = new Set<string>();
    let prior: CodexConductorColdHandoff['predecessor'] | undefined = handoff.predecessor;
    try {
      const place = scopedPlace(scope);
      // bound lineage traversal even if retired storage has been externally corrupted
      while (prior !== undefined && seen.size < 32 && current()) {
        if (seen.has(prior.allocationId)) return undefined;
        seen.add(prior.allocationId);
        const result = pool.lookup({ ownerAgentId: scope.agentId, generation: prior.generation });
        const lookup = result.ok ? result.value : undefined;
        // an abandoned unbound reservation never owned command watch custody
        if (lookup?.retired !== true || lookup.unbound === true || lookup.allocation.id !== prior.allocationId) return undefined;
        const allocation = lookup.allocation;
        const { binding, owner } = descriptorOf(allocation, instanceId, place);
        if (binding.descriptorSha256 !== prior.descriptorSha256 || binding.descriptor.scope.holderId !== prior.holderId) return undefined;
        const old = headOptions(allocation, binding);
        try {
          const head = inspect(old);
          const active = head.activeAnchor;
          const physicalOwner = physical(allocation, binding);
          const signed = { directory: owner, key: old.key, scope: old.scope };
          // authenticate these exact terminal coordinates before traversing or disclosing any old data
          if (head.holder === null || active === null
              || active.lease.epoch !== prior.epoch || head.selected?.threadId !== handoff.threadId
              || coldRetirement(physicalOwner, head, signed) !== prior.retirementSha256) return undefined;
          const activation = readCodexConductorRuntimeActivation({ ...signed, rac: active.rac, holder: head.holder,
            lease: active.lease, headRevision: head.revision, slot: active.slot });
          if (activation === undefined || createHash('sha256').update(JSON.stringify(activation)).digest('hex') !== prior.activationSha256) return undefined;
          if (attempt.binding.ownerBirth === prior.generation) {
            const { retirementSha256 } = prior;
            // authenticate the fixed private Watch rows under the retired owner's own key, not the successor's policy
            const stillRetired = (): boolean => current() && isDeepStrictEqual(inspect(old), head)
              && coldRetirement(physical(allocation, binding), head, signed) === retirementSha256;
            return readCodexConductorRetiredWatch({ sidecars: privateDirectory(join(allocation.directory.path, 'sidecars'), allocation.directory),
              key: old.key, owner: { ownerAgentId: old.scope.ownerAgentId, ownerBirth: old.scope.generation, placeId: old.scope.placeId,
                cwd: placeHostRoot(place), policyGeneration: old.scope.policySha256 }, attempt, command, current: stillRetired });
          }
          const selection = binding.descriptor.selection;
          prior = selection.kind === 'resume' ? selection.handoff?.predecessor : undefined;
        } finally { old.key.fill(0); }
      }
    } catch { /* unavailable, malformed or contended evidence is never inferred */ }
    return undefined;
  }

  // establish only the physical installed source facts; this is not the missing end-to-end qualification
  async function observeInstallation(): Promise<ObservedInstallation | undefined> {
    if (installation === undefined) return undefined;
    const { image, writeRoots, potentialWriteRoots, environment } = installation;
    // a role-controlled source or a pool that overlaps an actual role write root is not admissible
    const paths = [installation.program, installation.helper, installation.credentialDirectory, directory.path];
    if (writeRoots.length === 0 || paths.some(path => [...writeRoots, ...potentialWriteRoots].some(root => overlaps(path, root)))) return undefined;
    parent();
    const verified = await verifyCodexConductorHostNode(image.canonicalPath, writeRoots, { environment, potentialWriteRoots, expectedImage: {
      canonicalPath: image.canonicalPath, nodeSha256: image.nodeSha256, nodeVersion: image.nodeVersion, device: image.device, inode: image.inode,
    } });
    parent();
    if (verified.fingerprint !== image.fingerprint) return undefined;
    const program = measureCodexConductorInstallationSource(installation.program, 512 * 1024 ** 2);
    const helper = measureCodexConductorInstallationSource(installation.helper, 128 * 1024 ** 2);
    // a renamed copy of the main program does not prove the separate Code Mode helper
    if (program.sha256 === helper.sha256 || installation.programSha256 !== undefined && program.sha256 !== installation.programSha256
        || installation.helperSha256 !== undefined && helper.sha256 !== installation.helperSha256) return undefined;
    return { image, sources: { program, helper, credentialDirectory: privateDirectory(installation.credentialDirectory) } };
  }

  // authenticate the actual product package and current policy before allowing a cutover or allocating a role
  async function qualification(input?: Readonly<{ scope: CodexConductorProviderScope; place: Place; model: ModelSetting }>,
    predecessor?: ConductorCutoverPredecessor,
    reconnect?: Readonly<{ allocation: CodexConductorPrivateAllocation; current(): boolean }>,
    previousSandboxed?: boolean): Promise<QualifiedInstallation | undefined> {
    const production = services?.production;
    if (trial !== undefined || production === undefined || !(services?.gateway instanceof IntegrationGateway)) return undefined;
    const place = options.place(production.placeId);
    if (place === undefined || place.id !== production.placeId || input !== undefined
        && (!isDeepStrictEqual(input.place, place) || input.scope.placeId !== place.id || authority(input.scope) === undefined)) return undefined;
    // a configuration mismatch cannot start a metadata owner or modify the production pool
    const configured = production.configuredSelection();
    if (configured === undefined || production.plan(configured) === undefined) return undefined;
    const catalog = production.catalog();
    if (catalog.length === 0) return undefined;
    const catalogSha256 = codexConductorCatalogFingerprint(catalog);
    const installed = await observeInstallation();
    if (installed === undefined) return undefined;
    const target = { image: installed.image, ...installed.sources, placeId: place.id, projectId: place.projectId, cwd: placeHostRoot(place), catalogSha256 };
    // an installation lookup cannot carry changed settings or authority into a new observation
    if (!isDeepStrictEqual(configured, production.configuredSelection()) || input !== undefined && authority(input.scope) === undefined) return undefined;
    const selection = await production.observeFoundation(target);
    parent();
    if (selection === undefined) return undefined;
    const { model, foundation } = selection;
    const facts = readCodexConductorTargetFoundation(foundation, { ...target, model });
    if (facts === undefined) return undefined;
    const toolMode = codexConductorToolMode(facts.modelToolMode);
    const current = production.plan(model, toolMode);
    // compare the same current configuration compiled under both modes, not arbitrary old and new hashes
    const previousModeLaunch = previousSandboxed === undefined ? undefined : production.plan(model, toolMode, previousSandboxed)?.compiled;
    // revalidate the actual place, requested model and policy after the host observation
    if (current === undefined || !isDeepStrictEqual(configured, current.configuredModel)
        || current.compiled.source === undefined
        || previousSandboxed !== undefined && previousModeLaunch === undefined
        || (current.compiled.source.policy.scope.sandboxed !== false) !== (production.sandboxed?.() !== false)
        || input !== undefined && (input.scope.sandboxed !== false) !== (production.sandboxed?.() !== false)
        || !isDeepStrictEqual(options.place(place.id), place)
        || codexConductorCatalogFingerprint(production.catalog()) !== catalogSha256
        || !codexConductorFoundationMatchesLaunch(foundation, current)
        || !isDeepStrictEqual(codexConductorExactModelSelection(configured, facts.models), model)
        || input !== undefined && (authority(input.scope) === undefined || !isDeepStrictEqual(
          codexConductorExactModelSelection(input.model, facts.models), model))) return undefined;
    let inventory = pool.inspect();
    // never infer fresh storage from an invalid header or an unresolved signed inventory
    if (!inventory.ok && inventory.reason !== 'busy' && absent(join(directory.path, '.pool.json'))) {
      initializingFoundation = foundation;
      try { inventory = pool.initialize(); }
      finally { initializingFoundation = undefined; }
    }
    // only metadata preflight may coexist with the exact reconnect incumbent
    if (!inventory.ok || inventory.value.overCapacity || reconnect?.current() === false) return undefined;
    if (inventory.value.allocations !== inventory.value.retired) {
      if (reconnect === undefined) {
        if (input !== undefined || predecessor === undefined || !cutoverPredecessor(predecessor, place)) return undefined;
      } else {
        const found = pool.allocations();
        const pending = found.ok ? found.value.filter(row => !row.retired) : [];
        // a different or unbound reservation is never an incumbent qualification witness
        if (pending.length !== 1 || pending[0]?.unbound === true
            || !isDeepStrictEqual(pending[0]?.allocation, reconnect.allocation) || !reconnect.current()) return undefined;
      }
    }
    return { ...installed, models: facts.models, foundation, catalogSha256, policy: facts.policy, modelProvider: 'openai',
      toolMode, effectivePolicySha256: facts.effectivePolicySha256, productionLaunch: current.compiled, previousModeLaunch,
      ...(facts.sandboxTransition === true ? { sandboxTransition: true as const } : {}),
      developerInstructions: toolMode === 'code-mode-only' ? codeModeRoleInstructions : codexConductorRoleInstructions };
  }

  // authorize a bounded trial from sealed metadata rather than product readiness
  async function qualifyTrial(input: CodexConductorProviderStart): Promise<QualifiedInstallation | undefined> {
    if (trial === undefined || authority(input.scope) === undefined) return undefined;
    const place = scopedPlace(input.scope);
    const installed = await observeInstallation();
    // keep the observed package, actual place and selected account/model scope aligned
    if (installed === undefined || authority(input.scope) === undefined) return undefined;
    const facts = readCodexConductorTargetFoundation(trial.foundation, { image: installed.image, ...installed.sources,
      placeId: place.id, projectId: place.projectId, cwd: placeHostRoot(place), model: input.model, catalogSha256: trial.catalogSha256 });
    if (facts === undefined) return undefined;
    const toolMode = codexConductorToolMode(facts.modelToolMode);
    // the constructor selected the exact signed inventory; start only revalidates it
    const usage = pool.inspect();
    if (!usage.ok || usage.value.overCapacity || usage.value.allocations !== usage.value.retired) return undefined;
    return { ...installed, models: facts.models, foundation: trial.foundation, catalogSha256: trial.catalogSha256, policy: facts.policy, modelProvider: 'openai',
      toolMode, effectivePolicySha256: facts.effectivePolicySha256,
      developerInstructions: toolMode === 'code-mode-only' ? codeModeRoleInstructions : codexConductorRoleInstructions };
  }

  // stage the exact sealed bootstrap only after actual source and owner qualification has been established
  async function stage(input: CodexConductorProviderStart, qualified: QualifiedInstallation, model: ModelSetting,
    cold?: ColdSource): Promise<(Staged & { plan: CodexConductorParentLaunch }) | undefined> {
    const place = scopedPlace(input.scope);
    const intent = codexConductorStartupIntent(input.scope.intent);
    const owner = authority(input.scope);
    // a cold restore never defaults to the ordinary new conversation route
    if (intent === undefined || intent.binding !== undefined || (intent.selection.kind === 'resume') !== (cold !== undefined)
        || services === undefined || owner === undefined || !isDeepStrictEqual(input.place, place) || overlaps(directory.path, placeHostRoot(place))) return undefined;
    const approvedCatalog = [...services.gateway.codexConductorCatalog(owner.principal)];
    const catalogSha256 = codexConductorCatalogFingerprint(approvedCatalog);
    // the live owner may not reserve against a different catalog than the sealed preflight
    if (qualified.catalogSha256 !== catalogSha256) return undefined;
    const transition = input.scope.sandboxTransition;
    // a mode marker is a retry selector only for the exact qualified retired predecessor
    if (transition !== undefined && (cold === undefined || transition.to !== (input.scope.sandboxed !== false)
        || transition.to !== (services.production?.sandboxed?.() !== false))) return undefined;
    // keep the exact native conversation policy without reusing the predecessor's host package
    if (cold !== undefined && (!cold.current() || !codexConductorColdContinuity({
      model: cold.document.scope, binding: cold.binding, native: cold.activation.nativeSnapshot,
    }, model, qualified, transition))) return undefined;
    // the pool independently charges all measured retained predecessor bytes and publication margins
    const reserved = reserveCodexConductorParentRole(pool, input.scope.agentId, intent.attemptId);
    if (!reserved.ok) return undefined;
    let descriptorBound = false;
    try {
      const reservation = reserved.value.allocation.directory;
      const paths = {} as Record<typeof subdirectories[number], CodexConductorPrivateDirectory>;
      const sources = qualified.sources;
      // layout is populated only inside the exclusive signed unbound reservation
      for (const name of subdirectories) {
        scopedPlace(input.scope);
        const path = join(reservation.path, name);
        mkdirSync(path, { mode: 0o700 });
        paths[name] = privateDirectory(path, reservation);
      }
      syncDirectory(reservation);
      const plan = launchPlan(input.scope, model, reservation, qualified.toolMode);
      // the actual allocated storage must be compiled before its exact descriptor can be frozen
      if (plan === undefined || qualified.foundation !== undefined && !codexConductorFoundationMatchesLaunch(qualified.foundation, plan)) return undefined;
      const limits = plan.compiled;
      const policySha256 = codexConductorLaunchPolicyDigest(limits);
      let handoff: CodexConductorColdHandoff | undefined;
      // copy only the measured bounded rollout and journal inside the reserved destination profile
      if (cold !== undefined) {
        // the allocated policy must match the independently qualified target or exact unchanged source
        if (intent.selection.kind !== 'resume' || intent.selection.threadId !== cold.document.scope.threadId
            || (transition === undefined ? cold.activation.nativeSnapshot.policySha256 : qualified.effectivePolicySha256) !== policySha256
            || cold.activation.compactionBaselineDigest === null) return undefined;
        handoff = await stageCodexConductorColdHandoff({ ...cold.document.scope, cwd: placeHostRoot(place), source: cold.roots,
          target: { home: paths.home, compaction: paths.compaction }, prior: cold.prior,
          restoreGeneration: randomUUID(), journalSha256: cold.activation.compactionBaselineDigest,
          current: () => input.scope.current() === true && cold.current() });
        if (handoff === undefined) return undefined;
      }
      // publish only the compiler-authored per-place policy and model inputs; credentials are never copied
      const copy = (value: string, name: 'config' | 'requirements' | 'egress' | 'sandbox-transition') => {
        return measureCodexConductorInstallationSource(publish(paths.inputs, name, Buffer.from(value)), 1024 * 1024);
      };
      const cwdPath = placeHostRoot(place);
      const cwd = lstatSync(cwdPath, { bigint: true });
      // bind the configured actual Place directory without falling back to a caller-selected working directory
      if (!cwd.isDirectory() || realpathSync(cwdPath) !== cwdPath) return undefined;
      const holderId = randomUUID();
      // the sealed fd and exact resume selector share one independently compiled transition
      const sandboxTransition = transition === undefined ? undefined : qualified.previousModeLaunch === undefined || handoff === undefined
        ? undefined : codexConductorSandboxTransition({ previous: qualified.previousModeLaunch, next: limits,
          threadId: handoff.threadId, holderId, restoreGeneration: handoff.restoreGeneration });
      // a persisted mode migration never falls back to ordinary native resume
      if (transition !== undefined && (qualified.sandboxTransition !== true || sandboxTransition === undefined)) return undefined;
      const binding = bindCodexConductorHostBootstrapDescriptor({ schema: 'rac-codex-conductor-host-bootstrap/v1',
        scope: { instanceId, ownerAgentId: input.scope.agentId, placeId: place.id, projectId: place.projectId, holderId, generation: intent.attemptId },
        holderDirectory: paths.native, permitDirectory: paths.answers,
        containment: { program: sources.program, helper: sources.helper, config: copy(limits.config, 'config'),
          requirements: copy(limits.requirements, 'requirements'), egress: copy(limits.applicationEgress, 'egress'),
          ...(sandboxTransition === undefined ? {} : { sandboxTransition: copy(sandboxTransition.payload, 'sandbox-transition') }),
          cwd: { path: cwdPath, uid: Number(cwd.uid), ...coordinates(cwd) }, homeSource: paths.home, tempSource: paths.temp,
          credentialDirectory: sources.credentialDirectory, readOnlyPaths: [...limits.readOnlyPaths], hiddenPaths: [...limits.hiddenPaths],
          network: 'host-managed-provider' },
        qualification: { ...qualified.policy, policySha256, catalogSha256 },
        ...(limits.source === undefined ? {} : { roleLaunch: { ...limits.source, model: limits.native.model, effort: limits.native.effort, expected: plan.expected } }),
        selection: handoff === undefined ? { kind: 'start', model: model.model, modelProvider: qualified.modelProvider,
          developerInstructions: qualified.developerInstructions } : { kind: 'resume', threadId: handoff.threadId, handoff,
            ...(sandboxTransition === undefined ? {} : { sandboxTransition: sandboxTransition.request }) },
        approvedCatalog,
      });
      const encoded = Buffer.from(JSON.stringify(binding.descriptor));
      publish(paths.owner, 'descriptor.json', encoded);
      const bound = pool.bindDescriptor(reserved.value.binding, binding.descriptorSha256);
      if (!bound.ok) return undefined;
      descriptorBound = true;
      const allocation = bound.value;
      const startupBinding = { holderId, generation: intent.attemptId, allocationId: allocation.id, descriptorSha256: binding.descriptorSha256 };
      if (await input.bindIntent(startupBinding) !== true
          || input.scope.current() !== true) return undefined;
      const boundIntent = Object.freeze({ ...intent, binding: startupBinding });
      // only this isolated trial's exact durably bound attempt is eligible for scratch cleanup
      if (trial !== undefined) trialBoots.set(input.scope.agentId, { placeId: place.id, cwd: cwdPath, intent: boundIntent });
      const head = headOptions(allocation, binding);
      // the startup check always resolves the current owner and signed original allocation before any child can enter the bootstrap
      const current = (): boolean => {
        try { return scopedPlace(input.scope).id === place.id && (cold === undefined || cold.current())
          && isDeepStrictEqual(descriptorOf(allocation, instanceId, place).binding, binding); }
        catch { return false; }
      };
      try {
        const writable = openCodexConductorAdmissionRac({ ...head, current,
          // native selection and application effects are not part of pre-initialize staging
          selection: () => undefined, dispatch: () => undefined });
        try { if (!writable.initialize().ok || !current()) return undefined; }
        finally { writable.close(); }
        const answerKey = generationKey(master, instanceId, allocation, 'operator');
        const launched = await launchCodexConductorHost({ directory: paths.bootstrap, image: qualified.image, hostProc,
          descriptor: encoded, controllerKey: Buffer.from(head.key), answerKey, current, environment: installation?.environment, signal: input.signal });
        // no startup respawn: after a handoff or ambiguous delivery the real reservation remains occupied
        if (launched === undefined || !current()) {
          if (current()) releaseStartupCharge(input.scope, boundIntent);
          return undefined;
        }
        const deadline = performance.now() + 10_000;
        while (performance.now() < deadline && current()) {
          let got: Physical;
          try { got = physical(allocation, binding); }
          catch (error) {
            if (error !== waitingOnHost && (error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
            await delay(40, undefined, { signal: input.signal });
            continue;
          }
          const row = got.row;
          // the holder terminal row can precede the matching supervisor reap
          if (row.phase === 'retired' && row.unreleasedMac !== undefined) {
            if (releaseStartupCharge(input.scope, boundIntent)) return undefined;
            await delay(40, undefined, { signal: input.signal });
            continue;
          }
          const native = row.phase === 'active' ? row.active : undefined;
          // stage only the authenticated launched child, actual live native and exact published endpoint
          if (row.phase !== 'active' || native === undefined || !isDeepStrictEqual(row.owner, launched.owner)
              || !isDeepStrictEqual(got.child.hostRoot, launched.hostRoot) || !isDeepStrictEqual(got.child.hostLaunch, launched.hostLaunch)
              || !isDeepStrictEqual(got.child.caller, snapshotCodexConductorHostSelf(hostProc))
              || task(hostProc, parent(), row.owner, got.launch.supervisor.pid) !== 'live' || task(hostProc, parent(), native.birth) !== 'live') return undefined;
          const endpoint = { path: join(paths.native.path, 'controller.sock'), device: row.socket.dev, inode: row.socket.ino };
          if (!socketCurrent(endpoint.path, { ...endpoint, uid: paths.native.uid })) return undefined;
          const reference = codexConductorHolderRef({ schema: 'rac-codex-conductor-holder-ref/v1', agentId: input.scope.agentId,
            placeId: place.id, attemptId: intent.attemptId, holderId, generation: intent.attemptId, allocation: { id: allocation.id, ...reservation },
            endpoint, host: row.owner, native: native.birth, descriptorSha256: binding.descriptorSha256, evidenceSha256: head.scope.evidenceSha256,
            selectionSha256: head.scope.selectionSha256, read: 0 });
          // save the exact model used to compile this holder before native initialization
          if (reference === undefined || row.selectionSha256 !== reference.selectionSha256 || row.catalogSha256 !== head.scope.catalogSha256
              || await input.stageHolder(reference, model) !== true || !current()) return undefined;
          return { reference, binding, allocation, plan, ...(cold === undefined ? {} : { cold }) };
        }
        return undefined;
      } finally { head.key.fill(0); }
    } finally {
      // failed prebootstrap staging relinquishes only its original still-unbound creator capability
      if (!descriptorBound) pool.abandonUnbound(reserved.value.binding);
    }
  }

  // compose the fixed native role with actual app services and shared independently checked journals
  async function session(selected: Staged, scope: CodexConductorProviderScope, model: ModelSetting, plan: CodexConductorParentLaunch,
    selection: CodexConductorRoleSessionOptions['selection'], emit: (event: StructuredEvent) => void,
    signal?: AbortSignal): Promise<StructuredProcess<CodexConductorHolderRef> | undefined> {
    if (services === undefined || installation === undefined || !(services.gateway instanceof IntegrationGateway)
        || typeof services.browserAuthority !== 'object' || services.browserAuthority === null) return undefined;
    const { reference, binding, allocation } = selected;
    const admitted = physical(allocation, binding);
    const row = admitted.row;
    const hostSources = binding.descriptor.containment;
    const facts = binding.descriptor.qualification;
    // all selected paths and policy bytes must match the original compiled/captured sources
    if (row.phase !== 'active' || facts.externalPolicySources === undefined || hostSources.credentialDirectory === undefined
        || binding.descriptor.roleLaunch === undefined || plan.compiled.source === undefined
        || facts.policySha256 !== codexConductorLaunchPolicyDigest(plan.compiled)
        || !isDeepStrictEqual(binding.descriptor.roleLaunch, { ...plan.compiled.source, model: plan.compiled.native.model, effort: plan.compiled.native.effort, expected: plan.expected })
        || !isDeepStrictEqual(row.owner, reference.host) || !isDeepStrictEqual(row.active.birth, reference.native)
        || !isDeepStrictEqual(hostSources.readOnlyPaths, [...plan.compiled.readOnlyPaths])
        || !isDeepStrictEqual(hostSources.hiddenPaths, [...plan.compiled.hiddenPaths])
        || hostSources.egress.sha256 !== createHash('sha256').update(plan.compiled.applicationEgress).digest('hex')) return undefined;
    const actual: ActiveCodexConductorHolderRecord = { ...row, active: fullNative.parse(row.active),
      prepared: { ...row.prepared, init: fullNative.parse(row.prepared.init) } };
    const address = reference.endpoint;
    const authorityGeneration = authority(scope)?.authorityGeneration;
    if (authorityGeneration === undefined) return undefined;
    let disposed = false;
    // never enter the head recursively from this synchronous current-owner/source fence
    const current = (): boolean => {
      try {
        const kernel = parent();
        const role = authority(scope);
        return !disposed && signal?.aborted !== true && role?.authorityGeneration === authorityGeneration
          && task(hostProc, kernel, reference.host, admitted.launch.supervisor.pid) === 'live'
          && task(hostProc, kernel, reference.native) === 'live' && socketCurrent(address.path, { ...address, uid: admitted.native.uid })
          && codexConductorCatalogFingerprint(services.gateway.codexConductorCatalog(role.principal)) === facts.catalogSha256;
      } catch { return false; }
    };
    if (!current()) return undefined;
    const actorPolicy = compileCodexConductorPolicySource(plan.compiled.source.policy);
    const owner = privateDirectory(join(allocation.directory.path, 'owner'), allocation.directory);
    const compactionDirectory = privateDirectory(join(allocation.directory.path, 'compaction'), allocation.directory);
    const journal = privateDirectory(join(allocation.directory.path, 'intents'), allocation.directory);
    const answerDirectory = privateDirectory(join(allocation.directory.path, 'answers'), allocation.directory);
    const head = headOptions(allocation, binding);
    const receiptOptions = { directory: owner, key: head.key, scope: head.scope };
    // accepted browser provenance is independently reconstructed from the exact current app owner and durable queue
    const promptProvenance = services.verifyBrowserPrompt === undefined ? undefined : openCodexConductorPromptProvenance(receiptOptions,
      (text, prompt) => services.verifyBrowserPrompt?.({ agentId: scope.agentId, placeId: scope.placeId, cwd: scope.cwd,
        promptId: prompt.promptId, text }, prompt.proof) === true, current);
    let answers: CodexConductorAcceptedAnswers | undefined;
    let opened = false;
    let readback: CodexConductorCachedPolicyReadback | undefined;
    let admittedReadback: CodexConductorCachedPolicyReadback | undefined;
    let cursor = reference.read;
    let sidecar: CodexConductorWatchOwner | undefined;
    let sidecarHead: ReturnType<typeof openCodexConductorAdmissionRac> | undefined;
    let continuity: CodexConductorRoleContinuityPort | undefined;
    let continuityWork: Promise<boolean> | undefined;
    let continuityTimer: NodeJS.Timeout | undefined;
    // expire only this local role controller's keys, never its independent host lifetime
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      controllers.delete(dispose);
      clearInterval(continuityTimer);
      sidecar?.schedule.close();
      // detach the local actor port without retiring its independent native sidecars
      if (watchOwners.get(scope.agentId) === sidecar) watchOwners.delete(scope.agentId);
      sidecarHead?.close();
      answers?.close();
      head.key.fill(0);
    };
    controllers.add(dispose);
    // check only physical sources and the committed actual inode generation without reentering Head
    const continuityCurrent = (): boolean => opened && current() && readback !== undefined && admittedReadback === readback
      && readCodexConductorRuntimeCredentialGeneration({ directory: hostSources.credentialDirectory!, key: head.key })
        === readback.nativeSnapshot.credentialGenerationSha256;
    // a refresh changes only the independently observed native continuity on the exact active lease
    const commitReadback = (checked: CodexConductorCachedPolicyReadback, position: Readonly<{ threadId: string; epoch: number }>): boolean => {
      if (!current() || !isCodexConductorCachedPolicyReadback(checked) || checked.nativeSnapshot.threadId !== position.threadId) return false;
      const state = inspect(head);
      if (state.phase !== 'effects-released' || state.controller !== 'active' || state.holder === null
          || state.lease?.epoch !== position.epoch || state.selected?.threadId !== position.threadId
          || !isDeepStrictEqual(state.rac, rac)) return false;
      const previous = readCodexConductorRuntimeActivation({ ...receiptOptions, rac, holder: state.holder,
        lease: state.lease, headRevision: state.revision, slot: codexConductorActivationSlot(state) });
      // keep the original selection, effect journals and restoration baseline intact
      if (previous === undefined || !publishCodexConductorRuntimeActivation({ ...receiptOptions, slot: codexConductorActivationSlot(state), readbackRefresh: state,
          row: { ...previous, headRevision: state.revision, nativeSnapshot: checked.nativeSnapshot,
            nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(checked.nativeSnapshot) } }) || !current()) return false;
      readback = checked;
      admittedReadback = checked;
      return readCodexConductorRuntimeCredentialGeneration({ directory: hostSources.credentialDirectory!, key: head.key, scope: head.scope })
        === checked.nativeSnapshot.credentialGenerationSha256;
    };
    // observe real token-store inode changes without reading credentials or mutating a pending question
    const revalidateContinuity = async (): Promise<boolean> => {
      if (!current() || readback === undefined) return false;
      const generation = readCodexConductorRuntimeCredentialGeneration({ directory: hostSources.credentialDirectory!, key: head.key, scope: head.scope });
      if (generation === undefined) return false;
      if (generation === readback.nativeSnapshot.credentialGenerationSha256) return continuityCurrent();
      if (continuityWork !== undefined) return await continuityWork;
      const port = continuity;
      if (port === undefined || !port.current()) return false;
      const work = (async () => {
        try {
          const position = port.position();
          const checked = await verifyCodexConductorCachedReadback({ launch: plan.compiled, binding,
            expected: { ...plan.expected, threadId: position.threadId },
            credential: { directory: hostSources.credentialDirectory!, key: head.key, scope: head.scope },
            current: () => current() && continuity === port && port.current(),
            // the port admits only the same selected thread's pure cached endpoint
            read: async () => await port.read() });
          return continuity === port && port.current() && commitReadback(checked, position);
        } catch { return false; }
      })();
      continuityWork = work;
      try { return await work; }
      finally { if (continuityWork === work) continuityWork = undefined; }
    };
    try {
      const prior = inspect(head);
      const fresh = selection.kind !== 'attach';
      // selecting a new observer cannot displace a still-attached owner
      if (prior.controller !== 'detached' || fresh && (prior.phase !== 'boot-selection' || prior.holder !== null || prior.revision !== 1)
          || !fresh && (prior.phase !== 'effects-released' || prior.holder === null || prior.lease === null || prior.selected?.threadId !== selection.threadId
            || prior.grants.some(grant => grant.refresh === null || grant.status !== 'spent'))) return undefined;
      const unconfirmedGenesis = !fresh && prior.activeAnchor === null && prior.bootProposal !== null;
      const anchor = prior.activeAnchor ?? (prior.bootProposal === null ? undefined : { ...prior.bootProposal, slot: 0 as const });
      const predecessor = fresh || anchor === undefined ? undefined : readCodexConductorRuntimeActivation({ ...receiptOptions,
        rac: anchor.rac, holder: prior.holder, lease: anchor.lease, headRevision: prior.revision, slot: anchor.slot });
      // an unauthenticated or absent predecessor activation never improves reconnect eligibility
      if (!fresh && (predecessor === undefined || predecessor.nativeSnapshot.threadId !== prior.selected?.threadId
          || (predecessor.originSelectionReceiptSha256 ?? predecessor.selectionReceiptSha256) !== prior.selected?.receiptSha256)) return undefined;
      // an unconfirmed genesis is only an immutable no-effect origin selector, never an activated predecessor
      if (unconfirmedGenesis && (head.scope.selection.method !== 'thread/start' || predecessor?.originSelectionReceiptSha256 !== null
          || predecessor.headRevision !== prior.bootProposal?.headRevision || prior.grants.length !== 0 || prior.sidecarGrants.length !== 0)) return undefined;
      const compaction = services.compaction({ directory: compactionDirectory, holder: reference, binding, model, fresh, current,
        ...(selected.cold === undefined ? {} : { cold: { document: selected.cold.document, current: selected.cold.current } }),
        operatorAuthored: (threadId, turns) => current() ? readCodexConductorOperatorAuthored(receiptOptions, threadId, turns) : new Set(),
        actor: () => sidecar,
        // authenticate a retained checkpoint through the previous signed release on this very same live native process
        recoverRetained(checked, selectedOwner) {
          if (fresh || predecessor === undefined || !isCodexConductorCachedPolicyReadback(checked) || !current()
              || selectedOwner.holderId !== reference.holderId || selectedOwner.generation !== reference.generation
              || checked.nativeSnapshot.threadId !== selectedOwner.threadId) return undefined;
          const state = inspect(head);
          if (state.phase !== 'effects-released' || state.controller !== 'observer' || state.lease?.epoch !== selectedOwner.epoch
              || state.lease.epoch <= predecessor.lease.epoch || state.selected?.threadId !== selectedOwner.threadId
              || state.selected.receiptSha256 !== (predecessor.originSelectionReceiptSha256 ?? predecessor.selectionReceiptSha256)
              || !isDeepStrictEqual(state.holder, predecessor.holder) || !isDeepStrictEqual(state.rac, rac)) return undefined;
          const journalOptions = { directory: compactionDirectory, key: head.key, scope: head.scope, threadId: selectedOwner.threadId };
          const observed = readCodexConductorRuntimeCompactionBoundary(journalOptions);
          const { credentialGenerationSha256: _oldCredential, ...previousPolicy } = predecessor.nativeSnapshot;
          const { credentialGenerationSha256: _newCredential, ...currentPolicy } = checked.nativeSnapshot;
          // native successor credential continuity may advance but cannot change the selected account or policy
          if (!isDeepStrictEqual(previousPolicy, currentPolicy) || !current()) return undefined;
          // only a positive exact old helper outcome can bridge a signed digest delta
          const abandoned = !unconfirmedGenesis && state.sidecarGrants.length === 0 && predecessor.compactionBaselineDigest !== null
            && observed?.digest !== predecessor.compactionBaselineDigest ? readCodexConductorAbandonedCompaction({
              store: { directory: privateDirectory(join(allocation.directory.path, 'sidecars'), allocation.directory), key: head.key, scope: head.scope },
              compaction: compactionDirectory, threadId: selectedOwner.threadId, baselineSha256: predecessor.compactionBaselineDigest,
              priorEpoch: predecessor.lease.epoch,
            }) : undefined;
          const document = observed?.digest === predecessor.compactionBaselineDigest ? observed?.document : abandoned?.document;
          return document !== undefined
            && document.scope.model === plan.compiled.native.model && document.scope.effort === plan.compiled.native.effort
            && (!unconfirmedGenesis || document.revision === 0 && document.retained === null && document.retired === null && document.cold == null)
            && current() ? Object.freeze({ document, activation: predecessor, head: state,
              ...(abandoned === undefined ? {} : { abandonment: abandoned.recovery }) }) : undefined;
        },
        // only a synchronous actual coordinator release can advance the same-live restoration baseline
        refreshBoundary(proof) {
          if (!isCodexConductorCompactionBoundaryProof(proof) || !current() || readback === undefined
              || proof.holder.holderId !== reference.holderId || proof.holder.generation !== reference.generation
              || proof.threadId !== readback.nativeSnapshot.threadId) return false;
          const state = inspect(head);
          if (state.phase !== 'effects-released' || state.controller !== 'active' || state.holder === null
              || state.lease?.epoch !== proof.holder.controllerEpoch || state.selected?.threadId !== proof.threadId) return false;
          const journalOptions = { directory: compactionDirectory, key: head.key, scope: head.scope, threadId: proof.threadId };
          const observed = readCodexConductorRuntimeCompactionBoundary(journalOptions);
          const document = observed?.document;
          const operation = proof.phase === 'applied' ? document?.retained : document?.retired;
          const baseline = observed?.digest;
          const previous = readCodexConductorRuntimeActivation({ ...receiptOptions, rac, holder: state.holder,
            lease: state.lease, headRevision: state.revision, slot: codexConductorActivationSlot(state) });
          // data from another checkpoint or selection cannot replace this released boundary
          if (document === undefined || baseline === undefined || previous === undefined || operation?.operationId !== proof.operationId
              || !isDeepStrictEqual(operation.holder, proof.holder) || document.scope.model !== plan.compiled.native.model
              || document.scope.effort !== plan.compiled.native.effort
              || proof.phase === 'applied' && document.retained?.checkpointDigest !== proof.checkpointDigest
              || proof.phase === 'never-released' && (proof.checkpointDigest !== null || document.retired?.neverReleased !== true)
              || !current()) return false;
          return publishCodexConductorRuntimeActivation({ ...receiptOptions, slot: codexConductorActivationSlot(state), compactionRefresh: {
            head: state, directory: compactionDirectory, operationId: proof.operationId, phase: proof.phase, checkpointDigest: proof.checkpointDigest },
            row: { ...previous, headRevision: state.revision, compactionBaselineDigest: baseline } }) && current();
        },
        // cached cut validation does not allocate another native request before the helper owns its hold
        async refreshReadback(reader, source) {
          if (!current() || readback === undefined) return undefined;
          const checked = await verifyCodexConductorCachedReadback({ launch: plan.compiled, binding,
            expected: { ...plan.expected, threadId: reader.source.threadId },
            credential: { directory: hostSources.credentialDirectory!, key: head.key, scope: head.scope }, current,
            // only the exact final cut or a fresh pure successor read can refresh this same account observation
            read: source === 'cut' ? async () => reader.cached : reader.read });
          return commitReadback(checked, reader.source) ? checked : undefined;
        } });
      if (compaction === undefined) return undefined;
      const answerKey = generationKey(master, instanceId, allocation, 'operator');
      try {
        const { instanceId: _instanceId, ...answerScope } = binding.descriptor.scope;
        answers = new CodexConductorAcceptedAnswers(answerDirectory, answerKey, { ...answerScope, native: reference.native }, services.browserAuthority);
      } finally { answerKey.fill(0); }
      const answerBook = answers;
      const intents = new CodexConductorIntentIndex({ directory: journal,
        // only this process's actual newly staged head may initialize its empty journal
        freshDirectory(directory) { return fresh && current() && isDeepStrictEqual(directory, journal); },
        verifyEpoch(candidate, previous, observation, before) {
          if (!current() || readback === undefined || typeof observation !== 'object' || observation === null) return false;
          // revalidate the whole actual signed live head and epoch proposal under the intent lock
          const proposed = observation as CodexConductorSessionEpochObservation;
          const observed = inspect(head);
          const cut = answerBook.reconcileCut(proposed.cut.epoch, proposed.cut.cut, current);
          return isDeepStrictEqual(proposed.head, observed) && isDeepStrictEqual(proposed.holder, actual) && proposed.cut.epoch === observed.lease?.epoch
            && proposed.cut.cut >= (observed.lease?.cut ?? Number.MAX_SAFE_INTEGER) && proposed.selectionReceiptSha256 === readback.receiptSha256
            && before.revision === proposed.intentRevision && cut?.unsettled === 0 && cut.digest === proposed.answerCutSha256
            && candidate.ownerAgentId === head.scope.ownerAgentId && candidate.placeId === head.scope.placeId && candidate.projectId === head.scope.projectId
            && candidate.holderId === head.scope.holderId && candidate.holderGeneration === head.scope.generation
            && candidate.controllerEpoch === proposed.cut.epoch && candidate.threadId === readback.nativeSnapshot.threadId
            && (fresh ? previous === null && before.revision === 0 : previous !== null && before.revision >= (predecessor?.intentRevision ?? Number.MAX_SAFE_INTEGER)
              && previous.controllerEpoch >= (predecessor?.lease.epoch ?? Number.MAX_SAFE_INTEGER) && previous.controllerEpoch <= (prior.lease?.epoch ?? -1)
              && previous.controllerEpoch < proposed.cut.epoch && (previous.controllerEpoch === predecessor?.lease.epoch || before.records.length === 0)
              && !before.unresolved && previous.threadId === candidate.threadId && typeof proposed.attachReceiptSha256 === 'string')
            && current();
        },
        // dispatch-unknown survives loss; a caller cannot claim business or native completion by projection
        verifyResolution: () => undefined,
      });
      // a restart never reinitializes a missing or changed journal
      if (fresh && await intents.initialize() !== true || !current()) return undefined;
      if (!fresh && !isDeepStrictEqual(prior.rac, rac)) {
        const caller = snapshotCodexConductorHostSelf(hostProc);
        // the receipt only nominates this process; the host verifies real old death and accepted socket birth
        if (!publishCodexConductorRuntimeCandidate({ ...receiptOptions, row: { rac, executable: caller.executable, namespaces: caller.namespaces } })) return undefined;
      }
      const capture = new CodexConductorHostCapture({ environment: installation.environment,
        verifyNode: node => verifyCodexConductorHostNode(node, installation.writeRoots, { environment: installation.environment,
          expectedImage: { nodeSha256: installation.image.nodeSha256, nodeVersion: installation.image.nodeVersion,
            canonicalPath: installation.image.canonicalPath, device: installation.image.device, inode: installation.image.inode } }),
      });
      const boundary = (threadId: string) => readCodexConductorRuntimeCompactionDigest({
        directory: compactionDirectory, key: head.key, scope: head.scope, threadId });
      // spend only a frame selected by this exact live trusted actor call
      const actorGrant = (port: CodexConductorRoleSidecarPort, frame: CodexConductorSidecarMutation): boolean => {
        const needsContinuity = frame.op !== 'watch.retire';
        // no durable unknown grant is created from an already stale selected credential generation
        if (!current() || needsContinuity && !continuityCurrent()) return false;
        const position = port.position();
        const writer = openCodexConductorAdmissionRac({ ...head,
          current(value) { return current() && isDeepStrictEqual(value, head.scope); },
          selection: () => undefined, dispatch: () => undefined,
          // the decision is scoped to the active physical role and its original verified selection
          dispatchSidecar(snapshot, proposed) {
            if (!current() || needsContinuity && !continuityCurrent() || readback === undefined || !isDeepStrictEqual(proposed, frame) || snapshot.controller !== 'active'
                || snapshot.phase !== 'effects-released' || snapshot.selected?.threadId !== position.threadId
                || snapshot.lease?.epoch !== position.epoch || !isDeepStrictEqual(snapshot.rac, rac)
                || snapshot.scope.generation !== reference.generation) return undefined;
            return createHash('sha256').update(JSON.stringify([codexConductorSidecarFrameHash(frame), authorityGeneration,
              readback.receiptSha256, snapshot.revision, position.threadId, position.epoch])).digest('hex');
          } });
        sidecarHead = writer;
        try {
          const snapshot = writer.inspect();
          // a failed CAS is not retried as a new effect grant
          return snapshot.ok && writer.recordSidecarDispatchUnknown(snapshot.head.revision, frame).ok;
        } finally { writer.close(); sidecarHead = undefined; }
      };
      const connection = await connectCodexConductorRoleSession({ admittedHolder: actual, admission: head, current, promptProvenance,
        revalidateContinuity, continuityCurrent,
        // this native observer cannot write effects or substitute an account refresh rpc
        installContinuity(port) {
          continuity = port;
          continuityTimer = setInterval(() => { void revalidateContinuity(); }, 1000);
          continuityTimer.unref();
        },
        // only constructor-installed ports can reach the fixed private actor lane
        installSidecar(port) {
          const schedule = openCodexConductorActorSchedule({ current });
          const selection = binding.descriptor.selection;
          const handoff = selection.kind === 'resume' ? selection.handoff : undefined;
          // the live successor may read old Watch data only for its own currently released logical role
          const coldCurrent = (): boolean => {
            if (handoff === undefined || !current() || port.position().threadId !== handoff.threadId) return false;
            const observed = inspect(head);
            return observed.phase === 'effects-released' && observed.controller === 'active' && isDeepStrictEqual(observed.rac, rac)
              && observed.selected?.threadId === handoff.threadId && observed.lease?.epoch === port.position().epoch;
          };
          sidecar = Object.freeze({ store: { directory: privateDirectory(join(allocation.directory.path, 'sidecars'), allocation.directory),
            key: head.key, scope: head.scope }, port, policy: actorPolicy, cwd: plan.compiled.native.cwd,
            current, schedule, revalidateContinuity, continuityCurrent, grant: frame => actorGrant(port, frame),
            ...(handoff === undefined ? {} : { cold: { anchor: handoff.predecessor.generation,
              read: (attempt: CodexCommandWatchAttempt, command?: string) => retiredWatch(scope, handoff, attempt, coldCurrent, command) } }) });
          watchOwners.set(scope.agentId, sidecar);
        },
        gateway: services.gateway.forCodexConductor(intents), intents, answers: answerBook,
        authority: () => authority(scope), model, catalog: plan.catalog, selection, emit,
        compaction: compaction.effects,
        async capture(id, signal) {
          if (id !== scope.agentId || !current() || signal.aborted) throw new Error(unavailable);
          // pending refresh callbacks rebind a cooperating rotation before freezing live context bytes
          if (opened && !await revalidateContinuity()) throw new Error(unavailable);
          // a previously allowed worktree may leave this call's scope while context is being captured
          const captureScope = () => {
            const limits = authority(scope)?.scope;
            return limits === undefined ? undefined : [[...new Set(limits.projectIds)].sort(), [...new Set(limits.placeIds)].sort()];
          };
          const before = captureScope();
          if (before === undefined) throw new Error(unavailable);
          const found = await services.capture(id, signal);
          if (!current() || signal.aborted || !isDeepStrictEqual(before, captureScope())) throw new Error(unavailable);
          return found;
        },
        observeCursor(sequence) { if (Number.isSafeInteger(sequence) && sequence > cursor && current()) cursor = sequence; },
        channel: { path: address.path, holderId: reference.holderId, generation: reference.generation, after: reference.read,
          key: head.key, signal,
          async attestPeer(peer) {
            if (!current() || peer.signal.aborted || peer.path !== address.path) return undefined;
            const socket = snapshotCodexConductorSocket(peer.socket);
            const connected = await capture.peer(socket, reference.host);
            const proc = join(hostProc, String(reference.host.pid));
            // continuous proof must still use this actual descriptor, kernel birth and original host executable
            const proved = () => {
              try {
                return current() && !peer.signal.aborted && socket.stillCurrent()
                  && readlinkSync(join(proc, 'fd', String(connected.holderFd))) === `socket:[${connected.peerSocketInode}]`
                  && isDeepStrictEqual(coordinates(statSync(join(proc, 'exe'), { bigint: true })), admitted.child.hostLaunch.executable);
              } catch { return false; }
            };
            return proved() ? Object.freeze({ current: proved }) : undefined;
          },
          // the host's actual descriptor release owns durable detach; local teardown never poisons a successor
          revoke() { dispose(); return undefined; },
        },
        async verifySelection(_snapshot, selectedOwner, reader) {
          const credential = { directory: hostSources.credentialDirectory!, key: head.key, scope: head.scope };
          const checked = await verifyCodexConductorCachedReadback({ launch: plan.compiled, binding,
            expected: { ...plan.expected, threadId: selectedOwner.threadId }, credential, current, read: reader.read,
            ...(reader.kind === 'start' || reader.kind === 'resume' ? { initialCache: true as const } : {}) });
          if (reader.kind === 'metadata') {
            // a same-epoch readback does not replace the original journal or effect proof
            return current() ? checked : undefined;
          }
          // the typed applied cold baseline must match the fresh native selection before effects admission
          if (reader.kind === 'resume' && (selected.cold?.current() !== true || reader.coldHistory === undefined)) return undefined;
          await compaction.prepare(checked, selectedOwner, reader.coldHistory);
          if (!current() || boundary(selectedOwner.threadId) === undefined) return undefined;
          readback = checked;
          return checked;
        },
        reconcileAttach(observation, before) {
          if (!current() || readback === undefined || predecessor === undefined || before.epoch === null || before.unresolved
              || observation.head.selected?.receiptSha256 !== prior.selected?.receiptSha256 || observation.cut.epoch <= predecessor.lease.epoch
              || observation.cut.cut < predecessor.lease.cut || before.epoch.controllerEpoch < predecessor.lease.epoch
              || before.epoch.controllerEpoch > (prior.lease?.epoch ?? -1) || before.epoch.controllerEpoch >= observation.cut.epoch
              || before.epoch.controllerEpoch !== predecessor.lease.epoch && before.records.length !== 0
              || before.revision < predecessor.intentRevision || boundary(readback.nativeSnapshot.threadId) === undefined
              || observation.head.grants.some(grant => grant.refresh === null || grant.status !== 'spent')) return undefined;
          // commit only to the locally checked predecessor and current observer receipts, never native content
          return createHash('sha256').update(JSON.stringify([predecessor.selectionReceiptSha256, observation.selectionReceiptSha256,
            observation.head.revision, observation.cut, observation.answerCutSha256, before.revision])).digest('hex');
        },
        async publishActivation(observation, committed) {
          const native = readback?.nativeSnapshot;
          if (native === undefined || committed.epoch === null || committed.unresolved || committed.records.length !== 0
              || !current() || observation.head.holder === null || observation.selectionReceiptSha256 !== readback?.receiptSha256) return false;
          const compactionBaselineDigest = boundary(native.threadId);
          if (compactionBaselineDigest === undefined) return false;
          const activation = { rac, holder: observation.head.holder, lease: observation.cut, headRevision: observation.head.revision,
            nativeSnapshot: native, nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(native),
            originSelectionReceiptSha256: observation.head.selected?.receiptSha256 ?? null, selectionReceiptSha256: observation.selectionReceiptSha256,
            intentRevision: committed.revision, intentEpochDigest: createHash('sha256').update(JSON.stringify(committed.epoch)).digest('base64url'),
            answerCutDigest: observation.answerCutSha256, compactionBaselineDigest, policyExternal: 'verified' as const };
          // verify the actual independent disk journal, not just the callback's committed projection
          const published = verifyCodexConductorRuntimeIntentEpoch({ directory: journal, key: head.key, scope: head.scope, activation })
            && current() && publishCodexConductorRuntimeActivation({ ...receiptOptions, row: activation,
              proposal: observation.head, slot: codexConductorActivationSlot(observation.head) });
          // the signed cache observation still requires the separate host confirmation before ready
          if (published) admittedReadback = readback;
          return published;
        },
      });
      // a canceled provisional client cannot become the live controller
      if (!current()) { connection.close(); return undefined; }
      opened = true;
      return { holder: reference, connection, cursor: () => cursor };
    } finally { if (!opened) dispose(); }
  }

  // qualify the exact cold predecessor while retaining the original retirement and journal fences
  async function prepareRestart(holder: CodexConductorHolderRef | undefined, scope: CodexConductorProviderScope,
    { target, sourceKind, prior }: { target?: boolean; sourceKind?: 'live' | 'held'; prior?: CodexConductorRetirement } = {}) {
    let observed: Owned | undefined;
    let stage: 'scope' | 'physical' | 'native-idle' | 'cold-journals' | 'current-metadata' | 'continuity' = 'scope';
    let ready = false;
    const changing = target !== undefined;
    const attached = sourceKind === 'live';
    const recoveringHeld = sourceKind === 'held';
    let retirement: CodexConductorRetirement | undefined;
    try {
      const threadId = scope.conversation;
      const production = services?.production;
      const pendingMode = changing ? undefined : scope.sandboxTransition;
      // explicit same-mode restarts require their own exact predecessor
      if (sourceKind !== undefined && (changing || holder === undefined || scope.sandboxTransition !== undefined)) return undefined;
      // a retirement-only or wrongly configured runtime cannot preflight a successor
      if (trial !== undefined || production === undefined || !validCodexConductorThread(threadId)
          || authority(scope) === undefined || changing && (target !== (production.sandboxed?.() !== false)
            || target === (scope.sandboxed !== false))) return undefined;
      const currentMode = (): boolean => changing ? target === (production.sandboxed?.() !== false)
        : pendingMode === undefined || pendingMode.to === (production.sandboxed?.() !== false);
      // use the same independently qualified source on a live holder and an exact retired retry
      const qualify = async (binding: CodexConductorHostBootstrapBinding, allocationId: string,
        native: CodexConductorRuntimeActivation['nativeSnapshot'], document: CodexCompactionDocument, current: () => boolean,
        allocation?: CodexConductorPrivateAllocation, failed?: Readonly<{ kind: 'pristine' | 'controlled'; sha256: string }>) => {
        const { holderId, generation } = binding.descriptor.scope;
        const source = Object.freeze({ holderId, generation, allocationId, descriptorSha256: binding.descriptorSha256 });
        const transition = changing ? Object.freeze({ from: scope.sandboxed !== false, to: target,
          conversation: threadId, source }) : pendingMode;
        const model = { model: document.scope.model, effort: document.scope.effort };
        const selected = { ...scope, ...(changing ? { sandboxed: target } : {}), current };
        stage = 'current-metadata';
        const qualified = await qualification({ scope: Object.freeze(selected), place: scopedPlace(scope), model },
          undefined, allocation === undefined ? undefined : { allocation, current }, transition?.from);
        // a never-controlled boot can retry only with a newly qualified host package
        const replacement = failed?.kind === 'pristine' ? qualified?.policy.externalPolicySources?.packagedPolicySha256 : qualified?.sources.program.sha256;
        if (qualified === undefined || failed !== undefined && (replacement === undefined || failed.sha256 === replacement)) return undefined;
        stage = 'continuity';
        ready = current() && currentMode() && codexConductorColdContinuity({ model, binding, native }, model, qualified, transition);
        return ready ? { source, retirement } : undefined;
      };
      stage = 'physical';
      // an exited row without a ref must have a unique exact signed retired lineage tip
      if (holder === undefined) {
        if (!changing || scope.intent !== undefined || scope.holder !== undefined) return undefined;
        stage = 'cold-journals';
        const retired = await coldPredecessor(scope, threadId);
        return retired === undefined ? undefined : await qualify(retired.binding, retired.prior.allocationId,
          retired.activation.nativeSnapshot, retired.document, retired.current);
      }
      const source = observed = owned(scope, holder, true);
      const { allocation, head } = source;
      const { binding } = descriptorOf(allocation, instanceId);
      // only the exact currently active writer may preflight an attached replacement
      if (attached && (head.phase !== 'effects-released' || head.controller !== 'active' || !live(source.physical, head))) return undefined;
      const heldRevision = recoveringHeld ? prior?.heldRevision ?? head.revision : undefined;
      // a retry attests the original requested retirement, never an unrelated native exit
      const requested = head.phase === 'retiring' && selectCodexConductorRuntimeRetirement({
        directory: source.owner, key: source.headOptions.key, scope: head.scope, head })?.nonce === nonce(source, undefined, heldRevision);
      // a pending different terminal request cannot be adopted as this restart
      if (head.phase === 'retiring' && !requested) return undefined;
      // a saved explicit selector must still name its original cut
      if (heldRevision !== undefined) {
        retirement = retirementSelector(source, undefined, heldRevision);
        if (retirement === undefined || prior !== undefined && !isDeepStrictEqual(retirement, prior)) return undefined;
      }
      // only explicit live restart or mode change authority may preflight an attached holder
      const quiescent = (selected: Owned): boolean => {
        // exact held custody or acknowledged retirement is required throughout explicit preflight
        if (heldRevision !== undefined) return heldStopCurrent(selected, heldRevision) && terminalCurrent(selected)
          || requested && heldRetirementAcknowledged(selected) && settledTerminal(selected);
        return requested && settledTerminal(selected)
          || (requested || changing || attached || selected.head.controller === 'detached' || selected.physical.row.phase === 'held') && terminalCurrent(selected);
      };
      // recheck the exact kernel proof rather than retaining a stale pristine boot observation
      const observedOwner = (): Owned => {
        const next = physical(allocation, binding);
        const bootHolder = source.bootHolder === undefined ? undefined : unselectedBootHolder(next, binding, head);
        return { ...source, physical: next, bootHolder };
      };
      // recheck the exact old publication and stopping authority after each journal await
      const current = (): boolean => scope.current() === true && currentMode() && authority(scope) !== undefined
        && isDeepStrictEqual(inspect(source.headOptions), head) && isDeepStrictEqual(descriptorOf(allocation, instanceId).binding, binding)
        && quiescent(observedOwner());
      if (!current()) return undefined;
      // a failed candidate never becomes the new lineage tip or substitutes its own runtime receipt
      if (pendingMode !== undefined) {
        stage = 'cold-journals';
        if (!unselectedModeCandidate(scope, binding, source)) return undefined;
        retirement = retirementSelector(source);
        const choice = binding.descriptor.selection;
        const prior = await coldPredecessor(scope, threadId);
        // every digest in the copied predecessor must still match its independently retired source
        if (choice.kind !== 'resume' || prior === undefined || !isDeepStrictEqual(choice.handoff?.predecessor, prior.prior)
            || !current() || !prior.current()) return undefined;
        const pristine = source.bootHolder !== undefined || isBootTerminal(source);
        const failed = pristine ? binding.descriptor.qualification.externalPolicySources?.packagedPolicySha256
          : binding.descriptor.containment.program.sha256;
        if (failed === undefined) return undefined;
        // keep both actual ownerships current over every qualification await
        const retryCurrent = (): boolean => current() && prior.current()
          && unselectedModeCandidate(scope, binding, observedOwner());
        return await qualify(prior.binding, prior.prior.allocationId, prior.activation.nativeSnapshot, prior.document,
          retryCurrent, allocation, { kind: pristine ? 'pristine' : 'controlled', sha256: failed });
      }
      // a reconnect may retire a still-live selected holder only with native idle proof
      if (sourceKind === undefined && !changing) {
        stage = 'native-idle';
        let idle = head.terminal?.idle;
        // a request already proved terminal can retain its original selector
        if (!settledTerminal(source)) {
          if (requested) {
            // older generic terminal requests cannot become safe reconnect requests
            if (idle === undefined) return undefined;
          } else {
            // a newly detached controller may need one host polling interval
            const deadline = performance.now() + 750;
            while (current()) {
              idle = nativeIdle(source);
              if (idle !== undefined || performance.now() >= deadline) break;
              await delay(40);
            }
            if (idle === undefined || !current()) return undefined;
          }
        }
        retirement = retirementSelector(source, idle);
      }
      stage = 'cold-journals';
      const retained = recoveringHeld ? await heldColdSource(source, binding, scope, threadId, current)
        : await coldJournals(source, binding, threadId, current);
      // terminal proof, exact quiet journals and qualified policy are independent observations
      if (retained === undefined || !current()) return undefined;
      return await qualify(binding, allocation.id, retained.activation.nativeSnapshot, retained.boundary.document, current, allocation);
    } catch { return undefined; }
    finally {
      observed?.headOptions.key.fill(0);
      // emit only a fixed stage, never private selectors, filenames or error text
      if (!ready) console.warn(changing ? 'codex conductor sandbox change refused'
        : recoveringHeld ? 'codex conductor held restart refused' : 'codex conductor reconnect restart refused', stage);
    }
  }

  return Object.freeze({
    watches,
    ...(trial === undefined ? {} : { trialTarget(agentId: string, phase: 'active' | 'retired'): CodexConductorTrialTargetObservation | undefined {
      const staged = trialStaged.get(agentId);
      // caller selectors cannot reconstruct a physical generation not launched in this trial
      if (staged === undefined) return undefined;
      let head: CodexConductorAdmissionHostOptions | undefined;
      try {
        const { reference, binding, allocation } = staged;
        const located = pool.lookup({ ownerAgentId: agentId, generation: reference.generation });
        if (!located.ok || located.value === undefined || located.value.unbound === true
            || located.value.retired !== (phase === 'retired') || !isDeepStrictEqual(located.value.allocation, allocation)) return undefined;
        head = headOptions(allocation, binding);
        const state = inspect(head);
        const physicalHolder = physical(allocation, binding);
        const anchor = state.activeAnchor;
        const owner = privateDirectory(join(allocation.directory.path, 'owner'), allocation.directory);
        // activity and positive terminal retirement are different kernel and signed-ledger facts
        if (anchor === null || state.holder === null || state.selected === null
            || phase === 'active' && (state.phase !== 'effects-released' || state.controller !== 'active' || !live(physicalHolder, state))
            || phase === 'retired' && !settledTerminal({ physical: physicalHolder, head: state, owner, headOptions: head })) return undefined;
        const active = readCodexConductorRuntimeActivation({ directory: owner, key: head.key, scope: head.scope,
          rac: anchor.rac, holder: state.holder, lease: anchor.lease, headRevision: state.revision, slot: anchor.slot });
        const native = active?.nativeSnapshot;
        // bind the provider projection to this actual signed activation, not structured status alone
        if (active === undefined || native === undefined || native.threadId !== state.selected.threadId
            || (active.originSelectionReceiptSha256 ?? active.selectionReceiptSha256) !== state.selected.receiptSha256
            || native.policySha256 !== binding.descriptor.qualification.policySha256) return undefined;
        const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
        return Object.freeze({ phase, agentId, holderSha256: hash(reference), descriptorSha256: binding.descriptorSha256,
          nativeThreadIdSha256: hash(native.threadId), evidenceSha256: hash([phase, physicalHolder, state.revision, active.nativeSnapshotDigest,
            active.lease, active.selectionReceiptSha256, active.compactionBaselineDigest]),
          catalogSha256: native.catalogSha256, accountDigest: native.accountDigest, effectivePolicySha256: native.effectivePolicySha256,
          packagedPolicySha256: native.packagedPolicySha256 });
      } catch { return undefined; }
      finally { head?.key.fill(0); }
    },
    // an isolated failed attempt can discharge accounting but cannot qualify target startup
    trialStartupRefusal(agentId: string): CodexConductorTrialStartupRefusal | undefined {
      const startup = trialBoots.get(agentId);
      if (startup?.intent.binding === undefined) return undefined;
      const current = () => !closed && trialBoots.get(agentId) === startup && !trialStaged.has(agentId);
      if (!releaseStartupCharge({ agentId, placeId: startup.placeId, cwd: startup.cwd, current }, startup.intent)) return undefined;
      return Object.freeze({ agentId, attemptId: startup.intent.attemptId, descriptorSha256: startup.intent.binding.descriptorSha256 });
    } }),
    // only the actual scoped production observation can clear the replacement preflight
    async readyForCutover(predecessor?: ConductorCutoverPredecessor) {
      try {
        parent();
        return trial === undefined && await qualification(undefined, predecessor) !== undefined;
      } catch { return false; }
    },
    // qualify before any allocation, and launch only the exact prebound generation
    async start(request: CodexConductorProviderStart, emit: (event: StructuredEvent) => void) {
      const { scope, signal } = request;
      // every startup phase shares the same cancellation fence
      const input = signal === undefined ? request : { ...request,
        scope: Object.freeze({ ...scope, current: () => !signal.aborted && scope.current() }) };
      let step: 'scope' | 'qualification' | 'model' | 'cold-source' | 'staging' | 'session' = 'scope';
      let ready = false;
      try {
        scopedPlace(input.scope);
        step = 'qualification';
        const approved = trial === undefined ? await qualification(input, undefined, undefined, input.scope.sandboxTransition?.from) : await qualifyTrial(input);
        if (approved === undefined || input.scope.current() !== true) return undefined;
        step = 'model';
        const model = codexConductorExactModelSelection(input.model, approved.models);
        // resolve the authenticated native default before any productive pool reservation
        if (model === undefined) return undefined;
        step = 'cold-source';
        const cold = input.scope.intent.selection.kind === 'resume' ? await coldPredecessor(input.scope, input.scope.intent.selection.threadId) : undefined;
        if (input.scope.intent.selection.kind === 'resume' && cold === undefined) return undefined;
        step = 'staging';
        const staged = await stage(input, approved, model, cold);
        if (staged === undefined) return undefined;
        const selection = codexConductorRuntimeSelection(staged.binding);
        step = 'session';
        const connected = await session(staged, input.scope, model, staged.plan, selection.method === 'thread/start'
          ? { kind: 'start', params: selection.params } : { kind: 'resume', params: selection.params }, emit, signal);
        // a connected trial still needs independently rechecked head, adopted application owner and exact terminal proof
        if (trial !== undefined && connected !== undefined && input.scope.current() === true) trialStaged.set(input.scope.agentId, staged);
        ready = connected !== undefined;
        return connected;
      } catch { return undefined; }
      finally {
        // keep startup failures diagnosable without exposing private paths, account data or conversation text
        if (!ready) console.warn('codex conductor startup refused', step);
      }
    },
    // recover only this protected owner; source or cut uncertainty never offers a fresh allocation
    async attach(input: Parameters<CodexConductorRoleProvider['attach']>[0], emit: (event: StructuredEvent) => void) {
      let observed: Owned | undefined;
      let stage: 'scope' | 'holder' | 'sandbox' | 'installation' | 'sources' | 'session' = 'scope';
      let process: StructuredProcess<CodexConductorHolderRef> | undefined;
      try {
        if (input.signal.aborted || input.model === undefined || authority(input.scope) === undefined) return undefined;
        stage = 'holder';
        observed = owned(input.scope, input.scope.holder);
        const { binding } = descriptorOf(observed.allocation, instanceId);
        const oldMode = binding.descriptor.roleLaunch?.policy.scope.sandboxed !== false;
        stage = 'sandbox';
        // a configured mode change never spends an observer lease against the old sealed policy
        if (oldMode !== (input.scope.sandboxed !== false)
            || services?.production !== undefined && oldMode !== (services.production.sandboxed?.() !== false)) return undefined;
        const toolMode = binding.descriptor.roleLaunch?.toolMode;
        const plan = toolMode === undefined ? undefined : launchPlan(input.scope, input.model, observed.allocation.directory, toolMode);
        stage = 'installation';
        const installed = await observeInstallation();
        // distinguish unavailable installation evidence from drift in an observed source
        if (installed === undefined) return undefined;
        stage = 'sources';
        // old pinned package or helper drift cannot use a previously selected managed view
        if (plan === undefined || input.signal.aborted || !live(observed.physical, observed.head)
            || !isDeepStrictEqual(installed.sources.program, binding.descriptor.containment.program)
            || !isDeepStrictEqual(installed.sources.helper, binding.descriptor.containment.helper)
            || !isDeepStrictEqual(installed.sources.credentialDirectory, binding.descriptor.containment.credentialDirectory)) return undefined;
        stage = 'session';
        process = await session({ reference: observed.reference, binding, allocation: observed.allocation }, input.scope,
          input.model, plan, { kind: 'attach', threadId: input.scope.conversation }, emit, input.signal);
        return process;
      } catch { return undefined; }
      finally {
        observed?.headOptions.key.fill(0);
        // expose only a fixed recovery stage without private selectors or error text
        if (process === undefined) console.warn('codex conductor attach refused', stage);
      }
    },
    // require a clean immutable pool view for a positive no-effect or prove a real known process
    async recover(scope: CodexConductorProviderScope, retirement?: CodexConductorRetirement): Promise<CodexConductorProviderRecovery> {
      let observed: Owned | undefined;
      try {
        parent();
        const intent = codexConductorStartupIntent(scope.intent);
        if (intent === undefined || !id.test(scope.agentId) || scope.current() !== true) return { state: 'unknown' };
        if (scope.holder === undefined) {
          // a retirement selector can never discharge an ownerless intent
          if (retirement !== undefined) return { state: 'unknown' };
          // only a positively unreleased bound startup can discharge its original allocation
          if (intent.binding !== undefined) return releaseStartupCharge(scope, intent)
            ? { state: 'no-effect', attemptId: intent.attemptId } : { state: 'unknown' };
          // unbound intent has no sealed original place and still needs its current registry entry
          scopedPlace(scope);
          let inventory = pool.allocations();
          // only a signed creator that can no longer publish may release its exact unbound charge
          if (inventory.ok) {
            const prior = inventory.value.find(row => row.allocation.request.ownerAgentId === scope.agentId
              && row.allocation.request.generation === intent.attemptId);
            if (prior?.unbound === true && !prior.retired && releaseAbandonedReservation(scope, intent, prior.allocation)) inventory = pool.allocations();
          }
          // keep any occupied reservation or already bound use of this exact generation fenced
          return inventory.ok && !inventory.value.some(row => row.allocation.request.ownerAgentId === scope.agentId
            && (!row.retired || row.unbound !== true && row.allocation.request.generation === intent.attemptId)) && scope.current() === true
            ? { state: 'no-effect', attemptId: intent.attemptId } : { state: 'unknown' };
        }
        observed = owned(scope, scope.holder, true, true);
        const conversation = observed.head.selected?.threadId;
        // a saved restart marker may recover only its exact cold owner
        if (retirement !== undefined) {
          const stored = codexConductorRetirement(retirement, observed.reference);
          return stored !== undefined && await releaseColdRestart(observed, stored, scope)
            ? { state: 'retired', holder: observed.reference, conversation } : { state: 'unknown' };
        }
        // an ordinary cold boot without a selection needs its own terminal receipt
        if (conversation === undefined && observed.head.scope.selection.method === 'thread/resume') {
          const { binding } = descriptorOf(observed.allocation, instanceId);
          const { selection } = binding.descriptor;
          // keep the exact retained thread for the next qualified resume
          if (selection.kind === 'resume' && selection.handoff !== undefined && selection.sandboxTransition === undefined
              && !unselectedModeCandidate(scope, binding, observed)) {
            return unselectedColdBoot(scope, observed, binding) && await retireInterruptedColdBoot(observed, scope, binding)
              ? { state: 'retired', holder: observed.reference, conversation: selection.threadId } : { state: 'unknown' };
          }
        }
        // only a settled terminal can discharge the recorded holder
        if (settledTerminal(observed) && scope.current() === true && releaseCharge(observed)) {
          return { state: 'retired', holder: observed.reference, ...(conversation === undefined ? {} : { conversation }) };
        }
        // a previous boot cannot have acknowledged shutdown, so independently settle the exact retained thread
        if (validCodexConductorThread(conversation) && await releaseRebooted(observed, conversation, scope)) {
          return { state: 'retired', holder: observed.reference, conversation };
        }
        // productive recovery still requires a current configuration and exact Place
        scopedPlace(scope);
        return observed.head.phase === 'effects-released' && validCodexConductorThread(conversation)
          && live(observed.physical, observed.head) && scope.current() === true
          ? { state: 'same-live', holder: observed.reference, conversation } : { state: 'unknown' };
      } catch { return { state: 'unknown' }; }
      finally { observed?.headOptions.key.fill(0); }
    },
    // a lost endpoint, inaccessible native process or terminal publication race is unknown
    async status(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope) {
      let observed: Owned | undefined;
      try {
        observed = owned(scope, holder);
        // physical accounting alone cannot report an owner retired
        if (settledTerminal(observed) && scope.current() === true) return 'retired';
        return live(observed.physical, observed.head) && scope.current() === true ? 'active' : 'unknown';
      } catch { return 'unknown'; }
      finally { observed?.headOptions.key.fill(0); }
    },
    // require the unchanged raw npm package-only footprint
    async inspectUpdateScope(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope, packageRoots: readonly string[]): Promise<CodexConductorUpdateScope> {
      return await inspectMutationScope(holder, scope, { packages: packageRoots });
    },
    // only the distinct managed publisher supplies its full mutation footprint
    async inspectManagedOmxUpdateScope(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope,
      footprint: CodexConductorManagedOmxFootprint): Promise<CodexConductorUpdateScope> {
      return validCodexConductorManagedOmxFootprint(footprint)
        ? await inspectMutationScope(holder, scope, { managed: { root: footprint.root, profile: footprint.profile } }) : 'unknown';
    },
    // explicit live replacement qualifies its successor while the original remains active
    async prepareLiveRestart(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope) {
      return await prepareRestart(holder, scope, { sourceKind: 'live' }) !== undefined;
    },
    // an explicit held recovery can request retirement without claiming native idle
    async prepareHeldRestart(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope, prior?: CodexConductorRetirement) {
      return (await prepareRestart(holder, scope, { sourceKind: 'held', prior }))?.retirement ?? false;
    },
    // ordinary reconnect still requires the exact same policy and a detached controller
    async prepareReconnectRestart(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope) {
      return (await prepareRestart(holder, scope))?.retirement ?? false;
    },
    // allow a new idle selector only after the exact old head advanced without a terminal request
    async refreshReconnectRetirement(holder: CodexConductorHolderRef, prior: CodexConductorRetirement, next: CodexConductorRetirement,
      scope: CodexConductorProviderScope): Promise<boolean> {
      let observed: Owned | undefined;
      try {
        observed = owned(scope, holder, true);
        const before = codexConductorRetirement(prior, observed.reference);
        const after = codexConductorRetirement(next, observed.reference);
        return before?.idle !== undefined && after?.idle !== undefined && before.idle.headRevision < after.idle.headRevision
          && unpublishedIdleRetirement(observed, before) && unpublishedIdleRetirement(observed, after)
          && live(observed.physical, observed.head) && terminalCurrent(observed)
          && isDeepStrictEqual(nativeIdle(observed), after.idle) && scope.current();
      } catch { return false; }
      finally { observed?.headOptions.key.fill(0); }
    },
    // an explicit configured mode change may prepare before the old controller detaches
    async prepareSandboxChange(holder: CodexConductorHolderRef | undefined, scope: CodexConductorProviderScope, target: boolean) {
      return (await prepareRestart(holder, scope, { target }))?.source;
    },
    // return only this exact role's durable terminal selector; no bytes are dispatched during prepare
    async prepareRetirement(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope) {
      let observed: Owned | undefined;
      try {
        observed = owned(scope, holder, true);
        // an already completed terminal also needs this exact marker for structured retirement settlement
        if (!settledTerminal(observed) && !terminalCurrent(observed)
            || scope.current() !== true) return undefined;
        return retirementSelector(observed);
      } catch { return undefined; }
      finally { observed?.headOptions.key.fill(0); }
    },
    // settle an admitted Close without publishing a terminal request or qualifying a successor
    async settleClosedHolder(holder: CodexConductorHolderRef, proof: CodexConductorRetirement, scope: CodexConductorProviderScope): Promise<boolean> {
      let observed: Owned | undefined;
      try {
        observed = owned(scope, holder, true);
        const selected = codexConductorRetirement(proof, observed.reference);
        const { head, owner, headOptions } = observed;
        // an old checkpoint must still authenticate to this exact holder and head
        if (selected === undefined || !isDeepStrictEqual(retirementSelector(observed, selected.idle, selected.heldRevision), selected)
            || selected.idle !== undefined && selected.idle.headRevision > head.revision) return false;
        // a signed terminal transition can only settle its original request
        if (head.phase === 'retiring' && (selectCodexConductorRuntimeRetirement({
          directory: owner, key: headOptions.key, scope: headOptions.scope, head })?.nonce !== nonce(observed, selected.idle, selected.heldRevision)
            || !isDeepStrictEqual(head.terminal?.idle, selected.idle))) return false;
        return settledTerminal(observed) && scope.current() && releaseCharge(observed, 'closed-holder');
      } catch { return false; }
      finally { observed?.headOptions.key.fill(0); }
    },
    // publish a signed non-effect terminal handoff, then independently verify physical settlement
    async retire(holder: CodexConductorHolderRef, proof: CodexConductorRetirement, scope: CodexConductorProviderScope) {
      let observed: Owned | undefined;
      try {
        observed = owned(scope, holder, true);
        const selected = codexConductorRetirement(proof, observed.reference);
        const idle = selected?.idle;
        const heldRevision = selected?.heldRevision;
        const marker = nonce(observed, idle, heldRevision);
        // a copied checksum for another holder never names this owner's terminal mutation
        if (selected?.receiptSha256 !== createHash('sha256').update(marker).digest('hex') || scope.current() !== true) return false;
        // restart requests must settle cold custody before releasing the console checkpoint
        const release = async (owner: Owned): Promise<boolean> => idle === undefined && heldRevision === undefined
          ? releaseCharge(owner) : await releaseColdRestart(owner, selected, scope);
        if (settledTerminal(observed) || idle !== undefined && rebooted(observed.physical, observed.head) !== undefined) return await release(observed);
        const owner = observed;
        // require an exact legacy request before migrating a pending older terminal publication
        if (owner.head.phase === 'retiring' && (selectCodexConductorRuntimeRetirement({
          directory: owner.owner, key: owner.headOptions.key, scope: owner.head.scope, head: owner.head })?.nonce !== marker
            || !isDeepStrictEqual(idle, owner.head.terminal?.idle))) return false;
        // reprove the held rollout after publishing the retry marker and before signing
        if (heldRevision !== undefined) {
          const { binding } = descriptorOf(owner.allocation, instanceId, scopedPlace(scope));
          const current = (): boolean => scope.current() && scope.heldRetirementCurrent?.() === true
            && isDeepStrictEqual(inspect(owner.headOptions), owner.head) && terminalCurrent(owner) && heldStopCurrent(owner, heldRevision);
          const threadId = owner.head.selected?.threadId;
          if (!validCodexConductorThread(threadId) || !current() || !await heldColdSource(owner, binding, scope, threadId, current)) return false;
        }
        // publish the fence and nonce together without borrowing any productive controller capability
        if (owner.bootHolder !== undefined) {
          const { binding } = descriptorOf(owner.allocation, instanceId);
          // the old host can consume its exact terminal tuple without creating a first controller
          if (!requestCodexConductorUnselectedRetirement(owner.headOptions, owner.head, owner.bootHolder, marker, head => {
            const current = physical(owner.allocation, binding);
            const bootHolder = unselectedBootHolder(current, binding, head);
            return bootHolder !== undefined && isDeepStrictEqual(bootHolder, owner.bootHolder)
              && scope.current() === true && terminalCurrent({ ...owner, bootHolder, physical: current });
          })) return false;
        } else if (!requestCodexConductorAdmissionRetirement(owner.headOptions, owner.head, marker, () => {
          // recheck the approved idle cut under the exact admission revision lock
          if (!scope.current() || !terminalCurrent(owner)) return false;
          // explicit recovery cannot retire a different held cut or a live controller
          if (heldRevision !== undefined) return scope.heldRetirementCurrent?.() === true && heldStopCurrent(owner, heldRevision);
          if (idle === undefined || owner.head.phase === 'retiring') return true;
          const latest = nativeIdle(owner);
          return isDeepStrictEqual(latest, idle);
        }, idle)) return false;
        const deadline = performance.now() + 5000;
        // this bounds metadata polling only and never kills a process after a lost receipt
        while (performance.now() < deadline && scope.current() === true) {
          await new Promise<void>(resolve => setTimeout(resolve, 40));
          try {
            const current = owned(scope, holder, true);
            try {
              // do not reduce the charge before terminal settlement
              if (settledTerminal(current) && scope.current() === true) return await release(current);
            } finally { current.headOptions.key.fill(0); }
          } catch { /* preserve a transition with incomplete evidence */ }
        }
        return false;
      } catch { return false; }
      finally { observed?.headOptions.key.fill(0); }
    },
    // history ownership comes only from the selected signed holder and actual retained terminal state
    async locateConversation(scope: CodexConductorProviderScope, threadId: string) {
      let observed: Owned | undefined;
      try {
        if (!validCodexConductorThread(threadId)) return false;
        // a retired structured record no longer needs to carry a runnable holder selector
        if (scope.holder === undefined) {
          // a new startup intent needs positive cold custody rather than a read-only history location
          if (scope.intent?.selection.kind === 'resume' && scope.intent.binding === undefined) {
            return (await coldPredecessor(scope, threadId)) !== undefined && scope.current() === true;
          }
          const place = scopedPlace(scope);
          const inventory = pool.allocations();
          if (!inventory.ok) return false;
          let matches = 0;
          // retained status does not grant the rollout, model or journals to a new writer
          for (const { allocation, retired, unbound } of inventory.value) {
            if (allocation.request.ownerAgentId !== scope.agentId || !retired || unbound === true
                || scope.intent?.binding !== undefined && allocation.id !== scope.intent.binding.allocationId) continue;
            const { binding, owner } = descriptorOf(allocation, instanceId);
            if (binding.descriptor.scope.placeId !== place.id) continue;
            descriptorOf(allocation, instanceId, place);
            const source = headOptions(allocation, binding);
            try {
              const state = inspect(source);
              // a released previous boot retains the same read-only conversation custody
              if (state.selected?.threadId !== threadId) continue;
              const sourceHolder = physical(allocation, binding);
              // the retired pool entry still needs its original physical terminal evidence
              if (!settledTerminal({ physical: sourceHolder, head: state, owner, headOptions: source })
                  && rebooted(sourceHolder, state) === undefined) continue;
              if (scope.current() !== true) return false;
              // a second verified match needs lineage selection outside this reader's key lifetime
              if (++matches === 2) break;
            } finally { source.key.fill(0); }
          }
          return (matches === 1 || matches === 2 && await coldPredecessor(scope, threadId) !== undefined) && scope.current() === true;
        }
        observed = owned(scope, scope.holder);
        return observed.head.selected?.threadId === threadId && scope.current() === true
          && (settledTerminal(observed) || live(observed.physical, observed.head) || held(observed.physical, observed.head));
      } catch { return false; }
      finally { observed?.headOptions.key.fill(0); }
    },
    // close only this parent's capability and memory; the persistent owner is independently supervised
    close() {
      if (closed) return;
      closed = true;
      // erase only this parent's retained controller capabilities, never its independent host processes
      for (const dispose of [...controllers]) dispose();
      watchOwners.clear();
      trialStaged.clear();
      trialBoots.clear();
      pool.close();
      master.fill(0);
    },
  });
}
