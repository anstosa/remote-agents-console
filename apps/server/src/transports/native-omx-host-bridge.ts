import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { Duplex, Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  NATIVE_OMX_CONTROL_CONTRACT,
  NATIVE_OMX_MAX_FRAME_BYTES,
  NativeOmxControl,
  NativeOmxControlError,
  type NativeOmxCloseReceipt,
  type NativeOmxControlStatus,
  type NativeOmxLaunchRequest,
  type NativeOmxPublicOwnerProof,
  type NativeOmxReconnectOwner,
  type NativeOmxReconnectRequest,
} from './native-omx-control.js';
import {
  captureNativeOmxProcessIdentity,
  verifyNativeOmxHostOwner,
  type NativeOmxHostExpectation,
  type NativeOmxProcessIdentity,
} from './native-omx-host-proof.js';
import { verifyNativeOmxArtifacts, type NativeOmxArtifacts } from './native-omx-artifacts.js';
import { NativeOmxDurableOwner } from './native-omx-durable-owner.js';
import { NativeOmxOwnerStore, type NativeOmxOwnerDirectoryIdentity } from './native-omx-owner-store.js';
import { NativeOmxRpcTracker, NativeOmxRpcTrackerError } from './native-omx-rpc-tracker.js';

const descriptorVersion = 1 as const;
const controlProtocolVersion = 1 as const;
const maximumDescriptorBytes = 256 * 1024;
const maximumControlRequestBytes = 64 * 1024;
const maximumRpcFrameBytes = 64 * 1024 * 1024;
const supervisorShutdownMs = 5_000;
const controlConvergenceMs = 30_000;
const pluginDigest = /^sha256:[a-f0-9]{64}$/u;
const executableDigest = /^[a-f0-9]{64}$/u;

/** one trusted, capability-free launch selection read from a private file */
export type NativeOmxHostLaunchDescriptor = Readonly<{
  version: typeof descriptorVersion;
  pluginDistributionDigest: string;
  codexExecutableDigest: string;
  artifacts: NativeOmxArtifacts;
  launch: NativeOmxLaunchRequest;
}>;

/** exact non-secret selector required by the private terminate endpoint */
export type NativeOmxHostTerminateSelector = Readonly<{
  launchId: string;
  ownerInstanceId: string;
  bindingId: string;
  bindingGeneration: number;
  rootId: string;
  launcher: NativeOmxProcessIdentity;
}>;

/** standalone wrapper configuration retained outside the launch request */
export type NativeOmxHostBridgeConfig = Readonly<{
  descriptor: NativeOmxHostLaunchDescriptor;
  ownerDirectory: string;
  controlSocketPath: string;
  supervisorProgram: string;
  supervisorArgs: readonly string[];
  maxRpcFrameBytes?: number;
}>;

/** capability-free selection for reopening one exact retained native owner */
export type NativeOmxHostReconnectConfig = Readonly<{
  launchId: string;
  ownerInstanceId: string;
  ownerDirectory: string;
  ownerDirectoryIdentity: NativeOmxOwnerDirectoryIdentity;
  controlSocketPath: string;
  cwd: string;
  codexHome: string;
  codexProgram: string;
  pluginDistributionDigest: string;
  codexExecutableDigest: string;
  artifacts: NativeOmxArtifacts;
  adapterProgram: string;
  adapterArgs: readonly string[];
  maxRpcFrameBytes?: number;
}>;

/** injectable seams for fake-supervisor tests and host process verification */
export type NativeOmxHostBridgeDependencies = Readonly<{
  spawnSupervisor?: typeof spawn;
  captureSupervisor?: typeof captureNativeOmxProcessIdentity;
  verifyHostOwner?: typeof verifyNativeOmxHostOwner;
  verifyArtifacts?: typeof verifyNativeOmxArtifacts;
  createOwnerStore?: (path: string) => Promise<NativeOmxOwnerStore>;
}>;

/** injected holder-facing streams for tests and the standalone process */
export type NativeOmxHostBridgeIo = Readonly<{
  input?: Readable;
  output?: Writable;
  diagnostics?: Writable;
  environment?: NodeJS.ProcessEnv;
}>;

type ControlRequest =
  | Readonly<{ version: typeof controlProtocolVersion; action: 'status' }>
  | Readonly<{ version: typeof controlProtocolVersion; action: 'terminate'; selector: NativeOmxHostTerminateSelector }>;

type BridgeStatus = Readonly<{
  version: typeof controlProtocolVersion;
  launchId: string;
  supervisor: NativeOmxProcessIdentity;
  control: NativeOmxControlStatus;
}>;

type SupervisorStdio = Readonly<{ input: Writable; output: Readable; control: Duplex }>;

/** one stable fail-closed bridge error */
export class NativeOmxHostBridgeError extends Error {
  readonly code: string;

  /** retain a bounded machine-readable failure category */
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NativeOmxHostBridgeError';
    this.code = code;
  }
}

/** remove ambient runtime selectors before the trusted supervisor starts */
export function nativeOmxSupervisorEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  // copy ordinary account, HOME and locale variables without loader or owner selectors
  for (const [name, value] of Object.entries(environment)) {
    const blocked = name === 'NODE_OPTIONS' || name === 'NODE_PATH' || name === 'BUN_OPTIONS'
      || name === 'PATH' || name === 'SHELL' || name === 'ENV' || name === 'BASH_ENV'
      || name === 'CODEX_HOME' || name === 'TMUX' || name.startsWith('TMUX_')
      || name.startsWith('LD_') || name.startsWith('DYLD_') || name.startsWith('OMX_')
      || name.startsWith('CODEX_APP_SERVER_');
    // undefined entries and blocked selectors never cross the supervisor boundary
    if (!blocked && value !== undefined) clean[name] = value;
  }
  clean.PATH = '/usr/local/bin:/usr/bin:/bin';
  clean.SHELL = '/bin/sh';
  return clean;
}

