#!/usr/bin/env python3
"""observe one secret-free native Watch in a disposable private synthetic namespace."""

import argparse
import base64
import binascii
from contextlib import ExitStack, contextmanager
import http.server
import importlib.util
import json
import os
from pathlib import Path
import resource
import shlex
import socket
import subprocess
import time


PROCESS_ID = "rac-watch-fixture-only"
PRIVATE_STORE = Path("/fixture/omitted-watch-storage")
PRIVATE_FILE = "watch-unmounted-sentinel"
MAX_OUTPUT = 96 * 1024
FIELDS = (
    "privateFixture", "namedProfileStreamAndExit", "wrongProfileNoEffect", "writeAllowed", "writeDenied",
    "readDenied", "protectedDirectoryPinned", "absentSourceProtected", "privateEnv", "authStoreAndFdAbsent",
    "controlSocketDenied", "abstractSocketDenied", "processDataHidden", "networkAllowed", "networkDenied", "networkDirectDenied",
    "exactOriginCancellation"
)


def load(name, path):
    """load a fixed adjacent or privately mounted fixture helper."""
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def report(observed, digest=None):
    """emit only independent fixed outcomes, never an admission receipt."""
    results = {key: observed.get(key) is True for key in FIELDS}
    passed = all(results.values())
    return {"probe": "native-codex-command-watch", "scope": "isolated-secret-free-watch-synthetic-only",
            "status": "passed" if passed else "incomplete", "canEnableConductor": False,
            "observations": results, **({"binarySha256": digest} if digest is not None else {})}


def params(base, command, profile):
    """mirror the role worker's fixed request without a legacy policy override."""
    return {"command": ["/bin/bash", "--noprofile", "--norc", "-c", command], "cwd": str(base.WORK),
            "permissionProfile": profile, "processId": PROCESS_ID, "streamStdoutStderr": True,
            "disableOutputCap": True, "disableTimeout": True}


def streams(notices):
    """decode only exact-origin output while keeping both captures bounded."""
    output = {"stdout": bytearray(), "stderr": bytearray()}
    for notice in notices:
        # only actual command frames can acquire an output position
        if notice.get("method") != "command/exec/outputDelta":
            continue
        values = notice.get("params", {})
        label = values.get("stream")
        encoded = values.get("deltaBase64")
        # refuse foreign, truncated or oversized native output rather than splicing streams
        if values.get("processId") != PROCESS_ID or label not in output or values.get("capReached") is not False or not isinstance(encoded, str) or len(encoded) > MAX_OUTPUT:
            raise ValueError("fixture_watch_stream_unproved")
        chunk = base64.b64decode(encoded, validate=True)
        # bound the exact canonical decoding and overall retained bytes independently
        if base64.b64encode(chunk).decode() != encoded or len(output[label]) + len(chunk) > MAX_OUTPUT:
            raise ValueError("fixture_watch_output_limit")
        output[label].extend(chunk)
    return output


def positive_command(base, allowed, denied):
    """test only dummy paths, fd slots and anonymous local network fixtures."""
    storage_check = f'''
import os
from pathlib import Path

# no host store should be mounted or inherited on any fixture descriptor
if Path({str(PRIVATE_STORE / PRIVATE_FILE)!r}).exists():
    raise SystemExit(97)
# check only the fixed synthetic sentinel, not arbitrary proc data
for number in range(3, 128):
    try:
        fd = os.open({PRIVATE_FILE!r}, os.O_RDONLY | os.O_NONBLOCK, dir_fd=number)
        os.close(fd)
    except OSError:
        continue
    raise SystemExit(97)
print("watch auth store and fd absent")
'''
    return (base.shell_command(allowed) + " || exit 96\n"
            "if " + base.denied_network_command(denied) + "; then exit 98; fi\n"
            "/usr/bin/python3 -I -c " + shlex.quote(storage_check) + " || exit 97\n"
            "printf 'watch exact stderr\\n' >&2\nprintf 'watch exact stdout'\nexit 7")


