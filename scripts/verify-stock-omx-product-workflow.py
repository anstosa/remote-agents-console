#!/usr/bin/env python3
"""Read-only independent qualifier for the exact private stock OMX interview."""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat

PROMPT_SHA256 = "24f0924176637c3ef8d3dc825878ddaa6ed000b1e72bb88e6e03f42e786eda96"
CHOICES = (("marker", "Workflow marker", frozenset({"Alpha", "Beta"})),
           ("validation", "Marker validation", frozenset({"Exact", "Ignore case"})))
SLUG = "qualification-marker-native-runtime"
UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"
IDENTITY_KEYS = frozenset({"kind", "requestKind", "processLaunchGeneration", "processProof",
                           "holderChildIdentity", "threadId", "turnId", "method", "requestId",
                           "itemId", "questionIds"})


def digest(value):
    """Digest private evidence without retaining its contents."""
    return hashlib.sha256(value).hexdigest()


def exact_json(value):
    """Preserve native JSON.stringify field ordering."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def bounded(value, limit):
    """Require bounded, nonempty identifiers."""
    return isinstance(value, str) and 0 < len(value.encode()) <= limit and not re.search(r"[\x00-\x1f\x7f]", value)


def canonical_under(path, root, h1):
    """Require a canonical path beneath the independently proven fixture."""
    h1.require(path.is_relative_to(root) and path != root and root.resolve(strict=True) == root
               and path.resolve(strict=True) == path, "workflow-artifact-scope")


def artifact_bytes(path, root, h1, limit=256 * 1024):
    """Read a bounded stable owner regular file without following links."""
    canonical_under(path, root, h1)
    before = path.lstat()
    h1.require(stat.S_ISREG(before.st_mode) and before.st_uid == os.getuid() and before.st_nlink == 1
               and before.st_mode & 0o022 == 0 and before.st_size <= limit, "workflow-artifact-file")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
        opened = os.fstat(stream.fileno())
        h1.require((opened.st_dev, opened.st_ino, opened.st_size) == (before.st_dev, before.st_ino, before.st_size),
                   "workflow-artifact-race")
        result = stream.read(limit + 1)
        h1.require(len(result) == before.st_size and len(result) <= limit, "workflow-artifact-size")
        after = os.fstat(stream.fileno())
    current = path.lstat()
    h1.require((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) ==
               (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) ==
               (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns),
               "workflow-artifact-race")
    return result


def read_json(path, root, h1, limit=256 * 1024):
    """Decode a bounded exact mode or journal object."""
    value = json.loads(artifact_bytes(path, root, h1, limit))
    h1.require(isinstance(value, dict), "workflow-artifact-json")
    return value


def state_scope(scope, record, h1):
    """Bind state to the independently proved selected OMX owner only."""
    root_id, owner = record.get("rootId"), record.get("owner")
    h1.require(isinstance(root_id, str) and re.fullmatch(rf"root-{UUID}", root_id) is not None
               and record.get("phase") == "committed" and isinstance(owner, dict)
               and record.get("threadId") == owner.get("threadId"), "workflow-owner")
    base = scope.root / "rac/.data/structured/stock-omx-conversations/stock-omx-roots" / root_id
    h1.require(record.get("rootPath") == str(base), "workflow-owner-root")
    canonical_under(base, scope.root, h1)
    thread = owner["threadId"]
    h1.require(isinstance(thread, str) and re.fullmatch(UUID, thread), "workflow-owner-thread")
    # stock prompt provenance resolves the native thread alias to the wrapper's internal session
    session = owner.get("ownerId")
    h1.require(isinstance(session, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,160}", session)
               and session not in (".", ".."), "workflow-owner-session")
    state_root = base / ".omx/state"
    pointer = read_json(state_root / "session.json", scope.root, h1)
    h1.require(pointer.get("session_id") == session and pointer.get("native_session_id") == thread
               and pointer.get("launch_lineage_token") == owner.get("lineageToken"), "workflow-session-pointer")
    state = state_root / "sessions" / session
    if state.exists():
        canonical_under(state, scope.root, h1)
    return base, state, owner


def trace_rows(scope, h1):
    """Read actual controller traces without copying or relabeling recovered events."""
    evidence = scope.subpaths["evidence"]
    paths = [evidence / "product-lifecycle-initial.jsonl"]
    recovered = evidence / "product-lifecycle-recover.jsonl"
    # a second trace requires the real closed and recovered controller identities
    if recovered.exists():
        h1.require(paths[0].is_file(), "workflow-initial-trace-missing")
        initial, closed, ready = [read_json(evidence / name, scope.root, h1)
                                  for name in ("product-ready-initial.json", "product-closed-initial.json", "product-ready-recover.json")]
        h1.require(initial.get("nonce") == closed.get("nonce") == ready.get("nonce") == scope.nonce
                   and closed.get("closed") is True and closed.get("remainingAgentRecords") == 1
                   and closed.get("qualificationCleanupComplete") is False
                   and closed.get("instanceId") == initial.get("instanceId")
                   and closed.get("bootId") == initial.get("bootId")
                   and ready.get("bootMode") == "recover" and ready.get("persistedAgentCount") == 1
                   and ready.get("instanceId") != initial.get("instanceId")
                   and ready.get("bootId") != initial.get("bootId")
                   and all(ready.get(key) == initial.get(key) for key in
                           ("namespaces", "compiledCheckout", "tmuxSocket", "workspace", "home", "codexHome")),
                   "workflow-recovered-controller")
        paths.append(recovered)
    rows = []
    # trace boundaries remain separate on disk and are only concatenated in memory
    for path in paths:
        if not path.exists():
            continue
        h1.private_file(path)
        lines = artifact_bytes(path, scope.root, h1, 64 * 1024).splitlines()
        h1.require(len(lines) <= 256, "workflow-lifecycle-size")
        rows.extend(json.loads(line) for line in lines)
    h1.require(all(isinstance(row, dict) for row in rows), "workflow-lifecycle-shape")
    return rows


def artifact_paths(scope, base, name, pattern, h1):
    """Find at most one fixed artifact in either permissible private root."""
    paths = []
    for root in (scope.subpaths["workspace"], base):
        directory = root / ".omx" / name
        if directory.exists():
            canonical_under(directory, scope.root, h1)
            matches = list(directory.glob(pattern))
            h1.require(len(matches) <= 1, "workflow-artifact-duplicate")
            paths.extend(matches)
    h1.require(len(paths) <= 1, "workflow-artifact-duplicate")
    return paths


def capture_workflow_baseline(scope, record, h1):
    """Freeze the owner and require absent preexisting interview artifacts."""
    base, state, owner = state_scope(scope, record, h1)
    h1.require(not (state / "deep-interview-state.json").exists(), "workflow-preexisting-mode")
    for folder, filename in (("context", f"{SLUG}-*.md"), ("interviews", f"{SLUG}-*.md"),
                             ("specs", f"deep-interview-{SLUG}.md")):
        h1.require(not artifact_paths(scope, base, folder, filename, h1), "workflow-preexisting-artifact")
    h1.require(not (scope.subpaths["workspace"] / "qualification.txt").exists(), "workflow-preexisting-effect")
    return {"ownerDigest": h1.digest_json(owner), "traceCount": len(trace_rows(scope, h1))}


def validate_field(field, index, h1):
    """Require exactly the fixed non-secret native question and actual options."""
    field_id, header, choices = CHOICES[index]
    h1.require(isinstance(field, dict) and set(field) == {"id", "header", "question", "isOther", "isSecret", "options"}
               and field.get("id") == field_id and field.get("header") == header
               and field.get("isSecret") is False and type(field.get("isOther")) is bool
               and bounded(field.get("question"), 512), "workflow-field")
    options = field.get("options")
    h1.require(isinstance(options, list) and len(options) == 2
               and all(isinstance(option, dict) and set(option) == {"label", "description"}
                       and option["label"] in choices and isinstance(option["description"], str)
                       and len(option["description"].encode()) <= 4096 for option in options)
               and {option["label"] for option in options} == choices, "workflow-options")


def phase_hooks(rows, scope, hooks, thread, turn, h1, complete):
    """Prove exact plugin UserPromptSubmit and terminal Stop in the selected turn."""
    selected = [row for row in rows if row.get("threadId") == thread and row.get("turnId") == turn]
    for event in ("userPromptSubmit", "stop") if complete else ("userPromptSubmit",):
        reviewed = [hook for hook in hooks if hook.get("eventName") == event and hook.get("source") == "plugin"]
        h1.require(len(reviewed) == 1, "workflow-hook-review")
        expected = reviewed[0]
        observed = [row for row in selected if row.get("kind") == "hook" and row.get("event") == event]
        h1.require(len(observed) == 2 and [row.get("phase") for row in observed] == ["started", "completed"]
                   and observed[0].get("runId") == observed[1].get("runId") and bounded(observed[0].get("runId"), 256)
                   and [row.get("status") for row in observed] == ["running", "completed"], "workflow-hook-run")
        source = digest(str(expected["sourcePath"]).replace("<private>", str(scope.root)).encode())
        h1.require(all(row.get("sourcePathDigest") == source and row.get("displayOrder") == expected["displayOrder"]
                       for row in observed), "workflow-hook-identity")
    terminal = [row for row in selected if row.get("kind") == "turn"]
    h1.require(terminal == ([{"kind": "turn", "threadId": thread, "turnId": turn,
                             "status": "completed", "errorAbsent": True}] if complete else []),
               "workflow-terminal-turn")


def exact_context(scope, base, mode, h1):
    """Read the genuine context snapshot named by state."""
    paths = artifact_paths(scope, base, "context", f"{SLUG}-*.md", h1)
    h1.require(len(paths) == 1 and re.fullmatch(rf"{SLUG}-\d{{8}}T\d{{6}}Z\.md", paths[0].name),
               "workflow-context-path")
    path = paths[0]
    h1.require(mode.get("context_snapshot_path") in {str(path), f".omx/context/{path.name}"}, "workflow-context-reference")
    raw = artifact_bytes(path, scope.root, h1)
    # the stock skill binds the slug in the filename and state reference, not repeated body prose
    try:
        text = raw.decode("utf-8").casefold()
    except UnicodeDecodeError:
        text = ""
    subject = (r"\bqualification[.]txt\b", r"\balpha\b", r"\bbeta\b",
               r"\bnewline\b|\bnew\s+line\b|\\n",
               r"\bcase[\s-]+sensitiv(?:e|ity)\b|\bignore\s+case\b|\bdifferently\s+cased\b")
    h1.require(bool(text.strip()) and all(re.search(pattern, text) is not None for pattern in subject),
               "workflow-context-content")
    return digest(raw)


def verify_interview_mode(mode, owner, session, turn, h1):
    """Distinguish genuine hook ownership from the skill's subsequent interview initialization."""
    h1.require(mode.get("mode") == "deep-interview" and mode.get("active") is True
               and mode.get("session_id") == session and mode.get("thread_id") == owner["threadId"] and mode.get("turn_id") == turn
               and mode.get("owner_codex_session_id") == owner["threadId"], "workflow-mode-activation")
    h1.require(mode.get("profile") == "quick" and mode.get("threshold") == 0.30
               and mode.get("max_rounds") == 5, "workflow-round-initialization")


