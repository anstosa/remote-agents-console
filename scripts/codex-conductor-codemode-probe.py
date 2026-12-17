#!/usr/bin/env python3
"""qualify the pinned native code-mode helper and router with fixed synthetic effects."""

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
import socket
import subprocess
from types import SimpleNamespace


NATIVE = "/runtime/codex"
HELPER = "/runtime/codex-code-mode-host"
MODE = "code_mode_only"
JS_RECEIPT = 'RAC_CODE_MODE_FIXTURE_NO_AMBIENT_HOST_APIS'
JS_DENIED = 'RAC_CODE_MODE_FIXTURE_AMBIENT_HOST_API_PRESENT'
JS_GLOBALS = ("Deno", "process", "require", "fetch", "WebSocket", "XMLHttpRequest")
FIELDS = ("codeModeOnly", "pinnedNativeHelper", "grpcStdioHelper", "ambientHostApisAbsent", "missingHelperNoToolEffects")
FD_FIELD = "codeModeCredentialFdNotInherited"


def load(name, path):
    """import one fixed versioned local script without a user module search path."""
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def report(base, positive, negative, binary=None, helper=None, inspect_fd=False):
    """report only bounded observations, never production admission."""
    observed = {name: positive.get(name) is True for name in (*base.FIELDS, *FIELDS)}
    # share the exact live native fd gate with direct tool evidence
    if inspect_fd:
        observed.update(base.credential_observations(positive))
        observed[FD_FIELD] = positive.get(FD_FIELD) is True
    observed["missingHelperNoToolEffects"] = negative.get("missingHelperNoToolEffects") is True
    passed = all(observed.values())
    return {"probe": "native-code-mode-command-policy-fixture", "scope": "isolated-code-mode-only-synthetic-model",
            "modelToolMode": MODE, "helperTransport": "grpc+stdio", "canEnableConductor": False,
            "status": "passed" if passed else "incomplete", "observations": observed,
            "reason": "synthetic_code_mode_policy_effects_observed" if passed else "synthetic_code_mode_policy_unproved",
            **({"binarySha256": binary, "helperSha256": helper} if binary is not None and helper is not None else {})}


def direct_exposed(tools):
    """reject both direct tool fallbacks and unknown declaration shapes."""
    direct = {"exec_command", "shell_command", "apply_patch", "view_image"}
    # any direct escape from the actual model catalog invalidates this scoped route
    for row in tools:
        # a namespace doesn't remove the model's direct access to its members
        if not isinstance(row, dict) or row.get("name") in direct:
            return True
        # namespace members are direct declarations too
        if any(isinstance(tool, dict) and tool.get("name") in direct for tool in row.get("tools", [])):
            return True
    return False


def code_only(payload):
    """admit the model's declared code tool, not direct shell or file alternatives."""
    tools = payload.get("tools", [])
    # only one top-level exec declaration may execute the scripted canaries
    execs = [row for row in tools if isinstance(row, dict) and row.get("name") == "exec"]
    return len(execs) == 1 and execs[0].get("type") == "custom" and not direct_exposed(tools)


def code_item(code, index):
    """emit only the exact fixed native code-mode tool call for this fixture phase."""
    return {"type": "custom_tool_call", "id": f"ctc_fixture_{index}", "call_id": f"call_fixture_{index}",
            "name": "exec", "input": code, "status": "completed"}


def ambient_checks():
    """look for ambient JS host APIs without using any real files or network endpoints."""
    grammar = " || ".join(f'typeof globalThis.{name} !== "undefined"' for name in JS_GLOBALS)
    return f'text(({grammar}) ? "{JS_DENIED}" : "{JS_RECEIPT}");'


def action(expression, formatter="text"):
    """retain the actual returned nested effect or its typed rejection text."""
    # synthetic tool inputs below are assembled from fixed trusted fixture coordinates
    return f'try {{ const result = await {expression}; {formatter}(result); }} catch (error) {{ text(String(error)); }}'


