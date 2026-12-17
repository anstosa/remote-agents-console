import { isDeepStrictEqual } from 'node:util';
import type { IntegrationPrincipal } from '../auth/index.js';
import { digest } from '../policy/service.js';
import type { IntegrationTool } from './catalog.js';
import type { CodexConductorIntentEpoch } from './codex-conductor-intents.js';
import type { DeveloperTool } from './developer-tool.js';

declare const leaseBrand: unique symbol;
export type CodexConductorDispatchLease = Readonly<{ [leaseBrand]: never }>;
export type CodexConductorEpochBinding = Readonly<{
  ownerAgentId: string; placeId: string; projectId: string; holderId: string; holderGeneration: string; controllerEpoch: number; threadId: string;
}>;
export type CodexConductorCall = Readonly<{ turnId: string; turnSequence: number; callId: string; nativeRequestId: string | number }>;
export type CodexConductorCallBinding = CodexConductorEpochBinding & CodexConductorCall & Readonly<{ tool: string }>;
export type CodexConductorCurrent = Readonly<{
  binding: CodexConductorCallBinding;
  enabled: boolean;
  authorityGeneration: string;
  principal: IntegrationPrincipal;
  scope: Readonly<{ projectIds: readonly string[]; placeIds: readonly string[] }>;
}>;
export type CodexConductorEpochOptions = Readonly<{
  binding: CodexConductorEpochBinding;
  intentEpoch: CodexConductorIntentEpoch;
  /** resolve independently proved live role and callback state; never echo input as proof */
  current: (binding: CodexConductorCallBinding) => CodexConductorCurrent | undefined;
}>;
export type CodexConductorDrain = 'drained' | 'unknown' | 'timeout';
export type CodexConductorEpoch = Readonly<{
  claim(call: CodexConductorCall, tool: string): CodexConductorDispatchLease | undefined;
  revoke(): void;
  drain(timeoutMs: number): Promise<CodexConductorDrain>;
}>;

type Selection = Readonly<{ definition: IntegrationTool; fingerprint: string; allowed: boolean }>;
type Authority = Readonly<{ principal: IntegrationPrincipal; selection: Selection; scopeFingerprint: string }>;
type Current = Readonly<{ recipient: boolean; authority?: Authority }>;
type Permit = Readonly<{ settle(unknown: boolean): void }>;
type InFlight = Readonly<{
  principal: IntegrationPrincipal;
  definition: IntegrationTool;
  intent: Readonly<{ epoch: CodexConductorIntentEpoch; binding: CodexConductorCallBinding; scopeDigest: string; definitionDigest: string }>;
  current(): boolean;
  trackIntent(): Permit | undefined;
  dispatch<T>(invoke: (principal: IntegrationPrincipal, definition: IntegrationTool, permit: Permit) => T): T | undefined;
  provenance(requestId: string, argumentsDigest: string, recordId: string): string;
  release<T>(result: T, denial: T, enqueue: (value: T) => undefined): boolean;
}>;

const maxCallsPerTurn = 1024;
const maxScopeItems = 10_000;
const maxScopeBytes = 1024 * 1024;

// keep authority identities exact, bounded, and safe to fingerprint
function identity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value);
}

// a generation cannot be forged by lossy numeric coercion
function sequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

// project only independently admitted Places rather than accepting an opaque wider predicate
function canonicalScope(values: readonly string[]): readonly string[] | undefined {
  // bound identity count and total serialized size before canonicalization
  if (!Array.isArray(values) || values.length > maxScopeItems) return undefined;
  let bytes = 0;
  const unique = new Set<string>();
  // holes are not valid scope entries either
  for (const entry of values) {
    if (!identity(entry) || (bytes += Buffer.byteLength(entry)) > maxScopeBytes) return undefined;
    unique.add(entry);
  }
  return [...unique].sort();
}

// detect an in-place handler or validator replacement even if its advertised schema still matches
function executableDefinition(definition: IntegrationTool): readonly unknown[] {
  return [definition.schema, definition.output, (definition as DeveloperTool).execute];
}

// each gateway owns its private leases; a cloned, foreign or wire value has no lookup entry
export class CodexConductorLeases {
  private readonly leases = new WeakMap<CodexConductorDispatchLease, { tool: string; start: () => InFlight | undefined }>();
  private lastEpoch?: { binding: CodexConductorEpochBinding; quiet(): boolean; retired(): boolean };

  // match the exact gateway and tool once, before any replay claim or effect
  begin(lease: CodexConductorDispatchLease, tool: string): InFlight | undefined {
    const record = this.leases.get(lease);
    return record?.tool === tool ? record.start() : undefined;
  }

