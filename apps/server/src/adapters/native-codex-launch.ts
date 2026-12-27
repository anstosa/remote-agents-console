import { createHash } from 'node:crypto';
import { isAbsolute, join, normalize } from 'node:path';
import type { AdapterConfigs, LaunchSpec } from './types.js';
import type { NativeQuestionLaunchContext } from '../agent-compatibility/contracts.js';
import type { ModelSetting } from '../transports/structured.js';
import type { NativeLaunchSecurity } from '../launch/options-types.js';
import { compileNativeLaunch } from '../launch/native-options.js';
import { codexBootstrapHookReservation, withCodexResponseUrlContext } from './response-urls.js';
import { stockOmxBootstrapStopper, stockOmxSandboxOverride } from './stock-omx-bootstrap-hook.js';

// a direct app-server must never borrow another terminal, OMX launch or native turn identity
export const nativeCodexDetachedVariables = ['TMUX', 'TMUX_PANE', 'OMX_QUESTION_RETURN_PANE', 'OMX_LEADER_PANE_ID', 'OMX_TMUX_HUD_OWNER', 'OMX_TMUX_HUD_LEADER_PANE', 'OMX_CODEX_LAUNCH_ID', 'OMX_ENTRY_PATH', 'OMX_SESSION_ID', 'OMX_TEAM_WORKER', 'OMX_TEAM_STATE_ROOT', 'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_TOOL_CALL_ID', 'RAC_OPENAI_ADMIN_KEY', 'RAC_OPENAI_API_KEY_IDS'] as const;

export type NativeCodexProcessSpec = {
  program: string;
  args: string[];
  env: Record<string, string>;
  setup?: string;
  responseOrigin?: string;
  sandbox?: string;
  approvalPolicy?: string;
  model?: ModelSetting;
};

export type NativeStockOmxProcessIdentity = Readonly<{
  omxRoot: string;
  stateRoot: string;
  wrapperProgram: string;
  codexProgram: string;
  managed?: Readonly<{ root: string; node: string }>;
  bootstrapStopper: Readonly<{
    eventName: 'sessionStart';
    source: 'sessionFlags';
    sessionFlagGroupOrder: number;
    matcher: 'startup|resume|clear';
    command: string;
    async: false;
    onFailure: 'block';
    timeoutSec: 10;
  }>;
}>;

export type NativeStockOmxProcessSpec = NativeCodexProcessSpec & Readonly<{
  stockOmx: NativeStockOmxProcessIdentity;
}>;

const stockOmxCompatibilityRoot = '<rac-isolated-omx-root>';

// TUI/OMX-wrapper display flags have no protocol meaning; hook trust is not bypassed
const terminalOnly = new Set(['--no-alt-screen', '--no-daemon', '--direct', '--dangerously-bypass-hook-trust']);
const sandboxModes = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const approvalModes = new Set(['untrusted', 'on-failure', 'on-request', 'never']);

