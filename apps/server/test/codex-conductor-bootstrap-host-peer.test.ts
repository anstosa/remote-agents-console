import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';

const production = [
  'adapters/host-runtime', 'git/overrides', 'tmux/command', 'tmux/interactive-shell',
  'transports/holder', 'transports/structured', 'transports/codex', 'transports/codex-conductor-context',
  'transports/codex-conductor-holder-control', 'transports/codex-conductor-peer', 'transports/codex-conductor-control-socket',
  'transports/codex-conductor-sidecar-control',
  'transports/codex-conductor-host-self', 'transports/codex-conductor-host-capture', 'transports/codex-conductor-bootstrap-channel',
];
const composeImage = process.env.RAC_TEST_BOOTSTRAP_COMPOSE_IMAGE;
const hostPython = process.env.RAC_TEST_BOOTSTRAP_HOST_PYTHON;

// run the constructed exact argv through a real sealed or intentionally unsealed memfd
const trampoline = String.raw`
import fcntl, hashlib, json, os, sys
node, host, mode = sys.argv[1:]
root = os.path.dirname(host)
argv = [node, host, mode]
pid = os.getpid()
stat = open('/proc/%d/stat'%pid).read(4096)
birth = dict(pid=pid,startTime=stat[stat.rfind(')')+2:].split()[19],
    bootId=open('/proc/sys/kernel/random/boot_id').read().strip())
cmdline = b'\0'.join(map(os.fsencode,argv))+b'\0'
with open(root+'/target.pending','w') as output:
    json.dump(dict(birth=birth,uid=os.getuid(),cmdlineSha256=hashlib.sha256(cmdline).hexdigest()),output)
fd=os.memfd_create('owned-bootstrap-fixture',os.MFD_ALLOW_SEALING|os.MFD_CLOEXEC)
with open(node,'rb') as source:
    while block:=source.read(1048576):
        offset=0
        while offset<len(block):
            offset+=os.write(fd,block[offset:])
os.fchmod(fd,0o500)
if mode!='unsealed':
    # use Linux UAPI independently of Python build-header version
    fcntl.fcntl(fd,1033,0x000f)
os.rename(root+'/target.pending',root+'/target.json')
os.execve(fd,argv,{'PATH':'/usr/local/bin:/usr/bin:/bin','LANG':'C.UTF-8'})
`;

const fixtureWire = String.raw`
import {createHash} from 'node:crypto';
const digest = value => createHash('sha256').update(value).digest('hex');
const descriptor=Buffer.from(JSON.stringify({schema:'rac-codex-conductor-host-bootstrap/v1',fixture:'owned-bootstrap-peer'}));
const expected={nonce:'783286b4-3e78-499d-b75b-0117a396bd28',descriptorSha256:digest(descriptor)};
const validateDescriptor=value=>value.schema==='rac-codex-conductor-host-bootstrap/v1'&&value.fixture==='owned-bootstrap-peer'&&Object.keys(value).length===2;
`;

// the actual host recipient proves its independently supplied caller against the reciprocal fd
const hostDriver = String.raw`
import {readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {attestCodexConductorControlPeer} from './apps/server/dist/transports/codex-conductor-control-socket.js';
import {receiveCodexConductorBootstrap,consumeCodexConductorBootstrap} from './apps/server/dist/transports/codex-conductor-bootstrap-channel.js';
` + fixtureWire + String.raw`
const root=fileURLToPath(new URL('.',import.meta.url));
const deadline=AbortSignal.timeout(14000);
const server=createServer({pauseOnConnect:true,allowHalfOpen:true},async socket=>{
  let outcome=false;
  try{
    const original=JSON.parse(readFileSync(join(root,'caller.json'),'utf8'));
    const peer=await attestCodexConductorControlPeer(socket,original,deadline);
    if(!peer)throw Error('caller proof refused');
    const handoff=await receiveCodexConductorBootstrap({socket,peer,expected,validateDescriptor,metadataMs:12000});
    if(handoff)outcome=consumeCodexConductorBootstrap(handoff,({controllerKey,answerKey})=>{
      if(!controllerKey.equals(Buffer.alloc(32,41))||!answerKey.equals(Buffer.alloc(32,76)))throw Error('wrong synthetic keys');
      return undefined;
    });
  }catch{socket.destroy();}
  finally{
    writeFileSync(join(root,'result.json'),JSON.stringify({delivered:outcome}));
    server.close();
  }
});
deadline.addEventListener('abort',()=>server.close(),{once:true});
server.listen(join(root,'bootstrap.sock'));
`;

