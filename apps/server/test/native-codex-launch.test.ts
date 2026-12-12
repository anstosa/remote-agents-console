import { describe, expect, it } from 'vitest';
import { nativeCodexLaunchContext, nativeCodexProcessSpec, nativeStockOmxLaunchContext, nativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import type { AdapterConfigs } from '../src/adapters/types.js';

const configured: AdapterConfigs = {
  codex: { program: '/usr/bin/codex', args: ['-c', 'check_for_update_on_startup=false', '--no-daemon', '--dangerously-bypass-hook-trust'], env: { CODEX_HOME: '/account/codex' }, launchable: true },
  omx: { program: '/usr/bin/omx', args: ['--direct', '--no-alt-screen'], env: { CODEX_HOME: '/account/omx' }, setup: 'prepare-omx-profile', launchable: true }
};

describe('native Codex process launch', () => {
  // v1 uses stock full access without changing approvals or hook trust
  it('sets OMX process and thread sandbox off while preserving native approvals', () => {
    const configs = { ...configured, omx: { ...configured.omx!, args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'] } };
    const stock = nativeStockOmxProcessSpec(configs, { omxRoot: '/private/rac/omx/v1', hostCheckout: '/checkout' });
    expect(stock.sandbox).toBe('danger-full-access');
    expect(stock.approvalPolicy).toBe('on-request');
    expect(stock.args.filter(value => value === 'sandbox_mode="danger-full-access"')).toHaveLength(1);
    expect(stock.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(stock.args).not.toContain('--dangerously-bypass-hook-trust');
    expect(stock.args).not.toContain('workspace-write');
    expect(nativeCodexProcessSpec(configs, 'codex').sandbox).toBeUndefined();
  });

  // unsupported restrictions must never be silently described as enforced
  it.each(['read-only', 'workspace-write'])('rejects an explicit OMX sandbox choice: %s', filesystem => {
    expect(() => nativeStockOmxProcessSpec(configured, {
      omxRoot: '/private/rac/omx/v1', hostCheckout: '/checkout', security: { filesystem }
    })).toThrow(/sandbox is unavailable/);
  });

  // both kinds use the real direct app-server program and preserve account configuration
  it('removes terminal flags and does not bypass native hook trust', () => {
    const spec = nativeCodexProcessSpec(configured, 'omx');
    expect(spec.program).toBe('/usr/bin/env');
    expect(spec.args).toContain('/usr/bin/codex');
    expect(spec.args).not.toContain('/usr/bin/omx');
    expect(spec.args).not.toContain('--direct');
    expect(spec.env).toEqual({ CODEX_HOME: '/account/omx' });
    expect(spec.setup).toBe('prepare-omx-profile');
    expect(nativeCodexProcessSpec(configured, 'codex').args).not.toContain('--dangerously-bypass-hook-trust');
  });

  // neither direct kind may accidentally inherit another OMX launch or native session
  it.each(['codex', 'omx'] as const)('detaches inherited workflow routing identities for %s', kind => {
    const spec = nativeCodexProcessSpec(configured, kind);
    const programIndex = spec.args.indexOf('/usr/bin/codex');
    // each identity is unset before executing the verified direct app-server
    for (const name of ['OMX_CODEX_LAUNCH_ID', 'OMX_ENTRY_PATH', 'OMX_SESSION_ID', 'OMX_TEAM_WORKER', 'OMX_TEAM_STATE_ROOT', 'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_TOOL_CALL_ID']) {
      const index = spec.args.indexOf(name);
      expect(index).toBeGreaterThan(0);
      expect(index).toBeLessThan(programIndex);
      expect(spec.args[index - 1]).toBe('-u');
    }
  });

  // the explicit operator security selection replaces the inherited axes through the existing compiler
  it('preserves approved security and model selections as thread options', () => {
    const spec = nativeCodexProcessSpec(configured, 'codex', { model: { model: 'test-model', effort: 'high' }, security: { filesystem: 'read-only', approvals: 'on-request' } });
    expect(spec).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request', model: { model: 'test-model', effort: 'high' } });
  });

  // bind workspace URL context to the same verified child without bypassing hook trust
  it('propagates and fingerprints the selected response origin', () => {
    const responseOrigin = 'https://workspace.example.test';
    const spec = nativeCodexProcessSpec(configured, 'omx', { responseOrigin });

    expect(spec.responseOrigin).toBe(responseOrigin);
    expect(spec.env.RAC_RESPONSE_URL_INSTRUCTIONS).toContain(responseOrigin);
    expect(spec.args.some(argument => argument.startsWith('hooks.SessionStart='))).toBe(true);
    expect(nativeCodexLaunchContext('/workspace', spec)).toMatchObject({ responseOrigin });
    expect(nativeCodexLaunchContext('/workspace', nativeCodexProcessSpec(configured, 'omx')).profile).not.toBe(nativeCodexLaunchContext('/workspace', spec).profile);
  });

  // an unsupported launch shortcut must not silently change operator permission semantics
  it('rejects unknown native options', () => {
    expect(() => nativeCodexProcessSpec({ ...configured, codex: { ...configured.codex!, args: ['--unknown'] } }, 'codex')).toThrow(/not supported/);
  });

  // documented stock app-server validation and short selectors retain their real semantics
  it('preserves strict config and attached supported selectors without forwarding TUI options', () => {
    const spec = nativeCodexProcessSpec({ ...configured, codex: { ...configured.codex!, args: ['--strict-config', '-mtest-model', '-sread-only', '-aon-request', '-ccheck_for_update_on_startup=false'] } }, 'codex');
    expect(spec.args).toContain('--strict-config');
    expect(spec.args).toContain('check_for_update_on_startup=false');
    expect(spec).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request', model: { model: 'test-model' } });
    expect(spec.args).not.toContain('-mtest-model');
    expect(spec.args).not.toContain('-sread-only');
  });

  // the stock wrapper is an explicit opt-in with one exact private state coordinate
  it('builds the fixed stock OMX wrapper without changing the legacy OMX path', () => {
    const stock = nativeStockOmxProcessSpec(configured, {
      omxRoot: '/private/rac/omx/conversation-1',
      hostCheckout: '/home/ubuntu/remoteagents',
      model: { model: 'test-model', effort: 'high' },
    });
    const wrapperIndex = stock.args.indexOf('/usr/bin/omx');

    expect(wrapperIndex).toBeGreaterThan(0);
    expect(stock.args.slice(wrapperIndex, wrapperIndex + 5)).toEqual(['/usr/bin/omx', '--direct', 'app-server', '--listen', 'stdio://']);
    expect(stock.args).toContain('OMX_ROOT=/private/rac/omx/conversation-1');
    expect(stock.args).toContain('OMX_STATE_ROOT=/private/rac/omx/conversation-1');
    expect(stock.args.some(argument => argument.startsWith('hooks.SessionStart=[') && argument.includes('stock-omx-bootstrap-stop.py'))).toBe(true);
    expect(stock.stockOmx).toEqual({
      omxRoot: '/private/rac/omx/conversation-1',
      stateRoot: '/private/rac/omx/conversation-1/.omx/state',
      wrapperProgram: '/usr/bin/omx',
      codexProgram: '/usr/bin/codex',
      bootstrapStopper: {
        eventName: 'sessionStart',
        source: 'sessionFlags',
        sessionFlagGroupOrder: 0,
        matcher: 'startup|resume|clear',
        command: '"/usr/bin/python3" "/home/ubuntu/remoteagents/scripts/stock-omx-bootstrap-stop.py"',
        async: false,
        onFailure: 'block',
        timeoutSec: 10,
      },
    });
    expect(nativeCodexProcessSpec(configured, 'omx').args).toContain('/usr/bin/codex');
    expect(nativeCodexProcessSpec(configured, 'omx').args).not.toContain('/usr/bin/omx');
  });

  // preserve native trust identities when a workspace adds response url guidance
  it('keeps the bootstrap stopper in group zero before response url guidance', () => {
    const options = { omxRoot: '/private/rac/omx/conversation-1', hostCheckout: '/home/ubuntu/remoteagents' };
    const tunneled = nativeStockOmxProcessSpec(configured, { ...options, responseOrigin: 'https://workspace.example.test' });
    const assignment = tunneled.args.find(argument => argument.startsWith('hooks.SessionStart='))!;

    expect(tunneled.stockOmx.bootstrapStopper.sessionFlagGroupOrder).toBe(0);
    expect(assignment.indexOf('stock-omx-bootstrap-stop.py')).toBeLessThan(assignment.indexOf('RAC_RESPONSE_URL_INSTRUCTIONS'));
  });

  // application hooks extend an existing event array and remain subject to native trust
  it('preserves same-layer SessionStart handlers without coupling compatibility to the private root', () => {
    const withExisting = {
      ...configured,
      omx: { ...configured.omx!, args: ['-c', 'hooks.SessionStart=[{hooks=[{type="command",command="existing"}]}]'] },
    };
    const first = nativeStockOmxProcessSpec(withExisting, {
      omxRoot: '/private/rac/omx/conversation-1',
      hostCheckout: '/home/ubuntu/remoteagents',
      responseOrigin: 'https://workspace.example.test',
    });
    const assignment = first.args.find(argument => argument.startsWith('hooks.SessionStart='));
    const second = nativeStockOmxProcessSpec(withExisting, {
      omxRoot: '/private/rac/omx/conversation-2',
      hostCheckout: '/home/ubuntu/remoteagents',
      responseOrigin: 'https://workspace.example.test',
    });

    expect(assignment).toContain('stock-omx-bootstrap-stop.py');
    expect(assignment).toContain('existing');
    expect(assignment).toContain('RAC_RESPONSE_URL_INSTRUCTIONS');
    expect(nativeCodexLaunchContext('/workspace', first).profile).not.toBe(nativeCodexLaunchContext('/workspace', second).profile);
    expect(nativeStockOmxLaunchContext('/workspace', first).profile).toBe(nativeStockOmxLaunchContext('/workspace', second).profile);
  });

  // no relative, broad, control-bearing or opaque hook coordinate may enter the stock launch
  it.each(['relative/root', '/', '/private/../ambiguous', '/private/control\nroot'])('refuses invalid stock OMX roots: %s', omxRoot => {
    expect(() => nativeStockOmxProcessSpec(configured, { omxRoot, hostCheckout: '/home/ubuntu/remoteagents' })).toThrow(/root is invalid/);
  });
});
