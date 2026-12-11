# Native OMX app-server integration contract proposal

Status: the isolated upstream candidate implements this proposed contract; the installed OMX 0.22.42 baseline did not provide it. The candidate is not a supported installed release or a full conformance receipt. Remote Agents' `omx_workflow_launch_unproved` guard stays in place until the actual qualified integration has passed its release gates. This document does not authorize publication, installation, or deployment.

The version and source revisions in the planning evidence are reproducible evidence anchors, not compatibility ceilings. A newer installation must be accepted when it implements this contract and passes capability negotiation and conformance.

## Objective

Provide a documented public OMX launcher that gives one Remote Agents holder a clean Codex app-server transport and a separately observable OMX ownership lifecycle. The launcher must establish a new, isolated OMX root before workflow state can be written, prove the exact native app-server child and selected Codex thread, support reconnect without replacing authority, and finalize only its own binding.

The contract must not depend on private imports such as OMX's current `preLaunch` or `postLaunch`, manufactured environment markers, state-pointer files, transcript text, cwd alone, or the presence of trusted hooks. Those are useful observations but do not prove that OMX owns the new native session.

## Proposed public surface

OMX should expose one documented executable entry point, for example:

```text
omx native-app-server --control-fd 3
```

Standard input and output are an unmodified Codex app-server JSON-RPC transport. Standard error is diagnostic-only. File descriptor 3 is a framed JSON control channel for the typed requests and receipts below. No lifecycle output may be mixed into app-server stdout.

A library export may wrap the executable, but it must implement the same public protocol rather than deep-import private launch functions:

```ts
export type NativeAppServerIntegration = {
  launch(request: LaunchRequest): Promise<LaunchConnection>;
  reconnect(request: ReconnectRequest): Promise<LaunchConnection>;
};

export type LaunchConnection = {
  transport: Duplex;
  receipts: AsyncIterable<LifecycleReceipt>;
  close(request: CloseRequest): Promise<CloseReceipt>;
};
```

### Launch request

```ts
export type LaunchRequest = Readonly<{
  contract: 'omx.native-app-server/v1';
  launchId: string;
  ownerInstanceId: string;
  cwd: string;
  profile: Readonly<{
    codexHome: string;
    expectedConfigDigest?: string;
  }>;
  codex: Readonly<{
    program: string;
    args: readonly string[];
    environment: Readonly<Record<string, string>>;
  }>;
}>;
```

`launchId` and `ownerInstanceId` are correlation values, not authority. OMX canonicalizes `cwd`, `codexHome`, the selected config, and its own maintained plugin distribution. It creates a fresh root and binding that are distinct from every live or saved root before spawning the native child. It must refuse an existing, conflicting, ambiguous, or unprovable root rather than adopt it.

The request cannot select a pre-existing OMX root, provide a pointer file, request a shared managed daemon, or inject hook results. Secrets should travel only through the protected control channel or inherited child environment; they must not appear in receipts or command arguments.

### Lifecycle receipts

Every receipt is immutable, bounded, and tied to one monotonically increasing binding generation:

```ts
export type OwnerProof = Readonly<{
  contract: 'omx.native-app-server/v1';
  bindingId: string;
  bindingGeneration: number;
  rootId: string;
  ownerInstanceId: string;
  canonicalCwd: string;
  canonicalCodexHome: string;
  launcher: Readonly<{ pid: number; startTime: string }>;
  appServer: Readonly<{
    pid: number;
    startTime: string;
    executableDigest: string;
  }>;
  pluginDistributionDigest: string;
  reconnectCapability: string;
  rendezvousPath: string;
}>;

export type LifecycleReceipt =
  | Readonly<{ type: 'prepared'; sequence: number; proof: OwnerProof }>
  | Readonly<{ type: 'initialized'; sequence: number; proof: OwnerProof; protocolVersion: string }>
  | Readonly<{
      type: 'ready';
      sequence: number;
      proof: OwnerProof;
      threadId: string;
      hook: Readonly<{ event: 'SessionStart'; distributionDigest: string; trust: 'trusted' | 'managed' }>;
      controllerActivation?: string;
    }>
  | Readonly<{ type: 'controllerAttached'; sequence: number; proof: OwnerProof }>
  | Readonly<{
      type: 'promptActivated';
      sequence: number;
      proof: OwnerProof;
      threadId: string;
      turnId: string;
      clientUserMessageId: string;
      hook: Readonly<{ event: 'UserPromptSubmit'; distributionDigest: string; trust: 'trusted' | 'managed' }>;
    }>
  | Readonly<{ type: 'disconnected'; sequence: number; proof: OwnerProof; reconnectable: true }>
  | Readonly<{ type: 'stopping'; sequence: number; proof: OwnerProof; reason: CloseReason }>
  | Readonly<{ type: 'finalized'; sequence: number; proof: OwnerProof; close: CloseReceipt }>
  | Readonly<{ type: 'failed'; sequence: number; failure: LaunchFailureReceipt }>;
```

