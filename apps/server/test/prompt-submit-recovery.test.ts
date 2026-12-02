import { setImmediate } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromptService } from '../src/prompts/service.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { adapterFor } from '../src/adapters/registry.js';
import type { AgentKind } from '../src/adapters/types.js';
import { stated } from './helpers/agent.js';
import { codexComposerWithAuxiliary, codexComposerWithFooter, codexGoalFooters, codexUsageLimitedGoalFooter } from './helpers/codex-composer.js';

const socket = { fingerprint: 'socket', path: '/tmp/sock', device: 1, inode: 1 };

// drive polling without delaying durable filesystem work
const settlePolling = async <T>(operation: Promise<T>): Promise<T> => {
  let settled = false;
  // observe both outcomes without swallowing errors
  void operation.then(() => { settled = true; }, () => { settled = true; });
  // yield between bounded timer batches
  while (!settled) {
    await setImmediate();
    await vi.runOnlyPendingTimersAsync();
  }
  return await operation;
};

// isolate queued delivery and note recovery
const fixture = async (kind: AgentKind = 'codex') => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const directory = await mkdtemp(join(tmpdir(), 'rac-submit-recovery-'));
  const queue = new QueuedPromptService(join(directory, 'queue.json'));
  const history = new PromptHistoryService(join(directory, 'history.json'));
  const agent = { ...stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: directory, title: 'Ready' }), kind };
  const scope = `agent:${agent.id}`;
  const notes: string[] = [];
  // preserve undelivered text before removing queue items
  const drain = async (_scope: string, prompt: { text: string }) => { notes.push(prompt.text); return true; };
  // remove only this test's durable files
  const cleanup = async () => rm(directory, { recursive: true, force: true });
  return { agent, queue, history, scope, notes, drain, cleanup };
};

