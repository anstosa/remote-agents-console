import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
// mock only the process spawner; keep tmuxBinary and the id patterns real
vi.mock('../src/tmux/command.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/tmux/command.js')>()), run }));

import { TmuxAdapter } from '../src/tmux/adapter.js';
import { codexDraftState, latestAgentMessageFromHistory, latestCompletedAssistantMessage, latestCompletedAssistantTurn } from '../src/adapters/codex-turns.js';
import { NativeQuestionAdmissionError } from '../src/agent-compatibility/service.js';
import { codexPaneOutputPreview, launchTmuxAgent, TmuxTransport } from '../src/transports/tmux.js';
import { screensaverRuntimeIdentity } from '../src/screensaver/identity.js';

describe('tmux launch admission', () => {
  // expose the one trust refusal the caller can recover through an explicit choice
  it('maps OMX hook trust refusal without waiting for an agent', async () => {
    const waitForAgent = vi.fn(async () => undefined);
    const start = vi.fn(async () => { throw new NativeQuestionAdmissionError('omx_hook_trust_required'); });
    await expect(launchTmuxAgent(waitForAgent, new Set(), () => true, start)).resolves.toEqual({ failure: 'refused', error: 'omx_hook_trust_required' });
    expect(waitForAgent).not.toHaveBeenCalled();
  });

  // keep unrelated admission failures visible to their owning launch path
  it('rethrows other launch admission failures', async () => {
    const failure = new NativeQuestionAdmissionError('invalid_admission');
    await expect(launchTmuxAgent(vi.fn(async () => undefined), new Set(), () => true, async () => { throw failure; })).rejects.toBe(failure);
  });
});

