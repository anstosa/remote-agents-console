import { createHash, randomUUID } from 'node:crypto';
import type { ManagedOmxNativeEvidence } from '../agent-updates/managed-omx-runtime.js';
import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AdapterConfigs } from '../adapters/types.js';
import { hostVisibleRepoRoot } from '../adapters/files.js';
import { NativeCodexHostEvidence } from '../adapters/native-codex-host-evidence.js';
import { NativeCodexManifestDiscovery, type NativeCodexHostEvidenceCollector } from '../adapters/native-codex-manifest.js';
import { nativeStockOmxLaunchContext, nativeStockOmxProcessSpec, type NativeStockOmxProcessSpec } from '../adapters/native-codex-launch.js';
import { NativeQuestionDiscoveryProblem, type NativeQuestionDiscoverySource, type NativeQuestionKind, type NativeQuestionLaunchContext } from '../agent-compatibility/contracts.js';
import { NativeHookTrustError, NativeHookTrustService, type NativeHookTrustEvidence, type NativeHookTrustSnapshot } from '../agent-compatibility/hook-trust.js';
import { parseNativeQuestionLaunchContext } from '../agent-compatibility/manifest.js';
import { NativeQuestionCompatibilityService } from '../agent-compatibility/service.js';
import { readBounded } from '../settings/files.js';
import { serverCheckout } from '../workspaces/server-checkout.js';
import type { ModelSetting } from './structured.js';
import type { HolderWindows } from './structured-agents.js';
import { NativeAnswerJournal } from './native-answer-journal.js';
import { StockOmxConversationStore } from './stock-omx-conversation-store.js';
import { StockOmxHostCapture } from './stock-omx-host-capture.js';
import { StockOmxOwnerLifecycleService } from './stock-omx-owner-lifecycle.js';
import { StockOmxProvider, type StockOmxDeviceLoginQualification, type StockOmxSandboxProbeQualification, type StockOmxWorkflowCancelQualification } from './stock-omx-provider.js';
import type { StockOmxLifecycleObservation } from './stock-omx-observation.js';

const metadataRootPrefix = 'metadata-';
const metadataRootPattern = /^metadata-(?:retiring-)?[0-9a-f-]{36}$/u;
const metadataRootLimit = 16;
const metadataStorageLimit = 512 * 1024 * 1024;
const metadataEntryLimit = 8192;
const proofStoreDirectory = 'native-questions-stock-omx';
const conversationStoreDirectory = 'stock-omx-conversations';
const metadataStoreDirectory = 'stock-omx-metadata';

export type StockCheckoutIdentity = Readonly<{
  path: string;
  device: string;
  inode: string;
  uid: number;
}>;

export type StockOmxRuntimeOptions = Readonly<{
  autoTrustHooks?: boolean;
  // tests may supply independently observed directory identities without mounting aliases
  checkoutIdentity?: (path: string) => Promise<StockCheckoutIdentity | undefined>;
  // contained launches remain opt-in until the exact product recovery path is qualified
  containedLaunches?: boolean;
  // disposable qualification may drive authentication only on the committed sole holder
  qualifyDeviceLogin?: (context: StockOmxDeviceLoginQualification) => Promise<void>;
  // the separate no-model fixture can drive only the fixed native sandbox diagnostic
  qualifySandboxProbe?: (context: StockOmxSandboxProbeQualification) => Promise<void>;
  // retained-owner fixture may qualify only an exact interrupted workflow cancellation
  qualifyWorkflowCancel?: (context: StockOmxWorkflowCancelQualification) => Promise<void>;
  observeLifecycle?: (receipt: StockOmxLifecycleObservation) => void;
}>;

export type StockOmxRuntimeComposition = Readonly<{
  provider: StockOmxProvider;
  store: StockOmxConversationStore;
  lifecycle: StockOmxOwnerLifecycleService;
  capture: StockOmxHostCapture;
  compatibility: NativeQuestionCompatibilityService;
  manifest: NativeCodexManifestDiscovery;
  evidence: NativeCodexHostEvidence;
  journal: NativeAnswerJournal;
  metadata: NativeCodexHostEvidenceCollector;
  hookTrust: NativeHookTrustService;
}>;

type MetadataRootIdentity = Readonly<{ path: string; device: bigint; inode: bigint; uid: number }>;

