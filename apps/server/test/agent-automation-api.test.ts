import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { testConfig } from './helpers/config.js';
import { authenticatedHeaders, testAuthService, testHost } from './helpers/auth.js';

// status reads must never become unattended updater command dispatch
describe('agent automation status API', () => {
  // publish independent effective policy only to authenticated browsers
  it('requires authentication and never probes or installs on a status read', async () => {
    const statuses = vi.fn(async () => []);
    const update = vi.fn(async () => ({ outcome: 'unavailable' as const }));
    const app = await buildApp(testConfig({ agentsAutoUpdate: true }), {
      auth: await testAuthService(),
      agentUpdates: { statuses, update, startUpdate: () => ({ outcome: 'unavailable' }), updateStatus: () => undefined }
    });
    try {
      const denied = await app.inject({ method: 'GET', url: '/api/agents/automation', headers: { host: testHost } });
      expect(denied.statusCode).toBe(401);
      const headers = await authenticatedHeaders(app);
      const result = await app.inject({ method: 'GET', url: '/api/agents/automation', headers });
      expect(result.json()).toEqual({ enabled: true, statuses: [] });
      expect(statuses).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