describe('TmuxAdapter capture', () => {
  beforeEach(() => {
    run.mockReset();
    run.mockResolvedValue({ code: 0, stdout: 'Codex UI\n', stderr: '' });
  });

  it('captures plain snapshots rather than replayable terminal escape sequences', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };

    run.mockResolvedValueOnce({ code: 0, stdout: '\x1b[38;2;137;180;250mCodex UI\x1b[0m\n\x1b[?1049hmenu\x1b[?1049l\x1b]8;;https://example.com\x07link\x1b]8;;\x07', stderr: '' });

    await expect(new TmuxAdapter().capture(socket, '%1')).resolves.toBe('\x1b[38;2;137;180;250mCodex UI\x1b[0m\nmenulink');

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'capture-pane', '-e', '-p', '-t', '%1', '-S', '-800']);
  });

  it('coalesces concurrent passive captures for one exact pane lifetime', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let release: ((value: { code: number; stdout: string; stderr: string }) => void) | undefined;
    run.mockImplementationOnce(async () => await new Promise(resolve => { release = resolve; }));
    const adapter = new TmuxAdapter();

    const first = adapter.capturePreview(socket, '%1', 'conversation-one');
    const second = adapter.capturePreview(socket, '%1', 'conversation-one');
    expect(run).toHaveBeenCalledTimes(1);
    release?.({ code: 0, stdout: 'shared preview', stderr: '' });
    await expect(Promise.all([first, second])).resolves.toEqual(['shared preview', 'shared preview']);
  });

  it('does not share passive captures across conversation or process identities', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let release: ((value: { code: number; stdout: string; stderr: string }) => void) | undefined;
    run.mockImplementationOnce(async () => await new Promise(resolve => { release = resolve; }));
    const adapter = new TmuxAdapter();

    const first = adapter.capturePreview(socket, '%1', 'conversation-one');
    const second = adapter.capturePreview(socket, '%1', 'conversation-two');
    expect(run).toHaveBeenCalledTimes(2);
    await expect(second).resolves.toBe('Codex UI');
    release?.({ code: 0, stdout: 'first conversation', stderr: '' });
    await expect(first).resolves.toBe('first conversation');
  });

  it('keeps a vanished pane failure local to that pane', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'socket unavailable' });
    const adapter = new TmuxAdapter();

    await expect(adapter.capturePreview(socket, '%1', 'conversation-one')).resolves.toBeUndefined();
    await expect(adapter.capturePreview(socket, '%1', 'conversation-one')).resolves.toBeUndefined();
    await expect(adapter.capturePreview(socket, '%2', 'conversation-two')).resolves.toBe('Codex UI');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('respects a socket outage cooldown established by inventory', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'socket unavailable' });
    const adapter = new TmuxAdapter();

    await expect(adapter.listPaneInventory(socket)).resolves.toEqual({ status: 'unavailable' });
    await expect(adapter.capturePreview(socket, '%1', 'conversation-one')).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('verifies the current pane pid and reported conversation directly', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const conversationId = '0198c777-7777-7777-8777-777777777777';
    const conversationProof = `${conversationId}|11:100`;
    run.mockResolvedValueOnce({ code: 0, stdout: `%1\t10\t${conversationId}\t${conversationProof}\n`, stderr: '' });
    run.mockResolvedValueOnce({ code: 0, stdout: `%1\t11\t${conversationId}\t${conversationProof}\n`, stderr: '' });
    run.mockResolvedValueOnce({ code: 0, stdout: `%1\t10\t${conversationId}\t${conversationId}|12:200\n`, stderr: '' });
    const adapter = new TmuxAdapter();

    await expect(adapter.previewTargetMatches(socket, '%1', 10, conversationId, conversationProof)).resolves.toBe(true);
    await expect(adapter.previewTargetMatches(socket, '%1', 10, conversationId, conversationProof)).resolves.toBe(false);
    await expect(adapter.previewTargetMatches(socket, '%1', 10, conversationId, conversationProof)).resolves.toBe(false);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{pane_id}\t#{pane_pid}\t#{@rac_session}\t#{@rac_session_processes}']);
  });

  // an unreported pane can be bound by independent native writer proof
  it('checks the absence of a report without accepting a new conversation report', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const adapter = new TmuxAdapter();
    run.mockResolvedValueOnce({ code: 0, stdout: '%1\t10\t\t\n', stderr: '' });
    run.mockResolvedValueOnce({ code: 0, stdout: '%1\t10\tnew-session\t\n', stderr: '' });
    await expect(adapter.previewTargetMatches(socket, '%1', 10, undefined)).resolves.toBe(true);
    await expect(adapter.previewTargetMatches(socket, '%1', 10, undefined)).resolves.toBe(false);
  });

  // preserve semantic color state while browser snapshots retain their own row resets
  it('preserves composer background across wrapped rows for draft observation', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const rendered = '\x1b[48;2;30;30;30m› First paragraph\n  second\x1b[38;2;20;20;20m⠁\x1b[39mparagraph\x1b[49m';
    run.mockResolvedValueOnce({ code: 0, stdout: rendered, stderr: '' });

    const captured = await new TmuxAdapter().capture(socket, '%1');
    expect(captured).toBe(rendered);
    expect(codexDraftState(captured!, 'First paragraph second paragraph')).toBe('visible');
  });

  // reproduce a working codex pane whose last five physical rows are all chrome
  it('reads the latest five meaningful preview rows above the native composer', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const agent = { id: 'agent', transport: 'tmux' as const, placeId: 'place', kind: 'codex' as const, conversationId: '0198c777-7777-7777-8777-777777777777', recoveryProcessKey: 'process-one', pane: { paneId: '%1', socketFingerprint: socket.fingerprint } };
    const proof = { id: agent.id, kind: agent.kind, attention: 'working' as const, panePid: 10, cwd: '/example', conversationId: agent.conversationId, process: { pid: 11, startTime: '100' }, generation: 1 };
    const discovery = { target: async () => ({ socket, agent }), paneProcessId: () => 10, agentProcessId: () => 11, replySuggestionTarget: () => proof, previewConversationOwned: async () => true, validateReplySuggestionTarget: async () => true };
    const tmux = new TmuxAdapter();
    vi.spyOn(tmux, 'previewTargetMatches').mockResolvedValue(true);
    const transport = new TmuxTransport(discovery as never, tmux, {} as never);
    const identity = screensaverRuntimeIdentity(agent as never, 'output');
    // mimic the styled composer and preserve unstyled Unicode in the actual output
    const capture = (latest: string) => [
      '› Submitted request', '', '• Older output', '  one', '', '  two', '  three', '  café 日本語 ⠁',
      `  \x1b[32m${latest}\x1b[0m`, '',
      '\x1b[48;2;30;30;30m› Unsent draft \x1b[38;2;20;20;20m⠁⡀\x1b[0m', '',
      '  gpt-6.2-sol · ~/example · main', '  Tab to queue message', '', ''
    ].join('\n');
    run.mockResolvedValueOnce({ code: 0, stdout: capture('first update'), stderr: '' });
    run.mockResolvedValueOnce({ code: 0, stdout: capture('newest update'), stderr: '' });

    const prefix = '  one\n  two\n  three\n  café 日本語 ⠁\n  ';
    // keep the captured foreground but never return the native footer or control characters
    for (const update of ['first update', 'newest update']) {
      await expect(transport.previewOutput('agent', 5, identity)).resolves.toEqual({
        text: `${prefix}${update}`,
        colors: [{ from: prefix.length, to: prefix.length + update.length, foreground: 2 }]
      });
    }
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'capture-pane', '-e', '-p', '-t', '%1', '-S', '-64']);
  });

  // the seven-line tail spans current activity blocks without reviving prior turns or pane chrome
  it('shows seven recent pane rows rather than just the latest progress marker', () => {
    const capture = ['• Old conversation answer', '› Current prompt', '  prompt wrap', '',
      '• Command started', '  one', '  two', '  three', '• Another update', '  four', '  five',
      '\x1b[32m• Latest progress\x1b[0m', '', '› Draft', '', '  model · ~/worktree'].join('\n');
    const text = '  one\n  two\n  three\n• Another update\n  four\n  five\n• Latest progress';
    expect(codexPaneOutputPreview(capture, 7)).toEqual({ text, colors: [{ from: text.indexOf('• Latest'), to: text.length, foreground: 2 }] });
  });

  // an empty current interaction cannot use the last answer as its live output
  it('does not pad the live tail with previous-conversation text', () => {
    const capture = '• Previous answer\n› New prompt\n\n› Draft\n\n  model · ~/worktree';
    expect(codexPaneOutputPreview(capture, 7)).toEqual({ text: '' });
  });

  // a verified composer already separates output from everything beneath the draft
  it('keeps warning-like output above a draft with a standalone warning', () => {
    const quoted = '  100% context left · ⚠ 2 warnings · f2 to view';
    const footer = '                   100% context left · ⚠ 2 warnings · \x1b[1mf2\x1b[0m to view';
    const capture = ['› Current prompt', '• Working', quoted, '', '› Draft', '', footer].join('\n');
    expect(codexPaneOutputPreview(capture, 7)).toEqual({ text: `• Working\n${quoted}` });
  });

  // a hidden composer cannot prove that a plain warning line is terminal chrome
  it('drops only styled standalone context warnings when the composer is hidden', () => {
    const quoted = '  100% context left · ⚠ 2 warnings · f2 to view';
    const capture = `› Current prompt\n• Working\n  recent output\n\n${quoted}`;
    const output = '• Working\n  recent output';
    expect(codexPaneOutputPreview(capture, 7)).toEqual({ text: `${output}\n${quoted}` });
    expect(codexPaneOutputPreview(capture.replace('f2', '\x1b[1mf2\x1b[0m'), 7)).toEqual({ text: output });
  });

  // native choice mode replaces the composer but must retain only its content
  it('keeps a current native choice while excluding its keyboard footer', () => {
    const capture = ['• Previous answer', '› Current prompt', '• Working', '', 'Choose the next step.', '\x1b[1;7m› 1. Continue\x1b[0m', '  2. Stop', 'tab to add notes | enter to submit answer | esc to interrupt'].join('\n');
    expect(codexPaneOutputPreview(capture, 7)).toEqual({
      text: '• Working\nChoose the next step.\n› 1. Continue\n  2. Stop',
      colors: [{ from: 32, to: 45, foreground: undefined, background: undefined, inverse: true, dim: undefined }]
    });
  });

  it('preserves captured wide and narrow inverse-styled selectors', () => {
    const captures = JSON.parse(readFileSync(new URL('./fixtures/codex/queued-questions.json', import.meta.url), 'utf8')) as Array<{ name: string; lines: string[] }>;
    // both captured expanded layouts retain choices without their keyboard footer
    for (const capture of captures.filter(candidate => candidate.name.includes('expanded'))) {
      const preview = codexPaneOutputPreview(capture.lines.join('\n'), 7);
      expect(preview?.text).toContain('› 1. Yes (Recommended)');
      expect(preview?.text).toContain('3. Other');
      expect(preview?.text).not.toMatch(/enter\s+submit|ctrl\+\]|main prompt/u);
    }
  });

  it('rejects a multiline numbered draft that imitates choice text and a footer', () => {
    const capture = ['› Current prompt', '• Working', '  latest output', '', '› 1. first authored draft line', '  2. second authored draft line', 'enter to submit answer'].join('\n');
    expect(codexPaneOutputPreview(capture, 7)).toBeUndefined();
  });

  it('does not let an older styled choice group authorize a newer numbered draft', () => {
    // exercise both separated and adjacent selector and composer rows
    for (const separator of [['enter to submit answer', ''], []]) {
      const capture = ['Old question', '\x1b[1;7m› 1. Old choice\x1b[0m', '  2. Old other', ...separator,
        '› 1. current authored draft', '  2. current authored continuation', 'enter to submit answer'].join('\n');
      expect(codexPaneOutputPreview(capture, 7)).toBeUndefined();
    }
  });

  it('does not treat a palette index of seven as inverse selector styling', () => {
    const capture = ['Question', '\x1b[38;5;7m› 1. Color only\x1b[0m', '  2. Other', 'enter to submit answer'].join('\n');
    expect(codexPaneOutputPreview(capture, 7)).toBeUndefined();
  });

  // one numbered composer row is authored input rather than a proven native selector
  it('strips a numbered unsent draft from the current output', () => {
    const capture = ['› Current prompt', '• Working', '  latest output', '', '› 1. add the missing tests', '', '  model · ~/worktree'].join('\n');
    expect(codexPaneOutputPreview(capture, 7)).toEqual({ text: '• Working\n  latest output' });
  });

  it('does not use an older choice footer to expose a current numbered draft', () => {
    const capture = ['Choose an old action', '› 1. Old choice', '  2. Other choice', 'enter to submit answer',
      '› Current prompt', '• Working', '  latest output', '', '› 1. add the missing tests', '', '  model · ~/worktree'].join('\n');
    expect(codexPaneOutputPreview(capture, 7)).toEqual({ text: '• Working\n  latest output' });
  });

  // multiple selector-like rows without native footer evidence are ambiguous
  it('rejects an incomplete numbered selector layout', () => {
    const capture = ['› Current prompt', '• Working', 'Choose one', '› 1. Continue', '  2. Stop'].join('\n');
    expect(codexPaneOutputPreview(capture, 7)).toBeUndefined();
  });

  it('rejects Codex scrollback without a current native boundary', () => {
    expect(codexPaneOutputPreview('• Previous answer\n  old tool output', 7)).toBeUndefined();
  });

  // Claude previews omit its draft and status rows while preserving live output colors
  it('reads Claude output without its active composer or permission footer', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const agent = { id: 'agent', transport: 'tmux' as const, placeId: 'place', kind: 'claude' as const, conversationId: '11111111-2222-4333-8444-555555555555', recoveryProcessKey: 'process-one', pane: { paneId: '%1', socketFingerprint: socket.fingerprint } };
    const proof = { id: agent.id, kind: agent.kind, attention: 'working' as const, panePid: 10, cwd: '/example', conversationId: agent.conversationId, process: { pid: 11, startTime: '100' }, generation: 1 };
    const discovery = { target: async () => ({ socket, agent }), paneProcessId: () => 10, agentProcessId: () => 11, replySuggestionTarget: () => proof, previewConversationOwned: async () => true, validateReplySuggestionTarget: async () => true };
    const tmux = new TmuxAdapter();
    vi.spyOn(tmux, 'previewTargetMatches').mockResolvedValue(true);
    const transport = new TmuxTransport(discovery as never, tmux, {} as never);
    const identity = screensaverRuntimeIdentity(agent as never, 'output');
    run.mockResolvedValueOnce({ code: 0, stdout: ['> Current prompt', 'Older row', '\x1b[36mLatest response\x1b[0m', '', '❯ unsent draft', '⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n'), stderr: '' });

    await expect(transport.previewOutput('agent', 7, identity)).resolves.toEqual({ text: 'Older row\nLatest response', colors: [{ from: 10, to: 25, foreground: 6 }] });
  });

  // a capture completed after native process replacement cannot be published
  it('discards a preview when fresh process proof changes behind stale inventory', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const agent = { id: 'agent', transport: 'tmux' as const, placeId: 'place', kind: 'codex' as const, conversationId: '0198c777-7777-7777-8777-777777777777', recoveryProcessKey: 'process-one', pane: { paneId: '%1', socketFingerprint: socket.fingerprint } };
    const proof = { id: agent.id, kind: agent.kind, attention: 'working' as const, panePid: 10, cwd: '/example', conversationId: agent.conversationId, process: { pid: 11, startTime: '100' }, generation: 1 };
    let liveProcess = 11;
    const discovery = { target: async () => ({ socket, agent }), paneProcessId: () => 10, agentProcessId: () => 11, replySuggestionTarget: () => proof, previewConversationOwned: async () => true, validateReplySuggestionTarget: async () => liveProcess === proof.process.pid };
    const tmux = new TmuxAdapter();
    vi.spyOn(tmux, 'previewTargetMatches').mockResolvedValue(true);
    const transport = new TmuxTransport(discovery as never, tmux, {} as never);
    const identity = screensaverRuntimeIdentity(agent as never, 'output');
    run.mockImplementationOnce(async () => {
      liveProcess = 12;
      return { code: 0, stdout: '› Prompt\n• New output\n\n› Draft\n\n  model · ~/worktree', stderr: '' };
    });

    await expect(transport.previewOutput('agent', 7, identity)).resolves.toBeUndefined();
  });

  it('rejects an already-mixed stale conversation and replacement process', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const agent = { id: 'agent', transport: 'tmux' as const, placeId: 'place', kind: 'codex' as const, conversationId: '0198c777-7777-7777-8777-777777777777', recoveryProcessKey: 'process-one', pane: { paneId: '%1', socketFingerprint: socket.fingerprint } };
    const proof = { id: agent.id, kind: agent.kind, attention: 'working' as const, panePid: 10, cwd: '/example', conversationId: agent.conversationId, process: { pid: 11, startTime: '100' }, generation: 1 };
    const discovery = {
      target: async () => ({ socket, agent }),
      paneProcessId: () => 10,
      agentProcessId: () => 11,
      replySuggestionTarget: () => proof,
      previewConversationOwned: async () => false,
      validateReplySuggestionTarget: async () => true
    };
    const tmux = new TmuxAdapter();
    vi.spyOn(tmux, 'previewTargetMatches').mockResolvedValue(true);
    const transport = new TmuxTransport(discovery as never, tmux, {} as never);

    await expect(transport.previewOutput('agent', 7, screensaverRuntimeIdentity(agent as never, 'output'))).resolves.toBeUndefined();
    await expect(transport.previewAnswer('agent', screensaverRuntimeIdentity(agent as never, 'response'))).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it('withholds output and response when writer ownership disappears during the read', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const agent = { id: 'agent', transport: 'tmux' as const, placeId: 'place', kind: 'codex' as const, conversationId: '0198c777-7777-7777-8777-777777777777', recoveryProcessKey: 'process-one', pane: { paneId: '%1', socketFingerprint: socket.fingerprint } };
    const proof = { id: agent.id, kind: agent.kind, attention: 'working' as const, panePid: 10, cwd: '/example', conversationId: agent.conversationId, process: { pid: 11, startTime: '100' }, generation: 1 };
    let ownershipChecks = 0;
    const discovery = {
      target: async () => ({ socket, agent }), paneProcessId: () => 10, agentProcessId: () => 11,
      replySuggestionTarget: () => proof, previewConversationOwned: async () => ++ownershipChecks === 1,
      validateReplySuggestionTarget: async () => true, paneWorkingDirectory: () => '/example'
    };
    const tmux = new TmuxAdapter();
    vi.spyOn(tmux, 'previewTargetMatches').mockResolvedValue(true);
    const transport = new TmuxTransport(discovery as never, tmux, {} as never);
    run.mockResolvedValueOnce({ code: 0, stdout: '› Prompt\n• New output\n\n› Draft\n\n  model · ~/worktree', stderr: '' });
    await expect(transport.previewOutput('agent', 7, screensaverRuntimeIdentity(agent as never, 'output'))).resolves.toBeUndefined();
    expect(ownershipChecks).toBe(2);

    ownershipChecks = 0;
    await expect(transport.previewAnswer('agent', screensaverRuntimeIdentity(agent as never, 'response'))).resolves.toBeUndefined();
    expect(ownershipChecks).toBe(2);
  });

  it('discards a preview when the exact native process key changes during capture', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const agent = { id: 'agent', transport: 'tmux' as const, placeId: 'place', kind: 'codex' as const, conversationId: '0198c777-7777-7777-8777-777777777777', recoveryProcessKey: 'process-one', pane: { paneId: '%1', socketFingerprint: socket.fingerprint } };
    const proof = { id: agent.id, kind: agent.kind, attention: 'working' as const, panePid: 10, cwd: '/example', conversationId: agent.conversationId, process: { pid: 11, startTime: '100' }, generation: 1 };
    const discovery = { target: async () => ({ socket, agent }), paneProcessId: () => 10, agentProcessId: () => 11, replySuggestionTarget: () => proof, previewConversationOwned: async () => true, validateReplySuggestionTarget: async () => true };
    const tmux = new TmuxAdapter();
    vi.spyOn(tmux, 'previewTargetMatches').mockResolvedValue(true);
    const transport = new TmuxTransport(discovery as never, tmux, {} as never);
    const identity = screensaverRuntimeIdentity(agent as never, 'output');
    run.mockImplementationOnce(async () => {
      agent.recoveryProcessKey = 'process-two';
      return { code: 0, stdout: '› Prompt\n• New output\n\n› Draft\n\n  model · ~/worktree', stderr: '' };
    });

    await expect(transport.previewOutput('agent', 7, identity)).resolves.toBeUndefined();
  });

  it('does not capture output for an unreported native conversation', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const agent = { id: 'agent', transport: 'tmux' as const, placeId: 'place', kind: 'codex' as const, recoveryProcessKey: 'process-one', pane: { paneId: '%1', socketFingerprint: socket.fingerprint } };
    const discovery = { target: async () => ({ socket, agent }), paneProcessId: () => 10, agentProcessId: () => 11, replySuggestionTarget: () => undefined, validateReplySuggestionTarget: async () => false };
    const transport = new TmuxTransport(discovery as never, new TmuxAdapter(), {} as never);

    await expect(transport.previewOutput('agent', 7, screensaverRuntimeIdentity(agent as never, 'output'))).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  // external omx panes may have no hook report but still own a verified writer
  it('shows live output for a writer-bound unreported conversation and rejects a writer change', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const agent = { id: 'agent', transport: 'tmux' as const, kind: 'omx' as const, previewConversationId: '0198c777-7777-7777-8777-777777777777', recoveryProcessKey: 'process-one', pane: { paneId: '%1', socketFingerprint: socket.fingerprint } };
    const proof = { id: agent.id, kind: agent.kind, attention: 'working' as const, panePid: 10, cwd: '/example', previewConversationId: agent.previewConversationId, process: { pid: 11, startTime: '100' }, generation: 1 };
    const previewConversationOwned = vi.fn(async () => true);
    const discovery = { target: async () => ({ socket, agent }), paneProcessId: () => 10, agentProcessId: () => 11, replySuggestionTarget: () => proof, previewConversationOwned, validateReplySuggestionTarget: async () => true };
    const tmux = new TmuxAdapter();
    const transport = new TmuxTransport(discovery as never, tmux, {} as never);
    const identity = screensaverRuntimeIdentity(agent, 'output');
    const capture = { code: 0, stdout: '› Prompt\n• New output\n\n› Draft\n\n  model · ~/worktree', stderr: '' };
    const pane = { code: 0, stdout: '%1\t10\t\t\n', stderr: '' };
    run.mockResolvedValueOnce(capture).mockResolvedValueOnce(pane);
    await expect(transport.previewOutput(agent.id, 7, identity)).resolves.toMatchObject({ text: '• New output' });
    expect(previewConversationOwned).toHaveBeenCalledTimes(2);

    previewConversationOwned.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    run.mockResolvedValueOnce(capture).mockResolvedValueOnce(pane);
    await expect(transport.previewOutput(agent.id, 7, identity)).resolves.toBeUndefined();
    expect(screensaverRuntimeIdentity({ ...agent, previewConversationId: '0198c666-6666-7666-8666-666666666666' }, 'output')).not.toBe(identity);
  });

  it('reports the tmux session name used to distinguish internal command panes', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: "%1\t$1\trac-stack-owen-a1b2c3\t123\t/home/ubuntu/owen\tbash\tstack\t\texec /bin/bash -lc 'echo ready'\t\t\t\t\t\t1\t\t\t@7\n", stderr: '' });

    await expect(new TmuxAdapter().listPanes(socket)).resolves.toEqual([{
      paneId: '%1',
      sessionId: '$1',
      sessionName: 'rac-stack-owen-a1b2c3',
      pid: 123,
      path: '/home/ubuntu/owen',
      command: 'bash',
      title: 'stack',
      startCommand: "exec /bin/bash -lc 'echo ready'",
      consoleManaged: true,
      windowId: '@7',
      socket
    }]);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'list-panes', '-a', '-F', '#{pane_id}\t#{session_id}\t#{session_name}\t#{pane_pid}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_title}\t#{@rac_display_label}\t#{pane_start_command}\t#{@rac_attention}\t#{@rac_session}\t#{@rac_session_processes}\t#{@rac_sandboxed}\t#{@rac_question}\t#{@rac_console_managed}\t#{@rac_role}\t#{@rac_pane_name}\t#{window_id}\t#{?pane_in_mode,#{pane_mode},}\t#{@rac_place}\t#{@rac_process}\t#{@rac_review_run}\t#{pane_dead}\t#{pane_dead_status}\t#{@rac_key_binding}\t#{@rac_spawned_by}\t#{?pane_output_generation,p#{pane_output_generation},w#{window_activity}}\t#{@rac_terminal_generation}\t#{@rac_terminal_input}\t#{@rac_restart_release}\t#{@rac_worktree}'], undefined, 2_000);
  });

  it("reads a Review run pane's run id", async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '%1\t$1\talex\t123\t/worktrees/alex\tclaude\t\t🔍 Review · Correctness\t\t\t\t\t\t\t1\t\t\t@7\t\talex:/worktrees/alex\t\trun_abcdefgh1234\n', stderr: '' });
    await expect(new TmuxAdapter().listPanes(socket)).resolves.toMatchObject([{ paneId: '%1', displayLabel: '🔍 Review · Correctness', placeMark: 'alex:/worktrees/alex', reviewRun: 'run_abcdefgh1234' }]);
  });

  it("reads the Conductor that spawned a worker's pane, before the Stack process's Worktree", async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '%1\t$1\talex\t123\t/worktrees/alex\tclaude\t\t\t\t\t\t\t\t\t1\t\t\t@7\t\talex:/worktrees/alex\t\t\t0\t\t\tconductor-1\n', stderr: '' });
    const [pane] = await new TmuxAdapter().listPanes(socket);
    expect(pane).toMatchObject({ paneId: '%1', spawnedBy: 'conductor-1' });
    expect(pane).not.toHaveProperty('processWorktree');
  });

  it("reads a pane's session Place mark and marks a session by its id or one of its panes", async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '%1\t$1\talex\t123\t/srv/elsewhere\tzsh\t\t\t\t\t\t\t\t\t\tshell\t\t@7\t\talex:/worktrees/alex\n', stderr: '' });
    const adapter = new TmuxAdapter();

    await expect(adapter.listPanes(socket)).resolves.toMatchObject([{ paneId: '%1', path: '/srv/elsewhere', role: 'shell', placeMark: 'alex:/worktrees/alex' }]);

    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    await expect(adapter.markSessionPlace(socket, '$1', 'alex:/worktrees/alex')).resolves.toBe(true);
    await expect(adapter.markSessionPlace(socket, '%1', 'alex:/worktrees/alex')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'set-option', '-t', '$1', '@rac_place', 'alex:/worktrees/alex']);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'set-option', '-t', '%1', '@rac_place', 'alex:/worktrees/alex']);
    // a control character never reaches tmux
    await expect(adapter.markSessionPlace(socket, '$1', 'a\nb')).resolves.toBe(false);
  });

  // a Stack process's name is a tag on its window, so an operator's split of that window reads
  // it too; only the pane marked as the process takes it
  it("reads a Stack process pane's process name from its window tag", async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '%1\t$1\tcora\t123\t/worktrees/cora\tnode\t\t\t\t\t\t\t\t\t\tprocess\t\t@7\t\tcora:/worktrees/cora\tdev\n%2\t$1\tcora\t124\t/worktrees/cora\tzsh\t\t\t\t\t\t\t\t\t\t\t\t@7\t\tcora:/worktrees/cora\tdev\n', stderr: '' });

    const panes = await new TmuxAdapter().listPanes(socket);

    expect(panes.map(pane => [pane.paneId, pane.role, pane.processName])).toEqual([['%1', 'process', 'dev'], ['%2', undefined, undefined]]);
  });

  // a picker (tree-mode) swallows console input and is invisible in the streamed pane, so the
  // dashboard must see it; a history view is left by input itself and stays unreported
  it('reports a pane held in a mode the console cannot leave by typing', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '%2\t$1\tmain\t99\t/w\tnode\tclaude\t\t\t\t\t\t\t\t\t\t\t@3\ttree-mode\n%3\t$1\tmain\t98\t/w\tnode\tclaude\t\t\t\t\t\t\t\t\t\t\t@4\tcopy-mode\n%4\t$1\tmain\t97\t/w\tnode\tclaude\t\t\t\t\t\t\t\t\t\t\t@5\t\n', stderr: '' });

    const panes = await new TmuxAdapter().listPanes(socket);

    expect(panes.map(pane => [pane.paneId, pane.paneMode])).toEqual([['%2', 'tree-mode'], ['%3', undefined], ['%4', undefined]]);
  });

  it('leaves every pane mode on one exact pane', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };

    await expect(new TmuxAdapter().exitPaneMode(socket, '%2')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'copy-mode', '-q', '-t', '%2']);
    // never pass an unchecked target to tmux
    run.mockClear();
    await expect(new TmuxAdapter().exitPaneMode(socket, 'main:1')).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('reads the mode that holds a pane, ignoring history views', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '1\ttree-mode\n', stderr: '' });
    await expect(new TmuxAdapter().heldPaneMode(socket, '%2')).resolves.toBe('tree-mode');
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%2', '#{pane_in_mode}\t#{pane_mode}']);
    run.mockResolvedValueOnce({ code: 0, stdout: '1\tcopy-mode\n', stderr: '' });
    await expect(new TmuxAdapter().heldPaneMode(socket, '%2')).resolves.toBeUndefined();
    run.mockResolvedValueOnce({ code: 0, stdout: '0\t\n', stderr: '' });
    await expect(new TmuxAdapter().heldPaneMode(socket, '%2')).resolves.toBeUndefined();
  });

  it('reads the reported session proof and Inline question payload from pane options', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '%2\t$1\tmain\t99\t/w\tnode\tclaude\t\t\tquestion\t11111111-2222-4333-8444-555555555555\t11111111-2222-4333-8444-555555555555|456:100\t\tZXlKaGIgcGF5bG9hZA==\t\n', stderr: '' });

    await expect(new TmuxAdapter().listPanes(socket)).resolves.toEqual([{
      paneId: '%2', sessionId: '$1', sessionName: 'main', pid: 99, path: '/w', command: 'node', title: 'claude',
      reportedAttention: 'question', reportedSession: '11111111-2222-4333-8444-555555555555',
      reportedSessionProcesses: '11111111-2222-4333-8444-555555555555|456:100', reportedQuestion: 'ZXlKaGIgcGF5bG9hZA==', socket,
    }]);
  });

  it('labels one exact server-owned pane', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };

    await expect(new TmuxAdapter().label(socket, '%1', 'Update Advisor v4 2222222')).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%1', '@rac_display_label', 'Update Advisor v4 2222222']);
  });

  it('unsets every reported-state option on one exact pane', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };

    await expect(new TmuxAdapter().unsetReportedState(socket, '%1')).resolves.toBe(true);

    for (const option of ['@rac_attention', '@rac_session', '@rac_session_processes', '@rac_sandboxed', '@rac_question', '@rac_spawned_by']) {
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%1', '-u', option]);
    }
    // never touches the server-owned display label
    expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%1', '-u', '@rac_display_label']);
    expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%1', '-u', '@rac_console_managed']);
  });

  it('refuses to unset reported state for an unsafe pane coordinate', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    await expect(new TmuxAdapter().unsetReportedState(socket, 'not-a-pane')).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  // arm and submit only after the adapter's existing pane-mode safety check
  it('uses the adapter-owned binary for an atomic Claude arm and submit batch', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    vi.stubEnv('RAC_TMUX_BIN', '/configured/tmux');
    try {
      run.mockResolvedValueOnce({ code: 0, stdout: '0\t\n', stderr: '' });
      await expect(new TmuxAdapter().armAndSendKeys(socket, '%1', 'synthetic-arm', ['Enter'])).resolves.toBe(true);
      expect(run.mock.calls).toEqual([
        ['/configured/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{pane_in_mode}\t#{pane_mode}']],
        ['/configured/tmux', ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%1', '@rac_calendar_arm', 'synthetic-arm', ';', 'send-keys', '-t', '%1', 'Enter']]
      ]);
    } finally { vi.unstubAllEnvs(); }
  });

  // unrelated selectors must reject the arm as well as its submit key
  it('does not arm or submit into an unsupported pane mode', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '1\tclock-mode\n', stderr: '' });
    await expect(new TmuxAdapter().armAndSendKeys(socket, '%1', 'synthetic-arm', ['Enter'])).resolves.toBe(false);
    expect(run).toHaveBeenCalledOnce();
  });

  // invalid coordinates and empty submission cannot publish an otherwise valid arm
  it.each([['bad-pane', ['Enter'] as const], ['%1', [] as const]])('rejects armed input for %s with keys %j', async (pane, keys) => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    await expect(new TmuxAdapter().armAndSendKeys(socket, pane, 'synthetic-arm', keys)).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  // surface an atomic tmux rejection to the prompt lifecycle rather than claiming receipt
  it('returns false when the guarded arm batch fails', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '0\t\n', stderr: '' });
    run.mockResolvedValueOnce({ code: 1, stdout: '', stderr: '' });
    await expect(new TmuxAdapter().armAndSendKeys(socket, '%1', 'synthetic-arm', ['Enter'])).resolves.toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
  });

  // reject malformed arm data before invoking the process boundary
  it.each(['', 'arm with spaces', 'a'.repeat(16_385)])('refuses invalid arm data %#', async arm => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    await expect(new TmuxAdapter().armAndSendKeys(socket, '%1', arm, ['Enter'])).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('sends an Adapter key sequence one send-keys invocation per key', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '0\t\n', stderr: '' });

    await expect(new TmuxAdapter().sendKeys(socket, '%1', ['Down', 'Down', 'Enter'])).resolves.toBe(true);

    expect(run.mock.calls).toEqual([
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{pane_in_mode}\t#{pane_mode}']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-t', '%1', 'Down']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-t', '%1', 'Down']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-t', '%1', 'Enter']],
    ]);
  });

  it('waits after Escape so a following key is not read as a Meta chord', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let escapeAt = 0;
    let ctrlCAt = 0;
    run.mockImplementation((_binary: string, args: string[]) => {
      // report a normal pane to the input guard
      if (args.includes('display-message')) return { code: 0, stdout: '0\t\n', stderr: '' };
      if (args.at(-1) === 'Escape') escapeAt = performance.now();
      if (args.at(-1) === 'C-c') ctrlCAt = performance.now();
      return { code: 0, stdout: '', stderr: '' };
    });

    await expect(new TmuxAdapter().sendKeys(socket, '%1', ['Escape', 'C-c'])).resolves.toBe(true);

    expect(run.mock.calls.filter(call => (call[1] as string[]).includes('send-keys')).map(call => (call[1] as string[]).at(-1))).toEqual(['Escape', 'C-c']);
    expect(ctrlCAt - escapeAt).toBeGreaterThanOrEqual(100);
  });

  // recover one exact prompt pane from a shared history view
  it('cancels view mode before sending one Adapter key', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '1\tview-mode\n', stderr: '' });

    await expect(new TmuxAdapter().sendKeys(socket, '%1', ['Enter'])).resolves.toBe(true);

    expect(run.mock.calls).toEqual([
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{pane_in_mode}\t#{pane_mode}']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-X', '-t', '%1', 'cancel']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-t', '%1', 'Enter']]
    ]);
  });

  // preserve unrelated tmux selectors
  it('does not send Adapter keys into an unsupported pane mode', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '1\tclock-mode\n', stderr: '' });

    await expect(new TmuxAdapter().sendKeys(socket, '%1', ['Enter'])).resolves.toBe(false);

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('refuses to send keys for an unsafe pane coordinate or an empty sequence', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    await expect(new TmuxAdapter().sendKeys(socket, 'bad', ['Enter'])).resolves.toBe(false);
    await expect(new TmuxAdapter().sendKeys(socket, '%1', [])).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('writes a console-owned attention state only for a known state word', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

    await expect(new TmuxAdapter().setReportedAttention(socket, '%1', 'finished')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%1', '@rac_attention', 'finished']);

    run.mockClear();
    await expect(new TmuxAdapter().setReportedAttention(socket, '%1', 'bogus' as never)).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('reads the pane dimensions and the attached clients in one tmux query', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '220\t86\t220\t80\n', stderr: '' });

    await expect(new TmuxAdapter().size(socket, '%1')).resolves.toEqual({ cols: 220, rows: 80, window: { cols: 220, rows: 86 } });

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', [
      '-S', '/tmp/tmux',
      'display-message', '-p', '-t', '%1', '#{window_width}\t#{window_height}\t#{pane_width}\t#{pane_height}',
      ';',
      'list-clients', '-t', '%1', '-F', '#{client_width}\t#{client_height}\t#{client_flags}\t#{status}'
    ]);
  });

  it('limits the pane to the smallest attached client beneath its status line and companion panes', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    // window 200x50 with 6 rows of companion panes; a 100x30 terminal with one
    // status line and a 140x40 terminal with two
    run.mockResolvedValueOnce({ code: 0, stdout: '200\t50\t200\t44\n100\t30\tattached,focused,UTF-8\ton\n140\t40\tattached,UTF-8\t2\n', stderr: '' });

    await expect(new TmuxAdapter().size(socket, '%1')).resolves.toEqual({ cols: 200, rows: 44, window: { cols: 200, rows: 50 }, clientLimit: { cols: 100, rows: 23 } });
  });

  it('skips the clients tmux skips when sizing a window', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    // an unsized control-mode client, a suspended client, and an ignore-size
    // client next to an ordinary 120x40 terminal
    run.mockResolvedValueOnce({ code: 0, stdout: '200\t50\t200\t50\n0\t0\tattached,control-mode,UTF-8\ton\n90\t20\tattached,suspended,UTF-8\ton\n80\t24\tattached,ignore-size,UTF-8\ton\n120\t40\tattached,UTF-8\ton\n', stderr: '' });

    await expect(new TmuxAdapter().size(socket, '%1')).resolves.toEqual({ cols: 200, rows: 50, window: { cols: 200, rows: 50 }, clientLimit: { cols: 120, rows: 39 } });
  });

  it('drops a control-mode client even when it has published a size', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    // the console's own control client (attaches with control-mode + ignore-size) can
    // report a phantom 80x24; only the real 120x40 terminal should bound the pane
    run.mockResolvedValueOnce({ code: 0, stdout: '200\t50\t200\t50\n80\t24\tattached,control-mode,ignore-size,UTF-8\toff\n120\t40\tattached,UTF-8\ton\n', stderr: '' });

    await expect(new TmuxAdapter().size(socket, '%1')).resolves.toEqual({ cols: 200, rows: 50, window: { cols: 200, rows: 50 }, clientLimit: { cols: 120, rows: 39 } });
  });

  it('does not let a lone control-mode client clamp the pane', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    // only the console's control client is attached, reporting a phantom 80x24; the
    // pane must not be clamped to it, so no client limit is reported
    run.mockResolvedValueOnce({ code: 0, stdout: '200\t50\t200\t50\n80\t24\tattached,control-mode,ignore-size,UTF-8\toff\n', stderr: '' });

    await expect(new TmuxAdapter().size(socket, '%1')).resolves.toEqual({ cols: 200, rows: 50, window: { cols: 200, rows: 50 } });
  });

  it('reports a pane that an attached terminal has grown past the request bound', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    // after the console hands the window back to tmux, a 600-column terminal sizes it
    run.mockResolvedValueOnce({ code: 0, stdout: '600\t100\t600\t100\n600\t101\tattached,focused,UTF-8\ton\n', stderr: '' });

    await expect(new TmuxAdapter().size(socket, '%1')).resolves.toEqual({ cols: 600, rows: 100, window: { cols: 600, rows: 100 }, clientLimit: { cols: 600, rows: 100 } });
  });

  it('honours an ignore-size client when it is the only one attached', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '200\t50\t200\t50\n80\t24\tattached,ignore-size,UTF-8\toff\n', stderr: '' });

    await expect(new TmuxAdapter().size(socket, '%1')).resolves.toEqual({ cols: 200, rows: 50, window: { cols: 200, rows: 50 }, clientLimit: { cols: 80, rows: 24 } });
  });

  it('hands the window size back to tmux when the console stops viewing a pane', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };

    await expect(new TmuxAdapter().unpinWindowSize(socket, '%1')).resolves.toBe(true);
    await expect(new TmuxAdapter().unpinWindowSize(socket, '@3')).resolves.toBe(true);
    await expect(new TmuxAdapter().unpinWindowSize(socket, 'main')).resolves.toBe(false);

    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'set-option', '-w', '-t', '%1', '-u', 'window-size']);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'set-option', '-w', '-t', '@3', '-u', 'window-size']);
  });

  it('closes the entire replaced session so companion HUD panes do not linger', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };

    await expect(new TmuxAdapter().closeSession(socket, '$1')).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'kill-session', '-t', '$1']);
  });

  it('terminates only a validated numeric host pid through the tmux server', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const adapter = new TmuxAdapter();

    await expect(adapter.terminateHostProcess(socket, 4321)).resolves.toBe(true);
    await expect(adapter.terminateHostProcess(socket, Number.NaN)).resolves.toBe(false);

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'run-shell', 'kill -TERM -- 4321']);
  });

  it('neutralizes tmux format expansion so a run-shell command reaches the shell literally', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const adapter = new TmuxAdapter();
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

    // tmux format-expands a run-shell argument before executing it; a `#(…)` in an
    // agent-controlled path (a teardown's `cd -- '<workspace>'`) would otherwise run
    // as a shell substitution. Doubling `#` makes tmux collapse it back to a literal.
    await expect(adapter.runShell(socket, "cd -- '/tmp/x/#(id>/tmp/pwned)' && eval 'rm -f x'")).resolves.toBe(true);
    await expect(adapter.runShell(socket, '')).resolves.toBe(false);
    await expect(adapter.runShell(socket, 'ok\0nul')).resolves.toBe(false);

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'run-shell', "cd -- '/tmp/x/##(id>/tmp/pwned)' && eval 'rm -f x'"]);
  });

  it('captures only the requested visible history window and resizes the pane for the active client', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run
      .mockResolvedValueOnce({ code: 0, stdout: 'old\ncurrent\n', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '120\t36\t120\t36\n', stderr: '' });

    await expect(new TmuxAdapter().captureWindow(socket, '%1', 2)).resolves.toEqual({ text: 'old\x1b[49m\ncurrent\x1b[49m', older: false });
    await expect(new TmuxAdapter().resize(socket, '%1', 120, 36)).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'capture-pane', '-e', '-p', '-t', '%1', '-S', '-5000']);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{window_width}\t#{window_height}\t#{pane_width}\t#{pane_height}']);
    expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['resize-window']));
  });

  it('accounts for companion panes when matching the browser output height', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run
      .mockResolvedValueOnce({ code: 0, stdout: '120\t45\t120\t36\n', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '160\t59\t160\t50\n', stderr: '' });

    await expect(new TmuxAdapter().resize(socket, '%1', 160, 50)).resolves.toBe(true);

    expect(run.mock.calls).toEqual([
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{window_width}\t#{window_height}\t#{pane_width}\t#{pane_height}']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'resize-window', '-t', '%1', '-x', '160', '-y', '59']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'resize-pane', '-t', '%1', '-x', '160', '-y', '50']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{window_width}\t#{window_height}\t#{pane_width}\t#{pane_height}']]
    ]);
  });

  it('corrects a successful tmux resize that was still clamped by a tiled layout', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run
      .mockResolvedValueOnce({ code: 0, stdout: '120\t45\t120\t36\n', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '160\t59\t160\t48\n', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '160\t61\t160\t50\n', stderr: '' });

    await expect(new TmuxAdapter().resize(socket, '%1', 160, 50)).resolves.toBe(true);

    expect(run.mock.calls.slice(4)).toEqual([
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'resize-window', '-t', '%1', '-x', '160', '-y', '61']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'resize-pane', '-t', '%1', '-x', '160', '-y', '50']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{window_width}\t#{window_height}\t#{pane_width}\t#{pane_height}']]
    ]);
  });

  it('moves unused rows above a short capture so the frame stays bottom aligned', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValue({ code: 0, stdout: 'first\nsecond\n\n\n', stderr: '' });

    await expect(new TmuxAdapter().captureWindow(socket, '%1', 4)).resolves.toEqual({
      text: '\x1b[49m\n\x1b[49m\nfirst\x1b[49m\nsecond\x1b[49m',
      older: false
    });
  });

  it('sends literal input without attaching or resizing the tmux session', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '0\t\n', stderr: '' });

    await expect(new TmuxAdapter().input(socket, '%1', '\x1b[A')).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-l', '-t', '%1', '\x1b[A']);
  });

  it('sends Ctrl+C as an explicit tmux key', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '0\t\n', stderr: '' });

    await expect(new TmuxAdapter().input(socket, '%1', '\x03')).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-t', '%1', 'C-c']);
  });

  it('submits terminal-mode commands with tmux’s Enter key', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '0\t\n', stderr: '' });

    await expect(new TmuxAdapter().input(socket, '%1', '! git s\r')).resolves.toBe(true);

    expect(run.mock.calls.slice(-2)).toEqual([
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-l', '-t', '%1', '! git s']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-t', '%1', 'Enter']]
    ]);
  });

  it('serializes browser input so Enter cannot overtake command text', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    run.mockImplementation(async (_binary: string, args: string[]) => {
      // hold the first pane-mode read
      if (run.mock.calls.length === 1) await firstPending;
      return { code: 0, stdout: args.includes('display-message') ? '0\t\n' : '', stderr: '' };
    });
    const adapter = new TmuxAdapter();

    const inputs = [
      adapter.input(socket, '%1', '!'),
      adapter.input(socket, '%1', ' git status'),
      adapter.input(socket, '%1', '\r')
    ];

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    releaseFirst();
    await expect(Promise.all(inputs)).resolves.toEqual([true, true, true]);
    expect(run.mock.calls).toEqual([
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{pane_in_mode}\t#{pane_mode}']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-l', '-t', '%1', '!']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{pane_in_mode}\t#{pane_mode}']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-l', '-t', '%1', ' git status']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'display-message', '-p', '-t', '%1', '#{pane_in_mode}\t#{pane_mode}']],
      ['/usr/bin/tmux', ['-S', '/tmp/tmux', 'send-keys', '-t', '%1', 'Enter']]
    ]);
  });
});

