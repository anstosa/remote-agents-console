import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { codexCommands } from '../adapters/codex-tui.js';
import type { NativeAgentCapabilities } from '../transports/structured.js';
import { nativeBaselineCommandCatalog, nativeOperatorCommand } from './native-actions.js';
import type { NativeCommandDescriptor, NativeCommandRow } from './native-actions.js';

export const NATIVE_PARITY_BASELINE = Object.freeze({
  revision: '937f337',
  source: 'apps/server/src/adapters/codex-tui.ts#codexSlash',
  digest: 'b15b21c4cc6021bb83af769c0e9838f1283601b8b1d4def38c1ee42d9f668b9d',
  literalCount: 63,
});

export type NativeParityKind = 'codex' | 'omx';
export type NativeParityDisposition = 'implemented' | 'partial' | 'blocked' | 'excluded';
export type NativeParityActualResult = 'passed' | 'pending' | 'blocked' | 'not-required';
export type NativeParityReleaseOutcome = 'current-released' | 'pending-closure' | 'excluded-approved' | 'not-applicable-proved';
/** The remaining stock-runtime obligation is separate from historical patched-candidate evidence. */
export type NativeStockClosure = Readonly<{ kind: 'none' | 'rac' | 'upstream-contract' | 'operator-authority' | 'restricted' | 'approved-exclusion'; detail: string }>;

export type NativeParityLiteralEvidence = Readonly<{
  kind: NativeParityKind;
  value: string;
  rowId: string;
  actionId: string;
  actionKind: NativeCommandDescriptor['actionKind'];
  effectScope: NativeCommandDescriptor['effectScope'];
  authority: NativeCommandDescriptor['authority'];
  precondition: NativeCommandDescriptor['precondition'];
  confirmation: NativeCommandDescriptor['confirmation'];
  actionRevision?: string;
  affectedSetDigest: string;
  baseline: Readonly<{
    revision: string;
    source: string;
    digest: string;
    purpose: string;
    applicability: 'applicable' | 'baseline-not-applicable';
    applicabilityEvidence: readonly string[];
  }>;
  disposition: NativeParityDisposition;
  stockClosure: NativeStockClosure;
  targetActionId?: string;
  unavailableReason?: string;
  capabilities: Readonly<{ inspect: string; write: string }>;
  reservationProof: string;
  nativeCapabilityProof: string;
  deterministicTestIds: readonly string[];
  owner: string;
  prerequisite: string;
  closureTask: string;
  actualCandidate: Readonly<{
    required: boolean;
    result: NativeParityActualResult;
    evidenceIds: readonly string[];
    blocker?: string;
  }>;
  releaseOutcome: NativeParityReleaseOutcome;
}>;

export type NativeParityFeatureEvidence = Readonly<{
  kind: NativeParityKind;
  featureId: string;
  disposition: NativeParityDisposition | 'not-applicable';
  baselineEvidenceIds: readonly string[];
  deterministicTestIds: readonly string[];
  owner: string;
  prerequisite: string;
  actualCandidate: Readonly<{
    required: boolean;
    result: NativeParityActualResult;
    evidenceIds: readonly string[];
    blocker?: string;
  }>;
  releaseOutcome: NativeParityReleaseOutcome;
}>;

export type NativeParityVerificationReport = Readonly<{
  mode: 'interim' | 'final';
  baseline: typeof NATIVE_PARITY_BASELINE;
  literalRecords: number;
  featureRecords: number;
  dispositionByKind: Readonly<Record<NativeParityKind, Readonly<Record<NativeParityDisposition, number>>>>;
  stockRuntime: Readonly<{ codexContractGaps: readonly string[]; codexFeatureContractGaps: readonly string[]; operatorAuthorityGaps: readonly string[]; racGaps: readonly string[]; featureValidationGaps: readonly string[]; restrictedGaps: readonly string[]; omxContractGap: string }>;
  structuralErrors: readonly string[];
  outstanding: readonly string[];
  complete: boolean;
}>;

type LiteralDefinition = Readonly<{ disposition: NativeParityDisposition; closureTask: string }>;
type FeatureDefinition = Readonly<{
  featureId: string;
  disposition: NativeParityDisposition;
  closureTask: string;
  codexActual?: 'passed';
  codexNotApplicable?: string;
}>;

const parityProofCapabilities: NativeAgentCapabilities = {
  modelList: true,
  skillsList: true,
  skillsTypedInput: true,
  threadSetName: true,
  threadCompactStart: true,
  threadGoalGet: true,
  threadGoalSet: true,
  threadGoalClear: true,
  threadFork: true,
  turnStartModel: true,
  turnStartServiceTier: true,
  turnSteer: true,
  nativeWarningsRead: true,
  nativeDebugConfigRead: true,
  nativeMcpRead: true,
  nativePluginsRead: true,
  nativeUsageRead: true,
  nativeHooksRead: true,
  nativeAppsRead: true,
  nativeChildrenRead: true,
  nativeFeatureRead: true,
  stockConfigSummaryStage: true,
  stockThreadSettingsUpdate: true,
  stockPermissionsRead: true,
  stockImportPreview: true,
  stockAccountRead: true,
  stockSandboxReadiness: true,
  stockRuntimeRead: true,
  stockFeedbackPreview: true,
  collaborationModeList: true,
  turnStartCollaborationMode: true,
  threadRecap: false,
  threadMemoryStateRead: true,
  threadMemoryModeSet: false,
  threadIdeContextRead: false,
  backgroundTerminalList: true,
  backgroundTerminalStopPreview: false,
  backgroundTerminalStopCommit: false,
};

const previousRows = new Set([
  '/help', '/model', '/keymap', '/skills', '/rename', '/new', '/resume', '/fork', '/init',
  '/compact', '/goal', '/copy', '/status', '/pwd', '/quit', '/exit', '/clear',
]);

// independently verified RAC-owned equivalents do not require patched-runtime capabilities
const stockImplementedRows = new Set([
  '/diff', '/raw', '/title', '/mention', '/export', '/presets', '/theme', '/ps',
  '/vim', '/voice', '/statusline', '/pets', '/review', '/agents', '/warnings', '/plan',
]);

