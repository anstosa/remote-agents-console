import { createHash } from 'node:crypto';
import type { AdapterConfigs, LaunchSpec } from './types.js';
import type { NativeQuestionLaunchContext } from '../agent-compatibility/contracts.js';
import type { ModelSetting } from '../transports/structured.js';
import type { NativeLaunchSecurity } from '../launch/options-types.js';
import { compileNativeLaunch } from '../launch/native-options.js';

// only the structured child loses attached-terminal classification
export const nativeCodexDetachedVariables = ['TMUX', 'TMUX_PANE', 'OMX_QUESTION_RETURN_PANE', 'OMX_LEADER_PANE_ID', 'OMX_TMUX_HUD_OWNER', 'OMX_TMUX_HUD_LEADER_PANE', 'RAC_OPENAI_ADMIN_KEY', 'RAC_OPENAI_API_KEY_IDS'] as const;

export type NativeCodexProcessSpec = {
  program: string;
  args: string[];
  env: Record<string, string>;
  sandbox?: string;
  approvalPolicy?: string;
  model?: ModelSetting;
};

// TUI/OMX-wrapper display flags have no protocol meaning; hook trust is not bypassed
const terminalOnly = new Set(['--no-alt-screen', '--no-daemon', '--direct', '--dangerously-bypass-hook-trust']);
const sandboxModes = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const approvalModes = new Set(['untrusted', 'on-failure', 'on-request', 'never']);

// normalize actual managed launch choices without forwarding a TUI or unknown flag
export function nativeCodexProcessSpec(configs: AdapterConfigs, kind: 'codex' | 'omx', choice: { model?: ModelSetting; security?: NativeLaunchSecurity } = {}): NativeCodexProcessSpec {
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
    if (flag === '--dangerously-bypass-approvals-and-sandbox' || kind === 'omx' && flag === '--madmax') {
      // preserve only an already explicitly configured operator policy; hook trust remains required
      sandbox = 'danger-full-access';
      approvalPolicy = 'never';
      continue;
    }
    if (flag === '--high' || flag === '--xhigh') { effort = flag.slice(2); continue; }
    const name = flag.split('=', 1)[0]!;
    // unsupported shortcuts are not silently turned into a different permission policy
    if (!['-c', '--config', '-m', '--model', '-s', '--sandbox', '-a', '--ask-for-approval'].includes(name)) throw new Error('Configured Codex launch option is not supported by the structured transport');
    const value = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : compiled[++index];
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
  return { program: '/usr/bin/env', args: [...nativeCodexDetachedVariables.flatMap(name => ['-u', name]), direct.program, 'app-server', '--listen', 'stdio://', ...settings, '--enable', 'default_mode_request_user_input'], env: { ...authored.env }, ...(sandbox === undefined ? {} : { sandbox }), ...(approvalPolicy === undefined ? {} : { approvalPolicy }), ...(model === undefined ? {} : { model: { model, ...(effort === undefined ? {} : { effort }) } }) };
}

// scope proof reuse to the exact effective launch choice, without publishing its configuration
export function nativeCodexLaunchContext(cwd: string, spec: NativeCodexProcessSpec, security?: NativeLaunchSecurity): NativeQuestionLaunchContext {
  const profile = createHash('sha256').update(JSON.stringify({ program: spec.program, args: spec.args, env: Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b)), sandbox: spec.sandbox, approvalPolicy: spec.approvalPolicy })).digest('hex');
  // inherited controls and an omitted selection compile to the same launch context
  const overrides = Object.fromEntries(Object.entries(security ?? {}).filter(([, value]) => value !== 'inherit')) as NativeLaunchSecurity;
  return { cwd, interactionMode: 'default', profile, ...(Object.keys(overrides).length === 0 ? {} : { security: overrides }), ...(spec.model === undefined ? {} : { model: spec.model.model, ...(spec.model.effort === undefined ? {} : { reasoningEffort: spec.model.effort }) }) };
}
