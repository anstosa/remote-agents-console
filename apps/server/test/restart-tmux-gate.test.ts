import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { Dispatches } from '../src/conductor/dispatches.js';
import { DiscoveryService } from '../src/discovery/service.js';
import { GoogleCalendarLifecycle } from '../src/google-calendar/lifecycle.js';
import { IntegrationPolicyService } from '../src/integrations/policy/service.js';
import { LaunchService } from '../src/launch/service.js';
import { terminalAgentId, terminalProcessBirth } from '../src/launch/terminal-policy.js';
import { adhocScratchPlace } from '../src/places/places.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { PromptOperationLedger } from '../src/prompts/operations.js';
import { QueuedPromptService, promptScope, type RestartTmuxReceipt } from '../src/prompts/queue.js';
import { PromptService } from '../src/prompts/service.js';
import { TmuxAdapter } from '../src/tmux/adapter.js';
import { run } from '../src/tmux/command.js';
import { testConfig, testWorktree } from './helpers/config.js';

const conversation = '0198c333-3333-7333-8333-333333333333';
const choice = { kind: 'claude', security: {}, optionsRevision: 'prepared' } as const;
const source = 'source';
const sender = { from: 'fixture-sender' };
const intent = { from: promptScope(source), restartToken: 'source-fixture' };

// launch only a synthetic command inside the test's isolated tmux server
async function gateFixture() {
  const root = await mkdtemp(join(tmpdir(), 'rac-restart-tmux-gate-'));
  const socket = join(root, 'default');
  const marker = join(root, 'native-started');
  const program = join(root, 'native-fixture');
  await writeFile(program, `#!/bin/sh\nprintf 'started\\n' > '${marker}'\nexec /bin/sleep 30\n`, { mode: 0o700 });
  vi.stubEnv('RAC_HOST_TMUX_DIR', root);
  vi.stubEnv('RAC_HOST_TMUX_SOURCE', root);
  vi.stubEnv('RAC_HOST_REPOSITORY', root);
  vi.stubEnv('RAC_ADAPTER_FILES_DIR', join(root, '.data', 'adapters'));
  vi.stubEnv('RAC_HOST_PROC', '/proc');
  vi.stubEnv('RAC_TMUX_BIN', '/usr/bin/tmux');
  vi.stubEnv('RAC_HOST_INTERACTIVE_SHELL', '/bin/bash');
  const adapters = { claude: { program, args: [], env: {}, transport: 'tmux' as const, launchable: true } };
  const place = adhocScratchPlace(root);
  const worktree = testWorktree({ path: root });
  const config = testConfig({ adapters, launchHome: root });
  const launch = new LaunchService(config, undefined, undefined, undefined, undefined, () => [worktree]);
  const queueFile = join(root, 'queue.json');
  const historyFile = join(root, 'history.json');
  const dispatchFile = join(root, 'dispatch.json');
  const calendarFile = join(root, 'calendar.json');
  const queue = new QueuedPromptService(queueFile);
  const history = new PromptHistoryService(historyFile);
  const report = vi.fn(async () => undefined);
  const dispatches = new Dispatches({ file: dispatchFile, submit: report, queued: id => queue.list(promptScope(id)),
    history: (id, entryId, promptId) => history.findDispatchEntry(promptScope(id), entryId, promptId), inFlight: () => undefined, notify: () => undefined });
  const calendarSignal = vi.fn(async () => undefined);
  const calendar = new GoogleCalendarLifecycle({ file: calendarFile,
    sink: { admit: async () => true, signal: calendarSignal }, labels: async () => ({ worktree: 'Restart fixture', agent: 'Claude' }) });
  const retained = (await queue.enqueue(intent.from, 'Retain this exact prompt through restart', [], undefined, sender))!;
  const saved = (await history.record(intent.from, 'Keep the earlier prompt history'))!;
  await dispatches.queued(source, retained.id, sender);
  await calendar.admit({ id: retained.id, agentId: source, kind: 'claude', submittedAt: retained.createdAt });
  // freeze all four durable owners before launching the fixture replacement
  expect(await queue.reserveRestartHandover(intent, [saved.id], [retained.id])).toBe(true);
  return { root, socket, marker, config, place, worktree, launch, queueFile, queue, retained, historyFile, history,
    saved, dispatchFile, dispatches, report, calendarFile, calendar, calendarSignal };
}

