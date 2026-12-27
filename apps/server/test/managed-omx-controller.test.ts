import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentUpdateManagedGate } from '../src/agent-updates/managed-gate.js';
import { ManagedOmxActivationController, ManagedOmxRecoveryGuard } from '../src/agent-updates/managed-omx-controller.js';
import type { Agent } from '../src/domain/models.js';

const cleanup: Array<() => Promise<void>> = [];

// retire only controllers and directories created by these fixtures
afterEach(async () => { for (const remove of cleanup.splice(0).reverse()) await remove(); });

// model actual source and successor proof coordinates without touching an installed worker
async function fixture() {
  const checkout = await mkdtemp(join(tmpdir(), 'rac-managed-activation-'));
  cleanup.push(async () => { await rm(checkout, { recursive: true, force: true }); });
  let enabled = true;
  let published = false;
  let successor = false;
  let missing = false;
  let worker: Agent = { id: 'one', kind: 'omx', transport: 'structured', panel: 'transcript', home: '/workspace-fixture',
    title: '', attention: 'finished', recoveryProcessKey: 'birth-one', conversationId: 'same-thread', structured: { lifecycle: 'live' } };
  const sourceGeneration = 'a'.repeat(64);
  const targetGeneration = 'b'.repeat(64);
  const oldInstalled = 'c'.repeat(64);
  const installed = 'd'.repeat(64);
  const contextClass = 'e'.repeat(64);
  const scope = { schema: 'rac-managed-omx-activation-scope/v1' as const, job: '1'.repeat(24), version: '2.0.0', manifestSha256: 'f'.repeat(64),
    scopeSha256: '2'.repeat(64), currentVersion: '1.0.0', currentGeneration: '3'.repeat(24),
    program: '/managed/releases/target/lib/node_modules/oh-my-codex/dist/cli/omx.js', profile: '/stable-profile', cache: '/managed/releases/target/cache' };
  const host = { prepareLock: vi.fn(async () => '1:2'), discoverManagedOmx: vi.fn(async () => scope), inspectManagedOmxActivation: vi.fn(async () => scope),
    launchManagedOmxActivation: vi.fn(async () => { published = true; return undefined; }),
    observeManagedOmxActivation: vi.fn(async () => published ? { schema: 'rac-managed-omx-activation/v1' as const,
      state: 'activation_pending' as const, job: scope.job, version: scope.version, manifestSha256: scope.manifestSha256, scopeSha256: scope.scopeSha256 } : undefined),
    observe: vi.fn(async () => ({ code: 0, output: '', confirmed: true as const })), isIdle: vi.fn(async () => true) };
  const gate = new AgentUpdateManagedGate();
  const identity = vi.fn(async () => ({ generation: successor ? targetGeneration : sourceGeneration, recoveryProcessKey: worker.recoveryProcessKey,
    connected: true, versionKind: 'omx' as const, version: successor ? '2.1.0' : '1.0.0', stockLaunchGeneration: successor ? installed : oldInstalled, stockContextClass: contextClass }));
  const restart = vi.fn(async () => { successor = true; worker = { ...worker, recoveryProcessKey: 'birth-two' }; return true; });
  const structured = { agent: vi.fn(async () => missing ? undefined : worker), automationIdentity: identity, restart };
  const prompts = { mutating: () => false, acquireRestartLock: vi.fn(async () => () => undefined) };
  const qualify = vi.fn(async () => ({ version: published ? '2.0.0' : '1.0.0', generation: published ? installed : oldInstalled, contextClass }));
  const trust = vi.fn(async () => true);
  const protectedScope = vi.fn(async () => true);
  const options = { checkout, request: { preparedRoot: '/prepared', root: '/managed', profile: '/stable-profile', node: '/runtime/node' },
    enabled: () => enabled, host, gate, inventory: async () => missing ? [] : [worker], structured, prompts, qualify, trust, protectedScope, pollMs: 1 };
  // every replacement controller shares only durable state and actual host observations
  const create = () => { const controller = new ManagedOmxActivationController(options); cleanup.push(async () => { await controller.close(); }); return controller; };
  return { checkout, scope, host, gate, structured, qualify, trust, protectedScope, prompts, create, worker: () => worker,
    set: (value: Agent) => { worker = value; }, missing: () => { missing = true; }, disable: () => { enabled = false; } };
}

