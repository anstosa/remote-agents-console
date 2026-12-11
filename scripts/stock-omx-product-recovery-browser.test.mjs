// Offline tests never launch a browser or mutate a native workflow.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyRecoveryWorkflowCommands } from '../apps/web/e2e/stock-omx-product-recovery-browser.mjs';

// mirror actual native typed catalog rows rather than synthesized workflow state
function catalog() {
  return { commands: ['$oh-my-codex:deep-interview', '$oh-my-codex:ralplan'].map(value => ({ value,
    descriptor: { rowId: `skill:${value}`, actionId: `native:skill:${value}`, actionKind: 'prompt',
      effectScope: 'conversation', authority: 'operator', precondition: 'idle', confirmation: 'none' } })) };
}

// both installed workflows must remain available after the real recovered controller reattaches
test('accepts exact native typed workflow commands', () => {
  assert.equal(verifyRecoveryWorkflowCommands(catalog()), true);
});

// the decorated-version regression previously retained skill names while removing prompt authority
test('rejects missing duplicated untyped and incorrect authority rows', () => {
  const missing = catalog();
  missing.commands.pop();
  const duplicate = catalog();
  duplicate.commands.push(duplicate.commands[0]);
  const untyped = catalog();
  untyped.commands[0].unavailable = 'Native typed skill input is not proved.';
  const unavailable = catalog();
  unavailable.commands[1].descriptor.actionKind = 'unavailable';
  const wrongAuthority = catalog();
  wrongAuthority.commands[0].descriptor.authority = 'none';
  const bare = catalog();
  bare.commands[0].value = '$deep-interview';
  // malformed and partial catalogs cannot produce a qualification success
  for (const value of [null, [], {}, { commands: [] }, missing, duplicate, untyped, unavailable, wrongAuthority, bare]) {
    assert.throws(() => verifyRecoveryWorkflowCommands(value));
  }
});