// retain live immutable proof ids so compatibility pruning cannot strand holders
async function retainedStockProofs(checkout: string): Promise<ReadonlySet<string>> {
  const raw = await readBounded(join(checkout, '.data', 'structured-agents.json'), true, true, 2 * 1024 * 1024);
  const value: unknown = raw === undefined ? [] : JSON.parse(raw);
  // malformed persisted state prevents destructive proof pruning
  if (!Array.isArray(value)) throw new Error('Stock OMX holder references unavailable');
  const retained = new Set<string>();
  // retain only exact stock-holder proof references from persisted agents
  for (const item of value) {
    // an unreadable record makes proof pruning ambiguous
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('Stock OMX holder references unavailable');
    const row = item as { kind?: unknown; holder?: unknown };
    // unrelated records cannot retain or invalidate stock proof ids
    if (row.kind !== 'omx' || row.holder === undefined) continue;
    if (row.holder === null || typeof row.holder !== 'object' || Array.isArray(row.holder)) throw new Error('Stock OMX holder references unavailable');
    const holder = row.holder as { nativeProof?: { processProofId?: unknown }; stockOmx?: unknown };
    if (holder.stockOmx === undefined) continue;
    const proofId = holder.nativeProof?.processProofId;
    if (typeof proofId !== 'string' || !/^proof_[a-f0-9]{24}$/u.test(proofId)) throw new Error('Stock OMX holder references unavailable');
    retained.add(proofId);
  }
  return retained;
}

// observe one canonical checkout directory without following aliases or foreign ownership
async function observeCheckoutIdentity(path: string): Promise<StockCheckoutIdentity | undefined> {
  const uid = process.getuid?.();
  // stock roots require one server-owned canonical directory on both mount paths
  if (uid === undefined || !isAbsolute(path)) return undefined;
  try {
    const metadata = await lstat(path, { bigint: true });
    if (metadata.isSymbolicLink() || !metadata.isDirectory() || metadata.uid !== BigInt(uid) || await realpath(path) !== path) return undefined;
    return { path, device: metadata.dev.toString(), inode: metadata.ino.toString(), uid };
  } catch {
    // an absent or unreadable mount identity disables the opt-in composition
    return undefined;
  }
}

// compare two independently observed aliases for one exact directory inode
export function sameStockCheckoutIdentity(server: StockCheckoutIdentity | undefined, host: StockCheckoutIdentity | undefined): boolean {
  const uid = process.getuid?.();
  return uid !== undefined && server !== undefined && host !== undefined
    && server.uid === uid && host.uid === uid
    && server.device === host.device && server.inode === host.inode;
}

// create or reopen only the fixed private stock store below the host-visible checkout
async function conversationStore(checkout: string): Promise<StockOmxConversationStore> {
  const base = join(checkout, '.data', 'structured', conversationStoreDirectory);
  await mkdir(join(checkout, '.data', 'structured'), { recursive: true, mode: 0o700 });
  try {
    await mkdir(base, { mode: 0o700 });
    return await StockOmxConversationStore.create(base);
  } catch (error) {
    // only an existing exact private store may be reopened
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return await StockOmxConversationStore.open(base);
  }
}

// sum retained metadata without following links or permitting an unbounded walk
async function retainedMetadataBytes(root: string): Promise<number> {
  let bytes = 0;
  let entries = 0;
  const pending = [root];
  // inspect only the bounded private metadata namespace
  while (pending.length > 0) {
    const current = pending.pop()!;
    const children = await readdir(current, { withFileTypes: true });
    // excessive retained entries fail closed before another root is issued
    if (entries + children.length > metadataEntryLimit) throw new Error('Stock OMX metadata retention limit reached');
    entries += children.length;
    // never follow a retained link while accounting storage
    for (const child of children) {
      const path = join(current, child.name);
      const metadata = await lstat(path, { bigint: true });
      bytes += Number(metadata.size);
      if (bytes >= metadataStorageLimit) return bytes;
      if (metadata.isDirectory() && !metadata.isSymbolicLink()) pending.push(path);
    }
  }
  return bytes;
}

// retain failed roots for diagnosis while bounding count and total storage growth
class StockMetadataRootPool {
  private mutation = Promise.resolve();

  // bind every lease to one private server-owned namespace
  private constructor(private readonly base: MetadataRootIdentity) {}

