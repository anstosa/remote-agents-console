import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NativeQuestionAdmissionError, NativeQuestionCompatibilityService } from '../src/agent-compatibility/service.js';
import { compatibilityIdentity, createNativeQuestionInstalledContext, parseNativeQuestionLaunchContext } from '../src/agent-compatibility/manifest.js';
import {
  nativeQuestionContextDimensions,
  nativeQuestionDependencyDimensions,
  nativeQuestionEquivalence,
  nativeQuestionOmxDimensions,
  type NativeQuestionCanaryChallenge,
  type NativeQuestionCanaryLaunchGate,
  type NativeQuestionCanaryResult,
  type NativeQuestionCanaryRunner,
  type NativeQuestionDiscovery,
  type NativeQuestionDiscoverySource,
  type NativeQuestionIdentitySet,
  type NativeQuestionKind,
  type NativeQuestionLaunchContext,
  type NativeQuestionOmxDimension
} from '../src/agent-compatibility/contracts.js';

const launchContext: NativeQuestionLaunchContext = Object.freeze({
  cwd: '/private/project',
  interactionMode: 'default',
  profile: 'operator-profile',
  model: 'model-family',
  reasoningEffort: 'high',
  security: Object.freeze({ filesystem: 'read-only', approvals: 'never', bypass: 'inherit' })
});
const privateRoots: string[] = [];

// remove every bounded private test store after its test
afterEach(async () => {
  const roots = privateRoots.splice(0);
  await Promise.all(roots.map(async root => await rm(root, { recursive: true, force: true })));
});

// create one deterministic opaque identity
function identity(label: string): string {
  return compatibilityIdentity(label);
}

// create every identity in one reviewed dimension set
function identitySet<Dimension extends string>(dimensions: readonly Dimension[], prefix: string): NativeQuestionIdentitySet<Dimension> {
  return Object.freeze(Object.fromEntries(dimensions.map(dimension => [dimension, identity(`${prefix}:${dimension}`)])) as Record<Dimension, string>);
}

// construct strict discovery data without relying on production host state
function discovery(kind: NativeQuestionKind, version = '0.174.0'): NativeQuestionDiscovery {
  return Object.freeze({
    schemaVersion: 1,
    kind,
    dependencies: identitySet(nativeQuestionDependencyDimensions, 'dependency'),
    context: identitySet(nativeQuestionContextDimensions, 'context'),
    ...(kind === 'omx' ? { omx: identitySet(nativeQuestionOmxDimensions, 'omx') } : {}),
    diagnostics: Object.freeze({ runtimeVersion: version, ...(kind === 'omx' ? { omxVersion: '0.22.36' } : {}) })
  });
}

// replace one immutable discovery dimension
function changedDiscovery(value: NativeQuestionDiscovery, section: 'dependencies' | 'context' | 'omx', dimension: string, suffix = 'changed'): NativeQuestionDiscovery {
  const selected = value[section] as Readonly<Record<string, string>>;
  return Object.freeze({
    ...value,
    [section]: Object.freeze({ ...selected, [dimension]: identity(`${section}:${dimension}:${suffix}`) })
  });
}

class MutableDiscovery implements NativeQuestionDiscoverySource {
  readonly values = new Map<NativeQuestionKind, NativeQuestionDiscovery>();
  calls: Array<{ kind: NativeQuestionKind; context: NativeQuestionLaunchContext }> = [];

  // retain mutable host-probe fixtures behind the production injection seam
  constructor(...values: NativeQuestionDiscovery[]) {
    // install every supplied kind fixture
    for (const value of values) this.values.set(value.kind, value);
  }

  // return the current exact host-context fixture
  async discover(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<unknown> {
    this.calls.push({ kind, context });
    const value = this.values.get(kind);
    // simulate unavailable host discovery for missing kinds
    if (value === undefined) throw new Error('missing fixture');
    return structuredClone(value);
  }
}

class SuccessfulCanary implements NativeQuestionCanaryRunner {
  contexts: NativeQuestionLaunchContext[] = [];
  secondConsumeError?: unknown;

