import { expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildApp } from '../src/app.js';
import type { ValidatedConfig } from '../src/config/schema.js';
import { DeviceService } from '../src/auth/devices.js';
import { MaintenanceGate } from '../src/maintenance/gate.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { StructuredAgents } from '../src/transports/structured-agents.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';

const config: ValidatedConfig = {
  name: 'Maintenance test',
  remoteServers: [],
  listen: { host: '127.0.0.1', port: 8787 },
  publicOrigin: new URL('https://agents.example.com'),
  trustedProxyIps: new Set(['127.0.0.1']),
  pollIntervalMs: 500,
  adapters: {},
  projects: []
};

// exercise the real HTTP routing/auth boundary without contacting any actual holder
it('holds an admitted API operation through drain and preserves only explicit pending-question settlement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rac-maintenance-app-'));
  const gate = await MaintenanceGate.load(join(directory, 'gate.json'));
  const agents = new StructuredAgents({} as never, { file: join(directory, 'agents.json'), maintenance: gate });
  vi.spyOn(agents, 'has').mockResolvedValue(true);
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = vi.spyOn(agents, 'resume').mockImplementation(async () => { entered(); await pending; return true; });
  const answer = vi.spyOn(agents, 'answerNative').mockResolvedValue(true);
  const app = await buildApp(config, {
    maintenance: gate,
    auth: await testAuthService(),
    devices: new DeviceService(join(directory, 'devices.json')),
    nativeCodexRuntime: nativeReadinessFixture(),
    queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
    structuredAgents: agents
  });
  try {
    const headers = await authenticatedHeaders(app);
    const admitted = app.inject({ method: 'POST', url: '/api/agents/native/resume', headers }).then(response => response);
    await started;
    const controller = 'fixture-controller';
    const drain = await gate.beginDrain(controller);
    if (!drain.ok) throw new Error(drain.reason);
    expect((await app.inject({ method: 'POST', url: '/api/agents/native/resume', headers })).json()).toMatchObject({ error: 'maintenance_in_progress', reason: 'maintenance_draining' });
    expect(resume).toHaveBeenCalledTimes(1);
    expect((await gate.freezeQueue(drain.epoch, controller, () => [])).ok).toBe(false);
    release();
    expect((await admitted).statusCode).toBe(204);
    expect((await gate.freezeQueue(drain.epoch, controller, () => [])).ok).toBe(true);
    // the pending-question exception still runs the original browser and CSRF checks
    const question = { questionId: 'question-1', answers: { choice: 'Yes' } };
    expect((await app.inject({ method: 'POST', url: '/api/agents/native/question', headers: { ...headers, 'x-csrf-token': 'wrong' }, payload: question })).statusCode).toBe(403);
    expect(answer).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: '/api/agents/native/question', headers, payload: question })).statusCode).toBe(204);
    expect(answer).toHaveBeenCalledWith('native', 'question-1', { choice: 'Yes' }, true);
    // proof digests are fixture-only, not live holder evidence
    const closed = await gate.close(drain.epoch, controller, () => ({ settledProofDigest: 'a'.repeat(64), holderProofDigest: 'b'.repeat(64) }));
    expect(closed.ok).toBe(true);
    expect((await app.inject({ method: 'POST', url: '/api/agents/native/question', headers, payload: question })).statusCode).toBe(503);
    expect(answer).toHaveBeenCalledTimes(1);
    expect((await app.inject({ method: 'GET', url: '/api/auth/session', headers })).statusCode).toBe(200);
  } finally {
    release();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