The root, binding, reconnect capability, child process identity, and receipt sequence are generated by the launcher. The control channel authenticates the exact supervisor instance. A caller-provided object with the same fields is not a receipt.

Remote Agents independently verifies:

- the launcher and app-server PID/start-time pair still exists and is unique;
- the app-server is a descendant of the exact launcher and runs the configured executable;
- canonical cwd/profile and the maintained plugin distribution match the admitted host evidence;
- the `ready.threadId` equals the exact thread returned by the app-server `thread/start` or `thread/resume` exchange on the clean transport;
- SessionStart and UserPromptSubmit came from the same trusted distribution and binding generation;
- a root or binding is not shared with another holder.

The reconnect capability is a confidential handle, not sufficient proof by itself. Reconnect also requires the complete fresh process, root, profile, thread, generation, and hook observations to agree.

## State machine and mutation boundary

The only valid lifecycle is:

```text
prepared -> initialized -> ready -> promptActivated*
     |           |           |             |
     +-----------+-----------+-------------+-> stopping -> finalized
                             |
                             +-> disconnected -> ready
```

Any pre-ready failure transitions to `failed` and cleans only the new binding and its child. It cannot edit an old root or terminate another holder.

`prepared` proves a unique binding and OS child, but does not authorize workflow state. `initialized` proves a clean initialized app-server transport. `ready` requires the exact selected native thread plus the genuine SessionStart observation. It must be reachable through initialization and `thread/start` or `thread/resume` without a hidden turn or model request.

Workflow mutation for an operator prompt is allowed only after the matching `promptActivated` receipt. The receipt binds the exact thread, turn, and caller-supplied app-server `clientUserMessageId`; it cannot be reused for another prompt. A hook no-op, lost receipt, mismatched turn, or changed generation refuses workflow mutation without converting the prompt into plain Codex behavior.

## Reconnect contract

```ts
export type ReconnectRequest = Readonly<{
  contract: 'omx.native-app-server/v1';
  bindingId: string;
  bindingGeneration: number;
  reconnectCapability: string;
  expected: Readonly<{
    rootId: string;
    threadId: string;
    rendezvousPath: string;
    launcher: Readonly<{ pid: number; startTime: string }>;
    appServer: Readonly<{ pid: number; startTime: string }>;
  }>;
}>;
```

The reconnect adapter uses the public `--rendezvous` transport and the strict
`ReconnectRequest`. A successful reconnect first returns the same
binding/root/thread and a provisional `ready` receipt with a later sequence.
It supplies a rotated confidential capability and a one-use controller
activation identifier. The caller must durably stage **both** the previously
retained and provisional proofs, including their exact sequence bounds, before
sending the separate FD3 acknowledgement:

```ts
type ControllerActivationRequest = Readonly<{
  type: 'activateController';
  controllerActivation: string;
}>;
```

Socket delivery alone does not commit the rotated capability. Only the exact
acknowledgement activates the supervisor controller. The adapter replays the
ordered pending frames and emits `controllerAttached` after that barrier; the
caller may then commit the rotated proof and accept new input. An interrupted
activation retains the exact old/provisional pair; it must not guess which
capability is current from local state. It does not spawn or select a replacement thread merely because the control client disconnected. A subsequent capability-free `thread/resume` of the exact already selected thread may reconcile the retained native subscription; it cannot change the workspace, settings, owner or thread, or run a second SessionStart. Pending native questions and the exact app-server thread are reconciled before optional feature probes.

