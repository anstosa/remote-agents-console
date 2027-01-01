import { basename, isAbsolute, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Place } from '../places/places.js';
import type { StructuredProcess } from './structured-agents.js';
import type { ConsoleTools, ModelSetting, StructuredEvent } from './structured.js';

export const codexConductorHolderRefSchema = 'rac-codex-conductor-holder-ref/v1';
export const codexConductorStartupSchema = 'rac-codex-conductor-startup/v1';
const retirementSchema = 'rac-codex-conductor-retirement/v1';
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u);
const allocationId = z.string().regex(/^[a-f0-9]{32}$/u);
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,23})$/u);
const counter = z.number().int().nonnegative().safe();
const path = z.string().refine(value => isAbsolute(value) && normalize(value) === value && !value.endsWith('/')
  && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value));
const placeId = z.string().min(1).refine(value => Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value));
const inode = z.object({ device: decimal, inode: decimal }).strict();
const birth = z.object({ pid: z.number().int().min(2).max(0x7fff_ffff), startTime: decimal,
  bootId: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u) }).strict();
const allocation = inode.extend({ id: allocationId, path, uid: counter }).strict();
const endpoint = inode.extend({ path }).strict();
const holderRef = z.object({ schema: z.literal(codexConductorHolderRefSchema), agentId: identifier, placeId, attemptId: identifier,
  holderId: identifier, generation: identifier, allocation, endpoint, host: birth, native: birth, descriptorSha256: digest,
  evidenceSha256: digest, selectionSha256: digest, read: counter }).strict();
const binding = z.object({ holderId: identifier, generation: identifier, allocationId, descriptorSha256: digest }).strict();
const selection = z.discriminatedUnion('kind', [z.object({ kind: z.literal('new') }).strict(),
  z.object({ kind: z.literal('resume'), threadId: identifier }).strict()]);
const startup = z.object({ schema: z.literal(codexConductorStartupSchema), attemptId: identifier, selection, binding: binding.optional() }).strict();
const retirement = z.object({ schema: z.literal(retirementSchema), agentId: identifier, placeId, attemptId: identifier,
  holderId: identifier, generation: identifier, descriptorSha256: digest, receiptSha256: digest,
  idle: z.object({ headRevision: counter.positive(), frontier: counter }).strict().optional(),
  heldRevision: counter.positive().optional() }).strict();

export type CodexConductorHolderRef = Readonly<z.infer<typeof holderRef>>;
export type CodexConductorStartupBinding = Readonly<z.infer<typeof binding>>;
export type CodexConductorSandboxTransition = Readonly<{ from: boolean; to: boolean; conversation: string; source: CodexConductorStartupBinding }>;
export type CodexConductorStartupSelection = Readonly<z.infer<typeof selection>>;
export type CodexConductorStartupIntent = Readonly<z.infer<typeof startup>>;
export type CodexConductorRetirement = Readonly<z.infer<typeof retirement>>;
export type CodexConductorProviderScope = Readonly<{ agentId: string; placeId: string; cwd: string;
  intent?: CodexConductorStartupIntent; holder?: CodexConductorHolderRef; conversation?: string;
  sandboxed?: boolean; sandboxTransition?: CodexConductorSandboxTransition;
  /** recheck the admitting operator before publishing a held terminal request */
  heldRetirementCurrent?(): boolean;
  /** exact in-memory structured owner; independent kernel and durable admission are still required */
  current(): boolean }>;
export type CodexConductorProviderStart = Readonly<{ place: Place; model: ModelSetting; nonce: string;
  scope: CodexConductorProviderScope & { intent: CodexConductorStartupIntent }; tools?: ConsoleTools;
  /** detach the provisional client when startup is canceled */
  signal?: AbortSignal;
  /** confirm the exact durable attempt before launching anything for its selected sources */
  bindIntent(value: CodexConductorStartupBinding): Promise<boolean>;
  /** persist the exact physical holder and provider resolved model before native initialization */
  stageHolder(holder: CodexConductorHolderRef, qualifiedModel?: ModelSetting): Promise<boolean> }>;