// exercise the compiled same-registry opaque proof through the product bootstrap sender
const clientDriver = String.raw`
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,realpathSync,readlinkSync} from 'node:fs';
import {connect,Socket} from 'node:net';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {CodexConductorHostCapture} from './apps/server/dist/transports/codex-conductor-host-capture.js';
import {acceptCodexConductorHostedControlPeer,attestCodexConductorControlPeer,readCodexConductorControlPeer} from './apps/server/dist/transports/codex-conductor-control-socket.js';
import {snapshotCodexConductorHostSelf} from './apps/server/dist/transports/codex-conductor-host-self.js';
import {sendCodexConductorBootstrap} from './apps/server/dist/transports/codex-conductor-bootstrap-channel.js';
` + fixtureWire + String.raw`
const root=fileURLToPath(new URL('.',import.meta.url)).replace(/\/$/,'');
const [hostProc,mode]=process.argv.slice(2);
const {hostPid,startTime,bootId}=snapshotCodexConductorHostSelf(hostProc);
writeFileSync(join(root,'caller.json'),JSON.stringify({pid:hostPid,startTime,bootId}),{mode:0o600,flag:'wx'});
const target=JSON.parse(readFileSync(join(root,'target.json'),'utf8'));
const node=realpathSync(process.execPath);
const nodeSha256=digest(readFileSync(node));
const nodeVersion=process.versions.node;
const capture=new CodexConductorHostCapture({environment:{RAC_HOST_TMUX_DIR:root,RAC_HOST_NODE_BIN:node,RAC_HOST_REPOSITORY:root,
  ...(hostProc==='/proc'?{}:{RAC_TMUX_BIN:join(root,'host-tmux-client')})},
  async verifyNode(candidate){
    assert.equal(candidate,node);
    assert.equal(execFileSync(node,['-p','process.versions.node'],{encoding:'utf8'}).trim(),nodeVersion);
    return {canonicalPath:node,nodeSha256,nodeVersion,fingerprint:digest(JSON.stringify([node,nodeSha256,nodeVersion]))};
  }});
const socket=connect({path:join(root,'bootstrap.sock'),allowHalfOpen:true});
await once(socket,'connect');
const signal=AbortSignal.timeout(12000);
try{
  if(hostProc!=='/proc'){
    const remotePidns=readlinkSync(join(hostProc,String(target.birth.pid),'ns/pid'));
    assert.notEqual(remotePidns,readlinkSync('/proc/self/ns/pid'));
    assert.equal(await attestCodexConductorControlPeer(socket,target.birth,signal),undefined);
  }
  if(mode!=='sealed'){
    const selected=mode==='cmdline'?{...target,cmdlineSha256:'0'.repeat(64)}:target;
    await assert.rejects(capture.bootstrapPeer(socket,selected,hostProc,signal),{code:'codex_conductor_peer_unavailable'});
    assert.equal(socket.bytesWritten,0);
    socket.destroy();
  }else{
    const witness=await capture.bootstrapPeer(socket,target,hostProc,signal);
    assert.equal(acceptCodexConductorHostedControlPeer(new Socket(),witness),undefined);
    const peer=acceptCodexConductorHostedControlPeer(socket,witness);
    assert.ok(peer);
    assert.equal(acceptCodexConductorHostedControlPeer(socket,witness),undefined);
    assert.deepEqual(readCodexConductorControlPeer(peer,socket),target.birth);
    const controllerKey=Buffer.alloc(32,41);
    const answerKey=Buffer.alloc(32,76);
    assert.deepEqual(await sendCodexConductorBootstrap({socket,peer,expected,validateDescriptor,descriptor,
      controllerKey,answerKey,metadataMs:12000}),{schema:'rac-codex-conductor-bootstrap-delivery/v1',...expected});
    assert.ok(controllerKey.every(value=>value===0)&&answerKey.every(value=>value===0));
    assert.equal(readCodexConductorControlPeer(peer,socket),undefined);
  }
  console.log(hostProc==='/proc'?'host fixture verified':'isolated Compose PID namespace verified');
}finally{socket.destroy();}
`;

