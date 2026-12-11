// qualify a real bounded OMX interview on the already authenticated selected holder
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parkProductBrowser, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';

export const workflowPrompt = "$deep-interview --quick Clarify a disposable qualification-marker-native-runtime text task, requirements only. The intended future deliverable is a private workspace file qualification.txt containing the operator-selected Alpha or Beta label and a newline. No implementation, other external effects, network requests, public documentation, or downstream planning now. All other scope and constraints are fixed. Ask the operator the marker choice using one native structured question: id 'marker', header 'Workflow marker', choices 'Alpha' and 'Beta'. Pressure-test that choice in a second genuine interview round: should differently cased content fail validation or count as equivalent? Ask one native structured question: id 'validation', header 'Marker validation', choices 'Exact' and 'Ignore case'. Do not infer answers, abbreviate the genuine interview steps, fabricate state, or begin execution. Use qualification-marker-native-runtime as the artifact slug; finish the real interview specification and artifacts only when the skill readiness gates pass.";
const rounds = Object.freeze([
  Object.freeze({ id: 'marker', header: 'Workflow marker', labels: Object.freeze(['Alpha', 'Beta']) }),
  Object.freeze({ id: 'validation', header: 'Marker validation', labels: Object.freeze(['Exact', 'Ignore case']) }),
]);
const agentIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const safeText = (value, maximum) => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maximum && !/[\u0000-\u001f\u007f]/u.test(value);

export class WorkflowQualificationError extends Error {
  // disclose only the fixed qualification boundary
  constructor(gate, status) {
    super(gate);
    this.gate = gate;
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.httpStatus = status;
  }
}

// refuse malformed or unexpected native evidence without leaking it
function requireWorkflow(condition, gate, status) {
  if (!condition) throw new WorkflowQualificationError(gate, status);
}

// hash only exact private values that the independent supervisor can cross-check
function sha(value) { return createHash('sha256').update(value).digest('hex'); }

// constrain the only two operator decisions to the real visible native fields
export function exactWorkflowQuestion(agent, index) {
  const questions = agent.structured?.questions;
  if (questions === undefined || Array.isArray(questions) && questions.length === 0) return undefined;
  requireWorkflow(Array.isArray(questions) && questions.length === 1, 'workflow-question-count');
  const [question] = questions;
  requireWorkflow(index < rounds.length, 'workflow-extra-round');
  const expected = rounds[index];
  requireWorkflow(question.source === 'structured' && question.permission === undefined && question.expiresAt === undefined, 'workflow-question-source');
  requireWorkflow(safeText(question.id, 4096) && Array.isArray(question.nativeFields) && question.nativeFields.length === 1, 'workflow-question-identity');
  const [field] = question.nativeFields;
  requireWorkflow(field.id === expected.id && field.header === expected.header && field.isSecret === false && typeof field.isOther === 'boolean' && safeText(field.question, 512), 'workflow-question-field');
  requireWorkflow(Array.isArray(field.options) && field.options.length === 2 && field.options.every(option => expected.labels.includes(option.label) && typeof option.description === 'string' && Buffer.byteLength(option.description) <= 4096) && new Set(field.options.map(option => option.label)).size === 2, 'workflow-question-options');
  return { id: question.id, field };
}

// fence exactly one default-mode choice, one skill activation, and two explicitly staged answers
export function workflowMutationFence(agentId, retainedQuestion, retainedStartIndex = 0) {
  assert(agentIdPattern.test(agentId));
  // a retained callback is not authority to replay the initial prompt or mode command
  const retained = retainedQuestion !== undefined;
  // only an independently readmitted second callback may skip the resolved first round
  assert(retainedStartIndex === 0 || retained && retainedStartIndex === 1);
  let phase = retained ? 'retained-closed' : 'closed';
  let round = retainedStartIndex;
  let expected;
  let previousQuestionId;
  return {
    stageDefault() { assert.equal(phase, 'closed'); phase = 'default'; },
    stagePrompt() { assert.equal(phase, 'default-sent'); phase = 'prompt'; },
    // arm only the original readmitted native callback
    stageRetained(question) {
      assert.equal(phase, 'retained-closed');
      assert.deepEqual(question, retainedQuestion);
      phase = 'answer-wait';
    },
    stageAnswer(question, choice) {
      assert.equal(phase, 'answer-wait');
      assert(round < rounds.length && question.field.id === rounds[round].id && rounds[round].labels.includes(choice));
      assert(safeText(question.id, 4096) && question.id !== previousQuestionId);
      // the first answer of this browser must still identify the frozen callback
      if (retained && round === retainedStartIndex) assert.deepEqual(question, retainedQuestion);
      expected = { questionId: question.id, answers: { [question.field.id]: choice } };
      phase = 'answer';
    },
    permit({ method, path, body }) {
      if (method !== 'POST' || body === null || typeof body !== 'object' || Array.isArray(body)) return false;
      if (!retained && path === `/api/agents/${agentId}/prompt` && Object.keys(body).join(',') === 'prompt') {
        if (phase === 'default' && body.prompt === '/plan off') { phase = 'default-sent'; return true; }
        if (phase === 'prompt' && body.prompt === workflowPrompt) { phase = 'answer-wait'; return true; }
      }
      if (path === `/api/agents/${agentId}/question` && phase === 'answer' && Object.keys(body).sort().join(',') === 'answers,questionId' && body.questionId === expected.questionId && body.answers !== null && typeof body.answers === 'object' && !Array.isArray(body.answers) && Object.keys(body.answers).join(',') === rounds[round].id && body.answers[rounds[round].id] === expected.answers[rounds[round].id]) {
        previousQuestionId = expected.questionId;
        round++;
        expected = undefined;
        phase = round === rounds.length ? 'complete' : 'answer-wait';
        return true;
      }
      return false;
    },
    completed() { return phase === 'complete'; },
  };
}

