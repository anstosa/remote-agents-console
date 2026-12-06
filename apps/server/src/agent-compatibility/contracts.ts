import type { NativeLaunchSecurity } from '../launch/options-types.js';

export const nativeQuestionKinds = ['codex', 'omx'] as const;
export type NativeQuestionKind = typeof nativeQuestionKinds[number];

export const nativeQuestionDependencyDimensions = [
  'hostExecutableContent',
  'hostExecutableEntrypoint',
  'appServerProtocol',
  'appServerSchema',
  'effectiveFeatureSurface',
  'holderProtocol',
  'structuredClient',
  'requestIdentity',
  'answerJournal',
  'adapterLaunch',
  'reconciliation',
  'hostBridge',
  'childEnvironmentSanitizationPolicy'
] as const;
export type NativeQuestionDependencyDimension = typeof nativeQuestionDependencyDimensions[number];

export const nativeQuestionContextDimensions = [
  'accountStateRoot',
  'home',
  'codexHome',
  'profile',
  'configLayers',
  'cwd',
  'projectTrust',
  'repoLocalConfig',
  'instructions',
  'interactionMode',
  'modelFamily',
  'reasoningEffort'
] as const;
export type NativeQuestionContextDimension = typeof nativeQuestionContextDimensions[number];

export const nativeQuestionOmxDimensions = [
  'plugin',
  'pluginSource',
  'pluginTrust',
  'pluginLoadState',
  'hook',
  'hookSourcePath',
  'skill',
  'skillSourcePath',
  'activationReceiptContract',
  'nativeSkillInputContract'
] as const;
export type NativeQuestionOmxDimension = typeof nativeQuestionOmxDimensions[number];

export type OpaqueCompatibilityIdentity = string;
export type NativeQuestionIdentitySet<Dimension extends string> = Readonly<Record<Dimension, OpaqueCompatibilityIdentity>>;

export type NativeQuestionLaunchContext = Readonly<{
  cwd: string;
  interactionMode: 'default';
  profile?: string;
  model?: string;
  reasoningEffort?: string;
  security?: Readonly<NativeLaunchSecurity>;
}>;

export type NativeQuestionDiscovery = Readonly<{
  schemaVersion: 1;
  kind: NativeQuestionKind;
  dependencies: NativeQuestionIdentitySet<NativeQuestionDependencyDimension>;
  context: NativeQuestionIdentitySet<NativeQuestionContextDimension>;
  omx?: NativeQuestionIdentitySet<NativeQuestionOmxDimension>;
  diagnostics?: Readonly<{
    runtimeVersion?: string;
    omxVersion?: string;
  }>;
}>;

export type NativeQuestionManifest = Readonly<{
  schemaVersion: 1;
  equivalenceVersion: 'native-question-exact-v1';
  kind: NativeQuestionKind;
  dependencies: NativeQuestionIdentitySet<NativeQuestionDependencyDimension>;
  context: NativeQuestionIdentitySet<NativeQuestionContextDimension>;
  omx?: NativeQuestionIdentitySet<NativeQuestionOmxDimension>;
}>;

export type NativeQuestionInstalledContext = Readonly<{
  manifest: NativeQuestionManifest;
  installedGeneration: string;
  contextClass: string;
}>;

// assign the conservative exact rule to every reviewed dimension
function exactEquivalence<Dimension extends string>(dimensions: readonly Dimension[]): Readonly<Record<Dimension, 'exact'>> {
  return Object.freeze(Object.fromEntries(dimensions.map(dimension => [dimension, 'exact'])) as Record<Dimension, 'exact'>);
}

export const nativeQuestionEquivalence = Object.freeze({
  version: 'native-question-exact-v1' as const,
  rule: 'exact' as const,
  dependencyDimensions: nativeQuestionDependencyDimensions,
  contextDimensions: nativeQuestionContextDimensions,
  omxDimensions: nativeQuestionOmxDimensions,
  rules: Object.freeze({
    dependencies: exactEquivalence(nativeQuestionDependencyDimensions),
    context: exactEquivalence(nativeQuestionContextDimensions),
    omx: exactEquivalence(nativeQuestionOmxDimensions)
  })
});

