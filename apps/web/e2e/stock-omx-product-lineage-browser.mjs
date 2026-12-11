// exercise cold Resume and Fork through the same contained no-model product browser
import assert from 'node:assert/strict';
import { link, lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { activateStockOmxProductBrowser } from './stock-omx-product-activation-browser.mjs';
import { parkProductBrowser, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';

const evidence = '/tmp/s-000000000001/evidence';
let phase = 'initial';

// issue only the fixed lineage driver's same-origin product requests
async function request(page, csrf, path, method = 'GET', body) {
  return await page.evaluate(async ({ csrf, path, method, body }) => {
    const r = await fetch(path, { method, credentials: 'same-origin', signal: AbortSignal.timeout(120_000),
      headers: method === 'GET' ? {} : { 'x-csrf-token': csrf, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, text: await r.text() };
  }, { csrf, path, method, body });
}

// keep unredacted response data entirely within the private browser
async function read(page, csrf, path) {
  const result = await request(page, csrf, path);
  assert.equal(result.status, 200);
  assert(Buffer.byteLength(result.text) <= 256 * 1024);
  return JSON.parse(result.text);
}

// require an actual settled operator view with no ordinary model admission
async function proveAgent(page, csrf, agent) {
  assert.equal(agent.kind, 'omx');
  assert.equal(agent.transport, 'structured');
  assert.equal(agent.structured?.lifecycle, 'live');
  assert.equal(agent.attention, 'finished');
  const prefix = `/api/agents/${agent.id}`;
  const transcript = await read(page, csrf, `${prefix}/transcript?limit=200`);
  assert(Array.isArray(transcript.items));
  assert(transcript.items.length >= 1);
  assert(transcript.items.every(item => item.kind === 'settled' && item.outcome === 'done'));
  const last = transcript.items.at(-1);
  assert.match(last.id, /:settled$/u);
  assert.deepEqual(await read(page, csrf, `${prefix}/prompt-history`), { prompts: [] });
  assert.deepEqual(await read(page, csrf, `${prefix}/queued-prompts`), { prompts: [] });
  return { agentId: agent.id, threadId: agent.conversationId, settledTurnId: last.id.slice(0, -8) };
}

// park the real browser before the independent supervisor checks host births and lineage
async function checkpoint(page, baseUrl, step, candidates) {
  await parkProductBrowser(page);
  const candidate = `${evidence}/product-lineage-${step}-candidate.json`;
  const proof = `${evidence}/product-lineage-${step}-proof.json`;
  const temporary = `${candidate}.tmp`;
  const raw = JSON.stringify({ schema: 'rac-stock-omx-product-lineage-candidate/v1', step, candidates });
  assert(Buffer.byteLength(raw) <= 16 * 1024);
  await writeFile(temporary, raw, { flag: 'wx', mode: 0o600 });
  try { await link(temporary, candidate); } finally { await unlink(temporary); }
  const deadline = Date.now() + 45_000;
  // only wait for an independently published machine proof
  while (Date.now() < deadline) {
    try {
      const stat = await lstat(proof);
      assert(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid() && (stat.mode & 0o177) === 0 && stat.size <= 4096);
      const result = JSON.parse(await readFile(proof, 'utf8'));
      assert.deepEqual(result, { schema: 'rac-stock-omx-product-lineage-proof/v1', step, verified: true });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      return;
    } catch (error) {
      // malformed proof is terminal; only a missing file is pending
      if (error?.code !== 'ENOENT') throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('private lineage proof unavailable');
}

// run the approved activation and exact source/child effects in order
async function main() {
  const argv = process.argv.slice(2);
  assert.equal(argv.length, 8);
  assert.deepEqual([argv[0], argv[2], argv[4], argv[6]], ['--base-url', '--password-file', '--profile-path', '--expected-hooks-file']);
  const parsed = { baseUrl: argv[1], passwordFile: argv[3], profilePath: argv[5], expectedHooksFile: argv[7] };
  let sourceId;
  let childId;
  let restartWrites = 0;
  let forkWrites = 0;
  let childCloseWrites = 0;
  const result = await activateStockOmxProductBrowser(parsed, {
    // admit only the two exact no-model operations on the original returned agent
    permitMutation({ path, body }) {
      if (phase === 'cold-restart' && path === `/api/agents/${sourceId}/restart` && restartWrites === 0 && body !== null && typeof body === 'object' && Object.keys(body).length === 0) { restartWrites += 1; return true; }
      if (phase === 'fork' && path === `/api/agents/${sourceId}/prompt` && forkWrites === 0 && body !== null && typeof body === 'object' && Object.keys(body).join(',') === 'prompt' && body.prompt === '/fork') { forkWrites += 1; return true; }
      return false;
    },
    // the sole additional Delete is the exact independently discovered child
    permitAdditionalAgentClose(path) {
      if (phase === 'child-close' && childId !== undefined && childCloseWrites === 0 && path === `/api/agents/${childId}`) { childCloseWrites += 1; return true; }
      return false;
    },
    async afterOwner({ page, session, agent }) {
      sourceId = agent.id;
      const csrf = session.csrfToken;
      const sourceThread = agent.conversationId;
      phase = 'new-proof';
      await verifyProductAgentPanel({ page, baseUrl: parsed.baseUrl, csrfToken: csrf, agentId: sourceId, threadId: sourceThread });
      const initial = await proveAgent(page, csrf, agent);
      await checkpoint(page, parsed.baseUrl, 'new', [initial]);
      phase = 'cold-restart';
      const restarted = await request(page, csrf, `/api/agents/${sourceId}/restart`, 'POST', {});
      process.stderr.write(`[stock product lineage stage] cold-restart:${restarted.status}\n`);
      // classify only the exact fixed product refusal, never a private response body
      if (restarted.status !== 201) {
        const code = new Map([
          ['Only idle scratch agents can restart.', 'not-idle'],
          ['The agent has queued prompts.', 'queued'],
          ['The scratch agent is no longer idle.', 'restart-lock'],
          ['The scratch folder is no longer available.', 'scratch-unavailable'],
          ['The scratch conversation is not available to restart or the agent is no longer idle.', 'restart-refused'],
        ]).get(JSON.parse(restarted.text).error);
        if (code !== undefined) process.stderr.write(`[stock product lineage refusal] ${code}\n`);
      }
      assert.equal(restarted.status, 201);
      assert.deepEqual(JSON.parse(restarted.text), { agentId: sourceId });
      phase = 'resume-proof';
      const resumedDashboard = await read(page, csrf, '/api/dashboard');
      assert.equal(resumedDashboard.agents.length, 1);
      const resumed = resumedDashboard.agents[0];
      assert.equal(resumed.id, sourceId);
      assert.equal(resumed.conversationId, sourceThread);
      const resumeCandidate = await proveAgent(page, csrf, resumed);
      await checkpoint(page, parsed.baseUrl, 'resume', [resumeCandidate]);
      phase = 'fork';
      const forked = await request(page, csrf, `/api/agents/${sourceId}/prompt`, 'POST', { prompt: '/fork' });
      process.stderr.write(`[stock product lineage stage] fork:${forked.status}\n`);
      assert.equal(forked.status, 204);
      phase = 'fork-proof';
      const dashboard = await read(page, csrf, '/api/dashboard');
      assert.equal(dashboard.agents.length, 2);
      const source = dashboard.agents.find(row => row.id === sourceId);
      const child = dashboard.agents.find(row => row.id !== sourceId);
      assert.equal(source.conversationId, sourceThread);
      assert.notEqual(child.conversationId, sourceThread);
      assert.match(child.id, /^[0-9a-f-]{36}$/u);
      childId = child.id;
      await checkpoint(page, parsed.baseUrl, 'fork', [await proveAgent(page, csrf, source), await proveAgent(page, csrf, child)]);
      phase = 'child-close';
      const closed = await request(page, csrf, `/api/agents/${childId}`, 'DELETE');
      assert.equal(closed.status, 204);
      assert.equal(closed.text, '');
      const final = await read(page, csrf, '/api/dashboard');
      assert.deepEqual(final.agents.map(row => row.id), [sourceId]);
      assert.equal(final.agents[0].conversationId, sourceThread);
      assert.equal(final.agents[0].structured?.lifecycle, 'live');
    },
  });
  assert.equal(restartWrites, 1);
  assert.equal(forkWrites, 1);
  assert.equal(childCloseWrites, 1);
  process.stdout.write(`${JSON.stringify({ ...result, lineage: { restartWrites, forkWrites, childCloseWrites } })}\n`);
}

// expose only fixed machine phase information
await main().catch(() => {
  process.stderr.write(`stock product lineage checkpoint failed: ${phase}\n`);
  process.exitCode = 1;
});
