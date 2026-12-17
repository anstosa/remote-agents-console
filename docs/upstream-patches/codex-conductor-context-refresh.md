# Codex Conductor runtime candidate

**The dedicated Native9 runtime is qualified synthetically.** Production starts
also require the actual sealed installation and current account/policy readback.
The patch does not replace global Codex or change ordinary Pi, Claude or OMX.
The current application smoke/deployment status is recorded below.

## Native contract

The reproducible patch base is `openai/codex` commit
`50c90d2e9294930c2a5ee77eb106498f1e2a096e`. This is not a compatibility ceiling:
admission must discover capabilities on the actual selected runtime.

`thread/start.contextRefreshSource: "rac.console"` opts an exact persistent
thread into a connection-owned refresh contract. Ordinary threads are unchanged.
After a winning manual or foreground automatic compaction:

1. Keep sampling closed and checkpoint the refresh requirement.
2. Send the owning connection `thread/contextRefresh/request` with the exact
   thread, turn, installed window and source binding.
3. Await a generation and an application-context value bounded to 8 KiB, without
   holding history or persistence locks. An optional separate
   `historicalContext: { kind: "untrusted", value }` is bounded to 16 KiB.
4. Replace only the registered current source. Replace the separate fixed
   historical source `rac.conductor.handoff` when supplied; preserve it when
   omitted. Historical output remains untrusted user-context data, never role
   instructions or authorization. Stable instructions, unrelated sources,
   historical rollout records and opaque summaries are not erased.
5. Check rollout append and flush, emit `thread/contextRefresh/applied` bound to
   the request ID and generation, and await its physical transport-write receipt
   before sampling. Manual completion follows this applied receipt.

The window UUID matches model-request `context_window_id`, not the older
`window_id`. Missing, malformed, disconnected or cancelled callbacks leave the
latch closed; they do not invent an extra user message, Turn or budget reset.
"Flush" means existing native checked writes and process-restart visibility,
not a new power-loss `fsync` guarantee.

Registered threads skip speculative background compaction and prompt prewarm,
whose asynchronous sends could race the barrier. Serialized foreground automatic
and manual compaction remain available. Ordinary threads keep both optimizations.

### Cold restoration

The new candidate supports exact **cold**
`thread/resume { threadId, contextRefreshSource: "rac.console" }` over stdio.
It restores the persisted native profile and tool declarations, then requests
current context with `turnId: null, reason: "resume"`. Applied acknowledgement
precedes successful resume. It does not recompact or create a user Turn.

A loaded live thread cannot transfer refresh ownership through resume. A healthy
same-live holder must instead retain its native process and use the separate
observer/controller protocol. Cold selection rejects policy, role, model,
provider, environment and catalog overrides. Old incomplete candidate profiles
refuse restoration. Fork, revert, review, realtime and alternate continuation
paths that could strip the registered owner remain refused.

Protected cold resume reports `restoredDynamicTools` from the catalog actually
adopted by the new native session, including an explicit empty array. RAC compares
the complete declarations and does not credit an echoed request envelope.

### Changing the command sandbox on the same thread

Native9 adds a separate protected cold form. `thread/resume.racSandboxTransition`
names the old and new effective policy digests, the exact replacement holder,
and the restore generation. Those fields are not credentials or permission
overrides. Native accepts them only when they match one host-owned capability
for the same canonical thread, inherited as `CODEX_RAC_SANDBOX_TRANSITION_FD`.
Ordinary protected cold resume continues to require the original effective
permission profile exactly.

The Linux capability is a read-only, size-bounded anonymous memfd sealed
against writes, length changes, and seal changes. Startup consumes the
descriptor and removes its environment selector before it starts workers or
helpers. Native compares the saved and current managed `rac-conductor` profiles
against the two typed profiles in the capability, checks the mandatory private
filesystem boundaries, and compares every remaining persisted profile field
without a policy exception. RAC independently verifies the account, program,
holder, current installed policy, retired predecessor and catalog.

The normal cold callback must return the exact restore generation. Native
appends the checked new context and publishes the usual applied receipt before
it releases sampling. It does not edit the previous checkpoint or replay a
prompt. Linux Native9 reports support in actual cached readback as
`racSandboxTransition: { schema: "rac-codex-sandbox-transition/v1", sealedFd: true }`.
The capability observation does not itself authorize a transition.

