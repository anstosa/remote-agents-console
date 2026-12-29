import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { hostPiRuntime, verifyHostPiNode, hostHolderRuntime, verifyHostNode, observerConfiguration, run } = vi.hoisted(() => ({ hostPiRuntime: vi.fn(), verifyHostPiNode: vi.fn(), hostHolderRuntime: vi.fn(), verifyHostNode: vi.fn(), observerConfiguration: vi.fn(), run: vi.fn() }));
// mock only the process spawner; keep the module's other helpers real
vi.mock('../src/tmux/command.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/tmux/command.js')>()), run }));
vi.mock('../src/adapters/pi-runtime.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/adapters/pi-runtime.js')>()), hostPiRuntime, verifyHostPiNode }));
vi.mock('../src/adapters/host-runtime.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/adapters/host-runtime.js')>()), hostHolderRuntime, verifyHostNode }));
vi.mock('../src/reply-suggestions/claude-observer.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/reply-suggestions/claude-observer.js')>()), claudeReplyObserverConfiguration: observerConfiguration }));

import { existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LaunchService, composeCommand, composeLaunch, expandCommand, expandHomeCommand, scratchLabel, withoutFlags, type TmuxSession } from '../src/launch/service.js';
import { restartTerminalAgentId, terminalProcessBirth } from '../src/launch/terminal-policy.js';
import { atPlace, inWorktree, reviewRunAgent } from '../src/launch/wait.js';
import { mcpDisableArgs, reviewReplacedFlags as replacedFlags } from '../src/review-runs/launch-args.js';
import { reviewRunsFor, type ReviewAgentKind } from '../src/review-runs/kinds.js';
import type { ReviewRunSettings } from '../src/adapters/types.js';
import { hostCommand, interactiveShellBootstrap, interactiveShellPath } from '../src/tmux/interactive-shell.js';
import { startNamedReplacementSession, worktreeSessionName } from '../src/tmux/session-name.js';
import { terminalColorFallbackArgv } from '../src/tmux/terminal-colors.js';
import type { SocketRef, Worktree } from '../src/domain/models.js';
import { testConfig, testProject, testWorktree } from './helpers/config.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { buildApp } from '../src/app.js';
import { ProcSocketFinder } from '../src/discovery/service.js';
import { WorktreeLaunchStore } from '../src/worktrees/store.js';
import { LaunchOptionsError, LaunchOptionsService } from '../src/launch/options.js';
import { stated } from './helpers/agent.js';
import { worktreePlace } from '../src/places/places.js';
import { fileOperations, pathRefusal, sessionPolicy, type SandboxPolicy } from '../src/adapters/pi-sandbox.js';
import { commandWindows } from '../src/watches/commands.js';
import { codexAdapter } from '../src/adapters/codex.js';
import { claudeAdapter } from '../src/adapters/claude.js';
import { responseUrlEnvironment } from '../src/adapters/response-urls.js';
import { CodexAccountService } from '../src/accounts/service.js';

// a kind's interactive Review run arguments and dropped flags, from its Adapter
const reviewRunArgs = (kind: ReviewAgentKind, run: ReviewRunSettings & { readDirectory?: string }) => reviewRunsFor(kind).interactive.args(run);
const reviewReplacedFlags = (kind: ReviewAgentKind, run: ReviewRunSettings) => replacedFlags(reviewRunsFor(kind).interactive, run);
const codexMcp = reviewRunsFor('codex').interactive.mcp!;


// worktrees are discovered and launched through a configured Adapter now; the legacy
// per-worktree `command`/`resumeCommand` launch path is retired, so a worktree launch
// needs `adapters.codex`. The discovered worktree reaches the service through the
// `discoveredWorktrees` provider (its 6th constructor argument), not config.
const codexProgram = '/usr/local/bin/codex';
const codex = { adapters: { codex: { program: codexProgram, args: [] as string[], env: {}, launchable: true } }, projects: [] } as never;
// pane-oriented launch tests explicitly select the terminal transport
const tmuxAgent = { adapters: { claude: { transport: 'tmux', program: codexProgram, args: [] as string[], env: {}, launchable: true } }, projects: [] } as never;
const cora = (over: Partial<Worktree> = {}) => testWorktree({ id: 'cora', projectId: 'proj', label: 'Cora', path: '/worktrees/cora', hostPath: '/home/ubuntu/cora', pinned: false, ...over });

