import { describe, expect, it } from 'vitest';
import { codexDiscoveryEvidence } from '../src/transports/codex-preflight.js';

const features = { data: [{ name: 'default_mode_request_user_input', enabled: true }] };
const skills = { data: [{ skills: [{ name: 'deep-interview', enabled: true }] }] };

describe('native Codex metadata preflight', () => {
  // discovery never substitutes for real user-input and hook-execution proof
  it('reports modified OMX hooks without treating enabled as trusted', () => {
    const result = codexDiscoveryEvidence(features, { data: [{ errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', trustStatus: 'modified', enabled: true }, { source: 'plugin', pluginId: 'oh-my-codex@local', trustStatus: 'trusted', enabled: true }, { source: 'plugin', pluginId: 'another-plugin@local', trustStatus: 'trusted', enabled: true }] }] }, skills);
    expect(result).toEqual({ scope: 'candidate-direct-discovery', nativeDefaultMode: true, omxHooks: 2, trustedEnabledOmxHooks: 1, modifiedOmxHooks: 1, hookLoadErrors: 0, enabledOmxInterview: true, ready: false });
  });

  // missing catalogs are unsupported rather than empty successful results
  it('rejects incomplete metadata', () => {
    expect(() => codexDiscoveryEvidence(features, { data: [{ hooks: [] }] }, skills)).toThrow(/incomplete/);
  });
});