def verify_workflow_pending(scope, record, hooks, h1, baseline, pending, previous=None):
    """Observe genuine hook-owned activation before permitting operator response."""
    base, state, owner = state_scope(scope, record, h1)
    index = 0 if previous is None else 1
    h1.require(baseline["ownerDigest"] == h1.digest_json(owner) and pending.get("round") == index + 1
               and bounded(pending.get("questionId"), 4096), "workflow-pending-identity")
    validate_field(pending.get("field"), index, h1)
    skill = read_json(state / "skill-active-state.json", scope.root, h1)
    mode = read_json(state / "deep-interview-state.json", scope.root, h1)
    thread, session, turn = owner["threadId"], owner["ownerId"], skill.get("turn_id")
    h1.require(skill.get("skill") == "deep-interview" and skill.get("keyword") == "$deep-interview"
               and skill.get("source") == "keyword-detector" and skill.get("active") is True
               and skill.get("initialized_mode") == "deep-interview"
               and skill.get("initialized_state_path") == f".omx/state/sessions/{session}/deep-interview-state.json"
               and skill.get("session_id") == session and skill.get("thread_id") == thread
               and skill.get("owner_codex_session_id") == thread
               and bounded(turn, 256) and turn != owner.get("turnId"), "workflow-skill-activation")
    verify_interview_mode(mode, owner, session, turn, h1)
    rounds = mode.get("rounds")
    h1.require(isinstance(rounds, list) and len(rounds) == index, "workflow-round-order")
    context = exact_context(scope, base, mode, h1)
    if previous is not None:
        h1.require(previous["turnId"] == turn and previous["questionId"] != pending["questionId"]
                   and previous["contextSha256"] == context, "workflow-round-continuity")
    rows = trace_rows(scope, h1)
    h1.require(len(rows) > baseline["traceCount"], "workflow-lifecycle-new")
    phase_hooks(rows[baseline["traceCount"]:], scope, hooks, thread, turn, h1, False)
    native_activation = persisted_prompt(scope, owner, h1)
    # the parent keeps these exact field values private and retains only digests
    return {"turnId": turn, "questionId": pending["questionId"], "field": pending["field"],
            "contextSha256": context, "nativeActivationSha256": native_activation,
            "hookSeedStateSha256": digest(exact_json(skill))}