const partialRows = new Set([
  '/config', '/permissions', '/experimental', '/hooks', '/worktree', '/agent',
  '/usage', '/debug-config', '/mcp', '/plugins', '/subagents', '/memories', '/ide', '/stop',
  '/setup-default-sandbox', '/import', '/logout', '/feedback', '/daemon', '/apps',
]);

// these gaps name the missing safe upstream semantics, not a requirement to maintain a fork
const stockUpstreamGaps: Readonly<Record<string, string>> = {
  '/archive': 'Stock archive exists; atomic affected-conversation closure and cross-holder reservation are not proved.',
  '/delete': 'Stock delete exists; exact durable affected-set and cross-holder reservation receipts are absent.',
  '/side': 'Stock ephemeral fork exists; unsubscribe does not prove terminal nonpersistent cleanup or unchanged parent.',
  '/btw': 'Stock ephemeral fork exists; unsubscribe does not prove terminal nonpersistent cleanup or unchanged parent.',
  '/agent': 'Stock child direct-input capability is not exclusive adoption authority; read-only inspection remains available.',
  '/subagents': 'Stock child direct-input capability is not exclusive adoption authority; read-only inspection remains available.',
  '/recap': 'Stock thread/sample pins the finished turn, but null text after tool attempts does not guarantee no execution, writes or persisted effects.',
  '/memories': 'Stock reads are available; exact observed prior-state and future-generation write receipt are absent.',
  '/ide': 'Trusted native IDE selection/context handoff; RAC workspace-file selection remains available.',
  '/approve': 'Exact recent-denial identity and supported one-use operator response, without permission bypass.',
  '/stop': 'Stock thread-bound terminate exists, but no process-incarnation preview or authoritative exit receipt is proved.',
  '/personality': 'Named personality selection was removed upstream; a supported replacement is needed.',
};

// a stock method or host operation exists, but capability alone cannot establish safe domain authority
const stockAuthorityGaps: Readonly<Record<string, string>> = {
  '/config': 'Selected-thread summary updates and stock preference reads work; shared file defaults require exact profile and affected-holder authority.',
  '/permissions': 'Stock named profiles and declared defaults are visible; policy selection requires exact non-widening authority and affected scope.',
  '/setup-default-sandbox': 'Stock platform readiness is inspectable; Windows provisioning requires privileged operator authority and is not applicable on Linux.',
  '/experimental': 'Stock feature discovery works; toggles require exact affected-profile authority and allowed feature policy.',
  '/hooks': 'Hook review/trust works directly from the selected agent; broader hook edits need exact configuration ownership.',
  '/mcp': 'Stock configured inventory works; live discovery or management must not start or connect servers from a read-only action.',
  '/plugins': 'Passive stock installed inventory works; install and other changes require profile impact proof and explicit consent.',
  '/apps': 'Passive committed app snapshot works without refresh; connector management requires exact account and affected-holder scope.',
  '/usage': 'Stock usage reads work; limit-reset/account effects require separate scope and approval.',
  '/debug-config': 'Stock layer order, safe effective values, fixed source classes and managed requirement count are available; protected raw paths/values and unavailable requirement-source provenance remain.',
  '/import': 'Workspace-only stock detection excludes home and sessions; exact target write/conflict manifest and affected-profile scope are unproved.',
  '/logout': 'Passive account type is available; stock logout lacks affected-session closure and scoped receipt.',
  '/feedback': 'Feedback data/consent preview is available; exact diagnostic content, destination and explicit operator send consent are required.',
  '/daemon': 'Selected app-server status is available; stock daemon mutations lack exact owned runtime and affected-holder scope.',
  '/cd': 'Stock subsequent-turn cwd update exists; RAC Place/holder/host-path and attachment/history scope cannot yet be atomically rebound with proved ownership.',
  '/worktree': 'Stock cwd update and RAC workspace selection exist; transferring a live conversation requires proved exact Place and compatibility requalification and record transfer.',
};

/** Classify remaining work without treating available stock API names as mutation authority. */
function stockClosureFor(value: string, disposition: NativeParityDisposition): NativeStockClosure {
  // preserve the sole approved literal exclusion
  if (disposition === 'excluded') return { kind: 'approved-exclusion', detail: 'Terminal fallback is excluded.' };
  if (disposition === 'implemented') return { kind: 'none', detail: 'No upstream change required for the implemented RAC outcome; actual and release gates remain separate.' };
  if (value === '/daybreak') return { kind: 'restricted', detail: 'Access-program enablement is not supported or broadened by this implementation.' };
  const upstream = stockUpstreamGaps[value];
  if (upstream !== undefined) return { kind: 'upstream-contract', detail: upstream };
  const authority = stockAuthorityGaps[value];
  if (authority !== undefined) return { kind: 'operator-authority', detail: authority };
  return { kind: 'rac', detail: `Complete the remaining RAC-owned outcome and verification for ${closureTaskFor(value) ?? 'the reviewed baseline'}.` };
}

const nativeModeTestIds: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  ['/plan', '/recap', '/memories', '/ide', '/ps', '/stop'].map(value => [value, ['apps/server/test/native-codex-contracts.test.ts', 'apps/server/test/structured-agents-api.test.ts']]),
);

