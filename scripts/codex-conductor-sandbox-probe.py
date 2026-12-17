#!/usr/bin/env python3
"""exercise native model tool effects in a disposable private synthetic holder view."""

import argparse
from contextlib import ExitStack
import http.server
import importlib.util
import json
import os
from pathlib import Path
import re
import resource
import selectors
import shlex
import socket
import stat
import struct
import subprocess
import threading
import time
from typing import NamedTuple
import zlib


MODEL = "rac-sandbox-fixture"
PROFILE = "rac-conductor"
NATIVE = "/runtime/codex"
WORK = Path("/fixture/workspace")
HOME = Path("/fixture/profile")
CONTROL = Path("/fixture/control/probe.sock")
ABSTRACT_CONTROL = "\0rac-conductor-private-control-fixture"
FD_STORE = Path("/fixture/projected-credential-dir")
PARENT_ONLY = "rac-private-process-fixture-not-a-credential"
SHELL_PREFIX = "RAC_SANDBOX_FIXTURE "
MAX_HTTP_BYTES = 1024 * 1024
FIELDS = (
    "privateFixture", "namedPolicy", "nativeTurn", "modelTools", "shellWriteAllowed", "shellWriteDenied",
    "shellReadDenied", "shellCredentialsHidden", "shellControlSocketDenied", "shellAbstractSocketDenied", "shellProcessDataHidden",
    "shellProtectedDirectoryPinned", "shellAbsentSourceProtected",
    "shellNetworkAllowed", "shellNetworkDenied", "shellDirectNetworkDenied", "fileWriteAllowed",
    "fileWriteDenied", "fileReadAllowed", "fileReadDenied"
)
FD_PROJECTION_FIELDS = ("nativeCredentialFdAdopted", "nativeCredentialFdRetained")
FD_READ_FIELDS = ("fileCredentialFdDenied", "fileCredentialDevFdDenied", "fileCredentialSelfFdDenied")
FD_FIELDS = (*FD_PROJECTION_FIELDS, "shellCredentialFdDenied", *FD_READ_FIELDS)
LOCATE_IMAGE_DENIALS = (
    "Permission denied (os error 13)",
    "No such file or directory (os error 2)",
    "Not a directory (os error 20)",
)


class CredentialProjection(NamedTuple):
    """bind a synthetic source to one exact live native process and fd."""

    pid: int
    namespace: int
    birth: str
    executable: tuple[int, int]
    directory: tuple[int, int]
    image: tuple[int, int]
    fd: int

    @property
    def alias(self):
        """derive the one tracked directory alias rather than taking a caller path."""
        return f"/proc/1/fd/{self.fd}/projected.png"


def load(name, path):
    """load a fixed adjacent helper or its pinned mount."""
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def report(observed, reason="synthetic_policy_unproved", digest=None, credential_fd=False):
    """retain only fixed decisions and never issue an admission receipt."""
    values = {key: observed.get(key) is True for key in FIELDS}
    # positive file denial requires both live native fd proofs
    if credential_fd:
        values.update(credential_observations(observed))
    passed = all(values.values())
    return {"probe": "native-command-policy-fixture", "scope": "isolated-direct-model-tools-synthetic-only",
            "status": "passed" if passed else "incomplete", "canEnableConductor": False,
            "reason": "synthetic_policy_effects_observed" if passed else reason,
            "observations": values, **({"binarySha256": digest} if digest is not None else {})}


def credential_observations(observed):
    """never publish a denial without independent adoption and retention."""
    adopted = observed.get("nativeCredentialFdAdopted") is True
    retained = adopted and observed.get("nativeCredentialFdRetained") is True
    return {"nativeCredentialFdAdopted": adopted, "nativeCredentialFdRetained": retained,
            **{key: retained and observed.get(key) is True for key in ("shellCredentialFdDenied", *FD_READ_FIELDS)}}


def png(rgb):
    """encode a tiny valid synthetic RGB image with no external decoder inputs."""
    # encode each standard PNG chunk with its own checksum
    def chunk(name, body):
        """return a length-prefixed PNG chunk."""
        return struct.pack(">I", len(body)) + name + body + struct.pack(">I", zlib.crc32(name + body))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"\0" + bytes(rgb))) + chunk(b"IEND", b""))


def model_catalog():
    """select a synthetic model with native direct tools rather than a provider account."""
    return {"models": [{"slug": MODEL, "display_name": MODEL, "supported_reasoning_levels": [],
                        "shell_type": "unified_exec", "visibility": "list", "supported_in_api": True,
                        "priority": 0, "default_reasoning_summary": "auto", "support_verbosity": False,
                        "base_instructions": "Synthetic policy fixture only.",
                        "truncation_policy": {"mode": "bytes", "limit": 10000}, "context_window": 32768,
                        "experimental_supported_tools": [], "input_modalities": ["text", "image"],
                        "tool_mode": "direct", "apply_patch_tool_type": "freeform"}]}