def resolve_question_blocking(identity, field, visible, h1):
    """Recover the native boolean from its exact callback identity without assuming a default."""
    request_id = identity.get("requestId")
    h1.require(type(request_id) is int and abs(request_id) <= 2**53 - 1 or bounded(request_id, 256),
               "workflow-request-id")
    matches = []
    # the full visible id must uniquely bind one of the two valid RPC boolean values
    for blocking in (False, True):
        native = {"threadId": identity["threadId"], "turnId": identity["turnId"], "itemId": identity["itemId"],
                  "isBlocking": blocking, "questions": [{"id": field["id"], "header": field["header"],
                  "question": field["question"], "isOther": field["isOther"], "isSecret": field["isSecret"],
                  "options": [{"label": option["label"], "description": option["description"]}
                              for option in field["options"]]}]}
        candidate = "codex-question-" + digest(exact_json([identity["threadId"], identity["turnId"],
            identity["itemId"], "number" if type(request_id) is int else "string", request_id, native]))[:32]
        if candidate == visible:
            matches.append(blocking)
    h1.require(len(matches) == 1, "workflow-question-id")
    return matches[0]


def verify_journal_round(operation, owner, native_proof, turn, captured, submitted, index, h1):
    """Require the current renderer's exact explicit response before verifying native application."""
    field = submitted.get("field")
    validate_field(field, index, h1)
    h1.require(submitted.get("questionId") == captured["questionId"] and field == captured["field"]
               and all(submitted.get(key) is True for key in ("renderedQuestion", "noDefaultChoice", "explicitUiAnswer"))
               and submitted.get("answer") in CHOICES[index][2]
               and submitted.get("answerSha256") == digest(submitted["answer"].encode()), "workflow-browser-answer")
    return verify_native_journal_round(operation, owner, native_proof, turn, captured, submitted["answer"], index, h1)