  // consume the isolated gate and return strictly bound content-free evidence
  async run(challenge: NativeQuestionCanaryChallenge, launch: NativeQuestionCanaryLaunchGate, context: NativeQuestionLaunchContext): Promise<NativeQuestionCanaryResult> {
    this.contexts.push(context);
    const process = await launch.consume();
    try {
      await launch.consume();
    } catch (error) {
      this.secondConsumeError = error;
    }
    const threadIdentity = identity(`thread:${challenge.invocationId}`);
    const turnIdentity = identity(`turn:${challenge.invocationId}`);
    const base = {
      outcome: 'verified' as const,
      contractVersion: 'native-question-canary-v1' as const,
      invocationId: challenge.invocationId,
      kind: challenge.kind,
      installedGeneration: challenge.installedGeneration,
      contextClass: challenge.contextClass,
      runtimeProcessProofId: process.processProofId,
      threadIdentity,
      turnIdentity,
      requestIdentity: identity(`request:${challenge.invocationId}`),
      pendingWithoutDeadline: true as const,
      replayedExactRequest: true as const,
      explicitOperatorAnswer: true as const,
      matchingResolution: true as const,
      turnSettled: true as const,
      holderRetained: true as const,
      childOutsideTmux: true as const,
      answerRecovery: 'no-resend' as const
    };
    const omx = challenge.manifest.omx;
    // bind OMX success to the exact trusted plugin-hook receipt
    if (challenge.kind === 'omx' && omx !== undefined) {
      return {
        ...base,
        activationReceipt: {
          origin: 'native-plugin-hook-completion',
          source: 'plugin',
          event: 'userPromptSubmit',
          status: 'completed',
          trustedDiscovery: true,
          typedNativeSkillInput: true,
          pluginIdentity: omx.plugin,
          pluginSourceIdentity: omx.pluginSource,
          pluginTrustIdentity: omx.pluginTrust,
          pluginLoadStateIdentity: omx.pluginLoadState,
          hookIdentity: omx.hook,
          hookSourcePathIdentity: omx.hookSourcePath,
          skillIdentity: omx.skill,
          skillSourcePathIdentity: omx.skillSourcePath,
          activationReceiptContractIdentity: omx.activationReceiptContract,
          nativeSkillInputContractIdentity: omx.nativeSkillInputContract,
          runtimeProcessProofId: process.processProofId,
          threadIdentity,
          turnIdentity,
          canaryInvocationId: challenge.invocationId,
          installedGeneration: challenge.installedGeneration,
          contextClass: challenge.contextClass
        }
      };
    }
    return base;
  }
}

// create one isolated private proof store path
async function privateStore(): Promise<{ root: string; store: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rac-native-compatibility-'));
  privateRoots.push(root);
  return { root, store: join(root, 'proofs') };
}

describe('native question compatibility manifest', () => {
  it('keeps only reviewed semantic launch security in the internal context', () => {
    const parsed = parseNativeQuestionLaunchContext(launchContext);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.security)).toBe(true);
    expect(() => parseNativeQuestionLaunchContext({ ...launchContext, security: { filesystem: 'read-write-everywhere' } })).toThrow('invalid native question launch context');
    expect(() => parseNativeQuestionLaunchContext({ ...launchContext, security: { arbitraryPermission: 'allow' } })).toThrow('invalid native question launch context');
  });