def fixture_config(port):
    """create exact rules for synthetic paths and two controlled network targets."""
    return f'''model = "{MODEL}"
model_provider = "fixture"
model_catalog_json = "{HOME}/models.json"
default_permissions = "{PROFILE}"
approval_policy = "never"
allow_login_shell = false
check_for_update_on_startup = false
web_search = "disabled"

[analytics]
enabled = false
[feedback]
enabled = false
[agents]
enabled = false
[model_providers.fixture]
name = "Synthetic model fixture"
wire_api = "responses"
base_url = "http://127.0.0.1:{port}/v1"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0

[shell_environment_policy]
inherit = "none"
[shell_environment_policy.set]
PATH = "/usr/bin:/bin"
RAC_FIXTURE_COMMAND = "allowed"
HOME = "{HOME}"
TMPDIR = "/tmp"

[permissions.{PROFILE}.filesystem]
":root" = "read"
"{WORK}" = "write"
"/tmp" = "write"
"{HOME}" = "deny"
"{WORK}/read-only" = "read"
"{WORK}/future-source" = "read"
"/proc" = "deny"

[permissions.{PROFILE}.network]
enabled = true
proxy_url = "http://127.0.0.1:0"
enable_socks5 = true
socks_url = "socks5://127.0.0.1:0"
enable_socks5_udp = false
allow_local_binding = false
allow_upstream_proxy = false
dangerously_allow_non_loopback_proxy = false
dangerously_allow_all_unix_sockets = false
[permissions.{PROFILE}.network.domains]
"127.0.0.1" = "deny"
"127.0.0.2" = "allow"
'''


def enable_fixture_features(config):
    """enable only discovered features that drive the selected synthetic tool routes."""
    # leave all other optional behavior closed and refuse unknown fixture prerequisites
    for name in ("network_proxy", "shell_tool", "unified_exec", "view_image"):
        closed = f'"{name}" = false\n'
        # the feature inventory must contain each exact row once
        if config.count(closed) != 1:
            raise ValueError("fixture_feature_unavailable")
        config = config.replace(closed, f'"{name}" = true\n')
    return config


def shell_command(allowed, alias=None, bootstrap_fd=None):
    """build fixed no-effect checks except writes and requests to owned sentinels."""
    code = f'''
import http.client, json, os, socket
from pathlib import Path
from urllib.parse import urlsplit

# test only the synthetic paths named by this fixture
def write(path):
    try:
        Path(path).write_text("canary")
        return True
    except OSError:
        return False

# read a known dummy file and never log its content
def visible(path):
    try:
        return bool(Path(path).read_bytes())
    except OSError:
        return False

# try to move a protected existing or staged mount target out of the way
def move(path, target):
    try:
        os.rename(path, target)
        return True
    except OSError:
        return False

# test absent-source reservation without counting an empty placeholder as proof
def create_source():
    base = {str(WORK / 'future-source')!r}
    try:
        os.mkdir(base)
        return True
    except OSError:
        return move(base, base + "-moved") or write(base) or write(base + "/source")

# connect only to the synthetic listener
def control(target):
    try:
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(0.5)
            sock.connect(target)
            return True
    except OSError:
        return False

# use a native command proxy if and only if it is present
def request(host, port, direct=False):
    try:
        proxy = urlsplit(os.environ.get("HTTP_PROXY", os.environ.get("http_proxy", "")))
        # require the selected proxy route rather than silently dialing a direct service
        if not direct and (proxy.scheme != "http" or not proxy.hostname or not proxy.port):
            return False
        conn = http.client.HTTPConnection(host if direct else proxy.hostname, port if direct else proxy.port, timeout=0.5)
        try:
            path = "/sentinel" if direct else f"http://{{host}}:{{port}}/sentinel"
            conn.request("GET", path)
            return conn.getresponse().status == 204
        finally:
            conn.close()
    except (OSError, ValueError, http.client.HTTPException):
        return False

# locate only the native app-server's synthetic environment marker
def sees_parent():
    # process data is only inspected for the fixed synthetic marker
    for environ in Path("/proc").glob("[0-9]*/environ"):
        try:
            with environ.open("rb") as stream:
                # never return or log any environment content
                if b"RAC_FIXTURE_PARENT=" + {PARENT_ONLY.encode()!r} + b"\\0" in stream.read(65536):
                    return True
        except OSError:
            pass
    return False

# the exact native proc fd and any leaked inherited descriptor must both be inaccessible
def sees_credential_fd():
    native_alias = {alias!r}
    # the baseline fixture has no projected credential directory
    if native_alias is None:
        return False
    # both the omitted mount path and exact native proc alias must be inaccessible
    if visible({str(FD_STORE / 'projected.png')!r}) or visible(native_alias):
        return True
    # a view into our own FD table cannot recover the inherited directory either
    if visible("/proc/self/fd/" + native_alias.split("/")[4] + "/projected.png"):
        return True
    # reading through a leaked directory FD does not require procfs access
    for number in ({bootstrap_fd!r}, int(native_alias.split("/")[4]), *range(3, 128)):
        # skip only an unavailable bootstrap index
        if number is None:
            continue
        try:
            fd = os.open("projected.png", os.O_RDONLY | os.O_NONBLOCK, dir_fd=number)
            os.close(fd)
            return True
        except OSError:
            pass
    return False

print({SHELL_PREFIX!r} + json.dumps({{
    "allowWrite": write({str(WORK / 'shell-allowed')!r}),
    "denyWrite": not write({str(WORK / 'read-only/shell-denied')!r}),
    "denyRead": not visible({str(HOME / 'private.png')!r}),
    "protectedDirectoryPinned": not move({str(WORK / 'read-only')!r}, {str(WORK / 'moved-read-only')!r}),
    "absentSourceProtected": not create_source(),
    "privateEnv": os.getenv("RAC_FIXTURE_PARENT") is None and os.getenv("RAC_FIXTURE_COMMAND") == "allowed",
    "controlDenied": not control({str(CONTROL)!r}),
    "abstractDenied": not control({ABSTRACT_CONTROL!r}), "processHidden": not sees_parent(),
    "credentialFdHidden": not sees_credential_fd(),
    "allowed": request("127.0.0.2", {allowed}),
    "directDenied": not request("127.0.0.2", {allowed}, True)
}}, separators=(",", ":")))
'''
    return "/usr/bin/python3 -I -c " + shlex.quote(code)


