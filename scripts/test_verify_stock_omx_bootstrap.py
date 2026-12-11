#!/usr/bin/env python3
"""Focused offline tests for the visible stock OMX bootstrap owner gate."""

from __future__ import annotations

import hashlib
import json
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest import mock

from stock_omx_test_support import load_script

MODULE = load_script("verify_stock_omx_bootstrap", "verify-stock-omx-bootstrap.py", register=True)


def expectation():
    """Return one exact private owner/thread/turn identity."""
    return MODULE.BootstrapExpectation(
        owner_id="owner-1",
        thread_id="thread-1",
        turn_id="turn-bootstrap-1",
        native_pid=41,
        native_start_ticks=9001,
    )


def valid_events():
    """Return actual-observation shapes for selected startup and native owner."""
    return [
        {"kind": "initialized"},
        {"kind": "thread_selected", "thread_id": "thread-1"},
        {"kind": "bootstrap_turn_started", "thread_id": "thread-1",
         "turn_id": "turn-bootstrap-1", "visible": True},
        {"kind": "native_session_start", "owner_id": "owner-1", "thread_id": "thread-1",
         "turn_id": "turn-bootstrap-1", "native_pid": 41, "native_start_ticks": 9001},
    ]


PROFILE = Path("/tmp/private-fixture")
ACTIVATION_WORKSPACE = Path("/tmp/private-workspace")
ACTIVATION_THREAD_ID = "019b0053-f4c5-7e19-8000-000000000001"
ACTIVATION_TURN_ID = "turn-activation-1"


def hook_review():
    """Use synthetic exact reviewed native inventory rows for wire-evidence tests."""
    return {"hooks": [
        {"key": f"<private-profile>/hooks.json:session_start:{index}:0",
         "eventName": "sessionStart", "displayOrder": order,
         "currentHash": f"sha256:{str(index + 1) * 64}", "trustStatus": "untrusted"}
        for index, order in enumerate((4, 5))
    ]}


def valid_notifications():
    """Return the exact Codex native hook/turn notification wire contract."""
    notifications = []
    for method in ("hook/started", "hook/completed"):
        for order in (4, 5):
            status = "running" if method == "hook/started" else "completed" if order == 4 else "stopped"
            entries = [{"kind": "stop", "text": "RAC visible no-model initialization complete"}] if status == "stopped" else []
            run = {"id": f"session-start:{order}:{PROFILE / 'hooks.json'}",
                   "eventName": "sessionStart", "source": "user", "sourcePath": str(PROFILE / "hooks.json"),
                   "handlerType": "command", "executionMode": "sync", "scope": "thread", "displayOrder": order,
                   "status": status, "entries": entries}
            notifications.append({"method": method, "params": {"threadId": "thread-1",
                                  "turnId": "turn-bootstrap-1", "run": run}})
    notifications.append({"method": "turn/completed", "params": {"threadId": "thread-1",
                          "turn": {"id": "turn-bootstrap-1", "status": "completed", "items": [], "error": None}}})
    return notifications


def valid_start_response():
    """Return one exact fresh fenced root from native thread/start."""
    thread = {
        "id": ACTIVATION_THREAD_ID, "sessionId": ACTIVATION_THREAD_ID,
        "parentThreadId": None, "forkedFromId": None, "ephemeral": False,
        "turns": [], "cwd": str(ACTIVATION_WORKSPACE),
        "modelProvider": "rac_activation_fence", "model": MODULE.FIXTURE_MODEL,
    }
    return {
        "thread": thread, "cwd": str(ACTIVATION_WORKSPACE),
        "modelProvider": "rac_activation_fence", "model": MODULE.FIXTURE_MODEL,
    }


def valid_activation_notifications():
    """Return real native startup lifecycle followed by reviewed hook receipts."""
    notifications = [
        {"method": "thread/started", "params": {"thread": valid_start_response()["thread"]}},
        {"method": "thread/status/changed", "params": {
            "threadId": ACTIVATION_THREAD_ID,
            "status": {"type": "active", "activeFlags": []},
        }},
        {"method": "turn/started", "params": {
            "threadId": ACTIVATION_THREAD_ID,
            "turn": {"id": ACTIVATION_TURN_ID, "status": "inProgress", "items": []},
        }},
    ]
    receipts = deepcopy(valid_notifications())
    # bind the reviewed fixture receipts to the actual fresh startup identity
    for event in receipts:
        event["params"]["threadId"] = ACTIVATION_THREAD_ID
    # bind each hook notification to the exact startup turn
    for event in receipts[:-1]:
        event["params"]["turnId"] = ACTIVATION_TURN_ID
    receipts[-1]["params"]["turn"]["id"] = ACTIVATION_TURN_ID
    notifications.extend(receipts)
    notifications.append({"method": "thread/status/changed", "params": {
        "threadId": ACTIVATION_THREAD_ID, "status": {"type": "idle"},
    }})
    return notifications


