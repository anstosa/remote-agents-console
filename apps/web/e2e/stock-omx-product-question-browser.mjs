// qualify one real native question through the rendered private RAC product
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const questionPrompt = "Use the native request_user_input tool exactly once. Ask which harmless qualification label the operator wants recorded, with header 'Qualification', id 'label', and choices 'Alpha' and 'Beta'. Do not choose or infer an answer. After the operator answers, reply with only the chosen label.";
const agentIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const labels = new Set(['Alpha', 'Beta']);

// report only fixed qualification stages, never model text or native payloads
export class QuestionQualificationError extends Error {
  constructor(gate, status) {
    super(gate);
    this.gate = gate;
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.httpStatus = status;
  }
}

// enforce an exact machine contract with a content-free refusal
function requireQuestion(condition, gate, status) {
  if (!condition) throw new QuestionQualificationError(gate, status);
}

// hash exact protocol selections without retaining raw private events
function sha(value) { return createHash('sha256').update(value).digest('hex'); }

// decode one bounded same-origin product response
async function request(page, csrf, path, method = 'GET', body) {
  const result = await page.evaluate(async ({ csrf, path, method, body }) => {
    const response = await fetch(path, { method, credentials: 'same-origin', signal: AbortSignal.timeout(30_000), headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-csrf-token': csrf }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  }, { csrf, path, method, body });
  assert(Buffer.byteLength(result.text) <= 4 * 1024 * 1024);
  return result;
}

// project only the exact first native field and its actual available choices
function exactQuestion(agent) {
  const questions = agent.structured?.questions;
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  requireQuestion(questions.length === 1, 'question-count');
  const [question] = questions;
  requireQuestion(question.permission === undefined && question.expiresAt === undefined && question.source === 'structured', 'question-source');
  requireQuestion(typeof question.id === 'string' && question.id.length > 0 && question.id.length <= 4096, 'question-identity');
  requireQuestion(Array.isArray(question.nativeFields) && question.nativeFields.length === 1, 'question-fields');
  const [field] = question.nativeFields;
  requireQuestion(field.id === 'label' && field.header === 'Qualification', 'question-field-identity');
  requireQuestion(field.isSecret === false && typeof field.question === 'string' && field.question.length > 0 && field.question.length <= 512, 'question-field-shape');
  requireQuestion(Array.isArray(field.options) && field.options.length === 2 && field.options.every(option => labels.has(option.label)) && new Set(field.options.map(option => option.label)).size === 2, 'question-choices');
  return { id: question.id, field };
}

// read only the selected live agent, never discover an unrelated product target
async function selectedAgent(page, csrf, agentId, threadId) {
  const result = await request(page, csrf, '/api/dashboard');
  assert.equal(result.status, 200);
  const dashboard = JSON.parse(result.text);
  // degraded tmux snapshots are deliberately display-only and cannot mount a normal agent panel
  requireQuestion(dashboard.tmuxOutage === undefined, 'question-dashboard-outage');
  assert(Array.isArray(dashboard.agents) && dashboard.agents.length === 1);
  const [agent] = dashboard.agents;
  assert.equal(agent.id, agentId);
  assert.equal(agent.conversationId, threadId);
  assert.equal(agent.kind, 'omx');
  assert.equal(agent.transport, 'structured');
  assert.equal(agent.structured?.lifecycle, 'live');
  requireQuestion(agent.manualInputOnly !== true, 'question-manual-input');
  return agent;
}

// bound machine readiness only; once a question exists, no human response deadline applies
async function waitFor(page, read, predicate, stage) {
  const until = Date.now() + 180_000;
  while (Date.now() < until) {
    const value = await read();
    if (predicate(value)) return value;
    await page.waitForTimeout(250);
  }
  throw new QuestionQualificationError(stage);
}

// allow only fixed question-qualification mutations after the independently opened model gate
export function questionMutationFence(agentId) {
  assert(agentIdPattern.test(agentId));
  let phase = 'closed';
  let expectedQuestion;
  let explicitAnswer;
  return {
    stagePlan() { assert.equal(phase, 'closed'); phase = 'plan'; },
    stagePrompt() { assert.equal(phase, 'plan-sent'); phase = 'prompt'; },
    stageAnswer(question, answer) { assert.equal(phase, 'prompt-sent'); assert(labels.has(answer)); expectedQuestion = question; explicitAnswer = answer; phase = 'answer'; },
    permit({ method, path, body }) {
      if (method !== 'POST' || body === null || typeof body !== 'object' || Array.isArray(body)) return false;
      if (path === `/api/agents/${agentId}/prompt` && Object.keys(body).join(',') === 'prompt') {
        if (phase === 'plan' && body.prompt === '/plan on') { phase = 'plan-sent'; return true; }
        if (phase === 'prompt' && body.prompt === questionPrompt) { phase = 'prompt-sent'; return true; }
      }
      if (path === `/api/agents/${agentId}/question` && phase === 'answer' && body.questionId === expectedQuestion && Object.keys(body).sort().join(',') === 'answers,questionId' && body.answers !== null && typeof body.answers === 'object' && Object.keys(body.answers).join(',') === 'label' && body.answers.label === explicitAnswer) {
        phase = 'answer-sent'; return true;
      }
      return false;
    },
    completed() { return phase === 'answer-sent'; },
  };
}

// re-open only the proved agent route and observe its rendered transcript read
async function openAgentPanel(page, agentUrl, agentId, retry = false) {
  let transcriptRead = false;
  let dashboardRead = false;
  let dashboardStatus;
  let dashboardSelected = false;
  let javascriptFailure = false;
  let phase = 'question-agent-navigation';
  // a UI-originated successful transcript request binds the visible panel to the exact agent
  const observedResponse = response => {
    const url = new URL(response.url());
    if (url.origin === new URL(agentUrl).origin && url.pathname === `/api/agents/${agentId}/transcript` && response.request().method() === 'GET' && response.status() === 200) transcriptRead = true;
    // retain only status and the selected agent's presence, never dashboard content
    if (url.origin === new URL(agentUrl).origin && url.pathname === '/api/dashboard' && response.request().method() === 'GET') {
      dashboardRead = true;
      dashboardStatus = response.status();
      if (dashboardStatus === 200) void response.json().then(value => {
        dashboardSelected = Array.isArray(value.agents) && value.agents.some(agent => agent.id === agentId);
      }).catch(() => undefined);
    }
  };
  // page exceptions can contain private data; retain only their presence
  const observedPageError = () => { javascriptFailure = true; };
  page.on('response', observedResponse);
  page.on('pageerror', observedPageError);
  try {
    await page.goto(agentUrl, { waitUntil: 'domcontentloaded' });
    if (retry) await page.reload({ waitUntil: 'domcontentloaded' });
    // the application may publish its canonical workspace hash after resolving the agent link
    phase = 'question-agent-origin';
    requireQuestion(new URL(page.url()).origin === new URL(agentUrl).origin, phase);
    phase = 'question-agent-panel';
    const panel = page.locator('.agent-panel:visible');
    await panel.waitFor({ state: 'visible', timeout: 15_000 });
    requireQuestion(await panel.count() === 1, phase);
    phase = 'question-panel-transcript';
    const deadline = Date.now() + 15_000;
    // wait only for machine rendering, never for an operator's answer
    while (!transcriptRead && Date.now() < deadline) await page.waitForTimeout(100);
    requireQuestion(transcriptRead, phase);
  } catch (error) {
    if (error instanceof QuestionQualificationError) throw error;
    // disambiguate the real rendered-panel failure without logging DOM text or private errors
    if (phase === 'question-agent-panel') {
      const count = await page.locator('.agent-panel').count().catch(() => -1);
      const visibleCount = await page.locator('.agent-panel:visible').count().catch(() => -1);
      if (visibleCount > 1) throw new QuestionQualificationError('question-panel-multiple');
      if (count > 0 && visibleCount === 0) throw new QuestionQualificationError('question-panel-hidden');
      if (javascriptFailure) throw new QuestionQualificationError('question-panel-javascript');
      if (!dashboardRead) throw new QuestionQualificationError('question-panel-dashboard-missing');
      if (dashboardStatus !== 200) throw new QuestionQualificationError('question-panel-dashboard-http', dashboardStatus);
      if (!dashboardSelected) throw new QuestionQualificationError('question-panel-dashboard-agent-missing');
      throw new QuestionQualificationError('question-panel-agent-not-rendered');
    }
    throw new QuestionQualificationError(phase);
  } finally {
    page.off('response', observedResponse);
    page.off('pageerror', observedPageError);
  }
}

// qualify rendered navigation before any device login or ordinary turn is possible
export async function verifyProductAgentPanel({ page, baseUrl, csrfToken, agentId, threadId }) {
  // a parked browser has no running RAC UI or product background requests
  if (page.url() !== 'about:blank') {
    requireQuestion(new URL(page.url()).origin === new URL(baseUrl).origin, 'question-agent-origin');
    await selectedAgent(page, csrfToken, agentId, threadId);
  }
  const agentUrl = `${baseUrl}/#agent=${encodeURIComponent(agentId)}`;
  try { await openAgentPanel(page, agentUrl, agentId); }
  catch { await openAgentPanel(page, agentUrl, agentId, true); }
  await selectedAgent(page, csrfToken, agentId, threadId);
  return { renderedAgentPanel: true };
}

// release the renderer's live dashboard surfaces during an unbounded human wait
export async function parkProductBrowser(page) {
  try {
    await page.goto('about:blank', { waitUntil: 'domcontentloaded' });
    requireQuestion(page.url() === 'about:blank', 'question-browser-park');
  } catch (error) {
    if (error instanceof QuestionQualificationError) throw error;
    throw new QuestionQualificationError('question-browser-park');
  }
}

// run one real model question only after the caller has independently verified the stopped owner
export async function qualifyProductQuestion({ page, baseUrl, csrfToken, agentId, threadId, fence, askOperator, panelReady = false }) {
  let phase = 'question-plan-capability';
  try {
    assert(agentIdPattern.test(agentId));
    const read = () => selectedAgent(page, csrfToken, agentId, threadId);
    // optional native collaboration discovery can finish just after owner admission
    const initial = await waitFor(page, read, value => value.structured.nativeCapabilities?.turnStartCollaborationMode === true, 'question-plan-capability');
    assert.equal(initial.attention, 'finished');
    assert.equal(initial.structured.nativeCapabilities?.turnStartCollaborationMode, true);
    // select the real rendered agent workspace before sending the fixed native Plan command
    phase = 'question-agent-navigation';
    const agentUrl = `${baseUrl}/#agent=${encodeURIComponent(agentId)}`;
    // verify the actual panel before sending the single real prompt
    if (!panelReady) await verifyProductAgentPanel({ page, baseUrl, csrfToken, agentId, threadId });
    phase = 'question-plan-command';
    fence.stagePlan();
    const plan = await request(page, csrfToken, `/api/agents/${agentId}/prompt`, 'POST', { prompt: '/plan on' });
    requireQuestion(plan.status === 204, phase, plan.status);
    phase = 'question-prompt';
    fence.stagePrompt();
    const prompt = await request(page, csrfToken, `/api/agents/${agentId}/prompt`, 'POST', { prompt: questionPrompt });
    requireQuestion(prompt.status === 204, phase, prompt.status);
    phase = 'question-observe';
    const selected = await waitFor(page, read, value => exactQuestion(value) !== undefined, phase);
    const question = exactQuestion(selected);
    assert(question !== undefined);
    phase = 'question-form-visible';
    const form = page.getByRole('region', { name: 'Agent question' });
    // a stale dashboard view may be safely reloaded, but never submit another prompt
    try { await form.waitFor({ state: 'visible', timeout: 15_000 }); }
    catch {
      requireQuestion(JSON.stringify(exactQuestion(await read())) === JSON.stringify(question), 'question-retained-after-refresh');
      await openAgentPanel(page, agentUrl, agentId, true);
      await form.waitFor({ state: 'visible', timeout: 30_000 });
      requireQuestion(JSON.stringify(exactQuestion(await read())) === JSON.stringify(question), 'question-retained-after-refresh');
    }
    phase = 'question-submit-disabled';
    const submit = form.getByRole('button', { name: 'Submit answer', exact: true });
    assert(await submit.isDisabled());
    // prove that neither native option is selected before the actual operator answers
    phase = 'question-radio-unselected';
    for (const label of labels) assert.equal(await form.getByRole('radio', { name: new RegExp(`^${label}\\b`, 'u') }).isChecked(), false);
    // the exact native question remains pending while the private browser is quiescent
    await parkProductBrowser(page);
    phase = 'question-operator-answer';
    const answer = await askOperator({ questionId: question.id, fieldId: question.field.id, header: question.field.header, question: question.field.question, choices: question.field.options.map(option => option.label) });
    assert(labels.has(answer));
    // reopen the same actual agent and prove the same question before writing the explicit answer
    phase = 'question-resume-panel';
    await verifyProductAgentPanel({ page, baseUrl, csrfToken, agentId, threadId });
    const retained = exactQuestion(await read());
    assert.deepEqual(retained, question);
    await form.waitFor({ state: 'visible', timeout: 30_000 });
    assert(await submit.isDisabled());
    // restored form must not preselect either choice before the explicit answer
    for (const label of labels) assert.equal(await form.getByRole('radio', { name: new RegExp(`^${label}\\b`, 'u') }).isChecked(), false);
    phase = 'question-ui-answer';
    fence.stageAnswer(question.id, answer);
    await form.getByRole('radio', { name: new RegExp(`^${answer}\\b`, 'u') }).check();
    assert(await submit.isEnabled());
    const accepted = page.waitForResponse(value => value.request().method() === 'POST' && value.url() === `${baseUrl}/api/agents/${agentId}/question`);
    await submit.click();
    const answerStatus = (await accepted).status();
    requireQuestion(answerStatus === 204, phase, answerStatus);
    assert(fence.completed());
    phase = 'question-turn-settle';
    await waitFor(page, read, value => value.attention === 'finished' && exactQuestion(value) === undefined, phase);
    phase = 'question-transcript';
    const transcript = await request(page, csrfToken, `/api/agents/${agentId}/transcript?limit=200`);
    assert.equal(transcript.status, 200);
    const result = JSON.parse(transcript.text);
    assert.equal(result.latestAnswer?.text.trim(), answer);
    assert.equal(result.latestAnswer?.overflows, false);
    // exact private question fields let the supervisor independently recompute the visible request identity
    return { renderedQuestion: true, noDefaultChoice: true, explicitUiAnswer: true, answerReadback: true, answerSha256: sha(answer), promptSha256: sha(questionPrompt), questionId: question.id, field: question.field };
  } catch (error) {
    // native errors can contain account data or prompt text; preserve only fixed locally selected stages
    if (error instanceof QuestionQualificationError) throw error;
    throw new QuestionQualificationError(phase);
  }
}
