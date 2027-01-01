import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, truncate, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Place } from '../src/places/places.js';
import { CodexConductorIntentIndex } from '../src/integrations/mcp/codex-conductor-intents.js';
import { writePrivate } from '../src/settings/files.js';
import { buildCodexConductorRetirementRuntime, codexConductorInstallationKey, readCodexConductorApplicationInstallation } from '../src/transports/codex-conductor-application-runtime.js';
import { openCodexConductorAdmissionRac } from '../src/transports/codex-conductor-admission-head.js';
import { connectCodexConductorChannel } from '../src/transports/codex-conductor-channel.js';
import { bindCodexConductorHostBootstrapDescriptor } from '../src/transports/codex-conductor-host-bootstrap.js';
import * as hostSelf from '../src/transports/codex-conductor-host-self.js';
import { codexConductorCatalogFingerprint } from '../src/transports/codex-conductor-holder.js';
import { codexConductorPrivatePoolLimits, codexConductorPrivatePoolPartitions, openCodexConductorPrivatePool,
  type CodexConductorPrivateDirectory } from '../src/transports/codex-conductor-private-pool.js';
import { codexConductorColdRolloutMaximum, stageCodexConductorColdHandoff } from '../src/transports/codex-conductor-cold-handoff.js';
import { codexConductorHolderRef, codexConductorHolderRefSchema, codexConductorStartupSchema,
  type CodexConductorHolderRef, type CodexConductorRetirement } from '../src/transports/codex-conductor-provider-contract.js';
import { codexConductorColdContinuity, codexConductorRoleInstructions, openCodexConductorParentProvider, reserveCodexConductorParentRole, selectCodexConductorRetiredTip,
  type CodexConductorParentServices } from '../src/transports/codex-conductor-role-provider.js';
import { conductorPrompt } from '../src/adapters/conductor-role.js';
import { codexConductorLaunchPolicyDigest, compileCodexConductorLaunch } from '../src/adapters/codex-conductor-launch.js';
import { compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { codexConductorRuntimeNativeSnapshotDigest, codexConductorRuntimeScope, codexConductorRuntimeSelection,
  publishCodexConductorRuntimeActivation, publishCodexConductorRuntimeIdle, readCodexConductorRuntimeActivation,
  selectCodexConductorRuntimeRetirement } from '../src/transports/codex-conductor-runtime-receipts.js';
import { StructuredAgents, type StructuredRecord } from '../src/transports/structured-agents.js';

const origin = 'https://conductor-retirement.test';
const instanceId = 'rac-' + createHash('sha256').update(origin).digest('hex').slice(0, 32);
const agentId = 'parent-fixture-owner';

// model the console's durable preterminal checkpoint with this fixture's exact holder key
function idleMarker(holder: CodexConductorHolderRef, key: Buffer, idle: NonNullable<CodexConductorRetirement['idle']>): CodexConductorRetirement {
  const nonce = createHmac('sha256', key).update('rac-conductor/provider/terminal-idle/v1\0')
    .update(JSON.stringify([holder.allocation.id, holder.holderId, holder.host, holder.native, holder.descriptorSha256,
      idle.headRevision, idle.frontier])).digest('hex');
  return { schema: 'rac-codex-conductor-retirement/v1', agentId: holder.agentId, placeId: holder.placeId,
    attemptId: holder.attemptId, holderId: holder.holderId, generation: holder.generation, descriptorSha256: holder.descriptorSha256,
    receiptSha256: createHash('sha256').update(nonce).digest('hex'), idle };
}

// model a qualified explicit request using only the contained fixture holder key
function heldMarker(holder: CodexConductorHolderRef, key: Buffer, heldRevision: number): CodexConductorRetirement {
  const nonce = createHmac('sha256', key).update('rac-conductor/provider/terminal-held/v1\0')
    .update(JSON.stringify([holder.allocation.id, holder.holderId, holder.host, holder.native, holder.descriptorSha256, heldRevision])).digest('hex');
  return { schema: 'rac-codex-conductor-retirement/v1', agentId: holder.agentId, placeId: holder.placeId,
    attemptId: holder.attemptId, holderId: holder.holderId, generation: holder.generation, descriptorSha256: holder.descriptorSha256,
    receiptSha256: createHash('sha256').update(nonce).digest('hex'), heldRevision };
}
const attemptId = randomUUID();
const secret = Buffer.alloc(32, 73).toString('base64url');
const sha = '6'.repeat(64);
const fixtureCleanup: Array<() => unknown | Promise<unknown>> = [];
const { snapshotCodexConductorHostSelf } = hostSelf;

// preserve the shared role contract with native console and question tool names
it('provides the shared Conductor role rather than generic tool-use instructions', () => {
  expect(codexConductorRoleInstructions).toBe(conductorPrompt({ codeMode: false })
    .replaceAll('mcp__rac__', 'rac.').replaceAll('ask_user', 'message_user.request_user_input'));
  expect(codexConductorRoleInstructions).toContain('You are the Conductor');
  expect(codexConductorRoleInstructions).toContain('never answer another Agent');
  expect(codexConductorRoleInstructions).toContain('rac.');
  expect(codexConductorRoleInstructions).toContain('message_user.request_user_input');
  expect(codexConductorRoleInstructions).not.toContain('ask_user');
});

// vary certified terminal identities independently from catalogue ordering or timestamps
function terminalIdentity() {
  return { allocationId: randomUUID(), holderId: randomUUID(), generation: randomUUID(), epoch: 1,
    descriptorSha256: sha, activationSha256: sha, retirementSha256: sha };
}

// repeated retirement replaces the read-only tip only through exact terminal links
it('selects one complete repeated cold lineage regardless of inventory order', () => {
  const ancestor = { prior: terminalIdentity(), predecessor: null };
  const resumed = { prior: terminalIdentity(), predecessor: ancestor.prior };
  const repeated = { prior: terminalIdentity(), predecessor: resumed.prior };
  expect(selectCodexConductorRetiredTip([repeated, ancestor, resumed])).toBe(repeated);
  expect(selectCodexConductorRetiredTip([ancestor, resumed])).toBe(resumed);
  expect(selectCodexConductorRetiredTip([ancestor])).toBe(ancestor);
  expect(selectCodexConductorRetiredTip([repeated, ancestor])).toBeUndefined();
  expect(selectCodexConductorRetiredTip([ancestor, resumed, { ...repeated, predecessor: ancestor.prior }])).toBeUndefined();
  expect(selectCodexConductorRetiredTip([ancestor, { ...resumed,
    predecessor: { ...ancestor.prior, retirementSha256: '7'.repeat(64) } }])).toBeUndefined();
  expect(selectCodexConductorRetiredTip([ancestor, { ...resumed, predecessor: repeated.prior }, repeated])).toBeUndefined();
  expect(selectCodexConductorRetiredTip([ancestor, { ...resumed, predecessor: null }])).toBeUndefined();
  expect(selectCodexConductorRetiredTip([ancestor, ancestor])).toBeUndefined();
});

// clear only the exact fixtures and handles owned by this suite
afterEach(async () => {
  for (const dispose of fixtureCleanup.splice(0).reverse()) await dispose();
});

// construct real private fixture directories instead of accepting routing labels
async function directory(path: string): Promise<CodexConductorPrivateDirectory> {
  const entry = await lstat(path, { bigint: true });
  return { path, uid: Number(entry.uid), device: String(entry.dev), inode: String(entry.ino) };
}

// build a provisioned private pool and independently look it up through the concrete provider
async function fixture(qualification = false, reconnect = false, sandboxed = true) {
  const root = await mkdtemp('/tmp/cc-parent-');
  fixtureCleanup.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'pool'), { mode: 0o700 });
  await mkdir(join(root, 'work'), { mode: 0o700 });
  const productionPool = await directory(join(root, 'pool'));
  // exercise the occupied trial ledger with its own signed limits
  if (qualification) await mkdir(join(root, 'trial'), { mode: 0o700 });
  const privatePool = qualification ? await directory(join(root, 'trial')) : productionPool;
  const installationFile = join(root, 'installation.json');
  // only installation custody is present on the replacement console
  await writeFile(installationFile, JSON.stringify({ schema: 'rac-codex-conductor-installation/v1', privateRoot: root,
    rolePool: productionPool.path, ...(qualification ? { qualificationPool: privatePool.path } : {}), metadataPool: join(root, 'metadata'), credentialDirectory: root + '-no-credentials',
    operatorHome: '/fixture/operator', hostProc: '/proc', program: { path: join(root, 'program'), sha256: sha },
    helper: { path: join(root, 'helper'), sha256: sha }, featureInventory: { path: join(root, 'features'), sha256: sha },
    model: { model: 'fixture', effort: 'high' },
    node: { canonicalPath: '/fixture/node', device: '1', inode: '2', nodeVersion: '24.0.0', nodeSha256: sha },
    expected: { ephemeral: false, environments: [], runtimeWorkspaceRoots: [], instructionSources: [] }, toolMode: 'direct',
  }), { mode: 0o600 });
  const masterKey = codexConductorInstallationKey(origin, readCodexConductorApplicationInstallation(installationFile), secret);
  const environment = { RAC_CODEX_CONDUCTOR_INSTALLATION_FILE: installationFile, RAC_SESSION_SECRET: secret };
  const place: Place = { id: `project:${root}/work`, projectId: 'project', home: `${root}/work`, label: 'fixture', kind: 'directory' };
  const key = createHmac('sha256', masterKey).update('rac-conductor/provider/pool/v1\0').update(instanceId).digest();
  const pool = openCodexConductorPrivatePool({ directory: privatePool, key, limits: qualification
    ? codexConductorPrivatePoolPartitions.trial : codexConductorPrivatePoolPartitions.production,
    current: () => true, freshDirectory: () => true,
    socket: () => true, verifyRetired: () => false });
  fixtureCleanup.push(() => pool.close());
  const provider = openCodexConductorParentProvider({ instanceId, hostProc: '/proc', privatePool, masterKey,
    ...(qualification ? { retireTrialAgainst: productionPool } : {}),
    // only the read-only configured-owner lookup participates in this fixture
    ...(reconnect ? { services: { production: { placeId: place.id, sandboxed: () => sandboxed },
      authority: () => ({ enabled: true, principal: { authentication: 'conductor', subjectId: agentId },
        authorityGeneration: 'fixture-configured-role', scope: { placeIds: [place.id], projectIds: [place.projectId] } }),
    } as CodexConductorParentServices } : {}),
    place: placeId => placeId === place.id ? place : undefined });
  fixtureCleanup.push(() => provider.close());
  const intent = { schema: codexConductorStartupSchema, attemptId, selection: { kind: 'new' as const } };
  const scope = { agentId, placeId: place.id, cwd: place.home, current: () => true, intent };
  return { root, place, scope, pool, provider, privatePool, masterKey, environment };
}

