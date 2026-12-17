import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { codexConductorLaunchPolicyDigest, compileCodexConductorLaunch } from '../src/adapters/codex-conductor-launch.js';
import { openCodexConductorAdmissionHost, openCodexConductorAdmissionRac, type CodexConductorAdmissionRac } from '../src/transports/codex-conductor-admission-head.js';
import { connectCodexConductorChannel } from '../src/transports/codex-conductor-channel.js';
import { attestCodexConductorControlPeer, listenCodexConductorControl } from '../src/transports/codex-conductor-control-socket.js';
import { bindCodexConductorHostBootstrapDescriptor } from '../src/transports/codex-conductor-host-bootstrap.js';
import { openCodexConductorHostPolicy } from '../src/transports/codex-conductor-host-policy.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';
import { openCodexConductorHostSidecars, publishCodexConductorHostSidecarRequest,
  readCodexConductorHostSidecarReceipt, type CodexConductorHostSidecarRequestBody } from '../src/transports/codex-conductor-host-sidecars.js';
import { CodexConductorHolderControl } from '../src/transports/codex-conductor-holder-control.js';
import { codexConductorCatalogFingerprint, type ActiveCodexConductorHolderRecord } from '../src/transports/codex-conductor-holder.js';
import { codexConductorRuntimeScope, codexConductorRuntimeSelection, readCodexConductorRuntimeCredentialGeneration } from '../src/transports/codex-conductor-runtime-receipts.js';

