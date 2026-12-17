import { createHash } from 'node:crypto';
import { z } from 'zod';

const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,160}$/u);
const uuid = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const index = z.number().int().nonnegative().safe();
const binding = { operationId: uuid, requestSha256: digest, sequence: index.positive() };
const mutation = z.object({ op: z.enum(['compact-helper.begin', 'watch.stage', 'watch.start', 'watch.retire']), ...binding }).strict();
const status = z.object({ op: z.enum(['compact-helper.status', 'watch.status']), ...binding }).strict();
const reading = z.object({ op: z.literal('watch.read'), ...binding, read: z.object({ from: index, limit: index.min(1).max(64) }).strict() }).strict();
const origin = z.object({ holderGeneration: id, stdoutOrigin: id }).strict();
const result = z.object({ kind: z.enum(['unknown', 'queued', 'ready', 'running', 'exited', 'retired', 'held', 'staged', 'start-pending', 'enqueued']),
  origin: origin.optional(), receiptSha256: digest.optional(), exitStatus: z.number().int().min(0).max(255).optional() }).strict();
const unknown = z.object({ kind: z.literal('unknown') }).strict();
const accepted = z.object({ kind: z.literal('accepted') }).strict();
const refused = z.object({ kind: z.literal('refused'), receiptSha256: digest }).strict();
const page = z.object({ kind: z.literal('page'), origin, from: index, first: index, next: index, end: index, terminal: z.boolean(), gap: z.boolean(),
  lines: z.array(z.object({ index, line: z.string().refine(value => Buffer.byteLength(value) <= 64 * 1024 && !/[\x00\n\r\p{Cs}]/u.test(value)) }).strict()).max(64) }).strict();
const maximumPage = 64 * 1024;

export const codexConductorSidecarFrameSchema = z.union([mutation, status, reading]);
export const codexConductorSidecarMutationSchema = mutation;
export type CodexConductorSidecarFrame = Readonly<z.infer<typeof mutation> | z.infer<typeof status>>
  | Readonly<Omit<z.infer<typeof reading>, 'read'> & { read: Readonly<z.infer<typeof reading>['read']> }>;
export type CodexConductorSidecarMutation = Readonly<z.infer<typeof mutation>>;
export type CodexConductorSidecarResult = Readonly<z.infer<typeof accepted> | z.infer<typeof refused> | z.infer<typeof result>>
  | Readonly<Omit<z.infer<typeof page>, 'lines'> & { lines: readonly Readonly<z.infer<typeof page>['lines'][number]>[] }>;
declare const actorSourceBrand: unique symbol;
declare const dispatchBrand: unique symbol;
declare const settlementBrand: unique symbol;
export type CodexConductorSidecarActorSource = Readonly<{ [actorSourceBrand]: never }>;
export type CodexConductorSidecarDispatch = Readonly<{ [dispatchBrand]: never }>;
export type CodexConductorSidecarSettlement = Readonly<{ [settlementBrand]: never }>;
const settlements = new WeakMap<CodexConductorSidecarSettlement, {
  source: CodexConductorSidecarActorSource; dispatch: CodexConductorSidecarDispatch; consumed: boolean;
  kind: 'complete' | 'no-main-effect';
}>();

// normalize only the fixed scalar shape, never forwarding caller objects or extra fields
export function codexConductorSidecarFrame(value: unknown): CodexConductorSidecarFrame | undefined {
  const parsed = codexConductorSidecarFrameSchema.safeParse(value);
  if (!parsed.success) return undefined;
  if ('read' in parsed.data) Object.freeze(parsed.data.read);
  return Object.freeze(parsed.data);
}

// commit exact transport coordinates, including the fixed watch read page request
export function codexConductorSidecarFrameHash(value: CodexConductorSidecarFrame): string {
  return createHash('sha256').update(JSON.stringify(codexConductorSidecarFrameSchema.parse(value))).digest('hex');
}

// distinguish metadata from grants explicitly rather than using an arbitrary op prefix
export function codexConductorSidecarMutation(frame: CodexConductorSidecarFrame): frame is CodexConductorSidecarMutation {
  return frame.op === 'compact-helper.begin' || frame.op === 'watch.stage' || frame.op === 'watch.start' || frame.op === 'watch.retire';
}