Reconnect fails closed for a stale generation, rotated capability, PID reuse, changed executable/profile/plugin bytes, different thread, terminal binding, missing child, or another active controller. Failure leaves a still-running exact holder and its workflow state intact unless the public contract proves that the child has exited. It never auto-restarts or grafts a new process onto the old root.

## Close and failure receipts

```ts
export type CloseReason =
  | 'operator-stop'
  | 'launch-failed'
  | 'app-server-exited'
  | 'owner-shutdown';

export type CloseRequest = Readonly<{
  bindingId: string;
  bindingGeneration: number;
  reconnectCapability: string;
  reason: CloseReason;
  mode: 'detach' | 'terminate';
}>;

export type CloseReceipt = Readonly<{
  bindingId: string;
  bindingGeneration: number;
  rootId: string;
  mode: 'detach' | 'terminate';
  appServer: 'running' | 'exited';
  binding: 'reconnectable' | 'finalized';
  sessionEndObserved: boolean;
  stateFlushed: boolean;
  releasedAt: number;
}>;
```

`detach` closes only this control/transport attachment and returns a reconnectable receipt; it does not finalize the root or kill a holder. `terminate` requires the exact current generation and returns only after the child outcome and binding finalization are authoritative. A transport EOF alone is `disconnected`, not proof of exit. Finalization is idempotent: repeated calls return the same receipt and cannot act on a reused PID or another generation.

A failed fresh launch returns a bounded `LaunchFailureReceipt` naming its last proven stage, whether a child ever existed, and whether that exact binding and child were cleaned. If cleanup is incomplete, the receipt must identify the still-owned binding as requiring explicit recovery; it must not claim failure cleanup succeeded.

## Conformance suite

### Required positive fixtures

1. Launch creates one new root/binding, one privately supervised app-server child, and clean JSON-RPC transport.
2. Initialization plus thread start produces `ready` without a turn or model request.
3. The first explicit operator prompt produces a matching UserPromptSubmit `promptActivated` receipt before OMX workflow state mutation.
4. A native question is answered explicitly and resolves on the same thread/turn/request.
5. Disconnect and reconnect preserve the exact PID/start, root, binding generation, native thread, pending request, and workflow state.
6. Detach leaves the child reconnectable; terminate produces one exact final receipt and releases only the selected binding.
7. Deep-interview, ralplan, and ultragoal use the disposable isolated root and clean up it alone. Team and HUD are not part of this gate.

### Required negative fixtures

Each case must return a typed refusal or failed receipt, open no genuine OMX holder when ownership is unproved, perform no workflow write, and leave unrelated roots/holders unchanged:

- ordinary `codex app-server` with trusted OMX hooks but no OMX launcher binding;
- ambient `OMX_SESSION_ID`, cwd, launch nonce, prompt label, transcript marker, or manually created pointer;
- stale/dead, conflicting, or already-active root; a second holder offered the same root;
- shared managed daemon or one app-server child offered to two owners;
- cwd aliases whose canonical path or filesystem identity differs from the prepared binding;
- reused PID with another start time, changed executable, changed plugin distribution, modified/untrusted hook, or wrong Codex profile;
- hook correlation without SessionStart owner proof, direct-hook no-op, wrong-thread hook, or UserPromptSubmit receipt for another turn;
- app-server stdout containing wrapper/control text or a malformed/lost control receipt;
- first-thread readiness absent, duplicated, reordered, or arriving after the binding generation changed;
- stale/expired reconnect capability, concurrent controller, missing process, or terminal binding;
- close request for another binding/generation, duplicate terminate, transport EOF without process-exit proof, or incomplete cleanup;
- unsupported older contract version and unknown future required fields, while compatible newer runtime versions remain eligible through negotiation.

### Plain Codex non-regression

Plain Codex continues to launch `codex app-server` directly. It does not create OMX roots, receive OMX control receipts, load an OMX launcher wrapper, or require OMX state. Its native question, attachment, model, history, reconnect, and shutdown tests remain independent. A plain Codex child can never be promoted to OMX because hooks happen to be installed or because its cwd/profile resembles an OMX launch.

Existing previously admitted holders retain their immutable proofs. Introducing this contract changes only new qualified OMX launches; it does not invalidate or rewrite old holder state.

## Side-chat feasibility from current evidence