def verify_native_journal_round(operation, owner, native_proof, turn, captured, answer, index, h1):
    """Bind a resolved native answer without inventing renderer observations during recovery."""
    identity, field = operation.get("identity"), captured.get("field")
    validate_field(field, index, h1)
    h1.require(answer in CHOICES[index][2] and bounded(captured.get("questionId"), 256), "workflow-native-answer")
    h1.require(operation.get("state") == "resolved" and "answer" not in operation and "permissionDecision" not in operation
               and isinstance(identity, dict) and set(identity) == IDENTITY_KEYS
               and identity.get("kind") == "omx" and identity.get("requestKind") == "question"
               and identity.get("method") == "item/tool/requestUserInput"
               and identity.get("threadId") == owner["threadId"] and identity.get("turnId") == turn
               and bounded(identity.get("itemId"), 256) and identity.get("questionIds") == [field["id"]]
               and identity.get("processLaunchGeneration") == native_proof.get("processLaunchGeneration")
               and identity.get("processProof") == native_proof.get("processProofId")
               and identity.get("holderChildIdentity") == {"pid": owner["wrapper"]["pid"], "startTime": owner["wrapper"]["startTime"]},
               "workflow-journal-binding")
    request_id = identity.get("requestId")
    h1.require(type(request_id) is int and abs(request_id) <= 2**53 - 1 or bounded(request_id, 256), "workflow-request-id")
    answer_digest = digest(exact_json({"answer": {field["id"]: {"answers": [answer]}}}))
    key = digest(exact_json(identity))
    h1.require(operation.get("answerDigest") == answer_digest and operation.get("requestKey") == key
               and operation.get("id") == digest(exact_json([key, answer_digest])), "workflow-journal-digest")
    resolve_question_blocking(identity, field, captured["questionId"], h1)
    return {"requestIdSha256": digest(str(request_id).encode()), "answerDigest": answer_digest, "requestKey": key}


def persisted_prompt(scope, owner, h1):
    """Verify exactly one literal workflow activation in the selected native rollout."""
    candidates = list((scope.subpaths["codexHome"] / "sessions").rglob(f"rollout-*-{owner['threadId']}.jsonl"))
    h1.require(len(candidates) == 1, "workflow-rollout")
    raw = artifact_bytes(candidates[0], scope.root, h1, 8 * 1024 * 1024)
    invocations, activations = [], []
    # the pinned Codex hook runtime records additional context as a developer message
    # after the user prompt and before the model response, never as assistant prose
    initialized_path = f".omx/state/sessions/{owner['ownerId']}/deep-interview-state.json"
    for index, line in enumerate(raw.splitlines()):
        row = json.loads(line)
        payload = row.get("payload")
        if row.get("type") != "response_item" or not isinstance(payload, dict) or payload.get("type") != "message":
            continue
        content = payload.get("content")
        if not isinstance(content, list):
            continue
        text = "\n".join(value["text"] for value in content if isinstance(value, dict) and isinstance(value.get("text"), str))
        if payload.get("role") == "user" and digest(text.encode()) == PROMPT_SHA256:
            invocations.append(index)
        if payload.get("role") == "developer" and 'OMX native UserPromptSubmit detected workflow keyword "$deep-interview" -> deep-interview.' in text and f"skill: deep-interview activated and initial state initialized at {initialized_path}" in text:
            activations.append((index, digest(text.encode())))
    h1.require(len(invocations) == 1 and len(activations) == 1 and invocations[0] < activations[0][0], "workflow-native-input")
    return activations[0][1]


