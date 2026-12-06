import { describe, expect, it } from 'vitest';
import {
  nativeQuestionContextDimensions,
  nativeQuestionDependencyDimensions,
  nativeQuestionOmxDimensions,
  type NativeQuestionKind,
  type NativeQuestionLaunchContext
} from '../src/agent-compatibility/contracts.js';
import {
  NativeCodexManifestDiscovery,
  NativeCodexManifestUnavailableError,
  type NativeCodexHostEvidenceCollector,
  type NativeCodexHostObservation,
  type NativeManifestEvidencePart
} from '../src/adapters/native-codex-manifest.js';

const key = Buffer.alloc(32, 7);
const bridgeIdentity = 'verified-host-bridge-generation-1';
const launch: NativeQuestionLaunchContext = { cwd: '/host/workspace/project', interactionMode: 'default', profile: 'work', model: 'gpt-future-999', reasoningEffort: 'high' };

// build one complete evidence part map
function dimensions(names: readonly string[], prefix: string): Record<string, NativeManifestEvidencePart[]> {
  return Object.fromEntries(names.map(name => [name, [{ label: `${prefix}-${name}`, value: `${prefix}-value-${name}` }]]));
}

// build one exact metadata-only host observation
function observation(kind: NativeQuestionKind = 'codex'): NativeCodexHostObservation {
  const program = '/host/bin/codex';
  const entrypoint = '/host/lib/node_modules/codex/bin/codex.js';
  const native = '/host/lib/node_modules/codex/vendor/native/codex';
  const file = (path: string, inode: string, content: string) => ({ path, device: '2049', inode, mode: 0o100755, size: 1234, modifiedNs: '1900000000000000000', contentSha256: content.repeat(64).slice(0, 64) });
  const dependencyNames = nativeQuestionDependencyDimensions.filter(name => name !== 'hostExecutableContent' && name !== 'hostExecutableEntrypoint');
  return {
    schemaVersion: 1,
    kind,
    bridgeIdentity,
    runtime: { probe: 'metadata-only-app-server', discovery: 'proc-tree', pid: 4444, startTime: '998877', configuredProgramPath: program, entrypointPath: entrypoint, nativeExecutablePath: native },
    configuredProgram: file(program, '1001', 'a'),
    entrypoint: file(entrypoint, '1002', 'b'),
    nativeExecutable: file(native, '1003', 'c'),
    effective: { cwd: launch.cwd, interactionMode: 'default', profile: launch.profile, model: launch.model, reasoningEffort: launch.reasoningEffort },
    dependencies: dimensions(dependencyNames, 'dependency') as NativeCodexHostObservation['dependencies'],
    context: dimensions(nativeQuestionContextDimensions, 'context') as NativeCodexHostObservation['context'],
    ...(kind === 'omx' ? { omx: dimensions(nativeQuestionOmxDimensions, 'omx') as NativeCodexHostObservation['omx'] } : {}),
    diagnostics: { runtimeVersion: '999.1000.2000', ...(kind === 'omx' ? { omxVersion: '888.777.666' } : {}) }
  };
}

// expose one injected verified-host result
function collector(value: unknown): NativeCodexHostEvidenceCollector {
  return { collect: async () => value };
}

// construct one discovery source around private keyed identities
function discovery(value: unknown): NativeCodexManifestDiscovery {
  return new NativeCodexManifestDiscovery({ evidence: collector(value), identityKey: key, hostBridgeIdentity: bridgeIdentity });
}