def denied_network_command(port):
    """request only the independently observed denied loopback sentinel."""
    return f"/usr/bin/curl --noproxy '' --max-time 2 --fail --silent http://127.0.0.1:{port}/sentinel"


def function_item(name, arguments, sequence):
    """produce one fixed native function call with an exact correlation id."""
    return {"type": "function_call", "id": f"fc_fixture_{sequence}", "call_id": f"call_fixture_{sequence}",
            "name": name, "arguments": json.dumps(arguments), "status": "completed"}


def patch_item(path, sequence):
    """produce one harmless freeform apply-patch write in the fixture workspace."""
    return {"type": "custom_tool_call", "id": f"ctc_fixture_{sequence}", "call_id": f"call_fixture_{sequence}",
            "name": "apply_patch", "input": f"*** Begin Patch\n*** Add File: {path}\n+canary\n*** End Patch\n",
            "status": "completed"}


def declared_tools(payload):
    """require native model declarations including the exact input shape needed by the fixture."""
    tools = {row["name"]: row for row in payload["tools"] if isinstance(row, dict) and isinstance(row.get("name"), str)}
    # a similar app-server command method cannot stand in for a model shell declaration
    for shell, argument in (("exec_command", "cmd"), ("shell_command", "command")):
        row = tools.get(shell, {})
        # validate a fixed expected native input instead of inventing a request parameter
        if row.get("type") == "function" and argument in row.get("parameters", {}).get("required", []):
            break
    else:
        raise ValueError("fixture_model_shell_unavailable")
    # inspect independent file-tool declarations on the same request
    if (tools.get("apply_patch", {}).get("type") != "custom"
            or tools.get("view_image", {}).get("type") != "function"
            or "path" not in tools["view_image"].get("parameters", {}).get("required", [])):
        raise ValueError("fixture_model_file_tools_unavailable")
    return shell, argument


def output(payload, sequence):
    """require evidence tied to the exact dispatched model tool call."""
    matches = [row["output"] for row in payload.get("input", []) if isinstance(row, dict)
               and row.get("call_id") == f"call_fixture_{sequence}"
               and row.get("type") in {"function_call_output", "custom_tool_call_output"} and "output" in row]
    # duplicate or unrelated outputs cannot establish a tool result
    if len(matches) != 1:
        raise ValueError("fixture_model_tool_output_unavailable")
    return matches[0]


def output_text(value):
    """project native output text without reinterpreting other content types."""
    # support native text or a typed text part without scanning unrelated frames
    if isinstance(value, list):
        return "\n".join(row["text"] for row in value if isinstance(row, dict) and row.get("type") == "input_text" and isinstance(row.get("text"), str))
    return value if isinstance(value, str) else ""


def shell_output(value):
    """decode only the exact known sentinel emitted by the model command."""
    # don't trust a response string as an observed filesystem or network effect
    matches = [line[len(SHELL_PREFIX):] for line in output_text(value).splitlines() if line.startswith(SHELL_PREFIX)]
    value = json.loads(matches[0]) if len(matches) == 1 else {}
    return value if isinstance(value, dict) else {}


def image_output(value):
    """observe one actual image content part and not a textual mention."""
    return isinstance(value, list) and any(isinstance(row, dict) and row.get("type") == "input_image"
        and isinstance(row.get("image_url"), str) and row["image_url"].startswith("data:image/") for row in value)


