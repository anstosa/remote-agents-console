import { describe, expect, it } from 'vitest';
import { nativeCodexBackgroundTerminalPage, nativeCodexBackgroundTerminalStopPreview, nativeCodexBackgroundTerminalStopReceipt, nativeCodexBackgroundTerminals, nativeCodexCollaborationCatalog, nativeCodexCollaborationObservation, nativeCodexCollaborationReadback, nativeCodexCollaborationSelection, nativeCodexConfigurationFingerprint, nativeCodexIdeContext, nativeCodexMemoryModeReceipt, nativeCodexMemoryState, nativeCodexSharedScope, nativeCodexStockBackgroundTerminals, nativeCodexStockMemoryState, nativeCodexThreadRecap, nativeCodexTopology } from '../src/transports/native-codex-contracts.js';

const guarantees = ['toolsDisabled', 'mcpDisabled', 'shellDisabled', 'fileWritesDisabled', 'memoryWritesDisabled', 'approvalCallbacksDisabled', 'externalEffectsDisabled', 'inheritedGoalsDisabled', 'inheritedToolConfigurationDisabled', 'widerAuthorityDisabled', 'exactSourceAccountModelRevision', 'sourceRevisionFence', 'selectedThreadUnchanged', 'transcriptTreatedAsUntrustedData', 'typedOutputValidated', 'exactTemporaryThreadCleanupReceipt'];

// provide one complete stable collaboration response envelope
function collaborationResponse(effectiveTurn: unknown = null) {
  return {
    data: [
      { name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'medium', reasoningEffortOverride: 'replace', developerInstructions: 'replace' },
      { name: 'Default', mode: 'default', model: null, reasoning_effort: null, reasoningEffortOverride: 'preserve', developerInstructions: 'replace' }
    ],
    capabilities: {
      collaborationMode: { support: 'stable', unavailableReason: null },
      collaborationModeSemantics: {
        modeOverridesModel: true,
        modeOverridesReasoningEffort: true,
        modeOverridesDeveloperInstructions: true,
        modePreservesApprovalPolicy: true,
        effectiveReadbackRequiresActiveTurn: false,
        effectiveReadbackSupportsSettledTurn: true
      },
      recap: { support: 'stable', unavailableReason: null },
      recapRequiredGuarantees: guarantees,
      namedPersonalityStyles: { support: 'unsupported', unavailableReason: 'namedPersonalitySelectionUnavailable' },
      personalityNoneDisablesBakedPersonality: 'stable',
      daybreakOperation: { support: 'unsupported', unavailableReason: 'stableDaybreakOperationUnavailable' },
      daybreakPreferenceMetadata: 'experimentalMetadataOnly',
      daybreakPreferenceGrantsAccess: false
    },
    effectiveTurn
  };
}

