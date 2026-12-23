// the disposable product harness selects the real stock provider without issuing a turn
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, writeSync } from 'node:fs';
import { access, link, lstat, open, readFile, readdir, readlink, realpath, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import argon2 from 'argon2';
import type { AdapterConfigs } from '../../src/adapters/types.js';
import type { ValidatedConfig } from '../../src/config/schema.js';
import type { NativeCodexComposition } from '../../src/transports/native-codex-runtime.js';
import type { StockOmxRuntimeComposition } from '../../src/transports/stock-omx-runtime.js';
import type { StockOmxDeviceLoginQualification, StockOmxSandboxProbeQualification, StockOmxWorkflowCancelQualification } from '../../src/transports/stock-omx-provider.js';
import type { StockOmxConversationRecord } from '../../src/transports/stock-omx-conversation-store.js';
import type { StockOmxLifecycleObservation } from '../../src/transports/stock-omx-observation.js';
import type { NativeCodexRuntime, StructuredAgents } from '../../src/transports/structured-agents.js';

const namespaceNames = ['pid', 'net', 'mnt', 'ipc'] as const;
const fixtureRootPattern = /^\/tmp\/s-[a-f0-9]{12}$/u;
const secretEnvironmentNames = [
  'OPENAI_API_KEY', 'RAC_OPENAI_ADMIN_KEY', 'RAC_OPENAI_API_KEY_IDS', 'RAC_PASSWORD_HASH',
  'RAC_SESSION_SECRET', 'TMUX', 'TMUX_PANE', 'OMX_ROOT', 'OMX_STATE_ROOT', 'OMX_SESSION_ID', 'CODEX_THREAD_ID',
] as const;
const allowedRacEnvironmentNames = new Set([
  'RAC_STOCK_FIXTURE_ROOT', 'RAC_STOCK_FIXTURE_NONCE', 'RAC_PROBE_OUTER_NS', 'RAC_PROBE_FREE',
  'RAC_SERVER_CHECKOUT', 'RAC_HOST_REPOSITORY', 'RAC_STOCK_WORKSPACE', 'RAC_HOST_TMUX_DIR',
  'RAC_HOST_TMUX_SOURCE', 'RAC_ADAPTER_FILES_DIR', 'RAC_HOST_NODE_BIN', 'RAC_HOST_PATH', 'RAC_HOST_INTERACTIVE_SHELL', 'RAC_TMUX_BIN',
  'RAC_STOCK_CODEX_BIN', 'RAC_STOCK_OMX_BIN', 'RAC_STOCK_PRODUCT_BOOT_MODE',
  'RAC_STOCK_PRODUCT_MODEL', 'RAC_STOCK_PRODUCT_EFFORT', 'RAC_STOCK_PRODUCT_CONTAINED', 'RAC_STOCK_PRODUCT_PROXY', 'RAC_STOCK_PRODUCT_SANDBOX_PROBE', 'RAC_STOCK_PRODUCT_WORKFLOW_CANCEL',
]);

// these entrypoints keep the harness on the compiled product and its verified host closure
export const requiredCompiledProductFiles = Object.freeze([
  'app.js', 'auth/control.js', 'auth/service.js', 'discovery/service.js', 'launch/service.js', 'tmux/adapter.js',
  'transports/holder.js', 'transports/structured.js', 'transports/structured-agents.js', 'transports/codex.js',
  'transports/codex-agent.js', 'transports/native-answer-journal.js', 'transports/native-answer-binding.js',
  'transports/stock-omx-device-login.js', 'transports/stock-omx-sandbox-probe.js', 'transports/stock-omx-workflow-cancel.js',
  'transports/native-launch-error.js', 'transports/native-codex-runtime.js', 'transports/codex-preflight.js',
  'transports/stock-omx-runtime.js', 'transports/stock-omx-owner.js', 'transports/stock-omx-observation.js', 'agent-compatibility/service.js',
  'agent-compatibility/manifest.js', 'agent-compatibility/store.js', 'adapters/codex-structured.js',
  'adapters/host-runtime.js', 'adapters/native-codex-launch.js', 'adapters/native-omx-hooks.js',
  'adapters/native-codex-manifest.js', 'adapters/native-codex-host-evidence.js', 'worktrees/store.js',
] as const);
export const disposableProductOperatorRoutes = Object.freeze({
  launch: '/api/agents/launch',
  prompt: '/api/agents/:id/prompt',
  question: '/api/agents/:id/question',
  reconnect: '/api/agents/:id/reconnect-holder',
  close: '/api/agents/:id',
});

// identify the only store-owned root directory accepted by fixture authentication
export function disposableProductOwnerRootPrefix(scope: Pick<DisposableProductScope, 'data'>): string {
  return join(scope.data, 'structured', 'stock-omx-conversations', 'stock-omx-roots') + '/';
}

export type DisposableProductBootMode = 'initial' | 'recover';
export type DisposableProductScope = Readonly<{
  root: string;
  checkout: string;
  compiledServer: string;
  home: string;
  codexHome: string;
  workspace: string;
  data: string;
  evidence: string;
  auth: string;
  tmp: string;
  tmuxDirectory: string;
  tmuxSocket: string;
  codexProgram: string;
  omxProgram: string;
  nodeProgram: string;
  tmuxProgram: string;
  nonce: string;
  bootMode: DisposableProductBootMode;
  containedLaunches?: true;
  sandboxProbe?: true;
  workflowCancel?: true;
  proxy?: string;
  model?: Readonly<{ model: string; effort?: string }>;
  namespaces: Readonly<Record<(typeof namespaceNames)[number], string>>;
}>;

export type DisposableScopeObservation = Readonly<{
  cwd: string;
  uid: number;
  execPath: string;
  namespaces: Readonly<Record<(typeof namespaceNames)[number], string>>;
}>;

// read one exact kernel namespace identity
async function namespaceIdentity(name: (typeof namespaceNames)[number]): Promise<string> {
  return await readlink(`/proc/self/ns/${name}`);
}

// collect the current process facts before product modules can create services
export async function observeDisposableScope(): Promise<DisposableScopeObservation> {
  const uid = process.getuid?.();
  // linux uid ownership is required for every private path below
  if (uid === undefined) throw new Error('Disposable stock OMX product harness requires a Linux uid');
  const identities = await Promise.all(namespaceNames.map(async name => [name, await namespaceIdentity(name)] as const));
  return { cwd: process.cwd(), uid, execPath: await realpath(process.execPath), namespaces: Object.fromEntries(identities) as Record<(typeof namespaceNames)[number], string> };
}

// require one existing canonical owner-only directory
async function privateDirectory(path: string, uid: number): Promise<void> {
  const metadata = await lstat(path);
  // links, foreign owners and group or world access cannot hold fixture authority
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== uid || (metadata.mode & 0o077) !== 0 || await realpath(path) !== path) {
    throw new Error(`Disposable stock OMX private directory is invalid: ${path}`);
  }
}

