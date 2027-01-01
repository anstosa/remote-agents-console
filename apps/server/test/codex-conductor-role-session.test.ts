import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, openSync, readFileSync, readlinkSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindCodexConductorBrowserAnswer, createCodexConductorBrowserAuthority, type CodexConductorBrowserAnswer } from '../src/auth/codex-conductor-answer.js';
import { ControlService } from '../src/auth/control.js';
import type { IntegrationPrincipal } from '../src/integrations/auth/index.js';
import { IntegrationControlService } from '../src/integrations/control/index.js';
import { CodexConductorIntentIndex } from '../src/integrations/mcp/codex-conductor-intents.js';
import { IntegrationGateway, type IntegrationGatewayOptions } from '../src/integrations/mcp/gateway.js';
import type { McpToolCells } from '../src/integrations/mcp/permissions.js';
import { IntegrationPolicyService } from '../src/integrations/policy/service.js';
import { CodexConductorAcceptedAnswers, codexConductorQuestionPresentation } from '../src/transports/codex-conductor-accepted-answers.js';
import { openCodexConductorAdmissionHost, openCodexConductorAdmissionRac, type CodexConductorAdmissionScope } from '../src/transports/codex-conductor-admission-head.js';
import { attestCodexConductorControlPeer, listenCodexConductorControl, type CodexConductorControlSocket } from '../src/transports/codex-conductor-control-socket.js';
import { CodexConductorHolderControl } from '../src/transports/codex-conductor-holder-control.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';
import { captureCodexConductorPeer, snapshotCodexConductorSocket } from '../src/transports/codex-conductor-peer.js';
import { codexConductorQuestionReplyFields } from '../src/transports/codex-conductor-operator-permits.js';
import { createCodexConductorBrowserPromptIssuer, openCodexConductorPromptProvenance,
  type CodexConductorPromptProvenance } from '../src/transports/codex-conductor-prompt-provenance.js';
import type { CodexConductorRoleContinuityPort } from '../src/transports/codex-conductor-agent.js';
import { codexConductorApplicationAuthorityGeneration } from '../src/transports/codex-conductor-application-runtime.js';
import { connectCodexConductorRoleSession, type CodexConductorRoleSessionOptions, type CodexConductorSessionAuthority,
  type CodexConductorSessionEpochObservation } from '../src/transports/codex-conductor-role-session.js';
import type { ActiveCodexConductorHolderRecord } from '../src/transports/codex-conductor-holder.js';
import { codexConductorHolderRefSchema, type CodexConductorHolderRef } from '../src/transports/codex-conductor-provider-contract.js';
import { StructuredAgents } from '../src/transports/structured-agents.js';
import { promptScope, QueuedPromptService } from '../src/prompts/queue.js';
import { isObject, type StructuredEvent } from '../src/transports/structured.js';
import { testAuthService, testPassword } from './helpers/auth.js';

const cleanup: Array<() => Promise<void> | void> = [];
const key = Buffer.alloc(32, 18), answerKey = Buffer.alloc(32, 47);
const threadId = 'session-thread', turnId = 'session-turn';
const model = { model: 'fixture-model', effort: 'medium' };
const place = { id: 'project:/fixture', projectId: 'project' };
const params = { cwd: '/fixture', contextRefreshSource: 'rac.console', permissions: 'rac-conductor', approvalPolicy: 'never' };
const selectedThread = { id: threadId, model: model.model, reasoningEffort: model.effort };
const resultId = 'synthetic-private-prompt';
const action = Object.freeze({ agent_id: 'worker', prompt: 'synthetic work only', request_id: 'role_session_synthetic_request' });
const browserOrigin = new URL('https://agents.example.com');
const parallelReadTools = ['list_instances', 'get_github_overview', 'list_worktrees', 'list_agents'] as const;

// retire only fixture-owned socket, child and generated directories
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

// hash exact fixture protocol bytes without storing provider contents in assertions
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

// obtain actual private directory dev/inode identity from the fixture filesystem
async function provision(root: string, name: string) {
  const path = join(root, name);
  await mkdir(path, { mode: 0o700 });
  const found = await lstat(path, { bigint: true });
  return { path, device: String(found.dev), inode: String(found.ino), uid: Number(found.uid) };
}

// acquire the same actual directory lock as the head transaction, not a mocked refusal
function holdHeadLock(path: string): () => void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const result = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 500,
    });
    if (result.status !== 0 || result.error !== undefined) throw new Error('Fixture head lock unavailable');
    return () => { closeSync(fd); };
  } catch (error) { closeSync(fd); throw error; }
}

// model a short host transaction with a real independent kernel lock owner
async function holdForeignHeadLock(path: string): Promise<void> {
  const process = spawn('/usr/bin/flock', ['--exclusive', '--timeout', '1', path, '/bin/sh', '-c', 'echo locked; sleep 0.3'],
    { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] });
  const ended = once(process, 'exit');
  cleanup.push(async () => { expect((await ended)[0]).toBe(0); });
  const [ready] = await once(process.stdout!, 'data');
  expect(String(ready)).toBe('locked\n');
}

