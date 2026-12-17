import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { CodexConductorActorScheduleLease } from './codex-conductor-actor-schedule.js';
import type { CodexConductorAdmissionSnapshot } from './codex-conductor-admission-head.js';
import type { CodexConductorCompactPreparationReader, CodexConductorRoleCompact, CodexConductorRoleOwner } from './codex-conductor-agent.js';
import { codexConductorColdPredecessorHolder } from './codex-conductor-cold-handoff.js';
import { CodexConductorCompactionJournal, type CodexCompactionAbandonment, type CodexCompactionAppliedEvidence, type CodexCompactionAttempt,
  type CodexCompactionColdAppliedEvidence, type CodexCompactionCompletionEvidence, type CodexCompactionContextRequest, type CodexCompactionDocument, type CodexCompactionFrontier,
  type CodexCompactionHolder, type CodexCompactionNoEffectEvidence, type CodexCompactionOperation, type CodexCompactionScope,
} from './codex-conductor-compaction.js';
import { codexConductorContextSource, codexConductorRefreshRequest } from './codex-conductor-context.js';
import { codexFocusedHandoffInputBudget } from './codex-conductor-handoff.js';
import { codexConductorHistoricalSource } from './codex-conductor-history.js';
import { publishCodexConductorHostHelperRequest, readCodexConductorHostHelperReceipt,
  type CodexConductorHostHelperReceipt } from './codex-conductor-host-helper.js';
import { codexConductorCachedHandoffMetadata, isCodexConductorCachedPolicyReadback,
  type CodexConductorCachedPolicyReadback } from './codex-conductor-readback.js';
import type { CodexConductorParentCompaction, CodexConductorParentServices } from './codex-conductor-role-provider.js';
import { codexConductorRuntimeNativeSnapshotDigest, codexConductorRuntimeScope, readCodexConductorRuntimeCredentialGeneration,
  verifyCodexConductorRuntimeNativeSnapshot, type CodexConductorRuntimeActivation } from './codex-conductor-runtime-receipts.js';
import type { CodexConductorSidecarResult } from './codex-conductor-sidecar-control.js';
import type { CodexConductorWatchOwner } from './codex-conductor-watch-provider.js';
import type { CodexServerRequest } from './codex.js';
import { isObject } from './structured.js';

const unavailable = 'Conductor compaction unavailable';
const maxHelperMs = 130_000;
const maxMainMs = 120_000;
const pollMs = 100;
const digest = /^[a-f0-9]{64}$/u;
declare const boundaryBrand: unique symbol;
export type CodexConductorCompactionBoundaryProof = Readonly<{
  holder: CodexCompactionHolder; threadId: string; operationId: string;
  phase: 'applied' | 'never-released'; checkpointDigest: string | null; [boundaryBrand]: never;
}>;
export type CodexConductorCompactionRecoveryBaseline = Readonly<{
  document: CodexCompactionDocument;
  activation: CodexConductorRuntimeActivation;
  head: CodexConductorAdmissionSnapshot;
  abandonment?: CodexCompactionAbandonment;
}>;
const boundaries = new WeakSet<object>();
type Options = Parameters<CodexConductorParentServices['compaction']>[0];
type Ready = Extract<CodexConductorHostHelperReceipt, { kind: 'ready' }>;
type Work = {
  actor: CodexConductorWatchOwner; lease: CodexConductorActorScheduleLease; token: CodexCompactionOperation; attempt: CodexCompactionAttempt;
  requestSha256: string; prepared: object; source: CodexConductorCompactPreparationReader['source'];
  receipt?: { value: Ready; sha256: string };
  noEffect?: CodexCompactionNoEffectEvidence;
  write?: CodexConductorRoleCompact;
  dispatched: boolean;
  started?: { turnId: string; sequence: number };
  context?: CodexCompactionContextRequest;
  applied?: CodexCompactionAppliedEvidence;
  appliedWork?: Promise<boolean>;
  item?: { id: string; sequence: number };
  terminal?: CodexCompactionCompletionEvidence;
  finish?: (ok: boolean) => void;
};

// commit only reviewed exact bytes, not arbitrary caller-selected hash material
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

// a boundary proof is valid only inside the owning coordinator's final publication call
export function isCodexConductorCompactionBoundaryProof(value: unknown): value is CodexConductorCompactionBoundaryProof {
  return typeof value === 'object' && value !== null && boundaries.has(value);
}

// the journal scopes an epoch separately from the exact native holder generation
function holderOf(owner: CodexConductorRoleOwner) {
  return { holderId: owner.holderId, generation: owner.generation, controllerEpoch: owner.epoch };
}

