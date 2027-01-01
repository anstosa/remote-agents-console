import { createHash } from 'node:crypto';
import { constants, fstatSync, lstatSync, readFileSync, realpathSync, type BigIntStats } from 'node:fs';
import { mkdir, open, opendir, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { z } from 'zod';
import { parseCodexConductorCompactionDocument, type CodexCompactionDirectory, type CodexCompactionDocument } from './codex-conductor-compaction.js';
import { parseCodexHistoricalCheckpoint } from './codex-conductor-handoff.js';
import { codexConductorCatalogMaximumBytes } from './codex-conductor-holder.js';
export { codexCompactionColdParent } from './codex-conductor-compaction.js';

const unavailable = 'Conductor cold handoff unavailable';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,23})$/u);
const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u);
const filePin = z.object({ device: decimal, inode: decimal, size: z.number().int().positive(), sha256 }).strict();
const rolloutFile = /^rollout-(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3])-[0-5]\d-[0-5]\d-([0-9a-f-]{36})\.jsonl$/u;
const datedParts = [/^\d{4}$/u, /^(0[1-9]|1[0-2])$/u, /^(0[1-9]|[12]\d|3[01])$/u];
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const writeFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const maximumJournal = 96 * 1024;
const maximumHeaderMetadata = 256 * 1024;
// native stores the complete tool catalogue beside ordinary session metadata
const maximumHeader = maximumHeaderMetadata + codexConductorCatalogMaximumBytes;
const maximumEntries = 4096;
export const codexConductorColdRolloutMaximum = 128 * 1024 * 1024;

const coldHandoffBase = z.object({
  schema: z.literal('rac-codex-conductor-cold-handoff/v1'),
  threadId: z.string().regex(uuid),
  restoreGeneration: z.string().uuid(),
  predecessor: z.object({ allocationId: z.string().regex(/^[a-f0-9]{32}$/u), holderId: identifier, generation: identifier,
    epoch: z.number().int().positive().safe(), descriptorSha256: sha256, activationSha256: sha256, retirementSha256: sha256 }).strict(),
  rollout: filePin.extend({ relativePath: z.string().max(180), size: z.number().int().positive().max(codexConductorColdRolloutMaximum) }).strict(),
  journal: filePin.extend({ size: z.number().int().positive().max(maximumJournal) }).strict(),
}).strict();
// absence is explicit and never derives from a failed checkpoint read
export const codexConductorColdHandoffSchema = z.union([
  coldHandoffBase.extend({ checkpointSha256: sha256 }),
  coldHandoffBase.extend({ checkpointSha256: z.null() }),
]);

export type CodexConductorColdHandoff = Readonly<z.infer<typeof codexConductorColdHandoffSchema>>;
/** derive the exact first owner from the separately verified sealed retirement link */
export function codexConductorColdPredecessorHolder(handoff: CodexConductorColdHandoff) {
  return { holderId: handoff.predecessor.holderId, generation: handoff.predecessor.generation, controllerEpoch: handoff.predecessor.epoch };
}

type Roots = Readonly<{ home: CodexCompactionDirectory; compaction: CodexCompactionDirectory }>;
type Directory = Readonly<{ fd: FileHandle; named: string; identity: BigIntStats }>;
type File = Readonly<{ fd: FileHandle; named: string; parent: Directory; identity: BigIntStats }>;
type Expected = Readonly<{ threadId: string; cwd: string; accountDigest: string; ownerAgentId: string; placeId: string; model: string; effort: string }>;
type RolloutSource = Pick<Expected, 'threadId' | 'cwd'> & Readonly<{ source: Roots; current(): boolean }>;
type Stage = Expected & RolloutSource & Readonly<{ target: Roots; prior: CodexConductorColdHandoff['predecessor']; restoreGeneration: string;
  journalSha256: string }>;
type Verify = Expected & Readonly<{ roots: Roots; handoff: CodexConductorColdHandoff; preparedMount?: true; current(): boolean }>;
type Verified = Readonly<{ document: CodexCompactionDocument; current(): boolean }>;
type Fds = FileHandle[];

