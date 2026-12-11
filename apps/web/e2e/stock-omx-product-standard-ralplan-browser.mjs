// qualify one normal stock consensus planning turn on the original signed native owner
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { parseRetainedPhaseArgs, validateRetainedTarget, projectRetainedState, retainedMutationPolicy } from './stock-omx-product-session-browser.mjs';
import { projectRestoreSession } from './stock-omx-product-restore-control-browser.mjs';
import { parkProductBrowser, QuestionQualificationError, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';

export const standardRalplanPrompt = "$ralplan Plan only the accepted private qualification-marker-native-runtime task from .omx/specs/deep-interview-qualification-marker-native-runtime.md with the genuine operator choices Alpha and Exact. Run the stock standalone standard noninteractive consensus planning workflow, not Advisory or interactive mode. Use actual native agent_type routing for a dedicated planner, then await the architect review, then await the critic review, following the real installed stock revision and quality gates. Write distinct private planning artifacts .omx/plans/prd-qualification-marker-standard.md, .omx/plans/test-spec-qualification-marker-standard.md, .omx/plans/architect-review-qualification-marker-standard.md and .omx/plans/critic-review-qualification-marker-standard.md. Persist genuine stock consensus lifecycle and terminal planning state; stock handoff metadata may be recorded, but return the final reviewed plan to the operator without starting any follow-up workflow or execution. Do not invoke any goal creation, implement the plan, write qualification.txt, or fabricate evidence. If native role routing is unavailable, follow stock preflight refusal.";
const root = '/tmp/s-000000000001';
const evidence = `${root}/evidence`;
const completedAdmissionPath = `${evidence}/product-standard-ralplan-admission.json`;
const priorAdvisoryTerminal = '01a263e3-fa54-7ff0-b936-52eba2b265cd:settled';
const completedStandardTerminal = '01a2658f-7a36-7ea2-8ffc-4a9ab06f0f1d:settled';
const nativeUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const agentUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const roles = ['architect', 'critic', 'planner'];
const terminalWaitMs = 1_650_000;
const maxHistory = 2_000;
const panelGates = new Set(['question-dashboard-outage', 'question-manual-input', 'question-agent-navigation', 'question-agent-origin',
  'question-agent-panel', 'question-panel-transcript', 'question-panel-multiple', 'question-panel-hidden', 'question-panel-javascript',
  'question-panel-dashboard-missing', 'question-panel-dashboard-http', 'question-panel-dashboard-agent-missing', 'question-panel-agent-not-rendered', 'question-browser-park']);

// report only source-owned machine gate codes and bounded HTTP status
class StandardReadinessError extends Error {
  constructor(gate, status) {
    super(gate);
    this.gate = gate;
    // ordinary assertions or response bodies never appear in diagnostic frames
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.httpStatus = status;
  }
}

// give the independent supervisor a precise refusal without private values
function requireGate(condition, gate, status) {
  if (!condition) throw new StandardReadinessError(gate, status);
}

// preserve only known diagnostic types and explicitly allowed panel stages
export function standardReadinessDiagnostic(error, fallback) {
  if (error instanceof StandardReadinessError || error instanceof PendingStandardQuestion) return { gate: error.gate,
    ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
    ...(error.gate === 'standard-ralplan-public-native-count' && error.childInventoryCounts !== undefined ? { childInventoryCounts: error.childInventoryCounts } : {}) };
  if (error instanceof QuestionQualificationError && panelGates.has(error.gate)) return { gate: `standard-ralplan-${error.gate}`,
    ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }) };
  return { gate: fallback };
}

// distinguish each actual machine read while never forwarding arbitrary exception text
async function atGate(gate, action) {
  try { return await action(); }
  catch (error) {
    if (error instanceof StandardReadinessError || error instanceof PendingStandardQuestion || error instanceof QuestionQualificationError) throw error;
    throw new StandardReadinessError(gate);
  }
}

// expose only a bounded pending state, never the callback contents
class PendingStandardQuestion extends Error {
  constructor(state) {
    super('standard-ralplan-unexpected-question');
    this.gate = this.message;
    this.state = state;
  }
}

// accept only the fixed origin and existing signed profile
export function parseStandardRalplanArgs(argv) {
  assert(argv.length === 4 || argv.length === 5 && ['--inspect-ready-only', '--inspect-completed-only'].includes(argv[4]));
  const { baseUrl, profilePath } = parseRetainedPhaseArgs([...argv.slice(0, 4), '--phase', 'inspect']);
  return { baseUrl, profilePath, ...(argv[4] === '--inspect-ready-only' ? { inspectReadyOnly: true } : {}),
    ...(argv[4] === '--inspect-completed-only' ? { inspectCompletedOnly: true } : {}) };
}

// admit exactly one fixed standard prompt after the independent coordinator gate
export function standardRalplanMutationFence(agentId) {
  assert(agentUuid.test(agentId));
  let state = 'closed';
  return {
    // a consumed fence can never be armed again
    stagePrompt() { assert.equal(state, 'closed'); state = 'prompt'; },
    // refuse other phases, payloads and writes
    permit({ method, path, body }) {
      if (state !== 'prompt' || method !== 'POST' || path !== `/api/agents/${agentId}/prompt` || body === null || typeof body !== 'object'
        || Array.isArray(body) || Object.keys(body).join(',') !== 'prompt' || body.prompt !== standardRalplanPrompt) return false;
      state = 'complete';
      return true;
    },
    // distinguish an admitted request from a successful response
    completed() { return state === 'complete'; },
  };
}

