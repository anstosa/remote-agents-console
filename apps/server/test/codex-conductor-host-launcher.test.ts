import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import ts from 'typescript';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { copyCodexConductorFixtureNode } from './helpers/codex-conductor-private-node.js';

const run = promisify(execFile);
const repository = new URL('../src/', import.meta.url);
const roots: string[] = [];
let base: string;
let fixtureNode: string;

const sentFixture = String.raw`
import {createHash} from 'node:crypto';
import {realpathSync,readFileSync,statSync} from 'node:fs';
import {launchCodexConductorHost} from './apps/server/dist/transports/codex-conductor-host-launcher.js';
const [root,mode,tmux]=process.argv.slice(2);
const sha=value=>createHash('sha256').update(value).digest('hex');
const canonicalPath=realpathSync(process.execPath);
const nodeVersion=process.versions.node;
const nodeSha256=mode==='image'?'3'.repeat(64):sha(readFileSync(canonicalPath));
const opened=statSync(canonicalPath,{bigint:true});
const allocation=statSync(root,{bigint:true});
const image={canonicalPath,nodeVersion,nodeSha256,device:String(opened.dev),inode:String(opened.ino),
  fingerprint:sha(JSON.stringify([canonicalPath,nodeSha256,nodeVersion]))};
const directory={path:root,device:String(allocation.dev),inode:String(allocation.ino),uid:Number(allocation.uid)};
const controllerKey=Buffer.alloc(32,41),answerKey=Buffer.alloc(32,76);
const retained=await launchCodexConductorHost({directory,image,hostProc:'/proc',
  descriptor:Buffer.from(JSON.stringify({schema:'rac-codex-conductor-host-bootstrap/v1',fixture:mode==='descriptor'?'refuse':'accept'})),
  controllerKey,answerKey,current:()=>true,
  environment:{RAC_HOST_REPOSITORY:new URL('.',import.meta.url).pathname.replace(/\/$/,''),
    RAC_HOST_NODE_BIN:canonicalPath,RAC_HOST_TMUX_DIR:tmux}});
console.log(JSON.stringify({retained:retained??null,keysErased:controllerKey.every(v=>v===0)&&answerKey.every(v=>v===0)}));
`;

// synthetic admission exercises only actual sealed transport and launches a harmless child after closure
const receiver = String.raw`
import {spawn} from 'node:child_process';
import {existsSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {attestCodexConductorControlPeer} from './codex-conductor-control-socket.js';
import {receiveCodexConductorBootstrap,consumeCodexConductorBootstrap} from './codex-conductor-bootstrap-channel.js';
export async function runCodexConductorHostBootstrapReceiver({socket,expected,caller,directory}){
  const signal=AbortSignal.timeout(12000);
  const peer=await attestCodexConductorControlPeer(socket,caller,signal);
  if(!peer)throw Error('invalid fixture caller');
  const schema=z.object({schema:z.literal('rac-codex-conductor-host-bootstrap/v1'),fixture:z.literal('accept')}).strict();
  const handoff=await receiveCodexConductorBootstrap({socket,peer,expected,signal,validateDescriptor:value=>schema.safeParse(value).success});
  if(!handoff)throw Error('invalid fixture descriptor');
  let controller,answer;
  if(!consumeCodexConductorBootstrap(handoff,({controllerKey,answerKey})=>{
    if(!controllerKey.equals(Buffer.alloc(32,41))||!answerKey.equals(Buffer.alloc(32,76)))throw Error('wrong synthetic keys');
    controller=controllerKey;answer=answerKey;
  })||!socket.closed||!socket.destroyed||!controller.every(v=>v===0)||!answer.every(v=>v===0))throw Error('fixture custody not closed');
  const child=spawn('/usr/bin/sleep',['35'],{stdio:'ignore'});
  const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
  await new Promise((resolve,reject)=>{child.once('error',reject);child.once('spawn',resolve);});
  writeFileSync(join(directory.path,'fixture-native.json'),JSON.stringify({pid:child.pid,bootstrapClosed:socket.closed,keysErased:true}),{flag:'wx',mode:0o600});
  const limit=Date.now()+22000;
  while(!existsSync(join(directory.path,'stop-fixture'))&&Date.now()<limit)await delay(20);
  if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
  await done;
}
`;

