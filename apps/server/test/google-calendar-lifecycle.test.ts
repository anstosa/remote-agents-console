import { chmod, mkdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CalendarAdmission, CalendarSignal } from '../src/google-calendar/contracts.js';
import { GoogleCalendarLifecycle, type StructuredCalendarQuestionEvent, type StructuredCalendarStartEvent, type StructuredCalendarTerminalEvent, type StructuredCalendarUnavailableEvent } from '../src/google-calendar/lifecycle.js';
import * as privateFiles from '../src/settings/files.js';
import { tempDir } from './helpers/codex-fixtures.js';

describe('Google Calendar managed lifecycle', () => {
  // preserve idle evidence across parallel calendar scans
  it('keeps an empty proof current through pending reads', async () => {
    const file = join(await tempDir('rac-calendar-pending-proof-'), 'lifecycle.json');
    const lifecycle = new GoogleCalendarLifecycle({
      file,
      sink: { admit: async () => true, signal: async () => undefined },
      labels: async () => ({ worktree: 'Main', agent: 'OMX' })
    });
    const [proof, pending] = await Promise.all([lifecycle.proveNoPendingWork('agent'), lifecycle.pending()]);
    expect(pending).toEqual([]);
    expect(proof?.()).toBe(true);
    await lifecycle.pending();
    expect(proof?.()).toBe(true);

    await lifecycle.admit({ id: 'activity', agentId: 'agent', kind: 'omx', submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    expect(proof?.()).toBe(false);
    await expect(lifecycle.proveNoPendingWork('agent')).resolves.toBeUndefined();
  });

  // exempt only the named unattempted admission until its native start
  it('includes durable Calendar ownership once an otherwise unsent prompt starts', async () => {
    const file = join(await tempDir('rac-calendar-unsent-proof-'), 'lifecycle.json');
    const lifecycle = new GoogleCalendarLifecycle({ file, sink: { admit: async () => true, signal: async () => undefined },
      labels: async () => ({ worktree: 'Main', agent: 'OMX' }) });
    const id = 'queued';
    await lifecycle.admit({ id, agentId: 'agent', kind: 'omx', transport: 'structured', submittedAt: '2026-10-23T17:00:00.000Z' });
    await expect(lifecycle.proveNoPendingWork('agent', new Set(['other']))).resolves.toBeUndefined();
    const proof = await lifecycle.proveNoPendingWork('agent', new Set([id]));
    expect(proof?.()).toBe(true);
    await lifecycle.confirmStructuredStart({ type: 'started', activityId: id, agentId: 'agent', kind: 'omx', processProofId: `proof_${'a'.repeat(24)}`,
      holderPid: 4, holderStartTime: '77', processGeneration: 2, conversationId: 'thread', turnId: 'turn', at: '2026-10-23T17:00:01.000Z' });
    expect(proof?.()).toBe(false);
    await expect(lifecycle.proveNoPendingWork('agent', new Set([id]))).resolves.toBeUndefined();
  });

  // retry an exact transfer after its rename without moving sibling admissions
  it('acknowledges only the selected Calendar handover after reopen', async () => {
    const file = join(await tempDir('rac-calendar-exact-handover-'), 'lifecycle.json');
    const options = { file, sink: { admit: async () => true, signal: async () => undefined }, labels: async () => ({ worktree: 'Main', agent: 'OMX' }) };
    const lifecycle = new GoogleCalendarLifecycle(options);
    const common = { agentId: 'old', kind: 'omx', transport: 'structured' as const, submittedAt: '2026-10-23T17:00:00.000Z' };
    await lifecycle.admit({ ...common, id: 'selected' });
    await lifecycle.admit({ ...common, id: 'unlisted' });
    const write = privateFiles.writePrivate;
    const fault = vi.spyOn(privateFiles, 'writePrivate').mockImplementationOnce(async (path, contents) => {
      await write(path, contents);
      throw new Error('fixture handover acknowledgment failed');
    });
    try { await expect(lifecycle.handOver('old', 'new', ['selected'])).rejects.toThrow('capture_store_unavailable'); }
    finally { fault.mockRestore(); }
    const reopened = new GoogleCalendarLifecycle(options);
    const retry = vi.spyOn(privateFiles, 'writePrivate').mockRejectedValueOnce(new Error('fixture handover retry failed'));
    try { await expect(reopened.handOver('old', 'new', ['selected'])).rejects.toThrow('capture_store_unavailable'); }
    finally { retry.mockRestore(); }
    await reopened.handOver('old', 'new', ['selected']);
    expect(JSON.parse(await readFile(file, 'utf8')).records).toEqual([
      expect.objectContaining({ id: 'selected', agentId: 'new', admittedAs: { agentId: 'old', kind: 'omx' } }),
      expect.objectContaining({ id: 'unlisted', agentId: 'old' })
    ]);
  });

  // a guarded terminal keeps its original bounds even when the initial start write fails
  it('replays the exact saved start before confirming a terminal after reopen', async () => {
    const file = join(await tempDir('rac-calendar-guarded-start-'), 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const confirmFinished = vi.fn(async () => true);
    const options = { file, sink: { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); }, confirmFinished },
      labels: async () => ({ worktree: 'Main', agent: 'OMX' }) };
    const start: StructuredCalendarStartEvent = { type: 'started', activityId: 'guarded-start', agentId: 'native', kind: 'omx',
      processProofId: `proof_${'a'.repeat(24)}`, holderPid: 4, holderStartTime: '33', processGeneration: 2, conversationId: 'thread', turnId: 'turn', at: '2026-10-23T17:00:01.000Z' };
    const terminal: StructuredCalendarTerminalEvent = { ...start, type: 'settled', outcome: 'done', at: '2026-10-23T17:00:02.000Z' };
    const opened: StructuredCalendarQuestionEvent = { ...start, type: 'question-opened', requestId: 42, itemId: 'question', at: '2026-10-23T17:00:01.250Z' };
    const resolved: StructuredCalendarQuestionEvent = { ...opened, type: 'question-resolved', at: '2026-10-23T17:00:01.750Z' };
    const lifecycle = new GoogleCalendarLifecycle(options);
    await lifecycle.admit({ id: start.activityId, agentId: start.agentId, kind: start.kind, submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    const persist = vi.spyOn(privateFiles, 'writePrivate').mockRejectedValueOnce(new Error('fixture start write failed before rename'));
    try { await expect(lifecycle.confirmStructuredStart(start)).resolves.toBe(false); }
    finally { persist.mockRestore(); }
    await expect(lifecycle.confirmStructuredQuestion(opened)).resolves.toBe(false);
    await expect(lifecycle.confirmStructuredQuestion(resolved)).resolves.toBe(false);
    await expect(lifecycle.confirmStructuredTerminal(terminal)).resolves.toBe(false);
    expect(signals).toEqual([]);

    const reopened = new GoogleCalendarLifecycle(options);
    await expect(reopened.confirmStructuredStart(start)).resolves.toBe(true);
    await expect(reopened.confirmStructuredStart({ ...start, processGeneration: 3 })).resolves.toBe(false);
    await expect(reopened.confirmStructuredStart({ ...start, at: '2026-10-23T17:00:03.000Z' })).resolves.toBe(false);
    await expect(reopened.confirmStructuredStart(start)).resolves.toBe(true);
    await expect(reopened.confirmStructuredQuestion(resolved)).resolves.toBe(false);
    await expect(reopened.confirmStructuredQuestion(opened)).resolves.toBe(true);
    await expect(reopened.confirmStructuredQuestion({ ...resolved, itemId: 'other' })).resolves.toBe(false);
    await expect(reopened.confirmStructuredQuestion(resolved)).resolves.toBe(true);
    expect(signals).toEqual([{ id: start.activityId, type: 'sent', at: start.at }, { id: start.activityId, type: 'started', at: start.at, labels: expect.any(Object) },
      { id: start.activityId, type: 'question', at: opened.at }]);
    await expect(reopened.confirmStructuredTerminal(terminal)).resolves.toBe(true);
    expect(confirmFinished).toHaveBeenCalledExactlyOnceWith({ id: terminal.activityId, at: terminal.at, questionAt: opened.at });
    const afterTerminal = new GoogleCalendarLifecycle(options);
    await expect(afterTerminal.confirmStructuredQuestion(opened)).resolves.toBe(true);
    await expect(afterTerminal.confirmStructuredQuestion(resolved)).resolves.toBe(true);
    await expect(afterTerminal.confirmStructuredTerminal(terminal)).resolves.toBe(true);
    expect(confirmFinished).toHaveBeenCalledOnce();
    expect(signals).toHaveLength(3);
  });

  // unavailable capture remains tied to the original generation across either durable write failure
  it.each(['unbound sink failure', 'started sink failure', 'started receipt failure'] as const)('retries a cold unavailable receipt after %s without inventing an end', async failure => {
    const file = join(await tempDir('rac-calendar-cold-unavailable-'), 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const unavailable = new Set<string>();
    const confirmUnavailable = vi.fn(async ({ id }: { id: string }) => { unavailable.add(id); return true; });
    const confirmFinished = vi.fn(async () => true);
    const options = { file, sink: { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); }, confirmUnavailable, confirmFinished },
      labels: async () => ({ worktree: 'Main', agent: 'OMX' }) };
    const identity: StructuredCalendarUnavailableEvent = { activityId: 'cold-owned', agentId: 'native', kind: 'omx', processProofId: `proof_${'a'.repeat(24)}`,
      holderPid: 4, holderStartTime: '33', processGeneration: 2, conversationId: 'thread', turnId: 'turn' };
    const lifecycle = new GoogleCalendarLifecycle(options);
    await lifecycle.admit({ id: identity.activityId, agentId: identity.agentId, kind: identity.kind, submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    const started = failure !== 'unbound sink failure';
    const firstQuestion = '2026-10-23T17:00:02.000Z';
    // established start and question evidence fixes the original generation
    if (started) {
      await expect(lifecycle.confirmStructuredStart({ ...identity, type: 'started', at: '2026-10-23T17:00:01.000Z' })).resolves.toBe(true);
      await expect(lifecycle.confirmStructuredQuestion({ ...identity, type: 'question-opened', requestId: 3, itemId: 'question', at: firstQuestion })).resolves.toBe(true);
      await expect(lifecycle.confirmStructuredUnavailable({ ...identity, processGeneration: 3 })).resolves.toBe(false);
      expect(confirmUnavailable).not.toHaveBeenCalled();
    }
    // a retry can never publish the first unavailable marker
    await expect(lifecycle.confirmStructuredUnavailable(identity, undefined, true)).resolves.toBe(false);
    expect(confirmUnavailable).not.toHaveBeenCalled();
    // exercise sink failure after the exact marker reaches disk
    if (failure !== 'started receipt failure') confirmUnavailable.mockRejectedValueOnce(new Error('capture write failed'));
    const writePrivate = privateFiles.writePrivate;
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      // fail only the acknowledgment tombstone after the capture sink commits
      if (failure === 'started receipt failure' && path === file && JSON.parse(value).records.some((row: { terminal?: boolean }) => row.terminal === true)) throw new Error('tombstone write failed');
      await writePrivate(path, value);
    });
    try { await expect(lifecycle.confirmStructuredUnavailable(identity)).resolves.toBe(false); }
    finally { write.mockRestore(); }

    const reopened = new GoogleCalendarLifecycle(options);
    // a bound pending receipt rejects another generation even without start telemetry
    await expect(reopened.confirmStructuredUnavailable({ ...identity, processGeneration: 3 })).resolves.toBe(false);
    await expect(reopened.confirmStructuredUnavailable({ ...identity, processGeneration: 3 }, undefined, true)).resolves.toBe(false);
    await expect(reopened.confirmStructuredUnavailable({ ...identity, agentId: 'unrelated' })).resolves.toBe(false);
    await expect(reopened.confirmStructuredUnavailable(identity, true)).resolves.toBe(false);
    await reopened.invalid(identity.activityId, 'missing_lifecycle_evidence');
    await reopened.missing(identity.activityId);
    await expect(reopened.confirmStructuredUnavailable(identity, undefined, true)).resolves.toBe(true);
    const record = JSON.parse(await readFile(file, 'utf8')).records[0];
    expect(record).toMatchObject({ captureUnavailable: identity, terminal: true });
    expect(record.finishedAt).toBeUndefined();
    expect(record.outcome).toBeUndefined();
    expect(record.questionAt).toBe(started ? firstQuestion : undefined);
    expect(signals.map(signal => signal.type)).toEqual(started ? ['sent', 'started', 'question'] : []);
    expect(confirmFinished).not.toHaveBeenCalled();
    expect([...unavailable]).toEqual([identity.activityId]);
    const calls = confirmUnavailable.mock.calls.length;
    const restarted = new GoogleCalendarLifecycle(options);
    await expect(restarted.confirmStructuredUnavailable(identity, undefined, true)).resolves.toBe(true);
    expect(confirmUnavailable).toHaveBeenCalledTimes(calls);
    await expect(restarted.confirmStructuredUnavailable(identity, true)).resolves.toBe(true);
    await expect(new GoogleCalendarLifecycle(options).confirmStructuredUnavailable(identity)).resolves.toBe(false);
    expect(confirmUnavailable).toHaveBeenCalledTimes(calls);
  });

  // the recovered owner's unavailable fallback must preserve an already recorded exact finish
  it('retries a cold timestamped receipt unchanged and keeps it until holder release', async () => {
    const file = join(await tempDir('rac-calendar-cold-timestamped-'), 'lifecycle.json');
    const confirmFinished = vi.fn(async () => true).mockRejectedValueOnce(new Error('capture write failed'));
    const confirmUnavailable = vi.fn(async () => true);
    const signals: CalendarSignal[] = [];
    const options = { file, sink: { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); }, confirmUnavailable, confirmFinished },
      labels: async () => ({ worktree: 'Main', agent: 'OMX' }) };
    const identity: StructuredCalendarUnavailableEvent = { activityId: 'stamped', agentId: 'native', kind: 'omx', processProofId: `proof_${'a'.repeat(24)}`,
      holderPid: 4, holderStartTime: '33', processGeneration: 2, conversationId: 'thread', turnId: 'turn' };
    const first = new GoogleCalendarLifecycle(options);
    const terminal: StructuredCalendarTerminalEvent = { ...identity, type: 'settled', outcome: 'done', at: '2026-10-23T17:00:02.000Z' };
    await first.admit({ id: identity.activityId, agentId: identity.agentId, kind: identity.kind, submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    await first.observeStructured({ ...identity, type: 'started', at: '2026-10-23T17:00:01.000Z' });
    await expect(first.confirmStructuredTerminal(terminal)).resolves.toBe(false);
    const reopened = new GoogleCalendarLifecycle(options);
    await reopened.observe(identity.activityId, undefined);
    expect(confirmFinished.mock.calls).toEqual([[{ id: identity.activityId, at: terminal.at }], [{ id: identity.activityId, at: terminal.at }]]);
    await expect(reopened.confirmStructuredUnavailable({ ...identity, processGeneration: 3 })).resolves.toBe(false);
    await expect(reopened.confirmStructuredUnavailable(identity)).resolves.toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8')).records).toMatchObject([{ finishedAt: terminal.at, outcome: terminal.outcome, terminal: true }]);
    expect(confirmUnavailable).not.toHaveBeenCalled();
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started']);
    await expect(reopened.confirmStructuredUnavailable(identity, true)).resolves.toBe(true);
  });

  // neither the capture sink nor the local receipt may be assumed durable after a write error
  it.each(['terminal evidence', 'capture sink', 'terminal receipt'] as const)('retries the exact guarded terminal after a failed %s write', async failed => {
    const file = join(await tempDir('rac-calendar-guarded-terminal-'), 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const finishes = new Map<string, string>();
    const confirmFinished = vi.fn(async ({ id, at }: { id: string; at: string }) => {
      finishes.set(id, at);
      return true;
    });
    const options = { file, sink: { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); }, confirmFinished },
      labels: async () => ({ worktree: 'Main', agent: 'OMX' }) };
    const lifecycle = new GoogleCalendarLifecycle(options);
    const terminal: StructuredCalendarTerminalEvent = { type: 'settled', activityId: 'guarded', agentId: 'native', kind: 'omx',
      processProofId: `proof_${'a'.repeat(24)}`, holderPid: 4, holderStartTime: '33', processGeneration: 2, conversationId: 'thread', turnId: 'turn',
      at: '2026-10-23T17:00:02.000Z', outcome: 'done' };
    await lifecycle.admit({ id: terminal.activityId, agentId: terminal.agentId, kind: terminal.kind, submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    await expect(lifecycle.ownsStructuredActivity(terminal.activityId, terminal.agentId)).resolves.toBe(true);
    await expect(lifecycle.ownsStructuredActivity('suppressed', terminal.agentId)).resolves.toBe(false);
    const { outcome: _outcome, ...identity } = terminal;
    await lifecycle.observeStructured({ ...identity, type: 'started', at: '2026-10-23T17:00:01.000Z' });
    const persist = privateFiles.writePrivate;
    // fault only the selected durable stage after the exact start has persisted
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      const record = path === file ? JSON.parse(value).records[0] : undefined;
      const failsHere = failed === 'terminal evidence' && record?.finishedAt === terminal.at && record.terminal === undefined
        || failed === 'terminal receipt' && record?.terminal === true;
      if (failsHere) throw new Error(`failed ${failed}`);
      await persist(path, value);
    });
    // the capture sink must explicitly acknowledge the terminal before the receipt can retire
    if (failed === 'capture sink') confirmFinished.mockRejectedValueOnce(new Error('capture persistence failed'));
    try { await expect(lifecycle.confirmStructuredTerminal(terminal)).resolves.toBe(false); }
    finally { write.mockRestore(); }

    const reopened = new GoogleCalendarLifecycle(options);
    await expect(reopened.pending()).resolves.toEqual([{ id: terminal.activityId, agentId: terminal.agentId, kind: terminal.kind }]);
    await expect(reopened.confirmStructuredTerminal({ ...terminal, turnId: 'foreign' })).resolves.toBe(false);
    await expect(reopened.confirmStructuredTerminal(terminal)).resolves.toBe(true);
    expect([...finishes]).toEqual([[terminal.activityId, terminal.at]]);
    const calls = confirmFinished.mock.calls.length;
    const reopenedAgain = new GoogleCalendarLifecycle(options);
    await expect(reopenedAgain.confirmStructuredTerminal(terminal)).resolves.toBe(true);
    await expect(reopenedAgain.confirmStructuredTerminal({ ...terminal, outcome: 'failed' })).resolves.toBe(false);
    expect(confirmFinished).toHaveBeenCalledTimes(calls);
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started']);
    await reopenedAgain.releaseStructuredTerminal(terminal);
    await expect(new GoogleCalendarLifecycle(options).confirmStructuredTerminal(terminal)).resolves.toBe(false);
  });

  // every successful snapshot must remain readable across restart
  it.each([
    ['x'.repeat(90), 'x'.repeat(80)],
    ['😀'.repeat(90), '😀'.repeat(80)],
    ['  Main\u0000\nbranch  ', 'Main  branch']
  ])('normalizes display labels before admission and start persistence %#', async (raw, expected) => {
    const file = join(await tempDir('rac-calendar-label-restore-'), 'lifecycle.json');
    const admit = vi.fn(async () => true);
    const signals: CalendarSignal[] = [];
    const labels = { worktree: raw, project: raw, agent: 'private generated title' };
    const options = { file, sink: { admit, signal: async (signal: CalendarSignal) => { signals.push(signal); } }, labels: async () => labels };
    const admission = { id: 'labels', agentId: 'agent', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z' };
    const first = new GoogleCalendarLifecycle(options);
    await first.admit(admission);
    expect(admit).toHaveBeenCalledWith({ ...admission, labels: { worktree: expected, project: expected, agent: 'Codex' } });
    const restarted = new GoogleCalendarLifecycle(options);
    await restarted.beforeSend({ ...admission, prompt: 'work', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z' });
    await restarted.observe('labels', { version: 1, compatible: () => true, inspect: async () => ({ state: 'pending', source: 'codex-rollout', parserVersion: 1, receiptOrdinal: 2, startOrdinal: 3, turnId: 'turn', startedAt: '2026-10-23T17:00:02.000Z' }) });
    expect(signals.find(signal => signal.type === 'started')?.labels).toEqual({ worktree: expected, project: expected, agent: 'Codex' });
    await expect(new GoogleCalendarLifecycle(options).pending()).resolves.toEqual([{ id: 'labels', agentId: 'agent', kind: 'codex' }]);
  });

  // contaminated native times must not poison a valid sibling's durable document
  it.each(['not a time', '1970-01-01T00:00:00.000Z', ' '.repeat(65) + '2026-10-23'])('rejects an invalid producer timestamp %# before publication', async startedAt => {
    const file = join(await tempDir('rac-calendar-time-restore-'), 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const options = { file, sink: { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); } }, labels: async () => ({ worktree: 'Main', agent: 'Codex' }) };
    const lifecycle = new GoogleCalendarLifecycle(options);
    // preserve a separate exact pending activity while rejecting contaminated evidence
    for (const id of ['valid', 'invalid']) {
      const admission = { id, agentId: id, kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z' };
      await lifecycle.admit(admission);
      await lifecycle.beforeSend({ ...admission, prompt: 'work', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z' });
    }
    await lifecycle.observe('invalid', { version: 1, compatible: () => true, inspect: async () => ({ state: 'pending', source: 'codex-rollout', parserVersion: 1, receiptOrdinal: 2, startOrdinal: 3, turnId: 'turn', startedAt }) });
    expect(signals).toEqual([{ id: 'invalid', type: 'invalid', reason: 'missing_lifecycle_evidence' }]);
    await expect(new GoogleCalendarLifecycle(options).pending()).resolves.toEqual([{ id: 'valid', agentId: 'valid', kind: 'codex' }]);
  });

  // reject valid-json corruption before any provider or native-evidence work
  it.each([
    { prompt: 'private prompt content' },
    { baseline: { rollout: '/private/rollout.jsonl', ordinal: -1 } },
    { id: 'x'.repeat(257) },
    { submittedAt: 'not a timestamp' },
    { source: 'claude-hook', kind: 'codex' },
    { processId: 'not a process' },
    { promptFingerprint: 'not a hash' },
    { nonce: 'a'.repeat(24) },
    { baseline: { rollout: '/private/rollout.jsonl', cwd: '/private', ordinal: 0 } },
    { labels: { worktree: 'Cora', agent: 'Codex', response: 'private response' } },
    { duplicate: true }
  ])('rejects contaminated lifecycle records %# without inspecting evidence', async corruption => {
    const file = join(await tempDir('rac-calendar-lifecycle-'), 'lifecycle.json');
    const row = { id: 'tampered', agentId: 'agent', kind: 'codex', submittedAt: new Date().toISOString(), labels: { worktree: 'Cora', agent: 'Codex' }, admitted: true, sentAt: new Date().toISOString(), source: 'codex-rollout', parserVersion: 1, promptFingerprint: 'a'.repeat(64), transportFingerprint: 'b'.repeat(64), processGeneration: 'c'.repeat(64), baseline: { rollout: '/private/rollout.jsonl', ordinal: 0 }, socketPath: '/missing/socket', paneId: '%7' };
    const records = 'duplicate' in corruption ? [row, row] : [{ ...row, ...corruption }];
    await writeFile(file, JSON.stringify({ version: 1, records }), { mode: 0o600 });
    const sink = { admit: vi.fn(async () => true), signal: vi.fn(async () => undefined) };
    const inspect = vi.fn(async () => ({ state: 'pending' as const, source: 'codex-rollout' as const, parserVersion: 1 as const }));
    const lifecycle = new GoogleCalendarLifecycle({ file, sink, labels: async () => row.labels });
    expect(await lifecycle.pending()).toEqual([]);
    await lifecycle.observe(row.id, { version: 1, compatible: () => true, inspect });
    expect(inspect).not.toHaveBeenCalled();
    expect(sink.admit).not.toHaveBeenCalled();
    expect(sink.signal).not.toHaveBeenCalled();
  });
  // resolve the current test process generation through the production stat shape
  async function currentProcess() {
    const raw = await readFile(`/proc/${process.pid}/stat`, 'utf8');
    return { pid: process.pid, start: raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19]! };
  }

  // opt dormant helper tests into a synthetic contract without enabling production
  const claudeCompatibility = () => ({ cliVersion: 'synthetic-test', payloadContract: 'synthetic-test-v1' });

  it('persists sanitized intent before emitting exact short-turn evidence', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const file = join(directory, 'lifecycle.json');
    const admissions: CalendarAdmission[] = [];
    const signals: CalendarSignal[] = [];
    const lifecycle = new GoogleCalendarLifecycle({
      file,
      sink: {
        // retain the provider snapshot before correlation begins
        admit: async admission => { admissions.push(admission); return true; },
        signal: async signal => { signals.push(signal); }
      },
      labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' })
    });
    await lifecycle.admit({ id: 'activity-1', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z' });
    await lifecycle.beforeSend({ id: 'activity-1', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', prompt: 'secret prompt', baseline: { rollout: '/private/rollout.jsonl', ordinal: 7 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', processId: 42, sentAt: '2026-10-23T17:00:01.000Z' });
    const inspect = vi.fn(async () => ({ state: 'finished' as const, source: 'codex-rollout' as const, parserVersion: 1 as const, receiptOrdinal: 8, startOrdinal: 9, terminalOrdinal: 10, turnId: 'turn-1', startedAt: '2026-10-23T17:00:02.000Z', finishedAt: '2026-10-23T17:00:03.000Z' }));
    await lifecycle.observe('activity-1', { version: 1, compatible: () => true, inspect });

    expect(admissions).toHaveLength(1);
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started', 'finished']);
    expect(await stat(file).then(value => value.mode & 0o777)).toBe(0o600);
    const stored = await readFile(file, 'utf8');
    expect(stored).not.toContain('secret prompt');
    expect(JSON.parse(stored).records).toEqual([]);
    expect(inspect).toHaveBeenCalledOnce();
  });

  // accept exact native evidence when Codex records start before prompt receipt
  it('emits one exact short-turn interval for start-before-receipt evidence', async () => {
    const directory = await tempDir('rac-calendar-reversed-short-');
    const file = join(directory, 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const lifecycle = new GoogleCalendarLifecycle({
      file,
      sink: {
        // admit the synthetic activity
        admit: async () => true,
        // record each acknowledged boundary
        signal: async signal => { signals.push(signal); }
      },
      // return stable public labels
      labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' })
    });
    const admission = { id: 'reversed-short', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z' };
    await lifecycle.admit(admission);
    await lifecycle.beforeSend({ ...admission, prompt: 'short turn', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z' });
    // expose a fully correlated reversed-order turn
    const inspect = vi.fn(async () => ({ state: 'finished' as const, source: 'codex-rollout' as const, parserVersion: 1 as const, receiptOrdinal: 3, startOrdinal: 2, terminalOrdinal: 4, turnId: 'reversed-turn', startedAt: '2026-10-23T17:00:02.000Z', finishedAt: '2026-10-23T17:00:03.000Z' }));
    await lifecycle.observe(admission.id, { version: 1, compatible: () => true, inspect });

    expect(signals).toEqual([
      { id: admission.id, type: 'sent', at: '2026-10-23T17:00:01.000Z' },
      { id: admission.id, type: 'started', at: '2026-10-23T17:00:02.000Z', labels: { worktree: 'Cora', project: 'RAC', agent: 'Codex' } },
      { id: admission.id, type: 'finished', at: '2026-10-23T17:00:03.000Z' }
    ]);
    expect(inspect).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(file, 'utf8')).records).toEqual([]);
  });

  // reject non-strict native checkpoints regardless of event order
  it.each([
    { receiptOrdinal: 2, startOrdinal: 2, terminalOrdinal: 3 },
    { receiptOrdinal: 3, startOrdinal: 2, terminalOrdinal: 3 },
    { receiptOrdinal: 2, startOrdinal: 3, terminalOrdinal: 3 }
  ])('rejects overlapping native checkpoint ordinals %#', async evidence => {
    const directory = await tempDir('rac-calendar-overlapping-');
    const signals: CalendarSignal[] = [];
    const lifecycle = new GoogleCalendarLifecycle({
      file: join(directory, 'lifecycle.json'),
      sink: {
        // admit the synthetic activity
        admit: async () => true,
        // record terminal rejection
        signal: async signal => { signals.push(signal); }
      },
      // return stable public labels
      labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' })
    });
    const admission = { id: 'overlapping-checkpoints', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z' };
    await lifecycle.admit(admission);
    await lifecycle.beforeSend({ ...admission, prompt: 'invalid turn', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z' });
    // return the selected overlapping checkpoint combination
    const inspect = async () => ({ state: 'finished' as const, source: 'codex-rollout' as const, parserVersion: 1 as const, ...evidence, turnId: 'overlapping-turn', startedAt: '2026-10-23T17:00:02.000Z', finishedAt: '2026-10-23T17:00:03.000Z' });
    await lifecycle.observe(admission.id, { version: 1, compatible: () => true, inspect });

    expect(signals).toEqual([{ id: admission.id, type: 'invalid', reason: 'missing_lifecycle_evidence' }]);
    await expect(lifecycle.pending()).resolves.toEqual([]);
  });

  it('reports unsupported evidence without blocking admission', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const signals: CalendarSignal[] = [];
    const lifecycle = new GoogleCalendarLifecycle({
      file: join(directory, 'lifecycle.json'),
      sink: { admit: async () => true, signal: async signal => { signals.push(signal); } },
      labels: async () => ({ worktree: 'Scratch', project: 'Scratch', agent: 'Claude' })
    });
    await lifecycle.admit({ id: 'activity-2', agentId: 'agent-2', kind: 'claude', submittedAt: '2026-10-23T17:00:00.000Z' });
    await lifecycle.beforeSend({ id: 'activity-2', agentId: 'agent-2', kind: 'claude', submittedAt: '2026-10-23T17:00:00.000Z', prompt: 'do it', socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%2', sentAt: '2026-10-23T17:00:01.000Z' });
    expect(signals).toEqual([{ id: 'activity-2', type: 'invalid', reason: 'unsupported_lifecycle_contract' }]);
  });

  it('retries a rejected durable signal after a fresh collector restart', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const file = join(directory, 'lifecycle.json');
    let rejectStart = true;
    const signals: CalendarSignal[] = [];
    const sink = {
      admit: async () => true,
      signal: async (signal: CalendarSignal) => {
        signals.push(signal);
        if (signal.type === 'started' && rejectStart) { rejectStart = false; throw new Error('disk unavailable'); }
      }
    };
    const options = { file, sink, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' }) };
    const first = new GoogleCalendarLifecycle(options);
    await first.admit({ id: 'activity-retry', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z' });
    await first.beforeSend({ id: 'activity-retry', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', prompt: 'retry me', baseline: { rollout: '/private/rollout.jsonl', ordinal: 7 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z' });
    const inspect = vi.fn(async () => ({ state: 'finished' as const, source: 'codex-rollout' as const, parserVersion: 1 as const, receiptOrdinal: 8, startOrdinal: 9, terminalOrdinal: 10, turnId: 'turn-retry', startedAt: '2026-10-23T17:00:02.000Z', finishedAt: '2026-10-23T17:00:03.000Z' }));
    await first.observe('activity-retry', { version: 1, compatible: () => true, inspect });
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started']);

    const restarted = new GoogleCalendarLifecycle(options);
    await expect(restarted.pending()).resolves.toEqual([{ id: 'activity-retry', agentId: 'agent-1', kind: 'codex' }]);
    await restarted.observe('activity-retry', { version: 1, compatible: () => true, inspect });
    expect(inspect).toHaveBeenCalledOnce();
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started', 'started', 'finished']);
    await expect(restarted.pending()).resolves.toEqual([]);
  });

  it('does not mark terminal until the durable finished signal is acknowledged', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const file = join(directory, 'lifecycle.json');
    let rejectFinish = true;
    const signals: CalendarSignal[] = [];
    const sink = { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); if (signal.type === 'finished' && rejectFinish) { rejectFinish = false; throw new Error('disk unavailable'); } } };
    const options = { file, sink, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' }) };
    const first = new GoogleCalendarLifecycle(options);
    await first.admit({ id: 'activity-terminal-retry', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z' });
    await first.beforeSend({ id: 'activity-terminal-retry', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', prompt: 'finish me', baseline: { rollout: '/private/rollout.jsonl', ordinal: 7 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z' });
    const inspect = async () => ({ state: 'finished' as const, source: 'codex-rollout' as const, parserVersion: 1 as const, receiptOrdinal: 8, startOrdinal: 9, terminalOrdinal: 10, turnId: 'turn-finish', startedAt: '2026-10-23T17:00:02.000Z', finishedAt: '2026-10-23T17:00:03.000Z' });
    await first.observe('activity-terminal-retry', { version: 1, compatible: () => true, inspect });
    await expect(first.pending()).resolves.toEqual([{ id: 'activity-terminal-retry', agentId: 'agent-1', kind: 'codex' }]);

    const restarted = new GoogleCalendarLifecycle(options);
    await restarted.observe('activity-terminal-retry', { version: 1, compatible: () => true, inspect });
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started', 'finished', 'finished']);
    await expect(restarted.pending()).resolves.toEqual([]);
  });

  it('retries rejected invalid evidence without terminalizing the correlation', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const file = join(directory, 'lifecycle.json');
    let rejectInvalid = true;
    const signals: CalendarSignal[] = [];
    const sink = { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); if (signal.type === 'invalid' && rejectInvalid) { rejectInvalid = false; throw new Error('disk unavailable'); } } };
    const options = { file, sink, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' }) };
    const first = new GoogleCalendarLifecycle(options);
    await first.admit({ id: 'invalid-retry', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z' });
    await first.beforeSend({ id: 'invalid-retry', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', prompt: 'invalid', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z' });
    const unsupported = { version: 1 as const, compatible: () => false, inspect: async () => ({ state: 'pending' as const, source: 'codex-rollout' as const, parserVersion: 1 as const }) };
    await first.observe('invalid-retry', unsupported);
    await expect(first.pending()).resolves.toEqual([{ id: 'invalid-retry', agentId: 'agent-1', kind: 'codex' }]);

    const restarted = new GoogleCalendarLifecycle(options);
    await restarted.observe('invalid-retry', unsupported);
    expect(signals).toEqual([
      { id: 'invalid-retry', type: 'invalid', reason: 'unsupported_lifecycle_contract' },
      { id: 'invalid-retry', type: 'invalid', reason: 'unsupported_lifecycle_contract' }
    ]);
    await expect(restarted.pending()).resolves.toEqual([]);
  });

  // restore reversed native checkpoints before scanning a long turn terminal
  it('rehydrates exact receipt and start checkpoint for a long turn terminal scan', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const file = join(directory, 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const options = { file, sink: { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); } }, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' }) };
    const first = new GoogleCalendarLifecycle(options);
    await first.admit({ id: 'long-activity', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z' });
    await first.beforeSend({ id: 'long-activity', agentId: 'agent-1', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', prompt: 'long turn', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z' });
    await first.observe('long-activity', { version: 1, compatible: () => true, inspect: async () => ({ state: 'pending', source: 'codex-rollout', parserVersion: 1, receiptOrdinal: 3, startOrdinal: 2, turnId: 'long-turn', startedAt: '2026-10-23T17:00:02.000Z' }) });

    const terminalInspect = vi.fn(async () => ({ state: 'finished' as const, source: 'codex-rollout' as const, parserVersion: 1 as const, receiptOrdinal: 3, startOrdinal: 2, terminalOrdinal: 500, turnId: 'long-turn', startedAt: '2026-10-23T17:00:02.000Z', finishedAt: '2026-10-23T17:30:00.000Z' }));
    const restarted = new GoogleCalendarLifecycle(options);
    await restarted.observe('long-activity', { version: 1, compatible: () => true, inspect: terminalInspect });

    expect(terminalInspect.mock.calls[0]?.[2]).toEqual({ receiptOrdinal: 3, startOrdinal: 2, turnId: 'long-turn', startedAt: '2026-10-23T17:00:02.000Z' });
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started', 'finished']);
  });

  it.each([['codex', 'omx'], ['omx', 'codex']])('keeps one activity across queued %s to %s handover and refreshes start labels', async (fromKind, toKind) => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const signals: CalendarSignal[] = [];
    const lifecycle = new GoogleCalendarLifecycle({
      file: join(directory, 'lifecycle.json'),
      sink: { admit: async () => true, signal: async signal => { signals.push(signal); } },
      labels: async agentId => agentId === 'old-agent' ? { worktree: 'Old', project: 'RAC', agent: fromKind.toUpperCase() } : { worktree: 'New', project: 'RAC', agent: toKind.toUpperCase() }
    });
    await lifecycle.admit({ id: 'handover-activity', agentId: 'old-agent', kind: fromKind, submittedAt: '2026-10-23T17:00:00.000Z' });
    await lifecycle.handOver('old-agent', 'new-agent');
    await lifecycle.beforeSend({ id: 'handover-activity', agentId: 'new-agent', kind: toKind, submittedAt: '2026-10-23T17:00:00.000Z', prompt: 'handover', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z' });
    const inspect = async () => ({ state: 'finished' as const, source: 'codex-rollout' as const, parserVersion: 1 as const, receiptOrdinal: 2, startOrdinal: 3, terminalOrdinal: 4, turnId: 'turn-handover', startedAt: '2026-10-23T17:00:02.000Z', finishedAt: '2026-10-23T17:00:03.000Z' });
    await lifecycle.observe('handover-activity', { version: 1, compatible: () => true, inspect });
    expect(signals.find(signal => signal.type === 'started')?.labels).toEqual({ worktree: 'New', project: 'RAC', agent: toKind === 'codex' ? 'Codex' : 'OMX' });
    expect(signals.filter(signal => signal.type === 'finished')).toHaveLength(1);
  });

  it('fails closed when a Claude terminal clears its arm but cannot publish terminal journal evidence', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const file = join(directory, 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    let now = new Date();
    const lifecycle = new GoogleCalendarLifecycle({ file, now: () => now, claudeCompatibility, sink: { admit: async () => true, signal: async signal => { signals.push(signal); } }, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Claude' }) });
    await lifecycle.admit({ id: 'claude-journal-failure', agentId: 'agent-1', kind: 'claude', submittedAt: new Date().toISOString() });
    const intent = await lifecycle.beforeSend({ id: 'claude-journal-failure', agentId: 'agent-1', kind: 'claude', submittedAt: new Date().toISOString(), prompt: 'managed', socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%7', processId: process.pid, sentAt: new Date().toISOString() });
    const armed = JSON.parse(Buffer.from(intent.arm!, 'base64url').toString('utf8'));
    const journal = Buffer.from(JSON.stringify({ ...armed, state: 'active', startedAt: new Date().toISOString() })).toString('base64url');
    const tmux = join(directory, 'tmux');
    await writeFile(tmux, `#!/bin/sh\ncase "$*" in *'@rac_calendar_journal'*) printf '%s\\n' '${journal}' ;; *'@rac_calendar_arm'*) exit 1 ;; esac\n`, { mode: 0o755 });
    const previous = process.env.RAC_TMUX_BIN;
    process.env.RAC_TMUX_BIN = tmux;
    try {
      await lifecycle.observe('claude-journal-failure', undefined);
      expect(signals).toEqual([]);
      now = new Date(now.getTime() + 10 * 60_000);
      await lifecycle.observe('claude-journal-failure', undefined);
    } finally { if (previous === undefined) delete process.env.RAC_TMUX_BIN; else process.env.RAC_TMUX_BIN = previous; }
    expect(signals.at(-1)).toEqual({ id: 'claude-journal-failure', type: 'invalid', reason: 'missing_lifecycle_evidence' });
  });

  // malformed pane bytes must age out exactly like a stale journal
  it.each([
    { name: 'stale', payload: undefined },
    { name: 'null', payload: 'null' },
    { name: 'array', payload: '[]' },
    { name: 'malformed', payload: '{' }
  ])('bounds a $name Claude journal after the exact armed window expires', async ({ payload }) => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const signals: CalendarSignal[] = [];
    let now = new Date('2026-10-23T17:00:00.000Z');
    const lifecycle = new GoogleCalendarLifecycle({ file: join(directory, 'lifecycle.json'), now: () => now, claudeCompatibility, sink: { admit: async () => true, signal: async signal => { signals.push(signal); } }, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Claude' }) });
    await lifecycle.admit({ id: 'stale-journal', agentId: 'agent-1', kind: 'claude', submittedAt: now.toISOString() });
    const intent = await lifecycle.beforeSend({ id: 'stale-journal', agentId: 'agent-1', kind: 'claude', submittedAt: now.toISOString(), prompt: 'managed', socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%8', processId: process.pid, sentAt: now.toISOString() });
    const arm = intent.arm!;
    const stale = Buffer.from(payload ?? JSON.stringify({ activityId: 'old-activity', nonce: 'old-nonce', processGeneration: 'old-generation', state: 'active', startedAt: now.toISOString() })).toString('base64url');
    const tmux = join(directory, 'tmux-stale');
    await writeFile(tmux, `#!/bin/sh\ncase "$*" in *'@rac_calendar_journal'*) printf '%s\\n' '${stale}' ;; *'@rac_calendar_arm'*) printf '%s\\n' '${arm}' ;; esac\n`, { mode: 0o755 });
    const previous = process.env.RAC_TMUX_BIN;
    process.env.RAC_TMUX_BIN = tmux;
    try {
      await lifecycle.observe('stale-journal', undefined);
      now = new Date(now.getTime() + 31_000);
      await lifecycle.observe('stale-journal', undefined);
      expect(signals).toEqual([]);
      now = new Date(now.getTime() + 10 * 60_000);
      await lifecycle.observe('stale-journal', undefined);
    } finally { if (previous === undefined) delete process.env.RAC_TMUX_BIN; else process.env.RAC_TMUX_BIN = previous; }
    expect(signals).toEqual([{ id: 'stale-journal', type: 'invalid', reason: 'missing_lifecycle_evidence' }]);
  });

  it('bounds an absent old Codex owner before reporting missing evidence', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const signals: CalendarSignal[] = [];
    let now = new Date('2026-10-23T17:00:00.000Z');
    const lifecycle = new GoogleCalendarLifecycle({ file: join(directory, 'lifecycle.json'), now: () => now, sink: { admit: async () => true, signal: async signal => { signals.push(signal); } }, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' }) });
    await lifecycle.admit({ id: 'absent-codex', agentId: 'old-agent', kind: 'codex', submittedAt: now.toISOString() });
    await lifecycle.beforeSend({ id: 'absent-codex', agentId: 'old-agent', kind: 'codex', submittedAt: now.toISOString(), prompt: 'old turn', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: now.toISOString() });
    await lifecycle.missing('absent-codex');
    expect(signals).toEqual([]);
    now = new Date(now.getTime() + 10 * 60_000);
    await lifecycle.missing('absent-codex');
    expect(signals).toEqual([{ id: 'absent-codex', type: 'invalid', reason: 'missing_lifecycle_evidence' }]);
    await expect(lifecycle.pending()).resolves.toEqual([]);
  });

  // retain exact native evidence until the provider acknowledges its start
  it('retries durable start acknowledgement without losing native evidence', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const processGeneration = await currentProcess();
    const signals: CalendarSignal[] = [];
    let rejectStart = true;
    const lifecycle = new GoogleCalendarLifecycle({
      file: join(directory, 'lifecycle.json'),
      sink: { admit: async () => true, signal: async signal => { signals.push(signal); if (signal.type === 'started' && rejectStart) throw new Error('start unavailable'); } },
      labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' })
    });
    await lifecycle.admit({ id: 'deferred-question', agentId: 'agent-1', kind: 'codex', submittedAt: new Date().toISOString() });
    await lifecycle.beforeSend({ id: 'deferred-question', agentId: 'agent-1', kind: 'codex', submittedAt: new Date().toISOString(), prompt: 'ask later', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', processId: processGeneration.pid, sentAt: new Date().toISOString() });
    const capability = { version: 1 as const, compatible: () => true, inspect: async () => ({ state: 'pending' as const, source: 'codex-rollout' as const, parserVersion: 1 as const, receiptOrdinal: 2, startOrdinal: 3, turnId: 'deferred-turn', startedAt: new Date().toISOString() }) };
    await lifecycle.observe('deferred-question', capability);
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started']);
    rejectStart = false;
    await lifecycle.observe('deferred-question', capability);
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started', 'started']);
  });

  it('compensates provider admission and pre-key store failures without blocking', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const admissionFile = join(directory, 'admission-store');
    const signals: CalendarSignal[] = [];
    const admission = new GoogleCalendarLifecycle({
      file: admissionFile,
      sink: { admit: async () => { await mkdir(admissionFile); return true; }, signal: async signal => { signals.push(signal); } },
      labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' })
    });
    await expect(admission.admit({ id: 'admit-failure', agentId: 'agent-1', kind: 'codex', submittedAt: new Date().toISOString() })).resolves.toBeUndefined();
    expect(signals).toContainEqual({ id: 'admit-failure', type: 'invalid', reason: 'capture_store_unavailable' });

    const malformed = join(directory, 'malformed.json');
    await writeFile(malformed, '{', { mode: 0o600 });
    const preKey = new GoogleCalendarLifecycle({ file: malformed, sink: { admit: async () => true, signal: async signal => { signals.push(signal); } }, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' }) });
    await preKey.beforeSend({ id: 'pre-key-failure', agentId: 'agent-1', kind: 'codex', submittedAt: new Date().toISOString(), prompt: 'continue', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: new Date().toISOString() });
    expect(signals).toContainEqual({ id: 'pre-key-failure', type: 'invalid', reason: 'capture_store_unavailable' });

    const persistFile = join(directory, 'persist-failure.json');
    const persistFailure = new GoogleCalendarLifecycle({ file: persistFile, sink: { admit: async () => true, signal: async signal => { signals.push(signal); } }, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' }) });
    await persistFailure.admit({ id: 'pre-key-persist-failure', agentId: 'agent-1', kind: 'codex', submittedAt: new Date().toISOString() });
    await persistFailure.pending();
    await rm(persistFile);
    await mkdir(persistFile);
    await persistFailure.beforeSend({ id: 'pre-key-persist-failure', agentId: 'agent-1', kind: 'codex', submittedAt: new Date().toISOString(), prompt: 'continue', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', sentAt: new Date().toISOString() });
    expect(signals).toContainEqual({ id: 'pre-key-persist-failure', type: 'invalid', reason: 'capture_store_unavailable' });
  });

  // reject unsafe documents before allocating their bytes or admitting provider work
  it.each(['oversized', 'public'])('declines %s lifecycle storage before provider admission', async kind => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const file = join(directory, 'lifecycle.json');
    await writeFile(file, JSON.stringify({ version: 1, records: [] }), { mode: 0o600 });
    // make public permissions explicit regardless of the host umask
    if (kind === 'public') await chmod(file, 0o644);
    // use a sparse file to exercise the stat bound without a large allocation
    if (kind === 'oversized') await truncate(file, 33 * 1024 * 1024);
    const admit = vi.fn(async () => true);
    const lifecycle = new GoogleCalendarLifecycle({ file, sink: { admit, signal: async () => undefined }, labels: async () => ({ worktree: 'Cora', agent: 'Codex' }) });
    await expect(lifecycle.admit({ id: 'unsafe-store', agentId: 'agent-1', kind: 'codex', submittedAt: new Date().toISOString() })).resolves.toBeUndefined();
    expect(admit).not.toHaveBeenCalled();
    expect(await lifecycle.pending()).toEqual([]);
  });

  it('clears Codex absence aging when exact live inspection resumes', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const processGeneration = await currentProcess();
    const signals: CalendarSignal[] = [];
    let now = new Date('2026-10-23T17:00:00.000Z');
    const lifecycle = new GoogleCalendarLifecycle({ file: join(directory, 'lifecycle.json'), now: () => now, sink: { admit: async () => true, signal: async signal => { signals.push(signal); } }, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' }) });
    await lifecycle.admit({ id: 'resumed-codex', agentId: 'agent-1', kind: 'codex', submittedAt: now.toISOString() });
    await lifecycle.beforeSend({ id: 'resumed-codex', agentId: 'agent-1', kind: 'codex', submittedAt: now.toISOString(), prompt: 'resume', baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, socketFingerprint: 'socket', socketPath: '/tmp/socket', paneId: '%1', processId: processGeneration.pid, sentAt: now.toISOString() });
    await lifecycle.missing('resumed-codex');
    const capability = { version: 1 as const, compatible: () => true, inspect: async () => ({ state: 'pending' as const, source: 'codex-rollout' as const, parserVersion: 1 as const }) };
    await lifecycle.observe('resumed-codex', capability);
    now = new Date(now.getTime() + 10 * 60_000);
    await lifecycle.missing('resumed-codex');
    expect(signals).toEqual([]);
    now = new Date(now.getTime() + 10 * 60_000);
    await lifecycle.missing('resumed-codex');
    expect(signals).toEqual([{ id: 'resumed-codex', type: 'invalid', reason: 'missing_lifecycle_evidence' }]);
  });

  it('recovers an exact Claude terminal from the durable spool after pane loss', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const file = join(directory, 'lifecycle.json');
    const spool = join(directory, 'claude.jsonl');
    const signals: CalendarSignal[] = [];
    const lifecycle = new GoogleCalendarLifecycle({ file, claudeSpoolFile: spool, claudeCompatibility, sink: { admit: async () => true, signal: async signal => { signals.push(signal); } }, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Claude' }) });
    await lifecycle.admit({ id: 'spooled-terminal', agentId: 'agent-1', kind: 'claude', submittedAt: new Date().toISOString() });
    const intent = await lifecycle.beforeSend({ id: 'spooled-terminal', agentId: 'agent-1', kind: 'claude', submittedAt: new Date().toISOString(), prompt: 'managed', socketFingerprint: 'socket', socketPath: '/missing/socket', paneId: '%7', processId: process.pid, sentAt: new Date().toISOString() });
    const arm = JSON.parse(Buffer.from(intent.arm!, 'base64url').toString('utf8'));
    await writeFile(spool, `${JSON.stringify({ ...arm, state: 'terminal', startedAt: '2026-10-23T17:00:01.000Z', firstQuestionAt: '2026-10-23T17:00:01.500Z', finishedAt: '2026-10-23T17:00:02.000Z', recordedAt: '2026-10-23T17:00:02.000Z' })}\n`, { mode: 0o600 });
    await lifecycle.observe('spooled-terminal', undefined);
    expect(signals.map(signal => signal.type)).toEqual(['sent', 'started', 'question', 'finished']);
    await expect(lifecycle.pending()).resolves.toEqual([]);
    expect(await readFile(spool, 'utf8')).toBe('');
  });

  // avoid creating lifecycle storage for provider-suppressed admissions
  it('keeps suppressed admissions out of lifecycle storage', async () => {
    const directory = await tempDir('rac-calendar-lifecycle-');
    const file = join(directory, 'lifecycle.json');
    const lifecycle = new GoogleCalendarLifecycle({ file, sink: { admit: async () => false, signal: async () => undefined }, labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' }) });
    await lifecycle.admit({ id: 'suppressed', agentId: 'agent-1', kind: 'codex', submittedAt: new Date().toISOString() });
    await expect(lifecycle.pending()).resolves.toEqual([]);
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // preserve first-question aggregation across sequential dialogs and collector restart
  it.each(['codex', 'omx'] as const)('captures one exact %s native lifecycle across sequential questions', async kind => {
    const directory = await tempDir(`rac-calendar-${kind}-structured-`);
    const file = join(directory, 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const options = {
      file,
      sink: { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); } },
      labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: kind.toUpperCase() })
    };
    const lifecycle = new GoogleCalendarLifecycle(options);
    const identity = {
      activityId: `${kind}-activity`, agentId: `${kind}-agent`, kind, processProofId: 'proof_0123456789abcdef01234567',
      holderPid: 42, holderStartTime: '123456', processGeneration: 7, conversationId: `${kind}-thread`, turnId: `${kind}-turn`
    };
    await lifecycle.admit({ id: identity.activityId, agentId: identity.agentId, kind, submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    const started = { ...identity, type: 'started' as const, at: '2026-10-23T17:00:01.000Z' };
    const opened = { ...identity, type: 'question-opened' as const, requestId: 17, itemId: `${kind}-item`, at: '2026-10-23T17:00:02.000Z' };
    await lifecycle.observeStructured(started);
    await lifecycle.observeStructured(started);
    await lifecycle.observeStructured(opened);
    await lifecycle.observeStructured(opened);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    expect(stored).toMatchObject({ version: 2, records: [{ transport: 'structured', id: identity.activityId, agentId: identity.agentId, kind, processProofId: identity.processProofId, holderPid: identity.holderPid, holderStartTime: identity.holderStartTime, processGeneration: identity.processGeneration, conversationId: identity.conversationId, turnId: identity.turnId, requestId: 17, itemId: `${kind}-item` }] });
    expect(JSON.stringify(stored)).not.toMatch(/prompt|answer|socket|pane|path|credential|account/iu);

    const restarted = new GoogleCalendarLifecycle(options);
    const resolved = { ...identity, type: 'question-resolved' as const, requestId: 17, itemId: `${kind}-item`, at: '2026-10-23T17:00:03.000Z' };
    const settled = { ...identity, type: 'settled' as const, outcome: 'done' as const, at: '2026-10-23T17:00:04.000Z' };
    await restarted.observeStructured(started);
    await restarted.observeStructured(resolved);
    await restarted.observeStructured(resolved);
    const laterOpened = { ...opened, requestId: 18, itemId: `${kind}-later-item`, at: '2026-10-23T17:00:03.250Z' };
    const laterResolved = { ...laterOpened, type: 'question-resolved' as const, at: '2026-10-23T17:00:03.500Z' };
    await restarted.observeStructured(laterOpened);
    await restarted.observeStructured(laterOpened);
    await restarted.observeStructured(laterResolved);
    await restarted.observeStructured(laterResolved);
    await restarted.observeStructured(settled);
    await restarted.observeStructured(settled);
    expect(signals).toEqual([
      { id: identity.activityId, type: 'sent', at: started.at },
      { id: identity.activityId, type: 'started', at: started.at, labels: { worktree: 'Cora', project: 'RAC', agent: kind === 'codex' ? 'Codex' : 'OMX' } },
      { id: identity.activityId, type: 'question', at: opened.at },
      { id: identity.activityId, type: 'finished', at: settled.at }
    ]);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 2, records: [] });
  });

  // later-question aggregation never relaxes unresolved-question or turn identity checks
  it.each(['unopened-resolution', 'overlapping-question', 'foreign-resolution', 'changed-turn'] as const)('rejects %s while aggregating native questions', async invalid => {
    const file = join(await tempDir('rac-calendar-question-invalid-'), 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const lifecycle = new GoogleCalendarLifecycle({
      file,
      sink: { admit: async () => true, signal: async signal => { signals.push(signal); } },
      labels: async () => ({ worktree: 'Cora', agent: 'Codex' })
    });
    const identity = { activityId: 'activity', agentId: 'agent', kind: 'codex' as const,
      processProofId: 'proof_0123456789abcdef01234567', holderPid: 42, holderStartTime: '123456',
      processGeneration: 7, conversationId: 'thread', turnId: 'turn' };
    const opened = { ...identity, type: 'question-opened' as const, requestId: 17, itemId: 'item', at: '2026-10-23T17:00:02.000Z' };
    const resolved = { ...opened, type: 'question-resolved' as const, at: '2026-10-23T17:00:03.000Z' };
    await lifecycle.admit({ id: identity.activityId, agentId: identity.agentId, kind: identity.kind,
      submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    await lifecycle.observeStructured({ ...identity, type: 'started', at: '2026-10-23T17:00:01.000Z' });
    // an unopened resolution must not create a question phase
    if (invalid === 'unopened-resolution') await lifecycle.observeStructured(resolved);
    else {
      await lifecycle.observeStructured(opened);
      // the original question must resolve before any distinct question can open
      if (invalid === 'overlapping-question') await lifecycle.observeStructured({ ...opened, requestId: 18, itemId: 'foreign' });
      // a foreign resolution cannot complete the unresolved first question
      else if (invalid === 'foreign-resolution') await lifecycle.observeStructured({ ...resolved, requestId: 18, itemId: 'foreign' });
      else {
        await lifecycle.observeStructured(resolved);
        await lifecycle.observeStructured({ ...resolved, turnId: 'foreign-turn', requestId: 18, itemId: 'later' });
      }
    }
    // invalid evidence emits only rejection rather than a synthetic completion
    expect(signals.filter(signal => signal.type === 'invalid')).toEqual([
      { id: identity.activityId, type: 'invalid', reason: 'missing_lifecycle_evidence' }
    ]);
    expect(signals.some(signal => signal.type === 'finished')).toBe(false);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 2, records: [] });
  });

  // reject missing or changed native authority without inventing a start or completion
  it('invalidates reordered and identity-changing structured events', async () => {
    const file = join(await tempDir('rac-calendar-structured-invalid-'), 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const lifecycle = new GoogleCalendarLifecycle({
      file,
      sink: { admit: async () => true, signal: async signal => { signals.push(signal); } },
      labels: async () => ({ worktree: 'Cora', project: 'RAC', agent: 'Codex' })
    });
    const base = { agentId: 'agent', kind: 'codex' as const, processProofId: 'proof_0123456789abcdef01234567', holderPid: 42, holderStartTime: '123456', processGeneration: 7, conversationId: 'thread', turnId: 'turn' };
    await lifecycle.admit({ id: 'terminal-first', agentId: base.agentId, kind: base.kind, submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    await lifecycle.observeStructured({ ...base, activityId: 'terminal-first', type: 'settled', outcome: 'failed', at: '2026-10-23T17:00:01.000Z' });
    await lifecycle.admit({ id: 'changed-turn', agentId: base.agentId, kind: base.kind, submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    await lifecycle.observeStructured({ ...base, activityId: 'changed-turn', type: 'started', at: '2026-10-23T17:00:01.000Z' });
    await lifecycle.observeStructured({ ...base, activityId: 'changed-turn', turnId: 'replacement', type: 'settled', outcome: 'done', at: '2026-10-23T17:00:02.000Z' });
    expect(signals).toEqual([
      { id: 'terminal-first', type: 'invalid', reason: 'missing_lifecycle_evidence' },
      { id: 'changed-turn', type: 'sent', at: '2026-10-23T17:00:01.000Z' },
      { id: 'changed-turn', type: 'started', at: '2026-10-23T17:00:01.000Z', labels: { worktree: 'Cora', project: 'RAC', agent: 'Codex' } },
      { id: 'changed-turn', type: 'invalid', reason: 'missing_lifecycle_evidence' }
    ]);
  });

  // fail only the unresolved native activity when delivery loses its exact holder correlation
  it('invalidates an unresolved structured latch without synthesizing lifecycle phases', async () => {
    const file = join(await tempDir('rac-calendar-structured-missing-'), 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const lifecycle = new GoogleCalendarLifecycle({ file, sink: { admit: async () => true, signal: async signal => { signals.push(signal); } }, labels: async () => ({ worktree: 'Cora', agent: 'Codex' }) });
    await lifecycle.admit({ id: 'unresolved', agentId: 'agent', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    await lifecycle.invalid('unresolved', 'missing_lifecycle_evidence');
    expect(signals).toEqual([{ id: 'unresolved', type: 'invalid', reason: 'missing_lifecycle_evidence' }]);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 2, records: [] });
  });

  // retain one structured activity when an undispatched queue changes native kind and owner
  it.each([false, true])('hands an undispatched structured capture from Codex to OMX (guarded %s)', async guarded => {
    const file = join(await tempDir('rac-calendar-structured-handover-'), 'lifecycle.json');
    const signals: CalendarSignal[] = [];
    const confirmFinished = vi.fn(async (_event: { id: string; at: string }) => true);
    const lifecycle = new GoogleCalendarLifecycle({
      file,
      sink: { admit: async () => true, signal: async signal => { signals.push(signal); }, confirmFinished },
      labels: async agentId => ({ worktree: agentId === 'new-agent' ? 'New' : 'Old', project: 'RAC', agent: 'native' })
    });
    await lifecycle.admit({ id: 'handover', agentId: 'old-agent', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', transport: 'structured' });
    await lifecycle.handOver('old-agent', 'new-agent');
    const identity = { activityId: 'handover', agentId: 'new-agent', kind: 'omx' as const, processProofId: 'proof_0123456789abcdef01234567', holderPid: 42, holderStartTime: '123456', processGeneration: 7, conversationId: 'thread', turnId: 'turn' };
    const start: StructuredCalendarStartEvent = { ...identity, type: 'started', at: '2026-10-23T17:00:01.000Z' };
    const terminal: StructuredCalendarTerminalEvent = { ...identity, type: 'settled', outcome: 'done', at: '2026-10-23T17:00:02.000Z' };
    // the same pre-dispatch handover rule holds for guarded replay
    if (guarded) {
      await expect(lifecycle.confirmStructuredStart(start)).resolves.toBe(true);
      await expect(lifecycle.confirmStructuredStart({ ...start, kind: 'codex' })).resolves.toBe(false);
      await expect(lifecycle.confirmStructuredTerminal(terminal)).resolves.toBe(true);
      await lifecycle.releaseStructuredTerminal(terminal);
      expect(confirmFinished).toHaveBeenCalledExactlyOnceWith({ id: terminal.activityId, at: terminal.at });
      expect(JSON.parse(await readFile(file, 'utf8')).records).toEqual([]);
    } else {
      await lifecycle.observeStructured(start);
      await lifecycle.observeStructured(terminal);
    }
    expect(signals).toEqual([
      { id: 'handover', type: 'sent', at: '2026-10-23T17:00:01.000Z' },
      { id: 'handover', type: 'started', at: '2026-10-23T17:00:01.000Z', labels: { worktree: 'New', project: 'RAC', agent: 'OMX' } },
      ...(guarded ? [] : [{ id: 'handover', type: 'finished', at: '2026-10-23T17:00:02.000Z' }])
    ]);
  });

  // migrate strict legacy records only through the atomic v2 writer
  it('migrates golden v1 pending and terminal rows without phase or idempotency loss', async () => {
    const directory = await tempDir('rac-calendar-v1-golden-');
    const file = join(directory, 'lifecycle.json');
    const common = { kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', labels: { worktree: 'Cora', agent: 'Codex' }, admitted: true };
    const dispatched = {
      ...common, agentId: 'agent', promptFingerprint: 'a'.repeat(64), transportFingerprint: 'b'.repeat(64), processGeneration: 'c'.repeat(64),
      baseline: { rollout: '/private/rollout.jsonl', ordinal: 1 }, source: 'codex-rollout', parserVersion: 1, socketPath: '/tmp/socket', paneId: '%1', sentAt: '2026-10-23T17:00:01.000Z',
      receiptObserved: true, receiptSignalled: true, startSignalled: true, receiptOrdinal: 2, startOrdinal: 3, turnId: 'turn', startedAt: '2026-10-23T17:00:02.000Z'
    };
    const pending = { ...dispatched, id: 'pending' };
    const terminal = { ...dispatched, id: 'terminal', terminal: true, terminalOrdinal: 4, finishedAt: '2026-10-23T17:00:03.000Z' };
    const queued = { ...common, id: 'queued', agentId: 'old-agent' };
    await writeFile(file, `${JSON.stringify({ version: 1, records: [pending, terminal, queued] })}\n`, { mode: 0o600 });
    const signals: CalendarSignal[] = [];
    const options = { file, sink: { admit: async () => true, signal: async (signal: CalendarSignal) => { signals.push(signal); } }, labels: async () => common.labels };
    const lifecycle = new GoogleCalendarLifecycle(options);
    await expect(lifecycle.pending()).resolves.toEqual([{ id: 'pending', agentId: 'agent', kind: 'codex' }]);
    expect(JSON.parse(await readFile(file, 'utf8')).version).toBe(1);
    await lifecycle.handOver('old-agent', 'new-agent');
    const migrated = JSON.parse(await readFile(file, 'utf8'));
    expect(migrated).toEqual({ version: 2, records: [{ transport: 'tmux', ...pending }, { transport: 'tmux', ...terminal }, { transport: 'tmux', ...queued, agentId: 'new-agent' }] });

    const restarted = new GoogleCalendarLifecycle(options);
    await restarted.observe('pending', { version: 1, compatible: () => true, inspect: async () => ({ state: 'pending', source: 'codex-rollout', parserVersion: 1, receiptOrdinal: 2, startOrdinal: 3, turnId: 'turn', startedAt: '2026-10-23T17:00:02.000Z' }) });
    expect(signals).toEqual([]);
    await expect(restarted.pending()).resolves.toEqual([{ id: 'pending', agentId: 'agent', kind: 'codex' }]);
  });

  // retain the original v1 bytes when the first conversion write fails
  it('leaves v1 authoritative after an injected migration write failure', async () => {
    const directory = await tempDir('rac-calendar-v1-failure-');
    const file = join(directory, 'lifecycle.json');
    const original = `${JSON.stringify({ version: 1, records: [{ id: 'queued', agentId: 'old-agent', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', labels: { worktree: 'Cora', agent: 'Codex' }, admitted: true }] })}\n`;
    await writeFile(file, original, { mode: 0o600 });
    const lifecycle = new GoogleCalendarLifecycle({ file, sink: { admit: async () => true, signal: async () => undefined }, labels: async () => ({ worktree: 'Cora', agent: 'Codex' }) });
    await lifecycle.pending();
    await chmod(directory, 0o500);
    try { await lifecycle.handOver('old-agent', 'new-agent'); }
    finally { await chmod(directory, 0o700); }
    expect(await readFile(file, 'utf8')).toBe(original);
    await lifecycle.handOver('old-agent', 'new-agent');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 2, records: [{ transport: 'tmux', id: 'queued', agentId: 'new-agent', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', labels: { worktree: 'Cora', agent: 'Codex' }, admitted: true }] });
  });

  // reject malformed v2 discriminants before any provider or evidence work
  it.each([
    { version: 2, records: [{ transport: 'structured', id: 'hybrid', agentId: 'agent', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', labels: { worktree: 'Cora', agent: 'Codex' }, admitted: true, paneId: '%1' }] },
    { version: 2, records: [{ transport: 'structured', id: 'partial', agentId: 'agent', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', labels: { worktree: 'Cora', agent: 'Codex' }, admitted: true, sentAt: '2026-10-23T17:00:01.000Z', startedAt: '2026-10-23T17:00:01.000Z', receiptObserved: true, conversationId: 'thread', turnId: 'turn' }] },
    { version: 2, records: [{ transport: 'tmux', id: 'hybrid', agentId: 'agent', kind: 'codex', submittedAt: '2026-10-23T17:00:00.000Z', labels: { worktree: 'Cora', agent: 'Codex' }, admitted: true, processProofId: 'proof_0123456789abcdef01234567' }] },
    { version: 3, records: [] }
  ])('rejects malformed v2 lifecycle document %#', async document => {
    const file = join(await tempDir('rac-calendar-v2-invalid-'), 'lifecycle.json');
    await writeFile(file, JSON.stringify(document), { mode: 0o600 });
    const sink = { admit: vi.fn(async () => true), signal: vi.fn(async () => undefined) };
    const lifecycle = new GoogleCalendarLifecycle({ file, sink, labels: async () => ({ worktree: 'Cora', agent: 'Codex' }) });
    await expect(lifecycle.pending()).resolves.toEqual([]);
    expect(sink.admit).not.toHaveBeenCalled();
    expect(sink.signal).not.toHaveBeenCalled();
  });
});