// actual reciprocal unix peers, head and journals around a small synthetic upstream stdio responder
async function fixture(drift?: 'matrix' | 'source' | 'head' | 'outcome-matrix', onAudit?: (phase: string, tool: string) => void | Promise<void>,
  identity?: Readonly<{ ownerAgentId: string; generation: string }>) {
  const root = await mkdtemp('/tmp/rac-role-session-');
  cleanup.push(async () => { await rm(root, { recursive: true, force: true }); });
  const headDirectory = await provision(root, 'head');
  const allocationId = 'a'.repeat(32);
  const allocation = await provision(root, allocationId);
  const socketDirectory = await provision(allocation.path, 'socket');
  const intentDirectory = await provision(root, 'intent');
  const answerDirectory = await provision(root, 'answer');
  const promptDirectory = await provision(root, 'prompt');
  const self = snapshotCodexConductorHostSelf('/proc');
  const rac = { pid: self.hostPid, startTime: self.startTime, bootId: self.bootId };
  const child = spawn('/usr/bin/sleep', ['60'], { stdio: 'ignore' });
  await once(child, 'spawn');
  cleanup.push(async () => {
    // stop only the process object allocated in this fixture
    if (child.exitCode === null && child.signalCode === null) {
      const ended = once(child, 'exit');
      child.kill('SIGKILL');
      await ended;
    }
  });
  const proc = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
  const birth = { pid: child.pid!, startTime: proc.slice(proc.lastIndexOf(')') + 2).split(' ')[19]!, bootId: rac.bootId };
  const scope: CodexConductorAdmissionScope = { instanceId: 'fixture', ownerAgentId: 'owner', placeId: place.id, projectId: place.projectId,
    holderId: 'session-holder', generation: 'session-generation', descriptorSha256: '1'.repeat(64), evidenceSha256: '2'.repeat(64),
    policySha256: '3'.repeat(64), accountDigest: '4'.repeat(64), catalogSha256: '5'.repeat(64), selectionSha256: '6'.repeat(64),
    selection: { method: 'thread/start' }, ...identity };
  const admission = { directory: headDirectory, scope, rac, hostProc: '/proc', key };
  const scopeOfAnswers = { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId, projectId: scope.projectId, holderId: scope.holderId,
    generation: scope.generation, native: birth };
  const auth = await testAuthService();
  const browser = (await auth.login(testPassword, auth.bootstrap()))!;
  const controlService = new ControlService();
  await controlService.claimInitial(browser.id);
  const issuer = createCodexConductorBrowserAuthority(auth, controlService, browserOrigin);
  const answers = new CodexConductorAcceptedAnswers(answerDirectory, answerKey, scopeOfAnswers, issuer.authority);
  const hostAnswers = new CodexConductorAcceptedAnswers(answerDirectory, answerKey, scopeOfAnswers);
  cleanup.push(() => { answers.close(); hostAnswers.close(); });
  let source = true;
  let promotionLoss: 'before' | 'after' | undefined;
  let rejectFirstConfirmation = false;
  let rejectReadback = false;
  const controller = new CodexConductorHolderControl({ holderId: scope.holderId, generation: scope.generation, key,
    selection: { method: 'thread/start', params }, toolCatalog: ['queue_prompt', ...parallelReadTools].map(name => ({ name, namespace: 'rac' })) });
  const acknowledgements = vi.spyOn(controller, 'acknowledge');
  const racHead = openCodexConductorAdmissionRac({ ...admission, current: () => source, selection: () => undefined, dispatch: () => undefined });
  expect(racHead.initialize().ok).toBe(true);
  // only probe the private durable head via the read-only test view
  function head() {
    const view = racHead.inspect();
    if (!view.ok) throw new Error('Fixture head unavailable');
    return view.head;
  }
  const host = openCodexConductorAdmissionHost(admission, controller.nativeSettlementSource(), {
    current: (selected, actual, caller) => source && selected.descriptorSha256 === scope.descriptorSha256
      && actual.active.birth.pid === birth.pid && caller.pid === rac.pid,
    // the real adapter separately validates the authenticated observer cut and outstanding journal grants
    reconciled: (snapshot, proposed) => (snapshot.controller === 'observer'
      || snapshot.controller === 'active' && snapshot.activeAnchor === null && snapshot.selected?.threadId === threadId)
      && snapshot.lease?.epoch === proposed.epoch,
  });
  cleanup.push(() => { host.close(); racHead.close(); controller.close(); });
  let holder: ActiveCodexConductorHolderRecord;
  let socket: CodexConductorControlSocket;
  let activeTurn = false;
  let selectedTurn = turnId;
  const turns = new Map<string, 'completed' | 'inProgress'>();
  let name: string | undefined;
  let cutIndex = 0;
  const checkpoints: number[] = [];
  let retainedCut: number | undefined;
  const writes: Record<string, unknown>[] = [];
  const spentWrites: Array<{ id: string | number; status: string }> = [];
  const events: StructuredEvent[] = [];
  let stalledStartup: 'initialize' | 'thread/start' | undefined;

  // drive authoritative native frames only through the real holder parser and stdio observation route
  const native = (message: unknown): void => { expect(socket.observeNative(JSON.stringify(message))).toBe(true); };

  // emulate only the fixed role RPCs consumed by this production coordinator
  function respond(frame: Record<string, unknown>): void {
    // the exact startup request may remain pending on an otherwise connected holder
    if (stalledStartup !== undefined && frame.method === stalledStartup) return;
    const id = frame.id;
    switch (frame.method) {
      case 'initialize': native({ id, result: { codexHome: '/role/home' } }); break;
      case 'thread/start': native({ id, result: { thread: selectedThread } }); break;
      case 'thread/read': native({ id, result: { thread: { ...selectedThread, name } } }); break;
      // the synthetic native source follows the actual history direction requested by the role
      case 'thread/turns/list': native({ id, result: { data: [...turns].reverse().map(([id, status]) => ({ id, status, items: [] })), nextCursor: null } }); break;
      case 'config/read': native({ id, result: { profile: 'fixture-strict', actual: true } }); break;
      case 'thread/contextRefresh/readback': native({ id, result: { status: 'available', snapshot: { fixture: true } } }); break;
      case 'thread/name/set': name = (frame.params as { name: string }).name; native({ id, result: {} }); break;
      case 'turn/start': {
        // each fixture turn has a distinct upstream incarnation, including replay attempts
        selectedTurn = turns.size === 0 ? turnId : `${turnId}-${turns.size}`;
        turns.set(selectedTurn, 'inProgress');
        activeTurn = true;
        native({ id, result: { turn: { id: selectedTurn, status: 'inProgress' } } });
        native({ method: 'turn/started', params: { threadId, turn: { id: selectedTurn, status: 'inProgress' } } });
        break;
      }
      default: break;
    }
  }
  socket = await listenCodexConductorControl({ directory: socketDirectory.path, control: controller,
    // the holder proves its accepted endpoint belongs to the real fixture rac process
    attestPeer(socket, signal) { return attestCodexConductorControlPeer(socket, rac, signal); },
    controllerAdmission: {
      observe: (peer, proof) => host.observeController(holder, peer, proof),
      activate(peer, proof) {
        const drop = promotionLoss;
        promotionLoss = undefined;
        // refuse the next observer or hide its reply after the actual durable host commit
        return drop !== 'before' && host.activateController(holder, peer, proof) && drop !== 'after';
      },
      confirmEffects(peer, proof) {
        // refuse once after the boot selection proposal but before the host commits the active lease
        if (rejectFirstConfirmation) { rejectFirstConfirmation = false; return false; }
        return host.confirmEffects(holder, peer, proof);
      },
      detach: (peer, proof) => host.detachController(holder, peer, proof),
    },
    admitObservation: lease => lease !== undefined && host.controllerCurrent(holder, lease),
    admitActivation: () => false,
    settleNative: proof => host.settleNative(holder, proof),
    // the real host-side journal accepts only the exact independently observed native question
    confirmQuestion(request, result, lease, projection) {
      const explicit = codexConductorQuestionReplyFields(result);
      const observed = { ...scopeOfAnswers, epoch: lease.epoch, cut: projection.cut, frame: projection.frame };
      const questionId = codexConductorQuestionPresentation(observed, request);
      return explicit !== undefined && questionId !== undefined && hostAnswers.consumeDispatch({ ...observed, questionId }, request, explicit, () => source);
    },
    revoke: () => undefined,
    writeNative(line, lease, peerCurrent, observerRead) {
      const frame = JSON.parse(line) as Record<string, unknown>;
      const live = head();
      const written = host.withNativeWrite({ holder, lease, lineSha256: sha(line),
        ...(typeof frame.method === 'string' ? { method: frame.method } : {}),
        ...(typeof frame.id === 'string' || typeof frame.id === 'number' ? { id: frame.id } : {}) }, live.lease?.cut, () => {
        expect(peerCurrent()).toBe(true);
        // materialize the durable proof at the actual native writer, not by recursively taking its lock
        if (frame.method === 'turn/start' || frame.method === 'thread/name/set' || Object.hasOwn(frame, 'result')) {
          const stored = (JSON.parse(readFileSync(join(headDirectory.path, 'admission-head.json'), 'utf8')) as {
            state: { grants: Array<{ id: string | number; status: string }> } }).state.grants.find(candidate => candidate.id === frame.id);
          expect(stored).toMatchObject({ id: frame.id, status: 'spent' });
          spentWrites.push(stored!);
        }
        writes.push(frame);
        queueMicrotask(() => respond(frame));
        return undefined;
      }, observerRead);
      if (!written) throw new Error('Fixture native write unavailable');
      return undefined;
    },
  });
  cleanup.push(async () => { await socket.close(); });
  const endpoint = await lstat(socket.path, { bigint: true });
  holder = { phase: 'active', holderId: scope.holderId, generation: scope.generation, owner: rac, selectionSha256: scope.selectionSha256,
    catalogSha256: scope.catalogSha256, socket: { dev: String(endpoint.dev), ino: String(endpoint.ino) },
    active: { birth, mountsSha256: '9'.repeat(64) } } as ActiveCodexConductorHolderRecord;

  // use the operator-enabled read cell from the observed parallel batch
  const cells: McpToolCells = { get_github_overview: { conductor: true } };
  const run = vi.fn(async () => ({ ok: true as const, version: 'v1' as const, value: { accepted: true, prompt_id: resultId } }));
  const reads = {
    // project harmless synthetic values through the real read tool contracts
    listInstances: vi.fn(async () => ({ ok: true as const, version: 'v1' as const, value: [{ id: 'fixture', name: 'Fixture', url: 'https://fixture.invalid', local: true }] })),
    listWorktrees: vi.fn(async () => ({ ok: true as const, version: 'v1' as const, value: [{ id: place.id, label: 'Fixture', available: true, pinned: false,
      active: true, order: 0, agentIds: [action.agent_id] }] })),
    listAgents: vi.fn(async () => ({ ok: true as const, version: 'v1' as const, value: [{ id: action.agent_id, title: 'Fixture', label: 'Fixture',
      attention: 'working', unread: false }] })),
    githubOverview: vi.fn(async () => { throw new Error('invalid fixture call reached github handler'); }),
  };
  const orchestration = { ...reads, queuePrompt: run, hasAgent: async (id: string) => id === action.agent_id,
    scoped(allows: NonNullable<IntegrationPrincipal['places']>, owner?: string) {
      expect(owner).toBe(scope.ownerAgentId);
      expect(allows(place)).toBe(true);
      expect(allows({ id: 'foreign', projectId: 'foreign' })).toBe(false);
      return orchestration;
    },
  };
  const intents = new CodexConductorIntentIndex({ directory: intentDirectory, freshDirectory: () => true,
    verifyEpoch(binding, predecessor, observation) {
      const found = observation as CodexConductorSessionEpochObservation;
      const actual = head();
      // verify the exact fixture runtime observation against the actual retained physical head
      return source && actual.revision === found.head.revision && found.holder === holder && found.selectionReceiptSha256 === sha(`fixture:${found.kind}`)
        && binding.threadId === threadId && binding.controllerEpoch === found.cut.epoch
        && (predecessor === null ? actual.phase === 'boot-selection' && found.kind === 'start' : actual.controller === 'observer' && found.kind === 'attach');
    }, verifyResolution: () => undefined });
  expect(await intents.initialize()).toBe(true);
  let drifted = false;
  const gateway = new IntegrationGateway({ config: { enabled: true, multiInstance: { enabled: false }, realtime: { enabled: false, name: 'Fixture', context: '' } },
    tools: cells, instanceId: 'https://fixture.invalid', orchestration: orchestration as unknown as IntegrationGatewayOptions['orchestration'],
    policy: new IntegrationPolicyService(join(root, 'policy.json')), control: new IntegrationControlService(() => 'fixture-browser'),
    codexConductorIntents: intents,
    audit: { async record(event) {
      await onAudit?.(event.phase, event.tool);
      if (event.phase !== (drift === 'outcome-matrix' ? 'outcome' : 'intent') || drifted || drift === undefined) return;
      drifted = true;
      // change only the selected real authority boundary after intent audit begins
      if (drift === 'matrix' || drift === 'outcome-matrix') cells.queue_prompt = { conductor: false };
      else if (drift === 'source') source = false;
      else {
        const old = head();
        expect(racHead.revoke(old.revision, old.lease!).ok).toBe(true);
      }
    } },
  });
  const fallback = vi.spyOn(gateway, 'call');
  let authorityGeneration = 'fixture-current';

  // connect RAC with the independent actual holder process and reciprocal peer file descriptor
  async function connect(kind: 'start' | 'attach' = 'start', publish = true,
    continuity: Pick<CodexConductorRoleSessionOptions, 'installContinuity' | 'revalidateContinuity' | 'continuityCurrent' | 'promptProvenance'> = {},
    application?: Readonly<{ current(): boolean; emit(event: StructuredEvent): void; signal?: AbortSignal;
      authority?(): Pick<CodexConductorSessionAuthority, 'scope' | 'authorityGeneration'> }>) {
    const options: CodexConductorRoleSessionOptions = { admittedHolder: holder, admission,
      channel: { path: socket.path, holderId: scope.holderId, generation: scope.generation, key, after: cutIndex,
        metadataMs: 1800, signal: application?.signal,
        async attestPeer(peer) {
          const retained = snapshotCodexConductorSocket(peer.socket);
          const target = await captureCodexConductorPeer({ clientSocketInode: retained.clientSocketInode, expectedHolderBirth: rac,
            expectedNetNamespace: self.namespaces.net });
          return { current: () => source && !peer.signal.aborted && retained.stillCurrent()
            && readlinkSync(`/proc/self/fd/${target.holderFd}`) === `socket:[${target.peerSocketInode}]` };
        },
        // retain the exact acknowledged sequence of this detached client fixture
        revoke(retired) { cutIndex = retainedCut ?? retired.ackSent ?? retired.cut; return undefined; },
      }, selection: kind === 'start' ? { kind, params } : { kind, threadId },
      model, catalog: [{ id: model.model, name: 'Synthetic model', provider: 'openai', efforts: [model.effort] }], gateway, intents, answers,
      current: () => source && application?.current() !== false,
      authority: () => ({ principal: { authentication: 'conductor', subjectId: scope.ownerAgentId, audience: 'https://fixture.invalid' },
        scope: { projectIds: [], placeIds: [place.id] }, authorityGeneration, enabled: true, ...application?.authority?.() }),
      capture: () => ({ at: new Date('2026-11-01T00:00:00Z'), workers: [], watches: [], dispatches: [], busy: [] }),
      // keep the actual agent checkpoint separate from the in-memory socket cursor
      observeCursor: sequence => { checkpoints.push(sequence); },
      async verifySelection(snapshot, owner, reader) {
        if (rejectReadback && reader.kind === 'attach') { rejectReadback = false; return undefined; }
        // use a real metadata RPC on boot, but never ask an attached observer to reload provider policy
        if (reader.kind === 'start') expect(await reader.read('config/read')).toEqual({ profile: 'fixture-strict', actual: true });
        return isObject(snapshot) && isObject(snapshot.thread) && snapshot.thread.id === threadId && owner.threadId === threadId
          ? { receiptSha256: sha(`fixture:${kind}`) } : undefined;
      },
      reconcileAttach: (snapshot, previous) => !previous.unresolved && snapshot.holder === holder && snapshot.head.controller === 'observer'
        ? sha('fixture independently reconciled host') : undefined,
      // observe the actual journal commit and unchanged signed browser cut before allowing promotion
      async publishActivation(observation, committed) {
        expect(committed).toEqual(await intents.inspect());
        expect(committed.revision).toBe(observation.intentRevision + 1);
        expect(answers.reconcileCut(observation.cut.epoch, observation.cut.cut, () => source)?.digest).toBe(observation.answerCutSha256);
        expect(head().revision).toBe(observation.head.revision);
        expect(Object.keys(observation.cut).sort()).toEqual(['cut', 'epoch']);
        return publish;
      },
      // retain test observation while forwarding the actual protected session events
      emit: event => { events.push(event); application?.emit(event); },
      ...continuity,
    };
    const connection = await connectCodexConductorRoleSession(options);
    cleanup.push(() => connection.close());
    return connection;
  }

  // project the real unix endpoint into the structured app's durable holder selector
  const reference: CodexConductorHolderRef = { schema: codexConductorHolderRefSchema, agentId: scope.ownerAgentId, placeId: scope.placeId,
    attemptId: scope.generation, holderId: scope.holderId, generation: scope.generation, allocation: { id: allocationId, ...allocation },
    endpoint: { path: socket.path, device: holder.socket.dev, inode: holder.socket.ino }, native: holder.active.birth, host: holder.owner,
    descriptorSha256: scope.descriptorSha256, evidenceSha256: scope.evidenceSha256, selectionSha256: scope.selectionSha256, read: 0 };

  // expose distinct actual native callbacks without authorizing them from the test harness
  function tool(id = 41, callId = 'function-call') {
    native({ id, method: 'item/tool/call', params: { threadId, turnId: selectedTurn, callId, namespace: 'rac', tool: 'queue_prompt', arguments: action } });
  }
  // emit the same terminal dynamic item shape as the pinned native runtime
  function toolCompleted(reply: unknown, callId = 'function-call') {
    if (!isObject(reply) || typeof reply.success !== 'boolean') throw new Error('missing fixture tool reply');
    native({ method: 'item/completed', params: { threadId, turnId: selectedTurn, item: { type: 'dynamicToolCall', id: callId,
      namespace: 'rac', tool: 'queue_prompt', arguments: action, status: reply.success ? 'completed' : 'failed',
      contentItems: reply.contentItems, success: reply.success, durationMs: 1 } } });
  }
  // pinned native emits a failed empty item when it stops waiting for a reply
  function toolCancelled() {
    toolCompleted({ success: false, contentItems: [] });
  }
  // keep each concurrent read and its native completion paired to distinct call ids
  function readTool(id: number, tool: typeof parallelReadTools[number], args: unknown = {}) {
    const callId = `parallel-read-${id}`;
    native({ id, method: 'item/tool/call', params: { threadId, turnId: selectedTurn, callId, namespace: 'rac', tool, arguments: args } });
    return (reply: unknown): void => {
      // use the original request arguments in the native completion
      if (!isObject(reply) || typeof reply.success !== 'boolean') throw new Error('missing fixture read reply');
      native({ method: 'item/completed', params: { threadId, turnId: selectedTurn,
        item: { type: 'dynamicToolCall', id: callId, namespace: 'rac', tool, arguments: args, success: reply.success,
          status: reply.success ? 'completed' : 'failed', contentItems: reply.contentItems, durationMs: 1 } } });
    };
  }
  function question() {
    native({ id: 42, method: 'item/tool/requestUserInput', params: { threadId, turnId: selectedTurn, itemId: 'item', isBlocking: true,
      questions: [{ id: 'answer', header: 'Next', question: 'Choose', isOther: true, isSecret: true, options: [] }] } });
  }
  function authorize(questionId: string, supplied: Record<string, string>) {
    const route = { agentId: scope.ownerAgentId, questionId, answers: supplied };
    const capability = issuer.authorize(browser, { cookie: auth.sign(browser), csrf: browser.csrf, host: browserOrigin.host, origin: browserOrigin.origin }, route);
    expect(bindCodexConductorBrowserAnswer(capability, route, scope.placeId, scope.projectId, () => source)).toBe(true);
    return capability!;
  }
  function terminal() {
    expect(activeTurn).toBe(true);
    activeTurn = false;
    turns.set(selectedTurn, 'completed');
    native({ method: 'turn/completed', params: { threadId, turn: { id: selectedTurn, status: 'completed' } } });
  }
  // wait for this exact callback response without counting unrelated native reads
  async function response(id: number) {
    await vi.waitFor(() => expect(writes.find(frame => frame.id === id)).toBeDefined());
    return writes.find(frame => frame.id === id)!;
  }
  // use fixture-authenticated browser input and an actual private provenance journal
  function promptAuthority(text: string) {
    const prompts = createCodexConductorBrowserPromptIssuer(answerKey.toString('base64url'), browserOrigin.origin);
    cleanup.push(() => prompts.close());
    const accepted = { agentId: scope.ownerAgentId, placeId: scope.placeId, cwd: params.cwd, text };
    const generation = controlService.reservationGeneration(browser.id);
    const origin = prompts.origin(accepted.agentId, accepted.text, browser.id,
      () => auth.get(auth.unsign(auth.sign(browser)))?.id === browser.id && controlService.ownerSessionId() === browser.id
        && generation !== undefined && controlService.reservationGeneration(browser.id) === generation);
    const journal = openCodexConductorPromptProvenance({ ...admission, directory: promptDirectory },
      (text, exact) => prompts.verify({ ...accepted, text, promptId: exact.promptId }, exact.proof), () => source);
    return { accepted, journal, origin };
  }
  // reserve a fixed fixture identity when the test does not exercise the actual queue
  function signedPrompt() {
    const { accepted, journal, origin } = promptAuthority('Synthetic browser prompt');
    const promptId = 'q'.repeat(24);
    return { text: accepted.text, journal, correlation: { clientUserMessageId: promptId,
      operatorPrompt: { promptId, proof: origin.sign({ ...accepted, promptId })! } } };
  }
  return { connect, head, native, tool, toolCompleted, toolCancelled, readTool, reads, question, authorize, terminal, response, writes, spentWrites, events, intents, run, fallback, reference, promptAuthority, checkpoints,
    acknowledgements, observeHead: racHead.inspect,
    answerDirectory: answerDirectory.path, headDirectory: headDirectory.path, promptDirectory: promptDirectory.path, signedPrompt,
    // leave the native process waiting without fabricating a terminal event
    stallStartup(method: NonNullable<typeof stalledStartup>) { stalledStartup = method; },
    // inject a disconnect at exact observer boundaries without generating any native effect
    failReadback() { rejectReadback = true; },
    losePromotion(phase: 'before' | 'after') { promotionLoss = phase; },
    failFirstConfirmation() { rejectFirstConfirmation = true; retainedCut = 0; },
    // do not persist the merely enqueued acknowledgement of a refused observer
    retainCursor() { retainedCut = cutIndex; },
    // race a still-same controller against a new configured authority generation
    replaceAuthority() { authorityGeneration = 'fixture-replaced'; } };
}

