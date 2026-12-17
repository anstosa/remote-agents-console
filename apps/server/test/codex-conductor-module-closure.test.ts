import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { run, tmuxFormatLiteral } from '../src/tmux/command.js';
import { codexConductorModuleClosureLoader, type CodexConductorModuleClosure } from '../src/transports/codex-conductor-module-closure.js';

const actual = process.env.RAC_CODEX_CONDUCTOR_MODULE_CLOSURE_ACTUAL === '1';
const inCompose = process.env.RAC_CODEX_CONDUCTOR_MODULE_CLOSURE_COMPOSE === '1';
const sealedListener = process.env.RAC_CODEX_CONDUCTOR_SEALED_LISTENER === '1';
const schema = 'rac-codex-conductor-module-closure/v1';
const entry = 'app/transports/codex-conductor-host-bootstrap.js';
const refused = 'Conductor frozen module closure unavailable';
const loaderUrl = 'data:text/javascript;base64,' + Buffer.from(codexConductorModuleClosureLoader).toString('base64');

// the only executable setup is the fixed verifier and already approved test hook code
const harness = `import { readFileSync } from 'node:fs';
const { loadCodexConductorModuleClosure } = await import(${JSON.stringify(loaderUrl)});
const expected = process.argv[1];
try {
  const namespace = await loadCodexConductorModuleClosure(readFileSync(0), expected);
  const result = typeof namespace.fixture === 'function'
    ? await namespace.fixture()
    : await namespace.startCodexConductorHostBootstrap({});
  console.log(JSON.stringify({ result, node: process.versions.node }));
} catch (error) {
  console.log(JSON.stringify({ refused: error instanceof Error && error.message === ${JSON.stringify(refused)}, node: process.versions.node,
    unsupportedGraph: error?.code === 'codex_conductor_module_graph_unsupported' }));
  process.exitCode = 1;
}`;

