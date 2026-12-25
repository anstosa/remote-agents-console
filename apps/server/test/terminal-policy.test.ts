import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { DiscoveryService, ProcSocketFinder } from '../src/discovery/service.js';
import { LaunchService } from '../src/launch/service.js';
import { run } from '../src/tmux/command.js';
import { TmuxAdapter } from '../src/tmux/adapter.js';
import { TmuxTransport } from '../src/transports/tmux.js';
import { testConfig } from './helpers/config.js';

import { pendingOmxQuestion } from '../src/adapters/omx-questions.js';

import { describe, expect, it, vi } from 'vitest';
import { parseTerminalReceipt, terminalAgentId, terminalReceiptMatches, encodeTerminalReceipt } from '../src/launch/terminal-policy.js';

// use real-shaped opaque selectors without touching a live terminal
const receipt = {
  generation: 'x'.repeat(24), kind: 'omx' as const, socket: 's'.repeat(22), pane: '%5', panePid: 10,
  server: { pid: 3, startTime: '8' }, leader: { pid: 15, startTime: '11' },
  recipient: { pid: 20, startTime: '12' }
};

describe('managed Terminal launch receipt', () => {
  // the same physical labels on another fresh launch may not share the old queue
  it('uses a distinct durable id for each admitted launch but keeps legacy ids', () => {
    expect(terminalAgentId('socket', '%1')).toBe('socket:%1');
    expect(terminalAgentId('socket', '%1', 'x'.repeat(24))).not.toBe(terminalAgentId('socket', '%1', 'y'.repeat(24)));
  });

  // read back durable evidence independently from console-memory launch state
  it('round trips an exact private receipt but not a pending or malformed mark', () => {
    expect(parseTerminalReceipt(encodeTerminalReceipt(receipt))).toEqual(receipt);
    expect(parseTerminalReceipt(receipt.generation)).toBeUndefined();
    expect(parseTerminalReceipt(encodeTerminalReceipt({ ...receipt, recipient: { pid: 20, startTime: 'bad' } }))).toBeUndefined();
  });

  // the same pane and wrapper cannot transfer queued input to a replacement child
  it('requires the same server, leader, and foreground birth in the same socket and pane', () => {
    expect(terminalReceiptMatches(receipt, receipt)).toBe(true);
    expect(terminalReceiptMatches(receipt, { ...receipt, recipient: { pid: 20, startTime: '13' } })).toBe(false);
    expect(terminalReceiptMatches(receipt, { ...receipt, server: { pid: 3, startTime: '9' } })).toBe(false);
    expect(terminalReceiptMatches(receipt, { ...receipt, leader: { pid: 15, startTime: '14' } })).toBe(false);
    expect(terminalReceiptMatches(receipt, { ...receipt, pane: '%6' })).toBe(false);
  });
});

