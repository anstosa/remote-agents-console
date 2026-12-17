import { createHash } from 'node:crypto';
import type { Socket } from 'node:net';
import { isAbsolute, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hostHolderRuntime, type HostHolderRuntime } from '../adapters/host-runtime.js';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import type { CodexConductorBirth } from './codex-conductor-containment.js';
import {
  codexConductorHostPeerCommand,
  compiledCodexConductorPeerDigest,
  CodexConductorPeerError,
  proveCodexConductorHostedPeer,
  type CodexConductorBootstrapTarget,
  type CodexConductorHostedPeerWitness,
  type CodexConductorPeerEvidence,
  type CodexConductorPeerExpectation,
  type CodexConductorSocketSnapshot,
} from './codex-conductor-peer.js';

const peerModule = 'transports/codex-conductor-peer.js';
const closure = Object.freeze([peerModule]);
const maximumEvidence = 1024;
const sha256 = /^[a-f\d]{64}$/u;
const bootId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u;
const namespace = /^net:\[[1-9]\d{0,19}\]$/u;

export type CodexConductorVerifiedHostNode = Readonly<{
  canonicalPath: string;
  nodeSha256: string;
  nodeVersion: string;
  fingerprint: string;
}>;

export type CodexConductorHostCaptureOptions = Readonly<{
  /** trusted host-node check must verify the selected executable, not merely echo its configured path */
  verifyNode(node: string): Promise<CodexConductorVerifiedHostNode>;
  environment?: NodeJS.ProcessEnv;
  command?: typeof run;
  runtime?: typeof hostHolderRuntime;
  /** trusted fixture seam for the digest of the corresponding compiled local module */
  verifierDigest?: () => string;
}>;

// admit only exact configured absolute runtime coordinates without control characters
function runtimePath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && normalize(value) === value && Buffer.byteLength(value) <= 4096
    && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value);
}

// compare only the complete reviewed closure and configured host executable
function sameRuntime(left: HostHolderRuntime | undefined, right: HostHolderRuntime): boolean {
  return left?.node === right.node && left.modules === right.modules
    && left.fingerprint === right.fingerprint && left.holder === right.holder;
}

// select only the exact bounded numeric fields known to the linux kernel probe
function number(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;
}

// encode the one fixed proof request without caller paths, extra fields or commands
function inputsFor(snapshot: CodexConductorSocketSnapshot, expected: CodexConductorBirth): CodexConductorPeerExpectation {
  const { clientSocketInode, netNamespace } = snapshot;
  const { pid, startTime, bootId: boot } = expected;
  // fail before a host invocation for unbound or malformed selectors
  if (!snapshot.stillCurrent() || !number(clientSocketInode, 1, 0xffff_ffff)
      || typeof netNamespace !== 'string' || !namespace.test(netNamespace)
      || !number(pid, 2, 0x7fff_ffff) || typeof startTime !== 'string' || !/^\d{1,20}$/u.test(startTime)
      || typeof boot !== 'string' || !bootId.test(boot)) throw new CodexConductorPeerError();
  return Object.freeze({
    clientSocketInode, expectedNetNamespace: netNamespace, expectedHolderBirth: Object.freeze({ pid, startTime, bootId: boot }),
  });
}

