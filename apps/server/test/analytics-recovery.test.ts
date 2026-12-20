import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { type FileHandle, appendFile, mkdtemp, readFile, readdir, readlink, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsFact } from '../src/analytics/events.js';
import { AnalyticsJournal } from '../src/analytics/journal.js';
import { archiveFacts, dayMs, summarizeAnalytics, utcDay } from '../src/analytics/query.js';

const stores: AnalyticsJournal[] = [];
const roots: string[] = [];
const children = new Set<ChildProcess>();
const anchor = Date.UTC(2026, 5, 15, 12);
const minute = 60_000;

// clean only owned test roots and live children
async function clean(): Promise<void> {
  // reap any fixture that failed before its intentional crash
  for (const child of children) {
    // a terminal fixture process no longer holds journal files
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'close');
      child.kill('SIGKILL');
      await exited;
    }
  }
  children.clear();
  // close descriptors before removing the private store
  for (const journal of stores.splice(0)) await journal.close();
  // remove only synthetic storage
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
}

afterEach(clean);

// keep fixture integrity consistent while exercising schema rejection
const checksum = (raw: string): string => createHash('sha256').update(raw).digest('hex');

// create an empty private root for analytics files
async function rootDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'rac-analytics-recovery-'));
  roots.push(directory);
  return directory;
}

// initialize a real journal with a caller-owned clock
async function start(directory: string, now: () => number = () => anchor): Promise<AnalyticsJournal> {
  const journal = new AnalyticsJournal(directory, now);
  stores.push(journal);
  await journal.start();
  return journal;
}

// use a deterministic fixture identity without any source text
function fact(journal: AnalyticsJournal, name: string, at = anchor): AnalyticsFact {
  return { id: journal.project('fixture-fact', name)!, worktree: journal.project('worktree', 'fixture-worktree')!, agent: journal.project('agent', 'fixture-agent')!, at, metric: 'prompts', value: 1 };
}

// wait for a real synced transaction regardless of timer batching
async function record(journal: AnalyticsJournal, facts: AnalyticsFact[]): Promise<boolean> {
  const receipt = journal.record({ facts });
  await journal.flush();
  return await receipt;
}

// read the private store's canonical publication pointer
async function manifest(directory: string): Promise<{ frontier: number; snapshot: string; journal: string; checksum: string; version: number }> {
  return JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
}

// ensure adversarial schema fixtures still pass the ordinary integrity comparison
async function changeSnapshot(directory: string, change: (snapshot: Record<string, unknown>) => void): Promise<void> {
  const root = await manifest(directory);
  const path = join(directory, root.snapshot);
  const snapshot = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  change(snapshot);
  const raw = JSON.stringify(snapshot);
  await writeFile(path, raw);
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({ ...root, checksum: checksum(raw) }));
}

