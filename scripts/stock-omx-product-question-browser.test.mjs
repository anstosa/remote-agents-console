import assert from 'node:assert/strict';
import { test } from 'node:test';
import { questionMutationFence } from '../apps/web/e2e/stock-omx-product-question-browser.mjs';
import { blockedStockQualificationHousekeeping } from '../apps/web/e2e/stock-omx-product-activation-browser.mjs';

const agent = '11111111-1111-4111-8111-111111111111';
const prompt = `/api/agents/${agent}/prompt`;
const question = `/api/agents/${agent}/question`;
const fixedPrompt = "Use the native request_user_input tool exactly once. Ask which harmless qualification label the operator wants recorded, with header 'Qualification', id 'label', and choices 'Alpha' and 'Beta'. Do not choose or infer an answer. After the operator answers, reply with only the chosen label.";

test('qualification never submits a model prompt or an answer before its exact stage', () => {
  const fence = questionMutationFence(agent);
  const post = (path, body) => fence.permit({ method: 'POST', path, body });
  assert.equal(post(prompt, { prompt: '/plan on' }), false);
  assert.equal(post(prompt, { prompt: fixedPrompt }), false);
  assert.equal(post(question, { questionId: 'actual', answers: { label: 'Alpha' } }), false);
  fence.stagePlan();
  assert.equal(post(prompt, { prompt: 'arbitrary prompt' }), false);
  assert.equal(post(prompt, { prompt: '/plan on' }), true);
  assert.equal(post(prompt, { prompt: '/plan on' }), false);
  fence.stagePrompt();
  assert.equal(post(prompt, { prompt: fixedPrompt, attachments: [] }), false);
  assert.equal(post(prompt, { prompt: fixedPrompt }), true);
  assert.equal(post(question, { questionId: 'actual', answers: { label: 'Alpha' } }), false);
  // a separately received explicit choice is required before any answer write
  fence.stageAnswer('actual', 'Beta');
  assert.equal(post(question, { questionId: 'actual', answers: { label: 'Alpha' } }), false);
  assert.equal(post(question, { questionId: 'other', answers: { label: 'Beta' } }), false);
  assert.equal(post(question, { questionId: 'actual', answers: { label: 'Beta' } }), true);
  assert.equal(post(question, { questionId: 'actual', answers: { label: 'Beta' } }), false);
  assert.equal(fence.completed(), true);
});

test('only exact UI housekeeping attempts are classified for blocking', () => {
  const blocked = (method, path, body) => blockedStockQualificationHousekeeping(method, path, body, agent);
  assert.equal(blocked('PUT', '/api/console/theme', { theme: 'mocha' }), 'theme');
  assert.equal(blocked('POST', '/api/push/receipts', { records: [] }), 'push-receipts');
  assert.equal(blocked('POST', `/api/agents/${agent}/notifications/dismiss`, {}), 'notification-dismiss');
  // never classify agent control, foreign agents or an expanded request as housekeeping
  assert.equal(blocked('POST', prompt, { prompt: fixedPrompt }), undefined);
  assert.equal(blocked('POST', `/api/agents/foreign/notifications/dismiss`, {}), undefined);
  assert.equal(blocked('POST', `/api/agents/${agent}/notifications/dismiss`, { completionId: 'completion', extra: true }), undefined);
  assert.equal(blocked('PUT', '/api/console/theme', { theme: 'mocha', extra: true }), undefined);
});
