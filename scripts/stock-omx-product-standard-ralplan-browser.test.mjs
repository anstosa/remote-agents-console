// offline checks of the fixed standard planning-only browser phase
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { parseStandardRalplanArgs, standardRalplanPrompt, standardRalplanMutationFence, standardRalplanMutationPolicy,
  projectStandardReadback, projectNativeRolloutInventory, projectStandardChildInventory, waitForStandardTerminal,
  standardReadinessDiagnostic, validateCompletedAdmission, projectCompletedStandardReadback, nativeChildDelta } from '../apps/web/e2e/stock-omx-product-standard-ralplan-browser.mjs';
import { QuestionQualificationError } from '../apps/web/e2e/stock-omx-product-question-browser.mjs';

const baseUrl = 'http://127.0.0.1:43119';
const target = { schema: 'rac-stock-omx-product-session-target/v1', baseUrl, agentId: '11111111-1111-4111-8111-111111111111', conversationId: '22222222-2222-7222-8222-222222222222' };
const csrf = 'private-test-csrf-token';
const prefix = `/api/agents/${target.agentId}`;
const args = ['--base-url', baseUrl, '--profile-path', '/tmp/s-000000000001/browser'];
const prior = '33333333-3333-7333-8333-333333333333';
const next = '44444444-4444-7444-8444-444444444444';
const queue = { prompts: [] };

// construct the same fixed live product projection without a model or browser process
function dashboard(attention = 'finished') {
  return { agents: [{ id: target.agentId, conversationId: target.conversationId, kind: 'omx', transport: 'structured', attention,
    structured: { lifecycle: 'live', model: { id: 'gpt-6.2-sol' }, nativeCapabilities: { nativeChildrenRead: true } } }] };
}

// create only actual transcript message and settlement shapes
function transcript(extra = []) {
  return { earlier: 0, items: [{ kind: 'message', role: 'user', id: 'prior-prompt', text: 'prior advisory' },
    { kind: 'settled', id: `${prior}:settled`, outcome: 'done' }, ...extra] };
}
const newPrompt = { kind: 'message', role: 'user', id: 'new-prompt', text: standardRalplanPrompt };
const newTerminal = { kind: 'settled', id: `${next}:settled`, outcome: 'done' };
// freeze the previously completed baseline without any new prompt
const baseline = () => projectStandardReadback(target, dashboard(), dashboard(), queue, transcript());
const childRoles = ['planner', 'architect', 'critic'];

// encode private native metadata with separately bound parent and source role
function child(id, role) { return { threadId: id, parentThreadId: target.conversationId, role }; }
const old = childRoles.map((role, index) => child(`${index + 5}5555555-5555-7555-8555-555555555555`, role));
const fresh = childRoles.map((role, index) => child(`${index + 1}aaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa`, role));

// opaque display selectors can change when the native turn revision changes
function display(children, offset = 0) {
  return children.map((row, index) => ({ role: row.role, status: 'idle', key: String.fromCharCode(65 + index + offset).repeat(43),
    canInspect: true, canSelectForDisplay: true, canBecomeWritable: false, canAcceptDirectInput: false }));
}

// create a native session metadata first line for direct children and root
function metadata(row) {
  return { type: 'session_meta', payload: { id: row.threadId, cwd: '/tmp/s-000000000001/work', source: row.role === null ? 'cli' : { subagent: { thread_spawn: { parent_thread_id: row.parentThreadId, agent_role: row.role, depth: 1 } } } } };
}

