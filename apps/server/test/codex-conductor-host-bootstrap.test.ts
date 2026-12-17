import { codexConductorQuestionReplyFields } from '../src/transports/codex-conductor-operator-permits.js';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectCodexConductorChannel } from '../src/transports/codex-conductor-channel.js';
import { attestCodexConductorControlPeer } from '../src/transports/codex-conductor-control-socket.js';
import { cancelCodexConductorHostBootstrap, prepareCodexConductorHostBootstrap, startCodexConductorHostBootstrap, type CodexConductorBootstrapDescriptor,
  type CodexConductorBootstrapPreparation, type CodexConductorBootstrapPublication,
  type CodexConductorHostBootstrapAdmission, type CodexConductorHostBootstrapBinding } from '../src/transports/codex-conductor-host-bootstrap.js';
import { codexConductorCatalogFingerprint, startCodexConductorHostHolder } from '../src/transports/codex-conductor-holder.js';

vi.mock('../src/transports/codex-conductor-holder.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/transports/codex-conductor-holder.js')>();
  return { ...actual, startCodexConductorHostHolder: vi.fn(actual.startCodexConductorHostHolder) };
});

const start = vi.mocked(startCodexConductorHostHolder);
const syntheticKey = Buffer.alloc(32, 73);
const optIn = process.env.RAC_CODEX_CONDUCTOR_RUNTIME_CANDIDATE;
const selected = Object.freeze({ ownerAgentId: 'synthetic-owner', placeId: 'fixture:/synthetic-place', projectId: 'synthetic-project', holderId: 'synthetic-holder', generation: 'synthetic-generation' });
const declarations = [{ type: 'namespace', name: 'rac', description: 'Synthetic tool catalog only.',
  tools: [{ type: 'function', name: 'list_agents', description: 'Read synthetic agents.', inputSchema: { type: 'object', additionalProperties: false } }] }];
const cleanup: Array<() => Promise<void>> = [];

// optional selected native test explicitly restores the actual host holder factory
beforeEach(() => { start.mockReset(); });
// retire only exact fixture-owned host sockets and scratch directories
afterEach(async () => { for (const finish of cleanup.splice(0).reverse()) await finish(); });

// pin only the synthetic test file identity, not a user profile or live credential
async function identity(path: string) {
  const entry = await lstat(path, { bigint: true });
  return { device: String(entry.dev), inode: String(entry.ino), uid: Number(entry.uid) };
}

// compute exact binary bytes without buffering a candidate executable
async function fingerprint(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 1024 * 1024 * 1024) throw new Error('Synthetic program unavailable');
  const hash = createHash('sha256');
  // no executable is executed to derive its fingerprint
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { path, ...await identity(path), sha256: hash.digest('hex') };
}

// fixed application and operator trust fixture; grants are test observations, not production admission
function authority(): CodexConductorHostBootstrapAdmission {
  return { prepared: () => true, release: () => true, observation: () => true, activation: () => true,
    // library fixtures still use a real kernel peer rather than a copied proof object
    controllerPeer: (socket, holder, signal) => attestCodexConductorControlPeer(socket, holder.owner, signal),
    // only these isolated fixture transitions use test authority instead of a production admission head
    controllerAdmission: { observe: () => true, activate: () => true, detach: () => true },
    settlementSource: () => undefined, nativeSettlement: () => true,
    // the test transaction borrows only one synchronous native enqueue
    nativeWrite: (_request, enqueue) => { enqueue(); return true; },
    retirement: (_birth, observation) => observation === syntheticStop, revoke: () => undefined };
}

const syntheticStop = Object.freeze({ exactOwnedFixtureStop: true });