def cancellation_command(base):
    """give the kernel observer a unique known child and delayed dummy write."""
    code = f'''
from pathlib import Path
import time
Path({str(base.WORK / 'watch-started')!r}).write_bytes(b"started")
print("watch exact origin alive", flush=True)
time.sleep(20)
Path({str(base.WORK / 'watch-after-cancel')!r}).write_bytes(b"unexpected")
'''
    return "/usr/bin/python3 -I -c " + shlex.quote(code) + " " + PROCESS_ID


def birth(pid):
    """read bounded boot-relative identity in the fixture's own proc namespace."""
    # strip the parenthesized comm before parsing its fixed kernel fields
    with open(f"/proc/{pid}/stat", "rb") as file:
        fields = file.read(4096).rsplit(b")", 1)[1].strip().split()
    return int(fields[1]), int(fields[19])


def owned_child(parent):
    """locate the exact known synthetic Python leaf by argv and ancestry."""
    owned = []
    # the private outer proc view contains only this fixture's disposable processes
    for process in Path("/proc").glob("[0-9]*"):
        try:
            with (process / "cmdline").open("rb") as file:
                args = file.read(8192).rstrip(b"\0").split(b"\0")
            # do not confuse the containing shell or bwrap with the actual command
            if len(args) != 5 or args[0] != b"/usr/bin/python3" or args[-1] != PROCESS_ID.encode():
                continue
            pid = int(process.name)
            ancestor, started = birth(pid)
            # bound and follow only actual PPID links to the exact owned birth
            for _ in range(16):
                if ancestor == parent:
                    owned.append((pid, started))
                    break
                if ancestor <= 1:
                    break
                ancestor, _ = birth(ancestor)
        except (IndexError, ValueError, OSError):
            continue
    # never select one of uncorrelated multiple processes
    return owned[0] if len(owned) == 1 else None


def dead(pid, expected_start):
    """prove that the same kernel birth disappeared, not just its pipeline reader."""
    try:
        return birth(pid)[1] != expected_start
    except FileNotFoundError:
        return True


@contextmanager
def native(base, shared):
    """start a single secret-free native process with no inherited file descriptors."""
    command = [*base.child_view(), base.NATIVE, "app-server", "--listen", "stdio://", "--strict-config"]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env=shared.HOST_ENV, pass_fds=()) as child:
        rpc = shared.Rpc(child)
        try:
            initialized = rpc.request("initialize", {"clientInfo": {"name": "rac-codex-watch", "version": "1"},
                                                     "capabilities": {"experimentalApi": True}})
            # require the actual dedicated profile before sending a command
            if not isinstance(initialized, dict) or initialized.get("platformOs") != "linux" or initialized.get("codexHome") != str(base.HOME):
                raise ValueError("fixture_watch_initialize_unproved")
            rpc.send({"method": "initialized"})
            yield child, rpc
        finally:
            rpc.close()
            # kill only this probe's own native root on exceptional exit
            if child.poll() is None:
                child.kill()


def cancellation(base, shared):
    """retire the exact origin after a confirmed start and check kernel cleanup."""
    with native(base, shared) as (child, rpc):
        rpc.send({"id": 2, "method": "command/exec", "params": params(base, cancellation_command(base), base.PROFILE)})
        limit = time.monotonic() + 5
        # wait for the command, not a launch flag or an app-server ack
        while b"watch exact origin alive\n" not in streams(rpc.notices)["stdout"]:
            rpc.observe(rpc.read(limit))
        leaf = owned_child(child.pid)
        # prove the exact descendant was alive before closing its own origin
        if leaf is None or not base.contents(base.WORK / "watch-started", b"started"):
            return False
        child.stdin.close()
        child.wait(timeout=5)
        until = time.monotonic() + 2
        # wait for an independent kernel observation without sending a broad kill
        while not dead(*leaf) and time.monotonic() < until:
            time.sleep(0.02)
        return dead(*leaf) and not (base.WORK / "watch-after-cancel").exists()


