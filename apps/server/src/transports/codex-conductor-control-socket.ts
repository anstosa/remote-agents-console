import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { connect, Server, Socket } from 'node:net';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import type { CodexConductorPeerProof } from './codex-conductor-channel.js';
import type { CodexServerRequest } from './codex.js';
import type { CodexConductorBirth } from './codex-conductor-containment.js';
import type { CodexConductorHostSelf } from './codex-conductor-host-self.js';
import { CodexConductorHolderControl, type CodexConductorControlAdmission, type CodexConductorLease, type CodexConductorQuestionProjection,
  type CodexConductorNativeSettlement, type CodexConductorSidecarAdmission, type CodexConductorSidecarMain } from './codex-conductor-holder-control.js';
import { captureCodexConductorPeer, snapshotCodexConductorSocket, takeCodexConductorHostedPeer, type CodexConductorHostedPeerWitness } from './codex-conductor-peer.js';
import { isObject } from './structured.js';
import { codexConductorSidecarFrame, codexConductorSidecarResult, type CodexConductorSidecarFrame, type CodexConductorSidecarResult } from './codex-conductor-sidecar-control.js';

const maximumInput = 4 * 1024 * 1024;
const maximumOutput = 12 * 1024 * 1024;
const maximumPeers = 16;
const bootstrapMs = 5000;
// prebind without libuv so a bind or listen failure cannot auto-unlink a name
const prebind = [
  'import os,socket,stat,sys',
  'root=os.fstat(4)',
  'assert stat.S_ISDIR(root.st_mode) and stat.S_IMODE(root.st_mode)==0o700 and root.st_uid==os.getuid()',
  'os.umask(0o177)',
  'listener=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)',
  'listener.bind("/proc/self/fd/4/controller.sock")',
  'listener.listen(128)',
  'fd=listener.detach()',
  'os.dup2(fd,5,inheritable=True) if fd!=5 else os.set_inheritable(5,True)',
  'os.close(fd) if fd!=5 else None',
  'os.set_inheritable(6,False)',
  'os.execve(6, ["node","--input-type=commonjs","-e",sys.argv[1]], {"NODE_CHANNEL_FD":"3","NODE_CHANNEL_SERIALIZATION_MODE":"json"})',
].join(';');
// this short-lived helper can transfer only a prebound fd and content-free inode evidence
const listenerBootstrap = `
const fs = require('node:fs');
const net = require('node:net');
const die = () => process.kill(process.pid, 'SIGKILL');
process.on('disconnect', die);
process.on('error', die);
setTimeout(die, 5000);
// do not adopt after the owning bootstrap channel disappears
if (!process.connected) die();
const path = '/proc/self/fd/4/controller.sock';
const fd = fs.readlinkSync('/proc/self/fd/5');
// the only transferable descriptor is the prebound unix socket
if (!fd.startsWith('socket:[') || !fd.endsWith(']')) die();
const server = net.createServer(socket => socket.destroy());
server.on('error', die);
// using listen by fd never gives libuv ownership of the public pathname
server.listen({fd:5,exclusive:true}, () => {
  const stat = fs.lstatSync(path, { bigint: true });
  // permissions must already be correct; never chmod through the path
  if (!stat.isSocket() || (stat.mode & 0o7777n) !== 0o600n || Number(stat.uid) !== process.getuid()) die();
  process.send({ dev: String(stat.dev), ino: String(stat.ino), socketIno: fd.slice(8,-1) }, server, error => {
    // do not retain a pathname owner if descriptor transfer failed
    if (error) die();
  });
});
`;

declare const controlPeerBrand: unique symbol;
export type CodexConductorControlPeer = CodexConductorPeerProof & Readonly<{ [controlPeerBrand]: never }>;
const hostPeers = new WeakMap<CodexConductorControlPeer, Readonly<{ socket: Socket; birth: CodexConductorBirth }>>();