const absent = String.raw`
import {z} from 'zod';
export const startCodexConductorHostBootstrap=()=>z.string().safeParse('diagnostic only');
`;

// replace the checked socket with a different real inode before the launcher moves it
const replaceEndpoint = `
move_absent(root_fd,name,root_fd,'fixture-original.sock')
with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as rival:
    rival.bind('/proc/self/fd/%d/'%root_fd+name)
    other=os.stat(name,dir_fd=root_fd,follow_symlinks=False)
    publish('fixture-replacement.json',dict(device=str(other.st_dev),inode=str(other.st_ino)))
`;

// compile the actual transport with a fixed fixture entry rather than modifying the live package
async function stage(root: string, entryPresent: boolean, mutation?: 'socket' | 'launch') {
  const emitted = new Map<string, string>();
  const app: Record<string, string[]> = {};
  const entry = 'transports/codex-conductor-host-bootstrap.js';
  // stage the fixed fixture imports without changing live graph validation
  const emit = (name: string, closed = false, follow = true): void => {
    // only genuine local modules and the fixed synthetic entry belong to this stage
    if (emitted.has(name)) return;
    if (name.startsWith('../') || !name.endsWith('.js')) throw new Error('invalid staging import');
    let text = name === entry ? entryPresent ? receiver : absent : readFileSync(new URL(name.slice(0, -3) + '.ts', repository), 'utf8');
    // this fixture uses the unchanged closure machine with only its synthetic static graph
    if (name.endsWith('module-closure.js')) {
      const start = text.indexOf('const app:');
      const end = text.indexOf('const zod:', start);
      text = text.slice(0, start) + 'const app = ' + JSON.stringify(app) + ' as const;\n' + text.slice(end);
    }
    // force genuine inode replacement after the initial check and before the real atomic move
    if (name.endsWith('host-launcher.js') && mutation === 'socket') {
      const move = "        move_absent(root_fd,name,stage,'socket')";
      // fail at fixture setup if the exact checked move changes
      if (!text.includes(move)) throw new Error('fixture socket substitution point missing');
      // keep test-only setup out of the actual bounded tmux command
      text = text.replace(move, "        exec(open(root['path']+'/../swap.py').read())\n" + move);
    }
    // retain the actual child birth but falsify one independently checked kernel identity
    if (name.endsWith('host-launcher.js') && mutation === 'launch') {
      text = text.replace("    publish('child.json',dict(child=child_birth,fd=fd,hostLaunch=host_launch,hostRoot=host_root,caller=caller))", [
        "    host_root['inode']=str(int(host_root['inode'])+1)",
        "    publish('child.json',dict(child=child_birth,fd=fd,hostLaunch=host_launch,hostRoot=host_root,caller=caller))",
      ].join('\n'));
    }
    const { outputText } = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } });
    emitted.set(name, outputText);
    // generic holder is fingerprinted but never imported by the staged launch driver
    if (!follow) return;
    const edges = ts.createSourceFile(name, outputText, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS).statements.flatMap(node => {
      const edge = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : undefined;
      return edge && ts.isStringLiteral(edge) ? [edge.text] : [];
    });
    // only modules reachable from the fixture receiver belong to its sealed table
    if (closed) app[name] = [...new Set(edges)];
    // emit only real relative runtime imports rather than type edges
    for (const edge of edges) {
      // leave installed builtins and packages to the normal resolver
      if (edge.startsWith('./') || edge.startsWith('../')) emit(normalize(join(dirname(name), edge)), closed);
    }
  };
  emit(entry, true);
  emit('transports/codex-conductor-host-launcher.js');
  emit('transports/holder.js', false, false);
  // write only the collected test modules
  for (const [name, outputText] of emitted) {
    const destination = join(root, 'apps/server/dist', name);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(destination, outputText);
  }
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  await symlink(await realpath(new URL('../node_modules', import.meta.url)), join(root, 'apps/server/node_modules'));
  await writeFile(join(root, 'driver.mjs'), sentFixture);
}

