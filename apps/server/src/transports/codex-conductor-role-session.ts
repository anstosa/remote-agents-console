import { createHash, createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IntegrationPrincipal } from '../integrations/auth/index.js';
import type { CodexConductorIntentEpoch, CodexConductorIntentIndex, CodexConductorIntentSnapshot } from '../integrations/mcp/codex-conductor-intents.js';
import type { CodexConductorCallBinding, CodexConductorCurrent, CodexConductorEpoch, CodexConductorEpochBinding } from '../integrations/mcp/codex-conductor-lease.js';
import type { IntegrationGateway, ToolCallResult } from '../integrations/mcp/gateway.js';
import type { CodexConductorAcceptedAnswers } from './codex-conductor-accepted-answers.js';
import { openCodexConductorAdmissionRac, type CodexConductorAdmissionBootRefresh, type CodexConductorAdmissionGrant, type CodexConductorAdmissionRac,
  type CodexConductorAdmissionRacOptions, type CodexConductorAdmissionSnapshot } from './codex-conductor-admission-head.js';
import { connectCodexConductorAgent, type CodexConductorAgentOptions, type CodexConductorRoleCall,
  type CodexConductorRoleCallbackWrite, type CodexConductorRoleOwner, type CodexConductorSelectionReader } from './codex-conductor-agent.js';
import type { CodexConductorChannelCallback, CodexConductorChannelCut } from './codex-conductor-channel.js';
import type { ActiveCodexConductorHolderRecord } from './codex-conductor-holder.js';
import { codexConductorToolResultBytes } from './codex-conductor-holder-control.js';
import { isObject, type StructuredConnection } from './structured.js';

const unavailable = 'Codex Conductor role session unavailable';
const digest = /^[a-f0-9]{64}$/u;
const toolMethod = 'item/tool/call';
const questionMethod = 'item/tool/requestUserInput';
const refreshMethod = 'thread/contextRefresh/request';

type SelectionReceipt = Readonly<{ receiptSha256: string }>;
type Readback = Readonly<{ owner: CodexConductorRoleOwner; receiptSha256: string }>;
type Writer = Readonly<{ owner: CodexConductorRoleOwner; frame: CodexConductorAdmissionGrant; evidence: string; kind: string }>;
type Call = Readonly<{ native: CodexConductorRoleCall; binding: CodexConductorCallBinding }>;
type CallbackRelease = Readonly<{ kind: 'gateway' | 'browser'; owner: CodexConductorRoleOwner; id: number; sequence?: number;
  exact?: CodexConductorRoleCallbackWrite; expectedCall?: CodexConductorCallBinding; decision: string }>;
type Epoch = Readonly<{ binding: CodexConductorEpochBinding; token: CodexConductorIntentEpoch; tools: CodexConductorEpoch }>;

export type CodexConductorSessionAuthority = Readonly<{ principal: IntegrationPrincipal;
  scope: Readonly<{ projectIds: readonly string[]; placeIds: readonly string[] }>; authorityGeneration: string; enabled: boolean }>;
export type CodexConductorSessionEpochObservation = Readonly<{ kind: 'start' | 'resume' | 'attach'; holder: ActiveCodexConductorHolderRecord;
  head: CodexConductorAdmissionSnapshot; cut: Readonly<Pick<CodexConductorChannelCut, 'epoch' | 'cut'>>; selectionReceiptSha256: string;
  answerCutSha256: string; intentRevision: number; attachReceiptSha256?: string }>;
