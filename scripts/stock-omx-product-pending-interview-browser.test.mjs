// Offline gates for the retained native callback; no browser, login or product writes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { parsePendingInterviewArgs, validatePendingInterviewAdmission, validatePressureInterviewAdmission, projectPendingInterview, projectSettledInterview, waitForSettledInterview, workflowUserIds, pendingInterviewMutationPolicy, explicitPendingInterviewAnswer } from '../apps/web/e2e/stock-omx-product-pending-interview-browser.mjs';
import { qualifyProductDeepInterview, workflowMutationFence, workflowPrompt, WorkflowQualificationError } from '../apps/web/e2e/stock-omx-product-workflow-browser.mjs';

const agentId = '12345678-1234-4234-8234-123456789abc';
const conversationId = '12345678-1234-7234-8234-123456789abd';
const originalTurnId = '12345678-1234-7234-8234-123456789abe';
const priorSettledId = '12345678-1234-7234-8234-123456789abf:settled';
const questionId = 'codex-question-' + 'a'.repeat(32);
const nextQuestionId = 'codex-question-' + 'b'.repeat(32);
const nonce = 'c'.repeat(32);
const target = { schema: 'rac-stock-omx-product-session-target/v1', baseUrl: 'http://127.0.0.1:10001', agentId, conversationId };
const promptPath = `/api/agents/${agentId}/prompt`;
const questionPath = `/api/agents/${agentId}/question`;
const csrf = 'test-csrf-identity';
const emptyQueue = { prompts: [] };
const transcript = { items: [{ kind: 'settled', id: priorSettledId, outcome: 'done' }] };

// construct only inert exact native field data
function field(index = 0) {
  return { id: index === 0 ? 'marker' : 'validation', header: index === 0 ? 'Workflow marker' : 'Marker validation',
    question: 'Choose one?', isOther: false, isSecret: false, options: (index === 0 ? ['Alpha', 'Beta'] : ['Exact', 'Ignore case']).map(label => ({ label, description: 'test' })) };
}

// mirror the original private supervisor's exact admission shape
function admission() {
  return { schema: 'rac-stock-omx-product-pending-interview-admission/v1', nonce, baseUrl: target.baseUrl, agentId, conversationId,
    originalTurnId, originalQuestionId: questionId, originalField: field(), priorSettledId,
    promptSha256: createHash('sha256').update(workflowPrompt).digest('hex'), contextSha256: '1'.repeat(64), traceSha256: '2'.repeat(64), traceBytes: 818,
    ownerDigest: 'sha256:' + '3'.repeat(64), nativeActivationSha256: '4'.repeat(64), hookSeedStateSha256: '5'.repeat(64),
    supervisor: { pid: 40, birth: '1234', state: 'T' }, controller: { pid: 41, birth: '5678' } };
}

// the distinct second-round admission preserves the original first question witness
function pressureAdmission() {
  return { ...admission(), schema: 'rac-stock-omx-product-pending-interview-pressure-admission/v1',
    pendingQuestionId: nextQuestionId, pendingField: field(1), firstAnswerJournalSha256: '6'.repeat(64),
    priorAdmissionSha256: '7'.repeat(64), priorClaimSha256: '8'.repeat(64), priorEventsSha256: '9'.repeat(64) };
}

// project only the selected harmless native question, never a second visible agent
function dashboard(index = 0) {
  return { agents: [{ id: agentId, conversationId, kind: 'omx', transport: 'structured', attention: 'question',
    structured: { lifecycle: 'live', model: { id: 'gpt-6.2-sol' }, questions: [{ id: index === 0 ? questionId : nextQuestionId,
      source: 'structured', nativeFields: [field(index)] }] } }] };
}

