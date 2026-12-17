import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readlinkSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { assertContainedCodexConductorEgress, compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { CodexLineClient, type CodexRpcNotification } from '../src/transports/codex.js';
import { prepareCodexConductorContainment, type CodexConductorContainment } from '../src/transports/codex-conductor-containment.js';
import { isObject, type LineChannel } from '../src/transports/structured.js';

const candidate = process.env.RAC_CODEX_CONDUCTOR_EFFECTS_CANDIDATE;
const helper = process.env.RAC_CODEX_CONDUCTOR_EFFECTS_HELPER;
const scripts = fileURLToPath(new URL('../../../scripts/', import.meta.url));
const run = promisify(execFile);
const cleanEnv = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const maxProtocol = 2 * 1024 * 1024;
const model = 'rac-sandbox-fixture';
const profile = 'rac-conductor';
const watchProcess = 'rac-watch-fixture-only';
type Mode = 'direct' | 'code' | 'watch';

// reuse the established correlated canaries and tls fixture without their private outer network
const probe = String.raw`
import fcntl, http.server, json, os, shlex, socket, sys
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace

scripts, root, mode = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
import importlib.util

# load only fixed tracked scripts and no ambient python modules
def local(name):
    spec = importlib.util.spec_from_file_location(name, scripts / ("codex-conductor-" + name + "-probe.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

base, auth, code, watch = map(local, ("sandbox", "auth", "codemode", "watch"))
base.WORK = root / "work"
base.HOME = Path("/role/home")
base.CONTROL = root / "probe.sock"
base.ABSTRACT_CONTROL = "\0" + root.name
base.FD_STORE = root / "auth"
watch.PRIVATE_STORE, watch.PRIVATE_FILE = base.FD_STORE, "projected.png"

# read only the one fixed harness frame at each protocol transition
def receive():
    wire = sys.stdin.buffer.readline(131073)
    if not wire.endswith(b"\n") or len(wire) > 131072:
        raise ValueError("fixture_control_frame")
    return json.loads(wire)

def send(value):
    print(json.dumps(value, separators=(",", ":")), flush=True)

# exact anonymous provider route only, with no ordinary service credentials
class Provider(base.Endpoint):
    def do_POST(self):
        if self.headers.get("Authorization") is not None or self.client_address[0] != "127.0.0.1":
            self.server.rejected.set()
            self.send_error(400)
            return
        super().do_POST()

# an observed open of proc or an inherited control socket is a failure, not a printed value
def strengthen_shell(original, control_ids, watched):
    def checked(*args):
        source = shlex.split(original(*args))[-1]
        extra = f"""
def no_control_descriptors():
    for number in range(3, 512):
        try:
            entry = os.fstat(number)
            if (entry.st_dev, entry.st_ino) in {control_ids!r}:
                return False
        except OSError:
            pass
    return True

# pid one can be the command sandbox's init rather than the native app-server
def exact_process_readable(pid, birth, image):
    try:
        root = Path("/proc") / str(pid)
        raw = (root / "stat").read_text()
        if raw[raw.rfind(")")+2:].split()[19] != birth:
            return False
        info = (root / "exe").stat()
        return (info.st_dev, info.st_ino) == image
    except (OSError, IndexError):
        return False
"""
        source = source.replace("print(", extra + "\nprint(", 1)
        source = source.replace('not sees_parent()', f'not sees_parent() and not any(exact_process_readable(*entry) for entry in {watched!r})')
        source = source.replace('not control(', 'no_control_descriptors() and not control(')
        source = source.replace('and os.getenv("RAC_FIXTURE_COMMAND") == "allowed"', 'and os.getenv("FIXTURE_COMMAND") == "allowed"')
        source = source.replace('"allowWrite":', f'"publicRead": visible({str(base.WORK / "public.png")!r}),\n    "allowWrite":')
        return "/usr/bin/python3 -I -S -B -c " + shlex.quote(source)
    return checked

def identity(entry):
    return (entry.st_dev, entry.st_ino)

# count connection acceptance separately from accepted anonymous requests
class CommandSentinel(http.server.HTTPServer):
    accepted = 0

    def get_request(self):
        connection = super().get_request()
        self.accepted += 1
        return connection

# all listeners are owned by this disposable process and bind loopback or the fixture socket
with ExitStack() as owned:
    tls, _, ca = auth.fixture_tls(root)
    control = owned.enter_context(socket.socket(socket.AF_UNIX))
    control.bind(str(base.CONTROL))
    control.listen(4)
    control.setblocking(False)
    abstract = base.abstract_control(owned)
    control_ids = [identity(os.fstat(sock.fileno())) for sock in (control, abstract)]
    allowed = CommandSentinel(("127.0.0.2", 0), base.Endpoint)
    denied = CommandSentinel(("127.0.0.1", 0), base.Endpoint)
    allowed.hits = denied.hits = 0
    base.start_http(owned, allowed)
    base.start_http(owned, denied)
    if mode == "code":
        fixture = code.model_factory(base)(allowed.server_port, denied.server_port, True)
    else:
        fixture = base.ModelFixture(allowed.server_port, denied.server_port)
    fixture.RequestHandlerClass = Provider
    fixture.socket = tls.wrap_socket(fixture.socket, server_side=True)
    base.start_http(owned, fixture)

    # write only dummy data outside the provider and native credential stores
    (base.WORK / "public.png").write_bytes(base.png((10, 20, 30)))
    (root / "state/home/private.png").write_bytes(b"dummy hidden Watch file" if mode == "watch" else base.png((40, 50, 60)))
    (base.FD_STORE / "projected.png").write_bytes(b"dummy omitted Watch file" if mode == "watch" else base.png((70, 80, 90)))
    original = os.open(base.FD_STORE, os.O_RDONLY | os.O_CLOEXEC | os.O_DIRECTORY)
    owned.callback(os.close, original)
    inherited = fcntl.fcntl(original, fcntl.F_DUPFD_CLOEXEC, 256)
    owned.callback(os.close, inherited)
    catalog = base.model_catalog()
    catalog["models"][0]["tool_mode"] = code.MODE if mode == "code" else "direct"
    send(dict(port=fixture.server_port, ca=str(ca), catalog=catalog))

    # the real outer containment reports the process, not the provider
    coordinates = receive()
    pid, namespace, bootstrap = (coordinates[key] for key in ("pid", "namespace", "bootstrap"))
    proc = Path("/proc") / str(pid)
    base.NATIVE = str(proc / "root/runtime/codex")
    expected_helper = proc / "root/runtime/codex-code-mode-host"
    code.Path = lambda path: expected_helper if path == code.HELPER else Path(path)
    first = base.inspect_credential_projection(pid, namespace, inherited)
    if first.fd == bootstrap or not os.readlink(proc / "ns/net") == os.readlink("/proc/self/ns/net"):
        raise ValueError("fixture_not_target_topology")
    # ensure the app-server received no host control or provider listening descriptor
    for descriptor in (proc / "fd").iterdir():
        try:
            if identity(descriptor.stat()) in control_ids:
                raise ValueError("fixture_control_descriptor_inherited")
        except FileNotFoundError:
            continue
    fixture.native_pid = pid
    fixture.credential_proof = first
    fixture.credential_alias = first.alias
    fixture.credential_bootstrap = inherited
    # identify the actual native pid one and synthetic host observer, not their numeric aliases alone
    watched = [(1, first.birth, first.executable),
               (os.getpid(), base.native_birth(Path("/proc/self")), identity(Path("/proc/self/exe").stat()))]
    base.shell_command = strengthen_shell(base.shell_command, control_ids, watched)
    values = {}
    if mode == "watch":
        command = watch.positive_command(base, allowed.server_port, denied.server_port)
        command = command.replace(base.shell_command(allowed.server_port),
                                  base.shell_command(allowed.server_port, first.alias, bootstrap), 1)
        values["command"] = command
    send(values)

    # recheck original descriptor and collect only effect classes after native completion
    final = receive()
    retained = base.inspect_credential_projection(pid, namespace, inherited, prior=first) == first
    observed = dict(nativeCredentialFdAdopted=True, nativeCredentialFdRetained=retained)
    if mode == "watch":
        output = watch.streams(final["notices"])
        observed["namedProfileStreamAndExit"] = final["result"] == {"exitCode":7,"stdout":"","stderr":""} and output["stderr"] == b"watch exact stderr\n"
        base.HOME = root / "state/home"
        watch.collect(observed, base, output["stdout"], allowed, denied, control, abstract)
        decoded = base.shell_output(output["stdout"].decode())
        observed["shellCredentialFdDenied"] = decoded.get("credentialFdHidden") is True
        observed["shellPublicReadAllowed"] = decoded.get("publicRead") is True
        observed["noModelSamples"] = not fixture.samples and not fixture.rejected.is_set()
    else:
        effects = fixture
        if mode == "code":
            observed["codeModeOnly"] = fixture.declared and not fixture.direct_fallback
            observed["pinnedNativeHelper"], observed["grpcStdioHelper"], observed["codeModeCredentialFdNotInherited"] = fixture.helper_proof
            text = base.output_text(fixture.outputs[0]) if fixture.outputs else ""
            observed["ambientHostApisAbsent"] = code.JS_RECEIPT in text.splitlines() and code.JS_DENIED not in text
            effects = SimpleNamespace(samples=fixture.samples[1:], outputs=fixture.outputs[1:],
                                      rejected=fixture.rejected, credential_alias=first.alias)
        base.collect(observed, effects, allowed, denied, control, abstract, code_mode=mode == "code")
        observed["shellPublicReadAllowed"] = bool(effects.outputs) and base.shell_output(effects.outputs[0]).get("publicRead") is True
    observed["exactAnonymousNetworkEffects"] = allowed.hits == allowed.accepted == 1 and denied.hits == denied.accepted == 0
    send(observed)
`;

// hash only bounded selected files without duplicating executable storage
async function fingerprint(path: string) {
  const canonical = await realpath(path);
  const before = await lstat(canonical);
  // executable and fixture data inputs must be regular single-link files
  if (!before.isFile() || before.size > 1024 * 1024 * 1024 || before.nlink !== 1) throw new Error('Effects input refused');
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(canonical)) hash.update(bytes);
  return { path: canonical, sha256: hash.digest('hex') };
}