// validate bounded canonical diagnostics without treating an enqueue or status as command completion
export function codexConductorSidecarResult(frame: CodexConductorSidecarFrame, value: unknown): CodexConductorSidecarResult | undefined {
  const missing = unknown.safeParse(value);
  if (missing.success) return Object.freeze(missing.data);
  if (codexConductorSidecarMutation(frame)) {
    // only watch staging and start can prove refusal without an actor enqueue
    if (frame.op === 'watch.stage' || frame.op === 'watch.start') {
      const denied = refused.safeParse(value);
      if (denied.success) return Object.freeze(denied.data);
    }
    const parsed = accepted.safeParse(value);
    return parsed.success ? Object.freeze(parsed.data) : undefined;
  }
  if (frame.op !== 'watch.read') {
    const parsed = result.safeParse(value);
    // only a watch actor may disclose its stdout origin or an exit status
    if (!parsed.success || frame.op === 'compact-helper.status' && (parsed.data.origin !== undefined || parsed.data.exitStatus !== undefined)
        || parsed.data.kind === 'unknown' || parsed.data.exitStatus !== undefined && parsed.data.kind !== 'exited') return undefined;
    if (parsed.data.origin !== undefined) Object.freeze(parsed.data.origin);
    return Object.freeze(parsed.data);
  }
  const parsed = page.safeParse(value);
  if (!parsed.success) return undefined;
  const found = parsed.data;
  const wanted = found.gap ? found.first : found.from;
  // each projected line belongs to this requested page and exact retained output interval
  if (found.from !== frame.read.from || found.first > found.end || found.next > found.end || found.gap !== (found.from < found.first)
      || found.lines.length > frame.read.limit || found.next !== wanted + found.lines.length
      || found.lines.some((line, offset) => line.index !== wanted + offset) || Buffer.byteLength(JSON.stringify(found)) > maximumPage) return undefined;
  Object.freeze(found.origin);
  for (const line of found.lines) Object.freeze(line);
  Object.freeze(found.lines);
  return Object.freeze(found);
}

// mint inside the trusted host actor; another actor's source cannot settle this owner's grant
export function createCodexConductorSidecarActor() {
  const source = Object.freeze(Object.create(null)) as CodexConductorSidecarActorSource;
  const used = new WeakSet<CodexConductorSidecarDispatch>();
  // either disposition spends the same exact actor ticket once
  const mint = (dispatch: CodexConductorSidecarDispatch, kind: 'complete' | 'no-main-effect'): CodexConductorSidecarSettlement | undefined => {
    // absent or reused tickets never produce a fresh receipt
    if (typeof dispatch !== 'object' || dispatch === null || used.has(dispatch)) return undefined;
    used.add(dispatch);
    const proof = Object.freeze(Object.create(null)) as CodexConductorSidecarSettlement;
    settlements.set(proof, { source, dispatch, consumed: false, kind });
    return proof;
  };
  return Object.freeze({ source,
    // the owning actor calls this only after the exact independent enqueue or completion evidence
    complete(dispatch: CodexConductorSidecarDispatch): CodexConductorSidecarSettlement | undefined {
      return mint(dispatch, 'complete');
    },
    // only the owning actor attests an exact pre-enqueue refusal or proved helper retirement
    completeNoMainEffect(dispatch: CodexConductorSidecarDispatch): CodexConductorSidecarSettlement | undefined {
      return mint(dispatch, 'no-main-effect');
    },
  });
}

// take opaque actor evidence once; the head separately verifies the actual dispatch ticket it issued
export function takeCodexConductorSidecarSettlement(source: CodexConductorSidecarActorSource,
  proof: CodexConductorSidecarSettlement): CodexConductorSidecarDispatch | undefined {
  const retained = settlements.get(proof);
  if (retained?.source !== source || retained.consumed) return undefined;
  retained.consumed = true;
  return retained.dispatch;
}

// observe the identical actor dispatch without reviving its separate admission-head settlement capability
export function matchesCodexConductorSidecarSettlement(source: CodexConductorSidecarActorSource,
  dispatch: CodexConductorSidecarDispatch, proof: CodexConductorSidecarSettlement, kind: 'complete' | 'no-main-effect' = 'complete'): boolean {
  const retained = settlements.get(proof);
  return retained?.source === source && retained.dispatch === dispatch && retained.kind === kind;
}

// a metadata retry may reuse only the original actor proof which has not crossed the spend boundary
export function codexConductorSidecarSettlementState(source: CodexConductorSidecarActorSource,
  proof: CodexConductorSidecarSettlement): 'available' | 'consumed' | undefined {
  const retained = settlements.get(proof);
  return retained?.source === source ? retained.consumed ? 'consumed' : 'available' : undefined;
}
