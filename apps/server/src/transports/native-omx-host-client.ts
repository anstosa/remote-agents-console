import { lstat, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { nativeOmxOwnerKey, type NativeOmxHolderControl } from '../adapters/native-omx-launch.js';
import { readNativeOmxTerminalOwner, retireNativeOmxTerminalOwner, type NativeOmxTerminalOwner } from './native-omx-durable-owner.js';
import { nativeOmxPublicOwnerProofSchema, nativeOmxCloseReceiptSchema, nativeOmxControlStatusSchema } from './native-omx-control.js';

const identifier = z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/u);
const processIdentity = z.object({ pid: z.number().int().safe().min(2), startTime: z.string().regex(/^linux:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:\d{1,32}$/u) }).strict();
const statusResponse = z.object({
  version: z.literal(1), ok: z.literal(true),
  status: z.object({
    version: z.literal(1), launchId: identifier,
    supervisor: processIdentity, control: nativeOmxControlStatusSchema,
  }).strict(),
}).strict();
const closeResponse = z.object({ version: z.literal(1), ok: z.literal(true), close: nativeOmxCloseReceiptSchema }).strict();
const exactPath = z.string().min(1).max(4096).refine(isAbsolute);
const artifactDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const holderControl = z.object({
  socket: z.string(), ownerDirectory: z.string(), launchId: identifier, ownerInstanceId: identifier,
  qualification: z.object({
    artifacts: z.object({
      launcher: z.object({ root: exactPath, entrypoint: exactPath, expectedDigest: artifactDigest }).strict(),
      plugin: z.object({ root: exactPath, expectedDigest: artifactDigest }).strict(),
    }).strict(),
    codexProgram: exactPath, codexExecutableDigest: z.string().regex(/^[a-f0-9]{64}$/u), canonicalCwd: exactPath, canonicalCodexHome: exactPath,
  }).strict(),
  ownerDirectoryIdentity: z.object({
    device: z.string().regex(/^\d{1,40}$/u), inode: z.string().regex(/^\d{1,40}$/u), uid: z.number().int().safe().nonnegative(),
  }).strict().optional(),
  controlSocketIdentity: z.object({ device: z.string().regex(/^\d{1,40}$/u), inode: z.string().regex(/^\d{1,40}$/u) }).strict().optional(),
  ownerProof: nativeOmxPublicOwnerProofSchema.optional(),
  selectedThreadId: identifier.optional(),
}).strict();
const maximumFrame = 64 * 1024;

// bind a persisted control reference to the exact existing holder location
export function validNativeOmxHolderControl(value: unknown, agentId: string, socket: string): value is NativeOmxHolderControl {
  const parsed = holderControl.safeParse(value);
  // an arbitrary private socket is never a selector for another holder
  if (!parsed.success || !identifier.safeParse(agentId).success || agentId === '.' || agentId === '..' || !isAbsolute(socket)) return false;
  const directory = join(dirname(socket), nativeOmxOwnerKey(agentId, parsed.data.launchId, parsed.data.ownerInstanceId));
  return (parsed.data.ownerProof === undefined && parsed.data.selectedThreadId === undefined && parsed.data.ownerDirectoryIdentity === undefined && parsed.data.controlSocketIdentity === undefined
    || parsed.data.ownerProof !== undefined && parsed.data.ownerDirectoryIdentity !== undefined && parsed.data.controlSocketIdentity !== undefined
      && parsed.data.ownerProof.ownerInstanceId === parsed.data.ownerInstanceId
      && parsed.data.ownerProof.canonicalCwd === parsed.data.qualification.canonicalCwd
      && parsed.data.ownerProof.canonicalCodexHome === parsed.data.qualification.canonicalCodexHome
      && parsed.data.ownerProof.pluginDistributionDigest === parsed.data.qualification.artifacts.plugin.expectedDigest
      && parsed.data.ownerProof.appServer.executableDigest === parsed.data.qualification.codexExecutableDigest)
    && socket === join(dirname(socket), agentId + '.sock') && parsed.data.ownerDirectory === directory
    && parsed.data.socket === join(directory, 'control.sock') && Buffer.byteLength(parsed.data.socket) <= 107;
}