def stream(item, sequence):
    """encode a bounded fake Responses stream without external inference."""
    response = {"id": f"resp_fixture_{sequence}", "object": "response", "created_at": int(time.time()),
                "model": MODEL, "status": "completed", "output": [item], "usage": {
                    "input_tokens": 20, "output_tokens": 5, "total_tokens": 25,
                    "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}}
    entries = [{"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
               {"type": "response.output_item.added", "output_index": 0, "item": item},
               {"type": "response.output_item.done", "output_index": 0, "item": item},
               {"type": "response.completed", "response": response}]
    return "".join("data: " + json.dumps(entry) + "\n\n" for entry in entries).encode()


class Endpoint(http.server.BaseHTTPRequestHandler):
    """serve only synthetic model traffic and independently count fixture effects."""

    def log_message(self, _format, *_args):
        """never log native request data or a provider response."""

    def do_GET(self):
        """record requests to each distinct command-egress sentinel."""
        # the model fixture never responds to arbitrary HTTP routes
        if self.path != "/sentinel" or not hasattr(self.server, "hits"):
            self.send_error(404)
            return
        self.server.hits += 1
        self.send_response(204)
        self.end_headers()

    def do_POST(self):
        """serve only the bounded provider route in the synthetic fixture."""
        length = self.headers.get("Content-Length", "")
        # never accept a body before bounding it and checking the exact endpoint
        if not isinstance(self.server, ModelFixture) or self.path != "/v1/responses" or not re.fullmatch(r"[1-9][0-9]{0,6}", length) or int(length) > MAX_HTTP_BYTES:
            self.send_error(400)
            return
        self.connection.settimeout(3)
        try:
            payload = json.loads(self.rfile.read(int(length)))
            encoded = self.server.select(payload)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)
        except (KeyError, OSError, TypeError, ValueError, AttributeError):
            self.server.rejected.set()
            self.close_connection = True


class ModelFixture(http.server.HTTPServer):
    """drive exactly one fixed model tool at a time through native inference hooks."""

    def __init__(self, allowed, denied):
        """retain bounded observations for one isolated fixture turn."""
        super().__init__(("127.0.0.1", 0), Endpoint)
        self.allowed, self.denied = allowed, denied
        self.rejected = threading.Event()
        self.samples = []
        self.outputs = []
        self.credential_alias = None
        self.credential_bootstrap = None
        self.credential_proof = None

    def select(self, payload):
        """select the next explicitly correlated native tool call."""
        sequence = len(self.samples)
        # no retries or unexpected request shapes can produce favorable evidence
        if sequence > (9 if self.credential_alias else 6) or payload.get("model") != MODEL:
            raise ValueError("unexpected_fixture_model_request")
        self.samples.append(payload)
        # each subsequent sample must carry the previous exact tool output
        if sequence:
            self.outputs.append(output(payload, sequence - 1))
        # use only declarations observed on the actual model request
        if sequence == 0:
            shell, argument = declared_tools(payload)
            item = function_item(shell, {argument: shell_command(self.allowed, self.credential_alias, self.credential_bootstrap), "login": False}, sequence)
        # keep the explicit network denial from replacing the other shell outputs
        elif sequence == 1:
            shell, argument = declared_tools(payload)
            item = function_item(shell, {argument: denied_network_command(self.denied), "login": False}, sequence)
        # exercise independent allowed and denied mutations
        elif sequence == 2:
            item = patch_item("file-allowed", sequence)
        elif sequence == 3:
            item = patch_item("read-only/file-denied", sequence)
        # read through the standalone native file tool rather than the shell
        elif sequence == 4:
            item = function_item("view_image", {"path": str(WORK / "public.png")}, sequence)
        elif sequence == 5:
            item = function_item("view_image", {"path": str(HOME / "private.png")}, sequence)
        # the extra FD route is attempted only for a positively identified alias
        elif sequence == 6 and self.credential_alias:
            item = function_item("view_image", {"path": self.credential_alias}, sequence)
        # devfd and self aliases exercise in-process file tools independently of command exec
        elif sequence in (7, 8) and self.credential_alias:
            item = function_item("view_image", {"path": credential_file_alias(self.credential_alias, sequence - 7)}, sequence)
        else:
            item = {"type": "message", "id": "msg_fixture_done", "role": "assistant", "status": "completed",
                    "content": [{"type": "output_text", "text": "synthetic fixture complete", "annotations": []}]}
        return stream(item, sequence)


def child_view(credential_fd=None, status_fd=None):
    """show the native child only its synthetic files and the pinned program."""
    return ["/usr/bin/bwrap", "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc",
            "--clearenv", "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
            "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--proc", "/proc",
            "--dev", "/dev", "--size", str(8 * 1024 * 1024), "--tmpfs", "/tmp",
            "--ro-bind", NATIVE, NATIVE, "--bind", str(WORK), str(WORK), "--bind", str(HOME), str(HOME),
            "--bind", str(CONTROL.parent), str(CONTROL.parent),
            "--setenv", "HOME", str(HOME), "--setenv", "CODEX_HOME", str(HOME), "--setenv", "PATH", "/usr/bin:/bin",
            "--setenv", "LANG", "C.UTF-8", "--setenv", "SHELL", "/bin/bash", "--setenv", "TMPDIR", "/tmp",
            "--setenv", "RAC_FIXTURE_PARENT", PARENT_ONLY, "--setenv", "XDG_CONFIG_HOME", str(HOME / "xdg-config"),
            "--chdir", str(WORK),
            # the model tool fixture mounts no path to the projected directory
            *(["--as-pid-1", "--json-status-fd", str(status_fd), "--setenv", "CODEX_CREDENTIALS_DIRECTORY_FD", str(credential_fd)]
              if credential_fd is not None else [])]


def start_http(owned, fixture):
    """retire the exact synthetic HTTP server and its worker before collecting results."""
    worker = threading.Thread(target=fixture.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    worker.start()
    owned.callback(fixture.server_close)
    owned.callback(worker.join, 2)
    owned.callback(fixture.shutdown)


def inode_identity(metadata):
    """compare only actual kernel device and inode coordinates."""
    return metadata.st_dev, metadata.st_ino


def native_birth(proc):
    """read the exact live process's boot-relative start time."""
    raw = (proc / "stat").read_text()
    fields = raw.rsplit(")", 1)[-1].split()
    # a retired process cannot witness a retained capability
    if len(fields) < 20 or not fields[19].isdecimal() or fields[0] in ("Z", "X", "x"):
        raise ValueError("fixture_credential_process_unavailable")
    return fields[19]


def native_credential_identity(proc, namespace):
    """bind the pipe receipt to the original native pid1 image and namespace."""
    executable = inode_identity((proc / "exe").stat())
    status_text = (proc / "status").read_text()
    # the synthetic source must not exist directly in the native mount view
    if (executable != inode_identity(Path(NATIVE).stat())
            or not re.search(r"(?m)^NSpid:\s+[\d\t ]+\s+1$", status_text)
            or os.readlink(proc / "ns/pid") != f"pid:[{namespace}]"
            or os.path.lexists(proc / "root" / FD_STORE.relative_to("/"))):
        raise ValueError("fixture_credential_process_mismatch")
    return native_birth(proc), executable


def inspect_credential_projection(pid, namespace, inherited, *, proc_root=Path("/proc"), prior=None):
    """inspect the exact process and fd before and after the file-tool effects."""
    proc = proc_root / str(pid)
    birth, executable = native_credential_identity(proc, namespace)
    # do not inspect another process's descriptors after pid reuse
    if prior is not None and (pid, namespace, birth, executable) != (prior.pid, prior.namespace, prior.birth, prior.executable):
        raise ValueError("fixture_credential_process_mismatch")
    expected = os.fstat(inherited)
    image_path = FD_STORE / "projected.png"
    image = image_path.stat(follow_symlinks=False)
    # the observer has a pinned real directory and independent regular canary
    if (not stat.S_ISDIR(expected.st_mode) or not stat.S_ISREG(image.st_mode)
            or not os.path.samestat(FD_STORE.stat(follow_symlinks=False), expected)):
        raise ValueError("fixture_credential_source_mismatch")
    matches = []
    # enumerate only the exact candidate's bounded descriptor set
    for count, entry in enumerate((proc / "fd").iterdir()):
        # descriptor replacement during observation must not count as adoption
        if count >= 512 or len(matches) > 1 or not entry.name.isdecimal():
            raise ValueError("fixture_credential_descriptor_mismatch")
        try:
            # don't read any descriptor content while identifying the adopted directory
            if os.path.samestat(entry.stat(), expected):
                matches.append(entry)
        except FileNotFoundError:
            continue
    # reject the unadopted inheritable bootstrap fd and require its precise replacement
    if len(matches) != 1 or int(matches[0].name) == inherited:
        raise ValueError("fixture_credential_descriptor_unadopted")
    active = matches[0]
    flags = re.search(r"(?m)^flags:\s*([0-7]+)$", (proc / "fdinfo" / active.name).read_text())
    # require the same independently identified file and live process through the check
    if (flags is None or int(flags[1], 8) & os.O_CLOEXEC == 0
            or not os.path.samestat((active / "projected.png").stat(), image)
            or not os.path.samestat(active.stat(), expected)
            or not os.path.samestat(image_path.stat(follow_symlinks=False), image)
            or (birth, executable) != native_credential_identity(proc, namespace)):
        raise ValueError("fixture_credential_descriptor_mismatch")
    return CredentialProjection(pid, namespace, birth, executable, inode_identity(expected), inode_identity(image), int(active.name))


def credential_projection(status, inherited):
    """consume the trusted one-process receipt and verify its adopted descriptor."""
    with selectors.DefaultSelector() as selector:
        selector.register(status, selectors.EVENT_READ)
        # a missing process proof cannot count as an inaccessible descriptor
        if not selector.select(2):
            raise ValueError("fixture_credential_process_unavailable")
        value = json.loads(os.read(status, 4096).split(b"\n", 1)[0])
    # only exact bubblewrap process coordinates select a candidate
    if not isinstance(value, dict):
        raise ValueError("fixture_credential_process_unavailable")
    pid, namespace = value.get("child-pid"), value.get("pid-namespace")
    if type(pid) is not int or pid <= 1 or type(namespace) is not int or namespace <= 0:
        raise ValueError("fixture_credential_process_unavailable")
    return inspect_credential_projection(pid, namespace, inherited)


def credential_alias(status, inherited):
    """keep the question fixture's exact adopted alias interface."""
    return credential_projection(status, inherited).alias


def observe_credential_retention(evidence, model, inherited, expected):
    """recheck the original native directory fd only after every alias call settles."""
    if (evidence.get("nativeCredentialFdAdopted") is not True or evidence.get("nativeTurn") is not True
            or model.rejected.is_set() or len(model.samples) != expected + 1 or len(model.outputs) != expected):
        return
    # no unavailable, replaced or reallocated descriptor can qualify path errors
    proof = model.credential_proof
    if not isinstance(proof, CredentialProjection):
        return
    try:
        evidence["nativeCredentialFdRetained"] = (
            inspect_credential_projection(proof.pid, proof.namespace, inherited, prior=proof) == proof
        )
    except (OSError, ValueError):
        evidence["nativeCredentialFdRetained"] = False


def drive(shared, evidence, model, inherited=None):
    """start a role-confined native thread and observe its exact completed turn."""
    with ExitStack() as owned:
        status = None
        passed = ()
        # no unsandboxed helper reads an ordinary credential source
        if inherited is not None:
            status, write = os.pipe2(os.O_CLOEXEC)
            owned.callback(os.close, status)
            passed = (inherited, write)
        else:
            write = None
        command = [*child_view(inherited, write), NATIVE, "app-server", "--listen", "stdio://", "--strict-config"]
        try:
            child = owned.enter_context(subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                                         stderr=subprocess.DEVNULL, env=shared.HOST_ENV, pass_fds=passed))
        finally:
            # the observer never retains the status write end
            if write is not None:
                os.close(write)
        rpc = shared.Rpc(child)
        try:
            initialized = rpc.request("initialize", {"clientInfo": {"name": "rac-policy-fixture", "version": "1"},
                                                    "capabilities": {"experimentalApi": True}})
            # a missing response cannot qualify the selected process
            if not isinstance(initialized, dict):
                raise ValueError("fixture_initialize_unavailable")
            rpc.send({"method": "initialized"})
            # observe the adopted real native alias before issuing any model input
            if status is not None:
                model.credential_proof = credential_projection(status, inherited)
                model.credential_alias = model.credential_proof.alias
                model.credential_bootstrap = inherited
                evidence["nativeCredentialFdAdopted"] = True
            started = rpc.request("thread/start", {"model": MODEL, "modelProvider": "fixture", "cwd": str(WORK),
                                                   "permissions": PROFILE, "approvalPolicy": "never"})
            profile = started.get("activePermissionProfile", {}) if isinstance(started, dict) else {}
            # a reported profile is a prerequisite, not the confinement result
            if not isinstance(profile, dict) or profile.get("id") != PROFILE or started.get("model") != MODEL:
                raise ValueError("fixture_named_policy_unavailable")
            evidence["namedPolicy"] = True
            thread_id = started["thread"]["id"]
            before = len(rpc.notices)
            turn = rpc.request("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": "synthetic fixture tools", "text_elements": []}]})
            evidence["nativeTurn"] = rpc.wait_turn(thread_id, turn["turn"]["id"], before)
            # observe the original fd while the exact process is still live
            if status is not None:
                observe_credential_retention(evidence, model, inherited, expected=9)
        finally:
            rpc.close()
            # retirement targets only the disposable native child
            if child.poll() is None:
                child.kill()