// require one fixed executable path without accepting a caller command line
async function executable(path: string, label: string): Promise<string> {
  // executable selection is absolute and normalized before it reaches the product config
  if (!isAbsolute(path) || normalize(path) !== path || /[\u0000-\u001f\u007f]/u.test(path)) throw new Error(`${label} is invalid`);
  const canonical = await realpath(path);
  const metadata = await lstat(canonical);
  // only a real executable file may enter the compiled product harness
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`${label} is unavailable`);
  await access(canonical, constants.X_OK);
  return path;
}

// require one regular compiled file under the private checkout
async function compiledFile(root: string, relative: string, uid: number): Promise<void> {
  const path = join(root, relative);
  const metadata = await lstat(path);
  // the staged closure must not escape through a final-component link or foreign owner
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== uid || await realpath(path) !== path) {
    throw new Error(`Disposable stock OMX compiled product file is invalid: ${relative}`);
  }
}

// parse only the fixed outer namespace receipt created before bwrap isolation
function outerNamespaces(value: string | undefined): Record<(typeof namespaceNames)[number], string> {
  let parsed: unknown;
  try { parsed = value === undefined ? undefined : JSON.parse(value); } catch { /* malformed receipts fail below */ }
  // every required namespace must have one opaque kernel identity
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
      || namespaceNames.some(name => typeof (parsed as Record<string, unknown>)[name] !== 'string')) {
    throw new Error('Disposable stock OMX outer namespace receipt is invalid');
  }
  return parsed as Record<(typeof namespaceNames)[number], string>;
}

// accept an optional explicit model only as a bounded product launch choice
function selectedModel(env: NodeJS.ProcessEnv): DisposableProductScope['model'] {
  const model = env.RAC_STOCK_PRODUCT_MODEL;
  const effort = env.RAC_STOCK_PRODUCT_EFFORT;
  // effort cannot implicitly select a model
  if (model === undefined && effort !== undefined) throw new Error('Disposable stock OMX effort requires an explicit model');
  // omitted selection leaves the installed account default untouched
  if (model === undefined) return undefined;
  // native model and effort identifiers remain inert data rather than command text
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(model)
      || effort !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u.test(effort)) {
    throw new Error('Disposable stock OMX model selection is invalid');
  }
  return { model, ...(effort === undefined ? {} : { effort }) };
}

// prove the entire disposable scope before loading any compiled RAC module
export async function validateDisposableProductEnvironment(
  env: NodeJS.ProcessEnv,
  observation: DisposableScopeObservation,
): Promise<DisposableProductScope> {
  const root = env.RAC_STOCK_FIXTURE_ROOT;
  const nonce = env.RAC_STOCK_FIXTURE_NONCE;
  // only the fixed short private tmpfs coordinate is accepted
  if (root === undefined || !fixtureRootPattern.test(root) || nonce === undefined || !/^[a-f0-9]{32}$/u.test(nonce)) {
    throw new Error('Disposable stock OMX fixture identity is invalid');
  }
  const checkout = join(root, 'rac');
  const compiledServer = join(checkout, 'apps/server/dist');
  const paths = {
    home: join(root, 'home'), codexHome: join(root, 'codex'), workspace: join(root, 'work'),
    data: join(checkout, '.data'), evidence: join(root, 'evidence'), auth: join(root, 'auth'),
    tmp: join(root, 'tmp'), tmuxDirectory: join(root, 'tmux'),
  };
  // the harness never follows an alias into another checkout or working directory
  if (observation.cwd !== root || await realpath(root) !== root
      || env.RAC_SERVER_CHECKOUT !== checkout || env.RAC_HOST_REPOSITORY !== checkout
      || env.HOME !== paths.home || env.CODEX_HOME !== paths.codexHome
      || env.RAC_STOCK_WORKSPACE !== paths.workspace || env.TMPDIR !== paths.tmp
      || env.RAC_HOST_TMUX_DIR !== paths.tmuxDirectory
      || env.RAC_HOST_TMUX_SOURCE !== paths.tmuxDirectory
      || env.RAC_ADAPTER_FILES_DIR !== join(paths.data, 'adapters')) {
    throw new Error('Disposable stock OMX path mapping is invalid');
  }
  const outer = outerNamespaces(env.RAC_PROBE_OUTER_NS);
  // pid, network, mount and ipc boundaries must all differ from the caller
  if (namespaceNames.some(name => observation.namespaces[name] === outer[name])) {
    throw new Error('Disposable stock OMX required namespace was not isolated');
  }
  // inherited shared credentials or runtime identities are never admitted
  if (secretEnvironmentNames.some(name => env[name] !== undefined)) {
    throw new Error('Disposable stock OMX inherited credential or runtime identity is forbidden');
  }
  // unrecognized RAC overrides cannot redirect a store, socket, config or helper
  if (Object.keys(env).some(name => name.startsWith('RAC_') && !allowedRacEnvironmentNames.has(name))) {
    throw new Error('Disposable stock OMX environment override is forbidden');
  }
  // every writable fixture root is private to the namespace uid
  for (const path of [root, checkout, ...Object.values(paths)]) await privateDirectory(path, observation.uid);
  // the actual product and host helper closure come from one staged compiled checkout
  for (const relative of requiredCompiledProductFiles) await compiledFile(compiledServer, relative, observation.uid);
  await compiledFile(checkout, 'scripts/stock-omx-bootstrap-stop.py', observation.uid);
  await compiledFile(checkout, 'apps/web/dist/index.html', observation.uid);
  const nodeProgram = await executable(env.RAC_HOST_NODE_BIN ?? '', 'Disposable stock OMX host Node');
  // the holder verifier and this compiled product must observe the same Node executable
  if (await realpath(nodeProgram) !== observation.execPath) throw new Error('Disposable stock OMX host Node does not match the harness runtime');
  const tmuxProgram = await executable(env.RAC_TMUX_BIN ?? '', 'Disposable stock OMX tmux');
  const codexProgram = await executable(env.RAC_STOCK_CODEX_BIN ?? '', 'Disposable stock OMX Codex');
  const omxProgram = await executable(env.RAC_STOCK_OMX_BIN ?? '', 'Disposable stock OMX entrypoint');
  const bootMode = env.RAC_STOCK_PRODUCT_BOOT_MODE ?? 'initial';
  // recovery is the only alternate boot behavior and never edits persisted records
  if (bootMode !== 'initial' && bootMode !== 'recover') throw new Error('Disposable stock OMX boot mode is invalid');
  const model = selectedModel(env);
  // the contained product mode is explicitly scoped to this disposable fixture
  if (env.RAC_STOCK_PRODUCT_CONTAINED !== undefined && env.RAC_STOCK_PRODUCT_CONTAINED !== '1') throw new Error('Disposable stock OMX containment mode is invalid');
  const proxy = env.RAC_STOCK_PRODUCT_PROXY;
  // only the already isolated supervisor's local relay may be explicitly selected
  if (proxy !== undefined && (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(proxy) || Number(proxy.split(':').at(-1)) > 65535)) throw new Error('Disposable stock OMX proxy is invalid');
  // the harmless native backend probe is a separate no-model initial qualification mode
  const sandboxProbe = env.RAC_STOCK_PRODUCT_SANDBOX_PROBE;
  if (sandboxProbe !== undefined && (sandboxProbe !== '1' || proxy !== undefined || bootMode !== 'initial' || env.RAC_STOCK_PRODUCT_CONTAINED !== '1')) throw new Error('Disposable stock OMX sandbox probe scope is invalid');
  const workflowCancel = env.RAC_STOCK_PRODUCT_WORKFLOW_CANCEL;
  // cancellation qualification is exclusive to the previously authenticated contained recovery
  if (workflowCancel !== undefined && (workflowCancel !== '1' || proxy === undefined || bootMode !== 'recover' || env.RAC_STOCK_PRODUCT_CONTAINED !== '1' || sandboxProbe !== undefined)) throw new Error('Disposable stock OMX workflow cancellation scope is invalid');
  return Object.freeze({ root, checkout, compiledServer, ...paths, tmuxSocket: join(paths.tmuxDirectory, 'default'), codexProgram, omxProgram,
    nodeProgram, tmuxProgram, nonce, bootMode, ...(model === undefined ? {} : { model }), ...(env.RAC_STOCK_PRODUCT_CONTAINED === '1' ? { containedLaunches: true as const } : {}), ...(proxy === undefined ? {} : { proxy }), ...(sandboxProbe === '1' ? { sandboxProbe: true as const } : {}), ...(workflowCancel === '1' ? { workflowCancel: true as const } : {}), namespaces: observation.namespaces });
}

