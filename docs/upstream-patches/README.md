# Reviewed source-only upstream contract patches

**Archived for stock-runtime parity.** The two reviewed `.patch` files are preserved in Git stash commit `6cacae7c300e11def5b0c20d1d89ee20db5b5820` (its untracked-files parent contains the exact listed paths). They were removed from the working tree after verifying both hashes; no other RAC changes were stashed. The qualification below is historical evidence, not stock-runtime support or authorization to apply/install either patch.

These combined patches supersede the preceding source candidates for the
requirements in [the native integration contract](../native-omx-integration-contract.md).
They are independently source-reviewed implementation candidates. The subsequent isolated qualification evidence is recorded below; they are not published, globally installed, deployed, or live-qualified integrations. **Full parity is not
established.** The existing `omx_workflow_launch_unproved` admission guard
must remain in place. No upstream publication, global installation, deployment, or existing live-agent operation was performed. Temporary candidate build dependencies were explicitly authorized for the subsequent qualification pass.
Team and HUD remain excluded; no new product exclusions are implied.

## Artifacts and reproducible bases

| Patch | Upstream base | SHA-256 |
| --- | --- | --- |
| `omx-bd338a5-native-app-server.patch` | `Yeachan-Heo/oh-my-codex@bd338a55dcc332d0bf8076e87863247be47b7b5f` (0.22.42) | `3c0900398bc3f7dbdb10fcc5cee2dfef9e0347ea2d0da89cd8f47a42750f6135` |
| `codex-2d42293-native-contracts.patch` | `openai/codex@2d42293d1d32079068f1e4ed8aa70fdbf146ec01` | `4f71cb978683d20aeaaf67d22a4881d16393cfdff5ac0d05e547225bee13f05c` |

The commits are reproducibility anchors, not version limits. Rebase and
re-review against any later supported candidate. Each patch includes the
previously retained changes and this continuation. Both pass forward
`git apply --cached --check` against a fresh index of each exact base and
reverse `git apply --reverse --check` against the modified checkout.

## Implemented source and remaining gates

| Contract | Retained source implementation | Outstanding source or product contract |
| --- | --- | --- |
| U-OMX-01 | Public fd3 supervised launch/terminate; exact root/session lease and child/config/plugin attestation; private fd4 hook proof and no-model SessionStart/SessionEnd; readiness only after completed owner-attested hook; persistent rendezvous and two-phase exclusive reconnect capability rotation; ordered backlog and unresolved server-request replay; exact admission for manual compact and inline review; optional inherited fd5 IDE provider relay. | Build/package and actual installed lifecycle, workflow, approval/question and reconnect conformance; RAC holder integration. |
| U-CDX-01 | Bounded exact cold closure; current connection/auth creator-bound one-use preview and explicit confirmation; physical/member revision and cross-process membership/writer reservation; preflighted no-clobber archive with partial/unconfirmed receipts; forward-only hard-delete journal with exact physical manifest, durable member tombstones, strict host cleanup and startup recovery before new runtimes/maintenance. | Loaded/live member shutdown proof, mixed-version host ownership attestation, durable archive crash recovery and cross-connection durable delete receipt readback remain open. Unknown/orphan journal reservations refuse startup rather than being released. |
| U-CDX-02 | Distinct inspect/display versus direct-input eligibility and lineage observations; actual pathless nonpersistent side-chat start, generation-bound input/interrupt/close and ordinary mutation denial; exact live subscription and completed replay ownership. | An authoritative writable transition for any supported parent-owned child workflow; no adoption on selection alone. Runtime conformance for side-chat and subscription lifecycle. |
| U-CDX-03 | Stable mode discovery, exact active/settled redacted settings, explicit per-turn overrides, summary-only Recap, paginated memory inventory, SQLite and legacy rollout-backed memory CAS plus owned readback. | Named personality was removed upstream; a real replacement contract is needed if historical baseline is applicable. Daybreak remains behind its existing experimental contract; no broadened access-program activation. Explicit incompatible requests refuse rather than silently converting to ordinary requests. Compiled/runtime mode and memory conformance. |
| U-CDX-04 | Exact same-workspace transfer and independently created, trusted sibling-worktree continuation with verified policy, account, source history, admission marker and new child identity; existing source process/queue preserved. Authenticated private inherited IDE channel with bounded nonce/thread/workspace/revision validation and within-root context; loaded effective-config fingerprint. | Actual trusted host/editor adapter and RAC integration; end-to-end worktree continuation, complete history export and IDE conformance. |
| U-CDX-05 | Exact background-terminal incarnation inventory, reserved selected-set control and idempotent readback; current/last-turn observed Guardian denial acknowledgement with one-use exact event and explicit persistence receipt, without granting action/permission bypass; current-server content-free shared-scope inventory with profile, process, auth and runtime revision. | Complete authoritative cross-holder profile/account/runtime inventory and domain-wide locking/reservation. External/account/settings/profile mutations still unavailable where ownership cannot be proved. Guardian acknowledgement is context only, not a general tool retry or approval grant. |