// isolate bridge-style launches from the operator's live tmux server and agents
describe.skipIf(!existsSync('/usr/bin/tmux') || process.platform !== 'linux')('admitted Terminal lifetimes', () => {
  // exercise the actual launcher, durable discovery readback and exact foreground guard
  it.each(['codex', 'omx'] as const)('binds a launched %s recipient and refuses its same-pane replacement', async kind => {
    const root = await mkdtemp(join(tmpdir(), 'rac-terminal-policy-'));
    const socket = join(root, 'default');
    const command = join(root, 'codex');
    const shellHome = join(root, 'home');
    const omx = join(root, 'omx');
    const entry = join(root, 'omx.js');
    const received = join(root, 'received');
    const replacement = join(root, 'replacement');
    const rendererReceived = join(root, 'renderer-received');
    vi.stubEnv('RAC_HOST_TMUX_DIR', root);
    vi.stubEnv('RAC_TMUX_BIN', '/usr/bin/tmux');
    vi.stubEnv('RAC_HOST_PROC', '/proc');
    vi.stubEnv('RAC_HOST_INTERACTIVE_SHELL', '/bin/bash');
    vi.stubEnv('RAC_HOST_PATH', '/usr/bin:/bin');
    try {
      await mkdir(shellHome);
      await writeFile(command, `#!/bin/bash\nwhile IFS= read -r line; do printf '%s\\n' "$line" >> "${received}"; done\n`, { mode: 0o700 });
      // an omx launcher must prove the codex child, not just its own stable pid
      await writeFile(omx, `#!/bin/bash\nexec "${process.execPath}" "${entry}" "$@"\n`, { mode: 0o700 });
      await writeFile(entry, `const { spawn } = require('node:child_process');
const { existsSync, appendFileSync } = require('node:fs');
if (process.argv[2] === 'question') {
  process.stdin.setRawMode(true);
  process.stdin.on('data', chunk => appendFileSync(${JSON.stringify(rendererReceived)}, chunk));
  return;
}
let child = spawn(${JSON.stringify(command)}, { stdio: 'inherit' });
const timer = setInterval(() => {
  if (!existsSync(${JSON.stringify(replacement)})) return;
  clearInterval(timer);
  child.once('exit', () => {
    child = spawn(${JSON.stringify(command)}, { stdio: 'inherit' });
    child.on('exit', () => process.exit());
  });
  child.kill();
}, 10);`);
      // start a fresh server with no user config or unrelated sessions
      expect((await run('/usr/bin/tmux', ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'sentinel', 'sleep', '30'])).code).toBe(0);
      const config = testConfig({ launchHome: shellHome, scratchDirectory: root, adapters: { [kind]: { program: kind === 'omx' ? omx : command, transport: 'tmux', args: [], env: {}, launchable: true } } });
      const finder = new ProcSocketFinder();
      const tmux = new TmuxAdapter();
      const launch = new LaunchService(config, finder, tmux);
      expect(await launch.launchHome(kind)).toBe(true);
      const discovery = new DiscoveryService(finder, tmux, undefined, undefined, config.adapters);
      const agentId = await vi.waitFor(async () => {
        const agent = (await discovery.refresh(true)).find(candidate => candidate.kind === kind);
        expect(agent).toBeDefined();
        expect(agent?.manualInputOnly).toBeUndefined();
        return agent!.id;
      }, { timeout: 6_000 });
      const target = await discovery.target(agentId);
      expect(target?.terminalInput).toBeDefined();
      expect(agentId).toBe(terminalAgentId(target!.socket.fingerprint, target!.agent.pane.paneId, target!.terminalInput!.generation));
      expect(await discovery.terminalInputCurrent(target!.socket, target!.terminalInput!)).toBe(true);

      // a restarted console uses the persisted lifetime even with Transcript selected
      const restarted = new DiscoveryService(finder, new TmuxAdapter());
      const retained = await restarted.target(agentId, true);
      expect(retained?.terminalInput).toEqual(target?.terminalInput);
      expect(retained?.agent.manualInputOnly).toBeUndefined();

      // managed reset reaches the original terminal under its real paste and submit guards
      const transport = new TmuxTransport(restarted, tmux, { begin: () => () => {}, busy: () => false, version: () => 0 } as never);
      expect(await transport.newConversation(agentId)).toBe(true);

      // prove the dedicated renderer before forwarding only an explicit operator answer
      if (kind === 'omx') {
        const sourcePane = target!.agent.pane.paneId;
        const stateRoot = join(root, '.omx', 'state', 'questions');
        await mkdir(stateRoot, { recursive: true });
        const path = join(stateRoot, 'question-one.json');
        const question = 'Which fixture choice?';
        const options = ['First', 'Second'];
        // start an unrelated pane as a negative question-file coordinate
        const unrelated = (await run('/usr/bin/tmux', ['-S', socket, 'split-window', '-d', '-P', '-F', '#{pane_id}', '-t', sourcePane, 'cat'])).stdout.trim();
        // write the exact fixture event exposed by the old omx pending question provider
        const writeQuestion = async (pane: string, recordId = 'question-one') => await writeFile(path, JSON.stringify({
          kind: 'omx.question/v1', question_id: recordId, status: 'pending', question, options: options.map(label => ({ label })),
          renderer: { target: pane, return_target: sourcePane }
        }));
        await writeQuestion(unrelated);
        const questionId = (await pendingOmxQuestion(root, sourcePane))!.id;
        expect(await transport.answer(agentId, questionId, 0, true)).toBe(false);
        const renderer = (await run('/usr/bin/tmux', ['-S', socket, 'split-window', '-d', '-P', '-F', '#{pane_id}', '-t', sourcePane,
          '-e', `OMX_QUESTION_RETURN_TARGET=${sourcePane}`, '--', process.execPath, entry, 'question', '--ui', '--state-path', path])).stdout.trim();
        await writeQuestion(renderer);
        await vi.waitFor(async () => expect(await tmux.omxQuestionRenderer(target!.socket, renderer, target!.terminalInput!,
          target!.agent.pane.sessionId.slice(target!.socket.fingerprint.length + 1), path)).toBeDefined());
        expect(await transport.answer(agentId, questionId, 1, true)).toBe(true);
        await vi.waitFor(async () => expect(await readFile(rendererReceived, 'utf8')).toBe('2'));
        // an identical-looking successor must never receive the earlier operator choice
        await writeQuestion(renderer, 'question-successor');
        expect(await transport.answer(agentId, questionId, 0, true)).toBe(false);
        const nextId = (await pendingOmxQuestion(root, sourcePane))!.id;
        expect(nextId).not.toBe(questionId);
        expect(await readFile(rendererReceived, 'utf8')).toBe('2');
        expect(await transport.answer(agentId, nextId, 0, true)).toBe(true);
        await vi.waitFor(async () => expect(await readFile(rendererReceived, 'utf8')).toBe('21'));
        await rm(path);
        expect(await transport.answer(agentId, questionId, 0, true)).toBe(false);

        // a stable wrapper cannot authorize submit after its child changes between paste and enter
        await vi.waitFor(async () => expect(await readFile(received, 'utf8')).toContain('/new'));
        const paste = tmux.pastePrompt.bind(tmux);
        const before = await readFile(received, 'utf8');
        const changed = vi.spyOn(tmux, 'pastePrompt').mockImplementationOnce(async (...args) => {
          expect(await paste(...args)).toBe(true);
          await writeFile(replacement, '');
          await vi.waitFor(async () => expect(await restarted.terminalInputCurrent(target!.socket, target!.terminalInput!)).toBe(false));
          return true;
        });
        expect(await transport.rename(agentId, 'successor must not submit')).toBe('stuck');
        changed.mockRestore();
        expect(await readFile(received, 'utf8')).toBe(before);
      } else {
        const pane = target!.agent.pane.paneId;
        expect((await run('/usr/bin/tmux', ['-S', socket, 'respawn-pane', '-k', '-t', pane, '--', command])).code).toBe(0);
      }
      await vi.waitFor(async () => expect(await restarted.terminalInputCurrent(target!.socket, target!.terminalInput!)).toBe(false));
      await vi.waitFor(async () => expect((await restarted.target(agentId, true))?.agent.manualInputOnly).toBe(true));
      expect(await transport.newConversation(agentId)).toBe(false);
      await expect(transport.deliver(agentId, 'queued for predecessor', [], { durable: true }, () => {})).resolves.toEqual({ status: 'held' });
      // fresh discovery must not route a generation's cancel or close to the successor
      const pane = target!.agent.pane.paneId;
      expect((await run('/usr/bin/tmux', ['-S', socket, 'set-option', '-p', '-t', pane, '@rac_attention', 'working'])).code).toBe(0);
      expect((await restarted.target(agentId, true))?.agent.attention).toBe('working');
      const send = vi.spyOn(tmux, 'sendKeys');
      const close = vi.spyOn(tmux, 'close');
      const closeRestart = vi.spyOn(tmux, 'closePaneForRestart');
      expect(await transport.interrupt(agentId)).toBe('unavailable');
      expect(await transport.close(agentId)).toBe(false);
      // same-pane idle snapshots must not turn a failed receipt into a safe restart
      expect((await run('/usr/bin/tmux', ['-S', socket, 'set-option', '-p', '-t', pane, '@rac_attention', 'finished'])).code).toBe(0);
      const successor = await restarted.target(agentId, true);
      expect(successor?.agent.manualInputOnly).toBe(true);
      expect(await transport.close(agentId, successor!)).toBe(false);
      expect(await transport.close(agentId, target!)).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(closeRestart).not.toHaveBeenCalled();
      expect((await run('/usr/bin/tmux', ['-S', socket, 'display-message', '-p', '-t', pane, '#{pane_id}'])).stdout.trim()).toBe(pane);
    } finally {
      await run('/usr/bin/tmux', ['-S', socket, 'kill-server']).catch(() => undefined);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);
});
