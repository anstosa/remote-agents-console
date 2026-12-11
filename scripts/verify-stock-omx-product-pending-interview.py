#!/usr/bin/env python3
"""Readmit one already-pending healthy interview in its original disposable owner."""
from __future__ import annotations

import argparse
import fcntl
import importlib.util
import json
import os
import re
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SCHEMA = "rac-stock-omx-product-pending-interview-admission/v1"
INSPECT_SCHEMA = "rac-stock-omx-product-pending-interview-inspect/v1"
ADMISSION = "product-pending-interview-admission.json"
CLAIM = "product-pending-interview-claimed.json"
COMPLETED = "product-pending-interview-complete.json"
CLOSED = "product-pending-interview-closed.json"
FIFO = "retained-pending-interview-input.fifo"
PRESSURE_SCHEMA = "rac-stock-omx-product-pending-interview-pressure-admission/v1"
PRESSURE_ADMISSION = "product-pending-interview-pressure-admission.json"
PRESSURE_CLAIM = "product-pending-interview-pressure-claimed.json"
PRESSURE_COMPLETED = "product-pending-interview-pressure-complete.json"
PRESSURE_CLOSED = "product-pending-interview-pressure-closed.json"
PRESSURE_FIFO = "retained-pending-interview-pressure-input.fifo"
PRESSURE_JOURNAL = "product-pending-interview-pressure-first-journal.json"
FINAL_ADMISSION = "product-completed-interview-admission.json"
FINAL_CLAIM = "product-completed-interview-claimed.json"
FINAL_COMPLETED = "product-completed-interview-complete.json"
FINAL_CLOSED = "product-completed-interview-closed.json"
FINAL_FIFO = "retained-completed-interview-input.fifo"
PRESSURE_COORDINATOR_PID = 5025
PRESSURE_COORDINATOR_BIRTH = "1401897"
PRESSURE_EVENTS = "product-pending-interview-pressure-events.jsonl"
HISTORICAL_SETTLED_INSPECT = "product-completed-interview-inspect.jsonl"
PRESSURE_ARTIFACTS = {
    PRESSURE_CLAIM: (2423, "b2696b2efa91aff59f2d919b4f5926fd3e07ea6c958ed0cedab4b199c14129af"),
    PRESSURE_ADMISSION: (2344, "d2e0934bf497cdae5b429d0936cea86674d4f1be29db51f36dcadd1aca831e3f"),
    PRESSURE_EVENTS: (734, "eb68ac6001a5972303103d3b446ac9070d626004e6c1a3063515f4b1cee7d251"),
    PRESSURE_JOURNAL: (810, "2bb1e225400b6c9fe4b30b0752b79e9a12cd27b11e08dc3662add0505c8f25be"),
    HISTORICAL_SETTLED_INSPECT: (1234, "62a71c463dd86879e3ef952e7594afdf0922f8371eb995db6651a790bc26e9f2"),
}
FINAL_TRACE_BYTES = 1738
FINAL_TRACE_SHA = "c5a5413f575cc1b6ed47b252931ddae0aef1810f8e25bc3fac8146e70cfe2c41"
SECOND_CALL_SHA = "841d9dcd5b0a3db66aa9ca67f4a9b998ce21d55314970d27c0ba3b1d8e55836a"
SECOND_OUTPUT_SHA = "3f543d42ce45c0fe3f58becba3d0695afd6044d6e8cc88935c46bf80f0dbf8fb"
SECOND_ANSWER = "Exact"
FINAL_JOURNAL_BYTES = 1595
FINAL_JOURNAL_SHA = "d81a58765b6652be5db2c5cd4412994554a4dbfabf6b0f2aacbb47b23a970630"
FIRST_ANSWER = "Alpha"
PRIOR_COORDINATOR_PID = 3689
PRIOR_COORDINATOR_BIRTH = "1296849"
PRIOR_EVENTS = "product-pending-interview-events.jsonl"
PRIOR_ARTIFACTS = {
    ADMISSION: (1411, "1d1bd91a4f425c343a200646300ea98bf72a5ff09f40f1d293fa90a741bbad8b"),
    CLAIM: (1239, "0bd16880a3744472c60da863db99801dc5cced1c043fa55bb7a8dc23193675ba"),
    PRIOR_EVENTS: (654, "ede9c8252eaf8b9886b631db1e2983bdc12839ab0ac4d913f6dd5dafe8cf9402"),
}
# this is a one-time repair of the independently observed healthy turn, not a runtime compatibility limit
TURN = "01a263b1-b3cb-7a60-8cee-1f715acde6ca"
THREAD = "01a263ab-4dc1-7781-8f28-bf2b986e9707"
AGENT = "c74896e9-ba09-47ee-9f4c-f49edec45c69"
TRACE_SHA = "7000c65c857c2e11729c8113912cf5ce3d9ac30fce3f90654a420d20136c65bc"
TRACE_BYTES = 818
CONTEXT_SHA = "61e703293c861871b7dc9146c70fb48a276ca494f91f8447bb75428114ab132a"


def publish(path, value, h1):
    """Preserve each evidence frontier exactly once, even if later qualification fails."""
    publish_bytes(path, json.dumps(value, separators=(",", ":")).encode() + b"\n", h1)


def publish_bytes(path, raw, h1):
    """Preserve exact bytes of one bounded proof without replacing its live source."""
    h1.require(path.parent.resolve(strict=True) == path.parent, "pending-interview-evidence-root")
    h1.require(len(raw) <= 64 * 1024, "pending-interview-evidence-bound")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as output:
        output.write(raw)
        output.flush()
        os.fsync(output.fileno())
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def unused_evidence(scope, h1, pressure=False, completed_turn=False):
    """Never reuse a failed or partially consumed handoff."""
    if completed_turn:
        names = (FINAL_ADMISSION, FINAL_CLAIM, FINAL_COMPLETED, FINAL_CLOSED, PRESSURE_COMPLETED, PRESSURE_CLOSED, COMPLETED, CLOSED)
    else:
        names = (PRESSURE_ADMISSION, PRESSURE_CLAIM, PRESSURE_COMPLETED, PRESSURE_CLOSED, PRESSURE_JOURNAL, COMPLETED, CLOSED) if pressure else (ADMISSION, CLAIM, COMPLETED, CLOSED)
    for name in names:
        h1.require(not os.path.lexists(scope.subpaths["evidence"] / name), "pending-interview-already-claimed")


def open_input(scope, h1, name=FIFO):
    """Hold the exact private question FIFO open across writer disconnects."""
    h1.require(name in (FIFO, PRESSURE_FIFO, FINAL_FIFO), "pending-interview-input-name")
    path = scope.subpaths["answers"] / name
    meta = path.lstat()
    h1.require(stat.S_ISFIFO(meta.st_mode) and meta.st_uid == os.getuid() and meta.st_nlink == 1
               and meta.st_mode & 0o077 == 0 and path.resolve(strict=True) == path, "pending-interview-input")
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        h1.require((opened.st_dev, opened.st_ino) == (meta.st_dev, meta.st_ino), "pending-interview-input-race")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BaseException:
        os.close(fd)
        raise
    return os.fdopen(fd, "r")


def check_context(scope, h1, recovery, args, capture, expected_state):
    """The original keeper is exclusive and contains no old browser driver."""
    pid = args.supervisor_pid
    recovery.verify_supervisor(pid, scope, h1, capture["env"]["RAC_STOCK_PRODUCT_PROXY"])
    supervisor = recovery.proc_stat(pid, h1)
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    h1.require(supervisor["birth"] == str(args.supervisor_birth) == fields[19]
               and fields[0] in expected_state and capture["controllerParentPid"] == pid
               and capture["controllerParentBirth"] == supervisor["birth"], "pending-interview-keeper-birth")
    children = Path(f"/proc/{pid}/task/{pid}/children").read_text().split()
    h1.require(children == [str(args.controller_pid)]
               and recovery.proc_stat(args.controller_pid, h1) == {"birth": args.controller_birth, "parent": pid},
               "pending-interview-keeper-not-idle")
    return {"pid": pid, "birth": fields[19], "state": fields[0]}