// normalize actual managed launch choices without forwarding a TUI or unknown flag
export function nativeCodexProcessSpec(configs: AdapterConfigs, kind: 'codex' | 'omx', choice: { model?: ModelSetting; security?: NativeLaunchSecurity; responseOrigin?: string } = {}): NativeCodexProcessSpec {
  const direct = configs.codex;
  const authored = configs[kind];
  if (direct?.launchable !== true || authored?.launchable !== true || !direct.program.startsWith('/')) throw new Error('Native Codex executable is unavailable');
  const spec: LaunchSpec = { args: [], env: {} };
  const compiled = compileNativeLaunch(kind, { mode: 'fresh' }, authored.args, choice.model === undefined && choice.security === undefined ? undefined : choice, spec).args;
  const settings: string[] = [];
  let sandbox: string | undefined;
  let approvalPolicy: string | undefined;
  let model = choice.model?.model;
  let effort = choice.model?.effort;
  // retain generic Codex configuration and explicit existing security axes
  for (let index = 0; index < compiled.length; index += 1) {
    const flag = compiled[index]!;
    if (terminalOnly.has(flag)) continue;
    // the stock app-server supports strict validation without changing the execution policy
    if (flag === '--strict-config') { settings.push(flag); continue; }
    if (flag === '--dangerously-bypass-approvals-and-sandbox' || kind === 'omx' && flag === '--madmax') {
      // preserve only an already explicitly configured operator policy; hook trust remains required
      sandbox = 'danger-full-access';
      approvalPolicy = 'never';
      continue;
    }
    if (flag === '--high' || flag === '--xhigh') { effort = flag.slice(2); continue; }
    // preserve the native short attached forms accepted by the semantic launch compiler
    const attachedShort = /^(-[cmsa])([^=].*)$/u.exec(flag);
    const name = attachedShort?.[1] ?? flag.split('=', 1)[0]!;
    // unsupported shortcuts are not silently turned into a different permission policy
    if (!['-c', '--config', '-m', '--model', '-s', '--sandbox', '-a', '--ask-for-approval'].includes(name)) throw new Error('Configured Codex launch option is not supported by the structured transport');
    const value = attachedShort?.[2] ?? (flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : compiled[++index]);
    if (value === undefined || value === '' || value.startsWith('--')) throw new Error('Configured Codex launch option is incomplete');
    if (name === '-m' || name === '--model') model = value;
    else if (name === '-s' || name === '--sandbox') {
      if (!sandboxModes.has(value)) throw new Error('Configured Codex filesystem policy is unsupported');
      sandbox = value;
    } else if (name === '-a' || name === '--ask-for-approval') {
      if (!approvalModes.has(value)) throw new Error('Configured Codex approval policy is unsupported');
      approvalPolicy = value;
    } else {
      // preserve ordinary config values but never allow hook-trust bypass through a generic key
      const key = /^\s*([A-Za-z0-9_.-]+)\s*=/u.exec(value)?.[1];
      if (key === undefined || /hook.trust|bypass.hook/u.test(key)) throw new Error('Configured Codex override is incompatible with native hook trust');
      settings.push('-c', value);
    }
  }
  // the wrapper is never the app-server process; both kinds use the configured direct executable
  const contextual = withCodexResponseUrlContext(kind, choice.responseOrigin, { args: [...nativeCodexDetachedVariables.flatMap(name => ['-u', name]), direct.program, 'app-server', '--listen', 'stdio://', ...settings, '--enable', 'default_mode_request_user_input'], env: { ...authored.env } });
  return { program: '/usr/bin/env', args: contextual.args, env: contextual.env ?? {}, ...(authored.setup === undefined ? {} : { setup: authored.setup }), ...(choice.responseOrigin === undefined ? {} : { responseOrigin: choice.responseOrigin }), ...(sandbox === undefined ? {} : { sandbox }), ...(approvalPolicy === undefined ? {} : { approvalPolicy }), ...(model === undefined ? {} : { model: { model, ...(effort === undefined ? {} : { effort }) } }) };
}

// require one canonical-looking private coordinate before it enters argv or hook configuration
function stockOmxPath(path: string, label: string): string {
  // absolute normalized paths prevent cwd-dependent state ownership and ambiguous review bytes
  if (!isAbsolute(path) || normalize(path) !== path || path === '/' || /[\u0000-\u001f\u007f]/u.test(path)) throw new Error(`Native stock OMX ${label} is invalid`);
  return path;
}