// combine only the real direct runtime and the independently built stock provider
export function selectStockOmxProductRuntime(
  direct: NativeCodexComposition | undefined,
  stock: StockOmxRuntimeComposition | undefined,
): NativeCodexRuntime {
  // absence is a hard harness failure rather than a fallback to plain Codex OMX
  if (direct === undefined || stock === undefined) throw new Error('Disposable stock OMX product runtime is unavailable');
  return Object.freeze({ ...direct, stockOmx: stock.provider, stockOmxHookTrust: stock.hookTrust });
}

type ProductModules = Readonly<{
  app: typeof import('../../src/app.js');
  auth: typeof import('../../src/auth/service.js');
  control: typeof import('../../src/auth/control.js');
  discovery: typeof import('../../src/discovery/service.js');
  launch: typeof import('../../src/launch/service.js');
  worktrees: typeof import('../../src/worktrees/store.js');
  tmux: typeof import('../../src/tmux/adapter.js');
  agents: typeof import('../../src/transports/structured-agents.js');
  nativeRuntime: typeof import('../../src/transports/native-codex-runtime.js');
  stockRuntime: typeof import('../../src/transports/stock-omx-runtime.js');
}>;

// import every product seam from the staged compiled checkout, never this source tree
async function loadCompiledProduct(scope: DisposableProductScope): Promise<ProductModules> {
  // map each fixed relative entrypoint into the already-proved compiled root
  const load = async <T>(relative: string): Promise<T> => await import(pathToFileURL(join(scope.compiledServer, relative)).href) as T;
  const [app, auth, control, discovery, launch, worktrees, tmux, agents, nativeRuntime, stockRuntime] = await Promise.all([
    load<ProductModules['app']>('app.js'),
    load<ProductModules['auth']>('auth/service.js'),
    load<ProductModules['control']>('auth/control.js'),
    load<ProductModules['discovery']>('discovery/service.js'),
    load<ProductModules['launch']>('launch/service.js'),
    load<ProductModules['worktrees']>('worktrees/store.js'),
    load<ProductModules['tmux']>('tmux/adapter.js'),
    load<ProductModules['agents']>('transports/structured-agents.js'),
    load<ProductModules['nativeRuntime']>('transports/native-codex-runtime.js'),
    load<ProductModules['stockRuntime']>('transports/stock-omx-runtime.js'),
  ]);
  return { app, auth, control, discovery, launch, worktrees, tmux, agents, nativeRuntime, stockRuntime };
}

// read or create one owner-only fixture secret without exposing it in argv or evidence
async function privateSecret(path: string, bytes: number, uid: number): Promise<string> {
  let value: string;
  try {
    const handle = await open(path, 'wx', 0o600);
    value = randomBytes(bytes).toString('base64url');
    try { await handle.writeFile(value); } finally { await handle.close(); }
  } catch (error) {
    // only an already-created exact fixture secret may be reused across RAC recovery boots
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    value = await readFile(path, 'utf8');
  }
  const metadata = await lstat(path);
  // a link, foreign owner or permissive file cannot become the session identity
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== uid || (metadata.mode & 0o177) !== 0 || await realpath(path) !== path
      || !/^[A-Za-z0-9_-]{32,128}$/u.test(value)) throw new Error('Disposable stock OMX fixture secret is invalid');
  return value;
}

// reserve one loopback port inside the already-proved private network namespace
async function reserveLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const reservation = createServer();
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', () => {
      const address = reservation.address();
      // node must report the exact private ipv4 listener
      if (address === null || typeof address === 'string') { reservation.close(); reject(new Error('Disposable stock OMX listener reservation failed')); return; }
      reservation.close(error => { error === undefined ? resolve(address.port) : reject(error); });
    });
  });
}

