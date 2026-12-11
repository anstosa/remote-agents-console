#!/usr/bin/env python3
"""Keep one qualified disposable login separate from fixed, independently verified test phases."""
from __future__ import annotations

import json
import sys
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SCHEMA = "rac-stock-omx-product-session/v1"
PHASES = frozenset({"continuity", "approvals", "resume-approval", "deep-interview", "ralplan-advisory", "inspect", "close"})
CASES = frozenset(f"{kind}-{index}" for kind in ("command", "file") for index in range(3))
MAX_FRAME = 16 * 1024
MAX_PHASES = 24


def validate_command(row):
    """Accept a closed test selection, never arbitrary commands, paths, prompts or answers."""
    if not isinstance(row, dict) or row.get("type") != "session-phase" or not isinstance(row.get("phase"), str) or row.get("phase") not in PHASES:
        return None
    phase = row["phase"]
    if phase in {"approvals", "resume-approval"}:
        if set(row) != {"type", "phase", "fixtureId"} or not isinstance(row.get("fixtureId"), str) or row.get("fixtureId") not in CASES:
            return None
    elif set(row) != {"type", "phase"}:
        return None
    return phase


def safe_state(state, agent_id, thread_id):
    """A failed test may retain authentication only when no unknown input or queued work remains."""
    return (isinstance(state, dict) and state.get("agentId") == agent_id and state.get("conversationId") == thread_id
            and state.get("settled") is True and state.get("attention") == "finished"
            and type(state.get("queuedCount")) is int and state["queuedCount"] == 0
            and type(state.get("pendingQuestionCount")) is int and state["pendingQuestionCount"] == 0
            and all(state.get(key) is False for key in ("hasVisibleQuestion", "manualInputOnly", "preparing", "reconnect")))


def pending_state(state, agent_id, thread_id):
    """One selected live question can be preserved without accepting any answer."""
    return (isinstance(state, dict) and state.get("agentId") == agent_id and state.get("conversationId") == thread_id
            and state.get("attention") == "question" and state.get("settled") is False
            and type(state.get("queuedCount")) is int and state["queuedCount"] == 0
            and type(state.get("pendingQuestionCount")) is int and state["pendingQuestionCount"] == 1
            and state.get("hasVisibleQuestion") is True
            and all(state.get(key) is False for key in ("manualInputOnly", "preparing", "reconnect")))


def emit(real, kind, **values):
    """Expose fixed redacted phase status and no account or test contents."""
    real.emit_operator_event({"schema": SCHEMA, "type": kind, **values})


def read_command():
    """Wait without a human timeout; EOF cannot authorize a test or answer."""
    raw = sys.stdin.buffer.readline(MAX_FRAME + 1)
    if not raw:
        return None
    if len(raw) > MAX_FRAME or not raw.endswith(b"\n"):
        return {}
    try:
        return json.loads(raw)
    except (ValueError, UnicodeError):
        return {}


def journal_settled(scope, h1, wrapper, owner, native_proof):
    """Independently require all prior exact native operator operations to be resolved."""
    path = scope.root / "rac/.data/native-question-answers/journal.json"
    if not path.exists():
        return True
    h1.private_file(path)
    journal = wrapper.read_limited_json(path, 512 * 1024)
    operations = journal.get("operations")
    h1.require(journal.get("version") == 2 and isinstance(operations, list), "session-journal-shape")
    for operation in operations:
        identity = operation.get("identity") if isinstance(operation, dict) else None
        h1.require(isinstance(identity, dict) and identity.get("threadId") == owner["threadId"]
                   and identity.get("kind") == "omx" and identity.get("processProof") == native_proof["processProofId"]
                   and identity.get("processLaunchGeneration") == native_proof["processLaunchGeneration"], "session-journal-authority")
        if operation.get("state") != "resolved" or "answer" in operation:
            return False
    return True


def source_modules(load, wrapper, h1):
    """Reload only the fixed qualification verifiers; keep the compiled product and native owner unchanged."""
    modules = []
    for name in ("extended", "continuity", "approval", "workflow", "ralplan"):
        path = REPO / f"scripts/verify-stock-omx-product-{name}.py"
        h1.require(path.is_file() and wrapper.path_is_readonly(path), "session-phase-source")
        modules.append(load(f"retained_product_{name}", path.name))
    return modules