// a truly separate retaining supervisor and owner with a real native stand-in, endpoint and Control proof
const hostFixture = String.raw`
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const {openCodexConductorAdmissionHost,openCodexConductorAdmissionRac}=await import(process.argv[2]);
const {CodexConductorHolderControl}=await import(process.argv[3]);
const {attestCodexConductorControlPeer,listenCodexConductorControl}=await import(process.argv[4]);
const {snapshotCodexConductorHostSelf}=await import(process.argv[5]);
const {selectCodexConductorRuntimeRetirement}=await import(process.argv[6]);
const {connectCodexConductorChannel}=await import(process.argv[7]);
const identity=e=>({device:String(e.dev),inode:String(e.ino)});
const send=value=>process.send?.(value);
const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
const birth=pid=>{const stat=readFileSync('/proc/'+pid+'/stat','utf8');return {pid,startTime:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],bootId:boot}};
const write=(path,value)=>writeFileSync(path,JSON.stringify(value),{mode:0o600});
// hold the product console's genuine prior birth and control socket in a separate process
if (process.argv[8]==='rac') {
  const caller=snapshotCodexConductorHostSelf('/proc');
  let writer, client;
  process.on('message',async value=>{
    if(value.action==='stop'){client?.close();writer?.close();process.exit(0);}
    if(value.action==='bind'){
      writer=openCodexConductorAdmissionRac({...value.head,current:()=>true,selection:()=>value.digest,dispatch:()=>undefined});
      send({initialized:writer.initialize().ok});
    }
    // establish a real authenticated observer channel from the old console
    if(value.action==='connect'){
      try{
        client=await connectCodexConductorChannel({path:value.endpoint,holderId:value.holderId,generation:value.generation,key:value.key,after:0,
          attestPeer:()=>({current:()=>true}),observe:()=>undefined,revoke:()=>undefined});
        send({attached:await client.activate(()=>true)});
      }catch(error){send({error:String(error)});}
    }
    // reserve a real boot grant without delivering any native frame
    if(value.action==='reserve-cold-refresh'){
      const head=writer.inspect('cold-refresh');
      const observed={threadId:value.threadId,sourceId:'rac.console',requestId:51,windowId:'fixture-window'};
      send({reserved:head.ok&&writer.recordBootRefreshDispatchUnknown(head.head.revision,{observed,
        prepared:{...observed,generation:'fixture-restore',checkpointSha256:null,decisionSha256:value.digest},
        reply:{requestId:51,generation:'fixture-restore',lineSha256:value.digest}}).ok});
    }
    if(value.action==='select'){
      const observed=writer.inspect();
      send({selected:observed.ok&&writer.releaseEffects(observed.head.revision,'exact-thread').ok});
    }
  });
  send(caller);
} else if (process.argv[8]!=='owner') {
  let child, selected;
  process.on('message', async value=>{
    // forward the fixture's exact terminal outcome to its owner
    if(value.action==='stop') { child?.send(value); if(!child) process.exit(0); return; }
    if(['watch-retirement','hold','native-exit'].includes(value.action)){child?.send(value);return;}
    if(child) return;
    const opts=value.options;
    write(join(opts.bootstrap,'launch.json'),{supervisor:birth(process.pid),descriptorSha256:opts.head.scope.descriptorSha256,nonce:opts.nonce});
    child=spawn(process.execPath,[...process.execArgv,...process.argv.slice(1,8),'owner'],{stdio:['ignore','ignore','inherit','ipc'],serialization:'advanced'});
    child.on('message',row=>{if(row.owner) selected=row.owner;send(row)});
    child.send(value);
    const [code]=await once(child,'exit');
    if(selected) write(join(opts.bootstrap,'terminal.json'),{child:selected,code,nonce:opts.nonce});
    process.exit(code??1);
  });
  process.on('disconnect',()=>child?.send({action:'stop'}));
} else {
  let stop, poll, hold, natural;
  process.on('disconnect',()=>void stop?.());
  process.on('message',async value=>{
    // allow the fixture to retain the native exit publication independently of a request
    if(value.action==='stop'){ await stop?.(value.reason); return; }
    if(value.action==='watch-retirement'){poll();return;}
    // withhold the asynchronous owner exit callback until terminal polling
    if(value.action==='native-exit'){await natural?.();send({nativeExited:true});return;}
    // close the real listener while keeping the original native tree for terminal polling
    if(value.action==='hold'){await hold();return;}
    try {
      const opts=value.options;
      const child=opts.held?undefined:spawn('/usr/bin/sleep',['45'],{stdio:'ignore'});
      if(child) await once(child,'spawn');
      // the held fixture measures a real monitor parent of the original native init
      const monitor=opts.held?spawn('/usr/bin/python3',['-c',
        'import subprocess,sys; c=subprocess.Popen(["/usr/bin/sleep","45"]); print(c.pid,flush=True); sys.stdin.readline(); c.terminate(); c.wait()'
          +(opts.heldRestart?'; print("reaped",flush=True); sys.stdin.readline()':'')],
        {stdio:['pipe','pipe','inherit']}):spawn('/usr/bin/sleep',['45'],{stdio:'ignore'});
      const monitorExit=once(monitor,'exit');
      await once(monitor,'spawn');
      const native=birth(child?.pid??Number(String((await once(monitor.stdout,'data'))[0]).trim()));
      const monitored=birth(monitor.pid);
      const owner=birth(process.pid);
      const record=join(opts.native.path,'holder.json');
      let stopped=false, interval, server, head;
      const scope=opts.head.scope;
      const proc='/proc/'+native.pid;
      // make the pristine fixture verify actual kernel mounts and namespaces before its first controller
      const active=opts.pristine||opts.prelease ? {birth:native,mountsSha256:createHash('sha256').update(readFileSync(proc+'/mountinfo')).digest('hex'),
          descriptorsSha256:opts.digest,root:identity(statSync(proc+'/root',{bigint:true})),parentPid:monitored.pid,namespacePid:1,
          children:[],namespaces:Object.fromEntries(['pid','net','user','mnt','ipc','uts'].map(name=>[name,readlinkSync(proc+'/ns/'+name)]))}
        : {birth:native,mountsSha256:opts.digest,parentPid:monitored.pid,namespacePid:1};
      const prepared={schema:'rac-codex-conductor-prepared/v1',monitor:monitored,init:active,
        invocationSha256:opts.digest,programSha256:opts.digest,helperSha256:opts.digest,configSha256:opts.digest,
        requirementsSha256:opts.digest,egressSha256:opts.digest,network:'host-managed-provider',
        ...(opts.pristine?{sandboxTransitionSha256:opts.digest}:{})};
      const base={schema:'rac-codex-conductor-holder/v1',holderId:scope.holderId,generation:scope.generation,owner,
        stateDirectory:{dev:opts.native.device,ino:opts.native.inode},selectionSha256:scope.selectionSha256,catalogSha256:scope.catalogSha256,prepared};
      // exercise parent recovery with distinct real reaped fixture births and a pristine signed head
      if(opts.unreleased){
        const hostLaunch=snapshotCodexConductorHostSelf('/proc');
        write(join(opts.bootstrap,'child.json'),{child:owner,fd:3,nonce:opts.nonce,hostRoot:identity(statSync('/proc/self/root',{bigint:true})),hostLaunch,caller:opts.caller});
        send({owner});
        await Promise.all([child,monitor].map(proc=>{const exited=once(proc,'exit');proc.kill('SIGTERM');return exited}));
        const retired={...base,phase:'retired',reason:'startup-refused',monitorExit:{code:null,signal:'SIGTERM'},nativeStderrObserved:false};
        write(record,{...retired,unreleasedMac:createHmac('sha256',opts.head.key).update('rac-conductor/holder-unreleased/v1\0')
          .update(JSON.stringify(retired)).digest('hex')});
        process.exit(1);
      }
      // publish the actual reason only after both fixture processes have ended
      natural=async()=>{monitor.stdin.end('stop\n');await monitorExit;};
      stop=async reason=>{
        if(stopped)return;
        stopped=true; clearInterval(interval);
        const exits=[child,opts.heldRestart?undefined:monitor].filter(Boolean).map(proc=>{
          const exit=once(proc,'exit');
          // ask the real monitor to reap its own child for this fixture
          if(opts.held)proc.stdin.end('stop\n');else proc.kill('SIGTERM');
          return exit;
        });
        // close the imported listener exactly as production does, leaving its inode
        await server?.close();
        await Promise.all(exits);
        // reap the native before the fixture simulates the isolated monitor kill
        if(opts.heldRestart&&monitor.exitCode===null&&monitor.signalCode===null){
          if(reason==='requested'){
            const reaped=once(monitor.stdout,'data');
            monitor.stdin.write('stop\n');
            await reaped;
            monitor.kill('SIGKILL');
          }else await natural();
        }
        const [code,signal]=await monitorExit;
        // a boot loss can leave the original active publication in place
        if(reason) write(record,{...base,phase:'retired',reason,monitorExit:opts.heldRestart?{code,signal}:{code:null,signal:'SIGTERM'},nativeStderrObserved:false});
        head?.close();
        process.exit(0);
      };
      const control=new CodexConductorHolderControl({holderId:scope.holderId,generation:scope.generation,
        key:opts.head.key,selection:opts.selection,toolCatalog:[],...(opts.pristine?
          {coldRestore:{generation:opts.selection.params.racSandboxTransition.restoreGeneration,checkpointSha256:null}}:{})});
      head=openCodexConductorAdmissionHost(opts.head,control.nativeSettlementSource(),{current:()=>true,reconciled:()=>true});
      let holder;
      server=await listenCodexConductorControl({directory:opts.native.path,control,
        attestPeer:(socket,signal)=>attestCodexConductorControlPeer(socket,opts.head.rac,signal),
        controllerAdmission:{observe:(peer,proof)=>head.observeController(holder,peer,proof),
          activate:(peer,proof)=>head.activateController(holder,peer,proof),
          confirmEffects:(peer,proof)=>head.confirmEffects(holder,peer,proof),
          detach:(peer,proof)=>head.detachController(holder,peer,proof)},
        admitObservation:lease=>head.controllerCurrent(holder,lease),admitActivation:()=>false,
        writeNative:line=>{
          const request=JSON.parse(line);
          // only the two native boot acknowledgements are synthesized in this fixture
          const result=request.method==='initialize'?{codexHome:'/role/home'}
            :request.method==='thread/start'?{thread:{id:opts.threadId??'exact-thread'}}:undefined;
          if(result!==undefined)queueMicrotask(()=>server.observeNative(JSON.stringify({id:request.id,result})));
        },revoke:()=>undefined,confirmQuestion:()=>false,
      });
      holder={...base,phase:'active',active:prepared.init,socket:server.endpoint};
      hold=async()=>{
        await server.close();
        write(record,{...base,phase:'held',reason:'native-frame-refused'});
        send({held:true});
      };
      write(record,holder);
      const hostLaunch=snapshotCodexConductorHostSelf('/proc');
      write(join(opts.bootstrap,'child.json'),{child:owner,fd:3,nonce:opts.nonce,hostRoot:identity(statSync('/proc/self/root',{bigint:true})),hostLaunch,caller:opts.caller});
      send({owner,native,endpoint:holder.socket});
      // the normal requested exit consumes the original signed fence
      poll=()=>{interval=setInterval(()=>{
        const observed=head.inspect();
        // only publish a requested retirement after the exact host view sees it
        if(observed.ok&&selectCodexConductorRuntimeRetirement({directory:opts.owner,scope,key:opts.head.key,head:observed.head}))void stop('requested');
      },40)};
    } catch(error){send({error:String(error)}); await stop?.();}
  });
}
`;

