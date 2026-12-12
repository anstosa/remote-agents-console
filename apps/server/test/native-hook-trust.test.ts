import { describe, expect, it, vi } from 'vitest';
import { NativeHookTrustError, NativeHookTrustService, type NativeHookTrustEvidence, type NativeHookTrustSnapshot } from '../src/agent-compatibility/hook-trust.js';
import type { NativeQuestionLaunchContext } from '../src/agent-compatibility/contracts.js';

const context: NativeQuestionLaunchContext = Object.freeze({ cwd: '/host/workspace', interactionMode: 'default', profile: 'a'.repeat(64) });
const snapshot: NativeHookTrustSnapshot = Object.freeze({
  profile: '/home/ansel/.codex',
  binding: 'b'.repeat(64),
  hooks: Object.freeze([
    Object.freeze({ key: 'plugin:session:0', currentHash: `sha256:${'1'.repeat(64)}`, event: 'sessionStart', source: 'plugin', sourcePath: '/home/ansel/.codex/plugin/hooks.json', handler: 'command', command: 'node hook.js', trustStatus: 'modified', enabled: true, isManaged: false, pluginId: 'plugin@1' }),
    Object.freeze({ key: 'managed:session:0', currentHash: `sha256:${'2'.repeat(64)}`, event: 'sessionStart', source: 'mdm', sourcePath: '/etc/codex/hooks.json', handler: 'command', command: 'node managed.js', trustStatus: 'managed', enabled: true, isManaged: true }),
    Object.freeze({ key: 'future:session:0', currentHash: `sha256:${'3'.repeat(64)}`, event: 'sessionStart', source: 'plugin', sourcePath: '/home/ansel/.codex/plugin/future.json', handler: 'futureHandler', trustStatus: 'untrusted', enabled: true, isManaged: false })
  ])
});

// create one evidence seam that consumes authorization at its mutation boundary
function evidence(current: NativeHookTrustSnapshot = snapshot): NativeHookTrustEvidence & { applied: ReturnType<typeof vi.fn> } {
  const applied = vi.fn(async (_kind, _context, reviewed, selected, authorize: () => boolean) => {
    // preserve the production boundary in the unit seam
    if (!authorize()) throw new NativeHookTrustError('hook_trust_authorization_lost', 409);
    expect(reviewed).toEqual(current);
    expect(selected).toEqual(['plugin:session:0']);
    return current;
  });
  return { hookTrustSnapshot: vi.fn(async () => current), trustReviewedHooks: applied, applied };
}

