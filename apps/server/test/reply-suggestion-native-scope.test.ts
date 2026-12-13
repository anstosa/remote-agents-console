import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nativeReplyScope } from '../src/reply-suggestions/native-scope.js';
import { nativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import { withCodexResponseUrlContext } from '../src/adapters/response-urls.js';

const roots: string[] = [];
const conversation = '11111111-1111-4111-8111-111111111111';

// remove every fake native process tree
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

// build one parseable linux proc stat record
function procStat(pid: number, startTime: string): string {
  return `${pid} (native cli) ${['S', '1', ...Array.from({ length: 17 }, () => '0'), startTime].join(' ')}\n`;
}

// create one fake executable and process identity
async function fakeProcess(root: string, input: { pid: number; startTime: string; name: 'codex' | 'omx' | 'claude'; argv?: string[]; environment: Record<string, string>; children?: number[]; conversationId?: string; cwd?: string; unlinkedExecutable?: boolean }) {
  const processRoot = join(root, 'proc', String(input.pid));
  const program = join(root, 'bin', `${input.name}-${input.pid}`, input.name);
  // mirror the kernel link label while keeping the old executable inspectable
  const executable = input.unlinkedExecutable ? `${program} (deleted)` : program;
  await mkdir(join(program, '..'), { recursive: true, mode: 0o700 });
  await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await chmod(executable, 0o700);
  await mkdir(join(processRoot, 'task', String(input.pid)), { recursive: true, mode: 0o700 });
  await mkdir(join(processRoot, 'fd'), { mode: 0o700 });
  await writeFile(join(processRoot, 'stat'), procStat(input.pid, input.startTime));
  await writeFile(join(processRoot, 'comm'), `${input.name}\n`);
  await writeFile(join(processRoot, 'cmdline'), `${(input.argv ?? [program]).join('\0')}\0`);
  await writeFile(join(processRoot, 'environ'), `${Object.entries(input.environment).map(([key, value]) => `${key}=${value}`).join('\0')}\0`);
  await writeFile(join(processRoot, 'task', String(input.pid), 'children'), `${(input.children ?? []).join(' ')}\n`);
  await symlink(executable, join(processRoot, 'exe'));
  await symlink(input.cwd ?? input.environment.HOME ?? root, join(processRoot, 'cwd'));
  await symlink('/', join(processRoot, 'root'));
  // expose one exact open rollout identity
  if (input.conversationId !== undefined) await symlink(`/account/sessions/2026/rollout-test-${input.conversationId}.jsonl`, join(processRoot, 'fd', '77'));
  return executable;
}

// create one fake home and native config directory
async function fakeHome(root: string, kind: 'codex' | 'claude') {
  const home = join(root, 'home');
  const config = join(home, kind === 'codex' ? '.codex' : '.claude');
  await mkdir(config, { recursive: true, mode: 0o700 });
  await writeFile(join(config, kind === 'codex' ? 'auth.json' : '.credentials.json'), '{}\n', { mode: 0o600 });
  return { home, config };
}

// allocate one isolated fake proc filesystem
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'rac-native-scope-'));
  roots.push(root);
  await mkdir(join(root, 'proc'), { mode: 0o700 });
  return { root, environment: { RAC_HOST_PROC: join(root, 'proc') } as NodeJS.ProcessEnv };
}

