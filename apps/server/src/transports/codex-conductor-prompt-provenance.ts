import { spawnSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync, readSync, realpathSync, writeFileSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { CodexConductorRuntimeReceiptOptions } from './codex-conductor-runtime-receipts.js';

const id = /^[A-Za-z0-9_.:-]{1,160}$/u;
const token = /^[A-Za-z0-9_-]{43}$/u;
const promptId = /^[A-Za-z0-9_-]{24}$/u;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const limit = 2048;
const unavailable = 'Conductor prompt provenance unavailable';
// at capacity preserve the held queue and require a new positively owned generation; never evict unknown sends
const maxReservations = 2048;
const maxOwnerEntries = 8192;
const row = z.object({ clientId: z.string().regex(token), threadId: z.string().regex(id),
  textMac: z.string().regex(token), turnId: z.string().regex(id).optional(), itemId: z.string().regex(id).optional() }).strict();
type PromptRow = z.infer<typeof row>;
const document = z.object({ row, mac: z.string().regex(token) }).strict();

export type CodexConductorBrowserPromptFields = Readonly<{ agentId: string; placeId: string; cwd: string; promptId: string; text: string }>;
export type CodexConductorBrowserPromptOrigin = Readonly<{ sign(fields: CodexConductorBrowserPromptFields): string | undefined }>;
export type CodexConductorQueuedPromptProof = Readonly<{ promptId: string; proof: string }>;
export type CodexConductorPendingOperatorPrompt = Readonly<{ clientId: string; commit(turnId: string, item: unknown): boolean }>;
export type CodexConductorPromptProvenance = Readonly<{
  plan(threadId: string, text: string, proof: CodexConductorQueuedPromptProof):
    Readonly<{ clientId: string; reserve(): CodexConductorPendingOperatorPrompt }> | undefined;
}>;

// hmac input remains exact without retaining raw prompts in privileged native metadata
function mac(key: Buffer, domain: string, value: unknown): string {
  return createHmac('sha256', key).update(domain + '\0').update(JSON.stringify(value)).digest('base64url');
}

// use exact byte lengths and avoid a second interpretation of native ids
function boundedText(text: unknown): text is string {
  return typeof text === 'string' && text.trim() !== '' && Buffer.byteLength(text) <= 256 * 1024 && !/[\x00\p{Cs}]/u.test(text);
}

// compare fixed length encodings only after both digests are well formed
function matches(left: string, right: string): boolean {
  return token.test(left) && token.test(right) && timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

// trusted app creates this issuer once; only the controlled browser prompt route receives a signing draft
export function createCodexConductorBrowserPromptIssuer(secret: string, instanceOrigin: string) {
  const input = Buffer.from(secret, 'base64url');
  const key = createHmac('sha256', input).update('rac-conductor/browser-prompt/key/v1\0').update(instanceOrigin).digest();
  const enabled = input.length >= 32;
  let closed = false;
  input.fill(0);
  const acceptance = (fields: CodexConductorBrowserPromptFields, sessionMark: string): string | undefined => {
    // agent and an existing controlled session are selected by the authenticated request, never by prompt metadata
    if (!enabled || closed || !id.test(fields.agentId) || typeof fields.placeId !== 'string' || fields.placeId === ''
        || Buffer.byteLength(fields.placeId) > 4096 || !fields.cwd.startsWith('/') || Buffer.byteLength(fields.cwd) > 4096
        || !promptId.test(fields.promptId) || !boundedText(fields.text) || !token.test(sessionMark)) return undefined;
    return mac(key, 'rac-conductor/browser-prompt/accepted/v1', [fields.agentId, fields.placeId, fields.cwd, fields.promptId, fields.text, sessionMark]);
  };
  return Object.freeze({
    // browser-held sessions are reduced to a keyed nonbearer marker before queuing
    origin(agentId: string, text: string, controlledSessionId: string, current: () => boolean): CodexConductorBrowserPromptOrigin {
      const sessionMark = mac(key, 'rac-conductor/browser-prompt/session/v1', controlledSessionId);
      let used = false;
      return Object.freeze({
        sign(fields: CodexConductorBrowserPromptFields) {
          // one request can sign only its accepted exact durable queue row
          if (used || fields.agentId !== agentId || fields.text !== text || current() !== true) return undefined;
          used = true;
          const signed = acceptance(fields, sessionMark);
          return signed === undefined ? undefined : sessionMark + '.' + signed;
        },
      });
    },
    // no proof field is trusted without exact accepted queue binding
    verify(fields: CodexConductorBrowserPromptFields, proof: string): boolean {
      if (!validCodexConductorBrowserPromptProof(proof)) return false;
      const [sessionMark, signature] = proof.split('.') as [string, string];
      const expected = acceptance(fields, sessionMark);
      return expected !== undefined && matches(signature, expected);
    },
    // never allow stale application ownership to sign or verify an accepted queue
    close() { closed = true; key.fill(0); },
  });
}

// the queue parses only a compact authenticated value, never a bearer or native selector
export function validCodexConductorBrowserPromptProof(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/u.test(value);
}

// compare the exact opened private owner directory with the named kernel entry
function current(fd: number, options: CodexConductorRuntimeReceiptOptions): boolean {
  const actual = fstatSync(fd, { bigint: true });
  const named = lstatSync(options.directory.path, { bigint: true });
  return options.key.length === 32 && actual.isDirectory() && named.isDirectory() && actual.dev === named.dev && actual.ino === named.ino
    && String(actual.dev) === options.directory.device && String(actual.ino) === options.directory.inode
    && Number(actual.uid) === options.directory.uid && actual.uid === named.uid && Number(actual.uid) === process.getuid?.()
    && actual.mode === named.mode && (actual.mode & 0o7777n) === 0o700n && realpathSync(options.directory.path) === options.directory.path;
}

// catch inode replacement, truncation and content changes throughout an authenticated read
function stamp(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
}

// keep ownership distinct across physical generations and independently sealed descriptors
function owner(options: CodexConductorRuntimeReceiptOptions): readonly string[] {
  const scope = options.scope;
  return [options.directory.device, options.directory.inode, scope.instanceId, scope.ownerAgentId, scope.placeId, scope.projectId,
    scope.holderId, scope.generation, scope.descriptorSha256, scope.accountDigest];
}

type Phase = 'reserved' | 'committed';

// serialize admission counts across reattaching processes without pruning unknown or valid history
function mayReserve(parent: number, options: CodexConductorRuntimeReceiptOptions): boolean {
  const lock = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '3'],
    { stdio: ['ignore', 'ignore', 'ignore', parent], cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 500 });
  if (lock.status !== 0 || lock.error !== undefined || !current(parent, options)) return false;
  const entries = opendirSync(`/proc/self/fd/${parent}`);
  let count = 0, reservations = 0;
  try {
    // unknown reservation names consume budget; never delete them to acquire writer space
    for (let entry = entries.readSync(); entry !== null; entry = entries.readSync()) {
      if (++count > maxOwnerEntries || /^prompt-reserved-[A-Za-z0-9_-]{43}\.json$/u.test(entry.name)
          && ++reservations >= maxReservations) return false;
    }
    return current(parent, options);
  } finally { entries.closeSync(); }
}

