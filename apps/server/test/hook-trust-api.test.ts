import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { ControlService } from '../src/auth/control.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { testConfig, testProject, testWorktree } from './helpers/config.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';
import type { NativeQuestionKind, NativeQuestionLaunchContext } from '../src/agent-compatibility/contracts.js';

// isolate hook trust from the launch and lifecycle services
async function fixture(available = true, stock: 'absent' | 'unavailable' | 'ready' = 'absent') {
  const control = new ControlService();
  const project = testProject();
  const worktrees = [testWorktree({ id: 'a', path: '/repo/a' }), testWorktree({ id: 'b', path: '/repo/a' })];
  const config = testConfig({
    launchHome: '/account',
    projects: [project],
    adapters: {
      codex: { program: '/account/bin/codex', args: [], env: { CODEX_HOME: '/account/codex' }, launchable: true },
      omx: { program: '/account/bin/omx', args: [], env: { CODEX_HOME: '/account/omx-codex' }, launchable: true }
    }
  });
  const review = {
    reviewId: 'review-opaque', profile: '/account/omx-codex',
    hooks: [{ id: 'hook-opaque', event: 'sessionStart', source: 'plugin', sourcePath: '/account/hooks.json', handler: 'command', command: 'reviewed-command', trustStatus: 'modified', selectable: true }]
  };
  // return a count without issuing review ids
  const status = vi.fn(async (_kind: NativeQuestionKind, _context: NativeQuestionLaunchContext) => ({ untrusted: 1 }));
  const preview = vi.fn(async (_scope: string, _kind: NativeQuestionKind, _context: NativeQuestionLaunchContext) => review);
  const commit = vi.fn(async (_scope: string, _kind: NativeQuestionKind, _context: NativeQuestionLaunchContext, _reviewId: string, _ids: string[], authorize: () => boolean) => {
    // model the actual checked write boundary
    if (!authorize()) throw Object.assign(new Error('controller displaced'), { statusCode: 423 });
    return { trusted: 1 };
  });
  // a stock provider must not route trust through the direct metadata profile
  const stockContext = vi.fn((cwd: string) => ({ cwd, interactionMode: 'default' as const, profile: 'a'.repeat(64) }));
  const stockStatus = vi.fn(status.getMockImplementation()!);
  const stockPreview = vi.fn(preview.getMockImplementation()!);
  const stockCommit = vi.fn(commit.getMockImplementation()!);
  const app = await buildApp(config, {
    auth: await testAuthService(),
    control,
    nativeCodexRuntime: { ...nativeReadinessFixture(), ...(available ? { hookTrust: { status, preview, commit } as never } : {}), ...(stock === 'absent' ? {} : { stockOmx: { launchContext: stockContext } as never }), ...(stock === 'ready' ? { stockOmxHookTrust: { status: stockStatus, preview: stockPreview, commit: stockCommit } as never } : {}) },
    discovery: { worktreesNow: () => worktrees, projectsNow: () => [project], dashboard: async () => ({ agents: [] }), useStructuredAgents: () => undefined } as never,
    dashboardUpdates: { setLoader: () => undefined, refresh: async () => undefined, close: () => undefined } as never
  });
  return { app, control, status, preview, commit, review, worktrees, stockContext, stockStatus, stockPreview, stockCommit };
}

const target = { type: 'worktree', id: 'a' };
const reviewBody = { target, kind: 'omx' };
const trustBody = { ...reviewBody, reviewId: 'review-opaque', selectedIds: ['hook-opaque'], confirmed: true };