class PhaseFinished(Exception):
    """Carry a private terminal browser frame without treating it as a successful receipt."""

    def __init__(self, row):
        self.row = row


def expect_frame(read, h1, kind, keys):
    """Validate one phase-specific private frame exactly."""
    row = read()
    h1.require(row.get("type") == kind and set(row) == {"type", *keys}, "session-phase-frame")
    return row


def perform_phase(phase, fixture, read, send, child, scope, h1, wrapper, real,
                  record, hooks, native_proof, modules, baseline, prior_interview, prove_live):
    """Verify exactly one closed test phase; no phase inherits a previous operator response."""
    extended, continuity, approval, workflow, ralplan = modules
    owner = record["owner"]
    if phase == "continuity":
        receipt = expect_frame(read, h1, "continuity-complete", {"receipt"})["receipt"]
        if receipt.get("schema") == "rac-stock-omx-product-continuity-diagnostic/v1":
            proof = continuity.verify_incomplete_continuity(scope, h1, wrapper, owner, hooks, receipt, baseline["trace"])
        else:
            proof = continuity.verify_continuity_receipt(scope, h1, wrapper, owner, hooks, receipt, baseline["trace"])
        send(child.stdin, {"type": "continuity-verified"}, h1)
        return proof
    if phase in {"approvals", "resume-approval"}:
        if phase == "approvals":
            started = expect_frame(read, h1, "approval-start", {"fixtureId"})
            h1.require(started["fixtureId"] == fixture, "session-approval-case")
            send(child.stdin, {"type": "approval-start-verified"}, h1)
        row = read()
        if row.get("type") == "approval-unavailable":
            h1.require(phase == "approvals" and set(row) == {"type", "fixtureId"} and row["fixtureId"] == fixture, "session-approval-unavailable")
            proof = approval.verify_missing_approval(scope, h1, wrapper, owner, fixture, baseline["trace"], baseline["journal"])
            send(child.stdin, {"type": "approval-unavailable-verified"}, h1)
            return proof
        h1.require(set(row) == {"type", "pending"} and row.get("type") == "approval-pending"
                   and isinstance(row["pending"], dict) and row["pending"].get("fixtureId") == fixture, "session-approval-pending")
        pending = row["pending"]
        operator = approval.prove_preview(scope, h1, pending)
        observed = approval.verify_native_pending(scope, h1, owner, pending, baseline["trace"])
        # a resumed callback must be the exact unsubmitted request retained by the supervisor
        if phase == "resume-approval":
            h1.require(pending == baseline["pending"]["pending"] and observed == baseline["pending"]["native"]
                       and approval.operation_ids(scope, h1, wrapper) == baseline["journal"], "session-resume-approval-changed")
        h1.require(callable(prove_live) and prove_live() and approval.operation_ids(scope, h1, wrapper) == baseline["journal"], "session-approval-journal-changed")
        answer = extended.explicit_answer(real, h1, operator)
        h1.require(prove_live() and approval.operation_ids(scope, h1, wrapper) == baseline["journal"]
                   and approval.verify_native_pending(scope, h1, owner, pending, baseline["trace"]) == observed
                   and approval.prove_preview(scope, h1, pending) == operator, "session-approval-changed")
        send(child.stdin, answer, h1)
        completed = expect_frame(read, h1, "approval-complete", {"receipt"})
        proof = approval.verify_approval_receipt(scope, h1, wrapper, owner, hooks, native_proof,
                                                pending, answer["answer"], completed["receipt"], observed)
        send(child.stdin, {"type": "approval-verified"}, h1)
        return proof
    if phase == "deep-interview":
        expect_frame(read, h1, "deep-interview-start", set())
        send(child.stdin, {"type": "deep-interview-start-verified"}, h1)
        captured, answers = [], []
        # never infer either actual round's response from another qualification test
        for index in range(2):
            pending = expect_frame(read, h1, "workflow-pending", {"pending"})["pending"]
            receipt = workflow.verify_workflow_pending(scope, record, hooks, h1, baseline["workflow"], pending, captured[-1] if captured else None)
            captured.append(receipt)
            send(child.stdin, {"type": "workflow-pending-verified"}, h1)
            operator = expect_frame(read, h1, "workflow-operator", {"pending"})["pending"]
            field = receipt["field"]
            h1.require(operator == {"round": index + 1, "questionId": receipt["questionId"], "fieldId": field["id"],
                                    "header": field["header"], "question": field["question"],
                                    "choices": [option["label"] for option in field["options"]]}, "session-workflow-question")
            h1.require(callable(prove_live) and prove_live(), "session-workflow-owner")
            answer = extended.explicit_answer(real, h1, operator)
            h1.require(prove_live() and workflow.verify_workflow_pending(scope, record, hooks, h1, baseline["workflow"], pending, captured[-2] if index else None) == receipt, "session-workflow-question-changed")
            answers.append(answer["answer"])
            send(child.stdin, answer, h1)
        complete = expect_frame(read, h1, "deep-interview-complete", {"receipt"})
        proof = workflow.verify_interview_complete(scope, record, hooks, h1, native_proof,
                                                   baseline["workflow"], captured, complete["receipt"], answers)
        send(child.stdin, {"type": "deep-interview-verified"}, h1)
        return proof
    if phase == "ralplan-advisory":
        expect_frame(read, h1, "ralplan-start", set())
        send(child.stdin, {"type": "ralplan-start-verified"}, h1)
        completed = expect_frame(read, h1, "ralplan-complete", {"receipt"})
        proof = ralplan.verify_ralplan_complete(scope, record, hooks, h1, workflow, baseline["plan"], completed["receipt"])
        send(child.stdin, {"type": "ralplan-verified"}, h1)
        return proof
    # inspect and close have no model or input-response phase
    return None


