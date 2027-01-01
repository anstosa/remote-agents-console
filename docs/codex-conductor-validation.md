# Codex Conductor acceptance

Codex uses the existing Conductor service, caller matrix, reports, Notes,
Schedules and Settings editor. Acceptance tests should prove that shared contract,
not introduce separate implementations or six independent release-certification
systems.

## Smallest useful acceptance set

1. **Configuration and shared behavior:** existing Conductor configuration,
   Settings catalog and predecessor-retirement tests; representative existing
   API tests for dispatch/report delivery, scheduled Notes, questions, and
   manual/automatic compaction. The role prompt is the same prompt used by the
   other adapters, with only the native tool namespace changed.
2. **Codex-specific runtime boundary:** exact native/RAC cached-policy goldens,
   including an unprimed start and credential-generation drift; direct and
   CodeMode allow/deny checks, including `apply_patch` and credential descriptors.
   These use synthetic credentials, never a new login or a copied real store.
3. **Recovery:** focused composed tests for same-holder reconnect, cold restore
   before/after compaction, positive abandoned-helper recovery versus unknown
   outcomes, and persistent Watch output/cursor recovery. Explicit Reconnect tries
   the exact holder first, then may positively retire it and resume the same
   conversation after independent history, effect and physical-owner checks.
   Missing history, unresolved effects and stale recovery keys refuse replacement;
   no interrupted prompt is replayed. Natural exits and uncertain command starts
   must not restart automatically. A disconnected holder retries exact attachment
   every 30 seconds without consuming the crash budget. Its disconnect marker
   stays visible until recovery is durable. A console restart during an unadmitted
   cold resume must recover through the original verified handoff and positively
   retire that incomplete startup before another writer can start, including before
   its first controller lease. A retained sandbox change keeps its qualified retry.
   Shutdown cancels and drains automatic recovery before disposing its runtime.
   Qualification cancellation preserves its metadata signing state until the
   exact reservation has settled or remains durably held for recovery.
   Staging persists the successor's model and generation. Reattaching that holder
   keeps its generation and rejects operations targeting its predecessor.
4. **Application smoke and deployment:** start and positively retire an isolated
   protected holder using the installed runtime and existing account. Separately
   verify the rendered Settings selector, then build/deploy the current Compose
   checkout and check service health. A synthetic result is not an actual-account
   or deployment result.

The shared HTTP slice is seven existing cases in
`structured-agents-api.test.ts`: dispatch/report, scheduled Notes, manual and
automatic compaction, Watch state across deploys, controlling-browser answers,
and caller-matrix denial. Pair it with `conductor-retirement.test.ts` and the
Codex-specific composed lifecycle checks. The startup case must traverse
StructuredAgents, the real role session, Unix control channel and signed head:
Host confirmation precedes readiness, with no legacy worker-report timeout or
console bearer token. Test success and refusal together. Do not duplicate the
shared APIs in a second Codex-only acceptance framework.

Keep existing low-level regressions; do not rerun unrelated upstream suites just
to increase a test count. None of these test results replaces runtime checks:
current package, policy, account generation, exact model/effort, authenticated
owner, effect grants and applied compaction acknowledgements remain mandatory.

## Product constraints

The private installation is configured with the ignored
`RAC_CODEX_CONDUCTOR_INSTALLATION_FILE` environment variable. Its paths must be
same-path private host mounts outside writable projects. There is no global CLI
replacement, agent-version ceiling, credential copy, or implicit new login.
Missing or changed evidence fails closed before a working predecessor is retired.

Cold resume verifies the old and new RAC packages independently. A changed RAC
package digest alone is not a changed conversation policy: account, model/effort,
cloud observation, tool catalog, effective sandbox policy and Native/helper
source identity must still match. Same-holder package checks remain exact.

Temporary tool files and native helper aliases live on bounded namespace-local
mounts; they cannot poison the retained private ledger with symlinks or permission
changes. A physically uncertain effect remains fenced, not retried based on an
error, process EOF, or elapsed time.

## Queue delivery regression

Application-context capture reads discovery directly with the existing Place
scope filter; it must not refresh the effectful dashboard whose prompt dispatch
is already awaiting that capture. The finalized-app test asserts this boundary.
Discovered Worktree membership may change without retiring an idle Conductor;
full live scope is still checked across context capture and each authorization.
The composed queue regression retains an accepted prompt on an in-flight scope
change and submits it exactly once after the scope stabilizes.

## Working indicators

Protected same-live recovery restores the explicit active-prompt state before
reconciling its history, without creating a new Turn. Active and idle replay
regressions cover the dashboard attention signal used by headers, tabs and the
transcript. Native reasoning, assistant and command-output deltas project only
the selected live turn; completed items cannot be reopened by late deltas.
Terminal handling clears unfinished thinking, and compaction is not announced
as completed at item start. Rendered desktop/mobile checks cover working, idle
and working-again states without launching a real model Turn.

## Model-required Code Mode

The selected model's authenticated native metadata determines its tool route. A
model requiring Code Mode cannot become productive with a disabled host. An
initial route-mismatched observation is discovery only; activation requires a
second exact protected observation when the route changes. The pinned helper
runs out of process with in-process fallback disabled.

Native dynamic tools may complete through `item/completed` without a
`serverRequest/resolved` event. Only the exact original callback identity,
thread/turn, namespace, tool, arguments and already-enqueued reply can settle its
durable grant. Display rows do not grant authority; missing, premature or
mismatched completion keeps the next turn fenced. Tests cover genuine socket
settlement, cursor advance and a second turn without repeating the tool effect.
An exact Native/helper synthetic canary reproduces the disabled-host failure
and then proves `exec` through a real RAC-shaped dynamic callback and back.

Enabling the helper changes the sealed policy. Existing conversations do not
silently inherit that change: use confirmed retirement and a fresh conversation,
preserving the previous rollout and transcript. No schedule or old request is
automatically replayed as part of this migration.

Cold-history header validation budgets the approved tool catalog separately from
session metadata. Keep the real finalized application catalog in the copy/verify
regression; a tiny synthetic catalog does not prove the production header fits.
Failed prebootstrap staging abandons only its still-unbound creator capability.
Crash recovery additionally requires the signed creator's exact kernel birth to
be gone. Neither path creates a descriptor or claims a bound Native retired;
legacy reservations without a recorded creator require offline verification.
