import { constants } from 'node:fs';
import { mkdir, open, lstat, readdir, rename, unlink, statfs, type FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { z } from 'zod';
import {
  analyticsFact,
  analyticsCorrelationFamilies,
  analyticsGap,
  opaqueId,
  analyticsMetrics,
  type AnalyticsFact,
  type AnalyticsFilter,
  type AnalyticsGap,
  type AnalyticsSummary,
  type AnalyticsDetails
} from './events.js';
import {
  archiveFacts,
  summarizeAnalytics,
  utcDay,
  dayMs,
  histogramEdges,
  matches,
  type AnalyticsArchive
} from './query.js';

const maximumBytes = 64 * 1024 * 1024;
const maximumFacts = 150_000;
const maximumIndexes = 200_000;
const maximumFrame = 256 * 1024;
const maximumDailyBytes = 16 * 1024 * 1024;
const maximumCorrelations = 4096;
const gapTarget = 4096;
const reserveBytes = maximumFrame;
const joinHorizon = 90 * dayMs;
const capacitySchema = z.object({
  admission: z.number().int().nonnegative().optional(),
  writer: z.number().int().nonnegative().optional(),
  checkpoint: z.number().int().nonnegative().optional()
}).strict();
type CapacityState = z.infer<typeof capacitySchema>;

const correlationSchema = z.object({
  key: opaqueId,
  family: z.enum(analyticsCorrelationFamilies),
  at: z.number().int().nonnegative(),
  monotonic: z.number().finite().nonnegative(),
  clock: opaqueId,
  deadline: z.number().int().nonnegative(),
  expired: z.literal(true).optional(),
  agent: opaqueId.optional(),
  worktree: opaqueId.optional(),
  conversation: opaqueId.optional(),
  kind: analyticsFact.shape.kind,
  transport: analyticsFact.shape.transport
}).strict()
  // bound the exact logical lifetime at the durable boundary
  .refine((entry) => entry.deadline > entry.at && entry.deadline - entry.at <= joinHorizon);
const mutationSchema = z.object({ key: opaqueId, value: correlationSchema.optional() }).strict()
  // never delete or replace under a mismatched exact identity
  .refine((entry) => entry.value === undefined || entry.value.key === entry.key);
const receiptSchema = z.object({ id: opaqueId, at: z.number().int().nonnegative() }).strict();
export type AnalyticsCorrelation = z.infer<typeof correlationSchema>;
export type AnalyticsCorrelationMutation = z.infer<typeof mutationSchema>;

class CheckpointCapacity extends Error {
  // only a full suffix can be resolved by rotation alone
  constructor(readonly rotate = false) { super('analytics capacity'); }
}
const ledgerSchema = z
  .object({ key: z.string().regex(/^[A-Za-z0-9_-]{43}$/u), day: z.number().int().nonnegative() })
  .strict();
const checkpointSchema = z
  .object({
    worktree: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    key: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    at: z.number().int().nonnegative(),
    baseline: z.boolean(),
    since: z.number().int().nonnegative().optional(),
    recover: z.literal(false).optional()
  })
  .strict();
const recoverySchema = z
  .object({
    at: z.number().int().nonnegative(),
    reason: z.enum(['inventory', 'missed', 'capacity', 'poll', 'retired', 'incarnation', 'enumeration', 'source']),
    worktree: opaqueId.optional()
  })
  .strict();
const frameSchema = z
  .object({
    version: z.literal(1),
    seq: z.number().int().positive(),
    facts: z.array(analyticsFact).max(512),
    gaps: z.array(analyticsGap).max(32),
    ledger: z.array(ledgerSchema).max(1024),
    checkpoints: z.array(checkpointSchema).max(64).default([]),
    recoveries: z.array(recoverySchema).max(64).default([]),
    correlations: z.array(mutationSchema).max(512).optional(),
    receipts: z.array(receiptSchema).max(512).optional(),
    capacity: capacitySchema.optional()
  })
  .strict();
type JournalFrame = z.infer<typeof frameSchema>;
export type AnalyticsTransaction = {
  facts?: AnalyticsFact[];
  gaps?: AnalyticsGap[];
  ledger?: Array<{ key: string; day: number }>;
  correlations?: AnalyticsCorrelationMutation[];
  receipts?: Array<z.infer<typeof receiptSchema>>;
  authorized?: () => boolean;
  checkpoints?: Array<z.infer<typeof checkpointSchema>>;
  recoveries?: Array<z.infer<typeof recoverySchema>>;
};
type Snapshot = {
  version: 1;
  frontier: number;
  startedAt: number;
  facts: AnalyticsFact[];
  archive: AnalyticsArchive[];
  gaps: AnalyticsGap[];
  seen: Array<[string, { hash: string; day: number }]>;
  ledger: Array<[string, number]>;
  checkpoints: Array<z.infer<typeof checkpointSchema>>;
  correlations?: AnalyticsCorrelation[];
  receipts?: Array<z.infer<typeof receiptSchema>>;
  capacity?: CapacityState;
};
type Manifest = { version: 1; frontier: number; snapshot: string; journal: string; checksum: string };

const safeNumber = z.number().finite().nonnegative().max(1e15);
const archiveSchema = z
  .object({
    day: z.number().int().nonnegative(),
    agent: opaqueId.optional(),
    worktree: opaqueId.optional(),
    transport: analyticsFact.shape.transport,
    kind: analyticsFact.shape.kind,
    tool: analyticsFact.shape.tool,
    global: z.boolean().optional(),
    metric: z.enum(analyticsMetrics),
    family: analyticsFact.shape.family,
    cell: z
      .object({
        sum: safeNumber,
        samples: z.number().int().nonnegative().max(1e9),
        histogram: z.array(z.number().int().nonnegative().max(1e9)).length(histogramEdges.length)
      })
      .strict()
  })
  .strict();
const snapshotSchema = z
  .object({
    version: z.literal(1),
    frontier: z.number().int().nonnegative(),
    startedAt: z.number().int().nonnegative(),
    facts: z.array(analyticsFact).max(maximumFacts),
    archive: z.array(archiveSchema).max(200_000),
    gaps: z.array(analyticsGap).max(maximumIndexes),
    seen: z
      .array(
        z.tuple([
          opaqueId,
          z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/u), day: z.number().int().nonnegative() }).strict()
        ])
      )
      .max(maximumIndexes),
    ledger: z.array(z.tuple([opaqueId, z.number().int().nonnegative()])).max(maximumIndexes),
    checkpoints: z.array(checkpointSchema).max(maximumIndexes),
    correlations: z.array(correlationSchema).max(maximumCorrelations).optional(),
    receipts: z.array(receiptSchema).max(maximumIndexes).optional(),
    capacity: capacitySchema.optional()
  })
  .strict();
const publicationNames = {
  snapshot: z.string().regex(/^snapshot-\d+-[a-f0-9]{8}\.json$/u),
  journal: z.string().regex(/^journal-\d+-[a-f0-9]{8}\.jsonl$/u)
};
const publicationSchema = z.object({
  next: z.object(publicationNames).strict(),
  previous: z.object(publicationNames).strict().optional()
}).strict();
type Publication = z.infer<typeof publicationSchema>;
const manifestSchema = z
  .object({
    version: z.literal(1),
    frontier: z.number().int().nonnegative(),
    ...publicationNames,
    checksum: z.string().regex(/^[a-f0-9]{64}$/u)
  })
  .strict();