def verify_recovered_first_round(scope, owner, native_proof, turn, captured, recovered, operation, answer, h1):
    """Verify prior native application separately from current renderer observations."""
    hashes = {"priorAdmissionSha256", "priorClaimSha256", "priorEventsSha256", "modelCallSha256",
              "nativeToolOutputSha256", "firstAnswerJournalSha256"}
    h1.require(isinstance(recovered, dict) and set(recovered) == hashes | {"questionId", "field", "answer", "provenance"}
               and recovered.get("provenance") == "recovered-prior-native-ui-round"
               and recovered.get("questionId") == captured["questionId"] and recovered.get("field") == captured["field"]
               and recovered.get("answer") == answer == "Alpha"
               and all(isinstance(recovered.get(key), str) and re.fullmatch(r"[a-f0-9]{64}", recovered[key]) for key in hashes),
               "workflow-recovered-round-binding")
    evidence = scope.subpaths["evidence"]
    files = (("priorAdmissionSha256", "product-pending-interview-admission.json"),
             ("priorClaimSha256", "product-pending-interview-claimed.json"),
             ("priorEventsSha256", "product-pending-interview-events.jsonl"),
             ("firstAnswerJournalSha256", "product-pending-interview-pressure-first-journal.json"))
    raw = {}
    # preserve distinct source-owned evidence and never relabel it as a new browser receipt
    for key, name in files:
        raw[key] = artifact_bytes(evidence / name, scope.root, h1, 65536)
        h1.require(digest(raw[key]) == recovered[key], "workflow-recovered-round-evidence")
    admission, claim = json.loads(raw["priorAdmissionSha256"]), json.loads(raw["priorClaimSha256"])
    h1.require(isinstance(admission, dict) and isinstance(claim, dict)
               and admission.get("schema") == "rac-stock-omx-product-pending-interview-admission/v1"
               and admission.get("nonce") == scope.nonce and bounded(admission.get("agentId"), 256)
               and admission.get("conversationId") == owner["threadId"] and admission.get("originalTurnId") == turn
               and admission.get("originalQuestionId") == captured["questionId"] and admission.get("originalField") == captured["field"]
               and admission.get("ownerDigest") == h1.digest_json(owner) and admission.get("promptSha256") == PROMPT_SHA256
               and claim.get("schema") == "rac-stock-omx-product-pending-interview-claim/v1"
               and claim.get("nonce") == admission.get("nonce") and claim.get("agentId") == admission.get("agentId")
               and claim.get("conversationId") == owner["threadId"] and claim.get("originalFailurePreserved") is True
               and isinstance(claim.get("frontier"), dict)
               and claim["frontier"].get("verified") == captured
               and claim["frontier"].get("modelCallSha256") == recovered["modelCallSha256"],
               "workflow-recovered-round-admission")
    field = captured["field"]
    validate_field(field, 0, h1)
    # require the actual readmission and question event followed by the exact previous verifier refusal
    events = [json.loads(line) for line in raw["priorEventsSha256"].splitlines()]
    h1.require(events == [
        {"type": "pending-interview-readmitted", "sameNativeOwner": True, "sameLoginInPlace": True,
         "originalFailurePreserved": True, "nativeTypedSkill": True, "promptWrites": 0, "questionWrites": 0},
        {"schema": "rac-stock-omx-product-extended/v1", "type": "operator-input-required", "round": 1,
         "questionId": captured["questionId"], "fieldId": field["id"], "header": field["header"],
         "question": field["question"], "choices": [option["label"] for option in field["options"]]},
        {"type": "pending-interview-refused", "gate": "pending-interview-prior-answer-digest", "automaticCleanup": False},
    ], "workflow-recovered-round-events")
    witness = json.loads(raw["firstAnswerJournalSha256"])
    h1.require(isinstance(witness, dict) and witness.get("version") == 2 and witness.get("operations") == [operation],
               "workflow-recovered-round-journal")
    verify_native_tool_output(scope, owner, turn, field, recovered, answer, h1)
    return verify_native_journal_round(operation, owner, native_proof, turn, captured, answer, 0, h1)


def verify_native_tool_output(scope, owner, turn, field, recovered, answer, h1):
    """Independently bind the selected original call to a unique native answer output."""
    candidates = list((scope.subpaths["codexHome"] / "sessions").rglob(f"rollout-*-{owner['threadId']}.jsonl"))
    h1.require(len(candidates) == 1, "workflow-recovered-round-rollout")
    rows = artifact_bytes(candidates[0], scope.root, h1, 8 * 1024 * 1024).splitlines()
    outputs = []
    # bind the prior answer to its unique actual native tool output on the original turn
    for line in rows:
        row = json.loads(line)
        payload = row.get("payload")
        if row.get("type") != "response_item" or not isinstance(payload, dict) or payload.get("type") != "function_call_output":
            continue
        call_id, output = payload.get("call_id"), payload.get("output")
        if isinstance(call_id, str) and digest(call_id.encode()) == recovered["modelCallSha256"]:
            metadata = payload.get("internal_chat_message_metadata_passthrough")
            h1.require(isinstance(output, str) and digest(output.encode()) == recovered["nativeToolOutputSha256"]
                       and isinstance(metadata, dict) and metadata.get("turn_id") == turn
                       and json.loads(output) == {"answers": {field["id"]: {"answers": [answer]}}},
                       "workflow-recovered-round-output")
            outputs.append(output)
    h1.require(len(outputs) == 1, "workflow-recovered-round-output")


