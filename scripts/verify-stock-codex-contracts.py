#!/usr/bin/env python3
"""Verify stock Codex app-server contracts against a local model fixture."""

from __future__ import annotations

import argparse
import contextlib
import http.server
import json
import os
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable


MAX_JSON_LINE_BYTES = 4 * 1024 * 1024
MAX_HTTP_BODY_BYTES = 8 * 1024 * 1024
RPC_TIMEOUT_SECONDS = 15.0
TURN_TIMEOUT_SECONDS = 30.0


class ContractFailure(RuntimeError):
    """Report a failed observable contract."""


def require(condition: bool, message: str) -> None:
    """Raise a focused contract failure when an assertion is false."""
    # fail with context
    if not condition:
        raise ContractFailure(message)


class FixtureState:
    """Track bounded local model requests and deterministic replies."""

    def __init__(self, replies: list[str]) -> None:
        """Initialize fixture request state."""
        self._lock = threading.Lock()
        self._replies = list(replies)
        self.payloads: list[dict[str, Any]] = []
        self.errors: list[str] = []

    def reserve_reply(self, payload: dict[str, Any]) -> tuple[int, str] | None:
        """Record one request and reserve its deterministic response."""
        # serialize state access
        with self._lock:
            request_index = len(self.payloads)
            self.payloads.append(payload)
            # reject excess requests
            if request_index >= len(self._replies):
                self.errors.append(
                    f"unexpected model request {request_index + 1}; expected {len(self._replies)}"
                )
                return None
            return request_index, self._replies[request_index]

    def record_error(self, message: str) -> None:
        """Record a fixture protocol error."""
        # serialize state access
        with self._lock:
            self.errors.append(message)


