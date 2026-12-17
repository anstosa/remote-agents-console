import { createHash, timingSafeEqual } from 'node:crypto';
import { opendirSync, readlinkSync } from 'node:fs';
import { Socket } from 'node:net';
import { readCodexConductorControlPeer, type CodexConductorControlPeer } from './codex-conductor-control-socket.js';
import { snapshotCodexConductorSocket } from './codex-conductor-peer.js';

const descriptorLimit = 1152 * 1024;
const keyLength = 32;
const keyFrameLength = keyLength * 2;
const metadataDefault = 5_000;
const nonce = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digest = /^[a-f0-9]{64}$/u;
const descriptorSchemas = new Set(['rac-codex-conductor-host-bootstrap/v1', 'rac-codex-conductor-host-metadata/v1']);
const receiptSchema = 'rac-codex-conductor-bootstrap-delivery/v1';
const unavailable = 'Conductor private bootstrap exchange unavailable';

type Descriptor = Readonly<Record<string, unknown>>;
export type CodexConductorBootstrapExchangeIdentity = Readonly<{ nonce: string; descriptorSha256: string }>;
export type CodexConductorBootstrapDelivery = Readonly<CodexConductorBootstrapExchangeIdentity & { schema: typeof receiptSchema }>;
export type CodexConductorBootstrapRecipient = Readonly<{
  /** exclusive ownership of an already connected socket; no retained payload readers */
  socket: Socket;
  peer: CodexConductorControlPeer;
  expected: CodexConductorBootstrapExchangeIdentity;
  signal?: AbortSignal;
  metadataMs?: number;
  /** independent owning scope may withdraw delivery but never replace the actual peer proof */
  current?(): boolean;
  /** the trusted supervisor's exact public bootstrap descriptor validator */
  validateDescriptor(value: Descriptor): boolean;
}>;
export type CodexConductorBootstrapSender = CodexConductorBootstrapRecipient & Readonly<{
  descriptor: Buffer;
  /** transfer ownership of these two separate buffers; they will be zeroed */
  controllerKey: Buffer;
  answerKey: Buffer;
}>;
declare const handoffBrand: unique symbol;
export type CodexConductorBootstrapHandoff = Readonly<{ [handoffBrand]: never }>;
type Handoff = Readonly<{ descriptor: Descriptor; keys: Buffer; delivery: CodexConductorBootstrapDelivery;
  deadline: number; signals: readonly AbortSignal[]; current(): boolean; discard(): void }>;
type Marker = 'READY' | 'DESCRIPTOR-RECEIVED' | 'KEYS-RECEIVED' | 'FINISH';
type Wire = Readonly<{
  delivery: CodexConductorBootstrapDelivery;
  deadline: number;
  signals: readonly AbortSignal[];
  current(): boolean;
  allocate(length: number): Buffer;
  record(phase: Marker): Buffer;
  retain(value: Buffer): void;
  write(value: Buffer): void;
  finish(value?: Buffer): void;
}>;
type Protocol<T> = Readonly<{
  start?(): void;
  data(bytes: Buffer): void;
  end(): boolean;
  complete(): T;
}>;
const claimed = new WeakSet<Socket>();
const handoffs = new WeakMap<CodexConductorBootstrapHandoff, Handoff>();

// all public records have one fixed grammar and bind the preselected descriptor and launch
function marker(phase: Marker, expected: CodexConductorBootstrapExchangeIdentity, allocate: Wire['allocate']): Buffer {
  const text = `RAC-CODEX-CONDUCTOR-BOOTSTRAP/1 ${phase} ${expected.nonce} ${expected.descriptorSha256}\n`;
  const bytes = allocate(text.length);
  bytes.write(text, 'ascii');
  return bytes;
}

// bound the canonical json tree before presenting any data to the owning validator
function freezeDescriptor(value: unknown, depth: number, budget: { left: number }): void {
  // cap nesting and fanout even for syntactically valid json
  if (depth > 64 || --budget.left < 0) throw new Error(unavailable);
  // only arrays and plain json objects can have descendants from json.parse
  if (typeof value !== 'object' || value === null) return;
  // recursion is bounded above and nothing is read through a caller-supplied getter
  for (const child of Object.values(value)) freezeDescriptor(child, depth + 1, budget);
  Object.freeze(value);
}