// allow an explicit skip only where the actual contained test process cannot launch
const canIsolate = process.platform === 'linux' && spawnSync('/usr/bin/cc', ['--version']).status === 0
  && spawnSync('/usr/bin/bwrap', ['--unshare-all', '--as-pid-1', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--', '/usr/bin/true'], { timeout: 5000 }).status === 0;
const cleanup: Array<() => void | Promise<void>> = [];
const thread = 'fixture-thread';

// fingerprint only the actual bounded data used by this isolated component
const sha = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

// exercise actual confined native pipes without interpreting user shell source
const watchNative = String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(void) {
  /* refuse credentials and files hidden by the main policy */
  if (getenv("CODEX_CREDENTIALS_DIRECTORY_FD") || access(".codex/hidden", F_OK) == 0) return 5;
  FILE *booted = fopen("native-booted", "w");
  if (!booted) return 6;
  fclose(booted);
  char line[65536];
  while (fgets(line, sizeof(line), stdin)) {
    /* only the real fixture method and native request id are supported */
    int init = strstr(line, "\"method\":\"initialize\"") != NULL;
    int exec = strstr(line, "\"method\":\"command/exec\"") != NULL;
    char *id = strstr(line, "\"id\":\"");
    if (!id) continue;
    id += 6;
    char *end = strchr(id, '"');
    if (!end) return 7;
    *end++ = 0;
    if (init) {
      printf("{\"id\":\"%s\",\"result\":{\"userAgent\":\"test-native\",\"codexHome\":\"/role/home\",\"platformFamily\":\"unix\",\"platformOs\":\"linux\"}}\n", id);
      fflush(stdout);
      continue;
    }
    if (!exec) return 8;
    const char *selector = "\"processId\":\"";
    char *process = strstr(end, selector);
    if (!process) return 9;
    process += strlen(selector);
    end = strchr(process, '"');
    if (!end) return 10;
    *end = 0;
    FILE *physical = fopen("native-commands", "a");
    if (!physical) return 11;
    fputs("command\n", physical);
    fclose(physical);
    /* report only deterministic output and keep holding the actual process until retirement */
    printf("{\"method\":\"command/exec/outputDelta\",\"params\":{\"processId\":\"%s\",\"stream\":\"stdout\",\"capReached\":false,\"deltaBase64\":\"emVybwpvbmUK\"}}\n", process);
    fflush(stdout);
  }
  return 0;
}
`;

// remove exact resources in dependency order
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

// distinguish an actual signed head from a failure response
function headOf(result: ReturnType<CodexConductorAdmissionRac['inspect']>) {
  // any unavailable fixture proof should fail with the bounded reason
  if (!result.ok) throw new Error(`fixture Head unavailable: ${result.reason}`);
  return result.head;
}

// pin current directories and compile the exact source in the actual host tree
async function fixture(coldWatchAnchor?: string) {
  const root = await mkdtemp('/tmp/rac-watch-uds-');
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  // attest a real owner-only directory, not a caller-provided pathname label
  const dir = async (name: string) => {
    const path = join(root, name);
    await mkdir(path, { mode: 0o700 });
    const stat = await lstat(path, { bigint: true });
    return { path, device: String(stat.dev), inode: String(stat.ino), uid: Number(stat.uid) };
  };
  const cwd = await dir('workspace');
  await dir('workspace/.codex');
  await writeFile(join(cwd.path, '.codex', 'hidden'), 'synthetic private policy marker');
  const operator = await dir('operator');
  const allocation = await dir('main');
  const homeSource = await dir('main/home');
  const tempSource = await dir('main/temp');
  const holderDirectory = await dir('main/native');
  const permitDirectory = await dir('main/answers');
  const admission = await dir('main/admission');
  const directory = await dir('main/sidecars');
  const inputs = await dir('main/inputs');
  const features = 'shell_tool stable true\nunified_exec stable true\nview_image stable true\ndefault_mode_request_user_input stable false\ncode_mode_host stable true\nnetwork_proxy stable false\n';
  const policy = compileCodexConductorPolicy({ allowWrite: [], denyWrite: [], denyRead: [], allowedDomains: [], deniedDomains: ['*'], env: [] }, {
    cwd: cwd.path, operatorHome: operator.path, roleHome: '/role/home', tempDirectory: '/role/tmp',
    namespaceStorage: { roleHomeSource: homeSource.path, tempDirectorySource: tempSource.path },
    privatePaths: [allocation.path], protectedRoots: [], readOnlyPaths: [], commandEnvironment: {},
  });
  const launch = compileCodexConductorLaunch({ cwd: cwd.path, model: { model: 'fixture-model' }, policy,
    featureInventory: features, toolMode: 'direct', providerOrigins: ['https://provider.example.test:443'] });

  const nativePath = join(root, 'watch-native');
  const c = join(root, 'watch-native.c');
  await writeFile(c, watchNative, { mode: 0o600 });
  const compiled = spawnSync('/usr/bin/cc', ['-Werror', '-Wall', '-o', nativePath, c], { timeout: 5000, encoding: 'utf8' });
  expect(compiled.status, compiled.stderr).toBe(0);
  // describe only the actual program or exact private input inode
  const file = async (path: string) => {
    const state = await lstat(path, { bigint: true });
    return { path, device: String(state.dev), inode: String(state.ino), sha256: sha(await readFile(path)) };
  };
  const program = await file(nativePath);
  // retain actual compiler output under the selected private inputs
  const input = async (name: string, value: string) => {
    const path = join(inputs.path, name);
    await writeFile(path, value, { mode: 0o600, flag: 'wx' });
    return file(path);
  };
  const binding = bindCodexConductorHostBootstrapDescriptor({
    schema: 'rac-codex-conductor-host-bootstrap/v1', scope: { instanceId: 'fixture-instance', ownerAgentId: 'fixture-agent',
      placeId: 'fixture:/watch', projectId: 'fixture-project', holderId: 'fixture-holder', generation: 'fixture-generation' },
    holderDirectory, permitDirectory, containment: { program, config: await input('config', launch.config),
      requirements: await input('requirements', launch.requirements), egress: await input('egress', launch.applicationEgress),
      cwd, homeSource, tempSource, readOnlyPaths: launch.readOnlyPaths, hiddenPaths: launch.hiddenPaths, network: 'host-managed-provider' },
    qualification: { evidenceSha256: sha('synthetic approved fixture before prepare'), policySha256: codexConductorLaunchPolicyDigest(launch),
      accountDigest: sha('synthetic account selector only'), catalogSha256: codexConductorCatalogFingerprint([]) },
    selection: { kind: 'start', model: launch.native.model, modelProvider: 'openai', developerInstructions: 'Synthetic sidecar fixture only' },
    approvedCatalog: [], roleLaunch: { ...launch.source!, model: launch.native.model, effort: launch.native.effort },
  });
  const scope = codexConductorRuntimeScope(binding, 'fixture-instance');
  const key = randomBytes(32);
  const store = { directory, scope, key };
  const credential = await dir('synthetic-credential');
  const auth = join(credential.path, 'auth.json');
  await writeFile(auth, 'fixture credentials', { mode: 0o600 });
  // observe actual inode changes without reading synthetic or operator credential bytes
  const credentialGeneration = () => readCodexConductorRuntimeCredentialGeneration({ directory: credential, key });
  let admittedCredential = credentialGeneration();
  expect(admittedCredential).toBeDefined();
  // prove the named private source has not been substituted after opening
  const current = () => {
    const seen = lstatSync(allocation.path, { bigint: true });
    return realpathSync(allocation.path) === allocation.path && String(seen.dev) === allocation.device && String(seen.ino) === allocation.inode;
  };
  const hostPolicy = openCodexConductorHostPolicy({ binding, current });
  expect(hostPolicy).toBeDefined();
  const actors = openCodexConductorHostSidecars({ ...store, policy: hostPolicy, program, current, coldWatchAnchor });
  expect(actors).toBeDefined();
  cleanup.push(async () => { expect(await actors!.stop()).toBe(true); actors!.close(); });

  const native = spawn('/usr/bin/sleep', ['45'], { stdio: 'ignore' });
  const exited = once(native, 'exit');
  cleanup.push(async () => {
    // retire only the synthetic main process owned by this fixture
    if (native.exitCode === null && native.signalCode === null) native.kill();
    await exited;
  });
  await once(native, 'spawn');
  const { hostPid, startTime, bootId } = snapshotCodexConductorHostSelf('/proc');
  const birth = { pid: hostPid, startTime, bootId };
  const procStat = readFileSync(`/proc/${native.pid!}/stat`, 'utf8');
  const child = { pid: native.pid!, bootId, startTime: procStat.slice(procStat.lastIndexOf(')') + 2).split(' ')[19]! };
  const options = { directory: admission, scope, rac: birth, hostProc: '/proc', key };
  const selection = codexConductorRuntimeSelection(binding);
  const control = new CodexConductorHolderControl({ holderId: scope.holderId, generation: scope.generation, key, selection, toolCatalog: [] });
  let verifiedThread: string | undefined;
  let selected = '';
  const writer = openCodexConductorAdmissionRac({ ...options, current,
    // qualify only the selected actual fixture rpc and fixed readback thread
    selection: (_head, observed) => observed === verifiedThread ? sha(observed) : undefined,
    // native mutation authority is independent and unavailable in this fixture
    dispatch: () => undefined,
    // the test authorizes only the owner and prepared private request selected below
    dispatchSidecar: (_head, frame) => frame.requestSha256 === selected ? sha(JSON.stringify(frame)) : undefined });
  const host = openCodexConductorAdmissionHost(options, control.nativeSettlementSource(), { current,
    // promote only the original boot or the same proven selected thread and compatible journal cut
    reconciled: (state, lease) => current() && (state.controller === 'observer' || state.controller === 'active' && state.activeAnchor === null) && (state.phase === 'boot-selection'
      ? state.selected === null && lease.cut === 0
      : state.phase === 'effects-released' && state.selected?.threadId === verifiedThread && state.lease?.cut === lease.cut
        && state.sidecarGrants.length === 0) }, actors!.source);
  cleanup.push(() => { writer.close(); host.close(); control.close(); });
  headOf(writer.initialize());

  let beforeReply: (() => void) | undefined;
  const socket = await listenCodexConductorControl({ directory: holderDirectory.path, control,
    attestPeer: (peer, signal) => attestCodexConductorControlPeer(peer, birth, signal),
    controllerAdmission: {
      observe: (peer, proof) => host.observeController(holder(), peer, proof),
      activate: (peer, proof) => host.activateController(holder(), peer, proof),
      confirmEffects: (peer, proof) => host.confirmEffects(holder(), peer, proof),
      detach: (peer, proof) => host.detachController(holder(), peer, proof),
    },
    admitObservation: lease => lease !== undefined && host.controllerCurrent(holder(), lease),
    admitActivation: () => false,
    confirmQuestion: () => false,
    settleNative: proof => host.settleNative(holder(), proof),
    revoke: () => undefined,
    // main is a constrained simulator behind the real holder Control handshake and Head
    writeNative(line, lease, peerCurrent, observerRead) {
      const value = JSON.parse(line);
      const before = headOf(writer.inspect());
      expect(host.withNativeWrite({ holder: holder(), lease, method: value.method, id: value.id, lineSha256: sha(line) }, before.lease?.cut, () => {
        expect(peerCurrent()).toBe(true);
        // the main source only emits the known fixture selection and boot responses
        if (typeof value.id === 'string') {
          const result = value.method === 'initialize' ? {} : { thread: { id: thread } };
          queueMicrotask(() => expect(socket.observeNative(JSON.stringify({ id: value.id, result }))).toBe(true));
        }
        return undefined;
      }, observerRead)).toBe(true);
      return undefined;
    },
    // inject transport loss only after the actual actor has computed its response
    async sidecar(request) {
      const result = await actors!.handle({ holder: holder(), request, head: host, effective: snapshot =>
        hostPolicy?.current() === true && snapshot.selected?.threadId === verifiedThread
          && admittedCredential !== undefined && admittedCredential === credentialGeneration() });
      const interrupt = beforeReply;
      beforeReply = undefined;
      interrupt?.();
      return result;
    },
  });
  cleanup.push(() => socket.close());
  // bind the exact real fixture process and socket observed by the kernel
  function holder(): ActiveCodexConductorHolderRecord {
    return { phase: 'active', holderId: scope.holderId, generation: scope.generation, selectionSha256: scope.selectionSha256,
      catalogSha256: scope.catalogSha256, owner: birth, active: { birth: child, mountsSha256: sha('fixture-mounts') }, socket: socket.endpoint } as ActiveCodexConductorHolderRecord;
  }

  // attach via the actual kernel proof and authenticated observer promotion
  const attach = async (after = 0) => {
    const pipe = await connectCodexConductorChannel({ path: socket.path, key, holderId: scope.holderId, generation: scope.generation,
      after, attestPeer: peer => attestCodexConductorControlPeer(peer.socket, birth, peer.signal), observe: () => undefined, revoke: () => undefined });
    cleanup.push(pipe.close);
    expect(await pipe.activate(() => current())).toBe(true);
    return pipe;
  };
  const pipe = await attach();
  await pipe.request('initialize', { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } });
  pipe.initialized();
  const selectedNative = await pipe.request(selection.method, selection.params);
  expect(selectedNative).toMatchObject({ thread: { id: thread } });
  verifiedThread = thread;
  headOf(writer.releaseEffects(headOf(writer.inspect()).revision, thread));
  expect(await pipe.confirmEffects(thread)).toBe(true);

  const watch = { ownerAgentId: scope.ownerAgentId, ownerBirth: scope.generation, placeId: scope.placeId, cwd: cwd.path,
    policyGeneration: scope.policySha256, watchId: 'fixture-watch', watchBirth: randomUUID() };

  // publish only an exact typed private watch body behind the hash on the socket
  const publish = (request: CodexConductorHostSidecarRequestBody) => {
    const digest = publishCodexConductorHostSidecarRequest({ ...store, request });
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    return digest!;
  };
  // place the actual exact dispatch-unknown grant before sending the trusted selector over UDS
  const mutate = (request: Extract<CodexConductorHostSidecarRequestBody, { op: 'watch.stage' | 'watch.start' | 'watch.retire' }>, grant = true,
    afterGrant?: () => void, channel = pipe) => {
    const digest = publish(request);
    const planned = channel.reserveSidecar(request.op, request.binding.watchBirth, digest)!;
    expect(planned).toBeDefined();
    // no absent grant is manufactured on a negative branch
    if (grant) {
      selected = digest;
      headOf(writer.recordSidecarDispatchUnknown(headOf(writer.inspect()).revision, planned.frame));
      selected = '';
    }
    afterGrant?.();
    return channel.sendSidecar(planned);
  };
  return { root, cwd, store, admission, writer, watch, pipe, actors: actors!, publish, mutate, attach,
    // physically replace the inode between the durable parent grant and host dispatch
    rotateCredential() {
      const next = join(credential.path, randomUUID());
      writeFileSync(next, 'rotated synthetic credentials', { mode: 0o600, flag: 'wx' });
      renameSync(next, auth);
      expect(credentialGeneration()).not.toBe(admittedCredential);
    },
    // simulate parent readback of the new physical fixture generation
    admitCredential() { admittedCredential = credentialGeneration(); expect(admittedCredential).toBeDefined(); },
    // ask the actual head whether it still discloses this controller after a fault
    controllerCurrent: () => host.controllerCurrent(holder(), { epoch: 1 }),
    // drop the client before the next successful response can be delivered
    disconnectBeforeReply() { beforeReply = pipe.close; } };
}

// an attested cold selector covers old data only; a separate current spend still starts the command
it.runIf(canIsolate).each(['foreign', 'exact'] as const)('checks the sealed cold Watch anchor over the actual UDS (%s)', async mode => {
  const anchor = randomUUID();
  const f = await fixture(anchor);
  const predecessor = { kind: 'retired' as const, receiptId: randomUUID(),
    binding: { ...f.watch, ownerBirth: anchor, watchBirth: randomUUID(), policyGeneration: sha('old-policy') },
    origin: { holderGeneration: randomUUID(), stdoutOrigin: randomUUID() } };
  const stage = { op: 'watch.stage' as const, nonce: randomUUID(), binding: f.watch, command: 'fixture-not-interpreted', predecessor,
    coldAnchor: mode === 'exact' ? anchor : randomUUID() };
  expect(await f.mutate(stage)).toEqual({ kind: mode === 'exact' ? 'accepted' : 'unknown' });
  expect(existsSync(join(f.cwd.path, 'native-booted'))).toBe(false);
  const status = f.publish({ op: 'watch.status', nonce: randomUUID(), binding: f.watch });
  const opened = await f.pipe.readSidecar('watch.status', f.watch.watchBirth, status);
  // the mismatched current-signed request could not even allocate a paused holder
  if (mode === 'foreign') { expect(opened).toEqual({ kind: 'unknown' }); return; }
  expect(opened).toMatchObject({ kind: 'staged', origin: expect.any(Object) });
  if (opened.kind !== 'staged' || opened.origin === undefined) throw new Error('missing fixture origin');
  expect(opened.origin).not.toEqual(predecessor.origin);
  expect(await f.mutate({ op: 'watch.start', nonce: randomUUID(), binding: f.watch, origin: opened.origin })).toEqual({ kind: 'accepted' });
  await vi.waitFor(async () => expect(await readFile(join(f.cwd.path, 'native-commands'), 'utf8')).toBe('command\n'));
});

// stage reserves an actual paused origin; only a later spent grant releases one contained command
it.runIf(canIsolate)('runs stage/start/indexed read/retire across the actual head and attested UDS', async () => {
  const f = await fixture();
  const physical = join(f.cwd.path, 'native-commands');
  const booted = join(f.cwd.path, 'native-booted');
  const stage = { op: 'watch.stage' as const, nonce: randomUUID(), binding: f.watch, command: 'fixture-not-interpreted' };
  expect(await f.mutate(stage)).toEqual({ kind: 'accepted' });
  expect(existsSync(booted)).toBe(false);
  expect(existsSync(physical)).toBe(false);
  const status = f.publish({ op: 'watch.status', nonce: randomUUID(), binding: f.watch });
  const staged = await f.pipe.readSidecar('watch.status', f.watch.watchBirth, status);
  expect(staged.kind).toBe('staged');
  // validate the stage's artifact and bind all subsequent requests to the actual reserved origin
  if (staged.kind !== 'staged' || staged.origin === undefined || staged.receiptSha256 === undefined) throw new Error('missing staged proof');
  const origin = staged.origin;
  const receipt = readCodexConductorHostSidecarReceipt({ ...f.store, receiptSha256: staged.receiptSha256 });
  expect(receipt).toMatchObject({ kind: 'staged', opened: { binding: f.watch, origin }, requestSha256: f.publish(stage) });

  const start = { op: 'watch.start' as const, nonce: randomUUID(), binding: f.watch, origin };
  expect(await f.mutate(start, false)).toEqual({ kind: 'unknown' });
  expect(existsSync(booted)).toBe(false);
  // imitate the parent durably committing the returned origin before the independent start grant
  const fd = await open(join(f.root, 'root-committed-origin'), 'wx', 0o600);
  try { await fd.writeFile(JSON.stringify(origin)); await fd.sync(); }
  finally { await fd.close(); }
  expect(JSON.parse(await readFile(join(f.root, 'root-committed-origin'), 'utf8'))).toEqual(origin);
  expect(await f.mutate(start)).toEqual({ kind: 'accepted' });
  const read = f.publish({ op: 'watch.read', nonce: randomUUID(), binding: f.watch, origin });
  await vi.waitFor(async () => {
    const page = await f.pipe.readSidecar('watch.read', f.watch.watchBirth, read, { from: 1, limit: 1 });
    expect(page).toEqual({ kind: 'page', origin, from: 1, first: 0, next: 2, end: 2, terminal: false, gap: false, lines: [{ index: 1, line: 'one' }] });
  }, { timeout: 5000 });
  expect(await f.mutate(start, false)).toEqual({ kind: 'unknown' });
  expect(await readFile(physical, 'utf8')).toBe('command\n');

  const alienOrigin = f.publish({ op: 'watch.read', nonce: randomUUID(), binding: f.watch, origin: { ...origin, stdoutOrigin: 'foreign' } });
  expect(await f.pipe.readSidecar('watch.read', f.watch.watchBirth, alienOrigin, { from: 0, limit: 1 })).toEqual({ kind: 'unknown' });

  const retire = { op: 'watch.retire' as const, nonce: randomUUID(), binding: f.watch, origin };
  expect(await f.mutate(retire)).toEqual({ kind: 'accepted' });
  const retired = await f.pipe.readSidecar('watch.status', f.watch.watchBirth, status);
  expect(retired.kind).toBe('retired');
  // retirement must be an actual independently authenticated terminal artifact
  if (retired.kind !== 'retired' || retired.receiptSha256 === undefined) throw new Error('missing terminal proof');
  expect(readCodexConductorHostSidecarReceipt({ ...f.store, receiptSha256: retired.receiptSha256 }))
    .toMatchObject({ kind: 'retired', retirement: { kind: 'retired', binding: f.watch, origin }, requestSha256: f.publish(retire) });
  expect(headOf(f.writer.inspect()).sidecarGrants).toEqual([]);
});

// a proved pre-stage refusal has no native origin and cannot strand physical reattachment
it.runIf(canIsolate)('authenticates an originless refusal after rotation and stages a new birth after reattachment', async () => {
  const f = await fixture();
  const stage = { op: 'watch.stage' as const, nonce: randomUUID(), binding: f.watch, command: 'fixture-not-interpreted' };
  const result = await f.mutate(stage, true, f.rotateCredential);
  if (result.kind !== 'refused') throw new Error('missing authenticated refusal');
  expect(readCodexConductorHostSidecarReceipt({ ...f.store, receiptSha256: result.receiptSha256 })).toEqual({
    kind: 'refused', op: stage.op, binding: stage.binding, epoch: 1, sequence: 1, requestSha256: f.publish(stage),
  });
  expect(headOf(f.writer.inspect())).toMatchObject({ sidecarGrants: [], sidecarRequestHigh: 1 });
  expect(existsSync(join(f.store.directory.path, 'watch'))).toBe(false);
  expect(existsSync(join(f.cwd.path, 'native-booted'))).toBe(false);
  expect(f.controllerCurrent()).toBe(true);

  const cut = f.pipe.snapshot().cut;
  f.pipe.close();
  await vi.waitFor(() => expect(headOf(f.writer.inspect()).controller).toBe('detached'));
  f.admitCredential();
  const reattached = await f.attach(cut);
  const status = f.publish({ op: 'watch.status', nonce: randomUUID(), binding: f.watch });
  expect(await reattached.readSidecar('watch.status', f.watch.watchBirth, status))
    .toEqual({ kind: 'retired', receiptSha256: result.receiptSha256 });
  const unrelatedOrigin = { holderGeneration: 'foreign-holder', stdoutOrigin: 'foreign-stdout' };
  const mismatched = f.publish({ op: 'watch.status', nonce: randomUUID(), binding: f.watch, origin: unrelatedOrigin });
  expect(await reattached.readSidecar('watch.status', f.watch.watchBirth, mismatched)).toEqual({ kind: 'unknown' });
  expect(await f.mutate(stage, false, undefined, reattached)).toEqual({ kind: 'unknown' });
  const predecessor = { kind: 'retired' as const, binding: f.watch, receiptId: result.receiptSha256 };
  const binding = { ...f.watch, watchBirth: randomUUID() };
  const next = { ...stage, nonce: randomUUID(), binding, predecessor };
  expect(await f.mutate(next, true, undefined, reattached)).toEqual({ kind: 'accepted' });
  const staged = await reattached.readSidecar('watch.status', binding.watchBirth,
    f.publish({ op: 'watch.status', nonce: randomUUID(), binding }));
  if (staged.kind !== 'staged' || staged.origin === undefined) throw new Error('missing replacement origin');
  expect(await f.mutate({ op: 'watch.start', nonce: randomUUID(), binding, origin: staged.origin }, true, undefined, reattached))
    .toEqual({ kind: 'accepted' });
  await vi.waitFor(async () => expect(await readFile(join(f.cwd.path, 'native-commands'), 'utf8')).toBe('command\n'));
});

// an intervening refused birth cannot erase the actual previous native retirement
it.runIf(canIsolate)('continues the exact native predecessor chain through a refused stage', async () => {
  const f = await fixture();
  const binding = f.watch;
  const stage = { op: 'watch.stage' as const, nonce: randomUUID(), binding, command: 'fixture-not-interpreted' };
  const status = f.publish({ op: 'watch.status', nonce: randomUUID(), binding });
  expect(await f.mutate(stage)).toEqual({ kind: 'accepted' });
  const staged = await f.pipe.readSidecar('watch.status', binding.watchBirth, status);
  if (staged.kind !== 'staged' || staged.origin === undefined) throw new Error('missing original origin');
  expect(await f.mutate({ op: 'watch.retire', nonce: randomUUID(), binding, origin: staged.origin })).toEqual({ kind: 'accepted' });
  const retired = await f.pipe.readSidecar('watch.status', binding.watchBirth, status);
  if (retired.kind !== 'retired' || retired.receiptSha256 === undefined) throw new Error('missing original retirement');
  const proof = readCodexConductorHostSidecarReceipt({ ...f.store, receiptSha256: retired.receiptSha256 });
  if (proof?.kind !== 'retired') throw new Error('missing authenticated retirement');
  const declined = { ...stage, nonce: randomUUID(), binding: { ...binding, watchBirth: randomUUID() }, predecessor: proof.retirement };
  const refused = await f.mutate(declined, true, f.rotateCredential);
  if (refused.kind !== 'refused') throw new Error('missing intermediate refusal');
  f.admitCredential();
  const predecessor = { kind: 'retired' as const, binding: declined.binding, receiptId: refused.receiptSha256 };
  const next = { ...stage, nonce: randomUUID(), binding: { ...binding, watchBirth: randomUUID() }, predecessor };
  const forged = { ...next, predecessor: { ...predecessor, receiptId: retired.receiptSha256 } };
  expect(await f.mutate(forged, false)).toEqual({ kind: 'unknown' });
  expect(await f.mutate(next)).toEqual({ kind: 'accepted' });
  expect(headOf(f.writer.inspect()).sidecarGrants).toEqual([]);
  expect(existsSync(join(f.cwd.path, 'native-booted'))).toBe(false);
});

// refusal of an already staged start still leaves its exact paused native origin intact
it.runIf(canIsolate)('settles a refused start without booting and releases the same origin only on a fresh grant', async () => {
  const f = await fixture();
  const binding = f.watch;
  const status = f.publish({ op: 'watch.status', nonce: randomUUID(), binding });
  expect(await f.mutate({ op: 'watch.stage', nonce: randomUUID(), binding, command: 'fixture-not-interpreted' })).toEqual({ kind: 'accepted' });
  const staged = await f.pipe.readSidecar('watch.status', binding.watchBirth, status);
  if (staged.kind !== 'staged' || staged.origin === undefined) throw new Error('missing staged origin');
  const start = { op: 'watch.start' as const, nonce: randomUUID(), binding, origin: staged.origin };
  const result = await f.mutate(start, true, f.rotateCredential);
  if (result.kind !== 'refused') throw new Error('missing start refusal');
  expect(readCodexConductorHostSidecarReceipt({ ...f.store, receiptSha256: result.receiptSha256 })).toEqual({
    kind: 'refused', op: start.op, binding, origin: start.origin, epoch: 1, sequence: 3, requestSha256: f.publish(start),
  });
  expect(headOf(f.writer.inspect())).toMatchObject({ sidecarGrants: [], sidecarRequestHigh: 3 });
  expect(existsSync(join(f.cwd.path, 'native-booted'))).toBe(false);
  expect(existsSync(join(f.cwd.path, 'native-commands'))).toBe(false);
  expect(await f.pipe.readSidecar('watch.status', binding.watchBirth, status)).toEqual(staged);
  f.admitCredential();
  expect(await f.mutate(start)).toEqual({ kind: 'accepted' });
  expect(headOf(f.writer.inspect())).toMatchObject({ sidecarGrants: [], sidecarRequestHigh: 5 });
  expect(await f.mutate(start, false)).toEqual({ kind: 'unknown' });
  await vi.waitFor(async () => expect(await readFile(join(f.cwd.path, 'native-commands'), 'utf8')).toBe('command\n'));
});

// a visible head removal is not settled if its exact directory sync fails
it.runIf(canIsolate)('fences the holder and never publishes refusal after uncertain head settlement', async () => {
  const f = await fixture();
  const stage = { op: 'watch.stage' as const, nonce: randomUUID(), binding: f.watch, command: 'fixture-not-interpreted' };
  const actual = fs.fsyncSync;
  let fault: ReturnType<typeof vi.spyOn> | undefined;
  let spent = false;
  let failures = 0;
  try {
    await expect(f.mutate(stage, true, () => {
      f.rotateCredential();
      // target only the new head's directory barrier after the original watch ticket was visibly spent
      fault = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
        if (failures === 0 && readlinkSync(`/proc/self/fd/${fd}`) === f.admission.path) {
          const head: { state: { sidecarGrants: Array<{ status: string }> } } = JSON.parse(readFileSync(join(f.admission.path, 'admission-head.json'), 'utf8'));
          // first observe the completed spend and then fail the settlement only once
          if (head.state.sidecarGrants.some(grant => grant.status === 'spent')) spent = true;
          // do not fault the unrelated controller detach transaction
          if (spent && head.state.sidecarGrants.length === 0) { failures++; throw new Error('fixture settlement fsync failure'); }
        }
        actual(fd);
      });
      syncBuiltinESMExports();
    })).rejects.toThrow('Conductor channel closed');
  } finally {
    fault?.mockRestore();
    syncBuiltinESMExports();
  }
  expect(failures).toBe(1);
  expect(f.controllerCurrent()).toBe(false);
  expect(existsSync(join(f.store.directory.path, 'watch'))).toBe(false);
  expect(existsSync(join(f.cwd.path, 'native-booted'))).toBe(false);
  expect((await readdir(f.store.directory.path)).filter(name => name.startsWith('receipt-'))).toEqual([]);
});

// the physical owner and exact stored origin outlive an acknowledgement lost with its RAC socket
it.runIf(canIsolate)('does not repeat an unacknowledged start after actual controller disconnect', async () => {
  const f = await fixture();
  const binding = f.watch;
  const status = f.publish({ op: 'watch.status', nonce: randomUUID(), binding });
  expect(await f.mutate({ op: 'watch.stage', nonce: randomUUID(), binding, command: 'fixture-not-interpreted' })).toEqual({ kind: 'accepted' });
  const staged = await f.pipe.readSidecar('watch.status', binding.watchBirth, status);
  // start can use only the actual origin produced by the original staging attempt
  if (staged.kind !== 'staged' || staged.origin === undefined) throw new Error('missing original stdout origin');
  const { origin } = staged;
  const cut = f.pipe.snapshot().cut;
  f.disconnectBeforeReply();
  const start = { op: 'watch.start' as const, nonce: randomUUID(), binding, origin };
  await expect(f.mutate(start)).rejects.toThrow('Conductor channel closed');
  await vi.waitFor(() => expect(headOf(f.writer.inspect())).toMatchObject({ controller: 'detached', sidecarGrants: [] }));
  const pipe = await f.attach(cut);
  expect(await pipe.readSidecar('watch.status', binding.watchBirth, status)).toMatchObject({ kind: 'enqueued', origin });
  const replay = pipe.reserveSidecar(start.op, binding.watchBirth, f.publish(start))!;
  expect(await pipe.sendSidecar(replay)).toEqual({ kind: 'unknown' });
  expect(await readFile(join(f.cwd.path, 'native-commands'), 'utf8')).toBe('command\n');
  expect(await f.actors.stop()).toBe(true);
});

// wire-only selectors cannot repair or replace unverifiable private request evidence
it.runIf(canIsolate)('holds cross-place, mismatched hash and corrupt private journals without launching', async () => {
  const f = await fixture();
  const stage = { op: 'watch.stage' as const, nonce: randomUUID(), binding: f.watch, command: 'fixture-not-interpreted' };
  expect(publishCodexConductorHostSidecarRequest({ ...f.store, request: { ...stage, binding: { ...f.watch, placeId: 'foreign:/place' } } })).toBeUndefined();
  const differentCwd = { ...stage, nonce: randomUUID(), binding: { ...f.watch, cwd: f.root } };
  expect(await f.mutate(differentCwd, false)).toEqual({ kind: 'unknown' });
  const digest = f.publish(stage);
  const path = join(f.store.directory.path, `request-${digest}.json`);
  const document = JSON.parse(await readFile(path, 'utf8'));
  const authentic = await readFile(path, 'utf8');
  await writeFile(path, `${JSON.stringify({ ...document, mac: sha('foreign') })}\n`);
  expect(publishCodexConductorHostSidecarRequest({ ...f.store, request: stage })).toBeUndefined();
  const reservation = f.pipe.reserveSidecar('watch.stage', f.watch.watchBirth, digest)!;
  expect(await f.pipe.sendSidecar(reservation)).toEqual({ kind: 'unknown' });
  await writeFile(path, authentic);
  await chmod(path, 0o644);
  expect(publishCodexConductorHostSidecarRequest({ ...f.store, request: stage })).toBeUndefined();
  await chmod(path, 0o600);
  expect(publishCodexConductorHostSidecarRequest({ ...f.store, key: randomBytes(32), request: stage })).toBeUndefined();
  expect(f.publish(stage)).toBe(digest);
  await rename(path, path + '.private');
  expect(await f.pipe.sendSidecar(f.pipe.reserveSidecar('watch.stage', f.watch.watchBirth, digest)!)).toEqual({ kind: 'unknown' });
  expect(existsSync(join(f.cwd.path, 'native-booted'))).toBe(false);
  expect(existsSync(join(f.store.directory.path, 'watch'))).toBe(false);
});
