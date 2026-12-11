"""Offline refusal and binding tests; none of these fixture records qualifies a live workflow."""
import json
import re
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from stock_omx_test_support import load_script

WORKFLOW = load_script("product_workflow", "verify-stock-omx-product-workflow.py")


class ProofFailure(Exception):
    """Offline proof failure."""


def require(condition, gate):
    """Refuse an invalid test fixture with the exact proof stage."""
    if not condition:
        raise ProofFailure(gate)


H1 = SimpleNamespace(require=require)
THREAD = "12345678-1234-4234-8234-123456789abc"
TURN = "workflow-test-turn"
OWNER = {"threadId": THREAD, "wrapper": {"pid": 123, "startTime": "456"}}
PROOF = {"kind": "omx", "processLaunchGeneration": "generation", "processProofId": "proof"}


def journal_fixture(index=0):
    """Construct an offline exact projected native question and answer journal."""
    field_id, header, choices = WORKFLOW.CHOICES[index]
    answer = "Alpha" if index == 0 else "Exact"
    field = {"id": field_id, "header": header, "question": f"Which {field_id}?",
             "isOther": False, "isSecret": False,
             "options": [{"label": choice, "description": choice} for choice in sorted(choices)]}
    identity = {"kind": "omx", "requestKind": "question", "processLaunchGeneration": "generation",
                "processProof": "proof", "holderChildIdentity": OWNER["wrapper"], "threadId": THREAD,
                "turnId": TURN, "method": "item/tool/requestUserInput", "requestId": 7 + index,
                "itemId": f"item-{index}", "questionIds": [field_id]}
    native = {"threadId": THREAD, "turnId": TURN, "itemId": identity["itemId"], "isBlocking": True, "questions": [field]}
    visible = "codex-question-" + WORKFLOW.digest(WORKFLOW.exact_json([THREAD, TURN, identity["itemId"], "number", identity["requestId"], native]))[:32]
    answer_digest = WORKFLOW.digest(WORKFLOW.exact_json({"answer": {field_id: {"answers": [answer]}}}))
    key = WORKFLOW.digest(WORKFLOW.exact_json(identity))
    operation = {"state": "resolved", "identity": identity, "answerDigest": answer_digest, "requestKey": key,
                 "id": WORKFLOW.digest(WORKFLOW.exact_json([key, answer_digest]))}
    captured = {"questionId": visible, "field": field}
    submitted = {**captured, "answer": answer, "renderedQuestion": True, "noDefaultChoice": True,
                 "explicitUiAnswer": True, "answerSha256": WORKFLOW.digest(answer.encode())}
    return operation, captured, submitted