// warning inspection uses only already-displayed exact-thread general messages
const stockReadTestIds: Readonly<Record<string, readonly string[]>> = {
  '/warnings': ['apps/server/test/codex-agent-client.test.ts', 'apps/server/test/structured-agents-api.test.ts'],
  '/debug-config': ['apps/server/test/codex-agent-client.test.ts', 'apps/server/test/structured-agents-api.test.ts'],
  '/export': ['apps/server/test/codex-agent-client.test.ts', 'apps/server/test/structured-agents-api.test.ts'],
  '/raw': ['apps/server/test/codex-agent-client.test.ts', 'apps/server/test/structured-agents-api.test.ts'],
  '/config': ['apps/server/test/stock-config-controls.test.ts', 'apps/server/test/codex-agent-client.test.ts', 'apps/server/test/structured-agents-api.test.ts'],
  '/permissions': ['apps/server/test/stock-config-controls.test.ts', 'apps/server/test/structured-agents-api.test.ts'],
  '/setup-default-sandbox': ['apps/server/test/stock-config-controls.test.ts', 'apps/server/test/structured-agents-api.test.ts'],
  '/experimental': ['apps/server/test/stock-config-controls.test.ts', 'apps/server/test/codex-agent-client.test.ts'],
  '/hooks': ['apps/server/test/stock-config-controls.test.ts', 'apps/web/e2e/structured-transcript.spec.ts#native hooks trust opens the selected agent review without a prompt or launch'],
  ...Object.fromEntries(['/mcp', '/plugins', '/apps', '/usage', '/import', '/logout', '/feedback', '/daemon'].map(value => [value, ['apps/server/test/stock-management-controls.test.ts', 'apps/server/test/codex-agent-client.test.ts', 'apps/server/test/structured-agents-api.test.ts']])),
  '/plan': ['scripts/verify-stock-codex-contracts.py', 'apps/server/test/codex-agent-client.test.ts', 'apps/web/e2e/structured-agent-models.spec.ts#native effective Plan and reasoning-summary badges report exact settings evidence'],
};

const browserLiteralTestIds: Readonly<Record<string, readonly string[]>> = {
  '/agent': ['apps/web/e2e/structured-transcript.spec.ts#native child agents are inspectable read-only without a child composer'],
  '/diff': [
    'apps/web/e2e/structured-transcript.spec.ts#native diff opens the selected worktree comparison without prompt transport',
    'apps/web/e2e/structured-transcript.spec.ts#native diff keeps a failed selected-worktree comparison local',
    'apps/web/e2e/structured-transcript.spec.ts#native diff restores its draft when the selected agent has no worktree',
  ],
  '/export': ['apps/web/e2e/structured-transcript.spec.ts#native copy and export use the completed transcript rather than input transport'],
  '/raw': ['apps/web/e2e/structured-transcript.spec.ts#native raw opens complete copyable conversation prose while diagnostic raw events stay separate', 'apps/web/e2e/structured-transcript.spec.ts#native raw refuses an unproved or incomplete authored-message export'],
  '/mention': ['apps/web/e2e/structured-transcript.spec.ts#native mention chooses one capability-listed workspace file without opening an OS upload picker', 'apps/web/e2e/structured-transcript.spec.ts#native mention rejects an invalid host object token instead of inserting an unproved path'],
  '/presets': ['apps/web/e2e/structured-transcript.spec.ts#native presets explicitly choose, cancel and run only a saved Note', 'apps/web/e2e/structured-transcript.spec.ts#native command presets load into an empty composer and never bypass typed command authority'],
  '/pets': ['apps/web/e2e/structured-transcript.spec.ts#native workspace and pet commands use bounded browser controls and persist the pet choice'],
  '/ps': ['apps/web/e2e/structured-transcript.spec.ts#native ps shows stock native terminal identities read-only instead of unrelated workspace processes'],
  '/review': ['apps/web/e2e/structured-transcript.spec.ts#native title configures the selected workspace browser title while review and process commands keep their owners'],
  '/title': ['apps/web/e2e/structured-transcript.spec.ts#native title configures the selected workspace browser title while review and process commands keep their owners'],
  '/voice': ['apps/web/e2e/structured-transcript.spec.ts#native voice starts only the existing explicit browser dictation control and captures speech locally'],
  '/worktree': ['apps/web/e2e/structured-transcript.spec.ts#native workspace and pet commands use bounded browser controls and persist the pet choice'],
  '/theme': ['apps/web/e2e/structured-transcript.spec.ts#native theme persists an explicit syntax-only choice with readable rendered code contrast'],
  '/vim': ['apps/web/e2e/structured-transcript.spec.ts#native Vim-style editing and selector commands stay in the browser'],
  '/statusline': ['apps/web/e2e/structured-transcript.spec.ts#native statusline preferences hide only selected display fields and persist'],
  '/agents': ['apps/web/e2e/structured-transcript.spec.ts#native agents selects another agent in the same workspace without prompt transport'],
  '/config': ['apps/web/e2e/structured-transcript.spec.ts#native config targets future Agent launch settings and disclaims live stock profile edits'],
};

const closureGroups: Readonly<Record<string, readonly string[]>> = {
  'P13-A': ['/archive', '/delete'],
  'P13-B': ['/agent', '/agents', '/subagents'],
  'P13-C': ['/side', '/btw'],
  'P13-D': ['/cd', '/worktree'],
  'P13-E': ['/export'],
  'P14-A': ['/raw'],
  'P14-B': ['/presets', '/config'],
  'P14-C': ['/vim', '/voice'],
  'P14-D': ['/title', '/statusline', '/theme', '/pets'],
  'P14-E': ['/mention', '/diff', '/ide'],
  'P14-F': ['/review'],
  'P15-A': ['/daybreak', '/recap'],
  'P15-B': ['/plan', '/personality'],
  'P15-C': ['/memories'],
  'P16-A': ['/permissions', '/setup-default-sandbox', '/approve'],
  'P16-B': ['/experimental', '/hooks'],
  'P16-C': ['/warnings', '/usage', '/debug-config'],
  'P16-D': ['/mcp', '/plugins', '/apps'],
  'P16-E': ['/import', '/logout', '/feedback'],
  'P16-F': ['/daemon', '/ps', '/stop'],
};

const ownerByTask: Readonly<Record<string, string>> = {
  P12: 'genuine-omx-integration',
  P13: 'session-topology',
  P14: 'browser-workspace',
  P15: 'native-upstream-protocol',
  P16: 'operator-authority',
  P17: 'core-workflow-verification',
  EXCLUDED: 'approved-exclusion',
};

