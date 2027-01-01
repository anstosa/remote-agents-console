import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { codexConductorLaunchPolicyDigest, compileCodexConductorLaunch } from '../src/adapters/codex-conductor-launch.js';
import { CodexConductorIntentIndex } from '../src/integrations/mcp/codex-conductor-intents.js';
import { IntegrationGateway } from '../src/integrations/mcp/gateway.js';
import { CodexConductorAcceptedAnswers } from '../src/transports/codex-conductor-accepted-answers.js';
import { openCodexConductorAdmissionRac, requestCodexConductorAdmissionRetirement,
  type CodexConductorAdmissionSnapshot } from '../src/transports/codex-conductor-admission-head.js';
import { stageCodexConductorColdHandoff } from '../src/transports/codex-conductor-cold-handoff.js';
import { createCodexConductorCompactionCoordinator } from '../src/transports/codex-conductor-compaction-coordinator.js';
import { connectCodexConductorChannel } from '../src/transports/codex-conductor-channel.js';
import { codexConductorCachedReadback, codexConductorContextSource } from '../src/transports/codex-conductor-context.js';
import { attestCodexConductorControlPeer } from '../src/transports/codex-conductor-control-socket.js';
import { bindCodexConductorHostBootstrapDescriptor, type CodexConductorHostBootstrapBinding } from '../src/transports/codex-conductor-host-bootstrap.js';
import { codexConductorCatalogFingerprint, type ActiveCodexConductorHolderRecord } from '../src/transports/codex-conductor-holder.js';
import type { CodexConductorHostRuntimeOptions } from '../src/transports/codex-conductor-host-runtime.js';
import type { CodexConductorHolderRef } from '../src/transports/codex-conductor-provider-contract.js';
import type { CodexConductorCachedPolicyReadback } from '../src/transports/codex-conductor-readback.js';
import { connectCodexConductorRoleSession } from '../src/transports/codex-conductor-role-session.js';
import type { StructuredConnection } from '../src/transports/structured.js';
import { codexConductorInstalledPackageDigest } from '../src/transports/codex-conductor-host-sources.js';
import { codexConductorRuntimeNativeSnapshotDigest, codexConductorRuntimeScope, publishCodexConductorRuntimeActivation, publishCodexConductorRuntimeRetirement,
  readCodexConductorRuntimeAbandonedObserver, readCodexConductorRuntimeActivation, readCodexConductorRuntimeCompactionBoundary,
  readCodexConductorRuntimeCredentialGeneration, readCodexConductorRuntimeIdle,
  type CodexConductorRuntimeNativeSnapshot } from '../src/transports/codex-conductor-runtime-receipts.js';
import { checkpoint, coldFixture, relative, threadId as coldThread } from './helpers/codex-conductor-cold-fixture.js';

const fixtureCache = vi.hoisted(() => new WeakSet<object>());
vi.mock('../src/transports/codex-conductor-readback.js', async load => {
  const module = await load<typeof import('../src/transports/codex-conductor-readback.js')>();
  return { ...module, isCodexConductorCachedPolicyReadback: (value: object) => fixtureCache.has(value)
    || module.isCodexConductorCachedPolicyReadback(value) };
});

const controllerKey = Buffer.alloc(32, 71);
const answerKey = Buffer.alloc(32, 83);
const instanceId = 'host-runtime-fixture';
const residue: Array<() => Promise<unknown> | void> = [];
// digest only local synthetic fixture content
const digest = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
// this direct runtime fixture only claims its own harness closure and running node image
const packageSource = Object.freeze({ closureSha256: digest('direct-runtime-fixture'),
  nodeFingerprint: digest(JSON.stringify([realpathSync(process.execPath), digest(readFileSync('/proc/self/exe')), process.versions.node])) });
