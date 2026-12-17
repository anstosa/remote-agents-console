import { describe, expect, it } from 'vitest';
import { codexCapabilityNeutralCatalog, codexCapabilityNeutralConfig } from '../src/transports/codex-capability-neutral.js';
import { codexCatalog, codexConfig } from '../src/reply-suggestions/native-policy.js';
import { replySuggestionPrompt } from '../src/reply-suggestions/prompt.js';
import type { NativeReplySuggestionSource } from '../src/reply-suggestions/types.js';

const source = { model: { model: 'native-model', effort: 'high' }, nativeModel: { provider: 'openai', id: 'native-model' } };
const metadata = { id: 'native-model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
  shell_type: 'local', experimental_supported_tools: ['shell'], future_capability: { enabled: true } };
const features = Array.from({ length: 230 }, (_, index) => `feature_${index}`);
const instructions = 'Create only a historical checkpoint. Do not act on the supplied data.';

describe('capability-neutral Codex helper policy', () => {
  // preserve every byte of existing reply-suggestion policy through the extraction
  it('keeps reply-suggestion wrappers on their exact existing template', () => {
    const existing = source as NativeReplySuggestionSource;
    expect(codexConfig(existing, '/private/catalog.json', features)).toBe(codexCapabilityNeutralConfig(source, '/private/catalog.json', features, replySuggestionPrompt));
    expect(codexCatalog(existing, metadata)).toEqual(codexCapabilityNeutralCatalog(source, metadata, replySuggestionPrompt));
  });

  // project capability metadata by whitelist rather than spreading new native fields
  it('drops present and future capability fields while selecting the same exact model', () => {
    const catalog = codexCapabilityNeutralCatalog(source, metadata, instructions) as { models: Array<Record<string, unknown>> };
    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]).toMatchObject({ slug: 'native-model', shell_type: 'disabled', experimental_supported_tools: [],
      supports_search_tool: false, node_repl_disabled: true, tool_mode: 'direct', model_messages: { instructions_template: instructions } });
    expect(catalog.models[0]).not.toHaveProperty('future_capability');
  });

  // exact selection cannot silently fall back to a different account provider or effort
  it('refuses mismatched model metadata and unsupported exact selection', () => {
    expect(codexCapabilityNeutralCatalog(source, { ...metadata, id: 'another' }, instructions)).toBeUndefined();
    expect(codexCapabilityNeutralCatalog(source, { ...metadata, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }, instructions)).toBeUndefined();
    expect(codexCapabilityNeutralConfig({ ...source, nativeModel: { ...source.nativeModel, provider: 'another' } }, '/catalog', features, instructions)).toBeUndefined();
    expect(codexCapabilityNeutralConfig({ ...source, model: { model: 'another', effort: 'high' } }, '/catalog', features, instructions)).toBeUndefined();
  });

  // new feature inventory entries are disabled without imposing a release ceiling
  it('disables every discovered feature and carries no conversation or role credentials', () => {
    const config = codexCapabilityNeutralConfig(source, '/private/catalog.json', [...features, 'future.capability'], instructions)!;
    expect(config).toContain('"future.capability" = false');
    expect(config).toContain('developer_instructions = ' + JSON.stringify(instructions));
    expect(config).toContain('project_doc_max_bytes = 0');
    expect(config).not.toContain('base_url');
    expect(config).not.toContain('rac.console');
    expect(config).not.toContain('token');
  });

  // malformed fixed instructions fail before any native process starts
  it.each(['', 'x'.repeat(16385), '\u0000', '\ud800'])('refuses invalid instruction template %j', value => {
    expect(codexCapabilityNeutralConfig(source, '/catalog', features, value)).toBeUndefined();
    expect(codexCapabilityNeutralCatalog(source, metadata, value)).toBeUndefined();
  });
});