// compare the selected file generation without following a replacement pathname
function stamp(value: BigIntStats): string {
  return [value.dev, value.ino, value.uid, value.mode, value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(':');
}

// reject an unproved same-filesystem bind inside the private storage
function mount(fd: FileHandle): string {
  const id = /^mnt_id:[ \t]+([1-9]\d{0,19})$/mu.exec(readFileSync('/proc/self/fdinfo/' + fd.fd, 'ascii'))?.[1];
  if (id === undefined) throw new Error(unavailable);
  return id;
}

// require a private real directory at its original inode
function stillNamed(directory: Directory): boolean {
  const actual = fstatSync(directory.fd.fd, { bigint: true });
  const named = lstatSync(directory.named, { bigint: true });
  return actual.isDirectory() && named.isDirectory() && actual.dev === named.dev && actual.ino === named.ino
    && actual.dev === directory.identity.dev && actual.ino === directory.identity.ino && actual.uid === directory.identity.uid
    && named.uid === actual.uid && actual.mode === named.mode && (actual.mode & 0o7777n) === 0o700n
    && realpathSync(directory.named) === directory.named;
}

// anchor traversal in the already opened Linux directory
function anchor(directory: Directory): string {
  // only a still-named descriptor may select a child
  if (!stillNamed(directory)) throw new Error(unavailable);
  return '/proc/self/fd/' + directory.fd.fd;
}

// retain an actual nofollow directory within the expected owner root
async function directory(owning: Fds, root: CodexCompactionDirectory, child?: { parent: Directory; name: string }): Promise<Directory> {
  const named = child === undefined ? root.path : join(child.parent.named, child.name);
  const selected = child === undefined ? named : join(anchor(child.parent), child.name);
  const fd = await open(selected, readFlags | constants.O_DIRECTORY);
  owning.push(fd);
  const identity = await fd.stat({ bigint: true });
  const pin = { fd, named, identity };
  // the old and new storage use exact owner-private directories
  if (!stillNamed(pin) || Number(identity.uid) !== root.uid || root.uid !== process.getuid?.()
      || String(identity.dev) !== root.device || (child === undefined ? String(identity.ino) !== root.inode
        : mount(child.parent.fd) !== mount(fd))) throw new Error(unavailable);
  return pin;
}

// verify one exact single-link file and retain its description across all reads
async function sourceFile(parent: Directory, name: string, max: number, owning: Fds): Promise<File> {
  const named = join(anchor(parent), name);
  const fd = await open(named, readFlags);
  owning.push(fd);
  const identity = await fd.stat({ bigint: true });
  // the rolled source can never be an alias or device
  if (!identity.isFile() || identity.dev !== parent.identity.dev || identity.uid !== parent.identity.uid
      || identity.nlink !== 1n || (identity.mode & 0o7777n) !== 0o600n
      || identity.size < 1n || identity.size > BigInt(max) || mount(parent.fd) !== mount(fd)
      || stamp(lstatSync(named, { bigint: true })) !== stamp(identity)) throw new Error(unavailable);
  return { fd, named, parent, identity };
}

// follow neither an unproved rename nor a write to the original inode
function still(file: File): boolean {
  const initial = stamp(file.identity);
  return stillNamed(file.parent) && stamp(fstatSync(file.fd.fd, { bigint: true })) === initial
    && stamp(lstatSync(file.named, { bigint: true })) === initial;
}

// validate the native dated layout and exact thread without accepting alternate storage formats
function rolloutParts(path: string, threadId: string): readonly string[] {
  const parts = path.split('/');
  const name = rolloutFile.exec(parts[4] ?? '');
  // a cold handoff selects only the normal local persistent thread file
  if (parts.length !== 5 || parts[0] !== 'sessions' || !datedParts.every((test, i) => test.test(parts[i + 1]!))
      || name?.[1] !== parts.slice(1, 4).join('-') || name?.[2] !== threadId || !uuid.test(threadId)) throw new Error(unavailable);
  return parts;
}

// scan only the known dated native storage and refuse ambiguous or unsupported histories
async function findRollout(home: Directory, roots: Roots, threadId: string, owning: Fds): Promise<string> {
  let budget = maximumEntries;
  let found: string | undefined;
  // cap actual entries and close each pinned branch after scanning it
  async function walk(root: Directory, parts: readonly string[]): Promise<void> {
    // each branch is a real private directory under the exact retired home
    for await (const entry of await opendir(anchor(root))) {
      // an unknown entry could select an unsupported competing history
      if (budget-- === 0) throw new Error(unavailable);
      const component = datedParts[parts.length - 1];
      const next = [...parts, entry.name];
      // only the final native file can be the source
      if (component === undefined) {
        const relative = next.join('/');
        rolloutParts(relative, threadId);
        if (!entry.isFile() || found !== undefined) throw new Error(unavailable);
        found = relative;
      } else {
        // never descend a symlink or non-native storage name
        if (!entry.isDirectory() || !component.test(entry.name)) throw new Error(unavailable);
        const branch: Fds = [];
        try { await walk(await directory(branch, roots.home, { parent: root, name: entry.name }), next); }
        finally { await close(branch); }
      }
    }
  }
  await walk(await directory(owning, roots.home, { parent: home, name: 'sessions' }), ['sessions']);
  // absent or ambiguous evidence never becomes a resume source
  if (found === undefined) throw new Error(unavailable);
  return found;
}

// select one canonical native file under a pinned role home
async function rolloutParent(root: Directory, roots: Roots, relative: string, threadId: string, owning: Fds, create = false) {
  const parts = rolloutParts(relative, threadId);
  let parent = root;
  const parents = [root];
  // only the newly reserved target can create these fixed components
  for (const name of parts.slice(0, 4)) {
    if (create) await mkdir(join(anchor(parent), name), { mode: 0o700 });
    const next = await directory(owning, roots.home, { parent, name });
    if (create) await parent.fd.sync();
    parent = next;
    parents.push(parent);
  }
  return { parent, parents, name: parts[4]! };
}

// check the first native session record before treating the rest as history
async function checkHeader(file: File, expected: Pick<Expected, 'threadId' | 'cwd'>): Promise<void> {
  const bytes = Buffer.alloc(Math.min(Number(file.identity.size), maximumHeader));
  let offset = 0;
  let newline = -1;
  // tolerate short reads without searching outside the bounded first record
  while (offset < bytes.length && newline === -1) {
    const count = (await file.fd.read(bytes, offset, bytes.length - offset, offset)).bytesRead;
    if (count === 0) break;
    const match = bytes.subarray(offset, offset + count).indexOf(10);
    if (match >= 0) newline = offset + match;
    offset += count;
  }
  // raw history never leaves the private reader
  if (newline < 1) throw new Error(unavailable);
  const header = z.object({ type: z.literal('session_meta'), payload: z.object({ id: z.literal(expected.threadId),
    cwd: z.literal(expected.cwd), model_provider: z.literal('openai'),
    history_base: z.never().optional(), forked_from_id: z.null().optional(), parent_thread_id: z.null().optional() }).passthrough() })
    .passthrough().parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, newline))));
  const { dynamic_tools, ...metadata } = header.payload;
  const catalog = Array.isArray(dynamic_tools) ? dynamic_tools : undefined;
  // neither tool declarations nor unrelated metadata may consume the other's allowance
  if (catalog !== undefined && Buffer.byteLength(JSON.stringify(catalog)) > codexConductorCatalogMaximumBytes
    || Buffer.byteLength(JSON.stringify({ ...header, payload: catalog === undefined ? header.payload : metadata })) > maximumHeaderMetadata) {
    throw new Error(unavailable);
  }
}

