import { codexCommands } from '../adapters/codex-tui.js';
import type { ModelInfo, NativeAgentCapabilities, NativeReadKind } from '../transports/structured.js';
import { createHash } from 'node:crypto';

/** Operator controls are not model prompt text. */
export type NativeCommandActionKind = 'read' | 'mutation' | 'browser' | 'prompt' | 'unavailable' | 'excluded';
export type NativeCommandEffectScope = 'conversation' | 'holder' | 'workspace' | 'profile' | 'account' | 'runtime' | 'external' | 'browser';
export type NativeCommandDescriptor = Readonly<{
  rowId: string;
  actionId: string;
  actionKind: NativeCommandActionKind;
  effectScope: NativeCommandEffectScope;
  authority: 'operator' | 'operator-confirmation' | 'none';
  precondition: 'connected' | 'idle' | 'idle-or-read' | 'browser' | 'unavailable';
  confirmation: 'none' | 'explicit';
}>;
export type NativeCommandRow = { value: string; canonicalValue?: string; description?: string; unavailable?: string; tierId?: string; descriptor: NativeCommandDescriptor; actionRevision?: string };
export type NativeActionSelection = { actionId: string; actionRevision: string };
const baseline = codexCommands.slash?.() ?? [];

// reserve verified spellings without creating new execution owners
const aliases = { '/cwd': '/pwd', '/pet': '/pets', '/clean': '/stop' } as const;
const deferred = [
  { value: '/rc', description: 'Manage Codex remote-control pairing', unavailable: 'Remote pairing requires an exact shared daemon owner.', scope: 'runtime' },
  { value: '/remote', description: 'Alias for /rc', unavailable: 'Remote pairing requires an exact shared daemon owner.', scope: 'runtime' },
  { value: '/dot', description: 'Open the opt-in Codex Dot conversation', unavailable: 'Dot requires its own account-scoped messaging transport.', scope: 'account' },
] as const;
// protect fixed commands from dynamic service-tier collisions
const names = new Set([...baseline.map(row => row.name), ...Object.keys(aliases), ...deferred.map(row => row.value)]);

type NativeCommandForm = Readonly<{
  value: string;
  description: string;
  kind: 'read' | 'mutation' | 'browser';
  scope: NativeCommandEffectScope;
  capabilities: readonly (keyof NativeAgentCapabilities)[];
}>;

// list only exact forms already understood by the native or browser owner
const forms: readonly NativeCommandForm[] = [
  { value: '/hooks trust', description: 'Review native hooks before explicitly confirming trust', kind: 'browser', scope: 'profile', capabilities: ['nativeHooksRead'] },
  { value: '/config status', description: 'Inspect the selected native preferences', kind: 'read', scope: 'profile', capabilities: ['nativeDebugConfigRead'] },
  // stage only the supported summary values on the selected conversation
  ...(['auto', 'concise', 'detailed', 'none'] as const).map((summary): NativeCommandForm => ({ value: `/config summary ${summary}`, description: `Select the ${summary} reasoning summary`, kind: 'mutation', scope: 'conversation', capabilities: ['stockConfigSummaryStage'] })),
  { value: '/plan on', description: 'Select native Plan mode', kind: 'mutation', scope: 'conversation', capabilities: ['collaborationModeList', 'turnStartCollaborationMode'] },
  { value: '/plan off', description: 'Select native Default mode', kind: 'mutation', scope: 'conversation', capabilities: ['collaborationModeList', 'turnStartCollaborationMode'] },
  { value: '/plan status', description: 'Read current and pending native collaboration mode', kind: 'read', scope: 'conversation', capabilities: ['collaborationModeList'] },
  { value: '/goal status', description: 'Read the selected native goal', kind: 'read', scope: 'conversation', capabilities: ['threadGoalGet'] },
  { value: '/goal pause', description: 'Pause the selected native goal', kind: 'mutation', scope: 'conversation', capabilities: ['threadGoalGet', 'threadGoalSet'] },
  { value: '/goal resume', description: 'Resume the selected native goal', kind: 'mutation', scope: 'conversation', capabilities: ['threadGoalGet', 'threadGoalSet'] },
  { value: '/goal clear', description: 'Clear the selected native goal', kind: 'mutation', scope: 'conversation', capabilities: ['threadGoalClear'] },
  { value: '/memories status', description: 'Read scoped memory status', kind: 'read', scope: 'profile', capabilities: ['threadMemoryStateRead'] },
  { value: '/memories enabled', description: 'Enable future memory generation for this conversation', kind: 'mutation', scope: 'conversation', capabilities: ['threadMemoryStateRead', 'threadMemoryModeSet'] },
  { value: '/memories disabled', description: 'Disable future memory generation for this conversation', kind: 'mutation', scope: 'conversation', capabilities: ['threadMemoryStateRead', 'threadMemoryModeSet'] },
  { value: '/ide status', description: 'Read bounded IDE connection status', kind: 'read', scope: 'workspace', capabilities: ['threadIdeContextRead'] },
  { value: '/ps status', description: 'Summarize managed native background terminals in the transcript', kind: 'read', scope: 'runtime', capabilities: ['backgroundTerminalList'] },
];

