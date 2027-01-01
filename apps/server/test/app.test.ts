import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import argon2 from 'argon2';
import { createHmac } from 'node:crypto';
import { buildApp, waitForResourceDrain } from '../src/app.js';
import { parseResourceSnapshot } from '../src/server-admin/resource-monitor.js';
import { worktreePlace } from '../src/places/places.js';
import { AuthService } from '../src/auth/service.js';
import { ControlService } from '../src/auth/control.js';
import { AgentNotificationCoordinator } from '../src/notifications.js';
import { NotificationLifecycle } from '../src/notification-lifecycle.js';
import { AgentConnectionNotifications } from '../src/agent-connection-notifications.js';
import { stated } from './helpers/agent.js';
import { testProject, testWorktree } from './helpers/config.js';
import type { ValidatedConfig } from '../src/config/schema.js';
import { parseKeysConfig, type KeysConfig } from '../src/config/keys.js';
import { resolveReviewConfig } from '../src/review-runs/config.js';
import type { ReviewRunProgress } from '../src/review-runs/runner.js';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { LaunchService } from '../src/launch/service.js';
import { PromptService } from '../src/prompts/service.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { WorktreeNoteService } from '../src/notes/service.js';
import { ReviewTourStore } from '../src/review-tour/store.js';
import { ChangeAskStore } from '../src/asks/changes.js';
import { ReviewTourError, type ReviewTour } from '../src/review-tour/contracts.js';
import { GithubRequestError } from '../src/github/github.js';
import { dashboardFingerprint, DashboardUpdates, type DashboardPayload } from '../src/dashboard/updates.js';
import { EventEmitter } from 'node:events';
import { updateAdvisorLabel, updateAdvisorPendingLabel } from '../src/update-advisor.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';
import { NativeQuestionAdmissionError } from '../src/agent-compatibility/service.js';
import { StructuredAgents } from '../src/transports/structured-agents.js';
const config: ValidatedConfig = { name: 'Remote Agents', remoteServers: [], listen:{host:'127.0.0.1',port:8787},publicOrigin:new URL('https://agents.example.com'),trustedProxyIps:new Set(['127.0.0.1']),pollIntervalMs:500,adapters:{},projects:[] };
const launchAdapters = { codex: { program: '/bin/false', args: [], env: {}, launchable: true }, claude: { program: '/bin/false', args: [], env: {}, launchable: true, transport: 'tmux' as const } };

it('does not miss an abort that lands before drain waiting registers', async () => {
  const response = new EventEmitter() as EventEmitter & { destroyed: boolean };
  response.destroyed = true;
  const controller = new AbortController();
  controller.abort();

  await expect(waitForResourceDrain(response as never, controller.signal)).resolves.toBeUndefined();
  expect(response.listenerCount('drain')).toBe(0);
});

let queueDirectory: string | undefined;
// keep default queue and history files private to this test
beforeEach(async () => {
  queueDirectory = await mkdtemp(join(tmpdir(), 'rac-app-queue-'));
  vi.stubEnv('RAC_QUEUED_PROMPTS_FILE', join(queueDirectory, 'queued.json'));
  vi.stubEnv('RAC_PROMPT_HISTORY_FILE', join(queueDirectory, 'history.json'));
});
// restore overrides and remove only this test's queue
afterEach(async () => {
  vi.unstubAllEnvs();
  // tolerate setup failure before the temporary queue exists
  if (queueDirectory !== undefined) await rm(queueDirectory, { recursive: true, force: true });
  queueDirectory = undefined;
});
// retire the separate validation lifecycle without removing normal launch options
it('does not register manual native question validation routes', async () => {
  const nativeApp = await buildApp(config, { auth: await testAuthService(), nativeCodexRuntime: nativeReadinessFixture() });
  try {
    await nativeApp.ready();
    expect(nativeApp.hasRoute({ method: 'POST', url: '/api/launch/options' })).toBe(true);
    // no client can start or answer an obsolete validation run
    for (const path of ['check', 'start', 'answer', 'cancel']) expect(nativeApp.hasRoute({ method: 'POST', url: `/api/launch/native-compatibility/${path}` })).toBe(false);
    expect(nativeApp.hasRoute({ method: 'GET', url: '/api/launch/native-compatibility/status' })).toBe(false);
  } finally { await nativeApp.close(); }
});

// direct lifecycle routes expose the reviewed trust refusal as a conflict
it('reports an actionable native trust refusal when resuming a structured agent', async () => {
  const nativeApp = await buildApp(config, { auth: await testAuthService(), nativeCodexRuntime: nativeReadinessFixture() });
  try {
    vi.spyOn(nativeApp.structuredAgents, 'has').mockResolvedValue(true);
    vi.spyOn(nativeApp.structuredAgents, 'resume').mockRejectedValue(new NativeQuestionAdmissionError('omx_hook_trust_required'));
    const response = await nativeApp.inject({ method: 'POST', url: '/api/agents/native/resume', headers: await authenticatedHeaders(nativeApp) });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'omx_hook_trust_required' });
  } finally { await nativeApp.close(); }
});

// reconnect or guarded resume still requires the exact displayed recovery key
it('guards reconnect or safe resume with the exact displayed holder identity', async () => {
  const nativeApp = await buildApp(config, { auth: await testAuthService(), nativeCodexRuntime: nativeReadinessFixture() });
  try {
    const reconnect = vi.spyOn(nativeApp.structuredAgents, 'reconnectHolder').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const headers = await authenticatedHeaders(nativeApp);
    const malformed = await nativeApp.inject({ method: 'POST', url: '/api/agents/native/reconnect-holder', headers, payload: { recoveryProcessKey: 'not-a-server-key' } });
    expect(malformed.statusCode).toBe(400);
    expect(reconnect).not.toHaveBeenCalled();
    const recoveryProcessKey = 'A'.repeat(43);
    const refused = await nativeApp.inject({ method: 'POST', url: '/api/agents/native/reconnect-holder', headers, payload: { recoveryProcessKey } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: 'The agent could not reconnect or safely resume. Recovery requires the exact holder, retained conversation and settled effects.' });
    const response = await nativeApp.inject({ method: 'POST', url: '/api/agents/native/reconnect-holder', headers, payload: { recoveryProcessKey } });
    expect(response.statusCode).toBe(204);
    expect(reconnect).toHaveBeenCalledTimes(2);
    expect(reconnect).toHaveBeenNthCalledWith(1, 'native', recoveryProcessKey);
    expect(reconnect).toHaveBeenNthCalledWith(2, 'native', recoveryProcessKey);
  } finally { await nativeApp.close(); }
});
// both shutdown routes preserve the exact disconnected identity through prompt settlement
it.each([['DELETE', ''], ['POST', '/deactivate']] as const)('fences disconnected shutdown through %s', async (method, suffix) => {
  const nativeApp = await buildApp(config, { auth: await testAuthService(), nativeCodexRuntime: nativeReadinessFixture() });
  const close = vi.spyOn(PromptService.prototype, 'close').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  try {
    const recoveryProcessKey = 'A'.repeat(43);
    vi.spyOn(nativeApp.structuredAgents, 'has').mockResolvedValue(true);
    vi.spyOn(nativeApp.structuredAgents, 'agent').mockResolvedValue({ id: 'native', recoveryProcessKey, structured: { lifecycle: 'failed', nativeHolderReconnect: true } } as never);
    const headers = await authenticatedHeaders(nativeApp);
    const url = `/api/agents/native${suffix}`;
    const invalid = await nativeApp.inject({ method, url, headers, payload: { recoveryProcessKey: 'invalid' } });
    expect(invalid.statusCode).toBe(400);
    expect(close).not.toHaveBeenCalled();
    const stale = await nativeApp.inject({ method, url, headers, payload: { recoveryProcessKey: 'B'.repeat(43) } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: 'The selected agent process identity changed. Refresh before closing it.', code: 'process_identity_changed' });
    expect(close).not.toHaveBeenCalled();
    const refused = await nativeApp.inject({ method, url, headers, payload: { recoveryProcessKey } });
    expect(refused.statusCode).toBe(409);
    expect(close).toHaveBeenLastCalledWith('native', undefined, { recoveryProcessKey });
    const accepted = await nativeApp.inject({ method, url, headers, payload: { recoveryProcessKey } });
    expect(accepted.statusCode).toBe(204);
    expect(close).toHaveBeenCalledTimes(2);
  } finally { close.mockRestore(); await nativeApp.close(); }
});
// the winner owns the holder before either competing operation may contact its process
it.each([
  ['DELETE', '', 'reconnect'], ['POST', '/deactivate', 'reconnect'],
  ['DELETE', '', 'close'], ['POST', '/deactivate', 'close']
] as const)('preserves the native holder race through %s%s (%s wins)', async (method, suffix, winner) => {
  const root = await mkdtemp(join(tmpdir(), 'rac-native-close-race-'));
  const file = join(root, 'agents.json');
  const holder = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111',
    nativeProof: { kind: 'codex' as const, processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
  await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnState: 'working', turnUncertain: true, turnNativeId: 'turn', turnNativeRevision: 3, turnConversationId: 'thread' }]), { mode: 0o600 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const stop = vi.fn(async () => { await gate; });
  const structuredAgents = new StructuredAgents({
    start: async () => undefined, stop, holderRunning: async () => true, stderr: async () => undefined,
    // reconnect replays the same conversation without replacing the holder
    attach: async (_holder, _kind, emit) => {
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'history', conversationId: 'thread', activePrompt: true, items: [] });
      return { holder, connection: { close: vi.fn(), reconcileNative: async () => true } as never };
    }
  }, { file });
  await structuredAgents.reattach();
  const nativeApp = await buildApp(config, { auth: await testAuthService(), structuredAgents });
  try {
    const headers = await authenticatedHeaders(nativeApp);
    const recoveryProcessKey = (await structuredAgents.agent('native'))!.recoveryProcessKey!;
    const closeRequest = { method, url: `/api/agents/native${suffix}`, headers, payload: { recoveryProcessKey } };
    const reconnectRequest = { method: 'POST' as const, url: '/api/agents/native/reconnect-holder', headers, payload: { recoveryProcessKey } };
    // a completed reconnect invalidates both the key and disconnected-only admission
    if (winner === 'reconnect') {
      expect((await nativeApp.inject(reconnectRequest)).statusCode).toBe(204);
      expect((await nativeApp.inject(closeRequest)).statusCode).toBe(409);
      expect(stop).not.toHaveBeenCalled();
      expect(await structuredAgents.agent('native')).toMatchObject({ attention: 'working', structured: { lifecycle: 'live' } });
    } else {
      // hold the exact stop in flight while the losing reconnect reaches the busy fence
      const closing = nativeApp.inject(closeRequest).then(response => response);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect((await nativeApp.inject(reconnectRequest)).statusCode).toBe(409);
      release();
      expect((await closing).statusCode).toBe(204);
      expect(await structuredAgents.has('native')).toBe(false);
    }
  } finally { release(); await nativeApp.close(); await rm(root, { recursive: true, force: true }); }
});
describe('HTTP security boundary',()=>{let app:Awaited<ReturnType<typeof buildApp>>;afterEach(async()=>{await app?.close()});it('serves the browser application and its build version for the canonical host',async()=>{const hash=await argon2.hash('synthetic-password',{type:argon2.argon2id});app=await buildApp(config,{auth:new AuthService(hash,Buffer.alloc(32,2).toString('base64url'))});const response=await app.inject({method:'GET',url:'/',headers:{host:'agents.example.com'}});expect(response.statusCode).toBe(200);expect(response.headers['content-type']).toContain('text/html');expect(response.headers['cross-origin-opener-policy']).toBe('same-origin-allow-popups');expect(response.body).toContain('<!doctype html>');const version=await app.inject({method:'GET',url:'/api/ui-version',headers:{host:'agents.example.com'}});expect(version.statusCode).toBe(200);expect(version.json().version).toMatch(/^\/assets\/index-[\w-]+\.js$/)}, 15_000);it('requires canonical Host and Origin and creates a secure host cookie',async()=>{const hash=await argon2.hash('synthetic-password',{type:argon2.argon2id});app=await buildApp(config,{auth:new AuthService(hash,Buffer.alloc(32,2).toString('base64url'))});const bad=await app.inject({method:'GET',url:'/api/auth/bootstrap',headers:{host:'evil.example'}});expect(bad.statusCode).toBe(403);const boot=await app.inject({method:'GET',url:'/api/auth/bootstrap',headers:{host:'agents.example.com'}});const token=boot.json().csrfToken;const denied=await app.inject({method:'POST',url:'/api/auth/login',headers:{host:'agents.example.com','x-csrf-token':token},payload:{password:'synthetic-password'}});expect(denied.statusCode).toBe(403);const ok=await app.inject({method:'POST',url:'/api/auth/login',headers:{host:'agents.example.com',origin:'https://agents.example.com','x-csrf-token':token},payload:{password:'synthetic-password'}});expect(ok.statusCode).toBe(200);expect(ok.headers['set-cookie']).toContain('__Host-rac=');expect(ok.headers['set-cookie']).toContain('HttpOnly');expect(ok.headers['set-cookie']).toContain('Secure');expect(ok.headers['content-security-policy']).toContain("default-src 'self'");expect(ok.headers['content-security-policy']).toContain("img-src 'self' data:")}, 15_000)});

describe('server identity API', () => {
  // verify authentication never waits for peers
  it('keeps authentication independent of stalled remote status checks', async () => {
    const namedConfig = { ...config, publicOrigin: new URL('https://x1carbon.santosa.dev'), remoteServers: [{ url: new URL('https://framework.santosa.dev'), name: 'Workshop', icon: 'potato' as const }] };
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    // hold peer discovery indefinitely
    const instanceStatusPoller = { statuses: () => new Promise<never>(() => {}), artwork: () => undefined };
    const identityApp = await buildApp(namedConfig, { auth: new AuthService(hash, Buffer.alloc(32, 20).toString('base64url')), instanceStatusPoller });
    // close the isolated app after assertions
    try {
      const bootstrap = await identityApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'x1carbon.santosa.dev' } });
      expect(bootstrap.statusCode).toBe(200);
      expect(bootstrap.json().server.remotes).toEqual([{ name: 'Workshop', defaultName: 'framework.santosa.dev', url: 'https://framework.santosa.dev' }]);
      const login = await identityApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'x1carbon.santosa.dev', origin: 'https://x1carbon.santosa.dev', 'x-csrf-token': bootstrap.json().csrfToken }, payload: { password: 'synthetic-password' } });
      expect(login.statusCode).toBe(200);
      expect(login.json().server.remotes).toEqual([{ name: 'Workshop', defaultName: 'framework.santosa.dev', url: 'https://framework.santosa.dev' }]);
    } finally {
      await identityApp.close();
    }
  }, 15_000);

  // verify peer metadata refreshes through status polling, and a remote's icon is only what it publishes
  it('publishes local and remote server choices before login and in sessions', async () => {
    const namedConfig: ValidatedConfig = {
      ...config,
      name: 'X1 Carbon',
      icon: 'potato',
      publicOrigin: new URL('https://x1carbon.santosa.dev'),
      remoteServers: [
        { url: new URL('https://framework.santosa.dev'), name: 'Workshop' },
        { url: new URL('https://lab.santosa.dev'), icon: 'potato' },
        { url: new URL('https://archive.santosa.dev') },
        { url: new URL('https://offline.santosa.dev'), name: 'Offline override', icon: 'cloud' }
      ]
    };
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const statusSecret = 'shared-status-secret-with-thirty-two-bytes';
    vi.stubEnv('RAC_INSTANCE_STATUS_SECRET', statusSecret);
    const heartHash = 'lSxGd7vzK6UvvUIlS6950IzQ8fnMvk0EBAMnDfXCtAg';
    const cloudHash = 'QC2kBz3Jyj-dnHJOd1-Xt2HT80T_BmczAwvEHvoik_0';
    const peerStatuses = [
      { url: 'https://framework.santosa.dev', name: 'Framework', iconHash: heartHash, attention: 'idle' as const },
      { url: 'https://lab.santosa.dev', name: 'Lab', attention: 'working' as const },
      { url: 'https://archive.santosa.dev', name: 'Archive', iconHash: cloudHash, attention: 'completed' as const },
      { url: 'https://offline.santosa.dev', name: 'offline.santosa.dev', attention: 'unavailable' as const }
    ];
    const instanceStatusPoller = { statuses: async () => peerStatuses, artwork: () => undefined };
    // avoid host discovery in identity test
    const discovery = { worktreesNow: () => [], dashboard: async () => ({ generation: 1, places: [], agents: [], projects: [] }) };
    const identityApp = await buildApp(namedConfig, { auth: new AuthService(hash, Buffer.alloc(32, 16).toString('base64url')), instanceStatusPoller, discovery: discovery as never });
    // close the isolated app after assertions
    try {
      const bootstrap = await identityApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'x1carbon.santosa.dev' } });
      const expected = { name: 'X1 Carbon', icon: 'potato', url: 'https://x1carbon.santosa.dev', remotes: [
        { name: 'Workshop', iconHash: heartHash, defaultName: 'Framework', url: 'https://framework.santosa.dev' },
        { name: 'Lab', defaultName: 'Lab', url: 'https://lab.santosa.dev' },
        { name: 'Archive', iconHash: cloudHash, defaultName: 'Archive', url: 'https://archive.santosa.dev' },
        { name: 'Offline override', defaultName: 'offline.santosa.dev', url: 'https://offline.santosa.dev' }
      ] };
      expect(bootstrap.json().server).toMatchObject({ name: expected.name, icon: expected.icon, url: expected.url, remotes: expected.remotes.map(remote => ({ url: remote.url })) });
      const login = await identityApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'x1carbon.santosa.dev', origin: 'https://x1carbon.santosa.dev', 'x-csrf-token': bootstrap.json().csrfToken }, payload: { password: 'synthetic-password' } });
      expect(login.statusCode).toBe(200);
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const statuses = await identityApp.inject({ method: 'GET', url: '/api/server-statuses', headers: { host: 'x1carbon.santosa.dev', cookie } });
      expect(statuses.json().servers).toEqual([
        { name: 'X1 Carbon', icon: 'potato', url: 'https://x1carbon.santosa.dev', attention: 'idle' },
        { ...expected.remotes[0], attention: 'idle' },
        { ...expected.remotes[1], attention: 'working' },
        { ...expected.remotes[2], attention: 'completed' },
        { ...expected.remotes[3], attention: 'unavailable' }
      ]);
      const current = await identityApp.inject({ method: 'GET', url: '/api/auth/session', headers: { host: 'x1carbon.santosa.dev', cookie } });
      expect(current.json().server).toEqual(expected);
      // keep injected peer cache values raw after browser-facing overlays
      expect(peerStatuses).toEqual([
        { url: 'https://framework.santosa.dev', name: 'Framework', iconHash: heartHash, attention: 'idle' },
        { url: 'https://lab.santosa.dev', name: 'Lab', attention: 'working' },
        { url: 'https://archive.santosa.dev', name: 'Archive', iconHash: cloudHash, attention: 'completed' },
        { url: 'https://offline.santosa.dev', name: 'offline.santosa.dev', attention: 'unavailable' }
      ]);
      const timestamp = String(Date.now());
      const signature = createHmac('sha256', statusSecret).update(`rac-instance-status-v1\n${namedConfig.publicOrigin.origin}\n${timestamp}`).digest('base64url');
      const published = await identityApp.inject({ method: 'GET', url: '/api/instance-status', headers: { host: 'x1carbon.santosa.dev', 'x-rac-status-timestamp': timestamp, 'x-rac-status-signature': signature } });
      expect(published.json()).toMatchObject({ name: 'X1 Carbon', icon: 'potato', attention: 'idle' });
    } finally { await identityApp.close(); }
  }, 15_000);
});

