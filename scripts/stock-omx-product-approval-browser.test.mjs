// source-only tests for the exact fixed one-shot qualification mutation and preview fences
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalCases, approvalMutationFence, approvalPrompt, exactApproval, exactCommandPreview, exactFilePreview } from '../apps/web/e2e/stock-omx-product-approval-browser.mjs';

const agent = '11111111-1111-4111-8111-111111111111';
const question = 'codex-question-' + 'a'.repeat(32);
const promptPath = `/api/agents/${agent}/prompt`;
const questionPath = `/api/agents/${agent}/question`;
const send = (fence, path, body) => fence.permit({ method: 'POST', path, body });

// reject unsolicited decisions, changed prompts, cross-kind answers and repeat submissions
test('one-shot approval fence binds explicit answer to the exact staged request', () => {
  const fence = approvalMutationFence(agent);
  const fixture = approvalCases[0];
  const prompt = approvalPrompt(fixture);
  const answer = { questionId: question, answers: { decision: 'Approve once' } };
  assert.equal(send(fence, questionPath, answer), false);
  fence.stagePrompt(fixture);
  assert.equal(send(fence, promptPath, { prompt: 'unreviewed prompt' }), false);
  assert.equal(send(fence, promptPath, { prompt }), true);
  assert.equal(send(fence, questionPath, answer), false);
  fence.stageAnswer(question, 'Decline');
  assert.equal(send(fence, questionPath, answer), false);
  assert.equal(send(fence, questionPath, { questionId: question, answers: { label: 'Decline' } }), false);
  const declined = { questionId: question, answers: { decision: 'Decline' } };
  assert.equal(send(fence, questionPath, declined), true);
  assert.equal(send(fence, questionPath, declined), false);
  assert(fence.completed());
  assert.throws(() => fence.stagePrompt(fixture));
});

// accept only the exact native command, not a similarly described unreviewed command
test('command approval preview rejects ordinary questions and unknown commands', () => {
  const fixture = approvalCases[0];
  const fields = [{ id: 'decision', header: 'Approval', question: 'Approve this command?', isSecret: false, isOther: false, options: ['Approve once', 'Decline', 'Cancel'].map(label => ({ label, description: '' })) }];
  const observed = { id: question, permission: true, source: 'structured', text: fields[0].question, detail: 'pwd', nativeFields: fields };
  const selected = value => ({ structured: { questions: [value] } });
  assert.equal(exactApproval(selected(observed), fixture).detail, 'pwd');
  assert.throws(() => exactApproval(selected({ ...observed, permission: undefined }), fixture));
  assert.throws(() => exactApproval(selected({ ...observed, detail: 'unreviewed command' }), fixture));
  assert.throws(() => exactApproval(selected({ ...observed, expiresAt: 1 }), fixture));
  assert.deepEqual(exactCommandPreview([{ id: 'cmd', kind: 'tool', name: 'Run', summary: 'pwd', state: 'running' }]), { id: 'cmd', command: 'pwd' });
  assert.throws(() => exactCommandPreview([{ id: 'cmd', kind: 'tool', name: 'Run', summary: 'unreviewed command', state: 'running' }]));
});

// require one new file, one exact line and no hidden additional effect
test('file approval preview rejects changed content, paths or additional changes', () => {
  const fixture = approvalCases[3];
  const home = '/tmp/private';
  const path = `${home}/${fixture.basename}`;
  const patch = 'RAC_APPROVAL_QUALIFICATION\n';
  const item = { id: 'edit', kind: 'tool', name: 'Edit', state: 'running', summary: path, diff: { path, patch, format: 'native-add-content' } };
  assert.deepEqual(exactFilePreview([item], fixture, home), { id: 'edit', path, displayPath: path, patch });
  assert.throws(() => exactFilePreview([{ ...item, diff: { path, patch: patch + 'extra\n', format: 'native-add-content' } }], fixture, home));
  assert.throws(() => exactFilePreview([{ ...item, diff: { path: '/tmp/other', patch, format: 'native-add-content' } }], fixture, home));
  assert.throws(() => exactFilePreview([item, { ...item, id: 'second' }], fixture, home));
});


// reattaching an unsubmitted approval never starts a new ordinary prompt
test('retained approval fence accepts only one exact explicitly staged decision', () => {
  const fence = approvalMutationFence(agent, true);
  assert.throws(() => fence.stagePrompt(approvalCases[3]));
  assert.equal(send(fence, promptPath, { prompt: approvalPrompt(approvalCases[3]) }), false);
  assert.equal(send(fence, questionPath, { questionId: question, answers: { decision: 'Decline' } }), false);
  fence.stageAnswer(question, 'Cancel');
  assert.equal(send(fence, questionPath, { questionId: 'codex-question-' + 'b'.repeat(32), answers: { decision: 'Cancel' } }), false);
  assert.equal(send(fence, questionPath, { questionId: question, answers: { decision: 'Cancel' } }), true);
  assert.equal(send(fence, questionPath, { questionId: question, answers: { decision: 'Cancel' } }), false);
});