describe('TmuxAdapter prompt history', () => {
  it('includes the latest completed prompt even when it is outside the visible page', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: '› summarize this repository\n• Working\noutput that is no longer visible\nlatest output\n', stderr: '' });

    await expect(new TmuxAdapter().captureWindow(socket, '%1', 2)).resolves.toEqual({ text: 'output that is no longer visible\x1b[49m\nlatest output\x1b[49m', older: true, lastPrompt: 'summarize this repository', latestAgentMessage: '• Working\noutput that is no longer visible\nlatest output' });
  });

  it('captures the complete latest agent message when its question choices exceed the viewport', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const history = ['older output', '› choose a deployment target', '', '• Checking environments', '', 'Where should OMX deploy?', '› 1. Staging', '  2. Production', '  3. Preview', '  4. Cancel', ''].join('\n');
    run.mockResolvedValueOnce({ code: 0, stdout: history, stderr: '' });

    expect(latestAgentMessageFromHistory(history)).toBe('• Checking environments\n\nWhere should OMX deploy?\n› 1. Staging\n  2. Production\n  3. Preview\n  4. Cancel');
    await expect(new TmuxAdapter().captureWindow(socket, '%1', 3)).resolves.toMatchObject({
      text: '  2. Production\x1b[49m\n  3. Preview\x1b[49m\n  4. Cancel\x1b[49m',
      latestAgentMessage: '• Checking environments\n\nWhere should OMX deploy?\n› 1. Staging\n  2. Production\n  3. Preview\n  4. Cancel'
    });
  });

  it('retains the selected first multi-select answer', () => {
    const history = ['› choose cleanup targets', '', 'Which targets should be cleaned?', '› [x] 1. Build output', '  [ ] 2. Test cache', '  [ ] 3. None', ''].join('\n');

    expect(latestAgentMessageFromHistory(history)).toBe('Which targets should be cleaned?\n› [x] 1. Build output\n  [ ] 2. Test cache\n  [ ] 3. None');
  });

  it('retains the cyan selected first answer without treating it as a prompt', () => {
    const history = [
      '› switch from Sendgrid to SES',
      '',
      'Which From address should Auth0 use for verification and account emails?',
      '› \x1b[38;5;6m1. noreply@ferry.fyi (Recommended)\x1b[39m',
      '  2. ansel@santosa.family',
      '  3. admin@whidbey.fyi',
      '  4. None of the above',
      ''
    ].join('\n');

    expect(latestAgentMessageFromHistory(history)).toBe([
      'Which From address should Auth0 use for verification and account emails?',
      '› 1. noreply@ferry.fyi (Recommended)',
      '  2. ansel@santosa.family',
      '  3. admin@whidbey.fyi',
      '  4. None of the above'
    ].join('\n'));
  });

  it('includes a completed assistant response and marks it when it is longer than the viewport', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const response = ['• Summary', '', '  - First detail', '  - Second detail', '  - Third detail', '─ Worked for 5s', '', '› Implement {feature}', ''];
    run.mockResolvedValueOnce({ code: 0, stdout: response.join('\n'), stderr: '' });

    await expect(new TmuxAdapter().captureWindow(socket, '%1', 3)).resolves.toMatchObject({
      latestAssistantMessage: 'Summary\n\n- First detail\n- Second detail\n- Third detail',
      latestAssistantMessageOverflows: true
    });
  });

  // recognize the timestamped footer used by the update advisor
  it.each(['42s', '5m 29s', '1h 2m 3s'])('captures advisor completion with a %s timestamped footer', async duration => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const history = [
      '› Review the pending update',
      '',
      '• Questions 1/1 answered',
      '  • Is the review sufficient?',
      '    answer: Review is sufficient (Recommended)',
      '',
      '• Review complete. No host-local changes are required.',
      '',
      '  The upgrade remains pending in the update modal.',
      '',
      `\x1b[2m  Worked for ${duration} • 08:01\x1b[0m`,
      '',
      '› Ask Codex to do anything',
      '',
      '  GPT-6.1-Sol xhigh fast · ~/project · main',
      ''
    ].join('\n');
    const text = 'Review complete. No host-local changes are required.\n\nThe upgrade remains pending in the update modal.';
    expect(latestCompletedAssistantTurn(history)).toEqual({ prompt: 'Review the pending update', text, rows: 3 });
    run.mockResolvedValueOnce({ code: 0, stdout: history, stderr: '' });
    await expect(new TmuxAdapter().captureWindow(socket, '%1', 24)).resolves.toMatchObject({ latestAssistantMessage: text, latestAssistantMessageOverflows: false });
  });

  // never reuse timestamped guidance after the advisor resumes work
  it('rejects timestamped completion when a later response is still active', () => {
    const history = ['› Review update', '', '• Review complete', '', '\x1b[2m  Worked for 5m 29s • 08:01\x1b[0m', '', '› Check rollback', '', '• Checking rollback', ''].join('\n');

    expect(latestCompletedAssistantTurn(history)).toBeUndefined();
  });

  // ordinary elapsed-time prose is not a completion signal
  it.each(['  Worked for 5m 29s on the review', '  Worked for 5m 29s', '  Worked for a while • 08:01', '  Worked for 5m 29s • 08:01'])('ignores non-footer text: %s', line => {
    const history = ['› Review update', '', '• Still reviewing', '', line, ''].join('\n');

    expect(latestCompletedAssistantTurn(history)).toBeUndefined();
  });

  it('turns green inline highlights into Markdown code without formatting links', () => {
    const history = [
      '• Run \x1b[38;5;6mpnpm test\x1b[39m, then inspect \x1b[36mconfig.json\x1b[39m.',
      '  Open \x1b[4m\x1b[38;5;6mhttps://example.com/results\x1b[0m for the report.',
      '─ Worked for 3s',
      ''
    ].join('\n');

    expect(latestCompletedAssistantMessage(history)?.text).toBe('Run `pnpm test`, then inspect `config.json`.\nOpen https://example.com/results for the report.');
  });

  // parse untimed completion dividers
  it('extracts a completed assistant response without a timing label', () => {
    const history = [
      '› Give guidance',
      '',
      '• Checking local patterns',
      '────────',
      '',
      '• ## Recommendation',
      '',
      '  Keep feature boundaries cohesive.',
      '────────',
      '',
      '• Model changed to gpt-5.6-sol xhigh',
      '',
      '› Implement {feature}',
      ''
    ].join('\n');

    expect(latestCompletedAssistantMessage(history)?.text).toBe('## Recommendation\n\nKeep feature boundaries cohesive.');
  });

  // prefer the newest structural completion style
  it('selects a newer untimed completion after an older timed completion', () => {
    const history = [
      '› Old prompt',
      '',
      '• Old final answer',
      '─ Worked for 1s',
      '',
      '› New prompt',
      '',
      '• New final answer',
      '────────',
      ''
    ].join('\n');

    expect(latestCompletedAssistantTurn(history)).toMatchObject({ prompt: 'New prompt', text: 'New final answer' });
  });

  // reject stale answers after a newer turn begins
  it('does not attach an untimed completion to a newer active prompt', () => {
    const history = [
      '› Old prompt',
      '',
      '• Old final answer',
      '────────',
      '',
      '› New prompt',
      '',
      '• Still working',
      ''
    ].join('\n');

    expect(latestCompletedAssistantTurn(history)).toBeUndefined();
  });

  // associate selected choices with their original prompt
  it('skips numbered and multi-select choices while matching the completed turn', () => {
    const history = [
      '› Original request',
      '',
      '• Choose the implementation scope',
      '› 1. Focused change',
      '  2. Broader refactor',
      '› [x] 1. Include validation',
      '  [ ] 2. Skip validation',
      '',
      '• Final answer',
      '',
      '  Completed the focused change.',
      '────────',
      ''
    ].join('\n');

    expect(latestCompletedAssistantTurn(history)).toMatchObject({ prompt: 'Original request', text: 'Final answer\n\nCompleted the focused change.' });
  });

  it('includes a completed assistant response that fits in the viewport without marking it as overflowing', async () => {
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    run.mockResolvedValueOnce({ code: 0, stdout: ['• Summary', '  One detail', '  Another detail', '─ Worked for 2s', ''].join('\n'), stderr: '' });

    await expect(new TmuxAdapter().captureWindow(socket, '%1', 3)).resolves.toMatchObject({
      latestAssistantMessage: 'Summary\nOne detail\nAnother detail',
      latestAssistantMessageOverflows: false
    });
  });

  it('does not report the previous completion after a newer response starts', () => {
    const history = ['• Previous response', '─ Worked for 2s', '', '› New request', '', '• Working on it', ''].join('\n');

    expect(latestCompletedAssistantMessage(history)).toBeUndefined();
  });
});