// verify the exact bounded bytes against the preselected public hash and strict descriptor shape
function descriptorOf(bytes: Buffer, expected: CodexConductorBootstrapExchangeIdentity, validate: CodexConductorBootstrapRecipient['validateDescriptor']): Descriptor {
  // no oversized or different document may earn descriptor acceptance
  if (bytes.length < 2 || bytes.length > descriptorLimit || createHash('sha256').update(bytes).digest('hex') !== expected.descriptorSha256) throw new Error(unavailable);
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(raw);
  // scalar and array input cannot be a fixed bootstrap descriptor
  if (typeof value !== 'object' || value === null || Array.isArray(value) || typeof (value as Descriptor).schema !== 'string'
      || !descriptorSchemas.has((value as Descriptor).schema as string)) throw new Error(unavailable);
  freezeDescriptor(value, 0, { left: 65_536 });
  // canonical exact bytes also forbid duplicate fields and alternate json spellings
  if (JSON.stringify(value) !== raw) throw new Error(unavailable);
  const valid: unknown = validate(value as Descriptor);
  // an asynchronous validator cannot authorize a later key release
  if (valid instanceof Promise) void valid.catch(() => undefined);
  // only an exact synchronous result can validate public bytes at this boundary
  if (valid !== true) throw new Error(unavailable);
  return value as Descriptor;
}

// read only the fixed expected public marker across bounded socket fragmentation
function advance(bytes: Buffer, expected: Buffer, offset: number): number {
  const next = offset + bytes.length;
  // extra bytes within this phase cannot be another legitimate transition
  if (next > expected.length || !bytes.equals(expected.subarray(offset, next))) throw new Error(unavailable);
  return next;
}