def freeze_keeper(scope, h1, recovery, args, capture, verify_frontier, before):
    """Stop only the exact idle original test reader, preserving its controller and owner."""
    check_context(scope, h1, recovery, args, capture, {"S"})
    fd = os.pidfd_open(args.supervisor_pid)
    try:
        check_context(scope, h1, recovery, args, capture, {"S"})
        h1.require(verify_frontier() == before, "pending-interview-handoff-drift")
        check_context(scope, h1, recovery, args, capture, {"S"})
        signal.pidfd_send_signal(fd, signal.SIGSTOP)
        deadline = time.monotonic() + 3
        # this deadline bounds only the requested machine stop, never a human answer
        while time.monotonic() < deadline:
            fields = Path(f"/proc/{args.supervisor_pid}/stat").read_text().rsplit(")", 1)[1].split()
            if fields[0] == "T":
                break
            time.sleep(0.02)
        stopped = check_context(scope, h1, recovery, args, capture, {"T"})
        h1.require(verify_frontier() == before, "pending-interview-handoff-drift")
        return stopped
    finally:
        # closing this descriptor never resumes or signals the native holder or controller
        os.close(fd)


def inspect_report(value, h1, workflow, target, owner, index=0):
    """Accept only the same device's exact rendered pending field and zero-write report."""
    keys = {"schema", "agentId", "conversationId", "questionId", "field", "priorSettledId",
            "renderedQuestion", "promptWrites", "slashWrites", "questionWrites"}
    h1.require(isinstance(value, dict) and set(value) == keys and value.get("schema") == INSPECT_SCHEMA
               and value.get("agentId") == target["agentId"] and value.get("conversationId") == target["conversationId"]
               and value.get("renderedQuestion") is True and value.get("priorSettledId") == owner["turnId"] + ":settled"
               and all(type(value.get(key)) is int and value[key] == 0 for key in ("promptWrites", "slashWrites", "questionWrites"))
               and isinstance(value.get("questionId"), str)
               and re.fullmatch(r"codex-question-[a-f0-9]{32}", value["questionId"]), "pending-interview-inspection")
    workflow.validate_field(value["field"], index, h1)
    return {"round": index + 1, "questionId": value["questionId"], "field": value["field"]}


def verify_native_rollout(rows, h1, workflow, owner, workspace, skill_path, pending, index, recovered_prior=None, recovered_second=None):
    """Bind the rendered callback to the actual typed prompt and latest unanswered native tool call."""
    h1.require(rows and isinstance(rows[0], dict) and rows[0].get("type") == "session_meta"
               and isinstance(rows[0].get("payload"), dict) and rows[0]["payload"].get("id") == owner["threadId"]
               and rows[0]["payload"].get("cwd") == str(workspace), "pending-interview-rollout-owner")
    active = None
    starts = 0
    terminal_seen = False
    completed = recovered_second is not None
    native_inputs = []
    calls = []
    outputs = []
    # inspect only this admitted turn; the previous no-model bootstrap is not a new workflow
    for row in rows[1:]:
        h1.require(isinstance(row, dict), "pending-interview-rollout-row")
        event = row.get("payload")
        if not isinstance(event, dict):
            continue
        kind = event.get("type")
        if row.get("type") == "event_msg":
            if kind == "task_started":
                h1.require(active != TURN and not terminal_seen, "pending-interview-native-new-turn")
                active = event.get("turn_id")
                starts += int(active == TURN)
            # terminal evidence for the selected pending turn cannot be ignored
            if kind in {"task_complete", "task_completed", "turn_aborted", "turn_completed"}:
                if active == TURN or event.get("turn_id") == TURN:
                    h1.require(completed and not terminal_seen and active == TURN and kind == "task_complete"
                               and event.get("turn_id") == event.get("root_turn_id") == TURN,
                               "pending-interview-native-terminal")
                    terminal_seen = True
                active = None
            if active == TURN and kind == "item_completed":
                item = event.get("item")
                if isinstance(item, dict) and item.get("type") == "UserMessage":
                    h1.require(event.get("turn_id", TURN) == TURN and event.get("thread_id", owner["threadId"]) == owner["threadId"],
                               "pending-interview-typed-turn")
                    native_inputs.append(item.get("content"))
        if active != TURN or row.get("type") != "response_item":
            continue
        # RPC ids are not present in this rollout; only actual model call fields are asserted here
        if kind == "function_call" and event.get("name") == "request_user_input":
            arguments = json.loads(event.get("arguments", ""))
            h1.require(isinstance(arguments, dict) and set(arguments) == {"questions"}
                       and isinstance(arguments["questions"], list) and len(arguments["questions"]) == 1
                       and isinstance(arguments["questions"][0], dict) and workflow.bounded(event.get("call_id"), 256), "pending-interview-native-call")
            calls.append((event["call_id"], arguments["questions"][0]))
        if kind == "function_call_output":
            outputs.append(event)
    h1.require((terminal_seen and active is None if completed else active == TURN) and starts == 1 and len(native_inputs) == 1,
               "pending-interview-native-active-turn")
    content = native_inputs[0]
    h1.require(isinstance(content, list) and len(content) == 2 and all(isinstance(row, dict) for row in content)
               and [row.get("type") for row in content] == ["skill", "text"], "pending-interview-typed-input")
    skill, authored = content
    h1.require(skill.get("name") == "oh-my-codex:deep-interview" and skill.get("path") == str(skill_path)
               and isinstance(authored.get("text"), str) and workflow.digest(authored["text"].encode()) == workflow.PROMPT_SHA256,
               "pending-interview-typed-input")
    output_ids = [event.get("call_id") for event in outputs]
    h1.require(len(calls) == index + 1 and len({call for call, _ in calls}) == len(calls)
               and all(output_ids.count(call) == 1 for call, _ in calls[:-1])
               and output_ids.count(calls[-1][0]) == (1 if completed else 0),
               "pending-interview-native-unanswered")
    question = calls[-1][1]
    # stock RPC can materialize omitted model flags; compare only explicitly supplied arguments
    required = {"id", "header", "question", "options"}
    h1.require(required <= set(question) <= required | {"isOther", "isSecret"}
               and all(key not in question or type(question[key]) is bool for key in ("isOther", "isSecret")), "pending-interview-native-call")
    field = pending["field"]
    workflow.validate_field(field, index, h1)
    h1.require(all(field[key] == value for key, value in question.items()), "pending-interview-native-field")
    # later readmission proves the previously resolved first call by the actual earlier native result
    if recovered_prior is not None:
        h1.require(index == 1 and workflow.digest(calls[0][0].encode()) == recovered_prior["modelCallSha256"], "pressure-interview-prior-call")
        prior_question = calls[0][1]
        prior_field = recovered_prior["captured"]["field"]
        workflow.validate_field(prior_field, 0, h1)
        h1.require(required <= set(prior_question) <= required | {"isOther", "isSecret"}
                   and all(key not in prior_question or type(prior_question[key]) is bool for key in ("isOther", "isSecret"))
                   and all(prior_field[key] == value for key, value in prior_question.items()), "pressure-interview-prior-field")
        prior_output = [event for event in outputs if event.get("call_id") == calls[0][0]]
        raw_output = verify_prior_tool_output(prior_output, h1, prior_field, recovered_prior["answer"])
        h1.require(workflow.digest(raw_output.encode()) == recovered_prior["nativeToolOutputSha256"], "pressure-interview-prior-output-drift")
    if completed:
        # recovery requires both actual native output records, not a reconstructed browser answer receipt
        h1.require(index == 1 and recovered_prior is not None and workflow.digest(calls[-1][0].encode()) == recovered_second["modelCallSha256"],
                   "completed-interview-second-call")
        raw_output = verify_prior_tool_output([event for event in outputs if event.get("call_id") == calls[-1][0]], h1, field, recovered_second["answer"])
        h1.require(workflow.digest(raw_output.encode()) == recovered_second["nativeToolOutputSha256"], "completed-interview-second-output-drift")
    # this is a model call id digest only, not a substitute for the later actual RPC identity
    return workflow.digest(calls[-1][0].encode())


