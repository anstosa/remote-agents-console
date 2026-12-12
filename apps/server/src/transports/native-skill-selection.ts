import type { AgentKind, PromptCommand } from '../adapters/types.js';

// prefer exact enabled names and resolve only unambiguous stock omx aliases
export function nativeSkillSelection(kind: AgentKind, name: string, catalog: readonly PromptCommand[]): string | undefined {
  const exact = catalog.filter(command => command.name === name);
  // an unavailable exact name must not redirect to a plugin with the same leaf
  if (exact.length > 0) return exact.length === 1 && exact[0]!.unavailable === undefined ? name : undefined;
  // never infer another namespace or change ordinary codex dispatch
  if (kind !== 'omx' || name.includes(':')) return undefined;
  const leaf = name.slice(1);
  const matches = catalog.filter(command => command.name.endsWith(`:${leaf}`));
  // unavailable competitors still prevent an alias from choosing another skill
  return matches.length === 1 && matches[0]!.unavailable === undefined && matches[0]!.name === `$oh-my-codex:${leaf}` ? matches[0]!.name : undefined;
}
