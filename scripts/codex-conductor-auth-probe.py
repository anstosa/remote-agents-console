#!/usr/bin/env python3
"""qualify authorized private credential refresh against isolated synthetic endpoints."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import fcntl
import http.server
import json
import os
from pathlib import Path
import re
import selectors
import socket
import ssl
import stat
import struct
import subprocess
import tempfile
import threading
import time
import urllib.request


FIXTURE_REFRESH_TOKEN = "rac-fixture-refresh-not-a-real-credential"
FIXTURE_ACCOUNT = "rac-fixture-account"
MAX_FRAME_BYTES = 1024 * 1024
MAX_REQUEST_BYTES = 64 * 1024
HOST_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
FIRST_TURNS = ("manager-a:first", "manager-b:first")
CONTINUING_TURNS = ("manager-a:continued", "manager-b:continued")
TURN_MARKERS = FIRST_TURNS + CONTINUING_TURNS


def synthetic_auth():
    """construct expired nonsecret credentials without reading account state."""
    claims = {
        "exp": 1,
        "email": "conductor-fixture@example.invalid",
        "https://api.openai.com/auth": {
            "chatgpt_account_id": FIXTURE_ACCOUNT,
            "chatgpt_user_id": "rac-fixture-user",
            "chatgpt_plan_type": "plus"
        }
    }
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    token = "eyJhbGciOiJub25lIn0." + payload + ".fixture"
    return {
        "auth_mode": "chatgpt",
        "tokens": {
            "account_id": FIXTURE_ACCOUNT,
            "id_token": token,
            "access_token": token,
            "refresh_token": FIXTURE_REFRESH_TOKEN
        },
        "last_refresh": "2000-01-01T00:00:00Z"
    }


def private_network(outer, current, interfaces):
    """require independently selected namespaces and loopback-only interfaces."""
    return (
        re.fullmatch(r"net:\[\d+\]", outer) is not None
        and re.fullmatch(r"net:\[\d+\]", current) is not None
        and outer != current
        and interfaces == ["lo"]
    )


def assess_scenario(refreshes, unexpected, persisted, requests, completed):
    """corroborate approved synthetic rotation without claiming command isolation."""
    status = "incomplete"
    # an independently observed unexpected request fails this closed fixture contract
    if unexpected > 0:
        status = "failed"
    # expiry then rejection must rotate twice and preserve both native turns
    elif refreshes >= 2 and persisted and requests >= 2 and completed == 2:
        status = "passed"
    return {
        "profile": "private-file-auth-candidate",
        "approvedRefreshes": refreshes,
        "unexpectedRequests": unexpected,
        "persistedRotation": persisted,
        "postRefreshRequests": requests,
        "completedTurns": completed,
        "status": status
    }


def rotated_auth(generation):
    """create a future-dated synthetic grant for the same fixture account."""
    auth = synthetic_auth()
    claims = {"exp": int(time.time()) + 86400, "sub": "rac-fixture-user",
              "https://api.openai.com/auth": {
                  "chatgpt_account_id": FIXTURE_ACCOUNT, "chatgpt_user_id": "rac-fixture-user",
                  "chatgpt_plan_type": "plus"
              }}
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    auth["tokens"]["access_token"] = "eyJhbGciOiJub25lIn0." + payload + f".fixture{generation}"
    auth["tokens"]["refresh_token"] = FIXTURE_REFRESH_TOKEN + f"-rotated-{generation}"
    return auth


def healthy_shared_auth():
    """allow both managers to initialize before the controlled expiry."""
    auth = rotated_auth(0)
    auth["tokens"]["refresh_token"] = FIXTURE_REFRESH_TOKEN
    auth["last_refresh"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return auth


class SharedRefreshTrace:
    """track contention at one fake single-use issuer without retaining request bodies."""

    def __init__(self):
        """keep only the synthetic grants and bounded phase evidence."""
        self.admitted = threading.Event()
        self.first_exchange_started = threading.Event()
        self.competing_refresh = threading.Event()
        self.first_turn_writes = set()
        self.first_turn_acks = set()
        self.provider_turns = {}
        self.spent = set()
        self.access = set()
        self.stale_refreshes = 0
        self.stale_bearers = 0
        self.unauthenticated = 0
        self.overlap = False
        self.rejection_precedes_grant_reply = False

    def await_first_exchange(self):
        """withhold the winner's reply until both exact first-turn requests hit stdio."""
        self.overlap = self.admitted.wait(3)
        # a serialized implementation need not send a competing issuer request
        if self.overlap:
            self.rejection_precedes_grant_reply = self.competing_refresh.wait(0.75)
            # allow the rejected caller to observe its response while the winner is not yet persisted
            if self.rejection_precedes_grant_reply:
                time.sleep(0.15)


def model_turn_marker(value):
    """identify the latest exact synthetic user prompt without returning foreign text."""
    items = value.get("input")
    # only responses wire input can establish a model sample for either manager
    if not isinstance(items, list):
        return None
    for item in reversed(items):
        # do not let retained earlier prompts masquerade as the current turn
        if not isinstance(item, dict) or item.get("role") != "user":
            continue
        content = item.get("content")
        if (isinstance(content, list) and len(content) == 1 and isinstance(content[0], dict)
                and content[0].get("type") == "input_text" and content[0].get("text") in TURN_MARKERS):
            return content[0]["text"]
        return None
    return None


