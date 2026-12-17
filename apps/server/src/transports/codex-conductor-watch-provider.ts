import { isDeepStrictEqual } from 'node:util';
import { codexConductorPolicySource, type CodexConductorPolicy } from '../adapters/codex-conductor-policy.js';
import { codexCommandWatchAttempt, codexCommandWatchOpened, codexCommandWatchRetirement, type CodexCommandWatchAttempt, type CodexCommandWatchOpened,
  type CodexCommandWatchProvider, type CodexCommandWatchReader, type CodexCommandWatchRetirement, type CodexCommandWatchStatus } from '../watches/codex-command.js';
import type { CodexConductorActorSchedule, CodexConductorActorScheduleLease } from './codex-conductor-actor-schedule.js';
import type { CodexConductorRoleSidecarPort } from './codex-conductor-agent.js';
import type { CodexConductorRetiredWatch } from './codex-conductor-host-watches.js';
import { publishCodexConductorHostSidecarRequest, readCodexConductorHostSidecarReceipt,
  type CodexConductorHostSidecarRequestBody, type CodexConductorHostSidecarStore } from './codex-conductor-host-sidecars.js';
import type { CodexConductorSidecarMutation, CodexConductorSidecarResult } from './codex-conductor-sidecar-control.js';

export type CodexConductorWatchOwner = Readonly<{
  store: CodexConductorHostSidecarStore;
  port: CodexConductorRoleSidecarPort;
  schedule: CodexConductorActorSchedule;
  policy: CodexConductorPolicy;
  cwd: string;
  current(): boolean;
  /** verify current cached credential continuity without launching a watch */
  revalidateContinuity(): Promise<boolean>;
  continuityCurrent(): boolean;
  grant(frame: CodexConductorSidecarMutation): boolean;
  /** current controller can attest only exact, physically retired Watch data from its sealed cold lineage */
  cold?: Readonly<{ anchor: string; read(attempt: CodexCommandWatchAttempt, command?: string): CodexConductorRetiredWatch | undefined }>;
}>;

type Request = CodexConductorHostSidecarRequestBody;
type Mutation = Extract<Request, { op: 'watch.stage' | 'watch.start' | 'watch.retire' }>;
type Page = Extract<CodexConductorSidecarResult, { kind: 'page' }>;
const unknown = Object.freeze({ kind: 'unknown' as const });
const pageLimit = 64;
const offerLimit = 192;
const pollMs = 200;

// only the named still-current compiled owner may issue requests for its own place
function current(owner: CodexConductorWatchOwner): boolean {
  try { return owner.current() === true && codexConductorPolicySource(owner.policy)?.scope.cwd === owner.cwd; }
  catch { return false; }
}

// send only the digest of this immutable request with its exact reserved frame
async function mutate(owner: CodexConductorWatchOwner, lease: CodexConductorActorScheduleLease, offered: Set<string>,
  body: Mutation, hash: string, authorized?: () => boolean): Promise<boolean> {
  const operation = `${body.op}:${body.binding.watchBirth}`;
  const needsContinuity = body.op !== 'watch.retire';
  // only the exact active watch may release a queued product operation
  const permitted = (): boolean => authorized === undefined || authorized() === true;
  // the same local port never offers a possibly dispatched mutation twice
  if (!lease.current() || !permitted() || offered.size >= offerLimit || offered.has(operation)) return false;
  // refresh only after obtaining the shared slot and before allocating a mutation grant
  if (needsContinuity && !await owner.revalidateContinuity()) return false;
  if (!lease.current() || !current(owner) || !permitted() || needsContinuity && !owner.continuityCurrent()) return false;
  const reservation = owner.port.reserve(body.op, body.binding.watchBirth, hash);
  // reserve does not itself permit a write
  if (reservation === undefined) return false;
  try {
    const { frame } = reservation;
    // a lost grant or receipt never falls through to another write or another route
    if (frame.op !== body.op || frame.operationId !== body.binding.watchBirth || frame.requestSha256 !== hash
        || !lease.current() || !current(owner) || !permitted()
        || needsContinuity && !owner.continuityCurrent() || owner.grant(frame) !== true) return false;
    offered.add(operation);
    const result = await owner.port.send(reservation);
    // only exact authenticated non-enqueue can leave the same paused start eligible for a fresh sequence
    if (result.kind === 'refused' && body.op === 'watch.start' && lease.current()) {
      const found = artifact(owner, result);
      if (found?.kind === 'refused' && found.op === body.op && found.epoch === reservation.epoch
          && found.sequence === frame.sequence && found.requestSha256 === frame.requestSha256
          && isDeepStrictEqual(found.binding, body.binding) && isDeepStrictEqual(found.origin, body.origin)) offered.delete(operation);
    }
    // stage refusal is terminal for this birth; a later birth needs its authenticated retirement
    return result.kind === 'accepted' && current(owner);
  } finally {
    // cancel only local reservation state, never the durable unknown grant
    try { owner.port.cancel(reservation); } catch { /* the exact connection may already be closed */ }
  }
}

