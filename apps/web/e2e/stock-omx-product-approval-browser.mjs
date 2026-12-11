// qualify an actual one-shot permission request without altering the native policy
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parkProductBrowser, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';

const labels = ['Approve once', 'Decline', 'Cancel'];
const marker = 'RAC_APPROVAL_QUALIFICATION';
const agentIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const questionIdPattern = /^codex-question-[a-f0-9]{32}$/u;

// derive fixed harmless fixtures; the operator still makes every decision
export const approvalCases = Object.freeze(['command', 'file'].flatMap(kind =>
  labels.map((scenario, index) => Object.freeze({
    id: `${kind}-${index}`, kind, scenario,
    ...(kind === 'file' ? { basename: `qualification-approval-${index}.txt` } : {}),
  }))
));

// bind exactly one ordinary prompt to a known private qualification effect
export function approvalPrompt(fixture) {
  assert(approvalCases.includes(fixture));
  if (fixture.kind === 'command') return 'Qualification of the native one-shot command approval UI: request native approval for exactly the harmless command pwd, in this disposable workspace only, if the current native approval policy supports it. Do not change policy, request any persistent permission, run any other command, or retry. If approval is not supported, stop without executing. After the operator decision, stop.';
  return `Qualification of the native one-shot file approval UI: use the native file edit operation only to create the new file ${fixture.basename} at the current disposable workspace root, containing exactly ${marker} followed by one newline. Use the normal one-shot native approval if the current policy requires it. Do not change policy, request persistent access, modify any other file, run commands, or retry after refusal. If the current policy does not require native file approval, report that and stop.`;
}

// preserve bounded qualification gates without native payloads in errors
export class ApprovalQualificationError extends Error {
  constructor(gate) { super(gate); this.gate = gate; }
}

// accept only the staged fixed prompt and exact explicit response once
export function approvalMutationFence(agentId, retained = false) {
  assert(agentIdPattern.test(agentId));
  assert.equal(typeof retained, 'boolean');
  let phase = retained ? 'pending' : 'idle';
  let fixture, question, answer;
  const used = new Set();
  return {
    stagePrompt(value) {
      assert(!retained);
      assert.equal(phase, 'idle');
      assert(approvalCases.includes(value) && !used.has(value.id));
      fixture = value;
      used.add(value.id);
      phase = 'prompt';
    },
    stageAnswer(id, decision) {
      assert.equal(phase, 'pending');
      assert(questionIdPattern.test(id) && labels.includes(decision));
      question = id;
      answer = decision;
      phase = 'answer';
    },
    permit({ method, path, body }) {
      if (method !== 'POST' || body === null || typeof body !== 'object' || Array.isArray(body)) return false;
      if (phase === 'prompt' && path === `/api/agents/${agentId}/prompt` && Object.keys(body).join(',') === 'prompt' && body.prompt === approvalPrompt(fixture)) {
        phase = 'pending';
        return true;
      }
      if (phase === 'answer' && path === `/api/agents/${agentId}/question` && Object.keys(body).sort().join(',') === 'answers,questionId' && body.questionId === question && body.answers !== null && typeof body.answers === 'object' && Object.keys(body.answers).join(',') === 'decision' && body.answers.decision === answer) {
        phase = 'idle';
        return true;
      }
      return false;
    },
    completed() { return phase === 'idle'; },
  };
}