const codexActualPasses = new Set(['/model', '/rename', '/resume', '/compact', '/status']);
const literalKinds: readonly NativeParityKind[] = ['codex', 'omx'];
const allowedLiteralExclusions = new Set(['/tui']);

const featureDefinitions: readonly FeatureDefinition[] = [
  { featureId: 'contextual-skills', disposition: 'implemented', closureTask: 'P17-A' },
  { featureId: 'dynamic-service-tiers', disposition: 'implemented', closureTask: 'P17-A' },
  { featureId: 'prompt-attachments-queue', disposition: 'implemented', closureTask: 'P17-C', codexActual: 'passed' },
  { featureId: 'native-questions-approvals', disposition: 'partial', closureTask: 'P17-C' },
  { featureId: 'optional-capability-separation', disposition: 'implemented', closureTask: 'P17-A', codexActual: 'passed' },
  { featureId: 'native-calendar-lifecycle', disposition: 'implemented', closureTask: 'P17-C' },
  { featureId: 'reply-suggestions', disposition: 'implemented', closureTask: 'P17-B' },
  { featureId: 'file-message-preview', disposition: 'implemented', closureTask: 'P17-B' },
  { featureId: 'output-interactions', disposition: 'partial', closureTask: 'P17-B' },
  { featureId: 'scheduled-note-reuse', disposition: 'implemented', closureTask: 'P17-B' },
  { featureId: 'new-task', disposition: 'implemented', closureTask: 'P17-B' },
  { featureId: 'setup-teardown-response-context', disposition: 'implemented', closureTask: 'P17-C' },
  { featureId: 'launch-flag-breadth', disposition: 'partial', closureTask: 'P17-C' },
  { featureId: 'omx-workflow-scope', disposition: 'blocked', closureTask: 'P12-C', codexNotApplicable: 'This family is defined only for genuine OMX ownership.' },
  { featureId: 'direct-shell-escape', disposition: 'blocked', closureTask: 'P17-C' },
  { featureId: 'notifications-buttons-mcp', disposition: 'partial', closureTask: 'P17-C' },
  { featureId: 'separate-review-update-advisor-manual-agents', disposition: 'implemented', closureTask: 'P17-C' },
  { featureId: 'team-hud-terminal-fallback', disposition: 'excluded', closureTask: 'EXCLUDED-TEAM-HUD-TERMINAL' },
];

/** Hash stable evidence content without using it as runtime authority. */
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Resolve the continuation task for one historical literal. */
function closureTaskFor(value: string): string | undefined {
  // search evidence groups rather than dispatch behavior
  for (const [task, values] of Object.entries(closureGroups)) {
    // stop at the one evidence owner for this literal
    if (values.includes(value)) return task;
  }
  return undefined;
}

/** Convert a task ID into its accountable evidence owner. */
function ownerFor(task: string): string {
  const prefix = task.split('-')[0] ?? task;
  return ownerByTask[prefix] ?? 'unassigned';
}

/** Classify one literal using the reviewed continuation counts. */
function literalDefinition(value: string): LiteralDefinition {
  // prior complete rows retain their revalidation gate
  if (previousRows.has(value)) return { disposition: 'implemented', closureTask: 'P17-D' };
  // terminal mode is the sole literal exclusion
  if (value === '/tui') return { disposition: 'excluded', closureTask: 'EXCLUDED-TUI' };
  const closureTask = closureTaskFor(value) ?? 'UNASSIGNED';
  // source-complete rows still retain their explicit upstream closure and actual smoke gates
  if (stockImplementedRows.has(value)) return { disposition: 'implemented', closureTask };
  // bounded rows remain incomplete until their closure task passes
  if (partialRows.has(value)) return { disposition: 'partial', closureTask };
  return { disposition: 'blocked', closureTask };
}

/** Describe inspection and mutation authority independently. */
function capabilityEvidence(descriptor: NativeCommandDescriptor): { inspect: string; write: string } {
  const inspect = descriptor.actionKind === 'read' || descriptor.actionKind === 'browser'
    ? `proved:${descriptor.actionId}`
    : 'none';
  const write = descriptor.actionKind === 'mutation' || descriptor.actionKind === 'prompt'
    ? `proved:${descriptor.actionId}`
    : 'none';
  return { inspect, write };
}

/** Record actual-candidate state without promoting deterministic evidence. */
function literalActualCandidate(kind: NativeParityKind, value: string, disposition: NativeParityDisposition): NativeParityLiteralEvidence['actualCandidate'] {
  // approved exclusions require no live candidate
  if (disposition === 'excluded') return { required: false, result: 'not-required', evidenceIds: [] };
  // the contained owner is proved, but no literal inherits complete row-specific release evidence
  if (kind === 'omx') return {
    required: true,
    result: 'blocked',
    evidenceIds: ['docs/native-omx-stock-parked-product-activation-receipt.json', ...(value === '/plan' ? ['docs/native-omx-stock-product-real-provider-question-receipt.json'] : [])],
    blocker: 'WP12 supported genuine OMX owner lifecycle is proved in containment; row-specific qualification and remaining workflow/recovery gates are open.',
  };
  // only observed row-specific candidate outcomes are marked passed
  if (disposition === 'implemented' && codexActualPasses.has(value)) return {
    required: true,
    result: 'passed',
    evidenceIds: ['docs/native-codex-feature-parity.md#second-implementation-pass--2026-12-07'],
  };
  return {
    required: true,
    result: 'pending',
    evidenceIds: [],
    blocker: disposition === 'implemented' ? 'WP18 row-specific candidate revalidation remains.' : 'Deterministic closure must pass before WP18 candidate evidence.',
  };
}

// snapshot the historical command baseline separately from current autocomplete forms and aliases
export const NATIVE_PARITY_CATALOG = Object.freeze(nativeBaselineCommandCatalog(parityProofCapabilities, `parity:${NATIVE_PARITY_BASELINE.revision}`));