test('only exact retained private coordinates and the default standard skill are selectable', () => {
  assert.deepEqual(parseStandardRalplanArgs(args), { baseUrl, profilePath: args[3] });
  assert.deepEqual(parseStandardRalplanArgs([...args, '--inspect-ready-only']), { baseUrl, profilePath: args[3], inspectReadyOnly: true });
  assert.deepEqual(parseStandardRalplanArgs([...args, '--inspect-completed-only']), { baseUrl, profilePath: args[3], inspectCompletedOnly: true });
  // arbitrary skill flags, source paths, prompts and origins never reach the driver
  for (const invalid of [[...args, '--phase', 'advisory'], [...args, '--prompt', 'anything'], [...args, '--inspect-ready-only', '--prompt'],
    [...args, '--inspect-completed-only', '--inspect-ready-only'], [...args, '--inspect-completed-only', '--turn', next],
    [...args, '--inspect-ready-only', '--inspect-ready-only'], ['--inspect-ready-only', ...args], ['--profile-path', args[3], '--base-url', baseUrl],
    [args[0], 'http://localhost:43119', ...args.slice(2)], [args[0], 'http://127.0.0.1:65536', ...args.slice(2)], [...args.slice(0, 3), '/tmp/other/browser']]) assert.throws(() => parseStandardRalplanArgs(invalid));
  assert.match(standardRalplanPrompt, /^\$ralplan Plan only /u);
  assert.equal([...standardRalplanPrompt.matchAll(/\$[a-z-]+/gu)].length, 1);
  assert(!standardRalplanPrompt.includes('--advisory') && !standardRalplanPrompt.includes('--interactive'));
  assert.match(standardRalplanPrompt, /without starting any follow-up workflow or execution/u);
  assert.match(standardRalplanPrompt, /Do not invoke any goal creation, implement the plan, write qualification.txt/u);
  assert.match(standardRalplanPrompt, /Alpha and Exact/u);
  // the independent Python supervisor binds these exact reviewed bytes
  assert.equal(createHash('sha256').update(standardRalplanPrompt).digest('hex'), '784a9fa9a4bb969c9d0a5f1ac3f18f3d42e53be406639f6ff327117fe4a8c263');
});

test('read-only readiness cannot consume a prompt authorization even if an armed fence exists', () => {
  const fence = standardRalplanMutationFence(target.agentId);
  fence.stagePrompt();
  // only the original display ticket and blocked housekeeping remain available to inspection
  const decide = (path, body) => standardRalplanMutationPolicy(target, fence, 'POST', path, body, '', csrf, csrf, true);
  assert.equal(decide(`${prefix}/prompt`, { prompt: standardRalplanPrompt }), 'deny');
  assert.equal(decide(`${prefix}/question`, { answer: 'Alpha' }), 'deny');
  assert.equal(decide('/api/auth/take-control', {}), 'deny');
  assert.equal(decide('/api/dashboard/ticket', {}), 'ticket');
  assert.equal(decide(`${prefix}/notifications/dismiss`, {}), 'housekeeping');
  assert(!fence.completed());
});

test('only the one staged literal prompt with the same signed session can cross the fence', () => {
  const fence = standardRalplanMutationFence(target.agentId);
  // exercise the actual same-session policy, not a separate synthetic prompt check
  const permit = (path, body, token = csrf, search = '', method = 'POST') => standardRalplanMutationPolicy(target, fence, method, path, body, search, csrf, token);
  const body = { prompt: standardRalplanPrompt };
  assert.equal(permit(`${prefix}/prompt`, body), 'deny');
  fence.stagePrompt();
  // no other operation may consume the one planning authorization
  for (const [path, payload] of [[`${prefix}/prompt`, { prompt: '/plan off' }], [`${prefix}/prompt`, { prompt: '$ralplan --advisory' }],
    [`${prefix}/prompt`, { prompt: '$ultragoal' }], [`${prefix}/prompt`, { prompt: standardRalplanPrompt, command: 'extra' }], [`${prefix}/question`, { answer: 'Alpha' }],
    [`${prefix}/goal`, {}], [`${prefix}/cancel`, {}], ['/api/auth/login', {}], ['/api/auth/take-control', {}], ['/api/agents/launch', {}], ['/api/launch/hooks/trust', {}]]) assert.equal(permit(path, payload), 'deny');
  assert.equal(permit(`${prefix}/prompt`, body, 'foreign-csrf'), 'deny');
  assert.equal(permit(`${prefix}/prompt`, body, csrf, '?extra=1'), 'deny');
  assert.equal(permit(prefix, undefined, csrf, '', 'DELETE'), 'deny');
  assert.equal(permit('/api/dashboard/ticket', {}), 'ticket');
  assert.equal(permit(`${prefix}/notifications/dismiss`, {}), 'housekeeping');
  assert.equal(permit(`${prefix}/prompt`, body), 'ordinary');
  assert(fence.completed());
  assert.equal(permit(`${prefix}/prompt`, body), 'deny');
  assert.throws(() => fence.stagePrompt());
});

