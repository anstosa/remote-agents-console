import { describe, expect, it, vi } from 'vitest';
import {
  NATIVE_OMX_CONTROL_CONTRACT,
  NativeOmxControl,
  type NativeOmxCloseReceipt,
  type NativeOmxControlOptions,
  type NativeOmxLaunchRequest,
  type NativeOmxOwnerProof,
  type NativeOmxReconnectRequest,
} from '../src/transports/native-omx-control.js';

const sha = `sha256:${'a'.repeat(64)}`;
const executableSha = 'b'.repeat(64);
const reconnectCapability = 'private_capability_0123456789abcdef';
const provisionalCapability = 'provisional_capability_0123456789abcdef';
const controllerActivation = 'controller_activation_0123456789abcdef';

/** model both directions of the private fd3 stream */
class FakeFd3 {
  readonly outbound: string[] = [];

  /** retain exact outbound frames for authority assertions */
  readonly send = async (line: string): Promise<void> => {
    this.outbound.push(line);
  };

  /** deliver one supervisor frame to the injected reader */
  async receipt(control: NativeOmxControl, value: unknown): Promise<void> {
    await control.accept(`${JSON.stringify(value)}\n`);
  }
}

/** provide one complete exact launch request */
function launchRequest(): NativeOmxLaunchRequest {
  return {
    contract: NATIVE_OMX_CONTROL_CONTRACT,
    launchId: 'launch-1',
    ownerInstanceId: 'rac-1',
    cwd: '/workspace',
    profile: { codexHome: '/codex-home', expectedConfigDigest: sha },
    codex: { program: '/usr/bin/codex', args: ['app-server'], environment: {} },
  };
}

/** provide one exact retained-owner reconnect request */
function reconnectRequest(proof = ownerProof()): NativeOmxReconnectRequest {
  return {
    contract: NATIVE_OMX_CONTROL_CONTRACT,
    bindingId: proof.bindingId,
    bindingGeneration: proof.bindingGeneration,
    reconnectCapability: proof.reconnectCapability,
    expected: {
      rootId: proof.rootId,
      threadId: 'thread-1',
      rendezvousPath: proof.rendezvousPath,
      launcher: proof.launcher,
      appServer: { pid: proof.appServer.pid, startTime: proof.appServer.startTime },
    },
  };
}

/** provide one complete private owner proof */
function ownerProof(overrides: Partial<NativeOmxOwnerProof> = {}): NativeOmxOwnerProof {
  return {
    contract: NATIVE_OMX_CONTROL_CONTRACT,
    bindingId: 'binding-1',
    bindingGeneration: 1,
    rootId: 'root-1',
    ownerInstanceId: 'rac-1',
    canonicalCwd: '/workspace',
    canonicalCodexHome: '/codex-home',
    launcher: { pid: 101, startTime: 'launcher-birth' },
    appServer: { pid: 202, startTime: 'child-birth', executableDigest: executableSha },
    pluginDistributionDigest: sha,
    reconnectCapability,
    rendezvousPath: '/private/controller.sock',
    ...overrides,
  };
}

/** create one isolated controller and its injected dependencies */
function fixture(overrides: Partial<NativeOmxControlOptions> = {}): {
  control: NativeOmxControl;
  fd3: FakeFd3;
  verifyOwnerProof: ReturnType<typeof vi.fn<NativeOmxControlOptions['verifyOwnerProof']>>;
  persistOwnerProof: ReturnType<typeof vi.fn<NativeOmxControlOptions['persistOwnerProof']>>;
} {
  const fd3 = new FakeFd3();
  const verifyOwnerProof = vi.fn<NativeOmxControlOptions['verifyOwnerProof']>(async () => ({ ok: true }));
  const persistOwnerProof = vi.fn<NativeOmxControlOptions['persistOwnerProof']>(async () => undefined);
  const control = new NativeOmxControl({
    expected: { launchId: 'launch-1', ownerInstanceId: 'rac-1', canonicalCwd: '/workspace', canonicalCodexHome: '/codex-home' },
    send: fd3.send,
    verifyOwnerProof,
    persistOwnerProof,
    ...overrides,
  });
  return { control, fd3, verifyOwnerProof, persistOwnerProof };
}