// inspect the private socket and directory before any control write
async function socketIdentity(ref: NativeOmxHolderControl) {
  const [directory, socket, canonicalDirectory, canonicalSocket] = await Promise.all([
    lstat(ref.ownerDirectory, { bigint: true }), lstat(ref.socket, { bigint: true }), realpath(ref.ownerDirectory), realpath(ref.socket),
  ]);
  const uid = process.getuid?.();
  // refuse aliases, symlinks and non-private or other-user endpoints
  if (uid === undefined || canonicalDirectory !== ref.ownerDirectory || canonicalSocket !== ref.socket
    || !directory.isDirectory() || directory.uid !== BigInt(uid) || (directory.mode & 0o777n) !== 0o700n
    || !socket.isSocket() || socket.uid !== BigInt(uid) || (socket.mode & 0o777n) !== 0o600n) throw new Error('native OMX private endpoint unavailable');
  const retained = ref.ownerDirectoryIdentity;
  // a live persisted holder cannot be replaced by a same-path directory
  if (retained !== undefined && (retained.device !== String(directory.dev) || retained.inode !== String(directory.ino)
    || retained.uid !== uid)) throw new Error('native OMX owner directory changed');
  const retainedSocket = ref.controlSocketIdentity;
  // an old retained holder cannot adopt a replacement control socket at the same path
  if (retainedSocket !== undefined && (retainedSocket.device !== String(socket.dev) || retainedSocket.inode !== String(socket.ino))) {
    throw new Error('native OMX control socket changed');
  }
  return { directory: [directory.dev, directory.ino], socket: [socket.dev, socket.ino], uid };
}

// compare the two exact immutable directory/socket identities
function sameEndpoint(left: Awaited<ReturnType<typeof socketIdentity>>, right: Awaited<ReturnType<typeof socketIdentity>>): boolean {
  return left.directory.every((value, index) => value === right.directory[index])
    && left.socket.every((value, index) => value === right.socket[index]);
}

// exchange one bounded private control frame without using a shell or a generic RPC
async function request(ref: NativeOmxHolderControl, request: object, expected: Awaited<ReturnType<typeof socketIdentity>>): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(ref.socket);
    let bytes = Buffer.alloc(0);
    let done = false;
    // close the exact connection on success or refusal
    const finish = (error?: Error, result?: unknown) => {
      // a late socket event cannot replace the first result
      if (done) return;
      done = true;
      socket.destroy();
      // report only a bounded fixed category, never a private payload
      if (error !== undefined) reject(error);
      else resolve(result);
    };
    socket.setTimeout(60_000);
    socket.once('timeout', () => finish(new Error('native OMX control response timed out')));
    socket.once('error', () => finish(new Error('native OMX control socket failed')));
    socket.once('close', () => finish(new Error('native OMX control response missing')));
    socket.once('connect', () => {
      void socketIdentity(ref).then(current => {
        // revalidate the selected socket after connecting and before writing authority
        if (!sameEndpoint(expected, current)) throw new Error('native OMX endpoint changed');
        socket.write(JSON.stringify(request) + '\n');
      }).catch(() => finish(new Error('native OMX endpoint changed')));
    });
    socket.on('data', (chunk: Buffer) => {
      // both malformed multi-frame and enormous responses fail closed
      if (bytes.length + chunk.length > maximumFrame) { finish(new Error('native OMX control response too large')); return; }
      bytes = Buffer.concat([bytes, chunk]);
    });
    socket.once('end', () => {
      const newline = bytes.indexOf(10);
      // the server must terminate exactly one frame, including across chunk boundaries
      if (newline < 0 || newline !== bytes.length - 1) { finish(new Error('native OMX control response invalid')); return; }
      try { finish(undefined, JSON.parse(bytes.subarray(0, newline).toString('utf8'))); }
      catch { finish(new Error('native OMX control response invalid')); }
    });
  });
}

// read the exact existing owner without allowing a caller to choose an unrelated socket
async function selectedOwner(ref: NativeOmxHolderControl, endpoint: Awaited<ReturnType<typeof socketIdentity>>) {
  const response = statusResponse.safeParse(await request(ref, { version: 1, action: 'status' }, endpoint));
  // require a selected, proved public owner; never assume a wrapper pid is native ownership
  if (!response.success || response.data.status.launchId !== ref.launchId) throw new Error('native OMX owner status unavailable');
  const { supervisor, control } = response.data.status;
  const parsed = nativeOmxPublicOwnerProofSchema.safeParse(control.proof);
  // correlate the immutable owner with the exact host supervisor; the bridge independently proved the child
  if (!parsed.success || parsed.data.ownerInstanceId !== ref.ownerInstanceId
    || supervisor.pid !== parsed.data.launcher.pid || supervisor.startTime !== parsed.data.launcher.startTime
    || parsed.data.canonicalCwd !== ref.qualification.canonicalCwd
    || parsed.data.canonicalCodexHome !== ref.qualification.canonicalCodexHome
    || parsed.data.pluginDistributionDigest !== ref.qualification.artifacts.plugin.expectedDigest
    || parsed.data.appServer.executableDigest !== ref.qualification.codexExecutableDigest) {
    throw new Error('native OMX owner identity unproved');
  }
  const retained = nativeOmxPublicOwnerProofSchema.safeParse(ref.ownerProof);
  // a retained proof must remain byte-for-byte identical after closed-schema normalization
  if (ref.ownerProof !== undefined && (!retained.success || JSON.stringify(retained.data) !== JSON.stringify(parsed.data)
    || control.selectedThreadId !== ref.selectedThreadId)) throw new Error('native OMX retained owner changed');
  return { proof: parsed.data, control, supervisor };
}