const codexBin = process.env.RAC_CODEX_BIN;
const hostTmuxDirectory = process.env.RAC_HOST_TMUX_DIR;
const hostRepository = process.env.RAC_HOST_REPOSITORY;
const hostCodexBin = process.env.RAC_HOST_CODEX_BIN;
const hostNodeBin = process.env.RAC_HOST_NODE_BIN;
const hostInteractiveShell = process.env.RAC_HOST_INTERACTIVE_SHELL;
const hostPath = process.env.RAC_HOST_PATH;
const adapterFilesDir = process.env.RAC_ADAPTER_FILES_DIR;
const processHome = process.env.HOME;
const tempDirs: string[] = [];
// default external tmux operations to success
beforeEach(async () => {
  hostPiRuntime.mockReset(); hostPiRuntime.mockReturnValue(undefined); verifyHostPiNode.mockReset(); verifyHostPiNode.mockResolvedValue('b'.repeat(64)); hostHolderRuntime.mockReset(); hostHolderRuntime.mockReturnValue(undefined); verifyHostNode.mockReset(); verifyHostNode.mockResolvedValue('c'.repeat(64)); observerConfiguration.mockReset(); observerConfiguration.mockReturnValue(undefined); run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
  // pane-launch fixtures need a private renderer root for Claude's tmux settings
  const root = await mkdtemp(join(tmpdir(), 'rac-launch-adapters-'));
  tempDirs.push(root);
  process.env.RAC_HOST_REPOSITORY = root;
  process.env.RAC_ADAPTER_FILES_DIR = join(root, '.data', 'adapters');
});
afterEach(async () => {
  run.mockReset();
  // restore process-wide launch overrides
  if (codexBin === undefined) delete process.env.RAC_CODEX_BIN;
  else process.env.RAC_CODEX_BIN = codexBin;
  if (hostTmuxDirectory === undefined) delete process.env.RAC_HOST_TMUX_DIR;
  else process.env.RAC_HOST_TMUX_DIR = hostTmuxDirectory;
  if (hostRepository === undefined) delete process.env.RAC_HOST_REPOSITORY;
  else process.env.RAC_HOST_REPOSITORY = hostRepository;
  if (hostCodexBin === undefined) delete process.env.RAC_HOST_CODEX_BIN;
  else process.env.RAC_HOST_CODEX_BIN = hostCodexBin;
  // keep host runtime overrides isolated between cases
  if (hostNodeBin === undefined) delete process.env.RAC_HOST_NODE_BIN;
  else process.env.RAC_HOST_NODE_BIN = hostNodeBin;
  if (hostInteractiveShell === undefined) delete process.env.RAC_HOST_INTERACTIVE_SHELL;
  else process.env.RAC_HOST_INTERACTIVE_SHELL = hostInteractiveShell;
  if (hostPath === undefined) delete process.env.RAC_HOST_PATH;
  else process.env.RAC_HOST_PATH = hostPath;
  if (adapterFilesDir === undefined) delete process.env.RAC_ADAPTER_FILES_DIR;
  else process.env.RAC_ADAPTER_FILES_DIR = adapterFilesDir;
  if (processHome === undefined) delete process.env.HOME;
  else process.env.HOME = processHome;
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('LaunchService', () => {
  // exercise browser worktree preflight and the real service's session selection together
  it.each(['live', 'closed', 'moved', 'unrelated outage'] as const)('launches with a %s session observation while dashboard enrichment is pending', async prior => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const sockets = vi.spyOn(ProcSocketFinder.prototype, 'find').mockResolvedValue([socket]);
    const worktree = cora({ hostPath: '/host/account/repo' });
    const sibling = stated({ id: 'prior', home: worktree.identity, placeId: worktree.id, worktreeId: worktree.id, kind: 'claude', pane: { paneId: '%1', socketFingerprint: socket.fingerprint, sessionId: 'socket:$1' } });
    const stillLive = prior === 'live' || prior === 'unrelated outage';
    const session = stillLive ? '$1' : '$2';
    const replacement = stated({ id: 'new', home: worktree.identity, worktreeId: worktree.id, kind: 'claude', pane: { paneId: '%9', socketFingerprint: socket.fingerprint, sessionId: `socket:${session}` } });
    const selector = `%9:${process.pid}:${process.pid}`;
    const enrichment = Promise.withResolvers<void>();
    let spawned = false;
    run.mockImplementation(async (_binary: string, args: string[]) => {
      // report the coordinates tmux supplies for the newly created window
      if (args.includes('new-window')) {
        spawned = true;
        return { code: 0, stdout: `${selector}\t${socket.path}\n`, stderr: '' };
      }
      // prove the same created pane at readiness handoff
      if (args.includes('display-message') && args.includes('%9')) return { code: 0, stdout: `${selector}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const census = () => ({ agents: spawned ? [sibling, replacement] : [sibling], generation: 1, projects: [], places: [], ...(prior === 'unrelated outage' ? { tmuxOutage: { unavailableSockets: 1 } } : {}) });
    const app = await buildApp(testConfig({ adapters: (tmuxAgent as { adapters: ReturnType<typeof testConfig>['adapters'] }).adapters }), {
      auth: await testAuthService(),
      worktreeStore: new WorktreeLaunchStore({ file: join(process.env.RAC_HOST_REPOSITORY!, 'launch-profiles.json') }),
      discovery: {
        worktreesNow: () => [worktree], launchAgents: async () => census(),
        // block any accidental dependency on Git, question or answer enrichment
        dashboard: async () => { await enrichment.promise; return census(); },
        // a disappeared or moved agent cannot supply a session to join
        snapshotTarget: async () => prior === 'closed' ? undefined : { socket, agent: stillLive ? sibling : { ...sibling, placeId: 'other' } }
      } as never,
      // offer a marked shell when the candidate agent no longer owns the Place
      tmux: {
        listPanes: async () => [{ ...sibling.pane, sessionId: '$2', paneId: '%2', placeMark: worktree.id, role: 'shell', socket, path: worktree.hostPath, command: 'bash' }],
        // accept metadata only for the synthetic pane returned by new-window
        setLaunchedPaneOption: async (expected: { paneId: string }) => expected.paneId === '%9'
      } as never
    });
    try {
      const headers = await authenticatedHeaders(app);
      const received = vi.fn();
      const request = app.inject({ method: 'POST', url: '/api/worktrees/cora/launch', headers, payload: { kind: 'claude' } }).then(received);
      // require the complete launch receipt before unblocking any dashboard
      await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 201 })));
      await request;
      expect(received.mock.calls[0]![0].json()).toEqual({ agentId: replacement.id });
      const window = run.mock.calls.find(call => (call[1] as string[]).includes('new-window'))?.[1] as string[];
      expect(window.slice(0, 6)).toEqual(['-S', socket.path, 'new-window', '-d', '-t', session]);
    } finally {
      enrichment.resolve();
      sockets.mockRestore();
      await app.close();
    }
  }, 15_000);

  // final option admission follows the real launch service's later session lookup
  it.each(['scratch', 'project', 'worktree'] as const)('refuses a stale %s choice before spawning after session lookup', async target => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const sockets = vi.spyOn(ProcSocketFinder.prototype, 'find').mockResolvedValue([socket]);
    const root = process.env.RAC_HOST_REPOSITORY!;
    const directory = testProject({ id: 'notes', path: root, identity: root, mode: 'directory' });
    const worktree = cora({ path: root, identity: root, hostPath: root });
    const config = testConfig({ scratchDirectory: root, projects: [directory], agentsResumeFirstConversation: false, adapters: (tmuxAgent as { adapters: ReturnType<typeof testConfig>['adapters'] }).adapters });
    const options = new LaunchOptionsService(config.adapters, { capabilities: async () => ({}) });
    const inSessionLookup = Promise.withResolvers<void>();
    const releaseLookup = Promise.withResolvers<void>();
    let stale = false;
    let censuses = 0;
    const revalidate = options.revalidate.bind(options);
    // simulate the prepared options being withdrawn after resolution begins
    vi.spyOn(options, 'revalidate').mockImplementation(async (choice, context) => {
      if (stale) throw new LaunchOptionsError(409, 'launch_options_stale');
      return await revalidate(choice, context);
    });
    const dashboard = { agents: [], generation: 1, places: [], projects: [] };
    const app = await buildApp(config, {
      auth: await testAuthService(), launchOptions: options,
      worktreeStore: new WorktreeLaunchStore({ file: join(root, 'launch-profiles.json') }),
      discovery: {
        worktreesNow: () => [worktree], projectsNow: () => [directory], dashboard: async () => dashboard,
        // hold only the real LaunchService session callback after the first census
        launchAgents: async () => {
          // expose invalidation while resolving the destination session
          if (++censuses === 2) { inSessionLookup.resolve(); await releaseLookup.promise; }
          return dashboard;
        }
      } as never,
      tmux: { listPanes: async () => [] } as never
    });
    try {
      const headers = await authenticatedHeaders(app);
      const url = target === 'scratch' ? '/api/agents/launch' : target === 'project' ? '/api/projects/notes/launch' : '/api/worktrees/cora/launch';
      const pending = app.inject({ method: 'POST', url, headers, payload: { kind: 'claude' } });
      expect(await Promise.race([inSessionLookup.promise, pending])).toBeUndefined();
      stale = true;
      releaseLookup.resolve();
      const response = await pending;
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: 'launch_options_stale' });
      expect(run.mock.calls.some(([, args]) => args.includes('new-window') || args.includes('new-session'))).toBe(false);
    } finally {
      releaseLookup.resolve();
      sockets.mockRestore();
      await app.close();
    }
  }, 15_000);

  // retries must preserve the host environment without modifying an idle shell
  it.each(['scratch', 'worktree'] as const)('opens a fresh %s window with the host environment', async scope => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_PATH = '/host/bin:/usr/bin';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora({ hostPath: '/host/account/repo' });
    const config = { ...(tmuxAgent as object), scratchDirectory: '/scratch', projects: [{ id: 'proj', hostPath: '/host/account/repo' }] };
    const scratch = scope === 'scratch';
    const panes = {
      // expose only the idle shell owned by this launch scope
      listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, command: 'zsh', title: '', socket, path: scratch ? '/scratch' : worktree.hostPath!, placeMark: scratch ? 'scratch:/scratch' : worktree.id, ...(scratch ? { displayLabel: scratchLabel, consoleManaged: true } : {}) }],
      pastePrompt: vi.fn(async () => true),
      enter: vi.fn(async () => true)
    };
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: async () => {} };
    const service = new LaunchService(config as never, { find: async () => [socket] }, panes as never, async path => path, store as never, () => [worktree]);

    await expect(scratch ? service.launchHome() : service.launch(worktree.id)).resolves.toBe(true);

    const window = run.mock.calls.find(call => (call[1] as string[]).includes('new-window'))?.[1] as string[];
    const cwd = scratch ? '/scratch' : '/host/account/repo';
    expect(window.slice(0, 8)).toEqual(['-S', '/host-tmux/default', 'new-window', '-d', '-t', '$1', '-c', cwd]);
    expect(window.at(-1)).toContain('cd --');
    expect(window.at(-1)).toContain(cwd);
    expect(window.at(-1)).toContain('&& eval');
    expect(window.at(-1)).toContain(`${codexProgram} --settings`);
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
  });

  // create a tagged task window inside the one existing Place session without disturbing siblings
  it('opens New Task in the authoritative Workspace session only', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora({ hostPath: '/home/ubuntu/cora' });
    const operationId = 'operation-one';
    const fingerprint = 'a'.repeat(64);
    run.mockImplementation(async (_binary: string, args: string[]) => {
      // return the existing exact Place mark
      if (args.includes('show-options')) return { code: 0, stdout: `${worktree.id}\n`, stderr: '' };
      // create only one new window beside the existing panes
      if (args.includes('new-window')) return { code: 0, stdout: '%9\n', stderr: '' };
      // verify the pane after all task ownership marks are written
      if (args.includes('display-message') && args.includes('%9')) return { code: 0, stdout: `%9\t$1\t0\t${worktree.hostPath}\tshell\t${operationId}\t${fingerprint}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const panes = {
      listPanes: async () => [
        { paneId: '%4', sessionId: '$1', pid: 100, path: worktree.hostPath!, command: 'holder', title: '', role: 'holder', placeMark: worktree.id, socket },
        { paneId: '%5', sessionId: '$1', pid: 101, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket },
        { paneId: '%6', sessionId: '$1', pid: 102, path: worktree.hostPath!, command: 'zsh', title: '', role: 'shell', placeMark: worktree.id, socket }
      ]
    };
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

    await expect(service.openNewTaskWindow(worktree, operationId, fingerprint, 'new task-one')).resolves.toMatchObject({ pane: '%9', session: '$1', operationId, taskFingerprint: fingerprint });

    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-window'))?.[1] as string[];
    expect(created).toEqual(expect.arrayContaining(['-S', socket.path, 'new-window', '-d', '-t', '$1', '-c', worktree.hostPath!]));
    const commands = run.mock.calls.map(call => call[1] as string[]);
    expect(commands.some(args => args.includes('new-session') || args.includes('rename-session') || args.includes('kill-session'))).toBe(false);
    expect(commands.find(args => args.includes('@rac_new_task_operation'))).toEqual(expect.arrayContaining(['@rac_new_task_operation', operationId, '@rac_new_task_fingerprint', fingerprint]));
  });

  it('launches configured Codex worktrees through the interactive zsh environment', () => {
    const command = expandCommand('codex', { identity: '/worktrees/cora' });

    expect(command).toBe("cd -- '/worktrees/cora' && eval 'codex'");
    expect(command).not.toContain('RAC_CODEX_BIN');
    expect(command).not.toContain('$HOME/n/bin/codex');
  });

  it('runs a new-agent command through the configured shell aliases', () => {
    expect(expandHomeCommand('codex', '/home/ubuntu')).toContain("cd -- '/home/ubuntu' && eval 'codex'");
  });

  // forward only configured Place origins across pane launch modes
  it('passes tunneled response origins to pane worktree, review and directory launches', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
    const tunnel = 'https://cora.tunnel.test';
    const worktree = cora({ projectUrl: tunnel, projectPort: 4173 });
    const config = { adapters: { ...tmuxAgent.adapters, codex: codex.adapters.codex }, defaultAgent: 'claude', scratchDirectory: '/scratch', projects: [{ id: 'notes', label: 'Notes', path: '/notes', identity: '/notes', mode: 'directory', available: true, projectUrl: 'https://notes.tunnel.test', projectPort: 3000 }] };
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: async () => {} };
    const service = new LaunchService(config as never, { find: async () => [] }, undefined, undefined, store as never, () => [worktree]);
    const claudeLaunch = vi.spyOn(claudeAdapter, 'launch');
    const codexLaunch = vi.spyOn(codexAdapter, 'launch');
    let inputs: Array<Parameters<typeof codexAdapter.launch>[0]> = [];
    try {
      await expect(service.launch(worktree.id)).resolves.toBe(true);
      await expect(service.resume(worktree.id)).resolves.toBe(true);
      await expect(service.resumeConversation(worktree.id, '0198c333-3333-7333-8333-333333333333')).resolves.toBe(true);
      await expect(service.launchReviewRun(worktree.id, 'codex', { runId: 'review-123', label: 'Review', extraArgs: reviewRunArgs('codex', {}), replacedFlags: reviewReplacedFlags('codex', {}) })).resolves.toBe(true);
      await expect(service.launchProjectDirectory('notes')).resolves.toBe(true);
      await expect(service.launchHome()).resolves.toBe(true);
      inputs = [...claudeLaunch.mock.calls, ...codexLaunch.mock.calls].map(([input]) => input);
    } finally {
      claudeLaunch.mockRestore();
      codexLaunch.mockRestore();
    }

    expect(inputs.map(input => [input.mode, input.responseOrigin])).toEqual([
      ['fresh', tunnel],
      ['continue', tunnel],
      ['resume', tunnel],
      ['fresh', 'https://notes.tunnel.test'],
      ['fresh', undefined],
      ['fresh', tunnel]
    ]);
    const commands = run.mock.calls.filter(call => (call[1] as string[]).includes('new-session')).map(call => (call[1] as string[]).at(-1)!);
    expect(commands).toHaveLength(6);
  });

  // managed Codex choices cross only the structured launch boundary
  it('delegates prepared Codex choices without opening a terminal pane', async () => {
    const worktree = cora({ projectUrl: 'https://cora.tunnel.test', projectPort: 4173 });
    const config = { adapters: { codex: { program: codexProgram, args: ['-c', 'model_instructions_file="/safe/operator.md"', '--search'], env: { KEEP: '1' }, setup: 'echo ready', launchable: true } }, projects: [] };
    const prepared = { kind: 'codex' as const, model: { model: 'gpt-6.1', effort: 'high' }, security: { filesystem: 'read-only', approvals: 'on-request', bypass: 'inherit' }, optionsRevision: 'prepared' };
    const launchStructured = vi.fn(async () => true);
    const service = new LaunchService(config as never, undefined, undefined, undefined, undefined, () => [worktree], undefined, undefined, undefined, launchStructured);

    await expect(service.launch(worktree.id, 'codex', prepared.model, false, undefined, prepared)).resolves.toBe(true);

    expect(launchStructured).toHaveBeenCalledWith(expect.objectContaining({ id: worktree.id, responseOrigin: 'https://cora.tunnel.test' }), 'codex', { model: prepared.model, sandboxed: false, security: prepared.security, nativeDefaultValidated: true });
    expect(run).not.toHaveBeenCalled();
  });

  // reserve current context without changing ordinary operator environment precedence
  it.each([
    ['claude', 'https://cora.tunnel.test'],
    ['claude', undefined]
  ] as const)('owns workspace URL environment for %s at %s', async (kind, origin) => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const files = await mkdtemp(join(tmpdir(), 'rac-context-env-'));
    tempDirs.push(files);
    process.env.RAC_HOST_REPOSITORY = files;
    process.env.RAC_ADAPTER_FILES_DIR = join(files, '.data/rendered');
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
    const worktree = cora(origin === undefined ? {} : { projectUrl: origin, projectPort: 4173 });
    const config = { adapters: { [kind]: { transport: 'tmux', program: `/usr/local/bin/${kind}`, args: [], env: { RAC_RESPONSE_URL_INSTRUCTIONS: 'stale-operator-context', KEEP: 'operator-value' }, launchable: true } }, projects: [] };
    const service = new LaunchService(config as never, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.launch(worktree.id, kind)).resolves.toBe(true);

    const command = (run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[]).at(-1)!;
    expect(command).toContain(origin ?? 'RAC_RESPONSE_URL_INSTRUCTIONS=');
    expect(command.includes('configured tunnel origin')).toBe(origin !== undefined);
    expect(command).not.toContain('stale-operator-context');
    expect(command).toContain('KEEP=operator-value');
  });

  it('appends adapter args to the program, shell-quoting only unsafe ones', () => {
    // safe flags and validated ids stay legible; nothing appended for a fresh launch
    expect(composeCommand('codex', [])).toBe('codex');
    expect(composeCommand('codex', ['resume', '--last'])).toBe('codex resume --last');
    // an arg with shell metacharacters is single-quoted, with embedded quotes escaped
    expect(composeCommand('codex', ['a b', "x'y", '$(whoami)'])).toBe("codex 'a b' 'x'\\''y' '$(whoami)'");
  });

  it('continues a pane Agent with its Adapter arguments instead of a shell alias', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

    await expect(service.resume(worktree.id)).resolves.toBe(true);

    const window = run.mock.calls.find(call => (call[1] as string[]).includes('new-window'))?.[1] as string[];
    expect(window.at(-1)).toContain(`${codexProgram} --continue --settings`);
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
  });

  it('resumes an exact pane conversation through its Adapter', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

    // any launchable pane Agent can resume through its Adapter
    expect(service.canResumeConversation(worktree.id)).toBe(true);
    expect(service.canResumeConversation('absent')).toBe(false);
    await expect(service.resumeConversation(worktree.id, '0198c333-3333-7333-8333-333333333333')).resolves.toBe(true);
    // a malformed id never reaches the shell
    await expect(service.resumeConversation(worktree.id, 'bad; rm -rf /')).resolves.toBe(false);

    const windows = run.mock.calls.filter(call => (call[1] as string[]).includes('new-window'));
    expect((windows[0]?.[1] as string[]).at(-1)).toContain(`${codexProgram} --resume 0198c333-3333-7333-8333-333333333333 --settings`);
    expect(windows).toHaveLength(1);
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
  });

  // cover both paths that can supply the exact replacement pane
  it.each([true, false])('resumes an exact scratch conversation (joins existing session: %s)', async joined => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const socket: SocketRef = { fingerprint: 'scratch-socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const place = { id: 'scratch:/srv/tools', kind: 'scratch', projectId: 'scratch', label: 'tools', home: '/srv/tools', adhoc: true } as const;
    const panes = { listPanes: async () => joined ? [{ paneId: '%4', sessionId: '$1', pid: 123, path: place.home, command: 'zsh', title: '', placeMark: place.id, socket }] : [] };
    const command = joined ? 'new-window' : 'new-session';
    const birth = `%9:${process.pid}:${process.pid}`;
    let generation = '';
    let currentSocket = socket;
    let replaceOnCreate = false;
    // change the socket identity just after the selected session is used
    run.mockImplementation(async (_binary: string, args: string[]) => {
      // tmux creates the exact pane before reporting a possible rebind
      if (replaceOnCreate && args.includes(command)) currentSocket = { ...socket, fingerprint: 'replacement-socket', inode: 3 };
      const mark = args.find(argument => argument.startsWith('set-option -p -t %9 @rac_terminal_generation '));
      // read back the generation installed by the guarded arm command
      if (mark !== undefined) generation = mark.split(' ').at(-1)!;
      const observed = replaceOnCreate ? '%9:30:40' : birth;
      const stdout = args.includes(command) ? birth : args.at(-1)?.includes('#{@rac_restart_release}') ? `${observed}\t${generation}\t` : '';
      return { code: 0, stdout, stderr: '' };
    });
    const service = new LaunchService(tmuxAgent, { find: async () => [currentSocket] }, panes as never);
    const choice = { kind: 'claude', security: {}, optionsRevision: 'prepared' } as const;
    const conversation = '0198c333-3333-7333-8333-333333333333';
    const closeSource = vi.fn(async () => true);
    const bind = vi.fn(async () => true);

    await expect(service.resumeScratch(place, 'not-a-conversation', choice, closeSource, undefined, bind)).resolves.toEqual({ sourceClosed: false });
    expect(closeSource).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    const resumed = await service.resumeScratch(place, conversation, choice, closeSource, undefined, bind);
    const agentId = restartTerminalAgentId(socket.fingerprint, '%9', generation, (await terminalProcessBirth(process.pid))!);
    expect(resumed).toEqual({ agentId });
    expect(closeSource).toHaveBeenCalledOnce();
    expect(bind).toHaveBeenCalledExactlyOnceWith(agentId, expect.objectContaining({ socket: 'scratch-socket', paneId: '%9', generation }));
    const created = run.mock.calls.find(([, args]) => (args as string[]).includes(command))?.[1] as string[];
    expect(created).toEqual(expect.arrayContaining(['-c', place.home]));
    expect(created.at(-1)).toContain(`${codexProgram} --resume ${conversation} --settings`);
    expect(created.at(-1)).not.toContain('--last');

    // reuse on another server cannot bind or kill the replacement's pane
    replaceOnCreate = true;
    await expect(service.resumeScratch(place, conversation, choice, closeSource, undefined, bind)).resolves.toEqual({ sourceClosed: true });
    expect(bind).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', socket.path, 'if-shell', '-F', '-t', '%9', `#{==:#{pane_id}:#{pid}:#{pane_pid},${birth}}`, 'kill-pane -t %9']);
  });

  // check place reservation and roll back a pane without an exact receipt
  it('keeps the source open during a competing launch and removes an unidentified replacement', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const place = { id: 'scratch:/srv/tools', kind: 'scratch', projectId: 'scratch', label: 'tools', home: '/srv/tools', adhoc: true } as const;
    const opened = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let hold = true;
    run.mockImplementation(async (_binary: string, args: string[]) => {
      // hold an ordinary launch slot while the restart attempts to reserve it
      if (hold && args.includes('new-session')) { opened.resolve(); await release.promise; }
      const pane = args.includes('#{pane_id}:#{pid}:#{pane_pid}') ? '%9:10:20' : '%9';
      return { code: 0, stdout: args.includes('new-session') ? pane : '', stderr: '' };
    });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, { launchProfiles: async () => ({}), rememberLaunchProfile: async () => {} } as never);
    const choice = { kind: 'claude', security: {}, optionsRevision: 'prepared' } as const;
    const close = vi.fn(async () => true);
    const bind = vi.fn(async () => true);
    const conversation = '0198c333-3333-7333-8333-333333333333';
    const launching = service.launchAt(place);
    await opened.promise;
    try {
      await expect(service.resumeScratch(place, conversation, choice, close, undefined, bind)).resolves.toEqual({ sourceClosed: false });
      expect(close).not.toHaveBeenCalled();
    } finally {
      hold = false;
      release.resolve();
      await expect(launching).resolves.toBe(true);
    }

    await expect(service.resumeScratch(place, conversation, choice, close, undefined, bind)).resolves.toEqual({ sourceClosed: true });
    expect(close).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'if-shell', '-F', '-t', '%9', '#{==:#{pane_id}:#{pid}:#{pane_pid},%9:10:20}', 'kill-pane -t %9']);
  });

  // selecting old history delegates the exact thread without restoring its original account
  it('delegates a saved Codex conversation while preserving the selected credentials', async () => {
    const home = await mkdtemp(join(tmpdir(), 'rac-current-resume-account-'));
    tempDirs.push(home);
    const sourceAuth = JSON.stringify({ OPENAI_API_KEY: 'synthetic-original-account' });
    const currentAuth = JSON.stringify({ OPENAI_API_KEY: 'synthetic-current-account' });
    await mkdir(join(home, 'accounts'));
    await writeFile(join(home, 'accounts', 'account-1.auth.json'), sourceAuth);
    await writeFile(join(home, 'accounts', 'account-2.auth.json'), currentAuth);
    const accounts = new CodexAccountService({ codexHome: home });
    await accounts.switchAccount('account-2');
    const worktree = cora();
    const config = { adapters: { codex: { program: codexProgram, args: [], env: { CODEX_HOME: home }, launchable: true } }, projects: [] };
    const launchStructured = vi.fn(async () => true);
    const service = new LaunchService(config as never, undefined, undefined, undefined, undefined, () => [worktree], undefined, undefined, undefined, launchStructured);
    const id = '0198c333-3333-7333-8333-333333333333';

    await expect(service.resumeConversation(worktree.id, id, 'codex')).resolves.toBe(true);

    expect(launchStructured).toHaveBeenCalledWith(expect.objectContaining({ id: worktree.id }), 'codex', { resume: id, sandboxed: false });
    expect(run).not.toHaveBeenCalled();
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(currentAuth);
    expect(await readFile(join(home, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(sourceAuth);
  });

  it('injects the rendered hooks settings into a Claude worktree launch', async () => {
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const filesDir = await mkdtemp(join(tmpdir(), 'rac-launch-files-'));
    tempDirs.push(filesDir);
    process.env.RAC_ADAPTER_FILES_DIR = filesDir;
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
    const config = { adapters: { claude: { transport: 'tmux', program: '/usr/local/bin/claude', args: [], env: {}, launchable: true } }, projects: [] };
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: async () => {} };
    const service = new LaunchService(config as never, { find: async () => [socket] }, panes as never, undefined, store as never, () => [worktree], undefined, undefined, join(filesDir, 'launch'));

    await expect(service.resume(worktree.id, 'claude')).resolves.toBe(true);

    // continue → --continue --settings <rendered hooks.json>, program prepended
    const window = run.mock.calls.find(call => (call[1] as string[]).includes('new-window'))?.[1] as string[];
    const descriptor = JSON.parse(await readFile(window.at(-1)!, 'utf8')) as { program: string; args: string[]; cwd: string };
    const command = composeLaunch('/usr/local/bin/claude', ['--continue', '--settings', join(filesDir, 'claude', 'hooks.json')], [], responseUrlEnvironment());
    expect(descriptor).toEqual({ program: interactiveShellPath(), args: ['-lc', interactiveShellBootstrap(expandHomeCommand(command, worktree.identity), '$HOME', interactiveShellPath())], cwd: worktree.identity });
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
    expect(existsSync(join(filesDir, 'claude', 'hooks.json'))).toBe(true);
  });

  it('marks home-launched agents as Scratch without replacing their tmux title', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
    const service = new LaunchService(tmuxAgent, { find: async () => [] });

    await expect(service.launchHome()).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['/usr/bin/zsh', '-lc', expect.stringContaining("exec '/usr/bin/zsh' -i -c")]));
    // the pane is labelled, not retitled: its tmux title stays the agent's own
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%5', '@rac_display_label', scratchLabel]);
    expect(run.mock.calls.some(call => (call[1] as string[]).some(arg => arg.includes('pane_title') || arg === 'select-pane'))).toBe(false);
  });

  // honor an explicit alternative without making it the next Scratch default
  it('launches the favorite in Scratch after an explicit alternative', async () => {
    const config = {
      scratchDirectory: '/srv/scratch', projects: [], defaultAgent: 'omx',
      adapters: {
        codex: { program: codexProgram, args: [], env: {}, launchable: true },
        omx: { program: '/abs/omx', args: [], env: {}, launchable: true }
      }
    };
    const stored = { scratch: 'codex' };
    // simulate legacy history without writing to disk
    const rememberLaunchProfile = vi.fn(async () => {});
    const launchStructured = vi.fn(async () => true);
    const service = new LaunchService(config as never, { find: async () => [] }, undefined, undefined, {
      launchProfiles: async () => stored, rememberLaunchProfile
    } as never, undefined, undefined, undefined, undefined, launchStructured);

    await expect(service.launchHome('codex')).resolves.toBe(true);
    await expect(service.launchHome()).resolves.toBe(true);

    expect(launchStructured.mock.calls.map(([, kind]) => kind)).toEqual(['codex', 'omx']);
    expect(run).not.toHaveBeenCalled();
    expect(rememberLaunchProfile).not.toHaveBeenCalled();
  });

  it('launches in place in an ad-hoc Scratch folder, marked and labelled as that folder, remembering the kind under it', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
    const rememberLaunchProfile = vi.fn(async () => {});
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, { launchProfiles: async () => ({}), rememberLaunchProfile } as never);

    await expect(service.launchAt({ id: 'scratch:/srv/tools', kind: 'scratch', projectId: 'scratch', label: 'tools', home: '/srv/tools', adhoc: true })).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['new-session', '-c', '/srv/tools']));
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-t', '%5', '@rac_place', 'scratch:/srv/tools']);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%5', '@rac_display_label', 'tools']);
    expect(rememberLaunchProfile).toHaveBeenCalledWith('scratch:/srv/tools', 'claude');
  });

  it('launches a scratch agent in the configured scratchDirectory while HOME stays the account home', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    // a project hostPath makes the account home distinct from the scratch directory
    const config = { ...tmuxAgent, scratchDirectory: '/srv/scratch', projects: [{ hostPath: '/host/home/code' }] };
    const service = new LaunchService(config as never);

    await expect(service.launchHome()).resolves.toBe(true);

    // tmux opens the pane in the configured directory (`-c`), not the account home
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['-c', '/srv/scratch']));
    // HOME the shell exports stays the account home (dirname of the hostPath), independent of the cwd
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining([expect.stringContaining("export HOME='/host/home'")]));
  });

  // use the resolved account independently from repository placement and Scratch cwd
  it('uses launchHome for agents and default Scratch while an explicit Scratch directory still wins', async () => {
    const project = { id: 'proj', hostPath: '/srv/repos/project' };
    const inherited = new LaunchService({ ...codex, launchHome: '/accounts/actual', projects: [project] } as never);
    const explicit = new LaunchService({ ...codex, launchHome: '/accounts/actual', scratchDirectory: '/srv/scratch', projects: [project] } as never);

    expect(inherited.agentHome()).toBe('/accounts/actual');
    expect(inherited.agentHome('proj')).toBe('/accounts/actual');
    await expect(inherited.scratchPlace()).resolves.toMatchObject({ home: '/accounts/actual' });
    await expect(explicit.scratchPlace()).resolves.toMatchObject({ home: '/srv/scratch' });
    expect(explicit.agentHome('proj')).toBe('/accounts/actual');
  });

  // never infer a missing validated account from an unrelated repository parent
  it('refuses default Scratch when launch HOME is explicitly unavailable', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const config = { ...codex, launchHome: null, projects: [{ id: 'proj', hostPath: '/srv/repos/project' }] };
    const service = new LaunchService(config as never);

    expect(() => service.agentHome('proj')).toThrow(/home/u);
    await expect(service.launchHome()).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('launches a non-git directory Project in place, labeled with the Project and remembering its kind', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
    const remembered: Array<[string, string]> = [];
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: async (key: string, kind: string) => { remembered.push([key, kind]); } };
    const config = { ...tmuxAgent, projects: [{ id: 'notes', label: 'Notes', path: '/home/me/notes', identity: '/home/me/notes', mode: 'directory', available: true }] };
    const service = new LaunchService(config as never, { find: async () => [] }, undefined, undefined, store as never);

    await expect(service.launchProjectDirectory('notes')).resolves.toBe(true);

    // the pane opens in the Project directory, like Scratch (no worktree), in a session named for it
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['new-session', '-d', '-s', 'notes', '-c', '/home/me/notes']));
    // the new pane is labeled with the Project so its tab reads as the Project
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%5', '@rac_display_label', 'Notes']);
    // the resolved kind is remembered under the Project scope, seeding the next launch
    expect(remembered).toEqual([['notes', 'claude']]);
  });

  it('launches a directory Project at its host-visible path under the Docker bridge', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: async () => {} };
    const config = { ...tmuxAgent, projects: [{ id: 'notes', label: 'Notes', path: '/container/notes', hostPath: '/host/notes', identity: '/container/notes', mode: 'directory', available: true }] };
    const service = new LaunchService(config as never, undefined, undefined, undefined, store as never);

    await expect(service.launchProjectDirectory('notes')).resolves.toBe(true);

    // the host tmux can only cd into the host-visible path, not the container path
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['-c', '/host/notes']));
  });

  it('refuses to launch a git repository Project, an unavailable directory, or an absent id in place', async () => {
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const config = { adapters: { codex: { program: codexProgram, args: [], env: {}, launchable: true } }, projects: [
      { id: 'repo', label: 'Repo', path: '/repo', identity: '/repo/.git', mode: 'repository', available: true },
      { id: 'gone', label: 'Gone', path: '/gone', identity: '/gone', mode: 'directory', available: false }
    ] };
    const service = new LaunchService(config as never);

    // a git repository launches through its worktrees, not in place
    await expect(service.launchProjectDirectory('repo')).resolves.toBe(false);
    // an unavailable path has nothing to launch into
    await expect(service.launchProjectDirectory('gone')).resolves.toBe(false);
    await expect(service.launchProjectDirectory('absent')).resolves.toBe(false);
    // no session was ever spawned
    expect(run.mock.calls.some(call => (call[1] as string[]).includes('new-session'))).toBe(false);
  });

  it('launches a dedicated update advisor in the fixed repository', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_CODEX_BIN = '/container/bin/codex';
    process.env.RAC_HOST_CODEX_BIN = '/host/bin/codex';
    run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
    const service = new LaunchService({ adapters: { codex: { program: '/usr/local/bin/codex', args: [], env: {}, launchable: true } }, projects: [{ hostPath: '/home/ubuntu/remoteagents' }] } as never);

    await expect(service.launchUpdateAdvisor('/home/ubuntu/remoteagents', '2'.repeat(40))).resolves.toBe(true);
    // its own uniquely named session, never a Place's
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['new-session', '-s', expect.stringMatching(/^rac-[\w-]+$/u)]));

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['new-session', '-c', '/home/ubuntu/remoteagents']));
    const command = (run.mock.calls[0]?.[1] as string[]).join(' ');
    expect(command).toContain('/host/bin/codex --dangerously-bypass-approvals-and-sandbox --no-alt-screen');
    expect(command).not.toContain('/container/bin/codex');
    expect(command).toContain("export HOME='/home/ubuntu'");
    expect(command).not.toContain("export HOME='/home/ubuntu/remoteagents'");
    expect(command).not.toContain('--sandbox read-only');
    expect(command).not.toContain('--ask-for-approval never');
    expect(run).toHaveBeenLastCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%5', '@rac_display_label', `Update Advisor Starting v5 ${'2'.repeat(40)}`]);
  });

  // closes the fresh advisor pane when its required label fails
  it('closes an update advisor session when its display label fails', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    // fail only the required display label after creation
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: args.includes('@rac_display_label') ? 1 : 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
    const service = new LaunchService({ adapters: { codex: { program: codexProgram, args: [], env: {}, launchable: true } }, projects: [{ hostPath: '/home/ubuntu/remoteagents' }] } as never);

    await expect(service.launchUpdateAdvisor('/home/ubuntu/remoteagents', '2'.repeat(40))).resolves.toBe(false);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%5']);
  });

  // account selection survives both transports without hook startup dialogs
  it.each(['host', 'local'] as const)('keeps the configured Codex account without startup hooks for a %s update advisor', async transport => {
    const root = await mkdtemp(join(tmpdir(), 'rac-advisor-account-'));
    tempDirs.push(root);
    // exercise executable overrides without changing the account configuration
    process.env.RAC_CODEX_BIN = '/container/bin/codex';
    process.env.RAC_HOST_CODEX_BIN = '/host/bin/codex';
    // select the launch transport
    if (transport === 'host') process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    else delete process.env.RAC_HOST_TMUX_DIR;
    // return a pane for the advisor label
    run.mockResolvedValue({ code: 0, stdout: '%5', stderr: '' });
    const config = { adapters: { codex: { program: codexProgram, args: ['--profile', 'selected', '-c', 'model_provider="openai"', '-c', 'features.hooks=true', '--enable', 'hooks', '--no-daemon'], env: { CODEX_HOME: '/accounts/selected' }, launchable: true } }, projects: [] };
    const service = new LaunchService(config as never, undefined, undefined, undefined, undefined, undefined, undefined, undefined, root);

    await expect(service.launchUpdateAdvisor('/repo', '2'.repeat(40))).resolves.toBe(true);

    const launch = run.mock.calls[0]?.[1] as string[];
    // inspect the actual host bootstrap or local descriptor
    const bootstrap = transport === 'host' ? launch.at(-1)! : (JSON.parse(await readFile(launch.at(-1)!, 'utf8')) as { args: string[] }).args.at(-1)!;
    expect(bootstrap).toContain('CODEX_HOME=/accounts/selected');
    expect(bootstrap).toContain('--profile selected');
    expect(bootstrap).toContain('model_provider="openai"');
    expect(bootstrap).toContain('--no-daemon');
    expect(bootstrap).toContain(transport === 'host' ? '/host/bin/codex' : '/container/bin/codex');
    expect(bootstrap).toContain('--dangerously-bypass-approvals-and-sandbox --no-alt-screen');
    // disable hooks per invocation without changing the account's trust state
    expect(bootstrap).toContain('--disable hooks');
  });

  // advisor-owned flags replace conflicting normal-agent options
  it('retains account settings without duplicating advisor flags or changing its checkout', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    delete process.env.RAC_HOST_CODEX_BIN;
    run.mockResolvedValue({ code: 0, stdout: '%5', stderr: '' });
    const args = Object.freeze(['--profile=selected', '--sandbox', 'workspace-write', '-s', 'read-only', '-sread-only', '--ask-for-approval=on-request', '-a', 'never', '-anever', '--full-auto', '--approve-for-me', '--yolo', '--dangerously-bypass-approvals-and-sandbox', '--no-alt-screen', '--cd=/elsewhere', '-C', '/other', '-C=/elsewhere', '-C/elsewhere', '--worktree']);
    const config = { adapters: { codex: { program: codexProgram, args, env: {}, launchable: true } }, projects: [] };
    const service = new LaunchService(config as never);

    await expect(service.launchUpdateAdvisor('/repo', '2'.repeat(40))).resolves.toBe(true);

    const bootstrap = (run.mock.calls[0]?.[1] as string[]).at(-1)!;
    expect(bootstrap).toContain(`${codexProgram} --profile=selected --dangerously-bypass-approvals-and-sandbox --no-alt-screen`);
    expect(bootstrap).not.toContain('workspace-write');
    expect(bootstrap).not.toContain('read-only');
    expect(bootstrap).not.toContain('/elsewhere');
    expect(bootstrap).not.toContain('/other');
  });

  it('gives the host update advisor the configured codex setup, but not when RAC_HOST_CODEX_BIN overrides the program', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const config = { adapters: { codex: { program: '/usr/local/bin/codex', args: [], env: {}, launchable: true, setup: 'rm -f .omx/state/session.json' } }, projects: [{ hostPath: '/home/ubuntu/remoteagents' }] };
    // the configured host program gets its matching pre-launch repair
    process.env.RAC_HOST_CODEX_BIN = '   ';
    const service = new LaunchService(config as never);
    await expect(service.launchUpdateAdvisor('/home/ubuntu/remoteagents', '2'.repeat(40))).resolves.toBe(true);
    expect((run.mock.calls[0]?.[1] as string[]).join(' ')).toContain('rm -f .omx/state/session.json');

    // a host override must not inherit setup for a different program
    run.mockClear();
    process.env.RAC_HOST_CODEX_BIN = '/opt/other/codex';
    const overridden = new LaunchService(config as never);
    await expect(overridden.launchUpdateAdvisor('/home/ubuntu/remoteagents', '2'.repeat(40))).resolves.toBe(true);
    const command = (run.mock.calls[0]?.[1] as string[]).join(' ');
    expect(command).toContain('/opt/other/codex --dangerously-bypass-approvals-and-sandbox');
    expect(command).not.toContain('rm -f .omx/state/session.json');
  });

  it('refuses to launch the update advisor when no Codex binary is configured', async () => {
    delete process.env.RAC_CODEX_BIN;
    // no adapters.codex and no RAC_CODEX_BIN means the direct advisor binary is unresolved
    const service = new LaunchService({ adapters: {}, projects: [] } as never);
    await expect(service.launchUpdateAdvisor('/home/ubuntu/remoteagents', '2'.repeat(40))).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('restores an explicitly configured host PATH before starting a host pane', () => {
    expect(hostCommand('exec codex', '/home/ubuntu', '/opt/node/bin:/usr/bin:/bin')).toContain("export PATH='/opt/node/bin:/usr/bin:/bin'");
    expect(hostCommand('exec codex', '/home/ubuntu')).not.toContain('export PATH=');
  });

  it('composes fresh and continue launches into the exact host new-session argv', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    delete process.env.RAC_HOST_INTERACTIVE_SHELL;
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const worktree = cora();
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.launch('cora')).resolves.toBe(true);
    const freshSession = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(freshSession.slice(0, 11)).toEqual(['-S', '/host-tmux/default', 'new-session', '-d', '-s', 'cora', '-c', '/home/ubuntu/cora', '-P', '-F', '#{pane_id}']);
    expect(freshSession.slice(11)).toEqual(['--', ...terminalColorFallbackArgv('tmux', 'mocha', ['/usr/bin/zsh', '-lc', freshSession.at(-1)!])]);
    // a fresh launch runs the configured program unchanged — no resume verb
    expect(freshSession.at(-1)).toContain('codex');
    expect(freshSession.at(-1)).not.toContain('resume');

    run.mockClear();
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    await expect(service.resume('cora')).resolves.toBe(true);
    const continueSession = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    // continue appends the Adapter's args to the same program
    expect(continueSession.at(-1)).toContain(`${codexProgram} --continue --settings`);
  });

  // nested checkouts still use the authenticated host account
  it('keeps the account HOME when launching a nested host worktree', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%7\n' : '', stderr: '' }));
    const worktree = cora({
      id: 'worker-1',
      path: '/worktrees/cora/.omx/team/example/worktrees/worker-1',
      hostPath: '/home/ubuntu/cora/.omx/team/example/worktrees/worker-1'
    });
    const config = { ...tmuxAgent, projects: [{ id: 'other', hostPath: '/home/other/repo' }, { id: 'proj', hostPath: '/home/ubuntu/cora' }] };
    const service = new LaunchService(config, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.launch(worktree.id)).resolves.toBe(true);

    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(created).toContain(worktree.hostPath);
    expect(created.join(' ')).toContain("export HOME='/home/ubuntu'");
    expect(created.join(' ')).not.toContain("export HOME='/home/ubuntu/cora/.omx/team/example/worktrees'");
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%7', '@rac_console_managed', '1']);
  });

  it('does not claim console sandbox enforcement from a native launch boolean', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%7\n' : '', stderr: '' }));
    const worktree = cora();
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);
    const launchWorktree = (input: { mode: 'fresh'; sandboxed?: boolean }) => (service as unknown as { launchWorktree(id: string, input: unknown): Promise<boolean> }).launchWorktree('cora', input);

    await expect(launchWorktree({ mode: 'fresh', sandboxed: true })).resolves.toBe(true);
    expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%7', '@rac_sandboxed', '1']);

    run.mockClear();
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    await expect(service.launch('cora')).resolves.toBe(true);
    expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['@rac_sandboxed']));
  });

  it('marks a Conductor\'s worker with @rac_spawned_by and does not remember its kind for the Worktree', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%7\n' : '', stderr: '' }));
    const store = { rememberLaunchProfile: vi.fn(async () => {}), launchProfile: async () => undefined };
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, store as never, () => [cora()]);

    await expect(service.launch('cora', 'claude', undefined, false, 'conductor-1')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%7', '@rac_spawned_by', 'conductor-1']);
    expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['@rac_sandboxed']));
    expect(store.rememberLaunchProfile).not.toHaveBeenCalled();
  });

  it('marks a Conductor\'s worker in a directory Project with @rac_spawned_by and does not remember its kind there', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: vi.fn(async () => {}) };
    const config = { ...tmuxAgent, projects: [{ id: 'notes', label: 'Notes', path: '/home/me/notes', identity: '/home/me/notes', mode: 'directory', available: true }] };
    const service = new LaunchService(config as never, { find: async () => [] }, undefined, undefined, store as never);
    const place = await service.directoryPlace('notes');

    await expect(service.launchAt(place!, 'claude', undefined, false, undefined, 'conductor-1')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%5', '@rac_spawned_by', 'conductor-1']);
    expect(store.rememberLaunchProfile).not.toHaveBeenCalled();
  });

  it('records @rac_sandboxed on the fresh window beside an idle shell', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

    await expect((service as unknown as { launchWorktree(id: string, input: unknown): Promise<boolean> }).launchWorktree('cora', { mode: 'fresh', sandboxed: true })).resolves.toBe(true);
    // the fresh window carries the launch marker while the old shell stays untouched
    expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%9', '@rac_sandboxed', '1']);
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
  });

  // closes only the fresh window when required metadata fails
  it('closes a fresh Worktree window when its console mark fails', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    // fail only the new pane's required console mark
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: args.includes('@rac_console_managed') ? 1 : 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }] };
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

    await expect(service.launch(worktree.id)).resolves.toBe(false);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%9']);
    expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%4']);
  });

  // closes the fresh pane when the metadata process rejects
  it('closes a fresh Worktree window when its console mark rejects', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    // reject only the new pane's required console mark
    run.mockImplementation(async (_binary: string, args: string[]) => {
      // emulate the process spawn error boundary
      if (args.includes('@rac_console_managed')) throw new Error('private spawn detail');
      return { code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' };
    });
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }] };
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let launched = true;
    let diagnostic = '';

    // capture the public diagnostic only
    try {
      launched = await service.launch(worktree.id);
      diagnostic = error.mock.calls.flat().join(' ');
    } finally {
      error.mockRestore();
    }

    expect(launched).toBe(false);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%9']);
    expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%4']);
    expect(diagnostic).not.toContain('private spawn detail');
  });

  // closes only the fresh session pane when its place mark fails
  it('closes a fresh Worktree session when its Place mark fails', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    // fail only the required place mark after creation
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: args.includes('@rac_place') ? 1 : 0, stdout: args.includes('new-session') ? '%7' : '', stderr: '' }));
    const worktree = cora();
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.launch(worktree.id)).resolves.toBe(false);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%7']);
  });

  it('names a new tmux session after the worktree directory, marking it through its pane since a dotted name is no target', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%7\n' : '', stderr: '' }));
    const worktree = cora({ id: 'ferry-fyi', label: 'Ferry FYI', path: '/worktrees/ferry.fyi', hostPath: '/home/ubuntu/ferry.fyi' });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.launch(worktree.id)).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['new-session', '-d', '-s', 'ferry.fyi', '-c', worktree.hostPath]));
    // tmux reads `-p -t ferry.fyi` as window `ferry`, pane `fyi`, so every option targets the new pane
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-t', '%7', '@rac_place', 'ferry-fyi']);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%7', '@rac_console_managed', '1']);
    expect(run.mock.calls.some(call => (call[1] as string[]).includes('ferry.fyi') && (call[1] as string[]).includes('set-option'))).toBe(false);
  });

  it('suffixes a colliding session name without renaming or killing the existing session', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({
      code: 0,
      stdout: args.includes('list-sessions') ? 'owen\n' : args.includes('new-session') ? '%7\n' : '',
      stderr: ''
    }));
    const worktree = cora({ id: 'owen', label: 'Owen', path: '/worktrees/owen', hostPath: '/home/ubuntu/owen', pinned: true });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.launch(worktree.id)).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['-S', '/host-tmux/default', 'new-session', '-d', '-s', 'owen-2', '-c', worktree.hostPath]));
    expect(run.mock.calls.some(call => (call[1] as string[]).includes('rename-session') || (call[1] as string[]).includes('kill-session'))).toBe(false);
  });

  it('starts a Worktree idle shell named after the checkout when the name is free', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%7\n' : '', stderr: '' }));
    const worktree = cora({ id: 'owen', label: 'Owen', path: '/worktrees/owen', hostPath: '/home/ubuntu/owen' });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.startWorktreeShell(worktree)).resolves.toBe(true);

    // the idle shell is a plain host new-session (no displacement), in the worktree dir
    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(created.slice(0, 11)).toEqual(['-S', '/host-tmux/default', 'new-session', '-d', '-s', 'owen', '-c', '/home/ubuntu/owen', '-P', '-F', '#{pane_id}']);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-t', '%7', '@rac_place', 'owen']);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%7', '@rac_console_managed', '1']);
    expect(run.mock.calls.some(call => (call[1] as string[]).includes('rename-session'))).toBe(false);
  });

  // nested idle shells share the authenticated host account too
  it('keeps the account HOME when starting a nested worktree shell', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const worktree = cora({
      id: 'worker-1',
      path: '/worktrees/cora/.omx/team/example/worktrees/worker-1',
      hostPath: '/home/ubuntu/cora/.omx/team/example/worktrees/worker-1'
    });
    const config = { ...tmuxAgent, projects: [{ id: 'other', hostPath: '/home/other/repo' }, { id: 'proj', hostPath: '/home/ubuntu/cora' }] };
    const service = new LaunchService(config, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.startWorktreeShell(worktree)).resolves.toBe(true);

    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(created).toContain(worktree.hostPath);
    expect(created.join(' ')).toContain("export HOME='/home/ubuntu'");
    expect(created.join(' ')).not.toContain("export HOME='/home/ubuntu/cora/.omx/team/example/worktrees'");
  });

  it('suffixes the idle shell session name when a different worktree already holds it', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => args.includes('list-sessions') ? { code: 0, stdout: 'owen\nother\n', stderr: '' } : { code: 0, stdout: '', stderr: '' });
    const worktree = cora({ id: 'owen2', label: 'Owen', path: '/worktrees/owen', hostPath: '/home/ubuntu/owen' });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.startWorktreeShell(worktree)).resolves.toBe(true);

    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(created.slice(2, 6)).toEqual(['new-session', '-d', '-s', 'owen-2']);
  });

  it('keeps incrementing the idle shell suffix past a run of taken names', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => args.includes('list-sessions') ? { code: 0, stdout: 'owen\nowen-2\n', stderr: '' } : { code: 0, stdout: '', stderr: '' });
    const worktree = cora({ id: 'owen3', label: 'Owen', path: '/worktrees/owen', hostPath: '/home/ubuntu/owen' });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.startWorktreeShell(worktree)).resolves.toBe(true);

    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(created.slice(2, 6)).toEqual(['new-session', '-d', '-s', 'owen-3']);
  });

  it('starts a local idle shell as a plain login shell so its pane is reusable at once', async () => {
    delete process.env.RAC_HOST_TMUX_DIR;
    run.mockImplementation(async (_binary: string, args: string[]) => args.includes('list-sessions') ? { code: 0, stdout: '', stderr: '' } : { code: 0, stdout: '', stderr: '' });
    const worktree = testWorktree({ id: 'owen', projectId: 'proj', path: '/worktrees/owen', identity: '/worktrees/owen', main: false });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.startWorktreeShell(worktree)).resolves.toBe(true);

    // initialize colors before the login shell without a node runner or descriptor
    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(created).toEqual(['new-session', '-d', '-s', 'owen', '-c', '/worktrees/owen', '-P', '-F', '#{pane_id}', '--', ...terminalColorFallbackArgv('/usr/bin/tmux', 'mocha', ['/usr/bin/zsh', '-l'])]);
  });

  it('starts a new shell in the console theme the controlling browser last set', async () => {
    delete process.env.RAC_HOST_TMUX_DIR;
    run.mockImplementation(async () => ({ code: 0, stdout: '', stderr: '' }));
    const worktree = testWorktree({ id: 'owen', projectId: 'proj', path: '/worktrees/owen', identity: '/worktrees/owen', main: false });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await service.setPaneTheme('latte');
    await expect(service.startWorktreeShell(worktree)).resolves.toBe(true);

    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(created).toContain('fg=#4c4f69,bg=#eff1f5');
  });

  it('suffixes a local worktree launch past a session name an unrelated tmux session already holds', async () => {
    delete process.env.RAC_HOST_TMUX_DIR;
    const root = await mkdtemp(join(tmpdir(), 'rac-launch-'));
    tempDirs.push(root);
    // a stray, non-console session already holds the worktree's base name on the shared
    // default socket; the runner path must step around it, not collide on new-session
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('list-sessions') ? 'owen\n' : args.includes('new-session') ? '%7\n' : '', stderr: '' }));
    const worktree = testWorktree({ id: 'owen', projectId: 'proj', path: '/worktrees/owen', identity: '/worktrees/owen', main: false });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree], () => new Set(), undefined, root);

    await expect(service.launch(worktree.id)).resolves.toBe(true);

    // launched under a suffixed name via the node runner, never the taken base name
    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(created.slice(0, 7)).toEqual(['new-session', '-d', '-s', 'owen-2', '-P', '-F', '#{pane_id}']);
    expect(created.slice(7)).toEqual(['--', ...terminalColorFallbackArgv('/usr/bin/tmux', 'mocha', [process.execPath, created.at(-2)!, created.at(-1)!])]);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['set-option', '-t', '%7', '@rac_place', 'owen']);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['set-option', '-p', '-t', '%7', '@rac_console_managed', '1']);
  });

  it('preserves ordinary worktree names and removes tmux target separators', () => {
    expect(worktreeSessionName('/home/ubuntu/owen')).toBe('owen');
    expect(worktreeSessionName('/home/ubuntu/feature:demo')).toBe('feature-demo');
  });

  it('moves an existing dotted session aside by stable id while replacing it', async () => {
    run
      .mockResolvedValueOnce({ code: 0, stdout: '$42\n', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: 'ferry.fyi\n', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValue({ code: 0, stdout: '%7\n', stderr: '' });

    // the new session's pane id, the only reliable target for its options
    await expect(startNamedReplacementSession('/usr/bin/tmux', '/tmp/tmux', 'ferry.fyi', 'ferry.fyi', ['-c', '/home/ubuntu/ferry.fyi', 'codex'])).resolves.toBe('%7');

    expect(run.mock.calls[0]?.[1]).toEqual(['-S', '/tmp/tmux', 'display-message', '-p', '-t', '=ferry.fyi:', '#{session_id}']);
    expect(run.mock.calls[1]?.[1]).toEqual(['-S', '/tmp/tmux', 'display-message', '-p', '-t', '$42', '#{session_name}']);
    expect(run.mock.calls[2]?.[1]).toEqual(['-S', '/tmp/tmux', 'rename-session', '-t', '$42', expect.stringMatching(/^rac-replacing-[a-f0-9]+$/u)]);
    expect(run.mock.calls[3]?.[1]).toEqual(['-S', '/tmp/tmux', 'new-session', '-d', '-s', 'ferry.fyi', '-P', '-F', '#{pane_id}', '-c', '/home/ubuntu/ferry.fyi', 'codex']);
  });

  it('restores the old session name when its replacement cannot start', async () => {
    run
      .mockResolvedValueOnce({ code: 0, stdout: '$42\n', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: 'owen\n', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'failed' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });

    await expect(startNamedReplacementSession('/usr/bin/tmux', '/tmp/tmux', '$1', 'owen', ['codex'])).resolves.toBeUndefined();

    expect(run.mock.calls[4]?.[1]).toEqual(['-S', '/tmp/tmux', 'rename-session', '-t', '$42', 'owen']);
  });

  it('opens a fresh window in the marked worktree session even when its shell changed directories', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora({ id: 'alex', label: 'Alex', path: '/worktrees/alex', hostPath: '/home/ubuntu/alex' });
    const finder = { find: async () => [socket] };
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: '/home/ubuntu/alex/src', command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
    // the subdirectory shares the worktree's toplevel, so it belongs to the worktree
    const paneRoot = async (path: string) => path === '/home/ubuntu/alex/src' ? '/home/ubuntu/alex' : path;
    const service = new LaunchService(tmuxAgent, finder, panes as never, paneRoot, undefined, () => [worktree]);

    await expect(service.launch('alex')).resolves.toBe(true);
    const window = run.mock.calls.find(call => (call[1] as string[]).includes('new-window'))?.[1] as string[];
    expect(window.slice(0, 8)).toEqual(['-S', '/host-tmux/default', 'new-window', '-d', '-t', '$1', '-c', '/home/ubuntu/alex']);
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
  });

  it('uses the marked workspace session without modifying a shell in a nested checkout', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora({ id: 'alex', label: 'Alex', path: '/worktrees/alex', hostPath: '/home/ubuntu/alex' });
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: '/home/ubuntu/alex/.claude/worktrees/3', command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(), enter: vi.fn() };
    // the nested checkout is its own git worktree — its toplevel is itself, not alex
    const paneRoot = async (path: string) => path;
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, paneRoot, undefined, () => [worktree]);

    await expect(service.launch('alex')).resolves.toBe(true);

    // the nested checkout is left alone; the agent gets a fresh window in its marked session
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['new-window', '-d', '-t', '$1', '-c', '/home/ubuntu/alex']));
    expect(run.mock.calls.some(call => (call[1] as string[]).includes('new-session'))).toBe(false);
  });

  it('lists panes on every socket concurrently and prefers the first socket', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const first: SocketRef = { fingerprint: 'first', path: '/host-tmux/first', device: 1, inode: 1 };
    const second: SocketRef = { fingerprint: 'second', path: '/host-tmux/second', device: 1, inode: 2 };
    const worktree = cora({ id: 'alex', label: 'Alex', path: '/worktrees/alex', hostPath: '/home/ubuntu/alex' });
    const started: string[] = [];
    let releaseFirst!: () => void;
    // hold the first scan until concurrency has been observed
    const firstRead = new Promise<void>(resolve => { releaseFirst = resolve; });
    const finder = { find: async () => [first, second] };
    const pane = (socket: SocketRef, id: string) => ({ paneId: id, sessionId: '$1', pid: 123, path: '/home/ubuntu/alex', command: 'zsh', title: '', placeMark: worktree.id, socket });
    const panes = {
      // prove concurrent dispatch without depending on timer scheduling
      listPanes: async (socket: SocketRef) => {
        started.push(socket.fingerprint);
        // a sequential implementation cannot start the second scan yet
        if (socket === first) await firstRead;
        return [pane(socket, socket === first ? '%1' : '%2')];
      },
      pastePrompt: vi.fn(async () => true),
      enter: vi.fn(async () => true)
    };
    const service = new LaunchService(tmuxAgent, finder, panes as never, undefined, undefined, () => [worktree]);

    const launch = service.launch('alex');
    // the second scan must start while the first remains blocked
    try {
      await vi.waitFor(() => expect(started).toEqual(['first', 'second']));
    } finally {
      // release pending work even when the concurrency assertion fails
      releaseFirst();
      // drain the fixture before shared mocks can be reset
      await launch.catch(() => undefined);
    }
    await expect(launch).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['-S', '/host-tmux/first', 'new-window', '-d', '-t', '$1']));
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
  });

  it('preserves a terminal-open shell and launches beside it without replacing its session', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora({ id: 'owen', label: 'Owen', path: '/worktrees/owen', hostPath: '/home/ubuntu/owen' });
    const panes = {
      listPanes: async () => [{ paneId: '%4', sessionId: '$1', sessionName: 'operator-bash', pid: 123, path: '/home/ubuntu/owen', command: 'bash', title: '', placeMark: worktree.id, socket }],
      pastePrompt: vi.fn(),
      enter: vi.fn(),
      close: vi.fn()
    };
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree], () => new Set(['socket\0%4']));

    await expect(service.launch('owen')).resolves.toBe(true);

    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
    expect(panes.close).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['new-window', '-d', '-t', '$1']));
    expect(run.mock.calls.some(call => (call[1] as string[]).includes('new-session') || (call[1] as string[]).includes('rename-session'))).toBe(false);
  });

  it('does not fall back or modify the idle shell when its fresh window fails', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora();
    const panes = {
      // expose one marked worktree shell
      listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }],
      pastePrompt: vi.fn(async () => true),
      enter: vi.fn(async () => true)
    };
    run.mockImplementation(async (_binary: string, args: string[]) => args.includes('new-window') ? { code: 1, stdout: '', stderr: 'failed' } : { code: 0, stdout: '', stderr: '' });
    // silence the expected launch diagnostics
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);
    try {
      await expect(service.launch(worktree.id)).resolves.toBe(false);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("tmux new-window in '$1' failed (code 1): failed"));
      expect(panes.pastePrompt).not.toHaveBeenCalled();
      expect(panes.enter).not.toHaveBeenCalled();
      expect(run.mock.calls.filter(call => (call[1] as string[]).includes('new-window'))).toHaveLength(1);
      expect(run.mock.calls.some(call => (call[1] as string[]).includes('new-session'))).toBe(false);
    } finally {
      error.mockRestore();
    }
  });

  it('opens a fresh window with the configured host shell beside a matching pane', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_INTERACTIVE_SHELL = '/bin/bash';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora({ id: 'bash-project', label: 'Bash project', path: '/worktrees/bash-project', hostPath: '/home/operator/bash-project' });
    const panes = { listPanes: async () => [{ paneId: '%7', sessionId: '$7', pid: 456, path: worktree.hostPath!, command: 'bash', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

    await expect(service.launch(worktree.id)).resolves.toBe(true);

    const window = run.mock.calls.find(call => (call[1] as string[]).includes('new-window'))?.[1] as string[];
    expect(window).toEqual(expect.arrayContaining(['-t', '$7', '--', '/bin/bash', '-lc']));
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%9', '@rac_console_managed', '1']);
  });

  it('opens a fresh window when an existing marked session has a stack-like name', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora({ id: 'owen', label: 'Owen', path: '/worktrees/owen', hostPath: '/home/ubuntu/owen' });
    const panes = {
      listPanes: async () => [{ paneId: '%4', sessionId: '$1', sessionName: 'rac-stack-owen-a1b2c3', pid: 123, path: '/home/ubuntu/owen', command: 'bash', title: '', placeMark: worktree.id, socket }],
      pastePrompt: vi.fn(),
      enter: vi.fn()
    };
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

    await expect(service.launch('owen')).resolves.toBe(true);

    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['new-window', '-d', '-t', '$1', '-c', '/home/ubuntu/owen']));
    expect(run.mock.calls.some(call => (call[1] as string[]).includes('new-session'))).toBe(false);
  });

  // preserve modal panes while using their marked workspace session
  it('opens a fresh window beside a labeled update-advisor shell', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora({ id: 'remoteagents', label: 'Remote Agents', path: '/workspace', hostPath: '/home/ubuntu/remoteagents' });
    const panes = {
      listPanes: vi.fn().mockResolvedValue([{ paneId: '%4', sessionId: '$1', sessionName: 'rac-advisor', pid: 123, path: worktree.hostPath, command: 'zsh', title: '', displayLabel: 'Update Advisor Starting v4 abc1234', placeMark: worktree.id, socket }]),
      pastePrompt: vi.fn(),
      enter: vi.fn()
    };
    // expose the configured worktree
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

    await expect(service.resume(worktree.id)).resolves.toBe(true);

    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', expect.arrayContaining(['new-window', '-d', '-t', '$1', '-c', '/home/ubuntu/remoteagents']));
    expect(run.mock.calls.some(call => (call[1] as string[]).includes('new-session'))).toBe(false);
  });

  it('composes [program, …adapter args, …operator args] with the merged env as a shell-quoted prefix', () => {
    // program and args quoted only when unsafe; adapter args precede operator args
    expect(composeLaunch('/usr/local/bin/codex', ['resume', '--last'], ['--model', 'o3'])).toBe('/usr/local/bin/codex resume --last --model o3');
    // operator env overlays adapter env; values are single-quoted, embedded quotes escaped
    expect(composeLaunch('/opt/my agent/bin', [], ['--x'], { A: '1', B: '2' }, { B: 'two', C: "x'y" })).toBe("A=1 B=two C='x'\\''y' '/opt/my agent/bin' --x");
  });

  it('wraps a configured setup in its own eval so a failing setup aborts the launch', () => {
    // the setup is its own command (own eval), gating the program through &&
    expect(composeLaunch('/usr/local/bin/codex', [], [], {}, {}, 'rm -f .omx/state/session.json')).toBe("eval 'rm -f .omx/state/session.json' && /usr/local/bin/codex");
    // the setup precedes the env prefix; both run inside the same pane eval
    expect(composeLaunch('/usr/local/bin/codex', ['resume', '--last'], [], { A: '1' }, {}, 'true')).toBe('eval true && A=1 /usr/local/bin/codex resume --last');
    // a compound setup cannot re-associate the && and skip the program: it stays inside its eval
    expect(composeLaunch('/usr/local/bin/codex', [], [], {}, {}, 'test -f marker || ./repair.sh')).toBe("eval 'test -f marker || ./repair.sh' && /usr/local/bin/codex");
    // without a setup the composition is byte-identical to the setup-less call
    expect(composeLaunch('/usr/local/bin/codex', ['resume', '--last'], ['--model', 'o3'], {}, {}, undefined)).toBe('/usr/local/bin/codex resume --last --model o3');
  });

  it('launches a configured kind through its program, appending operator args and env', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
    const remembered: Array<[string, string]> = [];
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: async (key: string, kind: string) => { remembered.push([key, kind]); } };
    const config = { adapters: { claude: { transport: 'tmux', program: '/usr/local/bin/codex', args: ['--search'], env: { RAC_X: '1' }, launchable: true } }, projects: [] };
    const service = new LaunchService(config as never, { find: async () => [socket] }, panes as never, undefined, store as never, () => [worktree]);

    await expect(service.launch('cora')).resolves.toBe(true);

    // fresh launch: no adapter mode args, operator's --search appended, env prefixed
    const window = run.mock.calls.find(call => (call[1] as string[]).includes('new-window'))?.[1] as string[];
    expect(window.at(-1)).toContain('RAC_X=1');
    expect(window.at(-1)).toContain('/usr/local/bin/codex --settings');
    expect(window.at(-1)).toContain('--search');
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
    // the resolved kind is recorded for this Worktree and its Project
    expect(remembered).toEqual([['cora', 'claude'], ['proj', 'claude']]);
  });

  it('runs a configured setup command before the program in the launched pane', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
    const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: async () => {} };
    const config = { adapters: { claude: { transport: 'tmux', program: '/usr/local/bin/codex', args: [], env: {}, launchable: true, setup: 'rm -f .omx/state/session.json' } }, projects: [] };
    const service = new LaunchService(config as never, { find: async () => [socket] }, panes as never, undefined, store as never, () => [worktree]);

    await expect(service.launch('cora')).resolves.toBe(true);

    // the setup runs first in the same pane; its non-zero exit would stop the program
    const window = run.mock.calls.find(call => (call[1] as string[]).includes('new-window'))?.[1] as string[];
    const command = window.at(-1)!;
    expect(command).toContain('rm -f .omx/state/session.json');
    expect(command).toContain('/usr/local/bin/codex --settings');
    expect(command.indexOf('rm -f .omx/state/session.json')).toBeLessThan(command.indexOf('/usr/local/bin/codex --settings'));
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(panes.enter).not.toHaveBeenCalled();
  });

  it('delegates OMX fresh and resume launches without opening a terminal pane', async () => {
    const worktree = cora();
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: async () => {} };
    const config = { adapters: { codex: { program: '/usr/local/bin/codex', args: [], env: {}, launchable: true }, omx: { program: '/abs/omx', args: [], env: {}, launchable: true, setup: 'rm -f .omx/state/session.json' } }, projects: [] };
    const launchStructured = vi.fn(async () => true);
    const service = new LaunchService(config as never, undefined, undefined, undefined, store as never, () => [worktree], undefined, undefined, undefined, launchStructured);
    const conversation = '0198c333-3333-7333-8333-333333333333';

    await expect(service.launch('cora', 'omx')).resolves.toBe(true);
    await expect(service.resume('cora', 'omx')).resolves.toBe(true);
    await expect(service.resumeConversation('cora', conversation, 'omx')).resolves.toBe(true);

    expect(launchStructured.mock.calls.map(([, kind, options]) => [kind, options])).toEqual([
      ['omx', { sandboxed: false }],
      ['omx', { continue: true, sandboxed: false }],
      ['omx', { resume: conversation, sandboxed: false }]
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  // a refused holder admission is terminal; managed kinds never retry through tmux
  it.each(['codex', 'omx'] as const)('refuses a %s launch when structured admission rejects it without falling back to a terminal pane', async kind => {
    const worktree = cora();
    const config = { adapters: { codex: { program: '/usr/local/bin/codex', args: [], env: {}, launchable: true }, omx: { program: '/abs/omx', args: [], env: {}, launchable: true } }, projects: [] };
    const launchStructured = vi.fn(async () => false);
    const service = new LaunchService(config as never, undefined, undefined, undefined, undefined, () => [worktree], undefined, undefined, undefined, launchStructured);

    await expect(service.launch(worktree.id, kind)).resolves.toBe(false);

    expect(launchStructured).toHaveBeenCalledWith(expect.objectContaining({ id: worktree.id }), kind, { sandboxed: false });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a requested kind that is not configured or launchable', async () => {
    const worktree = cora();
    const config = { adapters: { codex: { program: '/usr/local/bin/codex', args: [], env: {}, launchable: true } }, projects: [] };
    const service = new LaunchService(config as never, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    // claude is a known kind but has no configured, registered adapter
    await expect(service.launch('cora', 'claude')).resolves.toBe(false);
    // an unlaunchable codex (non-executable program) is refused too
    const unlaunchable = new LaunchService({ adapters: { codex: { program: '/nope', args: [], env: {}, launchable: false } }, projects: [] } as never, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);
    await expect(unlaunchable.launch('cora')).resolves.toBe(false);
  });

  it('does not consult the store when a single kind can launch', async () => {
    const config = { adapters: { codex: { program: '/usr/local/bin/codex', args: [], env: {}, launchable: true } }, projects: [] };
    const lookups: string[] = [];
    const store = { launchProfiles: async () => { lookups.push('read'); return {}; }, rememberLaunchProfile: async () => {} };
    const service = new LaunchService(config as never, { find: async () => [] }, undefined, undefined, store as never);
    // with a single launchable kind the store is not even consulted
    await service.resolveLaunchKind('cora');
    expect(lookups).toEqual([]);
  });

  describe('Console shells', () => {
    const alex = () => cora({ id: 'alex', label: 'Alex', path: '/worktrees/alex', hostPath: '/home/ubuntu/alex' });
    // a pane of Alex's Workspace session unless `over` says otherwise
    const shellPane = (over: Record<string, unknown>, socket: SocketRef) => ({ paneId: '%1', sessionId: '$1', pid: 1, path: '/home/ubuntu/alex', command: 'zsh', title: '', placeMark: 'alex', socket, ...over });

    it('opens a Console shell beside a live Agent as a detached window with cwd, a login shell and both marker options', async () => {
      // the argv contract: a detached window (`-d`), the Worktree cwd, a login shell, and the
      // two markers set at creation so a restart rediscovers the shell from them
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      const socket: SocketRef = { fingerprint: 'sock', path: '/tmp/tmux/default', device: 1, inode: 1 };
      const worktree = alex();
      const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree], () => new Set(), async placeId => (placeId === 'alex' ? { socket, session: '$1' } : undefined));

      await expect(service.createConsoleShell(worktreePlace(worktree), 'build')).resolves.toBe('%9');

      const newWindow = run.mock.calls.find(call => call[1].includes('new-window'));
      expect(newWindow?.[1]).toEqual(['-S', '/tmp/tmux/default', 'new-window', '-d', '-t', '$1', '-c', '/worktrees/alex', '-P', '-F', '#{pane_id}', '--', ...terminalColorFallbackArgv('/usr/bin/tmux', 'mocha', [interactiveShellPath(), '-l'])]);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux/default', 'set-option', '-p', '-t', '%9', '@rac_role', 'shell']);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux/default', 'set-option', '-p', '-t', '%9', '@rac_pane_name', 'build']);
    });

    it('runs a startup command (the editor) through the interactive bootstrap, closing the pane when it exits', async () => {
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      const socket: SocketRef = { fingerprint: 'sock', path: '/tmp/tmux/default', device: 1, inode: 1 };
      const worktree = alex();
      const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree], () => new Set(), async placeId => (placeId === 'alex' ? { socket, session: '$1' } : undefined));

      await expect(service.createConsoleShell(worktreePlace(worktree), 'nvim', '/usr/bin/nvim')).resolves.toBe('%9');

      const newWindow = run.mock.calls.find(call => call[1].includes('new-window'));
      expect(newWindow?.[1].slice(12)).toEqual(terminalColorFallbackArgv('/usr/bin/tmux', 'mocha', [interactiveShellPath(), '-lc', interactiveShellBootstrap('/usr/bin/nvim', '$HOME', interactiveShellPath())]));
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux/default', 'set-option', '-p', '-t', '%9', '@rac_pane_name', 'nvim']);
      // an operator's `remain-on-exit on` would otherwise keep the dead pane
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux/default', 'set-option', '-p', '-t', '%9', 'remain-on-exit', 'off']);
      expect(run.mock.calls.some(call => call[1].includes('@rac_key_binding'))).toBe(false);

      // a key binding's Terminal is tagged with the binding, so `reuse` can find it
      await service.createConsoleShell(worktreePlace(worktree), 'lazygit', 'lazygit', 'prefix g');
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/tmp/tmux/default', 'set-option', '-p', '-t', '%9', '@rac_key_binding', 'prefix g']);
    });

    it('opens the first Console shell in a fresh session named for the Worktree when there is no live Agent', async () => {
      run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
      const socket: SocketRef = { fingerprint: 'sock', path: '/tmp/tmux/default', device: 1, inode: 1 };
      const worktree = alex();
      const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, undefined, undefined, undefined, () => [worktree]);

      await expect(service.createConsoleShell(worktreePlace(worktree), '')).resolves.toBe('%5');

      const newSession = run.mock.calls.find(call => call[1].includes('new-session'));
      expect(newSession?.[1]).toEqual(['new-session', '-d', '-s', 'alex', '-c', '/worktrees/alex', '-P', '-F', '#{pane_id}', '--', ...terminalColorFallbackArgv('/usr/bin/tmux', 'mocha', [interactiveShellPath(), '-l'])]);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['set-option', '-p', '-t', '%5', '@rac_role', 'shell']);
      // the new session is the Worktree's Workspace
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['set-option', '-t', '%5', '@rac_place', 'alex']);
    });

    it('opens a fresh window in a Console shell session without modifying the shell', async () => {
      process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
      const worktree = alex();
      const panes = { listPanes: async () => [shellPane({ role: 'shell' }, socket)], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
      const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

      await expect(service.launch('alex')).resolves.toBe(true);

      expect(panes.pastePrompt).not.toHaveBeenCalled();
      // the launch adds a window to the session holding the Console shell
      const newWindow = run.mock.calls.find(call => call[1].includes('new-window'));
      expect(newWindow?.[1]).toEqual(expect.arrayContaining(['-S', '/host-tmux/default', 'new-window', '-d', '-t', '$1']));
    });

    it("launches a second Agent at a Worktree as a window in the running Agent's session, never replacing it", async () => {
      process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
      const worktree = alex();
      // the live Agent's session has placement priority
      const panes = { listPanes: async () => [shellPane({ command: 'codex' }, socket)], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
      const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree], () => new Set(), async placeId => (placeId === 'alex' ? { socket, session: '$3' } : undefined));

      await expect(service.launch('alex')).resolves.toBe(true);

      const newWindow = run.mock.calls.find(call => call[1].includes('new-window'));
      expect(newWindow?.[1]).toEqual(expect.arrayContaining(['-S', '/host-tmux/default', 'new-window', '-d', '-t', '$3']));
      expect(run.mock.calls.some(call => call[1].includes('new-session') || call[1].includes('rename-session'))).toBe(false);
    });

    // a Stack process runs in the Workspace session; its pane's foreground command is the login
    // shell wrapping the dev server, so only its role tells it from an idle shell
    it('opens beside a Stack process pane without typing into the dev server', async () => {
      process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
      const worktree = alex();
      const panes = { listPanes: async () => [shellPane({ role: 'process' }, socket)], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
      const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

      await expect(service.launch('alex')).resolves.toBe(true);

      expect(panes.pastePrompt).not.toHaveBeenCalled();
    });

    // Start makes a Worktree's Workspace session when it has none; a later launch joins it
    // rather than start (or, on the bridge, displace it with) another
    it("joins the session holding the Worktree's Stack process when it has no Agent or Console shell", async () => {
      process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
      const worktree = alex();
      const panes = { listPanes: async () => [shellPane({ sessionId: '$4', role: 'process' }, socket)], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
      const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

      await expect(service.launch('alex')).resolves.toBe(true);

      const newWindow = run.mock.calls.find(call => call[1].includes('new-window'));
      expect(newWindow?.[1]).toEqual(expect.arrayContaining(['-S', '/host-tmux/default', 'new-window', '-d', '-t', '$4']));
      expect(run.mock.calls.some(call => call[1].includes('new-session') || call[1].includes('rename-session'))).toBe(false);
    });

    it('opens beside a pane the operator currently has open as a Terminal', async () => {
      process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
      const worktree = alex();
      // the browser-open shell remains untouched
      const panes = { listPanes: async () => [shellPane({}, socket)], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
      const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree], () => new Set(['sock\0%1']));

      await expect(service.launch('alex')).resolves.toBe(true);

      expect(panes.pastePrompt).not.toHaveBeenCalled();
    });

    it("killWorktreeShells leaves a Console shell, a Stack process and an open Terminal alone, killing only an idle landing shell", async () => {
      const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
      const worktree = alex();
      const closed: string[] = [];
      const panes = {
        listPanes: async () => [
          shellPane({ paneId: '%1', role: 'shell' }, socket),
          shellPane({ paneId: '%2' }, socket),
          shellPane({ paneId: '%3' }, socket),
          // the operator's own shell in the checkout, outside the Workspace session
          shellPane({ paneId: '%4', sessionId: '$2', placeMark: undefined }, socket),
          // a Stack process, whose pane reports the login shell wrapping it
          shellPane({ paneId: '%5', role: 'process' }, socket)
        ],
        close: async (_socket: SocketRef, pane: string) => { closed.push(pane); return true; }
      };
      const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree], () => new Set(['sock\0%3']));

      await service.killWorktreeShells(worktree);

      // %1 is a Console shell, %3 is open as a Terminal, %4 is not the Workspace's, %5 is a Stack
      // process; only the idle landing shell %2 is killed
      expect(closed).toEqual(['%2']);
    });

    it("placeConsoleShells returns the Console shells of this Worktree's Workspace session, wherever they have cd'd", async () => {
      const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
      const worktree = alex();
      const panes = { listPanes: async () => [
        shellPane({ paneId: '%1', role: 'shell', paneName: 'build' }, socket),
        shellPane({ paneId: '%2' }, socket),                                                  // a landing shell, no Console shell
        shellPane({ paneId: '%3', sessionId: '$2', role: 'shell', placeMark: 'other' }, socket), // another Workspace's, sat in Alex's folder
        shellPane({ paneId: '%4', role: 'shell', path: '/home/ubuntu/other' }, socket),       // Alex's own, cd'd into another Worktree
        shellPane({ paneId: '%5', sessionId: '$3', role: 'shell', placeMark: undefined }, socket) // an unclaimed session
      ] };
      const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

      const shells = await service.placeConsoleShells(worktree);
      expect(shells.map(shell => shell.paneId)).toEqual(['%1', '%4']);
      expect(service.consoleShellBusy(shells[0]!)).toBe(false);
    });

    describe('Place membership', () => {
      const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
      const notes = { id: 'notes', label: 'Notes', path: '/data/notes', identity: '/data/notes', mode: 'directory', hostPath: '/host/notes', worktreesDirectory: '/data/notes-worktrees', available: true, push: { label: 'p', prompt: '$p' } };
      const config = { ...(tmuxAgent as object), projects: [notes], scratchDirectory: '/home/me/scratch' } as never;
      // non-git fake paths are their own roots, as a real `git rev-parse` failure resolves them
      const service = (panes: Array<Record<string, unknown>>, worktrees: Worktree[] = [alex()]) => new LaunchService(config, { find: async () => [socket] }, { listPanes: async () => panes.map(pane => ({ sessionId: '$1', pid: 1, command: 'zsh', title: '', socket, ...pane })) } as never, async path => path, undefined, () => worktrees);

      it("streams every pane of the Place's Workspace sessions and none of another session's, though it sits in the Place's folder", async () => {
        const panes = await service([
          { paneId: '%1', sessionId: '$1', path: '/data/notes/2026', placeMark: 'notes:/data/notes' },
          { paneId: '%2', sessionId: '$1', path: '/tmp', placeMark: 'notes:/data/notes' },
          { paneId: '%3', sessionId: '$2', path: '/data/notes' },
          // the status-probe holder inherits the console's cwd and is never marked
          { paneId: '%4', sessionId: '$3', sessionName: 'rac-stack-probes', command: 'sh', path: '/data/notes' },
          { paneId: '%5', sessionId: '$4', path: '/data/notes', placeMark: 'scratch:/srv/tools' }
        ]).placePanes({ id: 'notes:/data/notes' });

        expect(panes.map(pane => pane.paneId)).toEqual(['%1', '%2']);
      });

      it("lists a Place's Console shells by their session's mark, wherever they have cd'd", async () => {
        const shells = await service([
          { paneId: '%1', role: 'shell', path: '/data/notes', placeMark: 'notes:/data/notes' },
          { paneId: '%2', role: 'shell', path: '/srv/tools', placeMark: 'notes:/data/notes' },
          { paneId: '%3', path: '/data/notes', placeMark: 'notes:/data/notes' },
          { paneId: '%4', sessionId: '$2', role: 'shell', path: '/data/notes', placeMark: 'scratch:/home/me/scratch' },
          { paneId: '%5', sessionId: '$3', role: 'shell', path: '/data/notes' }
        ]).placeConsoleShells({ id: 'notes:/data/notes' });

        expect(shells.map(shell => shell.paneId)).toEqual(['%1', '%2']);
      });

      it("opens a directory Project's first Console shell in its bridge host path, in a session named for it", async () => {
        process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
        run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
        const launch = service([]);

        await expect(launch.createConsoleShell({ id: 'notes:/data/notes', kind: 'directory', projectId: 'notes', home: '/data/notes', hostPath: '/host/notes' }, 'build')).resolves.toBe('%5');

        const newSession = run.mock.calls.find(call => call[1].includes('new-session'));
        expect(newSession?.[1]).toEqual(expect.arrayContaining(['-S', '/host-tmux/default', 'new-session', '-d', '-s', 'notes', '-c', '/host/notes']));
        expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%5', '@rac_pane_name', 'build']);
      });

      it("opens a Scratch Place's Console shell in the session already holding its shells", async () => {
        const createConsoleShellWindow = vi.fn(async () => '%9');
        // another Place's shell comes first, so only the Place filter picks the right session
        const panes = [
          { paneId: '%2', sessionId: '$1', role: 'shell', path: '/data/notes', placeMark: 'notes:/data/notes' },
          { paneId: '%1', sessionId: '$4', role: 'shell', path: '/home/me/scratch', placeMark: 'scratch:/home/me/scratch' }
        ].map(pane => ({ pid: 1, command: 'zsh', title: '', socket, ...pane }));
        const launch = new LaunchService(config, { find: async () => [socket] }, { listPanes: async () => panes, createConsoleShellWindow } as never, async path => path, undefined, () => [alex()]);

        await expect(launch.createConsoleShell({ id: 'scratch:/home/me/scratch', kind: 'scratch', projectId: 'scratch', home: '/home/me/scratch' }, '')).resolves.toBe('%9');

        expect(createConsoleShellWindow).toHaveBeenCalledWith(socket, '$4', '/home/me/scratch', terminalColorFallbackArgv('/usr/bin/tmux', 'mocha', [interactiveShellPath(), '-l']), '');
        expect(run.mock.calls.some(call => call[1].includes('new-session'))).toBe(false);
      });
    });
  });

  describe('Launching into a directory Project or Scratch joins its Place', () => {
    const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
    const notes = { id: 'notes', label: 'Notes', path: '/data/notes', identity: '/data/notes', mode: 'directory', hostPath: '/host/notes', available: true };
    const config = { ...(tmuxAgent as object), projects: [notes], scratchDirectory: '/home/me/scratch' } as never;
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: async () => {} };
    // a pane of the notes Workspace session unless `over` says otherwise
    const pane = (over: Record<string, unknown>) => ({ paneId: '%1', sessionId: '$1', pid: 1, path: '/host/notes', command: 'zsh', title: '', placeMark: 'notes:/data/notes', socket, ...over });
    // non-git fake paths are their own roots, as a real `git rev-parse` failure resolves them
    const service = (panes: Array<Record<string, unknown>>, agentSession: (placeId: string) => Promise<TmuxSession | undefined> = async () => undefined, extra: Record<string, unknown> = {}, placeConfig = config) =>
      new LaunchService(placeConfig, { find: async () => [socket] }, { listPanes: async () => panes.map(pane), pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true), ...extra } as never, async path => path, store as never, () => [], () => new Set(), agentSession);
    const tmuxCall = (verb: string) => run.mock.calls.find(call => (call[1] as string[]).includes(verb))?.[1] as string[] | undefined;
    beforeEach(() => { process.env.RAC_HOST_TMUX_DIR = '/host-tmux'; });

    it("opens a fresh window in the Place's marked session without modifying any existing pane", async () => {
      const pastePrompt = vi.fn(async () => true);
      const enter = vi.fn(async () => true);
      run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
      const launch = service([
        { paneId: '%1', role: 'shell', consoleManaged: true, displayLabel: 'Notes' }, // a Console shell
        { paneId: '%2' },                                                            // the operator's own shell
        { paneId: '%6', consoleManaged: true },                                      // another console-managed pane
        { paneId: '%3', path: '/host/notes/drafts', consoleManaged: true, displayLabel: 'Notes' }, // a subfolder
        { paneId: '%4', consoleManaged: true, displayLabel: 'Update Advisor' },     // another launch's label
        { paneId: '%7', command: 'codex', consoleManaged: true, displayLabel: 'Notes' }, // a running Agent
        { paneId: '%8', sessionId: '$2', consoleManaged: true, displayLabel: 'Notes', placeMark: undefined }, // outside the Workspace session
        { paneId: '%5', consoleManaged: true, displayLabel: 'Notes' }               // the Project's last Agent, exited
      ], undefined, { pastePrompt, enter });

      await expect(launch.launchProjectDirectory('notes')).resolves.toBe(true);

      expect(pastePrompt).not.toHaveBeenCalled();
      expect(enter).not.toHaveBeenCalled();
      expect(tmuxCall('new-window')?.slice(0, 8)).toEqual(['-S', '/host-tmux/default', 'new-window', '-d', '-t', '$1', '-c', '/host/notes']);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%9', '@rac_display_label', 'Notes']);
      expect(tmuxCall('new-session')).toBeUndefined();
    });

    it('opens fresh windows at the Place home for Scratch and an unbridged directory Project', async () => {
      let paneId = 8;
      run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? `%${++paneId}` : '', stderr: '' }));
      const pastePrompt = vi.fn(async () => true);
      const enter = vi.fn(async () => true);
      const local = { ...(config as object), projects: [{ ...notes, hostPath: undefined }] } as never;
      const launch = service([
        { paneId: '%1', path: '/data/notes', consoleManaged: true, displayLabel: 'Notes' },
        { paneId: '%2', sessionId: '$2', path: '/home/me/scratch', consoleManaged: true, displayLabel: scratchLabel, placeMark: 'scratch:/home/me/scratch' }
      ], undefined, { pastePrompt, enter }, local);

      await expect(launch.launchProjectDirectory('notes')).resolves.toBe(true);
      await expect(launch.launchHome()).resolves.toBe(true);

      const windows = run.mock.calls.filter(call => (call[1] as string[]).includes('new-window')).map(call => call[1] as string[]);
      expect(windows.map(window => window.slice(4, 8))).toEqual([['-t', '$1', '-c', '/data/notes'], ['-t', '$2', '-c', '/home/me/scratch']]);
      expect(pastePrompt).not.toHaveBeenCalled();
      expect(enter).not.toHaveBeenCalled();
      expect(tmuxCall('new-session')).toBeUndefined();
    });

    it("opens a Scratch launch as a window in the session holding the Scratch folder's Console shells", async () => {
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      // another Place's shell comes first, and a stranger's shell sits in the Scratch folder
      const launch = service([
        { paneId: '%2', sessionId: '$1', role: 'shell' },
        { paneId: '%1', sessionId: '$4', role: 'shell', path: '/home/me/scratch/probe', placeMark: 'scratch:/home/me/scratch' },
        { paneId: '%6', sessionId: '$5', path: '/home/me/scratch', placeMark: undefined }
      ]);

      await expect(launch.launchHome()).resolves.toBe(true);

      expect(tmuxCall('new-window')?.slice(0, 8)).toEqual(['-S', '/host-tmux/default', 'new-window', '-d', '-t', '$4', '-c', '/home/me/scratch']);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%9', '@rac_display_label', scratchLabel]);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%9', '@rac_console_managed', '1']);
      expect(tmuxCall('new-session')).toBeUndefined();
    });

    it("opens a directory-Project launch as a window in its live Agent's session when it has no Console shells", async () => {
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      const agentSocket: SocketRef = { fingerprint: 'mine', path: '/run/user/1000/tmux/default', device: 3, inode: 4 };
      const asked: string[] = [];
      const launch = service([{ paneId: '%3', sessionId: '$2', role: 'shell', path: '/home/me/scratch', placeMark: 'scratch:/home/me/scratch' }], async placeId => { asked.push(placeId); return placeId === 'notes:/data/notes' ? { socket: agentSocket, session: '$7' } : undefined; });

      await expect(launch.launchProjectDirectory('notes')).resolves.toBe(true);

      expect(asked).toEqual(['notes:/data/notes']);
      const window = tmuxCall('new-window');
      expect(window?.slice(0, 8)).toEqual(['-S', '/run/user/1000/tmux/default', 'new-window', '-d', '-t', '$7', '-c', '/host/notes']);
      // the host bootstrap exports the account home, as a fresh directory launch does
      expect(window?.join(' ')).toContain("export HOME='/host'");
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/run/user/1000/tmux/default', 'set-option', '-p', '-t', '%9', '@rac_display_label', 'Notes']);
    });

    // closes only the fresh place window when its label fails
    it('closes a fresh Place window when its display label fails', async () => {
      // fail only the required display label after creation
      run.mockImplementation(async (_binary: string, args: string[]) => ({ code: args.includes('@rac_display_label') ? 1 : 0, stdout: args.includes('new-window') ? '%9' : '', stderr: '' }));
      const launch = service([{ paneId: '%1', role: 'shell', consoleManaged: true, displayLabel: 'Notes' }]);

      await expect(launch.launchProjectDirectory('notes')).resolves.toBe(false);

      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%9']);
      expect(run).not.toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%1']);
    });

    it('starts a session named for the Place when it has nothing to join', async () => {
      let panes = 0;
      run.mockImplementation(async (_bin: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? `%${++panes}` : '', stderr: '' }));
      const launch = service([]);

      await expect(launch.launchProjectDirectory('notes')).resolves.toBe(true);
      await expect(launch.launchHome()).resolves.toBe(true);

      const sessions = run.mock.calls.filter(call => (call[1] as string[]).includes('new-session')).map(call => (call[1] as string[]).slice(0, 8));
      expect(sessions).toEqual([
        ['-S', '/host-tmux/default', 'new-session', '-d', '-s', 'notes', '-c', '/host/notes'],
        ['-S', '/host-tmux/default', 'new-session', '-d', '-s', 'scratch', '-c', '/home/me/scratch']
      ]);
      // options target the new pane, never the bare session name (which can resolve to a window elsewhere)
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-t', '%1', '@rac_place', 'notes:/data/notes']);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-t', '%2', '@rac_place', 'scratch:/home/me/scratch']);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%1', '@rac_display_label', 'Notes']);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%1', '@rac_console_managed', '1']);
      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%2', '@rac_display_label', scratchLabel]);
    });

    // closes the fresh place session pane when its label fails
    it('closes a fresh Place session when its display label fails', async () => {
      // fail only the required display label after creation
      run.mockImplementation(async (_binary: string, args: string[]) => ({ code: args.includes('@rac_display_label') ? 1 : 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
      const launch = service([]);

      await expect(launch.launchProjectDirectory('notes')).resolves.toBe(false);

      expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%5']);
    });

    it('writes a dotted Place folder as tmux will list its session, so the free-name check sees it', async () => {
      run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('list-sessions') ? 'example_com\n' : args.includes('new-session') ? '%5' : '', stderr: '' }));
      const dotted = { ...(config as object), projects: [{ ...notes, hostPath: '/srv/example.com' }] } as never;

      await expect(service([], undefined, {}, dotted).launchProjectDirectory('notes')).resolves.toBe(true);

      expect(tmuxCall('new-session')?.slice(0, 6)).toEqual(['-S', '/host-tmux/default', 'new-session', '-d', '-s', 'example_com-2']);
    });

    it('suffixes the Place session past a name another session already holds', async () => {
      run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('list-sessions') ? 'notes\n' : args.includes('new-session') ? '%5' : '', stderr: '' }));

      await expect(service([]).launchProjectDirectory('notes')).resolves.toBe(true);

      expect(tmuxCall('new-session')?.slice(0, 6)).toEqual(['-S', '/host-tmux/default', 'new-session', '-d', '-s', 'notes-2']);
    });

    it('launches a local Place window through the runner, keeping the command out of the process table', async () => {
      delete process.env.RAC_HOST_TMUX_DIR;
      const root = await mkdtemp(join(tmpdir(), 'rac-launch-'));
      tempDirs.push(root);
      run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
      const local: SocketRef = { fingerprint: 'mine', path: '/tmp/tmux-1000/default', device: 3, inode: 4 };
      const launch = new LaunchService(config, { find: async () => [] }, { listPanes: async () => [] } as never, async path => path, store as never, () => [], () => new Set(), async () => ({ socket: local, session: '$7' }), root);

      await expect(launch.launchHome()).resolves.toBe(true);

      expect(tmuxCall('new-window')?.slice(0, 9)).toEqual(['-S', '/tmp/tmux-1000/default', 'new-window', '-d', '-t', '$7', '-P', '-F', '#{pane_id}']);
      const created = tmuxCall('new-window')!;
      expect(created.slice(9)).toEqual(['--', ...terminalColorFallbackArgv('/usr/bin/tmux', 'mocha', [process.execPath, created.at(-2)!, created.at(-1)!])]);
      expect(tmuxCall('new-window')?.join(' ')).not.toContain(codexProgram);
    });

    it('refuses a second launch into the same Place while the first is in flight, but not one into another Place', async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let lists = 0;
      const launch = new LaunchService(config, { find: async () => [socket] }, { listPanes: async () => { lists += 1; if (lists === 1) await gate; return []; } } as never, async path => path, store as never, () => []);

      const first = launch.launchProjectDirectory('notes');
      await vi.waitFor(() => expect(lists).toBe(1));
      await expect(launch.launchProjectDirectory('notes')).resolves.toBe(false);
      await expect(launch.launchHome()).resolves.toBe(true);
      run.mockResolvedValue({ code: 0, stdout: '%5', stderr: '' });
      release();
      await expect(first).resolves.toBe(true);
      // the Place is free again once its launch settles
      await expect(launch.launchProjectDirectory('notes')).resolves.toBe(true);
    });

    it('resolves the Place each in-place launch joins', async () => {
      const launch = service([]);

      await expect(launch.directoryPlace('notes')).resolves.toMatchObject({ id: 'notes:/data/notes', kind: 'directory', label: 'Notes' });
      await expect(launch.directoryPlace('absent')).resolves.toBeUndefined();
      // a repository Project launches through its Worktrees, an unavailable one has nothing to join
      const refused = service([], undefined, {}, { ...(config as object), projects: [{ ...notes, mode: 'repository' }, { ...notes, id: 'gone', available: false }] } as never);
      await expect(refused.directoryPlace('notes')).resolves.toBeUndefined();
      await expect(refused.directoryPlace('gone')).resolves.toBeUndefined();
      await expect(launch.scratchPlace()).resolves.toMatchObject({ id: 'scratch:/home/me/scratch', kind: 'scratch', label: scratchLabel });
    });
  });
});

