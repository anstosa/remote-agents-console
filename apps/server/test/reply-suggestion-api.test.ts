import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { ControlService } from '../src/auth/control.js';
import { LaunchService } from '../src/launch/service.js';
import { dashboardFingerprint, DashboardUpdates, type DashboardPayload } from '../src/dashboard/updates.js';
import { ReplySuggestionService } from '../src/reply-suggestions/service.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { testConfig } from './helpers/config.js';

const opened: Array<Awaited<ReturnType<typeof buildApp>>> = [];
const directories: string[] = [];

// keep test queues and application shutdown independent of operator state
afterEach(async () => {
  vi.useRealTimers();
  // shut down services before removing their temporary storage
  for (const app of opened.splice(0)) await app.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  // remove only directories created by this fixture
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

// provide a current own-login source without calling a real provider
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'rac-reply-api-'));
  directories.push(directory);
  vi.stubEnv('RAC_QUEUED_PROMPTS_FILE', join(directory, 'queue.json'));
  vi.stubEnv('RAC_DEVICE_NAMES_FILE', join(directory, 'device-names.json'));
  const auth = await testAuthService();
  const control = new ControlService();
  const dashboardUpdates = new DashboardUpdates(dashboardFingerprint);
  const source = {
    kind: 'pi' as const, transport: 'structured' as const, runtimeGeneration: 'fixture-runtime', agentId: 'pi-1', identity: 'source-1', sourceGeneration: 1, processGeneration: 1, conversationId: 'conversation-1',
    model: { model: 'openai/test-model', effort: 'high' },
    nativeModel: { provider: 'openai', id: 'test-model', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' },
    messages: [{ id: 'assistant-1', role: 'assistant' as const, text: 'Should I run the local test?' }]
  };
  const suggestions = [{ label: 'Run local test', text: 'Run the local test without publishing.' }];
  let generate = async () => suggestions;
  const generated = vi.fn(async () => await generate());
  let readSource = async () => source;
  const service = new ReplySuggestionService({ source: async () => await readSource(), routeFingerprint: async () => 'active-login', generate: generated });
  const discovery = {
    projectsNow: () => [], worktreesNow: () => [],
    dashboard: vi.fn(async () => ({ agents: [{ id: 'pi-1', kind: 'pi', transport: 'structured', attention: 'finished' }], projects: [], places: [] }))
  };
  const app = await buildApp(testConfig({ replySuggestions: true }), { auth, control, dashboardUpdates, discovery: discovery as never, replySuggestions: service });
  opened.push(app);
  const headers = await authenticatedHeaders(app);
  const sourceKey = (await service.observe('pi-1'))!;
  return { app, auth, control, dashboardUpdates, discovery, service, headers, sourceKey, generated, suggestions, source, setSourceRead: (next: typeof readSource) => { readSource = next; }, setGenerate: (next: typeof generate) => { generate = next; } };
}

// capture a completed server result in the dashboard snapshot
async function preparedDashboard({ service, sourceKey, suggestions }: Awaited<ReturnType<typeof fixture>>): Promise<DashboardPayload> {
  expect(await service.prepare('pi-1')).toBe(sourceKey);
  await vi.waitFor(() => expect(service.completed('pi-1', sourceKey)).toEqual({ sourceKey, suggestions }));
  return dashboardSnapshot(sourceKey, suggestions);
}

// represent either pending or completed drafts from the same response
function dashboardSnapshot(sourceKey: string, suggestions?: Array<{ label: string; text: string }>): DashboardPayload {
  return {
    generation: 1,
    adapters: {},
    agents: [{ id: 'pi-1', kind: 'pi', transport: 'structured', panel: 'transcript', attention: 'finished', title: 'Ready', home: '/tmp', unread: false, queuedPromptCount: 0, messageReplySuggestionKey: sourceKey, ...(suggestions === undefined ? {} : { messageReplySuggestions: { sourceKey, suggestions } }) }],
    places: [],
    projects: [],
    cleanupPending: 0,
    reviewTour: { agent: 'codex', available: false, reason: 'generator_unavailable', efforts: [] },
    codeReview: { defaultPreset: '', presets: [] },
    reviews: [],
    screensaver: { enabled: false, idleMinutes: 0 }
  };
}

