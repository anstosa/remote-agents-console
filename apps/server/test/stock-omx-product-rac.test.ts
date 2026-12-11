import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmod, lstat, mkdir, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { NativeCodexComposition } from '../src/transports/native-codex-runtime.js';
import type { StockOmxRuntimeComposition } from '../src/transports/stock-omx-runtime.js';
import type { StockOmxConversationRecord } from '../src/transports/stock-omx-conversation-store.js';
import { stockOmxOwnerReceiptDigest, type StockOmxWorkflowCancelQualification } from '../src/transports/stock-omx-provider.js';
import {
  disposableProductConfig,
  disposableProductOwnerRootPrefix,
  disposableProductOperatorRoutes,
  requiredCompiledProductFiles,
  qualifyWorkflowCancel,
  selectStockOmxProductRuntime,
  validateDisposableProductEnvironment,
  type DisposableScopeObservation,
} from './helpers/stock-omx-product-rac.js';

const roots: string[] = [];

type Fixture = Readonly<{
  root: string;
  env: NodeJS.ProcessEnv;
  observation: DisposableScopeObservation;
}>;

// stage only inert files needed by the offline guard contract
async function fixture(): Promise<Fixture> {
  const root = `/tmp/s-${randomBytes(6).toString('hex')}`;
  roots.push(root);
  const checkout = join(root, 'rac');
  const compiled = join(checkout, 'apps/server/dist');
  const directories = [root, checkout, join(root, 'home'), join(root, 'codex'), join(root, 'work'), join(root, 'evidence'), join(root, 'auth'),
    join(root, 'tmp'), join(root, 'tmux'), join(checkout, '.data')];
  // all writable roots match the harness's owner-only requirement
  for (const directory of directories) await mkdir(directory, { recursive: true, mode: 0o700 });
  // compiled artifacts are inert regular files for path validation only
  for (const relative of requiredCompiledProductFiles) {
    const path = join(compiled, relative);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, `fixture:${relative}`, { mode: 0o600 });
  }
  // the staged checkout includes only the fixed stopper and browser entrypoint extras
  for (const relative of ['scripts/stock-omx-bootstrap-stop.py', 'apps/web/dist/index.html']) {
    const path = join(checkout, relative);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, `fixture:${relative}`, { mode: 0o600 });
  }
  const bin = join(root, 'bin');
  await mkdir(bin, { mode: 0o700 });
  const programs = { codex: join(bin, 'codex'), omx: join(bin, 'omx'), tmux: join(bin, 'tmux') };
  // executable fixtures contain no command selected by the product harness
  for (const path of Object.values(programs)) {
    await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await chmod(path, 0o700);
  }
  const namespaces = { pid: 'pid:[11]', net: 'net:[12]', mnt: 'mnt:[13]', ipc: 'ipc:[14]' };
  const outer = { pid: 'pid:[1]', net: 'net:[2]', mnt: 'mnt:[3]', ipc: 'ipc:[4]' };
  const execPath = await realpath(process.execPath);
  const env: NodeJS.ProcessEnv = {
    RAC_STOCK_FIXTURE_ROOT: root,
    RAC_STOCK_FIXTURE_NONCE: 'a'.repeat(32),
    RAC_PROBE_OUTER_NS: JSON.stringify(outer),
    RAC_SERVER_CHECKOUT: checkout,
    RAC_HOST_REPOSITORY: checkout,
    HOME: join(root, 'home'),
    CODEX_HOME: join(root, 'codex'),
    RAC_STOCK_WORKSPACE: join(root, 'work'),
    TMPDIR: join(root, 'tmp'),
    RAC_HOST_TMUX_DIR: join(root, 'tmux'),
    RAC_HOST_TMUX_SOURCE: join(root, 'tmux'),
    RAC_ADAPTER_FILES_DIR: join(checkout, '.data/adapters'),
    RAC_HOST_NODE_BIN: execPath,
    RAC_TMUX_BIN: programs.tmux,
    RAC_STOCK_CODEX_BIN: programs.codex,
    RAC_STOCK_OMX_BIN: programs.omx,
  };
  return { root, env, observation: { cwd: root, uid: process.getuid!(), execPath, namespaces } };
}

