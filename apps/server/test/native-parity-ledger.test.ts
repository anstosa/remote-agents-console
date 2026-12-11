import { describe, expect, it } from 'vitest';
import {
  NATIVE_PARITY_CATALOG,
  NATIVE_PARITY_FEATURE_EVIDENCE,
  NATIVE_PARITY_LITERAL_EVIDENCE,
  NativeParityVerificationError,
  createNativeParityFeatureEvidence,
  createNativeParityLiteralEvidence,
  serializeNativeParityReport,
  verifyNativeParityEvidence,
} from '../src/commands/native-parity-ledger.js';
import type { NativeParityFeatureEvidence, NativeParityLiteralEvidence } from '../src/commands/native-parity-ledger.js';
import type { NativeCommandRow } from '../src/commands/native-actions.js';

/** Read the verifier report without weakening its failure behavior. */
function failedReport(run: () => unknown) {
  try {
    run();
  } catch (error) {
    // only the typed verifier failure carries acceptable evidence
    if (error instanceof NativeParityVerificationError) return error.report;
    throw error;
  }
  throw new Error('expected native parity verification to fail');
}

/** Clone literal evidence into mutable test data. */
function literalFixture(): NativeParityLiteralEvidence[] {
  return structuredClone(NATIVE_PARITY_LITERAL_EVIDENCE) as NativeParityLiteralEvidence[];
}

/** Clone feature evidence into mutable test data. */
function featureFixture(): NativeParityFeatureEvidence[] {
  return structuredClone(NATIVE_PARITY_FEATURE_EVIDENCE) as NativeParityFeatureEvidence[];
}