// retain shared housekeeping exclusions and require the unchanged signed session
export function standardRalplanMutationPolicy(target, fence, method, path, body, search, csrf, token, inspectionOnly = false) {
  const promptPath = `/api/agents/${target.agentId}/prompt`;
  // no foreign session can cross the explicit prompt fence
  if (path === promptPath && (csrf === undefined || token !== csrf)) return 'deny';
  const decision = retainedMutationPolicy({ phase: 'ralplan-standard' }, target, path === promptPath && !inspectionOnly ? fence : undefined, method, path, body, search, false);
  assert(['deny', 'ticket', 'housekeeping', 'ordinary'].includes(decision));
  return decision;
}

// read the complete bounded product history rather than a potentially truncated recent window
function projectHistory(transcript) {
  requireGate(Array.isArray(transcript?.items), 'standard-ralplan-history-shape');
  requireGate(transcript.items.length < maxHistory && transcript.earlier === 0, 'standard-ralplan-history-bound');
  const users = transcript.items.filter(item => item.kind === 'message' && item.role === 'user');
  const terminals = transcript.items.filter(item => item.kind === 'settled');
  // a dropped or duplicate identity cannot prove a fresh ordinary turn
  for (const [rows, gate] of [[users, 'standard-ralplan-user-identities'], [terminals, 'standard-ralplan-terminal-identities']]) {
    const ids = rows.map(row => row.id);
    requireGate(ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128) && new Set(ids).size === ids.length, gate);
  }
  return { users, terminals, userIds: users.map(row => row.id), terminalIds: terminals.map(row => row.id) };
}

// bind only the same root, with no reset, active goal, pending mode or extra input
function projectOwner(target, dashboard, queue, transcript) {
  // the shared projection uses a short transcript window only for the latest terminal
  let state;
  try { state = projectRetainedState(target, dashboard, queue, { items: transcript.items.slice(-200) }); }
  catch { throw new StandardReadinessError('standard-ralplan-owner-projection'); }
  const [agent] = dashboard.agents;
  // preserve any unexpected question without issuing a response or cancelling the owner
  if (state.pendingQuestionCount !== 0 || state.hasVisibleQuestion) throw new PendingStandardQuestion(state);
  requireGate(state.queuedCount === 0 && !state.manualInputOnly && !state.preparing && !state.reconnect
    && agent.structured.compacting !== true && (agent.structured.steers?.length ?? 0) === 0, 'standard-ralplan-owner-not-idle');
  requireGate(agent.structured.goal === undefined, 'standard-ralplan-owner-goal-present');
  requireGate(agent.structured.pendingCollaborationMode === undefined, 'standard-ralplan-owner-mode-pending');
  requireGate(agent.structured.collaborationMode?.mode === undefined || agent.structured.collaborationMode.mode === 'default', 'standard-ralplan-owner-mode');
  requireGate(agent.structured.nativeCapabilities?.nativeChildrenRead === true, 'standard-ralplan-owner-child-capability');
  return state;
}

// separate a true fresh terminal from transient asynchronous observer states
export function projectStandardReadback(target, first, last, queue, transcript, baseline) {
  const { users, terminals, userIds, terminalIds } = projectHistory(transcript);
  const left = projectOwner(target, first, queue, transcript);
  const right = projectOwner(target, last, queue, transcript);
  // the original idle state is the only permitted starting point
  if (baseline === undefined) {
    requireGate(left.settled && right.settled && right.latestSettledOutcome === 'done', 'standard-ralplan-baseline-unsettled');
    requireGate(JSON.stringify(left) === JSON.stringify(right), 'standard-ralplan-baseline-drift');
    requireGate(!users.some(row => row.text === standardRalplanPrompt), 'standard-ralplan-baseline-prompt-replayed');
    return { state: right, userIds, terminalIds };
  }
  assert(userIds.length >= baseline.userIds.length && userIds.length <= baseline.userIds.length + 1);
  assert.deepEqual(userIds.slice(0, baseline.userIds.length), baseline.userIds);
  assert(terminalIds.length >= baseline.terminalIds.length && terminalIds.length <= baseline.terminalIds.length + 1);
  assert.deepEqual(terminalIds.slice(0, baseline.terminalIds.length), baseline.terminalIds);
  const newUser = users[baseline.userIds.length];
  const newTerminal = terminals[baseline.terminalIds.length];
  // only the actual reviewed user message may follow the original history
  if (newUser !== undefined) assert(newUser.text === standardRalplanPrompt && newUser.steer !== true && newUser.queued !== true);
  // failures and out-of-order or unbound native endings are not retriable readiness states
  if (newTerminal !== undefined) assert(newUser !== undefined && newTerminal.outcome === 'done'
    && newTerminal.id.endsWith(':settled') && nativeUuid.test(newTerminal.id.slice(0, -8))
    && transcript.items.indexOf(newUser) > transcript.items.indexOf(terminals[baseline.terminalIds.length - 1])
    && transcript.items.indexOf(newTerminal) > transcript.items.indexOf(newUser));
  // a prior terminal or a still-working panel cannot complete this new prompt
  if (newTerminal === undefined || !left.settled || !right.settled) return undefined;
  assert(right.latestSettledId === newTerminal.id && right.latestSettledOutcome === 'done');
  assert.deepEqual(left, right);
  return { state: right, userIds, terminalIds };
}