// hash exact bytes for publication and conflicting receipt detection
function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// admit only owner-private regular files without link aliases
async function privateFile(path: string, flags: number): Promise<FileHandle> {
  const file = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const details = await file.stat();
  const current = await lstat(path);
  // bind the path to its inspected descriptor
  if (
    !details.isFile() ||
    details.nlink !== 1 ||
    details.ino !== current.ino ||
    details.dev !== current.dev ||
    (details.mode & 0o077) !== 0 ||
    (process.getuid && details.uid !== process.getuid())
  ) {
    await file.close();
    throw new Error('analytics private file unavailable');
  }
  return file;
}

// read bounded private bytes without following special files
async function readPrivate(path: string, limit: number): Promise<string> {
  const file = await privateFile(path, constants.O_RDONLY);
  try {
    // reject files before allocating their contents
    if ((await file.stat()).size > limit) throw new Error('analytics capacity');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

// sync an atomic directory entry publication
async function syncDirectory(root: string): Promise<void> {
  const file = await open(root, constants.O_RDONLY);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

export class AnalyticsJournal {
  private key?: Buffer;
  private lock?: FileHandle;
  private holder?: ChildProcess;
  private journal?: FileHandle;
  private journalName = '';
  private snapshotName = '';
  private sequence = 0;
  private facts: AnalyticsFact[] = [];
  private archive: AnalyticsArchive[] = [];
  private gaps: AnalyticsGap[] = [];
  private gapCompactAt = gapTarget + 1;
  private seen = new Map<string, { hash: string; day: number }>();
  private gitSerial = Promise.resolve(true);
  private ledger = new Map<string, number>();
  private checkpoints = new Map<string, z.infer<typeof checkpointSchema>>();
  private correlations = new Map<string, AnalyticsCorrelation>();
  private receipts = new Map<string, number>();
  private pending: Array<{ at: number; build: () => AnalyticsTransaction | undefined; resolve: (ok: boolean) => void }> = [];
  private serial = Promise.resolve();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private checkpointTimer?: ReturnType<typeof setInterval>;
  private ready = false;
  private closing = false;
  private admitted = 0;
  private gitAdmitted = 0;
  private bytes = 0;
  private dailyBytes = new Map<number, number>();
  private rootIdentity?: { dev: number; ino: number };
  private initializing = true;
  private notices: AnalyticsGap[] = [];
  private admissionAt?: number;
  private maintenanceQueued = false;
  private maintenanceGaps: AnalyticsGap[] = [];
  private maintenanceAdmission?: number;
  private capacity: CapacityState = {};
  private readonly limits = {
    facts: maximumFacts,
    bytes: maximumBytes,
    dailyBytes: maximumDailyBytes,
    indexes: maximumIndexes,
    archive: maximumIndexes
  };
  private problem?: string;
  private gitCoverage?: () => {
    inventoryAt?: number;
    overflow: number;
    worktrees: Array<{ id: string; status: string }>;
  };
  readonly directory: string;
  startedAt: number;

  // isolate a single store from unrelated existing console data
  constructor(
    directory: string,
    private readonly now: () => number = Date.now
  ) {
    this.directory = resolve(directory);
    this.startedAt = now();
  }

  // expose readiness without making analytics a source prerequisite
  get generation(): number {
    return this.sequence;
  }

  // expose current poll coverage independently from retained counters
  setGitCoverage(
    read: () => { inventoryAt?: number; overflow: number; worktrees: Array<{ id: string; status: string }> }
  ): void {
    this.gitCoverage = read;
  }

  // expose readiness without granting source authority
  get available(): boolean {
    return this.ready && !this.closing;
  }

  // derive opaque scope or receipt ids only from exact identity fields
  project(domain: string, ...parts: string[]): string | undefined {
    return this.key && this.ready
      ? createHmac('sha256', this.key)
          .update(JSON.stringify([domain, ...parts]))
          .digest('base64url')
      : undefined;
  }

  // initialize under a lifetime kernel lock before admitting any facts
  async start(): Promise<void> {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const root = await lstat(this.directory);
      // never follow a symlink or broaden an existing directory's permissions
      if (
        !root.isDirectory() ||
        root.isSymbolicLink() ||
        root.mode & 0o077 ||
        (process.getuid && root.uid !== process.getuid())
      )
        throw new Error('analytics private root unavailable');
      this.rootIdentity = { dev: root.dev, ino: root.ino };
      this.lock = await privateFile(join(this.directory, 'lock'), constants.O_RDWR | constants.O_CREAT);
      const holder = spawn(
        '/bin/sh',
        ['-c', '/usr/bin/flock -n -x 3 || exit 73; printf "READY\\n"; /bin/cat >/dev/null'],
        { env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'ignore', this.lock.fd] }
      );
      this.holder = holder;
      holder.stdin?.on('error', () => {
        /* holder exit revokes ownership */
      });
      await new Promise<void>((resolveReady, reject) => {
        const timer = setTimeout(() => reject(new Error('analytics lock unavailable')), 2_000);
        // accept exactly the bounded lock readiness marker
        holder.stdout?.once('data', (chunk) => {
          clearTimeout(timer);
          String(chunk) === 'READY\n' ? resolveReady() : reject(new Error('analytics lock unavailable'));
        });
        holder.once('error', () => {
          clearTimeout(timer);
          reject(new Error('analytics lock unavailable'));
        });
        holder.once('exit', () => {
          clearTimeout(timer);
          this.ready = false;
          this.problem = 'lock';
          reject(new Error('analytics lock unavailable'));
        });
      });
      const keyPath = join(this.directory, 'identity');
      try {
        const raw = await readPrivate(keyPath, 64);
        /* validate the persisted boundary */ if (!/^[a-f0-9]{64}$/u.test(raw))
          throw new Error('analytics identity invalid');
        this.key = Buffer.from(raw, 'hex');
      } catch (error) {
        // create a key only for an actually absent store identity
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // a missing key must never reset retained scopes or replay identities
        if ((await readdir(this.directory)).some((name) => name !== 'lock'))
          throw new Error('analytics retained identity missing');
        const file = await privateFile(keyPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
        this.key = randomBytes(32);
        try {
          await file.writeFile(this.key.toString('hex'));
          await file.sync();
        } finally {
          await file.close();
        }
        await syncDirectory(this.directory);
      }
      await this.recover();
      const dirtyPath = join(this.directory, 'running');
      let dirty = false;
      try {
        await readPrivate(dirtyPath, 128);
        dirty = true;
      } catch (error) {
        /* allow only an absent optional record */ if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const marker = await privateFile(dirtyPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC);
      try {
        await marker.writeFile(String(this.now()));
        await marker.sync();
      } finally {
        await marker.close();
      }
      await syncDirectory(this.directory);
      await this.fenced();
      // conservatively mark the prior run's unobserved interval
      if (dirty)
        await this.append(this.frame({
          gaps: [{
            at: Math.min(this.facts.at(-1)?.at ?? this.startedAt, this.now()),
            until: this.now(),
            reason: 'unclean'
          }]
        }), true);
      this.ready = true;
      this.initializing = false;
      this.queueMaintenance();
      await this.serial;
      this.checkpointTimer = setInterval(() => {
        void this.checkpoint();
      }, 60_000);
      this.checkpointTimer.unref();
    } catch {
      this.problem ??= 'storage';
      this.initializing = false;
      this.ready = false;
      await this.release();
    }
  }

  // recover one coherent manifest and exactly its journal suffix
  private async recover(): Promise<void> {
    let manifest: Manifest | undefined;
    try {
      manifest = manifestSchema.parse(JSON.parse(await readPrivate(join(this.directory, 'manifest.json'), 1024)));
    } catch (error) {
      /* allow only an absent optional record */ if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // validate filenames before joining store-owned paths
    if (
      manifest &&
      (manifest.version !== 1 ||
        !Number.isSafeInteger(manifest.frontier) ||
        !/^snapshot-\d+-[a-f0-9]{8}\.json$/u.test(manifest.snapshot) ||
        !/^journal-\d+-[a-f0-9]{8}\.jsonl$/u.test(manifest.journal) ||
        !/^[a-f0-9]{64}$/u.test(manifest.checksum))
    )
      throw new Error('analytics manifest invalid');
    // only a new store may lack a publication root
    if (manifest) {
      const raw = await readPrivate(join(this.directory, manifest.snapshot), maximumBytes * 2);
      // bind the whole immutable snapshot to the manifest
      if (digest(raw) !== manifest.checksum) throw new Error('analytics snapshot invalid');
      const snapshot = snapshotSchema.parse(JSON.parse(raw));
      // reject unsupported or conflicting persisted schemas
      if (
        snapshot.version !== 1 ||
        snapshot.frontier !== manifest.frontier ||
        !Number.isFinite(snapshot.startedAt) ||
        !Array.isArray(snapshot.facts) ||
        !Array.isArray(snapshot.archive) ||
        !Array.isArray(snapshot.seen) ||
        !Array.isArray(snapshot.ledger)
      )
        throw new Error('analytics snapshot invalid');
      this.sequence = snapshot.frontier;
      this.startedAt = snapshot.startedAt;
      this.facts = snapshot.facts.map((fact) => analyticsFact.parse(fact));
      this.archive = snapshot.archive;
      this.gaps = snapshot.gaps.map((gap) => analyticsGap.parse(gap));
      this.seen = new Map(snapshot.seen);
      this.ledger = new Map(snapshot.ledger);
      this.correlations = new Map(snapshot.correlations?.map((entry) => [entry.key, entry]));
      this.receipts = new Map(snapshot.receipts?.map((entry) => [entry.id, entry.at]));
      this.capacity = snapshot.capacity ?? {};
      this.checkpoints = new Map(
        (snapshot.checkpoints ?? []).map((entry) => [entry.worktree, checkpointSchema.parse(entry)])
      );
      this.snapshotName = manifest.snapshot;
      this.journalName = manifest.journal;
    } else {
      await this.recoverPublication();
      const existing = await readdir(this.directory);
      // do not reset a store whose manifest was lost
      if (existing.some((name) => name !== 'lock' && name !== 'identity'))
        throw new Error('analytics manifest missing');
      await this.publishCheckpoint();
      return;
    }
    this.journal = await privateFile(
      join(this.directory, this.journalName),
      constants.O_RDWR | constants.O_APPEND
    );
    const raw = await readPrivate(join(this.directory, this.journalName), maximumBytes);
    const complete = raw.lastIndexOf('\n') + 1;
    // repair only an interrupted trailing frame
    if (complete !== raw.length) await this.journal.truncate(Buffer.byteLength(raw.slice(0, complete)));
    // replay complete contiguous and integrity-checked frames only
    for (const line of raw.slice(0, complete).split('\n').filter(Boolean)) {
      // bound each frame before parsing
      if (Buffer.byteLength(line) > maximumFrame) throw new Error('analytics frame capacity');
      const envelope = JSON.parse(line) as { data: unknown; checksum: string };
      const frame = frameSchema.parse(envelope.data);
      // hash the persisted representation before adding optional defaults
      if (digest(JSON.stringify(envelope.data)) !== envelope.checksum || frame.seq !== this.sequence + 1)
        throw new Error('analytics frame invalid');
      this.apply(frame);
    }
    this.indexFacts();
    await this.recoverPublication(manifest);
  }

  // rebuild bounded byte counters from the published facts
  private indexFacts(): void {
    this.bytes = Buffer.byteLength(JSON.stringify(this.facts));
    this.dailyBytes.clear();
    // preserve each utc day as a separate capacity partition
    for (const fact of this.facts)
      this.dailyBytes.set(
        utcDay(fact.at),
        (this.dailyBytes.get(utcDay(fact.at)) ?? 0) + Buffer.byteLength(JSON.stringify(fact))
      );
  }

  // return only correlations with a still-valid join horizon
  openCorrelations(): readonly AnalyticsCorrelation[] {
    const now = this.now();
    return [...this.correlations.values()].flatMap((entry) => {
      // exact terminal proof can still close an expired pending entity
      if (entry.deadline > now) return [entry];
      return entry.family === 'prompt' || entry.family === 'question' ? [{ ...entry, expired: true as const }] : [];
    });
  }

  // look up a durable source event or secondary semantic receipt
  hasReceipt(id: string): boolean {
    return this.receipts.has(id);
  }

  // preserve schema one fact replay deduplication
  hasFactReceipt(id: string): boolean {
    return this.seen.has(id);
  }

  // coalesce missed source observations into finite startup or source coverage
  noteUnavailableObservation(at: number): void {
    // only this generation can publish its missing observations
    if (this.closing || !this.initializing && !this.ready) return;
    const reason = this.initializing ? 'startup' : 'source';
    const current = this.notices.find((gap) => gap.reason === reason);
    // one bounded interval per unavailable reason is enough
    if (current) {
      current.at = Math.min(current.at, at);
      current.until = Math.max(current.until!, at + 1);
    } else {
      this.notices.push({ at, until: at + 1, reason });
    }
    this.queueMaintenance();
  }

  // enqueue bounded metadata without awaiting disk on a source route
  record(transaction: AnalyticsTransaction, immediate = false): Promise<boolean> {
    return this.transaction(() => transaction, immediate, this.now());
  }

  // build source mutations only after earlier atomic events become visible
  recordSource(at: number, build: () => AnalyticsTransaction | undefined): Promise<boolean> {
    return this.transaction(build, false, at);
  }

  // share one ordering boundary for source facts and atomic git ledgers
  private transaction(build: () => AnalyticsTransaction | undefined, immediate: boolean, at: number): Promise<boolean> {
    // refuse capacity without silently acknowledging lost observations
    if (!this.available) {
      this.noteUnavailableObservation(at);
      return Promise.resolve(false);
    }
    // reserve a separate coalesced write for losses at the admission bound
    if (this.admitted >= 2048) {
      // an already synced open admission boundary covers later losses
      if (this.capacity.admission === undefined || at < this.capacity.admission) {
        this.admissionAt = Math.min(this.admissionAt ?? at, at);
        this.queueMaintenance();
      }
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolveResult) => {
      this.admitted += 1;
      let settled = false;
      // count queued and in-flight batches against the same hard bound
      const finish = (ok: boolean) => {
        // settle the callback once
        if (!settled) {
          settled = true;
          this.admitted -= 1;
          resolveResult(ok);
        }
      };
      this.pending.push({ at, build, resolve: finish });
      // coalesce a short bounded write batch
      if (immediate || this.pending.length >= 64) {
        void this.flush();
      } else if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined;
          void this.flush();
        }, 50);
        this.flushTimer.unref();
      }
    });
  }

  // commit bounded loss notices even when no later observation is admissible
  private queueMaintenance(): void {
    // never queue work against an unpublished store
    if (!this.ready || this.maintenanceQueued || !this.notices.length && this.admissionAt === undefined) return;
    this.maintenanceQueued = true;
    this.serial = this.serial.then(async () => {
      const gaps = this.notices.splice(0);
      const admission = this.admissionAt;
      this.admissionAt = undefined;
      this.maintenanceGaps = gaps;
      this.maintenanceAdmission = admission;
      try {
        // a failed generation retains its dirty marker instead
        if (!this.ready) return;
        await this.fenced();
        // span all missing startup observations up to the ready boundary
        for (const gap of gaps) {
          // source overflows already carry their last observed loss
          if (gap.reason === 'startup') gap.until = Math.max(gap.until!, this.now());
        }
        const capacity = admission === undefined || (this.capacity.admission ?? Infinity) <= admission ? undefined : {
          ...this.capacity,
          admission: Math.min(this.capacity.admission ?? admission, admission)
        };
        // avoid spending reserved disk space on repeated open notices
        if (gaps.length || capacity !== undefined) await this.append(this.frame({ gaps }, capacity), true);
      } catch {
        this.ready = false;
        this.problem ??= 'write';
      } finally {
        this.maintenanceGaps = [];
        this.maintenanceAdmission = undefined;
        this.maintenanceQueued = false;
        this.queueMaintenance();
      }
    });
  }

  // validate a fence before a write or read publication
  private async fenced(): Promise<void> {
    const root = await lstat(this.directory);
    const current = await lstat(join(this.directory, 'lock'));
    const held = await this.lock?.stat();
    // a changed root or lock inode revokes this owner before publication
    if (
      !this.holder ||
      this.holder.exitCode !== null ||
      this.holder.signalCode !== null ||
      !held ||
      root.dev !== this.rootIdentity?.dev ||
      root.ino !== this.rootIdentity.ino ||
      held.dev !== current.dev ||
      held.ino !== current.ino
    )
      throw new Error('analytics fence unavailable');
  }

  // serialize every mutation and resolve receipts only after sync
  async flush(): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const batch = this.pending.splice(0, 64);
    // avoid creating empty writer work
    if (!batch.length) return this.serial;
    this.serial = this.serial.then(async () => {
      try {
        // stop unavailable generation
        if (!this.ready) throw new Error('analytics generation unavailable');
        await this.fenced();
        // keep each transaction atomic even when adjacent ids overlap
        for (const item of batch) {
          // a failed lifetime generation cannot consume another source event
          if (!this.ready) throw new Error('analytics generation unavailable');
          const transaction = item.build();
          item.resolve(transaction === undefined || await this.writeTransaction(transaction, item.at));
        }
      } catch {
        this.ready = false;
        this.problem ??= 'write';
        batch.forEach((item) => item.resolve(false));
      }
    });
    await this.serial;
    // drain the next bounded batch without blocking source handlers
    if (this.pending.length) void this.flush();
  }

  // construct a strict frame before any durable write
  private frame(transaction: AnalyticsTransaction, capacity?: CapacityState): JournalFrame {
    return frameSchema.parse({
      version: 1,
      seq: this.sequence + 1,
      facts: transaction.facts ?? [],
      gaps: transaction.gaps ?? [],
      ledger: transaction.ledger ?? [],
      checkpoints: transaction.checkpoints ?? [],
      recoveries: transaction.recoveries ?? [],
      ...(transaction.correlations?.length ? { correlations: transaction.correlations } : {}),
      ...(transaction.receipts?.length ? { receipts: transaction.receipts } : {}),
      ...(capacity === undefined ? {} : { capacity })
    });
  }

  // reserve physical suffix space for independently durable uncertainty
  private async append(frame: JournalFrame, reserved = false, authorized?: () => boolean): Promise<boolean> {
    const data = JSON.stringify(frame);
    const text = `${JSON.stringify({ data: frame, checksum: digest(data) })}\n`;
    const size = Buffer.byteLength(text);
    const limit = maximumBytes - (reserved ? 0 : reserveBytes);
    // no oversized frame may reach the published suffix
    if (size > maximumFrame) throw new CheckpointCapacity();
    // rotating cannot help a write already using reserved capacity
    if ((await this.journal!.stat()).size + size > limit) throw new CheckpointCapacity(!reserved);
    // normal records also retain disk headroom for coherent publication
    if (!reserved) {
      const space = await statfs(this.directory);
      // refuse facts before consuming the reserved coverage budget
      if (space.bavail * space.bsize < this.bytes * 2 + size + 1_048_576) throw new CheckpointCapacity();
    }
    await this.fenced();
    // linearize conditional inventory after every awaited prerequisite
    if (authorized && !authorized()) return false;
    await this.journal!.writeFile(text, 'utf8');
    await this.journal!.sync();
    await this.fenced();
    this.apply(frame);
    return true;
  }

  // retain capacity loss under the same authority as its rejected observation
  private async markCapacity(kind: keyof CapacityState, at: number, authorized?: () => boolean): Promise<void> {
    // repeat failures remain covered by the first open boundary
    if (this.capacity[kind] !== undefined && this.capacity[kind]! <= at) return;
    await this.append(this.frame({}, { ...this.capacity, [kind]: at }), true, authorized);
  }

  // validate aggregate index growth and atomically write exact source mutations
  private async writeTransaction(transaction: AnalyticsTransaction, at: number): Promise<boolean> {
    let dropped = Math.min(at, this.now());
    // project each attempt from the frontier it will actually append to
    const publish = async () => {
      // stale authority does not assert either capacity or recovery
      if (transaction.authorized && !transaction.authorized()) return false;
      // refuse cardinalities before parsing an oversized atomic event
      if ((transaction.facts?.length ?? 0) > 512 || (transaction.gaps?.length ?? 0) > 32 ||
        (transaction.ledger?.length ?? 0) > 1024 || (transaction.checkpoints?.length ?? 0) > 64 ||
        (transaction.recoveries?.length ?? 0) > 64 || (transaction.correlations?.length ?? 0) > 512 ||
        (transaction.receipts?.length ?? 0) > 512) {
        await this.markCapacity('writer', dropped, transaction.authorized);
        return false;
      }
      const frame = this.frame(transaction);
      const staged = new Map<string, string>();
      const fresh: AnalyticsFact[] = [];
      // reject conflicting fact ids but retain exact old receipts
      for (const fact of frame.facts) {
        const prior = this.seen.get(fact.id)?.hash ?? staged.get(fact.id);
        const hash = digest(JSON.stringify(fact));
        // one id cannot represent two distinct measurements
        if (prior !== undefined && prior !== hash) throw new Error('analytics receipt conflict');
        // exact repeats do not advance capacity or change the read model
        if (prior === undefined) fresh.push(fact);
        staged.set(fact.id, hash);
      }
      // exact fact replays and other truly empty writes need no new frontier
      if (!fresh.length && !frame.gaps.length && !frame.ledger.length && !frame.checkpoints.length &&
        !frame.recoveries.length && !frame.correlations?.length && !frame.receipts?.length) return true;
      const receipts = new Map<string, number>();
      // accept only exact receipt identities in the entire atomic event
      for (const receipt of frame.receipts ?? []) {
        const prior = receipts.get(receipt.id);
        // one atomic event cannot claim conflicting receipt times
        if (prior !== undefined && prior !== receipt.at) throw new Error('analytics source receipt conflict');
        receipts.set(receipt.id, receipt.at);
      }
      const knownReceipts = [...receipts.keys()].filter((id) => this.receipts.has(id)).length;
      // do not acknowledge a mixed replay and fresh transaction as atomic
      if (knownReceipts) return knownReceipts === receipts.size;

      const daily = new Map<number, number>();
      let bytes = this.bytes;
      // project exact day partitions alongside the whole fact budget
      for (const fact of fresh) {
        // late timings also lose coverage at the beginning of their interval
        dropped = Math.min(dropped, fact.startedAt ?? fact.at);
        const day = utcDay(fact.at);
        const size = Buffer.byteLength(JSON.stringify(fact));
        daily.set(day, (daily.get(day) ?? this.dailyBytes.get(day) ?? 0) + size);
        bytes += size + 1;
      }
      let correlations = this.correlations.size;
      const stagedCorrelations = new Map<string, boolean>();
      // count the final projected open-state cardinality without copying the index
      for (const entry of frame.correlations ?? []) {
        const before = stagedCorrelations.get(entry.key) ?? this.correlations.has(entry.key);
        const after = entry.value !== undefined;
        correlations += Number(after) - Number(before);
        stagedCorrelations.set(entry.key, after);
      }
      const ledger = new Set(frame.ledger.filter((entry) => !this.ledger.has(entry.key)).map((entry) => entry.key));
      const checkpoints = new Set(frame.checkpoints.filter((entry) => !this.checkpoints.has(entry.worktree)).map((entry) => entry.worktree));
      const gaps = this.gaps.length + frame.gaps.length;
      const gapLimit = maximumIndexes - 32;
      const partitions: Array<readonly [used: number, limit: number]> = [
        [this.facts.length + fresh.length, this.limits.facts],
        [bytes, this.limits.bytes],
        [this.seen.size + fresh.length, this.limits.indexes],
        [this.ledger.size + ledger.size, this.limits.indexes],
        [this.receipts.size + receipts.size, this.limits.indexes],
        [this.checkpoints.size + checkpoints.size, this.limits.indexes],
        [correlations, maximumCorrelations],
        ...[...daily.values()].map((used) => [used, this.limits.dailyBytes] as const)
      ];
      // a rotation can grow a partition through checkpointed expiry evidence
      if (gaps > gapLimit || partitions.some(([used, limit]) => used > limit)) {
        await this.markCapacity('writer', dropped, transaction.authorized);
        return false;
      }

      let candidate = { ...frame, facts: fresh };
      const recovery = this.capacity.writer;
      const today = utcDay(this.now());
      // use the same projection for strict headroom including the extra closed gap
      const room = gaps + 1 < gapLimit &&
        partitions.every(([used, limit]) => used < limit) &&
        (daily.get(today) ?? this.dailyBytes.get(today) ?? 0) < this.limits.dailyBytes;
      // only a new fact with room remaining can close the historical loss
      if (recovery !== undefined && fresh.length && frame.gaps.length < 32 && room) {
        const recovered = this.frame(
          { ...transaction, facts: fresh, gaps: [...frame.gaps, this.closedCapacity(recovery)] },
          { ...this.capacity, writer: undefined }
        );
        const encoded = Buffer.byteLength(JSON.stringify({ data: recovered, checksum: '0'.repeat(64) })) + 1;
        // a saturated recovery frame must not consume the remaining suffix reserve
        if (encoded <= maximumFrame && (await this.journal!.stat()).size + encoded < maximumBytes - reserveBytes)
          candidate = recovered;
      }
      return this.append(candidate, false, transaction.authorized);
    };
    try {
      return await publish();
    } catch (error) {
      // a full suffix may rotate before the same transaction is retried
      if (!(error instanceof CheckpointCapacity)) throw error;
      // an obsolete conditional write does not report writer loss or trigger rotation
      if (transaction.authorized && !transaction.authorized()) return false;
      // keep ordinary frame or disk pressure separate from publication capacity
      if (!error.rotate) {
        await this.markCapacity('writer', dropped, transaction.authorized);
        return false;
      }
      try {
        await this.publishCheckpoint();
      } catch (retryError) {
        // preserve the previous coherent frontier on checkpoint capacity
        if (!(retryError instanceof CheckpointCapacity)) throw retryError;
        await this.markCapacity('checkpoint', dropped);
        // mark writer loss only while the source transaction is still authoritative
        if (!transaction.authorized || transaction.authorized()) await this.markCapacity('writer', dropped, transaction.authorized);
        return false;
      }
      try {
        return await publish();
      } catch (retryError) {
        // no second rotation is needed to establish this observation was lost
        if (!(retryError instanceof CheckpointCapacity)) throw retryError;
        // keep a revoked conditional retry out of the writer loss interval
        if (!transaction.authorized || transaction.authorized()) await this.markCapacity('writer', dropped, transaction.authorized);
        return false;
      }
    }
  }

  // preserve at least the affected observation instant in half open queries
  private closedCapacity(at: number): AnalyticsGap {
    return { at, until: Math.max(at + 1, this.now()), reason: 'capacity' };
  }

  // apply exactly one synced or recovered ordered transaction
  private apply(frame: JournalFrame): void {
    this.sequence = frame.seq;
    // use the fact identity as the only replay dedupe authority
    for (const fact of frame.facts) {
      const hash = digest(JSON.stringify(fact));
      const prior = this.seen.get(fact.id);
      /* preserve exact receipt identity */ if (prior && prior.hash !== hash)
        throw new Error('analytics receipt conflict');
      /* preserve exact receipt identity */ if (!prior) {
        this.facts.push(fact);
        this.bytes += Buffer.byteLength(JSON.stringify(fact)) + 1;
        this.dailyBytes.set(
          utcDay(fact.at),
          (this.dailyBytes.get(utcDay(fact.at)) ?? 0) + Buffer.byteLength(JSON.stringify(fact))
        );
        this.seen.set(fact.id, { hash, day: utcDay(fact.at) });
      }
    }
    // close only the exact observed outage family and scope
    for (const recovery of frame.recoveries) {
      /* visit each bounded observation */ for (const gap of this.gaps) {
        /* preserve scoped coverage history */ if (
          gap.family === 'commits' &&
          (gap.reason === recovery.reason || recovery.reason === 'retired' && recovery.worktree !== undefined) &&
          gap.worktree === recovery.worktree &&
          gap.until === undefined
        )
          gap.until = Math.max(gap.at + 1, recovery.at);
      }
    }
    // cursor coverage is committed with the matching git facts
    for (const checkpoint of frame.checkpoints) this.checkpoints.set(checkpoint.worktree, checkpoint);
    // a successful observation closes its exact scoped outage without erasing history
    for (const checkpoint of frame.checkpoints) {
      // a partial inventory cannot recover a scoped outage
      if (checkpoint.recover === false) continue;
      /* visit each bounded observation */ for (const gap of this.gaps) {
        /* preserve scoped coverage history */ if (gap.family === 'commits' && gap.worktree === checkpoint.worktree && gap.until === undefined)
          gap.until = Math.max(gap.at + 1, checkpoint.at);
      }
    }
    this.gaps.push(...frame.gaps);
    // compact only exact coverage partitions and preserve finite outage ends
    if (frame.gaps.length && this.gaps.length >= this.gapCompactAt) {
      this.gaps = this.compactGaps(this.gaps);
      this.gapCompactAt = Math.min(maximumIndexes - 64, Math.max(gapTarget + 1, 2 * this.gaps.length));
    }
    // replace exactly one persisted capacity state when a transition is present
    if (frame.capacity !== undefined) this.capacity = frame.capacity;
    // update pending lifecycle state only with its synced source receipts
    for (const entry of frame.correlations ?? []) {
      // a deletion cannot affect any other correlation
      if (entry.value === undefined) this.correlations.delete(entry.key);
      else this.correlations.set(entry.key, entry.value);
    }
    // source receipts also apply to transactions with no facts
    for (const receipt of frame.receipts ?? []) this.receipts.set(receipt.id, receipt.at);
    // git ledgers are atomically coupled to the matching observations
    for (const entry of frame.ledger) this.ledger.set(entry.key, entry.day);
  }

  // coalesce only gaps that share coverage, exact scope and recovery semantics
  private compactGaps(gaps: AnalyticsGap[]): AnalyticsGap[] {
    const groups = new Map<string, AnalyticsGap>();
    // a finite envelope never becomes an open outage
    for (const gap of gaps) {
      const key = JSON.stringify([gap.family ?? 'all', gap.worktree, gap.reason, gap.until === undefined]);
      const prior = groups.get(key);
      // preserve reason and scope even when distant coverage is conservatively merged
      if (prior === undefined) groups.set(key, { ...gap });
      else {
        prior.at = Math.min(prior.at, gap.at);
        // an open recovery key cannot absorb or manufacture a closed endpoint
        if (prior.until !== undefined && gap.until !== undefined) prior.until = Math.max(prior.until, gap.until);
      }
    }
    return [...groups.values()];
  }

  // expose exact opaque open git gaps for a fresh complete inventory
  openGitGaps(): readonly AnalyticsGap[] {
    return this.gaps.filter((gap) => gap.family === 'commits' && gap.until === undefined)
      .map((gap) => ({ ...gap }));
  }

  // serialize conditional git transactions with all other queued work
  recordGit(
    input: {
      type: string;
      worktree?: string;
      at: number;
      checkpoint?: string;
      candidates?: readonly { global: string; worktree: string }[];
      baseline?: boolean;
      gap?: 'incarnation' | 'enumeration';
      recover?: false;
      reason?: string;
    },
    authorized?: () => boolean
  ): Promise<boolean> {
    // bound conditional work independently of source write batching
    if (!this.available || this.gitAdmitted >= 128) return Promise.resolve(false);
    this.gitAdmitted += 1;
    const operation = this.gitSerial
      .then(() => this.applyGit(input, authorized))
      .finally(() => {
        this.gitAdmitted -= 1;
      });
    this.gitSerial = operation.catch(() => false);
    return operation;
  }

  // serialize conditional observations before deciding which commit scope is new
  private async applyGit(
    input: {
      type: string;
      worktree?: string;
      at: number;
      checkpoint?: string;
      candidates?: readonly { global: string; worktree: string }[];
      baseline?: boolean;
      gap?: 'incarnation' | 'enumeration';
      recover?: false;
      reason?: string;
    },
    authorized?: () => boolean
  ): Promise<boolean> {
    // rejected observations never advance the caller's head cursor
    if (!this.available) return false;
    await this.flush();
    await this.serial;
    const previousCheckpoint = input.worktree ? this.checkpoints.get(input.worktree) : undefined;
    const baselineGap: AnalyticsGap[] =
      input.baseline && input.worktree
        ? [
            {
              at: previousCheckpoint?.at ?? this.startedAt,
              until: input.at,
              worktree: input.worktree,
              family: 'commits',
              reason: 'incarnation'
            }
          ]
        : [];
    const ledger: Array<{ key: string; day: number }> = [];
    const facts: AnalyticsFact[] = [];
    const day = utcDay(input.at);
    // only the declared coarse coverage vocabulary is persisted
    if (input.type === 'recovered')
      return this.record({
        authorized,
        recoveries: [
          recoverySchema.parse(input.reason ? { at: input.at, reason: input.reason, worktree: input.worktree } : {})
        ]
      });
    // retirement is an observed boundary rather than a perpetual collector outage
    if (input.type === 'gap')
      return this.record({
        authorized,
        gaps: [
          {
            at: input.at,
            worktree: input.worktree,
            ...(input.reason === 'retired' ? { until: input.at } : {}),
            family: 'commits',
            reason:
              input.reason === 'inventory' ||
              input.reason === 'missed' ||
              input.reason === 'capacity' ||
              input.reason === 'poll' ||
              input.reason === 'retired'
                ? input.reason
                : 'source'
          }
        ]
      });
    // keep seen keys for the full advertised report horizon
    for (const candidate of input.candidates ?? []) {
      const globalKnown = this.ledger.has(candidate.global);
      const worktreeKnown = this.ledger.has(candidate.worktree);
      ledger.push({ key: candidate.global, day }, { key: candidate.worktree, day });
      // never attribute commit observations to an agent
      if (!worktreeKnown && input.worktree)
        facts.push({
          id: this.project('git-observation', candidate.worktree, String(day))!,
          metric: 'commits',
          value: 1,
          at: input.at,
          worktree: input.worktree,
          global: !globalKnown
        });
    }
    return this.record({
      facts,
      ledger,
      authorized,
      checkpoints:
        input.worktree && input.checkpoint
          ? [
              {
                worktree: input.worktree,
                key: input.checkpoint,
                at: input.at,
                baseline: input.baseline === true,
                ...(input.recover === false ? { recover: false as const } : {}),
                since: previousCheckpoint?.since ?? previousCheckpoint?.at ?? input.at
              }
            ]
          : [],
      gaps: [
        ...baselineGap,
        ...(input.gap
          ? [{ at: input.at, worktree: input.worktree, family: 'commits' as const, reason: input.gap }]
          : [])
      ]
    });
  }

  // revalidate the lifetime fence before an authenticated read publication
  async canRead(): Promise<boolean> {
    // startup is not lost lock ownership and must not poison later reads
    if (!this.ready) return false;
    try {
      await this.fenced();
      return this.ready;
    } catch {
      this.ready = false;
      this.problem = 'lock';
      return false;
    }
  }

  // expose one coherent bounded read snapshot without file reads
  summary(filter: AnalyticsFilter): AnalyticsSummary & { nextOffset?: number } {
    return summarizeAnalytics({
      facts: this.facts,
      archive: this.archive,
      gaps: [...this.gaps, ...this.notices, ...this.maintenanceGaps],
      filter,
      now: this.now(),
      startedAt: this.startedAt,
      ready: this.ready,
      reason: this.readProblem(),
      correlations: this.openCorrelations(),
      gitReady: filter.worktree ? this.checkpoints.has(filter.worktree) : this.checkpoints.size > 0,
      gitScopes: [...this.checkpoints.keys()],
      gitSince: new Map([...this.checkpoints].map(([id, checkpoint]) => [id, checkpoint.since ?? checkpoint.at])),
      gitStatus: this.gitCoverage?.()
    });
  }

  // expose live loss immediately without altering the historical coverage partitions
  private readProblem(): string | undefined {
    return this.problem ?? (this.initializing ? 'initializing'
      : Object.values(this.capacity).some((at) => at !== undefined) ||
        this.admissionAt !== undefined || this.maintenanceAdmission !== undefined ? 'capacity' : undefined);
  }

  // return allowlisted detail only within the supported retention window
  details(filter: AnalyticsFilter): AnalyticsDetails & { nextOffset?: number } {
    const detailFrom = utcDay(this.now()) - 89 * dayMs;
    // retain detailed observations only inside supported windows
    if (!this.ready || filter.from < detailFrom)
      return {
        version: 1,
        status: 'unavailable',
        events: [],
        generation: this.sequence,
        reasons: ['detail-unavailable']
      };
    const all = this.facts
      .filter(
        (fact) =>
          matches(fact, filter) &&
          fact.metric !== 'nativeUnavailable' &&
          fact.metric !== 'timingUnavailable' &&
          (fact.metric !== 'commits' ||
            (filter.group !== 'agent' &&
              filter.agent === undefined &&
              filter.kind === undefined &&
              filter.tool === undefined &&
              (filter.worktree !== undefined || fact.global !== false)))
      )
      .flatMap((fact) => {
        // split only observed interval contributions without changing persisted receipts
        if (fact.startedAt !== undefined && ['workingMs', 'waitingMs'].includes(fact.metric)) {
          const start = Math.max(filter.from, fact.startedAt);
          const end = Math.min(filter.to, fact.at);
          return end > start ? [{ ...fact, startedAt: start, at: end, value: end - start }] : [];
        }
        return fact.at >= filter.from && fact.at < filter.to ? [fact] : [];
      });
    const offset = filter.offset ?? 0;
    const reason = this.readProblem();
    return {
      version: 1,
      status: reason ? 'partial' : 'ready',
      events: all.slice(offset, offset + 200),
      generation: this.sequence,
      ...(all.length > offset + 200 ? { nextOffset: offset + 200 } : {}),
      reasons: reason ? [reason] : []
    };
  }

  // checkpoint all derived partitions behind a single synced publication root
  async checkpoint(): Promise<void> {
    // a failed generation preserves its suffix rather than republishing stale state
    if (!this.ready) return;
    this.queueMaintenance();
    await this.flush();
    this.serial = this.serial.then(async () => {
      try {
        // stop any generation invalidated by pending work
        if (!this.ready) return;
        await this.fenced();
        try {
          await this.publishCheckpoint();
        } catch (error) {
          // keep the previous manifest and exact suffix on representability failure
          if (!(error instanceof CheckpointCapacity)) throw error;
          await this.markCapacity('checkpoint', this.now());
        }
      } catch {
        this.ready = false;
        this.problem ??= 'write';
      }
    });
    await this.serial;
  }

  // build and validate the exact recovery candidate before opening publication files
  private checkpointCandidate(): Snapshot {
    const cutoff = utcDay(this.now()) - 89 * dayMs;
    const summaryCutoff = utcDay(this.now()) - 364 * dayMs;
    const expired: AnalyticsFact[] = [];
    const retained: AnalyticsFact[] = [];
    const correlations: AnalyticsCorrelation[] = [];
    const seen = new Map([...this.seen].filter(([, entry]) => entry.day >= summaryCutoff));
    // split detailed facts by the same frontier recovery publishes
    for (const fact of this.facts) (fact.at < cutoff ? expired : retained).push(fact);
    // expire pair timing without inventing an answer or cancellation
    for (const entry of this.correlations.values()) {
      // no replay or historical gauge is advertised beyond the retained horizon
      if (entry.deadline < summaryCutoff) continue;
      // retain exact live state separately from unavailable pending tombstones
      if (entry.deadline > this.now()) {
        correlations.push(entry);
        continue;
      }
      // unconfirmed pending endpoints remain unavailable until exact closure
      if (entry.family === 'prompt' || entry.family === 'question')
        correlations.push({ ...entry, expired: true, monotonic: 0 });
      // a checkpointed tombstone already has its eventual coverage marker
      if (entry.expired) continue;
      const { key, family, deadline, agent, worktree, conversation, kind, transport } = entry;
      const marker = analyticsFact.parse({
        id: this.project('expired-correlation', key, String(deadline)),
        at: deadline, metric: 'timingUnavailable', value: 1, family, agent, worktree, conversation, kind, transport
      });
      // emit the typed expiry exactly once with the same durable checkpoint
      if (!seen.has(marker.id)) {
        (marker.at < cutoff ? expired : retained).push(marker);
        seen.set(marker.id, { hash: digest(JSON.stringify(marker)), day: utcDay(marker.at) });
      }
    }
    const archive = [...this.archive, ...archiveFacts(expired)].filter((row) => row.day >= summaryCutoff);
    const capacity = { ...this.capacity };
    const gaps = this.gaps.filter((gap) => (gap.until ?? this.now()) >= summaryCutoff);
    // a representable publication proves checkpoint space again
    if (capacity.checkpoint !== undefined) {
      gaps.push(this.closedCapacity(capacity.checkpoint));
      delete capacity.checkpoint;
    }
    // release admission capacity only when the bounded queue has drained
    if (this.admitted === 0 && capacity.admission !== undefined) {
      gaps.push(this.closedCapacity(capacity.admission));
      delete capacity.admission;
    }
    return {
      version: 1,
      frontier: this.sequence,
      startedAt: this.startedAt,
      facts: retained,
      archive,
      gaps: gaps.length > gapTarget ? this.compactGaps(gaps) : gaps,
      seen: [...seen],
      ledger: [...this.ledger].filter(([, day]) => day >= summaryCutoff),
      checkpoints: [...this.checkpoints.values()],
      correlations,
      receipts: [...this.receipts].filter(([, at]) => at >= summaryCutoff).map(([id, at]) => ({ id, at })),
      capacity
    };
  }

  // stage only validated names and file bytes under the exact publication intent
  private async writeStage(name: string, text: string): Promise<void> {
    const file = await privateFile(join(this.directory, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
  }

  // reject unlink aliases and tolerate only genuinely absent staging files
  private async discardStage(name: string): Promise<void> {
    const path = join(this.directory, name);
    try {
      const file = await privateFile(path, constants.O_RDONLY);
      await file.close();
      await unlink(path);
    } catch (error) {
      // interrupted staging need not have created every listed file
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  // compare both exact names rather than trusting a frontier or filename prefix
  private matchesPublication(names: Publication['next'] | undefined, manifest: Publication['next']): boolean {
    return names?.snapshot === manifest.snapshot && names.journal === manifest.journal;
  }

  // recover one atomic checkpoint intent without resetting acknowledged evidence
  private async recoverPublication(manifest?: Manifest): Promise<void> {
    await this.fenced();
    let intent: Publication | undefined;
    try {
      intent = publicationSchema.parse(JSON.parse(await readPrivate(join(this.directory, 'publication'), 1024)));
    } catch (error) {
      // a partial scratch intent is never authority to stage store files
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // unpublished scratch does not reference any durable facts
    await this.discardStage('publication.tmp');
    // schema one stores without an intent require no cleanup
    if (!intent) return;
    await this.retirePublication(intent, manifest);
  }

  // remove only exact unreferenced artifacts after identifying the published side
  private async retirePublication(intent: Publication, manifest?: Publication['next']): Promise<void> {
    const suffix = intent.next.snapshot.slice('snapshot-'.length, -'.json'.length);
    const stages = [`pending-${suffix}`, `manifest-${suffix}`];
    // an unacknowledged new suffix must be empty even if its files were staged
    if (!manifest || !this.matchesPublication(intent.next, manifest)) {
      // a missing prior publication can never become an empty store
      if (manifest ? !this.matchesPublication(intent.previous, manifest) : intent.previous !== undefined)
        throw new Error('analytics publication ancestry unavailable');
      // bootstrap may have created only the files named by its durable intent
      if (!manifest) {
        const allowed = new Set(['lock', 'identity', 'publication', intent.next.snapshot, intent.next.journal, ...stages]);
        // refuse any independent sign of a retained store
        if ((await readdir(this.directory)).some((name) => !allowed.has(name)))
          throw new Error('analytics bootstrap conflicts with retained data');
      }
      try {
        // never delete a possibly acknowledged suffix
        if (await readPrivate(join(this.directory, intent.next.journal), 0))
          throw new Error('analytics unpublished journal not empty');
      } catch (error) {
        // staging may have stopped before creating its suffix
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      stages.push(intent.next.journal, intent.next.snapshot);
    } else if (intent.previous) {
      // a coherent published frontier supersedes only its immediate prior files
      stages.push(intent.previous.journal, intent.previous.snapshot);
    }
    await this.fenced();
    // never retire an entry still referenced by the manifest
    for (const name of stages) {
      // preserve all live recovery anchors
      if (name === manifest?.journal || name === manifest?.snapshot)
        throw new Error('analytics publication references live file');
      await this.discardStage(name);
    }
    await syncDirectory(this.directory);
    await this.discardStage('publication');
    await syncDirectory(this.directory);
  }

  // publish immutable state before pruning any previously referenced file
  private async publishCheckpoint(): Promise<void> {
    const snapshot = this.checkpointCandidate();
    const bytes = JSON.stringify(snapshot);
    // validate the exact persisted bytes with the same strict recovery schema
    if (snapshot.archive.length > this.limits.archive || snapshot.checkpoints.length > this.limits.indexes ||
      Buffer.byteLength(bytes) > maximumBytes * 2 || !snapshotSchema.safeParse(JSON.parse(bytes)).success)
      throw new CheckpointCapacity();
    const space = await statfs(this.directory);
    // stage without deleting the previous publication to manufacture space
    if (space.bavail * space.bsize < Buffer.byteLength(bytes) * 2 + 1_048_576)
      throw new CheckpointCapacity();
    const existing = new Set(await readdir(this.directory));
    const token = randomBytes(4).toString('hex');
    const suffix = `${this.sequence}-${token}`;
    const next = { snapshot: `snapshot-${suffix}.json`, journal: `journal-${this.sequence + 1}-${token}.jsonl` };
    // a staging collision must never overwrite referenced evidence
    if ([next.snapshot, next.journal, `pending-${suffix}`, `manifest-${suffix}`, 'publication', 'publication.tmp']
      .some((name) => existing.has(name))) throw new Error('analytics checkpoint staging occupied');
    const previous = this.journalName ? { snapshot: this.snapshotName, journal: this.journalName } : undefined;
    const intent = { next, previous };
    const temp = `pending-${suffix}`;
    const manifestTemp = `manifest-${suffix}`;
    let handle: FileHandle | undefined;
    let intentInstalled = false;
    let manifestInstalled = false;
    try {
      await this.fenced();
      await this.writeStage('publication.tmp', JSON.stringify(intent));
      await rename(join(this.directory, 'publication.tmp'), join(this.directory, 'publication'));
      intentInstalled = true;
      await syncDirectory(this.directory);
      await this.writeStage(temp, bytes);
      handle = await privateFile(
        join(this.directory, next.journal),
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND
      );
      await handle.sync();
      await rename(join(this.directory, temp), join(this.directory, next.snapshot));
      await syncDirectory(this.directory);
      const manifest: Manifest = { version: 1, frontier: this.sequence, ...next, checksum: digest(bytes) };
      await this.writeStage(manifestTemp, JSON.stringify(manifest));
      await this.fenced();
      await rename(join(this.directory, manifestTemp), join(this.directory, 'manifest.json'));
      manifestInstalled = true;
      await syncDirectory(this.directory);
      await this.journal?.close();
      this.journal = handle;
      this.journalName = next.journal;
      this.snapshotName = next.snapshot;
      this.facts = snapshot.facts;
      this.archive = snapshot.archive;
      this.gaps = snapshot.gaps;
      this.capacity = snapshot.capacity ?? {};
      this.ledger = new Map(snapshot.ledger);
      this.seen = new Map(snapshot.seen);
      this.correlations = new Map(snapshot.correlations?.map((entry) => [entry.key, entry]));
      this.receipts = new Map(snapshot.receipts?.map((entry) => [entry.id, entry.at]));
      this.indexFacts();
      await this.retirePublication(intent, next);
    } catch (error) {
      // leave a now-published or unfenced intent for startup to verify
      if (!manifestInstalled) {
        try {
          await this.fenced();
          // clean only this writer's exact unpublished staging set
          if (intentInstalled) await this.retirePublication(intent, previous);
          else await this.discardStage('publication.tmp');
        } catch {
          // the durable intent allows the next fenced owner to recover
        }
      }
      throw error;
    } finally {
      // never retain an unpublished descriptor
      if (handle !== this.journal) await handle?.close().catch(() => undefined);
    }
  }

  // detach sources before draining and releasing the generation fence
  async close(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const draining = this.finishClose();
    // a stuck optional collector must not hold the console shutdown indefinitely
    await Promise.race([
      draining,
      new Promise<void>((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, 2_000);
      })
    ]);
    clearTimeout(timer);
    // the unresolved drain retains its descriptors and dirty marker until io really settles
    void draining.catch(() => undefined);
  }

  // release the exact fence only after every accepted operation has settled
  private async finishClose(): Promise<void> {
    this.closing = true;
    clearInterval(this.checkpointTimer);
    clearTimeout(this.flushTimer);
    try {
      // release already admitted conditional work before claiming a clean generation
      while (this.pending.length) await this.flush();
      await this.gitSerial;
      // finish all accepted bounded work before clean publication
      while (this.pending.length) await this.flush();
      await this.serial;
      // only a successfully checkpointed owner may claim a clean shutdown
      if (this.ready) {
        await this.checkpoint();
        // retain the dirty boundary when a candidate is unrepresentable
        if (this.ready && this.capacity.checkpoint === undefined) {
          await this.fenced();
          await unlink(join(this.directory, 'running'));
          await syncDirectory(this.directory);
        }
      }
    } finally {
      this.ready = false;
      await this.release();
    }
  }

  // release only this process's exact descriptors and helper
  private async release(): Promise<void> {
    await this.journal?.close().catch(() => undefined);
    this.journal = undefined;
    // release the lock helper after outstanding file work has settled
    if (this.holder) {
      const holder = this.holder;
      this.holder = undefined;
      await new Promise<void>((resolveExit) => {
        /* release only the owned process */ if (holder.exitCode !== null || holder.signalCode !== null) {
          resolveExit();
          return;
        }
        holder.once('close', () => resolveExit());
        holder.stdin?.end();
      });
    }
    await this.lock?.close().catch(() => undefined);
    this.lock = undefined;
  }
}
