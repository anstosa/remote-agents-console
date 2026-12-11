import { isObject, type Json, type NativeBackgroundTerminalIdentity, type NativeBackgroundTerminalInventory, type NativeBackgroundTerminalStopPreview, type NativeBackgroundTerminalStopReceipt, type NativeCollaborationCatalog, type NativeCollaborationPreset, type NativeCollaborationReadback, type NativeConfigurationFingerprint, type NativeIdeContext, type NativeSharedScope, type NativeThreadMemoryModeReceipt, type NativeThreadMemoryState, type NativeThreadRecap, type NativeThreadTopology } from './structured.js';

const safeIdentity = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}$/u;
const modeSupports = new Set(['unknown', 'stable', 'experimentalMetadataOnly', 'unsupported']);
const unavailableReasons = new Set(['capabilityMetadataUnavailable', 'summaryOnlyAuthorityEnvelopeUnavailable', 'namedPersonalitySelectionUnavailable', 'stableDaybreakOperationUnavailable']);
const developerOverrides = new Set(['unspecified', 'preserve', 'clear', 'replace']);
const recapGuarantees = new Set(['toolsDisabled', 'mcpDisabled', 'shellDisabled', 'fileWritesDisabled', 'memoryWritesDisabled', 'approvalCallbacksDisabled', 'externalEffectsDisabled', 'inheritedGoalsDisabled', 'inheritedToolConfigurationDisabled', 'widerAuthorityDisabled', 'exactSourceAccountModelRevision', 'sourceRevisionFence', 'selectedThreadUnchanged', 'transcriptTreatedAsUntrustedData', 'typedOutputValidated', 'exactTemporaryThreadCleanupReceipt']);
const approvalPolicies = new Set(['untrusted', 'on-request', 'never']);
const approvalsReviewers = new Set(['user', 'auto_review', 'guardian_subagent']);
const personalities = new Set(['none', 'friendly', 'pragmatic']);
const personalityEffects = new Set(['notRequested', 'bakedPersonalityDisabled', 'namedStyleNotApplied', 'historicalSelectionUnavailable']);
const ideStatuses: ReadonlyMap<string, NativeIdeContext['status']> = new Map([
  ['available', 'available'],
  ['providerUnavailable', 'provider-unavailable'],
  ['providerBusy', 'provider-busy'],
  ['scopeChanged', 'scope-changed'],
  ['invalidProviderResponse', 'invalid-provider-response']
] as const);
const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const backgroundTerminalStatuses: ReadonlyMap<string, 'exit-observed' | 'termination-dispatching' | 'termination-requested' | 'outcome-unconfirmed'> = new Map([
  ['exitObserved', 'exit-observed'],
  ['terminationDispatching', 'termination-dispatching'],
  ['terminationRequested', 'termination-requested'],
  ['outcomeUnconfirmed', 'outcome-unconfirmed']
] as const);