// allocate all authored and mutable inputs as disjoint private synthetic sources
async function fixture(actualBinary?: string) {
  const root = await mkdtemp('/tmp/rac-host-boot-');
  cleanup.push(async () => { await rm(root, { recursive: true, force: true }); });
  // exact private paths retain their actual inode through bootstrap and staging
  const dir = async (name: string) => { const path = join(root, name); await mkdir(path, { mode: 0o700 }); return { path, ...await identity(path) }; };
  const bootstrap = await dir('bootstrap');
  const holderDirectory = await dir('holder');
  const permitDirectory = await dir('permits');
  const cwd = await dir('workspace');
  const homeSource = await dir('home');
  const tempSource = await dir('scratch');
  const credentialDirectory = await dir('fake-credential-directory');
  await writeFile(join(credentialDirectory.path, 'sentinel'), 'not a credential', { mode: 0o600, flag: 'wx' });
  // never pass this fixture's ordinary temporary path as a trusted profile
  const file = async (name: string, content: string) => {
    const path = join(root, name);
    await writeFile(path, content, { mode: 0o600, flag: 'wx' });
    const { uid: _uid, ...fileIdentity } = await identity(path);
    return { path, ...fileIdentity, sha256: createHash('sha256').update(content).digest('hex') };
  };
  const program = actualBinary === undefined ? await file('not-executed', 'synthetic executable placeholder')
    : await fingerprint(await realpath(actualBinary)).then(({ uid: _uid, ...value }) => value);
  const config = await file('config', `model = "rac-bootstrap-fixture"
model_provider = "fixture"
default_permissions = "rac-conductor"
approval_policy = "never"
allow_login_shell = false
project_doc_max_bytes = 0
check_for_update_on_startup = false
web_search = "disabled"
[analytics]
enabled = false
[feedback]
enabled = false
[agents]
enabled = false
[cloud.skills]
enabled = false
[model_providers.fixture]
name = "Synthetic bootstrap only"
base_url = "https://127.0.0.1:9/v1"
wire_api = "responses"
requires_openai_auth = false
[permissions.rac-conductor.filesystem]
":root" = "read"
"/proc" = "deny"
"/role/home" = "deny"
"${cwd.path}" = "write"
[permissions.rac-conductor.network]
enabled = false
`);
  const requirements = await file('requirements', '');
  const egress = await file('egress', JSON.stringify({ schema: 'codex-application-egress/v1', origins: [] }));
  const descriptor: CodexConductorBootstrapDescriptor = { schema: 'rac-codex-conductor-host-bootstrap/v1', scope: selected,
    holderDirectory, permitDirectory, containment: { program, config, requirements, egress, cwd, homeSource, tempSource,
      credentialDirectory, network: 'private-fixture', readOnlyPaths: [], hiddenPaths: [] },
    selection: { kind: 'start', model: 'rac-bootstrap-fixture', modelProvider: 'fixture', developerInstructions: 'Synthetic bootstrap only.' },
    approvedCatalog: declarations, qualification: { accountDigest: 'a'.repeat(64), evidenceSha256: 'b'.repeat(64),
      policySha256: 'c'.repeat(64), catalogSha256: codexConductorCatalogFingerprint(declarations) } };
  // fixtures model a separate trusted no-predecessor-view observation
  const publish = async (override: Partial<CodexConductorBootstrapPreparation> = {}) => {
    const result = await prepareCodexConductorHostBootstrap({ descriptor, directory: bootstrap, derivedKey: syntheticKey, answerKey: Buffer.alloc(32, 91),
      proveLocation: () => ({ current: () => true }), ...override });
    if (result !== undefined) cleanup.push(async () => { cancelCodexConductorHostBootstrap(result); });
    return result;
  };
  return { root, descriptor, bootstrap, publish };
}