class WorkflowTests(unittest.TestCase):
    """Exercise refusal of scope, hook and journal mismatches."""

    def test_exact_native_answer_identity(self):
        """A resolved actual-shaped journal binds to the same native question."""
        operation, captured, submitted = journal_fixture()
        proof = WORKFLOW.verify_journal_round(operation, OWNER, PROOF, TURN, captured, submitted, 0, H1)
        self.assertEqual(proof["answerDigest"], operation["answerDigest"])

    def test_nonblocking_native_question_identity_is_not_replaced_with_true(self):
        """Actual stock RPC questions may be nonblocking while still requiring explicit answers."""
        operation, captured, submitted = journal_fixture()
        identity = operation["identity"]
        field = captured["field"]
        native = {"threadId": THREAD, "turnId": TURN, "itemId": identity["itemId"],
                  "isBlocking": False, "questions": [field]}
        visible = "codex-question-" + WORKFLOW.digest(WORKFLOW.exact_json(
            [THREAD, TURN, identity["itemId"], "number", identity["requestId"], native]))[:32]
        captured["questionId"] = submitted["questionId"] = visible
        self.assertIs(WORKFLOW.resolve_question_blocking(identity, field, visible, H1), False)
        proof = WORKFLOW.verify_journal_round(operation, OWNER, PROOF, TURN, captured, submitted, 0, H1)
        self.assertEqual(proof["answerDigest"], operation["answerDigest"])

    def test_native_proof_does_not_relax_current_renderer_validation(self):
        """A prior native proof cannot substitute for a current explicit UI answer."""
        operation, captured, submitted = journal_fixture()
        self.assertIs(WORKFLOW.resolve_question_blocking(operation["identity"], captured["field"], captured["questionId"], H1), True)
        proof = WORKFLOW.verify_native_journal_round(operation, OWNER, PROOF, TURN, captured, "Alpha", 0, H1)
        self.assertEqual(proof["answerDigest"], operation["answerDigest"])
        submitted.pop("explicitUiAnswer")
        with self.assertRaisesRegex(ProofFailure, "workflow-browser-answer"):
            WORKFLOW.verify_journal_round(operation, OWNER, PROOF, TURN, captured, submitted, 0, H1)

    def test_cross_request_and_operator_choice_refuse(self):
        """Unresolved, wrong-holder, swapped-choice and replaced request cannot qualify."""
        for field, value in (("state", "submitted"), ("answerDigest", "wrong"), ("requestKey", "wrong")):
            operation, captured, submitted = journal_fixture()
            operation[field] = value
            with self.assertRaises(ProofFailure):
                WORKFLOW.verify_journal_round(operation, OWNER, PROOF, TURN, captured, submitted, 0, H1)
        operation, captured, submitted = journal_fixture()
        operation["identity"]["processProof"] = "foreign"
        with self.assertRaisesRegex(ProofFailure, "workflow-journal-binding"):
            WORKFLOW.verify_journal_round(operation, OWNER, PROOF, TURN, captured, submitted, 0, H1)
        operation, captured, submitted = journal_fixture()
        submitted["answer"] = "Beta"
        with self.assertRaisesRegex(ProofFailure, "workflow-browser-answer"):
            WORKFLOW.verify_journal_round(operation, OWNER, PROOF, TURN, captured, submitted, 0, H1)

    def test_wrong_visible_request_is_refused(self):
        """A journal operation cannot satisfy a different visible request."""
        operation, captured, submitted = journal_fixture()
        captured["questionId"] = submitted["questionId"] = "foreign"
        with self.assertRaisesRegex(ProofFailure, "workflow-question-id"):
            WORKFLOW.verify_journal_round(operation, OWNER, PROOF, TURN, captured, submitted, 0, H1)

    def test_hook_trace_filters_other_turns_but_requires_exact_terminal(self):
        """Old turns neither supply nor invalidate the selected actual hook lifecycle."""
        scope = SimpleNamespace(root=Path("/private"))
        hooks = [{"eventName": event, "source": "plugin", "sourcePath": f"<private>/{event}",
                  "displayOrder": 1} for event in ("userPromptSubmit", "stop")]
        rows = [{"kind": "turn", "threadId": THREAD, "turnId": "old", "status": "completed"}]
        for hook in hooks:
            for phase, status in (("started", "running"), ("completed", "completed")):
                rows.append({"kind": "hook", "threadId": THREAD, "turnId": TURN, "event": hook["eventName"],
                             "phase": phase, "status": status, "runId": hook["eventName"],
                             "sourcePathDigest": WORKFLOW.digest(hook["sourcePath"].replace("<private>", "/private").encode()),
                             "displayOrder": 1})
        rows.append({"kind": "turn", "threadId": THREAD, "turnId": TURN, "status": "completed", "errorAbsent": True})
        WORKFLOW.phase_hooks(rows, scope, hooks, THREAD, TURN, H1, True)
        with self.assertRaisesRegex(ProofFailure, "workflow-terminal-turn"):
            WORKFLOW.phase_hooks(rows[:-1], scope, hooks, THREAD, TURN, H1, True)
        with self.assertRaisesRegex(ProofFailure, "workflow-hook-run"):
            WORKFLOW.phase_hooks(rows, scope, hooks, THREAD, "foreign", H1, True)


    def test_state_scope_binds_internal_owner_not_native_thread(self):
        """The selected native thread is an alias, not the session directory authority."""
        with TemporaryDirectory() as temp:
            root = Path(temp)
            root_id = "root-12345678-1234-4234-8234-123456789abc"
            base = root / "rac/.data/structured/stock-omx-conversations/stock-omx-roots" / root_id
            owner = {**OWNER, "ownerId": "omx-test-owner", "lineageToken": "test-token"}
            state = base / ".omx/state/sessions" / owner["ownerId"]
            state.mkdir(parents=True)
            pointer = base / ".omx/state/session.json"
            pointer.write_text(json.dumps({"session_id": owner["ownerId"], "native_session_id": THREAD,
                                           "launch_lineage_token": owner["lineageToken"]}))
            record = {"rootId": root_id, "rootPath": str(base), "owner": owner,
                      "threadId": THREAD, "phase": "committed"}
            self.assertEqual(WORKFLOW.state_scope(SimpleNamespace(root=root), record, H1), (base, state, owner))
            pointer.write_text(json.dumps({"session_id": THREAD, "native_session_id": THREAD,
                                           "launch_lineage_token": owner["lineageToken"]}))
            with self.assertRaisesRegex(ProofFailure, "workflow-session-pointer"):
                WORKFLOW.state_scope(SimpleNamespace(root=root), record, H1)

    def test_real_shaped_native_hook_context_not_model_prose(self):
        """Exact developer hook context follows the fixed invocation; a lookalike assistant message fails."""
        with TemporaryDirectory() as temp:
            root = Path(temp)
            codex = root / "codex"
            sessions = codex / "sessions"
            sessions.mkdir(parents=True)
            scope = SimpleNamespace(root=root, subpaths={"codexHome": codex})
            owner = {**OWNER, "ownerId": "omx-test-owner"}
            browser = Path(__file__).parent.parent / "apps/web/e2e/stock-omx-product-workflow-browser.mjs"
            text = json.loads(re.search(r"export const workflowPrompt = (.*);", browser.read_text()).group(1))
            context = ('OMX native UserPromptSubmit detected workflow keyword "$deep-interview" -> deep-interview. '
                       'skill: deep-interview activated and initial state initialized at '
                       '.omx/state/sessions/omx-test-owner/deep-interview-state.json')
            rollout = sessions / f"rollout-test-{THREAD}.jsonl"
            # synthesize only offline verifier records with exact protocol shape
            user = {"type": "response_item", "payload": {"type": "message", "role": "user",
                    "content": [{"type": "input_text", "text": text}]}}
            activation = {"type": "response_item", "payload": {"type": "message", "role": "developer",
                          "content": [{"type": "input_text", "text": context}]}}
            rollout.write_text(json.dumps(user) + "\n" + json.dumps(activation) + "\n")
            self.assertEqual(WORKFLOW.persisted_prompt(scope, owner, H1), WORKFLOW.digest(context.encode()))
            activation["payload"]["role"] = "assistant"
            rollout.write_text(json.dumps(user) + "\n" + json.dumps(activation) + "\n")
            with self.assertRaisesRegex(ProofFailure, "workflow-native-input"):
                WORKFLOW.persisted_prompt(scope, owner, H1)

    def test_artifact_scope_and_link_refusal(self):
        """Canonical private regular file only, never foreign, linked or writable-by-other."""
        with TemporaryDirectory() as temp:
            root = Path(temp)
            raw = root / "spec.md"
            raw.write_text("offline")
            self.assertEqual(WORKFLOW.artifact_bytes(raw, root, H1), b"offline")
            foreign = root / "alias.md"
            foreign.symlink_to(raw)
            with self.assertRaisesRegex(ProofFailure, "workflow-artifact-scope"):
                WORKFLOW.artifact_bytes(foreign, root, H1)
            raw.chmod(0o666)
            with self.assertRaisesRegex(ProofFailure, "workflow-artifact-file"):
                WORKFLOW.artifact_bytes(raw, root, H1)