export type CodexConductorSessionCompaction = Readonly<Pick<CodexConductorAgentOptions, 'compact' | 'restoration' | 'applied' | 'observeLifecycle'
  | 'captureCompactSource' | 'prepareCompact'>> & Readonly<{
  /** retrieve the exact pre-existing cold restoration decision from the independently verified journal */
  coldRefresh?(owner: CodexConductorRoleOwner, callback: CodexConductorChannelCallback,
    grant: CodexConductorRoleCallbackWrite): CodexConductorAdmissionBootRefresh | undefined;
}>;
export type CodexConductorRoleSessionOptions = Readonly<Pick<CodexConductorAgentOptions,
  'channel' | 'selection' | 'model' | 'catalog' | 'capture' | 'observeCursor' | 'emit' | 'installSidecar' | 'installContinuity'>> & Readonly<{
  admittedHolder: ActiveCodexConductorHolderRecord;
  /** the factory already initialized this physical holder's exact private admission head */
  admission: Omit<CodexConductorAdmissionRacOptions, 'current' | 'selection' | 'dispatch'>;
  gateway: IntegrationGateway;
  /** the same index owned by the production gateway */
  intents: CodexConductorIntentIndex;
  answers: CodexConductorAcceptedAnswers;
  current(): boolean;
  /** lookup actual configured ownership and scope, never derive it from a callback's suggested values */
  authority(): CodexConductorSessionAuthority | undefined;
  /** confirm cached runtime continuity outside head and journal transactions */
  revalidateContinuity?(): Promise<boolean>;
  /** synchronous exact generation fence used at final effect and result release */
  continuityCurrent?(): boolean;
  verifySelection(snapshot: unknown, owner: CodexConductorRoleOwner, reader: CodexConductorSelectionReader):
    SelectionReceipt | undefined | Promise<SelectionReceipt | undefined>;
  /** independently reconcile preserved browser decisions and other host-only state against this exact authenticated cut */
  reconcileAttach?(observation: CodexConductorSessionEpochObservation, intents: CodexConductorIntentSnapshot): string | undefined | Promise<string | undefined>;
  /** publish this locally verified cut and committed intent epoch to the independent host admission verifier */
  publishActivation(observation: CodexConductorSessionEpochObservation, committedIntents: CodexConductorIntentSnapshot): Promise<boolean>;
  compaction?: CodexConductorSessionCompaction;
  promptProvenance?: CodexConductorAgentOptions['promptProvenance'];
}>;

// compare the physical holder fields already independently pinned by the factory and by the actual head
function sameHolder(snapshot: CodexConductorAdmissionSnapshot, holder: ActiveCodexConductorHolderRecord): boolean {
  const selected = snapshot.holder;
  return snapshot.scope.holderId === holder.holderId && snapshot.scope.generation === holder.generation
    && snapshot.scope.selectionSha256 === holder.selectionSha256 && snapshot.scope.catalogSha256 === holder.catalogSha256
    && selected !== null && isDeepStrictEqual(selected.owner, holder.owner) && isDeepStrictEqual(selected.native, holder.active.birth)
    && selected.endpoint.device === holder.socket.dev && selected.endpoint.inode === holder.socket.ino
    && selected.mountsSha256 === holder.active.mountsSha256;
}

// a checked reply cannot be redirected to a new thread, epoch or native incarnation
function sameOwner(left: CodexConductorRoleOwner, right: CodexConductorRoleOwner): boolean {
  return left.holderId === right.holderId && left.generation === right.generation && left.epoch === right.epoch && left.threadId === right.threadId;
}

// project only the gateway's checked structured result, never a generic tool handler or raw protocol payload
function nativeToolResult(result: ToolCallResult): Readonly<{ success: boolean; contentItems: readonly Readonly<{ type: 'inputText'; text: string }>[] }> {
  const text = JSON.stringify(result.structuredContent);
  // bound the exact output before nominating any callback grant
  if (typeof text !== 'string' || Buffer.byteLength(text) > codexConductorToolResultBytes) throw new Error(unavailable);
  return Object.freeze({ success: result.isError !== true, contentItems: Object.freeze([Object.freeze({ type: 'inputText' as const, text })]) });
}