test('fixed retained driver arguments cannot select arbitrary source, profile or prompt', () => {
  const args = ['--base-url', target.baseUrl, '--profile-path', '/tmp/s-000000000001/browser'];
  assert.deepEqual(parsePendingInterviewArgs(args), { baseUrl: target.baseUrl, profilePath: args[3], inspectOnly: false });
  assert.equal(parsePendingInterviewArgs([...args, '--inspect-only']).inspectOnly, true);
  // any caller-controlled mutation or alternate fixture selector remains unsupported
  for (const value of [[...args, '--prompt', 'anything'], [...args, '--receipt'], [...args, '--inspect-only', '--login'],
    [args[0], 'http://example.com', ...args.slice(2)], [...args.slice(0, 3), '/tmp/another/browser'], [args[0], 'http://127.0.0.1:65536', ...args.slice(2)]]) {
    assert.throws(() => parsePendingInterviewArgs(value));
  }
});

test('admission requires the exact first callback, native turn and immutable source proof', () => {
  assert.deepEqual(validatePendingInterviewAdmission(admission(), target, nonce), admission());
  // invalid scope, hashes, authority-bearing coordinates and extra input all fail closed
  for (const patch of [{ nonce: 'foreign' }, { baseUrl: 'http://127.0.0.1:10002' }, { agentId: 'foreign' }, { conversationId: 'foreign' },
    { originalQuestionId: 'foreign' }, { originalTurnId: 'foreign' }, { priorSettledId: `${originalTurnId}:settled` }, { originalField: field(1) },
    { promptSha256: '0'.repeat(64) }, { ownerDigest: '3'.repeat(64) }, { traceBytes: 0 }, { traceSha256: 'foreign' }, { supervisor: { pid: 40, birth: '1234', state: 'S' } },
    { controller: { pid: 40, birth: '1234' } }, { source: '/tmp/anything' }]) {
    assert.throws(() => validatePendingInterviewAdmission({ ...admission(), ...patch }, target, nonce));
  }
});

test('pending projection refuses changed questions, queue, owner or prior settlement', () => {
  assert.deepEqual(projectPendingInterview(target, dashboard(), emptyQueue, transcript, 0, admission()).question, { id: questionId, field: field() });
  assert.equal(projectPendingInterview(target, dashboard(1), emptyQueue, transcript, 1, admission()).question.id, nextQuestionId);
  // ordinary pending-state flags cannot substitute for the exact frozen callback and prior terminal
  const replacements = [{ ...admission(), originalQuestionId: nextQuestionId }, { ...admission(), originalField: { ...field(), question: 'Changed' } },
    { ...admission(), priorSettledId: `${originalTurnId}:settled` }];
  for (const receipt of replacements) assert.throws(() => projectPendingInterview(target, dashboard(), emptyQueue, transcript, 0, receipt));
  assert.throws(() => projectPendingInterview(target, dashboard(), { prompts: [{}] }, transcript, 0));
  const sibling = dashboard(); sibling.agents.push(sibling.agents[0]);
  assert.throws(() => projectPendingInterview(target, sibling, emptyQueue, transcript, 0));
  const reconnect = dashboard(); reconnect.agents[0].structured.nativeHolderReconnect = true;
  assert.throws(() => projectPendingInterview(target, reconnect, emptyQueue, transcript, 0));
  const duplicate = dashboard(1); duplicate.agents[0].structured.questions[0].id = questionId;
  assert.throws(() => projectPendingInterview(target, duplicate, emptyQueue, transcript, 1, admission()));
});

