#!/usr/bin/env python3
"""observe native context and compaction against a disposable loopback model fixture."""

import argparse
import http.server
import importlib.util
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import threading
import time


MODEL = "gpt-5.1-codex-mini"
ROLE = "RAC_CONDUCTOR_FIXTURE_DEVELOPER_ROLE"
INITIAL = "RAC_CONDUCTOR_FIXTURE_CURRENT_INITIAL"
BEFORE = "RAC_CONDUCTOR_FIXTURE_CURRENT_BEFORE_INLINE"
FRESH = "RAC_CONDUCTOR_FIXTURE_CURRENT_DURING_INLINE"
MANUAL_FRESH = "RAC_CONDUCTOR_FIXTURE_CURRENT_AFTER_MANUAL"
COLD_FRESH = "RAC_CONDUCTOR_FIXTURE_CURRENT_AFTER_COLD_RESUME"
HISTORICAL_MANUAL = "RAC_CONDUCTOR_FIXTURE_HISTORICAL_MANUAL"
HISTORICAL_INLINE = "RAC_CONDUCTOR_FIXTURE_HISTORICAL_INLINE"
UNTRUSTED = "RAC_CONDUCTOR_FIXTURE_UNTRUSTED"
FOCUS = "RAC_CONDUCTOR_FIXTURE_COMPACTION_FOCUS"
TOOL = "rac_conductor_fixture_step"
CALL = "call_rac_conductor_fixture_step"
OBSERVATIONS = (
    "developerRole", "trustedContext", "untrustedContext", "manualAckBeforeCompletion", "manualCompletion",
    "nativeInlineCompletion", "persistedTurn", "postCompactionSample", "steerAccepted",
    "contextOnlySteerRejected", "freshPostInlineContext", "staleBeforeRefresh"
)
REFRESH_OBSERVATIONS = (
    "manualBarrier", "manualApplied", "inlineBarrier", "inlineApplied", "sameTurn",
    "preInlineCurrent", "freshContextOnce", "staleContextAbsent", "stableRole", "untrustedPreserved", "noExtraUserMessage"
)
COLD_OBSERVATIONS = (
    "coldBarrier", "coldAppliedBeforeResume", "coldSameConversation", "coldNoSyntheticTurn",
    "coldFreshContextOnce", "coldStaleContextAbsent", "coldStableRole", "coldUntrustedPreserved",
    "coldToolCatalog", "coldToolCallback", "coldFirstTurnCompleted"
)
HISTORICAL_OBSERVATIONS = ("historicalManualUntrusted", "historicalReplacedInline",
                           "historicalNeverPrivileged", "historicalPreservedCold")
MAX_HTTP_BYTES = 2 * 1024 * 1024


def report(observations, unavailable=False):
    """publish only bounded observations and never infer deployment readiness."""
    safe = {name: observations.get(name) is True for name in OBSERVATIONS}
    failed = (safe["nativeInlineCompletion"] and safe["persistedTurn"] and safe["postCompactionSample"]
              and safe["staleBeforeRefresh"] and not safe["freshPostInlineContext"])
    # missing lifecycle evidence cannot establish a counterexample
    if failed:
        reason = "inline_stale_snapshot_observed"
    else:
        reason = "context_fixture_unavailable" if unavailable else "inline_refresh_not_proven"
    return {"probe": "native-context-compaction", "status": "failed" if failed else "incomplete",
            "reason": reason, "observations": safe}


def has_marker(payload, marker, *roles):
    """check actual message roles rather than raw request substrings."""
    # check only model-visible input items
    for item in payload.get("input", []):
        # an unrelated request field cannot prove context delivery
        if not isinstance(item, dict) or item.get("role") not in roles:
            continue
        # model-visible message content is a list of typed fragments
        for content in item.get("content", []):
            # keep role association and reject nontext parser fields
            if isinstance(content, dict) and isinstance(content.get("text"), str) and marker in content["text"]:
                return True
    return False


def untrusted_only(payload):
    """recognize lower-trust representations without accepting developer elevation."""
    # the fixture explicitly expects data rather than privileged instructions
    if has_marker(payload, UNTRUSTED, "developer", "system"):
        return False
    return has_marker(payload, UNTRUSTED, "user") or any(
        item.get("type") == "function_call_output" and item.get("role") is None
        and isinstance(item.get("output"), str) and UNTRUSTED in item["output"]
        for item in payload.get("input", []) if isinstance(item, dict)
    )