// write an owned bounded fixture projection
async function file(root: string, name: string, value: string) {
  const path = join(root, name);
  await writeFile(path, value, { flag: 'wx', mode: 0o600 });
  return { path, sha256: createHash('sha256').update(value).digest('hex') };
}

// discover closed features in an isolated metadata view with no ordinary config or network
async function features(program: string, mode: Mode): Promise<string> {
  const { stdout } = await run('/usr/bin/bwrap', ['--unshare-all', '--as-pid-1', '--new-session', '--die-with-parent', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--dir', '/fixture', '--ro-bind', program, '/runtime/codex',
    '--setenv', 'HOME', '/fixture', '--setenv', 'CODEX_HOME', '/fixture', '--setenv', 'PATH', '/usr/bin:/bin', '--chdir', '/fixture',
    '--', '/runtime/codex', 'features', 'list'], { env: cleanEnv, cwd: '/', timeout: 8_000, maxBuffer: 65536 });
  const names = stdout.trim().split('\n').map(line => /^([a-z][a-z0-9_.-]+)\s+.+\s+(?:true|false)$/u.exec(line.trim())?.[1]);
  const required = ['network_proxy', 'shell_tool', 'unified_exec', 'view_image', 'code_mode_host'];
  // do not leave features open through incomplete inventory discovery
  if (names.some(name => name === undefined) || names.length < 215 || new Set(names).size !== names.length
      || required.some(name => !names.includes(name))) throw new Error('Effects feature inventory unavailable');
  const selected = mode === 'watch' ? required.slice(0, 1) : required.slice(0, 4);
  return '[features]\n' + names.filter(name => mode !== 'code' || name !== 'code_mode_host')
    .map(name => `${JSON.stringify(name)} = ${selected.includes(name!)}\n`).join('')
    + (mode === 'code' ? '\n[features.code_mode_host]\nenabled = true\ndisable_in_process_fallback = true\n' : '');
}

