#!/usr/bin/env node
/** Cross-check one live stock wrapper activation through the RAC source verifier. */
import { createInterface } from 'node:readline';
import {
  captureStockOmxOwnerBaseline,
  captureStockOmxOwnerObservation,
  captureStockOmxRetainedOwnerObservation,
  stockOmxHistoryBaseline,
  verifyStockOmxOwnerEvidence,
  verifyStockOmxRetainedOwnerEvidence,
  type StockOmxActivationReceipt,
  type StockOmxOwnerReceipt,
  type StockOmxOwnerExpectation,
} from '../apps/server/src/transports/stock-omx-owner.js';

type VerifyRequest = Readonly<{
  threadId: string;
  turnId: string;
  restored: boolean;
}>;

// verify one persisted live receipt through the owning retained-owner implementation
async function verifyRetainedOwner(stateRoot: string | undefined, workspace: string | undefined): Promise<void> {
  const uid = process.getuid?.();
  // exact absolute selectors and a host uid are required before reading stdin authority
  if (stateRoot === undefined || workspace === undefined || !stateRoot.startsWith('/') || !workspace.startsWith('/') || uid === undefined) {
    throw new Error('retained owner verifier selectors are invalid');
  }
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // exactly one persisted receipt is accepted by this single-use verifier
  for await (const line of lines) {
    const request = JSON.parse(line) as { receipt?: unknown };
    const expected = { receipt: request.receipt as StockOmxOwnerReceipt, stateRoot, workspace, uid };
    const observed = await captureStockOmxRetainedOwnerObservation(expected);
    const result = verifyStockOmxRetainedOwnerEvidence(expected, observed);
    // publish no private owner fields outside the verifier process
    process.stdout.write(JSON.stringify(result.ok ? { status: 'verified' } : { status: 'refused', code: result.code }) + '\n');
    return;
  }
  throw new Error('retained owner verifier request was not received');
}

// capture one live baseline, then verify one activation before exiting
async function main(): Promise<void> {
  const [mode, first, second, third] = process.argv.slice(2);
  // retained verification consumes an already committed owner receipt without a new bootstrap
  if (mode === '--retained') return await verifyRetainedOwner(first, second);
  const [stateRoot, workspace, wrapperRaw, childRaw] = [mode, first, second, third];
  const wrapperPid = Number(wrapperRaw);
  const childPid = Number(childRaw);
  // fixed absolute selectors and live process ids are mandatory
  if (stateRoot === undefined || workspace === undefined || !Number.isSafeInteger(wrapperPid)
      || wrapperPid <= 1 || !Number.isSafeInteger(childPid) || childPid <= 1) {
    throw new Error('owner verifier selectors are invalid');
  }
  const baseline = await captureStockOmxOwnerBaseline({ stateRoot, workspace, wrapperPid, childPid });
  const historyBaseline = stockOmxHistoryBaseline(baseline);
  process.stdout.write(JSON.stringify({ status: 'baseline-captured' }) + '\n');
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // exactly one request completes this single-use verifier
  for await (const line of lines) {
    const request = JSON.parse(line) as Partial<VerifyRequest>;
    // the source verifier receives only bounded public activation selectors
    if (typeof request.threadId !== 'string' || typeof request.turnId !== 'string'
        || typeof request.restored !== 'boolean') {
      throw new Error('owner verifier request is invalid');
    }
    const host = await captureStockOmxOwnerObservation(baseline, request.threadId);
    const expected: StockOmxOwnerExpectation = {
      ownerId: baseline.before.value.session_id,
      threadId: request.threadId,
      turnId: request.turnId,
      workspace,
      stateRoot,
      uid: process.getuid!(),
      wrapper: baseline.wrapper,
      child: baseline.child,
      historyBaseline,
    };
    const activation: StockOmxActivationReceipt = {
      schema: 'rac-stock-omx-activation/v1',
      threadId: request.threadId,
      turnId: request.turnId,
      restored: request.restored,
      sessionStartCompleted: true,
      stopperStopped: true,
      terminalTurn: 'completed-empty',
      compactionItemIds: [],
      ordinaryPromptAdmissions: 0,
      operatorCallbacks: 0,
    };
    const result = verifyStockOmxOwnerEvidence(expected, { ...host, activation });
    // only successful source verification may publish its bounded receipt
    if (result.ok) {
      process.stdout.write(JSON.stringify({ status: 'verified', receipt: result.receipt }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ status: 'refused', code: result.code }) + '\n');
    }
    return;
  }
  throw new Error('owner verifier request was not received');
}

// diagnostics remain inside the private supervisor collector
main().catch((error: unknown) => {
  process.stderr.write(`owner verifier failed: ${error instanceof Error ? error.message : 'unknown'}\n`);
  process.exitCode = 1;
});
