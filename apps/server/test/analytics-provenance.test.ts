import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsFact } from '../src/analytics/events.js';
import { AnalyticsJournal } from '../src/analytics/journal.js';
import { AnalyticsService } from '../src/analytics/service.js';
import { NativeAnalyticsAttempt, type AnalyticsSourceEvent } from '../src/analytics/sources.js';

const day = 86_400_000;
const midnight = Date.UTC(2026, 5, 15);
const support = { agentId: 'private-owner', kind: 'codex', conversationId: 'private-conversation', worktreeId: '/private/worktree', transport: 'structured' } as const;
const entity = { ...support, requestId: 'private-request', turnId: 'private-turn' };
const tools = { ...entity, toolId: 'private-tool', tool: 'shell' } as const;
const questions = { ...entity, questionId: 'private-question' };
const journals: AnalyticsJournal[] = [];
const directories: string[] = [];
const children = new Set<ChildProcess>();

// make the test wall clock cross utc midnight during each open interval
function stamp(monotonic: number) {
  return { at: midnight - 500 + monotonic, monotonic };
}

const openings: AnalyticsSourceEvent[] = [
  { ...support, ...stamp(100), type: 'prompt-accepted', actor: 'human', requestId: entity.requestId, queued: true },
  { ...entity, ...stamp(150), type: 'turn-started' },
  { ...questions, ...stamp(200), type: 'question-opened' },
  { ...tools, ...stamp(250), type: 'tool-started' },
  { ...entity, ...stamp(300), type: 'turn-settled', requestId: 'prior-request', turnId: 'prior-turn', outcome: 'completed' }
];

const terminals: AnalyticsSourceEvent[] = [
  { ...entity, ...stamp(600), type: 'prompt-delivered', actor: 'human' },
  { ...entity, ...stamp(700), type: 'first-response' },
  { ...questions, ...stamp(800), type: 'question-answered' },
  { ...tools, ...stamp(900), type: 'tool-ended', failed: true },
  { ...support, ...stamp(1000), type: 'prompt-accepted', actor: 'human', requestId: 'follow-request' },
  { ...entity, ...stamp(1100), type: 'turn-settled', outcome: 'completed' }
];

// isolate each store and retain only its own cleanup path
async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'rac-analytics-provenance-'));
  directories.push(path);
  return path;
}

// use the real writer with the minimal test-clock seam
async function start(path: string, now: () => number): Promise<AnalyticsService> {
  const journal = new AnalyticsJournal(path, now);
  journals.push(journal);
  await journal.start();
  expect(journal.available).toBe(true);
  return new AnalyticsService(journal);
}

// wait for genuine writer confirmation before exercising recovery
async function observe(service: AnalyticsService, events: AnalyticsSourceEvent[]): Promise<void> {
  events.forEach(service.observe);
  await service.journal.flush();
  expect(service.journal.available).toBe(true);
}

// internal coverage markers intentionally do not appear in public detail responses
async function retained(path: string): Promise<AnalyticsFact[]> {
  const manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8')) as { snapshot: string; journal: string };
  const snapshot = JSON.parse(await readFile(join(path, manifest.snapshot), 'utf8')) as { facts: AnalyticsFact[] };
  const suffix = (await readFile(join(path, manifest.journal), 'utf8')).split('\n').filter(Boolean);
  return [...snapshot.facts, ...suffix.flatMap(line => (JSON.parse(line) as { data: { facts: AnalyticsFact[] } }).data.facts)];
}

// clean only the real subprocesses and isolated stores owned by these tests
afterEach(async () => {
  // reap any synthetic writer still alive after a failed assertion
  for (const child of children) {
    // avoid waiting on an already terminal process
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'close');
      child.kill('SIGKILL');
      await exited;
    }
  }
  children.clear();
  // close the active descriptor before deleting the store
  for (const journal of journals.splice(0)) await journal.close();
  // delete only temporary fixture roots
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});