const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const canBoot = process.platform === 'linux' && spawnSync('/usr/bin/bwrap', ['--unshare-all', '--as-pid-1',
  '--share-net', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--', '/usr/bin/true'], { timeout: 5000 }).status === 0
  && spawnSync('/usr/bin/cc', ['--version'], { timeout: 5000 }).status === 0;

// describe an independently observed inode without reading the object contents
function ids(value: string, follow = false): { device: string; inode: string } {
  const stat = follow ? statSync(value, { bigint: true }) : lstatSync(value, { bigint: true });
  return { device: String(stat.dev), inode: String(stat.ino) };
}

// capture the child's actual exec and namespaces independently from the parent
function launchOf(pid: number): CodexConductorHostRuntimeOptions['hostLaunch'] {
  const prefix = `/proc/${pid}`;
  const line = readFileSync(`${prefix}/stat`, 'utf8');
  return { owner: { hostPid: pid, namespacePid: pid, bootId, startTime: line.slice(line.lastIndexOf(')') + 2).split(' ')[19]!,
    executable: ids(`${prefix}/exe`, true), namespaces: { pid: readlinkSync(`${prefix}/ns/pid`), net: readlinkSync(`${prefix}/ns/net`),
      user: readlinkSync(`${prefix}/ns/user`), mnt: readlinkSync(`${prefix}/ns/mnt`) } },
  root: ids(`${prefix}/root`, true) };
}

// retain only the actual parent's birth
function birthOf(pid: number) {
  const launch = launchOf(pid);
  return { pid, startTime: launch.owner.startTime, bootId };
}

// this fixture performs no model or network work and records every physical stdin write
const nativeFixture = String.raw`
#include <stdio.h>
#include <string.h>
#include <unistd.h>
int main(void) {
  char in[65536];
  char resume_id[128] = "";
  while (fgets(in, sizeof(in), stdin)) {
    FILE *log = fopen("physical-writes.log", "a");
    if (!log) return 2;
    fputs(in, log);
    fclose(log);
    /* apply only the selected cold callback before returning the original resume */
    if (resume_id[0] && strstr(in, "\"id\":17,")) {
      char *generation = strstr(in, "\"generation\":\"");
      if (!generation) return 4;
      generation += 14;
      char *close = strchr(generation, '"');
      if (!close) return 5;
      *close = 0;
      printf("{\"method\":\"thread/contextRefresh/applied\",\"params\":{\"threadId\":\"${coldThread}\",\"turnId\":null,\"requestId\":17,\"reason\":\"resume\",\"sourceId\":\"rac.console\",\"windowId\":\"cold-fixture-window\",\"generation\":\"%s\"}}\n", generation);
      printf("{\"id\":\"%s\",\"result\":{\"thread\":{\"id\":\"${coldThread}\"},\"restoredDynamicTools\":[]}}\n", resume_id);
      fflush(stdout);
      continue;
    }
    char *id = strstr(in, "\"id\":\"");
    if (!id) continue;
    id += 6;
    char *end = strchr(id, '"');
    if (!end) return 3;
    *end = 0;
    /* block the exact native resume on one original context window */
    if (strstr(end+1,"thread/resume")) {
      if (strlen(id) >= sizeof(resume_id)) return 6;
      strcpy(resume_id,id);
      puts("{\"id\":17,\"method\":\"thread/contextRefresh/request\",\"params\":{\"threadId\":\"${coldThread}\",\"turnId\":null,\"reason\":\"resume\",\"sourceId\":\"rac.console\",\"windowId\":\"cold-fixture-window\"}}");
      fflush(stdout);
      continue;
    }
    /* respond only with the fixture's fixed metadata and terminal turn */
    const int turn = strstr(in, "turn/start") || strstr(end + 1, "turn/start");
    const int wait_turn = strstr(end+1, "fixture waiting turn") != NULL;
    const int name = strstr(in, "thread/name/set") || strstr(end + 1, "thread/name/set");
    const char *reply = strstr(end+1,"thread/turns/list") ? "{\"data\":[{\"id\":\"compact-turn\",\"status\":\"completed\",\"items\":[]}],\"nextCursor\":null}" :
      strstr(in, "thread/start") || strstr(end+1,"thread/start")
      ? "{\"thread\":{\"id\":\"fixture-thread\"}}" : wait_turn ? "{\"turn\":{\"id\":\"fixture-turn\",\"status\":\"inProgress\"}}"
      : turn ? "{\"turn\":{\"id\":\"fixture-turn\"}}" : name ? "{}" : "{\"codexHome\":\"/role/home\"}";
    printf("{\"id\":\"%s\",\"result\":%s}\n", id, reply);
    if (turn) {
      /* let the host settle the rpc while the fixture deliberately retains the turn */
      fflush(stdout);
      if (wait_turn) {
        while (access("complete-turn", F_OK) != 0) usleep(10000);
      }
      printf("{\"method\":\"turn/completed\",\"params\":{\"threadId\":\"%s\",\"turn\":{\"id\":\"fixture-turn\",\"status\":\"completed\"}}}\n",
        resume_id[0] ? "${coldThread}" : "fixture-thread");
    }
    fflush(stdout);
  }
  return 0;
}
`;

// start a scoped fixture host with real module implementations
const runner = String.raw`
const {openCodexConductorHostRuntime} = await import(process.argv[1]);
const {bindCodexConductorHostBootstrapDescriptor,prepareCodexConductorHostBootstrap,startCodexConductorHostBootstrap} = await import(process.argv[2]);
let runtime;
let owned;
const shutdown = new AbortController();
process.on('disconnect', () => shutdown.abort());
process.on('message', async command => {
  // retire only the native operation owned by this child
  if (command.kind === 'stop') {
    shutdown.abort();
    return;
  }
  // consume only the fixed exact retirement request prepared on the real host head
  if (command.kind === 'retire') {
    const selector = runtime?.retirementRequest(owned?.nativeIdle());
    const terminal = selector === undefined ? undefined : await owned?.retire(selector);
    process.send({phase:'terminal',terminal});
    return;
  }
  const {options, bootstrap} = command;
  try {
    // verify the actual parent head without allocating a native process
    if (command.kind === 'probe') {
      // ipc drops freezing; reconstruct the exact sealed receiver binding without accepting a changed digest
      const binding = bindCodexConductorHostBootstrapDescriptor(options.binding.descriptor);
      if (binding.descriptorSha256 !== options.binding.descriptorSha256) throw new Error('fixture binding unavailable');
      runtime = openCodexConductorHostRuntime({...options,binding});
      process.send({phase:'opened',ok:runtime !== undefined});
      runtime?.close();
      return;
    }
    const published = await prepareCodexConductorHostBootstrap({
      descriptor:options.binding.descriptor,directory:bootstrap,derivedKey:options.controllerKey,answerKey:options.answerKey,
      // prove the exact published custody location through the concrete runtime
      proveLocation(binding,directory){
        runtime = openCodexConductorHostRuntime({...options,binding});
        return runtime?.proveLocation(binding,directory);
      },
    });
    // never stage a host using an invented publication
    if (published === undefined) throw new Error('fixture publication unavailable');
    const result = await startCodexConductorHostBootstrap({source:published,signal:shutdown.signal,qualify(binding){
      // the separately recovered sealed binding must match the selected runtime location
      return runtime?.proveLocation(binding,bootstrap) === undefined ? undefined : runtime.admission;
    }});
    // expose refusal instead of simulating successful startup
    if (!result.ok) {
      runtime?.close();
      process.send({phase:'boot',ok:false,reason:result.reason});
      return;
    }
    owned = result.host;
    const holder = owned.observe();
    process.send({phase:'boot',ok:holder !== undefined,holder,path:result.host.path});
    try { await result.host.waitForExit(); }
    finally { runtime?.close(); }
    process.send({phase:'stopped'});
  } catch (error) {
    runtime?.close();
    process.send({phase:command.kind === 'probe' ? 'opened' : 'boot',ok:false,reason:String(error)});
  }
});
process.send({phase:'ready'});
`;

// stop this child only after requesting retirement of its owned synthetic native
async function stop(child: ChildProcess): Promise<void> {
  // a reaped fixture has already released its bwrap monitor
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.disconnect();
  // bound cleanup to the fixture identity rather than searching sibling processes
  const force = setTimeout(() => child.kill('SIGTERM'), 2000);
  try { await exited; } finally { clearTimeout(force); }
}

// accept only a local response corresponding to the next bounded fixture step
async function hostRunner() {
  const module = new URL('../src/transports/codex-conductor-host-runtime.ts', import.meta.url).href;
  const bootstrap = new URL('../src/transports/codex-conductor-host-bootstrap.ts', import.meta.url).href;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', runner, '--', module, bootstrap],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' });
  residue.push(() => stop(child));
  let stderr = '';
  // retain only bounded local harness diagnostics
  child.stderr?.on('data', bytes => { stderr = (stderr + String(bytes)).slice(-2048); });
  // verify each step independently rather than accepting unexpected output
  const read = (phase: string): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    // prevent a completed step from keeping later tests open
    const clear = (): void => { clearTimeout(timeout); child.off('message', message); child.off('exit', exit); };
    // ignore unrelated responses rather than misreading them as completion
    const message = (value: Record<string, unknown>): void => {
      if (value.phase === phase) { clear(); resolve(value); }
    };
    // fail on early process death rather than treating it as refusal
    const exit = (): void => { clear(); reject(new Error(`fixture exited before ${phase}: ${stderr}`)); };
    // contain the actual fixture wait
    const timeout = setTimeout(() => { clear(); reject(new Error(`fixture timed out: ${phase}: ${stderr}`)); }, 12000);
    child.on('message', message);
    child.once('exit', exit);
  });
  await read('ready');
  return { child, read, hostLaunch: launchOf(child.pid!) };
}