describe('prepared suggestions dashboard access', () => {
  // a slow dashboard read cannot renew its reservation after losing control
  it.each(['takeover', 'logout'] as const)('refuses a held dashboard response after %s', async action => {
    const console = await fixture();
    const { app, control, dashboardUpdates, headers } = console;
    const dashboard = await preparedDashboard(console);
    const displaced = control.ownerSessionId();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<DashboardPayload>();
    // pause after the route has admitted the reader
    dashboardUpdates.setLoader(() => { started.resolve(); return release.promise; });
    const pending = app.inject({ method: 'GET', url: '/api/dashboard', headers });
    void pending.then(() => undefined);
    await started.promise;
    const connect = vi.spyOn(control, 'connect');
    try {
      // use the real browser logout or a replacement controller
      if (action === 'logout') {
        expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers })).statusCode).toBe(204);
      } else await control.take('00000000-0000-4000-8000-000000000000');
    } finally {
      release.resolve(dashboard);
    }
    const response = await pending;
    expect(response.statusCode).toBe(423);
    expect(response.json()).not.toHaveProperty('agents');
    expect(connect).not.toHaveBeenCalledWith(displaced);
  });

  // a resumed turn can invalidate a snapshot during unrelated dashboard work
  it('omits prepared drafts invalidated during dashboard refresh', async () => {
    const console = await fixture();
    const { app, dashboardUpdates, headers, service } = console;
    const dashboard = await preparedDashboard(console);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<DashboardPayload>();
    // retain the captured row while later enrichment is pending
    dashboardUpdates.setLoader(() => { started.resolve(); return release.promise; });
    const pending = app.inject({ method: 'GET', url: '/api/dashboard', headers });
    void pending.then(() => undefined);
    await started.promise;
    service.invalidate('pi-1');
    release.resolve(dashboard);
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.json().agents[0]).toMatchObject({ id: 'pi-1' });
    expect(response.json().agents[0]).not.toHaveProperty('messageReplySuggestionKey');
    expect(response.json().agents[0]).not.toHaveProperty('messageReplySuggestions');
  });

  // the first frame must be fresh even when its dashboard fingerprint is unchanged
  it('waits for a fresh initial publication and stops delivering drafts after logout', async () => {
    const console = await fixture();
    const { app, dashboardUpdates, headers } = console;
    const cached = await preparedDashboard(console);
    dashboardUpdates.setLoader(async () => cached);
    await dashboardUpdates.refresh('boot');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<DashboardPayload>();
    // keep the reconnect refresh open while checking for cached replay
    dashboardUpdates.setLoader(() => { started.resolve(); return release.promise; });
    const ticket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
    expect(ticket.statusCode).toBe(200);
    const frames: unknown[] = [];
    const socket = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${ticket.json().ticket}` } }, {
      // capture frames sent during connection setup
      onInit: client => { client.on('message', data => { frames.push(JSON.parse(data.toString())); }); }
    });
    const fresh = { ...cached, generation: 2 };
    try {
      await started.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(frames).toEqual([]);
      release.resolve(fresh);
      await vi.waitFor(() => expect(frames).toEqual([{ v: 1, type: 'dashboard', dashboard: fresh }]));

      // a later dashboard change still pushes updates to the open socket
      const update = { ...fresh, notesRevision: 1 };
      dashboardUpdates.setLoader(async () => update);
      await dashboardUpdates.refresh('poll');
      await vi.waitFor(() => expect(frames.at(-1)).toEqual({ v: 1, type: 'dashboard', dashboard: update }));

      expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers })).statusCode).toBe(204);
      const closed = once(socket, 'close');
      dashboardUpdates.setLoader(async () => cached);
      await dashboardUpdates.refresh('poll');
      expect((await closed)[0]).toBe(1008);
      expect(frames).toHaveLength(2);
    } finally {
      release.resolve(fresh);
      socket.terminate();
    }
  });

  // a failed initial refresh closes the socket so the client can reconnect
  it('does not fall back to cached drafts when the initial socket refresh fails', async () => {
    const console = await fixture();
    const { app, dashboardUpdates, headers } = console;
    const cached = await preparedDashboard(console);
    dashboardUpdates.setLoader(async () => cached);
    await dashboardUpdates.refresh('boot');
    dashboardUpdates.setLoader(async () => { throw new Error('fixture refresh failed'); });
    const ticket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
    expect(ticket.statusCode).toBe(200);
    const received = vi.fn();
    const closed = Promise.withResolvers<number>();
    const socket = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${ticket.json().ticket}` } }, {
      // capture immediate publication or rejection during socket setup
      onInit: client => { client.on('message', received); client.once('close', closed.resolve); }
    });
    try {
      expect(await closed.promise).toBe(1011);
      expect(received).not.toHaveBeenCalled();
      dashboardUpdates.setLoader(async () => cached);
      const retryTicket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
      const retried = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${retryTicket.json().ticket}` } }, {
        // retry the same signed session after its failed observation
        onInit: client => { client.on('message', received); }
      });
      try {
        await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1));
        expect(JSON.parse(received.mock.calls[0]![0].toString()).dashboard).toEqual(cached);
      } finally {
        retried.terminate();
      }
    } finally {
      socket.terminate();
    }
  });
});

describe('reply suggestion protected demand API', () => {
  // server-prepared drafts are shared by later authenticated clients
  it('serves the prepared result after switching clients without another inference', async () => {
    const { app, service, headers, sourceKey, generated, suggestions } = await fixture();
    expect(await service.prepare('pi-1')).toBe(sourceKey);
    await vi.waitFor(() => expect(generated).toHaveBeenCalledTimes(1));
    const first = await app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers, payload: { sourceKey } });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ sourceKey, suggestions });
    const nextClient = await authenticatedHeaders(app);
    const takeover = await app.inject({ method: 'POST', url: '/api/auth/take-control', headers: nextClient, payload: { deviceName: 'Second client' } });
    expect(takeover.statusCode).toBe(200);
    const second = await app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers: nextClient, payload: { sourceKey } });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ sourceKey, suggestions });
    expect(generated).toHaveBeenCalledTimes(1);
  });

  // disabled mode cannot observe sources or spend through an injected service
  it('hides the endpoint without source, route, validation or generation work when disabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-reply-api-disabled-'));
    directories.push(directory);
    vi.stubEnv('RAC_QUEUED_PROMPTS_FILE', join(directory, 'queue.json'));
    const auth = await testAuthService();
    const control = new ControlService();
    const source = vi.fn(async () => undefined);
    const routeFingerprint = vi.fn(async () => undefined);
    const validate = vi.fn(async () => false);
    const generate = vi.fn(async () => []);
    const service = new ReplySuggestionService({ source, routeFingerprint, validate, generate });
    const observe = vi.spyOn(service, 'observe');
    const request = vi.spyOn(service, 'request');
    const stop = vi.spyOn(service, 'stop');
    const useReplySuggestions = vi.fn();
    const dashboard = vi.fn(async () => ({ agents: [{ id: 'pi-1', kind: 'pi', transport: 'structured', attention: 'finished' }], projects: [], places: [] }));
    const discovery = { projectsNow: () => [], worktreesNow: () => [], dashboard, useReplySuggestions };
    const app = await buildApp(testConfig({ replySuggestions: false }), { auth, control, discovery: discovery as never, replySuggestions: service });
    opened.push(app);
    const headers = await authenticatedHeaders(app);

    const response = await app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers, payload: { sourceKey: 'disabled-source' } });

    expect(response.statusCode).toBe(404);
    const session = await app.inject({ method: 'GET', url: '/api/auth/session', headers });
    expect(session.json()).toMatchObject({ replySuggestions: false });
    expect(useReplySuggestions).not.toHaveBeenCalled();
    expect(dashboard).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
    expect(routeFingerprint).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    await app.close();
    opened.splice(opened.indexOf(app), 1);
    expect(stop).not.toHaveBeenCalled();
  });

  // publish the configured preference before a response source becomes available
  it('exposes enabled suggestions in the authenticated preferences without inference', async () => {
    const { app, headers, generated } = await fixture();
    const session = await app.inject({ method: 'GET', url: '/api/auth/session', headers });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({ replySuggestions: true });
    expect(generated).not.toHaveBeenCalled();
  });

  // auth errors must happen before any provider request
  it('enforces host origin csrf session and existing controller boundaries', async () => {
    const { app, headers, sourceKey, generated } = await fixture();
    // omitted headers remain absent instead of becoming invalid fixture values
    const post = (overrides: Record<string, string | undefined>) => app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers: Object.fromEntries(Object.entries({ ...headers, ...overrides }).filter(([, value]) => value !== undefined)), payload: { sourceKey } });
    expect((await post({ cookie: undefined })).statusCode).toBe(401);
    expect((await post({ host: 'attacker.example' })).statusCode).toBe(403);
    expect((await post({ origin: 'https://attacker.example' })).statusCode).toBe(403);
    expect((await post({ 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
    const other = await authenticatedHeaders(app);
    expect((await app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers: other, payload: { sourceKey } })).statusCode).toBe(423);
    expect(generated).not.toHaveBeenCalled();
  });

  // only server-resolved source locators may start inference
  it('validates payload and target then returns a key-fenced result without sending a prompt', async () => {
    const { app, headers, sourceKey, generated, suggestions } = await fixture();
    const post = (payload: unknown, id = 'pi-1') => app.inject({ method: 'POST', url: `/api/agents/${id}/reply-suggestions`, headers, payload });
    expect((await post({ sourceKey, model: 'other-model' })).statusCode).toBe(400);
    expect((await post({ sourceKey, prompt: 'run tools' })).statusCode).toBe(400);
    expect((await post({ sourceKey: 4 })).statusCode).toBe(400);
    expect((await post({ sourceKey: '' })).statusCode).toBe(400);
    expect((await post({ sourceKey }, 'missing')).statusCode).toBe(404);
    expect((await post({ sourceKey: 'stale-source' })).statusCode).toBe(409);
    expect(generated).not.toHaveBeenCalled();
    const response = await post({ sourceKey });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ sourceKey, suggestions });
    expect((await post({ sourceKey })).json()).toEqual({ sourceKey, suggestions });
    expect(generated).toHaveBeenCalledTimes(1);
  });

  // the timeout marker appears only on a genuine deadline and survives cached reads
  it('returns timedOut for an unresolved generation deadline', async () => {
    const { app, headers, sourceKey, generated, setGenerate, suggestions } = await fixture();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finish!: (value: typeof suggestions) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    // keep this provider pending past the service deadline
    setGenerate(async () => { began(); return await new Promise(resolve => { finish = resolve; }); });
    // send the same source key to exercise its terminal cache
    const post = () => app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers, payload: { sourceKey } });
    const pending = post();
    void pending.then(() => undefined);
    await started;
    const expected = { sourceKey, suggestions: [], timedOut: true };
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      const response = await pending;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(expected);
      expect((await post()).json()).toEqual(expected);
      expect(generated).toHaveBeenCalledTimes(1);
    } finally {
      finish(suggestions);
    }
  });

  // displaced reservations cannot publish or regain control after a slow provider
  it('discards output after takeover without renewing the old controller', async () => {
    const { app, headers, sourceKey, control, setGenerate } = await fixture();
    let finish!: (value: Array<{ label: string; text: string }>) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    setGenerate(async () => { began(); return await new Promise(resolve => { finish = resolve; }); });
    const response = app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers, payload: { sourceKey } });
    void response.then(() => undefined);
    await started;
    const displaced = control.ownerSessionId()!;
    await control.take('00000000-0000-4000-8000-000000000000');
    const connect = vi.spyOn(control, 'connect');
    finish([{ label: 'Run tests', text: 'Run the tests.' }]);
    expect((await response).statusCode).toBe(403);
    expect(connect).not.toHaveBeenCalledWith(displaced);
    expect(control.ownerSessionId()).toBe('00000000-0000-4000-8000-000000000000');
  });

  // the signed session check is independent of reservation continuity
  it('discards output when the session becomes invalid during generation', async () => {
    const { app, auth, headers, sourceKey, setGenerate } = await fixture();
    let finish!: (value: Array<{ label: string; text: string }>) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    setGenerate(async () => { began(); return await new Promise(resolve => { finish = resolve; }); });
    const response = app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers, payload: { sourceKey } });
    void response.then(() => undefined);
    await started;
    vi.spyOn(auth, 'get').mockReturnValue(undefined);
    finish([{ label: 'Run tests', text: 'Run the tests.' }]);
    expect((await response).statusCode).toBe(403);
  });

  // repeated demand is bounded per authenticated session even for cached replies
  it('rate limits the generation endpoint without repeating provider work', async () => {
    const { app, headers, sourceKey, generated } = await fixture();
    // each cached request still consumes one endpoint admission
    for (let index = 0; index < 30; index += 1) {
      expect((await app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers, payload: { sourceKey } })).statusCode).toBe(200);
    }
    expect((await app.inject({ method: 'POST', url: '/api/agents/pi-1/reply-suggestions', headers, payload: { sourceKey } })).statusCode).toBe(429);
    expect(generated).toHaveBeenCalledTimes(1);
  });
});

// exercise the production loader instead of projecting a prebuilt ready response
describe('prepared reply publication boundaries', () => {
  // readiness can change while unrelated launch enrichment is still awaiting
  it.each(['http', 'websocket'] as const)('promotes a result completed during %s enrichment', async transport => {
    const console = await fixture();
    const { app, service, sourceKey, suggestions, discovery, headers, setGenerate } = console;
    const provider = Promise.withResolvers<typeof suggestions>();
    setGenerate(async () => await provider.promise);
    await service.prepare('pi-1');
    const pending = dashboardSnapshot(sourceKey);
    discovery.dashboard.mockResolvedValue(pending);
    const enrichment = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    // retain the real loader until the provider finishes in the background
    vi.spyOn(LaunchService.prototype, 'launchResolutions').mockImplementation(async () => { began.resolve(); await enrichment.promise; return new Map(); });
    const frames: Array<{ dashboard: DashboardPayload }> = [];
    let socket: Awaited<ReturnType<typeof app.injectWS>> | undefined;
    let response: ReturnType<typeof app.inject> | undefined;
    try {
      // both delivery paths must promote the same captured pending key
      if (transport === 'http') {
        response = app.inject({ method: 'GET', url: '/api/dashboard', headers });
        void response.then(() => undefined);
      } else {
        const ticket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
        socket = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${ticket.json().ticket}` } }, {
          // capture the first qualifying frame before connection setup returns
          onInit: client => { client.on('message', data => { frames.push(JSON.parse(data.toString())); }); }
        });
      }
      await began.promise;
      provider.resolve(suggestions);
      await vi.waitFor(() => expect(service.completed('pi-1', sourceKey)?.suggestions).toEqual(suggestions));
      enrichment.resolve();
      let delivered: DashboardPayload;
      // keep assertions on the delivered contract rather than internal helper calls
      if (response !== undefined) {
        const result = await response;
        expect(result.statusCode).toBe(200);
        delivered = result.json();
      } else {
        await vi.waitFor(() => expect(frames).toHaveLength(1));
        delivered = frames[0]!.dashboard;
      }
      expect(delivered.agents[0]?.messageReplySuggestions).toEqual({ sourceKey, suggestions });
      expect(console.generated).toHaveBeenCalledTimes(1);
    } finally {
      provider.resolve(suggestions);
      enrichment.resolve();
      socket?.terminate();
    }
  });

  // filtering must participate in change detection even when discovery repeats a row
  it('publishes retirement while all unrelated dashboard fields remain unchanged', async () => {
    const console = await fixture();
    const { app, service, sourceKey, discovery, dashboardUpdates, headers } = console;
    const captured = await preparedDashboard(console);
    discovery.dashboard.mockResolvedValue(captured);
    const began = Promise.withResolvers<void>();
    const enrichment = Promise.withResolvers<void>();
    let hold = false;
    // the second observation captures the same row before its source is retired
    vi.spyOn(LaunchService.prototype, 'launchResolutions').mockImplementation(async () => {
      // only the retirement observation waits on the controlled boundary
      if (hold) { began.resolve(); await enrichment.promise; }
      return new Map();
    });
    const ticket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
    const frames: Array<{ dashboard: DashboardPayload }> = [];
    const socket = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${ticket.json().ticket}` } }, {
      // record actual server publications across the source transition
      onInit: client => { client.on('message', data => { frames.push(JSON.parse(data.toString())); }); }
    });
    try {
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      hold = true;
      const updated = dashboardUpdates.refresh('poll');
      await began.promise;
      service.invalidate('pi-1');
      enrichment.resolve();
      await updated;
      await vi.waitFor(() => expect(frames).toHaveLength(2));
      const before = frames[0]!.dashboard;
      const after = frames[1]!.dashboard;
      expect(after.agents[0]).not.toHaveProperty('messageReplySuggestionKey');
      expect(after.agents[0]).not.toHaveProperty('messageReplySuggestions');
      expect({ ...after, agents: before.agents }).toEqual(before);
      expect({ ...after.agents[0], messageReplySuggestionKey: sourceKey, messageReplySuggestions: captured.agents[0]!.messageReplySuggestions }).toEqual(before.agents[0]);
    } finally {
      enrichment.resolve();
      socket.terminate();
    }
  });
});

// logout intent retires admitted readers before durable ownership writes settle
describe('departed dashboard readers', () => {
  // a pending or failed release must not expose prepared text on either transport
  it.each(['pending', 'failed'] as const)('blocks both transports while durable release is %s', async outcome => {
    const console = await fixture();
    const { app, control, dashboardUpdates, headers } = console;
    const dashboard = await preparedDashboard(console);
    dashboardUpdates.setLoader(async () => dashboard);
    const ticket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
    const frames: unknown[] = [];
    const socket = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${ticket.json().ticket}` } }, {
      // retain the pre-logout frame and observe any accidental later publication
      onInit: client => { client.on('message', data => { frames.push(JSON.parse(data.toString())); }); }
    });
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const loaded = Promise.withResolvers<void>();
    const load = Promise.withResolvers<DashboardPayload>();
    // hold the durable release without altering the real signed-session service
    vi.spyOn(control, 'release').mockImplementation(async () => { began.resolve(); await release.promise; });
    try {
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      dashboardUpdates.setLoader(() => { loaded.resolve(); return load.promise; });
      const read = app.inject({ method: 'GET', url: '/api/dashboard', headers });
      void read.then(() => undefined);
      await loaded.promise;
      const logout = app.inject({ method: 'POST', url: '/api/auth/logout', headers });
      void logout.then(() => undefined);
      await began.promise;
      const closed = once(socket, 'close');
      load.resolve({ ...dashboard, notesRevision: 1 });
      expect((await read).statusCode).toBe(423);
      expect((await closed)[0]).toBe(1008);
      expect(frames).toHaveLength(1);
      expect(control.ownerSessionId()).toBeDefined();
      // failure keeps durable ownership intact while publication remains retired
      if (outcome === 'failed') release.reject(new Error('fixture durable release failed'));
      else release.resolve();
      expect((await logout).statusCode).toBe(outcome === 'failed' ? 500 : 204);
      expect((await app.inject({ method: 'GET', url: '/api/dashboard', headers })).statusCode).toBe(423);
    } finally {
      load.resolve(dashboard);
      release.resolve();
      socket.terminate();
    }
  });
});

