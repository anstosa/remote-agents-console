"""Offline proof tests; no retained fixture, models, processes, or credentials are accessed."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from stock_omx_test_support import load_script


REPAIR = load_script("runtime_repair_test", "verify-stock-omx-product-runtime-requalification.py")
SESSION = load_script("runtime_repair_session_test", "verify-stock-omx-product-session.py")
RECOVERED = load_script("runtime_repair_previous_test", "verify-stock-omx-product-recovered-session.py")
TARGET = {"agentId": "agent", "conversationId": "thread"}
PRIOR_TURN = "previously-interrupted"
TURN = REPAIR.CANCELLED_TURN


def require(condition, gate):
    """Model the verifier's fixed refusal gate for assertions."""
    if not condition:
        raise ValueError(gate)


H1 = SimpleNamespace(require=require)


def line(row):
    """Encode one simulated native observer record."""
    return json.dumps(row, separators=(",", ":")).encode() + b"\n"


def terminal(turn, status="interrupted"):
    """Produce the exact turn terminal shape used by the lifecycle observer."""
    return {"kind": "turn", "threadId": TARGET["conversationId"], "turnId": turn, "status": status, "errorAbsent": True}


def hook(turn, phase, event="userPromptSubmit"):
    """Simulate only the lifecycle metadata needed to bind an exact native hook run."""
    return {"kind": "hook", "threadId": TARGET["conversationId"], "turnId": turn, "event": event,
            "phase": phase, "status": "running" if phase == "started" else "completed", "displayOrder": 6,
            "runId": "same-native-run", "sourcePathDigest": "a" * 64}


def cancellation(scope, initial, before, after):
    """Build a simulated parent receipt independently of the verifier's native proof."""
    return {"schema": REPAIR.CANCEL_SCHEMA, "nonce": scope.nonce, **TARGET, "turnId": TURN,
            "cancelled": {**TARGET, "turnId": TURN, "verified": True, "settled": True, "outcome": "cancelled"},
            "initialTraceSha256": REPAIR.sha256(initial), "recoveredBeforeSha256": REPAIR.sha256(before),
            "recoveredBeforeBytes": len(before), "recoveredAfterSha256": REPAIR.sha256(before + after),
            "journalBefore": [], "journalAfter": []}