describe('analytics recovery boundary', () => {
  // early reads cannot revoke a journal that still owns its initialization lane
  it('persists startup loss without poisoning ready reads across reopen', async () => {
    const directory = await rootDir();
    let now = anchor;
    const writer = new AnalyticsJournal(directory, () => now);
    stores.push(writer);
    const owner = writer as unknown as { recover: () => Promise<void> };
    const recover = owner.recover.bind(writer);
    let entered!: () => void;
    let release!: () => void;
    const loading = new Promise<void>((resolve) => { entered = resolve; });
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const gate = vi.spyOn(owner, 'recover').mockImplementationOnce(async () => {
      entered();
      await barrier;
      await recover();
    });
    const starting = writer.start();
    try {
      await loading;
      expect(await writer.canRead()).toBe(false);
      expect(writer.summary({ from: now, to: now + minute, group: 'global' }).reasons).toContain('initializing');
      writer.noteUnavailableObservation(now);
      now += minute;
      writer.noteUnavailableObservation(now);
    } finally {
      release();
      await starting;
      gate.mockRestore();
    }
    expect(await writer.canRead()).toBe(true);
    now += minute;
    expect(await record(writer, [fact(writer, 'after-startup', now)])).toBe(true);
    await writer.close();
    const reader = await start(directory, () => now);
    expect(reader.summary({ from: anchor, to: now + 1, group: 'global' }).reasons).toContain('coverage-gap');
    expect(reader.summary({ from: now, to: now + 1, group: 'global' }).totals.prompts).toMatchObject({ value: 1, quality: 'observed' });
  });

  // replay an old frame exactly before introducing default optional storage fields
  it('keeps legacy schema one replay and rejects no-fact receipt replay mutations', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    const sample = fact(writer, 'legacy');
    await writer.close();
    const root = await manifest(directory);
    const data = { version: 1, seq: root.frontier + 1, facts: [sample], gaps: [], ledger: [], checkpoints: [], recoveries: [] };
    await appendFile(join(directory, root.journal), `${JSON.stringify({ data, checksum: checksum(JSON.stringify(data)) })}\n`);
    const reader = await start(directory);
    expect(reader.hasFactReceipt(sample.id)).toBe(true);
    const id = reader.project('receipt', 'open')!;
    const key = reader.project('correlation', 'question')!;
    const clock = reader.project('clock', 'health')!;
    const entry = { key, family: 'question' as const, at: anchor, monotonic: 25, clock, deadline: anchor + 90 * dayMs };
    const receipt = reader.record({ correlations: [{ key, value: entry }], receipts: [{ id, at: anchor }, { id, at: anchor }] });
    await reader.flush();
    expect(await receipt).toBe(true);
    await reader.close();
    const reopened = await start(directory, () => anchor + 91 * dayMs);
    expect(reopened.openCorrelations()).toEqual([{ ...entry, expired: true }]);
    const replay = reopened.record({ correlations: [{ key }], receipts: [{ id, at: anchor + 91 * dayMs }] });
    await reopened.flush();
    expect(await replay).toBe(true);
    expect(reopened.openCorrelations()[0]?.key).toBe(key);
    await reopened.checkpoint();
    await reopened.close();
    const expired = await start(directory, () => anchor + 92 * dayMs);
    expect(expired.hasReceipt(id)).toBe(true);
    expect(expired.openCorrelations()).toEqual([{ ...entry, monotonic: 0, expired: true }]);
  });

  // preserve the previous reader and recover after invalid archive aggregates age out
  it('does not publish expired archive cells that its own recovery rejects', async () => {
    const directory = await rootDir();
    let now = anchor;
    const writer = await start(directory, () => now);
    expect(await record(writer, [
      { ...fact(writer, 'large-1'), value: 1e15 },
      { ...fact(writer, 'large-2'), value: 1e15 }
    ])).toBe(true);
    const old = await manifest(directory);
    now += 100 * dayMs;
    await writer.checkpoint();
    expect(await manifest(directory)).toEqual(old);
    expect(writer.summary({ from: now, to: now + 1, group: 'global' }).reasons).toContain('capacity');
    await writer.close();
    expect(await readFile(join(directory, 'running'), 'utf8')).toBe(String(anchor));
    const reader = await start(directory, () => now);
    expect(reader.available).toBe(true);
    expect(reader.summary({ from: anchor, to: now + 1, group: 'global' }).totals.prompts.value).toBe(2e15);
    now += 370 * dayMs;
    await reader.checkpoint();
    const result = reader.summary({ from: now + 1, to: now + minute, group: 'global' });
    expect(result.reasons).not.toContain('capacity');
    expect(result.status).toBe('ready');
    expect(await manifest(directory)).not.toEqual(old);
  });

  // keep each bounded capacity rejection durable even without a later fitting event
  it.each(['facts', 'bytes', 'dailyBytes', 'seen', 'ledger'] as const)('restores a rejected %s partition and recovers in process', async (partition) => {
    const directory = await rootDir();
    let now = anchor;
    const writer = await start(directory, () => now);
    const limit = (writer as unknown as { limits: Record<string, number> }).limits;
    const sample = fact(writer, 'capacity-fit');
    const rejected = fact(writer, 'capacity-rejected');
    // enforce realistic scaled index and byte capacities on actual durable facts
    if (partition === 'facts') limit.facts = 1;
    else if (partition === 'bytes') limit.bytes = Buffer.byteLength(JSON.stringify([sample])) + 2;
    else if (partition === 'dailyBytes') limit.dailyBytes = Buffer.byteLength(JSON.stringify(sample));
    else limit.indexes = 1;
    const ledger = [{ key: writer.project('ledger', 'first')!, day: utcDay(now) }];
    const initial = writer.record({ facts: [sample], ...(partition === 'ledger' ? { ledger } : {}) });
    await writer.flush();
    expect(await initial).toBe(true);
    now += minute;
    const later = writer.record({
      facts: partition === 'ledger' ? [] : [{ ...rejected, at: now }],
      ledger: partition === 'ledger' ? [{ key: writer.project('ledger', 'rejected')!, day: utcDay(now) }] : []
    });
    await writer.flush();
    expect(await later).toBe(false);
    expect(writer.summary({ from: anchor, to: now + 1, group: 'global' }).reasons).toContain('capacity');
    await writer.close();
    await expect(readFile(join(directory, 'running'))).rejects.toMatchObject({ code: 'ENOENT' });
    now += minute;
    const reader = await start(directory, () => now);
    expect(reader.summary({ from: anchor, to: now + 1, group: 'global' }).reasons).toContain('capacity');
    expect(reader.hasFactReceipt(rejected.id)).toBe(false);
    now += 366 * dayMs;
    await reader.checkpoint();
    expect(await record(reader, [fact(reader, 'after-expiry', now)])).toBe(true);
    expect(reader.summary({ from: now + 1, to: now + minute, group: 'global' }).status).toBe('ready');
    expect(reader.summary({ from: now - minute, to: now + 1, group: 'global' }).reasons).toContain('coverage-gap');
  });

  // metadata, replay and no-op work cannot prove fact capacity recovered
  it('keeps writer loss open through receipt-only, ledger-only, replay and empty writes', async () => {
    const directory = await rootDir();
    let now = anchor;
    const writer = await start(directory, () => now);
    const limits = (writer as unknown as { limits: { facts: number } }).limits;
    const originalLimit = limits.facts;
    const original = fact(writer, 'before-loss');
    expect(await record(writer, [original])).toBe(true);
    now += minute;
    const lostAt = now;
    limits.facts = 1;
    expect(await record(writer, [fact(writer, 'unadmitted', now)])).toBe(false);
    limits.facts = originalLimit;
    const receipt = writer.project('receipt', 'metadata-after-loss')!;
    const ledger = writer.project('ledger', 'metadata-after-loss')!;
    // persist new metadata even while the writer loss boundary stays open
    for (const transaction of [
      { receipts: [{ id: receipt, at: now }] },
      { ledger: [{ key: ledger, day: utcDay(now) }] },
      { facts: [original] },
      {}
    ]) {
      const accepted = writer.record(transaction);
      await writer.flush();
      expect(await accepted).toBe(true);
      expect(writer.summary({ from: now, to: now + 1, group: 'global' }).reasons).toContain('capacity');
    }
    await writer.close();
    now += minute;
    const reader = await start(directory, () => now);
    const root = await manifest(directory);
    const snapshot = JSON.parse(await readFile(join(directory, root.snapshot), 'utf8'));
    expect(snapshot.ledger).toContainEqual([ledger, utcDay(lostAt)]);
    expect(reader.hasReceipt(receipt)).toBe(true);
    expect(reader.summary({ from: now, to: now + 1, group: 'global' }).reasons).toContain('capacity');
    expect(await record(reader, [fact(reader, 'with-reserve', now)])).toBe(true);
    expect(reader.summary({ from: now, to: now + minute, group: 'global' }).status).toBe('ready');
    await reader.close();
    const recovered = await start(directory, () => now);
    expect(recovered.summary({ from: lostAt, to: now + 1, group: 'global' }).reasons).toContain('coverage-gap');
    expect(recovered.summary({ from: now, to: now + minute, group: 'global' }).status).toBe('ready');
  });

  // a real accepted fact cannot recover a partition whose final slot it uses
  it.each(['fact-slot', 'index-slot', 'encoded-byte', 'historical-day-byte'] as const)(
    'retains writer loss when a unique fact spends the final %s',
    async (partition) => {
      const directory = await rootDir();
      const writer = await start(directory);
      const limits = (writer as unknown as { limits: Record<string, number> }).limits;
      limits.facts = 1;
      // reject an atomic group that does not fit even an otherwise empty writer
      expect(await record(writer, [fact(writer, 'dropped-a'), fact(writer, 'dropped-b')])).toBe(false);
      const sample = fact(writer, 'last-fit', partition === 'historical-day-byte' ? anchor - dayMs : anchor);
      // keep only the partition under test at its final admissible slot
      if (partition !== 'fact-slot') limits.facts = 150_000;
      if (partition === 'index-slot') limits.indexes = 1;
      if (partition === 'encoded-byte') limits.bytes = Buffer.byteLength(JSON.stringify([sample])) + 1;
      if (partition === 'historical-day-byte') limits.dailyBytes = Buffer.byteLength(JSON.stringify(sample));
      expect(await record(writer, [sample])).toBe(true);
      expect(writer.summary({ from: anchor, to: anchor + 1, group: 'global' }).reasons).toContain('capacity');
      await writer.close();
      const reopened = await start(directory);
      expect(reopened.hasFactReceipt(sample.id)).toBe(true);
      expect(reopened.summary({ from: anchor, to: anchor + 1, group: 'global' }).reasons).toContain('capacity');
    }
  );

  // measure the retry against the real expiry state published during suffix rotation
  it.each(['full', 'reserve', 'replay'] as const)('revalidates a %s transaction after suffix rotation', async (outcome) => {
    const directory = await rootDir();
    let now = anchor;
    const writer = await start(directory, () => now);
    const owner = writer as unknown as {
      journal: { stat: () => Promise<{ size: number }> };
      limits: { facts: number };
    };
    const key = writer.project('correlation', 'expiry-while-rotating')!;
    const deadline = anchor + minute;
    const expiryId = writer.project('expired-correlation', key, String(deadline))!;
    const admitted = writer.record({
      correlations: [{
        key,
        value: { key, at: anchor, monotonic: 1, family: 'delivery', clock: writer.project('clock', 'fixture')!, deadline }
      }]
    });
    await writer.flush();
    expect(await admitted).toBe(true);
    // a positive recovery must close an actual earlier writer loss
    if (outcome !== 'full') {
      owner.limits.facts = 0;
      expect(await record(writer, [fact(writer, 'before-rotation-loss')])).toBe(false);
    }
    owner.limits.facts = outcome === 'full' ? 1 : 3;
    now = deadline + minute;
    const before = await manifest(directory);
    const oldSuffix = owner.journal;
    // force the old suffix to rotate while leaving real checkpoint writes untouched
    const full = vi.spyOn(oldSuffix, 'stat').mockResolvedValue({ size: 64 * 1024 * 1024 - 256 * 1024 });
    const observation: AnalyticsFact = outcome === 'replay'
      ? { id: expiryId, at: deadline, family: 'delivery', metric: 'timingUnavailable', value: 1 }
      : fact(writer, 'during-rotation', now);
    const receipt = writer.project('receipt', 'during-rotation')!;
    const pending = writer.record({ facts: [observation], ...(outcome === 'replay' ? {} : { receipts: [{ id: receipt, at: now }] }) });
    await writer.flush();
    expect(full).toHaveBeenCalled();
    full.mockRestore();
    const after = await manifest(directory);
    expect(after.journal).not.toBe(before.journal);
    expect(writer.hasFactReceipt(expiryId)).toBe(true);
    expect(await pending).toBe(outcome !== 'full');
    const current = { from: now, to: now + minute, group: 'global' as const };
    // expiry made the observation an exact replay in the newly published snapshot
    if (outcome === 'replay') expect(await readFile(join(directory, after.journal), 'utf8')).toBe('');
    expect(writer.hasReceipt(receipt)).toBe(outcome === 'reserve');
    expect(writer.summary(current).reasons.includes('capacity')).toBe(outcome !== 'reserve');
    await writer.close();
    const reopened = await start(directory, () => now);
    expect(reopened.hasFactReceipt(expiryId)).toBe(true);
    expect(reopened.hasFactReceipt(observation.id)).toBe(outcome !== 'full');
    expect(reopened.hasReceipt(receipt)).toBe(outcome === 'reserve');
    expect(reopened.summary(current).reasons.includes('capacity')).toBe(outcome !== 'reserve');
    // synced recovery still preserves the complete prior loss window
    if (outcome === 'reserve')
      expect(reopened.summary({ ...current, from: anchor }).reasons).toContain('coverage-gap');
  });

  // revoke authority while the capacity frame is awaiting the real suffix stat
  it.each(['initial', 'post-rotation'] as const)('does not record writer loss for a revoked %s transaction', async (phase) => {
    const directory = await rootDir();
    let now = anchor;
    const writer = await start(directory, () => now);
    const owner = writer as unknown as {
      journal: { stat: () => Promise<{ size: number }> };
      limits: { facts: number };
      publishCheckpoint: () => Promise<void>;
    };
    let authorized = true;
    let didRevoke = false;
    // keep authority at projection and revoke only inside the capacity append
    const revokeDuringStat = () => {
      const stat = owner.journal.stat.bind(owner.journal);
      return vi.spyOn(owner.journal, 'stat').mockImplementationOnce(async () => {
        const result = await stat();
        authorized = false;
        didRevoke = true;
        return result;
      });
    };
    let expiryId: string | undefined;
    const before = await manifest(directory);
    // expire one observed correlation into the real checkpointed fact partition
    if (phase === 'post-rotation') {
      const key = writer.project('correlation', 'revoke-while-rotating')!;
      const deadline = anchor + minute;
      expiryId = writer.project('expired-correlation', key, String(deadline));
      const opened = writer.record({
        correlations: [{
          key,
          value: { key, at: anchor, monotonic: 1, family: 'delivery', clock: writer.project('clock', 'fixture')!, deadline }
        }]
      });
      await writer.flush();
      expect(await opened).toBe(true);
      vi.spyOn(owner.journal, 'stat').mockResolvedValueOnce({ size: 64 * 1024 * 1024 - 256 * 1024 });
      const publish = owner.publishCheckpoint.bind(owner);
      vi.spyOn(owner, 'publishCheckpoint').mockImplementationOnce(async () => {
        await publish();
        revokeDuringStat();
      });
    } else {
      revokeDuringStat();
    }
    owner.limits.facts = phase === 'initial' ? 0 : 1;
    now = anchor + 2 * minute;
    const observation = fact(writer, 'revoked-conditional-write', now);
    const receipt = writer.project('receipt', 'revoked-conditional-write')!;
    const pending = writer.record({ facts: [observation], receipts: [{ id: receipt, at: now }], authorized: () => authorized });
    await writer.flush();
    expect(await pending).toBe(false);
    expect(didRevoke).toBe(true);
    const after = await manifest(directory);
    // assert the rotated case really reached its post-checkpoint admission path
    if (phase === 'post-rotation') {
      expect(after.journal).not.toBe(before.journal);
      expect(writer.hasFactReceipt(expiryId!)).toBe(true);
    }
    expect(await readFile(join(directory, after.journal), 'utf8')).toBe('');
    expect(writer.hasFactReceipt(observation.id)).toBe(false);
    expect(writer.hasReceipt(receipt)).toBe(false);
    const filter = { from: anchor, to: now + minute, group: 'global' as const };
    expect(writer.summary(filter).reasons).not.toContain('capacity');
    owner.limits.facts = 3;
    now += minute;
    expect(await record(writer, [fact(writer, 'after-revoked-condition', now)])).toBe(true);
    expect(writer.summary({ ...filter, to: now + 1 }).reasons).not.toContain('coverage-gap');
    await writer.close();
    const reopened = await start(directory, () => now);
    expect(reopened.hasFactReceipt(observation.id)).toBe(false);
    expect(reopened.hasReceipt(receipt)).toBe(false);
    expect(reopened.summary({ ...filter, to: now + 1 }).reasons).not.toContain('capacity');
    expect(reopened.summary({ ...filter, to: now + 1 }).reasons).not.toContain('coverage-gap');
  });

  // preserve an admission loss after all earlier accepted transactions drain cleanly
  it('checkpoints an overflow loss that has no later successful fact', async () => {
    const directory = await rootDir();
    let now = anchor;
    const writer = await start(directory, () => now);
    const handle = (writer as unknown as { journal: FileHandle }).journal;
    const sample = fact(writer, 'only-admitted-fact');
    let unblock!: () => void;
    const barrier = new Promise<void>((resolve) => { unblock = resolve; });
    const syncOriginal = handle.sync.bind(handle);
    const sync = vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
      await barrier;
      await syncOriginal();
    });
    const receipts = Array.from({ length: 2048 }, () => {
      // reserve both queued and already-writing slots
      return writer.record({ facts: [sample] });
    });
    try {
      now += minute;
      expect(await writer.record({ facts: [fact(writer, 'overflow-rejection', now)] })).toBe(false);
      expect(writer.summary({ from: anchor, to: now + 1, group: 'global' }).reasons).toContain('capacity');
    } finally {
      now += minute;
      unblock();
    }
    expect((await Promise.all(receipts)).every(Boolean)).toBe(true);
    sync.mockRestore();
    await writer.close();
    const reader = await start(directory, () => now);
    expect(reader.summary({ from: anchor, to: now + 1, group: 'global' }).totals.prompts).toMatchObject({ value: 1, quality: 'partial' });
    expect(reader.summary({ from: now + 1, to: now + minute, group: 'global' }).status).toBe('ready');
  });

  // more than one compact-history budget cannot widen a scoped finite git outage
  it('compacts closed coverage by exact family and scope and replays open recovery', async () => {
    const directory = await rootDir();
    let now = anchor;
    const writer = await start(directory, () => now);
    const worktree = writer.project('worktree', 'scoped-gap')!;
    const other = writer.project('worktree', 'clean-gap')!;
    for (let index = 0; index < 133; index += 1) {
      // apply bounded frames rather than seeding the in-memory read model
      const gaps = Array.from({ length: 31 }, (_, offset) => {
        const at = anchor + 31 * index + offset;
        return { at, until: at + 1, family: 'commits' as const, worktree, reason: 'poll' as const };
      });
      const pending = writer.record({ gaps });
      await writer.flush();
      expect(await pending).toBe(true);
    }
    now += minute;
    expect(await writer.recordGit({ type: 'gap', at: now, reason: 'missed', worktree })).toBe(true);
    const source = writer.record({ gaps: [{ at: now, until: now + 1, reason: 'source' }] });
    await writer.flush();
    expect(await source).toBe(true);
    await writer.close();
    const reader = await start(directory, () => now);
    expect(reader.openGitGaps()).toEqual([{ at: now, family: 'commits', reason: 'missed', worktree }]);
    const historical = { from: anchor, to: now, group: 'global' as const };
    expect(reader.summary(historical).reasons).toContain('commit-coverage-gap');
    expect(reader.summary(historical).totals.prompts.quality).toBe('observed');
    expect(reader.summary({ ...historical, worktree: other }).reasons).not.toContain('commit-coverage-gap');
    now += minute;
    expect(await reader.recordGit({ type: 'recovered', at: now, worktree, reason: 'missed' })).toBe(true);
    expect(reader.openGitGaps()).toEqual([]);
    expect(reader.summary({ from: now + 1, to: now + minute, group: 'global' }).reasons).not.toContain('coverage-gap');
  });

  // interrupt every first-publication phase under the real kernel lock
  it.each([
    'pending-sync', 'journal-create', 'snapshot-rename', 'snapshot-dir-sync',
    'manifest-temp-sync', 'manifest-rename', 'manifest-dir-sync'
  ])('recovers first publication after SIGKILL at %s', async (phase) => {
    const directory = await rootDir();
    const journalSource = new URL('../src/analytics/journal.ts', import.meta.url).href;
    const program = `
      import fsp from 'node:fs/promises';
      import { existsSync, readdirSync, writeSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { join } from 'node:path';
      import { AnalyticsJournal } from ${JSON.stringify(journalSource)};
      const directory = process.env.RAC_BOOTSTRAP_DIR;
      const phase = process.env.RAC_BOOTSTRAP_PHASE;
      // synchronously prove the crash reached the selected durable phase
      const cut = () => { writeSync(1, phase); process.kill(process.pid, 'SIGKILL'); };
      const originalOpen = fsp.open;
      const originalRename = fsp.rename;
      // intercept the original storage steps without replacing their real io
      fsp.open = async (path, ...args) => {
        const file = await originalOpen(path, ...args);
        // kill after the new suffix exists but before its directory commit
        if (phase === 'journal-create' && String(path).startsWith(directory + '/journal-')) cut();
        // observe the actual directory sync barriers
        if (path === directory) {
          const sync = file.sync.bind(file);
          file.sync = async () => {
            await sync();
            // distinguish pre-manifest and post-manifest barriers
            if (phase === 'snapshot-dir-sync' && !existsSync(join(directory, 'manifest.json')) &&
              readdirSync(directory).some(name => name.startsWith('snapshot-'))) cut();
            if (phase === 'manifest-dir-sync' && existsSync(join(directory, 'manifest.json'))) cut();
          };
        }
        return file;
      };
      // bracket both atomic renames independently of their syncs
      fsp.rename = async (from, to) => {
        await originalRename(from, to);
        // a successful rename already changed the directory entry
        if (phase === 'snapshot-rename' && to.startsWith(directory + '/snapshot-')) cut();
        if (phase === 'manifest-rename' && to === join(directory, 'manifest.json')) cut();
      };
      syncBuiltinESMExports();
      const store = new AnalyticsJournal(directory, () => Number(process.env.RAC_BOOTSTRAP_TIME));
      const stage = store.writeStage.bind(store);
      // observe each staged file only after its real file sync
      store.writeStage = async (name, content) => {
        await stage(name, content);
        // the intent is already durable when these stage files exist
        if (phase === 'pending-sync' && name.startsWith('pending-')) cut();
        if (phase === 'manifest-temp-sync' && name.startsWith('manifest-')) cut();
      };
      await store.start();
      await store.close();
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
      env: { ...process.env, RAC_BOOTSTRAP_DIR: directory, RAC_BOOTSTRAP_PHASE: phase, RAC_BOOTSTRAP_TIME: String(anchor) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    children.add(child);
    const output: Buffer[] = [];
    child.stdout!.on('data', (chunk: Buffer) => { output.push(chunk); });
    expect(await once(child, 'close')).toEqual([null, 'SIGKILL']);
    children.delete(child);
    expect(Buffer.concat(output).toString()).toBe(phase);
    const identity = await readFile(join(directory, 'identity'), 'utf8');
    await vi.waitFor(() => {
      // wait for the inherited holder pipe to close
      execFileSync('/usr/bin/flock', ['-n', join(directory, 'lock'), '/bin/true'], { stdio: 'ignore' });
    });
    const reader = await start(directory);
    expect(reader.available).toBe(true);
    expect(await readFile(join(directory, 'identity'), 'utf8')).toBe(identity);
    const root = await manifest(directory);
    expect((await readdir(directory)).sort()).toEqual(['identity', 'lock', 'manifest.json', 'running', root.snapshot, root.journal].sort());
    expect(await record(reader, [fact(reader, 'first-acknowledged')])).toBe(true);
  });

  // an absent manifest without a matching bootstrap intent never authorizes reset
  it('preserves acknowledged data when the published manifest is lost', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    expect(await record(writer, [fact(writer, 'acknowledged-before-manifest-loss')])).toBe(true);
    await writer.close();
    const root = await manifest(directory);
    const snapshot = await readFile(join(directory, root.snapshot));
    await unlink(join(directory, 'manifest.json'));
    const reader = await start(directory);
    expect(reader.available).toBe(false);
    expect(await readFile(join(directory, root.snapshot))).toEqual(snapshot);
    await expect(readFile(join(directory, 'manifest.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // archive cardinality rejection keeps a small candidate under the byte cap coherent
  it('keeps the prior manifest when scaled archive partitions cannot be checkpointed', async () => {
    const directory = await rootDir();
    let now = anchor;
    const writer = await start(directory, () => now);
    const limit = (writer as unknown as { limits: { archive: number } }).limits;
    limit.archive = 1;
    expect(await record(writer, [fact(writer, 'partition-one'), fact(writer, 'partition-two', anchor - dayMs)])).toBe(true);
    const earlier = await manifest(directory);
    now += 100 * dayMs;
    await writer.checkpoint();
    expect(await manifest(directory)).toEqual(earlier);
    expect(writer.summary({ from: now, to: now + 1, group: 'global' }).reasons).toContain('capacity');
    await writer.close();
    const reader = await start(directory, () => now);
    expect(reader.available).toBe(true);
    expect(reader.summary({ from: anchor - dayMs, to: now + 1, group: 'global' }).totals.prompts.value).toBe(2);
  });

  // require strict allowlists across every persisted checkpoint component
  it.each(['archive', 'seen', 'ledger', 'checkpoints', 'envelope'] as const)('rejects checksum-valid unsupported snapshot %s', async field => {
    const directory = await rootDir();
    const writer = await start(directory);
    expect(writer.available).toBe(true);
    expect(await record(writer, [fact(writer, 'valid')])).toBe(true);
    await writer.close();
    const sentinel = 'synthetic-metadata-secret';
    await changeSnapshot(directory, snapshot => {
      // introduce valid json but unsupported fields or shapes
      if (field === 'archive') snapshot.archive = [{ day: utcDay(anchor), worktree: sentinel, metric: 'prompts', cell: { sum: 1, samples: 1, histogram: [1] } }];
      else if (field === 'seen') snapshot.seen = [[sentinel, { hash: 'not-a-digest', day: utcDay(anchor) }]];
      else if (field === 'ledger') snapshot.ledger = [[sentinel, -1]];
      else if (field === 'checkpoints') snapshot.checkpoints = [{ worktree: sentinel, key: sentinel, at: anchor, baseline: true }];
      else snapshot.unrecognized = sentinel;
    });
    const reader = await start(directory);
    expect(reader.available).toBe(false);
    const response = reader.summary({ from: anchor - dayMs, to: anchor + dayMs, group: 'worktree' });
    expect(response.status).toBe('unavailable');
    expect(JSON.stringify(response)).not.toContain(sentinel);
  });

  // a published suffix cannot simply be assumed empty when missing
  it('does not recreate a missing published journal or claim recovered zeros', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    expect(await record(writer, [fact(writer, 'before-missing-suffix')])).toBe(true);
    await writer.close();
    const root = await manifest(directory);
    const missing = join(directory, root.journal);
    await unlink(missing);
    const reader = await start(directory);
    expect(reader.available).toBe(false);
    await expect(readFile(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // replacing a lost identity key would fork every retained opaque cohort
  it('refuses to recreate identity for a previously published store', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    expect(await record(writer, [fact(writer, 'before-missing-identity')])).toBe(true);
    await writer.close();
    const identity = join(directory, 'identity');
    const pointer = await readFile(join(directory, 'manifest.json'), 'utf8');
    await unlink(identity);
    const successor = await start(directory);
    expect(successor.available).toBe(false);
    await expect(readFile(identity)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(directory, 'manifest.json'), 'utf8')).toBe(pointer);
  });

  // complete noncontiguous frames are corruption and cannot be skipped
  it('leaves a complete corrupted frame in place and refuses authoritative recovery', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    await writer.close();
    const root = await manifest(directory);
    const data = { version: 1, seq: root.frontier + 2, facts: [], gaps: [], ledger: [], checkpoints: [], recoveries: [] };
    const raw = `${JSON.stringify({ data, checksum: checksum(JSON.stringify(data)) })}\n`;
    const file = join(directory, root.journal);
    await appendFile(file, raw);
    const reader = await start(directory);
    expect(reader.available).toBe(false);
    expect(await readFile(file, 'utf8')).toBe(raw);
  });

  // one atomic frame cannot acknowledge two different measurements under one identity
  it('rejects conflicting same-frame facts without publishing either value', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    const sample = fact(writer, 'conflict');
    const initial = writer.generation;
    expect(await record(writer, [sample, { ...sample, value: 2 }])).toBe(false);
    expect(writer.generation).toBe(initial);
    const result = writer.details({ from: anchor, to: anchor + minute, group: 'global' });
    expect(result.events).toEqual([]);
  });

  // ownership remains tied to the original inode for the entire writer lifetime
  it('revokes an old owner when the lock inode changes and preserves acknowledged data', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    const sample = fact(writer, 'before-fence-loss');
    expect(await record(writer, [sample])).toBe(true);
    const generation = writer.generation;
    const pointer = await manifest(directory);
    const published = await readFile(join(directory, 'manifest.json'), 'utf8');
    await rename(join(directory, 'lock'), join(directory, 'old-fixture-lock'));
    await writeFile(join(directory, 'lock'), '', { mode: 0o600 });
    const priorBytes = await readFile(join(directory, pointer.journal), 'utf8');
    expect(await record(writer, [fact(writer, 'after-fence-loss')])).toBe(false);
    expect(writer.generation).toBe(generation);
    expect(writer.available).toBe(false);
    expect(await readFile(join(directory, pointer.journal), 'utf8')).toBe(priorBytes);
    expect(await readFile(join(directory, 'manifest.json'), 'utf8')).toBe(published);
    await writer.close();
    const successor = await start(directory);
    expect(successor.available).toBe(true);
    expect(successor.details({ from: anchor, to: anchor + minute, group: 'global' }).events).toEqual([sample]);
  });

  // a signaled helper already exited even though it has no numeric exit code
  it('releases the exact descriptor after a signaled lock helper', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    const sample = fact(writer, 'helper-exit');
    expect(await record(writer, [sample])).toBe(true);
    const holder = (writer as unknown as { holder: ChildProcess }).holder;
    children.add(holder);
    const exited = once(holder, 'exit');
    holder.kill('SIGKILL');
    expect(await exited).toEqual([null, 'SIGKILL']);
    children.delete(holder);
    try {
      await writer.close();
      // prove actual release rather than accepting the bounded close timeout
      await vi.waitFor(() => {
        execFileSync('/usr/bin/flock', ['-n', join(directory, 'lock'), '/bin/true'], { stdio: 'ignore' });
      });
      const successor = await start(directory);
      expect(successor.available).toBe(true);
      expect(successor.details({ from: anchor, to: anchor + minute, group: 'global' }).events).toEqual([sample]);
    } finally { holder.stdin?.destroy(); }
  });

  // failure between staging and manifest publication preserves the acknowledged suffix
  it('keeps the previous manifest and suffix after a failed checkpoint', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    const sample = fact(writer, 'before-failed-checkpoint');
    expect(await record(writer, [sample])).toBe(true);
    const manifestPath = join(directory, 'manifest.json');
    const pointer = await readFile(manifestPath, 'utf8');
    const publishedJournal = join(directory, (await manifest(directory)).journal);
    const suffix = await readFile(publishedJournal, 'utf8');
    const owner = writer as unknown as { fenced: () => Promise<void> };
    const check = owner.fenced.bind(writer);
    let checks = 0;
    const guard = vi.spyOn(owner, 'fenced').mockImplementation(async () => {
      // fail after staging the next generation but before the atomic rename
      if (++checks === 2) throw new Error('synthetic checkpoint failure');
      await check();
    });
    try {
      await writer.checkpoint();
      expect(writer.available).toBe(false);
      await writer.checkpoint();
      expect(await readFile(manifestPath, 'utf8')).toBe(pointer);
      expect(await readFile(publishedJournal, 'utf8')).toBe(suffix);
      const descriptors = await Promise.all((await readdir('/proc/self/fd')).map(async number => {
        // an unrelated descriptor may have closed since enumeration
        return await readlink(join('/proc/self/fd', number)).catch(() => undefined);
      }));
      expect(descriptors.filter(target => target?.startsWith(join(directory, 'journal-')) && target !== publishedJournal)).toEqual([]);
    } finally { guard.mockRestore(); }
    await writer.close();
    const reader = await start(directory);
    expect(reader.available).toBe(true);
    expect(reader.details({ from: anchor, to: anchor + minute, group: 'global' }).events).toEqual([sample]);
  });

  // recover a real acknowledged suffix after an unclean owner exit
  it('replays a killed writer and exposes the unobserved interval as partial', async () => {
    const directory = await rootDir();
    const journalSource = new URL('../src/analytics/journal.ts', import.meta.url).href;
    const program = `
      import { AnalyticsJournal } from ${JSON.stringify(journalSource)};
      const at = Number(process.env.RAC_RECOVERY_AT);
      const store = new AnalyticsJournal(process.env.RAC_RECOVERY_DIR, () => at);
      await store.start();
      if (!store.available) throw new Error('test writer unavailable');
      const receipt = store.record({ facts: [{ id: store.project('fixture-fact', 'child'), at, metric: 'prompts', value: 1 }] });
      await store.flush();
      if (!await receipt) throw new Error('test write unacknowledged');
      process.stdout.write('READY\\n');
      setInterval(() => {}, 60_000);
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
      env: { ...process.env, RAC_RECOVERY_DIR: directory, RAC_RECOVERY_AT: String(anchor) }, stdio: ['ignore', 'pipe', 'pipe']
    });
    children.add(child);
    const output = once(child.stdout!, 'data');
    const exited = once(child, 'close');
    const first = await Promise.race([output, exited]);
    expect(String(first[0])).toBe('READY\n');
    child.kill('SIGKILL');
    expect(await exited).toEqual([null, 'SIGKILL']);
    children.delete(child);
    // the lock helper also exits after its killed parent's pipe closes
    await vi.waitFor(() => {
      execFileSync('/usr/bin/flock', ['-n', join(directory, 'lock'), '/bin/true'], { stdio: 'ignore' });
    });
    const now = anchor + 5 * minute;
    const reader = await start(directory, () => now);
    expect(reader.available).toBe(true);
    const result = reader.summary({ from: anchor, to: now + minute, group: 'global' });
    expect(result.status).toBe('partial');
    expect(result.totals.prompts.value).toBe(1);
    const cleanRange = reader.summary({ from: now + 1, to: now + minute, group: 'global' });
    expect(cleanRange.reasons).not.toContain('coverage-gap');
  });

  // queued and in-flight batches share one limit even while a sync cannot finish
  it('rejects admission above the in-flight bound and stops publishing after a disk failure', async () => {
    const directory = await rootDir();
    const writer = await start(directory);
    const handle = (writer as unknown as { journal: FileHandle }).journal;
    let unblock!: () => void;
    const barrier = new Promise<void>(resolve => { unblock = resolve; });
    let fsyncStarted!: () => void;
    const entered = new Promise<void>(resolve => { fsyncStarted = resolve; });
    const sync = vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
      fsyncStarted();
      await barrier;
      throw new Error('synthetic disk failure');
    });
    const generation = writer.generation;
    const sample = fact(writer, 'blocked-batch');
    const receipts = Array.from({ length: 2048 }, () => {
      // every admission shares the suspended writer's queue budget
      return writer.record({ facts: [sample] });
    });
    try {
      await entered;
      const immediate = await Promise.race([writer.record({ facts: [sample] }), new Promise(resolve => { setTimeout(() => { resolve('admission blocked'); }, 100); })]);
      expect(immediate).toBe(false);
    } finally { unblock(); }
    const accepted = await Promise.all(receipts);
    expect(accepted.every(value => !value)).toBe(true);
    expect(writer.generation).toBe(generation);
    expect(writer.available).toBe(false);
    sync.mockRestore();
  });
});