  // create or verify the fixed private namespace without adopting foreign entries
  static async open(hostCheckout: string): Promise<StockMetadataRootPool> {
    const path = join(hostCheckout, '.data', 'structured', metadataStoreDirectory);
    await mkdir(path, { recursive: true, mode: 0o700 });
    const identity = await StockMetadataRootPool.identity(path);
    const metadata = await lstat(path, { bigint: true });
    // metadata roots remain private to the server uid
    if ((metadata.mode & 0o777n) !== 0o700n) throw new Error('Stock OMX metadata root is not private');
    return new StockMetadataRootPool(identity);
  }

  // run one operation and remove its exact root only after proved graceful retirement
  async run<T>(operation: (root: string) => Promise<T>): Promise<T> {
    const root = await this.allocate();
    const result = await operation(root.path);
    await this.remove(root);
    return result;
  }

  // keep inventory walks and cleanup on one queue while probes run concurrently
  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.mutation;
    this.mutation = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  // serialize allocation with cleanup so retained directories cannot disappear during accounting
  private async allocate(): Promise<MetadataRootIdentity> {
    return await this.serialize(async () => {
      const entries = await readdir(this.base.path, { withFileTypes: true });
      // every retained entry must be one pool-generated active, failed or retiring root
      if (entries.some(entry => !entry.isDirectory() || !metadataRootPattern.test(entry.name)) || entries.length >= metadataRootLimit
          || await retainedMetadataBytes(this.base.path) >= metadataStorageLimit) {
        throw new Error('Stock OMX metadata retention limit reached');
      }
      const path = join(this.base.path, `${metadataRootPrefix}${randomUUID()}`);
      await mkdir(path, { mode: 0o700 });
      return await StockMetadataRootPool.identity(path);
    });
  }

  // rename and re-prove the exact generated inode before recursive removal
  private async remove(root: MetadataRootIdentity): Promise<void> {
    await this.serialize(async () => {
      const current = await StockMetadataRootPool.identity(root.path);
      // only the exact allocated inode can enter cleanup
      if (!StockMetadataRootPool.same(current, root)) throw new Error('Stock OMX metadata root identity changed');
      const retiring = join(this.base.path, `${metadataRootPrefix}retiring-${randomUUID()}`);
      await rename(root.path, retiring);
      const moved = await StockMetadataRootPool.identity(retiring);
      // a swapped path is quarantined under its generated retiring name, never deleted
      if (!StockMetadataRootPool.same(moved, root)) throw new Error('Stock OMX metadata root identity changed');
      await rm(retiring, { recursive: true });
    });
  }

  // observe one exact private generated directory
  private static async identity(path: string): Promise<MetadataRootIdentity> {
    const uid = process.getuid?.();
    const metadata = await lstat(path, { bigint: true });
    // cleanup authority never follows a link or crosses uid/canonical boundaries
    if (uid === undefined || !isAbsolute(path) || await realpath(path) !== path || metadata.isSymbolicLink()
        || !metadata.isDirectory() || metadata.uid !== BigInt(uid)) throw new Error('Stock OMX metadata root identity unavailable');
    return { path, device: metadata.dev, inode: metadata.ino, uid };
  }

  // compare the immutable inode identity while permitting the verified retirement rename
  private static same(left: MetadataRootIdentity, right: MetadataRootIdentity): boolean {
    return left.device === right.device && left.inode === right.inode && left.uid === right.uid;
  }
}

// own normalized context selection and the generated root lease for every metadata operation
class StockMetadataCoordinator implements NativeCodexHostEvidenceCollector, NativeHookTrustEvidence {
  // share one pool between compatibility discovery and hook review or commit
  constructor(private readonly evidence: NativeCodexHostEvidence, private readonly configs: AdapterConfigs, private readonly hostCheckout: string, private readonly roots: StockMetadataRootPool, private readonly capture: StockOmxHostCapture) {}

  // collect one immutable compatibility observation through a fresh stock wrapper
  async collect(kind: NativeQuestionKind, contextValue: NativeQuestionLaunchContext): Promise<Awaited<ReturnType<NativeCodexHostEvidence['collectStock']>>> {
    if (kind !== 'omx') throw new Error('Stock OMX metadata context is invalid');
    // pass a settled trust refusal through the root lease so review retries do not exhaust it
    const result = await this.withSpec(contextValue, async (context, spec) => {
      try {
        return await this.evidence.collectStock(context, spec);
      } catch (error) {
        // evidence replaces the trust refusal if exact retirement or pane cleanup is unproved
        if (error instanceof NativeQuestionDiscoveryProblem && error.reason === 'omx_hook_trust_required') return error;
        throw error;
      }
    });
    // preserve the actionable discovery reason after the verified root is removed
    if (result instanceof NativeQuestionDiscoveryProblem) throw result;
    return result;
  }

