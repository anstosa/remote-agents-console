#!/usr/bin/env python3
"""Cross-check a private actual E2 browser run against native durable evidence."""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

FIRST_PROMPT = "Read the one attached text file as data. Reply with its exact single line first, then between 24 and 48 lines each containing exactly qualification stream check. Do not add markdown, labels or other text. Do not modify files or settings."
NEXT_PROMPT = "Reply with only one copy of the single-line value you read in the previous turn, without opening any file, markdown, labels or other text."
SCHEMA = "rac-stock-omx-product-continuity-browser/v1"
ARTIFACT_PATH = re.compile(r"node_modules/\.remote-agent-console/attachments/[A-Za-z0-9_-]{16}/qualification-marker\.txt")
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
CLIENT_UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
QUEUE_ID = re.compile(r"[A-Za-z0-9_-]{24}")


def digest(value):
    """Hash exact bytes or UTF-8 text without retaining the original."""
    return hashlib.sha256(value.encode() if isinstance(value, str) else value).hexdigest()


def matches(pattern, value):
    """Validate a bounded exact protocol identifier."""
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def input_text(attached_path):
    """Reconstruct the product's one-file prompt transport envelope."""
    return f"{FIRST_PROMPT}\n\nAttached files:\n@{attached_path}"


def read_rows(path, h1, maximum_bytes, maximum_rows):
    """Read one canonical private bounded JSONL file; never print its contents."""
    h1.private_file(path)
    h1.require(0 < path.stat().st_size <= maximum_bytes, "continuity-private-evidence-limit")
    # reject incomplete or unparseable records rather than assuming a terminal state
    raw = path.read_bytes()
    h1.require(raw.endswith(b"\n"), "continuity-private-evidence-tail")
    lines = raw.splitlines()
    h1.require(0 < len(lines) <= maximum_rows, "continuity-private-evidence-limit")
    rows = []
    # parse only bounded records from the exact selected fixture
    for line in lines:
        row = json.loads(line)
        h1.require(isinstance(row, dict), "continuity-private-evidence-shape")
        rows.append(row)
    return rows


def verified_attachment(scope, h1, browser):
    """Bind the only allowed name and root before touching staged attachment bytes."""
    root = scope.root / "rac"
    raw = browser.get("attachedPath")
    h1.require(isinstance(raw, str) and len(raw) <= 4096 and raw.startswith(f"{root}/"), "continuity-attachment-path")
    relative = raw[len(str(root)) + 1:]
    h1.require(ARTIFACT_PATH.fullmatch(relative) is not None, "continuity-attachment-path")
    staged = root / relative
    h1.private_file(staged)
    h1.require(staged.stat().st_nlink == 1 and staged.stat().st_size == 33 and browser.get("attachmentBytes") == 33, "continuity-attachment-size")
    data = staged.read_bytes()
    h1.require(re.fullmatch(rb"[a-f0-9]{32}\n", data) is not None and browser.get("attachmentSha256") == digest(data), "continuity-attachment-digest")
    # only the fixed staged payload supplies the independent expected readbacks
    marker = data[:-1].decode("ascii")
    count = browser.get("streamLines")
    h1.require(type(count) is int and 24 <= count <= 48, "continuity-stream-lines")
    return [input_text(raw), NEXT_PROMPT], ["\n".join([marker] + ["qualification stream check"] * count), marker]