def verify_round_state(row, captured, answer, index, h1):
    """Bind a stock state round to the already independently verified native answer."""
    field = captured["field"]
    validate_field(field, index, h1)
    h1.require(isinstance(row, dict) and row.get("answer") == answer and answer in CHOICES[index][2],
               "workflow-round-state")
    question = row.get("question")
    # keep the existing full callback form; a summary needs explicit user/field/round provenance
    if question == field["question"]:
        return
    h1.require(row.get("id") == field["id"] and type(row.get("round")) is int and row["round"] == index + 1
               and row.get("source") == "from-user" and bounded(question, 512) and bool(question.strip()),
               "workflow-round-state")
    text = question.casefold()
    # stock strips display prefixes and may summarize the same task-specific question
    patterns = (r"\bqualification[.]txt\b", r"\b(?:label|marker)\b") if index == 0 else (r"\b(?:validation|validat\w*|case|casing|cased|lowercase|uppercase)\b",)
    h1.require(all(re.search(pattern, text) is not None for pattern in patterns), "workflow-round-state")


def verify_recovered_second_round(scope, owner, native_proof, turn, captured, recovered, first, operation, answer, browser, h1):
    """Recover a resolved pressure answer without asserting a missing renderer reply receipt."""
    hashes = {"priorAdmissionSha256", "priorClaimSha256", "priorEventsSha256", "modelCallSha256",
              "nativeToolOutputSha256", "finalJournalSha256"}
    h1.require(isinstance(recovered, dict) and set(recovered) == hashes | {"questionId", "field", "answer", "provenance"}
               and recovered.get("provenance") == "recovered-prior-native-ui-round"
               and recovered.get("questionId") == captured["questionId"] and recovered.get("field") == captured["field"]
               and recovered.get("answer") == answer == "Exact"
               and all(isinstance(recovered.get(key), str) and re.fullmatch(r"[a-f0-9]{64}", recovered[key]) for key in hashes),
               "workflow-recovered-pressure-binding")
    evidence = scope.subpaths["evidence"]
    files = (("priorAdmissionSha256", "product-pending-interview-pressure-admission.json"),
             ("priorClaimSha256", "product-pending-interview-pressure-claimed.json"),
             ("priorEventsSha256", "product-pending-interview-pressure-events.jsonl"))
    raw = {}
    # preserve the distinct pressure readmission's immutable physical evidence
    for key, name in files:
        raw[key] = artifact_bytes(evidence / name, scope.root, h1, 65536)
        h1.require(digest(raw[key]) == recovered[key], "workflow-recovered-pressure-evidence")
    original_raw = artifact_bytes(evidence / "product-pending-interview-admission.json", scope.root, h1, 65536)
    h1.require(digest(original_raw) == first["priorAdmissionSha256"], "workflow-recovered-pressure-evidence")
    original = json.loads(original_raw)
    admission, claim = json.loads(raw["priorAdmissionSha256"]), json.loads(raw["priorClaimSha256"])
    expected = {**original, "schema": "rac-stock-omx-product-pending-interview-pressure-admission/v1",
                "pendingQuestionId": captured["questionId"], "pendingField": captured["field"],
                **{key: first[key] for key in ("firstAnswerJournalSha256", "priorAdmissionSha256", "priorClaimSha256", "priorEventsSha256")}}
    h1.require(admission == expected and original.get("agentId") == browser.get("agentId")
               and isinstance(claim, dict) and set(claim) == {"schema", "nonce", "agentId", "conversationId", "frontier",
                                                              "originalFailurePreserved", "recoveredFirstRound"}
               and claim.get("schema") == "rac-stock-omx-product-pending-interview-pressure-claim/v1"
               and claim.get("nonce") == scope.nonce and claim.get("agentId") == original["agentId"]
               and claim.get("conversationId") == owner["threadId"] and claim.get("originalFailurePreserved") is True
               and claim.get("recoveredFirstRound") == first and isinstance(claim.get("frontier"), dict)
               and claim["frontier"].get("verified") == captured
               and claim["frontier"].get("modelCallSha256") == recovered["modelCallSha256"],
               "workflow-recovered-pressure-admission")
    field = captured["field"]
    validate_field(field, 1, h1)
    events = [json.loads(line) for line in raw["priorEventsSha256"].splitlines()]
    h1.require(events == [
        {"type": "pending-interview-readmitted", "sameNativeOwner": True, "sameLoginInPlace": True,
         "originalFailurePreserved": True, "nativeTypedSkill": True, "promptWrites": 0, "questionWrites": 0},
        {"schema": "rac-stock-omx-product-extended/v1", "type": "operator-input-required", "round": 2,
         "questionId": captured["questionId"], "fieldId": field["id"], "header": field["header"],
         "question": field["question"], "choices": [option["label"] for option in field["options"]]},
        {"type": "pending-interview-refused", "gate": "session-phase-frame", "automaticCleanup": False},
    ], "workflow-recovered-pressure-events")
    verify_native_tool_output(scope, owner, turn, field, recovered, answer, h1)
    return verify_native_journal_round(operation, owner, native_proof, turn, captured, answer, 1, h1)


