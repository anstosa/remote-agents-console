#!/usr/bin/env python3
"""Verify one actual product native question without retaining raw payloads."""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Mapping, Sequence

MAX_TRACE_BYTES = 64 * 1024
MAX_TRACE_ROWS = 256
ALLOWED_LABELS = frozenset({"Alpha", "Beta"})


def exact_json(value: Any) -> bytes:
    """Match the product's JSON.stringify digest for the bounded ordered fields."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def digest(value: bytes) -> str:
    """Return the fixed content identity without the original bytes."""
    return hashlib.sha256(value).hexdigest()


def bounded_identifier(value: Any, maximum: int) -> bool:
    """Require one nonempty bounded native identifier with no control characters."""
    return isinstance(value, str) and 0 < len(value.encode()) <= maximum and re.search(r"[\x00-\x1f\x7f]", value) is None


def verify_question_receipt(scope, h1, wrapper, owner: Mapping[str, Any], hooks: Sequence[Mapping[str, Any]], answer: str, browser: Mapping[str, Any], native_proof: Mapping[str, Any], question_id: str) -> dict[str, Any]:
    """Cross-check one resolved journal operation, owner and actual native lifecycle receipts."""
    h1.require(answer in ALLOWED_LABELS, "question-explicit-answer")
    h1.require(browser.get("renderedQuestion") is True and browser.get("noDefaultChoice") is True and browser.get("explicitUiAnswer") is True and browser.get("answerReadback") is True and browser.get("answerSha256") == digest(answer.encode()), "question-browser-receipt")
    journal_path = scope.root / "rac/.data/native-question-answers/journal.json"
    h1.private_file(journal_path)
    journal = wrapper.read_limited_json(journal_path, 512 * 1024)
    operations = journal.get("operations")
    h1.require(journal.get("version") == 2 and isinstance(operations, list) and len(operations) == 1, "question-journal")
    operation = operations[0]
    h1.require(isinstance(operation, dict) and operation.get("state") == "resolved" and "answer" not in operation and "permissionDecision" not in operation, "question-journal-resolution")
    identity = operation.get("identity")
    h1.require(isinstance(identity, dict) and identity.get("kind") == "omx" and identity.get("requestKind") == "question" and identity.get("method") == "item/tool/requestUserInput", "question-native-identity")
    h1.require(set(identity) == {"kind", "requestKind", "processLaunchGeneration", "processProof", "holderChildIdentity", "threadId", "turnId", "method", "requestId", "itemId", "questionIds"}, "question-native-identity")
    h1.require(all(bounded_identifier(identity.get(key), 256) for key in ("threadId", "turnId", "itemId")) and bounded_identifier(identity.get("processLaunchGeneration"), 512) and bounded_identifier(identity.get("processProof"), 1024), "question-native-identity")
    request_id = identity.get("requestId")
    h1.require(type(request_id) is int and abs(request_id) <= 2**53 - 1 or bounded_identifier(request_id, 256), "question-native-identity")
    h1.require(native_proof.get("kind") == "omx" and native_proof.get("processLaunchGeneration") == identity["processLaunchGeneration"] and native_proof.get("processProofId") == identity["processProof"], "question-native-proof")
    h1.require(identity.get("threadId") == owner.get("threadId") and identity.get("questionIds") == ["label"], "question-native-identity")
    h1.require(identity.get("holderChildIdentity") == {"pid": owner["wrapper"]["pid"], "startTime": owner["wrapper"]["startTime"]}, "question-owner-binding")
    turn_id = identity.get("turnId")
    h1.require(isinstance(turn_id, str) and 0 < len(turn_id) <= 256 and turn_id != owner.get("turnId"), "question-turn-binding")
    # native-answer-journal.ts binds the canonical answer inside its authority envelope
    answer_digest = digest(exact_json({"answer": {"label": {"answers": [answer]}}}))
    request_key = digest(exact_json(identity))
    # separate the three independently derived identities without retaining their private values
    h1.require(operation.get("answerDigest") == answer_digest, "question-journal-answer-digest")
    h1.require(operation.get("requestKey") == request_key, "question-journal-request-digest")
    h1.require(operation.get("id") == digest(exact_json([request_key, answer_digest])), "question-journal-operation-digest")
    # recompute RAC's actual visible question id from the blocking upstream payload and durable identity
    field = browser.get("field")
    h1.require(isinstance(field, dict) and set(field) == {"id", "header", "question", "isOther", "isSecret", "options"} and field.get("id") == "label" and field.get("header") == "Qualification" and bounded_identifier(field.get("question"), 8192) and type(field.get("isOther")) is bool and field.get("isSecret") is False, "question-visible-identity")
    options = field.get("options")
    h1.require(isinstance(options, list) and len(options) == 2 and all(isinstance(option, dict) and set(option) == {"label", "description"} and option.get("label") in ALLOWED_LABELS and isinstance(option.get("description"), str) and len(option["description"]) <= 4096 for option in options) and {option["label"] for option in options} == ALLOWED_LABELS, "question-visible-identity")
    native = {"threadId": identity["threadId"], "turnId": turn_id, "itemId": identity["itemId"], "isBlocking": True, "questions": [{"id": field["id"], "header": field["header"], "question": field["question"], "isOther": field["isOther"], "isSecret": field["isSecret"], "options": [{"label": option["label"], "description": option["description"]} for option in options]}]}
    visible_id = "codex-question-" + digest(exact_json([identity["threadId"], turn_id, identity["itemId"], "number" if type(request_id) is int else "string", request_id, native]))[:32]
    h1.require(visible_id == browser.get("questionId") == question_id, "question-visible-identity")
    trace_path = scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl"
    h1.private_file(trace_path)
    h1.require(trace_path.stat().st_size <= MAX_TRACE_BYTES, "question-lifecycle-size")
    rows = []
    # only bounded projections emitted by the selected native client are accepted
    for line in trace_path.read_text().splitlines():
        h1.require(len(rows) < MAX_TRACE_ROWS, "question-lifecycle-size")
        row = json.loads(line)
        h1.require(isinstance(row, dict), "question-lifecycle-shape")
        rows.append(row)
    h1.require(all(row.get("threadId") == identity["threadId"] and row.get("turnId") == turn_id for row in rows), "question-lifecycle-binding")
    for event in ("userPromptSubmit", "stop"):
        approved = [row for row in hooks if row.get("eventName") == event and row.get("source") == "plugin"]
        h1.require(len(approved) == 1, "question-hook-review")
        expected = approved[0]
        observed = [row for row in rows if row.get("kind") == "hook" and row.get("event") == event]
        h1.require(len(observed) == 2 and [row.get("phase") for row in observed] == ["started", "completed"], "question-hook-lifecycle")
        started, completed = observed
        h1.require(started.get("runId") == completed.get("runId") and isinstance(started.get("runId"), str) and started.get("status") == "running" and completed.get("status") == "completed", "question-hook-lifecycle")
        source_digest = digest(str(expected["sourcePath"]).replace("<private>", str(scope.root)).encode())
        h1.require(all(row.get("sourcePathDigest") == source_digest and row.get("displayOrder") == expected["displayOrder"] for row in observed), "question-hook-identity")
    terminals = [row for row in rows if row.get("kind") == "turn"]
    h1.require(terminals == [{"kind": "turn", "threadId": identity["threadId"], "turnId": turn_id, "status": "completed", "errorAbsent": True}], "question-terminal-turn")
    return {"renderedQuestion": True, "nativeQuestionObserved": True, "noDefaultChoice": True, "explicitUiAnswer": True, "operatorAnswers": 1, "journalState": "resolved", "nativeTurnStatus": "completed", "genuineUserPromptSubmit": True, "genuineStop": True, "requestIdSha256": digest(str(identity["requestId"]).encode()), "turnIdSha256": digest(turn_id.encode()), "answerDigest": answer_digest, "promptSha256": browser["promptSha256"]}