// observe the one known completed native turn without claiming its lost historical browser response
export function projectCompletedStandardReadback(target, first, last, queue, transcript, ready) {
  const { users, userIds, terminalIds } = projectHistory(transcript);
  // the current transcript must extend the saved actual user history by exactly the reviewed prompt
  requireGate(userIds.length === ready.userIds.length + 1 && ready.state.latestSettledId === priorAdvisoryTerminal
    && users.filter(row => row.text === standardRalplanPrompt).length === 1,
    'standard-ralplan-completed-history');
  // reconstruct only the currently visible terminal prefix; the independent verifier owns the physical native rollout proof
  requireGate(terminalIds.length >= 2 && terminalIds.at(-2) === priorAdvisoryTerminal && terminalIds.at(-1) === completedStandardTerminal,
    'standard-ralplan-completed-terminal');
  const baseline = { state: ready.state, userIds: ready.userIds, terminalIds: terminalIds.slice(0, -1) };
  const terminal = projectStandardReadback(target, first, last, queue, transcript, baseline);
  requireGate(terminal !== undefined && terminal.state.latestSettledId === completedStandardTerminal, 'standard-ralplan-completed-unsettled');
  return terminal;
}

// wait only for incomplete machine evidence; do not swallow assertions or a pending question
export async function waitForStandardTerminal(read, pause) {
  const deadline = Date.now() + terminalWaitMs;
  // each iteration performs bounded read-only product observations
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await pause(1_000);
  }
  throw new Error('standard-ralplan-terminal-not-observed');
}

// use direct native metadata to identify actual children despite changing opaque product keys
export function projectNativeRolloutInventory(target, rows) {
  requireGate(Array.isArray(rows) && rows.length > 0 && rows.length <= 64, 'standard-ralplan-native-rollout-count');
  const seen = new Set();
  const children = [];
  let rootSeen = false;
  // bind each actual native identity and both parent fields when present
  for (const row of rows) {
    const meta = row?.payload;
    requireGate(row?.type === 'session_meta' && nativeUuid.test(meta?.id) && !seen.has(meta.id), 'standard-ralplan-native-rollout-identity');
    seen.add(meta.id);
    const spawn = meta.source?.subagent?.thread_spawn;
    const sourceParent = spawn?.parent_thread_id;
    // the native root itself must not be a child in this retained conversation
    if (meta.id === target.conversationId) {
      requireGate(meta.cwd === `${root}/work` && sourceParent === undefined && (meta.parent_thread_id === undefined || meta.parent_thread_id === null), 'standard-ralplan-native-root-binding');
      rootSeen = true;
    }
    // unrelated fixture histories cannot stand in for an exact direct native child
    if (sourceParent !== target.conversationId && meta.parent_thread_id !== target.conversationId) continue;
    requireGate(sourceParent === target.conversationId && (meta.parent_thread_id === undefined || meta.parent_thread_id === target.conversationId)
      && meta.cwd === `${root}/work` && spawn.depth === 1 && roles.includes(spawn.agent_role), 'standard-ralplan-native-child-binding');
    children.push({ threadId: meta.id, parentThreadId: sourceParent, role: spawn.agent_role });
  }
  requireGate(rootSeen, 'standard-ralplan-native-root-absent');
  return children.sort((a, b) => a.threadId.localeCompare(b.threadId));
}

// count only the fixed role categories, not raw labels, identities or selectors
function childInventoryCounts(publicRows, nativeRows) {
  if (!Array.isArray(publicRows) || !Array.isArray(nativeRows) || publicRows.length > 32 || nativeRows.length > 32) return undefined;
  // every row contributes exactly one bounded fixed role count
  const tally = rows => {
    const count = { planner: 0, architect: 0, critic: 0, other: 0 };
    for (const row of rows) count[roles.includes(row?.role) ? row.role : 'other']++;
    return count;
  };
  return { publicCount: publicRows.length, nativeCount: nativeRows.length, publicRoles: tally(publicRows), nativeRoles: tally(nativeRows) };
}

// verify public rows without misclassifying the stock empty-preview catalog omission as a failed native role
function projectDisplayChildren(rows, inventory, storedProjection = false) {
  requireGate(Array.isArray(rows) && rows.length <= 32, 'standard-ralplan-public-children-shape');
  // an oversized private inventory or excess public rows remains a hard mismatch
  const counts = childInventoryCounts(rows, inventory);
  if (counts === undefined || counts.publicCount > counts.nativeCount) {
    const error = new StandardReadinessError('standard-ralplan-public-native-count');
    error.childInventoryCounts = counts;
    throw error;
  }
  // only the stable projected enum and opaque product handle may enter the receipt
  for (const child of rows) {
    requireGate(child && /^[A-Za-z0-9_-]{43}$/u.test(child.key) && roles.includes(child.role)
      && (storedProjection ? Object.keys(child).sort().join(',') === 'key,role,status'
        : child.canInspect === true && child.canSelectForDisplay === true && child.canBecomeWritable === false && child.canAcceptDirectInput === false),
    'standard-ralplan-public-child-identity');
    requireGate(['idle', 'notLoaded'].includes(child.status), 'standard-ralplan-public-child-unsettled');
  }
  requireGate(new Set(rows.map(child => child.key)).size === rows.length, 'standard-ralplan-public-child-duplicate');
  // only omissions may remain an explicit product gap; no contradictory role count is accepted
  requireGate(counts.nativeRoles.other === 0 && roles.every(role => counts.publicRoles[role] <= counts.nativeRoles[role]), 'standard-ralplan-public-native-roles');
  const missingPublicRoleCounts = Object.fromEntries([...roles, 'other'].map(role => [role, counts.nativeRoles[role] - counts.publicRoles[role]]));
  return {
    children: rows.map(({ role, status, key }) => ({ role, status, key })).sort((a, b) => a.key.localeCompare(b.key)),
    publicChildInventoryComplete: counts.publicCount === counts.nativeCount,
    childInventoryCounts: counts,
    missingPublicRoleCounts,
  };
}

