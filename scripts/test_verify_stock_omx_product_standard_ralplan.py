"""Synthetic evidence checks for the single retained standard planning qualification."""
import contextlib
import copy
import hashlib
import json
import os
from pathlib import Path
import signal
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from stock_omx_test_support import load_script

MODULE = load_script("standard_ralplan_test", "verify-stock-omx-product-standard-ralplan.py")
WORKFLOW = load_script("standard_workflow_test", "verify-stock-omx-product-workflow.py")


# synthetic failure with exact gate
def require(ok, gate):
    if not ok:
        raise ValueError(gate)


H1 = SimpleNamespace(require=require, PRODUCT_STOP_SECONDS=1)
CHILDREN = {role: f"12345678-0000-0000-0000-00000000000{index}" for index, role in enumerate(MODULE.ROLES)}
TURN = "12345678-1111-0000-0000-000000000000"
STAMP = "2026-12-11T04:10:00Z"
PATHS = {kind: "/work/" + MODULE.plan_path(kind) for kind in MODULE.OLD_ARTIFACTS}
OWNER = {"ownerId": MODULE.OWNER, "threadId": MODULE.THREAD}


# construct the actual local standard contract without invented host claims
def mode_fixture():
    arch, critic = [
        dict(agent_role=role, thread_id=CHILDREN[role], provenance_kind="native_subagent", verdict="approve",
             session_id=MODULE.OWNER, review_cycle=1, sequence_index=index, artifact_path=PATHS[f"{role}-review"])
        for index, role in enumerate(("architect", "critic"), 1)
    ]
    gate = dict(complete=True, sequence=["architect-review", "critic-review"], required_review_roles=["architect", "critic"],
                ralplan_architect_review=arch, ralplan_critic_review=critic, blocked_reason=None, qualityGateResults={})
    return dict(mode="ralplan", active=False, current_phase="complete", status="complete", planning_complete=True,
                workflow_variant="standard", session_id=MODULE.OWNER, iteration=1, completed_at=STAMP,
                thread_id=MODULE.THREAD, turn_id=TURN, ralplan_consensus_gate=gate,
                ralplan_execution_handoff=dict(authorized=True, session_id=MODULE.OWNER, review_cycle=1, authorized_at=STAMP,
                                                source="user", reason="sequential local consensus"))


# attach a correctly scoped completed native tracker
def tracker_fixture():
    return {"sessions": {MODULE.OWNER: {"threads": {CHILDREN[role]: dict(kind="subagent", role=role, completed_at=STAMP)
                                                    for role in ("architect", "critic")}}}}


# produce a bounded native rollout tool call
def call(name, args=None, *, code=None):
    payload = {"name": name, "type": "custom_tool_call", "input": code} if code is not None else {
        "name": name, "type": "function_call", "arguments": json.dumps(args or {})}
    return {"type": "response_item", "payload": payload, "timestamp": STAMP}


# create actual-shaped browser native and projected children inventories
def inventory(threads, n):
    return ([{"threadId": thread, "parentThreadId": MODULE.THREAD, "role": role} for role, thread in threads.items()],
            [{"key": str(index + n) * 43, "role": role, "status": "idle"} for index, role in enumerate(threads)])


# build explicit catalog subset counters without synthesizing any missing public handles
def catalog_fields(native, public):
    keys = (*MODULE.ROLES, "other")
    native_counts = {role: sum(row["role"] == role for row in native) for role in keys}
    public_counts = {role: sum(row["role"] == role for row in public) for role in keys}
    return {"publicChildInventoryComplete": len(native) == len(public),
            "childInventoryCounts": {"nativeCount": len(native), "publicCount": len(public),
                                     "nativeRoles": native_counts, "publicRoles": public_counts},
            "missingPublicRoleCounts": {role: native_counts[role] - public_counts[role] for role in keys}}