describe('server administration API', () => {
  it('renames and updates only from the controlling browser', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const renamed: string[] = [];
    const defaults: string[] = [];
    const davoSettings: Array<{ enabled: boolean; name: string; context: string }> = [];
    const targetSha = '2'.repeat(40);
    const committedAt = '2026-09-06T14:22:31-07:00';
    let revisionReads = 0;
    const revisionStatus = vi.fn(async () => {
      revisionReads += 1;
      // expose a later checkout if the app rereads
      if (revisionReads > 1) return { sha: '3'.repeat(40), committedAt: '2026-09-07T14:22:31-07:00' };
      return { sha: targetSha, committedAt };
    });
    const reviewedPreview = { available: true, rebuildRetryAvailable: false, baseSha: '1'.repeat(40), targetSha, fastForwardable: true, commitCount: 1, commits: [{ sha: targetSha, subject: 'Update server', author: 'Ansel', authoredAt: '2026-08-27T12:00:00-07:00' }], commitsTruncated: false, filesTruncated: false, advisory: { required: false, reasons: [] as Array<{ kind: 'config'; paths: string[] }> } };
    let preview = reviewedPreview;
    const startUpdate = vi.fn(async () => ({ id: 'server_update_operation_1234', kind: 'update' as const, state: 'queued' as const, targetSha }));
    const disk = { mount: '/', usedBytes: 25_000, totalBytes: 50_000 };
    const diskSnapshot = { sampledAt: '2026-11-17T20:00:10.000Z', host: { cpuPercent: null, memory: null, disks: [disk] } };
    const metricsSnapshot = { sampledAt: '2026-11-17T20:00:00.000Z', host: { cpuPercent: 12.5, memory: { usedBytes: 5_000, totalBytes: 10_000 }, disks: [] } };
    // pass private collector data through the production parse boundary
    const sampleDisks = vi.fn(async () => parseResourceSnapshot(JSON.stringify({ ...diskSnapshot, host: { ...diskSnapshot.host, label: 'private-machine', disks: [{ ...disk, id: 'private-id', label: 'private-volume' }] } }))!);
    const sampleMetrics = vi.fn(async () => parseResourceSnapshot(JSON.stringify({ ...metricsSnapshot, host: { ...metricsSnapshot.host, label: 'private-machine' } }))!);
    // publish one complete metrics-only live record
    const streamResources = vi.fn(async (_signal: AbortSignal, publish: (snapshot: Awaited<ReturnType<typeof sampleMetrics>>) => void | Promise<void>) => { await publish(await sampleMetrics()); });
    const serverAdmin = {
      renameServer: async (name: string) => { renamed.push(name); return name.trim() || undefined; },
      setDefaultAgent: async (kind: string) => { defaults.push(kind); return kind; },
      setDavoSettings: async (settings: { enabled: boolean; name: string; context: string }) => { davoSettings.push(settings); return settings; },
      startUpdate,
      updateStatus: async (id: string) => id === 'server_update_operation_1234' ? ({ id, kind: 'update' as const, state: 'running' as const, targetSha }) : undefined,
      // expose fetched upstream state
      updateAvailable: async () => true,
      updatePreview: async () => preview,
      revision: revisionStatus
    };
    const adminApp = await buildApp({ ...config, fileOpenAction: 'preview', flyoutMarkers: true, dynamicWorktrees: false, usagePace: false, resourceMonitoring: true, adapters: { codex: { program: '/usr/local/bin/codex', args: [], env: {}, launchable: true } } }, { auth: new AuthService(hash, Buffer.alloc(32, 19).toString('base64url')), serverAdmin: serverAdmin as never, resourceMonitor: { disks: sampleDisks, metrics: sampleMetrics, stream: streamResources } });
    try {
      const boot = await adminApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const anonymousDisks = await adminApp.inject({ method: 'GET', url: '/api/server/resources/disks', headers: { host: 'agents.example.com' } });
      const anonymousMetrics = await adminApp.inject({ method: 'GET', url: '/api/server/resources/metrics', headers: { host: 'agents.example.com' } });
      const anonymousResourceStream = await adminApp.inject({ method: 'GET', url: '/api/server/resources/live', headers: { host: 'agents.example.com' } });
      const login = await adminApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const authenticatedSession = await adminApp.inject({ method: 'GET', url: '/api/auth/session', headers: { host: headers.host, cookie: headers.cookie } });
      const renamedDeviceSession = await adminApp.inject({ method: 'PATCH', url: '/api/auth/device-name', headers, payload: { deviceName: 'Workshop browser' } });

      const rename = await adminApp.inject({ method: 'PATCH', url: '/api/server/name', headers, payload: { name: 'Garage Server' } });
      const defaultAgent = await adminApp.inject({ method: 'PATCH', url: '/api/server/default-agent', headers, payload: { kind: 'codex' } });
      const unavailableDefault = await adminApp.inject({ method: 'PATCH', url: '/api/server/default-agent', headers, payload: { kind: 'claude' } });
      const invalidDefault = await adminApp.inject({ method: 'PATCH', url: '/api/server/default-agent', headers, payload: { kind: 'unknown' } });
      const davo = await adminApp.inject({ method: 'PATCH', url: '/api/server/davo', headers, payload: { enabled: false, name: 'Riley', context: 'Direct and dry.' } });
      const invalidDavo = await adminApp.inject({ method: 'PATCH', url: '/api/server/davo', headers, payload: { enabled: false, name: ' ', context: '' } });
      const unavailableDavo = await adminApp.inject({ method: 'PATCH', url: '/api/server/davo', headers, payload: { enabled: true, name: 'Riley', context: '' } });
      const update = await adminApp.inject({ method: 'POST', url: '/api/server/update', headers, payload: { expectedTargetSha: targetSha } });
      const status = await adminApp.inject({ method: 'GET', url: '/api/server/update/server_update_operation_1234', headers: { host: headers.host, cookie: headers.cookie } });
      const availability = await adminApp.inject({ method: 'GET', url: '/api/server/update-available', headers: { host: headers.host, cookie: headers.cookie } });
      const revision = await adminApp.inject({ method: 'GET', url: '/api/server/revision', headers: { host: headers.host, cookie: headers.cookie } });
      const repeatedRevision = await adminApp.inject({ method: 'GET', url: '/api/server/revision', headers: { host: headers.host, cookie: headers.cookie } });
      const disks = await adminApp.inject({ method: 'GET', url: '/api/server/resources/disks', headers: { host: headers.host, cookie: headers.cookie } });
      const metrics = await adminApp.inject({ method: 'GET', url: '/api/server/resources/metrics', headers: { host: headers.host, cookie: headers.cookie } });
      const headResourceStream = await adminApp.inject({ method: 'HEAD', url: '/api/server/resources/live', headers: { host: headers.host, cookie: headers.cookie } });
      const resourceStream = await adminApp.inject({ method: 'GET', url: '/api/server/resources/live', headers: { host: headers.host, cookie: headers.cookie } });
      const updatePreview = await adminApp.inject({ method: 'GET', url: '/api/server/update-preview', headers: { host: headers.host, cookie: headers.cookie } });
      // require explicit advisor acknowledgement for flagged previews
      preview = { ...preview, advisory: { required: true, reasons: [{ kind: 'config', paths: ['.env.example'] }] } };
      const unacknowledgedUpdate = await adminApp.inject({ method: 'POST', url: '/api/server/update', headers, payload: { expectedTargetSha: targetSha } });

      expect(rename.json()).toMatchObject({ name: 'Garage Server', server: { name: 'Garage Server' } });
      expect(boot.json()).not.toHaveProperty('resourceMonitoring');
      expect(boot.json()).not.toHaveProperty('fileOpenAction');
      expect(login.json()).toMatchObject({ fileOpenAction: 'preview', flyoutMarkers: true, dynamicWorktrees: false, usagePace: false });
      expect(authenticatedSession.json()).toMatchObject({ fileOpenAction: 'preview', flyoutMarkers: true, dynamicWorktrees: false, usagePace: false });
      expect(renamedDeviceSession.json()).toMatchObject({ fileOpenAction: 'preview', flyoutMarkers: true, dynamicWorktrees: false, usagePace: false });
      expect(login.json().resourceMonitoring).toBe(true);
      expect(authenticatedSession.json().resourceMonitoring).toBe(true);
      expect(renamedDeviceSession.json().resourceMonitoring).toBe(true);
      expect(renamed).toEqual(['Garage Server']);
      expect(defaultAgent.json()).toEqual({ defaultAgent: 'codex' });
      expect(defaults).toEqual(['codex']);
      expect(unavailableDefault.statusCode).toBe(409);
      expect(invalidDefault.statusCode).toBe(400);
      expect(davo.json()).toEqual({ davo: { enabled: false, available: false, name: 'Riley', context: 'Direct and dry.' } });
      expect(davoSettings).toEqual([{ enabled: false, name: 'Riley', context: 'Direct and dry.' }]);
      expect(invalidDavo.statusCode).toBe(400);
      expect(unavailableDavo.statusCode).toBe(409);
      expect(update.statusCode).toBe(202);
      expect(update.json()).toMatchObject({ state: 'queued' });
      expect(startUpdate).toHaveBeenCalledWith(targetSha);
      expect(status.json()).toMatchObject({ state: 'running' });
      expect(availability.json()).toEqual({ available: true, commitCount: 1, targetSha });
      expect(revision.json()).toEqual({ sha: targetSha, committedAt });
      expect(repeatedRevision.json()).toEqual({ sha: targetSha, committedAt });
      expect(anonymousDisks.statusCode).toBe(401);
      expect(anonymousMetrics.statusCode).toBe(401);
      expect(anonymousResourceStream.statusCode).toBe(401);
      expect(disks.json()).toEqual(diskSnapshot);
      expect(sampleDisks).toHaveBeenCalledTimes(1);
      expect(metrics.json()).toEqual(metricsSnapshot);
      expect(sampleMetrics).toHaveBeenCalledTimes(2);
      expect(headResourceStream.statusCode).toBe(404);
      expect(resourceStream.headers['content-type']).toBe('application/x-ndjson; charset=utf-8');
      expect(resourceStream.body).toBe(`${JSON.stringify(metricsSnapshot)}\n`);
      expect(streamResources).toHaveBeenCalledTimes(1);
      expect(updatePreview.json()).toEqual(reviewedPreview);
      expect(unacknowledgedUpdate.statusCode).toBe(409);
    } finally {
      await adminApp.close();
    }
  }, 15_000);

  it('hides disabled resource monitoring without starting collectors', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    // track every collector entry point behind the disabled gate
    const disks = vi.fn(async () => ({ sampledAt: new Date().toISOString(), host: null }));
    const metrics = vi.fn(async () => ({ sampledAt: new Date().toISOString(), host: null }));
    const stream = vi.fn(async () => undefined);
    const adminApp = await buildApp({ ...config, resourceMonitoring: false }, { auth: new AuthService(hash, Buffer.alloc(32, 24).toString('base64url')), resourceMonitor: { disks, metrics, stream } });
    try {
      const boot = await adminApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const anonymous = await adminApp.inject({ method: 'GET', url: '/api/server/resources/metrics', headers: { host: 'agents.example.com' } });
      const login = await adminApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] };
      const responses = await Promise.all([
        adminApp.inject({ method: 'GET', url: '/api/server/resources/disks', headers }),
        adminApp.inject({ method: 'GET', url: '/api/server/resources/metrics', headers }),
        adminApp.inject({ method: 'GET', url: '/api/server/resources/live', headers })
      ]);

      expect(anonymous.statusCode).toBe(401);
      expect(login.json().resourceMonitoring).toBe(false);
      expect(responses.map(response => response.statusCode)).toEqual([404, 404, 404]);
      expect(responses.map(response => response.json())).toEqual([{ error: 'not found' }, { error: 'not found' }, { error: 'not found' }]);
      expect(disks).not.toHaveBeenCalled();
      expect(metrics).not.toHaveBeenCalled();
      expect(stream).not.toHaveBeenCalled();
    } finally {
      await adminApp.close();
    }
  }, 15_000);

  // keep emergency diagnostics and exact stop admission independent of the flyout
  it('serves tmux recovery with monitoring disabled and accepts only a controlled stop batch', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const processes = { available: true, canStop: true, agents: [{ id: 'opaque-a', kind: 'codex' as const, label: 'Codex', pid: 101, recoveryProcessKey: 'process-a' }] };
    const sample = vi.fn(async () => ({ sampledAt: '2026-11-18T17:00:00Z', host: null }));
    const list = vi.fn(async () => processes);
    const stop = vi.fn(async () => ({ available: true, canStop: true, results: [{ id: 'opaque-a', status: 'signal_sent' as const }, { id: 'opaque-b', status: 'stale' as const }] }));
    const app = await buildApp({ ...config, resourceMonitoring: false }, { auth: new AuthService(hash, Buffer.alloc(32, 25).toString('base64url')), recoveryAgents: { list, stop }, recoveryResources: { sample } });
    const host = 'agents.example.com';
    const origin = 'https://agents.example.com';
    const recovery = '/api/server/recovery';
    try {
      expect((await app.inject({ url: recovery, headers: { host } })).statusCode).toBe(401);
      // log in without automatically acquiring an existing controller's lease
      const login = async () => {
        const boot = await app.inject({ url: '/api/auth/bootstrap', headers: { host } });
        const session = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host, origin, 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
        return { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0], 'x-csrf-token': session.json().csrfToken };
      };
      const headers = await login();
      const other = await login();
      const response = await app.inject({ url: recovery, headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual({ ...processes, resources: await sample.mock.results[0].value });
      list.mockRejectedValueOnce(new Error('isolated process failure'));
      expect((await app.inject({ url: recovery, headers })).json()).toMatchObject({ available: false, resources: { sampledAt: '2026-11-18T17:00:00Z' } });

      const url = `${recovery}/agents/stop`;
      const ids = ['opaque-a', 'opaque-b'];
      expect((await app.inject({ method: 'POST', url, headers: other, payload: { ids } })).statusCode).toBe(423);
      expect((await app.inject({ method: 'POST', url, headers: { ...headers, origin: 'https://other.example.com' }, payload: { ids } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url, headers: { ...headers, 'x-csrf-token': 'incorrect' }, payload: { ids } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url, headers, payload: { ids: ['opaque-a', 'opaque-a'] } })).statusCode).toBe(400);
      expect(stop).not.toHaveBeenCalled();
      const stopped = await app.inject({ method: 'POST', url, headers, payload: { ids } });
      expect(stopped.statusCode).toBe(200);
      expect(stopped.json().results.map((result: { status: string }) => result.status)).toEqual(['signal_sent', 'stale']);
      expect(stop).toHaveBeenCalledExactlyOnceWith(ids);
    } finally {
      await app.close();
    }
  }, 15_000);

  // preserve prompt and notification ownership until pane inventory is complete
  it('publishes display-only outage rows without observing or retiring agents', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const agent = stated({ id: 'socket:%1', title: 'Working', home: '/tmp', transport: 'tmux', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' } });
    const notificationCoordinator = new AgentNotificationCoordinator(() => {});
    const notify = vi.spyOn(notificationCoordinator, 'observe');
    const connections = vi.spyOn(AgentConnectionNotifications.prototype, 'observe');
    const observe = vi.spyOn(PromptService.prototype, 'observe').mockResolvedValue();
    const retire = vi.spyOn(PromptService.prototype, 'retireDeparted').mockResolvedValue();
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      app = await buildApp(config, {
        auth: new AuthService(hash, Buffer.alloc(32, 26).toString('base64url')), notifications: notificationCoordinator,
        discovery: { dashboard: async () => ({ generation: 1, agents: [], projects: [], places: [], tmuxOutage: { unavailableSockets: 1, since: '2026-11-18T17:00:00Z' }, tmuxLastKnownAgents: [{ ...agent, stale: true }] }), worktreesNow: () => [], projectsNow: () => [] } as never
      });
      const host = 'agents.example.com';
      const boot = await app.inject({ url: '/api/auth/bootstrap', headers: { host } });
      const session = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host, origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const response = await app.inject({ url: '/api/dashboard', headers: { host, cookie: String(session.headers['set-cookie']).split(';')[0] } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ tmuxOutage: { unavailableSockets: 1 }, agents: [{ id: agent.id, stale: true }] });
      expect((await app.inject({ url: '/healthz' })).json()).toEqual({ ok: true });
      expect(observe).not.toHaveBeenCalled();
      expect(retire).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(connections).toHaveBeenCalledWith([{ agent: { ...agent, stale: true }, context: { projectName: 'tmp', worktreeName: 'tmp', multipleWorktrees: false } }], expect.any(Number));
    } finally {
      await app?.close();
      observe.mockRestore();
      retire.mockRestore();
      connections.mockRestore();
    }
  }, 15_000);

  it('requires the exact reviewed upstream target', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const targetSha = '2'.repeat(40);
    const preview = { available: true, rebuildRetryAvailable: false, baseSha: '1'.repeat(40), targetSha, fastForwardable: true, commitCount: 1, commits: [], commitsTruncated: false, filesTruncated: false, advisory: { required: false, reasons: [] } };
    const startUpdate = vi.fn();
    const serverAdmin = { updatePreview: async () => preview, startUpdate, updateAvailable: async () => true, revision: async () => undefined };
    const adminApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 21).toString('base64url')), serverAdmin: serverAdmin as never });
    try {
      const boot = await adminApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await adminApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      const missing = await adminApp.inject({ method: 'POST', url: '/api/server/update', headers });
      const stale = await adminApp.inject({ method: 'POST', url: '/api/server/update', headers, payload: { expectedTargetSha: '3'.repeat(40) } });

      expect(missing.statusCode).toBe(400);
      expect(stale.statusCode).toBe(409);
      expect(startUpdate).not.toHaveBeenCalled();
    } finally { await adminApp.close(); }
  }, 15_000);

  it('retries the reviewed rebuild after Git already reached its target', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const targetSha = '2'.repeat(40);
    const preview = { available: false, rebuildRetryAvailable: true, baseSha: targetSha, targetSha, fastForwardable: true, commitCount: 0, commits: [], commitsTruncated: false, filesTruncated: false, advisory: { required: false, reasons: [] } };
    const startUpdate = vi.fn(async () => ({ id: 'server_update_retry_123456', kind: 'update' as const, state: 'queued' as const, targetSha }));
    const serverAdmin = { updatePreview: async () => preview, startUpdate, updateAvailable: async () => false, revision: async () => undefined };
    const adminApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 22).toString('base64url')), serverAdmin: serverAdmin as never });
    try {
      const boot = await adminApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await adminApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      const retry = await adminApp.inject({ method: 'POST', url: '/api/server/update', headers, payload: { expectedTargetSha: targetSha } });

      expect(retry.statusCode).toBe(202);
      expect(startUpdate).toHaveBeenCalledWith(targetSha);
    } finally { await adminApp.close(); }
  }, 15_000);

  // a browser handoff keeps the advisor until the host update completes
  it('shares one target-pinned update advisor across controllers', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const directory = await mkdtemp(join(tmpdir(), 'rac-update-advisor-api-'));
    const targetSha = '2'.repeat(40);
    const advisorId = 'update-advisor';
    const socket = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const pendingAgent = stated({ id: advisorId, pane: { paneId: '%8', sessionId: 'socket:$8', socketFingerprint: 'socket' }, home: '/host/repo', displayLabel: updateAdvisorPendingLabel(targetSha), title: 'Ready' });
    const readyAgent = { ...pendingAgent, displayLabel: updateAdvisorLabel(targetSha) };
    const oldAgent = { ...pendingAgent, id: 'old-update-advisor', pane: { ...pendingAgent.pane, paneId: '%7', sessionId: 'socket:$7' } };
    const preview = { available: true, rebuildRetryAvailable: false, baseSha: '1'.repeat(40), targetSha, fastForwardable: true, commitCount: 1, commits: [], commitsTruncated: false, filesTruncated: false, advisory: { required: true, reasons: [{ kind: 'config', paths: ['.env.example'] }] } };
    let launched = false;
    let advisorReady = false;
    let advisorStarted = false;
    let advisorClosed = false;
    let oldAdvisorClosed = false;
    const discovery = { worktreesNow: () => [],
      dashboard: async () => ({ generation: launched ? 2 : 1, places: [], agents: [...(oldAdvisorClosed ? [] : [oldAgent]), ...(launched && !advisorClosed ? [stated({ ...(advisorReady ? readyAgent : pendingAgent), title: advisorStarted ? '⠋ Reviewing' : 'Ready' })] : [])], projects: [] }),
      target: async (id: string) => launched && !advisorClosed && id === advisorId ? { agent: stated({ ...(advisorReady ? readyAgent : pendingAgent), title: advisorStarted ? '⠋ Reviewing' : 'Ready' }), socket } : !oldAdvisorClosed && id === oldAgent.id ? { agent: oldAgent, socket } : undefined
    };
    const launch = { launchUpdateAdvisor: vi.fn(async () => { launched = true; advisorReady = false; advisorStarted = false; advisorClosed = false; return true; }) };
    const tmux = { pastePrompt: vi.fn(async () => true), capture: vi.fn(async () => '› Inspect the fixed committed range without changing it. '), sendKeys: vi.fn(async (_socket: unknown, _pane: string, keys: string[]) => { if (keys.includes('Enter')) advisorStarted = true; return true; }), label: vi.fn(async () => { advisorReady = true; return true; }), close: vi.fn(async (_socket: unknown, paneId: string) => {
      // close interrupted launches immediately
      if (paneId === oldAgent.pane.paneId) oldAdvisorClosed = true;
      // track cleanup of the shared pane
      if (paneId === readyAgent.pane.paneId) advisorClosed = true;
      return true;
    }) };
    const serverAdmin = {
      updatePreview: async () => preview,
      updateAdvisor: () => ({ repository: '/host/repo', prompt: 'Inspect the fixed committed range without changing it.' }),
      updateAvailable: async () => true,
      activeUpdateTarget: async () => undefined,
      startUpdate: async () => ({ id: 'server_update_advisor_1234', kind: 'update' as const, state: 'queued' as const, targetSha }),
      updateStatus: async () => ({ id: 'server_update_advisor_1234', kind: 'update' as const, state: 'complete' as const, targetSha }),
      revision: async () => undefined
    };
    const adminApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 23).toString('base64url')), discovery: discovery as never, launch: launch as never, tmux: tmux as never, serverAdmin: serverAdmin as never, queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')) });
    try {
      const boot = await adminApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await adminApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      // overlapping opens must submit the advisor prompt only once
      const opened = await Promise.all(Array.from({ length: 5 }, () => adminApp.inject({ method: 'POST', url: '/api/server/update-advisor', headers, payload: { targetSha } })));
      for (const advisor of opened) {
        expect(advisor.statusCode).toBe(201);
        expect(advisor.json()).toEqual({ agentId: advisorId, targetSha });
      }
      expect(tmux.close).toHaveBeenCalledWith(socket, oldAgent.pane.paneId);
      expect(tmux.close).not.toHaveBeenCalledWith(socket, readyAgent.pane.paneId);

      // stale browser code cannot dismiss the shared pane
      const closeAdvisor = await adminApp.inject({ method: 'DELETE', url: '/api/server/update-advisor', headers, payload: { targetSha } });
      expect(closeAdvisor.statusCode).toBe(404);
      expect(advisorClosed).toBe(false);

      const secondBoot = await adminApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: headers.host } });
      const secondLogin = await adminApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: headers.host, origin: headers.origin, 'x-csrf-token': secondBoot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const secondHeaders = { ...headers, cookie: String(secondLogin.headers['set-cookie']).split(';')[0], 'x-csrf-token': secondLogin.json().csrfToken };
      const inactiveOpen = await adminApp.inject({ method: 'POST', url: '/api/server/update-advisor', headers: secondHeaders, payload: { targetSha } });
      expect(inactiveOpen.statusCode).toBe(423);
      await adminApp.inject({ method: 'POST', url: '/api/auth/take-control', headers: secondHeaders, payload: { deviceName: 'Second browser' } });
      const resumed = await adminApp.inject({ method: 'POST', url: '/api/server/update-advisor', headers: secondHeaders, payload: { targetSha } });
      expect(resumed.statusCode).toBe(201);
      expect(resumed.json()).toEqual({ agentId: advisorId, targetSha });

      const update = await adminApp.inject({ method: 'POST', url: '/api/server/update', headers: secondHeaders, payload: { expectedTargetSha: targetSha, advisoryAcknowledged: true } });
      expect(update.statusCode).toBe(202);
      expect(advisorClosed).toBe(false);
      const status = await adminApp.inject({ method: 'GET', url: '/api/server/update/server_update_advisor_1234', headers: secondHeaders });

      expect(status.statusCode).toBe(200);
      expect(launch.launchUpdateAdvisor).toHaveBeenCalledTimes(1);
      expect(launch.launchUpdateAdvisor).toHaveBeenCalledWith('/host/repo', targetSha);
      expect(tmux.pastePrompt).toHaveBeenCalledTimes(1);
      expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
      expect(tmux.sendKeys).toHaveBeenCalledWith(socket, pendingAgent.pane.paneId, ['Enter']);
      // the advisor is submitted with Enter, never Codex's Tab queue key
      expect(tmux.sendKeys.mock.calls.every(call => !(call[2] as string[]).includes('Tab'))).toBe(true);
      expect(tmux.label).toHaveBeenCalledWith(socket, pendingAgent.pane.paneId, readyAgent.displayLabel);
      expect(tmux.close).toHaveBeenCalledWith(socket, readyAgent.pane.paneId);
    } finally { await adminApp.close(); await rm(directory, { recursive: true, force: true }); }
  }, 15_000);

  // a completed status can clean up recovered panes without touching a colliding active target
  it('cleans the exact completed advisor and defers ambiguous legacy cleanup', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const targetSha = '2'.repeat(40);
    const collidingSha = `${targetSha.slice(0, 7)}${'3'.repeat(33)}`;
    const socket = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const legacy = stated({ id: 'legacy-advisor', pane: { paneId: '%7', sessionId: 'socket:$7', socketFingerprint: 'socket' }, home: '/host/repo', displayLabel: 'Update Advisor 2222222', title: 'Ready' });
    const completed = { ...legacy, id: 'complete-advisor', pane: { ...legacy.pane, paneId: '%8' }, displayLabel: updateAdvisorLabel(targetSha) };
    const active = { ...legacy, id: 'active-advisor', pane: { ...legacy.pane, paneId: '%9' }, displayLabel: updateAdvisorLabel(collidingSha) };
    const agents = new Map([legacy, completed, active].map(agent => [agent.id, agent]));
    let activeTarget: string | undefined = collidingSha;
    let dashboardFails = false;
    const discovery = { worktreesNow: () => [],
      // preserve the cleanup retry path after a discovery failure
      dashboard: async () => {
        if (dashboardFails) throw new Error('tmux unavailable');
        return { generation: 1, places: [], agents: [...agents.values()], projects: [] };
      },
      // resolve only a pane that has not been closed
      target: async (id: string) => agents.has(id) ? { agent: agents.get(id), socket } : undefined
    };
    // remove only the pane selected by the live server cleanup
    const tmux = { close: vi.fn(async (_socket: unknown, paneId: string) => agents.delete([...agents.values()].find(agent => agent.pane.paneId === paneId)?.id ?? '')) };
    const serverAdmin = { updateStatus: async () => ({ id: 'server_update_advisor_1234', kind: 'update' as const, state: 'complete' as const, targetSha }), updateAvailable: async () => false, activeUpdateTarget: async () => activeTarget, revision: async () => undefined };
    const adminApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 25).toString('base64url')), discovery: discovery as never, tmux: tmux as never, serverAdmin: serverAdmin as never });
    try {
      const boot = await adminApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await adminApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      // leave a discovered pane alone while discovery is unavailable
      dashboardFails = true;
      const status = await adminApp.inject({ method: 'GET', url: '/api/server/update/server_update_advisor_1234', headers });
      expect(status.statusCode).toBe(200);
      expect(tmux.close).not.toHaveBeenCalled();
      dashboardFails = false;
      const retried = await adminApp.inject({ method: 'GET', url: '/api/server/update/server_update_advisor_1234', headers });
      expect(retried.statusCode).toBe(200);
      expect(tmux.close).toHaveBeenCalledExactlyOnceWith(socket, completed.pane.paneId);
      activeTarget = undefined;
      await adminApp.inject({ method: 'GET', url: '/api/server/update/server_update_advisor_1234', headers });
      expect(tmux.close).toHaveBeenCalledWith(socket, legacy.pane.paneId);
      expect(tmux.close).not.toHaveBeenCalledWith(socket, active.pane.paneId);
    } finally { await adminApp.close(); }
  }, 15_000);

  // deduplicate only exact matches and leave an actively updating revision alone
  it('reuses the newest exact advisor without reusing a colliding active or legacy pane', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const targetSha = '2'.repeat(40);
    const activeSha = `${targetSha.slice(0, 7)}${'3'.repeat(33)}`;
    const socket = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const older = stated({ id: 'older-advisor', pane: { paneId: '%8', sessionId: 'socket:$8', socketFingerprint: 'socket' }, home: '/host/repo', displayLabel: updateAdvisorLabel(targetSha), title: 'Framework' });
    const newer = { ...older, id: 'newer-advisor', pane: { ...older.pane, paneId: '%9', sessionId: 'socket:$9' }, title: 'remoteagents' };
    const active = { ...older, id: 'active-advisor', pane: { ...older.pane, paneId: '%10' }, displayLabel: updateAdvisorLabel(activeSha) };
    const legacy = { ...older, id: 'legacy-advisor', pane: { ...older.pane, paneId: '%11' }, displayLabel: 'Update Advisor v4 2222222' };
    let olderClosed = false;
    const discovery = { worktreesNow: () => [],
      dashboard: async () => ({ generation: 1, places: [], agents: [...(olderClosed ? [] : [older]), newer, active, legacy], projects: [] }),
      // let the route see the same candidates as its inventory
      target: async (id: string) => {
        const agent = [...(olderClosed ? [] : [older]), newer, active, legacy].find(candidate => candidate.id === id);
        return agent === undefined ? undefined : { agent, socket };
      }
    };
    const launch = { launchUpdateAdvisor: vi.fn(async () => true) };
    const tmux = { pastePrompt: vi.fn(async () => true), queue: vi.fn(async () => true), close: vi.fn(async (_socket: unknown, paneId: string) => { if (paneId === older.pane.paneId) olderClosed = true; return true; }) };
    const preview = { available: true, rebuildRetryAvailable: false, baseSha: '1'.repeat(40), targetSha, fastForwardable: true, commitCount: 1, commits: [], commitsTruncated: false, filesTruncated: false, advisory: { required: true, reasons: [{ kind: 'config', paths: ['.env.example'] }] } };
    const serverAdmin = { updatePreview: async () => preview, updateAdvisor: () => ({ repository: '/host/repo', prompt: 'Inspect the fixed committed range without changing it.' }), updateAvailable: async () => true, activeUpdateTarget: async () => activeSha, revision: async () => undefined };
    const adminApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 24).toString('base64url')), discovery: discovery as never, launch: launch as never, tmux: tmux as never, serverAdmin: serverAdmin as never });
    try {
      const boot = await adminApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await adminApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      const advisor = await adminApp.inject({ method: 'POST', url: '/api/server/update-advisor', headers, payload: { targetSha } });

      expect(advisor.statusCode).toBe(201);
      expect(advisor.json()).toEqual({ agentId: newer.id, targetSha });
      expect(tmux.close).toHaveBeenCalledExactlyOnceWith(socket, older.pane.paneId);
      expect(launch.launchUpdateAdvisor).not.toHaveBeenCalled();
      expect(tmux.pastePrompt).not.toHaveBeenCalled();
    } finally { await adminApp.close(); }
  }, 15_000);

  // hold a launch across an upstream change and a later cleanup across another open
  it('serializes different targets through launch, supersession and completion cleanup', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const firstSha = '2'.repeat(40);
    const secondSha = '3'.repeat(40);
    const activeSha = '4'.repeat(40);
    const socket = { fingerprint: 'socket', path: '/host-tmux/default', device: 1, inode: 2 };
    const prompt = 'Inspect the fixed committed range without changing it.';
    // give every target a different pane
    const pane = (sha: string, paneId: string, displayLabel: string) => stated({ id: sha, pane: { paneId, sessionId: `socket:${paneId}`, socketFingerprint: 'socket' }, home: '/host/repo', displayLabel, title: 'Ready' });
    const agents = new Map([[activeSha, pane(activeSha, '%7', updateAdvisorLabel(activeSha))]]);
    let targetSha = firstSha;
    const launchStarted = Promise.withResolvers<void>();
    const allowLaunch = Promise.withResolvers<void>();
    const cleanupStarted = Promise.withResolvers<void>();
    const allowCleanup = Promise.withResolvers<void>();
    const overlappingRequest = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let previewChecks = 0;
    const discovery = { worktreesNow: () => [],
      dashboard: async () => ({ generation: 1, places: [], agents: [...agents.values()], projects: [] }),
      target: async (id: string) => agents.has(id) ? { agent: agents.get(id), socket } : undefined
    };
    const launch = {
      // keep the older launch between its inventory and pane creation
      launchUpdateAdvisor: async (_repository: string, sha: string) => {
        if (sha === firstSha) { launchStarted.resolve(); await allowLaunch.promise; }
        agents.set(sha, pane(sha, sha === firstSha ? '%8' : '%9', updateAdvisorPendingLabel(sha)));
        return true;
      }
    };
    // update only a still-live fixture pane
    const changePane = (paneId: string, change: (agent: ReturnType<typeof pane>) => void): boolean => {
      const agent = [...agents.values()].find(candidate => candidate.pane.paneId === paneId);
      if (agent === undefined) return false;
      change(agent);
      return true;
    };
    const tmux = {
      pastePrompt: async () => true, capture: async () => `› ${prompt} `,
      // show the composer has submitted
      sendKeys: async (_socket: unknown, paneId: string) => changePane(paneId, agent => { agent.title = '⠋ Reviewing'; }),
      // persist the transition to a reusable advisor
      label: async (_socket: unknown, paneId: string, label: string) => changePane(paneId, agent => { agent.displayLabel = label; }),
      // hold completion cleanup while a separate browser open is admitted
      close: async (_socket: unknown, paneId: string) => {
        if (paneId === '%9') { cleanupStarted.resolve(); await allowCleanup.promise; }
        return changePane(paneId, agent => { agents.delete(agent.id); });
      }
    };
    const serverAdmin = {
      // count preview reads when the request actually enters the advisor lifecycle
      updatePreview: async () => {
        previewChecks += 1;
        return { available: true, rebuildRetryAvailable: false, baseSha: '1'.repeat(40), targetSha, fastForwardable: true, commitCount: 1, commits: [], commitsTruncated: false, filesTruncated: false, advisory: { required: true, reasons: [] } };
      },
      updateAdvisor: () => ({ repository: '/host/repo', prompt }),
      activeUpdateTarget: async () => activeSha,
      updateStatus: async () => ({ id: 'server_update_advisor_1234', kind: 'update' as const, state: 'complete' as const, targetSha: secondSha }),
      revision: async () => undefined
    };
    const adminApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 26).toString('base64url')), discovery: discovery as never, launch: launch as never, tmux: tmux as never, serverAdmin: serverAdmin as never });
    // wait until the competing handler has reached its first async boundary
    adminApp.addHook('preHandler', async request => {
      const admitted = overlappingRequest[Number(request.headers['x-test-overlap'])];
      if (admitted !== undefined) setImmediate(() => admitted.resolve());
    });
    try {
      const boot = await adminApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await adminApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      // open the pinned target and optionally signal competing admission
      const open = (sha: string, overlap?: string) => adminApp.inject({ method: 'POST', url: '/api/server/update-advisor', headers: { ...headers, ...(overlap === undefined ? {} : { 'x-test-overlap': overlap }) }, payload: { targetSha: sha } });

      const first = open(firstSha);
      await launchStarted.promise;
      targetSha = secondSha;
      const second = open(secondSha, '0');
      await overlappingRequest[0]!.promise;
      const checksWhileLaunching = previewChecks;
      allowLaunch.resolve();
      expect((await first).statusCode).toBe(201);
      expect((await second).statusCode).toBe(201);
      expect(checksWhileLaunching).toBe(1);
      expect([...agents.keys()]).toEqual([activeSha, secondSha]);

      const complete = adminApp.inject({ method: 'GET', url: '/api/server/update/server_update_advisor_1234', headers });
      await cleanupStarted.promise;
      targetSha = activeSha;
      const resumed = open(activeSha, '1');
      await overlappingRequest[1]!.promise;
      const checksWhileCleaning = previewChecks;
      allowCleanup.resolve();
      expect((await complete).statusCode).toBe(200);
      expect((await resumed).json()).toEqual({ agentId: activeSha, targetSha: activeSha });
      expect(checksWhileCleaning).toBe(2);
      expect([...agents.keys()]).toEqual([activeSha]);
    } finally {
      allowLaunch.resolve();
      allowCleanup.resolve();
      await adminApp.close();
    }
  }, 15_000);
});

describe('project browser security boundary', () => {
  // permit parent-owned capabilities without granting embedded origins native access
  it('limits brokered geolocation and clipboard to the console origin', async () => {
    const app = await buildApp(config, { auth: new AuthService('$argon2id$unused', Buffer.alloc(32, 13).toString('base64url')) });
    try {
      const response = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      expect(response.statusCode).toBe(200);
      expect(response.headers['permissions-policy']).toBe('camera=(), microphone=(self), geolocation=(self), clipboard-read=(self), clipboard-write=(self)');
    } finally { await app.close(); }
  });

  // allow direct browser navigation without widening other resource policies
  it('allows HTTP(S) iframe navigation only', async () => {
    const app = await buildApp({ ...config, projects: [testProject({ projectUrl: 'https://external.example.com', worktreeOverrides: [
      { path: '/repo-feature', projectUrl: 'https://feature.example.com', projectPort: 4000 },
      { path: '/repo-shared', projectUrl: 'https://project.example.com', projectPort: 3000 },
      { path: '/repo-readonly', commands: {} }
    ] })] }, { auth: new AuthService('$argon2id$unused', Buffer.alloc(32, 13).toString('base64url')) });
    try {
      const response = await app.inject({ method: 'GET', url: '/', headers: { host: 'agents.example.com' } });
      const policy = String(response.headers['content-security-policy']);
      const sources = policy.match(/(?:^|;)\s*frame-src\s+([^;]+)/u)?.[1]?.trim().split(/\s+/u);
      expect(sources).toEqual(["'self'", 'http:', 'https:']);
      expect(policy).toContain("default-src 'self'");
      expect(policy).toContain("connect-src 'self' wss://agents.example.com");
      expect(policy).not.toContain("'unsafe-eval'");
      expect(policy).not.toContain('external.example.com');
      expect(policy).not.toContain('feature.example.com');
      expect(policy).not.toContain('project.example.com');
    } finally { await app.close(); }
  });
});

