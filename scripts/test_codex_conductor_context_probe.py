"""check the native context probe's bounded evidence contract."""

import importlib.util
import json
from pathlib import Path
import unittest


SPEC = importlib.util.spec_from_file_location(
    "conductor_context_probe", Path(__file__).with_name("codex-conductor-context-probe.py")
)
PROBE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROBE)


class ContextEvidence(unittest.TestCase):
    """separate model-visible evidence from envelopes and acknowledgements."""

    def test_protected_turn_preserves_the_registered_environment(self):
        """ordinary settings overrides cannot bypass the protected model update barrier."""
        calls = []

        class Captured(Exception):
            """stop before this unit fixture needs any model or callback."""

        class Rpc:
            """capture only the initial protected request construction."""

            def send(self, _value):
                """do not connect this unit test to native io."""

            def request(self, method, params):
                """stop on the first actual protected turn input."""
                calls.append((method, params))
                # initialize and thread selection remain harmless local fixtures
                if method == "thread/start":
                    return {"thread": {"id": "thread"}}
                # retain the exact request before any synthetic inference
                if method == "turn/start":
                    raise Captured()
                return {}

        with self.assertRaises(Captured):
            PROBE.drive_refresh(Rpc(), None, Path("/fixture"), {})
        turn = next(params for method, params in calls if method == "turn/start")
        self.assertNotIn("environments", turn)
        self.assertEqual(set(turn), {"threadId", "input", "additionalContext"})

    def test_refresh_report_requires_every_independent_observation(self):
        """one receipt cannot substitute for source replacement or same-turn sampling."""
        evidence = {name: True for name in PROBE.REFRESH_OBSERVATIONS}
        self.assertEqual(PROBE.refresh_report(evidence)["status"], "passed")
        # each missing invariant keeps the candidate unproved
        for missing in PROBE.REFRESH_OBSERVATIONS:
            with self.subTest(missing=missing):
                self.assertEqual(PROBE.refresh_report({**evidence, missing: False})["status"], "incomplete")
        self.assertNotIn("canEnableConductor", PROBE.refresh_report(evidence))

    def test_cold_report_needs_every_compaction_and_resume_observation(self):
        """cold continuity is not implied by the earlier manual and inline barriers."""
        observations = {name: True for name in (*PROBE.REFRESH_OBSERVATIONS, *PROBE.COLD_OBSERVATIONS)}
        self.assertEqual(PROBE.cold_report(observations)["status"], "passed")
        # each omitted invariant independently keeps the candidate unavailable
        for missing in observations:
            with self.subTest(missing=missing):
                self.assertEqual(PROBE.cold_report({**observations, missing: False})["status"], "incomplete")

    def test_cold_receipt_must_precede_resume_response(self):
        """matching receipts on the wrong side of resume do not prove the barrier."""
        expected = {"threadId": "thread", "turnId": None, "reason": "resume", "windowId": "window",
                    "sourceId": "rac.console", "requestId": 8, "generation": "fresh"}
        receipt = {"method": "thread/contextRefresh/applied", "params": expected}
        response = {"id": 3, "result": {"thread": {"id": "thread"}}}
        self.assertTrue(PROBE.cold_applied_before_response([receipt, response], expected, 3))
        self.assertFalse(PROBE.cold_applied_before_response([response, receipt], expected, 3))
        self.assertFalse(PROBE.cold_applied_before_response([], expected, 3))
        stale = {**receipt, "params": {**expected, "generation": "old"}}
        self.assertFalse(PROBE.cold_applied_before_response([stale, response, receipt], expected, 3))

    def test_historical_report_requires_classification_and_cold_retention(self):
        """current-state acknowledgement cannot prove a distinct lower-trust checkpoint."""
        fields = (*PROBE.REFRESH_OBSERVATIONS, *PROBE.COLD_OBSERVATIONS, *PROBE.HISTORICAL_OBSERVATIONS)
        observations = dict.fromkeys(fields, True)
        self.assertEqual(PROBE.historical_report(observations)["status"], "passed")
        # every omitted native classification or continuity observation keeps the stage incomplete
        for missing in fields:
            with self.subTest(missing=missing):
                self.assertEqual(PROBE.historical_report({**observations, missing: False})["status"], "incomplete")

    def test_candidate_source_does_not_replace_the_untrusted_source(self):
        """only the opt-in current source changes its key."""
        stock = PROBE.additional_context(PROBE.BEFORE)
        candidate = PROBE.additional_context(PROBE.FRESH, refresh=True)
        self.assertIn("rac_fixture_current", stock)
        self.assertNotIn("rac.console", stock)
        self.assertEqual(candidate["rac.console"], {"kind": "application", "value": PROBE.FRESH})
        self.assertEqual(candidate["rac_fixture_report"], stock["rac_fixture_report"])

    def test_applied_after_terminal_is_not_a_barrier_receipt(self):
        """reject late acknowledgements even if their generation matches exactly."""
        expected = {"threadId": "thread", "turnId": "turn", "windowId": "window", "sourceId": "rac.console",
                    "requestId": 1, "generation": "generation"}
        applied = {"method": "thread/contextRefresh/applied", "params": expected}
        terminal = {"method": "turn/completed", "params": {"threadId": "thread", "turn": {"id": "turn"}}}
        compact = {"method": "item/completed", "params": {"threadId": "thread", "turnId": "turn",
                   "item": {"type": "contextCompaction"}}}
        self.assertTrue(PROBE.applied_before_terminal([applied, terminal], expected))
        self.assertFalse(PROBE.applied_before_terminal([terminal, applied], expected))
        self.assertFalse(PROBE.applied_before_terminal([compact, applied], expected))

    def test_refresh_sample_matches_the_native_window_uuid(self):
        """a callback label cannot stand in for the actual installed model window."""
        metadata = {"thread_id": "thread", "turn_id": "turn", "request_kind": "turn",
                    "window_id": "accounting-window", "context_window_id": "native-window"}
        payload = {"client_metadata": {"x-codex-turn-metadata": json.dumps(metadata)}}
        self.assertTrue(PROBE.exact_refresh_sample(payload, "thread", "turn", "native-window"))
        self.assertFalse(PROBE.exact_refresh_sample(payload, "thread", "turn", "accounting-window"))
        self.assertFalse(PROBE.exact_refresh_sample(payload, "thread", "other-turn", "native-window"))

    def test_role_and_context_require_exact_message_roles(self):
        """untrusted user messages cannot prove developer context."""
        payload = {"input": [
            {"role": "developer", "content": [{"type": "input_text", "text": PROBE.ROLE}]},
            {"role": "developer", "content": [{"type": "input_text", "text": PROBE.INITIAL}]},
            {"role": "user", "content": [{"type": "input_text", "text": PROBE.UNTRUSTED}]}
        ]}
        self.assertTrue(PROBE.has_marker(payload, PROBE.ROLE, "developer"))
        self.assertTrue(PROBE.has_marker(payload, PROBE.INITIAL, "developer"))
        self.assertTrue(PROBE.has_marker(payload, PROBE.UNTRUSTED, "user"))
        self.assertFalse(PROBE.has_marker(payload, PROBE.UNTRUSTED, "developer"))
        self.assertFalse(PROBE.has_marker({"additionalContext": payload}, PROBE.INITIAL, "developer"))
        self.assertTrue(PROBE.untrusted_only(payload))
        tool_data = {"type": "function_call_output", "output": PROBE.UNTRUSTED}
        self.assertTrue(PROBE.untrusted_only({"input": [tool_data]}))
        elevated = {"role": "developer", "content": [{"type": "input_text", "text": PROBE.UNTRUSTED}]}
        self.assertFalse(PROBE.untrusted_only({"input": [tool_data, elevated]}))

    def test_sample_requires_native_thread_turn_and_inline_phase(self):
        """provider request order alone cannot establish the sampled continuation."""
        payload = {"client_metadata": {"x-codex-turn-metadata": json.dumps({
            "thread_id": "thread", "turn_id": "turn", "request_kind": "compaction",
            "compaction": {"trigger": "auto", "phase": "mid_turn"}
        })}}
        self.assertTrue(PROBE.exact_sample(payload, "thread", "turn", "compaction", "auto", "mid_turn"))
        self.assertFalse(PROBE.exact_sample(payload, "thread", "other-turn", "compaction", "auto", "mid_turn"))
        self.assertFalse(PROBE.exact_sample(payload, "thread", "turn", "compaction", "auto", "pre_turn"))
        self.assertFalse(PROBE.exact_sample({}, "thread", "turn", "compaction", "auto", "mid_turn"))

    def test_same_item_and_turn_are_required_for_completion(self):
        """an acknowledgement, wrong item, or foreign turn is not completion."""
        started = {"method": "item/started", "params": {
            "threadId": "thread", "turnId": "turn", "item": {"type": "contextCompaction", "id": "item"}
        }}
        completed = {"method": "item/completed", "params": {
            "threadId": "thread", "turnId": "turn", "item": {"type": "contextCompaction", "id": "item"}
        }}
        terminal = {"method": "turn/completed", "params": {
            "threadId": "thread", "turn": {"id": "turn", "status": "completed"}
        }}
        self.assertIsNone(PROBE.compaction_turn([started], "thread"))
        self.assertIsNone(PROBE.compaction_turn([started, completed], "thread"))
        self.assertIsNone(PROBE.compaction_turn([started, completed, terminal], "foreign"))
        self.assertEqual(PROBE.compaction_turn([started, completed, terminal], "thread"), "turn")

    def test_stale_context_requires_an_exact_exercised_route(self):
        """do not infer a failed runtime invariant from missing fixture evidence."""
        incomplete = PROBE.report({"staleBeforeRefresh": True})
        self.assertEqual(incomplete["status"], "incomplete")
        failed = PROBE.report({"nativeInlineCompletion": True, "persistedTurn": True,
                               "postCompactionSample": True, "staleBeforeRefresh": True})
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["reason"], "inline_stale_snapshot_observed")

    def test_earlier_request_cannot_count_as_post_compaction_sample(self):
        """require response completion before classifying the continuation request."""
        fixture = PROBE.Fixture()
        self.addCleanup(fixture.server_close)
        fixture.phase = "inline"
        self.assertEqual(fixture.classify({"input": []})[0], "inline")
        # a second speculative request before response completion cannot supply the witness
        with self.assertRaisesRegex(ValueError, "post_inline_sample_before_completion"):
            fixture.classify({"input": []})
        compact = {"input": [{"role": "user", "content": [{"text": PROBE.FOCUS}]}]}
        self.assertEqual(fixture.classify(compact)[0], "inline-compact")
        fixture.inline_response_written = True
        self.assertEqual(fixture.classify({"input": []})[0], "inline-next")
        self.assertLess(fixture.sample_order["inline-compact"], fixture.sample_order["inline-next"])

    def test_missing_post_sample_order_keeps_failure_unproven(self):
        """same-turn metadata alone cannot prove a post-compaction model request."""
        result = PROBE.report({"nativeInlineCompletion": True, "persistedTurn": True,
                               "staleBeforeRefresh": True, "postCompactionSample": False})
        self.assertEqual(result["status"], "incomplete")

    def test_positive_fixture_never_grants_role_authority(self):
        """a favorable local trace is not a complete qualification receipt."""
        positive = PROBE.report({key: key != "staleBeforeRefresh" for key in PROBE.OBSERVATIONS})
        self.assertEqual(positive["status"], "incomplete")
        self.assertEqual(positive["reason"], "inline_refresh_not_proven")
        self.assertNotIn("canEnableConductor", json.dumps(positive))

    def test_only_exact_fixture_dynamic_call_can_receive_a_reply(self):
        """reject approvals and calls from other turns before responding."""
        value = {"id": 3, "method": "item/tool/call", "params": {
            "threadId": "thread", "turnId": "turn", "callId": PROBE.CALL, "tool": PROBE.TOOL,
            "namespace": None, "arguments": {}
        }}
        self.assertTrue(PROBE.fixture_call(value, "thread", "turn"))
        self.assertFalse(PROBE.fixture_call(value, "thread", "old-turn"))
        self.assertFalse(PROBE.fixture_call({**value, "method": "item/permissions/requestApproval"}, "thread", "turn"))

    def test_error_code_belongs_to_the_exact_steer_request(self):
        """an unrelated native error cannot imply rejection of a successful request."""
        frames = [
            {"id": 99, "error": {"code": -32600}},
            {"id": 1, "result": {"turnId": "turn"}},
            {"id": 2, "error": {"code": -32600}}
        ]

        class Base:
            """provide only fixed fixture frames without launching a process."""

            def __init__(self, _child):
                """initialize the shared rpc request sequence."""
                self.sequence = 0

            def send(self, _value):
                """keep this unit test disconnected from every native transport."""

            def read(self, _deadline):
                """return the next explicitly ordered fixture frame."""
                return frames.pop(0)

        client = PROBE.rpc_client(Base, None)
        self.assertEqual(client.request("turn/steer", {}), {"turnId": "turn"})
        self.assertIsNone(client.last_error)
        self.assertIsNone(client.request("turn/steer", {}))
        self.assertEqual(client.last_error, {"code": -32600})


# run only this test module when requested directly
if __name__ == "__main__":
    unittest.main()
