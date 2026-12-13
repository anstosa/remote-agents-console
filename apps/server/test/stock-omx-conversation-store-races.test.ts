import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { StockOmxConversationSnapshotChanged, StockOmxConversationStore, StockOmxConversationWriteConflict } from '../src/transports/stock-omx-conversation-store.js';

type SnapshotBoundary = 'before-open' | 'after-open';

// inject one publication at a selected real metadata open
const fault = vi.hoisted(() => ({ file: '', replacement: '', boundary: undefined as SnapshotBoundary | undefined }));

// keep all filesystem operations real except the timing of the exact rename
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual,
    // swap valid private metadata at the two inode comparison boundaries
    open: async (...args: Parameters<typeof actual.open>) => {
      // unrelated opens and store creation never trigger the injected publication
      if (args[0] !== fault.file || args[1] !== (constants.O_RDONLY | constants.O_NOFOLLOW) || fault.boundary === undefined) {
        return await actual.open(...args);
      }
      const { replacement, file, boundary } = fault;
      fault.boundary = undefined;
      // the first case replaces the inode retained by the initial lstat
      if (boundary === 'before-open') await actual.rename(replacement, file);
      const handle = await actual.open(...args);
      try {
        // the second case leaves the open handle valid while publishing a different path inode
        if (boundary === 'after-open') await actual.rename(replacement, file);
        return handle;
      } catch (error) {
        await handle.close();
        throw error;
      }
    },
  };
});

// both real inode swaps are retryable only when the replacement remains a valid private file
test.each([
  ['before-open', 0o600, true], ['after-open', 0o600, true],
  ['before-open', 0o644, false], ['after-open', 0o644, false],
] as const)('stock store classifies a %s snapshot replacement (mode %s)', async (boundary, mode, retryable) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-inode-race-')));
  try {
    const store = await StockOmxConversationStore.create(base, 2);
    const file = join(base, 'stock-omx-conversations.json');
    const replacement = join(base, 'publication.json');
    const original = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(replacement, JSON.stringify({ ...original, revision: 1 }), { mode });
    await chmod(replacement, mode);
    Object.assign(fault, { file, replacement, boundary });

    const read = store.snapshot();
    await expect(read).rejects.toThrow('stock OMX conversation store file changed');
    // prove unsafe replacement is not mistaken for a valid private inode race
    if (retryable) {
      await expect(read).rejects.toBeInstanceOf(StockOmxConversationSnapshotChanged);
      await expect(store.snapshot()).resolves.toMatchObject({ revision: 1 });
    } else {
      await expect(read).rejects.not.toBeInstanceOf(StockOmxConversationSnapshotChanged);
    }
  } finally {
    fault.boundary = undefined;
    await rm(base, { recursive: true, force: true });
  }
});

// distinguish genuine flock contention from an unsafe path with identical diagnostics
test('stock store reports contention only on its exact private writer lock', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-writer-conflict-')));
  const lock = join(base, '.stock-omx-conversations.lock');
  try {
    const store = await StockOmxConversationStore.create(base, 2);
    await mkdir(lock, { mode: 0o700 });
    const unsafe = store.prepareNew({ expectedRevision: 0 });
    await expect(unsafe).rejects.toThrow('stock OMX conversation writer is unresolved');
    await expect(unsafe).rejects.not.toBeInstanceOf(StockOmxConversationWriteConflict);
    await rmdir(lock);
    await writeFile(lock, '', { mode: 0o600 });
    await chmod(lock, 0o600);
    const writer = spawn('/usr/bin/flock', ['--exclusive', lock, process.execPath, '-e', 'process.stdout.write("locked"); process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = once(writer, 'close');
    try {
      const [ready] = await once(writer.stdout, 'data');
      expect(String(ready)).toBe('locked');
      const contender = await StockOmxConversationStore.open(base);
      const blocked = contender.prepareNew({ expectedRevision: 0 });
      await expect(blocked).rejects.toBeInstanceOf(StockOmxConversationWriteConflict);
      await expect(blocked).rejects.toMatchObject({ reason: 'writer-lock' });
    } finally {
      // end only the disposable writer through its own input pipe
      writer.stdin.end();
      await closed;
    }
    await expect(store.prepareNew({ expectedRevision: 0 })).resolves.toMatchObject({ revision: 1 });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