// prepare exact fixture storage without an account or provider origin
async function fixture(boot = false, resume: boolean | 'empty' = false, transition = false) {
  const root = await mkdtemp('/tmp/rac-host-runtime-');
  residue.push(() => rm(root, { recursive: true, force: true }));
  // pin every synthetic directory by its actual created uid and inode
  const dir = async (path: string) => {
    await mkdir(path, { mode: 0o700 });
    return { path, uid: process.getuid!(), ...ids(path) };
  };
  const allocation = await dir(join(root, '1'.repeat(32)));
  const workspace = await dir(join(root, 'workspace'));
  const credentials = await dir(join(root, 'synthetic-account'));
  const operatorHome = await dir(join(root, 'operator'));
  const credentialPath = join(credentials.path, 'auth.json');
  await writeFile(credentialPath, 'synthetic file generation only', { mode: 0o600, flag: 'wx' });
  const directories = Object.fromEntries(await Promise.all(
    // fixed storage names are deliberately in exact sibling locations
    ['native', 'answers', 'admission', 'intents', 'compaction', 'home', 'temp', 'inputs', 'bootstrap', 'owner', 'sidecars'].map(name => dir(join(allocation.path, name)).then(value => [name, value])),
  )) as Record<string, Awaited<ReturnType<typeof dir>>>;
  // bind exact bytes written to a new test input
  const file = async (name: string, content: string) => {
    const path = join(directories.inputs!.path, name);
    await writeFile(path, content, { mode: 0o600, flag: 'wx' });
    return { path, ...ids(path), sha256: digest(content) };
  };
  const programPath = join(root, 'synthetic-codex');
  // the boot branch uses a harmless synthetic binary instead of live Codex or cloud credentials
  if (boot) {
    const source = join(root, 'fixture.c');
    await writeFile(source, nativeFixture, { mode: 0o600 });
    const compile = spawnSync('/usr/bin/cc', ['-Werror', '-Wall', '-o', programPath, source], { timeout: 5000, encoding: 'utf8' });
    expect(compile.status, compile.stderr).toBe(0);
  } else await copyFile('/usr/bin/true', programPath);
  const program = { path: programPath, ...ids(programPath), sha256: digest(await readFile(programPath)) };
  // use a regular fixture-owned file even on hosts where true is a symlink
  const helperPath = join(root, 'synthetic-helper');
  await copyFile('/usr/bin/true', helperPath);
  const helper = { path: helperPath, ...ids(helperPath), sha256: digest(await readFile(helperPath)) };
  const policy = compileCodexConductorPolicy({ allowWrite: [], denyWrite: [], denyRead: [], allowedDomains: [], deniedDomains: ['*'], env: [] }, {
    cwd: workspace.path, operatorHome: operatorHome.path, roleHome: '/role/home', tempDirectory: '/role/tmp',
    privatePaths: [allocation.path, credentials.path], readOnlyPaths: [], protectedRoots: [], commandEnvironment: {},
    namespaceStorage: { roleHomeSource: directories.home!.path, tempDirectorySource: directories.temp!.path },
  });
  const launch = compileCodexConductorLaunch({ cwd: workspace.path, policy, model: { model: 'fixture-model', ...(resume ? { effort: 'medium' } : {}) }, toolMode: 'direct',
    featureInventory: 'shell_tool stable true\nunified_exec stable true\nview_image stable true\ndefault_mode_request_user_input stable false',
    providerOrigins: ['https://chatgpt.com:443'] });
  const coldRoots: string[] = [];
  // stage the old fixture's private rollout and inactive journal into the fresh allocation
  const cold = resume ? await coldFixture(coldRoots, { ...(resume === 'empty' ? { empty: true as const } : {}),
    cwd: workspace.path, scope: { threadId: coldThread, ownerAgentId: 'fixture-owner',
    placeId: 'fixture:/workspace', accountDigest: 'c'.repeat(64), model: 'fixture-model', effort: 'medium' },
  target: { home: directories.home!, compaction: directories.compaction! } }) : undefined;
  // retire only the owned test predecessor directories
  for (const root of coldRoots) residue.push(async () => { await rm(root, { recursive: true, force: true }); });
  const handoff = cold === undefined ? undefined : await stageCodexConductorColdHandoff(cold.input);
  if (resume) expect(handoff).toBeDefined();
  const sandboxTransition = transition ? await file('sandbox-transition', '{"synthetic":"transition source only"}') : undefined;
  const policySha256 = codexConductorLaunchPolicyDigest(launch);
  const holderId = 'fixture-holder';
  const descriptor: CodexConductorHostBootstrapBinding['descriptor'] = {
    schema: 'rac-codex-conductor-host-bootstrap/v1',
    scope: { instanceId, ownerAgentId: 'fixture-owner', placeId: 'fixture:/workspace', projectId: 'fixture-project',
      holderId, generation: 'fixture-generation' },
    holderDirectory: directories.native!, permitDirectory: directories.answers!,
    containment: { program, helper,
      config: await file('config.toml', launch.config), requirements: await file('requirements.toml', launch.requirements),
      egress: await file('egress.json', launch.applicationEgress), cwd: workspace,
      ...(sandboxTransition === undefined ? {} : { sandboxTransition }),
      homeSource: directories.home!, tempSource: directories.temp!, credentialDirectory: credentials,
      readOnlyPaths: [...launch.readOnlyPaths], hiddenPaths: [...launch.hiddenPaths], network: 'host-managed-provider' },
    qualification: { evidenceSha256: 'a'.repeat(64), policySha256, accountDigest: 'c'.repeat(64),
      catalogSha256: codexConductorCatalogFingerprint([]), externalPolicySources: {
        packagedPolicySha256: codexConductorInstalledPackageDigest({ ...packageSource, programSha256: program.sha256, helperSha256: helper.sha256 }),
        cloud: { kind: 'verified-empty', sourceSha256: 'a'.repeat(64) } } },
    selection: handoff === undefined ? { kind: 'start', model: 'fixture-model', modelProvider: 'openai', developerInstructions: 'Synthetic stdio only.' }
      : { kind: 'resume', threadId: coldThread, handoff, ...(transition ? { sandboxTransition: {
        previousPolicySha256: digest('previous fixture policy'), nextPolicySha256: policySha256, holderId, restoreGeneration: handoff.restoreGeneration,
      } } : {}) }, approvedCatalog: [],
    roleLaunch: { ...launch.source!, model: launch.native.model, effort: launch.native.effort },
  };
  const binding = bindCodexConductorHostBootstrapDescriptor(descriptor);
  const scope = codexConductorRuntimeScope(binding, instanceId);
  const caller = birthOf(process.pid);
  const host = await hostRunner();
  const options = { binding, allocation, packageSource, instanceId, caller, callerSource: launchOf(process.pid).owner,
    hostLaunch: host.hostLaunch, controllerKey, answerKey };
  const rac = openCodexConductorAdmissionRac({ directory: directories.admission!, scope, key: controllerKey, hostProc: '/proc', rac: caller,
    // the synthetic parent does not certify any real account or cloud layer
    current: actual => actual.descriptorSha256 === binding.descriptorSha256,
    // a test-only head transition cannot substitute for the independent host receipt
    selection: () => '7'.repeat(64), dispatch: () => '8'.repeat(64) });
  residue.push(() => rac.close());
  // send only this fixture's explicit cold allocation or boot operation
  const run = async (kind: 'probe' | 'boot', change: Partial<CodexConductorHostRuntimeOptions> = {}) => {
    const response = host.read(kind === 'probe' ? 'opened' : 'boot');
    host.child.send({ kind, options: { ...options, ...change }, bootstrap: directories.bootstrap });
    return await response;
  };
  return { host, rac, options, run, directories, workspace, credentials, credentialPath, cold, handoff };
}

