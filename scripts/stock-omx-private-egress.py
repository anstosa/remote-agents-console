#!/usr/bin/env python3
"""Bounded HTTPS relay for the separately authorized disposable OMX model test.

Importing the module opens no sockets and performs no network operations.
There is no HTTP forwarding, arbitrary destination, or credential logging.
"""
import hashlib
import ipaddress
import json
import os
import re
import select
import socket
import socketserver
import stat
import struct
import threading
from pathlib import Path

AUTH_HOST = "auth.openai.com"
MODEL_HOST = "chatgpt.com"
MAX_HEADER = 8 * 1024
MAX_CONTROL_MESSAGE = 8 * 1024
MAX_CONNECTIONS = 8
MAX_RELAY_BYTES = 64 * 1024 * 1024
CONTROL_SCHEMA = "rac-stock-omx-real-provider-control/v1"
SHA256_PATTERN = re.compile(r"[0-9a-f]{64}")
DIGEST_PATTERN = re.compile(r"sha256:[0-9a-f]{64}")


def connect_destination(header: bytes, model_allowed: bool) -> str | None:
    """Accept only the exact stock TLS destinations and a bounded CONNECT request."""
    if len(header) > MAX_HEADER or not header.endswith(b"\r\n\r\n"):
        return None
    try:
        lines = header.decode("ascii").split("\r\n")
    except UnicodeDecodeError:
        return None
    # no URI, userinfo, alternate port, wildcard host, or arbitrary HTTP method
    match = re.fullmatch(r"CONNECT ([a-z.]+):443 HTTP/1\.[01]", lines[0])
    if match is None:
        return None
    host = match.group(1)
    if host != AUTH_HOST and (host != MODEL_HOST or not model_allowed):
        return None
    # reject malformed, duplicate or conflicting host routing headers
    host_headers = []
    for line in lines[1:-2]:
        name, sep, value = line.partition(":")
        if not sep or not re.fullmatch(r"[A-Za-z0-9-]+", name) or any(ord(char) < 32 for char in value):
            return None
        if name.lower() == "host":
            host_headers.append(value.strip())
    if len(host_headers) > 1 or host_headers and host_headers[0] not in {host, f"{host}:443"}:
        return None
    return host


def public_tls_destination(host: str):
    """Resolve only globally routable TLS endpoints, never host-private addresses."""
    if host not in {AUTH_HOST, MODEL_HOST}:
        raise ValueError("unreviewed destination")
    # freeze the resolved numeric address for this one connection
    for family, kind, protocol, _, address in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM):
        if ipaddress.ip_address(address[0]).is_global and address[1] == 443:
            yield family, kind, protocol, address


class EgressBudget:
    """Share one finite byte and connection budget across the private fixture."""

    def __init__(self):
        """Start with authentication-only authority and no transfers."""
        self.lock = threading.Lock()
        self.model_allowed = False
        self.bytes = 0
        self.active = 0
        self.max_observed = 0
        self.denied = 0
        self.auth_accepted = 0
        self.auth_denied = 0
        self.model_accepted = 0
        self.model_refused_before_gate = 0
        self.model_denied_after_gate = 0
        self.other_denied = 0
        self.stopping = threading.Event()
        self.sockets = set()

    def reserve(self) -> bool:
        """Limit simultaneous connections without blocking an operator question."""
        with self.lock:
            if self.stopping.is_set() or self.active >= MAX_CONNECTIONS or self.bytes >= MAX_RELAY_BYTES:
                return False
            self.active += 1
            self.max_observed = max(self.max_observed, self.active)
            return True

    def release(self):
        """Retire exactly one accepted relay connection."""
        with self.lock:
            self.active -= 1

    def charge(self, count: int) -> bool:
        """Refuse further forwarding if the aggregate transfer budget is exhausted."""
        with self.lock:
            if self.stopping.is_set() or count < 0 or self.bytes + count > MAX_RELAY_BYTES:
                return False
            self.bytes += count
            return True

    def accept_destination(self, host: str):
        """Count only an approved destination category after its tunnel connects."""
        with self.lock:
            if host == AUTH_HOST:
                self.auth_accepted += 1
            elif host == MODEL_HOST:
                self.model_accepted += 1
            else:
                raise ValueError("unreviewed accepted destination")

    def deny_connect(self, header: bytes, model_allowed: bool):
        """Count one refused request by approved category without retaining its bytes."""
        first_line = header.partition(b"\r\n")[0]
        with self.lock:
            self.denied += 1
            if re.fullmatch(br"CONNECT auth\.openai\.com:443 HTTP/1\.[01]", first_line):
                self.auth_denied += 1
            elif re.fullmatch(br"CONNECT chatgpt\.com:443 HTTP/1\.[01]", first_line):
                if model_allowed:
                    self.model_denied_after_gate += 1
                else:
                    self.model_refused_before_gate += 1
            else:
                self.other_denied += 1

    def terminal_evidence(self, gate_result: str) -> dict:
        """Return aggregate counters without URLs, addresses, headers or TLS payloads."""
        with self.lock:
            return {
                "schema": "rac-stock-omx-egress-evidence/v1",
                "authConnectAccepted": self.auth_accepted,
                "authConnectDenied": self.auth_denied,
                "modelConnectAccepted": self.model_accepted,
                "modelConnectRefusedBeforeGate": self.model_refused_before_gate,
                "modelConnectDeniedAfterGate": self.model_denied_after_gate,
                "otherConnectDenied": self.other_denied,
                "connectDeniedTotal": self.denied,
                "totalTransferBytes": self.bytes,
                "maxObservedConnections": self.max_observed,
                "connectionLimit": MAX_CONNECTIONS,
                "transferLimitBytes": MAX_RELAY_BYTES,
                "ownerGateResult": gate_result,
            }

    def track(self, connection: socket.socket):
        """Track only sockets born within this exact relay fixture."""
        with self.lock:
            if self.stopping.is_set():
                raise OSError("relay closed")
            self.sockets.add(connection)

    def untrack(self, connection: socket.socket):
        """Remove an exact completed socket from cleanup ownership."""
        with self.lock:
            self.sockets.discard(connection)

    def stop(self):
        """Wake all relay workers on explicit fixture closure."""
        with self.lock:
            self.stopping.set()
            current = tuple(self.sockets)
        for connection in current:
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def read_connect(client: socket.socket) -> bytes:
    """Read only a bounded header, never buffer TLS or credentials."""
    header = bytearray()
    # a client cannot hide TLS data after an oversized or malformed request
    while len(header) < MAX_HEADER and not header.endswith(b"\r\n\r\n"):
        char = client.recv(1)
        if not char:
            break
        header.extend(char)
    return bytes(header)