// clean up only the exact synthetic server made by the fixture
async function cleanup(root: string, socket: string) {
  await run('/usr/bin/tmux', ['-S', socket, 'kill-server']).catch(() => undefined);
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}

// a physical pane keeps its id after respawn but loses the birth of the launch-owned process
it('guards prompt writes and cleanup against an actual tmux respawn', async () => {
  const { root, socket, place, launch } = await gateFixture();
  const tmux = new TmuxAdapter();
  try {
    const observed = await launch.observeLaunch(() => launch.launchAt(place, 'claude'));
    expect(observed.launched).toBe(true);
    const receipt = observed.receipt!;
    const original = receipt.pane!;
    await expect(receipt.current()).resolves.toBe(true);
    // a guarded option carries literal text through tmux's nested command parser
    const label = 'Review "quoted" $HOME path\\fixture;';
    await expect(tmux.label(original.socket, original.paneId, label, original, receipt.current)).resolves.toBe(true);
    expect((await run('/usr/bin/tmux', ['-S', socket, 'show-options', '-p', '-v', '-t', original.paneId, '@rac_display_label'])).stdout).toBe(`${label}\n`);
    // validate the guarded command batch on the still-owned pane
    await expect(tmux.armAndSendKeys(original.socket, original.paneId, 'owned', ['Enter'], { authorize: receipt.current, launchPane: original })).resolves.toBe(true);
    expect((await run('/usr/bin/tmux', ['-S', socket, 'show-options', '-p', '-v', '-t', original.paneId, '@rac_calendar_arm'])).stdout.trim()).toBe('owned');
    // respawn only this test's pane, then try writing and closing with its old receipt
    expect((await run('/usr/bin/tmux', ['-S', socket, 'respawn-pane', '-k', '-t', original.paneId, '/bin/cat'])).code).toBe(0);
    const current = await run('/usr/bin/tmux', ['-S', socket, 'display-message', '-p', '-t', original.paneId, '#{pane_pid}']);
    expect(Number(current.stdout.trim())).not.toBe(original.pane.pid);
    await expect(tmux.pastePrompt(original.socket, original.paneId, 'rac-test', 'private test prompt', undefined, original)).resolves.toBe(false);
    await expect(tmux.closeLaunchedPane(original)).resolves.toBe(false);
    await expect(tmux.capture(original.socket, original.paneId)).resolves.not.toContain('private test prompt');
    expect((await run('/usr/bin/tmux', ['-S', socket, 'display-message', '-p', '-t', original.paneId, '#{pane_pid}'])).stdout).toBe(current.stdout);
  } finally { await cleanup(root, socket); }
}, 15_000);

// force metadata failure on the original pane and on a same-id replacement
it.each([false, true])('rolls back a failed review setup only while it owns the pane (respawn=%s)', async respawn => {
  const { root, socket, worktree, launch } = await gateFixture();
  const metadata = launch as unknown as { markReviewRun(socketPath: string | undefined, pane: string, review: { runId: string; label: string }): Promise<boolean> };
  const markReviewRun = metadata.markReviewRun.bind(metadata);
  let target: string | undefined;
  let previous: string | undefined;
  let replacement: string | undefined;
  // inspect real tmux state at the start of metadata configuration
  const mark = vi.spyOn(metadata, 'markReviewRun').mockImplementationOnce(async (...args) => {
    target = args[1];
    // keep the pane id but replace the process before applying any Review option
    if (respawn) {
      previous = (await run('/usr/bin/tmux', ['-S', socket, 'display-message', '-p', '-t', target, '#{pane_pid}'])).stdout;
      await run('/usr/bin/tmux', ['-S', socket, 'respawn-pane', '-k', '-t', target, '/bin/cat']);
      replacement = (await run('/usr/bin/tmux', ['-S', socket, 'display-message', '-p', '-t', target, '#{pane_pid}'])).stdout;
      await markReviewRun(...args);
    }
    return false;
  });
  try {
    const status = await launch.observeLaunch(() => launch.launchReviewRun(worktree.id, 'claude', {
      runId: 'review-fixture', label: 'Review fixture', extraArgs: [], replacedFlags: new Map()
    }));
    expect(status.launched).toBe(false);
    expect(mark).toHaveBeenCalledOnce();
    const current = await run('/usr/bin/tmux', ['-S', socket, 'display-message', '-p', '-t', target!, '#{pane_pid}']);
    // an observed replacement keeps both its process and its own blank Review options
    if (respawn) {
      expect(previous?.trim()).toMatch(/^\d+$/u);
      expect(replacement?.trim()).toMatch(/^\d+$/u);
      expect(replacement).not.toBe(previous);
      expect(current.stdout).toBe(replacement);
      const options = await run('/usr/bin/tmux', ['-S', socket, 'show-options', '-p', '-t', target!]);
      expect(options.stdout).not.toMatch(/@rac_review_run|@rac_display_label|@rac_console_managed/u);
    } else expect(current.code).not.toBe(0);
  } finally { await cleanup(root, socket); }
}, 15_000);