// read bounded product output only from the current linked private browser
async function request(page, csrfToken, path, method = 'GET', body) {
  const result = await page.evaluate(async ({ csrfToken, path, method, body }) => {
    const response = await fetch(path, { method, credentials: 'same-origin', signal: AbortSignal.timeout(30_000), headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-csrf-token': csrfToken }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  }, { csrfToken, path, method, body });
  requireWorkflow(Buffer.byteLength(result.text) <= 4 * 1024 * 1024, 'workflow-response-size');
  return result;
}

// bind the native question to the one proved product selection
async function readAgent(page, csrfToken, agentId, threadId) {
  const response = await request(page, csrfToken, '/api/dashboard');
  requireWorkflow(response.status === 200, 'workflow-dashboard', response.status);
  const dashboard = JSON.parse(response.text);
  requireWorkflow(dashboard.tmuxOutage === undefined && Array.isArray(dashboard.agents) && dashboard.agents.length === 1, 'workflow-dashboard');
  const [agent] = dashboard.agents;
  requireWorkflow(agent.id === agentId && agent.conversationId === threadId && agent.kind === 'omx' && agent.transport === 'structured' && agent.structured?.lifecycle === 'live' && agent.manualInputOnly !== true, 'workflow-agent-binding');
  return agent;
}

// bound machine readiness only; real operator response uses an unbounded separate callback
async function waitFor(page, read, predicate, gate) {
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await page.waitForTimeout(250);
  }
  throw new WorkflowQualificationError(gate);
}

// escape only the fixed approved label in its rendered radio locator
function labelPattern(label) { return new RegExp(`^${label}\\b`, 'u'); }

// validate the field is visible and neither choice has been manufactured
export async function verifyUnansweredForm(form, question) {
  await form.waitFor({ state: 'visible', timeout: 30_000 });
  requireWorkflow(await form.count() === 1, 'workflow-question-visible');
  const submit = form.getByRole('button', { name: 'Submit answer', exact: true });
  requireWorkflow(await submit.isDisabled(), 'workflow-question-default');
  // require the actual field text and header in the rendered region
  requireWorkflow(await form.getByText(question.field.header, { exact: true }).isVisible()
    && await form.getByText(question.field.question, { exact: true }).isVisible(), 'workflow-question-content');
  for (const option of question.field.options) requireWorkflow(!await form.getByRole('radio', { name: labelPattern(option.label) }).isChecked(), 'workflow-question-default');
  return submit;
}

// run the actual workflow while its model, hook and durable-state evidence is privately supervised
export async function qualifyProductDeepInterview({ page, baseUrl, csrfToken, agentId, threadId, fence, askOperator, observePending, observeAccepted, retainedPending, verifyRetainedQuestion }) {
  let phase = 'workflow-initial';
  try {
    assert(agentIdPattern.test(agentId));
    const read = () => readAgent(page, csrfToken, agentId, threadId);
    const initial = await read();
    const startIndex = retainedPending?.startIndex ?? 0;
    assert(startIndex === 0 || retainedPending !== undefined && startIndex === 1);
    // retained admission must not submit anything before the original native question
    if (retainedPending !== undefined) {
      requireWorkflow(initial.attention === 'question' && typeof verifyRetainedQuestion === 'function', phase);
      assert.deepEqual(exactWorkflowQuestion(initial, startIndex), retainedPending.question);
      // the pressure continuation is a distinct callback after the proved resolved first question
      if (startIndex === 1) assert(safeText(retainedPending.priorQuestionId, 4096) && retainedPending.priorQuestionId !== retainedPending.question.id);
      fence.stageRetained(retainedPending.question);
    } else {
      requireWorkflow(initial.attention === 'finished' && initial.structured.nativeCapabilities?.turnStartCollaborationMode === true && exactWorkflowQuestion(initial, 0) === undefined, phase);
      // write the fixed default-mode command to avoid Plan-mode restrictions on genuine skill artifact writes
      phase = 'workflow-default-mode';
      fence.stageDefault();
      const defaults = await request(page, csrfToken, `/api/agents/${agentId}/prompt`, 'POST', { prompt: '/plan off' });
      requireWorkflow(defaults.status === 204, phase, defaults.status);
      phase = 'workflow-prompt';
      fence.stagePrompt();
      const prompt = await request(page, csrfToken, `/api/agents/${agentId}/prompt`, 'POST', { prompt: workflowPrompt });
      requireWorkflow(prompt.status === 204, phase, prompt.status);
    }
    const receipts = [];
    // require the actual pressure-pass question rather than silently scoring a single answer as sufficient
    for (let index = startIndex; index < rounds.length; index++) {
      phase = 'workflow-question-observe';
      const previous = receipts.at(-1)?.questionId ?? retainedPending?.priorQuestionId;
      const pending = await waitFor(page, read, agent => {
        if (Array.isArray(agent.structured.questions) && agent.structured.questions.length === 1 && agent.structured.questions[0].id === previous) return false;
        return exactWorkflowQuestion(agent, index) !== undefined;
      }, phase);
      const question = exactWorkflowQuestion(pending, index);
      assert(question !== undefined);
      // ensure the admitted callback has not disappeared or been replaced
      if (retainedPending !== undefined && index === startIndex) assert.deepEqual(question, retainedPending.question);
      const form = page.getByRole('region', { name: 'Agent question' });
      phase = 'workflow-question-visible';
      try { await verifyUnansweredForm(form, question); }
      catch {
        // a stale UI may reconnect only to the same exact question
        await verifyProductAgentPanel({ page, baseUrl, csrfToken, agentId, threadId });
        assert.deepEqual(exactWorkflowQuestion(await read(), index), question);
        await verifyUnansweredForm(form, question);
      }
      phase = 'workflow-park';
      await parkProductBrowser(page);
      // the supervisor must observe genuine stock activation and persisted state before seeking the decision
      requireWorkflow(typeof observePending === 'function', 'workflow-pending-observer');
      await observePending({ round: index + 1, questionId: question.id, field: question.field });
      phase = 'workflow-operator';
      const operator = await askOperator({ round: index + 1, questionId: question.id, fieldId: question.field.id, header: question.field.header, question: question.field.question, choices: question.field.options.map(option => option.label) });
      requireWorkflow(rounds[index].labels.includes(operator), phase);
      phase = 'workflow-question-restore';
      await verifyProductAgentPanel({ page, baseUrl, csrfToken, agentId, threadId });
      assert.deepEqual(exactWorkflowQuestion(await read(), index), question);
      const submit = await verifyUnansweredForm(form, question);
      phase = 'workflow-question-submit';
      // recheck the signed device, queue and exact callback immediately before arming a retained write
      if (retainedPending !== undefined) await verifyRetainedQuestion(question, index);
      fence.stageAnswer(question, operator);
      await form.getByRole('radio', { name: labelPattern(operator) }).check();
      requireWorkflow(await submit.isEnabled(), phase);
      const accepted = page.waitForResponse(value => value.request().method() === 'POST' && value.url() === `${baseUrl}/api/agents/${agentId}/question`);
      await submit.click();
      const status = (await accepted).status();
      requireWorkflow(status === 204, phase, status);
      const receipt = { questionId: question.id, field: question.field, answer: operator, renderedQuestion: true, noDefaultChoice: true, explicitUiAnswer: true, answerSha256: sha(operator) };
      receipts.push(receipt);
      // preserve the actual accepted response before any later read or workflow verification can fail
      phase = 'workflow-answer-accepted';
      if (observeAccepted !== undefined) await observeAccepted({ round: index + 1, receipt, httpStatus: status });
    }
    phase = 'workflow-turn-settle';
    await waitFor(page, read, agent => {
      const current = agent.structured.questions;
      // allow the just-submitted question to disappear, never answer a third unreviewed round
      if (Array.isArray(current) && current.length === 1 && current[0].id === receipts.at(-1).questionId) return false;
      return agent.attention === 'finished' && exactWorkflowQuestion(agent, rounds.length) === undefined;
    }, phase);
    requireWorkflow(fence.completed(), 'workflow-fence');
    // the private supervisor will independently verify all durable artifacts and actual native lifecycle
    return { promptSha256: sha(workflowPrompt), rounds: receipts, renderedAgentPanel: true, browserParkedAndRestored: true };
  } catch (error) {
    if (error instanceof WorkflowQualificationError) throw error;
    throw new WorkflowQualificationError(phase);
  }
}