describe('native reply process scope', () => {
  it('binds an exact Codex process, profile and conversation without secrets', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    const program = await fakeProcess(root, { pid: 101, startTime: '5001', name: 'codex', environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    const scope = await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation);
    expect(scope).toMatchObject({ kind: 'codex', program, home, configDir: config, process: { pid: 101, startTime: '5001' } });
    expect(scope?.fingerprint).toMatch(/^[A-Za-z0-9_-]{40,}$/u);
    expect(JSON.stringify(scope)).not.toContain('secret');
  });

  // the native process keeps its original executable inode across a CLI update
  it.each(['codex', 'omx'] as const)('keeps %s tied to the live Codex executable after an upgrade', async kind => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    const process = { pid: 101, startTime: '5001' };
    const wrapper = { pid: 201, startTime: '6001' };
    // an OMX leader still has to resolve the same conversation in its child
    if (kind === 'omx') await fakeProcess(root, { ...wrapper, name: 'omx', argv: ['/usr/bin/omx', '--direct'], environment: { HOME: home }, children: [process.pid] });
    const executable = await fakeProcess(root, { ...process, name: 'codex', environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation, unlinkedExecutable: true });
    const owner = kind === 'omx' ? wrapper : process;
    const scope = await nativeReplyScope(kind, owner, environment, conversation);
    expect(scope).toMatchObject({ kind: 'codex', program: executable, process });
    // installing a new binary at the old pathname cannot substitute its identity
    const replacement = executable.slice(0, -' (deleted)'.length);
    await writeFile(replacement, 'different binary', { mode: 0o700 });
    expect(await nativeReplyScope(kind, owner, environment, conversation)).toEqual(scope);
    const link = join(root, 'proc', String(process.pid), 'exe');
    await rm(link);
    await symlink(replacement, link);
    expect((await nativeReplyScope(kind, owner, environment, conversation))?.fingerprint).not.toBe(scope?.fingerprint);
  });

  // the Codex compatibility rule must not admit other deleted CLI executables
  it('still rejects a deleted native Claude executable', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'claude');
    const process = { pid: 301, startTime: '7001' };
    await fakeProcess(root, { ...process, name: 'claude', environment: { HOME: home, CLAUDE_CONFIG_DIR: config }, unlinkedExecutable: true });
    expect(await nativeReplyScope('claude', process, environment)).toBeUndefined();
  });

  // overlapping process markers cannot extend Codex's exception to another owner kind
  it.each(['claude', 'omx'] as const)('rejects a deleted Codex executable for a %s owner', async kind => {
    const { root, environment } = await fixture();
    const { home } = await fakeHome(root, kind === 'omx' ? 'codex' : kind);
    const owner = { pid: 101, startTime: '5001' };
    await fakeProcess(root, { ...owner, name: 'codex', environment: { HOME: home }, children: kind === 'omx' ? [102] : [], unlinkedExecutable: true });
    await writeFile(join(root, 'proc', String(owner.pid), 'comm'), `${kind}\n`);
    // a valid child cannot make a deleted OMX owner eligible
    if (kind === 'omx') await fakeProcess(root, { pid: 102, startTime: '5002', name: 'codex', environment: { HOME: home }, conversationId: conversation });
    expect(await nativeReplyScope(kind, owner, environment, conversation)).toBeUndefined();
  });

  it.each(['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'HTTPS_PROXY'])('rejects Codex environment override %s', async forbidden => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    await fakeProcess(root, { pid: 101, startTime: '5001', name: 'codex', environment: { HOME: home, CODEX_HOME: config, [forbidden]: 'secret-value' }, conversationId: conversation });
    expect(await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation)).toBeUndefined();
  });

  it('rejects a replaced process and mismatched conversation', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    await fakeProcess(root, { pid: 101, startTime: '5002', name: 'codex', environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    expect(await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation)).toBeUndefined();
    expect(await nativeReplyScope('codex', { pid: 101, startTime: '5002' }, environment, '22222222-2222-4222-8222-222222222222')).toBeUndefined();
  });

  it('selects the unique conversation-matching Codex descendant beneath OMX', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    const wrapper = await fakeProcess(root, { pid: 201, startTime: '6001', name: 'omx', argv: ['/usr/bin/omx', '--direct'], environment: { HOME: home }, children: [202, 203] });
    const selected = await fakeProcess(root, { pid: 202, startTime: '6002', name: 'codex', environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    await fakeProcess(root, { pid: 203, startTime: '6003', name: 'codex', environment: { HOME: home, CODEX_HOME: config }, conversationId: '22222222-2222-4222-8222-222222222222' });
    const scope = await nativeReplyScope('omx', { pid: 201, startTime: '6001' }, environment, conversation);
    expect(scope).toMatchObject({ kind: 'codex', program: selected, process: { pid: 202, startTime: '6002' } });
    expect(scope?.program).not.toBe(wrapper);
  });

  it('rejects ambiguous OMX descendants without a conversation fence', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    await fakeProcess(root, { pid: 201, startTime: '6001', name: 'omx', argv: ['/usr/bin/omx', '--direct'], environment: { HOME: home }, children: [202, 203] });
    await fakeProcess(root, { pid: 202, startTime: '6002', name: 'codex', environment: { HOME: home, CODEX_HOME: config } });
    await fakeProcess(root, { pid: 203, startTime: '6003', name: 'codex', environment: { HOME: home, CODEX_HOME: config } });
    expect(await nativeReplyScope('omx', { pid: 201, startTime: '6001' }, environment)).toBeUndefined();
  });

  it('rejects an OMX tree whose second matching Codex is beyond the process budget', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    await fakeProcess(root, { pid: 201, startTime: '6001', name: 'omx', argv: ['/usr/bin/omx', '--direct'], environment: { HOME: home }, children: [300, 202] });
    await fakeProcess(root, { pid: 202, startTime: '6002', name: 'codex', environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    // place a second matching process after more descendants than the scanner permits
    for (let pid = 300; pid < 560; pid += 1) await fakeProcess(root, { pid, startTime: String(6_000 + pid), name: 'omx', environment: { HOME: home }, children: [pid === 559 ? 999 : pid + 1] });
    await fakeProcess(root, { pid: 999, startTime: '6999', name: 'codex', environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    expect(await nativeReplyScope('omx', { pid: 201, startTime: '6001' }, environment, conversation)).toBeUndefined();
  });

  it('rejects an OMX tree with an unreadable children record', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    await fakeProcess(root, { pid: 201, startTime: '6001', name: 'omx', argv: ['/usr/bin/omx', '--direct'], environment: { HOME: home }, children: [300, 202] });
    await fakeProcess(root, { pid: 202, startTime: '6002', name: 'codex', environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    await fakeProcess(root, { pid: 300, startTime: '6300', name: 'omx', environment: { HOME: home } });
    await rm(join(root, 'proc', '300', 'task', '300', 'children'));
    expect(await nativeReplyScope('omx', { pid: 201, startTime: '6001' }, environment, conversation)).toBeUndefined();
  });

  it('binds the exact Claude profile and rejects environment credentials', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'claude');
    const program = await fakeProcess(root, { pid: 301, startTime: '7001', name: 'claude', environment: { HOME: home, CLAUDE_CONFIG_DIR: config } });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toMatchObject({ kind: 'claude', program, home, configDir: config });
    await writeFile(join(root, 'proc', '301', 'environ'), `HOME=${home}\0CLAUDE_CONFIG_DIR=${config}\0ANTHROPIC_AUTH_TOKEN=secret\0`);
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeUndefined();
  });

  it.each(['--safe-mode', '-p', '--print', '--bg', '--background', '--cloud', '--teleport', '--from-pr', '--remote-control'])('rejects tmux Claude mode %s', async mode => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'claude');
    const program = join(root, 'bin', 'claude-301', 'claude');
    await fakeProcess(root, { pid: 301, startTime: '7001', name: 'claude', argv: [program, mode], environment: { HOME: home, CLAUDE_CONFIG_DIR: config } });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeUndefined();
  });

  it('accepts only the managed structured Claude stream mode', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'claude');
    const program = join(root, 'bin', 'claude-301', 'claude');
    await fakeProcess(root, {
      pid: 301, startTime: '7001', name: 'claude',
      argv: [program, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio'],
      environment: { HOME: home, CLAUDE_CONFIG_DIR: config }
    });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment, undefined, 'structured')).toMatchObject({ kind: 'claude', program });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeUndefined();
  });

  it.each(['CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_CLOUD_SESSION_ID', 'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_PROFILE', 'GOOGLE_APPLICATION_CREDENTIALS'])('rejects native Claude session environment %s', async forbidden => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'claude');
    await fakeProcess(root, { pid: 301, startTime: '7001', name: 'claude', environment: { HOME: home, CLAUDE_CONFIG_DIR: config, [forbidden]: 'present' } });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeUndefined();
  });

  it('rejects a background Claude session kind', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'claude');
    await fakeProcess(root, { pid: 301, startTime: '7001', name: 'claude', environment: { HOME: home, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_KIND: 'background' } });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeUndefined();
  });

  it.each([
    ['profile', ['-p', 'alternate']],
    ['compact profile', ['-palternate']],
    ['remote server', ['--remote', 'wss://example.invalid']],
    ['local provider', ['--oss', '--local-provider', 'ollama']],
    ['provider config', ['-c', 'model_provider="synthetic"']],
    ['compact provider config', ['-cmodel_provider="synthetic"']]
  ])('rejects Codex source argv %s', async (_label, args) => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    const program = join(root, 'bin', 'codex-101', 'codex');
    await fakeProcess(root, { pid: 101, startTime: '5001', name: 'codex', argv: [program, ...args], environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    expect(await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation)).toBeUndefined();
  });

  // preserve reply suggestions only for the exact fixed application-owned lifecycle hook
  it.each([false, true])('validates workspace URL hook definitions with tampering=%s', async tampered => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    const program = join(root, 'bin', 'codex-101', 'codex');
    const context = withCodexResponseUrlContext('codex', 'https://app.example.test', { args: [] });
    const args = context.args.map(argument => tampered ? argument.replace('node -e', 'untrusted-command') : argument);
    await fakeProcess(root, { pid: 101, startTime: '5001', name: 'codex', argv: [program, ...args], environment: { HOME: home, CODEX_HOME: config, ...context.env }, conversationId: conversation });
    const scope = await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation);
    // a changed command must not inherit the application's routing-neutral exception
    if (tampered) expect(scope).toBeUndefined();
    else expect(scope).toBeDefined();
  });

  // exercise real stock launch args and keep unauthorized routing overrides closed
  it.each([
    ['stopper only', false, 'none', true],
    ['stopper and workspace URL hook', true, 'none', true],
    ['literal shell checkout', true, 'literal-checkout', true],
    ['unescaped shell checkout', true, 'unescaped-checkout', false],
    ['changed stopper command', true, 'command', false],
    ['additional hook group', true, 'hook', false],
    ['changed sandbox setting', true, 'sandbox', false],
    ['alternate provider', true, 'provider', false],
    ['unmatched checkout', true, 'checkout', false],
    ['missing checkout', true, 'missing-checkout', false],
    ['tmux transport', true, 'tmux', false]
  ] as const)('validates structured stock OMX source args: %s', async (_label, url, change, admitted) => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    const program = join(root, 'bin', 'codex-101', 'codex');
    const wrapper = join(root, 'bin', 'omx');
    const hostCheckout = join(root, change === 'literal-checkout' || change === 'unescaped-checkout' ? 'checkout space \"quote\" \\ $HOME $(printf expanded) `printf expanded`' : 'checkout');
    const spec = nativeStockOmxProcessSpec({
      codex: { program, args: [], env: {}, launchable: true },
      omx: { program: wrapper, args: [], env: { HOME: home, CODEX_HOME: config }, launchable: true }
    }, { hostCheckout, omxRoot: join(root, 'omx'), ...(url ? { responseOrigin: 'https://app.example.test' } : {}) });
    // inspect the Codex app-server argv downstream of the stock wrapper
    const args = spec.args.slice(spec.args.indexOf(wrapper) + 2).map(argument => {
      // another sandbox override is not part of the exact stock launch
      if (change === 'sandbox' && argument.startsWith('sandbox_mode=')) return 'sandbox_mode="workspace-write"';
      // leave generated non-startup settings untouched
      if (!argument.startsWith('hooks.SessionStart=')) return argument;
      // old shell-active command bytes must not inherit the fixed exact exception
      if (change === 'unescaped-checkout') return argument.replace(JSON.stringify(spec.stockOmx.bootstrapStopper.command), JSON.stringify(spec.stockOmx.bootstrapStopper.command.replaceAll('\\$', '$').replaceAll('\\`', '`')));
      return change === 'command' ? argument.replace('stock-omx-bootstrap-stop.py', 'other-hook.py')
        : change === 'hook' ? `${argument.slice(0, -1)},{hooks=[]}]` : argument;
    });
    // a valid launch prefix cannot authorize a subsequent account override
    if (change === 'provider') args.push('-c', 'model_provider="synthetic"');
    const process = { pid: 101, startTime: '5001' };
    await fakeProcess(root, { ...process, name: 'codex', argv: [program, ...args], environment: spec.env, conversationId: conversation });
    const checkout = change === 'checkout' ? join(root, 'other-checkout') : hostCheckout;
    const scope = await nativeReplyScope('codex', process, { ...environment, ...(change === 'missing-checkout' ? {} : { RAC_HOST_REPOSITORY: checkout }) }, conversation, change === 'tmux' ? 'tmux' : 'structured');
    expect(scope !== undefined).toBe(admitted);
  });

  // retain source rejection for every hook definition not exclusively owned by the console
  it.each([
    'hooks={SessionStart=[]}',
    'hooks.Stop=[]',
    'hooks.SessionStart=[{hooks=[{type="command",command="operator-hook"}]}]'
  ])('rejects generic, unrelated and operator-merged hooks: %s', async assignment => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    const program = join(root, 'bin', 'codex-101', 'codex');
    const spec = { args: ['-c', assignment] };
    const context = assignment.startsWith('hooks.SessionStart=') ? withCodexResponseUrlContext('codex', 'https://app.example.test', spec) : spec;
    await fakeProcess(root, { pid: 101, startTime: '5001', name: 'codex', argv: [program, ...context.args], environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    expect(await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation)).toBeUndefined();
  });

  it('allows only routing-neutral Codex config overrides', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    const program = join(root, 'bin', 'codex-101', 'codex');
    await fakeProcess(root, {
      pid: 101, startTime: '5001', name: 'codex',
      argv: [program, '-c', 'model_reasoning_effort="xhigh"', '--config=check_for_update_on_startup=false', '-c', 'model_instructions_file="/safe/instructions"'],
      environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation
    });
    expect(await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation)).toBeDefined();
  });

  it.each([
    ['provider selection', 'model_provider = "synthetic"\n'],
    ['provider table', '[model_providers.synthetic]\nbase_url = "https://example.invalid"\n'],
    ['endpoint override', 'openai_base_url = "https://example.invalid"\n'],
    ['default profile', 'profile = "alternate"\n'],
    ['credential store', 'cli_auth_credentials_store = "keyring"\n']
  ])('rejects Codex source config %s', async (_label, configText) => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    await writeFile(join(config, 'config.toml'), configText, { mode: 0o600 });
    await fakeProcess(root, { pid: 101, startTime: '5001', name: 'codex', environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    expect(await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation)).toBeUndefined();
  });

  it('binds safe Codex config and workspace routing generations', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'codex');
    const project = join(root, 'project');
    await mkdir(join(project, '.codex'), { recursive: true, mode: 0o700 });
    await writeFile(join(config, 'config.toml'), 'model = "gpt-native"\ncli_auth_credentials_store = "file"\n', { mode: 0o600 });
    await writeFile(join(project, '.codex', 'config.toml'), 'model_reasoning_effort = "high"\n', { mode: 0o600 });
    await fakeProcess(root, { pid: 101, startTime: '5001', name: 'codex', cwd: project, environment: { HOME: home, CODEX_HOME: config }, conversationId: conversation });
    const before = await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation);
    expect(before).toBeDefined();
    await writeFile(join(project, '.codex', 'config.toml'), 'model_reasoning_effort = "xhigh"\n', { mode: 0o600 });
    const after = await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation);
    expect(after?.fingerprint).not.toBe(before?.fingerprint);
    await writeFile(join(project, '.codex', 'config.toml'), 'model_provider = "synthetic"\n', { mode: 0o600 });
    expect(await nativeReplyScope('codex', { pid: 101, startTime: '5001' }, environment, conversation)).toBeUndefined();
  });

  it.each([
    ['api helper', { apiKeyHelper: '/secret/helper' }],
    ['endpoint env', { env: { ANTHROPIC_BASE_URL: 'https://example.invalid' } }],
    ['cloud provider', { env: { CLAUDE_CODE_USE_BEDROCK: '1' } }],
    ['gateway login', { forceLoginGatewayUrl: 'https://example.invalid' }]
  ])('rejects Claude user setting %s', async (_label, settings) => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'claude');
    await writeFile(join(config, 'settings.json'), `${JSON.stringify(settings)}\n`, { mode: 0o600 });
    await fakeProcess(root, { pid: 301, startTime: '7001', name: 'claude', environment: { HOME: home, CLAUDE_CONFIG_DIR: config } });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeUndefined();
  });

  it('scans explicit and effective Claude workspace settings only', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'claude');
    const project = join(root, 'project');
    const explicit = join(root, 'hooks.json');
    await mkdir(join(project, '.claude'), { recursive: true, mode: 0o700 });
    await writeFile(join(config, 'settings.json'), '{"env":{"DISABLE_AUTOUPDATER":"1"}}\n', { mode: 0o600 });
    await writeFile(join(project, '.claude', 'settings.local.json'), '{"env":{"ANTHROPIC_API_KEY":"secret"}}\n', { mode: 0o600 });
    await writeFile(explicit, '{"hooks":{"SessionStart":[]}}\n', { mode: 0o600 });
    const program = join(root, 'bin', 'claude-301', 'claude');
    await fakeProcess(root, { pid: 301, startTime: '7001', name: 'claude', cwd: project, argv: [program, '--settings', explicit], environment: { HOME: home, CLAUDE_CONFIG_DIR: config } });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeUndefined();
    await writeFile(join(project, '.claude', 'settings.local.json'), '{"env":{"DISABLE_AUTOUPDATER":"1"}}\n', { mode: 0o600 });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeDefined();
    await writeFile(explicit, '{"apiKeyHelper":"/secret/helper"}\n', { mode: 0o600 });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeUndefined();
  });

  it('honors Claude setting-source exclusions and rejects inline routing', async () => {
    const { root, environment } = await fixture();
    const { home, config } = await fakeHome(root, 'claude');
    const project = join(root, 'project');
    await mkdir(join(project, '.claude'), { recursive: true, mode: 0o700 });
    await writeFile(join(config, 'settings.json'), '{"env":{"DISABLE_AUTOUPDATER":"1"}}\n', { mode: 0o600 });
    await writeFile(join(project, '.claude', 'settings.json'), '{"apiKeyHelper":"ignored-by-source-selection"}\n', { mode: 0o600 });
    const program = join(root, 'bin', 'claude-301', 'claude');
    await fakeProcess(root, { pid: 301, startTime: '7001', name: 'claude', cwd: project, argv: [program, '--setting-sources', 'user'], environment: { HOME: home, CLAUDE_CONFIG_DIR: config } });
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeDefined();
    await writeFile(join(root, 'proc', '301', 'cmdline'), `${program}\0--setting-sources\0user\0--settings\0{"env":{"ANTHROPIC_AUTH_TOKEN":"secret"}}\0`);
    expect(await nativeReplyScope('claude', { pid: 301, startTime: '7001' }, environment)).toBeUndefined();
  });
});
