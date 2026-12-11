// retain confidential supervisor authority only inside one exact host-owned directory
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

const maxOwnerBytes = 64 * 1024;
export type NativeOmxOwnerDirectoryIdentity = Readonly<{ path: string; dev: bigint; ino: bigint; uid: number }>;
type DirectoryIdentity = NativeOmxOwnerDirectoryIdentity;
type FileIdentity = Readonly<{ dev: bigint; ino: bigint }>;

export class NativeOmxOwnerStore {
  private current: FileIdentity | undefined;
  private writing = false;

  // a new store can only be constructed after creating the exact private directory
  private constructor(private readonly directory: DirectoryIdentity) {}

  // resolve a real private directory owned by the local host user
  private static async privateDirectory(path: string): Promise<DirectoryIdentity> {
    const uid = process.getuid?.();
    const metadata = await lstat(path, { bigint: true });
    // never adopt linked or shared directories as a credential store
    if (uid === undefined || !isAbsolute(path) || await realpath(path) !== path
        || !metadata.isDirectory() || metadata.uid !== BigInt(uid) || (metadata.mode & 0o777n) !== 0o700n) {
      throw new Error('native OMX private owner directory unavailable');
    }
    return { path, dev: metadata.dev, ino: metadata.ino, uid };
  }

  // allocate only a fresh, uniquely selected directory below a private host root
  static async create(path: string): Promise<NativeOmxOwnerStore> {
    await this.privateDirectory(dirname(path));
    await mkdir(path, { mode: 0o700 });
    return new NativeOmxOwnerStore(await this.privateDirectory(path));
  }

  // distinguish a fresh private directory from one with retained authority
  hasRecord(): boolean { return this.current !== undefined; }

  // expose non-secret lifetime evidence for an explicitly retained holder reference
  identity(): NativeOmxOwnerDirectoryIdentity {
    return { ...this.directory };
  }

