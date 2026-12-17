import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CodexConductorQualificationPorts } from '../app.js';
import { buildCodexConductorApplicationRuntime, type CodexConductorApplicationInstallation,
  type CodexConductorApplicationRuntime } from './codex-conductor-application-runtime.js';
import type { CodexConductorTrialStartupRefusal, CodexConductorTrialTargetObservation } from './codex-conductor-role-provider.js';
import { codexConductorProductionGates, type CodexConductorProductionGate } from './codex-conductor-target-qualification.js';
import { captureCodexConductorRootArtifact } from './codex-conductor-qualification-artifact.js';

export type CodexConductorTrialFailure = 'installation' | 'metadata' | 'trial-pool' | 'target-holder' | 'retirement' | 'root-artifact' | 'app-isolation';
export type CodexConductorTrialEvidence = Readonly<{
  schema: 'rac-codex-conductor-private-trial/v1';
  canEnableConductor: false;
  rootArtifactSha256: string;
  targetHolder?: Readonly<{ active: CodexConductorTrialTargetObservation; retired: CodexConductorTrialTargetObservation }>;
  targetStartupRefusal?: CodexConductorTrialStartupRefusal;
  targetHolderAttempted: boolean;
  notRun: readonly CodexConductorProductionGate[];
  refused?: CodexConductorTrialFailure;
}>;
type TrialPorts = Readonly<{
  builtRootCurrent(): boolean;
  signal: AbortSignal;
  installed: CodexConductorApplicationInstallation;
  application: CodexConductorQualificationPorts;
}>;

// return an explicit nonproductive result; this build cannot issue a full production lease
function incomplete(rootArtifactSha256: string, refused?: CodexConductorTrialFailure,
  targetHolder?: CodexConductorTrialEvidence['targetHolder'], targetHolderAttempted = targetHolder !== undefined,
  targetStartupRefusal?: CodexConductorTrialStartupRefusal): CodexConductorTrialEvidence {
  return Object.freeze({ schema: 'rac-codex-conductor-private-trial/v1', canEnableConductor: false, rootArtifactSha256,
    targetHolderAttempted, ...(refused === undefined ? {} : { refused }), ...(targetHolder === undefined ? {} : { targetHolder }),
    ...(targetStartupRefusal === undefined ? {} : { targetStartupRefusal }),
    notRun: Object.freeze(codexConductorProductionGates.filter(gate => !targetHolderAttempted || gate !== 'targetHolder')) });
}

// compare stable proof keys across the actual completed lifecycle without requiring the head revision to stand still
function sameTarget(active: CodexConductorTrialTargetObservation, retired: CodexConductorTrialTargetObservation): boolean {
  return active.phase === 'active' && retired.phase === 'retired' && active.agentId === retired.agentId
    && active.holderSha256 === retired.holderSha256 && active.descriptorSha256 === retired.descriptorSha256
    && active.nativeThreadIdSha256 === retired.nativeThreadIdSha256 && active.catalogSha256 === retired.catalogSha256
    && active.accountDigest === retired.accountDigest && active.effectivePolicySha256 === retired.effectivePolicySha256
    && active.packagedPolicySha256 === retired.packagedPolicySha256 && active.evidenceSha256 !== retired.evidenceSha256;
}

