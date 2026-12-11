# Stock OMX integration — disposable qualification evidence

This is a source/test evidence record, not an activation, workflow-state receipt,
deployment authorization, or stock-provider admission. It addresses the genuine
OMX milestone independently of the deferred generic command-parity rows.

## Scope and isolation

- Stock inputs: Codex CLI **0.174.0** (upstream commit
  `2d42293d1d32079068f1e4ed8aa70fdbf146ec01`), OMX **0.22.42**
  (npm gitHead `bd338a55dcc332d0bf8076e87863247be47b7b5f`).
  The distribution and decision-critical OMX modules were checked against the
  cached official npm tarball; the packaged Codex executable matches its manifest.
  The local shell shim is not used as an OMX owner.
- `scripts/verify-stock-omx-integration.py` starts an independently isolated RAC
  using the real application factory, not the production boot entrypoint. The
  PID, network, mount and IPC namespaces differ from their parent. System,
  dependency and source mounts are read-only; the live home, repository state,
  configuration, credential file and runtime socket roots are masked. The
  private network has no external interface or route.
- The disposable app uses an empty discovery source, disabled adapters, private
  RAC data/holder/workspace, freshly generated authentication credentials, no
  production scheduler, watches, tunnel, conductor or reattachment. A real
  Chromium persistent context authenticates through the rendered login and reads
  the authenticated dashboard: **zero visible agents**. The browser denies
  off-origin requests. This is not evidence of an admitted OMX agent.
- Final qualification run free space: guest 281,261,993,984 bytes, Windows
  backing 60,680,761,344 bytes. All writable file-backed fixture data is
  restricted to a 60 MiB tmpfs (tighter than the approved limits) plus a 16 MiB
  private shared-memory tmpfs; raw RAC log file limit 32 MiB and bounded
  redacted classifier output limit 1 MiB. The sampled aggregate tmpfs peak
  was 31,023,104 bytes (highest measured across the isolated runs:
  39,493,632 bytes), and the kernel ceiling was 79,691,776 bytes.
  11,567,104 allocated fixture file bytes remained for removal at final close
  (including 16,384 evidence bytes); the stdio candidate separately removed
  1,041,625 logical bytes. Before/after identity metadata matched for all 12
  observed shared roots without reading existing-agent records.
  The app's exact close receipt was observed. Raw retained and quarantined
  bytes were zero. This redacted source record is the durable evidence.
- No installs, deployment, actual model calls, changes to trust settings,
  upstream patch application, production connections, or existing-agent
  operations were performed.

Reproduce the isolated preflight:

```sh
python3 scripts/verify-stock-omx-integration.py
```

Reproduce the bounded qualification (actual stdio, source-decisive Unix):

```sh
python3 scripts/verify-stock-omx-integration.py --classify-all
```

The qualification run is explicitly no-model. A failure in an isolation,
prerequisite, process-identity or protocol check is not proof of an upstream
feature's absence unless the failed gate is decisive.

## Stock surface audit