describe('native Codex parity contracts', () => {
  it('accepts stable collaboration metadata and builds only faithful turn input', () => {
    const catalog = nativeCodexCollaborationCatalog(collaborationResponse());
    expect(catalog).toEqual({
      presets: [
        { name: 'Plan', mode: 'plan', reasoningEffort: 'medium', reasoningEffortOverride: 'replace', developerInstructions: 'replace' },
        { name: 'Default', mode: 'default', reasoningEffortOverride: 'preserve', developerInstructions: 'replace' }
      ],
      collaborationMode: 'stable',
      recap: 'stable'
    });
    expect(nativeCodexCollaborationSelection(catalog!.presets[0]!, 'gpt-test', 'high')).toEqual({
      mode: 'plan',
      settings: { model: 'gpt-test', reasoning_effort: 'medium', developer_instructions: null }
    });

    const accessExpanding = collaborationResponse();
    accessExpanding.capabilities.daybreakPreferenceGrantsAccess = true;
    expect(nativeCodexCollaborationCatalog(accessExpanding)).toBeUndefined();
    expect(nativeCodexCollaborationSelection({ name: 'unsafe', mode: 'plan', reasoningEffortOverride: 'preserve', developerInstructions: 'preserve' }, 'gpt-test', 'high')).toBeUndefined();
  });

  it('keeps explicit effort preserve clear and replace distinct', () => {
    const preserved = collaborationResponse();
    preserved.data = [{ name: 'Default', mode: 'default', model: null, reasoning_effort: null, reasoningEffortOverride: 'preserve', developerInstructions: 'replace' }];
    const cleared = collaborationResponse();
    cleared.data = [{ name: 'Clear', mode: 'default', model: null, reasoning_effort: null, reasoningEffortOverride: 'clear', developerInstructions: 'replace' }];
    const replaced = collaborationResponse();
    replaced.data = [{ name: 'High', mode: 'plan', model: null, reasoning_effort: 'high', reasoningEffortOverride: 'replace', developerInstructions: 'replace' }];
    expect(nativeCodexCollaborationSelection(nativeCodexCollaborationCatalog(preserved)!.presets[0]!, 'gpt-test', 'medium')).toMatchObject({ settings: { reasoning_effort: 'medium' } });
    expect(nativeCodexCollaborationSelection(nativeCodexCollaborationCatalog(cleared)!.presets[0]!, 'gpt-test', 'medium')).toMatchObject({ settings: { reasoning_effort: null } });
    expect(nativeCodexCollaborationSelection(nativeCodexCollaborationCatalog(replaced)!.presets[0]!, 'gpt-test', 'medium')).toMatchObject({ settings: { reasoning_effort: 'high' } });
    const unspecified = collaborationResponse();
    unspecified.data = [{ name: 'Unknown', mode: 'plan', model: null, reasoning_effort: null, reasoningEffortOverride: 'unspecified', developerInstructions: 'replace' }];
    expect(nativeCodexCollaborationCatalog(unspecified)).toBeUndefined();
    const missingReplacement = collaborationResponse();
    missingReplacement.data = [{ name: 'Broken', mode: 'plan', model: null, reasoning_effort: null, reasoningEffortOverride: 'replace', developerInstructions: 'replace' }];
    expect(nativeCodexCollaborationCatalog(missingReplacement)).toBeUndefined();
  });

  it('accepts stock experimental collaboration masks and only event-proved current state', () => {
    const catalog = nativeCodexCollaborationCatalog({ data: [
      { name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' },
      { name: 'Default', mode: 'default', model: null, reasoning_effort: null }
    ] });
    expect(catalog).toEqual({
      presets: [
        { name: 'Plan', mode: 'plan', reasoningEffort: 'high', reasoningEffortOverride: 'replace', developerInstructions: 'replace' },
        { name: 'Default', mode: 'default', reasoningEffortOverride: 'clear', developerInstructions: 'replace' }
      ],
      collaborationMode: 'experimental',
      recap: 'unknown'
    });
    expect(nativeCodexCollaborationSelection(catalog!.presets[0]!, 'gpt-test', undefined)).toEqual({ mode: 'plan', settings: { model: 'gpt-test', reasoning_effort: 'high', developer_instructions: null } });
    const event = { threadId: 'thread-a', threadSettings: { collaborationMode: { mode: 'plan', settings: { model: 'gpt-test', reasoning_effort: 'high', developer_instructions: null } } } };
    expect(nativeCodexCollaborationObservation(event, 'thread-a', 'turn-a')).toEqual({ conversationId: 'thread-a', turnId: 'turn-a', status: 'available', source: 'settings-event', mode: 'plan' });
    expect(nativeCodexCollaborationObservation(event, 'thread-b', 'turn-a')).toBeUndefined();
  });

  it('binds collaboration read-back to the exact requested thread and turn', () => {
    const effectiveTurn = {
      threadId: 'thread-a',
      turnId: 'turn-a',
      status: 'available',
      source: 'activeTurn',
      observationRevision: 'observation-a',
      settings: {
        collaborationMode: 'plan',
        developerInstructionsPresent: true,
        developerInstructionsKnown: true,
        model: 'gpt-test',
        reasoningEffort: 'medium',
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        personality: null,
        personalityKnown: true,
        personalityEffect: 'notRequested'
      }
    };
    expect(nativeCodexCollaborationReadback(collaborationResponse(effectiveTurn), 'thread-a', 'turn-a')).toEqual({ conversationId: 'thread-a', turnId: 'turn-a', status: 'available', source: 'active-turn', observationRevision: 'observation-a', mode: 'plan' });
    expect(nativeCodexCollaborationReadback(collaborationResponse(effectiveTurn), 'thread-b', 'turn-a')).toBeUndefined();
  });

  it('validates fingerprint, recap cleanup, and memory compare-and-set receipts', () => {
    expect(nativeCodexConfigurationFingerprint({ threadId: 'thread-a', effectiveConfigDigest: 'config-a' }, 'thread-a')).toEqual({ conversationId: 'thread-a', effectiveConfigDigest: 'config-a' });
    expect(nativeCodexThreadRecap({ summary: 'Summary', nextAction: null, source: { turnId: 'turn-a', model: 'gpt-test', modelProvider: 'openai', revision: 'source-a', accountRevision: 'account-a' }, cleanup: { ephemeralThreadShutdown: true, managerEntryRemoved: true } }, 'thread-a', 'turn-a')).toEqual({ conversationId: 'thread-a', turnId: 'turn-a', summary: 'Summary', sourceRevision: 'source-a', accountRevision: 'account-a', model: 'gpt-test', modelProvider: 'openai', cleanedUp: true });
    expect(nativeCodexThreadRecap({ summary: 'partial', nextAction: null, source: { turnId: 'turn-a', model: 'gpt-test', modelProvider: 'openai', revision: 'source-a', accountRevision: 'account-a' }, cleanup: { ephemeralThreadShutdown: true, managerEntryRemoved: false } }, 'thread-a', 'turn-a')).toBeUndefined();

    const state = { threadId: 'thread-a', scope: 'selectedLocalProfilePipeline', pipeline: 'v2', summaryStatus: 'available', summary: 'remembered', futureGenerationMode: 'enabled', capabilities: { scopedSummaryRead: 'stable', futureGenerationModeSet: 'stable', globalReset: 'unsupported' } };
    expect(nativeCodexMemoryState(state, 'thread-a')).toEqual({ conversationId: 'thread-a', scope: 'selected-local-profile-pipeline', pipeline: 'v2', summaryStatus: 'available', summary: 'remembered', futureGenerationMode: 'enabled', futureGenerationModeSet: 'stable' });
    expect(nativeCodexMemoryModeReceipt({ threadId: 'thread-a', previousMode: 'enabled', resultingMode: 'disabled', changed: true, receiptRevision: 'receipt-a', changesActiveMemoryUse: false }, 'thread-a', 'enabled', 'disabled')).toEqual({ conversationId: 'thread-a', previousMode: 'enabled', resultingMode: 'disabled', changed: true, receiptRevision: 'receipt-a', changesActiveMemoryUse: false });
    expect(nativeCodexMemoryModeReceipt({ threadId: 'thread-a', previousMode: 'enabled', resultingMode: 'disabled', changed: true, receiptRevision: 'receipt-a', changesActiveMemoryUse: true }, 'thread-a', 'enabled', 'disabled')).toBeUndefined();
  });

  it('keeps stock memory ambiguity explicit and memory mutation unsupported', () => {
    const customState = { threadId: 'thread-a', scope: 'selectedLocalProfilePipeline', pipeline: 'v2', summaryStatus: 'available', summary: 'remembered', futureGenerationMode: 'enabled', capabilities: { scopedSummaryRead: 'stable', futureGenerationModeSet: 'stable', globalReset: 'unsupported' } };
    expect(nativeCodexStockMemoryState({ summary: 'remembered' }, 'thread-a', { v2Ready: true, v2ConsolidatedThreads: 23 })).toEqual({
      conversationId: 'thread-a', scope: 'selected-local-profile-pipeline', summaryStatus: 'available', summary: 'remembered',
      v2Ready: true, v2ConsolidatedThreads: 23, futureGenerationModeSet: 'unsupported'
    });
    expect(nativeCodexStockMemoryState({ summary: null }, 'thread-a', { v2Ready: false, v2ConsolidatedThreads: 3 })).toEqual({
      conversationId: 'thread-a', scope: 'selected-local-profile-pipeline', summaryStatus: 'unavailable-or-disabled',
      v2Ready: false, v2ConsolidatedThreads: 3, futureGenerationModeSet: 'unsupported'
    });
    expect(nativeCodexStockMemoryState({ summary: 'remembered' }, 'thread-a', { v2Ready: true, v2ConsolidatedThreads: -1 })).toBeUndefined();
    expect(nativeCodexStockMemoryState({ ...customState, summary: 'stock-only' }, 'thread-a')).toEqual({
      conversationId: 'thread-a', scope: 'selected-local-profile-pipeline', summaryStatus: 'available', summary: 'stock-only', futureGenerationModeSet: 'unsupported'
    });
  });

  it('keeps topology, IDE selection, and shared scope read-only', () => {
    expect(nativeCodexTopology({ thread: { id: 'thread-a' }, generation: 'generation-a', creatorUserId: null, creatorAccountId: null, capabilities: { canInspect: true, canSelectForDisplay: true, canBecomeWritable: false, canAcceptDirectInput: false, canCloseSideChat: false } }, 'thread-a')).toEqual({ conversationId: 'thread-a', generation: 'generation-a', canInspect: true, canSelectForDisplay: true, canBecomeWritable: false, canAcceptDirectInput: false, canCloseSideChat: false });

    const ide = { threadId: 'thread-a', status: 'available', workspaceRoot: '/repo', context: { editorInstanceId: 'editor-a', selectionRevision: 'selection-a', activeFile: { relativePath: 'src/main.ts', selections: [{ start: { line: 1, character: 2 }, end: { line: 1, character: 4 } }], selectionText: 'hi' }, openTabs: ['src/main.ts'] }, observationDigest: 'ide-a', untrustedUserContext: true };
    expect(nativeCodexIdeContext(ide, 'thread-a', '/repo')).toMatchObject({ conversationId: 'thread-a', status: 'available', workspaceRoot: '/repo', activeFile: { relativePath: 'src/main.ts', selectionText: 'hi' }, untrustedUserContext: true });
    expect(nativeCodexIdeContext({ ...ide, context: { ...ide.context, openTabs: ['../secret'] } }, 'thread-a', '/repo')).toBeUndefined();

    const shared = { threadId: 'thread-a', localLoadedThreadCount: 2, localInventoryDigest: 'inventory-a', localActiveThreadCount: 1, appServerInstanceId: 'server-a', profileIdentityDigest: 'profile-a', accountOwnerDigest: null, accountRevision: 3, complete: false, canMutateSharedProfile: false, canMutateSharedAccount: false, canMutateSharedRuntime: false };
    expect(nativeCodexSharedScope(shared, 'thread-a')).toMatchObject({ conversationId: 'thread-a', localLoadedThreadCount: 2, complete: false, canMutateSharedProfile: false });
    expect(nativeCodexSharedScope({ ...shared, canMutateSharedRuntime: true }, 'thread-a')).toBeUndefined();
  });

  it('binds background terminal preview and commit to one exact process incarnation set', () => {
    const first = { itemId: 'item-a', processId: '41', generation: '00000000-0000-0000-0000-000000000001' };
    const second = { itemId: 'item-b', processId: '42', generation: '00000000-0000-0000-0000-000000000002' };
    expect(nativeCodexBackgroundTerminals({ threadId: 'thread-a', terminals: [first, second], canPreviewStop: true }, 'thread-a')).toEqual({ conversationId: 'thread-a', terminals: [first, second], canPreviewStop: true });
    expect(nativeCodexBackgroundTerminals({ threadId: 'thread-a', terminals: [first, { ...second, processId: '41' }], canPreviewStop: true }, 'thread-a')).toBeUndefined();

    const request = { all: true, terminals: [first, second] };
    const operationId = '00000000-0000-7000-8000-000000000003';
    const preview = nativeCodexBackgroundTerminalStopPreview({ threadId: 'thread-a', all: true, terminals: [second, first], operationId, expiresInMs: 120_000, canCommit: true }, 'thread-a', request);
    expect(preview).toEqual({ conversationId: 'thread-a', all: true, terminals: [second, first], operationId, expiresInMs: 120_000, canCommit: true });
    expect(nativeCodexBackgroundTerminalStopPreview({ threadId: 'thread-a', all: true, terminals: [{ ...first, generation: second.generation }, second], operationId, expiresInMs: 120_000, canCommit: true }, 'thread-a', request)).toBeUndefined();

    const receipt = { threadId: 'thread-a', operationId, terminal: true, complete: true, outcomes: [{ terminal: second, status: 'exitObserved' }, { terminal: first, status: 'exitObserved' }] };
    expect(nativeCodexBackgroundTerminalStopReceipt(receipt, 'thread-a', operationId, request.terminals)).toEqual({ conversationId: 'thread-a', operationId, terminal: true, complete: true, outcomes: [{ terminal: second, status: 'exit-observed' }, { terminal: first, status: 'exit-observed' }] });
    expect(nativeCodexBackgroundTerminalStopReceipt({ ...receipt, outcomes: [{ terminal: first, status: 'exitObserved' }] }, 'thread-a', operationId, request.terminals)).toBeUndefined();
    expect(nativeCodexBackgroundTerminalStopReceipt({ ...receipt, complete: true, outcomes: [{ terminal: second, status: 'outcomeUnconfirmed' }, { terminal: first, status: 'exitObserved' }] }, 'thread-a', operationId, request.terminals)).toBeUndefined();
  });

  it('parses stock terminal pages without minting stop authority', () => {
    const page = nativeCodexBackgroundTerminalPage({ data: [{ itemId: 'item-a', processId: 'process-a', command: 'sleep 1', cwd: '/repo', osPid: 41, cpuPercent: 0, rssKb: 10 }], nextCursor: null });
    expect(page).toEqual({ terminals: [{ itemId: 'item-a', processId: 'process-a' }] });
    expect(nativeCodexStockBackgroundTerminals(page!.terminals, 'thread-a')).toEqual({ conversationId: 'thread-a', terminals: [{ itemId: 'item-a', processId: 'process-a' }], canPreviewStop: false });
    expect(nativeCodexStockBackgroundTerminals([{ itemId: 'item-a', processId: 'process-a', generation: '00000000-0000-0000-0000-000000000001' }], 'thread-a')).toBeUndefined();
  });
});