describe('client control', () => {
  // require deliberate takeover even after a browser stops sending heartbeats
  it('automatically activates the first client and lets another client take control', async () => {
    let now = 1_000;
    const ownerFile = join(queueDirectory!, 'control-owner.json');
    const control = await ControlService.persisted(ownerFile, () => now, 100);
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const names = new Map<string, string>();
    const devices = {
      get: async (sessionId: string) => names.get(sessionId),
      set: async (sessionId: string, name: string) => {
        const normalized = name.trim();
        if (!normalized) return undefined;
        names.set(sessionId, normalized);
        return normalized;
      }
    };
    const controlApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 5).toString('base64url')), control, devices: devices as never });
    const login = async () => {
      const boot = await controlApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const response = await controlApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      return { response, cookie: String(response.headers['set-cookie']).split(';')[0] };
    };
    const first = await login();
    const firstHeaders = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: first.cookie, 'x-csrf-token': first.response.json().csrfToken };
    const unnamedFirst = await controlApp.inject({ method: 'POST', url: '/api/auth/take-control', headers: firstHeaders });
    const namedFirst = await controlApp.inject({ method: 'POST', url: '/api/auth/take-control', headers: firstHeaders, payload: { deviceName: 'Studio Mac' } });
    const second = await login();
    expect(first.response.json().active).toBe(true);
    expect(first.response.json().deviceName).toBeUndefined();
    expect(unnamedFirst.statusCode).toBe(400);
    expect(namedFirst.json()).toMatchObject({ active: true, deviceName: 'Studio Mac', controllingDeviceName: 'Studio Mac' });
    const invalidRename = await controlApp.inject({ method: 'PATCH', url: '/api/auth/device-name', headers: firstHeaders, payload: { deviceName: '   ' } });
    const renamedFirst = await controlApp.inject({ method: 'PATCH', url: '/api/auth/device-name', headers: firstHeaders, payload: { deviceName: 'Studio Display' } });
    expect(invalidRename.statusCode).toBe(400);
    expect(renamedFirst.json()).toMatchObject({ active: true, deviceName: 'Studio Display', controllingDeviceName: 'Studio Display' });
    const dashboardTicket = await controlApp.inject({ method: 'POST', url: '/api/dashboard/ticket', headers: firstHeaders });
    expect(dashboardTicket.statusCode).toBe(200);
    expect(dashboardTicket.json().ticket).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(second.response.json().active).toBe(false);
    expect(second.response.json().controllingDeviceName).toBe('Studio Mac');
    const secondHeaders = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: second.cookie, 'x-csrf-token': second.response.json().csrfToken };
    const blocked = await controlApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: 'agents.example.com', cookie: second.cookie } });
    const blockedTicket = await controlApp.inject({ method: 'POST', url: '/api/dashboard/ticket', headers: secondHeaders });
    expect(blocked.statusCode).toBe(423);
    expect(blockedTicket.statusCode).toBe(423);
    // passive refreshes and protected routes cannot acquire an expired lease
    now += 101;
    const idleSession = await controlApp.inject({ method: 'GET', url: '/api/auth/session', headers: secondHeaders });
    expect(idleSession.json().active).toBe(false);
    expect((await controlApp.inject({ method: 'GET', url: '/api/dashboard', headers: secondHeaders })).statusCode).toBe(423);
    expect((await controlApp.inject({ method: 'POST', url: '/api/dashboard/ticket', headers: secondHeaders })).statusCode).toBe(423);
    const unnamedSecond = await controlApp.inject({ method: 'POST', url: '/api/auth/take-control', headers: secondHeaders });
    const take = await controlApp.inject({ method: 'POST', url: '/api/auth/take-control', headers: secondHeaders, payload: { deviceName: 'Kitchen iPad' } });
    expect(unnamedSecond.statusCode).toBe(400);
    expect(take.json()).toMatchObject({ active: true, deviceName: 'Kitchen iPad', controllingDeviceName: 'Kitchen iPad' });
    const displaced = await controlApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: 'agents.example.com', cookie: first.cookie } });
    const displacedSession = await controlApp.inject({ method: 'GET', url: '/api/auth/session', headers: { host: 'agents.example.com', cookie: first.cookie } });
    expect(displaced.statusCode).toBe(423);
    expect(displacedSession.json()).toMatchObject({ active: false, deviceName: 'Studio Display', controllingDeviceName: 'Kitchen iPad' });
    // an old controller cannot steal control back when the new controller sleeps
    now += 101;
    expect((await controlApp.inject({ method: 'GET', url: '/api/auth/session', headers: firstHeaders })).json().active).toBe(false);
    expect((await controlApp.inject({ method: 'GET', url: '/api/auth/session', headers: secondHeaders })).json().active).toBe(true);
    await controlApp.close();
    // reconnect only the persisted owner after a server restart
    const restartedControl = await ControlService.persisted(ownerFile, () => now, 100);
    const restartedApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 5).toString('base64url')), control: restartedControl, devices: devices as never });
    try {
      // a displaced browser arriving first cannot claim the disconnected owner
      expect((await restartedApp.inject({ method: 'GET', url: '/api/auth/session', headers: firstHeaders })).json().active).toBe(false);
      expect((await restartedApp.inject({ method: 'POST', url: '/api/dashboard/ticket', headers: firstHeaders })).statusCode).toBe(423);
      const restored = await restartedApp.inject({ method: 'GET', url: '/api/auth/session', headers: secondHeaders });
      expect(restored.json()).toMatchObject({ active: true, deviceName: 'Kitchen iPad', controllingDeviceName: 'Kitchen iPad' });
      expect((await restartedApp.inject({ method: 'POST', url: '/api/dashboard/ticket', headers: secondHeaders })).statusCode).toBe(200);
      // the displaced client must explicitly take control again
      const reclaimed = await restartedApp.inject({ method: 'POST', url: '/api/auth/take-control', headers: firstHeaders });
      expect(reclaimed.json()).toMatchObject({ active: true, controllingDeviceName: 'Studio Display' });
      expect((await restartedApp.inject({ method: 'GET', url: '/api/auth/session', headers: secondHeaders })).json().active).toBe(false);
    } finally { await restartedApp.close(); }
  }, 15_000);

  // signing out must not retain the cookie when the ownership store is unavailable
  it('clears authentication even when releasing durable ownership fails', async () => {
    const auth = new AuthService('$argon2id$unused', Buffer.alloc(32, 5).toString('base64url'));
    const current = { id: 'a'.repeat(43), csrf: 'csrf-token' };
    const control = new ControlService();
    await control.take(current.id);
    vi.spyOn(control, 'release').mockRejectedValue(new Error('ownership storage unavailable'));
    const controlApp = await buildApp(config, { auth, control });
    // close the isolated app even if the failure response regresses
    try {
      const response = await controlApp.inject({ method: 'POST', url: '/api/auth/logout', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: `__Host-rac=${auth.sign(current)}`, 'x-csrf-token': current.csrf } });
      expect(response.statusCode).toBe(500);
      expect(response.headers['set-cookie']).toContain('__Host-rac=;');
      expect(response.headers['set-cookie']).toContain('Expires=Thu, 01 Jan 1970');
      expect(control.release).toHaveBeenCalledWith(current.id);
    } finally {
      await controlApp.close();
    }
  });

  it('registers every authenticated client without pushing silent notification dismissals', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const subscribed: unknown[] = [];
    const messages: unknown[] = [];
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = { ...stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', worktreeId: 'cora', title: 'Ready' }), recoveryProcessKey: 'first-birth' };
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    // model readiness before the public-key endpoint responds
    const push = { initialize: async () => {}, enabled: true, publicKey: 'public-key', subscribe: async (subscription: unknown) => { subscribed.push(subscription); return true; }, notify: async (message: unknown) => { messages.push(message); } };
    const notifications = new AgentNotificationCoordinator(() => {}, 0);
    const notificationLifecycle = new NotificationLifecycle(null);
    notifications.useLifecycle(notificationLifecycle);
    notificationLifecycle.observe([agent]);
    notifications.observe(stated({ ...agent, title: '⠋ Working' }));
    notifications.observe(agent);
    await new Promise(resolve => setTimeout(resolve, 0));
    const discovery = { worktreesNow: () => [worktree], target: async (id: string) => id === agent.id ? { agent, socket } : undefined, dashboard: async () => ({ generation: 1, places: [], agents: [agent], projects: [] }) };
    const pushApp = await buildApp({ ...config }, { auth: new AuthService(hash, Buffer.alloc(32, 6).toString('base64url')), discovery: discovery as never, push: push as never, notifications, notificationLifecycle });
    const login = async () => {
      const boot = await pushApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const response = await pushApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      return { response, cookie: String(response.headers['set-cookie']).split(';')[0] };
    };
    const active = await login();
    const inactive = await login();
    expect(inactive.response.json().active).toBe(false);
    const key = await pushApp.inject({ method: 'GET', url: '/api/push/public-key', headers: { host: 'agents.example.com', cookie: inactive.cookie } });
    expect(key.json()).toEqual({ publicKey: 'public-key', notificationChannel: 'browser' });
    const registration = await pushApp.inject({ method: 'POST', url: '/api/push/subscriptions', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: inactive.cookie, 'x-csrf-token': inactive.response.json().csrfToken }, payload: { endpoint: 'https://push.example.com/subscription', keys: { p256dh: 'key', auth: 'auth' } } });
    const unreadDashboard = await pushApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: 'agents.example.com', cookie: active.cookie } });
    const dismissal = await pushApp.inject({ method: 'POST', url: `/api/agents/${encodeURIComponent(agent.id)}/notifications/dismiss`, headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: active.cookie, 'x-csrf-token': active.response.json().csrfToken }, payload: { protocolVersion: 2, cursor: unreadDashboard.json().agents[0].notificationCursor, completionId: unreadDashboard.json().agents[0].completionId } });
    const viewedDashboard = await pushApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: 'agents.example.com', cookie: active.cookie } });
    expect(registration.statusCode).toBe(204);
    expect(subscribed).toHaveLength(1);
    expect(unreadDashboard.json().agents[0].unread).toBe(true);
    expect(unreadDashboard.json().agents[0].notificationEvent).toMatchObject({
      schemaVersion: 1,
      eventId: unreadDashboard.json().agents[0].completionId,
      kind: 'finished',
      agentId: agent.id,
      tag: `agent-status-${agent.id}`,
      displayTag: `rac-v1-agent-status-${agent.id}`,
      worktreeId: 'cora'
    });
    expect(unreadDashboard.json().agents[0].notificationState).toEqual({
      eventEpoch: unreadDashboard.json().agents[0].notificationEvent.eventEpoch,
      eventSequence: unreadDashboard.json().agents[0].notificationEvent.eventSequence
    });
    expect(unreadDashboard.json().agents[0].notificationSuppressed).toBe(false);
    vi.spyOn(notifications, 'notificationSuppressed').mockReturnValue(true);
    const suppressedDashboard = await pushApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: 'agents.example.com', cookie: active.cookie } });
    expect(suppressedDashboard.json().agents[0].notificationSuppressed).toBe(true);
    expect(dismissal.statusCode).toBe(204);
    expect(viewedDashboard.json().agents[0].unread).toBe(false);
    expect(viewedDashboard.json().agents[0].notificationEvent).toBeUndefined();
    expect(viewedDashboard.json().agents[0].notificationState.eventSequence).toBeGreaterThan(unreadDashboard.json().agents[0].notificationState.eventSequence);
    expect(messages).toEqual([]);
    notifications.stop();
    await pushApp.close();
  }, 15_000);

  // the old page suppression bit fences external-channel duplicates without losing identities
  it('suppresses legacy dashboard alerts while preserving exact reconciliation metadata', async () => {
    vi.stubEnv('RAC_DAVO_STATE_FILE', join(queueDirectory!, 'davo-state.json'));
    const agent = { ...stated({ id: 'legacy-page:%1', pane: { paneId: '%1', sessionId: 'legacy-page:$1', socketFingerprint: 'legacy-page' }, home: '/fixture', title: 'Ready' }), recoveryProcessKey: 'first-birth' };
    const notifications = new AgentNotificationCoordinator(() => {}, 0);
    const notificationLifecycle = new NotificationLifecycle(null);
    notifications.useLifecycle(notificationLifecycle);
    notificationLifecycle.observe([agent]);
    notifications.observe(stated({ ...agent, title: '⠋ Working' }));
    notifications.observe(agent);
    await new Promise(resolve => setTimeout(resolve, 0));
    // isolate the dashboard from host panes and provider requests
    const discovery = { worktreesNow: () => [], dashboard: async () => ({ generation: 1, places: [], agents: [agent], projects: [] }) };
    const pushApp = await buildApp({ ...config, notifications: { channel: 'join', join: { apiKey: 'fixture-key', deviceIds: ['fixture-device'], group: 'RAC' } } }, { auth: await testAuthService(), discovery: discovery as never, notifications, notificationLifecycle });
    try {
      const headers = await authenticatedHeaders(pushApp);
      const response = await pushApp.inject({ method: 'GET', url: '/api/dashboard', headers });
      expect(response.statusCode).toBe(200);
      expect(response.json().agents[0]).toMatchObject({ notificationSuppressed: true, unread: true });
      expect(response.json().agents[0].notificationEvent).toEqual(notifications.notificationEvent(agent));
      expect(response.json().agents[0].notificationState).toEqual(notifications.notificationState(agent));
      expect(response.json().agents[0].notificationEvent).toMatchObject({ kind: 'finished', schemaVersion: 1 });
    } finally { notifications.stop(); await pushApp.close(); }
  }, 15_000);
});

describe('agent launches', () => {
  it('waits for a discovered Codex pane and returns its id to the client', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const agent = stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/home/ubuntu', placeId: 'scratch:/home/ubuntu', title: '' });
    // an Agent at another Place appears first; only the Scratch Place's is the launched one
    const stranger = stated({ id: 'socket:%2', pane: { paneId: '%2', sessionId: 'socket:$2', socketFingerprint: 'socket' }, home: '/srv/tools', placeId: 'scratch:/srv/tools', title: '' });
    let dashboards = 0;
    const discovery = { worktreesNow: () => [], dashboard: async () => ({ generation: ++dashboards, places: [], agents: dashboards === 1 ? [] : dashboards === 2 ? [stranger] : [stranger, agent], projects: [] }) };
    const launch = { launch: async () => true, launchHome: async () => true, scratchPlace: async () => ({ id: 'scratch:/home/ubuntu', home: '/home/ubuntu' }) };
    const launchApp = await buildApp({ ...config, adapters: launchAdapters }, { auth: new AuthService(hash, Buffer.alloc(32, 3).toString('base64url')), discovery: discovery as never, launch: launch as never });
    try {
      const boot = await launchApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await launchApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const response = await launchApp.inject({ method: 'POST', url: '/api/agents/launch', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie, 'x-csrf-token': login.json().csrfToken } });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ agentId: agent.id });
    } finally { await launchApp.close(); }
  }, 15_000);

  // the cached dashboard can miss a sibling already visible to launch discovery
  it('excludes an already running scratch agent missing from the cached dashboard', async () => {
    const scratch = { id: 'scratch:/home/ubuntu', home: '/home/ubuntu' };
    const sibling = stated({ id: 'socket:%1', home: scratch.home, placeId: scratch.id, title: 'Ready' });
    const agent = stated({ id: 'socket:%2', home: scratch.home, placeId: scratch.id, title: 'Ready' });
    let launched = false;
    let ready = false;
    const discovery = {
      worktreesNow: () => [],
      // expose the sibling only to the fresh inventory used by launch polling
      dashboard: async () => ({ generation: 1, places: [], agents: [], projects: [] }),
      launchAgents: async () => ({ agents: ready ? [sibling, agent] : [sibling] })
    };
    const launch = {
      scratchPlace: async () => scratch,
      // the requested agent becomes visible only after a poll delay
      launchHome: async () => { launched = true; return true; }
    };
    const launchApp = await buildApp({ ...config, adapters: launchAdapters }, {
      auth: await testAuthService(), discovery: discovery as never, launch: launch as never,
      // move the new agent into discovery after the sibling has been seen
      launchPollDelay: async () => { ready = launched; }
    });
    try {
      const response = await launchApp.inject({ method: 'POST', url: '/api/agents/launch', headers: await authenticatedHeaders(launchApp) });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ agentId: agent.id });
    } finally {
      await launchApp.close();
    }
  }, 15_000);

  // partial recovery and overlapping same-place launches must not lend one agent to another request
  it('binds overlapping launches to their own provider receipts during tmux recovery', async () => {
    const scratchDirectory = '/home/ubuntu';
    const launchConfig = { ...config, scratchDirectory, adapters: { claude: { ...launchAdapters.claude, transport: 'structured' as const } } };
    const sibling = stated({ id: 'existing-sibling', home: scratchDirectory, placeId: `scratch:${scratchDirectory}`, title: 'Ready' });
    const created: string[] = [];
    const structuredAgents = new StructuredAgents({
      // let the real provider adopt a distinct first-generation holder for each request
      start: async ({ id, nonce }, emit) => {
        emit({ type: 'report', report: { loaded: true, version: '1.0.0', nonce, sandbox: { engaged: false } } });
        return {
          holder: { agentId: id, socket: '/fixture/holder', pane: `%${created.length + 1}`, pid: 4242 + created.length, startTime: '111' },
          connection: { close: () => {} } as never
        };
      },
      attach: async () => undefined, stderr: async () => undefined, stop: async () => {}
    }, { file: join(queueDirectory!, 'structured-agents.json') });
    const firstWaiting = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const launch = new LaunchService(launchConfig, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, async (place, kind, options) => {
      const id = await structuredAgents.launch(place, kind, options);
      // track the provider's allocation order independently of request completion
      if (id !== undefined) created.push(id);
      return id;
    });
    const dashboard = { generation: 1, agents: [], projects: [], places: [] };
    const app = await buildApp(launchConfig, {
      auth: await testAuthService(), launch, structuredAgents,
      discovery: {
        worktreesNow: () => [], dashboard: async () => dashboard,
        // reveal both provider rows and the sibling while another tmux socket remains unavailable
        launchAgents: async () => ({ agents: created.length < 2 ? [] : [sibling, ...await structuredAgents.agents()], tmuxOutage: { unavailableSockets: 1 } })
      } as never,
      // let the second launch finish while the first waiter is paused
      launchPollDelay: async () => { firstWaiting.resolve(); await releaseFirst.promise; }
    });
    try {
      const request = { method: 'POST' as const, url: '/api/agents/launch', headers: await authenticatedHeaders(app), payload: { kind: 'claude' } };
      const first = app.inject(request);
      expect(await Promise.race([firstWaiting.promise, first])).toBeUndefined();
      const second = await app.inject(request);
      expect(new Set(created).size).toBe(2);
      expect(second.statusCode).toBe(201);
      expect(second.json()).toEqual({ agentId: created[1] });
      releaseFirst.resolve();
      const firstResult = await first;
      expect(firstResult.statusCode).toBe(201);
      expect(firstResult.json()).toEqual({ agentId: created[0] });
    } finally {
      releaseFirst.resolve();
      await app.close();
    }
  }, 15_000);

  it('waits beyond twenty seconds for the requested worktree agent', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'socket:%2', pane: { paneId: '%2', sessionId: 'socket:$2', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: '', worktreeId: 'cora' });
    let dashboards = 0;
    // reveal after the old timeout
    const discovery = { worktreesNow: () => [worktree], dashboard: async () => ({ generation: ++dashboards, places: [], agents: dashboards < 83 ? [] : [agent], projects: [] }) };
    const launch = { launch: async (id: string) => id === 'cora', launchHome: async () => true };
    // skip real poll delays
    const skipLaunchPollDelay = async () => {};
    const launchApp = await buildApp({ ...config, adapters: launchAdapters }, { auth: new AuthService(hash, Buffer.alloc(32, 4).toString('base64url')), discovery: discovery as never, launch: launch as never, launchPollDelay: skipLaunchPollDelay });
    try {
      const boot = await launchApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await launchApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const response = await launchApp.inject({ method: 'POST', url: '/api/worktrees/cora/launch', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie, 'x-csrf-token': login.json().csrfToken } });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ agentId: agent.id });
      expect(dashboards).toBe(83);
    } finally { await launchApp.close(); }
  }, 15_000);

  it('forwards a requested launch kind and rejects an unknown one', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const agent = stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/home/ubuntu', placeId: 'scratch:/home/ubuntu', title: '' });
    let dashboards = 0;
    const discovery = { worktreesNow: () => [], dashboard: async () => ({ generation: ++dashboards, places: [], agents: dashboards === 1 ? [] : [agent], projects: [] }) };
    const kinds: Array<string | undefined> = [];
    const launch = { launch: async () => true, launchHome: async (kind?: string) => { kinds.push(kind); return true; }, scratchPlace: async () => ({ id: 'scratch:/home/ubuntu', home: '/home/ubuntu' }) };
    const launchApp = await buildApp({ ...config, adapters: launchAdapters }, { auth: new AuthService(hash, Buffer.alloc(32, 9).toString('base64url')), discovery: discovery as never, launch: launch as never });
    try {
      const boot = await launchApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await launchApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie, 'x-csrf-token': login.json().csrfToken };
      const bad = await launchApp.inject({ method: 'POST', url: '/api/agents/launch', headers, payload: { kind: 'nope' } });
      expect(bad.statusCode).toBe(400);
      const ok = await launchApp.inject({ method: 'POST', url: '/api/agents/launch', headers, payload: { kind: 'codex' } });
      expect(ok.statusCode).toBe(201);
      expect(kinds).toEqual(['codex']);
    } finally { await launchApp.close(); }
  }, 15_000);

  it('launches a non-git directory Project in place and returns its labeled agent id', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const directoryConfig = { ...config, adapters: launchAdapters, projects: [testProject({ id: 'notes', label: 'Notes', path: '/home/me/notes', identity: '/home/me/notes', mode: 'directory', available: true })] };
    const agent = stated({ id: 'socket:%5', pane: { paneId: '%5', sessionId: 'socket:$5', socketFingerprint: 'socket' }, home: '/home/me/notes', displayLabel: 'Notes', placeId: 'notes:/home/me/notes', title: '' });
    // an Agent at another Place appears first; only the Project's Place match picks the launched one
    const stranger = stated({ id: 'socket:%6', pane: { paneId: '%6', sessionId: 'socket:$6', socketFingerprint: 'socket' }, home: '/home/me', placeId: 'scratch:/home/me', title: '' });
    let dashboards = 0;
    const discovery = { worktreesNow: () => [], dashboard: async () => ({ generation: ++dashboards, places: [], agents: dashboards === 1 ? [] : dashboards === 2 ? [stranger] : [stranger, agent], projects: [] }) };
    const kinds: Array<string | undefined> = [];
    const launch = { launchProjectDirectory: async (id: string, kind?: string) => { kinds.push(kind); return id === 'notes'; }, directoryPlace: async (id: string) => (id === 'notes' ? { id: 'notes:/home/me/notes' } : undefined) };
    const launchApp = await buildApp(directoryConfig, { auth: new AuthService(hash, Buffer.alloc(32, 12).toString('base64url')), discovery: discovery as never, launch: launch as never, launchPollDelay: async () => {} });
    try {
      const boot = await launchApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await launchApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      // the new Agent is matched back by the Project's Place
      const ok = await launchApp.inject({ method: 'POST', url: '/api/projects/notes/launch', headers, payload: { kind: 'codex' } });
      expect(ok.statusCode).toBe(201);
      expect(ok.json()).toEqual({ agentId: agent.id });
      expect(kinds).toEqual(['codex']);
      // an unknown kind is rejected before any handoff
      const bad = await launchApp.inject({ method: 'POST', url: '/api/projects/notes/launch', headers, payload: { kind: 'nope' } });
      expect(bad.statusCode).toBe(400);
      expect(kinds).toEqual(['codex']);
    } finally { await launchApp.close(); }
  }, 15_000);

  it('refuses an in-place launch when the id resolves to no directory-Project Place, before any handoff', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const repoConfig = { ...config, projects: [testProject({ id: 'repo', label: 'Repo', mode: 'repository', available: true })] };
    let called = false;
    const discovery = { worktreesNow: () => [], dashboard: async () => ({ generation: 1, places: [], agents: [], projects: [] }) };
    const launch = { launchProjectDirectory: async () => { called = true; return true; }, directoryPlace: async () => undefined };
    const launchApp = await buildApp(repoConfig, { auth: new AuthService(hash, Buffer.alloc(32, 13).toString('base64url')), discovery: discovery as never, launch: launch as never, launchPollDelay: async () => {} });
    try {
      const boot = await launchApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await launchApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const repo = await launchApp.inject({ method: 'POST', url: '/api/projects/repo/launch', headers });
      const absent = await launchApp.inject({ method: 'POST', url: '/api/projects/absent/launch', headers });
      expect(repo.statusCode).toBe(404);
      expect(absent.statusCode).toBe(404);
      expect(called).toBe(false);
    } finally { await launchApp.close(); }
  }, 15_000);
});