def run_browser_phase(scope, paths, h1, wrapper, real, frame, send, boot, target, phase, fixture,
                      record, hooks, native_proof, modules, baseline, prior_interview, prove_live=None):
    """Use a new browser process for each fixed phase while retaining the same native owner."""
    source = REPO / "apps/web/e2e/stock-omx-product-session-browser.mjs"
    h1.require(source.is_file() and wrapper.path_is_readonly(source), "session-browser-source")
    argv = [str(scope.provenance.node_entrypoint), str(source), "--base-url", boot["baseUrl"],
            "--profile-path", str(scope.subpaths["browser"]), "--phase", phase]
    if fixture is not None:
        argv += ["--fixture-id", fixture]
    child = subprocess.Popen(argv, cwd=scope.root, env=h1.browser_environment(scope, paths),
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             start_new_session=True, close_fds=True, bufsize=0)
    stderr = wrapper.BoundedCollector(child.stderr)
    terminal = None
    proof = None
    failure = None
    effect_gate_opened = False

    def read():
        """Keep a driver refusal distinct from an independently verified result."""
        row = frame(child.stdout, h1)
        if row.get("type") == "session-phase-finished":
            raise PhaseFinished(row)
        return row

    try:
        ready = read()
        keys = {"type", "phase", "agentId", "conversationId", "state"} | ({"fixtureId"} if fixture is not None else set())
        h1.require(set(ready) == keys and ready.get("type") == "session-phase-ready"
                   and ready.get("phase") == phase and ready.get("agentId") == target["agentId"]
                   and ready.get("conversationId") == target["conversationId"]
                   and ready.get("fixtureId") == fixture, "session-phase-ready")
        if phase != "inspect":
            eligible = pending_state(ready["state"], target["agentId"], target["conversationId"]) if phase == "resume-approval" else safe_state(ready["state"], target["agentId"], target["conversationId"])
            h1.require(eligible, "session-phase-not-settled")
        # no acknowledged phase gate means no reviewed test mutation could have been admitted
        effect_gate_opened = phase != "inspect"
        send(child.stdin, {"type": "session-phase-ready-verified"}, h1)
        if phase != "inspect":
            proof = perform_phase(phase, fixture, read, send, child, scope, h1, wrapper, real,
                                  record, hooks, native_proof, modules, baseline, prior_interview, prove_live)
        # every driver returns a terminal frame, including successful read-only inspection
        try:
            read()
            h1.require(False, "session-phase-terminal")
        except PhaseFinished as completed:
            terminal = completed.row
    except PhaseFinished as completed:
        terminal = completed.row
        failure = "session-phase-driver-failed"
    except Exception as error:
        # a verifier refusal must never be turned into permission or an answer
        gate = getattr(error, "gate", None)
        failure = gate if isinstance(gate, str) and len(gate) <= 128 else "session-phase-verifier-refused"
        try:
            send(child.stdin, {"type": "session-phase-refused"}, h1)
            row = frame(child.stdout, h1)
            if row.get("type") == "session-phase-finished":
                terminal = row
        except Exception:
            pass
    finally:
        # close only this disposable browser controller; the verified native holder is separate
        if not child.stdin.closed:
            child.stdin.close()
        try:
            returncode = child.wait(timeout=30)
        except subprocess.TimeoutExpired:
            child.terminate()
            returncode = child.wait(timeout=30)
        _raw, overflow = stderr.finish()
        if overflow:
            failure = "session-browser-diagnostics-bound"
    h1.require(terminal is None or isinstance(terminal, dict), "session-phase-terminal")
    if terminal is None:
        return {"phase": phase, "status": "unsafe", "gate": failure or "session-phase-terminal-missing", "safe": False, "effectGateOpened": effect_gate_opened}, None
    h1.require(terminal.get("phase") == phase and terminal.get("agentId") == target["agentId"]
               and terminal.get("conversationId") == target["conversationId"]
               and terminal.get("fixtureId") == fixture and terminal.get("status") in {"complete", "failed", "unsafe"}, "session-phase-terminal-binding")
    counts = ("mutationCount", "ordinaryPromptWrites", "slashPromptWrites", "questionWrites", "closeWrites")
    h1.require(all(type(terminal.get(key)) is int and 0 <= terminal[key] <= 24 for key in counts)
               and terminal["mutationCount"] == sum(terminal[key] for key in counts[1:]), "session-phase-mutation-count")
    # only a completed, independently verified phase can be marked as passing
    if phase == "close":
        closed = (returncode == 0 and failure is None and terminal.get("status") == "complete"
                  and terminal.get("state") == {"closed": True, "agentCount": 0}
                  and terminal.get("mutationCount") == terminal.get("closeWrites") == 1)
        return {"phase": phase, "status": "complete" if closed else "unsafe", "safe": closed, "effectGateOpened": effect_gate_opened}, terminal
    safe = (returncode == 0 and terminal.get("effectUnknown") is False
            and safe_state(terminal.get("state"), target["agentId"], target["conversationId"]))
    if terminal.get("status") != "complete" or failure is not None or not safe:
        gate = failure or terminal.get("gate")
        # only locally bounded diagnostic identifiers escape the private browser
        if not isinstance(gate, str) or len(gate) > 128 or not all(c.isascii() and (c.isalnum() or c in "-_:") for c in gate):
            gate = failure or "session-phase-incomplete"
        return {"phase": phase, "status": "failed" if safe else "unsafe", "safe": safe, "gate": gate, "effectGateOpened": effect_gate_opened}, terminal
    if phase == "inspect":
        h1.require(terminal["mutationCount"] == 0, "session-inspect-mutation")
        return {"phase": phase, "status": "complete", "safe": True, "effectGateOpened": effect_gate_opened}, terminal
    h1.require(isinstance(proof, dict), "session-phase-proof")
    expected = {"continuity": (2, 0, 0), "deep-interview": (1, 1, 2), "ralplan-advisory": (1, 0, 0)}
    if phase in {"approvals", "resume-approval"}:
        expected[phase] = (0 if phase == "resume-approval" else 1, 0, int(proof.get("explicitUiDecision") is True))
    h1.require((terminal["ordinaryPromptWrites"], terminal["slashPromptWrites"], terminal["questionWrites"]) == expected[phase]
               and terminal["closeWrites"] == 0, "session-phase-effect-count")
    incomplete = proof.get("passed") is False or proof.get("status") == "incomplete"
    return {"phase": phase, "status": "incomplete" if incomplete else "complete", "safe": True, "receipt": proof, "effectGateOpened": effect_gate_opened}, terminal