// only bounded authenticated selectors reach the host
function publish(owner: CodexConductorWatchOwner, request: Request): string | undefined {
  return current(owner) ? publishCodexConductorHostSidecarRequest({ ...owner.store, request }) : undefined;
}

// status polling always reuses the same canonical request body
async function inspect(owner: CodexConductorWatchOwner, lease: CodexConductorActorScheduleLease,
  attempt: CodexCommandWatchAttempt): Promise<CodexConductorSidecarResult> {
  const hash = publish(owner, { op: 'watch.status', nonce: attempt.binding.watchBirth, ...attempt });
  return hash === undefined || !lease.current() ? unknown : await owner.port.read('watch.status', attempt.binding.watchBirth, hash);
}

// require physical host evidence before accepting either a staged origin or a retirement
function artifact(owner: CodexConductorWatchOwner, result: CodexConductorSidecarResult) {
  return 'receiptSha256' in result && result.receiptSha256 !== undefined && current(owner)
    ? readCodexConductorHostSidecarReceipt({ ...owner.store, receiptSha256: result.receiptSha256 }) : undefined;
}

// read only the reported exact wire origin, not the request's unverified origin label
function resultOrigin(result: CodexConductorSidecarResult, attempt: CodexCommandWatchAttempt): CodexCommandWatchOpened | undefined {
  return 'origin' in result ? codexCommandWatchOpened({ binding: attempt.binding, origin: result.origin }, attempt) : undefined;
}

// no retired label alone permits reallocation
function retired(owner: CodexConductorWatchOwner, attempt: CodexCommandWatchAttempt, result: CodexConductorSidecarResult) {
  if (result.kind !== 'retired') return undefined;
  const found = artifact(owner, result);
  // an originless terminal result is positive only with the exact earlier no-stage artifact
  if (found?.kind === 'refused') {
    if (attempt.origin !== undefined || result.origin !== undefined || found.op !== 'watch.stage' || found.origin !== undefined
        || !isDeepStrictEqual(found.binding, attempt.binding) || found.epoch > owner.port.position().epoch
        || result.receiptSha256 === undefined || !current(owner)) return undefined;
    return codexCommandWatchRetirement({ kind: 'retired', binding: found.binding, receiptId: result.receiptSha256 }, attempt);
  }
  // validate the original exact native retire request rather than treating any authenticated receipt as equivalent
  const opened = resultOrigin(result, attempt);
  if (opened === undefined) return undefined;
  const hash = publish(owner, { op: 'watch.retire', nonce: opened.binding.watchBirth, ...opened });
  return found?.kind === 'retired' && found.requestSha256 === hash && current(owner)
    ? codexCommandWatchRetirement(found.retirement, opened) : undefined;
}

// start only the independently attested paused holder on its already committed origin
async function startStaged(owner: CodexConductorWatchOwner, lease: CodexConductorActorScheduleLease, offered: Set<string>,
  opened: CodexCommandWatchOpened, observed: CodexConductorSidecarResult, authorized?: () => boolean): Promise<boolean> {
  const proof = observed.kind === 'staged' ? artifact(owner, observed) : undefined;
  if (proof?.kind !== 'staged' || resultOrigin(observed, opened) === undefined || !isDeepStrictEqual(proof.opened, opened)) return false;
  const body = { op: 'watch.start' as const, nonce: opened.binding.watchBirth, ...opened };
  const hash = publish(owner, body);
  return hash !== undefined && await mutate(owner, lease, offered, body, hash, authorized);
}