class ContextSubjectTests(unittest.TestCase):
    """The context filename identifies its slug without prescribing body prose."""

    def test_actual_context_needs_no_redundant_slug_in_body(self):
        """The real stock skill generated relevant task context without repeating its filename."""
        body = ("# Qualification marker context\n"
                "Task/outcome: specify a future private qualification.txt containing the chosen label and a newline.\n"
                "Intent hypothesis: qualify native structured interviewing with a disposable marker.\n"
                "Constraints/non-goals: no implementation, network, public docs, external effects, or downstream planning.\n"
                "Operator decisions: Alpha/Beta and case sensitivity; no inference.\n"
                "Greenfield: no existing code target; workspace listing and supplied AGENTS.md inspected. "
                "Only future touchpoint: qualification.txt. No terminology conflict.\n"
                "Oversized context summary: not_needed.\n")
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            workspace = root / "work"
            base = root / "native-root"
            directory = workspace / ".omx/context"
            directory.mkdir(parents=True)
            base.mkdir()
            name = f"{WORKFLOW.SLUG}-20261211T060218Z.md"
            path = directory / name
            path.write_text(body)
            scope = SimpleNamespace(root=root, subpaths={"workspace": workspace})
            mode = {"context_snapshot_path": f".omx/context/{name}"}
            self.assertNotIn(WORKFLOW.SLUG, body)
            self.assertEqual(WORKFLOW.exact_context(scope, base, mode, H1), WORKFLOW.digest(body.encode()))
            # a matching filename still cannot qualify unrelated or incomplete task content
            for invalid in ("unrelated project context", WORKFLOW.SLUG, body.replace("qualification.txt", "other.txt"),
                            body.replace("Alpha/Beta", "Gamma/Delta"), body.replace("case sensitivity", "color selection"),
                            body.replace("a newline", "a space"), ""):
                path.write_text(invalid)
                with self.assertRaisesRegex(ProofFailure, "workflow-context-content"):
                    WORKFLOW.exact_context(scope, base, mode, H1)
            path.write_bytes(b"\xff")
            with self.assertRaisesRegex(ProofFailure, "workflow-context-content"):
                WORKFLOW.exact_context(scope, base, mode, H1)
            path.write_text(body)
            with self.assertRaisesRegex(ProofFailure, "workflow-context-reference"):
                WORKFLOW.exact_context(scope, base, {"context_snapshot_path": ".omx/context/foreign.md"}, H1)


if __name__ == "__main__":
    unittest.main()

