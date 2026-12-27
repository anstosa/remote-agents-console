import { describe, expect, it, vi } from 'vitest';
import { confirmManagedOmxSuccessor, qualifyManagedOmxLaunch, stockOmxInitializerCommand } from '../src/agent-updates/managed-omx-runtime.js';
import type { NativeQuestionDiscovery, NativeQuestionProcessCompatibility } from '../src/agent-compatibility/contracts.js';

const context = { cwd: '/workspace', interactionMode: 'default' as const };
const proof: NativeQuestionProcessCompatibility = {
  kind: 'omx', processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64),
  processProofId: `proof_${'0'.repeat(24)}`, admittedAt: '2026-12-27T00:00:00.000Z'
};

// expose the exact metadata and proof lease without simulating a real worker start
function fixture() {
  const actual = { kind: 'omx', diagnostics: { omxVersion: '1.3.0' } } as NativeQuestionDiscovery;
  const compatibility = {
    prepareLaunch: vi.fn(async () => ({ state: 'admitted', admission: {} }) as never),
    consumeLaunchAdmission: vi.fn(async () => proof),
    verifySpawnedManifest: vi.fn(async () => true),
    releaseLaunchProof: vi.fn()
  };
  const observe = vi.fn(async () => ({ manifest: actual, version: '1.3.0' as string }));
  return { compatibility, actual, observe };
}

describe('managed stock runtime qualification', () => {
  // qualify with matching native plugin and executable evidence and release the admission lease
  it('binds the version floor to the freshly verified native manifest', async () => {
    const f = fixture();
    await expect(qualifyManagedOmxLaunch(context, '1.2.0', f.compatibility, f.observe)).resolves.toEqual({
      version: '1.3.0', generation: proof.processLaunchGeneration, contextClass: proof.contextClass
    });
    expect(f.compatibility.prepareLaunch).toHaveBeenCalledExactlyOnceWith('omx', context);
    expect(f.compatibility.verifySpawnedManifest).toHaveBeenCalledExactlyOnceWith(proof, f.actual);
    expect(f.compatibility.releaseLaunchProof).toHaveBeenCalledExactlyOnceWith(proof);
  });

  // a newer label alone cannot replace plugin, manifest or version continuity evidence
  it.each(['runtime mismatch', 'wrong manifest', 'below floor', 'metadata missing', 'native refusal'])('refuses %s', async scenario => {
    const f = fixture();
    // alter exactly one signal in the otherwise qualified snapshot
    if (scenario === 'runtime mismatch') f.observe.mockResolvedValueOnce({ manifest: f.actual, version: '1.4.0' });
    if (scenario === 'wrong manifest') f.compatibility.verifySpawnedManifest.mockResolvedValueOnce(false);
    if (scenario === 'below floor') f.observe.mockResolvedValueOnce({ manifest: { ...f.actual, diagnostics: { omxVersion: '1.1.0' } }, version: '1.1.0' });
    if (scenario === 'metadata missing') f.observe.mockRejectedValueOnce(new Error('unknown'));
    if (scenario === 'native refusal') f.compatibility.prepareLaunch.mockResolvedValueOnce({ state: 'refused' } as never);
    await expect(qualifyManagedOmxLaunch(context, '1.2.0', f.compatibility, f.observe)).resolves.toBeUndefined();
    expect(f.compatibility.releaseLaunchProof).toHaveBeenCalledTimes(scenario === 'native refusal' ? 0 : 1);
  });

  // require exactly one enabled initializer from the maintained plugin
  it('does not borrow a project hook or duplicate initializer', () => {
    const plugin = { enabled: true, eventName: 'sessionStart', source: 'plugin', pluginId: 'oh-my-codex@oh-my-codex-local', command: 'initialize' };
    const metadata = (...hooks: unknown[]) => ({ data: [{ cwd: '/workspace', hooks }] });
    expect(stockOmxInitializerCommand(metadata(plugin), '/workspace')).toBe('initialize');
    expect(stockOmxInitializerCommand(metadata({ ...plugin, source: 'project' }), '/workspace')).toBeUndefined();
    expect(stockOmxInitializerCommand(metadata(plugin, plugin), '/workspace')).toBeUndefined();
    expect(stockOmxInitializerCommand(metadata(plugin), '/another')).toBeUndefined();
  });

  // only a new live writer on the original conversation and verified candidate can complete activation
  it('requires same-conversation exact-generation successor evidence', () => {
    const selected = { id: 'agent', conversation: 'same-thread', generation: 'old' };
    const target = { version: '1.3.0', generation: proof.processLaunchGeneration, contextClass: proof.contextClass };
    const after = { id: 'agent', conversation: 'same-thread', generation: 'new', connected: true, kind: 'omx' as const,
      version: '1.3.1', stockLaunchGeneration: target.generation, stockContextClass: target.contextClass };
    expect(confirmManagedOmxSuccessor(selected, target, after)).toBe(true);
    expect(confirmManagedOmxSuccessor(selected, target, { ...after, conversation: 'fresh-thread' })).toBe(false);
    expect(confirmManagedOmxSuccessor(selected, target, { ...after, generation: 'old' })).toBe(false);
    expect(confirmManagedOmxSuccessor(selected, target, { ...after, stockLaunchGeneration: 'wrong' })).toBe(false);
    expect(confirmManagedOmxSuccessor(selected, target, { ...after, version: '1.2.0' })).toBe(false);
    expect(confirmManagedOmxSuccessor(selected, target, { ...after, connected: false })).toBe(false);
  });
});