/** attest the accepted endpoint against the factory's independently configured RAC birth */
export async function attestCodexConductorControlPeer(socket: Socket, expected: CodexConductorBirth, signal: AbortSignal,
  source?: CodexConductorHostSelf): Promise<CodexConductorControlPeer | undefined> {
  try {
    const task = `/proc/${expected.pid}`;
    const executable = statSync(`${task}/exe`, { bigint: true });
    const namespaces = (['pid', 'net', 'user', 'mnt'] as const).map(name => [name, readlinkSync(`${task}/ns/${name}`)] as const);
    // freeze the actual accepted task image and namespace objects before asynchronous attestation
    if (!executable.isFile() || source !== undefined && (source.hostPid !== expected.pid || source.startTime !== expected.startTime
        || source.bootId !== expected.bootId || source.executable.device !== String(executable.dev) || source.executable.inode !== String(executable.ino)
        || namespaces.some(([name, value]) => source.namespaces[name] !== value))) return undefined;
    const local = snapshotCodexConductorSocket(socket);
    const evidence = await captureCodexConductorPeer({ clientSocketInode: local.clientSocketInode,
      expectedHolderBirth: expected, expectedNetNamespace: local.netNamespace });
    // immediately recheck both concrete endpoint descriptors and the remote task
    const current = (): boolean => {
      try {
        const exact = evidence.holderBirth;
        const stat = readFileSync(`/proc/${exact.pid}/stat`, 'utf8');
        const end = stat.lastIndexOf(')');
        const fields = stat.slice(end + 2).trim().split(' ');
        const image = statSync(`${task}/exe`, { bigint: true });
        return !signal.aborted && local.stillCurrent() && end > 0
          && stat.slice(0, stat.indexOf(' ')) === String(exact.pid) && !['X', 'x', 'Z'].includes(fields[0]!)
          && fields[19] === exact.startTime && readlinkSync(`/proc/${exact.pid}/fd/${evidence.holderFd}`) === `socket:[${evidence.peerSocketInode}]`
          && image.isFile() && image.dev === executable.dev && image.ino === executable.ino
          && namespaces.every(([name, value]) => readlinkSync(`${task}/ns/${name}`) === value) && local.stillCurrent();
      } catch { return false; }
    };
    // attestation never claims a peer after descriptor or birth loss
    if (!current()) return undefined;
    const proof = Object.freeze({ current, revoked: signal }) as CodexConductorControlPeer;
    hostPeers.set(proof, { socket, birth: evidence.holderBirth });
    return proof;
  } catch { return undefined; }
}

// distinguish actual socket assurance from a caller-projected birth
export function readCodexConductorControlPeer(proof: CodexConductorControlPeer, socket?: Socket): CodexConductorBirth | undefined {
  const exact = hostPeers.get(proof);
  // do not reuse a legitimate witness on a different accepted descriptor
  return exact !== undefined && (socket === undefined || exact.socket === socket) && proof.current() ? exact.birth : undefined;
}

/** bind a sealed cross-namespace observation to the bootstrap channel's existing peer registry */
export function acceptCodexConductorHostedControlPeer(socket: Socket, witness: CodexConductorHostedPeerWitness): CodexConductorControlPeer | undefined {
  const binding = takeCodexConductorHostedPeer(socket, witness);
  // callers cannot replace the observed socket or the kernel-backed current check
  if (binding === undefined) return undefined;
  const proof = Object.freeze({ current: binding.current, revoked: binding.signal }) as CodexConductorControlPeer;
  hostPeers.set(proof, { socket, birth: binding.birth });
  return proof;
}

type Peer = { socket: Socket; connection: symbol; abort: AbortController; timer?: NodeJS.Timeout; proof?: CodexConductorPeerProof;
  sidecar?: Readonly<{ timer: NodeJS.Timeout; finish(): void }>;
  revoked?: () => void; lease?: CodexConductorLease; active: boolean; terminal?: true; hostPeer?: CodexConductorControlPeer };
export type CodexConductorControlAdmissionHooks = Readonly<{
  observe(peer: CodexConductorControlPeer, proof: CodexConductorControlAdmission): boolean;
  activate(peer: CodexConductorControlPeer, proof: CodexConductorControlAdmission): boolean;
  confirmEffects?(peer: CodexConductorControlPeer, proof: CodexConductorControlAdmission): boolean;
  detach(peer: CodexConductorControlPeer, proof: CodexConductorControlAdmission): boolean;
}>;
export type CodexConductorHostSidecarRequest = Readonly<{ frame: CodexConductorSidecarFrame; peer: CodexConductorControlPeer;
  proof: CodexConductorSidecarAdmission; main?: CodexConductorSidecarMain; current(): boolean }>;
export type CodexConductorControlSocketOptions = Readonly<{
  directory: string;
  control: CodexConductorHolderControl;
  /** attest the accepted kernel socket before any protocol input or output */
  attestPeer(socket: Socket, signal: AbortSignal): CodexConductorPeerProof | undefined | Promise<CodexConductorPeerProof | undefined>;
  /** bound peer attestation only, never an operator question or a native turn */
  peerMetadataMs?: number;
  /** recheck the exact peer predicate after local admission and before the final effect */
  writeNative(line: string, lease: CodexConductorLease, peerCurrent: () => boolean, observerRead?: CodexConductorControlAdmission): undefined;
  /** use only the actual accepted host peer and retained control source */
  controllerAdmission?: CodexConductorControlAdmissionHooks;
  // observation is separately authorized before any retained or live payload leaves the holder
  admitObservation(lease?: CodexConductorLease): boolean;
  // the trusted controller must reconcile durable effect and question journals first
  admitActivation(lease: CodexConductorLease, cut: number): boolean;
  /** consume only local opaque native correlation before any controller sees the observation */
  settleNative?(proof: CodexConductorNativeSettlement): boolean;
  /** trusted fixed actor router; the exact Head and actor own operation release */
  sidecar?(request: CodexConductorHostSidecarRequest): CodexConductorSidecarResult | undefined | Promise<CodexConductorSidecarResult | undefined>;
  /** persist the physical holder's held state after the terminal receipt window ends */
  terminalRefusal?(): undefined;
  confirmQuestion(request: CodexServerRequest, answer: unknown, lease: CodexConductorLease, projection: CodexConductorQuestionProjection): boolean;
  // revoke the matching gateway epoch synchronously before another peer may acquire
  revoke(lease: CodexConductorLease): undefined;
}>;
export type CodexConductorControlSocket = Readonly<{
  path: string;
  // exact filesystem identity from the independently verified imported listener
  endpoint: Readonly<{ dev: string; ino: string }>;
  observeNative(line: string): boolean;
  /** closes the fd; the private generation retains one stale pathname until separately authorized cleanup */
  close(): Promise<void>;
}>;

