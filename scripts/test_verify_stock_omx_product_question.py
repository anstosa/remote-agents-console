"""Offline contract tests only; no model, real account, or human answer is simulated in qualification."""
import io
import json
import os
import tempfile
import unittest
import subprocess
from unittest.mock import Mock, patch
from pathlib import Path
from types import SimpleNamespace

from stock_omx_test_support import load_script


question = load_script("question_receipt_test", "verify-stock-omx-product-question.py")
runner = load_script("product_real_runner_test", "verify-stock-omx-product-real-provider.py")
auth = load_script("product_real_auth_test", "verify-stock-omx-product-auth.py")


class Guard:
    ProductHarnessFailure = RuntimeError

    @staticmethod
    def require(ok, gate):
        if not ok:
            raise RuntimeError(gate)

    @staticmethod
    def private_file(path):
        if not path.is_file():
            raise RuntimeError("private-file")


class ProductQuestionContracts(unittest.TestCase):
    def test_browser_refusal_retains_only_fixed_stage(self):
        # offline frames carry no actual native dialog or model output
        for row, expected in (({"type": "qualification-refused", "gate": "question-form-visible"}, "product-real-question-form-visible"), ({"type": "qualification-refused", "gate": "question-plan-command", "httpStatus": 409}, "product-real-question-plan-command:409"), ({"type": "qualification-refused", "gate": "private native content"}, "product-real-browser-frame")):
            read, write = os.pipe()
            try:
                os.write(write, json.dumps(row).encode() + b"\n")
                with os.fdopen(read, "rb") as stream, self.assertRaisesRegex(RuntimeError, expected):
                    runner.frame(stream, Guard)
            finally:
                os.close(write)

    def test_explicit_answer_must_match_actual_request(self):
        observed = {"type": "operator-input-required", "questionId": "q", "fieldId": "label", "header": "Qualification", "question": "Fixture question?", "choices": ["Alpha", "Beta"]}
        emitted = []
        real = SimpleNamespace(emit_operator_event=emitted.append)
        # invalid, empty, or wrong-request input cannot become an answer
        for raw in (b"", b"\n", b'{"questionId":"other","fieldId":"label","answer":"Alpha"}\n', b'{"questionId":"q","fieldId":"label","answer":""}\n'):
            with self.assertRaises((RuntimeError, ValueError)):
                runner.operator_answer(observed, Guard, real, io.BytesIO(raw))
        value = runner.operator_answer(observed, Guard, real, io.BytesIO(b'{"questionId":"q","fieldId":"label","answer":"Beta"}\n'))
        self.assertEqual(value, "Beta")
        self.assertEqual(emitted[-1]["questionId"], "q")

    def test_same_holder_login_uses_one_exact_request_and_explicit_native_completion(self):
        with tempfile.TemporaryDirectory() as temporary:
            evidence = Path(temporary)
            scope = SimpleNamespace(subpaths={"evidence": evidence, "codexHome": evidence})
            wrapper = SimpleNamespace(read_limited_json=lambda path, _limit: json.loads(path.read_text()))
            process = Mock()
            process.poll.return_value = None
            owner, gate = "sha256:" + "a" * 64, "b" * 64
            browser = {"conversationId": "thread", "agentId": "agent"}
            device = {"schema": auth.SCHEMA, "threadId": "thread", "verificationUrl": "https://auth.openai.com/codex/device", "userCode": "TEST-CODE"}
            result = {"schema": auth.SCHEMA, "threadId": "thread", "status": "authenticated", "accountType": "chatgpt"}
            # release only test fixture machine frames; never perform account authentication
            def ready(_seconds):
                request = json.loads((evidence / "product-auth-request.json").read_text())
                self.assertEqual(request, {"schema": auth.SCHEMA, "threadId": "thread", "agentId": "agent", "ownerReceiptSha256": owner, "gateReceiptSha256": gate})
                auth.publish_request(evidence / "product-auth-device.json", device)

            def emit(event):
                self.assertEqual(event, {"schema": auth.SCHEMA, "type": "device-login-required", "verificationUrl": device["verificationUrl"], "userCode": device["userCode"]})
                self.assertFalse((evidence / "product-auth-device.json").exists())
                auth.publish_request(evidence / "product-auth-result.json", result)

            real = SimpleNamespace(emit_operator_event=emit, observe_auth_file=Mock(side_effect=[{"state": "absent"}, {"state": "regular-private", "bytesBucket": 64}]))
            with patch.object(auth.time, "sleep", ready):
                receipt = auth.authenticate_proved_holder(scope, wrapper, Guard, real, browser, owner, gate, (process,))
            self.assertTrue(receipt["sameSelectedHolder"])
            self.assertNotIn("userCode", receipt)
            self.assertEqual((evidence / "product-auth-request.json").stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                auth.publish_request(evidence / "product-auth-request.json", {})

    def test_same_holder_login_refuses_wrong_thread_url_and_failed_result(self):
        device = {"schema": auth.SCHEMA, "threadId": "thread", "verificationUrl": "https://auth.openai.com/codex/device", "userCode": "TEST-CODE"}
        for row in ({**device, "threadId": "foreign"}, {**device, "verificationUrl": "https://auth.openai.com.evil.invalid/codex/device"}, {**device, "loginId": "private"}):
            with self.assertRaisesRegex(RuntimeError, "same-holder-auth-device"):
                auth.verify_device(row, "thread", Guard)
        with self.assertRaisesRegex(RuntimeError, "same-holder-auth-completion-failed"):
            auth.verify_result({"schema": auth.SCHEMA, "threadId": "thread", "status": "refused", "category": "completion-failed"}, "thread", Guard)
        with self.assertRaisesRegex(RuntimeError, "same-holder-auth-result"):
            auth.verify_result({"schema": auth.SCHEMA, "threadId": "foreign", "status": "authenticated", "accountType": "chatgpt"}, "thread", Guard)

    def test_journal_requires_exact_owner_answer_and_hooks(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            evidence = root / "evidence"
            evidence.mkdir()
            journal_path = root / "rac/.data/native-question-answers/journal.json"
            # create the owner-private journal boundary explicitly
            journal_path.parent.mkdir(parents=True, mode=0o700)
            scope = SimpleNamespace(root=root, subpaths={"evidence": evidence})
            wrapper = SimpleNamespace(read_limited_json=lambda path, _limit: json.loads(path.read_text()))
            owner = {"threadId": "thread", "turnId": "startup", "wrapper": {"pid": 42, "startTime": "123"}}
            identity = {"kind": "omx", "requestKind": "question", "processLaunchGeneration": "g", "processProof": "p", "holderChildIdentity": owner["wrapper"], "threadId": "thread", "turnId": "turn", "method": "item/tool/requestUserInput", "requestId": 1, "itemId": "item", "questionIds": ["label"]}
            # generate the actual TypeScript journal with inert test identity, instead of duplicating its digest convention
            repo = Path(__file__).resolve().parents[1]
            journal_module = (repo / "apps/server/src/transports/native-answer-journal.ts").as_posix()
            script = f"""
import {{ NativeAnswerJournal }} from {json.dumps(journal_module)};
(async () => {{
  const journal = new NativeAnswerJournal(process.argv[1]);
  const identity = JSON.parse(process.argv[2]);
  const accepted = await journal.accept(identity, {{label: {{answers: ['Beta']}}}}, {{kind: 'question', actor: 'operator', answerAuthorized: true}});
  await journal.markSubmitted(accepted.operation.id);
  await journal.markResolved(accepted.operation.id);
}})().catch(() => {{ process.exitCode = 1; }});
"""
            subprocess.run(["node", str(repo / "apps/server/node_modules/tsx/dist/cli.mjs"), "-e", script, str(root / "rac"), json.dumps(identity)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
            hooks = [{"eventName": name, "source": "plugin", "sourcePath": "<private>/hooks.json", "displayOrder": order} for name, order in (("userPromptSubmit", 3), ("stop", 6))]
            rows = [{"kind": "hook", "threadId": "thread", "turnId": "turn", "event": hook["eventName"], "phase": phase, "runId": hook["eventName"], "sourcePathDigest": question.digest(str(root / "hooks.json").encode()), "displayOrder": hook["displayOrder"], "status": status} for hook in hooks for phase, status in (("started", "running"), ("completed", "completed"))]
            rows.append({"kind": "turn", "threadId": "thread", "turnId": "turn", "status": "completed", "errorAbsent": True})
            trace = evidence / "product-lifecycle-initial.jsonl"
            trace.write_text("\n".join(json.dumps(row) for row in rows))
            native_proof = {"kind": "omx", "processLaunchGeneration": "g", "processProofId": "p"}
            field = {"id": "label", "header": "Qualification", "question": "Fixture question?", "isOther": False, "isSecret": False, "options": [{"label": "Alpha", "description": ""}, {"label": "Beta", "description": ""}]}
            native = {"threadId": "thread", "turnId": "turn", "itemId": "item", "isBlocking": True, "questions": [field]}
            question_id = "codex-question-" + question.digest(question.exact_json(["thread", "turn", "item", "number", 1, native]))[:32]
            browser = {"renderedQuestion": True, "noDefaultChoice": True, "explicitUiAnswer": True, "answerReadback": True, "answerSha256": question.digest(b"Beta"), "promptSha256": "fixture", "questionId": question_id, "field": field}
            result = question.verify_question_receipt(scope, Guard, wrapper, owner, hooks, "Beta", browser, native_proof, question_id)
            self.assertEqual(result["journalState"], "resolved")
            with self.assertRaisesRegex(RuntimeError, "question-owner-binding"):
                question.verify_question_receipt(scope, Guard, wrapper, {**owner, "wrapper": {"pid": 43, "startTime": "123"}}, hooks, "Beta", browser, native_proof, question_id)
            with self.assertRaisesRegex(RuntimeError, "question-browser-receipt"):
                question.verify_question_receipt(scope, Guard, wrapper, owner, hooks, "Alpha", browser, native_proof, question_id)
            with self.assertRaisesRegex(RuntimeError, "question-native-proof"):
                question.verify_question_receipt(scope, Guard, wrapper, owner, hooks, "Beta", browser, {**native_proof, "processProofId": "foreign"}, question_id)
            with self.assertRaisesRegex(RuntimeError, "question-visible-identity"):
                question.verify_question_receipt(scope, Guard, wrapper, owner, hooks, "Beta", browser, native_proof, "foreign")
            trace.write_text("\n".join(json.dumps(row) for row in rows[1:]))
            with self.assertRaisesRegex(RuntimeError, "question-hook-lifecycle"):
                question.verify_question_receipt(scope, Guard, wrapper, owner, hooks, "Beta", browser, native_proof, question_id)


if __name__ == "__main__":
    unittest.main()