test('retained fence cannot replay prompt or default mode and accepts only two staged distinct answers', () => {
  const first = { id: questionId, field: field() }, second = { id: nextQuestionId, field: field(1) };
  const fence = workflowMutationFence(agentId, first);
  // no writes are authorized until the independently readmitted callback is armed
  assert.throws(() => fence.stageDefault());
  assert.throws(() => fence.stagePrompt());
  assert.throws(() => fence.stageRetained(second));
  assert.throws(() => fence.stageAnswer(first, 'Alpha'));
  fence.stageRetained(first);
  assert.throws(() => fence.stageRetained(first));
  assert.throws(() => fence.stageAnswer({ ...first, id: nextQuestionId }, 'Alpha'));
  assert.throws(() => fence.stageAnswer(first, ''));
  fence.stageAnswer(first, 'Beta');
  // only a same-session exact question request can cross the route boundary
  const permit = (path, body, token = csrf, search = '') => pendingInterviewMutationPolicy(target, fence, 'POST', path, body, search, csrf, token);
  const body = { questionId, answers: { marker: 'Beta' } };
  for (const [path, payload] of [[promptPath, { prompt: '/plan off' }], [promptPath, { prompt: workflowPrompt }],
    [`/api/agents/${agentId}/cancel`, {}], ['/api/auth/login', {}], ['/api/auth/take-control', {}], ['/api/agents/launch', {}],
    [questionPath, { ...body, answers: { marker: 'Alpha' } }], [questionPath, { ...body, questionId: nextQuestionId }], [questionPath, { ...body, extra: 'x' }]]) {
    assert.equal(permit(path, payload), 'deny');
  }
  assert.equal(permit(questionPath, body, 'changed-csrf'), 'deny');
  assert.equal(permit(questionPath, body, csrf, '?extra=1'), 'deny');
  assert.equal(permit(questionPath, body), 'question');
  assert.equal(permit(questionPath, body), 'deny');
  assert.throws(() => fence.stageAnswer({ ...second, id: questionId }, 'Exact'));
  fence.stageAnswer(second, 'Ignore case');
  assert.equal(permit(questionPath, { questionId: nextQuestionId, answers: { validation: 'Ignore case' } }), 'question');
  assert(fence.completed());
  assert.equal(permit(questionPath, { questionId: nextQuestionId, answers: { validation: 'Ignore case' } }), 'deny');
});

test('read-only inspection can issue dashboard tickets but no selected-agent mutation', () => {
  const decide = (path, body) => pendingInterviewMutationPolicy(target, undefined, 'POST', path, body, '', csrf, csrf);
  assert.equal(decide('/api/dashboard/ticket', {}), 'ticket');
  assert.equal(decide(questionPath, { questionId, answers: { marker: 'Alpha' } }), 'deny');
  assert.equal(decide(promptPath, { prompt: workflowPrompt }), 'deny');
  assert.equal(decide(`/api/agents/${agentId}/notifications/dismiss`, {}), 'housekeeping');
});

test('no absent, empty, unrelated or default answer qualifies for submission', () => {
  const pending = { questionId, fieldId: 'marker', choices: ['Alpha', 'Beta'] };
  const response = { type: 'explicit-operator-answer', questionId, fieldId: 'marker', answer: 'Alpha' };
  assert.equal(explicitPendingInterviewAnswer(response, pending), 'Alpha');
  // only explicit exact current answers count as authority
  for (const row of [undefined, null, {}, { ...response, answer: '' }, { ...response, questionId: nextQuestionId },
    { ...response, fieldId: 'validation' }, { ...response, type: 'default-answer' }, { ...response, default: true }]) assert.throws(() => explicitPendingInterviewAnswer(row, pending));
});

test('retained driver reaches the existing question without submitting another prompt', async () => {
  const first = { id: questionId, field: field() };
  const fence = workflowMutationFence(agentId, first);
  const calls = [];
  let parked = false;
  // these inert renderer methods can observe but cannot write a product request
  const form = { waitFor: async () => {}, count: async () => 1, getByText: () => ({ isVisible: async () => true }),
    getByRole: () => ({ isDisabled: async () => true, isChecked: async () => false }) };
  const page = { evaluate: async (_callback, params) => {
    calls.push(params);
    return { status: 200, text: JSON.stringify(dashboard()) };
  }, getByRole: () => form, goto: async url => { parked = url === 'about:blank'; }, url: () => parked ? 'about:blank' : target.baseUrl };
  // stop at the independently supervised pending callback before any response is possible
  await assert.rejects(qualifyProductDeepInterview({ page, baseUrl: target.baseUrl, csrfToken: csrf, agentId, threadId: conversationId,
    fence, retainedPending: { question: first }, verifyRetainedQuestion: async () => assert.fail('no answer'), askOperator: async () => assert.fail('no operator yet'),
    observePending: async pending => {
      assert(parked);
      assert.deepEqual(pending, { round: 1, questionId, field: field() });
      throw new WorkflowQualificationError('offline-supervisor-stop');
    },
  }), /offline-supervisor-stop/u);
  assert(calls.length >= 2 && calls.every(call => call.path === '/api/dashboard' && call.method === 'GET'));
  assert(!fence.completed());
});

