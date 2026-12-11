// Source-only checks of the retained phase's coordinates, mutation fence and safety readback.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { parseRetainedPhaseArgs, validateRetainedTarget, projectRetainedState, retainedMutationPolicy, inspectWorkflowState } from '../apps/web/e2e/stock-omx-product-session-browser.mjs';
import { continuityMutationFence } from '../apps/web/e2e/stock-omx-product-continuity-browser.mjs';
import { approvalCases } from '../apps/web/e2e/stock-omx-product-approval-browser.mjs';

const baseUrl = 'http://127.0.0.1:43119';
const agentId = '11111111-1111-4111-8111-111111111111';
const conversationId = '22222222-2222-7222-8222-222222222222';
const target = { schema: 'rac-stock-omx-product-session-target/v1', baseUrl, agentId, conversationId };
const prefix = `/api/agents/${agentId}`;
const argv = phase => ['--base-url', baseUrl, '--profile-path', '/tmp/s-000000000001/browser', '--phase', phase];

// accept only fixed coordinates and an individual source-owned approval fixture
test('separate browser phase cannot select an arbitrary origin, profile or operation', () => {
  assert.deepEqual(parseRetainedPhaseArgs(argv('inspect')), { baseUrl, profilePath: '/tmp/s-000000000001/browser', phase: 'inspect' });
  assert.equal(parseRetainedPhaseArgs([...argv('approvals'), '--fixture-id', approvalCases[0].id]).fixtureId, approvalCases[0].id);
  for (const bad of [argv('login'), argv('arbitrary'), [...argv('inspect'), '--fixture-id', approvalCases[0].id], argv('approvals'), [...argv('approvals'), '--fixture-id', 'arbitrary']]) {
    assert.throws(() => parseRetainedPhaseArgs(bad));
  }
  for (const value of ['http://localhost:43119', 'http://127.0.0.1:43119/', 'http://127.0.0.1:65536', 'https://127.0.0.1:443']) {
    const args = argv('inspect');
    args[1] = value;
    assert.throws(() => parseRetainedPhaseArgs(args));
  }
  assert.equal(validateRetainedTarget(target, baseUrl), target);
  assert.throws(() => validateRetainedTarget({ ...target, baseUrl: 'http://127.0.0.1:43120' }, baseUrl));
  assert.throws(() => validateRetainedTarget({ ...target, extra: true }, baseUrl));
});

// a fixture request passes only the existing one-shot fence for the exact retained agent
test('retained phases admit no login, trust, launch, takeover or arbitrary mutation', () => {
  const fence = continuityMutationFence(agentId);
  const initial = fence.stageFirst();
  const decide = (method, path, body, phase = 'continuity', search = '', closeArmed = false) =>
    retainedMutationPolicy({ phase }, target, fence, method, path, body, search, closeArmed);
  assert.equal(decide('POST', '/api/auth/login', {}), 'deny');
  assert.equal(decide('POST', '/api/auth/take-control', {}), 'deny');
  assert.equal(decide('POST', '/api/launch/hooks/trust', {}), 'deny');
  assert.equal(decide('POST', '/api/agents/launch', {}), 'deny');
  assert.equal(decide('POST', '/api/dashboard/ticket', undefined), 'ticket');
  assert.equal(decide('PUT', '/api/console/theme', { theme: 'latte' }), 'housekeeping');
  assert.equal(decide('POST', `${prefix}/prompt`, initial, 'inspect'), 'deny');
  assert.equal(decide('POST', `${prefix}/question`, {}, 'inspect'), 'deny');
  assert.equal(decide('DELETE', prefix, undefined, 'inspect', '', true), 'deny');
  assert.equal(decide('POST', `${prefix}/prompt`, initial, 'continuity', '?other=yes'), 'deny');
  assert.equal(decide('POST', '/api/agents/foreign/prompt', initial), 'deny');
  assert.equal(decide('POST', `${prefix}/prompt`, { ...initial, prompt: 'arbitrary' }), 'deny');
  assert.equal(decide('POST', `${prefix}/prompt`, initial), 'ordinary');
  assert.equal(decide('POST', `${prefix}/prompt`, initial), 'deny');
  assert.equal(decide('DELETE', prefix, undefined), 'deny');
  assert.equal(decide('DELETE', prefix, undefined, 'close'), 'deny');
  assert.equal(decide('DELETE', '/api/agents/foreign', undefined, 'close', '', true), 'deny');
  assert.equal(decide('DELETE', prefix, {}, 'close', '', true), 'deny');
  assert.equal(decide('DELETE', prefix, undefined, 'close', '', true), 'close');
});

const dashboard = () => ({ agents: [{ id: agentId, conversationId, kind: 'omx', transport: 'structured', attention: 'finished',
  structured: { lifecycle: 'live', model: { id: 'gpt-6.2-sol' } } }] });