Current stable Codex foundations support bounded `thread/list`, exact `thread/read`, `thread/resume`, and persistent `thread/fork`, with parent/source metadata. They are sufficient for read-only direct-child inspection, but not for a writable ephemeral side chat.

The upstream TUI source demonstrates a temporary side-chat composition, while attached/saved side-chat identifiers, exact lineage filters, and direct-input flags remain experimental in the inspected protocol. The current evidence does not independently prove all three release requirements:

1. an authoritative ephemeral child bound to one exact parent without masquerading as a persistent ordinary fork;
2. independent writable-input ownership that does not steal or bypass a live parent-owned worker;
3. close/return semantics proving the child is gone or detached as intended and the parent selection/history never changed.

Therefore `/side` and `/btw` remain blocked. Remote Agents must not implement them as ordinary `thread/fork`, model prose, child resume, or a delete-after-use approximation.

The proposed public U-CDX-02 contract is:

```ts
type SideChatStart = Readonly<{
  parentThreadId: string;
  parentGeneration: string;
  lastSettledTurnId: string;
}>;

type SideChatStarted = Readonly<{
  sideChatId: string;
  parentThreadId: string;
  generation: string;
  ephemeral: true;
  canAcceptDirectInput: true;
  parentSelectionUnchanged: true;
}>;

type SideChatClosed = Readonly<{
  sideChatId: string;
  generation: string;
  persisted: false;
  childClosed: true;
  parentSelectionUnchanged: true;
  parentHistoryUnchanged: true;
}>;
```

Start, turn input, interrupt, and close must all require the same server-issued generation. Notifications must identify exact start, turn, and terminal boundaries. Stale parent/child generations, a live parent-owned subagent without direct-input eligibility, or failure to prove non-persistence must refuse the operation.

## Remaining Codex public-contract proposals

These are actionable upstream dependencies, not claims that experimental schemas are supported for production.

### U-CDX-01 — archive and delete closure

Stable today: archive/delete methods and server-owned descendant traversal.

Missing: an atomic complete impact preview and race-safe receipt. Add a stable preview returning an opaque closure revision, exact affected persisted/live/saved-side thread IDs, current generations, and whether any member cannot be closed. Archive/delete accept that revision and an explicit confirmation digest, reject drift, and return authoritative `complete` or bounded `partial` results with exact affected/unaffected IDs. This avoids copying the server's traversal into clients.

### U-CDX-02 — child authority and side chats

Stable today: list/read/resume/fork and parent/source metadata support read-only inspection.

Experimental or unproved: attached/saved side IDs, lineage filters, direct-input eligibility, and ephemeral close/return. Stabilize separate capabilities for `canInspect`, `canSelectForDisplay`, `canBecomeWritable`, and `canAcceptDirectInput`; add the side-chat lifecycle above. Read-only inspection must never imply writable adoption.

### U-CDX-03 — modes, recap, personality, and memory

Stable today: ordinary thread/turn/history primitives can supply bounded source data, but no reviewed summary-only authority envelope exists. Recap needs either a dedicated stable method or a temporary-thread contract that disables tools, MCP, shell, file and memory writes, approval callbacks, inherited goals, and external effects; it returns typed structured output and an exact cleanup receipt.

Experimental today: collaboration-mode listing and `turn/start.collaborationMode`; memory read/status/reset. Stabilize capability discovery, exact effective-mode/read-back events, precedence against model/effort/instructions/approval policy, and scoped memory opt-in/reset authority before release use.

Deprecated or absent today: named personality selection and a stable Daybreak operation. Do not replace either with prose. If baseline applicability requires them, provide a supported replacement with observed state/effect or retain the blocker.

### U-CDX-04 — context transfer and complete export

Stable today: exact `thread/read` with complete turns can support a bounded full-history export when clients reject truncation and stale/wrong-account scope. This portion does not require a new generic RPC.

Missing: an atomic directory/worktree context transition and explicit IDE editor selection. Add a preview/commit transfer contract that binds source thread generation, destination canonical workspace identity, resulting profile/security/model context, queued-work disposition, and rollback/refusal semantics. IDE context must be typed selected/open-file data supplied by an authenticated editor integration, not inferred from cwd.

### U-CDX-05 — profile, account, runtime, and tool effects

Stable today: selected read surfaces and existing native approvals/questions cover only their documented exact scopes.

