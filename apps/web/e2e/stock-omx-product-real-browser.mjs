// coordinate the exact selected product question with the private phase supervisor
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { activateStockOmxProductBrowser } from './stock-omx-product-activation-browser.mjs';
import { parkProductBrowser, qualifyProductQuestion, QuestionQualificationError, questionMutationFence, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';

// parse only the fixed private browser coordinate arguments
function parseArgs(argv) {
  assert.equal(argv.length, 8);
  assert.deepEqual([argv[0], argv[2], argv[4], argv[6]], ['--base-url', '--password-file', '--profile-path', '--expected-hooks-file']);
  return { baseUrl: argv[1], passwordFile: argv[3], profilePath: argv[5], expectedHooksFile: argv[7] };
}

// send one bounded private protocol frame to the fixed Python runner
function emit(frame) {
  const line = JSON.stringify(frame);
  assert(Buffer.byteLength(line) <= 16 * 1024);
  process.stdout.write(`${line}\n`);
}

// read one explicitly supplied exact response without a human deadline or default
async function receive(input) {
  const row = await input.next();
  assert(!row.done && Buffer.byteLength(row.value) <= 16 * 1024);
  return JSON.parse(row.value);
}

// run the actual product login/trust/New sequence before any ordinary model request
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const input = reader[Symbol.asyncIterator]();
  let fence;
  let questionReceipt;
  try {
    const activation = await activateStockOmxProductBrowser(args, {
      // no extra product mutation is available until the fixed coordinator advances its gate
      permitMutation: request => fence?.permit(request) === true,
      async afterOwner({ page, session, agent, launchReceipt, report }) {
        // the actual selected model must match the approved authenticated stock default
        assert.equal(agent.structured?.model?.id, 'gpt-6.2-sol');
        // do not issue a device code until the real rendered panel is already qualified
        const panel = await verifyProductAgentPanel({ page, baseUrl: args.baseUrl, csrfToken: session.csrfToken, agentId: launchReceipt.agentId, threadId: agent.conversationId });
        // human device authentication never requires a live dashboard renderer
        await parkProductBrowser(page);
        emit({ type: 'owner-candidate', report: { ...report, ...panel, browserParked: true, selectedModel: agent.structured.model.id } });
        const gate = await receive(input);
        assert.deepEqual(Object.keys(gate).sort(), ['accountAuthenticated', 'gateReceiptSha256', 'type']);
        assert.equal(gate.type, 'model-gate-opened');
        assert.equal(gate.accountAuthenticated, true);
        assert.match(gate.gateReceiptSha256, /^[a-f0-9]{64}$/u);
        await verifyProductAgentPanel({ page, baseUrl: args.baseUrl, csrfToken: session.csrfToken, agentId: launchReceipt.agentId, threadId: agent.conversationId });
        fence = questionMutationFence(launchReceipt.agentId);
        questionReceipt = await qualifyProductQuestion({
          page, baseUrl: args.baseUrl, csrfToken: session.csrfToken, agentId: launchReceipt.agentId,
          threadId: agent.conversationId, fence, panelReady: true,
          async askOperator(question) {
            emit({ type: 'operator-input-required', ...question });
            const answer = await receive(input);
            assert.deepEqual(Object.keys(answer).sort(), ['answer', 'fieldId', 'questionId', 'type']);
            assert.equal(answer.type, 'explicit-operator-answer');
            assert.equal(answer.questionId, question.questionId);
            assert.equal(answer.fieldId, question.fieldId);
            assert(question.choices.includes(answer.answer));
            return answer.answer;
          },
        });
      },
    });
    assert(fence?.completed() && questionReceipt !== undefined);
    emit({ type: 'question-complete', activation, question: questionReceipt });
  } finally {
    reader.close();
  }
}

// preserve one fixed browser-stage failure instead of losing it at protocol EOF
await main().catch(error => {
  if (error instanceof QuestionQualificationError) emit({ type: 'qualification-refused', gate: error.gate, ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }) });
  else process.stderr.write('stock product real browser failed\n');
  process.exitCode = 1;
});