// A checkout path is agent-controlled: an Agent can create a Worktree whose folder name carries a
// tmux format. tmux format-expands a `-c` start directory and a `-s` session name, so an
// undoubled `#(…)` in either would run a shell command inside the tmux server.
describe('hostile checkout paths', () => {
  const hostile = '/worktrees/x#(touch pwned)';
  // every `-c` / `-s` value a tmux call carried
  const formatted = () => run.mock.calls.flatMap(call => (call[1] as string[]).flatMap((arg, index, args) => (args[index - 1] === '-c' || args[index - 1] === '-s') && args[index - 2] !== '/bin/sh' ? [arg] : []));
  const expectLiteral = () => {
    const values = formatted();
    expect(values.length).toBeGreaterThan(0);
    // `##` collapses back to `#`; an undoubled `#(` would run
    for (const value of values) expect(value).not.toMatch(/(?:^|[^#])(?:##)*#\(/u);
  };
  const created = (verb: string) => run.mock.calls.find(call => (call[1] as string[]).includes(verb))?.[1] as string[];

  it('starts a Worktree idle shell with its session name and directory as literals, locally and on the bridge', async () => {
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%7\n' : '', stderr: '' }));
    delete process.env.RAC_HOST_TMUX_DIR;
    const local = testWorktree({ id: 'x', projectId: 'proj', path: hostile, identity: hostile, main: false });
    await expect(new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [local]).startWorktreeShell(local)).resolves.toBe(true);
    expect(created('new-session')).toEqual(expect.arrayContaining(['-s', 'x##(touch pwned)', '-c', '/worktrees/x##(touch pwned)']));
    expectLiteral();

    run.mockClear();
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const bridged = cora({ id: 'x', path: hostile, hostPath: '/home/ubuntu/x#(touch pwned)' });
    await expect(new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [bridged]).startWorktreeShell(bridged)).resolves.toBe(true);
    expect(created('new-session')).toEqual(expect.arrayContaining(['-c', '/home/ubuntu/x##(touch pwned)']));
    expectLiteral();
  });

  it('launches an Agent into a fresh session on the bridge with its name and directory as literals', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%7\n' : '', stderr: '' }));
    const worktree = cora({ id: 'x', path: hostile, hostPath: '/home/ubuntu/x#(touch pwned)' });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, { listPanes: async () => [] } as never, undefined, undefined, () => [worktree]);

    await expect(service.launch('x')).resolves.toBe(true);
    expect(created('new-session')).toEqual(expect.arrayContaining(['-s', 'x##(touch pwned)', '-c', '/home/ubuntu/x##(touch pwned)']));
    expectLiteral();
  });

  it("launches an Agent as a window of the Place's session with its directory as a literal", async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockResolvedValue({ code: 0, stdout: '%9', stderr: '' });
    const socket: SocketRef = { fingerprint: 'sock', path: '/host-tmux/default', device: 1, inode: 2 };
    const worktree = cora({ id: 'x', path: hostile, hostPath: '/home/ubuntu/x#(touch pwned)' });
    const service = new LaunchService(tmuxAgent, { find: async () => [socket] }, { listPanes: async () => [] } as never, undefined, undefined, () => [worktree], () => new Set(), async () => ({ socket, session: '$3' }));

    await expect(service.launch('x')).resolves.toBe(true);
    expect(created('new-window')).toEqual(expect.arrayContaining(['-c', '/home/ubuntu/x##(touch pwned)']));
    expectLiteral();
  });

  it("opens a Worktree's first Console shell in a fresh session with its name and directory as literals", async () => {
    delete process.env.RAC_HOST_TMUX_DIR;
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%5' : '', stderr: '' }));
    const worktree = testWorktree({ id: 'x', projectId: 'proj', path: hostile, identity: hostile, main: false });
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.createConsoleShell(worktreePlace(worktree), '')).resolves.toBe('%5');
    expect(created('new-session')).toEqual(expect.arrayContaining(['-s', 'x##(touch pwned)', '-c', '/worktrees/x##(touch pwned)']));
    expectLiteral();
  });

  it('replaces a named session with the new name as a literal, and restores it as one', async () => {
    run.mockImplementation(async (_binary: string, args: string[]) => {
      if (args.includes('display-message')) return { code: 0, stdout: args.at(-1) === '#{session_id}' ? '$1\n' : 'x#(touch pwned)\n', stderr: '' };
      // the new session fails, so the displaced one is renamed back
      if (args.includes('new-session')) return { code: 1, stdout: '', stderr: 'boom' };
      return { code: 0, stdout: '', stderr: '' };
    });
    await expect(startNamedReplacementSession('/usr/bin/tmux', '/host-tmux/default', 'x#(touch pwned)', 'x#(touch pwned)', ['-c', '/tmp'], run as never)).resolves.toBeUndefined();
    expect(created('new-session')).toEqual(expect.arrayContaining(['-s', 'x##(touch pwned)']));
    const restored = run.mock.calls.map(call => call[1] as string[]).filter(args => args.includes('rename-session')).at(-1);
    expect(restored?.at(-1)).toBe('x##(touch pwned)');
  });
});

