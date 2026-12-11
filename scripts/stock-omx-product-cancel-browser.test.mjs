// Offline checks only; no browser profile, native agent, account or real listener is accessed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCancellationArgs, cancellationFence, projectCancellationPending, pendingCancellationTurn, verifyCancellationTerminal, cancelResponseOk, validateRecoveredCancellationRecords, cancellationTracePaths, combineRecoveredCancellationTrace } from '../apps/web/e2e/stock-omx-product-cancel-browser.mjs';

const baseUrl = 'http://127.0.0.1:43119';
const agentId = '11111111-1111-4111-8111-111111111111';
const conversationId = '22222222-2222-7222-8222-222222222222';
const previous = '33333333-3333-7333-8333-333333333333';
const turnId = '44444444-4444-7444-8444-444444444444';
const questionId = `codex-question-${'a'.repeat(32)}`;
const target = { schema: 'rac-stock-omx-product-session-target/v1', baseUrl, agentId, conversationId };
const prefix = `/api/agents/${agentId}`;
const args = ['--base-url', baseUrl, '--profile-path', '/tmp/s-000000000001/browser'];
const dashboard = () => ({ agents: [{ id: agentId, conversationId, kind: 'omx', transport: 'structured', attention: 'question',
  structured: { lifecycle: 'live', model: { id: 'gpt-6.2-sol' }, questions: [{ id: questionId, source: 'structured', nativeFields: [
    { id: 'marker', header: 'Workflow marker', isSecret: false, isOther: false, question: 'Which marker?', options: [{ label: 'Alpha', description: '' }, { label: 'Beta', description: '' }] },
  ] }] } }] });
const queue = { prompts: [] };
const transcript = { items: [{ kind: 'settled', id: `${previous}:settled`, outcome: 'done' }] };
const trace = () => [{ kind: 'turn', threadId: conversationId, turnId: previous, status: 'completed' }, ...[
  ['started', 'running'], ['completed', 'completed'],
].map(([phase, status]) => ({ kind: 'hook', threadId: conversationId, turnId, event: 'userPromptSubmit', phase, status, runId: 'run', sourcePathDigest: 'b'.repeat(64), displayOrder: 0 }))];

const recoveredArgs = [...args, '--mode', 'recovered', '--expected-turn-id', turnId];
const fixtureRoot = '/tmp/s-000000000001';
const namespaces = { pid: 'pid:[1]', net: 'net:[2]', mnt: 'mnt:[3]', ipc: 'ipc:[4]' };
const uid = 1000;

// construct only synthetic receipt objects
function recoveredRecords() {
  const scope = { schema: 'rac-stock-omx-probe-scope/v1', fixtureRoot, uid, nonce: 'a'.repeat(32), namespaces: { ...namespaces } };
  const oldUrl = 'http://127.0.0.1:43118';
  const initial = { schema: 'rac-disposable-stock-omx-product-ready/v1', nonce: scope.nonce, namespaces: { ...namespaces }, bootMode: 'initial', provider: 'stock-omx', providerSelected: true,
    instanceId: '55555555-5555-4555-8555-555555555555', bootId: 'b'.repeat(32), persistedAgentCount: 0, bindHost: '127.0.0.1',
    compiledCheckout: `${fixtureRoot}/rac`, home: `${fixtureRoot}/home`, codexHome: `${fixtureRoot}/codex`, workspace: `${fixtureRoot}/work`, tmuxSocket: `${fixtureRoot}/tmux/default`, baseUrl: oldUrl, port: 43118 };
  const closed = { schema: 'rac-disposable-stock-omx-product-closed/v1', nonce: scope.nonce, instanceId: initial.instanceId, bootId: initial.bootId, closed: true, remainingAgentRecords: 1, qualificationCleanupComplete: false };
  const ready = { ...initial, bootMode: 'recover', persistedAgentCount: 1, instanceId: '66666666-6666-4666-8666-666666666666', bootId: 'c'.repeat(32), baseUrl, port: 43119 };
  const recovery = { schema: 'rac-stock-omx-product-retained-controller-recovery/v1', sameNativeOwner: true, sameLoginInPlace: true, credentialsCopied: false, originalFailureNotReclassified: true,
    cancelled: { agentId, conversationId, turnId: previous, verified: true, settled: true, outcome: 'cancelled' } };
  return [scope, initial, closed, ready, { ...target, baseUrl: oldUrl }, { ...target }, recovery];
}