Exact installed-version evidence is supplemented by a current official release
review: [OMX 0.22.50 changelog](https://raw.githubusercontent.com/Yeachan-Heo/oh-my-codex/279582cda61d6849e88d751184b29dd1a19024bc/CHANGELOG.md)
adds lifecycle durability and workflow fixes, but documents no new nonterminal
conversation-owner, callback/rebind, app-server launcher or structured-question
surface. Codex 0.174.0 is still the latest verified stable release; newer alpha
builds do not establish a stable supported contract. This does not impose a
version ceiling: a newer runtime with actual qualifying capabilities can be
tested without changing the acceptance gates.

| Candidate | Installed-stock classification | Decisive evidence |
|---|---|---|
| A — local `omx exec` / resume / fork / inject | Invalidated for full milestone | Codex exec's noninteractive callback handler rejects command/file approvals and native user input, and cancels MCP elicitation. OMX's `dist/exec/followup.js` allows an active exact session's Stop-hook follow-up, not an operator callback or post-exit reconnect. |
| B — remote `omx exec` | Invalidated | Same noninteractive callback handler; remote continuity cannot replace approval/question or genuine OMX owner authority. |
| C-public — other documented entrypoints | No qualifying installed route | `omx api` is a Responses/chat/images gateway; mission/image continuation reduce to exec. Ralplan shell path lacks a model consensus executor, Ultragoal emits model handoff instructions, and state/memory utility MCPs do not own Codex conversations or callbacks. |
| D — RAC-owned composition | Only viable with independent qualifying stock owner | A RAC journal can isolate and preserve an actual owner; it cannot create genuine OMX authority by recording state or labeling a process. |
| E — plain Codex app-server / daemon / proxy | Invalidated standalone; composition depends on C | Typed Codex callbacks and thread lifecycle exist, but do not establish OMX ownership. Daemon/proxy and remote-control do not promise exact callback rebind or finite effect reconciliation; a shared daemon is outside isolation. |
| F — Hermes, Adapt, coordinator, extensions | Invalidated or excluded | Hermes starts detached tmux and falls back to terminal prompt entry (excluded); Adapt explicitly claims no bidirectional control plane. No qualifying documented public extension was found. |
| Q1 — native Codex callback | Technically supported, conditional | Native callback requires an independently proved one-owner, one-native-connection conversation and exact operator response/recovery. |
| Q2 — OMX question coordinator | Invalidated outside tmux on Linux | Installed pure renderer selection returned unsupported for both TTY and piped Linux. [Exact 0.22.50 renderer](https://raw.githubusercontent.com/Yeachan-Heo/oh-my-codex/279582cda61d6849e88d751184b29dd1a19024bc/src/question/renderer.ts) retains that limitation; [question CLI](https://raw.githubusercontent.com/Yeachan-Heo/oh-my-codex/279582cda61d6849e88d751184b29dd1a19024bc/src/cli/question.ts) is not a client callback. Test-only renderer overrides are ineligible. |
| Q3 — supported structured extension | No qualifying documented surface | Generic MCP/prose parsing and private test hooks cannot substitute for genuine operator-only workflow behavior. |

The [official app-server protocol](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
is the positive Codex transport contract. No part of this static audit is an
OMX owner or a runtime admission receipt.

## Direct wrapper: actual no-model stock probes

The compiled invocation is the ordinary launcher, not a private API or alias:

```
omx --direct app-server --listen stdio://
omx --direct app-server --listen unix://<generated-private-path>
```

The exact argument normalization and direct child path remain the same in the
[0.22.50 policy parser](https://github.com/Yeachan-Heo/oh-my-codex/blob/279582cda61d6849e88d751184b29dd1a19024bc/src/cli/index.ts#L844-L877)
and [direct dispatch branch](https://github.com/Yeachan-Heo/oh-my-codex/blob/279582cda61d6849e88d751184b29dd1a19024bc/src/cli/index.ts#L8146-L8153).
The launcher adds its own private lifecycle; it does not call Codex's native
hook implementation at preLaunch.

| Candidate | Actual stock observation | Classification under the reviewed gates |
|---|---|---|
| C-direct-stdio | Real Codex child; unmodified byte-zero stdio initialization passed (270 protocol bytes, expected four result fields). Stock child argv retained the app-server subcommand, stdio listener and wrapper-added model-instructions setting. OMX preLaunch pointer, exact wrapper birth and daily start history correlated. No genuine native SessionStart reconciliation was observed with the fresh untrusted profile. Closing stdin returned 0, exact wrapper SessionEnd history appeared and no observed child births remained. | **Invalidated for the current approved no-turn-before-owner gate**, not for transport. The missing hook reconciliation by itself was a prerequisite blocker, not evidence that the plugin cannot work. Exact Codex source below resolves the timing contradiction even with trust. |
| C-direct-unix | Real child started. The requested fresh path appeared but was not a filesystem socket; the probe refused it rather than following/adopting it. Exact process-group close returned 0. | **Invalidated for the current reviewed Unix path and sole-connection gates.** The endpoint is stock-generated rendezvous symlink by design, not an arbitrary stale or foreign socket. Stock source independently establishes multiple writable clients. |

The first exploratory harness run's missing daily history and process-exec
identity errors were **probe bugs**, not evidence against stock. The wrapper
probe was corrected to use the installed daily lifecycle log convention, wait
for the exact Node executable identity and examine transport before ownership.
A corrected isolated run produced the observations above with no model call.

### Why the missing native owner is decisive

In exact Codex 0.174.0, native SessionStart is invoked inside
[`run_turn`](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn.rs#L347-L438)
and consumes its pending startup source in
[the hook runtime](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/hook_runtime.rs#L127-L198).
Initialization and thread creation do not trigger this hook. The approved C1-S
and S1 gates require genuine owner proof before any thread/turn and prohibit a
hidden bootstrap turn. Even a perfectly trusted stock hook cannot meet that
ordering. Wrapper-start history is not native SessionStart and cannot be
promoted. Direct plain Codex or a RAC journal does not solve that ordering.

### Why Unix is independently different

[Codex's Unix listener implementation](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server-transport/src/transport/unix_socket.rs#L62-L137)
creates a rendezvous symlink to a hashed socket under its protected daemon
directory. That contradicts C1-U's reviewed direct socket/path check. The
[Unix accept loop](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server-transport/src/transport/unix_socket.rs#L139-L236)
uses WebSocket framing over UDS and spawns a handler for each accepted stream;
[the app-server connection registry](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/src/lib.rs#L1140-L1204)
tracks independent initialized connections. Native listener-level exclusive
writable authority is not supplied. A RAC-owned broker with an inaccessible
native endpoint could potentially address exclusive access, but still cannot
move native SessionStart before the first accepted turn.

## A newly identified stock-only alternative (not admitted)

The official Codex contract provides a more promising **conditional**
alternative than patching either upstream immediately. An applicable reviewed
trusted SessionStart hook may return a stop decision:
[SessionStart stop semantics](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/hooks/src/events/session_start.rs#L203-L345).
The core returns before UserPromptSubmit, prompt recording and model sampling;
[an upstream integration test](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/tests/suite/hooks.rs#L1341-L1436)
also verifies the stopped startup prompt does not become later model input.

A RAC-owned, operator-visible activation phase could therefore start an
explicit, always-stopped initialization turn, observe genuine OMX hook
reconciliation, and withhold regular user turns until verified. Its exact
trusted hook effect, failure closure and no-model guarantee would still have
to be proved, followed by question/approval, workflow and finite recovery
conformance. This is a materially different acceptance contract: it permits
a `thread/start` and narrowly scoped `turn/start` before genuine owner proof.
It has **not** been implemented or tested, because the approved plan expressly
prohibits either operation before that proof. No fresh hook trust has been
granted or inferred. The user must decide whether to amend that gate before
any such test.

The existing fail-closed `omx_workflow_launch_unproved` admission remains
mandatory. No provider is selected, no production OMX launch is enabled, and
no parity row is promoted by these observations.

## Validation and disposition

- Actual isolated RAC preflight and stock wrapper classification completed;
  zero `turn/start` requests, zero turn notifications, zero model requests,
  zero operator answers, and no trust/setup mutation. The wrapper's stock
  SessionEnd and stdin-EOF close both passed.
- Stock executable digest:
  `3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f`.
  OMX CLI index digest:
  `fd0726cd34ec52dc9246f2491b69564b77ec8ea26795fca976aef55ddad7536f`.
  Critical files were rehashed after execution. A read-only namespace mount
  plus matching before/after hashes is sufficient for these negative probes;
  it is not an assertion that host-side mutable bytes are race-safe for a
  selected production provider.
- Focused guard, compatibility, admission and parity-ledger regressions:
  39/39 passed. Interim parity verifier: zero structural errors;
  33 implemented/20 partial/9 blocked/1 excluded, unchanged.
- Wrapper offline focused tests: 10/10 passed. Probe source syntax and diff
  whitespace checks passed. No deployment or live-stack test URL is
  appropriate for the disposable-only result.

No stock route qualifies under the reviewed hard gates. The stock-only plan
has reached its exhaustion/decision boundary; the visible, always-stopped
bootstrap design above is the only newly identified remaining direction,
conditional on an explicit change to the pre-turn acceptance gate. The two
reviewed upstream patches remain stashed at
`6cacae7c300e11def5b0c20d1d89ee20db5b5820`. Neither patch was applied.

## Operator-approved initialization-turn amendment

The operator explicitly authorized a visible, always-stopped, no-model
initialization turn, replacing only the reviewed pre-thread/pre-turn native
SessionStart ordering requirement. All other reviewed acceptance criteria,
exclusions, stock-only restrictions, output/callback authority, staging and
storage limits remain unchanged.

The new acceptance sequence is:

1. Launch and initialize the exact unproved private stock stdio owner.
2. Select exactly one freshly started native conversation, still unadmitted.
3. Expose a distinct initialization lifecycle to the operator and submit only
   its fixed activation input; never substitute or pre-answer an operator
   question or confirmation.
4. Observe the actual native OMX SessionStart owner reconciliation and an
   independently approved synchronous stop effect for the exact startup turn.
   Require terminal stopped-turn evidence, no UserPromptSubmit for activation,
   no operator callback, no model request, and no ordinary prompt admission.
5. Only after those gates pass may a candidate enter further qualification;
   this is not production launch admission. Exact normal-turn lifecycle,
   questions/approvals, workflows, recovery and close still need proof.

No previous hook-trust approval transfers to a different hook definition,
plugin digest, or disposable profile. A new candidate hook inventory must be
reviewed against exact native hashes before any trust write. No package
installation, upstream patch, or production configuration change is
authorized.

### Read-only legacy-hook qualification (amended plan)

The private profile uses the nine unchanged, setup-documented stock legacy
native hook declarations. The installed stock renderer
`dist/config/codex-hooks.js` builds those declarations with the exact Node
interpreter and `dist/scripts/codex-native-hook.js`. The plugin publisher and
installed/global setup are not invoked. The only RAC hook is the separately
reviewed [always-stop hook](../scripts/stock-omx-bootstrap-stop.py), enabled
for SessionStart in the private profile. Its final declaration is synchronous,
uses a 10-second execution timeout and has the stock `onFailure:"block"`
effect so a failed stop handler cannot continue to sampling. A failed or
absent initializer still invalidates the activation; no success is inferred
from a stopped aggregate.

The stock non-tmux owner does not populate the tmux-specific
`owner_omx_session_id` alias. Genuine reconciliation must preserve the
canonical wrapper's session ID, launch lineage token, original start time and
root; update its native session ID and process birth; and corroborate that
identity with the exact native thread's `session-owner.json` sidecar and
`session_start_reconciled` lifecycle history. The native hook's ephemeral
producer process is not the owner. These conditions have offline regression
coverage and still require actual trusted native evidence.

The [0.174.0 hook runner](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/hooks/src/engine/dispatcher.rs#L145-L203)
executes applicable synchronous handlers and waits for their completion before
[aggregating effects](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/hooks/src/events/session_start.rs#L185-L215). The two SessionStart commands
can therefore be independently observed; their completion order is not
assumed. The native stop proof must be the stop handler's exact
[native `hook/completed`](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server-protocol/src/protocol/v2/hook.rs#L93-L148)
run status `stopped` tied to the exact SessionStart review source/display order
and run ID, plus successful completion of the separate OMX hook, settlement of
the same turn (which reports native `completed`) with no items, and independent
zero provider requests. It is not merely a completed turn or absent model
output. An ordinary user-source hook trust hash pins the declaration, not every
referenced script byte; the execution-closure review is independently required.

Pinned Codex turn ordering also explains the exact rollout evidence. A stopped
SessionStart [returns before input acceptance](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn.rs#L2893-L2905), while the later
[`run_hooks_and_record_input_entries`](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn.rs#L2990-L3011) call is what can persist the user input. Qualification therefore
requires the source-bound fixed input, exact stopped hook/turn receipt and its
single operator-visible `settled/done` lifecycle marker, but zero persisted
activation or ordinary user messages and zero assistant messages.

The contained product probe initially reached every owner/publication gate but
retained verification returned `retained_native_sidecar_mask_40`; bit `0x40`
is the isolated `started_at` field. The stock session writer constructs a new
native sidecar with canonical `new Date().toISOString()` time unless it is
updating that same sidecar, so the native sidecar time is not the wrapper
pointer's original start time. New RAC owner receipts now retain that exact
canonical native timestamp. Retained and exited verification compare against
the receipt; legacy receipts without the field keep the prior strict
pointer-equality fallback and are never upgraded or adopted from current state.

Stock [handler failure policy](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/hooks/src/events/session_start.rs#L333-L373)
and [TUI trust RPC](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/tui/src/hooks_rpc.rs#L64-L98)
are the exact contracts.

The new `--review-bootstrap` mode ran actual stock OMX and Codex through
the isolated browser-authenticated RAC harness. It performed initialization
and `hooks/list`, but no thread creation, activation turn, ordinary turn,
hook execution or trust write. The provider configuration directs any model
request to a private loopback endpoint that rejects every request without
serving inference; the enclosing namespace has no external network route.
Effective `config/read` confirms the exact loopback provider, no authentication,
no WebSockets and no retries before any thread. This is an independent test
fence, not a production guarantee that an absent or untrusted hook stops.

The exact retained [native hook review](native-omx-bootstrap-hook-review.json)
covers ten untrusted, enabled, user-source command declarations: nine stock
OMX native hooks and one RAC stop hook. It includes native declaration hashes,
the installed stock distribution and dependency-tree hashes, the exact
executable hashes and the exact RAC stop script hash. Independent disposable
profiles reproduced the same normalized inventory and digest:

```
sha256:2fe79c338aad3177e33e389bdcde1aff74467d9f13686e7bf51a0561d5b88646
```

Two final hardened read-only reviews (including exact native source/order,
bounded fail-closed stop declaration, effective provider fence and post-close
execution-closure recheck) returned this digest. Earlier review drafts were
superseded before any approval; they are explicitly recorded as unapproved
in the current artifact. Each profile was disposed; no raw data or quarantine
was retained, all twelve shared-root identities matched before/after, and
all visible dashboard agent counts were zero. The final run measured a
34,852,864-byte aggregate tmpfs peak beneath the 79,691,776-byte ceiling.
Guest/backing free space exceeded 1 GiB. Zero local provider attempts were
observed. Profile normalization replaces only the exact generated private
profile prefix; native hashes, event, group/handler key, command, matcher
and state are identical, not normalized away. The three tracked legacy
hook-review receipts publish a projection with SHA-256 hashes in place of raw
command paths. Their historical review digests still bind the entire original
inventory, including exact commands and native trust hashes. A verifier matches
both the fresh raw digest and its projection; a relocated or changed inventory
does not inherit approval and needs a separately reviewed, explicitly approved
receipt. Keep fresh raw review output outside Git.

No trust write or actual activation turn is enabled by the read-only
review command. The exact trust edit and readback checks are currently pure
source/test functions. The next actual operation requires explicit operator
approval for this digest within a newly regenerated, isolated disposable
profile, followed by exact live revalidation and native trust readback.
The previous patched-plugin trust approval does not transfer.

Reproduce the read-only review:

```sh
python3 -B scripts/verify-stock-omx-integration.py --review-bootstrap
```

The execution-closure digests and read-only namespace give review evidence;
they do not by themselves prove a race-safe selected production-provider
closure. Genuine owner, first explicit prompt, question/approval, workflow,
finite recovery and other acceptance gates remain open.

The final reviewed offline gate deliberately rejects synthetic
`continue:false` receipts, mismatched native hook run IDs/source/display order,
a failed OMX initializer, nonempty native turn items, unmeasured or positive
provider requests, duplicate/cross-thread evidence, operator callbacks and
ordinary prompt admission. The proof helper requires the actual native
`hook/started` and `hook/completed` notifications and actual terminal
`turn/completed`; fixture unit tests are only regression evidence. The 26
focused bootstrap tests and 10 prior wrapper tests pass, and interim parity
validation remains unchanged.

### Actual approved initialization-turn attempt

The operator explicitly approved the exact hardened ten-hook review digest
`sha256:2fe79c338aad3177e33e389bdcde1aff74467d9f13686e7bf51a0561d5b88646`
for the freshly regenerated disposable profile. The actual isolated run
performed **one** native trust write for those exact rows, required its private
config acknowledgement, read back all ten as trusted, selected one fresh root
thread on the reject-only provider, and submitted one explicitly announced
initialization turn. The supervisor emitted and flushed the visible startup
notice before the trust/turn and the helper validated its exact scope receipt.

[Actual redacted receipt](native-omx-bootstrap-activation-receipt.json):

- Native thread/start and turn/start requests: one each.
- OMX SessionStart hook: native `running` → `completed`.
- Reviewed stop hook: native `running` → `stopped`.
- Native turn: `inProgress` → `completed`, zero items.
- Reject-only provider attempts: zero. Ordinary prompt admissions and
  operator answers: none observed.
- Exact wrapper SessionEnd, process exit and post-baseline private PID
  census passed; zero remaining descendants. Browser dashboard was empty,
  all twelve shared-root identities matched, and the private fixture was
  removed. Aggregate tmpfs sampled peak 34,254,848 bytes; kernel ceiling
  79,691,776 bytes; no raw retention or quarantine.

The collector initially classified the native `warning` notification
between thread/start and turn/started as an unreviewed event and stopped
qualification before reading the exact native owner sidecar. This was
**a probe-evidence gap, not a stock transport or hook failure**. The actual
hook/turn observations do not alone establish the independently required
owner identity. No selected provider is admitted.

Exact pinned [warning schema](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server-protocol/src/protocol/v2/notification.rs#L25-L33)
and [thread-scoped warning delivery](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/src/bespoke_event_handling.rs#L287-L294)
establish a typed pre-turn diagnostic class. Codex may emit
[model/startup warnings before submitting the core task](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn_input.rs#L563-L595).
The original warning prose was not retained, so the exact consumed message
cannot be asserted retroactively. A separate untrusted, no-turn disposable
diagnostic used the **same** profile template and exact provider/model
readback. All pages of native `model/list` (including hidden models) showed
neither an exact nor prefix catalogue match for the fixed fixture model.
One fresh empty thread started with that exact model and emitted no startup
warnings; zero provider attempts, trust writes and turns occurred. The
[pinned synthetic-model warning](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn_context.rs#L1518-L1530)
is emitted before task start, and the [stock model resolver](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/models-manager/src/manager.rs#L1161-L1227)
uses exact/prefix metadata before synthetic fallback. This supplies a
specific source-backed explanation consistent with the observed warning
order, rather than pretending to know the discarded message.
The list is still [filtered by authentication](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/protocol/src/openai_models.rs#L1167-L1176);
absence there alone cannot prove absence from the metadata catalogue. The
[pinned bundled catalogue](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/models-manager/models.json)
has no matching fixture prefix, and the fixed private provider has no
catalogue URL, so [the default bundled manager applies](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/model-provider/src/provider.rs#L725-L750).

The collector now allows at most one exact source-format fixture-model
metadata fallback warning, only for the exact audited Codex executable,
with no listed prefix and the exact selected fixture model. Other native
bytes do not inherit this warning classification.
It must be the same-thread, no-callback, typed pre-turn notification. Its
prose is never evidence or retained; a stable diagnostic class and digest
are recorded. Arbitrary well-formed, post-start, foreign, malformed or
callback-bearing warnings remain refused. The independent native
pointer/sidecar/history observation is collected before the diagnostic
receipt gate so a later collector gap cannot erase native ownership evidence.
The explicit untrusted diagnostic is reproducible using
`--diagnose-bootstrap-warning` and disposed cleanly without trust or turns.

The reviewed hook declarations, native hashes, stopper bytes and review
digest are unchanged. Warning classification, exact stop scope validation,
notice mismatch and post-baseline survivor refusal have new offline
regression coverage (39 bootstrap tests, 10 wrapper tests). The initial
approved scope has been destroyed; no trust is transferred to another
profile by this record. Further actual validation needs a newly authorized
regenerated disposable scope. Production, existing agents, installed
packages and archived patches remain untouched.

## Amended-gate exhaustion: cold Resume and Fork

The visible no-model startup succeeded at the hook/turn level for an empty
New conversation. This supersedes the original pre-turn timing objection
for that case, not the other hard gates. The actual owner-sidecar observation
remains missing; the corrected collector has offline coverage only. A repeat
of New would not resolve the following independent full-lineage conflict.

**Scope of the contradiction:** the exact installed Codex 0.174.0 executable
with SHA-256 `3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f`,
upstream commit `2d42293d1d32079068f1e4ed8aa70fdbf146ec01`, used by the
reviewed stock OMX wrapper. This is a source-based negative, not a claim of
having attempted inference or run an actual restored-history turn.

1. [The native regular turn](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn.rs#L248-L314)
   executes pre-sampling compaction **before** its
   [SessionStart hook](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn.rs#L380-L385).
   A restored Resume/Fork conversation is not necessarily empty. The
   [pre-turn trigger](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn.rs#L1722-L1751)
   can compact its existing context, including on a
   [compaction compatibility hash change or model downshift](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn.rs#L1753-L1843).
   Normal local and remote compaction may use the provider before the
   initializer or its stopper runs. The empty-New receipt does not bound
   this behavior for an arbitrary valid persisted conversation.
2. Rejecting all provider requests is an effective experimental fence, not
   a successful production initialization contract. A required failed
   pre-compaction returns before SessionStart; the error branch can record
   input as well. A preceding PreCompact hook that stops is an abort, not a
   skip-and-continue primitive ([local](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/compact.rs#L190-L204),
   [remote](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/compact_remote_v2.rs#L198-L212)).
   Allowing actual compaction inference before owner proof instead breaks
   the no-model requirement. A fabricated provider response is ineligible.
3. Increasing only a compaction threshold cannot remove the independent
   [full context-window cap](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/context_window.rs#L51-L102)
   or the hash-change path. Temporary session-wide provider/window settings
   followed by native config reload are not a supported reversible per-turn
   switch: the [runtime refresh resolver](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/config/runtime_refresh.rs#L146-L223)
   copies the current configuration and refreshes selected operational
   settings, not the provider or model window/compaction settings. Changing
   normal context or provider semantics persistently is not parity. The
   native turn-start contract has no public one-turn compaction-disable or
   model-provider override. The [model override resolver](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/models-manager/src/model_info.rs#L17-L29)
   also clamps the requested context window to the catalogue maximum when
   supplied. Replacing a real model's metadata with fabricated enlarged
   limits via the [startup-only catalogue override](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/config.schema.json#L1590-L1597)
   would change the exact model contract and require replacement of the
   owner to restore it, repeating the same cold initialization problem.
4. The [TokenBudget alternative](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/compact_token_budget.rs#L25-L65)
   replaces provider summarization with a fresh context window. It records a
   compaction lifecycle and mutates restored context, rather than producing
   an empty always-stopped initialization; it is not a semantics-preserving
   substitute. Private prediction extensions, synthetic summaries, temporary
   truncation and precompaction before genuine owner proof are ineligible.
5. A RAC holder preserving one connection can help controller reattachment,
   but cannot solve a cold Resume, a distinct Fork, or recovery requiring a
   new native owner. A startup turn on a different empty conversation cannot
   establish authority for the selected restored conversation. Neither a
   wrapper pointer nor a RAC journal can confer that authority. These
   failures apply to each transport using that native lifecycle, including
   a single-client proxy or broker around it.

### Final candidate disposition under the amended gate

| Route | Disposition for the full reviewed milestone |
|---|---|
| C-direct-stdio, visible stopped New | `blocked-on-named-evidence` for the independent New owner sidecar only; native stop and zero provider requests observed. |
| C-direct-stdio, full lineage | `invalidated` by the restored-history ordering contradiction above (S1 and L2/L3). |
| C-direct-unix | `invalidated` by the independently reviewed listener/path and writer contract, also the same full-lineage contradiction. |
| A/B — local/remote exec | `invalidated` by the noninteractive stock input/approval contract. |
| C-public / D — alternative stock entrypoint or RAC composition | No independent qualifying owner surface found; compositions of the audited direct lifecycle inherit the full-lineage contradiction. |
| E — plain app-server/daemon/proxy | `invalidated` standalone by missing OMX owner proof; a direct-wrapper composition inherits the restored-history contradiction. |
| F — coordinator/Hermes/adapt/extensions | Prior source negatives and exclusions unchanged. |
| Q1 / Q2 / Q3 | Native callbacks remain conditional on an independently qualified owner; coordinator/extension negatives unchanged. No actual operator callback was attempted or answered. |

No stock candidate is selected. This completes the plan's defined negative
outcome without pretending that a feature has been implemented or that future
stock releases cannot qualify. The minimum missing Codex capability for this
direct-wrapper route is supported, exact-conversation SessionStart/owner
activation before any pre-compaction, normal input recording or provider
inference, or an explicitly scoped native activation operation that guarantees
the same no-model/no-compaction effect without changing subsequent thread
semantics. Genuine OMX reconciliation and all remaining workflow, question,
approval, exact ownership and finite recovery acceptance tests would still
be required on a route supplying that capability. This source finding is not
proof that no other upstream change will be needed.

The already reviewed upstream patches remain archived and unapplied at
`6cacae7c300e11def5b0c20d1d89ee20db5b5820`. No new provider wiring or
admission was added. The existing `omx_workflow_launch_unproved` guard stays
in force and the command ledger remains 33 implemented / 20 partial / 9
blocked / 1 excluded, with zero interim structural errors. Verification:
39 bootstrap and 10 wrapper tests passed; targeted Ruff and diff whitespace
checks passed. No additional trust write, model request, production mutation,
installation, or deployment was needed to establish the negative result.

## Operator-accepted native-compaction exception (reopened qualification)

The operator accepted the initialization trade-off discussed above and asked
to complete deployment readiness before re-enabling OMX in RAC. Replace only
the absolute zero-model/empty-turn condition for a restored conversation: its
visible activation may run **ordinary native Codex compaction** of that
conversation's existing history, under its real selected provider and model.
Normal native compaction need not be simulated, forced, suppressed, or
replaced. Before a normal user prompt is admitted, require exact genuine
SessionStart reconciliation, the separate reviewed startup stop effect,
settlement, and the same selected conversation. Any initialization failure
keeps the launch unadmitted. No ordinary generation, tool execution, operator
callback, synthetic answer, trust bypass, or guessed owner is permitted as a
substitute for this evidence. A fresh New test still requires zero inference.

This reopens C-direct-stdio and the RAC-owned holder composition for
qualification; it does not select either or convert earlier negative evidence
into a positive admission. Existing exclusions, exact native lineage and
finite recovery, question/approval authority, storage/isolation constraints,
and deferred parity dispositions remain binding. Before provider wiring,
obtain the previously missing actual New owner proof. Subsequently qualify
the real selected provider, conditional restored-history compaction, genuine
workflow/input behavior and finite recovery in disposable scopes. A fresh
trust grant is still required; the earlier expressly single-profile grant
has been consumed.

The next untrusted read-only review reproduced the exact digest
`sha256:2fe79c338aad3177e33e389bdcde1aff74467d9f13686e7bf51a0561d5b88646`
with all ten declarations still untrusted. No thread, turn, trust write, or
provider request occurred; all twelve shared-root identities remained
unchanged. Peak private tmpfs use was 30,806,016 bytes; the fixture was
removed and no evidence/quarantine bytes retained. Both TypeScript projects
typechecked, 307 focused RAC launch, holder, protocol, admission and parity
regression tests passed, and the interim ledger again reported zero
structural errors. This review confirms that the next actual owner proof can
use the same hook set, but it does not grant permission to trust it.

### RAC readiness wiring after actual owner qualification

Prefer the generic persistent holder and existing `codex-agent` client over
the archived-patch-specific `native-omx-host-bridge` contract. The source
mapping is:

- `native-codex-launch.ts` / `native-codex-host-evidence.ts`: fixed stock
  wrapper invocation, exact descendant proof and private RAC-owned OMX
  runtime root; keep the native Codex settings and explicit hook-trust gate.
- `codex-agent.ts`: after selecting the exact native conversation, settle
  the initialization turn and verify the actual native owner before the
  launch report. Only then permit existing native prompt, attachment, input
  and approval handling.
- `structured-agents.ts`: persist a separate versioned stock-owner receipt
  before exposing the live selection; never adopt the historical patched
  holder receipt as stock proof. Reattach to the exact surviving holder,
  not a replacement native connection masquerading as the old request.
- Preserve one exact selected thread per OMX wrapper. Cold Resume must
  demonstrate genuine workflow lineage across owner replacement. Fork must
  keep the source under its old writer and establish the returned child's
  separate owner; do not simply switch the existing client in place.
  Stock per-agent state-root isolation is a candidate for preventing shared
  canonical-pointer collisions, not evidence that lineage has been restored.

Do not remove the global default refusal until the selected stock route
passes these gates and genuine workflow/question/recovery conformance.

### Actual owner proof and separate-wrapper lineage qualification

The operator authorized repeated regenerations of the same exact ten-hook
review digest for the remaining disposable qualification work. A changed
review still requires separate explicit approval.

The corrected [actual New receipt](native-omx-bootstrap-owner-proved-receipt.json)
now proves the exact stock native owner: canonical pointer retained the
wrapper lineage, its selected native ID/PID matched, the native sidecar
matched the child process and thread, and exactly one reconciliation event
was observed in lifecycle history. The synchronous stock initializer
completed, the reviewed stopper stopped, the native turn settled empty,
and the independently measured provider received zero requests. No ordinary
prompt or operator callback was admitted. The fixture was removed cleanly,
all twelve shared-root identities were unchanged, and the peak private
tmpfs usage was 35,303,424 bytes. The earlier collector gap is resolved.

The same digest also passed the [disposable no-model restored-lineage probe](native-omx-stock-lineage-receipt.json).
The source wrapper stayed alive while a different root created an exact
native fork. Stock fork creation loads its new child on the creator's
native process; trying to resume it in a second process without retiring
the creator was actually refused as an active writer. The qualifying
sequence instead creates the fork from the distinct root, settles and
retires that creator's process, then resumes the server-returned child ID
in a replacement wrapper on the same child root. Its genuine SessionStart
owner proof passed. Independently, the original source was later closed
and cold-resumed under its own private root with an exact new owner proof.
These tests made zero provider requests, left no private descendants and
retained no disposable fixture. They qualify the stock owner/lineage path,
not real model behavior or deployment admission.

An additional identical-digest [actual source cross-check](native-omx-stock-lineage-source-crosscheck-receipt.json)
ran the new TypeScript owner verifier itself against the private stock
wrapper's before/after files, lifecycle history and actual process births.
All three stock New, distinct Fork and cold Resume owner checks passed.
The source module and probe are separately hashed in the receipt. No
inference, ordinary prompt admission or operator answer occurred, and the
fixture and its process tree were removed. This is stronger than the
standalone fixture-shaped unit tests, but is not a full RAC provider smoke.

RAC source now has a typed stock activation receipt gate, restored-only
native compaction classification, verified separate-wrapper fork creation
and retirement boundary, and bounded host owner-evidence capture. The
normal client remains gated while the stock owner is being proved; in-place
thread replacement is not treated as a valid OMX handoff. The existing
plain-Codex path and unproved-OMX default refusal remain in force while the
remaining provider, operator callback, workflow and recovery evidence is
being prepared.

### Reviewed real-provider qualification boundary (untrusted)

The next actual conformance run needs a fresh private device-authenticated
OpenAI/ChatGPT profile; the approved reject-only provider cannot execute
normal workflow turns or actual operator callbacks. The native review now
advertises `gpt-5.5` exactly and confirms that
`default_mode_request_user_input` is enabled. The same ten hook declaration
hashes and executable closure reproduced unchanged, but the reviewed model,
provider and intended execution scope changed, so the composite review
digest is new:

`sha256:86e8161b3776919e0932768c2ea2fb339695dbb14de5b38b972b6c835e4585c2`

The [untrusted review projection](native-omx-stock-real-provider-review.json)
binds fresh device authentication (no existing credentials), an exact
bounded TLS relay for `auth.openai.com:443` and `chatgpt.com:443` only,
no direct network or payload logging, and a closed model endpoint during
fresh New owner activation. Only after actual owner proof may normal
interactive model turns run; previously proved restored lineage may use
normal native compaction under the operator's amendment. The review itself
ran with no network egress, no credentials, no threads, no turns and no trust
write. The relay has offline tests for destination and private-address
refusal, transfer bounds and exact local cleanup; no outbound connection
was tested or granted by those tests. The policy and new digest require the
operator's explicit approval before actual authenticated qualification.

The completed source slices are disarmed behind the existing admission
guard: native stock launch specification and descendant inspection,
root-independent metadata identity, stock owner/activation and fork
retirement evidence, durable conversation-root CAS mapping, and typed host
capture. The product runtime must still compose these with the actual
operator-authorized stock callback/workflow/recovery qualification before
enabling launches. No historical patched receipt or isolated New receipt
alone authorizes production admission.

### Actual private device-login qualification attempts

The operator approved the exact real-provider review above for identical
regenerations. The initial native device-code attempt reached stock
`account/login/start` but encountered a notification-race defect, repaired
without changing the reviewed configuration. Three subsequent attempts
issued fresh codes; two were reported browser-completed by the operator.
Native completion nevertheless reported failure. The instrumented attempt retained
only the fixed failure classification, not the native error payload.
The host relay observed four successful authentication CONNECTs, no
refused authentication CONNECTs, zero allowed model CONNECTs, five model
CONNECTs refused before owner proof, two other refused CONNECTs, 79,781
aggregate encrypted bytes and peak three concurrent connections. The
owner gate was not attempted and no model request was admitted. All
private processes and temporary state, including credentials, were removed;
all twelve shared-root identities were unchanged. This evidence does not
establish successful authentication or model behavior.

The source-side stock provider now has opted-in exact-holder retirement
control and store-owned retirement proof persistence. Cold Resume only
consumes a verified proof for the exact archived owner generation.
The fork creator uses its own pre-launch process identity, not a fabricated
native owner receipt. Metadata-only stock probes use the same exact graceful
retirement path. These paths remain disabled in the default product runtime
pending actual authenticated qualification and full recovery checks.

The same reviewed policy permits proving ownership before device auth.
An owner-first attempt initially exposed a missing supervisor visibility
receipt in the real-provider route; the route now emits the same approved
notice before any turn. The next actual stock OpenAI-profile attempt
observed native SessionStart order 4 completed, order 5 stopped, a completed
zero-item turn, exact state reconciliation and idle readback. The relay
transferred zero bytes, admitted no auth or model CONNECT, and did not
open its owner gate. The remaining strict verifier refusal was a warning
emitted before the visible turn. Pinned Codex source renders an advisory
for the explicitly enabled `default_mode_request_user_input` feature;
its private configuration path makes the warning hash profile-specific.
The warning verifier is being restricted to that exact source-rendered
advisory, with no configuration suppression or broad warning allowance.

The subsequent owner-first run passed the actual pinned native owner and
source verification under the unchanged real-provider digest. It matched
the exact source-rendered under-development advisory, read back ten
trusted hooks, and opened the one-use supervisor model gate. Owner
receipt SHA-256 was `40add238c9423aa933da8e27c0e8be50c90ddbe95a958b9c20eccd54ea886679`;
the gate receipt was
`c7e87efd56b433b0c96a57cbd37b17270327bcc363b9110872e844097dda0261`.
The private native file credential store created a regular owner-only
`auth.json` (coarse 8 KiB size bucket) after the operator completed the
device step. The verifier then refused a native MCP startup-status
notification during login; it did not establish the final native login
completion or a real question turn. Relay evidence was four successful
authentication CONNECTs, two permitted model-host CONNECTs **after** owner
proof, one model-host CONNECT refused before proof, three other refused
CONNECTs, 71,938 aggregate transferred bytes, and peak three connections.
The owner gate opened exactly once. The fixture, credentials and all
private processes were removed; all twelve shared-root identities were
unchanged. No operator answer or ordinary question turn was admitted.

A later identical owner-first run reached successful native device-login
completion, a private authenticated account read, trusted-hook readback,
exact retained owner reproof and an ordinary native `turn/start`. It
observed the terminal turn notification but no native question callback.
The then-current verifier checked callback presence before terminal status
and did not preserve the terminal outcome, so this does **not** prove model
inference succeeded or that the default-mode question tool was unavailable.
The relay reported eight permitted model-host CONNECTs after owner proof,
1,075,028 aggregate encrypted bytes and peak four connections. No model
host was admitted before owner proof. The fixture removed its credentials
and all descendants; all twelve shared-root identities were unchanged.

The next identical real-provider run positively observed matching native
login completion and authenticated `account/read` (`type: chatgpt`,
`requiresOpenaiAuth: true`). It then refused the approved `gpt-5.5` model
at the authenticated catalog gate. The original single-page catalog
validator did not distinguish pagination, duplicate identities or actual
model absence; it cannot establish which occurred. The verifier now
collects complete bounded native catalog identity evidence, and refuses
any model substitution. A fresh authenticated run is needed to establish
whether the exact approved model is actually available. Pinned stock
Codex source also establishes that Default-mode questions are nonblocking,
whereas Plan-mode questions are blocking; qualification of the indefinite
operator-wait contract therefore uses the native advertised Plan preset,
without changing the approved model or profile configuration.

The subsequent exact-selector Plan test resolved the ambiguity. The
authenticated catalog had twelve rows, no `gpt-5.5` row (including hidden
models), and `gpt-6.2-sol` as its visible default. The exact approved
`gpt-5.5` Plan turn executed its genuine OMX UserPromptSubmit hook and
completed its user-message item, then failed before model output or a
question callback. Its native error SHA-256 equals the fixed provider
message rejecting `gpt-5.5` for a ChatGPT account. The [redacted actual
catalog receipt](native-omx-stock-real-model-catalog-receipt.json) binds
that evidence, exact owner, gate, cleanup and prior review digest.

A new **read-only and untrusted** [replacement review](native-omx-stock-real-provider-gpt-6-2-sol-review.json)
selects the observed authenticated native default `gpt-6.2-sol` and binds
its observed catalog receipt. It reproduced the same ten hook declarations,
hashes and all executable closure assets, the same bounded network scope,
and advertised the new model even in the fresh unauthenticated catalog.
The only expanded execution scope is the replacement exact model;
provider fallback is explicitly disabled, and native Plan is the blocking
qualification mode. The review made zero trust writes, credential imports,
thread starts, turns or network/model requests. Its exact digest is
`sha256:382a36ee7e3cd8ce5f18880406d61a4d2e4d8b16f7636f7a53fe3b1432a4bbe4`.
The fixture and all descendants were removed, and all twelve shared root
identities remained unchanged. Actual replacement qualification is
disarmed pending fresh explicit operator approval of that digest.

### Actual real-provider native question — passed

The operator explicitly approved the replacement digest above. Its first
actual regenerated profile proved the genuine stopped OMX New owner,
read back all ten trusted hooks, opened the one-use model gate and
completed fresh native device authentication. The exact approved
`gpt-6.2-sol` model was advertised after authentication; the selected
native Plan turn produced a blocking `item/tool/requestUserInput` callback.
The operator explicitly chose Alpha; the runner bound the response to the
exact observed request, thread, turn and item. The actual native turn
completed with one agent-message item, genuine UserPromptSubmit and Stop
hook completions, no terminal error and one operator answer. The
[redacted real qualification receipt](native-omx-stock-real-provider-question-receipt.json)
records those results. Its SHA-256 is
`0225f6994a3328afc4d5e38cccf2af45d2737f9d7099448d453a1b2dccbb8e1d`.
The relay accepted four auth and eight post-owner model-host CONNECTs,
refused the pre-owner model-host attempt, transferred 878,165 aggregate
bytes, and stayed below the eight-connection and 64 MiB ceilings. Peak
private tmpfs was 30,937,088 bytes. The exact wrapper shut down via stdin
EOF, stock SessionEnd completed, all private descendants/credentials/raw
fixture data were removed, and all twelve shared-root identities remained
unchanged. This qualifies an actual stock wrapper/native Plan question
round trip, not yet the product browser path, all actual workflow/approval
cases, or finite crash-recovery closure. No production admission has been
promoted.

### Disposable product plugin review (no model, no trust)

Two independently regenerated private stock-plugin profiles were inspected with
actual app-server RPC. Both reported one enabled local OMX plugin, nine stock
plugin hooks plus the RAC SessionStart stopper, all ten untrusted, and the
native question feature. All 22 non-Team OMX skills resolved to the exact
private materialized cache; the six additional skills were native bundled
skills. The seventeen generated non-Team role TOMLs all pin `gpt-6.2-sol`.
No credential, model request, thread, turn or trust mutation was performed.
Both wrappers closed by stdin EOF with SessionEnd and no remaining private
post-baseline processes; both fixtures were removed and all 12 shared root
identities remained unchanged. Peak sampled tmpfs usage was 37,048,320 bytes.

The fixed disposable coordinate preserves the stopper's exact declaration
hash. Nevertheless the native plugin hook hashes changed across fresh stock
cache materializations: the second component is a complete bundle fingerprint,
including the stock cache's generated `.omx-managed` and `.omx-complete`
publication markers. This is confirmed by the exact audited Codex source
([plugin fingerprint input](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/hooks/src/engine/plugin_fingerprint.rs)).
The fixture reviewer independently recomputed the full native fingerprint over
all actual files and matched the native composite hash for every plugin row in
both runs. The stable execution/content closure, declaration hashes, exact
model and role config, fixed coordinate, and stock publication-marker rule
produced the same proposed review manifest digest:

`sha256:af5135649d9abd5567204b8e58d64df370ceec815578bac8939d80fde95a1a5f`

The proposed new profile/rule is **not authorized by the earlier legacy-hook
review**. Explicit approval of this manifest and regeneration rule is required
before any product profile trust write, real authentication or model request.
Every actual trust write must use the fresh unmodified native hash, with the
independent full bundle cross-check and unchanged reviewed content; the stable
manifest is not a substitute native trust value. The redacted reviewed
manifest and actual per-generation hashes are in
`docs/native-omx-stock-product-profile-review.json`. Any changed execution
asset, declaration, model, profile policy or scope requires new approval.
Actual product workflow turns, rendered product route, approvals and finite
hard-crash recovery have not yet passed qualification. Production admission
remains disabled. No existing agent or production runtime was changed.

Operator explicitly approved the `af513564...` manifest and fresh
per-generation native bundle hash cross-check rule in the subsequent
qualification turn. The closed activation parser retains that exact digest;
this does not authorize any changed profile or a production operation.

### Actual compiled product H1 preflight

`--check-product-harness` completed successfully. A freshly compiled RAC
product selected only the stock OMX provider, the real rendered web login
succeeded, and the authenticated product hook-review route returned ten
selectable untrusted hooks (nine plugin, one sessionFlags stopper). No trust,
thread, turn, authentication credential or model authority was exercised.
The actual metadata wrapper closed by the product's exact graceful retirement
path. The product reported zero remaining agent records and processes, then
closed its listener and exact private tmux server. The outer fixture removed
all state and observed unchanged identities for all twelve shared roots.
Peak sampled tmpfs usage was 92,725,248 bytes, below the approved ceiling.
Evidence: `docs/native-omx-stock-product-harness-receipt.json` (SHA-256
`70973a6de343f9d8e5cd5243c247c3fa21bff5ef9719a70afbbf136848d898fc`).

The real H1 route exposed and repaired a Unix-domain socket path length bug:
long stock metadata pane labels now retain exact routing identity while their
socket uses a bounded random basename. The stock wrapper's startup race is
bounded by retry of the immutable wrapper's known startup topology gaps only.
Direct OMX adds a child-only `OMX_TMUX_HUD_OWNER=1` marker even without tmux;
source and actual process inspection establish that the marker was absent in
the initial wrapper environment and no TMUX, TMUX_PANE or leader pane exists.
It is not HUD authority. Actual ingress remains fail-closed on inherited
marker or any real tmux identity. A private process fixture locks that rule.
The H1 runner also explicitly uses a clean bash shell because empty zsh homes
trigger first-run interactive setup, and proves the private tmux birth has
exited before removing its exact stale socket inode, with no shared state.

### Actual product trust and contained activation qualification

The approved manifest regenerated in a fresh private profile. The actual
product's authenticated review/commit/readback accepted all ten exact native
hashes, including the split native plugin declaration/content trust fields.
The next actual New request refused with HTTP 409 before owner publication;
content-free manifest diagnostics isolated the mismatch to `configLayers`
between two fresh metadata wrappers. This is not a hook-trust failure or a
qualified launch. That attempt retained zero raw bytes, removed its private
fixture, and all twelve shared root identities remained unchanged; peak usage
was 97,570,816 bytes. No new real device code or model authority was issued.

Source-only containment uses a pre-spawn exact attempt reservation,
controller kernel lock, irreversible start gate and independently observed
PID namespace init/monitor births. A live committed owner is never signalled
by same-boot exit observation. Disposable bwrap tests proved the mapped
host/inner process identities and exact terminal observation. RAC stages a
contained holder receipt durably before native initialization; startup
recovery re-proves a committed owner or retires only the exact uncommitted
attempt before allowing a retry. Fork effect journalling uses a holder-side
causal response receipt; a catalog-only child candidate is not sufficient
authority to recover a lost native response in a shared profile. These recovery
contracts have source/test evidence, but the actual qualification below proves
contained New and graceful retirement rather than every hard-crash schedule.
No hooks, production runtime, existing agents, installed upstream binaries, or
stashed upstream patches changed.

The audited Codex source's configuration-layer version is a deterministic
SHA-256 of key-sorted JSON TOML, not a random process nonce. The layer stack
uses these versions for conflict detection. Therefore an alleged layer-version
mismatch cannot be dismissed by a blanket opaque-version substitution; any
projection must preserve the actual source/content semantics and be justified
by an observed exact generated-coordinate difference. Source:
https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/config/src/fingerprint.rs

The final contained no-model qualification passed the actual compiled product
path. The product committed and read back exactly the ten freshly reviewed
native hook trust rows, launched one genuine structured OMX New, completed the
source-bound visible stopped initialization without persisting ordinary input
or producing assistant output, and independently verified the live contained
owner before Close. Graceful Close retired the exact wrapper and native child,
persisted the retirement proof, removed the agent record, closed the listener
and private tmux server, and left zero private post-baseline processes. The run
made zero model requests, observed no credentials, retained no raw fixture
bytes, removed the fixture, and left all twelve shared-root identities
unchanged. Peak sampled tmpfs usage was 97,853,440 bytes. The retained
[contained product activation receipt](native-omx-stock-contained-product-activation-receipt.json)
binds the approved `af513564...` review digest and this completed cleanup.

The last retirement failure was caused by an excluded stock notification
fallback, not native owner finalization. Installed stock OMX 0.22.42 enables
its notify-fallback watcher by default on Linux. Its `startNotifyFallbackWatcher`
path calls `launchBackgroundHelper`, whose direct Linux branch performs an
asynchronous detached `spawn(process.execPath, ...)`, immediately unreferences
the child and installs no `error` listener. The synchronous Codex launch keeps
the Node event loop blocked until Codex exits; an execution-denied child error
can therefore surface only after EOF and terminate OMX before its `finally`
block reaches `postLaunch`/`finalizeBoundOnce`. Actual bounded diagnostics
identified exactly the reviewed stock Node target, same-UID host read/execute
permission, post-EOF timing and no started finalization transaction.

Stock OMX itself supports `OMX_NOTIFY_FALLBACK=0`; its own disposable wrapper
qualification already uses that setting. The contained product fixture now
sets `OMX_AUTO_UPDATE=0`, `OMX_NOTIFY_FALLBACK=0` and
`OMX_HOOK_DERIVED_SIGNALS=0` only on its OMX adapter. These values were already
inside the reviewed contained environment allowlist and preserve the explicit
no-update/no-external-notification exclusions. Direct Codex and uncontained
native behavior are unchanged. The identical approved hook/profile assets and
raw native trust hashes were revalidated after the change; the subsequent
actual run proved complete graceful retirement rather than treating the
background-helper error as nonfatal.

### Same-holder device authentication ordering

The first two real-product authentication attempts used a separate stock
account-only app-server before product owner creation. Both refused at
the native device-login gate. The second run observed four accepted
authentication-host connections, five pre-owner refusals of the model-host
connection, zero accepted model-host connections, zero retained raw bytes,
zero quarantine, and unchanged identities for all twelve shared roots.
The private fixture was removed. This is not an authenticated product
question receipt.

Pinned Codex 0.174.0 explains the ordering contradiction. The
[device-code exchange](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/login/src/device_code_auth.rs#L165-L227)
uses the authentication issuer and persists credentials, but the
[app-server completion path](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/src/request_processors/account_processor.rs#L990-L1060)
then refreshes account routing through
[the configured ChatGPT base URL](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/src/request_processors/account_processor/workspace_routing.rs#L311-L485).
Failure at that step converts the native login completion into failure.
A hostname-only CONNECT relay cannot authorize that HTTPS path separately
from inference without expanding its approved scope.

The stock-compatible repair keeps ChatGPT egress closed until the actual
stopped product owner is independently verified. Only then may the exact
already-selected app-server perform its stock device login via the
disposable qualification injection. No separate app-server, imported
credentials, generic native RPC, or new owner is required. A fresh
unauthenticated process cannot bootstrap a different process's credentials
through the stock refresh API:
[guarded reload requires an existing matching account](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/login/src/auth/manager.rs#L2992-L3028).
Same-process completion reloads the shared auth manager, which
[the thread's provider retains](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/thread_manager.rs#L2107-L2122)
and [consults per request](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/model-provider/src/provider.rs#L613-L643).
The fixed browser mutation fence must not admit the real qualification
prompt until successful native completion, private credential-file
metadata, and exact repeated live-owner proof all pass.

The first same-holder attempt successfully reached the independently proved
owner gate, displayed a real device code, accepted four connections to the
model host after the gate opened, and received successful native login
completion, but refused the subsequent account-read shape. The pinned
[GetAccountResponse wire type](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server-protocol/src/protocol/v2/account.rs#L622-L637)
also carries nullable user identity and experimental workspace routing.
The qualification now accepts those two source-defined metadata fields
without retaining them and requires the native ChatGPT account variant
and boolean authentication requirement. This matches the prior actual
stock question receipt's account-read contract. The refused run cleaned
its fixture completely, preserved all twelve shared roots, and retained
no raw data (peak 124,317,696 bytes).

### Actual rendered product panel

The same-holder login subsequently completed successfully and the exact
native owner was re-proved, but the browser question run initially failed
before the ordinary prompt: an authenticated RAC session without a device
name remains in `ControlScreen` rather than mounting the Dashboard.
The disposable browser now completes the normal visible device-naming
action for its one already-active private session. The question runner
requires the exact sole selected agent, a visible agent panel and an
actual UI-originated successful transcript read before issuing a device code.

The fully mounted console also exposed a fixture-specific resource issue.
Aborting the excluded theme, notification and update housekeeping requests
caused the real UI's reachability observer to report false network outages.
Chromium's unlinked tmpfs allocations grew rapidly while the unrelated
fixture root remained around 68 MB; both direct WebSocket and HTTP-polling
experiments reproduced this pressure. The fixture now returns an explicit
HTTP 403 for only those fixed excluded requests: no request reaches the
product mutation or update handler and no success is synthesized. Unknown
or off-origin mutations remain hard failures. The actual same-origin
dashboard WebSocket is direct. The temporary combined mount ceiling remains
272 MiB, below the approved 512 MiB total; pressure observations retain
only aggregate private allocated-byte categories.

The actual contained no-model rendered qualification then passed: exact
ten native trust writes/readback, one genuine live OMX New, visible agent
panel, independent owner proof, stopped initialization with no ordinary
input or assistant output, and graceful Close. Zero credentials, model
requests, surviving private processes, or raw retention; all twelve
shared roots unchanged. Sampled peak 110,809,088 bytes.
The [rendered product receipt](native-omx-stock-rendered-product-activation-receipt.json)
(SHA-256 `6fead48a83cf025c61041e0d7ad657a9f0105e6d719c7cce218f6a52718d318e`)
is now the prerequisite for real-product authentication.

### Actual product question, initial independent-receipt result

The authenticated contained product run reached an actual blocking native
question in the rendered form, with no selected default. The operator
explicitly chose the presented label; the browser submitted it once, read
the same model answer, and closed the exact agent. The runner reached
`question-journal-digest` only after it had verified successful browser
completion, exact owner retirement, unchanged trusted config, resolved
journal state, exact process proof, thread, turn and request identity.
It did not claim complete independent qualification: the Python verifier
hashed the inner answer map instead of the actual journal's
`{answer: ...}` envelope (native-answer-journal.ts, accept).
The correction now has a cross-language regression test which generates
the actual journal through NativeAnswerJournal.accept/markSubmitted/
markResolved and verifies it with the Python receipt code. No answer is
replayed or reused for a later real callback.

The actual partial run's bounded aggregate evidence was nine accepted
post-gate connections to the model host, four authentication-host
connections, zero accepted pre-owner model connections, peak 200,843,264
bytes, no retained raw data or quarantine, fixture removed, graceful
private RAC shutdown and all twelve shared roots unchanged.

A subsequent authenticated attempt proved the same holder but encountered
browser pressure while the human login was pending. Human waits now park
the private browser on a neutral blank document, not a running dashboard.
The agent and any native blocking question remain owned by the same
holder. After the actual operator response, the browser reopens the exact
selected agent and verifies the same pending question and unselected
choices before sending any answer. This does not time out the human or
replay a turn. The actual no-model checkpoint independently proved live
owner/panel, parked for a 45-second machine-only dwell, restored the
same panel, and gracefully retired the owner. Peak 105,435,136 bytes,
zero model requests or retained raw data, all twelve shared roots unchanged.
The [parked product receipt](native-omx-stock-parked-product-activation-receipt.json)
(SHA-256 `0a77a27441a4d79ee855d81a7b7a3eb55cc1bfc96839517ba4f3d5d8e7f8ca8e`)
supersedes the prerequisite for the real product runner.

### Complete real rendered product question

The actual stock-only contained product qualification completed with exit
status zero. It established the named rendered agent and independently
proved its stopped owner; opened the bounded relay only for that exact
owner; authenticated through that same native app-server; and delivered
one real blocking native question in RAC. The browser proved no default,
parked during operator input, reopened the same selected question, and
submitted exactly one explicit answer. Model readback matched the
operator's choice. The independently recomputed question identity,
answer-envelope digest, journal request and operation identities, resolved
state, and genuine stock plugin `UserPromptSubmit` and `Stop` hook runs
all matched the same native completed turn. The exact holder retired
gracefully, leaving no agent record or private survivor.

The [complete real product question receipt](native-omx-stock-product-real-provider-question-receipt.json)
(SHA-256 `e0b636c01cf7dbb7897bc744950a3e8654fc36bb417ca51f8ccfae540ce65d37`)
records four accepted authentication-host connections, eight accepted
post-gate model-host connections, zero accepted pre-owner model
connections, and 939,476 transferred bytes inside the 64 MiB limit.
Peak temporary usage was 111,431,680 bytes; every disposable fixture
file was removed; no raw retention or quarantine; all twelve shared
roots unchanged. No installed source, upstream patch, production or
existing agent was modified. This qualifies the real product question
and its normal turn lifecycle; actual stock approvals, workflow stages
and the full crash/lineage matrix remain separate qualification gates.

### Actual contained stock lineage

The actual compiled private product now completes New, cold Restart of the
same native conversation and OMX root under a different independently
proved owner, then Fork to a distinct thread/root/owner while retaining
the source writer. The cold-resume attempt first exposed a native
`thread/goal/cleared` notification during pre-owner thread selection.
Installed Codex 0.174's generated schema admits precisely the selected
`threadId`; RAC now consumes that exact passive absence observation only
during fresh resumed selection before activation. Foreign thread, extra
field, wrong phase and New-launch negatives remain refused.

The [contained product lineage receipt](native-omx-stock-product-lineage-receipt.json)
(SHA-256 `725629a11af3e9df033cc035020c73b4403083db906e3ba1c784fb646f1a0153`)
records all three exact graceful retirements, zero credentials/model
requests, 105,959,424 bytes peak, zero retained raw bytes or quarantine,
and all twelve shared root identities unchanged. This is actual
happy-path cold Resume and Fork evidence, not a pass for the full crash
matrix or loss of an unrecorded fork result.

### Additional real qualification preparation

The native aggregate approval composer had discarded the existing
permission flag and detail. It now renders the permission heading and
exact detail with no preselected decision. Four isolated Playwright
desktop/mobile tests passed for permission preview, explicit decline and
ordinary native question sets. The next real fixture adds exact
attachment, streaming/FIFO, harmless one-shot approvals and genuine
deep-interview stages on one authenticated stopped owner. Its source
verification binds bounded native approval-request and effect digests
before asking the operator and rechecks them after the unbounded human
wait; it does not add production authority. The fixture now includes the
production shared scratch attachment staging contract within its already
validated private checkout. Approval cases lacking an operator-visible
callback remain explicitly incomplete; the existing approved manifest,
ten native raw trust hashes and relay limits are unchanged. These new
real phases have not yet passed actual qualification.

### Actual same-holder controller recovery

The compiled private controller stopped gracefully while retaining its
single verified OMX owner. Independently checked host identity remained
live. A freshly started compiled controller on a distinct private
loopback origin automatically reattached the exact same agent, native
thread, root, holder and process generation. The actual signed browser
device was restored and displayed the same settled transcript, with no
new turn, trust write, credential activity or model requests. Exact
graceful Close removed the retained owner and agent. The
[controller recovery receipt](native-omx-stock-product-recovery-receipt.json)
(SHA-256 `5be053720e2f24ed85a1302401c62d08937b9df6dd6cfcd42ce9f1aebec775c2`)
records a peak of 110,825,472 bytes, zero remaining private processes
or raw bytes, and all shared root identities unchanged. Actual native
loss, pending-input replacement, and hard-crash Resume remain separate
gates; idle-controller recovery does not imply those pass.

Extended real attempt: same-holder device authentication succeeded and
the actual attachment/queued-turn path reached settlement, but the
browser failed its original two-live-prefix streaming criterion before
checking ordered exact readback. The fixture returned nonzero and was
removed (peak 140,451,840 bytes, zero raw retention/quarantine, all 12
shared identities unchanged). Do not promote E2 from this attempt.
The revised test observes both normal product transcript responses and
explicit snapshots from before submission, proves a real incomplete
prefix followed by a longer exact settled answer, and separately checks
final marker and bounded deterministic streaming text. It no longer
requires exactly 32 repetitions of a random marker or two distinct
partial snapshots when one actual partial followed by the final
suffices. Native turn, queue, attachment, and journal proof gates remain
independent. This is a test-evidence refinement, not an assertion that
the failed actual attempt qualified streaming.

### Separate authentication from test execution

The second extended real attempt authenticated successfully and completed
two ordinary turns, but failed the ordered readback assertion. It did
not qualify E2. Cleanup retained zero raw bytes/quarantine and left all
12 shared identities unchanged (peak 138,522,624 bytes). Rather than
discard an authenticated profile after every test assertion, the
retained-session route now establishes the exact independently proved
native owner and signs in once, then runs each fixed phase in a fresh
browser process restoring the same private signed device. The test
driver never logs in, trusts hooks, launches a replacement owner, or
imports/export credentials. A controlled failed test with exact settled
state leaves authentication available for a new independent phase.
An uncertain admitted mutation remains quarantined; read-only
inspection cannot silently clear that ambiguity. Each phase rechecks
the original owner and actual reviewed stock/profile assets, native
journal, exact phase mutation fence and bounded egress budget. Native
operator input still waits for explicit answers only.

The actual no-model
[retained-session preflight receipt](native-omx-stock-product-session-preflight-receipt.json)
(SHA-256 `a75a7f9e657160ef091a44d9a1cfee844de2474d16cff933825b4347c74620b2`)
proves three separate Chromium processes, the same signed device,
same agent/thread/process generation, zero inspection mutations,
one exact graceful Close, no repeated login/trust/launch,
no model requests or credentials, zero remaining private agents or
processes, zero raw retention/quarantine, 105,975,808 bytes peak and
12 unchanged shared-root identities. The new real-session entrypoint
requires that exact receipt before allocating an authenticated fixture.
Source checks cover controlled-failure retention, pre-effect inspection
recovery, and monotonic quarantine after uncertain admitted effects.
Actual provider authentication reuse across real test phases will be
validated next; no existing agents or production were modified.

### Actual retained real login and pending-approval boundary

A single actual same-holder device authentication succeeded in the
retained session. A separate fresh browser inspection passed without
mutations. A real continuity assertion failed, but the authenticated
owner remained live and eligible; the following independent harmless
command phase ran on that same owner without another login. That phase
completed with unchanged answer journal and no operator-visible native
approval; it remains incomplete, not an approval pass.

The following real file phase exposed an actual pending native file
approval. Read-only browser inspections matched its selected thread,
native question ID, command/file callback method, exact item ID,
absolute private sentinel path and raw content hash to the independent
native callback projection; the fixed target file was still absent.
The raw stock Add content was exactly the known one-line sentinel plus
newline, not a unified diff. No operator answer was sent. Pinned native
source [file change conversion](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server-protocol/src/protocol/item_builders.rs#L350-L365)
and [change kind schema](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server-protocol/src/protocol/v2/item.rs#L1183-L1200)
confirm Add/Delete are raw contents and Update is a unified patch.
RAC now preserves explicit native Add/Delete format discriminators and
renders raw content without inventing hunks; raw native effect proof
also requires the exact Add kind and content. Source and mocked rendered
regressions pass. The updated retained-session supervisor distinguishes
an independently proved unsubmitted pending approval from an uncertain
submitted response and supports an answer-only retained phase with
unchanged journal, exact native request/effect and explicit human input.
Actual pending reattachment in that updated controller is not yet
qualified; the already-running fixture has the earlier fixed phase
protocol and cannot adopt the new source or compiled product in place.

The retained read-only inspection also diagnosed the earlier attachment
failure. The exact staged file existed with the expected private bytes;
the actual product transcript and native authored input contained its
reference, and two ordinary turns settled. The first native turn made
five tool calls, including the exact attachment path, but no marker
was returned. Its actual tool diagnostics indicated sandbox setup/access
denial, not a path-specific denial or missing file. Do not attribute
this to the shared staging path without further evidence; the reviewed
isolated runtime's native sandbox execution needs qualification without
weakening its security policy. The prior model readback/streaming phase
remains incomplete.

As of this observation the original disposable retained session remains
authenticated, with the exact pending file approval untouched. It is
deliberately blocked from further mutations; no cleanup, approval, denial,
new authentication or production change is implied by this checkpoint.

The operator explicitly authorized retirement of that one pending
disposable test session. Its control input was closed without submitting
or implying an approval/denial. Actual cleanup completed with no raw
retention/quarantine, zero surviving fixture, graceful RAC close and all
12 shared-root identities unchanged. Peak temporary usage 141,246,464
bytes; four auth-host and 23 post-gate model-host connections transferred
3,959,018 bytes, within the original approved relay bounds. The session
was not qualified as passing and no production or existing agent was
changed. Corrected controller and harmless native sandbox preflight must
run before another device login.

### Corrected controller and no-model native sandbox checks

The operator-approved retirement was followed by a complete
[corrected retained-controller preflight](native-omx-stock-product-session-preflight-corrected-receipt.json)
(SHA-256 `78125779f8c0605e365933bdb5bd9ab09bbdb71485d40cee2321ffd6e7386ed1`).
Three separate browsers restored the same device/owner/thread/generation;
no inspect, ordinary or question writes; one exact graceful Close.
No model/credentials/egress, zero residual rows/processes/raw data,
105,451,520 bytes peak and 12 unchanged shared roots. The new
answer-only pending reattachment path remains source-tested until
actual native input qualification.

A separate [stock CLI sandbox feasibility receipt](native-omx-stock-product-sandbox-preflight-receipt.json)
(SHA-256 `54edd530c7d47e1488587454d5da0babaaa5505c7ee00d22561c4f770d1c6e43`)
proves the installed stock host-selected sandbox can run a fixed harmless
cwd check, read a known private workspace marker, and read a known
marker at RAC's shared attachment staging path in the approved outer
fixture. All returned exact expected bytes, no policy overrides,
credentials, model requests, trust writes or native error categories;
33,382,400 bytes peak, zero residual processes/raw data or quarantine,
all 12 shared identities unchanged. Per
[pinned CLI config resolution](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/cli/src/debug_sandbox.rs#L708-L745),
standalone native sandbox is a backend-feasibility observation, not
evidence of the selected app-server's actual configured policy.
The next no-model gate uses only the fixed harmless native command
on the independently proved stopped product holder, using
[configured-policy inheritance](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/src/request_processors/command_exec_processor.rs#L188-L316).
No new authentication is admitted before actual holder sandbox
feasibility is independently proved.

The actual configured native holder did not pass that gate. The
[initial refusal receipt](native-omx-stock-product-native-sandbox-refusal-receipt.json)
(SHA-256 `16e894bc3e73741c1148db43ee11773136a1e14339d6ffff45f96724798c04cf`)
and [final diagnostic receipt](native-omx-stock-product-native-sandbox-diagnostic-receipt.json)
(SHA-256 `b2b9864b9690961a2df8850551b762881636d0279eefe526d0cb68e2fc9a3bbd`)
record a fixed harmless command refused at native process start, with
permission denial and JSON-RPC error `-32603`. The native executable
identity, executable permissions and executable mount were independently
verified; the stock security policy remained intact. The pinned
[command execution implementation](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/src/command_exec.rs#L254-L283)
locates the observed error at the process-start boundary, before a
successful command execution. The available evidence does not identify a
particular security mechanism, missing helper, attachment denial, or
upstream code defect. The separate CLI success does not qualify the
actual holder.

The final diagnostic retained the same stopped owner across three
independent browsers, zero ordinary prompt or inspection mutations and
one graceful Close. All ten native trust rows matched the approved
review, no extra rows, no model requests or credentials, no policy
overrides, no remaining private agent records or processes, zero raw
retention/quarantine, 112,840,704 bytes peak, and all 12 shared roots
unchanged. No authenticated fixture remains. The real-session entrypoint
refuses new authentication until an actual configured native holder
passes its no-model sandbox preflight. Approval/attachment/workflow
qualification is blocked in this contained environment; a compatible
disposable qualification environment must retain stock security
enforcement. No release, production change, or upstream patch is
justified by this refusal alone.

### Operator-approved limited production preview

The operator subsequently requested deployment despite the remaining
qualification gaps and explicitly approved restart of the one settled
sandboxed Pi holder. Production composition now has an installation
opt-in (`RAC_ENABLE_STOCK_OMX=1`); selection uses the contained provider,
retains direct native admission and uses no qualification-only device
login or command probe. Its failure path leaves new OMX admission closed.
Focused composition/containment checks (41 tests), broader HTTP/native
admission checks (289 tests), server type checking and the full image
build passed. The deployed image and the host bridge had byte-identical
executable modules (388 JavaScript files). `docker compose up -d --build`
completed, the console and existing tunnel were healthy/running,
`/healthz` returned `{"ok":true}`, and the console logged that the
contained preview provider was registered. The one approved Pi agent
retained its record and conversation, resumed its sandboxed holder at
generation 8 from 7, and was live and idle. No other structured agent
was restarted or created; no production model request, new trust grant,
upstream install, patch application, commit or push was performed.

This is an explicit limited preview deployment, not full-parity release
qualification. New OMX launch admission still performs its existing
checks; the actual configured-sandbox command refusal observed in the
isolated qualification fixture remains unresolved. Production model and
workflow execution have not been independently qualified by deployment.

The first operator launch attempts revealed two production-only
configuration/selection boundaries. The failed Resume had no matching
thread in the stock conversation store and no holder; the earlier New
had a retired preparation with `revoked-before-start` and no holder
descriptor, route, or native owner. The installation's obsolete adapter
setup created/exported a separate temporary OMX root, and its adapter
lacked an explicit Codex profile. Both are incompatible with the
contained descriptor contract. The exact old root-only setup was removed
from the per-host configuration, and the independently observed existing
host home/default Codex profile was made explicit; no authentication or
trust files were changed. The provider now refuses invalid contained
configuration before allocation and distinguishes an unowned historical
Resume from an unavailable direct provider. New failed intents are
discarded only on independently proved no-effect and successful durable
persistence; ambiguous effects remain fenced for recovery.

The repair passed 66 focused tests, server/web type checks and a full
image build. The installed host and image executable modules matched
across all 388 files, the prior Pi holder's runtime closure was unchanged,
and successful Compose replacement left that Pi at the same PID birth,
conversation and generation 8. Console health and contained provider
registration passed. A new production OMX turn was not sent by the
deployment operation; explicit New is the appropriate first launch,
while unowned historical conversations cannot be silently adopted.

Later production New attempts reached native initialize, but admission
reproduction refused `ctx_config_layers` before conversation creation.
The content-free raw initialize User-Agent difference was not the
reported manifest failure. The exact divergent configuration field is
not established. Two failed attempts retain their independent recovery
receipts, one with a live recorded holder birth and no committed native
owner. Their authority and cleanup evidence must remain intact.

The source repair aligns the contained provider's metadata probe with
the same explicit profile, host executable PATH and nonsecret environment
defaults as the actual contained launch, rather than relying on ambient
interactive shell variables. It retains the underlying config, layer and
provenance comparison and the executable, hook-trust and owner checks.
Read-only optional feature discovery now uses actual bounded response
validators independent of release-version syntax. Fresh native admission
already has no release allowlist or upper version limit; unproved optional
mutation capabilities still use their existing compatibility floor until
affirmative protocol evidence is available.

The [environment-aligned no-model startup receipt](native-omx-stock-product-session-preflight-env-aligned-receipt.json)
(SHA-256 `5ee77f42962b94e1c2912eeae2099c218b593b00492c520836dd74aef0ad1030`)
proves the current compiled product and installed stock wrapper can
complete exact activation, three separate browser reconnects and one
graceful Close under the approved disposable profile. No model requests,
credentials, ordinary prompts, raw retention or quarantine; 105,992,192
bytes temporary peak and all 12 shared-root identities unchanged. The
86 focused source tests and server type check passed. This is evidence
of the corrected environment contract in isolation, not confirmation that
the production configuration mismatch is resolved. No failed production
holder was modified and the new build remains undeployed pending safe
retirement of the failed launch attempts.

The operator explicitly authorized recovery of those two failed attempts
and redeployment. Existing controller startup reconciliation archived one
attempt as `contained-exit`, and obtained a terminal receipt for the
second. Read-only inspection through the same host bridge independently
confirmed both monitor and namespace-init births absent for the second,
with the exact retained terminal receipt present. Its durable route also
proved absent through a successful exact filtered tmux pane inventory.
The remaining recovery failure came from a successful `display-message`
response for a different pane after the original target vanished.
Recovery now verifies the returned pane identity before using its tags,
and requires exact inventory proof of absence; it never cleans a fallback
pane. Regression tests cover wrong-pane fallback with identical tags,
verified absence and refusal if the exact target is still present.

The subsequent 208 targeted tests, server type check, full image build,
and exact host/image executable-module comparison (388 files) passed.
The corrected controller was deployed only after independent terminal
and absent-pane evidence. Startup then archived both exact retired
preparations with `contained-exit`, removed both holder references, and
left their records exited/retryable. The Pi record, conversation, holder
birth and generation 8 remained unchanged. Health and contained provider
registration passed, with no model request, new trust grant, upstream
patch, or unsafe forced cleanup. The aligned production configuration
still requires an actual operator New launch to confirm the earlier
`ctx_config_layers` mismatch no longer occurs.

An actual subsequent production fresh launch still refused
`ctx_config_layers`; aligned ambient environment was not sufficient.
The previous production success claim is therefore limited to controller
deployment and exact retirement, not startup qualification. The next
source candidate adds bounded, same-context advisory comparisons of
known effective configuration and layer field categories, provenance,
origin data and the existing generated-instruction projection. It never
logs raw configuration, unknown keys, values or hashes, and diagnostic
failure cannot affect the unchanged exact admission gate. The diagnostic
and security-negative regression tests passed (69 focused tests and
server type check). Three new failed attempts remain retained, two with
live recorded holder births; their recovery requires authorization before
replacing the production controller again. No additional production
launch or forced cleanup was performed by this diagnostic work.

The operator then authorized exact recovery of those three failed
attempts and, separately, one additional failed attempt created before
replacement. Normal current-controller startup reconciliation retired
all four with exact archived `contained-exit` evidence and no remaining
failed holder references. The diagnostic image and all 388 host executable
modules matched, Compose replacement succeeded and health/preview
registration passed. The existing Pi retained its original conversation,
holder birth and process generation. No new production model request or
trust grant was made by deployment. The next explicit fresh launch can
now distinguish the actual configuration category mismatch.

The next explicit diagnostic launch reported only
`effective_model_instructions_file`, `layer_model_instructions_file`,
`layer_versions`, and `origins`; the other tracked configuration
categories did not differ. Read-only comparison of the exact retained
generated instruction artifacts identified the difference: both metadata
wrappers included the optional OMX codebase-map directory inventory
while the actual contained wrapper omitted it. The installed stock
`dist/hooks/agents-overlay.js` labels the map optional and caps it at
1,000 characters; `dist/hooks/codebase-map.js` renders directory/file
inventory and returns an empty result on Git discovery failure.
The existing timestamp-normalized metadata artifacts were 2,611 bytes
and the actual artifact 1,591 bytes; their only differing section was
the 1,000-character optional inventory plus its heading/separators.

RAC now projects only one bounded, inventory-shaped Codebase Map section
inside the exact generated runtime marker block. Malformed or ambiguous
sections and all other guidance remain represented in the normalized
identity; account, project, policy, hook, and layer-origin checks are
unchanged. Using the actual source host inspector on one retained
product artifact and both retained metadata artifacts yielded equal
normalized guidance (1,591 bytes), despite different raw hashes. No
raw artifact contents were copied or logged. The 70 focused tests,
server type check and full image build passed; the exact diagnostic
attempt was retired through normal recovery, all 388 deployed/host
executable modules matched, health and preview registration passed, and
the existing Pi process identity and conversation remained unchanged.
The earlier identified configuration difference is repaired in the
deployed comparator; a new actual launch remains the final production
confirmation.

Subsequent production observation confirms a live genuine stock OMX
owner and selected native thread. An exact bounded read-only inspection
of its recent native tool-result records found five permission-denial
classifications, one sandbox-setup classification and one approval
refusal across nine tool results, without retaining prompt, command or
response text. This is consistent with the earlier independently
observed fixed native command-start refusal in containment, not evidence
that the RAC browser lacks a terminal button. The precise underlying OS
cause remains unproved. Stock sandbox enforcement and configured
approval policy were not changed. A compatible stock execution runtime
must be established before claiming command-execution parity; live
owners and existing agents remain untouched by this diagnosis.

## 2026-12-10 — authorized unsandboxed OMX v1 and device-mount repair

The operator explicitly deferred tool sandbox support for v1. New stock OMX
launches select documented `danger-full-access` at both process configuration
and native thread creation/resume. The independently configured native approval
policy and exact native hook trust are not disabled. Existing agents are not
reconfigured or replaced. Settings displays Sandbox Off and disabled; a
restrictive OMX launch choice is rejected rather than presented as enforced.
Codex and Pi defaults are unchanged. With full access, ordinary commands need
not request sandbox-escalation approval; the separate approval policy still
applies.

Disabling the tool sandbox alone did not fix native execution. Bounded controls
inside the same disposable fixture showed that direct stock app-server and
ordinary stock OMX execution succeeded, whereas the holder and its equivalent
PID-lifetime wrapper failed at native subprocess launch with EACCES. Matching
the private nonsecret runtime directories did not repair that failure. A fixed
normal `/dev/null` read/write-open check then reproduced errno 13 with the
holder's original root bind. Native buffered child execution needs that device
for null stdin; the earlier CLI sandbox controls used a different spawn path.

The owning repair adds stock bubblewrap's `--dev /dev`: a private minimal device
mount, not a host-device bind, privilege grant or upstream patch. It preserves
PID-lifetime ownership, durable launch gates and exact retirement. The new
regression test failed with errno 13 before the repair and passes afterwards,
covering null stdin, PTY allocation and an ordinary native child command.

The actual compiled-product qualifier now independently reads back the full
policy and runs the one fixed native command on the proved stopped OMX owner.
It reports **nativeExecutionFeasible**, never sandbox feasibility. An execution
refusal exits nonzero after verified cleanup; standalone diagnostic controls
cannot promote failed product execution into a pass. The reviewed actual
[unsandboxed execution receipt](native-omx-stock-product-unsandboxed-execution-preflight-receipt.json)
records exact expected output, exit zero, effective full access, unchanged ten
reviewed hooks, browser reconnect/inspection/close, zero model requests or
credentials, zero residual private processes/quarantine, removal of the fixture
and unchanged identities of twelve shared roots. Peak sampled storage was
105,930,752 bytes in the final run with ordinary product environment defaults,
below the existing 512 MiB ceiling.

This is actual no-model native execution proof, not model-tool, complete workflow
or release qualification. Authenticated phases remain separate. Production and
existing agents were untouched; there has been no deployment, dependency change,
upstream patch application, commit or push. Archived patches remain stashed.

## 2026-12-10 — retained authentication and native workflow dependency

Authenticated disposable qualification proved attachment readback, growing
stream output, ordered queued delivery, durable prompt history and native hook
lifecycle on the same native owner. Separate command/file approval probes did
not receive native callbacks under the unchanged full-access policy; these are
reported as incomplete coverage, not successful approval decisions.

Controller recovery retained the same native holder, conversation and in-place
login. Only the disposable test turn was cancelled, without answering its
question. Failed qualification attempts and their artifacts were preserved.
A typed-skill text-preservation edge contract was also repaired, but the actual
failing rollouts already contained the literal workflow invocation; that change
was not the demonstrated cause of missing workflow state.

The isolated home lacked stock OMX's `omx-runtime` dependency. Its canonical
workflow-state writer uses that binary for the native binding lease. Successful
keyword detection therefore did not establish successful workflow activation.
The separately approved installed asset was 1,469,128 bytes, SHA-256
`05cc2f60c381644827517c9e25947205b9aec95e860160e5c28a03c200b2eefa`.
The ten reviewed hooks were unchanged.

Within the same disposable profile, stock `publishLocalNativeBinary` published
the approved bytes to its standard cache. The actual stock resolver found the
asset, its read-only schema command succeeded, and a genuine stock native lease
probe succeeded in separate temporary storage without authoring workflow state.
Temporary input and probe files were removed before publishing success evidence.
No host package install, download, upstream modification or credential copy was
performed. These dependency probes alone are **not** genuine workflow proof.

Future real-product qualifiers now check the approved dependency before browser
startup, device authentication or model egress. This check does not install or
hydrate anything: a fresh disposable home without separately approved stock
runtime provisioning fails early instead of requesting another login. The
retained-profile workflow retry remains independently gated by exact native
cancellation, unchanged owner/profile, exclusive coordinator handoff and a new
one-use qualification claim. Production and existing agents remain untouched.

With the dependency present, a subsequent real submit hook successfully created
the exact owner-bound skill and interview seed state. Full interview readiness
was still correctly refused: native event evidence contained text input but no
typed Skill entry, and detailed interview initialization had not occurred.
Read-only catalog discovery exposed qualified stock skill names while typed
input had been disabled after reattachment. The retained display version
contained OS/client decoration, which an exact semantic-version comparison did
not recognize.

Source repairs now preserve the original reported version while comparing its
validated runtime token, and resolve a bare OMX skill only to its unique enabled
stock catalog entry. Exact native matches take precedence; other providers and
ambiguous aliases retain their previous behavior. The verifier separately
reports genuine hook activation and incomplete interview initialization without
relaxing either requirement. Fresh checks passed 380 backend tests, 202 Python
qualification tests, 28 Node qualification tests and the server typecheck.
These repairs were not applied to that retained controller or production.
The operator subsequently authorized cancellation and retry of failed disposable
qualification attempts. The last exact native turn was cancelled with no question
answer or prompt submitted; its browser receipt reported native interruption.
Final independent cancellation certification and controller refresh were not
completed before the original private namespace became unavailable.

## 2026-12-11 — continuation after disposable scope loss

The recorded original supervisor and controller processes and exact private root
are now absent. The supported retained-recovery path requires that original live
supervisor, birth identity and namespaces; a replacement process or copied receipt
cannot satisfy it. The private tmpfs held the disposable login and raw evidence,
so neither may be treated as recoverable from the repository checkpoints. The
cause of disappearance and graceful disposal status are not independently proved.
Production credentials and existing agents have not been inspected or reused.

Source verification continues before another device login. The actual no-model
controller-recovery qualifier now requires both qualified stock workflow commands
to retain native typed prompt authority before and after reattachment. It still
requires the same native holder, conversation, browser device, exact hook trust,
zero model requests and complete disposal. This is a capability-regression gate,
not proof of an initialized interview or successful workflow.


The fresh real-product fixture now has a separate source-owned, pre-login
provisioning route for that exact previously approved runtime. The host verifies
its canonical executable identity, stable metadata, length and digest before
creating an egress relay. A sealed anonymous file transfers only those bytes into
the kernel-bounded private filesystem; no host cache directory or credential
storage is exposed. The private provisioner requires the fresh empty native
profile, exact scope and unchanged storage envelope, then verifies stock cache
publication, resolver selection, executable schema and a genuine temporary native
lease. Temporary inputs are removed before a fsynced new receipt. The independent
read-only dependency checker still runs before native browser authentication.

A separate fixture-only stock cancellation probe is also source-complete. It
accepts only the exact interrupted failed test turn and independently verified
owner/state witnesses. It exposes no public terminal or arbitrary command path,
executes only stock `omx cancel` in the actual native namespace, and verifies the
preserved terminal mode files. Ordinary operations stay blocked until independent
post-cancellation proof succeeds; failure or an ambiguous result cannot replay
or release that gate. This has not been exercised on a live failed workflow in
this continuation and is not enabled by production configuration.

Both additions received independent source approval with no critical/high
findings. Their offline tests pass. Actual cold-profile provisioning and workflow
qualification remain separate runtime gates; no replacement authentication,
genuine interview success or full release parity is inferred from these checks.

Actual no-model controller recovery subsequently passed with the new capability
checks: both qualified workflow commands retained typed prompt authority after
reattachment. The same native holder, agent, conversation, process generation and
browser device survived a graceful controller restart. The rendered panel was
verified, with zero model requests, ordinary prompt admissions or native
credentials observed. All ten hook trust writes matched the review, without extra
trusted rows. Cleanup removed all private processes, agents and quarantine, and
discarded the private fixture. Peak allocated storage was 107,704,320 bytes and
all twelve shared-root identities were unchanged. This does not qualify
hard-crash recovery or a genuine model-run interview.

The first fresh real-product fixture also passed the new pre-native provisioning
stage: exact approved bytes, actual stock schema and native lease probes, and zero
model requests. It then reached isolated empty-RAC readiness. Authentication and
model workflow results are not implied by that pre-login success.

A subsequent authenticated real turn proved native typed stock skill selection,
full authored text preservation, genuine submit-hook activation and initialized
quick interview state on the same owner. The first native question was held
without an answer. A qualification-only failure then exposed an overfit context
check: it required the filename's artifact slug to be repeated in the document
body. Stock OMX's context contract requires the slug in the path/reference, not
that redundant body text. The document described the correct file, labels,
newline, case decision, constraints and inspected context.

The verifier regression was reproduced, then repaired to check UTF-8 task
substance while retaining unique canonical slugged path, exact mode reference,
stable file integrity, owner, hook, lifecycle and round-order checks. Unrelated or
incomplete content and changed references remain rejected. Independent review
approved the change. The healthy pending question is being readmitted through a
separate exact-scope, one-use test coordinator; it is not cancelled, replayed or
answered by default. Full interview completion remains pending explicit human
answers and final native journal/artifact verification.

## 2026-12-11 — genuine interview completion and stock advisory blocker

The retained authenticated stock owner completed both interview questions through
RAC: the operator chose **Alpha** and **Exact**. Both native question journal
operations resolved, actual native tool outputs contain those values, the same
original turn completed normally, and the genuine submit/stop hooks were
observed. Stock mode state became inactive/complete at zero ambiguity. The
context, interview transcript and specification were produced without creating
`qualification.txt` or starting implementation. Independent completed-turn
verification and a fresh, zero-write rendered RAC inspection passed.

The original final browser reply receipt was unavailable after the qualification
driver failed its final collection step. The exact underlying failure was not retained
and is not claimed as proved. Recovery explicitly reports two recovered native
rounds, zero current-browser answer writes and a missing final browser receipt;
it does not manufacture renderer observations. Future collection now samples the
exact settled state and persists an accepted-answer witness immediately after a
real HTTP 204. The current source passed 249 Python qualification tests, 58 Node
qualification tests and independent source review with no critical/high findings.

The following real Ralplan advisory turn used **native planner, architect and
critic roles**. All three completed; Architect and Critic approved. Their final
outputs matched the saved review artifacts byte-for-byte. The native parent turn
also completed normally. However, stock OMX correctly refused advisory
completion with `ralplan_advisory_tracker_evidence_invalid`: required native
leader, direct-parent/root and provenance bindings were absent. Its advisory
state remains failed and non-authorizing. This is not a successful advisory
qualification, and no Ultragoal handoff or implementation was attempted.

The installed stock pair was OMX 0.22.42 and Codex 0.174.0. Codex dispatches
`SubagentStart` for spawned native children and shares its session ID across the
agent tree while reporting the concrete child as `agent_id`. OMX's modern start
handler instead expects matching session/child IDs and records descriptive
tracking only. Its advisory validator requires authority bindings established
through the older child `SessionStart` path. These are incompatible contracts,
not missing RAC skill dispatch or missing real planning roles.

The latest released source was also checked, without installing or executing an
upgrade: OMX 0.22.63 and Codex 0.177.1 still contain that mismatch. See
[Codex's documented subagent identity contract](https://developers.openai.com/codex/hooks#common-input-fields),
[Codex's native start dispatch](https://github.com/openai/codex/blob/68bee04c62461278e97c4b88a9b04770aaa8539b/codex-rs/core/src/hook_runtime.rs#L148-L182),
[OMX's modern start handler](https://github.com/Yeachan-Heo/oh-my-codex/blob/acee8c92d2d9dd2dfb79b8b5ac41ed6e51fe4ed5/src/scripts/codex-native-hook.ts#L21997-L22026)
and [its advisory evidence gate](https://github.com/Yeachan-Heo/oh-my-codex/blob/acee8c92d2d9dd2dfb79b8b5ac41ed6e51fe4ed5/src/ralplan/advisory-evidence.ts#L404-L421).
This is a source comparison, not a runtime qualification of the newer pair.

Stock-only exhaustion within the approved advisory/no-handoff scope found:

- TUI, app-server and turn-scoped `omx exec` share the native core event dispatch;
  changing RAC's transport does not supply the missing event contract.
- The public advisory completion command revalidates the same tracker. It does
  not accept independent supplied authority evidence.
- Relabelling an event or calling an internal tracker writer would counterfeit
  the required authority; neither was performed.
- Standard, non-advisory Ralplan has a different local completion contract and
  creates an authorized execution handoff. It is a possible separately approved
  workflow test, not a silent substitute for advisory-only acceptance.
- A RAC-owned pre-tool hook can improve guardrails, but not guarantee a complete
  execution pause: existing terminal continuations and other unhooked paths can
  bypass it. It cannot establish equivalent advisory parity under the deferred
  sandbox policy.

Full qualification therefore remains blocked under the current acceptance
criteria. The retained disposable login and idle owner are preserved pending a
scope decision. Production, existing agents, host installations and the stashed
upstream patches remain untouched. No deployment or full-parity claim is made.

### Standard planning-only follow-up

The operator subsequently authorized standard Ralplan only, explicitly skipping
Ultragoal and implementation. This is a separate planning result, not a waiver
of the advisory evidence failure or a full operator-parity claim.

Read-only qualification exposed a RAC child-catalog bug: three genuine native
children had indexed empty previews and exact spawn edges, but the general
thread list returned none. Stock Codex intentionally excludes those children
from ordinary unarchived lists; its direct-parent listing includes them, as
demonstrated by the [version-pinned upstream regression test](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/state/src/runtime/threads.rs#L2770-L2905).

The source-only RAC repair adds the selected root `parentThreadId` to every
child-list page, retaining account, workspace, source-kind and independent
ownership checks. All 94 client tests and the server typecheck pass. This repair
has not been loaded into the retained controller or deployed. Its current
public child catalog remains a separately recorded failed contract; independent
native role evidence is required for the standard planning test.

The standard planning-only test subsequently passed on the retained native
owner. Independent verification confirmed the exact typed skill prompt, the
approved native submit/stop hooks, actual Planner → Architect → Critic turns,
matching review artifacts, and completed stock local consensus. A fresh
read-only browser observation verified the visible prompt and successful turn
marker. Ultragoal, goal creation, handoff consumption and marker implementation
did not run.

The final evidence is `.omx/plans/stock-omx-standard-planning-receipt.json`.
Historical browser completion/HTTP receipts remain unavailable; the receipt
explicitly records current observation only. The current public child catalog
still shows zero of six genuine native children and remains failed separately.
Advisory, full operator parity and deployment readiness are not qualified by
this planning result. The authenticated disposable fixture remains retained
for remaining qualification, avoiding another device login; production and
existing agents remain unchanged.

### Authorized local deployment

The operator subsequently authorized deployment. The current checkout's host
server build and `docker compose up -d --build` completed successfully. The
console is healthy, the native host bridge matches the container, stock OMX is
enabled, and the deployed child query contains the selected parent filter.
Managed holder identities and generations, other interactive agent processes,
retained queues and the authenticated qualification fixture were preserved.

Fresh pre-deployment checks passed all 7,168 server tests and both workspace
typechecks. Three failing test fixtures were repaired and independently reviewed:
timer-dependent concurrent discovery, the updated busy-Close contract, and
fully qualified local Git fetch refspecs. Production lifecycle guards were not
weakened. Deployment used conditional settlement checks, not a claimed
continuous maintenance fence. No production model request was issued, and the
separate advisory and full-parity limitations above remain unchanged.