// accept one nonempty bounded native identity or digest
function identity(value: unknown): string | undefined {
  // control characters and unbounded values cannot become operator-visible identities
  if (typeof value !== 'string' || value.length === 0 || value.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value;
}

// accept one bounded native text field without truncating an authoritative response
function boundedText(value: unknown, max: number): string | undefined {
  // malformed or oversized text invalidates the whole typed response
  if (typeof value !== 'string' || value.length > max) return undefined;
  return value;
}

// validate one advertised feature capability
function featureSupport(value: unknown): 'unknown' | 'stable' | 'experimentalMetadataOnly' | 'unsupported' | undefined {
  const feature = isObject(value) ? value : undefined;
  // both the support enum and optional blocker must use the stable vocabulary
  if (feature === undefined || typeof feature.support !== 'string' || !modeSupports.has(feature.support)) return undefined;
  // an unknown blocker cannot be treated as a known stable contract
  if (feature.unavailableReason !== undefined && feature.unavailableReason !== null && (typeof feature.unavailableReason !== 'string' || !unavailableReasons.has(feature.unavailableReason))) return undefined;
  return feature.support as 'unknown' | 'stable' | 'experimentalMetadataOnly' | 'unsupported';
}

// validate capability metadata that this client deliberately does not activate
function inertFeatureCapability(value: unknown): boolean {
  const feature = isObject(value) ? value : undefined;
  // future support enums remain inert as long as their metadata is bounded
  if (feature === undefined || identity(feature.support) === undefined) return false;
  return feature.unavailableReason === null || feature.unavailableReason === undefined || identity(feature.unavailableReason) !== undefined;
}

// collapse metadata-only support into a fail-closed neutral state
function neutralSupport(value: 'unknown' | 'stable' | 'experimentalMetadataOnly' | 'unsupported'): 'stable' | 'unsupported' | 'unknown' {
  // only the exact stable and unsupported claims cross the neutral boundary
  if (value === 'stable' || value === 'unsupported') return value;
  return 'unknown';
}

// validate the stable approval policy without interpreting it as new authority
function approvalPolicy(value: unknown): boolean {
  // scalar policies use the exact stable wire enum
  if (typeof value === 'string') return approvalPolicies.has(value);
  const policy = isObject(value) && isObject(value.granular) ? value.granular : undefined;
  // granular policy is valid only when every authority category is explicit
  if (policy === undefined) return false;
  return typeof policy.sandbox_approval === 'boolean' && typeof policy.rules === 'boolean' && typeof policy.skill_approval === 'boolean' && typeof policy.request_permissions === 'boolean' && typeof policy.mcp_elicitations === 'boolean';
}

// validate one collaboration preset without exposing hidden instructions
function collaborationPreset(value: unknown): NativeCollaborationPreset | undefined {
  const preset = isObject(value) ? value : undefined;
  const name = identity(preset?.name);
  const mode = preset?.mode === null ? undefined : preset?.mode;
  const model = preset?.model === null ? undefined : preset?.model;
  const effort = preset?.reasoning_effort;
  const explicitEffortOverride = preset?.reasoningEffortOverride;
  let reasoningEffortOverride: NativeCollaborationPreset['reasoningEffortOverride'] | undefined;
  // exact names, supported mode kinds, and override semantics are mandatory
  if (preset === undefined || name === undefined || mode !== undefined && mode !== 'plan' && mode !== 'default' || model !== undefined && (typeof model !== 'string' || !safeIdentity.test(model)) || effort !== null && effort !== undefined && (typeof effort !== 'string' || !safeIdentity.test(effort)) || typeof preset.developerInstructions !== 'string' || !developerOverrides.has(preset.developerInstructions)) return undefined;
  // prefer the explicit three-state override and reject contradictory payloads
  if (explicitEffortOverride !== undefined) {
    if (explicitEffortOverride !== 'preserve' && explicitEffortOverride !== 'clear' && explicitEffortOverride !== 'replace') return undefined;
    if (explicitEffortOverride === 'replace' && typeof effort !== 'string' || explicitEffortOverride !== 'replace' && typeof effort === 'string') return undefined;
    reasoningEffortOverride = explicitEffortOverride;
  } else {
    // legacy strings are unambiguous replacements; only the exact built-in Default null is known-preserve
    if (typeof effort === 'string') reasoningEffortOverride = 'replace';
    else if (effort === null && name === 'Default' && mode === 'default') reasoningEffortOverride = 'preserve';
    else return undefined;
  }
  return {
    name,
    ...(mode === undefined ? {} : { mode }),
    ...(model === undefined ? {} : { model }),
    ...(typeof effort === 'string' ? { reasoningEffort: effort } : {}),
    reasoningEffortOverride,
    developerInstructions: preset.developerInstructions as NativeCollaborationPreset['developerInstructions']
  };
}

// validate one stock experimental catalog preset without inventing hidden instructions
function stockCollaborationPreset(value: unknown): NativeCollaborationPreset | undefined {
  const preset = isObject(value) ? value : undefined;
  const name = identity(preset?.name);
  const mode = preset?.mode === null || preset?.mode === undefined ? undefined : preset.mode;
  const model = preset?.model === null || preset?.model === undefined ? undefined : preset.model;
  const hasEffort = preset !== undefined && Object.hasOwn(preset, 'reasoning_effort');
  const effort = preset?.reasoning_effort;
  // stock masks distinguish omission, null and a value as preserve, clear and replace
  if (preset === undefined || name === undefined || mode !== undefined && mode !== 'plan' && mode !== 'default'
      || model !== undefined && (typeof model !== 'string' || !safeIdentity.test(model))
      || hasEffort && effort !== null && (typeof effort !== 'string' || !safeIdentity.test(effort))) return undefined;
  const reasoningEffortOverride: NativeCollaborationPreset['reasoningEffortOverride'] = !hasEffort ? 'preserve' : effort === null ? 'clear' : 'replace';
  return {
    name,
    ...(mode === undefined ? {} : { mode }),
    ...(model === undefined ? {} : { model }),
    ...(typeof effort === 'string' ? { reasoningEffort: effort } : {}),
    reasoningEffortOverride,
    // null at turn/start asks stock Codex for the selected mode's built-in instructions
    developerInstructions: 'replace'
  };
}

// validate the stable capability envelope and reject access-expanding metadata
function collaborationCapabilities(value: unknown): { collaboration: 'stable' | 'unsupported' | 'unknown'; recap: 'stable' | 'unsupported' | 'unknown' } | undefined {
  const capabilities = isObject(value) ? value : undefined;
  const collaboration = featureSupport(capabilities?.collaborationMode);
  const recap = featureSupport(capabilities?.recap);
  const namedPersonalities = inertFeatureCapability(capabilities?.namedPersonalityStyles);
  const daybreak = inertFeatureCapability(capabilities?.daybreakOperation);
  const semantics = isObject(capabilities?.collaborationModeSemantics) ? capabilities.collaborationModeSemantics : undefined;
  const guarantees = Array.isArray(capabilities?.recapRequiredGuarantees) ? capabilities.recapRequiredGuarantees : undefined;
  // all precedence semantics must be explicit booleans
  if (capabilities === undefined || collaboration === undefined || recap === undefined || !namedPersonalities || !daybreak || semantics === undefined || guarantees === undefined || typeof semantics.modeOverridesModel !== 'boolean' || typeof semantics.modeOverridesReasoningEffort !== 'boolean' || typeof semantics.modeOverridesDeveloperInstructions !== 'boolean' || typeof semantics.modePreservesApprovalPolicy !== 'boolean' || typeof semantics.effectiveReadbackRequiresActiveTurn !== 'boolean' || typeof semantics.effectiveReadbackSupportsSettledTurn !== 'boolean') return undefined;
  // duplicate or malformed guarantees cannot prove the recap authority envelope
  if (guarantees.some(item => identity(item) === undefined) || new Set(guarantees).size !== guarantees.length) return undefined;
  // deprecated personality and Daybreak metadata may never imply new access
  if (identity(capabilities.personalityNoneDisablesBakedPersonality) === undefined || identity(capabilities.daybreakPreferenceMetadata) === undefined || capabilities.daybreakPreferenceGrantsAccess !== false) return undefined;
  // stable collaboration requires its documented precedence and settled read-back semantics
  if (collaboration === 'stable' && (!semantics.modeOverridesModel || !semantics.modeOverridesReasoningEffort || !semantics.modeOverridesDeveloperInstructions || !semantics.modePreservesApprovalPolicy || semantics.effectiveReadbackRequiresActiveTurn || !semantics.effectiveReadbackSupportsSettledTurn)) return undefined;
  // stable recap requires the complete known authority guarantee set
  if (recap === 'stable' && [...recapGuarantees].some(item => !guarantees.includes(item))) return undefined;
  return { collaboration: neutralSupport(collaboration), recap: neutralSupport(recap) };
}

// validate one exact collaboration turn read-back
export function nativeCodexCollaborationReadback(value: unknown, conversationId: string, turnId: string): NativeCollaborationReadback | undefined {
  const response = isObject(value) ? value : undefined;
  const effective = isObject(response?.effectiveTurn) ? response.effectiveTurn : undefined;
  const rows = Array.isArray(response?.data) && response.data.length <= 64 ? response.data : undefined;
  const capabilities = collaborationCapabilities(response?.capabilities);
  // read-back must belong to the exact requested thread and turn
  if (effective === undefined || rows === undefined || capabilities?.collaboration !== 'stable' || effective.threadId !== conversationId || effective.turnId !== turnId || effective.status !== 'available' && effective.status !== 'targetUnavailable') return undefined;
  const names = new Set<string>();
  // malformed or duplicate catalog rows invalidate the enclosing read-back
  for (const row of rows) {
    const preset = collaborationPreset(row);
    // partial catalog validation cannot prove the response envelope
    if (preset === undefined || names.has(preset.name)) return undefined;
    names.add(preset.name);
  }
  // unavailable targets carry no substituted settings or source
  if (effective.status === 'targetUnavailable') {
    if (effective.source !== null && effective.source !== undefined || effective.observationRevision !== null && effective.observationRevision !== undefined || effective.settings !== null && effective.settings !== undefined) return undefined;
    return { conversationId, turnId, status: 'target-unavailable' };
  }
  const settings = isObject(effective.settings) ? effective.settings : undefined;
  const revision = identity(effective.observationRevision);
  const source = effective.source === 'activeTurn' ? 'active-turn' : effective.source === 'settledRollout' ? 'settled-rollout' : undefined;
  const mode = settings?.collaborationMode;
  const reviewer = settings?.approvalsReviewer;
  const personality = settings?.personality;
  // available observations require an exact source, digest, and redacted settings record
  if (settings === undefined || revision === undefined || source === undefined || mode !== null && mode !== 'plan' && mode !== 'default' || typeof settings.developerInstructionsPresent !== 'boolean' || typeof settings.developerInstructionsKnown !== 'boolean' || identity(settings.model) === undefined || settings.reasoningEffort !== null && settings.reasoningEffort !== undefined && identity(settings.reasoningEffort) === undefined || !approvalPolicy(settings.approvalPolicy) || reviewer !== null && reviewer !== undefined && (typeof reviewer !== 'string' || !approvalsReviewers.has(reviewer)) || personality !== null && personality !== undefined && (typeof personality !== 'string' || !personalities.has(personality)) || typeof settings.personalityKnown !== 'boolean' || typeof settings.personalityEffect !== 'string' || !personalityEffects.has(settings.personalityEffect)) return undefined;
  return { conversationId, turnId, status: 'available', source, observationRevision: revision, ...(mode === null ? {} : { mode }) };
}

// validate one actual collaboration catalog response
export function nativeCodexCollaborationCatalog(value: unknown): NativeCollaborationCatalog | undefined {
  const response = isObject(value) ? value : undefined;
  const rows = Array.isArray(response?.data) && response.data.length <= 64 ? response.data : undefined;
  const hasCapabilities = response !== undefined && Object.hasOwn(response, 'capabilities');
  const capabilities = collaborationCapabilities(response?.capabilities);
  // global discovery must not smuggle an unrelated turn read-back
  if (response === undefined || rows === undefined || hasCapabilities && capabilities === undefined || response.effectiveTurn !== null && response.effectiveTurn !== undefined) return undefined;
  const presets: NativeCollaborationPreset[] = [];
  const names = new Set<string>();
  // reject malformed or duplicate presets instead of publishing a partial catalog
  for (const row of rows) {
    const preset = capabilities === undefined ? stockCollaborationPreset(row) : collaborationPreset(row);
    // one invalid row invalidates the advertised selection surface
    if (preset === undefined || names.has(preset.name)) return undefined;
    names.add(preset.name);
    presets.push(preset);
  }
  // the generated stock contract is explicitly experimental and has no recap claim
  if (capabilities === undefined) return { presets, collaborationMode: 'experimental', recap: 'unknown' };
  return { presets, collaborationMode: capabilities.collaboration, recap: capabilities.recap };
}

// validate the stock thread-settings event that proves the current mode for one active turn
export function nativeCodexCollaborationObservation(value: unknown, conversationId: string, turnId?: string): NativeCollaborationReadback | undefined {
  const response = isObject(value) ? value : undefined;
  const settings = isObject(response?.threadSettings) ? response.threadSettings : undefined;
  const collaboration = isObject(settings?.collaborationMode) ? settings.collaborationMode : undefined;
  const modeSettings = isObject(collaboration?.settings) ? collaboration.settings : undefined;
  // require the exact thread, native mode enum and complete stock settings envelope
  if (response?.threadId !== conversationId || collaboration?.mode !== 'plan' && collaboration?.mode !== 'default'
      || modeSettings === undefined || identity(modeSettings.model) === undefined
      || modeSettings.reasoning_effort !== null && modeSettings.reasoning_effort !== undefined && identity(modeSettings.reasoning_effort) === undefined
      || modeSettings.developer_instructions !== null && modeSettings.developer_instructions !== undefined && boundedText(modeSettings.developer_instructions, 256 * 1024) === undefined) return undefined;
  return turnId === undefined ? { conversationId, status: 'available', source: 'selected-settings', mode: collaboration.mode } : { conversationId, turnId, status: 'available', source: 'settings-event', mode: collaboration.mode };
}

// only the exact native resume response can prove the effective subsequent-turn mode
export function nativeCodexResumedCollaboration(value: unknown, conversationId: string): NativeCollaborationReadback | undefined {
  const response = isObject(value) ? value : undefined;
  const thread = isObject(response?.thread) ? response.thread : undefined;
  if (thread?.id !== conversationId) return undefined;
  const observed = nativeCodexCollaborationObservation({ threadId: conversationId, threadSettings: { collaborationMode: response?.collaborationMode } }, conversationId);
  return observed === undefined ? undefined : { conversationId, source: 'resumed-settings', status: 'available', mode: observed.mode };
}

// construct the exact stable turn-start collaboration payload
export function nativeCodexCollaborationSelection(preset: NativeCollaborationPreset, currentModel: string | undefined, currentEffort: string | undefined): Json | undefined {
  const model = preset.model ?? currentModel;
  const effort = preset.reasoningEffortOverride === 'replace' ? preset.reasoningEffort : preset.reasoningEffortOverride === 'clear' ? null : currentEffort;
  // only built-in-backed replacements have enough semantics for a faithful selection
  if (preset.mode === undefined || preset.developerInstructions !== 'replace' || model === undefined || !safeIdentity.test(model) || effort !== null && effort !== undefined && !safeIdentity.test(effort)) return undefined;
  return {
    mode: preset.mode,
    settings: {
      model,
      ...(effort === undefined ? {} : { reasoning_effort: effort }),
      // null asks the server to inject its own exact built-in instructions
      developer_instructions: null
    }
  };
}

// validate an exact selected-thread configuration fingerprint
export function nativeCodexConfigurationFingerprint(value: unknown, conversationId: string): NativeConfigurationFingerprint | undefined {
  const response = isObject(value) ? value : undefined;
  const digest = identity(response?.effectiveConfigDigest);
  // another thread or an empty digest cannot establish configuration identity
  if (response?.threadId !== conversationId || digest === undefined) return undefined;
  return { conversationId, effectiveConfigDigest: digest };
}

// validate one recap and its mandatory cleanup receipt
export function nativeCodexThreadRecap(value: unknown, conversationId: string, turnId: string): NativeThreadRecap | undefined {
  const response = isObject(value) ? value : undefined;
  const source = isObject(response?.source) ? response.source : undefined;
  const cleanup = isObject(response?.cleanup) ? response.cleanup : undefined;
  const summary = boundedText(response?.summary, 256 * 1024);
  const nextAction = response?.nextAction === null || response?.nextAction === undefined ? undefined : boundedText(response.nextAction, 64 * 1024);
  const revision = identity(source?.revision);
  const accountRevision = identity(source?.accountRevision);
  const model = identity(source?.model);
  const modelProvider = identity(source?.modelProvider);
  // exact source revision and complete temporary-thread cleanup are mandatory
  if (summary === undefined || nextAction === undefined && response?.nextAction !== null && response?.nextAction !== undefined || source?.turnId !== turnId || revision === undefined || accountRevision === undefined || model === undefined || modelProvider === undefined || cleanup?.ephemeralThreadShutdown !== true || cleanup.managerEntryRemoved !== true) return undefined;
  return { conversationId, turnId, summary, ...(nextAction === undefined ? {} : { nextAction }), sourceRevision: revision, accountRevision, model, modelProvider, cleanedUp: true };
}

// validate one stronger optional scoped memory state response
export function nativeCodexMemoryState(value: unknown, conversationId: string): NativeThreadMemoryState | undefined {
  const response = isObject(value) ? value : undefined;
  const capabilities = isObject(response?.capabilities) ? response.capabilities : undefined;
  const summary = response?.summary === null || response?.summary === undefined ? undefined : boundedText(response.summary, 256 * 1024);
  const mode = response?.futureGenerationMode;
  const statuses: ReadonlyMap<string, NativeThreadMemoryState['summaryStatus']> = new Map([['available', 'available'], ['emptyMissingOrUnreadable', 'empty-missing-or-unreadable'], ['disabledByConfiguration', 'disabled-by-configuration'], ['featureUnavailable', 'feature-unavailable']] as const);
  const status = typeof response?.summaryStatus === 'string' ? statuses.get(response.summaryStatus) : undefined;
  // every capability row and selected pipeline field must be explicit
  if (response?.threadId !== conversationId || response.scope !== 'selectedLocalProfilePipeline' || response.pipeline !== 'v1' && response.pipeline !== 'v2' || status === undefined || summary === undefined && response.summary !== null && response.summary !== undefined || mode !== null && mode !== undefined && mode !== 'enabled' && mode !== 'disabled' || capabilities === undefined || capabilities.scopedSummaryRead !== 'stable' && capabilities.scopedSummaryRead !== 'unsupported' || capabilities.futureGenerationModeSet !== 'stable' && capabilities.futureGenerationModeSet !== 'unsupported' || capabilities.globalReset !== 'stable' && capabilities.globalReset !== 'unsupported') return undefined;
  // unavailable or disabled summaries cannot carry substituted text
  if (status !== 'available' && summary !== undefined) return undefined;
  return { conversationId, scope: 'selected-local-profile-pipeline', pipeline: response.pipeline, summaryStatus: status, ...(summary === undefined ? {} : { summary }), ...(mode === null || mode === undefined ? {} : { futureGenerationMode: mode }), futureGenerationModeSet: capabilities.futureGenerationModeSet };
}

// validate one stock summary and optional profile readiness response without mutation authority
export function nativeCodexStockMemoryState(value: unknown, conversationId: string, statusValue?: unknown): NativeThreadMemoryState | undefined {
  const response = isObject(value) ? value : undefined;
  const summary = response?.summary === null || response?.summary === undefined ? undefined : boundedText(response.summary, 256 * 1024);
  const stockStatus = statusValue === undefined ? undefined : isObject(statusValue) ? statusValue : null;
  const consolidated = stockStatus === undefined ? undefined : stockStatus?.v2ConsolidatedThreads;
  const ready = stockStatus === undefined ? undefined : stockStatus?.v2Ready;
  // stock summary null intentionally conflates disabled, absent, unreadable and blank states
  if (response === undefined || summary === undefined && response.summary !== null && response.summary !== undefined
      || summary !== undefined && summary.trim() === '' || stockStatus === null
      || stockStatus !== undefined && (typeof ready !== 'boolean' || !Number.isSafeInteger(consolidated) || Number(consolidated) < 0)) return undefined;
  return {
    conversationId,
    scope: 'selected-local-profile-pipeline',
    summaryStatus: summary === undefined ? 'unavailable-or-disabled' : 'available',
    ...(summary === undefined ? {} : { summary }),
    ...(stockStatus === undefined ? {} : { v2Ready: ready as boolean, v2ConsolidatedThreads: Number(consolidated) }),
    futureGenerationModeSet: 'unsupported'
  };
}

// validate one exact managed process incarnation without accepting shell or host PID syntax
function backgroundTerminalIdentity(value: unknown): NativeBackgroundTerminalIdentity | undefined {
  const terminal = isObject(value) ? value : undefined;
  const itemId = terminal?.itemId;
  const processId = terminal?.processId;
  const generation = terminal?.generation;
  const numericProcessId = typeof processId === 'string' ? Number(processId) : Number.NaN;
  // mirror the stable i32, canonical UUID, and bounded item identity contract
  if (typeof itemId !== 'string' || itemId.length === 0 || itemId.length > 1_024 || /[\u0000-\u001f\u007f]/u.test(itemId)
      || typeof processId !== 'string' || !Number.isInteger(numericProcessId) || numericProcessId < -2_147_483_648 || numericProcessId > 2_147_483_647 || String(numericProcessId) !== processId
      || typeof generation !== 'string' || !canonicalUuid.test(generation)) return undefined;
  return { itemId, processId, generation };
}

// validate one stock read-only terminal identity without turning its process id into stop authority
function stockBackgroundTerminalIdentity(value: unknown): NativeBackgroundTerminalIdentity | undefined {
  const terminal = isObject(value) ? value : undefined;
  const itemId = identity(terminal?.itemId);
  const processId = identity(terminal?.processId);
  // command and cwd are required by the stock response even though neither is displayed
  if (terminal === undefined || itemId === undefined || processId === undefined || boundedText(terminal.command, 64 * 1024) === undefined || boundedText(terminal.cwd, 4_096) === undefined) return undefined;
  return { itemId, processId };
}

/** One bounded stock terminal page before exact pagination is completed. */
export type NativeCodexBackgroundTerminalPage = Readonly<{ terminals: readonly NativeBackgroundTerminalIdentity[]; nextCursor?: string }>;

// validate one stock read-only terminal page and its opaque continuation
export function nativeCodexBackgroundTerminalPage(value: unknown): NativeCodexBackgroundTerminalPage | undefined {
  const response = isObject(value) ? value : undefined;
  const rows = Array.isArray(response?.data) && response.data.length <= 100 ? response.data : undefined;
  const nextCursor = response?.nextCursor === null || response?.nextCursor === undefined ? undefined : identity(response.nextCursor);
  // an invalid cursor or any malformed row invalidates the complete page
  if (rows === undefined || nextCursor === undefined && response?.nextCursor !== null && response?.nextCursor !== undefined) return undefined;
  const terminals: NativeBackgroundTerminalIdentity[] = [];
  const processIds = new Set<string>();
  // duplicate process handles cannot represent a complete inventory page
  for (const row of rows) {
    const terminal = stockBackgroundTerminalIdentity(row);
    // every stock row must remain distinct and non-authoritative
    if (terminal === undefined || processIds.has(terminal.processId)) return undefined;
    processIds.add(terminal.processId);
    terminals.push(terminal);
  }
  return { terminals, ...(nextCursor === undefined ? {} : { nextCursor }) };
}

// construct one complete stock inventory only after pagination and duplicate checks finish
export function nativeCodexStockBackgroundTerminals(terminals: readonly NativeBackgroundTerminalIdentity[], conversationId: string): NativeBackgroundTerminalInventory | undefined {
  const processIds = new Set<string>();
  // stock rows never contain the generation receipt required for termination
  if (terminals.length > 800) return undefined;
  // refuse duplicate or accidentally authoritative-looking rows across pages
  for (const terminal of terminals) {
    if (identity(terminal.itemId) === undefined || identity(terminal.processId) === undefined || terminal.generation !== undefined || processIds.has(terminal.processId)) return undefined;
    processIds.add(terminal.processId);
  }
  return { conversationId, terminals: [...terminals], canPreviewStop: false };
}

// validate one complete bounded process set and reject process-id reuse
function backgroundTerminalSet(value: unknown): NativeBackgroundTerminalIdentity[] | undefined {
  if (!Array.isArray(value) || value.length > 64) return undefined;
  const terminals: NativeBackgroundTerminalIdentity[] = [];
  const processIds = new Set<string>();
  // one malformed or reused process identity invalidates the whole authority set
  for (const candidate of value) {
    const terminal = backgroundTerminalIdentity(candidate);
    if (terminal === undefined || processIds.has(terminal.processId)) return undefined;
    processIds.add(terminal.processId);
    terminals.push(terminal);
  }
  return terminals;
}

// normalize one explicit nonempty operator selection before any native preview request
export function nativeCodexBackgroundTerminalSelection(value: unknown): readonly NativeBackgroundTerminalIdentity[] | undefined {
  const terminals = backgroundTerminalSet(value);
  return terminals === undefined || terminals.length === 0 ? undefined : terminals;
}

// compare unordered process incarnations without weakening item or generation identity
function sameBackgroundTerminalSet(left: readonly NativeBackgroundTerminalIdentity[], right: readonly NativeBackgroundTerminalIdentity[]): boolean {
  if (left.length !== right.length) return false;
  const identities = new Set(left.map(terminal => JSON.stringify([terminal.itemId, terminal.processId, terminal.generation])));
  return identities.size === left.length && right.every(terminal => identities.has(JSON.stringify([terminal.itemId, terminal.processId, terminal.generation])));
}

// validate one actual exact-thread background terminal inventory
export function nativeCodexBackgroundTerminals(value: unknown, conversationId: string): NativeBackgroundTerminalInventory | undefined {
  const response = isObject(value) ? value : undefined;
  const terminals = backgroundTerminalSet(response?.terminals);
  if (response?.threadId !== conversationId || terminals === undefined || typeof response.canPreviewStop !== 'boolean') return undefined;
  return { conversationId, terminals, canPreviewStop: response.canPreviewStop };
}

// validate one preview against the exact requested affected set
export function nativeCodexBackgroundTerminalStopPreview(value: unknown, conversationId: string, request: Readonly<{ all: boolean; terminals: readonly NativeBackgroundTerminalIdentity[] }>): NativeBackgroundTerminalStopPreview | undefined {
  const response = isObject(value) ? value : undefined;
  const requested = backgroundTerminalSet(request.terminals);
  const terminals = backgroundTerminalSet(response?.terminals);
  const operationId = response?.operationId;
  const expiresInMs = response?.expiresInMs;
  // previews must be nonempty, short lived, committable, and identical to the requested set
  if (typeof request.all !== 'boolean' || requested === undefined || requested.length === 0 || response?.threadId !== conversationId || response.all !== request.all
      || terminals === undefined || !sameBackgroundTerminalSet(terminals, requested) || typeof operationId !== 'string' || !canonicalUuid.test(operationId)
      || !Number.isSafeInteger(expiresInMs) || (expiresInMs as number) <= 0 || (expiresInMs as number) > 120_000 || response.canCommit !== true) return undefined;
  return { conversationId, all: request.all, terminals, operationId, expiresInMs: expiresInMs as number, canCommit: true };
}

// validate one commit receipt against its consumed operation and exact previewed set
export function nativeCodexBackgroundTerminalStopReceipt(value: unknown, conversationId: string, operationId: string, terminals: readonly NativeBackgroundTerminalIdentity[]): NativeBackgroundTerminalStopReceipt | undefined {
  const response = isObject(value) ? value : undefined;
  const expected = backgroundTerminalSet(terminals);
  const rawOutcomes = Array.isArray(response?.outcomes) && response.outcomes.length <= 64 ? response.outcomes : undefined;
  if (!canonicalUuid.test(operationId) || expected === undefined || expected.length === 0 || response?.threadId !== conversationId || response.operationId !== operationId || typeof response.terminal !== 'boolean' || typeof response.complete !== 'boolean' || rawOutcomes === undefined) return undefined;
  const outcomes: NativeBackgroundTerminalStopReceipt['outcomes'][number][] = [];
  // every affected process must have exactly one recognized outcome
  for (const rawOutcome of rawOutcomes) {
    const outcome = isObject(rawOutcome) ? rawOutcome : undefined;
    const terminal = backgroundTerminalIdentity(outcome?.terminal);
    const status = typeof outcome?.status === 'string' ? backgroundTerminalStatuses.get(outcome.status) : undefined;
    if (terminal === undefined || status === undefined) return undefined;
    outcomes.push({ terminal, status });
  }
  if (!sameBackgroundTerminalSet(outcomes.map(outcome => outcome.terminal), expected) || response.complete && (!response.terminal || outcomes.some(outcome => outcome.status !== 'exit-observed'))) return undefined;
  return { conversationId, operationId, terminal: response.terminal, complete: response.complete, outcomes };
}

// validate one future-generation memory compare-and-set receipt
export function nativeCodexMemoryModeReceipt(value: unknown, conversationId: string, expected: 'enabled' | 'disabled', mode: 'enabled' | 'disabled'): NativeThreadMemoryModeReceipt | undefined {
  const response = isObject(value) ? value : undefined;
  const revision = identity(response?.receiptRevision);
  const changed = expected !== mode;
  // the response must prove the exact requested transition and no active-memory rewrite
  if (response?.threadId !== conversationId || response.previousMode !== expected || response.resultingMode !== mode || response.changed !== changed || revision === undefined || response.changesActiveMemoryUse !== false) return undefined;
  return { conversationId, previousMode: expected, resultingMode: mode, changed, receiptRevision: revision, changesActiveMemoryUse: false };
}

// validate read-only topology metadata for the exact selected thread
export function nativeCodexTopology(value: unknown, conversationId: string): NativeThreadTopology | undefined {
  const response = isObject(value) ? value : undefined;
  const thread = isObject(response?.thread) ? response.thread : undefined;
  const capabilities = isObject(response?.capabilities) ? response.capabilities : undefined;
  const generation = identity(response?.generation);
  const creatorUserId = response?.creatorUserId === null || response?.creatorUserId === undefined ? undefined : identity(response.creatorUserId);
  const creatorAccountId = response?.creatorAccountId === null || response?.creatorAccountId === undefined ? undefined : identity(response.creatorAccountId);
  // topology never infers writable ownership from an incomplete capability record
  if (thread?.id !== conversationId || generation === undefined || creatorUserId === undefined && response?.creatorUserId !== null && response?.creatorUserId !== undefined || creatorAccountId === undefined && response?.creatorAccountId !== null && response?.creatorAccountId !== undefined || capabilities === undefined || typeof capabilities.canInspect !== 'boolean' || typeof capabilities.canSelectForDisplay !== 'boolean' || typeof capabilities.canBecomeWritable !== 'boolean' || typeof capabilities.canAcceptDirectInput !== 'boolean' || typeof capabilities.canCloseSideChat !== 'boolean') return undefined;
  return { conversationId, generation, ...(creatorUserId === undefined ? {} : { creatorUserId }), ...(creatorAccountId === undefined ? {} : { creatorAccountId }), canInspect: capabilities.canInspect, canSelectForDisplay: capabilities.canSelectForDisplay, canBecomeWritable: capabilities.canBecomeWritable, canAcceptDirectInput: capabilities.canAcceptDirectInput, canCloseSideChat: capabilities.canCloseSideChat };
}

// validate one zero-based UTF-16 editor position
function idePosition(value: unknown): Readonly<{ line: number; character: number }> | undefined {
  const position = isObject(value) ? value : undefined;
  // positions must be bounded nonnegative integers
  if (position === undefined || !Number.isSafeInteger(position.line) || !Number.isSafeInteger(position.character) || (position.line as number) < 0 || (position.character as number) < 0) return undefined;
  return { line: position.line as number, character: position.character as number };
}

// accept only one bounded workspace-relative path
function relativePath(value: unknown): string | undefined {
  // absolute and parent-traversing paths cannot be published as workspace selections
  if (typeof value !== 'string' || value.length === 0 || value.length > 4_096 || value.startsWith('/') || value.startsWith('\\') || value.split(/[\\/]/u).some(part => part === '..') || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value;
}

// validate launch-provider IDE context as untrusted user data
export function nativeCodexIdeContext(value: unknown, conversationId: string, workspaceRoot: string): NativeIdeContext | undefined {
  const response = isObject(value) ? value : undefined;
  const status = typeof response?.status === 'string' ? ideStatuses.get(response.status) : undefined;
  const observationDigest = response?.observationDigest === null || response?.observationDigest === undefined ? undefined : identity(response.observationDigest);
  const context = isObject(response?.context) ? response.context : undefined;
  // the native provider must bind the exact selected thread and requested workspace
  if (response?.threadId !== conversationId || response.workspaceRoot !== workspaceRoot || status === undefined || response.untrustedUserContext !== true || observationDigest === undefined && response?.observationDigest !== null && response?.observationDigest !== undefined) return undefined;
  // unavailable provider states cannot include substituted context
  if (status !== 'available') {
    if (context !== undefined || response?.context !== null && response?.context !== undefined) return undefined;
    return { conversationId, status, workspaceRoot, ...(observationDigest === undefined ? {} : { observationDigest }), untrustedUserContext: true };
  }
  const editorInstanceId = identity(context?.editorInstanceId);
  const selectionRevision = identity(context?.selectionRevision);
  const openTabsRaw = Array.isArray(context?.openTabs) && context.openTabs.length <= 512 ? context.openTabs : undefined;
  // available context requires exact provider and observation identities
  if (context === undefined || observationDigest === undefined || editorInstanceId === undefined || selectionRevision === undefined || openTabsRaw === undefined) return undefined;
  const openTabs: string[] = [];
  // every tab path must remain within the bound workspace
  for (const rawPath of openTabsRaw) {
    const path = relativePath(rawPath);
    // one invalid tab invalidates the complete provider snapshot
    if (path === undefined) return undefined;
    openTabs.push(path);
  }
  let activeFile: NativeIdeContext['activeFile'];
  // parse the optional active file without treating its selection as instructions
  if (context.activeFile !== null && context.activeFile !== undefined) {
    const file = isObject(context.activeFile) ? context.activeFile : undefined;
    const path = relativePath(file?.relativePath);
    const selectionText = boundedText(file?.selectionText, 256 * 1024);
    const ranges = Array.isArray(file?.selections) && file.selections.length <= 512 ? file.selections : undefined;
    // the active file is complete or the whole observation is refused
    if (file === undefined || path === undefined || selectionText === undefined || ranges === undefined) return undefined;
    const selections: Array<Readonly<{ start: Readonly<{ line: number; character: number }>; end: Readonly<{ line: number; character: number }> }>> = [];
    // validate every UTF-16 selection range
    for (const rawRange of ranges) {
      const range = isObject(rawRange) ? rawRange : undefined;
      const start = idePosition(range?.start);
      const end = idePosition(range?.end);
      // incomplete positions cannot cross the untrusted-context boundary
      if (start === undefined || end === undefined) return undefined;
      selections.push({ start, end });
    }
    activeFile = { relativePath: path, selections, selectionText };
  }
  return { conversationId, status, workspaceRoot, observationDigest, editorInstanceId, selectionRevision, ...(activeFile === undefined ? {} : { activeFile }), openTabs, untrustedUserContext: true };
}

// validate current-server shared-scope metadata without granting mutation authority
export function nativeCodexSharedScope(value: unknown, conversationId: string): NativeSharedScope | undefined {
  const response = isObject(value) ? value : undefined;
  const inventory = identity(response?.localInventoryDigest);
  const instance = identity(response?.appServerInstanceId);
  const profile = identity(response?.profileIdentityDigest);
  const owner = response?.accountOwnerDigest === null || response?.accountOwnerDigest === undefined ? undefined : identity(response.accountOwnerDigest);
  // counts and digests must be exact and every shared mutation capability must remain false
  if (response?.threadId !== conversationId || !Number.isSafeInteger(response.localLoadedThreadCount) || (response.localLoadedThreadCount as number) < 0 || !Number.isSafeInteger(response.localActiveThreadCount) || (response.localActiveThreadCount as number) < 0 || !Number.isSafeInteger(response.accountRevision) || (response.accountRevision as number) < 0 || inventory === undefined || instance === undefined || profile === undefined || owner === undefined && response?.accountOwnerDigest !== null && response?.accountOwnerDigest !== undefined || typeof response.complete !== 'boolean' || response.canMutateSharedProfile !== false || response.canMutateSharedAccount !== false || response.canMutateSharedRuntime !== false) return undefined;
  return { conversationId, localLoadedThreadCount: response.localLoadedThreadCount as number, localActiveThreadCount: response.localActiveThreadCount as number, localInventoryDigest: inventory, appServerInstanceId: instance, profileIdentityDigest: profile, ...(owner === undefined ? {} : { accountOwnerDigest: owner }), accountRevision: response.accountRevision as number, complete: response.complete, canMutateSharedProfile: false, canMutateSharedAccount: false, canMutateSharedRuntime: false };
}
