// Readmit only the previously observed native interview; never replay the prompt or change control.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { parseRetainedPhaseArgs, validateRetainedTarget, projectRetainedState, pendingApprovalState, retainedMutationPolicy } from './stock-omx-product-session-browser.mjs';
import { projectRestoreSession } from './stock-omx-product-restore-control-browser.mjs';
import { parkProductBrowser, QuestionQualificationError, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';
import { exactWorkflowQuestion, qualifyProductDeepInterview, verifyUnansweredForm, workflowMutationFence, workflowPrompt, WorkflowQualificationError } from './stock-omx-product-workflow-browser.mjs';

const root = '/tmp/s-000000000001';
const evidence = `${root}/evidence`;
const admissionPath = `${evidence}/product-pending-interview-admission.json`;
const pressureAdmissionPath = `${evidence}/product-pending-interview-pressure-admission.json`;
const tracePath = `${evidence}/product-lifecycle-initial.jsonl`;
const admissionSchema = 'rac-stock-omx-product-pending-interview-admission/v1';
const pressureAdmissionSchema = 'rac-stock-omx-product-pending-interview-pressure-admission/v1';
const inspectSchema = 'rac-stock-omx-product-pending-interview-inspect/v1';
const settledInspectSchema = 'rac-stock-omx-product-completed-interview-inspect/v1';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const questionIdPattern = /^codex-question-[a-f0-9]{32}$/u;
const hashPattern = /^[a-f0-9]{64}$/u;
const hashKeys = ['promptSha256', 'contextSha256', 'traceSha256', 'ownerDigest', 'nativeActivationSha256', 'hookSeedStateSha256'];
const pressureHashKeys = ['firstAnswerJournalSha256', 'priorAdmissionSha256', 'priorClaimSha256', 'priorEventsSha256'];

// accept the retained private origin and only the explicit read-only inspection option
export function parsePendingInterviewArgs(argv) {
  // only the fixed pressure continuation may precede the read-only option
  const flags = argv.slice(4);
  const { baseUrl, profilePath } = parseRetainedPhaseArgs([...argv.slice(0, 4), '--phase', 'inspect']);
  // settled inspection is a separate read-only route and cannot enter the answer path
  if (flags.length === 1 && flags[0] === '--inspect-settled-only') return { baseUrl, profilePath, inspectOnly: true, inspectSettledOnly: true };
  const pressureRound = flags[0] === '--continue-pressure-round';
  const remaining = pressureRound ? flags.slice(1) : flags;
  assert(remaining.length === 0 || remaining.length === 1 && remaining[0] === '--inspect-only');
  return { baseUrl, profilePath, inspectOnly: remaining.length === 1, ...(pressureRound ? { pressureRound: true } : {}) };
}

// validate the exact previously observed callback before any browser effect is possible
export function validatePendingInterviewAdmission(receipt, target, nonce) {
  assert(receipt !== null && typeof receipt === 'object' && !Array.isArray(receipt));
  assert.deepEqual(Object.keys(receipt).sort(), ['schema', 'nonce', 'baseUrl', 'agentId', 'conversationId', 'originalTurnId',
    'originalQuestionId', 'originalField', 'priorSettledId', 'traceBytes', 'supervisor', 'controller', ...hashKeys].sort());
  assert(receipt.schema === admissionSchema && receipt.nonce === nonce && /^[a-f0-9]{32}$/u.test(nonce));
  assert(receipt.baseUrl === target.baseUrl && receipt.agentId === target.agentId && receipt.conversationId === target.conversationId);
  assert(uuid.test(receipt.originalTurnId) && questionIdPattern.test(receipt.originalQuestionId));
  assert(typeof receipt.priorSettledId === 'string' && receipt.priorSettledId.endsWith(':settled')
    && uuid.test(receipt.priorSettledId.slice(0, -8)) && receipt.priorSettledId !== `${receipt.originalTurnId}:settled`);
  // require all frozen proof digests and the exact authored workflow prompt hash
  for (const key of hashKeys) {
    assert(typeof receipt[key] === 'string');
    // owner identity uses the canonical digest_json representation
    assert(key === 'ownerDigest' ? /^sha256:[a-f0-9]{64}$/u.test(receipt[key]) : hashPattern.test(receipt[key]));
  }
  assert.equal(receipt.promptSha256, createHash('sha256').update(workflowPrompt).digest('hex'));
  assert(Number.isSafeInteger(receipt.traceBytes) && receipt.traceBytes > 0 && receipt.traceBytes <= 64 * 1024);
  assert.deepEqual(Object.keys(receipt.supervisor).sort(), ['birth', 'pid', 'state']);
  assert.equal(receipt.supervisor.state, 'T');
  assert.deepEqual(Object.keys(receipt.controller).sort(), ['birth', 'pid']);
  // the two process coordinates must identify distinct existing fixture roles
  for (const role of [receipt.supervisor, receipt.controller]) {
    assert(Number.isSafeInteger(role.pid) && role.pid > 1 && typeof role.birth === 'string' && /^\d+$/u.test(role.birth));
  }
  assert.notEqual(receipt.supervisor.pid, receipt.controller.pid);
  const field = receipt.originalField;
  assert.deepEqual(Object.keys(field).sort(), ['header', 'id', 'isOther', 'isSecret', 'options', 'question']);
  // use the same exact native question contract as normal interview qualification
  exactWorkflowQuestion({ structured: { questions: [{ id: receipt.originalQuestionId, source: 'structured', nativeFields: [field] }] } }, 0);
  for (const option of field.options) assert.deepEqual(Object.keys(option).sort(), ['description', 'label']);
  return receipt;
}

// bind the second callback to the preserved, already consumed first-round admission
export function validatePressureInterviewAdmission(receipt, prior, target, nonce) {
  assert(receipt !== null && typeof receipt === 'object' && receipt.schema === pressureAdmissionSchema);
  const { pendingQuestionId, pendingField, firstAnswerJournalSha256, priorAdmissionSha256, priorClaimSha256, priorEventsSha256, ...original } = receipt;
  assert.deepEqual(validatePendingInterviewAdmission({ ...original, schema: admissionSchema }, target, nonce), prior);
  // every prior proof digest must be present and the next question must be distinct
  for (const key of pressureHashKeys) assert(typeof receipt[key] === 'string' && hashPattern.test(receipt[key]));
  assert(questionIdPattern.test(pendingQuestionId) && pendingQuestionId !== prior.originalQuestionId);
  assert.deepEqual(Object.keys(pendingField).sort(), ['header', 'id', 'isOther', 'isSecret', 'options', 'question']);
  exactWorkflowQuestion({ structured: { questions: [{ id: pendingQuestionId, source: 'structured', nativeFields: [pendingField] }] } }, 1);
  for (const option of pendingField.options) assert.deepEqual(Object.keys(option).sort(), ['description', 'label']);
  return receipt;
}

// derive the exact visible callback without accepting an unsettled queue or a stale controller row
export function projectPendingInterview(target, dashboard, queue, transcript, index, receipt) {
  const state = projectRetainedState(target, dashboard, queue, transcript);
  assert(pendingApprovalState(state) && !state.settled && state.latestSettledId !== null && state.latestSettledOutcome === 'done');
  const [agent] = dashboard.agents;
  assert(agent.structured.compacting !== true && (agent.structured.steers?.length ?? 0) === 0);
  const question = exactWorkflowQuestion(agent, index);
  assert(question !== undefined && questionIdPattern.test(question.id));
  // only the originally admitted first or independently readmitted pressure question may be continued
  if (receipt !== undefined) {
    // the second-round admission cannot be projected onto the previously resolved first round
    if (receipt.schema === pressureAdmissionSchema) assert.equal(index, 1);
    assert.equal(state.latestSettledId, receipt.priorSettledId);
    if (index === 0) assert.deepEqual(question, { id: receipt.originalQuestionId, field: receipt.originalField });
    else {
      assert.notEqual(question.id, receipt.originalQuestionId);
      // a pressure admission binds the whole second callback, not only its digest or label
      if (receipt.schema === pressureAdmissionSchema) assert.deepEqual(question, { id: receipt.pendingQuestionId, field: receipt.pendingField });
    }
  }
  return { state, question };
}

// project actual authored user messages rather than an unused synthetic transcript kind
export function workflowUserIds(transcript) {
  assert(Array.isArray(transcript.items) && transcript.items.length <= 200 && (transcript.earlier ?? 0) === 0);
  const ids = transcript.items.filter(item => item.kind === 'message' && item.role === 'user').map(item => item.id);
  assert(ids.every(id => typeof id === 'string' && id.length > 0) && new Set(ids).size === ids.length);
  return ids;
}

// admit only the exact successful terminal; transitional snapshots may be sampled again without any write
export function projectSettledInterview(target, first, last, queue, transcript, receipt, finalQuestion) {
  const expected = `${receipt.originalTurnId}:settled`;
  const project = dashboard => {
    const state = projectRetainedState(target, dashboard, queue, transcript);
    const [agent] = dashboard.agents;
    // a foreign queue, preparation, replacement holder or further callback is not a settlement race
    assert(state.queuedCount === 0 && !state.manualInputOnly && !state.preparing && !state.reconnect
      && agent.structured.compacting !== true && (agent.structured.steers?.length ?? 0) === 0);
    assert(state.latestSettledOutcome === 'done' && [receipt.priorSettledId, expected].includes(state.latestSettledId));
    // allow only the just-answered callback during asynchronous readback, never a new question
    if (state.pendingQuestionCount !== 0) assert.deepEqual(exactWorkflowQuestion(agent, 1), finalQuestion);
    return state;
  };
  const left = project(first), right = project(last);
  // readback can observe different instants between the dashboard and transcript requests
  if (!left.settled || !right.settled || left.latestSettledId !== expected || right.latestSettledId !== expected) return undefined;
  assert.deepEqual(left, right);
  return right;
}

// permit only exact staged answers; all prompt, cancellation, takeover and launch writes are refused
export function pendingInterviewMutationPolicy(target, fence, method, path, body, search, csrf, token) {
  // the shared qualification policy blocks recognized UI housekeeping and admits dashboard tickets
  if (path === `/api/agents/${target.agentId}/question` && (csrf === undefined || token !== csrf)) return 'deny';
  const decision = retainedMutationPolicy({ phase: 'deep-interview' }, target, path === `/api/agents/${target.agentId}/question` ? fence : undefined,
    method, path, body, search, false);
  assert(['deny', 'housekeeping', 'ticket', 'question'].includes(decision));
  return decision;
}

// require a human-supplied exact response to the observed native question, never a default selection
export function explicitPendingInterviewAnswer(row, pending) {
  assert(row !== null && typeof row === 'object' && !Array.isArray(row));
  assert.deepEqual(Object.keys(row).sort(), ['answer', 'fieldId', 'questionId', 'type']);
  assert(row.type === 'explicit-operator-answer' && row.questionId === pending.questionId && row.fieldId === pending.fieldId);
  assert(typeof row.answer === 'string' && pending.choices.includes(row.answer));
  return row.answer;
}

// freeze a bounded owner-only receipt without following links or accepting an inode replacement
async function privateBytes(path, limit = 16 * 1024) {
  const meta = await lstat(path, { bigint: true });
  assert(meta.isFile() && !meta.isSymbolicLink() && meta.uid === BigInt(process.getuid()) && meta.nlink === 1n
    && (meta.mode & 0o177n) === 0n && meta.size <= BigInt(limit) && await realpath(path) === path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // compare the exact authority-bearing file metadata on both sides of the read
    const same = value => ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(key => value[key] === meta[key]);
    assert(same(await file.stat({ bigint: true })));
    const bytes = Buffer.alloc(Number(meta.size) + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    assert(bytesRead === Number(meta.size) && same(await file.stat({ bigint: true })) && same(await lstat(path, { bigint: true })));
    assert.equal(await realpath(path), path);
    return { bytes: bytes.subarray(0, bytesRead), meta };
  } finally { await file.close(); }
}

// reading a private witness may update access time but cannot change its content or identity
function requireFrozenBytes(current, frozen) {
  assert.deepEqual(current.bytes, frozen.bytes);
  for (const key of ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']) assert.equal(current.meta[key], frozen.meta[key]);
}

// decode only the fixed private evidence paths used by the original controller
async function privateJson(path) { return JSON.parse((await privateBytes(path)).bytes.toString('utf8')); }

// check that the copied scope and browser identify this still-live original controller namespace
async function loadTarget(parsed) {
  for (const path of [root, evidence, parsed.profilePath]) {
    const meta = await lstat(path);
    assert(meta.isDirectory() && !meta.isSymbolicLink() && meta.uid === process.getuid() && (meta.mode & 0o077) === 0 && await realpath(path) === path);
  }
  const scope = JSON.parse((await privateBytes(`${evidence}/scope.json`, 64 * 1024)).bytes.toString('utf8'));
  assert(scope.schema === 'rac-stock-omx-probe-scope/v1' && scope.fixtureRoot === root && scope.uid === process.getuid());
  // an original fixture receipt cannot authorize a replacement network or process namespace
  for (const name of ['pid', 'net', 'mnt', 'ipc']) assert.equal(await readlink(`/proc/self/ns/${name}`), scope.namespaces[name]);
  const ready = await privateJson(`${evidence}/product-ready-initial.json`);
  const target = validateRetainedTarget(await privateJson(`${evidence}/product-session-target.json`), parsed.baseUrl);
  assert(ready.schema === 'rac-disposable-stock-omx-product-ready/v1' && ready.nonce === scope.nonce && ready.baseUrl === target.baseUrl
    && ready.provider === 'stock-omx' && ready.providerSelected === true && ready.bootMode === 'initial' && ready.persistedAgentCount === 0);
  assert.deepEqual(ready.namespaces, scope.namespaces);
  // neither a closed initial controller nor a recovered replacement may be readmitted here
  for (const name of ['product-closed-initial.json', 'product-ready-recover.json']) {
    try { await lstat(`${evidence}/${name}`); assert.fail('not original live controller'); }
    catch (error) { assert.equal(error.code, 'ENOENT'); }
  }
  return { scope, target };
}

// read same-origin authenticated product responses only; waits here bound machine activity
async function read(page, path) {
  const result = await page.evaluate(async path => {
    const response = await fetch(path, { credentials: 'same-origin', signal: AbortSignal.timeout(30_000) });
    return { status: response.status, text: await response.text() };
  }, path);
  assert(result.status === 200 && Buffer.byteLength(result.text) <= 4 * 1024 * 1024);
  return JSON.parse(result.text);
}

// preserve the original signed active device without reading or copying cookie data
async function signedSession(page) { return projectRestoreSession(await read(page, '/api/auth/session'), true); }

// sample the same signed device on either side of the bounded history and queue read
async function sampleState(page, target, csrf, expectedUserIds) {
  assert.equal((await signedSession(page)).csrfToken, csrf);
  const prefix = `/api/agents/${target.agentId}`;
  const before = await read(page, '/api/dashboard');
  const queue = await read(page, `${prefix}/queued-prompts`);
  const transcript = await read(page, `${prefix}/transcript?limit=200`);
  const after = await read(page, '/api/dashboard');
  assert.equal((await signedSession(page)).csrfToken, csrf);
  const userIds = workflowUserIds(transcript);
  // no admission or reply may create another ordinary product prompt
  if (expectedUserIds !== undefined) assert.deepEqual(userIds, expectedUserIds);
  return { before, queue, transcript, after, userIds };
}

// pending callback readback remains strict and may not silently retry a changed question
async function snapshot(page, target, csrf, index, receipt, expectedUserIds) {
  const { before, queue, transcript, after, userIds } = await sampleState(page, target, csrf, expectedUserIds);
  // while pending compare both the exact callback and the readback state
  const project = dashboard => index === undefined ? { state: projectRetainedState(target, dashboard, queue, transcript) }
    : projectPendingInterview(target, dashboard, queue, transcript, index, receipt);
  const left = project(before), right = project(after);
  assert.deepEqual(left, right);
  return { ...right, userIds };
}

// only incomplete machine settlement may be retried; an assertion refusal is never swallowed
export async function waitForSettledInterview(read, pause) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await pause(250);
  }
  throw new WorkflowQualificationError('pending-interview-terminal-not-observed');
}

// collect the actual exact terminal rather than trusting an earlier dashboard attention flag
async function settledSnapshot(page, target, csrf, receipt, finalQuestion, expectedUserIds) {
  return waitForSettledInterview(async () => {
    const { before, queue, transcript, after, userIds } = await sampleState(page, target, csrf, expectedUserIds);
    const state = projectSettledInterview(target, before, after, queue, transcript, receipt, finalQuestion);
    return state === undefined ? undefined : { state, userIds };
  }, ms => page.waitForTimeout(ms));
}

// publish only an answer whose actual browser submission returned HTTP 204
async function persistAcceptedRound(admission, pressure, answer, questionWrites, mutationFenceClean) {
  assert(answer.httpStatus === 204 && (answer.round === 1 || answer.round === 2) && (!pressure || answer.round === 2));
  const path = acceptedRoundPath(pressure, answer.round);
  const record = { schema: 'rac-stock-omx-product-interview-answer-accepted/v1', nonce: admission.nonce,
    agentId: admission.agentId, conversationId: admission.conversationId, originalTurnId: admission.originalTurnId,
    ...answer, ordinaryPromptWrites: 0, slashPromptWrites: 0, questionWrites, mutationFenceClean };
  const raw = `${JSON.stringify(record)}\n`;
  assert(Buffer.byteLength(raw) <= 16 * 1024);
  // never overwrite an old answer witness or manufacture it during a read-only inspection
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(raw); await handle.sync(); }
  finally { await handle.close(); }
  const directory = await open(evidence, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
}

// each admitted round gets its own immutable witness in the existing private evidence directory
function acceptedRoundPath(pressure, round) {
  return `${evidence}/product-pending-interview${pressure ? '-pressure' : ''}-answer-${round}-accepted.json`;
}

// transmit only bounded private verification frames to the exact coordinator
function emit(row) {
  const json = JSON.stringify(row);
  assert(Buffer.byteLength(json) <= 16 * 1024);
  process.stdout.write(`${json}\n`);
}

// blank input is never an answer; wait indefinitely for an explicit machine frame
async function receive(input) {
  for (;;) {
    const row = await input.next();
    // a lost transport supplies no authorization and does not cancel the native callback
    assert(!row.done && Buffer.byteLength(row.value) <= 16 * 1024);
    if (row.value.trim() !== '') return JSON.parse(row.value);
  }
}

// re-open only the original signed profile and the exact already pending interview
async function run(parsed) {
  let context, page, fence, target, admission, csrf, state, inspectReceipt;
  let gate = 'pending-interview-target';
  let status = 'unsafe';
  let violation = false;
  const effects = new Map();
  let questionWrites = 0;
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const input = reader[Symbol.asyncIterator]();
  try {
    const binding = await loadTarget(parsed);
    target = binding.target;
    const startIndex = parsed.pressureRound === true || parsed.inspectSettledOnly === true ? 1 : 0;
    const selectedAdmissionPath = startIndex === 1 ? pressureAdmissionPath : admissionPath;
    let prior, priorBytes;
    let frozen;
    const priorProof = [];
    // pressure inspection must also bind the actual previous question in its original admission
    if (startIndex === 1) {
      gate = 'pending-interview-prior-admission';
      priorBytes = await privateBytes(admissionPath, 64 * 1024);
      prior = validatePendingInterviewAdmission(JSON.parse(priorBytes.bytes.toString('utf8')), target, binding.scope.nonce);
      admission = prior;
    }
    // settled-only inspection binds the actual consumed pressure admission without opening a question fence
    if (!parsed.inspectOnly || parsed.inspectSettledOnly) {
      gate = 'pending-interview-admission';
      frozen = await privateBytes(selectedAdmissionPath, 64 * 1024);
      const value = JSON.parse(frozen.bytes.toString('utf8'));
      admission = startIndex === 1 ? validatePressureInterviewAdmission(value, prior, target, binding.scope.nonce)
        : validatePendingInterviewAdmission(value, target, binding.scope.nonce);
      const trace = (await privateBytes(tracePath, 64 * 1024)).bytes;
      // the completed turn may append a terminal to the original physical prefix
      assert((parsed.inspectSettledOnly ? trace.length > admission.traceBytes : trace.length === admission.traceBytes)
        && createHash('sha256').update(trace.subarray(0, admission.traceBytes)).digest('hex') === admission.traceSha256);
      // preserve every first-round witness; no first answer or original claim may be replaced
      if (startIndex === 1) {
        const files = [
          [admissionPath, 64 * 1024, admission.priorAdmissionSha256, priorBytes],
          [`${evidence}/product-pending-interview-claimed.json`, 64 * 1024, admission.priorClaimSha256],
          [`${evidence}/product-pending-interview-events.jsonl`, 256 * 1024, admission.priorEventsSha256],
          [parsed.inspectSettledOnly ? `${evidence}/product-pending-interview-pressure-first-journal.json`
            : `${root}/rac/.data/native-question-answers/journal.json`, 512 * 1024, admission.firstAnswerJournalSha256],
        ];
        for (const [path, limit, digest, previous] of files) {
          const raw = await privateBytes(path, limit);
          assert(createHash('sha256').update(raw.bytes).digest('hex') === digest);
          // the old admission must still be the same physical receipt used to validate this one
          if (previous !== undefined) requireFrozenBytes(raw, previous);
          priorProof.push({ path, limit, raw });
        }
      }
    }
    // an answer witness from a prior attempt cannot be overwritten after another submission
    if (!parsed.inspectOnly) {
      for (let round = startIndex + 1; round <= 2; round++) {
        try { await lstat(acceptedRoundPath(startIndex === 1, round)); assert.fail('answer witness exists'); }
        catch (error) { assert.equal(error.code, 'ENOENT'); }
      }
    }
    // keep the original immutable admission and target checked throughout retained answers
    const checkAdmission = async () => {
      const current = await privateBytes(selectedAdmissionPath, 64 * 1024);
      requireFrozenBytes(current, frozen);
      // only check the frozen first-answer journal before the second write; a successful answer changes it
      for (const proof of priorProof) requireFrozenBytes(await privateBytes(proof.path, proof.limit), proof.raw);
      assert.deepEqual(await loadTarget(parsed), binding);
      assert(!violation);
    };
    const origin = new URL(target.baseUrl);
    gate = 'pending-interview-browser';
    context = await chromium.launchPersistentContext(parsed.profilePath, { headless: true, serviceWorkers: 'block', viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1, reducedMotion: 'reduce', args: ['--disable-gpu'] });
    context.setDefaultTimeout(30_000);
    context.setDefaultNavigationTimeout(30_000);
    // record only the actual allowed response status, never native or credential content
    context.on('response', response => { if (effects.has(response.request())) effects.set(response.request(), response.status()); });
    context.on('requestfailed', request => { if (effects.has(request)) effects.set(request, -1); });
    await context.route('**/*', route => {
      const req = route.request(), url = new URL(req.url()), method = req.method();
      // constrain the renderer to the one live private origin
      if (url.origin !== origin.origin) {
        if (['about:', 'data:'].includes(url.protocol) && ['GET', 'HEAD'].includes(method)) return route.continue();
        violation = true;
        return route.abort('blockedbyclient');
      }
      const refuse = () => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"Excluded disposable qualification action"}' });
      // exclude unrelated automatic host probes and preserve actual product reads
      if (method === 'GET' && ['/api/agents/updates', '/api/server/update-available'].includes(url.pathname)) return refuse();
      if (method === 'GET' || method === 'HEAD') return route.continue();
      let body;
      try {
        const raw = req.postData();
        if (raw !== null) { assert(Buffer.byteLength(raw) <= 65_536); body = req.postDataJSON(); }
      } catch { violation = true; return route.abort('blockedbyclient'); }
      const decision = pendingInterviewMutationPolicy(target, violation ? undefined : fence, method, url.pathname, body, url.search, csrf, req.headers()['x-csrf-token']);
      if (decision === 'housekeeping') return refuse();
      if (decision === 'ticket') return route.continue();
      if (decision === 'question') { questionWrites++; effects.set(req, null); return route.continue(); }
      violation = true;
      return route.abort('blockedbyclient');
    });
    await context.routeWebSocket(url => url.protocol !== 'ws:' || url.host !== origin.host, socket => {
      violation = true;
      void socket.close({ code: 1008, reason: 'off-origin blocked' });
    });
    gate = 'pending-interview-signed-session';
    assert(context.pages().length <= 1);
    page = context.pages()[0] ?? await context.newPage();
    await page.goto(target.baseUrl, { waitUntil: 'domcontentloaded' });
    csrf = (await signedSession(page)).csrfToken;
    const options = { page, baseUrl: target.baseUrl, csrfToken: csrf, agentId: target.agentId, threadId: target.conversationId };
    gate = 'pending-interview-rendered-question';
    await verifyProductAgentPanel(options);
    // read only the current settled renderer; it cannot replay or retroactively certify an old UI answer
    if (parsed.inspectSettledOnly) {
      gate = 'pending-interview-settled-inspection';
      await checkAdmission();
      const finalQuestion = { id: admission.pendingQuestionId, field: admission.pendingField };
      const before = await settledSnapshot(page, target, csrf, admission, finalQuestion);
      const after = await settledSnapshot(page, target, csrf, admission, finalQuestion, before.userIds);
      assert.deepEqual(before, after);
      await checkAdmission();
      assert(!violation && questionWrites === 0 && effects.size === 0);
      state = after.state;
      inspectReceipt = { schema: settledInspectSchema, agentId: target.agentId, conversationId: target.conversationId,
        originalTurnId: admission.originalTurnId, state, renderedAgentPanel: true,
        promptWrites: 0, slashWrites: 0, questionWrites: 0, closeWrites: 0 };
      status = 'complete';
    } else {
      const before = await snapshot(page, target, csrf, startIndex, admission);
      state = before.state;
      await verifyUnansweredForm(page.getByRole('region', { name: 'Agent question' }), before.question);
      assert(!violation);
      assert.deepEqual(await snapshot(page, target, csrf, startIndex, admission), before);
      // read-only inspection supplies the exact native field to the independent host verifier
      if (parsed.inspectOnly) {
        inspectReceipt = { schema: inspectSchema, agentId: target.agentId, conversationId: target.conversationId,
          questionId: before.question.id, field: before.question.field, priorSettledId: state.latestSettledId,
          renderedQuestion: true, promptWrites: 0, slashWrites: 0, questionWrites: 0 };
        status = 'complete';
      } else {
        gate = 'pending-interview-supervisor-gate';
        await parkProductBrowser(page);
        emit({ type: 'pending-interview-ready', agentId: target.agentId, conversationId: target.conversationId,
          originalTurnId: admission.originalTurnId, originalQuestionId: admission.originalQuestionId, state,
          ...(startIndex === 1 ? { pendingQuestionId: admission.pendingQuestionId } : {}) });
        assert.deepEqual(await receive(input), { type: 'pending-interview-ready-verified' });
        await checkAdmission();
        await verifyProductAgentPanel(options);
        assert.deepEqual(await snapshot(page, target, csrf, startIndex, admission, before.userIds), before);
        // only the remaining explicit answers may cross the fence; resolved rounds cannot be replayed
        fence = workflowMutationFence(target.agentId, before.question, startIndex);
        gate = 'pending-interview-execution';
        const receipt = await qualifyProductDeepInterview({ ...options, fence, retainedPending: { question: before.question, startIndex,
          ...(startIndex === 1 ? { priorQuestionId: prior.originalQuestionId } : {}) },
          async observePending(pending) {
            emit({ type: 'workflow-pending', pending });
            assert.deepEqual(await receive(input), { type: 'workflow-pending-verified' });
          },
          async askOperator(pending) {
            emit({ type: 'workflow-operator', pending });
            return explicitPendingInterviewAnswer(await receive(input), pending);
          },
          async observeAccepted(answer) {
            // durable response evidence precedes every subsequent machine read or final-verifier gate
            await persistAcceptedRound(admission, startIndex === 1, answer, questionWrites, !violation);
          },
          async verifyRetainedQuestion(question, index) {
            await checkAdmission();
            const current = await snapshot(page, target, csrf, index, admission, before.userIds);
            assert.deepEqual(current.question, question);
            assert(!violation && questionWrites === index - startIndex && [...effects.values()].every(value => value === 204));
          },
        });
        fence = undefined;
        gate = 'pending-interview-terminal';
        const lastRound = receipt.rounds.at(-1);
        state = (await settledSnapshot(page, target, csrf, admission, { id: lastRound.questionId, field: lastRound.field }, before.userIds)).state;
        assert(state.settled && state.latestSettledId === `${admission.originalTurnId}:settled` && state.latestSettledOutcome === 'done');
        assert(!violation && questionWrites === 2 - startIndex && effects.size === 2 - startIndex && [...effects.values()].every(value => value === 204));
        await parkProductBrowser(page);
        emit({ type: 'deep-interview-complete', receipt: { ...receipt, retainedPending: true, originalTurnId: admission.originalTurnId,
          ordinaryPromptWrites: 0, slashPromptWrites: 0, questionWrites,
          // report only current-browser observations; the supervisor independently joins the prior resolved round
          ...(startIndex === 1 ? { retainedStartRound: 2, priorRecoveredRounds: 1 } : {}) } });
        assert.deepEqual(await receive(input), { type: 'deep-interview-verified' });
        status = 'complete';
      }
    }
  } catch (error) {
    // no failure may trigger cancellation, a replay, or a replacement login
    if (['pending-interview-execution', 'pending-interview-terminal', 'pending-interview-settled-inspection'].includes(gate) && (error instanceof WorkflowQualificationError || error instanceof QuestionQualificationError)
        && /^[a-z0-9-]{1,80}$/u.test(error.gate)) gate = error.gate;
    state = null;
  } finally {
    fence = undefined;
    reader.close();
    // close only this temporary renderer and leave the native holder intact
    if (context !== undefined) {
      try { if (page !== undefined) await parkProductBrowser(page); } catch { violation = true; }
      try { await context.close(); } catch { violation = true; }
    }
  }
  const effectUnknown = violation || [...effects.values()].some(value => value !== 204) || status !== 'complete';
  if (effectUnknown) status = 'unsafe';
  // inspection reports only the verified zero-write projection, never a candidate on failure
  if (parsed.inspectOnly) {
    emit(status === 'complete' && questionWrites === 0 ? inspectReceipt : { schema: parsed.inspectSettledOnly ? settledInspectSchema : inspectSchema, status: 'refused', gate });
  } else {
    emit({ type: 'pending-interview-finished', agentId: target?.agentId ?? null, conversationId: target?.conversationId ?? null,
      originalTurnId: admission?.originalTurnId ?? null, status, state,
      ...(status === 'complete' ? {} : { gate: violation ? 'pending-interview-fence' : gate }), mutationCount: questionWrites,
      ordinaryPromptWrites: 0, slashPromptWrites: 0, questionWrites, closeWrites: 0, effectUnknown });
  }
  if (status !== 'complete') process.exitCode = 1;
}

// imports are side-effect-free; no generic browser source or command path is accepted
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { await run(parsePendingInterviewArgs(process.argv.slice(2))); }
  catch { emit({ type: 'pending-interview-refused', gate: 'pending-interview-arguments' }); process.exitCode = 1; }
}