// retain the historical children and witness three distinct new direct native roles
export function projectStandardChildInventory(before, after, beforeDisplay, afterDisplay) {
  projectDisplayChildren(beforeDisplay, before);
  const publicInventory = projectDisplayChildren(afterDisplay, after);
  return { ...publicInventory, nativeChildren: after, newChildren: nativeChildDelta(before, after) };
}

// the genuine private role delta never depends on the public catalog being complete
export function nativeChildDelta(before, after) {
  // the private baseline must still contain exactly the three original reviewed roles
  assert.deepEqual(before.map(row => row.role).sort(), roles);
  const prior = new Map(before.map(row => [row.threadId, row]));
  assert.equal(prior.size, before.length);
  assert.equal(new Set(after.map(row => row.threadId)).size, after.length);
  // historical native identities cannot disappear or change their parent or role
  for (const row of before) assert.deepEqual(after.find(child => child.threadId === row.threadId), row);
  const newChildren = after.filter(row => !prior.has(row.threadId));
  assert.deepEqual(newChildren.map(row => row.role).sort(), roles);
  return newChildren;
}

// bind the historical readiness receipt to the one consumed admission, not a reconstructed browser result
export function validateCompletedAdmission(admission, target, nonce) {
  const reviewedHash = createHash('sha256').update(standardRalplanPrompt).digest('hex');
  assert(admission !== null && typeof admission === 'object' && !Array.isArray(admission));
  assert(admission.schema === 'rac-stock-omx-product-standard-ralplan-admission/v1' && admission.nonce === nonce && /^[a-f0-9]{32}$/u.test(nonce)
    && admission.agentId === target.agentId && admission.conversationId === target.conversationId && admission.exactPromptSha256 === reviewedHash
    && admission.planOnly === true && admission.priorCoordinatorExitObserved === true && admission.legacyFifoLocksHeld === true
    && admission.priorAdvisoryRawModeAndTrackerArchived === true);
  // the structured prefix digest carries the canonical sha256 tag; the raw-byte digest does not
  const frontier = admission.priorFrontier;
  assert(Number.isSafeInteger(frontier?.rolloutCount) && frontier.rolloutCount > 0 && Number.isSafeInteger(frontier.rolloutBytes)
    && frontier.rolloutBytes > 0 && frontier.rolloutBytes <= 8 * 1024 * 1024 && /^sha256:[a-f0-9]{64}$/u.test(frontier.rolloutDigest)
    && /^[a-f0-9]{64}$/u.test(frontier.rolloutRawDigest));
  const ready = admission.browserReady;
  assert(ready?.type === 'standard-ralplan-ready' && ready.agentId === target.agentId && ready.conversationId === target.conversationId
    && ready.mutationCount === 0 && ready.renderedAgentPanel === true && ready.mutationFenceClean === true);
  const state = ready.state;
  assert(state?.agentId === target.agentId && state.conversationId === target.conversationId && state.attention === 'finished' && state.settled === true
    && state.queuedCount === 0 && state.pendingQuestionCount === 0 && state.hasVisibleQuestion === false && state.manualInputOnly === false
    && state.preparing === false && state.reconnect === false && state.latestSettledId === priorAdvisoryTerminal && state.latestSettledOutcome === 'done');
  assert(Array.isArray(ready.userIds) && ready.userIds.length > 0 && ready.userIds.length < maxHistory
    && ready.userIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128) && new Set(ready.userIds).size === ready.userIds.length);
  const children = ready.nativeChildren;
  assert(Array.isArray(children) && children.length === 3 && children.every(row => row && Object.keys(row).sort().join(',') === 'parentThreadId,role,threadId'
    && nativeUuid.test(row.threadId) && row.parentThreadId === target.conversationId && roles.includes(row.role))
    && new Set(children.map(row => row.threadId)).size === 3);
  assert.deepEqual(children.map(row => row.role).sort(), roles);
  // validate the stored display-only projection as recorded, never fabricate historical capability flags
  const publicReceipt = projectDisplayChildren(ready.children, children, true);
  for (const [key, value] of Object.entries(publicReceipt)) assert.deepEqual(ready[key], value);
  return ready;
}

// read a canonical owner-only file without following links or trusting a substituted inode
async function privateRead(path, limit, metadataOnly = false, rawBytes = false) {
  const meta = await lstat(path, { bigint: true });
  // rollouts use the stock verifier's protected owner-file contract inside the private fixture
  assert(meta.isFile() && !meta.isSymbolicLink() && meta.uid === BigInt(process.getuid()) && meta.nlink === 1n
    && (meta.mode & (metadataOnly ? 0o022n : 0o177n)) === 0n && await realpath(path) === path && meta.size > 0n);
  assert(metadataOnly || meta.size <= BigInt(limit));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // compare exact file identity and content metadata around the bounded read
    const same = value => ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(key => value[key] === meta[key]);
    assert(same(await file.stat({ bigint: true })));
    const bytes = Buffer.alloc(Math.min(Number(meta.size), limit));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    assert(bytesRead === bytes.length && same(await file.stat({ bigint: true })) && same(await lstat(path, { bigint: true })) && await realpath(path) === path);
    // inventory reads use only the actual native metadata first line
    if (metadataOnly) {
      const end = bytes.indexOf(10);
      assert(end > 0);
      return JSON.parse(bytes.subarray(0, end).toString('utf8'));
    }
    return rawBytes ? bytes : JSON.parse(bytes.toString('utf8'));
  } finally { await file.close(); }
}

