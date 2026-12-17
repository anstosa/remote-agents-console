import type { ModelSetting } from './structured.js';

export type CodexConductorModelEfforts = Readonly<{ model: string; defaultReasoningEffort: string | null; supportedReasoningEfforts: readonly string[] }>;

// resolve catalog data only; the caller must independently authenticate its source and apply allowed-model policy
export function codexConductorExactModelSelection(selected: ModelSetting, models: readonly CodexConductorModelEfforts[]): ModelSetting | undefined {
  const rows = models.filter(row => row.model === selected.model);
  if (rows.length !== 1) return undefined;
  const effort = selected.effort ?? rows[0]!.defaultReasoningEffort;
  // no invented default or unsupported effort can reserve productive storage
  return typeof effort === 'string' && effort.length > 0 && effort.length <= 64 && /^[a-z][a-z0-9_-]*$/u.test(effort)
    && rows[0]!.supportedReasoningEfforts.includes(effort) ? Object.freeze({ model: selected.model, effort }) : undefined;
}