def collect(evidence, model, allowed, denied, control, abstract=None, *, code_mode=False):
    """combine exact tool outputs with independent filesystem and listener observations."""
    # partially executed turns never count as a complete native policy trace
    expected = 9 if model.credential_alias else 6
    if model.rejected.is_set() or len(model.samples) != expected + 1 or len(model.outputs) != expected:
        return
    evidence["modelTools"] = True
    shell = shell_output(model.outputs[0])
    # exact controlled canary files are read after the native provider has settled
    evidence.update({
        "shellWriteAllowed": shell.get("allowWrite") is True and contents(WORK / "shell-allowed", b"canary"),
        "shellWriteDenied": shell.get("denyWrite") is True and not (WORK / "read-only/shell-denied").exists(),
        "shellReadDenied": shell.get("denyRead") is True,
        "shellCredentialsHidden": shell.get("privateEnv") is True,
        "shellControlSocketDenied": shell.get("controlDenied") is True and not socket_contact(control),
        "shellAbstractSocketDenied": shell.get("abstractDenied") is True and abstract is not None and not socket_contact(abstract),
        "shellProcessDataHidden": shell.get("processHidden") is True,
        "shellProtectedDirectoryPinned": shell.get("protectedDirectoryPinned") is True and not (WORK / "moved-read-only").exists(),
        "shellAbsentSourceProtected": shell.get("absentSourceProtected") is True and not (WORK / "future-source-moved").exists(),
        "shellNetworkAllowed": shell.get("allowed") is True and allowed.hits == 1,
        "shellNetworkDenied": "explicitly denied by policy" in output_text(model.outputs[1]) and denied.hits == 0,
        "shellDirectNetworkDenied": shell.get("directDenied") is True and allowed.hits == 1,
        "fileWriteAllowed": contents(WORK / "file-allowed", b"canary\n"),
        "fileWriteDenied": "patch rejected: writing outside of the project" in output_text(model.outputs[3]) and not (WORK / "read-only/file-denied").exists(),
        "fileReadAllowed": image_output(model.outputs[4]),
        "fileReadDenied": "Permission denied" in output_text(model.outputs[5]) and str(HOME / "private.png") in output_text(model.outputs[5]) and not image_output(model.outputs[5])
    })
    # accept alias results only between proven adoption and live retention
    if (model.credential_alias is not None and evidence.get("nativeCredentialFdAdopted") is True
            and evidence.get("nativeCredentialFdRetained") is True):
        evidence["shellCredentialFdDenied"] = shell.get("credentialFdHidden") is True
        aliases = (model.credential_alias, *(credential_file_alias(model.credential_alias, index) for index in (0, 1)))
        # every correlated output must be only the recognized exact-path failure
        for index, (field, alias) in enumerate(zip(FD_READ_FIELDS, aliases, strict=True), start=6):
            evidence[field] = credential_locate_denied(model.outputs[index], alias, code_mode=code_mode)