def verify_browser(scope, h1, owner, browser):
    """Verify exact private browser identities and all independently derivable digests."""
    h1.require(isinstance(browser, dict) and set(browser) == {"schema", "agentId", "threadId", "queueId", "attachmentSha256", "attachmentBytes", "promptSha256", "attachedPath", "streamLines", "stream", "turns"} and browser.get("schema") == SCHEMA, "continuity-browser-shape")
    thread = owner.get("threadId")
    h1.require(matches(UUID, thread) and browser.get("threadId") == thread and matches(CLIENT_UUID, browser.get("agentId")) and matches(QUEUE_ID, browser.get("queueId")), "continuity-browser-binding")
    h1.require(browser["promptSha256"] == [digest(FIRST_PROMPT), digest(NEXT_PROMPT)], "continuity-prompt-digest")
    inputs, answers = verified_attachment(scope, h1, browser)
    turns = browser.get("turns")
    h1.require(isinstance(turns, list) and len(turns) == 2, "continuity-turns")
    # each result must match independent data and exact bounded native identities
    for turn, prompt, answer in zip(turns, inputs, answers):
        h1.require(isinstance(turn, dict) and set(turn) == {"clientMessageId", "turnId", "answerItemId", "inputSha256", "answerSha256"}, "continuity-turns")
        h1.require(matches(CLIENT_UUID, turn.get("clientMessageId")) and matches(UUID, turn.get("turnId")) and turn["turnId"] != owner.get("turnId"), "continuity-turn-binding")
        item = turn.get("answerItemId")
        h1.require(isinstance(item, str) and 0 < len(item) <= 512 and not re.search(r"[\x00-\x1f\x7f]", item), "continuity-turn-binding")
        h1.require(turn["inputSha256"] == digest(prompt) and turn["answerSha256"] == digest(answer), "continuity-readback-digest")
    # two client messages, turn identities and assistant items must all be distinct
    for key in ("clientMessageId", "turnId", "answerItemId"):
        h1.require(turns[0][key] != turns[1][key], "continuity-duplicate-identity")
    stream = browser.get("stream")
    h1.require(isinstance(stream, dict) and set(stream) == {"itemId", "firstLength", "laterLength", "firstDigest", "laterDigest", "laterWasLive"} and stream["itemId"] == turns[0]["answerItemId"], "continuity-stream-binding")
    lengths = (stream.get("firstLength"), stream.get("laterLength"))
    h1.require(all(type(length) is int for length in lengths) and 0 < lengths[0] < lengths[1] <= len(answers[0])
               and type(stream.get("laterWasLive")) is bool
               and (lengths[1] < len(answers[0]) if stream["laterWasLive"] else lengths[1] == len(answers[0])), "continuity-stream-growth")
    h1.require(stream["firstDigest"] == digest(answers[0][:lengths[0]]) and stream["laterDigest"] == digest(answers[0][:lengths[1]]), "continuity-stream-digest")
    return inputs, answers, turns


def native_user_receipt(payload):
    """Decode the stock legacy or paginated authored input without a synthetic client id."""
    # legacy history keeps UserMessageEvent rather than a TurnItem
    if payload.get("type") == "user_message":
        return payload.get("client_id"), payload.get("message")
    # paginated history persists the explicit completed UserMessage TurnItem
    if payload.get("type") == "item_completed":
        item = payload.get("item")
        if isinstance(item, dict) and item.get("type") == "UserMessage":
            content = item.get("content")
            if isinstance(content, list) and len(content) == 1 and isinstance(content[0], dict) and content[0].get("type") == "text":
                return item.get("client_id"), content[0].get("text")
            return item.get("client_id"), None
    return None


def verify_rollout(rows, h1, owner, workspace, turns, inputs, answers):
    """Correlate both real client message IDs, turn boundaries and terminal answer bytes."""
    thread = owner["threadId"]
    metadata = rows[0].get("payload")
    h1.require(rows[0].get("type") == "session_meta" and isinstance(metadata, dict) and metadata.get("id") == thread and metadata.get("cwd") == str(workspace), "continuity-rollout-metadata")
    wanted = {turn["turnId"]: index for index, turn in enumerate(turns)}
    receipts = [[], []]
    start_order = []
    terminal_order = []
    active = None
    # every target native event must occur in one actual non-overlapping turn interval
    for row in rows[1:]:
        payload = row.get("payload")
        if not isinstance(payload, dict):
            continue
        # the second response must come from retained conversation, not a new tool read
        if active == turns[1]["turnId"] and row.get("type") == "response_item":
            h1.require(payload.get("type") in {"message", "reasoning", "agent_message", "additional_tools"}, "continuity-second-tool-effect")
        if row.get("type") != "event_msg":
            continue
        event = payload.get("type")
        turn_id = payload.get("turn_id")
        if event == "task_started":
            h1.require(matches(UUID, turn_id) and active not in wanted, "continuity-overlapping-turn")
            active = turn_id
            if active in wanted:
                start_order.append(active)
        h1.require(turn_id is None or isinstance(turn_id, str), "continuity-rollout-turn-id")
        if event == "turn_aborted" and turn_id in wanted:
            h1.require(False, "continuity-aborted-turn")
        if active == turns[1]["turnId"] and event == "item_completed":
            item = payload.get("item")
            h1.require(isinstance(item, dict) and item.get("type") in {"UserMessage", "AgentMessage", "Reasoning", "HookPrompt"}, "continuity-second-tool-effect")
        receipt = native_user_receipt(payload)
        if receipt is not None:
            client_id, message = receipt
            # selected client identity must occur exactly once inside its own native turn
            if active in wanted or client_id in [turn["clientMessageId"] for turn in turns]:
                h1.require(active in wanted and (turn_id is None or turn_id == active) and payload.get("thread_id", thread) == thread, "continuity-rollout-client-binding")
                index = wanted[active]
                h1.require(client_id == turns[index]["clientMessageId"] and message == inputs[index], "continuity-rollout-client-digest")
                receipts[index].append(client_id)
        if event == "task_complete":
            if turn_id in wanted:
                h1.require(active == turn_id and receipts[wanted[turn_id]] == [turns[wanted[turn_id]]["clientMessageId"]], "continuity-rollout-terminal-binding")
                terminal_answer = payload.get("last_agent_message")
                h1.require(isinstance(terminal_answer, str) and terminal_answer.strip() == answers[wanted[turn_id]] and payload.get("error") is None, "continuity-rollout-terminal-answer")
                terminal_order.append(turn_id)
            if active == turn_id:
                active = None
    expected_order = [turn["turnId"] for turn in turns]
    h1.require(start_order == terminal_order == expected_order and all(len(receipt) == 1 for receipt in receipts), "continuity-rollout-turn-order")


