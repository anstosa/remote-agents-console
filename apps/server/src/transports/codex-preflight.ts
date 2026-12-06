import { isObject } from './structured.js';

type CodexDiscoveryEvidence = {
  scope: 'candidate-direct-discovery';
  nativeDefaultMode: boolean;
  omxHooks: number;
  trustedEnabledOmxHooks: number;
  modifiedOmxHooks: number;
  hookLoadErrors: number;
  enabledOmxInterview: boolean;
  ready: false;
};

// classify only metadata; this deliberately cannot issue a compatibility proof
export function codexDiscoveryEvidence(features: unknown, hooks: unknown, skills: unknown): CodexDiscoveryEvidence {
  // an incomplete discovery response cannot be read as an empty trusted runtime
  if (!isObject(features) || !Array.isArray(features.data) || !isObject(hooks) || !Array.isArray(hooks.data) || !isObject(skills) || !Array.isArray(skills.data)) throw new Error('Codex app-server discovery response is incomplete');
  const nativeDefaultMode = features.data.some(feature => isObject(feature) && feature.name === 'default_mode_request_user_input' && feature.enabled === true);
  let omxHooks = 0;
  let trustedEnabledOmxHooks = 0;
  let modifiedOmxHooks = 0;
  let hookLoadErrors = 0;
  // count only effective plugin hooks without publishing paths or command contents
  for (const entry of hooks.data) {
    if (!isObject(entry) || !Array.isArray(entry.hooks) || !Array.isArray(entry.errors)) throw new Error('Codex app-server hook discovery response is incomplete');
    hookLoadErrors += entry.errors.length;
    for (const hook of entry.hooks) {
      if (!isObject(hook) || hook.source !== 'plugin' || typeof hook.pluginId !== 'string' || hook.pluginId.split('@')[0] !== 'oh-my-codex') continue;
      omxHooks += 1;
      if (hook.trustStatus === 'modified') modifiedOmxHooks += 1;
      if (hook.enabled === true && (hook.trustStatus === 'trusted' || hook.isManaged === true && hook.trustStatus === 'managed')) trustedEnabledOmxHooks += 1;
    }
  }
  // do not interpret a missing skill catalog as successful discovery
  let enabledOmxInterview = false;
  for (const entry of skills.data) {
    if (!isObject(entry) || !Array.isArray(entry.skills)) throw new Error('Codex app-server skill discovery response is incomplete');
    if (entry.skills.some(skill => isObject(skill) && skill.enabled === true && (skill.name === 'deep-interview' || skill.name === 'oh-my-codex:deep-interview'))) enabledOmxInterview = true;
  }
  return { scope: 'candidate-direct-discovery', nativeDefaultMode, omxHooks, trustedEnabledOmxHooks, modifiedOmxHooks, hookLoadErrors, enabledOmxInterview, ready: false };
}