/** compose an owned watch lane without exposing the native writer or controller channel */
export function createCodexConductorWatchProvider(getOwner: (agentId: string) => CodexConductorWatchOwner | undefined): CodexCommandWatchProvider {
  const offers = new WeakMap<CodexConductorRoleSidecarPort, Set<string>>();

  // resolve actual main ownership rather than accepting borrowed command policy or place labels
  const ownerOf = (attempt: CodexCommandWatchAttempt): CodexConductorWatchOwner | undefined => {
    const { binding } = attempt;
    const owner = getOwner(binding.ownerAgentId);
    if (owner === undefined || !current(owner)) return undefined;
    const { scope } = owner.store;
    return binding.ownerAgentId === scope.ownerAgentId && binding.ownerBirth === scope.generation && binding.placeId === scope.placeId
      && binding.cwd === owner.cwd && binding.policyGeneration === scope.policySha256 ? owner : undefined;
  };

  // resolve old data only via the current owner's independently verified cold lineage
  const oldOwner = (attempt: CodexCommandWatchAttempt): CodexConductorWatchOwner | undefined => {
    const { binding } = attempt;
    const owner = getOwner(binding.ownerAgentId);
    return owner?.cold !== undefined && current(owner) && binding.ownerAgentId === owner.store.scope.ownerAgentId
      && binding.ownerBirth !== owner.store.scope.generation && binding.placeId === owner.store.scope.placeId && binding.cwd === owner.cwd
      ? owner : undefined;
  };

  // an exact old cleanup receipt alone does not make an uncertain dispatch or a natural exit restartable
  const allowsImport = (owner: CodexConductorWatchOwner, predecessor: CodexCommandWatchRetirement, command: string): boolean => {
    const found = owner.cold?.read({ binding: predecessor.binding, origin: predecessor.origin }, command);
    return found?.status.kind === 'retired' && isDeepStrictEqual(found.retirement, predecessor);
  };

  // share the exact port queue with compaction while keeping only our local once-offer latch
  const serial = async <T>(owner: CodexConductorWatchOwner, unavailable: T,
    use: (offered: Set<string>, lease: CodexConductorActorScheduleLease) => Promise<T>): Promise<T> => {
    try {
      return (await owner.schedule.run(async lease => {
        // a replaced owner cannot spend effects queued for a previous port
        if (!current(owner) || getOwner(owner.store.scope.ownerAgentId) !== owner) return unavailable;
        let offered = offers.get(owner.port);
        // a replacement port never inherits uncertain local submissions
        if (offered === undefined) { offered = new Set(); offers.set(owner.port, offered); }
        return await use(offered, lease);
      })) ?? unavailable;
    } catch { return unavailable; }
  };

  const provider: CodexCommandWatchProvider = {
    // include only the actual place's canonical host path
    async prepare(request) {
      const owner = getOwner(request.ownerAgentId);
      // cross-place support requires separately verified host policy and is not inferred here
      if (owner === undefined || !current(owner)) return undefined;
      const { scope } = owner.store;
      if (request.ownerAgentId !== scope.ownerAgentId || request.place.id !== scope.placeId
          || (request.place.hostPath ?? request.place.home) !== owner.cwd
          || request.predecessor !== undefined && ownerOf(request.predecessor) !== owner
            && (oldOwner(request.predecessor) !== owner || !allowsImport(owner, request.predecessor, request.command))) return undefined;
      return { ownerAgentId: scope.ownerAgentId, ownerBirth: scope.generation, placeId: scope.placeId,
        cwd: owner.cwd, policyGeneration: scope.policySha256, policy: owner.policy };
    },

    // the production lane never uses the old one-phase launch
    async open() { return undefined; },

    // return only the authenticated paused origin tied to this exact stage request
    async stage(launch, authorized) {
      const { binding } = launch;
      const owner = ownerOf({ binding });
      if (owner === undefined || launch.policy !== owner.policy) return undefined;
      return serial<CodexCommandWatchOpened | undefined>(owner, undefined, async (offered, lease) => {
        const { predecessor } = launch;
        let coldAnchor: string | undefined;
        // an old host or a caller's copy of a different old retirement cannot authorize replacement
        if (predecessor !== undefined) {
          const attempt = codexCommandWatchAttempt({ binding: predecessor.binding, origin: predecessor.origin });
          if (attempt === undefined || predecessor.binding.watchId !== binding.watchId || predecessor.binding.watchBirth === binding.watchBirth) return undefined;
          // same physical continuation requires its live sidecar artifact; cold continuation requires exact retired custody
          if (ownerOf(attempt) === owner) {
            if (!isDeepStrictEqual(retired(owner, attempt, await inspect(owner, lease, attempt)), predecessor)) return undefined;
          } else {
            if (oldOwner(attempt) !== owner || !allowsImport(owner, predecessor, launch.command)) return undefined;
            coldAnchor = owner.cold!.anchor;
          }
        }
        const body = { op: 'watch.stage' as const, nonce: binding.watchBirth, binding, command: launch.command,
          ...(predecessor === undefined ? {} : { predecessor }), ...(coldAnchor === undefined ? {} : { coldAnchor }) };
        const hash = publish(owner, body);
        if (hash === undefined) return undefined;
        // an observed stage is never submitted a second time even after its prior grant settled
        let result = await inspect(owner, lease, { binding });
        if (result.kind === 'unknown') {
          if (!await mutate(owner, lease, offered, body, hash, authorized)) return undefined;
          result = await inspect(owner, lease, { binding });
        }
        const proof = result.kind === 'staged' ? artifact(owner, result) : undefined;
        const opened = resultOrigin(result, { binding });
        return proof?.kind === 'staged' && proof.requestSha256 === hash && opened !== undefined
          && isDeepStrictEqual(proof.opened, opened) && current(owner) ? opened : undefined;
      });
    },

    // only a retained paused origin can acquire the separate start grant after the root commit
    async start(opened, authorized) {
      const owner = ownerOf(opened);
      if (owner === undefined) return false;
      return serial(owner, false, async (offered, lease) =>
        await startStaged(owner, lease, offered, opened, await inspect(owner, lease, opened), authorized));
    },

    // distinguish observed command activity from paused staging and uncertain starts
    async status(attempt, resume) {
      const owner = ownerOf(attempt);
      // a retired physical stream is data only and can never resume a paused start
      if (owner === undefined) return oldOwner(attempt)?.cold?.read(attempt)?.status ?? unknown;
      return serial<CodexCommandWatchStatus>(owner, unknown, async (offered, lease) => {
        let result = await inspect(owner, lease, attempt);
        // an ordinary status read stays effect-free, even for an exact paused origin
        if (resume !== undefined && resume() === true && attempt.origin !== undefined && result.kind === 'staged') {
          const opened = codexCommandWatchOpened(attempt, attempt);
          // only arming's still-current committed origin may start, never a lost acknowledgement or absent origin
          if (opened === undefined || !await startStaged(owner, lease, offered, opened, result, resume)) return unknown;
          result = await inspect(owner, lease, opened);
        }
        if (!current(owner)) return unknown;
        if (result.kind === 'retired') return retired(owner, attempt, result) ?? unknown;
        const opened = resultOrigin(result, attempt);
        if (opened === undefined) return unknown;
        if (result.kind === 'exited' && 'exitStatus' in result && typeof result.exitStatus === 'number') {
          return { kind: 'exited', opened, status: result.exitStatus };
        }
        return result.kind === 'enqueued' || result.kind === 'running' ? { kind: 'active', opened } : unknown;
      });
    },

    // capture a read-only exact-origin pager whose close operation never affects the native command
    async connect(opened, from) {
      const owner = ownerOf(opened);
      if (!Number.isSafeInteger(from) || from < 0) return undefined;
      // preserve old cursor positions without connecting to a dead controller or opening a new Watch
      if (owner === undefined) {
        const successor = oldOwner(opened);
        if (successor === undefined) return undefined;
        const found = successor.cold?.read(opened);
        if (found?.status.kind !== 'retired' && found?.status.kind !== 'exited') return undefined;
        // this bounded final snapshot has no mutable source or authority to read another old stream
        const read = async (index: number): Promise<Page | undefined> => {
          const page = oldOwner(opened) === successor ? found.page(index, pageLimit) : undefined;
          return page === undefined ? undefined : { kind: 'page', ...page, lines: [...page.lines] };
        };
        const initial = await read(from);
        return initial === undefined ? undefined : openReader(successor, opened, initial, read);
      }
      const hash = publish(owner, { op: 'watch.read', nonce: opened.binding.watchBirth, ...opened });
      if (hash === undefined) return undefined;
      // require the same origin even if the current cursor fell behind retention
      const read = (index: number, live?: () => boolean): Promise<Page | undefined> => serial<Page | undefined>(owner, undefined, async (_offered, lease) => {
        // a locally closed pager cannot start its previously queued read
        if (!lease.current() || live !== undefined && !live()) return undefined;
        const page = await owner.port.read('watch.read', opened.binding.watchBirth, hash, { from: index, limit: pageLimit });
        return page.kind === 'page' && page.from === index && isDeepStrictEqual(page.origin, opened.origin) && current(owner) ? page : undefined;
      });
      const first = await read(from);
      return first === undefined ? undefined : openReader(owner, opened, first, read);
    },

    // requests and transport acknowledgements cannot substitute for host retirement evidence
    async retire(attempt) {
      const owner = ownerOf(attempt);
      // cleanup of an ended old Watch observes exact retirement without submitting any effect
      if (owner === undefined) return oldOwner(attempt)?.cold?.read(attempt)?.retirement;
      return serial(owner, undefined, async (offered, lease) => {
        const before = await inspect(owner, lease, attempt);
        if (before.kind === 'retired') return retired(owner, attempt, before);
        // do not grant retirement against a foreign or unproved stdout origin
        const opened = resultOrigin(before, attempt);
        if (opened === undefined) return undefined;
        // a lost stage receipt may be recovered for stop only while the actual host still proves pause
        if (attempt.origin === undefined) {
          const staged = before.kind === 'staged' ? artifact(owner, before) : undefined;
          if (staged?.kind !== 'staged' || !isDeepStrictEqual(staged.opened, opened)) return undefined;
        }
        const body = { op: 'watch.retire' as const, nonce: attempt.binding.watchBirth, ...opened };
        const hash = publish(owner, body);
        if (hash === undefined || !await mutate(owner, lease, offered, body, hash)) return undefined;
        return retired(owner, opened, await inspect(owner, lease, opened));
      });
    },
  };
  return Object.freeze(provider);
}