describe('Review run launches', () => {
  // Codex review presets use the short model selector
  it('keeps one review model selector while preserving read-only restrictions', () => {
    const config = { adapters: { codex: { program: codexProgram, args: ['--model', 'operator'], env: {}, launchable: true, allowedModels: [{ model: 'allowed' }] } }, projects: [] };
    const service = new LaunchService(config as never);
    const review = { runId: 'run_abcdefgh1234', label: 'Review', extraArgs: reviewRunArgs('codex', { model: 'allowed' }), replacedFlags: reviewReplacedFlags('codex', { model: 'allowed' }) };
    const command = (service as unknown as { composeKindLaunch(kind: string, input: unknown, review: unknown): string }).composeKindLaunch('codex', { mode: 'fresh', cwd: '/repo', sandboxed: false }, review);
    expect(command.match(/(?:--model|-m) allowed/gu)).toHaveLength(1);
    expect(command).toContain('--sandbox read-only');
    expect(command).not.toContain('operator');
  });

  const socket: SocketRef = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
  const runId = 'run_abcdefgh1234';

  it('drops replaced operator flags with their values and appends the run arguments last', () => {
    const flags = reviewReplacedFlags('codex', { model: 'gpt-5' });
    expect(withoutFlags(['-c', 'check_for_update_on_startup=false', '--sandbox', 'workspace-write', '-m', 'o3', '--dangerously-bypass-approvals-and-sandbox', '--model=o4', '--search'], flags)).toEqual(['-c', 'check_for_update_on_startup=false', '--search']);
    // a variadic flag takes every following value, up to the next flag
    expect(withoutFlags(['--mcp-config', 'a.json', 'b.json', '--verbose'], reviewReplacedFlags('claude', {}))).toEqual(['--verbose']);
    expect(reviewRunArgs('codex', { model: 'gpt-5', effort: 'low' })).toEqual(['--sandbox', 'read-only', '--ask-for-approval', 'never', '-m', 'gpt-5', '-c', 'model_reasoning_effort=low']);
    expect(reviewRunArgs('claude', { readDirectory: '/tmp/runs', effort: 'high' })).toEqual(['--tools', 'Read,Grep,Glob,Skill', '--strict-mcp-config', '--setting-sources', 'user', '--add-dir', '/tmp/runs', '--effort', 'high']);
    expect(composeLaunch('/usr/local/bin/codex', [], ['-c', 'x=1'], {}, {}, undefined, ['--sandbox', 'read-only'])).toBe('/usr/local/bin/codex -c x=1 --sandbox read-only');
  });

  it('keeps the operator model and effort unless the run sets its own, but always drops loosening flags', () => {
    const operator = ['--model', 'opus', '--effort', 'max', '--tools', 'Bash', '--mcp-config', 'a.json', '--setting-sources', 'user,project,local', '--verbose'];
    expect(withoutFlags(operator, reviewReplacedFlags('claude', {}))).toEqual(['--model', 'opus', '--effort', 'max', '--verbose']);
    expect(withoutFlags(operator, reviewReplacedFlags('claude', { effort: 'high' }))).toEqual(['--model', 'opus', '--verbose']);
    expect(withoutFlags(operator, reviewReplacedFlags('claude', { model: 'sonnet', effort: 'high' }))).toEqual(['--verbose']);
    const codexOperator = ['-m', 'o3', '-a', 'on-request', '--yolo', '--add-dir', '/srv', '-c', 'model_reasoning_effort=high'];
    expect(withoutFlags(codexOperator, reviewReplacedFlags('codex', { effort: 'low' }))).toEqual(['-m', 'o3', '-c', 'model_reasoning_effort=high']);
    expect(withoutFlags(codexOperator, reviewReplacedFlags('codex', { model: 'gpt-5' }))).toEqual(['-c', 'model_reasoning_effort=high']);
  });

  it('lists the MCP servers Codex would load in the Worktree and disables each by name', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-codex-mcp-'));
    tempDirs.push(root);
    const binary = join(root, 'codex');
    // a fake Codex reporting its cwd and CODEX_HOME through the second listed server name
    await writeFile(binary, `#!/bin/sh\n[ "$1 $2 $3" = "mcp list --json" ] || exit 2\nprintf '[{"name":"docs","enabled":true},{"name":"%s","enabled":false}]' "$(basename "$PWD")-$CODEX_HOME"\n`);
    await chmod(binary, 0o700);
    await expect(mcpDisableArgs(codexMcp, binary, root, { CODEX_HOME: 'alt' })).resolves.toEqual(['-c', 'mcp_servers.docs.enabled=false', '-c', `mcp_servers.${root.split('/').at(-1)}-alt.enabled=false`]);
    await expect(mcpDisableArgs(codexMcp, join(root, 'missing'), root, {})).resolves.toBeUndefined();
    expect(codexMcp.servers('[{"name":"docs","enabled":true},{"name":"git_hub-2"}]')).toEqual(['docs', 'git_hub-2']);
    expect(codexMcp.servers('{"name":"docs"}')).toBeUndefined();
    expect(codexMcp.disable(['docs', 'git_hub-2'])).toEqual(['-c', 'mcp_servers.docs.enabled=false', '-c', 'mcp_servers.git_hub-2.enabled=false']);
    expect(codexMcp.disable([])).toEqual([]);
    // a name a dotted override cannot address refuses the run rather than leaving it enabled
    expect(codexMcp.disable(['docs', 'a.b'])).toBeUndefined();
  });

  it('opens a marked, labelled window in the Workspace session, keeping the Claude hooks settings and idle shell untouched', async () => {
    const filesDir = await mkdtemp(join(tmpdir(), 'rac-launch-files-'));
    tempDirs.push(filesDir);
    process.env.RAC_ADAPTER_FILES_DIR = filesDir;
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-window') ? '%9\n' : '', stderr: '' }));
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(), enter: vi.fn() };
    const config = { adapters: { claude: { transport: 'tmux', program: '/usr/local/bin/claude', args: ['--model', 'opus', '--verbose'], env: {}, launchable: true, allowedModels: [{ model: 'sonnet' }] } }, projects: [] };
    const store = { launchProfiles: async () => ({}), rememberLaunchProfile: vi.fn(async () => {}) };
    const service = new LaunchService(config as never, { find: async () => [socket] }, panes as never, undefined, store as never, () => [worktree], undefined, undefined, filesDir);

    await expect(service.launchReviewRun(worktree.id, 'claude', { runId, label: '🔍 Review · Correctness', extraArgs: reviewRunArgs('claude', { model: 'sonnet', readDirectory: '/tmp/runs' }), replacedFlags: reviewReplacedFlags('claude', { model: 'sonnet' }) })).resolves.toBe(true);

    const window = run.mock.calls.map(call => call[1] as string[]).find(args => args.includes('new-window'));
    expect(window?.slice(0, 6)).toEqual(['-S', '/host-tmux/default', 'new-window', '-d', '-t', '$1']);
    const descriptor = JSON.parse(await readFile(window!.at(-1)!, 'utf8')) as { args: string[] };
    // the Adapter's hooks settings stay; the operator's --model gives way to the run's
    expect(descriptor.args.join(' ')).toContain(`/usr/local/bin/claude --settings ${join(filesDir, 'claude', 'hooks.json')} --verbose --tools Read,Grep,Glob,Skill --strict-mcp-config --setting-sources user --add-dir /tmp/runs --model sonnet`);
    expect(descriptor.args.join(' ')).not.toContain('opus');
    expect(panes.pastePrompt).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%9', '@rac_review_run', runId]);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%9', '@rac_display_label', '🔍 Review · Correctness']);
    // a Review run never becomes the Worktree's remembered kind
    expect(store.rememberLaunchProfile).not.toHaveBeenCalled();
  });

  it('starts a free-named Workspace session when the Worktree has none, never displacing one', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%7\n' : args.includes('list-sessions') ? 'cora\n' : '', stderr: '' }));
    const worktree = cora();
    const service = new LaunchService(codex, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);

    await expect(service.launchReviewRun(worktree.id, 'codex', { runId, label: '🗺 Tour · main', extraArgs: reviewRunArgs('codex', {}), replacedFlags: reviewReplacedFlags('codex', {}) })).resolves.toBe(true);

    const session = run.mock.calls.map(call => call[1] as string[]).find(args => args.includes('new-session'));
    expect(session).toEqual(expect.arrayContaining(['-s', 'cora-2']));
    expect(session?.join(' ')).toContain(`${codexProgram} --sandbox read-only --ask-for-approval never`);
    expect(run.mock.calls.some(call => (call[1] as string[]).includes('kill-session'))).toBe(false);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-t', '%7', '@rac_place', worktree.id]);
    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'set-option', '-p', '-t', '%7', '@rac_review_run', runId]);
  });

  it('resumes a Review run\'s conversation through the Adapter\'s own resume launch, refusing an id it does not accept', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%7\n' : '', stderr: '' }));
    const worktree = cora();
    const service = new LaunchService(codex, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);
    const thread = '019a0000-1111-7222-8333-444455556666';

    await expect(service.launchReviewRun(worktree.id, 'codex', { runId, label: '💬 Ask · Correctness', extraArgs: reviewRunArgs('codex', {}), replacedFlags: reviewReplacedFlags('codex', {}), conversationId: thread })).resolves.toBe(true);
    const session = run.mock.calls.map(call => call[1] as string[]).find(args => args.includes('new-session'));
    expect(session?.join(' ')).toContain(`${codexProgram} resume ${thread} --sandbox read-only --ask-for-approval never`);

    run.mockClear();
    await expect(service.launchReviewRun(worktree.id, 'codex', { runId, label: '💬 Ask · Correctness', extraArgs: [], replacedFlags: reviewReplacedFlags('codex', {}), conversationId: '--last' })).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('kills a Review run pane it could not mark rather than leave it running unmarked', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: args.includes('@rac_review_run') ? 1 : 0, stdout: args.includes('new-window') ? '%9\n' : '', stderr: '' }));
    const worktree = cora();
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, socket }], pastePrompt: vi.fn(), enter: vi.fn() };
    const service = new LaunchService(codex, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree]);

    await expect(service.launchReviewRun(worktree.id, 'codex', { runId, label: '🗺 Tour · main', extraArgs: reviewRunArgs('codex', {}), replacedFlags: reviewReplacedFlags('codex', {}) })).resolves.toBe(false);

    expect(run).toHaveBeenCalledWith('/usr/bin/tmux', ['-S', '/host-tmux/default', 'kill-pane', '-t', '%9']);
  });

  it('refuses an unlaunchable kind and a malformed run id', async () => {
    const worktree = cora();
    const service = new LaunchService(codex, { find: async () => [] }, undefined, undefined, undefined, () => [worktree]);
    const launch = { runId, label: 'x', extraArgs: [], replacedFlags: reviewReplacedFlags('codex', {}) };
    await expect(service.launchReviewRun(worktree.id, 'claude', launch)).resolves.toBe(false);
    await expect(service.launchReviewRun(worktree.id, 'codex', { ...launch, runId: 'bad id' })).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('opens beside a Review run pane whose Agent exited back to the shell', async () => {
    run.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const worktree = cora();
    const root = await mkdtemp(join(tmpdir(), 'rac-launch-root-'));
    tempDirs.push(root);
    const panes = { listPanes: async () => [{ paneId: '%4', sessionId: '$1', pid: 123, path: worktree.hostPath!, command: 'zsh', title: '', placeMark: worktree.id, reviewRun: runId, socket }], pastePrompt: vi.fn(async () => true), enter: vi.fn(async () => true) };
    const service = new LaunchService(codex, { find: async () => [socket] }, panes as never, undefined, undefined, () => [worktree], undefined, undefined, root);
    await service.launch(worktree.id);
    expect(panes.pastePrompt).not.toHaveBeenCalled();
  });
});