/** run one fresh host bridge until its exact supervisor lifetime ends */
export async function runNativeOmxHostBridge(
  config: NativeOmxHostBridgeConfig,
  dependencies: NativeOmxHostBridgeDependencies = {},
  io: NativeOmxHostBridgeIo = {},
): Promise<number> {
  validateConfig(config);
  const verifyArtifacts = dependencies.verifyArtifacts ?? verifyNativeOmxArtifacts;
  // independently pinned launcher and plugin bytes are required before any owner allocation
  if (!await verifyArtifacts(config.descriptor.artifacts)) {
    throw new NativeOmxHostBridgeError('artifacts_unproved', 'The native OMX launch artifacts are unproved.');
  }
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const diagnostics = io.diagnostics ?? process.stderr;
  const createOwnerStore = dependencies.createOwnerStore ?? (async path => await NativeOmxOwnerStore.create(path));
  const store = await createOwnerStore(config.ownerDirectory);
  const durableOwner = NativeOmxDurableOwner.fresh(store);
  const child = (dependencies.spawnSupervisor ?? spawn)(config.supervisorProgram, [...config.supervisorArgs], {
    cwd: config.descriptor.launch.cwd,
    detached: false,
    env: nativeOmxSupervisorEnvironment(io.environment ?? process.env),
    shell: false,
    stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
  });
  const stdio = supervisorStdio(child);
  // a missing pid cannot be proved safe to signal
  if (child.pid === undefined) {
    abandonUnprovedSupervisor(child);
    throw new NativeOmxHostBridgeError('supervisor_pid_missing', 'The native OMX supervisor did not expose a process id.');
  }
  const captureSupervisor = dependencies.captureSupervisor ?? captureNativeOmxProcessIdentity;
  const verifyHostOwner = dependencies.verifyHostOwner ?? verifyNativeOmxHostOwner;
  let supervisor: NativeOmxProcessIdentity;
  // a failed birth capture closes only the unproved process pipes
  try {
    supervisor = await captureSupervisor(child.pid);
    // a verifier result for any other pid cannot authorize this child handle
    if (supervisor.pid !== child.pid || supervisor.startTime.length === 0) {
      throw new NativeOmxHostBridgeError('supervisor_birth_unproved', 'The native OMX supervisor birth could not be proved.');
    }
  } catch (error) {
    abandonUnprovedSupervisor(child);
    throw new NativeOmxHostBridgeError('supervisor_birth_unproved', 'The native OMX supervisor birth could not be proved.', { cause: error });
  }
  const expectation: NativeOmxHostExpectation = {
    supervisor,
    supervisorProgram: config.supervisorProgram,
    codexProgram: config.descriptor.launch.codex.program,
    codexExecutableDigest: config.descriptor.codexExecutableDigest,
    cwd: config.descriptor.launch.cwd,
    codexHome: config.descriptor.launch.profile.codexHome,
    pluginDistributionDigest: config.descriptor.pluginDistributionDigest,
  };
  const control = new NativeOmxControl({
    expected: {
      launchId: config.descriptor.launch.launchId,
      ownerInstanceId: config.descriptor.launch.ownerInstanceId,
      canonicalCwd: config.descriptor.launch.cwd,
      canonicalCodexHome: config.descriptor.launch.profile.codexHome,
    },
    send: async line => await writeBytes(stdio.control, Buffer.from(line, 'utf8')),
    verifyOwnerProof: async proof => {
      // prepared proof cannot outlive the independently admitted artifact bytes
      if (!await verifyArtifacts(config.descriptor.artifacts)) {
        return { ok: false, code: 'artifacts_changed', message: 'The native OMX launch artifacts changed.' };
      }
      return await verifyPublicOwner(proof, expectation, verifyHostOwner);
    },
    persistOwnerProof: async (proof, selectedThreadId, lastSequence) => {
      await durableOwner.persist(proof, selectedThreadId, lastSequence);
    },
    stageReconnectProof: async input => await durableOwner.stage(input),
    maxFrameBytes: NATIVE_OMX_MAX_FRAME_BYTES,
  });
  const tracker = new NativeOmxRpcTracker(config.descriptor.launch.cwd);
  let requestedTermination = false;
  let requestedDetach = false;
  let terminalError: unknown;
  let termination: Promise<NativeOmxCloseReceipt> | undefined;
  let failureResolve!: () => void;
  let detachResolve!: () => void;
  const failed = new Promise<void>(resolveFailure => { failureResolve = resolveFailure; });
  const detached = new Promise<void>(resolveDetach => { detachResolve = resolveDetach; });

  /** retain only the first bridge failure and wake lifetime supervision */
  const recordFailure = (error: unknown): void => {
    // the first failure is the authoritative bridge result
    if (terminalError !== undefined) return;
    terminalError = error;
    failureResolve();
  };

  /** ignore only stream teardown that follows an authoritative close receipt */
  const recordPumpFailure = (error: unknown): void => {
    // expected stream destruction cannot supersede proved termination or detach
    if ((requestedTermination || requestedDetach) && control.status().phase === 'closed') return;
    recordFailure(error);
  };

  /** request one exact authoritative termination */
  const terminate = async (): Promise<NativeOmxCloseReceipt> => {
    // concurrent private clients share one terminal request
    if (termination !== undefined) return await termination;
    termination = (async () => {
      await control.requestClose('operator-stop', 'terminate');
      const outcome = await control.waitForClose();
      // only authoritative finalized cleanup permits normal holder shutdown
      if (outcome.type !== 'closed' || outcome.close.mode !== 'terminate' || outcome.close.binding !== 'finalized'
        || outcome.close.appServer !== 'exited' || !outcome.close.stateFlushed) {
        throw new NativeOmxHostBridgeError('terminate_unproved', 'The native OMX supervisor did not prove finalized termination.');
      }
      await persistTerminalOwner(durableOwner, config.descriptor.launch.launchId, config.descriptor.launch.ownerInstanceId, supervisor, control, outcome.close);
      requestedTermination = true;
      return outcome.close;
    })();
    return await termination;
  };

  const controlServer = await startPrivateControlServer(
    config.controlSocketPath,
    config.ownerDirectory,
    config.descriptor.launch.launchId,
    supervisor,
    control,
    terminate,
  ).catch(async (error: unknown) => {
    await stopSupervisor(child, supervisor, captureSupervisor);
    throw error;
  });
  const exit = processExit(child);
  const fd3Pump = pumpControl(stdio.control, control).catch(recordPumpFailure);
  // send the launch only after the verifier, store, status socket and fd3 reader exist
  try {
    await control.start(config.descriptor.launch);
  } catch (error) {
    await controlServer.close();
    await stopSupervisor(child, supervisor, captureSupervisor);
    throw error;
  }
  // no initialization or public request can race ahead of verified durable owner preparation
  const clientPump = control.waitForPrepared().then(() => pumpClient(input, stdio.input, tracker, control, config.maxRpcFrameBytes ?? maximumRpcFrameBytes))
    .then(async () => {
      const phase = control.status().phase;
      // public EOF after readiness explicitly detaches instead of killing the retained child
      if (phase === 'ready') {
        await control.requestClose('owner-shutdown', 'detach');
        const outcome = await control.waitForClose();
        // detach is complete only with the exact reconnectable running receipt
        if (outcome.type !== 'closed' || outcome.close.mode !== 'detach' || outcome.close.binding !== 'reconnectable'
          || outcome.close.appServer !== 'running') throw new NativeOmxHostBridgeError('detach_unproved', 'The native OMX detach was not proved.');
        requestedDetach = true;
        detachResolve();
        return;
      }
      // pre-ready EOF lets the upstream supervisor perform its own exact cleanup
      stdio.input.end();
    })
    .catch(recordPumpFailure);
  const serverPump = pumpServer(stdio.output, output, tracker, control, config.maxRpcFrameBytes ?? maximumRpcFrameBytes)
    .catch(recordPumpFailure);

  const first = await Promise.race([
    exit.then(exited => ({ type: 'exit' as const, exited })),
    failed.then(() => ({ type: 'failed' as const })),
    detached.then(() => ({ type: 'detached' as const })),
  ]);
  // a detached upstream holder intentionally outlives this fresh controller
  if (first.type === 'detached') {
    await controlServer.close();
    child.unref();
    stdio.input.destroy();
    stdio.output.destroy();
    stdio.control.destroy();
    return 0;
  }
  // bridge failures first attempt authoritative cleanup while fd3 remains usable
  if (first.type === 'failed') {
    const phase = control.status().phase;
    // every proof-bearing fresh phase can request exact termination
    if (phase === 'prepared' || phase === 'initialized' || phase === 'ready-pending' || phase === 'ready') {
      await terminate().catch(() => undefined);
    }
    // failure without proved termination stops only this exact spawned supervisor
    if (!requestedTermination) await stopSupervisor(child, supervisor, captureSupervisor);
  }
  const exited = first.type === 'exit' ? first.exited : await exit;
  // stop holder input iteration after the exact supervisor lifetime ends
  if (!input.destroyed) input.destroy();
  await Promise.allSettled([fd3Pump, clientPump, serverPump]);
  await control.transportClosed().catch(() => undefined);
  await controlServer.close();
  // a failed pump must not be converted into a successful supervisor exit
  if (terminalError !== undefined) {
    await writeDiagnostic(diagnostics, `native-omx-host-bridge: ${bridgeErrorCode(terminalError)}\n`);
    return 1;
  }
  // only authoritative termination or explicit detach may end normally
  if (exited.code === 0 && (requestedTermination || requestedDetach)) return 0;
  await writeDiagnostic(diagnostics, 'native-omx-host-bridge: supervisor_lifetime_ended\n');
  return exited.code ?? 1;
}