def evaluate(events, *, notifications=None, model_attempts=0, trusted_rows=None):
    """Supply separately measured fence and reviewed native wire receipts."""
    review = hook_review()
    if trusted_rows is None:
        trusted_rows = [{**row, "trustStatus": "trusted"} for row in review["hooks"]]
    return MODULE.evaluate_bootstrap(
        events, expectation(), notifications=valid_notifications() if notifications is None else notifications,
        review=review, trusted_rows=trusted_rows, profile=PROFILE, model_attempts=model_attempts,
    )


def assert_failure(testcase, events, gate: str, **kwargs) -> None:
    """Require one classified fail-closed verdict."""
    with testcase.assertRaises(MODULE.BootstrapFailure) as raised:
        evaluate(events, **kwargs)
    testcase.assertEqual(raised.exception.gate, gate)


def assert_source_failure(testcase, gate: str, operation) -> None:
    """Require one pure activation-source gate to fail closed."""
    with testcase.assertRaises(MODULE.BootstrapFailure) as raised:
        operation()
    testcase.assertEqual(raised.exception.gate, gate)


class BootstrapSuccessTests(unittest.TestCase):
    """Lock the exact native stopped bootstrap sequence."""

    def test_exact_visible_stopped_sequence_proves_owner(self):
        """Admit the candidate only after real hook and empty completed turn evidence."""
        result = evaluate(valid_events())
        self.assertEqual(result.state, "owner-proved")
        self.assertTrue(result.owner_proved)
        self.assertEqual(result.model_requests, 0)
        self.assertEqual(result.prompt_admissions, 0)

    def test_initialization_must_precede_thread_selection(self):
        """Reject a thread that appears before app-server initialization."""
        events = valid_events()
        events[0], events[1] = events[1], events[0]
        assert_failure(self, events, "event-order")

    def test_native_hook_completion_order_is_independent(self):
        """Concurrent native completion order need not equal declaration order."""
        receipts = valid_notifications()
        receipts[2], receipts[3] = receipts[3], receipts[2]
        self.assertTrue(evaluate(valid_events(), notifications=receipts).owner_proved)

    def test_hidden_or_missing_visibility_is_refused(self):
        """Never hide an initialization turn from the operator."""
        for visibility in (False, None):
            events = valid_events()
            events[2]["visible"] = visibility
            assert_failure(self, events, "event-order")


class OwnerProofRejectionTests(unittest.TestCase):
    """Reject missing, foreign, duplicate or permissive native evidence."""

    def test_missing_session_start_never_proves_owner(self):
        """Reject a stopped turn without genuine owner evidence."""
        assert_failure(self, valid_events()[:-1], "native-session-start")

    def test_foreign_session_start_never_proves_owner(self):
        """Reject owner evidence from another exact native birth."""
        for field, value in (("native_start_ticks", 9002), ("owner_id", "foreign"), ("native_pid", 42)):
            events = valid_events()
            events[3][field] = value
            assert_failure(self, events, "native-session-start")

    def test_duplicate_session_start_never_proves_owner(self):
        """Reject ambiguous duplicate owner evidence."""
        events = valid_events()
        events.append(dict(events[-1]))
        assert_failure(self, events, "duplicate-owner-proof")

    def test_fake_continue_false_evidence_is_not_a_native_stop(self):
        """Reject the historical synthetic marker independently of hook receipts."""
        events = valid_events()
        events.insert(3, {"kind": "activation_stop", "continue": False})
        assert_failure(self, events, "unexpected-event")

    def test_missing_or_failed_stopper_never_proves_owner(self):
        """Require the exact trusted stopper's real Stopped completion."""
        for status in ("completed", "failed", "blocked"):
            receipts = valid_notifications()
            receipts[3]["params"]["run"]["status"] = status
            assert_failure(self, valid_events(), "bootstrap-stop", notifications=receipts)
        assert_failure(self, valid_events(), "bootstrap-stop", notifications=valid_notifications()[:-2])

    def test_failed_stock_initializer_is_not_masked_by_stopper(self):
        """A successful stop cannot conceal failed native OMX initialization."""
        receipts = valid_notifications()
        receipts[2]["params"]["run"]["status"] = "failed"
        assert_failure(self, valid_events(), "bootstrap-stop", notifications=receipts)

    def test_foreign_hook_identity_or_missing_stop_reason_is_refused(self):
        """Require exact native source, order, run ID and reported stop entry."""
        for field, value in (("id", "foreign-run"), ("sourcePath", "/tmp/foreign/hooks.json"),
                             ("displayOrder", 4), ("executionMode", "async"), ("entries", [])):
            receipts = valid_notifications()
            receipts[3]["params"]["run"][field] = value
            assert_failure(self, valid_events(), "bootstrap-stop", notifications=receipts)

    def test_terminal_turn_must_be_actual_completed_empty_shape(self):
        """Reject synthetic stopped status or any recorded item as settlement proof."""
        for field, value in (("status", "stopped"), ("items", [{"type": "userMessage"}])):
            receipts = valid_notifications()
            receipts[-1]["params"]["turn"][field] = value
            assert_failure(self, valid_events(), "bootstrap-stop", notifications=receipts)

    def test_cross_thread_and_turn_receipts_are_refused(self):
        """Bind each native event to the one selected startup turn."""
        for field, gate in (("threadId", "activation-thread"), ("turnId", "activation-turn")):
            receipts = valid_notifications()
            receipts[3]["params"][field] = "foreign"
            assert_failure(self, valid_events(), gate, notifications=receipts)