// the helper can target only the fixed isolated profile and loopback origin
test('rejects arbitrary origins profiles extra arguments and malformed target ids', () => {
  assert.deepEqual(parseCancellationArgs(args), { baseUrl, profilePath: args[3] });
  for (const wrong of [[], [...args, '--phase', 'close'], ['--base-url', 'http://localhost:43119', ...args.slice(2)], ['--base-url', baseUrl, '--profile-path', '/tmp/other/browser'], ['--base-url', baseUrl + '/path', ...args.slice(2)]]) {
    assert.throws(() => parseCancellationArgs(wrong));
  }
  assert.throws(() => cancellationFence({ ...target, agentId: 'foreign' }));
  assert.throws(() => cancellationFence({ ...target, conversationId: '../foreign' }));
});

// close the recovered CLI to one explicit turn and the two fixed trace paths
test('requires a recovered controller selector and exact expected native turn uuid', () => {
  const parsed = parseCancellationArgs(recoveredArgs);
  assert.deepEqual(parsed, { baseUrl, profilePath: args[3], mode: 'recovered', expectedTurnId: turnId });
  for (const bad of [
    [...args, '--mode', 'recovered'], [...args, '--expected-turn-id', turnId],
    [...args, '--mode', 'initial', '--expected-turn-id', turnId],
    [...args, '--mode', 'recovered', '--expected-turn-id', 'invalid'],
    [...args, '--mode', 'recovered', '--expected-turn-id', turnId, '--trace-path', '/tmp/foreign.jsonl'],
    [...args, '--expected-turn-id', turnId, '--mode', 'recovered'],
  ]) assert.throws(() => parseCancellationArgs(bad));
  assert.deepEqual(cancellationTracePaths(parseCancellationArgs(args)), [`${fixtureRoot}/evidence/product-lifecycle-initial.jsonl`]);
  assert.deepEqual(cancellationTracePaths(parsed), [`${fixtureRoot}/evidence/product-lifecycle-initial.jsonl`, `${fixtureRoot}/evidence/product-lifecycle-recover.jsonl`]);
  for (const wrong of [{ mode: 'initial', expectedTurnId: turnId }, { mode: 'unknown' }, { mode: 'recovered' }, { expectedTurnId: turnId }]) assert.throws(() => cancellationTracePaths(wrong));
});

// use the existing verified controller recovery receipt without accepting stale or foreign ownership
test('requires the original closed controller and the exact same recovered conversation', () => {
  const parsed = parseCancellationArgs(recoveredArgs);
  const verify = (records, selection = parsed) => validateRecoveredCancellationRecords(selection, ...records, namespaces, uid);
  assert.deepEqual(verify(recoveredRecords()), { target, priorTurnId: previous });
  assert.throws(() => verify(recoveredRecords(), { ...parsed, expectedTurnId: previous }));
  assert.throws(() => verify(recoveredRecords(), parseCancellationArgs(args)));
  for (const [index, key, value] of [
    [0, 'namespaces', {}], [0, 'uid', 2000], [1, 'nonce', 'd'.repeat(32)],
    [2, 'closed', false], [2, 'remainingAgentRecords', 0], [2, 'bootId', 'd'.repeat(32)],
    [3, 'provider', 'foreign'], [3, 'bootMode', 'initial'], [3, 'baseUrl', 'http://127.0.0.1:43118'],
    [4, 'conversationId', previous], [5, 'agentId', previous], [6, 'sameLoginInPlace', false],
    [6, 'credentialsCopied', true], [6, 'cancelled', { turnId: previous }],
  ]) {
    const records = recoveredRecords(); records[index][key] = value;
    assert.throws(() => verify(records));
  }
});