// hash the exact bounded source or copy its bytes without preserving links
async function stream(file: File, check: () => boolean, output?: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  let bytes = 0;
  let last: number | undefined;
  // positional stream does not borrow another reader's offset
  for await (const chunk of file.fd.createReadStream({ autoClose: false, start: 0, end: Number(file.identity.size), highWaterMark: 1024 * 1024 })) {
    bytes += chunk.length;
    // stop before reading or copying outside the authorized generation
    if (bytes > Number(file.identity.size) || check() !== true) throw new Error(unavailable);
    hash.update(chunk);
    last = chunk.at(-1);
    if (output !== undefined) await output.writeFile(chunk);
  }
  // never truncate the final native record into a valid-looking publication
  if (bytes !== Number(file.identity.size) || last !== 10 || !still(file) || check() !== true) throw new Error(unavailable);
  return hash.digest('hex');
}

// preserve signed raw bytes separately from the projected structural parser result
async function journal(file: File, expected: Expected, sha: string): Promise<{ bytes: Buffer; document: CodexCompactionDocument }> {
  const buffer = Buffer.alloc(Number(file.identity.size) + 1);
  const count = (await file.fd.read(buffer, 0, buffer.length, 0)).bytesRead;
  const bytes = buffer.subarray(0, count);
  const { threadId, ownerAgentId, placeId, accountDigest, model, effort } = expected;
  const document = parseCodexConductorCompactionDocument(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  // both the old signed digest and the strict inactive scope must agree
  if (bytes.length !== Number(file.identity.size) || !still(file) || createHash('sha256').update(bytes).digest('hex') !== sha
      || document === undefined || document.active !== null || document.retained !== null
        && (parseCodexHistoricalCheckpoint(document.retained.checkpoint) === undefined
          || createHash('sha256').update(document.retained.checkpoint).digest('hex') !== document.retained.checkpointDigest)
      || document.scope.threadId !== threadId || document.scope.ownerAgentId !== ownerAgentId || document.scope.placeId !== placeId
      || document.scope.accountDigest !== accountDigest || document.scope.model !== model || document.scope.effort !== effort) throw new Error(unavailable);
  return { bytes, document };
}

// bind the last historical application to the exact retired physical owner
function ownerMatches(document: CodexCompactionDocument, prior: CodexConductorColdHandoff['predecessor']): boolean {
  const owner = document.cold?.applied.holder ?? document.retained?.holder;
  // the first inactive baseline has no history owner and is committed by the sealed predecessor
  if (owner === undefined) return document.retained === null && document.cold == null;
  return owner?.holderId === prior.holderId && owner.generation === prior.generation && owner.controllerEpoch <= prior.epoch;
}

// mint a fresh private file without replacing a prior or incomplete attempt
async function create(parent: Directory, name: string, owning: Fds): Promise<FileHandle> {
  const fd = await open(join(anchor(parent), name), writeFlags, 0o600);
  owning.push(fd);
  return fd;
}

// record only a fully flushed still-named publication
async function measured(parent: Directory, name: string, file: FileHandle, size: number, sha: string) {
  await file.sync();
  await parent.fd.sync();
  const identity = await file.stat({ bigint: true });
  // a pathname change after fsync cannot count as the original publication
  if (!identity.isFile() || identity.nlink !== 1n || identity.size !== BigInt(size) || identity.uid !== parent.identity.uid
      || (identity.mode & 0o7777n) !== 0o600n || stamp(lstatSync(join(anchor(parent), name), { bigint: true })) !== stamp(identity)) throw new Error(unavailable);
  return { device: String(identity.dev), inode: String(identity.ino), size, sha256: sha };
}

// close only descriptions opened by the current copy or observation
async function close(owning: Fds): Promise<void> {
  for (const handle of owning.reverse()) await handle.close().catch(() => undefined);
}

// compare only the expected tiny fresh top-level layout
async function exactNames(directory: Directory, expected: readonly string[]): Promise<boolean> {
  const found: string[] = [];
  // a foreign home or journal artifact cannot be silently adopted
  for await (const entry of await opendir(anchor(directory))) {
    if (!expected.includes(entry.name) || found.length === expected.length) return false;
    found.push(entry.name);
  }
  return found.length === expected.length;
}

// require exact host paths before taking nofollow private descriptions
function checkRoots(roots: Roots): void {
  for (const root of [roots.home, roots.compaction]) {
    if (!isAbsolute(root.path) || normalize(root.path) !== root.path || root.path === '/' || root.path.endsWith('/')) throw new Error(unavailable);
  }
}

// pin the same bounded source for preflight and destination staging
async function openRolloutSource(home: Directory, options: RolloutSource, owning: Fds) {
  const relativePath = await findRollout(home, options.source, options.threadId, owning);
  const source = await rolloutParent(home, options.source, relativePath, options.threadId, owning);
  const file = await sourceFile(source.parent, source.name, codexConductorColdRolloutMaximum, owning);
  await checkHeader(file, options);
  return { relativePath, file };
}

/** verify that the sole retained rollout can seed this exact thread and workspace */
export async function verifyCodexConductorColdRollout(options: RolloutSource): Promise<boolean> {
  const owning: Fds = [];
  try {
    checkRoots(options.source);
    // qualify the source without touching an allocation or copying any history
    if (!uuid.test(options.threadId) || options.current() !== true) return false;
    const home = await directory(owning, options.source.home);
    const { file } = await openRolloutSource(home, options, owning);
    const end = Buffer.alloc(1);
    const { bytesRead } = await file.fd.read(end, 0, 1, Number(file.identity.size) - 1);
    // match staging's complete final record requirement before taking away the writer
    return bytesRead === 1 && end[0] === 10 && still(file) && stillNamed(home) && options.current() === true;
  } catch { return false; }
  finally { await close(owning); }
}

/** stage a proven retired holder's private history in a newly reserved allocation */
export async function stageCodexConductorColdHandoff(options: Stage): Promise<CodexConductorColdHandoff | undefined> {
  const owning: Fds = [];
  try {
    checkRoots(options.source);
    checkRoots(options.target);
    // the caller must hold the exact retired predecessor and exclusive destination
    if (!uuid.test(options.threadId) || options.current() !== true
        || new Set([options.source.home, options.source.compaction, options.target.home, options.target.compaction].map(root =>
          root.device + ':' + root.inode)).size !== 4) return undefined;
    const oldHome = await directory(owning, options.source.home);
    const oldCompaction = await directory(owning, options.source.compaction);
    const newHome = await directory(owning, options.target.home);
    const newCompaction = await directory(owning, options.target.compaction);
    // new state beside a staged attempt must not be reused
    if (!await exactNames(newHome, []) || !await exactNames(newCompaction, [])) return undefined;
    const oldJournal = await sourceFile(oldCompaction, 'compaction.json', maximumJournal, owning);
    const saved = await journal(oldJournal, options, options.journalSha256);
    if (!ownerMatches(saved.document, options.prior)) return undefined;
    const { relativePath, file } = await openRolloutSource(oldHome, options, owning);
    // recheck the actual source and ownership before touching the exclusive new stage
    if (!still(oldJournal) || !still(file) || options.current() !== true) throw new Error(unavailable);
    const target = await rolloutParent(newHome, options.target, relativePath, options.threadId, owning, true);
    const rolloutCopy = await create(target.parent, target.name, owning);
    const rolloutSha = await stream(file, options.current, rolloutCopy);
    const targetJournal = await create(newCompaction, 'compaction.json', owning);
    await targetJournal.writeFile(saved.bytes);
    // initialize the prescribed lock without copying the predecessor's lock
    const lock = await create(newCompaction, 'compaction.lock', owning);
    await lock.sync();
    const rollout = await measured(target.parent, target.name, rolloutCopy, Number(file.identity.size), rolloutSha);
    const journalCopy = await measured(newCompaction, 'compaction.json', targetJournal, saved.bytes.length, options.journalSha256);
    // uncertain publication stays held and cannot be replayed as a new allocation
    if (!still(file) || !still(oldJournal) || !stillNamed(oldHome) || !stillNamed(newHome) || options.current() !== true) return undefined;
    return codexConductorColdHandoffSchema.parse({ schema: 'rac-codex-conductor-cold-handoff/v1', threadId: options.threadId,
      restoreGeneration: options.restoreGeneration, predecessor: options.prior, rollout: { ...rollout, relativePath },
      journal: journalCopy, checkpointSha256: saved.document.retained?.checkpointDigest ?? null });
  } catch { return undefined; }
  finally { await close(owning); }
}

/** verify the existing stage without adopting any prior writer or changing its files */
export async function verifyCodexConductorColdHandoff(options: Verify): Promise<Verified | undefined> {
  const owning: Fds = [];
  try {
    checkRoots(options.roots);
    const handoff = codexConductorColdHandoffSchema.parse(options.handoff);
    // reject a foreign thread before opening the stage
    if (handoff.threadId !== options.threadId || options.current() !== true) return undefined;
    const home = await directory(owning, options.roots.home);
    const compaction = await directory(owning, options.roots.compaction);
    const paths: string[] = [];
    // the pending namespace can create only its known readonly config and private helper mountpoints
    if (options.preparedMount === true) {
      if (!await exactNames(home, ['sessions', 'config.toml', 'tmp'])) return undefined;
      const stub = await directory(owning, options.roots.home, { parent: home, name: 'tmp' });
      const helpers = await directory(owning, options.roots.home, { parent: stub, name: 'arg0-linux' });
      // actual helper aliases live on the guest tmpfs, not in the host-bound backing directories
      if (!await exactNames(stub, ['arg0-linux']) || !await exactNames(helpers, [])) return undefined;
      paths.push(stub.named, helpers.named, join(home.named, 'config.toml'));
    } else if (!await exactNames(home, ['sessions'])) return undefined;
    if (!await exactNames(compaction, ['compaction.lock', 'compaction.json'])) return undefined;
    const actualPath = await findRollout(home, options.roots, options.threadId, owning);
    if (actualPath !== handoff.rollout.relativePath) return undefined;
    const target = await rolloutParent(home, options.roots, actualPath, options.threadId, owning);
    const file = await sourceFile(target.parent, target.name, codexConductorColdRolloutMaximum, owning);
    const saved = await sourceFile(compaction, 'compaction.json', maximumJournal, owning);
    // identical bytes at a foreign inode do not validate this sealed manifest
    const matches = (found: File, pin: z.infer<typeof filePin>) => String(found.identity.dev) === pin.device
      && String(found.identity.ino) === pin.inode && Number(found.identity.size) === pin.size;
    if (!matches(file, handoff.rollout) || !matches(saved, handoff.journal)) return undefined;
    await checkHeader(file, options);
    const observed = await journal(saved, options, handoff.journal.sha256);
    if (!ownerMatches(observed.document, handoff.predecessor) || (observed.document.retained?.checkpointDigest ?? null) !== handoff.checkpointSha256
        || await stream(file, options.current) !== handoff.rollout.sha256
        || !still(saved) || !stillNamed(home) || options.current() !== true) return undefined;
    // retain only generation stamps after retiring all copy descriptors
    paths.push(...[...target.parents, compaction].map(pin => pin.named),
      join(target.parent.named, target.name), join(compaction.named, 'compaction.json'), join(compaction.named, 'compaction.lock'));
    const stamps = paths.map(path => stamp(lstatSync(path, { bigint: true })));
    // return a fresh observation tied to the actual fully read configuration and files
    const current = (): boolean => {
      try { return options.current() === true && paths.every((path, i) => realpathSync(path) === path
        && stamp(lstatSync(path, { bigint: true })) === stamps[i]); }
      catch { return false; }
    };
    return current() && still(file) && still(saved) ? Object.freeze({ document: observed.document, current }) : undefined;
  } catch { return undefined; }
  finally { await close(owning); }
}