// stage exact fixture closures beside an owned host image
beforeAll(async () => {
  base = await mkdtemp('/tmp/rac-persist-launch-');
  [fixtureNode] = await Promise.all([copyCodexConductorFixtureNode(join(base, 'node')), stage(join(base, 'yes'), true),
    stage(join(base, 'no'), false), stage(join(base, 'replace'), true, 'socket'), stage(join(base, 'wrong-root'), true, 'launch')]);
}, 10000);

// only inspect or remove the paths and tmux servers allocated by this suite
afterAll(async () => {
  for (const root of roots) await writeFile(join(root, 'launch/stop-fixture'), '').catch(() => undefined);
  if (base !== undefined) await rm(base, { recursive: true, force: true });
});

// read only an exact fixture receipt after the process had time to fsync its publication
async function observed(root: string, name: string) {
  let value: Record<string, unknown> | undefined;
  await vi.waitFor(async () => {
    value = JSON.parse(await readFile(join(root, 'launch', name), 'utf8'));
    expect(value).toBeDefined();
  }, { timeout: 4000, interval: 20 });
  return value!;
}

// own only this independently spawned RAC caller while the host supervisor runs separately
function caller(root: string, mode: string, staged: string, executable: string) {
  const child: ChildProcess = spawn(executable, [join(staged, 'driver.mjs'), join(root, 'launch'), mode, join(root, 'tmux')],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', bytes => { stdout += bytes; });
  child.stderr!.on('data', bytes => { stderr += bytes; });
  const done = once(child, 'exit');
  return { child, done, result: async () => {
    expect((await done)[0], stderr).toBe(0);
    return JSON.parse(stdout);
  } };
}

// retain the one launch directory until its actual owned terminal evidence arrives
async function fixture(mode: string) {
  const root = await mkdtemp(join(base, 'run-'));
  roots.push(root);
  await mkdir(join(root, 'launch'), { mode: 0o700 });
  await mkdir(join(root, 'tmux'), { mode: 0o700 });
  // an occupied rendezvous must stay untouched even with real sender credentials
  if (mode === 'occupied') await writeFile(join(root, 'launch/existing'), 'owned retained evidence');
  // the substitution helper is private to this fixture and outside the empty launch allocation
  if (mode === 'replacement') await writeFile(join(root, 'swap.py'), replaceEndpoint, { mode: 0o600, flag: 'wx' });
  let executable = fixtureNode;
  // use a real same-path private image whose full command exceeds the old launcher cap
  if (mode === 'sealed') {
    const images = join(root, 'private-node-images-'.padEnd(190, 'a'));
    await mkdir(images, { mode: 0o700 });
    executable = await copyCodexConductorFixtureNode(join(images, 'node'));
  }
  await run('/usr/bin/tmux', ['-f', '/dev/null', '-S', join(root, 'tmux/default'), 'new-session', '-d', '-s', 'fixture', 'sleep 60']);
  const stageName = mode === 'absent' ? 'no' : mode === 'replacement' ? 'replace' : mode === 'wrong-root' ? 'wrong-root' : 'yes';
  const rac = caller(root, mode, join(base, stageName), executable);
  const stopTmux = async () => { await run('/usr/bin/tmux', ['-S', join(root, 'tmux/default'), 'kill-server']).catch(() => undefined); };
  return { root, rac, stopTmux, finish: async () => {
    // this fixture-only file withdraws the owned harmless child, never a production PID
    await writeFile(join(root, 'launch/stop-fixture'), '');
    await stopTmux();
  } };
}

it('delivers from a long private Node path and the sealed owner survives RAC and the old preflight deadline', async () => {
  const f = await fixture('sealed');
  try {
    const result = await f.rac.result();
    expect(result).toMatchObject({ keysErased: true, retained: { delivery: { schema: 'rac-codex-conductor-bootstrap-delivery/v1' },
      owner: { pid: expect.any(Number), startTime: expect.any(String), bootId: expect.any(String) } } });
    const child = await observed(f.root, 'child.json');
    expect(child.child).toEqual(result.retained.owner);
    expect(child.hostLaunch).toEqual(result.retained.hostLaunch);
    expect(child.hostRoot).toEqual(result.retained.hostRoot);
    expect(child.nonce).toEqual(result.retained.delivery.nonce);
    const childProc = `/proc/${result.retained.owner.pid}`;
    const namespacePids = /^NSpid:[\t ]+([\d\t ]+)$/mu.exec(await readFile(join(childProc, 'status'), 'utf8'))?.[1]?.trim().split(/\s+/u);
    const actualExe = await stat(join(childProc, 'exe'), { bigint: true });
    const actualRoot = await stat(join(childProc, 'root'), { bigint: true });
    const names = ['pid', 'net', 'user', 'mnt'];
    expect(child.hostLaunch).toEqual({
      hostPid: result.retained.owner.pid, namespacePid: Number(namespacePids?.at(-1)), startTime: result.retained.owner.startTime,
      bootId: result.retained.owner.bootId, executable: { device: String(actualExe.dev), inode: String(actualExe.ino) },
      namespaces: Object.fromEntries(await Promise.all(names.map(async name => [name, await readlink(join(childProc, 'ns', name))]))),
    });
    expect(child.hostRoot).toEqual({ device: String(actualRoot.dev), inode: String(actualRoot.ino) });
    expect(await readdir(join(f.root, 'launch'))).not.toContain('bootstrap.sock');
    expect((await readdir(join(f.root, 'launch'))).some(name => /^\.bootstrap-retire-/u.test(name))).toBe(false);
    const fixtureNative = await observed(f.root, 'fixture-native.json');
    expect(fixtureNative).toEqual({ pid: expect.any(Number), bootstrapClosed: true, keysErased: true });
    expect(f.rac.child.exitCode).toBe(0);
    // the owned supervisor does not belong to the command's tmux server either
    await f.stopTmux();
    // exceed the old synthetic broker wait timeout while keeping the real owner and its fixture child
    await delay(15200);
    expect(existsSync(join(f.root, 'launch/terminal.json'))).toBe(false);
    expect(await lstat(`/proc/${result.retained.owner.pid}/stat`)).toBeDefined();
    expect(await lstat(`/proc/${fixtureNative.pid}/stat`)).toBeDefined();
  } finally {
    await f.finish();
  }
  expect(await observed(f.root, 'terminal.json')).toMatchObject({ code: 0 });
}, 35000);

it('never dispatches from an occupied rendezvous and still erases both keys', async () => {
  const f = await fixture('occupied');
  try {
    expect(await f.rac.result()).toEqual({ retained: null, keysErased: true });
    expect(await readdir(join(f.root, 'launch'))).toEqual(['existing']);
    expect(await readFile(join(f.root, 'launch/existing'), 'utf8')).toBe('owned retained evidence');
  } finally { await f.finish(); }
}, 8000);

it('does not unlink an unrelated socket inode replaced between check and retirement', async () => {
  const f = await fixture('replacement');
  try {
    expect(await f.rac.result()).toEqual({ retained: null, keysErased: true });
    // prove the actual socket substitution happened before accepting its terminal refusal
    const expected = await observed(f.root, 'fixture-replacement.json');
    const terminal = await observed(f.root, 'terminal.json');
    expect(terminal).toMatchObject({ child: null, code: null });
    const actual = await lstat(join(f.root, 'launch/bootstrap.sock'), { bigint: true });
    const original = await lstat(join(f.root, 'launch/fixture-original.sock'), { bigint: true });
    expect(actual.isSocket()).toBe(true);
    expect({ device: String(actual.dev), inode: String(actual.ino) }).toMatchObject({ device: expected.device, inode: expected.inode });
    expect(original.ino).not.toBe(actual.ino);
    expect(await readdir(join(f.root, 'launch'))).not.toContain('child.json');
  } finally { await f.finish(); }
}, 13000);

it.each(['absent', 'descriptor', 'image', 'wrong-root'])('does not start native work on refused %s', async mode => {
  const f = await fixture(mode);
  try {
    expect(await f.rac.result()).toEqual({ retained: null, keysErased: true });
    const terminal = await observed(f.root, 'terminal.json');
    if (mode === 'image') expect(terminal).toMatchObject({ child: null, code: null });
    else expect(terminal).toMatchObject({ child: { pid: expect.any(Number) }, code: 1 });
    expect(await readdir(join(f.root, 'launch'))).not.toContain('fixture-native.json');
  } finally { await f.finish(); }
}, 13000);