// no unarmed request or broad mutation can use the one-shot cancellation slot
test('admits exactly one empty cancel for the selected agent and no other mutation', () => {
  const fence = cancellationFence(target);
  assert.equal(fence.permit('POST', `${prefix}/cancel`, null), false);
  fence.arm();
  for (const [method, path, raw, search] of [
    ['DELETE', prefix, null], ['POST', `${prefix}/question`, '{}'], ['POST', `${prefix}/prompt`, '{}'],
    ['POST', '/api/auth/login', '{}'], ['POST', '/api/launch/hooks/trust', '{}'], ['POST', '/api/dashboard/ticket', null],
    ['POST', '/api/agents/foreign/cancel', null], ['POST', `${prefix}/cancel`, '{}'], ['POST', `${prefix}/cancel`, null, '?x=1'],
    ['PUT', `${prefix}/cancel`, null],
  ]) assert.equal(fence.permit(method, path, raw, search), false);
  assert.equal(fence.count(), 0);
  assert.equal(fence.permit('POST', `${prefix}/cancel`, null), true);
  assert.equal(fence.count(), 1);
  assert.equal(fence.permit('POST', `${prefix}/cancel`, null), false);
  assert.throws(() => fence.arm());
  const disarmed = cancellationFence(target);
  disarmed.arm(); disarmed.disarm();
  assert.equal(disarmed.permit('POST', `${prefix}/cancel`, null), false);
});

// a prior retained question is eligible only if it is the expected first ordinary interview round
test('rejects foreign ambiguous permission missing and unsettled queued question states', () => {
  const pending = projectCancellationPending(target, dashboard(), queue, transcript);
  assert.equal(pending.questionId, questionId);
  assert(!JSON.stringify(pending).includes('Which marker?'));
  for (const mutate of [
    d => { d.agents.push(d.agents[0]); }, d => { d.agents[0].conversationId = previous; },
    d => { d.agents[0].structured.questions[0].permission = true; }, d => { d.agents[0].structured.questions[0].expiresAt = 123; },
    d => { d.agents[0].structured.questions = []; }, d => { d.agents[0].structured.questions[0].id = 'unproved'; },
    d => { d.agents[0].structured.questions[0].nativeFields[0].id = 'foreign'; },
    d => { d.agents[0].structured.questions[0].nativeFields[0].isSecret = true; },
    d => { d.agents[0].structured.nativeHolderReconnect = true; }, d => { d.agents[0].structured.compacting = true; },
    d => { d.agents[0].structured.steers = ['pending']; }, d => { d.agents[0].attention = 'finished'; },
  ]) {
    const d = dashboard(); mutate(d);
    assert.throws(() => projectCancellationPending(target, d, queue, transcript));
  }
  assert.throws(() => projectCancellationPending(target, dashboard(), { prompts: [{}] }, transcript));
  assert.throws(() => projectCancellationPending(target, dashboard(), queue, { items: [] }));
});

// require one selected native hook run after the last known native terminal
test('refuses missing changed unrelated or ambiguous native active turn proof', () => {
  const pending = projectCancellationPending(target, dashboard(), queue, transcript);
  assert.equal(pendingCancellationTurn(trace(), target, pending), turnId);
  for (const mutate of [
    rows => rows.pop(), rows => rows.push(rows[2]), rows => { rows[1].threadId = previous; },
    rows => { rows[1].runId = 'foreign'; }, rows => { rows[1].turnId = previous; }, rows => { rows[2].status = 'failed'; },
    rows => { rows[0].turnId = turnId; }, rows => { rows[1].sourcePathDigest = 'bad'; },
    rows => rows.push({ kind: 'turn', threadId: conversationId, turnId, status: 'completed' }),
  ]) {
    const rows = trace(); mutate(rows);
    assert.throws(() => pendingCancellationTurn(rows, target, pending));
  }
});