test('terminal proof requires exact fresh user prompt and one fresh native terminal across stable reads', async () => {
  const initial = baseline();
  assert(initial.state.settled);
  const good = transcript([newPrompt, newTerminal]);
  // stale dashboard and transcript snapshots are not fresh settlement proof
  assert.equal(projectStandardReadback(target, dashboard(), dashboard(), queue, transcript(), initial), undefined);
  assert.equal(projectStandardReadback(target, dashboard('working'), dashboard(), queue, good, initial), undefined);
  assert.equal(projectStandardReadback(target, dashboard(), dashboard(), queue, transcript([newPrompt]), initial), undefined);
  const completed = projectStandardReadback(target, dashboard(), dashboard(), queue, good, initial);
  assert.equal(completed.state.latestSettledId, newTerminal.id);
  assert.deepEqual(completed.userIds, ['prior-prompt', 'new-prompt']);
  // bounded machine retries cannot swallow a foreign identity or invent a terminal
  let reads = 0, pauses = 0;
  assert.deepEqual(await waitForStandardTerminal(async () => ++reads === 1 ? undefined : completed, async () => { pauses++; }), completed);
  assert.equal(reads, 2);
  assert.equal(pauses, 1);
  await assert.rejects(waitForStandardTerminal(async () => { throw new Error('foreign'); }, async () => assert.fail('must not retry')), /foreign/u);
});

test('terminal projection refuses replay, replacement, non-success, queue, active goal or unexpected question', () => {
  const initial = baseline();
  const good = transcript([newPrompt, newTerminal]);
  // refuse any mutation or unproved terminal projection from the sampled owner
  const project = (value = good, first = dashboard(), last = dashboard(), q = queue) => projectStandardReadback(target, first, last, q, value, initial);
  // a different prompt or additional native terminal cannot satisfy the new turn witness
  for (const bad of [transcript([{ ...newPrompt, text: '$ralplan fake' }, newTerminal]), transcript([newPrompt, { ...newPrompt, id: 'replay' }, newTerminal]),
    transcript([newTerminal, newPrompt]), transcript([newPrompt, { ...newTerminal, outcome: 'failed' }]), transcript([newPrompt, newTerminal, { ...newTerminal, id: `${target.conversationId}:settled` }]),
    { ...good, earlier: 1 }, { ...good, items: good.items.slice(1) }]) assert.throws(() => project(bad));
  const foreign = dashboard(); foreign.agents[0].conversationId = target.agentId;
  assert.throws(() => project(good, foreign));
  assert.throws(() => project(good, dashboard(), dashboard(), { prompts: [{}] }));
  const goal = dashboard(); goal.agents[0].structured.goal = { status: 'active' };
  assert.throws(() => project(good, goal));
  const question = dashboard('question'); question.agents[0].structured.questions = [{ id: 'native-pending', detail: 'private' }];
  assert.throws(() => project(good, question), error => error.gate === 'standard-ralplan-unexpected-question' && error.state.pendingQuestionCount === 1 && !JSON.stringify(error.state).includes('private'));
});

test('native children are three fresh actual private ids, not a role label or unstable public selector', () => {
  const root = { threadId: target.conversationId, parentThreadId: null, role: null };
  const before = projectNativeRolloutInventory(target, [metadata(root), ...old.map(metadata)]);
  const after = projectNativeRolloutInventory(target, [metadata(root), ...old.map(metadata), ...fresh.map(metadata)]);
  const allVisible = projectStandardChildInventory(before, after, display(old), display([...old, ...fresh], 10));
  assert.deepEqual(allVisible.newChildren, [...fresh].sort((a, b) => a.threadId.localeCompare(b.threadId)));
  assert.equal(allVisible.publicChildInventoryComplete, true);
  assert.deepEqual(allVisible.missingPublicRoleCounts, { planner: 0, architect: 0, critic: 0, other: 0 });
  // display keys alone can neither replace an old native id nor prove three roles completed
  assert.throws(() => projectStandardChildInventory(before, after.slice(1), display(old), display([...old, ...fresh], 10)));
  assert.throws(() => projectStandardChildInventory(before, after, display(old), display([...old, ...fresh], 10).map((row, index) => index === 5 ? { ...row, status: 'active' } : row)));
  assert.throws(() => projectStandardChildInventory(before, after, display(old), display([...old, ...fresh], 10).map((row, index) => index === 5 ? { ...row, canBecomeWritable: true } : row)));
  assert.throws(() => projectNativeRolloutInventory(target, [metadata(root), metadata(root)]));
  const ambiguous = metadata(fresh[0]); ambiguous.payload.parent_thread_id = target.agentId;
  assert.throws(() => projectNativeRolloutInventory(target, [metadata(root), ambiguous]));
});