// require exactly the fixed host result fields and preserve no additional metadata
function fields(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

// freeze the independently admitted image and preserve the existing node proof formula
function encodeNodeProof(value: CodexConductorVerifiedHostNode): { fingerprint: string; manifest: string; nodeSha256: string } {
  const { canonicalPath, nodeSha256, nodeVersion, fingerprint } = value;
  const version = typeof nodeVersion === 'string' && nodeVersion.length <= 32 ? /^(\d+)\.(\d+)\.(\d+)$/u.exec(nodeVersion) : null;
  // a malformed or unbound preimage cannot start the host launcher
  if (!runtimePath(canonicalPath) || typeof nodeSha256 !== 'string' || !sha256.test(nodeSha256)
      || typeof fingerprint !== 'string' || !sha256.test(fingerprint) || version === null
      || Number(version[1]) < 22 || Number(version[1]) === 22 && Number(version[2]) < 19
      || createHash('sha256').update(JSON.stringify([canonicalPath, nodeSha256, nodeVersion])).digest('hex') !== fingerprint) throw new CodexConductorPeerError();
  return { fingerprint, manifest: JSON.stringify([canonicalPath, nodeSha256, nodeVersion, fingerprint]), nodeSha256 };
}

// independently bind the host proof to the original local socket and holder
function decode(output: string, inputs: CodexConductorPeerExpectation): CodexConductorPeerEvidence {
  const value: unknown = JSON.parse(output);
  const { clientSocketInode, expectedHolderBirth, expectedNetNamespace } = inputs;
  // an exit status, filename or alternate holder record cannot substitute for the receipt
  if (!fields(value, ['schema', 'clientSocketInode', 'peerSocketInode', 'holderFd', 'holderBirth', 'netNamespace'])
      || value.schema !== 'rac-codex-conductor-peer/v1' || value.clientSocketInode !== clientSocketInode
      || value.netNamespace !== expectedNetNamespace || !number(value.peerSocketInode, 1, 0xffff_ffff)
      || value.peerSocketInode === clientSocketInode || !number(value.holderFd, 0, 0x7fff_ffff)
      || !fields(value.holderBirth, ['pid', 'startTime', 'bootId']) || value.holderBirth.pid !== expectedHolderBirth.pid
      || value.holderBirth.startTime !== expectedHolderBirth.startTime || value.holderBirth.bootId !== expectedHolderBirth.bootId) {
    throw new CodexConductorPeerError();
  }
  return Object.freeze({
    schema: value.schema, clientSocketInode, peerSocketInode: value.peerSocketInode, holderFd: value.holderFd,
    holderBirth: expectedHolderBirth, netNamespace: expectedNetNamespace,
  });
}

/** read-only peer observation through the existing verified host tmux runtime */
export class CodexConductorHostCapture {
  private readonly environment: NodeJS.ProcessEnv;
  private readonly command: typeof run;
  private readonly runtimeProvider: typeof hostHolderRuntime;
  private readonly digest: () => string;
  private readonly verifiedNode: CodexConductorHostCaptureOptions['verifyNode'];
  private readonly runtime: Readonly<HostHolderRuntime>;
  private readonly tmux: string;
  private readonly tmuxDirectory: string;
  private readonly moduleDigest: string;
  private nodeFingerprint?: string;

  // the trusted caller supplies actual host-node admission, not a path-derived assertion
  constructor(options: CodexConductorHostCaptureOptions) {
    try {
      this.environment = options.environment ?? process.env;
      this.command = options.command ?? run;
      this.runtimeProvider = options.runtime ?? hostHolderRuntime;
      this.digest = options.verifierDigest ?? compiledCodexConductorPeerDigest;
      this.verifiedNode = options.verifyNode;
      const directory = this.environment.RAC_HOST_TMUX_DIR;
      const executable = this.environment.RAC_TMUX_BIN ?? '/usr/bin/tmux';
      const runtime = this.runtimeProvider(this.environment, undefined, closure);
      const moduleDigest = this.digest();
      // there is no container-local or unverified node fallback
      if (typeof this.verifiedNode !== 'function' || !runtimePath(directory) || directory === '/' || !runtimePath(executable)
          || runtime === undefined || !runtimePath(runtime.node) || !runtimePath(runtime.modules)
          || typeof runtime.fingerprint !== 'string' || !sha256.test(runtime.fingerprint)
          || typeof moduleDigest !== 'string' || !sha256.test(moduleDigest)) throw new CodexConductorPeerError();
      this.tmux = executable;
      this.tmuxDirectory = directory;
      this.runtime = Object.freeze({ ...runtime });
      this.moduleDigest = moduleDigest;
    } catch {
      throw new CodexConductorPeerError();
    }
  }

  // a new configured node or module image requires a newly admitted bridge
  private current(): boolean {
    return this.environment.RAC_HOST_TMUX_DIR === this.tmuxDirectory
      && (this.environment.RAC_TMUX_BIN ?? '/usr/bin/tmux') === this.tmux
      && sameRuntime(this.runtimeProvider(this.environment, undefined, closure), this.runtime)
      && this.digest() === this.moduleDigest;
  }

  /** attest the exact bootstrap sender socket and its independently launched sealed host child */
  async bootstrapPeer(socket: Socket, expected: CodexConductorBootstrapTarget, hostProc: string, signal: AbortSignal): Promise<CodexConductorHostedPeerWitness> {
    try {
      const { pid, startTime, bootId } = expected.birth;
      const target = Object.freeze({ birth: Object.freeze({ pid, startTime, bootId }), uid: expected.uid, cmdlineSha256: expected.cmdlineSha256 });
      // injectable legacy observation fixtures cannot produce a bootstrap capability
      if (this.command !== run || this.runtimeProvider !== hostHolderRuntime || this.digest !== compiledCodexConductorPeerDigest
          || !this.current() || signal.aborted) throw new CodexConductorPeerError();
      const { fingerprint, manifest, nodeSha256 } = encodeNodeProof(await this.verifiedNode(this.runtime.node));
      if (this.nodeFingerprint !== undefined && this.nodeFingerprint !== fingerprint || !this.current() || signal.aborted) throw new CodexConductorPeerError();
      this.nodeFingerprint = fingerprint;
      const witness = await proveCodexConductorHostedPeer({ socket, expected: target, hostProc, signal,
        tmux: this.tmux, tmuxSocket: join(this.tmuxDirectory, 'default'), node: this.runtime.node, nodeManifest: manifest, nodeSha256,
        hostModule: join(this.runtime.modules, peerModule), moduleDigest: this.moduleDigest });
      // a changed admitted runtime may not forward an otherwise genuine kernel witness
      if (!this.current() || signal.aborted) throw new CodexConductorPeerError();
      return witness;
    } catch { throw new CodexConductorPeerError(); }
  }

  /** prove only the connected descriptor-to-holder relationship, not holder authority */
  async peer(snapshot: CodexConductorSocketSnapshot, expectedVerifiedHolderBirth: CodexConductorBirth): Promise<CodexConductorPeerEvidence> {
    try {
      const inputs = inputsFor(snapshot, expectedVerifiedHolderBirth);
      // compare the frozen input across every remote wait
      const sameInputs = (): boolean => snapshot.clientSocketInode === inputs.clientSocketInode
        && snapshot.netNamespace === inputs.expectedNetNamespace && expectedVerifiedHolderBirth.pid === inputs.expectedHolderBirth.pid
        && expectedVerifiedHolderBirth.startTime === inputs.expectedHolderBirth.startTime
        && expectedVerifiedHolderBirth.bootId === inputs.expectedHolderBirth.bootId && snapshot.stillCurrent();
      // proof must use the exact live local socket and reviewed host closure
      if (!this.current()) throw new CodexConductorPeerError();
      const { fingerprint, manifest } = encodeNodeProof(await this.verifiedNode(this.runtime.node));
      // a mutable node proof cannot carry the previously admitted host authority forward
      if (this.nodeFingerprint !== undefined && this.nodeFingerprint !== fingerprint
          || !this.current() || !sameInputs()) throw new CodexConductorPeerError();
      this.nodeFingerprint = fingerprint;
      const url = pathToFileURL(join(this.runtime.modules, peerModule)).href;
      const selectors = JSON.stringify(inputs);
      const command = codexConductorHostPeerCommand(this.runtime.node, manifest, url, this.moduleDigest, selectors);
      const result = await this.command(this.tmux, ['-S', join(this.tmuxDirectory, 'default'), 'run-shell', tmuxFormatLiteral(command)], undefined, 5_000);
      // verify the snapshot again after the host probe and before returning any proof
      if (!this.current() || !sameInputs() || result.code !== 0 || result.timedOut === true
          || result.stdoutTruncated === true || Buffer.byteLength(result.stdout) > maximumEvidence) throw new CodexConductorPeerError();
      return decode(result.stdout, inputs);
    } catch {
      throw new CodexConductorPeerError();
    }
  }
}