class StandardRalplanTests(unittest.TestCase):
    """The one-use proof must not mistake prior advisory failure or local labels for success."""

    # only the pinned failed-before-prompt attempt can admit one separate recovery
    def test_preprompt_recovery_admission(self):
        scope = SimpleNamespace(subpaths={"evidence": Path("/fixture/evidence")})
        present = set(MODULE.RECOVERY_PRIOR_PINS)
        with patch.object(MODULE.os.path, "lexists", side_effect=lambda path: path.name in present):
            MODULE.unused(scope, H1, resume=True)
            for name in (MODULE.ADMISSION, MODULE.COMPLETE, MODULE.CLOSE, MODULE.RECOVERY_CLAIM, MODULE.RECOVERY_FAILURE):
                with self.subTest(name=name):
                    present.add(name)
                    with self.assertRaisesRegex(ValueError, "already-claimed"):
                        MODULE.unused(scope, H1, resume=True)
                    present.remove(name)
            present.remove(MODULE.FAILURE)
            with self.assertRaisesRegex(ValueError, "recovery-prerequisite"):
                MODULE.unused(scope, H1, resume=True)

    # pin prior refusal schema, prior coordinator identity, exact prompt, and whole reconstructed frontier
    def test_preprompt_recovery_prior_claim(self):
        scope = SimpleNamespace(subpaths={"evidence": Path("/fixture/evidence")})
        claim = {"schema": "rac-stock-omx-product-standard-ralplan-claim/v1", "nonce": MODULE.NONCE,
                 "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD, "priorCoordinator": MODULE.RECOVERY_PRIOR,
                 "planOnly": True, "promptSha256": WORKFLOW.digest(MODULE.PROMPT.encode()), "priorFrontier": {"stable": True}}
        refusal = {"schema": "rac-stock-omx-product-standard-ralplan-refusal/v1", "nonce": MODULE.NONCE,
                   "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD, "gate": "standard-ralplan-browser-ready",
                   "automaticCleanup": False, "oneUseClaimConsumed": True, "priorFailurePreserved": True}
        values = {MODULE.CLAIM: WORKFLOW.exact_json(claim), MODULE.FAILURE: WORKFLOW.exact_json(refusal),
                  MODULE.ARCHIVE_MODE: b"pinned mode", MODULE.ARCHIVE_TRACKER: b"pinned tracker"}
        # synthetic fixture uses mocked byte-pin boundaries, not any live evidence file
        with patch.object(MODULE, "pinned", side_effect=lambda path, *_: values[path.name]) as pinned:
            _, observed = MODULE.recovery_receipts(scope, H1, WORKFLOW)
            MODULE.verify_recovery_claim(observed, claim, H1)
            self.assertEqual(pinned.call_count, 4)
            drift = {**claim, "priorFrontier": {"stable": False}}
            with self.assertRaisesRegex(ValueError, "recovery-frontier"):
                MODULE.verify_recovery_claim(observed, drift, H1)
            values[MODULE.FAILURE] = WORKFLOW.exact_json({**refusal, "gate": "standard-ralplan-browser-terminal"})
            with self.assertRaisesRegex(ValueError, "original-attempt"):
                MODULE.recovery_receipts(scope, H1, WORKFLOW)
        # verify the raw byte pin remains exact
        workflow = SimpleNamespace(artifact_bytes=lambda *_: b"changed", digest=WORKFLOW.digest)
        with self.assertRaisesRegex(ValueError, "prior-byte-pin"):
            MODULE.pinned(Path("/fixture/old"), 7, "0" * 64, SimpleNamespace(root=Path("/fixture")), H1, workflow)

    # reusing the consumed fifo channels never signals any process
    def test_preprompt_recovery_locks(self):
        scope = SimpleNamespace(subpaths={"answers": Path("/fixture/answers")})
        retired = SimpleNamespace(process_observation=lambda *_: None)
        identities = MODULE.RECOVERY_PRIOR["fifos"]
        with patch.object(MODULE, "fifo_identity", side_effect=lambda path, _: tuple(identities[path.name])), \
             patch.object(MODULE, "fifo_fd", side_effect=[51, 52, 53]), patch.object(MODULE.fcntl, "flock") as lock, \
             patch.object(MODULE.os, "close"), patch.object(MODULE.signal, "pidfd_send_signal") as send, contextlib.ExitStack() as stack:
            result = MODULE.lock_retired_coordinator(scope, H1, retired, stack)
            self.assertEqual(set(result), set(identities))
            self.assertEqual(lock.call_count, 3)
            send.assert_not_called()
        live = SimpleNamespace(process_observation=lambda *_: {"birth": MODULE.PRIOR_BIRTH, "state": "S"})
        with self.assertRaisesRegex(ValueError, "prior-live"):
            MODULE.retired_coordinator(scope, H1, live)

    # exact read-only browser terminal requires safe state and zero writes
    def test_readonly_browser_terminal(self):
        state = {"settled": True}
        session = SimpleNamespace(safe_state=lambda value, *_: value == state)
        ready = {"state": state}
        terminal = {"type": "standard-ralplan-finished", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                    "status": "complete", "state": state, "effectUnknown": False, "renderedAgentPanel": True, "mutationFenceClean": True,
                    "mutationCount": 0, "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 0, "closeWrites": 0}
        MODULE.browser_inspection_terminal(terminal, ready, session, H1)
        for key, bad in (("ordinaryPromptWrites", 1), ("mutationCount", 1), ("effectUnknown", True), ("state", {"settled": False})):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "readonly-inspection-terminal"):
                MODULE.browser_inspection_terminal({**terminal, key: bad}, ready, session, H1)
        # first-frame diagnostics cannot expose state content, prompt, or arbitrary text
        diagnostic = MODULE.browser_diagnostic({**terminal, "gate": "standard-ralplan-ready", "state": {"private": "never logged"},
                                                "prompt": "secret", "mutationCount": 1000})
        self.assertEqual(diagnostic["frameType"], "standard-ralplan-finished")
        self.assertTrue(diagnostic["statePresent"])
        self.assertNotIn("state", diagnostic)
        self.assertNotIn("prompt", diagnostic)
        self.assertNotIn("mutationCount", diagnostic)
        self.assertNotIn("browserGate", MODULE.browser_diagnostic({"type": "unknown", "gate": "standard-ralplan-private-value"}))
        self.assertEqual(MODULE.browser_diagnostic({"type": "standard-ralplan-finished", "gate": "standard-ralplan-ready-state",
                                                    "httpStatus": 404})["httpStatus"], 404)

    # only exact bounded aggregate role counts can escape the native/public mismatch gate
    def test_child_inventory_diagnostic(self):
        counts = {"publicCount": 1, "nativeCount": 3,
                  "publicRoles": {"planner": 0, "architect": 1, "critic": 0, "other": 0},
                  "nativeRoles": {"planner": 1, "architect": 1, "critic": 1, "other": 0}}
        row = {"type": "standard-ralplan-finished", "gate": "standard-ralplan-public-native-count",
               "childInventoryCounts": counts}
        self.assertEqual(MODULE.browser_diagnostic(row)["childInventoryCounts"], counts)
        self.assertNotIn("childInventoryCounts", MODULE.browser_diagnostic({**row, "gate": "standard-ralplan-ready"}))
        invalid = [
            {**counts, "nativeCount": 33},
            {**counts, "publicCount": 3, "publicRoles": counts["nativeRoles"]},
            {**counts, "publicCount": True},
            {**counts, "publicCount": 2},
            {**counts, "publicRoles": {**counts["publicRoles"], "private-key": 0}},
            {**counts, "nativeRoles": {**counts["nativeRoles"], "planner": -1}},
            {**counts, "id": "private-string"},
        ]
        # reject an entire malformed aggregate instead of reflecting unexpected keys or values
        for value in invalid:
            with self.subTest(value=value):
                self.assertNotIn("childInventoryCounts", MODULE.browser_diagnostic({**row, "childInventoryCounts": value}))

    # the fixed inspection subprocess must exit without any admission or prompt acknowledgement
    def test_browser_inspection_never_admits_prompt(self):
        state = {"agentId": MODULE.AGENT, "conversationId": MODULE.THREAD, "attention": "finished",
                 "settled": True, "queuedCount": 0, "pendingQuestionCount": 0, "hasVisibleQuestion": False,
                 "manualInputOnly": False, "preparing": False, "reconnect": False,
                 "latestSettledId": MODULE.ADVISORY_TURN + ":settled", "latestSettledOutcome": "done"}
        native, display = inventory(MODULE.OLD_CHILDREN, 0)
        ready = {"type": "standard-ralplan-ready", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                 "state": state, "userIds": ["prior"], "mutationCount": 0, "renderedAgentPanel": True,
                 "mutationFenceClean": True, "nativeChildren": native, "children": display, **catalog_fields(native, display)}
        terminal = {"type": "standard-ralplan-finished", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                    "status": "complete", "state": state, "effectUnknown": False, "renderedAgentPanel": True, "mutationFenceClean": True,
                    "mutationCount": 0, "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 0, "closeWrites": 0}
        scope = SimpleNamespace(root=Path("/fixture"), provenance=SimpleNamespace(node_entrypoint=Path("/node")),
                                subpaths={"browser": Path("/fixture/browser")})
        session = SimpleNamespace(safe_state=lambda *_: True)
        child = Mock()
        child.wait.return_value = 0
        child.poll.return_value = 0
        child.stdout.read.return_value = b""
        wrapper = SimpleNamespace(path_is_readonly=lambda _: True, BoundedCollector=lambda _: SimpleNamespace(finish=lambda: (b"", False)))
        h1 = SimpleNamespace(require=require, browser_environment=lambda *_: {})
        wire = SimpleNamespace(send=Mock())
        publish = Mock()
        frames = SimpleNamespace(raw=b"", read=Mock(side_effect=[ready, terminal]))
        # mock the renderer protocol rather than opening any real profile or process
        with patch.object(MODULE.subprocess, "Popen", return_value=child) as spawn, patch.object(MODULE, "FrameReader", return_value=frames):
            result = MODULE.run_browser(scope, None, {"baseUrl": "http://127.0.0.1:1"}, None, None, None,
                h1, wrapper, WORKFLOW, None, session, wire, lambda: {}, lambda: True, {}, publish, inspect_only=True)
            self.assertEqual(result, ready)
            self.assertEqual(spawn.call_args.args[0][-1], "--inspect-ready-only")
            publish.assert_not_called()
            wire.send.assert_not_called()
        frames = SimpleNamespace(raw=b"", read=Mock(side_effect=[ready, {**terminal, "ordinaryPromptWrites": 1}]))
        with patch.object(MODULE.subprocess, "Popen", return_value=child), patch.object(MODULE, "FrameReader", return_value=frames):
            with self.assertRaisesRegex(ValueError, "readonly-inspection-terminal"):
                MODULE.run_browser(scope, None, {"baseUrl": "http://127.0.0.1:1"}, None, None, None,
                    h1, wrapper, WORKFLOW, None, session, wire, lambda: {}, lambda: True, {}, publish, inspect_only=True)
            publish.assert_not_called()
            wire.send.assert_not_called()

    # a persisted typed Skill+Text input and real hook trace prove activation without synthetic developer text
    def test_native_activation_without_developer_context(self):
        turn = MODULE.COMPLETED_STANDARD_TURN
        skill = Path("/fixture/codex/skills/ralplan/SKILL.md")
        rows = [
            {"type": "event_msg", "timestamp": STAMP, "payload": {"type": "task_started", "turn_id": turn, "root_turn_id": turn}},
            {"type": "event_msg", "timestamp": STAMP, "payload": {"type": "item_completed", "item": {
                "type": "UserMessage", "content": [{"type": "skill", "name": "oh-my-codex:ralplan", "path": str(skill)},
                                                    {"type": "text", "text": MODULE.PROMPT}]}}},
            {"type": "event_msg", "timestamp": STAMP, "payload": {"type": "task_complete", "turn_id": turn,
                "root_turn_id": turn, "last_agent_message": "Actual reviewed planning result."}},
        ]
        self.assertEqual(MODULE.root_turn(rows, OWNER, skill, H1, WORKFLOW), (turn, None))
        scope = SimpleNamespace(root=Path("/fixture"))
        hooks = [{"eventName": event, "source": "plugin", "sourcePath": "<private>/codex/hooks.json", "displayOrder": 1}
                 for event in ("userPromptSubmit", "stop")]
        trace = []
        # native start/completion of both exact approved hook identities is independently mandatory
        for event in ("userPromptSubmit", "stop"):
            for phase, status in (("started", "running"), ("completed", "completed")):
                trace.append({"kind": "hook", "threadId": MODULE.THREAD, "turnId": turn, "event": event,
                    "phase": phase, "runId": event, "status": status, "sourcePathDigest": WORKFLOW.digest(b"/fixture/codex/hooks.json"),
                    "displayOrder": 1})
        trace.append({"kind": "turn", "threadId": MODULE.THREAD, "turnId": turn, "status": "completed", "errorAbsent": True})
        result = MODULE.native_hook_proof(scope, hooks, trace, turn, None, H1, WORKFLOW)
        self.assertTrue(result["approvedNativeHookTraceComplete"])
        self.assertFalse(result["nativeHookAdditionalContextRecorded"])
        self.assertNotIn("nativeActivationSha256", result)
        with self.assertRaises(ValueError):
            MODULE.native_hook_proof(scope, hooks, trace[1:], turn, None, H1, WORKFLOW)
        with self.assertRaises(ValueError):
            MODULE.native_hook_proof(scope, hooks, trace, MODULE.ADVISORY_TURN, None, H1, WORKFLOW)
        runtime = Path("/stock/omx/dist/ralplan/runtime.js")
        invoked = call("exec", code=f'import {{runRalplanConsensus}} from "{runtime}"; await runRalplanConsensus(executor, options);')
        self.assertTrue(MODULE.stock_runtime_invocation([invoked], runtime))
        self.assertFalse(MODULE.stock_runtime_invocation([call("exec", code="text('runRalplanConsensus')")], runtime))

    # result recovery may read consumed admission+refusal but never reopen the preprompt model gate
    def test_completed_evidence_cannot_readmit_prompt(self):
        scope = SimpleNamespace(subpaths={"evidence": Path("/fixture/evidence")})
        present = {*MODULE.RECOVERY_PRIOR_PINS, *MODULE.COMPLETED_RECEIPT_PINS}
        with patch.object(MODULE.os.path, "lexists", side_effect=lambda path: path.name in present):
            MODULE.unused(scope, H1, completed=True)
            with self.assertRaisesRegex(ValueError, "already-claimed"):
                MODULE.unused(scope, H1, resume=True)
            present.remove(MODULE.RECOVERY_FAILURE)
            with self.assertRaisesRegex(ValueError, "recovery-prerequisite"):
                MODULE.unused(scope, H1, completed=True)

    # full historic admission is reconstructed from pinned records, not caller-selected receipt data
    def test_completed_admission_identity(self):
        state = {"agentId": MODULE.AGENT, "conversationId": MODULE.THREAD, "attention": "finished",
                 "settled": True, "queuedCount": 0, "pendingQuestionCount": 0, "hasVisibleQuestion": False,
                 "manualInputOnly": False, "preparing": False, "reconnect": False,
                 "latestSettledId": MODULE.ADVISORY_TURN + ":settled", "latestSettledOutcome": "done"}
        native, _ = inventory(MODULE.OLD_CHILDREN, 0)
        ready = {"type": "standard-ralplan-ready", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                 "state": state, "userIds": ["prior"], "mutationCount": 0, "renderedAgentPanel": True,
                 "mutationFenceClean": True, "nativeChildren": native, "children": [], **catalog_fields(native, [])}
        identity = {"nonce": MODULE.NONCE, "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                    "priorCoordinator": MODULE.RECOVERY_PRIOR, "supervisor": {"pid": MODULE.KEEPER_PID},
                    "controller": {"pid": MODULE.CONTROLLER_PID}}
        frozen = {"exact": True}
        sha = WORKFLOW.digest(MODULE.PROMPT.encode())
        recovery = {"schema": "rac-stock-omx-product-standard-ralplan-preprompt-recovery-claim/v1", **identity,
                    "priorFrontier": frozen, "promptSha256": sha, "priorClaimSha256": MODULE.RECOVERY_PRIOR_PINS[MODULE.CLAIM][1],
                    "priorRefusalSha256": MODULE.RECOVERY_PRIOR_PINS[MODULE.FAILURE][1], "noPriorAdmission": True,
                    "priorPromptAckSent": False, "readOnlyBrowserReady": ready, "planOnly": True}
        recovery_bytes = WORKFLOW.exact_json(recovery)
        admission = {"schema": "rac-stock-omx-product-standard-ralplan-admission/v1", **identity,
                     "priorFrontier": frozen, "browserReady": ready, "exactPromptSha256": sha, "priorCoordinatorExitObserved": True,
                     "legacyFifoLocksHeld": True, "priorAdvisoryRawModeAndTrackerArchived": True, "planOnly": True,
                     "prepromptRecovery": True, "recoveryClaimSha256": WORKFLOW.digest(recovery_bytes)}
        raw = {MODULE.RECOVERY_CLAIM: recovery_bytes, MODULE.ADMISSION: WORKFLOW.exact_json(admission)}
        session = SimpleNamespace(safe_state=lambda *_: True)
        self.assertEqual(MODULE.completed_admission(raw, identity, frozen, session, H1, WORKFLOW), ready)
        altered = {**admission, "exactPromptSha256": "0" * 64}
        with self.assertRaisesRegex(ValueError, "completed-admission"):
            MODULE.completed_admission({**raw, MODULE.ADMISSION: WORKFLOW.exact_json(altered)}, identity, frozen, session, H1, WORKFLOW)

    # read-only completion rechecks exact fresh terminal and role delta, with no historical write receipt claim
    def test_completed_browser_inspection(self):
        before = {"agentId": MODULE.AGENT, "conversationId": MODULE.THREAD, "attention": "finished",
                  "settled": True, "queuedCount": 0, "pendingQuestionCount": 0, "hasVisibleQuestion": False,
                  "manualInputOnly": False, "preparing": False, "reconnect": False,
                  "latestSettledId": MODULE.ADVISORY_TURN + ":settled", "latestSettledOutcome": "done"}
        after = {**before, "latestSettledId": MODULE.COMPLETED_STANDARD_TURN + ":settled"}
        native, _ = inventory(MODULE.OLD_CHILDREN, 0)
        new, _ = inventory(CHILDREN, 3)
        ready = {"type": "standard-ralplan-ready", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                 "state": before, "userIds": ["prior"], "mutationCount": 0, "renderedAgentPanel": True,
                 "mutationFenceClean": True, "nativeChildren": native, "children": [], **catalog_fields(native, [])}
        receipt = {"state": after, "userIds": ["prior", "fresh"], "nativeChildren": native + new, "newChildren": new,
                   "children": [], "promptSha256": WORKFLOW.digest(MODULE.PROMPT.encode()), "observationOnly": True,
                   "historicalFinalBrowserReceiptRecovered": False, "ordinaryPromptWrites": 0, "slashPromptWrites": 0,
                   "questionWrites": 0, "closeWrites": 0, "mutationCount": 0, "renderedAgentPanel": True,
                   "mutationFenceClean": True, "admissionSha256": "a" * 64, **catalog_fields(native + new, [])}
        frame = {"type": "standard-ralplan-completed-inspection", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                 "receipt": receipt}
        session = SimpleNamespace(safe_state=lambda state, *_: state.get("settled") is True and not state["hasVisibleQuestion"])
        self.assertEqual(MODULE.browser_completed_inspection(frame, ready, "a" * 64, session, H1, WORKFLOW), (receipt, CHILDREN))
        for changed in ({**receipt, "state": before}, {**receipt, "state": {**after, "hasVisibleQuestion": True}},
                        {**receipt, "userIds": ["prior", "prior"]}, {**receipt, "historicalFinalBrowserReceiptRecovered": True},
                        {**receipt, "ordinaryPromptWrites": 1}, {**receipt, "admissionSha256": "b" * 64}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                MODULE.browser_completed_inspection({**frame, "receipt": changed}, ready, "a" * 64, session, H1, WORKFLOW)

        terminal = {"type": "standard-ralplan-finished", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                    "status": "complete", "state": after, "effectUnknown": False, "renderedAgentPanel": True, "mutationFenceClean": True,
                    "mutationCount": 0, "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 0, "closeWrites": 0}
        scope = SimpleNamespace(root=Path("/fixture"), provenance=SimpleNamespace(node_entrypoint=Path("/node")),
                                subpaths={"browser": Path("/fixture/browser")})
        child = Mock()
        child.wait.return_value = 0
        child.poll.return_value = 0
        child.stdout.read.return_value = b""
        wrapper = SimpleNamespace(path_is_readonly=lambda _: True, BoundedCollector=lambda _: SimpleNamespace(finish=lambda: (b"", False)))
        h1 = SimpleNamespace(require=require, browser_environment=lambda *_: {})
        wire, publish = SimpleNamespace(send=Mock()), Mock()
        frames = SimpleNamespace(raw=b"", read=Mock(side_effect=[frame, terminal]))
        # observe exact completed browser protocol without any real renderer or dispatch
        with patch.object(MODULE.subprocess, "Popen", return_value=child) as spawn, patch.object(MODULE, "FrameReader", return_value=frames):
            observed = MODULE.run_browser(scope, None, {"baseUrl": "http://127.0.0.1:1"}, None, None, None,
                h1, wrapper, WORKFLOW, None, session, wire, lambda: {}, lambda: True, {}, publish,
                completed_ready=ready, admission_sha="a" * 64)
            self.assertEqual(observed, (receipt, CHILDREN))
            self.assertEqual(spawn.call_args.args[0][-1], "--inspect-completed-only")
            wire.send.assert_not_called()
            publish.assert_not_called()

    # exact prompt cannot drift between coordinator and browser
    def test_prompt(self):
        self.assertEqual(hashlib.sha256(MODULE.PROMPT.encode()).hexdigest(),
                         "784a9fa9a4bb969c9d0a5f1ac3f18f3d42e53be406639f6ff327117fe4a8c263")
        self.assertTrue(MODULE.PROMPT.startswith("$ralplan "))
        self.assertNotIn("--advisory", MODULE.PROMPT)

    # preserve the historical native runtime review filenames and use distinct new standard names
    def test_plan_paths(self):
        self.assertEqual(MODULE.plan_path("prd", old=True), ".omx/plans/prd-qualification-marker-native-runtime.md")
        self.assertEqual(MODULE.plan_path("test-spec", old=True), ".omx/plans/test-spec-qualification-marker-native-runtime.md")
        self.assertEqual(MODULE.plan_path("architect-review", old=True), ".omx/plans/architect-qualification-marker-native-runtime-i1.md")
        self.assertEqual(MODULE.plan_path("critic-review", old=True), ".omx/plans/critic-qualification-marker-native-runtime-i1.md")
        self.assertEqual(MODULE.plan_path("architect-review"), ".omx/plans/architect-review-qualification-marker-standard.md")
        self.assertEqual(MODULE.plan_path("critic-review"), ".omx/plans/critic-review-qualification-marker-standard.md")

    # genuine standard local completion is distinct from strict advisory success
    def test_mode_contract(self):
        MODULE.verify_mode(mode_fixture(), OWNER, TURN, PATHS, CHILDREN, tracker_fixture(), H1)
        mode = mode_fixture()
        mode["workflow_variant"] = "advisory"
        with self.assertRaisesRegex(ValueError, "local-consensus"):
            MODULE.verify_mode(mode, OWNER, TURN, PATHS, CHILDREN, tracker_fixture(), H1)
        mode = mode_fixture()
        mode["host_verified"] = False
        with self.assertRaisesRegex(ValueError, "local-consensus"):
            MODULE.verify_mode(mode, OWNER, TURN, PATHS, CHILDREN, tracker_fixture(), H1)
        mode = mode_fixture()
        mode["ralplan_execution_handoff"]["source"] = "autopilot"
        with self.assertRaisesRegex(ValueError, "local-consensus"):
            MODULE.verify_mode(mode, OWNER, TURN, PATHS, CHILDREN, tracker_fixture(), H1)

    # actual reviewer identity and native terminal completion cannot be substituted
    def test_role_gate_and_tracker(self):
        mode = mode_fixture()
        mode["ralplan_consensus_gate"]["ralplan_critic_review"]["thread_id"] = CHILDREN["architect"]
        with self.assertRaisesRegex(ValueError, "review-evidence"):
            MODULE.verify_mode(mode, OWNER, TURN, PATHS, CHILDREN, tracker_fixture(), H1)
        tracker = tracker_fixture()
        del tracker["sessions"][MODULE.OWNER]["threads"][CHILDREN["critic"]]
        with self.assertRaises((ValueError, TypeError)):
            MODULE.verify_mode(mode_fixture(), OWNER, TURN, PATHS, CHILDREN, tracker, H1)

    # goal creation, nested code-mode entrypoints and implementation roles are all refused
    def test_no_execution_tools(self):
        self.assertEqual(MODULE.no_execution_tools([call("exec", code='text(await tools.exec_command({cmd:"omx ralplan status --json"}))')], H1), ["exec"])
        for row in (
            call("create_goal"), call("functions.update_goal"), call("request_user_input"),
            call("exec", code='await tools.create_goal({ objective: "marker" })'),
            call("exec", code='text(await tools.exec_command({cmd:"omx ultragoal start"}))'),
            call("exec_command", {"cmd": "omx team start"}), call("spawn_agent", {"agent_type": "executor"}),
        ):
            with self.subTest(row=row), self.assertRaisesRegex(ValueError, "unapproved"):
                MODULE.no_execution_tools([row], H1)

    # native child rollouts include inherited parent history; grade only the exact owned turn
    def test_child_proof(self):
        child_turn = "12345678-2222-0000-0000-000000000000"
        older_turn = MODULE.ADVISORY_TURN

        # create actual-shaped native event rows
        def event(kind, own, root, **fields):
            return {"timestamp": STAMP, "type": "event_msg", "payload": {"type": kind, "turn_id": own,
                                                                         "root_turn_id": root, **fields}}

        rows = [
            {"type": "session_meta", "payload": {"id": CHILDREN["planner"], "cwd": "/work", "forked_from_id": MODULE.THREAD,
                "source": {"subagent": {"thread_spawn": {"parent_thread_id": MODULE.THREAD, "agent_role": "planner", "depth": 1}}}}},
            event("task_started", older_turn, older_turn),
            call("request_user_input"),
            event("task_complete", older_turn, older_turn, last_agent_message="earlier parent answer"),
            event("task_started", TURN, TURN),
            call("spawn_agent", {"agent_type": "planner"}),
            event("task_started", child_turn, TURN),
            call("exec", code="text('own planner read')"),
            event("task_complete", child_turn, TURN, last_agent_message="actual\nplanner result"),
        ]
        self.assertEqual(MODULE.child_proof(rows, CHILDREN["planner"], "planner", TURN, Path("/work"), H1, WORKFLOW)["final"],
                         "actual\nplanner result")
        changed = copy.deepcopy(rows)
        changed[-1]["payload"]["root_turn_id"] = older_turn
        invalid = [
            changed,
            rows[:-1],
            rows[:7] + [rows[6]] + rows[7:],
            rows + [event("task_started", "12345678-2223-0000-0000-000000000000", TURN)],
            rows[:-1] + [event("task_complete", "12345678-2223-0000-0000-000000000000", TURN)],
            rows[:7] + [event("turn_aborted", child_turn, TURN)] + rows[7:],
        ]
        # mismatched, duplicate, interrupted or unmatched actual own turns cannot pass
        for altered in invalid:
            with self.subTest(altered=altered), self.assertRaisesRegex(ValueError, "native-child-terminal"):
                MODULE.child_proof(altered, CHILDREN["planner"], "planner", TURN, Path("/work"), H1, WORKFLOW)
        wrong_fork = copy.deepcopy(rows)
        wrong_fork[0]["payload"]["forked_from_id"] = CHILDREN["architect"]
        with self.assertRaisesRegex(ValueError, "child-meta"):
            MODULE.child_proof(wrong_fork, CHILDREN["planner"], "planner", TURN, Path("/work"), H1, WORKFLOW)
        # inherited root calls are excluded, but the same actual own calls are forbidden
        for bad_call, gate in ((call("request_user_input"), "unapproved-tool"),
                               (call("create_goal"), "unapproved-tool"),
                               (call("spawn_agent", {"agent_type": "critic"}), "unexpected-nested-child")):
            with self.subTest(bad_call=bad_call), self.assertRaisesRegex(ValueError, gate):
                MODULE.child_proof(rows[:-1] + [bad_call] + rows[-1:], CHILDREN["planner"], "planner",
                                   TURN, Path("/work"), H1, WORKFLOW)

    # no reused one-use claim, partial archive or old successful result can authorize another attempt
    def test_unused(self):
        scope = SimpleNamespace(subpaths={"evidence": Path("/fixture/evidence")})
        with patch.object(MODULE.os.path, "lexists", return_value=False):
            MODULE.unused(scope, H1)
        for name in MODULE.NEW_NAMES:
            with self.subTest(name=name), patch.object(MODULE.os.path, "lexists", side_effect=lambda path: path.name == name):
                with self.assertRaisesRegex(ValueError, "already-claimed"):
                    MODULE.unused(scope, H1)

    # the only actual signal is SIGTERM to the selected idle test coordinator
    def test_exact_pidfd_handoff(self):
        scope = SimpleNamespace(subpaths={"answers": Path("/fixture/answers")})
        args = SimpleNamespace(prior_coordinator_pid=MODULE.PRIOR_PID)
        prior = {"pid": MODULE.PRIOR_PID, "fifos": {name: (1, i) for i, name in enumerate(MODULE.OLD_FIFOS)}}
        poll = SimpleNamespace(register=lambda *args: None, poll=lambda *args: [(123, 1)])
        with patch.object(MODULE, "prior_coordinator", return_value=prior), patch.object(MODULE.os, "pidfd_open", return_value=123) as open_pidfd, \
             patch.object(MODULE.signal, "pidfd_send_signal") as send, patch.object(MODULE.select, "poll", return_value=poll), \
             patch.object(MODULE, "fifo_fd", side_effect=[41, 42, 43]), patch.object(MODULE.os, "close"), \
             patch.object(MODULE.fcntl, "flock") as locks, contextlib.ExitStack() as stack:
            MODULE.handoff(scope, H1, None, args, prior, lambda: {"same": True}, {"same": True}, stack)
            open_pidfd.assert_called_once_with(MODULE.PRIOR_PID)
            send.assert_called_once_with(123, signal.SIGTERM)
            self.assertEqual(locks.call_count, 3)

    # changed identity or frontier must fail before any process receives a signal
    def test_handoff_drift(self):
        args = SimpleNamespace(prior_coordinator_pid=MODULE.PRIOR_PID)
        for seen, frontier in (({"pid": 1}, True), ({"pid": MODULE.PRIOR_PID}, False)):
            with patch.object(MODULE, "prior_coordinator", return_value=seen), patch.object(MODULE.os, "pidfd_open", return_value=123), \
                 patch.object(MODULE.os, "close"), patch.object(MODULE.signal, "pidfd_send_signal") as send, contextlib.ExitStack() as stack:
                with self.assertRaisesRegex(ValueError, "drift"):
                    MODULE.handoff(None, H1, None, args, {"pid": MODULE.PRIOR_PID}, lambda: frontier, True, stack)
                send.assert_not_called()

    # the known public catalog gap cannot erase genuine native role proof or become a parity pass
    def test_partial_public_catalog_is_separate_result(self):
        state = {"agentId": MODULE.AGENT, "conversationId": MODULE.THREAD, "attention": "finished",
                 "settled": True, "queuedCount": 0, "pendingQuestionCount": 0, "hasVisibleQuestion": False,
                 "manualInputOnly": False, "preparing": False, "reconnect": False,
                 "latestSettledId": MODULE.ADVISORY_TURN + ":settled", "latestSettledOutcome": "done"}
        session = SimpleNamespace(safe_state=lambda *_: True)
        native, display = inventory(MODULE.OLD_CHILDREN, 0)
        new, new_display = inventory(CHILDREN, 3)
        ready = {"type": "standard-ralplan-ready", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                 "state": state, "userIds": ["prior"], "mutationCount": 0, "renderedAgentPanel": True,
                 "mutationFenceClean": True, "nativeChildren": native, "children": [], **catalog_fields(native, [])}
        MODULE.browser_ready(ready, session, H1)
        receipt = {"state": state, "userIds": ["prior", "fresh"], "nativeChildren": native + new,
                   "newChildren": new, "children": [], "promptSha256": WORKFLOW.digest(MODULE.PROMPT.encode()),
                   "mutationCount": 1, "ordinaryPromptWrites": 1, "slashPromptWrites": 0, "questionWrites": 0,
                   "closeWrites": 0, "renderedAgentPanel": True, "mutationFenceClean": True,
                   **catalog_fields(native + new, [])}
        frame = {"type": "standard-ralplan-complete", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD, "receipt": receipt}
        self.assertEqual(MODULE.browser_complete(frame, ready, session, H1, WORKFLOW), CHILDREN)
        proof = MODULE.planning_catalog_receipt(ready, receipt)
        self.assertTrue(proof["planningWorkflowOnly"])
        self.assertFalse(proof["fullOperatorParityClaimed"])
        self.assertFalse(proof["publicChildInventoryComplete"])
        self.assertEqual(proof["publicChildInventoryStatus"], "failed")
        self.assertEqual(proof["publicChildInventoryBefore"]["nativeCount"], 3)
        self.assertEqual(proof["publicChildInventoryAfter"]["nativeCount"], 6)
        self.assertEqual(proof["publicChildInventoryAfter"]["publicCount"], 0)
        # a genuine partial subset is valid; false complete claim or role multiplicity is not
        partial = {**ready, "children": display[:1], **catalog_fields(native, display[:1])}
        MODULE.browser_ready(partial, session, H1)
        overrole = [display[0], {**display[0], "key": "z" * 43}]
        invalid = [
            {**ready, "publicChildInventoryComplete": True},
            {**ready, "missingPublicRoleCounts": {**ready["missingPublicRoleCounts"], "planner": False}},
            {**ready, "children": overrole, **catalog_fields(native, overrole)},
            {**ready, "nativeChildren": native[:-1], **catalog_fields(native[:-1], [])},
        ]
        # changing private roles or omitting the separate catalog failure must never qualify
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(ValueError):
                MODULE.browser_ready(value, session, H1)
        incomplete_native = {**receipt, "nativeChildren": native + new[:-1], "newChildren": new[:-1],
                             **catalog_fields(native + new[:-1], [])}
        with self.assertRaises(ValueError):
            MODULE.browser_complete({**frame, "receipt": incomplete_native}, ready, session, H1, WORKFLOW)

    # a genuine browser receipt must retain history and prove three distinct new actual roles
    def test_browser_receipt_and_refusals(self):
        state = {"agentId": MODULE.AGENT, "conversationId": MODULE.THREAD, "attention": "finished",
                 "settled": True, "queuedCount": 0, "pendingQuestionCount": 0, "hasVisibleQuestion": False,
                 "manualInputOnly": False, "preparing": False, "reconnect": False,
                 "latestSettledId": MODULE.ADVISORY_TURN + ":settled", "latestSettledOutcome": "done"}
        session = SimpleNamespace(safe_state=lambda value, *_: value == state)
        native, display = inventory(MODULE.OLD_CHILDREN, 0)
        new, new_display = inventory(CHILDREN, 3)
        ready = {"type": "standard-ralplan-ready", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                 "state": state, "userIds": ["prior"], "mutationCount": 0, "renderedAgentPanel": True,
                 "mutationFenceClean": True, "nativeChildren": native, "children": display, **catalog_fields(native, display)}
        MODULE.browser_ready(ready, session, H1)
        receipt = {"state": state, "userIds": ["prior", "fresh"], "nativeChildren": native + new,
                   "newChildren": new, "children": display + new_display, "promptSha256": WORKFLOW.digest(MODULE.PROMPT.encode()),
                   "mutationCount": 1, "ordinaryPromptWrites": 1, "slashPromptWrites": 0, "questionWrites": 0,
                   "closeWrites": 0, "renderedAgentPanel": True, "mutationFenceClean": True,
                   **catalog_fields(native + new, display + new_display)}
        frame = {"type": "standard-ralplan-complete", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD, "receipt": receipt}
        self.assertEqual(MODULE.browser_complete(frame, ready, session, H1, WORKFLOW), CHILDREN)
        for key, value in (("questionWrites", 1), ("newChildren", native), ("userIds", ["prior", "prior"])):
            altered = copy.deepcopy(frame)
            altered["receipt"][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                MODULE.browser_complete(altered, ready, session, H1, WORKFLOW)
        terminal = {**receipt, "type": "standard-ralplan-finished", "agentId": MODULE.AGENT, "conversationId": MODULE.THREAD,
                    "status": "complete", "effectUnknown": False}
        MODULE.browser_terminal(terminal, session, H1)
        with self.assertRaises(ValueError):
            MODULE.browser_terminal({**terminal, "effectUnknown": True}, session, H1)

    # an old nonauthorizing failed closeout must fold the actual immutable event, not its raw pending base
    def test_prior_failed_advisory_fence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / "state"
            generation = "old-generation"
            advisory = state / "ralplan-advisory"
            folder = advisory / generation
            folder.mkdir(parents=True)
            mode = dict(workflow_variant="advisory", active=False, current_phase="failed", status="failed",
                        error="ralplan_advisory_tracker_evidence_invalid", session_id=MODULE.OWNER,
                        thread_id=MODULE.THREAD, turn_id=None, advisory_closing_turn_id=MODULE.ADVISORY_TURN,
                        planning_complete=False, host_verified=False,
                        execution_handoff_authorized=False, ralplan_consensus_gate={"complete": False},
                        advisory_generation_id=generation)
            base = dict(state="pending_closeout", sequence=0, generation_id=generation, session_id=MODULE.OWNER,
                        root_thread_id=MODULE.THREAD, evidence_bundle_sha256="bundle", activation_turn_id=MODULE.ADVISORY_TURN,
                        closing_turn_id=MODULE.ADVISORY_TURN)
            terminal = {**base, "state": "abandoned", "sequence": 1, "outcome": "failed", "integrity_status": "proven",
                        "previous_event_sha256": WORKFLOW.digest(WORKFLOW.exact_json(base) + b"\n")}
            activation = dict(generation_id=generation, session_id=MODULE.OWNER, root_thread_id=MODULE.THREAD,
                              activation_turn_id=MODULE.ADVISORY_TURN)
            journal = dict(generation_id=generation, phase="committed", outcome="failed", integrity_status="proven",
                           evidence_bundle_sha256="bundle")
            files = {advisory / "current.json": {"generation_id": generation}, folder / "activation.json": activation,
                     folder / "fence.json": base, folder / "fence-event-0001.json": terminal,
                     folder / "closeout-journal.json": journal}
            # all files are inert synthetic proof assets, never the live fixture
            for path, value in files.items():
                path.write_bytes(WORKFLOW.exact_json(value) + b"\n")
            scope = SimpleNamespace(root=root)
            raw = WORKFLOW.exact_json(mode)
            frozen = MODULE.prior_advisory(scope, state, raw, H1, WORKFLOW)
            self.assertEqual(frozen[folder / "fence.json"], WORKFLOW.exact_json(base) + b"\n")
            # the real shell bootstrap can omit generic turn_id; its published closing turn is authoritative
            omitted_turn = {key: value for key, value in mode.items() if key != "turn_id"}
            self.assertEqual(MODULE.prior_advisory(scope, state, WORKFLOW.exact_json(omitted_turn), H1, WORKFLOW), frozen)
            for changed in ({**mode, "advisory_closing_turn_id": TURN}, {**mode, "turn_id": TURN}):
                with self.assertRaisesRegex(ValueError, "prior-advisory-failed"):
                    MODULE.prior_advisory(scope, state, WORKFLOW.exact_json(changed), H1, WORKFLOW)
            for path, changed in ((folder / "fence-event-0001.json", {**terminal, "previous_event_sha256": "bad"}),
                                  (folder / "closeout-journal.json", {**journal, "phase": "prepared"})):
                prior = path.read_bytes()
                path.write_bytes(WORKFLOW.exact_json(changed))
                with self.assertRaisesRegex(ValueError, "prior-"):
                    MODULE.prior_advisory(scope, state, raw, H1, WORKFLOW)
                path.write_bytes(prior)

    # a real native goal row or an execution artifact must prevent qualification
    def test_goal_absence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            codex, work, base, state = [root / name for name in ("codex", "work", "owner", "state")]
            for folder in (codex, work, base, state):
                folder.mkdir()
            db = codex / "goals_1.sqlite"
            db.write_bytes(b"synthetic goal DB metadata only")
            scope = SimpleNamespace(root=root, subpaths={"workspace": work, "codexHome": codex})
            queries = []
            counts = {"thread_goals": 0, "thread_goal_continuation_deferrals": 0}

            # mock actual sqlite operations without creating or updating a goal database
            def execute(query):
                queries.append(query)
                table = query.split()[-1]
                return SimpleNamespace(fetchone=lambda: (counts.get(table, 0),))

            connection = SimpleNamespace(execute=execute, close=lambda: None)
            with patch.object(MODULE.sqlite3, "connect", return_value=connection) as connect:
                result = MODULE.goal_artifacts(scope, base, state, H1, WORKFLOW)
                self.assertEqual(result, {"threadGoals": 0, "continuationDeferrals": 0})
                self.assertEqual(connect.call_args.args[0], db.as_uri() + "?mode=ro&immutable=1")
                self.assertIn("PRAGMA query_only=ON", queries)
                counts["thread_goals"] = 1
                with self.assertRaisesRegex(ValueError, "unapproved-native-goal"):
                    MODULE.goal_artifacts(scope, base, state, H1, WORKFLOW)
                counts["thread_goals"] = 0
                (work / ".omx").mkdir()
                (work / ".omx/ultragoal").mkdir()
                with self.assertRaisesRegex(ValueError, "unapproved-goal-artifact"):
                    MODULE.goal_artifacts(scope, base, state, H1, WORKFLOW)

    # even an empty new directory outside permitted planning paths changes the effect frontier
    def test_nonplanning_workspace_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scope = SimpleNamespace(root=root, subpaths={"workspace": root / "workspace"})
            work = scope.subpaths["workspace"]
            work.mkdir()
            (work / ".omx").mkdir()
            self.assertEqual(MODULE.nonplanning_files(scope, H1, WORKFLOW), {})
            (work / "unapproved").mkdir()
            self.assertEqual(MODULE.nonplanning_files(scope, H1, WORKFLOW), {"unapproved": "directory"})
            (work / "qualification.txt").write_bytes(b"unexpected")
            with self.assertRaisesRegex(ValueError, "implementation"):
                MODULE.nonplanning_files(scope, H1, WORKFLOW)

    # unexpected failures disclose only fixed category and numeric own-source line
    def test_private_diagnostic(self):
        try:
            MODULE.child_inventory([None], H1)
        except AttributeError as error:
            diagnostic = MODULE.private_diagnostic(error)
            self.assertEqual(diagnostic["exceptionKind"], "AttributeError")
            self.assertIsInstance(diagnostic["sourceLine"], int)
            self.assertEqual(set(diagnostic), {"exceptionKind", "sourceLine"})
        else:
            self.fail("expected synthetic failure")
        private_error = KeyError("not for output: private-value")
        self.assertEqual(MODULE.private_diagnostic(private_error), {"exceptionKind": "KeyError", "sourceLine": None})
        self.assertEqual(MODULE.private_diagnostic(Exception("private-content")), {"exceptionKind": "unknown", "sourceLine": None})

    # coalesced blocked and terminal frames must never become a false success
    def test_frame_reader(self):
        reader_fd, writer_fd = os.pipe()
        with os.fdopen(reader_fd, "rb") as reader, os.fdopen(writer_fd, "wb") as writer:
            writer.write(b'{"type":"blocked"}\n{"type":"finished"}\n')
            writer.flush()
            frames = MODULE.FrameReader(reader, H1)
            self.assertEqual(frames.read(1), {"type": "blocked"})
            self.assertEqual(frames.read(1), {"type": "finished"})


if __name__ == "__main__":
    unittest.main()