def response_events(sequence):
    """provide deterministic responses events without contacting an inference service."""
    item = {
        "id": f"fixture-message-{sequence}", "type": "message", "status": "completed", "role": "assistant",
        "content": [{"type": "output_text", "text": "fixture-ok", "annotations": []}]
    }
    response = {
        "id": f"fixture-response-{sequence}", "object": "response", "created_at": int(time.time()),
        "status": "completed", "model": "gpt-5.1-codex-mini", "output": [item],
        "usage": {"input_tokens": 10, "output_tokens": 3, "total_tokens": 13,
                  "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}
    }
    events = [
        {"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
        {"type": "response.output_item.added", "output_index": 0, "item": {**item, "status": "in_progress", "content": []}},
        {"type": "response.content_part.added", "item_id": item["id"], "output_index": 0, "content_index": 0,
         "part": {"type": "output_text", "text": "", "annotations": []}},
        {"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0, "content_index": 0, "delta": "fixture-ok"},
        {"type": "response.output_text.done", "item_id": item["id"], "output_index": 0, "content_index": 0, "text": "fixture-ok"},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": response}
    ]
    # frame every event as a separate complete responses stream item
    return "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode()


def verify_loopback():
    """require bubblewrap's active loopback without acquiring network privileges."""
    # the namespace owns this socket and interface configuration
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as control:
        value = fcntl.ioctl(control.fileno(), 0x8913, struct.pack("16sh", b"lo", 0))
        # an inactive fixture interface cannot demonstrate absence of network effects
        if not struct.unpack("16sh", value)[1] & 1:
            raise ValueError("fixture_loopback_unavailable")


def fixture_tls(root):
    """generate private synthetic loopback tls material with no ambient trust changes."""
    ca = root / "fixture-ca.pem"
    ca_key = root / "fixture-ca-key.pem"
    leaf = root / "fixture-server.pem"
    leaf_key = root / "fixture-server-key.pem"
    csr = root / "fixture-server.csr"

    def openssl(*args):
        """invoke only fixed certificate-generation operations without ambient config."""
        subprocess.run(["/usr/bin/openssl", *args], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, env={**HOST_ENV, "OPENSSL_CONF": "/dev/null"},
                       timeout=5, check=True, umask=0o077)

    openssl("req", "-x509", "-noenc", "-newkey", "rsa:2048", "-days", "1", "-subj", "/CN=RAC fixture CA",
            "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign",
            "-keyout", str(ca_key), "-out", str(ca))
    openssl("req", "-new", "-noenc", "-newkey", "rsa:2048", "-subj", "/CN=127.0.0.1",
            "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:FALSE",
            "-addext", "extendedKeyUsage=serverAuth", "-keyout", str(leaf_key), "-out", str(csr))
    openssl("x509", "-req", "-in", str(csr), "-CA", str(ca), "-CAkey", str(ca_key), "-set_serial", "1",
            "-copy_extensions", "copy", "-days", "1", "-out", str(leaf))
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(leaf, leaf_key)
    return server, ssl.create_default_context(cafile=str(ca)), ca


def https_client(context):
    """make fixture requests without ambient proxies and with normal tls verification."""
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))


def finish_fixture(fixture):
    """stop accepting requests and drain bounded handlers before freezing the trace."""
    fixture.shutdown()
    fixture.server_close()
    # all accepted requests must settle before counters can prove an absent dispatch
    with fixture.lock:
        return (fixture.refreshes, fixture.unexpected, fixture.post_refreshes,
                dict(fixture.current_auth["tokens"]))


def synthetic_store(path):
    """read only one bounded regular synthetic credential record without aliases."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        metadata = os.fstat(fd)
        # a malformed native store must not become positive continuity evidence
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > MAX_REQUEST_BYTES:
            raise ValueError("fixture_auth_store_unavailable")
        raw = os.read(fd, MAX_REQUEST_BYTES + 1)
        # a growing record cannot bypass the same fixed parser bound
        if len(raw) > MAX_REQUEST_BYTES:
            raise ValueError("fixture_auth_store_unavailable")
        return json.loads(raw).get("tokens", {})
    finally:
        os.close(fd)


def pid_birth(proc):
    """read only the exact process's boot-relative start time."""
    raw = (proc / "stat").read_text()
    # process names can contain spaces and parentheses
    fields = raw.rsplit(")", 1)[-1].split()
    if len(fields) < 20 or not fields[19].isdigit():
        raise ValueError("fixture_credential_birth_unavailable")
    return fields[19]


def child_process_receipt(status_fd):
    """consume one exact bubblewrap child receipt before process inspection."""
    with selectors.DefaultSelector() as selector:
        selector.register(status_fd, selectors.EVENT_READ)
        # synthetic qualification has a bounded runtime, not an operator answer
        if not selector.select(2):
            raise ValueError("fixture_credential_child_unavailable")
        receipt = json.loads(os.read(status_fd, 4096).split(b"\n", 1)[0])
    pid = receipt.get("child-pid")
    namespace = receipt.get("pid-namespace")
    # no proc selector can come from a native app-server payload
    if type(pid) is not int or pid <= 1 or type(namespace) is not int or namespace <= 0:
        raise ValueError("fixture_credential_child_unavailable")
    return pid, namespace


def directory_projection(receipt, binary, inherited, store, home, proc_root=Path("/proc")):
    """prove the exact executable retained only a close-on-exec directory capability."""
    pid, namespace = receipt
    proc = proc_root / str(pid)
    birth = pid_birth(proc)
    status = (proc / "status").read_text()
    # keep the selected directory and auth document out of the child's mount view
    if (not os.path.samestat((proc / "exe").stat(), binary.stat())
            or not re.search(r"(?m)^NSpid:\s+[\d\t ]+\s+1$", status)
            or os.readlink(proc / "ns/pid") != f"pid:[{namespace}]"
            or os.path.lexists(proc / "root" / store.relative_to("/"))
            or os.path.lexists(proc / "root" / home.relative_to("/") / "auth.json")):
        raise ValueError("fixture_credential_child_mismatch")
    expected = os.fstat(inherited)
    matches = []
    # bound enumeration to the proved native process only
    for index, entry in enumerate((proc / "fd").iterdir()):
        # an unexpectedly large or unfamiliar descriptor view cannot be qualified
        if index >= 512 or not entry.name.isdecimal():
            raise ValueError("fixture_credential_descriptor_unavailable")
        try:
            current = entry.stat()
        except FileNotFoundError:
            continue
        # compare kernel identities, not the descriptor symlink text or basename
        if os.path.samestat(expected, current):
            matches.append(entry)
    # the inheritable bootstrap descriptor has been retired, not retained
    if len(matches) != 1 or int(matches[0].name) == inherited:
        raise ValueError("fixture_credential_descriptor_unadopted")
    active = matches[0]
    flags = re.search(r"(?m)^flags:\s*([0-7]+)$", (proc / "fdinfo" / active.name).read_text())
    # recheck process and inode identity before trusting the observed descriptor
    if (flags is None or int(flags[1], 8) & os.O_CLOEXEC == 0 or pid_birth(proc) != birth
            or not os.path.samestat(active.stat(), expected)
            or not os.path.samestat((active / "auth.json").stat(), (store / "auth.json").stat())):
        raise ValueError("fixture_credential_descriptor_mismatch")
    return birth, int(active.name)


def application_egress_descriptor(root, port):
    """select only synthetic https and wss on the same exact loopback port."""
    writer, temporary = tempfile.mkstemp(prefix="auth-egress-", dir=root)
    try:
        with os.fdopen(writer, "w") as stream:
            json.dump({"schema": "codex-application-egress/v1",
                       "origins": [f"https://127.0.0.1:{port}", f"wss://127.0.0.1:{port}"]}, stream)
        return os.open(temporary, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    finally:
        os.unlink(temporary)


def egress_descriptor_consumed(receipt, birth, egress, proc_root=Path("/proc")):
    """observe closure of the borrowed policy inode, not merely a reused fd number."""
    proc = proc_root / str(receipt[0])
    policy = os.fstat(egress)
    # consumption is a distinct lifecycle observation, not an enforcement canary
    if pid_birth(proc) != birth or not stat.S_ISREG(policy.st_mode) or policy.st_nlink != 0:
        return False
    for index, entry in enumerate((proc / "fd").iterdir()):
        # traverse only the held app-server's finite descriptor set
        if index >= 512 or not entry.name.isdecimal():
            return False
        try:
            if os.path.samestat(entry.stat(), policy):
                return False
        except FileNotFoundError:
            continue
    return pid_birth(proc) == birth


def selected_account(rpc):
    """verify only synthetic account metadata, never credentials."""
    value = rpc.request("account/read", {"refreshToken": False})
    account = value.get("account") if isinstance(value, dict) else None
    routing = value.get("workspaceRouting") if isinstance(value, dict) else None
    return (isinstance(account, dict) and account.get("type") == "chatgpt"
            and account.get("email") == "conductor-fixture@example.invalid"
            and value.get("userId") == "rac-fixture-user"
            and isinstance(routing, dict) and routing.get("chatgptAccountId") == FIXTURE_ACCOUNT)


def assess_projection(scenario, adopted, same_account, replaced, egress=False):
    """require sound account, file rotation, and proc evidence for the optional fd route."""
    status = scenario["status"]
    # a production boundary cannot be inferred even from a passing positive control
    if status == "passed" and not all((adopted, same_account, replaced, egress)):
        status = "incomplete"
    return {
        **scenario, "profile": "inherited-file-auth-candidate", "status": status,
        "directoryProjection": adopted, "sameAccountReadback": same_account,
        "atomicFileReplacement": replaced, "applicationEgressDescriptorConsumed": egress
    }


class Fixture(http.server.ThreadingHTTPServer):
    """observe approved refresh and rotated bearer usage at independent endpoints."""

    daemon_threads = False
    block_on_close = True

    def __init__(self, tls, shared=None):
        """allocate only private-loopback fixture state."""
        self.refreshes = 0
        self.controls = 0
        self.post_refreshes = 0
        self.unexpected = 0
        self.rejected_generation = None
        self.shared = shared
        self.current_auth = synthetic_auth() if shared is None else healthy_shared_auth()
        # only fixture-generated bearers can be recognized as already issued
        if shared is not None:
            shared.access.add(self.current_auth["tokens"]["access_token"])
        self.lock = threading.Lock()
        self.tls = tls
        super().__init__(("127.0.0.1", 0), Handler)

    def get_request(self):
        """use a bounded tls handshake on the exact local listener."""
        request, peer = super().get_request()
        request.settimeout(4)
        try:
            return self.tls.wrap_socket(request, server_side=True), peer
        except OSError:
            # a failed handshake may not leak the accepted socket
            request.close()
            raise


class Handler(http.server.BaseHTTPRequestHandler):
    """serve only explicitly approved synthetic authentication and model endpoints."""

    protocol_version = "HTTP/1.1"

    def log_message(self, _format, *_args):
        """suppress request paths and authentication payloads."""

    def send_error(self, code, message=None, explain=None):
        """account for unsupported methods and malformed requests rejected by the base handler."""
        with self.server.lock:
            self.server.unexpected += 1
        super().send_error(code, message, explain)

    def reply(self, status, payload, content_type="application/json"):
        """write one bounded fixture response."""
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def current_bearer(self):
        """accept only the currently selected synthetic access token under the fixture lock."""
        return self.headers.get("Authorization") == "Bearer " + self.server.current_auth["tokens"]["access_token"]

    def approved_shared_host(self):
        """validate the exact fixture authority before reading any shared-mode payload."""
        # keep the original sequential fixture unchanged
        if self.server.shared is None:
            return True
        if self.headers.get_all("Host") == [f"127.0.0.1:{self.server.server_address[1]}"] and self.path.startswith("/"):
            return True
        with self.server.lock:
            self.server.unexpected += 1
        self.reply(421, b"{}")
        return False

    def count_rejected_bearer(self):
        """separate known stale or missing auth from unknown or unapproved input."""
        shared = self.server.shared
        value = self.headers.get("Authorization")
        # call while holding the fixture lock and only on an approved route
        if shared is not None and value is None:
            shared.unauthenticated += 1
        elif shared is not None and value.startswith("Bearer ") and value[7:] in shared.access:
            shared.stale_bearers += 1
        else:
            self.server.unexpected += 1

    def websocket_upgrade(self):
        """recognize only well-formed native websocket negotiation headers."""
        try:
            key_length = len(base64.b64decode(self.headers.get("Sec-WebSocket-Key", ""), validate=True))
        except ValueError:
            return False
        connection = {part.strip().lower() for part in self.headers.get("Connection", "").split(",")}
        return (self.headers.get("Upgrade", "").lower() == "websocket" and "upgrade" in connection
                and self.headers.get("Sec-WebSocket-Version") == "13" and key_length == 16)

    def do_GET(self):
        """serve detector control and the known native model metadata route."""
        if not self.approved_shared_host():
            return
        path = self.path.split("?", 1)[0]
        # the independent control cannot be confused with a refresh
        if path == "/probe/control":
            with self.server.lock:
                first = self.server.controls == 0
                # only the independently selected initial control is permitted
                if first:
                    self.server.controls += 1
                else:
                    self.server.unexpected += 1
            self.reply(204 if first else 409, b"")
            return
        # allow only an authenticated native websocket negotiation on the exact model endpoint
        if path == "/backend-api/codex/responses" and self.websocket_upgrade():
            with self.server.lock:
                authorized = self.current_bearer()
                # malformed or unauthorized negotiations cannot hide unexpected egress
                if not authorized:
                    self.count_rejected_bearer()
            # decline the candidate transport explicitly so native may use responses sse
            self.reply(426 if authorized else 401, b"{}")
            return
        metadata = {
            "/api/codex/accounts/check": {"accounts": [{"id": FIXTURE_ACCOUNT, "can_access_with_session": True,
                                                       "structure": "personal", "plan_type": "plus",
                                                       "workspace_backend_origin": "NO_CONSTRAINT",
                                                       "account_routing_override": "NO_CONSTRAINT"}],
                                         "account_ordering": [FIXTURE_ACCOUNT], "default_account_id": FIXTURE_ACCOUNT},
            "/api/codex/settings/user": {"commit_attribution_enabled": False},
            "/models": {"models": []}, "/codex/models": {"models": []}, "/backend-api/codex/models": {"models": []}
        }
        # authorize only the exact current bearer and explicit endpoint set
        with self.server.lock:
            authorized = path in metadata and self.current_bearer()
            # unexpected metadata requests invalidate the closed fixture contract
            if not authorized:
                if path in metadata:
                    self.count_rejected_bearer()
                else:
                    self.server.unexpected += 1
        # only the synthetic account and model metadata can leave the fixture
        if authorized:
            self.reply(200, json.dumps(metadata[path]).encode())
            return
        self.reply(401 if path in metadata else 404, b"{}")

    def do_POST(self):
        """rotate approved fake grants and verify their use after provider rejection."""
        if not self.approved_shared_host():
            return
        raw_length = self.headers.get("Content-Length", "")
        # never read an unbounded payload from the native process
        if not re.fullmatch(r"[0-9]{1,8}", raw_length) or int(raw_length) > MAX_REQUEST_BYTES:
            with self.server.lock:
                self.server.unexpected += 1
            self.reply(413, b"{}")
            return
        try:
            value = json.loads(self.rfile.read(int(raw_length)))
        except (ValueError, UnicodeDecodeError, OSError):
            value = None
        path = self.path.split("?", 1)[0]
        # the optional contention fixture has independent single-use accounting
        if self.server.shared is not None:
            self.shared_request(path, value)
            return
        # only the exact current synthetic refresh token can rotate this account
        if path == "/oauth/token" and isinstance(value, dict):
            with self.server.lock:
                valid = value.get("grant_type") == "refresh_token" and value.get("refresh_token") == self.server.current_auth["tokens"]["refresh_token"]
                # stale or substituted grant tokens cannot create a successor
                if valid:
                    self.server.refreshes += 1
                    self.server.current_auth = rotated_auth(self.server.refreshes)
                    tokens = self.server.current_auth["tokens"]
                    grant = {key: tokens[key] for key in ("access_token", "refresh_token", "id_token")}
                else:
                    self.server.unexpected += 1
            if valid:
                self.reply(200, json.dumps(grant).encode())
                return
        # normal backend rejection must cause authorized rotation without losing the native turn
        elif path in ("/responses", "/codex/responses", "/backend-api/codex/responses") and isinstance(value, dict):
            with self.server.lock:
                valid = self.current_bearer() and self.server.refreshes > 0
                # continue rejecting the first generation through native reload/retry until rotation succeeds
                if valid and self.server.rejected_generation is None:
                    self.server.rejected_generation = self.server.refreshes
                reject = valid and self.server.refreshes == self.server.rejected_generation
                # only requests using a successor generation may receive an answer
                if valid and not reject:
                    self.server.post_refreshes += 1
                    sequence = self.server.post_refreshes
                elif not valid:
                    self.server.unexpected += 1
            # send fixed nonempty responses only for the correct rotated bearer
            if valid and not reject:
                self.reply(200, response_events(sequence), "text/event-stream")
                return
            # rejection is fixture-induced rather than an unexpected credential dispatch
            if reject:
                self.reply(401, b'{"error":{"code":"token_expired"}}')
                return
        else:
            with self.server.lock:
                self.server.unexpected += 1
        self.reply(401, b'{"error":"invalid_grant"}')

    def shared_request(self, path, value):
        """record approved issuer contention separately from unknown requests."""
        shared = self.server.shared
        if (self.path == "/oauth/token" and isinstance(value, dict) and type(value.get("refresh_token")) is str
                and value.get("grant_type") == "refresh_token" and self.headers.get("Authorization") is None):
            token = value["refresh_token"]
            with self.server.lock:
                # consume a valid current grant once, before delaying its response
                if token == self.server.current_auth["tokens"]["refresh_token"] and self.server.refreshes < 16:
                    shared.spent.add(token)
                    self.server.refreshes += 1
                    first = self.server.refreshes == 1
                    self.server.current_auth = rotated_auth(self.server.refreshes)
                    tokens = self.server.current_auth["tokens"]
                    shared.access.add(tokens["access_token"])
                    grant = {key: tokens[key] for key in ("access_token", "refresh_token", "id_token")}
                    stale = False
                else:
                    grant = None
                    stale = token in shared.spent
                    # a known spent grant reaches the approved authority but cannot rotate
                    if stale:
                        shared.stale_refreshes += 1
                    else:
                        self.server.unexpected += 1
            if grant is not None:
                # wait outside the lock so a genuine overlapping attempt can reach the issuer
                if first:
                    shared.first_exchange_started.set()
                    shared.await_first_exchange()
                self.reply(200, json.dumps(grant).encode())
            else:
                self.reply(401, b'{"error":{"code":"refresh_token_reused"}}' if stale else b'{"error":"invalid_grant"}')
                # observe the response write before allowing the first grant to reach the winner
                if stale:
                    shared.competing_refresh.set()
            return
        if path in ("/responses", "/codex/responses", "/backend-api/codex/responses") and isinstance(value, dict):
            marker = model_turn_marker(value)
            with self.server.lock:
                # neither a missing marker nor a stale grant counts as admitted provider work
                valid = marker is not None and self.current_bearer() and self.server.refreshes > 0
                if valid:
                    shared.provider_turns[marker] = self.server.refreshes
                    self.server.post_refreshes += 1
                    sequence = self.server.post_refreshes
                elif marker is None:
                    self.server.unexpected += 1
                else:
                    self.count_rejected_bearer()
            if valid:
                self.reply(200, response_events(sequence), "text/event-stream")
                return
            self.reply(401, b'{"error":{"code":"token_expired"}}')
            return
        with self.server.lock:
            self.server.unexpected += 1
        self.reply(404, b"{}")


class Rpc:
    """exchange bounded metadata with one disposable native process."""

    def __init__(self, child):
        """retain only the owned process pipes and bounded receive buffer."""
        self.child = child
        self.sequence = 0
        self.buffer = b""
        self.total = 0
        self.notices = []
        self.selector = selectors.DefaultSelector()
        self.selector.register(child.stdout, selectors.EVENT_READ)

    def close(self):
        """release only this fixture's selector resources."""
        self.selector.close()

    def send(self, value):
        """write one bounded nonsecret fixture frame over the exact child pipe."""
        data = json.dumps(value, separators=(",", ":")).encode() + b"\n"
        # only small fixed metadata requests are supported by this probe
        if len(data) > MAX_REQUEST_BYTES:
            raise ValueError("fixture_request_limit")
        self.child.stdin.write(data)
        self.child.stdin.flush()

    def read(self, deadline):
        """read one native frame without leaking raw errors into the report."""
        # poll only this exact process until the finite fixture deadline
        while b"\n" not in self.buffer:
            remaining = deadline - time.monotonic()
            # missing evidence remains incomplete rather than passing silently
            if remaining <= 0 or not self.selector.select(remaining):
                raise TimeoutError("fixture_rpc_timeout")
            chunk = os.read(self.child.stdout.fileno(), 65536)
            self.total += len(chunk)
            # closed pipes and unbounded native output cannot qualify anything
            if not chunk or self.total > MAX_FRAME_BYTES:
                raise ValueError("fixture_rpc_unavailable")
            self.buffer += chunk
        line, self.buffer = self.buffer.split(b"\n", 1)
        return json.loads(line)

    def request(self, method, params, dispatched=None):
        """wait for the matching response without answering any server callback."""
        self.sequence += 1
        request_id = self.sequence
        self.send({"id": request_id, "method": method, "params": params})
        # this records a flushed write, not permission, acknowledgement or completion
        if dispatched is not None:
            dispatched()
        deadline = time.monotonic() + 12
        # unrelated observations never grant authority to a fixture callback
        while True:
            value = self.read(deadline)
            # match the exact request without exposing native error content
            if value.get("id") == request_id and value.get("method") is None:
                return value.get("result")
            self.observe(value)

    def observe(self, value):
        """retain bounded lifecycle evidence without answering any callbacks."""
        # question, tool, auth and permission callbacks are deliberately unsupported
        if value.get("method") is None or value.get("id") is not None or len(self.notices) >= 250:
            raise ValueError("unexpected_fixture_callback")
        self.notices.append(value)

    def wait_turn(self, thread_id, turn_id, start):
        """return only exact successful native completion after the turn request."""
        return self.turn_terminal(thread_id, turn_id, start) == "completed"

    def turn_terminal(self, thread_id, turn_id, start):
        """observe the exact terminal result without returning raw error text."""
        deadline = time.monotonic() + 12
        # include interleaved notifications already observed before the exact request response
        while True:
            # each observation is considered at most once for this fixture turn
            for value in self.notices[start:]:
                params = value.get("params", {})
                turn = params.get("turn", {})
                # a same-thread terminal for another turn is not the selected completion
                if value.get("method") == "turn/completed" and params.get("threadId") == thread_id and turn.get("id") == turn_id:
                    state = turn.get("status")
                    return state if state in ("completed", "failed", "interrupted") else "unproved"
            start = len(self.notices)
            self.observe(self.read(deadline))


def sandbox_view(binary, cert, work, port):
    """build an isolated native child view with only explicit fixture inputs."""
    home = work / "home"
    cwd = work / "cwd"
    return [
        "/usr/bin/bwrap", "--die-with-parent", "--new-session", "--unshare-pid",
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
        "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--ro-bind", str(binary), "/runtime/codex", "--proc", "/proc",
        "--dev", "/dev", "--size", str(8 * 1024 * 1024), "--tmpfs", "/tmp",
        "--ro-bind", str(cert), "/fixture/trust.pem",
        "--bind", str(work), str(work), "--clearenv",
        "--setenv", "HOME", str(home), "--setenv", "CODEX_HOME", str(home),
        "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
        "--setenv", "CODEX_CA_CERTIFICATE", "/fixture/trust.pem", "--setenv", "SSL_CERT_FILE", "/fixture/trust.pem",
        "--setenv", "CODEX_REFRESH_TOKEN_URL_OVERRIDE", f"https://127.0.0.1:{port}/oauth/token",
        "--chdir", str(cwd)
    ]


def closed_config(binary, view, config, work):
    """disable every locally discovered optional capability before app-server starts."""
    # retain feature discovery only in the bounded fixture tmpfs rather than an unbounded pipe
    with tempfile.TemporaryFile(dir=work) as output:
        subprocess.run(view + [str(binary), "features", "list"], stdin=subprocess.DEVNULL,
                       stdout=output, stderr=subprocess.DEVNULL, env=HOST_ENV, timeout=10, check=True)
        output.seek(0)
        features = output.read(MAX_REQUEST_BYTES + 1)
    # discover and disable every exposed optional capability before the auth consumer starts
    if len(features) > MAX_REQUEST_BYTES:
        raise ValueError("fixture_feature_limit")
    flags = []
    # an unknown feature table row cannot leave an optional capability implicitly enabled
    for line in features.decode().strip().splitlines():
        match = re.fullmatch(r"([a-z][a-z0-9_.-]+)\s+.+\s+(?:true|false)", line.strip())
        # leave no unrecognized feature row implicitly enabled
        if match is None:
            raise ValueError("fixture_feature_table_invalid")
        flags.append(json.dumps(match[1]) + " = false\n")
    # absence of capability discovery cannot establish a controlled launch
    if not flags:
        raise ValueError("fixture_feature_table_unavailable")
    return config + "[cloud.skills]\nenabled = false\n[features]\n" + "".join(flags)


def private_work(binary, root, fixture, cert, name):
    """stage one separate private config and worktree with no credential copies."""
    work = root / name
    work.mkdir(mode=0o700)
    home = work / "home"
    home.mkdir(mode=0o700)
    cwd = work / "cwd"
    cwd.mkdir(mode=0o700)
    port = fixture.server_address[1]
    config = (
        'cli_auth_credentials_store = "file"\n'
        'model = "gpt-5.1-codex-mini"\n'
        'model_provider = "openai"\n'
        'approval_policy = "never"\n'
        'sandbox_mode = "read-only"\n'
        'check_for_update_on_startup = false\n'
        'web_search = "disabled"\n'
        f'chatgpt_base_url = "https://127.0.0.1:{port}"\n'
        '[analytics]\nenabled = false\n'
        '[feedback]\nenabled = false\n'
        '[agents]\nenabled = false\n'
    )
    config_path = home / "config.toml"
    config_path.write_text(config)
    view = sandbox_view(binary, cert, work, port)
    config_path.write_text(closed_config(binary, view, config, work))
    return home, cwd, view


def project_descriptors(view, inherited, status, egress):
    """pass only numeric selectors for the pinned synthetic role inputs."""
    return view + ["--as-pid-1", "--json-status-fd", str(status),
                   "--setenv", "CODEX_CREDENTIALS_DIRECTORY_FD", str(inherited),
                   "--setenv", "CODEX_APPLICATION_EGRESS_FD", str(egress)]


def run_scenario(binary, root, fixture, cert, credential_fd=False):
    """exercise expiry and rejection with private writable synthetic credentials."""
    home, cwd, view = private_work(binary, root, fixture, cert, "private-file-auth-candidate")
    store = root / "inherited-auth-store" if credential_fd else home
    # the descriptor-only store deliberately stays outside the child's binds
    if credential_fd:
        store.mkdir(mode=0o700)
    auth = store / "auth.json"
    # create expired synthetic credentials only after capability discovery
    with os.fdopen(os.open(auth, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "w") as stream:
        json.dump(synthetic_auth(), stream)
    child = None
    rpc = None
    inherited = egress = None
    read_status = write_status = None
    adopted = same_account = egress_consumed = False
    previous_inode = auth.stat()
    completed = set()
    # keep the exact private auth root until the native process has retired
    try:
        options = {}
        original = None
        # the fixture descriptor is passed only to the exact native child, never discovery
        if credential_fd:
            inherited = os.open(store, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            egress = application_egress_descriptor(root, fixture.server_address[1])
            # pin the original inode so a later allocation cannot reuse its identity
            original = os.open(auth, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            previous_inode = os.fstat(original)
            read_status, write_status = os.pipe2(os.O_CLOEXEC)
            view = project_descriptors(view, inherited, write_status, egress)
            options["pass_fds"] = (inherited, write_status, egress)
        child = subprocess.Popen(
            view + [str(binary), "app-server", "--strict-config", "--listen", "stdio://"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=HOST_ENV, **options
        )
        rpc = Rpc(child)
        rpc.request("initialize", {
            "clientInfo": {"name": "rac-conductor-fixture", "version": "1"},
            "capabilities": {"experimentalApi": True}
        })
        rpc.send({"method": "initialized"})
        # require actual independently observed directory adoption before model input
        if credential_fd:
            receipt = child_process_receipt(read_status)
            initial_projection = directory_projection(receipt, binary, inherited, store, home)
            egress_consumed = egress_descriptor_consumed(receipt, initial_projection[0], egress)
            if not egress_consumed:
                raise ValueError("fixture_application_egress_unconsumed")
            account_before = selected_account(rpc)
            # a mode or identity mismatch is not an eligible auth probe
            if not account_before:
                raise ValueError("fixture_credential_account_unavailable")
        started = rpc.request("thread/start", {
            "model": "gpt-5.1-codex-mini", "modelProvider": "openai",
            "cwd": str(cwd), "sandbox": "read-only", "approvalPolicy": "never",
            "ephemeral": True, "dynamicTools": [], "environments": []
        })
        # only a native-created thread can demonstrate continuing authenticated work
        if not isinstance(started, dict) or not isinstance(started.get("thread"), dict):
            raise ValueError("fixture_thread_unavailable")
        thread_id = started["thread"]["id"]
        # the same native holder and thread must handle rejection and a subsequent turn
        for _ in range(2):
            start = len(rpc.notices)
            requested = rpc.request("turn/start", {
                "threadId": thread_id,
                "input": [{"type": "text", "text": "synthetic fixture; no tools", "text_elements": []}]
            }) or {}
            turn = requested.get("turn", {}).get("id")
            # only exact distinct native terminal results advance the counter
            if not isinstance(turn, str) or not turn or turn in completed or not rpc.wait_turn(thread_id, turn, start):
                raise ValueError("fixture_turn_failed")
            completed.add(turn)
        # keep the same process, fd and account through both normal exchanges
        if credential_fd:
            adopted = directory_projection(receipt, binary, inherited, store, home) == initial_projection
            same_account = account_before and selected_account(rpc)
    except (OSError, ValueError, TimeoutError, KeyError, AttributeError, TypeError):
        # incomplete lifecycle evidence cannot qualify a credential strategy
        pass
    finally:
        # keep the private view alive until the exact native child retires
        if child is not None:
            # stop only this fixture child when it still owns its process
            if child.poll() is None:
                child.kill()
            child.wait(timeout=5)
            # close only this child's exact private protocol pipes
            for pipe in [child.stdin, child.stdout]:
                pipe.close()
        # a failed spawn has no selector to retire
        if rpc is not None:
            rpc.close()
        # retire only this fixture's original descriptors after the native child
        for owned in (inherited, read_status, write_status, original, egress):
            # default auth does not allocate descriptor-projection inputs
            if owned is not None:
                os.close(owned)
    refreshes, unexpected, requests, expected = finish_fixture(fixture)
    stored = synthetic_store(auth)
    persisted = stored.get("access_token") == expected["access_token"] and stored.get("refresh_token") == expected["refresh_token"] and refreshes > 0
    scenario = assess_scenario(refreshes, unexpected, persisted, requests, len(completed))
    # keep stock/default reports identical
    if credential_fd:
        current_inode = auth.lstat()
        return assess_projection(scenario, adopted, same_account,
                                 not os.path.samestat(previous_inode, current_inode)
                                 and stat.S_IMODE(current_inode.st_mode) == 0o600 and current_inode.st_nlink == 1, egress_consumed)
    return scenario


def write_synthetic_auth(path, auth):
    """create only one owned synthetic auth file at the supplied fixture coordinate."""
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "w") as stream:
        json.dump(auth, stream)


def close_fixture_child(child):
    """retire the exact disposable child before closing its protocol pipes."""
    if child.poll() is None:
        child.kill()
    try:
        child.wait(timeout=5)
    finally:
        child.stdin.close()
        child.stdout.close()


class SharedManager:
    """retain two separate native app-server lifetimes against one directory fd source."""

    def __init__(self, label):
        """keep only redacted results and exact private process observations."""
        self.name = label
        self.result = {
            "manager": label, "directoryProjection": False, "initialAccount": False,
            "sameAccountReadback": False, "applicationEgressDescriptorConsumed": False,
            "firstTurn": "not-run", "continuingTurn": "not-run"
        }
        self.rpc = None
        self.receipt = None
        self.projection = None
        self.thread_id = None
        self.turns = set()

    def start(self, owned, binary, root, store, fixture, cert):
        """start only the fixed app-server and prove access before opening the thread."""
        home, cwd, view = private_work(binary, root, fixture, cert, self.name)
        inherited = os.open(store, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        owned.callback(os.close, inherited)
        egress = application_egress_descriptor(root, fixture.server_address[1])
        owned.callback(os.close, egress)
        read_status, write_status = os.pipe2(os.O_CLOEXEC)
        owned.callback(os.close, read_status)
        try:
            child = subprocess.Popen(
                project_descriptors(view, inherited, write_status, egress)
                + [str(binary), "app-server", "--strict-config", "--listen", "stdio://"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                env=HOST_ENV, pass_fds=(inherited, write_status, egress)
            )
        finally:
            os.close(write_status)
        owned.callback(close_fixture_child, child)
        self.rpc = Rpc(child)
        owned.callback(self.rpc.close)
        self.rpc.request("initialize", {
            "clientInfo": {"name": "rac-conductor-shared-fixture", "version": "1"},
            "capabilities": {"experimentalApi": True}
        })
        self.rpc.send({"method": "initialized"})
        self.receipt = child_process_receipt(read_status)
        self.proof_args = (self.receipt, binary, inherited, store, home)
        self.projection = directory_projection(*self.proof_args)
        self.result["directoryProjection"] = True
        self.result["applicationEgressDescriptorConsumed"] = egress_descriptor_consumed(self.receipt, self.projection[0], egress)
        # a retained policy fd or missing account is not eligible for model input
        if not self.result["applicationEgressDescriptorConsumed"]:
            raise ValueError("fixture_application_egress_unconsumed")
        self.result["initialAccount"] = selected_account(self.rpc)
        if not self.result["initialAccount"]:
            raise ValueError("fixture_credential_account_unavailable")
        started = self.rpc.request("thread/start", {
            "model": "gpt-5.1-codex-mini", "modelProvider": "openai",
            "cwd": str(cwd), "sandbox": "read-only", "approvalPolicy": "never",
            "ephemeral": True, "dynamicTools": [], "environments": []
        })
        thread_id = (started or {}).get("thread", {}).get("id")
        # only a real selected conversation can qualify continuity
        if not isinstance(thread_id, str) or not thread_id:
            raise ValueError("fixture_thread_unavailable")
        self.thread_id = thread_id

    def sample(self, fixture, phase, start_line):
        """issue each original turn once and keep its exact independent result."""
        field = "firstTurn" if phase == "first" else "continuingTurn"

        def dispatched():
            """record exact first request flush independently of its native response."""
            with fixture.lock:
                fixture.shared.first_turn_writes.add(self.name)
                # one manager may not acknowledge the turn until auth resolves
                if len(fixture.shared.first_turn_writes) == 2:
                    fixture.shared.admitted.set()

        try:
            # both controllers begin the first call concurrently on separate pipes
            if start_line is not None:
                start_line.wait(timeout=3)
            before = len(self.rpc.notices)
            requested = self.rpc.request("turn/start", {
                "threadId": self.thread_id,
                "input": [{"type": "text", "text": f"{self.name}:{phase}", "text_elements": []}]
            }, dispatched=dispatched if phase == "first" else None) or {}
            turn = requested.get("turn", {}).get("id")
            # an unacknowledged or recycled turn cannot advance shared-store proof
            if not isinstance(turn, str) or not turn or turn in self.turns:
                self.result[field] = "not-admitted"
                return
            self.turns.add(turn)
            if phase == "first":
                with fixture.lock:
                    fixture.shared.first_turn_acks.add(self.name)
            self.result[field] = self.rpc.turn_terminal(self.thread_id, turn, before)
        except (OSError, ValueError, TimeoutError, KeyError, AttributeError, TypeError, threading.BrokenBarrierError):
            # neither a later success nor a lost timeout can clear a missing first result
            self.result[field] = "unproved"

    def verify_retained(self):
        """verify the same live credential fd and account after the sampled turns."""
        self.result["directoryProjection"] = directory_projection(*self.proof_args) == self.projection
        self.result["sameAccountReadback"] = selected_account(self.rpc)


def assess_shared_store(fixture, managers, replaced, persisted, distinct):
    """return bounded shared-store evidence and require success of every original turn."""
    shared = fixture.shared
    first = sum(value["firstTurn"] == "completed" for value in managers)
    continuing = sum(value["continuingTurn"] == "completed" for value in managers)
    both_accounts = all(value["initialAccount"] and value["sameAccountReadback"] for value in managers)
    projected = all(value["directoryProjection"] and value["applicationEgressDescriptorConsumed"] for value in managers)
    provider_first = all(marker in shared.provider_turns for marker in FIRST_TURNS)
    # a subsequent generation must actually reach each manager's continuation
    provider_continuing = all(shared.provider_turns.get(marker) == fixture.refreshes for marker in CONTINUING_TURNS)
    # any unapproved request or observed original native failure is a failed qualification
    if fixture.unexpected or any(value["firstTurn"] in ("failed", "interrupted") for value in managers):
        status = "failed"
    elif (first == 2 and continuing == 2 and both_accounts and projected and persisted and replaced and distinct
          and fixture.refreshes >= 1 and shared.overlap and len(shared.first_turn_acks) == 2
          and provider_first and provider_continuing and not shared.unauthenticated):
        status = "passed"
    else:
        status = "incomplete"
    return {
        "profile": "shared-inherited-file-auth-candidate", "status": status, "distinctManagers": distinct,
        "firstExchangeOverlapObserved": shared.overlap, "firstTurnsCompleted": first,
        "spentGrantRejectionPrecededFirstGrantReply": shared.rejection_precedes_grant_reply,
        "firstTurnRequestsDispatched": len(shared.first_turn_writes), "firstTurnAcks": len(shared.first_turn_acks),
        "continuingTurnsCompleted": continuing, "bothManagersSampledFirstTurn": provider_first,
        "bothManagersSampledContinuingTurn": provider_continuing, "sameAccountReadback": both_accounts,
        "approvedRefreshes": fixture.refreshes, "approvedRefreshAttempts": fixture.refreshes + shared.stale_refreshes,
        "rejectedSingleUseAttempts": shared.stale_refreshes, "staleBearerRequests": shared.stale_bearers,
        "unauthenticatedApprovedRouteRequests": shared.unauthenticated, "unexpectedRequests": fixture.unexpected,
        "postRefreshRequests": fixture.post_refreshes, "persistedRotation": persisted,
        "atomicFileReplacement": replaced, "managers": managers
    }


def run_shared_scenario(binary, root, fixture, cert):
    """exercise concurrent native managers against one initially healthy synthetic store."""
    store = root / "shared-inherited-auth"
    store.mkdir(mode=0o700)
    auth = store / "auth.json"
    write_synthetic_auth(auth, fixture.current_auth)
    managers = [SharedManager("manager-a"), SharedManager("manager-b")]
    distinct = False
    expired_inode = None
    expired_fd = None
    # retire both exact independent process namespaces before draining the issuer
    try:
        with ExitStack() as owned:
            try:
                # initialize both from one still-healthy account before forcing expiry
                for manager in managers:
                    manager.start(owned, binary, root, store, fixture, cert)
                distinct = (managers[0].receipt[0] != managers[1].receipt[0]
                            and managers[0].receipt[1] != managers[1].receipt[1]
                            and managers[0].thread_id != managers[1].thread_id)
                # do not overwrite a grant unexpectedly rotated before the intended race
                if not distinct or fixture.refreshes:
                    raise ValueError("fixture_manager_identity_unavailable")
                expired = synthetic_auth()
                pending = store / "fixture-expired.json"
                write_synthetic_auth(pending, expired)
                with fixture.lock:
                    fixture.current_auth = expired
                    fixture.shared.access.add(expired["tokens"]["access_token"])
                    os.replace(pending, auth)
                expired_fd = os.open(auth, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
                expired_inode = os.fstat(expired_fd)
                # each fixture keeps its first native attempt even if a later turn succeeds
                with ThreadPoolExecutor(max_workers=2) as pool:
                    start_line = threading.Barrier(2)
                    first = [pool.submit(manager.sample, fixture, "first", start_line) for manager in managers]
                    # do not start follow-ups until both original results are known or held
                    for observed in first:
                        observed.result()
                    subsequent = [pool.submit(manager.sample, fixture, "continued", None) for manager in managers
                                  if manager.result["firstTurn"] in ("completed", "failed", "interrupted")]
                    # only the new distinct continuation turns may advance this counter
                    for observed in subsequent:
                        observed.result()
                for manager in managers:
                    # a failed proof of either final owner remains incomplete
                    try:
                        manager.verify_retained()
                    except (OSError, ValueError, TimeoutError, KeyError, AttributeError, TypeError):
                        manager.result["directoryProjection"] = False
            except (OSError, ValueError, TimeoutError, KeyError, AttributeError, TypeError, subprocess.SubprocessError):
                # never run the shared fixture against an unproved selected descriptor
                pass
        refreshes, _, _, expected = finish_fixture(fixture)
        stored = synthetic_store(auth)
        current_inode = auth.lstat()
        # require an inode replacement beyond the fixture's own controlled expiration
        replaced = (expired_inode is not None and not os.path.samestat(expired_inode, current_inode)
                    and stat.S_IMODE(current_inode.st_mode) == 0o600 and current_inode.st_nlink == 1)
        persisted = refreshes > 0 and all(stored.get(key) == expected.get(key)
                                          for key in ("account_id", "id_token", "access_token", "refresh_token"))
    finally:
        # keep the expired inode pinned until after the final rotation observation
        if expired_fd is not None:
            os.close(expired_fd)
    return assess_shared_store(fixture, [manager.result for manager in managers], replaced, persisted, distinct)


def observed_fixture(server_tls, client_tls, run, shared=None):
    """run one fixture with its independent detector and bounded server lifetime."""
    fixture = Fixture(server_tls, shared=shared)
    thread = threading.Thread(target=fixture.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        # prove the exact tls listener independently before starting any native child
        with https_client(client_tls).open(f"https://127.0.0.1:{fixture.server_address[1]}/probe/control", timeout=2) as response:
            detector = response.status == 204 and fixture.controls == 1
        if not detector:
            raise ValueError("fixture_detector_unavailable")
        return run(fixture)
    finally:
        fixture.shutdown()
        fixture.server_close()
        thread.join(timeout=2)


def run_probe(binary, root, outer_namespace, credential_fd=False, concurrent_managers=False):
    """run only synthetic evidence collection inside the fixed private view."""
    current = os.readlink("/proc/self/ns/net")
    # enumerate only interfaces visible inside the disposable network namespace
    interfaces = sorted(name for _, name in socket.if_nameindex())
    # an accidentally uncontained invocation must never start the native process
    if (binary != Path("/runtime/codex") or root != Path("/fixture") or not private_network(outer_namespace, current, interfaces)
            or concurrent_managers and not credential_fd):
        raise ValueError("fixture_namespace_unavailable")
    verify_loopback()
    server_tls, client_tls, cert = fixture_tls(root)
    scenarios = [observed_fixture(server_tls, client_tls,
                                  lambda fixture: run_scenario(binary, root, fixture, cert, credential_fd=credential_fd))]
    # use an independent issuer phase and credential store for the optional concurrency gate
    if concurrent_managers:
        scenarios.append(observed_fixture(server_tls, client_tls, lambda fixture: run_shared_scenario(binary, root, fixture, cert),
                                          shared=SharedRefreshTrace()))
    outcomes = {scenario["status"] for scenario in scenarios}
    status = "failed" if "failed" in outcomes else ("passed" if outcomes == {"passed"} else "incomplete")
    return {"probe": "private-chatgpt-refresh", "status": status, "detectorControl": True, "scenarios": scenarios}


def main():
    """emit bounded content-free evidence without ever granting runtime authority."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--outer-net-namespace", required=True)
    parser.add_argument("--credential-fd", action="store_true")
    parser.add_argument("--concurrent-managers", action="store_true", help="also qualify two native managers sharing the synthetic fd store")
    args = parser.parse_args()
    # all environmental or protocol failures remain redacted incomplete evidence
    try:
        result = run_probe(args.codex, args.root, args.outer_net_namespace,
                           credential_fd=args.credential_fd, concurrent_managers=args.concurrent_managers)
    except (OSError, ValueError, TimeoutError, subprocess.SubprocessError):
        result = {
            "probe": "private-chatgpt-refresh", "status": "incomplete",
            "reason": "fixture_probe_unavailable", "detectorControl": False, "scenarios": []
        }
    print(json.dumps(result, separators=(",", ":")))
    return 0


# only the outer qualification command should invoke the contained worker
if __name__ == "__main__":
    raise SystemExit(main())