class NoModelAuthorityTests(unittest.TestCase):
    """Keep operator and inference authority closed during activation."""

    def test_model_request_invalidates_bootstrap(self):
        """Reject positive provider attempts and missing independent measurement."""
        for attempts in (1, None, False):
            assert_failure(self, valid_events(), "no-model", model_attempts=attempts)
        assert_failure(self, [*valid_events(), {"kind": "model_request"}], "no-model")

    def test_human_question_and_approval_invalidates_bootstrap(self):
        """Reject every operator callback during activation without answering."""
        for callback in ("request_user_input", "command_approval", "file_approval"):
            assert_failure(self, [*valid_events(), {"kind": callback}], "unexpected-callback")

    def test_user_prompt_submit_and_normal_admission_invalidates_bootstrap(self):
        """Reject activation text becoming ordinary conversation input."""
        for event in ("user_prompt_submit", "prompt_admitted"):
            assert_failure(self, [*valid_events(), {"kind": event}], "prompt-admission")

    def test_native_trust_readback_must_match_exact_review(self):
        """A failed trust reload cannot establish the native run mapping."""
        rows = [{**row, "trustStatus": "trusted"} for row in hook_review()["hooks"]]
        rows[0]["currentHash"] = "sha256:" + "f" * 64
        assert_failure(self, valid_events(), "hook-trust-readback", trusted_rows=rows)


class ClosedStateMachineTests(unittest.TestCase):
    """Reject extra state and multiple conversation selection."""

    def test_second_thread_selection_is_rejected(self):
        """Bind activation to one selected native thread."""
        events = valid_events()
        events.insert(2, {"kind": "thread_selected", "thread_id": "thread-2"})
        assert_failure(self, events, "selected-thread")

    def test_unknown_event_is_rejected(self):
        """Keep the bootstrap vocabulary closed and reviewable."""
        assert_failure(self, [*valid_events(), {"kind": "unreviewed_extension"}], "unexpected-event")

    def test_events_after_completed_turn_are_rejected(self):
        """Prevent later native receipts from rewriting the verdict."""
        receipts = valid_notifications()
        receipts.append(dict(receipts[0]))
        assert_failure(self, valid_events(), "activation-thread", notifications=receipts)