test('pressure continuation is a distinct fixed admission and cannot adopt a changed first callback', () => {
  const args = ['--base-url', target.baseUrl, '--profile-path', '/tmp/s-000000000001/browser'];
  assert.equal(parsePendingInterviewArgs([...args, '--continue-pressure-round']).pressureRound, true);
  assert.equal(parsePendingInterviewArgs([...args, '--continue-pressure-round', '--inspect-only']).inspectOnly, true);
  assert.throws(() => parsePendingInterviewArgs([...args, '--inspect-only', '--continue-pressure-round']));
  assert.throws(() => parsePendingInterviewArgs([...args, '--continue-pressure-round', '--continue-pressure-round']));
  assert.throws(() => validatePendingInterviewAdmission(pressureAdmission(), target, nonce));
  assert.deepEqual(validatePressureInterviewAdmission(pressureAdmission(), admission(), target, nonce), pressureAdmission());
  // all prior witnesses and the exact new field must remain bound to the original turn
  for (const patch of [{ originalQuestionId: nextQuestionId }, { originalField: { ...field(), question: 'Changed' } },
    { pendingQuestionId: questionId }, { pendingField: field() }, { firstAnswerJournalSha256: '' },
    { priorAdmissionSha256: 'invalid' }, { priorClaimSha256: 'invalid' }, { priorEventsSha256: 'invalid' }, { extra: true }]) {
    assert.throws(() => validatePressureInterviewAdmission({ ...pressureAdmission(), ...patch }, admission(), target, nonce));
  }
  assert.equal(projectPendingInterview(target, dashboard(1), emptyQueue, transcript, 1, pressureAdmission()).question.id, nextQuestionId);
  assert.throws(() => projectPendingInterview(target, dashboard(), emptyQueue, transcript, 0, pressureAdmission()));
  assert.throws(() => projectPendingInterview(target, dashboard(1), emptyQueue, transcript, 1,
    { ...pressureAdmission(), pendingField: { ...field(1), question: 'Changed' } }));
});

test('pressure fence cannot replay the resolved first answer and admits exactly one explicit second answer', () => {
  const first = { id: questionId, field: field() }, second = { id: nextQuestionId, field: field(1) };
  assert.throws(() => workflowMutationFence(agentId, undefined, 1));
  assert.throws(() => workflowMutationFence(agentId, second, 2));
  const fence = workflowMutationFence(agentId, second, 1);
  assert.throws(() => fence.stageDefault());
  assert.throws(() => fence.stagePrompt());
  assert.throws(() => fence.stageRetained(first));
  fence.stageRetained(second);
  assert.throws(() => fence.stageAnswer(first, 'Alpha'));
  assert.throws(() => fence.stageAnswer({ ...second, id: questionId }, 'Exact'));
  assert.throws(() => fence.stageAnswer(second, ''));
  fence.stageAnswer(second, 'Ignore case');
  const permit = (path, body) => pendingInterviewMutationPolicy(target, fence, 'POST', path, body, '', csrf, csrf);
  assert.equal(permit(promptPath, { prompt: workflowPrompt }), 'deny');
  assert.equal(permit(questionPath, { questionId, answers: { marker: 'Alpha' } }), 'deny');
  const response = { questionId: nextQuestionId, answers: { validation: 'Ignore case' } };
  assert.equal(permit(questionPath, response), 'question');
  assert(fence.completed());
  assert.equal(permit(questionPath, response), 'deny');
});