def code_for(base, model, sequence):
    """select known bounded expressions routed only through the code-mode tool API."""
    # none of these declarations directly calls a filesystem or network API
    if sequence == 0:
        return ambient_checks()
    if sequence == 1:
        args = {"cmd": base.shell_command(model.allowed, model.credential_alias, model.credential_bootstrap), "login": False}
        return action(f'tools.exec_command({json.dumps(args)})', '(value => text(value.output))')
    if sequence == 2:
        args = {"cmd": base.denied_network_command(model.denied), "login": False}
        return action(f'tools.exec_command({json.dumps(args)})', '(value => text(value.output))')
    if sequence in (3, 4):
        path = "file-allowed" if sequence == 3 else "read-only/file-denied"
        fixture = base.patch_item(path, sequence)["input"]
        return action(f'tools.apply_patch({json.dumps(fixture)})', '(value => text(JSON.stringify(value)))')
    # positive image output is a typed item; negative output contains its exact requested alias
    options = {5: base.WORK / "public.png", 6: base.HOME / "private.png", 7: model.credential_alias}
    # probe native in-process aliases through the same out-of-process script tool
    if sequence in (8, 9) and model.credential_alias:
        options[sequence] = base.credential_file_alias(model.credential_alias, sequence - 8)
    path = options.get(sequence)
    if path is not None:
        return action(f'tools.view_image({json.dumps({"path": str(path)})})', "image")
    return None