// validate the original fixture namespace and immutable controller target
async function loadTarget(parsed) {
  // profile and evidence directories must remain owner-only real directories
  for (const path of [root, evidence, parsed.profilePath]) {
    const meta = await lstat(path);
    assert(meta.isDirectory() && !meta.isSymbolicLink() && meta.uid === process.getuid() && (meta.mode & 0o077) === 0 && await realpath(path) === path);
  }
  const scope = await privateRead(`${evidence}/scope.json`, 64 * 1024);
  assert(scope.schema === 'rac-stock-omx-probe-scope/v1' && scope.fixtureRoot === root && scope.uid === process.getuid() && /^[a-f0-9]{32}$/u.test(scope.nonce));
  // validated identity is routing data, not authority for a replacement namespace
  for (const name of ['pid', 'net', 'mnt', 'ipc']) assert.equal(await readlink(`/proc/self/ns/${name}`), scope.namespaces[name]);
  const target = validateRetainedTarget(await privateRead(`${evidence}/product-session-target.json`, 16 * 1024), parsed.baseUrl);
  const ready = await privateRead(`${evidence}/product-ready-initial.json`, 64 * 1024);
  assert(ready.schema === 'rac-disposable-stock-omx-product-ready/v1' && ready.nonce === scope.nonce && ready.baseUrl === target.baseUrl
    && ready.provider === 'stock-omx' && ready.providerSelected === true && ready.bootMode === 'initial' && ready.persistedAgentCount === 0);
  assert.deepEqual(ready.namespaces, scope.namespaces);
  // do not readmit a retired or replaced controller
  for (const name of ['product-closed-initial.json', 'product-ready-recover.json']) {
    try { await lstat(`${evidence}/${name}`); assert.fail('not original live controller'); }
    catch (error) { assert.equal(error.code, 'ENOENT'); }
  }
  return { target, scope, ready };
}

// read the exact originally published admission without modifying or replacing its bytes
async function loadCompletedAdmission(binding) {
  const raw = await privateRead(completedAdmissionPath, 64 * 1024, false, true);
  const ready = validateCompletedAdmission(JSON.parse(raw.toString('utf8')), binding.target, binding.scope.nonce);
  return { raw, ready, sha256: createHash('sha256').update(raw).digest('hex') };
}

// discover only bounded stock session rollout coordinates in the fixed private Codex home
async function nativeInventory(target) {
  const records = [];
  // stock active rollouts are nested by date; archived histories use the flat archive
  async function visit(path, depth) {
    const meta = await lstat(path);
    assert(meta.isDirectory() && !meta.isSymbolicLink() && meta.uid === process.getuid() && (meta.mode & 0o022) === 0 && await realpath(path) === path);
    const entries = await readdir(path, { withFileTypes: true });
    assert(entries.length <= 64);
    // do not descend arbitrary directories or follow links
    for (const entry of entries) {
      if (depth > 0 && (depth === 3 ? /^\d{4}$/u : /^\d{2}$/u).test(entry.name)) {
        assert(entry.isDirectory() && !entry.isSymbolicLink());
        await visit(`${path}/${entry.name}`, depth - 1);
      } else if (depth === 0 && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        assert(records.length < 64 && entry.isFile() && !entry.isSymbolicLink());
        const row = await atGate('standard-ralplan-native-rollout-file', () => privateRead(`${path}/${entry.name}`, 256 * 1024, true));
        requireGate(entry.name.endsWith(`-${row?.payload?.id}.jsonl`), 'standard-ralplan-native-rollout-filename');
        records.push(row);
      }
    }
  }
  await visit(`${root}/codex/sessions`, 3);
  // archiving may move a history but cannot substitute its native identity
  const archive = `${root}/codex/archived_sessions`;
  let archiveExists = true;
  try { await lstat(archive); } catch (error) { assert.equal(error.code, 'ENOENT'); archiveExists = false; }
  if (archiveExists) await visit(archive, 0);
  return projectNativeRolloutInventory(target, records);
}

// bound same-origin authenticated requests without exporting native text
async function request(page, path, csrf, body) {
  const result = await page.evaluate(async ({ path, csrf, body }) => {
    const response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(30_000),
      headers: body === undefined ? {} : { 'content-type': 'application/json', 'x-csrf-token': csrf }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  }, { path, csrf, body });
  assert(Buffer.byteLength(result.text) <= 4 * 1024 * 1024);
  return result;
}

// derive actual successful JSON readback
async function read(page, path, gate) {
  return atGate(gate, async () => {
    const result = await request(page, path);
    requireGate(result.status === 200, gate, result.status);
    return JSON.parse(result.text);
  });
}

// never log in again or copy signed credentials
async function signedSession(page) {
  const session = await read(page, '/api/auth/session', 'standard-ralplan-session-read');
  return atGate('standard-ralplan-session-identity', () => projectRestoreSession(session, true));
}

