"""Offline proof, admission and continuation tests for the exact pending interview."""
from __future__ import annotations

import copy
import io
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from stock_omx_test_support import load_script


PENDING = load_script("pending_interview_test", "verify-stock-omx-product-pending-interview.py")
WORKFLOW = load_script("pending_interview_workflow_test", "verify-stock-omx-product-workflow.py")
SESSION = load_script("pending_interview_session_test", "verify-stock-omx-product-session.py")
QUALIFIER = load_script("pending_interview_qualifier_test", "verify-stock-omx-product-runtime-requalification.py")


def require(condition, gate):
    """Expose only the expected content-free refusal in offline tests."""
    if not condition:
        raise ValueError(gate)


H1 = SimpleNamespace(require=require)
TARGET = {"agentId": PENDING.AGENT, "conversationId": PENDING.THREAD}
OWNER = {"threadId": PENDING.THREAD, "turnId": "prior-bootstrap", "wrapper": {"pid": 22, "startTime": "42"}}
PROOF = {"processLaunchGeneration": "generation", "processProofId": "proof"}
WORKSPACE = Path("/private/work")
SKILL = Path("/private/codex/skills/deep-interview/SKILL.md")
PROMPT = "the exact test placeholder"


def field(index=0):
    """Build one bounded synthetic native question with the ordinary stock defaults."""
    name, header, choices = WORKFLOW.CHOICES[index]
    return {"id": name, "header": header, "question": f"Question {index}", "isOther": False, "isSecret": False,
            "options": [{"label": label, "description": label + " description"} for label in sorted(choices)]}


def model_call(index):
    """Represent the native function call, which is not an RPC request identity."""
    question = {key: value for key, value in field(index).items() if key not in {"isOther", "isSecret"}}
    return {"type": "response_item", "payload": {"type": "function_call", "name": "request_user_input",
            "id": f"fc_{index}", "call_id": f"call_{index}", "arguments": json.dumps({"questions": [question]})}}


def native_rows(index=0):
    """Simulate only the selected native rollout boundaries and typed input."""
    result = [{"type": "session_meta", "payload": {"id": PENDING.THREAD, "cwd": str(WORKSPACE)}},
              {"type": "event_msg", "payload": {"type": "task_started", "turn_id": PENDING.TURN}},
              {"type": "event_msg", "payload": {"type": "item_completed", "turn_id": PENDING.TURN, "item": {
                  "type": "UserMessage", "content": [{"type": "skill", "name": "oh-my-codex:deep-interview", "path": str(SKILL)},
                                                       {"type": "text", "text": PROMPT}]}}}, model_call(0)]
    if index:
        result += [{"type": "response_item", "payload": {"type": "function_call_output", "call_id": "call_0", "output": "answer"}}, model_call(1)]
    return result


def line(value):
    """Encode a complete content-free lifecycle row."""
    return json.dumps(value, separators=(",", ":")).encode() + b"\n"


def hook(event, phase):
    """Make actual hook-shaped bytes for synthetic frontier regression tests."""
    return {"kind": "hook", "event": event, "threadId": PENDING.THREAD, "turnId": PENDING.TURN, "phase": phase,
            "status": "running" if phase == "started" else "completed", "runId": event + "-run", "displayOrder": 6,
            "sourcePathDigest": WORKFLOW.digest(b"/private/hook")}