// create the minimal validated product config for the one private Scratch workspace
export function disposableProductConfig(scope: DisposableProductScope, port: number): ValidatedConfig {
  const environment = { HOME: scope.home, CODEX_HOME: scope.codexHome,
    ...(scope.proxy === undefined ? {} : { HTTPS_PROXY: scope.proxy, HTTP_PROXY: scope.proxy, ALL_PROXY: scope.proxy, NO_PROXY: '127.0.0.1,localhost' }) };
  // contained app-server owns lifecycle observation, so stock background watchers stay disabled
  const stockOmxEnvironment = {
    ...environment, OMX_AUTO_UPDATE: '0', OMX_NOTIFY_FALLBACK: '0', OMX_HOOK_DERIVED_SIGNALS: '0',
  };
  const allowedModels = scope.model === undefined ? undefined : [{ model: scope.model.model, ...(scope.model.effort === undefined ? {} : { effort: scope.model.effort }) }];
  const adapters: AdapterConfigs = {
    codex: { program: scope.codexProgram, args: [], env: { ...environment }, launchable: true, ...(allowedModels === undefined ? {} : { allowedModels: [...allowedModels] }) },
    omx: { program: scope.omxProgram, args: [], env: stockOmxEnvironment, launchable: true, ...(allowedModels === undefined ? {} : { allowedModels: [...allowedModels] }) },
  };
  return {
    name: 'Disposable stock OMX product qualification', remoteServers: [], listen: { host: '127.0.0.1', port },
    publicOrigin: new URL(`http://127.0.0.1:${port}`), trustedProxyIps: new Set(['127.0.0.1']), pollIntervalMs: 500,
    adapters, defaultAgent: 'omx', mcpTools: {}, agentsEnabled: false, agentsAutoUpdate: false, agentsAutoTrustHooks: false, agentsResumeFirstConversation: true,
    review: {
      agents: { codex: { mode: 'headless' }, claude: { mode: 'headless' } },
      tour: { agent: 'codex', prompt: 'Disposable qualification does not run review tours.' },
      presets: [{ id: 'disabled', label: 'Disabled', agent: 'codex', prompt: 'Disposable qualification does not run code reviews.' }],
      defaultPreset: 'disabled',
    },
    replySuggestions: false, fileOpenAction: 'edit',
    flyoutMarkers: false, dynamicWorktrees: false, usagePace: false, autoDeleteSentNotes: false, resourceMonitoring: false,
    projects: [], launchHome: scope.home, scratchDirectory: scope.workspace,
  };
}

// wait for an explicit supervisor stop without a deadline or auto-selected action
async function stopSignal(): Promise<NodeJS.Signals> {
  return await new Promise(resolve => {
    // remove both listeners before releasing the supervisor wait
    const stop = (signal: NodeJS.Signals): void => {
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInterrupt);
      resolve(signal);
    };
    const onTerm = (): void => { stop('SIGTERM'); };
    const onInterrupt = (): void => { stop('SIGINT'); };
    process.once('SIGTERM', onTerm);
    process.once('SIGINT', onInterrupt);
  });
}

// atomically create one bounded private harness receipt
async function receipt(path: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value);
  // receipts never retain transcript, hook command or credential payloads
  if (Buffer.byteLength(serialized) > 64 * 1024) throw new Error('Disposable stock OMX receipt is too large');
  await writeFile(path, serialized, { mode: 0o600, flag: 'wx' });
}

