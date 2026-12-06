import { describe, expect, it } from 'vitest';
import { nativeCodexProcessSpec } from '../src/adapters/native-codex-launch.js';
import type { AdapterConfigs } from '../src/adapters/types.js';

const configured: AdapterConfigs = {
  codex: { program: '/usr/bin/codex', args: ['-c', 'check_for_update_on_startup=false', '--no-daemon', '--dangerously-bypass-hook-trust'], env: { CODEX_HOME: '/account/codex' }, launchable: true },
  omx: { program: '/usr/bin/omx', args: ['--direct', '--no-alt-screen'], env: { CODEX_HOME: '/account/omx' }, launchable: true }
};

describe('native Codex process launch', () => {
  // both kinds use the real direct app-server program and preserve account configuration
  it('removes terminal flags and does not bypass native hook trust', () => {
    const spec = nativeCodexProcessSpec(configured, 'omx');
    expect(spec.program).toBe('/usr/bin/env');
    expect(spec.args).toContain('/usr/bin/codex');
    expect(spec.args).not.toContain('/usr/bin/omx');
    expect(spec.args).not.toContain('--direct');
    expect(spec.env).toEqual({ CODEX_HOME: '/account/omx' });
    expect(nativeCodexProcessSpec(configured, 'codex').args).not.toContain('--dangerously-bypass-hook-trust');
  });

  // the explicit operator security selection replaces the inherited axes through the existing compiler
  it('preserves approved security and model selections as thread options', () => {
    const spec = nativeCodexProcessSpec(configured, 'codex', { model: { model: 'test-model', effort: 'high' }, security: { filesystem: 'read-only', approvals: 'on-request' } });
    expect(spec).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request', model: { model: 'test-model', effort: 'high' } });
  });

  // an unsupported launch shortcut must not silently change operator permission semantics
  it('rejects unknown native options', () => {
    expect(() => nativeCodexProcessSpec({ ...configured, codex: { ...configured.codex!, args: ['--unknown'] } }, 'codex')).toThrow(/not supported/);
  });
});
