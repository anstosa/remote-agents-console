import { isAbsolute, join, normalize } from 'node:path';
import { codexResponseUrlHookDeclaration } from './response-urls.js';

// stock launch policy does not select a provider or account
export const stockOmxSandboxOverride = 'sandbox_mode="danger-full-access"';

// preserve ordinary hook trust bytes while escaping shell expansion inside double quotes
function shellArgument(value: string): string {
  return JSON.stringify(value).replaceAll('$', '\\$').replaceAll('`', '\\`');
}

// serialize the fixed reviewed startup stopper without accepting caller command text
export function stockOmxBootstrapStopper(hostCheckout: string): Readonly<{ command: string; declaration: string }> | undefined {
  // only a normalized private checkout can identify the application hook
  if (!isAbsolute(hostCheckout) || normalize(hostCheckout) !== hostCheckout || hostCheckout === '/' || /[\u0000-\u001f\u007f]/u.test(hostCheckout)) return undefined;
  const script = join(hostCheckout, 'scripts', 'stock-omx-bootstrap-stop.py');
  const command = `${shellArgument('/usr/bin/python3')} ${shellArgument(script)}`;
  const declaration = `{matcher="startup|resume|clear",hooks=[{type="command",command=${JSON.stringify(command)},async=false,onFailure="block",timeout=10}]}`;
  return { command, declaration };
}

// recognize only app-owned startup declarations without operator hook groups
export function isStockOmxBootstrapHookOverride(assignment: string, hostCheckout: string): boolean {
  const stopper = stockOmxBootstrapStopper(hostCheckout);
  return stopper !== undefined && (assignment === `hooks.SessionStart=[${stopper.declaration}]`
    || assignment === `hooks.SessionStart=[${stopper.declaration},${codexResponseUrlHookDeclaration}]`);
}
