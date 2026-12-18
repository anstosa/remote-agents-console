import type { AdapterConfigs } from '../adapters/types.js';
import { buildNativeCodexRuntime, type NativeCodexComposition } from './native-codex-runtime.js';
import { buildStockOmxRuntime, type StockOmxRuntimeComposition } from './stock-omx-runtime.js';
import type { HolderWindows } from './structured-agents.js';

/** opt in to the contained provider without changing direct native admission */
export async function buildProductionNativeRuntime(
  windows: HolderWindows,
  configs: AdapterConfigs,
  enableStockOmx: boolean,
  factories: Readonly<{
    direct: typeof buildNativeCodexRuntime;
    stock: (windows: HolderWindows, configs: AdapterConfigs, options: { containedLaunches: true; autoTrustHooks?: true }) => Promise<StockOmxRuntimeComposition | undefined>;
  }> = { direct: buildNativeCodexRuntime, stock: buildStockOmxRuntime },
  autoTrustHooks = false
): Promise<NativeCodexComposition | undefined> {
  const direct = factories.direct(windows, configs, autoTrustHooks);
  // keep existing direct provider behavior and never substitute a diagnostic launch
  if (direct === undefined || !enableStockOmx || configs.omx?.launchable !== true) return direct;
  try {
    const stock = await factories.stock(windows, configs, { containedLaunches: true, ...(autoTrustHooks ? { autoTrustHooks: true as const } : {}) });
    // unavailable stock evidence leaves prospective OMX admission closed
    if (stock === undefined) return direct;
    return Object.freeze({ ...direct, stockOmx: stock.provider, stockOmxHookTrust: stock.hookTrust });
  } catch {
    // an unavailable preview must not break ordinary agent reattachment
    return direct;
  }
}