/** Build the per-kind literal evidence from the one command registry. */
export function createNativeParityLiteralEvidence(catalog: readonly NativeCommandRow[] = NATIVE_PARITY_CATALOG): NativeParityLiteralEvidence[] {
  const baselineRows = codexCommands.slash?.() ?? [];
  const purposes = new Map(baselineRows.map(row => [row.name, row.description ?? '']));
  const evidence: NativeParityLiteralEvidence[] = [];
  // each registry row produces exactly one record for each agent kind
  for (const row of catalog) {
    const definition = literalDefinition(row.value);
    // preserve distinct kind evidence even where current semantics match
    for (const kind of literalKinds) {
      const actualCandidate = literalActualCandidate(kind, row.value, definition.disposition);
      const stockClosure = stockClosureFor(row.value, definition.disposition);
      const unavailableReason = definition.disposition === 'blocked' || definition.disposition === 'partial'
        ? row.unavailable ?? stockClosure.detail
        : definition.disposition === 'excluded' ? row.unavailable ?? 'Approved terminal-mode exclusion.' : undefined;
      evidence.push({
        kind,
        value: row.value,
        rowId: row.descriptor.rowId,
        actionId: row.descriptor.actionId,
        actionKind: row.descriptor.actionKind,
        effectScope: row.descriptor.effectScope,
        authority: row.descriptor.authority,
        precondition: row.descriptor.precondition,
        confirmation: row.descriptor.confirmation,
        ...(row.actionRevision === undefined ? {} : { actionRevision: row.actionRevision }),
        affectedSetDigest: digest([kind, row.descriptor.rowId, row.descriptor.effectScope, row.actionRevision ?? null, definition.disposition]),
        baseline: {
          revision: NATIVE_PARITY_BASELINE.revision,
          source: NATIVE_PARITY_BASELINE.source,
          digest: NATIVE_PARITY_BASELINE.digest,
          purpose: purposes.get(row.value) ?? '',
          applicability: 'applicable',
          applicabilityEvidence: [`git:${NATIVE_PARITY_BASELINE.revision}:${NATIVE_PARITY_BASELINE.source}`, `docs/native-codex-feature-parity.md#${row.value.slice(1)}`],
        },
        disposition: definition.disposition,
        stockClosure,
        ...(row.actionRevision === undefined || definition.disposition === 'excluded' ? {} : { targetActionId: row.descriptor.actionId }),
        ...(unavailableReason === undefined ? {} : { unavailableReason }),
        capabilities: capabilityEvidence(row.descriptor),
        reservationProof: row.descriptor.confirmation === 'explicit' || !['conversation', 'browser'].includes(row.descriptor.effectScope)
          ? `pending-or-owned:${definition.closureTask}`
          : 'not-required:single-operator-action',
        nativeCapabilityProof: row.actionRevision === undefined
          ? `unavailable:${row.unavailable ?? definition.disposition}`
          : `registry-action-revision:${row.actionRevision}`,
        deterministicTestIds: [
          'apps/server/test/native-actions.test.ts#native-operator-command-catalog',
          ...(browserLiteralTestIds[row.value] ?? []),
          ...(nativeModeTestIds[row.value] ?? []),
          ...(stockReadTestIds[row.value] ?? []),
          `.omx/plans/test-spec-native-codex-feature-parity-continuation.md#${definition.closureTask.toLowerCase()}`,
        ],
        owner: ownerFor(definition.closureTask),
        prerequisite: `continuation-prd:${definition.closureTask}`,
        closureTask: definition.closureTask,
        actualCandidate,
        releaseOutcome: definition.disposition === 'excluded' ? 'excluded-approved' : previousRows.has(row.value) ? 'current-released' : 'pending-closure',
      });
    }
  }
  return evidence;
}

/** Record actual candidate state for one nonliteral workflow family. */
function featureActualCandidate(kind: NativeParityKind, definition: FeatureDefinition): NativeParityFeatureEvidence['actualCandidate'] {
  // approved workflow exclusions require no candidate
  if (definition.disposition === 'excluded') return { required: false, result: 'not-required', evidenceIds: [] };
  // a Codex-only non-applicable record carries source evidence instead of a candidate
  if (kind === 'codex' && definition.codexNotApplicable !== undefined) return { required: false, result: 'not-required', evidenceIds: ['docs/native-codex-feature-parity.md#dynamic-command-families-and-workflow-level-parity'] };
  // the combined question/approval family cannot inherit completion from a real question alone
  if (kind === 'omx') return {
    required: true,
    result: 'blocked',
    evidenceIds: ['docs/native-omx-stock-parked-product-activation-receipt.json', ...(definition.featureId === 'native-questions-approvals' ? ['docs/native-omx-stock-product-real-provider-question-receipt.json'] : [])],
    blocker: definition.featureId === 'native-questions-approvals'
      ? 'WP12 real rendered stock OMX question and journal are proved; explicit command/file approvals and native-loss recovery remain.'
      : 'WP12 supported genuine OMX owner lifecycle is proved in containment; family-specific qualification and remaining workflow/recovery gates are open.',
  };
  // only separately observed Codex candidate families are marked passed
  if (definition.codexActual === 'passed') return { required: true, result: 'passed', evidenceIds: ['docs/native-codex-feature-parity.md#second-implementation-pass--2026-12-07'] };
  return { required: true, result: 'pending', evidenceIds: [], blocker: 'WP18 family-specific candidate evidence remains.' };
}

