import type { NativeCodexComposition } from '../../src/transports/native-codex-runtime.js';
import type { NativeQuestionKind, NativeQuestionLaunchContext, NativeQuestionReadiness } from '../../src/agent-compatibility/contracts.js';

// only simulated launch services use this fixture; a real holder still needs a full admission
export function nativeReadinessFixture(check: (kind: NativeQuestionKind, context: NativeQuestionLaunchContext) => Promise<NativeQuestionReadiness> = async kind => ({ state: 'ready', kind, generationId: 'gen_fixture', proofId: 'proof_fixture', contextId: 'ctx_fixture', provedAt: '2026-12-05T00:00:00.000Z' })): NativeCodexComposition {
  return { compatibility: { readiness: check } as never, journal: {} as never, canary: {} as never, verifyChild: async () => false, verifyRuntime: async () => false };
}