/** reopen one exact retained owner through the public OMX rendezvous adapter */
export async function runNativeOmxHostReconnectBridge(
  config: NativeOmxHostReconnectConfig,
  dependencies: NativeOmxHostBridgeDependencies = {},
  io: NativeOmxHostBridgeIo = {},
): Promise<number> {
  validateReconnectConfig(config);
  const verifyArtifacts = dependencies.verifyArtifacts ?? verifyNativeOmxArtifacts;
  // reconnect never reaches retained authority through changed launcher or plugin bytes
  if (!await verifyArtifacts(config.artifacts)) {
    throw new NativeOmxHostBridgeError('artifacts_unproved', 'The native OMX reconnect artifacts are unproved.');
  }
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const diagnostics = io.diagnostics ?? process.stderr;
  const captureAdapter = dependencies.captureSupervisor ?? captureNativeOmxProcessIdentity;
  const verifyHostOwner = dependencies.verifyHostOwner ?? verifyNativeOmxHostOwner;
  const durableOwner = await NativeOmxDurableOwner.recover(config.ownerDirectoryIdentity, async owner => {
    // retained disk state is only a candidate until its immutable host facts are live
    if (!reconnectOwnerMatchesConfig(owner, config)) return false;
    return await verifyHostOwner(owner.proof, reconnectExpectation(owner, config));
  });
  const candidates = durableOwner.reconnectOwners();
  // a pre-ready record never grants reconnect authority
  if (candidates.length === 0) throw new NativeOmxHostBridgeError('reconnect_owner_unavailable', 'The retained native OMX owner is unavailable.');
  await assertControlSocketAbsent(config.controlSocketPath);

  let established: Readonly<{
    child: ChildProcess;
    stdio: SupervisorStdio;
    adapter: NativeOmxProcessIdentity;
    owner: NativeOmxReconnectOwner;
    control: NativeOmxControl;
    tracker: NativeOmxRpcTracker;
    exit: Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>;
    fd3Pump: Promise<void>;
    serverPump: Promise<void>;
    failed: Promise<void>;
    recordFailure: (error: unknown) => void;
    terminalError: () => unknown;
  }> | undefined;

  // a pending rotation tries its staged capability before the retained fallback
  for (let index = 0; index < candidates.length; index += 1) {
    const owner = candidates[index]!;
    const child = (dependencies.spawnSupervisor ?? spawn)(config.adapterProgram, [
      ...config.adapterArgs, '--rendezvous', owner.proof.rendezvousPath,
    ], {
      cwd: config.cwd,
      detached: false,
      env: nativeOmxSupervisorEnvironment(io.environment ?? process.env),
      shell: false,
      stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
    });
    const stdio = supervisorStdio(child);
    // reconnect never signals an adapter whose own birth was not captured
    if (child.pid === undefined) {
      abandonUnprovedSupervisor(child);
      throw new NativeOmxHostBridgeError('reconnect_adapter_pid_missing', 'The native OMX reconnect adapter did not expose a process id.');
    }
    let adapter: NativeOmxProcessIdentity;
    try {
      adapter = await captureAdapter(child.pid);
      // an identity for another process cannot authorize adapter cleanup
      if (adapter.pid !== child.pid || adapter.startTime.length === 0) throw new Error('adapter birth mismatch');
    } catch (error) {
      abandonUnprovedSupervisor(child);
      throw new NativeOmxHostBridgeError('reconnect_adapter_birth_unproved', 'The native OMX reconnect adapter birth could not be proved.', { cause: error });
    }

    const expectation = reconnectExpectation(owner, config);
    const control = new NativeOmxControl({
      expected: {
        launchId: config.launchId,
        ownerInstanceId: config.ownerInstanceId,
        canonicalCwd: config.cwd,
        canonicalCodexHome: config.codexHome,
      },
      send: async line => await writeBytes(stdio.control, Buffer.from(line, 'utf8')),
      verifyOwnerProof: async proof => {
        // every provisional proof is coupled to a fresh independent artifact observation
        if (!await verifyArtifacts(config.artifacts)) {
          return { ok: false, code: 'artifacts_changed', message: 'The native OMX reconnect artifacts changed.' };
        }
        return await verifyPublicOwner(proof, expectation, verifyHostOwner);
      },
      persistOwnerProof: async (proof, selectedThreadId, lastSequence) => {
        await durableOwner.persist(proof, selectedThreadId, lastSequence);
      },
      stageReconnectProof: async value => await durableOwner.stage(value),
      maxFrameBytes: NATIVE_OMX_MAX_FRAME_BYTES,
    });
    const tracker = NativeOmxRpcTracker.forReconnect(config.cwd, owner.selectedThreadId);
    let attemptError: unknown;
    let failureResolve!: () => void;
    const failed = new Promise<void>(resolveFailure => { failureResolve = resolveFailure; });
    /** retain the first reconnect transport failure */
    const recordFailure = (error: unknown): void => {
      // one cause owns retry and terminal classification
      if (attemptError !== undefined) return;
      attemptError = error;
      failureResolve();
    };
    const exit = processExit(child);
    const fd3Pump = pumpControl(stdio.control, control).catch(recordFailure);
    // replay output drains in child order while client input remains gated
    const serverPump = pumpServer(stdio.output, output, tracker, control, config.maxRpcFrameBytes ?? maximumRpcFrameBytes)
      .catch(recordFailure);
    const request = reconnectRequest(owner);
    let handshakeError: unknown;
    try {
      await control.startReconnect(request, owner);
      const handshake = (async () => {
        const activation = await control.waitForReconnectActivation();
        await control.acknowledgeReconnectActivation({
          type: 'activateController', controllerActivation: activation.controllerActivation,
        });
        await control.waitForReady();
      })();
      const first = await Promise.race([
        handshake.then(() => ({ type: 'ready' as const })),
        failed.then(() => ({ type: 'failed' as const })),
        exit.then(() => ({ type: 'exit' as const })),
      ]);
      // only controllerAttached may expose holder-facing stdin
      if (first.type !== 'ready') throw attemptError ?? new NativeOmxHostBridgeError('reconnect_adapter_ended', 'The native OMX reconnect adapter ended before attachment.');
    } catch (error) {
      handshakeError = attemptError ?? error;
    }
    // an exact broker refusal is the sole authority to try the retained half of a pending pair
    if (handshakeError !== undefined) {
      await settleReconnectAdapter(child, adapter, captureAdapter, exit, stdio);
      await Promise.allSettled([fd3Pump, serverPump]);
      const canFallback = handshakeError instanceof NativeOmxControlError
        && handshakeError.code === 'reconnect_authority_invalid' && index + 1 < candidates.length;
      // all other failures preserve the durable pair for explicit recovery
      if (!canFallback) throw handshakeError;
      continue;
    }
    established = {
      child, stdio, adapter, owner, control, tracker, exit, fd3Pump, serverPump, failed, recordFailure,
      terminalError: () => attemptError,
    };
    break;
  }

  // fallback exhaustion cannot invent a live controller
  if (established === undefined) throw new NativeOmxHostBridgeError('reconnect_authority_exhausted', 'The retained native OMX reconnect authority was refused.');
  const { child, stdio, adapter, owner, control, tracker, exit, fd3Pump, serverPump, failed, recordFailure } = established;
  let requestedTermination = false;
  let requestedDetach = false;
  let termination: Promise<NativeOmxCloseReceipt> | undefined;
  let detachResolve!: () => void;
  const detached = new Promise<void>(resolveDetach => { detachResolve = resolveDetach; });

  /** request one exact authoritative termination through the attached adapter */
  const terminate = async (): Promise<NativeOmxCloseReceipt> => {
    // concurrent private clients share one terminal request
    if (termination !== undefined) return await termination;
    termination = (async () => {
      await control.requestClose('operator-stop', 'terminate');
      const outcome = await control.waitForClose();
      // the original owner is terminal only after exact finalized evidence
      if (outcome.type !== 'closed' || outcome.close.mode !== 'terminate' || outcome.close.binding !== 'finalized'
        || outcome.close.appServer !== 'exited' || !outcome.close.stateFlushed) {
        throw new NativeOmxHostBridgeError('terminate_unproved', 'The native OMX supervisor did not prove finalized termination.');
      }
      await persistTerminalOwner(durableOwner, config.launchId, config.ownerInstanceId, owner.proof.launcher, control, outcome.close);
      requestedTermination = true;
      return outcome.close;
    })();
    return await termination;
  };

  let controlServer: Awaited<ReturnType<typeof startPrivateControlServer>>;
  try {
    controlServer = await startPrivateControlServer(
      config.controlSocketPath,
      config.ownerDirectory,
      config.launchId,
      owner.proof.launcher,
      control,
      terminate,
    );
  } catch (error) {
    await settleReconnectAdapter(child, adapter, captureAdapter, exit, stdio);
    throw error;
  }
  // holder-facing input begins only after durable controllerAttached commit
  const clientPump = pumpClient(input, stdio.input, tracker, control, config.maxRpcFrameBytes ?? maximumRpcFrameBytes)
    .then(async () => {
      // a reconnected holder is ready before public input can be observed
      await control.requestClose('owner-shutdown', 'detach');
      const outcome = await control.waitForClose();
      // detach retains the exact original supervisor and child
      if (outcome.type !== 'closed' || outcome.close.mode !== 'detach' || outcome.close.binding !== 'reconnectable'
        || outcome.close.appServer !== 'running') throw new NativeOmxHostBridgeError('detach_unproved', 'The native OMX detach was not proved.');
      requestedDetach = true;
      detachResolve();
    })
    .catch(recordFailure);

  const first = await Promise.race([
    exit.then(exited => ({ type: 'exit' as const, exited })),
    failed.then(() => ({ type: 'failed' as const })),
    detached.then(() => ({ type: 'detached' as const })),
  ]);
  // detach leaves the original supervisor live and releases only this adapter
  if (first.type === 'detached') {
    await controlServer.close();
    child.unref();
    stdio.input.destroy();
    stdio.output.destroy();
    stdio.control.destroy();
    return 0;
  }
  const terminalError = established.terminalError();
  // bridge failure closes only the reconnect adapter so the original holder detaches
  if (first.type === 'failed') await settleReconnectAdapter(child, adapter, captureAdapter, exit, stdio);
  const exited = first.type === 'exit' ? first.exited : await exit;
  // stop holder input only after the adapter lifetime ends
  if (!input.destroyed) input.destroy();
  await Promise.allSettled([fd3Pump, serverPump, clientPump]);
  await control.transportClosed().catch(() => undefined);
  await controlServer.close();
  // transport failure never becomes permission to terminate the original owner
  if (terminalError !== undefined) {
    await writeDiagnostic(diagnostics, `native-omx-host-bridge: ${bridgeErrorCode(terminalError)}\n`);
    return 1;
  }
  // only authoritative operator termination or detach may end normally
  if (exited.code === 0 && (requestedTermination || requestedDetach)) return 0;
  await writeDiagnostic(diagnostics, 'native-omx-host-bridge: reconnect_adapter_lifetime_ended\n');
  return exited.code ?? 1;
}

