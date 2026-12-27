import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdapterLaunchConfig, AgentKind } from '../src/adapters/types.js';
import { AgentUpdateAutomation, type AgentUpdateAutomationOptions, type AutomationActivationTarget, type AutomationGroup, type AutomationMember } from '../src/agent-updates/automation.js';
import { AgentUpdateJobStore } from '../src/agent-updates/job-store.js';
import { resolveAutomationGroups } from '../src/agent-updates/automation-scope.js';
import { AgentUpdateService, type AgentUpdateJob, type AgentUpdateServiceLike } from '../src/agent-updates/service.js';
import { testConfig } from './helpers/config.js';

const directories: string[] = [];
const coordinators: AgentUpdateAutomation[] = [];
const codex: AutomationGroup = { key: 'a'.repeat(64), kind: 'codex', kinds: ['codex', 'omx'], preservesRunning: false };
const claude: AutomationGroup = { key: 'b'.repeat(64), kind: 'claude', kinds: ['claude'], preservesRunning: false };
const codexHolder: AutomationMember = { id: 'structured:codex', generation: '1', state: 'idle', version: '1.0.0', versionKind: 'codex' };
const omxHolder: AutomationMember = { id: 'structured:omx', generation: '1', state: 'working', version: '1.0.0', versionKind: 'codex' };

// build a configurable updater entry without adding live commands
function adapter(program: string, command: string): AdapterLaunchConfig {
  return { program, args: [], env: {}, launchable: true, updates: { current: 'current', latest: 'latest', run: command } };
}

// allocate only private isolated fixture locations
async function fixtureDirectory(): Promise<string> {
  const checkout = await mkdtemp(join(tmpdir(), 'rac-update-automation-'));
  directories.push(checkout);
  return checkout;
}

