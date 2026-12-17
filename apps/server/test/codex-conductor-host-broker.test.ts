import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { run } from '../src/tmux/command.js';
import { preflightCodexConductorHostBroker } from '../src/transports/codex-conductor-host-broker.js';

const actual = process.env.RAC_CODEX_CONDUCTOR_HOST_BROKER_LOCAL === '1';
const compose = process.env.RAC_CODEX_CONDUCTOR_HOST_BROKER_ACTUAL === '1';
const repository = fileURLToPath(new URL('../../..', import.meta.url));
const refused = 'Conductor host broker preflight unavailable';

// export only code from the actual compose node, never installed settings or another process file
const imageSource = String.raw`
import { createHash } from 'node:crypto';
import { constants, copyFileSync, readFileSync, statSync } from 'node:fs';
const source = '/proc/self/exe';
const stat = statSync(source);
if (!stat.isFile() || stat.size < 6 || stat.size > 536870912) throw new Error('fixture image unavailable');
copyFileSync(source,process.argv[1],constants.COPYFILE_EXCL);
const sha=createHash('sha256').update(readFileSync(source)).digest('hex');
console.log(JSON.stringify({sha,version:process.versions.node}));
`;

// do not let fixture shims replace the actual order of launch, attestation and load
const harness = String.raw`
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { readFile, lstat, rename, copyFile } from 'node:fs/promises';
const [dist, mode, selectors, hostProc]=process.argv.slice(1);
const {directory, image}=JSON.parse(selectors);
const from = file => import(dist+'/'+file+'.js');
const {run}=await import(dist+'/../tmux/command.js');
const {preflightCodexConductorHostBroker}=await from('codex-conductor-host-broker');
const {verifyCodexConductorHostNode}=await from('codex-conductor-host-node');
const {snapshotCodexConductorHostSelf}=await from('codex-conductor-host-self');
const {captureCodexConductorPeer}=await from('codex-conductor-peer');
const {CodexConductorHostCapture}=await from('codex-conductor-host-capture');
const local=hostProc==='/proc';
const environment=local?{RAC_HOST_TMUX_DIR:'/tmp',RAC_TMUX_BIN:'/usr/bin/tmux'}:
  {...process.env,RAC_HOST_NODE_BIN:image.canonicalPath};
const jobs=[];
const command=local?async (_tmux,args,_input,timeout)=>{
  const background=args[3]==='-b';
  let shell=args.at(-1).replaceAll('##','#');
  // change only the peer's expected checksum after the producer captured its own exact bytes
  if (background && mode==='payload') shell=shell.replace(/"loaderSha256":"[a-f0-9]{64}"/u,'"loaderSha256":"'+'0'.repeat(64)+'"');
  // the host must refuse this real connected caller when its selected birth is wrong
  if (background && mode==='caller') shell=shell.replace(/"hostPid":[1-9]\d*/u,'"hostPid":1');
  if (!background) return run('/bin/sh',['-c',shell],undefined,timeout);
  const child=spawn('/bin/sh',['-c','exec '+shell],{stdio:'ignore',env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'}});
  jobs.push(once(child,'exit'));
  await once(child,'spawn');
  return {code:0,stdout:'',stderr:''};
}:undefined;
const proof=await verifyCodexConductorHostNode(image.canonicalPath,[directory.path],
  {environment,command,expectedImage:image});
// replace the already admitted filepath with a different harmless elf before dispatch
if (mode==='image') {
  await rename(image.canonicalPath,image.canonicalPath+'.original');
  await copyFile('/bin/true',image.canonicalPath,constants.COPYFILE_EXCL);
}
const hostSelf=snapshotCodexConductorHostSelf(hostProc);
const hostCapture=local?undefined:new CodexConductorHostCapture({environment,verifyNode:async()=>proof});
const signal=new AbortController();
let peers=0, status;
try {
  const value=await preflightCodexConductorHostBroker({
    directory,image:{...image,...proof},
    environment,command,hostProc,signal:signal.signal,current:()=>true,
    peer:async (socket,birth)=>{
      peers++;
      const expected=mode==='birth'?{...birth,startTime:String(BigInt(birth.startTime)+1n)}:birth;
      const result=local?await captureCodexConductorPeer({clientSocketInode:socket.clientSocketInode,
        expectedHolderBirth:expected,expectedNetNamespace:hostSelf.namespaces.net}):await hostCapture.peer(socket,expected);
      if (mode==='abort') signal.abort();
      return result;
    },
  });
  status={value};
} catch (error) { status={error:error.message}; }
await Promise.all(jobs);
const terminal=JSON.parse(await readFile(directory.path+'/terminal.json','utf8'));
const stillExists=terminal.child===null?false:await lstat(hostProc+'/'+terminal.child.pid).then(()=>true,()=>false);
console.log(JSON.stringify({...status,terminal,stillExists,peers,hostPid:hostSelf.hostPid,localPid:process.pid,
  node:process.versions.node, imageVersion:proof.nodeVersion}));
`;

