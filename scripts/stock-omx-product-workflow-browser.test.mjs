// offline verification of the fixed real-workflow mutation and question gates
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { exactWorkflowQuestion, workflowMutationFence, workflowPrompt, WorkflowQualificationError } from '../apps/web/e2e/stock-omx-product-workflow-browser.mjs';

const agentId = '12345678-1234-4234-8234-123456789abc';
const promptPath = `/api/agents/${agentId}/prompt`;
const questionPath = `/api/agents/${agentId}/question`;

// produce only offline fixture data; this is not a native receipt
function question(id = 'marker', header = 'Workflow marker', choices = ['Alpha', 'Beta']) {
  return { id: `offline-${id}`, source: 'structured', nativeFields: [{ id, header, question: 'Choose one?', isOther: false, isSecret: false, options: choices.map(label => ({ label, description: 'test' })) }] };
}

// wrap a private fixture in the product projection expected by the reader
function agent(...questions) { return { structured: { questions } }; }

// generate one route decision without invoking any API
function post(path, body) { return { method: 'POST', path, body }; }

test('exact pending question source and bounded options are required', () => {
  assert.equal(exactWorkflowQuestion(agent(), 0), undefined);
  const first = question();
  assert.deepEqual(exactWorkflowQuestion(agent(first), 0), { id: first.id, field: first.nativeFields[0] });
  for (const mutant of [ { ...first, source: 'omx' }, { ...first, permission: true }, { ...first, expiresAt: 1 }, question('other'), question('marker', 'Wrong'), question('marker', 'Workflow marker', ['Alpha', 'Alpha']) ]) {
    assert.throws(() => exactWorkflowQuestion(agent(mutant), 0), WorkflowQualificationError);
  }
  assert.throws(() => exactWorkflowQuestion(agent(first, first), 0), /workflow-question-count/u);
  assert.throws(() => exactWorkflowQuestion(agent(first), 2), /workflow-extra-round/u);
});

test('workflow fence permits only exact staged workflow and distinct explicit answers once', () => {
  const fence = workflowMutationFence(agentId);
  assert.equal(fence.permit(post(promptPath, { prompt: workflowPrompt })), false);
  fence.stageDefault();
  assert.equal(fence.permit(post(promptPath, { prompt: '/plan on' })), false);
  assert.equal(fence.permit(post(promptPath, { prompt: '/plan off' })), true);
  assert.equal(fence.permit(post(promptPath, { prompt: '/plan off' })), false);
  fence.stagePrompt();
  assert.equal(fence.permit(post(promptPath, { prompt: workflowPrompt + ' extra' })), false);
  assert.equal(fence.permit(post(promptPath, { prompt: workflowPrompt })), true);
  const marker = exactWorkflowQuestion(agent(question()), 0);
  const response = { questionId: marker.id, answers: { marker: 'Beta' } };
  assert.equal(fence.permit(post(questionPath, response)), false);
  fence.stageAnswer(marker, 'Beta');
  assert.equal(fence.permit(post(questionPath, { ...response, answers: { marker: 'Alpha' } })), false);
  assert.equal(fence.permit(post(questionPath, { ...response, questionId: 'foreign' })), false);
  assert.equal(fence.permit(post(questionPath, { ...response, answers: { marker: 'Beta', extra: 'x' } })), false);
  assert.equal(fence.permit(post(questionPath, response)), true);
  assert.equal(fence.permit(post(questionPath, response)), false);
  assert.equal(fence.completed(), false);
  const validation = exactWorkflowQuestion(agent(question('validation', 'Marker validation', ['Exact', 'Ignore case'])), 1);
  fence.stageAnswer(validation, 'Exact');
  assert.equal(fence.permit(post(questionPath, { questionId: validation.id, answers: { validation: 'Exact' } })), true);
  assert.equal(fence.completed(), true);
  assert.equal(fence.permit(post(promptPath, { prompt: '$ralplan' })), false);
});

test('fixed prompt identity agrees with the independent Python verifier', () => {
  assert.equal(createHash('sha256').update(workflowPrompt).digest('hex'), '24f0924176637c3ef8d3dc825878ddaa6ed000b1e72bb88e6e03f42e786eda96');
});
