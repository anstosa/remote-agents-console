import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, link, mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexConductorPrivatePoolLimits, openCodexConductorPrivatePool, type CodexConductorPrivateAllocation, type CodexConductorPrivatePool,
  type CodexConductorPrivatePoolOptions, type CodexConductorPrivateRequest } from '../src/transports/codex-conductor-private-pool.js';

const key = Buffer.alloc(32, 49);
const limits = { retainedBytes: 1024 * 1024, peakBytes: 1536 * 1024 };
const retiredProof = Object.freeze({ fixtureOnly: true });
const cleanup: Array<() => void | Promise<void>> = [];

// release only each fixture's exact process handles and generated directories
afterEach(async () => {
  // clean up sockets and pins before removing their directory
  for (const close of cleanup.splice(0).reverse()) await close();
});

// create bounded content-free generation requests
function request(generation: string, retainedBytes = 256 * 1024, peakBytes = 384 * 1024): CodexConductorPrivateRequest {
  return { ownerAgentId: 'test-owner', generation, descriptorSha256: '9'.repeat(64), retainedBytes, peakBytes };
}

// inspect only the real owned fixture directory, not host configuration or credential storage
async function fixture(overrides: Partial<CodexConductorPrivatePoolOptions> = {}) {
  const path = await mkdtemp('/tmp/rac-private-pool-');
  cleanup.push(async () => { await rm(path, { recursive: true, force: true }); });
  const st = await lstat(path, { bigint: true });
  const options = { directory: { path, device: String(st.dev), inode: String(st.ino), uid: Number(st.uid) },
    key, limits, current: () => true, freshDirectory: () => true, verifyRetired: () => false, ...overrides };
  // allow several independent handles to the same exact pool lock
  function open(changes: Partial<CodexConductorPrivatePoolOptions> = {}): CodexConductorPrivatePool {
    const pool = openCodexConductorPrivatePool({ ...options, ...changes });
    cleanup.push(() => pool.close());
    return pool;
  }
  return { path, options, open };
}

// retrieve the successful allocation of an already checked fixture
function reserve(pool: CodexConductorPrivatePool, input: CodexConductorPrivateRequest): CodexConductorPrivateAllocation {
  const result = pool.reserve(input);
  // never continue a test with a fabricated allocation
  if (!result.ok) throw new Error(`fixture reservation refused: ${result.reason}`);
  return result.value;
}

// capture a child exit and provide cleanup for this exact fixture process
function child(run: ChildProcessWithoutNullStreams) {
  const exited = once(run, 'close');
  cleanup.push(async () => {
    run.stdin.end();
    // stop only the retained child object after losing its test connection
    if (run.exitCode === null && run.signalCode === null) run.kill('SIGKILL');
    await exited;
  });
  return { run, exited };
}

// create a signed storage owner in a genuinely separate node process
function contender(directory: CodexConductorPrivatePoolOptions['directory'], attempt: CodexConductorPrivateRequest) {
  const module = new URL('../src/transports/codex-conductor-private-pool.ts', import.meta.url).href;
  const script = `
    const {openCodexConductorPrivatePool}=await import(process.argv[1]);
    const pool=openCodexConductorPrivatePool({directory:JSON.parse(process.argv[2]),key:Buffer.alloc(32,49),
      limits:JSON.parse(process.argv[3]),current:()=>true,freshDirectory:()=>false,verifyRetired:()=>false});
    // allow the two processes to begin attempting under the same pool lock
    await new Promise(resolve=>process.stdin.once('data',resolve));
    try {console.log(JSON.stringify(pool.reserve(JSON.parse(process.argv[4]))));}
    finally {pool.close();}
  `;
  const launched = child(spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script,
    module, JSON.stringify(directory), JSON.stringify(limits), JSON.stringify(attempt)]));
  let output = '';
  let diagnostics = '';
  launched.run.stdout.on('data', data => { output += String(data); });
  launched.run.stderr.on('data', data => { diagnostics += String(data); });
  // surface the independent process's exact reservation decision
  async function result() {
    const [code] = await launched.exited;
    expect(code, diagnostics).toBe(0);
    return JSON.parse(output) as ReturnType<CodexConductorPrivatePool['reserve']>;
  }
  return { launch: () => launched.run.stdin.end('begin'), result };
}