/** parse the standalone wrapper arguments and run one bridge */
export async function nativeOmxHostBridgeMain(args = process.argv.slice(2)): Promise<number> {
  const parsed = parseArguments(args);
  const descriptor = await readNativeOmxHostLaunchDescriptor(parsed.descriptorPath);
  return await runNativeOmxHostBridge({
    descriptor,
    ownerDirectory: parsed.ownerDirectory,
    controlSocketPath: parsed.controlSocketPath,
    supervisorProgram: parsed.supervisorProgram,
    supervisorArgs: parsed.supervisorArgs,
  });
}

/** validate the capability-free standalone configuration */
function validateConfig(config: NativeOmxHostBridgeConfig): void {
  // the descriptor and digest must be exact before any private directory is allocated
  if (config.descriptor.version !== descriptorVersion || !validArtifactSelection(config.descriptor.artifacts)
    || !executableDigest.test(config.descriptor.codexExecutableDigest) || !pluginDigest.test(config.descriptor.pluginDistributionDigest)
    || config.descriptor.pluginDistributionDigest !== config.descriptor.artifacts.plugin.expectedDigest
    || config.descriptor.launch.contract !== NATIVE_OMX_CONTROL_CONTRACT) {
    throw new NativeOmxHostBridgeError('descriptor_invalid', 'The native OMX launch descriptor is invalid.');
  }
  const launch = config.descriptor.launch;
  // the bridge spawns only one explicit stdio Codex app-server selection
  if (!identifier(launch.launchId) || !identifier(launch.ownerInstanceId) || !isAbsolute(launch.cwd)
    || !isAbsolute(launch.profile.codexHome) || !isAbsolute(launch.codex.program)
    || launch.codex.args.length !== 1 || launch.codex.args[0] !== 'app-server') {
    throw new NativeOmxHostBridgeError('launch_request_invalid', 'The native OMX launch request is invalid.');
  }
  // supervisor paths and fixed fd3 arguments cannot be shell-selected
  if (!isAbsolute(config.supervisorProgram) || config.supervisorArgs.length !== 4 || !isAbsolute(config.supervisorArgs[0] ?? '')
    || config.supervisorArgs[0] !== config.descriptor.artifacts.launcher.entrypoint
    || config.supervisorArgs[1] !== 'native-app-server' || config.supervisorArgs[2] !== '--control-fd' || config.supervisorArgs[3] !== '3') {
    throw new NativeOmxHostBridgeError('supervisor_command_invalid', 'The native OMX supervisor command is invalid.');
  }
  // the private control socket belongs directly to the fresh owner directory
  if (!isAbsolute(config.ownerDirectory) || !isAbsolute(config.controlSocketPath)
    || dirname(config.controlSocketPath) !== config.ownerDirectory) {
    throw new NativeOmxHostBridgeError('owner_paths_invalid', 'The native OMX owner paths are invalid.');
  }
  const frameLimit = config.maxRpcFrameBytes ?? maximumRpcFrameBytes;
  // caller limits can only reduce the fixed RPC ceiling
  if (!Number.isSafeInteger(frameLimit) || frameLimit < 1 || frameLimit > maximumRpcFrameBytes) {
    throw new NativeOmxHostBridgeError('rpc_frame_limit_invalid', 'The native OMX RPC frame limit is invalid.');
  }
}

