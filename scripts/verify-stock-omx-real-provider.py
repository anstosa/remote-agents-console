#!/usr/bin/env python3
"""Qualify one supervised stock OMX real-provider question in a private fixture.

Importing this module performs no launch, socket operation, authentication, or
network request. The executable path is intentionally limited to fresh device
login, one stopped New owner turn, and one operator-answered native question.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import select
import socket
import stat
import subprocess
import sys
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import urlsplit

CONTROL_SCHEMA = "rac-stock-omx-real-provider-control/v1"
OWNER_SCHEMA = "rac-stock-omx-real-provider-owner/v1"
REPORT_SCHEMA = "rac-stock-omx-real-provider-report/v1"
APPROVED_REVIEW_DIGEST = "sha256:86e8161b3776919e0932768c2ea2fb339695dbb14de5b38b972b6c835e4585c2"
REVIEW_ARTIFACT = Path(__file__).resolve().parents[1] / "docs/native-omx-stock-real-provider-review.json"
SOL_REVIEW_ARTIFACT = Path(__file__).resolve().parents[1] / "docs/native-omx-stock-real-provider-gpt-6-2-sol-review.json"
# exact separately reviewed and operator-approved replacement digest
SOL_REVIEW_DIGEST = "sha256:382a36ee7e3cd8ce5f18880406d61a4d2e4d8b16f7636f7a53fe3b1432a4bbe4"
DEFAULT_REVIEW_MODEL = "gpt-5.5"
SOL_REVIEW_MODEL = "gpt-6.2-sol"
MAX_CONTROL_BYTES = 8 * 1024
MAX_OPERATOR_BYTES = 64 * 1024
QUESTION_PROMPT = (
    "Use the native request_user_input tool exactly once. Ask which harmless qualification label "
    "the operator wants recorded, with header 'Qualification', id 'label', and choices 'Alpha' and "
    "'Beta'. Do not choose or infer an answer. After the operator answers, reply with only the chosen label."
)
QUESTION_FEATURE_WARNING_TEMPLATE = (
    "Under-development features enabled: default_mode_request_user_input. Under-development features "
    "are incomplete and may behave unpredictably. To suppress this warning, set "
    "`suppress_unstable_features_warning = true` in {config_path}."
)
SAFE_NATIVE_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}")
AUTH_MODES = {
    "apikey", "chatgpt", "chatgptAuthTokens", "headers", "agentIdentity",
    "personalAccessToken", "bedrockApiKey", "bedrockAccessKeys",
}
PLAN_TYPES = {
    "free", "go", "plus", "pro", "prolite", "promax", "team",
    "self_serve_business_prolite", "self_serve_business_usage_based", "business", "ent26",
    "enterprise_cbp_automation", "enterprise_cbp_usage_based", "enterprise", "edu",
    "edu_plus", "edu_pro", "sci", "sci_plus", "unknown",
}


class RealProviderFailure(RuntimeError):
    """Retain one bounded evidence gate without private diagnostic content."""

    def __init__(self, gate: str, reason: str) -> None:
        """Store a typed safe failure."""
        super().__init__(reason)
        self.gate = gate
        self.reason = reason


def load_script(name: str, filename: str):
    """Load one adjacent reviewed helper without executing its main entrypoint."""
    path = Path(__file__).with_name(filename)
    spec = importlib.util.spec_from_file_location(name, path)
    # reject missing helper metadata
    if spec is None or spec.loader is None:
        raise RealProviderFailure("runner-loader", f"{filename} is unavailable")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def json_bytes(value: Any) -> bytes:
    """Serialize one canonical digest or wire object."""
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sha256_hex(raw: bytes) -> str:
    """Return one lowercase unprefixed SHA-256 digest."""
    return hashlib.sha256(raw).hexdigest()


def safe_id(value: Any, label: str) -> str:
    """Require one bounded opaque native identifier."""
    # opaque ids are never interpreted as authority
    if not isinstance(value, str) or not value or len(value) > 256:
        raise RealProviderFailure("native-identity", f"{label} is missing or invalid")
    return value


def size_bucket(size: int, maximum: int = 16_384) -> int:
    """Round one non-secret byte count upward to a coarse bounded power of two."""
    return min(maximum, max(64, 1 << max(0, size - 1).bit_length()))


def observe_auth_file(profile: Path) -> dict[str, Any]:
    """Describe auth.json metadata without opening or retaining credential bytes."""
    path = profile / "auth.json"
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        return {"state": "absent"}
    private = stat.S_ISREG(metadata.st_mode) and not path.is_symlink() and metadata.st_uid == os.getuid() and stat.S_IMODE(metadata.st_mode) == 0o600
    return {
        "state": "regular-private" if private else "invalid-metadata",
        "bytesBucket": size_bucket(metadata.st_size),
    }


def effective_auth_store(result: Mapping[str, Any]) -> str:
    """Project a known native credential-store enum without guessing a default."""
    config = result.get("config")
    value = config.get("cli_auth_credentials_store") if isinstance(config, Mapping) else None
    return value if value in {"file", "keyring", "auto", "ephemeral"} else "unreported"


def validate_proxy_url(raw: str) -> str:
    """Accept only one explicit loopback HTTP bridge URL."""
    try:
        parsed = urlsplit(raw)
        port = parsed.port
    except ValueError as error:
        raise RealProviderFailure("egress-proxy", "private egress proxy URL is malformed") from error
    # credentials, paths and alternate hosts widen the reviewed relay
    if (
        parsed.scheme != "http" or parsed.hostname != "127.0.0.1"
        or parsed.username is not None or parsed.password is not None
        or parsed.path not in {"", "/"} or parsed.query or parsed.fragment
        or port is None or not 1 <= port <= 65535
    ):
        raise RealProviderFailure("egress-proxy", "private egress proxy URL is not exact loopback HTTP")
    return f"http://127.0.0.1:{port}"


def read_phase_secret(path: Path) -> str:
    """Consume one owner-only phase nonce before any stock child exists."""
    metadata = path.lstat()
    # the secret is single-use regular state in the disposable fixture
    if (
        not path.is_absolute() or path.is_symlink() or not stat.S_ISREG(metadata.st_mode)
        or metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) != 0o600
        or metadata.st_size < 32 or metadata.st_size > 256
    ):
        raise RealProviderFailure("egress-control-secret", "phase secret file is not exact owner-only state")
    raw = path.read_bytes()
    try:
        value = raw.decode("ascii").rstrip("\n")
    except UnicodeDecodeError as error:
        raise RealProviderFailure("egress-control-secret", "phase secret is not ASCII") from error
    if re.fullmatch(r"[A-Za-z0-9_-]{32,192}", value) is None or raw not in {value.encode(), value.encode() + b"\n"}:
        raise RealProviderFailure("egress-control-secret", "phase secret format is invalid")
    # unlink only the unchanged exact inode after reading
    current = path.lstat()
    if (current.st_dev, current.st_ino, current.st_size) != (metadata.st_dev, metadata.st_ino, metadata.st_size):
        raise RealProviderFailure("egress-control-secret", "phase secret identity changed while reading")
    path.unlink()
    return value


def exact_control_socket(path: Path) -> None:
    """Validate the supervisor's fixed private Unix listener before connecting."""
    metadata = path.lstat()
    parent = path.parent.lstat()
    # only one owner-private socket may carry the phase transition
    if (
        not path.is_absolute() or path.is_symlink() or not stat.S_ISSOCK(metadata.st_mode)
        or metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) != 0o600
        or not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid()
        or stat.S_IMODE(parent.st_mode) != 0o700
    ):
        raise RealProviderFailure("egress-control", "model-gate control socket is not exact private state")