afterEach(async () => {
  // remove only paths created by this offline test
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('disposable stock OMX product harness', () => {
  it('accepts only a private compiled-product mapping and keeps the stock launch choice inert', async () => {
    const prepared = await fixture();
    prepared.env.RAC_STOCK_PRODUCT_MODEL = 'gpt-fixture';
    prepared.env.RAC_STOCK_PRODUCT_EFFORT = 'high';

    const scope = await validateDisposableProductEnvironment(prepared.env, prepared.observation);
    const config = disposableProductConfig(scope, 43210);

    expect(scope).toMatchObject({ root: prepared.root, bootMode: 'initial', model: { model: 'gpt-fixture', effort: 'high' } });
    expect(scope.tmuxSocket).toBe(join(prepared.root, 'tmux/default'));
    expect(disposableProductOwnerRootPrefix(scope)).toBe(join(prepared.root, 'rac/.data/structured/stock-omx-conversations/stock-omx-roots/'));
    expect(config.defaultAgent).toBe('omx');
    expect(config.adapters.omx).toMatchObject({ program: join(prepared.root, 'bin/omx'), env: {
      HOME: join(prepared.root, 'home'), CODEX_HOME: join(prepared.root, 'codex'),
      OMX_AUTO_UPDATE: '0', OMX_NOTIFY_FALLBACK: '0', OMX_HOOK_DERIVED_SIGNALS: '0',
    }, allowedModels: [{ model: 'gpt-fixture', effort: 'high' }] });
    expect(config.adapters.codex?.env).not.toHaveProperty('OMX_NOTIFY_FALLBACK');
    expect(config.projects).toEqual([]);
    expect(disposableProductOperatorRoutes).toEqual({
      launch: '/api/agents/launch', prompt: '/api/agents/:id/prompt', question: '/api/agents/:id/question',
      reconnect: '/api/agents/:id/reconnect-holder', close: '/api/agents/:id',
    });
  });

  it('rejects shared namespaces, inherited credentials and incomplete compiled closures', async () => {
    const shared = await fixture();
    const outer = JSON.parse(shared.env.RAC_PROBE_OUTER_NS!) as Record<string, string>;
    const sharedObservation = { ...shared.observation, namespaces: { ...shared.observation.namespaces, net: outer.net! } };
    await expect(validateDisposableProductEnvironment(shared.env, sharedObservation)).rejects.toThrow('required namespace was not isolated');

    const credentialed = await fixture();
    credentialed.env.OPENAI_API_KEY = 'not-admitted';
    await expect(validateDisposableProductEnvironment(credentialed.env, credentialed.observation)).rejects.toThrow('credential or runtime identity is forbidden');

    const redirected = await fixture();
    redirected.env.RAC_DISPATCHES_FILE = '/shared/dispatches.json';
    await expect(validateDisposableProductEnvironment(redirected.env, redirected.observation)).rejects.toThrow('environment override is forbidden');

    const incomplete = await fixture();
    await rm(join(incomplete.root, 'rac/apps/server/dist/transports/stock-omx-owner.js'));
    await expect(validateDisposableProductEnvironment(incomplete.env, incomplete.observation)).rejects.toThrow(/stock-omx-owner\.js/u);
  });

  it('selects the independently built provider and hook trust without a fallback', () => {
    const provider = { provider: true };
    const hookTrust = { hooks: true };
    const direct = { compatibility: { direct: true }, journal: { direct: true }, verifyChild: async () => true, verifyRuntime: async () => true } as unknown as NativeCodexComposition;
    const stock = { provider, hookTrust } as unknown as StockOmxRuntimeComposition;

    const selected = selectStockOmxProductRuntime(direct, stock);

    expect(selected.stockOmx).toBe(provider);
    expect(selected.stockOmxHookTrust).toBe(hookTrust);
    expect(selected.compatibility).toBe(direct.compatibility);
    expect(() => selectStockOmxProductRuntime(undefined, stock)).toThrow('product runtime is unavailable');
    expect(() => selectStockOmxProductRuntime(direct, undefined)).toThrow('product runtime is unavailable');
  });

  // no initial, uncontained or no-model sandbox run may acquire this new fixture callback
  it('admits workflow cancellation only in the private contained recovery with the existing proxy', async () => {
    const prepared = await fixture();
    Object.assign(prepared.env, { RAC_STOCK_PRODUCT_WORKFLOW_CANCEL: '1', RAC_STOCK_PRODUCT_BOOT_MODE: 'recover', RAC_STOCK_PRODUCT_CONTAINED: '1', RAC_STOCK_PRODUCT_PROXY: 'http://127.0.0.1:12345' });
    expect(await validateDisposableProductEnvironment(prepared.env, prepared.observation)).toMatchObject({ workflowCancel: true, bootMode: 'recover', containedLaunches: true });
    // invalid flags cannot fall through to another test mode
    for (const patch of [
      { RAC_STOCK_PRODUCT_WORKFLOW_CANCEL: 'yes' }, { RAC_STOCK_PRODUCT_BOOT_MODE: 'initial' },
      { RAC_STOCK_PRODUCT_CONTAINED: undefined }, { RAC_STOCK_PRODUCT_PROXY: undefined }, { RAC_STOCK_PRODUCT_SANDBOX_PROBE: '1' },
    ]) {
      await expect(validateDisposableProductEnvironment({ ...prepared.env, ...patch }, prepared.observation)).rejects.toThrow(/scope is invalid/u);
    }
  });
});

const interruptedTurn = '12345678-1234-1234-1234-123456789001';
const nativeThread = '12345678-1234-1234-1234-123456789002';
const rootId = 'root-12345678-1234-1234-1234-123456789003';
const omxSession = 'session-fixture';
const completion = '2026-12-10T01:00:00.000Z';

// use inert files to simulate the exact same-inode stock cancellation transaction
async function workflowFixture() {
  const prepared = await fixture();
  Object.assign(prepared.env, { RAC_STOCK_PRODUCT_WORKFLOW_CANCEL: '1', RAC_STOCK_PRODUCT_BOOT_MODE: 'recover', RAC_STOCK_PRODUCT_CONTAINED: '1', RAC_STOCK_PRODUCT_PROXY: 'http://127.0.0.1:12345' });
  const scope = await validateDisposableProductEnvironment(prepared.env, prepared.observation);
  const rootPath = disposableProductOwnerRootPrefix(scope) + rootId;
  const dir = join(rootPath, '.omx/state/sessions', omxSession);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const meta = await lstat(rootPath, { bigint: true });
  const owner = { ownerId: omxSession, lineageToken: 'fixture-lineage', threadId: nativeThread, turnId: 'initial-turn', wrapper: { uid: prepared.observation.uid }, containment: {} } as unknown as NonNullable<StockOmxConversationRecord['owner']>;
  const record = { phase: 'committed', preparedAgentId: 'agent-a', rootId, rootPath, threadId: nativeThread,
    rootIdentity: { device: String(meta.dev), inode: String(meta.ino), uid: prepared.observation.uid }, owner } as StockOmxConversationRecord;
  const modePath = join(dir, 'deep-interview-state.json');
  const skillPath = join(dir, 'skill-active-state.json');
  const hudPath = join(dir, 'hud-state.json');
  const pointerPath = join(rootPath, '.omx/state/session.json');
  const requestPath = join(scope.evidence, 'product-workflow-cancel-request.json');
  const claimPath = join(scope.evidence, 'product-workflow-cancel-claimed.json');
  const resultPath = join(scope.evidence, 'product-workflow-cancel-result.json');
  const identity = { session_id: omxSession, thread_id: nativeThread, owner_codex_session_id: nativeThread, turn_id: interruptedTurn };
  const mode = { ...identity, active: true, mode: 'deep-interview', current_phase: 'intent-first' };
  const entry = { ...identity, skill: 'deep-interview', active: true, phase: 'intent-first' };
  const skill = { ...entry, keyword: '$deep-interview', source: 'keyword-detector', initialized_mode: 'deep-interview', initialized_state_path: `.omx/state/sessions/${omxSession}/deep-interview-state.json`, active_skills: [entry] };
  const pointer = { session_id: omxSession, native_session_id: nativeThread, launch_lineage_token: owner.lineageToken };
  const request = { schema: 'rac-stock-omx-product-workflow-cancel/v1', agentId: 'agent-a', threadId: nativeThread, ownerReceiptSha256: stockOmxOwnerReceiptDigest(owner), expectedTurnId: interruptedTurn };
  // these files are created solely inside the current offline fixture
  const json = async (path: string, value: unknown): Promise<void> => { await writeFile(path, JSON.stringify(value), { mode: 0o600 }); };
  for (const [path, value] of [[modePath, mode], [skillPath, skill], [hudPath, { active: false }], [pointerPath, pointer], [requestPath, request]] as const) await json(path, value);
  const terminalMode = { ...mode, active: false, current_phase: 'cancelled', completed_at: completion, last_turn_at: completion };
  const terminalSkill = { ...skill, active: false, current_phase: 'cancelled', phase: 'cancelled', completed_at: completion, last_turn_at: completion, active_skills: [{ ...entry, active: false, phase: 'cancelled' }] };
  const result = { status: 'passed', category: 'exact-stock-cancel', exitCode: 0 } as const;
  const cancel = vi.fn<StockOmxWorkflowCancelQualification['driver']['cancel']>(async (turn, verifyFrozenState) => {
    expect(turn).toBe(interruptedTurn);
    expect(await verifyFrozenState()).toBe(true);
    await json(modePath, terminalMode);
    await json(skillPath, terminalSkill);
    return result;
  });
  const snapshot = vi.fn(async () => ({ records: [record] }));
  const stock = { store: { snapshot } } as unknown as StockOmxRuntimeComposition;
  const context: StockOmxWorkflowCancelQualification = { agentId: request.agentId, threadId: request.threadId, ownerReceiptSha256: request.ownerReceiptSha256, driver: { threadId: nativeThread, cancel } };
  // use the real private callback with a mock transport and canonical temporary files
  const qualify = async () => await qualifyWorkflowCancel(scope, prepared.observation.uid, context, stock, () => false);
  return { qualify, cancel, json, mode, skill, pointer, request, terminalMode, terminalSkill, modePath, skillPath, hudPath, pointerPath,
    requestPath, claimPath, resultPath, record, snapshot, result };
}

describe('private retained stock OMX workflow cancellation proof', () => {
  // observed inodes stay allocated until qualification settles on either outcome
  it.each([false, true])('pins state during cancellation and releases descriptors after refusal=%s', async refused => {
    const f = await workflowFixture();
    const paths = [f.modePath, f.skillPath, f.hudPath, f.pointerPath, f.requestPath, f.claimPath];
    // observe actual kernel descriptor lifetimes rather than mocking file identity
    const pinnedPaths = async (): Promise<string[]> => {
      const links = await Promise.all((await readdir('/proc/self/fd')).map(async fd => {
        try { return await readlink(`/proc/self/fd/${fd}`); } catch (error) {
          // the directory reader may close its own transient descriptor before readlink
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
          throw error;
        }
      }));
      return links.filter(path => paths.includes(path)).sort();
    };
    const cancel = f.cancel.getMockImplementation()!;
    // the native command can observe every pinned state identity before changing bytes
    f.cancel.mockImplementation(async (turn, verifyFrozenState) => {
      expect(await pinnedPaths()).toEqual([...paths].sort());
      // a native failure still releases the complete bounded descriptor set
      if (refused) throw new Error('native cancellation failed');
      return await cancel(turn, verifyFrozenState);
    });
    // both success and refusal must finish without retaining fixture descriptors
    if (refused) await expect(f.qualify()).rejects.toThrow('native cancellation failed');
    else await f.qualify();
    expect(await pinnedPaths()).toEqual([]);
  });

  it('preserves the exact state files, records only fingerprints and consumes one durable claim', async () => {
    const f = await workflowFixture();
    const before = await lstat(f.modePath);
    await f.qualify();
    expect(f.cancel).toHaveBeenCalledOnce();
    expect((await lstat(f.modePath)).ino).toBe(before.ino);
    expect(JSON.parse(await readFile(f.claimPath, 'utf8'))).toEqual(f.request);
    const result = JSON.parse(await readFile(f.resultPath, 'utf8'));
    expect(result).toMatchObject({ ...f.request, result: { ...f.result, stateFilesPreserved: true,
      modeBeforeSha256: expect.stringMatching(/^[a-f0-9]{64}$/u), modeAfterSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      skillBeforeSha256: expect.stringMatching(/^[a-f0-9]{64}$/u), skillAfterSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) } });
    await expect(f.qualify()).rejects.toThrow();
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(f.resultPath, 'utf8'))).toEqual(result);
  });

  it.each(['foreign-thread', 'wrong-turn', 'foreign-skill-entry', 'other-active-mode', 'wrong-pointer', 'extra-command', 'prior-claim', 'prior-result', 'symlink'])('refuses an invalid or previously claimed workflow (%s)', async failure => {
    const f = await workflowFixture();
    // each deliberately invalid fixture must fail before the one fixed native call
    switch (failure) {
      case 'foreign-thread': await f.json(f.modePath, { ...f.mode, thread_id: 'other' }); break;
      case 'wrong-turn': await f.json(f.modePath, { ...f.mode, turn_id: 'other' }); break;
      case 'foreign-skill-entry': await f.json(f.skillPath, { ...f.skill, active_skills: [...f.skill.active_skills, { skill: 'other', active: true }] }); break;
      case 'other-active-mode': await f.json(f.hudPath, { active: true }); break;
      case 'wrong-pointer': await f.json(f.pointerPath, { ...f.pointer, native_session_id: 'other' }); break;
      case 'extra-command': await f.json(f.requestPath, { ...f.request, command: ['arbitrary'] }); break;
      case 'prior-claim': await f.json(f.claimPath, f.request); break;
      case 'prior-result': await f.json(f.resultPath, { status: 'failed' }); break;
      case 'symlink': await rm(f.modePath); await symlink(f.skillPath, f.modePath); break;
    }
    await expect(f.qualify()).rejects.toThrow();
    expect(f.cancel).not.toHaveBeenCalled();
  });

  it('requires the final before-state snapshot to remain unchanged', async () => {
    const f = await workflowFixture();
    f.cancel.mockImplementation(async (_turn, verifyFrozenState) => {
      // simulate state drift between initially checked files and native dispatch
      await f.json(f.hudPath, { active: false, changed: true });
      await verifyFrozenState();
      throw new Error('unreachable');
    });
    await expect(f.qualify()).rejects.toThrow();
    expect(JSON.parse(await readFile(f.resultPath, 'utf8'))).toMatchObject({ status: 'refused' });
    expect(JSON.parse(await readFile(f.modePath, 'utf8'))).toEqual(f.mode);
  });

  it.each(['stale-after', 'changed-inactive', 'replaced-mode', 'owner-changed', 'native-refusal'])('cannot publish success on unproved post-command state (%s)', async failure => {
    const f = await workflowFixture();
    f.cancel.mockImplementation(async (_turn, verifyFrozenState) => {
      expect(await verifyFrozenState()).toBe(true);
      // the command result alone never establishes a successful cancellation
      if (failure === 'native-refusal') return { status: 'failed', category: 'timeout' };
      if (failure === 'replaced-mode') await rm(f.modePath);
      await f.json(f.modePath, f.terminalMode);
      // missing skill transition or changed unrelated state is a refused result
      if (failure !== 'stale-after') await f.json(f.skillPath, f.terminalSkill);
      if (failure === 'changed-inactive') await f.json(f.hudPath, { active: false, changed: true });
      if (failure === 'owner-changed') f.snapshot.mockResolvedValue({ records: [{ ...f.record, generation: 2 }] });
      return f.result;
    });
    await expect(f.qualify()).rejects.toThrow();
    const recorded = JSON.parse(await readFile(f.resultPath, 'utf8'));
    expect(recorded.result?.status).not.toBe('passed');
    await expect(f.qualify()).rejects.toThrow();
    expect(f.cancel).toHaveBeenCalledOnce();
  });
});