/** validate one capability-free retained-owner adapter selection */
function validateReconnectConfig(config: NativeOmxHostReconnectConfig): void {
  const identity = config.ownerDirectoryIdentity;
  // public identity and canonical host selections must be complete
  if (!identifier(config.launchId) || !identifier(config.ownerInstanceId) || !validArtifactSelection(config.artifacts)
    || !pluginDigest.test(config.pluginDistributionDigest)
    || !executableDigest.test(config.codexExecutableDigest) || config.pluginDistributionDigest !== config.artifacts.plugin.expectedDigest
    || !isAbsolute(config.ownerDirectory) || !isAbsolute(config.controlSocketPath) || dirname(config.controlSocketPath) !== config.ownerDirectory
    || identity.path !== config.ownerDirectory || identity.dev <= 0n || identity.ino <= 0n
    || !Number.isSafeInteger(identity.uid) || identity.uid < 0 || !isAbsolute(config.cwd) || !isAbsolute(config.codexHome)
    || !isAbsolute(config.codexProgram)) {
    throw new NativeOmxHostBridgeError('reconnect_config_invalid', 'The native OMX reconnect configuration is invalid.');
  }
  // the adapter command is the fixed public rendezvous CLI before its proved path is appended
  if (!isAbsolute(config.adapterProgram) || config.adapterArgs.length !== 4 || !isAbsolute(config.adapterArgs[0] ?? '')
    || config.adapterArgs[0] !== config.artifacts.launcher.entrypoint
    || config.adapterArgs[1] !== 'native-app-server' || config.adapterArgs[2] !== '--control-fd' || config.adapterArgs[3] !== '3') {
    throw new NativeOmxHostBridgeError('reconnect_adapter_command_invalid', 'The native OMX reconnect adapter command is invalid.');
  }
  const frameLimit = config.maxRpcFrameBytes ?? maximumRpcFrameBytes;
  // reconnect cannot enlarge the fixed public framing ceiling
  if (!Number.isSafeInteger(frameLimit) || frameLimit < 1 || frameLimit > maximumRpcFrameBytes) {
    throw new NativeOmxHostBridgeError('rpc_frame_limit_invalid', 'The native OMX RPC frame limit is invalid.');
  }
}

/** compare a confidential retained owner with caller-pinned public host facts */
function reconnectOwnerMatchesConfig(
  owner: Readonly<{ proof: NativeOmxPublicOwnerProof; selectedThreadId: string }>,
  config: NativeOmxHostReconnectConfig,
): boolean {
  const proof = owner.proof;
  return proof.ownerInstanceId === config.ownerInstanceId && proof.canonicalCwd === config.cwd
    && proof.canonicalCodexHome === config.codexHome && proof.pluginDistributionDigest === config.pluginDistributionDigest
    && owner.selectedThreadId.length > 0;
}

/** build the immutable live-host verifier expectation for one retained owner */
function reconnectExpectation(
  owner: Readonly<{ proof: NativeOmxPublicOwnerProof; selectedThreadId: string }>,
  config: NativeOmxHostReconnectConfig,
): NativeOmxHostExpectation {
  return {
    supervisor: owner.proof.launcher,
    supervisorProgram: config.adapterProgram,
    codexProgram: config.codexProgram,
    codexExecutableDigest: config.codexExecutableDigest,
    cwd: config.cwd,
    codexHome: config.codexHome,
    pluginDistributionDigest: config.pluginDistributionDigest,
  };
}

/** derive the exact public reconnect request from one private retained candidate */
function reconnectRequest(owner: NativeOmxReconnectOwner): NativeOmxReconnectRequest {
  const proof = owner.proof;
  return {
    contract: NATIVE_OMX_CONTROL_CONTRACT,
    bindingId: proof.bindingId,
    bindingGeneration: proof.bindingGeneration,
    reconnectCapability: proof.reconnectCapability,
    expected: {
      rootId: proof.rootId,
      threadId: owner.selectedThreadId,
      rendezvousPath: proof.rendezvousPath,
      launcher: proof.launcher,
      appServer: { pid: proof.appServer.pid, startTime: proof.appServer.startTime },
    },
  };
}

/** release only the proved disposable reconnect adapter, never its retained supervisor */
async function settleReconnectAdapter(
  child: ChildProcess,
  adapter: NativeOmxProcessIdentity,
  capture: typeof captureNativeOmxProcessIdentity,
  exit: Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>,
  stdio: SupervisorStdio,
): Promise<void> {
  // pipe closure asks the public adapter to detach from the original supervisor
  stdio.input.destroy();
  stdio.output.destroy();
  stdio.control.destroy();
  let timerHandle!: NodeJS.Timeout;
  const timeout = new Promise<false>(resolveTimeout => { timerHandle = setTimeout(() => resolveTimeout(false), 1_000); });
  const exited = await Promise.race([exit.then(() => true as const), timeout]);
  clearTimeout(timerHandle);
  // only the separately captured adapter birth may receive a cleanup signal
  if (!exited) await stopSupervisor(child, adapter, capture);
}

/** refuse any live or stale same-path wrapper endpoint before capability rotation */
async function assertControlSocketAbsent(path: string): Promise<void> {
  let existing: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    existing = await lstat(path);
  } catch (error) {
    // only exact absence permits a replacement wrapper attempt
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new NativeOmxHostBridgeError('control_socket_unproved', 'The native OMX private control socket is unproved.', { cause: error });
    }
  }
  // never unlink or connect through a path selected by a previous wrapper
  if (existing !== undefined) throw new NativeOmxHostBridgeError('control_socket_already_exists', 'A native OMX private control socket already exists.');
}

/** replace private capability state with exact redacted finalized evidence */
async function persistTerminalOwner(
  durableOwner: NativeOmxDurableOwner,
  launchId: string,
  ownerInstanceId: string,
  supervisor: NativeOmxProcessIdentity,
  control: NativeOmxControl,
  close: NativeOmxCloseReceipt,
): Promise<void> {
  const status = control.status();
  // a closed controller must still expose its pinned public proof for final evidence
  if (status.phase !== 'closed' || status.proof === undefined) {
    throw new NativeOmxHostBridgeError('terminal_owner_unproved', 'The native OMX terminal owner is unproved.');
  }
  await durableOwner.persistTerminal({
    launchId,
    ownerInstanceId,
    supervisor,
    ...(status.selectedThreadId === undefined ? {} : { selectedThreadId: status.selectedThreadId }),
    lastSequence: status.lastSequence,
    publicProof: status.proof,
    close,
  });
}

/** adapt the boolean host verifier to the controller's typed callback */
async function verifyPublicOwner(
  proof: NativeOmxPublicOwnerProof,
  expected: NativeOmxHostExpectation,
  verify: typeof verifyNativeOmxHostOwner,
): Promise<Readonly<{ ok: true } | { ok: false; code: string; message: string }>> {
  const ok = await verify(proof, expected);
  return ok ? { ok: true } : { ok: false, code: 'host_owner_unproved', message: 'The native OMX host owner proof was refused.' };
}

/** require all four exact spawned pipes */
function supervisorStdio(child: ChildProcess): SupervisorStdio {
  const input = child.stdin;
  const output = child.stdout;
  const control = child.stdio[3];
  // a missing or half-duplex fd invalidates the launch before authority is sent
  if (!input || !output || !control || typeof (control as Duplex).write !== 'function' || typeof (control as Duplex).pipe !== 'function') {
    abandonUnprovedSupervisor(child);
    throw new NativeOmxHostBridgeError('supervisor_stdio_invalid', 'The native OMX supervisor pipes are unavailable.');
  }
  return { input, output, control: control as Duplex };
}

/** forward client lines while registering lifecycle expectations before dispatch */
async function pumpClient(
  source: Readable,
  destination: Writable,
  tracker: NativeOmxRpcTracker,
  control: NativeOmxControl,
  frameLimit: number,
): Promise<void> {
  // source iteration applies backpressure while a prior frame is admitted
  for await (const line of boundedLines(source, frameLimit)) {
    const observation = tracker.observeOutbound(line.toString('utf8'));
    // prompt authority exists before the actual request can reach Codex
    if (observation.type === 'prompt') {
      await control.expectPrompt({ threadId: observation.threadId, clientUserMessageId: observation.clientUserMessageId });
    }
    // same-thread replay reaches the child only after the original binding is ready
    if (observation.type === 'resume') await control.waitForReady();
    await writeLine(destination, line);
  }
}