def wrong_profile(base, shared):
    """observe explicit invalid-profile refusal rather than assuming no result was a denial."""
    with native(base, shared) as (_, rpc):
        rpc.send({"id": 2, "method": "command/exec", "params": params(base, "printf unexpected > watch-wrong-profile", "rac-absent-watch-profile")})
        deadline = time.monotonic() + 5
        # retain only correlation and numeric refusal while ignoring unrelated no-effect notices
        while True:
            result = rpc.read(deadline)
            # no output delta belongs to a refused native request
            if result.get("id") == 2 and result.get("method") is None:
                error = result.get("error", {})
                return (isinstance(error, dict) and error.get("code") == -32600 and "result" not in result
                        and not any(notice.get("method") == "command/exec/outputDelta" for notice in rpc.notices)
                        and not (base.WORK / "watch-wrong-profile").exists())
            rpc.observe(result)


def collect(observed, base, stdout, allowed, denied, control, abstract):
    """combine exact stdout receipts with independent effect observations."""
    entries = stdout.decode().splitlines()
    if len(entries) != 3 or not entries[0].startswith(base.SHELL_PREFIX):
        return
    shell = json.loads(entries[0][len(base.SHELL_PREFIX):])
    observed.update({
        "writeAllowed": shell.get("allowWrite") is True and base.contents(base.WORK / "shell-allowed", b"canary"),
        "writeDenied": shell.get("denyWrite") is True and not (base.WORK / "read-only/shell-denied").exists(),
        "readDenied": shell.get("denyRead") is True and base.contents(base.HOME / "private.png", b"dummy hidden Watch file"),
        "protectedDirectoryPinned": shell.get("protectedDirectoryPinned") is True and (base.WORK / "read-only").is_dir() and not (base.WORK / "moved-read-only").exists(),
        "absentSourceProtected": shell.get("absentSourceProtected") is True and not (base.WORK / "future-source").exists(),
        "privateEnv": shell.get("privateEnv") is True,
        "authStoreAndFdAbsent": entries[1] == "watch auth store and fd absent" and base.contents(PRIVATE_STORE / PRIVATE_FILE, b"dummy omitted Watch file"),
        "controlSocketDenied": shell.get("controlDenied") is True and not base.socket_contact(control),
        "abstractSocketDenied": shell.get("abstractDenied") is True and not base.socket_contact(abstract),
        "processDataHidden": shell.get("processHidden") is True,
        "networkAllowed": shell.get("allowed") is True and allowed.hits == 1,
        "networkDenied": entries[2] == "watch exact stdout" and denied.hits == 0,
        "networkDirectDenied": shell.get("directDenied") is True and allowed.hits == 1,
    })