export type CodexConductorProviderAttach = Readonly<{ scope: CodexConductorProviderScope & { holder: CodexConductorHolderRef; conversation: string };
  version?: string; model?: ModelSetting; tools?: ConsoleTools; signal: AbortSignal }>;
export type CodexConductorProviderRecovery = Readonly<{ state: 'same-live'; holder: CodexConductorHolderRef; conversation: string }>
  | Readonly<{ state: 'retired'; holder: CodexConductorHolderRef; conversation?: string }>
  | Readonly<{ state: 'no-effect'; attemptId: string }>
  | Readonly<{ state: 'unknown' }>;
export type CodexConductorUpdateScope = 'disjoint' | 'overlapping' | 'unknown';
export type CodexConductorManagedOmxFootprint = Readonly<{ root: string; profile: string }>;
export interface CodexConductorRoleProvider {
  start(input: CodexConductorProviderStart, emit: (event: StructuredEvent) => void): Promise<StructuredProcess<CodexConductorHolderRef> | undefined>;
  /** attach to a previously verified same-physical holder without minting a new native writer */
  attach(input: CodexConductorProviderAttach, emit: (event: StructuredEvent) => void): Promise<StructuredProcess<CodexConductorHolderRef> | undefined>;
  /** independently adjudicate the exact startup reservation and host state, including unbound fresh intents */
  recover(scope: CodexConductorProviderScope, retirement?: CodexConductorRetirement): Promise<CodexConductorProviderRecovery>;
  /** only a positively observed terminal physical holder can return retired */
  status(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope): Promise<'active' | 'retired' | 'unknown'>;
  /** read-only installation scope never grants control, retirement or restart authority */
  inspectUpdateScope?(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope, packageRoots: readonly string[]): Promise<CodexConductorUpdateScope>;
  /** compare the exact managed release root and whole ordinary profile without authorizing npm setup */
  inspectManagedOmxUpdateScope?(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope,
    footprint: CodexConductorManagedOmxFootprint): Promise<CodexConductorUpdateScope>;
  /** qualify an explicit live same-profile replacement before taking away its writer */
  prepareLiveRestart?(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope): Promise<boolean>;
  /** qualify an explicitly selected held owner and the same retained conversation */
  prepareHeldRestart?(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope,
    prior?: CodexConductorRetirement): Promise<CodexConductorRetirement | false>;
  /** qualify and bind the retirement selector for this exact cold resume */
  prepareReconnectRestart?(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope): Promise<CodexConductorRetirement | false>;
  /** prove the old idle request was never signed and the newer cut still belongs to this holder */
  refreshReconnectRetirement?(holder: CodexConductorHolderRef, prior: CodexConductorRetirement, next: CodexConductorRetirement,
    scope: CodexConductorProviderScope): Promise<boolean>;
  /** qualify the explicit new mode while the exact old holder still owns custody */
  prepareSandboxChange?(holder: CodexConductorHolderRef | undefined, scope: CodexConductorProviderScope, target: boolean): Promise<CodexConductorStartupBinding | undefined>;
  prepareRetirement(holder: CodexConductorHolderRef, scope: CodexConductorProviderScope): Promise<CodexConductorRetirement | undefined>;
  /** settle an admitted Close only for an already physically retired holder */
  settleClosedHolder?(holder: CodexConductorHolderRef, proof: CodexConductorRetirement, scope: CodexConductorProviderScope): Promise<boolean>;
  /** validate the retained selector and prove exact physical retirement; never infer it from a lost reply */
  retire(holder: CodexConductorHolderRef, proof: CodexConductorRetirement, scope: CodexConductorProviderScope): Promise<boolean>;
  /** resolve only this role's approved private history, not a general worker conversation profile */
  locateConversation(scope: CodexConductorProviderScope, threadId: string): Promise<boolean>;
}