describe('pull request switch API', () => {
  // preserve lookup failures across the HTTP boundary
  it('returns an actionable gateway error when GitHub lookup fails', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const prSwitch = { available: async () => { throw new GithubRequestError('GitHub could not load pull requests (503).'); } };
    const pullRequestApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 17).toString('base64url')), prSwitch: prSwitch as never });
    try {
      const boot = await pullRequestApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await pullRequestApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const response = await pullRequestApp.inject({ method: 'GET', url: '/api/worktrees/cora/switch-prs', headers: { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] } });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({ error: 'GitHub could not load pull requests (503).' });
    } finally { await pullRequestApp.close(); }
  }, 15_000);

  it('lists a project\'s pull requests and branches with no worktree overlaid', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const list = { pullRequests: [], otherPullRequests: [], branches: [{ branch: 'feature/solo', checkedOut: false }], pullRequestsSupported: true };
    const branchList = vi.fn(async (projectId: string) => projectId === 'cora' ? list : undefined);
    const pullRequestApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 19).toString('base64url')), prSwitch: { branchList } as never });
    try {
      const boot = await pullRequestApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await pullRequestApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] };
      const response = await pullRequestApp.inject({ method: 'GET', url: '/api/projects/cora/switch-prs', headers });
      const absent = await pullRequestApp.inject({ method: 'GET', url: '/api/projects/absent/switch-prs', headers });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(list);
      expect(absent.statusCode).toBe(404);
    } finally { await pullRequestApp.close(); }
  }, 15_000);

  it('moves an occupied pull request through the controlled HTTP boundary', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const move = vi.fn<() => Promise<'moved' | 'recovery-required'>>().mockResolvedValueOnce('moved').mockResolvedValueOnce('recovery-required');
    const prSwitch = { move };
    const pullRequestApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 18).toString('base64url')), prSwitch: prSwitch as never });
    try {
      const boot = await pullRequestApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await pullRequestApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const response = await pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/move-pr', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken }, payload: { number: 301 } });
      const recovery = await pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/move-pr', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken }, payload: { number: 302 } });

      expect(response.statusCode).toBe(202);
      expect(move).toHaveBeenCalledWith('cora', 301);
      expect(recovery.statusCode).toBe(409);
      expect(recovery.json()).toMatchObject({ recoveryRequired: true, error: expect.any(String) });
    } finally {
      await pullRequestApp.close();
    }
  }, 15_000);

  it('updates a Worktree to its pull request head through the controlled HTTP boundary', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const updateToHead = vi.fn<() => Promise<'switched' | 'busy' | { error: string }>>().mockResolvedValueOnce('switched').mockResolvedValueOnce({ error: 'feature has commits that are not on the pull request.' }).mockResolvedValueOnce('busy');
    const pullRequestApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 20).toString('base64url')), prSwitch: { updateToHead } as never });
    try {
      const boot = await pullRequestApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await pullRequestApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const update = () => pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/update-pr-head', headers });
      const updated = await update();
      const refused = await update();
      const busy = await update();

      expect(updated.statusCode).toBe(202);
      expect(updateToHead).toHaveBeenCalledWith('cora');
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: 'feature has commits that are not on the pull request.' });
      expect(busy.statusCode).toBe(409);
      expect(busy.json()).toEqual({ error: 'An agent in this worktree is busy. Wait for it to finish, then update again.' });
    } finally {
      await pullRequestApp.close();
    }
  }, 15_000);

  it('switches and moves a local branch through the controlled HTTP boundary', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const switchBranch = vi.fn<() => Promise<'switched' | 'unavailable'>>().mockResolvedValueOnce('switched').mockResolvedValueOnce('unavailable');
    const moveBranch = vi.fn<() => Promise<'moved' | 'recovery-required'>>().mockResolvedValueOnce('moved').mockResolvedValueOnce('recovery-required');
    const prSwitch = { switchBranch, moveBranch };
    const pullRequestApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 19).toString('base64url')), prSwitch: prSwitch as never });
    try {
      const boot = await pullRequestApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await pullRequestApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const switched = await pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/switch-branch', headers, payload: { branch: 'feature/solo' } });
      const rejectedSwitch = await pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/switch-branch', headers, payload: { branch: 'feature/solo' } });
      const moved = await pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/move-branch', headers, payload: { branch: 'feature/solo' } });
      const recovery = await pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/move-branch', headers, payload: { branch: 'feature/solo' } });
      // a non-string branch is rejected before the service is consulted
      const invalidSwitch = await pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/switch-branch', headers, payload: { branch: 42 } });
      const invalidMove = await pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/move-branch', headers, payload: {} });

      expect(switched.statusCode).toBe(202);
      expect(switchBranch).toHaveBeenCalledWith('cora', 'feature/solo');
      expect(rejectedSwitch.statusCode).toBe(409);
      expect(moved.statusCode).toBe(202);
      expect(moveBranch).toHaveBeenCalledWith('cora', 'feature/solo');
      expect(recovery.statusCode).toBe(409);
      expect(recovery.json()).toMatchObject({ recoveryRequired: true, error: expect.any(String) });
      expect(invalidSwitch.statusCode).toBe(409);
      expect(invalidMove.statusCode).toBe(409);
      // the invalid requests short-circuit, so the mocks saw only the two valid calls each
      expect(switchBranch).toHaveBeenCalledTimes(2);
      expect(moveBranch).toHaveBeenCalledTimes(2);
    } finally {
      await pullRequestApp.close();
    }
  }, 15_000);

  it('surfaces a busy agent as a 409 with a reason through the controlled HTTP boundary', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    // every one of the four routes maps a busy service result to a 409 carrying a "busy" reason
    const prSwitch = { switch: async () => 'busy' as const, switchBranch: async () => 'busy' as const, move: async () => 'busy' as const, moveBranch: async () => 'busy' as const };
    const pullRequestApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 20).toString('base64url')), prSwitch: prSwitch as never });
    try {
      const boot = await pullRequestApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await pullRequestApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const responses = await Promise.all([
        pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/switch-pr', headers, payload: { number: 301 } }),
        pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/switch-branch', headers, payload: { branch: 'feature/solo' } }),
        pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/move-pr', headers, payload: { number: 301 } }),
        pullRequestApp.inject({ method: 'POST', url: '/api/worktrees/cora/move-branch', headers, payload: { branch: 'feature/solo' } })
      ]);

      for (const response of responses) {
        expect(response.statusCode).toBe(409);
        expect(response.json().error).toMatch(/busy/i);
      }
    } finally {
      await pullRequestApp.close();
    }
  }, 15_000);
});

// exercise status publication through the shared loader
describe('dashboard status updates', () => {
  // dismissal follows the session's workspace rather than its current directory
  it.each(['/worktrees/cora/nested-repo', '/worktrees/other'])('keeps a viewed completion dismissed when its pane runs in %s', async home => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = testWorktree({ id: 'cora', projectId: 'app', path: '/worktrees/cora', identity: '/worktrees/cora' });
    const other = testWorktree({ id: 'other', projectId: 'app', path: '/worktrees/other', identity: '/worktrees/other' });
    const agent = { ...stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: worktree.identity, placeId: worktree.id, worktreeId: worktree.id, title: 'Ready' }), recoveryProcessKey: 'first-birth' };
    const notifications = new AgentNotificationCoordinator(() => {}, 0);
    const notificationLifecycle = new NotificationLifecycle(null);
    notifications.useLifecycle(notificationLifecycle);
    notificationLifecycle.observe([agent]);
    notifications.observe(stated({ ...agent, title: '⠋ Working' }));
    notifications.observe(agent);
    await new Promise(resolve => setTimeout(resolve, 0));
    const discovery = {
      // expose both roots so a pane's cwd could select the wrong worktree
      worktreesNow: () => [worktree, other],
      // retain the raw pane root while the session stays assigned to cora
      target: async () => ({ agent: { ...agent, home, worktreeId: undefined }, socket: { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 } }),
      // publish the session's canonical workspace just as discovery does
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [agent], projects: [] })
    };
    const app = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 37).toString('base64url')), discovery: discovery as never, notifications, notificationLifecycle });
    try {
      const bootstrap = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': bootstrap.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const before = await app.inject({ method: 'GET', url: '/api/dashboard', headers });
      expect(before.json().agents[0].unread).toBe(true);
      expect(before.json().agents[0].completionId).toEqual(expect.any(String));
      const dismissal = await app.inject({ method: 'POST', url: `/api/agents/${encodeURIComponent(agent.id)}/notifications/dismiss`, headers, payload: { protocolVersion: 2, cursor: before.json().agents[0].notificationCursor, completionId: before.json().agents[0].completionId } });
      expect(dismissal.statusCode).toBe(204);
      const after = await app.inject({ method: 'GET', url: '/api/dashboard', headers });
      expect(after.json().agents[0].unread).toBe(false);
      expect(after.json().agents[0].completionId).toBeUndefined();
      // preserve a new completion when the old browser request arrives again
      notifications.observe(stated({ ...agent, title: '⠋ Working' }));
      notifications.observe(agent);
      await new Promise(resolve => setTimeout(resolve, 0));
      const nextId = notifications.completionId(agent);
      const delayed = await app.inject({ method: 'POST', url: `/api/agents/${encodeURIComponent(agent.id)}/notifications/dismiss`, headers, payload: { protocolVersion: 2, cursor: before.json().agents[0].notificationCursor, completionId: before.json().agents[0].completionId } });
      expect(delayed.statusCode).toBe(204);
      const latest = await app.inject({ method: 'GET', url: '/api/dashboard', headers });
      expect(latest.json().agents[0]).toMatchObject({ unread: true, completionId: nextId });
    } finally {
      notifications.stop();
      await app.close();
    }
  });

  // publish resumed work instead of the last cached completion
  it('publishes resumed work without reusing stale agent status', async () => {
    const dashboardUpdates = new DashboardUpdates<DashboardPayload>(dashboardFingerprint);
    const cachedAgent = stated({ id: 'agent-cora', sessionId: 'socket:$1', home: '/worktrees/cora', title: 'Ready' });
    let currentAgent = cachedAgent;
    const discovery = {
      // isolate agent updates from worktree enrichment
      worktreesNow: () => [],
      // model the discovery cache while allowing fresh pane observations
      dashboard: async (force = false, freshAgents = false) => ({
        generation: 1, serverStartedAt: 0, places: [], adapters: {}, projects: [],
        agents: [force || freshAgents ? currentAgent : cachedAgent]
      }),
      // skip prompt dispatch without a live pane
      target: async () => undefined
    };
    const published: string[] = [];
    // observe the same payload stream consumed by dashboard subscribers
    dashboardUpdates.subscribe(value => { published.push(value.agents[0]!.attention); });
    const app = await buildApp(config, {
      auth: new AuthService('$argon2id$unused', Buffer.alloc(32, 36).toString('base64url')),
      discovery: discovery as never,
      dashboardUpdates,
      reviewTours: { capability: async () => ({ available: false, reason: 'generator_unavailable' }) } as never
    });
    try {
      await dashboardUpdates.refresh();
      currentAgent = stated({ ...cachedAgent, title: '⠋ Working' });
      await dashboardUpdates.refresh();

      expect(published).toEqual(['finished', 'working']);
    } finally {
      await app.close();
    }
  });
});

describe('dashboard launch resolution', () => {
  it('publishes each scope\'s launch profile: worktree, running agent, and scratch', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const discovery = {
      worktreesNow: () => [],
      dashboard: async () => ({
        generation: 1,
        places: [],
        adapters: {},
        agents: [{ id: 'agent-cora', sessionId: 'socket:$1', home: '/worktrees/cora', worktreeId: 'cora', title: 'Ready', kind: 'codex', attention: 'finished' }],
        projects: [{ id: 'proj', label: 'Proj', available: true, worktrees: [{ id: 'delta', projectId: 'proj', label: 'Delta', path: '/worktrees/delta', available: true, pinned: true, main: false, detached: false, locked: false, order: 1 }] }]
      }),
      target: async () => undefined
    };
    // record the scope keys the loader asks for; map each to a resolution tagged with its key
    const requestedScopes: string[][] = [];
    const launch = {
      launch: async () => false,
      launchHome: async () => false,
      resume: async () => false,
      launchResolutions: async (keys: Iterable<string>) => { const scopes = [...keys]; requestedScopes.push(scopes); return new Map(scopes.map(key => [key, { kind: 'claude', origin: key }])); }
    };
    const app = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 27).toString('base64url')), discovery: discovery as never, launch: launch as never, launchPollDelay: async () => {} });
    try {
      const boot = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const dashboard = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { host: 'agents.example.com', cookie } });
      const body = dashboard.json();
      // the worktree carries its own scope's resolution, the agent carries its worktree's, scratch its group's
      expect(body.projects[0].worktrees[0].launch).toEqual({ kind: 'claude', origin: 'delta' });
      expect(body.agents[0].launch).toEqual({ kind: 'claude', origin: 'cora' });
      expect(body.scratchLaunch).toEqual({ kind: 'claude', origin: 'scratch' });
      expect(requestedScopes.some(scopes => scopes.includes('scratch') && scopes.includes('delta') && scopes.includes('cora'))).toBe(true);
    } finally {
      await app.close();
    }
  }, 15_000);
});

describe('dashboard Place launch resolution', () => {
  it("publishes each directory-Project and Scratch Place's launch profile and resolves a placed Agent's from its Place", async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    // tie each running agent to its dashboard place
    const placedAgent = (id: string, placeId: string, home: string) => ({ id, sessionId: 'socket:$1', home, placeId, title: 'Ready', kind: 'codex', attention: 'finished' });
    const discovery = {
      worktreesNow: () => [],
      dashboard: async () => ({
        generation: 1,
        adapters: {},
        agents: [placedAgent('agent-notes', 'notes:/data/notes', '/data/notes'), placedAgent('agent-tools', 'scratch:/srv/tools', '/srv/tools'), placedAgent('agent-scratch', 'scratch:/home/me/scratch', '/home/me/scratch')],
        projects: [{ id: 'notes', label: 'Notes', mode: 'directory', available: true, worktrees: [] }],
        places: [
          { id: 'notes:/data/notes', kind: 'directory', projectId: 'notes', label: 'Notes', home: '/data/notes', pinned: false },
          { id: 'scratch:/srv/tools', kind: 'scratch', projectId: 'scratch', label: 'tools', home: '/srv/tools', pinned: false, adhoc: true },
          { id: 'scratch:/home/me/scratch', kind: 'scratch', projectId: 'scratch', label: '~ Scratch', home: '/home/me/scratch', pinned: false }
        ]
      }),
      target: async () => undefined
    };
    // map each requested scope to a resolution tagged with its key
    const launch = { launchResolutions: async (keys: Iterable<string>) => new Map([...keys].map(key => [key, { kind: 'claude', origin: key }])) };
    const app = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 27).toString('base64url')), discovery: discovery as never, launch: launch as never, launchPollDelay: async () => {} });
    try {
      const boot = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const body = (await app.inject({ method: 'GET', url: '/api/dashboard', headers: { host: 'agents.example.com', cookie } })).json();
      // configured scratch uses the same resolution as the top-level launcher
      expect(body.places.map((place: { id: string; launch: unknown }) => [place.id, place.launch])).toEqual([
        ['notes:/data/notes', { kind: 'claude', origin: 'notes' }],
        ['scratch:/srv/tools', { kind: 'claude', origin: 'scratch:/srv/tools' }],
        ['scratch:/home/me/scratch', body.scratchLaunch]
      ]);
      expect(body.agents.map((agent: { id: string; launch: unknown }) => [agent.id, agent.launch])).toEqual([
        ['agent-notes', { kind: 'claude', origin: 'notes' }],
        ['agent-tools', { kind: 'claude', origin: 'scratch:/srv/tools' }],
        ['agent-scratch', body.scratchLaunch]
      ]);
    } finally {
      await app.close();
    }
  }, 15_000);
});

