"""Offline retained-session authority and phase separation tests."""
import unittest
from types import SimpleNamespace

from stock_omx_test_support import load_script

session = load_script("retained_session", "verify-stock-omx-product-session.py")


class SessionTests(unittest.TestCase):
    """Only fixed tests may use the same existing isolated owner."""

    def test_closed_phase_selection(self):
        """Reject arbitrary commands, paths, prompts, defaults and answers."""
        self.assertEqual(session.validate_command({"type": "session-phase", "phase": "continuity"}), "continuity")
        self.assertEqual(session.validate_command({"type": "session-phase", "phase": "approvals", "fixtureId": "file-0"}), "approvals")
        self.assertEqual(session.validate_command({"type": "session-phase", "phase": "inspect"}), "inspect")
        self.assertEqual(session.validate_command({"type": "session-phase", "phase": "resume-approval", "fixtureId": "file-0"}), "resume-approval")
        for invalid in (
            {"type": "session-phase", "phase": "continuity", "prompt": "arbitrary"},
            {"type": "session-phase", "phase": "approvals", "fixtureId": "other"},
            {"type": "session-phase", "phase": "approvals", "fixtureId": []},
            {"type": "session-phase", "phase": ["inspect"]},
            {"type": "session-phase", "phase": "close", "path": "/foreign"},
            {"type": "explicit-operator-answer", "answer": "Approve once"},
            None,
        ):
            self.assertIsNone(session.validate_command(invalid))

    def test_only_exact_settled_owner_is_reusable(self):
        """Do not turn a pending question, unknown owner or queue into a new test."""
        safe = {"agentId": "agent", "conversationId": "thread", "attention": "finished", "settled": True,
                "queuedCount": 0, "pendingQuestionCount": 0, "hasVisibleQuestion": False,
                "manualInputOnly": False, "preparing": False, "reconnect": False}
        self.assertTrue(session.safe_state(safe, "agent", "thread"))
        for changed in (
            {"agentId": "foreign"}, {"conversationId": "foreign"}, {"attention": "question"},
            {"settled": False}, {"queuedCount": 1}, {"pendingQuestionCount": 1},
            {"hasVisibleQuestion": True}, {"manualInputOnly": True}, {"preparing": True},
            {"reconnect": True}, {"queuedCount": False},
        ):
            self.assertFalse(session.safe_state(safe | changed, "agent", "thread"))


    def test_failed_phase_retains_healthy_authentication(self):
        """A controlled failure does not quarantine an independently settled owner."""
        self.assertEqual(session.next_phase_state(False, "continuity", {"safe": True, "effectGateOpened": True}, True), (False, False))
        self.assertEqual(session.next_phase_state(False, "continuity", {"safe": False, "effectGateOpened": False}, True), (False, True))
        self.assertEqual(session.next_phase_state(False, "inspect", {"safe": True, "effectGateOpened": False}, True), (False, False))

    def test_unknown_mutation_cannot_be_erased_by_inspect(self):
        """Retain the fixture but refuse further effects after an ambiguous admitted mutation."""
        unknown, blocked = session.next_phase_state(False, "approvals", {"safe": False, "effectGateOpened": True}, True)
        self.assertTrue(unknown and blocked)
        self.assertEqual(session.next_phase_state(unknown, "inspect", {"safe": True, "effectGateOpened": False}, True), (True, True))
        self.assertEqual(session.next_phase_state(False, "inspect", {"safe": True, "effectGateOpened": False}, False), (False, True))


    def test_exact_unsubmitted_pending_approval_can_be_reattached(self):
        """Only independently bound pending input, not an ambiguous response, may be resumed."""
        target = {"agentId": "agent", "conversationId": "thread"}
        state = {**target, "attention": "question", "settled": False, "queuedCount": 0,
                 "pendingQuestionCount": 1, "hasVisibleQuestion": True,
                 "manualInputOnly": False, "preparing": False, "reconnect": False}
        pending = {"fixtureId": "file-0", "questionId": "exact-question"}
        native = {"requestId": 9, "turnId": "exact-turn"}
        terminal = {**target, "phase": "approvals", "fixtureId": "file-0", "mutationCount": 1,
                    "mutationResponsesKnown": True, "ordinaryPromptWrites": 1, "slashPromptWrites": 0,
                    "questionWrites": 0, "closeWrites": 0, "state": state, "pendingApproval": pending}
        baseline = {"trace": [], "journal": []}

        def require(condition, gate):
            if not condition:
                raise RuntimeError(gate)

        h1 = SimpleNamespace(require=require)
        approval = SimpleNamespace(prove_preview=lambda *args: require(args[-1] == pending, "preview"),
                                   verify_native_pending=lambda *args: native,
                                   operation_ids=lambda *args: [])
        args = (None, h1, None, approval, {"threadId": "thread"}, target, "approvals", "file-0")
        proof = session.prove_recoverable_approval(*args, terminal, baseline)
        self.assertEqual(proof["pending"], pending)
        self.assertEqual(proof["native"], native)
        self.assertEqual(session.next_phase_state(False, "approvals", {"safe": False, "effectGateOpened": True, "recoverablePending": True}, True), (False, True))
        for changed in ({"questionWrites": 1}, {"mutationResponsesKnown": False}, {"fixtureId": "file-1"}, {"state": state | {"pendingQuestionCount": 2}}):
            self.assertIsNone(session.prove_recoverable_approval(*args, terminal | changed, baseline))
        approval.operation_ids = lambda *args: ["accepted-operation"]
        self.assertIsNone(session.prove_recoverable_approval(*args, terminal, baseline))


if __name__ == "__main__":
    unittest.main()
