import importlib.util
from copy import deepcopy
import json
from pathlib import Path
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock


def load(name, filename):
    """import one fixed neighboring helper without invoking its executable entry."""
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PROBE = load("question_probe", "codex-conductor-question-probe.py")
BASE = load("question_test_sandbox", "codex-conductor-sandbox-probe.py")
CODE = load("question_test_code", "codex-conductor-codemode-probe.py")


def declaration(namespace=True):
    """provide an independently selected synthetic wire declaration."""
    question = {"name": PROBE.TOOL, "type": "function", "parameters": {"required": ["questions"]}}
    return {"tools": [{"name": PROBE.NAMESPACE, "type": "namespace", "tools": [question]} if namespace else question]}


def callback(**override):
    """build a normalized fixture callback, never an actual operator question."""
    return {"method": PROBE.METHOD, "id": 4, "params": {
        "threadId": "fixture-thread", "turnId": "fixture-turn", "itemId": "call_fixture_0",
        "isBlocking": False, "autoResolutionMs": None,
        "questions": [{**deepcopy(PROBE.QUESTIONS[0]), "isOther": True, "isSecret": False}], **override}}


class NativeQuestionFixtureTest(unittest.TestCase):
    """bound model routing, real pending observation, and synthetic answers."""

    def test_exact_direct_advertisement(self):
        """direct output must follow the observed function namespace and schema."""
        item = PROBE.question_call(BASE, CODE, declaration(), False)
        self.assertEqual((item["namespace"], item["name"]), ("message_user", "request_user_input"))
        self.assertEqual(json.loads(item["arguments"]), {"questions": PROBE.QUESTIONS})
        self.assertNotIn("namespace", PROBE.question_call(BASE, CODE, declaration(False), False))
        for changed in ({"tools": []}, {"tools": declaration(False)["tools"] * 2}, {"tools": [{"type": "function", "name": PROBE.TOOL}]}):
            with self.assertRaises(ValueError):
                PROBE.question_call(BASE, CODE, changed, False)

    def test_code_mode_question_has_no_direct_fallback(self):
        """nested catalog selection requires the actual code-only wire route."""
        tools = [{"name": "exec", "type": "custom"}]
        item = PROBE.question_call(BASE, CODE, {"tools": tools}, True)
        self.assertEqual((item["type"], item["name"]), ("custom_tool_call", "exec"))
        self.assertIn("message_user__request_user_input", item["input"])
        for extra in (declaration()["tools"], declaration(False)["tools"], [{"name": "request_user_input_async", "type": "function"}]):
            with self.assertRaises(ValueError):
                PROBE.question_call(BASE, CODE, {"tools": tools + extra}, True)

    def test_native_flag_is_observation_not_a_synthetic_override(self):
        """only complete exact callbacks can qualify either actual boolean flag."""
        self.assertTrue(PROBE.exact_question(callback(), "fixture-thread", "fixture-turn", False))
        self.assertTrue(PROBE.exact_question(callback(isBlocking=True), "fixture-thread", "fixture-turn", False))
        for changes in ({"isBlocking": "false"}, {"threadId": "foreign"}, {"turnId": "replayed"}, {"itemId": "foreign"},
                        {"questions": [{**PROBE.QUESTIONS[0], "isOther": True, "isSecret": True}]}):
            with self.subTest(changes=changes):
                self.assertFalse(PROBE.exact_question(callback(**changes), "fixture-thread", "fixture-turn", False))
        invalid_id = {**callback(), "id": True}
        self.assertFalse(PROBE.exact_question(invalid_id, "fixture-thread", "fixture-turn", False))

    def test_answer_requires_exact_correlated_lower_trust_output(self):
        """selected text in a different call or user/developer message never counts."""
        for code_mode in (False, True):
            item = {"type": "custom_tool_call_output" if code_mode else "function_call_output", "call_id": "call_fixture_0", "output": json.dumps(PROBE.ANSWER)}
            self.assertTrue(PROBE.answer_output(BASE, {"input": [item]}, code_mode))
            self.assertFalse(PROBE.answer_output(BASE, {"input": [{**item, "call_id": "foreign"}]}, code_mode))
            self.assertFalse(PROBE.answer_output(BASE, {"input": [item, item]}, code_mode))
            self.assertFalse(PROBE.answer_output(BASE, {"input": [item, {"role": "user", "content": PROBE.CHOICE}]}, code_mode))

    def test_read_does_not_answer_or_create_a_turn(self):
        """the independent read observes exactly the one still-in-progress turn."""
        response = {"id": 8, "result": {"thread": {"id": "fixture-thread", "turns": [{"id": "fixture-turn", "status": "inProgress"}]}}}
        rpc = SimpleNamespace(sequence=7, send=Mock(), read=Mock(return_value=response), observe=Mock())
        self.assertTrue(PROBE.read_slice(rpc, "fixture-thread", "fixture-turn", 4))
        rpc.send.assert_called_once_with({"id": 8, "method": "thread/read", "params": {"threadId": "fixture-thread", "includeTurns": True}})
        rpc.observe.assert_not_called()
        completed = deepcopy(response)
        completed["id"] = 9
        completed["result"]["thread"]["turns"][0]["status"] = "completed"
        rpc.read.return_value = completed
        self.assertFalse(PROBE.read_slice(rpc, "fixture-thread", "fixture-turn", 4))

    def test_early_question_cannot_trigger_extra_turn_or_answer(self):
        """a callback that races the turn response is retained and not resolved."""
        question = callback()
        response = {"id": 8, "result": {"turn": {"id": "fixture-turn"}}}
        rpc = SimpleNamespace(sequence=7, send=Mock(), read=Mock(side_effect=[question, response]), observe=Mock())
        self.assertEqual(PROBE.start_turn(rpc, "fixture-thread"), ("fixture-turn", question))
        rpc.send.assert_called_once()
        sent = rpc.send.call_args.args[0]
        self.assertEqual(sent["method"], "turn/start")
        self.assertNotIn("collaborationMode", sent["params"])
        self.assertNotIn("result", sent)

    def test_completion_and_early_resolution_are_not_pending_proof(self):
        """a terminal or resolved question cannot be counted as waiting."""
        observe = Mock()
        for event in ({"method": "turn/completed"}, {"method": "serverRequest/resolved", "params": {"requestId": 4}}):
            with self.assertRaisesRegex(ValueError, "did_not_wait"):
                PROBE.observe_waiting(SimpleNamespace(observe=observe), event, 4)
        observe.assert_not_called()

    def test_exact_synthetic_answer_is_one_shot(self):
        """a second write or unsolicited follow-up cannot pass answer admission."""
        model = SimpleNamespace(requests=1, answer_gate=threading.Lock(), rejected=threading.Event(), answer_sent=threading.Event())
        rpc = SimpleNamespace(send=Mock())
        self.assertTrue(PROBE.answer_fixture(rpc, model, 4))
        self.assertFalse(PROBE.answer_fixture(rpc, model, 4))
        model.answer_sent.clear()
        model.requests = 2
        self.assertFalse(PROBE.answer_fixture(rpc, model, 4))
        rpc.send.assert_called_once_with({"id": 4, "result": PROBE.ANSWER})

    def test_report_never_grants_production_authority(self):
        """only fixed booleans and the real metadata flag cross the evidence boundary."""
        seen = {**dict.fromkeys(PROBE.FIELDS, True), "nativeIsBlocking": False, "private fixture payload": "not reportable"}
        direct = PROBE.report({"direct": seen})
        self.assertEqual(direct["status"], "passed")
        self.assertFalse(direct["canEnableConductor"])
        self.assertFalse(direct["routes"]["direct"]["nativeIsBlocking"])
        self.assertNotIn("private fixture payload", json.dumps(direct))
        self.assertEqual(PROBE.report({"direct": seen, "codeMode": seen})["status"], "incomplete")
        self.assertEqual(PROBE.report({"direct": seen}, inspect_fd=True)["status"], "incomplete")


# support running this bounded suite without any native fixture
if __name__ == "__main__":
    unittest.main()