The OMX proof is scoped to trusted installed software, inherited descriptors,
and the private child channel, not a guarantee against arbitrary modification
of same-user executable dependencies or the host operating system.
Routing markers, confirmations alone, and observed local subscription counts
never grant mutation ownership. Unsupported operations remain refused rather
than represented as successful effects.

## Verification and review

- **OMX:** 19/19 focused model-free tests passed, including persistent
  rendezvous, pending server-request replay, controller-capability rotation,
  stale/concurrent reconnect refusal, failed attachment and ordered replay,
  bounded overflow cleanup, actual fake-child inherited IDE socket, private
  hook proofs and completed readiness. The already-present TypeScript
  compiler and tsx were used with a temporary ES-module transpilation of an
  inert Node fixture; no actual Codex or OMX holder was launched. Syntax
  transpilation of 19 changed TypeScript files, configured Biome lint,
  both plugin hook modules' `node --check` and the plugin mirror check
  passed. Focused strict TypeScript reported no native-app-server diagnostics;
  transitive upstream diagnostics prevent a clean full typecheck with the
  available compiler/dependencies.
- **Codex:** all 128 changed/new Rust files passed formatting/parsing;
  `cargo metadata --manifest-path codex-rs/Cargo.toml --no-deps --offline
  --format-version 1` passed. Source tests were authored, not run with
  Cargo. Dependency resolution, Cargo compilation/tests, generated JSON/
  TypeScript protocol schema regeneration and full conformance remain unrun
  under the source-only 512 MiB limit. The checked-in generated schemas
  remain stale. Formatting and metadata are not proof of compilation or
  runtime behavior.
- **Independent source review:** focused OMX reconnect/ready/IDE review
  approved with zero findings after correction of delivery/rotation and
  replay races. Codex review challenged exact worktree creation/admission,
  configuration fingerprints, manual generation, replay ownership, memory
  CAS, IDE correlation, Guardian acknowledgement, and shared-scope truth.
  Final topology re-review approved with no remaining findings after repair of exact creator/caller admission, manifest and replay races, stale SQLite resurrection, full reservation preflight, no-clobber archive and exact-only board cleanup. A separate in-memory SQLite migration check passed reservation uniqueness, selected insert/update/spawn refusal, terminal row deletion and unrelated-row admission.
- Both patches passed `git diff --check` and forward/reverse applicability
  checks. Combined source checkouts, temporary indices and patches occupied
  189 MiB at retention, below the 512 MiB limit.

During the preceding source-only stage, the disposable upstream source checkouts and temporary test fixtures were removed after retention. Only the two reviewed patches and this evidence
manifest remain. Release gates are compilation/schema generation, focused
Cargo/OMX tests, the remaining owning-component contracts, supported
distribution and RAC integration, and separately authorized disposable
installed conformance before any release or removal of the live launch guard.


## Subsequent isolated qualification — 2026-12-07

An explicitly authorized disposable build workspace supersedes the earlier
source-only validation limit during qualification. The working set is guarded
against the 40 GiB temporary allowance and backing-drive exhaustion; the
retained artifact remains source-only.

**Codex:** official stable/experimental JSON and TypeScript schema exports,
precomputed bundles and generated Python SDK types now regenerate successfully.
The exact official Rust 1.99.1 toolchain and pinned dependencies were used.
Protocol library tests: **345 passed, 0 failed, 1 generator-only test ignored**.
`cargo check --locked -p codex-app-server -p codex-cli --tests` passed after
repairing the observed compiler failures. `cargo build --locked -p codex-cli
--bin codex` linked a disposable CLI successfully. The first executable launch
exposed a host-local dynamic OpenSSL dependency; the isolated static-link
candidate build addresses that without changing host libraries, global
configuration, or the loader-scrubbing boundary.

The reviewed combined Codex patch now includes the regenerated artifacts,
stable dedicated side-chat input/receipt contracts, explicit reasoning-effort
override semantics, exact startup/error and cleanup fixes, and the corrected
workspace-version-only lockfile. The independent review approved the functional
and safety changes; its two formatting findings were corrected before retention.
The patch passes `git diff --check`, forward cached and reverse applicability.
No model-backed runtime result is implied by these checks.