describe('native Codex compatibility manifest discovery', () => {
  it('derives deterministic complete identities without returning private evidence', async () => {
    const first = await discovery(observation()).discover('codex', launch);
    const second = await discovery(structuredClone(observation())).discover('codex', launch);
    expect(first).toEqual(second);
    expect(Object.keys(first.dependencies).sort()).toEqual([...nativeQuestionDependencyDimensions].sort());
    expect(Object.keys(first.context).sort()).toEqual([...nativeQuestionContextDimensions].sort());
    expect(first).not.toHaveProperty('omx');
    expect(first.diagnostics).toEqual({ runtimeVersion: '999.1000.2000' });
    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain('/host/');
    expect(serialized).not.toContain('dependency-value');
    expect(serialized).not.toContain('context-value');
    expect(Object.values(first.dependencies).every(value => /^[A-Za-z0-9_-]{43}$/u.test(value))).toBe(true);

    const laterProbe = structuredClone(observation());
    laterProbe.runtime.pid = 5555;
    laterProbe.runtime.startTime = '112233';
    await expect(discovery(laterProbe).discover('codex', launch)).resolves.toEqual(first);
  });

  it('invalidates only dimensions owned by changed executable, config, and model evidence', async () => {
    const baselineObservation = observation();
    const baseline = await discovery(baselineObservation).discover('codex', launch);
    const executableChanged = structuredClone(baselineObservation);
    executableChanged.nativeExecutable.contentSha256 = 'd'.repeat(64);
    const executable = await discovery(executableChanged).discover('codex', launch);
    expect(executable.dependencies.hostExecutableContent).not.toBe(baseline.dependencies.hostExecutableContent);
    expect(executable.dependencies.hostExecutableEntrypoint).not.toBe(baseline.dependencies.hostExecutableEntrypoint);
    expect(executable.dependencies.appServerProtocol).toBe(baseline.dependencies.appServerProtocol);
    expect(executable.context).toEqual(baseline.context);

    const configChanged = structuredClone(baselineObservation);
    configChanged.context.configLayers = [{ label: 'context-configLayers', value: 'different config bytes' }];
    const config = await discovery(configChanged).discover('codex', launch);
    expect(config.context.configLayers).not.toBe(baseline.context.configLayers);
    expect({ ...config.context, configLayers: baseline.context.configLayers }).toEqual(baseline.context);
    expect(config.dependencies).toEqual(baseline.dependencies);

    const selectedLaunch = { ...launch, model: 'gpt-future-1000' };
    const modelChanged = structuredClone(baselineObservation);
    modelChanged.effective.model = selectedLaunch.model;
    const model = await discovery(modelChanged).discover('codex', selectedLaunch);
    expect(model.context.modelFamily).not.toBe(baseline.context.modelFamily);
    expect({ ...model.context, modelFamily: baseline.context.modelFamily }).toEqual(baseline.context);
  });

  it('requires and independently hashes the complete effective OMX surface', async () => {
    const baselineObservation = observation('omx');
    const baseline = await discovery(baselineObservation).discover('omx', launch);
    expect(Object.keys(baseline.omx ?? {}).sort()).toEqual([...nativeQuestionOmxDimensions].sort());
    const changed = structuredClone(baselineObservation);
    changed.omx!.plugin = [{ label: 'omx-plugin', contentSha256: 'e'.repeat(64), bytes: 42 }];
    const updated = await discovery(changed).discover('omx', launch);
    expect(updated.omx!.plugin).not.toBe(baseline.omx!.plugin);
    expect({ ...updated.omx, plugin: baseline.omx!.plugin }).toEqual(baseline.omx);
    expect(updated.dependencies).toEqual(baseline.dependencies);
    expect(updated.context).toEqual(baseline.context);

    const missing = structuredClone(baselineObservation) as unknown as Record<string, unknown>;
    delete missing.omx;
    await expect(discovery(missing).discover('omx', launch)).rejects.toBeInstanceOf(NativeCodexManifestUnavailableError);
  });

  it('fails closed on wrong bridge, changed paths, context mismatch, or incomplete dimensions', async () => {
    const wrongBridge = structuredClone(observation());
    wrongBridge.bridgeIdentity = 'other-bridge';
    const changedPath = structuredClone(observation());
    changedPath.runtime.nativeExecutablePath = '/host/bin/not-the-hashed-native';
    const wrongCwd = structuredClone(observation());
    wrongCwd.effective.cwd = '/host/workspace/other';
    const incomplete = structuredClone(observation()) as unknown as { dependencies: Record<string, unknown> };
    delete incomplete.dependencies.structuredClient;
    const cases: unknown[] = [wrongBridge, changedPath, wrongCwd, incomplete];
    // every missing authority field produces the same content-free failure
    for (const value of cases) await expect(discovery(value).discover('codex', launch)).rejects.toMatchObject({ code: 'native_codex_manifest_unavailable', message: 'native Codex compatibility discovery is unavailable' });
  });

  it('rejects oversized private evidence and hides helper failure details', async () => {
    const oversized = structuredClone(observation());
    oversized.context.instructions = [{ label: 'instructions', value: 'x'.repeat(64 * 1024 + 1) }];
    await expect(discovery(oversized).discover('codex', launch)).rejects.toBeInstanceOf(NativeCodexManifestUnavailableError);

    const failing: NativeCodexHostEvidenceCollector = { collect: async () => { throw new Error('secret path /host/private and token'); } };
    const source = new NativeCodexManifestDiscovery({ evidence: failing, identityKey: key, hostBridgeIdentity: bridgeIdentity });
    await expect(source.discover('codex', launch)).rejects.toMatchObject({ message: 'native Codex compatibility discovery is unavailable' });
  });
});
