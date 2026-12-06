import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeQuestionContextDimensions, nativeQuestionDependencyDimensions, nativeQuestionOmxDimensions } from '../src/agent-compatibility/contracts.js';
import { NativeCodexHostEvidence, NativeCodexHostEvidenceError, TmuxNativeCodexHostInspector, type NativeCodexArtifactEvidence, type NativeCodexHostInspector, type NativeCodexMetadataClient } from '../src/adapters/native-codex-host-evidence.js';
import { run } from '../src/tmux/command.js';
import { nativeCodexLaunchContext, nativeCodexProcessSpec } from '../src/adapters/native-codex-launch.js';
import type { AdapterConfigs } from '../src/adapters/types.js';
import type { HolderWindows } from '../src/transports/structured-agents.js';
import type { LineChannel } from '../src/transports/structured.js';

const configs: AdapterConfigs = {
  codex: { program: '/host/bin/codex', args: [], env: { HOME: '/home/ansel' }, launchable: true },
  omx: { program: '/host/bin/omx', args: [], env: { HOME: '/home/ansel' }, launchable: true }
};

const runtime = { node: '/host/bin/node', holder: '/host/rac/transports/holder.js', modules: '/host/rac', fingerprint: 'bridge-fingerprint' };

// build one exact executable artifact
function executable(path: string, content: string) {
  return { path, device: '8', inode: '9', mode: 0o100755, size: 100, modifiedNs: '123456789', contentSha256: content.repeat(64).slice(0, 64) };
}

// build one inspector that proves every requested path
function inspector(): NativeCodexHostInspector {
  return {
    inspectProcess: vi.fn(async (child, program) => ({
      runtime: { probe: 'metadata-only-app-server', discovery: 'proc-tree', pid: child.pid + 1, startTime: '777', configuredProgramPath: program, entrypointPath: '/host/lib/codex.js', nativeExecutablePath: '/host/lib/codex-native' },
      configuredProgram: executable(program, 'a'),
      entrypoint: executable('/host/lib/codex.js', 'b'),
      nativeExecutable: executable('/host/lib/codex-native', 'c'),
      home: '/home/ansel',
      codexHome: '/home/ansel/.codex',
      outsideTmux: true
    })),
    inspectArtifacts: vi.fn(async (required, optional, trees) => {
      const make = (path: string): NativeCodexArtifactEvidence => ({ path, bytes: 50, contentSha256: createDigest(path) });
      return { files: required.map(make), absent: [...optional], trees: trees.map(make) };
    })
  };
}

// create one deterministic SHA-256-shaped test identity
function createDigest(value: string): string {
  return Buffer.from(value).toString('hex').padEnd(64, '0').slice(0, 64);
}

// expose one disposable holder window fixture
function windows() {
  const closeHolder = vi.fn(async () => {});
  const value: HolderWindows = {
    openHolderWindow: vi.fn(async () => ({ agentId: 'compat', socket: '/private/holder.sock', pane: '%1', host: true })),
    captureHolder: vi.fn(async () => undefined),
    holderRunning: vi.fn(async () => true),
    closeHolder
  };
  return { value, closeHolder };
}