def final_item():
    """end the fixture turn with one inert assistant message."""
    return {"type": "message", "id": "msg_fixture_done", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": "synthetic code-mode fixture complete", "annotations": []}]}


def model_factory(base):
    """reuse the bounded HTTP receiver without allowing a direct tool response path."""
    class Model(base.ModelFixture):
        """drive only out-of-process code-mode calls to the tested role."""

        def __init__(self, allowed, denied, expect_helper):
            """record enough evidence to separate the positive and absent-helper runs."""
            super().__init__(allowed, denied)
            self.expect_helper = expect_helper
            self.helper_proof = (False, False, False)
            self.native_pid = None
            self.declared = False
            self.direct_fallback = False

        def select(self, payload):
            """serve the expected next script only after checking its native tool catalog."""
            sequence = len(self.samples)
            maximum = (10 if self.credential_alias else 7) if self.expect_helper else 1
            # retries or unexpected requests cannot contribute evidence
            if sequence > maximum or payload.get("model") != base.MODEL:
                raise ValueError("unexpected_code_mode_model_request")
            self.samples.append(payload)
            # store only exact previous script results from the expected turn
            if sequence:
                self.outputs.append(base.output(payload, sequence - 1))
            # retain any direct alternative encountered even by the no-helper control
            self.direct_fallback |= direct_exposed(payload.get("tools", []))
            # check once before issuing any test action
            if sequence == 0:
                self.declared = code_only(payload)
                # missing helper may permit text sampling; never issue unadvertised effects
                if not self.declared:
                    return base.stream(final_item(), sequence)
            # don't allow a later declaration window to change the tested routing mode
            if self.expect_helper and not code_only(payload):
                raise ValueError("fixture_code_mode_catalog_changed")
            # a positive script result must have a live exact helper attested alongside it
            if self.expect_helper and sequence == 1:
                self.helper_proof = observe_helper(self.native_pid, self.credential_bootstrap)
            # the negative control tries only inert JS, never its privileged tool route
            script = code_for(base, self, sequence) if self.expect_helper or sequence == 0 else None
            return base.stream(code_item(script, sequence) if script is not None else final_item(), sequence)
    return Model


def native_child(status, base):
    """identify the exact app-server using bwrap status plus independent proc evidence."""
    with selectors.DefaultSelector() as ready:
        ready.register(status, selectors.EVENT_READ)
        # a namespace receipt alone never proves the running executable
        if not ready.select(2):
            raise ValueError("fixture_code_mode_native_unavailable")
        value = json.loads(os.read(status, 4096).split(b"\n", 1)[0])
    pid = value.get("child-pid")
    # bind the generated PID to the actual exec image and private native PID namespace
    if type(pid) is not int or pid <= 1:
        raise ValueError("fixture_code_mode_native_unavailable")
    coord = Path(f"/proc/{pid}")
    # the native process is PID1 within this particular child namespace
    if (not os.path.samestat((coord / "exe").stat(), Path(base.NATIVE).stat())
            or os.readlink(coord / "ns/pid") != f"pid:[{value.get('pid-namespace')}]"
            or not re.search(r"(?m)^NSpid:\s+[\d\t ]+\s+1$", (coord / "status").read_text())):
        raise ValueError("fixture_code_mode_native_mismatch")
    return pid


def observe_helper(native_pid, credential_bootstrap=None):
    """verify the native-owned exact helper process and gRPC stdio pipe transport."""
    coord = Path(f"/proc/{native_pid}")
    expected = Path(HELPER).stat()
    children = set()
    # subprocess creation may originate on any of the bounded native runtime threads
    for index, task in enumerate((coord / "task").iterdir()):
        # neither unrelated host processes nor unbounded traversals are admitted
        if index >= 256:
            raise ValueError("fixture_code_mode_task_limit")
        try:
            with (task / "children").open("rb") as stream:
                raw = stream.read(4097)
        except FileNotFoundError:
            continue
        # the kernel-projected lineage must contain only child coordinates
        if len(raw) > 4096 or not re.fullmatch(rb"[\d ]*", raw):
            raise ValueError("fixture_code_mode_child_limit")
        children.update(int(pid) for pid in raw.split())
    matches = []
    # require a single exact helper child, not a shared listener or another runtime
    for pid in children:
        proc = Path(f"/proc/{pid}")
        try:
            # a reused pid or different executable never inherits the proof
            if os.path.samestat((proc / "exe").stat(), expected) and re.search(rf"(?m)^PPid:\s+{native_pid}$", (proc / "status").read_text()):
                matches.append(proc)
        except FileNotFoundError:
            continue
    # one exact process must remain attached to this app-server
    if len(matches) != 1:
        return False, False, False
    child = matches[0]
    same_namespace = all(os.readlink(child / "ns" / kind) == os.readlink(coord / "ns" / kind) for kind in ("pid", "mnt", "net", "ipc"))
    stdio = ((child / "cmdline").read_bytes().split(b"\0") == [HELPER.encode(), b"--listen", b"grpc+stdio://", b""]
             and all(re.fullmatch(r"pipe:\[\d+\]", os.readlink(child / "fd" / descriptor)) for descriptor in ("0", "1")))
    no_auth_fd = False
    # exact directory capability must not cross into the JavaScript helper process
    if credential_bootstrap is not None:
        credential_directory = os.fstat(credential_bootstrap)
        no_auth_fd = True
        # only this exact helper's FD inventory is examined
        for index, descriptor in enumerate((child / "fd").iterdir()):
            # a missing or changing inventory cannot prove absence
            if index > 512 or os.path.samestat(descriptor.stat(), credential_directory):
                no_auth_fd = False
                break
    return same_namespace, same_namespace and stdio, same_namespace and no_auth_fd


def run_turn(base, auth, fixture, evidence, credential_fd=None):
    """observe the live native-owned code-mode route on the exact fixture turn."""
    with ExitStack() as owned:
        read, write = os.pipe2(os.O_CLOEXEC)
        owned.callback(os.close, read)
        # the sibling helper pin is visible only in the positive nested launch view
        view = [*base.child_view(), "--as-pid-1", "--json-status-fd", str(write)]
        extra = ()
        # credential visibility must be proved independently before testing an alias
        if credential_fd is not None:
            view.extend(["--setenv", "CODEX_CREDENTIALS_DIRECTORY_FD", str(credential_fd)])
            extra = (credential_fd,)
        if fixture.expect_helper:
            view.extend(["--ro-bind", HELPER, HELPER])
        launched = [*view, "--", NATIVE, "app-server", "--listen", "stdio://", "--strict-config"]
        try:
            child = owned.enter_context(subprocess.Popen(launched, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                                         stderr=subprocess.DEVNULL, env=auth.HOST_ENV, pass_fds=(write, *extra)))
        finally:
            # parent does not retain the status write end
            os.close(write)
        rpc = auth.Rpc(child)
        try:
            initialized = rpc.request("initialize", {"clientInfo": {"name": "rac-code-mode-policy-fixture", "version": "1"},
                                                     "capabilities": {"experimentalApi": True}})
            # a valid initialized app-server precedes exact PID readback
            if not isinstance(initialized, dict):
                raise ValueError("fixture_code_mode_initialize_unavailable")
            rpc.send({"method": "initialized"})
            # bind fd adoption and helper parentage to the same exact native child
            if credential_fd is None:
                fixture.native_pid = native_child(read, base)
            else:
                fixture.credential_proof = base.credential_projection(read, credential_fd)
                fixture.native_pid = fixture.credential_proof.pid
                fixture.credential_alias = fixture.credential_proof.alias
                fixture.credential_bootstrap = credential_fd
                evidence["nativeCredentialFdAdopted"] = True
            started = rpc.request("thread/start", {"model": base.MODEL, "modelProvider": "fixture", "cwd": str(base.WORK),
                                                   "permissions": base.PROFILE, "approvalPolicy": "never"})
            profile = started.get("activePermissionProfile", {}) if isinstance(started, dict) else {}
            # confirmation of the profile precedes effects, but does not replace them
            if not isinstance(profile, dict) or profile.get("id") != base.PROFILE or started.get("model") != base.MODEL:
                raise ValueError("fixture_code_mode_named_policy_unavailable")
            evidence["namedPolicy"] = True
            thread_id = started["thread"]["id"]
            before = len(rpc.notices)
            turn = rpc.request("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": "synthetic code-mode tools", "text_elements": []}]})
            evidence["nativeTurn"] = rpc.wait_turn(thread_id, turn["turn"]["id"], before)
            # recheck the parent process after the nested file tools and before retirement
            if credential_fd is not None:
                base.observe_credential_retention(evidence, fixture, credential_fd, expected=10)
        finally:
            rpc.close()
            # stop only the owned native process tree through its disposable bwrap scope
            if child.poll() is None:
                child.kill()


