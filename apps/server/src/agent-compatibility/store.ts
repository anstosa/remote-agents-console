import { constants, type Stats } from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { NativeQuestionInstalledContext, NativeQuestionKind, NativeQuestionManifest } from './contracts.js';
import { canonicalCompatibilityJson, createNativeQuestionInstalledContext } from './manifest.js';

export const maximumNativeQuestionProofs = 32;
export const maximumNativeQuestionProofStoreBytes = 256 * 1024;

const storeName = 'proofs.json';
const keyName = 'proofs.key';
const digestPattern = /^[a-f0-9]{64}$/u;
const evidenceIdentityPattern = /^(?:[a-f0-9]{64}|[a-zA-Z0-9_-]{43})$/u;
const proofIdPattern = /^proof_[a-f0-9]{24}$/u;
const runtimeIdPattern = /^[a-zA-Z0-9_-]{8,128}$/u;

type NativeQuestionProofBase = Readonly<{
  kind: NativeQuestionKind;
  installedGeneration: string;
  contextClass: string;
  proofId: string;
  manifest: NativeQuestionManifest;
}>;

type NativeQuestionLegacyProofRecord = NativeQuestionProofBase & Readonly<{
  version: 1;
  provedAt: string;
  canary: Readonly<{
    contractVersion: 'native-question-canary-v1';
    runtimeProcessProofId: string;
    threadIdentity: string;
    turnIdentity: string;
    requestIdentity: string;
    answerRecovery: 'no-resend';
    activationReceiptDigest?: string;
  }>;
}>;

type NativeQuestionMetadataProofRecord = NativeQuestionProofBase & Readonly<{
  version: 2;
  recordedAt: string;
  admission: Readonly<{
    contractVersion: 'native-question-metadata-v1';
    source: 'trusted-host-discovery';
    exactManifest: true;
  }>;
}>;

export type NativeQuestionProofRecord = NativeQuestionLegacyProofRecord | NativeQuestionMetadataProofRecord;

type ProofDocument = Readonly<{
  version: 1;
  records: readonly NativeQuestionProofRecord[];
  mac: string;
}>;

// describe private-store failures without leaking filesystem details
export class NativeQuestionProofStoreError extends Error {
  constructor() {
    super('native question compatibility store unavailable');
    this.name = 'NativeQuestionProofStoreError';
  }
}

// recognize an ordinary json record
function objectRecord(value: unknown): Record<string, unknown> | undefined {
  // reject arrays and scalar values
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

// require one exact object shape
function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

// recognize a canonical utc timestamp
function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) && Number.isFinite(Date.parse(value));
}

// bind a private artifact to the current server account and exact mode
function privateArtifact(info: Stats, mode: number): boolean {
  const owner = process.getuid?.();
  return info.isFile() && (info.mode & 0o777) === mode && (owner === undefined || info.uid === owner);
}

// reconstruct and verify one stored admission record
function proofRecord(value: unknown): NativeQuestionProofRecord | undefined {
  const record = objectRecord(value);
  // require one known top-level record shape
  if (record === undefined || (record.kind !== 'codex' && record.kind !== 'omx')) return undefined;
  const legacy = record.version === 1 && exactKeys(record, ['version', 'kind', 'installedGeneration', 'contextClass', 'proofId', 'provedAt', 'manifest', 'canary']);
  const metadata = record.version === 2 && exactKeys(record, ['version', 'kind', 'installedGeneration', 'contextClass', 'proofId', 'recordedAt', 'manifest', 'admission']);
  if (!legacy && !metadata) return undefined;
  const manifestRecord = objectRecord(record.manifest);
  // require the frozen manifest contract
  if (manifestRecord === undefined || manifestRecord.schemaVersion !== 1 || manifestRecord.equivalenceVersion !== 'native-question-exact-v1' || manifestRecord.kind !== record.kind) return undefined;
  let installed: NativeQuestionInstalledContext;
  try {
    installed = createNativeQuestionInstalledContext({
      schemaVersion: 1,
      kind: manifestRecord.kind,
      dependencies: manifestRecord.dependencies,
      context: manifestRecord.context,
      ...(manifestRecord.kind === 'omx' ? { omx: manifestRecord.omx } : {})
    }, record.kind);
  } catch {
    return undefined;
  }
  // reject any edited or internally inconsistent manifest binding
  if (canonicalCompatibilityJson(installed.manifest) !== canonicalCompatibilityJson(record.manifest) || installed.installedGeneration !== record.installedGeneration || installed.contextClass !== record.contextClass) return undefined;
  // preserve authenticated legacy canary evidence for already-live holders
  if (legacy) {
    const canary = objectRecord(record.canary);
    const hasReceipt = canary?.activationReceiptDigest !== undefined;
    // require content-free canary evidence with kind-appropriate receipt binding
    if (canary === undefined || canary.contractVersion !== 'native-question-canary-v1' || canary.answerRecovery !== 'no-resend' || !runtimeIdPattern.test(String(canary.runtimeProcessProofId)) || ![canary.threadIdentity, canary.turnIdentity, canary.requestIdentity].every(item => typeof item === 'string' && evidenceIdentityPattern.test(item)) || hasReceipt !== (record.kind === 'omx') || hasReceipt && !digestPattern.test(String(canary.activationReceiptDigest)) || !exactKeys(canary, ['contractVersion', 'runtimeProcessProofId', 'threadIdentity', 'turnIdentity', 'requestIdentity', 'answerRecovery', ...(hasReceipt ? ['activationReceiptDigest'] : [])])) return undefined;
  }
  // metadata admission states only what trusted discovery established
  if (metadata) {
    const admission = objectRecord(record.admission);
    if (admission === undefined || !exactKeys(admission, ['contractVersion', 'source', 'exactManifest']) || admission.contractVersion !== 'native-question-metadata-v1' || admission.source !== 'trusted-host-discovery' || admission.exactManifest !== true) return undefined;
  }
  // require bounded opaque record identities
  const timestamp = legacy ? record.provedAt : record.recordedAt;
  if (!digestPattern.test(String(record.installedGeneration)) || !digestPattern.test(String(record.contextClass)) || !proofIdPattern.test(String(record.proofId)) || !validTimestamp(timestamp)) return undefined;
  return structuredClone(record) as NativeQuestionProofRecord;
}