// allocate one owner-private image of this already-running fixture; neither destination is persistent
async function fixture(mode: string, remote: boolean) {
  const root = await mkdtemp(join(repository, '.data', 'rcb-'));
  const cache = await mkdtemp(join(homedir(), '.cache', 'rac-node-preflight-'));
  let launched = false;
  let observedRetired = false;
  try {
    const canonicalPath = join(cache, 'node');
    let nodeVersion = process.versions.node;
    let remoteSha: string | undefined;
    // the compose leg seals the exact current target image rather than the local test runner
    if (remote) {
      const source = await mkdtemp(join(repository, '.data', 'rcbs-'));
      try {
        const binary = join(source, 'node');
        const exported = await run('docker', ['compose', 'exec', '-T', 'remote-agent-console', 'node', '--input-type=module', '-e',
          imageSource, '--', binary], undefined, 8_000);
        expect(exported).toMatchObject({ code: 0, stderr: '' });
        const summary = JSON.parse(exported.stdout);
        nodeVersion = summary.version;
        remoteSha = summary.sha;
        await copyFile(binary, canonicalPath, constants.COPYFILE_EXCL);
      } finally {
        await rm(source, { recursive: true, force: true });
      }
    } else {
      await copyFile('/proc/self/exe', canonicalPath, constants.COPYFILE_EXCL);
    }
    // qualify a larger eligible image unchanged in behavior, not an upper version bound
    if (mode === 'size') {
      const entry = await lstat(canonicalPath);
      await truncate(canonicalPath, Math.max(entry.size, 128 * 1024 * 1024 + 1));
    }
    await chmod(canonicalPath, 0o500);
    const file = await lstat(canonicalPath, { bigint: true });
    const dir = await lstat(root, { bigint: true });
    const details = {
      directory: { path: root, device: String(dir.dev), inode: String(dir.ino), uid: Number(dir.uid) },
      image: { canonicalPath, nodeVersion, device: String(file.dev), inode: String(file.ino),
        nodeSha256: createHash('sha256').update(await readFile(canonicalPath)).digest('hex') },
    };
    // the copied target bytes must still match the direct source measurement
    if (remote) expect(details.image.nodeSha256).toBe(remoteSha);
    const dist = remote ? 'file:///workspace/apps/server/dist/transports' : new URL('../dist/transports/', import.meta.url).href.replace(/\/$/u, '');
    const args = ['--input-type=module', '-e', harness, '--', dist, mode, JSON.stringify(details), remote ? '/host-proc' : '/proc'];
    launched = true;
    const result = remote ? await run('docker', ['compose', 'exec', '-T', 'remote-agent-console', 'node', ...args], undefined, 36_000)
      : await run(process.execPath, args, undefined, 36_000);
    expect(result, result.stderr).toMatchObject({ code: 0, stderr: '' });
    expect(result.timedOut).toBeUndefined();
    const output = JSON.parse(result.stdout);
    expect(output.stillExists).toBe(false);
    observedRetired = true;
    // one retained private unused pathname is not a running listener or a live child
    if (output.terminal.child !== null) {
      const socketPath = join(root, 'preflight.sock');
      expect((await lstat(socketPath)).isSocket()).toBe(true);
      // the intentionally retained inode cannot still receive another caller
      const code = await new Promise<string | undefined>(resolve => {
        const socket = connect(socketPath);
        socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code));
        socket.once('connect', () => { socket.destroy(); resolve(undefined); });
      });
      expect(code).toBe('ECONNREFUSED');
    }
    return { output, sha: details.image.nodeSha256 };
  } finally {
    // clean only owned fixtures whose launches cannot still have an unknown outcome
    await rm(cache, { recursive: true, force: true });
    if (!launched || observedRetired) await rm(root, { recursive: true, force: true });
  }
}