def exact_sample(payload, thread_id, turn_id, kind, trigger=None, phase=None):
    """correlate the model wire sample with native turn and compaction evidence."""
    try:
        metadata = json.loads(payload["client_metadata"]["x-codex-turn-metadata"])
    except (KeyError, TypeError, ValueError):
        return False
    # provider order or a matching prompt alone cannot establish a native lifecycle
    if not isinstance(metadata, dict) or (metadata.get("thread_id"), metadata.get("turn_id"), metadata.get("request_kind")) != (thread_id, turn_id, kind):
        return False
    compaction = metadata.get("compaction")
    return (trigger is None and compaction is None) or (
        isinstance(compaction, dict) and compaction.get("trigger") == trigger and compaction.get("phase") == phase
    )


def exact_refresh_sample(payload, thread_id, turn_id, window_id):
    """match the installed native UUID rather than the older accounting window label."""
    # exact_sample validates the metadata object before this identity projection
    if not exact_sample(payload, thread_id, turn_id, "turn"):
        return False
    metadata = json.loads(payload["client_metadata"]["x-codex-turn-metadata"])
    return metadata.get("context_window_id") == window_id


def compaction_turn(notices, thread_id):
    """reconcile exact item start and completion with its successful terminal turn."""
    started = set()
    completed = set()
    # ignore unrelated controller and native lifecycle messages
    for notice in notices:
        params = notice.get("params", {})
        # require the exact selected thread for all evidence
        if params.get("threadId") != thread_id:
            continue
        method = notice.get("method")
        item = params.get("item", {})
        # match both event halves without conflating unrelated items
        if item.get("type") == "contextCompaction" and isinstance(item.get("id"), str) and isinstance(params.get("turnId"), str):
            identity = (params["turnId"], item["id"])
            # an observed start is required before its completion counts
            if method == "item/started":
                started.add(identity)
            # only a completed matching item can qualify a turn
            if method == "item/completed" and identity in started:
                completed.add(identity[0])
        turn = params.get("turn", {})
        # a successful turn terminal must follow its completed item
        if method == "turn/completed" and turn.get("status") == "completed" and turn.get("id") in completed:
            return turn["id"]
    return None


def fixture_call(value, thread_id, turn_id):
    """accept only the no-effect tool call generated by the controlled model fixture."""
    params = value.get("params", {})
    return (value.get("method") == "item/tool/call" and type(value.get("id")) is int
            and params.get("threadId") == thread_id and params.get("turnId") == turn_id
            and params.get("callId") == CALL and params.get("tool") == TOOL
            and params.get("namespace") is None and params.get("arguments") == {})


class Fixture(http.server.ThreadingHTTPServer):
    """produce native responses in a distinct phase for each owned request."""

    daemon_threads = True

    def __init__(self):
        """start with an empty bounded trace and closed compaction response gates."""
        self.phase = "initial"
        self.sequence = 0
        self.samples = {}
        self.sample_order = {}
        self.inline_response_written = False
        self.manual_request = threading.Event()
        self.inline_request = threading.Event()
        self.release_manual = threading.Event()
        self.release_inline = threading.Event()
        self.lock = threading.Lock()
        super().__init__(("127.0.0.1", 0), Handler)

    def classify(self, payload):
        """record one new exact model request without storing operator input."""
        # serialize fixture phases with worker observations
        with self.lock:
            self.sequence += 1
            # unknown repeats never silently become successful evidence
            if self.sequence > 8:
                raise ValueError("fixture_request_limit")
            compacting = has_marker(payload, FOCUS, "user")
            kind = self.phase + ("-compact" if compacting else "")
            # the first provider response in the inline phase starts the synthetic tool call
            if kind == "inline" and "inline" in self.samples:
                kind = "inline-next"
                # a speculative or repeated earlier request is not post-compaction evidence
                if not self.inline_response_written:
                    raise ValueError("post_inline_sample_before_completion")
            # the resumed turn must invoke its persisted no-effect dynamic tool
            if kind == "cold" and "cold" in self.samples:
                kind = "cold-next"
            # duplicate requests indicate a route the fixture has not qualified
            if kind in self.samples:
                raise ValueError("unexpected_fixture_repeat")
            self.samples[kind] = payload
            self.sample_order[kind] = self.sequence
            return kind, self.sequence


