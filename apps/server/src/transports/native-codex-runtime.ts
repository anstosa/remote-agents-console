import { createHash } from 'node:crypto';
import { observedInstallationRoots } from '../agent-updates/automation-scope.js';
import { join } from 'node:path';
import type { AdapterConfigs } from '../adapters/types.js';
import { NativeCodexHostEvidence } from '../adapters/native-codex-host-evidence.js';
import { HostBridgeBuildMismatchError } from '../adapters/host-runtime.js';
import { NativeQuestionDiscoveryProblem } from '../agent-compatibility/contracts.js';
import { NativeCodexManifestDiscovery } from '../adapters/native-codex-manifest.js';
import { directNativeWorkflowDiscovery } from '../adapters/native-omx-hooks.js';
import { NativeQuestionCompatibilityService } from '../agent-compatibility/service.js';
import { NativeHookTrustService } from '../agent-compatibility/hook-trust.js';
import type { NativeQuestionKind, NativeQuestionLaunchContext } from '../agent-compatibility/contracts.js';
import { isObject, type HolderHello } from './structured.js';
import { serverCheckout } from '../workspaces/server-checkout.js';
import { readBounded } from '../settings/files.js';
import { NativeAnswerJournal } from './native-answer-journal.js';
import type { HolderWindows, NativeCodexRuntime } from './structured-agents.js';

export type NativeCodexComposition = NativeCodexRuntime;

// retain all persisted native holder proofs; ambiguous records prohibit pruning
async function retainedHolderProofs(checkout: string): Promise<ReadonlySet<string>> {
  const raw = await readBounded(join(checkout, '.data', 'structured-agents.json'), true, true, 2 * 1024 * 1024);
  const records: unknown = raw === undefined ? [] : JSON.parse(raw);
  if (!Array.isArray(records)) throw new Error('Native holder references unavailable');
  const retained = new Set<string>();
  // do not infer that an unreadable or malformed native holder has exited
  for (const record of records) {
    if (!isObject(record)) throw new Error('Native holder references unavailable');
    if (record.kind !== 'codex' && record.kind !== 'omx' || record.holder === undefined) continue;
    if (!isObject(record.holder) || !isObject(record.holder.nativeProof) || typeof record.holder.nativeProof.processProofId !== 'string' || !/^proof_[a-f0-9]{24}$/u.test(record.holder.nativeProof.processProofId)) throw new Error('Native holder references unavailable');
    retained.add(record.holder.nativeProof.processProofId);
  }
  return retained;
}

// compose one shared private compatibility service; unavailable evidence must not prevent RAC boot
export function buildNativeCodexRuntime(windows: HolderWindows, configs: AdapterConfigs, autoTrustHooks = false): NativeCodexComposition | undefined {
  const secret = process.env.RAC_SESSION_SECRET;
  if (secret === undefined || secret.length < 16) return undefined;
  try {
    const checkout = serverCheckout();
    // derive a stable private identity key without persisting or exposing new credentials
    const identityKey = createHash('sha256').update('rac-native-question-manifest-v1\0').update(secret).digest();
    const journal = new NativeAnswerJournal(checkout);
    // retire legacy plaintext on startup even when no new answer is submitted
    void journal.list().catch(() => { console.warn('[native-questions] Answer journal unavailable; native answers remain fail-closed.'); });
    // installed discovery may fail during an update; surviving immutable proofs remain readable
    let evidence: NativeCodexHostEvidence | undefined;
    let unavailableReason: NativeQuestionDiscoveryProblem | undefined;
    try { evidence = new NativeCodexHostEvidence(windows, configs); } catch (error) {
      // preserve admission failure and existing immutable reattachment without exposing private paths
      if (error instanceof HostBridgeBuildMismatchError) unavailableReason = new NativeQuestionDiscoveryProblem('host_bridge_build_mismatch');
    }
    const discovery = evidence === undefined ? undefined : new NativeCodexManifestDiscovery({ evidence, identityKey, hostBridgeIdentity: evidence.bridgeIdentity });
    // use the same executable inspection for metadata and ordinary launches
    const executable = async (hello: Parameters<NativeCodexHostEvidence['inspectChild']>[0]) => {
      if (evidence === undefined || discovery === undefined) throw new Error('Native compatibility probe unavailable');
      return discovery.executableIdentities(await evidence.inspectChild(hello));
    };
    // inspect effective metadata on the same initialized app-server connection
    const actualRuntime = async (kind: NativeQuestionKind, context: NativeQuestionLaunchContext, hello: HolderHello, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>) => {
      if (evidence === undefined || discovery === undefined) throw new Error('Native compatibility probe unavailable');
      const manifest = discovery.fromObservation(kind, context, await evidence.collectLive(kind, context, hello, initialized, request));
      const capabilities = await evidence.featureCapabilities(initialized, context.cwd, request);
      return { manifest, capabilities };
    };
    // new direct launches cannot prove genuine OMX root authority; old immutable proofs remain readable
    const compatibility = new NativeQuestionCompatibilityService({ storeDirectory: join(checkout, '.data', 'native-questions'), discovery: discovery === undefined ? { discover: async () => { throw unavailableReason ?? new Error('Native compatibility probe unavailable'); } } : directNativeWorkflowDiscovery(discovery), retainedProofIds: () => retainedHolderProofs(checkout) });
    const hookTrust = evidence === undefined ? undefined : new NativeHookTrustService(evidence, autoTrustHooks);
    return {
      compatibility,
      journal,
      ...(hookTrust === undefined ? {} : { hookTrust }),
      verifyChild: async (proof, hello) => {
        // only the exact inspected child may supply installation evidence
        if (evidence === undefined || discovery === undefined) return false;
        const process = await evidence.inspectChild(hello);
        // bind the installation to the same executable inspection already verified for launch
        if (!await compatibility.verifySpawnedExecutable(proof, discovery.executableIdentities(process))) return false;
        const installationRoots = observedInstallationRoots(proof.kind, process.entrypoint.path, process.nativeExecutable.path);
        return installationRoots === undefined ? true : { installationRoots };
      },
      verifyRuntime: async (proof, context, hello, initialized, request) => await compatibility.verifySpawnedManifest(proof, (await actualRuntime(proof.kind, context, hello, initialized, request)).manifest),
      // optional rows are returned only after the same exact child passes mandatory admission
      verifyRuntimeCapabilities: async (proof, context, hello, initialized, request) => {
        const actual = await actualRuntime(proof.kind, context, hello, initialized, request);
        // optional discovery never weakens mandatory manifest verification
        if (!await compatibility.verifySpawnedManifest(proof, actual.manifest)) return false;
        return { admitted: true, capabilities: actual.capabilities };
      },
      // old holders keep their immutable proof while optional rows are re-read on that exact child
      verifyReattachedCapabilities: async (proof, hello, version, cwd, request) => {
        if (evidence === undefined || !await compatibility.verifyLiveProof(proof)) return undefined;
        // executable identity prevents capability reuse by a replacement child
        if (!await compatibility.verifySpawnedExecutable(proof, await executable(hello))) return undefined;
        return await evidence.featureCapabilities(version === undefined ? {} : { version }, cwd, request);
      }
    };
  } catch {
    // a missing verified host source disables native admission, not the rest of the console
    return undefined;
  }
}