// distinguish subprocess evidence from a message missing the required witness
async function message<T>(proc: ChildProcess): Promise<T> {
  const [value] = await once(proc, 'message');
  if (value?.error !== undefined) throw new Error(value.error);
  return value as T;
}

// stop only the owned supervisor object via fixture IPC, including failure cleanup
function launchFixture(path: string, kind = 'supervisor') {
  const module = (name: string) => new URL(`../src/transports/codex-conductor-${name}.ts`, import.meta.url).href;
  const proc = spawn(process.execPath, ['--import', 'tsx', path, module('admission-head'), module('holder-control'),
    module('control-socket'), module('host-self'), module('runtime-receipts'), module('channel'), kind], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced' });
  const exited = once(proc, 'exit');
  fixtureCleanup.push(async () => {
    if (proc.exitCode === null && proc.signalCode === null && proc.connected) proc.send({ action: 'stop' });
    await exited;
  });
  return { proc, exited };
}

// a clean ledger can adjudicate no effect but cannot be promoted to an installed runtime qualification
it('holds unbound or orphaned attempts and never stages a role before production qualification', async () => {
  const f = await fixture();
  expect(await f.provider.recover(f.scope)).toEqual({ state: 'unknown' });
  expect(f.pool.initialize().ok).toBe(true);
  expect(await f.provider.recover(f.scope)).toEqual({ state: 'no-effect', attemptId });
  expect(await f.provider.recover({ ...f.scope, current: () => false })).toEqual({ state: 'unknown' });
  expect(await f.provider.recover({ ...f.scope, cwd: f.root })).toEqual({ state: 'unknown' });
  const bindIntent = vi.fn(async () => true);
  const stageHolder = vi.fn(async () => true);
  expect(await f.provider.readyForCutover()).toBe(false);
  expect(await f.provider.start({ place: f.place, scope: f.scope, nonce: 'fixture', model: { model: 'fixture' }, bindIntent, stageHolder }, vi.fn())).toBeUndefined();
  expect(bindIntent).not.toHaveBeenCalled();
  expect(stageHolder).not.toHaveBeenCalled();
  expect(f.pool.allocations()).toEqual({ ok: true, value: [] });
  const unknown = f.pool.reserveUnbound({ ownerAgentId: agentId, generation: 'older-orphan', retainedBytes: 100, peakBytes: 100 });
  expect(unknown.ok).toBe(true);
  expect(await f.provider.recover(f.scope)).toEqual({ state: 'unknown' });
  expect(await f.provider.recover({ ...f.scope, intent: { ...f.scope.intent, attemptId: 'older-orphan' } })).toEqual({ state: 'unknown' });
  expect(await f.provider.readyForCutover()).toBe(false);
});

// recover only the exact persisted creation attempt of a positively reaped rac writer
it('abandons the signed unbound creator only after its exact process exits without bootstrap', async () => {
  const f = await fixture(false, true);
  expect(f.pool.initialize().ok).toBe(true);
  const module = (name: string) => new URL(`../src/transports/codex-conductor-${name}.ts`, import.meta.url).href;
  const script = `
    const {openCodexConductorPrivatePool,codexConductorPrivatePoolPartitions}=await import(process.argv[1]);
    const {snapshotCodexConductorHostSelf}=await import(process.argv[2]);
    process.on('message',value=>{
      // stop only this independent fixture rac
      if(value==='stop'){process.exit(0);}
      const {hostPid:pid,startTime,bootId}=snapshotCodexConductorHostSelf('/proc');
      const pool=openCodexConductorPrivatePool({directory:value.directory,key:value.key,limits:codexConductorPrivatePoolPartitions.production,
        current:()=>true,freshDirectory:()=>false,verifyRetired:()=>false,unboundWriter:()=>({pid,startTime,bootId})});
      try{process.send(pool.reserveUnbound(value.request));}finally{pool.close();}
    });
  `;
  const creator = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, module('private-pool'), module('host-self')],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced' });
  const exited = once(creator, 'exit');
  fixtureCleanup.push(async () => {
    // only the owned fixture process receives its stop message
    if (creator.connected) creator.send('stop');
    await exited;
  });
  const key = createHmac('sha256', f.masterKey).update('rac-conductor/provider/pool/v1\0').update(instanceId).digest();
  const reply = message<ReturnType<typeof f.pool.reserveUnbound>>(creator);
  creator.send({ directory: f.privatePool, key, request: { ownerAgentId: agentId, generation: attemptId, retainedBytes: 1024, peakBytes: 4096 } });
  const reserved = await reply;
  // bind the observed real creator before testing live and dead recovery
  if (!reserved.ok) throw new Error('fixture creator did not reserve');
  expect(reserved.value.allocation.writer?.pid).toBe(creator.pid);
  expect(await f.provider.recover(f.scope)).toEqual({ state: 'unknown' });
  creator.send('stop');
  expect(await exited).toEqual([0, null]);
  const native = join(reserved.value.allocation.directory.path, 'native');
  await mkdir(native, { mode: 0o700 });
  const unexpected = join(native, 'holder.json');
  await writeFile(unexpected, 'unexpected fixture publication', { mode: 0o600 });
  expect(await f.provider.recover(f.scope)).toEqual({ state: 'unknown' });
  await unlink(unexpected);
  expect(await f.provider.recover({ ...f.scope, current: () => false })).toEqual({ state: 'unknown' });
  expect(await f.provider.recover(f.scope)).toEqual({ state: 'no-effect', attemptId });
  expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: reserved.value.allocation, unbound: true, retired: true }] });
  expect(await f.provider.recover(f.scope)).toEqual({ state: 'no-effect', attemptId });
}, 20_000);

// exercise the exact parent decision against the real trial partition and fully bound signed allocations
it('reserves a repeated cold role while accounting retained copies and unchanged installation limits', async () => {
  const root = await mkdtemp('/tmp/cc-trial-budget-');
  fixtureCleanup.push(() => rm(root, { recursive: true, force: true }));
  const trial = codexConductorPrivatePoolPartitions.trial;
  const combined = Object.values(codexConductorPrivatePoolPartitions).reduce((sum, partition) => ({
    retainedBytes: sum.retainedBytes + partition.retainedBytes, peakBytes: sum.peakBytes + partition.peakBytes,
  }), { retainedBytes: 0, peakBytes: 0 });
  expect(combined).toEqual(codexConductorPrivatePoolLimits);
  const key = Buffer.alloc(32, 97);
  const pool = openCodexConductorPrivatePool({ directory: await directory(root), key, limits: trial, current: () => true,
    freshDirectory: () => true,
    // only this fixture's exact bound and quiescent allocation may be retired
    verifyRetired: (allocation, observed) => observed === allocation.id });
  key.fill(0);
  fixtureCleanup.push(() => pool.close());
  expect(pool.initialize().ok).toBe(true);
  const mip = 1024 * 1024;
  // a first role and its two successors each keep an independently allocated maximum-size history
  for (let generation = 1; generation <= 3; generation += 1) {
    const slot = reserveCodexConductorParentRole(pool, agentId, 'trial-' + generation);
    expect(slot.ok).toBe(true);
    if (!slot.ok) throw new Error('trial reservation unavailable');
    const bound = pool.bindDescriptor(slot.value.binding, sha);
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error('trial descriptor unavailable');
    const rollout = join(bound.value.directory.path, 'fixture-rollout');
    await writeFile(rollout, '', { mode: 0o600, flag: 'wx' });
    // sparse fixture uses no avoidable disk blocks and the real ledger charges its logical length
    await truncate(rollout, codexConductorColdRolloutMaximum);
    const live = pool.inspect();
    expect(live).toMatchObject({ ok: true, value: { actualBytes: expect.any(Number), overCapacity: false } });
    if (!live.ok) throw new Error('trial inventory unavailable');
    expect(live.value.actualBytes).toBeGreaterThanOrEqual(generation * codexConductorColdRolloutMaximum);
    expect(live.value.retainedBytes).toBeGreaterThan((generation - 1) * codexConductorColdRolloutMaximum + 256 * mip);
    expect(live.value.peakBytes).toBeGreaterThan((generation - 1) * codexConductorColdRolloutMaximum + 384 * mip);
    expect(pool.retire(bound.value, bound.value.id)).toMatchObject({ ok: true, value: { allocations: generation, retired: generation, overCapacity: false } });
  }
  // another max-bound predecessor exhausts the real trial without publishing even an unbound slot
  expect(reserveCodexConductorParentRole(pool, agentId, 'trial-4')).toEqual({ ok: false, reason: 'capacity' });
  expect(pool.lookup({ ownerAgentId: agentId, generation: 'trial-4' })).toEqual({ ok: true, value: undefined });
});

// use a verified current boot snapshot independent of the prior signed holder
function providerAfterReboot(f: Awaited<ReturnType<typeof fixture>>) {
  const currentBoot = randomUUID();
  const kernel = vi.spyOn(hostSelf, 'snapshotCodexConductorHostSelf').mockImplementation(path => ({
    ...snapshotCodexConductorHostSelf(path), bootId: currentBoot
  }));
  fixtureCleanup.push(() => kernel.mockRestore());
  const provider = openCodexConductorParentProvider({ instanceId, hostProc: '/proc', privatePool: f.privatePool, masterKey: f.masterKey,
    place: placeId => placeId === f.place.id ? f.place : undefined });
  fixtureCleanup.push(() => provider.close());
  return provider;
}