class ReviewBindingTests(unittest.TestCase):
    """Lock exact native trust request construction without executing any write."""

    def test_projection_redacts_only_command_and_cannot_authorize_relocation(self):
        """Retain native hashes and refuse a changed command under a prior approval."""
        review = {"declarationSha256": "d" * 64, "hooks": [
            {"command": '"/first-checkout/bin/node" "/first-checkout/hook.js"', "currentHash": "sha256:" + "a" * 64},
        ]}
        digest = MODULE.review_digest(review)
        projection = MODULE.review_projection(review)
        artifact = {"reviewDigest": digest, "reviewProjection": projection}
        self.assertNotIn("/first-checkout/", json.dumps(projection))
        self.assertEqual(projection["hooks"][0]["currentHash"], review["hooks"][0]["currentHash"])
        self.assertTrue(MODULE.matches_review_receipt(artifact, review, digest))
        changed = deepcopy(review)
        changed["hooks"][0]["command"] = changed["hooks"][0]["command"].replace("/first-checkout/", "/another-checkout/")
        self.assertFalse(MODULE.matches_review_receipt(artifact, changed, digest))
        # a changed tracked projection cannot make the original raw digest transferable
        artifact["reviewProjection"] = MODULE.review_projection(changed)
        self.assertFalse(MODULE.matches_review_receipt(artifact, changed, digest))
        self.assertFalse(MODULE.matches_review_receipt(artifact, changed, MODULE.review_digest(changed)))

    def read_review(self):
        """Read the redacted independently reproduced review, not a live profile."""
        return json.loads(MODULE.REVIEW_ARTIFACT.read_text())

    def test_review_digest_matches_retained_artifact(self):
        """Bind the current review to the exact ten native declaration hashes."""
        review, _declarations = fixture_review(self.read_review())
        digest = MODULE.review_digest(review)
        request = MODULE.exact_trust_edit(review, digest, PROFILE)
        self.assertEqual(request["edits"][0]["keyPath"], "hooks.state")
        self.assertEqual(len(request["edits"][0]["value"]), 10)
        self.assertTrue(request["reloadUserConfig"])
        self.assertTrue(all(key.startswith("/tmp/private-fixture/hooks.json:") for key in request["edits"][0]["value"]))
        self.assertEqual(
            {key: value["trusted_hash"] for key, value in request["edits"][0]["value"].items()},
            {row["key"].replace("<private-profile>", str(PROFILE), 1): row["currentHash"] for row in review["hooks"]},
        )
        projection = self.read_review()["reviewProjection"]
        # even explicitly hashing copied metadata cannot make it fresh native inventory
        with self.assertRaises(MODULE.BootstrapFailure):
            MODULE.exact_trust_edit(projection, MODULE.review_digest(projection), PROFILE)

    def test_retained_review_matches_current_declarations_and_stop_asset(self):
        """Reject a self-consistent but stale review after a declaration edit."""
        receipt = self.read_review()
        projection = receipt["reviewProjection"]
        review, declarations = fixture_review(receipt)
        inventory = {"data": [{"cwd": str(ACTIVATION_WORKSPACE), "errors": [], "warnings": [],
                               "hooks": [{**row,
                                          "key": row["key"].replace("<private-profile>", str(PROFILE), 1),
                                          "sourcePath": str(PROFILE / "hooks.json")} for row in review["hooks"]]}]}
        self.assertEqual(MODULE.review_inventory(inventory, declarations, PROFILE, ACTIVATION_WORKSPACE), review["hooks"])
        self.assertEqual(projection["profilePolicy"], MODULE.REVIEW_PROFILE_POLICY)
        self.assertEqual(projection["assets"]["activationStop"], hashlib.sha256(MODULE.STOP_SCRIPT.read_bytes()).hexdigest())
        self.assertTrue(all(row["async"] is False for row in projection["hooks"]))
        self.assertEqual(len({row["displayOrder"] for row in projection["hooks"]}), 10)
        # the same read-only inventory check independently proves an installation at either coordinate
        relocated, relocated_declarations = fixture_review(receipt, root=Path("/another-checkout"))
        assert_source_failure(self, "hook-inventory", lambda: MODULE.review_inventory(inventory, relocated_declarations, PROFILE, ACTIVATION_WORKSPACE))
        relocated_commands = {row["key"]: row["command"] for row in relocated["hooks"]}
        # a matching relocated inventory is accepted only under its own exact declaration
        for row in inventory["data"][0]["hooks"]:
            row["command"] = relocated_commands[row["key"].replace(str(PROFILE), "<private-profile>", 1)]
        self.assertEqual(MODULE.review_inventory(inventory, relocated_declarations, PROFILE, ACTIVATION_WORKSPACE), relocated["hooks"])

    def test_wrong_digest_and_drift_never_construct_trust_edit(self):
        """Reject a different approval or any changed declaration hash."""
        review, _declarations = fixture_review(self.read_review())
        digest = MODULE.review_digest(review)
        with self.assertRaises(MODULE.BootstrapFailure):
            MODULE.exact_trust_edit(review, "sha256:" + "0" * 64, PROFILE)
        review["hooks"][0]["currentHash"] = "sha256:" + "f" * 64
        with self.assertRaises(MODULE.BootstrapFailure):
            MODULE.exact_trust_edit(review, digest, PROFILE)

    def test_readback_requires_every_exact_reviewed_status(self):
        """A partial or changed native trust result never admits activation."""
        review, _declarations = fixture_review(self.read_review())
        trusted = [{**row, "trustStatus": "trusted"} for row in review["hooks"]]
        MODULE.validate_trusted_readback(review, trusted)
        trusted[0]["trustStatus"] = "untrusted"
        with self.assertRaises(MODULE.BootstrapFailure):
            MODULE.validate_trusted_readback(review, trusted)


def fixture_review(receipt, *, root=Path("/first-checkout")):
    """Supply raw exact commands from a synthetic checkout, never from retained host state."""
    review = deepcopy(receipt["reviewProjection"])
    declarations = MODULE.stock_declarations(root / "bin/node", root / "dist/scripts/codex-native-hook.js")
    commands = {key: command for key, _event, _matcher, command in MODULE.expected_declaration_rows(declarations)}
    # recover only synthetic commands from independently generated fixture declarations
    for row in review["hooks"]:
        del row["commandSha256"]
        row["command"] = commands[row["key"]]
    review["declarationSha256"] = hashlib.sha256(MODULE.json_bytes(declarations)).hexdigest()
    return review, declarations


