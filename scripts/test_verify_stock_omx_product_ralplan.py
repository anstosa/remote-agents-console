"""Offline verification of pinned native activity and advisory byte evidence."""
import json
import unittest
from types import SimpleNamespace

from stock_omx_test_support import load_script

RALPLAN = load_script("product_ralplan", "verify-stock-omx-product-ralplan.py")


class ProofFailure(Exception):
    """Offline test refusal."""


def require(condition, gate):
    """Fail with exact source verifier boundary."""
    if not condition:
        raise ProofFailure(gate)


H1 = SimpleNamespace(require=require)


def call(role, call_id):
    """Construct a pinned native response item for the offline verifier."""
    return {"type": "response_item", "payload": {"type": "function_call", "name": "spawn_agent", "call_id": call_id,
            "arguments": json.dumps({"agent_type": role, "task_name": role, "message": "offline only"})}}


def legacy_activity(child, phase, call_id):
    """Represent the legacy native durable start projection."""
    return {"type": "event_msg", "payload": {"type": "sub_agent_activity", "agent_thread_id": child,
            "kind": phase, "event_id": call_id}}


def paginated_activity(child, phase, call_id):
    """Represent a durable paginated item_completed activity."""
    return {"type": "event_msg", "payload": {"type": "item_completed", "item": {
            "type": "SubAgentActivity", "id": call_id, "kind": phase, "agent_thread_id": child}}}


def sequence(legacy=False):
    """Produce source-shaped sequential role evidence for unit tests only."""
    rows = []
    for index, role in enumerate(RALPLAN.ROLES):
        child = f"offline-{role}"
        call_id = f"call-{index}"
        rows.extend([call(role, call_id),
                     (legacy_activity if legacy else paginated_activity)(child, "started", call_id),
                     paginated_activity(child, "completed", f"completed-{index}")])
    return rows


class RalplanProofTests(unittest.TestCase):
    """Prove temporal and byte-binding verifier refusal cases."""

    def test_both_durable_history_modes(self):
        """Require every role completion before the next role starts."""
        expected = {role: f"offline-{role}" for role in RALPLAN.ROLES}
        self.assertEqual(RALPLAN.role_sequence(sequence(), H1), expected)
        self.assertEqual(RALPLAN.role_sequence(sequence(True), H1), expected)

    def test_parallel_roles_refused(self):
        """Starting the Architect before Planner completion cannot qualify."""
        rows = sequence()
        rows[2], rows[3], rows[4] = rows[3], rows[4], rows[2]
        with self.assertRaisesRegex(ProofFailure, "ralplan-native-role-sequence"):
            RALPLAN.role_sequence(rows, H1)

    def test_role_call_and_completion_binding(self):
        """A fake label, unrelated tool call, duplicate child or missing completion fails."""
        rows = sequence()
        rows[0] = call("unrelated", "call-0")
        with self.assertRaisesRegex(ProofFailure, "ralplan-native-role-call"):
            RALPLAN.role_sequence(rows, H1)
        rows = sequence()
        rows[1]["payload"]["item"]["id"] = "foreign"
        with self.assertRaisesRegex(ProofFailure, "ralplan-native-role-start"):
            RALPLAN.role_sequence(rows, H1)
        rows = sequence()
        rows[-1]["payload"]["item"]["agent_thread_id"] = "foreign"
        with self.assertRaisesRegex(ProofFailure, "ralplan-native-role-complete"):
            RALPLAN.role_sequence(rows, H1)
        with self.assertRaisesRegex(ProofFailure, "ralplan-native-role-count"):
            RALPLAN.role_sequence(sequence()[:-1], H1)

    def test_artifact_digest_cross_language(self):
        """Match the stock Node crypto domain and length-prefix contract."""
        self.assertEqual(RALPLAN.hash_parts("omx.ralplan.advisory.artifact.v1",
                         [".omx/plans/prd-qualification-marker.md", b"fixture\n"]),
                         "313449727c085609b1d1490de3e65f1572c67144fb94adbeee19e476a2dc06a5")


if __name__ == "__main__":
    unittest.main()