// keep fixture manifests byte-exact and provide expected integrity separately
function sha(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

// project only the known fixture files and their exact declared edges
function moduleRow(id: string, source: string, edges: Array<[string, string]> = [], format = 'module') {
  return { id, format, sha256: sha(source), source: Buffer.from(source).toString('base64'), edges };
}

// construct an in-memory source bundle without giving the producer arbitrary source paths
function wire(modules: Array<ReturnType<typeof moduleRow>>): string { return JSON.stringify({ schema, entry, modules }); }

// exercise a fresh actual runtime with path reads forbidden by the node permission boundary
async function fresh(manifest: string, fingerprint = sha(manifest), compose = inCompose) {
  const args = ['--permission', '--input-type=module', '-e', harness, '--', fingerprint];
  const result = compose
    ? await run('docker', ['compose', 'exec', '-T', 'remote-agent-console', 'node', ...args], manifest, 12_000)
    : await run(process.execPath, args, manifest, 10_000);
  return { code: result.code, timedOut: result.timedOut, output: JSON.parse(result.stdout) as Record<string, unknown> };
}

// the real emitted producer must use node's resolution rather than a test module shim
async function capturedArtifact(): Promise<CodexConductorModuleClosure> {
  const url = new URL('../dist/transports/codex-conductor-module-closure.js', import.meta.url).href;
  // use the manifest's wire ceiling instead of the tmux command's smaller log capture bound
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { captureCodexConductorModuleClosure } from ${JSON.stringify(url)};
    const captured = captureCodexConductorModuleClosure();
    if (!Object.isFrozen(captured)) process.exit(1);
    process.stdout.write(captured.manifestSha256 + '\\n' + captured.manifest);
  `], { timeout: 5_000, maxBuffer: 2 * 1024 * 1024 + 65, encoding: 'utf8' });
  const split = result.stdout.indexOf('\n');
  const manifestSha256 = result.stdout.slice(0, split);
  // a missing or malformed compiled fingerprint is not a captured artifact
  if (split !== 64 || !/^[a-f0-9]{64}$/u.test(manifestSha256) || result.stderr !== '') throw new Error('Built closure capture unavailable');
  return { manifest: result.stdout.slice(split + 1), manifestSha256 };
}

describe('frozen Codex Conductor host code', () => {
  // the source may change or vanish before a fresh node loads the verified copy
  it('links matching esm bytes without installed or original files', async () => {
    const root = await mkdtemp('/tmp/rac-module-closure-test-');
    try {
      const source = 'import value from "./fixture.mjs"; export function fixture() { return value; }';
      const child = 'import { text } from "./nested.mjs"; export default { value: text, virtual: import.meta.filename };';
      const inner = 'export const text = "original captured bytes";';
      // keep source ownership explicit then mutate and remove it after capture
      const files = ['entry.mjs', 'fixture.mjs', 'nested.mjs'];
      for (const [index, text] of [source, child, inner].entries()) await writeFile(join(root, files[index]!), text, { mode: 0o600, flag: 'wx' });
      const [first, second, third] = await Promise.all(files.map(file => readFile(join(root, file), 'utf8')));
      const manifest = wire([
        moduleRow(entry, first!, [['./fixture.mjs', 'app/transports/fixture.mjs']]),
        moduleRow('app/transports/fixture.mjs', second!, [['./nested.mjs', 'app/transports/nested.mjs']]),
        moduleRow('app/transports/nested.mjs', third!),
      ]);
      await writeFile(join(root, 'entry.mjs'), 'throw new Error("uncaptured payload");');
      await rm(join(root, 'nested.mjs'));
      const result = await fresh(manifest);
      expect(result).toMatchObject({ code: 0, output: { result: { value: 'original captured bytes',
        virtual: expect.stringMatching(/^\/__rac_codex_conductor_modules__\/[a-f0-9]{64}\/app\/transports\/fixture\.mjs\.mjs$/u) } } });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // an unchanged digest label or a tampered member cannot authorize altered code
  it('rejects wrong bundle and individual source fingerprints', async () => {
    const manifest = wire([moduleRow(entry, 'export function fixture() { return "known"; }')]);
    await expect(fresh(manifest, '0'.repeat(64))).resolves.toMatchObject({ code: 1, output: { refused: true } });
    const changed = wire([{ ...moduleRow(entry, 'export function fixture() { return "known"; }'), source: Buffer.from('export const substituted = true;').toString('base64') }]);
    await expect(fresh(changed)).resolves.toMatchObject({ code: 1, output: { refused: true } });
  });

  // unknown edges never reach the node resolver, even after the entry was imported
  it.each(['zod', './not-in-manifest.js', 'node:worker_threads', 'file:///etc/passwd', 'data:text/javascript,export default 0',
    'https://example.invalid/host.js'])('refuses undeclared dynamic specifier %s', async specifier => {
    const manifest = wire([moduleRow(entry, `export async function fixture() { await import(${JSON.stringify(specifier)}); }`)]);
    await expect(fresh(manifest)).resolves.toMatchObject({ code: 1, output: { refused: true } });
  });

  // no imported commonjs can consult the default resolver underneath the hooks
  it('refuses a commonjs graph before linking the entry', async () => {
    const manifest = wire([
      moduleRow(entry, 'import value from "./fixture.js"; export function fixture() { return value(); }', [['./fixture.js', 'app/transports/fixture.js']]),
      moduleRow('app/transports/fixture.js', 'module.exports = () => require("node:worker_threads");', [], 'commonjs'),
    ]);
    await expect(fresh(manifest)).resolves.toMatchObject({ code: 1, output: { refused: true, unsupportedGraph: true } });
    const disguised = wire([
      moduleRow(entry, 'import "./fixture.cjs";', [['./fixture.cjs', 'app/transports/fixture.cjs']]),
      moduleRow('app/transports/fixture.cjs', 'export function fixture() {}'),
    ]);
    await expect(fresh(disguised)).resolves.toMatchObject({ code: 1, output: { refused: true, unsupportedGraph: true } });
  });

  // even an authenticated manifest must have representable, complete edge targets
  it.each([
    [['./fixture.js', 'app/transports/absent.js']],
    [['node:worker_threads', 'node:worker_threads']],
    [['file:///tmp/known.js', 'app/transports/known.js']],
    [['./fixture.js', 'app/transports/fixture.js'], ['./fixture.js', 'app/transports/fixture.js']],
  ].map(edges => ({ edges: edges as Array<[string, string]> })))('refuses malformed or foreign edges without executing the entry', async ({ edges }) => {
    const manifest = wire([moduleRow(entry, 'export function fixture() { return "unavailable"; }', edges)]);
    await expect(fresh(manifest)).resolves.toMatchObject({ code: 1, output: { refused: true } });
  });

  // a known builtin is available only when declared for this parent
  it('links an explicitly allowed builtin without granting other module paths', async () => {
    const manifest = wire([moduleRow(entry, 'import { basename } from "node:path"; export function fixture() { return basename("/fixture/known"); }',
      [['node:path', 'node:path']])]);
    await expect(fresh(manifest)).resolves.toMatchObject({ code: 0, output: { result: 'known' } });
  });

  // an obsolete edge must not silently remain available to the running closure
  it('refuses approved but unused imports in this fixed static graph', async () => {
    const manifest = wire([moduleRow(entry, 'export function fixture() { return "unexpected"; }', [['node:path', 'node:path']])]);
    await expect(fresh(manifest)).resolves.toMatchObject({ code: 1, output: { refused: true } });
  });

  // opt in to fingerprint the actual built server graph and installed zod only
  it.skipIf(!actual)('loads the fixed compiled bootstrap graph before any actual admission', async () => {
    const captured = await capturedArtifact();
    expect(captured.manifestSha256).toBe(sha(captured.manifest));
    const decoded = JSON.parse(captured.manifest) as { entry: string; modules: Array<{ id: string }> };
    expect(decoded.entry).toBe(entry);
    expect(decoded.modules.map(module => module.id)).toEqual(expect.arrayContaining([entry, 'zod/index.js', 'zod/v3/types.js',
      'app/transports/codex-conductor-control-socket.js', 'app/settings/contracts.js']));
    await expect(fresh(captured.manifest, captured.manifestSha256, false)).resolves.toMatchObject({
      code: 0, output: { result: { ok: false, reason: 'missing-admission' } },
    });
  });

  // separately exercise the exact node image that runs in the selected compose service
  it.skipIf(!inCompose)('links the complete frozen graph on the target compose node with path reads denied', async () => {
    const captured = await capturedArtifact();
    await expect(fresh(captured.manifest, captured.manifestSha256, true)).resolves.toMatchObject({
      code: 0, output: { node: expect.stringMatching(/^\d+\.\d+\.\d+$/u), result: { ok: false, reason: 'missing-admission' } },
    });
  });
});

// copy only the current compose node from its kernel-selected executable
const imageFixture = String.raw`
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
const input = openSync('/proc/self/exe', 'r');
const state = fstatSync(input, { bigint: true });
if (!state.isFile() || state.size <= 0n || state.size > 134217728n) throw new Error('fixture image unavailable');
const output = openSync(process.argv[1], 'wx', 0o400);
const hash = createHash('sha256');
const buffer = Buffer.alloc(1024 * 1024);
let total = 0;
// derive the digest from exactly the bounded code bytes written to the owned fixture
while (total < Number(state.size)) {
  const count = readSync(input, buffer, 0, Math.min(buffer.length, Number(state.size) - total), total);
  if (count < 1) throw new Error('fixture image short');
  let offset = 0;
  // a partial write may not shorten the image or stall the fixture
  while (offset < count) {
    const written = writeSync(output, buffer, offset, count - offset);
    if (written < 1) throw new Error('fixture copy incomplete');
    offset += written;
  }
  hash.update(buffer.subarray(0, count));
  total += count;
}
const after = fstatSync(input, { bigint: true });
if (after.ctimeNs !== state.ctimeNs || after.mtimeNs !== state.mtimeNs || after.size !== state.size) throw new Error('fixture image changed');
const entry = fstatSync(output, { bigint: true });
closeSync(output);
closeSync(input);
// return only content-free selectors for the existing local host bridge
console.log(JSON.stringify({ sha256: hash.digest('hex'), version: process.versions.node, device: String(entry.dev), inode: String(entry.ino),
  tmux: process.env.RAC_TMUX_BIN, tmuxDirectory: process.env.RAC_HOST_TMUX_DIR, checkout: process.env.RAC_HOST_REPOSITORY }));
`;

// run the fixture from a write-sealed memfd, never from its temporary file path
const execSealedFixture = String.raw`
import fcntl, hashlib, os, stat, sys
path, root, raw = sys.argv[1:]
proof = __import__('json').loads(raw)
# keep the tmux command bounded and never run a replaced driver file
d = os.open(os.path.join(root, 'driver'), os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
try:
    driver = os.read(d, 65537)
    assert len(driver) <= 65536 and not os.read(d, 1)
    assert hashlib.sha256(driver).hexdigest() == proof['driverSha256']
finally:
    os.close(d)
source = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
entry = os.fstat(source)
assert entry.st_nlink == 1 and stat.S_IMODE(entry.st_mode) == 0o400 and entry.st_uid == os.getuid()
assert str(entry.st_dev) == proof['device'] and str(entry.st_ino) == proof['inode'] and 0 < entry.st_size <= 134217728
assert os.pread(source, 6, 0) == bytes((127,69,76,70,2,1))
fd = os.memfd_create('rac-sealed-listener-test', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
count = 0
# copy only the verified bounded input into the executor's new image
while count < entry.st_size:
    data = os.read(source, min(1048576, entry.st_size - count))
    assert data
    count += len(data)
    page = memoryview(data)
    while page:
        n = os.write(fd, page)
        assert n > 0
        page = page[n:]
os.close(source)
os.fchmod(fd, 0o500)
seals = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
fcntl.fcntl(fd, fcntl.F_ADD_SEALS, seals)
assert fcntl.fcntl(fd, fcntl.F_GET_SEALS) & seals == seals
os.lseek(fd, 0, os.SEEK_SET)
# authenticate the sealed data before any execution of the published node image
digest = hashlib.sha256()
while data := os.read(fd, 1048576):
    digest.update(data)
assert digest.hexdigest() == proof['sha256']
os.chdir('/')
os.execve(fd, ['node', '--input-type=module', '-e', driver.decode('utf8'), '--', root, raw], {'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'})
`;

// drive the real holder through the fixed frozen entry with no admin or production key
const listenerFixture = String.raw`
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
const [root, raw] = process.argv.slice(1);
const data = JSON.parse(raw);
const { loadCodexConductorModuleClosure } = await import(${JSON.stringify(loaderUrl)});
const sha = value => createHash('sha256').update(value).digest('hex');
const pathFor = name => join(root, name);
function require(condition) { if (!condition) throw new Error('fixture unavailable'); }
// create tightly owned, disjoint paths under this generation only
function directory(name) {
  const path = pathFor(name);
  mkdirSync(path, { mode: 0o700 });
  const s = lstatSync(path, { bigint: true });
  return { path, device: String(s.dev), inode: String(s.ino), uid: Number(s.uid) };
}
function file(path, value) {
  if (value !== undefined) writeFileSync(path, value, { flag: 'wx', mode: 0o600 });
  const s = lstatSync(path, { bigint: true });
  return { path, device: String(s.dev), inode: String(s.ino), sha256: sha(readFileSync(path)) };
}
function send(socket, row) { socket.write(JSON.stringify(row) + '\n'); }
const stop = Object.freeze({ synthetic: true });
const controller = new AbortController();
let host;
let socket;
let phase = 'image';
const timer = setTimeout(() => { socket?.destroy(); controller.abort(); }, 18000);
try {
  // verify the old executable pathname could not be reused for the listener
  require(readlinkSync('/proc/self/exe') === '/memfd:rac-sealed-listener-test (deleted)'
    && !existsSync(process.execPath) && process.versions.node === data.version);
  phase = 'graph';
  const bootstrap = await loadCodexConductorModuleClosure(readFileSync(pathFor('manifest')), data.manifestSha256);
  phase = 'publication';
  const directoryOwned = directory('bootstrap');
  const holderDirectory = directory('holder');
  const permitDirectory = directory('permits');
  const cwd = directory('work');
  // native runs only a bounded anonymous stdio metadata fixture
  writeFileSync(join(cwd.path, 'app-server'), [
    'import json,sys',
    'for line in sys.stdin:',
    '    item=json.loads(line)',
    '    if item.get("method")!="initialize": raise SystemExit(73)',
    '    print(json.dumps(dict(id=item["id"],result=dict(marker="sealed-listener-fixture"))),flush=True)',
  ].join('\n') + '\n', { flag: 'wx', mode: 0o600 });
  const scope = { ownerAgentId: 'fixture-owner', placeId: 'fixture:/sealed-holder', projectId: 'fixture-project', holderId: 'fixture-holder', generation: 'sealed-listener-fixture' };
  const descriptor = { schema: 'rac-codex-conductor-host-bootstrap/v1', scope, holderDirectory, permitDirectory,
    containment: { program: file(realpathSync('/usr/bin/python3')), config: file(pathFor('empty-config'), ''),
      requirements: file(pathFor('requirements'), ''), egress: file(pathFor('egress'), '{"schema":"codex-application-egress/v1","origins":[]}'),
      cwd, homeSource: directory('home'), tempSource: directory('scratch'), readOnlyPaths: [], hiddenPaths: [], network: 'private-fixture' },
    qualification: { evidenceSha256: 'a'.repeat(64), policySha256: 'b'.repeat(64), accountDigest: 'c'.repeat(64), catalogSha256: sha('[]') },
    selection: { kind: 'start', model: 'fixture-only', modelProvider: 'fixture', developerInstructions: 'Synthetic metadata only.' }, approvedCatalog: [] };
  // use a fixed toy key created only in test process memory
  const key = Buffer.alloc(32, 61);
  const source = await bootstrap.prepareCodexConductorHostBootstrap({ descriptor, directory: directoryOwned, derivedKey: key, answerKey: Buffer.alloc(32, 92),
    proveLocation: () => ({ current: () => true }) });
  require(source !== undefined);
  phase = 'holder';
  const outcome = await bootstrap.startCodexConductorHostBootstrap({ source, signal: controller.signal, qualify: () => ({
    prepared: (_binding, read) => read.programSha256 === descriptor.containment.program.sha256 && read.init.children.length === 0,
    release: (_binding, read) => read.configSha256 === descriptor.containment.config.sha256,
    observation: () => true, activation: () => true, controllerPeer: () => ({ current: () => true }),
    settlementSource: () => undefined, nativeSettlement: () => true,
    // this fixture admits only the fixed harmless metadata request
    nativeWrite: (request, enqueue) => { if (request.method !== 'initialize') return false; enqueue(); return true; },
    retirement: (_holder, witness) => witness === stop, revoke: () => undefined,
  }) });
  require(outcome.ok === true);
  host = outcome.host;
  const active = host.observe();
  require(active?.active.namespacePid === 1);
  const tasks = readdirSync('/proc/self/task');
  require(tasks.length < 256);
  const children = new Set(tasks.flatMap(task => readFileSync('/proc/self/task/' + task + '/children', 'utf8').trim().split(/\s+/u).filter(Boolean)));
  // the transferred listener's helper must be gone while the exact native monitor remains
  require(children.size === 1 && children.has(String(active.prepared.monitor.pid)));
  const inheritedImage = readdirSync('/proc/self/fd').some(fd => {
    try { return readlinkSync('/proc/self/fd/' + fd).includes('rac-sealed-listener-test'); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  });
  require(!inheritedImage);
  phase = 'protocol';
  socket = createConnection(host.path);
  socket.on('error', () => undefined);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  await once(socket, 'connect');
  async function receive() {
    const next = await lines.next();
    require(!next.done && Buffer.byteLength(next.value) < 16384);
    return JSON.parse(next.value);
  }
  // disclose the actual holder output only over its authenticated socket
  send(socket, { type: 'challenge', nonce: randomUUID(), after: 0 });
  const challenge = (await receive()).challenge;
  const mac = createHmac('sha256', key).update(JSON.stringify(['rac-codex-conductor-controller/v1', challenge.holderId, challenge.generation,
    challenge.controllerNonce, challenge.challengeId, challenge.epoch, challenge.after])).digest('hex');
  send(socket, { type: 'authenticate', challengeId: challenge.challengeId, mac });
  const attached = await receive();
  require(attached.type === 'attached' && attached.cut === 0 && attached.epoch === 1);
  send(socket, { type: 'activate', cut: attached.cut });
  require((await receive()).type === 'active');
  const id = 'rac-conductor-1-1';
  send(socket, { type: 'rpc', line: JSON.stringify({ id, method: 'initialize', params: { clientInfo: { name: 'sealed-listener-fixture', version: '1' },
    capabilities: { experimentalApi: true } } }) });
  const frame = await receive();
  const result = JSON.parse(frame.line);
  require(frame.type === 'frame' && result.id === id && result.result?.marker === 'sealed-listener-fixture');
  socket.destroy();
  phase = 'retirement';
  const terminal = await host.retire(stop);
  const retired = terminal?.phase === 'retired' && !existsSync('/proc/' + active.active.birth.pid) && !existsSync('/proc/' + active.prepared.monitor.pid);
  const endpoint = lstatSync(host.path, { bigint: true });
  require(retired && endpoint.isSocket() && String(endpoint.ino) === active.socket.ino);
  console.log(JSON.stringify({ exactVersion: process.versions.node, sealedImage: true, authenticatedMetadata: true,
    listenerHelperReaped: true, executableDescriptorClosed: true, nativeRetired: true, endpointRetained: true }));
} catch {
  console.log(JSON.stringify({ unavailable: phase }));
  process.exitCode = 1;
} finally {
  socket?.destroy();
  if (host !== undefined) await host.retire(stop);
  clearTimeout(timer);
}
`;

// quote only the fixed host scenario and its measured data arguments
function shellQuote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

describe('actual sealed host bootstrap listener', () => {
  // no live service configuration or account is modified by this separate synthetic host job
  it.skipIf(!sealedListener)('reexecs the sealed compose node through fd six and transfers its live listener', async () => {
    const checkout = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/u, '');
    const root = await mkdtemp(join(checkout, '.data', 'rac-fd6-'));
    let hostExitUnknown = false;
    try {
      const captured = await capturedArtifact();
      await writeFile(join(root, 'manifest'), captured.manifest, { flag: 'wx', mode: 0o400 });
      await writeFile(join(root, 'driver'), listenerFixture, { flag: 'wx', mode: 0o400 });
      const image = await run('docker', ['compose', 'exec', '-T', 'remote-agent-console', 'node', '--input-type=module', '-e',
        imageFixture, '--', join(root, 'node')], undefined, 12_000);
      expect(image.code).toBe(0);
      const proof = JSON.parse(image.stdout) as { sha256: string; version: string; device: string; inode: string; tmux: string; tmuxDirectory: string; checkout: string };
      expect(proof).toMatchObject({ checkout, sha256: expect.stringMatching(/^[a-f0-9]{64}$/u), tmux: expect.stringMatching(/^\//u),
        tmuxDirectory: expect.stringMatching(/^\//u) });
      const script = ['/usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 /usr/bin/python3 -I -S -B -c',
        shellQuote(execSealedFixture), shellQuote(join(root, 'node')), shellQuote(root),
        shellQuote(JSON.stringify({ ...proof, manifestSha256: captured.manifestSha256, driverSha256: sha(listenerFixture) }))].join(' ');
      // only the current configured tmux job crosses to the host process namespace
      hostExitUnknown = true;
      const observed = await run('docker', ['compose', 'exec', '-T', 'remote-agent-console', proof.tmux,
        '-S', join(proof.tmuxDirectory, 'default'), 'run-shell', tmuxFormatLiteral(script)], undefined, 35_000);
      hostExitUnknown = observed.timedOut === true;
      const first = observed.stdout.trim().split('\n')[0];
      const receipt: unknown = first?.startsWith('{') ? JSON.parse(first) : undefined;
      // timeouts need reconciliation rather than deleting the possibly live fixture
      if (receipt === undefined) throw new Error(`Sealed listener fixture receipt unavailable (exit ${observed.code})`);
      expect(receipt).toEqual({ exactVersion: proof.version, sealedImage: true, authenticatedMetadata: true,
        listenerHelperReaped: true, executableDescriptorClosed: true, nativeRetired: true, endpointRetained: true });
      expect(observed.code).toBe(0);
    } finally {
      if (!hostExitUnknown) await rm(root, { recursive: true, force: true });
    }
  }, 55_000);
});
