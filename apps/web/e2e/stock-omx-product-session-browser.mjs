// Run a closed qualification phase on an already authenticated disposable browser profile.
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { blockedStockQualificationHousekeeping } from './stock-omx-product-activation-browser.mjs';
import { parkProductBrowser, QuestionQualificationError, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';
import { continuityMutationFence, qualifyProductContinuity, ContinuityQualificationError, continuityDiagnostic, stagedInput } from './stock-omx-product-continuity-browser.mjs';
import { approvalCases, approvalMutationFence, qualifyProductApproval, ApprovalQualificationError, exactApproval, exactFilePreview, exactCommandPreview } from './stock-omx-product-approval-browser.mjs';
import { workflowMutationFence, qualifyProductDeepInterview, WorkflowQualificationError } from './stock-omx-product-workflow-browser.mjs';
import { ralplanMutationFence, qualifyProductRalplanAdvisory, RalplanQualificationError } from './stock-omx-product-ralplan-browser.mjs';

const root = '/tmp/s-000000000001';
const targetPath = `${root}/evidence/product-session-target.json`;
const device = 'Disposable stock OMX qualification';
const phases = new Set(['continuity', 'approvals', 'resume-approval', 'deep-interview', 'ralplan-advisory', 'close', 'inspect']);
const agentUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const nativeUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const outcomes = new Set(['done', 'failed', 'cancelled']);

// parse only the fixed origin profile and enumerated test identifiers
export function parseRetainedPhaseArgs(argv) {
  assert(argv.length === 6 || argv.length === 8);
  assert.deepEqual([argv[0], argv[2], argv[4]], ['--base-url', '--profile-path', '--phase']);
  const parsed = { baseUrl: argv[1], profilePath: argv[3], phase: argv[5] };
  assert.match(parsed.baseUrl, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
  assert(Number(parsed.baseUrl.split(':').at(-1)) <= 65535);
  assert.equal(parsed.profilePath, `${root}/browser`);
  assert(phases.has(parsed.phase));
  // the only parameterized phase uses the existing fixed approval fixtures
  if (parsed.phase === 'approvals' || parsed.phase === 'resume-approval') {
    assert.equal(argv.length, 8);
    assert.equal(argv[6], '--fixture-id');
    assert(approvalCases.some(fixture => fixture.id === argv[7]));
    parsed.fixtureId = argv[7];
  } else assert.equal(argv.length, 6);
  return parsed;
}

// admit only the independently written exact retained target
export function validateRetainedTarget(target, baseUrl) {
  assert(target !== null && typeof target === 'object');
  assert.deepEqual(Object.keys(target).sort(), ['agentId', 'baseUrl', 'conversationId', 'schema']);
  assert.equal(target.schema, 'rac-stock-omx-product-session-target/v1');
  assert.equal(target.baseUrl, baseUrl);
  assert(agentUuid.test(target.agentId));
  assert(nativeUuid.test(target.conversationId));
  return target;
}

// load private coordinates only; the browser never reads or exports authentication data
async function retainedTarget(parsed) {
  const profile = await lstat(parsed.profilePath);
  assert(profile.isDirectory() && !profile.isSymbolicLink() && profile.uid === process.getuid() && (profile.mode & 0o077) === 0);
  assert.equal(await realpath(parsed.profilePath), parsed.profilePath);
  const meta = await lstat(targetPath);
  assert(meta.isFile() && !meta.isSymbolicLink() && meta.uid === process.getuid() && (meta.mode & 0o177) === 0 && meta.size <= 16 * 1024);
  assert.equal(await realpath(targetPath), targetPath);
  return validateRetainedTarget(JSON.parse(await readFile(targetPath, 'utf8')), parsed.baseUrl);
}

// read one bounded actual product response without logging its contents
async function request(page, path, method = 'GET', csrf) {
  const result = await page.evaluate(async ({ path, method, csrf }) => {
    const response = await fetch(path, { method, credentials: 'same-origin', signal: AbortSignal.timeout(30_000),
      headers: method === 'GET' ? {} : { 'x-csrf-token': csrf } });
    return { status: response.status, text: await response.text() };
  }, { path, method, csrf });
  assert(Buffer.byteLength(result.text) <= 4 * 1024 * 1024);
  return result;
}

// derive a bounded JSON readback from the actual product
async function read(page, path) {
  const result = await request(page, path);
  assert.equal(result.status, 200);
  return JSON.parse(result.text);
}

// verify the unchanged selected native conversation
function selected(target, dashboard) {
  assert.equal(dashboard.tmuxOutage, undefined);
  assert(Array.isArray(dashboard.agents) && dashboard.agents.length === 1);
  const [agent] = dashboard.agents;
  assert.equal(agent.id, target.agentId);
  assert.equal(agent.conversationId, target.conversationId);
  assert.equal(agent.kind, 'omx');
  assert.equal(agent.transport, 'structured');
  assert.equal(agent.structured?.lifecycle, 'live');
  assert.equal(agent.structured?.model?.id, 'gpt-6.2-sol');
  assert(['working', 'finished', 'question'].includes(agent.attention));
  return agent;
}

// keep pending/queue/terminal evidence but never model content or question payloads
export function projectRetainedState(target, dashboard, queue, transcript) {
  const agent = selected(target, dashboard);
  assert(Array.isArray(queue.prompts) && queue.prompts.length <= 200);
  assert(Array.isArray(transcript.items) && transcript.items.length <= 200);
  const questions = agent.structured.questions;
  assert(questions === undefined || Array.isArray(questions) && questions.length <= 100);
  const pendingQuestionCount = questions?.length ?? 0;
  const hasVisibleQuestion = agent.hasMessageQuestion === true || agent.question !== undefined || agent.attention === 'question';
  const terminal = transcript.items.filter(item => item.kind === 'settled').at(-1);
  // only an actual native terminal identity can contribute positive settled readback
  const validTerminal = terminal !== undefined && typeof terminal.id === 'string' && terminal.id.endsWith(':settled')
    && nativeUuid.test(terminal.id.slice(0, -8)) && outcomes.has(terminal.outcome);
  const manualInputOnly = agent.manualInputOnly === true;
  const preparing = agent.structured.preparing === true;
  const reconnect = agent.structured.nativeHolderReconnect === true;
  const settled = agent.attention === 'finished' && queue.prompts.length === 0 && pendingQuestionCount === 0
    && !hasVisibleQuestion && !manualInputOnly && !preparing && !reconnect && validTerminal
    && agent.structured.compacting !== true && (agent.structured.steers?.length ?? 0) === 0;
  return { agentId: agent.id, conversationId: agent.conversationId, attention: agent.attention,
    settled, queuedCount: queue.prompts.length, pendingQuestionCount, hasVisibleQuestion, manualInputOnly,
    preparing, reconnect, latestSettledId: validTerminal ? terminal.id : null,
    latestSettledOutcome: validTerminal ? terminal.outcome : null };
}

// classify the exact earlier native turn from its own private retained rollout
async function inspectNativeAttachment(target, path, marker, turnId) {
  const sessions = `${root}/codex/sessions`;
  const candidates = [];
  const suffix = `-${target.conversationId}.jsonl`;
  // only the stock year/month/day rollout coordinates are eligible
  async function visit(directory, level) {
    const entries = await readdir(directory, { withFileTypes: true });
    assert(entries.length <= 64 && await realpath(directory) === directory);
    for (const entry of entries) {
      if (level < 3 && entry.isDirectory() && !entry.isSymbolicLink() && (level === 0 ? /^\d{4}$/u : /^\d{2}$/u).test(entry.name)) {
        await visit(`${directory}/${entry.name}`, level + 1);
      } else if (level === 3 && entry.isFile() && !entry.isSymbolicLink() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix)) {
        candidates.push(`${directory}/${entry.name}`);
      }
    }
  }
  await visit(sessions, 0);
  if (candidates.length !== 1) return 'phase-continuity-native-rollout-unproved';
  const file = candidates[0];
  const meta = await lstat(file);
  if (!meta.isFile() || meta.isSymbolicLink() || meta.uid !== process.getuid() || meta.size > 4 * 1024 * 1024 || await realpath(file) !== file) return 'phase-continuity-native-rollout-bound';
  const rows = (await readFile(file, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  if (rows.length > 4096 || rows[0]?.payload?.id !== target.conversationId || rows[0]?.payload?.cwd !== `${root}/work`) return 'phase-continuity-native-rollout-binding';
  let active = false;
  let calls = 0;
  let pathInCall = false, markerInOutput = false, notFound = false, denied = false, sandbox = false, unavailable = false, promptPath = false;
  let terminal = false;
  let bwrapFailure = false, namespaceFailure = false, sandboxSetup = false, targetPathDenied = false, toolDenied = false;
  // retain only fixed observations from the exact earlier native turn, never tool or model text
  const classify = (value, tool = true) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof text !== 'string' || text.length > 65_536) return;
    markerInOutput ||= text.includes(marker);
    notFound ||= /no such file|file not found|does not exist|not a directory/iu.test(text);
    denied ||= /permission denied|access denied|operation not permitted/iu.test(text);
    sandbox ||= /sandbox/iu.test(text);
    unavailable ||= /cannot access|can't access|unable to access|not available|not attached/iu.test(text);
    if (tool) {
      bwrapFailure ||= /bwrap[^\n]{0,160}(?:failed|denied|not permitted)|bubblewrap[^\n]{0,160}(?:failed|denied|not permitted)/iu.test(text);
      namespaceFailure ||= /namespace[^\n]{0,160}(?:failed|denied|not permitted)|(?:failed|denied)[^\n]{0,160}namespace/iu.test(text);
      sandboxSetup ||= /sandbox[^\n]{0,160}(?:setup|initializ|failed)|(?:failed|denied)[^\n]{0,160}sandbox/iu.test(text);
      toolDenied ||= /permission denied|access denied|operation not permitted/iu.test(text);
      targetPathDenied ||= text.split('\n').some(line => line.includes(path) && /permission denied|access denied|operation not permitted/iu.test(line));
    }
  };
  for (const row of rows) {
    const payload = row.payload;
    if (!payload || typeof payload !== 'object') continue;
    if (row.type === 'event_msg' && payload.type === 'task_started') active = payload.turn_id === turnId;
    if (!active) continue;
    if (row.type === 'event_msg' && (payload.type === 'user_message' || payload.type === 'item_completed' && payload.item?.type === 'UserMessage')) {
      const text = payload.type === 'user_message' ? payload.message : payload.item.content?.[0]?.text;
      promptPath ||= typeof text === 'string' && text.includes(path);
    }
    if (row.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(payload.type)) {
      calls += 1;
      const text = typeof payload.arguments === 'string' ? payload.arguments : JSON.stringify(payload.input);
      pathInCall ||= typeof text === 'string' && text.includes(path);
    }
    if (row.type === 'response_item' && ['function_call_output', 'custom_tool_call_output'].includes(payload.type)) classify(payload.output);
    if (row.type === 'event_msg' && payload.type === 'item_completed' && payload.item?.type === 'CommandExecution') classify(payload.item.aggregated_output);
    if (row.type === 'event_msg' && payload.type === 'task_complete' && payload.turn_id === turnId) {
      classify(payload.last_agent_message, false);
      terminal = true;
      active = false;
    }
  }
  if (!terminal) return 'phase-continuity-native-terminal-unproved';
  const bits = [promptPath, pathInCall, markerInOutput, notFound, denied, sandbox, unavailable].map(value => value ? 1 : 0).join('');
  const errors = [bwrapFailure, namespaceFailure, sandboxSetup, targetPathDenied, toolDenied].map(value => value ? 1 : 0).join('');
  return `phase-continuity-native-${bits}-errors${errors}-calls${Math.min(calls, 100)}`;
}

// read the already settled fixed attachment test without reopening any model turn
async function inspectPriorContinuity(page, target) {
  const transcript = await read(page, `/api/agents/${target.agentId}/transcript?limit=200`);
  const items = transcript.items;
  const first = items.findIndex(item => item.kind === 'message' && item.role === 'user' && stagedInput(item.text) !== undefined);
  if (first < 0) return 'phase-continuity-prior-input-not-visible';
  const path = stagedInput(items[first].text);
  if (!path.startsWith(`${root}/rac/node_modules/.remote-agent-console/attachments/`)) return 'phase-continuity-prior-path-unproved';
  const meta = await lstat(path);
  if (!meta.isFile() || meta.isSymbolicLink() || meta.uid !== process.getuid() || meta.nlink !== 1 || meta.size !== 33 || await realpath(path) !== path) return 'phase-continuity-prior-attachment-unproved';
  const data = await readFile(path, 'utf8');
  if (!/^[a-f0-9]{32}\n$/u.test(data)) return 'phase-continuity-prior-attachment-unproved';
  const terminals = items.slice(first).filter(item => item.kind === 'settled').slice(0, 2);
  if (terminals.length !== 2) return 'phase-continuity-prior-turns-unproved';
  const end = items.indexOf(terminals[1]);
  const diag = continuityDiagnostic(items.slice(0, end + 1), items.slice(0, first).map(item => item.id), data.slice(0, -1));
  // emit only fixed boolean bits: path, user ids, marker, exact first line, suffix, second readback, second no tools
  const bits = [diag.firstPromptPathValid, diag.userIdsNativeShape, diag.firstMarkerPresent,
    diag.firstLineMarker, diag.suffixValid, diag.secondExact, diag.secondToolCount === 0].map(value => value ? 1 : 0).join('');
  if (!diag.firstMarkerPresent) return await inspectNativeAttachment(target, path, data.slice(0, -1), terminals[0].id.replace(/:settled$/u, ''));
  return `phase-continuity-prior-b${bits}-u${diag.userCount}-t${diag.terminalCount}`;
}

const workflowFileLimit = 256 * 1024;
const workflowScopeUnproved = 'phase-workflow-scope-unproved';
const workflowRejectionReasons = new Set([
  'foreign_child', 'ambiguous_child', 'payload_session_invalid', 'owner_env_invalid',
  'owner_env_unbound', 'notify_fork_missing', 'payload_session_absent', 'selected_pointer_unusable',
  'target_owner_mismatch', 'owner_conflict', 'target_owner_disagreement', 'legacy_adoption_denied',
]);

// require one canonical private fixture or generated conversation root
async function privateWorkflowRoot(path) {
  const meta = await lstat(path, { bigint: true });
  assert(meta.isDirectory() && !meta.isSymbolicLink() && meta.uid === BigInt(process.getuid())
    && (meta.mode & 0o777n) === 0o700n && await realpath(path) === path);
  return meta;
}

// read only a fixed bounded regular file below the already private root
async function readWorkflowFile(base, relative, { optional = false, ownerOnly = false } = {}) {
  const parts = relative.split('/');
  let path = base;
  // distinguish absence from an unproved symlink or writable directory
  for (const part of parts) {
    assert(part !== '' && part !== '.' && part !== '..');
    path += `/${part}`;
    let meta;
    try { meta = await lstat(path, { bigint: true }); }
    catch (error) {
      // only an absent fixed component can be counted as missing
      if (optional && error.code === 'ENOENT') return undefined;
      throw error;
    }
    assert(!meta.isSymbolicLink() && meta.uid === BigInt(process.getuid()) && (meta.mode & 0o022n) === 0n
      && await realpath(path) === path);
    // intermediate components must remain directories
    if (path !== `${base}/${relative}`) {
      assert(meta.isDirectory());
      continue;
    }
    assert(meta.isFile() && meta.nlink === 1n && meta.size <= BigInt(workflowFileLimit)
      && (!ownerOnly || (meta.mode & 0o177n) === 0n));
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat({ bigint: true });
      // reject changed metadata and preserve the hard read bound even if the file grows
      const unchanged = value => value.dev === meta.dev && value.ino === meta.ino && value.size === meta.size
        && value.mtimeNs === meta.mtimeNs && value.ctimeNs === meta.ctimeNs;
      assert(opened.isFile() && unchanged(opened));
      const bytes = Buffer.alloc(Number(meta.size) + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      assert(bytesRead === Number(meta.size) && unchanged(await handle.stat({ bigint: true }))
        && unchanged(await lstat(path, { bigint: true })) && await realpath(path) === path);
      return bytes.subarray(0, bytesRead).toString('utf8');
    } finally { await handle.close(); }
  }
  throw new Error('invalid fixed workflow file');
}

// parse only json objects without projecting any stored values
function workflowObject(text) {
  const row = JSON.parse(text);
  assert(row !== null && typeof row === 'object' && !Array.isArray(row));
  return row;
}

// identify an exact native-thread routing discrepancy without adopting that state
async function nativeThreadWorkflowState(target, base, workspace) {
  try {
    const thread = target.conversationId;
    const state = `${workspace ? 'work/' : ''}.omx/state/sessions/${thread}`;
    const skill = workflowObject(await readWorkflowFile(base, `${state}/skill-active-state.json`));
    const mode = workflowObject(await readWorkflowFile(base, `${state}/deep-interview-state.json`));
    // require both objects to match the exact native identity
    const hasThread = value => value.session_id === thread && value.thread_id === thread && value.owner_codex_session_id === thread;
    return skill.skill === 'deep-interview' && mode.mode === 'deep-interview' && hasThread(skill) && hasThread(mode);
  } catch { return false; }
}

// return only a fixed diagnostic for the exact selected conversation's internal owner scope
export async function inspectWorkflowState(target, fixtureRoot) {
  try {
    validateRetainedTarget(target, target.baseUrl);
    await privateWorkflowRoot(fixtureRoot);
    const storeBase = 'rac/.data/structured/stock-omx-conversations';
    const store = workflowObject(await readWorkflowFile(fixtureRoot, `${storeBase}/stock-omx-conversations.json`, { ownerOnly: true }));
    assert(store.schema === 'rac-stock-omx-conversation-store/v1' && Array.isArray(store.records) && store.records.length <= 256);
    // reject ambiguous records and neither adopt a different agent nor follow another thread
    const matches = store.records.filter(record => record?.preparedAgentId === target.agentId || record?.threadId === target.conversationId);
    assert(matches.length === 1);
    const [record] = matches;
    const owner = record.owner;
    assert(record.schema === 'rac-stock-omx-conversation/v1' && record.phase === 'committed'
      && record.preparedAgentId === target.agentId && record.threadId === target.conversationId
      && typeof record.rootId === 'string' && record.rootId.startsWith('root-') && agentUuid.test(record.rootId.slice(5))
      && owner?.schema === 'rac-stock-omx-owner-evidence/v1' && owner.threadId === target.conversationId
      && typeof owner.ownerId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/u.test(owner.ownerId)
      && owner.ownerId !== '.' && owner.ownerId !== '..'
      && typeof owner.lineageToken === 'string' && owner.lineageToken.length > 0 && owner.lineageToken.length <= 1024);
    const rootPath = `${fixtureRoot}/${storeBase}/stock-omx-roots/${record.rootId}`;
    assert(record.rootPath === rootPath && store.records.filter(row => row?.rootId === record.rootId).length === 1);
    const meta = await privateWorkflowRoot(rootPath);
    assert(record.rootIdentity?.device === String(meta.dev) && record.rootIdentity?.inode === String(meta.ino)
      && record.rootIdentity?.uid === Number(meta.uid));
    const pointer = workflowObject(await readWorkflowFile(rootPath, '.omx/state/session.json', { ownerOnly: true }));
    assert(pointer.session_id === owner.ownerId && pointer.native_session_id === target.conversationId
      && pointer.launch_lineage_token === owner.lineageToken && pointer.owner_omx_session_id == null);
    const state = `.omx/state/sessions/${owner.ownerId}`;
    const skill = await readWorkflowFile(rootPath, `${state}/skill-active-state.json`, { optional: true });
    const mode = await readWorkflowFile(rootPath, `${state}/deep-interview-state.json`, { optional: true });
    // valid state is a bounded json object; this does not establish activation
    if (skill !== undefined) workflowObject(skill);
    // never use state content to follow paths or discover other files
    if (mode !== undefined) workflowObject(mode);
    const day = new Date().toISOString().slice(0, 10);
    const log = await readWorkflowFile(rootPath, `.omx/logs/omx-${day}.jsonl`, { optional: true });
    let reason;
    // only the last fixed upstream rejection enum is eligible for projection
    if (log !== undefined && log.trimEnd() !== '') {
      const lines = log.trimEnd().split('\n');
      assert(lines.length <= 1024);
      const rejection = lines.map(workflowObject).filter(row => row.event === 'prompt_session_provenance_rejected').at(-1);
      reason = workflowRejectionReasons.has(rejection?.reason) ? rejection.reason : undefined;
    }
    // compare only two fixed native-thread locations when the internal state is missing
    if (skill === undefined || mode === undefined) {
      // the workspace copy cannot grant owner authority
      if (await nativeThreadWorkflowState(target, fixtureRoot, true)) return 'phase-workflow-native-workspace-state-present';
      // the same generated root may hold a distinct native alias instead
      if (owner.ownerId !== target.conversationId && await nativeThreadWorkflowState(target, rootPath, false)) {
        return 'phase-workflow-native-alias-state-present';
      }
    }
    const gate = skill === undefined ? 'phase-workflow-skill-state-missing'
      : mode === undefined ? 'phase-workflow-mode-state-missing' : 'phase-workflow-state-present';
    return reason === undefined ? gate : `${gate}:${reason}`;
  } catch { return workflowScopeUnproved; }
}

// classify a retained pending state without exposing or answering any native request
async function inspectPendingGate(page, target, state) {
  if (state.pendingQuestionCount === 0) {
    if (state.queuedCount > 0) return 'phase-pending-queue';
    if (state.hasVisibleQuestion) return 'phase-pending-visible-question';
    return state.attention === 'working' ? 'phase-native-working' : 'phase-not-settled';
  }
  const agent = selected(target, await read(page, '/api/dashboard'));
  const questions = agent.structured.questions;
  if (questions.length !== 1) return 'phase-pending-multiple-native-inputs';
  const question = questions[0];
  // inspect only the fixed retained workflow owner without answering the question
  if (question.permission !== true) return await inspectWorkflowState(target, root);
  if (question.text === 'Approve this command?') return 'phase-pending-native-command-approval';
  if (question.text !== 'Approve these file changes?') return 'phase-pending-unrecognized-permission';
  // this is read-only classification of the fixed file fixture, never permission to act
  const fixture = approvalCases.find(value => value.id === 'file-0');
  try {
    exactApproval(agent, fixture);
  } catch { return 'phase-pending-file-approval-fields-unproved'; }
  const transcript = await read(page, `/api/agents/${target.agentId}/transcript?limit=200`);
  const edits = transcript.items.filter(item => item.kind === 'tool' && item.name === 'Edit' && item.state === 'running');
  // classify only the known safe preview invariants, not actual arbitrary patch content
  if (edits.length === 0) return 'phase-pending-file-approval-native-edit-not-visible';
  if (edits.length !== 1) return 'phase-pending-file-approval-ambiguous-edit';
  const [edit] = edits;
  if (edit.diff === undefined) return 'phase-pending-file-approval-diff-not-visible';
  if (edit.diff.path === fixture.basename) return 'phase-pending-file-approval-relative-path';
  if (edit.diff.path !== `${agent.home}/${fixture.basename}`) return 'phase-pending-file-approval-path-mismatch';
  if (edit.summary !== edit.diff.path) return 'phase-pending-file-approval-summary-mismatch';
  try { exactFilePreview(transcript.items, fixture, agent.home); }
  catch {
    const patch = edit.diff.patch;
    if (typeof patch !== 'string' || Buffer.byteLength(patch) > 4096) return 'phase-pending-file-approval-patch-bound';
    // only compare with the already reviewed benign marker; never emit arbitrary patch bytes
    if (patch === 'RAC_APPROVAL_QUALIFICATION\n') {
      // independently compare the private native callback projection, without answering it
      const evidence = `${root}/evidence/product-lifecycle-initial.jsonl`;
      const meta = await lstat(evidence);
      if (!meta.isFile() || meta.isSymbolicLink() || meta.uid !== process.getuid() || (meta.mode & 0o177) !== 0 || meta.size > 64 * 1024 || await realpath(evidence) !== evidence) return 'phase-pending-file-native-proof-unavailable';
      const rows = (await readFile(evidence, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
      const callbacks = rows.filter(row => row.kind === 'approval' && row.questionId === question.id && row.threadId === target.conversationId && row.itemId === edit.id && row.method === 'item/fileChange/requestApproval');
      const digest = value => createHash('sha256').update(value).digest('hex');
      if (callbacks.length !== 1 || callbacks[0].preview?.kind !== 'file'
          || callbacks[0].preview.pathDigest !== digest(edit.diff.path) || callbacks[0].preview.patchDigest !== digest(patch)
          || rows.some(row => row.kind === 'turn' && row.turnId === callbacks[0].turnId)) return 'phase-pending-file-native-proof-unavailable';
      if (agent.home !== `${root}/work`) return 'phase-pending-file-native-workspace-unproved';
      // the single fixed target is still absent before any explicit operator action
      try { await lstat(edit.diff.path); return 'phase-pending-file-native-effect-already-present'; }
      catch (error) { if (error.code !== 'ENOENT') return 'phase-pending-file-native-effect-unproved'; }
      // the pending file proof remains unchanged; diagnose the earlier settled independent test read-only
      return await inspectPriorContinuity(page, target);
    }
    if (patch === 'RAC_APPROVAL_QUALIFICATION') return 'phase-pending-file-native-add-no-newline';
    if (patch === '+RAC_APPROVAL_QUALIFICATION\n' || patch === '+RAC_APPROVAL_QUALIFICATION') return 'phase-pending-file-native-add-line';
    const lines = patch.replace(/\n$/u, '').split('\n');
    if (lines.filter(line => line === '+RAC_APPROVAL_QUALIFICATION').length !== 1) return 'phase-pending-file-approval-marker-unproved';
    if (!lines.some(line => line.startsWith('@@'))) return 'phase-pending-file-approval-no-hunk';
    if (!lines.some(line => /^@@ -0,0 \+1(?:,1)? @@$/u.test(line))) return 'phase-pending-file-approval-hunk-shape';
    return 'phase-pending-file-approval-header-or-extra-line';
  }
  return 'phase-pending-file-approval-preview-observed';
}

// one exact native pending question is not an uncertain submitted operator answer
export function pendingApprovalState(state) {
  return state !== null && state.attention === 'question' && state.pendingQuestionCount === 1
    && state.hasVisibleQuestion === true && state.queuedCount === 0
    && state.manualInputOnly === false && state.preparing === false && state.reconnect === false;
}

// capture only a bounded fixed approval preview after a failed test, never submit a decision
async function capturePendingApproval(page, target, fixture) {
  const agent = selected(target, await read(page, '/api/dashboard'));
  const question = exactApproval(agent, fixture);
  assert(question !== undefined);
  const transcript = await read(page, `/api/agents/${target.agentId}/transcript?limit=200`);
  const preview = fixture.kind === 'file' ? exactFilePreview(transcript.items, fixture, agent.home) : exactCommandPreview(transcript.items);
  return { fixtureId: fixture.id, kind: fixture.kind, questionId: question.id, fieldId: 'decision',
    choices: question.field.options.map(option => option.label), preview, ...(question.detail === undefined ? {} : { detail: question.detail }) };
}

// read the same signed active device, never perform another login or reclaim control
async function sessionRead(page) {
  const session = await read(page, '/api/auth/session');
  assert.equal(session.deviceName, device);
  assert.equal(session.active, true);
  assert.match(session.csrfToken, /^[A-Za-z0-9_-]{16,256}$/u);
  return session;
}

// check selected readback on either side of the queue and transcript sample
async function readState(page, target, csrf) {
  if (page.url() === 'about:blank') await page.goto(target.baseUrl, { waitUntil: 'domcontentloaded' });
  const beforeSession = await sessionRead(page);
  assert.equal(beforeSession.csrfToken, csrf);
  const prefix = `/api/agents/${target.agentId}`;
  const first = await read(page, '/api/dashboard');
  selected(target, first);
  const queue = await read(page, `${prefix}/queued-prompts`);
  const transcript = await read(page, `${prefix}/transcript?limit=200`);
  const last = await read(page, '/api/dashboard');
  const left = projectRetainedState(target, first, queue, transcript);
  const right = projectRetainedState(target, last, queue, transcript);
  assert.deepEqual(left, right);
  assert.equal((await sessionRead(page)).csrfToken, csrf);
  return right;
}

// classify only the exact fixture-side mutations after an explicit phase gate
export function retainedMutationPolicy(parsed, target, fence, method, path, body, search, closeArmed) {
  if (search !== '') return 'deny';
  if (blockedStockQualificationHousekeeping(method, path, body, target.agentId) !== undefined) return 'housekeeping';
  if (method === 'POST' && path === '/api/dashboard/ticket'
      && (body === undefined || body !== null && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0)) return 'ticket';
  const prefix = `/api/agents/${target.agentId}`;
  if (parsed.phase === 'close' && closeArmed && method === 'DELETE' && path === prefix && body === undefined) return 'close';
  if (parsed.phase === 'close' || parsed.phase === 'inspect') return 'deny';
  if (parsed.phase === 'resume-approval' && path !== `${prefix}/question`) return 'deny';
  // only the selected agent and previously reviewed phase fence may admit a mutation
  if (method !== 'POST' || ![`${prefix}/prompt`, `${prefix}/question`].includes(path) || fence?.permit({ method, path, body }) !== true) return 'deny';
  if (path === `${prefix}/question`) return 'question';
  return typeof body.prompt === 'string' && body.prompt.startsWith('/') ? 'slash' : 'ordinary';
}

// send bounded private frames to the independent supervisor
function emit(row) {
  const text = JSON.stringify(row);
  assert(Buffer.byteLength(text) <= 16 * 1024);
  process.stdout.write(`${text}\n`);
}

// receive exact supervisor frames without imposing a deadline on actual user input
async function receive(input) {
  const row = await input.next();
  assert(!row.done && Buffer.byteLength(row.value) <= 16 * 1024);
  return JSON.parse(row.value);
}

// preserve exact native question identities and only a human-supplied visible choice
async function askOperator(input, type, pending) {
  emit({ type, pending });
  const row = await receive(input);
  assert.deepEqual(Object.keys(row).sort(), ['answer', 'fieldId', 'questionId', 'type']);
  assert.equal(row.type, 'explicit-operator-answer');
  assert.equal(row.questionId, pending.questionId);
  assert.equal(row.fieldId, pending.fieldId);
  assert(pending.choices.includes(row.answer));
  return row.answer;
}

// preserve only fixed qualification error codes
function gateFor(error) {
  if (error instanceof QuestionQualificationError || error instanceof ContinuityQualificationError
      || error instanceof ApprovalQualificationError || error instanceof WorkflowQualificationError
      || error instanceof RalplanQualificationError) {
    if (typeof error.gate === 'string' && /^[a-z0-9-]{1,80}$/u.test(error.gate)) return error.gate;
  }
  return 'phase-exception';
}

// execute one reviewed phase using the same existing per-phase fences and supervisor wire
async function executePhase(parsed, options, fence, input) {
  const verified = async type => assert.deepEqual(await receive(input), { type });
  // no phase accepts an arbitrary prompt, native operation or user decision
  switch (parsed.phase) {
    case 'continuity': {
      emit({ type: 'continuity-complete', receipt: await qualifyProductContinuity({ ...options, fence, panelReady: true }) });
      await verified('continuity-verified');
      return;
    }
    case 'approvals': {
      const fixture = approvalCases.find(value => value.id === parsed.fixtureId);
      emit({ type: 'approval-start', fixtureId: fixture.id });
      await verified('approval-start-verified');
      try {
        const receipt = await qualifyProductApproval({ ...options, fence, fixture,
          askOperator: pending => askOperator(input, 'approval-pending', pending) });
        emit({ type: 'approval-complete', receipt });
        await verified('approval-verified');
      } catch (error) {
        // a missing visible callback is evidence of an incomplete phase, not approval success
        if (!(error instanceof ApprovalQualificationError) || error.gate !== 'approval-not-requested') throw error;
        emit({ type: 'approval-unavailable', fixtureId: fixture.id });
        await verified('approval-unavailable-verified');
      }
      return;
    }
    case 'resume-approval': {
      // continue only the already observed exact approval; no new prompt or replay
      const fixture = approvalCases.find(value => value.id === parsed.fixtureId);
      const receipt = await qualifyProductApproval({ ...options, fence, fixture, retained: true,
        askOperator: pending => askOperator(input, 'approval-pending', pending) });
      emit({ type: 'approval-complete', receipt });
      await verified('approval-verified');
      return;
    }
    case 'deep-interview': {
      emit({ type: 'deep-interview-start' });
      await verified('deep-interview-start-verified');
      const receipt = await qualifyProductDeepInterview({ ...options, fence,
        async observePending(pending) {
          emit({ type: 'workflow-pending', pending });
          await verified('workflow-pending-verified');
        },
        askOperator: pending => askOperator(input, 'workflow-operator', pending),
      });
      emit({ type: 'deep-interview-complete', receipt });
      await verified('deep-interview-verified');
      return;
    }
    case 'ralplan-advisory': {
      emit({ type: 'ralplan-start' });
      await verified('ralplan-start-verified');
      emit({ type: 'ralplan-complete', receipt: await qualifyProductRalplanAdvisory({ ...options, fence }) });
      await verified('ralplan-verified');
      return;
    }
    default: throw new Error('unavailable phase');
  }
}

// create just the selected phase's stateful mutation fence
function phaseFence(phase, agentId) {
  if (phase === 'continuity') return continuityMutationFence(agentId);
  if (phase === 'approvals' || phase === 'resume-approval') return approvalMutationFence(agentId, phase === 'resume-approval');
  if (phase === 'deep-interview') return workflowMutationFence(agentId);
  if (phase === 'ralplan-advisory') return ralplanMutationFence(agentId);
  return undefined;
}

// preserve one authenticated native owner across independent browser process lifetimes
async function run(parsed) {
  let context;
  let page;
  let target;
  let csrf;
  let fence;
  let closeArmed = false;
  let state = null;
  let pendingApproval;
  let status = 'unsafe';
  let gate = 'phase-identity';
  const counts = { ordinaryPromptWrites: 0, slashPromptWrites: 0, questionWrites: 0, closeWrites: 0 };
  const effects = new Map();
  const violations = [];
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const input = reader[Symbol.asyncIterator]();
  try {
    target = await retainedTarget(parsed);
    const origin = new URL(parsed.baseUrl);
    context = await chromium.launchPersistentContext(parsed.profilePath, { headless: true, serviceWorkers: 'block',
      viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1, reducedMotion: 'reduce', args: ['--disable-gpu'] });
    context.setDefaultTimeout(30_000);
    context.setDefaultNavigationTimeout(30_000);
    // record receipt status only; request bodies and raw response data never leave the browser
    context.on('response', response => {
      const req = response.request();
      if (effects.has(req)) effects.set(req, response.status());
    });
    context.on('requestfailed', req => {
      if (effects.has(req)) effects.set(req, -1);
    });
    await context.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      // the retained browser can reach only its original private product origin
      if (url.origin !== origin.origin) {
        if (['about:', 'data:'].includes(url.protocol) && ['GET', 'HEAD'].includes(method)) return route.continue();
        violations.push('off-origin-http');
        return route.abort('blockedbyclient');
      }
      const refuse = () => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Excluded disposable qualification action' }) });
      // exclude background host probes just as in the initial reviewed activation
      if (method === 'GET' && ['/api/agents/updates', '/api/server/update-available'].includes(url.pathname)) return refuse();
      if (method === 'GET' || method === 'HEAD') return route.continue();
      let body;
      try {
        const raw = req.postData();
        if (raw !== null && Buffer.byteLength(raw) <= 65_536) body = req.postDataJSON();
        else if (raw !== null) throw new Error('request size');
      } catch {
        violations.push('invalid-mutation');
        return route.abort('blockedbyclient');
      }
      const decision = retainedMutationPolicy(parsed, target, fence, method, url.pathname, body, url.search, closeArmed);
      if (decision === 'housekeeping') return refuse();
      if (decision === 'ticket') return route.continue();
      if (decision === 'deny') {
        violations.push('forbidden-mutation');
        return route.abort('blockedbyclient');
      }
      // count only the reviewed explicit phase mutations, never browser housekeeping
      if (decision === 'ordinary') counts.ordinaryPromptWrites += 1;
      else if (decision === 'slash') counts.slashPromptWrites += 1;
      else if (decision === 'question') counts.questionWrites += 1;
      else if (decision === 'close') { closeArmed = false; counts.closeWrites += 1; }
      effects.set(req, null);
      return route.continue();
    });
    await context.routeWebSocket(url => url.protocol !== 'ws:' || url.host !== origin.host, socket => {
      violations.push('off-origin-websocket');
      void socket.close({ code: 1008, reason: 'off-origin blocked' });
    });
    gate = 'phase-signed-session';
    assert(context.pages().length <= 1);
    page = context.pages()[0] ?? await context.newPage();
    await page.goto(parsed.baseUrl, { waitUntil: 'domcontentloaded' });
    csrf = (await sessionRead(page)).csrfToken;
    gate = 'phase-readback';
    const options = { page, baseUrl: parsed.baseUrl, csrfToken: csrf, agentId: target.agentId, threadId: target.conversationId };
    state = await readState(page, target, csrf);
    // a mutating phase requires a real rendered panel and an unchanged settled owner first
    if (parsed.phase !== 'inspect' && (state.settled || parsed.phase === 'resume-approval' && pendingApprovalState(state))) {
      gate = 'phase-rendered-owner';
      await verifyProductAgentPanel(options);
      state = await readState(page, target, csrf);
    }
    emit({ type: 'session-phase-ready', phase: parsed.phase, agentId: target.agentId, conversationId: target.conversationId,
      ...(parsed.fixtureId === undefined ? {} : { fixtureId: parsed.fixtureId }), state });
    if (parsed.phase === 'inspect') {
      // serialize the read-only inspection frames even when the observed owner is not idle
      gate = 'phase-supervisor-gate';
      assert.deepEqual(await receive(input), { type: 'session-phase-ready-verified' });
      gate = 'phase-not-settled';
      state = await readState(page, target, csrf);
      status = state.settled && violations.length === 0 ? 'complete' : 'unsafe';
      if (!state.settled && violations.length === 0) gate = await inspectPendingGate(page, target, state);
    } else {
      gate = 'phase-not-settled';
      assert((state.settled || parsed.phase === 'resume-approval' && pendingApprovalState(state)) && violations.length === 0);
      gate = 'phase-supervisor-gate';
      assert.deepEqual(await receive(input), { type: 'session-phase-ready-verified' });
      // revalidate after the supervisor gate; a previously observed snapshot is no write authorization
      const before = await readState(page, target, csrf);
      assert.deepEqual(before, state);
      assert.equal(violations.length, 0);
      gate = 'phase-execution';
      if (parsed.phase === 'close') {
        // explicitly authorized exact final close; never performed by exception handling
        closeArmed = true;
        const closed = await request(page, `/api/agents/${target.agentId}`, 'DELETE', csrf);
        assert.equal(closed.status, 204);
        assert.equal(closed.text, '');
        assert.deepEqual((await read(page, '/api/dashboard')).agents, []);
        assert.equal(counts.closeWrites, 1);
        state = { closed: true, agentCount: 0 };
      } else {
        fence = phaseFence(parsed.phase, target.agentId);
        await executePhase(parsed, options, fence, input);
        fence = undefined;
        gate = 'phase-final-readback';
        state = await readState(page, target, csrf);
        assert(state.settled);
      }
      status = 'complete';
    }
  } catch (error) {
    // no mutation can occur during failure readback; retain the native owner for investigation
    fence = undefined;
    closeArmed = false;
    gate = gate === 'phase-execution' ? gateFor(error) : gate;
    state = null;
    try {
      if (target !== undefined && page !== undefined && csrf !== undefined && counts.closeWrites === 0 && violations.length === 0) {
        state = await readState(page, target, csrf);
        if (state.settled) status = 'failed';
        // pending input is recoverable only with a proved, unsubmitted native effect preview
        if ((parsed.phase === 'approvals' || parsed.phase === 'resume-approval') && pendingApprovalState(state)
            && counts.questionWrites === 0 && counts.closeWrites === 0 && [...effects.values()].every(value => value === 204)) {
          pendingApproval = await capturePendingApproval(page, target, approvalCases.find(value => value.id === parsed.fixtureId));
        }
      }
    } catch { /* missing or unstable readback remains unsafe */ }
  } finally {
    reader.close();
    // closing this browser context does not close the previously proved native holder
    if (context !== undefined) {
      // leave no active product tab to restore before the next phase's fences are installed
      try { if (page !== undefined) await parkProductBrowser(page); } catch { violations.push('browser-park'); }
      try { await context.close(); } catch { violations.push('browser-close'); }
    }
  }
  // any missing mutation response, pending effect, or violated fence forbids automatic continuation
  const effectUnknown = violations.length !== 0 || [...effects.values()].some(value => value !== 204)
    || state === null || !('closed' in state) && !state.settled;
  if (effectUnknown) status = 'unsafe';
  const row = { type: 'session-phase-finished', phase: parsed.phase,
    agentId: target?.agentId ?? null, conversationId: target?.conversationId ?? null,
    ...(parsed.fixtureId === undefined ? {} : { fixtureId: parsed.fixtureId }),
    status, ...(status === 'complete' ? {} : { gate: effectUnknown && violations.length !== 0 ? 'phase-fence' : gate }),
    state, mutationCount: Object.values(counts).reduce((sum, count) => sum + count, 0), ...counts, effectUnknown,
    ...((pendingApproval !== undefined && violations.length === 0 && [...effects.values()].every(value => value === 204)) ? { pendingApproval, mutationResponsesKnown: true } : {}) };
  emit(row);
  if (status === 'unsafe') process.exitCode = 1;
}

// invalid private coordinates are rejected without invoking the browser
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { await run(parseRetainedPhaseArgs(process.argv.slice(2))); }
  catch {
    emit({ type: 'session-phase-refused', gate: 'phase-arguments' });
    process.exitCode = 1;
  }
}