// exercise the exact parser used by production host confirmation, including prototype-like native field names
describe('Codex Conductor host bootstrap', () => {
  // journal acceptance and controller possession are deliberately separate secret roots
  it('refuses a missing or reused controller key for the host answer journal', async () => {
    const f = await fixture();
    expect(await f.publish({ answerKey: undefined as unknown as Buffer })).toBeUndefined();
    expect(await f.publish({ answerKey: syntheticKey })).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    expect(await readdir(f.bootstrap.path)).toEqual([]);
  });
  // a valid own native key cannot disappear while reconstructing the independently accepted answer
  it('preserves prototype-like field names in the production host answer projection', () => {
    const answers = JSON.parse('{"__proto__":{"answers":["explicit native answer"]},"constructor":{"answers":["another"]}}') as unknown;
    const flat = codexConductorQuestionReplyFields({ answers });
    expect(flat).toEqual(Object.fromEntries([['__proto__', 'explicit native answer'], ['constructor', 'another']]));
    expect(Object.hasOwn(flat!, '__proto__')).toBe(true);
    expect(codexConductorQuestionReplyFields({ answers, extra: true })).toBeUndefined();
  });
  it('requires a real admission factory before consuming an opaque allocation', async () => {
    const f = await fixture();
    const source = (await f.publish())!;
    expect(source).toBeDefined();
    expect(await startCodexConductorHostBootstrap({ source })).toEqual({ ok: false, reason: 'missing-admission' });
    expect(await readdir(f.bootstrap.path)).toEqual([]);
    expect(start).not.toHaveBeenCalled();
    const qualify = vi.fn(() => undefined);
    expect(await startCodexConductorHostBootstrap({ source, qualify })).toEqual({ ok: false, reason: 'missing-admission' });
    expect(qualify).toHaveBeenCalledTimes(1);
    expect(await startCodexConductorHostBootstrap({ source, qualify })).toEqual({ ok: false, reason: 'bootstrap-refused' });
  });

  it('holds a one-use binary key only in host memory and passes only fixed native arguments', async () => {
    const f = await fixture();
    const chosen = { ...f.descriptor, selection: { kind: 'start' as const, model: 'vendor/model "fixture"', modelProvider: 'fixture',
      developerInstructions: 'Synthetic bootstrap only.' } };
    const source = (await f.publish({ descriptor: chosen }))!;
    expect(source).toBeDefined();
    expect(JSON.stringify(source)).toBe('{}');
    let selectedBinding!: CodexConductorHostBootstrapBinding;
    const observedKey = vi.fn<(value: Buffer) => void>();
    start.mockImplementationOnce(async options => {
      // copy at the same synchronous construction boundary as the real holder
      observedKey(Buffer.from(options.control.key));
      expect(await readdir(f.bootstrap.path)).toEqual([]);
      expect(options.containment.args).toEqual(['app-server', '--strict-config', '--ignore-project-config', '--listen', 'stdio://']);
      expect(options.control.selection.params).toMatchObject({ cwd: f.descriptor.containment.cwd.path, permissions: 'rac-conductor',
        model: 'vendor/model "fixture"', dynamicTools: declarations });
      expect(typeof options.admitPrepared).toBe('function');
      expect(typeof options.admitRelease).toBe('function');
      expect(typeof options.withAdmittedNativeWrite).toBe('function');
      expect(typeof options.attestPeer).toBe('function');
      throw new Error('synthetic native startup deliberately refused');
    });
    const outcome = await startCodexConductorHostBootstrap({ source, async qualify(binding) {
      selectedBinding = binding;
      expect(await readdir(f.bootstrap.path)).toEqual([]);
      expect(JSON.stringify(binding)).not.toContain(syntheticKey.toString('hex'));
      return authority();
    } });
    expect(outcome).toEqual({ ok: false, reason: 'startup-refused' });
    expect(selectedBinding.descriptor).toEqual(chosen);
    expect(selectedBinding.descriptorSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(Object.isFrozen(selectedBinding.descriptor.approvedCatalog[0])).toBe(true);
    expect(observedKey).toHaveBeenCalledExactlyOnceWith(syntheticKey);
    expect(start.mock.calls[0][0].control.key).toEqual(Buffer.alloc(32));
    expect(await startCodexConductorHostBootstrap({ source, qualify: authority })).toEqual({ ok: false, reason: 'bootstrap-refused' });
  });

  it('requires current independent proof of the location before retaining a key', async () => {
    const f = await fixture();
    const metadata = { ...f.descriptor, trustMe: true };
    const never = vi.fn(() => ({ current: () => true }));
    expect(await f.publish({ descriptor: metadata, proveLocation: never })).toBeUndefined();
    // a 0700 model workspace or storage mount is not a private host location
    for (const exposed of [f.descriptor.containment.cwd, f.descriptor.containment.homeSource, f.descriptor.containment.tempSource,
      f.descriptor.containment.credentialDirectory!, f.descriptor.holderDirectory, f.descriptor.permitDirectory]) {
      expect(await f.publish({ directory: exposed, proveLocation: never })).toBeUndefined();
    }
    expect(never).not.toHaveBeenCalled();
    // the independent observation detects a predecessor view not described by new holder paths
    const oldView = vi.fn(() => false);
    const proveLocation = vi.fn(async (binding: CodexConductorHostBootstrapBinding) => {
      expect(JSON.stringify(binding)).not.toContain(syntheticKey.toString('hex'));
      return { current: oldView };
    });
    expect(await f.publish({ proveLocation })).toBeUndefined();
    expect(proveLocation).toHaveBeenCalledTimes(1);
    expect(oldView).toHaveBeenCalledTimes(1);
    expect(await f.publish({ proveLocation: () => undefined })).toBeUndefined();
    expect(await readdir(f.bootstrap.path)).toEqual([]);
    expect(start).not.toHaveBeenCalled();
  });

  // inode equality alone cannot authorize a mounted policy edited during admission
  it('refuses a same-inode policy change before staging native', async () => {
    const f = await fixture();
    const source = (await f.publish())!;
    const path = f.descriptor.containment.config.path;
    const before = await identity(path);
    const outcome = await startCodexConductorHostBootstrap({ source,
      // retain the original inode while changing the bytes after the source was pinned
      async qualify() { await writeFile(path, 'changed policy bytes\n', { flag: 'r+' }); return authority(); }
    });
    expect(await identity(path)).toEqual(before);
    expect(start).not.toHaveBeenCalled();
    expect(outcome).toEqual({ ok: false, reason: 'startup-refused' });
  });

  it('rejects proof drift before transfer or during native qualification without a fallback', async () => {
    const f = await fixture();
    let protectedLocation = true;
    const current = () => protectedLocation;
    const first = (await f.publish({ proveLocation: () => ({ current }) }))!;
    protectedLocation = false;
    const qualify = vi.fn(authority);
    expect(await startCodexConductorHostBootstrap({ source: first, qualify })).toEqual({ ok: false, reason: 'bootstrap-refused' });
    expect(qualify).not.toHaveBeenCalled();
    protectedLocation = true;
    expect(await startCodexConductorHostBootstrap({ source: first, qualify })).toEqual({ ok: false, reason: 'bootstrap-refused' });

    const second = (await f.publish({ proveLocation: () => ({ current }) }))!;
    expect(await startCodexConductorHostBootstrap({ source: second, async qualify() {
      await Promise.resolve();
      protectedLocation = false;
      return authority();
    } })).toEqual({ ok: false, reason: 'startup-refused' });

    const third = (await f.publish())!;
    expect(await startCodexConductorHostBootstrap({ source: third, async qualify() {
      const pathname = f.descriptor.containment.config.path;
      await rename(pathname, pathname + '.old');
      await writeFile(pathname, await readFile(pathname + '.old'), { mode: 0o600 });
      return authority();
    } })).toEqual({ ok: false, reason: 'startup-refused' });
    expect(start).not.toHaveBeenCalled();
  });

  it('never imports or unlinks preexisting files and refuses aliases, cancelled and cloned publications', async () => {
    const f = await fixture();
    const foreign = join(f.bootstrap.path, 'bootstrap.bin');
    const unrelated = 'synthetic unrelated object';
    await writeFile(foreign, unrelated, { mode: 0o600, flag: 'wx' });
    const forged = { directory: f.bootstrap, file: await identity(foreign) } as unknown as CodexConductorBootstrapPublication;
    expect(await startCodexConductorHostBootstrap({ source: forged, qualify: authority })).toEqual({ ok: false, reason: 'bootstrap-refused' });
    const alias = join(f.root, 'alias');
    await symlink(f.bootstrap.path, alias, 'dir');
    expect(await f.publish({ directory: { ...f.bootstrap, path: alias } })).toBeUndefined();
    await chmod(f.bootstrap.path, 0o755);
    expect(await f.publish()).toBeUndefined();
    await chmod(f.bootstrap.path, 0o700);
    const source = (await f.publish())!;
    const clone = Object.freeze({ ...source });
    expect(await startCodexConductorHostBootstrap({ source: clone, qualify: authority })).toEqual({ ok: false, reason: 'bootstrap-refused' });
    cancelCodexConductorHostBootstrap(source);
    expect(await startCodexConductorHostBootstrap({ source, qualify: authority })).toEqual({ ok: false, reason: 'bootstrap-refused' });
    expect(await readFile(foreign, 'utf8')).toBe(unrelated);
    expect(start).not.toHaveBeenCalled();
  });
});

describe.runIf(optIn !== undefined)('selected native Codex sealed host bootstrap', () => {
  it('boots actual isolated native stdio only after staged and release proof, then retires its exact holder', async () => {
    const f = await fixture(optIn);
    const source = (await f.publish())!;
    const actual = await vi.importActual<typeof import('../src/transports/codex-conductor-holder.js')>('../src/transports/codex-conductor-holder.js');
    start.mockImplementationOnce(actual.startCodexConductorHostHolder);
    const shutdown = new AbortController();
    cleanup.push(async () => { shutdown.abort(); });
    const prepared = vi.fn<NonNullable<CodexConductorHostBootstrapAdmission['prepared']>>((binding, proof) =>
      binding.descriptor.qualification.evidenceSha256 === f.descriptor.qualification.evidenceSha256
      && proof.programSha256 === f.descriptor.containment.program.sha256 && proof.init.namespacePid === 1);
    const release = vi.fn<NonNullable<CodexConductorHostBootstrapAdmission['release']>>((_binding, proof) =>
      proof.configSha256 === f.descriptor.containment.config.sha256);
    const outcome = await startCodexConductorHostBootstrap({ source, signal: shutdown.signal, async qualify(binding) {
      expect(await readdir(f.bootstrap.path)).toEqual([]);
      expect(binding.descriptor.scope).toEqual(selected);
      return { ...authority(), prepared, release };
    } });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('Synthetic native host bootstrap unavailable');
    const host = outcome.host;
    expect(prepared).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    const initial = host.observe();
    expect(initial).toMatchObject({ holderId: selected.holderId, generation: selected.generation, phase: 'active' });
    // live guest scratch is distinct from the unchanged durable backing inode
    expect((await identity(`/proc/${initial!.active.birth.pid}/root/role/tmp`)).device).not.toBe(f.descriptor.containment.tempSource.device);
    expect(await readdir(f.descriptor.containment.tempSource.path)).toEqual([]);
    const channel = await connectCodexConductorChannel({ path: host.path, holderId: selected.holderId, generation: selected.generation,
      key: syntheticKey, after: 0, attestPeer: () => ({ current: () => host.observe() === initial }),
      observe: () => undefined, revoke: () => undefined });
    cleanup.push(async () => { channel.close(); });
    expect(await channel.activate(() => host.observe() === initial)).toBe(true);
    expect(await channel.request('initialize', { clientInfo: { name: 'synthetic-boot', version: '1' }, capabilities: { experimentalApi: true } }))
      .toMatchObject({ codexHome: '/role/home' });
    expect(await host.retire({ ...syntheticStop })).toBeUndefined();
    // removing one actual pinned source cuts off observation and writes without changing process ownership
    const config = f.descriptor.containment.config.path;
    await rename(config, config + '.old');
    expect(host.observe()).toBeUndefined();
    shutdown.abort();
    expect(await host.waitForExit()).toMatchObject({ phase: 'retired', holderId: selected.holderId, generation: selected.generation,
      reason: 'requested', prepared: { init: { birth: initial?.active.birth } } });
  }, 45_000);
  it.each(['prepared', 'release'] as const)('retires the exact physical namespace when %s denies native boot', async boundary => {
    const f = await fixture(optIn);
    const source = (await f.publish())!;
    const actual = await vi.importActual<typeof import('../src/transports/codex-conductor-holder.js')>('../src/transports/codex-conductor-holder.js');
    start.mockImplementationOnce(actual.startCodexConductorHostHolder);
    let stagedPid: number | undefined;
    const release = vi.fn(() => boundary !== 'release');
    const result = await startCodexConductorHostBootstrap({ source, qualify: () => ({ ...authority(), release,
      // observe the exact preboot namespace that refusal is required to retire
      prepared(_binding, proof) { stagedPid = proof.init.birth.pid; return boundary !== 'prepared'; },
    }) });
    expect(result).toEqual({ ok: false, reason: 'startup-refused' });
    expect(release).toHaveBeenCalledTimes(boundary === 'release' ? 1 : 0);
    expect(stagedPid).toBeDefined();
    await expect(lstat(`/proc/${stagedPid}`)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(join(f.descriptor.holderDirectory.path, 'holder.json'), 'utf8'))).toMatchObject({
      phase: 'retired', reason: 'startup-refused', prepared: { init: { birth: { pid: stagedPid } } },
    });
  }, 45_000);

});