// deliver the retained first page and then follow the same origin at a bounded polling rate
function openReader(owner: CodexConductorWatchOwner, opened: CodexCommandWatchOpened, initial: Page,
  read: (index: number, live?: () => boolean) => Promise<Page | undefined>): CodexCommandWatchReader {
  const start = initial.gap ? initial.first : initial.from;
  let cursor = start;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let handleLine: ((line: string) => void) | undefined;
  let handleClose: (() => void) | undefined;
  // local termination releases only the polling timer and read subscriptions
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    handleLine = undefined;
    handleClose?.();
    handleClose = undefined;
  };
  // the fixed socket parser already validates contiguous indexes and the decoded page bound
  const consume = (page: Page | undefined, first: boolean): void => {
    if (closed) return;
    // later retention gaps force watch service to reopen from its own durable cursor
    if (page === undefined || !current(owner) || page.gap && !first) { close(); return; }
    for (const line of page.lines) {
      // callbacks may synchronously close this reader before the next line
      if (closed || line.index !== cursor) { close(); return; }
      cursor += 1;
      handleLine?.(line.line);
    }
    if (closed || page.next !== cursor || page.terminal && cursor === page.end) { close(); return; }
    schedule(pollMs);
  };
  // no elapsed lifetime is interpreted as command completion
  const schedule = (wait: number): void => {
    timer = setTimeout(() => {
      if (closed) return;
      if (!current(owner)) { close(); return; }
      void read(cursor, () => !closed).then(page => consume(page, false)).catch(close);
    }, wait);
    timer.unref();
  };
  // defer the initial page until the service installs its callbacks
  timer = setTimeout(() => { try { consume(initial, true); } catch { close(); } }, 0);
  timer.unref();
  return { origin: opened.origin, from: start, channel: {
    // collect only the consumer of this read-only origin
    onLine(handler) { handleLine = handler; },
    // notify even if the subscription follows local closure
    onClose(handler) {
      if (closed) handler();
      else handleClose = handler;
    },
    close,
  } };
}