  it('uses deterministic exact equivalence and ignores diagnostic version labels', () => {
    const original = discovery('codex', '0.174.0');
    const newer = discovery('codex', '999.0.0');
    const originalContext = createNativeQuestionInstalledContext(original);
    const newerContext = createNativeQuestionInstalledContext(newer);

    expect(newerContext).toEqual(originalContext);
    expect(nativeQuestionEquivalence.rule).toBe('exact');
    expect(nativeQuestionEquivalence.dependencyDimensions).toEqual(nativeQuestionDependencyDimensions);
    expect(nativeQuestionEquivalence.contextDimensions).toEqual(nativeQuestionContextDimensions);
    expect(Object.values(nativeQuestionEquivalence.rules.dependencies)).toEqual(nativeQuestionDependencyDimensions.map(() => 'exact'));
    expect(Object.values(nativeQuestionEquivalence.rules.context)).toEqual(nativeQuestionContextDimensions.map(() => 'exact'));
    expect(Object.values(nativeQuestionEquivalence.rules.omx)).toEqual(nativeQuestionOmxDimensions.map(() => 'exact'));

    // prove every dependency is part of the reviewed generation
    for (const dimension of nativeQuestionDependencyDimensions) {
      const changed = createNativeQuestionInstalledContext(changedDiscovery(original, 'dependencies', dimension));
      expect(changed.installedGeneration, dimension).not.toBe(originalContext.installedGeneration);
    }
    // prove every context input changes both generation and context class
    for (const dimension of nativeQuestionContextDimensions) {
      const changed = createNativeQuestionInstalledContext(changedDiscovery(original, 'context', dimension));
      expect(changed.installedGeneration, dimension).not.toBe(originalContext.installedGeneration);
      expect(changed.contextClass, dimension).not.toBe(originalContext.contextClass);
    }
  });

  it('keeps OMX-only identities out of Codex while invalidating every OMX dimension', () => {
    const codex = createNativeQuestionInstalledContext(discovery('codex'));
    const omxDiscovery = discovery('omx');
    const omx = createNativeQuestionInstalledContext(omxDiscovery);

    // prove each genuine OMX input participates in its generation
    for (const dimension of nativeQuestionOmxDimensions) {
      const changed = createNativeQuestionInstalledContext(changedDiscovery(omxDiscovery, 'omx', dimension));
      expect(changed.installedGeneration, dimension).not.toBe(omx.installedGeneration);
    }
    expect(codex.installedGeneration).toBe(createNativeQuestionInstalledContext(discovery('codex')).installedGeneration);
  });
});