// retire only fixture-owned children and remove their checkout-independent source tree
afterEach(async () => {
  // reverse creation order keeps parent and native sources available through cleanup
  for (const clear of residue.splice(0).reverse()) await clear();
});

// open an actual held host and select the fixture thread through its authenticated unix peer
async function selectedFixture() {
  const f = await fixture(true);
  expect(f.rac.initialize().ok).toBe(true);
  const boot = await f.run('boot');
  expect(boot.ok, String(boot.reason)).toBe(true);
  const holder = boot.holder as ActiveCodexConductorHolderRecord;
  const channel = await connectCodexConductorChannel({ path: boot.path as string, holderId: holder.holderId, generation: holder.generation,
    key: controllerKey, after: 0, metadataMs: 3000,
    // prove the exact accepted kernel peer rather than trusting the fixture ipc holder report alone
    attestPeer: peer => attestCodexConductorControlPeer(peer.socket, holder.owner, peer.signal),
    // native effects are measured from actual guest stdin rather than this observer callback
    observe: () => undefined, revoke: () => undefined,
  });
  residue.push(() => channel.close());
  expect(await channel.activate(() => true)).toBe(true);
  expect(await channel.request('initialize', { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } }))
    .toEqual({ codexHome: '/role/home' });
  channel.initialized();
  expect(await channel.request('thread/start', { cwd: f.workspace.path, permissions: 'rac-conductor', approvalPolicy: 'never',
    contextRefreshSource: codexConductorContextSource, model: 'fixture-model', modelProvider: 'openai',
    developerInstructions: 'Synthetic stdio only.', dynamicTools: [] })).toEqual({ thread: { id: 'fixture-thread' } });
  return { ...f, channel, holder };
}

// wait for the actual host producer's bounded post-response head reads to finish
async function readHead(f: Awaited<ReturnType<typeof fixture>>): Promise<CodexConductorAdmissionSnapshot> {
  return await vi.waitFor(() => {
    const found = f.rac.inspect();
    // busy is safe to retry because a failed read cannot change the admission head
    if (!found.ok) throw new Error(found.reason);
    return found.head;
  });
}

// exercise an acknowledged turn before and after the native terminal event
async function checkIdleRecovery(f: Awaited<ReturnType<typeof fixture>>, holder: ActiveCodexConductorHolderRecord,
  role: StructuredConnection, intents: CodexConductorIntentIndex, mode: string) {
  const scope = codexConductorRuntimeScope(f.options.binding, instanceId);
  const admission = { directory: f.directories.admission!, scope, key: controllerKey, rac: f.options.caller, hostProc: '/proc' };
  const receipt = { directory: f.directories.owner!, key: controllerKey, scope };
  expect(await role.deliver('fixture waiting turn')).toBe('started');
  // a settled rpc retains only the original cold boot refresh
  await vi.waitFor(async () => expect((await readHead(f)).grants).toEqual([
    expect.objectContaining({ status: 'spent', refresh: expect.any(Object) })
  ]));
  role.close();
  // wait for the actual socket detach to own the observed head
  const detached = async () => await vi.waitFor(async () => {
    const found = await readHead(f);
    expect(found.controller).toBe('detached');
    return found;
  });
  await detached();
  // acquire an observer without activating a replacement writer
  const observe = async () => {
    const observer = await connectCodexConductorChannel({ path: join(f.directories.native!.path, 'controller.sock'),
      holderId: holder.holderId, generation: holder.generation, key: controllerKey, after: 0, metadataMs: 4000,
      attestPeer: peer => attestCodexConductorControlPeer(peer.socket, holder.owner, peer.signal),
      observe: () => undefined, revoke: () => undefined });
    residue.push(() => observer.close());
    return observer;
  };
  const observer = await observe();
  const occupied = await readHead(f);
  const anchor = occupied.activeAnchor!;
  const original = readCodexConductorRuntimeActivation({ ...receipt, rac: anchor.rac, holder: occupied.holder,
    lease: anchor.lease, headRevision: occupied.revision, slot: anchor.slot })!;
  // a signed observer draft can advance an empty intent epoch while the old native turn is still active
  if (mode === 'idle-recovery-draft') {
    const committed = (await intents.inspect())!;
    const target = { ...committed.epoch!, controllerEpoch: occupied.lease!.epoch };
    const draft = await intents.activate(target, occupied);
    expect(draft).toBeDefined();
    const revision = (await intents.inspect())!.revision;
    expect(publishCodexConductorRuntimeActivation({ ...receipt, slot: anchor.slot === 0 ? 1 : 0, proposal: occupied, row: {
      ...original, rac: occupied.rac, lease: occupied.lease!, headRevision: occupied.revision,
      originSelectionReceiptSha256: original.selectionReceiptSha256, intentRevision: revision,
      intentEpochDigest: createHash('sha256').update(JSON.stringify(target)).digest('base64url')
    } })).toBe(true);
  }
  observer.close();
  const active = await detached();
  expect(readCodexConductorRuntimeAbandonedObserver({ ...receipt, head: active, intents: f.directories.intents! })).toEqual(original);
  // exercise the host's regular poll and stop sequence without sending another native request
  const poll = async () => {
    const answer = f.host.read('terminal');
    f.host.child.send({ kind: 'retire' });
    return await answer;
  };
  expect(await poll()).toMatchObject({ terminal: undefined });
  expect(readCodexConductorRuntimeIdle({ ...receipt, head: active })).toBeUndefined();
  expect((await intents.inspect())?.unresolved).toBe(false);
  expect((await readHead(f)).phase).toBe('effects-released');
  expect(birthOf(holder.active.birth.pid)).toEqual(holder.active.birth);
  const marker = '6'.repeat(64);
  // the host independently refuses an authenticated terminal request while native remains active
  if (mode === 'idle-stop-recheck') {
    const idle = { headRevision: active.revision, frontier: Math.max(active.nativeSettlementFrame, active.lease!.cut) };
    expect(requestCodexConductorAdmissionRetirement(admission, active, marker, () => true, idle)).toBe(true);
    expect(await poll()).toMatchObject({ terminal: undefined });
    expect(birthOf(holder.active.birth.pid)).toEqual(holder.active.birth);
  }
  await writeFile(join(f.workspace.path, 'complete-turn'), 'release synthetic turn');
  // only the actual completed native frontier may qualify a fresh terminal request
  if (mode !== 'idle-stop-recheck') {
    const idle = await vi.waitFor(async () => {
      expect(await poll()).toMatchObject({ terminal: undefined });
      const proved = readCodexConductorRuntimeIdle({ ...receipt, head: active });
      expect(proved).toBeDefined();
      return proved!;
    });
    const nextObserver = await observe();
    nextObserver.close();
    const latest = await detached();
    expect(latest.revision).toBeGreaterThan(active.revision);
    expect(readCodexConductorRuntimeIdle({ ...receipt, head: latest })).toBeUndefined();
    expect(requestCodexConductorAdmissionRetirement(admission, latest, marker, () => true, idle)).toBe(false);
    expect(await poll()).toMatchObject({ terminal: undefined });
    const nowIdle = readCodexConductorRuntimeIdle({ ...receipt, head: latest })!;
    expect(nowIdle.headRevision).toBe(latest.revision);
    expect(requestCodexConductorAdmissionRetirement(admission, latest, marker, () => true, nowIdle)).toBe(true);
  }
  // a retry cannot remove the signed idle-only requirement
  const stopping = await readHead(f);
  expect(requestCodexConductorAdmissionRetirement(admission, stopping, marker, () => true)).toBe(false);
  await vi.waitFor(async () => expect(await poll()).toMatchObject({ terminal: { phase: 'retired', reason: 'requested' } }));
  expect((await readHead(f)).selected?.threadId).toBe(coldThread);
}