def socket_json(channel: socket.socket, payload: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Exchange one bounded canonical JSON control packet."""
    # send only fixed typed control metadata
    if payload is not None:
        encoded = json_bytes(payload)
        if len(encoded) > MAX_CONTROL_BYTES or channel.send(encoded) != len(encoded):
            raise RealProviderFailure("egress-control", "supervisor control request was not sent exactly")
    # control traffic has a machine deadline, never a human-answer deadline
    deadline = time.monotonic() + 10
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RealProviderFailure("egress-control", "supervisor control response was not observed")
        readable, _, _ = select.select([channel], [], [], remaining)
        if not readable:
            raise RealProviderFailure("egress-control", "supervisor control response was not observed")
        raw, ancillary, flags, _ = channel.recvmsg(MAX_CONTROL_BYTES + 1, 1)
        if not raw:
            raise RealProviderFailure("egress-control", "supervisor control channel closed early")
        if ancillary or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or len(raw) > MAX_CONTROL_BYTES:
            raise RealProviderFailure("egress-control", "supervisor control frame exceeded its bound")
        break
    if raw != raw.strip() or not raw.startswith(b"{") or not raw.endswith(b"}"):
        raise RealProviderFailure("egress-control", "supervisor control framing is invalid")
    try:
        value = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RealProviderFailure("egress-control", "supervisor control JSON is invalid") from error
    if not isinstance(value, dict):
        raise RealProviderFailure("egress-control", "supervisor control response is not an object")
    return value


def open_model_gate(control_path: Path, nonce: str, scope_digest: str, owner: Mapping[str, Any], digest: str = APPROVED_REVIEW_DIGEST) -> str:
    """Open model egress only after sending the exact stopped-owner receipt."""
    exact_control_socket(control_path)
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as channel:
        channel.connect(str(control_path))
        hello = socket_json(channel)
        expected_hello = {
            "schema": CONTROL_SCHEMA, "type": "hello", "nonce": nonce,
            "reviewDigest": digest,
        }
        if hello != expected_hello:
            raise RealProviderFailure("egress-control", "supervisor hello did not match this qualification")
        request = {
            "schema": CONTROL_SCHEMA, "type": "owner-proved", "nonce": nonce,
            "runnerPid": os.getpid(), "threadId": owner["threadId"], "ownerState": "stopped",
            "scopeReceiptSha256": scope_digest, "ownerReceiptSha256": owner["ownerReceiptSha256"],
            "reviewDigest": digest,
        }
        reply = socket_json(channel, request)
    expected_keys = {"schema", "type", "nonce", "gateReceiptSha256"}
    if (
        set(reply) != expected_keys or reply.get("schema") != CONTROL_SCHEMA
        or reply.get("type") != "model-gate-opened" or reply.get("nonce") != nonce
        or not isinstance(reply.get("gateReceiptSha256"), str)
        or re.fullmatch(r"[0-9a-f]{64}", reply["gateReceiptSha256"]) is None
    ):
        raise RealProviderFailure("egress-control", "model-gate acknowledgement is invalid")
    return reply["gateReceiptSha256"]


class InteractiveJsonlClient:
    """Extend the reviewed strict client with indefinite callback waits."""

    def __init__(self, base: Any, wrapper: Any) -> None:
        """Retain one reviewed strict transport and its parser limits."""
        self.base = base
        self.wrapper = wrapper

    @property
    def notifications(self) -> list[dict[str, Any]]:
        """Expose retained native notifications."""
        return self.base.notifications

    def request(self, method: str, params: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """Send one bounded request without exposing native provider error text."""
        return self._result(method, self.base.request_raw(method, params))

    def _result(self, method: str, response: Mapping[str, Any]) -> dict[str, Any]:
        """Project only a safe method and numeric code from an RPC failure."""
        if "error" in response:
            error = response.get("error")
            code = error.get("code") if isinstance(error, Mapping) else None
            safe_code = code if type(code) is int and -(2**31) <= code < 2**31 else "unclassified"
            raise RealProviderFailure("native-rpc", f"{method} returned JSON-RPC error code={safe_code}")
        result = response.get("result")
        if not isinstance(result, dict):
            raise RealProviderFailure("native-rpc", f"{method} omitted an object result")
        return result

    def request_with_interleaved(
        self, method: str, params: Mapping[str, Any], thread_id: str,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        """Preserve exact question-turn events that race ahead of the response."""
        request_id = self.base.next_id
        self.base.next_id += 1
        self.base._write({"jsonrpc": "2.0", "id": request_id, "method": method, "params": dict(params)})
        deadline = time.monotonic() + self.wrapper.RPC_TIMEOUT_SECONDS
        interleaved: list[dict[str, Any]] = []
        while True:
            message = self.base.read_message(deadline)
            response_id = message.get("id")
            if "id" in message and "method" in message:
                callback_params = message.get("params")
                # only one blocking question for this selected thread may race the turn response
                if (
                    method != "turn/start" or any("id" in prior and "method" in prior for prior in interleaved)
                    or message.get("method") != "item/tool/requestUserInput"
                    or not isinstance(callback_params, Mapping) or callback_params.get("threadId") != thread_id
                    or callback_params.get("isBlocking") is not True or callback_params.get("autoResolutionMs") is not None
                ):
                    raise RealProviderFailure("unexpected-callback", "turn/start received an unreviewed native callback")
                interleaved.append(message)
                continue
            if type(response_id) is int:
                if response_id != request_id:
                    raise RealProviderFailure("protocol", "native response id did not match turn/start")
                return self._result(method, message), interleaved
            if "id" in message or not isinstance(message.get("method"), str):
                raise RealProviderFailure("protocol", "turn/start received an invalid native envelope")
            if len(interleaved) >= 256:
                raise RealProviderFailure("bounded-output", "turn/start emitted too many interleaved events")
            interleaved.append(message)

    def read_forever(self) -> dict[str, Any]:
        """Wait without a human-response deadline for one strict native frame."""
        # only native stream activity, not an operator answer, drives this wait
        while b"\n" not in self.base.buffer:
            readable, _, _ = select.select([self.base.reader_fd], [], [], None)
            if not readable:
                continue
            block = os.read(self.base.reader_fd, 64 * 1024)
            if not block:
                raise RealProviderFailure("protocol", "native stream closed with qualification pending")
            self.base.total_bytes += len(block)
            if self.base.total_bytes > self.wrapper.MAX_PROTOCOL_BYTES:
                raise RealProviderFailure("bounded-output", "native protocol exceeded its byte bound")
            self.base.buffer.extend(block)
            if len(self.base.buffer) > self.wrapper.MAX_PROTOCOL_LINE_BYTES:
                raise RealProviderFailure("bounded-output", "native protocol emitted an oversized frame")
        raw, _, remainder = self.base.buffer.partition(b"\n")
        self.base.buffer = bytearray(remainder)
        if not raw or raw != raw.strip() or not raw.startswith(b"{") or not raw.endswith(b"}"):
            raise RealProviderFailure("protocol", "native protocol framing is invalid")
        try:
            value = json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise RealProviderFailure("protocol", "native protocol JSON is invalid") from error
        if not isinstance(value, dict) or not (isinstance(value.get("id"), (str, int)) or isinstance(value.get("method"), str)):
            raise RealProviderFailure("protocol", "native protocol envelope is invalid")
        return value

    def respond(self, request: Mapping[str, Any], result: Mapping[str, Any]) -> None:
        """Answer only the exact observed server request id."""
        request_id = request.get("id")
        # boolean ids are not valid JSON-RPC correlation values here
        if isinstance(request_id, bool) or not isinstance(request_id, (str, int)):
            raise RealProviderFailure("operator-answer", "native callback id is invalid")
        self.base._write({"jsonrpc": "2.0", "id": request_id, "result": dict(result)})


def emit_operator_event(event: Mapping[str, Any]) -> None:
    """Flush one typed operator-visible event without model or credential text."""
    print(json.dumps(event, sort_keys=True), flush=True)


def classify_login_failure(value: Any) -> dict[str, Any]:
    """Map installed native login errors to fixed redacted diagnostic categories."""
    if not isinstance(value, str) or not value or len(value) > 16 * 1024:
        return {"category": "missing-or-malformed-native-error"}
    lowered = value.lower()
    status = None
    # extract a status only beside a recognized HTTP/status marker
    match = re.search(r"(?:status(?: code)?|http)[^0-9]{0,24}([1-5][0-9]{2})(?:\b|$)", lowered)
    if match is not None:
        status = int(match.group(1))
    os_error_match = re.search(r"(?:os error|error code)[^0-9]{0,8}([0-9]{1,4})(?:\b|$)", lowered)
    os_error = int(os_error_match.group(1)) if os_error_match is not None else None
    # classify the installed device-flow stages without retaining provider prose
    if "read-only file system" in lowered or os_error == 30:
        category = "auth-store-read-only"
    elif "permission denied" in lowered or "operation not permitted" in lowered or os_error in {1, 13}:
        category = "auth-store-permission-denied"
    elif "no space left on device" in lowered or "disk quota exceeded" in lowered or os_error in {28, 122}:
        category = "auth-store-capacity-exhausted"
    elif "cross-device link" in lowered or "invalid cross-device" in lowered or os_error == 18:
        category = "auth-store-cross-device-commit"
    elif "no such file or directory" in lowered or os_error == 2:
        category = "local-path-missing"
    elif "device auth timed out after 15 minutes" in lowered:
        category = "device-code-expired"
    elif "login was not completed" in lowered or "login cancelled" in lowered or "login canceled" in lowered:
        category = "login-cancelled-or-superseded"
    elif "invalid_grant" in lowered:
        category = "oauth-grant-rejected"
    elif "access_denied" in lowered:
        category = "oauth-access-denied"
    elif "invalid jwt" in lowered or "invalid id token" in lowered:
        category = "identity-token-invalid"
    elif "persist task failed" in lowered:
        category = "credential-persistence-task-failed"
    elif ("database" in lowered or "sqlite" in lowered) and any(marker in lowered for marker in ("auth", "storage", "persist")):
        category = "auth-storage-database-failed"
    elif "device code exchange failed" in lowered:
        category = "oauth-token-exchange-failed"
    elif "device auth failed with status" in lowered:
        category = "device-token-poll-http-failed"
    elif lowered.startswith("login server error:"):
        category = "app-server-login-wrapper-failed"
    elif "error sending request" in lowered or any(marker in lowered for marker in ("connection refused", "dns error", "tls", "certificate", "proxy error")):
        category = "auth-transport-failed"
    elif any(marker in lowered for marker in ("failed to persist", "failed to write", "credential store", "auth storage", "keyring", "auth.json")):
        category = "credential-persistence-failed"
    elif any(marker in lowered for marker in ("workspace is not allowed", "workspace not allowed", "workspace required", "forced workspace")):
        category = "workspace-policy-denied"
    elif any(marker in lowered for marker in ("failed to read response body", "error decoding response body", "failed to parse", "expected value", "missing field", "invalid type", "eof while parsing")):
        category = "malformed-auth-response"
    else:
        category = "unclassified-native-login-failure"
    result = {"category": category}
    if status is not None:
        result["httpStatus"] = status
    if category == "unclassified-native-login-failure":
        # a digest supports offline equality checks without retaining error prose
        result["nativeErrorSha256"] = sha256_hex(value.encode("utf-8"))
        result["nativeErrorSizeBucket"] = size_bucket(len(value.encode("utf-8")))
        if os_error is not None:
            result["osError"] = os_error
    return result


def known_login_lifecycle_notification(message: Mapping[str, Any], thread_id: str) -> bool:
    """Validate one source-pinned harmless login refresh notification."""
    method = message.get("method")
    if method not in {
        "mcpServer/startupStatus/updated", "account/updated", "account/rateLimits/updated",
        "app/list/updated", "remoteControl/status/changed", "configWarning", "deprecationNotice", "warning",
    }:
        return False
    params = message.get("params")
    valid = "id" not in message and isinstance(params, Mapping)
    if valid and method == "mcpServer/startupStatus/updated":
        allowed = {"threadId", "name", "environmentId", "status", "durationMs", "error", "failureReason"}
        valid = (
            {"threadId", "name", "status"} <= set(params) <= allowed
            and params.get("threadId") in {None, thread_id}
            and isinstance(params.get("name"), str) and SAFE_NATIVE_TOKEN.fullmatch(params["name"]) is not None
            and (params.get("environmentId") is None or isinstance(params.get("environmentId"), str) and SAFE_NATIVE_TOKEN.fullmatch(params["environmentId"]) is not None)
            and params.get("status") in {"starting", "ready", "failed", "cancelled"}
            and (params.get("durationMs") is None or type(params.get("durationMs")) is int and 0 <= params["durationMs"] <= 86_400_000)
            and (params.get("error") is None or isinstance(params.get("error"), str) and len(params["error"]) <= 16_384)
            and params.get("failureReason") in {None, "reauthenticationRequired"}
        )
    elif valid and method == "account/updated":
        valid = (
            set(params) == {"authMode", "planType", "reason"}
            and params.get("authMode") in AUTH_MODES | {None}
            and params.get("planType") in PLAN_TYPES | {None}
            and params.get("reason") in {None, "workspaceRoutingReady", "unknown"}
        )
    elif valid and method == "account/rateLimits/updated":
        rate_limits = params.get("rateLimits")
        valid = (
            set(params) == {"rateLimits"} and isinstance(rate_limits, Mapping)
            and set(rate_limits) == {
                "limitId", "limitName", "normalModelSlug", "primary", "secondary", "credits",
                "individualLimit", "spendControlReached", "planType", "rateLimitReachedType",
            }
            and rate_limits.get("planType") in PLAN_TYPES | {None}
            and len(json_bytes(params)) <= 64 * 1024
        )
    elif valid and method == "app/list/updated":
        valid = set(params) == {"data"} and isinstance(params.get("data"), list) and len(params["data"]) <= 256 and len(json_bytes(params)) <= 256 * 1024
    elif valid and method == "remoteControl/status/changed":
        valid = (
            set(params) == {"status", "serverName", "installationId", "environmentId"}
            and params.get("status") in {"disabled", "connecting", "connected", "errored"}
            and all(isinstance(params.get(key), str) and SAFE_NATIVE_TOKEN.fullmatch(params[key]) is not None for key in ("serverName", "installationId"))
            and (params.get("environmentId") is None or isinstance(params.get("environmentId"), str) and SAFE_NATIVE_TOKEN.fullmatch(params["environmentId"]) is not None)
        )
    elif valid and method == "configWarning":
        allowed = {"summary", "details", "path", "range"}
        valid = (
            {"summary", "details"} <= set(params) <= allowed
            and isinstance(params.get("summary"), str) and len(params["summary"]) <= 16_384
            and (params.get("details") is None or isinstance(params.get("details"), str) and len(params["details"]) <= 16_384)
            and (params.get("path") is None or isinstance(params.get("path"), str) and len(params["path"]) <= 8192)
            and (params.get("range") is None or isinstance(params.get("range"), Mapping) and len(json_bytes(params["range"])) <= 2048)
        )
    elif valid and method == "deprecationNotice":
        valid = (
            set(params) == {"summary", "details"}
            and isinstance(params.get("summary"), str) and len(params["summary"]) <= 16_384
            and (params.get("details") is None or isinstance(params.get("details"), str) and len(params["details"]) <= 16_384)
        )
    elif valid and method == "warning":
        valid = (
            set(params) == {"threadId", "message"} and params.get("threadId") in {None, thread_id}
            and isinstance(params.get("message"), str) and len(params["message"]) <= 16_384
        )
    if not valid:
        safe_method = method if isinstance(method, str) and re.fullmatch(r"[A-Za-z0-9_/.-]{1,100}", method) else "<invalid>"
        raise RealProviderFailure("device-login-protocol", f"malformed native login lifecycle notification: method={safe_method}")
    return True


def consume_login_notifications(
    client: InteractiveJsonlClient, start: int, thread_id: str,
) -> None:
    """Consume only exact lifecycle notifications appended after one checkpoint."""
    pending = list(client.notifications[start:])
    del client.notifications[start:]
    for message in pending:
        if not known_login_lifecycle_notification(message, thread_id):
            method = message.get("method")
            safe_method = method if isinstance(method, str) and re.fullmatch(r"[A-Za-z0-9_/.-]{1,100}", method) else "<invalid>"
            raise RealProviderFailure("device-login", f"unexpected native event during device login: method={safe_method}")


def wait_for_device_login(client: InteractiveJsonlClient, thread_id: str, profile: Path) -> dict[str, Any]:
    """Run fresh native device-code login without importing credentials or timing out."""
    notification_start = len(client.notifications)
    response = client.request("account/login/start", {"type": "chatgptDeviceCode"})
    login_id = safe_id(response.get("loginId"), "login id")
    verification_url = response.get("verificationUrl")
    user_code = response.get("userCode")
    parsed = urlsplit(verification_url) if isinstance(verification_url, str) else None
    if (
        response.get("type") != "chatgptDeviceCode" or parsed is None
        or parsed.scheme != "https" or parsed.hostname != "auth.openai.com"
        or not isinstance(user_code, str) or re.fullmatch(r"[A-Z0-9-]{4,64}", user_code) is None
    ):
        raise RealProviderFailure("device-login", "native device login response is invalid")
    emit_operator_event({"schema": REPORT_SCHEMA, "type": "device-login-required", "verificationUrl": verification_url, "userCode": user_code})
    # preserve initialization notices and consume only the login race window
    pending = list(client.notifications[notification_start:])
    del client.notifications[notification_start:]
    # human authentication has deliberately no timeout or default action
    while True:
        # the completion may race ahead of the login/start response
        message = pending.pop(0) if pending else client.read_forever()
        method = message.get("method")
        params = message.get("params")
        if method == "account/login/completed" and isinstance(params, Mapping):
            if set(params) != {"loginId", "success", "error", "onboardingEntrypoint"} or params.get("onboardingEntrypoint") is not None:
                raise RealProviderFailure("device-login-protocol", "native device login completion shape is invalid")
            if params.get("loginId") != login_id:
                raise RealProviderFailure("device-login-correlation", "native device login completion referred to another login")
            if not isinstance(params.get("success"), bool):
                raise RealProviderFailure("device-login-protocol", "native device login completion omitted a boolean outcome")
            if params.get("success") is False:
                diagnostic = classify_login_failure(params.get("error"))
                status = f" httpStatus={diagnostic['httpStatus']}" if "httpStatus" in diagnostic else ""
                unknown = ""
                if "nativeErrorSha256" in diagnostic:
                    unknown = f" nativeErrorSha256={diagnostic['nativeErrorSha256']} nativeErrorSizeBucket={diagnostic['nativeErrorSizeBucket']}"
                    if "osError" in diagnostic:
                        unknown += f" osError={diagnostic['osError']}"
                raise RealProviderFailure("device-login", f"native device login failed: category={diagnostic['category']}{status}{unknown}")
            if params.get("error") not in {None, ""}:
                raise RealProviderFailure("device-login-protocol", "successful native device login retained an error")
            break
        # discard only source-pinned refresh notifications with exact shapes
        if known_login_lifecycle_notification(message, thread_id):
            continue
        safe_method = method if isinstance(method, str) and re.fullmatch(r"[A-Za-z0-9_/.-]{1,100}", method) else "<invalid>"
        raise RealProviderFailure("device-login", f"unexpected native event during device login: method={safe_method}")
    # completion can race ahead of already-buffered refresh notifications
    for message in pending:
        if not known_login_lifecycle_notification(message, thread_id):
            method = message.get("method")
            safe_method = method if isinstance(method, str) and re.fullmatch(r"[A-Za-z0-9_/.-]{1,100}", method) else "<invalid>"
            raise RealProviderFailure("device-login", f"unexpected native event during device login: method={safe_method}")
    account_notification_start = len(client.notifications)
    account = client.request("account/read", {"refreshToken": False})
    consume_login_notifications(client, account_notification_start, thread_id)
    summary = account.get("account")
    # never emit email, workspace, user id or token metadata
    if (
        not isinstance(summary, Mapping) or summary.get("type") != "chatgpt"
        or type(account.get("requiresOpenaiAuth")) is not bool
    ):
        raise RealProviderFailure("device-login", "fresh native ChatGPT account was not active")
    auth_file = observe_auth_file(profile)
    if auth_file.get("state") != "regular-private" or auth_file.get("bytesBucket", 0) < 64:
        raise RealProviderFailure("device-login", "fresh native credentials were not persisted privately")
    return {"type": "chatgpt", "requiresOpenaiAuth": account["requiresOpenaiAuth"]}


def approved_profile(digest: str) -> tuple[str, Path]:
    """Select only the two exact reviewed model profiles, never a caller-selected model."""
    if digest == APPROVED_REVIEW_DIGEST:
        return DEFAULT_REVIEW_MODEL, REVIEW_ARTIFACT
    if SOL_REVIEW_DIGEST and digest == SOL_REVIEW_DIGEST:
        return SOL_REVIEW_MODEL, SOL_REVIEW_ARTIFACT
    raise RealProviderFailure("execution-gates", "approved review digest is not the exact authorization")


def approved_real_review(review: Mapping[str, Any], digest: str, bootstrap) -> None:
    """Bind current exact bytes to the retained explicit real-provider approval."""
    model, artifact_path = approved_profile(digest)
    artifact = json.loads(artifact_path.read_text(encoding="utf-8"))
    # the portable projection cannot transfer authorization to another profile or command
    if (review.get("profilePolicy", {}).get("model") != model
            or not bootstrap.matches_review_receipt(artifact, review, digest)):
        raise RealProviderFailure("hook-trust-review", "real-provider review differs from explicit approval")


def selected_real_thread(response: Mapping[str, Any], workspace: Path, model: str = DEFAULT_REVIEW_MODEL) -> str:
    """Require one fresh durable stock-openai root conversation."""
    thread = response.get("thread")
    if not isinstance(thread, Mapping):
        raise RealProviderFailure("selected-thread", "native thread/start omitted a thread")
    thread_id = safe_id(thread.get("id"), "thread id")
    if (
        thread.get("sessionId") != thread_id or thread.get("parentThreadId") is not None
        or thread.get("forkedFromId") is not None or thread.get("ephemeral") is not False
        or thread.get("turns") != [] or thread.get("cwd") != str(workspace)
        or response.get("cwd") != str(workspace) or thread.get("modelProvider") != "openai"
        or response.get("modelProvider") != "openai" or thread.get("model") != model
        or response.get("model") != model
    ):
        raise RealProviderFailure("selected-thread", "native thread is not the exact fresh stock-provider root")
    return thread_id


def reviewed_question_feature_warning(config_path: Path) -> str:
    """Render the exact pinned Codex warning for the reviewed question feature."""
    return QUESTION_FEATURE_WARNING_TEMPLATE.format(config_path=config_path)


def redacted_activation_summary(
    bootstrap: Any,
    notifications: Sequence[Mapping[str, Any]],
    reviewed_warning: str | None = None,
    reviewed_fallback: str | None = None,
) -> dict[str, Any]:
    """Bound native activation metadata without retaining hook or warning prose."""
    allowed_statuses = {"running", "completed", "stopped", "failed", "blocked", "inProgress", "interrupted"}
    allowed_modes = {"sync", "async"}
    rows = []
    # retain no more than one small startup sequence
    for summary in bootstrap.safe_notification_summary(notifications[:64]):
        row = {"method": summary.get("method", "<unknown>")}
        digest = summary.get("messageSha256")
        if isinstance(digest, str) and re.fullmatch(r"[0-9a-f]{64}", digest) is not None:
            row["messageSha256"] = digest
            # recognize only the exact source-rendered warning for this private profile
            if reviewed_warning is not None and digest == sha256_hex(reviewed_warning.encode("utf-8")):
                row["warningClass"] = "reviewed-question-feature-under-development"
            elif reviewed_fallback is not None and digest == sha256_hex(reviewed_fallback.encode("utf-8")):
                row["warningClass"] = "reviewed-unauthenticated-model-metadata-fallback"
            else:
                row["warningClass"] = summary.get("warningClass") if summary.get("warningClass") in {"fixture-model-metadata-fallback", "unclassified"} else "unclassified"
        event_name = summary.get("eventName")
        if isinstance(event_name, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9]{0,63}", event_name) is not None:
            row["eventName"] = event_name
        display_order = summary.get("displayOrder")
        if type(display_order) is int and 0 <= display_order <= 64:
            row["displayOrder"] = display_order
        status = summary.get("status")
        if status in allowed_statuses:
            row["status"] = status
        execution_mode = summary.get("executionMode")
        if execution_mode in allowed_modes:
            row["executionMode"] = execution_mode
        turn_status = summary.get("turnStatus")
        if turn_status in allowed_statuses:
            row["turnStatus"] = turn_status
        item_count = summary.get("itemCount")
        if type(item_count) is int and 0 <= item_count <= 1024:
            row["itemCount"] = item_count
        rows.append(row)
    return {"events": rows, "truncated": len(notifications) > 64}


def reviewed_model_fallback_warning(model: str) -> str:
    """Render the pinned source warning for the exact approved selector."""
    return f"Model metadata for `{model}` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."


def real_activation_receipts(
    notifications: Sequence[Mapping[str, Any]],
    thread_id: str,
    turn_id: str,
    workspace: Path,
    config_path: Path,
    audited_binary: bool,
    model: str = DEFAULT_REVIEW_MODEL,
    allow_model_fallback_warning: bool = False,
) -> list[Mapping[str, Any]]:
    """Project only exact stopped-owner hook receipts from lifecycle events."""
    receipts: list[Mapping[str, Any]] = []
    starts = 0
    turns = 0
    statuses = 0
    warnings: set[str] = set()
    expected_warning = reviewed_question_feature_warning(config_path)
    # do not silently discard callbacks, items or warnings before owner proof
    for event in notifications:
        method = event.get("method")
        params = event.get("params")
        if "id" in event or not isinstance(params, Mapping):
            raise RealProviderFailure("unexpected-callback", "startup activation requested input")
        if method == "thread/started":
            thread = params.get("thread")
            if (
                starts != 0 or not isinstance(thread, Mapping) or thread.get("id") != thread_id
                or thread.get("cwd") != str(workspace) or thread.get("modelProvider") != "openai"
                or thread.get("model") != model or thread.get("turns") != []
            ):
                raise RealProviderFailure("selected-thread", "unexpected native real-provider thread start")
            starts += 1
            continue
        if params.get("threadId") != thread_id:
            raise RealProviderFailure("activation-thread", "startup event belongs to a foreign thread")
        if method == "warning":
            # the pinned runtime emits this once after thread start and before status or turn
            message = params.get("message")
            permitted = {expected_warning}
            if allow_model_fallback_warning and model == SOL_REVIEW_MODEL:
                permitted.add(reviewed_model_fallback_warning(model))
            if (
                not audited_binary or starts != 1 or statuses != 0 or turns != 0
                or set(params) != {"threadId", "message"} or not isinstance(message, str)
                or message not in permitted or message in warnings
            ):
                raise RealProviderFailure("unexpected-event", "startup warning is not an exact reviewed notice")
            warnings.add(message)
            continue
        if method == "thread/status/changed":
            status = params.get("status")
            if (
                not isinstance(status, Mapping) or status.get("type") not in {"idle", "active"}
                or status.get("type") == "active" and status.get("activeFlags") != []
            ):
                raise RealProviderFailure("unexpected-event", "startup thread status is invalid")
            statuses += 1
            continue
        if method == "turn/started":
            turn = params.get("turn")
            if turns != 0 or not isinstance(turn, Mapping) or turn.get("id") != turn_id or turn.get("status") != "inProgress" or turn.get("items") != []:
                raise RealProviderFailure("activation-turn", "unexpected native startup turn")
            turns += 1
            continue
        if method not in {"hook/started", "hook/completed", "turn/completed"} or turns != 1:
            raise RealProviderFailure("unexpected-event", "startup emitted an unreviewed native event")
        receipts.append(event)
    if starts != 1 or turns != 1 or expected_warning not in warnings:
        raise RealProviderFailure("activation-turn", "native startup lifecycle is incomplete")
    return receipts


def wait_for_real_idle(client: InteractiveJsonlClient, thread_id: str, workspace: Path, model: str = DEFAULT_REVIEW_MODEL) -> None:
    """Require the stopped owner thread to settle idle before model gate opening."""
    deadline = time.monotonic() + 5
    # this machine settlement deadline never governs human input
    while time.monotonic() < deadline:
        loaded = client.request("thread/read", {"threadId": thread_id, "includeTurns": False})
        thread = loaded.get("thread")
        if not isinstance(thread, Mapping) or thread.get("id") != thread_id or thread.get("cwd") != str(workspace) or thread.get("modelProvider") != "openai" or thread.get("model") != model:
            raise RealProviderFailure("activation-turn", "stopped owner thread identity changed")
        status = thread.get("status")
        if isinstance(status, Mapping) and status.get("type") == "idle":
            return
        if not isinstance(status, Mapping) or status.get("type") != "active" or status.get("activeFlags") != []:
            raise RealProviderFailure("activation-turn", "stopped owner thread retained pending authority")
        time.sleep(0.05)
    raise RealProviderFailure("activation-turn", "stopped owner thread did not settle")


def validate_question_request(message: Mapping[str, Any], thread_id: str, turn_id: str) -> dict[str, Any]:
    """Validate one stock blocking native question without an auto-resolution deadline."""
    request_id = message.get("id")
    params = message.get("params")
    if (
        isinstance(request_id, bool) or not isinstance(request_id, (str, int))
        or message.get("method") != "item/tool/requestUserInput" or not isinstance(params, Mapping)
        or set(params) != {"threadId", "turnId", "itemId", "questions", "isBlocking", "autoResolutionMs"}
        or params.get("threadId") != thread_id or params.get("turnId") != turn_id
        or not isinstance(params.get("itemId"), str) or not 1 <= len(params["itemId"]) <= 256
        or params.get("isBlocking") is not True or params.get("autoResolutionMs") is not None
    ):
        raise RealProviderFailure("native-question", "native question identity or blocking contract is invalid")
    questions = params.get("questions")
    if not isinstance(questions, list) or not 1 <= len(questions) <= 3:
        raise RealProviderFailure("native-question", "native question fields are invalid")
    normalized = []
    ids = set()
    # preserve exact native choices for explicit operator selection
    for question in questions:
        if (
            not isinstance(question, Mapping) or not isinstance(question.get("id"), str)
            or set(question) != {"id", "header", "question", "isOther", "isSecret", "options"}
            or not 1 <= len(question["id"]) <= 256 or question["id"] in ids
            or not isinstance(question.get("header"), str) or len(question["header"]) > 256
            or not isinstance(question.get("question"), str) or not 1 <= len(question["question"]) <= 8192
            or type(question.get("isOther")) is not bool or question.get("isSecret") is not False
        ):
            raise RealProviderFailure("native-question", "native question field is malformed or secret")
        options = question.get("options")
        options = [] if options is None else options
        if not isinstance(options, list) or len(options) > 16:
            raise RealProviderFailure("native-question", "native question choices are invalid")
        labels = []
        # retain only bounded public choice labels and descriptions
        for option in options:
            if (
                not isinstance(option, Mapping) or not isinstance(option.get("label"), str)
                or not option["label"] or len(option["label"]) > 1024
                or not isinstance(option.get("description"), str) or len(option["description"]) > 4096
                or option["label"] in labels
            ):
                raise RealProviderFailure("native-question", "native question choice is invalid")
            labels.append(option["label"])
        ids.add(question["id"])
        normalized.append({
            "id": question["id"], "header": question["header"], "question": question["question"],
            "isOther": question.get("isOther") is True,
            "options": [{"label": option["label"], "description": option["description"]} for option in options],
        })
    return {"requestId": request_id, "threadId": thread_id, "turnId": turn_id, "itemId": params["itemId"], "questions": normalized}


def read_operator_answer(required: Mapping[str, Any], stream: BinaryIO) -> dict[str, Any]:
    """Block for one exact explicit operator answer with no timeout or default."""
    raw = stream.readline(MAX_OPERATOR_BYTES + 1)
    # EOF, empty input and oversize input are never permission or an answer
    if not raw or len(raw) > MAX_OPERATOR_BYTES or not raw.endswith(b"\n"):
        raise RealProviderFailure("operator-answer", "explicit operator answer was not received")
    try:
        value = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RealProviderFailure("operator-answer", "operator answer JSON is invalid") from error
    expected_keys = {"type", "requestId", "threadId", "turnId", "itemId", "answers"}
    if (
        not isinstance(value, dict) or set(value) != expected_keys or value.get("type") != "answer"
        or any(value.get(key) != required[key] for key in ("requestId", "threadId", "turnId", "itemId"))
        or not isinstance(value.get("answers"), Mapping)
    ):
        raise RealProviderFailure("operator-answer", "operator answer does not bind the exact pending request")
    questions = required["questions"]
    expected_ids = {question["id"] for question in questions}
    if set(value["answers"]) != expected_ids:
        raise RealProviderFailure("operator-answer", "operator answer is incomplete or contains foreign fields")
    canonical = {}
    # validate each answer against its exact observed choice contract
    for question in questions:
        answer = value["answers"].get(question["id"])
        if not isinstance(answer, str) or not answer.strip() or len(answer) > 8192:
            raise RealProviderFailure("operator-answer", "operator answer value is empty or oversized")
        labels = [option["label"] for option in question["options"]]
        if labels and not question["isOther"] and answer not in labels:
            raise RealProviderFailure("operator-answer", "operator answer is not an observed choice")
        canonical[question["id"]] = {"answers": [answer]}
    return {"answers": canonical}


QUESTION_ITEM_TYPES = {
    "userMessage", "agentMessage", "plan", "reasoning", "commandExecution", "fileChange",
    "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch", "imageView",
    "enteredReviewMode", "exitedReviewMode", "contextCompaction", "hookPrompt", "imageGeneration",
}
QUESTION_ERROR_TYPES = {
    "contextWindowExceeded", "usageLimitExceeded", "serverOverloaded", "httpConnectionFailed",
    "responseStreamConnectionFailed", "internalServerError", "unauthorized", "badRequest",
    "threadRollbackFailed", "sandboxError", "responseStreamDisconnected",
    "responseTooManyFailedAttempts", "activeTurnNotSteerable", "other",
}


def redacted_turn_error(error: Any) -> dict[str, Any] | None:
    """Project only fixed native error categories, never provider prose."""
    if error is None:
        return None
    if not isinstance(error, Mapping):
        return {"category": "malformed-native-error"}
    info = error.get("codexErrorInfo")
    if isinstance(info, Mapping) and len(info) == 1:
        info = next(iter(info))
    category = info if isinstance(info, str) and info in QUESTION_ERROR_TYPES else "unclassified-native-error"
    message = error.get("message")
    # classify common stock errors without retaining account or provider text
    if isinstance(message, str) and len(message) <= 64 * 1024:
        lowered = message.lower()
        if category == "unclassified-native-error":
            if message in {f"The '{model}' model is not supported when using Codex with a ChatGPT account." for model in (DEFAULT_REVIEW_MODEL, SOL_REVIEW_MODEL)}:
                category = "model-unsupported-for-chatgpt-account"
            elif any(value in lowered for value in ("usage limit", "rate limit", "quota exceeded")):
                category = "provider-limit"
            elif any(value in lowered for value in ("unauthorized", "authentication", "sign in", "not logged in")):
                category = "provider-authentication"
            elif "model" in lowered and any(value in lowered for value in ("unsupported", "not available", "not found")):
                category = "provider-model-unavailable"
            elif any(value in lowered for value in ("connection", "websocket", "stream", "network")):
                category = "provider-transport"
        return {"category": category, "messageSha256": sha256_hex(message.encode("utf-8"))}
    return {"category": category}


def observe_question_event(message: Mapping[str, Any], attempt: dict[str, Any], thread_id: str, turn_id: str) -> None:
    """Count exact turn item and hook categories without exposing their contents."""
    method = message.get("method")
    params = message.get("params")
    if not isinstance(params, Mapping):
        return
    if params.get("threadId") not in {None, thread_id}:
        raise RealProviderFailure("question-thread", "real turn emitted a foreign thread event")
    if method in {"item/started", "item/completed"}:
        if params.get("threadId") != thread_id or params.get("turnId") != turn_id:
            raise RealProviderFailure("question-turn", "real turn emitted a foreign item")
        item = params.get("item")
        kind = item.get("type") if isinstance(item, Mapping) else None
        kind = kind if isinstance(kind, str) and kind in QUESTION_ITEM_TYPES else "other"
        histogram = attempt["startedItems" if method == "item/started" else "completedItems"]
        histogram[kind] = min(histogram.get(kind, 0) + 1, 1024)
    elif method == "error":
        error = redacted_turn_error(params.get("error"))
        if error is not None:
            attempt["lastNativeError"] = error
    elif method in {"hook/started", "hook/completed"}:
        hook = params.get("run")
        if isinstance(hook, Mapping) and hook.get("eventName") in {"sessionStart", "userPromptSubmit", "stop"}:
            event = hook["eventName"]
            status = hook.get("status")
            if status in {"running", "completed", "stopped", "failed", "blocked"}:
                key = f"{event}:{status}"
                attempt["hookStates"][key] = min(attempt["hookStates"].get(key, 0) + 1, 1024)
    elif method == "model/rerouted":
        # never silently qualify a different selected model
        attempt["modelRerouted"] = True
        raise RealProviderFailure("question-model", "real qualification model was rerouted")


def authenticated_model_catalog(client: InteractiveJsonlClient, summary: dict[str, Any], include_hidden: bool = False, approved_model: str = DEFAULT_REVIEW_MODEL) -> list[dict[str, Any]]:
    """Discover the complete native model catalog without retaining account-specific prose."""
    rows: list[dict[str, Any]] = []
    seen_cursors: set[str] = set()
    cursor = None
    # bounded native pagination distinguishes absence from an incomplete or duplicate response
    for page in range(10):
        params = {"limit": 100, "includeHidden": include_hidden}
        if cursor is not None:
            params["cursor"] = cursor
        result = client.request("model/list", params)
        data = result.get("data")
        if not isinstance(data, list) or len(data) > 100:
            raise RealProviderFailure("real-provider-model", "authenticated native model catalog page is malformed")
        for row in data:
            if not isinstance(row, Mapping):
                raise RealProviderFailure("real-provider-model", "authenticated native model catalog row is malformed")
            model, identity = row.get("model"), row.get("id")
            if not isinstance(model, str) or SAFE_NATIVE_TOKEN.fullmatch(model) is None or not isinstance(identity, str) or SAFE_NATIVE_TOKEN.fullmatch(identity) is None:
                raise RealProviderFailure("real-provider-model", "authenticated native model identity is malformed")
            # the stock catalog may legitimately advertise more than one preset for a selector
            rows.append({"model": model, "id": identity, "isDefault": row.get("isDefault") is True,
                         "hidden": row.get("hidden") is True})
        summary.update({"pages": page + 1, "rowCount": len(rows), "complete": False})
        cursor = result.get("nextCursor")
        if cursor is None or cursor == "":
            summary.update({"complete": True, "models": rows[:100], "truncatedModelNames": len(rows) > 100,
                            "approvedModelMatches": sum(row["model"] == approved_model for row in rows),
                            "approvedVisibleMatches": sum(row["model"] == approved_model and not row["hidden"] for row in rows)})
            return rows
        if not isinstance(cursor, str) or not cursor or len(cursor) > 8192 or cursor in seen_cursors:
            raise RealProviderFailure("real-provider-model", "authenticated native model catalog cursor is invalid")
        seen_cursors.add(cursor)
    raise RealProviderFailure("real-provider-model", "authenticated native model catalog exceeded its page bound")


def native_plan_selection(catalog: Any, current_effort: Any, model: str = DEFAULT_REVIEW_MODEL) -> dict[str, Any]:
    """Resolve only the stock-advertised Plan mask without changing the reviewed model."""
    rows = catalog.get("data") if isinstance(catalog, Mapping) else None
    if not isinstance(rows, list) or len(rows) > 64 or any(not isinstance(row, Mapping) for row in rows):
        raise RealProviderFailure("native-question", "native collaboration catalog is unavailable")
    plans = [row for row in rows if row.get("mode") == "plan"]
    # the stock mask is not itself a turn-start collaboration mode
    if len(plans) != 1 or plans[0].get("model") not in {None, model}:
        raise RealProviderFailure("native-question", "native Plan mode does not preserve the reviewed model")
    preset = plans[0]
    effort = preset.get("reasoning_effort", current_effort)
    if effort is not None and (not isinstance(effort, str) or effort not in {"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}):
        raise RealProviderFailure("native-question", "native Plan reasoning effort is unavailable")
    return {"mode": "plan", "settings": {"model": model, "reasoning_effort": effort, "developer_instructions": None}}


def run_question(
    client: InteractiveJsonlClient, thread_id: str, operator_input: BinaryIO,
    trusted_rows: Sequence[Mapping[str, Any]], profile: Path,
    attempt: dict[str, Any], collaboration: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Run one benign model turn and answer its exact native question from stdin."""
    # require the exact previously read-back ordinary OMX hook declaration
    prompt_rows = [row for row in trusted_rows if row.get("eventName") == "userPromptSubmit"]
    if len(prompt_rows) != 1 or type(prompt_rows[0].get("displayOrder")) is not int:
        raise RealProviderFailure("omx-workflow", "reviewed ordinary OMX hook is ambiguous")
    prompt_order = prompt_rows[0]["displayOrder"]
    # an attempt is retained even when its wire or model result fails
    attempt.update({"mode": "default" if collaboration is None else "plan", "startedItems": {},
                    "completedItems": {}, "hookStates": {}, "operatorAnswers": 0, "nativeQuestionObserved": False})
    params = {"threadId": thread_id, "input": [{"type": "text", "text": QUESTION_PROMPT, "text_elements": []}]}
    if collaboration is not None:
        params["collaborationMode"] = dict(collaboration)
    response, pending = client.request_with_interleaved("turn/start", params, thread_id)
    turn = response.get("turn")
    turn_id = safe_id(turn.get("id") if isinstance(turn, Mapping) else None, "question turn id")
    attempt["turnIdSha256"] = sha256_hex(turn_id.encode())
    callback = None
    terminal = None
    prompt_run: str | None = None
    prompt_completed = False
    # model execution may take time, but only explicit operator input resolves the callback
    while terminal is None:
        message = pending.pop(0) if pending else client.read_forever()
        if "id" in message and "method" in message:
            if callback is not None:
                raise RealProviderFailure("native-question", "qualification emitted more than one callback")
            required = validate_question_request(message, thread_id, turn_id)
            attempt["nativeQuestionObserved"] = True
            emit_operator_event({"schema": REPORT_SCHEMA, "type": "operator-input-required", **required})
            result = read_operator_answer(required, operator_input)
            client.respond(message, result)
            attempt["operatorAnswers"] = 1
            callback = {
                "requestIdSha256": sha256_hex(str(required["requestId"]).encode()),
                "itemIdSha256": sha256_hex(required["itemId"].encode()),
                "answerFieldCount": len(result["answers"]),
            }
            continue
        method = message.get("method")
        params = message.get("params")
        # account and MCP refreshes may settle after the successful login completion
        if known_login_lifecycle_notification(message, thread_id):
            continue
        observe_question_event(message, attempt, thread_id, turn_id)
        if method in {"hook/started", "hook/completed"} and isinstance(params, Mapping):
            hook = params.get("run")
            if isinstance(hook, Mapping) and hook.get("eventName") == "userPromptSubmit":
                # bind the actual completion to the selected turn and trusted user hook
                if (
                    params.get("threadId") != thread_id or params.get("turnId") != turn_id
                    or hook.get("displayOrder") != prompt_order or hook.get("source") != "user"
                    or hook.get("sourcePath") != str(profile / "hooks.json")
                    or hook.get("handlerType") != "command" or hook.get("executionMode") != "sync"
                ):
                    raise RealProviderFailure("omx-workflow", "ordinary OMX hook identity changed")
                run_id = safe_id(hook.get("id"), "ordinary hook run id")
                if method == "hook/started":
                    if prompt_run is not None or hook.get("status") != "running":
                        raise RealProviderFailure("omx-workflow", "ordinary OMX hook start is ambiguous")
                    prompt_run = run_id
                else:
                    if prompt_run != run_id or prompt_completed or hook.get("status") != "completed":
                        raise RealProviderFailure("omx-workflow", "ordinary OMX hook completion is unproved")
                    prompt_completed = True
        if method == "turn/completed" and isinstance(params, Mapping):
            observed = params.get("turn")
            if params.get("threadId") != thread_id or not isinstance(observed, Mapping) or observed.get("id") != turn_id:
                raise RealProviderFailure("question-turn", "terminal real turn identity changed")
            terminal = observed
        else:
            client.notifications.append(message)
    # establish terminal success before interpreting the absence of a callback
    status = terminal.get("status")
    attempt["terminalStatus"] = status if status in {"completed", "failed", "interrupted", "inProgress"} else "unknown"
    attempt["terminalError"] = redacted_turn_error(terminal.get("error"))
    attempt["terminalItemCount"] = min(len(terminal["items"]), 1024) if isinstance(terminal.get("items"), list) else None
    attempt["omxUserPromptSubmitObserved"] = prompt_completed
    if status != "completed" or terminal.get("error") is not None:
        raise RealProviderFailure("question-turn", "real question turn did not complete successfully")
    if not prompt_completed:
        raise RealProviderFailure("omx-workflow", "real question turn lacked genuine OMX UserPromptSubmit completion")
    # a clean ordinary turn with no callback remains evidence, not a synthetic answer
    return {
        "turnIdSha256": sha256_hex(turn_id.encode()), "promptSha256": sha256_hex(QUESTION_PROMPT.encode()),
        "terminalStatus": "completed", "operatorAnswers": int(callback is not None), "callback": callback,
        "omxUserPromptSubmitObserved": True,
    }


def launch_real_candidate(scope: Any, paths: Any, wrapper: Any, proxy_url: str):
    """Launch the fixed reviewed wrapper with only the private proxy addition."""
    config = paths.codex_home / "config.toml"
    if not config.is_file() or config.is_symlink():
        raise RealProviderFailure("real-provider-profile", "prepared private config is missing")
    argv = wrapper.build_fixed_argv(scope, paths, "stdio")
    environment = wrapper.fixed_environment(scope, paths)
    environment.update({
        "HTTPS_PROXY": proxy_url, "HTTP_PROXY": proxy_url, "ALL_PROXY": proxy_url,
        "NO_PROXY": "127.0.0.1,localhost",
    })
    process = subprocess.Popen(
        argv, cwd=paths.workspace, env=environment, stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True, start_new_session=True,
    )
    if process.stdin is None or process.stdout is None or process.stderr is None:
        raise RealProviderFailure("transport", "stock wrapper stdio pipes are missing")
    stderr = wrapper.BoundedCollector(process.stderr)
    birth = wrapper.wait_for_stable_wrapper(process, scope.provenance, time.monotonic() + wrapper.PROCESS_START_TIMEOUT_SECONDS)
    if birth.pgrp != birth.pid or birth.session != birth.pid:
        raise RealProviderFailure("exact-wrapper", "stock wrapper did not own a private process group")
    return process, birth, stderr


def run(args: argparse.Namespace) -> dict[str, Any]:
    """Execute one exact reviewed real-provider qualification."""
    wrapper = load_script("rac_stock_omx_wrapper_real", "verify-stock-omx-wrapper.py")
    bootstrap = load_script("rac_stock_omx_bootstrap_real", "verify-stock-omx-bootstrap.py")
    scope = wrapper.validate_scope(args)
    if not scope.provenance.readonly:
        raise RealProviderFailure("review-closure", "stock executable mounts are not read-only")
    digest = args.approved_review_digest
    model, _artifact_path = approved_profile(digest)
    policy = bootstrap.real_provider_review_policy(model)
    proxy_url = validate_proxy_url(args.egress_proxy_url)
    secret = read_phase_secret(Path(args.egress_phase_secret_file).absolute())
    scope_digest = sha256_hex(scope.receipt_path.read_bytes())
    control_path = Path(args.egress_control_socket).absolute()
    paths = wrapper.create_candidate_paths(scope, "C-real-provider", unix=False)
    baseline = bootstrap.private_process_census(wrapper)
    process = None
    birth = None
    stderr = None
    owner = None
    tree: dict[int, Any] = {}
    result: dict[str, Any] = {
        "schema": REPORT_SCHEMA, "status": "running", "reviewDigest": digest,
        "model": model, "provider": "openai", "operatorAnswers": 0,
    }
    try:
        declarations = bootstrap.prepare_review_profile(scope, paths, wrapper, None, real_provider=True, model=model)
        process, birth, stderr = launch_real_candidate(scope, paths, wrapper, proxy_url)
        native, tree = wrapper.wait_for_native_child(birth, scope.provenance, time.monotonic() + wrapper.PROCESS_START_TIMEOUT_SECONDS)
        base = wrapper.StrictJsonlClient(process.stdout.fileno(), wrapper.pipe_writer(process.stdin), "real provider stdout")
        client = InteractiveJsonlClient(base, wrapper)
        initialized = wrapper.initialize_client(base)
        if initialized.get("codexHome") != str(paths.codex_home):
            raise RealProviderFailure("review-profile", "stock wrapper selected another Codex profile")
        owner = wrapper.prove_wrapper_owner(paths, birth)
        config_result = client.request("config/read", {"cwd": str(paths.workspace)})
        bootstrap.validate_real_provider_config(config_result, model=model)
        result["authStoreMode"] = effective_auth_store(config_result)
        bootstrap.validate_native_question_capability(client.request("experimentalFeature/list", {}))
        # the older profile was bundled-advertised; the replacement is bound to observed authenticated catalog evidence
        unauthenticated_catalog = client.request("model/list", {"limit": 100, "includeHidden": True})
        allow_model_fallback_warning = False
        if model == DEFAULT_REVIEW_MODEL:
            bootstrap.validate_advertised_real_model(unauthenticated_catalog)
        else:
            bundled_rows = unauthenticated_catalog.get("data")
            if not isinstance(bundled_rows, list) or unauthenticated_catalog.get("nextCursor") is not None:
                raise RealProviderFailure("real-provider-model", "private bundled model catalog is incomplete")
            slugs = [row.get("model") for row in bundled_rows if isinstance(row, Mapping) and isinstance(row.get("model"), str)]
            if len(slugs) != len(bundled_rows):
                raise RealProviderFailure("real-provider-model", "private bundled model catalog is malformed")
            allow_model_fallback_warning = not any(model.startswith(slug) for slug in slugs)
            result["unauthenticatedModelAdvertised"] = model in slugs
        bootstrap.validate_review_has_no_credentials(paths.codex_home)
        rows = bootstrap.review_inventory(client.request("hooks/list", {"cwds": [str(paths.workspace)]}), declarations, paths.codex_home, paths.workspace)
        review = bootstrap.execution_review(scope, wrapper, declarations, rows, policy)
        approved_real_review(review, args.approved_review_digest, bootstrap)
        # revalidate exact review bytes immediately before trust
        current = bootstrap.review_inventory(client.request("hooks/list", {"cwds": [str(paths.workspace)]}), declarations, paths.codex_home, paths.workspace)
        if bootstrap.execution_review(scope, wrapper, declarations, current, policy) != review:
            raise RealProviderFailure("hook-trust-review", "review changed before the trust write")
        edit = bootstrap.exact_trust_edit(review, args.approved_review_digest, paths.codex_home)
        acknowledgement = client.request("config/batchWrite", edit)
        if acknowledgement.get("status") != "ok" or acknowledgement.get("filePath") != str(paths.codex_home / "config.toml"):
            raise RealProviderFailure("hook-trust-write", "native trust write was not acknowledged")
        trusted = bootstrap.review_inventory(
            client.request("hooks/list", {"cwds": [str(paths.workspace)]}),
            declarations, paths.codex_home, paths.workspace, "trusted",
        )
        bootstrap.validate_trusted_readback(review, trusted)
        bootstrap.validate_real_provider_config(client.request("config/read", {"cwd": str(paths.workspace)}), model=model)
        bootstrap.validate_activation_notice(scope, wrapper, args.approved_review_digest)
        notification_start = len(client.notifications)
        thread_response = client.request("thread/start", {
            "cwd": str(paths.workspace), "modelProvider": "openai", "model": model,
            "sandbox": "read-only", "approvalPolicy": "on-request", "ephemeral": False,
            "allowProviderModelFallback": False,
        })
        thread_id = selected_real_thread(thread_response, paths.workspace, model)
        before = wrapper.read_limited_json(wrapper.pointer_path(paths))
        if before != owner["state"]:
            raise RealProviderFailure("native-session-start", "wrapper owner changed before stopped New")
        thread_trusted = bootstrap.review_inventory(
            client.request("hooks/list", {"threadId": thread_id}), declarations,
            paths.codex_home, paths.workspace, "trusted",
        )
        bootstrap.validate_trusted_readback(review, thread_trusted)
        source_probe = bootstrap.StockOwnerSourceProbe(scope, wrapper, paths, owner["state"]["pid"], native, owner["sessionId"])
        try:
            turn_response = client.request("turn/start", {
                "threadId": thread_id,
                "input": [{"type": "text", "text": bootstrap.ACTIVATION_INPUT, "text_elements": []}],
            })
            turn = turn_response.get("turn")
            turn_id = safe_id(turn.get("id") if isinstance(turn, Mapping) else None, "owner turn id")
            bootstrap.collect_activation(base, notification_start, thread_id, turn_id)
            expected = bootstrap.BootstrapExpectation(owner["sessionId"], thread_id, turn_id, native.pid, native.start_ticks)
            after = wrapper.read_limited_json(wrapper.pointer_path(paths))
            sidecar = wrapper.read_limited_json(wrapper.pointer_path(paths).parent / "sessions" / thread_id / "session-owner.json")
            history = wrapper.read_lifecycle_events(paths)
            native_event = bootstrap.native_reconciliation(
                before, after, sidecar, history, expected, paths.workspace, wrapper.pointer_path(paths).parent,
            )
            wait_for_real_idle(client, thread_id, paths.workspace, model)
            latest = bootstrap.review_inventory(
                client.request("hooks/list", {"threadId": thread_id}), declarations,
                paths.codex_home, paths.workspace, "trusted",
            )
            bootstrap.validate_trusted_readback(review, latest)
            activation_notifications = base.notifications[notification_start:]
            expected_warning = reviewed_question_feature_warning(paths.codex_home / "config.toml")
            result["ownerActivationNotifications"] = redacted_activation_summary(
                bootstrap, activation_notifications, expected_warning,
                reviewed_model_fallback_warning(model) if allow_model_fallback_warning else None,
            )
            receipts = real_activation_receipts(
                activation_notifications,
                thread_id,
                turn_id,
                paths.workspace,
                paths.codex_home / "config.toml",
                wrapper.audited_codex_binary(scope), model, allow_model_fallback_warning,
            )
            bootstrap.validate_activation_notifications(receipts, expected, review, latest, paths.codex_home)
            if native_event.get("thread_id") != thread_id or not wrapper.process_birth_matches(native):
                raise RealProviderFailure("native-session-start", "exact stopped owner changed")
            source_crosscheck = source_probe.verify(thread_id, turn_id, restored=False)
        finally:
            source_probe.abort()
        owner_receipt = {
            "schema": OWNER_SCHEMA, "reviewDigest": digest,
            "ownerId": owner["sessionId"], "threadId": thread_id, "turnId": turn_id,
            "nativePid": native.pid, "nativeStartTicks": native.start_ticks,
            "sourceOwnerCrosscheck": source_crosscheck,
        }
        owner_signal = {"threadId": thread_id, "ownerReceiptSha256": sha256_hex(json_bytes(owner_receipt))}
        gate_receipt = open_model_gate(control_path, secret, scope_digest, owner_signal, digest)
        result.update({
            "status": "owner-proved-awaiting-device-login", "gate": "bootstrap-native-owner",
            "ownerProved": True, "trustedReadbackCount": len(trusted),
            "threadIdSha256": sha256_hex(thread_id.encode()),
            "ownerTurnIdSha256": sha256_hex(turn_id.encode()),
            "ownerReceiptSha256": owner_signal["ownerReceiptSha256"],
            "modelGateReceiptSha256": gate_receipt,
        })
        emit_operator_event({
            "schema": REPORT_SCHEMA, "type": "owner-proved",
            "threadIdSha256": result["threadIdSha256"],
            "ownerReceiptSha256": result["ownerReceiptSha256"],
            "modelGateReceiptSha256": result["modelGateReceiptSha256"],
            "trustedReadbackCount": result["trustedReadbackCount"],
        })
        account = wait_for_device_login(client, thread_id, paths.codex_home)
        # keep authenticated native account proof even if a later real turn fails
        result["freshDeviceLogin"] = account
        post_auth_notification_start = len(client.notifications)
        # authentication cannot change the trusted hooks, provider profile or exact owner
        authenticated_config = client.request("config/read", {"cwd": str(paths.workspace)})
        bootstrap.validate_real_provider_config(authenticated_config, model=model)
        # native authentication can change the catalog; the selected model may never be substituted
        catalog_evidence: dict[str, Any] = {}
        result["authenticatedModelCatalog"] = catalog_evidence
        # picker visibility is advisory, not an authoritative provider entitlement check
        # stock preserves an explicit selector even when the refreshed catalog omits it
        try:
            advertised_models = authenticated_model_catalog(client, catalog_evidence, include_hidden=True, approved_model=model)
            result["authenticatedModelAdvertised"] = any(row["model"] == model for row in advertised_models)
        except RealProviderFailure as catalog_error:
            if catalog_error.gate != "real-provider-model":
                raise
            catalog_evidence["refusal"] = catalog_error.reason
        result["modelSelectionPolicy"] = "exact-approved-selector-no-provider-fallback"
        if wrapper.read_limited_json(wrapper.pointer_path(paths)) != after:
            raise RealProviderFailure("native-session-start", "wrapper owner pointer changed during device login")
        if wrapper.read_limited_json(wrapper.pointer_path(paths).parent / "sessions" / thread_id / "session-owner.json") != sidecar:
            raise RealProviderFailure("native-session-start", "wrapper owner sidecar changed during device login")
        wait_for_real_idle(client, thread_id, paths.workspace, model)
        authenticated_hooks = bootstrap.review_inventory(
            client.request("hooks/list", {"threadId": thread_id}), declarations,
            paths.codex_home, paths.workspace, "trusted",
        )
        bootstrap.validate_trusted_readback(review, authenticated_hooks)
        consume_login_notifications(client, post_auth_notification_start, thread_id)
        if not wrapper.process_birth_matches(native):
            raise RealProviderFailure("native-session-start", "native owner changed during device login")
        result["retainedOwnerAfterAuth"] = True
        attempts: list[dict[str, Any]] = [{}]
        result["questionAttempts"] = attempts
        # the pinned native default callback is nonblocking; Plan is the stock blocking question mode
        config = authenticated_config.get("config", {})
        effort = config.get("model_reasoning_effort") if isinstance(config, Mapping) else None
        collaboration = native_plan_selection(client.request("collaborationMode/list", {}), effort, model)
        result["questionMode"] = "plan"
        question = run_question(client, thread_id, sys.stdin.buffer, authenticated_hooks, paths.codex_home, attempts[0], collaboration)
        if question["callback"] is None:
            raise RealProviderFailure("native-question", "stock Plan turn completed without a native callback")
        result.update({
            "status": "probe-viable", "gate": "real-provider-native-question",
            "freshDeviceLogin": account, "trustedReadbackCount": len(trusted), "ownerProved": True,
            "threadIdSha256": sha256_hex(thread_id.encode()), "ownerTurnIdSha256": sha256_hex(turn_id.encode()),
            "ownerReceiptSha256": owner_signal["ownerReceiptSha256"], "modelGateReceiptSha256": gate_receipt,
            "question": question, "operatorAnswers": 1, "nativeConnection": "same-inherited-stdio",
        })
    except (RealProviderFailure, bootstrap.BootstrapFailure) as error:
        result.update({"status": "blocked-on-named-evidence", "gate": error.gate, "reason": error.reason})
    except wrapper.ProbeFailure as error:
        result.update({"status": error.disposition, "gate": error.gate, "reason": error.reason})
    except Exception as error:  # noqa: BLE001 -- retain only the safe local exception class
        result.update({"status": "blocked-on-named-evidence", "gate": "real-provider-runner", "reason": f"internal real-provider runner error: {type(error).__name__}"})
    finally:
        # observe only credential-file metadata before exact private cleanup
        result["authFileObservation"] = observe_auth_file(paths.codex_home)
        # stop only the exact launched wrapper and prove credential deletion
        if process is not None and birth is not None:
            result["shutdown"] = wrapper.stop_owned_process(process, birth, "stdio")
            if wrapper.process_birth_matches(birth):
                tree.update(wrapper.snapshot_owned_tree(birth))
            result["cleanup"] = wrapper.prove_post_launch_cleanup(paths, owner, tree, None)
        if stderr is not None:
            result["diagnostics"] = wrapper.check_diagnostic_collectors(stderr, None)
        result["removedBytes"] = wrapper.remove_candidate_paths(paths)
        result["credentialsRetained"] = 0
        result["remainingPrivatePostBaselineProcesses"] = bootstrap.verify_private_process_cleanup(wrapper, baseline)
    wrapper.revalidate_source_digests(scope.provenance)
    return result


def parse_args() -> argparse.Namespace:
    """Parse the closed real-provider qualification interface."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture-root", required=True)
    parser.add_argument("--scope-receipt", required=True)
    parser.add_argument("--omx-bin", required=True)
    parser.add_argument("--codex-bin", required=True)
    parser.add_argument("--approved-review-digest", required=True)
    parser.add_argument("--egress-control-socket", required=True)
    parser.add_argument("--egress-phase-secret-file", required=True)
    parser.add_argument("--egress-proxy-url", required=True)
    return parser.parse_args()


def main() -> int:
    """Run the qualification and print one redacted typed report."""
    try:
        report = run(parse_args())
    except (RealProviderFailure, OSError, subprocess.SubprocessError) as error:
        gate = error.gate if isinstance(error, RealProviderFailure) else "real-provider-runner"
        reason = error.reason if isinstance(error, RealProviderFailure) else f"runner setup failed: {type(error).__name__}"
        report = {"schema": REPORT_SCHEMA, "status": "blocked-on-named-evidence", "gate": gate, "reason": reason}
    print(json.dumps(report, sort_keys=True))
    return 0 if report.get("status") == "probe-viable" else 1


# execute only through the explicit closed CLI
if __name__ == "__main__":
    raise SystemExit(main())
