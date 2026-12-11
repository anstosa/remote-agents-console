// Offline controls for exact retained ownerless-claim recovery, without opening a browser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRestoreControlArgs, validateRestoreRecords, projectRestoreSession, restoreControlFence, validateRestoredInventory } from '../apps/web/e2e/stock-omx-product-restore-control-browser.mjs';

const root = '/tmp/s-000000000001';
const baseUrl = 'http://127.0.0.1:43120';
const oldUrl = 'http://127.0.0.1:43119';
const profilePath = `${root}/browser`;
const parsed = { baseUrl, profilePath };
const agentId = '11111111-1111-4111-8111-111111111111';
const conversationId = '22222222-2222-7222-8222-222222222222';
const turnId = '33333333-3333-7333-8333-333333333333';
const device = 'Disposable stock OMX qualification';
const csrfToken = 'synthetic-fixed-token-123';
const namespaces = { pid: 'pid:[1]', net: 'net:[2]', mnt: 'mnt:[3]', ipc: 'ipc:[4]' };
const uid = 1000;
const target = { schema: 'rac-stock-omx-product-session-target/v1', baseUrl, agentId, conversationId };
const session = { deviceName: device, csrfToken, active: false };

// produce synthetic original and recovered receipts without accessing any actual fixture
function records() {
  const scope = { schema: 'rac-stock-omx-probe-scope/v1', fixtureRoot: root, uid, nonce: 'a'.repeat(32), namespaces: { ...namespaces } };
  const initial = { schema: 'rac-disposable-stock-omx-product-ready/v1', nonce: scope.nonce, namespaces: { ...namespaces }, bootMode: 'initial', provider: 'stock-omx', providerSelected: true,
    instanceId: '44444444-4444-4444-8444-444444444444', bootId: 'b'.repeat(32), persistedAgentCount: 0,
    bindHost: '127.0.0.1', compiledCheckout: `${root}/rac`, home: `${root}/home`, codexHome: `${root}/codex`, workspace: `${root}/work`, tmuxSocket: `${root}/tmux/default`, baseUrl: oldUrl, port: 43119 };
  const closed = { schema: 'rac-disposable-stock-omx-product-closed/v1', nonce: scope.nonce, instanceId: initial.instanceId, bootId: initial.bootId, closed: true, remainingAgentRecords: 1, qualificationCleanupComplete: false };
  const ready = { ...initial, bootMode: 'recover', persistedAgentCount: 1, instanceId: '55555555-5555-4555-8555-555555555555', bootId: 'c'.repeat(32), baseUrl, port: 43120 };
  const recovery = { schema: 'rac-stock-omx-product-retained-controller-recovery/v1', sameNativeOwner: true, sameLoginInPlace: true, credentialsCopied: false, originalFailureNotReclassified: true,
    cancelled: { agentId, conversationId, turnId, verified: true, settled: true, outcome: 'cancelled' } };
  return [scope, initial, closed, ready, { ...target, baseUrl: oldUrl }, { ...target }, recovery];
}

// accept only the source fixed operation and private coordinates
test('rejects non-loopback origins alternate profiles and extra operation arguments', () => {
  const args = ['--base-url', baseUrl, '--profile-path', profilePath];
  assert.deepEqual(parseRestoreControlArgs(args), parsed);
  // malformed or redirected coordinates must never reach a browser
  for (const bad of [[...args, '--phase', 'close'], ['--base-url', 'http://localhost:43120', ...args.slice(2)], ['--base-url', baseUrl, '--profile-path', '/tmp/foreign/browser'], ['--base-url', `${baseUrl}/other`, ...args.slice(2)]]) assert.throws(() => parseRestoreControlArgs(bad));
});