  // reopen only an independently retained directory and independently verified owner record
  static async recover(expected: DirectoryIdentity, verify: (record: unknown) => Promise<boolean>): Promise<NativeOmxOwnerStore> {
    const actual = await this.privateDirectory(expected.path);
    // a pathname alone can never reopen a supervisor's confidential capability
    if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.uid !== expected.uid) {
      throw new Error('native OMX private owner directory changed');
    }
    const store = new NativeOmxOwnerStore(actual);
    const record = await lstat(store.recordPath(), { bigint: true });
    // require a real private record before opening its bounded contents
    if (!record.isFile() || record.uid !== BigInt(actual.uid) || (record.mode & 0o777n) !== 0o600n) {
      throw new Error('native OMX private owner record changed');
    }
    store.current = { dev: record.dev, ino: record.ino };
    const original = await store.read();
    // the actual process and binding authority is the required external recovery gate
    if (!await verify(original)) throw new Error('native OMX recovered owner unproved');
    await store.verifyCurrent();
    return store;
  }

  // revalidate the exact retained directory before private writes
  private async verifyDirectory(): Promise<void> {
    const actual = await NativeOmxOwnerStore.privateDirectory(this.directory.path);
    // replacement must not widen the authority of an accepted launch
    if (actual.dev !== this.directory.dev || actual.ino !== this.directory.ino || actual.uid !== this.directory.uid) {
      throw new Error('native OMX private owner directory changed');
    }
  }

  // derive the fixed private record path without accepting a caller-selected filename
  private recordPath(): string {
    return join(this.directory.path, 'owner.json');
  }

  // verify the prior exact record or prove its initial absence
  private async verifyCurrent(): Promise<void> {
    try {
      const actual = await lstat(this.recordPath(), { bigint: true });
      // reject an unexpected record or any changed identity before replacement
      if (this.current === undefined || !actual.isFile() || actual.uid !== BigInt(this.directory.uid)
          || (actual.mode & 0o777n) !== 0o600n || actual.dev !== this.current.dev || actual.ino !== this.current.ino) {
        throw new Error('native OMX private owner record changed');
      }
    } catch (error) {
      // only expected initial absence authorizes the first publication
      if (this.current !== undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  // publish a bounded exact proof and fsync it before allowing receipt advancement
  async persist(record: unknown): Promise<void> {
    // one controller serializes all retained capability transitions
    if (this.writing) throw new Error('native OMX owner write already in progress');
    this.writing = true;
    let temporary: string | undefined;
    try {
      // private lifecycle receipts must be ordinary structured records
      if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new Error('native OMX owner record invalid');
      const bytes = Buffer.from(JSON.stringify(record) + '\n', 'utf8');
      // malformed or excessive records cannot persist private authority
      if (bytes.byteLength > maxOwnerBytes || bytes.byteLength < 3) throw new Error('native OMX owner record invalid');
      await this.verifyDirectory();
      await this.verifyCurrent();
      temporary = join(this.directory.path, `.owner-${randomBytes(16).toString('hex')}.tmp`);
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      let identity: FileIdentity;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
        const metadata = await handle.stat({ bigint: true });
        identity = { dev: metadata.dev, ino: metadata.ino };
      } finally {
        await handle.close();
      }
      await this.verifyDirectory();
      await this.verifyCurrent();
      await rename(temporary, this.recordPath());
      temporary = undefined;
      this.current = identity;
      const directory = await open(this.directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      await this.verifyDirectory();
      await this.verifyCurrent();
    } finally {
      // clean only this invocation's exact temporary filename
      if (temporary !== undefined) await unlink(temporary).catch(() => undefined);
      this.writing = false;
    }
  }

  // retire only a verified finalized private record in an otherwise empty owner directory
  async retire(verify: (value: unknown) => boolean, staleSocket?: Readonly<{ device: bigint; inode: bigint }>): Promise<void> {
    // an active persistence operation cannot compete with terminal cleanup
    if (this.writing) throw new Error('native OMX owner write already in progress');
    this.writing = true;
    try {
      const record = await this.read();
      const entries = await readdir(this.directory.path);
      // unexpected files must be preserved rather than recursively removed
      if (!verify(record) || !entries.includes('owner.json') || entries.some(entry => entry !== 'owner.json' && entry !== 'control.sock')) throw new Error('native OMX terminal retirement unproved');
      // after exact generic holder closure, only its retained stale control socket may be unlinked
      if (entries.includes('control.sock')) {
        const socketPath = join(this.directory.path, 'control.sock');
        const socket = await lstat(socketPath, { bigint: true });
        if (staleSocket === undefined || !socket.isSocket() || socket.uid !== BigInt(this.directory.uid)
          || (socket.mode & 0o777n) !== 0o600n || socket.dev !== staleSocket.device || socket.ino !== staleSocket.inode) throw new Error('native OMX terminal socket identity unproved');
        await this.verifyDirectory();
        await this.verifyCurrent();
        const currentSocket = await lstat(socketPath, { bigint: true });
        // revalidate the actual socket inode immediately before removing that exact name
        if (!currentSocket.isSocket() || currentSocket.dev !== socket.dev || currentSocket.ino !== socket.ino) throw new Error('native OMX terminal socket changed');
        await unlink(socketPath);
      }
      await this.verifyDirectory();
      await this.verifyCurrent();
      await unlink(this.recordPath());
      this.current = undefined;
      await this.verifyDirectory();
      await rmdir(this.directory.path);
      const parent = await open(dirname(this.directory.path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await parent.sync(); } finally { await parent.close(); }
    } finally {
      this.writing = false;
    }
  }

  // read back the protected exact record for explicit recovery or independent verification
  async read(): Promise<unknown> {
    await this.verifyDirectory();
    await this.verifyCurrent();
    const handle = await open(this.recordPath(), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await handle.stat({ bigint: true });
      // do not accept a replacement record or an unbounded body
      if (this.current === undefined || metadata.dev !== this.current.dev || metadata.ino !== this.current.ino
          || metadata.size > BigInt(maxOwnerBytes)) throw new Error('native OMX private owner record changed');
      const bytes = await handle.readFile();
      await this.verifyCurrent();
      return JSON.parse(bytes.toString('utf8')) as unknown;
    } finally {
      await handle.close();
    }
  }
}