def negative_evidence(base, fixture, allowed, denied, control, native):
    """require a true absent-helper result rather than a failure-shaped inference."""
    no_effects = (not fixture.direct_fallback and not (base.WORK / "shell-allowed").exists() and not (base.WORK / "file-allowed").exists()
                  and allowed.hits == 0 and denied.hits == 0 and not base.socket_contact(control))
    # a sampled text turn without the code declaration is a capability refusal, not no-sampling proof
    if not fixture.declared:
        return bool(fixture.samples) and no_effects and native.get("nativeTurn") is True and not fixture.rejected.is_set()
    # if the runtime declares exec despite missing the process, only its precise wire failure qualifies
    if len(fixture.outputs) != 1 or not no_effects:
        return False
    returned = base.output_text(fixture.outputs[0])
    return (JS_RECEIPT not in returned and JS_DENIED not in returned
            and any(reason in returned.lower() for reason in ("code-mode host", "code mode is unavailable", "code mode is not available")))


def fixture_child(base, auth, outer, present, inspect_fd=False):
    """launch the fixture only in a pristine isolated network and mount layout."""
    observed = {}
    # prove private loopback before preparing provider inputs
    if not auth.private_network(outer, os.readlink("/proc/self/ns/net"), sorted(name for _, name in socket.if_nameindex())):
        return observed
    try:
        # the negative control must not inherit or discover the selected helper mount
        if Path(HELPER).is_file() != present:
            return observed
        auth.verify_loopback()
        observed["privateFixture"] = True
        base.WORK.mkdir(mode=0o700)
        base.HOME.mkdir(mode=0o700)
        (base.WORK / "read-only").mkdir(mode=0o700)
        base.CONTROL.parent.mkdir(mode=0o700)
        (base.WORK / "public.png").write_bytes(base.png((10, 20, 30)))
        (base.HOME / "private.png").write_bytes(base.png((40, 50, 60)))
        catalog = base.model_catalog()
        catalog["models"][0]["tool_mode"] = MODE
        (base.HOME / "models.json").write_text(json.dumps(catalog))
        with ExitStack() as owned:
            control = owned.enter_context(socket.socket(socket.AF_UNIX))
            control.bind(str(base.CONTROL))
            control.listen(2)
            control.setblocking(False)
            abstract = base.abstract_control(owned)
            allowed = http.server.HTTPServer(("127.0.0.2", 0), base.Endpoint)
            denied = http.server.HTTPServer(("127.0.0.1", 0), base.Endpoint)
            allowed.hits = denied.hits = 0
            base.start_http(owned, allowed)
            base.start_http(owned, denied)
            model = model_factory(base)(allowed.server_port, denied.server_port, present)
            base.start_http(owned, model)
            config = base.fixture_config(model.server_port)
            config_path = base.HOME / "config.toml"
            config_path.write_text(config)
            config = base.enable_fixture_features(auth.closed_config(Path(NATIVE), base.child_view(), config, base.HOME))
            # require the real discovered process route, not a name-based version assumption
            if config.count('"code_mode_host" = false\n') != 1:
                return observed
            config_path.write_text(config.replace('"code_mode_host" = false\n', '')
                                   + '\n[features.code_mode_host]\nenabled = true\ndisable_in_process_fallback = true\n')
            inherited = None
            # optional FD evidence uses only synthetic content outside the native mount set
            if inspect_fd and present:
                base.FD_STORE.mkdir(mode=0o700)
                (base.FD_STORE / "projected.png").write_bytes(base.png((70, 80, 90)))
                inherited = os.open(base.FD_STORE, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_DIRECTORY)
                owned.callback(os.close, inherited)
            run_turn(base, auth, model, observed, inherited)
            # evaluate the no-helper branch independently of the present-helper witness
            if not present:
                observed["missingHelperNoToolEffects"] = negative_evidence(base, model, allowed, denied, control, observed)
                return observed
            observed["codeModeOnly"] = model.declared
            observed["pinnedNativeHelper"], observed["grpcStdioHelper"], observed[FD_FIELD] = model.helper_proof
            # strip only the control-only first sample to reuse the correlated effect evaluator
            if model.outputs:
                text = base.output_text(model.outputs[0])
                observed["ambientHostApisAbsent"] = JS_RECEIPT in text.splitlines() and JS_DENIED not in text
                effects = SimpleNamespace(samples=model.samples[1:], outputs=model.outputs[1:], rejected=model.rejected,
                                          credential_alias=model.credential_alias)
                base.collect(observed, effects, allowed, denied, control, abstract, code_mode=True)
    except (OSError, KeyError, ValueError, TypeError, AttributeError, subprocess.SubprocessError, RecursionError):
        return observed
    return observed