test('readiness reports bounded specific refusal gates without exposing private assertion or renderer text', () => {
  const fallback = 'standard-ralplan-ready-state';
  // an arbitrary exception or unknown helper gate cannot leak any message or field values
  assert.deepEqual(standardReadinessDiagnostic(new Error('private raw response'), fallback), { gate: fallback });
  assert.deepEqual(standardReadinessDiagnostic(new QuestionQualificationError('private raw panel values', 403), fallback), { gate: fallback });
  assert.deepEqual(standardReadinessDiagnostic(new QuestionQualificationError('question-panel-dashboard-http', 409), fallback),
    { gate: 'standard-ralplan-question-panel-dashboard-http', httpStatus: 409 });
  // the projected readiness errors distinguish history, owner, mode and terminal failures
  const wrongMode = dashboard(); wrongMode.agents[0].structured.collaborationMode = { mode: 'plan' };
  const noCapability = dashboard(); noCapability.agents[0].structured.nativeCapabilities.nativeChildrenRead = false;
  const cases = [
    [{ ...transcript(), earlier: 1 }, dashboard(), 'standard-ralplan-history-bound'],
    [transcript([{ ...newPrompt, id: 'prior-prompt' }]), dashboard(), 'standard-ralplan-user-identities'],
    [transcript([newPrompt]), dashboard(), 'standard-ralplan-baseline-prompt-replayed'],
    [transcript(), dashboard('working'), 'standard-ralplan-baseline-unsettled'],
    [transcript(), wrongMode, 'standard-ralplan-owner-mode'],
    [transcript(), noCapability, 'standard-ralplan-owner-child-capability'],
  ];
  // every diagnostic keeps the actual admission refusal intact
  for (const [history, first, gate] of cases) {
    assert.throws(() => projectStandardReadback(target, first, dashboard(), queue, history), error => {
      assert.deepEqual(standardReadinessDiagnostic(error, fallback), { gate });
      return true;
    });
  }
  const root = { threadId: target.conversationId, parentThreadId: null, role: null };
  assert.throws(() => projectNativeRolloutInventory(target, [metadata(root), metadata(root)]), /standard-ralplan-native-rollout-identity/u);
  const inventory = projectNativeRolloutInventory(target, [metadata(root), ...old.map(metadata)]);
  assert.throws(() => projectStandardChildInventory(inventory, inventory, [...display(old), ...display(old, 10)], display(old)), /standard-ralplan-public-native-count/u);
});

test('excess-child diagnostics reveal only fixed bounded role counts and preserve refusal', () => {
  const root = { threadId: target.conversationId, parentThreadId: null, role: null };
  const inventory = projectNativeRolloutInventory(target, [metadata(root), ...old.map(metadata)]);
  const privateValue = 'sensitive-role-or-selector';
  const fallback = 'standard-ralplan-ready-inventory';
  // excess public rows cannot become a successful native planning proof
  const rows = [{ role: 'planner', key: privateValue }, { role: privateValue, key: privateValue },
    { role: 'critic', key: privateValue }, { role: 'architect', key: privateValue }];
  assert.throws(() => projectStandardChildInventory(inventory, inventory, rows, display(old)), error => {
    const diagnostic = standardReadinessDiagnostic(error, fallback);
    assert.deepEqual(diagnostic, { gate: 'standard-ralplan-public-native-count', childInventoryCounts: {
      publicCount: 4, nativeCount: 3, publicRoles: { planner: 1, architect: 1, critic: 1, other: 1 },
      nativeRoles: { planner: 1, architect: 1, critic: 1, other: 0 } } });
    assert(!JSON.stringify(diagnostic).includes(privateValue));
    return true;
  });
  // a larger private inventory cannot leak even its actual count through this diagnostic
  assert.throws(() => projectStandardChildInventory(Array.from({ length: 33 }, () => old[0]), [], [], []), error => {
    assert.deepEqual(standardReadinessDiagnostic(error, fallback), { gate: 'standard-ralplan-public-native-count' });
    return true;
  });
  // same-count malformed children retain their own gate with no inventory diagnostic
  assert.throws(() => projectStandardChildInventory(inventory, inventory, rows.slice(0, 3), display(old)), error => {
    assert.deepEqual(standardReadinessDiagnostic(error, fallback), { gate: 'standard-ralplan-public-child-identity' });
    return true;
  });
});