test('pressure driver observes actual round two with no first-round or prompt operation', async () => {
  const second = { id: nextQuestionId, field: field(1) };
  const fence = workflowMutationFence(agentId, second, 1);
  const calls = [];
  let parked = false;
  // only inert reads of the second question are available to this offline renderer
  const form = { waitFor: async () => {}, count: async () => 1, getByText: () => ({ isVisible: async () => true }),
    getByRole: () => ({ isDisabled: async () => true, isChecked: async () => false }) };
  const page = { evaluate: async (_callback, params) => {
    calls.push(params);
    return { status: 200, text: JSON.stringify(dashboard(1)) };
  }, getByRole: () => form, goto: async url => { parked = url === 'about:blank'; }, url: () => parked ? 'about:blank' : target.baseUrl };
  // the current browser cannot manufacture a receipt for the already resolved first round
  await assert.rejects(qualifyProductDeepInterview({ page, baseUrl: target.baseUrl, csrfToken: csrf, agentId, threadId: conversationId,
    fence, retainedPending: { question: second, startIndex: 1, priorQuestionId: questionId },
    verifyRetainedQuestion: async () => assert.fail('no answer'), askOperator: async () => assert.fail('no operator yet'),
    observePending: async pending => {
      assert(parked);
      assert.deepEqual(pending, { round: 2, questionId: nextQuestionId, field: field(1) });
      throw new WorkflowQualificationError('offline-supervisor-stop');
    },
  }), /offline-supervisor-stop/u);
  assert(calls.length >= 2 && calls.every(call => call.path === '/api/dashboard' && call.method === 'GET'));
  assert(!fence.completed());
});

test('settled inspection is an isolated read-only selector, never a pressure answer mode', () => {
  const args = ['--base-url', target.baseUrl, '--profile-path', '/tmp/s-000000000001/browser'];
  assert.deepEqual(parsePendingInterviewArgs([...args, '--inspect-settled-only']), {
    baseUrl: target.baseUrl, profilePath: args[3], inspectOnly: true, inspectSettledOnly: true,
  });
  // no combinations can turn the completed inspection into a question driver
  for (const flags of [['--continue-pressure-round', '--inspect-settled-only'], ['--inspect-settled-only', '--inspect-only'], ['--inspect-settled-only', '--answer']]) {
    assert.throws(() => parsePendingInterviewArgs([...args, ...flags]));
  }
});

// project a harmless native dashboard without any pending callback
function finishedDashboard() {
  const value = dashboard(1);
  value.agents[0].attention = 'finished';
  delete value.agents[0].structured.questions;
  return value;
}

test('terminal sampling waits for the exact original successful settlement, not a dashboard flag', async () => {
  const expected = { ...transcript, items: [...transcript.items, { kind: 'settled', id: `${originalTurnId}:settled`, outcome: 'done' }] };
  const finalQuestion = { id: nextQuestionId, field: field(1) };
  const finished = finishedDashboard();
  // separate reads may see a prior transcript terminal or a still-retiring question
  assert.equal(projectSettledInterview(target, finished, finished, emptyQueue, transcript, pressureAdmission(), finalQuestion), undefined);
  assert.equal(projectSettledInterview(target, dashboard(1), finished, emptyQueue, expected, pressureAdmission(), finalQuestion), undefined);
  const terminal = projectSettledInterview(target, finished, finished, emptyQueue, expected, pressureAdmission(), finalQuestion);
  assert(terminal.settled && terminal.latestSettledId === `${originalTurnId}:settled`);
  // only incomplete trusted samples may be retried, not assertion failures
  let reads = 0, pauses = 0;
  assert.deepEqual(await waitForSettledInterview(async () => ++reads === 1 ? undefined : terminal, async () => { pauses++; }), terminal);
  assert.equal(reads, 2);
  assert.equal(pauses, 1);
  await assert.rejects(waitForSettledInterview(async () => { throw new Error('foreign owner'); }, async () => assert.fail('must not retry')), /foreign owner/u);
  assert.throws(() => projectSettledInterview(target, dashboard(), finished, emptyQueue, expected, pressureAdmission(), finalQuestion));
  assert.throws(() => projectSettledInterview(target, finished, finished, { prompts: [{}] }, expected, pressureAdmission(), finalQuestion));
  const foreign = { items: [{ kind: 'settled', id: `${conversationId}:settled`, outcome: 'done' }] };
  assert.throws(() => projectSettledInterview(target, finished, finished, emptyQueue, foreign, pressureAdmission(), finalQuestion));
  const interrupted = { items: [{ kind: 'settled', id: `${originalTurnId}:settled`, outcome: 'cancelled' }] };
  assert.throws(() => projectSettledInterview(target, finished, finished, emptyQueue, interrupted, pressureAdmission(), finalQuestion));
});