// prove both configured and scratch entry points stage a real shell before native startup
it.each([
  { location: 'worktree', pause: 'preparation' },
  { location: 'worktree', pause: 'first store move' },
  { location: 'scratch', pause: 'binding' }
] as const)('fences an actual $location restart at $pause', async ({ location, pause }) => {
  const { root, socket, marker, place, worktree, launch, queueFile, queue, retained, historyFile, history,
    saved, dispatchFile, dispatches, report, calendarFile, calendar, calendarSignal } = await gateFixture();
  const entered = Promise.withResolvers<{ agentId: string; receipt: RestartTmuxReceipt }>();
  const binding = Promise.withResolvers<void>();
  // pause the real launch immediately before the durable queue binding
  const bind = async (agentId: string, receipt?: RestartTmuxReceipt): Promise<boolean> => {
    expect(receipt).toBeDefined();
    entered.resolve({ agentId, receipt: receipt! });
    await binding.promise;
    return await queue.bindRestartHandover(intent, promptScope(agentId), receipt);
  };
  const resumed = location === 'worktree' ? launch.resumeConversation(worktree.id, conversation, 'claude', choice, undefined, bind)
    : launch.resumeScratch(place, conversation, choice, async () => true, undefined, bind);
  try {
    const { agentId, receipt } = await Promise.race([entered.promise, resumed.then(result => { throw new Error(`restart refused before binding: ${JSON.stringify(result)}`); })]);
    expect(await launch.restartPaneCurrent(receipt, false)).toBe(true);
    expect(await launch.restartPaneCurrent(receipt)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect((await new QueuedPromptService(queueFile).pendingHandover(intent.from))?.to).toBeUndefined();
    // retain synthetic terminal output if the released command exits unexpectedly
    await run('/usr/bin/tmux', ['-S', socket, 'set-option', '-p', '-t', receipt.paneId, 'remain-on-exit', 'on']);
    // a durable conflict at the destination refuses this startup
    if (location === 'scratch') expect(await queue.reserveRestartHandover({ from: promptScope(agentId), restartToken: 'competing-fixture' }, [], [])).toBe(true);
    binding.resolve();
    // a refused binding kills the staged pane without running its command
    if (location === 'scratch') {
      await expect(resumed).resolves.toEqual({ sourceClosed: true });
      expect(existsSync(marker)).toBe(false);
      expect(await launch.restartPaneCurrent(receipt)).toBe(false);
      expect((await queue.pendingHandover(intent.from))?.to).toBeUndefined();
      return;
    }
    await expect(resumed).resolves.toBe(true);
    await expect(new QueuedPromptService(queueFile).pendingHandover(intent.from)).resolves.toMatchObject({ to: promptScope(agentId), tmux: receipt });
    await vi.waitFor(async () => {
      const capture = await run('/usr/bin/tmux', ['-S', socket, 'capture-pane', '-p', '-t', receipt.paneId]);
      expect(existsSync(marker), capture.stdout.trim()).toBe(true);
    });
    expect(await launch.restartPaneCurrent(receipt)).toBe(true);
    const tmux = new TmuxAdapter();
    const sent = vi.spyOn(tmux, 'sendKeys');
    const pasted = vi.spyOn(tmux, 'pastePrompt');
    const discovery = new DiscoveryService(undefined, tmux, {
      // recognize the synthetic claude pane without running a real native agent
      recognizeAgent: async pid => {
        const birth = await terminalProcessBirth(pid);
        return birth === undefined ? undefined : { ...birth, kind: 'claude', wrapped: false };
      }
    });
    const verify = vi.fn(async (expected: RestartTmuxReceipt) => await launch.restartPaneCurrent(expected));
    const operations = new PromptOperationLedger(join(root, 'operations.json'));
    const policy = new IntegrationPolicyService(join(root, 'policy.json'));
    // reopen either journal with real discovery and private prompt stores
    const openPrompts = (queued: QueuedPromptService) => {
      const prompts = new PromptService(discovery, tmux, history, queued, undefined, undefined, undefined, undefined,
        calendar, undefined, undefined, undefined, { operations, policy, verifyRestartDestination: verify });
      prompts.useDispatches(dispatches);
      return prompts;
    };
    const original = await discovery.target(agentId, true);
    expect(original?.agent.pane.paneId).toBe(receipt.paneId);
    expect(original?.terminalGeneration).toBeUndefined();
    const enteredMove = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const late = pause === 'first store move';
    // hold the selected real persistence method before its first write
    const waitAtBoundary = async () => {
      enteredMove.resolve();
      await proceed.promise;
    };
    // the first owner-store move follows the final lifetime verification
    if (late) {
      const move = queue.moveScope.bind(queue);
      vi.spyOn(queue, 'moveScope').mockImplementationOnce(async (...args) => {
        await waitAtBoundary();
        return await move(...args);
      });
    } else {
      const prepare = queue.prepareHandover.bind(queue);
      vi.spyOn(queue, 'prepareHandover').mockImplementationOnce(async (...args) => {
        await waitAtBoundary();
        return await prepare(...args);
      });
    }
    const prompts = openPrompts(queue);
    const transfer = prompts.handOver(source, agentId);
    const physical = terminalAgentId(receipt.socket, receipt.paneId);
    try {
      await Promise.race([enteredMove.promise, transfer.then(result => { throw new Error(`transfer ended before pause: ${result}`); })]);
      expect(verify.mock.calls).toEqual(late ? [[receipt], [receipt]] : [[receipt]]);
      await expect(Promise.all(verify.mock.results.map(result => result.value))).resolves.toEqual(late ? [true, true] : [true]);
      await expect(queue.next(intent.from)).resolves.toEqual(retained);
      await expect(queue.list(promptScope(agentId))).resolves.toEqual([]);
      // the respawn keeps its pane and old option but never takes the admitted scope
      const respawn = await run('/usr/bin/tmux', ['-S', socket, 'respawn-pane', '-k', '-t', receipt.paneId, '/bin/sleep', '30']);
      expect(respawn.code).toBe(0);
      const priorGeneration = await run('/usr/bin/tmux', ['-S', socket, 'display-message', '-p', '-t', receipt.paneId, '#{@rac_terminal_generation}']);
      expect(priorGeneration.stdout.trim()).toBe(receipt.generation);
      expect(await launch.restartPaneCurrent(receipt)).toBe(false);
      expect(await discovery.target(agentId, true)).toBeUndefined();
      const successor = await discovery.target(physical, true);
      expect(successor?.agent.id).toBe(physical);
      proceed.resolve();
      await expect(transfer).resolves.toBe(late);
      await prompts.observe(successor!.agent);
      const owner = late ? agentId : source;
      const other = late ? source : agentId;
      const persistedQueue = new QueuedPromptService(queueFile);
      const persistedHistory = new PromptHistoryService(historyFile);
      await expect(persistedQueue.next(promptScope(owner))).resolves.toEqual(retained);
      await expect(persistedQueue.list(promptScope(other))).resolves.toEqual([]);
      await expect(persistedQueue.list(promptScope(physical))).resolves.toEqual([]);
      await expect(persistedHistory.list(promptScope(owner))).resolves.toEqual([saved]);
      await expect(persistedHistory.list(promptScope(other))).resolves.toEqual([]);
      await expect(persistedHistory.list(promptScope(physical))).resolves.toEqual([]);
      expect(JSON.parse(await readFile(dispatchFile, 'utf8'))).toEqual([expect.objectContaining({ promptId: retained.id, from: sender.from, to: owner })]);
      expect(JSON.parse(await readFile(calendarFile, 'utf8')).records).toEqual([expect.objectContaining({ id: retained.id, agentId: owner, admitted: true })]);
      expect(await persistedQueue.pendingHandover(intent.from)).toEqual(late ? undefined : expect.objectContaining({ to: promptScope(agentId), tmux: receipt }));
      // legacy receipts address a reused pane even when they contain the old birth
      if (!late) {
        for (const legacyReceipt of [undefined, receipt]) {
          const legacyFile = join(root, legacyReceipt === undefined ? 'id-only-queue.json' : 'physical-queue.json');
          const legacy = new QueuedPromptService(legacyFile);
          const legacyIntent = { from: promptScope('legacy-source'), restartToken: 'legacy-fixture' };
          const legacyPrompt = await legacy.enqueue(legacyIntent.from, 'Legacy receipt uses the physical pane scope');
          expect(await legacy.reserveRestartHandover(legacyIntent, [], [])).toBe(true);
          expect(await legacy.bindRestartHandover(legacyIntent, promptScope(physical), legacyReceipt)).toBe(true);
          const reopened = new QueuedPromptService(legacyFile);
          const moved = vi.spyOn(reopened, 'moveScope');
          await openPrompts(reopened).observe(successor!.agent);
          expect(moved).not.toHaveBeenCalled();
          await expect(reopened.pendingHandover(legacyIntent.from)).resolves.toMatchObject({ to: promptScope(physical), ...(legacyReceipt === undefined ? {} : { tmux: legacyReceipt }) });
          await expect(reopened.next(legacyIntent.from)).resolves.toEqual(legacyPrompt);
          await expect(reopened.list(promptScope(physical))).resolves.toEqual([]);
        }
      }
      expect(sent).not.toHaveBeenCalled();
      expect(pasted).not.toHaveBeenCalled();
      expect(report).not.toHaveBeenCalled();
      expect(calendarSignal).not.toHaveBeenCalled();
    } finally {
      proceed.resolve();
      await transfer.catch(() => undefined);
    }
  } finally {
    binding.resolve();
    await resumed.catch(() => undefined);
    await cleanup(root, socket);
  }
});

// a separate controller can exit after binding without releasing the original gate
it('keeps a committed binding staged across controller interruption', async () => {
  const { root, socket, marker, config, place, launch, queueFile } = await gateFixture();
  const serviceUrl = new URL('../src/launch/service.ts', import.meta.url).href;
  const queueUrl = new URL('../src/prompts/queue.ts', import.meta.url).href;
  const worker = `import { LaunchService } from ${JSON.stringify(serviceUrl)};
    import { QueuedPromptService, promptScope } from ${JSON.stringify(queueUrl)};
    const service = new LaunchService(${JSON.stringify(config)});
    const queue = new QueuedPromptService(${JSON.stringify(queueFile)});
    const result = await service.resumeScratch(${JSON.stringify(place)}, ${JSON.stringify(conversation)}, ${JSON.stringify(choice)}, async () => true, undefined, async (id, receipt) => {
      if (!await queue.bindRestartHandover(${JSON.stringify(intent)}, promptScope(id), receipt)) return false;
      process.exit(0);
    });
    throw new Error('controller refused before interruption: ' + JSON.stringify(result));`;
  try {
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', worker], { timeout: 8_000 });
    const receipt = (await new QueuedPromptService(queueFile).pendingHandover(intent.from))?.tmux;
    expect(receipt).toBeDefined();
    expect(await launch.restartPaneCurrent(receipt!, false)).toBe(true);
    expect(await launch.restartPaneCurrent(receipt!)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  } finally { await cleanup(root, socket); }
}, 15_000);