/** advance one controller through durable preparation and initialization */
async function initialize(control: NativeOmxControl, fd3: FakeFd3, proof = ownerProof()): Promise<void> {
  await control.start(launchRequest());
  await fd3.receipt(control, { type: 'prepared', sequence: 1, proof });
  await fd3.receipt(control, { type: 'initialized', sequence: 2, proof, protocolVersion: '1.0' });
}

/** advance one controller through exact ready convergence */
async function ready(control: NativeOmxControl, fd3: FakeFd3, proof = ownerProof()): Promise<void> {
  await initialize(control, fd3, proof);
  await fd3.receipt(control, {
    type: 'ready',
    sequence: 3,
    proof,
    threadId: 'thread-1',
    hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
  });
  await control.confirmSelectedThread('thread-1');
}

/** create exact close evidence for one requested mode */
function closeReceipt(mode: 'detach' | 'terminate'): NativeOmxCloseReceipt {
  return {
    bindingId: 'binding-1',
    bindingGeneration: 1,
    rootId: 'root-1',
    mode,
    appServer: mode === 'detach' ? 'running' : 'exited',
    binding: mode === 'detach' ? 'reconnectable' : 'finalized',
    sessionEndObserved: mode === 'terminate',
    stateFlushed: mode === 'terminate',
    releasedAt: 1_800_000_000_000,
  };
}

