#!/usr/bin/env python3
"""Coordinate additional stock product phases on the exact authenticated holder."""
from __future__ import annotations

import json
import sys

MAX_FRAME = 16 * 1024
SCHEMA = "rac-stock-omx-product-extended/v1"
APPROVAL_CASES = [f"{kind}-{index}" for kind in ("command", "file") for index in range(3)]


def exact_frame(frame, child, h1, kind, keys):
    """Admit one exact machine phase from the fixed disposable browser."""
    row = frame(child.stdout, h1)
    h1.require(isinstance(row, dict) and row.get("type") == kind and set(row) == {"type", *keys}, "extended-phase")
    return row


def explicit_answer(real, h1, event):
    """Never create a default human response or apply an unobserved choice."""
    question_id, field_id, choices = event["questionId"], event["fieldId"], event["choices"]
    h1.require(isinstance(question_id, str) and 0 < len(question_id) <= 4096
               and isinstance(field_id, str) and 0 < len(field_id) <= 256
               and isinstance(choices, list) and 2 <= len(choices) <= 3
               and all(isinstance(value, str) and 0 < len(value) <= 128 for value in choices)
               and len(set(choices)) == len(choices), "extended-operator-question")
    real.emit_operator_event({"schema": SCHEMA, "type": "operator-input-required", **event})
    raw = sys.stdin.buffer.readline(MAX_FRAME + 1)
    h1.require(0 < len(raw) <= MAX_FRAME and raw.endswith(b"\n"), "extended-explicit-answer")
    response = json.loads(raw)
    h1.require(isinstance(response, dict) and set(response) == {"questionId", "fieldId", "answer"}
               and response["questionId"] == question_id and response["fieldId"] == field_id
               and response["answer"] in choices, "extended-explicit-answer")
    return {"type": "explicit-operator-answer", **response}


def phase_evidence(real, phase, report):
    """Expose only independently verified metadata and incomplete case dispositions."""
    real.emit_operator_event({"schema": SCHEMA, "type": "qualification-phase-evidence", "phase": phase, "receipt": report})