/** Build evidence for the original dynamic and workflow-level families. */
export function createNativeParityFeatureEvidence(): NativeParityFeatureEvidence[] {
  const evidence: NativeParityFeatureEvidence[] = [];
  // each reviewed family remains distinct for Codex and genuine OMX
  for (const definition of featureDefinitions) {
    // kind-specific evidence cannot inherit another kind's live result
    for (const kind of literalKinds) {
      const notApplicable = kind === 'codex' && definition.codexNotApplicable !== undefined;
      const disposition = notApplicable ? 'not-applicable' : definition.disposition;
      evidence.push({
        kind,
        featureId: definition.featureId,
        disposition,
        baselineEvidenceIds: [
          'docs/native-codex-feature-parity.md#dynamic-command-families-and-workflow-level-parity',
          ...(notApplicable ? [`baseline-not-applicable:${definition.codexNotApplicable}`] : []),
        ],
        deterministicTestIds: [`.omx/plans/test-spec-native-codex-feature-parity-continuation.md#${definition.closureTask.toLowerCase()}`],
        owner: ownerFor(definition.closureTask),
        prerequisite: `continuation-prd:${definition.closureTask}`,
        actualCandidate: featureActualCandidate(kind, definition),
        releaseOutcome: notApplicable ? 'not-applicable-proved' : definition.disposition === 'excluded' ? 'excluded-approved' : definition.disposition === 'implemented' ? 'current-released' : 'pending-closure',
      });
    }
  }
  return evidence;
}

export const NATIVE_PARITY_LITERAL_EVIDENCE = Object.freeze(createNativeParityLiteralEvidence());
export const NATIVE_PARITY_FEATURE_EVIDENCE = Object.freeze(createNativeParityFeatureEvidence());

/** Push one diagnostic only once so reports remain readable. */
function addDiagnostic(target: string[], message: string): void {
  // repeated pair checks should not duplicate the same failure
  if (!target.includes(message)) target.push(message);
}

/** Validate the frozen historical source before evaluating current closure. */
function validateBaseline(errors: string[]): readonly { name: string; description?: string }[] {
  const baseline = codexCommands.slash?.() ?? [];
  const baselineDigest = digest(baseline.map(row => [row.name, row.description ?? '']));
  // count drift changes the required evidence cardinality
  if (baseline.length !== NATIVE_PARITY_BASELINE.literalCount) addDiagnostic(errors, `baseline count drift: expected ${NATIVE_PARITY_BASELINE.literalCount}, received ${baseline.length}`);
  // semantic drift must be reviewed and receive new evidence
  if (baselineDigest !== NATIVE_PARITY_BASELINE.digest) addDiagnostic(errors, `baseline digest drift: expected ${NATIVE_PARITY_BASELINE.digest}, received ${baselineDigest}`);
  return baseline;
}