def relay_pair(left: socket.socket, right: socket.socket, budget: EgressBudget):
    """Pass encrypted bytes directly, without retaining or inspecting payloads."""
    # periodic readiness checks permit exact fixture shutdown, never auto-answer input
    while not budget.stopping.is_set():
        readable, _, _ = select.select([left, right], [], [], 0.2)
        for source in readable:
            data = source.recv(16 * 1024)
            if not data or not budget.charge(len(data)):
                return
            target = right if source is left else left
            target.sendall(data)


class _ConnectHandler(socketserver.BaseRequestHandler):
    """Handle a single bounded allowlisted TLS connection from the mounted socket."""

    def handle(self):
        """Refuse unsupported requests without exposing private network details."""
        budget = self.server.budget
        if not budget.reserve():
            return
        upstream = None
        try:
            budget.track(self.request)
            # bound connection setup only; do not impose operator-response deadlines
            self.request.settimeout(15)
            header = read_connect(self.request)
            with budget.lock:
                model_allowed = budget.model_allowed
            host = connect_destination(header, model_allowed)
            if host is None:
                budget.deny_connect(header, model_allowed)
                self.request.sendall(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                return
            for family, kind, protocol, address in public_tls_destination(host):
                candidate = socket.socket(family, kind, protocol)
                candidate.settimeout(15)
                try:
                    candidate.connect(address)
                except OSError:
                    candidate.close()
                    continue
                upstream = candidate
                budget.track(upstream)
                break
            if upstream is None:
                self.request.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                return
            budget.accept_destination(host)
            self.request.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
            self.request.settimeout(None)
            upstream.settimeout(None)
            relay_pair(self.request, upstream, budget)
        except (OSError, ValueError):
            # diagnostics intentionally contain no headers, host addresses or TLS bytes
            return
        finally:
            if upstream is not None:
                budget.untrack(upstream)
                upstream.close()
            budget.untrack(self.request)
            budget.release()


class PrivateEgress(socketserver.ThreadingUnixStreamServer):
    """Own an exact private Unix socket, with a fixed TLS destination allowlist."""

    daemon_threads = True

    def __init__(self, path: Path):
        """Require a fresh socket in the supervisor's exclusive private directory."""
        parent = path.parent.stat()
        if not path.is_absolute() or path.exists() or path.is_symlink() or path.parent.resolve(strict=True) != path.parent or not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or (parent.st_mode & 0o077) != 0:
            raise ValueError("private egress socket is not fresh")
        self.budget = EgressBudget()
        super().__init__(str(path), _ConnectHandler)
        path.chmod(0o600)
        created = path.lstat()
        self.path = path
        self.identity = (created.st_dev, created.st_ino)

    def allow_model_after_owner(self):
        """Open only the retained stock model endpoint after external owner qualification."""
        with self.budget.lock:
            self.budget.model_allowed = True

    def deny_model(self):
        """Close the model endpoint after a failed owner-control exchange."""
        with self.budget.lock:
            self.budget.model_allowed = False

    def close_fixture(self):
        """Settle the started server and unlink only its unchanged owned socket."""
        self.budget.stop()
        self.shutdown()
        self.server_close()
        current = self.path.lstat()
        if (current.st_dev, current.st_ino) != self.identity or not stat.S_ISSOCK(current.st_mode):
            raise RuntimeError("private egress socket identity changed")
        self.path.unlink()


class OwnerProofGate:
    """Open the model destination after one capability-bound stopped-owner receipt."""

    def __init__(self, path: Path, nonce: str, review_digest: str):
        """Create one private packet listener without opening the model endpoint."""
        parent = path.parent.stat()
        # a preexisting or group-visible path cannot become control authority
        if not path.is_absolute() or path.exists() or path.is_symlink() or path.parent.resolve(strict=True) != path.parent or not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or (parent.st_mode & 0o077) != 0:
            raise ValueError("private control socket is not fresh")
        # bind only the exact reviewed digest to one unpredictable capability
        if not DIGEST_PATTERN.fullmatch(review_digest) or not SHA256_PATTERN.fullmatch(nonce):
            raise ValueError("invalid owner-gate capability")
        self.path = path
        self.nonce = nonce
        self.review_digest = review_digest
        self.stopping = threading.Event()
        self.connection_seen = False
        self.runner_root_pid = None
        self.runner_path = None
        self.socket = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.socket.bind(str(path))
        self.socket.listen(1)
        self.socket.settimeout(0.2)
        path.chmod(0o600)
        created = path.lstat()
        self.identity = (created.st_dev, created.st_ino)

    def bind_runner_scope(self, root_pid: int, runner_path: Path):
        """Bind the gate to the exact started bwrap tree and fixed runner."""
        if self.runner_root_pid is not None or not isinstance(root_pid, int) or root_pid <= 0:
            raise ValueError("invalid fixed runner scope")
        resolved = runner_path.resolve(strict=True)
        if not resolved.is_file():
            raise ValueError("fixed runner source unavailable")
        self.runner_root_pid = root_pid
        self.runner_path = resolved

    def _send(self, connection: socket.socket, payload: dict):
        """Send one finite canonical control record without logging its contents."""
        encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        # the phase channel never accepts unbounded metadata
        if len(encoded) > MAX_CONTROL_MESSAGE:
            raise ValueError("control record exceeds limit")
        connection.sendall(encoded)

    def _receive(self, connection: socket.socket) -> dict:
        """Receive exactly one finite JSON packet and reject trailing ambiguity."""
        encoded, ancillary, flags, _ = connection.recvmsg(MAX_CONTROL_MESSAGE + 1)
        # descriptors, truncation and empty packets cannot carry owner proof
        if not encoded or ancillary or len(encoded) > MAX_CONTROL_MESSAGE or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC):
            raise ValueError("invalid control record length")
        payload = json.loads(encoded)
        # a scalar cannot satisfy the fixed control schema
        if not isinstance(payload, dict):
            raise TypeError("control record is not an object")
        return payload

    def _valid_owner(self, payload: dict, namespace_pid: int) -> bool:
        """Match the exact stopped-owner contract produced by the fixed runner."""
        expected = {
            "schema", "type", "nonce", "reviewDigest", "runnerPid", "threadId",
            "ownerState", "scopeReceiptSha256", "ownerReceiptSha256",
        }
        return (
            set(payload) == expected
            and payload.get("schema") == CONTROL_SCHEMA
            and payload.get("type") == "owner-proved"
            and payload.get("nonce") == self.nonce
            and payload.get("reviewDigest") == self.review_digest
            and isinstance(payload.get("runnerPid"), int)
            and payload["runnerPid"] == namespace_pid
            and isinstance(payload.get("threadId"), str)
            and 0 < len(payload["threadId"]) <= 256
            and payload.get("ownerState") == "stopped"
            and isinstance(payload.get("scopeReceiptSha256"), str)
            and SHA256_PATTERN.fullmatch(payload["scopeReceiptSha256"]) is not None
            and isinstance(payload.get("ownerReceiptSha256"), str)
            and SHA256_PATTERN.fullmatch(payload["ownerReceiptSha256"]) is not None
        )

    def _descends_from_runner_root(self, pid: int) -> bool:
        """Require the peer to remain in the exact bwrap process tree we started."""
        current = pid
        seen = set()
        # a finite parent walk avoids trusting a reused or cyclic process identity
        for _ in range(64):
            if current == self.runner_root_pid:
                return True
            if current <= 1 or current in seen:
                return False
            seen.add(current)
            status = Path(f"/proc/{current}/status").read_text()
            parent = next((line for line in status.splitlines() if line.startswith("PPid:")), "")
            if not parent:
                return False
            current = int(parent.split()[1])
        return False

    def _fixed_runner_peer(self, connection: socket.socket) -> int | None:
        """Return the inner PID only for the exact fixed runner peer."""
        if self.runner_root_pid is None or self.runner_path is None:
            return None
        raw = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        peer_pid, peer_uid, peer_gid = struct.unpack("3i", raw)
        if peer_uid != os.getuid() or peer_gid != os.getgid() or not self._descends_from_runner_root(peer_pid):
            return None
        command = Path(f"/proc/{peer_pid}/cmdline").read_bytes().split(b"\0")
        expected = [b"/usr/bin/python3", b"-B", os.fsencode(self.runner_path)]
        if command[:3] != expected:
            return None
        status = Path(f"/proc/{peer_pid}/status").read_text()
        namespace = next((line for line in status.splitlines() if line.startswith("NSpid:")), "")
        if not namespace:
            return None
        values = namespace.split()[1:]
        return int(values[-1]) if values else None

    def serve_once(self, egress: PrivateEgress) -> bool:
        """Authorize exactly one valid owner and fail closed on every other exchange."""
        connection = None
        try:
            # only startup cancellation is polled; operator input has no deadline here
            while not self.stopping.is_set():
                try:
                    connection, _ = self.socket.accept()
                    self.connection_seen = True
                    break
                except TimeoutError:
                    continue
            # cancellation before a connection never changes relay authority
            if connection is None:
                return False
            namespace_pid = self._fixed_runner_peer(connection)
            if namespace_pid is None:
                return False
            self._send(connection, {
                "schema": CONTROL_SCHEMA, "type": "hello", "nonce": self.nonce,
                "reviewDigest": self.review_digest,
            })
            payload = self._receive(connection)
            # the first invalid client permanently consumes this one-use gate
            if not self._valid_owner(payload, namespace_pid):
                return False
            receipt = hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
            egress.allow_model_after_owner()
            try:
                self._send(connection, {
                    "schema": CONTROL_SCHEMA, "type": "model-gate-opened",
                    "nonce": self.nonce, "gateReceiptSha256": receipt,
                })
            except OSError:
                # an unacknowledged transition is never usable authority
                egress.deny_model()
                return False
            return True
        except (OSError, TypeError, ValueError, json.JSONDecodeError, UnicodeDecodeError):
            egress.deny_model()
            return False
        finally:
            # close only the accepted local peer before removing the listener
            if connection is not None:
                connection.close()
            self.socket.close()
            self._unlink_exact()

    def _unlink_exact(self):
        """Unlink only the unchanged socket created by this exact gate."""
        try:
            current = self.path.lstat()
        except FileNotFoundError:
            return
        # identity drift is an ownership failure, never cleanup permission
        if (current.st_dev, current.st_ino) != self.identity or not stat.S_ISSOCK(current.st_mode):
            raise RuntimeError("private control socket identity changed")
        self.path.unlink()

    def close_fixture(self):
        """Wake an unused gate and remove only its exact listener socket."""
        self.stopping.set()
        self.socket.close()
        self._unlink_exact()


