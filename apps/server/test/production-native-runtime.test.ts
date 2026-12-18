import { describe, expect, it, vi } from 'vitest';
import type { AdapterConfigs } from '../src/adapters/types.js';
import type { NativeCodexComposition } from '../src/transports/native-codex-runtime.js';
import { buildProductionNativeRuntime } from '../src/transports/production-native-runtime.js';
import type { StockOmxRuntimeComposition } from '../src/transports/stock-omx-runtime.js';
import type { HolderWindows } from '../src/transports/structured-agents.js';

const windows = {} as HolderWindows;
const configs: AdapterConfigs = { omx: { launchable: true, program: '/usr/bin/omx', args: [], env: {} } };
const direct = { compatibility: {}, journal: {}, verifyChild: vi.fn(), verifyRuntime: vi.fn() } as unknown as NativeCodexComposition;
const stock = { provider: {}, hookTrust: {} } as unknown as StockOmxRuntimeComposition;

describe('production native runtime composition', () => {
  // default deployment does not open a stock provider
  it('preserves direct behavior when disabled', async () => {
    const factories = { direct: vi.fn(() => direct), stock: vi.fn(async () => stock) };
    expect(await buildProductionNativeRuntime(windows, configs, false, factories)).toBe(direct);
    expect(factories.stock).not.toHaveBeenCalled();
  });

  // explicit installation opt-in uses only contained admission
  it('attaches the contained provider without changing direct verification', async () => {
    const factories = { direct: vi.fn(() => direct), stock: vi.fn(async () => stock) };
    expect(await buildProductionNativeRuntime(windows, configs, true, factories)).toEqual({ ...direct, stockOmx: stock.provider, stockOmxHookTrust: stock.hookTrust });
    expect(factories.stock).toHaveBeenCalledExactlyOnceWith(windows, configs, { containedLaunches: true });
  });

  // forward the independent installation opt-in to both native providers
  it('enables tooling trust in direct and stock composition only when requested', async () => {
    const factories = { direct: vi.fn(() => direct), stock: vi.fn(async () => stock) };
    await buildProductionNativeRuntime(windows, configs, true, factories, true);
    expect(factories.direct).toHaveBeenCalledExactlyOnceWith(windows, configs, true);
    expect(factories.stock).toHaveBeenCalledExactlyOnceWith(windows, configs, { containedLaunches: true, autoTrustHooks: true });
  });

  // an unavailable preview preserves the launch fence and surviving direct agents
  it('leaves stock admission closed if composition is unavailable', async () => {
    const factories = { direct: vi.fn(() => direct), stock: vi.fn(async () => undefined) };
    expect(await buildProductionNativeRuntime(windows, configs, true, factories)).toBe(direct);
    factories.stock.mockRejectedValueOnce(new Error('unavailable'));
    expect(await buildProductionNativeRuntime(windows, configs, true, factories)).toBe(direct);
  });

  // neither missing direct identity nor a disabled adapter enables stock launch
  it('never selects stock without a direct runtime and launchable adapter', async () => {
    const factories = { direct: vi.fn(() => undefined), stock: vi.fn(async () => stock) };
    expect(await buildProductionNativeRuntime(windows, configs, true, factories)).toBeUndefined();
    expect(await buildProductionNativeRuntime(windows, {}, true, { ...factories, direct: () => direct })).toBe(direct);
    expect(factories.stock).not.toHaveBeenCalled();
  });
});
