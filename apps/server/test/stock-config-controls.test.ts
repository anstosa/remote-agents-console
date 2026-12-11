import { describe, expect, it, vi } from 'vitest';
import { previewStockFuturePreference, readStockConfigControl, stockConfigMutationScope } from '../src/commands/stock-config-controls.js';

const context = { threadId: 'thread-a', cwd: '/repo', platform: 'linux' as const };

// provide one exact writable base user layer plus safe effective defaults
function configRead(overrides: Record<string, unknown> = {}) {
  return {
    config: {
      analytics: { enabled: true },
      model_verbosity: 'medium',
      model_reasoning_summary: 'concise',
      approval_policy: 'on-request',
      sandbox_mode: 'read-only',
      ...overrides,
    },
    origins: {},
    layers: [{ name: { type: 'user', file: '/private/codex/config.toml', profile: null }, version: 'version-1', config: {} }],
  };
}

describe('stock config controls', () => {
  it('reads only bounded future preferences and keeps private scope out of display lines', async () => {
    const request = vi.fn(async () => configRead());
    const result = await readStockConfigControl(request, 'config', context);

    expect(request).toHaveBeenCalledWith('config/read', { cwd: '/repo', includeLayers: true });
    expect(result).toEqual({
      kind: 'config',
      lines: [
        'Analytics: enabled.',
        'Model verbosity: medium.',
        'Configured reasoning summary default: concise.',
        'A future-profile preference preview is available; applying it still requires separate exact profile authorization.',
      ],
    });
    expect(JSON.stringify(result)).not.toContain('/private');
    expect(JSON.stringify(result)).not.toContain('version-1');
  });

  it('derives only fixed non-authority-changing preference previews', () => {
    const scope = stockConfigMutationScope(configRead(), '/repo')!;

    expect(previewStockFuturePreference(scope, { kind: 'disable-analytics' })).toMatchObject({ keyPath: 'analytics.enabled', value: false, impact: 'future-profile-default' });
    expect(previewStockFuturePreference(scope, { kind: 'model-verbosity', value: 'high' })).toMatchObject({ keyPath: 'model_verbosity', value: 'high', impact: 'future-profile-default' });
    expect(previewStockFuturePreference(scope, { kind: 'reasoning-summary', value: 'none' })).toMatchObject({ keyPath: 'model_reasoning_summary', value: 'none', impact: 'future-profile-default' });
    expect(previewStockFuturePreference(stockConfigMutationScope(configRead({ analytics: { enabled: false } }), '/repo')!, { kind: 'disable-analytics' })).toBeUndefined();
  });

  it('refuses ambiguous or malformed config layers and effective values', () => {
    const duplicate = configRead();
    duplicate.layers.push({ name: { type: 'user', file: '/other/config.toml', profile: null }, version: 'version-2', config: {} });

    expect(stockConfigMutationScope(duplicate, '/repo')).toBeUndefined();
    expect(stockConfigMutationScope({ ...configRead(), config: { analytics: { enabled: 'yes' } } }, '/repo')).toBeUndefined();
    expect(stockConfigMutationScope({ ...configRead(), origins: null }, '/repo')).toBeUndefined();
    expect(stockConfigMutationScope(configRead(), 'relative')).toBeUndefined();
    expect(stockConfigMutationScope({ ...configRead(), layers: [{ name: { type: 'user', file: 'relative/config.toml', profile: null }, version: 'version-1', config: {} }] }, '/repo')).toBeUndefined();
  });

  it('keeps safe config reads available when no writable user layer is proved', async () => {
    const readOnly = { ...configRead(), layers: [{ name: { type: 'system', file: '/etc/codex/config.toml' }, version: 'managed-1', config: {} }] };
    const request = vi.fn(async () => readOnly);

    expect(stockConfigMutationScope(readOnly, '/repo')).toBeUndefined();
    await expect(readStockConfigControl(request, 'config', context)).resolves.toEqual({ kind: 'config', lines: [
      'Analytics: enabled.',
      'Model verbosity: medium.',
      'Configured reasoning summary default: concise.',
      'No exact writable base user layer is proved; preferences are read-only.',
    ] });
  });

  it('paginates the selected-thread experimental catalog without mutation', async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      // return two exact pages and no mutation receipt
      if (method !== 'experimentalFeature/list') throw new Error(`unexpected ${method}`);
      return (params as { cursor?: string }).cursor === undefined
        ? { data: [{ name: 'alpha', stage: 'beta', enabled: true, defaultEnabled: false }], nextCursor: 'next-1' }
        : { data: [{ name: 'bravo', stage: 'stable', enabled: false, defaultEnabled: true }], nextCursor: null };
    });

    await expect(readStockConfigControl(request, 'experimental', context)).resolves.toEqual({ kind: 'experimental', lines: ['alpha: enabled (beta; default disabled).', 'bravo: disabled (stable; default enabled).'] });
    expect(request.mock.calls).toEqual([
      ['experimentalFeature/list', { threadId: 'thread-a', limit: 100 }],
      ['experimentalFeature/list', { threadId: 'thread-a', limit: 100, cursor: 'next-1' }],
    ]);
  });

  it('refuses repeated experimental cursors and duplicate feature names', async () => {
    const repeated = vi.fn(async () => ({ data: [{ name: 'alpha', stage: 'beta', enabled: true, defaultEnabled: false }], nextCursor: 'same' }));
    const duplicate = vi.fn(async (_method: string, params?: unknown) => (params as { cursor?: string }).cursor === undefined
      ? { data: [{ name: 'alpha', stage: 'beta', enabled: true, defaultEnabled: false }], nextCursor: 'next' }
      : { data: [{ name: 'alpha', stage: 'stable', enabled: false, defaultEnabled: true }], nextCursor: null });

    await expect(readStockConfigControl(repeated, 'experimental', context)).resolves.toBeUndefined();
    await expect(readStockConfigControl(duplicate, 'experimental', context)).resolves.toBeUndefined();
  });

  it('lists cwd permission profiles separately from configured future defaults', async () => {
    const request = vi.fn(async (method: string) => {
      // each control reads only its required stock family
      if (method === 'permissionProfile/list') return { data: [{ id: 'read-only', allowed: true, description: 'private prose' }, { id: 'danger-full-access', allowed: false }], nextCursor: null };
      if (method === 'config/read') return configRead();
      throw new Error(`unexpected ${method}`);
    });

    const result = await readStockConfigControl(request, 'permissions', context);
    expect(result).toEqual({ kind: 'permissions', lines: [
      'Configured future approval default: on-request.',
      'Configured future sandbox default: read-only.',
      'read-only: allowed.',
      'danger-full-access: blocked by requirements.',
      'These are future defaults and selectable profiles, not the live thread’s effective permissions.',
    ] });
    expect(JSON.stringify(result)).not.toContain('private prose');
  });

  it('summarizes selected-thread hooks without content-bearing fields', async () => {
    const request = vi.fn(async () => ({ data: [{ cwd: '/repo', hooks: [
      { eventName: 'sessionStart', source: 'plugin', trustStatus: 'trusted', enabled: true, command: '/private/secret', currentHash: 'secret-hash' },
      { eventName: 'stop', source: 'user', trustStatus: 'modified', enabled: false },
    ], warnings: ['private warning'], errors: [{ path: '/private/hook', message: 'private error' }] }] }));

    const result = await readStockConfigControl(request, 'hooks', context);
    expect(request).toHaveBeenCalledWith('hooks/list', { threadId: 'thread-a' });
    expect(result).toEqual({ kind: 'hooks', lines: [
      'Hooks: 2 total; 1 enabled; 1 disabled.',
      'Events: sessionStart: 1, stop: 1.',
      'Sources: plugin: 1, user: 1.',
      'Trust: modified: 1, trusted: 1.',
      'Load diagnostics: 1 warnings; 1 errors.',
      'Commands, paths, hashes, warning text and error text are redacted.',
    ] });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('/private');
  });

  it('reads Windows sandbox readiness but performs no setup on other hosts', async () => {
    const windowsRequest = vi.fn(async () => ({ status: 'updateRequired' }));
    const linuxRequest = vi.fn();
    const unknownRequest = vi.fn();

    await expect(readStockConfigControl(windowsRequest, 'sandbox-readiness', { threadId: 'thread-a', cwd: 'C:\\repo', platform: 'win32' })).resolves.toEqual({ kind: 'sandbox-readiness', lines: ['Windows sandbox readiness: updateRequired.', 'Setup is not started by this read-only control.'] });
    await expect(readStockConfigControl(linuxRequest, 'sandbox-readiness', context)).resolves.toEqual({ kind: 'sandbox-readiness', lines: ['Default sandbox setup is not applicable on this host platform.'] });
    await expect(readStockConfigControl(unknownRequest, 'sandbox-readiness', { threadId: 'thread-a', cwd: '/repo' })).resolves.toEqual({ kind: 'sandbox-readiness', lines: ['Host platform is unknown; sandbox readiness was not queried.'] });
    expect(windowsRequest).toHaveBeenCalledWith('windowsSandbox/readiness', {});
    expect(linuxRequest).not.toHaveBeenCalled();
    expect(unknownRequest).not.toHaveBeenCalled();
  });

  it('rejects unbound thread and cwd contexts before issuing requests', async () => {
    const request = vi.fn();

    await expect(readStockConfigControl(request, 'config', { ...context, threadId: '../thread' })).resolves.toBeUndefined();
    await expect(readStockConfigControl(request, 'config', { ...context, cwd: 'relative' })).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });
});