  // create a process-local gate for an already authenticated controller epoch
  open(options: CodexConductorEpochOptions, select: (principal: IntegrationPrincipal, tool: string) => Selection | undefined,
    reconciled?: (predecessor: CodexConductorEpochBinding) => boolean): CodexConductorEpoch {
    const { ownerAgentId, placeId, projectId, holderId, holderGeneration, controllerEpoch, threadId } = options.binding;
    const base = { ownerAgentId, placeId, projectId, holderId, holderGeneration, controllerEpoch, threadId };
    // refuse incomplete controller identities rather than producing a bearer substitute
    if (![ownerAgentId, placeId, projectId, holderId, holderGeneration, threadId].every(identity) || !sequence(controllerEpoch)) throw new Error('Codex Conductor controller identity unavailable');
    const prior = this.lastEpoch;
    // no duplicate or successor epoch before the prior effect fence is settled
    if (prior !== undefined && (!(prior.retired() || prior.quiet() && reconciled?.(prior.binding) === true)
      || prior.binding.holderId === holderId && prior.binding.holderGeneration === holderGeneration && prior.binding.controllerEpoch >= controllerEpoch)) throw new Error('Codex Conductor prior epoch not retired');
    const current = options.current;
    const intentEpoch = options.intentEpoch;
    const leases = this.leases;
    let revoked = false;
    let admitted = 0;
    let uncertain = false;
    let drained: (() => void) | undefined;
    let drainPromise: Promise<void> | undefined;
    let turn: { id: string; sequence: number; calls: Set<string> } | undefined;
    // crashed or ambiguous business effects require separate durable reconciliation
    this.lastEpoch = { binding: Object.freeze(base), quiet: () => revoked && admitted === 0, retired: () => revoked && admitted === 0 && !uncertain };

    // keep both an outstanding write-ahead intent and its admitted effect in the drain
    const track = (): Permit => {
      admitted += 1;
      let settled = false;
      return { settle: unknown => {
        if (settled) return;
        settled = true;
        uncertain ||= unknown;
        admitted -= 1;
        if (admitted === 0) drained?.();
      } };
    };

    // check turn and epoch before and after synchronous authority callbacks
    const active = (binding: CodexConductorCallBinding) => !revoked && (turn === undefined || turn.sequence < binding.turnSequence
      || turn.sequence === binding.turnSequence && turn.id === binding.turnId);

    // validate live identity, scope, role switch, and selected tool synchronously
    const inspect = (binding: CodexConductorCallBinding): Current => {
      // retired epochs and older turns can never acquire another callback
      if (!active(binding)) return { recipient: false };
      try {
        const live = current(binding);
        // exact live callback proof is separate from authority to receive protected output
        if (!active(binding) || live === undefined || !isDeepStrictEqual(live.binding, binding)) return { recipient: false };
        const projectIds = canonicalScope(live.scope.projectIds);
        const placeIds = canonicalScope(live.scope.placeIds);
        const supplied = live.principal;
        // refuse unscoped, foreign or switched-role principals
        if (projectIds === undefined || placeIds === undefined || !(projectIds.includes(projectId) || placeIds.includes(placeId))
          || supplied.authentication !== 'conductor' || supplied.subjectId !== ownerAgentId || supplied.federated !== undefined
          || !identity(live.authorityGeneration) || !identity(supplied.audience) || supplied.clientId !== undefined && !identity(supplied.clientId)) return { recipient: active(binding) };
        const projects = new Set(projectIds);
        const places = new Set(placeIds);
        const principal: IntegrationPrincipal = {
          authentication: 'conductor', subjectId: ownerAgentId, audience: supplied.audience,
          ...(supplied.clientId === undefined ? {} : { clientId: supplied.clientId }),
          // use the exact scope represented in the authority fingerprint
          places: target => projects.has(target.projectId) || places.has(target.id)
        };
        const selection = select(principal, binding.tool);
        // preserve the exact callback for generic refusal when its tool was disabled
        if (!active(binding) || selection === undefined) return { recipient: active(binding) };
        return { recipient: true, authority: { principal, selection: { ...selection, allowed: selection.allowed && live.enabled === true },
          scopeFingerprint: digest(JSON.stringify([live.authorityGeneration, principal.audience, principal.clientId ?? null, projectIds, placeIds])) } };
      } catch { return { recipient: false }; }
    };

    return Object.freeze({
      // claim only a current turn's distinct callback, never a request id as effect authority
      claim(call: CodexConductorCall, tool: string) {
        const { turnId, turnSequence, callId, nativeRequestId } = call;
        // reject ambiguous route or callback identities before recording them
        if (!identity(turnId) || !sequence(turnSequence) || !identity(callId) || !(identity(nativeRequestId) || typeof nativeRequestId === 'number' && Number.isSafeInteger(nativeRequestId))
          || !/^[a-z][a-z0-9_]{0,127}$/u.test(tool)) return undefined;
        const binding: CodexConductorCallBinding = Object.freeze({ ...base, turnId, turnSequence, callId, nativeRequestId, tool });
        const found = inspect(binding);
        const initial = found.authority;
        // a missing definition or exact current route cannot mint a lease
        if (revoked || initial === undefined) return undefined;
        // keep bounded claims for the actual live turn and never reopen an old generation
        if (turn === undefined || turn.sequence < turnSequence) turn = { id: turnId, sequence: turnSequence, calls: new Set() };
        if (turn.sequence !== turnSequence || turn.id !== turnId || turn.calls.size >= maxCallsPerTurn || turn.calls.has(callId)) return undefined;
        turn.calls.add(callId);
        const fingerprint = initial.selection.fingerprint;
        const executable = executableDefinition(initial.selection.definition);
        const definition = { ...initial.selection.definition };
        const lease = Object.freeze(Object.create(null) as CodexConductorDispatchLease);
        let started = false;
        let dispatched = false;
        let indexed = false;
        let released = false;
        let drifted = false;

        // compare both public scope/schema and the locally selected executable contract
        const compare = (): Current => {
          const latest = inspect(binding);
          const authority = latest.authority;
          // changes in any selection or scope are content-free denials
          if (drifted || authority === undefined || !initial.selection.allowed || !authority.selection.allowed || authority.scopeFingerprint !== initial.scopeFingerprint
            || authority.selection.fingerprint !== fingerprint || !executableDefinition(authority.selection.definition).every((entry, index) => entry === executable[index])) {
            drifted = true;
            return { recipient: latest.recipient };
          }
          return latest;
        };

        leases.set(lease, { tool,
          // only this exact private token can open the gateway invocation
          start: () => {
            if (started || revoked) return undefined;
            started = true;
            const opening = compare();
            // continue a proved callback even when only a generic denial is allowed
            if (!opening.recipient || revoked) return undefined;
            return {
              principal: initial.principal,
              definition,
              intent: Object.freeze({ epoch: intentEpoch, binding, scopeDigest: initial.scopeFingerprint, definitionDigest: fingerprint }),
              // route pre-claim checks through the same live authority as final dispatch
              current: () => !uncertain && compare().authority !== undefined && active(binding),
              // a pending durable call holds the epoch before any handler permit exists
              trackIntent: () => {
                if (indexed || uncertain || compare().authority === undefined || !active(binding)) return undefined;
                indexed = true;
                return track();
              },
              // already-admitted work retains its original provenance during settlement
              provenance: (requestId, argumentsDigest, recordId) => digest(JSON.stringify(['rac-codex-conductor-result-v1', binding, fingerprint, initial.scopeFingerprint, requestId, argumentsDigest, recordId])),
              // take one permit and invoke the domain handler without returning through an await
              dispatch: invoke => {
                const authority = compare().authority;
                if (authority === undefined || revoked || uncertain || dispatched || !indexed) return undefined;
                dispatched = true;
                return invoke(authority.principal, authority.selection.definition, track());
              },
              // only the final synchronous writer encounters fresh or replayed protected bytes
              release: (result, denial, enqueue) => {
                const latest = compare();
                if (!latest.recipient || revoked || released) return false;
                released = true;
                enqueue(latest.authority === undefined ? denial : result);
                return true;
              }
            };
          }
        });
        return lease;
      },
      // freeze the old epoch before any successor can admit calls
      revoke() { revoked = true; },
      // wait only for admitted permits and never convert loss of proof into a clean drain
      async drain(timeoutMs: number) {
        if (!revoked || !Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30_000) return 'unknown';
        if (admitted === 0) return uncertain ? 'unknown' : 'drained';
        if (timeoutMs === 0) return 'timeout';
        drainPromise ??= new Promise<void>(resolve => { drained = resolve; });
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([drainPromise, new Promise<void>(resolve => { deadline = setTimeout(resolve, timeoutMs); })]);
          return admitted !== 0 ? 'timeout' : uncertain ? 'unknown' : 'drained';
        } finally { clearTimeout(deadline); }
      }
    });
  }
}