def make_fixture_handler(state: FixtureState) -> type[http.server.BaseHTTPRequestHandler]:
    """Build a loopback-only Responses API fixture handler."""

    class FixtureHandler(http.server.BaseHTTPRequestHandler):
        """Serve deterministic OpenAI Responses SSE events."""

        server_version = "StockCodexContractFixture/1"

        def log_message(self, _format: str, *_args: Any) -> None:
            """Suppress access logs from the isolated fixture."""

        def do_GET(self) -> None:
            """Reject unexpected read endpoints."""
            state.record_error(f"unexpected GET {self.path}")
            self.send_error(http.HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:
            """Return one deterministic response stream."""
            # validate endpoint
            if self.path != "/v1/responses":
                state.record_error(f"unexpected POST {self.path}")
                self.send_error(http.HTTPStatus.NOT_FOUND)
                return

            raw_length = self.headers.get("Content-Length")
            # require bounded bodies
            if raw_length is None or not raw_length.isdigit():
                state.record_error("fixture request omitted a numeric Content-Length")
                self.send_error(http.HTTPStatus.LENGTH_REQUIRED)
                return

            body_length = int(raw_length)
            # prevent oversized reads
            if body_length > MAX_HTTP_BODY_BYTES:
                state.record_error(f"fixture request exceeded {MAX_HTTP_BODY_BYTES} bytes")
                self.send_error(http.HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return

            raw_body = self.rfile.read(body_length)
            # decode request json
            try:
                payload = json.loads(raw_body)
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                state.record_error(f"fixture request was not JSON: {error}")
                self.send_error(http.HTTPStatus.BAD_REQUEST)
                return

            # require object payloads
            if not isinstance(payload, dict):
                state.record_error("fixture request JSON was not an object")
                self.send_error(http.HTTPStatus.BAD_REQUEST)
                return

            reservation = state.reserve_reply(payload)
            # reject unplanned model calls
            if reservation is None:
                self.send_error(http.HTTPStatus.TOO_MANY_REQUESTS)
                return

            request_index, reply_text = reservation
            response_id = f"resp_fixture_{request_index + 1}_{uuid.uuid4().hex}"
            item_id = f"msg_fixture_{request_index + 1}_{uuid.uuid4().hex}"
            item = {
                "id": item_id,
                "type": "message",
                "status": "completed",
                "role": "assistant",
                "content": [
                    {
                        "type": "output_text",
                        "text": reply_text,
                        "annotations": [],
                    }
                ],
            }
            response = {
                "id": response_id,
                "object": "response",
                "created_at": int(time.time()),
                "status": "completed",
                "model": "gpt-5.1-codex-mini",
                "output": [item],
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": 3,
                    "total_tokens": 13,
                    "input_tokens_details": {"cached_tokens": 0},
                    "output_tokens_details": {"reasoning_tokens": 0},
                },
            }
            initial_response = {**response, "status": "in_progress", "output": []}
            in_progress_item = {**item, "status": "in_progress", "content": []}
            events = [
                {"type": "response.created", "response": initial_response},
                {
                    "type": "response.output_item.added",
                    "output_index": 0,
                    "item": in_progress_item,
                },
                {
                    "type": "response.content_part.added",
                    "item_id": item_id,
                    "output_index": 0,
                    "content_index": 0,
                    "part": {"type": "output_text", "text": "", "annotations": []},
                },
                {
                    "type": "response.output_text.delta",
                    "item_id": item_id,
                    "output_index": 0,
                    "content_index": 0,
                    "delta": reply_text,
                },
                {
                    "type": "response.output_text.done",
                    "item_id": item_id,
                    "output_index": 0,
                    "content_index": 0,
                    "text": reply_text,
                },
                {
                    "type": "response.output_item.done",
                    "output_index": 0,
                    "item": item,
                },
                {"type": "response.completed", "response": response},
            ]
            # encode one complete event stream
            encoded_events = "".join(
                f"data: {json.dumps(event, separators=(',', ':'))}\n\n" for event in events
            ).encode("utf-8")
            self.send_response(http.HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(encoded_events)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(encoded_events)

    return FixtureHandler


class StockCodexClient:
    """Exchange bounded JSONL RPC messages with one owned app-server process."""

    def __init__(self, process: subprocess.Popen[bytes]) -> None:
        """Initialize app-server RPC state."""
        require(process.stdin is not None, "app-server stdin pipe was not created")
        require(process.stdout is not None, "app-server stdout pipe was not created")
        self.process = process
        self._stdin = process.stdin
        self._stdout = process.stdout
        self._selector = selectors.DefaultSelector()
        self._selector.register(self._stdout, selectors.EVENT_READ)
        self._buffer = bytearray()
        self._next_id = 1
        self._responses: dict[int, dict[str, Any]] = {}
        self.notifications: list[dict[str, Any]] = []

    def close(self) -> None:
        """Release local selector resources."""
        self._selector.close()

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        """Send one client notification."""
        message: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        # attach supplied params
        if params is not None:
            message["params"] = params
        self._write(message)

    def request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        timeout: float = RPC_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """Send one request and return its result object."""
        response = self.request_raw(method, params, timeout)
        # surface rpc errors
        if "error" in response:
            raise ContractFailure(f"{method} returned JSON-RPC error: {response['error']}")
        result = response.get("result")
        require(isinstance(result, dict), f"{method} result was not an object: {result!r}")
        return result

    def request_raw(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        timeout: float = RPC_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """Send one request and return its full response envelope."""
        request_id = self._next_id
        self._next_id += 1
        message: dict[str, Any] = {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
        }
        # attach supplied params
        if params is not None:
            message["params"] = params
        self._write(message)
        deadline = time.monotonic() + timeout
        # wait for matching response
        while request_id not in self._responses:
            self._read_and_record(deadline)
        return self._responses.pop(request_id)

    def wait_for_notification(
        self,
        method: str,
        predicate: Callable[[dict[str, Any]], bool],
        start_index: int,
        timeout: float = TURN_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """Wait for one matching notification at or after an index."""
        deadline = time.monotonic() + timeout
        # scan existing and incoming events
        while True:
            # inspect unconsumed range
            for notification in self.notifications[start_index:]:
                # match method and shape
                if notification.get("method") == method and predicate(notification):
                    return notification
            self._read_and_record(deadline)

    def _write(self, message: dict[str, Any]) -> None:
        """Write one compact JSONL message."""
        require(self.process.poll() is None, "app-server exited before request write")
        payload = json.dumps(message, separators=(",", ":")).encode("utf-8") + b"\n"
        # bound client frames
        require(len(payload) <= MAX_JSON_LINE_BYTES, "outgoing JSON-RPC frame exceeded limit")
        self._stdin.write(payload)
        self._stdin.flush()

    def _read_and_record(self, deadline: float) -> None:
        """Read and classify one app-server JSONL message."""
        message = self._read_message(deadline)
        message_id = message.get("id")
        method = message.get("method")
        # reject server callbacks
        if method is not None and message_id is not None:
            raise ContractFailure(
                f"app-server issued unsupported callback {method!r}; "
                "fixture will not synthesize replies"
            )
        # collect notifications
        if method is not None:
            self.notifications.append(message)
            return
        # collect request responses
        if isinstance(message_id, int):
            self._responses[message_id] = message
            return
        raise ContractFailure(f"unrecognized app-server message: {message!r}")

    def _read_message(self, deadline: float) -> dict[str, Any]:
        """Read one bounded newline-delimited JSON object."""
        # fill until one line exists
        while b"\n" not in self._buffer:
            remaining = deadline - time.monotonic()
            # enforce deadline
            if remaining <= 0:
                raise ContractFailure("timed out waiting for app-server JSON-RPC output")
            events = self._selector.select(remaining)
            # enforce readiness
            if not events:
                raise ContractFailure("timed out waiting for app-server JSON-RPC output")
            chunk = os.read(self._stdout.fileno(), 65536)
            # report early exit
            if not chunk:
                return_code = self.process.poll()
                raise ContractFailure(f"app-server stdout closed early (exit {return_code})")
            self._buffer.extend(chunk)
            # bound inbound frames
            if len(self._buffer) > MAX_JSON_LINE_BYTES and b"\n" not in self._buffer:
                raise ContractFailure("incoming JSON-RPC frame exceeded limit")

        raw_line, _, remainder = self._buffer.partition(b"\n")
        self._buffer = bytearray(remainder)
        # reject empty lines
        if not raw_line.strip():
            return self._read_message(deadline)
        # decode one object
        try:
            message = json.loads(raw_line)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ContractFailure(f"app-server emitted invalid JSONL: {error}") from error
        require(isinstance(message, dict), f"app-server JSONL was not an object: {message!r}")
        return message


def parse_args() -> argparse.Namespace:
    """Parse command-line inputs."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--codex-bin",
        help="stock Codex executable to verify (default: resolve codex from PATH)",
    )
    return parser.parse_args()


def resolve_codex_binary(requested: str | None) -> Path:
    """Resolve the exact executable under test."""
    candidate = requested or shutil.which("codex")
    require(candidate is not None, "codex executable was not found on PATH")
    resolved = Path(candidate).expanduser().resolve()
    require(resolved.is_file(), f"codex executable is not a file: {resolved}")
    require(os.access(resolved, os.X_OK), f"codex executable is not executable: {resolved}")
    return resolved


def isolated_environment(root: Path, codex_home: Path) -> dict[str, str]:
    """Build a credential-free allowlisted child environment."""
    path_value = os.environ.get("PATH")
    require(path_value is not None, "PATH is required to launch stock Codex")
    return {
        "PATH": path_value,
        "HOME": str(root / "home"),
        "CODEX_HOME": str(codex_home),
        "XDG_CONFIG_HOME": str(root / "xdg-config"),
        "XDG_CACHE_HOME": str(root / "xdg-cache"),
        "XDG_DATA_HOME": str(root / "xdg-data"),
        "TMPDIR": str(root / "tmp"),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
    }


def write_isolated_config(codex_home: Path, fixture_port: int) -> None:
    """Write a private no-auth loopback model profile."""
    config = f'''model = "gpt-5.1-codex-mini"
model_provider = "mock"

[analytics]
enabled = false

[model_providers.mock]
name = "Local deterministic fixture"
base_url = "http://127.0.0.1:{fixture_port}/v1"
wire_api = "responses"
requires_openai_auth = false
'''
    (codex_home / "config.toml").write_text(config, encoding="utf-8")


def read_stderr_tail(path: Path, limit: int = 16 * 1024) -> str:
    """Read a bounded diagnostic tail from the isolated process."""
    # return no diagnostics when absent
    if not path.exists():
        return ""
    with path.open("rb") as stderr_file:
        stderr_file.seek(0, os.SEEK_END)
        size = stderr_file.tell()
        stderr_file.seek(max(0, size - limit))
        return stderr_file.read(limit).decode("utf-8", errors="replace").strip()


def stop_owned_process(process: subprocess.Popen[bytes]) -> None:
    """Stop only the app-server process created by this script."""
    # skip completed processes
    if process.poll() is not None:
        return
    process.send_signal(signal.SIGTERM)
    # allow graceful shutdown
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=3)


def validate_catalog(result: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Validate and summarize the stock collaboration mode catalog."""
    rows = result.get("data")
    require(isinstance(rows, list), "collaborationMode/list data was not an array")
    # index named modes
    by_mode = {
        row.get("mode"): row
        for row in rows
        if isinstance(row, dict) and isinstance(row.get("mode"), str)
    }
    # require stock modes
    for expected_mode in ("plan", "default"):
        require(expected_mode in by_mode, f"collaboration catalog omitted {expected_mode!r}")
        required_keys = {"name", "mode", "model", "reasoning_effort"}
        require(
            required_keys <= set(by_mode[expected_mode]),
            f"{expected_mode} mode omitted required fields: {by_mode[expected_mode]!r}",
        )
    # report exact observed keys
    summary = [
        {
            "name": row["name"],
            "mode": row["mode"],
            "model": row["model"],
            "reasoning_effort": row["reasoning_effort"],
            "keys": sorted(row),
        }
        for row in (by_mode["plan"], by_mode["default"])
    ]
    return by_mode["plan"], summary


def validate_no_turn_error(response: dict[str, Any]) -> dict[str, Any]:
    """Validate stock behavior before a rollout exists."""
    error = response.get("error")
    require(isinstance(error, dict), "pre-turn thread/turns/list unexpectedly succeeded")
    require(error.get("code") == -32600, f"pre-turn error code changed: {error!r}")
    return {
        "code": error.get("code"),
        "message": error.get("message"),
    }


def agent_message_texts(turn: dict[str, Any]) -> list[str]:
    """Extract completed assistant text from one full turn record."""
    items = turn.get("items")
    require(isinstance(items, list), f"full turn omitted items: {turn!r}")
    texts: list[str] = []
    # collect assistant messages
    for item in items:
        # ignore non-message items
        if not isinstance(item, dict) or item.get("type") != "agentMessage":
            continue
        text = item.get("text")
        # keep textual messages
        if isinstance(text, str):
            texts.append(text)
    return texts


def validate_turn_page(
    page: dict[str, Any],
    expected_turn_id: str,
    expected_reply: str,
    page_number: int,
) -> dict[str, Any]:
    """Validate one full, single-item chronological turn page."""
    data = page.get("data")
    require(isinstance(data, list), f"turn page {page_number} data was not an array")
    require(len(data) == 1, f"turn page {page_number} expected one row, got {len(data)}")
    turn = data[0]
    require(isinstance(turn, dict), f"turn page {page_number} row was not an object")
    require(turn.get("id") == expected_turn_id, f"turn page {page_number} id/order changed")
    require(turn.get("status") == "completed", f"turn page {page_number} was not completed")
    texts = agent_message_texts(turn)
    require(expected_reply in texts, f"turn page {page_number} omitted reply {expected_reply!r}")
    return {
        "turnId": turn["id"],
        "status": turn["status"],
        "assistantTexts": texts,
        "itemCount": len(turn["items"]),
        "keys": sorted(turn),
    }


def summarize_collaboration_mode(collaboration_mode: dict[str, Any]) -> dict[str, Any]:
    """Describe one collaboration mode without dumping built-in instructions."""
    mode_settings = collaboration_mode["settings"]
    developer_instructions = mode_settings["developer_instructions"]
    return {
        "mode": collaboration_mode["mode"],
        "settings": {
            "model": mode_settings["model"],
            "reasoning_effort": mode_settings["reasoning_effort"],
            "developer_instructions": {
                "type": type(developer_instructions).__name__,
                "nonEmpty": bool(developer_instructions),
                "length": len(developer_instructions),
            },
        },
    }


def summarize_mode_event(event: dict[str, Any]) -> dict[str, Any]:
    """Describe exact mode-event keys without dumping built-in instructions."""
    params = event["params"]
    thread_settings = params["threadSettings"]
    collaboration_mode = thread_settings["collaborationMode"]
    mode_settings = collaboration_mode["settings"]
    return {
        "method": event["method"],
        "envelopeKeys": sorted(event),
        "paramsKeys": sorted(params),
        "threadSettingsKeys": sorted(thread_settings),
        "collaborationModeKeys": sorted(collaboration_mode),
        "modeSettingsKeys": sorted(mode_settings),
        "summary": thread_settings.get("summary"),
        "collaborationMode": summarize_collaboration_mode(collaboration_mode),
    }


def validate_array_result(
    method: str,
    result: dict[str, Any],
    array_key: str,
) -> dict[str, Any]:
    """Validate one passive stock result and report only its public shape."""
    rows = result.get(array_key)
    require(isinstance(rows, list), f"{method} omitted {array_key!r} array")
    return {
        "keys": sorted(result),
        "count": len(rows),
    }


def private_user_config_layer(
    result: dict[str, Any],
    expected_file: Path,
) -> dict[str, Any]:
    """Return the one exact base-user layer for the disposable profile."""
    layers = result.get("layers")
    require(isinstance(layers, list), "config/read omitted requested layers")
    matches: list[dict[str, Any]] = []
    # match only the task-owned base user file, never profiles or other layers
    for raw_layer in layers:
        # ignore unrelated well-formed and malformed layers
        if not isinstance(raw_layer, dict):
            continue
        name = raw_layer.get("name")
        # require the exact disposable file and no profile overlay
        if (
            isinstance(name, dict)
            and name.get("type") == "user"
            and name.get("profile") is None
            and name.get("file") == str(expected_file)
        ):
            matches.append(raw_layer)
    require(len(matches) == 1, "config/read did not prove one exact disposable user layer")
    layer = matches[0]
    require(
        isinstance(layer.get("version"), str) and bool(layer["version"]),
        "disposable user layer omitted version",
    )
    require(isinstance(layer.get("config"), dict), "disposable user layer omitted config")
    return layer


def run_contracts(codex_binary: Path) -> dict[str, Any]:
    """Run the isolated stock app-server conformance sequence."""
    replies = ["stock-local-ok-1", "stock-local-ok-2"]
    prompts = [
        "Reply exactly stock-local-ok-1. Do not use tools.",
        "Reply exactly stock-local-ok-2. Do not use tools.",
    ]
    fixture_state = FixtureState(replies)
    fixture = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), make_fixture_handler(fixture_state)
    )
    fixture.daemon_threads = True
    fixture_thread = threading.Thread(target=fixture.serve_forever, daemon=True)
    fixture_thread.start()
    process: subprocess.Popen[bytes] | None = None
    client: StockCodexClient | None = None
    stderr_path: Path | None = None
    temporary_directory: tempfile.TemporaryDirectory[str] | None = None

    # isolate all process state
    try:
        temporary_directory = tempfile.TemporaryDirectory(prefix="stock-codex-contract-")
        # defer cleanup until the owned process exits
        with contextlib.nullcontext(temporary_directory.name) as temporary_root:
            root = Path(temporary_root)
            codex_home = root / "codex-home"
            workspace = root / "workspace"
            stderr_path = root / "app-server.stderr"
            # create private directories
            for directory in (
                root / "home",
                codex_home,
                workspace,
                root / "xdg-config",
                root / "xdg-cache",
                root / "xdg-data",
                root / "tmp",
            ):
                directory.mkdir(mode=0o700)
            write_isolated_config(codex_home, fixture.server_address[1])
            environment = isolated_environment(root, codex_home)
            version = subprocess.run(
                [str(codex_binary), "--version"],
                cwd=workspace,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                check=True,
                timeout=10,
            ).stdout.decode("utf-8", errors="replace").strip()

            with stderr_path.open("wb") as stderr_file:
                process = subprocess.Popen(
                    [str(codex_binary), "app-server", "--listen", "stdio://"],
                    cwd=workspace,
                    env=environment,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=stderr_file,
                    start_new_session=True,
                )
                client = StockCodexClient(process)

                # establish app-server protocol
                initialized = client.request(
                    "initialize",
                    {
                        "clientInfo": {
                            "name": "remote-agent-console",
                            "title": "Stock RAC local fixture",
                            "version": "1.0.0",
                        },
                        "capabilities": {
                            "experimentalApi": True,
                            "requestAttestation": False,
                        },
                    },
                )
                client.notify("initialized")
                require(
                    {"codexHome", "platformFamily", "platformOs", "userAgent"}
                    <= set(initialized),
                    f"initialize result keys changed: {sorted(initialized)}",
                )

                # create an isolated read-only thread
                started = client.request(
                    "thread/start",
                    {
                        "cwd": str(workspace),
                        "sandbox": "read-only",
                        "approvalPolicy": "never",
                    },
                )
                thread = started.get("thread")
                require(isinstance(thread, dict), "thread/start omitted thread object")
                thread_id = thread.get("id")
                require(isinstance(thread_id, str) and thread_id, "thread/start omitted thread id")

                # prove optimistic writes only against the task-owned private profile
                config_file = (codex_home / "config.toml").resolve()
                config_before = client.request(
                    "config/read", {"cwd": str(workspace), "includeLayers": True}
                )
                user_layer_before = private_user_config_layer(config_before, config_file)
                version_before = user_layer_before["version"]
                require(
                    user_layer_before["config"].get("model_verbosity") is None,
                    "disposable profile unexpectedly declared model_verbosity",
                )
                write_receipt = client.request(
                    "config/batchWrite",
                    {
                        "filePath": str(config_file),
                        "expectedVersion": version_before,
                        "reloadUserConfig": False,
                        "edits": [
                            {
                                "keyPath": "model_verbosity",
                                "value": "high",
                                "mergeStrategy": "upsert",
                            }
                        ],
                    },
                )
                require(
                    set(write_receipt) == {
                        "filePath",
                        "overriddenMetadata",
                        "status",
                        "version",
                    },
                    f"config/batchWrite receipt keys changed: {sorted(write_receipt)}",
                )
                require(
                    write_receipt.get("filePath") == str(config_file),
                    "config/batchWrite receipt named another file",
                )
                require(
                    write_receipt.get("status") == "ok"
                    and write_receipt.get("overriddenMetadata") is None,
                    f"disposable preference write was overridden: {write_receipt!r}",
                )
                version_after_write = write_receipt.get("version")
                require(
                    isinstance(version_after_write, str)
                    and bool(version_after_write)
                    and version_after_write != version_before,
                    "config/batchWrite did not advance the exact layer version",
                )
                config_after_write = client.request(
                    "config/read", {"cwd": str(workspace), "includeLayers": True}
                )
                user_layer_after_write = private_user_config_layer(
                    config_after_write, config_file
                )
                require(
                    user_layer_after_write["version"] == version_after_write
                    and user_layer_after_write["config"].get("model_verbosity") == "high",
                    "native config readback did not match the fixed preference receipt",
                )

                # retry the same private file with the now-stale original version
                stale_response = client.request_raw(
                    "config/batchWrite",
                    {
                        "filePath": str(config_file),
                        "expectedVersion": version_before,
                        "reloadUserConfig": False,
                        "edits": [
                            {
                                "keyPath": "model_verbosity",
                                "value": "low",
                                "mergeStrategy": "upsert",
                            }
                        ],
                    },
                )
                stale_error = stale_response.get("error")
                require(
                    isinstance(stale_error, dict)
                    and isinstance(stale_error.get("code"), int)
                    and isinstance(stale_error.get("message"), str),
                    f"stale config write unexpectedly succeeded: {stale_response!r}",
                )
                config_after_stale = client.request(
                    "config/read", {"cwd": str(workspace), "includeLayers": True}
                )
                user_layer_after_stale = private_user_config_layer(
                    config_after_stale, config_file
                )
                require(
                    user_layer_after_stale["version"] == version_after_write
                    and user_layer_after_stale["config"].get("model_verbosity") == "high",
                    "stale config write changed the private preference or version",
                )
                require(
                    fixture_state.payloads == [],
                    "private config write proof unexpectedly called model",
                )
                private_profile_write = {
                    "preference": "model_verbosity",
                    "requestedValue": "high",
                    "receiptKeys": sorted(write_receipt),
                    "receiptStatus": write_receipt["status"],
                    "filePathMatched": True,
                    "versionAdvanced": True,
                    "readbackValue": user_layer_after_write["config"][
                        "model_verbosity"
                    ],
                    "readbackVersionMatched": True,
                    "staleWriteError": {
                        "code": stale_error["code"],
                        "message": stale_error["message"],
                    },
                    "valueAfterStaleWrite": user_layer_after_stale["config"][
                        "model_verbosity"
                    ],
                    "versionAfterStaleWriteMatched": True,
                    "reloadUserConfig": False,
                }

                plan_row, catalog = validate_catalog(client.request("collaborationMode/list", {}))

                # exercise no-model read paths
                thread_read_before = client.request(
                    "thread/read", {"threadId": thread_id, "includeTurns": False}
                )
                memory_read = client.request("thread/memory/read", {"threadId": thread_id})
                memory_status = client.request("memory/status", {})
                background = client.request(
                    "thread/backgroundTerminals/list", {"threadId": thread_id}
                )
                require(
                    fixture_state.payloads == [],
                    "read-only inventory unexpectedly called model",
                )
                require("summary" in memory_read, "thread/memory/read omitted summary")
                require(
                    {"v2ConsolidatedThreads", "v2Ready"} <= set(memory_status),
                    f"memory/status keys changed: {sorted(memory_status)}",
                )
                require(
                    background.get("data") == [],
                    "new thread had background terminal inventory",
                )
                require(
                    "nextCursor" in background,
                    "background terminal inventory omitted nextCursor",
                )
                no_turn_response = client.request_raw(
                    "thread/turns/list",
                    {
                        "threadId": thread_id,
                        "sortDirection": "asc",
                        "limit": 1,
                        "itemsView": "full",
                    },
                )
                no_turn_error = validate_no_turn_error(no_turn_response)

                plan_mode = {
                    "mode": "plan",
                    "settings": {
                        "model": plan_row.get("model") or started.get("model"),
                        "reasoning_effort": plan_row.get("reasoning_effort")
                        or started.get("reasoningEffort"),
                        "developer_instructions": None,
                    },
                }
                settings_notification_start = len(client.notifications)
                settings_update_response = client.request(
                    "thread/settings/update",
                    {
                        "threadId": thread_id,
                        "collaborationMode": plan_mode,
                        "summary": "concise",
                    },
                )
                require(
                    settings_update_response == {},
                    "thread/settings/update response was not the schema-defined empty object: "
                    f"{settings_update_response!r}",
                )
                settings_update_event = client.wait_for_notification(
                    "thread/settings/updated",
                    lambda event: isinstance(event.get("params"), dict)
                    and event["params"].get("threadId") == thread_id
                    and isinstance(event["params"].get("threadSettings"), dict)
                    and event["params"]["threadSettings"].get("summary") == "concise"
                    and isinstance(
                        event["params"]["threadSettings"].get("collaborationMode"), dict
                    )
                    and event["params"]["threadSettings"]["collaborationMode"].get("mode")
                    == "plan",
                    settings_notification_start,
                )
                update_settings = settings_update_event["params"]["threadSettings"]
                update_mode = update_settings["collaborationMode"]
                update_mode_settings = update_mode.get("settings")
                require(
                    isinstance(update_mode_settings, dict)
                    and update_mode_settings.get("model") == plan_mode["settings"]["model"]
                    and update_mode_settings.get("reasoning_effort")
                    == plan_mode["settings"]["reasoning_effort"],
                    f"settings update event model/effort changed: {update_mode!r}",
                )
                require(
                    isinstance(update_mode_settings.get("developer_instructions"), str)
                    and bool(update_mode_settings["developer_instructions"]),
                    "settings update did not expand stock plan instructions from null",
                )
                # prove settings updates cannot silently change authority or thread identity
                for settings_key, start_key in (
                    ("approvalPolicy", "approvalPolicy"),
                    ("approvalsReviewer", "approvalsReviewer"),
                    ("cwd", "cwd"),
                    ("model", "model"),
                    ("modelProvider", "modelProvider"),
                ):
                    require(
                        update_settings.get(settings_key) == started.get(start_key),
                        f"settings update changed {settings_key}: "
                        f"{update_settings.get(settings_key)!r} != {started.get(start_key)!r}",
                    )

                # exercise additional passive stock reads without refresh or discovery
                installed_apps = client.request(
                    "app/installed", {"threadId": thread_id, "forceRefresh": False}
                )
                installed_plugins = client.request(
                    "plugin/installed",
                    {"cwds": [str(workspace)], "installSuggestionPluginNames": []},
                )
                permission_profiles = client.request(
                    "permissionProfile/list", {"cwd": str(workspace), "limit": 100}
                )
                detected_configs = client.request(
                    "externalAgentConfig/detect",
                    {"cwds": [str(workspace)], "includeHome": False, "maxSessions": 0},
                )
                account = client.request("account/read", {"refreshToken": False})
                passive_reads = {
                    "apps": validate_array_result(
                        "app/installed", installed_apps, "apps"
                    ),
                    "plugins": validate_array_result(
                        "plugin/installed", installed_plugins, "marketplaces"
                    ),
                    "permissionProfiles": validate_array_result(
                        "permissionProfile/list", permission_profiles, "data"
                    ),
                    "externalAgentConfigs": validate_array_result(
                        "externalAgentConfig/detect", detected_configs, "items"
                    ),
                    "account": {
                        "keys": sorted(account),
                        "requiresOpenaiAuth": account.get("requiresOpenaiAuth"),
                        "accountPresent": account.get("account") is not None,
                    },
                }
                require(
                    isinstance(account.get("requiresOpenaiAuth"), bool),
                    "account/read omitted requiresOpenaiAuth boolean",
                )
                require(
                    fixture_state.payloads == [],
                    "passive stock reads unexpectedly called model",
                )
                turn_ids: list[str] = []
                completed_event_summaries: list[dict[str, Any]] = []
                resumed: dict[str, Any] | None = None
                resumed_mode: dict[str, Any] | None = None

                # create two real local fixture turns
                for turn_index, (prompt, expected_reply) in enumerate(
                    zip(prompts, replies, strict=True), start=1
                ):
                    notification_start = len(client.notifications)
                    turn_started = client.request(
                        "turn/start",
                        {
                            "threadId": thread_id,
                            "input": [
                                {"type": "text", "text": prompt, "text_elements": []}
                            ],
                        },
                    )
                    turn = turn_started.get("turn")
                    require(isinstance(turn, dict), f"turn {turn_index} start omitted turn")
                    turn_id = turn.get("id")
                    require(
                        isinstance(turn_id, str) and turn_id,
                        f"turn {turn_index} start omitted id",
                    )
                    turn_ids.append(turn_id)

                    completed_item = client.wait_for_notification(
                        "item/completed",
                        lambda event, reply=expected_reply: isinstance(event.get("params"), dict)
                        and isinstance(event["params"].get("item"), dict)
                        and event["params"]["item"].get("type") == "agentMessage"
                        and event["params"]["item"].get("text") == reply,
                        notification_start,
                    )
                    completed_turn = client.wait_for_notification(
                        "turn/completed",
                        lambda event, expected_id=turn_id: isinstance(event.get("params"), dict)
                        and isinstance(event["params"].get("turn"), dict)
                        and event["params"]["turn"].get("id") == expected_id
                        and event["params"]["turn"].get("status") == "completed",
                        notification_start,
                    )
                    completed_event_summaries.append(
                        {
                            "turnId": turn_id,
                            "itemMethod": completed_item["method"],
                            "itemType": completed_item["params"]["item"]["type"],
                            "reply": completed_item["params"]["item"]["text"],
                            "turnMethod": completed_turn["method"],
                            "turnStatus": completed_turn["params"]["turn"]["status"],
                        }
                    )

                    # create the rollout before testing same-process resume readback
                    if turn_index == 1:
                        resumed = client.request("thread/resume", {"threadId": thread_id})
                        require(
                            len(fixture_state.payloads) == 1,
                            "thread/resume unexpectedly called model",
                        )
                        resumed_thread = resumed.get("thread")
                        require(
                            isinstance(resumed_thread, dict)
                            and resumed_thread.get("id") == thread_id,
                            "thread/resume returned another thread",
                        )
                        candidate_mode = resumed.get("collaborationMode")
                        require(
                            isinstance(candidate_mode, dict)
                            and candidate_mode.get("mode") == "plan",
                            "thread/resume omitted the updated collaboration mode: "
                            f"{candidate_mode!r}",
                        )
                        resumed_mode = candidate_mode
                        resumed_mode_settings = resumed_mode.get("settings")
                        require(
                            isinstance(resumed_mode_settings, dict)
                            and resumed_mode_settings.get("model")
                            == plan_mode["settings"]["model"]
                            and resumed_mode_settings.get("reasoning_effort")
                            == plan_mode["settings"]["reasoning_effort"],
                            f"thread/resume collaboration settings changed: {resumed_mode!r}",
                        )
                        # compare response fields against the pre-update thread response
                        for response_key in (
                            "approvalPolicy",
                            "approvalsReviewer",
                            "cwd",
                            "model",
                            "modelProvider",
                            "sandbox",
                        ):
                            require(
                                resumed.get(response_key) == started.get(response_key),
                                f"thread/resume changed {response_key}: "
                                f"{resumed.get(response_key)!r} != "
                                f"{started.get(response_key)!r}",
                            )

                require(len(set(turn_ids)) == 2, "stock app-server reused a turn id")
                require(len(fixture_state.payloads) == 2, "expected exactly two model requests")
                require(not fixture_state.errors, f"fixture errors: {fixture_state.errors}")
                require(
                    resumed is not None and resumed_mode is not None,
                    "thread/resume contract was not exercised",
                )

                # prove each request carried its intended prompt
                for request_index, expected_prompt in enumerate(prompts):
                    serialized_payload = json.dumps(
                        fixture_state.payloads[request_index], separators=(",", ":")
                    )
                    require(
                        expected_prompt in serialized_payload,
                        f"model request {request_index + 1} omitted its user prompt",
                    )

                thread_read_after = client.request(
                    "thread/read", {"threadId": thread_id, "includeTurns": False}
                )
                read_thread = thread_read_after.get("thread")
                require(isinstance(read_thread, dict), "thread/read omitted thread object")
                require(read_thread.get("id") == thread_id, "thread/read returned another thread")
                require(
                    read_thread.get("turns") == [],
                    "thread/read includeTurns=false unexpectedly returned turn bodies",
                )

                # page through full chronological turns
                first_page = client.request(
                    "thread/turns/list",
                    {
                        "threadId": thread_id,
                        "sortDirection": "asc",
                        "limit": 1,
                        "itemsView": "full",
                    },
                )
                first_cursor = first_page.get("nextCursor")
                require(
                    isinstance(first_cursor, str) and first_cursor,
                    "first turn page omitted continuation cursor",
                )
                second_page = client.request(
                    "thread/turns/list",
                    {
                        "threadId": thread_id,
                        "sortDirection": "asc",
                        "limit": 1,
                        "itemsView": "full",
                        "cursor": first_cursor,
                    },
                )
                page_summaries = [
                    validate_turn_page(first_page, turn_ids[0], replies[0], 1),
                    validate_turn_page(second_page, turn_ids[1], replies[1], 2),
                ]
                require(second_page.get("nextCursor") is None, "second turn page had extra rows")
                require(
                    "backwardsCursor" in first_page and "backwardsCursor" in second_page,
                    "turn pagination omitted backwardsCursor",
                )

                # collect this thread's settings notifications
                settings_events = [
                    event
                    for event in client.notifications
                    if event.get("method") == "thread/settings/updated"
                    and isinstance(event.get("params"), dict)
                    and event["params"].get("threadId") == thread_id
                ]
                require(settings_events, "settings update emitted no thread/settings/updated event")
                # validate every observed settings event
                for event in settings_events:
                    params = event["params"]
                    require(
                        set(params) == {"threadId", "threadSettings"},
                        f"settings event params changed: {sorted(params)}",
                    )
                    thread_settings = params.get("threadSettings")
                    require(
                        isinstance(thread_settings, dict),
                        "settings event omitted threadSettings object",
                    )
                    require(
                        thread_settings.get("summary") == "concise",
                        f"settings event summary changed: {thread_settings!r}",
                    )
                    collaboration_mode = thread_settings.get("collaborationMode")
                    require(
                        isinstance(collaboration_mode, dict)
                        and collaboration_mode.get("mode") == "plan",
                        f"settings event mode changed: {thread_settings!r}",
                    )
                    mode_settings = collaboration_mode.get("settings")
                    require(
                        isinstance(mode_settings, dict)
                        and mode_settings.get("model") == plan_mode["settings"]["model"]
                        and mode_settings.get("reasoning_effort")
                        == plan_mode["settings"]["reasoning_effort"],
                        f"settings event model/effort changed: {collaboration_mode!r}",
                    )
                    require(
                        isinstance(mode_settings.get("developer_instructions"), str)
                        and bool(mode_settings["developer_instructions"]),
                        "stock plan instructions were not expanded from null",
                    )

                diagnostics = read_stderr_tail(stderr_path)
                require(process.poll() is None, f"app-server exited unexpectedly: {diagnostics}")
                before_thread = thread_read_before.get("thread")
                require(
                    isinstance(before_thread, dict),
                    "initial thread/read omitted thread object",
                )
                require(
                    before_thread.get("id") == thread_id,
                    "initial thread/read returned another thread",
                )
                require(
                    before_thread.get("turns") == [],
                    "initial thread/read includeTurns=false returned turn bodies",
                )

                return {
                    "status": "PASS",
                    "codexBinary": str(codex_binary),
                    "codexVersion": version,
                    "initializeKeys": sorted(initialized),
                    "threadStartKeys": sorted(started),
                    "collaborationCatalog": catalog,
                    "noModelReads": {
                        "threadReadKeys": sorted(before_thread),
                        "threadReadTurnCount": len(before_thread.get("turns", [])),
                        "memoryReadKeys": sorted(memory_read),
                        "memoryStatus": memory_status,
                        "backgroundTerminalCount": len(background["data"]),
                        "modelRequestsBeforeTurns": 0,
                    },
                    "preTurnTurnsList": no_turn_error,
                    "privateProfileWrite": private_profile_write,
                    "settingsUpdate": {
                        "response": settings_update_response,
                        "eventShape": summarize_mode_event(settings_update_event),
                        "resumeKeys": sorted(resumed),
                        "resumeCollaborationMode": summarize_collaboration_mode(
                            resumed_mode
                        ),
                        "modelRequestCountAtResume": 1,
                    },
                    "passiveStockReads": passive_reads,
                    "modelRequestCount": len(fixture_state.payloads),
                    "completedEvents": completed_event_summaries,
                    "pagination": {
                        "limit": 1,
                        "sortDirection": "asc",
                        "itemsView": "full",
                        "pages": page_summaries,
                        "firstNextCursorPresent": True,
                        "secondNextCursor": second_page.get("nextCursor"),
                    },
                    "settingsEventCount": len(settings_events),
                    "settingsEventShape": summarize_mode_event(settings_events[0]),
                    "cleanup": "owned process and temporary profile are removed on exit",
                }
    except Exception as error:
        # attach isolated diagnostics
        if process is not None and stderr_path is not None:
            diagnostic = read_stderr_tail(stderr_path)
            # preserve useful stderr
            if diagnostic:
                raise ContractFailure(f"{error}\napp-server stderr tail:\n{diagnostic}") from error
        raise
    finally:
        # release rpc resources first
        if client is not None:
            client.close()
        # stop only the owned child
        if process is not None:
            stop_owned_process(process)
        # remove the private profile after shutdown
        if temporary_directory is not None:
            temporary_directory.cleanup()
        fixture.shutdown()
        fixture.server_close()
        fixture_thread.join(timeout=3)


def main() -> int:
    """Run the stock conformance smoke and print its evidence."""
    args = parse_args()
    # run and report failures compactly
    try:
        codex_binary = resolve_codex_binary(args.codex_bin)
        result = run_contracts(codex_binary)
    except (ContractFailure, OSError, subprocess.SubprocessError) as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


# run as a script
if __name__ == "__main__":
    raise SystemExit(main())