test('an omitted public catalog remains an explicit product gap and cannot replace the genuine native inventory', () => {
  const root = { threadId: target.conversationId, parentThreadId: null, role: null };
  const before = projectNativeRolloutInventory(target, [metadata(root), ...old.map(metadata)]);
  const after = projectNativeRolloutInventory(target, [metadata(root), ...old.map(metadata), ...fresh.map(metadata)]);
  const gap = projectStandardChildInventory(before, after, [], []);
  // preserve actual zero public rows while proving the independent fresh child identities
  assert.deepEqual(gap.children, []);
  assert.equal(gap.publicChildInventoryComplete, false);
  assert.deepEqual(gap.childInventoryCounts, { publicCount: 0, nativeCount: 6,
    publicRoles: { planner: 0, architect: 0, critic: 0, other: 0 }, nativeRoles: { planner: 2, architect: 2, critic: 2, other: 0 } });
  assert.deepEqual(gap.missingPublicRoleCounts, { planner: 2, architect: 2, critic: 2, other: 0 });
  assert.deepEqual(gap.newChildren, [...fresh].sort((a, b) => a.threadId.localeCompare(b.threadId)));
  // a partial but valid role subset reports only genuine observed public rows and the remaining gap
  const partial = projectStandardChildInventory(before, after, display(old.slice(0, 1)), display([fresh[0], fresh[2]], 10));
  assert.equal(partial.publicChildInventoryComplete, false);
  assert.equal(partial.children.length, 2);
  assert.deepEqual(partial.missingPublicRoleCounts, { planner: 1, architect: 2, critic: 1, other: 0 });
  // a public omission never permits a dropped old identity, missing fresh role or contradictory visible role
  assert.throws(() => projectStandardChildInventory(before.slice(1), after, [], []));
  assert.throws(() => projectStandardChildInventory(before, after.slice(1), [], []));
  assert.throws(() => projectStandardChildInventory(before, after.slice(0, -1), [], []));
  assert.throws(() => projectStandardChildInventory(before, after, display([old[0], old[0]]), []), /standard-ralplan-public-native-roles/u);
  assert.throws(() => projectStandardChildInventory(before, after, [], display([fresh[0], fresh[0], fresh[0]], 10)), /standard-ralplan-public-native-roles/u);
  // an incomplete set with malformed, active or duplicate handles is not a valid catalog gap
  assert.throws(() => projectStandardChildInventory(before, after, [], [{ ...display(fresh)[0], status: 'active' }]), /standard-ralplan-public-child-unsettled/u);
  assert.throws(() => projectStandardChildInventory(before, after, [], [display(fresh)[0], display(fresh)[0]]), /standard-ralplan-public-child-duplicate/u);
});

const completedPrior = '01a263e3-fa54-7ff0-b936-52eba2b265cd:settled';
const completedTurn = '01a2658f-7a36-7ea2-8ffc-4a9ab06f0f1d:settled';
const nonce = 'a'.repeat(32);

// represent only the actually stored pre-prompt readiness fields; no historical terminal-id list exists
function completedAdmission() {
  const history = transcript();
  history.items[1].id = completedPrior;
  const baseline = projectStandardReadback(target, dashboard(), dashboard(), queue, history);
  return { schema: 'rac-stock-omx-product-standard-ralplan-admission/v1', nonce, agentId: target.agentId, conversationId: target.conversationId,
    planOnly: true, priorCoordinatorExitObserved: true, legacyFifoLocksHeld: true, priorAdvisoryRawModeAndTrackerArchived: true,
    exactPromptSha256: createHash('sha256').update(standardRalplanPrompt).digest('hex'),
    priorFrontier: { rolloutCount: 302, rolloutBytes: 65_536, rolloutDigest: `sha256:${'a'.repeat(64)}`, rolloutRawDigest: 'b'.repeat(64) },
    browserReady: { type: 'standard-ralplan-ready', agentId: target.agentId, conversationId: target.conversationId,
      state: baseline.state, userIds: baseline.userIds, mutationCount: 0, renderedAgentPanel: true, mutationFenceClean: true,
      nativeChildren: old, children: [], publicChildInventoryComplete: false,
      childInventoryCounts: { publicCount: 0, nativeCount: 3, publicRoles: { planner: 0, architect: 0, critic: 0, other: 0 },
        nativeRoles: { planner: 1, architect: 1, critic: 1, other: 0 } },
      missingPublicRoleCounts: { planner: 1, architect: 1, critic: 1, other: 0 } } };
}