// an existing global poll cannot supply a reconnect's initial observation
describe('dashboard admission freshness', () => {
  // a changed and an unchanged qualifying snapshot both need exactly one first frame
  it.each([false, true])('waits out a pre-admission build before first publication, changed=%s', async changed => {
    const console = await fixture();
    const { app, dashboardUpdates, headers } = console;
    const captured = await preparedDashboard(console);
    const older = Promise.withResolvers<DashboardPayload>();
    const newer = Promise.withResolvers<DashboardPayload>();
    let loads = 0;
    // expose older global work and the subsequent qualifying observation separately
    dashboardUpdates.setLoader(() => { loads += 1; return loads === 1 ? older.promise : newer.promise; });
    const oldPoll = dashboardUpdates.refresh('poll');
    const ticket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
    const frames: unknown[] = [];
    const socket = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${ticket.json().ticket}` } }, {
      // capture even immediate frames during socket admission
      onInit: client => { client.on('message', data => { frames.push(JSON.parse(data.toString())); }); }
    });
    const qualifying = { ...captured, ...(changed ? { notesRevision: 1 } : {}) };
    try {
      expect(loads).toBe(1);
      older.resolve(captured);
      await oldPoll;
      await vi.waitFor(() => expect(loads).toBe(2));
      expect(frames).toEqual([]);
      newer.resolve(qualifying);
      await vi.waitFor(() => expect(frames).toEqual([{ v: 1, type: 'dashboard', dashboard: qualifying }]));
    } finally {
      older.resolve(captured);
      newer.resolve(qualifying);
      socket.terminate();
    }
  });
});

// the initial frame must use the snapshot already chosen for change detection
it('delivers the published ready snapshot before queued revalidation begins', async () => {
  const console = await fixture();
  const { app, service, sourceKey, source, dashboardUpdates, headers, setSourceRead } = console;
  const captured = await preparedDashboard(console);
  dashboardUpdates.setLoader(async () => captured);
  const checked = Promise.withResolvers<void>();
  setSourceRead(async () => { await checked.promise; return source; });
  // schedule uncertainty immediately after the synchronous publication boundary
  const stop = dashboardUpdates.subscribe((_value, build) => {
    // the qualifying build must reach its new subscriber in this same turn
    if (build?.fresh === true) queueMicrotask(() => service.refresh());
  });
  const ticket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
  const frames: Array<{ dashboard: DashboardPayload }> = [];
  const socket = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${ticket.json().ticket}` } }, {
    // observe the actual first frame rather than a later unchanged refresh
    onInit: client => { client.on('message', data => { frames.push(JSON.parse(data.toString())); }); }
  });
  try {
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(service.current('pi-1', sourceKey)).toBe(false);
    expect(frames[0]!.dashboard.agents[0]?.messageReplySuggestions).toEqual(captured.agents[0]?.messageReplySuggestions);
    const revalidated = service.observe('pi-1');
    checked.resolve();
    expect(await revalidated).toBe(sourceKey);
    await dashboardUpdates.refresh('poll');
    expect(frames).toHaveLength(1);
    expect(service.completed('pi-1', sourceKey)).toEqual(captured.agents[0]?.messageReplySuggestions);
  } finally {
    checked.resolve();
    stop();
    socket.terminate();
  }
});

