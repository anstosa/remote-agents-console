// offline tests for the non-authorizing exact planning request and role inventory
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { ralplanPrompt, ralplanMutationFence, verifyRoleInventory } from '../apps/web/e2e/stock-omx-product-ralplan-browser.mjs';

const agentId = '12345678-1234-4234-8234-123456789abc';
const post = { method: 'POST', path: `/api/agents/${agentId}/prompt`, body: { prompt: ralplanPrompt } };

test('exact advisory mutation may be admitted only once; no execution or extra parameter', () => {
  const fence = ralplanMutationFence(agentId);
  assert.equal(fence.permit(post), false);
  fence.stagePrompt();
  assert.equal(fence.permit({ ...post, body: { prompt: '$ralplan implement' } }), false);
  assert.equal(fence.permit({ ...post, body: { prompt: ralplanPrompt, answer: 'Approve' } }), false);
  assert.equal(fence.permit(post), true);
  assert.equal(fence.completed(), true);
  assert.equal(fence.permit(post), false);
});

test('display-only native child inventory is scoped to three settled new roles', () => {
  const before = [{ role: 'explore', key: 'old', status: 'idle' }];
  const after = [...before, ...['planner', 'architect', 'critic'].map(role => ({ role, key: role, status: 'idle' }))];
  assert.deepEqual(verifyRoleInventory(before, after).nativeChildDisplayRoles, ['planner', 'architect', 'critic']);
  assert.throws(() => verifyRoleInventory(before, after.slice(0, -1)), /ralplan-role-inventory/u);
  assert.throws(() => verifyRoleInventory(before, after.map(row => row.role === 'critic' ? { ...row, status: 'active' } : row)), /ralplan-role-not-settled/u);
  assert.throws(() => verifyRoleInventory([], [...after, after[1]]), /ralplan-role-inventory/u);
});

test('parent Python proof binds exact fixed advisory invocation', () => {
  assert.equal(createHash('sha256').update(ralplanPrompt).digest('hex'), '5c9570f8161eb9cfa304a5044cacdc29c7088c1f76e6454dc1d8b9cf538248d2');
});