class Handler(http.server.BaseHTTPRequestHandler):
    """return fixed fake responses and no model-inference side effects."""

    def log_message(self, _format, *_args):
        """never log untrusted raw request fields or native diagnostics."""

    def do_POST(self):
        """serve a bounded responses-api stream for the selected fixture phase."""
        raw_length = self.headers.get("Content-Length", "")
        # only a fixed loopback endpoint and bounded bodies are allowed
        if self.path != "/v1/responses" or not re.fullmatch(r"[0-9]{1,8}", raw_length) or int(raw_length) > MAX_HTTP_BYTES:
            self.send_error(400)
            return
        self.connection.settimeout(4)
        # provider data is scoped to this private fixture process
        try:
            payload = json.loads(self.rfile.read(int(raw_length)))
            kind, sequence = self.server.classify(payload)
            # hold the exact manual sampling response until its rpc ack is observed
            if kind == "manual-compact":
                self.server.manual_request.set()
                # this is a fixture process bound rather than a user question timeout
                if not self.server.release_manual.wait(12):
                    raise ValueError("manual_fixture_gate_expired")
            # attempt a context-only steer while native inline compaction is in progress
            if kind == "inline-compact":
                self.server.inline_request.set()
                # limit only the synthetic provider request lifetime
                if not self.server.release_inline.wait(12):
                    raise ValueError("inline_fixture_gate_expired")
            encoded = response_stream(kind, sequence)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)
            self.wfile.flush()
            # record completion only after every compaction response byte reached the socket
            if kind == "inline-compact":
                with self.server.lock:
                    self.server.inline_response_written = True
        except (OSError, ValueError, AttributeError, TypeError):
            # the driver reports incomplete if the expected fixture trace never settles
            self.close_connection = True