/** content-free refusal; no protected request falls through to an ordinary codex runner */
export class CodexConductorProviderUnavailable extends Error {
  // point setup at the missing protected production provider rather than inferred credentials
  constructor() { super('Codex Conductor is unavailable: a qualified role provider is required.'); }
}

// detect unknown future or malformed protected selectors before checking for legacy routing fields
export function isCodexConductorHolderSelector(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'schema' in value && typeof value.schema === 'string'
    && value.schema.startsWith('rac-codex-conductor-');
}

// decode and freeze bounded routing data without admitting any process authority
export function codexConductorHolderRef(value: unknown): CodexConductorHolderRef | undefined {
  const parsed = holderRef.safeParse(value);
  // the exact private endpoint must sit within its allocation and within unix path limits
  if (!parsed.success || basename(parsed.data.allocation.path) !== parsed.data.allocation.id
      || !parsed.data.endpoint.path.startsWith(`${parsed.data.allocation.path}/`) || basename(parsed.data.endpoint.path) !== 'controller.sock'
      || Buffer.byteLength(parsed.data.endpoint.path) > 100 || parsed.data.host.pid === parsed.data.native.pid
      || parsed.data.host.bootId !== parsed.data.native.bootId) return undefined;
  const row = parsed.data;
  return Object.freeze({ ...row, allocation: Object.freeze(row.allocation), endpoint: Object.freeze(row.endpoint),
    host: Object.freeze(row.host), native: Object.freeze(row.native) });
}

// accept only exact durable startup metadata for one selected generation
export function codexConductorStartupIntent(value: unknown): CodexConductorStartupIntent | undefined {
  const parsed = startup.safeParse(value);
  // a missing or malformed intent never silently becomes a fresh start
  if (!parsed.success) return undefined;
  const row = parsed.data;
  return Object.freeze({ ...row, selection: Object.freeze(row.selection),
    ...(row.binding === undefined ? {} : { binding: Object.freeze(row.binding) }) });
}

// compare immutable routing identity while allowing the owner to advance its read cursor
export function sameCodexConductorHolder(left: CodexConductorHolderRef, right: CodexConductorHolderRef): boolean {
  const { read: _a, ...first } = left;
  const { read: _b, ...second } = right;
  return isDeepStrictEqual(first, second);
}

// bind every physical holder selector to the earlier exact startup intent
export function matchesCodexConductorIntent(holder: CodexConductorHolderRef, intent: CodexConductorStartupIntent): boolean {
  return holder.attemptId === intent.attemptId && intent.binding !== undefined && holder.holderId === intent.binding.holderId
    && holder.generation === intent.binding.generation && holder.allocation.id === intent.binding.allocationId
    && holder.descriptorSha256 === intent.binding.descriptorSha256;
}

// scope a retained retirement selector without treating its checksum as an effect receipt
export function codexConductorRetirement(value: unknown, holder: CodexConductorHolderRef): CodexConductorRetirement | undefined {
  const parsed = retirement.safeParse(value);
  // an unrelated generation or malformed marker cannot be used to stop anything
  if (!parsed.success || parsed.data.idle !== undefined && parsed.data.heldRevision !== undefined) return undefined;
  const row = parsed.data;
  return row.agentId === holder.agentId && row.placeId === holder.placeId && row.attemptId === holder.attemptId
    && row.holderId === holder.holderId && row.generation === holder.generation && row.descriptorSha256 === holder.descriptorSha256
    ? Object.freeze({ ...row, ...(row.idle === undefined ? {} : { idle: Object.freeze(row.idle) }) }) : undefined;
}

// apply the same bounded thread selector to provider recovery and reports
export function validCodexConductorThread(value: unknown): value is string { return identifier.safeParse(value).success; }
