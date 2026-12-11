// compose fixed qualification phases on the one independently authenticated owner
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { activateStockOmxProductBrowser } from './stock-omx-product-activation-browser.mjs';
import { parkProductBrowser, QuestionQualificationError, verifyProductAgentPanel } from './stock-omx-product-question-browser.mjs';
import { continuityMutationFence, qualifyProductContinuity, ContinuityQualificationError } from './stock-omx-product-continuity-browser.mjs';
import { approvalCases, approvalMutationFence, qualifyProductApproval, ApprovalQualificationError } from './stock-omx-product-approval-browser.mjs';
import { workflowMutationFence, qualifyProductDeepInterview, WorkflowQualificationError } from './stock-omx-product-workflow-browser.mjs';
import { ralplanMutationFence, qualifyProductRalplanAdvisory, RalplanQualificationError } from './stock-omx-product-ralplan-browser.mjs';

// send bounded private observations; only the Python supervisor can expose operator events
function emit(row) {
  const text = JSON.stringify(row);
  assert(Buffer.byteLength(text) <= 16 * 1024);
  process.stdout.write(`${text}\n`);
}

// receive one explicit supervisor frame without a human deadline
async function receive(input) {
  const row = await input.next();
  assert(!row.done && Buffer.byteLength(row.value) <= 16 * 1024);
  return JSON.parse(row.value);
}

// accept only the fixed private browser coordinates used by the existing reviewed activation
function args(argv) {
  assert.equal(argv.length, 8);
  assert.deepEqual([argv[0], argv[2], argv[4], argv[6]], ['--base-url', '--password-file', '--profile-path', '--expected-hooks-file']);
  return {baseUrl: argv[1], passwordFile: argv[3], profilePath: argv[5], expectedHooksFile: argv[7]};
}

// run only the closed sequenced phases after independent owner and authentication proof
async function main() {
  const config = args(process.argv.slice(2));
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const input = reader[Symbol.asyncIterator]();
  let fence;
  const verified = async type => {
    const row = await receive(input);
    assert.deepEqual(row, { type });
  };
  try {
    const activation = await activateStockOmxProductBrowser(config, {
      permitMutation: request => fence?.permit(request) === true,
      async afterOwner({ page, session, agent, launchReceipt, report }) {
        assert.equal(agent.structured?.model?.id, 'gpt-6.2-sol');
        const context = { page, baseUrl: config.baseUrl, csrfToken: session.csrfToken,
          agentId: launchReceipt.agentId, threadId: agent.conversationId };
        // human authentication starts only after the actual rendered owner is proved
        const panel = await verifyProductAgentPanel(context);
        await parkProductBrowser(page);
        emit({ type: 'owner-candidate', report: { ...report, ...panel, browserParked: true, selectedModel: agent.structured.model.id } });
        const gate = await receive(input);
        assert.deepEqual(Object.keys(gate).sort(), ['accountAuthenticated', 'gateReceiptSha256', 'type']);
        assert.equal(gate.type, 'model-gate-opened');
        assert.equal(gate.accountAuthenticated, true);
        assert.match(gate.gateReceiptSha256, /^[a-f0-9]{64}$/u);
        await verifyProductAgentPanel(context);
        // the attachment and queued continuation must be the first two ordinary turns
        fence = continuityMutationFence(context.agentId);
        emit({ type: 'continuity-complete', receipt: await qualifyProductContinuity({ ...context, fence, panelReady: true }) });
        await verified('continuity-verified');
        // each benign approval case receives independent proof and an explicit human decision
        const unavailable = new Set();
        for (const fixture of approvalCases) {
          if (unavailable.has(fixture.kind)) continue;
          fence = approvalMutationFence(context.agentId);
          emit({ type: 'approval-start', fixtureId: fixture.id });
          await verified('approval-start-verified');
          try {
            const receipt = await qualifyProductApproval({ ...context, fence, fixture,
              async askOperator(pending) {
                emit({ type: 'approval-pending', pending });
                const row = await receive(input);
                assert.deepEqual(Object.keys(row).sort(), ['answer', 'fieldId', 'questionId', 'type']);
                assert.equal(row.type, 'explicit-operator-answer');
                assert.equal(row.questionId, pending.questionId);
                assert.equal(row.fieldId, pending.fieldId);
                assert(pending.choices.includes(row.answer));
                return row.answer;
              },
            });
            emit({ type: 'approval-complete', receipt });
            await verified('approval-verified');
          } catch (error) {
            // an independently proved settled no-callback turn is not a passing approval
            if (!(error instanceof ApprovalQualificationError) || error.gate !== 'approval-not-requested') throw error;
            emit({ type: 'approval-unavailable', fixtureId: fixture.id });
            await verified('approval-unavailable-verified');
            unavailable.add(fixture.kind);
          }
        }
        // complete genuine workflow activation and resulting artifacts only with actual operator responses
        emit({ type: 'deep-interview-start' });
        await verified('deep-interview-start-verified');
        fence = workflowMutationFence(context.agentId);
        const receipt = await qualifyProductDeepInterview({ ...context, fence,
          async observePending(pending) {
            emit({ type: 'workflow-pending', pending });
            await verified('workflow-pending-verified');
          },
          async askOperator(pending) {
            emit({ type: 'workflow-operator', pending });
            const row = await receive(input);
            assert.deepEqual(Object.keys(row).sort(), ['answer', 'fieldId', 'questionId', 'type']);
            assert.equal(row.type, 'explicit-operator-answer');
            assert.equal(row.questionId, pending.questionId);
            assert.equal(row.fieldId, pending.fieldId);
            assert(pending.choices.includes(row.answer));
            return row.answer;
          },
        });
        emit({ type: 'deep-interview-complete', receipt });
        await verified('deep-interview-verified');
        // native advisory consensus proves planning roles without granting execution handoff
        emit({ type: 'ralplan-start' });
        await verified('ralplan-start-verified');
        fence = ralplanMutationFence(context.agentId);
        emit({ type: 'ralplan-complete', receipt: await qualifyProductRalplanAdvisory({ ...context, fence }) });
        await verified('ralplan-verified');
        fence = undefined;
      },
    });
    emit({ type: 'extended-complete', activation });
  } finally { reader.close(); }
}

await main().catch(error => {
  // every known refusal contains only a local fixed phase, never raw private payloads
  if (error instanceof QuestionQualificationError || error instanceof ContinuityQualificationError
      || error instanceof ApprovalQualificationError || error instanceof WorkflowQualificationError || error instanceof RalplanQualificationError) {
    emit({ type: 'qualification-refused', gate: error.gate, ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }) });
  } else process.stderr.write('stock product extended browser failed\n');
  process.exitCode = 1;
});