// encode the exact sorted compact JSON used by the private supervisor digest
function canonicalJson(value: unknown): string {
  // scalar JSON encoding is already canonical for retained receipt fields
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error('Disposable stock OMX canonical value is invalid');
    return encoded;
  }
  // receipt arrays preserve their defined order
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  const object = value as Record<string, unknown>;
  const fields: string[] = [];
  // object fields match the supervisor's lexical sort_keys order
  for (const key of Object.keys(object).sort()) {
    // undefined fields are absent under JSON object semantics
    if (object[key] === undefined) continue;
    fields.push(`${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  }
  return `{${fields.join(',')}}`;
}

// publish one private frame without replacing or following an existing path
async function privateAuthFrame(path: string, value: unknown, uid: number): Promise<void> {
  const serialized = Buffer.from(JSON.stringify(value));
  // the injection protocol is intentionally much smaller than product receipts
  if (serialized.length === 0 || serialized.length > 4_096) throw new Error('Disposable stock OMX auth frame is invalid');
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(serialized);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  const metadata = await lstat(path);
  // only the exact owner-private regular frame is retained
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== uid || (metadata.mode & 0o177) !== 0 || metadata.nlink !== 1) {
    throw new Error('Disposable stock OMX auth frame ownership changed');
  }
}

// read one bounded private frame without following a final-component link
async function privateAuthRequest(path: string, uid: number): Promise<Record<string, unknown>> {
  const metadata = await lstat(path);
  // the supervisor request is one owner-private regular file
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== uid || (metadata.mode & 0o177) !== 0 || metadata.nlink !== 1 || metadata.size > 4_096) {
    throw new Error('Disposable stock OMX auth request is invalid');
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let raw: string;
  try {
    const opened = await handle.stat();
    // the opened description must still be the exact validated path incarnation
    if (opened.dev !== metadata.dev || opened.ino !== metadata.ino || opened.uid !== uid || !opened.isFile()
      || (opened.mode & 0o177) !== 0 || opened.nlink !== 1 || opened.size > 4_096) {
      throw new Error('Disposable stock OMX auth request identity changed');
    }
    const bytes = Buffer.alloc(4_097);
    const read = await handle.read(bytes, 0, bytes.length, 0);
    // a concurrently enlarged frame cannot bypass the fixed byte bound
    if (read.bytesRead === bytes.length) throw new Error('Disposable stock OMX auth request is too large');
    raw = bytes.subarray(0, read.bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
  const value: unknown = JSON.parse(raw);
  // arrays and scalar data cannot carry the fixed request contract
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Disposable stock OMX auth request is invalid');
  return value as Record<string, unknown>;
}

// wait only for the exact supervisor coordinate or fixture shutdown
async function waitForAuthRequest(path: string, uid: number, closing: () => boolean): Promise<Record<string, unknown>> {
  while (!closing()) {
    try {
      return await privateAuthRequest(path, uid);
    } catch (error) {
      // only absence waits; malformed or inaccessible authority fails closed immediately
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Disposable stock OMX auth request was cancelled');
}

const authSchema = 'rac-stock-omx-product-same-holder-auth/v1' as const;
const deviceLoginRefusals = new Set([
  'start-already-requested', 'start-refused', 'start-response', 'completion-response', 'completion-failed',
  'completion-duplicate', 'account-read', 'account-type', 'cancelled', 'transport', 'qualification-incomplete',
  'unexpected-notice', 'unexpected-request',
]);

// retain only a fixed content-free driver refusal category
function loginRefusal(error: unknown): string {
  const category = error !== null && typeof error === 'object' && 'category' in error ? (error as { category?: unknown }).category : undefined;
  return typeof category === 'string' && deviceLoginRefusals.has(category) ? category : 'qualification-refused';
}

// drive authentication only after the exact contained owner and supervisor request agree
async function qualifyDeviceLogin(
  scope: DisposableProductScope,
  uid: number,
  context: StockOmxDeviceLoginQualification,
  stock: StockOmxRuntimeComposition,
  closing: () => boolean,
): Promise<void> {
  const requestPath = join(scope.evidence, 'product-auth-request.json');
  const devicePath = join(scope.evidence, 'product-auth-device.json');
  const resultPath = join(scope.evidence, 'product-auth-result.json');
  let started = false;
  try {
    const request = await waitForAuthRequest(requestPath, uid, closing);
    const keys = Object.keys(request).sort();
    // the one-use supervisor request must bind every public identity exactly
    if (JSON.stringify(keys) !== JSON.stringify(['agentId', 'gateReceiptSha256', 'ownerReceiptSha256', 'schema', 'threadId'])
      || request.schema !== authSchema || request.threadId !== context.threadId || request.agentId !== context.agentId
      || request.ownerReceiptSha256 !== context.ownerReceiptSha256
      || typeof request.gateReceiptSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(request.gateReceiptSha256)) {
      throw new Error('Disposable stock OMX auth request binding changed');
    }
    const snapshot = await stock.store.snapshot();
    const rootPrefix = disposableProductOwnerRootPrefix(scope);
    const owners = snapshot.records.filter(record => record.phase === 'committed' && record.owner?.threadId === context.threadId
      && record.preparedAgentId === context.agentId && record.rootPath.startsWith(rootPrefix)
      && `sha256:${createHash('sha256').update(canonicalJson(record.owner)).digest('hex')}` === context.ownerReceiptSha256);
    // duplicate, external-root or changed owner records cannot authorize login
    if (owners.length !== 1) throw new Error('Disposable stock OMX auth owner binding changed');
    const device = await context.driver.start();
    started = true;
    await privateAuthFrame(devicePath, { schema: authSchema, threadId: context.threadId, ...device }, uid);
    await context.driver.wait();
    await privateAuthFrame(resultPath, { schema: authSchema, threadId: context.threadId, status: 'authenticated', accountType: 'chatgpt' }, uid);
  } catch (error) {
    // a started native login is explicitly cancelled before publishing refusal
    if (started) await context.driver.cancel().catch(() => undefined);
    await privateAuthFrame(resultPath, { schema: authSchema, threadId: context.threadId, status: 'refused', category: loginRefusal(error) }, uid).catch(() => undefined);
    throw error;
  }
}

const sandboxProbeSchema = 'rac-stock-omx-product-native-sandbox-preflight/v1' as const;

// run the fixed native backend check only after the independently proved stopped owner checkpoint
async function qualifySandboxProbe(
  scope: DisposableProductScope,
  uid: number,
  context: StockOmxSandboxProbeQualification,
  stock: StockOmxRuntimeComposition,
  closing: () => boolean,
): Promise<void> {
  const requestPath = join(scope.evidence, 'product-sandbox-probe-request.json');
  const resultPath = join(scope.evidence, 'product-sandbox-probe-result.json');
  try {
    const request = await waitForAuthRequest(requestPath, uid, closing);
    // no caller command, environment or policy fields can enter the native driver
    if (JSON.stringify(Object.keys(request).sort()) !== JSON.stringify(['agentId', 'ownerReceiptSha256', 'schema', 'threadId'])
        || request.schema !== sandboxProbeSchema || request.agentId !== context.agentId
        || request.threadId !== context.threadId || request.ownerReceiptSha256 !== context.ownerReceiptSha256) {
      throw new Error('Disposable stock OMX sandbox request binding changed');
    }
    const snapshot = await stock.store.snapshot();
    const rootPrefix = disposableProductOwnerRootPrefix(scope);
    const owners = snapshot.records.filter(record => record.phase === 'committed' && record.owner?.threadId === context.threadId
      && record.preparedAgentId === context.agentId && record.rootPath.startsWith(rootPrefix)
      && `sha256:${createHash('sha256').update(canonicalJson(record.owner)).digest('hex')}` === context.ownerReceiptSha256);
    // only the exact committed private owner can run this no-model diagnostic
    if (owners.length !== 1) throw new Error('Disposable stock OMX sandbox owner binding changed');
    const result = await context.driver.probe();
    await privateAuthFrame(resultPath, { schema: sandboxProbeSchema, agentId: context.agentId,
      threadId: context.threadId, ownerReceiptSha256: context.ownerReceiptSha256, result }, uid);
  } catch (error) {
    // record only a fixed refusal; native error text is never published by the fixture
    await privateAuthFrame(resultPath, { schema: sandboxProbeSchema, status: 'refused' }, uid).catch(() => undefined);
    throw error;
  }
}

const workflowCancelSchema = 'rac-stock-omx-product-workflow-cancel/v1' as const;
const workflowMode = 'deep-interview-state.json';
const workflowSkill = 'skill-active-state.json';
const workflowFileLimit = 256 * 1024;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

type WorkflowFile = Readonly<{ value: Record<string, unknown>; sha256: string; device: string; inode: string }>;
type WorkflowSnapshot = Readonly<{ pointer: WorkflowFile; files: Readonly<Record<string, WorkflowFile>> }>;

// require bounded object state rather than scalar or array payloads
function workflowObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// read stable state and optionally pin its inode through the qualification window
async function workflowFile(path: string, uid: number, pins?: FileHandle[]): Promise<WorkflowFile> {
  const before = await lstat(path, { bigint: true });
  // stock state may be readable but must not be symlinked or group writable
  if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n || (before.mode & 0o022n) !== 0n
      || before.size > BigInt(workflowFileLimit) || await realpath(path) !== path) throw new Error('Disposable stock OMX workflow file is invalid');
  // bind all observations to the original file identity and content revision
  const same = (current: typeof before): boolean => current.dev === before.dev && current.ino === before.ino
    && current.uid === before.uid && current.mode === before.mode && current.nlink === before.nlink && current.size === before.size
    && current.ctimeNs === before.ctimeNs && current.mtimeNs === before.mtimeNs;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let retained = false;
  try {
    // a replaced or enlarged file cannot satisfy the captured observation
    if (!same(await handle.stat({ bigint: true }))) throw new Error('Disposable stock OMX workflow file changed');
    const bytes = Buffer.alloc(workflowFileLimit + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    // compare metadata again after reading the bounded exact bytes
    if (BigInt(bytesRead) !== before.size || !same(await handle.stat({ bigint: true })) || !same(await lstat(path, { bigint: true }))
        || await realpath(path) !== path) throw new Error('Disposable stock OMX workflow file changed');
    const raw = bytes.subarray(0, bytesRead);
    const value: unknown = JSON.parse(raw.toString('utf8'));
    // expose only an object and a digest to the cancellation verifier
    if (!workflowObject(value)) throw new Error('Disposable stock OMX workflow file is malformed');
    // an unlinked observed inode cannot be recycled while this descriptor stays open
    if (pins !== undefined) { pins.push(handle); retained = true; }
    return { value, sha256: createHash('sha256').update(raw).digest('hex'), device: String(before.dev), inode: String(before.ino) };
  } finally {
    // failed reads and unpinned observations release their descriptor immediately
    if (!retained) await handle.close();
  }
}

// select only one exact committed retained owner from the independently durable store
async function workflowOwner(scope: DisposableProductScope, uid: number, context: StockOmxWorkflowCancelQualification, stock: StockOmxRuntimeComposition): Promise<StockOmxConversationRecord> {
  const snapshot = await stock.store.snapshot();
  const record = snapshot.records[0];
  const owner = record?.owner;
  // no related or substituted owner may enter this one-agent qualification
  if (snapshot.records.length !== 1 || record?.phase !== 'committed' || record.retirement != null || record.preparedAgentId !== context.agentId
      || owner == null || owner.containment === undefined || owner.threadId !== context.threadId || record.threadId !== context.threadId
      || !record.rootId.startsWith('root-') || !uuidPattern.test(record.rootId.slice(5))
      || record.rootPath !== disposableProductOwnerRootPrefix(scope) + record.rootId || owner.wrapper.uid !== uid
      || `sha256:${createHash('sha256').update(canonicalJson(owner)).digest('hex')}` !== context.ownerReceiptSha256
      || !/^[A-Za-z0-9._:-]{1,160}$/u.test(owner.ownerId) || owner.ownerId === '.' || owner.ownerId === '..') {
    throw new Error('Disposable stock OMX workflow owner binding changed');
  }
  const metadata = await lstat(record.rootPath, { bigint: true });
  // the durable root must be the original private directory inode
  if (!metadata.isDirectory() || metadata.uid !== BigInt(uid) || record.rootIdentity.uid !== uid || String(metadata.dev) !== record.rootIdentity.device
      || String(metadata.ino) !== record.rootIdentity.inode || await realpath(record.rootPath) !== record.rootPath) throw new Error('Disposable stock OMX workflow root changed');
  return record;
}

// freeze the selected modes and optionally pin every observed state file
async function workflowSnapshot(record: StockOmxConversationRecord, uid: number, pins?: FileHandle[]): Promise<WorkflowSnapshot> {
  const owner = record.owner!;
  const stateRoot = join(record.rootPath, '.omx/state');
  const directory = join(stateRoot, 'sessions', owner.ownerId);
  const pointer = await workflowFile(join(stateRoot, 'session.json'), uid, pins);
  // implicit stock cancellation must resolve the selected pointer itself
  if (pointer.value.session_id !== owner.ownerId || pointer.value.native_session_id !== owner.threadId
      || pointer.value.launch_lineage_token !== owner.lineageToken) throw new Error('Disposable stock OMX workflow pointer changed');
  const metadata = await lstat(directory);
  // permit only a canonical owner session directory in the admitted root
  if (!metadata.isDirectory() || metadata.uid !== uid || (metadata.mode & 0o022) !== 0 || await realpath(directory) !== directory) throw new Error('Disposable stock OMX workflow directory is invalid');
  // enumerate exactly the stock mode filename class, not other artifacts or sessions
  const names = (await readdir(directory)).filter(name => name.endsWith('-state.json') && name !== 'run-state.json').sort();
  if (names.length > 32 || !names.includes(workflowMode) || !names.includes(workflowSkill)) throw new Error('Disposable stock OMX workflow modes are invalid');
  const files: Record<string, WorkflowFile> = Object.create(null) as Record<string, WorkflowFile>;
  // read each mode to exclude a second active workflow before the fixed command
  for (const name of names) files[name] = await workflowFile(join(directory, name), uid, pins);
  // reject a changed session mode census during the snapshot
  assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('-state.json') && name !== 'run-state.json').sort(), names);
  return { pointer, files };
}

// require the failed hook seed to belong to the exact interrupted native turn
function verifyWorkflowCancellationBefore(snapshot: WorkflowSnapshot, record: StockOmxConversationRecord, turn: string): void {
  const owner = record.owner!;
  const mode = snapshot.files[workflowMode]!.value;
  const skill = snapshot.files[workflowSkill]!.value;
  // neither another active workflow nor a linked stale skill may be cancelled
  const exactOwner = (value: Record<string, unknown>): boolean => value.session_id === owner.ownerId
    && value.thread_id === owner.threadId && value.owner_codex_session_id === owner.threadId && value.turn_id === turn;
  if (turn === owner.turnId || mode.active !== true || mode.mode !== 'deep-interview' || mode.current_phase !== 'intent-first'
      || !exactOwner(mode) || skill.active !== true || skill.skill !== 'deep-interview' || skill.keyword !== '$deep-interview'
      || skill.source !== 'keyword-detector' || skill.initialized_mode !== 'deep-interview' || !exactOwner(skill)
      || skill.initialized_state_path !== `.omx/state/sessions/${owner.ownerId}/${workflowMode}` || !Array.isArray(skill.active_skills)
      || skill.active_skills.length !== 1 || !workflowObject(skill.active_skills[0]) || skill.active_skills[0].active !== true
      || skill.active_skills[0].skill !== 'deep-interview' || !exactOwner(skill.active_skills[0])
      || Object.entries(snapshot.files).some(([name, file]) => name !== workflowMode && name !== workflowSkill && file.value.active === true)) {
    throw new Error('Disposable stock OMX workflow seed is not the exact failed turn');
  }
}

// prove only the two stock state transitions occurred and the previous state files survived
function verifyWorkflowCancellationAfter(before: WorkflowSnapshot, after: WorkflowSnapshot): void {
  assert.deepEqual(after.pointer, before.pointer);
  assert.deepEqual(Object.keys(after.files), Object.keys(before.files));
  const when = after.files[workflowMode]!.value.completed_at;
  // the stock transaction gives both cancelled mode files the same completion time
  if (typeof when !== 'string' || !Number.isFinite(Date.parse(when))) throw new Error('Disposable stock OMX workflow cancellation completion is missing');
  // unchanged inactive modes cannot disappear or acquire new content
  for (const [name, previous] of Object.entries(before.files)) {
    const current = after.files[name]!;
    // the stock cancel command edits the same two file descriptors in place
    if (name !== workflowMode && name !== workflowSkill) {
      assert.deepEqual(current, previous);
      continue;
    }
    assert.equal(current.device, previous.device);
    assert.equal(current.inode, previous.inode);
    const expected = { ...previous.value, active: false, current_phase: 'cancelled', completed_at: when, last_turn_at: when,
      ...(name === workflowSkill ? { phase: 'cancelled', active_skills: (previous.value.active_skills as Record<string, unknown>[]).map(entry => ({ ...entry, active: false, phase: 'cancelled' })) } : {}) };
    assert.deepEqual(current.value, expected);
  }
}

// drive one fixed stock cancellation only inside the retained qualified fixture
export async function qualifyWorkflowCancel(
  scope: DisposableProductScope,
  uid: number,
  context: StockOmxWorkflowCancelQualification,
  stock: StockOmxRuntimeComposition,
  closing: () => boolean,
): Promise<void> {
  const requestPath = join(scope.evidence, 'product-workflow-cancel-request.json');
  const claimPath = join(scope.evidence, 'product-workflow-cancel-claimed.json');
  const resultPath = join(scope.evidence, 'product-workflow-cancel-result.json');
  const pins: FileHandle[] = [];
  try {
    // a private recover-only callback cannot be used as a general terminal endpoint
    if (scope.workflowCancel !== true || scope.containedLaunches !== true || scope.bootMode !== 'recover' || scope.proxy === undefined || scope.sandboxProbe === true
        || context.driver.threadId !== context.threadId) throw new Error('Disposable stock OMX workflow cancellation scope is invalid');
    const request = await waitForAuthRequest(requestPath, uid, closing);
    // the request cannot select a command, environment, session or policy
    if (JSON.stringify(Object.keys(request).sort()) !== JSON.stringify(['agentId', 'expectedTurnId', 'ownerReceiptSha256', 'schema', 'threadId'])
        || request.schema !== workflowCancelSchema || request.agentId !== context.agentId || request.threadId !== context.threadId
        || request.ownerReceiptSha256 !== context.ownerReceiptSha256 || typeof request.expectedTurnId !== 'string'
        || !uuidPattern.test(request.expectedTurnId)) throw new Error('Disposable stock OMX workflow cancellation request binding changed');
    // independently freeze the read-only request bytes and inode before consuming its claim
    const frozenRequest = await workflowFile(requestPath, uid, pins);
    assert.deepEqual(frozenRequest.value, request);
    const turn = request.expectedTurnId;
    const record = await workflowOwner(scope, uid, context, stock);
    const before = await workflowSnapshot(record, uid, pins);
    verifyWorkflowCancellationBefore(before, record, turn);
    // never overwrite a prior attempt's result or allow a second controller to replay the request
    await lstat(resultPath).then(() => { throw new Error('Disposable stock OMX workflow cancellation result already exists'); }, error => {
      // only genuine absence allows a new claim
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    await privateAuthFrame(claimPath, request, uid);
    const frozenClaim = await workflowFile(claimPath, uid, pins);
    assert.deepEqual(frozenClaim.value, request);
    // read again inside the driver immediately before native execution rather than trusting an earlier snapshot
    const verifyFrozenState = async (): Promise<boolean> => {
      if (closing()) return false;
      assert.deepEqual(await workflowFile(requestPath, uid), frozenRequest);
      assert.deepEqual(await workflowFile(claimPath, uid), frozenClaim);
      assert.deepEqual(await workflowOwner(scope, uid, context, stock), record);
      assert.deepEqual(await workflowSnapshot(record, uid), before);
      return !closing();
    };
    // this is the sole native command dispatch and only after all private proof checks
    if (closing()) throw new Error('Disposable stock OMX workflow cancellation was closed');
    const result = await context.driver.cancel(turn, verifyFrozenState);
    // refusal or ambiguous machine result must remain nonqualified and cannot be replayed
    if (result.status !== 'passed') {
      await privateAuthFrame(resultPath, { ...request, result }, uid);
      throw new Error('Disposable stock OMX workflow cancellation was refused');
    }
    const current = await workflowOwner(scope, uid, context, stock);
    assert.deepEqual(current, record);
    assert.deepEqual(await workflowFile(requestPath, uid), frozenRequest);
    assert.deepEqual(await workflowFile(claimPath, uid), frozenClaim);
    const after = await workflowSnapshot(current, uid);
    verifyWorkflowCancellationAfter(before, after);
    await privateAuthFrame(resultPath, { ...request, result: { ...result, modeBeforeSha256: before.files[workflowMode]!.sha256,
      modeAfterSha256: after.files[workflowMode]!.sha256, skillBeforeSha256: before.files[workflowSkill]!.sha256,
      skillAfterSha256: after.files[workflowSkill]!.sha256, stateFilesPreserved: true } }, uid);
  } catch (error) {
    // preserve only a fixed refusal and never publish raw native state or error content
    await privateAuthFrame(resultPath, { schema: workflowCancelSchema, status: 'refused' }, uid).catch(() => undefined);
    throw error;
  } finally {
    // success and every partial-failure path release all bounded inode pins
    await Promise.all(pins.map(handle => handle.close()));
  }
}

// boot the real compiled RAC composition and leave all trust and turn actions to its operator api
export async function runDisposableStockOmxProductHarness(): Promise<void> {
  const observation = await observeDisposableScope();
  const scope = await validateDisposableProductEnvironment(process.env, observation);
  const product = await loadCompiledProduct(scope);
  const uid = observation.uid;
  const sessionSecret = await privateSecret(join(scope.auth, 'product-session-secret'), 32, uid);
  const password = await privateSecret(join(scope.auth, 'product-password'), 32, uid);
  process.env.RAC_SESSION_SECRET = sessionSecret;
  const port = await reserveLoopbackPort();
  const config = disposableProductConfig(scope, port);
  const worktreeStore = new product.worktrees.WorktreeLaunchStore({ file: join(scope.data, 'worktrees.json') });
  const finder = new product.discovery.ProcSocketFinder();
  const tmux = new product.tmux.TmuxAdapter();
  const discovery = new product.discovery.DiscoveryService(finder, tmux, undefined, undefined, config.adapters, [], worktreeStore, undefined, scope.workspace, scope.home);
  let structuredAgents: StructuredAgents;
  const launch = new product.launch.LaunchService(config, finder, tmux, undefined, worktreeStore, () => [], () => new Set(), async () => undefined,
    join(scope.data, 'launch'), async (place, kind, options) => await structuredAgents.launch(place, kind, options) !== undefined);
  const direct = product.nativeRuntime.buildNativeCodexRuntime(launch, config.adapters);
  // real qualification retains only bounded content-free lifecycle receipts in the private fixture
  const trace = scope.proxy === undefined ? undefined : await open(join(scope.evidence, `product-lifecycle-${scope.bootMode}.jsonl`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let closing = false;
  try {
    let traceBytes = 0;
    const observeLifecycle = (event: StockOmxLifecycleObservation): void => {
      const row = Buffer.from(JSON.stringify(event) + '\n');
      traceBytes += row.length;
      if (trace === undefined || traceBytes > 64 * 1024 || writeSync(trace.fd, row) !== row.length) throw new Error('Disposable stock OMX lifecycle evidence bound reached');
    };
    let stockRuntime: StockOmxRuntimeComposition | undefined;
    const stock = await product.stockRuntime.buildStockOmxRuntime(launch, config.adapters, {
      containedLaunches: scope.containedLaunches === true,
      ...(scope.proxy === undefined || scope.workflowCancel === true ? {} : { qualifyDeviceLogin: async (context: StockOmxDeviceLoginQualification) => {
        // runtime construction completes before an operator can launch the selected provider
        if (stockRuntime === undefined) throw new Error('Disposable stock OMX auth runtime is unavailable');
        await qualifyDeviceLogin(scope, uid, context, stockRuntime, () => closing);
      } }),
      ...(scope.sandboxProbe !== true ? {} : { qualifySandboxProbe: async (context: StockOmxSandboxProbeQualification) => {
        // the supervisor's private machine checkpoint must bind the already committed owner
        if (stockRuntime === undefined) throw new Error('Disposable stock OMX sandbox runtime is unavailable');
        await qualifySandboxProbe(scope, uid, context, stockRuntime, () => closing);
      } }),
      ...(scope.workflowCancel !== true ? {} : { qualifyWorkflowCancel: async (context: StockOmxWorkflowCancelQualification) => {
        // a retained qualification never obtains a fresh login or owner
        if (stockRuntime === undefined) throw new Error('Disposable stock OMX workflow cancellation runtime is unavailable');
        await qualifyWorkflowCancel(scope, uid, context, stockRuntime, () => closing);
      } }),
      ...(trace === undefined ? {} : { observeLifecycle }),
    });
    stockRuntime = stock;
    const runtime = selectStockOmxProductRuntime(direct, stock);
    structuredAgents = new product.agents.StructuredAgents(product.agents.holderProcesses(launch, config.adapters, kind => launch.adapterFiles(kind), scope.home,
      kind => launch.sandboxSettings(kind), runtime), { file: join(scope.data, 'structured-agents.json'), allowedModels: kind => config.adapters[kind]?.allowedModels,
      // use the same shared scratch attachment staging as production inside the verified private checkout
      attachmentStaging: { workspace: scope.checkout, hostWorkspace: scope.checkout } });
    const auth = new product.auth.AuthService(await argon2.hash(password, { type: argon2.argon2id }), sessionSecret);
    const app = await product.app.buildApp(config, {
      auth, control: new product.control.ControlService(), discovery, launch, worktreeStore, structuredAgents, nativeCodexRuntime: runtime, tmux,
      // qualification never starts settings monitors or repository administration
      settings: {}, serverAdmin: { revision: async () => undefined },
    } as never);
    const instanceId = randomUUID();
    const bootId = randomBytes(16).toString('hex');
    const readyPath = join(scope.evidence, `product-ready-${scope.bootMode}.json`);
    const closedPath = join(scope.evidence, `product-closed-${scope.bootMode}.json`);
    let remainingAtClose: number | undefined;
    try {
      const before = await structuredAgents.agents();
      // initial boot cannot adopt prior records and recovery must have a persisted target
      if (scope.bootMode === 'initial' ? before.length !== 0 : before.length === 0) throw new Error('Disposable stock OMX boot inventory does not match the requested mode');
      // recovery uses the product's ordinary exact-holder adoption path
      if (scope.bootMode === 'recover') await structuredAgents.reattach();
      await app.listen({ host: '127.0.0.1', port });
      const bound = app.server.address();
      // no listener may escape the private loopback namespace
      if (bound === null || typeof bound === 'string' || bound.address !== '127.0.0.1' || bound.port !== port) throw new Error('Disposable stock OMX listener binding changed');
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true });
      await receipt(readyPath, {
        schema: 'rac-disposable-stock-omx-product-ready/v1', nonce: scope.nonce, instanceId, bootId, bootMode: scope.bootMode,
        baseUrl: `http://127.0.0.1:${port}`, bindHost: '127.0.0.1', port, provider: 'stock-omx', providerSelected: true,
        compiledCheckout: scope.checkout, tmuxSocket: scope.tmuxSocket, workspace: scope.workspace, home: scope.home, codexHome: scope.codexHome,
        credentialFile: join(scope.auth, 'product-password'), trustCommittedByHarness: false, modelRequestIssuedByHarness: false,
        operatorRoutes: disposableProductOperatorRoutes,
        persistedAgentCount: before.length, qualification: 'pending-operator', namespaces: scope.namespaces,
      });
      await stopSignal();
      remainingAtClose = (await structuredAgents.agents()).length;
    } finally {
      closing = true;
      await app.close();
      await receipt(closedPath, { schema: 'rac-disposable-stock-omx-product-closed/v1', nonce: scope.nonce, instanceId, bootId, closed: true,
        ...(remainingAtClose === undefined ? {} : { remainingAgentRecords: remainingAtClose, qualificationCleanupComplete: remainingAtClose === 0 }) });
    }
  } finally {
    // close the owned trace descriptor even if runtime construction or app shutdown fails
    await trace?.close();
  }
}

// run only when invoked as the fixed fixture entrypoint
const invokedPath = process.argv[1] === undefined ? undefined : await realpath(process.argv[1]).catch(() => undefined);
const modulePath = await realpath(fileURLToPath(import.meta.url)).catch(() => undefined);
// module imports remain side-effect free for offline contract tests
if (invokedPath !== undefined && modulePath !== undefined && invokedPath === modulePath) {
  await runDisposableStockOmxProductHarness();
  // close inherited protocol descriptors only after the app and receipt settled
  process.exit(0);
}