// expose one ordering timestamp across legacy and metadata records
export function nativeQuestionProofTimestamp(record: NativeQuestionProofRecord): string {
  return record.version === 1 ? record.provedAt : record.recordedAt;
}

// calculate the authenticated document payload
function documentMac(key: Buffer, records: readonly NativeQuestionProofRecord[]): string {
  return createHmac('sha256', key).update(canonicalCompatibilityJson({ version: 1, records }), 'utf8').digest('hex');
}

// compare fixed-size mac values without timing-dependent early exit
function equalMac(left: string, right: string): boolean {
  // reject malformed values before constructing comparison buffers
  if (!digestPattern.test(left) || !digestPattern.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

export class NativeQuestionProofStore {
  private pending: Promise<unknown> = Promise.resolve();

  // retain the exact private directory selected by server composition
  constructor(private readonly directory: string) {}

  // read a validated snapshot after any prior mutation settles
  async all(): Promise<NativeQuestionProofRecord[]> {
    await this.pending.catch(() => undefined);
    return structuredClone(await this.readRecords());
  }

  // authenticate one trusted-discovery admission without evicting older process evidence
  async admit(installed: NativeQuestionInstalledContext, recordedAt: string, proofId: string, retained?: () => Promise<ReadonlySet<string>>): Promise<NativeQuestionProofRecord> {
    const pending = this.pending.catch(() => undefined).then(async () => {
      let records = await this.readRecords();
      // rediscovering the identical generation must not permanently consume another proof slot
      const existing = records.find(record => record.kind === installed.manifest.kind && record.installedGeneration === installed.installedGeneration && record.contextClass === installed.contextClass);
      if (existing !== undefined) return existing;
      // when an owner supplies proven references, retire only an unreferenced oldest proof
      if (records.length >= maximumNativeQuestionProofs && retained !== undefined) {
        const protectedIds = await retained();
        const removable = records.filter(record => !protectedIds.has(record.proofId)).sort((left, right) => nativeQuestionProofTimestamp(left).localeCompare(nativeQuestionProofTimestamp(right)))[0];
        if (removable !== undefined) records = records.filter(record => record.proofId !== removable.proofId);
      }
      // refuse capacity rather than evict a proof that a live process may reference
      if (records.length >= maximumNativeQuestionProofs) throw new NativeQuestionProofStoreError();
      const record: NativeQuestionProofRecord = Object.freeze({
        version: 2,
        kind: installed.manifest.kind,
        installedGeneration: installed.installedGeneration,
        contextClass: installed.contextClass,
        proofId,
        recordedAt,
        manifest: installed.manifest,
        admission: Object.freeze({ contractVersion: 'native-question-metadata-v1', source: 'trusted-host-discovery', exactManifest: true })
      });
      // validate internally constructed evidence through the persisted parser
      if (proofRecord(record) === undefined) throw new NativeQuestionProofStoreError();
      await this.writeRecords([...records, record]);
      return record;
    });
    this.pending = pending;
    return await pending;
  }

  // read and authenticate the whole bounded store
  private async readRecords(): Promise<NativeQuestionProofRecord[]> {
    const directory = await this.directoryInfo(false);
    // an absent private store has no proofs
    if (directory === undefined) return [];
    let raw: Buffer;
    try {
      raw = await this.readPrivateFile(join(this.directory, storeName), maximumNativeQuestionProofStoreBytes);
    } catch (error) {
      // a missing initial document is an empty store
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new NativeQuestionProofStoreError();
    }
    let value: unknown;
    try {
      const text = raw.toString('utf8');
      // reject malformed encodings before parsing authority state
      if (raw.includes(0) || !Buffer.from(text, 'utf8').equals(raw)) throw new Error('invalid encoding');
      value = JSON.parse(text);
    } catch {
      throw new NativeQuestionProofStoreError();
    }
    const document = objectRecord(value);
    // require the exact bounded document shape
    if (document === undefined || document.version !== 1 || !Array.isArray(document.records) || document.records.length > maximumNativeQuestionProofs || typeof document.mac !== 'string' || !exactKeys(document, ['version', 'records', 'mac'])) throw new NativeQuestionProofStoreError();
    const records = document.records.map(item => proofRecord(item));
    // reject one malformed proof as corruption of the whole authority store
    if (records.some(record => record === undefined)) throw new NativeQuestionProofStoreError();
    let key: Buffer;
    try {
      key = await this.readPrivateFile(join(this.directory, keyName), 32, 32);
    } catch {
      throw new NativeQuestionProofStoreError();
    }
    // reject locally edited records that do not match the server-owned key
    if (!equalMac(document.mac, documentMac(key, records as NativeQuestionProofRecord[]))) throw new NativeQuestionProofStoreError();
    return records as NativeQuestionProofRecord[];
  }

  // commit one authenticated bounded document through an owner-only temporary
  private async writeRecords(records: readonly NativeQuestionProofRecord[]): Promise<void> {
    await this.directoryInfo(true);
    const key = await this.readOrCreateKey();
    const document: ProofDocument = { version: 1, records, mac: documentMac(key, records) };
    const contents = `${canonicalCompatibilityJson(document)}\n`;
    // refuse an oversized authority document before creating temporary state
    if (records.length > maximumNativeQuestionProofs || Buffer.byteLength(contents) > maximumNativeQuestionProofStoreBytes) throw new NativeQuestionProofStoreError();
    const temporary = join(this.directory, `.proofs-${randomBytes(12).toString('hex')}.next`);
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let closed = false;
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
      await handle.close();
      closed = true;
      await rename(temporary, join(this.directory, storeName));
      await this.syncDirectory();
    } catch {
      throw new NativeQuestionProofStoreError();
    } finally {
      // close only the descriptor owned by this write
      if (!closed) await handle.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
    }
  }

  // verify or create the exact owner-only proof directory
  private async directoryInfo(create: boolean): Promise<Stats | undefined> {
    try {
      // create only when a proof is about to be persisted
      if (create) await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const info = await lstat(this.directory);
      const owner = process.getuid?.();
      // reject links, foreign ownership, and permissive directories
      if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || owner !== undefined && info.uid !== owner) throw new NativeQuestionProofStoreError();
      return info;
    } catch (error) {
      // report an absent read-only store as empty
      if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new NativeQuestionProofStoreError();
    }
  }

  // open one exact owner-only regular file without following links
  private async readPrivateFile(path: string, maximumBytes: number, exactBytes?: number): Promise<Buffer> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      // reject foreign, permissive, and unbounded artifacts
      if (!privateArtifact(info, 0o600) || info.size > maximumBytes || exactBytes !== undefined && info.size !== exactBytes) throw new NativeQuestionProofStoreError();
      const contents = await handle.readFile();
      // close a grow-after-stat race without retaining an oversized buffer
      if (contents.length > maximumBytes || exactBytes !== undefined && contents.length !== exactBytes) throw new NativeQuestionProofStoreError();
      return contents;
    } finally {
      await handle.close();
    }
  }

  // read the existing key or atomically create one for the first proof
  private async readOrCreateKey(): Promise<Buffer> {
    const path = join(this.directory, keyName);
    try {
      return await this.readPrivateFile(path, 32, 32);
    } catch (error) {
      // propagate invalid existing keys instead of replacing authority
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new NativeQuestionProofStoreError();
    }
    const temporary = join(this.directory, `.key-${randomBytes(12).toString('hex')}.next`);
    const key = randomBytes(32);
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let closed = false;
    try {
      await handle.writeFile(key);
      await handle.sync();
      await handle.close();
      closed = true;
      await rename(temporary, path);
      await this.syncDirectory();
      return key;
    } catch {
      throw new NativeQuestionProofStoreError();
    } finally {
      // remove only this attempt's private temporary
      if (!closed) await handle.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
    }
  }

  // fsync directory metadata after publishing authority state
  private async syncDirectory(): Promise<void> {
    const handle = await open(this.directory, constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