const hostShell = String.raw`#!/bin/sh
set -eu
root="$1"
mode="$2"
export HOME="$root"
export PATH=/usr/local/bin:/usr/bin:/bin
export TERM=xterm-256color
# only the temporary holder uses the installation's host tmux and its exact runtime
tmux_cmd() {
  if test -x "$root/host-tmux/loader"; then
    "$root/host-tmux/loader" --library-path "$root/host-tmux" "$root/host-tmux/tmux" "$@"
  else
    /usr/bin/tmux "$@"
  fi
}
tmux_cmd -f /dev/null -S "$root/default" new-session -d -s bootstrap-proof 'sleep 30'
cleanup() { tmux_cmd -S "$root/default" kill-server 2>/dev/null || :; }
trap cleanup EXIT INT TERM
/usr/bin/python3 -I -S -B "$root/trampoline.py" "$3" "$root/host.mjs" "$mode"
`;

// stage the actual compiled bytes in both paths without touching the existing image or live build
async function stage(root: string) {
  for (const name of production) {
    const input = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
    const output = join(root, 'apps/server/dist', `${name}.js`);
    await mkdir(dirname(output), { recursive: true, mode: 0o700 });
    await writeFile(output, ts.transpileModule(input, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
      fileName: `${name}.ts` }).outputText, { mode: 0o600 });
  }
  // keep the actual sidecar schema dependency visible within the separate compose mount
  const zod = join(root, 'apps/server/node_modules/zod');
  await mkdir(dirname(zod), { recursive: true, mode: 0o700 });
  await cp(await realpath(new URL('../node_modules/zod', import.meta.url)), zod, { recursive: true });
  await Promise.all([
    writeFile(join(root, 'package.json'), '{"type":"module"}\n'),
    writeFile(join(root, 'trampoline.py'), trampoline),
    writeFile(join(root, 'host.mjs'), hostDriver),
    writeFile(join(root, 'client.mjs'), clientDriver),
    writeFile(join(root, 'host.sh'), hostShell),
  ]);
}

// preserve the supported real host bridge runtime while leaving the packaged Compose client untouched
async function stageHostTmux(root: string) {
  const directory = join(root, 'host-tmux');
  await mkdir(directory, { mode: 0o700 });
  const listing = execFileSync('/usr/bin/ldd', ['/usr/bin/tmux'], { encoding: 'utf8' });
  const libraries = listing.split('\n').flatMap(line => {
    const library = /(?: => |^\s*)(\/[^\s]+) \(0x[\da-f]+\)/u.exec(line)?.[1];
    return library === undefined ? [] : [library];
  });
  const loader = libraries.find(file => basename(file).startsWith('ld-linux-'));
  expect(loader).toBeDefined();
  await copyFile('/usr/bin/tmux', join(directory, 'tmux'));
  await copyFile(loader!, join(directory, 'loader'));
  await chmod(join(directory, 'loader'), 0o700);
  for (const library of libraries) await copyFile(library, join(directory, basename(library)));
  // model the deployed trusted host tmux wrapper inside a separately namespaced sender
  await writeFile(join(root, 'host-tmux-client'), '#!/bin/sh\nr="$(dirname "$0")/host-tmux"\nexec "$r/loader" --library-path "$r" "$r/tmux" "$@"\n', { mode: 0o700 });
}

// capture only the fixture's diagnostic output and exact exit
function owned(command: string, args: string[]) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', chunk => { output += chunk; });
  child.stderr?.on('data', chunk => { output += chunk; });
  const completion = once(child, 'exit');
  return { child, completion, output: () => output };
}