describe('native parity evidence ledger', () => {
  // interim mode reports honest progress without promoting partial parity
  it('covers the frozen literal partition and original workflow families per kind', () => {
    const report = verifyNativeParityEvidence({ mode: 'interim' });
    expect(report.complete).toBe(false);
    expect(report.literalRecords).toBe(126);
    expect(report.featureRecords).toBe(36);
    expect(report.structuralErrors).toEqual([]);
    expect(report.dispositionByKind.codex).toEqual({ implemented: 33, partial: 20, blocked: 9, excluded: 1 });
    expect(report.dispositionByKind.omx).toEqual({ implemented: 33, partial: 20, blocked: 9, excluded: 1 });
    expect(new Set(NATIVE_PARITY_LITERAL_EVIDENCE.filter(record => record.disposition === 'excluded').map(record => record.value))).toEqual(new Set(['/tui']));
    expect(new Set(NATIVE_PARITY_FEATURE_EVIDENCE.map(record => record.featureId))).toHaveLength(18);
  });

  // stashed patched-candidate success does not become installed stock support
  it('separates remaining upstream contracts from RAC work and stock operator authority', () => {
    const report = verifyNativeParityEvidence({ mode: 'interim' });
    expect(report.stockRuntime.codexContractGaps).toEqual(expect.arrayContaining(['/recap', '/side', '/archive', '/delete', '/stop']));
    expect(report.stockRuntime.codexContractGaps).not.toContain('/ps');
    expect(report.stockRuntime.codexContractGaps).not.toContain('/plan');
    expect(report.stockRuntime.operatorAuthorityGaps).toEqual(expect.arrayContaining(['/cd', '/worktree']));
    expect(report.stockRuntime.operatorAuthorityGaps).toEqual(expect.arrayContaining(['/logout', '/import', '/plugins', '/feedback']));
    expect(report.stockRuntime.racGaps).toEqual([]);
    expect(report.stockRuntime.codexFeatureContractGaps).toEqual(expect.arrayContaining([expect.stringContaining('passive-mcp-inventory')]));
    expect(report.stockRuntime.featureValidationGaps).toEqual(expect.arrayContaining([expect.stringContaining('native-questions-approvals')]));
    expect(report.stockRuntime.restrictedGaps).toEqual(['/daybreak']);
    expect(report.stockRuntime.omxContractGap).toContain('owner lifecycle');
    expect(NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'codex' && record.value === '/title')).toMatchObject({ disposition: 'implemented', releaseOutcome: 'pending-closure', stockClosure: { kind: 'none' } });
    expect(NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'codex' && record.value === '/recap')).toMatchObject({ disposition: 'blocked', stockClosure: { kind: 'upstream-contract' } });
  });

  // candidate evidence is kind-specific and the current OMX blocker remains visible
  it('does not inherit Codex candidate proof into genuine OMX evidence', () => {
    const codexModel = NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'codex' && record.value === '/model');
    const omxModel = NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'omx' && record.value === '/model');
    expect(codexModel?.actualCandidate.result).toBe('passed');
    expect(omxModel?.actualCandidate.result).toBe('blocked');
    expect(omxModel?.actualCandidate.blocker).toMatch(/WP12 supported genuine OMX/i);
    // actual contained evidence updates the blocker without granting unrelated row or approval parity
    expect(NATIVE_PARITY_FEATURE_EVIDENCE.find(record => record.kind === 'omx' && record.featureId === 'native-questions-approvals')?.actualCandidate).toMatchObject({
      result: 'blocked', evidenceIds: expect.arrayContaining(['docs/native-omx-stock-product-real-provider-question-receipt.json']), blocker: expect.stringContaining('command/file approvals'),
    });
    expect(NATIVE_PARITY_FEATURE_EVIDENCE.find(record => record.kind === 'omx' && record.featureId === 'omx-workflow-scope')?.actualCandidate.result).toBe('blocked');
    const codexOmxScope = NATIVE_PARITY_FEATURE_EVIDENCE.find(record => record.kind === 'codex' && record.featureId === 'omx-workflow-scope');
    expect(codexOmxScope?.actualCandidate.result).toBe('not-required');
    expect(codexOmxScope?.releaseOutcome).toBe('not-applicable-proved');
  });

  // new source evidence must never become actual candidate proof
  it('records native mode work while leaving cross-holder and actual candidate gates open', () => {
    // stock Plan settings and resume readback are source-complete; actual gates remain
    for (const [value, disposition] of [['/diff', 'implemented'], ['/plan', 'implemented'], ['/recap', 'blocked']]) {
      expect(NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'codex' && record.value === value)).toMatchObject({ disposition, actualCandidate: { result: 'pending' } });
      expect(NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'omx' && record.value === value)).toMatchObject({ disposition, actualCandidate: { result: 'blocked' } });
    }
    expect(NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'codex' && record.value === '/diff')?.deterministicTestIds).toEqual(expect.arrayContaining([
      'apps/web/e2e/structured-transcript.spec.ts#native diff opens the selected worktree comparison without prompt transport',
      'apps/web/e2e/structured-transcript.spec.ts#native diff keeps a failed selected-worktree comparison local',
      'apps/web/e2e/structured-transcript.spec.ts#native diff restores its draft when the selected agent has no worktree',
    ]));
    for (const value of ['/memories', '/ide', '/stop']) {
      expect(NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'codex' && record.value === value)?.disposition).toBe('partial');
    }
  });

  // bounded child inspection is partial and is not promoted to writable child authority
  it('keeps the agent row partial while recording its read-only browser action', () => {
    const agent = NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'codex' && record.value === '/agent');
    expect(agent?.disposition).toBe('partial');
    expect(agent?.targetActionId).toBe('native:literal:agent');
    expect(agent?.capabilities.inspect).toBe('proved:native:literal:agent');
    expect(agent?.capabilities.write).toBe('none');
    expect(agent?.deterministicTestIds).toContain('apps/web/e2e/structured-transcript.spec.ts#native child agents are inspectable read-only without a child composer');
    expect(NATIVE_PARITY_LITERAL_EVIDENCE.find(record => record.kind === 'codex' && record.value === '/pets')?.disposition).toBe('implemented');
  });

  // machine output retains every blocker rather than reducing the report to counts
  it('serializes the complete interim report as machine-readable JSON', () => {
    const report = verifyNativeParityEvidence({ mode: 'interim' });
    expect(JSON.parse(serializeNativeParityReport(report))).toEqual(report);
  });

  // final mode is a release gate rather than a progress report
  it('fails final verification while applicable partial blocked or candidate work remains', () => {
    const report = failedReport(() => verifyNativeParityEvidence({ mode: 'final' }));
    expect(report.structuralErrors).toEqual([]);
    expect(report.outstanding).toContain('codex:/archive:blocked');
    expect(report.outstanding).toContain('omx:/model:actual-blocked');
    expect(report.complete).toBe(false);
  });

  // duplicate records cannot overwrite an earlier kind-specific result
  it('fails closed on duplicate and missing literal evidence', () => {
    const duplicate = literalFixture();
    duplicate.push(duplicate[0]!);
    expect(failedReport(() => verifyNativeParityEvidence({ literals: duplicate })).structuralErrors).toContain('duplicate literal evidence: codex:/help');

    const missing = literalFixture().filter(record => !(record.kind === 'omx' && record.value === '/goal'));
    expect(failedReport(() => verifyNativeParityEvidence({ literals: missing })).structuralErrors).toContain('missing literal evidence: omx:/goal');
  });

  // current registry growth must receive baseline and per-kind evidence before release
  it('fails closed on an unsupported catalog action or model-prose fallback', () => {
    const extra: NativeCommandRow = {
      value: '/future-command',
      unavailable: 'Not reviewed.',
      descriptor: {
        rowId: 'literal:future-command',
        actionId: 'native:literal:future-command',
        actionKind: 'unavailable',
        effectScope: 'conversation',
        authority: 'none',
        precondition: 'unavailable',
        confirmation: 'none',
      },
    };
    const report = failedReport(() => verifyNativeParityEvidence({ catalog: [...NATIVE_PARITY_CATALOG, extra] }));
    expect(report.structuralErrors).toContain('unsupported catalog row outside baseline: /future-command');
    expect(report.structuralErrors).toContain('catalog row can fall through as model prose: /future-command');
  });

  // action ids and revisions come from the registry rather than caller-controlled evidence
  it('fails closed on a stale or unknown action descriptor', () => {
    const literals = literalFixture();
    const index = literals.findIndex(record => record.kind === 'codex' && record.value === '/rename');
    literals[index] = { ...literals[index]!, actionId: 'native:literal:unknown', targetActionId: 'native:literal:unknown' };
    expect(failedReport(() => verifyNativeParityEvidence({ literals })).structuralErrors).toContain('descriptor drift for literal evidence: codex:/rename');
  });

  // the sole literal exclusion cannot be expanded through evidence reclassification
  it('fails closed on an extra exclusion', () => {
    const literals = literalFixture();
    const index = literals.findIndex(record => record.kind === 'codex' && record.value === '/pets');
    literals[index] = { ...literals[index]!, disposition: 'excluded', releaseOutcome: 'excluded-approved' };
    const errors = failedReport(() => verifyNativeParityEvidence({ literals })).structuralErrors;
    expect(errors).toContain('unapproved literal exclusion: codex:/pets');
    expect(errors.some(error => error.startsWith('literal exclusions must be exactly /tui'))).toBe(true);
  });

  // partial rows require a named closure lane and concrete current limitation
  it('fails closed on an unexplained partial row', () => {
    const literals = literalFixture();
    const index = literals.findIndex(record => record.kind === 'codex' && record.value === '/memories');
    const source = literals[index]!;
    const { unavailableReason: _unavailableReason, ...withoutReason } = source;
    literals[index] = { ...withoutReason, closureTask: 'UNASSIGNED', owner: 'unassigned' };
    expect(failedReport(() => verifyNativeParityEvidence({ literals })).structuralErrors).toContain('unexplained incomplete literal: codex:/memories');
  });

  // baseline-not-applicable is evidence-backed and not a hidden exclusion
  it('fails closed on unproved workflow non-applicability', () => {
    const features = featureFixture();
    const index = features.findIndex(record => record.kind === 'codex' && record.featureId === 'omx-workflow-scope');
    features[index] = { ...features[index]!, baselineEvidenceIds: ['docs/native-codex-feature-parity.md#dynamic-command-families-and-workflow-level-parity'] };
    expect(failedReport(() => verifyNativeParityEvidence({ features })).structuralErrors).toContain('unproved feature non-applicability: codex:omx-workflow-scope');
  });

  // fresh builders reproduce the tracked registry projection exactly
  it('rebuilds evidence deterministically from the registry', () => {
    expect(createNativeParityLiteralEvidence()).toEqual(NATIVE_PARITY_LITERAL_EVIDENCE);
    expect(createNativeParityFeatureEvidence()).toEqual(NATIVE_PARITY_FEATURE_EVIDENCE);
  });
});
