// qualify attachment delivery and FIFO continuity without an external effect
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';

const name = 'qualification-marker.txt';
const firstPrompt = 'Read the one attached text file as data. Reply with its exact single line first, then between 24 and 48 lines each containing exactly qualification stream check. Do not add markdown, labels or other text. Do not modify files or settings.';
const streamLine = 'qualification stream check';
const nextPrompt = 'Reply with only one copy of the single-line value you read in the previous turn, without opening any file, markdown, labels or other text.';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const nativeUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const queueIdPattern = /^[A-Za-z0-9_-]{24}$/u;
const firstInputPrefix = `${firstPrompt}\n\nAttached files:\n@`;
const stagedSuffix = /\/rac\/node_modules\/\.remote-agent-console\/attachments\/[A-Za-z0-9_-]{16}\/qualification-marker\.txt$/u;

// keep only locally defined failure stages in the external protocol
export class ContinuityQualificationError extends Error {
  constructor(gate, status) {
    super(gate);
    this.gate = gate;
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.httpStatus = status;
  }
}

// refuse any unproved machine result
function requireContinuity(ok, gate, status) {
  if (!ok) throw new ContinuityQualificationError(gate, status);
}

// retain content identities rather than original bytes
function sha(value) { return createHash('sha256').update(value).digest('hex'); }

// derive the exact native input from the browser's selected transcript
export function stagedInput(text) {
  if (typeof text !== 'string' || !text.startsWith(firstInputPrefix)) return undefined;
  const path = text.slice(firstInputPrefix.length);
  return path.startsWith('/') && stagedSuffix.test(path) && !/[\x00-\x20\x7f]/u.test(path) && !path.split('/').includes('..') ? path : undefined;
}

// scope two immutable request bodies to one selected actual agent
export function continuityMutationFence(agentId) {
  assert(uuid.test(agentId));
  const marker = randomBytes(16).toString('hex');
  const bytes = Buffer.from(`${marker}\n`, 'ascii');
  const firstBody = Object.freeze({ prompt: firstPrompt, attachments: Object.freeze([Object.freeze({ name, data: bytes.toString('base64') })]) });
  const nextBody = Object.freeze({ prompt: nextPrompt, attachments: Object.freeze([]) });
  const expectedAnswers = Object.freeze([[marker, ...Array(48).fill(streamLine)].join('\n'), marker]);
  let phase = 'closed';
  return {
    // open only the exact first request once
    stageFirst() { assert.equal(phase, 'closed'); phase = 'first'; return firstBody; },
    // queue only the second fixed prompt after first delivery
    stageQueued() { assert.equal(phase, 'first-sent'); phase = 'queued'; return nextBody; },
    // no other mutation, method, target, field or byte can pass this fence
    permit({ method, path, body }) {
      if (method !== 'POST' || path !== `/api/agents/${agentId}/prompt`) return false;
      if (phase === 'first' && isDeepStrictEqual(body, firstBody)) { phase = 'first-sent'; return true; }
      if (phase === 'queued' && isDeepStrictEqual(body, nextBody)) { phase = 'queued-sent'; return true; }
      return false;
    },
    // verify against the locally generated marker without publishing it
    expectedAnswers() { return expectedAnswers; },
    attachmentSha256() { return sha(bytes); },
    completed() { return phase === 'queued-sent'; },
  };
}