describe('native hook trust review', () => {
  it('exposes exact review metadata with opaque ids and only supported unmanaged hooks selectable', async () => {
    const service = new NativeHookTrustService(evidence());
    const review = await service.preview('session:one:target:workspace', 'omx', context);

    expect(review.profile).toBe('/home/ansel/.codex');
    expect(review.reviewId).toMatch(/^review_/u);
    expect(review.hooks.map(hook => hook.id)).toEqual(review.hooks.map(hook => expect.stringMatching(/^hook_[a-f0-9]{24}$/u)));
    expect(review.hooks.map(hook => hook.selectable)).toEqual([true, false, false]);
    expect(review.hooks[0]).toMatchObject({ event: 'sessionStart', source: 'plugin', sourcePath: '/home/ansel/.codex/plugin/hooks.json', handler: 'command', command: 'node hook.js', trustStatus: 'modified', pluginId: 'plugin@1' });
    expect(JSON.stringify(review)).not.toContain('plugin:session:0');
    expect(JSON.stringify(review)).not.toContain(`sha256:${'1'.repeat(64)}`);
  });

  it('commits only an explicitly selected reviewed hook and burns the review after one attempt', async () => {
    const host = evidence();
    const service = new NativeHookTrustService(host);
    const review = await service.preview('session:one:target:workspace', 'omx', context);
    const authorize = vi.fn(() => true);

    await expect(service.commit('session:one:target:workspace', 'omx', context, review.reviewId, [review.hooks[0]!.id], authorize)).resolves.toEqual({ trusted: 1 });
    expect(authorize).toHaveBeenCalledOnce();
    expect(host.applied).toHaveBeenCalledOnce();
    await expect(service.commit('session:one:target:workspace', 'omx', context, review.reviewId, [review.hooks[0]!.id], authorize)).rejects.toMatchObject({ code: 'hook_trust_stale_review', statusCode: 409 });
  });

  // include modified and nonselectable untrusted hooks without consuming confirmation
  it('reports hook status without superseding the exact pending review', async () => {
    const host = evidence();
    const service = new NativeHookTrustService(host);
    const review = await service.preview('session:one:target:workspace', 'omx', context);

    await expect(service.status('omx', context)).resolves.toEqual({ untrusted: 2 });
    expect(host.applied).not.toHaveBeenCalled();
    await expect(service.commit('session:one:target:workspace', 'omx', context, review.reviewId, [review.hooks[0]!.id], () => true)).resolves.toEqual({ trusted: 1 });
  });

  it('rejects foreign scopes, changed contexts and nonselectable rows without dispatching a write', async () => {
    const host = evidence();
    const service = new NativeHookTrustService(host);
    const managed = await service.preview('session:one:target:workspace', 'omx', context);

    await expect(service.commit('session:one:target:workspace', 'omx', context, managed.reviewId, [managed.hooks[1]!.id], () => true)).rejects.toMatchObject({ code: 'hook_trust_invalid_selection', statusCode: 400 });
    expect(host.applied).not.toHaveBeenCalled();

    const foreign = await service.preview('session:one:target:workspace', 'omx', context);
    await expect(service.commit('session:two:target:workspace', 'omx', context, foreign.reviewId, [foreign.hooks[0]!.id], () => true)).rejects.toMatchObject({ code: 'hook_trust_stale_review', statusCode: 409 });
    expect(host.applied).not.toHaveBeenCalled();
    await expect(service.commit('session:one:target:workspace', 'omx', context, foreign.reviewId, [foreign.hooks[0]!.id], () => true)).resolves.toEqual({ trusted: 1 });
    host.applied.mockClear();

    const changed = await service.preview('session:one:target:workspace', 'omx', context);
    await expect(service.commit('session:one:target:workspace', 'omx', { ...context, cwd: '/host/other' }, changed.reviewId, [changed.hooks[0]!.id], () => true)).rejects.toMatchObject({ code: 'hook_trust_stale_review', statusCode: 409 });
    expect(host.applied).not.toHaveBeenCalled();
  });

  it('invalidates a superseded review without expiring a still-current confirmation by time', async () => {
    const service = new NativeHookTrustService(evidence());
    const first = await service.preview('session:one:target:workspace', 'omx', context);
    const second = await service.preview('session:one:target:workspace', 'omx', context);

    await expect(service.commit('session:one:target:workspace', 'omx', context, first.reviewId, [first.hooks[0]!.id], () => true)).rejects.toMatchObject({ code: 'hook_trust_stale_review' });
    await expect(service.commit('session:one:target:workspace', 'omx', context, second.reviewId, [second.hooks[0]!.id], () => true)).resolves.toEqual({ trusted: 1 });
  });

  it('allows only one of two concurrent commits to consume the same review', async () => {
    const host = evidence();
    const service = new NativeHookTrustService(host);
    const review = await service.preview('session:one:target:workspace', 'omx', context);
    const selected = [review.hooks[0]!.id];

    const outcomes = await Promise.allSettled([
      service.commit('session:one:target:workspace', 'omx', context, review.reviewId, selected, () => true),
      service.commit('session:one:target:workspace', 'omx', context, review.reviewId, selected, () => true)
    ]);

    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
    expect(host.applied).toHaveBeenCalledOnce();
  });

  it.each([
    { source: 'futureSource' },
    { trustStatus: 'futureStatus' },
    { handler: 'command', command: 'node safe.js\u001b[2J' },
    { handler: 'command', command: 'node \u202ehidden.js' },
    { handler: 'mcpTool', command: undefined }
  ])('refuses incomplete or visually ambiguous native metadata %#', async change => {
    const first = snapshot.hooks[0]!;
    const invalid = Object.freeze({ ...snapshot, hooks: Object.freeze([Object.freeze({ ...first, ...change })]) });
    const service = new NativeHookTrustService(evidence(invalid));

    await expect(service.preview('session:one:target:workspace', 'omx', context)).rejects.toMatchObject({ code: 'hook_trust_unavailable', statusCode: 503 });
    await expect(service.status('omx', context)).rejects.toMatchObject({ code: 'hook_trust_unavailable', statusCode: 503 });
  });

  // display every literal line of a reviewed command without truncating its native content
  it('preserves an ordinary multiline hook for explicit review', async () => {
    const command = 'printf "%s" ok\n\tprintf "%s" done';
    const current = { ...snapshot, hooks: [{ ...snapshot.hooks[0]!, command }] };
    const service = new NativeHookTrustService(evidence(current));
    const review = await service.preview('session:one:target:workspace', 'omx', context);
    expect(review.hooks[0]).toMatchObject({ command, selectable: true });
  });
});