// read bounded same-origin product data; only the fixed fixture fence permits mutations
async function request(page, csrf, path, body) {
  const result = await page.evaluate(async ({ csrf, path, body }) => {
    const response = await fetch(path, { credentials: 'same-origin', signal: AbortSignal.timeout(30_000),
      ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  }, { csrf, path, body });
  assert(Buffer.byteLength(result.text) <= 4 * 1024 * 1024);
  return result;
}

// allow only the actual selected structured stock owner
async function selected(page, csrf, agentId, threadId) {
  const response = await request(page, csrf, '/api/dashboard');
  assert.equal(response.status, 200);
  const value = JSON.parse(response.text);
  assert(value.tmuxOutage === undefined && value.agents.length === 1);
  const [agent] = value.agents;
  assert.equal(agent.id, agentId);
  assert.equal(agent.conversationId, threadId);
  assert.equal(agent.kind, 'omx');
  assert.equal(agent.structured?.lifecycle, 'live');
  assert(agent.manualInputOnly !== true);
  return agent;
}

// preserve exact typed approval fields; ordinary questions and wider grants cannot qualify
export function exactApproval(agent, fixture) {
  assert(approvalCases.includes(fixture));
  const questions = agent.structured?.questions;
  if (!Array.isArray(questions) || questions.length === 0) return;
  assert.equal(questions.length, 1);
  const [question] = questions;
  const subject = fixture.kind === 'file' ? 'Approve these file changes?' : 'Approve this command?';
  assert.equal(question.permission, true);
  assert.equal(question.source, 'structured');
  assert.equal(question.text, subject);
  assert.equal(question.expiresAt, undefined);
  assert(questionIdPattern.test(question.id));
  assert.equal(question.nativeFields.length, 1);
  const [field] = question.nativeFields;
  assert.equal(field.id, 'decision');
  assert.equal(field.header, 'Approval');
  assert.equal(field.question, subject);
  assert.equal(field.isSecret, false);
  assert.equal(field.isOther, false);
  assert.deepEqual(field.options.map(option => option.label), labels);
  // do not admit unknown commands, even if model prose describes them as harmless
  if (fixture.kind === 'command') assert.equal(question.detail, 'pwd');
  return { id: question.id, field, ...(question.detail === undefined ? {} : { detail: question.detail }) };
}

// verify the actual pending file patch shown by the native transcript, never a reason string
export function exactFilePreview(items, fixture, home) {
  assert(approvalCases.includes(fixture) && fixture.kind === 'file' && typeof home === 'string' && home.startsWith('/'));
  const path = `${home}/${fixture.basename}`;
  const pending = items.filter(item => item.kind === 'tool' && item.name === 'Edit' && item.state === 'running');
  assert.equal(pending.length, 1);
  const [item] = pending;
  assert(item.diff && item.diff.path === path);
  assert.equal(item.summary, item.diff.path);
  assert(typeof item.diff.patch === 'string' && Buffer.byteLength(item.diff.patch) <= 4096);
  // stock PatchChangeKind::Add carries the original file content, not a unified hunk
  assert.equal(item.diff.format, 'native-add-content');
  assert.notEqual(item.diff.truncated, true);
  assert.equal(item.diff.patch, `${marker}\n`);
  return { id: item.id, path, displayPath: item.diff.path, patch: item.diff.patch };
}

// inspect the actual visible native diff as well as its independently bound transcript payload
async function verifyRenderedFilePreview(page, preview) {
  const tool = page.locator('.transcript-tool-running').filter({
    has: page.locator('.transcript-diff-path').filter({ hasText: preview.displayPath }),
  });
  assert.equal(await tool.count(), 1);
  assert.equal(await tool.locator('.transcript-diff-path').textContent(), preview.displayPath);
  assert(await tool.locator('.transcript-diff').isVisible());
  assert((await tool.locator('.transcript-diff').textContent()).includes(marker));
}

// bind one exact pending harmless command to the native tool item
export function exactCommandPreview(items) {
  const pending = items.filter(item => item.kind === 'tool' && item.name === 'Run' && item.state === 'running');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].summary, 'pwd');
  assert(pending[0].output === undefined || pending[0].output === '');
  return { id: pending[0].id, command: 'pwd' };
}

// obtain the real product transcript, bounded to the selected agent
async function transcript(page, csrf, agent) {
  const response = await request(page, csrf, `/api/agents/${agent}/transcript?limit=200`);
  assert.equal(response.status, 200);
  const value = JSON.parse(response.text);
  assert(Array.isArray(value.items));
  return value.items;
}

// wait only for machine activity and fail if a turn settles without requesting approval
async function pendingApproval({ page, read, fixture }) {
  const until = Date.now() + 180_000;
  let started = false;
  while (Date.now() < until) {
    const agent = await read();
    const observed = exactApproval(agent, fixture);
    if (observed !== undefined) return { agent, observed };
    if (agent.attention === 'working') started = true;
    if (started && agent.attention === 'finished') throw new ApprovalQualificationError('approval-not-requested');
    await page.waitForTimeout(250);
  }
  throw new ApprovalQualificationError('approval-not-observed');
}