The subsequent isolated static OpenSSL link succeeded without any missing
shared libraries. The executable reported `codex-cli 0.174.0`; SHA-256:
`393dd724d4b06da9554680d8e69309c47df161a7aea0d30533b27ad8b32aaf2a`.
Actual no-model protocol requests passed for initialize/thread start,
collaboration catalog, configuration fingerprint, shared-scope inventory,
and background terminal inventory; IDE returned its explicit provider-unavailable
status. A no-turn thread had no persisted rollout, so memory and topology
could not be qualified and remained refused, with no fabricated readback.
The genuine OMX supervisor reached initialized; its no-turn SessionStart
was refused, with both exact disposable binding and child proven cleaned.
Candidate hooks/list independently reported ten untrusted maintained hooks.
The isolated trust decision and supported separate authentication are
operator gates before actual workflow/model qualification.

**OMX:** the pinned isolated npm build, full TypeScript check, plugin mirror
consistency check, **21/21 native-app-server tests** and **21/21 native hook
protocol tests** pass. The earlier broad native-hook run passed 711/711.
The reviewed source patch adds exact same-thread resume (refuses foreign
threads and every extra override), a public strict FD3 activation request,
durable-before-ack capability rotation, ordered replay and explicit
untrusted-hook refusal. Review findings on exported contract documentation
and negative replay coverage were corrected, and forward/reverse patch
applicability and diff checks pass.

The actual RAC wrapper now independently measures the selected launcher
distribution and plugin contents, proves the Linux boot-qualified supervisor
and app-server process identities, and waits for durable preparation before
forwarding initialization. The final actual untrusted-hook negative fixture
reached initialization, refused the selected thread before ready, removed
its control socket, and left neither disposable supervisor nor app-server
process running. This is expected refusal/cleanup evidence, **not** successful
genuine OMX readiness. The reviewed candidate plugin bundle remains
`sha256:a750b337f38558cff83ff068de621cf9cc0f64594093f277b73340f18105d1b2`.

After explicit operator approval of those exact ten hooks, the actual
native trust write/readback and genuine no-model launch succeeded.
Same-thread resume, durable owner reconnect and exact terminal binding/state
flush passed. The native SessionEnd observer remained false. Source review
identified an independent timeout defect: the generated SessionEnd hook
omitted a timeout, so Codex assigned its one-second default despite the
multi-process observer/delegate/completion path. The reviewed retained patch
now emits Codex's supported three-second maximum, regenerates the mirror
and locks the contract with a regression assertion. An isolated build,
mirror verification and all 21 native hook protocol tests passed. Only
the three related source files changed relative to the previous reviewed
patch; forward/reverse applicability and whitespace checks passed.

The source mirror's new plugin digest is
`sha256:bc710bc26029d9839f08f335284e982824b38d1994f32ec50d2961978c63b608`.
The previously reviewed runtime distribution and disposable profile
remain unchanged. The new digest must receive its own review/approval
before a fresh candidate can run; the timeout hypothesis still requires
an actual SessionEnd-positive smoke.

The original reviewed binary/launcher/plugin combination subsequently
passed an authenticated disposable inference and its private prompt
activation receipt, persisted metadata, exact owner reconnection, and
terminal binding/state flush. The old SessionEnd observer remained false.
The matching newer launcher was built and mirror-verified. The actual
updated disposable plugin cache (including its maintained-cache metadata)
hashes to
`sha256:a47ae674706e9498f2f0ce5f31407db632ff7ffb234ac87086b0071c0ea3238c`.
Reverting only the generated timeout declaration reproduced the original
cache digest exactly. Native metadata identifies the same ten hooks with
changed hashes; new trust approval is independent of the earlier review.

Authenticated plain Codex inference and the model-backed recap/cleanup
and memory compare-and-set/restore passed. Runtime qualification uncovered
two specific paginated-history integration defects: unavailable settled
Plan-mode readback despite a persisted context and terminal event, and
ephemeral side-chat creation refused because the server-owned fork omitted
the required `excludeTurns: true`. The retained source patch repairs both,
using the supported bounded paginated-context store read (exact missing
and explicit operational failures remain distinct) and metadata-only
ephemeral fork hydration. Independent review approved the final changes;
forward/reverse patch applicability and formatting checks passed.
Actual corrected runtime receipts remain separate from build/test evidence.

The statically linked repaired Codex binary proved exact settled Plan-mode
readback before and after resume; a foreign turn remained unavailable.
Both focused settled-readback regressions passed. Side-chat creation
subsequently exposed the local store's exact unmaterialized-rollout
absence, repaired via its existing `is_missing_for_read` predicate.
With that correction the real ephemeral side chat started and completed
its benign model turn. Generation-bound close nevertheless refused
with a lineage-change error, so complete side-chat lifecycle conformance
remains pending.