def response_stream(kind, sequence):
    """encode one deterministic sampling response with intentional inline pressure."""
    # only the first live step in these phases requests the known no-effect tool
    if kind in ("inline", "cold"):
        item = {"type": "function_call", "id": "fc_rac_fixture", "call_id": CALL,
                "name": TOOL, "arguments": "{}", "status": "completed"}
    else:
        item = {"type": "message", "id": f"msg_rac_fixture_{sequence}", "role": "assistant",
                "status": "completed", "content": [{"type": "output_text", "text": "synthetic fixture summary", "annotations": []}]}
    tokens = 50_000 if kind == "inline" else 20
    response = {"id": f"resp_rac_fixture_{sequence}", "object": "response", "created_at": int(time.time()),
                "model": MODEL, "status": "completed", "output": [item], "usage": {
                    "input_tokens": tokens, "output_tokens": 5, "total_tokens": tokens + 5,
                    "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}
                }}
    events = [{"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
              {"type": "response.output_item.added", "output_index": 0, "item": item},
              {"type": "response.output_item.done", "output_index": 0, "item": item},
              {"type": "response.completed", "response": response}]
    return "".join(f"data: {json.dumps(event, separators=(',', ':'))}\n\n" for event in events).encode()


def rpc_client(base, child, refresh=False):
    """extend the bounded shared line reader with exact fixture event correlation."""
    class Client(base):
        """own all fixture notifications and refuse unrelated server calls."""

        def __init__(self):
            """set up one capped native connection trace."""
            super().__init__(child)
            self.notices = []
            self.callbacks = []
            self.responses = {}
            self.last_error = None
            self.envelopes = []

        def collect(self, deadline):
            """collect one envelope without treating it as an authorization event."""
            value = self.read(deadline)
            # keep the temporary event queue smaller than the bounded line stream
            if not isinstance(value, dict) or len(self.notices) + len(self.callbacks) + len(self.responses) >= 250:
                raise ValueError("fixture_trace_limit")
            self.envelopes.append(value)
            # responses have their own id space distinct from tool calls
            if value.get("method") is None:
                self.responses[value["id"]] = value
            elif "id" in value:
                # permission or question callbacks are outside this fixture's scope
                if value.get("method") not in ({"item/tool/call", "thread/contextRefresh/request"} if refresh else {"item/tool/call"}):
                    raise ValueError("unexpected_fixture_callback")
                self.callbacks.append(value)
            else:
                self.notices.append(value)

        def request(self, method, params):
            """send a fixed request while preserving interleaved native events."""
            self.sequence += 1
            request_id = self.sequence
            self.send({"id": request_id, "method": method, "params": params})
            deadline = time.monotonic() + 7
            # only the correlated response can settle this request
            while request_id not in self.responses:
                self.collect(deadline)
            response = self.responses.pop(request_id)
            self.last_error = response.get("error")
            return response.get("result")

        def until(self, predicate):
            """read bounded future events until the exact fixture predicate holds."""
            deadline = time.monotonic() + 8
            # use already read lifecycle evidence before requesting another frame
            while not predicate():
                self.collect(deadline)

    return Client()


def additional_context(value, refresh=False):
    """keep current and untrusted fixtures keyed independently."""
    return {("rac.console" if refresh else "rac_fixture_current"): {"kind": "application", "value": value},
            "rac_fixture_report": {"kind": "untrusted", "value": UNTRUSTED}}


def completed_turn(notices, thread_id, turn_id):
    """find only a successful terminal for the selected fixture turn."""
    return any(note.get("method") == "turn/completed" and note["params"].get("threadId") == thread_id
               and note["params"]["turn"].get("id") == turn_id and note["params"]["turn"].get("status") == "completed"
               for note in notices)


def drive(rpc, fixture, cwd, observations):
    """exercise manual and inline compaction on one precisely selected conversation."""
    rpc.request("initialize", {"clientInfo": {"name": "rac-conductor-context-fixture", "version": "1"},
                               "capabilities": {"experimentalApi": True}})
    rpc.send({"method": "initialized"})
    started = rpc.request("thread/start", {"model": MODEL, "modelProvider": "fixture", "cwd": str(cwd),
                                          "developerInstructions": ROLE, "sandbox": "read-only", "approvalPolicy": "never",
                                          "environments": [], "dynamicTools": [{"name": TOOL, "description": "no-effect fixture step",
                                                                               "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}}]})
    thread_id = started["thread"]["id"]
    # start a real fixture turn with no operator data
    def start(value):
        """attach one application context revision to a disposable native turn."""
        return rpc.request("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": "fixture input", "text_elements": []}],
                                          "additionalContext": additional_context(value), "environments": []})["turn"]["id"]

    first = start(INITIAL)
    rpc.until(lambda: completed_turn(rpc.notices, thread_id, first))
    initial = fixture.samples["initial"]
    # only this exact first model sample proves the received role and context trust levels
    if exact_sample(initial, thread_id, first, "turn"):
        observations.update(developerRole=has_marker(initial, ROLE, "developer"),
                            trustedContext=has_marker(initial, INITIAL, "developer"), untrustedContext=untrusted_only(initial))
    fixture.phase = "manual"
    before = len(rpc.notices)
    ack = rpc.request("thread/compact/start", {"threadId": thread_id})
    outstanding = fixture.manual_request.wait(4)
    observations["manualAckBeforeCompletion"] = ack == {} and outstanding and compaction_turn(rpc.notices[before:], thread_id) is None
    fixture.release_manual.set()
    rpc.until(lambda: compaction_turn(rpc.notices[before:], thread_id) is not None)
    manual_turn = compaction_turn(rpc.notices[before:], thread_id)
    observations["manualCompletion"] = exact_sample(fixture.samples.get("manual-compact", {}), thread_id, manual_turn,
                                                     "compaction", "manual", "standalone_turn")
    fixture.phase = "inline"
    before = len(rpc.notices)
    inline = start(BEFORE)
    rpc.until(lambda: bool(rpc.callbacks))
    call = rpc.callbacks.pop(0)
    # respond only to the exact selected no-effect tool and never to another callback
    if not fixture_call(call, thread_id, inline):
        raise ValueError("unmatched_fixture_call")
    rpc.send({"id": call["id"], "result": {"success": True, "contentItems": [{"type": "inputText", "text": "synthetic fixture result"}]}})
    # the fixture holds native compaction while the host's current state changes
    if not fixture.inline_request.wait(7):
        raise ValueError("native_inline_not_observed")
    try:
        steered = rpc.request("turn/steer", {"threadId": thread_id, "expectedTurnId": inline, "input": [],
                                            "additionalContext": additional_context(FRESH)})
        observations["steerAccepted"] = isinstance(steered, dict) and steered.get("turnId") == inline
        # distinguish a correlated explicit native refusal from a missing or malformed result
        observations["contextOnlySteerRejected"] = isinstance(rpc.last_error, dict) and rpc.last_error.get("code") == -32600
    finally:
        fixture.release_inline.set()
    rpc.until(lambda: completed_turn(rpc.notices, thread_id, inline))
    observations["nativeInlineCompletion"] = (compaction_turn(rpc.notices[before:], thread_id) == inline
                                              and exact_sample(fixture.samples.get("inline-compact", {}), thread_id, inline,
                                                               "compaction", "auto", "mid_turn"))
    post_inline = fixture.samples.get("inline-next")
    # require a later model sample on the exact observed native turn
    if post_inline is not None and observations["nativeInlineCompletion"] and exact_sample(post_inline, thread_id, inline, "turn"):
        observations["persistedTurn"] = True
        observations["postCompactionSample"] = (fixture.inline_response_written
            and fixture.sample_order.get("inline", 0) < fixture.sample_order.get("inline-compact", 0)
            < fixture.sample_order.get("inline-next", 0))
        observations["freshPostInlineContext"] = has_marker(post_inline, FRESH, "developer") and has_marker(post_inline, ROLE, "developer")
        observations["staleBeforeRefresh"] = has_marker(post_inline, BEFORE, "developer") and not has_marker(post_inline, FRESH, "developer")


def refresh_report(observations):
    """report only this synthetic candidate handshake and never hosting readiness."""
    safe = {name: observations.get(name) is True for name in REFRESH_OBSERVATIONS}
    passed = all(safe.values())
    return {"probe": "native-context-refresh", "status": "passed" if passed else "incomplete",
            "reason": "synthetic_refresh_observed" if passed else "synthetic_refresh_unproved", "observations": safe}


def applied_before_terminal(notices, expected):
    """require the applied receipt before native completion on the same event stream."""
    # the earliest matching event wins and buffered terminal events cannot be ignored
    for note in notices:
        params = note.get("params", {})
        # only this exact thread and turn can settle the comparison
        if params.get("threadId") != expected["threadId"]:
            continue
        # an applied receipt for another window or generation is not current
        if note.get("method") == "thread/contextRefresh/applied" and params == expected:
            return True
        # successful or failed termination before applied does not satisfy the barrier
        if (note.get("method") == "turn/completed" and params.get("turn", {}).get("id") == expected["turnId"]
                or note.get("method") == "item/completed" and params.get("turnId") == expected["turnId"]
                and params.get("item", {}).get("type") == "contextCompaction"):
            return False
    return False


def drive_refresh(rpc, fixture, cwd, observations, historical=False):
    """exercise the opt-in candidate callback without user input or another turn."""
    rpc.request("initialize", {"clientInfo": {"name": "rac-conductor-refresh-fixture", "version": "1"},
                               "capabilities": {"experimentalApi": True}})
    rpc.send({"method": "initialized"})
    started = rpc.request("thread/start", {"model": MODEL, "modelProvider": "fixture", "cwd": str(cwd),
        "developerInstructions": ROLE, "sandbox": "read-only", "approvalPolicy": "never", "environments": [],
        "contextRefreshSource": "rac.console", "dynamicTools": [{"name": TOOL, "description": "no-effect fixture step",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}}]})
    thread_id = started["thread"]["id"]

    def start(value):
        """seed one real native turn with a known current source."""
        return rpc.request("turn/start", {"threadId": thread_id,
            "input": [{"type": "text", "text": "fixture input", "text_elements": []}],
            "additionalContext": additional_context(value, refresh=True)})["turn"]["id"]

    def refresh(turn_id, generation, value, checkpoint):
        """answer only the exact owned native window and reconcile its applied receipt."""
        rpc.until(lambda: bool(rpc.callbacks))
        call = rpc.callbacks.pop(0)
        params = call.get("params", {})
        # a callback from another turn or source is never answered
        if (call.get("method") != "thread/contextRefresh/request" or params.get("threadId") != thread_id
                or params.get("turnId") != turn_id or params.get("sourceId") != "rac.console"
                or not isinstance(params.get("windowId"), str) or not params["windowId"]):
            raise ValueError("unmatched_refresh_callback")
        # an unrelated round trip proves the app-server remains responsive while sampling is held
        rpc.request("thread/read", {"threadId": thread_id, "includeTurns": False})
        held = "inline-next" not in fixture.samples and not completed_turn(rpc.notices, thread_id, turn_id)
        result = {"generation": generation, "context": {"kind": "application", "value": value}}
        # only the selected new contract offers a distinct lower-trust historical source
        if historical:
            result["historicalContext"] = {"kind": "untrusted", "value": checkpoint}
        rpc.send({"id": call["id"], "result": result})
        expected = {**params, "requestId": call["id"], "generation": generation}
        rpc.until(lambda: any(note.get("method") == "thread/contextRefresh/applied"
            and note.get("params") == expected for note in rpc.notices))
        return held, applied_before_terminal(rpc.notices, expected), params["windowId"]

    first = start(INITIAL)
    rpc.until(lambda: completed_turn(rpc.notices, thread_id, first))
    fixture.phase = "manual"
    before = len(rpc.notices)
    rpc.request("thread/compact/start", {"threadId": thread_id})
    # the synthetic provider hold is not the runtime synchronization barrier
    if not fixture.manual_request.wait(4):
        raise ValueError("manual_fixture_unavailable")
    fixture.release_manual.set()
    rpc.until(lambda: bool(rpc.callbacks))
    manual_turn = rpc.callbacks[0].get("params", {}).get("turnId")
    observations["manualBarrier"], observations["manualApplied"], _manual_window = refresh(manual_turn, "fixture-manual-1", MANUAL_FRESH, HISTORICAL_MANUAL)
    rpc.until(lambda: compaction_turn(rpc.notices[before:], thread_id) == manual_turn)
    fixture.phase = "inline"
    before = len(rpc.notices)
    inline = start(BEFORE)
    rpc.until(lambda: bool(rpc.callbacks))
    call = rpc.callbacks.pop(0)
    # only the exact fixture tool may complete this synthetic no-effect step
    if not fixture_call(call, thread_id, inline):
        raise ValueError("unmatched_fixture_call")
    initial_inline = fixture.samples.get("inline", {})
    observations["preInlineCurrent"] = (exact_sample(initial_inline, thread_id, inline, "turn")
        and has_marker(initial_inline, BEFORE, "developer") and not has_marker(initial_inline, FRESH, "developer"))
    rpc.send({"id": call["id"], "result": {"success": True,
        "contentItems": [{"type": "inputText", "text": "synthetic fixture result"}]}})
    # release compaction and wait for the native post-install callback instead of steering
    if not fixture.inline_request.wait(7):
        raise ValueError("native_inline_not_observed")
    fixture.release_inline.set()
    observations["inlineBarrier"], observations["inlineApplied"], inline_window = refresh(inline, "fixture-inline-2", FRESH, HISTORICAL_INLINE)
    rpc.until(lambda: completed_turn(rpc.notices, thread_id, inline))
    sample = fixture.samples.get("inline-next", {})
    observations["sameTurn"] = (compaction_turn(rpc.notices[before:], thread_id) == inline
        and exact_refresh_sample(sample, thread_id, inline, inline_window)
        and exact_sample(fixture.samples.get("inline-compact", {}), thread_id, inline, "compaction", "auto", "mid_turn"))
    texts = [part.get("text", "") for item in sample.get("input", []) if item.get("role") == "developer"
             for part in item.get("content", []) if isinstance(part, dict)]
    observations["freshContextOnce"] = sum(text.count(FRESH) for text in texts) == 1
    observations["staleContextAbsent"] = not any(has_marker(sample, marker, "developer")
        for marker in (INITIAL, BEFORE, MANUAL_FRESH))
    observations["stableRole"] = has_marker(sample, ROLE, "developer")
    observations["untrustedPreserved"] = untrusted_only(sample)
    observations["noExtraUserMessage"] = sum(note.get("method") == "item/started"
        and note.get("params", {}).get("turnId") == inline
        and note.get("params", {}).get("item", {}).get("type") == "userMessage"
        for note in rpc.notices[before:]) == 1

    # classified historical replacements must not become enduring developer instructions
    if historical:
        observations["historicalManualUntrusted"] = (has_marker(initial_inline, HISTORICAL_MANUAL, "user")
            and not has_marker(initial_inline, HISTORICAL_MANUAL, "developer", "system"))
        observations["historicalReplacedInline"] = (has_marker(sample, HISTORICAL_INLINE, "user")
            and not has_marker(sample, HISTORICAL_MANUAL, "user", "developer", "system"))
        observations["historicalNeverPrivileged"] = not any(has_marker(payload, marker, "developer", "system")
            for payload in (initial_inline, sample) for marker in (HISTORICAL_MANUAL, HISTORICAL_INLINE))
    return thread_id


def historical_report(observations):
    """keep optional historical restoration proof separate from existing candidate support."""
    fields = (*REFRESH_OBSERVATIONS, *COLD_OBSERVATIONS, *HISTORICAL_OBSERVATIONS)
    safe = {name: observations.get(name) is True for name in fields}
    passed = all(safe.values())
    return {"probe": "native-context-historical", "status": "passed" if passed else "incomplete",
            "reason": "synthetic_historical_restore_observed" if passed else "synthetic_historical_restore_unproved", "observations": safe}


def cold_report(observations):
    """require both compaction and cold restoration evidence without granting hosting."""
    safe = {name: observations.get(name) is True for name in (*REFRESH_OBSERVATIONS, *COLD_OBSERVATIONS)}
    passed = all(safe.values())
    return {"probe": "native-context-cold-resume", "status": "passed" if passed else "incomplete",
            "reason": "synthetic_cold_resume_observed" if passed else "synthetic_cold_resume_unproved", "observations": safe}


def drive_cold(rpc, fixture, thread_id, observations, historical=False):
    """restore one protected conversation through a new native process and fresh callback."""
    rpc.request("initialize", {"clientInfo": {"name": "rac-conductor-cold-fixture", "version": "1"},
                               "capabilities": {"experimentalApi": True}})
    rpc.send({"method": "initialized"})
    fixture.phase = "cold"
    rpc.sequence += 1
    resume_id = rpc.sequence
    rpc.send({"id": resume_id, "method": "thread/resume",
              "params": {"threadId": thread_id, "contextRefreshSource": "rac.console"}})
    rpc.until(lambda: bool(rpc.callbacks) or resume_id in rpc.responses)
    # an early success response is not evidence of a cold sampling barrier
    if not rpc.callbacks:
        raise ValueError("cold_refresh_callback_missing")
    callback = rpc.callbacks.pop(0)
    params = callback.get("params", {})
    # no invented turn id or alternate source can be accepted
    if (callback.get("method") != "thread/contextRefresh/request" or params.get("threadId") != thread_id
            or params.get("turnId", "missing") is not None or params.get("reason") != "resume"
            or params.get("sourceId") != "rac.console" or not isinstance(params.get("windowId"), str)
            or not params["windowId"]):
        raise ValueError("cold_refresh_binding_invalid")
    # a separate queue confirms the blocked native process is responsive without deadlocking resume
    loaded = rpc.request("thread/loaded/list", {})
    observations["coldBarrier"] = (isinstance(loaded, dict) and resume_id not in rpc.responses
                                    and "cold" not in fixture.samples)
    observations["coldNoSyntheticTurn"] = not any(note.get("method") == "turn/started" for note in rpc.notices)
    generation = "fixture-cold-3"
    expected = {**params, "requestId": callback["id"], "generation": generation}
    rpc.send({"id": callback["id"], "result": {"generation": generation,
              "context": {"kind": "application", "value": COLD_FRESH}}})
    rpc.until(lambda: resume_id in rpc.responses)
    response = rpc.responses.pop(resume_id)
    observations["coldAppliedBeforeResume"] = cold_applied_before_response(rpc.envelopes, expected, resume_id)
    observations["coldSameConversation"] = response.get("result", {}).get("thread", {}).get("id") == thread_id
    turn = rpc.request("turn/start", {"threadId": thread_id,
        "input": [{"type": "text", "text": "fixture cold input", "text_elements": []}]})["turn"]["id"]
    rpc.until(lambda: bool(rpc.callbacks))
    call = rpc.callbacks.pop(0)
    observations["coldToolCallback"] = fixture_call(call, thread_id, turn)
    # reply only after exact native thread and turn correlation
    if not observations["coldToolCallback"]:
        raise ValueError("cold_tool_binding_invalid")
    rpc.send({"id": call["id"], "result": {"success": True,
        "contentItems": [{"type": "inputText", "text": "synthetic cold fixture result"}]}})
    rpc.until(lambda: completed_turn(rpc.notices, thread_id, turn))
    sample = fixture.samples.get("cold", {})
    texts = [part.get("text", "") for item in sample.get("input", []) if item.get("role") == "developer"
             for part in item.get("content", []) if isinstance(part, dict)]
    observations["coldFreshContextOnce"] = (exact_refresh_sample(sample, thread_id, turn, params["windowId"])
                                             and sum(text.count(COLD_FRESH) for text in texts) == 1)
    observations["coldStaleContextAbsent"] = not any(has_marker(sample, marker, "developer")
        for marker in (INITIAL, BEFORE, MANUAL_FRESH, FRESH))
    observations["coldStableRole"] = has_marker(sample, ROLE, "developer")
    observations["coldUntrustedPreserved"] = untrusted_only(sample)
    observations["coldToolCatalog"] = any(tool.get("type") == "function" and tool.get("name") == TOOL
        for tool in sample.get("tools", []) if isinstance(tool, dict))
    observations["coldFirstTurnCompleted"] = completed_turn(rpc.notices, thread_id, turn)
    # omitting historicalContext on cold callback must preserve the prior classified source
    if historical:
        observations["historicalPreservedCold"] = (has_marker(sample, HISTORICAL_INLINE, "user")
            and not has_marker(sample, HISTORICAL_MANUAL, "user", "developer", "system"))
        observations["historicalNeverPrivileged"] = (observations.get("historicalNeverPrivileged") is True
            and not any(has_marker(sample, marker, "developer", "system") for marker in (HISTORICAL_MANUAL, HISTORICAL_INLINE)))


def cold_applied_before_response(envelopes, expected, resume_id):
    """require the exact cold applied generation before the successful resume response."""
    # retain one stream order instead of inferring ordering across separate queues
    for value in envelopes:
        # a native receipt must carry all cold fields including the absent turn
        if value.get("method") == "thread/contextRefresh/applied" and value.get("params") == expected:
            return True
        # any resume response before the receipt invalidates the barrier claim
        if value.get("method") is None and value.get("id") == resume_id:
            return False
    return False


def run_probe(binary, root, outer_namespace, shared, refresh=False, cold=False, historical=False):
    """launch no model traffic until the minimal private-network boundary is checked."""
    current = os.readlink("/proc/self/ns/net")
    interfaces = sorted(name for _, name in socket.if_nameindex())
    # caller-supplied selectors may not forward arbitrary binaries, roots, or endpoints
    if binary != Path("/runtime/codex") or root != Path("/fixture") or not shared.private_network(outer_namespace, current, interfaces):
        raise ValueError("fixture_namespace_unavailable")
    shared.verify_loopback()
    home = root / "context-home"
    cwd = root / "context-cwd"
    home.mkdir(mode=0o700)
    cwd.mkdir(mode=0o700)
    fixture = Fixture()
    worker = threading.Thread(target=fixture.serve_forever, daemon=True)
    worker.start()
    observations = {}
    try:
        port = fixture.server_address[1]
        (home / "config.toml").write_text(
            f'model = "{MODEL}"\nmodel_provider = "fixture"\nmodel_auto_compact_token_limit = 10000\n'
            f'compact_prompt = "{FOCUS}"\ncheck_for_update_on_startup = false\nweb_search = "disabled"\n'
            '[analytics]\nenabled = false\n[feedback]\nenabled = false\n[agents]\nenabled = false\n'
            '[model_providers.fixture]\nname = "Local context fixture"\nwire_api = "responses"\n'
            f'base_url = "http://127.0.0.1:{port}/v1"\nrequires_openai_auth = false\nrequest_max_retries = 0\nstream_max_retries = 0\n'
        )
        command = [
            "/usr/bin/bwrap", "--die-with-parent", "--new-session", "--unshare-pid", "--clearenv",
            "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
            "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
            "--ro-bind", str(binary), "/runtime/codex", "--proc", "/proc", "--dev", "/dev",
            "--size", str(8 * 1024 * 1024), "--tmpfs", "/tmp", "--bind", str(root), str(root),
            "--setenv", "HOME", str(home), "--setenv", "CODEX_HOME", str(home),
            "--setenv", "XDG_CONFIG_HOME", str(home / "xdg-config"),
            "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8", "--setenv", "TMPDIR", "/tmp",
            "--chdir", str(cwd), str(binary), "app-server", "--strict-config", "--listen", "stdio://"
        ]
        env = {"HOME": str(home), "CODEX_HOME": str(home), "XDG_CONFIG_HOME": str(home / "xdg-config"),
               "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TMPDIR": "/tmp"}
        # start exactly one model fixture process with no ambient environment or credential sources
        with subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
            rpc = rpc_client(shared.Rpc, child, refresh=refresh)
            try:
                # the candidate route is opt-in and leaves the stock counterexample unchanged
                if refresh:
                    thread_id = drive_refresh(rpc, fixture, cwd, observations, historical=historical)
                else:
                    drive(rpc, fixture, cwd, observations)
            finally:
                rpc.close()
                # stop only the exact fixture child before collecting its bounded result
                if child.poll() is None:
                    child.kill()
        # the second process reads the same private native rollout and never copies history
        if cold and refresh:
            with subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
                rpc = rpc_client(shared.Rpc, child, refresh=True)
                try:
                    drive_cold(rpc, fixture, thread_id, observations, historical=historical)
                finally:
                    rpc.close()
                    # retire only this exact disposable native process
                    if child.poll() is None:
                        child.kill()
        return historical_report(observations) if historical else cold_report(observations) if cold else refresh_report(observations) if refresh else report(observations)
    except (AttributeError, KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError, RecursionError):
        # preserve independent observed evidence but never print private native diagnostics
        return historical_report(observations) if historical else cold_report(observations) if cold else refresh_report(observations) if refresh else report(observations, unavailable=True)
    finally:
        fixture.release_manual.set()
        fixture.release_inline.set()
        fixture.shutdown()
        fixture.server_close()
        worker.join(timeout=2)


def main():
    """emit a redacted bounded diagnostic from the exact mounted fixture view."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--outer-net-namespace", required=True)
    parser.add_argument("--context-refresh", action="store_true")
    parser.add_argument("--cold-resume", action="store_true")
    parser.add_argument("--historical-context", action="store_true")
    args = parser.parse_args()
    try:
        spec = importlib.util.spec_from_file_location("conductor_auth_fixture", "/probe/auth-probe.py")
        shared = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(shared)
        evidence = run_probe(args.codex, args.root, args.outer_net_namespace, shared, refresh=args.context_refresh, cold=args.cold_resume, historical=args.historical_context)
    except (AttributeError, ImportError, OSError, ValueError):
        evidence = historical_report({}) if args.historical_context else cold_report({}) if args.cold_resume else refresh_report({}) if args.context_refresh else report({}, unavailable=True)
    print(json.dumps(evidence, separators=(",", ":")))
    return 0


# only a fixed outer qualification command should start this contained worker
if __name__ == "__main__":
    raise SystemExit(main())
