"""Offline tests for exact harmless approval previews and effect receipts."""
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from stock_omx_test_support import load_script

approval = load_script("approval", "verify-stock-omx-product-approval.py")


class Harness:
    """Use the same fail-closed assertion shape without any runtime fixture."""

    @staticmethod
    def require(value, gate):
        """Reject an unproved assertion."""
        if not value:
            raise RuntimeError(gate)

    @staticmethod
    def private_file(path):
        """Require the fixture-generated regular file."""
        assert path.is_file() and path.resolve() == path


class ApprovalTests(unittest.TestCase):
    """Exercise callback identity and pre-effect proof without real model traffic."""

    def setUp(self):
        """Create one bounded disposable test tree."""
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        workspace, evidence = root / "work", root / "evidence"
        workspace.mkdir()
        evidence.mkdir()
        self.scope = SimpleNamespace(root=root, subpaths={"workspace": workspace, "evidence": evidence})
        self.h1 = Harness()
        self.wrapper = SimpleNamespace(read_limited_json=lambda path, limit: json.loads(path.read_text()))
        self.question = "codex-question-" + "a" * 32

    def event(self, case):
        """Construct a fixed private preview without executing any command."""
        kind, index = case.split("-")
        target = self.scope.subpaths["workspace"] / f"qualification-approval-{index}.txt"
        preview = {"id": "native-item", "command": "pwd"} if kind == "command" else {
            "id": "native-item", "path": str(target), "displayPath": str(target), "patch": "RAC_APPROVAL_QUALIFICATION\n"}
        return {"fixtureId": case, "kind": kind, "questionId": self.question, "fieldId": "decision",
                "choices": list(approval.CHOICES), "preview": preview,
                **({"detail": "pwd"} if kind == "command" else {})}

    def test_fixed_command_preview(self):
        """Only the fixed no-write command reaches an operator event."""
        event = self.event("command-0")
        result = approval.prove_preview(self.scope, self.h1, event)
        self.assertEqual(result["qualificationScenario"], "Approve once")
        event["preview"]["command"] = "unreviewed"
        with self.assertRaisesRegex(RuntimeError, "approval-command-preview"):
            approval.prove_preview(self.scope, self.h1, event)

    def test_file_absence_and_exact_patch(self):
        """Refuse a changed patch or already-existing file before seeking authority."""
        event = self.event("file-1")
        self.assertEqual(approval.prove_preview(self.scope, self.h1, event)["qualificationScenario"], "Decline")
        changed = self.event("file-1")
        changed["preview"]["patch"] += "+unexpected\n"
        with self.assertRaisesRegex(RuntimeError, "approval-file-preview"):
            approval.prove_preview(self.scope, self.h1, changed)
        Path(event["preview"]["path"]).write_text("old")
        with self.assertRaisesRegex(RuntimeError, "approval-file-before"):
            approval.prove_preview(self.scope, self.h1, event)

    def test_native_pending_binds_visible_request_and_exact_cwd(self):
        """Require independent native identity and effect before requesting a decision."""
        event = self.event("command-0")
        path = self.scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl"
        receipt = {"kind": "approval", "threadId": "thread", "turnId": "turn", "itemId": "native-item",
                   "requestId": 11, "questionId": self.question, "method": "item/commandExecution/requestApproval",
                   "preview": {"kind": "command", "commandDigest": approval.digest(b"pwd"),
                               "cwdDigest": approval.digest(str(self.scope.subpaths["workspace"]).encode())}}
        owner = {"threadId": "thread", "turnId": "bootstrap"}
        path.write_text(json.dumps(receipt) + "\n")
        self.assertEqual(approval.verify_native_pending(self.scope, self.h1, owner, event, []), receipt)
        event["questionId"] = "codex-question-" + "b" * 32
        with self.assertRaisesRegex(RuntimeError, "approval-native-pending-identity"):
            approval.verify_native_pending(self.scope, self.h1, owner, event, [])
        event["questionId"] = self.question
        receipt["preview"]["cwdDigest"] = approval.digest(b"/unrelated")
        path.write_text(json.dumps(receipt) + "\n")
        with self.assertRaisesRegex(RuntimeError, "approval-native-command-preview"):
            approval.verify_native_pending(self.scope, self.h1, owner, event, [])

    def test_no_callback_is_incomplete(self):
        """A settled missing native approval cannot be promoted to a pass."""
        path = self.scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl"
        row = {"kind": "turn", "threadId": "thread", "turnId": "turn", "status": "completed", "errorAbsent": True}
        path.write_text(json.dumps(row) + "\n")
        receipt = approval.verify_missing_approval(self.scope, self.h1, self.wrapper, {"threadId": "thread"}, "command-0", [], [])
        self.assertFalse(receipt["passed"])
        with self.assertRaisesRegex(RuntimeError, "approval-unavailable-terminal"):
            approval.verify_missing_approval(self.scope, self.h1, self.wrapper, {"threadId": "other"}, "command-0", [], [])


if __name__ == "__main__":
    unittest.main()