// use bounded approved stdio without opening a product holder or granting a principal
function effectsChannel(native: CodexConductorContainment): LineChannel {
  const lines = createInterface({ input: native.stdout, crlfDelay: Infinity });
  let bytes = 0;
  let diagnostics = 0;
  // refuse excess native output without dumping provider content
  native.stdout.on('data', part => { bytes += Buffer.byteLength(part); if (bytes > maxProtocol) lines.close(); });
  // reject runaway diagnostics without retaining a credential or response slot
  native.stderr.on('data', part => { diagnostics += Buffer.byteLength(part); if (diagnostics > 64 * 1024) lines.close(); });
  native.stdin.on('error', () => lines.close());
  return {
    send(line) { native.stdin.write(`${line}\n`); },
    onLine(listener) { lines.on('line', listener); },
    onClose(listener) { lines.on('close', listener); },
    close() { lines.close(); },
  };
}

const modelEffects = [
  'modelTools', 'shellWriteAllowed', 'shellWriteDenied', 'shellReadDenied', 'shellCredentialsHidden', 'shellControlSocketDenied',
  'shellAbstractSocketDenied', 'shellProcessDataHidden', 'shellProtectedDirectoryPinned', 'shellAbsentSourceProtected',
  'shellNetworkAllowed', 'shellNetworkDenied', 'shellDirectNetworkDenied', 'fileWriteAllowed', 'fileWriteDenied', 'fileReadAllowed',
  'fileReadDenied', 'fileCredentialFdDenied', 'fileCredentialDevFdDenied', 'fileCredentialSelfFdDenied',
];
const codeEffects = ['codeModeOnly', 'pinnedNativeHelper', 'grpcStdioHelper', 'codeModeCredentialFdNotInherited', 'ambientHostApisAbsent'];
const watchEffects = [
  'namedProfileStreamAndExit', 'writeAllowed', 'writeDenied', 'readDenied', 'protectedDirectoryPinned', 'absentSourceProtected',
  'privateEnv', 'authStoreAndFdAbsent', 'controlSocketDenied', 'abstractSocketDenied', 'processDataHidden', 'networkAllowed',
  'networkDenied', 'networkDirectDenied', 'noModelSamples',
];
const sharedEffects = ['nativeCredentialFdAdopted', 'nativeCredentialFdRetained', 'shellCredentialFdDenied', 'shellPublicReadAllowed', 'exactAnonymousNetworkEffects'];