### Internal model edits and compaction ordering

The private owner-only `thread/contextRefresh/model/update` requires both model
and effort. It queues in the same Core actor as manual compaction, behind task
registration. A compaction cannot capture an old context and then sample after an
idle-looking concurrent model edit. Canceled queued edits and retired owners do
not publish a new pair. The deterministic race failed before this repair.

Checked persistence precedes handoff to the local Core waiter. A lost waiter
keeps sampling held even after a checked write. This local handoff is **not** a
stdio acknowledgement: RAC must retain an uncertain attempt and verify the
actual pair before releasing work. The primitive does not add public Conductor
model switching.

The native profile is not a RAC admission receipt. RAC must independently bind
full descriptor digests, effective policy, provider/account, process/namespace
birth and the new controller epoch. Native checks alone do not compare every
external domain rule or shell-environment value.

### Existing-account rotation and application egress

Two opt-in startup descriptors support the private runtime view:

- `CODEX_CREDENTIALS_DIRECTORY_FD` supplies only the selected managed file-account
  directory. Native startup consumes the original descriptor and environment
  selector, retaining a close-on-exec capability. Normal locked, atomic native
  refresh updates continue against that same store without copying credentials
  or mounting the ordinary home. Account/user selection is pinned; login,
  logout, unconditional saves and alternative auth fallbacks are refused.
- `CODEX_APPLICATION_EGRESS_FD` supplies a bounded immutable exact-origin ceiling
  shared by the native HTTPS and WebSocket clients. It checks schemes, ports,
  Host authority and redirect hops, intersects managed restrictions, and rejects
  ambient upstream proxies and unchecked alternate paths. HTTPS and WSS require
  separate entries. This is not a kernel all-socket filter or DNS-IP pinning.

The separate experimental **stdio-only** `account/managedRefresh {}` reports
only `committed`, `adoptedOtherWriter`, `noOp`, `unsupported`, `failed` or
`unknown`. Only `committed` attributes a changed access/refresh bearer to this
exact request. It requires the selected inherited managed ChatGPT file store,
current login/workspace authority, the compiled native OAuth issuer/client,
locked checked compare-and-save, file/directory synchronization, and stable
readback. Custom OAuth provenance or environment overrides are refused rather
than silently routed elsewhere. The refresh uses native local OAuth-bootstrap
policy plus the inherited egress ceiling; it does not claim an additional
fetched-cloud network-policy intersection.

Uncertain exchange, persistence, cancellation or response delivery retains a
hold. Ordinary protected refreshes share the in-process directory fence: a
second manager cannot retry the same potentially spent bearer after a canceled
POST. Only a checked write or a synchronized durable successor can settle that
uncertainty. This is not a new cross-process recovery guarantee. Ordinary
`account/read` remains unchanged and is not an attributable rotation receipt.

Neither descriptor grants console, model-command or file-tool authority. Native
commands and Code Mode must not inherit the credential directory, read its FD
aliases or reach the private controller.

## RAC boundaries

The role modules implement separate bounded policy compilation, an empty-root
namespace, sole native owner, authenticated controller epochs, exact kernel
socket-peer observation, callback lifecycle, durable gateway intents, command
Watch policy and a compaction hold journal. Current console context contains only
validated IDs/enums, not report bodies, paths or model-authored descriptions.

A focused handoff is prepared **before** the native compact write using an
isolated, ephemeral, no-tool helper with the same exact model/effort/account.
Its fixed structured result is historical data. Native compaction, historical
replacement and fresh application state are distinct operations. The helper,
journal and gateway are composed into the production lifecycle. The adapter
registry offers Codex; sealed preflight and exact role admission are still
required before retiring a working predecessor.

The holder uses named, private, fingerprinted executable copies retained until
exact namespace retirement. An anonymous `--ro-bind-data` executable appears as
`/runtime/codex (deleted)` through `/proc/self/exe`; Codex then creates a dangling
sandbox-helper alias. Named read-only FD mounts fix that actual startup failure
without disabling project-instruction or sandboxed filesystem checks.