describe('configured worktree deactivation', () => {
  it('closes an idle configured agent so its worktree becomes inactive', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', worktreeId: 'cora' });
    let closed = false;
    const deactivateApp = await buildApp({ ...config }, { auth: new AuthService(hash, Buffer.alloc(32, 7).toString('base64url')), discovery: { worktreesNow: () => [worktree], target: async (id: string) => id === agent.id ? { agent, socket: { fingerprint: "socket", path: "/tmp/tmux", device: 1, inode: 2 } } : undefined } as never, tmux: { close: async () => { closed = true; return true; } } as never });
    try {
      const boot = await deactivateApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await deactivateApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const response = await deactivateApp.inject({ method: 'POST', url: '/api/agents/agent-1/deactivate', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken } });
      expect(response.statusCode).toBe(204);
      expect(closed).toBe(true);
    } finally { await deactivateApp.close(); }
  }, 15_000);

  it('runs the configured adapter teardown when the console stops an agent', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', worktreeId: 'cora' });
    const shell: string[] = [];
    // the real buildApp wiring (`kind => config.adapters[kind]?.teardown`) must reach the tmux layer
    const teardownConfig = { ...config, adapters: { codex: { program: '/usr/local/bin/codex', args: [], env: {}, launchable: true, teardown: 'rm -f .omx/state/session.json' } } };
    const teardownApp = await buildApp(teardownConfig, { auth: new AuthService(hash, Buffer.alloc(32, 8).toString('base64url')), discovery: { worktreesNow: () => [worktree], target: async (id: string) => id === agent.id ? { agent, socket: { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 } } : undefined } as never, tmux: { close: async () => true, runShell: async (_socket: unknown, command: string) => { shell.push(command); return true; } } as never });
    try {
      const boot = await teardownApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await teardownApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const response = await teardownApp.inject({ method: 'POST', url: '/api/agents/agent-1/deactivate', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken } });
      expect(response.statusCode).toBe(204);
      expect(shell).toEqual(["cd -- '/worktrees/cora' && eval 'rm -f .omx/state/session.json'"]);
    } finally { await teardownApp.close(); }
  }, 15_000);

  it('runs adapters.omx.teardown for an OMX agent and no teardown for a Codex agent when only adapters.omx has one', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const omxAgent = { ...stated({ id: 'agent-omx', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', worktreeId: 'cora' }), kind: 'omx' as const };
    const codexAgent = stated({ id: 'agent-codex', pane: { paneId: '%2', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', worktreeId: 'cora' });
    const agents = [omxAgent, codexAgent];
    const shell: string[] = [];
    // the teardown is keyed by the stopped agent's kind: the OMX-on-ZFS cleanup never fires for a plain Codex stop
    const teardownConfig = { ...config, adapters: { codex: { program: '/usr/local/bin/codex', args: [], env: {}, launchable: true }, omx: { program: '/abs/omx', args: [], env: {}, launchable: true, teardown: 'rm -f .omx/state/session.json' } } };
    const app = await buildApp(teardownConfig, { auth: new AuthService(hash, Buffer.alloc(32, 9).toString('base64url')), discovery: { worktreesNow: () => [worktree], target: async (id: string) => { const agent = agents.find(candidate => candidate.id === id); return agent === undefined ? undefined : { agent, socket: { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 } }; } } as never, tmux: { close: async () => true, runShell: async (_socket: unknown, command: string) => { shell.push(command); return true; } } as never });
    try {
      const boot = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      expect((await app.inject({ method: 'POST', url: '/api/agents/agent-omx/deactivate', headers })).statusCode).toBe(204);
      expect(shell).toEqual(["cd -- '/worktrees/cora' && eval 'rm -f .omx/state/session.json'"]);
      expect((await app.inject({ method: 'POST', url: '/api/agents/agent-codex/deactivate', headers })).statusCode).toBe(204);
      expect(shell).toHaveLength(1);
    } finally { await app.close(); }
  }, 15_000);

  it('offers no sleep, wake, or forget-sleeping-tab routes, and Turn off leaves no sleeping flag', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true, pinned: false };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', worktreeId: 'cora' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let active = true;
    let resumed = false;
    const worktrees = [{ id: worktree.id, projectId: 'cora', label: worktree.label, path: worktree.path, available: true, pinned: false, main: true, detached: false, locked: false, order: 0 }];
    const discovery = { worktreesNow: () => [worktree],
      // expose the current process state
      dashboard: async () => ({ generation: active ? 1 : 2, places: [], adapters: {}, agents: active ? [agent] : [], projects: [{ id: 'cora', label: 'Cora', available: true, worktrees }] }),
      // resolve only the live agent
      target: async (id: string) => active && id === agent.id ? { agent, socket } : undefined
    };
    const launch = {
      resume: async () => { resumed = true; return true; },
      launch: async () => false,
      launchHome: async () => false,
      // the dashboard loader resolves each scope's Launch profile
      launchResolutions: async () => new Map()
    };
    const app = await buildApp({ ...config }, { auth: new AuthService(hash, Buffer.alloc(32, 21).toString('base64url')), discovery: discovery as never, launch: launch as never, tmux: { close: async () => { active = false; return true; } } as never, launchPollDelay: async () => {} });
    try {
      const boot = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      expect((await app.inject({ method: 'POST', url: '/api/agents/agent-1/sleep', headers })).statusCode).toBe(404);
      expect(active).toBe(true);
      expect((await app.inject({ method: 'POST', url: '/api/worktrees/cora/wake', headers })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: '/api/worktrees/cora/deactivate', headers })).statusCode).toBe(404);
      expect(resumed).toBe(false);

      expect((await app.inject({ method: 'POST', url: '/api/agents/agent-1/deactivate', headers })).statusCode).toBe(204);
      const dashboard = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { host: headers.host, cookie: headers.cookie } });
      expect(dashboard.json().agents).toEqual([]);
      expect(dashboard.json().projects.flatMap((project: { worktrees: object[] }) => project.worktrees)).toEqual([expect.not.objectContaining({ sleeping: expect.anything() })]);
    } finally { await app.close(); }
  }, 15_000);

  it('closes an idle agent before restarting it through the resume alias', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-restart-agent-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true, pinned: false };
    const firstAgent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', worktreeId: 'cora' });
    const secondAgent = { ...firstAgent, id: 'agent-2', pane: { ...firstAgent.pane, paneId: '%2', sessionId: 'socket:$2' } };
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const events: string[] = [];
    let resumed = false;
    let pollsAfterResume = 0;
    const discovery = { worktreesNow: () => [worktree],
      // expose one stale frame before the replacement
      dashboard: async () => {
        // retain the original agent before resume
        if (!resumed) return { generation: 1, places: [], agents: [firstAgent], projects: [] };
        pollsAfterResume += 1;
        return { generation: pollsAfterResume === 1 ? 1 : 2, places: [], agents: [pollsAfterResume === 1 ? firstAgent : secondAgent], projects: [] };
      },
      // resolve the original restart target
      target: async (id: string) => id === firstAgent.id ? { agent: firstAgent, socket } : undefined
    };
    const launch = {
      launch: async () => false,
      launchHome: async () => false,
      // record the host alias handoff
      resume: async (...[id, , , , bind]: Parameters<LaunchService['resume']>) => { events.push(`resume:${id}`); resumed = await bind?.(secondAgent.id) === true; return resumed; }
    };
    let ready = false;
    const nativeCodexRuntime = nativeReadinessFixture(async kind => ready ? { state: 'ready', kind, generationId: 'gen_fixture', proofId: 'proof_fixture', contextId: 'ctx_fixture', provedAt: '2026-12-05T00:00:00.000Z' } : { state: 'unavailable', reason: 'compatibility_probe_unavailable' });
    const restartApp = await buildApp({ ...config, adapters: launchAdapters }, { nativeCodexRuntime, auth: new AuthService(hash, Buffer.alloc(32, 22).toString('base64url')), discovery: discovery as never, launch: launch as never, tmux: { close: async () => { events.push(`close:${firstAgent.id}`); return true; } } as never, queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')), launchPollDelay: async () => {} });
    try {
      const boot = await restartApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await restartApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      // malformed security cannot close the running agent
      const unsupported = await restartApp.inject({ method: 'POST', url: '/api/agents/agent-1/restart', headers, payload: { security: { invented: 'dangerous' } } });
      expect(unsupported.statusCode).toBe(409);
      expect(events).toEqual([]);
      // disallowed models are rejected before acquiring a destructive handoff
      const forbiddenModel = await restartApp.inject({ method: 'POST', url: '/api/agents/agent-1/restart', headers, payload: { model: { mode: 'model', id: 'outside' } } });
      expect(forbiddenModel.statusCode).toBe(409);
      expect(events).toEqual([]);
      // unavailable native capability means the existing pane must remain open
      expect((await restartApp.inject({ method: 'POST', url: '/api/agents/agent-1/restart', headers })).statusCode).toBe(409);
      expect(events).toEqual([]);
      ready = true;
      const restarted = await restartApp.inject({ method: 'POST', url: '/api/agents/agent-1/restart', headers });

      expect(restarted.statusCode).toBe(201);
      expect(restarted.json()).toEqual({ agentId: 'agent-2' });
      expect(events).toEqual(['close:agent-1', 'resume:cora']);
    } finally { await restartApp.close(); await rm(directory, { recursive: true, force: true }); }
  }, 15_000);

  // a second hook admission after retirement is not a replayable restart
  it('preserves the source on precheck trust refusal and fences post-close trust drift', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-restart-hook-trust-'));
    const worktree = testWorktree({ id: 'cora', path: '/worktrees/cora' });
    const first = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: worktree.path, title: 'Ready', worktreeId: worktree.id });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let ready = false;
    let sourceClosed = false;
    // model the first admission separately from replacement startup
    const nativeCodexRuntime = nativeReadinessFixture(async kind => ready
      ? { state: 'ready', kind, generationId: 'gen_fixture', proofId: 'proof_fixture', contextId: 'ctx_fixture', provedAt: '2026-12-05T00:00:00.000Z' }
      : { state: 'unavailable', reason: 'omx_hook_trust_required' });
    // remove the original from fresh discovery after exact close
    const close = vi.fn(async () => { sourceClosed = true; return true; });
    // fail the replacement after the source is gone
    const resume = vi.fn(async () => {
      expect(sourceClosed).toBe(true);
      throw new NativeQuestionAdmissionError('omx_hook_trust_required');
    });
    const omx = { program: '/bin/false', args: [], env: {}, launchable: true };
    const app = await buildApp({ ...config, adapters: { ...launchAdapters, omx } }, {
      auth: await testAuthService(),
      discovery: {
        worktreesNow: () => [worktree],
        // admit only this exact restart target
        target: async () => sourceClosed ? undefined : { agent: first, socket },
        // do not synthesize a replacement after second admission fails
        dashboard: async () => ({ generation: 1, places: [], projects: [], agents: sourceClosed ? [] : [first] })
      } as never,
      launch: { launch: resume } as never,
      tmux: { close } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      nativeCodexRuntime,
    });
    try {
      const headers = await authenticatedHeaders(app);
      // send the same restart choice at both admission boundaries
      const restart = () => app.inject({ method: 'POST', url: '/api/agents/agent-1/restart', headers, payload: { kind: 'omx' } });
      const before = await restart();
      expect(before.statusCode).toBe(409);
      expect(before.json()).toEqual({ error: 'omx_hook_trust_required' });
      expect(close).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();

      ready = true;
      const after = await restart();
      expect(after.statusCode).toBe(409);
      expect(after.json()).toEqual({ error: 'native_admission_changed' });
      expect(close).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  // legacy migration requires stronger process-bound proof than an ordinary restart
  it.each([false, true])("restarts one of two Agents at a Worktree into its own conversation, never the sibling's latest (manual-only=%s)", async manualOnly => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-restart-sibling-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true, pinned: false };
    const conversationId = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const restarting = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', worktreeId: 'cora', conversationId, ...(manualOnly ? { manualInputOnly: true as const, recoveryProcessKey: 'exact-fixture-process' } : {}) });
    const sibling = { ...restarting, id: 'agent-3', pane: { ...restarting.pane, paneId: '%3' }, conversationId: '7c9e6679-7425-40de-944b-e07fc1f90ae7' };
    const replacement = { ...restarting, id: 'agent-2', manualInputOnly: undefined, pane: { ...restarting.pane, paneId: '%2' } };
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const pane = { socket, paneId: '%1', sessionId: '$1', reportedSession: conversationId };
    const events: string[] = [];
    let resumed = false;
    let exactConversation = false;
    const discovery = { worktreesNow: () => [worktree],
      dashboard: async () => ({ generation: resumed ? 2 : 1, places: [], agents: resumed ? [sibling, replacement] : [restarting, sibling], projects: [] }),
      target: async (id: string) => id === restarting.id ? { agent: restarting, socket } : undefined,
      restartConversationId: async () => exactConversation ? conversationId : undefined,
      restartPane: () => pane
    };
    const launch = {
      launchHome: async () => false,
      isLaunchableKind: () => true,
      canResumeConversation: () => true,
      // publish only the launch-owned replacement
      resume: async (...[id, , , , bind]: Parameters<LaunchService['resume']>) => { events.push(`resume:${id}`); resumed = await bind?.(replacement.id) === true; return resumed; },
      // preserve exact resume semantics under the same binding
      resumeConversation: async (...[id, threadId, kind, , , bind]: Parameters<LaunchService['resumeConversation']>) => { events.push(`resume:${id}:${threadId}:${kind}`); resumed = await bind?.(replacement.id) === true; return resumed; },
      // switching kinds allocates the replacement through a fresh launch
      launch: async (...[id, kind, , , , , bind]: Parameters<LaunchService['launch']>) => { events.push(`fresh:${id}:${kind}`); resumed = await bind?.(replacement.id) === true; return resumed; }
    };
    // exact structured resume requires an actual current-account rollout
    const store = join(directory, 'sessions', '2026', '12', '05');
    await mkdir(store, { recursive: true });
    await writeFile(join(store, `rollout-2026-12-05T00-00-00-${conversationId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: conversationId, cwd: worktree.identity, originator: 'codex-tui' } }) + '\n');
    const adapters = { ...launchAdapters, codex: { ...launchAdapters.codex, env: { CODEX_HOME: directory } } };
    const guardedClose = vi.fn(async () => { events.push(`close:${restarting.id}`); return true; });
    const restartApp = await buildApp({ ...config, adapters }, { nativeCodexRuntime: nativeReadinessFixture(), auth: new AuthService(hash, Buffer.alloc(32, 23).toString('base64url')), discovery: discovery as never, launch: launch as never, tmux: { close: async () => { events.push(`close:${restarting.id}`); return true; }, closePaneForRestart: guardedClose } as never, queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')), launchPollDelay: async () => {} });
    try {
      const boot = await restartApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await restartApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      // preserve the legacy pane until its exact conversation is established
      if (manualOnly) {
        expect((await restartApp.inject({ method: 'POST', url: '/api/agents/agent-1/restart', headers })).statusCode).toBe(409);
        expect(events).toEqual([]);
        exactConversation = true;
      }
      const restarted = await restartApp.inject({ method: 'POST', url: '/api/agents/agent-1/restart', headers });

      expect(restarted.statusCode).toBe(201);
      expect(restarted.json()).toEqual({ agentId: 'agent-2' });
      expect(events).toEqual(['close:agent-1', `resume:cora:${conversationId}:codex`]);
      expect(guardedClose).toHaveBeenCalledTimes(manualOnly ? 1 : 0);

      // Restart as another kind cannot resume this Agent's conversation, and "the latest" could be
      // the sibling's: it starts fresh instead
      events.length = 0;
      resumed = false;
      const restartedAs = await restartApp.inject({ method: 'POST', url: '/api/agents/agent-1/restart', headers, payload: { kind: 'claude' } });
      expect(restartedAs.statusCode).toBe(201);
      expect(events).toEqual(['close:agent-1', 'fresh:cora:claude']);
    } finally { await restartApp.close(); await rm(directory, { recursive: true, force: true }); }
  }, 15_000);

  // a native scratch replacement retains the exact source and active account until admission
  it.each([false, true])('restarts only the selected scratch pane into a proved structured holder (manual-only=%s)', async manualOnly => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'rac-restart-scratch-native-')));
    const place = { id: `scratch:${home}`, kind: 'scratch' as const, projectId: 'scratch', home, label: 'Tools', adhoc: true };
    const first = stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home, placeId: place.id, title: 'Ready', recoveryProcessKey: 'original', ...(manualOnly ? { manualInputOnly: true as const } : {}) });
    const sibling = { ...first, id: 'socket:%2', pane: { ...first.pane, paneId: '%2' } };
    const conversation = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const managedCodexHome = join(home, '.managed-codex');
    const scratchAdapters = { ...launchAdapters, codex: { ...launchAdapters.codex, env: { CODEX_HOME: managedCodexHome } } };
    const store = join(managedCodexHome, 'sessions', '2026', '12', '05');
    await mkdir(store, { recursive: true });
    await writeFile(join(store, `rollout-2026-12-05T00-00-00-${conversation}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: conversation, cwd: home, originator: 'codex-tui' } }) + '\n');
    let reported: string | undefined;
    let replacedDuringLookup = false;
    let processKey = first.recoveryProcessKey;
    let sourceClosed = false;
    const replacement = stated({ id: 'structured-replacement', home, placeId: place.id, title: 'Ready', transport: 'structured' as const, structured: { lifecycle: 'live' as const, revision: 1 } });
    let replacementStarted = false;
    let allow = false;
    let pause = false;
    let markChecking!: () => void;
    let releaseCheck!: () => void;
    const checking = new Promise<void>(resolve => { markChecking = resolve; });
    const checkGate = new Promise<void>(resolve => { releaseCheck = resolve; });
    const pane = { paneId: first.pane.paneId, sessionId: '$1', socket };
    const conversationId = vi.fn(async (id: string) => {
      // test a source process replacement while its conversation is being read
      if (replacedDuringLookup) processKey = 'replaced';
      return id === first.id ? reported : undefined;
    });
    const discovery = {
      worktreesNow: () => [], dashboard: async () => ({ generation: sourceClosed ? 2 : 1, places: [place], agents: replacementStarted ? [sibling, replacement] : sourceClosed ? [sibling] : [first, sibling], projects: [] }),
      place: async () => place,
      target: async (id: string) => id === first.id && !sourceClosed ? { agent: { ...first, recoveryProcessKey: processKey }, socket } : undefined,
      restartPane: () => pane,
      restartConversationId: conversationId
    };
    const closePaneForRestart = vi.fn(async () => { sourceClosed = true; return true; });
    const resumeScratch = vi.fn(async () => ({ sourceClosed: false }));
    const accounts = {
      codexHome: managedCodexHome,
      removeAccount: async (_id: string, _version: string, guards: { beforeWrite?: () => void; beginActiveRemoval?: () => () => void; onActiveChanged?: () => void }) => {
        const release = guards.beginActiveRemoval?.();
        try { guards.beforeWrite?.(); guards.onActiveChanged?.(); } finally { release?.(); }
      },
      close: async () => {}
    };
    const nativeCodexRuntime = nativeReadinessFixture(async kind => {
      // wait only on this synthetic readiness operation, not a user question
      if (pause) { markChecking(); await checkGate; }
      return allow ? { state: 'ready', kind, contextId: 'ctx_test', generationId: 'gen_test', proofId: 'proof_test', provedAt: '2026-12-05T00:00:00.000Z' } : { state: 'unavailable', reason: 'compatibility_probe_unavailable' };
    });
    const app = await buildApp({ ...config, adapters: scratchAdapters }, { auth: await testAuthService(), accounts: accounts as never, discovery: discovery as never, launch: { resumeScratch } as never, tmux: { closePaneForRestart } as never, nativeCodexRuntime });
    // report the exact holder only after its launch binds
    const launchStructured = vi.spyOn(app.structuredAgents, 'launch').mockImplementation(async (_place, _kind, options) => {
      replacementStarted = await options?.bindRestartAgent?.(replacement.id) === true;
      return replacementStarted ? replacement.id : undefined;
    });
    try {
      const headers = await authenticatedHeaders(app);
      // a retired scratch agent forwards its native launch selection unchanged
      const restart = async () => await app.inject({ method: 'POST', url: `/api/agents/${encodeURIComponent(first.id)}/restart`, headers, ...(manualOnly ? { payload: { kind: 'codex' } } : {}) });
      expect((await restart()).statusCode).toBe(409);
      reported = conversation;
      expect((await restart()).statusCode).toBe(409);
      expect(closePaneForRestart).not.toHaveBeenCalled();
      expect(launchStructured).not.toHaveBeenCalled();
      allow = true;
      replacedDuringLookup = true;
      expect((await restart()).statusCode).toBe(409);
      expect(closePaneForRestart).not.toHaveBeenCalled();
      replacedDuringLookup = false;
      processKey = first.recoveryProcessKey;
      pause = true;
      const restarting = restart();
      await Promise.race([checking, restarting.then(response => { throw new Error(`restart ended before admission: ${response.statusCode} ${response.body}`); })]);
      const logout = await app.inject({ method: 'DELETE', url: '/api/codex/accounts/active', headers: { ...headers, 'if-match': '"' + 'e'.repeat(64) + '"' } });
      expect(logout.statusCode).toBe(409);
      expect(closePaneForRestart).not.toHaveBeenCalled();
      releaseCheck();
      const response = await restarting;
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ agentId: 'structured-replacement' });
      expect(closePaneForRestart).toHaveBeenCalledExactlyOnceWith(pane);
      expect(launchStructured).toHaveBeenCalledExactlyOnceWith(place, 'codex', expect.objectContaining({ resume: conversation }));
      expect(resumeScratch).not.toHaveBeenCalled();
      expect(new Set(conversationId.mock.calls.flat())).toEqual(new Set([first.id]));
      const recognizedLogout = await app.inject({ method: 'DELETE', url: '/api/codex/accounts/active', headers: { ...headers, 'if-match': '"' + 'e'.repeat(64) + '"' } });
      expect(recognizedLogout.statusCode).toBe(200);
    } finally {
      releaseCheck();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('Console shells server lifecycle', () => {
  const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
  const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', hostPath: '/worktrees/cora', available: true, pinned: false, main: false, detached: false, locked: false };
  const idleDashboard = { generation: 1, places: [], adapters: {}, agents: [] as unknown[], projects: [{ id: 'cora', label: 'Cora', mode: 'repository', available: true, manageWorktrees: true, stalePaths: [], worktrees: [] }] };
  const shell = { paneId: '%9', sessionId: '$1', pid: 9, path: '/worktrees/cora', command: 'zsh', role: 'shell', title: '', socket };
  const consoleShellBusy = (pane: { command: string }) => pane.command !== 'zsh';
  let secret = 30;
  // build the app with the given fakes and return a logged-in session's headers
  // `realLaunch` leaves the launch service to buildApp, so its Place-session lookup is the app's own wiring
  const start = async (deps: { discovery?: object; launch?: object; realLaunch?: true; tmux?: object; worktreeCommands?: object; editor?: string; keys?: KeysConfig }) => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const discovery = { worktreesNow: () => [worktree], dashboard: async () => idleDashboard, target: async () => undefined, ...deps.discovery };
    const launch = { launchResolutions: async () => new Map(), ...deps.launch };
    const app = await buildApp({ ...config, ...(deps.editor === undefined ? {} : { editor: deps.editor }), ...(deps.keys === undefined ? {} : { keys: deps.keys }) }, { auth: new AuthService(hash, Buffer.alloc(32, secret++).toString('base64url')), discovery: discovery as never, ...(deps.realLaunch ? {} : { launch: launch as never }), tmux: (deps.tmux ?? {}) as never, ...(deps.worktreeCommands === undefined ? {} : { worktreeCommands: deps.worktreeCommands as never }) });
    const boot = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
    const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
    return { app, headers };
  };

  it('lists the Worktree panes with their role, name, busy and agent flags', async () => {
    const agent = stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', worktreeId: 'cora' });
    const agentPane = { paneId: '%1', sessionId: '$1', windowId: '@0', pid: 1, path: '/worktrees/cora', command: 'codex', title: '', socket };
    const busyShell = { ...shell, windowId: '@3', paneName: 'build', command: 'vim' };
    const { app, headers } = await start({ discovery: { dashboard: async () => ({ ...idleDashboard, agents: [agent] }) }, launch: { placePanes: async () => [agentPane, busyShell], consoleShellBusy } });
    try {
      const response = await app.inject({ method: 'GET', url: '/api/worktrees/cora/panes', headers: { host: headers.host, cookie: headers.cookie } });
      expect(response.statusCode).toBe(200);
      expect(response.json().panes).toEqual([
        { paneId: '%1', session: '$1', window: '@0', command: 'codex', path: '/worktrees/cora', title: '', agent: true },
        { paneId: '%9', session: '$1', window: '@3', role: 'shell', name: 'build', command: 'vim', path: '/worktrees/cora', title: '', agent: false, busy: true }
      ]);
    } finally { await app.close(); }
  }, 15_000);

  it('names a Stack process pane for its process', async () => {
    const processPane = { paneId: '%4', sessionId: '$1', windowId: '@4', pid: 4, path: '/worktrees/cora/web', command: 'node', role: 'process', processName: 'dev', title: '', socket };
    const { app, headers } = await start({ launch: { placePanes: async () => [processPane], consoleShellBusy } });
    try {
      const response = await app.inject({ method: 'GET', url: '/api/worktrees/cora/panes', headers: { host: headers.host, cookie: headers.cookie } });
      expect(response.json().panes).toEqual([{ paneId: '%4', session: '$1', window: '@4', role: 'process', name: 'dev', command: 'node', path: '/worktrees/cora/web', title: '', agent: false }]);
    } finally { await app.close(); }
  }, 15_000);

  it('opens a Console shell beside a live Agent, in the Agent session', async () => {
    const agent = stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', placeId: 'cora', worktreeId: 'cora' });
    const createConsoleShellWindow = vi.fn(async () => '%9');
    const { app, headers } = await start({ discovery: { dashboard: async () => ({ ...idleDashboard, agents: [agent] }), target: async (id: string) => id === agent.id ? { agent, socket } : undefined }, realLaunch: true, tmux: { createConsoleShellWindow } });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: { name: 'build' } });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ paneId: '%9' });
      expect(createConsoleShellWindow).toHaveBeenCalledWith(socket, '$1', '/worktrees/cora', expect.any(Array), 'build');
    } finally { await app.close(); }
  }, 15_000);

  it("joins the Place's live Agent session from a fresh discovery, never a cached Agent that has just closed", async () => {
    // a restart closes its Agent and relaunches within the dashboard cache window: the cached
    // snapshot still lists the closed Agent (session $1), a forced scan sees only the live one ($2)
    const closed = stated({ id: 'socket:%1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', placeId: 'cora', worktreeId: 'cora' });
    const live = { ...closed, id: 'socket:%2', pane: { ...closed.pane, paneId: '%2', sessionId: 'socket:$2' } };
    const createConsoleShellWindow = vi.fn(async () => '%9');
    const dashboard = async (force = false) => ({ ...idleDashboard, agents: [force ? live : closed] });
    const target = async (id: string) => id === live.id ? { agent: live, socket } : id === closed.id ? { agent: closed, socket } : undefined;
    const { app, headers } = await start({ discovery: { dashboard, target }, realLaunch: true, tmux: { createConsoleShellWindow } });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: { name: 'build' } });
      expect(response.statusCode).toBe(201);
      expect(createConsoleShellWindow).toHaveBeenCalledWith(socket, '$2', '/worktrees/cora', expect.any(Array), 'build');
    } finally { await app.close(); }
  }, 15_000);

  it('opens the configured editor in a Console shell named for its program, and says one is configured', async () => {
    const createConsoleShell = vi.fn(async () => '%9');
    const { app, headers } = await start({ launch: { createConsoleShell }, editor: '/usr/local/bin/nvim -p' });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: { editor: true } });
      expect(response.statusCode).toBe(201);
      expect(createConsoleShell).toHaveBeenCalledWith(worktreePlace(worktree as never), 'nvim', '/usr/local/bin/nvim -p');
      const dashboard = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { host: headers.host, cookie: headers.cookie } });
      expect(dashboard.json().editor).toBe(true);
    } finally { await app.close(); }
  }, 15_000);

  it('opens a terminal key binding with the command from config, named for its program', async () => {
    const createConsoleShell = vi.fn(async () => '%9');
    const keys = parseKeysConfig({ root: { 'C-g': { table: 'git' } }, git: { d: { terminal: '/usr/bin/gh dash --verbose' } } });
    const { app, headers } = await start({ launch: { createConsoleShell, placeConsoleShells: async () => [] }, keys });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: { binding: { table: 'git', key: 'd' } } });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ paneId: '%9' });
      expect(createConsoleShell).toHaveBeenCalledWith(worktreePlace(worktree as never), 'gh', '/usr/bin/gh dash --verbose', 'git d');
      // the browser sees each terminal binding's program, never its command line
      const dashboard = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { host: headers.host, cookie: headers.cookie } });
      expect(dashboard.json().keys).toEqual({ root: { 'C-g': { table: 'git' } }, git: { d: { terminal: 'gh' } } });
    } finally { await app.close(); }
  }, 15_000);

  it('focuses the running pane of a reuse binding instead of opening another', async () => {
    const createConsoleShell = vi.fn(async () => '%9');
    // only the pane tagged with the binding is its Terminal; another pane named for the program is not
    const placeConsoleShells = vi.fn(async () => [{ ...shell, paneId: '%3', paneName: 'lazygit', command: 'lazygit' }, { ...shell, paneId: '%4', paneName: 'lg', command: 'lazygit', keyBinding: 'prefix g' }]);
    const { app, headers } = await start({ launch: { createConsoleShell, placeConsoleShells } });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: { binding: { table: 'prefix', key: 'g' } } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ paneId: '%4', reused: true });
      expect(createConsoleShell).not.toHaveBeenCalled();
      placeConsoleShells.mockResolvedValueOnce([]);
      const opened = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: { binding: { table: 'prefix', key: 'g' } } });
      expect(opened.statusCode).toBe(201);
      expect(createConsoleShell).toHaveBeenCalledWith(worktreePlace(worktree as never), 'lazygit', 'lazygit', 'prefix g');
    } finally { await app.close(); }
  }, 15_000);

  it('refuses a binding that names no terminal, carries a command, or mixes with the editor', async () => {
    const createConsoleShell = vi.fn(async () => '%9');
    const { app, headers } = await start({ launch: { createConsoleShell, placeConsoleShells: async () => [] }, editor: 'nvim', keys: parseKeysConfig({ prefix: { g: null } }) });
    try {
      for (const payload of [{ binding: { table: 'prefix', key: 'c' } }, { binding: { table: 'prefix', key: 'g' } }, { binding: { table: 'nope', key: 'x' } }, { binding: { table: '__proto__', key: 'toString' } }, { binding: 'prefix g' }, { binding: { table: 'prefix', key: 'g', terminal: 'htop' } }, { binding: { table: 'prefix', key: 'c' }, editor: true }, { binding: { table: 'prefix', key: 'c' }, name: 'x' }]) {
        const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload });
        expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      }
      expect(createConsoleShell).not.toHaveBeenCalled();
    } finally { await app.close(); }
  }, 15_000);

  it('opens the configured editor at a file and line inside the Place', async () => {
    const createConsoleShell = vi.fn(async () => '%9');
    const { app, headers } = await start({ launch: { createConsoleShell }, editor: '/usr/local/bin/nvim -p' });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: { editor: true, file: "src/it's.ts", line: 42 } });
      expect(response.statusCode).toBe(201);
      expect(createConsoleShell).toHaveBeenCalledWith(worktreePlace(worktree as never), 'nvim', "/usr/local/bin/nvim -p +42 'src/it'\\''s.ts'");
      const dashed = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: { editor: true, file: '-rf', line: 1 } });
      expect(dashed.statusCode).toBe(201);
      expect(createConsoleShell).toHaveBeenLastCalledWith(worktreePlace(worktree as never), 'nvim', "/usr/local/bin/nvim -p +1 './-rf'");
    } finally { await app.close(); }
  }, 15_000);

  it('refuses an editor file outside the Place, a bad line, or a file without the editor', async () => {
    const createConsoleShell = vi.fn(async () => '%9');
    const { app, headers } = await start({ launch: { createConsoleShell }, editor: 'nvim' });
    try {
      for (const payload of [{ editor: true, file: '/etc/passwd', line: 1 }, { editor: true, file: 'src/../../secret', line: 1 }, { editor: true, file: 'a\nb', line: 1 }, { editor: true, file: 'a.ts', line: 0 }, { editor: true, file: 'a.ts', line: 1.5 }, { editor: true, line: 3 }, { file: 'a.ts', line: 1 }]) {
        const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload });
        expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      }
      expect(createConsoleShell).not.toHaveBeenCalled();
    } finally { await app.close(); }
  }, 15_000);

  it('refuses an editor shell when no editor is configured, and leaves it off the dashboard', async () => {
    const createConsoleShell = vi.fn(async () => '%9');
    const { app, headers } = await start({ launch: { createConsoleShell } });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: { editor: true } });
      expect(response.statusCode).toBe(400);
      expect(createConsoleShell).not.toHaveBeenCalled();
      const dashboard = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { host: headers.host, cookie: headers.cookie } });
      expect(dashboard.json().editor).toBeUndefined();
    } finally { await app.close(); }
  }, 15_000);

  it('opens a Console shell with no name and no live Agent', async () => {
    const createConsoleShell = vi.fn(async () => '%9');
    const { app, headers } = await start({ launch: { createConsoleShell } });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/worktrees/cora/shells', headers, payload: {} });
      expect(response.statusCode).toBe(201);
      expect(createConsoleShell).toHaveBeenCalledWith(worktreePlace(worktree as never), '', '');
    } finally { await app.close(); }
  }, 15_000);

  it('renames a Console shell by writing its name option', async () => {
    const renamePaneName = vi.fn(async () => true);
    const { app, headers } = await start({ launch: { placeConsoleShells: async () => [shell] }, tmux: { renamePaneName } });
    try {
      const response = await app.inject({ method: 'PATCH', url: '/api/worktrees/cora/panes/%259', headers, payload: { name: 'build' } });
      expect(response.statusCode).toBe(204);
      expect(renamePaneName).toHaveBeenCalledWith(socket, '%9', 'build');
      // a control character in the name is rejected before touching tmux
      const bad = await app.inject({ method: 'PATCH', url: '/api/worktrees/cora/panes/%259', headers, payload: { name: 'a\nb' } });
      expect(bad.statusCode).toBe(400);
      expect(renamePaneName).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  }, 15_000);

  it('ends an idle Console shell, and reports a busy one until the operator confirms', async () => {
    const close = vi.fn(async () => true);
    const busy = { ...shell, command: 'vim' };
    const { app, headers } = await start({ launch: { placeConsoleShells: async () => [busy], consoleShellBusy }, tmux: { close } });
    try {
      // a busy shell is reported, not killed, until confirmed
      const blocked = await app.inject({ method: 'DELETE', url: '/api/worktrees/cora/panes/%259', headers });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json()).toMatchObject({ busy: true });
      expect(close).not.toHaveBeenCalled();
      const confirmed = await app.inject({ method: 'DELETE', url: '/api/worktrees/cora/panes/%259?confirm=1', headers });
      expect(confirmed.statusCode).toBe(204);
      expect(close).toHaveBeenCalledWith(socket, '%9');
    } finally { await app.close(); }
  }, 15_000);

  it('ends an idle Console shell without confirmation', async () => {
    const close = vi.fn(async () => true);
    const { app, headers } = await start({ launch: { placeConsoleShells: async () => [shell], consoleShellBusy }, tmux: { close } });
    try {
      const response = await app.inject({ method: 'DELETE', url: '/api/worktrees/cora/panes/%259', headers });
      expect(response.statusCode).toBe(204);
      expect(close).toHaveBeenCalledWith(socket, '%9');
    } finally { await app.close(); }
  }, 15_000);

  // one ticket opens the page's pane socket; each stream on it names its own target
  it('mints a pane socket ticket, and no per-target ones', async () => {
    const { app, headers } = await start({});
    try {
      const response = await app.inject({ method: 'POST', url: '/api/panes/ticket', headers, payload: {} });
      expect(response.statusCode).toBe(200);
      expect(typeof response.json().ticket).toBe('string');
      const { 'x-csrf-token': _csrf, ...forged } = headers as Record<string, string>;
      expect((await app.inject({ method: 'POST', url: '/api/panes/ticket', headers: forged, payload: {} })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: '/api/worktrees/cora/tickets', headers, payload: { kind: 'pane' } })).statusCode).toBe(404);
    } finally { await app.close(); }
  }, 15_000);

  // "Show dev output" reads the process pane through the service; a name the Worktree does not
  // configure is missing, and a tmux that cannot answer is a failed read, not an error page
  it("returns a Stack process's output, 404 for a name not configured, and 503 when tmux cannot answer", async () => {
    const reads: string[] = [];
    const processOutput = async (id: string, name: string) => { reads.push(`${id}/${name}`); return name === 'dev' ? { name: 'dev', state: 'exited', exitCode: 127, output: 'pnpm: command not found' } : name === 'web' ? 'unavailable' : undefined; };
    const { app, headers } = await start({ worktreeCommands: { processOutput } });
    try {
      const read = { host: headers.host, cookie: headers.cookie };
      const response = await app.inject({ method: 'GET', url: '/api/worktrees/cora/processes/dev/output', headers: read });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ name: 'dev', state: 'exited', exitCode: 127, output: 'pnpm: command not found' });
      expect((await app.inject({ method: 'GET', url: '/api/worktrees/cora/processes/api/output', headers: read })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/api/worktrees/cora/processes/web/output', headers: read })).statusCode).toBe(503);
      expect(reads).toEqual(['cora/dev', 'cora/api', 'cora/web']);
      // pane output can carry secrets a command printed: it needs a signed-in session
      expect((await app.inject({ method: 'GET', url: '/api/worktrees/cora/processes/dev/output', headers: { host: headers.host } })).statusCode).toBe(401);
      expect(reads).toHaveLength(3);
    } finally { await app.close(); }
  }, 15_000);

  it("clears a Stack process's output, 404 for a name not configured, 503 when tmux cannot answer", async () => {
    const clears: string[] = [];
    const clearProcessOutput = async (id: string, name: string) => { clears.push(`${id}/${name}`); return name === 'dev' ? true : name === 'web' ? 'unavailable' : undefined; };
    const { app, headers } = await start({ worktreeCommands: { clearProcessOutput } });
    try {
      expect((await app.inject({ method: 'DELETE', url: '/api/worktrees/cora/processes/dev/output', headers })).statusCode).toBe(204);
      expect((await app.inject({ method: 'DELETE', url: '/api/worktrees/cora/processes/api/output', headers })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: '/api/worktrees/cora/processes/web/output', headers })).statusCode).toBe(503);
      // a clear changes the pane, so it needs the CSRF token, not only a session
      expect((await app.inject({ method: 'DELETE', url: '/api/worktrees/cora/processes/dev/output', headers: { host: headers.host, cookie: headers.cookie } })).statusCode).toBe(403);
      expect(clears).toEqual(['cora/dev', 'cora/api', 'cora/web']);
    } finally { await app.close(); }
  }, 15_000);

  // one process of the stack: a name the Worktree does not configure, or a one-shot action, has
  // no route; a busy Worktree is the command route's 409, and a Start that fails is not a 404
  it('starts, stops and restarts one Stack process, 404 for a name or action it has not, 409 while busy', async () => {
    const calls: string[] = [];
    const results = ['started', 'started', 'started', 'busy', false] as const;
    const startAction = async (id: string, action: string, name?: string) => { calls.push(`${id}/${action}/${name}`); return results[calls.length - 1]; };
    const withProcesses = { ...worktree, commands: { processes: { sync: 'ods exec sync', api: 'ods exec api' }, build: 'pnpm build' } };
    const { app, headers } = await start({ discovery: { worktreesNow: () => [withProcesses] }, worktreeCommands: { start: startAction } });
    try {
      const post = (rest: string) => app.inject({ method: 'POST', url: `/api/worktrees/cora/processes/${rest}`, headers });
      for (const action of ['start', 'stop', 'restart']) expect((await post(`api/${action}`)).statusCode).toBe(202);
      expect((await post('sync/restart')).statusCode).toBe(409);
      const failed = await post('sync/start');
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toEqual({ error: 'stack command failed' });
      expect(calls).toEqual(['cora/start/api', 'cora/stop/api', 'cora/restart/api', 'cora/restart/sync', 'cora/start/sync']);
      expect((await post('web/start')).statusCode).toBe(404);
      expect((await post('api/build')).statusCode).toBe(404);
      expect((await post('api/output')).statusCode).toBe(404);
      expect(calls).toHaveLength(5);
      // an operator action: it needs the CSRF token
      expect((await app.inject({ method: 'POST', url: '/api/worktrees/cora/processes/api/start', headers: { host: headers.host, cookie: headers.cookie } })).statusCode).toBe(403);
      expect(calls).toHaveLength(5);
    } finally { await app.close(); }
  }, 15_000);

  it('offers no Stack process route on a Worktree without processes', async () => {
    const startAction = vi.fn(async () => 'started');
    const { app, headers } = await start({ discovery: { worktreesNow: () => [{ ...worktree, commands: { start: 'docker compose up -d', stop: 'docker compose down' } }] }, worktreeCommands: { start: startAction } });
    try {
      expect((await app.inject({ method: 'POST', url: '/api/worktrees/cora/processes/dev/start', headers })).statusCode).toBe(404);
      expect(startAction).not.toHaveBeenCalled();
    } finally { await app.close(); }
  }, 15_000);

  it('refuses to remove a Worktree while it has an open Console shell', async () => {
    const { app, headers } = await start({ launch: { placeConsoleShells: async () => [shell] }, worktreeCommands: { sessionRunning: async () => false } });
    try {
      const response = await app.inject({ method: 'DELETE', url: '/api/worktrees/cora', headers });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe('End the open terminals before removing this worktree');
    } finally { await app.close(); }
  }, 15_000);

  // Turn off closes only the Agent's own pane (`prompts.close`). A Console shell is a
  // separate pane in its own window, so recording every `kill-pane` and asserting only the
  // Agent's `%1` is closed proves the shell's pane (`%9`) is never touched — without relying on
  // the shell-scan, which this route deliberately never calls.
  it('leaves a Console shell alone when the Agent is turned off', async () => {
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready', worktreeId: 'cora' });
    const closed: string[] = [];
    const { app, headers } = await start({ discovery: { dashboard: async () => ({ ...idleDashboard, agents: [agent] }), target: async (id: string) => id === agent.id ? { agent, socket } : undefined }, tmux: { close: async (_socket: unknown, pane: string) => { closed.push(pane); return true; } } });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/agents/agent-1/deactivate', headers });
      expect(response.statusCode).toBe(204);
      expect(closed).toEqual(['%1']);
    } finally { await app.close(); }
  }, 15_000);
});

describe('agent GitHub Actions route', () => {
  it('returns the pull-request switch service actions URL, or 404 when there is none', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: '⠋ Working' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const actionsApp = await buildApp(config, {
      auth: new AuthService(hash, Buffer.alloc(32, 8).toString('base64url')),
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [] } as never,
      prSwitch: { actionsUrl: async (id: string) => id === agent.id ? 'https://github.com/octo/repo/actions' : undefined } as never
    });
    try {
      const boot = await actionsApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await actionsApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] };
      const actions = await actionsApp.inject({ method: 'GET', url: `/api/agents/${agent.id}/github-actions`, headers });
      const missing = await actionsApp.inject({ method: 'GET', url: '/api/agents/agent-2/github-actions', headers });

      expect(actions.json()).toEqual({ url: 'https://github.com/octo/repo/actions' });
      expect(missing.statusCode).toBe(404);
    } finally { await actionsApp.close(); }
  }, 15_000);

  it('looks up a Worktree’s actions URL from its checkout, with no Agent running there', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'demo', identity: '/worktrees/cora', path: '/worktrees/cora', label: 'Cora', main: false, detached: false, locked: false };
    const requested: string[] = [];
    const actionsApp = await buildApp(config, {
      auth: new AuthService(hash, Buffer.alloc(32, 8).toString('base64url')),
      discovery: { worktreesNow: () => [worktree] } as never,
      prSwitch: { actionsUrlAt: async (workspace: string) => { requested.push(workspace); return 'https://github.com/octo/repo/actions'; } } as never
    });
    try {
      const boot = await actionsApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await actionsApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] };
      const actions = await actionsApp.inject({ method: 'GET', url: '/api/worktrees/cora/github-actions', headers });
      const unknown = await actionsApp.inject({ method: 'GET', url: '/api/worktrees/nope/github-actions', headers });

      expect(actions.json()).toEqual({ url: 'https://github.com/octo/repo/actions' });
      expect(requested).toEqual(['/worktrees/cora']);
      expect(unknown.statusCode).toBe(404);
    } finally { await actionsApp.close(); }
  }, 15_000);
});