describe('native question compatibility proof service', () => {
  it('requires the authority canary, stores private proof, and exposes only opaque readiness', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('codex'));
    const runner = new SuccessfulCanary();
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: runner });

    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'needs-validation', reason: 'validation_required' });
    const ready = await service.validate('codex', launchContext);

    expect(ready).toMatchObject({ state: 'ready', kind: 'codex' });
    expect(runner.contexts).toEqual([launchContext]);
    expect(runner.secondConsumeError).toBeInstanceOf(NativeQuestionAdmissionError);
    expect((await stat(location.store)).mode & 0o777).toBe(0o700);
    expect((await stat(join(location.store, 'proofs.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(location.store, 'proofs.key'))).mode & 0o777).toBe(0o600);
    const publicJson = JSON.stringify(ready);
    expect(publicJson).not.toContain(source.values.get('codex')!.context.cwd);
    expect(publicJson).not.toContain(createNativeQuestionInstalledContext(source.values.get('codex')!).installedGeneration);
    expect(publicJson).not.toContain('/private/project');
    source.values.set('codex', discovery('codex', '999.0.0'));
    expect(await service.readiness('codex', launchContext)).toMatchObject({ state: 'ready', kind: 'codex' });
  });

  it('does not turn discovery metadata into readiness without a canary authority', async () => {
    const location = await privateStore();
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: new MutableDiscovery(discovery('codex')) });

    expect(await service.validate('codex', launchContext)).toEqual({ state: 'unavailable', reason: 'validation_unavailable' });
    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'needs-validation', reason: 'validation_required' });
  });

  it('treats explicit prelaunch cancellation as cancellation without writing proof', async () => {
    const location = await privateStore();
    const cancelled: NativeQuestionCanaryRunner = {
      // model explicit operator cancellation before any canary holder is created
      async run() { return { outcome: 'cancelled' }; }
    };
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: new MutableDiscovery(discovery('codex')), canary: cancelled });

    expect(await service.validate('codex', launchContext)).toEqual({ state: 'needs-validation', reason: 'validation_cancelled' });
    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'needs-validation', reason: 'validation_required' });
  });

  it('rejects OMX success metadata without the exact native activation receipt', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('omx'));
    const missingReceipt: NativeQuestionCanaryRunner = {
      // imitate successful metadata without supplying the native receipt
      async run(challenge, gate) {
        const process = await gate.consume();
        return {
          outcome: 'verified',
          contractVersion: 'native-question-canary-v1',
          invocationId: challenge.invocationId,
          kind: 'omx',
          installedGeneration: challenge.installedGeneration,
          contextClass: challenge.contextClass,
          runtimeProcessProofId: process.processProofId,
          threadIdentity: identity('thread'),
          turnIdentity: identity('turn'),
          requestIdentity: identity('request'),
          pendingWithoutDeadline: true,
          replayedExactRequest: true,
          explicitOperatorAnswer: true,
          matchingResolution: true,
          turnSettled: true,
          holderRetained: true,
          childOutsideTmux: true,
          answerRecovery: 'no-resend'
        };
      }
    };
    const rejected = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: missingReceipt });

    expect(await rejected.validate('omx', launchContext)).toEqual({ state: 'incompatible', reason: 'omx_activation_unverified' });
    expect(await rejected.readiness('omx', launchContext)).toEqual({ state: 'needs-validation', reason: 'validation_required' });

    const accepted = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: new SuccessfulCanary() });
    expect(await accepted.validate('omx', launchContext)).toMatchObject({ state: 'ready', kind: 'omx' });
  });

  it('burns launch admissions, rechecks context, and preserves immutable process proof', async () => {
    const location = await privateStore();
    const original = discovery('codex');
    const source = new MutableDiscovery(original);
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: new SuccessfulCanary() });
    await service.validate('codex', launchContext);

    const stale = await service.prepareLaunch('codex', launchContext);
    expect(stale.state).toBe('admitted');
    source.values.set('codex', changedDiscovery(original, 'dependencies', 'hostExecutableContent'));
    // reject a replacement between prepare and child creation
    if (stale.state === 'admitted') await expect(service.consumeLaunchAdmission(stale.admission)).rejects.toMatchObject({ reason: 'installed_context_changed' });
    source.values.set('codex', original);
    // keep the burned token unusable after the context is restored
    if (stale.state === 'admitted') await expect(service.consumeLaunchAdmission(stale.admission)).rejects.toMatchObject({ reason: 'invalid_admission' });

    const prepared = await service.prepareLaunch('codex', launchContext);
    expect(prepared.state).toBe('admitted');
    // consume exactly once at the process-creation boundary
    if (prepared.state !== 'admitted') throw new Error('expected admission');
    const processProof = await service.consumeLaunchAdmission(prepared.admission);
    expect(Object.isFrozen(processProof)).toBe(true);
    // the actual spawned child must match the admitted executable identities
    expect(await service.verifySpawnedExecutable(processProof, original.dependencies)).toBe(true);
    expect(await service.verifySpawnedExecutable(processProof, { ...original.dependencies, hostExecutableContent: identity('different-native-child') })).toBe(false);
    // a plugin or config race after admission must also prevent the actual spawned runtime from starting
    expect(await service.verifySpawnedManifest(processProof, original)).toBe(true);
    expect(await service.verifySpawnedManifest(processProof, changedDiscovery(original, 'context', 'configLayers'))).toBe(false);
    await expect(service.consumeLaunchAdmission(prepared.admission)).rejects.toMatchObject({ reason: 'invalid_admission' });

    source.values.set('codex', changedDiscovery(original, 'context', 'cwd'));
    expect(processProof.processLaunchGeneration).toBe(createNativeQuestionInstalledContext(original).installedGeneration);
    expect(await service.verifyLiveProof(processProof)).toBe(true);
    // loss of installed discovery during a repair does not retire an already-live child
    const repaired = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: { discover: async () => { throw new Error('host update in progress'); } } });
    expect(await repaired.readiness('codex', launchContext)).toMatchObject({ state: 'unavailable' });
    expect(await repaired.verifyLiveProof(processProof)).toBe(true);
    expect(await service.verifyLiveProof({ ...processProof, processProofId: 'proof_000000000000000000000000' })).toBe(false);
    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'needs-validation', reason: 'installed_context_changed' });
  });

  it('keeps Codex ready when only OMX identities change', async () => {
    const location = await privateStore();
    const originalOmx = discovery('omx');
    const source = new MutableDiscovery(discovery('codex'), originalOmx);
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: new SuccessfulCanary() });
    await service.validate('codex', launchContext);
    await service.validate('omx', launchContext);

    source.values.set('omx', changedDiscovery(originalOmx, 'omx', 'plugin'));
    expect(await service.readiness('codex', launchContext)).toMatchObject({ state: 'ready', kind: 'codex' });
    expect(await service.readiness('omx', launchContext)).toEqual({ state: 'needs-validation', reason: 'installed_context_changed' });
  });

  it('does not persist a canary proof after concurrent installed-context change', async () => {
    const location = await privateStore();
    const original = discovery('codex');
    const source = new MutableDiscovery(original);
    const successful = new SuccessfulCanary();
    const runner: NativeQuestionCanaryRunner = {
      // change the installed host context after the canary settles but before proof write
      async run(challenge, gate, context) {
        const result = await successful.run(challenge, gate, context);
        source.values.set('codex', changedDiscovery(original, 'dependencies', 'appServerProtocol'));
        return result;
      }
    };
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: runner });

    expect(await service.validate('codex', launchContext)).toEqual({ state: 'needs-validation', reason: 'installed_context_changed' });
    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'needs-validation', reason: 'validation_required' });
  });

  it('fails closed for edited or permissive proof storage', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('codex'));
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: new SuccessfulCanary() });
    await service.validate('codex', launchContext);

    const path = join(location.store, 'proofs.json');
    const document = JSON.parse(await readFile(path, 'utf8')) as { records: Array<{ provedAt: string }> };
    document.records[0]!.provedAt = '2099-01-01T00:00:00.000Z';
    await writeFile(path, JSON.stringify(document), { mode: 0o600 });
    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'unavailable', reason: 'compatibility_store_unavailable' });

    await chmod(location.store, 0o755);
    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'unavailable', reason: 'compatibility_store_unavailable' });
  });

  it('bounds retained proofs without evicting superseded process evidence', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('codex'));
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: new SuccessfulCanary() });

    // fill the reviewed proof capacity with independently validated generations
    for (let index = 0; index < 32; index += 1) {
      source.values.set('codex', changedDiscovery(discovery('codex'), 'dependencies', 'hostExecutableContent', String(index)));
      expect(await service.validate('codex', launchContext), String(index)).toMatchObject({ state: 'ready' });
    }
    source.values.set('codex', changedDiscovery(discovery('codex'), 'dependencies', 'hostExecutableContent', 'overflow'));
    expect(await service.validate('codex', launchContext)).toEqual({ state: 'unavailable', reason: 'compatibility_store_unavailable' });
  });

  // an owner-proven old holder survives repeated new generations and duplicate validations
  it('retires only unreferenced proofs when the bounded store fills', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('codex'));
    const retained = new Set<string>();
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: new SuccessfulCanary(), retainedProofIds: async () => retained });
    const first = await service.validate('codex', launchContext);
    expect(await service.validate('codex', launchContext)).toEqual(first);
    const admission = await service.prepareLaunch('codex', launchContext);
    if (admission.state !== 'admitted') throw new Error('expected admission');
    const live = await service.consumeLaunchAdmission(admission.admission);
    retained.add(live.processProofId);
    // use a new service instance to model a console restart retaining the old holder
    const current = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, canary: new SuccessfulCanary(), retainedProofIds: async () => retained });
    for (let index = 0; index < 34; index += 1) {
      source.values.set('codex', changedDiscovery(discovery('codex'), 'dependencies', 'hostExecutableContent', String(index)));
      expect(await current.validate('codex', launchContext)).toMatchObject({ state: 'ready' });
      const prepared = await current.prepareLaunch('codex', launchContext);
      if (prepared.state !== 'admitted') throw new Error('expected updated admission');
      const spawned = await current.consumeLaunchAdmission(prepared.admission);
      // model an adopted/closed holder whose durable reference was no longer needed
      current.releaseLaunchProof(spawned);
      current.releaseLaunchProof(spawned);
    }
    expect(await current.verifyLiveProof(live)).toBe(true);
  });
});