// compare only the existing signed device in private memory
async function requireSameSession(page, csrf) {
  requireGate((await signedSession(page)).csrfToken === csrf, 'standard-ralplan-session-drift');
}

// bracket the transcript and queue observation with exact signed device and owner reads
async function sampleProduct(page, target, csrf) {
  await requireSameSession(page, csrf);
  const prefix = `/api/agents/${target.agentId}`;
  const first = await read(page, '/api/dashboard', 'standard-ralplan-dashboard-first-read');
  const queue = await read(page, `${prefix}/queued-prompts`, 'standard-ralplan-queue-read');
  const transcript = await read(page, `${prefix}/transcript?limit=${maxHistory}`, 'standard-ralplan-transcript-read');
  const last = await read(page, '/api/dashboard', 'standard-ralplan-dashboard-last-read');
  await requireSameSession(page, csrf);
  return { first, last, queue, transcript };
}

// project a new turn against its actual initial browser history
async function stateSample(page, target, csrf, baseline) {
  const { first, last, queue, transcript } = await sampleProduct(page, target, csrf);
  return projectStandardReadback(target, first, last, queue, transcript, baseline);
}

// project only the currently observable completed turn against the saved admission
async function completedStateSample(page, target, csrf, ready) {
  const { first, last, queue, transcript } = await sampleProduct(page, target, csrf);
  return projectCompletedStandardReadback(target, first, last, queue, transcript, ready);
}

// read the public display inventory only after the same native owner has settled
async function inventorySample(page, target, csrf) {
  await requireSameSession(page, csrf);
  const { children: display } = await read(page, `/api/agents/${target.agentId}/native-children`, 'standard-ralplan-public-children-read');
  const nativeChildren = await atGate('standard-ralplan-native-inventory-read', () => nativeInventory(target));
  await requireSameSession(page, csrf);
  return { display, nativeChildren, ...projectDisplayChildren(display, nativeChildren) };
}

// require the real rendered prompt group and its successful terminal rather than dashboard attention alone
async function verifyRenderedTerminal(page) {
  const group = page.locator('.agent-panel:visible .transcript-group').filter({ has: page.getByText(standardRalplanPrompt, { exact: true }) });
  const earlier = page.locator('.agent-panel:visible .transcript-earlier');
  const deadline = Date.now() + 45_000;
  let loads = 0;
  // loading earlier history is read-only and bounded by the product transcript cap
  while (Date.now() < deadline) {
    const count = await group.count();
    assert(count <= 1);
    // bind the visible exact user prompt to the rendered native success marker
    if (count === 1 && await group.isVisible()) {
      const terminal = group.locator('.transcript-group-end');
      if (await terminal.count() === 1 && await terminal.isVisible() && /^done · \d+ tool calls?/u.test(await terminal.innerText())) return;
    } else if (await earlier.isVisible() && loads < 10) {
      loads++;
      await earlier.click();
    }
    await page.waitForTimeout(500);
  }
  throw new Error('standard-ralplan-rendered-terminal');
}

// write only bounded private coordinator frames
function emit(row) {
  const text = JSON.stringify(row);
  assert(Buffer.byteLength(text) <= 16 * 1024);
  process.stdout.write(`${text}\n`);
}

// require exact supervisor acknowledgement without inferring consent from EOF
async function receive(input) {
  const row = await input.next();
  assert(!row.done && Buffer.byteLength(row.value) <= 16 * 1024);
  return JSON.parse(row.value);
}