describe('Review run Agent matching', () => {
  it('keeps a Review run Agent out of the Place waiters and finds it by its run id', () => {
    const agent = { worktreeId: 'cora', placeId: 'cora', reviewRun: 'run_abcdefgh1234' } as never;
    expect(inWorktree('cora')(agent)).toBe(false);
    expect(atPlace('cora')(agent)).toBe(false);
    expect(reviewRunAgent('run_abcdefgh1234')(agent)).toBe(true);
    expect(inWorktree('cora')({ worktreeId: 'cora' } as never)).toBe(true);
  });
});

describe('the console\'s private directory', () => {
  const holder = { program: '/bin/true', args: [], env: {} };

  // concurrent metadata probes must not compete for a workspace session
  it('isolates diagnostic holders in unique unmarked sessions', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'rac-diag-'));
    tempDirs.push(parent);
    const place = worktreePlace(cora({ hostPath: undefined }));
    const service = new LaunchService(tmuxAgent, { find: async () => [] }, undefined, undefined, undefined, () => [cora()], undefined, undefined, parent);
    const diagnostic = { ...holder, diagnostic: true as const };
    await Promise.all([
      service.openHolderWindow(place, 'compatibility-one', diagnostic),
      service.openHolderWindow(place, 'compatibility-two', diagnostic)
    ]);
    const launches = run.mock.calls.map(([, args]) => args as string[]).filter(args => args.includes('new-session'));
    const names = launches.map(args => args[args.indexOf('-s') + 1]);
    expect(names.sort()).toEqual(['rac-native-compatibility-one', 'rac-native-compatibility-two']);
    expect(run.mock.calls.map(([, args]) => args as string[]).some(args => args.includes('@rac_place'))).toBe(false);
  });

  it('is made owner-only, and refused when it is open to others, as one another user made first would be', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'rac-private-'));
    tempDirs.push(parent);
    const fresh = join(parent, 'fresh');
    await new LaunchService(tmuxAgent, undefined, undefined, undefined, undefined, () => [cora()], undefined, undefined, fresh).openHolderWindow(worktreePlace(cora()), 'agent-1', holder);
    expect((await stat(fresh)).mode & 0o777).toBe(0o700);
    expect((await stat(join(fresh, 'holders'))).mode & 0o777).toBe(0o700);

    const open = join(parent, 'open');
    await mkdir(open, { mode: 0o700 });
    await chmod(open, 0o777);
    await expect(new LaunchService(tmuxAgent, undefined, undefined, undefined, undefined, () => [cora()], undefined, undefined, open).openHolderWindow(worktreePlace(cora()), 'agent-1', holder)).rejects.toThrow(/not private/);
    expect(existsSync(join(open, 'holders'))).toBe(false);
  });

  it('opens a bridged holder through the host runtime and keeps its socket in shared private state', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'rac-private-'));
    tempDirs.push(parent);
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = parent;
    process.env.RAC_ADAPTER_FILES_DIR = join(parent, '.data', 'adapters');
    process.env.RAC_HOST_INTERACTIVE_SHELL = '/usr/bin/zsh';
    process.env.RAC_HOST_PATH = '/host/bin:/usr/bin';
    hostPiRuntime.mockReturnValue({ node: '/host/bin/node', cli: '/host/pi.js', extension: '/host/extension.js', holder: '/host/holder.js', command: '/host/command.js', fingerprint: 'a'.repeat(64) });
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%9' : '', stderr: '' }));
    const worktree = cora({ path: '/host/cora', identity: '/host/cora', hostPath: undefined });
    const service = new LaunchService({ ...codex, launchHome: '/home/ubuntu' } as never, undefined, undefined, undefined, undefined, () => [worktree]);

    const opened = await service.openHolderWindow(worktreePlace(worktree), 'agent-1', { program: '/host/bin/node', args: ['/host/pi.js'], env: { HOME: '/home/ubuntu', RAC_LAUNCH_NONCE: 'n1' }, setup: 'prepare-native-profile' });

    expect(opened).toMatchObject({
      agentId: 'agent-1',
      host: true,
      pane: '%9',
      socket: join(parent, '.data/structured/holders/agent-1.sock'),
      tmuxSocket: '/host-tmux/default'
    });
    expect((await stat(join(parent, '.data/structured'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(parent, '.data/structured/holders'))).mode & 0o777).toBe(0o700);
    const created = run.mock.calls.find(call => (call[1] as string[]).includes('new-session'))?.[1] as string[];
    expect(created.slice(0, 8)).toEqual(['-S', '/host-tmux/default', 'new-session', '-d', '-s', expect.any(String), '-c', '/host/cora']);
    const respawned = run.mock.calls.find(call => (call[1] as string[]).includes('respawn-pane'))?.[1] as string[];
    expect(respawned).toEqual(expect.arrayContaining(['-S', '/host-tmux/default', 'respawn-pane', '-k', '-t', '%9', '-c', '/host/cora', '--']));
    expect(respawned.join(' ')).toContain('/host/bin/node /host/holder.js');
    expect(respawned.join(' ')).toContain('/host/bin/node /host/pi.js');
    expect(respawned.at(-1)).toContain('eval prepare-native-profile &&');
    expect(respawned.at(-1)).toContain('export PATH=');
    expect(respawned.at(-1)).toContain("export HOME='/home/ubuntu'");
  });

  it('opens bridged Claude through the generic verified holder without Pi policy generation', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'rac-private-claude-'));
    tempDirs.push(parent);
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = parent;
    process.env.RAC_ADAPTER_FILES_DIR = join(parent, '.data', 'adapters');
    process.env.RAC_HOST_INTERACTIVE_SHELL = '/usr/bin/zsh';
    hostHolderRuntime.mockReturnValue({ node: '/host/bin/node', holder: '/host/holder.js', modules: '/host/modules', fingerprint: 'a'.repeat(64) });
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%10' : '', stderr: '' }));
    const worktree = cora({ path: '/host/cora', identity: '/host/cora', hostPath: undefined });
    const service = new LaunchService({ ...codex, launchHome: '/home/ubuntu' } as never, undefined, undefined, undefined, undefined, () => [worktree]);

    const opened = await service.openHolderWindow(worktreePlace(worktree), 'claude-1', { kind: 'claude', program: '/host/bin/claude', args: ['-p'], env: { HOME: '/home/ubuntu' } });

    expect(opened).toMatchObject({ agentId: 'claude-1', host: true, pane: '%10' });
    expect(hostHolderRuntime).toHaveBeenCalledOnce();
    expect(verifyHostNode).toHaveBeenCalledWith('/host/bin/node');
    expect(hostPiRuntime).not.toHaveBeenCalled();
    expect(verifyHostPiNode).not.toHaveBeenCalled();
    const respawned = run.mock.calls.find(call => (call[1] as string[]).includes('respawn-pane'))?.[1] as string[];
    expect(respawned.join(' ')).toContain('/host/bin/node /host/holder.js');
    expect(respawned.join(' ')).toContain('/host/bin/claude -p');
  });

  // long diagnostic labels must not exhaust the unix socket path budget
  it('uses a short unique stock metadata socket while retaining the exact diagnostic pane id', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'rac-stock-metadata-'));
    tempDirs.push(parent);
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = parent;
    process.env.RAC_ADAPTER_FILES_DIR = join(parent, '.data', 'adapters');
    process.env.RAC_HOST_INTERACTIVE_SHELL = '/usr/bin/zsh';
    hostHolderRuntime.mockReturnValue({ node: '/host/bin/node', holder: '/host/holder.js', modules: '/host/modules', fingerprint: 'a'.repeat(64) });
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('new-session') ? '%11' : '', stderr: '' }));
    const worktree = cora({ path: '/host/cora', identity: '/host/cora', hostPath: undefined });
    const service = new LaunchService({ ...codex, launchHome: '/home/ubuntu' } as never, undefined, undefined, undefined, undefined, () => [worktree]);
    const agentId = 'stock-compatibility-b2ceb27c-2ca3-4853-ab79-6cd3b6d9c425';
    expect(Buffer.byteLength(join(parent, '.data/structured/holders', `${agentId}.sock`))).toBeGreaterThan(107);
    const opened = await service.openHolderWindow(worktreePlace(worktree), agentId, { kind: 'omx', program: '/usr/bin/env', args: ['/host/bin/omx', '--direct', 'app-server', '--listen', 'stdio://'], env: { HOME: '/home/ubuntu' }, diagnostic: true, stockOmxHolder: { stateRoot: join(parent, 'state') } });
    expect(opened).toMatchObject({ agentId, host: true, pane: '%11', socket: expect.stringMatching(/\/s-[a-f0-9]{32}\.sock$/u) });
    expect(Buffer.byteLength(opened!.socket)).toBeLessThanOrEqual(107);
    expect(run.mock.calls.some(([, args]) => Array.isArray(args) && args.includes(agentId))).toBe(true);
  });

  it('reserves and opens one contained stock holder with its exact durable endpoint', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'rac-stock-contained-'));
    tempDirs.push(parent);
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = parent;
    process.env.RAC_ADAPTER_FILES_DIR = join(parent, '.data', 'adapters');
    process.env.RAC_HOST_INTERACTIVE_SHELL = '/usr/bin/zsh';
    process.env.RAC_HOST_PATH = '/reviewed/stock/bin:/usr/bin:/bin';
    hostHolderRuntime.mockReturnValue({ node: '/host/bin/node', holder: '/host/holder.js', modules: '/host/modules', fingerprint: 'a'.repeat(64) });
    let attempt: Awaited<ReturnType<LaunchService['reserveStockOmxAttempt']>>;
    run.mockImplementation(async (_binary: string, args: string[]) => ({
      code: 0,
      stdout: args.includes('new-session') ? '%12'
        : args.includes('display-message') ? `%12 holder contained-agent ${attempt?.gateGeneration ?? ''} 0 0\n` : '',
      stderr: '',
    }));
    const worktree = cora({ path: '/host/cora', identity: '/host/cora', hostPath: undefined });
    const place = worktreePlace(worktree);
    const service = new LaunchService({ ...codex, launchHome: '/home/ubuntu' } as never, undefined, undefined, undefined, undefined, () => [worktree]);
    const omxRoot = join(parent, 'profile');
    const stateRoot = join(omxRoot, '.omx', 'state');
    attempt = await service.reserveStockOmxAttempt(place, 'contained-agent', stateRoot);
    expect(attempt).toMatchObject({
      agentId: 'contained-agent',
      baseDirectory: join(parent, '.data', 'structured', 'stock-omx-launch-attempts'),
      endpoint: { stateRoot, socket: expect.stringMatching(/\/holders\/c-[0-9a-f-]{36}\.sock$/u) },
    });
    // preclaim recovery reuses only the same never-issued attempt for this exact agent/root
    expect(await service.reserveStockOmxAttempt(place, 'contained-agent', stateRoot)).toEqual(attempt);
    await expect(service.openHolderWindow(place, 'contained-agent', {
      kind: 'omx', program: '/usr/bin/env', args: ['/usr/bin/omx'], env: { HOME: '/home/ubuntu' },
      stockOmxHolder: { stateRoot },
    })).resolves.toBeUndefined();
    expect(hostHolderRuntime).not.toHaveBeenCalled();
    const spec = {
      program: '/usr/bin/env',
      args: ['/usr/bin/omx', '--direct', 'app-server', '--listen', 'stdio://'],
      env: { HOME: '/home/ubuntu', CODEX_HOME: join(parent, 'codex-home') },
      stockOmx: {
        omxRoot, stateRoot, wrapperProgram: '/usr/bin/omx', codexProgram: '/usr/bin/codex',
        bootstrapStopper: {
          eventName: 'sessionStart' as const, source: 'sessionFlags' as const, sessionFlagGroupOrder: 0,
          matcher: 'startup|resume|clear' as const, command: '/usr/bin/false', async: false as const,
          onFailure: 'block' as const, timeoutSec: 10 as const,
        },
      },
    };
    await expect(service.openHolderWindow(place, 'contained-agent', {
      kind: 'omx', ...spec, stockOmxHolder: { stateRoot, attempt: attempt! },
    })).resolves.toBeUndefined();
    expect(hostHolderRuntime).not.toHaveBeenCalled();
    const opened = await service.openHolderWindow(place, 'contained-agent', {
      kind: 'omx', ...spec, stockOmxHolder: { stateRoot, attempt: attempt!, spec },
    });
    expect(opened).toMatchObject({
      agentId: 'contained-agent', host: true, pane: '%12',
      stockOmxHolder: attempt!.endpoint, stockOmxAttempt: attempt,
    });
    expect(hostHolderRuntime).toHaveBeenCalledWith(process.env, undefined, [
      'transports/stock-omx-containment.js',
      'transports/stock-omx-launch-attempt.js',
      'transports/stock-omx-holder-control.js',
    ]);
    const respawned = run.mock.calls.find(call => (call[1] as string[]).includes('respawn-pane'))?.[1] as string[];
    expect(respawned.at(-1)).toContain('--stock-omx-contained-holder');
    expect(respawned.at(-1)).toContain(join(attempt!.attemptDirectory, 'holder-launch.json'));
    expect(respawned.at(-1)).not.toContain('/usr/bin/omx --direct');
    const descriptorPath = join(attempt!.attemptDirectory, 'holder-launch.json');
    expect((await stat(descriptorPath)).mode & 0o777).toBe(0o600);
    const descriptor = JSON.parse(await readFile(descriptorPath, 'utf8')) as { spec: { env: Record<string, string> } };
    expect(descriptor.spec.env).toMatchObject({
      PATH: '/reviewed/stock/bin:/usr/bin:/bin', HOME: '/home/ubuntu', CODEX_HOME: join(parent, 'codex-home'),
    });
    const route = JSON.parse(await readFile(join(attempt!.attemptDirectory, 'holder-route.json'), 'utf8')) as Record<string, unknown>;
    expect(route).toMatchObject({
      attemptId: attempt!.attemptId, claimId: attempt!.claimId, agentId: 'contained-agent',
      dataSocket: opened!.socket, controlSocket: attempt!.endpoint.socket, pane: '%12',
      generationTag: attempt!.gateGeneration,
    });
    const tagCall = run.mock.calls.find(([, args]) => Array.isArray(args) && args.includes('@rac_stock_omx_attempt_generation'));
    const respawnCall = run.mock.calls.find(([, args]) => Array.isArray(args) && args.includes('respawn-pane'));
    expect(tagCall).toBeDefined();
    expect(respawnCall).toBeDefined();
    expect(run.mock.invocationCallOrder[run.mock.calls.indexOf(tagCall!)]).toBeLessThan(run.mock.invocationCallOrder[run.mock.calls.indexOf(respawnCall!)]!);
    await service.closeHolder(opened!);
    expect(run.mock.calls.some(([, args]) => Array.isArray(args) && args.includes('kill-pane') && args.includes('%12'))).toBe(true);
    expect(run.mock.calls.some(([, args]) => Array.isArray(args) && args.includes('kill-window') && args.includes('%12'))).toBe(false);

    // a successful fallback to another pane cannot authorize its cleanup
    run.mockClear();
    run.mockImplementation(async (_program, args) => ({ code: 0, stdout: args.includes('display-message') ? `%99 holder contained-agent ${attempt!.gateGeneration} 0 0\n` : '', stderr: '' }));
    await expect(service.closeHolder(opened!)).resolves.toBeUndefined();
    expect(run.mock.calls.some(([, args]) => args.includes('list-panes') && args.includes('-f'))).toBe(true);
    expect(run.mock.calls.some(([, args]) => args.includes('kill-pane'))).toBe(false);

    // an existing exact pane with unverified metadata must still fail closed
    run.mockClear();
    run.mockImplementation(async (_program, args) => ({ code: 0, stdout: args.includes('display-message') ? `%99 holder contained-agent ${attempt!.gateGeneration} 0 0\n` : args.includes('list-panes') ? '%12\n' : '', stderr: '' }));
    await expect(service.closeHolder(opened!)).rejects.toThrow('could not be verified');
    expect(run.mock.calls.some(([, args]) => args.includes('kill-pane'))).toBe(false);
  });

  // resolve blank holder homes from proven runtime authority without using Docker's account
  it.each([
    { label: 'missing HOME from launchHome', launchEnv: {}, launchHome: '/runtime/account', expectedLaunch: '/runtime/account', expectedGeneration: '/runtime/account' },
    { label: 'blank HOME from launchHome', launchEnv: { HOME: '  ' }, launchHome: '/runtime/account', expectedLaunch: '/runtime/account', expectedGeneration: '/runtime/account' },
    { label: 'unavailable runtime HOME from host tmux', launchEnv: {}, launchHome: null, expectedLaunch: '/tmux/account', expectedGeneration: '/tmux/account' },
    { label: 'explicit overrides', launchEnv: { HOME: '/launch/explicit' }, launchHome: '/runtime/account', piHome: '/config/explicit', expectedLaunch: '/launch/explicit', expectedGeneration: '/config/explicit' }
  ])('keeps bridged holder HOME secure for $label', async ({ launchEnv, launchHome, piHome, expectedLaunch, expectedGeneration }) => {
    const parent = await mkdtemp(join(tmpdir(), 'rac-holder-home-'));
    tempDirs.push(parent);
    process.env.HOME = '/container/root';
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = parent;
    process.env.RAC_ADAPTER_FILES_DIR = join(parent, '.data', 'adapters');
    process.env.RAC_HOST_INTERACTIVE_SHELL = '/usr/bin/zsh';
    hostPiRuntime.mockReturnValue({ node: '/host/bin/node', cli: '/host/pi.js', extension: '/host/extension.js', holder: '/host/holder.js', command: '/host/command.js', fingerprint: 'a'.repeat(64) });
    run.mockImplementation(async (_binary: string, args: string[]) => {
      // expose only the fixed host account and synthetic pane id
      if (args.includes('show-environment')) return { code: 0, stdout: 'HOME=/tmux/account\n', stderr: '' };
      return { code: 0, stdout: args.includes('new-session') ? '%9' : '', stderr: '' };
    });
    const worktree = cora({ path: '/host/cora', identity: '/host/cora', hostPath: undefined });
    const pi = piHome === undefined ? undefined : { program: '/host/bin/node', args: [], env: { HOME: piHome }, launchable: true };
    const config = {
      ...codex,
      ...(launchHome === undefined ? {} : { launchHome }),
      adapters: { ...codex.adapters, ...(pi === undefined ? {} : { pi }) }
    };
    const service = new LaunchService(config as never, undefined, undefined, undefined, undefined, () => [worktree]);

    await expect(service.openHolderWindow(worktreePlace(worktree), 'agent-home', { program: '/host/bin/node', args: ['/host/pi.js'], env: launchEnv })).resolves.toMatchObject({ agentId: 'agent-home', host: true });

    const respawned = run.mock.calls.find(call => (call[1] as string[]).includes('respawn-pane'))?.[1] as string[];
    expect(respawned.at(-1)).toContain(`export HOME='${expectedLaunch}'`);
    expect(respawned.at(-1)).not.toContain('/container/root');
    expect(verifyHostPiNode.mock.calls.at(-1)?.[1]).toMatchObject({ HOME: expectedGeneration });
    const homeQueries = run.mock.calls.filter(call => (call[1] as string[]).includes('show-environment'));
    // query tmux only when configuration supplies no runtime account
    if (launchHome === undefined || launchHome === null) expect(homeQueries).toEqual(Array.from({ length: 2 }, () => ['/usr/bin/tmux', ['-S', '/host-tmux/default', 'show-environment', '-g', 'HOME'], undefined, 1_500]));
    else expect(homeQueries).toEqual([]);
  });

  it('refuses a bridged holder whose console and host paths differ', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const worktree = cora({ hostPath: '/host/cora' });
    const opened = await new LaunchService(tmuxAgent, undefined, undefined, undefined, undefined, () => [worktree]).openHolderWindow(worktreePlace(worktree), 'agent-2', holder);
    expect(opened).toBeUndefined();
    expect(hostPiRuntime).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('uses the exact configured host socket for an old holder record missing bridge metadata', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('display-message') ? 'holder agent-old 0 ' : '', stderr: '' }));
    const service = new LaunchService(tmuxAgent);

    await service.closeHolder({ agentId: 'agent-old', socket: '/shared/agent-old.sock', pane: '%8' });

    expect(run.mock.calls.map(call => call[1])).toEqual([
      expect.arrayContaining(['-S', '/host-tmux/default', 'display-message', '-p', '-t', '%8']),
      ['-S', '/host-tmux/default', 'kill-window', '-t', '%8']
    ]);
  });

  // consume one unforgeable close receipt before running an operator-configured host teardown
  it('runs host teardown only after this instance verified and closed the exact holder', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: 0, stdout: args.includes('display-message') ? 'holder agent-1 0 ' : '', stderr: '' }));
    const service = new LaunchService({ adapters: { claude: { transport: 'tmux', program: codexProgram, args: [], env: {}, launchable: true, teardown: 'remove-state #(literal)' } }, projects: [] } as never);
    const exact = { agentId: 'agent-1', socket: '/shared/agent-1.sock', pane: '%8', host: true as const, tmuxSocket: '/host-tmux/default' };

    await expect(service.runHolderTeardown(exact, 'claude', '/host/cora')).resolves.toBe(false);
    await service.closeHolder(exact);
    await expect(service.runHolderTeardown({ ...exact }, 'claude', '/host/cora')).resolves.toBe(false);
    await expect(service.runHolderTeardown(exact, 'claude', '/host/cora')).resolves.toBe(true);
    await expect(service.runHolderTeardown(exact, 'claude', '/host/cora')).resolves.toBe(false);

    expect(run.mock.calls.map(call => call[1])).toEqual([
      expect.arrayContaining(['-S', '/host-tmux/default', 'display-message', '-p', '-t', '%8']),
      ['-S', '/host-tmux/default', 'kill-window', '-t', '%8'],
      ['-S', '/host-tmux/default', 'run-shell', "cd -- '/host/cora' && eval 'remove-state ##(literal)'"]
    ]);
  });
});