def perform_extended(scope, h1, wrapper, real, frame, send, child, record, hooks, native_proof, continuity, approval, workflow, ralplan):
    """Keep the exact same authorized account and owner through every bounded phase."""
    owner = record["owner"]
    row = exact_frame(frame, child, h1, "continuity-complete", {"receipt"})
    continuity_receipt = continuity.verify_continuity_receipt(scope, h1, wrapper, owner, hooks, row["receipt"])
    phase_evidence(real, "continuity", continuity_receipt)
    send(child.stdin, {"type": "continuity-verified"}, h1)
    attempts, approvals, unavailable = 0, [], set()
    # a missing native callback is never replaced by a synthetic or assumed approval
    for case_id in APPROVAL_CASES:
        kind = case_id.split("-")[0]
        if kind in unavailable:
            continue
        started = exact_frame(frame, child, h1, "approval-start", {"fixtureId"})
        h1.require(started["fixtureId"] == case_id, "extended-approval-order")
        trace_before = approval.read_trace(scope, h1, "initial")
        journal_before = approval.operation_ids(scope, h1, wrapper)
        attempts += 1
        send(child.stdin, {"type": "approval-start-verified"}, h1)
        pending = frame(child.stdout, h1)
        if pending.get("type") == "approval-unavailable":
            h1.require(set(pending) == {"type", "fixtureId"} and pending["fixtureId"] == case_id, "extended-approval-unavailable")
            evidence = approval.verify_missing_approval(scope, h1, wrapper, owner, case_id, trace_before, journal_before)
            unavailable.add(kind)
            approvals.append(evidence)
            phase_evidence(real, "approval-unavailable", evidence)
            send(child.stdin, {"type": "approval-unavailable-verified"}, h1)
            continue
        h1.require(set(pending) == {"type", "pending"} and pending.get("type") == "approval-pending"
                   and isinstance(pending["pending"], dict) and pending["pending"].get("fixtureId") == case_id, "extended-approval-pending")
        observed = pending["pending"]
        operator = approval.prove_preview(scope, h1, observed)
        native_pending = approval.verify_native_pending(scope, h1, owner, observed, trace_before)
        response = explicit_answer(real, h1, operator)
        # the unbounded human wait cannot change the actual request or its effect
        h1.require(approval.verify_native_pending(scope, h1, owner, observed, trace_before) == native_pending
                   and approval.prove_preview(scope, h1, observed) == operator, "extended-approval-request-changed")
        send(child.stdin, response, h1)
        settled = exact_frame(frame, child, h1, "approval-complete", {"receipt"})
        evidence = approval.verify_approval_receipt(scope, h1, wrapper, owner, hooks, native_proof, observed, response["answer"], settled["receipt"], native_pending)
        approvals.append(evidence)
        phase_evidence(real, "approval", evidence)
        send(child.stdin, {"type": "approval-verified"}, h1)
    exact_frame(frame, child, h1, "deep-interview-start", set())
    baseline = workflow.capture_workflow_baseline(scope, record, h1)
    send(child.stdin, {"type": "deep-interview-start-verified"}, h1)
    captured, answers = [], []
    # both actual workflow rounds must be proved before forwarding an operator response
    for index in range(2):
        observed = exact_frame(frame, child, h1, "workflow-pending", {"pending"})["pending"]
        h1.require(isinstance(observed, dict), "extended-workflow-pending")
        receipt = workflow.verify_workflow_pending(scope, record, hooks, h1, baseline, observed, captured[-1] if captured else None)
        captured.append(receipt)
        send(child.stdin, {"type": "workflow-pending-verified"}, h1)
        operator = exact_frame(frame, child, h1, "workflow-operator", {"pending"})["pending"]
        field = receipt["field"]
        h1.require(operator == {"round": index + 1, "questionId": receipt["questionId"], "fieldId": field["id"],
                                "header": field["header"], "question": field["question"],
                                "choices": [option["label"] for option in field["options"]]}, "extended-workflow-operator-binding")
        response = explicit_answer(real, h1, operator)
        answers.append(response["answer"])
        send(child.stdin, response, h1)
    completed = exact_frame(frame, child, h1, "deep-interview-complete", {"receipt"})
    interview = workflow.verify_interview_complete(scope, record, hooks, h1, native_proof, baseline, captured, completed["receipt"], answers)
    phase_evidence(real, "deep-interview", interview)
    send(child.stdin, {"type": "deep-interview-verified"}, h1)
    # advisory is a real planning workflow, explicitly not execution authorization
    exact_frame(frame, child, h1, "ralplan-start", set())
    plan_baseline = ralplan.capture_ralplan_baseline(scope, record, h1, workflow, interview)
    send(child.stdin, {"type": "ralplan-start-verified"}, h1)
    plan_completed = exact_frame(frame, child, h1, "ralplan-complete", {"receipt"})
    plan = ralplan.verify_ralplan_complete(scope, record, hooks, h1, workflow, plan_baseline, plan_completed["receipt"])
    phase_evidence(real, "ralplan-advisory", plan)
    send(child.stdin, {"type": "ralplan-verified"}, h1)
    final = exact_frame(frame, child, h1, "extended-complete", {"activation"})["activation"]
    approval_answers = sum(result.get("explicitUiDecision") is True for result in approvals)
    # two continuity prompts, every observed approval attempt, and two genuine workflow prompts
    ordinary_writes = 4 + attempts
    # all ordinary prompts, approval responses, the workflow's local mode command and its two answers
    extra_writes = ordinary_writes + approval_answers + 3
    h1.require(isinstance(final, dict) and final.get("ordinaryPromptWrites") == ordinary_writes
               and final.get("extraMutationCount") == extra_writes, "extended-mutation-count")
    return final, {"continuity": continuity_receipt, "approvals": approvals,
                   "approvalMatrixComplete": len(approvals) == 6 and approval_answers == 6,
                   "deepInterview": interview, "controllerReplacementQualified": False,
                   "ralplanAdvisory": plan, "ralplanExecutionHandoffQualified": False, "ultragoalQualified": False}