// build a metadata-only RPC client and record every method
function metadataClient(kind: 'codex' | 'omx', methods: string[]): NativeCodexMetadataClient {
  const root = '/home/ansel/.codex/plugins/cache/openai/oh-my-codex/9.9.9';
  return {
    request: async method => {
      methods.push(method);
      if (method === 'initialize') return { serverInfo: { name: 'codex', version: '999.0.0' } };
      if (method === 'experimentalFeature/list') return { data: [{ name: 'default_mode_request_user_input', enabled: true }] };
      if (method === 'hooks/list') return kind === 'omx'
        ? { data: [{ errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@9.9.9', enabled: true, trustStatus: 'trusted', sourcePath: `${root}/hooks/user-prompt.js`, eventName: 'userPromptSubmit' }] }] }
        : { data: [{ errors: [], hooks: [] }] };
      if (method === 'skills/list') return kind === 'omx'
        ? { data: [{ skills: [{ name: 'oh-my-codex:deep-interview', enabled: true, path: `${root}/skills/deep-interview/SKILL.md` }] }] }
        : { data: [{ skills: [] }] };
      if (method === 'config/read') return { config: { model: 'native-default-model', model_reasoning_effort: 'high', projectTrust: 'trusted' }, layers: [] };
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'fixture@example.test', planType: 'pro' }, requiresOpenaiAuth: true, userId: 'fixture-user' };
      throw new Error('unexpected metadata method');
    },
    notify: vi.fn(),
    close: vi.fn()
  };
}

// build one source with all process and RPC seams injected
function source(kind: 'codex' | 'omx', methods: string[], holder = windows()) {
  const hostInspector = inspector();
  const evidence = new NativeCodexHostEvidence(holder.value, configs, {
    runtime,
    inspector: hostInspector,
    connect: vi.fn(async () => ({ channel: {} as LineChannel, hello: { holder: 1, pid: 4000, startTime: '555', from: 0, dropped: 0 } })),
    client: () => metadataClient(kind, methods),
    readModule: async path => Buffer.from(`module:${path}`)
  });
  return { evidence, holder, hostInspector };
}

describe('native Codex host evidence', () => {
  // exercise the actual bounded host tree inspector on a private tmux socket
  it('cannot prove a distribution containing an unresolved transitive file or directory link', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-tree-'));
    const socket = join(root, 'default');
    const tree = join(root, 'plugin');
    const target = join(root, 'dependency');
    const tmux = process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    try {
      await mkdir(tree);
      await mkdir(target);
      await writeFile(join(tree, 'hook.js'), 'fixture version one');
      await writeFile(join(target, 'dependency.js'), 'fixture source one');
      expect((await run(tmux, ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'native-tree', 'sleep 60'])).code).toBe(0);
      const inspector = new TmuxNativeCodexHostInspector({ ...runtime, node: process.execPath }, { RAC_TMUX_BIN: tmux, RAC_HOST_TMUX_DIR: root });
      const original = await inspector.inspectArtifacts([], [], [tree]);
      expect(original.trees).toHaveLength(1);
      // a normal file change produces a distinct distribution identity
      await writeFile(join(tree, 'hook.js'), 'fixture version two');
      const changed = await inspector.inspectArtifacts([], [], [tree]);
      expect(changed.trees[0]?.contentSha256).not.toBe(original.trees[0]?.contentSha256);
      // neither an external file link nor a changed target can produce a misleading proof
      await symlink(join(target, 'dependency.js'), join(tree, 'linked.js'));
      await expect(inspector.inspectArtifacts([], [], [tree])).rejects.toThrow();
      await writeFile(join(target, 'dependency.js'), 'fixture source two');
      await expect(inspector.inspectArtifacts([], [], [tree])).rejects.toThrow();
      await unlink(join(tree, 'linked.js'));
      const linkedDirectory = join(tree, 'linked-directory');
      await symlink(target, linkedDirectory);
      await expect(inspector.inspectArtifacts([], [], [tree])).rejects.toThrow();
      await expect(inspector.inspectArtifacts([], [], [linkedDirectory])).rejects.toThrow();
    } finally {
      await run(tmux, ['-S', socket, 'kill-server']).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('collects only metadata and exact host/module evidence', async () => {
    const methods: string[] = [];
    const fixture = source('codex', methods);
    const spec = nativeCodexProcessSpec(configs, 'codex');
    const context = nativeCodexLaunchContext('/host/workspace', spec);
    const result = await fixture.evidence.collect('codex', context);

    expect(methods).toEqual(['initialize', 'experimentalFeature/list', 'hooks/list', 'skills/list', 'config/read', 'account/read']);
    expect(methods).not.toContain('thread/start');
    expect(methods).not.toContain('turn/start');
    expect(result.bridgeIdentity).toBe(runtime.fingerprint);
    expect(result.runtime).toMatchObject({ discovery: 'proc-tree', pid: 4001, startTime: '777' });
    expect(Object.keys(result.dependencies).sort()).toEqual(nativeQuestionDependencyDimensions.filter(name => !name.startsWith('hostExecutable')).sort());
    expect(Object.keys(result.context).sort()).toEqual([...nativeQuestionContextDimensions].sort());
    expect(result.diagnostics).toEqual({ runtimeVersion: '999.0.0' });
    expect(fixture.holder.closeHolder).toHaveBeenCalledOnce();
  });

  it('hashes the selected OMX hook source, skill source, and distribution', async () => {
    const methods: string[] = [];
    const fixture = source('omx', methods);
    const spec = nativeCodexProcessSpec(configs, 'omx');
    const context = nativeCodexLaunchContext('/host/workspace', spec);
    const result = await fixture.evidence.collect('omx', context);

    expect(Object.keys(result.omx ?? {}).sort()).toEqual([...nativeQuestionOmxDimensions].sort());
    expect(result.omx?.hookSourcePath).toHaveLength(2);
    expect(result.omx?.skillSourcePath).toHaveLength(2);
    expect(result.omx?.pluginSource).toHaveLength(2);
    expect(result.diagnostics).toEqual({ runtimeVersion: '999.0.0', omxVersion: '9.9.9' });
    expect(fixture.hostInspector.inspectArtifacts).toHaveBeenCalledWith(
      expect.arrayContaining([runtime.holder, expect.stringContaining('/hooks/user-prompt.js'), expect.stringContaining('/skills/deep-interview/SKILL.md')]),
      expect.any(Array),
      [expect.stringContaining('/oh-my-codex/9.9.9')]
    );
  });

  it('fails closed and closes the holder when host identity is unavailable', async () => {
    const methods: string[] = [];
    const holder = windows();
    const fixture = source('codex', methods, holder);
    vi.mocked(fixture.hostInspector.inspectProcess).mockRejectedValueOnce(new Error('/host/private detail'));
    const context = nativeCodexLaunchContext('/host/workspace', nativeCodexProcessSpec(configs, 'codex'));

    await expect(fixture.evidence.collect('codex', context)).rejects.toMatchObject({ code: 'compatibility_probe_unavailable', reason: 'host_evidence_process_identity', message: 'native Codex host evidence unavailable' } satisfies Partial<NativeCodexHostEvidenceError>);
    expect(holder.closeHolder).toHaveBeenCalledOnce();
    expect(methods).toEqual([]);
  });
});