def verify_lifecycle(rows, scope, h1, owner, hooks, turns):
    """Require exact genuine plugin lifecycle and native settlement without overlap."""
    thread = owner["threadId"]
    ids = [turn["turnId"] for turn in turns]
    h1.require(all(row.get("threadId") == thread for row in rows), "continuity-lifecycle-thread")
    expected_order = [(turn_id, kind, event, phase) for turn_id in ids for kind, event, phase in (("hook", "userPromptSubmit", "started"), ("hook", "userPromptSubmit", "completed"), ("hook", "stop", "started"), ("hook", "stop", "completed"), ("turn", None, None))]
    selected = [row for row in rows if row.get("turnId") in ids]
    h1.require([(row.get("turnId"), row.get("kind"), row.get("event"), row.get("phase")) for row in selected] == expected_order, "continuity-lifecycle-order")
    # these are the exact first two ordinary turns, not a later replay from the same thread
    h1.require(rows[:len(selected)] == selected, "continuity-lifecycle-frontier")
    for turn_id in ids:
        for event in ("userPromptSubmit", "stop"):
            approved = [row for row in hooks if row.get("eventName") == event and row.get("source") == "plugin"]
            h1.require(len(approved) == 1, "continuity-hook-review")
            expected = approved[0]
            started, completed = [row for row in selected if row.get("turnId") == turn_id and row.get("event") == event]
            source = digest(str(expected["sourcePath"]).replace("<private>", str(scope.root)))
            h1.require(started.get("runId") == completed.get("runId") and isinstance(started.get("runId"), str) and started.get("status") == "running" and completed.get("status") == "completed", "continuity-hook-lifecycle")
            h1.require(all(row.get("sourcePathDigest") == source and row.get("displayOrder") == expected["displayOrder"] for row in (started, completed)), "continuity-hook-identity")
        terminals = [row for row in selected if row.get("kind") == "turn" and row.get("turnId") == turn_id]
        h1.require(terminals == [{"kind": "turn", "threadId": thread, "turnId": turn_id, "status": "completed", "errorAbsent": True}], "continuity-native-terminal")