// exercise exact launch proof and redaction
describe('NativeOmxControl proof lifecycle', () => {
  // prove actual verifier and persister gates
  it('verifies and persists prepared proof before exposing redacted status', async () => {
    const { control, fd3, verifyOwnerProof, persistOwnerProof } = fixture();
    const preparedWait = control.waitForPrepared();
    await control.start(launchRequest());
    await fd3.receipt(control, { type: 'prepared', sequence: 1, proof: ownerProof() });

    const prepared = await preparedWait;
    expect(verifyOwnerProof).toHaveBeenCalledOnce();
    expect(verifyOwnerProof.mock.calls[0]?.[0]).not.toHaveProperty('reconnectCapability');
    expect(persistOwnerProof).toHaveBeenCalledWith(expect.objectContaining({ reconnectCapability }), undefined, 1);
    expect(prepared.proof).not.toHaveProperty('reconnectCapability');
    expect(control.status().proof?.appServer).toEqual({ pid: 202, startTime: 'child-birth', executableDigest: executableSha });
    expect(JSON.stringify(control.status())).not.toContain(reconnectCapability);
  });

  // reject unproved process identity
  it('fails closed when the actual process verifier refuses the proof', async () => {
    const verifyOwnerProof = vi.fn<NativeOmxControlOptions['verifyOwnerProof']>(async () => ({ ok: false, code: 'child_birth_mismatch', message: 'child changed' }));
    const { control, fd3, persistOwnerProof } = fixture({ verifyOwnerProof });
    await control.start(launchRequest());

    await expect(fd3.receipt(control, { type: 'prepared', sequence: 1, proof: ownerProof() })).rejects.toMatchObject({ code: 'child_birth_mismatch' });
    expect(persistOwnerProof).not.toHaveBeenCalled();
    expect(await control.waitForClose()).toMatchObject({ type: 'failed', source: 'controller', failure: { childExisted: false, bindingCleaned: false } });
  });

  // reject canonical owner mismatches before verification
  it('rejects a prepared proof for a different canonical workspace', async () => {
    const { control, fd3, verifyOwnerProof } = fixture();
    await control.start(launchRequest());

    await expect(fd3.receipt(control, { type: 'prepared', sequence: 1, proof: ownerProof({ canonicalCwd: '/other' }) })).rejects.toMatchObject({ code: 'prepared_identity_mismatch' });
    expect(verifyOwnerProof).not.toHaveBeenCalled();
  });

  // pin every later receipt to one exact process generation
  it('rejects a later receipt whose child birth proof changed', async () => {
    const { control, fd3 } = fixture();
    await control.start(launchRequest());
    await fd3.receipt(control, { type: 'prepared', sequence: 1, proof: ownerProof() });

    await expect(fd3.receipt(control, {
      type: 'initialized', sequence: 2,
      proof: ownerProof({ appServer: { pid: 203, startTime: 'replacement-birth', executableDigest: executableSha } }),
      protocolVersion: '1.0',
    })).rejects.toMatchObject({ code: 'owner_proof_changed' });
  });

  // bind receipt-first readiness to public protocol evidence
  it('does not declare ready until the public selected thread agrees', async () => {
    const { control, fd3, persistOwnerProof } = fixture();
    await initialize(control, fd3);
    const readyWait = control.waitForReady();
    let settled = false;
    void readyWait.then(() => { settled = true; });
    await fd3.receipt(control, {
      type: 'ready', sequence: 3, proof: ownerProof(), threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'managed' },
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(control.status().phase).toBe('ready-pending');

    await control.confirmSelectedThread('thread-1');
    await expect(readyWait).resolves.toMatchObject({ threadId: 'thread-1', hook: { trust: 'managed' } });
    expect(persistOwnerProof).toHaveBeenLastCalledWith(expect.objectContaining({ bindingId: 'binding-1' }), 'thread-1', 3);
  });

  // bind public-first readiness to later private proof
  it('supports a public thread response that races ahead of ready', async () => {
    const { control, fd3 } = fixture();
    await initialize(control, fd3);
    await control.confirmSelectedThread('thread-1');
    await fd3.receipt(control, {
      type: 'ready', sequence: 3, proof: ownerProof(), threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
    });

    await expect(control.waitForReady()).resolves.toMatchObject({ threadId: 'thread-1' });
  });

  // reject a mismatched selected thread
  it('fails when ready and the actual public thread response disagree', async () => {
    const { control, fd3 } = fixture();
    await initialize(control, fd3);
    await fd3.receipt(control, {
      type: 'ready', sequence: 3, proof: ownerProof(), threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
    });

    await expect(control.confirmSelectedThread('thread-other')).rejects.toMatchObject({ code: 'ready_thread_mismatch' });
    expect(control.status().phase).toBe('failed');
  });
});

// exercise prompt receipt races and stale denial
describe('NativeOmxControl prompt activation', () => {
  // bind a receipt-first server turn
  it('waits for the public turn response after promptActivated arrives first', async () => {
    const { control, fd3, persistOwnerProof } = fixture();
    await ready(control, fd3);
    await control.expectPrompt({ threadId: 'thread-1', clientUserMessageId: 'client-1' });
    const activationWait = control.waitForPrompt('client-1');
    let settled = false;
    void activationWait.then(() => { settled = true; });
    await fd3.receipt(control, {
      type: 'promptActivated', sequence: 4, proof: ownerProof(), threadId: 'thread-1', turnId: 'turn-1', clientUserMessageId: 'client-1',
      hook: { event: 'UserPromptSubmit', distributionDigest: sha, trust: 'trusted' },
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(persistOwnerProof).toHaveBeenLastCalledWith(expect.objectContaining({ bindingId: 'binding-1' }), 'thread-1', 4);

    await control.confirmPromptTurn('client-1', 'turn-1');
    await expect(activationWait).resolves.toMatchObject({ turnId: 'turn-1', clientUserMessageId: 'client-1' });
  });

  // bind a public-first server turn
  it('accepts the exact later activation when the public response arrives first', async () => {
    const { control, fd3 } = fixture();
    await ready(control, fd3);
    await control.expectPrompt({ threadId: 'thread-1', clientUserMessageId: 'client-1' });
    await control.confirmPromptTurn('client-1', 'turn-1');
    await fd3.receipt(control, {
      type: 'promptActivated', sequence: 4, proof: ownerProof(), threadId: 'thread-1', turnId: 'turn-1', clientUserMessageId: 'client-1',
      hook: { event: 'UserPromptSubmit', distributionDigest: sha, trust: 'managed' },
    });

    await expect(control.waitForPrompt('client-1')).resolves.toMatchObject({ turnId: 'turn-1', hook: { trust: 'managed' } });
  });

  // deny mismatched server-assigned turns
  it('rejects turn mismatches and duplicate client identifiers', async () => {
    const { control, fd3 } = fixture();
    await ready(control, fd3);
    await control.expectPrompt({ threadId: 'thread-1', clientUserMessageId: 'client-1' });
    await expect(control.expectPrompt({ threadId: 'thread-1', clientUserMessageId: 'client-1' })).rejects.toMatchObject({ code: 'prompt_duplicate' });
    await control.confirmPromptTurn('client-1', 'turn-public');

    await expect(fd3.receipt(control, {
      type: 'promptActivated', sequence: 4, proof: ownerProof(), threadId: 'thread-1', turnId: 'turn-private', clientUserMessageId: 'client-1',
      hook: { event: 'UserPromptSubmit', distributionDigest: sha, trust: 'trusted' },
    })).rejects.toMatchObject({ code: 'prompt_turn_mismatch' });
  });

  // retire a refused public request before activation
  it('cancels an unactivated prompt but fails on post-activation contradiction', async () => {
    const first = fixture();
    await ready(first.control, first.fd3);
    await first.control.expectPrompt({ threadId: 'thread-1', clientUserMessageId: 'client-cancelled' });
    const cancelled = first.control.waitForPrompt('client-cancelled');
    await first.control.cancelPrompt('client-cancelled');
    await expect(cancelled).rejects.toMatchObject({ code: 'prompt_cancelled' });
    await expect(first.control.expectPrompt({ threadId: 'thread-1', clientUserMessageId: 'client-cancelled' })).rejects.toMatchObject({ code: 'prompt_duplicate' });

    const second = fixture();
    await ready(second.control, second.fd3);
    await second.control.expectPrompt({ threadId: 'thread-1', clientUserMessageId: 'client-activated' });
    await second.fd3.receipt(second.control, {
      type: 'promptActivated', sequence: 4, proof: ownerProof(), threadId: 'thread-1', turnId: 'turn-1', clientUserMessageId: 'client-activated',
      hook: { event: 'UserPromptSubmit', distributionDigest: sha, trust: 'trusted' },
    });
    await expect(second.control.cancelPrompt('client-activated')).rejects.toMatchObject({ code: 'prompt_activation_contradicted' });
  });
});

// exercise strict framing and terminal cleanup
describe('NativeOmxControl framing and close', () => {
  // reject oversize and extended receipts
  it('bounds partial frames and rejects unknown receipt fields', async () => {
    const bounded = fixture({ maxFrameBytes: 128 }).control;
    await expect(bounded.accept('x'.repeat(129))).rejects.toMatchObject({ code: 'control_frame_oversized' });

    const { control, fd3 } = fixture();
    await control.start(launchRequest());
    await expect(fd3.receipt(control, { type: 'prepared', sequence: 1, proof: ownerProof(), extra: true })).rejects.toMatchObject({ code: 'control_receipt_invalid' });
  });

  // preserve ordering across fragmented and coalesced chunks
  it('parses fragmented and coalesced NDJSON receipts in order', async () => {
    const { control } = fixture();
    await control.start(launchRequest());
    const frames = `${JSON.stringify({ type: 'prepared', sequence: 1, proof: ownerProof() })}\n${JSON.stringify({
      type: 'initialized', sequence: 2, proof: ownerProof(), protocolVersion: '1.0',
    })}\n`;
    await control.accept(frames.slice(0, 37));
    expect(control.status().phase).toBe('requested');
    await control.accept(frames.slice(37));

    expect(control.status()).toMatchObject({ phase: 'initialized', lastSequence: 2 });
  });

  // reject sequence gaps
  it('requires exact monotonic receipt sequence', async () => {
    const { control, fd3 } = fixture();
    await control.start(launchRequest());
    await expect(fd3.receipt(control, { type: 'prepared', sequence: 2, proof: ownerProof() })).rejects.toMatchObject({ code: 'control_sequence_invalid' });
  });

  // prove exact detach semantics and private close authority
  it('uses the held capability for detach and accepts only reconnectable close evidence', async () => {
    const { control, fd3, persistOwnerProof } = fixture();
    await ready(control, fd3);
    const closeWait = control.waitForClose();
    await control.requestClose('operator-stop', 'detach');
    const outbound = JSON.parse(fd3.outbound.at(-1) ?? '{}') as Record<string, unknown>;
    expect(outbound).toMatchObject({ bindingId: 'binding-1', reconnectCapability, mode: 'detach' });
    expect(JSON.stringify(control.status())).not.toContain(reconnectCapability);
    await fd3.receipt(control, { type: 'disconnected', sequence: 4, proof: ownerProof(), reconnectable: true });
    await fd3.receipt(control, { type: 'closeResult', sequence: 5, proof: ownerProof(), close: closeReceipt('detach') });

    await expect(closeWait).resolves.toEqual({ type: 'closed', close: closeReceipt('detach') });
    expect(control.status().phase).toBe('closed');
    expect(persistOwnerProof).toHaveBeenLastCalledWith(expect.objectContaining({ reconnectCapability }), 'thread-1', 5);
  });

  // prove exact termination cleanup evidence
  it('requires exited and flushed finalization for termination', async () => {
    const { control, fd3 } = fixture();
    await ready(control, fd3);
    await control.requestClose('owner-shutdown', 'terminate');
    await fd3.receipt(control, { type: 'stopping', sequence: 4, proof: ownerProof(), reason: 'owner-shutdown' });
    await expect(fd3.receipt(control, {
      type: 'closeResult', sequence: 5, proof: ownerProof(),
      close: { ...closeReceipt('terminate'), stateFlushed: false },
    })).rejects.toMatchObject({ code: 'terminate_receipt_invalid' });
    expect((await control.waitForClose()).type).toBe('failed');
  });

  // exact prepared ownership may be terminated before SessionStart readiness
  it('allows authoritative terminate from a proof-bearing pre-ready phase', async () => {
    const { control, fd3 } = fixture();
    await initialize(control, fd3);
    const closeWait = control.waitForClose();
    await control.requestClose('operator-stop', 'terminate');
    expect(JSON.parse(fd3.outbound.at(-1) ?? '{}')).toMatchObject({
      bindingId: 'binding-1', reconnectCapability, reason: 'operator-stop', mode: 'terminate',
    });
    await fd3.receipt(control, { type: 'stopping', sequence: 3, proof: ownerProof(), reason: 'operator-stop' });
    await fd3.receipt(control, { type: 'finalized', sequence: 4, proof: ownerProof(), close: closeReceipt('terminate') });

    await expect(closeWait).resolves.toEqual({ type: 'closed', close: closeReceipt('terminate') });
    expect(control.status()).toMatchObject({ phase: 'closed', lastSequence: 4 });
  });

  // preserve typed supervisor cleanup failure facts
  it('returns typed supervisor cleanup failures without leaking the capability', async () => {
    const { control, fd3 } = fixture();
    await ready(control, fd3);
    await control.requestClose('owner-shutdown', 'terminate');
    await fd3.receipt(control, {
      type: 'failed', sequence: 4,
      failure: {
        contract: NATIVE_OMX_CONTROL_CONTRACT,
        code: 'binding_finalization_unproved',
        message: `retained ${reconnectCapability}`,
        lastProvenStage: 'ready',
        childExisted: true,
        bindingCleaned: false,
        childCleaned: true,
        recoveryBindingId: 'binding-1',
      },
    });

    const outcome = await control.waitForClose();
    expect(outcome).toMatchObject({ type: 'failed', source: 'supervisor', failure: { bindingCleaned: false, childCleaned: true, message: 'retained [redacted]' } });
    expect(JSON.stringify(control.status())).not.toContain(reconnectCapability);
  });

  // keep transport EOF from fabricating detach success
  it('reports unproved transport closure and aborts waits without state changes', async () => {
    const { control } = fixture();
    const abort = new AbortController();
    const prepared = control.waitForPrepared(abort.signal);
    abort.abort();
    await expect(prepared).rejects.toMatchObject({ name: 'AbortError' });
    expect(control.status().phase).toBe('idle');

    await control.transportClosed();
    await expect(control.waitForClose()).resolves.toMatchObject({ type: 'failed', source: 'transport', failure: { bindingCleaned: false, childCleaned: false } });
  });

  // refuse reconnect without crash-safe two-proof persistence
  it('refuses reconnect when durable proof staging is unavailable', async () => {
    const { control } = fixture();
    const proof = ownerProof();
    await expect(control.startReconnect(reconnectRequest(proof), { proof, selectedThreadId: 'thread-1', lastSequence: 7 }))
      .rejects.toMatchObject({ code: 'reconnect_persistence_unavailable' });
    expect(control.status().phase).toBe('idle');
  });
});

// exercise crash-safe retained-owner reconnection
describe('NativeOmxControl reconnect activation', () => {
  // hold private activation until durable staging and explicit acknowledgement
  it('commits rotated proof only after acknowledgement and controllerAttached', async () => {
    const stageReconnectProof = vi.fn<NonNullable<NativeOmxControlOptions['stageReconnectProof']>>(async () => undefined);
    const { control, fd3, verifyOwnerProof, persistOwnerProof } = fixture({ stageReconnectProof });
    const retained = ownerProof();
    const provisional = ownerProof({ reconnectCapability: provisionalCapability });
    await control.startReconnect(reconnectRequest(retained), { proof: retained, selectedThreadId: 'thread-1', lastSequence: 7 });
    const activationWait = control.waitForReconnectActivation();
    const readyWait = control.waitForReady();

    await fd3.receipt(control, {
      type: 'ready', sequence: 9, proof: provisional, threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
      controllerActivation,
    });
    await expect(activationWait).resolves.toMatchObject({ threadId: 'thread-1', controllerActivation });
    expect(control.status()).toMatchObject({ phase: 'reconnect-staged', lastSequence: 9 });
    expect(control.status()).not.toHaveProperty('selectedThreadId');
    expect(JSON.stringify(control.status())).not.toContain(provisionalCapability);
    expect(JSON.stringify(control.status())).not.toContain(controllerActivation);
    expect(fd3.outbound).toHaveLength(1);
    expect(verifyOwnerProof).toHaveBeenCalledTimes(2);
    expect(stageReconnectProof).toHaveBeenCalledWith({
      retainedProof: retained,
      retainedLastSequence: 7,
      provisionalProof: provisional,
      provisionalSequence: 9,
      selectedThreadId: 'thread-1',
      controllerActivation,
    });
    expect(persistOwnerProof).not.toHaveBeenCalled();

    await control.acknowledgeReconnectActivation({ type: 'activateController', controllerActivation });
    expect(JSON.parse(fd3.outbound.at(-1) ?? '{}')).toEqual({ type: 'activateController', controllerActivation });
    expect(control.status().phase).toBe('reconnect-activating');
    await fd3.receipt(control, { type: 'controllerAttached', sequence: 10, proof: provisional });

    await expect(readyWait).resolves.toMatchObject({ threadId: 'thread-1', proof: { bindingId: 'binding-1' } });
    expect(persistOwnerProof).toHaveBeenCalledWith(provisional, 'thread-1', 10);
    expect(control.status()).toMatchObject({ phase: 'ready', lastSequence: 10, selectedThreadId: 'thread-1' });
  });

  // reject replay at or below the durable sequence floor
  it('rejects a stale provisional receipt sequence', async () => {
    const stageReconnectProof = vi.fn<NonNullable<NativeOmxControlOptions['stageReconnectProof']>>(async () => undefined);
    const { control, fd3 } = fixture({ stageReconnectProof });
    const retained = ownerProof();
    await control.startReconnect(reconnectRequest(retained), { proof: retained, selectedThreadId: 'thread-1', lastSequence: 7 });

    await expect(fd3.receipt(control, {
      type: 'ready', sequence: 7, proof: ownerProof({ reconnectCapability: provisionalCapability }), threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
      controllerActivation,
    })).rejects.toMatchObject({ code: 'reconnect_receipt_invalid' });
    expect(stageReconnectProof).not.toHaveBeenCalled();
  });

  // reject provisional proof for a different retained process or root
  it('rejects foreign provisional owner proof before staging', async () => {
    const stageReconnectProof = vi.fn<NonNullable<NativeOmxControlOptions['stageReconnectProof']>>(async () => undefined);
    const { control, fd3 } = fixture({ stageReconnectProof });
    const retained = ownerProof();
    await control.startReconnect(reconnectRequest(retained), { proof: retained, selectedThreadId: 'thread-1', lastSequence: 7 });

    await expect(fd3.receipt(control, {
      type: 'ready', sequence: 8,
      proof: ownerProof({ rootId: 'foreign-root', reconnectCapability: provisionalCapability }),
      threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
      controllerActivation,
    })).rejects.toMatchObject({ code: 'reconnect_ready_mismatch' });
    expect(stageReconnectProof).not.toHaveBeenCalled();
  });

  // require exact one-use acknowledgement before attachment
  it('rejects a foreign activation acknowledgement without writing it', async () => {
    const stageReconnectProof = vi.fn<NonNullable<NativeOmxControlOptions['stageReconnectProof']>>(async () => undefined);
    const { control, fd3 } = fixture({ stageReconnectProof });
    const retained = ownerProof();
    await control.startReconnect(reconnectRequest(retained), { proof: retained, selectedThreadId: 'thread-1', lastSequence: 4 });
    await fd3.receipt(control, {
      type: 'ready', sequence: 6, proof: ownerProof({ reconnectCapability: provisionalCapability }), threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
      controllerActivation,
    });
    const before = fd3.outbound.length;

    await expect(control.acknowledgeReconnectActivation({
      type: 'activateController', controllerActivation: 'foreign_activation_0123456789abcdef',
    })).rejects.toMatchObject({ code: 'reconnect_activation_mismatch' });
    expect(fd3.outbound).toHaveLength(before);
    expect(control.status().phase).toBe('reconnect-staged');
  });

  // deny attachment receipts before the explicit public acknowledgement
  it('fails closed when controllerAttached arrives before acknowledgement', async () => {
    const stageReconnectProof = vi.fn<NonNullable<NativeOmxControlOptions['stageReconnectProof']>>(async () => undefined);
    const { control, fd3, persistOwnerProof } = fixture({ stageReconnectProof });
    const retained = ownerProof();
    const provisional = ownerProof({ reconnectCapability: provisionalCapability });
    await control.startReconnect(reconnectRequest(retained), { proof: retained, selectedThreadId: 'thread-1', lastSequence: 4 });
    await fd3.receipt(control, {
      type: 'ready', sequence: 5, proof: provisional, threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
      controllerActivation,
    });

    await expect(fd3.receipt(control, { type: 'controllerAttached', sequence: 6, proof: provisional }))
      .rejects.toMatchObject({ code: 'controller_attached_out_of_order' });
    expect(persistOwnerProof).not.toHaveBeenCalled();
    expect(control.status().phase).toBe('failed');
  });

  // redact both rotated capability and one-use activation from staged failures
  it('keeps provisional reconnect secrets out of typed failure output', async () => {
    const stageReconnectProof = vi.fn<NonNullable<NativeOmxControlOptions['stageReconnectProof']>>(async () => undefined);
    const { control, fd3 } = fixture({ stageReconnectProof });
    const retained = ownerProof();
    await control.startReconnect(reconnectRequest(retained), { proof: retained, selectedThreadId: 'thread-1', lastSequence: 7 });
    await fd3.receipt(control, {
      type: 'ready', sequence: 8, proof: ownerProof({ reconnectCapability: provisionalCapability }), threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
      controllerActivation,
    });
    await fd3.receipt(control, {
      type: 'failed', sequence: 9,
      failure: {
        contract: NATIVE_OMX_CONTROL_CONTRACT,
        code: 'controller_activation_failed',
        message: `${provisionalCapability} ${controllerActivation}`,
        lastProvenStage: 'ready',
        childExisted: true,
        bindingCleaned: false,
        childCleaned: false,
        recoveryBindingId: 'binding-1',
      },
    });

    await expect(control.waitForClose()).resolves.toMatchObject({
      type: 'failed', source: 'supervisor', failure: { message: '[redacted] [redacted]' },
    });
    expect(JSON.stringify(control.status())).not.toContain(provisionalCapability);
    expect(JSON.stringify(control.status())).not.toContain(controllerActivation);
  });

  // keep old proof recoverable when durable provisional staging fails
  it('never acknowledges activation when two-proof staging fails', async () => {
    const stageReconnectProof = vi.fn<NonNullable<NativeOmxControlOptions['stageReconnectProof']>>(async () => { throw new Error('disk unavailable'); });
    const { control, fd3, persistOwnerProof } = fixture({ stageReconnectProof });
    const retained = ownerProof();
    await control.startReconnect(reconnectRequest(retained), { proof: retained, selectedThreadId: 'thread-1', lastSequence: 2 });

    await expect(fd3.receipt(control, {
      type: 'ready', sequence: 3, proof: ownerProof({ reconnectCapability: provisionalCapability }), threadId: 'thread-1',
      hook: { event: 'SessionStart', distributionDigest: sha, trust: 'trusted' },
      controllerActivation,
    })).rejects.toMatchObject({ code: 'reconnect_proof_stage_failed' });
    expect(fd3.outbound).toHaveLength(1);
    expect(persistOwnerProof).not.toHaveBeenCalled();
    await expect(control.waitForClose()).resolves.toMatchObject({ type: 'failed', source: 'controller' });
  });
});