describe('Codex Conductor host preload preflight', () => {
  // a refused allocation cannot dispatch any shell command or inspect a socket
  it('refuses unadmitted coordinates before launch', async () => {
    let calls = 0;
    // assertion considered uncalled unless the forbidden seam is reached
    const forbidden = async (): Promise<never> => { calls++; throw new Error('unexpected dispatch'); };
    await expect(preflightCodexConductorHostBroker({
      directory: { path: '/tmp', device: '1', inode: '1', uid: process.getuid!() },
      image: { canonicalPath: '/tmp/node', device: '1', inode: '1', nodeSha256: '0'.repeat(64), nodeVersion: '22.24.0', fingerprint: '0'.repeat(64) },
      hostProc: '/proc', environment: { RAC_HOST_TMUX_DIR: '/tmp' }, current: () => false, peer: forbidden, command: forbidden,
    })).rejects.toThrow(refused);
    expect(calls).toBe(0);
  });

  // a fresh lease cannot adopt an existing local allocation entry
  it('refuses a nonempty exact allocation without dispatching or creating files', async () => {
    const path = await mkdtemp(join(tmpdir(), 'rcb-nonempty-'));
    try {
      await writeFile(join(path, 'existing'), 'preserve', { mode: 0o600 });
      const info = await lstat(path, { bigint: true });
      const directory = { path, device: String(info.dev), inode: String(info.ino), uid: Number(info.uid) };
      const nodeImage = { canonicalPath: process.execPath, nodeSha256: '1'.repeat(64), nodeVersion: process.versions.node };
      const image = { ...nodeImage, device: '1', inode: '1', fingerprint: createHash('sha256')
        .update(JSON.stringify([nodeImage.canonicalPath, nodeImage.nodeSha256, nodeImage.nodeVersion])).digest('hex') };
      let calls = 0;
      // an unadopted allocation must not enter any host-side operation
      const forbidden = async (): Promise<never> => { calls++; throw new Error('unexpected dispatch'); };
      await expect(preflightCodexConductorHostBroker({ directory, image, hostProc: '/proc',
        environment: { RAC_HOST_TMUX_DIR: '/tmp' }, current: () => true, peer: forbidden, command: forbidden })).rejects.toThrow(refused);
      expect(calls).toBe(0);
      expect(await readdir(path)).toEqual(['existing']);
      expect(await readFile(join(path, 'existing'), 'utf8')).toBe('preserve');
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  });

  // prove physical reaping after a closed all-ESM preload without a holder start
  it.skipIf(!actual)('binds one actual local socket, authenticates sealed bytes, loads the graph, and reaps the child', async () => {
    const { output, sha } = await fixture('positive', false);
    expect(output).toMatchObject({ peers: 1, terminal: { code: 0 }, value: { schema: 'rac-codex-conductor-host-preflight/v1',
      parentHostPid: output.localPid, childPid: output.terminal.child.pid, nodeSha256: sha, manifestSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      retired: true } });
  }, 45_000);

  // a verifier-admitted elf above the old intermediate byte cap still preloads
  it.skipIf(!actual)('accepts an independently sealed image larger than 128 MiB', async () => {
    const { output, sha } = await fixture('size', false);
    expect(output).toMatchObject({ peers: 1, terminal: { code: 0 }, value: { nodeSha256: sha, retired: true } });
  }, 45_000);

  // use the actual configured read-only host pid view and tmux transport
  it.skipIf(!compose)('binds the real Compose caller to the sealed same-host child', async () => {
    const { output, sha } = await fixture('positive', true);
    expect(output.hostPid).not.toBe(output.localPid);
    expect(output.imageVersion).toBe(output.node);
    expect(output).toMatchObject({ peers: 1, terminal: { code: 0 }, value: { schema: 'rac-codex-conductor-host-preflight/v1',
      parentHostPid: output.hostPid, childPid: output.terminal.child.pid, nodeSha256: sha, retired: true } });
  }, 45_000);

  // a bad sealed image never reaches socket acceptance or child execution
  it.skipIf(!actual).each(['image', 'caller'])('does not execute or observe a peer with changed %s identity', async mode => {
    const { output } = await fixture(mode, false);
    expect(output).toMatchObject({ error: refused, peers: 0, terminal: { child: null, code: null } });
  }, 45_000);

  // observe exact child retirement when the parent withholds payload, and when the child rejects it
  it.skipIf(!actual).each(['birth', 'payload', 'abort'])('refuses %s and reaps the one actual child', async mode => {
    const { output } = await fixture(mode, false);
    expect(output).toMatchObject({ error: refused, peers: 1,
      terminal: { child: { pid: expect.any(Number) }, code: mode === 'payload' ? 2 : 1 } });
    expect(output).not.toHaveProperty('value');
  }, 45_000);
});