export type NativeQuestionReason =
  | 'validation_required'
  | 'installed_context_changed'
  | 'compatibility_probe_unavailable'
  | 'compatibility_store_unavailable'
  | 'validation_unavailable'
  | 'validation_cancelled'
  | 'native_question_canary_failed'
  | 'omx_activation_unverified';

export type NativeQuestionAdmissionReadiness =
  | Readonly<{
    state: 'ready';
    kind: NativeQuestionKind;
    installedGeneration: string;
    proofId: string;
    contextClass: string;
    provedAt: string;
  }>
  | Readonly<{
    state: 'needs-validation' | 'incompatible' | 'unavailable';
    reason: NativeQuestionReason;
  }>;

export type NativeQuestionReadiness =
  | Readonly<{
    state: 'ready';
    kind: NativeQuestionKind;
    generationId: string;
    proofId: string;
    contextId: string;
    provedAt: string;
  }>
  | Readonly<{
    state: 'needs-validation' | 'incompatible' | 'unavailable';
    reason: NativeQuestionReason;
  }>;

export type NativeQuestionProcessCompatibility = Readonly<{
  kind: NativeQuestionKind;
  processLaunchGeneration: string;
  processProofId: string;
  contextClass: string;
  admittedAt: string;
}>;

export type NativeQuestionCanaryAuthority = Readonly<{
  console: false;
  mcp: false;
  worker: false;
  conductor: false;
  arbitraryPrompt: false;
  attachments: false;
  permissionGrant: false;
}>;

export type NativeQuestionCanaryProcessCompatibility = NativeQuestionProcessCompatibility & Readonly<{
  role: 'compatibility';
  canaryInvocationId: string;
  authority: NativeQuestionCanaryAuthority;
}>;

export type NativeQuestionCanaryChallenge = Readonly<{
  contractVersion: 'native-question-canary-v1';
  invocationId: string;
  kind: NativeQuestionKind;
  installedGeneration: string;
  contextClass: string;
  manifest: NativeQuestionManifest;
  answerRecovery: 'no-resend';
}>;

export type NativeQuestionCanaryLaunchGate = Readonly<{
  consume(): Promise<NativeQuestionCanaryProcessCompatibility>;
}>;

export type NativeQuestionOmxActivationReceipt = Readonly<{
  origin: 'native-plugin-hook-completion';
  source: 'plugin';
  event: 'userPromptSubmit';
  status: 'completed';
  trustedDiscovery: true;
  typedNativeSkillInput: true;
  pluginIdentity: string;
  pluginSourceIdentity: string;
  pluginTrustIdentity: string;
  pluginLoadStateIdentity: string;
  hookIdentity: string;
  hookSourcePathIdentity: string;
  skillIdentity: string;
  skillSourcePathIdentity: string;
  activationReceiptContractIdentity: string;
  nativeSkillInputContractIdentity: string;
  runtimeProcessProofId: string;
  threadIdentity: string;
  turnIdentity: string;
  canaryInvocationId: string;
  installedGeneration: string;
  contextClass: string;
}>;

export type NativeQuestionVerifiedCanary = Readonly<{
  outcome: 'verified';
  contractVersion: 'native-question-canary-v1';
  invocationId: string;
  kind: NativeQuestionKind;
  installedGeneration: string;
  contextClass: string;
  runtimeProcessProofId: string;
  threadIdentity: string;
  turnIdentity: string;
  requestIdentity: string;
  pendingWithoutDeadline: true;
  replayedExactRequest: true;
  explicitOperatorAnswer: true;
  matchingResolution: true;
  turnSettled: true;
  holderRetained: true;
  childOutsideTmux: true;
  answerRecovery: 'no-resend';
  activationReceipt?: NativeQuestionOmxActivationReceipt;
}>;

export type NativeQuestionCanaryResult =
  | NativeQuestionVerifiedCanary
  | Readonly<{ outcome: 'cancelled' }>
  | Readonly<{
    outcome: 'failed';
    reason: 'native_question_canary_failed' | 'omx_activation_unverified' | 'validation_unavailable';
  }>;

export interface NativeQuestionDiscoverySource {
  discover(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<unknown>;
}

export interface NativeQuestionCanaryRunner {
  run(challenge: NativeQuestionCanaryChallenge, launch: NativeQuestionCanaryLaunchGate, context: NativeQuestionLaunchContext): Promise<NativeQuestionCanaryResult>;
}
