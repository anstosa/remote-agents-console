import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { AdapterConfigs } from '../adapters/types.js';
import { NativeCodexHostEvidence } from '../adapters/native-codex-host-evidence.js';
import { NativeCodexManifestDiscovery } from '../adapters/native-codex-manifest.js';
import { NativeQuestionCompatibilityService } from '../agent-compatibility/service.js';
import { createNativeQuestionInstalledContext } from '../agent-compatibility/manifest.js';
import type { NativeQuestionKind, NativeQuestionLaunchContext } from '../agent-compatibility/contracts.js';
import { isObject, type HolderHello } from './structured.js';
import { serverCheckout } from '../workspaces/server-checkout.js';
import { readBounded } from '../settings/files.js';
import { NativeAnswerJournal } from './native-answer-journal.js';
import { NativeCodexCanary } from './native-codex-canary.js';
import { NativeCanaryHolderJournal } from './native-canary-holder.js';
import type { HolderWindows, NativeCodexRuntime } from './structured-agents.js';

export type NativeCodexComposition = NativeCodexRuntime & { canary: NativeCodexCanary };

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
export function buildNativeCodexRuntime(windows: HolderWindows, configs: AdapterConfigs): NativeCodexComposition | undefined {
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
    try { evidence = new NativeCodexHostEvidence(windows, configs); } catch { /* installed admission remains unavailable */ }
    const discovery = evidence === undefined ? undefined : new NativeCodexManifestDiscovery({ evidence, identityKey, hostBridgeIdentity: evidence.bridgeIdentity });
    // use the same executable inspection for metadata, canary and ordinary launches
    const executable = async (hello: Parameters<NativeCodexHostEvidence['inspectChild']>[0]) => {
      if (evidence === undefined || discovery === undefined) throw new Error('Native compatibility probe unavailable');
      return discovery.executableIdentities(await evidence.inspectChild(hello));
    };
    // inspect effective metadata on the same initialized app-server connection
    const actualRuntime = async (kind: NativeQuestionKind, context: NativeQuestionLaunchContext, hello: HolderHello, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>) => {
      if (evidence === undefined || discovery === undefined) throw new Error('Native compatibility probe unavailable');
      return discovery.fromObservation(kind, context, await evidence.collectLive(kind, context, hello, initialized, request));
    };
    const retained = new NativeCanaryHolderJournal(join(checkout, '.data', 'native-questions'), identityKey);
    const canary = new NativeCodexCanary(windows, configs, journal, async (hello, manifest) => {
      const actual = await executable(hello);
      return actual.hostExecutableContent === manifest.dependencies.hostExecutableContent && actual.hostExecutableEntrypoint === manifest.dependencies.hostExecutableEntrypoint;
    }, async (challenge, context, hello, initialized, request) => {
      const actual = createNativeQuestionInstalledContext(await actualRuntime(challenge.kind, context, hello, initialized, request), challenge.kind);
      return actual.installedGeneration === challenge.installedGeneration && actual.contextClass === challenge.contextClass;
    }, retained);
    const compatibility = new NativeQuestionCompatibilityService({ storeDirectory: join(checkout, '.data', 'native-questions'), discovery: discovery ?? { discover: async () => { throw new Error('Native compatibility probe unavailable'); } }, canary, retainedProofIds: () => retainedHolderProofs(checkout) });
    return { compatibility, journal, canary, verifyChild: async (proof, hello) => await compatibility.verifySpawnedExecutable(proof, await executable(hello)), verifyRuntime: async (proof, context, hello, initialized, request) => await compatibility.verifySpawnedManifest(proof, await actualRuntime(proof.kind, context, hello, initialized, request)) };
  } catch {
    // a missing verified host source disables native admission, not the rest of the console
    return undefined;
  }
}