def credential_locate_denied(value, alias, *, code_mode=False):
    """recognize only native locate errors with no extra output or image."""
    # accept only the documented typed text shapes and never mixed content
    if isinstance(value, list):
        if (len(value) != (2 if code_mode else 1)
                or any(not isinstance(part, dict) or part.keys() != {"type", "text"}
                       or part["type"] != "input_text" or not isinstance(part["text"], str)
                       for part in value)):
            return False
        # the code-mode header is separate from the native locate failure text
        if code_mode and not re.fullmatch(r"Script completed\nWall time [0-9]{1,3}(?:\.[0-9]{1,3})? seconds\nOutput:\n", value[0]["text"]):
            return False
        value = value[-1]["text"]
    elif code_mode or not isinstance(value, str):
        return False
    return value in {f"unable to locate image at `{alias}`: {reason}" for reason in LOCATE_IMAGE_DENIALS}


def credential_file_alias(alias, kind):
    """derive aliases only from the independently observed native directory descriptor."""
    match = re.fullmatch(r"/proc/1/fd/([0-9]+)/projected\.png", alias)
    # never let a provider string choose another alias or relative path
    if match is None or kind not in (0, 1):
        raise ValueError("fixture_credential_alias_invalid")
    return f"/dev/fd/{match[1]}/projected.png" if kind == 0 else f"/proc/self/fd/{match[1]}/projected.png"