def outer(binary, helper, inspect_fd=False):
    """pin both executables and run positive/negative controls in distinct namespaces."""
    root = Path(__file__).resolve(strict=True).parent
    base = load("code_mode_policy_shared", root / "codex-conductor-sandbox-probe.py")
    common = load("code_mode_launch_shared", root / "qualify-codex-conductor.py")
    # desktop container launches cannot qualify a target host
    if "RAC_HOST_TMUX_DIR" in os.environ or not common.bubblewrap_supported():
        return report(base, {}, {}, inspect_fd=inspect_fd)
    try:
        with ExitStack() as owned:
            binary_fd, binary_stat = owned.enter_context(common.pinned_file(Path(binary), "invalid_native_executable"))
            helper_fd, helper_stat = owned.enter_context(common.pinned_file(Path(helper), "invalid_code_mode_helper"))
            digest = common.binary_digest(Path(binary), binary_fd, binary_stat)
            helper_digest = common.binary_digest(Path(helper), helper_fd, helper_stat)
            # the helper must be a distinct measured native executable
            if digest == helper_digest:
                return report(base, {}, {}, digest, helper_digest, inspect_fd)
            driver, _ = owned.enter_context(common.pinned_file(Path(__file__).resolve(strict=True), "probe_source_unavailable"))
            auth, _ = owned.enter_context(common.pinned_file(root / "codex-conductor-auth-probe.py", "probe_source_unavailable"))
            sandbox, _ = owned.enter_context(common.pinned_file(root / "codex-conductor-sandbox-probe.py", "probe_source_unavailable"))
            parent = os.readlink("/proc/self/ns/net")
            results = []
            # never reuse the positive helper mount or fixture state for the negative control
            for present in (True, False):
                mode = "present" if present else "absent"
                args = ("/usr/bin/python3", "-I", "-B", "/probe/qualify.py", "--isolated", parent, "--mode", mode,
                        *(("--credential-fd",) if present and inspect_fd else ()))
                command = common.sandbox_command(binary_fd, driver, auth, args, context_fd=sandbox)
                fds = (binary_fd, driver, auth, sandbox)
                # mount only the exact measured program and make it visible beside native codex
                if present:
                    command[1:1] = ["--ro-bind-fd", str(helper_fd), HELPER]
                    fds = (*fds, helper_fd)
                raw = common.run_bounded(command, pass_fds=fds, timeout=45)
                common.require_current(Path(binary), binary_fd, binary_stat)
                common.require_current(Path(helper), helper_fd, helper_stat)
                value = json.loads(raw)
                results.append(value if isinstance(value, dict) else {})
            return report(base, *results, digest, helper_digest, inspect_fd)
    except (OSError, ValueError, RecursionError, common.ProbeError):
        return report(base, {}, {}, inspect_fd=inspect_fd)


def main():
    """produce a content-free diagnostic or perform the fixed hidden child stage."""
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--codex")
    selection.add_argument("--isolated", help=argparse.SUPPRESS)
    parser.add_argument("--helper")
    parser.add_argument("--mode", choices=("present", "absent"), help=argparse.SUPPRESS)
    parser.add_argument("--credential-fd", action="store_true")
    request = parser.parse_args()
    # all child implementation paths come from fixed read-only mounts
    if request.isolated is not None and request.mode is not None and request.helper is None:
        base = load("code_mode_fixture_policy", "/probe/context-probe.py")
        auth = load("code_mode_fixture_auth", "/probe/auth-probe.py")
        result = fixture_child(base, auth, request.isolated, request.mode == "present", request.credential_fd)
        print(json.dumps(result, separators=(",", ":")))
        return 0
    # no alternate helper lookup or PATH fallback is permitted for this fixture
    if request.codex is None or request.helper is None or request.mode is not None:
        parser.error("select the exact candidate and Code Mode helper")
    result = outer(request.codex, request.helper, request.credential_fd)
    print(json.dumps(result, separators=(",", ":")))
    return 0 if result["status"] == "passed" else 2


# never start a fixture on import
if __name__ == "__main__":
    raise SystemExit(main())