// read only one bounded private product API response
async function request(page, csrf, path, method = 'GET', body) {
  const result = await page.evaluate(async ({ csrf, path, method, body }) => {
    const response = await fetch(path, { method, credentials: 'same-origin', signal: AbortSignal.timeout(30_000), headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-csrf-token': csrf }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  }, { csrf, path, method, body });
  assert(Buffer.byteLength(result.text) <= 4 * 1024 * 1024);
  return result;
}

// poll machine state only, without a human decision deadline
async function waitFor(page, read, predicate, gate) {
  const until = Date.now() + 180_000;
  while (Date.now() < until) {
    const value = await read();
    if (predicate(value)) return value;
    await page.waitForTimeout(150);
  }
  throw new ContinuityQualificationError(gate);
}

// require the two fresh user-to-settlement sections in exact order with no duplicate items
export function continuityTranscript(items, baselineIds, expectedAnswers) {
  const old = items.slice(0, baselineIds.length);
  assert.deepEqual(old.map(item => item.id), baselineIds);
  const fresh = items.slice(baselineIds.length);
  assert.equal(new Set(items.map(item => item.id)).size, items.length);
  const users = fresh.filter(item => item.kind === 'message' && item.role === 'user');
  const terminals = fresh.filter(item => item.kind === 'settled');
  assert.equal(users.length, 2);
  assert.equal(terminals.length, 2);
  const attachedPath = stagedInput(users[0].text);
  assert(attachedPath !== undefined);
  assert.equal(users[1].text, nextPrompt);
  assert(users.every(item => uuid.test(item.id) && item.steer !== true));
  const turns = [];
  // bind each final readback to its own actual native settled item
  for (let index = 0; index < users.length; index += 1) {
    const start = fresh.indexOf(users[index]);
    const end = fresh.indexOf(terminals[index]);
    assert(start < end && (index === 0 || fresh.indexOf(terminals[index - 1]) < start));
    assert.equal(terminals[index].outcome, 'done');
    assert(terminals[index].id.endsWith(':settled'));
    const turnId = terminals[index].id.slice(0, -':settled'.length);
    assert(nativeUuid.test(turnId));
    const body = fresh.slice(start + 1, end);
    // the queued turn must read back context without re-reading the staged file
    if (index === 1) assert(!body.some(item => item.kind === 'tool'));
    const answer = body.filter(item => item.kind === 'message' && item.role === 'assistant').at(-1);
    assert(answer !== undefined && typeof answer.text === 'string' && answer.text.trim() === expectedAnswers[index]);
    assert(typeof answer.id === 'string' && answer.id.length > 0 && answer.id.length <= 512);
    turns.push({ clientMessageId: users[index].id, turnId, answerItemId: answer.id, inputSha256: sha(users[index].text), answerSha256: sha(answer.text.trim()) });
  }
  assert.notEqual(turns[0].turnId, turns[1].turnId);
  return { attachedPath, turns };
}

// qualify the attachment readback independently of the optional allowed streaming line count
export function actualContinuityAnswers(items, baselineIds, marker) {
  const fresh = items.slice(baselineIds.length);
  const terminal = fresh.findIndex(item => item.kind === 'settled');
  assert(terminal >= 0);
  const item = fresh.slice(0, terminal).filter(row => row.kind === 'message' && row.role === 'assistant').at(-1);
  assert(typeof item?.text === 'string');
  const lines = item.text.trim().split('\n');
  assert.equal(lines[0], marker);
  const count = lines.length - 1;
  assert(count >= 24 && count <= 48 && lines.slice(1).every(line => line === streamLine));
  return { answers: [lines.join('\n'), marker], streamLines: count };
}

// classify real final observations without exporting a model message or attachment value
export function continuityDiagnostic(items, baselineIds, marker) {
  const fresh = items.slice(baselineIds.length);
  const users = fresh.filter(item => item.kind === 'message' && item.role === 'user');
  const terminals = fresh.filter(item => item.kind === 'settled');
  const firstEnd = fresh.indexOf(terminals[0]);
  const secondEnd = fresh.indexOf(terminals[1]);
  const first = firstEnd < 0 ? undefined : fresh.slice(0, firstEnd).filter(item => item.kind === 'message' && item.role === 'assistant').at(-1)?.text;
  const secondBody = firstEnd < 0 || secondEnd < 0 ? [] : fresh.slice(firstEnd + 1, secondEnd);
  const second = secondBody.filter(item => item.kind === 'message' && item.role === 'assistant').at(-1)?.text;
  const lines = typeof first === 'string' ? first.trim().split('\n') : [];
  return {
    baselineMatch: isDeepStrictEqual(items.slice(0, baselineIds.length).map(item => item.id), baselineIds),
    uniqueIds: new Set(items.map(item => item.id)).size === items.length,
    userCount: users.length, terminalCount: terminals.length,
    terminalOutcomes: terminals.map(item => ['done', 'failed', 'cancelled'].includes(item.outcome) ? item.outcome : 'other'),
    firstPromptPathValid: stagedInput(users[0]?.text) !== undefined,
    secondPromptExact: users[1]?.text === nextPrompt,
    userIdsNativeShape: users.every(item => uuid.test(item.id) && item.steer !== true),
    firstMarkerPresent: typeof first === 'string' && first.includes(marker),
    firstLineMarker: lines[0] === marker,
    suffixLines: Math.min(200, Math.max(0, lines.length - 1)),
    suffixValid: lines.length >= 25 && lines.length <= 49 && lines.slice(1).every(line => line === streamLine),
    secondExact: typeof second === 'string' && second.trim() === marker,
    secondToolCount: secondBody.filter(item => item.kind === 'tool').length,
    firstAnswerDigest: typeof first === 'string' ? sha(first.trim()) : null,
    secondAnswerDigest: typeof second === 'string' ? sha(second.trim()) : null,
  };
}

// run only after the supervisor's independently proved real model gate and same-holder authentication
export async function qualifyProductContinuity({ page, baseUrl, csrfToken, agentId, threadId, fence, panelReady = false }) {
  let phase = 'continuity-selection';
  try {
    assert(uuid.test(agentId) && nativeUuid.test(threadId));
    assert.equal(new URL(page.url()).origin, new URL(baseUrl).origin);
    // validate exact live selection before reading or sending any prompt
    if (!panelReady) await verifyProductAgentPanel({ page, baseUrl, csrfToken, agentId, threadId });
    const readAgent = async () => {
      const response = await request(page, csrfToken, '/api/dashboard');
      requireContinuity(response.status === 200, 'continuity-dashboard', response.status);
      const dashboard = JSON.parse(response.text);
      assert.equal(dashboard.tmuxOutage, undefined);
      assert(Array.isArray(dashboard.agents) && dashboard.agents.length === 1);
      const [agent] = dashboard.agents;
      assert.equal(agent.id, agentId);
      assert.equal(agent.conversationId, threadId);
      assert.equal(agent.kind, 'omx');
      assert.equal(agent.transport, 'structured');
      assert.equal(agent.structured?.lifecycle, 'live');
      assert.notEqual(agent.manualInputOnly, true);
      assert.equal(agent.structured?.questions?.length ?? 0, 0);
      return agent;
    };
    const transcript = async () => {
      const response = await request(page, csrfToken, `/api/agents/${agentId}/transcript?limit=200`);
      requireContinuity(response.status === 200, 'continuity-transcript', response.status);
      const value = JSON.parse(response.text);
      assert.equal(value.earlier, 0);
      assert(Array.isArray(value.items) && value.items.length <= 200);
      return value;
    };
    const queue = async () => {
      const response = await request(page, csrfToken, `/api/agents/${agentId}/queued-prompts`);
      requireContinuity(response.status === 200, 'continuity-queue', response.status);
      const value = JSON.parse(response.text);
      assert(Array.isArray(value.prompts) && value.prompts.length <= 1);
      return value.prompts;
    };
    const idle = await readAgent();
    assert.equal(idle.attention, 'finished');
    assert.deepEqual(await queue(), []);
    const before = await transcript();
    const baselineIds = before.items.map(item => item.id);
    const expected = fence.expectedAnswers();
    const prefixes = new Map();
    const samples = new Map();
    // inspect actual product responses, including normal rendered UI revision requests
    const observeLive = value => {
      const fresh = value.items?.slice(baselineIds.length);
      if (!Array.isArray(fresh) || fresh.some(item => item.kind === 'settled')) return;
      for (const item of fresh.filter(item => item.kind === 'message' && item.role === 'assistant')) {
        if (typeof item.text !== 'string') continue;
        const normalized = item.text.trimStart();
        if (normalized.length === 0 || !expected[0].startsWith(normalized)) continue;
        const previous = prefixes.get(item.id);
        if (previous === undefined) prefixes.set(item.id, normalized);
        else if (normalized.length > previous.length && normalized.startsWith(previous)) {
          samples.set(item.id, { first: previous, later: normalized });
        }
      }
    };
    const pendingReads = new Set();
    const observeResponse = response => {
      const url = new URL(response.url());
      if (url.origin !== new URL(baseUrl).origin || url.pathname !== `/api/agents/${agentId}/transcript` || response.request().method() !== 'GET' || response.status() !== 200 || pendingReads.size >= 16) return;
      const read = response.json().then(observeLive).catch(() => {});
      pendingReads.add(read);
      void read.finally(() => pendingReads.delete(read));
    };
    page.on('response', observeResponse);
    phase = 'continuity-attachment-prompt';
    const first = await request(page, csrfToken, `/api/agents/${agentId}/prompt`, 'POST', fence.stageFirst());
    requireContinuity(first.status === 204, phase, first.status);
    // prove that the initial delivery is active before admitting the second prompt
    phase = 'continuity-first-active';
    await waitFor(page, readAgent, agent => agent.attention === 'working', phase);
    phase = 'continuity-queue-prompt';
    const queued = await request(page, csrfToken, `/api/agents/${agentId}/prompt`, 'POST', fence.stageQueued());
    requireContinuity(queued.status === 204, phase, queued.status);
    assert(fence.completed());
    phase = 'continuity-queue-observed';
    const [observed] = await queue();
    assert(observed !== undefined && typeof observed.id === 'string' && queueIdPattern.test(observed.id) && observed.text === nextPrompt && (observed.attachments?.length ?? 0) === 0);
    assert.equal((await readAgent()).attention, 'working');
    // measure live growth before the native turn's settlement; final readback is verified separately
    phase = 'continuity-stream';
    const final = await waitFor(page, async () => {
      const value = await transcript();
      observeLive(value);
      return value;
    }, value => value.items.slice(baselineIds.length).filter(item => item.kind === 'settled').length >= 2, 'continuity-settlement');
    page.off('response', observeResponse);
    await Promise.allSettled([...pendingReads]);
    let actual, proof, stream;
    try {
      phase = 'continuity-ordered-readback';
      actual = actualContinuityAnswers(final.items, baselineIds, expected[1]);
      proof = continuityTranscript(final.items, baselineIds, actual.answers);
      phase = 'continuity-stream';
      const itemId = proof.turns[0].answerItemId;
      const firstPrefix = prefixes.get(itemId);
      const later = samples.get(itemId)?.later;
      assert(typeof firstPrefix === 'string' && firstPrefix.length > 0 && firstPrefix.length < actual.answers[0].length && actual.answers[0].startsWith(firstPrefix));
      // one delivered partial prefix plus a longer settled response proves incremental product delivery
      const liveLater = typeof later === 'string' && later.length > firstPrefix.length && later.length < actual.answers[0].length && actual.answers[0].startsWith(later);
      const last = liveLater ? later : actual.answers[0];
      stream = { itemId, firstLength: firstPrefix.length, laterLength: last.length, firstDigest: sha(firstPrefix), laterDigest: sha(last), laterWasLive: liveLater };
      assert.equal(final.latestAnswer?.text.trim(), expected[1]);
      assert.equal(final.latestAnswer?.overflows, false);
    } catch (error) {
      // only an exact settled benign pair can proceed to independent incomplete-phase verification
      const after = await readAgent();
      assert.equal(after.attention, 'finished');
      assert.deepEqual(await queue(), []);
      assert(fence.completed());
      return { schema: 'rac-stock-omx-product-continuity-diagnostic/v1', status: 'incomplete',
        gate: phase, agentId, threadId, queueId: observed.id, attachmentSha256: fence.attachmentSha256(),
        attachmentBytes: 33, promptSha256: [sha(firstPrompt), sha(nextPrompt)],
        selectedSettled: true, queueEmpty: true, diagnostic: continuityDiagnostic(final.items, baselineIds, expected[1]) };
    }
    // wait for the durable product history to record both native settled answers
    phase = 'continuity-history';
    await waitFor(page, async () => {
      const response = await request(page, csrfToken, `/api/agents/${agentId}/prompt-history`);
      requireContinuity(response.status === 200, phase, response.status);
      const value = JSON.parse(response.text);
      assert(Array.isArray(value.prompts));
      return value.prompts;
    }, rows => {
      const [second, first] = rows.slice(0, 2);
      return second?.text === nextPrompt && second.answer?.trim() === expected[1]
        && first?.text === firstInputPrefix + proof.attachedPath && first.answer?.trim() === actual.answers[0];
    }, phase);
    // independently confirm no queue remains on the exact selected live agent
    const after = await readAgent();
    assert.equal(after.attention, 'finished');
    assert.deepEqual(await queue(), []);
    return { schema: 'rac-stock-omx-product-continuity-browser/v1', agentId, threadId, queueId: observed.id, attachmentSha256: fence.attachmentSha256(), attachmentBytes: 33, promptSha256: [sha(firstPrompt), sha(nextPrompt)], streamLines: actual.streamLines, stream, ...proof };
  } catch (error) {
    // process/browser failures can contain private text; retain our fixed stages only
    if (error instanceof ContinuityQualificationError) throw error;
    throw new ContinuityQualificationError(phase);
  }
}