The ordinary line client's `serverRequest/resolved` event is not an
applied-generation receipt. Observer replay never authorizes a tool, refreshed
context response, mutation retry or automatic question answer.

## Rebuildable source and retained artifact

The complete patch reconstructs Native9 tree
`f2dfd73560ec5a058b45ce0365c3807c2c38381c` from the same upstream base:
11,040 source files and modes were independently checked.
Patch SHA-256:
`699a02edb4f2a8e59fa6fac871bfe1d93e9734059e60780b2d86ddcc964b0a44`.

The independent private candidate is version `0.177.4`,
345,115,912 bytes, SHA-256
`13f4ec55b2be0e7501368457d219066b90ebb40c7649425e8b6568fc15c1debc`. The guarded release peaked at
39,554,625,536 bytes, below its 38 GiB scratch cap. Global CLI and
helper bytes were unchanged. The predecessor Native8 remains archived at
`72deeb35d907dce8697d864307f1af8b63a041b8900fe2980efa58e2321ac291`.

## Current verification

The exact Native9 binary passed synthetic unchanged cold resume and both sealed
mode transitions on the same thread, with exact fresh context, byte-preserved old
rollout history, and applied acknowledgement before resume. Ordinary changed
policy, a missing offer, mismatched typed profile, and the wrong callback
generation were refused. The separate 109-tool cached fixture measured the
Native9 Linux capability without an inherited offer or real model sampling.
Standalone precomputed schema fixtures were not regenerated; the capability is
measured by the initialized runtime on its actual protected wire.

Both exact Native8/RAC full-credential-stamp goldens passed, including the
unprimed path. The complete current catalog (109 tools) also passed an actual
native cached readback and the unchanged RAC verifier on the first read: a
393,749-byte snapshot in 21 ms, without model sampling or refresh requests.
Native7 failed this same full-catalog control while its no-tool control passed.
Native8 separates the existing 256 KiB metadata limit from a bounded 1 MiB tool
catalog; complete equality and declaration checks remain mandatory.

Earlier Native7 synthetic checks covered direct and CodeMode confinement,
questions, Watches, manual/inline compaction, cold resume and untrusted historical
context. These remain historical evidence, not rerun Native8 claims.
Shared configuration, Settings, reports, Notes/Schedules and compaction tests
passed. Composed recovery tests cover empty and retained cold history, positive
abandoned-helper recovery, and draining old Watch output before a fresh runner.
Natural exits and unknown dispatch outcomes never create another runner.
Rendered Settings showed Codex and used its Allowed models and effort, with one
PATCH only after Save. This browser check used intercepted APIs, not live writes.

The earlier Native8 application was rebuilt and deployed successfully; Compose
reported healthy and the health route passed. Its isolated **actual-account**
application smoke passed: protected Conductor readiness, the complete 109-tool
catalog, selected model/thread, independent Host confirmation, and exact signed
retirement with both private pool charges released. The narrow command exits 0
for this verified pair but still emits `canEnableConductor: false`: its JSON is
not a production authorization token. It starts no model Turn.

The final minimal parity selection passed 21 tests: seven shared HTTP behaviors,
eight lifecycle/cutover cases, three actual tool/question/reconnect cases, the
shared prompt contract, and paired composed startup success/refusal. The complete
210-case shared StructuredAgents API suite also passed within a 300-test focused
run. Additional focused tests cover exact prior-console retirement and retained
Unix socket accounting; the final sealed module graph linked successfully.
The whole server suite was not rerun; an earlier run retained one unrelated
terminal-color/TTY failure, so this is not a claim of a clean full-suite run.

Pi remains configured; no public adapter cutover was performed. Actual-account
startup is not a claim that this run attributed a real credential rotation or
exercised model inference, compaction or command Watches against that account.
Those behavior and confinement checks use the composed and native synthetic
fixtures described above, rather than issuing unnecessary live effects.

See [acceptance strategy](../codex-conductor-validation.md) for the minimal shared
behavior checks and [paired evidence](codex-conductor-context-refresh-evidence.json)
for exact hashes and explicitly historical prior results. The stock stale-state
counterexample is retained: rejected context-only steering during compaction was
followed by a same-turn sample containing the last accepted stale snapshot, not
loss of an accepted update.