describe('guided review API boundary', () => {
  it('normalizes malformed and oversized requests while accepting the exact request shape', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const comparison = { worktreeId: 'cora', workspace: '/worktrees/cora', scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: 'empty-fingerprint', changes: [] };
    let prepares = 0;
    const reviewTours = {
      capability: async () => ({ available: true }),
      prepare: async () => { prepares += 1; return { comparison, resolved: {} }; },
      fingerprint: async (_worktreeId: string, input: unknown) => { fingerprinted.push(input); return { comparison: { scope: 'working', base: 'HEAD', fingerprint: 'empty-fingerprint', includeTests: false, includeDocs: false }, empty: true }; },
      sinceReview: async () => { if (behind) throw new ReviewTourError('head_behind_pull_request', true); return { reviewedCommit: 'a'.repeat(40), baseBranch: 'main', head: 'b'.repeat(40) }; }
    };
    let behind = false;
    const fingerprinted: unknown[] = [];
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const pasted: string[] = [];
    const reviewApp = await buildApp(config, {
      auth: new AuthService(hash, Buffer.alloc(32, 19).toString('base64url')),
      reviewTours: reviewTours as never,
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [] } as never,
      tmux: { pastePrompt: async (_socket: typeof socket, _pane: string, _buffer: string, prompt: string) => { pasted.push(prompt); return true; }, sendKeys: async () => true } as never
    });
    try {
      const boot = await reviewApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await reviewApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken, 'content-type': 'application/json' };
      const malformed = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers, payload: '{"scope":' });
      const oversized = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers, payload: JSON.stringify({ scope: 'working', includeTests: false, includeDocs: false, padding: 'x'.repeat(9_000) }) });
      const unexpected = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers, payload: JSON.stringify({ scope: 'working', includeTests: false, includeDocs: false, unexpected: true }) });
      const idempotentHeaders = { ...headers, 'idempotency-key': 'review-start_1234567890' };
      const invalidRequestId = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers: { ...headers, 'idempotency-key': 'short' }, payload: JSON.stringify({ scope: 'working', includeTests: false, includeDocs: false }) });
      const valid = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers: idempotentHeaders, payload: JSON.stringify({ scope: 'working', includeTests: false, includeDocs: false }) });
      const replay = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers: idempotentHeaders, payload: JSON.stringify({ scope: 'working', includeTests: false, includeDocs: false }) });
      const invalidFingerprint = await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour/fingerprint?scope=working&includeTests=maybe&includeDocs=false', headers: { host: headers.host, cookie: headers.cookie } });
      const fingerprint = await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour/fingerprint?scope=working&includeTests=false&includeDocs=false', headers: { host: headers.host, cookie: headers.cookie } });
      const reviewedCommit = 'a'.repeat(40);
      const sinceReviewFingerprint = await reviewApp.inject({ method: 'GET', url: `/api/worktrees/cora/review-tour/fingerprint?scope=since-review&reviewedCommit=${reviewedCommit}&baseBranch=main&includeTests=false&includeDocs=false`, headers: { host: headers.host, cookie: headers.cookie } });
      const effortFingerprint = await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour/fingerprint?scope=working&effort=high&includeTests=false&includeDocs=false', headers: { host: headers.host, cookie: headers.cookie } });
      const sinceReview = await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour/since-review', headers: { host: headers.host, cookie: headers.cookie } });
      behind = true;
      const sinceReviewBehind = await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour/since-review', headers: { host: headers.host, cookie: headers.cookie } });
      const maximumPrompt = await reviewApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: JSON.stringify({ prompt: 'x'.repeat(32_000), attachments: [] }) });
      const oversizedPrompt = await reviewApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: JSON.stringify({ prompt: 'x'.repeat(32_001), attachments: [] }) });
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json()).toEqual({ status: 'error', error: { code: 'invalid_request', retryable: false } });
      expect(oversized.statusCode).toBe(400);
      expect(oversized.json()).toEqual({ status: 'error', error: { code: 'invalid_request', retryable: false } });
      expect(unexpected.statusCode).toBe(400);
      expect(unexpected.json()).toEqual({ status: 'error', error: { code: 'invalid_request', retryable: false } });
      expect(invalidRequestId.statusCode).toBe(400);
      expect(invalidRequestId.json()).toEqual({ status: 'error', error: { code: 'invalid_request', retryable: false } });
      expect(valid.statusCode).toBe(200);
      expect(valid.json()).toEqual({ status: 'empty', comparison: { scope: 'working', base: 'HEAD', fingerprint: 'empty-fingerprint', includeTests: false, includeDocs: false } });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(valid.json());
      expect(prepares).toBe(1);
      expect(invalidFingerprint.statusCode).toBe(400);
      expect(invalidFingerprint.json()).toEqual({ status: 'error', error: { code: 'invalid_request', retryable: false } });
      expect(fingerprint.statusCode).toBe(200);
      expect(fingerprint.json()).toEqual({ status: 'empty', comparison: { scope: 'working', base: 'HEAD', fingerprint: 'empty-fingerprint', includeTests: false, includeDocs: false } });
      // a Since my review query pins its reviewed commit and base branch; an effort is no part of a Comparison
      expect(sinceReviewFingerprint.statusCode).toBe(200);
      expect(effortFingerprint.statusCode).toBe(400);
      expect(fingerprinted.slice(-1)).toEqual([{ scope: 'since-review', reviewedCommit, baseBranch: 'main', includeTests: false, includeDocs: false }]);
      expect(sinceReview.json()).toEqual({ status: 'available', reviewedCommit: 'a'.repeat(40), baseBranch: 'main', head: 'b'.repeat(40) });
      expect(sinceReviewBehind.statusCode).toBe(409);
      expect(sinceReviewBehind.json()).toEqual({ status: 'error', error: { code: 'head_behind_pull_request', retryable: true } });
      expect(maximumPrompt.statusCode).toBe(204);
      expect(oversizedPrompt.statusCode).toBe(400);
      expect(pasted).toHaveLength(1);
    } finally { await reviewApp.close(); }
  }, 15_000);

  it('serves and dismisses a branch-bound review from durable dashboard state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-review-tour-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true, pinned: false };
    const review: ReviewTour = { title: 'Persisted tour', overview: 'Resume the saved walkthrough.', scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: 'persisted-fingerprint-1234', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: '@@ -1 +1 @@\n-old\n+new' }], steps: [{ id: 'route', title: 'Accept the request', explanation: 'The route delegates to the service.', changeIds: ['chg_route0001'] }] };
    const reviewStore = new ReviewTourStore(join(directory, 'reviews.json'));
    await reviewStore.save('cora', 'feature/review', review);
    const discovery = { worktreesNow: () => [worktree], dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [{ id: 'cora', label: 'Cora', available: true, worktrees: [{ id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', available: true, pinned: false, main: true, detached: false, locked: false, order: 0, branch: 'feature/review' }] }] }) };
    const reviewApp = await buildApp({ ...config }, { auth: new AuthService(hash, Buffer.alloc(32, 20).toString('base64url')), discovery: discovery as never, reviewStore, reviewTours: { capability: async () => ({ available: true }) } as never });
    try {
      const boot = await reviewApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await reviewApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] };
      const mutationHeaders = { ...headers, origin: 'https://agents.example.com', 'x-csrf-token': login.json().csrfToken };
      const dashboard = await reviewApp.inject({ method: 'GET', url: '/api/dashboard', headers });
      const restored = await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour', headers });
      const dismissed = await reviewApp.inject({ method: 'DELETE', url: '/api/worktrees/cora/review-tour', headers: mutationHeaders });
      const missing = await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour', headers });
      expect(dashboard.json().reviews).toEqual([expect.objectContaining({ worktreeId: 'cora', branch: 'feature/review', title: review.title })]);
      expect(restored.json()).toMatchObject({ status: 'ready', review: { worktreeId: 'cora', branch: 'feature/review', tour: { fingerprint: review.fingerprint } } });
      expect(dismissed.statusCode).toBe(204);
      expect(missing.statusCode).toBe(404);
    } finally { await reviewApp.close(); await rm(directory, { recursive: true, force: true }); }
  }, 15_000);
});

describe('review tour capability', () => {
  it('describes the configured tour agent, its effort levels and its run mode in the dashboard', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const discovery = { worktreesNow: () => [], dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [] }) };
    const review = resolveReviewConfig({ agents: { claude: { mode: 'interactive' } }, tour: { agent: 'claude', effort: 'high' } }, { claude: {} });
    const capabilityApp = await buildApp({ ...config, adapters: { claude: { program: '/usr/local/bin/claude', args: [], env: {}, launchable: true } }, review }, { auth: new AuthService(hash, Buffer.alloc(32, 21).toString('base64url')), discovery: discovery as never });
    try {
      const boot = await capabilityApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await capabilityApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const dashboard = await capabilityApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] } });
      // an interactive tour agent runs as a visible Agent once its kind is configured and executable
      expect(dashboard.json().reviewTour).toEqual({ available: true, agent: 'claude', effort: 'high', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
    } finally { await capabilityApp.close(); }
  }, 15_000);

  it('reports an unconfigured default Codex tour unavailable', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const discovery = { worktreesNow: () => [], dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [] }) };
    const saved = process.env.RAC_CODEX_BIN;
    delete process.env.RAC_CODEX_BIN;
    const capabilityApp = await buildApp(config, { auth: new AuthService(hash, Buffer.alloc(32, 22).toString('base64url')), discovery: discovery as never });
    try {
      const boot = await capabilityApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await capabilityApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const dashboard = await capabilityApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] } });
      expect(dashboard.json().reviewTour).toEqual({ available: false, reason: 'configuration_invalid', agent: 'codex', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] });
    } finally { await capabilityApp.close(); if (saved !== undefined) process.env.RAC_CODEX_BIN = saved; }
  }, 15_000);
});