// prove the exact admitted root and native selection on the private control endpoint
export async function readNativeOmxReady(ref: NativeOmxHolderControl, expectedThreadId?: string) {
  const endpoint = await socketIdentity(ref);
  const owner = await selectedOwner(ref, endpoint);
  // readiness belongs to the actual completed hook and matching selected public thread
  if (owner.control.phase !== 'ready' || owner.control.selectedThreadId === undefined
    || expectedThreadId !== undefined && owner.control.selectedThreadId !== expectedThreadId) {
    throw new Error('native OMX selected thread unproved');
  }
    // retain the exact directory identity for future holder stops and recovery
  const control = { ...ref, ownerProof: owner.proof, selectedThreadId: owner.control.selectedThreadId,
    ownerDirectoryIdentity: { device: String(endpoint.directory[0]), inode: String(endpoint.directory[1]), uid: endpoint.uid },
    controlSocketIdentity: { device: String(endpoint.socket[0]), inode: String(endpoint.socket[1]) } };
  return { proof: owner.proof, threadId: owner.control.selectedThreadId, sequence: owner.control.lastSequence, control };
}

// stop the exact native owner only through its authoritative supervisor receipt
async function requestNativeOmxTermination(ref: NativeOmxHolderControl): Promise<z.infer<typeof nativeOmxCloseReceiptSchema>> {
  const endpoint = await socketIdentity(ref);
  const { proof, control } = await selectedOwner(ref, endpoint);
  // only the already proved owner can authorize the exact binding close
  if (control.phase !== 'ready' && control.phase !== 'prepared' && control.phase !== 'initialized' && control.phase !== 'ready-pending') {
    throw new Error('native OMX owner identity unproved');
  }
  const selector = {
    launchId: ref.launchId, ownerInstanceId: ref.ownerInstanceId, bindingId: proof.bindingId,
    bindingGeneration: proof.bindingGeneration, rootId: proof.rootId, launcher: proof.launcher,
  };
  const receipt = closeResponse.safeParse(await request(ref, { version: 1, action: 'terminate', selector }, endpoint));
  // never fall back to generic signalling after an uncertain or mismatched result
  if (!receipt.success || receipt.data.close.bindingId !== proof.bindingId
    || receipt.data.close.bindingGeneration !== proof.bindingGeneration || receipt.data.close.rootId !== proof.rootId
    || receipt.data.close.mode !== 'terminate' || receipt.data.close.appServer !== 'exited'
    || receipt.data.close.binding !== 'finalized' || receipt.data.close.stateFlushed !== true) throw new Error('native OMX termination unproved');
  return receipt.data.close;
}


// recover the exact previously finalized receipt, never an unverified same-path record
// construct the exact retained terminal selector without accepting any alternate path
function terminalSelector(ref: NativeOmxHolderControl) {
  const identity = ref.ownerDirectoryIdentity;
  const expectedProof = nativeOmxPublicOwnerProofSchema.safeParse(ref.ownerProof);
  // a pathname or launch correlation alone is not retained process authority
  if (identity === undefined || !expectedProof.success) return undefined;
  return {
    identity: { path: ref.ownerDirectory, dev: BigInt(identity.device), ino: BigInt(identity.inode), uid: identity.uid },
    matches: (record: NativeOmxTerminalOwner) => record.launchId === ref.launchId && record.ownerInstanceId === ref.ownerInstanceId
      && record.selectedThreadId === ref.selectedThreadId
      && JSON.stringify(record.publicProof) === JSON.stringify(expectedProof.data),
  };
}

// recover the exact terminal record only through its retained identity
async function terminalOwner(ref: NativeOmxHolderControl): Promise<NativeOmxTerminalOwner | undefined> {
  const selector = terminalSelector(ref);
  return selector === undefined ? undefined : await readNativeOmxTerminalOwner(selector.identity, selector.matches);
}

// retire the verified terminal record after successful exact generic holder closure
export async function retireNativeOmxHolder(ref: NativeOmxHolderControl): Promise<void> {
  const selector = terminalSelector(ref);
  // an incomplete retained reference never authorizes filesystem cleanup
  if (selector !== undefined) await retireNativeOmxTerminalOwner(selector.identity, selector.matches,
    ref.controlSocketIdentity === undefined ? undefined : { device: BigInt(ref.controlSocketIdentity.device), inode: BigInt(ref.controlSocketIdentity.inode) });
}

// a retry may use only the same already-persisted terminal receipt
export async function terminateNativeOmxHolder(ref: NativeOmxHolderControl): Promise<z.infer<typeof nativeOmxCloseReceiptSchema>> {
  const finalized = await terminalOwner(ref);
  // an exact authoritative terminal receipt makes the operation idempotent
  if (finalized !== undefined) return finalized.close;
  try {
    return await requestNativeOmxTermination(ref);
  } catch (error) {
    const recovered = await terminalOwner(ref);
    // a vanished socket is not exit proof unless the exact terminal record was committed
    if (recovered !== undefined) return recovered.close;
    throw error;
  }
}
