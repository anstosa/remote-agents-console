import { expect, it } from 'vitest';
import { codexConductorExactModelSelection } from '../src/transports/codex-conductor-model-selection.js';

const rows = [{ model: 'fixture', defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['medium', 'high'] }];

// the omitted setting selects only the advertised exact default, not a hard-coded fallback
it('resolves a catalog default and preserves an explicit supported selection', () => {
  expect(codexConductorExactModelSelection({ model: 'fixture' }, rows)).toEqual({ model: 'fixture', effort: 'medium' });
  expect(codexConductorExactModelSelection({ model: 'fixture', effort: 'high' }, rows)).toEqual({ model: 'fixture', effort: 'high' });
});

// ambiguous or unavailable metadata is a pre-allocation refusal
it('refuses missing duplicate unsupported and absent defaults', () => {
  expect(codexConductorExactModelSelection({ model: 'missing' }, rows)).toBeUndefined();
  expect(codexConductorExactModelSelection({ model: 'fixture' }, [...rows, ...rows])).toBeUndefined();
  expect(codexConductorExactModelSelection({ model: 'fixture', effort: 'low' }, rows)).toBeUndefined();
  expect(codexConductorExactModelSelection({ model: 'fixture' }, [{ ...rows[0]!, defaultReasoningEffort: null }])).toBeUndefined();
  expect(codexConductorExactModelSelection({ model: 'fixture' }, [{ ...rows[0]!, defaultReasoningEffort: 'low' }])).toBeUndefined();
});