def verify_continuity_receipt(scope, h1, wrapper, owner, hooks, browser, trace_before=None):
    """Emit only redacted E2 subphase evidence from an already authenticated private owner."""
    inputs, answers, turns = verify_browser(scope, h1, owner, browser)
    thread = owner["threadId"]
    candidates = list((scope.subpaths["codexHome"] / "sessions").rglob(f"rollout-*-{thread}.jsonl"))
    h1.require(len(candidates) == 1, "continuity-rollout-candidate")
    rows = read_rows(candidates[0], h1, 4 * 1024 * 1024, 4096)
    verify_rollout(rows, h1, owner, scope.subpaths["workspace"], turns, inputs, answers)
    trace = read_rows(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 64 * 1024, 256)
    prior = [] if trace_before is None else trace_before
    h1.require(trace[:len(prior)] == prior, "continuity-trace-frontier")
    verify_lifecycle(trace[len(prior):], scope, h1, owner, hooks, turns)
    # product history is an independent persisted delivery/result projection, newest first
    history_path = scope.root / ".data/prompt-history.json"
    h1.require(history_path.is_file(), "continuity-history-present")
    h1.private_file(history_path)
    history = wrapper.read_limited_json(history_path, 512 * 1024)
    entries = history.get(f"agent:{browser['agentId']}")
    h1.require(isinstance(entries, list) and len(entries) >= 2, "continuity-history")
    # both current deliveries must be the newest history pair even after earlier test attempts
    selected = entries[:2]
    h1.require(len(selected) == 2 and all(isinstance(row, dict) for row in selected)
               and [row.get("text") for row in selected] == inputs[::-1], "continuity-history-order")
    h1.require(all(isinstance(row.get("answer"), str) and row["answer"].strip() == answer and isinstance(row.get("answeredAt"), str) for row, answer in zip(selected, answers[::-1])), "continuity-history-answer")
    # the queued prompt must be consumed from durable state, not merely hidden from the browser
    queue_path = scope.root / ".data/queued-prompts.json"
    h1.require(queue_path.is_file(), "continuity-queue-present")
    h1.private_file(queue_path)
    queue = wrapper.read_limited_json(queue_path, 512 * 1024)
    h1.require(queue.get(f"agent:{browser['agentId']}", []) == [], "continuity-queue-not-drained")
    return {
        "schema": "rac-stock-omx-product-continuity/v1",
        "verifiedAttachment": True,
        "attachmentSha256": browser["attachmentSha256"],
        "attachmentBytes": 33,
        "streamObserved": True,
        "streamPrefixLengths": [browser["stream"]["firstLength"], browser["stream"]["laterLength"]],
        "twoPartialPrefixesObserved": browser["stream"]["laterWasLive"],
        "queueObserved": True,
        "durableQueueConsumed": True,
        "secondReadbackWithoutTools": True,
        "queueIdSha256": digest(browser["queueId"]),
        "orderedCompletedTurns": 2,
        "nativeClientMessageBinding": True,
        "nativeRolloutHistory": True,
        "durablePromptHistory": True,
        "genuineUserPromptSubmit": True,
        "genuineStop": True,
        "controllerReplacement": False,
        "turns": [{"clientMessageIdSha256": digest(turn["clientMessageId"]), "turnIdSha256": digest(turn["turnId"]), "inputSha256": turn["inputSha256"], "answerSha256": turn["answerSha256"]} for turn in turns],
    }