// reserve and settle immutable names separately, never repair a partial or existing attempt
function receipt(options: CodexConductorRuntimeReceiptOptions, phase: Phase, clientId: string, supplied?: PromptRow): PromptRow | undefined {
  if (!token.test(clientId)) return undefined;
  let parent: number | undefined;
  let fd: number | undefined;
  try {
    parent = openSync(options.directory.path, flags | constants.O_DIRECTORY);
    if (!current(parent, options)) return undefined;
    const name = join(`/proc/self/fd/${parent}`, `prompt-${phase}-${clientId}.json`);
    const sign = (found: PromptRow) => mac(options.key, 'rac-conductor/operator-prompt/receipt/v1', [owner(options), phase, found]);
    // sole writer creates this exact phase once and forces both durability barriers before release
    if (supplied !== undefined) {
      // leave a capped owner held instead of rotating out still-relevant accepted or uncertain claims
      if (phase === 'reserved' && !mayReserve(parent, options)) return undefined;
      fd = openSync(name, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      writeFileSync(fd, JSON.stringify({ row: supplied, mac: sign(supplied) }));
      fsyncSync(fd);
      fsyncSync(parent);
    } else fd = openSync(name, flags);
    const file = fstatSync(fd, { bigint: true });
    if (!file.isFile() || (file.mode & 0o7777n) !== 0o600n || Number(file.uid) !== options.directory.uid || file.nlink !== 1n
        || file.size < 2n || file.size > BigInt(limit) || stamp(file) !== stamp(lstatSync(name, { bigint: true }))) return undefined;
    const bytes = Buffer.alloc(Number(file.size) + 1);
    const taken = readSync(fd, bytes, 0, bytes.length, 0);
    if (taken !== Number(file.size)) return undefined;
    const data = document.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, taken))));
    if (data.row.clientId !== clientId || !matches(data.mac, sign(data.row))
        || (phase === 'committed' ? data.row.turnId === undefined || data.row.itemId === undefined
          : data.row.turnId !== undefined || data.row.itemId !== undefined)
        || !Buffer.from(JSON.stringify(data)).equals(bytes.subarray(0, taken))) return undefined;
    // a lost writer may have left the inode present but not yet durable
    fsyncSync(fd);
    fsyncSync(parent);
    return current(parent, options) && stamp(file) === stamp(fstatSync(fd, { bigint: true })) && stamp(file) === stamp(lstatSync(name, { bigint: true }))
      ? Object.freeze(data.row) : undefined;
  } catch { return undefined; }
  finally {
    if (fd !== undefined) closeSync(fd);
    if (parent !== undefined) closeSync(parent);
  }
}