/** Verify the executable ledger in interim or zero-blocker final mode. */
export function verifyNativeParityEvidence(options: Readonly<{
  mode?: 'interim' | 'final';
  catalog?: readonly NativeCommandRow[];
  literals?: readonly NativeParityLiteralEvidence[];
  features?: readonly NativeParityFeatureEvidence[];
}> = {}): NativeParityVerificationReport {
  const mode = options.mode ?? 'interim';
  const catalog = options.catalog ?? NATIVE_PARITY_CATALOG;
  const literals = options.literals ?? NATIVE_PARITY_LITERAL_EVIDENCE;
  const features = options.features ?? NATIVE_PARITY_FEATURE_EVIDENCE;
  const structuralErrors: string[] = [];
  const outstanding: string[] = [];
  const baseline = validateBaseline(structuralErrors);
  const baselineNames = new Set(baseline.map(row => row.name));
  const catalogByValue = new Map<string, NativeCommandRow>();
  // registry duplicates make action identity ambiguous
  for (const row of catalog) {
    // duplicate visible controls are never silently collapsed
    if (catalogByValue.has(row.value)) addDiagnostic(structuralErrors, `duplicate catalog row: ${row.value}`);
    catalogByValue.set(row.value, row);
    // new current rows require an explicit historical ledger decision
    if (!baselineNames.has(row.value)) addDiagnostic(structuralErrors, `unsupported catalog row outside baseline: ${row.value}`);
    // every literal must stay an operator control instead of model prose
    if (nativeOperatorCommand(row.value)?.name !== row.value) addDiagnostic(structuralErrors, `catalog row can fall through as model prose: ${row.value}`);
  }
  // every historical literal must still exist in the registry
  for (const name of baselineNames) {
    // missing registry rows hide a parity obligation
    if (!catalogByValue.has(name)) addDiagnostic(structuralErrors, `missing catalog row: ${name}`);
  }
  const evidenceByPair = new Map<string, NativeParityLiteralEvidence>();
  // validate each evidence record against the authoritative registry descriptor
  for (const record of literals) {
    const pair = `${record.kind}:${record.value}`;
    // duplicate per-kind evidence can mask conflicting outcomes
    if (evidenceByPair.has(pair)) addDiagnostic(structuralErrors, `duplicate literal evidence: ${pair}`);
    evidenceByPair.set(pair, record);
    const row = catalogByValue.get(record.value);
    // evidence cannot invent a command that the registry does not own
    if (row === undefined) {
      addDiagnostic(structuralErrors, `literal evidence has no catalog row: ${pair}`);
      continue;
    }
    const descriptorMatches = record.rowId === row.descriptor.rowId
      && record.actionId === row.descriptor.actionId
      && record.actionKind === row.descriptor.actionKind
      && record.effectScope === row.descriptor.effectScope
      && record.authority === row.descriptor.authority
      && record.precondition === row.descriptor.precondition
      && record.confirmation === row.descriptor.confirmation
      && record.actionRevision === row.actionRevision;
    // stale action IDs or capability generations fail closed
    if (!descriptorMatches) addDiagnostic(structuralErrors, `descriptor drift for literal evidence: ${pair}`);
    // source evidence is mandatory for every baseline claim
    const expectedDefinition = literalDefinition(record.value);
    // verify the reviewed per-row disposition instead of freezing an outdated aggregate count
    if (record.disposition !== expectedDefinition.disposition) addDiagnostic(structuralErrors, `invalid literal disposition: ${pair}`);
    // the stock closure classification must not hide a missing upstream or operator boundary
    if (JSON.stringify(record.stockClosure) !== JSON.stringify(stockClosureFor(record.value, expectedDefinition.disposition))) addDiagnostic(structuralErrors, `invalid stock-runtime closure: ${pair}`);
    if (record.baseline.revision !== NATIVE_PARITY_BASELINE.revision || record.baseline.digest !== NATIVE_PARITY_BASELINE.digest || record.baseline.purpose.length === 0 || record.baseline.applicabilityEvidence.length === 0) addDiagnostic(structuralErrors, `incomplete baseline evidence: ${pair}`);
    // executable evidence requires the exact registry token while unavailable partials require a reason
    if (record.targetActionId !== undefined && record.targetActionId !== record.actionId) addDiagnostic(structuralErrors, `unknown target action id: ${pair}`);
    if (record.disposition === 'implemented' && record.targetActionId !== record.actionId) addDiagnostic(structuralErrors, `missing target action id: ${pair}`);
    if (record.disposition === 'partial' && record.targetActionId === undefined && record.unavailableReason === undefined) addDiagnostic(structuralErrors, `unexplained unavailable partial: ${pair}`);
    // blocked rows may expose bounded inspection but never an untracked write
    if (record.disposition === 'blocked' && row.unavailable === undefined && (record.targetActionId !== row.descriptor.actionId || record.capabilities.inspect === 'none' || record.capabilities.write !== 'none')) addDiagnostic(structuralErrors, `blocked row is advertised executable: ${pair}`);
    // only the approved terminal literal may be excluded
    if (record.disposition === 'excluded' && !allowedLiteralExclusions.has(record.value)) addDiagnostic(structuralErrors, `unapproved literal exclusion: ${pair}`);
    // approved exclusions must agree with the registry descriptor
    if (record.disposition === 'excluded' && (record.actionKind !== 'excluded' || record.releaseOutcome !== 'excluded-approved')) addDiagnostic(structuralErrors, `invalid literal exclusion evidence: ${pair}`);
    // partial and blocked rows need a concrete closure owner and reason
    if ((record.disposition === 'partial' || record.disposition === 'blocked') && (record.closureTask === 'UNASSIGNED' || record.owner === 'unassigned' || record.unavailableReason === undefined)) addDiagnostic(structuralErrors, `unexplained incomplete literal: ${pair}`);
    // deterministic coverage cannot be replaced by a prose ledger entry
    if (record.deterministicTestIds.length === 0 || record.prerequisite.length === 0 || record.nativeCapabilityProof.length === 0 || record.affectedSetDigest.length === 0 || record.reservationProof.length === 0) addDiagnostic(structuralErrors, `incomplete verification evidence: ${pair}`);
    // a passed actual claim needs an evidence receipt
    if (record.actualCandidate.result === 'passed' && record.actualCandidate.evidenceIds.length === 0) addDiagnostic(structuralErrors, `unproved actual candidate claim: ${pair}`);
    // genuine OMX is not promoted by Codex or routing-only evidence
    if (record.kind === 'omx' && record.actualCandidate.result === 'passed') addDiagnostic(structuralErrors, `unsupported genuine OMX candidate claim: ${pair}`);
    // final mode requires every applicable row to be fully closed and observed
    if (record.disposition === 'partial' || record.disposition === 'blocked') addDiagnostic(outstanding, `${pair}:${record.disposition}`);
    if (record.actualCandidate.required && record.actualCandidate.result !== 'passed') addDiagnostic(outstanding, `${pair}:actual-${record.actualCandidate.result}`);
    if (record.releaseOutcome === 'pending-closure') addDiagnostic(outstanding, `${pair}:release-pending`);
  }
  // exact pair coverage prevents omissions from reducing the counts
  for (const name of baselineNames) {
    // both kinds are independent release claims
    for (const kind of literalKinds) {
      const pair = `${kind}:${name}`;
      // a missing record blocks both report and release
      if (!evidenceByPair.has(pair)) addDiagnostic(structuralErrors, `missing literal evidence: ${pair}`);
    }
  }
  const exclusionValues = new Set(literals.filter(record => record.disposition === 'excluded').map(record => record.value));
  // an extra exclusion is a product decision rather than parity evidence
  if (exclusionValues.size !== 1 || !exclusionValues.has('/tui')) addDiagnostic(structuralErrors, `literal exclusions must be exactly /tui; received ${[...exclusionValues].sort().join(', ')}`);
  const featureByPair = new Map<string, NativeParityFeatureEvidence>();
  const knownFeatureIds = new Set(featureDefinitions.map(definition => definition.featureId));
  // dynamic and workflow families receive the same exact-pair checks
  for (const record of features) {
    const pair = `${record.kind}:${record.featureId}`;
    // duplicate feature claims can hide conflicting candidate results
    if (featureByPair.has(pair)) addDiagnostic(structuralErrors, `duplicate feature evidence: ${pair}`);
    featureByPair.set(pair, record);
    // unknown features require review before they enter the ledger
    if (!knownFeatureIds.has(record.featureId)) addDiagnostic(structuralErrors, `unsupported feature evidence: ${pair}`);
    // baseline and deterministic evidence are mandatory even for exclusions
    if (record.baselineEvidenceIds.length === 0 || record.deterministicTestIds.length === 0 || record.owner === 'unassigned' || record.prerequisite.length === 0) addDiagnostic(structuralErrors, `incomplete feature evidence: ${pair}`);
    // non-applicability requires an explicit reproducible reason
    if (record.disposition === 'not-applicable' && !record.baselineEvidenceIds.some(id => id.startsWith('baseline-not-applicable:'))) addDiagnostic(structuralErrors, `unproved feature non-applicability: ${pair}`);
    // the approved family exclusion cannot grow by implication
    if (record.disposition === 'excluded' && record.featureId !== 'team-hud-terminal-fallback') addDiagnostic(structuralErrors, `unapproved feature exclusion: ${pair}`);
    // candidate success always carries a concrete receipt
    if (record.actualCandidate.result === 'passed' && record.actualCandidate.evidenceIds.length === 0) addDiagnostic(structuralErrors, `unproved feature actual claim: ${pair}`);
    // genuine OMX remains blocked until supported ownership exists
    if (record.kind === 'omx' && record.actualCandidate.result === 'passed') addDiagnostic(structuralErrors, `unsupported genuine OMX feature claim: ${pair}`);
    // only applicable rows contribute to final closure
    if (record.disposition === 'partial' || record.disposition === 'blocked') addDiagnostic(outstanding, `${pair}:${record.disposition}`);
    if (record.actualCandidate.required && record.actualCandidate.result !== 'passed') addDiagnostic(outstanding, `${pair}:actual-${record.actualCandidate.result}`);
    if (record.releaseOutcome === 'pending-closure') addDiagnostic(outstanding, `${pair}:release-pending`);
  }
  // every reviewed family must have separate kind evidence
  for (const definition of featureDefinitions) {
    // feature candidate results cannot bleed across kinds
    for (const kind of literalKinds) {
      const pair = `${kind}:${definition.featureId}`;
      // missing dynamic evidence blocks closure
      if (!featureByPair.has(pair)) addDiagnostic(structuralErrors, `missing feature evidence: ${pair}`);
    }
  }
  const dispositionByKind: Record<NativeParityKind, Record<NativeParityDisposition, number>> = {
    codex: { implemented: 0, partial: 0, blocked: 0, excluded: 0 },
    omx: { implemented: 0, partial: 0, blocked: 0, excluded: 0 },
  };
  // report the reviewed literal partition separately for each kind
  for (const record of literals) dispositionByKind[record.kind][record.disposition] += 1;
  // the verified stock gaps are reported separately from the total evidence obligations
  const stockRows = literals.filter(record => record.kind === 'codex');
  const stockRuntime = {
    codexContractGaps: stockRows.filter(record => record.stockClosure?.kind === 'upstream-contract').map(record => record.value),
    codexFeatureContractGaps: [
      'direct-shell-escape: the stock thread shell command explicitly runs outside the thread sandbox policy',
      'passive-mcp-inventory: no proved read that lists all live tools without starting or connecting MCP servers',
    ],
    operatorAuthorityGaps: stockRows.filter(record => record.stockClosure?.kind === 'operator-authority').map(record => record.value),
    racGaps: stockRows.filter(record => record.stockClosure?.kind === 'rac').map(record => record.value),
    featureValidationGaps: [
      'native-questions-approvals: disposable genuine stock OMX question, explicit answer and durable native journal are proved; actual command/file approvals and controller/native-loss recovery remain',
      'output-interactions: bounded complete authored-message export and browser controls pass; release validation remains',
      'launch-flag-breadth: verified stock options supported; unsupported legacy flags need exact equivalent capability or explicit refusal',
      'notifications-buttons-mcp: existing scoped deterministic routes pass; actual stock lifecycle integration remains to be qualified',
    ],
    restrictedGaps: stockRows.filter(record => record.stockClosure?.kind === 'restricted').map(record => record.value),
    omxContractGap: 'Stock contained OMX owner lifecycle, real rendered question, no-model New/Resume/Fork and idle controller recovery are proved; the actual configured native holder refuses harmless command execution at process start despite standalone CLI sandbox success. Remaining approval, attachment, workflow and recovery qualification gates keep prospective production launches fenced.',
  };
  const complete = structuralErrors.length === 0 && outstanding.length === 0;
  const report: NativeParityVerificationReport = {
    mode,
    baseline: NATIVE_PARITY_BASELINE,
    literalRecords: literals.length,
    featureRecords: features.length,
    dispositionByKind,
    stockRuntime,
    structuralErrors,
    outstanding,
    complete,
  };
  // structural failures are invalid in both reporting modes
  if (structuralErrors.length > 0) throw new NativeParityVerificationError(report);
  // final verification is deliberately unavailable while any applicable work remains
  if (mode === 'final' && outstanding.length > 0) throw new NativeParityVerificationError(report);
  return report;
}