describe('Code panel Ask API', () => {
  it('asks about a Code panel scope in its own diff session, or of the guide while the stored tour covers it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-change-ask-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true, pinned: false };
    const routePatch = 'diff --git a/src/route.ts b/src/route.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n';
    const testPatch = 'diff --git a/src/route.test.ts b/src/route.test.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n';
    const patch = { base: 'HEAD', gitBase: 'abc123', fingerprint: 'panel-fingerprint-0001', truncated: false, files: [{ change: { path: 'src/route.ts', code: ' M', additions: 2, deletions: 1 }, kind: 'tracked', patch: routePatch, capped: false }, { change: { path: 'src/route.test.ts', code: ' M', additions: 2, deletions: 1 }, kind: 'tracked', patch: testPatch, capped: false }] };
    const comparison = { patch: async () => ({ ok: true, kind: 'working', patch }) };
    const session = '019a0000-1111-7222-8333-444455556666';
    const guideConversation = '019a0000-2222-7222-8333-444455556666';
    const runs: Array<{ request: { label: string; prompt: string; resume?: string }; resolve: (value: unknown) => void }> = [];
    const reviewRunner = { capability: async () => ({ available: true }), run: async (request: { label: string; prompt: string; resume?: string }) => ({ value: await new Promise(resolve => { runs.push({ request, resolve }); }), conversation: request.resume ?? session }), closeWorktree: async () => undefined };
    const review = resolveReviewConfig({ tour: { agent: 'codex' } }, { codex: {} });
    // the stored tour covers All PR, whose Comparison it still matches
    const change = { id: 'chg_route0001', file: 'src/route.ts', category: 'implementation' as const, kind: 'hunk' as const, oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, patch: '@@ -1 +1,2 @@\n-old\n+new\n+more' };
    const tour: ReviewTour = { title: 'Route tour', overview: 'Follow the route.', steps: [{ id: 'route', title: 'Route', explanation: 'The route changes.', changeIds: [change.id] }], scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: 'review-fingerprint-1234', changes: [change], guide: { agent: 'codex', conversation: guideConversation } };
    const reviewStore = new ReviewTourStore(join(directory, 'reviews.json'));
    await reviewStore.save('cora', 'feature/review', tour);
    // the tour's Comparison as captured again, which may have moved on since
    let tourNow = tour.fingerprint;
    const reviewTours = { capability: async () => ({ available: true, agent: 'codex', efforts: [] }), current: async () => ({ fingerprint: tourNow }) };
    const discovery = { worktreesNow: () => [worktree], dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [{ id: 'agent-1', worktreeId: 'cora', branch: 'feature/review' }], projects: [{ id: 'cora', label: 'Cora', available: true, worktrees: [{ id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', available: true, pinned: false, main: true, detached: false, locked: false, order: 0, branch: 'feature/review' }] }] }) };
    const askApp = await buildApp({ ...config, review }, { auth: new AuthService(hash, Buffer.alloc(32, 23).toString('base64url')), discovery: discovery as never, comparison: comparison as never, reviewStore, changeAskStore: new ChangeAskStore(join(directory, 'change-asks.json')), reviewTours: reviewTours as never, reviewRunner: reviewRunner as never, push: { notify: async () => undefined } as never });
    const until = async (check: () => Promise<boolean>) => { for (let index = 0; index < 100 && !await check(); index += 1) await new Promise(resolve => setTimeout(resolve, 10)); };
    try {
      const boot = await askApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await askApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] };
      const mutationHeaders = { ...headers, origin: 'https://agents.example.com', 'x-csrf-token': login.json().csrfToken, 'content-type': 'application/json' };
      const lines = { changeId: 'src/route.ts', side: 'additions', startLine: 1, endLine: 2 };
      const askAbout = async (kind: string, payload: object) => await askApp.inject({ method: 'POST', url: `/api/worktrees/cora/comparison/asks?kind=${kind}`, headers: mutationHeaders, payload: JSON.stringify(payload) });

      expect((await askAbout('elsewhere', { lines, question: 'Why?', fingerprint: patch.fingerprint })).statusCode).toBe(400);
      expect((await askAbout('working', { lines, question: 'Why?', fingerprint: 'panel-fingerprint-0002' })).json()).toEqual({ status: 'error', error: { code: 'stale_during_generation', retryable: true } });
      // Working changes are not the tour's: the first question starts their diff session
      const working = await askAbout('working', { lines, question: 'What changed?', fingerprint: patch.fingerprint });
      expect(working.statusCode).toBe(202);
      expect(runs[0]!.request).toMatchObject({ label: '💬 Ask · Working changes' });
      expect(runs[0]!.request.resume).toBeUndefined();
      expect((await askApp.inject({ method: 'GET', url: '/api/worktrees/cora/comparison/asks?kind=working', headers })).json()).toMatchObject({ status: 'ready', threads: [], pending: [{ threadId: working.json().threadId, target: 'diff', question: 'What changed?' }] });
      runs[0]!.resolve('It adds **more**.');
      await until(async () => (await askApp.inject({ method: 'GET', url: `/api/review-tour/asks/jobs/${working.json().job.id as string}`, headers })).statusCode === 200);
      expect((await askApp.inject({ method: 'GET', url: '/api/worktrees/cora/comparison/asks?kind=working', headers })).json().threads).toMatchObject([{ id: working.json().threadId, target: 'diff', conversation: session, turns: [{ answer: 'It adds **more**.' }] }]);
      // All PR is what the stored tour covers, so its questions go to the guide
      const pr = await askAbout('pr', { lines, question: 'Why?', fingerprint: patch.fingerprint });
      expect(pr.statusCode).toBe(202);
      expect(runs[1]!.request).toMatchObject({ label: '💬 Ask · Tour guide', resume: guideConversation });
      expect((await askApp.inject({ method: 'GET', url: '/api/worktrees/cora/comparison/asks?kind=pr', headers })).json().pending).toMatchObject([{ target: 'guide' }]);
      expect((await askApp.inject({ method: 'GET', url: '/api/worktrees/cora/comparison/asks?kind=working', headers })).json().pending).toEqual([]);
      // a file the tour left out (a test, here) is not the guide's, so it starts All PR's own conversation
      const excluded = await askAbout('pr', { lines: { ...lines, changeId: 'src/route.test.ts' }, question: 'And the test?', fingerprint: patch.fingerprint });
      expect(excluded.json()).toMatchObject({ status: 'pending', target: 'diff' });
      expect(runs[2]!.request).toMatchObject({ label: '💬 Ask · All PR changes' });
      expect(runs[2]!.request.resume).toBeUndefined();
      runs[2]!.resolve('It tests more.');
      await until(async () => (await askApp.inject({ method: 'GET', url: `/api/review-tour/asks/jobs/${excluded.json().job.id as string}`, headers })).statusCode === 200);
      // once the changes move past the tour, its lines go to that conversation too
      tourNow = 'review-fingerprint-moved';
      const moved = await askAbout('pr', { lines, question: 'Still the guide?', fingerprint: patch.fingerprint });
      expect(moved.json()).toMatchObject({ target: 'diff' });
      expect(runs[3]!.request).toMatchObject({ label: '💬 Ask · All PR changes', resume: session });
    } finally {
      await askApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('code review API', () => {
  it('starts a review with a tour, polls it, joins it to the stored tour and adds another', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-code-review-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true, pinned: false };
    const change = { id: 'chg_route0001', file: 'src/route.ts', category: 'implementation' as const, kind: 'hunk' as const, oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, patch: '@@ -1 +1,2 @@\n-old\n+new\n+more' };
    const comparison = { worktreeId: 'cora', workspace: '/worktrees/cora', branch: 'feature/review', scope: 'pr' as const, base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: 'review-fingerprint-1234', changes: [change] };
    const tour: ReviewTour = { title: 'Route tour', overview: 'Follow the route.', steps: [{ id: 'route', title: 'Route', explanation: 'The route changes.', changeIds: [change.id] }], scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: comparison.fingerprint, changes: [change] };
    let prepares = 0;
    let finishTour!: (tour: ReviewTour) => void;
    let tourProgress: ReviewRunProgress | undefined;
    const reviewTours = {
      capability: async () => ({ available: true, agent: 'codex', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] }),
      prepare: async () => { prepares += 1; return { comparison, resolved: { worktree } }; },
      generate: async (_prepared: unknown, _signal: AbortSignal, progress?: ReviewRunProgress) => { tourProgress = progress; return await new Promise<ReviewTour>(resolve => { finishTour = resolve; }); }
    };
    const runs: Array<{ request: { label: string; effort?: string; prompt: string; resume?: string; reply?: unknown; followUps?: true } & ReviewRunProgress; signal: AbortSignal; resolve: (value: unknown) => void }> = [];
    // each run answers in the reviewer's own conversation, which an Ask resumes
    const conversation = '019a0000-1111-7222-8333-444455556666';
    const closedWorktrees: string[] = [];
    const reviewRunner = { capability: async () => ({ available: true }), run: async (request: { label: string; prompt: string }, signal: AbortSignal) => ({ value: await new Promise(resolve => { runs.push({ request, signal, resolve }); }), conversation }), closeWorktree: async (worktreeId: string) => { closedWorktrees.push(worktreeId); } };
    const review = resolveReviewConfig({ presets: [{ id: 'correctness', label: 'Correctness', agent: 'codex', effort: 'high', prompt: 'Review for correctness.' }, { id: 'security', label: 'Security', agent: 'codex', prompt: 'Review for security.' }] }, { codex: {} });
    const reviewStore = new ReviewTourStore(join(directory, 'reviews.json'));
    const discovery = { worktreesNow: () => [worktree], dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [{ id: 'cora', label: 'Cora', available: true, worktrees: [{ id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', available: true, pinned: false, main: true, detached: false, locked: false, order: 0, branch: 'feature/review' }] }] }) };
    const reviewApp = await buildApp({ ...config, review }, { auth: new AuthService(hash, Buffer.alloc(32, 23).toString('base64url')), discovery: discovery as never, reviewStore, reviewTours: reviewTours as never, reviewRunner: reviewRunner as never, push: { notify: async () => undefined } as never });
    // wait until a condition holds
    const until = async (check: () => Promise<boolean>) => { for (let index = 0; index < 100 && !await check(); index += 1) await new Promise(resolve => setTimeout(resolve, 10)); };
    try {
      const boot = await reviewApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await reviewApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0] };
      const deleteHeaders = { ...headers, origin: 'https://agents.example.com', 'x-csrf-token': login.json().csrfToken };
      const mutationHeaders = { ...deleteHeaders, 'content-type': 'application/json' };
      const scope = { scope: 'pr', includeTests: false, includeDocs: false };

      const unknownPreset = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers: mutationHeaders, payload: JSON.stringify({ ...scope, codeReview: { preset: 'missing' } }) });
      const badEffort = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers: mutationHeaders, payload: JSON.stringify({ ...scope, codeReview: { preset: 'correctness', effort: 'max' } }) });
      const longFocus = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers: mutationHeaders, payload: JSON.stringify({ ...scope, codeReview: { preset: 'correctness', focus: 'x'.repeat(2_001) } }) });
      expect([unknownPreset.statusCode, badEffort.statusCode, longFocus.statusCode]).toEqual([400, 400, 400]);
      expect(unknownPreset.json()).toEqual({ status: 'error', error: { code: 'invalid_request', retryable: false } });
      expect(prepares).toBe(0);

      const started = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/jobs', headers: mutationHeaders, payload: JSON.stringify({ ...scope, effort: 'low', codeReview: { preset: 'correctness', focus: 'ナ'.repeat(2_000) } }) });
      expect(started.statusCode).toBe(202);
      expect(started.json()).toMatchObject({ status: 'pending', job: { id: expect.any(String), startedAt: expect.any(String) }, codeReview: { job: { id: expect.any(String), expiresAt: expect.any(String), retryAfterMs: 1_000, startedAt: expect.any(String) } } });
      // an interactive tour run names its Agent and its question state on the pending poll
      const tourJob = started.json().job.id as string;
      expect((await reviewApp.inject({ method: 'GET', url: `/api/review-tour/jobs/${tourJob}`, headers })).json()).not.toHaveProperty('run');
      tourProgress?.onStarted?.({ agentId: 'agent-tour' });
      tourProgress?.onAttention?.(true);
      expect((await reviewApp.inject({ method: 'GET', url: `/api/review-tour/jobs/${tourJob}`, headers })).json()).toEqual({ status: 'pending', job: started.json().job, run: { agentId: 'agent-tour', needsInput: true } });
      expect(prepares).toBe(1);
      expect(runs[0]!.request).toMatchObject({ label: '🔍 Review · Correctness', effort: 'high' });
      const reviewJob = started.json().codeReview.job.id as string;
      const pending = await reviewApp.inject({ method: 'GET', url: `/api/code-review/jobs/${reviewJob}`, headers });
      expect(pending.statusCode).toBe(202);
      expect(pending.json()).toEqual({ status: 'pending', job: started.json().codeReview.job });
      runs[0]!.request.onStarted?.({ agentId: 'agent-review' });
      expect((await reviewApp.inject({ method: 'GET', url: `/api/code-review/jobs/${reviewJob}`, headers })).json()).toMatchObject({ status: 'pending', run: { agentId: 'agent-review', needsInput: false } });
      runs[0]!.request.onAttention?.(true);
      expect((await reviewApp.inject({ method: 'GET', url: `/api/code-review/jobs/${reviewJob}`, headers })).json().run).toEqual({ agentId: 'agent-review', needsInput: true });
      expect((await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour', headers })).statusCode).toBe(404);

      // the review finishes before the tour
      runs[0]!.resolve({ findings: [{ changeId: change.id, side: 'additions', startLine: 2, endLine: 2, severity: 'high', title: 'Unchecked value', body: 'The new line skips validation.' }], general: [] });
      await until(async () => (await reviewApp.inject({ method: 'GET', url: `/api/code-review/jobs/${reviewJob}`, headers })).statusCode === 200);
      const ready = await reviewApp.inject({ method: 'GET', url: `/api/code-review/jobs/${reviewJob}`, headers });
      expect(ready.json()).toMatchObject({ status: 'ready', review: { fingerprint: comparison.fingerprint, preset: { id: 'correctness', label: 'Correctness', agent: 'codex' }, effort: 'high', findings: [{ changeId: change.id, side: 'additions', startLine: 2, endLine: 2, severity: 'high' }], general: [] } });
      // the tour keeps its guide's conversation, which an Ask about its lines resumes
      const guideConversation = '019a0000-2222-7222-8333-444455556666';
      finishTour({ ...tour, guide: { agent: 'codex', conversation: guideConversation, effort: 'low' } });
      await until(async () => (await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour', headers })).statusCode === 200);
      const stored = await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour', headers });
      expect(stored.json()).toMatchObject({ status: 'ready', review: { tour: { fingerprint: comparison.fingerprint }, codeReview: ready.json().review } });
      expect(stored.json().review).not.toHaveProperty('codeReviewJob');
      const dashboard = await reviewApp.inject({ method: 'GET', url: '/api/dashboard', headers });
      expect(dashboard.json().codeReview).toEqual({ defaultPreset: 'correctness', presets: [{ id: 'correctness', label: 'Correctness', agent: 'codex', effort: 'high', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], available: true }, { id: 'security', label: 'Security', agent: 'codex', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], available: true }] });
      expect(dashboard.json().reviews).toEqual([expect.objectContaining({ worktreeId: 'cora', codeReview: 'ready', findings: 1 })]);

      // ask the reviewer about its Finding: a job resuming the review's conversation, stored on the thread once answered
      const findingId = stored.json().review.codeReview.findings[0].id as string;
      const badAsk = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/asks', headers: mutationHeaders, payload: JSON.stringify({ target: 'reviewer', findingId, question: '   ', fingerprint: comparison.fingerprint }) });
      expect(badAsk.statusCode).toBe(400);
      const asked = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/asks', headers: mutationHeaders, payload: JSON.stringify({ target: 'reviewer', findingId, question: 'Why skip it?', fingerprint: comparison.fingerprint }) });
      expect(asked.statusCode).toBe(202);
      expect(asked.json()).toMatchObject({ status: 'pending', threadId: findingId, job: { id: expect.any(String) } });
      expect(runs[1]!.request).toMatchObject({ label: '💬 Ask · Correctness', resume: conversation, reply: { kind: 'text' }, followUps: true, effort: 'high' });
      const askJob = asked.json().job.id as string;
      expect((await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour/asks', headers })).json()).toEqual({ status: 'ready', threads: [], pending: [{ threadId: findingId, target: 'reviewer', anchor: expect.objectContaining({ findingId }), question: 'Why skip it?', job: asked.json().job }] });
      runs[1]!.request.onStarted?.({ agentId: 'agent-ask' });
      expect((await reviewApp.inject({ method: 'GET', url: `/api/review-tour/asks/jobs/${askJob}`, headers })).json()).toMatchObject({ status: 'pending', run: { agentId: 'agent-ask', needsInput: false } });
      expect((await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/asks', headers: mutationHeaders, payload: JSON.stringify({ target: 'reviewer', findingId, question: 'And?', fingerprint: comparison.fingerprint }) })).json()).toEqual({ status: 'error', error: { code: 'busy', retryable: true } });
      runs[1]!.resolve('Because **validation** happens later.');
      await until(async () => (await reviewApp.inject({ method: 'GET', url: `/api/review-tour/asks/jobs/${askJob}`, headers })).statusCode === 200);
      const threads = (await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour/asks', headers })).json();
      expect(threads).toMatchObject({ status: 'ready', pending: [], threads: [{ id: findingId, target: 'reviewer', conversation, anchor: { findingId, file: 'src/route.ts', side: 'additions', startLine: 2, endLine: 2 }, turns: [{ question: 'Why skip it?', answer: 'Because **validation** happens later.' }] }] });
      runs.splice(1, 1);

      // ask the guide about some lines: a new thread in the tour's own conversation
      const toGuide = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/review-tour/asks', headers: mutationHeaders, payload: JSON.stringify({ target: 'guide', lines: { changeId: change.id, side: 'additions', startLine: 1, endLine: 2 }, question: 'What changed?', fingerprint: comparison.fingerprint }) });
      expect(toGuide.statusCode).toBe(202);
      const guideThread = toGuide.json().threadId as string;
      expect(runs[1]!.request).toMatchObject({ label: '💬 Ask · Tour guide', resume: guideConversation, reply: { kind: 'text' }, followUps: true, effort: 'low' });
      runs[1]!.resolve('It adds **more**.');
      await until(async () => (await reviewApp.inject({ method: 'GET', url: `/api/review-tour/asks/jobs/${toGuide.json().job.id as string}`, headers })).statusCode === 200);
      expect((await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour/asks', headers })).json().threads).toMatchObject([{ id: findingId }, { id: guideThread, target: 'guide', conversation: guideConversation, anchor: { changeId: change.id, file: 'src/route.ts', side: 'additions', startLine: 1, endLine: 2 }, turns: [{ question: 'What changed?', answer: 'It adds **more**.' }] }]);
      runs.splice(1, 1);

      // "Add AI review" to the stored tour
      const stale = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/code-review/jobs', headers: mutationHeaders, payload: JSON.stringify({ ...scope, fingerprint: 'other-fingerprint-1234', preset: 'security' }) });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toEqual({ status: 'error', error: { code: 'stale_during_generation', retryable: true } });
      const invalidAdd = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/code-review/jobs', headers: mutationHeaders, payload: JSON.stringify({ ...scope, fingerprint: comparison.fingerprint, preset: 'missing' }) });
      expect(invalidAdd.statusCode).toBe(400);
      const added = await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/code-review/jobs', headers: mutationHeaders, payload: JSON.stringify({ ...scope, fingerprint: comparison.fingerprint, preset: 'security', effort: 'xhigh' }) });
      expect(added.statusCode).toBe(202);
      expect(added.json()).toMatchObject({ status: 'pending', job: { id: expect.any(String), retryAfterMs: 1_000 } });
      expect(runs[1]!.request).toMatchObject({ label: '🔍 Review · Security', effort: 'xhigh' });
      const resumed = await reviewApp.inject({ method: 'GET', url: '/api/worktrees/cora/review-tour', headers });
      expect(resumed.json().review.codeReviewJob).toEqual(added.json().job);
      expect((await reviewApp.inject({ method: 'GET', url: '/api/dashboard', headers })).json().reviews).toEqual([expect.objectContaining({ codeReview: 'running' })]);
      const cancelled = await reviewApp.inject({ method: 'DELETE', url: `/api/code-review/jobs/${added.json().job.id as string}`, headers: deleteHeaders });
      expect(cancelled.statusCode).toBe(204);
      expect(runs[1]!.signal.aborted).toBe(true);
      const gone = await reviewApp.inject({ method: 'GET', url: `/api/code-review/jobs/${added.json().job.id as string}`, headers });
      expect(gone.statusCode).toBe(410);
      expect(gone.json()).toMatchObject({ status: 'error', error: { code: 'job_cancelled' } });
      expect((await reviewApp.inject({ method: 'DELETE', url: '/api/code-review/jobs/unknown', headers: deleteHeaders })).statusCode).toBe(404);

      // dismissing the tour clears its review and its threads, and closes the Agents its questions kept
      closedWorktrees.length = 0;
      expect((await reviewApp.inject({ method: 'DELETE', url: '/api/worktrees/cora/review-tour', headers: deleteHeaders })).statusCode).toBe(204);
      expect(await reviewStore.codeReview('cora', 'feature/review', comparison.fingerprint)).toBeUndefined();
      expect(await reviewStore.askThreads('cora', 'feature/review', comparison.fingerprint)).toEqual([]);
      expect(closedWorktrees).toEqual(['cora']);
    } finally { await reviewApp.close(); await rm(directory, { recursive: true, force: true }); }
  }, 15_000);

  it('adds a review of a Since my review tour that judges the earlier threads the tour kept', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-code-review-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true, pinned: false };
    const change = { id: 'chg_route0001', file: 'src/route.ts', category: 'implementation' as const, kind: 'hunk' as const, oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, patch: '@@ -1 +1,2 @@\n-old\n+new\n+more' };
    const since = { scope: 'since-review' as const, reviewedCommit: 'a'.repeat(40), baseBranch: 'main', baseTree: 'b'.repeat(40) };
    const comparison = { worktreeId: 'cora', workspace: '/worktrees/cora', branch: 'feature/review', ...since, head: 'c'.repeat(40), base: 'aaaaaaa (rebased)', includeTests: false, includeDocs: false, fingerprint: 'review-fingerprint-1234', changes: [change] };
    const earlierThreads = { pullRequest: 7, threads: [{ id: 'PRRT_1', path: 'src/route.ts', line: 2, resolved: false, outdated: false, diffHunk: '@@ -1 +1 @@', comments: [{ id: 'C1', author: 'octocat', bot: false, mine: true as const, body: 'Validate the new line.', createdAt: '2026-10-01T00:00:00Z', url: 'https://github.com/octo/repo/pull/7#discussion_C1' }] }] };
    const tour: ReviewTour = { title: 'Route tour', overview: 'Follow the route.', steps: [{ id: 'route', title: 'Route', explanation: 'The route changes.', changeIds: [change.id] }], ...since, base: comparison.base, includeTests: false, includeDocs: false, fingerprint: comparison.fingerprint, changes: [change], earlierThreads };
    // a recapture never reads GitHub again: it carries only the threads it is handed
    const reviewTours = { capability: async () => ({ available: true, agent: 'codex', efforts: [] }), prepare: async (_worktreeId: string, _input: unknown, handed?: unknown) => ({ comparison, resolved: { worktree }, ...(handed === undefined ? {} : { earlierThreads: handed }) }) };
    const runs: Array<{ prompt: string }> = [];
    const reviewRunner = { capability: async () => ({ available: true }), run: async (request: { prompt: string }) => { runs.push(request); return await new Promise(() => {}); }, closeWorktree: async () => {} };
    const review = resolveReviewConfig({ presets: [{ id: 'correctness', label: 'Correctness', agent: 'codex', prompt: 'Review for correctness.' }] }, { codex: {} });
    const reviewStore = new ReviewTourStore(join(directory, 'reviews.json'));
    const discovery = { worktreesNow: () => [worktree], dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [] }) };
    const reviewApp = await buildApp({ ...config, review }, { auth: new AuthService(hash, Buffer.alloc(32, 23).toString('base64url')), discovery: discovery as never, reviewStore, reviewTours: reviewTours as never, reviewRunner: reviewRunner as never, push: { notify: async () => undefined } as never });
    try {
      const boot = await reviewApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await reviewApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], origin: 'https://agents.example.com', 'x-csrf-token': login.json().csrfToken, 'content-type': 'application/json' };
      const add = async () => await reviewApp.inject({ method: 'POST', url: '/api/worktrees/cora/code-review/jobs', headers, payload: JSON.stringify({ scope: 'since-review', reviewedCommit: since.reviewedCommit, baseBranch: 'main', includeTests: false, includeDocs: false, fingerprint: comparison.fingerprint, preset: 'correctness' }) });
      // without the tour's threads there is nothing to judge them by, nor with another tour's
      expect((await add()).json()).toEqual({ status: 'error', error: { code: 'stale_during_generation', retryable: true } });
      await reviewStore.save('cora', 'feature/review', { ...tour, fingerprint: 'older-fingerprint-1234' });
      expect((await add()).json()).toEqual({ status: 'error', error: { code: 'stale_during_generation', retryable: true } });
      expect(runs).toEqual([]);
      await reviewStore.save('cora', 'feature/review', tour);
      expect((await add()).statusCode).toBe(202);
      for (let index = 0; index < 50 && runs.length === 0; index += 1) await new Promise(resolve => setTimeout(resolve, 10));
      expect(runs[0]!.prompt).toContain('Validate the new line.');
    } finally { await reviewApp.close(); await rm(directory, { recursive: true, force: true }); }
  });
});

describe('queued prompt API', () => {
  // pair shared attachment storage with the repository's host namespace
  it('uses the host repository rather than a different stack workspace for Scratch attachments', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-scratch-attachment-api-'));
    vi.stubEnv('RAC_SERVER_CHECKOUT', directory);
    vi.stubEnv('RAC_HOST_TMUX_DIR', '/fixture/host-tmux');
    vi.stubEnv('RAC_HOST_REPOSITORY', '/host/console-checkout');
    vi.stubEnv('RAC_HOST_WORKSPACE', '/host/stack-workspace');
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/host/unmounted-home', title: 'Ready' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let pasted = '';
    let submitted = false;
    const queuedApp = await buildApp(config, {
      auth: new AuthService(hash, Buffer.alloc(32, 35).toString('base64url')),
      // discover a host-side Scratch pane without a mapped worktree
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [] } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      promptHistory: new PromptHistoryService(join(directory, 'history.json')),
      tmux: {
        // retain the actual outbound host reference
        pastePrompt: async (_socket: typeof socket, _pane: string, _buffer: string, prompt: string) => { pasted = prompt; return true; },
        // acknowledge only the submitted draft
        capture: async () => submitted ? '› ' : `› [Pasted Content ${[...pasted].length} chars]`,
        // accept one idle prompt
        sendKeys: async () => { submitted = true; return true; }
      } as never
    });
    try {
      const boot = await queuedApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await queuedApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const response = await queuedApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: '', attachments: [{ name: 'report.csv', data: Buffer.from('report bytes').toString('base64') }] } });
      expect(response.statusCode).toBe(204);
      const hostPrefix = 'Attached files:\n@/host/console-checkout/';
      expect(pasted.startsWith(hostPrefix)).toBe(true);
      await expect(readFile(join(directory, pasted.slice(hostPrefix.length).trimEnd()), 'utf8')).resolves.toBe('report bytes');
      const listed = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      expect(listed.json().prompts).toEqual([]);
    } finally {
      // release the app and its isolated shared checkout
      await queuedApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  // preserve every valid attachment beyond the former request count cap
  it('accepts a durable prompt with more than ten attachments when immediate agent acknowledgement is missing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-unacknowledged-prompt-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: directory, title: 'Ready' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let pasted = '';
    // create distinct one-byte files beyond the former count cap
    const attachments = Array.from({ length: 11 }, (_, index) => ({ name: `context-${index}.txt`, data: 'eA==' }));
    const queuedApp = await buildApp(config, {
      auth: new AuthService(hash, Buffer.alloc(32, 34).toString('base64url')),
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [] } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      tmux: {
        pastePrompt: async (_socket: typeof socket, _pane: string, _buffer: string, prompt: string) => { pasted = prompt; return true; },
        capture: async () => `› ${pasted}`,
        // model a key accepted by tmux but ignored by Codex
        sendKeys: async () => true
      } as never
    });
    try {
      const boot = await queuedApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await queuedApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const submitted = await queuedApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Retain this prompt', attachments } });
      const listed = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });

      expect(submitted.statusCode).toBe(204);
      // verify every attachment survives request parsing and queue persistence
      const summaries = attachments.map(attachment => ({ name: attachment.name, size: 1 }));
      expect(listed.json().prompts).toMatchObject([{ text: 'Retain this prompt', attachments: summaries }]);
    } finally {
      await queuedApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('lists, reorders, edits, and cancels prompts waiting behind a busy agent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-queued-prompt-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: '⠋ Working' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const queuedApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 11).toString('base64url')),
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [worktree] } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json'))
    });
    try {
      const boot = await queuedApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await queuedApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      await queuedApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'First prompt', attachments: [] } });
      await queuedApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Second prompt', attachments: [] } });

      const listed = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      const [first, second] = listed.json().prompts as Array<{ id: string; text: string }>;
      const moved = await queuedApp.inject({ method: 'POST', url: `/api/agents/agent-1/queued-prompts/${second!.id}/move`, headers, payload: { direction: 'earlier' } });
      const edited = await queuedApp.inject({ method: 'PUT', url: `/api/agents/agent-1/queued-prompts/${second!.id}`, headers, payload: { prompt: 'Edited second prompt' } });
      const cancelled = await queuedApp.inject({ method: 'DELETE', url: `/api/agents/agent-1/queued-prompts/${first!.id}`, headers });
      const remaining = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });

      expect(listed.statusCode).toBe(200);
      expect([first?.text, second?.text]).toEqual(['First prompt', 'Second prompt']);
      expect(moved.json().prompts.map((prompt: { id: string }) => prompt.id)).toEqual([second!.id, first!.id]);
      expect(edited.json()).toMatchObject({ id: second!.id, text: 'Edited second prompt' });
      expect(cancelled.statusCode).toBe(204);
      expect(remaining.json().prompts).toMatchObject([{ id: second!.id, text: 'Edited second prompt' }]);
    } finally {
      await queuedApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('saves a queued prompt as a note, consuming the queued copy and retaining its attachments', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-save-queued-prompt-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Renamed Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: '⠋ Working' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const dashboardUpdates = { setLoader: () => {}, refresh: async () => { throw new Error('refresh unavailable'); }, close: () => {} };
    const queuedApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 12).toString('base64url')),
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [worktree] } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      notes: new WorktreeNoteService(join(directory, 'notes.json')),
      // keep the durable save successful when publication fails
      dashboardUpdates: dashboardUpdates as never
    });
    try {
      const boot = await queuedApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await queuedApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      await queuedApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Save this prompt', attachments: [{ name: 'context.txt', data: Buffer.from('context').toString('base64') }] } });
      const listed = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      const [queued] = listed.json().prompts as Array<{ id: string }>;

      const saved = await queuedApp.inject({ method: 'POST', url: `/api/agents/agent-1/queued-prompts/${queued!.id}/save`, headers });
      const remaining = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      const worktreeNotes = await queuedApp.inject({ method: 'GET', url: '/api/worktrees/cora/notes', headers: { host: headers.host, cookie: headers.cookie } });
      const attachmentPayload = await queuedApp.inject({ method: 'GET', url: `/api/worktrees/cora/notes/${saved.json().id}/attachments`, headers: { host: headers.host, cookie: headers.cookie } });

      expect(saved.statusCode).toBe(201);
      expect(saved.json()).toMatchObject({ title: expect.stringMatching(/^\d{2}\/\d{2} (?:1[0-2]|[1-9]):[0-5]\d(?:am|pm) in Renamed Cora: 'Save this prompt'$/u), text: 'Save this prompt', source: 'queued-prompt', attachments: [{ name: 'context.txt', size: 7 }] });
      expect(JSON.stringify(saved.json())).not.toContain('Y29udGV4dA==');
      expect(remaining.json()).toEqual({ prompts: [] });
      expect(worktreeNotes.json().notes).toMatchObject([{ title: expect.stringMatching(/^\d{2}\/\d{2} (?:1[0-2]|[1-9]):[0-5]\d(?:am|pm) in Renamed Cora: 'Save this prompt'$/u), text: 'Save this prompt', source: 'queued-prompt', attachments: [{ name: 'context.txt', size: 7 }] }]);
      expect(attachmentPayload.json()).toEqual({ attachments: [{ name: 'context.txt', data: 'Y29udGV4dA==' }] });
    } finally {
      await queuedApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  // publish the note revision without waiting for dashboard polling
  it('publishes a dashboard update after explicitly saving a queued prompt as a note', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-save-queued-prompt-update-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = testWorktree({ id: 'cora', projectId: 'cora', label: 'Renamed Cora', path: '/worktrees/cora', identity: '/worktrees/cora' });
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: worktree.path, worktreeId: worktree.id, projectId: worktree.projectId, title: '⠋ Working' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const dashboardUpdates = new DashboardUpdates<DashboardPayload>(dashboardFingerprint);
    const dashboardProject = {
      id: 'cora', label: 'Cora', mode: 'repository' as const, available: true, manageWorktrees: true, stalePaths: [],
      worktrees: [{ id: worktree.id, projectId: worktree.projectId, label: worktree.label, path: worktree.path, available: true, pinned: true, main: true, detached: false, locked: false, order: 0 }]
    };
    const queuedApp = await buildApp({ ...config, projects: [testProject({ id: 'cora', label: 'Cora', path: worktree.path, identity: worktree.identity })] }, {
      auth: new AuthService(hash, Buffer.alloc(32, 35).toString('base64url')),
      discovery: {
        target: async (id: string) => id === agent.id ? { agent, socket } : undefined,
        worktreesNow: () => [worktree],
        // expose the same agent and worktree represented by the save route
        dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [agent], projects: [dashboardProject] })
      } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      notes: new WorktreeNoteService(join(directory, 'notes.json')),
      dashboardUpdates
    });
    try {
      const boot = await queuedApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await queuedApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      await queuedApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Publish this note' } });
      const listed = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      const [queued] = listed.json().prompts as Array<{ id: string }>;
      const revisions: Array<number | undefined> = [];
      // record dashboard publications directly
      dashboardUpdates.subscribe(snapshot => { revisions.push(snapshot.notesRevision); });
      await dashboardUpdates.refresh();

      const saved = await queuedApp.inject({ method: 'POST', url: `/api/agents/agent-1/queued-prompts/${queued!.id}/save`, headers });

      expect(saved.statusCode).toBe(201);
      // allow the best-effort refresh to publish asynchronously
      await vi.waitFor(() => { expect(revisions).toEqual([0, 1]); });
    } finally {
      await queuedApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('leaves a queued prompt in place and returns an error when the note store fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-save-queued-prompt-fail-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: '⠋ Working' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const queuedApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 14).toString('base64url')),
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [worktree] } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      // the notes store refuses every write
      notes: { createWithText: async () => undefined } as never
    });
    try {
      const boot = await queuedApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await queuedApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      await queuedApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Keep this prompt' } });
      const listed = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      const [queued] = listed.json().prompts as Array<{ id: string }>;

      const saved = await queuedApp.inject({ method: 'POST', url: `/api/agents/agent-1/queued-prompts/${queued!.id}/save`, headers });
      const remaining = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });

      expect(saved.statusCode).toBe(409);
      expect(remaining.json().prompts).toMatchObject([{ id: queued!.id, text: 'Keep this prompt' }]);
    } finally {
      await queuedApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('drains a halted queue into queued prompt notes when active work fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-drain-queue-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    // a realistic `<projectId>:<realpath>` wire id, so the drain's projectId collapse is exercised
    const worktree = { id: 'cora:/worktrees/cora', projectId: 'cora', label: 'Release Lane', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: '⠋ Working' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let capture = ['› Earlier prompt', '', '• Earlier answer', '', '─ Worked for 1s', '', '› Active prompt', '', '• Working'].join('\n');
    const drainApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 15).toString('base64url')),
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [worktree], dashboard: async () => ({ generation: 1, places: [], agents: [agent], projects: [] }) } as never,
      tmux: { pastePrompt: async () => true, capture: async () => capture, sendKeys: async () => true } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      notes: new WorktreeNoteService(join(directory, 'notes.json'))
    });
    try {
      const boot = await drainApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await drainApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      // both prompts queue behind the working agent
      await drainApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'First undelivered', attachments: [{ name: 'context.txt', data: Buffer.from('context').toString('base64') }] } });
      await drainApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Second undelivered' } });

      // the active turn fails: observing the pane halts the queue and drains it into Notes
      capture = ['› Active prompt', '', '■ Request failed', ''].join('\n');
      agent.title = 'Ready';
      const dashboard = await drainApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: headers.host, cookie: headers.cookie } });

      const remaining = await drainApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      // read back through the same worktree wire id the fly-out uses: both the drain key and the read
      // key must collapse `<projectId>:<realpath>` to the Project id, or the notes would be invisible
      const worktreeNotes = await drainApp.inject({ method: 'GET', url: `/api/worktrees/${encodeURIComponent('cora:/worktrees/cora')}/notes`, headers: { host: headers.host, cookie: headers.cookie } });

      expect(remaining.json()).toEqual({ prompts: [] });
      const drained = worktreeNotes.json().notes as Array<{ title: string; text: string; source?: string; attachments?: Array<{ name: string; size: number }> }>;
      // one note per prompt, drained front-of-queue first (so the notes list, newest first, reverses them)
      expect(drained.map(note => note.text)).toEqual(['Second undelivered', 'First undelivered']);
      expect(drained[1]?.attachments).toEqual([{ name: 'context.txt', size: 7 }]);
      expect(drained.every(note => /^\d{2}\/\d{2} (?:1[0-2]|[1-9]):[0-5]\d(?:am|pm) in Release Lane: '(?:First|Second) undelivered'$/u.test(note.title))).toBe(true);
      expect(drained.every(note => note.source === 'queued-prompt')).toBe(true);
      expect(dashboard.json().notesRevision).toBe(2);
    } finally {
      await drainApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('drains a departed Agent\'s queued prompts into the notes of the Worktree it ran in', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-departed-queue-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora:/worktrees/cora', projectId: 'cora', label: 'Release Lane', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: '⠋ Working' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let alive = true;
    const departedApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 15).toString('base64url')),
      discovery: { target: async (id: string) => alive && id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [worktree], dashboard: async () => ({ generation: 1, places: [], agents: alive ? [agent] : [], projects: [] }) } as never,
      tmux: { pastePrompt: async () => true, capture: async () => '', sendKeys: async () => true } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      promptHistory: new PromptHistoryService(join(directory, 'history.json')),
      notes: new WorktreeNoteService(join(directory, 'notes.json'))
    });
    try {
      const boot = await departedApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await departedApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      await departedApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Left behind' } });

      // the pane is gone; its prompt is kept through the grace window, then saved
      alive = false;
      vi.useFakeTimers({ toFake: ['Date'] });
      await departedApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: headers.host, cookie: headers.cookie } });
      vi.setSystemTime(Date.now() + 31_000);
      await departedApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: headers.host, cookie: headers.cookie } });
      const worktreeNotes = await departedApp.inject({ method: 'GET', url: `/api/worktrees/${encodeURIComponent(worktree.id)}/notes`, headers: { host: headers.host, cookie: headers.cookie } });

      expect(worktreeNotes.json().notes).toMatchObject([{ text: 'Left behind', source: 'queued-prompt' }]);
      expect(worktreeNotes.json().notes[0].title).toMatch(/^\d{2}\/\d{2} (?:1[0-2]|[1-9]):[0-5]\d(?:am|pm) in Release Lane: 'Left behind'$/u);
    } finally {
      vi.useRealTimers();
      await departedApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('saves a scratch agent queued prompt as a note under its scratch note key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-save-scratch-note-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    // no configured worktree: the queue keys as agent:<id> while notes key by the hashed Scratch dir
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/home/me/scratch', title: '⠋ Working' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const queuedApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 16).toString('base64url')),
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [] } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      notes: new WorktreeNoteService(join(directory, 'notes.json'))
    });
    try {
      const boot = await queuedApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await queuedApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      await queuedApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Scratch prompt' } });
      const listed = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      const [queued] = listed.json().prompts as Array<{ id: string }>;

      const saved = await queuedApp.inject({ method: 'POST', url: `/api/agents/agent-1/queued-prompts/${queued!.id}/save`, headers });
      const remaining = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      // the agent notes route resolves the same scratch key, so the saved note is round-tripped through it
      const agentNotes = await queuedApp.inject({ method: 'GET', url: '/api/agents/agent-1/notes', headers: { host: headers.host, cookie: headers.cookie } });

      expect(saved.statusCode).toBe(201);
      expect(saved.json()).toMatchObject({ title: expect.stringMatching(/^\d{2}\/\d{2} (?:1[0-2]|[1-9]):[0-5]\d(?:am|pm) in scratch: 'Scratch prompt'$/u), text: 'Scratch prompt', source: 'queued-prompt' });
      expect(remaining.json()).toEqual({ prompts: [] });
      expect(agentNotes.json().notes).toMatchObject([{ title: expect.stringMatching(/^\d{2}\/\d{2} (?:1[0-2]|[1-9]):[0-5]\d(?:am|pm) in scratch: 'Scratch prompt'$/u), text: 'Scratch prompt', source: 'queued-prompt' }]);
    } finally {
      await queuedApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('drains a scratch agent halted queue into a note under its scratch note key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-drain-scratch-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    // no configured worktree: the queue keys as agent:<id> and the drain must resolve the scratch key
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/home/me/scratch', title: '⠋ Working' });
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    let capture = ['› Active prompt', '', '• Working'].join('\n');
    const drainApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 17).toString('base64url')),
      discovery: { target: async (id: string) => id === agent.id ? { agent, socket } : undefined, worktreesNow: () => [], dashboard: async () => ({ generation: 1, places: [], agents: [agent], projects: [] }) } as never,
      tmux: { pastePrompt: async () => true, capture: async () => capture, sendKeys: async () => true } as never,
      queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
      notes: new WorktreeNoteService(join(directory, 'notes.json'))
    });
    try {
      const boot = await drainApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await drainApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      await drainApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Scratch undelivered' } });

      capture = ['› Active prompt', '', '■ Request failed', ''].join('\n');
      agent.title = 'Ready';
      await drainApp.inject({ method: 'GET', url: '/api/dashboard', headers: { host: headers.host, cookie: headers.cookie } });

      const remaining = await drainApp.inject({ method: 'GET', url: '/api/agents/agent-1/queued-prompts', headers: { host: headers.host, cookie: headers.cookie } });
      const agentNotes = await drainApp.inject({ method: 'GET', url: '/api/agents/agent-1/notes', headers: { host: headers.host, cookie: headers.cookie } });

      expect(remaining.json()).toEqual({ prompts: [] });
      expect(agentNotes.json().notes).toMatchObject([{ title: expect.stringMatching(/^\d{2}\/\d{2} (?:1[0-2]|[1-9]):[0-5]\d(?:am|pm) in scratch: 'Scratch undelivered'$/u), text: 'Scratch undelivered', source: 'queued-prompt' }]);
    } finally {
      await drainApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('prompt history API', () => {
  it('records and lists history per Agent, never a sibling\'s at the same Worktree', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agents = [
      stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready' }),
      stated({ id: 'agent-2', pane: { paneId: '%2', sessionId: 'socket:$2', socketFingerprint: 'socket' }, home: '/worktrees/cora', title: 'Ready' })
    ];
    const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
    const stored: Array<{ id: string; text: string; createdAt: string }> = [];
    const keys: string[] = [];
    const promptHistory = {
      list: async (key: string) => { keys.push(`list:${key}`); return [...stored]; },
      record: async (key: string, text: string) => {
        keys.push(`record:${key}`);
        const entry = { id: 'prompt-history-001', text, createdAt: '2026-08-04T01:00:00.000Z' };
        stored.unshift(entry);
        return entry;
      }
    };
    const historyApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 10).toString('base64url')),
      discovery: { target: async (id: string) => { const agent = agents.find(candidate => candidate.id === id); return agent === undefined ? undefined : { agent, socket }; }, worktreesNow: () => [worktree] } as never,
      tmux: { pastePrompt: async () => true, sendKeys: async () => true } as never,
      promptHistory: promptHistory as never
    });
    try {
      const boot = await historyApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await historyApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      const queued = await historyApp.inject({ method: 'POST', url: '/api/agents/agent-1/prompt', headers, payload: { prompt: 'Review this branch.' } });
      const listed = await historyApp.inject({ method: 'GET', url: '/api/agents/agent-1/prompt-history', headers: { host: headers.host, cookie: headers.cookie } });
      await historyApp.inject({ method: 'GET', url: '/api/agents/agent-2/prompt-history', headers: { host: headers.host, cookie: headers.cookie } });

      expect(queued.statusCode).toBe(204);
      expect(listed.json()).toEqual({ prompts: stored });
      expect(keys).toEqual(['record:agent:agent-1', 'list:agent:agent-1', 'list:agent:agent-2']);
    } finally {
      await historyApp.close();
    }
  }, 15_000);
});