describe('durable source correlation provenance', () => {
  // reopen all logical pairs in the process whose clock observed the opening
  it('measures exact same-origin clean reopen joins across utc days and deduplicates every replay', async () => {
    const path = await directory();
    const owner = await start(path, () => midnight - 500);
    await observe(owner, openings);
    expect(owner.journal.openCorrelations().map(pair => pair.family).sort()).toEqual(['follow', 'prompt', 'question', 'tool', 'turn']);
    const before = await retained(path);
    expect(JSON.stringify(owner.journal.openCorrelations())).not.toMatch(/private[-/]/u);
    await owner.close();

    const resumed = await start(path, () => midnight + 600);
    await observe(resumed, openings.map(event => ({ ...event, ...stamp(1500) })));
    expect(await retained(path)).toEqual(before);
    await observe(resumed, terminals);
    await observe(resumed, terminals.map(event => ({ ...event, ...stamp(3500), agentId: 'replacement-owner' })));
    const events = await retained(path);
    // include only exact timing samples with the original cross-day attribution
    const values = (metric: AnalyticsFact['metric']) => events.filter(fact => fact.metric === metric).map(fact => fact.value);
    expect(values('queueMs')).toEqual([500]);
    expect(values('firstResponseMs')).toEqual([100]);
    expect(values('turnDurationMs')).toEqual([950]);
    expect(values('humanResponseMs')).toEqual([600]);
    expect(values('toolMs')).toEqual([650]);
    expect(values('followUpMs')).toEqual([700]);
    expect(events.filter(fact => fact.metric === 'workingMs')).toMatchObject([{ value: 950, startedAt: midnight - 350, at: midnight + 600 }]);
    expect(values('openedQuestions')).toEqual([1]);
    expect(values('answeredQuestions')).toEqual([1]);
    expect(values('deliveredPrompts')).toEqual([1]);
    expect(values('failedTools')).toEqual([1]);
  });

  // recover the child process's synced suffix but never compare its performance.now to ours
  it('preserves pending identity after a killed writer without recreating native proof or cross-origin durations', async () => {
    const path = await directory();
    const program = `
      import { AnalyticsJournal } from ${JSON.stringify(new URL('../src/analytics/journal.ts', import.meta.url).href)};
      import { AnalyticsService } from ${JSON.stringify(new URL('../src/analytics/service.ts', import.meta.url).href)};
      const journal = new AnalyticsJournal(process.env.STORE, () => ${midnight - 500});
      await journal.start();
      const service = new AnalyticsService(journal);
      for (const event of JSON.parse(process.env.OPENINGS)) service.observe(event);
      await journal.flush();
      if (journal.openCorrelations().length !== 5) throw new Error('source acknowledgements missing');
      process.stdout.write('READY\\n');
      setInterval(() => {}, 60_000);
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
      env: { ...process.env, STORE: path, OPENINGS: JSON.stringify(openings) }, stdio: ['ignore', 'pipe', 'inherit']
    });
    children.add(child);
    const exited = once(child, 'close');
    expect(String((await Promise.race([once(child.stdout!, 'data'), exited]))[0])).toBe('READY\n');
    child.kill('SIGKILL');
    expect(await exited).toEqual([null, 'SIGKILL']);
    children.delete(child);
    // wait for the exact owned flock child to release its inode
    await vi.waitFor(() => execFileSync('/usr/bin/flock', ['-n', join(path, 'lock'), '/bin/true'], { stdio: 'ignore' }));

    const resumed = await start(path, () => midnight + 600);
    expect(resumed.journal.openCorrelations()).toHaveLength(5);
    const provisionalObserver = vi.fn();
    const unconfirmed = new NativeAnalyticsAttempt(support.conversationId, provisionalObserver);
    unconfirmed.observe({ ...stamp(550), type: 'turn-started', turnId: entity.turnId });
    unconfirmed.accept();
    expect(provisionalObserver).not.toHaveBeenCalled();

    await observe(resumed, terminals);
    await observe(resumed, terminals);
    const facts = await retained(path);
    expect(facts.filter(fact => ['queueMs', 'turnDurationMs', 'humanResponseMs', 'toolMs', 'followUpMs'].includes(fact.metric))).toHaveLength(0);
    expect(facts.filter(fact => fact.metric === 'timingUnavailable' && fact.at >= midnight).map(fact => fact.family).sort()).toEqual(['follow', 'prompt', 'question', 'tool', 'turn']);
    expect(facts.filter(fact => fact.metric === 'answeredQuestions' || fact.metric === 'deliveredPrompts')).toHaveLength(2);
    expect(facts.filter(fact => fact.metric === 'firstResponseMs')).toMatchObject([{ value: 100 }]);
  });

  // expiry retains logical uncertainty until the exact terminal event arrives
  it('keeps expired prompts and questions unavailable without inventing cancellation or answers', async () => {
    const path = await directory();
    let now = midnight;
    const service = await start(path, () => now);
    await observe(service, [openings[0]!, openings[2]!]);
    now += 91 * day;
    await service.journal.checkpoint();
    expect(service.journal.openCorrelations()).toMatchObject([{ family: 'prompt', expired: true }, { family: 'question', expired: true }]);
    const expired = await retained(path);
    expect(expired.filter(fact => fact.metric === 'timingUnavailable').map(fact => fact.family).sort()).toEqual(['prompt', 'question']);
    expect(expired.filter(fact => ['cancelledPrompts', 'answeredQuestions', 'cancelledQuestions', 'unansweredQuestions'].includes(fact.metric))).toHaveLength(0);
    await observe(service, [
      { ...terminals[0]!, at: now },
      { ...questions, at: now, monotonic: 900, type: 'question-closed' }
    ]);
    expect(service.journal.openCorrelations().map(pair => pair.family)).toEqual(['delivery']);
    expect((await retained(path)).filter(fact => fact.metric === 'queueMs' || fact.metric === 'humanResponseMs')).toHaveLength(0);
  });

  // clock agreement and exact source identity are both required even without a restart
  it('rejects divergent clocks and unscoped native terminal observations', async () => {
    const path = await directory();
    const service = await start(path, () => midnight);
    await observe(service, [openings[0]!, openings[1]!]);
    await observe(service, [
      { ...entity, ...stamp(550), at: midnight + 60_000, type: 'prompt-delivered', actor: 'human' },
      { ...entity, ...stamp(650), conversationId: undefined, type: 'turn-settled', outcome: 'completed' }
    ]);
    const facts = await retained(path);
    expect(facts.filter(fact => fact.metric === 'timingUnavailable').map(fact => fact.family)).toEqual(['prompt', 'turn']);
    expect(facts.filter(fact => fact.metric === 'queueMs' || fact.metric === 'completedTurns')).toHaveLength(0);
    expect(service.journal.openCorrelations().map(pair => pair.family).sort()).toEqual(['delivery', 'turn']);
  });
});
