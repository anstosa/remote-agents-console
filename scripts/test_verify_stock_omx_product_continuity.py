"""Offline structural tests; these records are not actual qualification evidence."""
import copy
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from stock_omx_test_support import load_script


continuity = load_script("continuity_receipt_test", "verify-stock-omx-product-continuity.py")


class Guard:
    """Use fail-closed predicates with exclusively owned test temp files."""

    @staticmethod
    def require(ok, gate):
        if not ok:
            raise RuntimeError(gate)

    @staticmethod
    def private_file(path):
        if not path.is_file() or path.is_symlink() or path.resolve(strict=True) != path:
            raise RuntimeError("private-file")


def put_json(path, value, *, jsonl=False):
    """Write only bounded synthetic records inside the test-owned temp root."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    body = "".join(json.dumps(row) + "\n" for row in value) if jsonl else json.dumps(value)
    path.write_text(body)
    path.chmod(0o600)


def fixture(root):
    """Construct both native persistence shapes with no live runtime or credential."""
    scope = SimpleNamespace(root=root, subpaths={"workspace": root / "work", "codexHome": root / "codex", "evidence": root / "evidence"})
    owner = {"threadId": "11111111-1111-7111-8111-111111111111"}
    agent = "22222222-2222-4222-8222-222222222222"
    attachment = root / "rac/node_modules/.remote-agent-console/attachments/abcdefghijklmnop/qualification-marker.txt"
    attachment.parent.mkdir(parents=True)
    marker = "0123456789abcdef0123456789abcdef"
    attachment.write_text(marker + "\n")
    attachment.chmod(0o600)
    inputs = [continuity.input_text(str(attachment)), continuity.NEXT_PROMPT]
    answers = ["\n".join([marker] + ["qualification stream check"] * 32), marker]
    client_ids = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"]
    turn_ids = ["55555555-5555-7555-8555-555555555555", "66666666-6666-7666-8666-666666666666"]
    turns = [
        {"clientMessageId": client, "turnId": turn, "answerItemId": f"answer-{i}", "inputSha256": continuity.digest(prompt), "answerSha256": continuity.digest(answer)}
        for i, (client, turn, prompt, answer) in enumerate(zip(client_ids, turn_ids, inputs, answers))
    ]
    browser = {
        "schema": continuity.SCHEMA, "agentId": agent, "threadId": owner["threadId"], "queueId": "abcdefghijklmnopqrstuvwx",
        "attachmentSha256": continuity.digest(marker + "\n"), "attachmentBytes": 33, "promptSha256": [continuity.digest(continuity.FIRST_PROMPT), continuity.digest(continuity.NEXT_PROMPT)], "attachedPath": str(attachment),
        "streamLines": 32, "stream": {"laterWasLive": True, "itemId": "answer-0", "firstLength": 2, "laterLength": 8, "firstDigest": continuity.digest(marker[:2]), "laterDigest": continuity.digest(marker[:8])}, "turns": turns,
    }
    rollout = [{"type": "session_meta", "payload": {"id": owner["threadId"], "cwd": str(scope.subpaths["workspace"])}}]
    trace = []
    hooks = [{"eventName": event, "source": "plugin", "sourcePath": "<private>/hooks.json", "displayOrder": order} for event, order in (("userPromptSubmit", 1), ("stop", 2))]
    # verify exact association with the native task and supported durable user receipt
    for index, (client, turn, prompt, answer) in enumerate(zip(client_ids, turn_ids, inputs, answers)):
        rollout.append({"type": "event_msg", "payload": {"type": "task_started", "turn_id": turn}})
        rollout.append({"type": "event_msg", "payload": {"type": "item_completed", "thread_id": owner["threadId"], "turn_id": turn, "item": {"type": "UserMessage", "id": f"item-{index}", "client_id": client, "content": [{"type": "text", "text": prompt}]}}})
        rollout.append({"type": "event_msg", "payload": {"type": "task_complete", "turn_id": turn, "last_agent_message": answer}})
        for hint in hooks:
            for phase, status in (("started", "running"), ("completed", "completed")):
                trace.append({"kind": "hook", "threadId": owner["threadId"], "turnId": turn, "event": hint["eventName"], "runId": f"hook-{index}-{hint['eventName']}", "phase": phase, "status": status, "sourcePathDigest": continuity.digest(str(root / "hooks.json")), "displayOrder": hint["displayOrder"]})
        trace.append({"kind": "turn", "threadId": owner["threadId"], "turnId": turn, "status": "completed", "errorAbsent": True})
    rollout_path = scope.subpaths["codexHome"] / f"sessions/2026/rollout-fixture-{owner['threadId']}.jsonl"
    trace_path = scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl"
    put_json(rollout_path, rollout, jsonl=True)
    put_json(trace_path, trace, jsonl=True)
    # default stores follow the validated product process cwd
    history_path = root / ".data/prompt-history.json"
    queue_path = root / ".data/queued-prompts.json"
    put_json(history_path, {f"agent:{agent}": [{"text": text, "answer": answer, "answeredAt": "2026-12-09T00:00:00Z"} for text, answer in zip(inputs[::-1], answers[::-1])]})
    put_json(queue_path, {})
    wrapper = SimpleNamespace(read_limited_json=lambda path, _limit: json.loads(path.read_text()))
    return SimpleNamespace(scope=scope, owner=owner, hooks=hooks, browser=browser, wrapper=wrapper, rollout=rollout, trace=trace, rollout_path=rollout_path, trace_path=trace_path, queue_path=queue_path, history_path=history_path, inputs=inputs, answers=answers)


def verify(data):
    """Invoke the actual verifier on synthetic input only."""
    return continuity.verify_continuity_receipt(data.scope, Guard, data.wrapper, data.owner, data.hooks, data.browser)


class ProductContinuityContracts(unittest.TestCase):
    def test_rejects_staged_checkout_store_decoys(self):
        """require cwd-bound stores instead of accepting a staged checkout fallback."""
        # each missing actual store must fail even when a matching decoy exists
        for name, gate in (("history_path", "continuity-history-present"), ("queue_path", "continuity-queue-present")):
            with self.subTest(store=name), tempfile.TemporaryDirectory() as tmp:
                data = fixture(Path(tmp))
                actual = getattr(data, name)
                decoy = data.scope.root / "rac/.data" / actual.name
                decoy.parent.mkdir(parents=True, exist_ok=True)
                actual.rename(decoy)
                with self.assertRaisesRegex(RuntimeError, gate):
                    verify(data)

    def test_bind_actual_protocol_shapes_and_redact(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = fixture(Path(tmp))
            receipt = verify(data)
            self.assertEqual(receipt["orderedCompletedTurns"], 2)
            self.assertTrue(receipt["nativeClientMessageBinding"])
            self.assertTrue(receipt["secondReadbackWithoutTools"])
            self.assertFalse(receipt["controllerReplacement"])
            serialized = json.dumps(receipt)
            for private in (tmp, data.inputs[0], data.answers[1], data.browser["queueId"], data.browser["turns"][0]["clientMessageId"]):
                self.assertNotIn(private, serialized)
            # legacy history can also prove actual authored client identity; it must remain exact
            for record in data.rollout:
                row = record["payload"]
                if row.get("type") == "item_completed":
                    item = row["item"]
                    record["payload"] = {"type": "user_message", "client_id": item["client_id"], "message": item["content"][0]["text"]}
            put_json(data.rollout_path, data.rollout, jsonl=True)
            self.assertEqual(verify(data), receipt)

    def test_one_live_prefix_and_exact_final_response(self):
        """A real partial snapshot plus an exact larger final is sufficient for streaming."""
        with tempfile.TemporaryDirectory() as tmp:
            data = fixture(Path(tmp))
            stream = data.browser["stream"]
            stream["laterWasLive"] = False
            stream["laterLength"] = len(data.answers[0])
            stream["laterDigest"] = continuity.digest(data.answers[0])
            receipt = verify(data)
            self.assertTrue(receipt["streamObserved"])
            self.assertFalse(receipt["twoPartialPrefixesObserved"])
            stream["firstLength"] = stream["laterLength"]
            stream["firstDigest"] = stream["laterDigest"]
            with self.assertRaisesRegex(RuntimeError, "continuity-stream-growth"):
                verify(data)

    def test_diagnostic_does_not_promote_incomplete_test(self):
        """Keep a settled exact benign pair diagnosable without claiming E2 success."""
        with tempfile.TemporaryDirectory() as tmp:
            data = fixture(Path(tmp))
            diag = {key: data.browser[key] for key in ("agentId", "threadId", "queueId", "attachmentSha256", "attachmentBytes", "promptSha256")}
            diag.update({"schema": "rac-stock-omx-product-continuity-diagnostic/v1", "status": "incomplete",
                         "gate": "continuity-ordered-readback", "selectedSettled": True, "queueEmpty": True,
                         "diagnostic": {"baselineMatch": True, "uniqueIds": True, "userCount": 2,
                                        "terminalCount": 2, "terminalOutcomes": ["done", "done"],
                                        "firstPromptPathValid": True, "secondPromptExact": True, "userIdsNativeShape": True,
                                        "firstMarkerPresent": True, "firstLineMarker": True, "suffixLines": 32,
                                        "suffixValid": True, "secondExact": True, "secondToolCount": 0,
                                        "firstAnswerDigest": continuity.digest(data.answers[0]),
                                        "secondAnswerDigest": continuity.digest(data.answers[1])}})
            proof = continuity.verify_incomplete_continuity(data.scope, Guard, data.wrapper, data.owner, data.hooks, diag, [])
            self.assertFalse(proof["passed"])
            self.assertTrue(proof["twoKnownNativeInputs"])
            self.assertTrue(proof["nativeSecondMarkerExact"])
            data.rollout[2]["payload"]["item"]["content"][0]["text"] = "other input"
            put_json(data.rollout_path, data.rollout, jsonl=True)
            with self.assertRaisesRegex(RuntimeError, "continuity-diagnostic-input"):
                continuity.verify_incomplete_continuity(data.scope, Guard, data.wrapper, data.owner, data.hooks, diag, [])

    def test_reject_browser_byte_identity_and_stream_forgery(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = fixture(Path(tmp))
            original = copy.deepcopy(data.browser)
            # each independent identity must match private attachment or exact observed response
            for key, value in (("attachmentSha256", "0" * 64), ("attachedPath", "/foreign/qualification-marker.txt"), ("threadId", original["turns"][0]["turnId"])):
                data.browser = {**original, key: value}
                with self.assertRaises(RuntimeError):
                    verify(data)
            data.browser = copy.deepcopy(original)
            data.browser["stream"]["firstDigest"] = "0" * 64
            with self.assertRaisesRegex(RuntimeError, "continuity-stream-digest"):
                verify(data)

    def test_duplicate_native_receipt_wrong_turn_or_tool_read_refuses(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = fixture(Path(tmp))
            original = copy.deepcopy(data.rollout)
            for variant in ("wrong-client", "duplicate", "reordered", "second-tool"):
                bad = copy.deepcopy(original)
                if variant == "wrong-client":
                    bad[2]["payload"]["item"]["client_id"] = data.browser["turns"][1]["clientMessageId"]
                elif variant == "duplicate":
                    bad.insert(2, bad[2])
                elif variant == "reordered":
                    bad[3], bad[4] = bad[4], bad[3]
                elif variant == "second-tool":
                    bad.insert(6, {"type": "response_item", "payload": {"type": "function_call"}})
                put_json(data.rollout_path, bad, jsonl=True)
                with self.assertRaises(RuntimeError):
                    verify(data)

    def test_duplicate_or_out_of_order_lifecycle_cannot_prove_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = fixture(Path(tmp))
            original = copy.deepcopy(data.trace)
            # reject a duplicated hook, and separately reject a reordered native complete
            for bad in ([original[0], *original], [*original[:4], *original[5:], original[4]], [{**original[0], "sourcePathDigest": "0" * 64}, *original[1:]]):
                put_json(data.trace_path, bad, jsonl=True)
                with self.assertRaises(RuntimeError):
                    verify(data)

    def test_queue_must_be_consumed_and_durable_history_must_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = fixture(Path(tmp))
            put_json(data.queue_path, {f"agent:{data.browser['agentId']}": [{"id": data.browser["queueId"]}]})
            with self.assertRaisesRegex(RuntimeError, "continuity-queue-not-drained"):
                verify(data)
            put_json(data.queue_path, {})
            history = json.loads(data.history_path.read_text())
            history[f"agent:{data.browser['agentId']}"][0]["answer"] = "different"
            put_json(data.history_path, history)
            with self.assertRaisesRegex(RuntimeError, "continuity-history-answer"):
                verify(data)


if __name__ == "__main__":
    unittest.main()