// bind both controllers and prior cancellation to the same private native owner
test('refuses changed scope target controller boot receipt or cancellation authority', () => {
  const verify = rows => validateRestoreRecords(parsed, ...rows, namespaces, uid);
  assert.deepEqual(verify(records()), { target, turnId });
  for (const [index, key, value] of [[0, 'uid', 2000], [0,'nonce','d'.repeat(32)], [0, 'namespaces', {}], [1, 'compiledCheckout', '/foreign'], [2, 'remainingAgentRecords', 0], [2,'closed',false], [2, 'bootId', 'd'.repeat(32)], [3,'baseUrl',oldUrl], [3,'bootMode','initial'], [3,'persistedAgentCount',2], [3,'codexHome','/foreign'], [3,'instanceId','44444444-4444-4444-8444-444444444444'], [4,'agentId', '66666666-6666-4666-8666-666666666666'], [5,'conversationId',turnId], [6,'sameNativeOwner',false], [6,'sameLoginInPlace',false], [6,'credentialsCopied',true], [6,'cancelled',{ turnId }]]) {
    const rows = records(); rows[index][key] = value;
    assert.throws(() => verify(rows));
  }
});

// never take control from a currently named device or substitute a new identity
test('requires inactive ownerless original signed device before claim and same controlling device after', () => {
  assert.deepEqual(projectRestoreSession(session, false), session);
  assert.deepEqual(projectRestoreSession({ ...session, active: true, controllingDeviceName: device }, true), { ...session, active: true });
  for (const wrong of [{ ...session, active: true }, { ...session, controllingDeviceName: 'other' }, { ...session, controllingDeviceName: device }, { ...session, deviceName: 'other' }, { ...session, csrfToken: '' }, { ...session, active: false, controllingDeviceName: null }]) assert.throws(() => projectRestoreSession(wrong, false));
  assert.throws(() => projectRestoreSession({ ...session, active: true }, true));
});

// enforce only one empty own-control request with the exact signed-session csrf
test('denies all unarmed or unrelated writes and never permits a retry', () => {
  const fence = restoreControlFence();
  const permitted = () => fence.permit('POST', '/api/auth/take-control', '{}', '', csrfToken);
  assert.equal(permitted(), false);
  assert.throws(() => fence.arm({ ...session, controllingDeviceName: 'other' }));
  fence.arm(session);
  for (const [method, path, body, search, token] of [['POST','/api/auth/login','{}','','synthetic'], ['POST','/api/auth/take-control','{"deviceName":"other"}','',csrfToken], ['POST','/api/auth/take-control','{}','?extra=1',csrfToken], ['POST','/api/auth/take-control','{}','','other-token'], ['POST','/api/auth/take-control',null,'',csrfToken], ['POST',`/api/agents/${agentId}/question`,'{}','',csrfToken], ['POST',`/api/agents/${agentId}/reconnect-holder`,'{}','',csrfToken], ['DELETE',`/api/agents/${agentId}`,null,'',csrfToken], ['POST','/api/launch/hooks/trust','{}','',csrfToken]]) assert.equal(fence.permit(method,path,body,search,token),false);
  assert.equal(fence.count(),0);
  assert.equal(permitted(),true);
  assert.equal(fence.count(),1);
  assert.equal(permitted(),false);
  assert.throws(() => fence.arm(session));
  const disarmed = restoreControlFence();
  disarmed.arm(session); disarmed.disarm();
  assert.equal(disarmed.permit('POST','/api/auth/take-control','{}','',csrfToken),false);
});

// the same cancelled native conversation must survive without extra queue or question work
test('requires exact single settled native agent and retained cancelled turn identity', () => {
  const dashboard = () => ({ agents: [{ id: agentId, conversationId, kind: 'omx', transport: 'structured', attention: 'finished', structured: { lifecycle: 'live', model: { id: 'gpt-6.2-sol' } } }] });
  const queue = { prompts: [] };
  const transcript = { items: [{ kind: 'settled', id: `${turnId}:settled`, outcome: 'cancelled' }] };
  assert.equal(validateRestoredInventory(target, turnId, dashboard(), queue, transcript).settled,true);
  const foreign = dashboard(); foreign.agents[0].conversationId = turnId;
  assert.throws(() => validateRestoredInventory(target, turnId, foreign, queue, transcript));
  assert.throws(() => validateRestoredInventory(target, turnId, { agents: [] }, queue, transcript));
  assert.throws(() => validateRestoredInventory(target, turnId, dashboard(), { prompts: [{}] }, transcript));
  assert.throws(() => validateRestoredInventory(target, turnId, dashboard(), queue, { items: [] }));
  assert.throws(() => validateRestoredInventory(target, turnId, dashboard(), queue, { items: [{ ...transcript.items[0], outcome: 'done' }] }));
});