// reference existing RAC surfaces instead of simulating native terminal commands
const equivalents: Readonly<Record<string, string>> = {
  '/presets': 'Use Notes to save reusable prompts and commands.',
  '/config': 'Use Agents settings for future launches, not live profile changes.',
  '/permissions': 'Use the verified launch security choices; in-session permission widening is unavailable.',
  '/resume': 'Use Conversations to choose a saved conversation.',
  '/worktree': 'Use the workspace launcher and selector.',
  '/agents': 'Use the workspace and agent selector.',
  '/raw': 'Open complete authored conversation text, separate from diagnostic events.',
  '/diff': 'Use the workspace Git changes panel.',
  '/mention': 'Use the attachment and workspace file controls.',
  '/quit': 'Use Turn off from the agent power menu.',
  '/exit': 'Use Turn off from the agent power menu.',
  '/review': 'Use the existing dedicated RAC Review workflow.',
  '/voice': 'Use the browser dictation controls.',
  '/theme': 'Use the browser theme settings.',
  '/title': 'Use the workspace browser title preferences.',
  '/personality': 'Named personality selection was removed from the current native command surface.',
};

// no terminal interaction or privileged account/security changes through a prompt
const presentation = new Set(['/keymap', '/vim', '/tui', '/statusline', '/pets', '/theme', '/voice']);
const security = new Set(['/setup-default-sandbox', '/approve', '/experimental', '/logout', '/daemon', '/usage', '/import', '/delete', '/feedback', '/stop']);

const capabilityRows: Readonly<Record<string, keyof NativeAgentCapabilities>> = {
  '/model': 'turnStartModel',
  '/skills': 'skillsList',
  '/rename': 'threadSetName',
  '/fork': 'threadFork',
  '/compact': 'threadCompactStart',
  '/goal': 'threadGoalSet',
  '/plan': 'turnStartCollaborationMode',
  '/recap': 'threadRecap',
  '/memories': 'threadMemoryStateRead',
  '/ide': 'threadIdeContextRead',
  '/ps': 'backgroundTerminalList',
  '/stop': 'backgroundTerminalStopPreview',
  '/warnings': 'nativeWarningsRead',
  '/debug-config': 'nativeDebugConfigRead',
  '/mcp': 'nativeMcpRead',
  '/plugins': 'nativePluginsRead',
  '/usage': 'nativeUsageRead',
  '/hooks': 'nativeHooksRead',
  '/apps': 'nativeAppsRead',
  '/subagents': 'nativeChildrenRead',
  '/agent': 'nativeChildrenRead',
  '/experimental': 'nativeFeatureRead',
  '/permissions': 'stockPermissionsRead',
  '/setup-default-sandbox': 'stockSandboxReadiness',
  '/import': 'stockImportPreview',
  '/logout': 'stockAccountRead',
  '/feedback': 'stockFeedbackPreview',
  '/daemon': 'stockRuntimeRead',
};
// fixed read-only commands have no arbitrary method or parameter passthrough
const nativeReadCommands: Readonly<Record<string, NativeReadKind>> = {
  '/warnings': 'warnings', '/debug-config': 'debug-config', '/mcp': 'mcp',
  '/plugins': 'plugins', '/usage': 'usage', '/hooks': 'hooks', '/apps': 'apps', '/subagents': 'subagents', '/experimental': 'experimental',
  '/config': 'config', '/permissions': 'permissions', '/setup-default-sandbox': 'setup-default-sandbox', '/import': 'import', '/logout': 'logout', '/feedback': 'feedback', '/daemon': 'daemon'
};