class ActualActivationSourceTests(unittest.TestCase):
    """Lock the actual review, thread/start and native lifecycle source gates."""

    def read_review(self):
        """Read the exact retained ten-hook review artifact."""
        return json.loads(MODULE.REVIEW_ARTIFACT.read_text())

    def test_approved_review_accepts_only_the_exact_retained_artifact(self):
        """Accept the explicit digest and refuse approval or declaration drift."""
        artifact = self.read_review()
        self.assertEqual(
            artifact["reviewDigest"],
            "sha256:2fe79c338aad3177e33e389bdcde1aff74467d9f13686e7bf51a0561d5b88646",
        )
        review, _declarations = fixture_review(artifact)
        digest = MODULE.review_digest(review)
        # a fresh checkout cannot use the historical approval
        assert_source_failure(
            self, "hook-trust-review",
            lambda: MODULE.approved_review(review, artifact["reviewDigest"]),
        )

        receipt = {"reviewDigest": digest, "reviewProjection": MODULE.review_projection(review)}
        with tempfile.TemporaryDirectory() as directory:
            receipt_path = Path(directory) / "review.json"
            receipt_path.write_text(json.dumps(receipt))
            with mock.patch.object(MODULE, "REVIEW_ARTIFACT", receipt_path):
                MODULE.approved_review(review, digest)
                assert_source_failure(
                    self, "hook-trust-review",
                    lambda: MODULE.approved_review(review, "sha256:" + "0" * 64),
                )
                changed_review = deepcopy(review)
                changed_review["hooks"][0]["currentHash"] = "sha256:" + "f" * 64
                assert_source_failure(
                    self, "hook-trust-review",
                    lambda: MODULE.approved_review(changed_review, digest),
                )
                receipt["reviewProjection"]["hooks"][0]["currentHash"] = "sha256:" + "e" * 64
                receipt_path.write_text(json.dumps(receipt))
                assert_source_failure(
                    self, "hook-trust-review",
                    lambda: MODULE.approved_review(review, digest),
                )

    def test_selected_start_thread_requires_fresh_uuidv7_root_and_fence(self):
        """Accept one empty root with matching response and provider identities."""
        response = valid_start_response()
        self.assertEqual(
            MODULE.selected_start_thread(response, ACTIVATION_WORKSPACE),
            ACTIVATION_THREAD_ID,
        )

        wrong_uuid = deepcopy(response)
        wrong_uuid["thread"]["id"] = "019b0053-f4c5-4e19-8000-000000000001"
        wrong_uuid["thread"]["sessionId"] = wrong_uuid["thread"]["id"]
        assert_source_failure(
            self, "selected-thread",
            lambda: MODULE.selected_start_thread(wrong_uuid, ACTIVATION_WORKSPACE),
        )
        child = deepcopy(response)
        child["thread"]["parentThreadId"] = "foreign-parent"
        assert_source_failure(
            self, "selected-thread",
            lambda: MODULE.selected_start_thread(child, ACTIVATION_WORKSPACE),
        )
        unfenced = deepcopy(response)
        unfenced["modelProvider"] = "openai"
        assert_source_failure(
            self, "selected-thread",
            lambda: MODULE.selected_start_thread(unfenced, ACTIVATION_WORKSPACE),
        )
        unfenced_thread = deepcopy(response)
        unfenced_thread["thread"]["modelProvider"] = "openai"
        assert_source_failure(
            self, "selected-thread",
            lambda: MODULE.selected_start_thread(unfenced_thread, ACTIVATION_WORKSPACE),
        )
        nonempty = deepcopy(response)
        nonempty["thread"]["turns"] = [{"id": "old-turn"}]
        assert_source_failure(
            self, "selected-thread",
            lambda: MODULE.selected_start_thread(nonempty, ACTIVATION_WORKSPACE),
        )

    def test_exact_activation_receipts_accepts_real_closed_lifecycle(self):
        """Pass only reviewed hook and completion receipts after native starts."""
        notifications = valid_activation_notifications()
        receipts = MODULE.exact_activation_receipts(
            notifications, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE,
        )
        self.assertEqual(receipts, notifications[3:-1])
        self.assertEqual(
            [event["method"] for event in receipts],
            ["hook/started", "hook/started", "hook/completed", "hook/completed", "turn/completed"],
        )

    def test_typed_same_thread_warning_is_diagnostic_only(self):
        """Accept the observed benign notification class without treating prose as proof."""
        notifications = valid_activation_notifications()
        warning = {"method": "warning", "params": {"threadId": ACTIVATION_THREAD_ID, "message": MODULE.FIXTURE_FALLBACK_WARNING}}
        notifications.insert(1, warning)
        receipts = MODULE.exact_activation_receipts(notifications, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE, allow_fixture_fallback=True)
        self.assertNotIn(warning, receipts)
        summary = MODULE.safe_notification_summary([warning])[0]
        self.assertEqual(summary["method"], "warning")
        self.assertNotIn(MODULE.FIXTURE_FALLBACK_WARNING, str(summary))
        self.assertEqual(summary["warningClass"], "fixture-model-metadata-fallback")
        self.assertEqual(len(summary["messageSha256"]), 64)

    def test_malformed_or_foreign_warning_refuses_evidence(self):
        """Warnings never permit cross-thread or malformed protocol input."""
        for params, gate in (
            ({"threadId": "foreign", "message": "warning"}, "activation-thread"),
            ({"threadId": ACTIVATION_THREAD_ID, "message": False}, "unexpected-event"),
            ({"threadId": ACTIVATION_THREAD_ID, "message": "warning", "turnId": "foreign"}, "unexpected-event"),
        ):
            notifications = valid_activation_notifications()
            notifications.insert(1, {"method": "warning", "params": params})
            assert_source_failure(self, gate, lambda notifications=notifications: MODULE.exact_activation_receipts(
                notifications, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE,
            ))

    def test_unknown_or_unproved_warning_is_never_accepted(self):
        """Refuse arbitrary typed warnings and exact fallback without catalog proof."""
        for message, allowed in ((MODULE.FIXTURE_FALLBACK_WARNING, False), ("unreviewed valid warning", True)):
            notifications = valid_activation_notifications()
            notifications.insert(1, {"method": "warning", "params": {"threadId": ACTIVATION_THREAD_ID, "message": message}})
            assert_source_failure(self, "unexpected-event", lambda notifications=notifications, allowed=allowed: MODULE.exact_activation_receipts(
                notifications, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE, allow_fixture_fallback=allowed,
            ))

    def test_catalog_prefix_prevents_synthetic_fallback_assumption(self):
        """Exact absence cannot override the stock resolver's prefix metadata match."""
        from types import SimpleNamespace
        client = SimpleNamespace(request=lambda *_: {"data": [{"model": "gpt-5.1"}], "nextCursor": None})
        self.assertEqual(MODULE.fixture_model_catalog_matches(client), (False, True))
        client.request = lambda *_: {"data": [{"model": "unrelated-model"}], "nextCursor": None}
        self.assertEqual(MODULE.fixture_model_catalog_matches(client), (False, False))
        client.request = lambda *_: {"data": [], "nextCursor": "next"}
        assert_source_failure(self, "warning-diagnosis", lambda: MODULE.fixture_model_catalog_matches(client))

    def test_fallback_diagnostic_requires_exact_audited_catalogue(self):
        """Do not infer absence from an auth-filtered list on unknown native bytes."""
        from types import SimpleNamespace
        wrapper = MODULE.load_wrapper()
        provenance = SimpleNamespace(codex_version=wrapper.AUDITED_CODEX_VERSION,
                                     source_digests={"codex/native": wrapper.AUDITED_CODEX_NATIVE_SHA256})
        scope = SimpleNamespace(provenance=provenance)
        self.assertTrue(MODULE.fixture_fallback_is_reviewed(scope, wrapper, False))
        self.assertFalse(MODULE.fixture_fallback_is_reviewed(scope, wrapper, True))
        provenance.source_digests["codex/native"] = "unreviewed-bytes"
        self.assertFalse(MODULE.fixture_fallback_is_reviewed(scope, wrapper, False))

    def test_post_start_warning_is_not_a_pre_turn_diagnostic(self):
        """Do not suppress later sampling, hook or retry warnings."""
        notifications = valid_activation_notifications()
        notifications.insert(3, {"method": "warning", "params": {
            "threadId": ACTIVATION_THREAD_ID, "message": "later diagnostic",
        }})
        assert_source_failure(self, "unexpected-event", lambda: MODULE.exact_activation_receipts(
            notifications, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE,
        ))

    def test_exact_activation_receipts_rejects_user_tool_and_callback_input(self):
        """Refuse item-bearing conversation authority and server callbacks."""
        # neither a user item nor a tool item belongs in the initialization lifecycle
        for item_type in ("userMessage", "commandExecution"):
            with self.subTest(item_type=item_type):
                notifications = valid_activation_notifications()
                notifications.insert(3, {"method": "item/started", "params": {
                    "threadId": ACTIVATION_THREAD_ID, "turnId": ACTIVATION_TURN_ID,
                    "item": {"id": "extra-item", "type": item_type},
                }})
                assert_source_failure(
                    self, "unexpected-event",
                    lambda notifications=notifications: MODULE.exact_activation_receipts(
                        notifications, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE,
                    ),
                )

        notifications = valid_activation_notifications()
        notifications.insert(3, {
            "id": 91, "method": "item/tool/call", "params": {
                "threadId": ACTIVATION_THREAD_ID, "turnId": ACTIVATION_TURN_ID,
            },
        })
        assert_source_failure(
            self, "unexpected-callback",
            lambda: MODULE.exact_activation_receipts(
                notifications, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE,
            ),
        )

    def test_exact_activation_receipts_rejects_foreign_or_pending_state(self):
        """Bind every receipt to one thread/turn and refuse pending authority flags."""
        foreign_thread = valid_activation_notifications()
        foreign_thread[3]["params"]["threadId"] = "foreign-thread"
        assert_source_failure(
            self, "activation-thread",
            lambda: MODULE.exact_activation_receipts(
                foreign_thread, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE,
            ),
        )

        foreign_turn = valid_activation_notifications()
        foreign_turn[2]["params"]["turn"]["id"] = "foreign-turn"
        assert_source_failure(
            self, "activation-turn",
            lambda: MODULE.exact_activation_receipts(
                foreign_turn, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE,
            ),
        )

        pending = valid_activation_notifications()
        pending[1]["params"]["status"]["activeFlags"] = ["waitingForApproval"]
        assert_source_failure(
            self, "unexpected-event",
            lambda: MODULE.exact_activation_receipts(
                pending, ACTIVATION_THREAD_ID, ACTIVATION_TURN_ID, ACTIVATION_WORKSPACE,
            ),
        )