class RecoveredTraceTests(unittest.TestCase):
    """Recovered hook evidence must come from its real distinct controller trace."""

    def test_recovered_trace_requires_matching_closed_controller(self):
        """Never qualify recovered events with only a filename or stale initial trace."""
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            scope = SimpleNamespace(root=root, nonce="nonce", subpaths={"evidence": root})
            initial = {"nonce": "nonce", "instanceId": "initial", "bootId": "initial-boot"}
            closed = {**initial, "closed": True, "remainingAgentRecords": 1, "qualificationCleanupComplete": False}
            recovered = {"nonce": "nonce", "instanceId": "recover", "bootId": "recover-boot",
                         "bootMode": "recover", "persistedAgentCount": 1}
            # only this synthetic fixture bypasses filesystem permission helpers
            h1 = SimpleNamespace(require=require, private_file=lambda path: None)
            for name, value in (("product-ready-initial.json", initial), ("product-closed-initial.json", closed),
                                ("product-ready-recover.json", recovered)):
                (root / name).write_text(json.dumps(value))
            (root / "product-lifecycle-initial.jsonl").write_text('{"kind":"old"}\n')
            (root / "product-lifecycle-recover.jsonl").write_text('{"kind":"new"}\n')
            self.assertEqual(WORKFLOW.trace_rows(scope, h1), [{"kind": "old"}, {"kind": "new"}])
            # changing either the retained identity or terminal state invalidates continuity
            for changed in ({"nonce": "foreign"}, {"bootId": "initial-boot"}, {"persistedAgentCount": 0}):
                (root / "product-ready-recover.json").write_text(json.dumps(recovered | changed))
                with self.assertRaisesRegex(ProofFailure, "workflow-recovered-controller"):
                    WORKFLOW.trace_rows(scope, h1)

class FreshRecoveredArtifactTests(unittest.TestCase):
    """An aborted test artifact is preserved, never adopted as a new workflow result."""

    def test_new_fixed_slug_preserves_old_context_but_refuses_reused_new_context(self):
        """Fresh artifact names do not weaken the existing mode or duplicate-artifact gates."""
        from unittest.mock import patch
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            work = root / 'work'
            base = root / 'owner'
            state = base / 'state'
            context = work / '.omx/context'
            context.mkdir(parents=True)
            state.mkdir(parents=True)
            old = context / 'qualification-marker-previous.md'
            old.write_bytes(b'aborted context remains unchanged\n')
            scope = SimpleNamespace(root=root, subpaths={'workspace': work, 'evidence': root})
            h1 = SimpleNamespace(require=require, digest_json=lambda value: 'owner-digest')
            with patch.object(WORKFLOW, 'state_scope', return_value=(base, state, OWNER)):
                self.assertEqual(WORKFLOW.capture_workflow_baseline(scope, {}, h1)['traceCount'], 0)
                self.assertEqual(old.read_bytes(), b'aborted context remains unchanged\n')
                (context / (WORKFLOW.SLUG + '-existing.md')).write_bytes(b'not fresh\n')
                with self.assertRaisesRegex(ProofFailure, 'workflow-preexisting-artifact'):
                    WORKFLOW.capture_workflow_baseline(scope, {}, h1)

class InterviewInitializationTests(unittest.TestCase):
    """Stock's valid configuration-free hook seed is not a complete skill initialization."""

    def test_hook_identity_and_model_initialization_have_distinct_gates(self):
        """Missing profile does not erase activation proof or authorize answering early."""
        mode = {'mode': 'deep-interview', 'active': True, 'session_id': 'owner', 'thread_id': THREAD,
                'owner_codex_session_id': THREAD, 'turn_id': TURN, 'current_phase': 'intent-first'}
        with self.assertRaisesRegex(ProofFailure, 'workflow-round-initialization'):
            WORKFLOW.verify_interview_mode(mode, OWNER, 'owner', TURN, H1)
        initialized = mode | {'profile': 'quick', 'threshold': 0.30, 'max_rounds': 5}
        WORKFLOW.verify_interview_mode(initialized, OWNER, 'owner', TURN, H1)
        with self.assertRaisesRegex(ProofFailure, 'workflow-mode-activation'):
            WORKFLOW.verify_interview_mode(initialized | {'session_id': 'foreign'}, OWNER, 'owner', TURN, H1)


class RoundStateTests(unittest.TestCase):
    """Stock may record a concise question while the journal binds the full callback."""

    def test_actual_first_round_summary(self):
        """Accept the observed native summary only with its exact round, field and user answer."""
        _, captured, _ = journal_fixture()
        captured["field"]["question"] = "Round 1 | Outcome | 100% ambiguity: Which label should the future qualification.txt contain?"
        row = {"round": 1, "id": "marker", "question": "Which label should qualification.txt contain?",
               "answer": "Alpha", "source": "from-user", "ambiguity": 0.05}
        WORKFLOW.verify_round_state(row, captured, "Alpha", 0, H1)
        # the old exact-question representation remains valid without an invented metadata requirement
        WORKFLOW.verify_round_state({"question": captured["field"]["question"], "answer": "Alpha"}, captured, "Alpha", 0, H1)
        for changed in ({"id": "foreign"}, {"round": 2}, {"round": True}, {"source": "inferred"}, {"answer": "Beta"},
                        {"question": "Which marker should other.txt contain?"}, {"question": "qualification.txt"}, {"question": " "},
                        {"question": "Which label should qualification.txt contain?\n"}):
            with self.subTest(changed=changed), self.assertRaisesRegex(ProofFailure, "workflow-round-state"):
                WORKFLOW.verify_round_state(row | changed, captured, "Alpha", 0, H1)

    def test_pressure_round_requires_relevant_validation_summary(self):
        """A correctly identified pressure round still cannot record unrelated question prose."""
        _, captured, _ = journal_fixture(1)
        row = {"round": 2, "id": "validation", "question": "Should marker validation be case-sensitive?",
               "answer": "Exact", "source": "from-user"}
        WORKFLOW.verify_round_state(row, captured, "Exact", 1, H1)
        # actual stock pressure summary uses a compound case spelling without the display prefix
        WORKFLOW.verify_round_state(row | {"question": "Should lowercase alpha plus newline fail or count as equivalent?"}, captured, "Exact", 1, H1)
        for changed in ({"id": "marker"}, {"round": 1}, {"source": "default"}, {"answer": "Ignore case"},
                        {"question": "What color should the icon use?"}, {"question": ""}):
            with self.subTest(changed=changed), self.assertRaisesRegex(ProofFailure, "workflow-round-state"):
                WORKFLOW.verify_round_state(row | changed, captured, "Exact", 1, H1)