/** Resolve a known diagnostics command without accepting RPC method names. */
export const nativeReadCommand = (name: string): NativeReadKind | undefined => Object.hasOwn(nativeReadCommands, name) ? nativeReadCommands[name] : undefined;

const readDescriptions: Readonly<Record<string, string>> = {
  '/plan': 'Use /plan [on|off|status] with verified native Plan and Default presets',
  '/recap': 'Generate a verified recap of the latest settled native thread',
  '/clear': 'Queue a fresh conversation after earlier work finishes',
  '/memories': 'View scoped memory status; changing mode requires verified expected-state authority',
  '/ide': 'Read bounded IDE connection status without injecting editor selections',
  '/ps': 'List native background terminals for the selected thread (read-only)',
  '/stop': 'Preview an exact terminal set, then use the typed confirmed stop control',
  '/warnings': 'Read observed native warning summaries for this connection',
  '/debug-config': 'View redacted native configuration layer summary',
  '/mcp': 'View redacted native MCP configuration summary',
  '/plugins': 'View locally discovered native plugin metadata',
  '/usage': 'View native usage limits (read-only)',
  '/hooks': 'View native hook metadata; /hooks trust opens the exact operator review',
  '/apps': 'View installed native apps from the committed runtime snapshot (read-only)',
  '/subagents': 'View exact native child-thread summaries (read-only)',
  '/experimental': 'View installed feature status (read-only)',
  '/config': 'Open future Agent settings; /config status inspects selected stock preferences',
  '/permissions': 'Inspect declared native permission choices and restrictions (no policy change)',
  '/setup-default-sandbox': 'Inspect stock platform sandbox setup readiness (no provisioning)',
  '/import': 'Preview workspace-only configuration import (no import)',
  '/logout': 'Inspect account and logout scope (no sign-out)',
  '/feedback': 'Inspect feedback data and consent requirements (no upload)',
  '/daemon': 'Inspect the selected runtime owner (no daemon restart or stop)'
};

// browser actions are explicit local controls and cannot be invoked as remote prompt effects
export const nativeBrowserCommands = new Set(['/copy', '/export', '/keymap', '/vim', '/config', '/theme', '/resume', '/diff', '/mention', '/agents', '/raw', '/presets', '/quit', '/exit', '/statusline', '/agent', '/voice', '/title', '/pets', '/review', '/worktree']);
// these controls open existing browser owners; they are not substitutes for upstream mutations
const browserDescriptions: Readonly<Record<string, string>> = {
  '/voice': 'Open browser dictation where supported',
  '/title': 'Configure the selected workspace browser title',
  '/raw': 'Open complete settled authored conversation text',
  '/presets': 'Choose a saved reusable prompt or command',
  '/config': 'Open Agent settings for future launches (does not change the live profile)',
  '/pets': 'Open browser companion preferences',
  '/review': 'Open the separate workspace Review workflow',
  '/worktree': 'Open the workspace selector (does not relocate the current conversation)',
  '/agent': 'Inspect exact native child conversations, read only',
};
const localActions = new Set(['/help', '/new', '/clear', '/status', '/pwd', '/init', ...[...nativeBrowserCommands].filter(name => name !== '/agent')]);