const queue = () => ({ prompts: [] });
const transcript = () => ({ items: [{ id: `${conversationId}:settled`, kind: 'settled', outcome: 'done' }] });

// only an unchanged selected live agent with real terminal, empty queue and no pending input is settled
test('readback fails closed for pending, working, reconnecting or unfamiliar agent state', () => {
  const inspect = (d, q = queue(), t = transcript()) => projectRetainedState(target, d, q, t);
  const stable = inspect(dashboard());
  assert.equal(stable.settled, true);
  assert.equal(stable.latestSettledId, `${conversationId}:settled`);
  for (const mutate of [
    d => { d.agents[0].structured.questions = [{ private: 'not emitted' }]; },
    d => { d.agents[0].attention = 'working'; },
    d => { d.agents[0].manualInputOnly = true; },
    d => { d.agents[0].structured.nativeHolderReconnect = true; },
    d => { d.agents[0].structured.compacting = true; },
    d => { d.agents[0].structured.preparing = true; },
    d => { d.agents[0].structured.steers = ['pending steer']; },
    d => { d.agents[0].hasMessageQuestion = true; },
  ]) {
    const d = dashboard();
    mutate(d);
    const observed = inspect(d);
    assert.equal(observed.settled, false);
    assert(!JSON.stringify(observed).includes('not emitted'));
  }
  assert.equal(inspect(dashboard(), { prompts: [{}] }).settled, false);
  assert.equal(inspect(dashboard(), queue(), { items: [] }).settled, false);
  assert.equal(inspect(dashboard(), queue(), { items: [{ id: 'synthetic', kind: 'settled', outcome: 'done' }] }).settled, false);
  const foreign = dashboard();
  foreign.agents[0].conversationId = agentId;
  assert.throws(() => inspect(foreign));
  assert.throws(() => inspect({ agents: [dashboard().agents[0], dashboard().agents[0]] }));
});