describe('managed omx activation coordinator', () => {
  // proven pre-handoff refusals release both aliases and permit one fresh dispatch
  it.each(['bridge_unavailable', 'interrupted', 'launch_failed'] as const)('settles a synchronous %s refusal without observing activation', async failure => {
    const f = await fixture();
    const dispatch = f.host.launchManagedOmxActivation.getMockImplementation()!;
    f.host.launchManagedOmxActivation.mockResolvedValueOnce({ notDispatched: true, failure } as never);
    const controller = f.create();
    await controller.tick();
    expect(JSON.parse(await readFile(join(f.checkout, '.data/agent-updates/managed-omx.json'), 'utf8')).phase).toBe('not_dispatched');
    expect(f.host.observeManagedOmxActivation).not.toHaveBeenCalled();
    expect(f.structured.restart).not.toHaveBeenCalled();
    const reservation = f.gate.reserve(['codex', 'omx']);
    expect(reservation).toBeDefined();
    reservation?.release();
    f.host.launchManagedOmxActivation.mockImplementation(dispatch);
    await controller.tick();
    expect(f.host.launchManagedOmxActivation).toHaveBeenCalledTimes(2);
    expect(controller.statuses()[0]?.state).toBe('activation_pending');
  });

  // an authenticated contention receipt proves the helper never began even after a crash
  it('releases a recovered installer-busy fence before retrying with a new installer job', async () => {
    const f = await fixture();
    f.host.launchManagedOmxActivation.mockRejectedValueOnce(new Error('lost handoff reply'));
    const first = f.create();
    await first.tick();
    await first.close();
    f.host.observe.mockResolvedValueOnce({ code: 75, output: '', confirmed: true, failure: 'installer_busy' } as never);
    const restored = f.create();
    await restored.initialize();
    expect(JSON.parse(await readFile(join(f.checkout, '.data/agent-updates/managed-omx.json'), 'utf8')).phase).toBe('not_dispatched');
    expect(f.host.observeManagedOmxActivation).not.toHaveBeenCalled();
    const reservation = f.gate.reserve(['codex', 'omx']);
    expect(reservation).toBeDefined();
    reservation?.release();
    await restored.tick();
    expect(f.host.launchManagedOmxActivation).toHaveBeenCalledTimes(2);
    expect(f.host.launchManagedOmxActivation.mock.calls[0]?.[0]).not.toBe(f.host.launchManagedOmxActivation.mock.calls[1]?.[0]);
    expect(restored.statuses()[0]?.state).toBe('activation_pending');
  });

  // only exact stopped cleanup evidence can release the original publication fence
  it.each(['exact', 'foreign-scope', 'unconfirmed'])('checks unpublished-cleanup evidence: %s', async mode => {
    const f = await fixture();
    f.host.launchManagedOmxActivation.mockResolvedValue(undefined);
    const receipt = { schema: 'rac-managed-omx-activation/v1', state: 'not_dispatched', job: f.scope.job,
      version: f.scope.version, manifestSha256: f.scope.manifestSha256, scopeSha256: f.scope.scopeSha256 };
    // an otherwise valid refusal cannot release a different selected publication
    if (mode === 'foreign-scope') receipt.scopeSha256 = '9'.repeat(64);
    f.host.observe.mockResolvedValue({ code: 75, output: JSON.stringify(receipt), confirmed: mode !== 'unconfirmed' } as never);
    const controller = f.create();
    await controller.tick();
    const record = JSON.parse(await readFile(join(f.checkout, '.data/agent-updates/managed-omx.json'), 'utf8'));
    expect(record.phase).toBe(mode === 'exact' ? 'not_dispatched' : 'publishing');
    const reservation = f.gate.reserve(['codex', 'omx']);
    expect(reservation !== undefined).toBe(mode === 'exact');
    reservation?.release();
    expect(f.structured.restart).not.toHaveBeenCalled();
  });

  // launch failures reported after capture starts cannot prove the helper had no effects
  it('retains the publication fence for an ambiguous terminal launch failure', async () => {
    const f = await fixture();
    f.host.launchManagedOmxActivation.mockResolvedValue(undefined);
    f.host.observe.mockResolvedValue({ code: 1, output: '', confirmed: true, failure: 'launch_failed' } as never);
    const controller = f.create();
    await controller.tick();
    expect(JSON.parse(await readFile(join(f.checkout, '.data/agent-updates/managed-omx.json'), 'utf8')).phase).toBe('publishing');
    expect(f.gate.reserve(['codex', 'omx'])).toBeUndefined();
    expect(f.structured.restart).not.toHaveBeenCalled();
  });

  // installation and metadata checks alone never substitute for the new native owner
  it('publishes once and completes only after same-thread verified successor readback', async () => {
    const f = await fixture();
    const controller = f.create();
    await controller.tick();
    expect(controller.statuses()).toEqual([{ kind: 'omx', state: 'activation_pending' }]);
    expect(f.host.launchManagedOmxActivation).toHaveBeenCalledOnce();
    expect(f.structured.restart).not.toHaveBeenCalled();
    const journal = await readFile(join(f.checkout, '.data/agent-updates/managed-omx.json'), 'utf8');
    expect(journal).not.toContain('/stable-profile');
    expect(journal).not.toContain('/managed');
    await controller.tick();
    expect(f.structured.restart).toHaveBeenCalledWith('one', expect.objectContaining({ requireConversation: true,
      managedOmx: expect.objectContaining({ conversation: 'same-thread', sourceGeneration: 'a'.repeat(64), target: expect.objectContaining({ generation: 'd'.repeat(64) }) }) }));
    expect(controller.statuses()).toEqual([{ kind: 'omx', state: 'complete' }]);
    expect(f.host.launchManagedOmxActivation).toHaveBeenCalledOnce();
    expect(f.worker().conversationId).toBe('same-thread');
  });

  // outstanding questions keep their original native owner and never cross publication
  it('defers a questioning or busy predecessor without installing', async () => {
    const f = await fixture();
    f.set({ ...f.worker(), attention: 'question', question: { id: 'native-question' } as Agent['question'] });
    const controller = f.create();
    await controller.tick();
    expect(controller.statuses()).toEqual([{ kind: 'omx', state: 'waiting', reason: 'pending_question' }]);
    expect(f.host.launchManagedOmxActivation).not.toHaveBeenCalled();
    expect(f.prompts.acquireRestartLock).not.toHaveBeenCalled();
  });

  // missing inventory cannot be counted as successful native activation
  it('keeps an absent original pending after selector publication', async () => {
    const f = await fixture();
    const controller = f.create();
    await controller.tick();
    f.missing();
    await controller.tick();
    expect(controller.statuses()[0]?.state).toBe('activation_pending');
    expect(f.structured.restart).not.toHaveBeenCalled();
    expect(f.host.launchManagedOmxActivation).toHaveBeenCalledOnce();
  });

  // policy changes observe accepted effects without authorizing a new native restart
  it('honors disabled automation after a confirmed publication', async () => {
    const f = await fixture();
    const controller = f.create();
    await controller.tick();
    f.disable();
    await controller.tick();
    expect(controller.statuses()[0]?.state).toBe('activation_pending');
    expect(f.structured.restart).not.toHaveBeenCalled();
  });

  // lost handoff replies recover through physical receipts and never publish again
  it('recovers a publication before crash without replaying the host transaction', async () => {
    const f = await fixture();
    const original = f.host.launchManagedOmxActivation.getMockImplementation()!;
    f.host.launchManagedOmxActivation.mockImplementation(async (...args) => { await original(...args); throw new Error('lost reply'); });
    const first = f.create();
    await first.tick();
    expect(first.statuses()[0]?.state).toBe('uncertain');
    await first.close();
    const restored = f.create();
    await restored.initialize();
    await restored.tick();
    expect(restored.statuses()[0]?.state).toBe('complete');
    expect(f.host.launchManagedOmxActivation).toHaveBeenCalledOnce();
  });

  // an incompatible enrolled profile never falls back to unrestricted setup
  it('preserves the original owner when native qualification is unavailable', async () => {
    const f = await fixture();
    f.qualify.mockResolvedValue(undefined as never);
    const controller = f.create();
    await controller.tick();
    expect(controller.statuses()[0]?.state).toBe('waiting');
    expect(f.host.launchManagedOmxActivation).not.toHaveBeenCalled();
    expect(f.structured.restart).not.toHaveBeenCalled();
    expect(f.worker().recoveryProcessKey).toBe('birth-one');
  });
  // trust is a bounded broker phase and never an unrestricted setup fallback
  it('leaves publication pending when the trusted broker refuses the profile transition', async () => {
    const f = await fixture();
    const controller = f.create();
    await controller.tick();
    f.trust.mockResolvedValue(false);
    await controller.tick();
    expect(controller.statuses()).toEqual([{ kind: 'omx', state: 'activation_pending', reason: 'version_check_failed' }]);
    expect(f.structured.restart).not.toHaveBeenCalled();
    expect(f.gate.reserve(['omx'])).toBeDefined();
  });

  // disablement during asynchronous metadata cannot authorize source retirement
  it('rechecks policy after native qualification before restarting', async () => {
    const f = await fixture();
    const controller = f.create();
    await controller.tick();
    const qualify = f.qualify.getMockImplementation()!;
    f.qualify.mockImplementation(async (...args) => { const result = await qualify(...args); f.disable(); return result; });
    await controller.tick();
    expect(f.structured.restart).not.toHaveBeenCalled();
    expect(controller.statuses()[0]?.state).toBe('activation_pending');
  });

  // metadata awaits cannot turn a newly arriving question into idle source proof
  it('preserves a source that asks a question during target qualification', async () => {
    const f = await fixture();
    const controller = f.create();
    await controller.tick();
    const qualify = f.qualify.getMockImplementation()!;
    f.qualify.mockImplementation(async (...args) => {
      const result = await qualify(...args);
      f.set({ ...f.worker(), question: { id: 'arrived-late' } as Agent['question'] });
      return result;
    });
    await controller.tick();
    expect(f.structured.restart).not.toHaveBeenCalled();
    expect(f.worker().question?.id).toBe('arrived-late');
  });

  // accepted restart cannot hide a later missing owner during final cohort verification
  it('does not complete when the committed successor disappears before final readback', async () => {
    const f = await fixture();
    const controller = f.create();
    await controller.tick();
    const observe = f.host.observeManagedOmxActivation.getMockImplementation()!;
    f.host.observeManagedOmxActivation.mockImplementation(async (...args) => {
      const receipt = await observe(...args);
      if (f.structured.restart.mock.calls.length > 0) f.missing();
      return receipt;
    });
    await controller.tick();
    expect(controller.statuses()[0]?.state).toBe('activation_pending');
    expect(f.host.launchManagedOmxActivation).toHaveBeenCalledOnce();
  });

  // no live consumers cannot substitute for the enrolled native predecessor context
  it('does not publish an empty cohort without a qualified incumbent context', async () => {
    const f = await fixture();
    f.missing();
    f.qualify.mockResolvedValue(undefined as never);
    const controller = f.create();
    await controller.tick();
    expect(f.host.launchManagedOmxActivation).not.toHaveBeenCalled();
    expect(controller.statuses()).toEqual([{ kind: 'omx', state: 'waiting', reason: 'scope_unproven' }]);
  });

  // removing enrollment never converts an unsettled managed journal into an unrestricted updater
  it('retains shared alias fences when enrollment is removed or the journal is corrupt', async () => {
    const f = await fixture();
    const controller = f.create();
    await controller.tick();
    await controller.close();
    const guard = new ManagedOmxRecoveryGuard(f.checkout, f.gate);
    await guard.initialize();
    expect(guard.statuses()).toEqual([{ kind: 'omx', state: 'uncertain', reason: 'scope_changed' }]);
    expect(f.gate.reserve(['codex'])).toBeUndefined();
    await guard.close();
    await writeFile(join(f.checkout, '.data/agent-updates/managed-omx.json'), '{broken', { mode: 0o600 });
    const corrupt = new ManagedOmxRecoveryGuard(f.checkout, f.gate);
    await corrupt.initialize();
    expect(f.gate.reserve(['omx'])).toBeUndefined();
    await corrupt.close();
  });

  // isolated setup cannot authorize mutation of a protected credential profile
  it('blocks unproved managed root or profile disjointness before publication', async () => {
    const f = await fixture();
    f.protectedScope.mockResolvedValue(false);
    const controller = f.create();
    await controller.tick();
    expect(controller.statuses()).toEqual([{ kind: 'omx', state: 'waiting', reason: 'scope_unproven' }]);
    expect(f.host.launchManagedOmxActivation).not.toHaveBeenCalled();
    expect(f.trust).not.toHaveBeenCalled();
  });

  // a known no-dispatch cancellation cannot strand an uncertain writer
  it('records policy cancellation before dispatch without claiming an installer effect', async () => {
    const f = await fixture();
    f.host.prepareLock.mockImplementation(async () => { f.disable(); return '1:2'; });
    const controller = f.create();
    await controller.tick();
    expect(f.host.launchManagedOmxActivation).not.toHaveBeenCalled();
    expect(controller.statuses()[0]?.state).toBe('waiting');
    const saved = JSON.parse(await readFile(join(f.checkout, '.data/agent-updates/managed-omx.json'), 'utf8'));
    expect(saved.phase).toBe('not_dispatched');
    const guard = new ManagedOmxRecoveryGuard(f.checkout, f.gate);
    await guard.initialize();
    expect(guard.statuses()).toEqual([]);
    await guard.close();
  });

});