// accept only explicit fixed control envelope keys
function fields(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

// permit only finite holder-local replay positions
function cursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// close only an imported listening handle; its generation pathname is never unlinked
async function closeHandle(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(error => {
    // report close errors rather than treating a missing receipt as retirement
    if (error !== undefined) reject(error);
    else resolve();
  }));
}

// never retain connections accepted before the verified protocol is installed
function quarantine(socket: Socket): void {
  socket.destroy();
}

// establish that the exact public path reaches the received listening descriptor
async function probeHandle(server: Server, path: string): Promise<void> {
  const nonce = randomBytes(32);
  const peers = new Set<Socket>();
  const client = connect(path);
  await new Promise<void>((resolve, reject) => {
    // bound startup readiness rather than controller or model questions
    const timer = setTimeout(() => finish(new Error('Conductor control endpoint unavailable')), bootstrapMs);
    let settled = false;
    // close only the readiness sockets opened for the one-use probe
    const finish = (error?: Error): void => {
      // connection, timeout and client error may race
      if (settled) return;
      settled = true; clearTimeout(timer);
      server.off('connection', arrived);
      server.on('connection', quarantine);
      client.destroy();
      for (const socket of peers) socket.destroy();
      error === undefined ? resolve() : reject(error);
    };
    // use a random nonsecret probe, not the holder key or any controller payload
    const arrived = (socket: Socket): void => {
      // foreign connects during boot have no protocol or unbounded resources
      if (peers.size >= maximumPeers) { socket.destroy(); return; }
      peers.add(socket);
      let bytes: Buffer = Buffer.alloc(0);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => peers.delete(socket));
      socket.on('data', (chunk: Buffer) => {
        // reject oversized or foreign probe tokens without affecting the listener
        if (bytes.length + chunk.length > nonce.length) { socket.destroy(); return; }
        bytes = Buffer.concat([bytes, chunk]);
        // readiness requires the complete token on this exact kernel listener
        if (bytes.length === nonce.length) {
          // invalid connections cannot nominate a path
          if (bytes.equals(nonce)) finish();
          else socket.destroy();
        }
      });
    };
    server.off('connection', quarantine);
    server.on('connection', arrived);
    client.once('error', () => finish(new Error('Conductor control endpoint unavailable')));
    client.once('connect', () => client.write(nonce));
  });
}

// prove the one exact received socket inode cannot leak across an exec
function verifyCloseOnExec(socketIno: string): void {
  const matches = readdirSync('/proc/self/fd').filter(fd => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === `socket:[${socketIno}]`;
    } catch (error) {
      // the transient fd used to enumerate proc must not count as an adopted handle
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  });
  // an imported listener must retain exactly one active host descriptor
  if (matches.length !== 1) throw new Error('Conductor listener descriptor unavailable');
  const flags = /^flags:[\t ]+([0-7]+)$/mu.exec(readFileSync(`/proc/self/fdinfo/${matches[0]}`, 'utf8'))?.[1];
  // linux fdinfo flags expose the descriptor's actual close-on-exec bit
  if (flags === undefined || (parseInt(flags, 8) & 0o2000000) === 0) throw new Error('Conductor listener descriptor is inheritable');
}