class RecoveredRoundTests(unittest.TestCase):
    """Recover prior native evidence without synthesizing a second browser receipt."""

    def setUp(self):
        """Create isolated synthetic files in the actual verifier's expected layout."""
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        evidence, codex, workspace = (root / name for name in ("evidence", "codex", "workspace"))
        for path in (evidence, codex / "sessions", workspace):
            path.mkdir(parents=True)
        self.scope = SimpleNamespace(root=root, nonce="nonce", subpaths={"evidence": evidence, "codexHome": codex, "workspace": workspace})
        self.h1 = SimpleNamespace(require=require, private_file=lambda path: None, digest_json=lambda value: "owner-digest")
        self.first, captured, self.submitted0 = journal_fixture()
        self.second, captured1, self.submitted1 = journal_fixture(1)
        self.captured = {**captured, "turnId": TURN, "contextSha256": "context-sha", "nativeActivationSha256": "native-sha", "hookSeedStateSha256": "seed-sha"}
        self.captured1 = {**captured1, "turnId": TURN, "contextSha256": "context-sha", "nativeActivationSha256": "native-sha", "hookSeedStateSha256": "seed-sha"}
        self.recovered = {**captured, "answer": "Alpha", "provenance": "recovered-prior-native-ui-round"}
        call = "actual-model-call"
        output = '{"answers":{"marker":{"answers":["Alpha"]}}}'
        self.recovered.update(modelCallSha256=WORKFLOW.digest(call.encode()), nativeToolOutputSha256=WORKFLOW.digest(output.encode()))
        self.output_row = {"type": "response_item", "payload": {"type": "function_call_output", "call_id": call,
                           "output": output, "internal_chat_message_metadata_passthrough": {"turn_id": TURN}}}
        self.rollout = codex / "sessions" / f"rollout-test-{THREAD}.jsonl"
        self.rollout.write_bytes(WORKFLOW.exact_json(self.output_row) + b"\n")
        self.snapshots = {"priorAdmissionSha256": "product-pending-interview-admission.json",
                          "priorClaimSha256": "product-pending-interview-claimed.json",
                          "priorEventsSha256": "product-pending-interview-events.jsonl",
                          "firstAnswerJournalSha256": "product-pending-interview-pressure-first-journal.json"}
        admission = {"schema": "rac-stock-omx-product-pending-interview-admission/v1", "nonce": "nonce", "agentId": "agent",
                     "conversationId": THREAD, "originalTurnId": TURN, "originalQuestionId": captured["questionId"],
                     "originalField": captured["field"], "ownerDigest": "owner-digest", "promptSha256": WORKFLOW.PROMPT_SHA256}
        claim = {"schema": "rac-stock-omx-product-pending-interview-claim/v1", "nonce": "nonce", "agentId": "agent", "conversationId": THREAD,
                 "originalFailurePreserved": True, "frontier": {"verified": self.captured, "modelCallSha256": self.recovered["modelCallSha256"]}}
        field = captured["field"]
        events = [{"type": "pending-interview-readmitted", "sameNativeOwner": True, "sameLoginInPlace": True,
                   "originalFailurePreserved": True, "nativeTypedSkill": True, "promptWrites": 0, "questionWrites": 0},
                  {"schema": "rac-stock-omx-product-extended/v1", "type": "operator-input-required", "round": 1,
                   "questionId": captured["questionId"], "fieldId": field["id"], "header": field["header"],
                   "question": field["question"], "choices": [option["label"] for option in field["options"]]},
                  {"type": "pending-interview-refused", "gate": "pending-interview-prior-answer-digest", "automaticCleanup": False}]
        for key, data in (("priorAdmissionSha256", WORKFLOW.exact_json(admission)), ("priorClaimSha256", WORKFLOW.exact_json(claim)),
                          ("priorEventsSha256", b"\n".join(WORKFLOW.exact_json(row) for row in events) + b"\n"),
                          ("firstAnswerJournalSha256", WORKFLOW.exact_json({"version": 2, "operations": [self.first]}))):
            self.write_snapshot(key, data)

    def write_snapshot(self, key, data):
        """Update a synthetic snapshot and its independently supplied test digest."""
        (self.scope.subpaths["evidence"] / self.snapshots[key]).write_bytes(data)
        self.recovered[key] = WORKFLOW.digest(data)

    def verify_recovered(self):
        """Run the standalone prior evidence verifier on synthetic inputs only."""
        return WORKFLOW.verify_recovered_first_round(self.scope, OWNER, PROOF, TURN, self.captured, self.recovered,
                                                     self.first, "Alpha", self.h1)

    def completed_pressure_evidence(self, journal):
        """Create separate inert prior pressure files and actual-shaped second native output."""
        original = json.loads((self.scope.subpaths["evidence"] / self.snapshots["priorAdmissionSha256"]).read_bytes())
        call = "second-model-call"
        output = '{"answers":{"validation":{"answers":["Exact"]}}}'
        proof = {"questionId": self.captured1["questionId"], "field": self.captured1["field"], "answer": "Exact",
                 "provenance": "recovered-prior-native-ui-round", "modelCallSha256": WORKFLOW.digest(call.encode()),
                 "nativeToolOutputSha256": WORKFLOW.digest(output.encode()), "finalJournalSha256": WORKFLOW.digest(journal.read_bytes())}
        admission = {**original, "schema": "rac-stock-omx-product-pending-interview-pressure-admission/v1",
                     "pendingQuestionId": self.captured1["questionId"], "pendingField": self.captured1["field"],
                     **{key: self.recovered[key] for key in self.snapshots}}
        claim = {"schema": "rac-stock-omx-product-pending-interview-pressure-claim/v1", "nonce": "nonce", "agentId": "agent",
                 "conversationId": THREAD, "originalFailurePreserved": True, "recoveredFirstRound": self.recovered,
                 "frontier": {"verified": self.captured1, "modelCallSha256": proof["modelCallSha256"]}}
        field = self.captured1["field"]
        events = [{"type": "pending-interview-readmitted", "sameNativeOwner": True, "sameLoginInPlace": True,
                   "originalFailurePreserved": True, "nativeTypedSkill": True, "promptWrites": 0, "questionWrites": 0},
                  {"schema": "rac-stock-omx-product-extended/v1", "type": "operator-input-required", "round": 2,
                   "questionId": self.captured1["questionId"], "fieldId": field["id"], "header": field["header"],
                   "question": field["question"], "choices": [option["label"] for option in field["options"]]},
                  {"type": "pending-interview-refused", "gate": "session-phase-frame", "automaticCleanup": False}]
        with self.rollout.open("ab") as stream:
            stream.write(WORKFLOW.exact_json({"type": "response_item", "payload": {"type": "function_call_output", "call_id": call,
                         "output": output, "internal_chat_message_metadata_passthrough": {"turn_id": TURN}}}) + b"\n")
        for key, name, data in (("priorAdmissionSha256", "product-pending-interview-pressure-admission.json", WORKFLOW.exact_json(admission)),
                                ("priorClaimSha256", "product-pending-interview-pressure-claimed.json", WORKFLOW.exact_json(claim)),
                                ("priorEventsSha256", "product-pending-interview-pressure-events.jsonl", b"\n".join(WORKFLOW.exact_json(row) for row in events))):
            (self.scope.subpaths["evidence"] / name).write_bytes(data)
            proof[key] = WORKFLOW.digest(data)
        return proof

    def settled_browser(self):
        """Represent only current read-only rendered settlement, never prior answer observations."""
        state = {"agentId": "agent", "conversationId": THREAD, "settled": True, "attention": "finished",
                 "latestSettledId": TURN + ":settled", "latestSettledOutcome": "done", "queuedCount": 0,
                 "pendingQuestionCount": 0, "hasVisibleQuestion": False, "manualInputOnly": False,
                 "preparing": False, "reconnect": False}
        return {"schema": "rac-stock-omx-product-completed-interview-inspect/v1", "agentId": "agent", "conversationId": THREAD,
                "originalTurnId": TURN, "state": state, "renderedAgentPanel": True,
                "promptWrites": 0, "slashWrites": 0, "questionWrites": 0, "closeWrites": 0}

    def test_recovered_round_uses_actual_native_proof_without_ui_receipt(self):
        """The frozen prior files and selected native output independently bind Q1."""
        self.assertEqual(self.verify_recovered()["answerDigest"], self.first["answerDigest"])
        self.assertNotIn("renderedQuestion", self.recovered)

    def test_each_prior_file_must_remain_byte_identical(self):
        """Changing any prior admission, claim, trace or journal witness invalidates recovery."""
        for key, name in self.snapshots.items():
            with self.subTest(key=key):
                path = self.scope.subpaths["evidence"] / name
                original = path.read_bytes()
                path.write_bytes(original + b" ")
                with self.assertRaisesRegex(ProofFailure, "workflow-recovered-round-evidence"):
                    self.verify_recovered()
                path.write_bytes(original)

    def test_frozen_journal_must_match_current_resolved_first_operation(self):
        """Even hash-consistent witness metadata cannot substitute for a different journal operation."""
        changed = self.first | {"state": "submitted"}
        self.write_snapshot("firstAnswerJournalSha256", WORKFLOW.exact_json({"version": 2, "operations": [changed]}))
        with self.assertRaisesRegex(ProofFailure, "workflow-recovered-round-journal"):
            self.verify_recovered()

    def test_recovery_refuses_ambiguous_or_wrong_native_output(self):
        """No output, duplicates, changed choice or foreign turn cannot qualify the old response."""
        original = self.output_row["payload"]
        for payloads in ([], [original, original], [original | {"output": '{"answers":{"marker":{"answers":["Beta"]}}}'}],
                         [original | {"internal_chat_message_metadata_passthrough": {"turn_id": "foreign"}}]):
            with self.subTest(payloads=payloads):
                self.rollout.write_bytes(b"\n".join(WORKFLOW.exact_json({"type": "response_item", "payload": value}) for value in payloads))
                with self.assertRaisesRegex(ProofFailure, "workflow-recovered-round-output"):
                    self.verify_recovered()

    def test_hash_consistent_event_and_admission_replacements_still_refuse(self):
        """Hash agreement alone cannot establish actual owner or question provenance."""
        admission_path = self.scope.subpaths["evidence"] / self.snapshots["priorAdmissionSha256"]
        admission = json.loads(admission_path.read_bytes())
        self.write_snapshot("priorAdmissionSha256", WORKFLOW.exact_json(admission | {"nonce": "foreign"}))
        with self.assertRaisesRegex(ProofFailure, "workflow-recovered-round-admission"):
            self.verify_recovered()
        self.write_snapshot("priorAdmissionSha256", WORKFLOW.exact_json(admission))
        events_path = self.scope.subpaths["evidence"] / self.snapshots["priorEventsSha256"]
        events = [json.loads(line) for line in events_path.read_bytes().splitlines()]
        events[0]["sameLoginInPlace"] = False
        self.write_snapshot("priorEventsSha256", b"\n".join(WORKFLOW.exact_json(row) for row in events))
        with self.assertRaisesRegex(ProofFailure, "workflow-recovered-round-events"):
            self.verify_recovered()

    def test_final_completion_preserves_native_and_renderer_gates(self):
        """Only Q2 is rendered anew; both native answers and final stock artifacts remain mandatory."""
        base, state = self.scope.root / "base", self.scope.root / "state"
        base.mkdir()
        state.mkdir()
        owner = OWNER | {"ownerId": "native-owner"}
        mode = {"mode": "deep-interview", "active": False, "current_phase": "complete", "thread_id": THREAD,
                "session_id": "native-owner", "turn_id": TURN, "owner_codex_session_id": THREAD, "profile": "quick",
                "threshold": 0.30, "current_ambiguity": 0.1,
                "rounds": [{"answer": "Alpha", "question": self.captured["field"]["question"]},
                           {"answer": "Exact", "question": self.captured1["field"]["question"]}]}
        (state / "deep-interview-state.json").write_bytes(WORKFLOW.exact_json(mode))
        journal = self.scope.root / "rac/.data/native-question-answers/journal.json"
        journal.parent.mkdir(parents=True)
        journal.write_bytes(WORKFLOW.exact_json({"version": 2, "operations": [self.first, self.second]}))
        for directory, name in (("interviews", f"{WORKFLOW.SLUG}-20261211T060218Z.md"), ("specs", f"deep-interview-{WORKFLOW.SLUG}.md")):
            path = self.scope.subpaths["workspace"] / ".omx" / directory / name
            path.parent.mkdir(parents=True)
            path.write_text("qualification.txt quick non-goals decision boundaries acceptance criteria pressure: Alpha Exact")
        normal = {"promptSha256": WORKFLOW.PROMPT_SHA256, "renderedAgentPanel": True, "browserParkedAndRestored": True,
                  "rounds": [self.submitted0, self.submitted1]}
        pressure = {**normal, "rounds": [self.submitted1], "retainedPending": True, "originalTurnId": TURN,
                    "retainedStartRound": 2, "priorRecoveredRounds": 1, "questionWrites": 1,
                    "ordinaryPromptWrites": 0, "slashPromptWrites": 0}

        # the already covered owner, hook and context helpers are isolated here; actual journals/artifacts are not mocked
        with patch.object(WORKFLOW, "state_scope", return_value=(base, state, owner)), \
             patch.object(WORKFLOW, "phase_hooks"), patch.object(WORKFLOW, "trace_rows", return_value=[]), \
             patch.object(WORKFLOW, "persisted_prompt", return_value="native-sha"), \
             patch.object(WORKFLOW, "exact_context", return_value="context-sha"):
            args = (self.scope, {}, [], self.h1, PROOF, {"ownerDigest": "owner-digest", "traceCount": 0}, [self.captured, self.captured1])
            completed = WORKFLOW.verify_interview_complete(*args, normal, ["Alpha", "Exact"])
            self.assertNotIn("recoveredPriorRounds", completed)
            # final settled state may contain both concise native summaries instead of the renderer's prose
            summaries = [{"round": 1, "id": "marker", "question": "Which label should qualification.txt contain?",
                          "answer": "Alpha", "source": "from-user"},
                         {"round": 2, "id": "validation", "question": "Should validation ignore casing?",
                          "answer": "Exact", "source": "from-user"}]
            (state / "deep-interview-state.json").write_bytes(WORKFLOW.exact_json(mode | {"rounds": summaries}))
            completed = WORKFLOW.verify_interview_complete(*args, pressure, ["Alpha", "Exact"], recovered_first_round=self.recovered)
            self.assertEqual(completed["recoveredPriorRounds"], 1)
            self.assertEqual(completed["operatorAnswers"], 2)
            with self.assertRaisesRegex(ProofFailure, "workflow-explicit-answers"):
                WORKFLOW.verify_interview_complete(*args, pressure, ["Alpha", "Exact"])
            for wrong in ({"rounds": [self.submitted0, self.submitted1]}, {"questionWrites": 2}, {"priorRecoveredRounds": True}, {"originalTurnId": "foreign"}):
                with self.assertRaisesRegex(ProofFailure, "workflow-recovered-round-count"):
                    WORKFLOW.verify_interview_complete(*args, pressure | wrong, ["Alpha", "Exact"], recovered_first_round=self.recovered)
            with self.assertRaisesRegex(ProofFailure, "workflow-browser-answer"):
                WORKFLOW.verify_interview_complete(*args, pressure | {"rounds": [self.submitted1 | {"explicitUiAnswer": False}]},
                                                   ["Alpha", "Exact"], recovered_first_round=self.recovered)

            # an independently proved completed recovery never reconstructs or claims the missing Q2 browser reply
            prior_pressure = self.completed_pressure_evidence(journal)
            settled = self.settled_browser()
            proof = WORKFLOW.verify_completed_native_interview(*args, settled, ["Alpha", "Exact"], self.recovered, prior_pressure)
            self.assertEqual(proof["recoveredNativeRounds"], 2)
            self.assertEqual(proof["operatorAnswers"], 2)
            self.assertEqual(proof["currentBrowserAnswerWrites"], 0)
            self.assertIs(proof["browserRoundReceiptsRecovered"], False)
            self.assertIs(proof["missingFinalBrowserReplyReceipt"], True)
            self.assertNotIn("browserParkedAndRestored", proof)
            # a current state inspection may not hide unsettled work, an additional mutation, or a fabricated receipt
            for changed in ({"questionWrites": 1}, {"rounds": [self.submitted0, self.submitted1]}, {"originalTurnId": "different"}):
                with self.assertRaisesRegex(ProofFailure, "workflow-completed-inspection"):
                    WORKFLOW.verify_completed_native_interview(*args, settled | changed, ["Alpha", "Exact"], self.recovered, prior_pressure)
            for changed in ({"settled": False}, {"pendingQuestionCount": 1}, {"queuedCount": 1}, {"latestSettledId": "different:settled"}):
                with self.assertRaisesRegex(ProofFailure, "workflow-completed-inspection-state"):
                    WORKFLOW.verify_completed_native_interview(*args, settled | {"state": settled["state"] | changed},
                                                               ["Alpha", "Exact"], self.recovered, prior_pressure)
            with self.assertRaisesRegex(ProofFailure, "workflow-recovered-pressure-journal"):
                WORKFLOW.verify_completed_native_interview(*args, settled, ["Alpha", "Exact"], self.recovered,
                                                           prior_pressure | {"finalJournalSha256": "f" * 64})
            with self.assertRaisesRegex(ProofFailure, "workflow-recovered-round-output"):
                WORKFLOW.verify_completed_native_interview(*args, settled, ["Alpha", "Exact"], self.recovered,
                                                           prior_pressure | {"nativeToolOutputSha256": "f" * 64})
            path = self.scope.subpaths["evidence"] / "product-pending-interview-pressure-events.jsonl"
            raw = path.read_bytes()
            path.write_bytes(raw + b" ")
            with self.assertRaisesRegex(ProofFailure, "workflow-recovered-pressure-evidence"):
                WORKFLOW.verify_completed_native_interview(*args, settled, ["Alpha", "Exact"], self.recovered, prior_pressure)
            path.write_bytes(raw)
            (self.scope.subpaths["workspace"] / "qualification.txt").write_text("unapproved effect")
            with self.assertRaisesRegex(ProofFailure, "workflow-unapproved-execution"):
                WORKFLOW.verify_interview_complete(*args, pressure, ["Alpha", "Exact"], recovered_first_round=self.recovered)
            with self.assertRaisesRegex(ProofFailure, "workflow-unapproved-execution"):
                WORKFLOW.verify_completed_native_interview(*args, settled, ["Alpha", "Exact"], self.recovered, prior_pressure)