describe('protected role session coordination', () => {
  // cancellation detaches the actual socket even when native never answers startup
  it.each(['initialize', 'thread/start'] as const)('cancels a pending startup %s without retiring the staged holder', async method => {
    const f = await fixture();
    const attempt = new AbortController();
    cleanup.push(() => attempt.abort());
    f.stallStartup(method);
    const starting = f.connect('start', true, {}, { signal: attempt.signal, current: () => true, emit: () => undefined });
    const stopped = expect(starting).rejects.toThrow();
    await vi.waitFor(() => expect(f.writes).toContainEqual(expect.objectContaining({ method })));
    const admitted = f.head();
    expect(admitted).toMatchObject({ phase: 'boot-selection', controller: 'active', selected: null, activeAnchor: null });
    attempt.abort();
    await stopped;
    // custody and the unselected conversation remain available for recovery
    await vi.waitFor(() => expect(f.head()).toMatchObject({ phase: 'boot-selection', controller: 'detached',
      holder: admitted.holder, lease: admitted.lease, selected: null, activeAnchor: null, grants: [] }));
    const endpoint = await lstat(f.reference.endpoint.path, { bigint: true });
    expect(String(endpoint.ino)).toBe(f.reference.endpoint.inode);
    expect(f.events.map(event => event.type)).toEqual(['exited']);
    expect(f.checkpoints).toEqual([]);
    expect(await f.intents.inspect()).toMatchObject({ epoch: null, revision: 0, records: [] });
  });

  // structured startup accepts a real confirmed native role, never an ordinary worker report
  it.each(['confirmed', 'refused'] as const)('publishes the structured role only after host confirmation is %s', async outcome => {
    const root = await mkdtemp('/tmp/rac-role-app-');
    cleanup.push(async () => { await rm(root, { recursive: true, force: true }); });
    const fallback = vi.fn(async () => undefined);
    let session: Awaited<ReturnType<typeof fixture>> | undefined;
    let connected: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['connect']>> | undefined;
    let prompt: ReturnType<Awaited<ReturnType<typeof fixture>>['promptAuthority']> | undefined;
    let workspaceIds = [place.id];
    const text = 'Synthetic queued operator input';
    const midAdmission = Promise.withResolvers<void>();
    const releaseAdmission = Promise.withResolvers<void>();
    let continuityCalls = 0;
    const structured = new StructuredAgents({ start: fallback, attach: fallback, stderr: fallback, stop: vi.fn(async () => {}),
      codexConductor: {
        // the fixture's first exact reservation is empty, with no worker process fallback
        recover: async scope => ({ state: 'no-effect', attemptId: scope.intent!.attemptId }),
        async start(input, emit) {
          const f = session = await fixture(undefined, undefined, { ownerAgentId: input.scope.agentId, generation: input.scope.intent.attemptId });
          const holder = f.reference;
          expect(await input.bindIntent({ holderId: holder.holderId, generation: holder.generation, allocationId: holder.allocation.id,
            descriptorSha256: holder.descriptorSha256 })).toBe(true);
          expect(await input.stageHolder(holder)).toBe(true);
          if (outcome === 'refused') f.failFirstConfirmation();
          prompt = f.promptAuthority(text);
          // use the actual stable application generation and independently mutable permissions
          const authority = () => {
            const scope = { projectIds: [place.projectId], placeIds: workspaceIds };
            return { scope, authorityGeneration: codexConductorApplicationAuthorityGeneration('fixture', input.scope, input.model, scope) };
          };
          const admitted = authority().authorityGeneration;
          connected = await f.connect('start', true, { promptProvenance: prompt.journal, async revalidateContinuity() {
            // vary discovery exactly during this first authorization
            if (++continuityCalls === 1) { midAdmission.resolve(); await releaseAdmission.promise; }
            return true;
          } }, { current: () => input.scope.current() && authority().authorityGeneration === admitted, emit, authority });
          return { holder, connection: connected };
        },
        attach: async () => undefined, status: async () => 'unknown', prepareRetirement: async () => undefined,
        retire: async () => false, locateConversation: async () => false,
      },
    }, { file: join(root, 'structured.json'), reportTimeoutMs: 25 });
    const agent = await structured.launch({ ...place, kind: 'directory', label: 'Isolated protected role', home: params.cwd },
      'codex', { role: 'conductor', sandboxed: true, model, nativeDefaultValidated: true });
    expect(agent).toBeDefined();
    expect(session?.events.some(event => event.type === 'report')).toBe(false);
    expect(await structured.agent(agent!)).toMatchObject({ structured: { role: 'conductor',
      lifecycle: outcome === 'confirmed' ? 'live' : 'failed' } });
    if (outcome === 'confirmed') {
      expect(session?.head().activeAnchor).not.toBeNull();
      expect(await connected?.consoleAccess?.()).toBe(true);
      expect(await connected?.consoleAccess?.({ url: 'https://fixture.invalid', token: 'synthetic-unused' })).toBe(false);
      const queue = new QueuedPromptService(join(root, 'queue.json'));
      const scope = promptScope(agent!);
      const queued = await queue.enqueue(scope, text, [], { home: params.cwd, placeId: place.id }, {}, undefined, prompt!.origin);
      // consume only after the actual role receives the native turn acknowledgment
      const attempt = () => queue.consumeOnSuccess(scope, queued!.id, async row => {
        expect(row.browserProof).toBeDefined();
        return await structured.deliver(agent!, row.text, { queued: true,
          operatorPrompt: { promptId: row.id, proof: row.browserProof! } }) === 'started';
      });
      const first = attempt();
      await midAdmission.promise;
      workspaceIds = [...workspaceIds, 'other-project:/opened-workspace'];
      releaseAdmission.resolve();
      expect(await first).toBe('failed');
      expect(await queue.list(scope)).toHaveLength(1);
      expect(session?.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(0);
      expect(await readdir(session!.promptDirectory)).toEqual([]);
      // the same owner can authorize afresh against the new stable worktree set
      expect(await attempt()).toBe('consumed');
      expect(await queue.list(scope)).toEqual([]);
      expect(session?.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(1);
      expect(await readdir(session!.promptDirectory)).toEqual([expect.stringMatching(/^prompt-reserved-/u)]);
    } else {
      expect(session?.head().activeAnchor).toBeNull();
      expect(connected).toBeUndefined();
      expect(session?.writes.some(frame => frame.method === 'turn/start')).toBe(false);
    }
    expect(fallback).not.toHaveBeenCalled();
    await structured.saved();
  });

  // a genuine nonmutating head lock conflict must not occupy a signed queue identity before wire eligibility
  it('retries the same accepted browser prompt after pre-grant head contention with exactly one native dispatch', async () => {
    const f = await fixture();
    const prompt = f.signedPrompt();
    const role = await f.connect('start', true, { promptProvenance: prompt.journal });
    const release = holdHeadLock(f.headDirectory);
    try {
      expect(await role.deliver(prompt.text, prompt.correlation)).toBe('busy');
      expect(await readdir(f.promptDirectory)).toEqual([]);
      expect(f.writes.filter(write => write.method === 'turn/start')).toEqual([]);
    } finally { release(); }
    expect(await role.deliver(prompt.text, prompt.correlation)).toBe('started');
    expect(f.writes.filter(write => write.method === 'turn/start')).toHaveLength(1);
    expect(await readdir(f.promptDirectory)).toEqual([expect.stringMatching(/^prompt-reserved-/u)]);
  });

  // once the head mutation has been attempted, even a lock refusal cannot infer a fresh dispatch
  it('keeps an already reserved browser prompt fenced when the durable grant attempt returns ambiguous', async () => {
    const f = await fixture();
    const prompt = f.signedPrompt();
    let release: (() => void) | undefined;
    const promptProvenance: CodexConductorPromptProvenance = {
      plan(thread, text, proof) {
        const actual = prompt.journal.plan(thread, text, proof);
        if (actual === undefined) return undefined;
        return { clientId: actual.clientId,
          // take the real head lock after the signed prompt reservation but before the first mutation invocation
          reserve() {
            const pending = actual.reserve();
            release = holdHeadLock(f.headDirectory);
            return pending;
          } };
      },
    };
    const role = await f.connect('start', true, { promptProvenance });
    try {
      expect(await role.deliver(prompt.text, prompt.correlation)).toBe('refused');
      expect(release).toBeDefined();
      expect(await readdir(f.promptDirectory)).toEqual([expect.stringMatching(/^prompt-reserved-/u)]);
      expect(f.writes.filter(write => write.method === 'turn/start')).toEqual([]);
    } finally { release?.(); }
    expect(await role.deliver(prompt.text, prompt.correlation)).toBe('refused');
    expect(f.writes.filter(write => write.method === 'turn/start')).toEqual([]);
    expect(await readdir(f.promptDirectory)).toEqual([expect.stringMatching(/^prompt-reserved-/u)]);
  });

  // the pure cached RPC must take its allocator id before the exact granted write is reserved
  it('revalidates over the installed selected-thread port before a native write or tool effect', async () => {
    const f = await fixture();
    let port!: CodexConductorRoleContinuityPort;
    const role = await f.connect('start', true, {
      installContinuity(selected) { port = selected; },
      async revalidateContinuity() {
        expect(await port.read()).toEqual({ status: 'available', snapshot: { fixture: true } });
        return true;
      },
    });
    expect(await role.deliver('Synthetic revalidated turn')).toBe('started');
    f.tool();
    expect((await f.response(41)).result).toMatchObject({ success: true });
    expect(f.writes.filter(frame => frame.method === 'thread/contextRefresh/readback' || frame.method === 'turn/start').map(frame => frame.method))
      .toEqual(['thread/contextRefresh/readback', 'turn/start', 'thread/contextRefresh/readback']);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.fallback).not.toHaveBeenCalled();
  });

  // failed continuity may not turn a native redirect into an ordinary write or fallback request
  it('refuses an unavailable continuity observation before any durable native effect grant', async () => {
    const f = await fixture();
    let finish!: (verified: boolean) => void;
    const finding = new Promise<boolean>(resolve => { finish = resolve; });
    const revalidateContinuity = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockReturnValueOnce(finding);
    const role = await f.connect('start', true, { revalidateContinuity });
    expect(await role.deliver('must not write a turn')).toBe('refused');
    const rename = role.renameConversation?.('must not write a rename');
    await vi.waitFor(() => expect(revalidateContinuity).toHaveBeenCalledTimes(2));
    f.replaceAuthority();
    finish(true);
    expect(await rename).toBe(false);
    expect(f.writes.some(frame => frame.method === 'turn/start' || frame.method === 'thread/name/set')).toBe(false);
    expect(f.head().grants).toEqual([]);
    expect(f.fallback).not.toHaveBeenCalled();
  });

  // a still-live native callback cannot retain the tool's discarded authority across a cache read
  it('refuses gateway dispatch if authority changes while continuity awaits', async () => {
    const f = await fixture();
    let finish!: (verified: boolean) => void;
    const finding = new Promise<boolean>(resolve => { finish = resolve; });
    const revalidateContinuity = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockReturnValueOnce(finding);
    const role = await f.connect('start', true, { revalidateContinuity });
    expect(await role.deliver('Synthetic turn preceding policy drift')).toBe('started');
    f.tool();
    await vi.waitFor(() => expect(revalidateContinuity).toHaveBeenCalledTimes(2));
    f.replaceAuthority();
    finish(true);
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'exited')).toBe(true));
    expect(f.run).not.toHaveBeenCalled();
    expect(f.writes.some(frame => frame.id === 41)).toBe(false);
    expect(f.fallback).not.toHaveBeenCalled();
  });

  // an unanswered question may resolve in native while its browser decision awaits readback
  it('never journals a browser decision for a question retired during continuity verification', async () => {
    const f = await fixture();
    let finish!: (verified: boolean) => void;
    const finding = new Promise<boolean>(resolve => { finish = resolve; });
    const revalidateContinuity = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockReturnValueOnce(finding);
    const role = await f.connect('start', true, { revalidateContinuity });
    expect(await role.deliver('Synthetic question awaiting continuity')).toBe('started');
    f.question();
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    const id = f.events.find(event => event.type === 'question')!.question.id;
    const supplied = { answer: 'one explicit answer' };
    const pending = role.answerConductorNative?.(id, supplied, f.authorize(id, supplied));
    await vi.waitFor(() => expect(revalidateContinuity).toHaveBeenCalledTimes(2));
    f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 42 } });
    await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'question-closed', id }));
    finish(true);
    expect(await pending).toBe(false);
    expect(await readdir(f.answerDirectory)).toEqual([]);
    expect(f.writes.some(frame => frame.id === 42)).toBe(false);
  });

  // refusal preserves the actual open question and cannot silently consume a browser decision
  it('admits only a separately retried explicit browser decision after continuity returns', async () => {
    const f = await fixture();
    let port!: CodexConductorRoleContinuityPort;
    const revalidateContinuity = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => isObject(await port.read()));
    const role = await f.connect('start', true, { revalidateContinuity, installContinuity(selected) { port = selected; } });
    expect(await role.deliver('Synthetic question with a readback retry')).toBe('started');
    f.question();
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    const id = f.events.find(event => event.type === 'question')!.question.id;
    const supplied = { answer: 'one explicit answer' };
    const capability = f.authorize(id, supplied);
    expect(await role.answerConductorNative?.(id, supplied, capability)).toBe(false);
    expect(await readdir(f.answerDirectory)).toEqual([]);
    expect(f.writes.some(frame => frame.id === 42)).toBe(false);
    expect(await role.deliver('still held for the explicit answer')).toBe('busy');
    expect(await role.answerConductorNative?.(id, supplied, capability)).toBe(true);
    expect((await f.response(42)).result).toEqual({ answers: { answer: { answers: ['one explicit answer'] } } });
    expect(f.writes.filter(frame => frame.method === 'thread/contextRefresh/readback')).toHaveLength(1);
    expect(f.writes.filter(frame => frame.id === 42)).toHaveLength(1);
  });

  // the real domain gate and exact physical head are both required before a native result crosses to the model
  it('checks live readback, runs one business effect and settles a granted exact callback without an ordinary fallback', async () => {
    const f = await fixture();
    const role = await f.connect();
    expect(f.head().phase).toBe('effects-released');
    expect(await role.deliver('Synthetic Conductor turn')).toBe('started');
    f.tool();
    const reply = await f.response(41);
    expect(reply.result).toMatchObject({ success: true, contentItems: [{ type: 'inputText', text: expect.stringContaining(resultId) }] });
    expect(f.run).toHaveBeenCalledExactlyOnceWith({ agentId: action.agent_id, prompt: action.prompt });
    expect(f.spentWrites.map(event => event.id)).toContain(41);
    expect((await f.intents.inspect())?.records[0]?.record).toMatchObject({ state: 'settled', callId: 'function-call' });
    f.toolCompleted(reply.result);
    expect(f.head().grants).toEqual([]);
    expect(f.head().settledCallbacks).toMatchObject({ highId: 41, ids: [41] });
    expect(f.fallback).not.toHaveBeenCalled();
  });

  // policy changes during durable intent acquisition never reach a domain effect or protected model reply
  it.each(['intent', 'outcome'])('fences an unverified credential generation at the final %s boundary', async phase => {
    let verifiedGeneration = true;
    const f = await fixture(undefined, observed => {
      // model a real generation change after the earlier asynchronous continuity check completed
      if (observed === phase) verifiedGeneration = false;
    });
    const role = await f.connect('start', true, { revalidateContinuity: async () => true,
      continuityCurrent: () => verifiedGeneration });
    expect(await role.deliver('Synthetic final continuity gate')).toBe('started');
    f.tool();
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'exited')).toBe(true));
    expect(f.run).toHaveBeenCalledTimes(phase === 'intent' ? 0 : 1);
    expect(f.writes.some(frame => frame.id === 41 && JSON.stringify(frame).includes(resultId))).toBe(false);
    expect(f.fallback).not.toHaveBeenCalled();
  });

  // policy changes during durable intent acquisition never reach a domain effect or protected model reply
  it.each(['matrix', 'source', 'head'] as const)('refuses effects after %s drift between audit and dispatch', async stage => {
    const f = await fixture(stage);
    const role = await f.connect();
    expect(await role.deliver('Synthetic Conductor turn')).toBe('started');
    f.tool();
    // live matrix rejection may send only a checked content-free error; lost source/head disclose no results
    if (stage === 'matrix') expect((await f.response(41)).result).toMatchObject({ success: false });
    else await vi.waitFor(() => expect(f.events.some(event => event.type === 'exited')).toBe(true));
    expect(f.writes.some(frame => frame.id === 41 && JSON.stringify(frame).includes(resultId))).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.fallback).not.toHaveBeenCalled();
  });

  // audit/settlement delays cannot give authorization a longer life than the current role's permissions
  it('withholds protected output when permissions drift after the one admitted domain effect', async () => {
    const f = await fixture('outcome-matrix');
    const role = await f.connect();
    expect(await role.deliver('Synthetic Conductor turn')).toBe('started');
    f.tool();
    const reply = await f.response(41);
    expect(reply.result).toMatchObject({ success: false });
    expect(JSON.stringify(reply)).not.toContain(resultId);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.fallback).not.toHaveBeenCalled();
  });

  // business idempotency still runs through the protected gateway for a newly observed callback
  it('does not repeat a stored business effect or disclose its old provenance on a new turn', async () => {
    const f = await fixture();
    const role = await f.connect();
    expect(await role.deliver('Synthetic Conductor turn')).toBe('started');
    f.tool();
    const first = await f.response(41);
    expect(first.result).toMatchObject({ success: true });
    f.toolCompleted(first.result);
    expect(f.head().grants).toEqual([]);
    const afterTool = f.head().nativeSettlementFrame;
    f.terminal();
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled')).toBe(true));
    await vi.waitFor(() => expect(f.checkpoints.at(-1)).toBeGreaterThan(afterTool));
    expect(await role.deliver('Synthetic second turn')).toBe('started');
    f.tool(43, 'different-native-call');
    const second = await f.response(43);
    expect(second.result).toMatchObject({ success: false });
    f.toolCompleted(second.result, 'different-native-call');
    expect(f.head().grants).toEqual([]);
    expect(JSON.stringify(second)).not.toContain(resultId);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.fallback).not.toHaveBeenCalled();
  });

  // concurrent console reads retain distinct result grants after a sibling finishes
  it.each(['ordinary', 'wide list', 'host contention'] as const)('returns overlapping Native console tool results after the first reply settles: %s', async variant => {
    const invalid = Promise.withResolvers<void>();
    const worktrees = Promise.withResolvers<void>();
    const agents = Promise.withResolvers<void>();
    const admitted = new Set<string>();
    const barriers = new Map([['get_github_overview', invalid.promise], ['list_worktrees', worktrees.promise], ['list_agents', agents.promise]]);
    const f = await fixture(undefined, async (phase, tool) => {
      // keep slow and invalid results concurrent until native sees the quick result
      if (phase === 'outcome') { admitted.add(tool); await barriers.get(tool); }
    });
    // preserve the real list tool's typed shape while crossing the old holder item ceiling
    if (variant === 'wide list') f.reads.listWorktrees.mockResolvedValueOnce({
      ok: true, version: 'v1', value: Array.from({ length: 320 }, (_, index) => ({ id: `fixture-worktree-${index}`,
        label: `Fixture worktree ${index} ` + 'd'.repeat(126), available: true, pinned: false, active: true, order: index, agentIds: [action.agent_id] })),
    });
    const role = await f.connect();
    try {
      expect(await role.deliver('Synthetic parallel console reads')).toBe('started');
      const completions = [f.readTool(0, 'list_instances'), f.readTool(1, 'get_github_overview', { limit: 0 }),
        f.readTool(2, 'list_worktrees'), f.readTool(3, 'list_agents')];
      await vi.waitFor(() => expect([...admitted].sort()).toEqual([...parallelReadTools].sort()));
      const first = await f.response(0);
      expect(first.result).toMatchObject({ success: true });
      completions[0]!(first.result);
      expect(f.head().settledCallbacks).toMatchObject({ highId: 3, ids: [0] });
      expect(f.writes.filter(frame => typeof frame.id === 'number').map(frame => frame.id)).toEqual([0]);
      // release the three gateway outcomes while only the independent holder owns the head lock
      if (variant === 'host contention') {
        const settledAt = f.head().nativeSettlementFrame;
        // drain the first socket acknowledgement before occupying the head from another process
        await vi.waitFor(() => expect(f.acknowledgements.mock.lastCall?.[1]).toBeGreaterThanOrEqual(settledAt));
        await holdForeignHeadLock(f.headDirectory);
        expect(f.observeHead()).toMatchObject({ ok: false, reason: 'busy' });
      }
      invalid.resolve(); worktrees.resolve(); agents.resolve();
      // distinguish missing grants from a granted reply that never reached native
      await vi.waitFor(() => {
        const observed = f.observeHead();
        const ids = f.writes.flatMap(frame => typeof frame.id === 'number' ? [frame.id] : []);
        const state = observed.ok ? [observed.head.controller, observed.head.grants.map(grant => [grant.id, grant.status])] : [observed.reason];
        expect(ids.sort(), `synthetic head state: ${JSON.stringify(state)}`).toEqual([0, 1, 2, 3]);
        expect(state[0]).toBe('active');
      });
      const remaining = await Promise.all([f.response(1), f.response(2), f.response(3)]);
      expect(remaining.map(frame => frame.result)).toEqual([
        expect.objectContaining({ success: false, contentItems: [{ type: 'inputText', text: expect.stringContaining('invalid_request') }] }),
        expect.objectContaining({ success: true }), expect.objectContaining({ success: true }),
      ]);
      // verify the large result actually reached native rather than being truncated
      if (variant === 'wide list') {
        const result = remaining[1]!.result as { contentItems: Array<{ text: string }> };
        const text = result.contentItems[0]!.text;
        expect(Buffer.byteLength(text)).toBeGreaterThan(32 * 1024);
        expect((JSON.parse(text) as { data: unknown[] }).data).toHaveLength(320);
      }
      remaining.forEach((frame, index) => completions[index + 1]!(frame.result));
      expect(f.head().grants).toEqual([]);
      expect(f.head().settledCallbacks).toMatchObject({ highId: 3, ids: [0, 1, 2, 3] });
      expect(f.reads.listInstances).toHaveBeenCalledTimes(1);
      expect(f.reads.listWorktrees).toHaveBeenCalledTimes(1);
      expect(f.reads.listAgents).toHaveBeenCalledTimes(1);
      expect(f.reads.githubOverview).not.toHaveBeenCalled();
      expect(f.fallback).not.toHaveBeenCalled();
      f.terminal();
      await vi.waitFor(() => expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled')).toBe(true));
    } finally {
      // release only test-owned audit barriers; never reissue any callback
      invalid.resolve(); worktrees.resolve(); agents.resolve();
    }
  });

  // a legacy resolution and terminal turn cannot erase an actual spent tool reply
  it('preserves the grant and denies another turn when the dynamic tool item never arrives', async () => {
    const f = await fixture();
    const role = await f.connect();
    expect(await role.deliver('Synthetic turn without dynamic completion')).toBe('started');
    f.tool();
    expect((await f.response(41)).result).toMatchObject({ success: true });
    f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 41 } });
    f.terminal();
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled')).toBe(true));
    expect(f.head().grants).toMatchObject([{ id: 41, status: 'spent' }]);
    expect(f.checkpoints).toEqual([]);
    expect(await role.deliver('must stay held')).toBe('refused');
    expect(f.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(1);
  });

  // native cancellation revokes its response recipient without stopping the existing thread
  it('reattaches to the same holder after native cancels an unanswered tool without replay', async () => {
    const f = await fixture();
    const verification = Promise.withResolvers<boolean>();
    const revalidateContinuity = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockReturnValueOnce(verification.promise);
    const original = await f.connect('start', true, { revalidateContinuity });
    expect(await original.deliver('Synthetic turn with a withdrawn tool')).toBe('started');
    f.tool();
    await vi.waitFor(() => expect(revalidateContinuity).toHaveBeenCalledTimes(2));
    f.toolCancelled();
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    verification.resolve(true);
    expect(f.head().grants).toEqual([]);
    expect(f.head().settledCallbacks).toBeNull();

    const attached = await f.connect('attach');
    expect(f.head().lease?.epoch).toBe(2);
    expect(await attached.deliver('must not replay an active turn')).toBe('busy');
    expect(f.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(1);
    expect(f.writes.filter(frame => frame.method === 'thread/start')).toHaveLength(1);
    expect(f.writes.some(frame => frame.id === 41)).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
    f.terminal();
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled')).toBe(true));
    expect(await attached.deliver('new eligible turn')).toBe('started');
    expect(f.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(2);
  });

  // native withdrawal never clears an already attempted durable tool reply
  it('denies same-holder promotion when native cancels a tool after reply enqueue', async () => {
    const f = await fixture('matrix');
    const original = await f.connect();
    expect(await original.deliver('Synthetic turn with a spent reply')).toBe('started');
    f.tool();
    expect((await f.response(41)).result).toMatchObject({ success: false, contentItems: [expect.anything()] });
    f.toolCancelled();
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    f.terminal();
    expect(f.head().grants).toMatchObject([{ id: 41, status: 'spent' }]);
    expect(f.head().settledCallbacks).toBeNull();
    await expect(f.connect('attach')).rejects.toThrow('role session unavailable');
    expect(f.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(1);
    expect(f.run).not.toHaveBeenCalled();
  });

  // a native withdrawal cannot certify the outcome of an independently admitted gateway effect
  it('keeps an unresolved gateway intent fenced even without a native reply grant', async () => {
    const f = await fixture();
    const business = Promise.withResolvers<Awaited<ReturnType<typeof f.run>>>();
    f.run.mockReturnValueOnce(business.promise);
    const original = await f.connect();
    try {
      expect(await original.deliver('Synthetic turn with an in-flight gateway effect')).toBe('started');
      f.tool();
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      f.toolCancelled();
      await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
      expect(f.head().grants).toEqual([]);
      expect((await f.intents.inspect())?.unresolved).toBe(true);
      await expect(f.connect('attach')).rejects.toThrow('role session unavailable');
      expect(f.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(1);
      expect(f.writes.some(frame => frame.id === 41)).toBe(false);
    } finally {
      // settle only the owned fixture operation, never replay the tool
      business.resolve({ ok: true, version: 'v1', value: { accepted: true, prompt_id: resultId } });
      await vi.waitFor(async () => expect((await f.intents.inspect())?.unresolved).toBe(false));
    }
  });

  // metadata readback can confirm an allowed in-place rename but never select a different epoch
  it('grants the exact rename bytes and rechecks the already selected native thread', async () => {
    const f = await fixture();
    const role = await f.connect();
    expect(await role.renameConversation('Fixture role name')).toBe(true);
    expect(f.events).toContainEqual({ type: 'conversation', id: threadId, name: 'Fixture role name' });
    expect(f.head().lease?.epoch).toBe(1);
    expect(f.head().grants).toEqual([]);
  });

  // actual browser capability, durable acceptance, host-side spend and later native resolution are all separate gates
  it('settles only one real browser-authorized native question and cannot replay its reply', async () => {
    const f = await fixture();
    const role = await f.connect();
    expect(await role.deliver('Synthetic question turn')).toBe('started');
    f.question();
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    const shown = f.events.find(event => event.type === 'question')!;
    const id = shown.question.id;
    const answer = { answer: 'one explicit answer' };
    expect(await role.answerConductorNative?.(id, answer, {} as CodexConductorBrowserAnswer)).toBe(false);
    expect(await readdir(f.answerDirectory)).toEqual([]);
    const cap = f.authorize(id, answer);
    expect(await role.answerConductorNative?.(id, answer, cap)).toBe(true);
    expect((await f.response(42)).result).toEqual({ answers: { answer: { answers: ['one explicit answer'] } } });
    expect(await role.answerConductorNative?.(id, answer, cap)).toBe(false);
    expect((await readdir(f.answerDirectory)).map(name => name.split('.')[1]).sort()).toEqual(['accepted', 'dispatch-unknown', 'spent']);
    f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 42 } });
    await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'question-closed', id }));
    expect((await readdir(f.answerDirectory)).map(name => name.split('.')[1]).sort()).toEqual(['accepted', 'dispatch-unknown', 'resolved', 'spent']);
    expect(f.writes.filter(frame => frame.id === 42)).toHaveLength(1);
  });

  // a same-live controller only promotes a proved cut and preserves an unanswered native question
  it('reconciles the persisted intent epoch and reattaches without recreating the native thread or answering for the user', async () => {
    const f = await fixture();
    const original = await f.connect();
    expect(await original.deliver('Synthetic question turn')).toBe('started');
    f.question();
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    original.close();
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    const attached = await f.connect('attach');
    expect(f.head().lease?.epoch).toBe(2);
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(2);
    expect(f.writes.filter(frame => frame.method === 'thread/start')).toHaveLength(1);
    expect(f.writes.filter(frame => frame.id === 42)).toHaveLength(0);
    expect(await attached.deliver('no new turn while question pending')).toBe('busy');
    expect((await f.intents.inspect())?.epoch?.controllerEpoch).toBe(2);
  });

  // valid persisted host/intents cannot excuse a tampered or still-unsettled browser journal
  it.each(['damaged', 'lost-resolution'] as const)('refuses same-live promotion on a %s answer cut', async reason => {
    const f = await fixture();
    const original = await f.connect();
    expect(await original.deliver('Synthetic question turn')).toBe('started');
    f.question();
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    // record one physical acceptance but deliberately miss the later settlement in RAC
    if (reason === 'lost-resolution') {
      const shown = f.events.find(event => event.type === 'question')!;
      const answers = { answer: 'one explicit answer' };
      expect(await original.answerConductorNative?.(shown.question.id, answers, f.authorize(shown.question.id, answers))).toBe(true);
      await f.response(42);
    }
    original.close();
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    // the independent host observes resolution even when RAC is offline
    if (reason === 'lost-resolution') f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 42 } });
    else await writeFile(join(f.answerDirectory, '0'.repeat(64) + '.dispatch-unknown'), '{}', { mode: 0o600 });
    expect(f.head().grants).toEqual([]);
    await expect(f.connect('attach')).rejects.toThrow('role session unavailable');
    expect((await f.intents.inspect())?.epoch?.controllerEpoch).toBe(1);
    expect(f.writes.filter(frame => frame.method === 'thread/start')).toHaveLength(1);
    expect(f.writes.filter(frame => frame.id === 42)).toHaveLength(reason === 'lost-resolution' ? 1 : 0);
  });

  // a durable intent activation alone does not let a new observer drive the native holder
  it('fences a committed successor epoch when its private activation publication is refused', async () => {
    const f = await fixture();
    const original = await f.connect();
    original.close();
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    await expect(f.connect('attach', false)).rejects.toThrow('role session unavailable');
    expect((await f.intents.inspect())?.epoch?.controllerEpoch).toBe(2);
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    expect(f.writes.filter(frame => frame.method === 'turn/start')).toEqual([]);
    expect(f.run).not.toHaveBeenCalled();
  });

  // even multiple abandoned provisional epochs never authorize a duplicate native effect or an answer
  it('recovers an unanswered question after readback refusal, proposal loss and lost host acknowledgement', async () => {
    const f = await fixture();
    const original = await f.connect();
    expect(await original.deliver('Synthetic question turn')).toBe('started');
    f.question();
    await vi.waitFor(() => expect(f.events.filter(event => event.type === 'question')).toHaveLength(1));
    const initial = f.head().activeAnchor;
    expect(initial?.lease.epoch).toBe(1);
    original.close();
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));

    f.retainCursor();
    f.failReadback();
    await expect(f.connect('attach')).rejects.toThrow('role session unavailable');
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    expect(f.head().activeAnchor).toEqual(initial);
    expect((await f.intents.inspect())?.epoch?.controllerEpoch).toBe(1);

    f.losePromotion('before');
    await expect(f.connect('attach')).rejects.toThrow('role session unavailable');
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    expect(f.head().activeAnchor).toEqual(initial);
    expect((await f.intents.inspect())?.epoch?.controllerEpoch).toBe(3);

    f.losePromotion('after');
    await expect(f.connect('attach')).rejects.toThrow('role session unavailable');
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    expect(f.head().activeAnchor).toMatchObject({ lease: { epoch: 4 }, slot: 1 });

    const recovered = await f.connect('attach');
    expect(f.head().activeAnchor).toMatchObject({ lease: { epoch: 5 }, slot: 0 });
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(2);
    expect(f.writes.filter(frame => frame.method === 'thread/start')).toHaveLength(1);
    expect(f.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(1);
    expect(f.writes.filter(frame => frame.id === 42)).toHaveLength(0);
    expect(await recovered.deliver('still held for the explicit operator')).toBe('busy');
  });

  // a failed first confirmation establishes only a selection that the next observer must independently verify
  it('reattaches an unconfirmed genesis without treating its selection as a productive lease', async () => {
    const f = await fixture();
    f.failFirstConfirmation();
    await expect(f.connect()).rejects.toThrow('role session unavailable');
    await vi.waitFor(() => expect(f.head().controller).toBe('detached'));
    expect(f.head()).toMatchObject({ activeAnchor: null, bootProposal: { lease: { epoch: 1, cut: 0 } },
      selected: { threadId }, grants: [], sidecarGrants: [] });
    expect(f.events.filter(event => event.type === 'conversation')).toHaveLength(0);
    const recovered = await f.connect('attach');
    expect(f.head().activeAnchor).toMatchObject({ lease: { epoch: 2 }, slot: 1 });
    expect(await recovered.deliver('Synthetic first productive turn')).toBe('started');
    expect(f.writes.filter(frame => frame.method === 'thread/start')).toHaveLength(1);
    expect(f.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(1);
  });
});