/** forward server lines in order, holding only exact lifecycle responses at their gates */
async function pumpServer(
  source: Readable,
  destination: Writable,
  tracker: NativeOmxRpcTracker,
  control: NativeOmxControl,
  frameLimit: number,
): Promise<void> {
  // serialized iteration prevents later notifications from overtaking a held response
  for await (const line of boundedLines(source, frameLimit)) {
    const observation = tracker.observeInbound(line.toString('utf8'));
    // ordinary notifications, requests and raw lines remain byte-for-byte child output
    if (observation.type === 'forward') {
      await writeLine(destination, line);
      continue;
    }
    // public selection errors are forwarded before upstream pre-ready cleanup begins
    if (observation.type === 'selection-error') {
      await writeLine(destination, line);
      throw new NativeOmxHostBridgeError('thread_selection_refused', 'The native OMX thread selection was refused.');
    }
    // exact public thread identity must converge with SessionStart before exposure
    if (observation.type === 'selected') {
      await waitForControlInitialization(control);
      await control.confirmSelectedThread(observation.threadId);
      await control.waitForReady();
      await writeLine(destination, line);
      continue;
    }
    // replay proves the existing public binding and never emits another SessionStart
    if (observation.type === 'resumed') {
      await control.waitForReady();
      await writeLine(destination, line);
      continue;
    }
    // an exact preactivation refusal retires only its own prompt expectation
    if (observation.type === 'prompt-error') {
      await control.cancelPrompt(observation.clientUserMessageId);
      await writeLine(destination, line);
      continue;
    }
    await control.confirmPromptTurn(observation.clientUserMessageId, observation.turnId);
    await control.waitForPrompt(observation.clientUserMessageId);
    await writeLine(destination, line);
  }
}

/** wait for the private initialization receipt that may race the public response */
async function waitForControlInitialization(control: NativeOmxControl): Promise<void> {
  const deadline = Date.now() + controlConvergenceMs;
  // poll only the capability-redacted local status until the required receipt is observed
  while (Date.now() < deadline) {
    const phase = control.status().phase;
    // these phases permit the actual public thread confirmation
    if (phase === 'initialized' || phase === 'ready-pending' || phase === 'ready') return;
    // terminal or impossible later phases cannot regain initialization authority
    if (phase === 'failed' || phase === 'closing' || phase === 'closed') {
      throw new NativeOmxHostBridgeError('control_initialization_failed', 'The native OMX control did not initialize.');
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 1));
  }
  throw new NativeOmxHostBridgeError('control_initialization_timeout', 'The native OMX control initialization timed out.');
}

/** consume fd3 bytes at the controller's own framing boundary */
async function pumpControl(source: Readable, control: NativeOmxControl): Promise<void> {
  // the controller serializes coalesced and fragmented receipts itself
  for await (const chunk of source) await control.accept(typeof chunk === 'string' ? chunk : chunk as Uint8Array);
  await control.transportClosed();
}

/** split exact LF-framed bytes under one bounded partial-frame ceiling */
async function* boundedLines(source: Readable, maximumBytes: number): AsyncGenerator<Buffer> {
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  // await each stream chunk so downstream writes apply input backpressure
  for await (const value of source) {
    let chunk = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value as Uint8Array);
    // drain every complete line without normalizing its bytes
    while (chunk.length > 0) {
      const newline = chunk.indexOf(0x0a);
      // retain only one bounded incomplete line
      if (newline < 0) {
        if (pending.length + chunk.length > maximumBytes) throw new NativeOmxHostBridgeError('rpc_frame_oversized', 'A native OMX RPC frame exceeded the limit.');
        pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
        break;
      }
      const piece = chunk.subarray(0, newline);
      // include the delimiter in the framing ceiling
      if (pending.length + piece.length + 1 > maximumBytes) throw new NativeOmxHostBridgeError('rpc_frame_oversized', 'A native OMX RPC frame exceeded the limit.');
      yield pending.length === 0 ? Buffer.from(piece) : Buffer.concat([pending, piece]);
      pending = Buffer.alloc(0);
      chunk = chunk.subarray(newline + 1);
    }
  }
  // a partial frame can never be forwarded as a different public line
  if (pending.length !== 0) throw new NativeOmxHostBridgeError('rpc_frame_truncated', 'The native OMX RPC stream ended inside a frame.');
}

/** preserve one exact line while honoring destination backpressure */
async function writeLine(destination: Writable, line: Buffer): Promise<void> {
  await writeBytes(destination, Buffer.concat([line, Buffer.from('\n')]));
}

/** write exact bytes and wait for drain or terminal stream failure */
async function writeBytes(destination: Writable, bytes: Uint8Array): Promise<void> {
  // closed streams cannot silently drop protocol bytes
  if (destination.destroyed || destination.writableEnded) throw new NativeOmxHostBridgeError('stream_closed', 'A native OMX bridge stream is closed.');
  // a successful synchronous write has no pending pressure
  if (destination.write(bytes)) return;
  await new Promise<void>((resolveWrite, rejectWrite) => {
    /** remove losing listeners after the first terminal event */
    const cleanup = () => {
      destination.removeListener('drain', drained);
      destination.removeListener('error', failed);
      destination.removeListener('close', closed);
    };
    /** resume after destination pressure clears */
    const drained = () => { cleanup(); resolveWrite(); };
    /** propagate the exact stream error */
    const failed = (error: Error) => { cleanup(); rejectWrite(error); };
    /** reject bytes that were not proved written */
    const closed = () => { cleanup(); rejectWrite(new NativeOmxHostBridgeError('stream_closed', 'A native OMX bridge stream closed during backpressure.')); };
    destination.once('drain', drained);
    destination.once('error', failed);
    destination.once('close', closed);
  });
}

/** create the mode-0600 status and exact-termination socket */
async function startPrivateControlServer(
  socketPath: string,
  ownerDirectory: string,
  launchId: string,
  supervisor: NativeOmxProcessIdentity,
  control: NativeOmxControl,
  terminate: () => Promise<NativeOmxCloseReceipt>,
): Promise<Readonly<{ close(): Promise<void> }>> {
  const server = createServer(socket => { void handleControlSocket(socket, launchId, supervisor, control, terminate); });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  await chmod(socketPath, 0o600);
  const [socket, parent] = await Promise.all([lstat(socketPath, { bigint: true }), lstat(ownerDirectory, { bigint: true })]);
  // retain the exact created socket identity for cleanup
  if (!socket.isSocket() || !parent.isDirectory() || socket.uid !== parent.uid || (socket.mode & 0o777n) !== 0o600n
    || (parent.mode & 0o777n) !== 0o700n || await realpath(socketPath) !== socketPath) {
    server.close();
    throw new NativeOmxHostBridgeError('control_socket_unproved', 'The native OMX private control socket is unproved.');
  }
  return {
    close: async () => {
      await closeServer(server);
      const current = await lstat(socketPath, { bigint: true }).catch(() => undefined);
      // unlink only the exact socket this invocation created
      if (current?.isSocket() && current.dev === socket.dev && current.ino === socket.ino) await unlink(socketPath);
    },
  };
}

/** serve one bounded status or termination request */
async function handleControlSocket(
  socket: Socket,
  launchId: string,
  supervisor: NativeOmxProcessIdentity,
  control: NativeOmxControl,
  terminate: () => Promise<NativeOmxCloseReceipt>,
): Promise<void> {
  socket.on('error', () => undefined);
  try {
    const request = controlRequest(await readOneLine(socket, maximumControlRequestBytes));
    // malformed clients receive no lifecycle detail
    if (request === undefined) {
      await writeControlResponse(socket, { version: controlProtocolVersion, ok: false, error: 'request_invalid' });
      return;
    }
    // status contains only the controller's capability-redacted proof
    if (request.action === 'status') {
      const status: BridgeStatus = { version: controlProtocolVersion, launchId, supervisor, control: control.status() };
      await writeControlResponse(socket, { version: controlProtocolVersion, ok: true, status });
      return;
    }
    // exact public owner and binding selectors are required before private close authority is used
    if (!sameTerminateSelector(request.selector, launchId, supervisor, control.status().proof)) {
      await writeControlResponse(socket, { version: controlProtocolVersion, ok: false, error: 'owner_mismatch' });
      return;
    }
    const close = await terminate();
    await writeControlResponse(socket, { version: controlProtocolVersion, ok: true, close });
  } catch (error) {
    await writeControlResponse(socket, { version: controlProtocolVersion, ok: false, error: bridgeErrorCode(error) }).catch(() => undefined);
  } finally {
    socket.end();
  }
}