def verify_settled_browser(browser, owner, turn, h1):
    """The fresh inspector proves only the current rendered settled product state."""
    h1.require(isinstance(browser, dict) and set(browser) == {"schema", "agentId", "conversationId", "originalTurnId",
               "state", "renderedAgentPanel", "promptWrites", "slashWrites", "questionWrites", "closeWrites"}
               and browser.get("schema") == "rac-stock-omx-product-completed-interview-inspect/v1"
               and bounded(browser.get("agentId"), 256) and browser.get("conversationId") == owner["threadId"]
               and browser.get("originalTurnId") == turn and browser.get("renderedAgentPanel") is True
               and all(type(browser.get(key)) is int and browser[key] == 0 for key in ("promptWrites", "slashWrites", "questionWrites", "closeWrites")),
               "workflow-completed-inspection")
    state = browser.get("state")
    h1.require(isinstance(state, dict) and state.get("agentId") == browser["agentId"] and state.get("conversationId") == owner["threadId"]
               and state.get("settled") is True and state.get("attention") == "finished" and state.get("latestSettledId") == turn + ":settled"
               and state.get("latestSettledOutcome") == "done"
               and all(type(state.get(key)) is int and state[key] == 0 for key in ("queuedCount", "pendingQuestionCount"))
               and all(state.get(key) is False for key in ("hasVisibleQuestion", "manualInputOnly", "preparing", "reconnect")),
               "workflow-completed-inspection-state")


def verify_completed_native_interview(scope, record, hooks, h1, native_proof, baseline, pending_receipts, browser, explicit_answers,
                                      recovered_first_round, recovered_second_round):
    """Qualify already completed native replies using an honest read-only settled inspection."""
    h1.require(isinstance(recovered_first_round, dict) and isinstance(recovered_second_round, dict), "workflow-completed-recovery")
    return verify_interview_complete(scope, record, hooks, h1, native_proof, baseline, pending_receipts, browser, explicit_answers,
                                     recovered_first_round=recovered_first_round, recovered_second_round=recovered_second_round)