describe('bridged structured sandbox boundaries', () => {
  it('rerenders only Claude hooks when observer configuration changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-observer-render-'));
    tempDirs.push(root);
    process.env.RAC_ADAPTER_FILES_DIR = join(root, 'adapters');
    process.env.RAC_HOST_REPOSITORY = root;
    observerConfiguration.mockReturnValue({ observerDir: join(root, 'observer'), policyNonce: 'policy-1' });
    const service = new LaunchService(tmuxAgent);
    const claude = (await service.adapterFiles('claude'))!['hooks.json']!;
    const pi = (await service.adapterFiles('pi'))!['sandbox.json']!;
    const firstClaude = await stat(claude);
    const firstPi = await stat(pi);
    const piBytes = await readFile(pi);
    expect(await readFile(claude, 'utf8')).toContain('RAC_REPLY_POLICY_NONCE');

    observerConfiguration.mockReturnValue({ observerDir: join(root, 'observer'), policyNonce: 'policy-1' });
    expect(await service.adapterFiles('claude')).toEqual({ 'hooks.json': claude });
    expect((await stat(claude)).ino).toBe(firstClaude.ino);

    observerConfiguration.mockReturnValue(undefined);
    expect(await service.adapterFiles('claude')).toEqual({ 'hooks.json': claude });
    const ordinary = await readFile(claude, 'utf8');
    expect(ordinary).toContain('rac-attention finished');
    expect(ordinary).not.toContain('RAC_REPLY_POLICY_NONCE');
    expect(ordinary).not.toContain('"statusLine"');
    expect((await stat(claude)).ino).not.toBe(firstClaude.ino);
    expect((await stat(pi)).ino).toBe(firstPi.ino);
    expect(await readFile(pi)).toEqual(piBytes);
  });

  it('coalesces observer changes during rendering and never returns a failed stale file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-observer-race-'));
    tempDirs.push(root);
    process.env.RAC_ADAPTER_FILES_DIR = join(root, 'adapters');
    process.env.RAC_HOST_REPOSITORY = root;
    let observer: { observerDir: string; policyNonce: string } | undefined = { observerDir: join(root, 'observer-a'), policyNonce: 'policy-a' };
    observerConfiguration.mockImplementation(() => observer);
    const service = new LaunchService(tmuxAgent);

    const first = service.adapterFiles('claude');
    observer = { observerDir: join(root, 'observer-b'), policyNonce: 'policy-b' };
    const second = service.adapterFiles('claude');
    const [left, right] = await Promise.all([first, second]);
    expect(left).toEqual(right);
    const hooks = left!['hooks.json']!;
    const current = await readFile(hooks, 'utf8');
    expect(current).toContain('policy-b');
    expect(current).not.toContain('policy-a');

    observer = undefined;
    await rm(hooks);
    await mkdir(hooks);
    expect(await service.adapterFiles('claude')).toBeUndefined();
    await rm(hooks, { recursive: true });
    expect(await service.adapterFiles('claude')).toEqual({ 'hooks.json': hooks });
    expect(await readFile(hooks, 'utf8')).not.toContain('RAC_REPLY_POLICY_NONCE');
  });

  // a transport error is not evidence that a stale process disappeared
  it.each(['reject', 'nonzero'])('refuses Agent and Watch rotation after an unproven holder lookup: %s', async failure => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => {
      // preserve the old pane after either kind of failed identity query
      if (args.includes('list-panes')) return { code: 0, stdout: '%8\n', stderr: '' };
      // model transport rejection without inventing a missing pane
      if (failure === 'reject') throw new Error('tmux transport unavailable');
      return { code: 1, stdout: '', stderr: 'tmux unavailable' };
    });
    const service = new LaunchService(tmuxAgent);
    const holder = { agentId: 'agent-old', socket: '/shared/old.sock', pane: '%8', host: true as const, tmuxSocket: '/host-tmux/default' };

    await expect(service.closeHolder(holder)).rejects.toThrow(/could not be verified/u);
    await expect(commandWindows(service, {}, async () => undefined).status(holder)).rejects.toThrow(/could not be verified/u);
    expect(run.mock.calls.every(call => !(call[1] as string[]).includes('kill-window'))).toBe(true);
  });

  // a successful enumeration can prove an already removed pane is absent
  it('accepts a missing holder only after the host positively proves its absence', async () => {
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: args.includes('list-panes') ? 0 : 1, stdout: '%9\n', stderr: '' }));

    await expect(new LaunchService(tmuxAgent).closeHolder({ agentId: 'agent-old', socket: '/shared/old.sock', pane: '%8' })).resolves.toBeUndefined();
  });

  // refuse unsafe storage before the renderer can follow any pre-seeded link
  it.each(['directory', 'file'])('refuses a pre-seeded policy %s link before touching its target', async layout => {
    const root = await mkdtemp(join(tmpdir(), 'rac-policy-preseed-'));
    tempDirs.push(root);
    const base = join(root, '.data/adapters');
    const target = join(root, 'victim');
    await mkdir(target);
    await mkdir(base, { recursive: true });
    const marker = join(target, 'sandbox.json');
    await writeFile(marker, 'unchanged');
    // exercise both a redirecting kind directory and a redirecting final file
    if (layout === 'directory') await symlink(target, join(base, 'pi'));
    else { await mkdir(join(base, 'pi')); await symlink(marker, join(base, 'pi/sandbox.json')); }
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = root;
    process.env.RAC_ADAPTER_FILES_DIR = base;
    hostPiRuntime.mockReturnValue({ node: '/host/node', fingerprint: 'a'.repeat(64) });
    const service = new LaunchService(tmuxAgent);
    const place = { id: 'home', kind: 'directory' as const, projectId: 'home', label: 'Home', home: root };

    await expect(service.adapterFiles('pi')).rejects.toThrow(/policy.*private/u);
    await expect(service.openHolderWindow(place, 'preseed', { program: '/host/node', args: [], env: { HOME: '/host/home' } })).rejects.toThrow(/policy.*private/u);
    await expect(commandWindows(service, {}, kind => service.adapterFiles(kind)).open(place, 'watch', 'echo safe', 'pi')).rejects.toThrow(/policy.*private/u);
    expect(await readFile(marker, 'utf8')).toBe('unchanged');
  });

  // bridge policies stay under the already protected console state tree
  it('refuses a writable custom policy root before creating it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-policy-location-'));
    tempDirs.push(root);
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = root;
    process.env.RAC_ADAPTER_FILES_DIR = join(root, 'place/policies');

    await expect(new LaunchService(tmuxAgent).adapterFiles('pi')).rejects.toThrow(/policy.*console/u);
    expect(existsSync(process.env.RAC_ADAPTER_FILES_DIR)).toBe(false);
  });

  // hard-linked policy aliases must not acquire a trusted generation
  it('rejects a hard-linked rendered policy instead of blessing its contents', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-policy-links-'));
    tempDirs.push(root);
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = root;
    process.env.RAC_ADAPTER_FILES_DIR = join(root, '.data/rendered');
    hostPiRuntime.mockReturnValue({ node: '/host/node', fingerprint: 'a'.repeat(64) });
    const service = new LaunchService(tmuxAgent);
    const policy = (await service.adapterFiles('pi'))!['sandbox.json']!;
    await link(policy, join(root, 'policy-alias'));

    await expect(service.holderGeneration('pi')).rejects.toThrow(/policy.*private/u);
  });

  // failed stops must prevent a new generation from assuming the old process is gone
  it('reports failure when the exact tagged holder cannot be closed', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    run.mockImplementation(async (_binary: string, args: string[]) => ({ code: args.includes('kill-window') ? 1 : 0, stdout: 'holder agent-old 0 ', stderr: '' }));

    await expect(new LaunchService(tmuxAgent).closeHolder({ agentId: 'agent-old', socket: '/shared/old.sock', pane: '%8', host: true, tmuxSocket: '/host-tmux/default' })).rejects.toThrow(/could not be closed/u);
  });

  // generation changes invalidate a previously loaded policy or trusted runtime
  it('fingerprints the effective policy and verifies Node before authorizing host holders', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-host-generation-'));
    tempDirs.push(root);
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = root;
    process.env.RAC_ADAPTER_FILES_DIR = join(root, '.data/rendered');
    const runtime = { node: '/host/node', fingerprint: 'a'.repeat(64) };
    hostPiRuntime.mockReturnValue(runtime);
    const service = new LaunchService({ ...codex, launchHome: '/host/home' } as never);
    const generation = await service.holderGeneration('pi');

    expect(generation).toMatch(/^[a-f0-9]{64}$/u);
    expect(await service.holderGeneration('pi')).toBe(generation);
    const policy = (await service.adapterFiles('pi'))!['sandbox.json']!;
    runtime.fingerprint = 'c'.repeat(64);
    expect(await service.holderGeneration('pi')).not.toBe(generation);
    verifyHostPiNode.mockRejectedValueOnce(new Error('unsafe runtime'));
    await expect(service.holderGeneration('pi')).rejects.toThrow('unsafe runtime');
    await writeFile(policy, `${await readFile(policy, 'utf8')}\n`);
    await expect(service.holderGeneration('pi')).rejects.toThrow(/policy.*match/u);
    expect(run).not.toHaveBeenCalled();
  });

  // a writable Place must not replace code a later host holder executes
  it('protects the host Node executable and its directory inside a writable Place', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-host-node-policy-'));
    tempDirs.push(root);
    const place = join(root, 'place');
    const bin = join(place, 'runtime/bin');
    const node = join(bin, 'node');
    await mkdir(bin, { recursive: true });
    await writeFile(node, 'trusted runtime');
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    await mkdir(join(root, 'console'), { mode: 0o755 });
    process.env.RAC_HOST_REPOSITORY = join(root, 'console');
    process.env.RAC_HOST_NODE_BIN = node;
    process.env.RAC_ADAPTER_FILES_DIR = join(root, 'console/.data/rendered');
    const sandbox = { allowedDomains: [], deniedDomains: [], allowWrite: [place], denyWrite: [], denyRead: [], env: [] };
    const config = { ...codex, adapters: { pi: { program: node, args: [], env: {}, launchable: true, sandbox } }, projects: [] } as never;
    const policyPath = (await new LaunchService(config).adapterFiles('pi'))!['sandbox.json']!;
    const rendered = JSON.parse(await readFile(policyPath, 'utf8')) as SandboxPolicy;
    const policy = sessionPolicy(rendered, { cwd: place, stateDir: join(root, 'state'), tempDir: join(root, 'tmp') });

    expect(policy.filesystem.denyWrite).toEqual(expect.arrayContaining([node, bin]));
    expect(pathRefusal('write', { path: node }, place, policy)).toMatch(/protected/u);
    expect(pathRefusal('write', { path: join(bin, 'replacement') }, place, policy)).toMatch(/protected/u);
    await expect(fileOperations(() => ({ policy, cwd: place })).writeFile(node, 'untrusted')).rejects.toThrow(/protected/u);
    expect(await readFile(node, 'utf8')).toBe('trusted runtime');
    expect(pathRefusal('write', { path: join(place, 'ordinary.txt') }, place, policy)).toBeUndefined();
  });

  it('protects host state and runtime aliases as well as container paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-host-policy-'));
    tempDirs.push(root);
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    process.env.RAC_HOST_REPOSITORY = root;
    process.env.RAC_ADAPTER_FILES_DIR = join(root, '.data/rendered');
    const sandbox = { allowedDomains: [], deniedDomains: [], allowWrite: [], denyWrite: [], denyRead: [], env: [] };
    const config = { ...codex, listen: { host: '127.0.0.1', port: 8787 }, publicOrigin: new URL('https://agents.example.com'), adapters: { pi: { program: '/host/node', args: [], env: {}, launchable: true, sandbox } }, projects: [] } as never;

    const policyPath = (await new LaunchService(config).adapterFiles('pi'))!['sandbox.json']!;
    const policy = JSON.parse(await readFile(policyPath, 'utf8')) as { filesystem: { denyRead: string[]; denyWrite: string[] }; repositories: string[] };

    expect(policy.filesystem.denyRead).toEqual(expect.arrayContaining([join(root, '.data'), join(root, '.env')]));
    expect(policy.filesystem.denyWrite).toEqual(expect.arrayContaining([join(root, 'apps/server/dist'), join(root, 'node_modules'), join(root, 'apps/server/node_modules')]));
    expect(policy.repositories).toContain(root);
  });
});