// recover pasted drafts before moving failed queues into notes
describe('failed queue submission recovery', () => {
  afterEach(() => vi.useRealTimers());

  // slow captures must not consume the entire retry window before the first retry
  it.each(['normal prompt', '/clear'])('retries a swallowed Enter for %s even when captures are slow', async prompt => {
    const { agent, queue, history, scope, notes, drain, cleanup } = await fixture();
    const sent: string[][] = [];
    let composer = '';
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      pastePrompt: async () => { composer = prompt; return true; },
      // simulate an expensive scrollback capture after the first key
      capture: async () => {
        if (sent.length > 0) vi.setSystemTime(Date.now() + 1_500);
        return `› ${composer}`;
      },
      // only a second Enter accepts the original draft
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        if (sent.length === 2 && keys.join() === 'Enter') composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      expect(sent).toEqual([['Enter'], ['Enter']]);
      expect(composer).toBe('');
      await expect(queue.list(scope)).resolves.toEqual([]);
      expect(notes).toEqual([]);
    } finally { await cleanup(); }
  });

  // a standalone warning footer must not veto either submit or recovery
  it('submits and retries above a native warning without a workspace row', async () => {
    const { agent, queue, history, scope, notes, drain, cleanup } = await fixture();
    const prompt = 'check the standalone footer';
    let composer = prompt;
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      pastePrompt: async () => true,
      // reproduce codex with its workspace status line disabled
      capture: async () => `\x1b[1m›\x1b[0m ${composer}\n\n                   100% context left · ⚠ 2 warnings · \x1b[1mf2\x1b[0m to view`,
      // swallow the initial key without modifying the draft
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        // the second submit acknowledges the existing paste
        if (sent.length === 2) composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      expect(sent).toEqual([['Enter'], ['Enter']]);
      await expect(queue.list(scope)).resolves.toEqual([]);
      await expect(history.list(scope)).resolves.toMatchObject([{ text: prompt }]);
      expect(notes).toEqual([]);
    } finally { await cleanup(); }
  });

  // goal chrome must not veto either initial submission or a swallowed-key retry
  it.each([...codexGoalFooters, codexUsageLimitedGoalFooter, 'standalone'])('submits and retries drafts above the goal footer %s', async auxiliary => {
    const standalone = auxiliary === 'standalone';
    const { agent, queue, history, scope, notes, drain, cleanup } = await fixture(standalone ? 'omx' : 'codex');
    const prompt = standalone ? '/goal resume' : 'retry the goal draft';
    let composer = '';
    let pastes = 0;
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      // submit retries must reuse this paste
      pastePrompt: async () => { pastes += 1; composer = prompt; return true; },
      // reproduce a standalone native goal badge without a workspace row
      capture: async () => standalone
        ? `› ${composer || '\x1b[2mAsk Codex to do anything\x1b[0m'}\n\n        \x1b[38;5;5m${composer ? 'Goal paused (/goal resume)' : 'Pursuing goal (1s)'}\x1b[0m`
        : codexComposerWithAuxiliary(composer, auxiliary, true),
      // swallow the first key and acknowledge the next submit exactly once
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        // clear only after retrying the unsubmitted original draft
        if (sent.length > 1) composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      expect(pastes).toBe(1);
      expect(sent).toEqual([['Enter'], ['Enter']]);
      expect(composer).toBe('');
      await expect(queue.list(scope)).resolves.toEqual([]);
      await expect(history.list(scope)).resolves.toMatchObject([{ text: prompt }]);
      expect(notes).toEqual([]);
    } finally { await cleanup(); }
  });

  // real footer rows must allow initial delivery, retries and verified cleanup
  it.each([
    ['codex', 'accepted'], ['codex', 'retry'], ['codex', 'abandoned'],
    ['omx', 'accepted'], ['omx', 'retry'], ['omx', 'abandoned']
  ] as const)('handles a %s weather draft when submission is %s', async (kind, outcome) => {
    const { agent, queue, history, scope, notes, drain, cleanup } = await fixture(kind);
    const prompt = 'Show the icons for humidity, air quality, pressure, and UV in gold when adjustment is on too';
    let composer = prompt;
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      pastePrompt: async () => true,
      // keep the live two-row footer through every redraw
      capture: async () => codexComposerWithFooter(composer),
      // model swallowed Enter separately from the single cleanup key
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        // allow only the requested submit outcome or native draft clearing
        if (keys.join() === 'C-c' || outcome === 'accepted' || outcome === 'retry' && sent.length > 1) composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      expect(sent[0]).toEqual(['Enter']);
      expect(composer).toBe('');
      expect(notes).toEqual([]);
      // preserve failed work until an idle observer saves its note
      if (outcome === 'abandoned') {
        expect(sent.length).toBeGreaterThan(2);
        expect(sent.at(-1)).toEqual(['C-c']);
        expect(sent.slice(0, -1).every(keys => keys.join() === 'Enter')).toBe(true);
        await expect(queue.list(scope)).resolves.toMatchObject([{ text: prompt }]);
        await expect(history.list(scope)).resolves.toEqual([]);
        await service.observe(agent);
        expect(notes).toEqual([prompt]);
      } else {
        expect(sent).toEqual(outcome === 'accepted' ? [['Enter']] : [['Enter'], ['Enter']]);
        await expect(history.list(scope)).resolves.toMatchObject([{ text: prompt }]);
      }
      await expect(queue.list(scope)).resolves.toEqual([]);
    } finally { await cleanup(); }
  });

  // native redraws can outlast the original render gate
  it('waits for a late pasted composer before submitting', async () => {
    const { agent, queue, history, scope, drain, cleanup } = await fixture();
    let pastedAt = 0;
    let composer = '';
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      // keep the paste hidden during a slow redraw
      pastePrompt: async () => { pastedAt = Date.now(); composer = 'late draft'; return true; },
      // expose the complete draft only after the old render budget
      capture: async () => Date.now() - pastedAt < 900 ? '' : `› ${composer}`,
      // accept the first key after rendering
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => { sent.push(keys); composer = ''; return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'late draft'));
      expect(sent).toEqual([['Enter']]);
      await expect(queue.list(scope)).resolves.toEqual([]);
      await expect(history.list(scope)).resolves.toMatchObject([{ text: 'late draft' }]);
    } finally { await cleanup(); }
  });

  // stale working state must not pin recovery to the queue key
  it.each(['codex', 'omx'] as const)('rechecks %s attention and retries Tab as Enter when the pane becomes idle', async kind => {
    const { agent, queue, history, scope, notes, drain, cleanup } = await fixture(kind);
    const sent: string[][] = [];
    let composer = 'recover me';
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      // render while external work starts
      pastePrompt: async () => { agent.attention = 'working'; return true; },
      capture: async () => `› ${composer}`,
      // swallow Tab just as the external turn finishes
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        agent.attention = 'finished';
        // only Enter starts the remaining draft
        if (keys.includes('Enter')) composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'recover me'));
      expect(sent).toEqual([['Tab'], ['Enter']]);
      await expect(queue.list(scope)).resolves.toEqual([]);
      await expect(history.list(scope)).resolves.toMatchObject([{ text: 'recover me' }]);
      expect(notes).toEqual([]);
    } finally { await cleanup(); }
  });

  // neither a slow tui nor one failed transport should abandon a visible paste
  it.each(['slow', 'false', 'throw'] as const)('recovers a visible draft after %s submit delivery', async failure => {
    const { agent, queue, history, scope, notes, drain, cleanup } = await fixture();
    let submittedAt = 0;
    let composer = 'retry visible draft';
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // reject early delivery or swallow keys until the native tui recovers
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        // simulate an ambiguous first transport failure
        if (sent.length === 1) {
          submittedAt = Date.now();
          // preserve the draft after an explicit rejection
          if (failure === 'false') return false;
          // preserve the draft after a command exception
          if (failure === 'throw') throw new Error('temporary tmux failure');
        }
        // acknowledge only a real submit after the recovery delay
        if (keys.includes('Enter') && (failure !== 'slow' || Date.now() - submittedAt >= 2_000)) composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'retry visible draft'));
      expect(sent.length).toBeGreaterThan(1);
      expect(sent.every(keys => keys.join() === 'Enter')).toBe(true);
      await expect(queue.list(scope)).resolves.toEqual([]);
      await expect(history.list(scope)).resolves.toMatchObject([{ text: 'retry visible draft' }]);
      expect(notes).toEqual([]);
    } finally { await cleanup(); }
  });

  // exhausted recovery must remove the pasted draft without discarding its note
  it.each(['codex', 'omx'] as const)('clears an unsubmitted %s draft before saving the queue to notes', async kind => {
    const { agent, queue, history, scope, notes, drain, cleanup } = await fixture(kind);
    const prompt = 'first paragraph\n\nsecond paragraph';
    let composer = prompt;
    const sent: string[][] = [];
    const clearKeys = adapterFor(kind)!.submission.clearDraft;
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // swallow every submit but allow the adapter's non-interrupting clear
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        // distinguish clearing from prompt submission
        if (JSON.stringify(keys) === JSON.stringify(clearKeys)) composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      expect(clearKeys?.length).toBeGreaterThan(0);
      expect(sent.at(-1)).toEqual(clearKeys);
      expect(composer).toBe('');
      await expect(queue.list(scope)).resolves.toMatchObject([{ text: prompt }]);
      await expect(history.list(scope)).resolves.toEqual([]);
      await service.observe(agent);
      expect(notes).toEqual([prompt]);
      await expect(queue.list(scope)).resolves.toEqual([]);
    } finally { await cleanup(); }
  });

  // missing composers and live native questions never authorize extra keys
  it.each(['hidden', 'question', 'replaced'] as const)('does not retry or clear an unsafe %s target', async state => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    const sent: string[][] = [];
    let submitted = false;
    const replacement = { ...agent, pane: { ...agent.pane, paneId: '%2' } };
    const discovery = {
      worktreesNow: () => [],
      // replace the pane only after the original submit
      target: async () => ({ agent: submitted && state === 'replaced' ? replacement : agent, socket })
    };
    const tmux = {
      pastePrompt: async () => true,
      // hidden redraws provide no proof that a draft still belongs to this queue
      capture: async () => submitted && state === 'hidden' ? '' : '› unsafe draft ',
      // transition to the unsafe native state after the initial submit
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        submitted = true;
        // a native question must remain under user control
        if (state === 'question') agent.attention = 'question';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'unsafe draft'));
      expect(sent).toEqual([['Enter']]);
      await expect(queue.list(scope)).resolves.toMatchObject([{ text: 'unsafe draft' }]);
      expect(notes).toEqual([]);
    } finally { await cleanup(); }
  });

  // a stalled transport must still leave time to inspect the pasted draft
  it('recovers after an initial submit transport exceeds the acknowledgement budget', async () => {
    const { agent, queue, scope, drain, cleanup } = await fixture();
    let composer = 'slow transport';
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // finish the slow first command before beginning the recovery budget
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        // preserve a swallowed draft through the transport timeout
        if (sent.length === 1) { await new Promise(resolve => setTimeout(resolve, 5_000)); return false; }
        composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'slow transport'));
      expect(sent).toEqual([['Enter'], ['Enter']]);
      await expect(queue.list(scope)).resolves.toEqual([]);
    } finally { await cleanup(); }
  });

  // never clear an empty composer twice or abandon a swallowed cleanup
  it.each(['swallowed', 'false', 'throw', 'persistent'] as const)('verifies native clearing after %s cleanup delivery', async failure => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    let composer = 'clear only this draft';
    let clears = 0;
    let clearedEmpty = false;
    let clearingAllowed = failure !== 'persistent';
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // swallow submit and vary the first single-key cleanup response
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        // only a single ctrl-c may clear the live nonempty composer
        if (keys.join() === 'C-c') {
          clearedEmpty ||= composer === '';
          clears += 1;
          // keep cleanup pending while its transport remains unavailable
          if (!clearingAllowed) return false;
          // the first key can dismiss history search without clearing
          if (clears === 1) {
            // model a transport exception before native clearing
            if (failure === 'throw') throw new Error('clear response lost');
            return failure !== 'false';
          }
          composer = '';
        }
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'clear only this draft'));
      // persistent transport failures must not finalize recovery into notes
      if (failure === 'persistent') {
        await settlePolling(service.observe(agent));
        expect(notes).toEqual([]);
        await expect(queue.list(scope)).resolves.toHaveLength(1);
        clearingAllowed = true;
      }
      await settlePolling(service.observe(agent));
      expect(composer).toBe('');
      expect(clearedEmpty).toBe(false);
      expect(clears).toBeGreaterThanOrEqual(2);
      expect(notes).toEqual(['clear only this draft']);
      await expect(queue.list(scope)).resolves.toEqual([]);
    } finally { await cleanup(); }
  });

  // operator additions must not become automatic submissions or collateral deletion
  it('preserves operator text appended while the failed draft is recovering', async () => {
    const { agent, queue, scope, drain, cleanup } = await fixture();
    let composer = 'original draft';
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // the operator modifies the text after the initial swallowed submit
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => { sent.push(keys); composer = 'original draft plus operator changes'; return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'original draft'));
      expect(sent).toEqual([['Enter']]);
      expect(composer).toBe('original draft plus operator changes');
      await expect(queue.list(scope)).resolves.toHaveLength(1);
    } finally { await cleanup(); }
  });

  // the same pane id must not hide a native process replacement
  it('retains a queue when a new process has an empty composer in the same pane', async () => {
    const { agent, queue, history, scope, drain, cleanup } = await fixture();
    let pid = 123;
    let composer = 'not accepted by the old process';
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }), paneProcessId: () => 100, agentProcessId: () => pid };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // restart before the previous native process consumes its draft
      sendKeys: async () => { pid = 456; composer = ''; return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'not accepted by the old process'));
      await expect(queue.list(scope)).resolves.toHaveLength(1);
      await expect(history.list(scope)).resolves.toEqual([]);
    } finally { await cleanup(); }
  });

  // final redraw acceptance must remain tied to the original native process
  it('does not acknowledge a replacement process during the final capture', async () => {
    const { agent, queue, history, scope, drain, cleanup } = await fixture();
    let pid = 123;
    let submittedAt = 0;
    let finalCapture = false;
    const discovery = {
      worktreesNow: () => [],
      agentProcessId: () => pid,
      // expose replacement only after the final lifecycle scan returns
      target: async (_id: string, force = false) => {
        finalCapture ||= force && submittedAt > 0 && Date.now() - submittedAt >= 4_000;
        return { agent, socket };
      }
    };
    const tmux = {
      pastePrompt: async () => true,
      // switch the recognized descendant during the last redraw
      capture: async () => {
        // an empty replacement composer is not the old prompt's receipt
        if (finalCapture) { pid = 456; return '› '; }
        return '› final original draft';
      },
      sendKeys: async () => { submittedAt ||= Date.now(); return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'final original draft'));
      expect(pid).toBe(456);
      await expect(queue.list(scope)).resolves.toHaveLength(1);
      await expect(history.list(scope)).resolves.toEqual([]);
    } finally { await cleanup(); }
  });

  // a cached pane must be revalidated before pasting into its native process
  it('does not paste when the cached native process was replaced before delivery', async () => {
    const { agent, queue, scope, drain, cleanup } = await fixture();
    let pid = 123;
    const pastePrompt = vi.fn(async () => true);
    const sendKeys = vi.fn(async () => true);
    const discovery = {
      worktreesNow: () => [],
      agentProcessId: () => pid,
      // reveal a same-pane replacement only during a fresh lifecycle scan
      target: async (_id: string, force = false) => {
        // the replacement must never receive the old process's paste
        if (force) pid = 456;
        return { agent, socket };
      }
    };
    const tmux = { pastePrompt, sendKeys, capture: async () => '› replacement input' };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'for the original process'));
      expect(pastePrompt).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
      await expect(queue.list(scope)).resolves.toHaveLength(1);
    } finally { await cleanup(); }
  });

  // process identity can change while a slow cleanup capture is being inspected
  it('does not clear a native process replaced after ownership inspection', async () => {
    const { agent, queue, scope, drain, cleanup } = await fixture();
    let pid = 123;
    let submittedAt = 0;
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }), agentProcessId: () => pid };
    const base = adapterFor('codex')!;
    const adapter = { ...base, submission: { ...base.submission,
      // reproduce replacement after capture but before destructive cleanup
      ownsDraft: (capture: string, prompt: string) => {
        const owned = base.submission.ownsDraft!(capture, prompt);
        // only the expired delivery window enters native cleanup
        if (submittedAt > 0 && Date.now() - submittedAt >= 4_000) pid = 456;
        return owned;
      }
    } };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => '› draft before replacement',
      // swallow submits without authorizing a replacement-process ctrl-c
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => { submittedAt ||= Date.now(); sent.push(keys); return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain, () => adapter);
    try {
      await settlePolling(service.submit(agent.id, 'draft before replacement'));
      expect(pid).toBe(456);
      expect(sent.every(keys => keys.join() === 'Enter')).toBe(true);
      await expect(queue.list(scope)).resolves.toHaveLength(1);
    } finally { await cleanup(); }
  });

  // missing ownership proof cannot authorize retries or destructive clearing
  it.each(['missing', 'collapsed', 'cropped'] as const)('keeps recovery pending for %s draft ownership', async mode => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    // exercise the accepted prompt limit without unbounded matcher compilation
    const prompt = { missing: 'no ownership observer', collapsed: '😀'.repeat(80), cropped: 'x'.repeat(32_000) }[mode];
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const base = adapterFor('codex')!;
    const adapter = { ...base, submission: { ...base.submission, ownsDraft: mode === 'missing' ? undefined : base.submission.ownsDraft } };
    const composer = { missing: `› ${prompt}`, collapsed: '› [Pasted Content 81 chars]', cropped: `› ${'x'.repeat(64)}` }[mode];
    const tmux = {
      pastePrompt: async () => true,
      // a collapsed label hides content that an operator could replace at equal length
      capture: async () => composer,
      // leave the original native submission unacknowledged
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => { sent.push(keys); return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain, () => adapter);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      await settlePolling(service.observe(agent));
      expect(sent).toEqual([['Enter']]);
      expect(notes).toEqual([]);
      await expect(queue.list(scope)).resolves.toHaveLength(1);
    } finally { await cleanup(); }
  });

  // baseline discovery must not turn intervening operator edits into a submission
  it('preserves a draft edited before its first submit key', async () => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    let composer = 'original queued draft';
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }), paneProcessId: () => 100 };
    const base = adapterFor('codex')!;
    const adapter = { ...base, completion: {
      // simulate operator typing while the structured baseline read is in flight
      baseline: async () => { composer += ' plus operator changes'; return undefined; },
      since: async () => undefined
    } };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // no submit or clear may consume the edited native draft
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => { sent.push(keys); return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain, () => adapter);
    try {
      await settlePolling(service.submit(agent.id, 'original queued draft'));
      expect(sent).toEqual([]);
      await expect(queue.list(scope)).resolves.toHaveLength(1);
      await settlePolling(service.observe(agent));
      expect(sent).toEqual([]);
      expect(composer).toBe('original queued draft plus operator changes');
      expect(notes).toEqual(['original queued draft']);
    } finally { await cleanup(); }
  });

  // forced lifecycle scans can outlive a previously inspected composer
  it.each(['initial', 'retry', 'clear'] as const)('recaptures input edited during the %s identity scan', async mode => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    const prompt = 'draft before identity scan';
    let composer = prompt;
    let submittedAt = 0;
    let changeOnNextScan = false;
    let edited = false;
    const sent: string[][] = [];
    const unsafeSent: string[][] = [];
    const discovery = {
      worktreesNow: () => [],
      // operator typing need not change the process id or its attention
      target: async (_id: string, force = false) => {
        // change input after an ownership check while fresh identity is awaited
        if (force && changeOnNextScan) { composer = `${prompt} plus operator changes`; changeOnNextScan = false; edited = true; }
        return { agent, socket };
      }
    };
    const base = adapterFor('codex')!;
    const adapter = { ...base, submission: { ...base.submission,
      // arm the scan race in exactly one delivery stage
      ownsDraft: (capture: string, text: string) => {
        const initial = mode === 'initial' && submittedAt === 0;
        const retry = mode === 'retry' && submittedAt > 0 && Date.now() - submittedAt < 4_000;
        const clearing = mode === 'clear' && submittedAt > 0 && Date.now() - submittedAt >= 4_000;
        changeOnNextScan ||= !edited && (initial || retry || clearing);
        return base.submission.ownsDraft!(capture, text);
      }
    } };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // fail immediately if stale ownership authorizes input against the edit
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        // record violations outside transport errors that production intentionally catches
        if (edited) unsafeSent.push(keys);
        submittedAt ||= Date.now();
        sent.push(keys);
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain, () => adapter);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      await settlePolling(service.observe(agent));
      expect(edited).toBe(true);
      expect(unsafeSent).toEqual([]);
      expect(composer).toBe(`${prompt} plus operator changes`);
      expect(sent.every(keys => keys.join() === 'Enter')).toBe(true);
      expect(notes).toEqual([prompt]);
      await expect(queue.list(scope)).resolves.toEqual([]);
    } finally { await cleanup(); }
  });

  // lifecycle latency cannot authorize retry submission after its deadline
  it('does not retry after a forced scan exhausts the acceptance window', async () => {
    const { agent, queue, scope, drain, cleanup } = await fixture();
    let composer = 'slow lifecycle scan';
    let submitted = false;
    let stallNextScan = false;
    const sent: string[][] = [];
    const discovery = {
      worktreesNow: () => [],
      // consume the budget only after a retry owns the visible draft
      target: async (_id: string, force = false) => {
        // model a slow lifecycle response without changing process identity
        if (force && stallNextScan) { vi.setSystemTime(Date.now() + 5_000); stallNextScan = false; }
        return { agent, socket };
      }
    };
    const base = adapterFor('codex')!;
    const adapter = { ...base, submission: { ...base.submission,
      // stall the fresh scan requested by the first retry
      ownsDraft: (capture: string, prompt: string) => { stallNextScan ||= submitted; return base.submission.ownsDraft!(capture, prompt); }
    } };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // swallow the initial Enter but permit verified cleanup
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        sent.push(keys);
        submitted = true;
        // clear only after the submission window expires
        if (keys.join() === 'C-c') composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain, () => adapter);
    try {
      await settlePolling(service.submit(agent.id, 'slow lifecycle scan'));
      expect(sent).toEqual([['Enter'], ['C-c']]);
      await expect(queue.list(scope)).resolves.toHaveLength(1);
    } finally { await cleanup(); }
  });

  // remain-on-exit panes contain no live native composer to clean
  it('recovers the queue to notes when only a dead native pane remains', async () => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    let submittedAt = 0;
    const discovery = {
      worktreesNow: () => [],
      // lose the process after exhausting submission retries
      target: async () => submittedAt > 0 && Date.now() - submittedAt >= 4_000 ? undefined : { agent, socket }
    };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => '› dead pane draft',
      paneSnapshotsNow: () => new Map([[socket.path, { status: 'available' as const, panes: [{ paneId: agent.pane.paneId, dead: true }] }]]),
      // the native process never acknowledges the original draft
      sendKeys: async () => { submittedAt ||= Date.now(); return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'dead pane draft'));
      await settlePolling(service.observe(agent));
      expect(notes).toEqual(['dead pane draft']);
      await expect(queue.list(scope)).resolves.toEqual([]);
    } finally { await cleanup(); }
  });

  // unknown redraws must not finalize notes while failed native text can reappear
  it('keeps cleanup pending until a hidden composer becomes observable', async () => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    let hidden = false;
    let composer = 'temporarily hidden draft';
    let clears = 0;
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }) };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => hidden ? '' : `› ${composer}`,
      // hide the composer after a swallowed submit and clear only when observed
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        // a verified cleanup may remove the visible draft
        if (keys.join() === 'C-c') { clears += 1; composer = ''; }
        else hidden = true;
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'temporarily hidden draft'));
      await settlePolling(service.observe(agent));
      expect(notes).toEqual([]);
      await expect(queue.list(scope)).resolves.toHaveLength(1);
      hidden = false;
      await settlePolling(service.observe(agent));
      expect(clears).toBe(1);
      expect(composer).toBe('');
      expect(notes).toEqual(['temporarily hidden draft']);
    } finally { await cleanup(); }
  });

  // unavailable discovery is not evidence that the native draft disappeared
  it('keeps cleanup pending across a transient forced-discovery failure', async () => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    let composer = 'visible through scan failure';
    let submittedAt = 0;
    let available = false;
    const discovery = {
      worktreesNow: () => [],
      // fail only lifecycle revalidation once the submit budget expires
      target: async (_id: string, force = false) => {
        // preserve the original draft when the live scan cannot complete
        if (force && submittedAt > 0 && Date.now() - submittedAt >= 4_000 && !available) throw new Error('discovery unavailable');
        return { agent, socket };
      }
    };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // swallow submission but allow clearing after discovery recovers
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        submittedAt ||= Date.now();
        // clear only the known native draft
        if (keys.join() === 'C-c') composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'visible through scan failure'));
      await settlePolling(service.observe(agent));
      expect(notes).toEqual([]);
      await expect(queue.list(scope)).resolves.toHaveLength(1);
      available = true;
      await settlePolling(service.observe(agent));
      expect(composer).toBe('');
      expect(notes).toEqual(['visible through scan failure']);
    } finally { await cleanup(); }
  });

  // native questions that appear after rendering must preserve deferred cleanup
  it('clears the draft after a pre-submit question returns to idle', async () => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    let composer = 'question interrupted delivery';
    const sent: string[][] = [];
    const discovery = { worktreesNow: () => [], target: async () => ({ agent, socket }), paneProcessId: () => 100 };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // only post-question cleanup may touch the remaining native draft
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => { sent.push(keys); composer = ''; return true; }
    };
    const adapter = { ...adapterFor('codex')!, completion: {
      // surface a native question during the pre-submit baseline read
      baseline: async () => { agent.attention = 'question'; return undefined; },
      since: async () => undefined
    } };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain, () => adapter);
    try {
      await settlePolling(service.submit(agent.id, 'question interrupted delivery'));
      expect(sent).toEqual([]);
      await settlePolling(service.observe(agent));
      expect(notes).toEqual([]);
      agent.attention = 'finished';
      await settlePolling(service.observe(agent));
      expect(sent).toEqual([['C-c']]);
      expect(notes).toEqual(['question interrupted delivery']);
      await expect(queue.list(scope)).resolves.toEqual([]);
    } finally { await cleanup(); }
  });

  // transient discovery gaps must not discard a pasted prompt or reset command
  it.each([
    ['post-paste throw', 'before:forced:1'], ['post-paste missing', 'before:forced:1'],
    ['render', 'before:cached:1'], ['render interruption', 'before:cached:2'], ['before-key', 'before:forced:2'], ['final-key', 'before:forced:3'], ['resume-gap', 'before:forced:2'],
    ['after-key', 'after:cached:1'], ['retry-key', 'after:forced:1'],
    ['stale-acknowledge', 'after:cached:1'], ['acknowledge', 'after:cached:1'], ['acknowledge-scan', 'after:forced:1'],
    ['acknowledge-cooldown', 'after:cached:1'], ['acknowledge-throw', 'after:forced:1'],
    ['acknowledge-replaced-child', 'after:cached:1'], ['acknowledge-question', 'after:cached:1'],
    ['acknowledge-timeout', 'after:cached:1']
  ] as const)('recovers pasted OMX input when discovery misses during %s', async (stage, missAt) => {
    const { agent, queue, history, scope, notes, drain, cleanup } = await fixture('omx');
    const ordinary = stage.startsWith('post-paste') || stage === 'before-key' || stage === 'final-key' || stage === 'resume-gap';
    const prompt = ordinary ? 'How are edits to the plate map saved?' : '/clear';
    const afterKey = missAt.startsWith('after');
    const swallowsFirstKey = stage === 'after-key' || stage === 'retry-key' || stage === 'stale-acknowledge';
    const accepted = !afterKey || ['acknowledge', 'acknowledge-scan', 'acknowledge-cooldown', 'acknowledge-throw'].includes(stage);
    let composer = '';
    const pastes: string[] = [];
    let missedAt: string | undefined;
    let unavailableUntil = 0;
    let firstKeyAt = 0;
    let staleCapture = false;
    const lookupCounts = new Map<string, number>();
    let pid: number | undefined = 123;
    const sent: string[][] = [];
    const discovery = {
      worktreesNow: () => [],
      agentProcessId: () => pid,
      // prove the native child as well as the persistent OMX wrapper
      submissionRecipient: async () => pid !== 123 ? undefined : missedAt && stage === 'acknowledge-replaced-child' ? 'replacement-native' : 'original-native',
      // simulate a transient discovery gap in the selected delivery stage
      target: async (_id: string, force = false) => {
        // model a longer recognition gap during native resume
        if (Date.now() < unavailableUntil) return undefined;
        // count actual discovery requests independently of composer polling
        if (pastes.length > 0) {
          const phase = `${sent.length === 0 ? 'before' : 'after'}:${force ? 'forced' : 'cached'}`;
          const ordinal = (lookupCounts.get(phase) ?? 0) + 1;
          lookupCounts.set(phase, ordinal);
          const lookup = `${phase}:${ordinal}`;
          // simulate unavailable discovery without changing the native pane
          if (lookup === missAt) {
            missedAt = lookup;
            pid = undefined;
            unavailableUntil = Date.now() + (stage === 'resume-gap' ? 3_250 : stage === 'render interruption' ? 250 : stage === 'acknowledge-cooldown' ? 5_000 : stage === 'acknowledge-timeout' ? 15_000 : 0);
            // exercise an exceptional scan separately from absent recognition
            if (stage === 'post-paste throw' || stage === 'acknowledge-throw') throw new Error('scan unavailable');
            // a recovered question cannot acknowledge an empty composer
            if (stage === 'acknowledge-question') agent.attention = 'question';
            return undefined;
          }
        }
        pid = 123;
        return { agent, socket };
      }
    };
    const tmux = {
      // expose the temporary inventory cooldown within the reset deadline
      paneInventoryRetryAt: () => stage === 'acknowledge-cooldown' ? unavailableUntil : 0,
      // count pastes to detect replay after a discovery gap
      pastePrompt: async (_socket: unknown, _pane: string, _buffer: string, text: string) => { pastes.push(text); composer = text; return true; },
      // an empty frame seen during discovery loss is not a receipt
      capture: async () => {
        // return one stale redraw before revealing the original draft again
        if (stage === 'stale-acknowledge' && missedAt !== undefined && !staleCapture) {
          staleCapture = true;
          return codexComposerWithFooter('');
        }
        return codexComposerWithFooter(composer);
      },
      // swallow the first key only in the retry variants
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        firstKeyAt ||= Date.now();
        sent.push(keys);
        // the same original composer acknowledges the successful submit
        if (!swallowsFirstKey || sent.length === 2) composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      const tracked = await settlePolling(service.submitTracked(agent.id, prompt));
      expect(tracked).toBeDefined();
      expect(service.requestStatus(tracked!.requestId)).toMatchObject({ state: accepted ? ordinary ? 'running' : 'complete' : 'failed', submitted: accepted });
      expect(missedAt).toBe(missAt);
      expect(pastes).toEqual([`${prompt} `]);
      expect(sent).toEqual([['Enter']]);
      // discovery gaps must not count toward live render stability
      if (stage === 'render interruption') expect(firstKeyAt - unavailableUntil).toBeGreaterThanOrEqual(100);
      expect(notes).toEqual([]);
      await expect(queue.list(scope)).resolves.toEqual(accepted ? [] : [expect.objectContaining({ text: prompt })]);
      await expect(history.list(scope)).resolves.toEqual(ordinary && accepted ? [expect.objectContaining({ text: prompt })] : []);
      // only an accepted reset should establish a durable boundary
      await expect(queue.resets.get(scope)).resolves.toEqual(ordinary || !accepted ? undefined : expect.objectContaining({ agentId: agent.id }));
    } finally { await cleanup(); }
  });

  // recovery may not consume edits or a new native recipient behind the same wrapper
  it.each(['collapsed', 'whitespace', 'trailing line break', 'shell trailing edit', 'replacement child', 'child lost after preparation', 'veto with empty composer'] as const)('preserves a recovered draft with %s', async change => {
    const { agent, queue, history, scope, drain, notes, cleanup } = await fixture('omx');
    const prompt = change === 'collapsed' ? 'x'.repeat(1_200) : change === 'shell trailing edit' ? '!printf a\\' : change === 'veto with empty composer' ? '/clear' : 'git diff --name-only';
    const target = { ...agent, recoveryProcessKey: 'wrapper-lifetime' };
    const pastes: string[] = [];
    const sent: string[][] = [];
    let missed = false;
    let prepared = false;
    let composer = '';
    const discovery = {
      worktreesNow: () => [],
      agentProcessId: () => 123,
      submissionSnapshot: () => target,
      // simulate replacement of the codex child without replacing the omx wrapper
      submissionRecipient: async () => change === 'replacement child' && missed ? 'different-child'
        : (change === 'child lost after preparation' || change === 'veto with empty composer') && prepared ? undefined : 'original-child',
      // hide one scan after pasting, then reveal the same wrapper
      target: async () => {
        // edit the composer while no snapshot is available
        if (pastes.length > 0 && !missed) {
          missed = true;
          composer = change === 'collapsed' ? '[Pasted Content 1201 chars]'
            : change === 'whitespace' ? 'git  diff --name-only' : change === 'trailing line break' || change === 'shell trailing edit' ? `${composer}${change === 'trailing line break' ? '\n' : ' '}` : composer;
          return undefined;
        }
        return { agent: target, socket };
      }
    };
    const tmux = {
      // keep the actual bytes even if the draft is edited later
      pastePrompt: async (_socket: unknown, _pane: string, _buffer: string, text: string) => { pastes.push(text); composer = text; return true; },
      capture: async () => composer.startsWith('!') ? `! ${composer.slice(1)}` : codexComposerWithFooter(composer),
      // simulate the interval between the final capture and the key
      sendKeys: async (_socket: unknown, _pane: string, keys: string[], guard?: { authorize: () => Promise<boolean>; onVeto?: () => void }) => {
        prepared = true;
        // only inject after the final guard authorizes the native recipient
        if (guard !== undefined && !await guard.authorize()) {
          guard.onVeto?.();
          // a later empty redraw cannot acknowledge a vetoed key
          if (change === 'veto with empty composer') { composer = ''; prepared = false; }
          return false;
        }
        sent.push(keys);
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      expect(missed).toBe(true);
      expect(pastes).toEqual([prompt.startsWith('!') ? prompt : `${prompt} `]);
      expect(sent).toEqual([]);
      await expect(queue.list(scope)).resolves.toMatchObject([{ text: prompt }]);
      await expect(history.list(scope)).resolves.toEqual([]);
      await expect(queue.resets.get(scope)).resolves.toBeUndefined();
      // a verified new child releases the queue without receiving a clear key
      if (change === 'replacement child') {
        await settlePolling(service.observe(agent));
        expect(sent).toEqual([]);
        expect(notes).toEqual([prompt]);
        await expect(queue.list(scope)).resolves.toEqual([]);
      }
    } finally { await cleanup(); }
  });

  // a live target returned too late cannot authorize a submit key
  it.each([
    ['post-paste', 1], ['before-key', 2], ['final-key', 3]
  ] as const)('holds /clear after a late successful %s scan', async (_stage, lateScan) => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture('omx');
    let pasted = 0;
    let forced = 0;
    let delayed = false;
    const sent: string[][] = [];
    const discovery = {
      worktreesNow: () => [],
      agentProcessId: () => 123,
      // finish an exact identity lookup after its delivery deadline
      target: async (_id: string, force = false) => {
        // count only forced scans after the paste
        if (pasted > 0 && force && ++forced === lateScan) {
          delayed = true;
          vi.setSystemTime(Date.now() + 5_000);
        }
        return { agent, socket };
      }
    };
    const tmux = {
      // retain the original draft to detect duplicate pastes
      pastePrompt: async () => { pasted += 1; return true; },
      capture: async () => codexComposerWithFooter('/clear'),
      // record any unsafe submit after the deadline
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => { sent.push(keys); return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, '/clear'));
      expect(delayed).toBe(true);
      expect(pasted).toBe(1);
      expect(sent).toEqual([]);
      expect(notes).toEqual([]);
      await expect(queue.list(scope)).resolves.toMatchObject([{ text: '/clear' }]);
    } finally { await cleanup(); }
  });

  // a post-key gap cannot acknowledge from a late receipt or trigger another key
  it.each(['final scan', 'retry scan', 'cwd fallback', 'deferred baseline'] as const)('holds instead of accepting a late receipt across a %s gap', async stage => {
    const { agent, history, queue, scope, drain, notes, cleanup } = await fixture();
    const prompt = 'keep the exact receipt';
    const sent: string[][] = [];
    const pastes: string[] = [];
    let sentAt = Infinity;
    let failedRetryScan = false;
    const discovery = {
      worktreesNow: () => [],
      paneProcessId: () => 123,
      agentProcessId: () => 123,
      // cover both a late final miss and receipt arrival while revalidating a retry
      target: async (_id: string, force = false) => {
        // lose discovery until the acceptance window closes
        if (stage !== 'retry scan' && sent.length > 0) return undefined;
        // pause the first retry lookup while acceptance reaches the rollout
        if (stage === 'retry scan' && sent.length > 0 && force && !failedRetryScan) {
          failedRetryScan = true;
          return undefined;
        }
        return { agent, socket };
      }
    };
    const base = adapterFor('codex')!;
    const adapter = { ...base, completion: {
      ...base.completion!,
      baseline: async () => stage === 'deferred baseline' ? { cwd: agent.home, resetAt: Date.now(), ordinal: 2 }
        : { rollout: '/test/rollout.jsonl', ordinal: 2 },
      // expose the first receipt only after the selected scan lost its target
      accepted: vi.fn(async () => failedRetryScan || Date.now() - sentAt >= 3_999)
    } };
    const tmux = {
      pastePrompt: async (_socket: unknown, _pane: string, _buffer: string, text: string) => { pastes.push(text); return true; },
      // retain the old owned frame even after receipt arrival
      capture: async () => codexComposerWithFooter(pastes[0] ?? ''),
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => { sent.push(keys); sentAt = Date.now(); return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain, () => adapter);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      expect(pastes).toEqual([`${prompt} `]);
      expect(sent).toEqual([['Enter']]);
      expect(notes).toEqual([]);
      await expect(history.list(scope)).resolves.toEqual([]);
      await expect(queue.list(scope)).resolves.toEqual([expect.objectContaining({ text: prompt })]);
      expect(adapter.completion.accepted.mock.calls.length).toBeLessThanOrEqual(2);
    } finally { await cleanup(); }
  });

  // recovery must still refuse a replaced process, native question or edited draft
  it.each(['replacement', 'question', 'edit', 'leading edit', 'foreign draft', 'authored placeholder', 'same PID, new lifetime'] as const)('does not resubmit when a discovery gap reveals a %s', async change => {
    const { agent, queue, history, scope, notes, drain, cleanup } = await fixture();
    const prompt = 'preserve the original draft';
    const target = { ...agent, recoveryProcessKey: 'original-lifetime' };
    let composer = prompt;
    let missed = false;
    let pid: number | undefined = 123;
    const sent: string[][] = [];
    const discovery = {
      worktreesNow: () => [],
      agentProcessId: () => pid,
      submissionSnapshot: () => pid === undefined ? undefined : target,
      // reveal the intervening change after one unavailable observation
      target: async () => {
        // the first key was swallowed and discovery briefly lost the pane
        if (sent.length > 0 && !missed) { missed = true; pid = undefined; return undefined; }
        // the next observation may no longer authorize the old draft
        if (missed) {
          pid = change === 'replacement' ? 456 : 123;
          target.attention = change === 'question' ? 'question' : 'finished';
          target.recoveryProcessKey = change === 'same PID, new lifetime' ? 'replacement-lifetime' : 'original-lifetime';
          const edits: Partial<Record<typeof change, string>> = { edit: `${prompt} plus operator edits`, 'leading edit': `prepend ${prompt}`, 'foreign draft': 'another draft', 'authored placeholder': 'Ask Codex to do anything' };
          composer = edits[change] ?? prompt;
        }
        return { agent: { ...target }, socket };
      }
    };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => codexComposerWithFooter(composer),
      // keep the draft visible after a swallowed submit
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => { sent.push(keys); return true; }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      expect(missed).toBe(true);
      expect(sent).toEqual([['Enter']]);
      await expect(queue.list(scope)).resolves.toMatchObject([{ text: prompt }]);
      await expect(history.list(scope)).resolves.toEqual([]);
      expect(notes).toEqual([]);
      // the replacement releases the old claim to Notes without receiving input
      if (change === 'same PID, new lifetime') {
        await settlePolling(service.observe(agent));
        expect(notes).toEqual([prompt]);
        expect(sent).toEqual([['Enter']]);
        await expect(queue.list(scope)).resolves.toEqual([]);
      }
    } finally { await cleanup(); }
  });

  // structured receipt checks must not weaken the original target or retry fence
  it.each(['final replacement', 'replacement during final capture', 'retry veto with receipt', 'retry veto without baseline', 'retry empty with receipt', 'retry empty without baseline', 'question', 'question after a gap'] as const)('settles the exact original input safely through %s', async state => {
    const { agent, history, queue, scope, drain, cleanup } = await fixture('omx');
    const prompt = 'verify the original target';
    const sent: string[][] = [];
    let pasted = false;
    let missed = false;
    let vetoed = false;
    let inRetryGuard = false;
    let retryEmpty = false;
    let rejectedEmpty = false;
    let replacedPid = false;
    let sentAt = Infinity;
    const question = state.startsWith('question');
    const discovery = {
      worktreesNow: () => [],
      paneProcessId: () => 123,
      agentProcessId: () => replacedPid ? 456 : 123,
      // lose native proof just before a retry rather than losing the wrapper
      submissionRecipient: async () => {
        // lose proof when acknowledging the cleared retry redraw, then restore it
        if (retryEmpty && !rejectedEmpty) { rejectedEmpty = true; return undefined; }
        return inRetryGuard ? undefined : 'original-native';
      },
      target: async (_id: string, force = false) => {
        // interrupt the original draft only in the recovered-question case
        if (state === 'question after a gap' && pasted && !missed) { missed = true; return undefined; }
        // replace the pane only on the final acceptance scan
        if (state === 'final replacement' && force && Date.now() - sentAt >= 4_000) {
          return { agent: { ...agent, pane: { ...agent.pane, paneId: '%2' } }, socket };
        }
        // change the redraw only after the retry's fresh target lookup
        if (state.startsWith('retry empty') && force && sent.length > 0) retryEmpty = true;
        return { agent, socket };
      }
    };
    const base = adapterFor('omx')!;
    const adapter = { ...base, submission: {
      ...base.submission,
      // keep the final-scan case from exiting early through ordinary retries
      ownsDraft: (capture: string, text: string) => state.includes('replacement') && sent.length > 0 ? undefined : base.submission.ownsDraft!(capture, text)
    }, completion: {
      ...base.completion!,
      baseline: async () => state.endsWith('without baseline') ? undefined : { rollout: '/test/rollout.jsonl', ordinal: 2 },
      // the receipt appears after the point where the target can no longer authorize it
      accepted: async () => (question && sent.length > 0) || vetoed || rejectedEmpty || replacedPid
        || state === 'final replacement' && Date.now() - sentAt >= 4_000
    } };
    const tmux = {
      pastePrompt: async () => { pasted = true; return true; },
      capture: async () => {
        // publish a recycled pid only once the final verification has started capturing
        if (state === 'replacement during final capture' && Date.now() - sentAt >= 4_000) { replacedPid = true; return codexComposerWithFooter(''); }
        return codexComposerWithFooter(retryEmpty && !rejectedEmpty ? '' : prompt);
      },
      sendKeys: async (_socket: unknown, _pane: string, keys: string[], guard?: { authorize: () => Promise<boolean>; onVeto?: () => void }) => {
        inRetryGuard = sent.length > 0;
        // once a retry is vetoed, restore native proof and leave a matching receipt available
        if (guard !== undefined && !await guard.authorize()) {
          guard.onVeto?.();
          vetoed = true;
          inRetryGuard = false;
          return false;
        }
        sent.push(keys);
        sentAt = Date.now();
        // an uninterrupted exact receipt remains usable through a native question
        if (question) agent.attention = 'question';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, history, queue, drain, () => adapter);
    try {
      await settlePolling(service.submit(agent.id, prompt));
      expect(sent).toEqual([['Enter']]);
      expect(vetoed).toBe(state.startsWith('retry veto'));
      expect(rejectedEmpty).toBe(state.startsWith('retry empty'));
      expect(replacedPid).toBe(state === 'replacement during final capture');
      expect(missed).toBe(state === 'question after a gap');
      await expect(queue.list(scope)).resolves.toEqual(state === 'question' ? [] : [expect.objectContaining({ text: prompt })]);
      await expect(history.list(scope)).resolves.toEqual(state === 'question' ? [expect.objectContaining({ text: prompt })] : []);
    } finally { await cleanup(); }
  });

  // missing discovery must not hide a failed listing or temporary recognition loss
  it.each(['unavailable', 'present'] as const)('keeps cleanup pending while the native pane listing is %s', async listing => {
    const { agent, queue, scope, notes, drain, cleanup } = await fixture();
    let composer = 'native listing unavailable';
    let submittedAt = 0;
    let available = false;
    const discovery = {
      worktreesNow: () => [],
      // unavailable tmux listings normally make discovery resolve undefined
      target: async (_id: string, force = false) => force && submittedAt > 0 && Date.now() - submittedAt >= 4_000 && !available ? undefined : { agent, socket }
    };
    const tmux = {
      pastePrompt: async () => true,
      capture: async () => `› ${composer}`,
      // expose the same incomplete inventory marker as the production transport
      paneSnapshotsNow: () => new Map([[socket.path, listing === 'unavailable' ? { status: 'unavailable' as const } : { status: 'available' as const, panes: [{ paneId: agent.pane.paneId }] }]]),
      // preserve the draft until lifecycle discovery becomes available again
      sendKeys: async (_socket: unknown, _pane: string, keys: string[]) => {
        submittedAt ||= Date.now();
        // clear only after an observed native target returns
        if (keys.join() === 'C-c') composer = '';
        return true;
      }
    };
    const service = new PromptService(discovery as never, tmux as never, undefined, queue, drain);
    try {
      await settlePolling(service.submit(agent.id, 'native listing unavailable'));
      await settlePolling(service.observe(agent));
      expect(notes).toEqual([]);
      await expect(queue.list(scope)).resolves.toHaveLength(1);
      available = true;
      await settlePolling(service.observe(agent));
      expect(composer).toBe('');
      expect(notes).toEqual(['native listing unavailable']);
    } finally { await cleanup(); }
  });
});