// place the application-owned stopper before existing same-layer event groups
function withStockOmxBootstrapStopper(args: readonly string[], declaration: string, reserved: boolean): string[] {
  const result = [...args];
  let selected: { index: number; prefix: string; assignment: string; value: string } | undefined;
  // inspect only native configuration options and stop before a literal prompt tail
  for (let index = 0, tail = result.indexOf('--'); index < (tail < 0 ? result.length : tail); index += 1) {
    const argument = result[index]!;
    let value: string | undefined;
    let valueIndex = index;
    let prefix = '';
    // recognize only the supported separate and attached config spellings
    if (argument === '-c' || argument === '--config') value = result[++valueIndex];
    else {
      // keep the original spelling when extending an attached assignment
      for (const candidate of ['--config=', '-c=', '-c']) {
        // the bare short flag was handled above
        if (argument.startsWith(candidate) && argument.length > candidate.length) {
          value = argument.slice(candidate.length);
          prefix = candidate;
          break;
        }
      }
    }
    // unrelated native options remain untouched
    if (value === undefined) continue;
    const equal = value.indexOf('=');
    const key = value.slice(0, equal).trim();
    const unquoted = key.replaceAll('"', '').replaceAll("'", '');
    // opaque hook parents cannot be safely rewritten into one event array
    if (equal >= 0 && (unquoted === 'hooks' || unquoted.startsWith('hooks.SessionStart.'))) throw new Error('Native stock OMX bootstrap conflicts with an opaque hooks override');
    // only the final same-layer SessionStart override is effective
    if (equal >= 0 && unquoted === 'hooks.SessionStart') selected = { index: valueIndex, prefix, assignment: value.slice(0, equal + 1), value: value.slice(equal + 1) };
    // do not reinterpret a separate config value as another option
    if (valueIndex > index) index = valueIndex;
  }
  // a new event layer appends to installed user/plugin hooks under native trust review
  if (selected === undefined) return [...result, '-c', `hooks.SessionStart=[${declaration}]`];
  const opening = selected.value.search(/\S/u);
  // malformed or non-array event values cannot preserve existing handlers
  if (opening < 0 || selected.value[opening] !== '[') throw new Error('Native stock OMX bootstrap requires SessionStart hook arrays');
  let remaining = selected.value.slice(opening + 1);
  // replace only the reservation introduced by this launch's response URL helper
  if (reserved) {
    const reservation = `${codexBootstrapHookReservation},`;
    // a missing generated reservation must not shift native trust identities
    if (!remaining.startsWith(reservation)) throw new Error('Native stock OMX bootstrap hook reservation is unavailable');
    remaining = remaining.slice(reservation.length);
  }
  result[selected.index] = `${selected.prefix}${selected.assignment}${selected.value.slice(0, opening + 1)}${declaration},${remaining}`;
  return result;
}

// build the opt-in genuine stock wrapper while leaving the legacy plain-Codex OMX path untouched
export function nativeStockOmxProcessSpec(
  configs: AdapterConfigs,
  options: Readonly<{ omxRoot: string; hostCheckout: string; model?: ModelSetting; security?: NativeLaunchSecurity; responseOrigin?: string }>,
): NativeStockOmxProcessSpec {
  const wrapper = configs.omx;
  const codex = configs.codex;
  // both installed entrypoints are fixed dependencies of the wrapper/descendant proof
  if (wrapper?.launchable !== true || codex?.launchable !== true || !wrapper.program.startsWith('/') || !codex.program.startsWith('/')) throw new Error('Native stock OMX executables are unavailable');
  const root = stockOmxPath(options.omxRoot, 'root');
  const stateRoot = join(root, '.omx', 'state');
  // v1 has no supported restrictive tool sandbox
  if (options.security?.sandbox === 'on' || options.security?.filesystem !== undefined
      && !['inherit', 'danger-full-access'].includes(options.security.filesystem)) throw new Error('Stock OMX v1 sandbox is unavailable');
  const base = nativeCodexProcessSpec(configs, 'omx', {
    ...(options.model === undefined ? {} : { model: options.model }),
    security: { ...options.security, filesystem: 'danger-full-access' }
  });
  const codexIndex = base.args.indexOf(codex.program);
  // derive options only from the already-validated direct Codex spec
  if (codexIndex < 0 || base.args.slice(codexIndex, codexIndex + 4).join('\0') !== [codex.program, 'app-server', '--listen', 'stdio://'].join('\0')) throw new Error('Native stock OMX base launch is unavailable');
  const stopper = stockOmxBootstrapStopper(options.hostCheckout);
  // keep hook review bound to a valid application checkout
  if (stopper === undefined) throw new Error('Native stock OMX host checkout is invalid');
  const inherited = ['OMX_ROOT', 'OMX_STATE_ROOT'] as const;
  const assignments = [`OMX_ROOT=${root}`, `OMX_STATE_ROOT=${root}`];
  const wrapperArgs = [
    ...base.args.slice(0, codexIndex),
    ...inherited.flatMap(name => ['-u', name]),
    ...assignments,
    wrapper.program, '--direct', 'app-server', '--listen', 'stdio://',
    ...base.args.slice(codexIndex + 4),
    // process-level commands and threads use the same explicit stock policy
    '-c', stockOmxSandboxOverride
  ];
  const contextual = withCodexResponseUrlContext('omx', options.responseOrigin, {
    args: wrapperArgs,
    env: { ...base.env, OMX_ROOT: root, OMX_STATE_ROOT: root },
  });
  return {
    ...base,
    // keep the stopper's native trust slot stable across workspaces with different url preferences
    args: withStockOmxBootstrapStopper(contextual.args, stopper.declaration, options.responseOrigin !== undefined),
    // the managed publisher is the only updater and disposable metadata needs no watcher
    env: { ...contextual.env, ...(wrapper.updates?.managedOmx === undefined ? {} : { OMX_AUTO_UPDATE: '0', OMX_NOTIFY_FALLBACK: '0' }) },
    ...(options.responseOrigin === undefined ? {} : { responseOrigin: options.responseOrigin }),
    stockOmx: {
      omxRoot: root,
      stateRoot,
      wrapperProgram: wrapper.program,
      codexProgram: codex.program,
      ...(wrapper.updates?.managedOmx === undefined ? {} : { managed: { root: wrapper.updates.managedOmx.root, node: wrapper.updates.managedOmx.node } }),
      bootstrapStopper: {
        eventName: 'sessionStart',
        source: 'sessionFlags',
        sessionFlagGroupOrder: 0,
        matcher: 'startup|resume|clear',
        command: stopper.command,
        async: false,
        onFailure: 'block',
        timeoutSec: 10,
      },
    },
  };
}