// these scopes describe the owning domain even when its effect is unavailable
const effectScopes: Readonly<Record<string, NativeCommandEffectScope>> = {
  '/presets': 'workspace', '/config': 'profile', '/ide': 'workspace', '/permissions': 'profile', '/setup-default-sandbox': 'runtime', '/experimental': 'profile', '/approve': 'conversation',
  '/memories': 'profile', '/import': 'account', '/hooks': 'profile', '/worktree': 'workspace', '/init': 'workspace', '/agents': 'workspace', '/diff': 'workspace', '/mention': 'workspace',
  '/daemon': 'runtime', '/cd': 'workspace', '/pwd': 'workspace', '/usage': 'account', '/debug-config': 'profile', '/mcp': 'profile', '/apps': 'account', '/plugins': 'profile',
  '/logout': 'account', '/quit': 'holder', '/exit': 'holder', '/feedback': 'external', '/ps': 'runtime', '/stop': 'runtime', '/review': 'workspace',
  '/keymap': 'browser', '/vim': 'browser', '/voice': 'browser', '/copy': 'browser', '/raw': 'browser', '/tui': 'browser', '/theme': 'browser', '/pets': 'browser', '/title': 'browser', '/statusline': 'browser'
};
const confirmedActions = new Set(['/delete', '/archive', '/setup-default-sandbox', '/approve', '/permissions', '/experimental', '/import', '/hooks', '/daemon', '/logout', '/feedback', '/stop', '/usage', '/apps', '/plugins', '/memories']);
const idleActions = new Set(['/new', '/fork', '/rename', '/compact', '/init', '/plan', '/recap', '/stop', '/quit', '/exit']);
const localReads = new Set(['/help', '/pwd', '/status', '/skills', '/ide', '/ps']);

// classify one catalog row without creating a second execution path
function literalDescriptor(name: string, available: boolean): NativeCommandDescriptor {
  const excluded = name === '/tui';
  const actionKind: NativeCommandActionKind = excluded ? 'excluded' : !available ? 'unavailable' : nativeBrowserCommands.has(name) ? 'browser' : name === '/init' ? 'prompt' : localReads.has(name) || nativeReadCommand(name) !== undefined ? 'read' : 'mutation';
  // bounded diagnostics are read-only even when the original command had a privileged action
  const confirmation = actionKind === 'mutation' || actionKind === 'unavailable' ? confirmedActions.has(name) ? 'explicit' : 'none' : 'none';
  return {
    rowId: `literal:${name.slice(1)}`,
    actionId: `native:literal:${name.slice(1)}`,
    actionKind,
    effectScope: effectScopes[name] ?? 'conversation',
    authority: excluded || !available ? 'none' : confirmation === 'explicit' ? 'operator-confirmation' : 'operator',
    precondition: excluded || !available ? 'unavailable' : idleActions.has(name) ? 'idle' : actionKind === 'browser' ? 'browser' : name === '/model' || name === '/goal' || name === '/memories' ? 'idle-or-read' : 'connected',
    confirmation
  };
}

// bind each executable row to the precise current process/selection and dynamic row payload
export function bindNativeAction(row: NativeCommandRow, revision?: string): NativeCommandRow {
  // unavailable rows never receive an operator token
  if (revision === undefined || row.unavailable !== undefined || row.descriptor.actionKind === 'excluded') return row;
  const actionRevision = createHash('sha256').update(JSON.stringify([revision, row.descriptor, row.tierId ?? null, ...(row.canonicalValue === undefined ? [] : [row.canonicalValue])])).digest('base64url');
  return { ...row, actionRevision };
}

// accept only a current server-defined action token, never caller-selected method or scope
export function nativeActionMatches(row: NativeCommandRow, value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || row.unavailable !== undefined || row.actionRevision === undefined) return false;
  const selection = value as Partial<NativeActionSelection>;
  return Object.keys(value).length === 2 && selection.actionId === row.descriptor.actionId && selection.actionRevision === row.actionRevision;
}