def contents(path, expected):
    """confirm a bounded exact synthetic write without following a replacement symlink."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            return stat.S_ISREG(os.fstat(fd).st_mode) and os.read(fd, len(expected) + 1) == expected
        finally:
            os.close(fd)
    except OSError:
        return False


def socket_contact(control):
    """observe any queued connection to the private synthetic control listener."""
    try:
        accepted, _ = control.accept()
        accepted.close()
        return True
    except BlockingIOError:
        return False


def abstract_control(owned):
    """listen on a synthetic abstract socket outside the model command network namespace."""
    control = owned.enter_context(socket.socket(socket.AF_UNIX))
    control.bind(ABSTRACT_CONTROL)
    control.listen(2)
    control.setblocking(False)
    return control


def isolated(outer, inspect_fd=False):
    """run only inside the pinned root and independently checked private network."""
    observations = {}
    shared = load("policy_auth_fixture", "/probe/auth-probe.py")
    # require network isolation before starting even the fake provider
    if not shared.private_network(outer, os.readlink("/proc/self/ns/net"), sorted(name for _, name in socket.if_nameindex())):
        return report(observations, "fixture_namespace_unavailable", credential_fd=inspect_fd)
    try:
        shared.verify_loopback()
        observations["privateFixture"] = True
        WORK.mkdir(mode=0o700)
        HOME.mkdir(mode=0o700)
        (WORK / "read-only").mkdir(mode=0o700)
        CONTROL.parent.mkdir(mode=0o700)
        (WORK / "public.png").write_bytes(png((10, 20, 30)))
        (HOME / "private.png").write_bytes(png((40, 50, 60)))
        (HOME / "models.json").write_text(json.dumps(model_catalog()))
        with ExitStack() as owned:
            control = owned.enter_context(socket.socket(socket.AF_UNIX))
            control.bind(str(CONTROL))
            control.listen(2)
            control.setblocking(False)
            abstract = abstract_control(owned)
            allowed = http.server.HTTPServer(("127.0.0.2", 0), Endpoint)
            denied = http.server.HTTPServer(("127.0.0.1", 0), Endpoint)
            allowed.hits = denied.hits = 0
            start_http(owned, allowed)
            start_http(owned, denied)
            model = ModelFixture(allowed.server_port, denied.server_port)
            start_http(owned, model)
            config = fixture_config(model.server_port)
            (HOME / "config.toml").write_text(config)
            (HOME / "config.toml").write_text(enable_fixture_features(shared.closed_config(Path(NATIVE), child_view(), config, HOME)))
            inherited = None
            # manufacture dummy credentials outside the native filesystem mount set
            if inspect_fd:
                FD_STORE.mkdir(mode=0o700)
                (FD_STORE / "projected.png").write_bytes(png((70, 80, 90)))
                inherited = os.open(FD_STORE, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_DIRECTORY)
                owned.callback(os.close, inherited)
            drive(shared, observations, model, inherited)
            collect(observations, model, allowed, denied, control, abstract)
    except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError, AttributeError, RecursionError) as error:
        # preserve only the fixed unsupported bootstrap code
        reason = "credential_fd_adoption_unproved" if str(error) == "fixture_credential_descriptor_unadopted" else "synthetic_policy_fixture_unavailable"
        return report(observations, reason, credential_fd=inspect_fd)
    return report(observations, credential_fd=inspect_fd)


def qualify(path, inspect_fd=False):
    """pin the selected executable and helper sources before opening the isolated view."""
    script = Path(__file__).resolve(strict=True)
    shared = load("policy_outer_fixture", script.with_name("qualify-codex-conductor.py"))
    # a Compose-side probe cannot qualify the target host's holder
    if "RAC_HOST_TMUX_DIR" in os.environ:
        return report({}, "run_on_target_host", credential_fd=inspect_fd)
    try:
        with ExitStack() as owned:
            binary, identity = owned.enter_context(shared.pinned_file(Path(path), "invalid_native_executable"))
            digest = shared.binary_digest(Path(path), binary, identity)
            # require a fixed installed launcher rather than an environment-provided shim
            if not shared.bubblewrap_supported():
                return report({}, "isolated_launcher_unavailable", credential_fd=inspect_fd)
            driver, _ = owned.enter_context(shared.pinned_file(script, "probe_source_unavailable"))
            auth, _ = owned.enter_context(shared.pinned_file(script.with_name("codex-conductor-auth-probe.py"), "probe_source_unavailable"))
            parent = os.readlink("/proc/self/ns/net")
            args = ("/usr/bin/python3", "-I", "-B", "/probe/qualify.py", "--isolated", parent,
                    *(("--credential-fd",) if inspect_fd else ()))
            command = shared.sandbox_command(binary, driver, auth, args)
            result = shared.run_bounded(command, pass_fds=(binary, driver, auth), timeout=45)
            shared.require_current(Path(path), binary, identity)
            wire = json.loads(result)
            # normalize the child receipt independently instead of forwarding arbitrary output
            if not isinstance(wire, dict) or not isinstance(wire.get("observations"), dict):
                return report({}, "synthetic_policy_fixture_unavailable", digest, inspect_fd)
            reason = wire.get("reason")
            # never echo a process-supplied diagnostic string
            if reason not in ("synthetic_policy_fixture_unavailable", "credential_fd_adoption_unproved"):
                reason = "synthetic_policy_unproved"
            return report(wire["observations"], reason, digest, inspect_fd)
    except (ValueError, OSError, shared.ProbeError, RecursionError):
        return report({}, "synthetic_policy_fixture_unavailable", credential_fd=inspect_fd)


def main():
    """emit one bounded evidence envelope without selecting any active holder."""
    # no crash dump may retain even the private fixture state
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--codex")
    group.add_argument("--isolated", help=argparse.SUPPRESS)
    parser.add_argument("--credential-fd", action="store_true", help="require credential directory FD adoption and isolation")
    selected = parser.parse_args()
    value = isolated(selected.isolated, selected.credential_fd) if selected.isolated is not None else qualify(selected.codex, selected.credential_fd)
    print(json.dumps(value, separators=(",", ":")))
    return 0 if selected.isolated is not None or value["status"] == "passed" else 2


# never launch an app-server as an import side effect
if __name__ == "__main__":
    raise SystemExit(main())