// remove only the generated owner coordinate from reusable metadata evidence
export function nativeStockOmxCompatibilitySpec(spec: NativeStockOmxProcessSpec): NativeCodexProcessSpec {
  const rootAssignments = new Map([
    [`OMX_ROOT=${spec.stockOmx.omxRoot}`, `OMX_ROOT=${stockOmxCompatibilityRoot}`],
    [`OMX_STATE_ROOT=${spec.stockOmx.omxRoot}`, `OMX_STATE_ROOT=${stockOmxCompatibilityRoot}`],
  ]);
  const counts = new Map<string, number>();
  const args = spec.args.map(argument => {
    const replacement = rootAssignments.get(argument);
    // only exact generated assignments are compatibility-variable
    if (replacement === undefined) return argument;
    counts.set(argument, (counts.get(argument) ?? 0) + 1);
    return replacement;
  });
  // malformed or multiplied root assignments cannot become reusable evidence
  if ([...rootAssignments].some(([assignment]) => counts.get(assignment) !== 1) || spec.env.OMX_ROOT !== spec.stockOmx.omxRoot || spec.env.OMX_STATE_ROOT !== spec.stockOmx.omxRoot) throw new Error('Native stock OMX compatibility root is unavailable');
  return {
    program: spec.program,
    args,
    env: { ...spec.env, OMX_ROOT: stockOmxCompatibilityRoot, OMX_STATE_ROOT: stockOmxCompatibilityRoot },
    ...(spec.setup === undefined ? {} : { setup: spec.setup }),
    ...(spec.responseOrigin === undefined ? {} : { responseOrigin: spec.responseOrigin }),
    ...(spec.sandbox === undefined ? {} : { sandbox: spec.sandbox }),
    ...(spec.approvalPolicy === undefined ? {} : { approvalPolicy: spec.approvalPolicy }),
    ...(spec.model === undefined ? {} : { model: spec.model }),
  };
}

// identify reusable stock compatibility independently from one live owner root
export function nativeStockOmxLaunchContext(cwd: string, spec: NativeStockOmxProcessSpec, security?: NativeLaunchSecurity): NativeQuestionLaunchContext {
  return nativeCodexLaunchContext(cwd, nativeStockOmxCompatibilitySpec(spec), security);
}

// scope proof reuse to the exact effective launch choice, without publishing its configuration
export function nativeCodexLaunchContext(cwd: string, spec: NativeCodexProcessSpec, security?: NativeLaunchSecurity): NativeQuestionLaunchContext {
  const profile = createHash('sha256').update(JSON.stringify({ program: spec.program, args: spec.args, env: Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b)), setup: spec.setup, responseOrigin: spec.responseOrigin, sandbox: spec.sandbox, approvalPolicy: spec.approvalPolicy })).digest('hex');
  // inherited controls and an omitted selection compile to the same launch context
  const overrides = Object.fromEntries(Object.entries(security ?? {}).filter(([, value]) => value !== 'inherit')) as NativeLaunchSecurity;
  return { cwd, interactionMode: 'default', profile, ...(spec.responseOrigin === undefined ? {} : { responseOrigin: spec.responseOrigin }), ...(Object.keys(overrides).length === 0 ? {} : { security: overrides }), ...(spec.model === undefined ? {} : { model: spec.model.model, ...(spec.model.effort === undefined ? {} : { reasoningEffort: spec.model.effort }) }) };
}