// remove only fixture resources created by this suite
afterEach(async () => {
  await Promise.all(coordinators.splice(0).map(coordinator => coordinator.close()));
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

// record scoped calls and simulate an existing durable installer without host mutation
async function fixture(groups: readonly AutomationGroup[], initiallyEnabled = true) {
  const checkout = await fixtureDirectory();
  const adapters = { codex: adapter('/bin/codex', 'update'), omx: adapter('/bin/omx', 'update'), claude: adapter('/bin/claude', 'update'), pi: adapter('/bin/pi', 'update') };
  const inventory = new Map<string, AutomationMember[] | undefined>([[codex.key, [codexHolder]], [claude.key, []]]);
  const jobs = new Map<string, AgentUpdateJob>();
  const installed = new Set<AgentKind>();
  const release = vi.fn();
  const activate = vi.fn(async (_member: AutomationMember, _target: AutomationActivationTarget) => true);
  const updateStatus = vi.fn(async (_kind: AgentKind, id: string) => jobs.get(id));
  const scopedStatus = vi.fn<NonNullable<AgentUpdateServiceLike['scopedStatus']>>(async kind => ({ kind, currentVersion: installed.has(kind) ? '2.0.0' : '1.0.0', latestVersion: '2.0.0', updateAvailable: !installed.has(kind) }));
  const startAutomaticUpdate = vi.fn<NonNullable<AgentUpdateServiceLike['startAutomaticUpdate']>>(async (kind, id, _check, admit) => {
    // simulate the real service waiting for durable coordinator admission
    if (!await admit()) return { outcome: 'unavailable' };
    const job = { kind, id, state: 'running' as const };
    jobs.set(id, job);
    return { outcome: 'started', job };
  });
  const cancelAutomaticPreparation = vi.fn<NonNullable<AgentUpdateServiceLike['cancelAutomaticPreparation']>>(async () => false);
  const automaticInstallerOutcome = vi.fn<NonNullable<AgentUpdateServiceLike['automaticInstallerOutcome']>>(async () => 'settled');
  let enabled = initiallyEnabled;
  const reserve = vi.fn<AgentUpdateAutomationOptions['reserve']>(async group => ({
    inspect: async () => inventory.get(group.key), activate, release
  }));
  const options: AgentUpdateAutomationOptions = {
    enabled: () => enabled, reserve, checkout, adapters,
    updates: { scopedStatus, startAutomaticUpdate, updateStatus, automaticInstallerOutcome, cancelAutomaticPreparation },
    resolve: async () => new Map(groups.map(group => [group.kind, group]))
  };
  // construct a replacement controller against the same durable fixture
  const create = () => {
    const automation = new AgentUpdateAutomation(options);
    coordinators.push(automation);
    return automation;
  };
  // publish one exact terminal receipt for the installer fixture
  const complete = (kind: AgentKind, id: string) => {
    installed.add(kind);
    jobs.set(id, { id, kind, state: 'complete', agent: { kind, currentVersion: '2.1.0', latestVersion: '2.0.0', updateAvailable: false } });
  };
  return { create, checkout, cancelAutomaticPreparation, inventory, jobs, release, activate, updateStatus, scopedStatus, startAutomaticUpdate, automaticInstallerOutcome, reserve, complete, disable: () => { enabled = false; } };
}

describe('managed automatic agent updates', () => {
  // recovery restores private paths from current resolution rather than the journal
  it('keeps canonical package paths ephemeral across installer recovery', async () => {
    const packageRoots = ['/private-host/lib/node_modules/@openai/codex'];
    const f = await fixture([{ ...codex, packageRoots }]);
    const first = f.create();
    await first.tick();
    const [kind, id] = f.startAutomaticUpdate.mock.calls[0]!;
    const journal = await readFile(join(f.checkout, '.data/agent-updates/automatic.json'), 'utf8');
    expect(journal).not.toContain('packageRoots');
    expect(journal).not.toContain('/private-host');
    await first.close();
    f.reserve.mockClear();
    const restored = f.create();
    await restored.initialize();
    expect(f.reserve).toHaveBeenCalledWith(expect.objectContaining({ kind }), 'recovery');
    expect(f.reserve.mock.calls[0]?.[0].packageRoots).toBeUndefined();
    f.complete(kind, id);
    await restored.tick();
    expect(f.startAutomaticUpdate).toHaveBeenCalledOnce();
    expect(f.reserve).toHaveBeenCalledWith(expect.objectContaining({ kind, packageRoots }), 'activation');
  });

  // durable effects retain their fence even if current scope resolution is unavailable
  it('reacquires the recovery fence before a failing resolver can block scheduling', async () => {
    const f = await fixture([codex]);
    const first = f.create();
    await first.tick();
    await first.close();
    f.reserve.mockClear();
    const resolve = vi.fn(async (): Promise<ReadonlyMap<AgentKind, AutomationGroup>> => { throw new Error('host unavailable'); });
    const restored = new AgentUpdateAutomation({ checkout: f.checkout, enabled: () => true,
      adapters: { codex: adapter('/bin/codex', 'update') }, resolve, reserve: f.reserve,
      updates: { scopedStatus: f.scopedStatus, startAutomaticUpdate: f.startAutomaticUpdate, updateStatus: f.updateStatus,
        cancelAutomaticPreparation: f.cancelAutomaticPreparation }
    });
    coordinators.push(restored);
    await restored.initialize();
    expect(f.reserve).toHaveBeenCalledWith(expect.objectContaining({ kind: 'codex' }), 'recovery');
    expect(resolve).not.toHaveBeenCalled();
    expect(f.startAutomaticUpdate).toHaveBeenCalledOnce();
  });

  // confirm the current host package grammar groups wrapper consumers and fails opaque updaters closed
  it('recognizes npm package entrypoints without accepting arbitrary updater commands', async () => {
    const programs = new Map([
      ['/tools/bin/codex', '/tools/lib/node_modules/@openai/codex/bin/codex.js'],
      ['/other/bin/omx', '/other/lib/node_modules/oh-my-codex/dist/cli/omx.js']
    ]);
    const settings = {
      codex: adapter('/tools/bin/codex', '/tools/bin/codex update'),
      omx: adapter('/other/bin/omx', '/other/bin/omx update --stable'),
      pi: adapter('/pi', '/pi update')
    };
    const found = await resolveAutomationGroups(settings, async program => programs.get(program));
    expect([...found.keys()]).toEqual(['codex', 'omx']);
    expect(found.get('codex')).toMatchObject({ kinds: ['codex', 'omx'], preservesRunning: false });
    expect(found.get('omx')?.key).toBe(found.get('codex')?.key);
    settings.codex.updates!.run = '/tools/bin/codex update; /other/bin/omx update --stable';
    expect([...(await resolveAutomationGroups(settings, async program => programs.get(program))).keys()]).toEqual(['omx']);
    programs.delete('/tools/bin/codex');
    expect((await resolveAutomationGroups(settings, async program => programs.get(program))).size).toBe(0);
  });

  // defaults and unresolved updater scopes never dispatch version commands
  it('ignores disabled, unsupported and pinned updaters', async () => {
    const disabled = await fixture([codex], false);
    await disabled.create().tick();
    expect(disabled.scopedStatus).not.toHaveBeenCalled();
    const unqualified = await fixture([]);
    await unqualified.create().tick();
    expect(unqualified.scopedStatus).not.toHaveBeenCalled();
    expect(unqualified.startAutomaticUpdate).not.toHaveBeenCalled();
  });

  // cover a working sibling and a disjoint eligible installation
  it('waits for shared holders while admitting a different idle scope', async () => {
    const f = await fixture([codex, claude]);
    const automation = f.create();
    f.inventory.set(codex.key, [codexHolder, omxHolder]);
    await automation.tick();
    expect(f.startAutomaticUpdate).toHaveBeenCalledExactlyOnceWith('claude', expect.any(String), expect.any(Function), expect.any(Function));
    expect(automation.statuses()).toContainEqual({ kind: 'codex', state: 'waiting', reason: 'working' });
    const [, id] = f.startAutomaticUpdate.mock.calls[0]!;
    f.complete('claude', id);
    f.inventory.set(codex.key, [codexHolder, { ...omxHolder, state: 'idle' }]);
    await automation.tick();
    expect(f.startAutomaticUpdate.mock.calls.map(([kind]) => kind)).toEqual(['claude', 'codex']);
  });

  // preserve an original waiting holder and recover only its activation later
  it('persists activation deferral without reinstalling across controller replacement', async () => {
    const f = await fixture([{ ...codex, preservesRunning: true }]);
    f.inventory.set(codex.key, [codexHolder, { ...omxHolder, state: 'question' }]);
    const automation = f.create();
    await automation.tick();
    const [kind, id, check] = f.startAutomaticUpdate.mock.calls[0]!;
    expect(await check()).toBe(true);
    f.complete(kind, id);
    await automation.tick();
    expect(f.activate).toHaveBeenCalledExactlyOnceWith(codexHolder, { kind: 'codex', minimumVersion: '2.1.0' });
    expect(automation.statuses()).toContainEqual({ kind, state: 'activation_pending', reason: 'pending_question' });
    await automation.close();
    const replacement = f.create();
    await replacement.tick();
    expect(f.activate).toHaveBeenCalledTimes(1);
    f.inventory.set(codex.key, [{ ...codexHolder, generation: '2', version: '2.1.0' }, { ...omxHolder, state: 'idle' }]);
    await replacement.tick();
    expect(f.activate).toHaveBeenLastCalledWith({ ...omxHolder, state: 'idle' }, { kind: 'codex', minimumVersion: '2.1.0' });
    expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(1);
    expect(replacement.statuses()).toContainEqual({ kind, state: 'complete' });
  });

  // keep a failed or wrong-version successor visible instead of double-restarting it
  it('requires matching version evidence before accepting a changed holder generation', async () => {
    const f = await fixture([codex]);
    const automation = f.create();
    f.activate.mockResolvedValue(false);
    await automation.tick();
    const [kind, id] = f.startAutomaticUpdate.mock.calls[0]!;
    f.complete(kind, id);
    await automation.tick();
    f.inventory.set(codex.key, [{ ...codexHolder, generation: '2', version: '9.9.9', versionKind: 'omx' }]);
    await automation.tick();
    expect(automation.statuses()).toContainEqual({ kind, state: 'activation_pending', reason: 'restart_deferred' });
    f.inventory.set(codex.key, [{ ...codexHolder, generation: '2', version: '2.0.9', versionKind: 'codex' }]);
    await automation.tick();
    expect(automation.statuses()).toContainEqual({ kind, state: 'activation_pending', reason: 'restart_deferred' });
    f.inventory.set(codex.key, [{ ...codexHolder, generation: '2', version: '2.1.0', versionKind: 'codex' }]);
    await automation.tick();
    expect(automation.statuses()).toContainEqual({ kind, state: 'complete' });
    expect(f.activate).toHaveBeenCalledTimes(1);
    expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(1);
  });

  // compare a replaced alias to its own old version rather than the installed package's number
  it('retains different program floors for shared holders across controller replacement', async () => {
    const f = await fixture([{ ...codex, kind: 'omx' }]);
    const codexSource: AutomationMember = { ...codexHolder, version: '0.179.0' };
    const omxSource: AutomationMember = { ...omxHolder, state: 'idle', version: '0.24.13', versionKind: 'omx' };
    f.inventory.set(codex.key, [codexSource, omxSource]);
    f.activate.mockResolvedValue(false);
    const automation = f.create();
    await automation.tick();
    const [kind, id] = f.startAutomaticUpdate.mock.calls[0]!;
    f.complete(kind, id);
    await automation.tick();
    expect(f.activate.mock.calls).toEqual([
      [codexSource, { kind: 'codex', minimumVersion: '0.179.0' }],
      [omxSource, { kind: 'omx', minimumVersion: '2.1.0' }]
    ]);
    await automation.close();
    const replacement = f.create();
    f.inventory.set(codex.key, [{ ...codexSource, generation: '2', version: '0.180.0' }, { ...omxSource, generation: '2', version: '2.0.9' }]);
    await replacement.tick();
    expect(replacement.statuses()).toContainEqual({ kind, state: 'activation_pending', reason: 'restart_deferred' });
    f.inventory.set(codex.key, [{ ...codexSource, generation: '2', version: '0.180.0' }, { ...omxSource, generation: '2', version: '2.1.0' }]);
    await replacement.tick();
    expect(replacement.statuses()).toContainEqual({ kind, state: 'complete' });
    expect(f.activate).toHaveBeenCalledTimes(2);
    expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(1);
  });

  // unknown source versions cannot be inferred from a replacement after the process has changed
  it('defers restart and completion when original program version evidence is absent', async () => {
    const f = await fixture([codex]);
    const automation = f.create();
    f.inventory.set(codex.key, [{ ...codexHolder, version: undefined, versionKind: undefined }]);
    await automation.tick();
    const [kind, id] = f.startAutomaticUpdate.mock.calls[0]!;
    f.complete(kind, id);
    await automation.tick();
    expect(automation.statuses()).toContainEqual({ kind, state: 'activation_pending', reason: 'restart_deferred' });
    f.inventory.set(codex.key, [{ ...codexHolder, generation: '2', version: '2.1.0' }]);
    await automation.tick();
    expect(automation.statuses()).toContainEqual({ kind, state: 'activation_pending', reason: 'restart_deferred' });
    expect(f.activate).not.toHaveBeenCalled();
  });

  // reject a new occupant immediately before installer handoff and defer unsafe pending requests
  it('rechecks the exact original holder set and idle state before dispatch', async () => {
    const f = await fixture([codex]);
    const automation = f.create();
    f.inventory.set(codex.key, [codexHolder, { ...omxHolder, state: 'question' }]);
    await automation.tick();
    expect(f.startAutomaticUpdate).not.toHaveBeenCalled();
    expect(automation.statuses()).toContainEqual({ kind: 'codex', state: 'waiting', reason: 'pending_question' });
    f.inventory.set(codex.key, [codexHolder]);
    await automation.tick();
    const [, , check] = f.startAutomaticUpdate.mock.calls[0]!;
    expect(await check()).toBe(true);
    f.inventory.set(codex.key, [{ ...codexHolder, generation: '2' }]);
    expect(await check()).toBe(false);
    f.inventory.set(codex.key, [codexHolder]);
    f.disable();
    expect(await check()).toBe(false);
  });

  // reconstruct a possibly running installer fence even when the setting is now off
  it('observes only an existing installer on disabled recovery and leaves activation durable', async () => {
    const f = await fixture([codex]);
    const first = f.create();
    await first.tick();
    const [kind, id] = f.startAutomaticUpdate.mock.calls[0]!;
    await first.close();
    f.disable();
    const replacement = f.create();
    await replacement.initialize();
    expect(f.reserve).toHaveBeenLastCalledWith(codex, 'recovery');
    expect(f.updateStatus).toHaveBeenLastCalledWith(kind, id);
    expect(replacement.statuses()).toContainEqual({ kind, state: 'installing' });
    f.complete(kind, id);
    await replacement.tick();
    expect(replacement.statuses()).toContainEqual({ kind, state: 'activation_pending' });
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.scopedStatus).toHaveBeenCalledTimes(1);
    expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(1);
  });

  // distinguish a terminal but ambiguous effect from a retriable failed attempt
  it('preserves uncertain settlements without restarting or replaying the installer', async () => {
    const f = await fixture([codex]);
    const automation = f.create();
    await automation.tick();
    const [kind, id] = f.startAutomaticUpdate.mock.calls[0]!;
    f.automaticInstallerOutcome.mockResolvedValue('unknown');
    f.jobs.set(id, { kind, id, state: 'failed', error: 'unconfirmed' });
    await automation.tick();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(1);
    expect(automation.statuses()).toContainEqual({ kind, state: 'uncertain', reason: 'installer_unconfirmed' });
    f.automaticInstallerOutcome.mockResolvedValue('unconfirmed');
    await automation.tick();
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(automation.statuses()).toContainEqual({ kind, state: 'uncertain', reason: 'installer_unconfirmed' });
    await automation.close();
    await f.create().tick();
    expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(1);
    expect(f.activate).not.toHaveBeenCalled();
  });

  // expire a settled failure before evaluating a changed installation scope
  it('keeps a failed scope in backoff, then admits its replacement across controller restart', async () => {
    const groups = [codex];
    const f = await fixture(groups);
    const replacement = { ...codex, key: 'c'.repeat(64) };
    f.inventory.set(replacement.key, []);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(120_000);
    try {
      const first = f.create();
      await first.tick();
      const [kind, oldJob] = f.startAutomaticUpdate.mock.calls[0]!;
      f.jobs.set(oldJob, { kind, id: oldJob, state: 'failed', error: 'failed' });
      await first.tick();
      expect(first.statuses()).toContainEqual({ kind, state: 'failed', reason: 'installer_failed' });

      groups[0] = replacement;
      clock.mockReturnValue(179_999);
      await first.tick();
      expect(first.statuses()).toContainEqual({ kind, state: 'deferred', reason: 'scope_changed' });
      expect(f.startAutomaticUpdate).toHaveBeenCalledOnce();
      expect(f.scopedStatus).toHaveBeenCalledOnce();
      await first.close();

      clock.mockReturnValue(180_000);
      await f.create().tick();
      expect(f.reserve).toHaveBeenLastCalledWith(replacement, 'install');
      expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(2);
      const [, newJob] = f.startAutomaticUpdate.mock.calls[1]!;
      expect(newJob).not.toBe(oldJob);
      const journal = JSON.parse(await readFile(join(f.checkout, '.data', 'agent-updates', 'automatic.json'), 'utf8'));
      expect(journal).toEqual([expect.objectContaining({ group: replacement, job: newJob, state: 'installing' })]);
    } finally { clock.mockRestore(); }
  });

  // preserve an old root's deferred activation without blocking a proved disjoint update
  it('admits a newer same-kind installation despite disjoint activation pending', async () => {
    const old = { ...codex, installationRoots: ['1'.repeat(64)] };
    const replacement = { ...codex, key: 'b'.repeat(64), installationRoots: ['2'.repeat(64)] };
    const groups = [old];
    const f = await fixture(groups);
    f.inventory.set(old.key, [{ ...codexHolder, installationRoots: old.installationRoots }]);
    f.inventory.set(replacement.key, []);
    const automation = f.create();
    await automation.tick();
    const [kind, original] = f.startAutomaticUpdate.mock.calls[0]!;
    f.complete(kind, original);
    f.activate.mockResolvedValue(false);
    await automation.tick();
    expect(automation.statuses()).toContainEqual({ kind, state: 'activation_pending', reason: 'restart_deferred' });
    groups[0] = replacement;
    f.scopedStatus.mockResolvedValueOnce({ kind, currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true });
    await automation.close();
    await f.create().tick();
    expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(2);
    const journal = JSON.parse(await readFile(join(f.checkout, '.data', 'agent-updates', 'automatic.json'), 'utf8'));
    expect(journal).toEqual([
      expect.objectContaining({ group: old, job: original, state: 'activation_pending' }),
      expect.objectContaining({ group: replacement, state: 'installing' })
    ]);
  });

  // recover a crash after the coordinator journal but before service admission
  it('cancels a never-admitted intent without running a host command or replaying the install', async () => {
    const f = await fixture([codex]);
    const config = testConfig({ agentsAutoUpdate: true, adapters: { codex: adapter('/bin/codex', 'update') } });
    const runner = vi.fn(async () => ({ code: 0, output: '1.0.0' }));
    const updates = new AgentUpdateService(config, f.checkout, runner, f.checkout);
    f.cancelAutomaticPreparation.mockImplementation(async (kind, id, missing) => await updates.cancelAutomaticPreparation(kind, id, missing));
    f.startAutomaticUpdate.mockRejectedValueOnce(new Error('controller stopped before durable admission'));
    const first = f.create();
    await first.tick();
    const [kind, id] = f.startAutomaticUpdate.mock.calls[0]!;
    expect(await new AgentUpdateJobStore(f.checkout).read(id)).toBeUndefined();
    await first.close();
    const replacement = f.create();
    await replacement.tick();
    expect(f.cancelAutomaticPreparation).toHaveBeenCalledExactlyOnceWith(kind, id, true);
    expect(await new AgentUpdateJobStore(f.checkout).read(id)).toMatchObject({ state: 'failed', preparationCancelled: true });
    expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(1);
    expect(f.release).toHaveBeenCalledTimes(2);
    expect(runner).not.toHaveBeenCalled();
  });

  // retry a transient recovery failure even after the journal recorded possible dispatch
  it('retries cancellation of an admitted intent whose service preflight was still prepared', async () => {
    const f = await fixture([codex]);
    const config = testConfig({ agentsAutoUpdate: true, adapters: { codex: adapter('/bin/codex', 'update') } });
    const runner = vi.fn(async () => ({ code: 0, output: '1.0.0' }));
    const updates = new AgentUpdateService(config, f.checkout, runner, f.checkout);
    f.updateStatus.mockImplementation(async (kind, id) => await updates.updateStatus(kind, id));
    f.cancelAutomaticPreparation.mockImplementation(async (kind, id, missing) => await updates.cancelAutomaticPreparation(kind, id, missing));
    f.startAutomaticUpdate.mockImplementationOnce(async (kind, id, check, admit) => await updates.startAutomaticUpdate(kind, id, check, async () => {
      // lose this controller after journal admission but before service permit consumption
      await admit();
      throw new Error('controller stopped before service permit');
    }));
    const first = f.create();
    await first.tick();
    const [kind, id] = f.startAutomaticUpdate.mock.calls[0]!;
    expect(await new AgentUpdateJobStore(f.checkout).read(id)).toMatchObject({ state: 'running', automaticPrepared: true });
    await first.close();
    f.cancelAutomaticPreparation.mockRejectedValueOnce(new Error('temporary lock contention'));
    const replacement = f.create();
    await replacement.initialize();
    expect(f.release).toHaveBeenCalledTimes(1);
    await replacement.tick();
    expect(f.cancelAutomaticPreparation.mock.calls).toEqual([[kind, id, false], [kind, id, false]]);
    expect(await new AgentUpdateJobStore(f.checkout).read(id)).toMatchObject({ state: 'failed', preparationCancelled: true });
    expect(f.release).toHaveBeenCalledTimes(2);
    expect(f.startAutomaticUpdate).toHaveBeenCalledTimes(1);
    expect(runner).not.toHaveBeenCalled();
  });

  // stop an exact staged service job before the old controller publishes its permit
  it('cancels staged admission atomically and refuses to infer cancellation of a possible effect', async () => {
    const checkout = await fixtureDirectory();
    const config = testConfig({ agentsAutoUpdate: true, adapters: { codex: adapter('/bin/codex', 'update') } });
    const runner = vi.fn(async () => ({ code: 0, output: '1.0.0' }));
    const first = new AgentUpdateService(config, checkout, runner, checkout);
    const observer = new AgentUpdateService(config, checkout, runner, checkout);
    const id = 'a'.repeat(24);
    const absent = 'b'.repeat(24);
    let grant = (_allowed: boolean) => {};
    const waiting = new Promise<boolean>(resolve => { grant = resolve; });
    const admit = vi.fn(async () => await waiting);
    const starting = first.startAutomaticUpdate('codex', id, async () => true, admit);
    try {
      await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
      expect(await observer.cancelAutomaticPreparation('codex', absent, false)).toBe(false);
      await writeFile(join(checkout, '.data', 'agent-updates', 'jobs', `${absent}.installer.out.tmp`), 'possible effect', { mode: 0o600 });
      expect(await observer.cancelAutomaticPreparation('codex', absent, true)).toBe(false);
      expect(await observer.cancelAutomaticPreparation('codex', id, false)).toBe(true);
    } finally { grant(true); }
    expect(await starting).toEqual({ outcome: 'unavailable' });
    expect(runner).not.toHaveBeenCalled();
  });

  // older holders may identify the updated program without its newly introduced version telemetry
  it('uses the verified installed floor for a same-program holder without a prior version', async () => {
    const f = await fixture([{ ...codex, kind: 'omx' }]);
    const source: AutomationMember = { ...omxHolder, state: 'idle', version: undefined, versionKind: 'omx' };
    f.inventory.set(codex.key, [source]);
    const automation = f.create();
    await automation.tick();
    const [kind, id] = f.startAutomaticUpdate.mock.calls[0]!;
    f.complete(kind, id);
    await automation.tick();
    expect(f.activate).toHaveBeenCalledExactlyOnceWith(source, { kind: 'omx', minimumVersion: '2.1.0' });
  });

  // check the real installer service refuses to hand off after a stale reservation
  it('runs the automatic reservation guard before the existing service dispatches an installer', async () => {
    const checkout = await fixtureDirectory();
    const runner = vi.fn(async (command: string) => ({ code: 0, output: command === 'current' ? '1.0.0' : '2.0.0' }));
    const config = testConfig({ agentsAutoUpdate: true, adapters: { codex: adapter('/bin/codex', 'update') } });
    const updates = new AgentUpdateService(config, checkout, runner, checkout);
    const id = 'f'.repeat(24);
    const check = vi.fn(async () => false);
    let grant = (_allowed: boolean) => {};
    const waiting = new Promise<boolean>(resolve => { grant = resolve; });
    const admit = vi.fn(async () => await waiting);
    const starting = updates.startAutomaticUpdate('codex', id, check, admit);
    try {
      await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
      // observing the prepared job cannot consume the future preflight owner slot
      expect(await updates.updateStatus('codex', id)).toMatchObject({ id, state: 'running' });
      expect(runner).not.toHaveBeenCalled();
    } finally { grant(true); }
    expect((await starting).outcome).toBe('started');
    await vi.waitFor(async () => { expect((await updates.updateStatus('codex', id))?.state).toBe('failed'); });
    expect(check).toHaveBeenCalledOnce();
    expect(runner.mock.calls.map(([command]) => command)).toEqual(['current', 'latest']);
    expect(await updates.automaticInstallerOutcome(id)).toBe('settled');
  });
});


// exercise production scheduling ownership without starting a host updater
it('initializes and ticks managed enrollment while excluding its raw omx updater', async () => {
  const checkout = await fixtureDirectory();
  const omx = adapter('/managed/current/lib/node_modules/oh-my-codex/dist/cli/omx.js', 'must-not-run');
  omx.updates = { ...omx.updates!, managedOmx: { preparedRoot: '/prepared', root: '/managed', node: '/usr/bin/node' } };
  const managedOmx = { initialize: vi.fn(async () => undefined), tick: vi.fn(async () => undefined),
    statuses: () => [{ kind: 'omx' as const, state: 'activation_pending' as const }], close: vi.fn(async () => undefined) };
  const scopedStatus = vi.fn();
  const automation = new AgentUpdateAutomation({ checkout, adapters: { omx }, enabled: () => true, managedOmx,
    updates: { scopedStatus, updateStatus: async () => undefined }, reserve: async () => undefined });
  coordinators.push(automation);
  await automation.initialize();
  expect(managedOmx.initialize).toHaveBeenCalledOnce();
  expect(managedOmx.tick).not.toHaveBeenCalled();
  await automation.tick();
  await automation.tick();
  expect(managedOmx.tick).toHaveBeenCalledTimes(2);
  expect(scopedStatus).not.toHaveBeenCalled();
  expect(automation.statuses()).toEqual([{ kind: 'omx', state: 'activation_pending' }]);
  await automation.close();
  expect(managedOmx.close).toHaveBeenCalledOnce();
});