/** compose one role-owning rac controller; no fallback writer, bearer token or loose tool dispatcher is exported */
export async function connectCodexConductorRoleSession(options: CodexConductorRoleSessionOptions): Promise<StructuredConnection> {
  const { admittedHolder: holder, admission, gateway, intents, answers, selection, compaction } = options;
  const scope = admission.scope;
  // reject crossed factory inputs before making a peer connection or reading a payload
  if (scope.holderId !== holder.holderId || scope.generation !== holder.generation || options.channel.holderId !== holder.holderId
      || options.channel.generation !== holder.generation || scope.selectionSha256 !== holder.selectionSha256 || scope.catalogSha256 !== holder.catalogSha256
      || selection.kind === 'start' && scope.selection.method !== 'thread/start'
      || selection.kind === 'resume' && (scope.selection.method !== 'thread/resume' || scope.selection.threadId !== selection.params.threadId)) throw new Error(unavailable);
  const decisionKey = createHmac('sha256', admission.key).update('rac-conductor/role-session/decision-key/v1\0').digest();
  const lifetime = new AbortController();
  const signal = options.channel.signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, options.channel.signal]);
  let closed = false;
  let activation: CodexConductorChannelCut | undefined;
  let readback: Readback | undefined;
  let pendingReadback: Readback | undefined;
  let selected: Epoch | undefined;
  let writer: Writer | undefined;
  let callbackRelease: CallbackRelease | undefined;
  const calls = new Map<number, Call>();

  // keep active source and role identity outside the head lock to prevent local reentry
  const current = (): boolean => {
    try { return !closed && !signal.aborted && options.current() === true; }
    catch { return false; }
  };

  // retain only one exact prefix of the current role's controller selection
  const owns = (owner: CodexConductorRoleOwner, head: CodexConductorAdmissionSnapshot, phase: 'boot-selection' | 'effects-released'): boolean =>
    current() && sameHolder(head, holder) && head.phase === phase && head.controller === 'active'
      && activation !== undefined && head.lease?.epoch === owner.epoch && head.lease.cut === activation.cut && activation.epoch === owner.epoch
      && owner.holderId === holder.holderId && owner.generation === holder.generation
      && (phase === 'boot-selection' || head.selected?.threadId === owner.threadId);

  // resolve principal from the configured live role, not from supplied tool routing fields
  const authority = (): CodexConductorSessionAuthority | undefined => {
    const found = current() ? options.authority() : undefined;
    return found !== undefined && found.principal.authentication === 'conductor' && found.principal.subjectId === scope.ownerAgentId
      && found.principal.federated === undefined && (found.scope.projectIds.includes(scope.projectId) || found.scope.placeIds.includes(scope.placeId))
      && typeof found.authorityGeneration === 'string' && found.authorityGeneration.length > 0 && current() ? found : undefined;
  };

  let head: CodexConductorAdmissionRac;
  try {
    head = openCodexConductorAdmissionRac({ ...admission, current: selectedScope => current() && isDeepStrictEqual(scope, selectedScope),
    // the fresh selection receipt exists only on this exact readback stack
    selection(snapshot, threadId) {
      const proof = pendingReadback;
      return proof !== undefined && proof.owner.threadId === threadId && owns(proof.owner, snapshot, 'boot-selection') ? proof.receiptSha256 : undefined;
    },
    // only one exact previously checked local decision can become a durable dispatch grant
    dispatch(snapshot, frame) {
      const decision = writer;
      return decision !== undefined && isDeepStrictEqual(decision.frame, frame) && owns(decision.owner, snapshot, 'effects-released')
        ? createHmac('sha256', decisionKey).update(JSON.stringify([decision.kind, decision.evidence, decision.owner, frame])).digest('hex') : undefined;
    },
    });
  } catch { decisionKey.fill(0); throw new Error(unavailable); }

  // the host may still hold its short metadata lock when a fresh authenticated cut arrives
  async function inspectAvailable(): Promise<ReturnType<CodexConductorAdmissionRac['inspect']>> {
    let observed = head.inspect();
    // retry only a read that proved no mutation; stale or refused evidence never earns a retry
    for (let attempt = 0; !observed.ok && observed.reason === 'busy' && current() && attempt < 8; attempt += 1) {
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(2 ** attempt, 32)));
      observed = head.inspect();
    }
    return observed;
  }

  // retire only this controller's local claims, leaving actual durable grants and browser decisions intact
  function closeLocal(): void {
    // role teardown can arrive through both the socket and its awaiting caller
    if (closed) return;
    closed = true;
    selected?.tools.revoke();
    // durable predecessor reconciliation is still required even when this memory token is gone
    if (selected !== undefined) intents.suspend(selected.token);
    calls.clear();
    callbackRelease = undefined;
    pendingReadback = undefined;
    writer = undefined;
    decisionKey.fill(0);
    head.close();
  }

  // keep ordinary operations nonblocking while a live tool can wait for a sibling's host transaction
  const activeHead = (owner: CodexConductorRoleOwner, mode?: 'tool-callback'): CodexConductorAdmissionSnapshot | undefined => {
    const state = head.inspect(mode);
    return state.ok && owns(owner, state.head, 'effects-released') ? state.head : undefined;
  };

  // keep the effect's exact configured authority across a cache-only read without holding any lock
  async function continuity(owner: CodexConductorRoleOwner, mode?: 'tool-callback'): Promise<(() => boolean) | undefined> {
    try {
      const epoch = selected;
      // capture scalar scope and authority rather than retaining a mutable policy result
      const snapshotAuthority = () => {
        const found = authority();
        return found === undefined ? undefined : JSON.stringify([found.authorityGeneration, found.enabled,
          found.principal.audience, found.principal.clientId ?? null, [...found.scope.projectIds].sort(), [...found.scope.placeIds].sort()]);
      };
      const initial = snapshotAuthority();
      // share no authority with a new epoch, controller, or changed placement while the read awaited
      const verified = (): boolean => epoch !== undefined && selected === epoch && initial !== undefined
        && epoch.binding.controllerEpoch === owner.epoch && epoch.binding.threadId === owner.threadId
        && activeHead(owner, mode) !== undefined && intents.matchesEpoch(epoch.token, epoch.binding) && snapshotAuthority() === initial;
      if (!verified() || options.revalidateContinuity !== undefined && await options.revalidateContinuity() !== true || !verified()) return undefined;
      return verified;
    } catch { return undefined; }
  }

  // never turn a failed or asynchronous final continuity predicate into permission
  const continuityCurrent = (): boolean => {
    try { return options.continuityCurrent === undefined || options.continuityCurrent() === true; }
    catch { return false; }
  };

  // record the exact future wire bytes before any channel can enqueue them
  function grant(owner: CodexConductorRoleOwner, frame: CodexConductorAdmissionGrant, kind: string, evidence: string,
    operator?: Readonly<{ beforeGrant(): void; notGranted(): void }>): boolean {
    const mode = kind === 'gateway' ? 'tool-callback' : undefined;
    // prove the same active recipient and current authority before each possible cas
    const grantHead = (): CodexConductorAdmissionSnapshot | undefined => {
      const state = activeHead(owner, mode);
      return state !== undefined && selected !== undefined && continuityCurrent() && intents.matchesEpoch(selected.token, selected.binding)
        && selected.binding.controllerEpoch === owner.epoch && selected.binding.threadId === owner.threadId && authority() !== undefined ? state : undefined;
    };
    const state = grantHead();
    // no nested authorization, unselected holder or suspended epoch confers a write
    if (state === undefined || writer !== undefined) {
      // all checks above are nonmutating; only this actual pre-head branch can release a queued browser attempt
      operator?.notGranted();
      return false;
    }
    writer = Object.freeze({ owner, frame, kind, evidence });
    try {
      // make accepted browser provenance durable immediately before the first head mutation attempt
      operator?.beforeGrant();
      let decision = head.recordDispatchUnknown(state.revision, frame, mode);
      // a sibling's new revision is a proven prewrite miss, not permission to repeat an effect
      if (mode === 'tool-callback' && !decision.ok && decision.reason === 'stale') {
        const newer = grantHead();
        // only the same reply may attempt one fresh cas on the still-current exact owner
        if (newer !== undefined) decision = head.recordDispatchUnknown(newer.revision, frame, mode);
      }
      return decision.ok && current();
    }
    finally { writer = undefined; }
  }

  // bind gateway permission reads to the exact native callback the role adapter observed
  function currentCall(binding: CodexConductorCallBinding): CodexConductorCurrent | undefined {
    const call = typeof binding.nativeRequestId === 'number' ? calls.get(binding.nativeRequestId) : undefined;
    // check recipient, epoch and scope before allowing even a business-cache lookup
    if (call === undefined || !continuityCurrent() || !isDeepStrictEqual(call.binding, binding) || !call.native.canDispatch()
        || selected === undefined || !intents.matchesEpoch(selected.token, selected.binding) || activeHead(call.native, 'tool-callback') === undefined) return undefined;
    const latest = authority();
    return latest === undefined ? undefined : Object.freeze({ ...latest, binding: call.binding });
  }

  // use the exact approved cut and reconcile real durable intent state before opening a gateway epoch
  async function openEpoch(owner: CodexConductorRoleOwner, evidence: Readback, cut: CodexConductorChannelCut,
    kind: CodexConductorSessionEpochObservation['kind'], state: CodexConductorAdmissionSnapshot): Promise<boolean> {
    const before = await intents.inspect();
    // a missing, unreconciled or already activated journal is not a new epoch
    if (before === undefined || before.unresolved || !current() || selected !== undefined || !sameOwner(owner, evidence.owner)) return false;
    const answerCut = answers.reconcileCut(cut.epoch, cut.cut, current);
    // an unavailable or unresolved browser journal never means no outstanding decisions
    if (answerCut === undefined || answerCut.unsettled !== 0) return false;
    // do not let journal or host publication see native question bodies
    const position = Object.freeze({ epoch: cut.epoch, cut: cut.cut });
    const proposal = Object.freeze({ kind, holder, head: state, cut: position, selectionReceiptSha256: evidence.receiptSha256,
      answerCutSha256: answerCut.digest, intentRevision: before.revision });
    const receipt = kind === 'attach' ? await options.reconcileAttach?.(proposal, before) : undefined;
    // same-live adoption includes an independent browser-decision and host-state reconciliation proof
    if (kind === 'attach' && (typeof receipt !== 'string' || !digest.test(receipt)) || !current()) return false;
    const observed = await inspectAvailable();
    // do not activate after the selected head or scope changed while a journal was read
    if (!observed.ok || observed.head.revision !== state.revision || !sameHolder(observed.head, holder) || authority() === undefined) return false;
    const binding: CodexConductorEpochBinding = Object.freeze({ ownerAgentId: scope.ownerAgentId, placeId: scope.placeId, projectId: scope.projectId,
      holderId: owner.holderId, holderGeneration: owner.generation, controllerEpoch: owner.epoch, threadId: owner.threadId });
    const observation: CodexConductorSessionEpochObservation = Object.freeze({ ...proposal, ...(receipt === undefined ? {} : { attachReceiptSha256: receipt }) });
    const token = await intents.activate(binding, observation);
    // an activation that lost its original controller cannot license a successor
    if (token === undefined) return false;
    try {
      // recheck exact head, intent rows and browser cut on both sides of publication
      const verified = async (): Promise<CodexConductorIntentSnapshot | undefined> => {
        const committed = await intents.inspect();
        const after = await inspectAvailable();
        const reconciled = answers.reconcileCut(cut.epoch, cut.cut, current);
        // the new intent epoch may not already have calls or have changed after publication
        return current() && after.ok && after.head.revision === observed.head.revision && intents.matchesEpoch(token, binding)
          && committed !== undefined && committed.revision === before.revision + 1 && isDeepStrictEqual(committed.epoch, binding)
          && !committed.unresolved && committed.records.length === 0 && reconciled?.unsettled === 0 && reconciled.digest === answerCut.digest
          ? committed : undefined;
      };
      const committed = await verified();
      // outside publication cannot promote an uncommitted or subsequently drifted epoch
      if (committed === undefined || await options.publishActivation(observation, committed) !== true || await verified() === undefined) throw new Error(unavailable);
      const tools = gateway.openCodexConductorEpoch({ binding, intentEpoch: token, current: currentCall });
      selected = Object.freeze({ binding, token, tools });
      return true;
    } catch { intents.suspend(token); return false; }
  }

  // materialize a one-use reply latch only inside the actual gateway or journal's final checked enqueue
  function withReply(decision: CallbackRelease, enqueue: () => boolean | undefined): boolean {
    // no owned final-release stack can be recursively reused
    if (callbackRelease !== undefined || !current() || !continuityCurrent()) return false;
    callbackRelease = decision;
    try { return enqueue() !== false && callbackRelease === undefined; }
    finally { callbackRelease = undefined; }
  }

  try {
    const connection = await connectCodexConductorAgent({ channel: { ...options.channel, signal,
      // ordinary transport loss does not turn a detached physical holder into a terminal one
      revoke(retired) {
        const unexpected = !closed;
        closeLocal();
        // the structured owner classifies transport loss separately from a native terminal turn
        try { return options.channel.revoke(retired); }
        finally { if (unexpected) options.emit({ type: 'exited' }); }
      } }, selection,
    conductorId: scope.ownerAgentId, questionScope: { placeId: scope.placeId, projectId: scope.projectId, native: holder.active.birth },
    model: options.model, catalog: options.catalog, current,
    // a native cold callback can arrive while the host completes its preceding metadata lock
    async capture(conductorId, captureSignal) {
      const snapshot = await options.capture(conductorId, captureSignal);
      if (selection.kind === 'resume' && selected === undefined) {
        // wait only on a known busy read before any callback reply is reserved
        const state = await inspectAvailable();
        if (!state.ok || !sameHolder(state.head, holder) || state.head.phase !== 'boot-selection'
            || state.head.controller !== 'active' || !current() || captureSignal.aborted) throw new Error(unavailable);
      }
      return snapshot;
    },
    observeCursor: options.observeCursor, emit: options.emit,
    // every protected boot must pass the host's independent confirmation
    installSidecar: options.installSidecar, installContinuity: options.installContinuity, confirmEffects: true,
    ...(options.revalidateContinuity === undefined ? {} : { revalidateNative: continuity }),
    captureCompactSource: compaction?.captureCompactSource, prepareCompact: compaction?.prepareCompact,
    // release boot metadata or require exact observer readback and all journals before same-live promotion
    async activate(cut, threadId) {
      const state = await inspectAvailable();
      if (!state.ok || !sameHolder(state.head, holder) || state.head.controller !== 'observer' || state.head.lease?.epoch !== cut.epoch
          || cut.cut < state.head.lease.cut || !current()) return false;
      if (selection.kind !== 'attach') {
        if (state.head.phase !== 'boot-selection' || threadId !== undefined || cut.cut !== 0 || cut.questions.length !== 0) return false;
        activation = cut;
        return true;
      }
      // a pinned prior cold grant can remain, but no uncertain outgoing write may cross cutover
      if (state.head.phase !== 'effects-released' || threadId !== selection.threadId || state.head.selected?.threadId !== threadId
          || state.head.grants.some(entry => entry.refresh === null || entry.status !== 'spent') || readback === undefined
          || readback.owner.epoch !== cut.epoch || readback.owner.threadId !== threadId) return false;
      activation = cut;
      return await openEpoch(readback.owner, readback, cut, 'attach', state.head);
    },
    // real runtime metadata must match this exact physically admitted holder and selection
    async verifySelection(snapshot, owner, reader) {
      if (!current() || owner.holderId !== holder.holderId || owner.generation !== holder.generation
          || reader.kind !== selection.kind && (reader.kind !== 'metadata' || activeHead(owner) === undefined) || authority() === undefined) return false;
      const verified = await options.verifySelection(snapshot, owner, reader);
      // a bare boolean, missing receipt or stale result cannot select a writer
      if (typeof verified?.receiptSha256 !== 'string' || !digest.test(verified.receiptSha256) || !current()) return false;
      // an in-place name readback cannot establish a new controller or change its selected receipt
      if (reader.kind === 'metadata') return activeHead(owner) !== undefined;
      const proof = Object.freeze({ owner, receiptSha256: verified.receiptSha256 });
      readback = proof;
      if (selection.kind === 'attach') return true;
      const state = await inspectAvailable();
      const cut = activation;
      if (!state.ok || cut === undefined || !owns(owner, state.head, 'boot-selection') || !await openEpoch(owner, proof, cut, selection.kind, state.head)) return false;
      const prepared = await inspectAvailable();
      if (!prepared.ok || !owns(owner, prepared.head, 'boot-selection')) return false;
      pendingReadback = proof;
      // release effects only through the head's exact selected receipt while its lease is still active
      try { return head.releaseEffects(prepared.head.revision, owner.threadId).ok && current(); }
      finally { pendingReadback = undefined; }
    },
    // native turns, interrupts and name changes are protected writes too
    async withReleased(owner, enqueue, write, verified, operator) {
      // a known failed scope before any head mutation is distinct from an ambiguous grant attempt
      if (!verified()) { operator?.notGranted(owner, write); return false; }
      if (!grant(owner, write, 'native-request', readback?.receiptSha256 ?? '', operator === undefined ? undefined : {
        beforeGrant: () => operator.beforeGrant(owner, write),
        notGranted: () => operator.notGranted(owner, write),
      })) return false;
      return enqueue() === undefined;
    },
    // this one seam is the physical callback reply admission point for the role adapter
    withCallbackReply(owner, callback, write, enqueue) {
      if (callback.request.id !== write.id || !current()) return false;
      const method = callback.request.method;
      if (method === refreshMethod) {
        // only an exact cold resume callback may wait for the host's preceding acknowledgement
        const cold = selection.kind === 'resume' && isObject(callback.request.params) && callback.request.params.turnId === null;
        const state = head.inspect(cold ? 'cold-refresh' : undefined);
        if (!state.ok) return false;
        if (state.head.phase === 'boot-selection') {
          const prepared = owns(owner, state.head, 'boot-selection') && selection.kind === 'resume' ? compaction?.coldRefresh?.(owner, callback, write) : undefined;
          if (prepared === undefined || prepared.reply.requestId !== write.id || prepared.reply.lineSha256 !== write.lineSha256
              || !head.recordBootRefreshDispatchUnknown(state.head.revision, prepared).ok || !current()) return false;
          return enqueue() === undefined;
        }
        // live refresh comes only from the sealed role actor's actual synchronized context callback
        if (!grant(owner, write, 'context-refresh', String(callback.sequence))) return false;
        return enqueue() === undefined;
      }
      const release = callbackRelease;
      // never substitute ordinary result admission for the exact final gateway or browser stack
      if (release === undefined || release.id !== write.id || !sameOwner(release.owner, owner)) return false;
      if (method === toolMethod) {
        const expected = release.expectedCall;
        const params = callback.request.params;
        if (release.kind !== 'gateway' || expected === undefined || !isObject(params) || params.threadId !== owner.threadId
            || params.turnId !== expected.turnId || params.callId !== expected.callId || params.tool !== expected.tool || params.namespace !== 'rac') return false;
      } else if (method !== questionMethod || release.kind !== 'browser' || release.sequence !== callback.sequence || !isDeepStrictEqual(release.exact, write)) return false;
      callbackRelease = undefined;
      if (!grant(owner, write, release.kind, release.decision)) return false;
      return enqueue() === undefined;
    },
    // invoke only the trusted role gateway with a fresh process-local per-call lease
    async dispatch(call) {
      const epoch = selected;
      const native = call.nativeRequestId;
      if (epoch === undefined || typeof native !== 'number' || !Number.isSafeInteger(native) || native < 0 || call.namespace !== 'rac'
          || calls.has(native) || !call.canDispatch() || activeHead(call, 'tool-callback') === undefined) return false;
      const { turnId, turnSequence, callId, nativeRequestId } = call;
      const selectedCall = Object.freeze({ ...epoch.binding, turnId, turnSequence, callId, nativeRequestId, tool: call.name });
      const retained = Object.freeze({ native: call, binding: selectedCall });
      calls.set(native, retained);
      try {
        // continuity may await native metadata; recheck the original callback before claiming a domain lease
        if (options.revalidateContinuity !== undefined) {
          const verified = await continuity(call, 'tool-callback');
          if (verified === undefined || !verified() || selected !== epoch || calls.get(native) !== retained || !call.canDispatch()) return false;
        }
        const lease = epoch.tools.claim({ turnId, turnSequence, callId, nativeRequestId }, call.name);
        if (lease === undefined) return false;
        // only gateway.release invokes this callback; never synthesize an equivalent result elsewhere
        return await gateway.callCodexConductor(lease, call.name, call.arguments, value => {
          if (!current() || selected !== epoch || calls.get(native) !== retained) throw new Error(unavailable);
          const decision: CallbackRelease = Object.freeze({ kind: 'gateway', owner: call, id: native, expectedCall: selectedCall,
            decision: createHash('sha256').update(JSON.stringify(selectedCall)).digest('hex') });
          if (!withReply(decision, () => call.enqueue(nativeToolResult(value)))) throw new Error(unavailable);
          return undefined;
        });
      } finally {
        // the installed generation may lose source/head authority while its gateway was awaiting audit
        if (!closed && selected === epoch && calls.get(native) === retained && (!current() || activeHead(call, 'tool-callback') === undefined)) lifetime.abort();
        // expire only this exact per-call claim, never any newer recipient
        if (calls.get(native) === retained) calls.delete(native);
      }
    },
    // accept one exact browser decision durably before exposing its one-use synchronous writer
    async answer(question, fields, enqueue, capability, write, pending) {
      if (!pending()) return false;
      const verified = options.revalidateContinuity === undefined ? undefined : await continuity(question);
      // no read failure or retired question may consume a browser capability or publish a durable decision
      if (options.revalidateContinuity !== undefined && verified === undefined || !pending()) return false;
      return await answers.acceptAndDispatch(capability, question.observation, question.request, fields,
        () => pending() && continuityCurrent() && (verified === undefined ? activeHead(question) !== undefined && authority() !== undefined : verified()), () => {
          const accepted = answers.verifyDispatch(question.observation, question.request, fields);
          if (accepted === undefined || !withReply(Object.freeze({ kind: 'browser', owner: question, id: write.id,
              sequence: question.sequence, exact: write, decision: accepted.decisionDigest }), enqueue)) throw new Error(unavailable);
          return undefined;
        });
    },
    // a subsequent native resolution, not a browser response or turn end, settles the durable decision
    resolveAnswer(question, frame) {
      return answers.resolve(question.observation, question.request, frame, () => activeHead(question) !== undefined);
    },
    ...(compaction?.compact === undefined ? {} : { async compact(operation) {
      // the journal owns dispatch-unknown before invoking the exact native compaction reservation
      return await compaction.compact!(Object.freeze({ ...operation, writeExact(line: string) {
        if (line !== operation.line || !grant(operation, { method: 'thread/compact/start', id: operation.nativeRequestId,
            lineSha256: createHash('sha256').update(line).digest('hex') }, 'manual-compaction', readback?.receiptSha256 ?? '')) throw new Error(unavailable);
        return operation.writeExact(line);
      } }));
    } }),
    ...(compaction?.restoration === undefined ? {} : { restoration: compaction.restoration }),
    ...(compaction?.applied === undefined ? {} : { applied: compaction.applied }),
    ...(compaction?.observeLifecycle === undefined ? {} : { observeLifecycle: compaction.observeLifecycle }),
    ...(options.promptProvenance === undefined ? {} : { promptProvenance: options.promptProvenance }),
    });
    return { ...connection,
      // console tools have no bearer token; require the actual host-confirmed epoch and current peer
      async consoleAccess(access) {
        const proof = readback, epoch = selected;
        if (access !== undefined || proof === undefined || epoch === undefined || await connection.consoleAccess?.() !== true) return false;
        const found = await inspectAvailable();
        if (!found.ok || !owns(proof.owner, found.head, 'effects-released') || found.head.activeAnchor === null
            || !isDeepStrictEqual(found.head.activeAnchor.rac, found.head.rac)
            || !isDeepStrictEqual(found.head.activeAnchor.lease, found.head.lease)
            || !intents.matchesEpoch(epoch.token, epoch.binding) || authority()?.enabled !== true) return false;
        return await connection.consoleAccess?.() === true && current() && readback === proof && selected === epoch;
      },
      // close local leases before allowing any effect from a detached process
      close() { closeLocal(); connection.close(); } };
  } catch { closeLocal(); throw new Error(unavailable); }
}