describe('TmuxAdapter Console shells', () => {
  const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
  beforeEach(() => { run.mockReset(); run.mockResolvedValue({ code: 0, stdout: '', stderr: '' }); });

  it('renamePaneName writes the name option, and an empty name unsets it', async () => {
    await expect(new TmuxAdapter().renamePaneName(socket, '%3', 'build')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith(expect.any(String), ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%3', '@rac_pane_name', 'build']);
    run.mockClear();
    await expect(new TmuxAdapter().renamePaneName(socket, '%3', '')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith(expect.any(String), ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%3', '-u', '@rac_pane_name']);
  });

  it('renamePaneName rejects an invalid pane, an over-long name, and control characters without touching tmux', async () => {
    await expect(new TmuxAdapter().renamePaneName(socket, 'nope', 'x')).resolves.toBe(false);
    await expect(new TmuxAdapter().renamePaneName(socket, '%3', 'a'.repeat(121))).resolves.toBe(false);
    await expect(new TmuxAdapter().renamePaneName(socket, '%3', 'a\nb')).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('markConsoleShell sets @rac_role=shell then @rac_pane_name', async () => {
    await expect(new TmuxAdapter().markConsoleShell(socket, '%3', 'build')).resolves.toBe(true);
    expect(run.mock.calls.map(call => call[1])).toEqual([
      ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%3', '@rac_role', 'shell'],
      ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%3', '@rac_pane_name', 'build']
    ]);
  });

  it('createConsoleShellWindow opens a detached window, returns the pane id, and marks it', async () => {
    run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%7' : '', stderr: '' }));
    await expect(new TmuxAdapter().createConsoleShellWindow(socket, '$1', '/repo', ['/usr/bin/zsh', '-l'], 'build')).resolves.toBe('%7');
    expect(run).toHaveBeenCalledWith(expect.any(String), ['-S', '/tmp/tmux', 'new-window', '-d', '-t', '$1', '-c', '/repo', '-P', '-F', '#{pane_id}', '--', '/usr/bin/zsh', '-l']);
    expect(run).toHaveBeenCalledWith(expect.any(String), ['-S', '/tmp/tmux', 'set-option', '-p', '-t', '%7', '@rac_role', 'shell']);
  });

  // tmux format-expands a start directory, and a checkout path is agent-controlled
  it('createConsoleShellWindow passes a hostile directory to tmux as a literal', async () => {
    run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%7' : '', stderr: '' }));
    await expect(new TmuxAdapter().createConsoleShellWindow(socket, '$1', '/repo/x#(touch pwned)', ['/usr/bin/zsh', '-l'], 'build')).resolves.toBe('%7');
    expect(run).toHaveBeenCalledWith(expect.any(String), ['-S', '/tmp/tmux', 'new-window', '-d', '-t', '$1', '-c', '/repo/x##(touch pwned)', '-P', '-F', '#{pane_id}', '--', '/usr/bin/zsh', '-l']);
  });

  it('createConsoleShellWindow ends the pane and reports failure when the markers cannot be set', async () => {
    // new-window succeeds but the marking set-option fails: the unmarked shell must be killed so
    // a later Launch never adopts it
    run.mockImplementation(async (_bin: string, args: string[]) => {
      if (args.includes('new-window')) return { code: 0, stdout: '%7', stderr: '' };
      if (args.includes('set-option')) return { code: 1, stdout: '', stderr: 'nope' };
      return { code: 0, stdout: '', stderr: '' };
    });
    await expect(new TmuxAdapter().createConsoleShellWindow(socket, '$1', '/repo', ['/usr/bin/zsh', '-l'], '')).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledWith(expect.any(String), ['-S', '/tmp/tmux', 'kill-pane', '-t', '%7']);
  });
});
