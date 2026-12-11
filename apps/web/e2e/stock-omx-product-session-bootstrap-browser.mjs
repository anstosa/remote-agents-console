// establish one retained disposable owner and signed browser profile before any test
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { activateStockOmxProductBrowser } from './stock-omx-product-activation-browser.mjs';
import { parkProductBrowser, verifyProductAgentPanel, QuestionQualificationError } from './stock-omx-product-question-browser.mjs';

// emit only bounded private supervisor frames
function emit(row) {
  const text = JSON.stringify(row);
  assert(Buffer.byteLength(text) <= 16 * 1024);
  process.stdout.write(`${text}\n`);
}

// accept only the fixed private activation coordinates
function parseArgs(argv) {
  assert.equal(argv.length, 8);
  assert.deepEqual([argv[0], argv[2], argv[4], argv[6]], ['--base-url', '--password-file', '--profile-path', '--expected-hooks-file']);
  return { baseUrl: argv[1], passwordFile: argv[3], profilePath: argv[5], expectedHooksFile: argv[7] };
}

// authenticate the exact retained native owner without coupling its lifetime to a test
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const input = reader[Symbol.asyncIterator]();
  try {
    const report = await activateStockOmxProductBrowser(args, {
      retainOwnerForControllerRecovery: true,
      async afterOwner({ page, session, agent, launchReceipt, report: candidate }) {
        assert.equal(agent.structured?.model?.id, 'gpt-6.2-sol');
        const panel = await verifyProductAgentPanel({ page, baseUrl: args.baseUrl, csrfToken: session.csrfToken,
          agentId: launchReceipt.agentId, threadId: agent.conversationId });
        await parkProductBrowser(page);
        emit({ type: 'owner-candidate', report: { ...candidate, ...panel, browserParked: true, selectedModel: agent.structured.model.id } });
        // the supervisor owns native device authentication and the exact stopped-owner gate
        const row = await input.next();
        assert(!row.done && Buffer.byteLength(row.value) <= 16 * 1024);
        const gate = JSON.parse(row.value);
        assert.deepEqual(Object.keys(gate).sort(), ['accountAuthenticated', 'gateReceiptSha256', 'type']);
        assert.equal(gate.type, 'model-gate-opened');
        assert.equal(gate.accountAuthenticated, true);
        assert.match(gate.gateReceiptSha256, /^[a-f0-9]{64}$/u);
      },
    });
    // the actual activation helper closes Chromium, not the authenticated native owner
    assert.equal(report.retainedForControllerRecovery, true);
    assert.equal(report.ordinaryPromptWrites, 0);
    emit({ type: 'session-bootstrap-complete', report });
  } finally { reader.close(); }
}

await main().catch(error => {
  if (error instanceof QuestionQualificationError) emit({ type: 'qualification-refused', gate: error.gate, ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }) });
  else process.stderr.write('stock product retained session bootstrap failed\n');
  process.exitCode = 1;
});
