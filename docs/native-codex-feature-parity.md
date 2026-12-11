# Native Codex / OMX migration parity: implementation ledger

This records the implementation of the approved feature-parity plan, not an OMX runtime receipt or a claim of full parity. Both kinds use the native app-server transport; genuine OMX additionally requires its exact trusted plugin/hook/skill and executable evidence. The pre-migration shared command baseline is revision `937f337`, `apps/server/src/adapters/codex-tui.ts` (`codexSlash`). Catalog advertisement is not proof a historical installed release executed the command. The local inspected schema was Codex 0.174.0; version floors are not install ceilings. See the existing plan and installed-schema evidence under `.omx/plans/` and `.omx/context/`. The historical tables below document earlier passes; the [stock-runtime continuation](#stock-runtime-continuation--2026-12-08) and `pnpm parity:interim -- --json` ledger supersede their current availability claims.

**Status definitions:** Native = implemented capability-gated exact native action, pending disposable candidate smoke. RAC = implemented browser/local action, pending candidate smoke where native identity matters. Equivalent/partial = existing RAC affordance, not a claim identical command behavior. Open = deliberately unavailable (specific security/upstream constraint or implementation gap); command is refused, not submitted as prose. Excluded = confirmed no terminal fallback. All native mutations require the existing authenticated operator plus an exact live holder and selected idle conversation; no permission widening or shell fallback. The remaining unverified rows are not completed merely by classifying them.

## Literal command inventory

| Command | Baseline purpose | Codex | OMX | Action, constraint, and verification locator |
|---|---|---|---|---|
| `/help` | Show available commands | RAC | RAC | All 63 rows with per-process refusal reasons and live skills/service-tier catalog. Evidence: `native-actions, structured-agent-models`. |
| `/model` | Choose what model and reasoning effort to use | Native | Native | model/list + turn/start model/effort; only exact allowed models; current and pending are separate. Evidence: `codex-agent-client, native-actions, structured-agent-models`. |
| `/presets` | Save and run reusable prompts or commands | RAC / partial | RAC / partial | Typed browser command opens existing reusable Notes menu; not an arbitrary executable command-preset manager. |
| `/daybreak` | Toggle Daybreak when available | Open | Open | Feature-gated upstream behavior; the observed catalog does not prove a stable exact native mode transition. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/config` | Open Codex preferences | RAC / partial | RAC / partial | Typed browser action opens existing Settings; upstream interactive preferences not reproduced. |
| `/ide` | Include current selection, open files, and other IDE context | Open | Open | No attached IDE identity or selected/open-file context on this direct app-server connection. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/permissions` | Choose what Codex is allowed to do | Equivalent / partial | Equivalent / partial | Existing verified launch security choices; no running-thread policy widening. Relevant regression: `native-codex-launch, launch`. |
| `/keymap` | Remap TUI shortcuts | RAC | RAC | Opens the existing browser Keyboard shortcuts settings; no terminal keymap fallback. Fixture: structured transcript browser tests. |
| `/vim` | Toggle Vim mode for the composer | RAC / bounded | RAC / bounded | Opt-in browser draft normal/insert editing, line/word motions and edits, with explicit disable and no normal-mode Enter submission. Fixture: structured-transcript. |
| `/setup-default-sandbox` | Set up the elevated agent sandbox | Open | Open | Elevated system/sandbox setup is outside current exact holder and operator authority; no automatic privilege widening. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/experimental` | Toggle experimental features | Native / bounded | Native / bounded | Read-only exact selected thread feature inventory with safe key, fixed lifecycle stage and enabled/default state. No generic enablement or mutation. |
| `/approve` | Approve one retry of a recent auto-review denial | Open | Open | Retrying a previous auto-review denial is not the exact current native approval; no safe one-shot identity proof. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/memories` | Configure memory use and generation | Open | Open | Installed stable schema contains no memory-specific list/read method. No global profile rewrites or feature enablement that could affect existing agents. |
| `/skills` | Use skills to improve how Codex performs specific tasks | Native | Native | Exact live skills/list; enabled contextual skill name/path only, typed UserInput. Evidence: `codex-agent-client, native-actions`. |
| `/import` | Import setup, this project, and recent chats from Claude Code | Open | Open | Cross-account/import side effects have no proved scoped native operator flow; no automatic import. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/hooks` | View and manage lifecycle hooks | Native / bounded | Native / bounded | Redacted event/source/trust/enabled counts in the conversation; separate browser Review hooks action for explicit same-profile trust, without a terminal or automatic trust. |
| `/review` | Review current changes and find issues | Equivalent / partial | Equivalent / partial | Typed browser action opens the dedicated RAC Review lane for the selected worktree; intentionally separate, not inline native review mode. Evidence: `structured-transcript`. |
| `/rename` | Rename the current thread | Native | Native | thread/name/set and observed thread name; existing console-named record; idle only. Evidence: `codex-agent-client, structured-agents-api, native-actions`. |
| `/new` | Start a new chat during a conversation | RAC | RAC | Existing exact structured new Conversation; idle; queue stays owned. Evidence: `structured-agents-api, native-actions`. |
| `/archive` | Archive this session and exit | Open | Open | Installed upstream 0.174.0 archives the entire persisted and live spawn subtree, best effort after root. There is no atomic current-thread-only archive contract; safe descendant and holder proofs plus exact notification are required. |
| `/delete` | Permanently delete this session and exit | Open | Open | Stable thread/delete exists; upstream confirmation states it also deletes subagents and saved side chats permanently. Exact owned descendant closure and an atomic confirmation/close flow remain unproved. |
| `/resume` | Resume a saved chat | RAC | RAC | Typed browser action opens existing exact Conversations selector; no automatic resume or fallback. |
| `/fork` | Fork the current chat | Native | Native | thread/fork at a proved settled turn boundary; new exact selected thread and history; idle only. Evidence: `codex-agent-client, native-actions`. |
| `/worktree` | Move or start a conversation in a new worktree | Equivalent / partial | Equivalent / partial | Typed browser action opens the workspace selector; no move-live-thread assertion. Evidence: `structured-transcript`. |
| `/init` | Create an AGENTS.md file with instructions for Codex | RAC | RAC | Upstream 0.174.0 Init submits a scaffold prompt; fixed original task text follows normal scoped prompt queue and never overwrites an existing AGENTS.md by instruction. Tested for both kinds; no literal slash sent. |
| `/compact` | Summarize the conversation to prevent hitting the context limit | Native | Native | thread/compact/start and terminal item/turn lifecycle; plain compaction, no custom instructions. Evidence: `codex-agent-client, native-actions`. |
| `/recap` | Summarize the current conversation now | Open | Open | Upstream TUI dispatches a separate GenerateRecap operation; installed stable schema contains no recap RPC. Do not substitute context compaction. |
| `/plan` | Switch to Plan mode | Open | Open | Installed 0.174.0 stable TurnStartParams does not expose collaborationMode. Upstream TUI applies a separate plan mode; no prose substitution. |
| `/voice` | Manage voice mode and settings | Equivalent / partial | Equivalent / partial | Typed browser action opens user-initiated dictation when SpeechRecognition is supported; not TUI audio settings. Unsupported browsers refuse without a model request. |
| `/goal` | Set or view the goal for a long-running task | Native | Native | thread/goal/get/set/clear with user origin; status/usage and paused-goal resume pill; explicit idle mutation. Evidence: `codex-agent-client, native-actions, structured-agent-models`. |
| `/agent` | Switch the active agent thread | RAC / partial | RAC / partial | Exact direct native children can be inspected using server-minted display selectors and a read-only authored-message view. The root writable thread remains unchanged. Writable child adoption/direct input is not proved. Evidence: `codex-agent-client, structured-agents-api, structured-transcript`. |
| `/agents` | View and switch between all active agent sessions | RAC / partial | RAC / partial | Typed browser action opens existing exact workspace agent selector; no claim to include native subagent threads. |
| `/side` | Start a side conversation in an ephemeral fork | Open | Open | Stable fork does not prove ephemeral side-chat semantics or parent/child selection authority. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/btw` | Start a side conversation in an ephemeral fork | Open | Open | Same ephemeral side-chat limitation as /side; do not treat an ordinary prompt or permanent fork as equivalent. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/copy` | Copy the last response, code block, or quote | RAC | RAC | Browser Copy latest response only on exact complete native answer; selected text also uses existing context menu. Evidence: `structured-transcript`. |
| `/export` | Export the conversation as markdown | RAC / bounded | RAC / bounded | Fresh exact selected-thread read, complete settled authored-text projection, bounded at 8 MiB of message text. Malformed, truncated, active, foreign, or oversized history is refused, never a cached loaded-only fallback. Tool internals and nontext attachments are outside the explicit export scope. Evidence: `codex-agent-client, structured-agents-api, structured-transcript`. |
| `/raw` | Toggle raw scrollback mode for copy-friendly terminal selection | RAC / partial | RAC / partial | Typed browser action opens a bounded copyable prose view; the existing Raw events diagnostic view remains separate. No TUI scrollback fallback. |
| `/tui` | Set the terminal mode for the next launch | Excluded | Excluded | Terminal mode switching contradicts the no-terminal-fallback exclusion. |
| `/diff` | Show git diff, including untracked files | RAC / source-complete | RAC / source-complete | Typed browser action opens the selected configured worktree's Working changes panel, including untracked additions; directory-only places refuse locally. Actual live conformance remains pending. |
| `/mention` | Mention a file | RAC / partial | RAC / partial | Typed browser action opens current composer file picker, using existing attachment controls; not an editor autocomplete. |
| `/status` | Show current session configuration and token usage | RAC | RAC | Read-only local transcript notice: workspace, selected conversation, current model/effort/context and attention. Evidence: `native-actions`. |
| `/daemon` | Control the local background server | Open | Open | Process/daemon control is outside the scoped selected native thread and current operator action contracts. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/warnings` | Inspect recent warnings and diagnostics | Native / bounded | Native / bounded | Connection-local observed warning counts, no raw warning text or historical claims. Capability-gated and redacted. |
| `/cd` | Change the current working directory | Open | Open | Changing the working directory would invalidate the admitted workspace/profile identity; use the workspace launcher, not in-place mutation. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/pwd` | Show the current working directory | RAC | RAC | Read-only exact workspace path in local notice. Evidence: `native-actions`. |
| `/usage` | View account usage or use a usage limit reset | Native / bounded | Native / bounded | Read-only rate-limit window counts/percentages/reset times, no account reset or credit IDs. |
| `/debug-config` | Show config layers and requirement sources for debugging | Native / bounded | Native / bounded | Read only layer types/counts via exact config/read; no sensitive config values or paths. |
| `/title` | Configure which items appear in the terminal title | Equivalent / partial | Equivalent / partial | Typed browser action opens the selected conversation naming control when a persistence context exists; not a terminal title formatter. |
| `/statusline` | Configure which items appear in the status line | RAC / bounded | RAC / bounded | Browser-local optional status fields (context, cost, extension) can be configured; background tasks and native question/lifecycle controls remain visible. |
| `/theme` | Choose a syntax highlighting theme | RAC / partial | RAC / partial | Typed browser action opens existing Interface color theme settings; not TUI syntax theme. |
| `/pets` | Choose or hide the terminal pet | RAC / partial | RAC / partial | Original opt-in browser companion art and visibility preferences, default off; not copied terminal pet assets or the native pet implementation. Evidence: `structured-transcript`. |
| `/mcp` | List configured MCP tools | Native / bounded | Native / bounded | Read-only configured MCP counts via config/read, without starting or contacting configured servers; live tool catalog/management remains open. |
| `/apps` | Manage apps | Open | Open | Installed 0.174.0 schema marks app/list experimental; no stable exact read or management action, no external-effect mutation. |
| `/plugins` | Browse plugins | Native / bounded | Native / bounded | Exact local plugin metadata only, no forced refresh, installation or account mutation. |
| `/logout` | Log out of Codex | Open | Open | Account logout can affect other holders; no exact isolated account/logout authority here. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/quit` | Exit Codex | RAC | RAC | Typed browser command reuses the exact selected idle agent Turn off action, preserving its saved conversation; busy or overlapping operations are refused. |
| `/exit` | Exit Codex | RAC | RAC | Same guarded selected-agent shutdown as Quit, no terminal fallback. |
| `/feedback` | Send logs to maintainers | Open | Open | External log submission needs explicit redaction and destination approval; no automatic report sending. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/ps` | List background terminals | Equivalent / partial | Equivalent / partial | Typed browser action opens the selected workspace Stack process list if configured; does not enumerate unproved upstream background terminals. |
| `/stop` | Stop all background terminals | Open | Open | Native background-terminal termination/listing are experimental; exact process ownership and stop authority are not proved. Catalog refusal: `native-actions.test.ts` and structured composer. |
| `/clear` | Clear the terminal and start a new chat | RAC | RAC | Same native new Conversation, no terminal clear fallback. Evidence: `structured-agents-api, native-actions`. |
| `/personality` | Choose a communication style for Codex | Open | Open | Installed 0.174.0 stable schema explicitly deprecates the personality field; friendly and pragmatic no longer select a style. No false stylistic transition. |
| `/subagents` | Switch between this session's subagents | Native / bounded | Native / bounded | Exact selected direct-child summaries only: same account/cwd, complete bounded pagination and matching parent identity; no IDs, paths, prompts, unrelated threads or routing control. |

## Dynamic command families and workflow-level parity

| Feature | Codex | OMX | Evidence / limitation |
|---|---|---|---|
| Contextual skills | Native | Native | Exact live catalog; enabled unambiguous typed skill invocation. Unknown ordinary prose is not advertised as an operator control. |
| Dynamic service tiers | Native | Native | Exact selected model catalog, tier ID mapped from display name; next-turn override rather than fake current selection. Unproved/ambiguous rows disabled. |
| Prompt, staged attachments, queue/history/cancel | Preserved | Preserved | Existing attachment/reconnect/turn tests plus native protocol client tests. |
| Native questions and supported approvals | Preserved | Preserved | Mandatory proof and journal remain required; explicit operator answers; unknown callback refused, no automatic approval. |
| Optional capability separation | Implemented | Implemented | Mandatory projection separated from optional model/skill/live-method checks. Existing proof remains bound to same running holder; optional absence does not confer authority. |
| Native Calendar lifecycle | Implemented | Implemented | Exact managed client-request/turn binding saved before delivery; typed v2 migration, content-free events, provider idempotency; missing/reordered/untimed evidence fails closed per activity. |
| Reply suggestions | Implemented | Implemented | Exact direct holder process, same profile inode and selected rollout/Conversation/final response, actual model/effort, policy and generation rechecks. No fallback account or model. |
| File and message preview | Implemented | Implemented | Exact selected workspace/holder; bounded image-only temporary preview; click normalized transcript path. |
| Output interactions | Implemented / bounded | Implemented / bounded | Markdown file links, URL/selection context actions, exact completed response to Notes, copy and download complete bounded settled authored messages from the exact native thread. Raw protocol/nontext and unbounded historical export are not asserted. |
| Scheduled Note reuse | Implemented | Implemented | Exact prior idle Agent, authoritative new conversation before normal attachment-aware submission; shared scheduling coverage. |
| New Task | Implemented | Implemented | Durable task-owned window in existing authoritative session; exact original holder close fence; typed partial and retry; no sibling window or session replacement. |
| Setup/teardown/response context | Implemented | Implemented | Setup and response origin included in exact native process profile; one-shot exact close receipt before configured host teardown. Setup that changes mandatory effective config compared to the non-mutating diagnostic probe is refused rather than bypassing admission. |
| Launch flag/config breadth | Partial | Partial | Existing security/model and detached environment rules retained. Not every historical TUI/OMX-only launch flag has an exact semantic equivalent; unsupported flags are not silently treated as native authority. |
| OMX workflow scope | N/A | Blocked | Initial trust refusal was corrected independently; all nine installed hooks now report trusted. A second real isolated turn still creates no native pointer: OMX 0.22.41 deliberately no-ops unrouted direct Codex hooks. Trusted SessionStart/UserPromptSubmit metadata is necessary but insufficient; the native launcher must establish a genuine supported OMX routing and independent root-authority contract. Original pointers and unrelated modes remain untouched; no forged routing, auto-trust, or forced recovery. |
| Direct shell escape | Blocked | Blocked | `thread/shellCommand` is full-access and does not inherit the thread sandbox. No widening through shell escape or generic command execution; literal leading `!` refused instead of becoming model prose. |
| Notifications, buttons, MCP | Preserved / test pending | Preserved / test pending | Existing shared API and native queue checks; no new privileged generic method surface. |
| Separate Review, update advisor, manual Agents | Preserved | Preserved | Existing lanes unchanged; neither a TUI fallback nor a substitute for native workflow authority. |
| Team/HUD and terminal fallback | Excluded | Excluded | User-confirmed exclusions. |

## Release gate

Deterministic implementation and isolated tests are not actual-candidate evidence. Candidate smoke requires separate operator approval and disposable agents/workspaces, including explicit human question/approval responses. Do not mark full parity complete while open/partial rows or candidate smoke remain. The native session pointer and other active OMX runtime modes were left untouched.

### Deterministic verification

- Full server suite: **6,675 passed across 357 files**, using a command-local `fetch.prune=false` Git option because the host-wide `fetch.prune=true` otherwise breaks one existing review fixture. The host Git configuration was not changed. Both new direct command-routing API cases also passed in a subsequent focused run.
- Relevant browser suite: **74 passed**, covering the structured transcript and composer, native model/goal state, file preview, browser copy/export, New Task, and suggested replies.
- Repository typecheck, lint, and build passed. Optional write-method runtime availability still requires disposable actual-candidate smoke.
- Literal rows: 6 native, 6 RAC, 1 bounded RAC, 16 existing/partial equivalents, 33 open, and 1 terminal-mode exclusion. This is an explicit partial-parity result, not release-complete full parity.
- Local release: `docker compose up -d --build` succeeded, `docker compose ps` reported the console healthy and tunnel running, `/healthz` returned `{"ok":true}`, the configured-host HTTP route returned 200, and the three pre-existing OMX Agent records remained live. No real model request, provider smoke, commit, push, or OMX workflow-state mutation was performed.


## Second implementation pass — 2026-12-07

- Live candidate attempts were authorized explicitly by the operator. Two RAC Scratch launch attempts refused with a generic 409 before any new Agent was created. A separate isolated *actual* Codex 0.174.0 app-server ephemeral thread and benign turn succeeded without modifying existing agents or account configuration, proving native inference itself works. The OMX SessionStart hook was Modified/untrusted and no disposable session pointer appeared. This is a real trust blocker, not a version ceiling or a reason to bypass hook trust.
- Added fixed, content-free native creation-stage refusal codes; no private process error text is exposed. This supports a second disposable RAC launch retry without changing existing Agent ownership.
- Added the typed browser controls and bounded read-only native diagnostics above. Existing authority restrictions and exclusions are unchanged. The candidate metadata probe used real installed stable read methods without model inference. Hook review remains an explicit individual operator decision, not automatic authorization.
- Installed stable protocol evidence: generated 0.174.0 JSON schema; exact upstream TUI dispatch at `rust-v0.174.0/codex-rs/tui/src/chatwidget/slash_dispatch.rs`. The Init branch expands a contributor guide prompt, whereas Recap and Plan have separate behavior. No raw legacy slash conversion for unproved operations.


- Plain Codex explicit-folder retry exposed `native_admission_refused`. An isolated metadata-only service with a private temporary proof store passed readiness, prepare, consume, and verifyLiveProof. The shared store authenticated successfully (8 records; all three pre-existing native holder proofs still matched). The real cause was a stale compiled host bridge closure: three native helper modules differed from the deployed container. The host-runtime byte fence correctly refused admission. Added `host_bridge_build_mismatch` diagnostic and `pnpm deploy:local` (host server build first, then required Compose rebuild) rather than bypassing the fence. The new native helper files now participate in the verified closure.
- Second-pass verification before this repair: full server 6,683 tests / 358 files, browser 78 tests, plus fixed statusline test and 229 targeted native child/feature/read-only/route checks. All three existing native OMX records remained live; no old holder or OMX state pointer changed.

- Host-first release: full server suite **6,688 passed across 358 files**, typecheck/lint green, 78 applicable browser fixtures plus targeted statusline, exact exit, and resume/keymap cases passed. An exit fixture initially exposed contention between the prompt reservation and the shutdown reservation; the explicit browser action now transfers only its own reservation, and the retry passed.
- `pnpm deploy:local` completed, console healthy, tunnel running, and a fresh installed `NativeCodexHostEvidence` constructor verified that all 19 compiled native bridge modules match exactly. The actual disposable Codex folder launch then succeeded (HTTP 201; structured live/idle, correct kind and configured model). This is actual candidate launch evidence, not yet an end-to-end turn or question verdict.
- A promotion-blocking reattach case appeared after the host-first deployment: one pre-existing native OMX Agent that was working became labelled Exited in RAC, although its exact recorded holder pane, holder PID/start time, and generation all still match a running holder. The other two pre-existing native holders remain live. No command, answer, cancellation, restart or recovery was sent to the affected existing process; its workflow state remains untouched. This is a disconnected/reconciliation failure, not evidence of process termination. Diagnose the owning reattach boundary and require exact operator-approved recovery rather than restarting that holder.
- Actual disposable Codex turn results: first and queued responses arrived once in submission order and the queue drained; the attached text fixture was read through the deployed attachment transport and produced the exact expected `attachment-ok` response. Actual model selection/restore, read-only status/skills/model catalog, rename, and compaction passed. An explicit restart replaced only the disposable holder, preserved its Agent, Conversation and prior responses, and a fresh real inference returned the expected `resumed-ok` result. The queue drained again. No existing Agent received any smoke prompt or control.
- The disposable Codex native question reached the console with the genuine upstream question id, field and both choices. It remains pending for the operator's explicit response; no answer, timeout or dismissal was synthesized. This is a question-publication pass, not an answer/settlement pass.
- Reattachment repair: the exact saved thread is resumed and pending question replay reconciled before optional capability probes. A refused optional RPC no longer precedes or blocks that reconciliation. Native channel loss invalidates the ephemeral connection and late replay, checks the existing tagged holder, preserves the durable holder generation and unsettled turn identity, and marks reconciliation required rather than inventing process exit. Only verified holder absence follows the normal terminal transition. Regression tests cover failed attach, running/absent/unknown holder, loss before adoption and established-channel loss. The repair is deliberately **not yet deployed**: deployment previously disconnected one existing live holder, and the operator's instruction to leave existing Agents untouched requires explicit direction before another deployment or recovery attempt.
- Reattachment verification: **235 targeted tests passed** across the holder bridge, Codex client and structured Agent API; repository typecheck, lint and diff-check passed. No live holder was contacted to test this repair. The already deployed service remains healthy.
- The operator selected **Yes** in the actual console question form. The exact disposable Codex rollout records the matching `request_user_input` call's output as `{"answers":{"smoke_approval":{"answers":["Yes"]}}}`, followed by completion of the same native turn. The durable answer journal is resolved, the same holder is live/idle with no uncertainty, and its queue is empty. The instruction deliberately requested no prose past the tool call, so no assistant-text response is required for this pass.
- Recovery now has a distinct, explicit **Reconnect existing holder** action. Legacy misclassified Exited records with a potentially surviving, complete native holder receipt are projected as disconnected without automatically attaching or restarting, and ordinary resume refuses them. The authenticated reconnect action requires the displayed opaque process key, exact tagged liveness, the original PID/start/pane/socket/proof and process generation, an exact selected thread and authoritative history/pending-question reconciliation, and the existing allowed-model policy. It buffers provisional replay, commits only the recovered connection, and detaches on refusal without stopping the child. It does not reset prompt activity, queue, or answer ownership. The UI replaces the disconnected composer and Resume control. This recovery path is deterministic-test verified, not yet deployed or tried against the existing holder.
- Recovery validation: **6,706 full server tests passed across 358 files**, including 10 new reconnect scenarios and 101 API tests; the focused browser test passed. The final holder-absence handling (which restores ordinary Resume only after proved absence, without automatically starting a replacement) passed the **81** focused holder/client tests. The complete disposable Codex question/answer check has passed, but the idle disposable Agent is retained until authenticated cleanup; genuine OMX candidate smoke and the controlled deployment/recovery remain outstanding.
- A subsequent read-only check found that the earlier affected OMX record is now independently live with a changed holder generation and PID. No reconnect against that superseded receipt is appropriate. Two other existing records still have a working or unknown turn frontier, so another deployment cannot be assumed harmless.
- Fresh real metadata returned all nine enabled OMX hooks trusted in both the disposable directory and repository. A second isolated actual Codex 0.174.0 app-server turn with the trusted OMX plugin returned the expected `omx-state-ok` response but still created **no** native session pointer. The temporary workspace was removed and the original repository pointer was unchanged before/after. The installed OMX 0.22.41 plugin wrapper's `isPluginHookRoutingSession` explicitly no-ops non-OMX-routed Codex calls; the current direct app-server launch has no genuine OMX-owned launch entry. Hook trust alone therefore cannot establish native OMX workflow parity. Its correlation markers are explicitly routing-only, not ownership/authority proof; do not manufacture them or write workflow pointers. A supported launcher/independent authority contract is required before promotion.
- Exact upstream source revision `ef8107908f23c075e9f1d38c14a3a1a28c0b942e` documents [ordinary wrapper ownership](https://github.com/Yeachan-Heo/oh-my-codex/blob/ef8107908f23c075e9f1d38c14a3a1a28c0b942e/README.md#L157-L196) and explicitly [routing-only markers](https://github.com/Yeachan-Heo/oh-my-codex/blob/ef8107908f23c075e9f1d38c14a3a1a28c0b942e/plugins/oh-my-codex/hooks/codex-native-hook.mjs#L272-L298). No public app-server state-owning initialization/launch adapter was found. The private pre/post-launch functions and generic interactive CLI passthrough are not a verified app-server integration, and the packed routing fixture is synthetic. The managed Codex daemon is not an isolated OMX owner either. The actual installed discovery boundary now reports `omx_workflow_launch_unproved` rather than admitting a new direct Codex holder as genuine OMX. It preserves trusted-hook refusal reasons and previously persisted live-holder receipts, leaves plain Codex admissions intact, strips inherited routing/session markers from future direct children, and never manufactures authority or falls back to a terminal. This is a fail-closed blocked outcome, not an OMX parity pass.
- Final verification of the workflow admission changes: **72** focused native tests passed; repository typecheck, lint, diff-check passed. Full server run: **6,709 of 6,710 passed**; the one real-tmux pane-close timing assertion timed out, and the isolated rerun of its entire four-test suite passed. The earlier full run passed all 6,706 tests. Live stack stays healthy on the preceding release; further deployment is withheld because the operator required existing holders remain untouched and there are unresolved existing turns.
- Following explicit conditional deployment approval, the one-shot host job confirmed all turns settled before building and again before replacing the service. `docker compose up -d --build` completed; Compose reports the console healthy and tunnel running, and `/healthz` returns `{"ok":true}`. The initial post-deploy module import used the wrong container path; the independent corrected check at `/app/server/dist/adapters/native-codex-host-evidence.js` verified the host bridge closure. All five structured records remain live at their previously observed process generations, with each exact recorded holder PID/start identity running. No agent recovery or restart was requested. The native OMX launch blocker remains in effect for prospective launches; this deployment is not a full-parity promotion.


## Reviewed continuation — direct implementation

- The machine-checkable catalog/ledger lives in `apps/server/src/commands/native-parity-ledger.ts`. Run `pnpm parity:interim` for structural validation and `pnpm parity:final` for the fail-closed promotion gate. It inventories all 63 baseline literal commands per kind and the dynamic and workflow families; deterministic transport fixtures are not genuine live OMX evidence.
- Native command rows now include stable row/action IDs, action kind, effect scope, authority, precondition, confirmation class and an opaque selection-bound action revision. The server checks the selected live owner and rechecks at its mutation boundary. Catalog-driven browser submissions cannot transfer stale, mismatched or arbitrary action selections into a new native action or prose prompt. Ordinary manually typed known controls retain the fixed typed dispatch path.
- Native direct-child read views prove separate display and writable capabilities. Exact membership and workspace are revalidated by the stable native list/read path; the view exposes an opaque selector and authored text, never native IDs or direct-input authority. The native history download proves complete bounded settled authored-text scope and rejects missing/truncated/invalid evidence.
- The browser equivalents listed above have been exercised in 36 focused rendered Playwright scenarios and remain bounded where the historical native effect differs; this does not verify every row's actual candidate behavior.
- The proposed genuine public OMX launch contract, independent owner lifecycle, negative fixtures, and remaining Codex public-contract dependencies are documented in [Native OMX app-server integration contract proposal](native-omx-integration-contract.md). Installed OMX 0.22.42 does not supply that public contract. No installed software or upstream source has been patched, no workflow state has been manufactured, and the existing fail-closed launch admission remains required.
- WP19 requires a complete, authenticated, durable admission/drain/closed epoch across every RAC entry point and restart. The owner-level lease, queue/holder evidence, authenticated API mutation, MCP and automatic-producer prerequisites are implemented under optional injection; see [maintenance release boundary](native-parity-maintenance.md) for the actual remaining integration and holder proof obligations. This does not authorize activation, replacement of the live service, or a parity promotion. Existing holder processes must remain untouched.
- Continuation regression evidence: full server run passed **6,752 of 6,753** tests across 365 files. The only failure was the existing oversized revision-image comparison test's 20-second timeout under full-suite concurrency; a fresh isolated run of all 43 comparison tests passed, including that test in 8.3 seconds. Repository typecheck, lint, and diff-check passed. Rendered browser checks passed **71/71** across the focused native panels and shared prompt, queue, Notes, Settings, turn-off and launch workflows.
- The current executable ledger reports **17 implemented, 26 partial, 19 blocked and 1 excluded** literal row per kind, 126 literal and 36 workflow-family records overall, zero structural errors, and 352 individual unresolved evidence obligations. Interim verification passes; final verification deliberately fails. Neither deterministic fixtures nor browser equivalents substitute for actual genuine OMX candidate proof.
- The running prior release remains healthy (Compose reports both services running, and internal `/healthz` returned HTTP 200). This turn did not restart, stop, reconnect or send work to any existing RAC holder. No release replacement or new actual-model smoke was undertaken against this unpromoted code.
- Isolated server compilation and Vite production bundle both succeeded (approximately 42 MB combined temporary output, automatically removed). The in-use host bridge build was intentionally not overwritten before a safe deployment.

## Isolated upstream qualification and RAC continuation — 2026-12-07

This continuation is source work and disposable qualification, **not a live deployment or full-parity promotion**. The production OMX launch guard remains in place. Team, HUD, and terminal fallback remain the only approved exclusions. No existing agent or installed package is to be changed by this stage.

| Row/family | Current implementation evidence | Gate still open |
|---|---|---|
| `/plan` | Actual native collaboration catalog; explicit Plan/Default selection, next-turn staging, exact effective-turn observation; browser distinguishes active/settled/pending. Effort semantics explicitly distinguish preserve, clear and replace. | Actual candidate with model-backed turn readback. |
| `/recap` | Explicit summary-only native RPC with exact selected source and verified temporary-thread cleanup; transcript notice contains only summary and optional next action. | Actual candidate recap model operation. |
| `/memories` | Selected-local thread pipeline/status/summary and explicit future-generation compare-and-set; no global profile mutation. | Full historic global-memory management, actual memory-pipeline conformance, cross-holder authority. |
| `/ide` | Read-only exact provider status, redacted file/tab presence; never automatically injects editor-selected text. | Actual trusted editor provider and context handoff. |
| `/ps` and `/stop` | Exact native background-terminal incarnation inventory and typed one-use affected-set preview/confirmation; partial or unconfirmed exits are not success. | Actual model-backed managed terminal lifecycle. |
| Thread topology/shared scope | Exact selected-thread read and redacted current-server aggregate counts; no writable child adoption or shared-domain mutation. | Side-chat, transfer, destructive topology and domain-wide authority workflows. |
| Genuine OMX | Private host-side FD3 receipt controller, process/executable/profile/plugin proof, bounded JSON-RPC tracker, durable capability records, and exact close receipt path. | Real candidate SessionStart/UserPromptSubmit, durable holder attach/recovery, workflow conformance and production admission. |

The current machine ledger records **20 implemented, 28 partial, 14 blocked, 1 excluded** literal rows per kind (126 literal and 36 workflow-family records). These counts describe deterministic implementation, not actual installed support. Candidate-specific verification remains deliberately incomplete.

Validation so far: official stable and experimental Codex protocol generation, Python SDK generation, 345 protocol tests passed (one generator-only test ignored), and `cargo check --locked -p codex-app-server -p codex-cli --tests` succeeded in the isolated exact-toolchain checkout. The browser's nine focused rendered tests passed independently. Native command and owner-control tests are deterministic evidence only; the actual native CLI binary and no-model lifecycle qualification are separate gates.


Actual isolated runtime evidence: the static-linked Codex candidate
(`codex-cli 0.174.0`) initialized and started a thread without a model request.
Stable mode catalog, loaded configuration fingerprint, current-server shared
scope, background-terminal empty inventory, and explicit IDE provider-unavailable
status all returned successfully. Memory and topology correctly refused exact
persisted-state operations on a new no-turn thread with no rollout; side-chat
and model-backed checks still need a persisted turn. The actual OMX launcher
and RAC bridge reached real initialization after the boot-qualified Linux
process identity mismatch was repaired. The raw supervised startup returned
`binding_terminated / session_start_prepare_unproved` and confirmed both
disposable child and binding cleanup. Actual `hooks/list` for the candidate
profile reports all ten maintained hooks untrusted. No automatic trust
mutation or shared auth-token copy occurred.


RAC regression evidence: the full server run passed **6,824/6,825** tests
across 375 files. The sole failure was the pre-existing five-millisecond
parallel-pane scan timing assertion in `launch.test.ts` under full-suite
load; its full 138-test file passed in isolation, together with the focused
owner/bridge/admission tests (162/162). The earlier combined targeted
native/server run passed 380/380. Server and web TypeScript checks and
the independently rendered 11/11 browser fixtures passed. The terminal
stop dialog requires an exact selected incarnation set, fresh preview
revision, separate explicit confirmation and complete exit receipts; it
never dispatches a literal shell or prose stop.

Production release remains independently fenced by the immutable
launcher/executable handoff and qualified holder wiring described in
[the native OMX integration contract](native-omx-integration-contract.md#current-rac-release-fence).
No new exclusions, live agent mutations, deployment, or global installation
were performed.

### Isolated hook trust and native launch qualification

The operator explicitly approved the ten previously reviewed hooks in the
disposable candidate profile only. The actual native `hooks/list`,
`config/batchWrite` and exact trusted readback succeeded without opening a
terminal UI. The genuine OMX bridge subsequently proved initialization,
durable readiness, configuration fingerprint, collaboration catalog,
memory/topology/shared-scope metadata, same-thread resume and exact owner
reconnection. Termination proved app-server exit, binding finalization and
state flush. The private SessionEnd observer was **not** observed, so this
is not a complete lifecycle pass. The retained OMX source patch now
explicitly uses the native three-second SessionEnd timeout rather than
the prior one-second default; mirror verification and the 21 native
hook tests passed. A new reviewed/trusted candidate distribution and an
actual positive SessionEnd receipt are still required. A separate device login is required for
model-backed conformance using the isolated profile; no live credentials
were copied.

The browser launch menu now provides **Review Codex hooks** and
**Review OMX hooks** for the selected launch target. The authenticated
controller sees native provenance, handler details and trust status,
selects individual eligible hooks (none selected by default), and explicitly
confirms. A fresh same-profile disposable metadata holder re-reads the
reviewed inventory and writes only the selected current native hashes using
the upstream trust contract. A controller takeover, changed profile or hook
inventory, or an unverified write prevents success; a fresh review is
required rather than an automatic retry. No turn, terminal UI, or existing
holder restart is required. The actual candidate service preview returned
all ten trusted hooks and refused selection of an already trusted hook.
Review and trust do not bypass the independent genuine OMX production
launch fence.

Verification: **6,842/6,842 server tests across 377 files** with a
command-local Git setting and four test workers; server and web typechecks
passed. Independent rendered browser validation passed the complete
**54/54 launch-profile suite**, including trust selection, stale and
indeterminate writes, disabled launch, and mobile layout. The actual
isolated profile remained logged out after its provider device-code
window expired; no new inference was made.

The independent local `/diff` gap was also closed: the command opens
Working changes in the exact configured worktree instead of just
expanding a Git summary. The existing comparison service includes bounded
untracked-file patches. Three focused rendered tests passed independently
(successful untracked addition, scoped comparison failure, and no-worktree
draft restoration); all verified zero prompt dispatch. Ledger and
comparison-service tests passed 33/33. Actual candidate conformance is
still pending, so the row is source-complete rather than released.

### Authenticated disposable runtime validation

The separately authorized device login succeeded; no live-profile
credentials were copied. The original reviewed OMX candidate completed a
real benign inference with the exact expected response and actual private
UserPromptSubmit activation receipt. Configuration, collaboration catalog,
persisted memory/topology/shared-scope reads, same-thread resume, owner
reconnect, and terminal state flush succeeded. SessionEnd remained
unobserved with the original timeout.

Plain Codex completed a real benign turn and a Plan-mode turn. The actual
rollout contains the exact Plan-mode context and terminal event, but the
stable readback incorrectly reported target unavailable even after resume.
The same resumed thread passed the model-backed recap and temporary-thread
cleanup contract, and the future-memory-mode compare-and-set/readback/restore.
Side-chat creation refused with the precise ephemeral paginated
fork requirement `excludeTurns: true`; no side-chat effect was claimed.
These real failures are upstream candidate defects requiring source repair
and a repeat smoke, not new exclusions.

After repair and rebuilt runtime, settled Plan-mode readback returned
the exact `settledRollout` mode both before and after resume; the
foreign-turn negative remained unavailable. The targeted readback unit
regressions passed. A second side-chat source fix normalized only
exact missing-rollout absence for pathless children; actual creation
and the child's benign model turn then passed. Close still refused
the missing public lineage projection. The third reviewed repair fixed
that owning runtime projection without relaxing its authority check.
The final rebuilt candidate then passed actual side-chat creation,
model turn, and exact generation-bound nonpersistent close with both
parent history and runtime proved unchanged.

Actual managed background-terminal conformance also passed using the
separately qualified official code-mode helper: one disposable sleep
was present, exact preview/confirmation dispatched termination, and
an acknowledged same-operation readback returned `exitObserved`,
terminal/complete, and an empty inventory. The first receipt was
correctly nonterminal; RAC now performs bounded, same-ID receipt
readbacks only after a validated acknowledgment, with exact selection,
idle and holder fences and no retry after ambiguous transport failure.
The focused client regression suite passed 61/61. The new upstream
paginated side-chat integration regression also passed with a
generation-bound child turn and exact close.

Final RAC regression for this pass: **6,852/6,852 server tests across
378 files** passed, along with the focused client tests and server
typecheck. All runtime and source tests were disposable; production was
not deployed or modified. The revised candidate hook inventory is
waiting for an explicit trust decision; no trust write has occurred.

The operator subsequently approved the exact reviewed updated snapshot.
The actual RAC hook-review service performed the native selected-only
trust write and readback; all ten hooks became trusted without a terminal
UI or live-holder restart. The supervised launcher correctly refused
the fixture's edited-in-place cache because its existing publication claim
was stale. The fixture was then republished using OMX's supported
materializer, not by fabricating its marker. Its native publication,
discovery and packaged-hook provenance all pass. Only `.omx-complete` and
`.omx-managed` differ from the approved snapshot; executable contents
and all ten native declaration hashes are identical. The newly valid
distribution digest is
`sha256:3eb708d2ea94cb1df8906125edd333068887450e27d2c9a3f61626e69bc0a106`.
Native no-model preflight now reaches initialized and refuses the newly
modified trust state before readiness, with exact child/binding cleanup.
The operator subsequently approved exactly this published digest for the
same ten reviewed hooks in the isolated profile. Actual RAC trust preview,
selected-only native write, and independent native readback passed again
(ten trusted hooks), without a user terminal or live-holder restart.

A subsequent supervised no-model launch reached initialization but refused
readiness with exact child/binding cleanup. Temporary categorical
instrumentation (restored after observation) established that both private
hook stages and the configuration/invocation correlation matched, but
SessionStart returned exit code 2 because its delegate could not resolve
an owner PID for the mandatory managed-cache pin. The legacy name/depth
heuristic misses a verified executable named `codex-repaired-3`; a direct
raw launch could also incorrectly discover an unrelated outer Codex
process. The pin was inside the disposable profile, not live-agent state.
The correct repair is to use the launcher's private, birth-qualified
app-server identity rather than process names or caller-supplied PIDs.
SessionEnd observation remains unresolved. Independent review rejected an
initial suspected shim-import fix: Codex validates that shim's declaration
but evaluates the separately captured main wrapper source for native owner
hooks. The original approved plugin bytes and production-shaped regression
were retained; the suspected fix was not trusted or installed.

A second actual launch using the identical executable inode under a
conventional `codex` filename reached proved readiness and correctly
completed SessionStart, confirming the owner-discovery defect. Its terminal
receipt still reported `sessionEndObserved:false` despite finalization.
Private stage diagnostics established that SessionEnd was issued but the
wrapper and delegate did not run before its deadline. The actual Node image
is 123,438,592 bytes; the isolated exact Rust SHA-256 dependency took
2,910 ms at debug optimization and 69 ms with only `sha2:0.10.9` optimized,
yielding the identical digest. Codex verifies the actual spawned image
before delivering confidential hook input, and SessionEnd is capped at
three seconds. The qualification rebuild uses an explicit Cargo package
profile override rather than changing source, relaxing verification or
increasing the hook deadline. The previously approved plugin distribution
remains byte-identical.

The independently reviewed OMX repair now carries only the launcher-proved
app-server PID and boot-qualified process birth through the private delegate
reply. Managed cache-pin registration compares the exact birth within its
write boundary. Both native owner-sidecar and canonical pointer transitions
re-observe and compare the boot ID and start ticks inside their respective
locks; mismatch is propagated as a failed native hook, never a successful
legacy fallback. The legacy name/ancestry resolver remains unchanged for
ordinary hooks. No plugin asset or native hook declaration changed.
Focused birth/pin/dispatch negative and positive regressions, TypeScript
compilation, plugin mirror validation and all **22/22** native app-server
contract, authority, framing, preflight, owner and reconnect tests passed.
The broad test used an independently isolated, short Unix-socket temp path.

The new exact-source Codex candidate (SHA-256
`2d721f7367c959617bf7ba56ac9680aa334c785d4ea76ca09802978c29aca9fd`)
used `profile.dev.package."sha2:0.10.9".opt-level=3`, with the same static
OpenSSL dependency selection and unchanged retained source patch. The final
OMX launcher digest is
`sha256:f4e1e7dfaa6990bf5dcf2e35af8878838bbee4421bf931fc0b6b9913eaf7d55c`.
RAC independently observed the exact still-approved plugin distribution
`sha256:3eb708d2ea94cb1df8906125edd333068887450e27d2c9a3f61626e69bc0a106`.
No new trust decision or trust write was made.

The final no-model and actual benign-model disposable smokes both proved
initialization and readiness, the exact kernel app-server birth in the
native owner sidecar and external cache pin, native metadata, selected-thread
resume, detached controller reconnect with the same owner proof, and
terminal exact close with `sessionEndObserved:true`, `stateFlushed:true`,
`appServer:exited` and `binding:finalized`. The real model returned the expected
benign response, proved the actual private prompt-activation receipt, and
read the selected persisted memory, topology and shared-scope metadata.
This qualifies those disposable lifecycle effects, not production admission:
immutable complete executable/dependency closure and qualified durable
holder integration remain outstanding. The independent final parity gate
remains incomplete; the approved exclusions are unchanged.

The actual Plan-mode disposable question smoke reached a single native
`item/tool/requestUserInput` callback with blocking=true and no automatic
resolution deadline. The question was relayed through the structured
operator question interface after the operator requested that presentation.
The explicit Amber answer was sent to the exact pending native request;
no default or synthetic answer was supplied. The actual model completed
its native turn acknowledging the answer and the exact private prompt
receipt. Persisted metadata, same-thread resume, owner reconnect and
terminal close (SessionEnd observed, state flushed) all passed. This is
actual native callback/answer transport evidence; it does not substitute
for a production RAC browser run or establish all approvals and workflow
families. The approved plugin digest remained unchanged.

After qualification, all exact disposable processes had exited and both
reviewed patch hashes were verified. The task-owned temporary source/build
and authenticated disposable profile were removed, returning approximately
25 GiB of guest filesystem space; the Windows backing-drive free space
was unchanged. Compose remains healthy, with no production deployment.

### Stock-runtime continuation — 2026-12-08

The operator chose unmodified Codex and OMX instead of maintained forks.
The two exact reviewed upstream patches are archived in Git stash commit
`6cacae7c300e11def5b0c20d1d89ee20db5b5820` (the untracked-files parent
contains the original paths and exact reviewed bytes). All RAC working-tree
changes and historical qualification evidence remain. No patch is applied
to an installed runtime; stock Codex 0.174.0 and OMX 0.22.42 remain the
observed local installations. The genuine OMX production launch fence is
unchanged. Historical patched-candidate passes must not be represented as
stock-runtime support. The original Team, HUD, and terminal fallback
exclusions remain unchanged.

Stock-only RAC changes include:

- Experimental native Plan/Default selection from `collaborationMode/list`
  and the supported turn-start field. Only the matching native settings event
  establishes a current mode for that turn; staging, settlement and resume do
  not fabricate current-mode readback.
- Native memory summary and observed memory pipeline readiness/count. A null
  stock summary does not distinguish disabled from absent memory. No memory
  mutation is offered without the stronger expected-prior-state contract.
- Complete bounded native background-terminal pagination, read-only on stock
  because the stock row does not establish an incarnation or stop authority.
- Complete bounded plain-text (`/raw`) and Markdown (`/export`) authored
  conversation history via stable full-item `thread/turns/list` pagination.
  Exact selection, cursor uniqueness, item completeness, size bounds and a
  fresh newest-turn recheck are mandatory. Legacy full `thread/read` fallback
  is permitted only for an unsupported method or an explicitly empty thread;
  other refused/malformed reads never become a partial export.
- Redacted configuration layers in native order, allowlisted effective
  settings and managed requirement count; passive MCP startup-state summary
  from exact selected-thread observations. Neither the MCP read nor the
  unavailable app inventory initiates tool/server/connector discovery.
- A bounded recent-warning view retains only exact-thread messages already
  displayed in the transcript. Configuration-warning paths and details stay
  redacted. Selection changes retire the warning buffer.
- Managed scheduled runs retain their exact agent and notification target
  while a blocking question awaits the human operator. A pending run cannot
  be silently dispatched again, deleted, or replaced by a schedule edit.
  Answering preserves the original run; time awaiting the operator is not a
  working-time timeout. No default answer or automated answer is introduced.
- Stock `--strict-config` and supported attached short launch option values
  are parsed by the existing allowlist, without a generic flag passthrough.
- Browser controls use their existing RAC owners: workspace-title fields,
  exact workspace file mentions, saved Note prompts and command drafts, code
  syntax theme preferences, bounded Vim editing, local speech recognition,
  configurable statusline fields, companion choice, dedicated review, and
  RAC session selection alongside read-only native child inspection. Preset
  commands are loaded for explicit typed submission rather than dispatched as
  ordinary model prose. `/config` opens future Agent launch settings and
  explicitly disclaims edits to the live stock profile.

Reproducible actual stock protocol evidence:
`./scripts/verify-stock-codex-contracts.py` starts a disposable stock binary
with private HOME/CODEX_HOME and a loopback-only deterministic Responses
fixture. On 0.174.0 it passed repeatedly with zero model calls during the
read-only phase, two local model requests and completed turns, two full
paginated history pages and the exact `thread/settings/updated` event. Stock
built-in Plan instructions are expanded by the runtime; they need not equal
the null request field. The pre-turn unmaterialized history refusal is
`-32600`, not a missing-method error. This does not claim a stock real-model
question exercise, access to external connectors, a live agent mutation, or
genuine OMX qualification. The private processes and directories are cleaned
up after the smoke.

Remaining work must distinguish **missing upstream contract** (needed for
full semantics), **operator/domain authority** (stock methods may already
exist), **RAC-owned gaps**, and **restricted capability**. The machine-readable
stock-runtime report classifies these separately instead of asserting that all
incomplete rows require a fork. In particular, a passive full MCP/app read
must not start or refresh external resources; account/profile operations must
not affect unproved holders. Genuine OMX still lacks the supported native
owner lifecycle and remains fenced, irrespective of RAC frontend completeness.

#### Stock closure ledger

`pnpm parity:interim` reports 32 implemented, 15 partial, 15 blocked and one
approved exclusion per command-kind inventory, with zero structural errors
and no unclassified RAC-only literal gap. These are source dispositions, not
genuine OMX production admission or actual-candidate release claims.

| Owner / missing contract | Outstanding exact outcomes |
|---|---|
| Codex conversation lifecycle | `/archive`, `/delete`, `/side`, `/btw`, `/cd`, `/worktree`, `/agent`, `/subagents`: exact owned closure, ephemeral lifecycle, transfer or writable child selection. |
| Codex native features | `/plan` settled/resumed readback; `/recap` summary-only result and cleanup; `/memories` expected-state write receipt; `/ide` trusted native context; `/approve` exact one-use denial response; `/stop` exact incarnation and exit receipt; `/personality` supported replacement for removed named-selection behavior. |
| Codex workflow contracts | A shell operation that respects the exact thread's existing authority rather than full-access execution, and guaranteed passive full app/MCP inventory without starting or refreshing external resources. |
| OMX | Genuine native app-server launch, owner-bound trusted lifecycle, prompt activation, state persistence, reconnect and terminal settlement. Stock releases do not establish this contract; the production admission fence remains unchanged. |
| Stock operator/domain authority (not a blanket patch requirement) | `/config`, `/permissions`, `/setup-default-sandbox`, `/experimental`, `/hooks`, `/import`, `/daemon`, `/usage`, `/debug-config`, `/mcp`, `/apps`, `/plugins`, `/logout`, `/feedback`. Existing safe scoped reads/controls remain available where supported; broader effects require the exact affected scope and approved authority. |
| Restricted behavior | `/daybreak` is not enabled or broadened. It is not silently counted as an additional approved exclusion. |

Final release requires separate appropriate actual-candidate evidence, even
for source-complete rows; `pnpm parity:final` correctly remains nonzero.
No new runtime installation, publication, live-agent change or deployment
was performed during this pass.

Verification: the full server regression run passed 6,869 tests in 378 files;
following the independent authority/race review and repairs, 269 focused
server tests and all seven launch-flag cases passed. Repository typecheck,
the actual isolated stock protocol smoke and `git diff --check` passed.
The broader Chromium run covered 158 existing cases across the structured
transcript, model state, code panel and adapter settings. Three failures
were resolved (hook-control layout at desktop/phone widths and a stale
fixture for the intentional last-visible-split restoration); targeted reruns
passed. The new stock settings-event mode case also passed, giving 159
unique browser contracts verified, plus the hook-review interaction. The
independent review approved the final typed read fallback and delayed-event
correlation repairs. Existing Compose services remained running and the
console remained healthy without a deployment.

### Second stock-runtime pass: management APIs and persistent Plan settings

The operator explicitly requested exhaustion of stock APIs before considering
either archived patch. This section supersedes the previous stock closure
counts and capability limits. Both patch files remain in stash commit
`6cacae7c300e11def5b0c20d1d89ee20db5b5820`; neither installed runtime was
patched or replaced. No production deployment or existing agent mutation
was performed.

Actual stock 0.174.0 in the private loopback fixture accepted
`thread/settings/update` with a built-in-backed Plan preset and a fixed
reasoning-summary preference. The RPC returned `{}` and the native exact
thread settings event carried the requested mode and summary, without a
model request or changes to the observed cwd/approval/model/provider scope.
The next local mock turn omitted the collaboration override and retained Plan.
Native resume after materialization reported the effective mode; pre-rollout
resume refuses with `-32600`. The RAC adapter now uses these selected-thread
settings writes, requires an acknowledged and matching post-request event,
retains exact matches through unrelated event ordering, preserves the prior
observation on definitive refusal, and clears only an ambiguous same-selection
effect. Legacy next-turn staging is used only when the stock method is absent.
The browser distinguishes effective subsequent-turn settings, observed events,
staged choices and actual settled-turn evidence. No turn identity is invented
for a settings-only observation or resume.

The same actual smoke proved passive `app/installed` (committed snapshot,
`forceRefresh:false`), `plugin/installed` (no install suggestions),
`permissionProfile/list`, workspace-only `externalAgentConfig/detect`
(`includeHome:false`, `maxSessions:0`), and `account/read`
(`refreshToken:false`) with zero model calls during the read phase. It also
proved `config/batchWrite` optimistic file-version semantics exclusively on its
private temporary profile: exact file and version, one non-security verbosity
preference, `reloadUserConfig:false`, an advanced version and readback, then
`-32600` for a stale-version request with unchanged resulting state. A successful
file CAS does not establish all affected holders of a production shared profile.
No shared profile write endpoint was added.

| Management command | Stock/RAC outcome now available | Remaining boundary |
|---|---|---|
| `/config` | Selected safe preference status; `/config summary auto\|concise\|detailed\|none` uses exact selected-thread settings; existing future launch settings. | Shared config defaults need actual affected-profile owner proof. |
| `/debug-config` | Fixed effective source-class provenance, layer order, safe values and managed requirement counts. | Raw private config and unavailable exact managed requirement origins remain protected. |
| `/permissions` | Bounded named-profile catalog, permitted flags and declared security defaults. | An in-session choice must prove that it does not widen the existing authority. |
| `/setup-default-sandbox` | Exact observed platform readiness; unknown/non-Windows is explicit. | Windows provisioning is a separate privileged effect. |
| `/experimental` | Complete selected-thread feature inventory. | No generic feature toggle or unproved shared enablement. |
| `/hooks` | Bounded native inventory; `/hooks trust` opens the existing exact agent review with separate explicit trust confirmation. | Broader config edits need exact owner scope. |
| `/mcp` | Configured counts and already observed startup state. | Full passive tool inventory without starting or connecting servers remains unproved. |
| `/plugins` | Stock installed local inventory; legacy local read only on exact method absence. | Install/uninstall affects a shared profile. |
| `/apps` | Stock committed selected-thread app inventory, no refresh/discovery. | Connector management requires exact affected account scope. |
| `/usage` | Existing stock read-only limits. | Limit reset requires exact account/effect authority. |
| `/import` | Stock workspace-only detection; no home/session import. | No exact reviewed target-write/conflict manifest and shared profile authority. |
| `/logout` | Passive authentication kind/status without token refresh or identifiers. | Stock logout lacks exact affected-session closure; existing RAC account manager remains separate. |
| `/feedback` | Explicit data/effect/consent preview. | No exact reviewed diagnostic content and destination/consent for save/upload. |
| `/daemon` | Selected native app-server connection/version inspection. | Shared host daemon changes lack exact affected-holder reservation. |

Stock API re-audit found legitimate primitives for several remaining commands;
their absence is no longer asserted. Archive/delete provide stock requests and
notifications but no exact cross-holder affected-set/closure receipt. Ephemeral
fork and direct child input exist, but unsubscribe and input eligibility do not
prove terminal cleanup or exclusive writable adoption. Stock `thread/sample`
binds a finished turn, but null text on a tool attempt is not a guarantee that
tools cannot execute or that effects are cleaned up. Memory-mode set lacks an
expected-state/write receipt. Guardian retry remains opaque and uncorrelated.
Thread-bound background termination lacks an incarnation and exit receipt.
Named personality behavior is deprecated; no trusted IDE-selection contract
exists. The stock cwd setter is real, but `/cd` and current-conversation
`/worktree` transfer require atomic RAC Place/attachment/history/holder and
compatibility requalification; those are ownership/refactor gaps, not a claim
that the primitive requires a fork. Stock OMX exec, resume and follow-up queue
are not long-lived direct app-server owner lifecycle contracts, so genuine OMX
remains fenced.

Updated interim ledger: **33 implemented, 20 partial, 9 blocked, 1 approved
literal exclusion**. Twelve literal gaps need stronger native semantics;
sixteen involve stock capabilities but remaining scoped ownership, transfer or
operator effects. The full passive installed-app inventory requirement is now
closed. No additional exclusions were introduced. Final release remains gated
on unresolved contracts and appropriate actual-candidate verification.

Verification: 6,892 full server regressions across 380 files passed; after
the final settings-event race corrections, 128 focused tests, repository
typecheck, independent re-review and `git diff --check` passed. Five focused
Chromium cases verified effective/observed/staged mode and summary labels
and the exact-agent hook review with no prompt or launch; the existing
launch-profile hook review and future-settings case also passed. The final
actual stock local protocol smoke passed, with only two deterministic
loopback model requests and no model request for passive reads or the
private file-version proof. Existing Compose services remained healthy.