The third reviewed side-chat repair derives the pathless live child's
public fork lineage from its server-seeded runtime marker, preserving
the existing exact lineage check during close. The regression now
includes a generation-bound child turn, topology read and close with
nonpersistence/unchanged-parent receipts. The final rebuilt static
candidate (SHA-256
`f10d1c8ddce89bef39df147129655bfeb8d1a72345a661880aaa166c42bb9b92`)
subsequently proved actual creation, a real benign child model turn,
and exact generation-bound nonpersistent close with unchanged parent
history and runtime. Persisted Plan-mode readback passed again.

The selected model advertises code-mode-only tools. Building its source
code-mode host failed because the pinned rusty_v8 release asset returned
HTTP 404; no huge V8 source build was started. An exact copy of the
installed official 0.174.0 code-mode helper was qualified inside the
disposable runtime (SHA-256
`97fccc459ee93f9592217edeb50b203165f7a30792d817afbe5759ce159c02b1`).
It successfully produced one harmless managed sleep process. The actual
initial stop receipt was nonterminal/dispatching; the exact same
idempotent operation receipt subsequently proved exit, terminal
completion, and an empty inventory. This is real helper-assisted
conformance, not evidence of a source-built immutable dependency closure.

The operator approved the edited disposable snapshot and the actual RAC
native trust review/commit returned ten trusted hooks. OMX correctly
rejected the stale publication claim from that fixture edit. The actual
supported publisher then materialized a valid isolated cache whose only
byte differences from the approved snapshot are the two publication
markers. Its declaration hashes remain identical. The newly published
digest is
`sha256:3eb708d2ea94cb1df8906125edd333068887450e27d2c9a3f61626e69bc0a106`.
Native preflight and initialization reached the expected changed-trust
refusal and exact cleanup. Following an explicit operator approval for
this exact digest and ten hooks, the actual RAC trust service completed
the selected native write and read back all ten as trusted in the
same isolated profile. No live agent or production configuration changed.
Subsequent readiness failed on the mandatory cache-pin owner discovery:
both private hook stages were accepted, but the renamed verified
app-server executable missed the legacy process-name/depth heuristic,
so the hook exited nonzero. Actual raw launches could instead pin an
unrelated outer process in the disposable cache. SessionEnd observation
remains unresolved. Independent review rejected a suspected shim import
fix because the actual Codex native owner evaluates captured main-wrapper
bytes, not the declared SessionEnd shim. The original reviewed plugin
bytes remain intact, and no unapproved plugin variant was trusted.

The final independently reviewed OMX patch replaces only the native hook's
legacy process-name heuristic with the private launcher-proved app-server
PID and boot-qualified birth. Exact birth is rechecked at managed cache-pin
write and both locked session-state transitions, and mismatches fail the
hook. Legacy callers retain existing behavior; all plugin hook asset bytes
and the approved distribution digest are unchanged. The final source patch
passes forward/reverse applicability, TypeScript compilation, plugin
mirror and focused native tests (**22/22** plus the targeted exact-birth
pin/state/dispatch regressions).

The SessionEnd timing diagnosis was confirmed by private issue/stage
observations and a same-input SHA-256 benchmark: 2,910 ms unoptimized,
69 ms optimized, matching digest. The qualification binary was rebuilt
from byte-identical Codex source using:

```sh
cargo build --locked --offline -p codex-cli --bin codex \
  --config 'profile.dev.package."sha2:0.10.9".opt-level=3'
```

The isolated build uses the previously qualified static OpenSSL selection;
a preliminary dynamic link was rejected by version/loader validation and
was not run as an agent. Final binary SHA-256:
`2d721f7367c959617bf7ba56ac9680aa334c785d4ea76ca09802978c29aca9fd`.
The same three-second timeout and actual spawned-image content proof remain
intact. Final launcher digest:
`sha256:f4e1e7dfaa6990bf5dcf2e35af8878838bbee4421bf931fc0b6b9913eaf7d55c`.
Final disposable no-model and real benign-model operation both proved the
exact owner birth/cache pin, readiness, same-thread resume, reconnect and
SessionEnd observation, terminal child exit, finalization and flush. Actual
model prompt activation and persisted metadata also passed. There has been
no production deployment, live-agent restart, upstream publication or
installed software change; production OMX launch guard remains required.

The actual Plan-mode native blocking question also passed after the
operator explicitly selected Amber using the structured question
interface. The pending callback had no automatic resolution deadline.
The exact answer produced a completed real model turn, followed by the
same persisted thread, reconnect, SessionEnd observation and terminal
state flush. The callback was relayed from the disposable bridge rather
than a deployed RAC browser; no production qualification is implied.
