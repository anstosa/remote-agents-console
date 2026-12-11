// qualify stock non-authorizing consensus planning only after a genuine interview
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const ralplanPrompt = "$ralplan --advisory Plan only the accepted private qualification-marker-native-runtime task from .omx/specs/deep-interview-qualification-marker-native-runtime.md. This is a genuine stock Ralplan Advisory planning run, not execution. Use actual native agent_type role routing for a dedicated planner, then await architect review, then await critic review. Each lane must complete before the next starts. Use the real installed stock consensus workflow and durable advisory closeout, preserve the actual role results and review artifact byte bindings, and follow normal revision gates if reviewers disagree. Write only private planning artifacts, including .omx/plans/prd-qualification-marker-native-runtime.md and .omx/plans/test-spec-qualification-marker-native-runtime.md. The advisory must return without authorizing execution; never write qualification.txt, invoke a follow-up workflow, or fabricate a role, plan, verdict, tracker, or handoff. If native roles are unavailable, follow the stock preflight refusal.";
const roles = ['planner', 'architect', 'critic'];
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

// expose only stable content-free machine refusal gates
export class RalplanQualificationError extends Error {
  constructor(gate, status) {
    super(gate);
    this.gate = gate;
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.httpStatus = status;
  }
}

// fail closed without echoing private native output
function requirePlan(condition, gate, status) {
  if (!condition) throw new RalplanQualificationError(gate, status);
}

// permit exactly one non-authorizing planning invocation
export function ralplanMutationFence(agentId) {
  assert(idPattern.test(agentId));
  let state = 'closed';
  return {
    stagePrompt() { assert.equal(state, 'closed'); state = 'prompt'; },
    permit({ method, path, body }) {
      if (state !== 'prompt' || method !== 'POST' || path !== `/api/agents/${agentId}/prompt` || body === null || typeof body !== 'object' || Object.keys(body).join(',') !== 'prompt' || body.prompt !== ralplanPrompt) return false;
      state = 'complete';
      return true;
    },
    completed() { return state === 'complete'; },
  };
}

// read a bounded same-origin product response without extra mutations
async function request(page, csrfToken, path, body) {
  const result = await page.evaluate(async ({ csrfToken, path, body }) => {
    const response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(30_000), headers: body === undefined ? {} : { 'content-type': 'application/json', 'x-csrf-token': csrfToken }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  }, { csrfToken, path, body });
  requirePlan(Buffer.byteLength(result.text) <= 4 * 1024 * 1024, 'ralplan-response-size');
  return result;
}

// require one exact selected live root and reject every unreviewed question or approval
async function selectedAgent(page, csrfToken, agentId, threadId) {
  const response = await request(page, csrfToken, '/api/dashboard');
  requirePlan(response.status === 200, 'ralplan-dashboard', response.status);
  const value = JSON.parse(response.text);
  requirePlan(value.tmuxOutage === undefined && Array.isArray(value.agents) && value.agents.length === 1, 'ralplan-dashboard');
  const [agent] = value.agents;
  requirePlan(agent.id === agentId && agent.conversationId === threadId && agent.kind === 'omx' && agent.transport === 'structured' && agent.structured?.lifecycle === 'live' && agent.manualInputOnly !== true, 'ralplan-owner');
  requirePlan(agent.structured.questions === undefined || Array.isArray(agent.structured.questions) && agent.structured.questions.length === 0, 'ralplan-unreviewed-input');
  return agent;
}

// the native product read is display-only and exact role metadata is preserved privately
async function children(page, csrfToken, agentId) {
  const response = await request(page, csrfToken, `/api/agents/${agentId}/native-children`);
  requirePlan(response.status === 200, 'ralplan-native-children', response.status);
  const value = JSON.parse(response.text);
  requirePlan(Array.isArray(value.children) && value.children.length <= 32 && value.children.every(child => child && typeof child.key === 'string' && child.key.length <= 4096 && child.canInspect === true && child.canBecomeWritable === false && child.canAcceptDirectInput === false), 'ralplan-native-children');
  return value.children.map(child => ({ role: child.role ?? null, status: child.status, key: child.key }));
}

// qualify the new role set without treating a display label as native lifecycle proof
export function verifyRoleInventory(before, after) {
  const count = (rows, role) => rows.filter(row => row.role === role).length;
  for (const role of roles) {
    requirePlan(count(before, role) === 0 && count(after, role) === 1, 'ralplan-role-inventory');
    requirePlan(after.some(row => row.role === role && ['idle', 'notLoaded'].includes(row.status)), 'ralplan-role-not-settled');
  }
  requirePlan(after.length === before.length + roles.length && new Set(after.map(row => row.key)).size === after.length, 'ralplan-role-inventory');
  return { nativeChildDisplayRoles: roles, nativeChildDisplayOnly: true };
}

// one real planning-only stage; no operator answer or execution handoff is synthesized
export async function qualifyProductRalplanAdvisory({ page, csrfToken, agentId, threadId, fence }) {
  let gate = 'ralplan-initial';
  try {
    const initial = await selectedAgent(page, csrfToken, agentId, threadId);
    requirePlan(initial.attention === 'finished' && initial.structured.nativeCapabilities?.nativeChildrenRead === true, gate);
    const before = await children(page, csrfToken, agentId);
    gate = 'ralplan-prompt';
    fence.stagePrompt();
    const response = await request(page, csrfToken, `/api/agents/${agentId}/prompt`, { prompt: ralplanPrompt });
    requirePlan(response.status === 204, gate, response.status);
    gate = 'ralplan-turn-settle';
    const deadline = Date.now() + 240_000;
    // bounded machine wait only; no answer or approval is sought by this phase
    let sawWorking = false;
    while (Date.now() < deadline) {
      const agent = await selectedAgent(page, csrfToken, agentId, threadId);
      if (agent.attention !== 'finished') sawWorking = true;
      if (sawWorking && agent.attention === 'finished') break;
      await page.waitForTimeout(500);
    }
    requirePlan(sawWorking && Date.now() < deadline && fence.completed(), gate);
    gate = 'ralplan-role-inventory';
    const after = await children(page, csrfToken, agentId);
    return { ...verifyRoleInventory(before, after), promptSha256: createHash('sha256').update(ralplanPrompt).digest('hex'), ordinaryPromptWrites: 1 };
  } catch (error) {
    if (error instanceof RalplanQualificationError) throw error;
    throw new RalplanQualificationError(gate);
  }
}