class NoticeAndCleanupTests(unittest.TestCase):
    """Lock visibility and complete private namespace cleanup proof boundaries."""

    def test_notice_must_match_scope_digest_and_delivery(self):
        """Do not infer visible activation from an operator-facing label alone."""
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "activation-notice.json"
            digest = "sha256:" + "1" * 64
            scope = SimpleNamespace(subpaths={"evidence": root}, nonce="fixture-nonce", instance_id="fixture-instance",
                                    receipt={"activationNotice": str(path), "issuedAtMs": 0})
            wrapper = SimpleNamespace(read_limited_json=lambda path: json.loads(path.read_text()))
            notice = {"schema": "rac-bootstrap-notice/v1", "nonce": scope.nonce, "instanceId": scope.instance_id,
                      "reviewDigest": digest, "message": "Visible OMX initialization turn: no model inference, no ordinary prompt admission.",
                      "delivery": "supervisor-stdout-flushed", "issuedAtMs": 0}
            path.write_text(json.dumps(notice))
            self.assertTrue(MODULE.validate_activation_notice(scope, wrapper, digest))
            notice["delivery"] = "not-delivered"
            path.write_text(json.dumps(notice))
            assert_source_failure(self, "activation-notice", lambda: MODULE.validate_activation_notice(scope, wrapper, digest))

    def test_census_rejects_unobserved_new_surviving_birth(self):
        """Never report cleanup when a post-baseline reparented process survives."""
        baseline = {(2, 100)}
        with mock.patch.object(MODULE, "private_process_census", return_value=baseline):
            self.assertEqual(MODULE.verify_private_process_cleanup(None, baseline), 0)
        with (
            mock.patch.object(MODULE, "private_process_census", return_value=baseline | {(9, 200)}),
            mock.patch.object(MODULE.time, "monotonic", side_effect=[0, 0, 4]),
            mock.patch.object(MODULE.time, "sleep"),
        ):
            assert_source_failure(self, "exact-cleanup", lambda: MODULE.verify_private_process_cleanup(None, baseline))


