import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { hostHolderRuntime, stockOmxContainedHolderModules } from '../adapters/host-runtime.js';
import { hostPiRuntime } from '../adapters/pi-runtime.js';
import { StockOmxHostCapture } from '../transports/stock-omx-host-capture.js';
import { nativeReplyWorkerModules } from '../reply-suggestions/native-process.js';

// inspect candidate helpers without starting agents or changing console ownership
export function verifyHostRuntime(environment: NodeJS.ProcessEnv = process.env): void {
  // container-only deployments do not execute host helpers
  if (environment.RAC_HOST_TMUX_DIR === undefined) return;
  hostHolderRuntime(environment, undefined, [...stockOmxContainedHolderModules, ...nativeReplyWorkerModules]);
  new StockOmxHostCapture(environment);
  const application = JSON.parse(readFileSync(environment.RAC_CONFIG ?? '', 'utf8')) as { adapters?: { pi?: unknown } };
  // pi additionally needs its host packages and sandbox extension
  if (application.adapters?.pi !== undefined) hostPiRuntime(environment);
}

// run only the fixed read-only preflight when invoked as a command
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    verifyHostRuntime();
    process.stdout.write('[host-runtime] candidate helpers verified\n');
  } catch {
    // never publish private configuration or filesystem details
    process.stderr.write('[host-runtime] candidate helper verification failed\n');
    process.exitCode = 1;
  }
}