// stop only a still-live child allocated by this fixture
async function stop(child: ChildProcess, completion: Promise<unknown>) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await completion;
}

// wait for both the fixture's exact endpoint and its separately constructed target
async function ready(root: string) {
  await vi.waitFor(async () => {
    const file = await readFile(join(root, 'target.json'), 'utf8');
    expect(JSON.parse(file)).toHaveProperty('cmdlineSha256');
    await expect(import('node:fs/promises').then(fs => fs.lstat(join(root, 'bootstrap.sock')))).resolves.toBeDefined();
  }, { timeout: 8000, interval: 25 });
}

// execute the same production sender/recipient in a dedicated host fixture or isolated Compose caller
async function fixture(mode: string, compose: boolean) {
  const root = await mkdtemp('/tmp/rac-boot-host-peer-');
  let host: ReturnType<typeof owned> | undefined;
  let sender: ReturnType<typeof owned> | undefined;
  const name = `rac-boot-host-peer-${root.slice(-6).toLowerCase()}`;
  try {
    await stage(root);
    if (compose) {
      await stageHostTmux(root);
      const python = join(root, 'python3-wrapper');
      await writeFile(python, '#!/bin/sh\nexec /rac-fixture-python/bin/python3.12 "$@"\n', { mode: 0o700 });
      // this disposable holder runs in the real host pid view and owns only the test directory
      host = owned('docker', ['run', '--rm', '--pull=never', '--name', name, '--network=host', '--pid=host',
        '--user', `${process.getuid?.()}:${process.getgid?.()}`,
        '--mount', `type=bind,src=${root},dst=${root}`,
        '--mount', `type=bind,src=${hostPython!},dst=/rac-fixture-python,readonly`,
        '--mount', `type=bind,src=${python},dst=/usr/bin/python3,readonly`,
        '--entrypoint', '/bin/sh', composeImage!, join(root, 'host.sh'), root, mode, '/usr/local/bin/node']);
      await writeFile(join(root, 'compose.yaml'), JSON.stringify({ services: { sender: {
        image: composeImage, pull_policy: 'never', network_mode: 'host', user: `${process.getuid?.()}:${process.getgid?.()}`,
        entrypoint: ['/usr/local/bin/node'], command: [join(root, 'client.mjs'), '/host-proc', mode],
        volumes: [`${root}:${root}`, '/proc:/host-proc:ro'],
      } } }));
    } else {
      // enter no deployed session; the tmux daemon is allocated under this test's directory
      host = owned('/bin/sh', [join(root, 'host.sh'), root, mode, process.execPath]);
    }
    await ready(root).catch(error => { throw new Error(host?.output(), { cause: error }); });
    sender = compose ? owned('docker', ['compose', '-p', name, '-f', join(root, 'compose.yaml'), 'run', '--no-deps', '--rm', 'sender'])
      : owned(process.execPath, [join(root, 'client.mjs'), '/proc', mode]);
    expect((await sender.completion)[0], sender.output() + '\n' + host.output()).toBe(0);
    expect(sender.output()).toContain(compose ? 'isolated Compose PID namespace verified' : 'host fixture verified');
    expect((await host.completion)[0], host.output()).toBe(0);
    expect(JSON.parse(await readFile(join(root, 'result.json'), 'utf8'))).toEqual({ delivered: mode === 'sealed' });
  } finally {
    if (sender !== undefined) await stop(sender.child, sender.completion);
    // stop only this fixture's disposable container, if its bounded owner did not exit
    if (compose && host !== undefined && host.child.exitCode === null && host.child.signalCode === null) {
      await owned('docker', ['stop', '--time', '2', name]).completion;
    }
    if (host !== undefined) await stop(host.child, host.completion);
    await rm(root, { recursive: true, force: true });
  }
}

it.each(['sealed', 'unsealed', 'cmdline'])('attests only an exact sealed bootstrap host peer (%s)', async mode => {
  await fixture(mode, false);
}, 25000);

it.skipIf(composeImage === undefined || hostPython === undefined)('delivers through the packaged Compose sender in a different pid namespace', async () => {
  await fixture('sealed', true);
}, 35000);