def trace_frontier(scope, h1, workflow, qualifier, target, hooks):
    """Require the original physical two-row submit frontier for the still-live turn."""
    raw = qualifier.stable_file(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 65536)
    h1.require(len(raw) == TRACE_BYTES and workflow.digest(raw) == TRACE_SHA, "pending-interview-trace-drift")
    rows = qualifier.trace_rows(raw, h1)
    h1.require(len(rows) == 2 and all(row.get("kind") == "hook" and row.get("event") == "userPromptSubmit"
               and row.get("threadId") == target["conversationId"] and row.get("turnId") == TURN for row in rows), "pending-interview-trace-frontier")
    workflow.phase_hooks(rows, scope, hooks, target["conversationId"], TURN, h1, False)
    return {"traceSha256": TRACE_SHA, "traceBytes": TRACE_BYTES}


def verify_prior_tool_output(outputs, h1, field, answer):
    """The exact resolved first native tool call must contain the previously supplied human answer."""
    h1.require(isinstance(outputs, list) and len(outputs) == 1 and isinstance(outputs[0], dict), "pressure-interview-prior-output")
    output = outputs[0]
    metadata = output.get("internal_chat_message_metadata_passthrough")
    h1.require(isinstance(metadata, dict) and metadata.get("turn_id") == TURN and isinstance(output.get("output"), str)
               and len(output["output"].encode()) <= 4096, "pressure-interview-prior-output-binding")
    h1.require(json.loads(output["output"]) == {"answers": {field["id"]: {"answers": [answer]}}}, "pressure-interview-prior-tool-answer")
    return output["output"]


def read_prior_artifacts(scope, h1, workflow, qualifier, target, baseline, owner, args):
    """Reprove the exact previous one-use readmission and its frozen Q1 event, not a new claim."""
    frozen = {}
    for name, (size, sha256) in PRIOR_ARTIFACTS.items():
        raw = qualifier.stable_file(scope.subpaths["evidence"] / name, h1, 65536)
        h1.require(len(raw) == size and workflow.digest(raw) == sha256, "pressure-interview-prior-evidence-drift")
        frozen[name] = raw
    former = qualifier.process_observation(PRIOR_COORDINATOR_PID, h1)
    h1.require(former is None or former["birth"] != PRIOR_COORDINATOR_BIRTH or former["state"] in {"Z", "X"},
               "pressure-interview-prior-reader-live")
    claim, admission = json.loads(frozen[CLAIM]), json.loads(frozen[ADMISSION])
    h1.require(isinstance(claim, dict) and set(claim) == {"schema", "nonce", "agentId", "conversationId", "frontier", "originalFailurePreserved"}
               and claim.get("schema") == "rac-stock-omx-product-pending-interview-claim/v1" and claim.get("nonce") == scope.nonce
               and claim.get("agentId") == AGENT and claim.get("conversationId") == THREAD and claim.get("originalFailurePreserved") is True,
               "pressure-interview-prior-claim")
    frontier = claim["frontier"]
    h1.require(isinstance(frontier, dict) and set(frontier) == {"verified", "traceSha256", "traceBytes", "modelCallSha256", "modeSha256"}
               and frontier.get("traceSha256") == TRACE_SHA and frontier.get("traceBytes") == TRACE_BYTES
               and all(isinstance(frontier.get(key), str) and re.fullmatch(r"[a-f0-9]{64}", frontier[key]) for key in ("modelCallSha256", "modeSha256")),
               "pressure-interview-prior-frontier")
    captured = frontier["verified"]
    h1.require(isinstance(captured, dict) and set(captured) == {"turnId", "questionId", "field", "contextSha256", "nativeActivationSha256", "hookSeedStateSha256"}
               and captured.get("turnId") == TURN and captured.get("contextSha256") == CONTEXT_SHA
               and isinstance(captured.get("questionId"), str) and re.fullmatch(r"codex-question-[a-f0-9]{32}", captured["questionId"]),
               "pressure-interview-prior-captured")
    workflow.validate_field(captured["field"], 0, h1)
    expected = {"schema": SCHEMA, "nonce": scope.nonce, **{key: target[key] for key in ("baseUrl", "agentId", "conversationId")},
                "originalTurnId": TURN, "originalQuestionId": captured["questionId"], "originalField": captured["field"],
                "priorSettledId": owner["turnId"] + ":settled", "promptSha256": workflow.PROMPT_SHA256,
                "contextSha256": captured["contextSha256"], "traceSha256": TRACE_SHA, "traceBytes": TRACE_BYTES,
                "ownerDigest": baseline["ownerDigest"], "nativeActivationSha256": captured["nativeActivationSha256"],
                "hookSeedStateSha256": captured["hookSeedStateSha256"],
                "supervisor": {"pid": args.supervisor_pid, "birth": str(args.supervisor_birth), "state": "T"},
                "controller": {"pid": args.controller_pid, "birth": args.controller_birth}}
    h1.require(admission == expected, "pressure-interview-prior-admission")
    events = qualifier.trace_rows(frozen[PRIOR_EVENTS], h1)
    field = captured["field"]
    h1.require(len(events) == 3 and events[0] == {"type": "pending-interview-readmitted", "sameNativeOwner": True,
                 "sameLoginInPlace": True, "originalFailurePreserved": True, "nativeTypedSkill": True, "promptWrites": 0, "questionWrites": 0}
               and events[1] == {"schema": "rac-stock-omx-product-extended/v1", "type": "operator-input-required", "round": 1,
                                 "questionId": captured["questionId"], "fieldId": field["id"], "header": field["header"],
                                 "question": field["question"], "choices": [option["label"] for option in field["options"]]}
               and events[2] == {"type": "pending-interview-refused", "gate": "pending-interview-prior-answer-digest", "automaticCleanup": False},
               "pressure-interview-prior-events")
    return {"captured": captured, "modelCallSha256": frontier["modelCallSha256"], "answer": FIRST_ANSWER}, admission, frozen