describe('Codex Conductor private storage pool', () => {
  // preserve an unfinished allocation across restarts without authorizing recovery or saving a fake digest
  it('charges unbound slots and requires the exact in-memory binding once', async () => {
    const f = await fixture();
    const pool = f.open();
    expect(pool.initialize().ok).toBe(true);
    const { descriptorSha256, ...pending } = request('unbound', 700 * 1024, 1000 * 1024);
    const slot = pool.reserveUnbound(pending);
    // the descriptor cannot be supplied before the actual directory exists
    if (!slot.ok) throw new Error('fixture reservation refused');
    const { allocation, binding } = slot.value;
    const unresolved = { allocation, retired: false, unbound: true };
    const ledger = await readFile(join(f.path, `${allocation.id}.reserve`), 'utf8');
    expect(ledger).not.toContain('descriptorSha256');
    expect(ledger).not.toContain(descriptorSha256);
    expect(JSON.stringify(binding)).toBe('{}');
    const reopened = f.open({ freshDirectory: () => false });
    const selector = { ownerAgentId: pending.ownerAgentId, generation: pending.generation };
    expect(reopened.allocations()).toEqual({ ok: true, value: [unresolved] });
    expect(reopened.lookup(selector)).toEqual({ ok: true, value: unresolved });
    expect(reopened.reserveUnbound({ ...pending, ownerAgentId: 'other-owner', generation: 'other', retainedBytes: 1, peakBytes: 1 }, 'exclusive-owner'))
      .toEqual({ ok: false, reason: 'refused' });
    expect(reopened.reserve(request('over-budget', 400 * 1024, 600 * 1024))).toEqual({ ok: false, reason: 'capacity' });
    expect(reopened.retire({ ...allocation, request: { ...pending, descriptorSha256 } }, retiredProof))
      .toEqual({ ok: false, reason: 'refused' });
    expect(reopened.bindDescriptor(binding, descriptorSha256)).toEqual({ ok: false, reason: 'refused' });
    expect(pool.bindDescriptor({ ...binding }, descriptorSha256)).toEqual({ ok: false, reason: 'refused' });
    await mkdir(join(allocation.directory.path, 'fixture-layout'), { mode: 0o700 });
    const bound = { ...allocation, request: { ...pending, descriptorSha256 } };
    expect(pool.bindDescriptor(binding, descriptorSha256)).toEqual({ ok: true, value: bound });
    expect(pool.bindDescriptor(binding, 'e'.repeat(64))).toEqual({ ok: false, reason: 'refused' });
    pool.close();
    expect(reopened.lookup(selector)).toEqual({ ok: true, value: { allocation: bound, retired: false } });
    expect(reopened.allocations()).toEqual({ ok: true, value: [{ allocation: bound, retired: false }] });
  });

  // an unused creator capability can release its reservation without removing staged bytes
  it('abandons only the locally surrendered unbound allocation', async () => {
    const f = await fixture();
    const pool = f.open();
    expect(pool.initialize().ok).toBe(true);
    const { descriptorSha256, ...pending } = request('cancelled-layout');
    const slot = pool.reserveUnbound(pending, 'exclusive-owner');
    // only this exact fixture token can surrender its allocation
    if (!slot.ok) throw new Error('fixture reservation refused');
    const { allocation, binding } = slot.value;
    const staging = join(allocation.directory.path, 'staging');
    await writeFile(staging, 'retain this evidence', { mode: 0o600 });
    const reopened = f.open();
    expect(reopened.abandonUnbound(binding)).toEqual({ ok: false, reason: 'refused' });
    expect(pool.abandonUnbound({ ...binding })).toEqual({ ok: false, reason: 'refused' });
    const retired = pool.abandonUnbound(binding);
    expect(retired).toMatchObject({ ok: true, value: { allocations: 1, retired: 1, overCapacity: false } });
    // only stat-measured storage remains charged, and no prior selector can resume preparation
    if (!retired.ok) throw new Error('fixture abandon refused');
    expect(retired.value.peakBytes).toBe(retired.value.actualBytes);
    expect(await readFile(staging, 'utf8')).toBe('retain this evidence');
    expect(reopened.allocations()).toEqual({ ok: true, value: [{ allocation, unbound: true, retired: true }] });
    await expect(lstat(join(f.path, `${allocation.id}.binding`))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(pool.bindDescriptor(binding, descriptorSha256)).toEqual({ ok: false, reason: 'refused' });
    expect(reopened.reserveUnbound(pending, 'exclusive-owner')).toEqual({ ok: false, reason: 'refused' });
    expect(reopened.reserveUnbound({ ...pending, generation: 'successor' }, 'exclusive-owner').ok).toBe(true);
  });

  // independent recovery keeps both legacy and writer-bearing reservations fenced until their own stopped-writer proof
  it.each([false, true])('requires independent unbound recovery proof after reopening (writer=%s)', async recorded => {
    const writer = { pid: 345, startTime: '12345', bootId: '01ebf89e-696c-4757-ad01-babb3c2edb54' };
    const f = await fixture(recorded ? { unboundWriter: () => writer } : {});
    const prior = f.open();
    expect(prior.initialize().ok).toBe(true);
    const { descriptorSha256, ...requestValues } = request('old-preparation');
    const slot = prior.reserveUnbound(requestValues);
    // this owned pending record supplies selectors, not its recovery authority
    if (!slot.ok) throw new Error('fixture reservation refused');
    expect(slot.value.allocation.writer).toEqual(recorded ? writer : undefined);
    prior.close();
    const observed = Object.freeze({});
    let quiescent = false;
    const verify = vi.fn((_allocation, proof) => quiescent && proof === observed);
    const next = f.open({ verifyAbandonedUnbound: verify });
    const { allocation, binding } = slot.value;
    expect(next.recoverUnbound({ ...allocation, id: 'f'.repeat(32) }, observed)).toEqual({ ok: false, reason: 'refused' });
    expect(verify).not.toHaveBeenCalled();
    expect(next.recoverUnbound(allocation, observed)).toEqual({ ok: false, reason: 'refused' });
    expect(next.allocations()).toEqual({ ok: true, value: [{ allocation, unbound: true, retired: false }] });
    quiescent = true;
    expect(next.recoverUnbound(allocation, { ...observed })).toEqual({ ok: false, reason: 'refused' });
    expect(next.recoverUnbound(allocation, observed)).toMatchObject({ ok: true, value: { retired: 1 } });
    expect(next.bindDescriptor(binding, descriptorSha256)).toEqual({ ok: false, reason: 'refused' });
    expect(next.recoverUnbound(allocation, observed)).toEqual({ ok: false, reason: 'refused' });
    expect(next.allocations()).toEqual({ ok: true, value: [{ allocation, unbound: true, retired: true }] });
  });

  // a signed reservation cannot follow replaced directory or binding inodes
  it('holds when a bound descriptor ledger row is replaced', async () => {
    const f = await fixture();
    const pool = f.open();
    expect(pool.initialize().ok).toBe(true);
    const { descriptorSha256, ...pending } = request('substitute');
    const slot = pool.reserveUnbound(pending);
    // use a real signed binding before replacing its file identity
    if (!slot.ok) throw new Error('fixture reservation refused');
    expect(pool.bindDescriptor(slot.value.binding, descriptorSha256).ok).toBe(true);
    const original = join(f.path, `${slot.value.allocation.id}.binding`);
    const copy = join(slot.value.allocation.directory.path, 'copy');
    await writeFile(copy, await readFile(original), { mode: 0o600 });
    await rename(copy, original);
    expect(pool.lookup({ ownerAgentId: pending.ownerAgentId, generation: pending.generation })).toEqual({ ok: false, reason: 'refused' });
    expect(pool.reserve(request('no-new-effect'))).toEqual({ ok: false, reason: 'refused' });
  });

  // independent fresh proof and durable immutable records survive a closed and reopened controller
  it('initializes explicitly, reserves owned directories, and recovers exact scope without recreating it', async () => {
    expect(codexConductorPrivatePoolLimits).toEqual({ retainedBytes: 2_147_483_648, peakBytes: 2_684_354_560 });
    const f = await fixture();
    const unproved = f.open({ freshDirectory: () => false });
    expect(unproved.initialize()).toEqual({ ok: false, reason: 'refused' });
    expect(unproved.inspect()).toEqual({ ok: false, reason: 'refused' });
    expect(unproved.reserve(request('one'))).toEqual({ ok: false, reason: 'refused' });
    const pool = f.open();
    expect(pool.initialize()).toMatchObject({ ok: true, value: { allocations: 0, retired: 0, overCapacity: false } });
    const one = reserve(pool, request('one'));
    expect(await lstat(one.directory.path)).toMatchObject({ mode: 0o40700, uid: f.options.directory.uid });
    await writeFile(join(one.directory.path, 'history.jsonl'), 'retained fixture history\n', { mode: 0o600 });
    pool.close();
    const recovered = f.open({ freshDirectory: () => false });
    expect(recovered.lookup({ ownerAgentId: 'test-owner', generation: 'one' })).toEqual({ ok: true, value: { allocation: one, retired: false } });
    expect(recovered.initialize()).toEqual({ ok: false, reason: 'refused' });
    expect(recovered.reserve({ ...one.request, descriptorSha256: '8'.repeat(64) })).toEqual({ ok: false, reason: 'refused' });
    expect(f.open({ key: Buffer.alloc(32, 51) }).inspect()).toEqual({ ok: false, reason: 'refused' });
    expect(f.open({ limits: { ...limits, retainedBytes: limits.retainedBytes - 1 } }).inspect()).toEqual({ ok: false, reason: 'refused' });
  });

  // discover occupied generations that no longer have a structured record, across different owner ids
  it('lists immutable validated selectors for unresolved and retired allocations without a selected owner', async () => {
    const f = await fixture({ verifyRetired: (_allocation, observation) => observation === retiredProof });
    const pool = f.open();
    expect(pool.allocations()).toEqual({ ok: false, reason: 'refused' });
    expect(pool.initialize().ok).toBe(true);
    expect(pool.allocations()).toEqual({ ok: true, value: [] });
    const orphan = reserve(pool, request('orphan-generation'));
    const other = reserve(pool, { ...request('old'), ownerAgentId: 'previous-owner' });
    expect(pool.retire(other, retiredProof).ok).toBe(true);
    pool.close();
    const recovered = f.open();
    expect(recovered.lookup({ ownerAgentId: 'new-owner', generation: 'new-generation' })).toEqual({ ok: true, value: undefined });
    const listed = recovered.allocations();
    expect(listed).toEqual({ ok: true, value: expect.arrayContaining([{ allocation: orphan, retired: false }, { allocation: other, retired: true }]) });
    // a caller cannot mutate the diagnostic selectors or their observed flags
    if (!listed.ok) throw new Error('fixture allocation inventory refused');
    expect(listed.value).toHaveLength(2);
    expect(listed.value.map(row => row.allocation.id)).toEqual([orphan.id, other.id].sort());
    expect(Object.isFrozen(listed.value)).toBe(true);
    expect(listed.value.every(row => Object.isFrozen(row) && Object.isFrozen(row.allocation.directory))).toBe(true);
  });

  // charge the greater of reserved and observed bytes, and keep actual history after releasing an exact retired reservation
  it('enforces aggregate retained and peak exposure without double charging live allocations', async () => {
    const verifyRetired = vi.fn((allocation: CodexConductorPrivateAllocation, observation: unknown) =>
      allocation.request.generation === 'one' && observation === retiredProof);
    const f = await fixture({ verifyRetired });
    const pool = f.open();
    expect(pool.initialize().ok).toBe(true);
    const one = reserve(pool, request('one', 560 * 1024, 900 * 1024));
    const history = join(one.directory.path, 'history.jsonl');
    await writeFile(history, Buffer.alloc(220 * 1024, 1), { mode: 0o600 });
    const live = pool.inspect();
    expect(live.ok).toBe(true);
    // validate the exact charge boundaries rather than counting only directories or reservation numbers
    if (!live.ok) throw new Error('live accounting refused');
    expect(live.value.actualBytes).toBeGreaterThanOrEqual(220 * 1024);
    expect(live.value.retainedBytes).toBeGreaterThanOrEqual(560 * 1024);
    expect(live.value.retainedBytes).toBeLessThan(610 * 1024);
    expect(live.value.peakBytes).toBeLessThan(950 * 1024);
    expect(pool.reserve(request('retained-too-large', 490 * 1024, 500 * 1024))).toEqual({ ok: false, reason: 'capacity' });
    expect(pool.reserve(request('peak-too-large', 10 * 1024, 650 * 1024))).toEqual({ ok: false, reason: 'capacity' });
    expect(pool.retire({ ...one, directory: { ...one.directory, inode: '1' } }, retiredProof)).toEqual({ ok: false, reason: 'refused' });
    expect(verifyRetired).not.toHaveBeenCalled();
    expect(pool.retire(one, { fixtureOnly: true })).toEqual({ ok: false, reason: 'refused' });
    expect(pool.retire(one, retiredProof)).toMatchObject({ ok: true, value: { allocations: 1, retired: 1 } });
    expect((await lstat(history)).size).toBe(220 * 1024);
    expect(pool.reserve(request('cannot-ignore-retained', 820 * 1024, 820 * 1024))).toEqual({ ok: false, reason: 'capacity' });
    expect(pool.reserve(request('two', 490 * 1024, 650 * 1024))).toMatchObject({ ok: true });
    expect(pool.retire(one, retiredProof)).toEqual({ ok: false, reason: 'refused' });
  });

  // measure growth beyond a reservation, including sparse logical bytes, and stop new exposure
  it('holds new allocations when observed history grows beyond the configured capacity', async () => {
    const f = await fixture();
    const pool = f.open();
    expect(pool.initialize().ok).toBe(true);
    const one = reserve(pool, request('one'));
    const history = join(one.directory.path, 'growing');
    await writeFile(history, '', { mode: 0o600 });
    await truncate(history, limits.peakBytes + 1);
    expect(pool.inspect()).toMatchObject({ ok: true, value: { overCapacity: true } });
    expect(pool.reserve(request('two', 1, 1))).toEqual({ ok: false, reason: 'capacity' });
  });

  // malformed or missing durable evidence is never repaired or interpreted as unused storage
  it.each(['foreign', 'missing-header', 'missing-ready', 'corrupt-ready', 'copied-ready', 'dangling-retirement', 'directory-replaced'])('holds on %s evidence', async issue => {
    const f = await fixture();
    const pool = f.open();
    expect(pool.initialize().ok).toBe(true);
    const one = reserve(pool, request('one'));
    const ready = join(f.path, `${one.id}.ready`);
    // each mutation models just one lost or untrusted ledger boundary in a disposable fixture
    switch (issue) {
      case 'foreign': await writeFile(join(f.path, 'foreign'), 'unchanged'); break;
      case 'missing-header': await unlink(join(f.path, '.pool.json')); break;
      case 'missing-ready': await unlink(ready); break;
      case 'corrupt-ready': await writeFile(ready, '{'); break;
      case 'copied-ready': {
        // prepare a distinct inode before replacing the original with its identical signed bytes
        const copied = join(one.directory.path, 'copy');
        await writeFile(copied, await readFile(ready), { mode: 0o600 });
        await rename(copied, ready);
        break;
      }
      case 'dangling-retirement': await symlink('/not-present', join(f.path, `${one.id}.retired`)); break;
      case 'directory-replaced': await rename(one.directory.path, join(f.path, 'moved')); await mkdir(one.directory.path, { mode: 0o700 }); break;
    }
    expect(pool.inspect()).toEqual({ ok: false, reason: 'refused' });
    expect(pool.allocations()).toEqual({ ok: false, reason: 'refused' });
    expect(pool.initialize()).toEqual({ ok: false, reason: 'refused' });
    expect(pool.reserve(request('two'))).toEqual({ ok: false, reason: 'refused' });
    expect(pool.retire(one, retiredProof)).toEqual({ ok: false, reason: 'refused' });
  });

  // protect both the bound root name and aliases introduced within retained profile data
  it('rejects changed directory identity, hardlinks and symlink descendants', async () => {
    const f = await fixture();
    const pool = f.open();
    expect(pool.initialize().ok).toBe(true);
    const one = reserve(pool, request('one'));
    const file = join(one.directory.path, 'history');
    const alias = join(one.directory.path, 'alias');
    await writeFile(file, 'immutable fixture', { mode: 0o600 });
    await link(file, alias);
    expect(pool.inspect()).toEqual({ ok: false, reason: 'refused' });
    await unlink(alias);
    await symlink(file, alias);
    expect(pool.inspect()).toEqual({ ok: false, reason: 'refused' });
    await unlink(alias);
    expect(pool.inspect().ok).toBe(true);
    const moved = `${f.path}-retired-fixture`;
    await rename(f.path, moved);
    cleanup.push(async () => { await rm(moved, { recursive: true, force: true }); });
    await symlink(moved, f.path);
    expect(pool.inspect()).toEqual({ ok: false, reason: 'refused' });
    expect(() => f.open()).toThrow('private storage pool unavailable');
  });

  // a real controller socket needs caller-supplied independent private endpoint proof; no generic special files are admitted
  it('charges only independently verified live controller sockets without connecting', async () => {
    const f = await fixture();
    const original = f.open();
    expect(original.initialize().ok).toBe(true);
    const one = reserve(original, request('one'));
    const endpoint = join(one.directory.path, 'controller.sock');
    const opened = createServer();
    // production allocations leave room for canonical unix socket paths
    expect(Buffer.byteLength(endpoint)).toBeLessThanOrEqual(100);
    opened.listen(endpoint);
    await once(opened, 'listening');
    cleanup.push(async () => { await new Promise<void>(resolve => { opened.close(() => resolve()); }); });
    await chmod(endpoint, 0o600);
    const st = await lstat(endpoint, { bigint: true });
    const allowed = vi.fn((path: string, identity: { inode: string; device: string; uid: number }) =>
      path === endpoint && identity.inode === String(st.ino) && identity.device === String(st.dev) && identity.uid === Number(st.uid));
    expect(original.inspect()).toEqual({ ok: false, reason: 'refused' });
    expect(f.open({ socket: allowed }).inspect()).toMatchObject({ ok: true, value: { allocations: 1 } });
    expect(allowed).toHaveBeenCalledTimes(1);
  });

  // block recursive callbacks in the same process and terminate only that uncertain operation
  it('fences reentrant proof and root permission withdrawal', async () => {
    const f = await fixture();
    let reenter = false;
    const secondary = f.open();
    const pool = f.open({ current: () => {
      // a nested trusted callback cannot proceed through another handle
      if (reenter) expect(secondary.inspect()).toEqual({ ok: false, reason: 'busy' });
      return true;
    } });
    expect(pool.initialize().ok).toBe(true);
    reenter = true;
    expect(pool.reserve(request('one'))).toEqual({ ok: false, reason: 'refused' });
    reenter = false;
    expect(secondary.inspect()).toMatchObject({ ok: true, value: { allocations: 0 } });
    await chmod(f.path, 0o750);
    expect(secondary.inspect()).toEqual({ ok: false, reason: 'refused' });
  });

  // prove another process's real directory flock is not an in-memory lock simulation
  it('refuses a contended lock and serializes concurrent independent reservation writers', async () => {
    const f = await fixture();
    const pool = f.open();
    expect(pool.initialize().ok).toBe(true);
    const locked = child(spawn('/usr/bin/flock', ['--exclusive', f.path, '/bin/sh', '-c', 'printf held; exec /bin/cat >/dev/null']));
    const [signal] = await once(locked.run.stdout, 'data');
    expect(String(signal)).toBe('held');
    expect(pool.allocations()).toEqual({ ok: false, reason: 'busy' });
    expect(pool.reserve(request('contended'))).toEqual({ ok: false, reason: 'busy' });
    locked.run.stdin.end();
    expect((await locked.exited)[0]).toBe(0);
    const first = contender(f.options.directory, request('one', 680 * 1024, 1024 * 1024));
    const second = contender(f.options.directory, request('two', 680 * 1024, 1024 * 1024));
    first.launch();
    second.launch();
    const decisions = await Promise.all([first.result(), second.result()]);
    expect(decisions.filter(reply => reply.ok)).toHaveLength(1);
    expect(decisions.find(reply => !reply.ok)).toMatchObject({ reason: expect.stringMatching(/^(busy|capacity)$/u) });
    expect(pool.inspect()).toMatchObject({ ok: true, value: { allocations: 1, overCapacity: false } });
    expect(pool.reserve(request('third', 680 * 1024, 1024 * 1024))).toEqual({ ok: false, reason: 'capacity' });
  });
});
