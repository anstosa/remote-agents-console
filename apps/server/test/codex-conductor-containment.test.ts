import { spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareCodexConductorContainment, type CodexConductorContainment, type CodexConductorContainmentSpec, type CodexConductorPrepared } from '../src/transports/codex-conductor-containment.js';
import { openCodexConductorPrivatePool } from '../src/transports/codex-conductor-private-pool.js';
import { compareCodexConductorMountScope, inspectCodexConductorHostSources, inspectCodexConductorNativeMounts } from '../src/transports/codex-conductor-update-scope.js';

const bwrap = '/usr/bin/bwrap';
const python = '/usr/bin/python3';
const nativeAliasCandidate = process.env.RAC_CODEX_CONDUCTOR_NATIVE_ALIAS_CANDIDATE;
const owned: Array<{ path: string; attempts: CodexConductorContainment[] }> = [];
// unsupported local kernels skip only tests that require real namespaces
const canIsolate = process.platform === 'linux' && spawnSync(bwrap, [
  '--unshare-all', '--as-pid-1', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--', '/usr/bin/true',
], { timeout: 5000 }).status === 0;

const fixtureProgram = [
  'import json,os,subprocess,sys,time',
  'from pathlib import Path',
  'egress=os.environ["CODEX_APPLICATION_EGRESS_FD"]',
  'exe=os.readlink("/proc/self/exe")',
  'child=subprocess.Popen([exe,"-I","-S","-B","-c","import time;time.sleep(60)"])',
  'helper="/runtime/codex-code-mode-host"',
  'helper_exe=subprocess.check_output([helper,"-I","-S","-B","-c","import os;print(os.readlink(\'/proc/self/exe\'))"],text=True).strip() if Path(helper).exists() else None',
  'children=Path("/proc/"+str(child.pid)+"/stat").read_text().split()',
  'cred=os.getenv("CODEX_CREDENTIALS_DIRECTORY_FD")',
  'result=dict(pid=os.getpid(),exe=exe,helper=helper_exe,home=os.environ["HOME"],egress=os.read(int(egress),8192).decode(),hidden=[],outside=Path(sys.argv[1]).exists(),child=child.pid,start=children[21],config=Path("/role/home/config.toml").read_text(),requirements=Path("/etc/codex/requirements.toml").read_text(),credential=Path("/proc/self/fd/"+cred+"/synthetic.txt").read_text() if cred else None)',
  'result["hidden"]=[p for p in Path(".codex").glob("*")]',
  'Path("booted.json").write_text(json.dumps(result,default=str))',
  'time.sleep(60)',
].join(';');

// create only owned bounded temporary fixture inputs
async function fixture() {
  const path = await mkdtemp('/tmp/rac-conductor-containment-test-');
  const attempts: CodexConductorContainment[] = [];
  owned.push({ path, attempts });
  const cwd = join(path, 'project');
  const homeSource = join(path, 'home');
  const tempSource = join(path, 'tmp');
  const credentialDirectory = join(path, 'synthetic-account');
  // separate workspace and synthetic storage resemble the projected topology
  for (const source of [cwd, homeSource, tempSource, credentialDirectory, join(cwd, '.codex'), join(cwd, 'readonly')]) await mkdir(source, { mode: 0o700 });
  const outside = join(path, 'unmapped.txt');
  await writeFile(outside, 'unmapped fixture');
  await writeFile(join(credentialDirectory, 'synthetic.txt'), 'synthetic only');
  await writeFile(join(cwd, '.codex', 'blocked.toml'), 'fixture only');
  await writeFile(join(cwd, 'readonly', 'protected.txt'), 'fixture only');
  // bind the expected bytes to one explicit synthetic input
  const file = async (name: string, value: string) => {
    const target = join(path, name);
    await writeFile(target, value, { mode: 0o600 });
    return { path: target, sha256: createHash('sha256').update(value).digest('hex') };
  };
  const interpreter = join(path, 'fixture-program');
  await copyFile(await realpath(python), interpreter);
  const config = await file('config', 'frozen role config');
  const requirements = await file('requirements', 'frozen managed config');
  const egress = await file('egress', '{"schema":"codex-application-egress/v1","origins":[]}');
  const spec: CodexConductorContainmentSpec = {
    program: { path: interpreter, sha256: createHash('sha256').update(await readFile(interpreter)).digest('hex') },
    credentialDirectory, config, requirements, egress, cwd, homeSource, tempSource,
    // unmapped readonly paths must never become guest mounts
    readOnlyPaths: [join(cwd, 'readonly'), outside], hiddenPaths: [join(cwd, '.codex'), join(cwd, 'missing')],
    args: ['-I', '-S', '-B', '-c', fixtureProgram, outside], network: 'private-fixture',
  };
  // adopt every successfully staged attempt for exact cleanup
  const prepare = async (persist: (record: CodexConductorPrepared) => Promise<void>, override?: Partial<CodexConductorContainmentSpec>) => {
    const attempt = await prepareCodexConductorContainment({ ...spec, ...override }, persist);
    attempts.push(attempt);
    return attempt;
  };
  return { path, spec, outside, marker: join(cwd, 'booted.json'), attempts, prepare };
}