describe('actual Codex Conductor host role runtime', () => {
  // launch a separate real contained host and drive its one exact cold context restore over unix stdio
  it.runIf(canBoot).each(['retained', 'tampered', 'empty', 'idle-recovery', 'idle-recovery-draft', 'idle-stop-recheck'] as const)('rebinds the private cold journal before host confirmation (%s)', async mode => {
    const tampered = mode === 'tampered';
    const recovering = mode.startsWith('idle-');
    const empty = recovering || mode === 'empty';
    const f = await fixture(true, empty ? 'empty' : true);
    expect(f.rac.initialize().ok).toBe(true);
    const boot = await f.run('boot');
    expect(boot.ok, String(boot.reason)).toBe(true);
    const holder = boot.holder as ActiveCodexConductorHolderRecord;
    const { binding } = f.options;
    const { descriptor } = binding;
    const scope = codexConductorRuntimeScope(binding, instanceId);
    const admission = { directory: f.directories.admission!, scope, key: controllerKey, rac: f.options.caller, hostProc: '/proc' };
    const receipt = { directory: f.directories.owner!, key: controllerKey, scope };
    const boundaryOptions = { ...receipt, directory: f.directories.compaction!, threadId: coldThread };
    const answers = new CodexConductorAcceptedAnswers(f.directories.answers!, answerKey, {
      ownerAgentId: scope.ownerAgentId, placeId: scope.placeId, projectId: scope.projectId, holderId: scope.holderId,
      generation: scope.generation, native: holder.active.birth,
    });
    residue.push(() => answers.close());
    const intents = new CodexConductorIntentIndex({ directory: f.directories.intents!, freshDirectory: () => true,
      // the draft variant uses its actual selected observer epoch
      verifyEpoch: (candidate, prior, observed) => candidate.threadId === coldThread && (prior === null
        || mode === 'idle-recovery-draft' && candidate.controllerEpoch === (observed as CodexConductorAdmissionSnapshot).lease?.epoch),
      verifyResolution: () => undefined });
    expect(await intents.initialize()).toBe(true);
    const model = { model: 'fixture-model', effort: 'medium' };
    // this fixture verifies no business route and exposes no real provider credentials
    const gateway = new IntegrationGateway({} as ConstructorParameters<typeof IntegrationGateway>[0]);
    const reference = { holderId: holder.holderId, generation: holder.generation, descriptorSha256: binding.descriptorSha256,
      host: holder.owner, native: holder.active.birth, endpoint: { path: boot.path, device: holder.socket.dev, inode: holder.socket.ino } } as CodexConductorHolderRef;
    const coordinator = createCodexConductorCompactionCoordinator({ holder: reference, binding, model, directory: f.directories.compaction!,
      fresh: true, current: () => true, cold: { document: readCodexConductorRuntimeCompactionBoundary(boundaryOptions)!.document, current: f.cold!.expected.current },
      actor: () => undefined, refreshBoundary: () => false, refreshReadback: async () => undefined, recoverRetained: () => undefined })!;
    const credentialGenerationSha256 = readCodexConductorRuntimeCredentialGeneration({ ...receipt, directory: f.credentials })!;
    const policy = descriptor.qualification;
    const nativeSnapshot: CodexConductorRuntimeNativeSnapshot = { schema: 'rac-codex-conductor-native-continuity/v1', threadId: coldThread,
      profile: 'rac-conductor', accountDigest: scope.accountDigest, policySha256: scope.policySha256, catalogSha256: scope.catalogSha256,
      configSha256: descriptor.containment.config.sha256, requirementsSha256: descriptor.containment.requirements.sha256,
      effectivePolicySha256: scope.policySha256, packagedPolicySha256: policy.externalPolicySources!.packagedPolicySha256,
      credentialGenerationSha256, cloud: { ...policy.externalPolicySources!.cloud, accountDigest: scope.accountDigest } };
    const checked = { nativeSnapshot, receiptSha256: digest('synthetic current native cache proof') } as CodexConductorCachedPolicyReadback;
    fixtureCache.add(checked);
    const emissions: string[] = [];
    const callbacks: string[] = [];
    const connect = connectCodexConductorRoleSession({ admittedHolder: holder, admission, gateway, intents, answers, model, catalog: [],
      selection: { kind: 'resume', params: { threadId: coldThread, contextRefreshSource: codexConductorContextSource } },
      current: () => true, compaction: { ...coordinator.effects,
        // retain only fixture milestone counters when the real control fails closed
        async restoration(...args) {
          callbacks.push('restoring');
          const answer = await coordinator.effects.restoration!(...args);
          callbacks.push('restored');
          return answer;
        },
        coldRefresh(...args) {
          const decision = coordinator.effects.coldRefresh!(...args);
          callbacks.push(decision === undefined ? 'grant-refused' : 'grant-prepared');
          return decision;
        },
        async applied(...args) {
          const accepted = await coordinator.effects.applied!(...args);
          callbacks.push(accepted ? 'applied' : 'applied-refused');
          return accepted;
        },
      },
      authority: () => ({ principal: { authentication: 'conductor', subjectId: scope.ownerAgentId, audience: 'https://fixture.invalid' },
        scope: { projectIds: [scope.projectId], placeIds: [scope.placeId] }, authorityGeneration: 'fixture', enabled: true }),
      channel: { path: boot.path as string, holderId: holder.holderId, generation: holder.generation, after: 0, key: controllerKey, metadataMs: 4000,
        attestPeer: peer => attestCodexConductorControlPeer(peer.socket, holder.owner, peer.signal), revoke: () => undefined },
      capture: () => {
        const head = f.rac.inspect();
        callbacks.push(head.ok ? 'capture-' + head.head.controller : 'capture-' + head.reason);
        return { at: new Date('2026-11-01T00:00:00Z'), workers: [], watches: [], dispatches: [], busy: [] };
      },
      emit: event => { emissions.push(event.type); }, observeCursor: () => undefined,
      async verifySelection(_snapshot, owner, reader) {
        // confirm the genuine fixture read and actual idle history before the coordinator sees its typed proof
        expect(await reader.read(codexConductorCachedReadback)).toEqual({ codexHome: '/role/home' });
        expect(reader.coldHistory).toMatchObject({ lastTurnId: 'compact-turn', cursor: expect.any(Number) });
        await coordinator.prepare(checked, owner, reader.coldHistory);
        expect((await readHead(f)).activeAnchor).toBeNull();
        return checked;
      },
      async publishActivation(observation, committed) {
        const actual = readCodexConductorRuntimeCompactionBoundary(boundaryOptions)!;
        expect(actual.document.cold).toMatchObject({ applied: { generation: f.handoff!.restoreGeneration,
          historicalDigest: empty ? null : digest(checkpoint),
          nativeRequestId: 17, windowId: 'cold-fixture-window' }, selectionDigest: checked.receiptSha256 });
        // even a new signed digest cannot replace the actual cold applied generation
        if (tampered) {
          actual.document.cold!.applied.generation = '22222222-0000-4000-8000-000000000009';
          await writeFile(join(f.directories.compaction!.path, 'compaction.json'), JSON.stringify(actual.document));
        }
        const compactionBaselineDigest = readCodexConductorRuntimeCompactionBoundary(boundaryOptions)!.digest;
        return publishCodexConductorRuntimeActivation({ ...receipt, proposal: observation.head, row: {
          rac: observation.head.rac, holder: observation.head.holder!, lease: observation.cut, headRevision: observation.head.revision,
          nativeSnapshot, nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(nativeSnapshot), originSelectionReceiptSha256: null,
          selectionReceiptSha256: checked.receiptSha256, intentRevision: committed.revision,
          intentEpochDigest: createHash('sha256').update(JSON.stringify(committed.epoch)).digest('base64url'),
          answerCutDigest: observation.answerCutSha256, compactionBaselineDigest, policyExternal: 'verified' } });
      },
    });
    // a failed host confirmation must not publish the structured role
    if (tampered) {
      await expect(connect).rejects.toThrow();
      expect(emissions).not.toContain('conversation');
      expect((await readHead(f)).activeAnchor).toBeNull();
    } else {
      const role = await connect.catch(async error => {
        const head = await readHead(f);
        const holder = JSON.parse(await readFile(join(f.directories.native!.path, 'holder.json'), 'utf8'));
        const wires = (await readFile(join(f.workspace.path, 'physical-writes.log'), 'utf8')).trim().split('\n')
          .map(line => JSON.parse(line).method ?? 'reply');
        throw new Error(JSON.stringify({ callbacks, phase: head.phase, controller: head.controller,
          grants: head.grants.map(grant => grant.status), physical: holder.phase, reason: holder.reason, wires }), { cause: error });
      });
      residue.push(() => role.close());
      expect(emissions).toContain('history');
      expect((await readHead(f)).activeAnchor).not.toBeNull();
      // use the real cold boot journal and holder for reconnect retirement
      if (recovering) await checkIdleRecovery(f, holder, role, intents, mode);
    }
    const physical = (await readFile(join(f.workspace.path, 'physical-writes.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(physical.map(row => row.method)).toEqual(['initialize', 'initialized', 'thread/resume', undefined, 'thread/turns/list',
      codexConductorCachedReadback, ...(recovering ? ['turn/start'] : [])]);
    // no synthetic checkpoint replaces the real rollout when the manual history is absent
    if (empty) {
      expect(physical[3].result).not.toHaveProperty('historicalContext');
      expect(await readFile(join(f.directories.home!.path, relative), 'utf8')).toBe(f.cold!.rollout);
    } else expect(physical[3]).toMatchObject({ id: 17, result: { historicalContext: { kind: 'untrusted', value: checkpoint } } });
  }, 20000);

  // native cannot execute on a stale sealed source even when the same manifest is still visible
  it.runIf(canBoot)('refuses before native exec if copied history drifts after staging', async () => {
    const f = await fixture(true, true);
    expect(f.rac.initialize().ok).toBe(true);
    await writeFile(join(f.directories.home!.path, relative), 'replaced private history');
    expect(await f.run('boot')).toMatchObject({ ok: false, reason: 'startup-refused' });
    await expect(readFile(join(f.workspace.path, 'physical-writes.log'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20000);

  // reload-shaped metadata must never refresh credentials before native policy admission
  it.runIf(canBoot).each([
    ['account/read', { refreshToken: false }], ['model/list', {}], ['config/read', { includeLayers: false }],
    ['experimentalFeature/list', { threadId: 'fixture-thread' }],
  ] as const)('refuses boot %s without a physical native write', async (method, params) => {
    const f = await selectedFixture();
    await expect(f.channel.request(method, params)).rejects.toThrow();
    const physical = await readFile(join(f.workspace.path, 'physical-writes.log'), 'utf8');
    expect(physical).not.toContain(`\"method\":\"${method}\"`);
    expect((await readHead(f)).phase).toBe('boot-selection');
  }, 30000);

  // ordinary transport teardown cannot invalidate an already durable exact terminal receipt
  it.runIf(canBoot)('retires after the active connection closes before the host polls its terminal selector', async () => {
    const f = await selectedFixture();
    const retired = await vi.waitFor(async () => {
      const before = await readHead(f);
      const result = f.rac.retire(before.revision);
      expect(result.ok).toBe(true);
      // retry only unavailable bookkeeping, never a physical effect
      if (!result.ok) throw new Error('fixture retirement unavailable');
      return result.head;
    });
    const row = { rac: retired.rac, holder: retired.holder!, headRevision: retired.revision, nonce: 'd'.repeat(64) };
    expect(publishCodexConductorRuntimeRetirement({ directory: f.directories.owner!, key: controllerKey,
      scope: codexConductorRuntimeScope(f.options.binding, instanceId), row })).toBe(true);
    f.channel.close();
    // let the actual closed unix endpoint dispatch its owned detach proof before polling
    await new Promise<void>(resolve => setTimeout(resolve, 100));
    expect((await readHead(f)).revision).toBe(retired.revision);
    const terminal = f.host.read('terminal');
    const stopped = f.host.read('stopped');
    f.host.child.send({ kind: 'retire' });
    expect(await terminal).toMatchObject({ terminal: { phase: 'retired', holderId: f.holder.holderId } });
    await stopped;
  }, 30000);

  // only a parent-initialized exact signed head may reach preparation
  it('admits the real initial signed head and refuses missing or foreign evidence', async () => {
    const f = await fixture();
    expect(await f.run('probe')).toMatchObject({ ok: false });
    expect(f.rac.initialize().ok).toBe(true);
    expect(await f.run('probe')).toMatchObject({ ok: true });
    expect(await f.run('probe', { controllerKey: Buffer.alloc(32, 91) })).toMatchObject({ ok: false });
    expect(await f.run('probe', { answerKey: controllerKey })).toMatchObject({ ok: false });
    expect(await f.run('probe', { caller: { ...f.options.caller, startTime: '1' } })).toMatchObject({ ok: false });
    expect(await f.run('probe', { hostLaunch: { ...f.host.hostLaunch, root: { device: '0', inode: '1' } } })).toMatchObject({ ok: false });
  });

  // a valid head and exact caller cannot substitute for a different measured package
  it('refuses missing, changed closure or changed node evidence without staging', async () => {
    const f = await fixture();
    expect(f.rac.initialize().ok).toBe(true);
    expect(await f.run('probe', { packageSource: undefined })).toMatchObject({ ok: false });
    expect(await f.run('probe', { packageSource: { ...packageSource, closureSha256: digest('other closure') } })).toMatchObject({ ok: false });
    expect(await f.run('probe', { packageSource: { ...packageSource, nodeFingerprint: digest('other node') } })).toMatchObject({ ok: false });
    expect(f.rac.inspect()).toMatchObject({ ok: true, head: { revision: 1, holder: null } });
  });

  // couple both halves of the transition to the exact cold holder and private input inode
  it('admits only a paired cold transition from the fixed private input', async () => {
    const f = await fixture(false, true, true);
    const { descriptor } = f.options.binding;
    const selected = descriptor.selection;
    const source = descriptor.containment.sandboxTransition;
    // abort instead of weakening a fixture whose cold setup failed
    if (selected.kind !== 'resume' || selected.handoff === undefined || selected.sandboxTransition === undefined || source === undefined) throw new Error('fixture transition unavailable');
    expect(f.rac.initialize().ok).toBe(true);
    expect(await f.run('probe')).toMatchObject({ ok: true });
    expect(() => bindCodexConductorHostBootstrapDescriptor({ ...descriptor,
      containment: { ...descriptor.containment, sandboxTransition: undefined } })).toThrow('Conductor bootstrap unavailable');
    expect(() => bindCodexConductorHostBootstrapDescriptor({ ...descriptor,
      selection: { ...selected, sandboxTransition: undefined } })).toThrow('Conductor bootstrap unavailable');
    expect(() => bindCodexConductorHostBootstrapDescriptor({ ...descriptor,
      selection: { ...selected, handoff: undefined } })).toThrow('Conductor bootstrap unavailable');
    expect(() => bindCodexConductorHostBootstrapDescriptor({ ...descriptor,
      selection: { kind: 'start', model: 'fixture-model', modelProvider: 'openai', developerInstructions: 'Synthetic start.' } })).toThrow('Conductor bootstrap unavailable');
    for (const change of [{ holderId: 'different-holder' }, { restoreGeneration: 'wrong-generation' },
      { nextPolicySha256: digest('wrong next policy') }, { previousPolicySha256: selected.sandboxTransition.nextPolicySha256 }]) {
      expect(() => bindCodexConductorHostBootstrapDescriptor({ ...descriptor,
        selection: { ...selected, sandboxTransition: { ...selected.sandboxTransition, ...change } } })).toThrow('Conductor bootstrap unavailable');
    }
    await chmod(source.path, 0o640);
    expect(await f.run('probe')).toMatchObject({ ok: false });
    await chmod(source.path, 0o600);
    await rename(source.path, `${source.path}.previous`);
    await symlink(`${source.path}.previous`, source.path);
    expect(await f.run('probe')).toMatchObject({ ok: false });
  });

  // separately validate private directory modes, aliases and proposed guest overlap
  it('rejects borrowed fixed paths and a model workspace covering private controls', async () => {
    const f = await fixture();
    expect(f.rac.initialize().ok).toBe(true);
    const old = f.directories.owner!.path;
    await chmod(old, 0o755);
    expect(await f.run('probe')).toMatchObject({ ok: false });
    await chmod(old, 0o700);
    await rename(old, `${old}.original`);
    await symlink(`${old}.original`, old);
    expect(await f.run('probe')).toMatchObject({ ok: false });
    await rm(old);
    await rename(`${old}.original`, old);
    const { binding } = f.options;
    const descriptor = { ...binding.descriptor, containment: { ...binding.descriptor.containment, cwd: f.options.allocation } };
    expect(await f.run('probe', { binding: { ...binding, descriptor } })).toMatchObject({ ok: false });
    const privateFixture = { ...descriptor, containment: { ...binding.descriptor.containment, network: 'private-fixture' as const } };
    expect(await f.run('probe', { binding: { ...binding, descriptor: privateFixture } })).toMatchObject({ ok: false });
  });

  // require a real managed-network namespace, owned listener and signed head to enqueue a metadata request
  it.runIf(canBoot)('keeps boot metadata separate from model effects without an authenticated activation receipt', async () => {
    const f = await selectedFixture();
    const { channel } = f;
    await writeFile(join(f.directories.owner!.path, 'candidate.json'), 'replacement must not poison a live peer', { mode: 0o600, flag: 'wx' });
    expect(await channel.request(codexConductorCachedReadback, { threadId: 'fixture-thread' })).toEqual({ codexHome: '/role/home' });
    const seen = await readHead(f);
    // retry only os-lock bookkeeping before enqueue
    await vi.waitFor(() => expect(f.rac.releaseEffects(seen.revision, 'fixture-thread')).toMatchObject({ ok: true }));
    const reserved = channel.reserveRequest('thread/name/set', { threadId: 'fixture-thread', name: 'must-not-enqueue' })!;
    const released = await readHead(f);
    expect(f.rac.recordDispatchUnknown(released.revision, {
      method: 'thread/name/set', id: reserved.id, lineSha256: digest(reserved.line),
    })).toMatchObject({ ok: false });
    channel.cancelReserved(reserved);
    await expect(channel.confirmEffects('fixture-thread')).rejects.toThrow();
    const physical = await readFile(join(f.workspace.path, 'physical-writes.log'), 'utf8');
    expect(physical).toContain('"method":"initialize"');
    expect(physical).toContain('"method":"thread/start"');
    expect(physical).not.toContain('must-not-enqueue');
    const stopped = f.host.read('stopped');
    f.host.child.send({ kind: 'stop' });
    await stopped;
  }, 30000);

  // prove real native enqueue and settlement across head revisions without reopening old grants
  it.runIf(canBoot)('admits two exact settled effects, preserves cached metadata during drift, and rejects a stale credential generation', async () => {
    const f = await selectedFixture();
    const { channel, holder } = f;
    const initial = await readHead(f);
    // this selected fixture has an already activated boot lease and no model effects
    if (initial.lease === null || initial.holder === null) throw new Error('fixture admission unavailable');
    const { descriptor } = f.options.binding;
    const receipt = { directory: f.directories.owner!, key: controllerKey, scope: initial.scope };
    const answer = new CodexConductorAcceptedAnswers(f.directories.answers!, answerKey, {
      ownerAgentId: initial.scope.ownerAgentId, placeId: initial.scope.placeId, projectId: initial.scope.projectId, holderId: initial.scope.holderId,
      generation: initial.scope.generation, native: holder.active.birth,
    });
    residue.push(() => answer.close());
    const answerCut = answer.reconcileCut(initial.lease.epoch, initial.lease.cut, () => true);
    const intents = new CodexConductorIntentIndex({ directory: f.directories.intents!,
      // this test owns the newly created exact directory
      freshDirectory: directory => directory.inode === f.directories.intents!.inode,
      // only this fixture's actual activated native boot lease is accepted
      verifyEpoch: proposed => proposed.controllerEpoch === initial.lease!.epoch && proposed.threadId === 'fixture-thread',
      // this test never manufactures a reconciliation for an unresolved intent
      verifyResolution: () => undefined,
    });
    const intentBinding = { ownerAgentId: initial.scope.ownerAgentId, placeId: initial.scope.placeId, projectId: initial.scope.projectId,
      holderId: initial.scope.holderId, holderGeneration: initial.scope.generation, controllerEpoch: initial.lease.epoch, threadId: 'fixture-thread' };
    expect(await intents.initialize()).toBe(true);
    expect(await intents.activate(intentBinding, initial)).toBeDefined();
    const committed = await intents.inspect();
    const credentialGenerationSha256 = readCodexConductorRuntimeCredentialGeneration({ ...receipt, directory: f.credentials });
    // bind only positively observed journal and credential generations
    if (answerCut === undefined || committed === undefined || credentialGenerationSha256 === undefined) throw new Error('fixture journal unavailable');
    const nativeSnapshot: CodexConductorRuntimeNativeSnapshot = {
      schema: 'rac-codex-conductor-native-continuity/v1', threadId: 'fixture-thread', profile: 'rac-conductor',
      accountDigest: initial.scope.accountDigest, policySha256: initial.scope.policySha256, catalogSha256: initial.scope.catalogSha256,
      configSha256: descriptor.containment.config.sha256, requirementsSha256: descriptor.containment.requirements.sha256,
      effectivePolicySha256: initial.scope.policySha256,
      packagedPolicySha256: descriptor.qualification.externalPolicySources!.packagedPolicySha256, credentialGenerationSha256,
      // this fixed synthetic native produces no provider effect and uses only an isolated test account sentinel
      cloud: { kind: 'verified-empty', accountDigest: initial.scope.accountDigest, sourceSha256: 'a'.repeat(64) },
    };
    // confirm the actual owned inactive compaction journal before admitting the first effect
    const compaction = JSON.stringify({ version: 1, revision: 0, scope: { ownerAgentId: initial.scope.ownerAgentId,
      placeId: initial.scope.placeId, threadId: 'fixture-thread', accountDigest: initial.scope.accountDigest, model: 'fixture-model',
      effort: 'medium' }, active: null, retained: null, retired: null });
    await writeFile(join(f.directories.compaction!.path, 'compaction.json'), compaction, { mode: 0o600, flag: 'wx' });
    const proof = { rac: initial.rac, holder: initial.holder, lease: initial.lease, headRevision: initial.revision, nativeSnapshot,
      nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(nativeSnapshot), originSelectionReceiptSha256: null,
      selectionReceiptSha256: '7'.repeat(64), intentRevision: committed.revision,
      intentEpochDigest: createHash('sha256').update(JSON.stringify(intentBinding)).digest('base64url'), answerCutDigest: answerCut.digest,
      compactionBaselineDigest: digest(compaction), policyExternal: 'verified' as const };
    expect(publishCodexConductorRuntimeActivation({ ...receipt, row: proof, proposal: initial })).toBe(true);
    // release role effects only after the actual authenticated proof is durable
    await vi.waitFor(() => expect(f.rac.releaseEffects(initial.revision, 'fixture-thread')).toMatchObject({ ok: true }));
    expect(await channel.confirmEffects('fixture-thread')).toBe(true);
    // record each exact frame as dispatch-unknown while never retrying an actual native submission
    const grant = async (method: 'turn/start' | 'thread/name/set', params: unknown) => {
      const pending = channel.reserveRequest(method, params);
      // refuse to proceed without the actual reserved frame and unique native id
      if (pending === undefined) throw new Error('fixture frame reservation unavailable');
      await vi.waitFor(async () => {
        const head = await readHead(f);
        expect(f.rac.recordDispatchUnknown(head.revision, { method, id: pending.id, lineSha256: digest(pending.line) })).toMatchObject({ ok: true });
      });
      channel.writeReserved(pending.line);
      return pending;
    };
    const first = await grant('turn/start', { threadId: 'fixture-thread', input: [{ type: 'text', text: 'first approved turn' }] });
    expect(await first.response.catch(() => { throw new Error('fixture first exact native write refused'); })).toEqual({ turn: { id: 'fixture-turn' } });
    await vi.waitFor(async () => expect((await readHead(f)).grants).toHaveLength(0));
    const second = await grant('thread/name/set', { threadId: 'fixture-thread', name: 'second approved effect' });
    expect(await second.response).toEqual({});
    await vi.waitFor(async () => expect((await readHead(f)).grants).toHaveLength(0));
    // credential-source drift must allow only the whitelisted cached readback
    await writeFile(f.credentialPath, 'synthetic replacement auth generation');
    expect(await channel.request(codexConductorCachedReadback, { threadId: 'fixture-thread' })).toEqual({ codexHome: '/role/home' });
    const latest = await readHead(f);
    const newerGeneration = readCodexConductorRuntimeCredentialGeneration({ ...receipt, directory: f.credentials });
    // only an independently observed current inode generation may renew the cached approval
    if (newerGeneration === undefined || newerGeneration === credentialGenerationSha256) throw new Error('fixture credential generation unchanged');
    const newerSnapshot = { ...nativeSnapshot, credentialGenerationSha256: newerGeneration };
    expect(publishCodexConductorRuntimeActivation({ ...receipt, readbackRefresh: latest, row: { ...proof,
      headRevision: latest.revision, nativeSnapshot: newerSnapshot, nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(newerSnapshot),
    } })).toBe(true);
    const renewed = await grant('thread/name/set', { threadId: 'fixture-thread', name: 'renewed exact effect' });
    expect(await renewed.response).toEqual({});
    await vi.waitFor(async () => expect((await readHead(f)).grants).toHaveLength(0));
    await writeFile(f.credentialPath, 'another unqualified fixture generation');
    const stale = await grant('thread/name/set', { threadId: 'fixture-thread', name: 'stale credential must never enqueue' });
    await expect(stale.response).rejects.toThrow();
    const physical = await readFile(join(f.workspace.path, 'physical-writes.log'), 'utf8');
    expect(physical).toContain('first approved turn');
    expect(physical).toContain('second approved effect');
    expect(physical).toContain(codexConductorCachedReadback);
    expect(physical).toContain('renewed exact effect');
    expect(physical).not.toContain('stale credential must never enqueue');
    // a disconnected control socket does not prevent exact signed retirement
    const retired = await vi.waitFor(async () => {
      const current = await readHead(f);
      const result = f.rac.retire(current.revision);
      expect(result).toMatchObject({ ok: true });
      // return only the owning terminal head, never a prior reader projection
      if (!result.ok) throw new Error('fixture terminal head unavailable');
      return result.head;
    });
    const terminal = f.host.read('terminal');
    f.host.child.send({ kind: 'retire' });
    expect(await terminal).toMatchObject({ terminal: undefined });
    expect(retired.holder).not.toBeNull();
    expect(publishCodexConductorRuntimeRetirement({ ...receipt, row: { rac: retired.rac, holder: retired.holder!,
      headRevision: retired.revision, nonce: 'c'.repeat(64) } })).toBe(true);
    const stopped = f.host.read('stopped');
    const exact = f.host.read('terminal');
    f.host.child.send({ kind: 'retire' });
    const retained = await exact;
    expect(retained.terminal).toMatchObject({ phase: 'retired', holderId: holder.holderId, generation: holder.generation, owner: holder.owner });
    await stopped;
  }, 30000);
});