class FrontierTests(unittest.TestCase):
    """No new qualification starts until the exact prior effect is accounted for."""

    def setUp(self):
        """Freeze two distinct physical trace histories and an exact cancellation."""
        self.scope = SimpleNamespace(nonce="fixture-nonce")
        self.initial = line(terminal("bootstrap", "completed")) + line(terminal(PRIOR_TURN))
        self.before = line(hook(TURN, "started")) + line(hook(TURN, "completed"))
        self.after = line(terminal(TURN))
        self.receipt = cancellation(self.scope, self.initial, self.before, self.after)

    def verify(self, receipt=None, initial=None, recovered=None, journal=None, prior_turn=PRIOR_TURN):
        """Supply explicit substitutions without silently replacing an invalid empty candidate."""
        return REPAIR.validate_cancellation_frontier(H1, self.scope, TARGET, prior_turn,
            self.receipt if receipt is None else receipt, self.initial if initial is None else initial,
            self.before + self.after if recovered is None else recovered, [] if journal is None else journal)

    def test_exact_cancellation_is_the_last_effect(self):
        """Prove only this native cancellation, keeping both original trace identities intact."""
        self.assertEqual(self.verify(), {"initialTraceSha256": REPAIR.sha256(self.initial),
                                        "recoveredAfterSha256": REPAIR.sha256(self.before + self.after), "turnId": TURN})
        # a genuine same-turn stop hook may precede the interrupt terminal
        after = line(hook(TURN, "started", "stop")) + line(hook(TURN, "completed", "stop")) + self.after
        self.verify(cancellation(self.scope, self.initial, self.before, after), recovered=self.before + after)

    def test_wrong_scope_turn_or_answer_refused(self):
        """Neither another selected target nor any previous operator answer has authority."""
        for change in ({"nonce": "foreign"}, {"agentId": "other"}, {"conversationId": "other"}, {"turnId": "other"},
                       {"journalBefore": ["answer"]}, {"journalAfter": ["answer"]}, {"cancelled": {}}, {"extra": True}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.verify({**self.receipt, **change})
        with self.assertRaisesRegex(ValueError, "runtime-repair-question-journal"):
            self.verify(journal=["already-answered"])

    def test_physical_trace_integrity_and_prefix(self):
        """Rewriting original history or an unfinished line does not satisfy the saved receipt."""
        for old, new in ((self.initial + b"\n", self.before + self.after),
                         (self.initial, self.before + self.after + line(terminal("next-turn"))),
                         (self.initial, self.before[:-1] + self.after),
                         (self.initial, self.before)):
            with self.subTest(old=old, new=new), self.assertRaises(ValueError):
                self.verify(initial=old, recovered=new)

    def test_regenerated_receipt_cannot_hide_another_native_effect(self):
        """Even matching attacker-chosen digests cannot replace the observed interruption contract."""
        cases = ((self.initial, self.before, line(terminal(TURN, "completed"))),
                 (self.initial, self.before, self.after + line(terminal("next-turn"))),
                 (self.initial, self.before, line(terminal("other-turn"))),
                 (self.initial, self.before, line({"kind": "approval", "threadId": "thread", "turnId": TURN}) + self.after),
                 (self.initial, self.before + line(hook("next-turn", "started")), self.after),
                 (self.initial, line(hook(TURN, "started")) + line({**hook(TURN, "completed"), "runId": "changed"}), self.after),
                 (line(hook("open-prior-turn", "started")) + self.initial, self.before, self.after),
                 (self.initial + line(terminal(TURN)), self.before, self.after))
        for old, before, after in cases:
            with self.subTest(old=old, before=before, after=after), self.assertRaises(ValueError):
                self.verify(cancellation(self.scope, old, before, after), initial=old, recovered=before + after)


class OwnedFixtureTests(unittest.TestCase):
    """Exercise file and admission guards exclusively under a new temporary test root."""

    def setUp(self):
        """Create private test paths that have no credentials or native processes."""
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name).resolve()
        for name in ("evidence", "answers", "tmp"):
            (root / name).mkdir(mode=0o700)
        self.scope = SimpleNamespace(root=root, nonce="fixture-nonce", subpaths={name: root / name for name in ("evidence", "answers", "tmp")})
        self.binary = root / REPAIR.RUNTIME_PATH
        self.binary.parent.mkdir(parents=True)
        self.sidecar = self.binary.with_name(self.binary.name + ".sha256")
        self.runtime = b"test binary bytes, never executed"
        self.write(self.binary, self.runtime, 0o755)
        self.write(self.sidecar, REPAIR.sha256(self.runtime).encode() + b"\n")
        self.stage = {"schema": REPAIR.STAGE_SCHEMA, "nonce": self.scope.nonce, **TARGET, "sha256": REPAIR.sha256(self.runtime),
                      "bytes": len(self.runtime), "relativePath": REPAIR.RUNTIME_PATH, "verifiedResolver": True,
                      "schemaProbePassed": True, "leaseProbePassed": True, "stockPublisher": True}

    def write(self, path, raw, mode=0o600):
        """Write a synthetic private test asset and assign its explicit mode."""
        path.write_bytes(raw)
        path.chmod(mode)

    def verified_stage(self, stage=None):
        """Use a small synthetic pinned asset rather than reading the live runtime executable."""
        with mock.patch.multiple(REPAIR, RUNTIME_SHA256=REPAIR.sha256(self.runtime), RUNTIME_BYTES=len(self.runtime)):
            return REPAIR.verify_stage(self.scope, H1, TARGET, self.stage if stage is None else stage)

    def test_stage_checks_exact_pin_and_stock_publisher_path(self):
        """Only the independently approved digest, size, and generic stock cache location are accepted."""
        self.assertEqual(REPAIR.RUNTIME_SHA256, "05cc2f60c381644827517c9e25947205b9aec95e860160e5c28a03c200b2eefa")
        self.assertEqual(REPAIR.RUNTIME_BYTES, 1_469_128)
        self.assertEqual(self.verified_stage(), self.stage)
        for value in ({"nonce": "other"}, {"sha256": "a" * 64}, {"bytes": 1}, {"relativePath": "xdg-cache/omx-runtime"},
                      {"relativePath": "../foreign-runtime"}, {"verifiedResolver": False}, {"schemaProbePassed": False},
                      {"leaseProbePassed": False}, {"stockPublisher": False}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.verified_stage({**self.stage, **value})

    def test_runtime_sidecar_and_file_identity_changes_refused(self):
        """A stale receipt cannot authenticate altered bytes, sidecar, or redirected assets."""
        self.write(self.binary, self.runtime[::-1], 0o755)
        with self.assertRaises(ValueError):
            self.verified_stage()
        self.write(self.binary, self.runtime, 0o755)
        self.write(self.sidecar, b"a" * 64 + b"\n")
        with self.assertRaises(ValueError):
            self.verified_stage()
        self.write(self.sidecar, REPAIR.sha256(self.runtime).encode() + b"\n")
        self.binary.chmod(0o775)
        with self.assertRaises(ValueError):
            self.verified_stage()
        self.binary.chmod(0o755)
        self.binary.rename(alias := self.binary.with_name("replacement"))
        self.binary.symlink_to(alias)
        with self.assertRaises(ValueError):
            self.verified_stage()
        self.binary.unlink()
        os.link(alias, self.binary)
        with self.assertRaises(ValueError):
            self.verified_stage()

    def test_completed_stage_cannot_leave_temporary_runtime_files(self):
        """Refuse a partial publication with an input copy or scratch lease root left behind."""
        original = self.scope.subpaths["tmp"] / "native-runtime-approved-input"
        scratch = self.scope.subpaths["tmp"] / "native-runtime-lease-preflight"
        self.write(original, b"runtime source copy")
        with self.assertRaisesRegex(ValueError, "runtime-repair-stage-cleanup"):
            self.verified_stage()
        original.unlink()
        scratch.mkdir()
        with self.assertRaisesRegex(ValueError, "runtime-repair-stage-cleanup"):
            self.verified_stage()
        scratch.rmdir()
        scratch.symlink_to(self.scope.root / "missing")
        with self.assertRaisesRegex(ValueError, "runtime-repair-stage-cleanup"):
            self.verified_stage()

    def test_old_claim_is_preserved_and_repair_claim_is_one_time(self):
        """The original claim stays untouched and the new admission cannot be consumed twice."""
        path = self.scope.subpaths["evidence"] / REPAIR.OLD_CLAIM_NAME
        old = json.dumps({"schema": "rac-retained-coordinator-claim/v1", "nonce": self.scope.nonce, **TARGET}).encode()
        self.write(path, old)
        REPAIR.verify_old_claim(self.scope, H1, TARGET)
        frontier = {"turnId": TURN, "initialTraceSha256": "a" * 64, "recoveredAfterSha256": "b" * 64}
        REPAIR.claim_repair(self.scope, H1, TARGET, frontier, self.stage)
        self.assertEqual(path.read_bytes(), old)
        newpath = self.scope.subpaths["evidence"] / REPAIR.CLAIM_NAME
        self.assertEqual(json.loads(newpath.read_bytes())["frontier"], frontier)
        with self.assertRaisesRegex(ValueError, "runtime-repair-claimed"):
            REPAIR.claim_repair(self.scope, H1, TARGET, frontier, self.stage)
        path.unlink()
        with self.assertRaises(FileNotFoundError):
            REPAIR.verify_old_claim(self.scope, H1, TARGET)

    def test_fifo_lock_prevents_parallel_admission_and_eof(self):
        """Use only the fixed repair channel; one writer leaving is never a response."""
        fifo = self.scope.subpaths["answers"] / REPAIR.FIFO_NAME
        os.mkfifo(fifo, 0o600)
        with REPAIR.repair_input(self.scope, H1) as stream:
            with self.assertRaises(BlockingIOError):
                REPAIR.repair_input(self.scope, H1)
            os.set_blocking(stream.fileno(), False)
            self.assertIsNone(stream.buffer.read(1))
            with fifo.open("wb", buffering=0) as writer:
                writer.write(b"explicit answer\n")
            self.assertEqual(stream.buffer.readline(), b"explicit answer\n")
            self.assertIsNone(stream.buffer.read(1))

    def test_both_coordinator_locks_held_and_bound_to_original_inode(self):
        """The old claim alone is not exclusivity; hold both independent FIFO locks."""
        directory = self.scope.subpaths["answers"]
        legacy = directory / REPAIR.LEGACY_FIFO_NAME
        new = directory / REPAIR.FIFO_NAME
        os.mkfifo(legacy, 0o600)
        os.mkfifo(new, 0o600)
        with RECOVERED.retained_input(self.scope, H1) as old_stream, REPAIR.repair_input(self.scope, H1) as new_stream:
            with self.assertRaisesRegex(ValueError, "retained-session-coordinator-live"):
                RECOVERED.retained_input(self.scope, H1)
            with self.assertRaises(BlockingIOError):
                REPAIR.repair_input(self.scope, H1)
            REPAIR.verify_fifo_identity(self.scope, H1, old_stream, REPAIR.LEGACY_FIFO_NAME)
            REPAIR.verify_fifo_identity(self.scope, H1, new_stream, REPAIR.FIFO_NAME)
            legacy.unlink()
            os.mkfifo(legacy, 0o600)
            with self.assertRaisesRegex(ValueError, "runtime-repair-input-replaced"):
                REPAIR.verify_fifo_identity(self.scope, H1, old_stream, REPAIR.LEGACY_FIFO_NAME)


class HandoffTests(unittest.TestCase):
    """Prove stopped original admission and retired prior coordinator using mocked proc observations."""

    def setUp(self):
        """Model exact distinct controller, supervisor, and retired coordinator birth coordinates."""
        self.scope = SimpleNamespace(nonce="fixture-nonce")
        self.args = SimpleNamespace(supervisor_pid=220, supervisor_birth=16516371, controller_pid=5282, controller_birth="16900617")
        self.old_hash = "a" * 64
        self.handoff = {"schema": REPAIR.HANDOFF_SCHEMA, "nonce": self.scope.nonce, **TARGET, "turnId": TURN,
                        "supervisor": {"pid": self.args.supervisor_pid, "birth": str(self.args.supervisor_birth), "state": "T"},
                        "priorCoordinator": {"pid": 5512, "birth": "16900618", "exitObserved": True},
                        "controller": {"pid": self.args.controller_pid, "birth": self.args.controller_birth}, "oldClaimSha256": self.old_hash}
        self.stopped = {"birth": str(self.args.supervisor_birth), "state": "T"}

    def verify(self, handoff=None, observations=None):
        """Supply synthetic process evidence and never inspect any live process."""
        with mock.patch.object(REPAIR, "process_observation", side_effect=[self.stopped, None, self.stopped] if observations is None else observations):
            return REPAIR.verify_handoff(self.scope, H1, self.args, TARGET, self.handoff if handoff is None else handoff, self.old_hash)

    def test_frozen_supervisor_and_absent_or_retired_prior_required(self):
        """Only the exact stopped supervisor may remain; PID reuse does not revive a former birth."""
        self.verify()
        self.verify(observations=[self.stopped, {"birth": "16900618", "state": "Z"}, self.stopped])
        self.verify(observations=[self.stopped, {"birth": "16999999", "state": "S"}, self.stopped])
        for observations in ([{**self.stopped, "state": "S"}], [{**self.stopped, "birth": "changed"}], [None],
                             [self.stopped, {"birth": "16900618", "state": "S"}],
                             [self.stopped, None, {**self.stopped, "state": "R"}]):
            with self.subTest(observations=observations), self.assertRaises(ValueError):
                self.verify(observations=observations)

    def test_handoff_pinned_target_birth_and_claim_hash(self):
        """A changed prior claim, process identity, or missing observed exit cannot admit repair."""
        for change in ({"nonce": "other"}, {"turnId": "other"}, {"oldClaimSha256": "b" * 64}, {"agentId": "other"},
                       {"controller": {"pid": 5282, "birth": "different"}},
                       {"supervisor": {"pid": 220, "birth": "different", "state": "T"}},
                       {"priorCoordinator": {"pid": 220, "birth": "16900618", "exitObserved": True}},
                       {"priorCoordinator": {"pid": 5512, "birth": "16900618", "exitObserved": False}}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.verify({**self.handoff, **change})

    def test_process_observation_validates_selected_stat(self):
        """Parse only the specified PID's stat and refuse ambiguous or malformed birth evidence."""
        fields = ["T"] + ["0"] * 18 + [str(self.args.supervisor_birth)]
        with mock.patch.object(Path, "read_text", return_value="220 (python worker) " + " ".join(fields)):
            self.assertEqual(REPAIR.process_observation(220, H1), self.stopped)
        with mock.patch.object(Path, "read_text", side_effect=FileNotFoundError):
            self.assertIsNone(REPAIR.process_observation(5512, H1))
        with mock.patch.object(Path, "read_text", return_value="221 (different) " + " ".join(fields)):
            with self.assertRaisesRegex(ValueError, "runtime-repair-handoff-process-stat"):
                REPAIR.process_observation(220, H1)


class InspectionTests(unittest.TestCase):
    """A terminal native interruption also requires an independently settled product UI."""

    def test_exact_settled_readback_required(self):
        """Reject a pending question, model write, or different terminal despite successful HTTP."""
        result = {"phase": "inspect", "status": "complete", "safe": True, "effectGateOpened": False}
        state = {**TARGET, "settled": True, "attention": "finished", "queuedCount": 0, "pendingQuestionCount": 0,
                 "hasVisibleQuestion": False, "manualInputOnly": False, "preparing": False, "reconnect": False,
                 "latestSettledId": TURN + ":settled", "latestSettledOutcome": "cancelled"}
        terminal_frame = {"state": state, "mutationCount": 0, "effectUnknown": False}
        REPAIR.verify_inspection(H1, SESSION, TARGET, result, terminal_frame)
        for change in ({"latestSettledId": "other:settled"}, {"latestSettledOutcome": "completed"}, {"queuedCount": 1},
                       {"pendingQuestionCount": 1}, {"reconnect": True}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                REPAIR.verify_inspection(H1, SESSION, TARGET, result, {**terminal_frame, "state": {**state, **change}})
        for change in ({"mutationCount": 1}, {"effectUnknown": True}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                REPAIR.verify_inspection(H1, SESSION, TARGET, result, {**terminal_frame, **change})


if __name__ == "__main__":
    unittest.main()
