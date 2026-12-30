import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { retireStockOmxForkCreator, StockOmxHolderRetirementError } from '../src/transports/stock-omx-holder-control.js';

// exchange one synthetic bounded reply through the real holder control client
async function replyWith(response: unknown): Promise<unknown> {
  const root = await mkdtemp(join(tmpdir(), 'rac-retire-error-'));
  const socket = join(root, 'control.sock');
  const stateRoot = join(root, 'state');
  // return one reply only after receiving a complete retire request
  const server = createServer(client => {
    let input = '';
    client.on('data', chunk => {
      input += chunk.toString();
      // a partial request cannot trigger an early response
      if (input.includes('\n')) client.end(`${JSON.stringify(response)}\n`);
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  const birth = { startTime: '1', bootId: '00000000-0000-0000-0000-000000000000', uid: 1000 };
  try {
    return await retireStockOmxForkCreator({ schema: 'rac-stock-omx-holder-control/v1', socket, stateRoot, generation: 'test-generation' }, {
      stateRoot, ownerId: 'test-owner', wrapper: { ...birth, pid: 101 }, child: { ...birth, pid: 102 }
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error === undefined ? resolve() : reject(error)));
    await rm(root, { recursive: true, force: true });
  }
}

describe('stock OMX retirement failures', () => {
  // every public reason survives the socket without exposing private diagnostics
  it.each([
    'process_identity_changed', 'lifecycle_log_unavailable', 'lifecycle_log_corrupt',
    'lifecycle_log_changed', 'lifecycle_log_limit', 'storage_failure', 'shutdown_incomplete'
  ] as const)('reports the bounded %s reason', async reason => {
    const failure = new StockOmxHolderRetirementError(reason);
    await expect(replyWith({
      schema: 'rac-stock-omx-holder-retirement-error/v1', code: 'retirement-unproved',
      reason, diagnostic: 'private path or output must never be exposed'
    })).rejects.toMatchObject({ name: 'StockOmxHolderRetirementError', reason, message: failure.message });
  });

  // admission failures use the same safe allowlist without a separate reason field
  it('recognizes a typed admission refusal', async () => {
    await expect(replyWith({ schema: 'rac-stock-omx-holder-retirement-error/v1', code: 'retirement-unproved', diagnostic: 'process_identity_changed' }))
      .rejects.toMatchObject({ reason: 'process_identity_changed' });
  });

  // old holders still surface an incomplete shutdown without weakening their receipt
  it('classifies a legacy terminal mask as incomplete shutdown', async () => {
    await expect(replyWith({ schema: 'rac-stock-omx-holder-retirement-error/v1', code: 'retirement-unproved', diagnostic: 'terminal_mask_5f_exit_nonzero_pointer_0_any_end_0' }))
      .rejects.toMatchObject({ reason: 'shutdown_incomplete' });
  });

  // foreign envelopes and arbitrary fields cannot inject operator messages
  it.each([
    { schema: 'foreign', code: 'retirement-unproved', reason: 'storage_failure' },
    { schema: 'rac-stock-omx-holder-retirement-error/v1', code: 'other', reason: 'storage_failure' },
    { schema: 'rac-stock-omx-holder-retirement-error/v1', code: 'retirement-unproved', reason: '__proto__' },
    { schema: 'rac-stock-omx-holder-retirement-error/v1', code: 'retirement-unproved', diagnostic: '/private/secret' }
  ])('rejects an untrusted failure envelope', async response => {
    await expect(replyWith(response)).resolves.toBeUndefined();
  });
});