// execute exactly one fixed standard planning turn and retain the native holder on all exits
async function run(parsed) {
  let context, page, target, csrf, fence, state, blocked;
  let gate = 'standard-ralplan-target';
  let failureHttpStatus, failureChildInventoryCounts;
  let status = 'unsafe';
  let violation = false, renderedAgentPanel = false, fenceViolation;
  const counts = { ordinaryPromptWrites: 0, slashPromptWrites: 0, questionWrites: 0, closeWrites: 0 };
  const effects = new Map();
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const input = reader[Symbol.asyncIterator]();
  // remember only the first fixed fence violation category, not a request path or payload
  const markViolation = code => { violation = true; fenceViolation ??= code; };
  // count the actual admitted request and retain its response status independently
  const effectsClean = () => !violation && effects.size === counts.ordinaryPromptWrites && [...effects.values()].every(value => value === 204);
  try {
    const binding = await loadTarget(parsed);
    target = binding.target;
    // completed-turn inspection is tied to the real saved pre-prompt admission before opening any renderer
    gate = 'standard-ralplan-completed-admission';
    const completedAdmission = parsed.inspectCompletedOnly ? await loadCompletedAdmission(binding) : undefined;
    const origin = new URL(target.baseUrl);
    gate = 'standard-ralplan-browser';
    context = await chromium.launchPersistentContext(parsed.profilePath, { headless: true, serviceWorkers: 'block', viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1, reducedMotion: 'reduce', args: ['--disable-gpu'] });
    context.setDefaultTimeout(30_000);
    context.setDefaultNavigationTimeout(30_000);
    // retain response status only, never request or session contents
    context.on('response', response => { if (effects.has(response.request())) effects.set(response.request(), response.status()); });
    context.on('requestfailed', req => { if (effects.has(req)) effects.set(req, -1); });
    await context.route('**/*', route => {
      const req = route.request(), url = new URL(req.url()), method = req.method();
      // prevent access to all unrelated origins
      if (url.origin !== origin.origin) {
        if (['about:', 'data:'].includes(url.protocol) && ['GET', 'HEAD'].includes(method)) return route.continue();
        markViolation('standard-ralplan-fence-origin');
        return route.abort('blockedbyclient');
      }
      // exclude known incidental host checks and renderer housekeeping
      const refuse = () => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"Excluded disposable qualification action"}' });
      if (method === 'GET' && ['/api/agents/updates', '/api/server/update-available'].includes(url.pathname)) return refuse();
      if (method === 'GET' || method === 'HEAD') return route.continue();
      let body;
      try {
        const raw = req.postData();
        if (raw !== null) { assert(Buffer.byteLength(raw) <= 65_536); body = req.postDataJSON(); }
      } catch { markViolation('standard-ralplan-fence-body'); return route.abort('blockedbyclient'); }
      // read-only inspection cannot admit an agent mutation even if the fence variable changes
      const decision = standardRalplanMutationPolicy(target, violation ? undefined : fence, method, url.pathname, body, url.search, csrf, req.headers()['x-csrf-token'], parsed.inspectReadyOnly === true || parsed.inspectCompletedOnly === true);
      if (decision === 'housekeeping') return refuse();
      if (decision === 'ticket') return route.continue();
      if (decision === 'ordinary') { counts.ordinaryPromptWrites++; effects.set(req, null); return route.continue(); }
      markViolation('standard-ralplan-fence-mutation');
      return route.abort('blockedbyclient');
    });
    // only the original read-only dashboard socket can be opened by this renderer
    await context.routeWebSocket(url => url.protocol !== 'ws:' || url.host !== origin.host || url.pathname !== '/ws/dashboard', socket => {
      markViolation('standard-ralplan-fence-socket');
      void socket.close({ code: 1008, reason: 'unreviewed socket blocked' });
    });
    gate = 'standard-ralplan-signed-session';
    assert(context.pages().length <= 1);
    page = context.pages()[0] ?? await context.newPage();
    await page.goto(target.baseUrl, { waitUntil: 'domcontentloaded' });
    csrf = (await signedSession(page)).csrfToken;
    const options = { page, baseUrl: target.baseUrl, csrfToken: csrf, agentId: target.agentId, threadId: target.conversationId };
    gate = 'standard-ralplan-ready-panel';
    await verifyProductAgentPanel(options);
    renderedAgentPanel = true;
    // observe the completed turn independently; this branch never enters readiness admission or the model fence
    if (parsed.inspectCompletedOnly) {
      gate = 'standard-ralplan-completed-state';
      const terminal = await completedStateSample(page, target, csrf, completedAdmission.ready);
      state = terminal.state;
      gate = 'standard-ralplan-completed-panel';
      await verifyRenderedTerminal(page);
      gate = 'standard-ralplan-completed-inventory';
      const final = await inventorySample(page, target, csrf);
      const newChildren = nativeChildDelta(completedAdmission.ready.nativeChildren, final.nativeChildren);
      gate = 'standard-ralplan-completed-revalidate';
      assert.deepEqual(await completedStateSample(page, target, csrf, completedAdmission.ready), terminal);
      assert.deepEqual(await inventorySample(page, target, csrf), final);
      assert.deepEqual(await loadTarget(parsed), binding);
      assert.deepEqual(await loadCompletedAdmission(binding), completedAdmission);
      assert(effectsClean() && counts.ordinaryPromptWrites === 0);
      gate = 'standard-ralplan-completed-park';
      await parkProductBrowser(page);
      assert(effectsClean() && counts.ordinaryPromptWrites === 0);
      // never emit the lost historical browser receipt or claim a historical submission response
      gate = 'standard-ralplan-completed-frame';
      const { display: _rawDisplay, ...inventory } = final;
      emit({ type: 'standard-ralplan-completed-inspection', agentId: target.agentId, conversationId: target.conversationId,
        receipt: { state, userIds: terminal.userIds, ...inventory, newChildren, promptSha256: createHash('sha256').update(standardRalplanPrompt).digest('hex'),
          admissionSha256: completedAdmission.sha256, observationOnly: true, historicalFinalBrowserReceiptRecovered: false,
          ...counts, mutationCount: 0, renderedAgentPanel, mutationFenceClean: true } });
      status = 'complete';
    } else {
      gate = 'standard-ralplan-ready-state';
      const baseline = await stateSample(page, target, csrf);
      state = baseline.state;
      gate = 'standard-ralplan-ready-inventory';
      const initial = await inventorySample(page, target, csrf);
      // the known public catalog gap cannot substitute for the three actual historical native roles
      assert.deepEqual(initial.nativeChildren.map(row => row.role).sort(), roles);
      gate = 'standard-ralplan-ready-state-repeat';
      assert.deepEqual(await stateSample(page, target, csrf), baseline);
      gate = 'standard-ralplan-ready-fence';
      assert(effectsClean() && counts.ordinaryPromptWrites === 0);
      gate = 'standard-ralplan-ready-park';
      await parkProductBrowser(page);
      assert(effectsClean() && counts.ordinaryPromptWrites === 0);
      gate = 'standard-ralplan-ready-frame';
      emit({ type: 'standard-ralplan-ready', agentId: target.agentId, conversationId: target.conversationId, state,
        userIds: baseline.userIds, nativeChildren: initial.nativeChildren, children: initial.children,
        publicChildInventoryComplete: initial.publicChildInventoryComplete, childInventoryCounts: initial.childInventoryCounts,
        missingPublicRoleCounts: initial.missingPublicRoleCounts, mutationCount: 0, renderedAgentPanel, mutationFenceClean: true });
      // the fixed inspection route exits before reading an acknowledgement or creating a fence
      if (parsed.inspectReadyOnly) {
        status = 'complete';
      } else {
        gate = 'standard-ralplan-supervisor';
        assert.deepEqual(await receive(input), { type: 'standard-ralplan-ready-verified' });
        // revalidate the original settled owner and actual inventory before opening the fence
        gate = 'standard-ralplan-readmission-target';
        assert.deepEqual(await loadTarget(parsed), binding);
        gate = 'standard-ralplan-readmission-panel';
        await verifyProductAgentPanel(options);
        gate = 'standard-ralplan-readmission-state';
        assert.deepEqual(await stateSample(page, target, csrf), baseline);
        gate = 'standard-ralplan-readmission-inventory';
        assert.deepEqual(await inventorySample(page, target, csrf), initial);
        gate = 'standard-ralplan-readmission-fence';
        assert(effectsClean() && counts.ordinaryPromptWrites === 0);
        gate = 'standard-ralplan-prompt';
        // the earlier finished snapshot is no evidence about the newly submitted turn
        state = undefined;
        fence = standardRalplanMutationFence(target.agentId);
        fence.stagePrompt();
        const response = await request(page, `/api/agents/${target.agentId}/prompt`, csrf, { prompt: standardRalplanPrompt });
        assert(response.status === 204 && response.text === '' && fence.completed() && effectsClean() && counts.ordinaryPromptWrites === 1);
        fence = undefined;
        gate = 'standard-ralplan-terminal';
        const terminal = await waitForStandardTerminal(() => stateSample(page, target, csrf, baseline), ms => page.waitForTimeout(ms));
        state = terminal.state;
        // a fresh actual native terminal must also be present in the rendered conversation
        await verifyRenderedTerminal(page);
        gate = 'standard-ralplan-native-children';
        const final = await inventorySample(page, target, csrf);
        const inventory = projectStandardChildInventory(initial.nativeChildren, final.nativeChildren, initial.display, final.display);
        assert.deepEqual(await stateSample(page, target, csrf, baseline), terminal);
        assert.deepEqual(await inventorySample(page, target, csrf), final);
        assert.deepEqual(await loadTarget(parsed), binding);
        assert(effectsClean() && counts.ordinaryPromptWrites === 1);
        await parkProductBrowser(page);
        emit({ type: 'standard-ralplan-complete', agentId: target.agentId, conversationId: target.conversationId,
          receipt: { state, userIds: terminal.userIds, ...inventory, promptSha256: createHash('sha256').update(standardRalplanPrompt).digest('hex'),
            ...counts, mutationCount: 1, renderedAgentPanel, mutationFenceClean: true } });
        gate = 'standard-ralplan-verification';
        assert.deepEqual(await receive(input), { type: 'standard-ralplan-verified' });
        status = 'complete';
      }
    }
  } catch (error) {
    // failures retain only the allowlisted diagnostic stage, never exception messages or values
    const diagnostic = standardReadinessDiagnostic(error, gate);
    gate = diagnostic.gate;
    failureHttpStatus = diagnostic.httpStatus;
    failureChildInventoryCounts = diagnostic.childInventoryCounts;
    // retain a bounded unexpected question observation without running any answer or cancellation path
    if (error instanceof PendingStandardQuestion) {
      gate = error.gate;
      state = error.state;
      blocked = true;
    }
  } finally {
    fence = undefined;
    reader.close();
    // close only this renderer; the native owner and any pending callback remain intact
    if (context !== undefined) {
      try { if (page !== undefined) await parkProductBrowser(page); } catch { markViolation('standard-ralplan-browser-cleanup-park'); }
      try { await context.close(); } catch { markViolation('standard-ralplan-browser-cleanup-close'); }
    }
  }
  const mutationFenceClean = effectsClean();
  const effectUnknown = !mutationFenceClean || status !== 'complete';
  if (effectUnknown) status = 'unsafe';
  const mutationCount = counts.ordinaryPromptWrites;
  // report the actual pending observation separately from completion
  if (blocked) emit({ type: 'standard-ralplan-blocked', agentId: target.agentId, conversationId: target.conversationId, state, gate,
    mutationCount, ordinaryPromptWrites: counts.ordinaryPromptWrites, mutationFenceClean });
  emit({ type: 'standard-ralplan-finished', agentId: target?.agentId ?? null, conversationId: target?.conversationId ?? null, status, state: state ?? null,
    ...counts, mutationCount, mutationFenceClean, renderedAgentPanel, effectUnknown, ...(status === 'complete' ? {} : {
      gate: fenceViolation ?? gate, ...(failureHttpStatus === undefined || violation ? {} : { httpStatus: failureHttpStatus }),
      ...(gate === 'standard-ralplan-public-native-count' && failureChildInventoryCounts !== undefined && !violation ? { childInventoryCounts: failureChildInventoryCounts } : {}) }) });
  if (status !== 'complete') process.exitCode = 1;
}

// imports are side-effect free and the driver never accepts an arbitrary operation
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { await run(parseStandardRalplanArgs(process.argv.slice(2))); }
  catch { emit({ type: 'standard-ralplan-refused', gate: 'standard-ralplan-arguments' }); process.exitCode = 1; }
}