Experimental today: Apps inventory, background terminal list/terminate/clean, and several feature or memory surfaces. They require explicit stabilization and per-operation ownership; schema presence alone is not availability.

Missing effects should be added as typed domain methods, not a generic RPC or shell escape. Each shared profile/account/runtime mutation needs a preview revision naming the exact affected holders and configuration generation, explicit operator confirmation, a short reservation/revalidation step, authoritative read-back, idempotent receipt, and bounded partial failure. Prior-denial retry must bind one exact denied request and never become a blanket approval or policy elevation.

## Authorization and release gate

This document is the end of authorized local design work. The next steps require separate explicit authorization before any of the following:

- creating or writing an OMX or Codex upstream checkout/fork;
- opening an issue, pull request, or other public artifact;
- adding a dependency, installing a candidate build, or modifying installed software;
- running a real model-backed disposable workflow not already authorized for that exact candidate;
- changing or removing the current OMX admission guard.

After authorization, release requires all of the following:

1. upstream maintainer acceptance of a documented public contract or an explicitly approved maintained fork with the same public guarantees;
2. a released/supported build, installed without downgrading and accepted by capability negotiation rather than an upper-version allowlist;
3. deterministic positive and negative conformance fixtures, including the plain-Codex non-regression matrix;
4. an independently observed disposable genuine OMX launch, explicit native question answer, workflow lifecycle, reconnect, detach/terminate, and exact cleanup;
5. no mutation of existing holders, roots, pointers, trust, or profile configuration;
6. removal of `omx_workflow_launch_unproved` only for launches carrying a fully verified current receipt chain; every other OMX launch continues to fail closed.

If the public contract is declined, absent from a supported release, or fails actual conformance, U-OMX-01 remains open. Local metadata or synthetic fixtures cannot promote it.

## Evidence basis

- `.omx/context/native-codex-feature-parity-continuation-upstream-evidence.md`
- `.omx/context/native-codex-feature-parity-upstream-evidence.md`
- `.omx/plans/prd-native-codex-feature-parity-continuation.md`, WP12 and dependency register
- `.omx/plans/test-spec-native-codex-feature-parity-continuation.md`, P12 and P13-C
- `apps/server/src/adapters/native-omx-hooks.ts`, current guarded admission boundary



## Current RAC release fence

RAC's candidate bridge independently observes the selected launcher tree,
plugin distribution, and admitted Codex executable digest; its host proof
uses kernel boot-qualified process births, exact supervisor/child inode
identity, and the actual profile and rendezvous. A candidate-reported
digest does not establish expected content. The bridge delays public
initialization until its prepared owner record is durable and retains
capability-free terminal cleanup receipts for exact retry and retirement.

These are necessary observations, **not immutable execution authority**.
Pre/post hashing of a mutable JavaScript pathname does not bind the bytes
which Node actually executes (including lazily loaded modules). Production
admission still requires an OS-backed immutable execution handoff for the
complete independently admitted launcher/dependency closure and Codex
executable, plus the qualified host-holder launch and replacement wiring.
The local host supports an unprivileged mount-namespace probe. An actual
disposable `bwrap --ro-bind-data` probe also verified an independent
tmpfs copy inode, exact read-only mount, external `/proc/<pid>/root`
readback, immunity to a subsequent source rewrite, and EROFS on a write
to the copy. The host filesystem's fs-verity enable ioctl returned
EOPNOTSUPP. These are platform capability observations, not a qualified
complete execution closure; no immutable distribution has been installed
or activated. The current
disposable smoke fixture is not evidence that this production requirement
is fulfilled. The genuine OMX launch guard remains unchanged.

The source-only `native-omx-readonly-copy.ts` primitive now opens one
independently admitted canonical artifact by retained descriptor and exact
size/digest, then observes the exact process birth, distinct mount namespace,
read-only detached tmpfs mount, zero-link copy inode, and digest through
the kernel's process-root view. It refuses a mutable read-only bind and
revalidates the visible mount/file and process identities. All five focused
tests passed including the actual local namespace source-rewrite/unlink
and EROFS case. This is only a per-artifact proof, not trusted namespace
creator authority or complete immutable closure of Node, its libraries,
OMX modules/plugins, the RAC holder/bridge, and Codex. Production provider
assembly and holder recovery remain outstanding.
