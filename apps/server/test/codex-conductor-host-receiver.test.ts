import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { openCodexConductorAdmissionRac } from '../src/transports/codex-conductor-admission-head.js';
import { bindCodexConductorHostBootstrapDescriptor, type CodexConductorBootstrapDescriptor } from '../src/transports/codex-conductor-host-bootstrap.js';
import { codexConductorCatalogFingerprint } from '../src/transports/codex-conductor-holder.js';
import { codexConductorRuntimeScope } from '../src/transports/codex-conductor-runtime-receipts.js';
import { copyCodexConductorFixtureNode } from './helpers/codex-conductor-private-node.js';

const source = new URL('../src/', import.meta.url);
const controllerKey = Buffer.alloc(32, 41);
const answerKey = Buffer.alloc(32, 76);
const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const disposable: Array<() => Promise<void> | void> = [];
const instanceId = 'sealed-receiver-fixture';
const canBoot = process.platform === 'linux' && existsSync('/usr/bin/tmux') && spawnSync('/usr/bin/cc', ['--version']).status === 0
  && spawnSync('/usr/bin/bwrap', ['--unshare-all', '--as-pid-1', '--share-net', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--', '/usr/bin/true'], { timeout: 5000 }).status === 0;

// hash only exact synthetic fixture bytes
const sha = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

// this executable has only harmless fixed stdio behavior and no provider client
const nativeProgram = String.raw`
#include <stdio.h>
#include <string.h>
int main(void) {
  /* retain a byte only if the physical native program actually executed */
  FILE *started = fopen("native-started", "w");
  if (!started) return 2;
  fputs("fixture", started);
  fclose(started);
  char line[32768];
  while (fgets(line, sizeof(line), stdin)) {
    /* respond only to the narrow reviewed fixture handshake */
    int start = strstr(line, "thread/start") != NULL;
    char *id = strstr(line, "\"id\":\"");
    if (!id) continue;
    id += 6;
    char *end = strchr(id, '"');
    if (!end) return 3;
    *end = 0;
    printf("{\"id\":\"%s\",\"result\":%s}\n", id,
      start ? "{\"thread\":{\"id\":\"receiver-thread\"}}" : "{\"codexHome\":\"/role/home\"}");
    fflush(stdout);
  }
  return 0;
}
`;

// independently project a real task identity rather than using claims from its socket
function processInfo(pid: number) {
  const path = `/proc/${pid}`;
  const line = readFileSync(path + '/stat', 'utf8');
  const fields = line.slice(line.lastIndexOf(')') + 2).split(' ');
  const startTime = fields[19]!;
  const exe = statSync(path + '/exe', { bigint: true });
  const root = statSync(path + '/root', { bigint: true });
  const namespaces = ['pid', 'net', 'mnt', 'user'] as const;
  return { birth: { pid, startTime, bootId }, parentPid: Number(fields[1]),
    launcher: { hostPid: pid, namespacePid: pid, startTime, bootId, executable: { device: String(exe.dev), inode: String(exe.ino) },
      // these fixture hosts and the test parent actually use the same host proc view
      namespaces: Object.fromEntries(namespaces.map(name => [name, readlinkSync(`${path}/ns/${name}`)])) },
    root: { device: String(root.dev), inode: String(root.ino) } };
}

// observe actual private directory coordinates from its already allocated path
async function directory(path: string) {
  const item = await lstat(path, { bigint: true });
  return { path, uid: Number(item.uid), device: String(item.dev), inode: String(item.ino) };
}

// reserve a completely independent synthetic allocation with no live account material
async function fixture(compile = true) {
  const root = await mkdtemp('/tmp/rcr-');
  disposable.push(async () => { await rm(root, { recursive: true, force: true }); });
  const allocation = join(root, 'e'.repeat(32));
  const work = join(root, 'w');
  await mkdir(allocation, { mode: 0o700 });
  await mkdir(work, { mode: 0o700 });
  const names = ['native', 'answers', 'admission', 'intents', 'compaction', 'home', 'temp', 'inputs', 'bootstrap', 'owner', 'sidecars'] as const;
  const entries = await Promise.all(names.map(async name => {
    const path = join(allocation, name);
    await mkdir(path, { mode: 0o700 });
    return [name, await directory(path)] as const;
  }));
  const dirs = Object.fromEntries(entries) as Record<typeof names[number], Awaited<ReturnType<typeof directory>>>;
  const program = join(root, 'native');
  // run only the synthetic C fixture on the available unprivileged namespace path
  if (compile) {
    const native = join(root, 'fixture.c');
    await writeFile(native, nativeProgram, { mode: 0o600 });
    const result = spawnSync('/usr/bin/cc', ['-Wall', '-Werror', '-o', program, native], { timeout: 5000, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  }
  // give unavailable-kernel tests a real harmless executable descriptor without ever launching it
  const executable = compile ? program : '/usr/bin/true';
  const helper = join(root, 'native-helper');
  await copyFile('/usr/bin/true', helper);
  // bind a real fixed file and bytes into the strict public descriptor
  const sourceFile = async (path: string, content?: string) => {
    // synthetic inputs are created only under this fixture allocation
    if (content !== undefined) await writeFile(path, content, { mode: 0o600 });
    const item = await lstat(path, { bigint: true });
    return { path, device: String(item.dev), inode: String(item.ino), sha256: sha(await readFile(path)) };
  };
  const descriptor: CodexConductorBootstrapDescriptor = {
    schema: 'rac-codex-conductor-host-bootstrap/v1',
    scope: { instanceId, ownerAgentId: 'receiver-owner', placeId: 'fixture:/receiver', projectId: 'receiver-project',
      holderId: 'receiver-holder', generation: 'receiver-generation' }, holderDirectory: dirs.native, permitDirectory: dirs.answers,
    containment: { program: await sourceFile(executable), helper: await sourceFile(helper),
      config: await sourceFile(join(dirs.inputs.path, 'config.toml'), 'default_permissions = "rac-conductor"\n'),
      requirements: await sourceFile(join(dirs.inputs.path, 'requirements.toml'), ''), egress: await sourceFile(join(dirs.inputs.path, 'egress.json'),
        '{"schema":"codex-application-egress/v1","origins":[]}'), cwd: await directory(work), homeSource: dirs.home, tempSource: dirs.temp,
      readOnlyPaths: [], hiddenPaths: [], network: 'host-managed-provider' },
    qualification: { evidenceSha256: '1'.repeat(64), policySha256: '2'.repeat(64), accountDigest: '3'.repeat(64), catalogSha256: codexConductorCatalogFingerprint([]),
      externalPolicySources: { packagedPolicySha256: '4'.repeat(64), cloud: { kind: 'verified-empty', sourceSha256: '5'.repeat(64) } } },
    selection: { kind: 'start', model: 'receiver-fixture', modelProvider: 'fixture', developerInstructions: 'Synthetic receiver native.' }, approvedCatalog: [],
  };
  return { root, work, dirs, binding: bindCodexConductorHostBootstrapDescriptor(descriptor), executed: join(work, 'native-started') };
}

// compile only the fixed actual transitive modules into a new fixture package without rewriting the closure
async function stage(root: string) {
  const found = new Set<string>();
  // ts transpilation erases type-only edges before recursive discovery of emitted relative imports
  const emit = async (name: string): Promise<void> => {
    // no external or user-selected workspace is permitted in fixture staging
    if (found.has(name)) return;
    if (name.startsWith('../') || !name.endsWith('.js')) throw new Error('invalid fixture module');
    found.add(name);
    const path = join(root, 'apps/server/dist', name);
    const { outputText } = ts.transpileModule(readFileSync(new URL(name.replace(/\.js$/u, '.ts'), source), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
    });
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, outputText);
    // parse just emitted static declarations rather than ingesting source embedded in template literals
    for (const node of ts.createSourceFile(name, outputText, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS).statements) {
      const edge = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : undefined;
      // each using module keeps its actual relative resolver and emitted bytes
      if (edge && ts.isStringLiteral(edge) && edge.text.startsWith('.')) await emit(normalize(join(dirname(name), edge.text)));
    }
  };
  await emit('transports/codex-conductor-host-launcher.js');
  await emit('transports/codex-conductor-host-bootstrap.js');
  await emit('transports/codex-conductor-channel.js');
  // host capture fingerprints the deployed generic holder without loading it in the sealed graph
  await emit('transports/holder.js');
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  await symlink(await realpath(new URL('../node_modules', import.meta.url)), join(root, 'apps/server/node_modules'));
}

// run the real persistent launcher and actual fixed sealed receiver in the fixture package
const launchDriver = String.raw`
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,readdirSync,readlinkSync,realpathSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {launchCodexConductorHost} from './apps/server/dist/transports/codex-conductor-host-launcher.js';
import {bindCodexConductorHostBootstrapDescriptor} from './apps/server/dist/transports/codex-conductor-host-bootstrap.js';
import {captureCodexConductorModuleClosure} from './apps/server/dist/transports/codex-conductor-module-closure.js';
import {codexConductorInstalledPackageDigest} from './apps/server/dist/transports/codex-conductor-host-sources.js';
import {openCodexConductorAdmissionRac} from './apps/server/dist/transports/codex-conductor-admission-head.js';
import {codexConductorRuntimeScope,publishCodexConductorRuntimeRetirement} from './apps/server/dist/transports/codex-conductor-runtime-receipts.js';
import {snapshotCodexConductorHostSelf} from './apps/server/dist/transports/codex-conductor-host-self.js';
import {connectCodexConductorChannel} from './apps/server/dist/transports/codex-conductor-channel.js';
import {attestCodexConductorControlPeer} from './apps/server/dist/transports/codex-conductor-control-socket.js';
const input=JSON.parse(readFileSync(process.argv[2],'utf8'));
const {dirs,descriptor,stage,work,wrongPackage}=input;
const controllerKey=Buffer.alloc(32,41), answerKey=Buffer.alloc(32,76);
const frozenKey=Buffer.from(controllerKey);
const self=snapshotCodexConductorHostSelf('/proc');
const rac={pid:self.hostPid,startTime:self.startTime,bootId:self.bootId};
const hash=value=>createHash('sha256').update(value).digest('hex');
const canonicalPath=realpathSync(process.execPath),nodeVersion=process.versions.node;
const nodeSha256=hash(readFileSync(canonicalPath)),exe=statSync(canonicalPath,{bigint:true});
const image={canonicalPath,nodeVersion,nodeSha256,device:String(exe.dev),inode:String(exe.ino),
  fingerprint:hash(JSON.stringify([canonicalPath,nodeSha256,nodeVersion]))};
// qualify exactly the fixture package selected by this actual launcher
const closureSha256=captureCodexConductorModuleClosure().manifestSha256;
const {program,helper}=descriptor.containment;
descriptor.qualification.externalPolicySources.packagedPolicySha256=codexConductorInstalledPackageDigest({
  closureSha256:wrongPackage?hash('other-module-closure'):closureSha256,nodeFingerprint:image.fingerprint,
  programSha256:program.sha256,helperSha256:helper.sha256});
const binding=bindCodexConductorHostBootstrapDescriptor(descriptor);
const scope=codexConductorRuntimeScope(binding,descriptor.scope.instanceId);
const head=openCodexConductorAdmissionRac({directory:dirs.admission,scope,rac,hostProc:'/proc',key:frozenKey,
  // this fixture has no independent external readback and never releases model effects
  current:actual=>actual.descriptorSha256===binding.descriptorSha256,selection:()=>undefined,dispatch:()=>undefined});
let originalSocket;
let bootedWhileOpen=false;
let channel;
let launched;
let retiredCompletely=false;

// wait only for one exact private fixture receipt and never replace it
const waitFor=async (read,what)=>{
  for(let stop=Date.now()+7500;Date.now()<stop;){
    const result=read();
    if(result!==undefined)return result;
    await delay(15);
  }
  throw Error(what);
};
// read only a named fixture publication
const read=path=>{
  try{return JSON.parse(readFileSync(path,'utf8'));}
  catch(error){if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error;return undefined;}
};
try{
  if(!head.initialize().ok)throw Error('fixture head failed to initialize');
  launched=await launchCodexConductorHost({directory:dirs.bootstrap,image,hostProc:'/proc',
    descriptor:Buffer.from(JSON.stringify(binding.descriptor)),controllerKey,answerKey,
    environment:{RAC_HOST_REPOSITORY:stage,RAC_HOST_NODE_BIN:canonicalPath,RAC_HOST_TMUX_DIR:join(input.root,'tmux')},
    // observe the actual original socket while the production sender is selecting the transfer
    current(){
      const owner=lstatSync(dirs.bootstrap.path,{bigint:true});
      if(String(owner.ino)!==dirs.bootstrap.inode||String(owner.dev)!==dirs.bootstrap.device)return false;
      const launched=read(join(dirs.bootstrap.path,'child.json'));
      if(launched){
        try{
          const link=readlinkSync('/proc/'+launched.child.pid+'/fd/'+launched.fd);
          if(/^socket:\[\d+\]$/.test(link)){
            if(originalSocket===undefined)originalSocket=link;
            if(link===originalSocket&&existsSync(join(work,'native-started')))bootedWhileOpen=true;
          }
        }catch(error){if(error.code!=='ENOENT')throw error;}
      }
      return !bootedWhileOpen;
    }
  });
  const published=read(join(dirs.bootstrap.path,'child.json'));
  const holderFile=join(dirs.native.path,'holder.json');
  // a wrong package can complete custody and still must not stage a native owner
  if(wrongPackage){
    const supervisor=await waitFor(()=>read(join(dirs.bootstrap.path,'terminal.json')),'package refusal not reaped');
    const selected=head.inspect();
    retiredCompletely=true;
    console.log(JSON.stringify({supervisor,publishedChild:published?.child,staged:existsSync(holderFile),
      booted:existsSync(join(work,'native-started')),head: selected.ok?{revision:selected.head.revision,holder:selected.head.holder}:null}));
  }else{
    if(!launched)throw Error('actual sealed launch handshake unavailable: '+JSON.stringify({files:readdirSync(dirs.bootstrap.path),terminal:read(join(dirs.bootstrap.path,'terminal.json'))}));
    const holder=await waitFor(()=>{
      const found=read(holderFile);
      if(found?.phase==='active')return found;
      if(read(join(dirs.bootstrap.path,'terminal.json')))throw Error('sealed receiver terminated before active holder: '+JSON.stringify({terminal:read(join(dirs.bootstrap.path,'terminal.json')),holderPhase:found?.phase,holderReason:found?.reason,files:readdirSync(dirs.native.path),booted:existsSync(join(work,'native-started'))}));
    },'active host owner unavailable');
    const fdNames=readdirSync('/proc/'+holder.owner.pid+'/fd');
    const bootstrapAbsent=typeof originalSocket==='string'&& !fdNames.some(fd=>{
      try{return readlinkSync('/proc/'+holder.owner.pid+'/fd/'+fd)===originalSocket;}
      catch(error){if(error.code!=='ENOENT')throw error;return false;}
    });
    channel=await connectCodexConductorChannel({path:join(dirs.native.path,'controller.sock'),holderId:holder.holderId,generation:holder.generation,
      key:frozenKey,after:0,metadataMs:4000,
      // prove the actual returned physical owner on the connected control socket
      attestPeer:peer=>attestCodexConductorControlPeer(peer.socket,holder.owner,peer.signal,launched.hostLaunch),
      observe:()=>undefined,revoke:()=>undefined});
    if(!await channel.activate(async cut=>{
      // wait for the host's harmless observer transaction to release the actual head lock
      const observed=await waitFor(()=>{
        const found=head.inspect();
        return found.ok?found.head:undefined;
      },'boot observer head unavailable');
      return observed.phase==='boot-selection'&&observed.controller==='observer'&&observed.lease?.epoch===cut.epoch
        &&observed.lease.cut===0&&cut.cut===0&&cut.questions.length===0&&observed.holder?.owner.pid===holder.owner.pid
        &&observed.holder.owner.startTime===holder.owner.startTime;
    }))throw Error('fixture boot controller refused');
    const init=await channel.request('initialize',{clientInfo:{name:'receiver',version:'1'},capabilities:{experimentalApi:true}});
    channel.initialized();
    const chosen=await channel.request('thread/start',{cwd:work,permissions:'rac-conductor',approvalPolicy:'never',contextRefreshSource:'rac.console',
      model:'receiver-fixture',modelProvider:'fixture',developerInstructions:'Synthetic receiver native.',dynamicTools:[]});
    channel.close();
    const detached=await waitFor(()=>{
      const got=head.inspect();
      return got.ok&&got.head.controller==='detached'?got.head:undefined;
    },'controller detach unavailable');
    const terminal=await waitFor(()=>{
      const got=head.retire(detached.revision);
      return got.ok?got.head:undefined;
    },'exact host terminal head unavailable');
    if(terminal.holder===null||!publishCodexConductorRuntimeRetirement({directory:dirs.owner,key:frozenKey,scope,
      row:{rac:terminal.rac,holder:terminal.holder,headRevision:terminal.revision,nonce:'9'.repeat(64)}}))throw Error('terminal receipt unavailable');
    const retired=await waitFor(()=>{
      const found=read(holderFile);
      return found?.phase==='retired'?found:undefined;
    },'physical holder terminal receipt unavailable');
    const supervisor=await waitFor(()=>read(join(dirs.bootstrap.path,'terminal.json')),'supervisor terminal receipt unavailable');
    retiredCompletely=true;
    console.log(JSON.stringify({init,chosen,retired,supervisor,bootedWhileOpen,bootstrapAbsent,
      keysErased:controllerKey.every(byte=>byte===0)&&answerKey.every(byte=>byte===0),
      owner:holder.owner,publishedChild:published.child,native:holder.active.birth}));
  }
}finally{
  channel?.close();
  // clean an admitted fixture by the exact signed terminal transition even after a test assertion fails
  if(launched&&!retiredCompletely){
    try{
      const terminal=await waitFor(()=>{
        const found=head.inspect();
        if(!found.ok||found.head.holder===null)return undefined;
        if(found.head.phase==='retiring')return found.head;
        const stopped=head.retire(found.head.revision);
        return stopped.ok?stopped.head:undefined;
      },'fixture cleanup head unavailable');
      publishCodexConductorRuntimeRetirement({directory:dirs.owner,key:frozenKey,scope,
        row:{rac:terminal.rac,holder:terminal.holder,headRevision:terminal.revision,nonce:'9'.repeat(64)}});
      await waitFor(()=>read(join(dirs.bootstrap.path,'terminal.json')),'fixture cleanup terminal unavailable');
    }catch{/* the enclosing fixture will fence only its independently verified child */}
  }
  head.close();
  frozenKey.fill(0);
}
`;

// kill only an exact synthetic child with independently current birth evidence
function stopFixtureHost(f: Awaited<ReturnType<typeof fixture>>): void {
  try {
    const published = JSON.parse(readFileSync(join(f.dirs.bootstrap.path, 'child.json'), 'utf8'));
    const current = processInfo(published.child.pid);
    const parent = processInfo(current.parentPid);
    const recorded = JSON.parse(readFileSync(join(f.dirs.bootstrap.path, 'launch.json'), 'utf8'));
    // refuse arbitrary pids or any reused child's birth
    if (JSON.stringify(current.birth) === JSON.stringify(published.child) && JSON.stringify(parent.birth) === JSON.stringify(recorded.supervisor)) {
      process.kill(current.birth.pid, 'SIGTERM');
    }
  } catch { /* fixture child is absent or its exact birth is no longer available */ }
}

// wait for an independently spawned bounded fixture process
async function command(program: string, args: string[], timeout = 10000): Promise<void> {
  const child = spawn(program, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let error = '';
  // retain only output from the fixture-specific subprocess
  child.stderr?.on('data', bytes => { error = (error + String(bytes)).slice(-4096); });
  // avoid leaving an unrelated helper when a fixture command times out
  const limit = setTimeout(() => child.kill('SIGTERM'), timeout);
  try { expect((await once(child, 'exit'))[0], error).toBe(0); } finally { clearTimeout(limit); }
}

// cleanup reverses fixture startup so the exact recorded scopes remain available
afterEach(async () => {
  // never remove private fixtures belonging to another test lane
  for (const undo of disposable.splice(0).reverse()) await undo();
});

// exercise both the admitted and mismatched package under the real sealed fixture host
async function sealedFixture(wrongPackage: boolean) {
  const f = await fixture();
  const app = join(f.root, 'pkg');
  await stage(app);
  const tmux = join(f.root, 'tmux');
  await mkdir(tmux, { mode: 0o700 });
  const driver = join(app, 'fixture.mjs');
  await writeFile(driver, launchDriver);
  const input = join(f.root, 'public.json');
  await writeFile(input, JSON.stringify({ dirs: f.dirs, descriptor: f.binding.descriptor, work: f.work, root: f.root, stage: app, wrongPackage }),
    { mode: 0o600 });
  const socket = join(tmux, 'default');
  await command('/usr/bin/tmux', ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'receiver-fixture', '/usr/bin/sleep 50']);
  disposable.push(async () => { await command('/usr/bin/tmux', ['-S', socket, 'kill-server']).catch(() => undefined); });
  disposable.push(() => stopFixtureHost(f));
  const executable = await copyCodexConductorFixtureNode(join(f.root, 'node'));
  const child = spawn(executable, [driver, input], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  // keep only bounded fixture diagnostics
  child.stdout?.on('data', bytes => { stdout = (stdout + String(bytes)).slice(-10000); });
  child.stderr?.on('data', bytes => { stderr = (stderr + String(bytes)).slice(-5000); });
  // this does not act on the persistent receiver; its exact cleanup waits on its private receipt
  const timeout = setTimeout(() => child.kill('SIGTERM'), 35000);
  try { expect((await once(child, 'exit'))[0], stderr).toBe(0); } finally { clearTimeout(timeout); }
  return { f, outcome: JSON.parse(stdout.trim().split('\n').at(-1)!) };
}

it.runIf(canBoot)('boots through the actual persistent launcher and closed graph and retires after control disconnect', async () => {
  const { f, outcome } = await sealedFixture(false);
  expect(outcome).toMatchObject({ init: { codexHome: '/role/home' }, chosen: { thread: { id: 'receiver-thread' } },
    retired: { phase: 'retired', holderId: f.binding.descriptor.scope.holderId }, supervisor: { code: 0 },
    bootedWhileOpen: false, bootstrapAbsent: true, keysErased: true });
  expect(outcome.owner).toEqual(outcome.publishedChild);
  expect(outcome.supervisor.child).toEqual(outcome.owner);
  expect(await readFile(f.executed, 'utf8')).toBe('fixture');
}, 45000);

it.runIf(canBoot)('reaps the sealed receiver without staging when the signed package differs from its loaded closure', async () => {
  const { f, outcome } = await sealedFixture(true);
  expect(outcome).toMatchObject({ supervisor: { code: 1 }, staged: false, booted: false, head: { revision: 1, holder: null } });
  expect(outcome.supervisor.child).toEqual(outcome.publishedChild);
  expect(existsSync(join(f.dirs.native.path, 'started.lock'))).toBe(false);
}, 45000);

// place the actual fixed receiver under one fixture supervisor for controlled publication failures
const directDriver = String.raw`
import {createServer} from 'node:net';
const {runCodexConductorHostBootstrapReceiver}=await import(process.argv[1]);
process.once('message',options=>{
  const server=createServer({allowHalfOpen:true},socket=>{
    // retain only the accepted bootstrap fd under the actual child process
    server.close();
    socket.on('error',()=>undefined);
    process.send({phase:'connected',fd:socket._handle.fd});
    process.once('message',async command=>{
      try{
        if(command!=='receive')throw Error();
        await runCodexConductorHostBootstrapReceiver({...options,socket});
        process.send({phase:'done',ok:true});
      }catch(error){process.send({phase:'done',ok:false,message:error.message});}
    });
  });
  server.listen(options.endpoint,()=>process.send({phase:'listening'}));
});
`;

// match only the exact bounded child step
function message(child: ChildProcess, phase: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    // every completion removes the only lifetimes installed for this test transition
    const clean = (): void => { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); };
    // an unexpected fixture phase is not a positive result
    const onMessage = (value: Record<string, unknown>): void => {
      if (value.phase === phase) { clean(); resolve(value); }
    };
    // an early child exit cannot masquerade as receiver refusal
    const onExit = (): void => { clean(); reject(new Error(`receiver fixture exited before ${phase}`)); };
    // bound every ordinary test wait
    const timer = setTimeout(() => { clean(); reject(new Error(`receiver fixture timed out: ${phase}`)); }, 8000);
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
}

type DirectMode = 'partial-child' | 'foreign-supervisor' | 'foreign-nonce' | 'changed-root' | 'dead-caller' | 'missing-instance' | 'missing-external-policy'
  | 'foreign-descriptor' | 'withheld-finish' | 'withheld-eof';

// independently publish actual observed parent and child process identities before invoking the direct receiver
async function direct(mode: DirectMode) {
  const f = await fixture(false);
  const endpoint = join(f.root, 'direct.sock');
  const parent = processInfo(process.pid);
  let caller = parent;
  // take a real prior process birth before using the now dead task as a negative selector
  if (mode === 'dead-caller') {
    const stale = spawn('/usr/bin/sleep', ['30'], { stdio: 'ignore' });
    const ended = once(stale, 'exit');
    await once(stale, 'spawn');
    caller = processInfo(stale.pid!);
    stale.kill('SIGTERM');
    await ended;
  }
  const expected = { nonce: randomUUID(), descriptorSha256: f.binding.descriptorSha256 };
  let descriptor = f.binding.descriptor;
  // legacy library data is parseable but does not authorize a production instance
  if (mode === 'missing-instance') {
    const { instanceId: _absent, ...scope } = descriptor.scope;
    descriptor = { ...descriptor, scope };
  }
  // external provider claims without approved provenance cannot release keys
  if (mode === 'missing-external-policy') {
    const { externalPolicySources: _absent, ...qualification } = descriptor.qualification;
    descriptor = { ...descriptor, qualification };
  }
  // a genuinely canonical descriptor for a different physical launch is not this selected descriptor
  if (mode === 'foreign-descriptor') descriptor = { ...descriptor, scope: { ...descriptor.scope, instanceId: 'different-fixture-instance' } };
  const candidate = bindCodexConductorHostBootstrapDescriptor(descriptor);
  // the foreign descriptor retains the original expected sha so it is refused before schema authority
  if (mode !== 'foreign-descriptor') expected.descriptorSha256 = candidate.descriptorSha256;
  const receiver = new URL('../src/transports/codex-conductor-host-receiver.ts', import.meta.url).href;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', directDriver, '--', receiver],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
  disposable.push(async () => {
    // this independently created test child has no authority over other fixture roots
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, 'exit');
    child.kill('SIGTERM');
    await done;
  });
  const listening = message(child, 'listening');
  child.send({ expected, caller: caller.birth, directory: f.dirs.bootstrap, endpoint });
  await listening;
  const connected = message(child, 'connected');
  const socket = connect({ path: endpoint, allowHalfOpen: true });
  disposable.push(() => { socket.destroy(); });
  let received = '';
  // bound all capture to the fixed short public markers from a single selected fixture
  socket.on('data', bytes => {
    received += String(bytes);
    // refuse late or unbounded input instead of retaining it in the harness
    if (received.length > 4096) socket.destroy();
  });
  // a peer refusal may reset a socket before the test can finish sending public bytes
  socket.on('error', () => undefined);
  const peer = await connected;
  const actual = processInfo(child.pid!);
  expect(actual.parentPid).toBe(parent.birth.pid);
  const nonce = mode === 'foreign-nonce' ? randomUUID() : expected.nonce;
  const supervisor = mode === 'foreign-supervisor' ? actual.birth : parent.birth;
  await writeFile(join(f.dirs.bootstrap.path, 'launch.json'), JSON.stringify({ supervisor, nonce,
    descriptorSha256: expected.descriptorSha256 }), { mode: 0o600, flag: 'wx' });
  const childRecord = { nonce: expected.nonce, child: actual.birth, fd: peer.fd, hostLaunch: actual.launcher, caller: caller.launcher,
    hostRoot: mode === 'changed-root' ? { ...actual.root, inode: (BigInt(actual.root.inode) + 1n).toString() } : actual.root };
  // publish only an exact actual child or an intentionally malformed negative fixture
  await writeFile(join(f.dirs.bootstrap.path, 'child.json'), mode === 'partial-child' ? '{"child":' : JSON.stringify(childRecord),
    { mode: 0o600, flag: 'wx' });

  const scope = codexConductorRuntimeScope(f.binding, instanceId);
  const rac = openCodexConductorAdmissionRac({ directory: f.dirs.admission, key: controllerKey, scope, rac: parent.birth, hostProc: '/proc',
    // the synthetic fixture proves only its own actual declared scope
    current: actualScope => actualScope.descriptorSha256 === f.binding.descriptorSha256, selection: () => undefined, dispatch: () => undefined });
  disposable.push(() => { rac.close(); });
  expect(rac.initialize().ok).toBe(true);
  const result = message(child, 'done');
  child.send('receive');

  // send only one exact configured public descriptor after actual receiver readiness
  const marker = (phase: string): string => `RAC-CODEX-CONDUCTOR-BOOTSTRAP/1 ${phase} ${expected.nonce} ${expected.descriptorSha256}\n`;
  const sentDescriptor = async (): Promise<void> => {
    await vi.waitFor(() => expect(received).toContain(marker('READY')));
    const bytes = Buffer.from(JSON.stringify(candidate.descriptor));
    const frame = Buffer.alloc(4 + bytes.length);
    frame.writeUInt32BE(bytes.length);
    bytes.copy(frame, 4);
    socket.write(frame);
  };
  // observe only the existence or absence of the owned fixture native allocation
  const noNative = (): void => {
    expect(existsSync(f.executed)).toBe(false);
    expect(existsSync(join(f.dirs.native.path, 'holder.json'))).toBe(false);
    expect(existsSync(join(f.dirs.native.path, 'started.lock'))).toBe(false);
    expect(existsSync(join(f.dirs.native.path, 'controller.sock'))).toBe(false);
    expect(rac.inspect()).toMatchObject({ ok: true, head: { revision: 1, holder: null, controller: 'detached' } });
  };
  return { received: () => received, result, socket, sentDescriptor, marker, noNative, actual, peer };
}

it.each(['partial-child', 'foreign-supervisor', 'foreign-nonce', 'changed-root', 'dead-caller'] as const)(
  'refuses a %s before any native startup or descriptor consent', async mode => {
    const harness = await direct(mode);
    expect(await harness.result).toMatchObject({ ok: false, message: 'Conductor sealed host receiver unavailable' });
    expect(harness.received()).toBe('');
    harness.noNative();
  }, 12000,
);

it.each(['missing-instance', 'missing-external-policy', 'foreign-descriptor'] as const)(
  'refuses %s after public byte delivery but before key consent', async mode => {
    const harness = await direct(mode);
    await harness.sentDescriptor();
    expect(await harness.result).toMatchObject({ ok: false, message: 'Conductor sealed host receiver unavailable' });
    expect(harness.received()).not.toContain(harness.marker('DESCRIPTOR-RECEIVED'));
    expect(harness.received()).not.toContain(harness.marker('KEYS-RECEIVED'));
    harness.noNative();
  }, 12000,
);

it.each(['withheld-finish', 'withheld-eof'] as const)('does not stage native while an actual key-bearing fd has a %s', async mode => {
  const harness = await direct(mode);
  await harness.sentDescriptor();
  await vi.waitFor(() => expect(harness.received()).toContain(harness.marker('DESCRIPTOR-RECEIVED')));
  const raw = Buffer.concat([controllerKey, answerKey]);
  await new Promise<void>((resolve, reject) => {
    harness.socket.write(raw, error => {
      raw.fill(0);
      // no private fixture buffer is reused after its owned write callback
      if (error) reject(error);
      else resolve();
    });
  });
  await vi.waitFor(() => expect(harness.received()).toContain(harness.marker('KEYS-RECEIVED')));
  // finish is not itself eof or proof that the local accepted socket closed
  if (mode === 'withheld-eof') {
    harness.socket.write(harness.marker('FINISH'));
    await delay(50);
  }
  expect(readlinkSync(`/proc/${harness.actual.birth.pid}/fd/${harness.peer.fd}`)).toMatch(/^socket:\[\d+\]$/u);
  harness.noNative();
  // plain eof without finish or trailing bytes after finish cannot authorize either key
  if (mode === 'withheld-eof') harness.socket.end('trailing');
  else harness.socket.end();
  expect(await harness.result).toMatchObject({ ok: false, message: 'Conductor sealed host receiver unavailable' });
  harness.noNative();
}, 12000);