/** parse one closed private control request schema */
function controlRequest(line: Buffer): ControlRequest | undefined {
  let value: unknown;
  // invalid JSON has no partial fallback
  try { value = JSON.parse(line.toString('utf8')) as unknown; } catch { return undefined; }
  const object = record(value);
  // version and action select the only two supported operations
  if (object?.version !== controlProtocolVersion || (object.action !== 'status' && object.action !== 'terminate')) return undefined;
  // status has no selectors or future authority fields
  if (object.action === 'status') return exactKeys(object, ['action', 'version']) ? { version: controlProtocolVersion, action: 'status' } : undefined;
  const selector = record(object.selector);
  const launcher = record(selector?.launcher);
  // termination accepts exact non-secret owner and process selectors only
  if (!exactKeys(object, ['action', 'selector', 'version']) || !selector || !launcher
    || !exactKeys(selector, ['bindingGeneration', 'bindingId', 'launchId', 'launcher', 'ownerInstanceId', 'rootId'])
    || !exactKeys(launcher, ['pid', 'startTime']) || !identifier(selector.ownerInstanceId) || !identifier(selector.bindingId)
    || !identifier(selector.launchId) || !identifier(selector.rootId) || !Number.isSafeInteger(selector.bindingGeneration) || Number(selector.bindingGeneration) < 1
    || !Number.isSafeInteger(launcher.pid) || Number(launcher.pid) < 1 || typeof launcher.startTime !== 'string' || launcher.startTime.length < 1) return undefined;
  return {
    version: controlProtocolVersion,
    action: 'terminate',
    selector: {
      launchId: selector.launchId,
      ownerInstanceId: selector.ownerInstanceId,
      bindingId: selector.bindingId,
      bindingGeneration: selector.bindingGeneration as number,
      rootId: selector.rootId,
      launcher: { pid: launcher.pid as number, startTime: launcher.startTime },
    },
  };
}

/** compare every public selector before using the private capability */
function sameTerminateSelector(
  selector: NativeOmxHostTerminateSelector,
  launchId: string,
  supervisor: NativeOmxProcessIdentity,
  proof?: NativeOmxPublicOwnerProof,
): boolean {
  return proof !== undefined && selector.launchId === launchId && selector.ownerInstanceId === proof.ownerInstanceId && selector.bindingId === proof.bindingId
    && selector.bindingGeneration === proof.bindingGeneration && selector.rootId === proof.rootId
    && selector.launcher.pid === supervisor.pid && selector.launcher.startTime === supervisor.startTime
    && proof.launcher.pid === supervisor.pid && proof.launcher.startTime === supervisor.startTime;
}

/** read exactly one bounded LF-terminated control line */
function readOneLine(socket: Socket, limit: number): Promise<Buffer> {
  return new Promise<Buffer>((resolveLine, rejectLine) => {
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    /** remove every listener after one result */
    const cleanup = () => {
      socket.removeListener('data', data);
      socket.removeListener('end', ended);
      socket.removeListener('close', ended);
      socket.removeListener('error', failed);
    };
    /** accept one line and reject pipelined trailing bytes */
    const data = (value: Buffer | string) => {
      const chunk = typeof value === 'string' ? Buffer.from(value) : value;
      const newline = chunk.indexOf(0x0a);
      // retain a bounded partial request
      if (newline < 0) {
        if (pending.length + chunk.length > limit) { cleanup(); rejectLine(new NativeOmxHostBridgeError('control_request_oversized', 'The private control request is oversized.')); return; }
        pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
        return;
      }
      // the first line must be the only supplied request
      if (pending.length + newline + 1 > limit || newline + 1 !== chunk.length) { cleanup(); rejectLine(new NativeOmxHostBridgeError('control_request_invalid', 'The private control request is invalid.')); return; }
      const line = pending.length === 0 ? Buffer.from(chunk.subarray(0, newline)) : Buffer.concat([pending, chunk.subarray(0, newline)]);
      cleanup();
      resolveLine(line);
    };
    /** reject truncated private requests */
    const ended = () => { cleanup(); rejectLine(new NativeOmxHostBridgeError('control_request_truncated', 'The private control request is truncated.')); };
    /** propagate socket failure without exposing bytes */
    const failed = (error: Error) => { cleanup(); rejectLine(error); };
    socket.on('data', data);
    socket.once('end', ended);
    socket.once('close', ended);
    socket.once('error', failed);
  });
}

/** write one bounded private response */
async function writeControlResponse(socket: Socket, value: unknown): Promise<void> {
  const line = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  // response growth cannot escape the private control ceiling
  if (line.length > maximumControlRequestBytes) throw new NativeOmxHostBridgeError('control_response_oversized', 'The private control response is oversized.');
  await writeBytes(socket, line);
}

/** wait for one exact spawned process exit */
function processExit(child: ChildProcess): Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>> {
  return new Promise(resolveExit => {
    // failed spawn or an already reaped exact child cannot emit another close event
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      resolveExit({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    let settled = false;
    /** settle one process terminal event */
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      // error and close can race for one failed spawn
      if (settled) return;
      settled = true;
      resolveExit({ code, signal });
    };
    child.once('error', () => finish(null, null));
    child.once('close', finish);
  });
}

/** stop only a freshly re-proved exact supervisor birth */
async function stopSupervisor(
  child: ChildProcess,
  expected: NativeOmxProcessIdentity,
  capture: typeof captureNativeOmxProcessIdentity,
): Promise<void> {
  // an exited exact child needs no signal
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    await assertSupervisorIdentity(child, expected, capture);
  } catch {
    // an absent or unprovable process is never signal authority
    abandonUnprovedSupervisor(child);
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // a process that vanished after proof needs no further signal
    abandonUnprovedSupervisor(child);
    return;
  }
  const closed = processExit(child);
  let timerHandle!: NodeJS.Timeout;
  const timer = new Promise<'timeout'>(resolveTimer => { timerHandle = setTimeout(() => resolveTimer('timeout'), supervisorShutdownMs); });
  const outcome = await Promise.race([closed, timer]);
  clearTimeout(timerHandle);
  // one bounded graceful window precedes a separately re-proved forced signal
  if (outcome === 'timeout') {
    try {
      await assertSupervisorIdentity(child, expected, capture);
    } catch {
      // never escalate after the proved birth is no longer observable
      abandonUnprovedSupervisor(child);
      return;
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // disappearance between proof and signal is already terminal
      abandonUnprovedSupervisor(child);
      return;
    }
    await closed;
  }
}

/** prove the spawned handle still names the expected supervisor birth */
async function assertSupervisorIdentity(
  child: ChildProcess,
  expected: NativeOmxProcessIdentity,
  capture: typeof captureNativeOmxProcessIdentity,
): Promise<void> {
  const pid = child.pid;
  // absent or replaced process identity is never signal authority
  if (pid === undefined) throw new NativeOmxHostBridgeError('supervisor_identity_unproved', 'The native OMX supervisor identity is unproved.');
  let actual: NativeOmxProcessIdentity;
  try {
    actual = await capture(pid);
  } catch (error) {
    throw new NativeOmxHostBridgeError('supervisor_identity_unproved', 'The native OMX supervisor identity is unproved.', { cause: error });
  }
  // both the operating-system pid and stable birth marker must remain exact
  if (actual.pid !== expected.pid || actual.startTime !== expected.startTime) {
    throw new NativeOmxHostBridgeError('supervisor_identity_changed', 'The native OMX supervisor identity changed.');
  }
}

