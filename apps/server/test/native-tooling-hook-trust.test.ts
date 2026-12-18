import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { NativeHookTrustCandidate } from '../src/agent-compatibility/hook-trust.js';
import { responseUrlSessionHookCommand } from '../src/adapters/response-urls.js';
import { stockOmxBootstrapStopper } from '../src/adapters/stock-omx-bootstrap-hook.js';
import { racGeneratedHook, omxCacheRoot, omxInstalledHook, omxMarketplaceSource } from '../src/adapters/native-tooling-hook-trust.js';

const profile = '/home/rac/.codex';
const root = `${profile}/plugins/cache/oh-my-codex-local/oh-my-codex/99.2.1`;
const sourcePath = `${root}/hooks/hooks.json`;
const pluginId = 'oh-my-codex@oh-my-codex-local';
const command = 'node "${PLUGIN_ROOT}/hooks/codex-native-hook.mjs"';
const hooks = { hooks: { SessionStart: [{ matcher: 'startup|resume', hooks: [{ type: 'command', command }] }] } };
// supply the real canonical declaration hash independently of the matcher
const digest = (value: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const hook: NativeHookTrustCandidate = {
  key: `${pluginId}:hooks/hooks.json:session_start:0:0`,
  currentHash: `${digest({ event_name: 'session_start', hooks: [{ async: false, command, timeout: 600, type: 'command' }], matcher: 'startup|resume' })}/sha256:${'2'.repeat(64)}`,
  event: 'sessionStart',
  source: 'plugin',
  sourcePath,
  handler: 'command',
  trustStatus: 'modified',
  enabled: true,
  isManaged: false,
  pluginId,
  matcher: 'startup|resume',
  async: false,
  timeoutSec: 600,
  command
};

describe('tooling hook provenance', () => {
  // a project cannot install its own marketplace alias with the same name and bytes
  it('requires a matching operator-owned native marketplace origin', () => {
    const row = { name: { type: 'user', file: `${profile}/config.toml` }, version: 'fixture-version' };
    const forged = { ...row, name: { ...row.name, type: 'project' } };
    const source = '/home/rac/npm/lib/node_modules/oh-my-codex';
    const effective = {
      config: { marketplaces: { 'oh-my-codex-local': { source_type: 'local', source } }, plugins: { [pluginId]: { enabled: true } } },
      layers: [row, forged],
      origins: { 'marketplaces.oh-my-codex-local.source': row, 'marketplaces.oh-my-codex-local.source_type': row, [`plugins.${pluginId}.enabled`]: row }
    };
    expect(omxMarketplaceSource(effective, profile)).toBe(source);
    expect(omxMarketplaceSource({ ...effective, origins: { ...effective.origins, 'marketplaces.oh-my-codex-local.source': forged } }, profile)).toBeUndefined();
    expect(omxMarketplaceSource({ ...effective, layers: [forged] }, profile)).toBeUndefined();
  });

  // recognize explicit execution controls only when the verified declaration binds them
  it('matches the full normalized command envelope including native-hidden controls', () => {
    const handler = { type: 'command', command, timeout: 30, statusMessage: 'Tooling',
      onFailure: 'block', includeWorkspaceRoots: true, additionalContextLimit: 1200 };
    const manifest = { hooks: { SessionStart: [{ matcher: hook.matcher, hooks: [handler] }] } };
    const expected = { ...hook, timeoutSec: 30, statusMessage: 'Tooling', additionalContextLimit: 1200,
      currentHash: `${digest({ event_name: 'session_start', hooks: [
        { additionalContextLimit: 1200, async: false, command, includeWorkspaceRoots: true, onFailure: 'block', statusMessage: 'Tooling', timeout: 30, type: 'command' }
      ], matcher: hook.matcher })}/sha256:${'2'.repeat(64)}` };
    expect(omxInstalledHook(expected, { root, manifest })).toBe(true);
    expect(omxInstalledHook({ ...expected, currentHash: hook.currentHash }, { root, manifest })).toBe(false);
    expect(omxInstalledHook({ ...expected, async: true }, { root, manifest })).toBe(false);
    expect(omxInstalledHook({ ...expected, timeoutSec: 60 }, { root, manifest })).toBe(false);
    expect(omxInstalledHook({ ...expected, statusMessage: 'Changed' }, { root, manifest })).toBe(false);
    expect(omxInstalledHook({ ...expected, additionalContextLimit: 800 }, { root, manifest })).toBe(false);
    // hidden changes are detected even when the observed command and fields are identical
    for (const changed of [
      { onFailure: 'continue' }, { includeWorkspaceRoots: false }, { unknownExecutionField: true }
    ]) {
      const changedManifest = { hooks: { SessionStart: [{ matcher: hook.matcher, hooks: [{ ...handler, ...changed }] }] } };
      expect(omxInstalledHook(expected, { root, manifest: changedManifest })).toBe(false);
    }
  });

  // equivalent native defaults match without weakening non-default effects
  it('normalizes explicit default context limits and minimum command timeouts', () => {
    const handler = { type: 'command', command, timeout: 0, additionalContextLimit: 2500 };
    const manifest = { hooks: { SessionStart: [{ matcher: hook.matcher, hooks: [handler] }] } };
    const observed = { ...hook, timeoutSec: 1, currentHash: `${digest({ event_name: 'session_start', hooks: [
      { async: false, command, timeout: 1, type: 'command' }
    ], matcher: hook.matcher })}/sha256:${'2'.repeat(64)}` };
    expect(omxInstalledHook(observed, { root, manifest })).toBe(true);
    expect(omxInstalledHook({ ...observed, additionalContextLimit: 2500 }, { root, manifest })).toBe(true);
    expect(omxInstalledHook({ ...observed, additionalContextLimit: 0 }, { root, manifest })).toBe(false);
  });

  // accept any well-formed installed release, never a project-local plugin
  it('matches the exact native cache and verified installed declaration', () => {
    expect(omxCacheRoot(hook, profile)).toBe(root);
    expect(omxInstalledHook(hook, { root, manifest: hooks })).toBe(true);
    expect(omxInstalledHook({ ...hook, command: command.replace('${PLUGIN_ROOT}', root) }, { root, manifest: hooks })).toBe(true);
    expect(omxCacheRoot({ ...hook, source: 'project' }, profile)).toBeUndefined();
    expect(omxCacheRoot({ ...hook, sourcePath: '/projects/repo/.codex/plugins/oh-my-codex/hooks/hooks.json' }, profile)).toBeUndefined();
    expect(omxCacheRoot({ ...hook, sourcePath: sourcePath.replace('/99.2.1/', '/../') }, profile)).toBeUndefined();
    expect(omxCacheRoot({ ...hook, pluginId: 'oh-my-codex@project' }, profile)).toBeUndefined();
    expect(omxInstalledHook({ ...hook, matcher: 'clear' }, { root, manifest: hooks })).toBe(false);
    expect(omxInstalledHook({ ...hook, command: 'node hook.js' }, { root, manifest: hooks })).toBe(false);
    expect(omxInstalledHook({ ...hook, key: hook.key.replace(':0:0', ':1:0') }, { root, manifest: hooks })).toBe(false);
  });

  // require exact launch-generated flags and native coordinates
  it('trusts only the generated RAC declaration in its own slot', () => {
    const rac: NativeHookTrustCandidate = {
      ...hook, pluginId: undefined, matcher: undefined, source: 'sessionFlags',
      sourcePath: '/<session-flags>/config.toml', key: '/<session-flags>/config.toml:session_start:1:0',
      currentHash: digest({ event_name: 'session_start', hooks: [
        { additionalContextLimit: 1000, async: false, command: responseUrlSessionHookCommand, timeout: 5, type: 'command' }
      ] }),
      command: responseUrlSessionHookCommand, timeoutSec: 5, additionalContextLimit: 1000, async: false
    };
    expect(racGeneratedHook(rac, true)).toBe(true);
    expect(racGeneratedHook(rac, false)).toBe(false);
    expect(racGeneratedHook({ ...rac, source: 'project' }, true)).toBe(false);
    expect(racGeneratedHook({ ...rac, key: rac.key.replace(':1:0', ':2:0') }, true)).toBe(false);
    expect(racGeneratedHook({ ...rac, timeoutSec: 50 }, true)).toBe(false);
    expect(racGeneratedHook({ ...rac, currentHash: hook.currentHash }, true)).toBe(false);
    const stopper = stockOmxBootstrapStopper('/host/rac')!;
    const stock = {
      ...rac, command: stopper.command, matcher: 'startup|resume|clear', timeoutSec: 10,
      currentHash: digest({ event_name: 'session_start', hooks: [
        { async: false, command: stopper.command, onFailure: 'block', timeout: 10, type: 'command' }
      ], matcher: 'startup|resume|clear' }),
      additionalContextLimit: undefined, key: '/<session-flags>/config.toml:session_start:0:0'
    };
    expect(racGeneratedHook(stock, false, stopper.command)).toBe(true);
    expect(racGeneratedHook(stock, false)).toBe(false);
  });
});