def prove_recoverable_approval(scope, h1, wrapper, approval, owner, target, phase, fixture, terminal, baseline):
    """Recover only a proved original request with no accepted or written operator response."""
    if (not isinstance(terminal, dict) or phase not in {"approvals", "resume-approval"}
            or terminal.get("phase") != phase or terminal.get("fixtureId") != fixture
            or terminal.get("agentId") != target["agentId"] or terminal.get("conversationId") != target["conversationId"]
            or terminal.get("mutationCount") != (1 if phase == "approvals" else 0)
            or terminal.get("mutationResponsesKnown") is not True or terminal.get("questionWrites") != 0
            or terminal.get("ordinaryPromptWrites") != (1 if phase == "approvals" else 0)
            or terminal.get("slashPromptWrites") != 0 or terminal.get("closeWrites") != 0
            or not pending_state(terminal.get("state"), target["agentId"], target["conversationId"])):
        return None
    pending = terminal.get("pendingApproval")
    if not isinstance(pending, dict) or pending.get("fixtureId") != fixture:
        return None
    # browser safety is not native authority; independently bind the original callback and effect
    try:
        approval.prove_preview(scope, h1, pending)
        native = approval.verify_native_pending(scope, h1, owner, pending, baseline["trace"])
        h1.require(approval.operation_ids(scope, h1, wrapper) == baseline["journal"], "session-pending-already-answered")
        if phase == "resume-approval":
            h1.require(pending == baseline["pending"]["pending"] and native == baseline["pending"]["native"], "session-pending-changed")
        return {"fixtureId": fixture, "pending": pending, "native": native,
                "trace": baseline["trace"], "journal": baseline["journal"]}
    except Exception:
        # an unproved candidate cannot widen the original quarantine
        return None