// import a linux unix listener without acquiring an automatic pathname unlink
async function transferListener(parent: FileHandle): Promise<{ server: Server; dev: bigint; ino: bigint }> {
  // proc names the actual executing image even when a sealed memfd has no reopenable pathname
  const executable = await open('/proc/self/exe', constants.O_RDONLY | constants.O_NONBLOCK);
  let child: ReturnType<typeof spawn>;
  try {
    const actual = await executable.stat();
    const header = Buffer.alloc(4);
    // only this process's actual bounded elf can become the listener interpreter
    if (!actual.isFile() || actual.size < 4 || actual.size > 512 * 1024 * 1024
      || (await executable.read(header, 0, header.length, 0)).bytesRead !== header.length || !header.equals(Buffer.from([127, 69, 76, 70]))) throw new Error('Conductor listener executable unavailable');
    // fd five is reserved for the socket; fd six is closed atomically by elf execution
    child = spawn('/usr/bin/python3', ['-I', '-S', '-B', '-c', prebind, listenerBootstrap], {
      cwd: '/', env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc', parent.fd, 'ignore', executable.fd],
    });
  } catch (error) {
    await executable.close();
    throw error;
  }
  let received: Server | undefined;
  let accepting = true;
  let timer: NodeJS.Timeout | undefined;
  let status: NodeJS.Timeout | undefined;
  // retain terminal evidence even when the helper exits before sending a descriptor
  const terminated = new Promise<NodeJS.Signals | null>(resolve => {
    child.once('exit', (_, signal) => resolve(signal));
    child.once('error', () => {
      // failed spawn has no live helper to reap
      if (child.pid === undefined) resolve(null);
    });
  });
  const terminate = async (): Promise<NodeJS.Signals | null> => {
    // the exact helper exits by SIGKILL on channel eof and owns no pathname cleanup
    if (child.connected) child.disconnect();
    return await Promise.race([
      terminated,
      new Promise<never>((_, reject) => { status = setTimeout(() => reject(new Error('Conductor listener helper retirement unproved')), bootstrapMs * 2); }),
    ]).finally(() => clearTimeout(status));
  };
  try {
    const endpoint = await Promise.race([
      new Promise<{ dev: bigint; ino: bigint; socketIno: string }>((resolve, reject) => {
        child.once('message', (value: unknown, handle: unknown) => {
          // a descriptor delivered after a failed startup has no recipient
          if (!accepting) {
            if (handle instanceof Server) { handle.on('connection', quarantine); void closeHandle(handle).catch(() => undefined); }
            else if (handle instanceof Socket) handle.destroy();
            return;
          }
          // retain unexpected handles only long enough to close the exact fd
          if (handle instanceof Server) {
            received = handle;
            // the transferred descriptor starts listening before helper retirement
            received.on('connection', quarantine);
          }
          else if (handle instanceof Socket) handle.destroy();
          // an imported unix server must not carry a normal pathname binding
          if (received === undefined || !received.listening || received.address() !== null || !fields(value, ['dev', 'ino', 'socketIno'])
              || typeof value.dev !== 'string' || !/^\d{1,20}$/u.test(value.dev) || typeof value.ino !== 'string' || !/^\d{1,20}$/u.test(value.ino)
              || typeof value.socketIno !== 'string' || !/^\d{1,20}$/u.test(value.socketIno)) {
            reject(new Error('Conductor listener handle unavailable')); return;
          }
          resolve({ dev: BigInt(value.dev), ino: BigInt(value.ino), socketIno: value.socketIno });
        });
      }),
      terminated.then(() => { throw new Error('Conductor listener helper exited before transfer'); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Conductor listener transfer timed out')), bootstrapMs); }),
    ]);
    // do not use the handle until the prebinding helper is physically reaped
    if (await terminate() !== 'SIGKILL' || received === undefined) throw new Error('Conductor listener helper retirement unproved');
    verifyCloseOnExec(endpoint.socketIno);
    return { server: received, dev: endpoint.dev, ino: endpoint.ino };
  } catch (error) {
    accepting = false;
    // late delivered descriptors are closed only after the exact sender retires
    try { await terminate(); }
    finally {
      // an imported handle can be safely dropped without touching the pathname
      if (received !== undefined) await closeHandle(received).catch(() => undefined);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    await executable.close();
  }
}

/** authenticated socket transport only; process proof and durable authorization remain external */
export async function listenCodexConductorControl(options: CodexConductorControlSocketOptions): Promise<CodexConductorControlSocket> {
  const directory = options.directory;
  const attest = options.attestPeer;
  const admission = options.controllerAdmission;
  const peerMetadataMs = options.peerMetadataMs ?? bootstrapMs;
  // unsupported proof or unbounded metadata must not create a control listener
  if (typeof attest !== 'function' || !Number.isInteger(peerMetadataMs) || peerMetadataMs < 10 || peerMetadataMs > 30_000) {
    throw new Error('Conductor connected peer verifier unavailable');
  }
  // a socket is created only in a pre-existing private exact host-owned directory
  if (!isAbsolute(directory) || normalize(directory) !== directory || await realpath(directory) !== directory) throw new Error('Conductor control directory unavailable');
  const root = await lstat(directory, { bigint: true });
  const path = join(directory, 'controller.sock');
  // never chmod a borrowed directory or unlink a pre-existing holder endpoint
  if (!root.isDirectory() || (root.mode & 0o7777n) !== 0o700n || Number(root.uid) !== process.getuid?.() || Buffer.byteLength(path) > 100 || dirname(path) !== directory) throw new Error('Conductor control directory unavailable');
  try { await lstat(path); throw new Error('Conductor control endpoint exists'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const directoryFd = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let endpoint: Awaited<ReturnType<typeof transferListener>>;
  try {
    const pinned = await directoryFd.stat({ bigint: true });
    // only the checked private directory can become the helper's binding root
    if (pinned.dev !== root.dev || pinned.ino !== root.ino) throw new Error('Conductor control directory changed');
    endpoint = await transferListener(directoryFd);
  } finally {
    await directoryFd.close();
  }
  const server = endpoint.server;
  const peers = new Set<Peer>();
  const callbacks = new Map<number, CodexServerRequest>();
  let closed = false;
  let attestations = 0;
  let terminalPeer: Peer | undefined;

  // retire only this transport identity before permitting a replacement controller
  const drop = (peer: Peer): void => {
    // repeated close events must not revoke a successor or re-run external callbacks
    if (!peers.delete(peer)) return;
    clearTimeout(peer.timer);
    // a lost receipt expires only this local sidecar proof, not its possible physical effect
    if (peer.sidecar !== undefined) {
      clearTimeout(peer.sidecar.timer);
      peer.sidecar.finish();
      peer.sidecar = undefined;
    }
    // detach revocation before notifying the exact peer lifetime of its closure
    if (peer.revoked !== undefined) peer.proof?.revoked?.removeEventListener('abort', peer.revoked);
    peer.proof = undefined;
    try {
      // the protected path fences the actual writer before proving detach
      if (admission !== undefined) {
        const proof = options.control.disconnected(peer.connection);
        // a rejected candidate has no admitted epoch to detach
        if (peer.lease !== undefined && peer.hostPeer !== undefined && proof !== undefined) admission.detach(peer.hostPeer, proof);
      } else {
        // preexisting fixture transport revokes the gateway before releasing its writer
        if (peer.lease !== undefined) options.revoke(peer.lease);
        options.control.disconnected(peer.connection);
      }
    } catch { options.control.close(); }
    peer.socket.destroy();
    peer.abort.abort();
    // only the one terminal negative transaction can complete this physical holder transition
    if (terminalPeer === peer) {
      terminalPeer = undefined;
      options.control.close();
      try { options.terminalRefusal?.(); } catch { options.control.close(); }
    }
  };

  // retain only a positive proof for this still-live accepted descriptor
  const current = (peer: Peer): boolean => {
    const proof = peer.proof;
    // the external proof may synchronously revoke this peer during a check
    const alive = (): boolean => !closed && peers.has(peer) && !peer.socket.destroyed && !peer.abort.signal.aborted
      && proof !== undefined && peer.proof === proof && proof.revoked?.aborted !== true;
    try { return alive() && proof!.current() === true && alive(); }
    catch { return false; }
  };

  // policy cannot replace kernel proof or release stale disclosure during its callback
  const mayObserve = (peer: Peer): boolean => current(peer)
    && (admission !== undefined && peer.lease === undefined ? peer.hostPeer !== undefined : options.admitObservation(peer.lease) === true)
    && current(peer);

  // a backpressured or lost stream cannot silently discard protected native output
  const send = (peer: Peer, value: unknown): boolean => {
    try {
      // do not serialize protected frames for a peer without current disclosure authority
      if (!mayObserve(peer)) throw new Error('Conductor control output unavailable');
      const line = JSON.stringify(value) + '\n';
      // bounded replay and live output must fit the actual socket queue
      if (peer.socket.writableLength + Buffer.byteLength(line) > maximumOutput || !current(peer)) throw new Error('Conductor control output unavailable');
      peer.socket.write(line);
      return true;
    } catch { drop(peer); return false; }
  };

  // surface only exact still-open native questions independently of the replay cursor
  const questions = (lease: CodexConductorLease): readonly Readonly<{ sequence: number; request: CodexServerRequest }>[] => {
    const pending = new Set(options.control.pendingQuestions(lease));
    return [...callbacks].filter(([, request]) => pending.has(request)).map(([sequence, request]) => ({ sequence, request }));
  };

  // process one bounded envelope without asynchronous gaps around native writes
  const receive = (peer: Peer, value: unknown): boolean => {
    // no stale observer may read history or issue a request after its proof is revoked
    if (!mayObserve(peer)) return false;
    // controller fields are not capabilities until this exact socket authenticates
    if (peer.lease === undefined) {
      // one challenge binds the nonce and previously acknowledged replay cursor
      if (fields(value, ['type', 'nonce', 'after']) && value.type === 'challenge' && typeof value.nonce === 'string' && cursor(value.after)) {
        const challenge = options.control.challenge(peer.connection, value.nonce, value.after);
        return challenge !== undefined && send(peer, { type: 'challenge', challenge });
      }
      // a proof authenticates observation, never effects or operator consent
      if (fields(value, ['type', 'challengeId', 'mac']) && value.type === 'authenticate' && typeof value.challengeId === 'string' && typeof value.mac === 'string') {
        const attached = options.control.acquire(peer.connection, value.challengeId, value.mac);
        // authentication failures never expose native replay contents
        if (attached === undefined) return false;
        // admit the exact observer before any replay or native question leaves the socket
        if (admission !== undefined) {
          const proof = options.control.observerAdmission(attached.lease);
          if (peer.hostPeer === undefined || proof === undefined || admission.observe(peer.hostPeer, proof) !== true) return false;
        }
        peer.lease = attached.lease;
        return send(peer, { type: 'attached', epoch: attached.lease.epoch, cut: attached.cut, replay: attached.replay, questions: questions(attached.lease) });
      }
      return false;
    }
    const lease = peer.lease;
    // the physical writer may recheck this predicate after its own local admission
    const peerCurrent = (): boolean => current(peer) && peer.lease === lease;
    // recheck on the exact serialization-to-native boundary for every native write
    const write = (line: string, observerRead?: CodexConductorControlAdmission): undefined => {
      // a known lost peer never reaches the owning native writer
      if (!peerCurrent()) throw new Error('Conductor connected peer unavailable');
      return observerRead === undefined ? options.writeNative(line, lease, peerCurrent)
        : options.writeNative(line, lease, peerCurrent, observerRead);
    };
    // acknowledged bytes are distinct from external read-only reconciliation
    if (fields(value, ['type', 'sequence']) && value.type === 'ack' && cursor(value.sequence)) return options.control.acknowledge(lease, value.sequence);
    // catch-up freezes a newer cut when native output arrived during reconstruction
    if (fields(value, ['type', 'cut']) && value.type === 'catchup' && cursor(value.cut) && !peer.active) {
      const caught = options.control.catchUp(lease, value.cut);
      return caught !== undefined && send(peer, { type: 'catchup', ...caught, questions: questions(lease) });
    }
    // activation requires both the external journal gate and the exact fully read native cut
    if (fields(value, ['type', 'cut']) && value.type === 'activate' && cursor(value.cut) && !peer.active) {
      // admission can synchronously revoke this peer so the holder rechecks afterward
      if (admission === undefined) {
        if (options.admitActivation(lease, value.cut) !== true) return false;
      } else {
        const proof = options.control.activationAdmission(lease, value.cut);
        // the host independently verifies journals and spends this exact local activation evidence
        if (peer.hostPeer === undefined || proof === undefined || admission.activate(peer.hostPeer, proof) !== true) return false;
      }
      if (!peerCurrent() || !options.control.activate(lease, value.cut)) return false;
      peer.active = true;
      return send(peer, { type: 'active', epoch: lease.epoch });
    }
    // initial selection requires a separate positive host commit before the parent may expose productive tools
    if (fields(value, ['type', 'threadId']) && value.type === 'confirm-effects' && typeof value.threadId === 'string') {
      if (!peer.active || peer.terminal || peer.hostPeer === undefined || admission?.confirmEffects === undefined) return false;
      const proof = options.control.effectsAdmission(lease, value.threadId);
      if (proof === undefined || !admission.confirmEffects(peer.hostPeer, proof) || !peerCurrent()) return false;
      return send(peer, { type: 'effects-confirmed', epoch: lease.epoch, threadId: value.threadId });
    }
    // sidecars never share native rpc framing or admit an observer or fixture-only peer
    if (fields(value, ['type', 'frame']) && value.type === 'sidecar') {
      const callback = options.sidecar;
      const hostPeer = peer.hostPeer;
      const frame = codexConductorSidecarFrame(value.frame);
      if (!peer.active || peer.terminal || peer.sidecar !== undefined || admission === undefined || hostPeer === undefined
          || callback === undefined || frame === undefined) return false;
      const claim = options.control.claimSidecarAdmission(lease, frame);
      if (claim === undefined) return false;
      const pending = Object.freeze({ timer: setTimeout(() => drop(peer), peerMetadataMs), finish: claim.finish });
      peer.sidecar = pending;
      const current = () => peer.sidecar === pending && peer.active && !peer.terminal && peerCurrent() && claim.current();
      const receiveResult = (result: unknown): void => {
        // a stale async result cannot write to this old peer or a replacement controller
        if (!current()) return;
        const checked = codexConductorSidecarResult(frame, result);
        if (checked === undefined || !mayObserve(peer) || !current()) { drop(peer); return; }
        clearTimeout(pending.timer);
        claim.finish();
        peer.sidecar = undefined;
        send(peer, { type: 'sidecar-receipt', epoch: lease.epoch, sequence: frame.sequence, result: checked });
      };
      try {
        const result = callback(Object.freeze({ frame, peer: hostPeer, proof: claim.proof, current,
          ...(claim.main === undefined ? {} : { main: claim.main }) }));
        // preparation and metadata may await without holding any Head lock
        if (result instanceof Promise) void result.then(receiveResult).catch(() => drop(peer));
        else receiveResult(result);
        return peers.has(peer);
      } catch { drop(peer); return false; }
    }
    // observers may issue only the holder's narrow read methods until activation
    if (fields(value, ['type', 'line']) && value.type === 'rpc' && typeof value.line === 'string') return options.control.forward(lease, value.line, write);
    // a known pre-write capture failure receives only a fixed exact refresh error
    if (fields(value, ['type', 'sequence']) && value.type === 'refuse-refresh-terminal' && cursor(value.sequence)) {
      const request = callbacks.get(value.sequence);
      // old callbacks and user questions cannot be refused through this path
      if (request?.method !== 'thread/contextRefresh/request') return false;
      const claim = options.control.claimCallback(lease, request);
      if (claim === undefined) return false;
      // arm physical retirement before entering a write that may synchronously revoke this peer
      terminalPeer = peer;
      const sent = options.control.refuseRefresh(lease, claim, write);
      // an uncertain refusal never acknowledges or retries a possibly started native error
      if (!sent || !peers.has(peer)) { drop(peer); return false; }
      callbacks.delete(value.sequence);
      peer.terminal = true;
      peer.active = false;
      peer.socket.pause();
      options.control.close();
      try {
        // this sole content-free receipt uses physical proof, not withdrawn native-payload disclosure authority
        const line = JSON.stringify({ type: 'refresh-refused', epoch: lease.epoch, sequence: value.sequence }) + '\n';
        // keep the peer fd fully open until the controller reads the receipt and closes itself
        if (!current(peer) || peer.socket.writableLength + Buffer.byteLength(line) > maximumOutput || !peer.socket.writable) throw new Error('Conductor terminal receipt unavailable');
        peer.timer = setTimeout(() => drop(peer), peerMetadataMs);
        peer.socket.write(line, error => {
          // a lost receipt preserves the durable hold and cannot trigger another native error
          if (error != null) drop(peer);
        });
        return true;
      } catch { drop(peer); return false; }
    }
    // correlate callbacks by an actually observed frame rather than a caller-supplied request object
    if (fields(value, ['type', 'sequence', 'result']) && (value.type === 'result' || value.type === 'answer') && cursor(value.sequence)) {
      const request = callbacks.get(value.sequence);
      const claim = request === undefined ? undefined : options.control.claimCallback(lease, request);
      // a replayed or pre-cut non-question callback cannot acquire a fresh claim
      if (claim === undefined) return false;
      const sent = value.type === 'answer'
        // a revoked peer may not spend an operator permit or advance the native writer
        ? options.control.replyToQuestion(lease, claim, value.result, (request, answer, projection) => peerCurrent() && options.confirmQuestion(request, answer, lease, projection) === true && peerCurrent(), write)
        : options.control.reply(lease, claim, value.result, write);
      // an attempted callback is never retried on transport ambiguity
      if (sent) callbacks.delete(value.sequence);
      return sent;
    }
    // release this controller only; the independently owned native process stays alive
    if (fields(value, ['type']) && value.type === 'release') { drop(peer); return true; }
    return false;
  };

  // attach the bounded frame reader only after the exact paused peer has been attested
  const resumePeer = (peer: Peer): void => {
    const socket = peer.socket;
    let parts: Buffer[] = [];
    let bufferedBytes = 0;
    // frame bytes before utf8 decoding so split multibyte characters stay exact
    socket.on('data', chunk => {
      let offset = 0;
      // process each complete frame and retain only the bounded final fragment
      while (offset < chunk.length) {
        // a stale peer cannot accumulate or parse more input, even in a coalesced chunk
        if (!current(peer)) { drop(peer); return; }
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.length : newline;
        const fragment = chunk.subarray(offset, end);
        bufferedBytes += fragment.length;
        // bound bytes and fragmented allocation overhead independently
        if (bufferedBytes > maximumInput || parts.length >= 65536) { drop(peer); return; }
        parts.push(fragment);
        // an incomplete frame cannot authorize any operation
        if (newline === -1) return;
        try {
          const bytes = Buffer.concat(parts, bufferedBytes);
          const line = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          const value: unknown = JSON.parse(line);
          // malformed or unauthorized frames retire this exact socket
          if (!receive(peer, value)) { drop(peer); return; }
          // a terminal peer cannot submit buffered follow-up requests while its receipt is pending
          if (peer.terminal) return;
        } catch { drop(peer); return; }
        parts = []; bufferedBytes = 0;
        offset = newline + 1;
      }
    });
    socket.resume();
  };

  // hold the accepted descriptor paused while its external kernel proof is established
  const connected = (socket: Socket): void => {
    // a flood or unsupported pause behavior cannot read input or evict the current controller
    if (closed || peers.size >= maximumPeers || attestations >= maximumPeers
      || !socket.isPaused() || socket.bytesRead !== 0 || socket.readableLength !== 0) { socket.destroy(); return; }
    const peer: Peer = { socket, connection: Symbol('Conductor control socket'), abort: new AbortController(), active: false };
    peers.add(peer);
    attestations += 1;
    const deadline = performance.now() + peerMetadataMs;
    peer.timer = setTimeout(() => drop(peer), peerMetadataMs);
    socket.once('error', () => drop(peer));
    socket.once('close', () => drop(peer));
    // verifier I/O may inspect the kernel but may not read from or write to this socket
    void Promise.resolve().then(() => peers.has(peer) && performance.now() < deadline ? attest.call(options, socket, peer.abort.signal) : undefined).then(proof => {
      // a failed, expired, or late proof cannot start receiving or disclose anything
      if (!peers.has(peer) || closed || performance.now() >= deadline || proof == null || typeof proof !== 'object'
        || typeof proof.current !== 'function' || proof.revoked !== undefined && !(proof.revoked instanceof AbortSignal)
        || !socket.isPaused() || socket.bytesRead !== 0 || socket.readableLength !== 0 || socket.bytesWritten !== 0) { drop(peer); return; }
      peer.proof = Object.freeze({ current: proof.current.bind(proof), revoked: proof.revoked });
      // protected listeners accept only positively identified peers bound to this exact accepted fd
      if (admission !== undefined) {
        const verified = proof as CodexConductorControlPeer;
        if (hostPeers.get(verified)?.socket !== socket) { drop(peer); return; }
        peer.hostPeer = verified;
      }
      peer.revoked = () => drop(peer);
      peer.proof.revoked?.addEventListener('abort', peer.revoked, { once: true });
      // observe already-revoked or reentrantly dropped proof before resuming the socket
      if (!current(peer) || performance.now() >= deadline) { drop(peer); return; }
      clearTimeout(peer.timer);
      resumePeer(peer);
    }).catch(() => drop(peer)).finally(() => {
      // timed-out work holds its verifier slot until it actually settles
      attestations -= 1;
    });
  };
  // a listener failure revokes all current transport authority without answering anything
  server.on('error', () => {
    options.control.close();
    for (const peer of [...peers]) drop(peer);
  });
  try {
    // a pinned inode is necessary but actual connection to the adopted handle is also required
    await probeHandle(server, path);
    const currentEndpoint = await lstat(path, { bigint: true });
    const currentRoot = await lstat(directory, { bigint: true });
    // the private directory or endpoint cannot be substituted during bootstrap
    if (!currentEndpoint.isSocket() || (currentEndpoint.mode & 0o7777n) !== 0o600n || currentEndpoint.uid !== root.uid
        || currentEndpoint.dev !== endpoint.dev || currentEndpoint.ino !== endpoint.ino
        || currentRoot.dev !== root.dev || currentRoot.ino !== root.ino) throw new Error('Conductor control endpoint changed');
    const pause = Object.getOwnPropertyDescriptor(server, 'pauseOnConnect');
    // ipc reconstructs a default server, so require and restore node's accept-time pause switch
    if (typeof pause?.value !== 'boolean' || pause.writable !== true) throw new Error('Conductor paused listener unavailable');
    (server as Server & { pauseOnConnect: boolean }).pauseOnConnect = true;
    server.off('connection', quarantine);
    server.on('connection', connected);
    return { path, endpoint: Object.freeze({ dev: String(endpoint.dev), ino: String(endpoint.ino) }),
      // only the trusted child's stdio reader may call this non-wire method
      observeNative: line => {
        // no new frames may be admitted after holder transport shutdown
        if (closed) return false;
        // the head is already held and no native payload or new lease may escape during this bounded terminal receipt
        if (terminalPeer !== undefined) return true;
        const observed = options.control.observeNative(line);
        // malformed child output freezes every controller instead of adopting partial state
        if (observed === undefined) { options.control.close(); for (const peer of [...peers]) drop(peer); return false; }
        try {
          // a failed durable settlement retains the write and prevents later native frames from releasing work
          if (observed.settlement !== undefined && options.settleNative !== undefined && options.settleNative(observed.settlement) !== true) throw new Error('Conductor native settlement refused');
        } catch { options.control.close(); for (const peer of [...peers]) drop(peer); return false; }
        const message = JSON.parse(line) as Record<string, unknown>;
        const params = isObject(message.params) ? message.params : undefined;
        // only the holder can verify an exact withdrawal before the reply was attempted
        if (observed.cancelledToolSequence !== undefined) callbacks.delete(observed.cancelledToolSequence);
        // cancelled callbacks cannot accumulate through a long-lived holder
        for (const [sequence, request] of callbacks) {
          const binding = isObject(request.params) ? request.params : undefined;
          const terminal = message.method === 'turn/completed' && isObject(params?.turn) ? params.turn : undefined;
          // generic resolution is question-only; terminal turns retire transport handles, not durable grants
          if (message.method === 'serverRequest/resolved' && request.method === 'item/tool/requestUserInput'
            && params?.threadId === binding?.threadId && params?.requestId === request.id
            || terminal !== undefined && terminal.id === binding?.turnId && params?.threadId === binding?.threadId) callbacks.delete(sequence);
        }
        // only pending callback objects from this exact native stream are indexed
        if (observed.request !== undefined) {
          // callback retention is bounded independently of ordinary streaming output
          if (callbacks.size >= 32) { options.control.close(); for (const peer of [...peers]) drop(peer); return false; }
          callbacks.set(observed.frame.sequence, observed.request);
        }
        // only active writers receive live offers; observers explicitly catch up to a frozen cut
        for (const peer of peers) {
          // retired observations cannot advance the old peer's offered cursor
          if (peer.proof !== undefined && !current(peer)) { drop(peer); continue; }
          // holder object identity verifies the consecutive offer before socket delivery
          if (peer.active && peer.lease !== undefined && options.control.offer(peer.lease, observed.frame)) send(peer, { type: 'frame', ...observed.frame });
        }
        return true;
      },
      // stop this endpoint without stopping a retained child or unlinking another holder
      close: async () => {
        // the endpoint has a single terminal transition
        if (closed) return;
        closed = true;
        for (const peer of [...peers]) drop(peer);
        options.control.close();
        // leave one stale socket inode in the retained generation directory
        await closeHandle(server);
      }
    };
  } catch {
    closed = true;
    for (const peer of [...peers]) drop(peer);
    options.control.close();
    await closeHandle(server).catch(() => undefined);
    throw new Error('Conductor control listener unavailable');
  }
}