/** measure a real protected app startup and exact retirement, without starting Pi, inference, or public cutover */
export async function collectCodexConductorApplicationTargetHolder(input: TrialPorts): Promise<CodexConductorTrialEvidence> {
  const { application, signal, installed } = input;
  const rootArtifactSha256 = captureCodexConductorRootArtifact();
  // capture actual built bytes independently of the caller's config or app continuity fence
  const rootCurrent = () => {
    try { return input.builtRootCurrent() && captureCodexConductorRootArtifact() === rootArtifactSha256; }
    catch { return false; }
  };
  const { options, structured } = application;
  let metadata: CodexConductorApplicationRuntime | undefined;
  let runtime: CodexConductorApplicationRuntime | undefined;
  let agentId: string | undefined;
  let active: CodexConductorTrialTargetObservation | undefined;
  let retired: CodexConductorTrialTargetObservation | undefined;
  let startupRefusal: CodexConductorTrialStartupRefusal | undefined;
  let attempted = false;
  let phase: CodexConductorTrialFailure = 'installation';
  try {
    if (signal.aborted || !rootCurrent()) return incomplete(rootArtifactSha256, 'root-artifact');
    // running against a live structured-agent store must not accidentally select or retire its existing role
    if ((await structured.agents()).length !== 0) return incomplete(rootArtifactSha256, 'app-isolation');
    if (installed.qualificationPool === undefined || installed.qualificationAppPool === undefined || !options.allowModel(installed.model.model)) {
      return incomplete(rootArtifactSha256, 'installation');
    }
    metadata = await buildCodexConductorApplicationRuntime(options);
    if (metadata === undefined) return incomplete(rootArtifactSha256, 'installation');
    phase = 'metadata';
    const foundation = await metadata.observeFoundation(signal);
    metadata.close();
    metadata = undefined;
    // this real metadata exchange is a foundation only, never a passed product gate
    if (foundation === undefined || signal.aborted) return incomplete(rootArtifactSha256, 'metadata');
    if (!rootCurrent()) return incomplete(rootArtifactSha256, 'root-artifact');
    phase = 'trial-pool';
    runtime = await buildCodexConductorApplicationRuntime({ ...options, trial: foundation,
      configModel: () => installed.model,
      // the exact live scope is created by the isolated structured app, not supplied by the operator
      configured: scope => scope.placeId === options.place.id && scope.cwd === options.place.home && scope.current(),
    });
    if (runtime === undefined || !application.install(runtime) || await runtime.readyForCutover()) return incomplete(rootArtifactSha256, 'trial-pool');
    phase = 'target-holder';
    attempted = true;
    // exercise the same command mode that the metadata thread just qualified
    agentId = await structured.launch(options.place, 'codex', { role: 'conductor', sandboxed: options.sandboxed?.() !== false, model: installed.model,
      nativeDefaultValidated: true });
    if (agentId !== undefined) {
      const adopted = await structured.agent(agentId);
      const observed = runtime.trialTarget?.(agentId, 'active');
      // combine the opaque held generation proof with actual durable structured ownership and selected thread
      if (observed !== undefined && adopted?.structured?.role === 'conductor' && adopted.structured.lifecycle === 'live'
          && adopted.placeId === options.place.id && adopted.conversationId !== undefined
          && observed.nativeThreadIdSha256 === createHash('sha256').update(JSON.stringify(adopted.conversationId)).digest('hex')
          && adopted.structured.model?.id === installed.model.model && adopted.structured.model.effort === installed.model.effort) active = observed;
    }
  } catch { /* preserve the stage of the content-free refusal */ }
  finally {
    metadata?.close();
    // finish only this exact isolated owner, never substitute a stop or act on the configured Pi instance
    if (agentId !== undefined && runtime !== undefined) {
      try {
        const refused = active === undefined ? runtime.trialStartupRefusal?.(agentId) : undefined;
        // skip the active-idle requirement only for a reaped namespace that never received a native release byte
        if (await structured.close(agentId, { retired: true, requireConductorRetirement: true, requireIdle: refused === undefined })) {
          if (refused === undefined) retired = runtime.trialTarget?.(agentId, 'retired');
          else if (isDeepStrictEqual(runtime.trialStartupRefusal?.(agentId), refused)) startupRefusal = refused;
        }
      } catch { /* preserve unknown terminal custody */ }
    }
    runtime?.close();
  }
  if (!rootCurrent() || signal.aborted) return incomplete(rootArtifactSha256, 'root-artifact', undefined, attempted);
  if (startupRefusal !== undefined) return incomplete(rootArtifactSha256, 'target-holder', undefined, true, startupRefusal);
  if (agentId !== undefined && retired === undefined) return incomplete(rootArtifactSha256, 'retirement', undefined, attempted);
  if (active === undefined || retired === undefined || !sameTarget(active, retired)) return incomplete(rootArtifactSha256, phase, undefined, attempted);
  return incomplete(rootArtifactSha256, undefined, Object.freeze({ active, retired }));
}
