import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdapterConfigs } from '../src/adapters/types.js';
import { nativeStockOmxLaunchContext, nativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import { NativeQuestionDiscoveryProblem } from '../src/agent-compatibility/contracts.js';
import type { NativeHookTrustSnapshot } from '../src/agent-compatibility/hook-trust.js';
import { captureStockOmxWorkspaceEligibility } from '../src/transports/stock-omx-owner.js';
import type { HolderWindows } from '../src/transports/structured-agents.js';

// substitute only the host transport and disposable app-server effects
const doubles = vi.hoisted(() => ({ workspaceEligible: vi.fn(), collectStock: vi.fn(), stockHookTrustSnapshot: vi.fn(), trustReviewedStockHooks: vi.fn() }));

vi.mock('../src/adapters/native-codex-host-evidence.js', () => ({
  NativeCodexHostEvidence: class {
    readonly bridgeIdentity = 'stock-runtime-test-bridge';
    collectStock(context: unknown, spec: unknown): Promise<unknown> { return doubles.collectStock(context, spec); }
    stockHookTrustSnapshot(context: unknown, spec: unknown): Promise<unknown> { return doubles.stockHookTrustSnapshot(context, spec); }
    trustReviewedStockHooks(context: unknown, spec: unknown, reviewed: unknown, selected: unknown, authorize: unknown): Promise<unknown> { return doubles.trustReviewedStockHooks(context, spec, reviewed, selected, authorize); }
  },
}));

vi.mock('../src/transports/stock-omx-host-capture.js', () => ({
  StockOmxHostCapture: class {
    // let tests execute the exact workspace predicate without tmux
    workspaceEligible(workspace: string): Promise<boolean> { return doubles.workspaceEligible(workspace); }
  },
}));

import { buildStockOmxRuntime } from '../src/transports/stock-omx-runtime.js';

const configs: AdapterConfigs = {
  codex: { program: '/opt/rac/bin/codex', args: [], env: { HOME: '/home/operator' }, launchable: true },
  omx: { program: '/opt/rac/bin/omx', args: [], env: { HOME: '/home/operator' }, launchable: true },
};

const windows = {} as HolderWindows;
const roots: string[] = [];
const reviewedHooks: NativeHookTrustSnapshot = Object.freeze({
  profile: '/home/operator/.codex', binding: 'a'.repeat(64), hooks: [Object.freeze({
    key: 'plugin@1:hooks/hooks.json:session_start:0:0',
    currentHash: `sha256:${'1'.repeat(64)}/sha256:${'2'.repeat(64)}`,
    event: 'sessionStart', source: 'plugin', sourcePath: '/home/operator/.codex/plugin/hook.js',
    handler: 'command', trustStatus: 'modified', enabled: true, isManaged: false, command: 'node hook.js',
  })],
});
const trustedHooks: NativeHookTrustSnapshot = Object.freeze({
  ...reviewedHooks,
  hooks: reviewedHooks.hooks.map(hook => Object.freeze({ ...hook, trustStatus: 'trusted' })),
});

// create one same-path server/host environment for the dormant factory
async function environment(): Promise<{ root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rac-stock-runtime-'));
  roots.push(root);
  vi.stubEnv('RAC_SERVER_CHECKOUT', root);
  vi.stubEnv('RAC_HOST_REPOSITORY', root);
  vi.stubEnv('RAC_SESSION_SECRET', 'stock-runtime-test-secret');
  vi.stubEnv('RAC_HOST_TMUX_DIR', '');
  return { root };
}

// isolate metadata and host-check doubles between cases
beforeEach(() => {
  doubles.workspaceEligible.mockReset();
  doubles.workspaceEligible.mockResolvedValue(true);
  doubles.collectStock.mockReset();
  doubles.collectStock.mockResolvedValue({ observation: true });
  doubles.stockHookTrustSnapshot.mockReset();
  doubles.stockHookTrustSnapshot.mockResolvedValue(reviewedHooks);
  doubles.trustReviewedStockHooks.mockReset();
  doubles.trustReviewedStockHooks.mockImplementation(async (_context, _spec, _reviewed, _selected, authorize) => {
    // emulate evidence consuming controller authority immediately before its write
    if (!(authorize as () => boolean)()) throw new Error('authorization lost');
    return trustedHooks;
  });
});

afterEach(async () => {
  // remove only test-owned temporary compositions
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

describe('stock OMX runtime factory', () => {
  it('composes a dormant provider and delegates each metadata proof to a unique normalized root', async () => {
    const fixture = await environment();
    const runtime = await buildStockOmxRuntime(windows, configs);
    expect(runtime).toBeDefined();
    expect(Object.keys(runtime!).sort()).toEqual([
      'capture', 'compatibility', 'evidence', 'hookTrust', 'journal', 'lifecycle',
      'manifest', 'metadata', 'provider', 'store',
    ]);
    const selected = nativeStockOmxProcessSpec(configs, {
      omxRoot: join(fixture.root, '.data', 'structured', 'caller-coordinate'),
      hostCheckout: fixture.root,
      model: { model: 'gpt-test', effort: 'high' },
      security: { filesystem: 'danger-full-access', approvals: 'on-request' },
      responseOrigin: 'https://rac.example.test',
    });
    const context = nativeStockOmxLaunchContext('/work/project', selected, { filesystem: 'danger-full-access', approvals: 'on-request' });

    await expect(runtime!.metadata.collect('omx', context)).resolves.toEqual({ observation: true });
    await expect(runtime!.metadata.collect('omx', context)).resolves.toEqual({ observation: true });

    expect(doubles.collectStock).toHaveBeenCalledTimes(2);
    const [firstContext, firstSpec] = doubles.collectStock.mock.calls[0]!;
    const [secondContext, secondSpec] = doubles.collectStock.mock.calls[1]!;
    expect(firstContext).toEqual(context);
    expect(secondContext).toEqual(context);
    expect(firstSpec.stockOmx.omxRoot).toMatch(new RegExp(`^${fixture.root}/\\.data/structured/stock-omx-metadata/metadata-[0-9a-f-]+$`, 'u'));
    expect(secondSpec.stockOmx.omxRoot).not.toBe(firstSpec.stockOmx.omxRoot);
    expect(firstSpec.stockOmx.stateRoot).toBe(join(firstSpec.stockOmx.omxRoot, '.omx', 'state'));
    expect(firstSpec.stockOmx.bootstrapStopper.command).toContain(join(fixture.root, 'scripts', 'stock-omx-bootstrap-stop.py'));
    expect(await readdir(join(fixture.root, '.data', 'structured', 'stock-omx-metadata'))).toEqual([]);
  });

  it('never reuses a failed metadata root', async () => {
    const fixture = await environment();
    const runtime = await buildStockOmxRuntime(windows, configs);
    const selected = nativeStockOmxProcessSpec(configs, {
      omxRoot: join(fixture.root, '.data', 'structured', 'caller-coordinate'),
      hostCheckout: fixture.root,
    });
    const context = nativeStockOmxLaunchContext('/work/project', selected);
    doubles.collectStock.mockRejectedValueOnce(new Error('graceful retirement proof missing'));

    await expect(runtime!.metadata.collect('omx', context)).rejects.toThrow('graceful retirement proof missing');
    await expect(runtime!.metadata.collect('omx', context)).resolves.toEqual({ observation: true });

    expect(doubles.collectStock.mock.calls[1]![1].stockOmx.omxRoot).not.toBe(doubles.collectStock.mock.calls[0]![1].stockOmx.omxRoot);
    expect(await readdir(join(fixture.root, '.data', 'structured', 'stock-omx-metadata'))).toEqual([
      expect.stringMatching(/^metadata-[0-9a-f-]{36}$/u),
    ]);
  });

  // a settled refusal survives lease cleanup without taking up a quarantine slot
  it('preserves review-required admission after removing the retired metadata root', async () => {
    const fixture = await environment();
    const runtime = await buildStockOmxRuntime(windows, configs);
    const context = runtime!.provider.launchContext('/work/project', {});
    doubles.collectStock.mockRejectedValue(new NativeQuestionDiscoveryProblem('omx_hook_trust_required'));

    await expect(runtime!.compatibility.prepareLaunch('omx', context)).resolves.toEqual({
      state: 'refused', readiness: { state: 'unavailable', reason: 'omx_hook_trust_required' },
    });
    expect(await readdir(join(fixture.root, '.data', 'structured', 'stock-omx-metadata'))).toEqual([]);
  });

  // exercise the real host predicate before any compatibility or hook probe can spawn
  it('rejects group-writable workspaces without consuming metadata roots and retries after repair', async () => {
    const fixture = await environment();
    const workspace = join(fixture.root, 'workspace');
    await mkdir(workspace);
    await chmod(workspace, 0o775);
    const runtime = await buildStockOmxRuntime(windows, configs);
    const context = runtime!.provider.launchContext(workspace, {});
    const metadata = join(fixture.root, '.data', 'structured', 'stock-omx-metadata');
    // use the same mode and ownership predicate as the later owner baseline
    doubles.workspaceEligible.mockImplementation(async (path: string) => (await captureStockOmxWorkspaceEligibility(path)).eligible);

    await expect(runtime!.metadata.collect('omx', context)).rejects.toThrow('Stock OMX workspace is ineligible');
    await expect(runtime!.hookTrust.status('omx', context)).rejects.toMatchObject({ code: 'hook_trust_unavailable' });
    expect(doubles.workspaceEligible).toHaveBeenNthCalledWith(1, workspace);
    expect(doubles.workspaceEligible).toHaveBeenNthCalledWith(2, workspace);
    expect(doubles.collectStock).not.toHaveBeenCalled();
    expect(doubles.stockHookTrustSnapshot).not.toHaveBeenCalled();
    expect(await readdir(metadata)).toEqual([]);

    await chmod(workspace, 0o755);
    await expect(runtime!.metadata.collect('omx', context)).resolves.toEqual({ observation: true });
    await expect(runtime!.hookTrust.status('omx', context)).resolves.toEqual({ untrusted: 1 });
    expect(doubles.collectStock).toHaveBeenCalledOnce();
    expect(doubles.stockHookTrustSnapshot).toHaveBeenCalledOnce();
    expect(await readdir(metadata)).toEqual([]);
  });

  it('routes stock hook review and commit through fresh roots and cleans each proved retirement', async () => {
    const fixture = await environment();
    const runtime = await buildStockOmxRuntime(windows, configs);
    const selected = nativeStockOmxProcessSpec(configs, {
      omxRoot: join(fixture.root, '.data', 'structured', 'caller-coordinate'),
      hostCheckout: fixture.root,
    });
    const context = nativeStockOmxLaunchContext('/work/project', selected);

    const preview = await runtime!.hookTrust.preview('controller', 'omx', context);
    const authorize = vi.fn(() => true);
    await expect(runtime!.hookTrust.commit('controller', 'omx', context, preview.reviewId, [preview.hooks[0]!.id], authorize)).resolves.toEqual({ trusted: 1 });

    expect(doubles.stockHookTrustSnapshot).toHaveBeenCalledOnce();
    expect(doubles.trustReviewedStockHooks).toHaveBeenCalledOnce();
    expect(authorize).toHaveBeenCalledOnce();
    expect(doubles.trustReviewedStockHooks.mock.calls[0]![1].stockOmx.omxRoot).not.toBe(doubles.stockHookTrustSnapshot.mock.calls[0]![1].stockOmx.omxRoot);
    expect(await readdir(join(fixture.root, '.data', 'structured', 'stock-omx-metadata'))).toEqual([]);
  });

  it('blocks further root growth after the bounded quarantine fills', async () => {
    const fixture = await environment();
    const runtime = await buildStockOmxRuntime(windows, configs);
    const selected = nativeStockOmxProcessSpec(configs, {
      omxRoot: join(fixture.root, '.data', 'structured', 'caller-coordinate'),
      hostCheckout: fixture.root,
    });
    const context = nativeStockOmxLaunchContext('/work/project', selected);
    doubles.collectStock.mockRejectedValue(new Error('unproved retirement'));

    // each failed operation retains one exact quarantined root
    for (let index = 0; index < 16; index += 1) {
      await expect(runtime!.metadata.collect('omx', context)).rejects.toThrow('unproved retirement');
    }
    await expect(runtime!.metadata.collect('omx', context)).rejects.toThrow('Stock OMX metadata retention limit reached');
    expect(doubles.collectStock).toHaveBeenCalledTimes(16);
    expect(await readdir(join(fixture.root, '.data', 'structured', 'stock-omx-metadata'))).toHaveLength(16);
  });

  it('rejects a changed launch context before collecting host metadata', async () => {
    const fixture = await environment();
    const runtime = await buildStockOmxRuntime(windows, configs);
    const selected = nativeStockOmxProcessSpec(configs, {
      omxRoot: join(fixture.root, '.data', 'structured', 'caller-coordinate'),
      hostCheckout: fixture.root,
    });
    const context = nativeStockOmxLaunchContext('/work/project', selected);

    await expect(runtime!.metadata.collect('omx', { ...context, profile: 'changed-profile' })).rejects.toThrow('Stock OMX metadata context changed');
    await expect(runtime!.metadata.collect('codex', context)).rejects.toThrow('Stock OMX metadata context is invalid');
    expect(doubles.collectStock).not.toHaveBeenCalled();
  });

  it('stays unavailable when server and host cannot share one exact root path', async () => {
    const fixture = await environment();
    const host = join(fixture.root, 'host-view');
    await mkdir(host);
    vi.stubEnv('RAC_HOST_REPOSITORY', host);

    await expect(buildStockOmxRuntime(windows, configs)).resolves.toBeUndefined();
    expect(doubles.collectStock).not.toHaveBeenCalled();
  });

  it('accepts distinct mount names only when independent identities prove one inode', async () => {
    const fixture = await environment();
    const server = join(fixture.root, 'server-view');
    const host = join(fixture.root, 'host-view');
    await mkdir(server);
    await mkdir(host);
    vi.stubEnv('RAC_SERVER_CHECKOUT', server);
    vi.stubEnv('RAC_HOST_REPOSITORY', host);
    const uid = process.getuid!();
    const checkoutIdentity = vi.fn(async (path: string) => ({ path, device: '9', inode: '42', uid }));

    const runtime = await buildStockOmxRuntime(windows, configs, { checkoutIdentity });

    expect(runtime).toBeDefined();
    expect(checkoutIdentity).toHaveBeenCalledWith(server);
    expect(checkoutIdentity).toHaveBeenCalledWith(host);
    expect(await readdir(join(host, '.data', 'structured'))).toEqual(expect.arrayContaining(['stock-omx-conversations', 'stock-omx-metadata']));
  });

  it('refuses a noncanonical host checkout symlink', async () => {
    const fixture = await environment();
    const link = join(fixture.root, 'host-link');
    await symlink(fixture.root, link);
    vi.stubEnv('RAC_HOST_REPOSITORY', link);

    await expect(buildStockOmxRuntime(windows, configs)).resolves.toBeUndefined();
  });

  it('is not wired into the default native runtime', async () => {
    const source = await readFile(new URL('../src/transports/native-codex-runtime.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('stock-omx-runtime');
    expect(source).not.toContain('buildStockOmxRuntime');
  });
});