class NativePendingTests(unittest.TestCase):
    def verify(self, rows, current=None, index=0):
        """Run the native proof with a synthetic prompt hash, never a live rollout."""
        with mock.patch.object(WORKFLOW, "PROMPT_SHA256", WORKFLOW.digest(PROMPT.encode())):
            return PENDING.verify_native_rollout(rows, H1, WORKFLOW, OWNER, WORKSPACE, SKILL,
                         {"field": field(index) if current is None else current}, index)

    def test_actual_typed_prompt_and_unanswered_function_call(self):
        """Both rounds preserve the same native invocation and latest open call."""
        self.assertEqual(self.verify(native_rows()), WORKFLOW.digest(b"call_0"))
        self.assertEqual(self.verify(native_rows(1), index=1), WORKFLOW.digest(b"call_1"))

    def test_refuses_replayed_or_foreign_native_prompts(self):
        """Another typed prompt, text-only path or foreign skill cannot inherit admission."""
        rows = native_rows()
        for content in ([{"type": "text", "text": PROMPT}],
                        [{"type": "skill", "name": "other:deep-interview", "path": str(SKILL)}, {"type": "text", "text": PROMPT}],
                        [{"type": "skill", "name": "oh-my-codex:deep-interview", "path": "/foreign/SKILL.md"}, {"type": "text", "text": PROMPT}],
                        [{"type": "skill", "name": "oh-my-codex:deep-interview", "path": str(SKILL)}, {"type": "text", "text": "altered"}]):
            changed = copy.deepcopy(rows)
            changed[2]["payload"]["item"]["content"] = content
            with self.assertRaisesRegex(ValueError, "typed-input"):
                self.verify(changed)
        with self.assertRaisesRegex(ValueError, "active-turn"):
            self.verify(rows + [rows[2]])

    def test_open_callback_must_match_actual_field_and_not_have_output(self):
        """No stale question or guessed native request id can authorize a UI answer."""
        with self.assertRaisesRegex(ValueError, "native-field"):
            self.verify(native_rows(), current={**field(), "question": "Different"})
        answered = {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "call_0"}}
        with self.assertRaisesRegex(ValueError, "native-unanswered"):
            self.verify(native_rows() + [answered])
        with self.assertRaisesRegex(ValueError, "native-unanswered"):
            self.verify(native_rows(1)[:-2] + [model_call(1)], index=1)
        with self.assertRaisesRegex(ValueError, "native-unanswered"):
            self.verify(native_rows() + [model_call(0)])

    def test_model_omission_does_not_guess_native_rpc_flags(self):
        """Stock can materialize isOther=true when the model omitted it; explicit arguments still bind exactly."""
        self.assertEqual(self.verify(native_rows(), current={**field(), "isOther": True}), WORKFLOW.digest(b"call_0"))
        # an omitted flag cannot allow a secret callback or malformed native field
        with self.assertRaisesRegex(ValueError, "workflow-field"):
            self.verify(native_rows(), current={**field(), "isSecret": True})
        supplied = native_rows()
        question = json.loads(supplied[-1]["payload"]["arguments"])["questions"][0]
        supplied[-1]["payload"]["arguments"] = json.dumps({"questions": [{**question, "isOther": False}]})
        with self.assertRaisesRegex(ValueError, "native-field"):
            self.verify(supplied, current={**field(), "isOther": True})
        self.assertEqual(self.verify(supplied), WORKFLOW.digest(b"call_0"))
        # a missing required model argument cannot be supplied by the later rendered field
        del question["header"]
        supplied[-1]["payload"]["arguments"] = json.dumps({"questions": [question]})
        with self.assertRaisesRegex(ValueError, "native-call"):
            self.verify(supplied)

    def test_terminal_or_new_turn_cannot_resume(self):
        """A stopped old interview is not a waiting question."""
        for kind in ("task_complete", "turn_aborted", "turn_completed", "task_started"):
            row = {"type": "event_msg", "payload": {"type": kind, "turn_id": PENDING.TURN}}
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                self.verify(native_rows() + [row])

    def test_pressure_recovery_proves_first_actual_model_call_and_result(self):
        """The old actual native output binds Alpha; Q2 remains unanswered and no Q1 renderer result is made up."""
        rows = native_rows(1)
        output = '{"answers":{"marker":{"answers":["Alpha"]}}}'
        rows[-2]["payload"].update({"internal_chat_message_metadata_passthrough": {"turn_id": PENDING.TURN}, "output": output})
        prior = {"modelCallSha256": WORKFLOW.digest(b"call_0"), "captured": {"field": field()}, "answer": "Alpha",
                 "nativeToolOutputSha256": WORKFLOW.digest(output.encode())}

        def verify(candidate, earlier=prior):
            """Check the prior native result and actual pending second field using synthetic records only."""
            with mock.patch.object(WORKFLOW, "PROMPT_SHA256", WORKFLOW.digest(PROMPT.encode())):
                return PENDING.verify_native_rollout(candidate, H1, WORKFLOW, OWNER, WORKSPACE, SKILL, {"field": field(1)}, 1, earlier)

        self.assertEqual(verify(rows), WORKFLOW.digest(b"call_1"))
        for patch in ({"output": '{"answers":{"marker":{"answers":["Beta"]}}}'}, {"output": output + " "},
                      {"internal_chat_message_metadata_passthrough": {"turn_id": "foreign"}}):
            changed = copy.deepcopy(rows)
            changed[-2]["payload"].update(patch)
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                verify(changed)
        for patch in ({"modelCallSha256": "other"}, {"captured": {"field": {**field(), "question": "different"}}}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                verify(rows, {**prior, **patch})

    def test_completed_recovery_requires_two_actual_outputs_and_original_terminal(self):
        """A settled readback does not prove native completion if either answer or selected lifecycle is absent."""
        rows = native_rows(1)
        first_output = '{"answers":{"marker":{"answers":["Alpha"]}}}'
        second_output = '{"answers":{"validation":{"answers":["Exact"]}}}'
        metadata = {"turn_id": PENDING.TURN}
        rows[-2]["payload"].update({"internal_chat_message_metadata_passthrough": metadata, "output": first_output})
        rows += [{"type": "response_item", "payload": {"type": "function_call_output", "call_id": "call_1", "output": second_output,
                                                       "internal_chat_message_metadata_passthrough": metadata}},
                 {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": PENDING.TURN, "root_turn_id": PENDING.TURN}}]
        first = {"captured": {"field": field()}, "answer": "Alpha", "modelCallSha256": WORKFLOW.digest(b"call_0"),
                 "nativeToolOutputSha256": WORKFLOW.digest(first_output.encode())}
        second = {"answer": "Exact", "modelCallSha256": WORKFLOW.digest(b"call_1"), "nativeToolOutputSha256": WORKFLOW.digest(second_output.encode())}

        def verify(candidate):
            """Verifies the actual selected native turn with inert synthetic records only."""
            with mock.patch.object(WORKFLOW, "PROMPT_SHA256", WORKFLOW.digest(PROMPT.encode())):
                return PENDING.verify_native_rollout(candidate, H1, WORKFLOW, OWNER, WORKSPACE, SKILL, {"field": field(1)}, 1, first, second)

        verify(rows)
        for changed in (rows[:-1], rows[:-2] + rows[-1:], rows + rows[-1:], rows + [{"type": "event_msg", "payload": {"type": "task_started", "turn_id": "new"}}]):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                verify(changed)
        for patch in ({"type": "turn_aborted"}, {"root_turn_id": "other"}, {"turn_id": "other"}):
            bad = copy.deepcopy(rows)
            bad[-1]["payload"].update(patch)
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                verify(bad)
        bad = copy.deepcopy(rows)
        bad[-2]["payload"]["output"] = '{"answers":{"validation":{"answers":["Ignore case"]}}}'
        with self.assertRaises(ValueError):
            verify(bad)


class FrontierTests(unittest.TestCase):
    def test_completion_retains_exact_physical_prefix_and_no_foreign_rows(self):
        """Only original submit plus real Stop and one completed native terminal qualify."""
        prefix = line(hook("userPromptSubmit", "started")) + line(hook("userPromptSubmit", "completed"))
        stop = line(hook("stop", "started")) + line(hook("stop", "completed"))
        terminal = line({"kind": "turn", "threadId": PENDING.THREAD, "turnId": PENDING.TURN, "status": "completed", "errorAbsent": True})
        hooks = [{"eventName": event, "source": "plugin", "sourcePath": "/private/hook", "displayOrder": 6} for event in ("userPromptSubmit", "stop")]
        with mock.patch.multiple(PENDING, TRACE_BYTES=len(prefix), TRACE_SHA=WORKFLOW.digest(prefix)):
            scope = SimpleNamespace(root=Path("/private"))
            verify = lambda value: PENDING.verify_completed_trace(value, scope, H1, WORKFLOW, QUALIFIER, hooks)
            verify(prefix + stop + terminal)
            for changed in (prefix.replace(b"Submit", b"Altered") + stop + terminal, prefix + stop, prefix + stop + terminal + terminal,
                            prefix + line({"kind": "turn", "threadId": "other"}) + stop + terminal,
                            prefix + terminal + stop):
                with self.subTest(changed=changed), self.assertRaises(ValueError):
                    verify(changed)

    def test_inspection_is_same_original_unanswered_zero_write_question(self):
        """A different holder, question identity or replayed submission fails before a claim."""
        report = {"schema": PENDING.INSPECT_SCHEMA, **TARGET, "questionId": "codex-question-" + "a" * 32, "field": field(),
                  "priorSettledId": OWNER["turnId"] + ":settled", "renderedQuestion": True,
                  "promptWrites": 0, "slashWrites": 0, "questionWrites": 0}
        self.assertEqual(PENDING.inspect_report(report, H1, WORKFLOW, TARGET, OWNER)["field"], field())
        for patch in ({"conversationId": "other"}, {"questionWrites": 1}, {"promptWrites": 1}, {"slashWrites": 1},
                      {"renderedQuestion": False}, {"priorSettledId": "wrong"}, {"field": field(1)}, {"questionId": "guessed"}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                PENDING.inspect_report({**report, **patch}, H1, WORKFLOW, TARGET, OWNER)

    def test_first_resolved_native_journal_is_verified_before_second(self):
        """The actual first RPC identity, exact visible question and operator digest must all agree."""
        question = field()
        identity = {"kind": "omx", "requestKind": "question", "processLaunchGeneration": PROOF["processLaunchGeneration"],
                    "processProof": PROOF["processProofId"], "holderChildIdentity": OWNER["wrapper"], "threadId": PENDING.THREAD,
                    "turnId": PENDING.TURN, "method": "item/tool/requestUserInput", "requestId": 123, "itemId": "real-native-item", "questionIds": [question["id"]]}
        callback = {"threadId": PENDING.THREAD, "turnId": PENDING.TURN, "itemId": identity["itemId"], "isBlocking": True, "questions": [question]}
        visible = "codex-question-" + WORKFLOW.digest(WORKFLOW.exact_json([PENDING.THREAD, PENDING.TURN, identity["itemId"], "number", 123, callback]))[:32]
        key = WORKFLOW.digest(WORKFLOW.exact_json(identity))
        answer = "Alpha"
        answer_hash = WORKFLOW.digest(WORKFLOW.exact_json({"answer": {"marker": {"answers": [answer]}}}))
        operation = {"identity": identity, "state": "resolved", "requestKey": key, "answerDigest": answer_hash,
                     "id": WORKFLOW.digest(WORKFLOW.exact_json([key, answer_hash]))}
        captured = {"questionId": visible, "field": question}
        PENDING.verify_prior_answer([operation], H1, WORKFLOW, OWNER, PROOF, captured, answer)
        # the source-owned repair must not invent blocking=true for the actual nonblocking callback
        callback["isBlocking"] = False
        nonblocking = "codex-question-" + WORKFLOW.digest(WORKFLOW.exact_json([PENDING.THREAD, PENDING.TURN, identity["itemId"], "number", 123, callback]))[:32]
        PENDING.verify_prior_answer([operation], H1, WORKFLOW, OWNER, PROOF, {**captured, "questionId": nonblocking}, answer)
        for patch in ({"state": "pending"}, {"answer": "Alpha"}, {"answerDigest": "incorrect"}, {"identity": {**identity, "turnId": "other"}},
                      {"identity": {**identity, "requestId": 124}}, {"identity": {**identity, "processProof": "foreign"}}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                PENDING.verify_prior_answer([{**operation, **patch}], H1, WORKFLOW, OWNER, PROOF, captured, answer)
        with self.assertRaises(ValueError):
            PENDING.verify_prior_answer([operation], H1, WORKFLOW, OWNER, PROOF, captured, "Beta")

    def test_actual_terminal_counts_cannot_reclassify_replay_or_unknown_effect(self):
        """Both UI answers settle the same original native turn without a prompt write."""
        report = {"retainedPending": True, "originalTurnId": PENDING.TURN, "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 2}
        state = {**TARGET, "attention": "finished", "settled": True, "pendingQuestionCount": 0, "queuedCount": 0,
                 "hasVisibleQuestion": False, "manualInputOnly": False, "preparing": False, "reconnect": False,
                 "latestSettledId": PENDING.TURN + ":settled", "latestSettledOutcome": "done"}
        terminal = {"type": "pending-interview-finished", **TARGET, "originalTurnId": PENDING.TURN, "status": "complete", "state": state,
                    "mutationCount": 2, "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 2, "closeWrites": 0, "effectUnknown": False}
        PENDING.verify_retained_completion(report, terminal, H1, SESSION, TARGET)
        for patch in ({"ordinaryPromptWrites": 1}, {"questionWrites": 1}, {"mutationCount": 3}, {"effectUnknown": True}, {"closeWrites": 1},
                      {"state": {**state, "latestSettledId": "another:settled"}}, {"state": {**state, "pendingQuestionCount": 1}}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                PENDING.verify_retained_completion(report, {**terminal, **patch}, H1, SESSION, TARGET)
        with self.assertRaises(ValueError):
            PENDING.verify_retained_completion({**report, "ordinaryPromptWrites": 1}, terminal, H1, SESSION, TARGET)

    def test_pressure_completion_only_counts_current_second_browser_write(self):
        """Prior recovered Q1 remains separate from actual current Q2 UI evidence."""
        report = {"retainedPending": True, "originalTurnId": PENDING.TURN, "ordinaryPromptWrites": 0, "slashPromptWrites": 0,
                  "questionWrites": 1, "retainedStartRound": 2, "priorRecoveredRounds": 1, "rounds": [{"field": field(1)}]}
        state = {**TARGET, "attention": "finished", "settled": True, "pendingQuestionCount": 0, "queuedCount": 0,
                 "hasVisibleQuestion": False, "manualInputOnly": False, "preparing": False, "reconnect": False,
                 "latestSettledId": PENDING.TURN + ":settled", "latestSettledOutcome": "done"}
        terminal = {"type": "pending-interview-finished", **TARGET, "originalTurnId": PENDING.TURN, "status": "complete", "state": state,
                    "mutationCount": 1, "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 1, "closeWrites": 0, "effectUnknown": False}
        PENDING.verify_retained_completion(report, terminal, H1, SESSION, TARGET, pressure=True)
        for patch in ({"retainedStartRound": 1}, {"priorRecoveredRounds": 0}, {"rounds": [{"field": field()}, {"field": field(1)}]}, {"questionWrites": 2}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                PENDING.verify_retained_completion({**report, **patch}, terminal, H1, SESSION, TARGET, pressure=True)
        with self.assertRaises(ValueError):
            PENDING.verify_retained_completion(report, {**terminal, "questionWrites": 2}, H1, SESSION, TARGET, pressure=True)

    def test_pressure_first_round_uses_same_strict_stock_summary_contract(self):
        """The actual stock round stores a semantic summary rather than its verbatim RPC header."""
        captured = {"field": {**field(), "question": "Round 1 | Outcome | 100% ambiguity: Which label should the future qualification.txt contain?"}}
        row = {"round": 1, "id": "marker", "question": "Which label should qualification.txt contain?", "answer": "Alpha", "source": "from-user", "ambiguity": .05}
        PENDING.verify_pressure_round_state({"rounds": [row]}, captured, WORKFLOW, H1)
        PENDING.verify_pressure_round_state({"rounds": [{**row, "question": captured["field"]["question"]}]}, captured, WORKFLOW, H1)
        for patch in ({"id": "validation"}, {"round": 2}, {"source": "inferred"}, {"answer": "Beta"}, {"question": "Which repository should we modify?"}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                PENDING.verify_pressure_round_state({"rounds": [{**row, **patch}]}, captured, WORKFLOW, H1)
        for rounds in ([], [row, row], None):
            with self.subTest(rounds=rounds), self.assertRaises(ValueError):
                PENDING.verify_pressure_round_state({"rounds": rounds}, captured, WORKFLOW, H1)


class OwnershipTests(unittest.TestCase):
    def test_completed_readmission_preserves_both_old_claims_and_historical_failed_inspection(self):
        """A settled new route cannot relabel old failure evidence, overlap the former reader or consume an old claim."""
        target = {**TARGET, "baseUrl": "http://127.0.0.1:40000"}
        captured = {"turnId": PENDING.TURN, "questionId": "codex-question-" + "b" * 32, "field": field(1),
                    "contextSha256": PENDING.CONTEXT_SHA, "nativeActivationSha256": "d" * 64, "hookSeedStateSha256": "e" * 64}
        original = {"schema": PENDING.SCHEMA, "originalQuestionId": "codex-question-" + "a" * 32, "originalField": field(),
                    "nativeActivationSha256": captured["nativeActivationSha256"]}
        first_journal = b'{"version":2,"operations":[{"state":"resolved"}]}\n'
        first = {"answer": "Alpha", "firstAnswerJournalSha256": WORKFLOW.digest(first_journal),
                 "priorAdmissionSha256": "a" * 64, "priorClaimSha256": "b" * 64, "priorEventsSha256": "c" * 64}
        second_admission = {**original, "schema": PENDING.PRESSURE_SCHEMA, "pendingQuestionId": captured["questionId"], "pendingField": captured["field"],
                            **{key: first[key] for key in ("firstAnswerJournalSha256", "priorAdmissionSha256", "priorClaimSha256", "priorEventsSha256")}}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scope = SimpleNamespace(nonce="a" * 32, subpaths={"evidence": root})
            claim = {"schema": "rac-stock-omx-product-pending-interview-pressure-claim/v1", "nonce": scope.nonce, **TARGET,
                     "frontier": {"verified": captured, "traceSha256": PENDING.TRACE_SHA, "traceBytes": PENDING.TRACE_BYTES,
                                  "modelCallSha256": PENDING.SECOND_CALL_SHA, "modeSha256": "f" * 64},
                     "originalFailurePreserved": True, "recoveredFirstRound": first}
            events = line({"type": "pending-interview-readmitted", "sameNativeOwner": True, "sameLoginInPlace": True,
                           "originalFailurePreserved": True, "nativeTypedSkill": True, "promptWrites": 0, "questionWrites": 0}) + line({
                "schema": "rac-stock-omx-product-extended/v1", "type": "operator-input-required", "round": 2,
                "questionId": captured["questionId"], "fieldId": captured["field"]["id"], "header": captured["field"]["header"],
                "question": captured["field"]["question"], "choices": [option["label"] for option in captured["field"]["options"]]}) + line({
                "type": "pending-interview-refused", "gate": "session-phase-frame", "automaticCleanup": False})
            state = {**TARGET, "attention": "finished", "settled": True, "queuedCount": 0, "pendingQuestionCount": 0,
                     "hasVisibleQuestion": False, "manualInputOnly": False, "preparing": False, "reconnect": False,
                     "latestSettledId": PENDING.TURN + ":settled", "latestSettledOutcome": "done"}
            historical = {"phase": "inspect", **TARGET, "state": state}
            old_inspect = line({"type": "session-phase-ready", **historical}) + line({"type": "session-phase-finished", **historical,
                    "status": "failed", "gate": "phase-supervisor-gate", "mutationCount": 0, "ordinaryPromptWrites": 0,
                    "slashPromptWrites": 0, "questionWrites": 0, "closeWrites": 0, "effectUnknown": False})
            raws = {PENDING.PRESSURE_ADMISSION: line(second_admission), PENDING.PRESSURE_CLAIM: line(claim),
                    PENDING.PRESSURE_EVENTS: events, PENDING.PRESSURE_JOURNAL: first_journal, PENDING.HISTORICAL_SETTLED_INSPECT: old_inspect}
            for name, raw in raws.items():
                PENDING.publish_bytes(root / name, raw, H1)
            expected = {name: (len(raw), WORKFLOW.digest(raw)) for name, raw in raws.items()}
            with mock.patch.object(PENDING, "PRESSURE_ARTIFACTS", expected), mock.patch.object(QUALIFIER, "process_observation", return_value=None) as process:
                receipt, second, frozen = PENDING.read_pressure_artifacts(scope, H1, WORKFLOW, QUALIFIER, target, original, first)
                self.assertEqual(receipt, captured)
                self.assertEqual(second["answer"], "Exact")
                self.assertEqual(frozen, raws)
                PENDING.unused_evidence(scope, H1, pressure=True, completed_turn=True)
                with self.assertRaisesRegex(ValueError, "already-claimed"):
                    PENDING.unused_evidence(scope, H1, pressure=True)
                process.return_value = {"birth": PENDING.PRESSURE_COORDINATOR_BIRTH, "state": "S"}
                with self.assertRaisesRegex(ValueError, "pressure-reader-live"):
                    PENDING.read_pressure_artifacts(scope, H1, WORKFLOW, QUALIFIER, target, original, first)
                process.return_value = None
                (root / PENDING.HISTORICAL_SETTLED_INSPECT).write_bytes(old_inspect.replace(b"failed", b"passed"))
                with self.assertRaisesRegex(ValueError, "pressure-evidence-drift"):
                    PENDING.read_pressure_artifacts(scope, H1, WORKFLOW, QUALIFIER, target, original, first)
                PENDING.publish(root / PENDING.FINAL_CLAIM, {"thirdClaim": True}, H1)
                with self.assertRaisesRegex(ValueError, "already-claimed"):
                    PENDING.unused_evidence(scope, H1, pressure=True, completed_turn=True)

    def test_completed_new_browser_readback_is_zero_write_and_actual_original_settlement(self):
        """No retrospective round flags or later/foreign terminal can replace actual current settled projection."""
        state = {**TARGET, "attention": "finished", "settled": True, "queuedCount": 0, "pendingQuestionCount": 0,
                 "hasVisibleQuestion": False, "manualInputOnly": False, "preparing": False, "reconnect": False,
                 "latestSettledId": PENDING.TURN + ":settled", "latestSettledOutcome": "done"}
        report = {"schema": "rac-stock-omx-product-completed-interview-inspect/v1", **TARGET, "originalTurnId": PENDING.TURN,
                  "state": state, "renderedAgentPanel": True, "promptWrites": 0, "slashWrites": 0, "questionWrites": 0, "closeWrites": 0}
        PENDING.validate_settled_inspection(report, H1, SESSION, TARGET)
        for patch in ({"questionWrites": 1}, {"closeWrites": 1}, {"renderedAgentPanel": False}, {"originalTurnId": "other"},
                      {"state": {**state, "latestSettledOutcome": "cancelled"}}, {"state": {**state, "latestSettledId": "new:settled"}},
                      {"state": {**state, "pendingQuestionCount": 1}}, {"browserRoundReceiptsRecovered": True}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                PENDING.validate_settled_inspection({**report, **patch}, H1, SESSION, TARGET)

    def test_future_browser_failure_keeps_actual_bounded_diagnostic_without_qualifying(self):
        """A refused final renderer frame is not a completion and its exact stage remains inspectable."""
        row = {"type": "pending-interview-finished", **TARGET, "originalTurnId": PENDING.TURN, "status": "unsafe", "state": None,
               "gate": "workflow-turn-settle", "effectUnknown": True, "mutationCount": 1, "ordinaryPromptWrites": 0,
               "slashPromptWrites": 0, "questionWrites": 1, "closeWrites": 0}
        projected = PENDING.browser_failure_projection(row, H1, TARGET)
        self.assertEqual(projected["gate"], "workflow-turn-settle")
        self.assertEqual(projected["questionWrites"], 1)
        self.assertNotIn("state", projected)
        self.assertIsNone(PENDING.browser_failure_projection({**row, "status": "complete"}, H1, TARGET))
        for patch in ({"gate": ""}, {"gate": "a" * 101}, {"agentId": "other"}, {"questionWrites": 3}, {"effectUnknown": None}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                PENDING.browser_failure_projection({**row, **patch}, H1, TARGET)

    def test_pressure_readmission_pins_exact_prior_admission_and_event_history(self):
        """The second claim cannot alter earlier artifacts, replay Q1, or overlap a prior reader."""
        target = {**TARGET, "baseUrl": "http://127.0.0.1:40000"}
        field_value = field()
        captured = {"turnId": PENDING.TURN, "questionId": "codex-question-" + "a" * 32, "field": field_value,
                    "contextSha256": PENDING.CONTEXT_SHA, "nativeActivationSha256": "b" * 64, "hookSeedStateSha256": "c" * 64}
        baseline = {"ownerDigest": "sha256:" + "d" * 64}
        args = SimpleNamespace(supervisor_pid=42, supervisor_birth=4242, controller_pid=43, controller_birth="4343")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scope = SimpleNamespace(nonce="a" * 32, subpaths={"evidence": root})
            admission = {"schema": PENDING.SCHEMA, "nonce": scope.nonce, **target, "originalTurnId": PENDING.TURN,
                        "originalQuestionId": captured["questionId"], "originalField": field_value, "priorSettledId": OWNER["turnId"] + ":settled",
                        "promptSha256": WORKFLOW.PROMPT_SHA256, "contextSha256": PENDING.CONTEXT_SHA, "traceSha256": PENDING.TRACE_SHA,
                        "traceBytes": PENDING.TRACE_BYTES, "ownerDigest": baseline["ownerDigest"], "nativeActivationSha256": captured["nativeActivationSha256"],
                        "hookSeedStateSha256": captured["hookSeedStateSha256"], "supervisor": {"pid": 42, "birth": "4242", "state": "T"},
                        "controller": {"pid": 43, "birth": "4343"}}
            claim = {"schema": "rac-stock-omx-product-pending-interview-claim/v1", "nonce": scope.nonce, **TARGET,
                     "frontier": {"verified": captured, "traceSha256": PENDING.TRACE_SHA, "traceBytes": PENDING.TRACE_BYTES,
                                  "modelCallSha256": "e" * 64, "modeSha256": "f" * 64}, "originalFailurePreserved": True}
            events = line({"type": "pending-interview-readmitted", "sameNativeOwner": True, "sameLoginInPlace": True,
                           "originalFailurePreserved": True, "nativeTypedSkill": True, "promptWrites": 0, "questionWrites": 0}) + line({
                "schema": "rac-stock-omx-product-extended/v1", "type": "operator-input-required", "round": 1,
                "questionId": captured["questionId"], "fieldId": field_value["id"], "header": field_value["header"], "question": field_value["question"],
                "choices": [option["label"] for option in field_value["options"]]}) + line({
                "type": "pending-interview-refused", "gate": "pending-interview-prior-answer-digest", "automaticCleanup": False})
            raws = {PENDING.ADMISSION: line(admission), PENDING.CLAIM: line(claim), PENDING.PRIOR_EVENTS: events}
            for name, raw in raws.items():
                PENDING.publish_bytes(root / name, raw, H1)
            expected = {name: (len(raw), WORKFLOW.digest(raw)) for name, raw in raws.items()}
            with mock.patch.object(PENDING, "PRIOR_ARTIFACTS", expected), mock.patch.object(QUALIFIER, "process_observation", return_value=None) as process:
                first, original, frozen = PENDING.read_prior_artifacts(scope, H1, WORKFLOW, QUALIFIER, target, baseline, OWNER, args)
                self.assertEqual(first, {"captured": captured, "modelCallSha256": "e" * 64, "answer": "Alpha"})
                self.assertEqual(original, admission)
                self.assertEqual(frozen, raws)
                PENDING.unused_evidence(scope, H1, pressure=True)
                with self.assertRaisesRegex(ValueError, "already-claimed"):
                    PENDING.unused_evidence(scope, H1)
                process.return_value = {"birth": PENDING.PRIOR_COORDINATOR_BIRTH, "state": "S"}
                with self.assertRaisesRegex(ValueError, "prior-reader-live"):
                    PENDING.read_prior_artifacts(scope, H1, WORKFLOW, QUALIFIER, target, baseline, OWNER, args)
                process.return_value = None
                (root / PENDING.PRIOR_EVENTS).write_bytes(events + b"\n")
                with self.assertRaisesRegex(ValueError, "prior-evidence-drift"):
                    PENDING.read_prior_artifacts(scope, H1, WORKFLOW, QUALIFIER, target, baseline, OWNER, args)
                PENDING.publish(root / PENDING.PRESSURE_CLAIM, {"secondClaim": True}, H1)
                with self.assertRaisesRegex(ValueError, "already-claimed"):
                    PENDING.unused_evidence(scope, H1, pressure=True)

    def test_consumed_claim_is_exclusive_and_existing_evidence_preserved(self):
        """No failure or second coordinator can rewrite the admission evidence."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scope = SimpleNamespace(subpaths={"evidence": root})
            PENDING.unused_evidence(scope, H1)
            path = root / PENDING.CLAIM
            PENDING.publish(path, {"claim": True}, H1)
            before = path.read_bytes()
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            with self.assertRaises(FileExistsError):
                PENDING.publish(path, {"claim": False}, H1)
            self.assertEqual(path.read_bytes(), before)
            with self.assertRaisesRegex(ValueError, "already-claimed"):
                PENDING.unused_evidence(scope, H1)

    def test_fifo_is_exclusive_and_cannot_accept_symlink(self):
        """The owner-held descriptor survives writer EOF and rejects a second reader."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scope = SimpleNamespace(subpaths={"answers": root})
            path = root / PENDING.FIFO
            os.mkfifo(path, 0o600)
            stream = PENDING.open_input(scope, H1)
            try:
                with self.assertRaises(BlockingIOError):
                    PENDING.open_input(scope, H1)
            finally:
                stream.close()
            real_path = root / "different-fifo"
            path.rename(real_path)
            path.symlink_to(real_path)
            with self.assertRaises(ValueError):
                PENDING.open_input(scope, H1)

    def test_explicit_response_skips_stale_malformed_and_oversized_without_default(self):
        """Only the new exact selected native question's human choice crosses the input channel."""
        event = {"questionId": "current", "fieldId": "marker", "choices": ["Alpha", "Beta"]}
        good = {"questionId": "current", "fieldId": "marker", "answer": "Beta"}
        fake = io.BytesIO(b"\n" + line({**good, "questionId": "prior"}) + line({**good, "answer": "yes"}) + b"x" * 20000 + b"\n" + line(good))
        real = SimpleNamespace(emit_operator_event=mock.Mock())
        response = PENDING.explicit_answer(real, H1, SimpleNamespace(buffer=fake), event)
        self.assertEqual(response, {"type": "explicit-operator-answer", **good})
        with self.assertRaisesRegex(ValueError, "disconnected"):
            PENDING.explicit_answer(real, H1, SimpleNamespace(buffer=io.BytesIO(b"")), event)

    def test_freeze_revalidation_refuses_before_signal_on_drift(self):
        """Never stop a keeper that changed after process identity or frontier proof."""
        args = SimpleNamespace(supervisor_pid=123)
        with mock.patch.object(PENDING, "check_context") as context, mock.patch.object(PENDING.os, "pidfd_open", return_value=7), \
                mock.patch.object(PENDING.os, "close"), mock.patch.object(PENDING.signal, "pidfd_send_signal") as signal_call:
            context.side_effect = [None, None, ValueError("child appeared")]
            with self.assertRaises(ValueError):
                PENDING.freeze_keeper(None, H1, None, args, {}, lambda: {"same": True}, {"same": True})
            signal_call.assert_not_called()


class ContinuationHandoffTests(unittest.TestCase):
    """A readmitted completed interview may relinquish coordination but never close the holder itself."""

    def setUp(self):
        """Prepare only an inert retained owner and no actual controller or process."""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        evidence = root / "evidence"
        evidence.mkdir()
        owner_root = root / "rac/.data/structured/stock-omx-conversations/root"
        owner_root.mkdir(parents=True)
        self.scope = SimpleNamespace(root=root, subpaths={"evidence": evidence, "codexHome": root / "codex"})
        self.target = {"schema": "rac-stock-omx-product-session-target/v1", "baseUrl": "http://127.0.0.1:40000", **TARGET}
        (evidence / "product-session-target.json").write_text(json.dumps(self.target))
        self.owner_record = {"owner": OWNER, "rootPath": str(owner_root), "generation": 1}
        self.h1 = SimpleNamespace(require=require, private_file=mock.Mock(), sha256_file=lambda path: "config",
                                  fixture_bytes=mock.Mock(), ProductHarnessFailure=ValueError)
        self.wrapper = SimpleNamespace(read_limited_json=lambda path, *_: json.loads(path.read_text()))
        self.real = SimpleNamespace(emit_operator_event=mock.Mock())
        self.activation = SimpleNamespace(verify_contained_live_owner=mock.Mock(), verify_native_trust=lambda *_: "trust")
        self.assets = mock.Mock()
        self.proof = {"workflow": "deep-interview", "nativeTurnStatus": "completed", "operatorAnswers": 2,
                      **{key: True for key in ("genuineActivation", "genuineUserPromptSubmit", "genuineStop", "journalResolved", "pressurePass")}}
        self.options = {"allowed_phases": frozenset({"inspect", "ralplan-advisory", "close"}), "existing_target": True,
                        "verified_prior_interview": self.proof, "handoff_on_close": True}
        self.safe = {**TARGET, "attention": "finished", "settled": True, "pendingQuestionCount": 0, "queuedCount": 0,
                     "hasVisibleQuestion": False, "manualInputOnly": False, "preparing": False, "reconnect": False,
                     "latestSettledId": PENDING.TURN + ":settled", "latestSettledOutcome": "done"}

    def invoke(self, **changes):
        """Pass source-owned proof only through the explicit narrow handoff option."""
        return SESSION.run_retained_session(self.scope, SimpleNamespace(codex_home=self.scope.subpaths["codexHome"]), self.h1, self.wrapper, self.real, None, None, None, self.activation,
            lambda *_, **__: self.owner_record, lambda *_: PROOF, {"baseUrl": self.target["baseUrl"]}, self.target, self.owner_record,
            [], PROOF, "trust", "config", self.assets, **{**self.options, **changes})

    def test_close_handoff_is_zero_write_inspection_and_does_not_claim_closed(self):
        """Only original keeper may later perform actual product close."""
        result = {"phase": "inspect", "status": "complete", "safe": True, "effectGateOpened": False}
        terminal = {"state": self.safe, "mutationCount": 0, "effectUnknown": False}
        with mock.patch.object(SESSION, "journal_settled", return_value=True), mock.patch.object(SESSION, "source_modules", return_value=()), \
                mock.patch.object(SESSION, "read_command", return_value={"type": "session-phase", "phase": "close"}), \
                mock.patch.object(SESSION, "run_browser_phase", return_value=(result, terminal)) as browser:
            proof = self.invoke()
            self.assertTrue(proof["closeHandoff"])
            self.assertFalse(proof["closed"])
            self.assertEqual(browser.call_count, 1)
            self.assertIn("inspect", browser.call_args.args)
            self.assertNotIn("close", browser.call_args.args)
            self.assertTrue(proof["phaseResults"][0]["retainedPending"])
            self.assertEqual(proof["phaseResults"][0]["ordinaryPromptWrites"], 0)

    def test_foreign_or_incomplete_prior_proof_refused_before_any_effect(self):
        """The ordinary retained session cannot get a fresh budget or bypass workflow admission."""
        for change in ({"verified_prior_interview": {**self.proof, "journalResolved": False}}, {"existing_target": False},
                       {"handoff_on_close": False}, {"allowed_phases": SESSION.PHASES}, {"verified_prior_interview": None}):
            with self.subTest(change=change), mock.patch.object(SESSION, "run_browser_phase") as browser:
                with self.assertRaisesRegex(ValueError, "prior-interview-admission"):
                    self.invoke(**change)
                browser.assert_not_called()

    def test_unknown_admitted_planning_effect_prevents_relinquishing_keeper(self):
        """Readmission of the earlier healthy question does not clear any later unknown effect."""
        mock_ralplan = SimpleNamespace(capture_ralplan_baseline=lambda *_: {})
        modules = (None, None, None, None, mock_ralplan)
        failed = {"phase": "ralplan-advisory", "status": "unsafe", "safe": False, "effectGateOpened": True}
        with mock.patch.object(SESSION, "journal_settled", return_value=True), mock.patch.object(SESSION, "source_modules", return_value=modules), \
                mock.patch.object(SESSION, "read_command", side_effect=[{"type": "session-phase", "phase": "ralplan-advisory"},
                    {"type": "session-phase", "phase": "close"}, None]), \
                mock.patch.object(SESSION, "run_browser_phase", return_value=(failed, None)) as browser:
            with self.assertRaisesRegex(ValueError, "session-controller-eof"):
                self.invoke()
            self.assertEqual(browser.call_count, 1)
            self.assertTrue(any(call.args[0].get("gate") == "close-handoff-requires-settlement" for call in self.real.emit_operator_event.call_args_list))


if __name__ == "__main__":
    unittest.main()