// isolate the diagnostic from live fixture state using one synthetic private root
test('workflow inspection binds private owner state and redacts all but fixed rejection reasons', async t => {
  const fixture = await mkdtemp(`${tmpdir()}/rac-workflow-inspect-`);
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const storeBase = `${fixture}/rac/.data/structured/stock-omx-conversations`;
  const rootId = 'root-33333333-3333-4333-8333-333333333333';
  const rootPath = `${storeBase}/stock-omx-roots/${rootId}`;
  const ownerId = 'omx-internal-owner';
  const owner = { schema: 'rac-stock-omx-owner-evidence/v1', ownerId, threadId: conversationId, lineageToken: 'private-lineage-token' };
  const state = `${rootPath}/.omx/state/sessions/${ownerId}`;
  const skill = `${state}/skill-active-state.json`;
  const mode = `${state}/deep-interview-state.json`;
  const pointer = `${rootPath}/.omx/state/session.json`;
  const storePath = `${storeBase}/stock-omx-conversations.json`;
  const log = `${rootPath}/.omx/logs/omx-${new Date().toISOString().slice(0, 10)}.jsonl`;
  await mkdir(state, { recursive: true, mode: 0o700 });
  await mkdir(`${rootPath}/.omx/logs`, { mode: 0o700 });
  const meta = await lstat(rootPath, { bigint: true });
  const record = { schema: 'rac-stock-omx-conversation/v1', phase: 'committed', preparedAgentId: agentId,
    threadId: conversationId, rootId, rootPath, rootIdentity: { device: String(meta.dev), inode: String(meta.ino), uid: Number(meta.uid) }, owner };
  // write only synthetic owner-only records
  const json = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  const snapshot = records => json(storePath, { schema: 'rac-stock-omx-conversation-store/v1', records });
  const session = { session_id: ownerId, native_session_id: conversationId, launch_lineage_token: owner.lineageToken };
  const check = gate => inspectWorkflowState(target, fixture).then(result => assert.equal(result, `phase-workflow-${gate}`));
  await snapshot([record]);
  await json(pointer, session);
  // an unproved native thread alias cannot count as internal owner state
  await mkdir(`${rootPath}/.omx/state/sessions/${conversationId}`, { mode: 0o700 });
  await json(`${rootPath}/.omx/state/sessions/${conversationId}/skill-active-state.json`, { private: 'foreign-state' });
  await check('skill-state-missing');
  await json(log, { event: 'prompt_session_provenance_rejected', reason: 'owner_env_unbound', private: 'do not emit' });
  await check('skill-state-missing:owner_env_unbound');
  await json(log, { event: 'prompt_session_provenance_rejected', reason: 'arbitrary-secret-payload' });
  await check('skill-state-missing');
  // another native thread or scope cannot count as the fixed workspace diagnostic
  const workspaceState = `${fixture}/work/.omx/state/sessions/${conversationId}`;
  const foreignState = `${fixture}/work/.omx/state/sessions/${agentId}`;
  const workspaceSkill = `${workspaceState}/skill-active-state.json`;
  const workspaceMode = `${workspaceState}/deep-interview-state.json`;
  const nativeOwner = { session_id: conversationId, thread_id: conversationId, owner_codex_session_id: conversationId };
  const nativeSkill = { skill: 'deep-interview', ...nativeOwner };
  const nativeMode = { mode: 'deep-interview', ...nativeOwner };
  await mkdir(foreignState, { recursive: true, mode: 0o700 });
  await json(`${foreignState}/skill-active-state.json`, nativeSkill);
  await json(`${foreignState}/deep-interview-state.json`, nativeMode);
  await check('skill-state-missing');
  await mkdir(workspaceState, { mode: 0o700 });
  await json(workspaceSkill, nativeSkill);
  await check('skill-state-missing');
  await json(workspaceMode, { ...nativeMode, thread_id: agentId });
  await check('skill-state-missing');
  await json(workspaceMode, nativeMode);
  await json(workspaceSkill, { ...nativeSkill, owner_codex_session_id: agentId });
  await check('skill-state-missing');
  await json(workspaceSkill, nativeSkill);
  await check('native-workspace-state-present');
  await rm(workspaceMode);
  await symlink(`${foreignState}/deep-interview-state.json`, workspaceMode);
  await check('skill-state-missing');
  await rm(workspaceMode);
  await json(workspaceMode, nativeMode);
  await chmod(workspaceMode, 0o666);
  await check('skill-state-missing');
  await chmod(workspaceMode, 0o600);
  await json(skill, { skill: 'deep-interview', private: 'do not emit' });
  await check('native-workspace-state-present');
  await rm(workspaceMode);
  await check('mode-state-missing');
  // diagnose only the distinct native alias inside the exact generated root
  const alias = `${rootPath}/.omx/state/sessions/${conversationId}`;
  const aliasSkill = `${alias}/skill-active-state.json`;
  const aliasMode = `${alias}/deep-interview-state.json`;
  const foreignAlias = `${rootPath}/.omx/state/sessions/${agentId}`;
  await mkdir(foreignAlias, { mode: 0o700 });
  await json(`${foreignAlias}/skill-active-state.json`, nativeSkill);
  await json(`${foreignAlias}/deep-interview-state.json`, nativeMode);
  await check('mode-state-missing');
  await json(aliasSkill, nativeSkill);
  await json(aliasMode, { ...nativeMode, session_id: agentId });
  await check('mode-state-missing');
  await json(aliasMode, nativeMode);
  await json(aliasSkill, { ...nativeSkill, thread_id: agentId });
  await check('mode-state-missing');
  await json(aliasSkill, nativeSkill);
  await check('native-alias-state-present');
  await rm(aliasMode);
  await symlink(`${foreignAlias}/deep-interview-state.json`, aliasMode);
  await check('mode-state-missing');
  await rm(aliasMode);
  await json(aliasMode, nativeMode);
  // a matching alias is never preferred to both internal owner files
  await json(mode, { mode: 'deep-interview' });
  await check('state-present');
  await json(workspaceMode, nativeMode);
  await check('state-present');
  // refuse any alternate or ambiguous mapping even if its files exist
  for (const wrong of [
    [record, record],
    [{ ...record, preparedAgentId: conversationId }],
    [{ ...record, threadId: agentId }],
    [{ ...record, phase: 'prepared' }],
    [{ ...record, schema: 'unknown' }],
    [{ ...record, rootId: '../escape' }],
    [{ ...record, rootPath: fixture }],
    [{ ...record, owner: { ...owner, ownerId: '../escape' } }],
    [{ ...record, owner: { ...owner, threadId: agentId } }],
  ]) {
    await snapshot(wrong);
    await check('scope-unproved');
  }
  await snapshot([record]);
  await json(pointer, { ...session, launch_lineage_token: 'wrong' });
  await check('scope-unproved');
  await json(pointer, session);
  await chmod(storePath, 0o644);
  await check('scope-unproved');
  await chmod(storePath, 0o600);
  await writeFile(storePath, 'x'.repeat(256 * 1024 + 1));
  await check('scope-unproved');
  await snapshot([record]);
  await writeFile(mode, 'not json');
  await check('scope-unproved');
  await rm(mode);
  await symlink(skill, mode);
  await check('scope-unproved');
  await rm(mode);
  await json(mode, { mode: 'deep-interview' });
  await chmod(mode, 0o666);
  await check('scope-unproved');
  await chmod(mode, 0o600);
  await writeFile(log, '{}\n'.repeat(1025));
  await check('scope-unproved');
  await writeFile(log, 'x'.repeat(256 * 1024 + 1));
  await check('scope-unproved');
});