// commit to the exact bytes this dispatch is allowed to attribute without keeping their plaintext
function textMac(options: CodexConductorRuntimeReceiptOptions, threadId: string, clientId: string, text: string): string {
  return mac(options.key, 'rac-conductor/operator-prompt/text/v1', [owner(options), threadId, clientId, text]);
}

// only native single-text input matching the exact dispatched bytes can carry operator classification
export function codexConductorOperatorUserItem(value: unknown): Readonly<{ id: string; clientId: string; text: string }> | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const item = value as { id?: unknown; type?: unknown; clientId?: unknown; content?: unknown };
  if (item.type !== 'userMessage' || typeof item.id !== 'string' || !id.test(item.id) || typeof item.clientId !== 'string'
      || !token.test(item.clientId) || !Array.isArray(item.content) || item.content.length !== 1) return undefined;
  const part = item.content[0];
  return part !== null && typeof part === 'object' && part.type === 'text' && boundedText(part.text)
    ? { id: item.id, clientId: item.clientId, text: part.text } : undefined;
}

// count all native user items claiming an id, including attachments or substituted nontext inputs
function claimedClientId(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const item = value as { type?: unknown; clientId?: unknown };
  return item.type === 'userMessage' && typeof item.clientId === 'string' && token.test(item.clientId) ? item.clientId : undefined;
}

/** reserve an accepted queue identity before wire release and bind only the observed native ack/item pair */
export function openCodexConductorPromptProvenance(options: CodexConductorRuntimeReceiptOptions,
  authorize: (text: string, proof: CodexConductorQueuedPromptProof) => boolean, owns: () => boolean): CodexConductorPromptProvenance {
  return Object.freeze({
    // deriving the opaque id does not occupy the accepted queue before a native allocator becomes available
    plan(threadId: string, text: string, proof: CodexConductorQueuedPromptProof) {
      if (!owns() || !id.test(threadId) || !promptId.test(proof.promptId) || !boundedText(text) || !authorize(text, proof)) return undefined;
      const clientId = mac(options.key, 'rac-conductor/operator-prompt/client/v1', [owner(options), proof.promptId]);
      return Object.freeze({ clientId,
        // freeze occupancy only after the real native request slot existed but before any bytes can be released
        reserve(): CodexConductorPendingOperatorPrompt {
          if (!owns() || !authorize(text, proof)) throw new Error(unavailable);
          const reserved = receipt(options, 'reserved', clientId, { clientId, threadId, textMac: textMac(options, threadId, clientId, text) });
          // never redispatch an authenticated id after an uncertain or already completed attempt
          if (reserved === undefined || !owns()) throw new Error(unavailable);
          return Object.freeze({ clientId,
            // classify only after a genuine native response and exact user-item event
            commit(turnId: string, wire: unknown): boolean {
              const item = codexConductorOperatorUserItem(wire);
              return owns() && id.test(turnId) && item?.clientId === clientId && matches(reserved.textMac, textMac(options, threadId, clientId, item.text))
                && receipt(options, 'committed', clientId, { ...reserved, turnId, itemId: item.id }) !== undefined && owns();
            } });
        } });
    },
  });
}

/** read only historical ids with an exact immutable provenance pair; missing data remains a report */
export function readCodexConductorOperatorAuthored(options: CodexConductorRuntimeReceiptOptions, threadId: string,
  turns: readonly unknown[]): ReadonlySet<string> {
  const seen = new Map<string, string | null>();
  let items = 0;
  if (!id.test(threadId) || turns.length > 1024) return new Set();
  for (const value of turns) {
    if (value === null || typeof value !== 'object') continue;
    const turn = value as { id?: unknown; items?: unknown };
    if (typeof turn.id !== 'string' || !id.test(turn.id) || !Array.isArray(turn.items) || (items += turn.items.length) > 8192) return new Set();
    for (const native of turn.items) {
      const claim = claimedClientId(native);
      if (claim === undefined) continue;
      // a repeated client id in the observed tail disqualifies the whole identity
      if (seen.has(claim)) { seen.set(claim, null); continue; }
      const item = codexConductorOperatorUserItem(native);
      if (item === undefined) { seen.set(claim, null); continue; }
      const proof = receipt(options, 'committed', item.clientId);
      const prior = proof === undefined ? undefined : receipt(options, 'reserved', item.clientId);
      const verified = proof?.threadId === threadId && prior?.threadId === threadId && proof.turnId === turn.id && proof.itemId === item.id
        && matches(proof.textMac, prior.textMac) && matches(proof.textMac, textMac(options, threadId, item.clientId, item.text));
      seen.set(item.clientId, verified ? createHash('sha256').update(JSON.stringify([turn.id, item.id])).digest('hex') : null);
    }
  }
  return new Set([...seen.values()].filter(value => value !== null));
}