describe('worktree notes API', () => {
  it('lists, creates, updates, and deletes notes for the configured worktree', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'potato', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const stored: Array<{ id: string; text: string; title?: string }> = [{ id: 'note-identifier-001', text: 'Existing note' }];
    const keys: string[] = [];
    const notes = {
      list: async (key: string) => { keys.push(`list:${key}`); return [...stored]; },
      create: async (key: string, title?: string) => { keys.push(`create:${key}:${title ?? ''}`); const note = { id: 'note-identifier-002', text: '', ...(title === undefined ? {} : { title }) }; stored.unshift(note); return note; },
      update: async (key: string, noteId: string, text: string) => { keys.push(`update:${key}:${noteId}`); const note = stored.find(candidate => candidate.id === noteId); if (note === undefined) return undefined; note.text = text; return { ...note }; },
      rename: async (key: string, noteId: string, title: string) => { keys.push(`rename:${key}:${noteId}`); const note = stored.find(candidate => candidate.id === noteId); if (note === undefined) return undefined; note.title = title; return { ...note }; },
      resolve: async (key: string, noteId: string) => { const note = stored.find(candidate => candidate.id === noteId); return note === undefined ? undefined : { key, note }; },
      deleteWithUndo: async (key: string, noteId: string) => { keys.push(`delete:${key}:${noteId}`); const index = stored.findIndex(candidate => candidate.id === noteId); return index < 0 ? undefined : { note: stored.splice(index, 1)[0], undoToken: 'worktree-delete-token' }; },
      undoDeletion: async (token: string) => { keys.push(`undo:${token}`); const note = { id: 'note-identifier-001', text: 'Existing note' }; stored.push(note); return note; }
    };
    const discovery = { worktreesNow: () => [worktree], place: async () => undefined, dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [] }) };
    const notesApp = await buildApp({ ...config }, { auth: new AuthService(hash, Buffer.alloc(32, 10).toString('base64url')), discovery: discovery as never, notes: notes as never });
    try {
      const boot = await notesApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await notesApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      const listed = await notesApp.inject({ method: 'GET', url: '/api/worktrees/cora/notes', headers: { host: headers.host, cookie: headers.cookie } });
      const created = await notesApp.inject({ method: 'POST', url: '/api/worktrees/cora/notes', headers, payload: { title: 'Assistant response' } });
      const updated = await notesApp.inject({ method: 'PUT', url: '/api/worktrees/cora/notes/note-identifier-002', headers, payload: { text: 'Autosaved note' } });
      const renamed = await notesApp.inject({ method: 'PATCH', url: '/api/worktrees/cora/notes/note-identifier-002', headers, payload: { title: 'Release checklist' } });
      // accept the explicit json bodies forwarded by chunked browser transports
      const jsonHeaders = { ...headers, 'content-type': 'application/json', 'transfer-encoding': 'chunked' };
      const deleted = await notesApp.inject({ method: 'DELETE', url: '/api/worktrees/cora/notes/note-identifier-001', headers: jsonHeaders, payload: '{}' });
      const restored = await notesApp.inject({ method: 'POST', url: '/api/notes/deletions/worktree-delete-token/undo', headers: jsonHeaders, payload: '{}' });
      const missing = await notesApp.inject({ method: 'GET', url: '/api/worktrees/missing/notes', headers: { host: headers.host, cookie: headers.cookie } });

      expect(listed.json()).toEqual({ notes: [{ id: 'note-identifier-001', text: 'Existing note' }] });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toEqual({ id: 'note-identifier-002', text: '', title: 'Assistant response' });
      expect(updated.json()).toEqual({ id: 'note-identifier-002', text: 'Autosaved note', title: 'Assistant response' });
      expect(renamed.json()).toEqual({ id: 'note-identifier-002', text: 'Autosaved note', title: 'Release checklist' });
      expect(deleted.json()).toEqual({ id: 'note-identifier-001', text: 'Existing note', undoToken: 'worktree-delete-token' });
      expect(restored.json()).toEqual({ id: 'note-identifier-001', text: 'Existing note' });
      expect(missing.statusCode).toBe(404);
      expect(keys).toEqual(['list:potato', 'create:potato:Assistant response', 'update:potato:note-identifier-002', 'rename:potato:note-identifier-002', 'delete:potato:note-identifier-001', 'undo:worktree-delete-token']);
    } finally { await notesApp.close(); }
  }, 15_000);

  it('keeps scratch notes available through the live agent', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'scratch-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/home/ubuntu', title: 'Scratch' });
    const stored: Array<{ id: string; text: string; title?: string }> = [{ id: 'note-identifier-001', text: 'Scratch note' }];
    const keys: string[] = [];
    const notes = {
      list: async (key: string) => { keys.push(key); return [...stored]; },
      create: async (key: string, title?: string) => { keys.push(key); const note = { id: 'note-identifier-002', text: '', ...(title === undefined ? {} : { title }) }; stored.unshift(note); return note; },
      update: async (key: string, noteId: string, text: string) => {
        keys.push(key);
        const note = stored.find(candidate => candidate.id === noteId);
        // require one fixture note
        if (note === undefined) return undefined;
        note.text = text;
        return { ...note };
      },
      rename: async (key: string, noteId: string, title: string) => {
        keys.push(key);
        const note = stored.find(candidate => candidate.id === noteId);
        // require one fixture note
        if (note === undefined) return undefined;
        note.title = title;
        return { ...note };
      },
      resolve: async (key: string, noteId: string) => { const note = stored.find(candidate => candidate.id === noteId); return note === undefined ? undefined : { key, note }; },
      deleteWithUndo: async (key: string, noteId: string) => { keys.push(key); const index = stored.findIndex(candidate => candidate.id === noteId); return index < 0 ? undefined : { note: stored.splice(index, 1)[0], undoToken: 'scratch-delete-token' }; }
    };
    const discovery = { worktreesNow: () => [worktree],
      // resolve the live scratch agent
      target: async (id: string) => id === agent.id ? { agent, socket: { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 } } : undefined,
      dashboard: async () => ({ generation: 1, places: [], agents: [agent], projects: [] })
    };
    const notesApp = await buildApp({ ...config }, { auth: new AuthService(hash, Buffer.alloc(32, 26).toString('base64url')), discovery: discovery as never, notes: notes as never });
    try {
      const boot = await notesApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await notesApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const base = `/api/agents/${agent.id}/notes`;

      const listed = await notesApp.inject({ method: 'GET', url: base, headers: { host: headers.host, cookie: headers.cookie } });
      const created = await notesApp.inject({ method: 'POST', url: base, headers, payload: { title: 'Scratch checklist' } });
      const updated = await notesApp.inject({ method: 'PUT', url: `${base}/note-identifier-002`, headers, payload: { text: 'Keep this in scratch' } });
      const renamed = await notesApp.inject({ method: 'PATCH', url: `${base}/note-identifier-002`, headers, payload: { title: 'Scratch plan' } });
      const deleted = await notesApp.inject({ method: 'DELETE', url: `${base}/note-identifier-001`, headers });
      const missing = await notesApp.inject({ method: 'GET', url: '/api/agents/missing/notes', headers: { host: headers.host, cookie: headers.cookie } });

      expect(listed.json()).toEqual({ notes: [{ id: 'note-identifier-001', text: 'Scratch note' }] });
      expect(created.statusCode).toBe(201);
      expect(updated.json()).toEqual({ id: 'note-identifier-002', text: 'Keep this in scratch', title: 'Scratch checklist' });
      expect(renamed.json()).toEqual({ id: 'note-identifier-002', text: 'Keep this in scratch', title: 'Scratch plan' });
      expect(deleted.json()).toEqual({ id: 'note-identifier-001', text: 'Scratch note', undoToken: 'scratch-delete-token' });
      expect(missing.statusCode).toBe(404);
      expect(new Set(keys).size).toBe(1);
      expect(keys[0]).toMatch(/^scratch_[A-Za-z0-9_-]{40}$/u);
    } finally { await notesApp.close(); }
  }, 15_000);

  it('creates a note with initial text in one request (the composer Ctrl+S save), atomically via createWithText', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'potato', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const calls: string[] = [];
    const notes = {
      // a blank create must never be reached when the request carries text
      create: async () => { calls.push('create'); return { id: 'note-identifier-blank', text: '' }; },
      createWithText: async (key: string, title: string, text: string) => { calls.push(`createWithText:${key}:${title}`); return { id: 'note-identifier-777', title, text }; }
    };
    const discovery = { worktreesNow: () => [worktree], dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [] }) };
    const notesApp = await buildApp({ ...config }, { auth: new AuthService(hash, Buffer.alloc(32, 11).toString('base64url')), discovery: discovery as never, notes: notes as never });
    try {
      const boot = await notesApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await notesApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };

      const created = await notesApp.inject({ method: 'POST', url: '/api/worktrees/cora/notes', headers, payload: { title: 'Draft this idea', text: 'Draft this idea into a note.' } });
      // an initial text without a title is refused before touching the store
      const untitled = await notesApp.inject({ method: 'POST', url: '/api/worktrees/cora/notes', headers, payload: { text: 'No title here' } });

      expect(created.statusCode).toBe(201);
      expect(created.json()).toEqual({ id: 'note-identifier-777', title: 'Draft this idea', text: 'Draft this idea into a note.' });
      expect(untitled.statusCode).toBe(400);
      // the text path routes through the atomic createWithText, never the blank create
      expect(calls).toEqual(['createWithText:potato:Draft this idea']);
    } finally { await notesApp.close(); }
  }, 15_000);

  // expose summaries on note responses while dedicated endpoints retain full bytes
  it('creates and manages note attachments across worktree and agent scopes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-note-attachment-api-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'potato', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: worktree.path, title: 'Ready' });
    const discovery = {
      worktreesNow: () => [worktree],
      target: async (id: string) => id === agent.id ? { agent, socket: { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 } } : undefined,
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [agent], projects: [] })
    };
    const notesApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 41).toString('base64url')),
      discovery: discovery as never,
      notes: new WorktreeNoteService(join(directory, 'notes.json'))
    });
    const longName = `${'設計'.repeat(70)}.txt`;
    const attachments = [
      { name: 'dot.txt', data: Buffer.from('dots').toString('base64') },
      { name: longName, data: Buffer.from('long').toString('base64') }
    ];
    try {
      const boot = await notesApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await notesApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const readHeaders = { host: headers.host, cookie: headers.cookie };

      const created = await notesApp.inject({ method: 'POST', url: '/api/worktrees/cora/notes', headers, payload: { title: 'Files only', text: '', attachments } });
      const noteId = created.json().id as string;
      const full = await notesApp.inject({ method: 'GET', url: `/api/agents/${agent.id}/notes/${noteId}/attachments`, headers: readHeaders });
      const autosaved = await notesApp.inject({ method: 'PUT', url: `/api/agents/${agent.id}/notes/${noteId}`, headers, payload: { text: 'Review the files' } });
      const noCsrf = await notesApp.inject({ method: 'POST', url: `/api/agents/${agent.id}/notes/${noteId}/attachments`, headers: readHeaders, payload: { attachments: [{ name: 'x.txt', data: 'eA==' }] } });
      const malformed = await notesApp.inject({ method: 'POST', url: `/api/agents/${agent.id}/notes/${noteId}/attachments`, headers, payload: { attachments: [{ name: 'bad.txt', data: 'not base64' }] } });
      const dotName = await notesApp.inject({ method: 'POST', url: `/api/agents/${agent.id}/notes/${noteId}/attachments`, headers, payload: { attachments: [{ name: '..', data: 'eA==' }] } });
      const appended = await notesApp.inject({ method: 'POST', url: `/api/agents/${agent.id}/notes/${noteId}/attachments`, headers, payload: { attachments: [{ name: ' extra.txt ', data: 'eA==' }] } });
      const removedDots = await notesApp.inject({ method: 'DELETE', url: `/api/worktrees/cora/notes/${noteId}/attachments?name=${encodeURIComponent('dot.txt')}`, headers });
      const removedLong = await notesApp.inject({ method: 'DELETE', url: `/api/agents/${agent.id}/notes/${noteId}/attachments?name=${encodeURIComponent(longName)}`, headers });
      const renamed = await notesApp.inject({ method: 'PATCH', url: `/api/worktrees/cora/notes/${noteId}`, headers, payload: { title: 'Renamed files' } });
      const deleted = await notesApp.inject({ method: 'DELETE', url: `/api/worktrees/cora/notes/${noteId}`, headers });

      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({ text: '', attachments: [{ name: 'dot.txt', size: 4 }, { name: longName, size: 4 }] });
      expect(JSON.stringify(created.json())).not.toContain(attachments[0]!.data);
      expect(full.json()).toEqual({ attachments });
      expect(autosaved.json()).toMatchObject({ text: 'Review the files', attachments: [{ name: 'dot.txt', size: 4 }, { name: longName, size: 4 }] });
      expect(noCsrf.statusCode).toBe(403);
      expect(malformed.statusCode).toBe(400);
      expect(dotName.statusCode).toBe(400);
      expect(appended.json()).toMatchObject({ attachments: [{ name: 'dot.txt', size: 4 }, { name: longName, size: 4 }, { name: 'extra.txt', size: 1 }] });
      expect(removedDots.json().attachments).toEqual([{ name: longName, size: 4 }, { name: 'extra.txt', size: 1 }]);
      expect(removedLong.json().attachments).toEqual([{ name: 'extra.txt', size: 1 }]);
      expect(renamed.json()).toMatchObject({ title: 'Renamed files', attachments: [{ name: 'extra.txt', size: 1 }] });
      expect(deleted.json()).toMatchObject({ title: 'Renamed files', attachments: [{ name: 'extra.txt', size: 1 }] });
      expect(JSON.stringify(deleted.json())).not.toContain('eA==');
    } finally {
      await notesApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  // persist attachment bytes under a scratch agent's hashed note scope
  it('manages attachments for scratch-agent notes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-scratch-note-attachments-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const agent = stated({ id: 'scratch-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/home/ubuntu/scratch', title: 'Scratch' });
    const discovery = {
      worktreesNow: () => [],
      target: async (id: string) => id === agent.id ? { agent, socket: { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 } } : undefined,
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [agent], projects: [] })
    };
    const notesApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 42).toString('base64url')),
      discovery: discovery as never,
      notes: new WorktreeNoteService(join(directory, 'notes.json'))
    });
    try {
      const boot = await notesApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await notesApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const base = `/api/agents/${agent.id}/notes`;
      const attachment = { name: 'scratch.txt', data: Buffer.from('scratch').toString('base64') };

      const created = await notesApp.inject({ method: 'POST', url: base, headers, payload: { title: 'Scratch files', attachments: [attachment] } });
      const noteId = created.json().id as string;
      const full = await notesApp.inject({ method: 'GET', url: `${base}/${noteId}/attachments`, headers: { host: headers.host, cookie: headers.cookie } });
      const removed = await notesApp.inject({ method: 'DELETE', url: `${base}/${noteId}/attachments?name=scratch.txt`, headers });

      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({ text: '', attachments: [{ name: 'scratch.txt', size: 7 }] });
      expect(full.json()).toEqual({ attachments: [attachment] });
      expect(removed.json()).not.toHaveProperty('attachments');
    } finally {
      await notesApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  // preview only bytes stored on the requested note scope
  it('previews note attachment text, raster images and binary fallbacks', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-note-attachment-preview-'));
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = { id: 'cora', projectId: 'potato', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true };
    const owen = { id: 'owen', projectId: 'other', label: 'Owen', path: '/worktrees/owen', identity: '/worktrees/owen', available: true };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: cora.path, title: 'Ready' });
    const otherAgent = stated({ id: 'agent-2', pane: { paneId: '%2', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/home/ubuntu/other', title: 'Ready' });
    const discovery = {
      worktreesNow: () => [cora, owen],
      target: async (id: string) => id === agent.id
        ? { agent, socket: { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 } }
        : id === otherAgent.id ? { agent: otherAgent, socket: { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 } } : undefined,
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [agent, otherAgent], projects: [] })
    };
    const notes = new WorktreeNoteService(join(directory, 'notes.json'));
    const longName = `${'設計'.repeat(70)}.txt`;
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const largeText = 'x'.repeat(256 * 1_024 + 17);
    const note = await notes.createWithText('potato', 'Previews', '', undefined, [
      { name: longName, data: Buffer.from('hello').toString('base64') },
      { name: 'image.png', data: png.toString('base64') },
      { name: 'binary.dat', data: Buffer.from([0xff, 0x00, 0x01]).toString('base64') },
      { name: 'large.txt', data: Buffer.from(largeText).toString('base64') }
    ]);
    const notesApp = await buildApp({ ...config }, {
      auth: new AuthService(hash, Buffer.alloc(32, 43).toString('base64url')),
      discovery: discovery as never,
      notes
    });
    try {
      const boot = await notesApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await notesApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const readHeaders = { host: headers.host, cookie: headers.cookie };
      const worktreeBase = `/api/worktrees/cora/notes/${note!.id}/attachments/preview`;
      const agentBase = `/api/agents/${agent.id}/notes/${note!.id}/attachments/preview`;

      const text = await notesApp.inject({ method: 'POST', url: worktreeBase, headers, payload: { path: longName } });
      const image = await notesApp.inject({ method: 'POST', url: agentBase, headers, payload: { path: 'image.png' } });
      const binary = await notesApp.inject({ method: 'POST', url: worktreeBase, headers, payload: { path: 'binary.dat' } });
      const truncated = await notesApp.inject({ method: 'POST', url: worktreeBase, headers, payload: { path: 'large.txt' } });
      const missing = await notesApp.inject({ method: 'POST', url: worktreeBase, headers, payload: { path: 'missing.txt' } });
      const invalid = await notesApp.inject({ method: 'POST', url: worktreeBase, headers, payload: { path: '..' } });
      const unauthorized = await notesApp.inject({ method: 'POST', url: worktreeBase, headers: { host: headers.host }, payload: { path: longName } });
      const noCsrf = await notesApp.inject({ method: 'POST', url: worktreeBase, headers: readHeaders, payload: { path: longName } });
      const wrongWorktree = await notesApp.inject({ method: 'POST', url: `/api/worktrees/owen/notes/${note!.id}/attachments/preview`, headers, payload: { path: longName } });
      const wrongAgent = await notesApp.inject({ method: 'POST', url: `/api/agents/${otherAgent.id}/notes/${note!.id}/attachments/preview`, headers, payload: { path: longName } });

      expect(text.json()).toEqual({ path: longName, size: 5, binary: false, truncated: false, content: 'hello' });
      expect(image.json()).toEqual({ path: 'image.png', size: png.length, binary: true, truncated: false, image: { mediaType: 'image/png', base64: png.toString('base64') } });
      expect(binary.json()).toEqual({ path: 'binary.dat', size: 3, binary: true, truncated: false });
      expect(truncated.json()).toMatchObject({ path: 'large.txt', size: largeText.length, binary: false, truncated: true, content: 'x'.repeat(256 * 1_024) });
      expect(missing.statusCode).toBe(404);
      expect(invalid.statusCode).toBe(400);
      expect(unauthorized.statusCode).toBe(403);
      expect(noCsrf.statusCode).toBe(403);
      expect(wrongWorktree.statusCode).toBe(404);
      expect(wrongAgent.statusCode).toBe(404);
    } finally {
      await notesApp.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('workspace files API', () => {
  it('lists response files and previews active or inactive workspace files', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', hostPath: '/home/ubuntu/cora', available: true, pinned: false };
    const agent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/home/ubuntu/cora', title: 'Ready' });
    const structuredAgent = { ...agent, id: 'structured-1', pane: undefined, transport: 'structured', panel: 'structured', placeId: worktree.id, kind: 'codex', attention: 'finished', structured: { lifecycle: 'live', revision: 1, switchable: false } } as never;
    const structuredAgents = new StructuredAgents({} as never, { file: '/nonexistent/rac-workspace-files-structured.json' });
    vi.spyOn(structuredAgents, 'agent').mockImplementation(async id => id === structuredAgent.id ? structuredAgent : undefined);
    vi.spyOn(structuredAgents, 'workspaceIdentity').mockImplementation(async id => id === structuredAgent.id ? { agent: structuredAgent, processGeneration: 3, holder: { pid: 2222, startTime: '555', pane: '%2', socket: '/tmp/holder.sock', host: true } } : undefined);
    const discovery = {
      worktreesNow: () => [worktree],
      place: async () => undefined,
      target: async (id: string) => id === agent.id ? { agent, socket: { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 } } : undefined,
      // bind temporary artifacts to the selected pane
      paneProcessId: (id: string) => id === agent.id ? 1234 : undefined
    };
    const workspaceFiles = {
      list: async (workspace: string, message: string) => workspace === '/worktrees/cora' && message === 'Changed `src/main.ts`.' ? [{ path: 'src/main.ts', size: 12 }] : [],
      preview: async (workspace: string, path: string) => workspace === '/worktrees/cora' && path === 'src/main.ts' ? { path, size: 12, binary: false, truncated: false, content: 'const ok=1;\n' } : undefined,
      // return only one synthetic host temporary image
      previewTemporaryImage: async (path: string, panePid?: number) => path === '/tmp/screenshot.png' && (panePid === 1234 || panePid === 2222) ? { path, size: 8, binary: true, truncated: false, image: { mediaType: 'image/png', base64: 'iVBORw0KGgo=' } } : undefined
    };
    const filesApp = await buildApp({ ...config }, { auth: new AuthService(hash, Buffer.alloc(32, 15).toString('base64url')), discovery: discovery as never, workspaceFiles: workspaceFiles as never, structuredAgents });
    try {
      const boot = await filesApp.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
      const login = await filesApp.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
      const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
      const listed = await filesApp.inject({ method: 'POST', url: '/api/agents/agent-1/message-files', headers, payload: { message: 'Changed `src/main.ts`.' } });
      const previewed = await filesApp.inject({ method: 'POST', url: '/api/agents/agent-1/file-preview', headers, payload: { path: 'src/main.ts' } });
      const temporaryImage = await filesApp.inject({ method: 'POST', url: '/api/agents/agent-1/file-preview', headers, payload: { path: '/tmp/screenshot.png' } });
      const structuredListed = await filesApp.inject({ method: 'POST', url: '/api/agents/structured-1/message-files', headers, payload: { message: 'Changed `src/main.ts`.' } });
      const structuredPreviewed = await filesApp.inject({ method: 'POST', url: '/api/agents/structured-1/file-preview', headers, payload: { path: 'src/main.ts' } });
      const structuredTemporaryImage = await filesApp.inject({ method: 'POST', url: '/api/agents/structured-1/file-preview', headers, payload: { path: '/tmp/screenshot.png' } });
      const worktreePreviewed = await filesApp.inject({ method: 'POST', url: '/api/worktrees/cora/file-preview', headers, payload: { path: 'src/main.ts' } });
      const invalid = await filesApp.inject({ method: 'POST', url: '/api/agents/agent-1/file-preview', headers, payload: { path: '' } });
      const missingWorktree = await filesApp.inject({ method: 'POST', url: '/api/worktrees/missing/file-preview', headers, payload: { path: 'src/main.ts' } });

      expect(listed.json()).toEqual({ files: [{ path: 'src/main.ts', size: 12 }] });
      expect(previewed.json()).toEqual({ path: 'src/main.ts', size: 12, binary: false, truncated: false, content: 'const ok=1;\n' });
      expect(temporaryImage.json()).toEqual({ path: '/tmp/screenshot.png', size: 8, binary: true, truncated: false, image: { mediaType: 'image/png', base64: 'iVBORw0KGgo=' } });
      expect(structuredListed.json()).toEqual(listed.json());
      expect(structuredPreviewed.json()).toEqual(previewed.json());
      expect(structuredTemporaryImage.json()).toEqual(temporaryImage.json());
      expect(worktreePreviewed.json()).toEqual(previewed.json());
      expect(invalid.statusCode).toBe(400);
      expect(missingWorktree.statusCode).toBe(404);
    } finally { await filesApp.close(); }
  }, 15_000);
});

describe('comparison API', () => {
  const worktree = { id: 'cora', projectId: 'cora', label: 'Cora', path: '/worktrees/cora', identity: '/worktrees/cora', available: true, pinned: false, main: true, detached: false, locked: false, branch: 'feature' };
  const discovery = { worktreesNow: () => [worktree], place: async () => undefined };
  // a comparison service faked to the route seam: Working resolves with a capped file, All PR has no base
  const comparison = {
    patch: async (_worktree: unknown, kind: 'working' | 'pr' | { commit: string }) => typeof kind === 'object'
      ? { ok: true, kind: 'commit', patch: { base: `${kind.commit.slice(0, 7)}^`, gitBase: 'parent', truncated: false, fingerprint: 'fp-commit', files: [] } }
      : kind === 'working'
      ? { ok: true, kind, patch: { base: 'HEAD', gitBase: 'abc123', truncated: false, fingerprint: 'fp-passed-through', files: [
          { change: { code: ' M', path: 'src/a.ts' }, kind: 'tracked', patch: '@@ -1 +1 @@\n', capped: false },
          { change: { code: ' M', path: 'big.bin' }, kind: 'tracked', patch: '', capped: true }
        ] } }
      : { ok: false, reason: 'no_base' },
    file: async (_worktree: unknown, _kind: unknown, path: string) => path === 'src/a.ts'
      ? { ok: true, path, base: { path, size: 3, binary: false, truncated: false, content: 'old' }, working: { path, size: 3, binary: false, truncated: false, content: 'new' } }
      : path === 'added.ts'
        ? { ok: true, path, working: { path, size: 4, binary: false, truncated: false, content: 'new\n' } }
        : path === 'unresolved.ts'
          ? { ok: false, reason: 'no_base' }
          : { ok: false, reason: 'not_in_comparison' },
    commits: async () => ({ base: 'origin/main', truncated: false, commits: [{ sha: 'a'.repeat(40), subject: 'Add', body: '', author: 'A', authoredAt: '2026-10-06T12:00:00-07:00', merge: false, pushed: true, changes: [{ code: 'A ', path: 'a.ts' }] }] })
  };

  async function comparisonApp() {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const app = await buildApp({ ...config }, { auth: new AuthService(hash, Buffer.alloc(32, 17).toString('base64url')), discovery: discovery as never, comparison: comparison as never });
    const boot = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
    const headers = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
    return { app, headers };
  }

  it('serves a Comparison patch with its fingerprint and per-file cap markers', async () => {
    const { app, headers } = await comparisonApp();
    try {
      const patched = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison', headers, payload: { kind: 'working' } });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toEqual({ kind: 'working', base: 'HEAD', gitBase: 'abc123', truncated: false, fingerprint: 'fp-passed-through', files: [
        { change: { code: ' M', path: 'src/a.ts' }, kind: 'tracked', patch: '@@ -1 +1 @@\n', capped: false },
        { change: { code: ' M', path: 'big.bin' }, kind: 'tracked', patch: '', capped: true }
      ] });
    } finally { await app.close(); }
  }, 15_000);

  it('validates the kind, requires the worktree, and surfaces an unresolvable base', async () => {
    const { app, headers } = await comparisonApp();
    try {
      const invalidKind = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison', headers, payload: { kind: 'staged' } });
      const unnamedCommit = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison', headers, payload: { kind: 'commit' } });
      const commit = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison', headers, payload: { kind: 'commit', commit: 'b'.repeat(40) } });
      const missingWorktree = await app.inject({ method: 'POST', url: '/api/worktrees/missing/comparison', headers, payload: { kind: 'working' } });
      const noBase = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison', headers, payload: { kind: 'pr' } });
      const unauthenticated = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison', headers: { host: 'agents.example.com', origin: 'https://agents.example.com' }, payload: { kind: 'working' } });
      expect(invalidKind.statusCode).toBe(400);
      expect(unnamedCommit.statusCode).toBe(400);
      expect(commit.json()).toMatchObject({ kind: 'commit', base: 'bbbbbbb^', fingerprint: 'fp-commit' });
      expect(missingWorktree.statusCode).toBe(404);
      expect(noBase.statusCode).toBe(404);
      expect(unauthenticated.statusCode).toBe(401);
    } finally { await app.close(); }
  }, 15_000);

  it('serves the commit log of a worktree and requires the worktree', async () => {
    const { app, headers } = await comparisonApp();
    try {
      const log = await app.inject({ method: 'GET', url: '/api/worktrees/cora/commits', headers });
      const missingWorktree = await app.inject({ method: 'GET', url: '/api/worktrees/missing/commits', headers });
      const unauthenticated = await app.inject({ method: 'GET', url: '/api/worktrees/cora/commits', headers: { host: 'agents.example.com', origin: 'https://agents.example.com' } });
      expect(log.statusCode).toBe(200);
      expect(log.json()).toMatchObject({ base: 'origin/main', truncated: false, commits: [{ subject: 'Add', pushed: true, changes: [{ code: 'A ', path: 'a.ts' }] }] });
      expect(missingWorktree.statusCode).toBe(404);
      expect(unauthenticated.statusCode).toBe(401);
    } finally { await app.close(); }
  }, 15_000);

  it('serves a changed file at the base and working tree, nulling an absent side', async () => {
    const { app, headers } = await comparisonApp();
    try {
      const modified = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison/file', headers, payload: { kind: 'working', path: 'src/a.ts' } });
      const added = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison/file', headers, payload: { kind: 'pr', path: 'added.ts' } });
      const outside = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison/file', headers, payload: { kind: 'working', path: 'src/other.ts' } });
      const unresolved = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison/file', headers, payload: { kind: 'pr', path: 'unresolved.ts' } });
      const invalidPath = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison/file', headers, payload: { kind: 'working', path: '' } });
      const invalidKind = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison/file', headers, payload: { kind: 'staged', path: 'src/a.ts' } });
      const unauthenticated = await app.inject({ method: 'POST', url: '/api/worktrees/cora/comparison/file', headers: { host: 'agents.example.com', origin: 'https://agents.example.com' }, payload: { kind: 'working', path: 'src/a.ts' } });
      expect(modified.json()).toEqual({ path: 'src/a.ts', base: { path: 'src/a.ts', size: 3, binary: false, truncated: false, content: 'old' }, working: { path: 'src/a.ts', size: 3, binary: false, truncated: false, content: 'new' } });
      expect(added.json()).toEqual({ path: 'added.ts', base: null, working: { path: 'added.ts', size: 4, binary: false, truncated: false, content: 'new\n' } });
      // a path outside the Comparison and an unresolvable Comparison are both 404, but with distinct reasons
      expect(outside.statusCode).toBe(404);
      expect(outside.json()).toEqual({ error: 'file unavailable' });
      expect(unresolved.statusCode).toBe(404);
      expect(unresolved.json()).toEqual({ error: 'comparison unavailable' });
      expect(invalidPath.statusCode).toBe(400);
      expect(invalidKind.statusCode).toBe(400);
      expect(unauthenticated.statusCode).toBe(401);
    } finally { await app.close(); }
  }, 15_000);
});