// all cases use actual process births and an authenticated signed head
// verify both graceful and abrupt loss against the same retained holder and journal setup
it.each(['proved-retirement', 'lost-native-terminal', 'prior-console-exited', 'unreleased-startup', 'held-listener', 'held-restart',
  'held-restart-natural-exit', 'held-restart-rollout-lost', 'idle-reconcile', 'previous-boot',
  'idle-exit-before-signing', 'idle-exit-after-signing', 'idle-close-without-place', 'idle-exit-during-close', 'native-exited-previous-boot', 'unselected-mode-candidate',
  'pristine-mode-candidate', 'interrupted-cold-boot',
  'interrupted-cold-boot-prelease', 'interrupted-cold-boot-natural-exit', 'interrupted-cold-boot-exit-during-retirement',
  'interrupted-cold-boot-wrong-predecessor', 'interrupted-cold-boot-with-grant'] as const)('checks exact physical retirement with %s', async outcome => {
  const pristine = outcome === 'pristine-mode-candidate';
  const unselected = outcome === 'unselected-mode-candidate' || pristine;
  const priorBoot = outcome === 'previous-boot' || outcome === 'native-exited-previous-boot';
  const interruptedColdBoot = outcome.startsWith('interrupted-cold-boot');
  const closeWithoutPlace = outcome === 'idle-close-without-place';
  const idleReconnect = outcome === 'idle-reconcile' || closeWithoutPlace || outcome.startsWith('idle-exit-');
  const heldRecovery = outcome.startsWith('held-restart');
  const journaled = outcome === 'held-listener' || heldRecovery || idleReconnect || priorBoot || interruptedColdBoot;
  const f = await fixture(outcome === 'prior-console-exited', journaled || unselected, !unselected);
  expect(f.pool.initialize().ok).toBe(true);
  const pending = f.pool.reserveUnbound({ ownerAgentId: agentId, generation: attemptId, retainedBytes: 1024 * 1024, peakBytes: 2 * 1024 * 1024 });
  if (!pending.ok) throw new Error('fixture reserve refused');
  const allocation = pending.value.allocation;
  const paths: Record<string, CodexConductorPrivateDirectory> = {};
  for (const name of ['native', 'answers', 'admission', 'intents', 'compaction', 'home', 'temp', 'inputs', 'bootstrap', 'owner', 'sidecars']) {
    const path = join(allocation.directory.path, name);
    await mkdir(path, { mode: 0o700 });
    paths[name] = await directory(path);
  }
  const approvedCatalog = [{ type: 'function', name: 'report', description: 'fixture', inputSchema: { type: 'object' }, deferLoading: false }];
  const holderId = randomUUID();
  const threadId = unselected || interruptedColdBoot || heldRecovery ? randomUUID() : 'exact-thread';
  const restoreGeneration = randomUUID();
  const predecessor = { ...terminalIdentity(), allocationId: randomUUID().replaceAll('-', '') };
  const pin = { device: '1', inode: '1', size: 1, sha256: sha };
  const frozenModel = { model: 'fixture', effort: 'high' };
  // use an actual compiled disabled command-mode source for the sealed cold candidate
  const candidatePolicy = unselected ? compileCodexConductorLaunch({ cwd: f.place.home, model: frozenModel,
    toolMode: 'direct', providerOrigins: ['https://fixture.example:443'],
    featureInventory: ['shell_tool stable true', 'unified_exec stable true', 'view_image stable true', 'default_mode_request_user_input stable false'].join('\n'),
    policy: compileCodexConductorPolicy({ allowedDomains: [], deniedDomains: [], allowWrite: [], denyWrite: [], denyRead: [], env: [] }, {
      cwd: f.place.home, operatorHome: f.root, sandboxed: false, roleHome: '/role/home', tempDirectory: '/role/tmp',
      namespaceStorage: { roleHomeSource: paths.home!.path, tempDirectorySource: paths.temp!.path },
      privatePaths: [f.privatePool.path], protectedRoots: [], readOnlyPaths: [], commandEnvironment: {},
    }),
  }) : undefined;
  const source = (name: string) => ({ path: join(allocation.directory.path, 'inputs', name), device: '123', inode: '234', sha256: sha });
  const binding = bindCodexConductorHostBootstrapDescriptor({ schema: 'rac-codex-conductor-host-bootstrap/v1',
    scope: { instanceId, ownerAgentId: agentId, placeId: f.place.id, projectId: f.place.projectId, holderId, generation: attemptId },
    holderDirectory: paths.native, permitDirectory: paths.answers, containment: { program: source('program'), helper: source('helper'),
      config: source('config'), requirements: source('requirements'), egress: source('egress'), cwd: await directory(f.place.home),
      homeSource: paths.home, tempSource: paths.temp, readOnlyPaths: [], hiddenPaths: [], network: 'host-managed-provider',
      ...(pristine ? { sandboxTransition: source('sandbox-transition') } : {}) },
    qualification: { evidenceSha256: sha, policySha256: sha, accountDigest: sha, catalogSha256: codexConductorCatalogFingerprint(approvedCatalog),
      externalPolicySources: { packagedPolicySha256: sha, cloud: { kind: 'verified-empty', sourceSha256: sha } } },
    selection: unselected ? { kind: 'resume', threadId, handoff: { schema: 'rac-codex-conductor-cold-handoff/v1',
      threadId, restoreGeneration, predecessor, rollout: { ...pin, relativePath: 'fixture' }, journal: pin, checkpointSha256: null },
      ...(pristine ? { sandboxTransition: { previousPolicySha256: '7'.repeat(64), nextPolicySha256: sha, holderId, restoreGeneration } } : {}) }
      : { kind: 'start', model: 'fixture', modelProvider: 'fixture', developerInstructions: 'fixture only' }, approvedCatalog,
    ...(candidatePolicy?.source === undefined ? {} : { roleLaunch: { ...candidatePolicy.source, ...frozenModel,
      expected: { ephemeral: false, environments: [], runtimeWorkspaceRoots: [], instructionSources: [] } } }) });
  await writeFile(join(paths.owner!.path, 'descriptor.json'), JSON.stringify(binding.descriptor), { mode: 0o600 });
  const bound = f.pool.bindDescriptor(pending.value.binding, binding.descriptorSha256);
  if (!bound.ok) throw new Error('fixture bind refused');
  const key = createHmac('sha256', f.masterKey).update('rac-conductor/provider/controller/v1\0')
    .update(JSON.stringify([instanceId, agentId, attemptId, allocation.id])).digest();
  const modulePath = join(f.root, 'host.mjs');
  await writeFile(modulePath, hostFixture);
  const previous = outcome === 'prior-console-exited' || pristine ? launchFixture(modulePath, 'rac') : undefined;
  const caller = previous === undefined ? snapshotCodexConductorHostSelf('/proc')
    : await message<ReturnType<typeof snapshotCodexConductorHostSelf>>(previous.proc);
  const { hostPid, startTime, bootId } = caller;
  const head = { key, hostProc: '/proc', rac: { pid: hostPid, startTime, bootId }, directory: paths.admission!,
    scope: codexConductorRuntimeScope(binding, instanceId) };
  const writer = previous === undefined ? openCodexConductorAdmissionRac({ ...head, current: () => true, selection: () => sha, dispatch: () => undefined }) : undefined;
  // initialize the signed admission head in the actual original console process
  if (previous !== undefined) {
    previous.proc.send({ action: 'bind', head, digest: sha });
    expect(await message(previous.proc)).toEqual({ initialized: true });
  } else {
    fixtureCleanup.push(() => writer?.close());
    expect(writer?.initialize().ok).toBe(true);
  }
  const owned = launchFixture(modulePath);
  const selection = codexConductorRuntimeSelection(binding);
  const launched = message<{ owner: unknown; native: unknown; endpoint: { dev: string; ino: string } }>(owned.proc);
  const startupBinding = { holderId, generation: attemptId, allocationId: allocation.id, descriptorSha256: binding.descriptorSha256 };
  owned.proc.send({ action: 'start', options: { head, selection, bootstrap: paths.bootstrap!.path, owner: paths.owner,
    native: paths.native, digest: sha, nonce: randomUUID(), caller, pristine, unreleased: outcome === 'unreleased-startup', held: journaled || unselected,
    heldRestart: heldRecovery, threadId } });
  const native = await launched;
  // only compacted and signed terminal evidence can discharge this ownerless bound intent
  if (outcome === 'unreleased-startup') {
    expect(await owned.exited).toEqual([1, null]);
    const scope = { ...f.scope, intent: { ...f.scope.intent, binding: startupBinding } };
    const record = join(paths.native!.path, 'holder.json');
    const original = await readFile(record, 'utf8');
    expect(await f.provider.recover({ ...scope, intent: { ...scope.intent,
      binding: { ...startupBinding, holderId: 'foreign' } } })).toEqual({ state: 'unknown' });
    await writeFile(record, JSON.stringify({ ...JSON.parse(original), unreleasedMac: 'f'.repeat(64) }));
    expect(await f.provider.recover(scope)).toEqual({ state: 'unknown' });
    expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: false }] });
    await writeFile(record, original);
    expect(await f.provider.recover(scope)).toEqual({ state: 'no-effect', attemptId });
    expect(await f.provider.recover(scope)).toEqual({ state: 'no-effect', attemptId });
    expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: true }] });
    return;
  }
  const endpoint = { path: join(paths.native!.path, 'controller.sock'), device: native.endpoint.dev, inode: native.endpoint.ino };
  let client: Awaited<ReturnType<typeof connectCodexConductorChannel>> | undefined;
  const intents = new CodexConductorIntentIndex({ directory: paths.intents!, freshDirectory: () => true,
    verifyEpoch: () => true, verifyResolution: () => undefined });
  const epochBinding = { ownerAgentId: agentId, placeId: f.place.id, projectId: f.place.projectId, holderId,
    holderGeneration: attemptId, controllerEpoch: 1, threadId };
  let intentEpoch: Awaited<ReturnType<typeof intents.activate>>;
  // establish control from the kernel-authenticated original console only
  if (previous !== undefined && !pristine) {
    previous.proc.send({ action: 'connect', endpoint: endpoint.path, holderId, generation: attemptId, key });
    expect(await message(previous.proc)).toEqual({ attached: true });
  } else if (!pristine) {
    const attached = client = await connectCodexConductorChannel({ path: endpoint.path, holderId, generation: attemptId, key, after: 0,
      attestPeer: () => ({ current: () => true }), observe: () => undefined, revoke: () => undefined });
    fixtureCleanup.push(() => attached.close());
    expect(await attached.activate(() => true)).toBe(true);
    // the reconnect gate reads a real host-confirmed native selection and its signed journals
    if (journaled) {
      await attached.request('initialize', { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } });
      attached.initialized();
      expect(await attached.request('thread/start', selection.params)).toEqual({ thread: { id: threadId } });
    }
  }
  // settle selection on the same original control birth before removing it
  if (previous !== undefined && !pristine) {
    previous.proc.send({ action: 'select' });
    expect(await message(previous.proc)).toEqual({ selected: true });
  } else if (!unselected) {
    const observed = await vi.waitFor(() => {
      const result = writer?.inspect();
      // the native socket acknowledgement may still own the real head lock
      if (result?.ok !== true) throw new Error('fixture head did not admit actual control peer');
      return result;
    });
    // publish the same provisional activation that the real host consumes
    if (journaled) {
      const proposal = observed.head;
      if (proposal.holder === null || proposal.lease === null) throw new Error('fixture activation missing holder');
      expect(await intents.initialize()).toBe(true);
      intentEpoch = await intents.activate(epochBinding, proposal);
      expect(intentEpoch).toBeDefined();
      const compaction = JSON.stringify({ version: 1, revision: 0, scope: { ownerAgentId: agentId, placeId: f.place.id,
        threadId, accountDigest: sha, model: 'fixture', effort: 'high' }, active: null, retained: null, retired: null });
      await writeFile(join(paths.compaction!.path, 'compaction.json'), compaction, { mode: 0o600 });
      const nativeSnapshot = { schema: 'rac-codex-conductor-native-continuity/v1' as const, profile: 'rac-conductor' as const,
        threadId, accountDigest: sha, policySha256: sha, catalogSha256: head.scope.catalogSha256,
        configSha256: sha, requirementsSha256: sha, effectivePolicySha256: sha, packagedPolicySha256: sha, credentialGenerationSha256: sha,
        cloud: { kind: 'verified-empty' as const, accountDigest: sha, sourceSha256: sha } };
      const model = { model: 'fixture', effort: 'high' };
      const replacement = { catalogSha256: head.scope.catalogSha256, effectivePolicySha256: sha,
        policy: { evidenceSha256: sha, accountDigest: sha, externalPolicySources: { packagedPolicySha256: '7'.repeat(64),
          cloud: { kind: 'verified-empty' as const, sourceSha256: sha } } },
        sources: { program: source('program'), helper: source('helper'), credentialDirectory: paths.owner! } };
      const old = { model, binding, native: nativeSnapshot };
      // roll forward the independently pinned host package without changing cold authority
      expect(codexConductorColdContinuity(old, model, replacement)).toBe(true);
      expect(codexConductorColdContinuity(old, { ...model, effort: 'medium' }, replacement)).toBe(false);
      expect(codexConductorColdContinuity(old, model, { ...replacement, effectivePolicySha256: '8'.repeat(64) })).toBe(false);
      expect(codexConductorColdContinuity(old, model, { ...replacement, catalogSha256: '8'.repeat(64) })).toBe(false);
      expect(codexConductorColdContinuity(old, model, { ...replacement, policy: { ...replacement.policy, accountDigest: '8'.repeat(64) } })).toBe(false);
      expect(codexConductorColdContinuity(old, model, { ...replacement, policy: { ...replacement.policy, externalPolicySources: {
        ...replacement.policy.externalPolicySources, cloud: { kind: 'verified-empty', sourceSha256: '8'.repeat(64) },
      } } })).toBe(false);
      expect(codexConductorColdContinuity(old, model, { ...replacement, sources: { ...replacement.sources,
        program: { ...replacement.sources.program, sha256: '8'.repeat(64) } } })).toBe(false);
      expect(codexConductorColdContinuity(old, model, { ...replacement, sources: { ...replacement.sources,
        helper: { ...replacement.sources.helper, sha256: '8'.repeat(64) } } })).toBe(false);
      expect(codexConductorColdContinuity({ ...old, native: { ...nativeSnapshot, packagedPolicySha256: '8'.repeat(64) } }, model, replacement)).toBe(false);
      // an explicit exact predecessor may move between two independently compiled command modes
      await mkdir(join(f.root, 'operator'), { mode: 0o700 });
      const compile = (sandboxed: boolean, provider = 'https://fixture.example:443') => compileCodexConductorLaunch({ cwd: f.place.home,
        model, providerOrigins: [provider], toolMode: 'direct',
        featureInventory: ['shell_tool stable true', 'unified_exec stable true', 'view_image stable true', 'default_mode_request_user_input stable false'].join('\n'),
        policy: compileCodexConductorPolicy({ allowedDomains: [], deniedDomains: [], allowWrite: [], denyWrite: [], denyRead: [], env: [] }, {
          cwd: f.place.home, operatorHome: join(f.root, 'operator'), sandboxed, roleHome: '/role/home', tempDirectory: '/role/tmp',
          namespaceStorage: { roleHomeSource: paths.home!.path, tempDirectorySource: paths.temp!.path },
          privatePaths: [f.privatePool.path], protectedRoots: [], readOnlyPaths: [], commandEnvironment: {},
        }),
      });
      const previousModeLaunch = compile(true);
      const productionLaunch = compile(false);
      const previousModeDigest = codexConductorLaunchPolicyDigest(previousModeLaunch);
      const modeOld = { ...old, native: { ...nativeSnapshot, policySha256: previousModeDigest }, binding: { ...binding,
        descriptor: { ...binding.descriptor, roleLaunch: { ...previousModeLaunch.source!, model: model.model, effort: model.effort,
          expected: { ephemeral: false, environments: [], runtimeWorkspaceRoots: [], instructionSources: [] } } } } };
      const modeTarget = { ...replacement, previousModeLaunch, productionLaunch, sandboxTransition: true as const,
        effectivePolicySha256: codexConductorLaunchPolicyDigest(productionLaunch) };
      const transition = { from: true, to: false, conversation: threadId, source: { holderId, generation: attemptId,
        allocationId: allocation.id, descriptorSha256: binding.descriptorSha256 } };
      expect(codexConductorColdContinuity(modeOld, model, modeTarget, transition)).toBe(true);
      expect(codexConductorColdContinuity(modeOld, model, { ...modeTarget, sandboxTransition: undefined }, transition)).toBe(false);
      const upgraded = { ...modeTarget, sources: { ...modeTarget.sources,
        program: { ...modeTarget.sources.program, sha256: '9'.repeat(64) } } };
      expect(codexConductorColdContinuity(modeOld, model, upgraded, transition)).toBe(true);
      expect(codexConductorColdContinuity(modeOld, model, upgraded)).toBe(false);
      expect(codexConductorColdContinuity(modeOld, model, { ...upgraded, sandboxTransition: undefined }, transition)).toBe(false);
      expect(codexConductorColdContinuity(modeOld, model, modeTarget)).toBe(false);
      expect(codexConductorColdContinuity(modeOld, model, modeTarget, { ...transition, source: { ...transition.source, generation: 'other' } })).toBe(false);
      expect(codexConductorColdContinuity(modeOld, model, { ...modeTarget, previousModeLaunch: compile(true, 'https://changed.example:443') }, transition)).toBe(false);
      expect(publishCodexConductorRuntimeActivation({ directory: paths.owner!, scope: head.scope, key, proposal, row: {
        rac: proposal.rac, holder: proposal.holder, lease: proposal.lease, headRevision: proposal.revision,
        nativeSnapshot, nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(nativeSnapshot), originSelectionReceiptSha256: null,
        selectionReceiptSha256: sha, intentRevision: 1, intentEpochDigest: createHash('sha256').update(JSON.stringify(epochBinding)).digest('base64url'),
        answerCutDigest: sha, compactionBaselineDigest: createHash('sha256').update(compaction).digest('hex'), policyExternal: 'verified',
      } })).toBe(true);
    }
    await vi.waitFor(() => expect(writer?.releaseEffects(observed.head.revision, threadId).ok).toBe(true));
    // the hold is introduced only after actual host acknowledgement of the journaled selection
    if (journaled) expect(await client?.confirmEffects(threadId)).toBe(true);
  }
  const holder = codexConductorHolderRef({ schema: codexConductorHolderRefSchema, agentId, placeId: f.place.id, attemptId,
    holderId, generation: attemptId, allocation: { id: allocation.id, ...allocation.directory }, endpoint,
    host: native.owner, native: native.native, descriptorSha256: binding.descriptorSha256, evidenceSha256: sha,
    selectionSha256: head.scope.selectionSha256, read: 0 });
  if (holder === undefined) throw new Error('fixture holder selector refused');
  // the signed candidate can be commanded to stop without adopting any of its private history
  if (unselected) {
    const transition = { from: true, to: false, conversation: threadId, source: { allocationId: predecessor.allocationId,
      holderId: predecessor.holderId, generation: predecessor.generation, descriptorSha256: predecessor.descriptorSha256 } };
    const scope = { ...f.scope, holder, sandboxed: false, sandboxTransition: transition, conversation: threadId,
      intent: { ...f.scope.intent, binding: startupBinding, selection: { kind: 'resume' as const, threadId } } };
    if (pristine) {
      // no endpoint is contacted and no lease is granted while the original caller is live
      expect(await f.provider.prepareRetirement(holder, scope)).toBeUndefined();
      expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: false }] });
      previous!.proc.send({ action: 'stop' });
      expect(await previous!.exited).toEqual([0, null]);
      expect(await f.provider.prepareRetirement(holder, { ...scope, current: () => false })).toBeUndefined();
      expect(await f.provider.prepareRetirement(holder, { ...scope, holder: { ...holder, endpoint: { ...endpoint, inode: '999' } } })).toBeUndefined();
    } else {
      expect(writer?.inspect()).toMatchObject({ ok: true, head: { phase: 'boot-selection', lease: { epoch: 1, cut: 0 },
        selected: null, activeAnchor: null, bootProposal: null, grants: [], sidecarGrants: [] } });
      expect(await f.provider.prepareRetirement(holder, scope)).toBeUndefined();
      owned.proc.send({ action: 'hold' });
      expect(await message(owned.proc)).toEqual({ held: true });
    }
    expect(await f.provider.recover(scope)).toEqual({ state: 'unknown' });
    expect(await f.provider.locateConversation(scope, threadId)).toBe(false);
    expect(await f.provider.prepareRetirement(holder, { ...scope, sandboxTransition: undefined })).toBeUndefined();
    expect(await f.provider.prepareRetirement(holder, { ...scope, sandboxTransition: { ...transition,
      source: { ...transition.source, descriptorSha256: 'a'.repeat(64) } } })).toBeUndefined();
    // without an independently retired predecessor an automatic restart must still refuse
    expect(await f.provider.prepareReconnectRestart?.(holder, scope)).toBe(false);
    const retirement = await f.provider.prepareRetirement(holder, scope);
    if (retirement === undefined) throw new Error('fixture unselected terminal proof unavailable');
    expect(await f.provider.retire(holder, { ...retirement, receiptSha256: '8'.repeat(64) }, scope)).toBe(false);
    const retiring = f.provider.retire(holder, retirement, scope);
    owned.proc.send({ action: 'watch-retirement' });
    expect(await retiring).toBe(true);
    expect(await owned.exited).toEqual([0, null]);
    expect(await f.provider.recover(scope)).toEqual({ state: 'retired', holder });
    expect(await f.provider.locateConversation({ ...scope, holder: undefined, intent: undefined }, threadId)).toBe(false);
    expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: true }] });
    if (pristine) {
      // the genuine terminal host signed no productive controller or activation
      const row = JSON.parse(await readFile(join(paths.admission!.path, 'admission-head.json'), 'utf8')).state;
      expect(row).toMatchObject({ revision: 2, phase: 'retiring', controller: 'detached', rac: head.rac,
        holder: { owner: holder.host, native: holder.native }, lease: { epoch: 1, cut: 0 },
        selected: null, bootProposal: null, activeAnchor: null, grants: [], sidecarGrants: [] });
    }
    return;
  }
  const scope = { ...f.scope, holder, conversation: threadId, intent: { ...f.scope.intent,
    binding: startupBinding } };
  expect(await f.provider.status(holder, scope)).toBe('active');
  // a real signed holder is not sufficient without the installed private runtime
  const headFile = join(paths.admission!.path, 'admission-head.json');
  const before = await readFile(headFile);
  expect(await f.provider.inspectUpdateScope?.(holder, scope, [join(f.root, 'lib/node_modules/@openai/codex')])).toBe('unknown');
  // managed profile exclusion also requires the production installation
  expect(await f.provider.inspectManagedOmxUpdateScope?.(holder, scope, { root: join(f.root, 'managed'), profile: join(f.root, 'profile') })).toBe('unknown');
  expect(await readFile(headFile)).toEqual(before);
  expect(await f.provider.recover(scope)).toEqual({ state: 'same-live', holder, conversation: threadId });
  expect(await f.provider.locateConversation(scope, 'wrong-thread')).toBe(false);
  expect(await f.provider.locateConversation(scope, threadId)).toBe(true);
  expect(await f.provider.status({ ...holder, endpoint: { ...endpoint, inode: '7' } }, scope)).toBe('unknown');
  expect(await f.provider.status(holder, { ...scope, agentId: 'foreign-owner' })).toBe('unknown');
  // even real process death and a supervisor exit aren't an exact retained native terminal receipt
  if (outcome === 'lost-native-terminal') {
    owned.proc.send({ action: 'stop' });
    expect(await owned.exited).toEqual([0, null]);
    expect(await f.provider.status(holder, scope)).toBe('unknown');
    expect(await f.provider.recover(scope)).toEqual({ state: 'unknown' });
    expect(await f.provider.recover({ ...f.scope, intent: { ...f.scope.intent, attemptId: 'different-attempt' } })).toEqual({ state: 'unknown' });
    expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: false }] });
    return;
  }
  // only an exact previous boot with settled effects can preserve cold resume custody
  if (priorBoot) {
    client?.close();
    // capture the original detached revision before simulating kernel loss
    const checkpoint = await vi.waitFor(() => {
      const found = writer?.inspect();
      if (found?.ok !== true || found.head.controller !== 'detached') throw new Error('fixture detach unavailable');
      return found.head;
    });
    const retained = idleMarker(holder, key, { headRevision: checkpoint.revision,
      frontier: Math.max(checkpoint.lease!.cut, checkpoint.nativeSettlementFrame) });
    // stage one unresolved effect against the original controller epoch
    if (intentEpoch === undefined) throw new Error('fixture intent activation unavailable');
    const businessHash = createHash('sha256').update('fixture').digest('base64url');
    const reserved = await intents.reserve(intentEpoch, { binding: { ...epochBinding, turnId: 'fixture-turn', turnSequence: 1,
      callId: 'fixture-call', tool: 'report', nativeRequestId: 41 }, scopeDigest: businessHash, definitionDigest: businessHash,
      argumentsDigest: businessHash, correlationId: 'f'.repeat(16) }, () => true);
    // prove an actual unresolved intent was reserved before the owner died
    if (reserved.kind !== 'reserved') throw new Error('fixture unresolved work unavailable');
    const nativeExited = outcome === 'native-exited-previous-boot';
    owned.proc.send({ action: 'stop', ...(nativeExited ? { reason: 'native-exited' } : {}) });
    expect(await owned.exited).toEqual([0, null]);
    // an abrupt reboot leaves no supervisor exit publication
    if (!nativeExited) {
      await unlink(join(paths.bootstrap!.path, 'terminal.json'));
      expect(await f.provider.recover(scope)).toEqual({ state: 'unknown' });
    }
    const rebooted = providerAfterReboot(f);
    expect(await rebooted.recover(scope, retained)).toEqual({ state: 'unknown' });
    expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: false }] });
    // a native exit may account for its socket while its unsettled charge stays held
    if (nativeExited) {
      expect(await rebooted.status(holder, scope)).toBe('unknown');
      expect(await rebooted.prepareRetirement(holder, scope)).toBeUndefined();
      return;
    }
    expect(await intents.finish(reserved.intent, 'not-dispatched')).toBe(true);
    expect(await rebooted.recover({ ...scope, conversation: 'wrong-thread' }, retained)).toEqual({ state: 'unknown' });
    expect(await rebooted.recover(scope, { ...retained, receiptSha256: '8'.repeat(64) })).toEqual({ state: 'unknown' });
    expect(await rebooted.recover(scope, retained)).toEqual({ state: 'retired', holder, conversation: threadId });
    expect(await rebooted.recover(scope)).toEqual({ state: 'retired', holder, conversation: threadId });
    expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: true }] });
    const historyScope = { ...scope, holder: undefined, intent: undefined };
    const resumeScope = { ...historyScope, intent: { schema: codexConductorStartupSchema,
      attemptId: 'fresh-resume', selection: { kind: 'resume' as const, threadId } } };
    const record = join(paths.native!.path, 'holder.json');
    const original = await readFile(record, 'utf8');
    // verify both the retained socket scan and lookup after the old socket disappears
    for (const socketPresent of [true, false]) {
      // removing the inode cannot relax the signed row scope
      if (!socketPresent) await unlink(endpoint.path);
      expect(await rebooted.locateConversation(historyScope, threadId)).toBe(true);
      expect(await rebooted.locateConversation(resumeScope, threadId)).toBe(true);
      // each independently misbound publication must fail closed
      for (const field of ['selectionSha256', 'catalogSha256']) {
        await writeFile(record, JSON.stringify({ ...JSON.parse(original), [field]: '7'.repeat(64) }));
        expect(await rebooted.locateConversation(historyScope, threadId), `${field}, socket ${socketPresent}`).toBe(false);
        expect(await rebooted.locateConversation(resumeScope, threadId), `${field}, socket ${socketPresent}`).toBe(false);
      }
      await writeFile(record, original);
    }
    return;
  }
  // refresh only an unpublished cut while retaining the original physical holder
  if (idleReconnect) {
    const detachedCut = async () => {
      const observed = await vi.waitFor(() => {
        const state = writer?.inspect();
        if (state?.ok !== true || state.head.controller !== 'detached') throw new Error('fixture detached head unavailable');
        return state.head;
      });
      const frontier = Math.max(observed.lease!.cut, observed.nativeSettlementFrame);
      // publish the synthetic host observation under the exact fixture key
      expect(publishCodexConductorRuntimeIdle({ directory: paths.owner!, key, scope: head.scope, head: observed, threadId, frontier })).toBe(true);
      return idleMarker(holder, key, { headRevision: observed.revision, frontier });
    };
    client?.close();
    const prior = await detachedCut();
    // the accounting path cannot authorize a stop or occupy a live head
    expect(await f.provider.settleClosedHolder?.(holder, prior, scope)).toBe(false);
    expect(writer?.inspect()).toMatchObject({ ok: true, head: { phase: 'effects-released', revision: prior.idle?.headRevision } });
    // both an unpublished marker and a signed request must survive a natural same-boot exit
    if (outcome === 'idle-exit-before-signing' || outcome === 'idle-exit-after-signing') {
      const pending = outcome === 'idle-exit-after-signing' ? f.provider.retire(holder, prior, scope) : undefined;
      // the host has not supplied a requested stop acknowledgement
      if (pending !== undefined) {
        await vi.waitFor(() => expect(writer?.inspect()).toMatchObject({ ok: true, head: { phase: 'retiring', terminal: { idle: prior.idle } } }));
      } else expect(writer?.inspect()).toMatchObject({ ok: true, head: { phase: 'effects-released' } });
      owned.proc.send({ action: 'stop', reason: 'native-exited' });
      expect(await owned.exited).toEqual([0, null]);
      // the original holder is physically gone but its cold retirement remains unproved
      expect(await f.provider.status(holder, scope)).toBe('retired');
      if (pending !== undefined) expect(await pending).toBe(false);
      expect(await f.provider.recover(scope, prior)).toEqual({ state: 'unknown' });
      expect(await f.provider.retire(holder, prior, scope)).toBe(false);
      expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: false }] });
      // a missing supervisor exit leaves Close in doubt despite the native row
      const terminalFile = join(paths.bootstrap!.path, 'terminal.json');
      const hidden = terminalFile + '.hidden';
      await rename(terminalFile, hidden);
      expect(await f.provider.settleClosedHolder?.(holder, prior, scope)).toBe(false);
      expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: false }] });
      await rename(hidden, terminalFile);
      expect(await f.provider.settleClosedHolder?.(holder, { ...prior, receiptSha256: '8'.repeat(64) }, scope)).toBe(false);
      expect(await f.provider.settleClosedHolder?.(holder, prior, scope)).toBe(true);
      expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: true }] });
      return;
    }
    // one admitted close can account for the exit it observes after losing its place
    if (outcome === 'idle-exit-during-close') {
      const accounting = buildCodexConductorRetirementRuntime(origin, f.environment);
      if (accounting === undefined) throw new Error('fixture accounting runtime unavailable');
      fixtureCleanup.push(() => accounting.close());
      const file = join(f.root, 'owners.json');
      const record = { id: agentId, kind: 'codex', placeId: f.place.id, home: f.place.home, sandboxed: true,
        role: 'conductor', origin: 'operator', lifecycle: 'failed', launchedAt: 1, processGeneration: 1,
        holder, codexConductorIntent: scope.intent, conversationId: threadId, conductorRetirement: prior } satisfies StructuredRecord;
      await writePrivate(file, JSON.stringify([record]));
      const fallback = vi.fn(async () => undefined);
      const provider = { ...accounting, start: vi.fn(accounting.start), attach: vi.fn(accounting.attach),
        retire: vi.fn(accounting.retire), settleClosedHolder: vi.fn(accounting.settleClosedHolder!) };
      const agents = new StructuredAgents({ codexConductor: provider, start: fallback, attach: fallback, stop: fallback, stderr: fallback }, { file });
      const closed = agents.close(agentId, { retired: true, requireConductorRetirement: true });
      // hold the live host until the same close publishes its exact guarded request
      await vi.waitFor(() => expect(writer?.inspect()).toMatchObject({ ok: true, head: { phase: 'retiring', terminal: { idle: prior.idle } } }));
      expect(await provider.settleClosedHolder.mock.results[0]?.value).toBe(false);
      expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: false }] });
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([record]);
      owned.proc.send({ action: 'watch-retirement' });
      expect(await owned.exited).toEqual([0, null]);
      expect(await closed).toBe(true);
      expect(await provider.retire.mock.results[0]?.value).toBe(false);
      expect(provider.settleClosedHolder.mock.calls.map(([ref, proof]) => [ref, proof])).toEqual([[holder, prior], [holder, prior]]);
      expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: true }] });
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([]);
      expect(provider.start).not.toHaveBeenCalled();
      expect(provider.attach).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
      return;
    }
    const observer = await connectCodexConductorChannel({ path: endpoint.path, holderId, generation: attemptId, key, after: 0,
      attestPeer: () => ({ current: () => true }), observe: () => undefined, revoke: () => undefined });
    fixtureCleanup.push(() => observer.close());
    observer.close();
    const next = await detachedCut();
    expect(next.idle!.headRevision).toBeGreaterThan(prior.idle!.headRevision);
    expect(await f.provider.recover(scope, prior)).toEqual({ state: 'unknown' });
    expect(await f.provider.retire(holder, prior, scope)).toBe(false);
    expect(await f.provider.refreshReconnectRetirement?.(holder, { ...prior, receiptSha256: '8'.repeat(64) }, next, scope)).toBe(false);
    expect(await f.provider.refreshReconnectRetirement?.(holder, prior, next, { ...scope, current: () => false })).toBe(false);
    expect(await f.provider.refreshReconnectRetirement?.(holder, prior, next, scope)).toBe(true);
    expect(await f.provider.status(holder, scope)).toBe('active');
    let requesting = true;
    const retirement = f.provider.retire(holder, next, { ...scope, current: () => requesting });
    // a signed terminal request can only keep its original selector, even before physical stop
    await vi.waitFor(() => expect(writer?.inspect()).toMatchObject({ ok: true, head: { phase: 'retiring', terminal: { idle: next.idle } } }));
    expect(await f.provider.refreshReconnectRetirement?.(holder, prior, next, scope)).toBe(false);
    expect(await f.provider.recover(scope, prior)).toEqual({ state: 'unknown' });
    expect(await f.provider.settleClosedHolder?.(holder, next, scope)).toBe(false);
    // model the old console losing authority before the host acknowledges its request
    if (closeWithoutPlace) requesting = false;
    owned.proc.send({ action: 'watch-retirement' });
    expect(await retirement).toBe(!closeWithoutPlace);
    expect(await owned.exited).toEqual([0, null]);
    // a retired holder can be closed by the installation runtime after its place disappears
    if (closeWithoutPlace) {
      const accounting = buildCodexConductorRetirementRuntime(origin, f.environment);
      if (accounting === undefined) throw new Error('fixture accounting runtime unavailable');
      fixtureCleanup.push(() => accounting.close());
      expect(await accounting.retire(holder, next, scope)).toBe(false);
      expect(await accounting.settleClosedHolder?.(holder, prior, scope)).toBe(false);
      expect(await accounting.settleClosedHolder?.(holder, next, scope)).toBe(true);
      expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: true }] });
      return;
    }
    expect(await f.provider.recover(scope, next)).toEqual({ state: 'retired', holder, conversation: threadId });
    return;
  }
  const provider = previous === undefined ? f.provider : buildCodexConductorRetirementRuntime(origin, f.environment, 'qualification');
  // an absent productive workspace can only obtain the exact retirement capability
  if (provider === undefined) throw new Error('fixture retirement installation unavailable');
  // explicit recovery requires the same held cut and the host's requested terminal acknowledgement
  if (heldRecovery) {
    let controller = true;
    const explicit = { ...scope, heldRetirementCurrent: () => controller };
    const sessions = join(paths.home!.path, 'sessions', '2025', '12', '31');
    const rollout = join(sessions, `rollout-2025-12-31T00-00-00-${threadId}.jsonl`);
    const header = (id: string) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: f.place.home, model_provider: 'openai' } }) + '\n';
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    await writeFile(rollout, header(threadId), { mode: 0o600 });
    const live = writer?.inspect();
    if (live?.ok !== true) throw new Error('fixture live head unavailable');
    expect(await provider.retire(holder, heldMarker(holder, key, live.head.revision), explicit)).toBe(false);
    owned.proc.send({ action: 'hold' });
    expect(await message(owned.proc)).toEqual({ held: true });
    const held = writer?.inspect();
    if (held?.ok !== true) throw new Error('fixture held head unavailable');
    expect(await provider.prepareReconnectRestart?.(holder, scope)).toBe(false);
    expect(await provider.prepareHeldRestart?.(holder, scope)).toBe(false);
    const marker = heldMarker(holder, key, held.head.revision);
    expect(await provider.retire(holder, heldMarker(holder, key, held.head.revision + 1), explicit)).toBe(false);
    expect(await provider.retire(holder, marker, { ...explicit, current: () => false })).toBe(false);
    expect(await provider.retire(holder, marker, scope)).toBe(false);
    // missing, crossed, or ambiguous rollouts cannot authorize signing
    if (outcome === 'held-restart') {
      await unlink(rollout);
      expect(await provider.retire(holder, marker, explicit)).toBe(false);
      await writeFile(rollout, header(randomUUID()), { mode: 0o600 });
      expect(await provider.retire(holder, marker, explicit)).toBe(false);
      await writeFile(rollout, header(threadId));
      const competing = join(sessions, `rollout-2025-12-31T00-00-01-${threadId}.jsonl`);
      await writeFile(competing, header(threadId), { mode: 0o600 });
      expect(await provider.retire(holder, marker, explicit)).toBe(false);
      await unlink(competing);
      expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: false }] });
    }
    expect(await provider.recover(scope, marker)).toEqual({ state: 'unknown' });
    expect(writer?.inspect()).toMatchObject({ ok: true, head: { phase: 'effects-released' } });
    const retiring = provider.retire(holder, marker, explicit);
    await vi.waitFor(() => expect(writer?.inspect()).toMatchObject({ ok: true, head: { phase: 'retiring' } }));
    // a signed stop may settle after its browser reservation ends
    controller = false;
    // reproduce a natural monitor exit whose owner callback loses to request polling
    if (outcome === 'held-restart-natural-exit') {
      owned.proc.send({ action: 'native-exit' });
      expect(await message(owned.proc)).toEqual({ nativeExited: true });
    }
    // an acknowledged stop still cannot discharge custody if the rollout disappears
    if (outcome === 'held-restart-rollout-lost') await unlink(rollout);
    owned.proc.send({ action: 'watch-retirement' });
    expect(await owned.exited).toEqual([0, null]);
    const requested = outcome === 'held-restart';
    const stopped = JSON.parse(await readFile(join(paths.native!.path, 'holder.json'), 'utf8'));
    expect(stopped).toMatchObject({ reason: 'requested', monitorExit: outcome === 'held-restart-natural-exit'
      ? { code: 0, signal: null } : { code: null, signal: 'SIGKILL' } });
    expect(await retiring).toBe(requested);
    expect(await provider.recover(scope, marker)).toEqual(requested ? { state: 'retired', holder, conversation: threadId } : { state: 'unknown' });
    expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: requested }] });
    expect(await provider.locateConversation({ ...scope, holder: undefined, intent: { schema: codexConductorStartupSchema,
      attemptId: 'held-resume', selection: { kind: 'resume', threadId } } }, threadId)).toBe(requested);
    return;
  }
  // an unavailable listener still owns its exact history and terminal path, not productive control
  if (outcome === 'held-listener') {
    expect(await provider.prepareReconnectRestart?.(holder, scope)).toBe(false);
    owned.proc.send({ action: 'hold' });
    expect(await message(owned.proc)).toEqual({ held: true });
    expect(await provider.status(holder, scope)).toBe('unknown');
    expect(await provider.recover(scope)).toEqual({ state: 'unknown' });
    expect(await provider.locateConversation(scope, threadId)).toBe(true);
    // old custody alone does not qualify a successor when the current foundation is unavailable
    expect(await provider.prepareReconnectRestart?.(holder, scope)).toBe(false);
    // incomplete domain work blocks the otherwise safe same-history replacement
    if (intentEpoch === undefined) throw new Error('fixture intent activation unavailable');
    const businessHash = createHash('sha256').update('fixture').digest('base64url');
    const reservation = await intents.reserve(intentEpoch, { binding: { ...epochBinding, turnId: 'fixture-turn', turnSequence: 1,
      callId: 'fixture-call', tool: 'report', nativeRequestId: 41 }, scopeDigest: businessHash, definitionDigest: businessHash,
      argumentsDigest: businessHash, correlationId: 'f'.repeat(16) }, () => true);
    if (reservation.kind !== 'reserved') throw new Error('fixture unresolved work unavailable');
    expect(await provider.prepareReconnectRestart?.(holder, scope)).toBe(false);
    expect(await intents.finish(reservation.intent, 'not-dispatched')).toBe(true);
    expect(await provider.prepareReconnectRestart?.(holder, scope)).toBe(false);
    expect(await provider.prepareRetirement(holder, { ...scope, conversation: 'different-thread' })).toBeUndefined();
  }
  // don't allow competing consoles, misbound records or an ownership change during retirement
  if (previous !== undefined) {
    fixtureCleanup.push(() => provider.close());
    expect(await provider.readyForCutover()).toBe(false);
    expect(await provider.prepareRetirement(holder, scope)).toBeUndefined();
    previous.proc.send({ action: 'stop' });
    expect(await previous.exited).toEqual([0, null]);
    expect(await provider.attach({ scope, model: { model: 'fixture' }, signal: new AbortController().signal }, vi.fn())).toBeUndefined();
    expect(await provider.prepareRetirement(holder, { ...scope, cwd: f.root })).toBeUndefined();
  }
  const retirement = await provider.prepareRetirement(holder, scope);
  // persist an exact non-productive marker before asking the original host to retire
  if (retirement === undefined) throw new Error('fixture physical retirement unavailable');
  expect(await provider.retire(holder, { ...retirement, receiptSha256: '7'.repeat(64) }, scope)).toBe(false);
  expect(await f.provider.status(holder, scope)).toBe(outcome === 'held-listener' ? 'unknown' : 'active');
  const retiring = provider.retire(holder, retirement, scope);
  // let the owning fixture consume its exact signed request only after the synchronous parent dispatch
  owned.proc.send({ action: 'watch-retirement' });
  expect(await retiring).toBe(true);
  expect(await owned.exited).toEqual([0, null]);
  // a terminal acknowledgement does not substitute for missing current metadata qualification
  if (outcome === 'held-listener') expect(await provider.prepareReconnectRestart?.(holder, scope)).toBe(false);
  const retained = await lstat(endpoint.path, { bigint: true });
  expect(retained.isSocket()).toBe(true);
  expect(String(retained.ino)).toBe(endpoint.inode);
  expect(await provider.recover(scope)).toEqual({ state: 'retired', holder, conversation: threadId });
  expect(await f.provider.status(holder, scope)).toBe('retired');
  expect(await f.provider.recover(scope)).toEqual({ state: 'retired', holder, conversation: threadId });
  expect(await f.provider.locateConversation({ ...scope, holder: undefined, intent: undefined }, threadId)).toBe(true);
  // only the journaled terminal fixture grants an unbound resume's cold custody
  expect(await f.provider.locateConversation({ ...scope, holder: undefined, intent: { schema: codexConductorStartupSchema,
    attemptId: 'fresh-resume', selection: { kind: 'resume', threadId } } }, threadId)).toBe(journaled);
  expect(await f.provider.locateConversation({ ...scope, holder: undefined, intent: undefined, agentId: 'foreign-owner' }, threadId)).toBe(false);
  expect(f.pool.allocations()).toEqual({ ok: true, value: [{ allocation: bound.value, retired: true }] });
  expect(await readFile(join(paths.owner!.path, 'descriptor.json'), 'utf8')).toBe(JSON.stringify(binding.descriptor));
  // exercise a real interrupted candidate using the just retired private history
  if (interruptedColdBoot) {
    const retiredHead = writer?.inspect();
    if (retiredHead?.ok !== true || retiredHead.head.holder === null || retiredHead.head.activeAnchor === null) throw new Error('fixture retired head unavailable');
    const state = retiredHead.head;
    const anchor = retiredHead.head.activeAnchor;
    const receipts = { directory: paths.owner!, key, scope: state.scope, head: state };
    const request = selectCodexConductorRuntimeRetirement(receipts);
    const activation = readCodexConductorRuntimeActivation({ ...receipts, holder: retiredHead.head.holder,
      rac: anchor.rac, lease: anchor.lease, headRevision: state.revision, slot: anchor.slot });
    // stage a copied handoff backed by the verified terminal receipt
    if (request === undefined || activation?.compactionBaselineDigest == null) throw new Error('fixture retired receipts unavailable');
    const nextGeneration = randomUUID();
    const nextHolderId = randomUUID();
    const reserved = f.pool.reserveUnbound({ ownerAgentId: agentId, generation: nextGeneration, retainedBytes: 1024 * 1024, peakBytes: 2 * 1024 * 1024 });
    if (!reserved.ok) throw new Error('fixture cold reservation unavailable');
    const next = reserved.value.allocation;
    const roots: Record<string, CodexConductorPrivateDirectory> = {};
    // use the same private layout as the real boot
    for (const name of Object.keys(paths)) {
      const path = join(next.directory.path, name);
      await mkdir(path, { mode: 0o700 });
      roots[name] = await directory(path);
    }
    const dates = join(paths.home!.path, 'sessions', '2026', '12', '15');
    await mkdir(dates, { mode: 0o700, recursive: true });
    await writeFile(join(dates, `rollout-2026-12-15T09-00-00-${threadId}.jsonl`),
      JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: f.place.home, model_provider: 'openai' } }) + '\n', { mode: 0o600 });
    // pin the exact predecessor before staging the candidate's copy
    const handoff = await stageCodexConductorColdHandoff({ threadId, cwd: f.place.home, accountDigest: sha, ownerAgentId: agentId,
      placeId: f.place.id, ...frozenModel, source: { home: paths.home!, compaction: paths.compaction! },
      target: { home: roots.home!, compaction: roots.compaction! }, restoreGeneration: randomUUID(),
      prior: { allocationId: allocation.id, holderId, generation: attemptId, epoch: anchor.lease.epoch, descriptorSha256: binding.descriptorSha256,
        activationSha256: createHash('sha256').update(JSON.stringify(activation)).digest('hex'),
        retirementSha256: createHash('sha256').update(JSON.stringify([state.scope, state.holder, state.revision, request,
          { code: null, signal: 'SIGTERM' }])).digest('hex') },
      journalSha256: activation.compactionBaselineDigest, current: () => true });
    if (handoff === undefined) throw new Error('fixture copied handoff unavailable');
    // retain a valid signature while varying the independently verified predecessor
    const selectedHandoff = outcome === 'interrupted-cold-boot-wrong-predecessor'
      ? { ...handoff, predecessor: { ...handoff.predecessor, retirementSha256: '8'.repeat(64) } } : handoff;
    const nextBinding = bindCodexConductorHostBootstrapDescriptor({ ...binding.descriptor,
      scope: { ...binding.descriptor.scope, holderId: nextHolderId, generation: nextGeneration },
      holderDirectory: roots.native, permitDirectory: roots.answers,
      containment: { ...binding.descriptor.containment, homeSource: roots.home, tempSource: roots.temp },
      selection: { kind: 'resume', threadId, handoff: selectedHandoff } });
    await writeFile(join(roots.owner!.path, 'descriptor.json'), JSON.stringify(nextBinding.descriptor), { mode: 0o600 });
    const coldBound = f.pool.bindDescriptor(reserved.value.binding, nextBinding.descriptorSha256);
    if (!coldBound.ok) throw new Error('fixture cold binding unavailable');
    const coldKey = createHmac('sha256', f.masterKey).update('rac-conductor/provider/controller/v1\0')
      .update(JSON.stringify([instanceId, agentId, nextGeneration, next.id])).digest();
    const oldRac = launchFixture(modulePath, 'rac');
    const oldCaller = await message<ReturnType<typeof snapshotCodexConductorHostSelf>>(oldRac.proc);
    const coldHead = { key: coldKey, hostProc: '/proc', rac: { pid: oldCaller.hostPid, startTime: oldCaller.startTime, bootId: oldCaller.bootId },
      directory: roots.admission, scope: codexConductorRuntimeScope(nextBinding, instanceId) };
    oldRac.proc.send({ action: 'bind', head: coldHead, digest: sha });
    expect(await message(oldRac.proc)).toEqual({ initialized: true });
    const orphan = launchFixture(modulePath);
    const booted = message<typeof native>(orphan.proc);
    const prelease = outcome === 'interrupted-cold-boot-prelease';
    orphan.proc.send({ action: 'start', options: { head: coldHead, selection: codexConductorRuntimeSelection(nextBinding),
      bootstrap: roots.bootstrap!.path, owner: roots.owner, native: roots.native, digest: sha, nonce: randomUUID(), caller: oldCaller, held: true, prelease } });
    const orphanNative = await booted;
    const coldEndpoint = { path: join(roots.native!.path, 'controller.sock'), device: orphanNative.endpoint.dev, inode: orphanNative.endpoint.ino };
    // model both sides of the first controller handshake
    if (!prelease) {
      oldRac.proc.send({ action: 'connect', endpoint: coldEndpoint.path, holderId: nextHolderId, generation: nextGeneration, key: coldKey });
      expect(await message(oldRac.proc)).toEqual({ attached: true });
    }
    const coldHolder = codexConductorHolderRef({ ...holder, attemptId: nextGeneration, generation: nextGeneration, holderId: nextHolderId,
      allocation: { id: next.id, ...next.directory }, endpoint: coldEndpoint, host: orphanNative.owner, native: orphanNative.native,
      descriptorSha256: nextBinding.descriptorSha256, selectionSha256: coldHead.scope.selectionSha256 });
    if (coldHolder === undefined) throw new Error('fixture cold holder unavailable');
    const coldScope = { ...scope, holder: coldHolder, intent: { ...f.scope.intent, attemptId: nextGeneration,
      selection: { kind: 'resume' as const, threadId }, binding: { allocationId: next.id, holderId: nextHolderId,
        generation: nextGeneration, descriptorSha256: nextBinding.descriptorSha256 } } };
    const coldIntents = new CodexConductorIntentIndex({ directory: roots.intents!, freshDirectory: () => true,
      verifyEpoch: () => false, verifyResolution: () => undefined });
    expect(await coldIntents.initialize()).toBe(true);
    expect(await provider.recover(coldScope)).toEqual({ state: 'unknown' });
    // retain a dispatch uncertainty in the authenticated lease
    const withGrant = outcome === 'interrupted-cold-boot-with-grant';
    if (withGrant) {
      oldRac.proc.send({ action: 'reserve-cold-refresh', threadId, digest: sha });
      expect(await message(oldRac.proc)).toEqual({ reserved: true });
    }
    oldRac.proc.send({ action: 'stop' });
    expect(await oldRac.exited).toEqual([0, null]);
    // observe the exact fixture's on-disk publication
    const readHead = async () => JSON.parse(await readFile(join(roots.admission!.path, 'admission-head.json'), 'utf8')).state;
    // prove the disconnect closed the first controller without choosing a thread
    await vi.waitFor(async () => expect(await readHead()).toMatchObject({ phase: 'boot-selection', controller: 'detached',
      ...(prelease ? { revision: 1, holder: null, lease: null } : { lease: { epoch: 1, cut: 0 } }),
      selected: null, activeAnchor: null, bootProposal: null, sidecarGrants: [],
      grants: withGrant ? [{ id: 51, status: 'dispatch-unknown' }] : [] }));
    // a mismatched predecessor or uncertain grant cannot authorize retirement
    if (outcome === 'interrupted-cold-boot-wrong-predecessor' || withGrant) {
      expect(await provider.recover(coldScope)).toEqual({ state: 'unknown' });
      expect(await readHead()).toMatchObject({ phase: 'boot-selection', controller: 'detached' });
      expect(f.pool.lookup({ ownerAgentId: agentId, generation: nextGeneration })).toMatchObject({ ok: true, value: { retired: false } });
      return;
    }
    // a clean natural exit cannot supply a requested receipt before or after publication
    if (outcome === 'interrupted-cold-boot-natural-exit' || outcome === 'interrupted-cold-boot-exit-during-retirement') {
      // withhold host consumption until the natural exit is recorded
      const recovering = outcome === 'interrupted-cold-boot-exit-during-retirement' ? provider.recover(coldScope) : undefined;
      // wait until the signed request exists for the concurrent exit case
      if (recovering !== undefined) await vi.waitFor(async () => expect(await readHead()).toMatchObject({
        phase: 'retiring', terminal: { nonce: expect.any(String) }
      }));
      orphan.proc.send({ action: 'stop', reason: 'native-exited' });
      expect(await orphan.exited).toEqual([0, null]);
      expect(await (recovering ?? provider.recover(coldScope))).toEqual({ state: 'unknown' });
      expect(await provider.recover(coldScope)).toEqual({ state: 'unknown' });
      expect(await provider.recover({ ...coldScope, conversation: undefined })).toEqual({ state: 'unknown' });
      expect(f.pool.lookup({ ownerAgentId: agentId, generation: nextGeneration })).toMatchObject({ ok: true, value: { retired: false } });
      return;
    }
    expect(await provider.recover({ ...coldScope, conversation: 'wrong-thread' })).toEqual({ state: 'unknown' });
    const intentFile = join(roots.intents!.path, 'intents.json');
    const emptyIntents = await readFile(intentFile, 'utf8');
    await writeFile(intentFile, JSON.stringify({ ...JSON.parse(emptyIntents), revision: 1 }));
    expect(await provider.recover(coldScope)).toEqual({ state: 'unknown' });
    expect(await readHead()).toMatchObject({ phase: 'boot-selection', controller: 'detached' });
    await writeFile(intentFile, emptyIntents);
    const answers = join(roots.answers!.path, 'unexpected');
    await writeFile(answers, '{}', { mode: 0o600 });
    expect(await provider.recover(coldScope)).toEqual({ state: 'unknown' });
    expect(await readHead()).toMatchObject({ phase: 'boot-selection', controller: 'detached' });
    await unlink(answers);
    const recovering = provider.recover(coldScope);
    // start the host watcher after the signed retirement request owns the head
    await vi.waitFor(async () => expect(await readHead()).toMatchObject({
      phase: 'retiring', terminal: { nonce: expect.any(String) }
    }));
    orphan.proc.send({ action: 'watch-retirement' });
    expect(await recovering).toEqual({ state: 'retired', holder: coldHolder, conversation: threadId });
    expect(await orphan.exited).toEqual([0, null]);
    expect(await provider.recover(coldScope)).toEqual({ state: 'retired', holder: coldHolder, conversation: threadId });
    expect(f.pool.lookup({ ownerAgentId: agentId, generation: nextGeneration })).toEqual({ ok: true,
      value: { allocation: coldBound.value, retired: true } });
    // idempotent lookup still requires the host acknowledgement
    const retiredFile = join(roots.native!.path, 'holder.json');
    const acknowledged = await readFile(retiredFile, 'utf8');
    await writeFile(retiredFile, JSON.stringify({ ...JSON.parse(acknowledged), reason: 'native-exited' }));
    expect(await provider.recover(coldScope)).toEqual({ state: 'unknown' });
    await writeFile(retiredFile, acknowledged);
    // the failed candidate never becomes the selected history
    const nextResume = { ...coldScope, holder: undefined, intent: { ...coldScope.intent, attemptId: 'fixture-next-resume', binding: undefined } };
    expect(await provider.locateConversation(nextResume, threadId)).toBe(true);
    expect(await providerAfterReboot(f).locateConversation(nextResume, threadId)).toBe(true);
  }
  // a signed requested retirement can still settle after a later kernel boot
  if (outcome === 'held-listener') {
    const rebooted = providerAfterReboot(f);
    expect(await rebooted.recover(scope)).toEqual({ state: 'retired', holder, conversation: threadId });
    expect(await rebooted.locateConversation({ ...scope, holder: undefined, intent: { schema: codexConductorStartupSchema,
      attemptId: 'fresh-resume', selection: { kind: 'resume', threadId } } }, threadId)).toBe(true);
  }
}, 20_000);
