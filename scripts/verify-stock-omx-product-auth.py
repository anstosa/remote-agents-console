#!/usr/bin/env python3
"""Qualify fresh device authentication on the exact already-proved product holder."""
from __future__ import annotations

import json
import os
import re
import time
from urllib.parse import urlsplit

SCHEMA = "rac-stock-omx-product-same-holder-auth/v1"
REFUSALS = frozenset({
    "start-already-requested", "start-refused", "start-response", "completion-response", "completion-failed",
    "completion-duplicate", "account-read", "account-type", "cancelled", "transport", "qualification-incomplete",
    "unexpected-notice", "unexpected-request", "qualification-refused",
})


def publish_request(path, value):
    """Publish one complete private request without replacing an earlier operation."""
    temporary = path.with_suffix(".json.tmp")
    raw = json.dumps(value, separators=(",", ":")).encode()
    with temporary.open("xb") as handle:
        os.fchmod(handle.fileno(), 0o600)
        handle.write(raw)
        handle.flush()
        os.fsync(handle.fileno())
    try:
        os.link(temporary, path)
    finally:
        temporary.unlink()


def read_frame(path, wrapper, h1):
    """Read one bounded private machine frame without exposing its content."""
    h1.private_file(path)
    row = wrapper.read_limited_json(path, 4096)
    h1.require(isinstance(row, dict) and row.get("schema") == SCHEMA, "same-holder-auth-frame")
    return row


def verify_device(row, thread_id, h1):
    """Accept only the native device instructions correlated to the proved thread."""
    h1.require(set(row) == {"schema", "threadId", "verificationUrl", "userCode"} and row.get("schema") == SCHEMA and row.get("threadId") == thread_id, "same-holder-auth-device")
    url, code = row.get("verificationUrl"), row.get("userCode")
    parsed = urlsplit(url) if isinstance(url, str) else None
    h1.require(parsed is not None and parsed.scheme == "https" and parsed.netloc == "auth.openai.com" and parsed.path == "/codex/device" and not parsed.query and not parsed.fragment, "same-holder-auth-device")
    h1.require(isinstance(code, str) and re.fullmatch(r"[A-Z0-9-]{4,64}", code) is not None, "same-holder-auth-device")
    return {"verificationUrl": url, "userCode": code}


def verify_result(row, thread_id, h1):
    """Require the exact holder's stock account readback, never a guessed outcome."""
    h1.require(row.get("schema") == SCHEMA and row.get("threadId") == thread_id, "same-holder-auth-result")
    if row.get("status") == "refused":
        # retain only the bounded source-owned failure category
        category = row.get("category")
        h1.require(set(row) == {"schema", "threadId", "status", "category"} and isinstance(category, str) and category in REFUSALS, "same-holder-auth-result")
        raise h1.ProductHarnessFailure("same-holder-auth-" + category)
    h1.require(row == {"schema": SCHEMA, "threadId": thread_id, "status": "authenticated", "accountType": "chatgpt"}, "same-holder-auth-result")


def authenticate_proved_holder(scope, wrapper, h1, real, browser, owner_receipt, gate_receipt, processes):
    """Open exactly one native same-holder login after the supervisor's owner gate."""
    thread = browser.get("conversationId")
    agent = browser.get("agentId")
    h1.require(isinstance(thread, str) and 0 < len(thread) <= 160 and isinstance(agent, str) and 0 < len(agent) <= 160, "same-holder-auth-owner")
    h1.require(isinstance(owner_receipt, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", owner_receipt) is not None and isinstance(gate_receipt, str) and re.fullmatch(r"[a-f0-9]{64}", gate_receipt) is not None, "same-holder-auth-owner")
    evidence = scope.subpaths["evidence"]
    request, device, result = (evidence / name for name in ("product-auth-request.json", "product-auth-device.json", "product-auth-result.json"))
    # the exact private profile must still be unauthenticated before this one-use request
    h1.require(real.observe_auth_file(scope.subpaths["codexHome"]) == {"state": "absent"}, "same-holder-auth-fresh")
    h1.require(all(not path.exists() and not path.is_symlink() for path in (request, device, result)), "same-holder-auth-fresh")
    publish_request(request, {"schema": SCHEMA, "threadId": thread, "agentId": agent, "ownerReceiptSha256": owner_receipt, "gateReceiptSha256": gate_receipt})
    deadline = time.monotonic() + 90
    # machine readiness can be bounded before the device instructions are displayed
    while not device.exists() and not device.is_symlink():
        if result.exists() or result.is_symlink():
            verify_result(read_frame(result, wrapper, h1), thread, h1)
            raise h1.ProductHarnessFailure("same-holder-auth-device-missing")
        h1.require(all(process.poll() is None for process in processes) and time.monotonic() < deadline, "same-holder-auth-device-readiness")
        time.sleep(0.1)
    instructions = verify_device(read_frame(device, wrapper, h1), thread, h1)
    # consume the transient code file; only the real operator event may display its contents
    device.unlink()
    real.emit_operator_event({"schema": SCHEMA, "type": "device-login-required", **instructions})
    del instructions
    # no human deadline or default: wait for actual native completion or process failure
    while not result.exists() and not result.is_symlink():
        h1.require(all(process.poll() is None for process in processes), "same-holder-auth-owner-lost")
        time.sleep(0.1)
    verify_result(read_frame(result, wrapper, h1), thread, h1)
    observed = real.observe_auth_file(scope.subpaths["codexHome"])
    h1.require(observed.get("state") == "regular-private" and observed.get("bytesBucket", 0) >= 64, "same-holder-auth-private-file")
    return {"freshDeviceLogin": True, "sameSelectedHolder": True, "accountType": "chatgpt", "privateAuthFile": True, "additionalThreadStartRequests": 0, "additionalTurnStartRequests": 0}