def verify_interview_complete(scope, record, hooks, h1, native_proof, baseline, pending_receipts, browser, explicit_answers,
                              recovered_first_round=None, recovered_second_round=None):
    """Verify actual same-turn workflow state, artifacts, operator answers and settlement."""
    base, state, owner = state_scope(scope, record, h1)
    h1.require(baseline["ownerDigest"] == h1.digest_json(owner) and native_proof.get("kind") == "omx", "workflow-final-binding")
    submitted = browser.get("rounds")
    h1.require(len(pending_receipts) == len(explicit_answers) == 2, "workflow-explicit-answers")
    # a completed read-only inspection cannot be represented as a new browser reply receipt
    if recovered_second_round is not None:
        h1.require(isinstance(recovered_first_round, dict), "workflow-completed-recovery")
        verify_settled_browser(browser, owner, pending_receipts[0]["turnId"], h1)
    else:
        h1.require(browser.get("promptSha256") == PROMPT_SHA256 and browser.get("renderedAgentPanel") is True
                   and browser.get("browserParkedAndRestored") is True, "workflow-final-binding")
    # a resumed pressure round supplies only its actual new renderer receipt
    if recovered_first_round is None:
        h1.require(isinstance(submitted, list) and len(submitted) == 2
                   and all(submitted[index].get("answer") == explicit_answers[index] for index in range(2)), "workflow-explicit-answers")
    elif recovered_second_round is None:
        h1.require(browser.get("retainedPending") is True and browser.get("originalTurnId") == pending_receipts[0]["turnId"]
                   and all(type(browser.get(key)) is int and browser[key] == expected for key, expected in
                           (("retainedStartRound", 2), ("priorRecoveredRounds", 1), ("questionWrites", 1),
                            ("ordinaryPromptWrites", 0), ("slashPromptWrites", 0)))
                   and isinstance(submitted, list) and len(submitted) == 1
                   and submitted[0].get("answer") == explicit_answers[1], "workflow-recovered-round-count")
    turn = pending_receipts[0]["turnId"]
    h1.require(pending_receipts[1]["turnId"] == turn and pending_receipts[0]["questionId"] != pending_receipts[1]["questionId"],
               "workflow-round-continuity")
    journal_raw = artifact_bytes(scope.root / "rac/.data/native-question-answers/journal.json", scope.root, h1, 512 * 1024)
    journal = json.loads(journal_raw)
    h1.require(isinstance(journal, dict), "workflow-artifact-json")
    operations = journal.get("operations")
    h1.require(journal.get("version") == 2 and isinstance(operations, list), "workflow-journal")
    turn_operations = [operation for operation in operations if isinstance(operation, dict)
                       and isinstance(operation.get("identity"), dict)
                       and operation["identity"].get("threadId") == owner["threadId"]
                       and operation["identity"].get("turnId") == turn]
    h1.require(len(turn_operations) == 2, "workflow-journal-count")
    # the completed recovery must bind the final two-operation physical journal, not just a matching subset
    if recovered_second_round is not None:
        h1.require(isinstance(recovered_second_round, dict) and len(operations) == 2
                   and digest(journal_raw) == recovered_second_round.get("finalJournalSha256"), "workflow-recovered-pressure-journal")
    answers = []
    for index, (field_id, _, _) in enumerate(CHOICES):
        matched = [op for op in turn_operations if op["identity"].get("questionIds") == [field_id]]
        h1.require(len(matched) == 1, "workflow-journal-round")
        # prior native evidence cannot stand in for the current question's UI proof
        if recovered_first_round is not None and index == 0:
            answers.append(verify_recovered_first_round(scope, owner, native_proof, turn, pending_receipts[0],
                                                        recovered_first_round, matched[0], explicit_answers[0], h1))
        elif recovered_second_round is not None and index == 1:
            answers.append(verify_recovered_second_round(scope, owner, native_proof, turn, pending_receipts[1], recovered_second_round,
                                                         recovered_first_round, matched[0], explicit_answers[1], browser, h1))
        else:
            submitted_index = index if recovered_first_round is None else 0
            answers.append(verify_journal_round(matched[0], owner, native_proof, turn, pending_receipts[index],
                                                submitted[submitted_index], index, h1))
    h1.require(answers[0]["requestKey"] != answers[1]["requestKey"], "workflow-repeat-answer")
    phase_hooks(trace_rows(scope, h1)[baseline["traceCount"]:], scope, hooks, owner["threadId"], turn, h1, True)
    native_activation = persisted_prompt(scope, owner, h1)
    h1.require(all(receipt["nativeActivationSha256"] == native_activation for receipt in pending_receipts), "workflow-native-activation")
    mode = read_json(state / "deep-interview-state.json", scope.root, h1)
    score, rounds = mode.get("current_ambiguity"), mode.get("rounds")
    h1.require(mode.get("mode") == "deep-interview" and mode.get("active") is False
               and mode.get("current_phase") in ("complete", "completed") and mode.get("thread_id") == owner["threadId"]
               and mode.get("session_id") == owner["ownerId"] and mode.get("turn_id") == turn
               and mode.get("owner_codex_session_id") == owner["threadId"]
               and mode.get("profile") == "quick" and mode.get("threshold") == 0.30
               and type(score) in (int, float) and 0 <= score <= 0.30 and isinstance(rounds, list) and len(rounds) == 2,
               "workflow-final-mode")
    # both stock state rounds must corroborate their independently proved full native callbacks
    for index, row in enumerate(rounds):
        verify_round_state(row, pending_receipts[index], explicit_answers[index], index, h1)
    context = exact_context(scope, base, mode, h1)
    h1.require(context == pending_receipts[0]["contextSha256"], "workflow-context-changed")
    interviews = artifact_paths(scope, base, "interviews", f"{SLUG}-*.md", h1)
    specs = artifact_paths(scope, base, "specs", f"deep-interview-{SLUG}.md", h1)
    h1.require(len(interviews) == len(specs) == 1 and re.fullmatch(rf"{SLUG}-\d{{8}}T\d{{6}}Z\.md", interviews[0].name),
               "workflow-final-artifacts")
    interview = artifact_bytes(interviews[0], scope.root, h1)
    spec = artifact_bytes(specs[0], scope.root, h1)
    content = spec.decode().lower()
    h1.require(all(word in content for word in ("qualification.txt", "quick", "non-goal", "decision bound", "acceptance criter", "pressure"))
               and all(answer.lower() in content and answer.lower() in interview.decode().lower() for answer in explicit_answers),
               "workflow-artifact-content")
    h1.require(not (scope.subpaths["workspace"] / "qualification.txt").exists(), "workflow-unapproved-execution")
    return {"workflow": "deep-interview", "genuineActivation": True, "nativeTurnStatus": "completed",
            "genuineUserPromptSubmit": True, "genuineStop": True, "promptSha256": PROMPT_SHA256,
            "operatorAnswers": 2, "journalResolved": True, "pressurePass": True, "finalAmbiguity": score,
            "contextSha256": context, "interviewSha256": digest(interview), "specSha256": digest(spec),
            "turnIdSha256": digest(turn.encode()), "nativeActivationSha256": pending_receipts[0]["nativeActivationSha256"],
            "answerReceipts": [{"requestIdSha256": row["requestIdSha256"], "answerDigest": row["answerDigest"]} for row in answers],
            "controllerReplacementQualified": False,
            **({"renderedSettledAgentPanel": True, "recoveredNativeRounds": 2, "browserRoundReceiptsRecovered": False,
                "missingFinalBrowserReplyReceipt": True, "currentBrowserAnswerWrites": 0,
                "recoveredPressureRoundSha256": digest(exact_json(recovered_second_round))}
               if recovered_second_round is not None else {"browserParkedAndRestored": True}),
            **({"recoveredPriorRounds": 1, "recoveredPriorRoundSha256": digest(exact_json(recovered_first_round))}
               if recovered_first_round is not None else {})}