/** sever only owned pipes when process identity is not signal-safe */
function abandonUnprovedSupervisor(child: ChildProcess): void {
  // pipe teardown prompts a well-behaved supervisor to exit without sending a signal
  child.once('error', () => undefined);
  child.stdin?.destroy();
  child.stdout?.destroy();
  for (const stream of child.stdio) stream?.destroy();
  child.unref();
}

/** close one listening server without widening socket cleanup */
async function closeServer(server: Server): Promise<void> {
  // already-closed servers require no callback
  if (!server.listening) return;
  await new Promise<void>(resolveClose => { server.close(() => resolveClose()); });
}

/** parse the fixed standalone command grammar */
function parseArguments(args: readonly string[]): Readonly<{
  descriptorPath: string;
  ownerDirectory: string;
  controlSocketPath: string;
  supervisorProgram: string;
  supervisorArgs: string[];
}> {
  const separator = args.indexOf('--');
  // exactly three named path options precede the trusted supervisor command
  if (separator !== 6 || args[0] !== '--launch-descriptor' || args[2] !== '--control-socket' || args[4] !== '--owner-dir'
    || args[1] === undefined || args[3] === undefined || args[5] === undefined || args[7] === undefined) {
    throw new NativeOmxHostBridgeError('usage', 'usage: native-omx-host-bridge --launch-descriptor <file> --control-socket <socket> --owner-dir <directory> -- <node> <omx.js> native-app-server --control-fd 3');
  }
  return {
    descriptorPath: args[1],
    controlSocketPath: args[3],
    ownerDirectory: args[5],
    supervisorProgram: args[7],
    supervisorArgs: args.slice(8),
  };
}

/** read one exact private capability-free descriptor */
export async function readNativeOmxHostLaunchDescriptor(path: string): Promise<NativeOmxHostLaunchDescriptor> {
  // relative paths cannot be reinterpreted under a changed holder cwd
  if (!isAbsolute(path) || await realpath(path) !== path) throw new NativeOmxHostBridgeError('descriptor_path_invalid', 'The native OMX descriptor path is invalid.');
  const uid = process.getuid?.();
  const metadata = await lstat(path, { bigint: true });
  // descriptor credentials and environment bytes require a private regular file
  if (uid === undefined || !metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== BigInt(uid)
    || (metadata.mode & 0o777n) !== 0o600n || metadata.size < 2n || metadata.size > BigInt(maximumDescriptorBytes)) {
    throw new NativeOmxHostBridgeError('descriptor_file_unproved', 'The native OMX descriptor file is unproved.');
  }
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  let value: unknown;
  // retain the open identity while consuming the one-use launch descriptor
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.dev !== metadata.dev || opened.ino !== metadata.ino || opened.size !== metadata.size) throw new NativeOmxHostBridgeError('descriptor_file_changed', 'The native OMX descriptor file changed.');
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
      throw new NativeOmxHostBridgeError('descriptor_file_changed', 'The native OMX descriptor file changed.');
    }
    const consumed = `${path}.consumed-${randomBytes(16).toString('hex')}`;
    // a private unique rename prevents the fixed launch path from being reused
    if (await lstat(consumed).then(() => true, error => (error as NodeJS.ErrnoException).code !== 'ENOENT')) {
      throw new NativeOmxHostBridgeError('descriptor_consume_failed', 'The native OMX launch descriptor could not be consumed.');
    }
    await rename(path, consumed);
    const moved = await lstat(consumed, { bigint: true });
    // never delete a different inode moved into the selected descriptor path
    if (!moved.isFile() || moved.dev !== opened.dev || moved.ino !== opened.ino || moved.uid !== opened.uid
      || moved.size !== opened.size || (moved.mode & 0o777n) !== 0o600n) {
      throw new NativeOmxHostBridgeError('descriptor_file_changed', 'The native OMX launch descriptor changed while being consumed.');
    }
    let replacement: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      replacement = await lstat(path);
    } catch (error) {
      // only exact absence proves the selected path was consumed
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new NativeOmxHostBridgeError('descriptor_consume_failed', 'The native OMX launch descriptor could not be consumed.', { cause: error });
      }
    }
    // a concurrent replacement is left untouched and the launch fails closed
    if (replacement !== undefined) throw new NativeOmxHostBridgeError('descriptor_path_replaced', 'The native OMX launch descriptor path was replaced.');
    await unlink(consumed);
    value = JSON.parse(bytes.toString('utf8')) as unknown;
  } finally {
    await handle.close();
  }
  const object = record(value);
  // only the version, pinned artifacts and exact launch request are accepted
  if (!object || !exactKeys(object, ['artifacts', 'codexExecutableDigest', 'launch', 'pluginDistributionDigest', 'version']) || object.version !== descriptorVersion
    || typeof object.codexExecutableDigest !== 'string' || !executableDigest.test(object.codexExecutableDigest)
    || typeof object.pluginDistributionDigest !== 'string' || !pluginDigest.test(object.pluginDistributionDigest)
    || !validArtifactSelection(object.artifacts) || record(object.launch) === undefined) {
    throw new NativeOmxHostBridgeError('descriptor_invalid', 'The native OMX launch descriptor is invalid.');
  }
  return {
    version: descriptorVersion,
    pluginDistributionDigest: object.pluginDistributionDigest,
    codexExecutableDigest: object.codexExecutableDigest as string,
    artifacts: object.artifacts,
    launch: object.launch as NativeOmxLaunchRequest,
  };
}

/** narrow one plain object */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** require one exact closed object key set */
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  return actual.length === sorted.length && actual.every((key, index) => key === sorted[index]);
}

/** validate the closed capability-free artifact selection before dereferencing it */
function validArtifactSelection(value: unknown): value is NativeOmxArtifacts {
  const artifacts = record(value);
  const launcher = record(artifacts?.launcher);
  const plugin = record(artifacts?.plugin);
  // paths remain untrusted until the independent verifier proves their retained trees
  return artifacts !== undefined && exactKeys(artifacts, ['launcher', 'plugin'])
    && launcher !== undefined && exactKeys(launcher, ['entrypoint', 'expectedDigest', 'root'])
    && typeof launcher.root === 'string' && typeof launcher.entrypoint === 'string'
    && typeof launcher.expectedDigest === 'string' && pluginDigest.test(launcher.expectedDigest)
    && plugin !== undefined && exactKeys(plugin, ['expectedDigest', 'root'])
    && typeof plugin.root === 'string' && typeof plugin.expectedDigest === 'string' && pluginDigest.test(plugin.expectedDigest);
}

/** validate one public lifecycle selector */
function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,160}$/u.test(value);
}

/** emit one non-secret diagnostic with backpressure */
async function writeDiagnostic(destination: Writable, message: string): Promise<void> {
  await writeBytes(destination, Buffer.from(message, 'utf8')).catch(() => undefined);
}

/** reduce arbitrary failures to one stable non-secret category */
function bridgeErrorCode(error: unknown): string {
  if (error instanceof NativeOmxHostBridgeError || error instanceof NativeOmxRpcTrackerError || error instanceof NativeOmxControlError) return error.code;
  return 'bridge_failed';
}

// execute only when Node runs this module as the standalone holder child
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void nativeOmxHostBridgeMain().then(code => { process.exitCode = code; }).catch(async (error: unknown) => {
    await writeDiagnostic(process.stderr, `native-omx-host-bridge: ${bridgeErrorCode(error)}\n`);
    process.exitCode = 1;
  });
}
