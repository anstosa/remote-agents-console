import { expect, test } from 'vitest';
import { nativeSkillSelection } from '../src/transports/native-skill-selection.js';

const plugin = { name: '$oh-my-codex:ralplan' };
const unavailable = 'Multiple enabled skills share this name.';

// disabled collisions retain the same alias ambiguity as their full native inventory
test.each([
  [{ name: '$ralplan', unavailable }],
  [{ name: '$other:ralplan', unavailable }],
  [{ name: '$other:ralplan' }],
  [{ name: '$oh-my-codex:ralplan', unavailable }]
])('does not redirect a short OMX alias around %j', competitor => {
  expect(nativeSkillSelection('omx', '$ralplan', [plugin, competitor])).toBeUndefined();
});

// fully qualified commands require only their own exact available identity
test('keeps exact OMX skills available beside a conflicting short alias', () => {
  const catalog = [plugin, { name: '$ralplan', unavailable }];
  expect(nativeSkillSelection('omx', plugin.name, catalog)).toBe(plugin.name);
  expect(nativeSkillSelection('omx', '$ralplan', [plugin])).toBe(plugin.name);
  expect(nativeSkillSelection('codex', '$ralplan', [plugin])).toBeUndefined();
});