// reject a local leftover or duplicate of the accepted socket before exposing retained keys
function socketGone(inode: number): boolean {
  const entries = opendirSync('/proc/self/fd', { bufferSize: 16 });
  try {
    // enumerate only a bounded view of the current process
    for (let count = 0; count < 512; count += 1) {
      const entry = entries.readSync();
      // exhaustion proves none of the inspected descriptors named the original socket
      if (entry === null) return true;
      // proc entries must be canonical descriptor numbers
      if (!/^(?:0|[1-9]\d{0,9})$/u.test(entry.name)) return false;
      try {
        // a close event alone cannot prove a separately duplicated local descriptor disappeared
        if (readlinkSync(`/proc/self/fd/${entry.name}`) === `socket:[${inode}]`) return false;
      } catch (error) {
        // an unrelated fd closing during the scan is the only harmless lookup failure
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
    }
    return false;
  } finally { entries.closeSync(); }
}

// own the exchange socket until both protocol eof and physical close have been observed
function exchange<T>(options: CodexConductorBootstrapRecipient, begin: (wire: Wire) => Protocol<T>): Promise<T | undefined> {
  const { socket, peer, signal } = options;
  // a rejected replay must not disrupt the original exchange using this same object
  if (!(socket instanceof Socket) || socket.destroyed || claimed.has(socket)) return Promise.resolve(undefined);
  claimed.add(socket);
  return new Promise(resolve => {
    const wireBuffers = new Set<Buffer>();
    const timeout = options.metadataMs ?? metadataDefault;
    const deadline = performance.now() + timeout;
    const signals = [...new Set([signal, peer?.revoked].filter((value): value is AbortSignal => value !== undefined))];
    let timer: NodeJS.Timeout | undefined;
    let inode: number | undefined;
    let protocol: Protocol<T> | undefined;
    let failed = false;
    let ended = false;
    // cancellation and failure stop only this exact owned exchange
    const fail = (): void => { failed = true; socket.destroy(); };
    // an optional application fence can only narrow an already attested physical exchange
    const current = (): boolean => {
      try {
        const result: unknown = options.current === undefined ? true : options.current();
        // an accidentally asynchronous scope check cannot authorize a later write
        if (result instanceof Promise) void result.catch(() => undefined);
        return result === true;
      } catch { return false; }
    };
    // irreversible wire writes require a current opaque proof minted for this socket
    const live = (): boolean => !failed && !ended && performance.now() < deadline
      && current() && !signals.some(value => value.aborted) && readCodexConductorControlPeer(peer, socket) !== undefined;
    // register only bounded buffers and wipe them upon retirement
    const allocate = (length: number): Buffer => {
      const buffer = Buffer.alloc(length);
      wireBuffers.add(buffer);
      return buffer;
    };
    // every write is from the sole state transition while both peers are still open
    const write = (value: Buffer): void => {
      // no late buffered write may release protected bytes
      if (!live() || socket.writableLength + value.length > descriptorLimit + 4) throw new Error(unavailable);
      socket.write(value, error => {
        // a partial or failed enqueue cannot be retried
        if (error != null) fail();
      });
    };
    // an explicit final public marker precedes the sender's protocol eof
    const finish = (value?: Buffer): void => {
      // finish with payload is exclusively the last peer-attested sender operation
      if (value !== undefined && (!live() || socket.writableLength + value.length > descriptorLimit + 4)) throw new Error(unavailable);
      // the receiver has no payload to send during reciprocal closure
      if (value === undefined) socket.end();
      else socket.end(value);
    };
    // no received net buffer survives parsing, including failures and trailing bytes
    const data = (bytes: Buffer): void => {
      try {
        // reject unowned input or input after the exact connection lost its attestation
        if (!Buffer.isBuffer(bytes) || !live() || protocol === undefined) throw new Error(unavailable);
        protocol.data(bytes);
      } catch { fail(); }
      finally {
        // this exclusive reader owns each delivered application buffer
        if (Buffer.isBuffer(bytes)) bytes.fill(0);
      }
    };
    // only the protocol's final explicit marker can make eof meaningful
    const end = (): void => {
      try {
        // after incoming fin the open-socket proof is intentionally no longer usable
        if (failed || ended || !current() || protocol?.end() !== true || signals.some(value => value.aborted)
            || performance.now() >= deadline) throw new Error(unavailable);
        ended = true;
      } catch { fail(); }
    };
    // check physical closure before transferring any retained key custody
    const close = (hadError: boolean): void => {
      clearTimeout(timer);
      socket.removeListener('data', data);
      socket.removeListener('error', fail);
      socket.removeListener('end', end);
      // detach cancellation for the retired transport
      for (const value of signals) value.removeEventListener('abort', fail);
      let result: T | undefined;
      try {
        // eof is not a receipt without exact protocol completion and the original fd gone
        if (!hadError && !failed && ended && protocol !== undefined && inode !== undefined && socket.destroyed && socket.readyState === 'closed'
            && current() && !signals.some(value => value.aborted) && performance.now() < deadline && socketGone(inode)) result = protocol.complete();
      } catch { /* unknown physical closure carries no handoff */ }
      finally {
        // retained key custody, if any, is now a separate expiring one-use handoff
        for (const value of wireBuffers) value.fill(0);
        resolve(result);
      }
    };
    socket.pause();
    socket.once('close', close);
    socket.on('error', fail);
    socket.on('end', end);
    try {
      const expected = Object.freeze({ nonce: options.expected.nonce, descriptorSha256: options.expected.descriptorSha256 });
      // no borrowed parser, nonbinary reader, unbound peer or unbounded deadline may receive bootstrap bytes
      if (typeof expected.nonce !== 'string' || !nonce.test(expected.nonce) || typeof expected.descriptorSha256 !== 'string'
          || !digest.test(expected.descriptorSha256) || !Number.isInteger(timeout) || timeout < 10 || timeout > 30_000
          || typeof options.validateDescriptor !== 'function' || socket.listenerCount('data') !== 0
          || socket.listenerCount('readable') !== 0 || socket.readableEncoding !== null || socket.writableLength !== 0 || !live()) throw new Error(unavailable);
      inode = snapshotCodexConductorSocket(socket).clientSocketInode;
      timer = setTimeout(fail, Math.max(1, deadline - performance.now()));
      // both independently owned cancellation lifetimes apply to this exchange
      for (const value of signals) value.addEventListener('abort', fail, { once: true });
      const delivery = Object.freeze({ schema: receiptSchema, ...expected });
      protocol = begin({ delivery, deadline, signals, current, allocate,
        // retain only the fixed known public receipt grammar for this exchange
        record: phase => marker(phase, delivery, allocate),
        // transfer only a buffer explicitly minted into the one-use handoff
        retain: value => { wireBuffers.delete(value); }, write, finish });
      socket.on('data', data);
      protocol.start?.();
      socket.resume();
    } catch { fail(); }
  });
}

// accept only a one-use handoff while its original metadata deadline and cancellation still permit it
function mint(wire: Wire, descriptor: Descriptor, keys: Buffer): CodexConductorBootstrapHandoff {
  const token = Object.freeze({}) as CodexConductorBootstrapHandoff;
  const { delivery, deadline, signals, current } = wire;
  // erase keys without relying on the caller collecting or using the opaque token
  const discard = (): void => {
    clearTimeout(timer);
    handoffs.delete(token);
    // detach all exact abort handlers after ownership ends
    for (const signal of signals) signal.removeEventListener('abort', discard);
    keys.fill(0);
  };
  const timer = setTimeout(discard, Math.max(1, deadline - performance.now()));
  timer.unref();
  // cancellation applies even between receiver completion and the trusted consumer
  for (const signal of signals) signal.addEventListener('abort', discard, { once: true });
  handoffs.set(token, { descriptor, keys, delivery, deadline, signals, current, discard });
  wire.retain(keys);
  return token;
}

/** send one public descriptor and exactly two owned keys to an already attested sealed recipient */
export async function sendCodexConductorBootstrap(options: CodexConductorBootstrapSender): Promise<CodexConductorBootstrapDelivery | undefined> {
  const { controllerKey, answerKey } = options;
  try {
    return await exchange(options, wire => {
      // neither a missing key nor a shared key may cross this boundary
      if (!Buffer.isBuffer(controllerKey) || !Buffer.isBuffer(answerKey) || controllerKey.length !== keyLength
          || answerKey.length !== keyLength || timingSafeEqual(controllerKey, answerKey)
          || controllerKey.buffer === answerKey.buffer && Math.abs(controllerKey.byteOffset - answerKey.byteOffset) < keyLength
          || !Buffer.isBuffer(options.descriptor)
          || options.descriptor.length < 2 || options.descriptor.length > descriptorLimit) throw new Error(unavailable);
      const descriptor = wire.allocate(4 + options.descriptor.length);
      descriptor.writeUInt32BE(options.descriptor.length);
      options.descriptor.copy(descriptor, 4);
      descriptorOf(descriptor.subarray(4), wire.delivery, options.validateDescriptor);
      const keys = wire.allocate(keyFrameLength);
      controllerKey.copy(keys);
      answerKey.copy(keys, keyLength);
      controllerKey.fill(0);
      answerKey.fill(0);
      const replies = [wire.record('READY'), wire.record('DESCRIPTOR-RECEIVED'), wire.record('KEYS-RECEIVED')];
      let phase = 0;
      let offset = 0;
      return {
        // the next payload is released only after the exact expected receipt on this same connection
        data(bytes) {
          const reply = replies[phase];
          // duplicate or late output cannot advance a finished sender
          if (reply === undefined) throw new Error(unavailable);
          offset = advance(bytes, reply, offset);
          // arbitrary packet fragmentation must not release any premature payload
          if (offset !== reply.length) return;
          offset = 0;
          phase += 1;
          // ready unlocks only the public descriptor
          if (phase === 1) wire.write(descriptor);
          // keys are a separate fixed write only after descriptor validation
          else if (phase === 2) wire.write(keys);
          else wire.finish(wire.record('FINISH'));
        },
        // this receipt reports delivery only, never holder admission or effect release
        end: () => phase === replies.length,
        complete: () => wire.delivery,
      };
    });
  } finally {
    // erase both supplied owned buffers even on refusal before any bytes were sent
    if (Buffer.isBuffer(controllerKey)) controllerKey.fill(0);
    if (Buffer.isBuffer(answerKey)) answerKey.fill(0);
  }
}

/** receive a one-use bootstrap handoff only after complete closure of the proved local socket */
export function receiveCodexConductorBootstrap(options: CodexConductorBootstrapRecipient): Promise<CodexConductorBootstrapHandoff | undefined> {
  return exchange(options, wire => {
    const prefix = wire.allocate(4);
    let descriptorBytes: Buffer | undefined;
    let descriptor: Descriptor | undefined;
    let keys: Buffer | undefined;
    const final = wire.record('FINISH');
    let prefixOffset = 0;
    let offset = 0;
    let phase: 'descriptor' | 'keys' | 'finish' | 'eof' = 'descriptor';
    return {
      // disclose only the preselected public receipt until exact descriptor validation
      start: () => wire.write(wire.record('READY')),
      // parse the single bounded descriptor, separate fixed key block and final public record
      data(bytes) {
        // the length prefix may be fragmented separately from the descriptor body
        if (phase === 'descriptor') {
          let cursor = 0;
          // allocate descriptor storage only after the complete bounded prefix
          if (descriptorBytes === undefined) {
            cursor = Math.min(prefix.length - prefixOffset, bytes.length);
            bytes.copy(prefix, prefixOffset, 0, cursor);
            prefixOffset += cursor;
            // no partial length is a valid allocation size
            if (prefixOffset !== prefix.length) return;
            const length = prefix.readUInt32BE();
            // never allocate arbitrary memory based on the peer's prefix
            if (length < 2 || length > descriptorLimit) throw new Error(unavailable);
            descriptorBytes = wire.allocate(length);
          }
          // descriptor bytes cannot share a phase with a speculative key record
          if (bytes.length - cursor > descriptorBytes.length - offset) throw new Error(unavailable);
          bytes.copy(descriptorBytes, offset, cursor);
          offset += bytes.length - cursor;
          // no receipt is sent until the whole public descriptor is exact and admitted
          if (offset !== descriptorBytes.length) return;
          descriptor = descriptorOf(descriptorBytes, wire.delivery, options.validateDescriptor);
          descriptorBytes.fill(0);
          keys = wire.allocate(keyFrameLength);
          offset = 0;
          phase = 'keys';
          wire.write(wire.record('DESCRIPTOR-RECEIVED'));
          return;
        }
        // exact key length is independent of fragmentation and excludes all speculative trailing data
        if (phase === 'keys' && keys !== undefined) {
          // reject overlong key records without retaining their extra bytes
          if (bytes.length > keys.length - offset) throw new Error(unavailable);
          bytes.copy(keys, offset);
          offset += bytes.length;
          // the two keys are separately consumed only after the complete record
          if (offset !== keys.length) return;
          // a duplicate key cannot substitute for separately derived parent and controller secrets
          if (timingSafeEqual(keys.subarray(0, keyLength), keys.subarray(keyLength))) throw new Error(unavailable);
          offset = 0;
          phase = 'finish';
          wire.write(wire.record('KEYS-RECEIVED'));
          return;
        }
        // a physical eof without the explicit peer-attested finish record is never sufficient
        if (phase !== 'finish') throw new Error(unavailable);
        offset = advance(bytes, final, offset);
        // after finish, any other bytes are trailing input and cannot create a handoff
        if (offset === final.length) phase = 'eof';
      },
      // reciprocal closure follows an explicit finish and an exact eof with no trailing records
      end() {
        // an early close cannot turn a received key prefix into authority
        if (phase !== 'eof') return false;
        wire.finish();
        return true;
      },
      complete: () => mint(wire, descriptor!, keys!),
    };
  });
}

/** borrow keys once after physical closure; the trusted consumer must copy synchronously for later owner work */
export function consumeCodexConductorBootstrap(handoff: CodexConductorBootstrapHandoff, consume: (input: Readonly<{
  descriptor: Descriptor; controllerKey: Buffer; answerKey: Buffer; delivery: CodexConductorBootstrapDelivery;
}>) => undefined): boolean {
  const record = handoffs.get(handoff);
  // clones, reentry, expired and already-consumed handles carry no keys
  if (record === undefined) return false;
  handoffs.delete(handoff);
  try {
    // a not-yet-collected timeout can never restore the authority window
    if (performance.now() >= record.deadline || !record.current() || record.signals.some(value => value.aborted)) return false;
    const result: unknown = consume(Object.freeze({ descriptor: record.descriptor, delivery: record.delivery,
      controllerKey: record.keys.subarray(0, keyLength), answerKey: record.keys.subarray(keyLength) }));
    // never retain key views across an asynchronous consumer result
    if (result instanceof Promise) void result.catch(() => undefined);
    return result === undefined && record.current() && performance.now() < record.deadline && !record.signals.some(value => value.aborted);
  } catch { return false; }
  finally { record.discard(); }
}

/** retire an unneeded handle without surfacing any descriptor or key material */
export function discardCodexConductorBootstrap(handoff: CodexConductorBootstrapHandoff): void {
  handoffs.get(handoff)?.discard();
}
