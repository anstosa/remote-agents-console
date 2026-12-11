// checkpoint the actual live owner without granting ordinary prompt or model authority
import assert from 'node:assert/strict';
import { link, lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { activateStockOmxProductBrowser } from './stock-omx-product-activation-browser.mjs';
import { parkProductBrowser, QuestionQualificationError, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';

const candidate = '/tmp/s-000000000001/evidence/product-live-owner-candidate.json';
const proof = '/tmp/s-000000000001/evidence/product-live-owner-proof.json';

// parse only the fixed private browser coordinates
function args(argv) {
  assert.equal(argv.length, 8);
  assert.deepEqual([argv[0], argv[2], argv[4], argv[6]], ['--base-url', '--password-file', '--profile-path', '--expected-hooks-file']);
  return { baseUrl: argv[1], passwordFile: argv[3], profilePath: argv[5], expectedHooksFile: argv[7] };
}

// bound machine proof readiness only, never human input
async function waitProof(conversationId) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      const metadata = await lstat(proof);
      assert(metadata.isFile() && !metadata.isSymbolicLink() && metadata.uid === process.getuid() && (metadata.mode & 0o177) === 0 && metadata.size <= 4096);
      const value = JSON.parse(await readFile(proof, 'utf8'));
      assert.deepEqual(Object.keys(value).sort(), ['conversationId', 'ownerReceiptSha256', 'schema', 'status']);
      assert.equal(value.schema, 'rac-stock-omx-live-owner-checkpoint/v1');
      assert.equal(value.status, 'verified');
      assert.equal(value.conversationId, conversationId);
      assert.match(value.ownerReceiptSha256, /^sha256:[a-f0-9]{64}$/u);
      return value;
    } catch (error) {
      // only absence is a pending receipt; a malformed proof immediately refuses
      if (error?.code !== 'ENOENT') throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('private live owner proof unavailable');
}

// the existing browser path enforces exact trust, launch and no ordinary mutations
async function main() {
  let verified;
  const parsed = args(process.argv.slice(2));
  const result = await activateStockOmxProductBrowser(parsed, {
    // classify blocked UI bookkeeping only; no extra mutation is ever admitted
    permitMutation: () => false,
    async afterOwner({ page, session, agent, report }) {
      const panel = await verifyProductAgentPanel({ page, baseUrl: parsed.baseUrl, csrfToken: session.csrfToken, agentId: agent.id, threadId: agent.conversationId });
      await parkProductBrowser(page);
      const raw = JSON.stringify({ ...report, ...panel, browserParked: true });
      assert(Buffer.byteLength(raw) <= 16 * 1024);
      // publish a complete candidate atomically without replacing another receipt
      const temp = `${candidate}.tmp`;
      await writeFile(temp, raw, { flag: 'wx', mode: 0o600 });
      try { await link(temp, candidate); } finally { await unlink(temp); }
      verified = await waitProof(report.conversationId);
      // a bounded machine-only dwell proves the native owner survives a quiescent renderer
      await page.waitForTimeout(45_000);
      await verifyProductAgentPanel({ page, baseUrl: parsed.baseUrl, csrfToken: session.csrfToken, agentId: agent.id, threadId: agent.conversationId });
    },
  });
  assert(verified !== undefined && verified.conversationId === result.conversationId);
  process.stdout.write(`${JSON.stringify({ ...result, renderedAgentPanel: true, browserParkedAndRestored: true, liveOwnerVerified: true, liveOwnerReceiptSha256: verified.ownerReceiptSha256 })}\n`);
}

// retain the fixed rendered-navigation gate for the no-model supervisor
await main().catch(error => {
  process.stderr.write(`stock product live owner checkpoint failed${error instanceof QuestionQualificationError ? `: ${error.gate}` : ''}\n`);
  process.exitCode = 1;
});
