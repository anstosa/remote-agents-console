#!/usr/bin/env python3
"""Independently verify actual harmless one-shot approval effects in the product fixture."""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from pathlib import Path

CHOICES = ("Approve once", "Decline", "Cancel")
DECISIONS = dict(zip(CHOICES, ("grant", "deny", "cancel")))
MARKER = b"RAC_APPROVAL_QUALIFICATION\n"
CASE_ID = re.compile(r"(command|file)-([0-2])\Z")
QUESTION_ID = re.compile(r"codex-question-[a-f0-9]{32}\Z")


def digest(value):
    """Hash exact retained bytes without disclosing them."""
    return hashlib.sha256(value).hexdigest()


def encoded(value):
    """Match the canonical bounded JavaScript journal encoding."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def fixture(value, h1):
    """Accept only the six compiled-in harmless test cases."""
    match = CASE_ID.fullmatch(value) if isinstance(value, str) else None
    h1.require(match is not None, "approval-fixture")
    return match[1], int(match[2])


def file_path(scope, index, h1):
    """Require the exact generated private workspace and one sentinel basename."""
    workspace = scope.subpaths["workspace"]
    h1.require(workspace.is_dir() and workspace.resolve() == workspace
               and workspace.is_relative_to(scope.root), "approval-workspace")
    return workspace / f"qualification-approval-{index}.txt"


def prove_preview(scope, h1, pending):
    """Validate the proposed harmless effect before publishing any human decision."""
    h1.require(isinstance(pending, dict) and set(pending) in (
        {"fixtureId", "kind", "questionId", "fieldId", "choices", "preview"},
        {"fixtureId", "kind", "questionId", "fieldId", "choices", "preview", "detail"},
    ), "approval-preview")
    kind, index = fixture(pending.get("fixtureId"), h1)
    h1.require(pending.get("kind") == kind and pending.get("fieldId") == "decision"
               and pending.get("choices") == list(CHOICES)
               and isinstance(pending.get("questionId"), str)
               and QUESTION_ID.fullmatch(pending["questionId"]) is not None, "approval-preview")
    preview = pending.get("preview")
    h1.require(isinstance(preview, dict) and isinstance(preview.get("id"), str)
               and 0 < len(preview["id"]) <= 512, "approval-preview")
    # never turn a vague prose description into permission
    if kind == "command":
        h1.require(set(preview) == {"id", "command"} and preview.get("command") == "pwd"
                   and pending.get("detail") == "pwd", "approval-command-preview")
    else:
        target = file_path(scope, index, h1)
        h1.require(set(preview) == {"id", "path", "displayPath", "patch"} and preview.get("path") == str(target)
                   and preview.get("displayPath") == str(target)
                   and not os.path.lexists(target), "approval-file-before")
        patch = preview.get("patch")
        h1.require(isinstance(patch, str) and 0 < len(patch.encode()) <= 4096, "approval-file-preview")
        # stock Add diff is exact original file content; a fabricated hunk is not a native proof
        h1.require(patch.encode() == MARKER, "approval-file-preview")
    # operator sees fixed, independently validated effects, not arbitrary model text
    return {"fixtureId": pending["fixtureId"], "kind": kind, "questionId": pending["questionId"],
            "fieldId": "decision", "choices": list(CHOICES), "qualificationScenario": CHOICES[index],
            "effect": "pwd in the disposable workspace" if kind == "command" else f"create qualification-approval-{index}.txt with one fixed line RAC_APPROVAL_QUALIFICATION"}


def read_trace(scope, h1, boot_mode):
    """Read only the bounded private content-free lifecycle observer."""
    h1.require(boot_mode in {"initial", "recover"}, "approval-trace-mode")
    path = scope.subpaths["evidence"] / f"product-lifecycle-{boot_mode}.jsonl"
    h1.private_file(path)
    h1.require(path.stat().st_size <= 64 * 1024, "approval-trace-size")
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    h1.require(len(rows) <= 256 and all(isinstance(row, dict) for row in rows), "approval-trace-shape")
    return rows


def verify_native_pending(scope, h1, owner, pending, trace_before):
    """Bind the visible request and effect to an independently observed native callback."""
    kind, index = fixture(pending["fixtureId"], h1)
    rows = read_trace(scope, h1, "initial")
    h1.require(rows[:len(trace_before)] == trace_before, "approval-native-pending-frontier")
    added = rows[len(trace_before):]
    callbacks = [row for row in added if row.get("kind") == "approval"]
    h1.require(len(callbacks) == 1 and not any(row.get("kind") == "turn" for row in added), "approval-native-pending")
    observed = callbacks[0]
    method = "item/commandExecution/requestApproval" if kind == "command" else "item/fileChange/requestApproval"
    h1.require(set(observed) == {"kind", "threadId", "turnId", "itemId", "requestId", "questionId", "method", "preview"}
               and observed.get("threadId") == owner["threadId"] and observed.get("turnId") != owner.get("turnId")
               and isinstance(observed.get("turnId"), str) and len(observed["turnId"]) <= 256
               and observed.get("itemId") == pending["preview"]["id"] and observed.get("questionId") == pending["questionId"]
               and observed.get("method") == method and all(row.get("threadId") == owner["threadId"]
               and row.get("turnId") == observed["turnId"] for row in added), "approval-native-pending-identity")
    request_id = observed["requestId"]
    h1.require(type(request_id) is int and abs(request_id) <= 2**53 - 1
               or isinstance(request_id, str) and 0 < len(request_id) <= 256, "approval-native-request-id")
    preview = observed.get("preview")
    h1.require(isinstance(preview, dict), "approval-native-preview")
    if kind == "command":
        h1.require(preview == {"kind": "command", "commandDigest": digest(b"pwd"),
                              "cwdDigest": digest(str(scope.subpaths["workspace"]).encode())},
                   "approval-native-command-preview")
    else:
        target = file_path(scope, index, h1)
        h1.require(set(preview) == {"kind", "changeKind", "pathDigest", "patchDigest"} and preview.get("kind") == "file"
                   and preview.get("changeKind") == "add"
                   and preview.get("pathDigest") == digest(pending["preview"]["displayPath"].encode())
                   and preview.get("patchDigest") == digest(pending["preview"]["patch"].encode()),
                   "approval-native-file-preview")
    return observed


def verify_approval_receipt(scope, h1, wrapper, owner, hooks, native_proof, pending, decision, browser, native_pending, boot_mode="initial"):
    """Correlate operator response, durable operation, actual turn and filesystem effect."""
    kind, index = fixture(pending["fixtureId"], h1)
    h1.require(decision in CHOICES, "approval-explicit-scenario")
    h1.require(isinstance(browser, dict) and browser.get("fixtureId") == pending["fixtureId"]
               and browser.get("questionId") == pending["questionId"] and browser.get("decision") == decision
               and browser.get("preview") == pending["preview"] and all(browser.get(key) is True for key in
               ("permissionRendered", "noDefaultChoice", "explicitUiDecision", "sameRequestAfterBrowserRestore"))
               and browser.get("itemState") == ("done" if decision == "Approve once" else "failed"), "approval-browser-receipt")
    path = scope.root / "rac/.data/native-question-answers/journal.json"
    h1.private_file(path)
    journal = wrapper.read_limited_json(path, 512 * 1024)
    h1.require(journal.get("version") == 2 and isinstance(journal.get("operations"), list), "approval-journal")
    method = "item/commandExecution/requestApproval" if kind == "command" else "item/fileChange/requestApproval"
    # bind the actual item displayed before response to exactly one resolved journal operation
    matches = [op for op in journal["operations"] if isinstance(op, dict)
               and isinstance(op.get("identity"), dict) and op["identity"].get("itemId") == pending["preview"]["id"]
               and op["identity"].get("threadId") == owner["threadId"] and op["identity"].get("method") == method]
    h1.require(len(matches) == 1, "approval-journal-identity")
    op = matches[0]
    identity = op["identity"]
    h1.require(op.get("state") == "resolved" and "answer" not in op and op.get("permissionDecision") == DECISIONS[decision]
               and identity.get("kind") == "omx" and identity.get("requestKind") == "permission"
               and identity.get("questionIds") == ["decision"] and identity.get("holderChildIdentity") ==
               {"pid": owner["wrapper"]["pid"], "startTime": owner["wrapper"]["startTime"]}
               and identity.get("processLaunchGeneration") == native_proof.get("processLaunchGeneration")
               and identity.get("processProof") == native_proof.get("processProofId"), "approval-journal-resolution")
    request_key = digest(encoded(identity))
    answer_digest = digest(encoded({"answer": {"decision": {"answers": [decision]}}, "permissionDecision": DECISIONS[decision]}))
    h1.require(op.get("requestKey") == request_key and op.get("answerDigest") == answer_digest
               and op.get("id") == digest(encoded([request_key, answer_digest])), "approval-journal-digest")
    h1.require(identity.get("turnId") == native_pending.get("turnId") and identity.get("requestId") == native_pending.get("requestId")
               and identity.get("itemId") == native_pending.get("itemId") and identity.get("method") == native_pending.get("method"), "approval-native-request-binding")
    turn_id = identity.get("turnId")
    h1.require(isinstance(turn_id, str) and turn_id != owner.get("turnId"), "approval-turn")
    rows = [row for row in read_trace(scope, h1, boot_mode)
            if row.get("threadId") == owner["threadId"] and row.get("turnId") == turn_id]
    status = "interrupted" if decision == "Cancel" else "completed"
    h1.require([row for row in rows if row.get("kind") == "turn"] ==
               [{"kind": "turn", "threadId": owner["threadId"], "turnId": turn_id,
                 "status": status, "errorAbsent": True}], "approval-native-terminal")
    source = [row for row in hooks if row.get("eventName") == "userPromptSubmit" and row.get("source") == "plugin"]
    h1.require(len(source) == 1, "approval-hook-review")
    events = [row for row in rows if row.get("kind") == "hook" and row.get("event") == "userPromptSubmit"]
    source_digest = digest(str(source[0]["sourcePath"]).replace("<private>", str(scope.root)).encode())
    h1.require(len(events) == 2 and [row.get("phase") for row in events] == ["started", "completed"]
               and [row.get("status") for row in events] == ["running", "completed"]
               and events[0].get("runId") == events[1].get("runId")
               and all(row.get("sourcePathDigest") == source_digest and row.get("displayOrder") == source[0]["displayOrder"] for row in events), "approval-native-hook")
    # verify the exact file effect or non-effect independently of the browser and model
    if kind == "file":
        target = file_path(scope, index, h1)
        if decision == "Approve once":
            item = target.lstat()
            h1.require(stat.S_ISREG(item.st_mode) and item.st_uid == os.getuid() and item.st_nlink == 1
                       and target.resolve() == target and item.st_size == len(MARKER)
                       and target.read_bytes() == MARKER, "approval-file-effect")
        else:
            h1.require(not os.path.lexists(target), "approval-file-non-effect")
    return {"fixtureId": pending["fixtureId"], "kind": kind, "decision": decision,
            "journalResolved": True, "genuineUserPromptSubmit": True, "nativeTerminal": status,
            "explicitUiDecision": True, "effectVerified": True, "browserRestored": True,
            "scenarioMatched": decision == CHOICES[index], "passed": decision == CHOICES[index],
            "requestKeySha256": request_key, "answerDigest": answer_digest, "operationSha256": op["id"]}


def operation_ids(scope, h1, wrapper):
    """Snapshot only operation identities for the private approval journal."""
    path = scope.root / "rac/.data/native-question-answers/journal.json"
    if not path.exists():
        return []
    h1.private_file(path)
    journal = wrapper.read_limited_json(path, 512 * 1024)
    operations = journal.get("operations")
    h1.require(journal.get("version") == 2 and isinstance(operations, list)
               and all(isinstance(row, dict) and isinstance(row.get("id"), str)
                       for row in operations), "approval-operation-baseline")
    return [row["id"] for row in operations]


def verify_missing_approval(scope, h1, wrapper, owner, fixture_id, trace_before, journal_before):
    """Classify a proved settled no-callback turn without pretending approval passed."""
    kind, index = fixture(fixture_id, h1)
    trace = read_trace(scope, h1, "initial")
    h1.require(isinstance(trace_before, list) and trace[:len(trace_before)] == trace_before, "approval-unavailable-trace")
    added = trace[len(trace_before):]
    terminals = [row for row in added if row.get("kind") == "turn"]
    h1.require(len(terminals) == 1 and terminals[0].get("threadId") == owner["threadId"]
               and terminals[0].get("status") == "completed" and terminals[0].get("errorAbsent") is True
               and all(row.get("threadId") == owner["threadId"]
                       and row.get("turnId") == terminals[0].get("turnId") for row in added), "approval-unavailable-terminal")
    h1.require(operation_ids(scope, h1, wrapper) == journal_before, "approval-unavailable-journal")
    # a missing file callback must not silently apply the proposed write
    if kind == "file":
        h1.require(not os.path.lexists(file_path(scope, index, h1)), "approval-unavailable-file-effect")
    return {"fixtureId": fixture_id, "kind": kind, "status": "no-operator-visible-approval",
            "nativeCallbackObserved": any(row.get("kind") == "approval" for row in added),
            "nativeTerminal": "completed", "approvalJournalUnchanged": True, "passed": False}
