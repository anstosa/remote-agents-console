import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { ControlService } from '../src/auth/control.js';
import { DeviceService } from '../src/auth/devices.js';
import type { Agent } from '../src/domain/models.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { StructuredAgents } from '../src/transports/structured-agents.js';
import { authenticatedHeaders, testAuthService, testHost, testOrigin } from './helpers/auth.js';
import { testConfig } from './helpers/config.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';

// exercise the actual restart and control routes with an isolated agent fixture
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'rac-held-recovery-api-'));
  vi.stubEnv('RAC_PROMPT_OPERATIONS_FILE', join(directory, 'operations.json'));
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  // release only the isolated app and temporary stores after each scenario
  onTestFinished(async () => {
    await app?.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  const agents = new StructuredAgents({} as never, { file: join(directory, 'agents.json') });
  const recoveryProcessKey = 'a'.repeat(43);
  const state = { lifecycle: 'failed', role: 'conductor', revision: 0, switchable: false } as const;
  const conductor: Agent = {
    id: 'conductor', kind: 'codex', title: '', attention: 'finished', home: directory,
    transport: 'structured', panel: 'transcript', structured: state, recoveryProcessKey
  };
  const selected = vi.spyOn(agents, 'agent').mockResolvedValue(conductor);
  const restart = vi.spyOn(agents, 'restart').mockResolvedValue(true);
  const control = new ControlService();
  const server = app = await buildApp(testConfig(), {
    auth: await testAuthService(), control, analytics: false,
    devices: new DeviceService(join(directory, 'devices.json')),
    queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
    nativeCodexRuntime: nativeReadinessFixture(), structuredAgents: agents
  });
  const headers = await authenticatedHeaders(server);
  const spectator = await authenticatedHeaders(server);
  const recovery = { recoverHeldConductor: true, recoveryProcessKey };
  // send every variant through the real auth and route handler
  const request = async (payload: object, requestHeaders: Record<string, string> = headers) => await server.inject({
    method: 'POST', url: '/api/agents/conductor/restart', headers: requestHeaders, payload
  });
  return { server, control, headers, spectator, recovery, request, selected, restart, conductor, state };
}

// keep ordinary restart distinct from the explicit recovery authority
it('admits held recovery only for an explicit, current selection from the controlling browser', async () => {
  const { headers, spectator, recovery, request, selected, restart, conductor, state } = await fixture();
  expect((await request(recovery, { host: testHost, origin: testOrigin })).statusCode).toBe(401);
  expect((await request(recovery, { ...headers, 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
  expect((await request(recovery, spectator)).statusCode).toBe(423);
  // malformed requests cannot fall through to ordinary restart
  for (const payload of [
    { ...recovery, recoverHeldConductor: 'true' }, { recoverHeldConductor: true },
    { recoveryProcessKey: recovery.recoveryProcessKey }, { ...recovery, recoveryProcessKey: 'invalid' }, { ...recovery, model: 'extra' }
  ]) {
    expect((await request(payload)).statusCode).toBe(400);
  }
  expect((await request({ ...recovery, recoveryProcessKey: 'b'.repeat(43) })).statusCode).toBe(409);
  selected.mockResolvedValueOnce({ ...conductor, structured: { ...state, role: undefined } });
  expect((await request(recovery)).statusCode).toBe(409);
  selected.mockResolvedValueOnce({ ...conductor, structured: { ...state, lifecycle: 'live' } });
  expect((await request(recovery)).statusCode).toBe(409);
  expect(restart).not.toHaveBeenCalled();

  expect((await request(recovery)).statusCode).toBe(204);
  expect(restart).toHaveBeenNthCalledWith(1, 'conductor', { ...recovery, heldRecoveryCurrent: expect.any(Function) });
  expect((await request({})).statusCode).toBe(204);
  expect(restart).toHaveBeenNthCalledWith(2, 'conductor');
});

// reacquiring control requires a fresh request even from the same browser session
it('refuses a pre-takeover recovery request after the holder lookup resumes', async () => {
  const { server, headers, spectator, request, recovery, selected, restart, conductor } = await fixture();
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  // pause only the original recovery request at holder lookup
  selected.mockImplementationOnce(async () => {
    entered.resolve();
    await proceed.promise;
    return conductor;
  });
  const pending = request(recovery);
  try {
    await Promise.race([entered.promise, pending.then(response => { throw new Error(`Holder lookup was skipped: ${response.statusCode}`); })]);
    expect((await server.inject({ method: 'POST', url: '/api/auth/take-control', headers: spectator, payload: { deviceName: 'Other browser' } })).statusCode).toBe(200);
    expect((await server.inject({ method: 'POST', url: '/api/auth/take-control', headers, payload: { deviceName: 'Original browser' } })).statusCode).toBe(200);
  } finally { proceed.resolve(); }
  expect((await pending).statusCode).toBe(423);
  expect(restart).not.toHaveBeenCalled();
  expect((await request(recovery)).statusCode).toBe(204);
  expect(restart).toHaveBeenCalledOnce();
});

// logout revokes a pending stop even when the control store cannot clear the reservation
it('invalidates the recovery callback on logout during restart preflight', async () => {
  const { server, control, headers, request, recovery, restart } = await fixture();
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const dispatch = vi.fn(() => true);
  // observe authority at preflight entry and at the deferred effect boundary
  restart.mockImplementationOnce(async (_id, options) => {
    // require an initially valid browser reservation
    if (options?.heldRecoveryCurrent?.() !== true) return false;
    entered.resolve();
    await proceed.promise;
    return options.heldRecoveryCurrent() && dispatch();
  });
  const pending = request(recovery);
  try {
    await Promise.race([entered.promise, pending.then(response => { throw new Error(`Recovery preflight was skipped: ${response.statusCode}`); })]);
    vi.spyOn(control, 'release').mockRejectedValueOnce(new Error('Fixture control store unavailable'));
    expect((await server.inject({ method: 'POST', url: '/api/auth/logout', headers })).statusCode).toBe(500);
  } finally { proceed.resolve(); }
  expect((await pending).statusCode).toBe(409);
  expect(dispatch).not.toHaveBeenCalled();
});