// project the exact current prompt and known native terminal after the stored original frontier
function completedHistory(extra = []) {
  const value = transcript([newPrompt, { ...newTerminal, id: completedTurn }, ...extra]);
  value.items[1].id = completedPrior;
  return value;
}

test('completed inspection admits only the real pre-prompt admission shape and never needs an invented old receipt', () => {
  const value = completedAdmission();
  assert.equal(validateCompletedAdmission(value, target, nonce), value.browserReady);
  // admission identity, prompt bytes, original role inventory and settled history remain mandatory
  for (const patch of [{ nonce: 'foreign' }, { agentId: 'foreign' }, { conversationId: 'foreign' }, { exactPromptSha256: '1'.repeat(64) },
    { planOnly: false }, { priorAdvisoryRawModeAndTrackerArchived: false }, { priorFrontier: {} }]) {
    assert.throws(() => validateCompletedAdmission({ ...value, ...patch }, target, nonce));
  }
  // the actual structured rollout digest uses the canonical prefixed format while raw bytes use plain hex
  assert.throws(() => validateCompletedAdmission({ ...value, priorFrontier: { ...value.priorFrontier, rolloutDigest: 'a'.repeat(64) } }, target, nonce));
  assert.throws(() => validateCompletedAdmission({ ...value, priorFrontier: { ...value.priorFrontier, rolloutRawDigest: `sha256:${'b'.repeat(64)}` } }, target, nonce));
  for (const patch of [{ mutationCount: 1 }, { state: { ...value.browserReady.state, latestSettledId: completedTurn } },
    { nativeChildren: old.slice(1) }, { nativeChildren: [...old.slice(1), old[1]] }, { userIds: ['duplicate', 'duplicate'] },
    { publicChildInventoryComplete: true }, { missingPublicRoleCounts: { planner: 0, architect: 0, critic: 0, other: 0 } }]) {
    assert.throws(() => validateCompletedAdmission({ ...value, browserReady: { ...value.browserReady, ...patch } }, target, nonce));
  }
});

test('completed observation binds exactly one actual prompt and exact known native terminal after the stored prior terminal', () => {
  const admission = completedAdmission();
  const ready = validateCompletedAdmission(admission, target, nonce);
  const value = completedHistory();
  const observation = projectCompletedStandardReadback(target, dashboard(), dashboard(), queue, value, ready);
  assert.equal(observation.state.latestSettledId, completedTurn);
  assert.deepEqual(observation.userIds, [...ready.userIds, newPrompt.id]);
  assert.equal(observation.ordinaryPromptWrites, undefined);
  assert.equal(observation.historicalFinalBrowserReceiptRecovered, undefined);
  // stale, extra, replayed or reordered content cannot be treated as the observed completed turn
  const bad = [completedHistory([{ ...newPrompt, id: 'replay' }]), completedHistory([{ ...newTerminal, id: `${next}:settled` }]),
    { ...value, items: value.items.slice(0, -1) }, { ...value, items: value.items.slice(0, -2) },
    { ...value, items: [{ ...value.items[0], id: 'foreign-id' }, ...value.items.slice(1)] },
    { ...value, items: [{ ...value.items[0], text: standardRalplanPrompt }, ...value.items.slice(1)] },
    { ...value, items: [value.items[0], value.items[1], { ...newTerminal, id: `${prior}:settled` }, ...value.items.slice(2)] },
    { ...value, items: [...value.items.slice(0, -1), { ...value.items.at(-1), outcome: 'cancelled' }] }, { ...value, earlier: 1 }];
  for (const history of bad) assert.throws(() => projectCompletedStandardReadback(target, dashboard(), dashboard(), queue, history, ready));
  assert.throws(() => projectCompletedStandardReadback(target, dashboard('working'), dashboard(), queue, value, ready));
  // private identity delta still requires every old role plus all three fresh native children
  const after = [...old, ...fresh];
  assert.deepEqual(nativeChildDelta(ready.nativeChildren, after), fresh);
  assert.throws(() => nativeChildDelta(ready.nativeChildren, [...after.slice(1), fresh[0]]));
});