// stage only an exact private synthetic transition input
async function transitionSource(path: string, payload: string) {
  await writeFile(path, payload, { flag: 'wx', mode: 0o600 });
  const stat = await lstat(path, { bigint: true });
  return { path, device: String(stat.dev), inode: String(stat.ino), sha256: createHash('sha256').update(payload).digest('hex') };
}

// resolve only the exact staging root indexed by this fixture's mount table
function stageDirectory(pid: number): string {
  const mount = readFileSync(`/proc/${pid}/mountinfo`, 'utf8').split('\n')
    .map(line => line.split(' ')).find(fields => fields[4] === '/runtime/codex');
  const name = /\/(rac-codex-exec-[\da-zA-Z]+)\/codex$/u.exec(mount?.[3] ?? '')?.[1];
  // an anonymous deleted file is not a named executable stage
  if (name === undefined) throw new Error('fixture executable stage absent');
  return join('/tmp', name);
}

// only read the exact harmless process observation while waiting for its marker
async function booted(marker: string): Promise<Record<string, unknown>> {
  const deadline = performance.now() + 3000;
  // wait until the fixture program has emitted its observation
  while (performance.now() < deadline) {
    try {
      return JSON.parse(await readFile(marker, 'utf8')) as Record<string, unknown>;
    } catch (error) {
      // do not swallow permissions failure or program-produced malformed evidence
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('synthetic program did not boot');
}

// remove only temporary fixture paths after all of their holders have retired
afterEach(async () => {
  // test failures still retire all successfully prepared holders
  for (const { path, attempts } of owned.splice(0)) {
    await Promise.all(attempts.map(attempt => attempt.retire()));
    await rm(path, { recursive: true, force: true });
  }
});

describe.runIf(canIsolate)('real Codex Conductor containment', () => {
  // the actual native graph excludes opaque host system submounts and retains declared tools
  it('projects a readonly directly backed system runtime without wsl mounts', async () => {
    const f = await fixture();
    const npm = join(f.path, 'tools/lib/node_modules/@openai/codex');
    await mkdir(npm, { recursive: true });
    const program = [
      'import json,socket,ssl,subprocess,time',
      'from pathlib import Path',
      'tools=["/runtime/app-bin/"+name for name in ("bwrap","setsid","python3","bash","sh")]',
      'calls=([tools[0],"--version"],[tools[1],"--version"],[tools[2],"--version"],[tools[3],"-c","printf bash"],[tools[4],"-c","printf sh"])',
      'outputs=[subprocess.check_output(argv,text=True).strip() for argv in calls]',
      'result=dict(outputs=outputs,localhost=bool(socket.getaddrinfo("localhost",443)),trusted=ssl.create_default_context().cert_store_stats()["x509_ca"])',
      'Path("booted.json").write_text(json.dumps(result))',
      'time.sleep(60)'
    ].join(';');
    const attempt = await f.prepare(async prepared => {
      const data = readFileSync(`/proc/${prepared.init.birth.pid}/mountinfo`, 'utf8');
      const rows = data.trim().split('\n').map(line => {
        const [left, right] = line.split(' - ');
        const fields = left!.split(' ');
        return { target: fields[4], ro: fields[5]?.split(',').includes('ro'), type: right?.split(' ')[0] };
      });
      expect(rows.find(row => row.target === '/usr')).toMatchObject({ ro: true, type: 'tmpfs' });
      expect(rows.find(row => row.target === '/usr/bin')).toMatchObject({ ro: true });
      expect(rows.some(row => row.target?.startsWith('/usr/lib/wsl/'))).toBe(false);
      expect(rows.some(row => row.target?.startsWith('/usr/lib/modules/'))).toBe(false);
      expect(rows.filter(row => row.target?.startsWith('/usr/')).every(row => row.ro
        && ['ext4', 'xfs', 'tmpfs'].includes(row.type ?? ''))).toBe(true);
    }, { args: ['-I', '-S', '-B', '-c', program], helper: f.spec.program });
    const active = await attempt.release();
    expect(active.mountsSha256).toBe(attempt.prepared.init.mountsSha256);
    const native = inspectCodexConductorNativeMounts(`/proc/${active.birth.pid}`, active.mountsSha256);
    expect(native).toEqual(expect.arrayContaining([expect.objectContaining({ path: '/usr/bin' })]));
    const source = await lstat(f.spec.program.path, { bigint: true });
    const host = inspectCodexConductorHostSources('/proc/self', [npm], [{
      path: f.spec.program.path, device: String(source.dev), inode: String(source.ino), directory: false
    }]);
    expect(host).toBeDefined();
    expect(compareCodexConductorMountScope(host!.affected, [...host!.protectedSources, ...native!])).toBe('disjoint');
    const result = await booted(f.marker);
    expect(result).toMatchObject({ localhost: true, outputs: [
      expect.stringContaining('bubblewrap'), expect.stringContaining('setsid'), expect.stringContaining('Python'), 'bash', 'sh'
    ] });
    expect(result.trusted).toBeGreaterThan(0);
  }, 10_000);

  // inherit a harmless extra descriptor without changing the production launcher
  it.each(['ordinary', 'transition'] as const)('closes ambient descriptors before %s staging and release', async kind => {
    const f = await fixture();
    const sandboxTransition = kind === 'transition'
      ? await transitionSource(join(f.path, 'sandbox-transition'), '{"fixture":"no effect"}') : undefined;
    const script = `
      import assert from 'node:assert/strict';
      import { readdirSync } from 'node:fs';
      const [source, spec, extra] = process.argv.slice(1);
      assert(readdirSync('/proc/self/fd').includes(extra), 'fixture descriptor did not reach the launcher');
      const { prepareCodexConductorContainment } = await import(source);
      // independently observe the exact process before and after native exec
      const check = ({ birth }) => assert(!readdirSync('/proc/' + birth.pid + '/fd').includes(extra));
      const attempt = await prepareCodexConductorContainment(JSON.parse(spec), async prepared => check(prepared.init));
      try { check(await attempt.release()); }
      finally { await attempt.retire(); }
    `;
    const unexpected = 127;
    const extra = await open('/dev/null', 'r');
    try {
      const stdio = Array<'pipe' | 'ignore' | number>(unexpected + 1).fill('ignore').fill('pipe', 0, 3);
      stdio[unexpected] = extra.fd;
      const source = new URL('../src/transports/codex-conductor-containment.ts', import.meta.url);
      const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script,
        source.href, JSON.stringify({ ...f.spec, sandboxTransition }), String(unexpected)],
      { stdio, timeout: 8000, encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    } finally { await extra.close(); }
  }, 10_000);

  // exercise an actual paused shim and controlled native exec without model work
  it('attests an immutable anonymous transition before one-shot native exec', async () => {
    const f = await fixture();
    const payload = '{"schema":"rac-codex-sandbox-transition/v1","fixture":"no effect"}';
    const sandboxTransition = await transitionSource(join(f.path, 'sandbox-transition'), payload);
    const program = [
      'import fcntl,json,os,sys,time',
      'from pathlib import Path',
      'fd=int(os.environ.pop("CODEX_RAC_SANDBOX_TRANSITION_FD"))',
      'observed=dict(payload=os.read(fd,131073).decode(),name=os.readlink("/proc/self/fd/"+str(fd)),links=os.fstat(fd).st_nlink,flags=fcntl.fcntl(fd,fcntl.F_GETFL)&3,seals=fcntl.fcntl(fd,fcntl.F_GET_SEALS),sourceVisible=Path(sys.argv[1]).exists())',
      'os.close(fd)',
      'Path("booted.json").write_text(json.dumps(observed))',
      'time.sleep(60)',
    ].join(';');
    const attempt = await f.prepare(async prepared => {
      expect(prepared.sandboxTransitionSha256).toBe(sandboxTransition.sha256);
      expect(existsSync(f.marker)).toBe(false);
      const shim = `/proc/${prepared.init.birth.pid}`;
      // the private source and env selector are both absent while the shim waits
      expect(existsSync(`${shim}/root${sandboxTransition.path}`)).toBe(false);
      expect(readFileSync(`${shim}/environ`, 'utf8')).not.toContain('CODEX_RAC_SANDBOX_TRANSITION_FD');
      const fds = await readdir(`${shim}/fd`);
      expect(fds.map(fd => readlinkSync(`${shim}/fd/${fd}`)).filter(target => target === '/memfd:rac-codex-sandbox-transition (deleted)')).toHaveLength(1);
    }, { sandboxTransition, args: ['-I', '-S', '-B', '-c', program, sandboxTransition.path] });
    await attempt.release();
    expect(await booted(f.marker)).toEqual({ payload, name: '/memfd:rac-codex-sandbox-transition (deleted)', links: 0,
      flags: 0, seals: 15, sourceVisible: false });
  });

  // malformed custody or an inadmissible snapshot must never open the native gate
  it.each(['digest', 'inode', 'oversize', 'mode', 'hardlink', 'visible'] as const)('rejects a transition with invalid %s', async kind => {
    const f = await fixture();
    const path = join(kind === 'visible' ? f.spec.cwd : f.path, 'sandbox-transition');
    const selected = await transitionSource(path, kind === 'oversize' ? 'x'.repeat(131073) : 'fixture');
    // change exactly one selection fact before the staging read
    if (kind === 'mode') await chmod(path, 0o644);
    // another name would make otherwise matching bytes unsafe to project
    if (kind === 'hardlink') await link(path, `${path}.alias`);
    const sandboxTransition = kind === 'digest' ? { ...selected, sha256: '1'.repeat(64) }
      : kind === 'inode' ? { ...selected, inode: '0' } : selected;
    const persisted = vi.fn();
    await expect(f.prepare(persisted, { sandboxTransition })).rejects.toThrow('Conductor containment preparation failed');
    expect(persisted).not.toHaveBeenCalled();
    expect(existsSync(f.marker)).toBe(false);
  });

  // use a real native process without credentials, a thread, model inference or external networking
  it.runIf(nativeAliasCandidate !== undefined)('accounts a live actual native alias without retaining any symlink on the host', async () => {
    const f = await fixture();
    const poolPath = join(f.path, 'pool');
    await mkdir(poolPath, { mode: 0o700 });
    const identity = await lstat(poolPath, { bigint: true });
    const location = { path: poolPath, device: String(identity.dev), inode: String(identity.ino), uid: Number(identity.uid) };
    const pool = openCodexConductorPrivatePool({ directory: location, key: Buffer.alloc(32, 73), current: () => true,
      freshDirectory: () => true, verifyRetired: () => false });
    try {
      expect(pool.initialize().ok).toBe(true);
      const selected = { ownerAgentId: 'fixture', generation: 'fixture' };
      const reservation = pool.reserve({ ...selected, descriptorSha256: '1'.repeat(64), retainedBytes: 4 * 1024 ** 2, peakBytes: 8 * 1024 ** 2 });
      // never continue with an unowned fixture allocation
      if (!reservation.ok) throw new Error('fixture pool refused');
      const homeSource = join(reservation.value.directory.path, 'home');
      const tempSource = join(reservation.value.directory.path, 'temp');
      await mkdir(homeSource, { mode: 0o700 });
      await mkdir(tempSource, { mode: 0o700 });
      await writeFile(f.spec.config.path, '');
      await writeFile(f.spec.requirements.path, '');
      const candidate = await realpath(nativeAliasCandidate!);
      const empty = createHash('sha256').update('').digest('hex');
      const attempt = await f.prepare(async () => undefined, { homeSource, tempSource, credentialDirectory: undefined,
        program: { path: candidate, sha256: createHash('sha256').update(await readFile(candidate)).digest('hex') },
        config: { ...f.spec.config, sha256: empty }, requirements: { ...f.spec.requirements, sha256: empty },
        args: ['app-server', '--listen', 'stdio://', '--strict-config', '--ignore-project-config'] });
      const active = await attempt.release();
      const guest = `/proc/${active.birth.pid}/root/role/home/tmp/arg0-linux`;
      await vi.waitFor(async () => {
        const aliases = await readdir(guest);
        expect(aliases).toHaveLength(1);
        expect(readlinkSync(join(guest, aliases[0]!, 'codex-linux-sandbox'))).toBe('/runtime/codex');
      }, { timeout: 5000 });
      // startup metadata can be writing; only a stable independently measured pool proves admission
      await vi.waitFor(() => expect(pool.lookup(selected).ok).toBe(true), { timeout: 5000 });
      expect(await readdir(join(homeSource, 'tmp', 'arg0-linux'))).toEqual([]);
      await attempt.retire();
      expect(pool.lookup(selected).ok).toBe(true);
      expect(await readdir(join(homeSource, 'tmp', 'arg0-linux'))).toEqual([]);
    } finally { pool.close(); }
  }, 20000);

  // each late change is refused before the one-shot native exec byte
  it.each(['guest-file', 'backing-inode', 'guest-mode'] as const)('refuses changed private helper %s before native execution', async change => {
    const f = await fixture();
    const attempt = await f.prepare(async prepared => {
      const guest = `/proc/${prepared.init.birth.pid}/root/role/home/tmp/arg0-linux`;
      // mutate exactly one staged boundary in each independent case
      if (change === 'guest-file') await writeFile(join(guest, 'unexpected'), 'fixture');
      // guest mode changes cannot be hidden by the backing stub
      if (change === 'guest-mode') await chmod(guest, 0o755);
      // replacing the fixed backing name must invalidate the pinned object
      if (change === 'backing-inode') {
        const original = join(f.spec.homeSource, 'tmp', 'arg0-linux');
        await rename(original, `${original}.old`);
        await mkdir(original, { mode: 0o700 });
      }
    });
    await expect(attempt.release()).rejects.toThrow();
    expect(existsSync(f.marker)).toBe(false);
  });

  // app-owned helper links must never enter the host profile or survive the physical namespace
  it('keeps native helper aliases on a bounded private mount with an empty backing stub', async () => {
    const f = await fixture();
    const program = [
      'import json,os,time',
      'from pathlib import Path',
      'base=Path("/role/home/tmp/arg0-linux")',
      'base.mkdir(parents=True,exist_ok=True)',
      'alias=base/"codex-arg0AAAAAA"',
      'alias.mkdir(mode=0o700)',
      'os.symlink("/runtime/codex",alias/"codex-linux-sandbox")',
      'Path("booted.json").write_text(json.dumps(dict(privateDevice=base.stat().st_dev)))',
      'time.sleep(60)',
    ].join(';');
    const attempt = await f.prepare(async () => undefined, { args: ['-I', '-S', '-B', '-c', program] });
    const active = await attempt.release();
    const observed = await booted(f.marker);
    const stub = join(f.spec.homeSource, 'tmp', 'arg0-linux');
    expect(await readdir(stub)).toEqual([]);
    expect(statSync(stub).mode & 0o7777).toBe(0o700);
    expect(observed.privateDevice).not.toBe(statSync(stub).dev);
    expect(readlinkSync(`/proc/${active.birth.pid}/root/role/home/tmp/arg0-linux/codex-arg0AAAAAA/codex-linux-sandbox`)).toBe('/runtime/codex');
    await attempt.retire();
    expect(await readdir(stub)).toEqual([]);
    expect(() => statSync(`/proc/${active.birth.pid}/root/role/home/tmp/arg0-linux`)).toThrow();
  });

  // untrusted temporary links and permissions must not poison retained private storage
  it('keeps model scratch ephemeral, bounded and separate from its private backing', async () => {
    const f = await fixture();
    const program = [
      'import json,os,time',
      'from pathlib import Path',
      'scratch=Path("/role/tmp")',
      'os.symlink("/runtime/codex",scratch/"tool-link")',
      'os.chmod(scratch,0o755)',
      'Path("booted.json").write_text(json.dumps(dict(device=scratch.stat().st_dev,bytes=os.statvfs(scratch).f_blocks*os.statvfs(scratch).f_frsize)))',
      'time.sleep(60)'
    ].join(';');
    const attempt = await f.prepare(async () => undefined, { args: ['-I', '-S', '-B', '-c', program] });
    await attempt.release();
    const observed = await booted(f.marker);
    expect(observed.device).not.toBe(statSync(f.spec.tempSource).dev);
    expect(observed.bytes).toBe(128 * 1024 ** 2);
    expect(await readdir(f.spec.tempSource)).toEqual([]);
    expect(statSync(f.spec.tempSource).mode & 0o7777).toBe(0o700);
    await attempt.retire();
    expect(await readdir(f.spec.tempSource)).toEqual([]);
    expect(statSync(f.spec.tempSource).mode & 0o7777).toBe(0o700);
  });

  // a different credential inode may not cross even the paused staging boundary
  it('refuses a mismatched exact selected credential-directory identity', async () => {
    const f = await fixture();
    const dir = statSync(f.spec.credentialDirectory!, { bigint: true });
    const persist = vi.fn(async () => undefined);
    await expect(f.prepare(persist, { credentialDirectoryIdentity: { device: String(dir.dev), inode: '0', uid: Number(dir.uid) } })).rejects.toThrow();
    expect(persist).not.toHaveBeenCalled();
    expect(existsSync(f.marker)).toBe(false);
  });

  // reject a replacement switched in after the actual original credential file descriptor was inherited
  it('retires the prepared namespace without release after credential-directory replacement', async () => {
    const f = await fixture();
    const path = f.spec.credentialDirectory!;
    const dir = statSync(path, { bigint: true });
    const attempt = await f.prepare(async () => undefined, { credentialDirectoryIdentity: { device: String(dir.dev), inode: String(dir.ino), uid: Number(dir.uid) } });
    await rename(path, path + '-old');
    await mkdir(path, { mode: 0o700 });
    await expect(attempt.release()).rejects.toThrow();
    expect(existsSync(f.marker)).toBe(false);
  });

  it('persists a gated empty-root attempt before exactly one native exec', async () => {
    const { spec, outside, marker, prepare } = await fixture();
    let record: CodexConductorPrepared | undefined;
    let staged: string | undefined;
    const attempt = await prepare(async current => {
      record = current;
      const pid = current.init.birth.pid;
      const root = `/proc/${pid}/root`;
      expect(current.init.namespacePid).toBe(1);
      expect(current.init.children).toEqual([]);
      expect(current.init.parentPid).toBe(current.monitor.pid);
      const hostRoot = statSync('/', { bigint: true });
      expect(current.init.root).not.toEqual({ device: String(hostRoot.dev), inode: String(hostRoot.ino) });
      // every staged namespace must differ from the caller in private fixture mode
      for (const [name, namespace] of Object.entries(current.init.namespaces)) expect(namespace).not.toBe(readlinkSync(`/proc/self/ns/${name}`));
      expect(existsSync(`${root}/etc/ssl/certs`)).toBe(true);
      expect(existsSync(`${root}/etc/ssl/private`)).toBe(false);
      expect(existsSync(`${root}${outside}`)).toBe(false);
      expect(existsSync(`${root}${spec.credentialDirectory}`)).toBe(false);
      expect(existsSync(`${root}${spec.cwd}/missing`)).toBe(false);
      expect(existsSync(`${root}${spec.cwd}/.codex/blocked.toml`)).toBe(false);
      expect(readFileSync(`${root}${spec.cwd}/readonly/protected.txt`, 'utf8')).toBe('fixture only');
      expect(readlinkSync(`/proc/${pid}/exe`)).toMatch(/python3/u);
      expect(existsSync(marker)).toBe(false);
      staged = stageDirectory(pid);
      expect(statSync(staged).mode & 0o7777).toBe(0o700);
      expect(statSync(join(staged, 'codex')).mode & 0o7777).toBe(0o555);
      expect(statSync(join(staged, 'codex-code-mode-host')).mode & 0o7777).toBe(0o555);
      expect(existsSync(`${root}${staged}`)).toBe(false);
      // mutating host originals after staging must not affect the frozen copies
      await writeFile(spec.config.path, 'modified config');
      await writeFile(spec.requirements.path, 'modified requirements');
      await writeFile(spec.egress.path, 'modified egress');
      await writeFile(spec.program.path, 'modified executable');
    }, { helper: spec.program });
    expect(record).toBe(attempt.prepared);
    expect(existsSync(marker)).toBe(false);
    const active = await attempt.release();
    expect(active.birth).toEqual(attempt.prepared.init.birth);
    expect(active.namespaces).toEqual(attempt.prepared.init.namespaces);
    expect(active.mountsSha256).toBe(attempt.prepared.init.mountsSha256);
    expect(existsSync(staged!)).toBe(true);
    expect(await booted(marker)).toMatchObject({
      pid: 1, exe: '/runtime/codex', helper: '/runtime/codex-code-mode-host', home: '/role/home', outside: false,
      hidden: [], config: 'frozen role config', requirements: 'frozen managed config',
      credential: 'synthetic only', egress: '{"schema":"codex-application-egress/v1","origins":[]}',
    });
    const receipt = attempt.observe();
    expect(receipt.children).toHaveLength(1);
    await expect(attempt.release()).rejects.toThrow(/cannot release/u);
    await attempt.retire();
    expect(existsSync(staged!)).toBe(false);
    const terminal = await attempt.waitForExit();
    expect(terminal.signal !== null || terminal.code !== null).toBe(true);
    expect(() => attempt.observe()).toThrow(/process changed/u);
    // the exact released child is gone even though it was still sleeping
    expect(existsSync(`/proc/${receipt.children[0]}/ns/pid`)).toBe(false);
  }, 30_000);

  // even an intact inode cannot release if its staged bytes changed
  it('rehashes named executable bytes immediately before releasing the shim', async () => {
    const f = await fixture();
    const attempt = await f.prepare(async () => undefined);
    const staged = stageDirectory(attempt.prepared.init.birth.pid);
    const program = join(staged, 'codex');
    await chmod(program, 0o755);
    await writeFile(program, 'changed staged bytes');
    await chmod(program, 0o555);
    await expect(attempt.release()).rejects.toThrow(/native release failed/u);
    expect(existsSync(f.marker)).toBe(false);
    expect(existsSync(staged)).toBe(false);
  }, 30_000);

  // an unknown pathname replacement is neither a valid executable nor a cleanup target
  it('retires without booting and preserves a substitution at the original executable name', async () => {
    const f = await fixture();
    const attempt = await f.prepare(async () => undefined);
    const pid = attempt.prepared.init.birth.pid;
    const staged = stageDirectory(pid);
    const program = join(staged, 'codex');
    const preserved = join(staged, 'original-fixture');
    await rename(program, preserved);
    await writeFile(program, 'foreign fixture entry', { mode: 0o555 });
    try {
      await expect(attempt.release()).rejects.toThrow();
      expect(existsSync(f.marker)).toBe(false);
      expect(existsSync(`/proc/${pid}/ns/pid`)).toBe(false);
      expect(await readFile(program, 'utf8')).toBe('foreign fixture entry');
      expect(existsSync(preserved)).toBe(true);
    } finally {
      // only the test owns these substitutions and can remove them after process death
      if (!existsSync(`/proc/${pid}/ns/pid`)) {
        f.attempts.splice(f.attempts.indexOf(attempt), 1);
        await rm(staged, { recursive: true, force: true });
      }
    }
  }, 30_000);

  // frozen worker model metadata is an anonymous readonly data projection, not executable
  it('pins the bounded model catalog at the one fixed guest path', async () => {
    const f = await fixture();
    const path = join(f.path, 'model-catalog.json');
    const source = '{"models":[]}';
    await writeFile(path, source, { mode: 0o600 });
    const sha256 = createHash('sha256').update(source).digest('hex');
    const attempt = await f.prepare(async current => {
      const taskRoot = `/proc/${current.init.birth.pid}/root`;
      const projected = `${taskRoot}/runtime/model-catalog.json`;
      expect(current.modelCatalogSha256).toBe(sha256);
      expect(statSync(projected).mode & 0o7777).toBe(0o444);
      await writeFile(path, 'changed model fixture');
      expect(await readFile(projected, 'utf8')).toBe(source);
    }, { modelCatalog: { path, sha256 } });
    await attempt.retire();
  }, 30_000);

  it('preserves only the intentional host net namespace and retires a closed gate', async () => {
    const { marker, prepare, spec } = await fixture();
    const storage = join(spec.cwd, '.role-state');
    const homeSource = join(storage, 'home');
    const tempSource = join(storage, 'tmp');
    // stage private sources inside the worktree behind an exact enclosing mask
    for (const source of [storage, homeSource, tempSource]) await mkdir(source, { mode: 0o700 });
    await writeFile(join(homeSource, 'control-sentinel'), 'synthetic holder state');
    const attempt = await prepare(async current => {
      const root = `/proc/${current.init.birth.pid}/root`;
      expect(existsSync(`${root}${homeSource}/control-sentinel`)).toBe(false);
    }, { network: 'host-managed-provider', credentialDirectory: undefined, homeSource, tempSource, hiddenPaths: [...spec.hiddenPaths, storage] });
    expect(attempt.prepared.init.namespaces.net).toBe(readlinkSync('/proc/self/ns/net'));
    expect(attempt.prepared.init.namespaces.ipc).not.toBe(readlinkSync('/proc/self/ns/ipc'));
    await attempt.retire();
    await expect(attempt.release()).rejects.toThrow(/cannot release/u);
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it('does not release an attempt whose durable preparation fails', async () => {
    const { marker, prepare } = await fixture();
    let prepared: CodexConductorPrepared | undefined;
    await expect(prepare(async value => {
      prepared = value;
      throw new Error('synthetic disk failure');
    })).rejects.toThrow(/containment preparation failed/u);
    expect(prepared).toBeDefined();
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(`/proc/${prepared!.init.birth.pid}/ns/pid`)).toBe(false);
  }, 30_000);
});

describe('Codex Conductor containment refusal', () => {
  it('refuses bad source fingerprints before invoking the persistence gate', async () => {
    const { marker, spec, prepare } = await fixture();
    await expect(prepare(async () => { throw new Error('unexpected persist'); }, {
      program: { ...spec.program, sha256: '0'.repeat(64) },
    })).rejects.toMatchObject({ cause: { message: 'Conductor containment fingerprint changed' } });
    expect(existsSync(marker)).toBe(false);
  });

  it('does not use a symlinked workspace mask or mount its absent descendants', async () => {
    const { spec, outside, marker, prepare } = await fixture();
    const link = join(spec.cwd, 'aliased-dir');
    await symlink(outside, link);
    await expect(prepare(async () => { throw new Error('unexpected persist'); }, {
      hiddenPaths: [join(link, 'missing')],
    })).rejects.toMatchObject({ cause: { message: 'Conductor workspace overlay aliased' } });
    expect(existsSync(marker)).toBe(false);
  });
  // custom trust is explicit immutable public data rather than a host key-store mount
  it('freezes only validated public certificate authorities and records their digest', async () => {
    const f = await fixture();
    const pem = readFileSync('/etc/ssl/certs/ca-certificates.crt', 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/u)![0];
    const path = join(f.path, 'ca.pem');
    await writeFile(path, pem, { mode: 0o600 });
    const certificateAuthority = { path, sha256: createHash('sha256').update(pem).digest('hex') };
    const attempt = await f.prepare(async record => {
      expect(record.certificateAuthoritySha256).toBe(certificateAuthority.sha256);
      const root = `/proc/${record.init.birth.pid}/root`;
      expect(readFileSync(`${root}/runtime/ca.pem`, 'utf8')).toBe(pem);
      expect(existsSync(`${root}/etc/ssl/private`)).toBe(false);
      // changing the host source cannot change the already copied trust bytes
      await writeFile(path, 'changed source');
      expect(readFileSync(`${root}/runtime/ca.pem`, 'utf8')).toBe(pem);
    }, { certificateAuthority });
    await attempt.retire();
  });

  // never boot even a metadata consumer with private or malformed pem data
  it.each(['-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----', 'not a certificate'])('rejects nonpublic certificate bundle input', async pem => {
    const f = await fixture();
    const path = join(f.path, 'invalid-ca.pem');
    await writeFile(path, pem, { mode: 0o600 });
    let persisted = false;
    await expect(f.prepare(async () => { persisted = true; }, {
      certificateAuthority: { path, sha256: createHash('sha256').update(pem).digest('hex') }
    })).rejects.toThrow();
    expect(persisted).toBe(false);
    expect(existsSync(f.marker)).toBe(false);
  });

  // replace a valid ca after its read with a private pem matching the requested hash
  it('never projects a private pem swapped between validation and admission', async () => {
    const f = await fixture();
    const publicPem = readFileSync('/etc/ssl/certs/ca-certificates.crt', 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/u)![0];
    const privatePem = '-----BEGIN PRIVATE KEY-----\nsynthetic-only\n-----END PRIVATE KEY-----';
    const path = join(f.path, 'raced-ca.pem');
    const replacement = join(f.path, 'private-fixture');
    await writeFile(path, publicPem, { mode: 0o600 });
    await writeFile(replacement, privatePem, { mode: 0o600 });
    const handle = await open(path, 'r');
    const prototype = Object.getPrototypeOf(handle) as { read(this: FileHandle, buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number; buffer: Buffer }> };
    await handle.close();
    const original = prototype.read;
    let swapped = false;
    const swap = vi.spyOn(prototype, 'read').mockImplementation(async function (this: FileHandle, buffer, offset, length, position) {
      const result = await original.call(this, buffer, offset, length, position);
      // reproduce a real replacement exactly after reading the old inode
      if (!swapped && readlinkSync(`/proc/self/fd/${this.fd}`) === path) {
        await rename(replacement, path);
        swapped = true;
      }
      return result;
    });
    const persist = vi.fn(async () => undefined);
    try {
      await expect(f.prepare(persist, { certificateAuthority: {
        path, sha256: createHash('sha256').update(privatePem).digest('hex')
      } })).rejects.toThrow();
    } finally {
      swap.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(privatePem);
    expect(persist).not.toHaveBeenCalled();
    expect(existsSync(f.marker)).toBe(false);
  });

  // an otherwise valid ca wrapper cannot hide unparsed bytes in its der body
  it('rejects trailing non-certificate bytes within a valid pem label', async () => {
    const f = await fixture();
    const publicPem = readFileSync('/etc/ssl/certs/ca-certificates.crt', 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/u)![0];
    const body = Buffer.concat([new X509Certificate(publicPem).raw, Buffer.from('synthetic private bytes')]);
    const pem = `-----BEGIN CERTIFICATE-----\n${body.toString('base64')}\n-----END CERTIFICATE-----`;
    const path = join(f.path, 'extra-bytes.pem');
    await writeFile(path, pem, { mode: 0o600 });
    const persist = vi.fn(async () => undefined);
    await expect(f.prepare(persist, { certificateAuthority: {
      path, sha256: createHash('sha256').update(pem).digest('hex')
    } })).rejects.toThrow();
    expect(persist).not.toHaveBeenCalled();
  });

});