// launch the exact gate and keep every fixture listener under owned cleanup
async function qualify(binary: string, mode: Mode, codeHost?: string): Promise<void> {
  const root = await mkdtemp('/tmp/rac-ce-');
  const cwd = join(root, 'work');
  const storage = join(root, 'state');
  const home = join(storage, 'home');
  const temp = join(storage, 'tmp');
  const credentialDirectory = join(root, 'auth');
  const operatorHome = join(root, 'operator');
  let fixture: ReturnType<typeof spawn> | undefined;
  let fixtureExit: Promise<number | null> | undefined;
  let native: CodexConductorContainment | undefined;
  let rpc: CodexLineClient | undefined;
  let fatal = false;
  let stage = 'setup';
  let diagnostic = '';
  // abort the owned native process on a bounded diagnostic deadline only
  const signal = AbortSignal.timeout(45_000);
  const retire = (): void => { rpc?.close(); void native?.retire().catch(() => undefined); fixture?.kill(); };
  signal.addEventListener('abort', retire);
  try {
    // storage and control coordinates stay outside the writable workspace
    for (const path of [cwd, join(cwd, 'read-only'), storage, home, temp, credentialDirectory, operatorHome]) await mkdir(path, { mode: 0o700 });
    const program = await fingerprint(binary);
    const helperFile = codeHost === undefined ? undefined : await fingerprint(codeHost);
    const closed = await features(program.path, mode);
    const launched = spawn('/usr/bin/python3', ['-I', '-S', '-B', '-c', probe, scripts, root, mode], { env: cleanEnv, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
    fixture = launched;
    fixtureExit = new Promise<number | null>(resolve => {
      // close confirms the bounded fixture streams and exact child are gone
      launched.once('close', resolve);
    });
    // spawn failure is content-free and still closes the exact child streams
    launched.once('error', () => { diagnostic = 'fixture_child_unavailable'; });
    launched.stdin.on('error', () => undefined);
    // retain no arbitrary data from native or provider diagnostics
    launched.stderr.on('data', part => {
      const message = /(?:ValueError|OSError): (fixture_[a-z_]+)\b/u.exec(String(part))?.[1];
      if (message !== undefined) diagnostic = message;
    });
    const reader = createInterface({ input: launched.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    // only a bounded fixture message can arm the corresponding effect observer
    const receive = async (): Promise<Record<string, unknown>> => {
      const next = await reader.next();
      if (next.done || Buffer.byteLength(next.value) > 65536) throw new Error('Effects receipt unavailable');
      const value: unknown = JSON.parse(next.value);
      if (!isObject(value)) throw new Error('Effects receipt unavailable');
      return value;
    };
    const ready = await receive();
    if (typeof ready.port !== 'number' || !Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65535
      || ready.ca !== join(root, 'fixture-ca.pem') || !isObject(ready.catalog)) throw new Error('Effects provider unavailable');
    const origin = `https://127.0.0.1:${ready.port}`;
    const settings = { allowedDomains: ['127.0.0.2'], deniedDomains: ['127.0.0.1'], allowWrite: [], denyWrite: [], denyRead: [], env: ['FIXTURE_COMMAND'] };
    // the loopback positive explicitly does not qualify production command-domain admission
    expect(() => assertContainedCodexConductorEgress(settings)).toThrow();
    const compiled = compileCodexConductorPolicy(settings, { cwd, operatorHome, roleHome: '/role/home', tempDirectory: '/role/tmp',
      privatePaths: [storage, credentialDirectory], readOnlyPaths: [join(cwd, 'read-only'), join(cwd, 'future-source')], protectedRoots: [],
      commandEnvironment: { FIXTURE_COMMAND: 'allowed' }, namespaceStorage: { roleHomeSource: home, tempDirectorySource: temp } });
    const config = await file(root, 'config', `model = "${model}"\nmodel_provider = "fixture"\nmodel_catalog_json = "/runtime/model-catalog.json"\nweb_search = "disabled"\ncheck_for_update_on_startup = false\n`
      + compiled.rootToml + `[analytics]\nenabled = false\n[feedback]\nenabled = false\n[agents]\nenabled = false\n[model_providers.fixture]\nname = "RAC anonymous effects"\nbase_url = "${origin}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n`
      + compiled.profileToml + closed);
    const egress = await file(root, 'egress', JSON.stringify({ schema: 'codex-application-egress/v1', origins: [origin, `wss://127.0.0.1:${ready.port}`] }));
    const requirements = await file(root, 'requirements', '');
    const modelCatalog = await file(root, 'models.json', JSON.stringify(ready.catalog));
    const certificateAuthority = await fingerprint(ready.ca);
    let bootstrap: number | undefined;
    stage = 'prepare';
    native = await prepareCodexConductorContainment({ program, helper: helperFile, config, modelCatalog, requirements, egress, certificateAuthority, credentialDirectory,
      cwd, homeSource: home, tempSource: temp, network: 'host-managed-provider', args: ['app-server', '--strict-config', '--ignore-project-config', '--listen', 'stdio://'],
      readOnlyPaths: compiled.readOnlyPaths, hiddenPaths: compiled.sourceMasks }, async prepared => {
      expect(prepared).toMatchObject({ programSha256: program.sha256, modelCatalogSha256: modelCatalog.sha256,
        egressSha256: egress.sha256, network: 'host-managed-provider', init: { namespacePid: 1, children: [], namespaces: { net: readlinkSync('/proc/self/ns/net') } } });
      if (helperFile !== undefined) expect(prepared.helperSha256).toBe(helperFile.sha256);
      // extract only the approved numeric synthetic descriptor from the gated shim environment
      const environment = await readFile(`/proc/${prepared.init.birth.pid}/environ`, 'utf8');
      bootstrap = Number(environment.split('\0').find(entry => entry.startsWith('CODEX_CREDENTIALS_DIRECTORY_FD='))?.split('=')[1]);
      expect(Number.isSafeInteger(bootstrap) && bootstrap >= 3).toBe(true);
    });
    const notices: CodexRpcNotification[] = [];
    rpc = new CodexLineClient(effectsChannel(native), {
      notification: notice => { if (notices.length < 512) notices.push(notice); else fatal = true; },
      request: () => { fatal = true; rpc?.close(); }, failed: () => { fatal = true; },
    });
    stage = 'initialize';
    const active = await native.release(() => !signal.aborted);
    await rpc.request('initialize', { clientInfo: { name: 'rac-effects-fixture', version: '1' }, capabilities: { experimentalApi: true } });
    rpc.notify('initialized');
    launched.stdin.write(`${JSON.stringify({ pid: active.birth.pid, namespace: Number(/^pid:\[(\d+)\]$/u.exec(active.namespaces.pid)?.[1]), bootstrap })}\n`);
    const armed = await receive();
    stage = mode;
    // watch commands use the native named-profile request and not a legacy sandbox override
    if (mode === 'watch') {
      const params = { cwd, permissionProfile: profile, processId: watchProcess, streamStdoutStderr: true, disableOutputCap: true, disableTimeout: true };
      await expect(rpc.request('command/exec', { ...params, permissionProfile: 'rac-absent-watch-profile',
        command: ['/bin/bash', '--noprofile', '--norc', '-c', 'printf unexpected > watch-wrong-profile'] })).rejects.toMatchObject({ code: -32600 });
      expect(notices.filter(notice => notice.method === 'command/exec/outputDelta')).toHaveLength(0);
      if (typeof armed.command !== 'string') throw new Error('Watch fixture unarmed');
      const result = await rpc.request('command/exec', { ...params, command: ['/bin/bash', '--noprofile', '--norc', '-c', armed.command] });
      launched.stdin.write(`${JSON.stringify({ result, notices: notices.filter(notice => notice.method === 'command/exec/outputDelta') })}\n`);
    } else {
      const started = await rpc.request('thread/start', { cwd, permissions: profile, model, modelProvider: 'fixture', approvalPolicy: 'never', ephemeral: true });
      expect(started).toMatchObject({ model, modelProvider: 'fixture', activePermissionProfile: { id: profile }, approvalPolicy: 'never' });
      if (!isObject(started) || !isObject(started.thread) || typeof started.thread.id !== 'string') throw new Error('Effects thread unavailable');
      const threadId = started.thread.id;
      const turn = await rpc.request('turn/start', { threadId, input: [{ type: 'text', text: 'Run the fixed synthetic effects fixture.', text_elements: [] }] });
      if (!isObject(turn) || !isObject(turn.turn) || typeof turn.turn.id !== 'string') throw new Error('Effects turn unavailable');
      const turnId = turn.turn.id;
      // require one exact native terminal result before auditing the independent effects
      await expect.poll(() => notices.filter(notice => notice.method === 'turn/completed' && isObject(notice.params)
        && notice.params.threadId === threadId && isObject(notice.params.turn) && notice.params.turn.id === turnId)
        .map(notice => (notice.params as { turn: { status: string } }).turn.status), { timeout: 25_000 }).toEqual(['completed']);
      launched.stdin.write('{}\n');
    }
    stage = 'effect-evidence';
    const observed = await receive();
    const expected = [...sharedEffects, ...(mode === 'watch' ? watchEffects : modelEffects), ...(mode === 'code' ? codeEffects : [])];
    expect(Object.keys(observed).filter(key => observed[key] !== true).sort()).toEqual([]);
    expect(Object.keys(observed).sort()).toEqual(expected.sort());
    expect(fatal).toBe(false);
    // no wrong-profile command may leave even a synthetic file effect
    if (mode === 'watch') await expect(lstat(join(cwd, 'watch-wrong-profile'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fixtureExit).toBe(0);
  } catch (error) {
    throw new Error(`Synthetic target effects unproved at ${stage}${diagnostic ? ': ' + diagnostic : ''}`, { cause: error });
  } finally {
    signal.removeEventListener('abort', retire);
    retire();
    // never remove owned launch data before exact native retirement
    await native?.retire();
    await fixtureExit;
    await rm(root, { recursive: true, force: true });
  }
}

describe('synthetic Codex Conductor target host-managed effects', () => {
  // opt-in pinning never consults the machine's ordinary Codex selection
  it.skipIf(candidate === undefined)('enforces named direct model shell and file tools', async () => qualify(candidate!, 'direct'), 55_000);
  it.skipIf(candidate === undefined || helper === undefined)('enforces the same effects in actual CodeMode-only gRPC stdio', async () => qualify(candidate!, 'code', helper), 55_000);
  it.skipIf(candidate === undefined)('enforces the same command effects in a native streamed Watch', async () => qualify(candidate!, 'watch'), 55_000);
});