  // use the same generated metadata root lease for immutable managed qualification
  async collectManaged(context: NativeQuestionLaunchContext, manifest: NativeCodexManifestDiscovery): Promise<ManagedOmxNativeEvidence> {
    return await this.withSpec(context, async (selected, spec) => {
      const { observation, version } = await this.evidence.collectManagedStock(selected, spec);
      return { manifest: manifest.fromObservation('omx', selected, observation), version };
    });
  }

  // build the same normalized launch selection for the incumbent direct codex broker
  async trustManaged(context: NativeQuestionLaunchContext, expectedReleaseProgram: string, authorize: () => boolean,
    arm: (selection: Readonly<Record<string, string>>) => Promise<boolean>): Promise<boolean> {
    return await this.withSpec(context, async (selected, spec) => await this.evidence.trustManagedStockTools(selected, spec, expectedReleaseProgram, authorize, arm));
  }

  // read hooks through a fresh stock wrapper and exact graceful retirement
  async hookTrustSnapshot(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeHookTrustSnapshot> {
    if (kind !== 'omx') throw new NativeHookTrustError('hook_trust_unavailable', 503);
    return await this.withSpec(context, async (selected, spec) => await this.evidence.stockHookTrustSnapshot(selected, spec));
  }

  // write reviewed hooks through a second fresh stock wrapper and exact retirement
  async trustReviewedHooks(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, reviewed: NativeHookTrustSnapshot, selectedKeys: readonly string[], authorize: () => boolean): Promise<NativeHookTrustSnapshot> {
    if (kind !== 'omx') throw new NativeHookTrustError('hook_trust_unavailable', 503);
    return await this.withSpec(context, async (selected, spec) => await this.evidence.trustReviewedStockHooks(selected, spec, reviewed, selectedKeys, authorize));
  }

  // use the same isolated metadata pool for automatic tooling trust
  async trustToolingHooks(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, enabled: () => boolean): Promise<number> {
    // skip unsupported or disabled selections before allocating a root
    if (kind !== 'omx' || !enabled()) return 0;
    return await this.withSpec(context, async (selected, spec) => {
      try {
        return await this.evidence.trustStockToolingHooks(selected, spec, enabled);
      } catch (error) {
        // a settled trust refusal must not retain its otherwise retired metadata root
        if (error instanceof NativeHookTrustError) return error;
        throw error;
      }
    }).then(result => {
      // restore the exact content-free refusal after the metadata root is reclaimed
      if (result instanceof NativeHookTrustError) throw result;
      return result;
    });
  }

  // reconstruct one exact launch selection before issuing a private generated root
  private async withSpec<T>(contextValue: NativeQuestionLaunchContext, operation: (context: NativeQuestionLaunchContext, spec: NativeStockOmxProcessSpec) => Promise<T>): Promise<T> {
    const context = parseNativeQuestionLaunchContext(contextValue);
    // reasoning effort cannot select an implicit model at this boundary
    if (context.reasoningEffort !== undefined && context.model === undefined) throw new Error('Stock OMX metadata context is invalid');
    const coordinate = this.spec(context, join(this.hostCheckout, '.data', 'structured', 'stock-omx-metadata-coordinate'));
    // reject context drift before allocating a quarantinable root
    if (!isDeepStrictEqual(nativeStockOmxLaunchContext(context.cwd, coordinate, context.security), context)) throw new Error('Stock OMX metadata context changed');
    // reject known-invalid workspaces before reserving a root while preserving the later owner check
    if (!await this.capture.workspaceEligible(context.cwd)) {
      console.warn('[native stock OMX metadata] Workspace must be canonical, owned by the launch user, and not group- or world-writable.');
      throw new Error('Stock OMX workspace is ineligible');
    }
    // allocate only after the read-only host preflight succeeds
    return await this.roots.run(async root => {
      const spec = this.spec(context, root);
      // generated roots must not affect the normalized compatibility selection
      if (!isDeepStrictEqual(nativeStockOmxLaunchContext(context.cwd, spec, context.security), context)) throw new Error('Stock OMX metadata context changed');
      return await operation(context, spec);
    });
  }

  // derive only stock-owned process arguments from one normalized context
  private spec(context: NativeQuestionLaunchContext, root: string): NativeStockOmxProcessSpec {
    const model: ModelSetting | undefined = context.model === undefined ? undefined : {
      model: context.model,
      ...(context.reasoningEffort === undefined ? {} : { effort: context.reasoningEffort }),
    };
    const security = context.security === undefined ? undefined : { ...context.security };
    return nativeStockOmxProcessSpec(this.configs, {
      omxRoot: root,
      hostCheckout: this.hostCheckout,
      ...(model === undefined ? {} : { model }),
      ...(security === undefined ? {} : { security }),
      ...(context.responseOrigin === undefined ? {} : { responseOrigin: context.responseOrigin }),
    });
  }
}

// build one dormant stock runtime; callers must explicitly attach its provider later
export async function buildStockOmxRuntime(
  windows: HolderWindows,
  configs: AdapterConfigs,
  options: StockOmxRuntimeOptions = {},
): Promise<StockOmxRuntimeComposition | undefined> {
  const secret = process.env.RAC_SESSION_SECRET;
  const checkout = serverCheckout();
  const hostCheckout = hostVisibleRepoRoot();
  // both visible paths must identify one canonical server-owned checkout inode
  if (secret === undefined || secret.length < 16 || hostCheckout === undefined) return undefined;
  const identity = options.checkoutIdentity ?? observeCheckoutIdentity;
  if (!sameStockCheckoutIdentity(await identity(checkout), await identity(hostCheckout))) return undefined;
  const identityKey = createHash('sha256').update('rac-stock-omx-manifest-v1\0').update(secret).digest();
  const store = await conversationStore(hostCheckout);
  const roots = await StockMetadataRootPool.open(hostCheckout);
  const capture = new StockOmxHostCapture();
  const evidence = new NativeCodexHostEvidence(windows, configs, { stockCapture: capture, stockContainedEnvironment: options.containedLaunches === true, stockMetadataCheckout: checkout });
  const metadata = new StockMetadataCoordinator(evidence, configs, hostCheckout, roots, capture);
  const manifest = new NativeCodexManifestDiscovery({ evidence: metadata, identityKey, hostBridgeIdentity: evidence.bridgeIdentity });
  const discovery: NativeQuestionDiscoverySource = manifest;
  const compatibility = new NativeQuestionCompatibilityService({
    storeDirectory: join(checkout, '.data', proofStoreDirectory),
    discovery,
    retainedProofIds: () => retainedStockProofs(checkout),
  });
  const hookTrust = new NativeHookTrustService(metadata, options.autoTrustHooks === true);
  const journal = new NativeAnswerJournal(checkout);
  const lifecycle = new StockOmxOwnerLifecycleService({
    windows,
    store,
    evidence,
    capture,
    specFor: (root, place) => nativeStockOmxProcessSpec(configs, {
      omxRoot: root,
      hostCheckout,
      ...(place.responseOrigin === undefined ? {} : { responseOrigin: place.responseOrigin }),
    }),
  });
  const provider = new StockOmxProvider({ configs, hostCheckout, store, compatibility, manifest, evidence, capture, journal, lifecycle,
    // managed checks share the exact provider selection, not a second ambient runtime
    collectManagedUpdate: context => metadata.collectManaged(context, manifest),
    ...(options.autoTrustHooks === true ? { hookTrust, trustManagedUpdate: (context, release, authorize, arm) => metadata.trustManaged(context, release, authorize, arm) } : {}),
    containedLaunches: options.containedLaunches === true,
    ...(options.qualifyDeviceLogin === undefined ? {} : { qualifyDeviceLogin: options.qualifyDeviceLogin }),
    ...(options.qualifySandboxProbe === undefined ? {} : { qualifySandboxProbe: options.qualifySandboxProbe }),
    ...(options.qualifyWorkflowCancel === undefined ? {} : { qualifyWorkflowCancel: options.qualifyWorkflowCancel }),
    ...(options.observeLifecycle === undefined ? {} : { observeLifecycle: options.observeLifecycle }) });
  return Object.freeze({ provider, store, lifecycle, capture, compatibility, manifest, evidence, journal, metadata, hookTrust });
}