/** Carry the machine-readable report through the failing verifier. */
export class NativeParityVerificationError extends Error {
  readonly report: NativeParityVerificationReport;

  /** Preserve every failure for CI and operator reporting. */
  constructor(report: NativeParityVerificationReport) {
    super(`Native parity ${report.mode} verification failed with ${report.structuralErrors.length} structural errors and ${report.outstanding.length} outstanding items.`);
    this.name = 'NativeParityVerificationError';
    this.report = report;
  }
}

/** Produce a stable one-line summary for local or CI execution. */
export function formatNativeParityReport(report: NativeParityVerificationReport): string {
  const codex = report.dispositionByKind.codex;
  return [
    `mode=${report.mode}`,
    `complete=${String(report.complete)}`,
    `literals=${report.literalRecords}`,
    `features=${report.featureRecords}`,
    `implemented=${codex.implemented}`,
    `partial=${codex.partial}`,
    `blocked=${codex.blocked}`,
    `excluded=${codex.excluded}`,
    `stockUpstream=${report.stockRuntime.codexContractGaps.length}`,
    `stockOperatorAuthority=${report.stockRuntime.operatorAuthorityGaps.length}`,
    `stockRac=${report.stockRuntime.racGaps.length}`,
    `structuralErrors=${report.structuralErrors.length}`,
    `outstanding=${report.outstanding.length}`,
  ].join(' ');
}

/** Serialize the complete report for CI and owner-specific blocker inspection. */
export function serializeNativeParityReport(report: NativeParityVerificationReport): string {
  return JSON.stringify(report, null, 2);
}

/** Run this module directly as the executable interim or final gate. */
function runCli(): void {
  const mode = process.argv.includes('--final') ? 'final' : 'interim';
  const json = process.argv.includes('--json');
  try {
    const report = verifyNativeParityEvidence({ mode });
    process.stdout.write(`${json ? serializeNativeParityReport(report) : formatNativeParityReport(report)}\n`);
  } catch (error) {
    // verifier failures retain a nonzero process result and the requested report shape
    if (error instanceof NativeParityVerificationError) {
      // json remains parseable on stdout while human failure summaries use stderr
      if (json) process.stdout.write(`${serializeNativeParityReport(error.report)}\n`);
      else process.stderr.write(`${formatNativeParityReport(error.report)}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

// direct execution is optional and importing the ledger has no process side effect
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) runCli();