// unchanged reconnects initialize only the joining socket
it('keeps an established socket quiet during an unchanged reconnect', async () => {
  const console = await fixture();
  const { app, dashboardUpdates, headers } = console;
  const snapshot = await preparedDashboard(console);
  dashboardUpdates.setLoader(async () => snapshot);
  const firstFrames: Array<{ dashboard: DashboardPayload }> = [];
  const firstTicket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
  const first = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${firstTicket.json().ticket}` } }, {
    // observe the established browser independently of the joining browser
    onInit: client => { client.on('message', data => { firstFrames.push(JSON.parse(data.toString())); }); }
  });
  let second: Awaited<ReturnType<typeof app.injectWS>> | undefined;
  try {
    await vi.waitFor(() => expect(firstFrames).toHaveLength(1));
    const secondFrames: Array<{ dashboard: DashboardPayload }> = [];
    const secondTicket = await app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers });
    second = await app.injectWS('/ws/dashboard', { headers: { ...headers, 'sec-websocket-protocol': `rac, ${secondTicket.json().ticket}` } }, {
      // the new browser still receives exactly one qualifying first frame
      onInit: client => { client.on('message', data => { secondFrames.push(JSON.parse(data.toString())); }); }
    });
    await vi.waitFor(() => expect(secondFrames).toHaveLength(1));
    expect(firstFrames).toHaveLength(1);
    dashboardUpdates.setLoader(async () => ({ ...snapshot, notesRevision: 1 }));
    await dashboardUpdates.refresh('poll');
    await vi.waitFor(() => expect(firstFrames.at(-1)?.dashboard.notesRevision).toBe(1));
    await vi.waitFor(() => expect(secondFrames.at(-1)?.dashboard.notesRevision).toBe(1));
    expect(firstFrames).toHaveLength(2);
    expect(secondFrames).toHaveLength(2);
  } finally {
    first.terminate();
    second?.terminate();
  }
});