def next_phase_state(prior_unknown, phase, result, journal_safe):
    """A failed precondition may be reinspected, but uncertain admitted effects cannot be erased."""
    unknown = prior_unknown or (phase != "inspect" and result.get("effectGateOpened") is True
                                and result.get("safe") is not True and result.get("recoverablePending") is not True)
    blocked = unknown or not journal_safe or result.get("safe") is not True
    return unknown, blocked


def run_retained_session(scope, paths, h1, wrapper, real, frame, send, load, activation,
                         owner_record, retained_native_proof, boot, browser, record, hooks, native_proof, trust, trusted_config, verify_profile_assets,
                         allowed_phases=PHASES, existing_target=False, verified_prior_interview=None, handoff_on_close=False):
    """Keep login in the original private native holder across independent test processes."""
    owner = record["owner"]
    h1.require(isinstance(allowed_phases, frozenset) and allowed_phases <= PHASES and {"inspect", "close"} <= allowed_phases,
               "session-phase-menu")
    # only the source-owned same-turn readmission route may import an already verified interview
    if verified_prior_interview is not None or handoff_on_close:
        h1.require(existing_target and handoff_on_close is True and allowed_phases == frozenset({"inspect", "ralplan-advisory", "close"})
                   and isinstance(verified_prior_interview, dict) and verified_prior_interview.get("workflow") == "deep-interview"
                   and all(verified_prior_interview.get(key) is True for key in ("genuineActivation", "genuineUserPromptSubmit", "genuineStop", "journalResolved", "pressurePass"))
                   and verified_prior_interview.get("nativeTurnStatus") == "completed" and verified_prior_interview.get("operatorAnswers") == 2,
                   "session-prior-interview-admission")
    target = {"schema": "rac-stock-omx-product-session-target/v1", "baseUrl": boot["baseUrl"],
              "agentId": browser["agentId"], "conversationId": browser["conversationId"]}
    target_path = scope.subpaths["evidence"] / "product-session-target.json"
    # coordinator reconnection reads the already bound target without rewriting its authority
    if existing_target:
        h1.private_file(target_path)
        h1.require(wrapper.read_limited_json(target_path, 16 * 1024) == target, "session-recovered-target")
    else:
        with target_path.open("x") as output:
            target_path.chmod(0o600)
            json.dump(target, output)
    h1.private_file(target_path)

    def verify_owner():
        """Revalidate the exact original live owner and immutable trust before further effects."""
        current = owner_record(scope, wrapper, h1, retired=False)
        h1.require(current["owner"] == owner and current.get("generation") == record.get("generation")
                   and retained_native_proof(scope, h1, current, browser) == native_proof, "session-owner-changed")
        root = Path(current["rootPath"])
        h1.require(root.resolve() == root and root.is_relative_to(scope.root / "rac/.data/structured/stock-omx-conversations"), "session-owner-root")
        activation.verify_contained_live_owner(scope, h1, root / ".omx/state", owner)
        h1.require(h1.sha256_file(paths.codex_home / "config.toml") == trusted_config
                   and activation.verify_native_trust(paths.codex_home, hooks, h1) == trust, "session-trust-changed")
        # verify actual reviewed profile/plugin bytes, not merely their persisted trust declarations
        verify_profile_assets()
        h1.fixture_bytes(scope.root)
        return journal_settled(scope, h1, wrapper, owner, native_proof)

    h1.require(verify_owner(), "session-initial-journal")
    attempts = {}
    reports = []
    blocked = False
    unresolved_effect = False
    pending_recovery = None
    prior_interview = verified_prior_interview
    # distinguish the readmitted original turn from a new invocation in the continuation report
    if prior_interview is not None:
        reports.append({"phase": "deep-interview", "status": "complete", "safe": True, "receipt": prior_interview,
                        **({"recoveredCompletedNativeTurn": True, "effectGateOpened": False} if prior_interview.get("recoveredNativeRounds") == 2
                           else {"retainedPending": True, "effectGateOpened": True}), "ordinaryPromptWrites": 0})
    emit(real, "session-ready", authenticated=True, sameOwner=True, phases=sorted(allowed_phases),
         testProcessesShareNativeLogin=True)
    while True:
        command = read_command()
        if command is None:
            # loss of the controller is not permission; outer fixture cleanup remains exact
            raise h1.ProductHarnessFailure("session-controller-eof")
        phase = validate_command(command)
        if phase is None or phase not in allowed_phases:
            emit(real, "session-command-refused", gate="invalid-fixed-phase")
            continue
        settled_journal = verify_owner()
        if not settled_journal:
            blocked = True
        if phase == "resume-approval":
            if unresolved_effect or pending_recovery is None or not settled_journal or command.get("fixtureId") != pending_recovery["fixtureId"]:
                emit(real, "session-command-refused", gate="exact-unsubmitted-approval-required")
                continue
        elif blocked and phase not in {"inspect", "close"}:
            emit(real, "session-command-refused", gate="inspect-required")
            continue
        if phase == "close" and not settled_journal:
            emit(real, "session-command-refused", gate="unresolved-native-input")
            continue
        # relinquish only a settled coordinator; the original keeper still owns actual product close and disposal
        if phase == "close" and handoff_on_close:
            if unresolved_effect or blocked:
                emit(real, "session-command-refused", gate="close-handoff-requires-settlement")
                continue
            modules = source_modules(load, wrapper, h1)
            result, terminal = run_browser_phase(scope, paths, h1, wrapper, real, frame, send, boot, target,
                "inspect", None, record, hooks, native_proof, modules, {}, prior_interview, verify_owner)
            h1.require(result == {"phase": "inspect", "status": "complete", "safe": True, "effectGateOpened": False}
                       and isinstance(terminal, dict) and terminal.get("mutationCount") == 0
                       and terminal.get("effectUnknown") is False and safe_state(terminal.get("state"), target["agentId"], target["conversationId"])
                       and verify_owner(), "session-close-handoff-inspection")
            emit(real, "session-close-handoff-ready", authenticationRetained=True, operatorCloseWrites=0)
            return {"separatedAuthentication": True, "authenticatedOnce": True, "phaseResults": reports,
                    "retainedNativeOwner": True, "phaseProcessesWithoutLogin": len(reports), "closed": False, "closeHandoff": True}
        key = command.get("fixtureId") if phase == "approvals" else f"resume-{command.get('fixtureId')}" if phase == "resume-approval" else phase
        # a new benign continuity attempt has a fresh attachment; resumes never replay the prompt
        limit = 3 if phase == "continuity" else 2 if phase == "resume-approval" else 1
        if phase not in {"inspect", "close"} and (len(reports) >= MAX_PHASES or attempts.get(key, 0) >= limit):
            emit(real, "session-command-refused", gate="phase-attempt-bound")
            continue
        if phase == "ralplan-advisory" and prior_interview is None:
            emit(real, "session-command-refused", gate="genuine-interview-receipt-required")
            continue
        try:
            modules = source_modules(load, wrapper, h1)
            _, continuity, approval, workflow, ralplan = modules
            baseline = {"trace": [], "journal": []}
            if phase in {"continuity", "approvals"}:
                trace_path = scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl"
                if trace_path.stat().st_size > 0:
                    baseline["trace"] = approval.read_trace(scope, h1, "initial")
                baseline["journal"] = approval.operation_ids(scope, h1, wrapper)
            if phase == "resume-approval":
                baseline = {"trace": pending_recovery["trace"], "journal": pending_recovery["journal"], "pending": pending_recovery}
            if phase == "deep-interview":
                baseline["workflow"] = workflow.capture_workflow_baseline(scope, record, h1)
            if phase == "ralplan-advisory":
                baseline["plan"] = ralplan.capture_ralplan_baseline(scope, record, h1, workflow, prior_interview)
        except Exception as error:
            # a failing source or precondition is not an authentication failure
            gate = getattr(error, "gate", None)
            emit(real, "session-command-refused", gate=gate if isinstance(gate, str) and len(gate) <= 128 else "phase-precondition-unproved")
            continue
        if phase not in {"inspect", "close"}:
            attempts[key] = attempts.get(key, 0) + 1
        emit(real, "session-phase-started", phase=phase, **({"fixtureId": command["fixtureId"]} if phase in {"approvals", "resume-approval"} else {}))
        terminal = None
        try:
            result, terminal = run_browser_phase(scope, paths, h1, wrapper, real, frame, send, boot,
                target, phase, command.get("fixtureId"), record, hooks, native_proof, modules, baseline, prior_interview, verify_owner)
        except Exception as error:
            gate = getattr(error, "gate", None)
            result = {"phase": phase, "status": "unsafe", "safe": False, "effectGateOpened": phase != "inspect",
                      "gate": gate if isinstance(gate, str) and len(gate) <= 128 else "phase-terminal-unproved"}
        if phase == "close" and result.get("status") == "complete":
            emit(real, "session-closed", authenticationRetainedUntilClose=True)
            return {"separatedAuthentication": True, "authenticatedOnce": True, "phaseResults": reports,
                    "retainedNativeOwner": True, "phaseProcessesWithoutLogin": len(reports), "closed": True}
        # product identity loss is a genuine fixture failure, not a retryable test assertion
        journal_safe = verify_owner()
        if phase in {"approvals", "resume-approval"} and result.get("safe") is not True and not unresolved_effect and journal_safe:
            recovered = prove_recoverable_approval(scope, h1, wrapper, approval, owner, target, phase,
                                                   command.get("fixtureId"), terminal, baseline)
            if recovered is not None:
                pending_recovery = recovered
                result = {**result, "status": "pending-recovery", "recoverablePending": True}
        # once an actual operator response was attempted, only its independently verified result clears the pending request
        if phase in {"approvals", "resume-approval"} and isinstance(terminal, dict) and terminal.get("questionWrites", 0) > 0:
            if result.get("safe") is True and result.get("receipt", {}).get("explicitUiDecision") is True:
                pending_recovery = None
            else:
                unresolved_effect = True
        unresolved_effect, blocked = next_phase_state(unresolved_effect, phase, result, journal_safe)
        blocked = blocked or pending_recovery is not None
        if phase == "deep-interview" and result.get("status") == "complete":
            prior_interview = result["receipt"]
        if phase not in {"inspect", "close"}:
            reports.append(result)
        emit(real, "session-phase-result", **result, authenticationRetained=True, furtherPhasesRequireInspect=blocked, unresolvedEffect=unresolved_effect)
        emit(real, "session-waiting", authenticationRetained=True, safeForNextPhase=not blocked,
             recoverableApproval= pending_recovery["fixtureId"] if pending_recovery is not None and not unresolved_effect else None)
