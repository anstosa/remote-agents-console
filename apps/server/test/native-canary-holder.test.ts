import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeCanaryHolderJournal } from '../src/transports/native-canary-holder.js';
import type { HolderWindows } from '../src/transports/structured-agents.js';

const roots: string[] = [];
// remove only bounded private test receipts
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const id = '12345678-1234-1234-1234-123456789abc';
const holder = { agentId: `canary-${id}`, socket: '/private/canary.sock', pane: '%42', tmuxSocket: '/private/tmux', host: true as const };

// use a fresh journal object to simulate a server restart
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'rac-canary-holder-'));
  roots.push(root);
  const key = Buffer.alloc(32, 17);
  const journal = new NativeCanaryHolderJournal(root, key);
  await journal.retain({ id, kind: 'omx', holder });
  const closeHolder = vi.fn(async () => {});
  const windows: HolderWindows = { closeHolder, openHolderWindow: async () => undefined, captureHolder: async () => undefined, holderRunning: async () => true };
  return { root, recovered: new NativeCanaryHolderJournal(root, key), closeHolder, windows };
}

describe('native canary holder recovery', () => {
  // a surviving unanswered diagnostic is explicitly retired, not continued or answered by inference
  it('retires exactly the retained diagnostic after restart', async () => {
    const fixture = await setup();
    expect(await fixture.recovered.retire(fixture.windows)).toEqual({ id, kind: 'omx' });
    expect(fixture.closeHolder).toHaveBeenCalledExactlyOnceWith(holder);
    expect(await fixture.recovered.retire(fixture.windows)).toBeUndefined();
  });

  // an edited receipt must not gain authority over any holder
  it('fails closed when its private holder binding is changed', async () => {
    const fixture = await setup();
    const file = join(fixture.root, 'canary-holder.json');
    const document = JSON.parse(await readFile(file, 'utf8'));
    document.value.holder.pane = '%99';
    await writeFile(file, JSON.stringify(document));
    await expect(fixture.recovered.retire(fixture.windows)).rejects.toThrow();
    expect(fixture.closeHolder).not.toHaveBeenCalled();
  });
});
