import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeQuestionContextDimensions, nativeQuestionDependencyDimensions, nativeQuestionOmxDimensions } from '../src/agent-compatibility/contracts.js';
import { compatibilityDigest, createNativeQuestionInstalledContext } from '../src/agent-compatibility/manifest.js';
import { NativeQuestionCompatibilityService } from '../src/agent-compatibility/service.js';
import * as hostRuntime from '../src/adapters/host-runtime.js';
import { NativeCodexManifestDiscovery } from '../src/adapters/native-codex-manifest.js';
import { NativeCodexHostEvidence, NativeCodexHostEvidenceError, TmuxNativeCodexHostInspector, type NativeCodexArtifactEvidence, type NativeCodexHostInspector, type NativeCodexMetadataClient } from '../src/adapters/native-codex-host-evidence.js';
import { run } from '../src/tmux/command.js';
import { nativeCodexLaunchContext, nativeCodexProcessSpec, nativeStockOmxLaunchContext, nativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import { responseUrlSessionHookCommand } from '../src/adapters/response-urls.js';
import type { AdapterConfigs } from '../src/adapters/types.js';
import type { StockOmxForkCreatorIdentity, StockOmxForkCreatorRetirement } from '../src/transports/stock-omx-activation.js';
import { materializeStockOmxEnvironment, stockOmxExecutionEnvironment, type StockOmxHolderEndpoint } from '../src/transports/stock-omx-holder-control.js';
import type { StockOmxHostCaptureScope } from '../src/transports/stock-omx-host-capture.js';
import type { StockOmxOwnerHostBaseline } from '../src/transports/stock-omx-owner.js';
import type { HolderWindows } from '../src/transports/structured-agents.js';
import type { LineChannel } from '../src/transports/structured.js';

const configs: AdapterConfigs = {
  codex: { program: '/host/bin/codex', args: [], env: { HOME: '/home/ansel' }, launchable: true },
  omx: { program: '/host/bin/omx', args: [], env: { HOME: '/home/ansel' }, launchable: true }
};

const runtime = { node: '/host/bin/node', holder: '/host/rac/transports/holder.js', modules: '/host/rac', fingerprint: 'bridge-fingerprint' };
const bootId = '11111111-2222-3333-4444-555555555555';
const managedRoot = '/host/managed';
const selectedProgram = managedRoot + '/current/lib/node_modules/oh-my-codex/dist/cli/omx.js';
const immutableProgram = selectedProgram.replace('/current/', '/releases/' + 'a'.repeat(24) + '/');
const immutableCache = managedRoot + '/releases/' + 'a'.repeat(24) + '/cache';
const managedCheckout = fileURLToPath(new URL('../../..', import.meta.url));

// reproduce one explicit enrolled managed host selection
function managedConfigs(): AdapterConfigs {
  return { ...configs, omx: { ...configs.omx!, program: selectedProgram,
    env: { ...configs.omx!.env, CODEX_HOME: '/home/ansel/.codex', PATH: '/host/bin:/usr/bin', XDG_CACHE_HOME: managedRoot + '/current/cache' },
    updates: { current: 'current', latest: 'latest', run: 'run', managedOmx: { root: managedRoot, node: runtime.node, preparedRoot: '/host/prepared' } }
  } };
}

// build one exact executable artifact
function executable(path: string, content: string) {
  return { path, device: '8', inode: '9', mode: 0o100755, size: 100, modifiedNs: '123456789', contentSha256: content.repeat(64).slice(0, 64) };
}

// build one inspector that proves every requested path
function inspector(): NativeCodexHostInspector {
  return {
    inspectProcess: vi.fn(async (child, program, expectation) => ({
      runtime: { probe: 'metadata-only-app-server', discovery: 'proc-tree', pid: child.pid + 1, startTime: '777', configuredProgramPath: program, entrypointPath: '/host/lib/codex.js', nativeExecutablePath: '/host/lib/codex-native' },
      configuredProgram: executable(program, 'a'),
      entrypoint: executable('/host/lib/codex.js', 'b'),
      nativeExecutable: executable('/host/lib/codex-native', 'c'),
      home: '/home/ansel',
      codexHome: '/home/ansel/.codex',
      outsideTmux: true,
      ...(expectation?.kind === 'omx' ? { stockOmx: { root: expectation.omxRoot, wrapperPid: child.pid, wrapperStartTime: child.startTime, codexConfiguredProgram: executable(expectation.codexProgram, 'd') } } : {})
    })),
    inspectArtifacts: vi.fn(async (required, optional, trees) => {
      // generated OMX session instruction paths carry identical fixture guidance bytes
      const generatedInstructions = (path: string): boolean => path.includes('/.omx/state/sessions/') && path.endsWith('/AGENTS.md');
      const make = (path: string): NativeCodexArtifactEvidence => ({ path, bytes: 50, contentSha256: createDigest(generatedInstructions(path) ? `raw:${path}` : path),
        ...(generatedInstructions(path) ? { normalizedSessionInstructions: { bytes: 70, contentSha256: createDigest('stock-session-instructions') } } : {}) });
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
    openHolderWindow: vi.fn(async (_place, _agentId, launch) => ({
      agentId: 'compat', socket: '/private/holder.sock', pane: '%1', host: true,
      ...(launch.stockOmxHolder === undefined ? {} : {
        stockOmxHolder: {
          schema: 'rac-stock-omx-holder-control/v1', socket: '/private/c-metadata.sock',
          stateRoot: launch.stockOmxHolder.stateRoot, generation: 'metadata-generation',
        } as const,
      }),
    })),
    captureHolder: vi.fn(async () => undefined),
    holderRunning: vi.fn(async () => true),
    closeHolder
  };
  return { value, closeHolder };
}

// capture the exact preLaunch pair selected by the process inspector
function stockBaseline(scope: StockOmxHostCaptureScope): StockOmxOwnerHostBaseline {
  return {
    stateRoot: scope.stateRoot, workspace: scope.workspace, uid: 1000,
    before: { value: { session_id: 'metadata-prelaunch' } },
    wrapper: { pid: scope.wrapperPid, startTime: scope.wrapperStartTime, bootId, uid: 1000 },
    child: { pid: scope.childPid, startTime: scope.childStartTime, bootId, uid: 1000 },
  } as unknown as StockOmxOwnerHostBaseline;
}

// return one exact graceful EOF receipt for the supplied metadata-only identity
function stockRetirement(identity: StockOmxForkCreatorIdentity): StockOmxForkCreatorRetirement {
  return {
    schema: 'rac-stock-omx-fork-creator-retirement/v1', stateRoot: identity.stateRoot,
    ownerId: identity.ownerId, wrapper: identity.wrapper, child: identity.child,
    shutdown: 'stdin-eof', returnCode: 0, sessionEndObserved: true,
    wrapperExited: true, childExited: true, remainingDescendants: 0,
  };
}

// build a metadata-only RPC client and record every method
function metadataClient(kind: 'codex' | 'omx', methods: string[], hookTrust = 'trusted', overrides: Record<string, unknown> = {}): NativeCodexMetadataClient {
  const root = '/home/ansel/.codex/plugins/cache/openai/oh-my-codex/9.9.9';
  return {
    request: async (method, params) => {
      methods.push(method);
      // override only the selected metadata response
      if (Object.hasOwn(overrides, method)) {
        const override = overrides[method];
        return typeof override === 'function' ? override(params) : override;
      }
      if (method === 'initialize') return { serverInfo: { name: 'codex', version: '999.0.0' } };
      if (method === 'experimentalFeature/list') return { data: [{ name: 'default_mode_request_user_input', enabled: true }] };
      if (method === 'hooks/list') return kind === 'omx'
        ? { data: [{ errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@9.9.9', enabled: true, trustStatus: 'trusted', sourcePath: `${root}/hooks/user-prompt.js`, eventName: 'userPromptSubmit' }, { source: 'plugin', pluginId: 'oh-my-codex@9.9.9', enabled: true, trustStatus: hookTrust, sourcePath: `${root}/hooks/session-start.js`, eventName: 'sessionStart' }] }] }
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
function source(kind: 'codex' | 'omx', methods: string[], holder = windows(), hookTrust = 'trusted', overrides: Record<string, unknown> = {}, stockContainedEnvironment = false, configured = configs) {
  const hostInspector = inspector();
  hostInspector.pinManagedStock = vi.fn(async () => ({ program: immutableProgram, node: runtime.node, cache: immutableCache }));
  const readModule = vi.fn(async (path: string) => Buffer.from(`module:${path}`));
  const stockCapture = { baseline: vi.fn(async (scope: StockOmxHostCaptureScope) => stockBaseline(scope)) };
  const retireStockCreator = vi.fn(async (_endpoint: StockOmxHolderEndpoint, identity: StockOmxForkCreatorIdentity): Promise<StockOmxForkCreatorRetirement | undefined> => stockRetirement(identity));
  const evidence = new NativeCodexHostEvidence(holder.value, configured, {
    runtime,
    inspector: hostInspector,
    connect: vi.fn(async () => ({ channel: {} as LineChannel, hello: { holder: 1, pid: 4000, startTime: '555', from: 0, dropped: 0 } })),
    client: () => metadataClient(kind, methods, hookTrust, overrides),
    readModule,
    stockCapture,
    stockContainedEnvironment,
    stockMetadataCheckout: managedCheckout,
    retireStockCreator,
  });
  return { evidence, holder, hostInspector, readModule, stockCapture, retireStockCreator };
}

describe('native Codex host evidence', () => {
  // only the executed holder needs a matching host copy
  it('accepts server-only host drift but refuses a stale executable holder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-evidence-bridge-'));
    const local = join(root, 'local');
    const host = join(root, 'apps/server/dist');
    const options = { inspector: inspector() };
    const verifyRuntime = hostRuntime.hostHolderRuntime;
    // run the real comparison with isolated fixture paths
    const bridge = vi.spyOn(hostRuntime, 'hostHolderRuntime').mockImplementation((_env, _sources, files) => verifyRuntime({
      RAC_HOST_TMUX_DIR: '/host-tmux', RAC_HOST_NODE_BIN: '/host/bin/node', RAC_HOST_REPOSITORY: root
    }, { modules: local }, files));
    try {
      await mkdir(join(local, 'transports'), { recursive: true });
      await mkdir(join(host, 'transports'), { recursive: true });
      await writeFile(join(local, 'transports/holder.js'), '// holder\n');
      await writeFile(join(host, 'transports/holder.js'), '// holder\n');
      await writeFile(join(local, 'transports/structured-agents.js'), '// deployed server\n');
      await writeFile(join(host, 'transports/structured-agents.js'), '// rebuilt host\n');

      expect(new NativeCodexHostEvidence(windows().value, configs, options).bridgeIdentity).toMatch(/^[a-f0-9]{64}$/u);

      await writeFile(join(host, 'transports/holder.js'), '// stale holder\n');
      // enforce the exact-byte guard for the host entrypoint
      expect(() => new NativeCodexHostEvidence(windows().value, configs, options)).toThrow(/build mismatch: transports\/holder\.js/u);
    } finally {
      bridge.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  // server-side module changes still invalidate prospective native admission
  it.each([
    ['adapters/host-runtime', 'hostBridge'],
    ['adapters/native-omx-hooks', 'effectiveFeatureSurface'],
    ['adapters/response-urls', 'adapterLaunch'],
    ['adapters/native-tooling-hook-trust', 'adapterLaunch'],
    ['adapters/stock-omx-bootstrap-hook', 'adapterLaunch'],
    ['transports/native-launch-error', 'adapterLaunch']
  ] as const)('binds local %s bytes to the installed generation', async (module, dimension) => {
    const kind = module === 'adapters/stock-omx-bootstrap-hook' ? 'omx' : 'codex';
    const fixture = source(kind, []);
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/probe-1', hostCheckout: '/host/rac' });
    const context = kind === 'omx'
      ? nativeStockOmxLaunchContext('/host/workspace', spec)
      : nativeCodexLaunchContext('/host/workspace', nativeCodexProcessSpec(configs, 'codex'));
    // collect stock evidence through its actual isolated wrapper path
    if (kind === 'omx') vi.spyOn(fixture.evidence, 'collect').mockImplementation(async (_kind, selected) => await fixture.evidence.collectStock(selected, spec));
    const discovery = new NativeCodexManifestDiscovery({ evidence: fixture.evidence, identityKey: Buffer.alloc(32, 1), hostBridgeIdentity: runtime.fingerprint });
    const original = createNativeQuestionInstalledContext(await discovery.discover(kind, context));
    // alter only the selected local module
    fixture.readModule.mockImplementation(async path => Buffer.from(`module:${path}${path === module ? ':changed' : ''}`));
    const changed = createNativeQuestionInstalledContext(await discovery.discover(kind, context));

    expect(changed.manifest.dependencies[dimension]).not.toBe(original.manifest.dependencies[dimension]);
    expect(changed.manifest.dependencies).toEqual({ ...original.manifest.dependencies, [dimension]: changed.manifest.dependencies[dimension] });
    expect(changed.installedGeneration).not.toBe(original.installedGeneration);
    expect(changed.contextClass).toBe(original.contextClass);
  });

  // a contained provider's metadata child receives the same explicit host environment as its actual child
  it('does not incorporate ambient shell variables into stock contained admission metadata', async () => {
    const fixture = source('omx', [], windows(), 'trusted', {}, true);
    const spec = nativeStockOmxProcessSpec({ ...configs, omx: { ...configs.omx!, env: { HOME: '/home/ansel', CODEX_HOME: '/home/ansel/.codex', PATH: '/host/bin:/usr/bin' } } }, {
      omxRoot: '/host/rac/state/omx/probe-1', hostCheckout: '/host/rac',
    });
    expect(stockOmxExecutionEnvironment(materializeStockOmxEnvironment(spec.env, spec.env.HOME, undefined))).toMatchObject({ HOME: '/home/ansel', CODEX_HOME: '/home/ansel/.codex' });
    await fixture.evidence.collectStock(nativeStockOmxLaunchContext('/host/workspace', spec), spec);
    const launch = vi.mocked(fixture.holder.value.openHolderWindow).mock.calls[0]![2];
    expect(launch.env).toMatchObject({ HOME: '/home/ansel', CODEX_HOME: '/home/ansel/.codex', PATH: '/host/bin:/usr/bin', LANG: 'C.UTF-8' });
    expect(launch.args[0]).toBe('-i');
    expect(launch.args.slice(-(spec.args.length + 1))).toEqual([spec.program, ...spec.args]);
  });

  // diagnostics distinguish actual changed fields without exposing private configuration or weakening the proof
  it('reports bounded stock config mismatch categories while retaining exact manifest evidence', async () => {
    const baseline = { config: { model: 'native-default-model', approval_policy: 'on-request', tui: { theme: 'light' }, private_fixture_field: 'original' }, layers: [], origins: {} };
    const actual = { ...baseline, config: { ...baseline.config, approval_policy: 'never', tui: { theme: 'dark' }, private_fixture_field: 'changed' } };
    const fixture = source('omx', [], windows(), 'trusted', { 'config/read': baseline });
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/probe-1', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext('/host/workspace', spec);
    const before = await fixture.evidence.collectStock(context, spec);
    const client = metadataClient('omx', [], 'trusted', { 'config/read': actual });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const after = await fixture.evidence.collectLiveStock(context, spec, { holder: 1, pid: 4000, startTime: '555', from: 0, dropped: 0 }, { serverInfo: { name: 'codex', version: '999.0.0' } }, (method, params) => client.request(method, params));
      expect(after.context.configLayers).not.toEqual(before.context.configLayers);
      expect(warn).toHaveBeenCalledWith('[native stock OMX config] effective_approval_policy,effective_tui,effective_other');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private_fixture_field');
    } finally { warn.mockRestore(); }
  });
  it('binds opt-in stock OMX inspection to its wrapper, Codex descendant and isolated root', async () => {
    const fixture = source('omx', []);
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/conversation-1', hostCheckout: '/host/rac' });
    const child = { pid: 4000, startTime: '555' };
    const result = await fixture.evidence.inspectStockOmxChild(child, spec.stockOmx);

    expect(fixture.hostInspector.inspectProcess).toHaveBeenCalledWith(child, '/host/bin/omx', { kind: 'omx', codexProgram: '/host/bin/codex', omxRoot: '/host/rac/state/omx/conversation-1' });
    expect(result.stockOmx).toEqual({ root: '/host/rac/state/omx/conversation-1', wrapperPid: 4000, wrapperStartTime: '555', codexConfiguredProgram: executable('/host/bin/codex', 'd') });
  });

  // report the fixed failed stage without logging private host errors
  it('logs the stock metadata failure stage without private helper output', async () => {
    const fixture = source('omx', []);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/probe-1', hostCheckout: '/host/rac' });
    vi.mocked(fixture.hostInspector.inspectProcess).mockRejectedValueOnce(new Error('private probe payload'));
    try {
      await expect(fixture.evidence.collectStock(nativeStockOmxLaunchContext('/host/workspace', spec), spec)).rejects.toMatchObject({ reason: 'host_evidence_stock_process_identity' });
      expect(warning.mock.calls).toEqual([['[native stock OMX metadata] host_evidence_stock_process_identity']]);
    } finally { warning.mockRestore(); }
  });

  it('collects stock OMX metadata through its isolated wrapper without starting a turn', async () => {
    const methods: string[] = [];
    const fixture = source('omx', methods);
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/probe-1', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext('/host/workspace', spec);
    const result = await fixture.evidence.collectStock(context, spec);

    expect(methods).toEqual(['initialize', 'experimentalFeature/list', 'hooks/list', 'skills/list', 'config/read', 'account/read']);
    expect(methods).not.toContain('thread/start');
    expect(methods).not.toContain('turn/start');
    expect(result.configuredProgram.path).toBe('/host/bin/omx');
    expect(JSON.stringify(result.context.profile)).not.toContain('/host/rac/state/omx/probe-1');
    expect(result.dependencies.adapterLaunch).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'stock-codex-configured-path', value: '/host/bin/codex' })]));
    expect(fixture.hostInspector.inspectProcess).toHaveBeenCalledTimes(2);
    expect(fixture.hostInspector.inspectProcess).toHaveBeenLastCalledWith(expect.objectContaining({ pid: 4000, startTime: '555' }), '/host/bin/omx', { kind: 'omx', codexProgram: '/host/bin/codex', omxRoot: '/host/rac/state/omx/probe-1' });
    expect(fixture.holder.value.openHolderWindow).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^stock-compatibility-/u), expect.objectContaining({ kind: 'omx', program: '/usr/bin/env', diagnostic: true, stockOmxHolder: { stateRoot: '/host/rac/state/omx/probe-1/.omx/state' } }));
    expect(fixture.stockCapture.baseline).toHaveBeenCalledWith({
      stateRoot: '/host/rac/state/omx/probe-1/.omx/state', workspace: '/host/workspace',
      wrapperPid: 4000, wrapperStartTime: '555', childPid: 4001, childStartTime: '777',
    });
    expect(fixture.retireStockCreator).toHaveBeenCalledWith({
      schema: 'rac-stock-omx-holder-control/v1', socket: '/private/c-metadata.sock',
      stateRoot: '/host/rac/state/omx/probe-1/.omx/state', generation: 'metadata-generation',
    }, {
      stateRoot: '/host/rac/state/omx/probe-1/.omx/state', ownerId: 'metadata-prelaunch',
      wrapper: { pid: 4000, startTime: '555', bootId, uid: 1000 },
      child: { pid: 4001, startTime: '777', bootId, uid: 1000 },
    });
    expect(fixture.retireStockCreator.mock.invocationCallOrder[0]).toBeLessThan(fixture.holder.closeHolder.mock.invocationCallOrder[0]!);
    expect(fixture.holder.closeHolder).toHaveBeenCalledOnce();
    expect(fixture.evidence.stockInitializeProtocolMismatch({ serverInfo: { name: 'codex', version: '999.0.0' } })).toBeUndefined();
    expect(fixture.evidence.stockInitializeProtocolMismatch({ serverInfo: { name: 'codex', version: '999.0.0' }, userAgent: 'changed' })).toBe('user_agent');
    expect(fixture.evidence.stockInitializeProtocolMismatch({ serverInfo: { name: 'codex', version: '999.0.0' }, futureField: true })).toBe('other_fields');
  });

  // a missing resource policy must fail before untrusted metadata can run
  it('refuses managed metadata before launch when its fixed resource policy source is missing', async () => {
    const checkout = await mkdtemp(join(tmpdir(), 'rac-metadata-policy-'));
    const holder = windows();
    const hostInspector = inspector();
    hostInspector.pinManagedStock = vi.fn(async () => ({ program: immutableProgram, node: runtime.node, cache: immutableCache }));
    const configured = managedConfigs();
    const spec = nativeStockOmxProcessSpec(configured, { omxRoot: '/host/rac/state/omx/probe-1', hostCheckout: '/host/rac' });
    try {
      await mkdir(join(checkout, 'scripts'));
      await writeFile(join(checkout, 'scripts/rac-managed-omx-metadata.py'), '# fixed metadata fixture\n');
      const evidence = new NativeCodexHostEvidence(holder.value, configured, { runtime, inspector: hostInspector,
        stockContainedEnvironment: true, stockMetadataCheckout: checkout });
      await expect(evidence.collectManagedStock(nativeStockOmxLaunchContext('/host/workspace', spec), spec)).rejects.toThrow('native stock OMX metadata unavailable');
      expect(holder.value.openHolderWindow).not.toHaveBeenCalled();
    } finally { await rm(checkout, { recursive: true, force: true }); }
  });

  // compare the real metadata projection against each independent managed enrollment check
  it.each(['ready', 'profile alias', 'stale cache', 'project marketplace', 'missing stopper', 'wrong wrapper version'])('checks managed OMX metadata with %s', async scenario => {
    const cwd = '/host/workspace';
    const profile = '/home/ansel/.codex';
    const marketplace = '/host/managed/current/lib/node_modules/oh-my-codex';
    const version = '9.9.9';
    const cache = join(profile, 'plugins/cache/oh-my-codex-local/oh-my-codex', version);
    const program = join(marketplace, 'dist/cli/omx.js');
    const configured = managedConfigs();
    const selected = nativeStockOmxProcessSpec(configured,
      { omxRoot: '/host/rac/state/omx/probe-1', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext(cwd, selected);
    const plugin = 'oh-my-codex@oh-my-codex-local';
    const command = 'initialize stock';
    const stopper = selected.stockOmx.bootstrapStopper.command;
    const flags = '/<session-flags>/config.toml';
    const declaration = { async: false, command, timeout: 600, type: 'command' };
    const hook = { enabled: true, trustStatus: 'trusted', handlerType: 'command', isManaged: false, async: false };
    const hooks = [
      { ...hook, key: `${plugin}:hooks/hooks.json:session_start:0:0`, eventName: 'sessionStart', source: 'plugin', pluginId: plugin, sourcePath: join(cache, 'hooks/hooks.json'),
        currentHash: `sha256:${compatibilityDigest({ event_name: 'session_start', hooks: [declaration] })}/sha256:${'a'.repeat(64)}`, command, timeoutSec: 600, displayOrder: 1 },
      { ...hook, key: `${plugin}:hooks/hooks.json:user_prompt_submit:0:0`, eventName: 'userPromptSubmit', source: 'plugin', pluginId: plugin, sourcePath: join(cache, 'hooks/hooks.json'),
        currentHash: `sha256:${'b'.repeat(64)}`, command: 'stock prompt hook', timeoutSec: 600, displayOrder: 2 }
    ];
    const stopRow = { ...hook, key: `${flags}:session_start:0:0`, eventName: 'sessionStart', source: 'sessionFlags', sourcePath: flags, displayOrder: 0, command: stopper,
      timeoutSec: 10, matcher: 'startup|resume|clear', currentHash: `sha256:${compatibilityDigest({ event_name: 'session_start', matcher: 'startup|resume|clear',
        hooks: [{ async: false, command: stopper, onFailure: 'block', timeout: 10, type: 'command' }] })}` };
    const layer = { name: scenario === 'project marketplace' ? { type: 'project', file: join(cwd, '.codex/config.toml') } : { type: 'user', file: join(profile, 'config.toml') }, version: 'fixture' };
    const methods: string[] = [];
    const fixture = source('omx', methods, undefined, 'trusted', {
      'hooks/list': { data: [{ cwd, errors: [], warnings: [], hooks: scenario === 'missing stopper' ? hooks : [stopRow, ...hooks] }] },
      'skills/list': { data: [{ skills: [{ name: 'oh-my-codex:deep-interview', enabled: true, path: join(cache, 'skills/deep-interview/SKILL.md') }] }] },
      'config/read': { config: { marketplaces: { 'oh-my-codex-local': { source: marketplace, source_type: 'local' } }, plugins: { [plugin]: { enabled: true } } },
        layers: [layer], origins: { 'marketplaces.oh-my-codex-local.source': layer, 'marketplaces.oh-my-codex-local.source_type': layer, [`plugins.${plugin}.enabled`]: layer } }
    }, true, configured);
    const inspect = vi.mocked(fixture.hostInspector.inspectProcess).getMockImplementation()!;
    fixture.hostInspector.omxToolingHooks = vi.fn(async () => scenario === 'stale cache' ? undefined : { root: cache, identity: 'd'.repeat(64),
      manifest: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } } });
    vi.mocked(fixture.hostInspector.inspectProcess).mockImplementation(async (...args) => {
      const process = await inspect(...args);
      return { ...process, canonicalCodexHome: scenario === 'profile alias' ? '/aliased/profile' : profile,
        stockOmx: { ...process.stockOmx!, toolingVersion: scenario === 'wrong wrapper version' ? '9.9.8' : version } };
    });
    // every branch must retire the disposable observer without native thread or config writes
    if (scenario === 'ready') {
      await expect(fixture.evidence.collectManagedStock(context, selected)).resolves.toMatchObject({ version, observation: { diagnostics: { omxVersion: version } } });
      expect(fixture.hostInspector.omxToolingHooks).toHaveBeenCalledWith(program, cache, cwd, marketplace);
      expect(fixture.holder.value.openHolderWindow).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
        args: expect.arrayContaining(['/usr/bin/python3', expect.stringContaining('landlock'), runtime.node, immutableProgram, 'XDG_CACHE_HOME=' + immutableCache])
      }));
      expect(fixture.hostInspector.inspectProcess).toHaveBeenCalledWith(expect.anything(), program, expect.objectContaining({
        managed: { program: immutableProgram, node: runtime.node, cache: immutableCache }, scopedMetadata: true
      }));
    } else await expect(fixture.evidence.collectManagedStock(context, selected)).rejects.toThrow('native stock OMX metadata unavailable');
    expect(methods).not.toContain('thread/start');
    expect(methods).not.toContain('config/batchWrite');
    expect(fixture.retireStockCreator).toHaveBeenCalledOnce();
    expect(fixture.holder.closeHolder).toHaveBeenCalledOnce();
  });

  // prove the incumbent broker sends only authorized leaf edits and checks exact readback
  it.each(['ready', 'fence lost', 'native cas stale', 'unrelated readback', 'wrong release'])('brokers managed plugin trust with %s', async scenario => {
    const cwd = '/host/workspace';
    const profile = '/home/ansel/.codex';
    const plugin = 'oh-my-codex@oh-my-codex-local';
    const marketplace = managedRoot + '/current/lib/node_modules/oh-my-codex';
    const root = join(profile, 'plugins/cache/oh-my-codex-local/oh-my-codex/9.9.9');
    const key = plugin + ':hooks/hooks.json:session_start:0:0';
    const sourcePath = join(root, 'hooks/hooks.json');
    const declaration = { async: false, command: 'initialize stock', timeout: 600, type: 'command' };
    const declarationHash = 'sha256:' + compatibilityDigest({ event_name: 'session_start', hooks: [declaration] });
    const contentHash = 'sha256:' + 'a'.repeat(64);
    const currentHash = declarationHash + '/' + contentHash;
    let version = 'reviewed';
    let authorized = true;
    let written = false;
    const row = { enabled: true, handlerType: 'command', isManaged: false, async: false, key, eventName: 'sessionStart',
      source: 'plugin', pluginId: plugin, sourcePath, currentHash, command: declaration.command, timeoutSec: 600, displayOrder: 1 };
    const config = { marketplaces: { 'oh-my-codex-local': { source: marketplace, source_type: 'local' } }, plugins: { [plugin]: { enabled: true } } };
    const methods: string[] = [];
    const commit = vi.fn(async (params: unknown) => {
      expect(params).toEqual({ filePath: join(profile, 'config.toml'), expectedVersion: 'reviewed', reloadUserConfig: true,
        edits: [{ keyPath: 'hooks.state.' + JSON.stringify(key) + '.trusted_hash', value: declarationHash, mergeStrategy: 'replace' },
          { keyPath: 'hooks.state.' + JSON.stringify(key) + '.trusted_content_hash', value: contentHash, mergeStrategy: 'replace' }] });
      if (version !== 'reviewed') throw Error('simulated native cas conflict');
      version = 'committed';
      written = true;
      return { status: 'ok', version, filePath: join(profile, 'config.toml') };
    });
    const configured = managedConfigs();
    const fixture = source('codex', methods, undefined, 'trusted', {
      'hooks/list': () => ({ data: [{ cwd, errors: [], warnings: [], hooks: [{ ...row, trustStatus: written ? 'trusted' : 'modified' }] }] }),
      'config/read': () => {
        const user = { ...config, hooks: { state: { [key]: { enabled: true,
          ...(written ? { trusted_hash: declarationHash, trusted_content_hash: contentHash } : {}) } } },
          ...(written && scenario === 'unrelated readback' ? { unrelated: true } : {}) };
        const layer = { name: { type: 'user', file: join(profile, 'config.toml') }, version, config: user };
        return { config, layers: [layer], origins: {
          'marketplaces.oh-my-codex-local.source': layer, 'marketplaces.oh-my-codex-local.source_type': layer, [`plugins.${plugin}.enabled`]: layer
        } };
      },
      'config/batchWrite': commit
    }, true, configured);
    const inspect = vi.mocked(fixture.hostInspector.inspectProcess).getMockImplementation()!;
    vi.mocked(fixture.hostInspector.inspectProcess).mockImplementation(async (...args) => ({ ...await inspect(...args), canonicalCodexHome: profile }));
    fixture.hostInspector.omxToolingHooks = vi.fn(async () => ({ root, identity: 'd'.repeat(64),
      manifest: { hooks: { SessionStart: [{ hooks: [declaration] }] } } }));
    const arm = vi.fn(async (selection: Readonly<Record<string, string>>) => {
      expect(selection).toEqual({ [key]: currentHash });
      expect(commit).not.toHaveBeenCalled();
      if (scenario === 'fence lost') authorized = false;
      if (scenario === 'native cas stale') version = 'external writer';
      return true;
    });
    const spec = nativeStockOmxProcessSpec(configured, { omxRoot: '/host/rac/state/omx/trust', hostCheckout: '/host/rac' });
    const operation = fixture.evidence.trustManagedStockTools(nativeStockOmxLaunchContext(cwd, spec), spec,
      scenario === 'wrong release' ? selectedProgram : immutableProgram, () => authorized, arm);
    // native cas failures and lost authorization cannot be promoted to qualification
    if (scenario === 'fence lost' || scenario === 'native cas stale') await expect(operation).rejects.toThrow();
    else await expect(operation).resolves.toBe(scenario === 'ready');
    expect(commit).toHaveBeenCalledTimes(['ready', 'native cas stale', 'unrelated readback'].includes(scenario) ? 1 : 0);
    expect(methods.every(method => ['initialize', 'hooks/list', 'config/read', 'config/batchWrite'].includes(method))).toBe(true);
    if (scenario === 'wrong release') expect(fixture.holder.value.openHolderWindow).not.toHaveBeenCalled();
    else expect(fixture.holder.value.openHolderWindow).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      kind: 'codex', args: expect.arrayContaining(['/host/bin/codex', 'app-server'])
    }));
  });

  it('normalizes only the source-proved terminal presentation token in initialize User-Agent evidence', async () => {
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/probe-user-agent', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext('/host/workspace', spec);
    const base = { codexHome: '/home/ansel/.codex', platformFamily: 'unix', platformOs: 'linux' };
    const first = source('omx', [], windows(), 'trusted', { initialize: { ...base, userAgent: 'remote-agent-console/999.0.0 (Ubuntu 24.04; x86_64) tmux/3.4 (remote-agent-console; 1.0.0)' } });
    const second = source('omx', [], windows(), 'trusted', { initialize: { ...base, userAgent: 'remote-agent-console/999.0.0 (Ubuntu 24.04; x86_64) unknown (remote-agent-console; 1.0.0)' } });

    const [left, right] = await Promise.all([first.evidence.collectStock(context, spec), second.evidence.collectStock(context, spec)]);
    expect(left.dependencies.appServerProtocol).toEqual(right.dependencies.appServerProtocol);
    expect(first.evidence.stockInitializeProtocolMismatch({ ...base, userAgent: 'remote-agent-console/999.0.0 (Ubuntu 24.04; x86_64) unknown (remote-agent-console; 1.0.0)' })).toBe('user_agent');
  });

  it('normalizes only OMX generated session instruction coordinates across fresh stock wrappers', async () => {
    let generation = 0;
    const overrides: Record<string, unknown> = {};
    // each OMX wrapper generates a fresh launch id below the same isolated root
    Object.defineProperty(overrides, 'config/read', { enumerable: true, get: () => {
      generation += 1;
      const instructions = `/host/rac/state/omx/stable-session-flags/.omx/state/sessions/omx-170000000000${generation}-aaaaaa/AGENTS.md`;
      const version = `native-${generation}`;
      const layer = { hooks: { SessionStart: [{ command: '/fixed/stopper' }] }, model_instructions_file: instructions };
      return {
        config: { model: 'native-default-model', ...layer },
        origins: {
          hooks: { name: { type: 'sessionFlags' }, version },
          model_instructions_file: { name: { type: 'sessionFlags' }, version },
          model: { name: { type: 'user', file: '/home/ansel/.codex/config.toml' }, version: 'user-version' },
        },
        layers: [
          { config: { model: 'native-default-model' }, name: { type: 'user', file: '/home/ansel/.codex/config.toml' }, version: 'user-version' },
          { config: layer, name: { type: 'sessionFlags' }, version },
        ],
      };
    } });
    const fixture = source('omx', [], windows(), 'trusted', overrides);
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/stable-session-flags', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext('/host/workspace', spec);

    const first = await fixture.evidence.collectStock(context, spec);
    const second = await fixture.evidence.collectStock(context, spec);

    expect(second.dependencies.appServerSchema).toEqual(first.dependencies.appServerSchema);
    expect(second.context.configLayers).toEqual(first.context.configLayers);
    expect(second.context.projectTrust).toEqual(first.context.projectTrust);
  });

  it('retains native config versions when no generated OMX instruction coordinate changed', async () => {
    let generation = 0;
    const overrides: Record<string, unknown> = {};
    // native versions are stable fingerprints and remain compatibility inputs
    Object.defineProperty(overrides, 'config/read', { enumerable: true, get: () => ({
      config: { model: 'native-default-model' },
      origins: { model: { name: { type: 'user', file: '/home/ansel/.codex/config.toml' }, version: `user-${++generation}` } },
      layers: [{ config: { model: 'native-default-model' }, name: { type: 'user', file: '/home/ansel/.codex/config.toml' }, version: `user-${generation}` }],
    }) });
    const fixture = source('omx', [], windows(), 'trusted', overrides);
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/native-versions', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext('/host/workspace', spec);

    const first = await fixture.evidence.collectStock(context, spec);
    const second = await fixture.evidence.collectStock(context, spec);

    expect(second.context.configLayers).not.toEqual(first.context.configLayers);
  });

  it('invalidates stock compatibility when generated session instruction bytes change', async () => {
    let generation = 0;
    const overrides: Record<string, unknown> = {};
    // only the launch coordinate varies in native config while captured guidance bytes change too
    Object.defineProperty(overrides, 'config/read', { enumerable: true, get: () => {
      generation += 1;
      const instructions = `/host/rac/state/omx/instruction-content/.omx/state/sessions/omx-170000000000${generation}-cccccc/AGENTS.md`;
      const version = `native-${generation}`;
      return {
        config: { model_instructions_file: instructions },
        origins: { model_instructions_file: { name: { type: 'sessionFlags' }, version } },
        layers: [{ config: { model_instructions_file: instructions }, name: { type: 'sessionFlags' }, version }],
      };
    } });
    const fixture = source('omx', [], windows(), 'trusted', overrides);
    let artifactGeneration = 0;
    vi.mocked(fixture.hostInspector.inspectArtifacts).mockImplementation(async (required, optional, trees) => {
      artifactGeneration += 1;
      // independently captured instruction content, not its generated path, owns this difference
      const generatedInstructions = (path: string): boolean => path.includes('/.omx/state/sessions/');
      const make = (path: string): NativeCodexArtifactEvidence => ({ path, bytes: 50, contentSha256: createDigest(generatedInstructions(path) ? `raw-${artifactGeneration}` : path),
        ...(generatedInstructions(path) ? { normalizedSessionInstructions: { bytes: 70, contentSha256: createDigest(`instructions-${artifactGeneration}`) } } : {}) });
      return { files: required.map(make), absent: [...optional], trees: trees.map(make) };
    });
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/instruction-content', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext('/host/workspace', spec);

    const first = await fixture.evidence.collectStock(context, spec);
    const second = await fixture.evidence.collectStock(context, spec);

    expect(second.context.configLayers).not.toEqual(first.context.configLayers);
  });

  it.each(['duplicate-layer', 'origin-version'] as const)('fails closed for ambiguous OMX instruction provenance: %s', async ambiguity => {
    let generation = 0;
    const overrides: Record<string, unknown> = {};
    // ambiguous layer ownership must never be projected into reusable evidence
    Object.defineProperty(overrides, 'config/read', { enumerable: true, get: () => {
      generation += 1;
      const instructions = `/host/rac/state/omx/ambiguous/.omx/state/sessions/omx-170000000000${generation}-bbbbbb/AGENTS.md`;
      const version = `native-${generation}`;
      const sessionLayer = { config: { model_instructions_file: instructions }, name: { type: 'sessionFlags' }, version };
      return {
        config: { model_instructions_file: instructions },
        origins: { model_instructions_file: { name: { type: 'sessionFlags' }, version: ambiguity === 'origin-version' ? `other-${generation}` : version } },
        layers: ambiguity === 'duplicate-layer' ? [sessionLayer, { ...sessionLayer }] : [sessionLayer],
      };
    } });
    const fixture = source('omx', [], windows(), 'trusted', overrides);
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/ambiguous', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext('/host/workspace', spec);

    const first = await fixture.evidence.collectStock(context, spec);
    const second = await fixture.evidence.collectStock(context, spec);

    expect(second.context.configLayers).not.toEqual(first.context.configLayers);
  });

  it('leaves a metadata-only stock pane intact when graceful retirement is unproved', async () => {
    const fixture = source('omx', []);
    fixture.retireStockCreator.mockResolvedValueOnce(undefined);
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/probe-unproved', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext('/host/workspace', spec);

    await expect(fixture.evidence.collectStock(context, spec)).rejects.toMatchObject({
      code: 'compatibility_probe_unavailable', reason: 'host_evidence_stock_retirement',
    } satisfies Partial<NativeCodexHostEvidenceError>);
    expect(fixture.holder.closeHolder).not.toHaveBeenCalled();
  });

  it('never retires or closes a stock pane without a frozen preLaunch baseline', async () => {
    const fixture = source('omx', []);
    fixture.stockCapture.baseline.mockRejectedValueOnce(new Error('missing preLaunch evidence'));
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/probe-no-baseline', hostCheckout: '/host/rac' });
    const context = nativeStockOmxLaunchContext('/host/workspace', spec);

    await expect(fixture.evidence.collectStock(context, spec)).rejects.toMatchObject({
      code: 'compatibility_probe_unavailable', reason: 'host_evidence_stock_prelaunch_baseline',
    } satisfies Partial<NativeCodexHostEvidenceError>);
    expect(fixture.retireStockCreator).not.toHaveBeenCalled();
    expect(fixture.holder.closeHolder).not.toHaveBeenCalled();
  });

  // initial discovery and retained display versions must prove the same optional capabilities
  it.each([
    { serverInfo: { version: '999.0.0' } },
    { userAgent: 'remote-agent-console/0.174.0 (Ubuntu 26.4.0; x86_64) unknown (remote-agent-console; 1.0.0)' },
    { version: '0.174.0 (Ubuntu 26.4.0; x86_64) unknown (remote-agent-console; 1.0.0)' },
    { version: '999.0.0 (Ubuntu 24.04; x86_64) tmux/3.4 (remote-agent-console; 1.0.0)' },
    { version: '0.174.0-alpha.1+build.2' },
    { version: '0.174.0-alpha.1+build.2 (Linux 7.0; aarch64) unknown (remote-agent-console; 2.0.0)' },
  ])('discovers optional stable capabilities without a version ceiling or write probe: %j', async initialized => {
    const fixture = source('codex', []);
    const methods: string[] = [];
    const capabilities = await fixture.evidence.featureCapabilities(initialized, '/host/workspace', async method => {
      methods.push(method);
      if (method === 'model/list') return { data: [{ id: 'gpt-test' }], nextCursor: null };
      if (method === 'skills/list') return { data: [{ cwd: '/host/workspace', errors: [], skills: [{ name: 'repo-skill', path: '/host/workspace/SKILL.md', enabled: true }] }] };
      if (method === 'config/read') return { config: { mcp_servers: { local: { enabled: true, command: '/private/server' } } }, origins: {}, layers: [{ config: {}, name: { type: 'project', dotCodexFolder: '/host/workspace/.codex' }, version: '1' }] };
      if (method === 'hooks/list') return { data: [{ cwd: '/host/workspace', errors: [], warnings: [], hooks: [{ eventName: 'sessionStart', source: 'plugin', trustStatus: 'trusted', enabled: true, command: '/private/hook' }] }] };
      if (method === 'plugin/list') return { marketplaces: [{ name: 'local', plugins: [{ name: 'oh-my-codex', installed: true, enabled: true, localVersion: '9.9.9', path: '/private/plugin' }] }] };
      if (method === 'account/rateLimits/read') return { accountId: 'private-account', rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_900_000_000 }, secondary: null } };
      if (method === 'thread/list') return { data: [{ id: '019b-thread', cwd: '/host/workspace', parentThreadId: null, status: { type: 'notLoaded' }, source: 'appServer' }], nextCursor: null };
      if (method === 'experimentalFeature/list') return { data: [{ name: 'native_feature', stage: 'beta', enabled: true, defaultEnabled: false }], nextCursor: null };
      if (method === 'collaborationMode/list') return { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' }] };
      throw new Error('unexpected optional method');
    });

    expect(methods).toEqual(['model/list', 'skills/list', 'config/read', 'hooks/list', 'plugin/list', 'account/rateLimits/read', 'thread/list', 'experimentalFeature/list', 'collaborationMode/list']);
    expect(capabilities).toEqual({ modelList: true, skillsList: true, skillsTypedInput: true, threadSetName: true, threadCompactStart: true, threadGoalGet: true, threadGoalSet: true, threadGoalClear: true, threadFork: true, turnStartModel: true, turnStartServiceTier: true, turnSteer: true, nativeWarningsRead: true, nativeDebugConfigRead: true, nativeMcpRead: true, nativePluginsRead: true, nativeUsageRead: true, nativeHooksRead: true, nativeAppsRead: false, nativeChildrenRead: true, nativeFeatureRead: true, stockConfigSummaryStage: true, stockThreadSettingsUpdate: true, stockPermissionsRead: true, stockImportPreview: true, stockAccountRead: true, stockSandboxReadiness: true, stockRuntimeRead: true, stockFeedbackPreview: true, collaborationModeList: true, turnStartCollaborationMode: true });
  });

  // a valid live read catalog cannot promote a malformed or below-floor runtime label
  it.each([
    { version: '0.173.999' },
    { version: '0.173.999 (Ubuntu 26.4.0; x86_64) unknown (remote-agent-console; 999.0.0)' },
    { version: 'unknown (Ubuntu 26.4.0; x86_64) unknown (remote-agent-console; 999.0.0)' },
    { version: 'unknown/999.0.0' },
    { version: '0.174.0garbage (Ubuntu 26.4.0; x86_64) unknown (remote-agent-console; 1.0.0)' },
    { version: '0.174.0 (remote-agent-console; 999.0.0)' },
    { version: '0.174.0 invalid suffix' },
    { version: '0.174.0- malformed prerelease' },
    { version: '0.174.0-alpha..1 (Ubuntu 26.4.0; x86_64) unknown (remote-agent-console; 999.0.0)' },
    { version: '0.174.0+ (Ubuntu 26.4.0; x86_64) unknown (remote-agent-console; 999.0.0)' },
    { version: ' 0.174.0' },
    { version: '0.174.0\n(remote-agent-console; 1.0.0)' },
    { userAgent: 'remote-agent-console/unknown (Ubuntu 26.4.0; x86_64) tmux/999.0.0 (remote-agent-console; 1.0.0)' },
    { userAgent: 'remote-agent-console/0.173.999 (Ubuntu 26.4.0; x86_64) tmux/999.0.0 (remote-agent-console; 999.0.0)' },
    { version: 'unknown', userAgent: 'remote-agent-console/999.0.0' },
  ])('does not grant stable capabilities from malformed or old retained versions: %j', async initialized => {
    const fixture = source('codex', []);
    const capabilities = await fixture.evidence.featureCapabilities(initialized, '/host/workspace', async method => {
      // valid read responses remain available independent of the version floor
      if (method === 'model/list') return { data: [{ id: 'gpt-test' }], nextCursor: null };
      if (method === 'skills/list') return { data: [{ cwd: '/host/workspace', errors: [], skills: [{ name: 'oh-my-codex:deep-interview', path: '/host/workspace/SKILL.md', enabled: true }] }] };
      if (method === 'config/read') return { config: {}, origins: {}, layers: [] };
      if (method === 'collaborationMode/list') return { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' }] };
      throw new Error('unavailable');
    });
    expect(capabilities).toMatchObject({ modelList: true, skillsList: true, skillsTypedInput: false, threadSetName: false, threadCompactStart: false, threadGoalGet: false, threadGoalSet: false, threadGoalClear: false, threadFork: false, turnStartModel: false, turnStartServiceTier: false, turnSteer: false, nativeWarningsRead: false, nativeDebugConfigRead: true, nativeMcpRead: true, collaborationModeList: true, turnStartCollaborationMode: false });
    expect(capabilities).not.toHaveProperty('stockThreadSettingsUpdate');
  });

  it('keeps malformed optional rows false without affecting mandatory discovery', async () => {
    const fixture = source('codex', []);
    const capabilities = await fixture.evidence.featureCapabilities({ version: 'unknown-newer' }, '/host/workspace', async method => method === 'model/list' ? { data: [{ future: true }] } : { data: [{ cwd: '/host/workspace', errors: [{ message: 'bad skill' }], skills: [] }] });

    expect(capabilities).toEqual({ modelList: false, skillsList: false, skillsTypedInput: false, threadSetName: false, threadCompactStart: false, threadGoalGet: false, threadGoalSet: false, threadGoalClear: false, threadFork: false, turnStartModel: false, turnStartServiceTier: false, turnSteer: false, nativeWarningsRead: false, nativeDebugConfigRead: false, nativeMcpRead: false, nativePluginsRead: false, nativeUsageRead: false, nativeHooksRead: false, nativeAppsRead: false, nativeChildrenRead: false, nativeFeatureRead: false, collaborationModeList: false, turnStartCollaborationMode: false });
  });

  // unknown version labels do not suppress proved read metadata or imply write capabilities
  it('negotiates bounded config and hook reads independently of the runtime version', async () => {
    const fixture = source('codex', []);
    const capabilities = await fixture.evidence.featureCapabilities({ version: 'future-release' }, '/host/workspace', async method => {
      if (method === 'config/read') return { config: { model: 'native-default-model' }, layers: [], origins: {} };
      if (method === 'hooks/list') return { data: [{ cwd: '/host/workspace', errors: [], warnings: [], hooks: [] }] };
      throw new Error('unavailable');
    });
    expect(capabilities).toMatchObject({ nativeDebugConfigRead: true, nativeMcpRead: true, nativeHooksRead: true, threadGoalSet: false, turnSteer: false });
  });

  // exercise the actual bounded host tree inspector on a private tmux socket
  it('projects only the optional stock codebase inventory and preserves other generated instructions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-instruction-map-'));
    const socket = join(root, 'default');
    const tmux = process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    const map = '\n\n**Codebase Map:**\n  src/hooks/: agents-overlay, codebase-map, session\n  apps/: server, web...';
    const cases = [
      { optional: '', compaction: 'keep required guidance' },
      { optional: map, compaction: 'keep required guidance' },
      { optional: '\n\n**Codebase Map:**\nfree-form instruction text', compaction: 'keep required guidance' },
      { optional: map, compaction: 'different required guidance' },
      { optional: map + map, compaction: 'keep required guidance' },
    ];
    const paths: string[] = [];
    try {
      // write synthetic stock runtime blocks with distinct native session ids
      for (const [index, entry] of cases.entries()) {
        const id = `omx-123456789012${index}-abcdef`;
        const directory = join(root, id);
        await mkdir(directory);
        const path = join(directory, 'AGENTS.md');
        await writeFile(path, `<!-- OMX:RUNTIME:START -->\n<session_context>\n**Session:** ${id} | 2026-12-10T00:00:0${index}.000Z\n\n**Native Subagent Routing:**\nkeep exact routing${entry.optional}\n\n**Compaction Protocol:**\n${entry.compaction}\n</session_context>\n<!-- OMX:RUNTIME:END -->`);
        paths.push(path);
      }
      expect((await run(tmux, ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'native-map', 'sleep 60'])).code).toBe(0);
      const inspector = new TmuxNativeCodexHostInspector({ ...runtime, node: process.execPath }, { RAC_TMUX_BIN: tmux, RAC_HOST_TMUX_DIR: root });
      const result = await inspector.inspectArtifacts(paths, [], []);
      expect(result.files[0]?.contentSha256).not.toBe(result.files[1]?.contentSha256);
      expect(result.files[0]?.normalizedSessionInstructions).toEqual(result.files[1]?.normalizedSessionInstructions);
      expect(result.files[0]?.normalizedSessionInstructions).toBeDefined();
      // malformed maps, ambiguous duplicate sections and changed required guidance stay distinct
      for (const index of [2, 3, 4]) expect(result.files[index]?.normalizedSessionInstructions).not.toEqual(result.files[0]?.normalizedSessionInstructions);
    } finally {
      await run(tmux, ['-S', socket, 'kill-server']).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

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

  // inspect a real disposable package/cache copy and its independently pinned launcher
  it('rejects OMX tooling cache drift, foreign launcher records and project roots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-tooling-'));
    const socket = join(root, 'default');
    const tmux = process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    const packageRoot = join(root, 'npm/lib/node_modules/oh-my-codex');
    const program = join(packageRoot, 'dist/cli/omx.js');
    const installed = join(packageRoot, 'plugins/oh-my-codex');
    const cache = join(root, 'profile/plugins/cache/oh-my-codex-local/oh-my-codex/99.0.1');
    const workspace = join(root, 'workspace');
    try {
      await mkdir(workspace);
      await mkdir(join(packageRoot, 'dist/cli'), { recursive: true });
      await writeFile(program, '');
      await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'oh-my-codex', version: '99.0.1', bin: { omx: 'dist/cli/omx.js' } }));
      const manifest = { hooks: { SessionStart: [] } };
      // create matching bytes at both independently located artifact roots
      for (const path of [installed, cache]) {
        await mkdir(join(path, '.codex-plugin'), { recursive: true });
        await mkdir(join(path, 'hooks'));
        await writeFile(join(path, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'oh-my-codex', version: '99.0.1', hooks: './hooks/hooks.json' }));
        await writeFile(join(path, 'hooks/hooks.json'), JSON.stringify(manifest));
        await writeFile(join(path, 'hooks/codex-native-hook.mjs'), '');
      }
      const pin = join(cache, 'hooks/omx-command.json');
      await writeFile(pin, JSON.stringify({ command: process.execPath, argsPrefix: [program] }));
      expect((await run(tmux, ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'native-tooling', 'sleep 60'])).code).toBe(0);
      const host = new TmuxNativeCodexHostInspector({ ...runtime, node: process.execPath }, { RAC_HOST_TMUX_DIR: root, RAC_TMUX_BIN: tmux });
      await expect(host.omxToolingHooks(program, cache, workspace, packageRoot)).resolves.toMatchObject({ root: cache, manifest });
      await expect(host.omxToolingHooks(program, cache, root, packageRoot)).resolves.toBeUndefined();
      await expect(host.omxToolingHooks(program, cache, workspace, workspace)).resolves.toBeUndefined();
      await writeFile(pin, JSON.stringify({ command: process.execPath, argsPrefix: [join(workspace, 'untrusted.js')] }));
      await expect(host.omxToolingHooks(program, cache, workspace, packageRoot)).resolves.toBeUndefined();
      await writeFile(pin, JSON.stringify({ command: process.execPath, argsPrefix: [program] }));
      await writeFile(join(cache, 'hooks/codex-native-hook.mjs'), 'changed');
      await expect(host.omxToolingHooks(program, cache, workspace, packageRoot)).resolves.toBeUndefined();
      await unlink(join(cache, 'hooks/codex-native-hook.mjs'));
      await symlink(join(installed, 'hooks/codex-native-hook.mjs'), join(cache, 'hooks/codex-native-hook.mjs'));
      await expect(host.omxToolingHooks(program, cache, workspace, packageRoot)).resolves.toBeUndefined();
    } finally {
      await run(tmux, ['-S', socket, 'kill-server']).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // apply only generated and independently matched tooling rows, even in a mixed inventory
  it('auto-trusts exact RAC and OMX rows only, and refuses tooling drift before writing', async () => {
    const holder = windows();
    const host = inspector();
    const cache = '/home/ansel/.codex/plugins/cache/oh-my-codex-local/oh-my-codex/99.0.1';
    const plugin = 'oh-my-codex@oh-my-codex-local';
    const command = 'node "${PLUGIN_ROOT}/hooks/codex-native-hook.mjs"';
    const inspectTooling = vi.fn(async () => ({
      root: cache, manifest: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } },
      identity: '9'.repeat(64)
    }));
    host.omxToolingHooks = inspectTooling;
    const flags = '/<session-flags>/config.toml';
    // reproduce the sorted native declaration hashes independently of the matcher
    const digest = (handler: unknown) => `sha256:${createHash('sha256').update(JSON.stringify({ event_name: 'session_start', hooks: [handler] })).digest('hex')}`;
    const nativeRow = { eventName: 'sessionStart', enabled: true, isManaged: false, handlerType: 'command', async: false };
    const generated = { ...nativeRow, currentHash: digest({ additionalContextLimit: 1000, async: false, command: responseUrlSessionHookCommand, timeout: 5, type: 'command' }), key: `${flags}:session_start:1:0`, source: 'sessionFlags', sourcePath: flags, command: responseUrlSessionHookCommand, timeoutSec: 5, additionalContextLimit: 1000 };
    const installed = { ...nativeRow, currentHash: `${digest({ async: false, command, timeout: 600, type: 'command' })}/sha256:${'3'.repeat(64)}`, key: `${plugin}:hooks/hooks.json:session_start:0:0`, source: 'plugin', sourcePath: `${cache}/hooks/hooks.json`, pluginId: plugin, command, timeoutSec: 600 };
    const project = { ...generated, key: 'project:session_start:1:0', source: 'project', sourcePath: '/host/workspace/.codex/hooks.json' };
    const layer = { name: { type: 'user', file: '/home/ansel/.codex/config.toml' }, version: 'fixture-version' };
    const profileConfig = {
      config: { marketplaces: { 'oh-my-codex-local': { source_type: 'local', source: '/host/npm/lib/node_modules/oh-my-codex' } },
        plugins: { [plugin]: { enabled: true } } },
      layers: [layer],
      origins: { 'marketplaces.oh-my-codex-local.source_type': layer, 'marketplaces.oh-my-codex-local.source': layer, [`plugins.${plugin}.enabled`]: layer }
    };
    let trusted = new Set<string>();
    let observedInstalled = installed;
    // simulate metadata only with exact native acknowledgement and readback
    const request = vi.fn(async (method, params) => {
      // use the same profile coordinate that the holder independently proved
      if (method === 'initialize') return { codexHome: '/home/ansel/.codex' };
      // bind the effective marketplace to the installed profile rather than the workspace
      if (method === 'config/read') return profileConfig;
      // reflect exact successful writes while keeping the project row untrusted
      if (method === 'hooks/list') return { data: [{ cwd: '/host/workspace', warnings: [], errors: [], hooks: [generated, observedInstalled, project].map(hook => ({
        ...hook, trustStatus: trusted.has(hook.key) ? 'trusted' : hook === generated ? 'modified' : 'untrusted'
      })) }] };
      // enforce the existing exact native write shape
      if (method === 'config/batchWrite') {
        expect(params).toEqual({ edits: [{ keyPath: 'hooks.state', value: {
          [generated.key]: { trusted_hash: generated.currentHash }, [installed.key]: { trusted_hash: installed.currentHash }
        }, mergeStrategy: 'upsert' }], reloadUserConfig: true });
        trusted = new Set([generated.key, installed.key]);
        return { status: 'ok', version: '1', filePath: '/home/ansel/.codex/config.toml' };
      }
      throw new Error('metadata operation unexpectedly attempted a model or thread action');
    });
    const evidence = new NativeCodexHostEvidence(holder.value, configs, {
      runtime, inspector: host,
      connect: async () => ({ channel: {} as LineChannel, hello: { holder: 1, pid: 4000, startTime: '555', from: 0, dropped: 0 } }),
      client: () => ({ request, notify: vi.fn(), close: vi.fn() })
    });
    const context = nativeCodexLaunchContext('/host/workspace', nativeCodexProcessSpec(configs, 'codex', { responseOrigin: 'https://preview.example' }));
    await expect(evidence.trustToolingHooks('codex', context, () => false)).resolves.toBe(0);
    expect(request).not.toHaveBeenCalled();
    await expect(evidence.trustToolingHooks('codex', context, () => true)).resolves.toBe(2);
    expect(trusted.has(project.key)).toBe(false);
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'hooks/list', 'config/read', 'hooks/list', 'config/read', 'config/batchWrite', 'hooks/list']);
    // every envelope mismatch stays manual without a native write
    for (const change of [
      { async: true }, { timeoutSec: 30 }, { additionalContextLimit: 500 }, { statusMessage: 'Changed' },
      { currentHash: `${digest({ async: false, command, onFailure: 'block', timeout: 600, type: 'command' })}/sha256:${'3'.repeat(64)}` },
      { currentHash: `${digest({ async: false, command, includeWorkspaceRoots: true, timeout: 600, type: 'command' })}/sha256:${'3'.repeat(64)}` },
      { unknownExecutionField: true }
    ]) {
      observedInstalled = { ...installed, ...change };
      trusted = new Set([generated.key]);
      request.mockClear();
      await expect(evidence.trustToolingHooks('codex', context, () => true)).resolves.toBe(0);
      expect(request.mock.calls.some(([method]) => method === 'config/batchWrite')).toBe(false);
    }
    observedInstalled = installed;
    trusted.clear();
    request.mockClear();
    inspectTooling.mockResolvedValueOnce({ root: cache, manifest: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } }, identity: '8'.repeat(64) });
    await expect(evidence.trustToolingHooks('codex', context, () => true)).rejects.toMatchObject({ code: 'hook_trust_stale_review' });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'hooks/list', 'config/read', 'hooks/list', 'config/read']);
  });

  // a stock-generated HUD marker alone is not an inherited tmux control identity
  it('accepts only a child-owned direct OMX HUD marker without tmux or a leader pane', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-direct-marker-'));
    const socket = join(root, 'default');
    const packageRoot = join(root, 'npm/lib/node_modules/oh-my-codex');
    const wrapper = join(packageRoot, 'dist/cli/omx.cjs');
    const tmux = process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    await mkdir(join(packageRoot, 'dist/cli'), { recursive: true });
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'oh-my-codex', version: '99.1.2', bin: { omx: 'dist/cli/omx.cjs' } }));
    await writeFile(wrapper, `const {spawn}=require('node:child_process');const child=spawn('/usr/bin/python3',['-c','import time; time.sleep(60)','app-server','--listen','stdio://'],{env:{...process.env,OMX_TMUX_HUD_OWNER:'1'},stdio:['ignore','ignore','ignore']});child.once('spawn',()=>process.stdout.write('ready\\n'));process.stdin.on('end',()=>child.kill('SIGTERM'));process.stdin.resume();child.once('exit',()=>process.exit(0));`);
    try {
      expect((await run(tmux, ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'native-marker', 'sleep 60'])).code).toBe(0);
      const host = new TmuxNativeCodexHostInspector({ ...runtime, node: process.execPath }, { RAC_TMUX_BIN: tmux, RAC_HOST_TMUX_DIR: root });
      // exercise a harmless stock-shaped child tree through the actual host inspector
      for (const inherited of [false, true]) {
        const env = { HOME: root, CODEX_HOME: root, OMX_ROOT: root, OMX_STATE_ROOT: root, ...(inherited ? { OMX_TMUX_HUD_OWNER: '1' } : {}) };
        const child = spawn(process.execPath, [wrapper, '--direct', 'app-server', '--listen', 'stdio://'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
        const exited = once(child, 'exit');
        try {
          await once(child.stdout, 'data');
          const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
          const startTime = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u)[19];
          const check = host.inspectProcess({ pid: child.pid!, startTime }, wrapper, { kind: 'omx', codexProgram: process.execPath, omxRoot: root });
          // a marker already present in the wrapper cannot be mistaken for stock-generated evidence
          if (inherited) await expect(check).rejects.toThrow('native Codex host inspection unavailable');
          else await expect(check).resolves.toMatchObject({ outsideTmux: true, home: root, codexHome: root, stockOmx: { toolingVersion: '99.1.2' } });
        } finally {
          child.stdin.end();
          await exited;
        }
      }
    } finally {
      await run(tmux, ['-S', socket, 'kill-server']).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // the old executable remains provable while metadata insists on the selected generation
  it('retains exact old launch evidence after the managed selector changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-managed-retained-'));
    const socket = join(root, 'default');
    const tmux = process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    const entry = 'lib/node_modules/oh-my-codex/dist/cli/omx.js';
    const generations = ['a'.repeat(24), 'b'.repeat(24)];
    const current = join(root, 'current');
    const release = join(root, 'releases', generations[0]!);
    const original = join(release, entry);
    const configured = join(current, entry);
    try {
      for (const generation of generations) {
        const directory = join(root, 'releases', generation);
        await mkdir(join(directory, 'lib/node_modules/oh-my-codex/dist/cli'), { recursive: true });
        await mkdir(join(directory, 'cache'));
        await writeFile(join(directory, 'lib/node_modules/oh-my-codex/package.json'), JSON.stringify({ name: 'oh-my-codex', version: '9.9.9', bin: { omx: 'dist/cli/omx.js' } }));
        await writeFile(join(directory, entry), `const {spawn}=require('node:child_process');const child=spawn('/usr/bin/python3',['-c','import time; time.sleep(60)','app-server','--listen','stdio://'],{stdio:'ignore'});child.once('spawn',()=>process.stdout.write('ready\\n'));process.stdin.on('end',()=>child.kill('SIGTERM'));process.stdin.resume();child.once('exit',()=>process.exit(0));`);
      }
      await symlink('releases/' + generations[0], current);
      expect((await run(tmux, ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'native-retained', 'sleep 60'])).code).toBe(0);
      const host = new TmuxNativeCodexHostInspector({ ...runtime, node: process.execPath }, { RAC_HOST_TMUX_DIR: root, RAC_TMUX_BIN: tmux });
      const env = { HOME: root, CODEX_HOME: root, OMX_ROOT: root, OMX_STATE_ROOT: root, XDG_CACHE_HOME: join(release, 'cache') };
      const child = spawn(process.execPath, [original, '--direct', 'app-server', '--listen', 'stdio://'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      const exited = once(child, 'exit');
      try {
        await once(child.stdout, 'data');
        const stat = await readFile('/proc/' + child.pid + '/stat', 'utf8');
        const hello = { pid: child.pid!, startTime: stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u)[19] };
        const managedRoot = { root, node: process.execPath };
        const target = { kind: 'omx' as const, codexProgram: process.execPath, omxRoot: root, managedRoot };
        const baseline = await host.inspectProcess(hello, configured, target);
        await unlink(current);
        await symlink('releases/' + generations[1], current);
        await expect(host.inspectProcess(hello, configured, target)).resolves.toEqual(baseline);
        await expect(host.inspectProcess(hello, configured, { ...target,
          managed: { node: process.execPath, program: join(root, 'releases', generations[1]!, entry), cache: join(root, 'releases', generations[1]!, 'cache') }
        })).rejects.toThrow('native Codex host inspection unavailable');
      } finally {
        child.stdin.end();
        await exited;
      }
    } finally {
      await run(tmux, ['-S', socket, 'kill-server']).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // comparison-only version normalization must not rewrite diagnostic metadata
  it.each(['999.0.0', '0.174.0 (Ubuntu 26.4.0; x86_64) unknown (remote-agent-console; 1.0.0)'])('collects only metadata and exact host/module evidence: %s', async version => {
    const methods: string[] = [];
    const fixture = source('codex', methods, windows(), 'trusted', { initialize: { serverInfo: { name: 'codex', version } } });
    const spec = nativeCodexProcessSpec(configs, 'codex');
    const context = nativeCodexLaunchContext('/host/workspace', spec);
    const result = await fixture.evidence.collect('codex', context);

    expect(methods).toEqual(['initialize', 'experimentalFeature/list', 'config/read', 'account/read']);
    expect(methods).not.toContain('thread/start');
    expect(methods).not.toContain('turn/start');
    expect(result.bridgeIdentity).toBe(runtime.fingerprint);
    expect(result.runtime).toMatchObject({ discovery: 'proc-tree', pid: 4001, startTime: '777' });
    expect(Object.keys(result.dependencies).sort()).toEqual(nativeQuestionDependencyDimensions.filter(name => !name.startsWith('hostExecutable')).sort());
    expect(Object.keys(result.context).sort()).toEqual([...nativeQuestionContextDimensions].sort());
    expect(result.diagnostics).toEqual({ runtimeVersion: version });
    expect(fixture.readModule).toHaveBeenCalledWith('adapters/host-runtime');
    expect(fixture.readModule).toHaveBeenCalledWith('adapters/native-omx-hooks');
    expect(fixture.readModule).toHaveBeenCalledWith('transports/native-launch-error');
    expect(fixture.holder.closeHolder).toHaveBeenCalledOnce();
  });

  it('writes only an exact reviewed hook after current authorization and verifies same-profile readback', async () => {
    const methods: string[] = [];
    const holder = windows();
    const stockCapture = { baseline: vi.fn(async (scope: StockOmxHostCaptureScope) => stockBaseline(scope)) };
    const retireStockCreator = vi.fn(async (_endpoint: StockOmxHolderEndpoint, identity: StockOmxForkCreatorIdentity): Promise<StockOmxForkCreatorRetirement | undefined> => stockRetirement(identity));
    let trustStatus = 'modified';
    let writeFailure = false;
    const hook = () => ({
      key: 'plugin@1:hooks/hooks.json:session_start:0:0',
      currentHash: `sha256:${'1'.repeat(64)}/sha256:${'2'.repeat(64)}`,
      eventName: 'sessionStart',
      source: 'plugin',
      sourcePath: '/home/ansel/.codex/plugins/plugin/hooks/hooks.json',
      handlerType: 'command',
      command: 'node /home/ansel/.codex/plugins/plugin/hook.js',
      async: false,
      matcher: null,
      pluginId: 'plugin@1',
      displayOrder: 0,
      timeoutSec: 30,
      statusMessage: null,
      additionalContextLimit: null,
      enabled: true,
      isManaged: false,
      trustStatus
    });
    const evidence = new NativeCodexHostEvidence(holder.value, configs, {
      runtime,
      inspector: inspector(),
      connect: vi.fn(async () => ({ channel: {} as LineChannel, hello: { holder: 1, pid: 4000, startTime: '555', from: 0, dropped: 0 } })),
      client: () => ({
        request: async (method, params) => {
          methods.push(method);
          // identify the exact selected native profile during initialization
          if (method === 'initialize') return { serverInfo: { name: 'codex', version: '999.0.0' }, codexHome: '/home/ansel/.codex' };
          // return one complete current hook inventory
          if (method === 'hooks/list') return { data: [{ cwd: '/host/workspace', hooks: [hook()], warnings: [], errors: [] }] };
          // verify the narrow config mutation before emulating hot-reload
          if (method === 'config/batchWrite') {
            expect(params).toEqual({ edits: [{ keyPath: 'hooks.state', value: { 'plugin@1:hooks/hooks.json:session_start:0:0': { trusted_hash: `sha256:${'1'.repeat(64)}/sha256:${'2'.repeat(64)}` } }, mergeStrategy: 'upsert' }], reloadUserConfig: true });
            // emulate an ambiguous transport loss only after the dispatch was attempted
            if (writeFailure) throw new Error('connection lost after dispatch');
            trustStatus = 'trusted';
            return { status: 'ok', version: '1', filePath: '/home/ansel/.codex/config.toml', overriddenMetadata: null };
          }
          throw new Error('unexpected metadata method');
        },
        notify: vi.fn(),
        close: vi.fn()
      }),
      readModule: vi.fn(async path => Buffer.from(`module:${path}`)),
      stockCapture,
      retireStockCreator,
    });
    const context = nativeCodexLaunchContext('/host/workspace', nativeCodexProcessSpec(configs, 'omx'));
    const reviewed = await evidence.hookTrustSnapshot('omx', context);
    const authorize = vi.fn(() => { methods.push('authorize'); return true; });
    const after = await evidence.trustReviewedHooks('omx', context, reviewed, [reviewed.hooks[0]!.key], authorize);

    expect(after.hooks[0]?.trustStatus).toBe('trusted');
    expect(methods).toEqual(['initialize', 'hooks/list', 'initialize', 'hooks/list', 'authorize', 'config/batchWrite', 'hooks/list']);
    expect(authorize).toHaveBeenCalledOnce();
    expect(holder.closeHolder).toHaveBeenCalledTimes(2);
    expect(methods).not.toContain('thread/start');
    expect(methods).not.toContain('turn/start');

    trustStatus = 'modified';
    writeFailure = true;
    const secondReview = await evidence.hookTrustSnapshot('omx', context);
    await expect(evidence.trustReviewedHooks('omx', context, secondReview, [secondReview.hooks[0]!.key], () => true)).rejects.toMatchObject({ code: 'hook_trust_write_unverified', statusCode: 503 });
    expect(holder.closeHolder).toHaveBeenCalledTimes(4);

    writeFailure = false;
    const stockSpec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/hook-review', hostCheckout: '/host/rac' });
    const stockContext = nativeStockOmxLaunchContext('/host/workspace', stockSpec);
    const stockReviewed = await evidence.stockHookTrustSnapshot(stockContext, stockSpec);
    const stockAfter = await evidence.trustReviewedStockHooks(stockContext, stockSpec, stockReviewed, [stockReviewed.hooks[0]!.key], () => true);

    expect(stockAfter.hooks[0]?.trustStatus).toBe('trusted');
    expect(stockCapture.baseline).toHaveBeenCalledTimes(2);
    expect(retireStockCreator).toHaveBeenCalledTimes(2);
    expect(retireStockCreator.mock.invocationCallOrder[0]).toBeLessThan(holder.closeHolder.mock.invocationCallOrder[4]!);
    expect(holder.closeHolder).toHaveBeenCalledTimes(6);
    expect(holder.value.openHolderWindow).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^stock-hook-review-/u), expect.objectContaining({ stockOmxHolder: { stateRoot: '/host/rac/state/omx/hook-review/.omx/state' } }));

    retireStockCreator.mockResolvedValueOnce(undefined);
    await expect(evidence.stockHookTrustSnapshot(stockContext, stockSpec)).rejects.toMatchObject({ code: 'hook_trust_unavailable', statusCode: 503 });
    expect(holder.closeHolder).toHaveBeenCalledTimes(6);
  });

  it('hashes the selected OMX hook source, skill source, and distribution', async () => {
    const methods: string[] = [];
    const fixture = source('omx', methods);
    const spec = nativeCodexProcessSpec(configs, 'omx');
    const context = nativeCodexLaunchContext('/host/workspace', spec);
    const result = await fixture.evidence.collect('omx', context);

    expect(Object.keys(result.omx ?? {}).sort()).toEqual([...nativeQuestionOmxDimensions].sort());
    expect(result.omx?.hookSourcePath).toHaveLength(4);
    expect(result.omx?.skillSourcePath).toHaveLength(2);
    expect(result.omx?.pluginSource).toHaveLength(2);
    expect(result.diagnostics).toEqual({ runtimeVersion: '999.0.0', omxVersion: '9.9.9' });
    expect(fixture.hostInspector.inspectArtifacts).toHaveBeenCalledWith(
      expect.arrayContaining([runtime.holder, expect.stringContaining('/hooks/user-prompt.js'), expect.stringContaining('/hooks/session-start.js'), expect.stringContaining('/skills/deep-interview/SKILL.md')]),
      expect.any(Array),
      [expect.stringContaining('/oh-my-codex/9.9.9')]
    );
  });

  // a plugin update must be reviewed even when some other hooks are still trusted
  it.each(['modified', 'untrusted'])('explains %s OMX hooks during automatic admission', async trust => {
    const fixture = source('omx', [], windows(), trust);
    const context = nativeCodexLaunchContext('/host/workspace', nativeCodexProcessSpec(configs, 'omx'));
    const storeDirectory = await mkdtemp(join(tmpdir(), 'rac-hook-trust-'));
    try {
      const discovery = new NativeCodexManifestDiscovery({ evidence: fixture.evidence, identityKey: Buffer.alloc(32, 1), hostBridgeIdentity: runtime.fingerprint });
      const service = new NativeQuestionCompatibilityService({ storeDirectory, discovery });
      const expected = { state: 'unavailable', reason: 'omx_hook_trust_required' };
      await expect(service.readiness('omx', context)).resolves.toEqual(expected);
      await expect(service.prepareLaunch('omx', context)).resolves.toEqual({ state: 'refused', readiness: expected });
      expect(fixture.holder.closeHolder).toHaveBeenCalledTimes(2);
    } finally { await rm(storeDirectory, { recursive: true, force: true }); }
  });

  // stock activation also requires trusted lifecycle hooks supplied by launch settings
  it.each([['observer', 'modified'], ['stopper', 'untrusted']] as const)('requires review of a %s session flag before stock launch admission', async (role, initialTrust) => {
    const root = '/home/ansel/.codex/plugins/cache/openai/oh-my-codex/9.9.9';
    const cwd = '/host/workspace';
    const spec = nativeStockOmxProcessSpec(configs, { omxRoot: '/host/rac/state/omx/session-flag-trust', hostCheckout: '/host/rac', responseOrigin: 'https://workspace.example.test' });
    const context = nativeStockOmxLaunchContext(cwd, spec);
    const target = { source: 'sessionFlags', eventName: 'sessionStart', enabled: true, trustStatus: initialTrust as string };
    const trustedFlag = { ...target, trustStatus: 'trusted' };
    const overrides = { 'hooks/list': { data: [{ cwd, warnings: [], errors: [], hooks: [
      { source: 'plugin', pluginId: 'oh-my-codex@9.9.9', enabled: true, trustStatus: 'trusted', sourcePath: `${root}/hooks/user-prompt.js`, eventName: 'userPromptSubmit' },
      { source: 'plugin', pluginId: 'oh-my-codex@9.9.9', enabled: true, trustStatus: 'trusted', sourcePath: `${root}/hooks/session-start.js`, eventName: 'sessionStart' },
      ...(role === 'observer' ? [target, trustedFlag] : [trustedFlag, target]),
      { ...trustedFlag, trustStatus: 'untrusted', enabled: false },
    ] }] } };
    const methods: string[] = [];
    const fixture = source('omx', methods, windows(), 'trusted', overrides);
    const storeDirectory = await mkdtemp(join(tmpdir(), 'rac-stock-hook-trust-'));
    try {
      const discovery = new NativeCodexManifestDiscovery({
        evidence: { collect: async (_kind, selected) => await fixture.evidence.collectStock(selected, spec) },
        identityKey: Buffer.alloc(32, 1), hostBridgeIdentity: runtime.fingerprint,
      });
      const service = new NativeQuestionCompatibilityService({ storeDirectory, discovery });
      await expect(service.prepareLaunch('omx', context)).resolves.toEqual({
        state: 'refused', readiness: { state: 'unavailable', reason: 'omx_hook_trust_required' },
      });
      expect(fixture.holder.closeHolder).toHaveBeenCalledOnce();
      expect(fixture.retireStockCreator).toHaveBeenCalledOnce();

      fixture.retireStockCreator.mockResolvedValueOnce(undefined);
      await expect(service.prepareLaunch('omx', context)).resolves.toEqual({
        state: 'refused', readiness: { state: 'unavailable', reason: 'compatibility_probe_unavailable' },
      });
      expect(fixture.holder.closeHolder).toHaveBeenCalledOnce();

      target.trustStatus = 'trusted';
      await expect(service.prepareLaunch('omx', context)).resolves.toMatchObject({ state: 'admitted' });
      expect(methods).not.toContain('config/batchWrite');
      expect(methods).not.toContain('thread/start');
      expect(methods).not.toContain('turn/start');
    } finally { await rm(storeDirectory, { recursive: true, force: true }); }
  });

  // native question support must be proven even without the manual canary
  it.each([{ data: [] }, { data: [{ name: 'default_mode_request_user_input', enabled: false }] }])('refuses unavailable native input feature %#', async features => {
    const fixture = source('codex', [], windows(), 'trusted', { 'experimentalFeature/list': features });
    const context = nativeCodexLaunchContext('/host/workspace', nativeCodexProcessSpec(configs, 'codex'));
    await expect(fixture.evidence.collect('codex', context)).rejects.toThrow();
    expect(fixture.holder.closeHolder).toHaveBeenCalledOnce();
  });

  // OMX needs its actual enabled prompt activation hook, not just any trusted hook
  it.each([{ eventName: 'sessionStart', enabled: true }, { eventName: 'userPromptSubmit', enabled: false }])('refuses incomplete OMX prompt activation %#', async hook => {
    const sourcePath = '/home/ansel/.codex/plugins/cache/openai/oh-my-codex/9.9.9/hooks/user-prompt.js';
    const fixture = source('omx', [], windows(), 'trusted', { 'hooks/list': { data: [{ errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@9.9.9', trustStatus: 'trusted', sourcePath, ...hook }] }] } });
    const context = nativeCodexLaunchContext('/host/workspace', nativeCodexProcessSpec(configs, 'omx'));
    await expect(fixture.evidence.collect('omx', context)).rejects.toThrow();
    expect(fixture.holder.closeHolder).toHaveBeenCalledOnce();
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
