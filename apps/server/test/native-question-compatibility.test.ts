import { createHmac, randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NativeQuestionAdmissionError, NativeQuestionCompatibilityService } from '../src/agent-compatibility/service.js';
import { NativeQuestionProofStore } from '../src/agent-compatibility/store.js';
import { directNativeWorkflowDiscovery } from '../src/adapters/native-omx-hooks.js';
import { canonicalCompatibilityJson, compatibilityIdentity, createNativeQuestionInstalledContext, parseNativeQuestionLaunchContext } from '../src/agent-compatibility/manifest.js';
import {
  nativeQuestionContextDimensions,
  nativeQuestionDependencyDimensions,
  nativeQuestionEquivalence,
  nativeQuestionOmxDimensions,
  NativeQuestionDiscoveryProblem,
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
    expect(parseNativeQuestionLaunchContext({ ...launchContext, responseOrigin: 'https://workspace.example.test' })).toMatchObject({ responseOrigin: 'https://workspace.example.test' });
    expect(() => parseNativeQuestionLaunchContext({ ...launchContext, responseOrigin: 'https://user:secret@workspace.example.test' })).toThrow('invalid native question launch context');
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
  it('authenticates trusted discovery automatically and exposes only opaque readiness', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('codex'));
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source });

    const ready = await service.readiness('codex', launchContext);

    expect(ready).toMatchObject({ state: 'ready', kind: 'codex' });
    expect(source.calls).toHaveLength(2);
    expect((await stat(location.store)).mode & 0o777).toBe(0o700);
    expect((await stat(join(location.store, 'proofs.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(location.store, 'proofs.key'))).mode & 0o777).toBe(0o600);
    const document = JSON.parse(await readFile(join(location.store, 'proofs.json'), 'utf8')) as { records: Array<Record<string, unknown>> };
    expect(document.records[0]).toMatchObject({ version: 2, admission: { contractVersion: 'native-question-metadata-v1', source: 'trusted-host-discovery', exactManifest: true } });
    expect(document.records[0]).not.toHaveProperty('canary');
    const publicJson = JSON.stringify(ready);
    expect(publicJson).not.toContain(source.values.get('codex')!.context.cwd);
    expect(publicJson).not.toContain(createNativeQuestionInstalledContext(source.values.get('codex')!).installedGeneration);
    expect(publicJson).not.toContain('/private/project');
    source.values.set('codex', discovery('codex', '999.0.0'));
    expect(await service.readiness('codex', launchContext)).toEqual(ready);
  });

  // a stale host build is an actionable refusal, never permission to admit changed bytes
  it.each(['codex','omx'] as const)('preserves the host bridge build-mismatch reason for %s', async kind => {
    const location = await privateStore();
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: { discover: async () => { throw new NativeQuestionDiscoveryProblem('host_bridge_build_mismatch'); } } });
    expect(await service.readiness(kind, launchContext)).toEqual({ state: 'unavailable', reason: 'host_bridge_build_mismatch' });
    expect(await service.prepareLaunch(kind, launchContext)).toEqual({ state: 'refused', readiness: { state: 'unavailable', reason: 'host_bridge_build_mismatch' } });
    expect(await new NativeQuestionProofStore(location.store).all()).toEqual([]);
  });

  // trusted hook metadata does not prove an OMX-owned app-server launch
  it('admits direct Codex but blocks falsely labelled OMX without retiring existing proofs', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('codex'), discovery('omx'));
    const existing = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source });
    const prepared = await existing.prepareLaunch('omx', launchContext);
    expect(prepared.state).toBe('admitted');
    if (prepared.state !== 'admitted') throw new Error('Expected a persisted native holder fixture');
    const proof = await existing.consumeLaunchAdmission(prepared.admission);
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: directNativeWorkflowDiscovery(source) });
    expect(await service.readiness('omx', launchContext)).toEqual({ state: 'unavailable', reason: 'omx_workflow_launch_unproved' });
    expect(await service.prepareLaunch('omx', launchContext)).toEqual({ state: 'refused', readiness: { state: 'unavailable', reason: 'omx_workflow_launch_unproved' } });
    expect(await service.verifyLiveProof(proof)).toBe(true);
    expect((await service.prepareLaunch('codex', launchContext)).state).toBe('admitted');
  });

  it('fails closed when trusted host discovery is unavailable', async () => {
    const location = await privateStore();
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: new MutableDiscovery() });

    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'unavailable', reason: 'compatibility_probe_unavailable' });
    expect(await service.prepareLaunch('codex', launchContext)).toEqual({ state: 'refused', readiness: { state: 'unavailable', reason: 'compatibility_probe_unavailable' } });
  });

  it('admits Codex and OMX independently when exact trusted metadata changes', async () => {
    const location = await privateStore();
    const originalOmx = discovery('omx');
    const source = new MutableDiscovery(discovery('codex'), originalOmx);
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source });
    const codex = await service.readiness('codex', launchContext);
    const omx = await service.readiness('omx', launchContext);

    source.values.set('omx', changedDiscovery(originalOmx, 'omx', 'plugin'));
    expect(await service.readiness('codex', launchContext)).toEqual(codex);
    const changedOmx = await service.readiness('omx', launchContext);
    expect(changedOmx).toMatchObject({ state: 'ready', kind: 'omx' });
    expect(changedOmx).not.toEqual(omx);
  });

  it('does not persist metadata after concurrent installed-context change', async () => {
    const location = await privateStore();
    const original = discovery('codex');
    const changed = changedDiscovery(original, 'dependencies', 'appServerProtocol');
    let calls = 0;
    const source: NativeQuestionDiscoverySource = {
      // change the host identity between the initial read and pre-persistence rediscovery
      async discover() {
        calls += 1;
        return calls === 1 ? original : changed;
      }
    };
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source });

    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'unavailable', reason: 'installed_context_changed' });
    expect(await readFile(join(location.store, 'proofs.json'), 'utf8').catch(() => undefined)).toBeUndefined();
    expect(await service.readiness('codex', launchContext)).toMatchObject({ state: 'ready', kind: 'codex' });
  });

  // trust revocation during either discovery transition remains actionable and fail closed
  it.each([2, 3])('preserves OMX trust refusal when discovery call %i loses hook trust', async failOn => {
    const location = await privateStore();
    let calls = 0;
    const source: NativeQuestionDiscoverySource = {
      // make the originally trusted discovery become untrusted
      async discover() {
        // fail only at the requested transition
        if (++calls === failOn) throw new NativeQuestionDiscoveryProblem('omx_hook_trust_required');
        return discovery('omx');
      }
    };
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source });
    const prepared = await service.prepareLaunch('omx', launchContext);
    // the initial two reads protect persistence, the third protects actual spawn
    if (failOn === 2) {
      expect(prepared).toEqual({ state: 'refused', readiness: { state: 'unavailable', reason: 'omx_hook_trust_required' } });
      expect(await readFile(join(location.store, 'proofs.json'), 'utf8').catch(() => undefined)).toBeUndefined();
    } else {
      expect(prepared.state).toBe('admitted');
      // a refused token cannot be used again
      if (prepared.state === 'admitted') {
        await expect(service.consumeLaunchAdmission(prepared.admission)).rejects.toMatchObject({ reason: 'omx_hook_trust_required' });
        await expect(service.consumeLaunchAdmission(prepared.admission)).rejects.toMatchObject({ reason: 'invalid_admission' });
      }
    }
  });

  // private probe errors and non-OMX discoveries cannot widen the public refusal
  it.each(['codex', 'omx'] as const)('keeps unrelated %s rediscovery errors generic', async kind => {
    const location = await privateStore();
    let calls = 0;
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: {
      // only the second read fails
      async discover() {
        if (++calls === 2) throw kind === 'codex' ? new NativeQuestionDiscoveryProblem('omx_hook_trust_required') : new Error('private metadata');
        return discovery(kind);
      }
    } });
    expect(await service.prepareLaunch(kind, launchContext)).toEqual({ state: 'refused', readiness: { state: 'unavailable', reason: 'compatibility_probe_unavailable' } });
  });

  it('burns launch admissions, rechecks context, and preserves immutable process proof', async () => {
    const location = await privateStore();
    const original = discovery('codex');
    const source = new MutableDiscovery(original);
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source });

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
    expect(await service.verifySpawnedExecutable(processProof, original.dependencies)).toBe(true);
    expect(await service.verifySpawnedExecutable(processProof, { ...original.dependencies, hostExecutableContent: identity('different-native-child') })).toBe(false);
    expect(await service.verifySpawnedManifest(processProof, original)).toBe(true);
    expect(await service.verifySpawnedManifest(processProof, changedDiscovery(original, 'context', 'configLayers'))).toBe(false);
    await expect(service.consumeLaunchAdmission(prepared.admission)).rejects.toMatchObject({ reason: 'invalid_admission' });

    source.values.set('codex', changedDiscovery(original, 'context', 'cwd'));
    expect(processProof.processLaunchGeneration).toBe(createNativeQuestionInstalledContext(original).installedGeneration);
    expect(await service.verifyLiveProof(processProof)).toBe(true);
    const repaired = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: { discover: async () => { throw new Error('host update in progress'); } } });
    expect(await repaired.readiness('codex', launchContext)).toMatchObject({ state: 'unavailable' });
    expect(await repaired.verifyLiveProof(processProof)).toBe(true);
    expect(await service.verifyLiveProof({ ...processProof, processProofId: 'proof_000000000000000000000000' })).toBe(false);
  });

  it('restarts an authenticated legacy-canary holder without requiring another canary', async () => {
    const location = await privateStore();
    const original = discovery('codex');
    const installed = createNativeQuestionInstalledContext(original);
    const proofId = 'proof_111111111111111111111111';
    const key = randomBytes(32);
    const record = {
      version: 1,
      kind: 'codex',
      installedGeneration: installed.installedGeneration,
      contextClass: installed.contextClass,
      proofId,
      provedAt: '2026-12-05T00:00:00.000Z',
      manifest: installed.manifest,
      canary: {
        contractVersion: 'native-question-canary-v1',
        runtimeProcessProofId: 'canaryproof_111111111111111111111111',
        threadIdentity: identity('legacy-thread'),
        turnIdentity: identity('legacy-turn'),
        requestIdentity: identity('legacy-request'),
        answerRecovery: 'no-resend'
      }
    } as const;
    const records = [record];
    const mac = createHmac('sha256', key).update(canonicalCompatibilityJson({ version: 1, records }), 'utf8').digest('hex');
    await mkdir(location.store, { mode: 0o700 });
    await writeFile(join(location.store, 'proofs.key'), key, { mode: 0o600 });
    await writeFile(join(location.store, 'proofs.json'), `${canonicalCompatibilityJson({ version: 1, records, mac })}\n`, { mode: 0o600 });
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: new MutableDiscovery(original) });
    const processProof = { kind: 'codex' as const, processLaunchGeneration: installed.installedGeneration, processProofId: proofId, contextClass: installed.contextClass, admittedAt: '2026-12-05T00:01:00.000Z' };

    expect(await service.verifyLiveProof(processProof)).toBe(true);
    expect(await service.readiness('codex', launchContext)).toMatchObject({ state: 'ready', kind: 'codex' });
    const prepared = await service.prepareLaunch('codex', launchContext);
    if (prepared.state !== 'admitted') throw new Error('expected legacy admission');
    expect((await service.consumeLaunchAdmission(prepared.admission)).processProofId).toBe(proofId);
    const persisted = JSON.parse(await readFile(join(location.store, 'proofs.json'), 'utf8')) as { records: unknown[] };
    expect(persisted.records).toHaveLength(1);
  });

  it('fails closed for edited or permissive proof storage', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('codex'));
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source });
    await service.readiness('codex', launchContext);

    const path = join(location.store, 'proofs.json');
    const document = JSON.parse(await readFile(path, 'utf8')) as { records: Array<{ recordedAt: string }> };
    document.records[0]!.recordedAt = '2099-01-01T00:00:00.000Z';
    await writeFile(path, JSON.stringify(document), { mode: 0o600 });
    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'unavailable', reason: 'compatibility_store_unavailable' });

    await chmod(location.store, 0o755);
    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'unavailable', reason: 'compatibility_store_unavailable' });
  });

  it('bounds retained records without evicting superseded process evidence', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('codex'));
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source });

    // fill the authenticated record capacity with independently discovered generations
    for (let index = 0; index < 32; index += 1) {
      source.values.set('codex', changedDiscovery(discovery('codex'), 'dependencies', 'hostExecutableContent', String(index)));
      expect(await service.readiness('codex', launchContext), String(index)).toMatchObject({ state: 'ready' });
    }
    source.values.set('codex', changedDiscovery(discovery('codex'), 'dependencies', 'hostExecutableContent', 'overflow'));
    expect(await service.readiness('codex', launchContext)).toEqual({ state: 'unavailable', reason: 'compatibility_store_unavailable' });
  });

  it('retires only unreferenced records when the bounded store fills', async () => {
    const location = await privateStore();
    const source = new MutableDiscovery(discovery('codex'));
    const retained = new Set<string>();
    const service = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, retainedProofIds: async () => retained });
    const first = await service.readiness('codex', launchContext);
    expect(await service.readiness('codex', launchContext)).toEqual(first);
    const admission = await service.prepareLaunch('codex', launchContext);
    if (admission.state !== 'admitted') throw new Error('expected admission');
    const live = await service.consumeLaunchAdmission(admission.admission);
    retained.add(live.processProofId);
    const current = new NativeQuestionCompatibilityService({ storeDirectory: location.store, discovery: source, retainedProofIds: async () => retained });
    // roll across capacity while the owner-proven original holder remains referenced
    for (let index = 0; index < 34; index += 1) {
      source.values.set('codex', changedDiscovery(discovery('codex'), 'dependencies', 'hostExecutableContent', String(index)));
      expect(await current.readiness('codex', launchContext)).toMatchObject({ state: 'ready' });
      const prepared = await current.prepareLaunch('codex', launchContext);
      if (prepared.state !== 'admitted') throw new Error('expected updated admission');
      const spawned = await current.consumeLaunchAdmission(prepared.admission);
      current.releaseLaunchProof(spawned);
      current.releaseLaunchProof(spawned);
    }
    expect(await current.verifyLiveProof(live)).toBe(true);
  });
});