describe('native hook review API', () => {
  // restrict even command metadata to the active authenticated browser
  it('requires origin, csrf and control for status, review and trust', async () => {
    const { app, status, preview, commit } = await fixture();
    try {
      const headers = await authenticatedHeaders(app);
      const second = await authenticatedHeaders(app);
      // no hook endpoint can be called by an unauthenticated or displaced browser
      for (const [url, payload] of [['/api/launch/hooks/status', reviewBody], ['/api/launch/hooks/review', reviewBody], ['/api/launch/hooks/trust', trustBody]] as const) {
        expect((await app.inject({ method: 'POST', url, payload, headers: { host: headers.host, origin: headers.origin } })).statusCode).toBe(401);
        expect((await app.inject({ method: 'POST', url, payload, headers: { ...headers, origin: 'https://other.example.com' } })).statusCode).toBe(403);
        expect((await app.inject({ method: 'POST', url, payload, headers: { ...headers, 'x-csrf-token': 'invalid' } })).statusCode).toBe(403);
        expect((await app.inject({ method: 'POST', url, payload, headers: second })).statusCode).toBe(423);
      }
      expect(status).not.toHaveBeenCalled();
      expect(preview).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  // expose only the count in the same exact profile as a manual review
  it('reads status in the resolved target without a review or trust write', async () => {
    const { app, status, preview, commit } = await fixture();
    try {
      const headers = await authenticatedHeaders(app);
      const result = await app.inject({ method: 'POST', url: '/api/launch/hooks/status', payload: reviewBody, headers });
      expect(result.statusCode).toBe(200);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.json()).toEqual({ untrusted: 1 });
      expect(preview).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      const review = await app.inject({ method: 'POST', url: '/api/launch/hooks/review', payload: reviewBody, headers });
      expect(review.statusCode).toBe(200);
      expect(status.mock.calls).toEqual([preview.mock.calls[0]!.slice(1)]);
    } finally { await app.close(); }
  });

  // do not disclose a native status read after the caller loses control
  it('discards status when the controller changes during inspection', async () => {
    const { app, control, status } = await fixture();
    try {
      const headers = await authenticatedHeaders(app);
      // simulate a takeover while the status observation is in flight
      status.mockImplementationOnce(async () => {
        await control.take('displaced-controller');
        return { untrusted: 1 };
      });
      const result = await app.inject({ method: 'POST', url: '/api/launch/hooks/status', payload: reviewBody, headers });
      expect(result.statusCode).toBe(423);
      expect(result.json()).not.toHaveProperty('untrusted');
    } finally { await app.close(); }
  });

  // prove the route selects the same configured profile and controller reservation
  it('resolves the actual target and forwards only an explicit opaque selection', async () => {
    const { app, preview, commit, review } = await fixture();
    try {
      const headers = await authenticatedHeaders(app);
      const response = await app.inject({ method: 'POST', url: '/api/launch/hooks/review', payload: reviewBody, headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual(review);
      expect(preview).toHaveBeenCalledTimes(1);
      expect(preview.mock.calls[0]![2]).toMatchObject({ cwd: '/repo/a', profile: expect.any(String), interactionMode: 'default' });
      expect(commit).not.toHaveBeenCalled();
      const trusted = await app.inject({ method: 'POST', url: '/api/launch/hooks/trust', payload: trustBody, headers });
      expect(trusted.statusCode).toBe(200);
      expect(trusted.json()).toEqual({ trusted: 1 });
      expect(commit.mock.calls[0]!.slice(0, 5)).toEqual([...preview.mock.calls[0]!, 'review-opaque', ['hook-opaque']]);
      const codex = await app.inject({ method: 'POST', url: '/api/launch/hooks/review', payload: { ...reviewBody, kind: 'codex' }, headers });
      expect(codex.statusCode).toBe(200);
      expect(preview.mock.calls[1]![2].profile).not.toBe(preview.mock.calls[0]![2].profile);
      const other = await app.inject({ method: 'POST', url: '/api/launch/hooks/review', payload: { ...reviewBody, target: { type: 'worktree', id: 'b' } }, headers });
      expect(other.statusCode).toBe(200);
      expect(preview.mock.calls[2]![0]).not.toBe(preview.mock.calls[0]![0]);
    } finally { await app.close(); }
  });

  // do not accept native arguments, hashes or implicit consent
  it('refuses malformed, missing and unconfirmed selections before the service', async () => {
    const { app, status, preview, commit } = await fixture();
    try {
      const headers = await authenticatedHeaders(app);
      // reject unknown kinds, targets or parameters before either native read
      for (const payload of [{ ...reviewBody, kind: 'pi' }, { ...reviewBody, target: { type: 'worktree', id: 'missing' } }, { ...reviewBody, cwd: '/other' }]) {
        expect((await app.inject({ method: 'POST', url: '/api/launch/hooks/status', payload, headers })).statusCode).toBeGreaterThanOrEqual(400);
        expect((await app.inject({ method: 'POST', url: '/api/launch/hooks/review', payload, headers })).statusCode).toBeGreaterThanOrEqual(400);
      }
      for (const payload of [{ ...trustBody, confirmed: false }, { ...trustBody, confirmed: undefined }, { ...trustBody, selectedIds: [] }, { ...trustBody, selectedIds: ['x', 'x'] }, { ...trustBody, selectedIds: [{}] }, { ...trustBody, currentHash: 'anything' }]) {
        expect((await app.inject({ method: 'POST', url: '/api/launch/hooks/trust', payload, headers })).statusCode).toBe(400);
      }
      expect(status).not.toHaveBeenCalled();
      expect(preview).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  // verify that a takeover during native inspection denies the subsequent write
  it('fences authorization loss at the actual commit boundary', async () => {
    const { app, control, commit } = await fixture();
    try {
      const headers = await authenticatedHeaders(app);
      commit.mockImplementationOnce(async (_scope, _kind, _context, _reviewId, _ids, authorize) => {
        await control.take('displaced-controller');
        expect(authorize()).toBe(false);
        throw Object.assign(new Error('controller displaced'), { statusCode: 423 });
      });
      const response = await app.inject({ method: 'POST', url: '/api/launch/hooks/trust', payload: trustBody, headers });
      expect(response.statusCode).toBe(423);
    } finally { await app.close(); }
  });

  // an injected stock provider needs its own exact reviewed metadata transport
  it('refuses direct trust fallback for stock OMX and uses only its own context when available', async () => {
    const unavailable = await fixture(true, 'unavailable');
    try {
      const headers = await authenticatedHeaders(unavailable.app);
      const result = await unavailable.app.inject({ method: 'POST', url: '/api/launch/hooks/review', payload: reviewBody, headers });
      expect(result.statusCode).toBe(409);
      expect(unavailable.preview).not.toHaveBeenCalled();
    } finally { await unavailable.app.close(); }
    const ready = await fixture(true, 'ready');
    try {
      const headers = await authenticatedHeaders(ready.app);
      const status = await ready.app.inject({ method: 'POST', url: '/api/launch/hooks/status', payload: reviewBody, headers });
      expect(status.statusCode).toBe(200);
      expect(ready.stockStatus).toHaveBeenCalledWith('omx', { cwd: '/repo/a', interactionMode: 'default', profile: 'a'.repeat(64) });
      const review = await ready.app.inject({ method: 'POST', url: '/api/launch/hooks/review', payload: reviewBody, headers });
      expect(review.statusCode).toBe(200);
      expect(ready.stockPreview).toHaveBeenCalledWith(expect.any(String), 'omx', { cwd: '/repo/a', interactionMode: 'default', profile: 'a'.repeat(64) });
      const committed = await ready.app.inject({ method: 'POST', url: '/api/launch/hooks/trust', payload: trustBody, headers });
      expect(committed.statusCode).toBe(200);
      expect(ready.stockCommit).toHaveBeenCalledOnce();
      expect(ready.status).not.toHaveBeenCalled();
      expect(ready.preview).not.toHaveBeenCalled();
      expect(ready.commit).not.toHaveBeenCalled();
    } finally { await ready.app.close(); }
  });

  // never fall back to a terminal or generic mutation
  it('reports unavailable when the verified native transport is absent', async () => {
    const { app } = await fixture(false);
    try {
      const headers = await authenticatedHeaders(app);
      const response = await app.inject({ method: 'POST', url: '/api/launch/hooks/review', payload: reviewBody, headers });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: 'hook_trust_unavailable' });
    } finally { await app.close(); }
  });
});