// original wire ids are typed and must not be converted across a request and its applied receipt
function nativeId(value: unknown): value is string | number {
  return typeof value === 'string' && value.length > 0 && value.length <= 160
    || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// test only the already authenticated private artifact named by a fixed host status
function receiptSelector(value: CodexConductorSidecarResult, kind: 'ready' | 'running' | 'exited' | 'retired'): string | undefined {
  return value.kind === kind && 'receiptSha256' in value ? value.receiptSha256 : undefined;
}

// bound native work without classifying a watchdog or transport loss as retirement
async function beforeDeadline<T>(task: Promise<T>, timeout: number): Promise<T | undefined> {
  const expiry = new AbortController();
  try { return await Promise.race([task, delay(timeout, undefined, { signal: expiry.signal })]); }
  finally { expiry.abort(); }
}

/** compose one parent journal, native observation chain and independently owned focused helper */
export function createCodexConductorCompactionCoordinator(options: Options): CodexConductorParentCompaction | undefined {
  const { binding, directory, holder } = options;
  const sealed = binding.descriptor;
  const role = sealed.roleLaunch;
  const credential = sealed.containment.credentialDirectory;
  // only a sealed exact model and effort can produce an equivalent no-principal helper
  if (role === undefined || role.effort === null || credential === undefined || role.model !== options.model.model
      || role.effort !== options.model.effort || holder.holderId !== sealed.scope.holderId || holder.generation !== sealed.scope.generation
      || holder.descriptorSha256 !== binding.descriptorSha256 || sealed.scope.instanceId === undefined) return undefined;
  const signedScope = codexConductorRuntimeScope(binding, sealed.scope.instanceId);
  const model = role.model;
  const effort = role.effort;
  const accountDigest = sealed.qualification.accountDigest;
  let selected: CodexConductorRoleOwner | undefined;
  let scope: CodexCompactionScope | undefined;
  let journal: CodexConductorCompactionJournal | undefined;
  let booting = false;
  let frontier: CodexCompactionFrontier | undefined;
  let active: Work | undefined;
  let retained: { applied: CodexCompactionAppliedEvidence; checkpoint: string } | undefined;
  let retired: CodexCompactionNoEffectEvidence | null = null;
  const cold = sealed.selection.kind === 'resume' ? sealed.selection.handoff : undefined;
  const coldSource = options.cold;
  let coldRequest: { request: CodexServerRequest; windowId: string; offer?: { owner: CodexConductorRoleOwner; sequence: number } } | undefined;
  let coldApplied: CodexCompactionColdAppliedEvidence | undefined;
  let coldSelectionDigest: string | undefined;

  // permit the one cold boot callback before a normal selected writer can exist
  const coldCurrent = (): boolean => cold !== undefined && coldSource?.current() === true && options.current() === true;

  // require the actual selected parent and the still-current actor port's exact thread and epoch
  const owns = (owner: CodexConductorRoleOwner | undefined, actor?: CodexConductorWatchOwner): owner is CodexConductorRoleOwner => {
    try {
      if (owner === undefined || !isDeepStrictEqual(owner, selected) || !options.current()) return false;
      if (actor === undefined) return true;
      const position = actor.port.position();
      return options.actor() === actor && actor.current() && position.threadId === owner.threadId && position.epoch === owner.epoch
        && isDeepStrictEqual(actor.store.scope, signedScope);
    } catch { return false; }
  };

  // compare current credential metadata only; the parent owns any pure cached successor verification
  const credentialGeneration = (actor: CodexConductorWatchOwner): string | undefined =>
    readCodexConductorRuntimeCredentialGeneration({ ...actor.store, directory: credential });

  // the proof must be locally verified for precisely this native scope even after a cooperating rotation
  const verifiedReadback = (checked: unknown, threadId: string): checked is CodexConductorCachedPolicyReadback =>
    isCodexConductorCachedPolicyReadback(checked)
    && verifyCodexConductorRuntimeNativeSnapshot(checked.nativeSnapshot, { binding, scope: signedScope, threadId });

  // maintain one exact attempt across helper, admitted native compact and independently applied context
  const currentWork = (work: Work): boolean => active === work && work.lease.current() && owns(selected, work.actor);

  // only the same actually retained holder may inherit its previously signed application baseline
  const belongsToObserver = (baseline: CodexConductorCompactionRecoveryBaseline, checked: CodexConductorCachedPolicyReadback,
    owner: CodexConductorRoleOwner): boolean => {
    const { document, activation, head } = baseline;
    const prior = activation.nativeSnapshot;
    const original = activation.originSelectionReceiptSha256 ?? activation.selectionReceiptSha256;
    const boundaryHolder = head.holder;
    // an observer receipt does not permit a replacement native process or an unresolved compact
    if (!owns(owner) || head.phase !== 'effects-released' || head.controller !== 'observer' || head.lease?.epoch !== owner.epoch
        || head.lease.cut < activation.lease.cut || activation.lease.epoch >= owner.epoch || activation.headRevision >= head.revision
        || !isDeepStrictEqual(head.scope, signedScope) || head.sidecarGrants.length !== 0 || boundaryHolder === null
        || !isDeepStrictEqual(boundaryHolder, activation.holder) || !isDeepStrictEqual(boundaryHolder.owner, holder.host)
        || !isDeepStrictEqual(boundaryHolder.native, holder.native)
        || boundaryHolder.endpoint.device !== holder.endpoint.device || boundaryHolder.endpoint.inode !== holder.endpoint.inode
        || head.selected?.threadId !== owner.threadId || head.selected.receiptSha256 !== original
        || activation.policyExternal !== 'verified' || activation.compactionBaselineDigest === null || !digest.test(activation.compactionBaselineDigest)
        || !verifyCodexConductorRuntimeNativeSnapshot(prior, { binding, scope: signedScope, threadId: owner.threadId })
        || codexConductorRuntimeNativeSnapshotDigest(prior) !== activation.nativeSnapshotDigest
        || !isDeepStrictEqual({ ...prior, credentialGenerationSha256: checked.nativeSnapshot.credentialGenerationSha256 }, checked.nativeSnapshot)
        || !isDeepStrictEqual(document.scope, scope) || document.active !== null) return false;
    // a retained attempt may predate the previous controller epoch but cannot belong to a foreign physical generation
    const fromPredecessor = (attempt: CodexCompactionHolder): boolean =>
      attempt.holderId === owner.holderId && attempt.generation === owner.generation && attempt.controllerEpoch <= activation.lease.epoch;
    return document.cold != null ? fromPredecessor(document.cold.applied.holder)
      && document.cold.applied.threadId === owner.threadId : (document.retained === null || fromPredecessor(document.retained.holder))
      && (document.retired === null || fromPredecessor(document.retired.holder));
  };

  // the host status selector never carries history, configuration, a native request or a capability
  const status = (work: Work): Promise<CodexConductorSidecarResult> => {
    // never use a port position after an await revoked the scheduling lease
    if (!currentWork(work)) throw new Error(unavailable);
    return work.actor.port.read('compact-helper.status', work.attempt.operationId, work.requestSha256);
  };

  // publish only after both the exact journal transition and the host's positive physical release
  const refreshBoundary = (work: Work, phase: CodexConductorCompactionBoundaryProof['phase'], checkpointDigest: string | null): boolean => {
    if (!currentWork(work)) return false;
    const proof = Object.freeze({ holder: Object.freeze({ ...work.attempt.holder }), threadId: work.attempt.scope.threadId,
      operationId: work.attempt.operationId, phase, checkpointDigest }) as CodexConductorCompactionBoundaryProof;
    boundaries.add(proof);
    try { return options.refreshBoundary(proof) === true && currentWork(work); }
    finally { boundaries.delete(proof); }
  };

  // the receipt must match the original held source and exact owner, never only a valid-looking SHA
  const artifact = (work: Work, selector: string | undefined): CodexConductorHostHelperReceipt | undefined => {
    if (selector === undefined || !currentWork(work)) return undefined;
    const value = readCodexConductorHostHelperReceipt(work.actor.store, work.requestSha256, selector);
    return value !== undefined && value.operationId === work.attempt.operationId && value.requestSha256 === work.requestSha256
      && value.threadId === work.attempt.scope.threadId && isDeepStrictEqual(value.holder, work.attempt.holder)
      && isDeepStrictEqual(value.before, work.attempt.before) ? value : undefined;
  };

  // build a verified local frontier using actual compact lifecycle observations, not invented history rows
  const atFrame = (work: Work, sequence: number, terminalDigest?: string): CodexCompactionFrontier => ({
    revision: sequence, cursor: sequence, historyDigest: terminalDigest ?? work.attempt.before.historyDigest,
    lastTurnId: terminalDigest === undefined ? work.attempt.before.lastTurnId : work.started!.turnId,
  });

  // when the same live main has already installed a checkpoint, preserve it across inline fresh context
  const effects: CodexConductorParentCompaction['effects'] = {
    async prepareCompact(owner, request, reader) {
      const source = reader.source;
      const actor = options.actor();
      const book = journal;
      // ensure the actual source ends at the actor's current cut before spending the separate lane
      if (active !== undefined || actor === undefined || book === undefined || !owns(owner)
          || source.threadId !== owner.threadId || source.epoch !== owner.epoch || source.cut <= source.from) return undefined;
      const lease = await actor.schedule.acquire();
      // local slot refusal before persistence cannot create a durable Main hold
      if (lease === undefined) return undefined;
      let keepLease = false;
      try {
        // a pending watch exchange must finish before source validation or durable hold creation
        if (active !== undefined || !lease.current() || !owns(owner, actor) || actor.port.position().cut !== source.cut) return undefined;
        const checked = await options.refreshReadback(reader, 'cut');
        const metadata = verifiedReadback(checked, owner.threadId) ? codexConductorCachedHandoffMetadata(checked, model, effort) : undefined;
        const inputBudget = metadata === undefined ? undefined : codexFocusedHandoffInputBudget(metadata);
        // do not issue new native metadata or substitute a guessed catalog before the host claims the cut
        if (checked === undefined || inputBudget === undefined || !lease.current() || !owns(owner, actor)
            || actor.port.position().cut !== source.cut || credentialGeneration(actor) !== checked.nativeSnapshot.credentialGenerationSha256) return undefined;
        const previous = await book.priorHistory();
        // the first presentation must be genuine fresh state or retain the proven original in-memory application
        if (previous === undefined || previous.previous !== (retained?.checkpoint ?? null) || !lease.current() || !owns(owner, actor)) return undefined;
        const operatorFocus = request.instructions ?? null;
        const history = codexConductorHistoricalSource({ turns: source.turns, olderHistoryOmitted: source.olderHistoryOmitted,
          previousCheckpoint: previous.previous, inputBudget, operatorAuthored: options.operatorAuthored?.(owner.threadId, source.turns),
          ...(operatorFocus === null ? {} : { operatorFocus }) });
        const last = source.turns.at(-1);
        frontier = { revision: source.cut, cursor: source.cut, historyDigest: history.historyDigest,
          lastTurnId: isObject(last) && typeof last.id === 'string' ? last.id : null };
        // once persistence can begin, preserve the scheduling hold even on a lost journal acknowledgement
        keepLease = true;
        const token = await book.reserve({ historyDigest: history.historyDigest, inputDigest: history.inputDigest,
          focusDigest: operatorFocus === null ? null : sha(operatorFocus),
          previousCheckpointDigest: previous.previous === null ? null : sha(previous.previous) });
        const attempt = token === undefined ? undefined : await book.heldAttempt(token);
        // retain any ambiguous local hold; never create a replacement operation if a later boundary fails
        if (token === undefined || attempt === undefined || !lease.current() || !owns(owner, actor) || actor.port.position().cut !== source.cut
            || credentialGeneration(actor) !== checked.nativeSnapshot.credentialGenerationSha256) return undefined;
        const requestSha256 = publishCodexConductorHostHelperRequest(actor.store, { operationId: attempt.operationId, threadId: owner.threadId,
          epoch: owner.epoch, from: source.from, cut: source.cut, operatorFocus });
        if (requestSha256 === undefined || !lease.current() || !owns(owner, actor)) return undefined;
        const work: Work = { actor, lease, token, attempt, requestSha256, prepared: Object.freeze({}), source, dispatched: false };
        active = work;
        const reservation = actor.port.reserve('compact-helper.begin', attempt.operationId, requestSha256);
        if (reservation === undefined) return undefined;
        // a grant is spent only for the reserved, authenticated cut and is never retried after a send
        if (reservation.epoch !== owner.epoch || reservation.frame.op !== 'compact-helper.begin'
            || reservation.frame.operationId !== attempt.operationId || reservation.frame.requestSha256 !== requestSha256
            || !currentWork(work) || actor.port.position().cut !== source.cut
            || credentialGeneration(actor) !== checked.nativeSnapshot.credentialGenerationSha256 || !actor.grant(reservation.frame)) {
          actor.port.cancel(reservation);
          return undefined;
        }
        const begin = await actor.port.send(reservation);
        if (begin.kind !== 'accepted' || !currentWork(work)) return undefined;
        let confirmed = checked.nativeSnapshot.credentialGenerationSha256;
        let successorReadCount = 0;
        const deadline = performance.now() + maxHelperMs;
        while (currentWork(work) && performance.now() < deadline) {
          const generation = credentialGeneration(actor);
          // a cooperating rotation is accepted only through the parent's same-epoch cached readback writer
          if (generation !== undefined && generation !== confirmed) {
            if (++successorReadCount > 15) return undefined;
            const successor = await options.refreshReadback(reader, 'successor');
            if (verifiedReadback(successor, owner.threadId)
                && successor.nativeSnapshot.credentialGenerationSha256 === credentialGeneration(actor)) {
              confirmed = successor.nativeSnapshot.credentialGenerationSha256;
            }
          }
          const observed = await status(work);
          const readySelector = receiptSelector(observed, 'ready');
          const retiredSelector = receiptSelector(observed, 'retired');
          if (readySelector !== undefined) {
            const receipt = artifact(work, readySelector);
            // account, input and current credential generation all belong to the actually retired helper
            if (receipt?.kind !== 'ready' || receipt.inputSha256 !== attempt.source.inputDigest || receipt.model !== model
                || receipt.effort !== effort || receipt.accountDigest !== accountDigest || receipt.credentialGenerationSha256 !== confirmed
                || confirmed !== credentialGeneration(actor)) return undefined;
            work.receipt = { value: receipt, sha256: readySelector };
            return work.prepared;
          }
          if (retiredSelector !== undefined) {
            const receipt = artifact(work, retiredSelector);
            if (receipt?.kind !== 'no-main-effect') return undefined;
            work.noEffect = { operationId: receipt.operationId, holder: receipt.holder, before: receipt.before, threadId: receipt.threadId,
              requestDigest: null, neverReleased: true };
            if (await book.reconcile('never-released', work.noEffect) && refreshBoundary(work, 'never-released', null)) {
              retired = work.noEffect;
              active = undefined;
              keepLease = false;
            }
            return undefined;
          }
          // a refusal, unknown result or expired watcher never supplies positive helper evidence
          if (observed.kind !== 'running' && observed.kind !== 'queued') return undefined;
          await delay(pollMs);
        }
      } catch { /* preserve any durable hold and let the owning connection fence the uncertain attempt */ }
      finally {
        // after a possible journal hold only positive release or exact controller closure may hand off
        if (!keepLease) lease.release();
      }
      return undefined;
    },
    async compact(operation) {
      const work = active;
      const book = journal;
      // only the process-local pre-N token can enter the one exact pre-reserved native write
      if (work === undefined || book === undefined || !currentWork(work) || !isDeepStrictEqual(selected, {
        holderId: operation.holderId, generation: operation.generation, epoch: operation.epoch, threadId: operation.threadId,
      }) || operation.prepared !== work.prepared || operation.source !== work.source || work.receipt === undefined || work.write !== undefined) return false;
      const result = work.receipt.value;
      work.write = operation;
      try {
        if (result.credentialGenerationSha256 !== credentialGeneration(work.actor)
            || !await book.prepare(work.token, result.historicalJson, operation.nativeRequestId) || !currentWork(work)) return false;
        const armed = await status(work);
        // only the host's actual exact-N continuation acknowledgement can authorize the journal dispatch
        if (receiptSelector(armed, 'running') !== work.receipt.sha256 || !currentWork(work)
            || result.credentialGenerationSha256 !== credentialGeneration(work.actor)) return false;
        const terminal = new Promise<boolean>(resolve => { work.finish = resolve; });
        const outcome = Promise.all([operation.response, terminal]);
        void outcome.catch(() => undefined);
        if (!await book.dispatch(work.token)) return false;
        const evidence = await beforeDeadline(outcome, maxMainMs);
        // RPC acceptance is distinct from the matching applied context, compaction item and native terminal
        if (evidence === undefined || !isObject(evidence[0]) || Object.keys(evidence[0]).length !== 0 || evidence[1] !== true
            || work.terminal === undefined || work.appliedWork === undefined || !await work.appliedWork || !currentWork(work)
            || !await book.reconcile('completed', work.terminal) || !await book.apply() || !currentWork(work)) return false;
        const released = await status(work);
        // applied disk state alone does not release the native Main hold
        if (receiptSelector(released, 'exited') !== work.receipt.sha256 || work.applied === undefined
            || !refreshBoundary(work, 'applied', result.historicalSha256)) return false;
        retained = { applied: work.applied, checkpoint: result.historicalJson };
        coldApplied = undefined;
        active = undefined;
        work.lease.release();
        return true;
      } catch { return false; }
      finally { work.finish = undefined; }
    },
    async restoration(window, request) {
      const work = active;
      const book = journal;
      // cold context comes only from the exact previously authorized private stage
      if (window.turnId === null) {
        const old = coldSource?.document;
        const checkpoint = old?.retained;
        if (!coldCurrent() || cold === undefined || old === undefined || !options.fresh || selected !== undefined || coldRequest !== undefined
            || window.reason !== 'resume' || window.threadId !== cold.threadId || request.method !== codexConductorRefreshRequest
            || typeof request.id !== 'number' || !nativeId(request.id)
            || (checkpoint?.checkpointDigest ?? null) !== cold.checkpointSha256
            || checkpoint != null && sha(checkpoint.checkpoint) !== cold.checkpointSha256) throw new Error(unavailable);
        coldRequest = { request, windowId: window.windowId };
        // omission preserves native conversational history without adding a synthetic checkpoint
        return { generation: cold.restoreGeneration, ...(checkpoint == null ? {}
          : { historicalContext: { kind: 'untrusted', value: checkpoint.checkpoint } }) };
      }
      if (!owns(selected) || request.method !== codexConductorRefreshRequest) throw new Error(unavailable);
      if (work === undefined) return retained === undefined ? {} : { historicalContext: { kind: 'untrusted', value: retained.checkpoint } };
      const params = request.params;
      // manual restoration is sourced only from the actual exact dispatch and that same live turn
      if (book === undefined || !currentWork(work) || !work.dispatched || work.write === undefined || work.started?.turnId !== window.turnId
          || work.context !== undefined || !nativeId(request.id) || window.threadId !== work.attempt.scope.threadId
          || !isObject(params) || params.threadId !== window.threadId || params.turnId !== window.turnId
          || params.sourceId !== window.sourceId || params.windowId !== window.windowId) throw new Error(unavailable);
      const proof: CodexCompactionContextRequest = { operationId: work.attempt.operationId, holder: work.attempt.holder, threadId: window.threadId,
        requestDigest: sha(work.write.line), compactTurnId: window.turnId, windowId: window.windowId, nativeRequestId: request.id,
        sourceId: codexConductorContextSource };
      work.context = proof;
      const restoration = await book.restoration(work.token, proof);
      if (restoration === undefined || !currentWork(work)) throw new Error(unavailable);
      return { generation: restoration.generation, historicalContext: { kind: 'untrusted', value: restoration.historicalJson } };
    },
    // grant only the exact original cold callback and its reserved generation
    coldRefresh(owner, callback, write) {
      const pending = coldRequest;
      if (!coldCurrent() || cold === undefined || pending === undefined || pending.offer !== undefined
          || pending.request !== callback.request || typeof pending.request.id !== 'number' || write.id !== pending.request.id
          || owner.holderId !== holder.holderId || owner.generation !== holder.generation || owner.threadId !== cold.threadId
          || !Number.isSafeInteger(callback.sequence) || callback.sequence < 1 || !digest.test(write.lineSha256)) return undefined;
      const observed = { threadId: cold.threadId, sourceId: codexConductorContextSource, requestId: write.id, windowId: pending.windowId } as const;
      const decisionSha256 = sha(JSON.stringify(['rac-conductor/cold-restore/v1', binding.descriptorSha256, cold.predecessor,
        cold.journal.sha256, cold.checkpointSha256, observed, owner, callback.sequence, cold.restoreGeneration, write.lineSha256]));
      pending.offer = { owner, sequence: callback.sequence };
      return { observed, prepared: { ...observed, generation: cold.restoreGeneration, checkpointSha256: cold.checkpointSha256, decisionSha256 },
        reply: { requestId: write.id, generation: cold.restoreGeneration, lineSha256: write.lineSha256 } };
    },
    async applied(owner, observation, sequence) {
      const work = active;
      const book = journal;
      // accept only the actual same-window acknowledgement and hashes of what was sent
      if (observation.turnId === null) {
        const pending = coldRequest;
        if (!coldCurrent() || cold === undefined || pending?.offer === undefined || coldApplied !== undefined
            || !isDeepStrictEqual(pending.offer.owner, owner) || observation.threadId !== owner.threadId
            || observation.reason !== 'resume' || observation.sourceId !== codexConductorContextSource
            || observation.requestId !== pending.request.id || !nativeId(observation.requestId) || observation.windowId !== pending.windowId
            || observation.generation !== cold.restoreGeneration || observation.historicalDigest !== (cold.checkpointSha256 ?? undefined)
            || typeof observation.liveDigest !== 'string' || !digest.test(observation.liveDigest) || observation.liveDigest === cold.checkpointSha256
            || !Number.isSafeInteger(sequence) || sequence <= pending.offer.sequence) return false;
        coldApplied = Object.freeze({ holder: holderOf(owner), threadId: owner.threadId, turnId: null, reason: 'resume', sourceId: codexConductorContextSource,
          windowId: pending.windowId, nativeRequestId: observation.requestId, generation: cold.restoreGeneration, historicalDigest: cold.checkpointSha256,
          liveDigest: observation.liveDigest, sequence });
        return true;
      }
      // this callback receives commitments only from the Agent's actually sent and natively applied exact context
      if (!owns(owner) || typeof observation.turnId !== 'string' || observation.threadId !== owner.threadId
          || observation.sourceId !== codexConductorContextSource || typeof observation.liveDigest !== 'string'
          || !digest.test(observation.liveDigest) || !Number.isSafeInteger(sequence) || sequence <= 0) return false;
      if (work === undefined) return observation.historicalDigest === (retained === undefined ? undefined : sha(retained.checkpoint));
      const expected = work.context;
      if (book === undefined || !currentWork(work) || expected === undefined || work.applied !== undefined || work.started === undefined
          || sequence <= work.started.sequence || observation.turnId !== expected.compactTurnId
          || observation.requestId !== expected.nativeRequestId || observation.windowId !== expected.windowId
          || observation.historicalDigest !== work.receipt?.value.historicalSha256 || typeof observation.historicalDigest !== 'string'
          || typeof observation.generation !== 'string') return false;
      const proof: CodexCompactionAppliedEvidence = { ...expected, generation: observation.generation, historicalDigest: observation.historicalDigest,
        liveDigest: observation.liveDigest, frontier: atFrame(work, sequence) };
      frontier = proof.frontier;
      work.applied = proof;
      work.appliedWork = book.observeApplied(proof);
      return await work.appliedWork;
    },
    observeLifecycle(turn, event) {
      const work = active;
      // the actual Agent correlator calls only for the native current execution; ordinary turns are not manual proofs
      if (work === undefined || !work.dispatched) return undefined;
      if (!currentWork(work) || !isDeepStrictEqual(holderOf(turn), work.attempt.holder) || turn.threadId !== work.attempt.scope.threadId
          || !Number.isSafeInteger(event.sequence) || event.sequence <= work.attempt.before.cursor) throw new Error(unavailable);
      if (event.type === 'started') {
        if (work.started !== undefined || turn.turnId === work.attempt.before.lastTurnId) throw new Error(unavailable);
        work.started = { turnId: turn.turnId, sequence: event.sequence };
        frontier = atFrame(work, event.sequence);
        return undefined;
      }
      if (work.started?.turnId !== turn.turnId || event.sequence <= work.started.sequence || work.terminal !== undefined) throw new Error(unavailable);
      if (event.type === 'compacted') {
        if (event.itemId === undefined || work.item !== undefined) throw new Error(unavailable);
        work.item = { id: event.itemId, sequence: event.sequence };
        return undefined;
      }
      const applied = work.applied;
      const item = work.item;
      // bind the terminal frontier to actual chained evidence until a later complete history cut supersedes it
      if (event.status !== 'completed' || applied === undefined || item === undefined || event.sequence <= item.sequence
          || event.sequence <= applied.frontier.cursor) { work.finish?.(false); return undefined; }
      frontier = atFrame(work, event.sequence, sha(JSON.stringify(['rac-conductor-compaction-terminal/v1', work.attempt.before.historyDigest,
        turn.turnId, item.id, applied.generation, applied.historicalDigest, applied.liveDigest, event.sequence])));
      work.terminal = { operationId: work.attempt.operationId, requestDigest: applied.requestDigest, holder: work.attempt.holder,
        threadId: turn.threadId, before: work.attempt.before, after: frontier, compactionItemId: item.id, compactTurnId: turn.turnId,
        terminal: 'completed', qualifiedGeneration: applied.generation, windowId: applied.windowId };
      work.finish?.(true);
      return undefined;
    },
  };

  return Object.freeze({
    effects: Object.freeze(effects),
    // initialize only a freshly constructed thread; attach never substitutes missing or stale historical evidence
    async prepare(checked, owner, history) {
      if (selected !== undefined || !options.current() || !verifiedReadback(checked, owner.threadId)
          || owner.holderId !== holder.holderId || owner.generation !== holder.generation
          || !Number.isSafeInteger(owner.epoch) || owner.epoch <= 0) throw new Error(unavailable);
      selected = Object.freeze({ ...owner });
      scope = Object.freeze({ ownerAgentId: sealed.scope.ownerAgentId, placeId: sealed.scope.placeId, threadId: owner.threadId, accountDigest, model, effort });
      const book = new CodexConductorCompactionJournal({
        directory, scope,
        // bootstrap's empty frontier exists only during fresh journal creation and cannot release effects
        current() {
          const currentScope = scope;
          const actor = options.actor();
          if (!owns(selected) || frontier === undefined || currentScope === undefined
              || !booting && (actor === undefined || !owns(selected, actor))) return undefined;
          const work = active;
          const activeTurnId = work?.terminal === undefined ? work?.started?.turnId ?? null : null;
          const applied = work?.applied ?? retained?.applied;
          return { scope: currentScope, holder: holderOf(selected), frontier, idle: activeTurnId === null, activeTurnId,
            ...(applied === undefined ? {} : { applied }), ...(coldApplied === undefined ? {} : { coldApplied }) };
        },
        freshDirectory: candidate => booting && options.fresh && sealed.selection.kind === 'start' && owns(selected) && isDeepStrictEqual(candidate, directory),
        verifyNoEffect: (_attempt, observation) => active?.noEffect !== undefined && observation === active.noEffect ? active.noEffect : undefined,
        verifyCompletion: (_attempt, observation) => active?.terminal !== undefined && observation === active.terminal ? active.terminal : undefined,
        verifyContextRequest: (_attempt, observation) => active?.context !== undefined && observation === active.context ? active.context : undefined,
        verifyApplied: (_attempt, observation) => active?.applied !== undefined && observation === active.applied ? active.applied : undefined,
        // only this callback and subsequent verified selection may rebind the new private journal
        verifyColdRestoration(expectation, observation) {
          if (!booting || !owns(selected) || !coldCurrent() || cold === undefined || coldApplied === undefined
              || coldSelectionDigest === undefined || observation !== coldApplied
              || expectation.previous.holder.holderId !== cold.predecessor.holderId
              || expectation.previous.holder.generation !== cold.predecessor.generation
              || (expectation.retained?.checkpointDigest ?? null) !== cold.checkpointSha256
              || !isDeepStrictEqual(expectation.candidate.coldApplied, coldApplied)) return undefined;
          return { scope: expectation.scope, retained: expectation.retained, previous: expectation.previous, applied: coldApplied,
            frontier: expectation.candidate.frontier, retirementDigest: cold.predecessor.retirementSha256, selectionDigest: coldSelectionDigest,
            // tie the empty baseline to exact sealed bytes instead of claiming a historical application
            ...(expectation.retained === null ? { sourceJournalSha256: cold.journal.sha256,
              priorActivationSha256: cold.predecessor.activationSha256 } : {}) };
        },
        // the journal additionally checks the full retained applied proof against this exact independent frontier
        verifyRelease(current, boundary) {
          const actor = options.actor();
          const coldReady = boundary.cold !== null && coldApplied !== undefined && isDeepStrictEqual(boundary.cold.applied, coldApplied);
          return selected !== undefined && (booting ? coldReady && coldCurrent() && owns(selected) : actor !== undefined && owns(selected, actor))
            && (coldReady || boundary.cold === null) && isDeepStrictEqual(current.holder, holderOf(selected))
            && isDeepStrictEqual(boundary.retired, retired) && isDeepStrictEqual(boundary.applied, active?.applied ?? retained?.applied ?? null);
        },
        writeNativeCompact(line) {
          const work = active;
          // this is the only write and must still belong to the actual pre-reserved Agent line
          if (work === undefined || work.write === undefined || work.dispatched || work.write.line !== line
              || !currentWork(work) || work.receipt?.value.credentialGenerationSha256 !== credentialGeneration(work.actor)) throw new Error(unavailable);
          work.dispatched = true;
          return work.write.writeExact(line);
        },
      });
      if (options.fresh) {
        booting = true;
        try {
          // initialize a new conversation or rebind only an actual cold application
          if (sealed.selection.kind === 'start') {
            frontier = { revision: 0, cursor: 0, historyDigest: sha('[]'), lastTurnId: null };
            if (!await book.initialize()) throw new Error(unavailable);
          } else {
            const old = coldSource?.document;
            if (!coldCurrent() || cold === undefined || old === undefined || coldApplied === undefined
                || !isDeepStrictEqual(coldApplied.holder, holderOf(owner)) || history === undefined
                || history.cursor < coldApplied.sequence || !digest.test(history.historyDigest)
                || !await book.matchesInactive(old)) throw new Error(unavailable);
            if (old.retained !== null) retained = { applied: old.retained.observedApplied, checkpoint: old.retained.checkpoint };
            retired = old.retired;
            frontier = { ...history, revision: history.cursor };
            coldSelectionDigest = checked.receiptSha256;
            if (!await book.rebindCold(coldApplied, codexConductorColdPredecessorHolder(cold)) || !coldCurrent()) throw new Error(unavailable);
          }
        }
        finally { booting = false; frontier = undefined; }
      } else {
        // a same-live attach needs the independently checked prior signed application and exact actual inactive journal
        const recovered = options.recoverRetained(checked, owner);
        const baseline = recovered === undefined ? undefined : structuredClone(recovered);
        if (baseline === undefined || !belongsToObserver(baseline, checked, owner)) throw new Error(unavailable);
        // recover only the exact already retired helper while all model effects remain held
        if (baseline.abandonment !== undefined && !await book.recoverAbandoned(baseline.abandonment, () => owns(owner))) throw new Error(unavailable);
        if (!await book.matchesInactive(baseline.document) || !owns(owner)
            || !isDeepStrictEqual(options.recoverRetained(checked, owner), baseline)) throw new Error(unavailable);
        // carry forward historical proof only; a new compact still needs its own complete actual idle frontier
        const previous = baseline.document.retained;
        if (previous !== null) retained = { applied: previous.observedApplied, checkpoint: previous.checkpoint };
        retired = baseline.document.retired;
        coldApplied = baseline.document.cold?.applied;
      }
      journal = book;
    },
  });
}