// neither a different pending turn nor shifted controller evidence may satisfy the new authorization
test('binds recovered hook rows to the selected turn and original interrupted terminal', () => {
  const pending = projectCancellationPending(target, dashboard(), queue, { items: [{ ...transcript.items[0], outcome: 'cancelled' }] });
  const initial = [{ ...trace()[0], status: 'interrupted' }];
  const recovered = trace().slice(1);
  const combine = (before = initial, current = recovered, expected = turnId) => combineRecoveredCancellationTrace(before, current, target, previous, expected);
  const rows = combine();
  assert.deepEqual(rows, [...initial, ...recovered]);
  assert.equal(pendingCancellationTurn(rows, target, pending, turnId), turnId);
  assert.throws(() => pendingCancellationTurn(rows, target, pending, previous));
  assert.throws(() => combine([], recovered));
  assert.throws(() => combine(initial, []));
  assert.throws(() => combine([{ ...initial[0], status: 'completed' }]));
  assert.throws(() => combine([{ ...initial[0], turnId }]));
  assert.throws(() => combine([...initial, recovered[0]], recovered.slice(1)));
  assert.throws(() => combine(initial, [...recovered, { ...recovered[0], threadId: previous }]));
  assert.throws(() => combine(initial, recovered, previous));
  assert.throws(() => combine(initial, recovered, conversationId));
  assert.throws(() => combine(Array(256).fill(initial[0]), recovered));
  const terminal = { kind: 'turn', threadId: conversationId, turnId, status: 'interrupted' };
  const state = { agentId, conversationId, settled: true, latestSettledId: `${turnId}:settled`, latestSettledOutcome: 'cancelled' };
  assert.doesNotThrow(() => verifyCancellationTerminal(rows, combine(initial, [...recovered, terminal]), target, turnId, state, [], []));
  assert.throws(() => combine(initial, [...recovered, { ...terminal, turnId: previous }]));
});

// do not equate a successful HTTP response with completed native cancellation
test('requires exactly the cancelled selected terminal with prior trace and user prompts unchanged', () => {
  const before = trace();
  const terminal = { kind: 'turn', threadId: conversationId, turnId, status: 'interrupted' };
  const after = [...before, terminal];
  const state = { agentId, conversationId, settled: true, latestSettledId: `${turnId}:settled`, latestSettledOutcome: 'cancelled' };
  const users = ['user1'];
  const verify = (rows = after, current = state, userIds = users) => verifyCancellationTerminal(before, rows, target, turnId, current, users, userIds);
  assert.doesNotThrow(() => verify());
  for (const row of [{ ...terminal, status: 'completed' }, { ...terminal, threadId: previous }, { ...terminal, turnId: previous }]) assert.throws(() => verify([...before,row]));
  assert.throws(() => verify(before));
  assert.throws(() => verify([...after, terminal]));
  assert.throws(() => verify([{ ...before[0], status: 'changed' }, ...after.slice(1)]));
  assert.throws(() => verify(after, { ...state, settled: false }));
  assert.throws(() => verify(after, { ...state, latestSettledOutcome: 'done' }));
  assert.throws(() => verify(after, state, [...users, 'new-user']));
  assert.equal(cancelResponseOk({ status: 200, text: '{"steers":[]}' }), true);
  assert.equal(cancelResponseOk({ status: 204, text: '' }), true);
  for (const response of [{ status: 409, text: '' }, { status: 200, text: '{"steers":["unexpected"]}' }, { status: 200, text: 'invalid' }, { status: 204, text: 'unexpected' }]) assert.equal(cancelResponseOk(response), false);
});

// standing failed-attempt cleanup does not discard history or make another unresolved turn eligible
test('sealed prior recovered attempts may precede the exact failed pending turn', () => {
  const initial = [{ ...trace()[0], status: 'interrupted' }];
  const earlier = '55555555-5555-7555-8555-555555555555';
  const prefix = trace().slice(1).map(row => ({ ...row, turnId: earlier }));
  prefix.push({ kind: 'turn', threadId: conversationId, turnId: earlier, status: 'interrupted' });
  const active = trace().slice(1);
  assert.deepEqual(combineRecoveredCancellationTrace(initial, [...prefix, ...active], target, previous, turnId), [...initial, ...prefix, ...active]);
  assert.throws(() => combineRecoveredCancellationTrace(initial, [...prefix.slice(0, -1), ...active], target, previous, turnId));
  assert.throws(() => combineRecoveredCancellationTrace(initial, [...prefix, ...active, prefix[0]], target, previous, turnId));
});