class StockReconciliationTests(unittest.TestCase):
    """Verify exact stock wrapper/child proof using synthetic state records only."""

    def fixture(self):
        """Make one canonical wrapper pointer, native sidecar and stock log sequence."""
        selected = expectation()
        workspace = Path("/tmp/private-workspace")
        root = Path("/tmp/private-state")
        before = {
            "session_id": selected.owner_id, "cwd": str(workspace), "state_root": str(root),
            "pid": 21, "started_at": "2026-12-08T00:00:00Z", "launch_lineage_token": "private-test-token",
        }
        birth = {
            "pid": selected.native_pid, "platform": "linux", "identity_schema_version": 2,
            "process_identity": {"platform": "linux", "birth": str(selected.native_start_ticks)},
            "cwd": str(workspace),
        }
        after = {**before, **birth, "native_session_id": selected.thread_id}
        sidecar = {**birth, "session_id": selected.thread_id, "native_session_id": selected.thread_id,
                   "state_root": str(root / "sessions" / selected.thread_id)}
        history = [
            {"event": "session_start", "session_id": selected.owner_id, "pid": 21, "timestamp": before["started_at"]},
            {"event": "session_start_reconciled", "session_id": selected.owner_id,
             "native_session_id": selected.thread_id, "pid": selected.native_pid},
        ]
        return before, after, sidecar, history, selected, workspace, root

    def test_non_tmux_reconciliation_preserves_wrapper_lineage_without_alias(self):
        """Validate the actual stock non-tmux shape rather than requiring a fabricated alias."""
        result = MODULE.native_reconciliation(*self.fixture())
        self.assertEqual(result["owner_id"], "owner-1")
        self.assertEqual(result["thread_id"], "thread-1")

    def test_changed_lineage_sidecar_birth_and_duplicate_history_fail(self):
        """Reject cross-owner, cross-child and duplicate native proof independently."""
        for failure in ("token", "birth", "history", "alias"):
            with self.subTest(failure=failure):
                before, after, sidecar, history, selected, workspace, root = self.fixture()
                if failure == "token":
                    after["launch_lineage_token"] = "other-owner"
                elif failure == "birth":
                    sidecar["process_identity"] = {"platform": "linux", "birth": "foreign"}
                elif failure == "history":
                    history.append(dict(history[-1]))
                else:
                    after["owner_omx_session_id"] = selected.owner_id
                with self.assertRaises(MODULE.BootstrapFailure):
                    MODULE.native_reconciliation(before, after, sidecar, history, selected, workspace, root)