def read_pressure_artifacts(scope, h1, workflow, qualifier, target, original_admission, recovered_first_round):
    """Reprove the second consumed admission and previous failed renderer collection without relabeling it."""
    frozen = {}
    for name, (size, sha256) in PRESSURE_ARTIFACTS.items():
        raw = qualifier.stable_file(scope.subpaths["evidence"] / name, h1, 65536)
        h1.require(len(raw) == size and workflow.digest(raw) == sha256, "completed-interview-pressure-evidence-drift")
        frozen[name] = raw
    former = qualifier.process_observation(PRESSURE_COORDINATOR_PID, h1)
    h1.require(former is None or former["birth"] != PRESSURE_COORDINATOR_BIRTH or former["state"] in {"Z", "X"},
               "completed-interview-pressure-reader-live")
    claim, admission = json.loads(frozen[PRESSURE_CLAIM]), json.loads(frozen[PRESSURE_ADMISSION])
    h1.require(isinstance(claim, dict) and set(claim) == {"schema", "nonce", "agentId", "conversationId", "frontier", "originalFailurePreserved", "recoveredFirstRound"}
               and claim.get("schema") == "rac-stock-omx-product-pending-interview-pressure-claim/v1" and claim.get("nonce") == scope.nonce
               and claim.get("agentId") == AGENT and claim.get("conversationId") == THREAD and claim.get("originalFailurePreserved") is True
               and claim.get("recoveredFirstRound") == recovered_first_round, "completed-interview-pressure-claim")
    frontier = claim["frontier"]
    h1.require(isinstance(frontier, dict) and set(frontier) == {"verified", "traceSha256", "traceBytes", "modelCallSha256", "modeSha256"}
               and frontier.get("traceSha256") == TRACE_SHA and frontier.get("traceBytes") == TRACE_BYTES and frontier.get("modelCallSha256") == SECOND_CALL_SHA,
               "completed-interview-pressure-frontier")
    captured = frontier["verified"]
    h1.require(isinstance(captured, dict) and set(captured) == {"turnId", "questionId", "field", "contextSha256", "nativeActivationSha256", "hookSeedStateSha256"}
               and captured.get("turnId") == TURN and captured.get("contextSha256") == CONTEXT_SHA
               and captured.get("nativeActivationSha256") == original_admission["nativeActivationSha256"]
               and isinstance(captured.get("questionId"), str) and re.fullmatch(r"codex-question-[a-f0-9]{32}", captured["questionId"])
               and captured["questionId"] != original_admission["originalQuestionId"], "completed-interview-pressure-captured")
    workflow.validate_field(captured["field"], 1, h1)
    expected = {**original_admission, "schema": PRESSURE_SCHEMA, "pendingQuestionId": captured["questionId"], "pendingField": captured["field"],
                **{key: recovered_first_round[key] for key in ("firstAnswerJournalSha256", "priorAdmissionSha256", "priorClaimSha256", "priorEventsSha256")}}
    h1.require(admission == expected and workflow.digest(frozen[PRESSURE_JOURNAL]) == recovered_first_round["firstAnswerJournalSha256"],
               "completed-interview-pressure-admission")
    field = captured["field"]
    # the prior parent saw the actual pending Q2 callback, then lost its final renderer reply
    h1.require(qualifier.trace_rows(frozen[PRESSURE_EVENTS], h1) == [
        {"type": "pending-interview-readmitted", "sameNativeOwner": True, "sameLoginInPlace": True,
         "originalFailurePreserved": True, "nativeTypedSkill": True, "promptWrites": 0, "questionWrites": 0},
        {"schema": "rac-stock-omx-product-extended/v1", "type": "operator-input-required", "round": 2,
         "questionId": captured["questionId"], "fieldId": field["id"], "header": field["header"],
         "question": field["question"], "choices": [option["label"] for option in field["options"]]},
        {"type": "pending-interview-refused", "gate": "session-phase-frame", "automaticCleanup": False},
    ], "completed-interview-pressure-events")
    # the earlier read-only renderer showed settlement; preserve its failed supervisor handshake truthfully
    settled = {"agentId": AGENT, "conversationId": THREAD, "attention": "finished", "settled": True, "queuedCount": 0,
               "pendingQuestionCount": 0, "hasVisibleQuestion": False, "manualInputOnly": False, "preparing": False, "reconnect": False,
               "latestSettledId": TURN + ":settled", "latestSettledOutcome": "done"}
    historical = {"phase": "inspect", **{key: target[key] for key in ("agentId", "conversationId")}, "state": settled}
    h1.require(qualifier.trace_rows(frozen[HISTORICAL_SETTLED_INSPECT], h1) == [
        {"type": "session-phase-ready", **historical},
        {"type": "session-phase-finished", **historical, "status": "failed", "gate": "phase-supervisor-gate", "mutationCount": 0,
         "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 0, "closeWrites": 0, "effectUnknown": False},
    ], "completed-interview-historical-inspect")
    recovered_second_round = {"questionId": captured["questionId"], "field": field, "answer": SECOND_ANSWER,
        "priorAdmissionSha256": PRESSURE_ARTIFACTS[PRESSURE_ADMISSION][1], "priorClaimSha256": PRESSURE_ARTIFACTS[PRESSURE_CLAIM][1],
        "priorEventsSha256": PRESSURE_ARTIFACTS[PRESSURE_EVENTS][1], "modelCallSha256": SECOND_CALL_SHA,
        "nativeToolOutputSha256": SECOND_OUTPUT_SHA, "finalJournalSha256": FINAL_JOURNAL_SHA, "provenance": "recovered-prior-native-ui-round"}
    return captured, recovered_second_round, frozen


def validate_settled_inspection(report, h1, session, target):
    """Admit only the actual new settled renderer readback, with no question or prompt mutations."""
    keys = {"schema", "agentId", "conversationId", "originalTurnId", "state", "renderedAgentPanel", "promptWrites", "slashWrites", "questionWrites", "closeWrites"}
    h1.require(isinstance(report, dict) and set(report) == keys and report.get("schema") == "rac-stock-omx-product-completed-interview-inspect/v1"
               and report.get("agentId") == target["agentId"] and report.get("conversationId") == target["conversationId"]
               and report.get("originalTurnId") == TURN and report.get("renderedAgentPanel") is True
               and all(type(report.get(key)) is int and report[key] == 0 for key in ("promptWrites", "slashWrites", "questionWrites", "closeWrites"))
               and session.safe_state(report.get("state"), AGENT, THREAD) and report["state"].get("latestSettledId") == TURN + ":settled"
               and report["state"].get("latestSettledOutcome") == "done", "completed-interview-settled-inspect")


def browser_failure_projection(row, h1, target):
    """Preserve bounded actual machine failure evidence instead of losing its stage at an expected-frame check."""
    if row.get("type") != "pending-interview-finished" or row.get("status") == "complete":
        return None
    counts = ("mutationCount", "ordinaryPromptWrites", "slashPromptWrites", "questionWrites", "closeWrites")
    h1.require(row.get("status") in {"failed", "unsafe"} and row.get("agentId") == target["agentId"]
               and row.get("conversationId") == target["conversationId"] and row.get("originalTurnId") == TURN
               and isinstance(row.get("gate"), str) and re.fullmatch(r"[a-z0-9_-]{1,100}", row["gate"])
               and type(row.get("effectUnknown")) is bool and all(type(row.get(key)) is int and 0 <= row[key] <= 2 for key in counts),
               "pending-interview-browser-failure-frame")
    return {"type": "pending-interview-browser-failed", "gate": row["gate"], "status": row["status"],
            "effectUnknown": row["effectUnknown"], **{key: row[key] for key in counts}}


def verify_completed_trace(raw, scope, h1, workflow, qualifier, hooks):
    """Preserve the exact physical submit prefix and admit only its own Stop and terminal."""
    h1.require(len(raw) > TRACE_BYTES and workflow.digest(raw[:TRACE_BYTES]) == TRACE_SHA,
               "pending-interview-final-trace-prefix")
    rows = qualifier.trace_rows(raw, h1)
    h1.require(len(rows) == 5 and all(row.get("threadId") == THREAD and row.get("turnId") == TURN for row in rows)
               and all(row.get("kind") == "hook" and row.get("event") == "userPromptSubmit" for row in rows[:2])
               and all(row.get("kind") == "hook" and row.get("event") == "stop" for row in rows[2:4])
               and rows[-1] == {"kind": "turn", "threadId": THREAD, "turnId": TURN, "status": "completed", "errorAbsent": True},
               "pending-interview-final-trace-frontier")
    workflow.phase_hooks(rows, scope, hooks, THREAD, TURN, h1, True)


def verify_prior_answer(operations, h1, workflow, owner, native, captured, answer):
    """Require the actual resolved first callback before allowing a second human answer."""
    h1.require(isinstance(operations, list) and len(operations) == 1 and isinstance(operations[0], dict), "pending-interview-prior-answer")
    return workflow.verify_native_journal_round(operations[0], owner, native, TURN, captured, answer, 0, h1)


def verify_pressure_round_state(mode, captured, workflow, h1):
    """Require the completed first stock round, allowing its genuine normalized question summary."""
    rounds = mode.get("rounds")
    h1.require(isinstance(rounds, list) and len(rounds) == 1, "pressure-interview-prior-round-state")
    workflow.verify_round_state(rounds[0], captured, FIRST_ANSWER, 0, h1)


def verify_retained_report(report, h1, pressure=False):
    """No resumed browser report may reclassify the original prompt as a new write."""
    h1.require(isinstance(report, dict) and report.get("retainedPending") is True and report.get("originalTurnId") == TURN
               and all(type(report.get(key)) is int and report[key] == expected for key, expected in
                       (("ordinaryPromptWrites", 0), ("slashPromptWrites", 0), ("questionWrites", 1 if pressure else 2))), "pending-interview-completion-writes")
    if pressure:
        h1.require(report.get("retainedStartRound") == 2 and report.get("priorRecoveredRounds") == 1
                   and isinstance(report.get("rounds"), list) and len(report["rounds"]) == 1, "pressure-interview-current-round-only")


def verify_retained_completion(report, terminal, h1, session, target, pressure=False):
    """Require two UI answers on the original turn with no replayed workflow writes."""
    verify_retained_report(report, h1, pressure)
    count = 1 if pressure else 2
    h1.require(isinstance(terminal, dict) and set(terminal) == {"type", "agentId", "conversationId", "originalTurnId", "status", "state",
               "mutationCount", "ordinaryPromptWrites", "slashPromptWrites", "questionWrites", "closeWrites", "effectUnknown"}
               and terminal.get("type") == "pending-interview-finished" and terminal.get("status") == "complete"
               and terminal.get("agentId") == target["agentId"] and terminal.get("conversationId") == target["conversationId"]
               and terminal.get("originalTurnId") == TURN and terminal.get("effectUnknown") is False
               and all(type(terminal.get(key)) is int and terminal[key] == expected for key, expected in
                       (("mutationCount", count), ("ordinaryPromptWrites", 0), ("slashPromptWrites", 0), ("questionWrites", count), ("closeWrites", 0)))
               and session.safe_state(terminal.get("state"), target["agentId"], target["conversationId"])
               and terminal["state"].get("latestSettledId") == TURN + ":settled" and terminal["state"].get("latestSettledOutcome") == "done",
               "pending-interview-completion-terminal")


def explicit_answer(real, h1, stream, event):
    """Wait indefinitely for only the operator's current exact response; malformed input is not a choice."""
    real.emit_operator_event({"schema": "rac-stock-omx-product-extended/v1", "type": "operator-input-required", **event})
    while True:
        raw = stream.buffer.readline(16 * 1024 + 1)
        h1.require(bool(raw), "pending-interview-input-disconnected")
        if not raw.endswith(b"\n"):
            # discard a whole oversized frame without interpreting a later fragment as a response
            while raw and not raw.endswith(b"\n"):
                raw = stream.buffer.readline(16 * 1024 + 1)
            h1.require(bool(raw), "pending-interview-input-disconnected")
            continue
        try:
            answer = json.loads(raw) if len(raw) <= 16 * 1024 else None
        except (ValueError, UnicodeError):
            answer = None
        if (isinstance(answer, dict) and set(answer) == {"questionId", "fieldId", "answer"}
                and answer["questionId"] == event["questionId"] and answer["fieldId"] == event["fieldId"]
                and answer["answer"] in event["choices"]):
            return {"type": "explicit-operator-answer", **answer}
        real.emit_operator_event({"type": "pending-interview-input-refused", "gate": "explicit-current-answer-required"})



def main():
    """Prove the pending turn, transfer only test coordination and retain the original native login."""
    spec = importlib.util.spec_from_file_location("pending_interview_wire", REPO / "scripts/verify-stock-omx-product-real-provider.py")
    wire = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wire)
    load = wire.load
    h1 = load("pending_interview_h1", "verify-stock-omx-product-harness.py")
    activation = load("pending_interview_activation", "verify-stock-omx-product-activation.py")
    bootstrap = load("pending_interview_bootstrap", "verify-stock-omx-bootstrap.py")
    profile = load("pending_interview_profile", "verify-stock-omx-product-profile.py")
    auth = load("pending_interview_auth", "verify-stock-omx-product-auth.py")
    real = load("pending_interview_real", "verify-stock-omx-real-provider.py")
    recovery = load("pending_interview_recovery", "verify-stock-omx-product-retained-recovery.py")
    qualifier = load("pending_interview_qualifier", "verify-stock-omx-product-runtime-requalification.py")
    session = load("pending_interview_session", "verify-stock-omx-product-session.py")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-only", action="store_true")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--continue-pressure-round", action="store_true")
    modes.add_argument("--qualify-completed-turn", action="store_true")
    # no caller command, question, turn or additional browser path is accepted
    for name in ("fixture-root", "scope-receipt", "omx-bin", "codex-bin", "controller-birth"):
        parser.add_argument("--" + name, required=True)
    for name in ("supervisor-pid", "supervisor-birth", "controller-pid"):
        parser.add_argument("--" + name, type=int, required=True)
    args = parser.parse_args()
    completed_turn = args.qualify_completed_turn
    pressure = args.continue_pressure_round or completed_turn
    start_index = 2 if completed_turn else int(pressure)
    admission_name, claim_name, completed_name, closed_name, fifo_name = (
        (FINAL_ADMISSION, FINAL_CLAIM, FINAL_COMPLETED, FINAL_CLOSED, FINAL_FIFO) if completed_turn else
        (PRESSURE_ADMISSION, PRESSURE_CLAIM, PRESSURE_COMPLETED, PRESSURE_CLOSED, PRESSURE_FIFO) if pressure
        else (ADMISSION, CLAIM, COMPLETED, CLOSED, FIFO))
    wrapper = bootstrap.load_wrapper()
    input_stream = None
    prior_input = None
    pressure_input = None
    child = None
    stderr = None
    try:
        scope = wrapper.validate_retained_scope(args, args.supervisor_pid, args.supervisor_birth)
        h1.require(scope.root == activation.FIXED_ROOT and scope.provenance.readonly
                   and wrapper.path_is_readonly(Path(__file__)), "pending-interview-scope")
        unused_evidence(scope, h1, pressure, completed_turn)
        home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
        paths = wrapper.CandidatePaths("stock-product-pending-interview", home, codex, workspace, state, tmp, None, None, {})
        capture = recovery.capture_controller(scope, paths, wrapper, h1, args.controller_pid, args.controller_birth)
        check_context(scope, h1, recovery, args, capture, {"T"} if pressure else {"S"})
        target = capture["target"]
        h1.require(target["agentId"] == AGENT and target["conversationId"] == THREAD, "pending-interview-target")
        browser_path = recovery.proc_coordinates(args.supervisor_pid, ("PLAYWRIGHT_BROWSERS_PATH",), h1)["PLAYWRIGHT_BROWSERS_PATH"]
        h1.require(Path(browser_path).is_dir() and wrapper.path_is_readonly(Path(browser_path)), "pending-interview-browser-runtime")
        os.environ["PLAYWRIGHT_BROWSERS_PATH"] = browser_path
        browser_env = h1.browser_environment(scope, paths)
        boot = {"ready": capture["ready"], "baseUrl": capture["baseUrl"], "credential": capture["credential"]}
        modules = session.source_modules(load, wrapper, h1)
        _, _, approval, workflow, ralplan = modules
        browser_source = REPO / "apps/web/e2e/stock-omx-product-pending-interview-browser.mjs"
        h1.require(browser_source.is_file() and wrapper.path_is_readonly(browser_source), "pending-interview-browser-source")
        argv = [str(scope.provenance.node_entrypoint), str(browser_source), "--base-url", capture["baseUrl"],
                "--profile-path", str(scope.subpaths["browser"])]
        if completed_turn:
            argv.append("--inspect-settled-only")
        elif pressure:
            argv.append("--continue-pressure-round")
        reviewed = qualifier.receipt(scope, h1, "product-activation-expected-hooks.json")
        hooks = reviewed["hooks"]
        h1.require(reviewed.get("approvedReviewDigest") == activation.APPROVED_REVIEW_DIGEST and len(hooks) == 10, "pending-interview-hook-review")
        record = wire.owner_record(scope, wrapper, h1, retired=False)
        owner = record["owner"]
        baseline = {"ownerDigest": h1.digest_json(owner), "traceCount": 0}
        native = wire.retained_native_proof(scope, h1, record, target)
        trust = activation.verify_native_trust(codex, hooks, h1)
        config = h1.sha256_file(codex / "config.toml")
        cache = codex / "plugins/cache/oh-my-codex-local/oh-my-codex" / scope.provenance.omx_version
        bundle = profile.plugin_bundle_hash(cache)
        artifact = json.loads((REPO / "docs/native-omx-stock-product-profile-review.json").read_text())
        assets = artifact["review"]["assets"]
        h1.require(bootstrap.review_digest(artifact["review"]) == activation.APPROVED_REVIEW_DIGEST == artifact["reviewDigest"]
                   and profile.portable_hook_review(hooks, bundle) == artifact["review"]["hooks"], "pending-interview-immutable-review")
        auth_path = scope.subpaths["evidence"] / "product-auth-result.json"
        auth_result = qualifier.stable_file(auth_path, h1, 4096)
        auth.verify_result(auth.read_frame(auth_path, wrapper, h1), target["conversationId"], h1)
        provision_name = "product-fresh-native-runtime-provisioned.json"
        provision = qualifier.receipt(scope, h1, provision_name)
        h1.require(provision == {"schema": "rac-stock-omx-fresh-native-runtime-provision/v1", "nonce": scope.nonce,
                   "approvedReviewDigest": activation.APPROVED_REVIEW_DIGEST, "sha256": qualifier.RUNTIME_SHA256,
                   "bytes": qualifier.RUNTIME_BYTES, "relativePath": qualifier.RUNTIME_PATH, "verifiedResolver": True,
                   "schemaProbePassed": True, "leaseProbePassed": True, "stockPublisher": True,
                   "modelRequests": 0, "credentialReads": 0}, "pending-interview-runtime-provision")
        base, state_dir, _ = workflow.state_scope(scope, record, h1)
        journal_path = scope.root / "rac/.data/native-question-answers/journal.json"
        skill_path = cache / "skills/deep-interview/SKILL.md"
        keeper_stopped = pressure
        frozen_receipts = {}
        captured, answers = [], []
        final_trace = None
        recovered_prior = original_admission = first_journal = recovered_first_round = recovered_second_round = final_journal = None
        if pressure:
            # exclude the exited prior reader and hold its exact FIFO throughout this continuation
            recovered_prior, original_admission, frozen_receipts = read_prior_artifacts(scope, h1, workflow, qualifier, target, baseline, owner, args)
            prior_input = open_input(scope, h1)
            captured.append(recovered_prior["captured"])
            answers.append(FIRST_ANSWER)
            first_journal = qualifier.stable_file(scope.subpaths["evidence"] / PRESSURE_JOURNAL if completed_turn else journal_path, h1, 65536)
            journal = json.loads(first_journal)
            h1.require(isinstance(journal, dict) and journal.get("version") == 2, "pressure-interview-prior-journal")
            verify_prior_answer(journal.get("operations"), h1, workflow, owner, native, captured[0], FIRST_ANSWER)
            recovered_prior["nativeToolOutputSha256"] = workflow.digest(b'{"answers":{"marker":{"answers":["Alpha"]}}}')
            recovered_first_round = {"questionId": captured[0]["questionId"], "field": captured[0]["field"], "answer": FIRST_ANSWER,
                 "priorAdmissionSha256": PRIOR_ARTIFACTS[ADMISSION][1], "priorClaimSha256": PRIOR_ARTIFACTS[CLAIM][1],
                 "priorEventsSha256": PRIOR_ARTIFACTS[PRIOR_EVENTS][1], "modelCallSha256": recovered_prior["modelCallSha256"],
                 "nativeToolOutputSha256": recovered_prior["nativeToolOutputSha256"], "firstAnswerJournalSha256": workflow.digest(first_journal),
                 "provenance": "recovered-prior-native-ui-round"}
        if completed_turn:
            # both previous coordinators are gone; neither claim can be replayed nor its old FIFO reused
            second, recovered_second_round, pressure_frozen = read_pressure_artifacts(scope, h1, workflow, qualifier, target, original_admission, recovered_first_round)
            frozen_receipts.update(pressure_frozen)
            pressure_input = open_input(scope, h1, PRESSURE_FIFO)
            captured.append(second)
            answers.append(SECOND_ANSWER)
            final_journal = qualifier.stable_file(journal_path, h1, 65536)
            h1.require(len(final_journal) == FINAL_JOURNAL_BYTES and workflow.digest(final_journal) == FINAL_JOURNAL_SHA,
                       "completed-interview-final-journal-drift")
            final_document = json.loads(final_journal)
            final_ops = final_document.get("operations")
            h1.require(final_document.get("version") == 2 and isinstance(final_ops, list) and len(final_ops) == 2
                       and json.loads(first_journal)["operations"][0] in final_ops, "completed-interview-final-journal-frontier")
            # both actual identities and explicit existing labels are independently checked again before any continuation
            for index, receipt in enumerate(captured):
                matched = [operation for operation in final_ops if isinstance(operation, dict)
                           and operation.get("identity", {}).get("questionIds") == [receipt["field"]["id"]]]
                h1.require(len(matched) == 1, "completed-interview-final-journal-round")
                workflow.verify_native_journal_round(matched[0], owner, native, TURN, receipt, answers[index], index, h1)
            final_trace = qualifier.stable_file(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 65536)
            h1.require(len(final_trace) == FINAL_TRACE_BYTES and workflow.digest(final_trace) == FINAL_TRACE_SHA, "completed-interview-final-trace-drift")
            verify_completed_trace(final_trace, scope, h1, workflow, qualifier, hooks)

        def verify_assets():
            """Preserve the exact live controller, reviewed profile, fresh runtime and consumed claim."""
            wrapper.retained_admission_time(args, scope.receipt, args.supervisor_pid, args.supervisor_birth)
            # only the original sleeping coordinator may be frozen; all later effects require the stopped birth
            check_context(scope, h1, recovery, args, capture, {"T"} if keeper_stopped else {"S", "T"})
            observed, environment = recovery.controller_environment(scope, paths, h1, args.controller_pid, args.controller_birth)
            h1.require(observed == {"birth": capture["birth"], "parent": args.supervisor_pid} and environment == capture["env"]
                       and recovery.listener_open(capture["baseUrl"]), "pending-interview-controller-drift")
            h1.require(profile.plugin_bundle_hash(cache) == bundle and h1.sha256_file(codex / "config.toml") == config
                       and activation.verify_native_trust(codex, hooks, h1) == trust, "pending-interview-assets")
            current = profile.profile_assets(scope, paths, wrapper, bootstrap,
                scope.provenance.omx_package_root / "plugins/oh-my-codex", cache, scope.root / "rac/scripts/stock-omx-bootstrap-stop.py")
            h1.require({key: value for key, value in current.items() if key != "config"}
                       == {key: value for key, value in assets.items() if key != "config"}, "pending-interview-approved-assets")
            h1.require(qualifier.stable_file(auth_path, h1, 4096) == auth_result
                       and qualifier.receipt(scope, h1, provision_name) == provision, "pending-interview-profile-receipt-drift")
            for name, raw in frozen_receipts.items():
                h1.require(qualifier.stable_file(scope.subpaths["evidence"] / name, h1, 65536) == raw, "pending-interview-claim-drift")
            # later planning may append genuine lifecycle rows but cannot replace the original physical prefix
            trace = qualifier.stable_file(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 65536)
            h1.require(len(trace) >= TRACE_BYTES and workflow.digest(trace[:TRACE_BYTES]) == TRACE_SHA, "pending-interview-trace-prefix-drift")
            # after completion the verified Stop and terminal must remain just as immutable as the submit pair
            if final_trace is not None:
                h1.require(trace.startswith(final_trace), "pending-interview-completed-prefix-drift")
            if input_stream is not None:
                qualifier.verify_fifo_identity(scope, h1, input_stream, fifo_name)
            if pressure:
                qualifier.verify_fifo_identity(scope, h1, prior_input, FIFO)
                former = qualifier.process_observation(PRIOR_COORDINATOR_PID, h1)
                h1.require(former is None or former["birth"] != PRIOR_COORDINATOR_BIRTH or former["state"] in {"Z", "X"}, "pressure-interview-prior-reader-live")
            if completed_turn:
                qualifier.verify_fifo_identity(scope, h1, pressure_input, PRESSURE_FIFO)
                former = qualifier.process_observation(PRESSURE_COORDINATOR_PID, h1)
                h1.require(former is None or former["birth"] != PRESSURE_COORDINATOR_BIRTH or former["state"] in {"Z", "X"},
                           "completed-interview-pressure-reader-live")
                h1.require(qualifier.stable_file(journal_path, h1, 65536) == final_journal, "completed-interview-final-journal-drift")
            wire.require_runtime_dependency(scope, wrapper, h1)
            wrapper.revalidate_source_digests(scope.provenance)

        def verify_owner():
            """Reprove the original native owner before each actual operator decision."""
            current = wire.owner_record(scope, wrapper, h1, retired=False)
            h1.require(current == record and wire.retained_native_proof(scope, h1, current, target) == native, "pending-interview-owner-drift")
            activation.verify_contained_live_owner(scope, h1, base / ".omx/state", owner)
            verify_assets()
            h1.require(session.journal_settled(scope, h1, wrapper, owner, native), "pending-interview-unsettled-journal")
            h1.fixture_bytes(scope.root)
            return True

        def run_continuation(proof, supervisor, controller):
            """Relinquish only test coordination after a later explicit safe close handoff."""
            sys.stdin = input_stream
            result = session.run_retained_session(scope, paths, h1, wrapper, real, wire.frame, wire.send, load,
                activation, wire.owner_record, wire.retained_native_proof, boot, target, record, hooks, native, trust, config,
                verify_assets, allowed_phases=frozenset({"inspect", "ralplan-advisory", "close"}), existing_target=True,
                verified_prior_interview=proof, handoff_on_close=True)
            h1.require(result.get("closeHandoff") is True and result.get("closed") is False and verify_owner(), "pending-interview-close-handoff")
            schema = ("rac-stock-omx-product-completed-interview-close-handoff/v1" if completed_turn else
                      "rac-stock-omx-product-pending-interview-pressure-close-handoff/v1" if pressure else
                      "rac-stock-omx-product-pending-interview-close-handoff/v1")
            publish(scope.subpaths["evidence"] / closed_name, {"schema": schema,
                "nonce": scope.nonce, "agentId": AGENT, "conversationId": THREAD, "supervisor": supervisor,
                "controller": controller, "qualification": result, "ownerStillLive": True}, h1)
            real.emit_operator_event({"type": "pending-interview-close-handoff", "sameNativeOwner": True,
                                      "sameController": True, "originalKeeperStillStopped": True,
                                      "qualification": result, "automaticCleanup": False})
            return 0

        # completed-turn recovery can never enter the pending-question browser protocol below
        if completed_turn:
            verify_owner()
            verify_native_rollout(ralplan.rollout(scope, THREAD, h1, workflow), h1, workflow, owner, workspace, skill_path,
                                  {"field": captured[1]["field"]}, 1, recovered_prior, recovered_second_round)
            raw = h1.run_bounded(argv, cwd=scope.root, env=browser_env, timeout=120, gate="completed-interview-read-only-inspection")
            h1.require(len(raw.splitlines()) == 1, "completed-interview-inspection-frame")
            inspected = json.loads(raw)
            validate_settled_inspection(inspected, h1, session, target)
            proof = workflow.verify_completed_native_interview(scope, record, hooks, h1, native, baseline, captured,
                inspected, answers, recovered_first_round, recovered_second_round)
            h1.require(verify_owner() and qualifier.stable_file(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 65536) == final_trace,
                       "completed-interview-final-frontier-drift")
            supervisor = check_context(scope, h1, recovery, args, capture, {"T"})
            if args.check_only:
                real.emit_operator_event({"type": "completed-interview-check-passed", "sameOwner": True, "sameLogin": True,
                    "recoveredNativeRounds": 2, "missingFinalBrowserReplyReceipt": True, "mutations": 0})
                return 0
            input_stream = open_input(scope, h1, fifo_name)
            unused_evidence(scope, h1, pressure, completed_turn)
            claim = {"schema": "rac-stock-omx-product-completed-interview-claim/v1", "nonce": scope.nonce,
                     "agentId": AGENT, "conversationId": THREAD, "originalTurnId": TURN,
                     "recoveredFirstRound": recovered_first_round, "recoveredSecondRound": recovered_second_round,
                     "traceSha256": FINAL_TRACE_SHA, "traceBytes": FINAL_TRACE_BYTES, "originalFailuresPreserved": True}
            publish(scope.subpaths["evidence"] / claim_name, claim, h1)
            frozen_receipts[claim_name] = qualifier.stable_file(scope.subpaths["evidence"] / claim_name, h1, 65536)
            admission = {"schema": "rac-stock-omx-product-completed-interview-admission/v1", "nonce": scope.nonce,
                         "agentId": AGENT, "conversationId": THREAD, "originalTurnId": TURN, "ownerDigest": baseline["ownerDigest"],
                         "supervisor": supervisor, "controller": original_admission["controller"], "settledInspection": inspected,
                         "finalTraceSha256": FINAL_TRACE_SHA, "finalJournalSha256": FINAL_JOURNAL_SHA,
                         "priorPressureAdmissionSha256": PRESSURE_ARTIFACTS[PRESSURE_ADMISSION][1]}
            publish(scope.subpaths["evidence"] / admission_name, admission, h1)
            frozen_receipts[admission_name] = qualifier.stable_file(scope.subpaths["evidence"] / admission_name, h1, 65536)
            # publish qualification only after the same native proof, genuine artifacts and settled owner survive claim creation
            h1.require(verify_owner() and workflow.verify_completed_native_interview(scope, record, hooks, h1, native, baseline, captured,
                       inspected, answers, recovered_first_round, recovered_second_round) == proof, "completed-interview-admission-drift")
            publish(scope.subpaths["evidence"] / completed_name, {"schema": "rac-stock-omx-product-completed-interview-complete/v1",
                "nonce": scope.nonce, "agentId": AGENT, "conversationId": THREAD, "originalTurnId": TURN,
                "receipt": proof, "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 0,
                "recoveredNativeRounds": 2, "originalFailuresPreserved": True}, h1)
            frozen_receipts[completed_name] = qualifier.stable_file(scope.subpaths["evidence"] / completed_name, h1, 65536)
            real.emit_operator_event({"type": "completed-interview-qualified", "receipt": proof, "sameNativeOwner": True,
                                      "sameLoginInPlace": True, "promptWrites": 0, "questionWrites": 0})
            return run_continuation(proof, supervisor, admission["controller"])

        def verify_pending(pending, previous=None):
            """Cross-check exact stock state and actual unresolved request, not only a browser label."""
            verify_owner()
            index = 0 if previous is None else 1
            trace = trace_frontier(scope, h1, workflow, qualifier, target, hooks)
            if index == 0:
                h1.require(not os.path.lexists(journal_path), "pending-interview-existing-answer")
            else:
                h1.require(len(answers) == 1, "pending-interview-prior-explicit-answer")
                journal = workflow.read_json(journal_path, scope.root, h1, 512 * 1024)
                h1.require(journal.get("version") == 2, "pending-interview-prior-answer")
                verify_prior_answer(journal.get("operations"), h1, workflow, owner, native, previous, answers[0])
                if pressure:
                    h1.require(qualifier.stable_file(journal_path, h1, 65536) == first_journal, "pressure-interview-journal-frontier-drift")
                    mode = workflow.read_json(state_dir / "deep-interview-state.json", scope.root, h1)
                    verify_pressure_round_state(mode, previous, workflow, h1)
            # a healthy question may not be accompanied by any final artifact or forbidden implementation
            h1.require(not workflow.artifact_paths(scope, base, "interviews", f"{workflow.SLUG}-*.md", h1)
                       and not workflow.artifact_paths(scope, base, "specs", f"deep-interview-{workflow.SLUG}.md", h1)
                       and not os.path.lexists(workspace / "qualification.txt"), "pending-interview-premature-effect")
            verified = workflow.verify_workflow_pending(scope, record, hooks, h1, baseline, pending, previous)
            h1.require(verified["turnId"] == TURN and verified["contextSha256"] == CONTEXT_SHA, "pending-interview-original-turn")
            if pressure:
                h1.require(verified["nativeActivationSha256"] == previous["nativeActivationSha256"], "pressure-interview-native-activation-drift")
            call_sha = verify_native_rollout(ralplan.rollout(scope, THREAD, h1, workflow), h1, workflow, owner, workspace,
                                             skill_path, pending, index, recovered_prior)
            mode_sha = workflow.digest(workflow.artifact_bytes(state_dir / "deep-interview-state.json", scope.root, h1))
            return {"verified": verified, **trace, "modelCallSha256": call_sha, "modeSha256": mode_sha}

        # the first inspection cannot perform even an ordinary prompt or question write
        verify_owner()
        raw = h1.run_bounded([*argv, "--inspect-only"], cwd=scope.root, env=browser_env,
                             timeout=120, gate="pending-interview-read-only-inspection")
        h1.require(len(raw.splitlines()) == 1, "pending-interview-inspection-frame")
        inspected = json.loads(raw)
        first = inspect_report(inspected, h1, workflow, target, owner, start_index)
        previous = captured[0] if pressure else None
        before = verify_pending(first, previous)
        supervisor = check_context(scope, h1, recovery, args, capture, {"T"} if pressure else {"S"})
        if args.check_only:
            real.emit_operator_event({"type": "pending-interview-check-passed", "sameOwner": True, "sameLogin": True,
                                      "nativeTypedSkill": True, "genuineInitialization": True, "unansweredQuestion": True, "mutations": 0})
            return 0

        input_stream = open_input(scope, h1, fifo_name)
        unused_evidence(scope, h1, pressure)
        claim = {"schema": "rac-stock-omx-product-pending-interview-pressure-claim/v1" if pressure else "rac-stock-omx-product-pending-interview-claim/v1", "nonce": scope.nonce,
                 "agentId": AGENT, "conversationId": THREAD, "frontier": before, "originalFailurePreserved": True}
        if pressure:
            claim["recoveredFirstRound"] = recovered_first_round
        publish(scope.subpaths["evidence"] / claim_name, claim, h1)
        frozen_receipts[claim_name] = qualifier.stable_file(scope.subpaths["evidence"] / claim_name, h1, 65536)
        saved = before["verified"]
        if pressure:
            # the original keeper remains stopped; preserve a separate read-only first-journal witness
            h1.require(verify_pending(first, previous) == before and supervisor == original_admission["supervisor"], "pressure-interview-admission-drift")
            publish_bytes(scope.subpaths["evidence"] / PRESSURE_JOURNAL, first_journal, h1)
            frozen_receipts[PRESSURE_JOURNAL] = qualifier.stable_file(scope.subpaths["evidence"] / PRESSURE_JOURNAL, h1, 65536)
            admission = {**original_admission, "schema": PRESSURE_SCHEMA, "pendingQuestionId": saved["questionId"], "pendingField": saved["field"],
                         **{key: recovered_first_round[key] for key in ("firstAnswerJournalSha256", "priorAdmissionSha256", "priorClaimSha256", "priorEventsSha256")}}
        else:
            supervisor = freeze_keeper(scope, h1, recovery, args, capture, lambda: verify_pending(first), before)
            keeper_stopped = True
            admission = {"schema": SCHEMA, "nonce": scope.nonce, **{key: target[key] for key in ("baseUrl", "agentId", "conversationId")},
                     "originalTurnId": TURN, "originalQuestionId": saved["questionId"], "originalField": saved["field"],
                     "priorSettledId": inspected["priorSettledId"], "promptSha256": workflow.PROMPT_SHA256,
                     "contextSha256": saved["contextSha256"], "traceSha256": TRACE_SHA, "traceBytes": TRACE_BYTES,
                     "ownerDigest": baseline["ownerDigest"], "nativeActivationSha256": saved["nativeActivationSha256"],
                     "hookSeedStateSha256": saved["hookSeedStateSha256"], "supervisor": supervisor,
                     "controller": {"pid": args.controller_pid, "birth": args.controller_birth}}
        publish(scope.subpaths["evidence"] / admission_name, admission, h1)
        frozen_receipts[admission_name] = qualifier.stable_file(scope.subpaths["evidence"] / admission_name, h1, 65536)
        h1.require(verify_pending(first, previous) == before, "pending-interview-admission-drift")
        real.emit_operator_event({"type": "pending-interview-readmitted", "sameNativeOwner": True, "sameLoginInPlace": True,
                                  "originalFailurePreserved": True, "nativeTypedSkill": True, "promptWrites": 0, "questionWrites": 0})

        child = subprocess.Popen(argv, cwd=scope.root, env=browser_env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, start_new_session=True, close_fds=True, bufsize=0)
        stderr = wrapper.BoundedCollector(child.stderr)

        def read():
            """Read a bounded machine frame; human decisions use the separate indefinite FIFO."""
            row = wire.frame(child.stdout, h1)
            failure = browser_failure_projection(row, h1, target)
            if failure is not None:
                real.emit_operator_event(failure)
                h1.require(False, "pending-interview-browser-" + failure["gate"])
            return row

        ready_keys = {"agentId", "conversationId", "originalTurnId", "originalQuestionId", "state"} | ({"pendingQuestionId"} if pressure else set())
        ready = session.expect_frame(read, h1, "pending-interview-ready", ready_keys)
        h1.require(ready["agentId"] == AGENT and ready["conversationId"] == THREAD and ready["originalTurnId"] == TURN
                   and ready["originalQuestionId"] == admission["originalQuestionId"] and session.pending_state(ready["state"], AGENT, THREAD)
                   and (not pressure or ready.get("pendingQuestionId") == saved["questionId"])
                   and ready["state"].get("latestSettledId") == admission["priorSettledId"]
                   and verify_pending(first, previous) == before, "pending-interview-browser-ready")
        wire.send(child.stdin, {"type": "pending-interview-ready-verified"}, h1)
        # the first visible question was already opened by the original native invocation; never replay it
        for index in range(start_index, 2):
            pending = session.expect_frame(read, h1, "workflow-pending", {"pending"})["pending"]
            prior = captured[-1] if captured else None
            current = verify_pending(pending, prior)
            h1.require(index != start_index or current == before, "pending-interview-first-question-drift")
            receipt = current["verified"]
            captured.append(receipt)
            wire.send(child.stdin, {"type": "workflow-pending-verified"}, h1)
            operator = session.expect_frame(read, h1, "workflow-operator", {"pending"})["pending"]
            field = receipt["field"]
            h1.require(operator == {"round": index + 1, "questionId": receipt["questionId"], "fieldId": field["id"],
                       "header": field["header"], "question": field["question"],
                       "choices": [option["label"] for option in field["options"]]} and verify_pending(pending, prior) == current,
                       "pending-interview-operator-binding")
            answer = explicit_answer(real, h1, input_stream, operator)
            h1.require(verify_pending(pending, prior) == current, "pending-interview-question-changed")
            answers.append(answer["answer"])
            wire.send(child.stdin, answer, h1)
        report = session.expect_frame(read, h1, "deep-interview-complete", {"receipt"})["receipt"]
        verify_retained_report(report, h1, pressure)
        proof = workflow.verify_interview_complete(scope, record, hooks, h1, native, baseline, captured, report, answers,
                                                   **({"recovered_first_round": recovered_first_round} if pressure else {}))
        final_trace = qualifier.stable_file(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 65536)
        verify_completed_trace(final_trace, scope, h1, workflow, qualifier, hooks)
        h1.require(verify_owner() and len(approval.operation_ids(scope, h1, wrapper)) == 2, "pending-interview-final-owner")
        wire.send(child.stdin, {"type": "deep-interview-verified"}, h1)
        terminal = read()
        verify_retained_completion(report, terminal, h1, session, target, pressure)
        h1.require(qualifier.stable_file(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 65536) == final_trace,
                   "pending-interview-final-trace-drift")
        child.stdin.close()
        h1.require(child.wait(timeout=30) == 0 and child.stdout.read(1) == b"", "pending-interview-browser-exit")
        _raw, overflow = stderr.finish()
        h1.require(not overflow, "pending-interview-browser-diagnostics")
        child = None
        stderr = None
        completed = {"schema": "rac-stock-omx-product-pending-interview-pressure-complete/v1" if pressure else "rac-stock-omx-product-pending-interview-complete/v1", "nonce": scope.nonce,
                     "agentId": AGENT, "conversationId": THREAD, "originalTurnId": TURN, "receipt": proof,
                     "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 2 - start_index, "originalFailurePreserved": True}
        if pressure:
            completed["recoveredFirstRound"] = recovered_first_round
        publish(scope.subpaths["evidence"] / completed_name, completed, h1)
        frozen_receipts[completed_name] = qualifier.stable_file(scope.subpaths["evidence"] / completed_name, h1, 65536)
        real.emit_operator_event({"type": "pending-interview-complete", "receipt": proof, "sameNativeOwner": True,
                                  "sameLoginInPlace": True, "promptWrites": 0, "questionWrites": 2 - start_index})
        return run_continuation(proof, supervisor, admission["controller"])
    except Exception as error:
        # a refusal never authorizes cancellation, replay, new login or an inferred human choice
        gate = getattr(error, "gate", None)
        if not isinstance(gate, str) or re.fullmatch(r"[a-z0-9_-]{1,120}", gate) is None:
            gate = "pending-interview-private-diagnostic"
        real.emit_operator_event({"type": "pending-interview-refused", "gate": gate, "automaticCleanup": False})
        return 1
    finally:
        # close only this browser driver and this test coordinator's input descriptor
        if child is not None:
            if not child.stdin.closed:
                child.stdin.close()
            try:
                child.wait(timeout=30)
            except subprocess.TimeoutExpired:
                child.terminate()
                child.wait(timeout=30)
            if stderr is not None:
                stderr.finish()
        if input_stream is not None:
            input_stream.close()
        if prior_input is not None:
            prior_input.close()
        if pressure_input is not None:
            pressure_input.close()


# imports remain inert for offline tests; no helper is executed by importing this module
if __name__ == "__main__":
    raise SystemExit(main())