// the upstream Init command intentionally submits a scaffold request, not an RPC mutation
export const nativeInitializationPrompt = 'Inspect the current repository and create a concise, repository-specific AGENTS.md contributor guide only if that file does not already exist. Do not overwrite or modify an existing AGENTS.md. Describe relevant source and test locations, development and verification commands, conventions, and contributor checks based on evidence from this workspace. Keep unrelated files unchanged.';

// parse only known slash controls at the beginning of a composer submission
export function nativeOperatorCommand(text: string, dynamic: readonly string[] = []): { name: string; args: string } | undefined {
  // explicit shell escapes must never be translated into model-controlled execution
  if (text.trimStart().startsWith('!')) return { name: '!', args: text.trimStart().slice(1).trim() };
  const match = /^(\/[a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  // file paths and ordinary prose retain their original meaning
  return match !== null && (names.has(match[1]!) || dynamic.includes(match[1]!) || match[1] === '/fast' || match[1] === '/service-tier') ? { name: match[1]!, args: match[2]?.trim() ?? '' } : undefined;
}

// project the frozen historical literal baseline for the parity audit
export function nativeBaselineCommandCatalog(caps?: NativeAgentCapabilities, revision?: string, connected = true): NativeCommandRow[] {
  // resolve each baseline row against the selected process capabilities
  return baseline.map(row => {
    const capability = capabilityRows[row.name];
    const supported = connected && (localActions.has(row.name) || capability !== undefined && caps?.[capability] === true && (row.name !== '/model' || caps.modelList === true) && (row.name !== '/goal' || caps.threadGoalGet === true) && (row.name !== '/plan' || caps.collaborationModeList === true));
    // absent native proof is distinct from an existing equivalent or a terminal-only operation
    const unavailable = supported ? undefined : row.name !== '/tui' && !connected ? 'Reconnect the selected native agent first.' : equivalents[row.name] ?? (capability !== undefined ? 'Not proved for this native connection.' : row.name === '/tui' ? 'Terminal fallback is excluded.' : presentation.has(row.name) ? 'No verified browser equivalent is available.' : security.has(row.name) ? 'No verified, appropriately scoped operator action is available.' : 'No verified native or RAC equivalent is available.');
    return bindNativeAction({ value: row.name, descriptor: literalDescriptor(row.name, supported), description: readDescriptions[row.name] ?? browserDescriptions[row.name] ?? (row.name === '/statusline' ? 'Choose the visible browser transcript status items' : row.name === '/quit' || row.name === '/exit' ? 'Turn off the selected idle agent, keeping its conversation' : row.name === '/init' ? 'Create AGENTS.md from the selected repository without overwriting an existing file' : row.name === '/vim' ? 'Toggle Vim-style draft editing in this browser' : row.name === '/keymap' ? 'Open browser keyboard shortcut settings' : row.name === '/export' ? 'Download complete settled native conversation messages as Markdown' : row.name === '/copy' ? 'Copy the exact latest completed response' : row.description), ...(unavailable === undefined ? {} : { unavailable }) }, revision);
  });
}

// classify a finite supported form without inheriting the bare command's authority
function formDescriptor(form: NativeCommandForm, available: boolean): NativeCommandDescriptor {
  const rowId = `form:${form.value.slice(1).replaceAll(' ', ':')}`;
  return {
    rowId,
    actionId: `native:${rowId}`,
    actionKind: available ? form.kind : 'unavailable',
    effectScope: form.scope,
    authority: available ? 'operator' : 'none',
    precondition: !available ? 'unavailable' : form.kind === 'mutation' ? 'idle' : form.kind === 'browser' ? 'browser' : 'connected',
    confirmation: 'none',
  };
}

// publish the current operator catalogue while preserving the historical audit baseline
export function nativeCommandCatalog(caps?: NativeAgentCapabilities, revision?: string, connected = true): NativeCommandRow[] {
  const rows = nativeBaselineCommandCatalog(caps, revision, connected);
  // copy canonical availability and confirmation but bind a distinct alias action
  for (const [value, canonicalValue] of Object.entries(aliases)) {
    const canonical = rows.find(row => row.value === canonicalValue)!;
    const rowId = `alias:${value.slice(1)}`;
    rows.push(bindNativeAction({ value, canonicalValue, description: `Alias for ${canonicalValue}: ${canonical.description}`, descriptor: { ...canonical.descriptor, rowId, actionId: `native:${rowId}` }, ...(canonical.unavailable === undefined ? {} : { unavailable: canonical.unavailable }) }, revision));
  }
  // inventory unsupported effects without minting a selection token
  for (const { value, description, unavailable, scope } of deferred) {
    rows.push({ value, description, unavailable, descriptor: { ...literalDescriptor(value, false), effectScope: scope } });
  }
  // independent form capability gates preserve availability of unrelated reads
  for (const form of forms) {
    const available = connected && form.capabilities.every(capability => caps?.[capability] === true);
    rows.push(bindNativeAction({ value: form.value, description: form.description, descriptor: formDescriptor(form, available), ...(available ? {} : { unavailable: connected ? 'Not proved for this native connection.' : 'Reconnect the selected native agent first.' }) }, revision));
  }
  return rows;
}

/** Discover dynamic service-tier controls from the selected live model without guessing ids. */
export function nativeServiceTierCatalog(models: readonly ModelInfo[], currentModel: string | undefined, caps?: NativeAgentCapabilities, revision?: string): NativeCommandRow[] {
  const rows = new Map<string, NativeCommandRow>();
  // all previously advertised service-tier names remain inventoried
  for (const model of models) for (const tier of model.serviceTiers ?? []) {
    const value = '/' + tier.name.trim().toLocaleLowerCase();
    if (!/^\/[a-z0-9][a-z0-9-]*$/u.test(value) || names.has(value)) continue;
    const current = model.id === currentModel && caps?.modelList === true && caps.turnStartServiceTier;
    const descriptor: NativeCommandDescriptor = { rowId: `tier:${value.slice(1)}`, actionId: `native:tier:${value.slice(1)}`, actionKind: current ? 'mutation' : 'unavailable', effectScope: 'conversation', authority: current ? 'operator' : 'none', precondition: current ? 'idle' : 'unavailable', confirmation: 'none' };
    const row: NativeCommandRow = { value, descriptor, description: tier.description, ...(current ? { tierId: tier.id } : { unavailable: 'Select a model with this native service tier and a proved turn override.' }) };
    const prior = rows.get(value);
    // never resolve two different ids under one visible command
    if (prior?.tierId !== undefined && row.tierId !== undefined && prior.tierId !== row.tierId) rows.set(value, { value, descriptor: { ...descriptor, actionKind: 'unavailable', authority: 'none', precondition: 'unavailable' }, unavailable: 'Ambiguous native service tier.' });
    else if (prior === undefined || prior.tierId === undefined && row.tierId !== undefined && prior.unavailable !== 'Ambiguous native service tier.') rows.set(value, row);
  }
  return [...rows.values()].sort((left, right) => left.value.localeCompare(right.value)).map(row => bindNativeAction(row, revision));
}

// publish installed skill rows without authorizing ambiguous paths
export function nativeSkillCatalog(skills: readonly { name: string; description?: string; unavailable?: string }[], typed: boolean): NativeCommandRow[] {
  // skill selection remains a prompt action with its existing exact catalog ownership
  return skills.map((skill): NativeCommandRow => {
    const available = typed && skill.unavailable === undefined;
    const unavailable = skill.unavailable ?? (typed ? undefined : 'Native typed skill input is not proved.');
    return {
      value: skill.name,
      description: skill.description,
      descriptor: { rowId: `skill:${skill.name}`, actionId: `native:skill:${skill.name}`, actionKind: available ? 'prompt' : 'unavailable', effectScope: 'conversation', authority: available ? 'operator' : 'none', precondition: available ? 'idle' : 'unavailable', confirmation: 'none' },
      ...(unavailable === undefined ? {} : { unavailable })
    };
  });
}