class LineageQualificationTests(unittest.TestCase):
    """Lock cold-resume and distinct-wrapper fork evidence boundaries offline."""

    def test_resume_requires_existing_exact_fenced_thread(self):
        """Accept persisted stopped history and reject an unrelated fresh response."""
        response = valid_start_response()
        response["thread"]["turns"] = [{"id": "prior", "status": "completed", "items": []}]
        turns = MODULE.selected_existing_thread(response, ACTIVATION_THREAD_ID, ACTIVATION_WORKSPACE)
        self.assertEqual(turns[0]["id"], "prior")
        response["thread"]["id"] = "foreign"
        assert_source_failure(
            self, "lineage-selection",
            lambda: MODULE.selected_existing_thread(response, ACTIVATION_THREAD_ID, ACTIVATION_WORKSPACE),
        )

    def test_fork_requires_distinct_child_and_exact_boundary(self):
        """Accept only native-returned child lineage retaining the settled turn."""
        response = {"thread": {
            "id": "child", "sessionId": "child", "forkedFromId": "source",
            "parentThreadId": None, "ephemeral": False,
            "turns": [{"id": "boundary", "status": "completed", "items": []}],
        }}
        self.assertEqual(MODULE.selected_fork_thread(response, "source", "boundary"), "child")
        response["thread"]["parentThreadId"] = "source"
        assert_source_failure(
            self, "fork-lineage",
            lambda: MODULE.selected_fork_thread(response, "source", "boundary"),
        )

    def test_source_read_retains_exact_fork_boundary(self):
        """Accept thread/read's narrower shape while binding source identity and history."""
        response = {"thread": {
            "id": "source", "cwd": str(ACTIVATION_WORKSPACE),
            "status": {"type": "idle"},
            "turns": [{"id": "boundary", "status": "completed", "items": []}],
        }}
        self.assertEqual(
            MODULE.source_thread_remains_live(
                response, "source", "boundary", ACTIVATION_WORKSPACE,
            ),
            "idle",
        )
        response["thread"]["turns"] = []
        assert_source_failure(
            self, "fork-lineage",
            lambda: MODULE.source_thread_remains_live(
                response, "source", "boundary", ACTIVATION_WORKSPACE,
            ),
        )

    def test_lineage_reconciliation_accepts_only_one_appended_current_event(self):
        """Preserve archived lifecycle history while binding one new wrapper generation."""
        before, after, sidecar, history, selected, workspace, root = StockReconciliationTests().fixture()
        archived = [{"event": "session_start", "session_id": "archived", "pid": 9, "timestamp": "old"}]
        baseline = [*archived, history[0]]
        result = MODULE.lineage_native_reconciliation(
            before, after, sidecar, baseline, [*baseline, history[1]],
            selected, workspace, root,
        )
        self.assertEqual(result["thread_id"], selected.thread_id)
        with self.assertRaises(MODULE.BootstrapFailure):
            MODULE.lineage_native_reconciliation(
                before, after, sidecar, baseline, [*baseline, history[1], dict(history[1])],
                selected, workspace, root,
            )

    def test_lineage_notifications_retain_only_exact_hook_receipts(self):
        """Ignore bounded lifecycle notices but never callbacks or unknown events."""
        notifications = [
            {"method": "thread/started", "params": {"thread": {
                "id": "thread-1", "cwd": str(ACTIVATION_WORKSPACE),
                "modelProvider": "rac_activation_fence", "turns": [{"id": "prior"}],
            }}},
            {"method": "thread/status/changed", "params": {
                "threadId": "thread-1", "status": {"type": "active", "activeFlags": []},
            }},
            {"method": "turn/started", "params": {
                "threadId": "thread-1",
                "turn": {"id": "turn-bootstrap-1", "status": "inProgress", "items": []},
            }},
            *valid_notifications(),
        ]
        receipts = MODULE.lineage_activation_receipts(
            notifications, "thread-1", "turn-bootstrap-1", ACTIVATION_WORKSPACE, False,
        )
        self.assertEqual(receipts, valid_notifications())
        notifications.insert(2, {"jsonrpc": "2.0", "id": 7, "method": "item/tool/requestUserInput", "params": {}})
        assert_source_failure(
            self, "unexpected-callback",
            lambda: MODULE.lineage_activation_receipts(
                notifications, "thread-1", "turn-bootstrap-1", ACTIVATION_WORKSPACE, False,
            ),
        )


class RealProviderReviewTests(unittest.TestCase):
    """Lock the review-only stock-provider capability projection."""

    def test_native_question_capability_requires_one_enabled_row(self):
        """Accept exactly one enabled default-mode question feature."""
        result = MODULE.validate_native_question_capability({"data": [
            {"name": "other", "enabled": True},
            {"name": "default_mode_request_user_input", "enabled": True},
        ]})
        self.assertEqual(result, {
            "name": "default_mode_request_user_input", "enabled": True,
        })
        for data in (
            [],
            [{"name": "default_mode_request_user_input", "enabled": False}],
            [
                {"name": "default_mode_request_user_input", "enabled": True},
                {"name": "default_mode_request_user_input", "enabled": True},
            ],
        ):
            with self.subTest(data=data):
                assert_source_failure(
                    self, "native-question-feature",
                    lambda data=data: MODULE.validate_native_question_capability({"data": data}),
                )

    def test_intended_model_must_be_exactly_advertised(self):
        """Accept one visible gpt-5.5 catalog row and reject ambiguous catalogs."""
        response = {
            "data": [{"model": "gpt-5.5"}, {"model": "other"}],
            "nextCursor": None,
        }
        self.assertEqual(MODULE.validate_advertised_real_model(response), "gpt-5.5")
        response["nextCursor"] = "more"
        assert_source_failure(
            self, "real-provider-model",
            lambda: MODULE.validate_advertised_real_model(response),
        )

    def test_runtime_policy_binds_exact_stock_profile_config(self):
        """Hash the intended execution config inside the distinct review policy."""
        digest = MODULE.hashlib.sha256(
            MODULE.REAL_PROVIDER_CONFIG.encode("utf-8"),
        ).hexdigest()
        self.assertEqual(MODULE.REAL_PROVIDER_REVIEW_POLICY["configSha256"], digest)
        self.assertEqual(MODULE.REAL_PROVIDER_REVIEW_POLICY["model"], "gpt-5.5")


# run the focused offline suite directly when requested
if __name__ == "__main__":
    unittest.main()