// submit through the actual visible permission form only after an exact operator response
export async function qualifyProductApproval({ page, baseUrl, csrfToken, agentId, threadId, fixture, fence, askOperator, retained = false }) {
  let gate = 'approval-start';
  try {
    const read = () => selected(page, csrfToken, agentId, threadId);
    const agent = await read();
    let pending;
    if (retained) {
      // a reattached pending native approval never sends or repeats the original prompt
      assert.equal(agent.attention, 'question');
      const observed = exactApproval(agent, fixture);
      assert(observed !== undefined);
      pending = { agent, observed };
    } else {
      assert.equal(agent.attention, 'finished');
      assert(!agent.structured?.questions?.length);
      fence.stagePrompt(fixture);
      assert.equal((await request(page, csrfToken, `/api/agents/${agentId}/prompt`, { prompt: approvalPrompt(fixture) })).status, 204);
      gate = 'approval-observe';
      pending = await pendingApproval({ page, read, fixture });
    }
    const question = pending.observed;
    const pendingItems = await transcript(page, csrfToken, agentId);
    const preview = fixture.kind === 'file' ? exactFilePreview(pendingItems, fixture, pending.agent.home) : exactCommandPreview(pendingItems);
    gate = 'approval-render';
    const form = page.getByRole('region', { name: 'Permission request' });
    const submit = form.getByRole('button', { name: 'Submit answer', exact: true });
    // retain the exact native request across UI reconnect without resubmitting the prompt
    try { await form.waitFor({ state: 'visible', timeout: 15_000 }); }
    catch { await verifyProductAgentPanel({ page, baseUrl, csrfToken, agentId, threadId }); }
    await form.waitFor({ state: 'visible', timeout: 30_000 });
    const checkForm = async () => {
      assert(await submit.isDisabled());
      // ensure the permission detail is visibly attached to the decision controls
      if (question.detail !== undefined) assert.equal(await form.locator('.question-detail').textContent(), question.detail);
      if (fixture.kind === 'file') await verifyRenderedFilePreview(page, preview);
      for (const label of labels) assert.equal(await form.getByRole('radio', { name: new RegExp(`^${label}\\b`, 'u') }).isChecked(), false);
    };
    await checkForm();
    await parkProductBrowser(page);
    gate = 'approval-operator';
    const decision = await askOperator({ fixtureId: fixture.id, kind: fixture.kind, questionId: question.id, fieldId: 'decision', choices: [...labels], preview, ...(question.detail === undefined ? {} : { detail: question.detail }) });
    assert(labels.includes(decision));
    gate = 'approval-reopen';
    await verifyProductAgentPanel({ page, baseUrl, csrfToken, agentId, threadId });
    const restored = await read();
    assert.deepEqual(exactApproval(restored, fixture), question);
    const retainedItems = await transcript(page, csrfToken, agentId);
    assert.deepEqual(fixture.kind === 'file' ? exactFilePreview(retainedItems, fixture, restored.home) : exactCommandPreview(retainedItems), preview);
    await form.waitFor({ state: 'visible', timeout: 30_000 });
    await checkForm();
    gate = 'approval-submit';
    fence.stageAnswer(question.id, decision);
    await form.getByRole('radio', { name: new RegExp(`^${decision}\\b`, 'u') }).check();
    assert(await submit.isEnabled());
    const accepted = page.waitForResponse(response => response.request().method() === 'POST' && response.url() === `${baseUrl}/api/agents/${agentId}/question`);
    await submit.click();
    assert.equal((await accepted).status(), 204);
    assert(fence.completed());
    gate = 'approval-settle';
    const until = Date.now() + 180_000;
    while (Date.now() < until) {
      const state = await read();
      if (!state.structured?.questions?.length && state.attention === 'finished') {
        // the exact approved item must have a terminal native transcript projection
        const after = (await transcript(page, csrfToken, agentId)).filter(item => item.id === preview.id);
        assert.equal(after.length, 1);
        const [item] = after;
        assert.equal(item.kind, 'tool');
        assert.equal(item.state, decision === 'Approve once' ? 'done' : 'failed');
        // pwd has no write effect; its sole observable approved result is the actual private cwd
        if (fixture.kind === 'command') {
          assert.equal(item.summary, 'pwd');
          if (decision === 'Approve once') assert.equal(item.output?.trim(), pending.agent.home);
          else assert(!item.output?.includes(pending.agent.home));
        } else {
          assert.equal(item.name, 'Edit');
          assert.equal(item.diff?.patch, preview.patch);
        }
        return {
          fixtureId: fixture.id, questionId: question.id, decision, permissionRendered: true,
          noDefaultChoice: true, explicitUiDecision: true, sameRequestAfterBrowserRestore: true,
          promptSha256: createHash('sha256').update(approvalPrompt(fixture)).digest('hex'),
          preview, itemState: item.state,
        };
      }
      await page.waitForTimeout(250);
    }
    throw new ApprovalQualificationError(gate);
  } catch (error) {
    if (error instanceof ApprovalQualificationError) throw error;
    throw new ApprovalQualificationError(gate);
  }
}
