import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, writeFile, appendFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AnalyticsJournal } from '../src/analytics/journal.js';
import type { AnalyticsFact } from '../src/analytics/events.js';

const roots: string[] = [];
const stores: AnalyticsJournal[] = [];
// isolate private stores and release only test-owned resources
async function store(now = Date.now()): Promise<AnalyticsJournal> { const root = await mkdtemp(join(tmpdir(), 'rac-analytics-')); roots.push(root); const value = new AnalyticsJournal(root, () => now); stores.push(value); await value.start(); return value; }
// close every test descriptor before removing its temporary root
 afterEach(async () => { for (const value of stores.splice(0)) await value.close(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
// provide one valid opaque fact using the store's real projector
function prompt(value: AnalyticsJournal, at = Date.now()): AnalyticsFact { return { id: value.project('event', 'one')!, metric: 'prompts', value: 1, at, agent: value.project('agent', 'a')!, worktree: value.project('worktree', '/private/path')!, kind: 'codex' }; }

describe('analytics journal', () => {
  // retain exact facts and opaque identity across a clean restart
  it('commits deduped facts and recovers stable scopes without content', async () => {
    const first = await store(); const fact = prompt(first); const pending = first.record({ facts: [fact, fact] }); await first.flush(); expect(await pending).toBe(true); const duplicate = first.record({ facts: [fact] }); await first.flush(); expect(await duplicate).toBe(true); const id = first.project('worktree', '/private/path');
    await first.close(); const second = new AnalyticsJournal(first.directory); stores.push(second); await second.start(); expect(second.available).toBe(true); expect(second.project('worktree', '/private/path')).toBe(id);
    const response = second.summary({ from: Date.now() - 60_000, to: Date.now() + 60_000, group: 'global' }); expect(response.totals.prompts.value).toBe(1);
    const raw = (await Promise.all((await readdir(first.directory)).filter(name => name.endsWith('.json') || name.endsWith('.jsonl')).map(name => readFile(join(first.directory, name), 'utf8')))).join(''); expect(raw).not.toContain('/private/path');
  });
  // protect the same inode throughout a competing process lifetime
  it('declines a second owner without damaging the first', async () => {
    const first = await store(); const second = new AnalyticsJournal(first.directory); stores.push(second); await second.start(); expect(second.available).toBe(false); expect(first.available).toBe(true);
  });
  // recover only complete frames without fabricating lost tail observations
  it('repairs an incomplete trailing journal record', async () => {
    const first = await store(); const fact = prompt(first); const pending = first.record({ facts: [fact] }); await first.flush(); await pending; await first.close();
    const manifest = JSON.parse(await readFile(join(first.directory, 'manifest.json'), 'utf8')); await appendFile(join(first.directory, manifest.journal), '{"interrupted');
    const second = new AnalyticsJournal(first.directory); stores.push(second); await second.start(); expect(second.available).toBe(true); expect((await readFile(join(first.directory, manifest.journal), 'utf8'))).toBe('');
  });
  // reject content and poison records before any projection is persisted
  it('refuses unknown fields and symlink roots', async () => {
    const value = await store(); const bad = value.record({ facts: [{ ...prompt(value), text: 'synthetic-secret' } as AnalyticsFact] }); await value.flush(); expect(await bad).toBe(false);
    const link = `${value.directory}-link`; roots.push(link); await symlink(value.directory, link); const linked = new AnalyticsJournal(link); stores.push(linked); await linked.start(); expect(linked.available).toBe(false);
    const files = await readdir(value.directory); const raw = (await Promise.all(files.filter(name => /json/u.test(name)).map(name => readFile(join(value.directory, name), 'utf8')))).join(''); expect(raw).not.toContain('synthetic-secret');
  });
  // publish separate global and per-worktree observation ledgers atomically
  it('dedupes concurrently observed commits across worktrees', async () => {
    const value = await store(); const global = value.project('git-commit', 'commit')!; const w1 = value.project('worktree', 'w1')!; const w2 = value.project('worktree', 'w2')!;
    const observations = [w1, w2].map(worktree => value.recordGit({ type: 'observation', worktree, at: Date.now(), checkpoint: value.project('head', worktree)!, candidates: [{ global, worktree: value.project('git-worktree-commit', worktree, 'commit')! }], baseline: false }));
    expect(await Promise.all(observations)).toEqual([true, true]);
    const filter = { from: Date.now() - 60_000, to: Date.now() + 60_000, group: 'worktree' as const }; const summary = value.summary(filter); expect(summary.totals.commits.value).toBe(1); expect(summary.rows.map(row => row.metrics.commits.value)).toEqual([1, 1]);
  });
  // retain daily facts after detail expiry without inventing old distincts
  it('archives expired detail under a coherent manifest', async () => {
    const now = Date.now(); const value = await store(now); const old = prompt(value, now - 100 * 86_400_000); const pending = value.record({ facts: [old] }); await value.flush(); await pending; await value.checkpoint();
    const filter = { from: now - 101 * 86_400_000, to: now, group: 'global' as const }; expect(value.summary(filter).totals.prompts.value).toBe(1); expect(value.summary(filter).totals.activeConversations.value).toBeNull(); expect(value.details(filter).status).toBe('unavailable');
  });
});