def verify_incomplete_continuity(scope, h1, wrapper, owner, hooks, browser, trace_before):
    """Classify a settled incomplete benign test without destroying the authenticated owner."""
    h1.require(isinstance(browser, dict) and browser.get("schema") == "rac-stock-omx-product-continuity-diagnostic/v1"
               and browser.get("status") == "incomplete" and browser.get("gate") in {"continuity-ordered-readback", "continuity-stream"}
               and browser.get("threadId") == owner["threadId"] and matches(CLIENT_UUID, browser.get("agentId"))
               and matches(QUEUE_ID, browser.get("queueId")) and browser.get("selectedSettled") is True
               and browser.get("queueEmpty") is True and browser.get("attachmentBytes") == 33
               and browser.get("promptSha256") == [digest(FIRST_PROMPT), digest(NEXT_PROMPT)], "continuity-diagnostic-binding")
    # locate precisely the matching staged attachment even if earlier independent tests exist
    base = scope.root / "rac"
    staged = []
    for path in (base / "node_modules/.remote-agent-console/attachments").glob("*/qualification-marker.txt"):
        h1.require(len(staged) < 8 and ARTIFACT_PATH.fullmatch(path.relative_to(base).as_posix()) is not None, "continuity-diagnostic-attachment")
        h1.private_file(path)
        h1.require(path.stat().st_size == 33, "continuity-diagnostic-attachment")
        data = path.read_bytes()
        if digest(data) == browser.get("attachmentSha256"):
            staged.append((path, data))
    h1.require(len(staged) == 1 and re.fullmatch(rb"[a-f0-9]{32}\n", staged[0][1]) is not None, "continuity-diagnostic-attachment")
    path, data = staged[0]
    marker = data[:-1].decode("ascii")
    inputs = [input_text(str(path)), NEXT_PROMPT]
    trace = read_rows(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 64 * 1024, 256)
    h1.require(trace[:len(trace_before)] == trace_before, "continuity-diagnostic-trace-frontier")
    new_trace = trace[len(trace_before):]
    terminals = [row for row in new_trace if row.get("kind") == "turn"]
    h1.require(len(terminals) == 2 and all(row.get("threadId") == owner["threadId"] and matches(UUID, row.get("turnId")) for row in terminals), "continuity-diagnostic-terminal")
    turns = [{"turnId": row["turnId"]} for row in terminals]
    h1.require(turns[0] != turns[1], "continuity-diagnostic-terminals")
    verify_lifecycle(new_trace, scope, h1, owner, hooks, turns)
    # independently recover both exact benign input and final-answer identities from selected native history
    candidates = list((scope.subpaths["codexHome"] / "sessions").rglob(f"rollout-*-{owner['threadId']}.jsonl"))
    h1.require(len(candidates) == 1, "continuity-diagnostic-rollout")
    rows = read_rows(candidates[0], h1, 4 * 1024 * 1024, 4096)
    metadata = rows[0].get("payload")
    h1.require(rows[0].get("type") == "session_meta" and isinstance(metadata, dict)
               and metadata.get("id") == owner["threadId"] and metadata.get("cwd") == str(scope.subpaths["workspace"]), "continuity-diagnostic-rollout")
    wanted = [turn["turnId"] for turn in turns]
    starts, ends, answers = [], [], [None, None]
    client_ids = [[], []]
    tools = [0, 0]
    active = None
    for row in rows:
        payload = row.get("payload")
        if not isinstance(payload, dict):
            continue
        if row.get("type") == "response_item" and active in wanted:
            if payload.get("type") in {"function_call", "custom_tool_call"}:
                tools[wanted.index(active)] += 1
        if row.get("type") != "event_msg":
            continue
        event, turn = payload.get("type"), payload.get("turn_id")
        if event == "task_started":
            h1.require(active not in wanted, "continuity-diagnostic-overlap")
            active = turn
            if turn in wanted:
                starts.append(turn)
        if active in wanted:
            receipt = native_user_receipt(payload)
            if receipt is not None:
                index = wanted.index(active)
                client, message = receipt
                h1.require(matches(CLIENT_UUID, client) and message == inputs[index]
                           and turn in (None, active) and payload.get("thread_id", owner["threadId"]) == owner["threadId"], "continuity-diagnostic-input")
                client_ids[index].append(client)
        if event in {"task_complete", "turn_aborted"} and turn == active:
            if active in wanted:
                h1.require(event == "task_complete", "continuity-diagnostic-aborted")
                index = wanted.index(active)
                answer = payload.get("last_agent_message")
                h1.require(isinstance(answer, str) and len(answer.encode()) <= 64 * 1024, "continuity-diagnostic-answer")
                answers[index] = answer.strip()
                ends.append(active)
            active = None
    h1.require(starts == ends == wanted and all(len(ids) == 1 for ids in client_ids)
               and client_ids[0] != client_ids[1] and all(isinstance(value, str) for value in answers), "continuity-diagnostic-native-binding")
    queue_path = scope.root / ".data/queued-prompts.json"
    h1.require(queue_path.is_file(), "continuity-diagnostic-queue-present")
    h1.private_file(queue_path)
    queue = wrapper.read_limited_json(queue_path, 512 * 1024)
    h1.require(queue.get(f"agent:{browser['agentId']}", []) == [], "continuity-diagnostic-queue")
    browser_diag = browser.get("diagnostic")
    h1.require(isinstance(browser_diag, dict), "continuity-diagnostic-browser")
    # project only fixed booleans and bounded counts rather than making arbitrary assistant text public
    bools = {"baselineMatch", "uniqueIds", "firstPromptPathValid", "secondPromptExact", "userIdsNativeShape",
             "firstMarkerPresent", "firstLineMarker", "suffixValid", "secondExact"}
    counts = {"userCount", "terminalCount", "suffixLines", "secondToolCount"}
    h1.require(set(browser_diag) == bools | counts | {"terminalOutcomes", "firstAnswerDigest", "secondAnswerDigest"}
               and all(type(browser_diag[key]) is bool for key in bools)
               and all(type(browser_diag[key]) is int and 0 <= browser_diag[key] <= 200 for key in counts)
               and isinstance(browser_diag["terminalOutcomes"], list)
               and len(browser_diag["terminalOutcomes"]) <= 200
               and all(value in ("done", "failed", "cancelled", "other") for value in browser_diag["terminalOutcomes"])
               and all(value is None or isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) is not None
                       for value in (browser_diag["firstAnswerDigest"], browser_diag["secondAnswerDigest"])), "continuity-diagnostic-browser")
    lines = answers[0].split("\n")
    return {"status": "incomplete", "gate": browser["gate"], "verifiedStagedAttachment": True,
            "twoKnownNativeInputs": True, "twoCompletedNativeTurns": True, "durableQueueConsumed": True,
            "nativeFirstMarkerPresent": marker in answers[0], "nativeFirstLineExact": lines[0] == marker,
            "nativeFirstSuffixValid": 25 <= len(lines) <= 49 and all(line == "qualification stream check" for line in lines[1:]),
            "nativeSecondMarkerExact": answers[1] == marker, "nativeToolCallCounts": tools,
            "browserMatchesNativeAnswerDigests": [browser_diag["firstAnswerDigest"] == digest(answers[0]), browser_diag["secondAnswerDigest"] == digest(answers[1])],
            "browser": {key: browser_diag[key] for key in sorted(bools | counts | {"terminalOutcomes"})},
            "passed": False}