// construct distinct opaque test identifiers without live identity
function key(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

describe('analytics coherent queries and capacity', () => {
  // split one late observed interval coherently across two days and a restart
  it('includes both days of a late completed turn without reapplying the checkpoint', async () => {
    const firstMidnight = utcDay(anchor);
    const from = firstMidnight - 10 * minute;
    const until = firstMidnight + 10 * minute;
    const directory = await rootDir();
    const writer = await start(directory, () => firstMidnight + 40 * minute);
    // establish an earlier publication before the first fully observed interval
    await writer.checkpoint();
    const item = { ...fact(writer, 'late-turn', until), metric: 'workingMs' as const, startedAt: from, value: 20 * minute };
    expect(await record(writer, [item])).toBe(true);
    const filter = { from: firstMidnight - dayMs, to: firstMidnight + dayMs, group: 'global' as const };
    const before = writer.summary(filter);
    expect(before.totals.workingMs.value).toBe(20 * minute);
    expect(before.days.map(row => row.metrics.workingMs?.value)).toEqual([10 * minute, 10 * minute]);
    await writer.close();
    const reader = await start(directory, () => firstMidnight + 40 * minute);
    expect(reader.available).toBe(true);
    expect(reader.summary(filter).totals.workingMs.value).toBe(20 * minute);
    expect(reader.summary(filter).days.map(row => row.metrics.workingMs?.value)).toEqual([10 * minute, 10 * minute]);
  });

  // close the exact git gap across recovery while preserving its historical effect
  it('restores current commit coverage without marking prompt counts partial', async () => {
    const directory = await rootDir();
    let now = anchor;
    const writer = await start(directory, () => now);
    const worktree = writer.project('worktree', 'fixture-worktree')!;
    expect(await writer.recordGit({ type: 'observation', worktree, at: now, checkpoint: writer.project('git-checkpoint', 'first')!, baseline: true, candidates: [] })).toBe(true);
    now += minute;
    expect(await writer.recordGit({ type: 'gap', at: now, reason: 'inventory' })).toBe(true);
    expect(await record(writer, [fact(writer, 'during-commit-gap', now)])).toBe(true);
    const resolved = now + minute;
    now = resolved;
    expect(await writer.recordGit({ type: 'recovered', at: now, reason: 'inventory' })).toBe(true);
    now += minute;
    expect(await record(writer, [fact(writer, 'after-commit-gap', now)])).toBe(true);
    await writer.close();
    const reader = await start(directory, () => now);
    const past = reader.summary({ from: anchor, to: now + 1, group: 'global' });
    expect(past.reasons).toContain('commit-coverage-gap');
    expect(past.totals.commits.quality).toBe('partial');
    expect(past.totals.prompts).toMatchObject({ value: 2, quality: 'observed' });
    const current = reader.summary({ from: resolved + 1, to: now + 1, group: 'global' });
    expect(current.reasons).not.toContain('commit-coverage-gap');
    expect(current.totals.commits).toMatchObject({ value: 0, quality: 'observed' });
    expect(current.totals.prompts).toMatchObject({ value: 1, quality: 'observed' });
  });

  // selected worktree totals, rows and trends must share the same commit cohort
  it('keeps scoped commits that were not globally new and preserves global dedupe', () => {
    const w1 = key('w1');
    const w2 = key('w2');
    const options = { facts: [
      { id: key('c1'), worktree: w1, metric: 'commits' as const, global: true, value: 1, at: anchor },
      { id: key('c2'), worktree: w2, metric: 'commits' as const, global: false, value: 1, at: anchor }
    ], archive: [], gaps: [], ready: true, now: anchor + minute, startedAt: anchor };
    const filter = { from: anchor, to: anchor + minute, group: 'global' as const };
    const exact = summarizeAnalytics({ ...options, filter: { ...filter, worktree: w2 } });
    expect(exact.totals.commits.value).toBe(1);
    expect(exact.days[0]?.metrics.commits?.value).toBe(1);
    expect(exact.rows[0]?.metrics.commits.value).toBe(1);
    const global = summarizeAnalytics({ ...options, filter: { ...filter, group: 'worktree' } });
    expect(global.totals.commits.value).toBe(1);
    expect(global.rows.map(row => row.metrics.commits.value)).toEqual([1, 1]);
  });

  // provider prompt counts cannot establish support for native metric families
  it('shows unsupported provider-only metrics as unavailable rather than zero', () => {
    const result = summarizeAnalytics({
      facts: [{ id: key('claude-prompt'), kind: 'claude', at: anchor, metric: 'prompts', value: 1 }],
      filter: { from: anchor, to: anchor + minute, group: 'global', kind: 'claude' },
      startedAt: anchor, now: anchor + minute, ready: true, archive: [], gaps: []
    });
    expect(result.totals.prompts.value).toBe(1);
    expect(result.totals.tools).toMatchObject({ value: null, quality: 'unavailable' });
    expect(result.totals.activeConversations).toMatchObject({ value: null, quality: 'unavailable' });
  });

  // a display group cannot borrow another group's native capability
  it('keeps unsupported rows unavailable in an otherwise qualified native report', () => {
    const codex = key('codex');
    const claude = key('claude');
    const result = summarizeAnalytics({
      facts: [
        { id: key('codex-tool'), agent: codex, conversation: key('codex-thread'), kind: 'codex', at: anchor, metric: 'tools', value: 1 },
        { id: key('claude-prompt'), agent: claude, kind: 'claude', at: anchor, metric: 'prompts', value: 1 }
      ],
      filter: { from: anchor, to: anchor + minute, group: 'agent' },
      startedAt: anchor, now: anchor + minute, ready: true, archive: [], gaps: []
    });
    expect(result.totals.tools).toMatchObject({ value: 1, quality: 'partial' });
    expect(result.rows.find(row => row.id === codex)?.metrics.tools).toMatchObject({ value: 1, quality: 'observed' });
    expect(result.rows.find(row => row.id === claude)?.metrics.tools).toMatchObject({ value: null, quality: 'unavailable' });
  });

  // qualify a representative stored workload and year rather than zero-valued capacity fallback
  it('returns a bounded full year from 100000 facts and 40 worktrees', () => {
    const today = utcDay(anchor);
    const oldest = today - 364 * dayMs;
    const detailFrom = today - 89 * dayMs;
    const widgets = Array.from({ length: 160 }, (_, index) => {
      // reuse exact immutable cohorts across the observation range
      return { agent: key(`agent-${index}`), worktree: key(`worktree-${index % 40}`), kind: (['codex', 'omx', 'claude', 'pi'] as const)[index % 4] };
    });
    const facts: AnalyticsFact[] = Array.from({ length: 100_000 }, (_, index) => {
      const owner = widgets[index % widgets.length]!;
      const family = Math.floor(index / 160) % 20;
      const at = detailFrom + (Math.floor(index / 160) % 90) * dayMs + 1000 + index;
      const base = { ...owner, id: key(`fact-${index}`), at, value: 1 };
      // mix counters and timings without fabricating native data for unsupported kinds
      if (family < 10) return { ...base, metric: 'prompts' };
      // unqualified cohort only proves prompt delivery
      if (owner.kind === 'claude' || owner.kind === 'pi') return { ...base, metric: 'deliveredPrompts' };
      // choose stable tool buckets rather than provider commands
      if (family < 14) return { ...base, metric: 'tools', tool: family % 2 === 0 ? 'shell' : 'file-change' };
      // nonoverlapping terminal categories have no latency geometry
      if (family < 16) return { ...base, metric: 'turns' };
      // preserve exact observed latencies and one clippable work interval
      if (family === 16) return { ...base, metric: 'firstResponseMs', value: 600 };
      else if (family === 17) return { ...base, metric: 'humanResponseMs', value: 700 };
      else if (family === 18) return { ...base, metric: 'followUpMs', value: 800 };
      return { ...base, metric: 'workingMs', startedAt: at - 900, value: 900 };
    });
    const archive = archiveFacts(Array.from({ length: 275 }, (_, index) => {
      // populate the full older daily horizon without inventing conversations
      return { ...widgets[index % widgets.length]!, id: key(`archived-${index}`), at: oldest + index * dayMs + 1, value: 1, metric: 'prompts' };
    }));
    const began = performance.now();
    const response = summarizeAnalytics({ facts, archive, gaps: [], filter: { from: oldest, to: today + dayMs, group: 'worktree' }, now: anchor, startedAt: oldest, ready: true });
    const elapsed = performance.now() - began;
    const bytes = Buffer.byteLength(JSON.stringify(response));
    // report local timing without imposing a CI hardware threshold
    console.info(`analytics representative year ${Math.round(elapsed)}ms, ${bytes} bytes`);
    expect(response.totals.prompts.value).toBe(facts.filter(row => row.metric === 'prompts').length + 275);
    expect(response.totals.tools.value).toBe(facts.filter(row => row.metric === 'tools').length);
    expect(response.rows).toHaveLength(40);
    expect(response.days).toHaveLength(365);
    expect(bytes).toBeLessThanOrEqual(512 * 1024);
  });
});