class _BridgeHandler(socketserver.BaseRequestHandler):
    """Connect only the mounted private supervisor relay from the local namespace."""

    def handle(self):
        """Forward opaque bytes to the exact fixed Unix socket, never another host."""
        budget = self.server.budget
        if not budget.reserve():
            return
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as upstream:
            try:
                budget.track(self.request)
                budget.track(upstream)
                upstream.connect(str(self.server.egress_socket))
                relay_pair(self.request, upstream, budget)
            except OSError:
                return
            finally:
                budget.untrack(upstream)
                budget.untrack(self.request)
                budget.release()


class LocalUnixEgressBridge(socketserver.ThreadingTCPServer):
    """A loopback-only bridge in the private network namespace."""

    daemon_threads = True

    def __init__(self, egress_socket: Path):
        """Require the supervisor-mounted socket and an unpredictable private port."""
        if not egress_socket.is_absolute() or not stat.S_ISSOCK(egress_socket.lstat().st_mode):
            raise ValueError("private egress socket is unavailable")
        self.egress_socket = egress_socket
        self.budget = EgressBudget()
        super().__init__(("127.0.0.1", 0), _BridgeHandler)

    def proxy_environment(self) -> dict[str, str]:
        """Use only the stock client's local HTTP CONNECT proxy settings."""
        endpoint = f"http://127.0.0.1:{self.server_address[1]}"
        return {"HTTPS_PROXY": endpoint, "HTTP_PROXY": endpoint, "ALL_PROXY": endpoint,
                "NO_PROXY": "127.0.0.1,localhost"}

    def close_fixture(self):
        """Close the exact bridge after its supervisor has started serving."""
        self.budget.stop()
        self.shutdown()
        self.server_close()