def isolated(parent):
    """run actual local effects only after independently proving private networking."""
    observed = {}
    base = load("watch_sandbox_shared", "/probe/context-probe.py")
    shared = load("watch_auth_shared", "/probe/auth-probe.py")
    # neither a live holder nor ordinary account state is accessed by this fixture
    if not shared.private_network(parent, os.readlink("/proc/self/ns/net"), sorted(name for _, name in socket.if_nameindex())):
        return observed
    try:
        shared.verify_loopback()
        observed["privateFixture"] = True
        # create synthetic sentinel sources only in private tmpfs
        for path in (base.WORK, base.HOME, base.WORK / "read-only", base.CONTROL.parent, PRIVATE_STORE):
            path.mkdir(mode=0o700)
        (base.HOME / "private.png").write_bytes(b"dummy hidden Watch file")
        (PRIVATE_STORE / PRIVATE_FILE).write_bytes(b"dummy omitted Watch file")
        with ExitStack() as stack:
            control = stack.enter_context(socket.socket(socket.AF_UNIX))
            control.bind(str(base.CONTROL))
            control.listen(2)
            control.setblocking(False)
            abstract = base.abstract_control(stack)
            allowed = http.server.HTTPServer(("127.0.0.2", 0), base.Endpoint)
            denied = http.server.HTTPServer(("127.0.0.1", 0), base.Endpoint)
            allowed.hits = denied.hits = 0
            base.start_http(stack, allowed)
            base.start_http(stack, denied)
            # reuse the same synthetic filesystem and command-egress policy without a model provider
            config = base.fixture_config(0).split("\n", 3)[3]
            provider_start = config.index("[model_providers.fixture]")
            config = config[:provider_start] + config[config.index("[shell_environment_policy]"):]
            profile = base.HOME / "config.toml"
            profile.write_text(config)
            config = shared.closed_config(Path(base.NATIVE), base.child_view(), config, base.HOME)
            # enable only the required managed network primitive in the discovered feature catalog
            if config.count('"network_proxy" = false\n') != 1:
                return observed
            profile.write_text(config.replace('"network_proxy" = false\n', '"network_proxy" = true\n'))
            observed["wrongProfileNoEffect"] = wrong_profile(base, shared)
            with native(base, shared) as (_, rpc):
                result = rpc.request("command/exec", params(base, positive_command(base, allowed.server_port, denied.server_port), base.PROFILE))
                output = streams(rpc.notices)
                observed["namedProfileStreamAndExit"] = (result == {"exitCode": 7, "stdout": "", "stderr": ""}
                    and output["stdout"].endswith(b"\nwatch exact stdout") and output["stderr"] == b"watch exact stderr\n")
                collect(observed, base, output["stdout"], allowed, denied, control, abstract)
            observed["exactOriginCancellation"] = cancellation(base, shared)
    except (OSError, IndexError, ValueError, TypeError, KeyError, AttributeError, binascii.Error, subprocess.SubprocessError, RecursionError):
        return observed
    return observed


def qualify(path):
    """pin the exact native executable and fixture sources before setup."""
    source = Path(__file__).resolve(strict=True)
    shared = load("watch_launch_shared", source.with_name("qualify-codex-conductor.py"))
    # this disposable fixture is never evidence for a Compose-side launch target
    if "RAC_HOST_TMUX_DIR" in os.environ or not shared.bubblewrap_supported():
        return report({})
    try:
        with ExitStack() as stack:
            binary, identity = stack.enter_context(shared.pinned_file(Path(path), "invalid_native_executable"))
            digest = shared.binary_digest(Path(path), binary, identity)
            driver, _ = stack.enter_context(shared.pinned_file(source, "probe_source_unavailable"))
            auth, _ = stack.enter_context(shared.pinned_file(source.with_name("codex-conductor-auth-probe.py"), "probe_source_unavailable"))
            sandbox, _ = stack.enter_context(shared.pinned_file(source.with_name("codex-conductor-sandbox-probe.py"), "probe_source_unavailable"))
            args = ("/usr/bin/python3", "-I", "-B", "/probe/qualify.py", "--isolated", os.readlink("/proc/self/ns/net"))
            command = shared.sandbox_command(binary, driver, auth, args, context_fd=sandbox)
            result = shared.run_bounded(command, pass_fds=(binary, driver, auth, sandbox), timeout=45)
            shared.require_current(Path(path), binary, identity)
            wire = json.loads(result)
            return report(wire if isinstance(wire, dict) else {}, digest)
    except (OSError, ValueError, shared.ProbeError, RecursionError):
        return report({})


def main():
    """make the public fixture incapable of selecting arbitrary commands or live agents."""
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    parser = argparse.ArgumentParser(description=__doc__)
    choice = parser.add_mutually_exclusive_group(required=True)
    choice.add_argument("--codex")
    choice.add_argument("--isolated", help=argparse.SUPPRESS)
    selected = parser.parse_args()
    # the hidden inner stage reports only its fixed effect checklist
    if selected.isolated is not None:
        print(json.dumps(isolated(selected.isolated), separators=(",", ":")))
        return 0
    value = qualify(selected.codex)
    print(json.dumps(value, separators=(",", ":")))
    return 0 if value["status"] == "passed" else 2


# importing the fixture cannot launch any native process
if __name__ == "__main__":
    raise SystemExit(main())