test('user-history identity uses the actual product message projection', () => {
  const items = [{ kind: 'message', role: 'user', id: 'original-authored-user' },
    { kind: 'message', role: 'assistant', id: 'assistant' }, { kind: 'tool', id: 'question-tool-output' },
    { kind: 'settled', id: `${originalTurnId}:settled`, outcome: 'done' }];
  assert.deepEqual(workflowUserIds({ items, earlier: 0 }), ['original-authored-user']);
  assert.notDeepEqual(workflowUserIds({ items: [...items, { kind: 'message', role: 'user', id: 'replayed-prompt' }], earlier: 0 }), ['original-authored-user']);
  assert.throws(() => workflowUserIds({ items, earlier: 1 }));
});

// use an inert renderer to prove accepted evidence is retained even when the next read fails
function acceptedPressureFixture(status) {
  const second = { id: nextQuestionId, field: field(1) };
  const fence = workflowMutationFence(agentId, second, 1);
  let currentUrl = target.baseUrl, checked = false, submitted = false, response;
  const listeners = new Map();
  const receipts = [], operations = [];
  const submit = { isDisabled: async () => !checked, isEnabled: async () => checked,
    async click() {
      assert(fence.permit({ method: 'POST', path: questionPath, body: { questionId: nextQuestionId, answers: { validation: 'Exact' } } }));
      submitted = true;
      operations.push('submit');
      response({ status: () => status });
    } };
  const form = { waitFor: async () => {}, count: async () => 1, getByText: () => ({ isVisible: async () => true }),
    getByRole: role => role === 'button' ? submit : { isChecked: async () => checked, check: async () => { checked = true; } } };
  const page = { evaluate: async (_callback, params) => {
    assert.equal(params.method, 'GET');
    if (submitted) { operations.push('terminal-read'); throw new Error('offline read failure'); }
    return { status: 200, text: JSON.stringify(dashboard(1)) };
  }, url: () => currentUrl,
  async goto(url) {
    currentUrl = url;
    // the independent panel navigation proof receives an actual mocked transcript-read response
    if (url !== 'about:blank') listeners.get('response')?.({ url: () => `${target.baseUrl}/api/agents/${agentId}/transcript?limit=200`,
      request: () => ({ method: () => 'GET' }), status: () => 200 });
  }, on: (name, fn) => listeners.set(name, fn), off: name => listeners.delete(name),
  locator: () => ({ waitFor: async () => {}, count: async () => 1 }), getByRole: () => form,
  waitForResponse: () => new Promise(resolve => { response = resolve; }) };
  const run = () => qualifyProductDeepInterview({ page, baseUrl: target.baseUrl, csrfToken: csrf, agentId, threadId: conversationId,
    fence, retainedPending: { question: second, startIndex: 1, priorQuestionId: questionId },
    observePending: async pending => assert.equal(pending.round, 2), askOperator: async () => 'Exact', verifyRetainedQuestion: async () => {},
    async observeAccepted(value) { receipts.push(value); operations.push('accepted-witness'); },
  });
  return { run, receipts, operations };
}

test('the actual HTTP204 receipt precedes later failing settlement reads; nonaccepted responses create no receipt', async () => {
  const success = acceptedPressureFixture(204);
  await assert.rejects(success.run(), /workflow-turn-settle/u);
  assert.deepEqual(success.operations, ['submit', 'accepted-witness', 'terminal-read']);
  assert.deepEqual(success.receipts, [{ round: 2, httpStatus: 204, receipt: { questionId: nextQuestionId, field: field(1), answer: 'Exact',
    renderedQuestion: true, noDefaultChoice: true, explicitUiAnswer: true, answerSha256: createHash('sha256').update('Exact').digest('hex') } }]);
  const refused = acceptedPressureFixture(503);
  await assert.rejects(refused.run(), /workflow-question-submit/u);
  assert.deepEqual(refused.operations, ['submit']);
  assert.deepEqual(refused.receipts, []);
});
